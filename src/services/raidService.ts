import {
    DEFAULT_RAID_SEASONS_LIMIT,
    type ClanRaid,
    type ClashOfClansApi,
    type CompleteRaidData,
    type PlayerRaidSnapshot,
} from '../api/models.js';
import { SystemClock, type Clock } from '../common/clock.js';
import { AbortError, isAbortError } from '../common/errors.js';
import type { ClansRepo } from '../database/repos/clansRepo.js';
import type { RaidRepo } from '../database/repos/raidRepo.js';
import type { SyncServiceName } from '../database/repos/syncOutageRepo.js';
import type { TransactionManager } from '../database/transactionManager.js';
import type { DomainEventRecorder } from '../domainEvents/domainEventRecorder.js';
import {
    APPLICATION_EVENT_TYPES,
    RAID_REMINDER_KINDS,
    type ApplicationEvent,
} from '../events/applicationEvents.js';
import type { Logger } from '../logging/logger.js';
import type { RaidReference } from '../models/raid.js';
import { buildRaidReminderAttackSnapshot, selectRaidReminders } from './reminders.js';
import { createSyncError, createSyncSuccess, type SyncResult } from './syncResult.js';
import type { SyncService } from './syncService.js';

export const RAID_SERVICE_NAME: SyncServiceName = 'RaidService';

/**
 * Maximum age (in seconds) of a previously unobserved ended raid season (`index = 0`)
 * for which `raids_ended` is still emitted normally. Older unobserved seasons are
 * backfilled quietly via `recordSkipped`.
 */
export const RAID_ENDED_REPORT_FRESHNESS_WINDOW_SECONDS = 86_400;

export type RaidApiClient = Pick<ClashOfClansApi, 'getCompleteRaidData' | 'getCompleteRaidSeasons'>;

function errorMessageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function throwIfAborted(signal: AbortSignal | undefined, serviceName: string): void {
    if (!signal?.aborted) {
        return;
    }
    const reason: unknown = signal.reason;
    if (reason instanceof AbortError) {
        throw reason;
    }
    throw new AbortError(`[Service: ${serviceName}] Operation aborted`, { cause: reason });
}

interface GeneratedRaidEvents {
    readonly events: ApplicationEvent[];
    readonly skippedEvents: ApplicationEvent[];
}

function deduplicateRaidSeasons(seasons: readonly CompleteRaidData[]): readonly CompleteRaidData[] {
    const seenStartTimes = new Set<number>();
    const unique: CompleteRaidData[] = [];
    for (const season of seasons) {
        if (seenStartTimes.has(season.clanRaid.startTime)) {
            continue;
        }
        seenStartTimes.add(season.clanRaid.startTime);
        unique.push(season);
    }
    return unique;
}

function generateLatestRaidEvents(
    clanTag: string,
    clanRaid: ClanRaid,
    reference: RaidReference,
    raidRepo: RaidRepo,
    nowEpochSeconds: number,
    wasObservedOngoing: boolean,
): GeneratedRaidEvents {
    const events: ApplicationEvent[] = [];
    const skippedEvents: ApplicationEvent[] = [];

    if (clanRaid.state !== 'ended') {
        const selection = selectRaidReminders(
            clanRaid.startTime,
            clanRaid.endTime,
            nowEpochSeconds,
        );

        for (const kind of selection.skippedKinds) {
            skippedEvents.push({
                type: APPLICATION_EVENT_TYPES.raidReminder,
                clanTag,
                raidReference: reference,
                endTime: clanRaid.endTime,
                kind,
            });
        }

        if (selection.activeKind !== null) {
            const isCountdown = selection.activeKind !== RAID_REMINDER_KINDS.started;
            const attackSnapshot = isCountdown
                ? buildRaidReminderAttackSnapshot(
                      raidRepo.getRaidEligibleMemberAttackStates(reference),
                      nowEpochSeconds,
                      selection.activeKind === RAID_REMINDER_KINDS.oneHourLeft,
                  )
                : undefined;

            events.push({
                type: APPLICATION_EVENT_TYPES.raidReminder,
                clanTag,
                raidReference: reference,
                endTime: clanRaid.endTime,
                kind: selection.activeKind,
                ...(isCountdown ? { remainingSeconds: selection.remainingSeconds } : {}),
                ...(attackSnapshot !== undefined ? { attackSnapshot } : {}),
            });
        }
    }

    if (clanRaid.state === 'ended') {
        const endedEvent: ApplicationEvent = {
            type: APPLICATION_EVENT_TYPES.raidsEnded,
            clanTag,
            raidReference: reference,
        };
        const isStaleUnobservedEnded =
            !wasObservedOngoing &&
            nowEpochSeconds - clanRaid.endTime > RAID_ENDED_REPORT_FRESHNESS_WINDOW_SECONDS;

        if (isStaleUnobservedEnded) {
            skippedEvents.push(endedEvent);
        } else {
            events.push(endedEvent);
        }
    }

    return { events, skippedEvents };
}

export class RaidService implements SyncService {
    private readonly clansRepo: ClansRepo;
    private readonly raidRepo: RaidRepo;
    private readonly apiClient: RaidApiClient;
    private readonly transactionManager: TransactionManager;
    private readonly domainEventRecorder: DomainEventRecorder;
    private readonly clock: Clock;
    private readonly logger?: Logger;

    constructor(
        clansRepo: ClansRepo,
        raidRepo: RaidRepo,
        apiClient: RaidApiClient,
        transactionManager: TransactionManager,
        domainEventRecorder: DomainEventRecorder,
        clock: Clock = new SystemClock(),
        logger?: Logger,
    ) {
        this.clansRepo = clansRepo;
        this.raidRepo = raidRepo;
        this.apiClient = apiClient;
        this.transactionManager = transactionManager;
        this.domainEventRecorder = domainEventRecorder;
        this.clock = clock;
        if (logger !== undefined) {
            this.logger = logger;
        }
    }

    getServiceName(): string {
        return RAID_SERVICE_NAME;
    }

    private ensurePlayersExist(players: readonly PlayerRaidSnapshot[]): void {
        for (const player of players) {
            this.clansRepo.insertMinimal(player.playerTag, player.playerName, {
                preserveExistingName: true,
            });
        }
    }

    private async fetchRaidSeasons(
        clanTag: string,
        signal?: AbortSignal,
    ): Promise<readonly CompleteRaidData[]> {
        if (this.apiClient.getCompleteRaidSeasons !== undefined) {
            return this.apiClient.getCompleteRaidSeasons(
                clanTag,
                signal,
                DEFAULT_RAID_SEASONS_LIMIT,
            );
        }

        const latest = await this.apiClient.getCompleteRaidData(clanTag, signal);
        return latest === null ? [] : [latest];
    }

    async updateData(clanTag: string, signal?: AbortSignal): Promise<SyncResult> {
        const serviceName = this.getServiceName();
        this.logger?.info({ service: serviceName, clanTag }, 'Starting capital raid data update');

        throwIfAborted(signal, serviceName);

        let raidSeasons: readonly CompleteRaidData[];
        try {
            raidSeasons = await this.fetchRaidSeasons(clanTag, signal);
        } catch (error: unknown) {
            if (isAbortError(error)) {
                throw error;
            }
            const message = errorMessageOf(error);
            this.logger?.error(
                { err: error, service: serviceName, clanTag },
                'Failed to fetch capital raid data from CoC API',
            );
            return createSyncError(serviceName, clanTag, message);
        }

        throwIfAborted(signal, serviceName);

        const uniqueSeasons = deduplicateRaidSeasons(raidSeasons);
        const latestSeason = uniqueSeasons[0];
        if (latestSeason === undefined) {
            this.logger?.info(
                { service: serviceName, clanTag },
                'No active or historical capital raid data for clan',
            );
            return createSyncSuccess(serviceName, clanTag);
        }

        try {
            const syncResult = this.transactionManager.retryInTransaction(() => {
                const nowEpochSeconds = this.clock.nowEpochSeconds();
                const existingLatestObservation = this.raidRepo.getRaidObservationByStartTime(
                    latestSeason.clanRaid.clanTag,
                    latestSeason.clanRaid.startTime,
                );
                const latestWasObservedOngoing =
                    existingLatestObservation !== null &&
                    existingLatestObservation.state === 'ongoing';

                const events: ApplicationEvent[] = [];
                const skippedEvents: ApplicationEvent[] = [];

                // Ensure raid participants exist newest-first without overwriting known player names
                // (ClanInfoService is authoritative for existing players; raids only insert new guests
                // or replace empty / 'Unknown Player' placeholders using the newest available raid name).
                for (const season of uniqueSeasons) {
                    this.ensurePlayersExist(season.playerRaidSnapshots);
                }

                // Save historical seasons (index > 0) oldest-first quietly without emitting reports.
                for (let index = uniqueSeasons.length - 1; index >= 1; index -= 1) {
                    const historicalSeason = uniqueSeasons[index];
                    if (historicalSeason === undefined) {
                        continue;
                    }

                    const historicalRef = this.raidRepo.saveCompleteRaidData(
                        historicalSeason.clanRaid,
                        historicalSeason.playerRaidSnapshots,
                        nowEpochSeconds,
                    );

                    if (historicalSeason.clanRaid.state === 'ended') {
                        skippedEvents.push({
                            type: APPLICATION_EVENT_TYPES.raidsEnded,
                            clanTag,
                            raidReference: historicalRef,
                        });
                    }
                }

                // Save latest season (index = 0) and apply normal/quiet event rules.
                const latestReference = this.raidRepo.saveCompleteRaidData(
                    latestSeason.clanRaid,
                    latestSeason.playerRaidSnapshots,
                    nowEpochSeconds,
                );

                const latestGenerated = generateLatestRaidEvents(
                    clanTag,
                    latestSeason.clanRaid,
                    latestReference,
                    this.raidRepo,
                    nowEpochSeconds,
                    latestWasObservedOngoing,
                );
                skippedEvents.push(...latestGenerated.skippedEvents);
                events.push(...latestGenerated.events);

                if (skippedEvents.length > 0) {
                    this.domainEventRecorder.recordSkipped(skippedEvents);
                }

                if (events.length > 0) {
                    this.domainEventRecorder.recordAll(events);
                }

                return createSyncSuccess(serviceName, clanTag, events);
            });

            this.logger?.info(
                {
                    service: serviceName,
                    clanTag,
                    seasonsCount: uniqueSeasons.length,
                    participantsCount: latestSeason.playerRaidSnapshots.length,
                    eventsGenerated: syncResult.events.length,
                },
                'Successfully updated capital raid data',
            );

            return syncResult;
        } catch (error: unknown) {
            const message = errorMessageOf(error);
            this.logger?.error(
                { err: error, service: serviceName, clanTag },
                'Database transaction failed while updating capital raid data',
            );
            return createSyncError(serviceName, clanTag, message);
        }
    }
}
