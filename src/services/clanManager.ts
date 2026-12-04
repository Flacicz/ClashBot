import { SystemClock, type Clock } from '../common/clock.js';
import { AbortError, DatabaseError, isAbortError } from '../common/errors.js';
import { DEFAULT_SNAPSHOT_RETENTION_DAYS } from '../config/configSchema.js';
import type { ClansRepo } from '../database/repos/clansRepo.js';
import type { SyncOutageRepo } from '../database/repos/syncOutageRepo.js';
import { RetryPolicy } from '../database/retryPolicy.js';
import type { TransactionManager } from '../database/transactionManager.js';
import type { DomainEventRecorder } from '../domainEvents/domainEventRecorder.js';
import { APPLICATION_EVENT_TYPES, type ApplicationEvent } from '../events/applicationEvents.js';
import { describeError, sanitizeSecretString, type Logger } from '../logging/logger.js';
import { createSyncError, type SyncResult } from './syncResult.js';
import type { SyncService } from './syncService.js';

export const DEFAULT_SYNC_CYCLE_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_CLAN_LOAD_RETRY_DELAY_MS = 30 * 1000;
export const DEFAULT_SYNC_MAX_ATTEMPTS = 3;
export const DEFAULT_SYNC_RETRY_DELAY_MS = 2 * 1000;
export const DEFAULT_RETENTION_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const SECONDS_PER_DAY = 24 * 60 * 60;

export type TrackedClansReader = Pick<ClansRepo, 'getTrackedClans'> &
    Partial<
        Pick<
            ClansRepo,
            'isClanTracked' | 'deleteExpiredClanSnapshots' | 'deleteExpiredPlayerSnapshots'
        >
    >;

export interface RetentionCleanupResult {
    readonly cutoffTimestamp: number;
    readonly deletedClanSnapshots: number;
    readonly deletedPlayerSnapshots: number;
    readonly deletedSyncOutages: number;
}

export interface WakeableClanManager {
    notify(): void;
}

export interface ClanManagerOptions {
    readonly retryPolicy?: RetryPolicy;
    readonly clock?: Clock;
    readonly cycleIntervalMs?: number;
    readonly clanLoadRetryDelayMs?: number;
    readonly snapshotRetentionDays?: number;
    readonly retentionCleanupIntervalMs?: number;
    readonly logger?: Logger;
}

function createDefaultSyncRetryPolicy(): RetryPolicy {
    return new RetryPolicy({
        maxAttempts: DEFAULT_SYNC_MAX_ATTEMPTS,
        initialDelayMs: DEFAULT_SYNC_RETRY_DELAY_MS,
        maxDelayMs: DEFAULT_SYNC_RETRY_DELAY_MS,
        backoffStrategy: 'linear',
    });
}

function validateNonNegativeDuration(name: string, value: number): void {
    if (!Number.isFinite(value) || value < 0) {
        throw new RangeError(`ClanManager ${name} must be a non-negative finite number`);
    }
}

function validatePositiveDuration(name: string, value: number): void {
    if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`ClanManager ${name} must be a positive finite number`);
    }
}

function validatePositiveInteger(name: string, value: number): void {
    if (!Number.isInteger(value) || value < 1) {
        throw new RangeError(`ClanManager ${name} must be a positive integer`);
    }
}

function computeNextDueMs(
    scheduledDueMs: number,
    finishedNowMs: number,
    cycleIntervalMs: number,
): number {
    if (cycleIntervalMs === 0) {
        return finishedNowMs;
    }
    if (finishedNowMs < scheduledDueMs) {
        return finishedNowMs + cycleIntervalMs;
    }

    const next = scheduledDueMs + cycleIntervalMs;
    if (next > finishedNowMs) {
        return next;
    }

    const missedIntervals = Math.floor((finishedNowMs - scheduledDueMs) / cycleIntervalMs) + 1;
    return scheduledDueMs + missedIntervals * cycleIntervalMs;
}

export class ClanManager implements WakeableClanManager {
    private readonly services: readonly SyncService[];
    private readonly clansRepo: TrackedClansReader;
    private readonly syncOutageRepo: SyncOutageRepo;
    private readonly transactionManager: TransactionManager;
    private readonly domainEventRecorder: DomainEventRecorder;
    private readonly retryPolicy: RetryPolicy;
    private readonly clock: Clock;
    private readonly cycleIntervalMs: number;
    private readonly clanLoadRetryDelayMs: number;
    private readonly snapshotRetentionDays: number;
    private readonly retentionCleanupIntervalMs: number;
    private readonly logger?: Logger;

    private readonly nextDueByClan = new Map<string, number>();
    private nextRetentionCleanupMs: number | undefined;
    private wakeRequested = false;
    private activeSleepController: AbortController | undefined;

    constructor(
        services: readonly SyncService[],
        clansRepo: TrackedClansReader,
        syncOutageRepo: SyncOutageRepo,
        transactionManager: TransactionManager,
        domainEventRecorder: DomainEventRecorder,
        options: ClanManagerOptions = {},
    ) {
        const cycleIntervalMs = options.cycleIntervalMs ?? DEFAULT_SYNC_CYCLE_INTERVAL_MS;
        const clanLoadRetryDelayMs =
            options.clanLoadRetryDelayMs ?? DEFAULT_CLAN_LOAD_RETRY_DELAY_MS;
        const snapshotRetentionDays =
            options.snapshotRetentionDays ?? DEFAULT_SNAPSHOT_RETENTION_DAYS;
        const retentionCleanupIntervalMs =
            options.retentionCleanupIntervalMs ?? DEFAULT_RETENTION_CLEANUP_INTERVAL_MS;

        validateNonNegativeDuration('cycleIntervalMs', cycleIntervalMs);
        validateNonNegativeDuration('clanLoadRetryDelayMs', clanLoadRetryDelayMs);
        validatePositiveInteger('snapshotRetentionDays', snapshotRetentionDays);
        validatePositiveDuration('retentionCleanupIntervalMs', retentionCleanupIntervalMs);

        this.services = [...services];
        this.clansRepo = clansRepo;
        this.syncOutageRepo = syncOutageRepo;
        this.transactionManager = transactionManager;
        this.domainEventRecorder = domainEventRecorder;
        this.retryPolicy = options.retryPolicy ?? createDefaultSyncRetryPolicy();
        this.clock = options.clock ?? new SystemClock();
        this.cycleIntervalMs = cycleIntervalMs;
        this.clanLoadRetryDelayMs = clanLoadRetryDelayMs;
        this.snapshotRetentionDays = snapshotRetentionDays;
        this.retentionCleanupIntervalMs = retentionCleanupIntervalMs;
        if (options.logger !== undefined) {
            this.logger = options.logger;
        }
    }

    runRetentionCleanup(nowMs: number = this.clock.nowMs()): RetentionCleanupResult {
        const cutoffTimestamp =
            Math.floor(nowMs / 1000) - this.snapshotRetentionDays * SECONDS_PER_DAY;

        return this.transactionManager.retryInTransaction(() => {
            const deletedClanSnapshots =
                this.clansRepo.deleteExpiredClanSnapshots?.(cutoffTimestamp) ?? 0;
            const deletedPlayerSnapshots =
                this.clansRepo.deleteExpiredPlayerSnapshots?.(cutoffTimestamp) ?? 0;
            const deletedSyncOutages = this.syncOutageRepo.deleteRecoveredBefore(cutoffTimestamp);

            return {
                cutoffTimestamp,
                deletedClanSnapshots,
                deletedPlayerSnapshots,
                deletedSyncOutages,
            };
        });
    }

    notify(): void {
        this.wakeRequested = true;
        this.activeSleepController?.abort();
    }

    async syncAll(signal?: AbortSignal): Promise<void> {
        while (!signal?.aborted) {
            this.wakeRequested = false;

            let targetClans: string[];

            try {
                targetClans = this.clansRepo.getTrackedClans();
            } catch (error: unknown) {
                if (error instanceof DatabaseError) {
                    this.logger?.error({ err: error }, '[Manager] Failed to load tracked clans');
                    const slept = await this.sleepInterruptible(
                        this.clanLoadRetryDelayMs,
                        signal,
                        false,
                    );
                    if (!slept) {
                        break;
                    }
                    continue;
                }
                throw error;
            }

            if (signal?.aborted) {
                break;
            }

            const loopNowMs = this.clock.nowMs();
            const trackedSet = new Set(targetClans);
            for (const trackedTag of this.nextDueByClan.keys()) {
                if (!trackedSet.has(trackedTag)) {
                    this.nextDueByClan.delete(trackedTag);
                }
            }

            const newDueClans: string[] = [];
            const existingDueClans: string[] = [];
            for (const clanTag of targetClans) {
                const scheduledDue = this.nextDueByClan.get(clanTag);
                if (scheduledDue === undefined) {
                    this.nextDueByClan.set(clanTag, loopNowMs);
                    newDueClans.push(clanTag);
                } else if (scheduledDue <= loopNowMs) {
                    existingDueClans.push(clanTag);
                }
            }

            const dueClans = [...newDueClans, ...existingDueClans];

            let cycleCancelled = false;
            let wokeMidCycle = false;

            if (dueClans.length > 0) {
                this.logger?.info(
                    {
                        trackedClansCount: targetClans.length,
                        dueClansCount: dueClans.length,
                    },
                    '[Manager] Starting synchronization cycle',
                );

                try {
                    this.beginServicesSyncCycle();

                    for (const clanTag of dueClans) {
                        if (signal?.aborted) {
                            break;
                        }

                        const scheduledDueMs = this.nextDueByClan.get(clanTag) ?? loopNowMs;
                        cycleCancelled = await this.syncClan(clanTag, signal);
                        if (cycleCancelled || signal?.aborted) {
                            break;
                        }

                        const finishedNowMs = this.clock.nowMs();
                        this.nextDueByClan.set(
                            clanTag,
                            computeNextDueMs(scheduledDueMs, finishedNowMs, this.cycleIntervalMs),
                        );

                        if (this.isWakeRequested()) {
                            wokeMidCycle = true;
                            break;
                        }
                    }
                } finally {
                    this.endServicesSyncCycle();
                }
            }

            if (cycleCancelled || signal?.aborted) {
                break;
            }

            if (wokeMidCycle || this.isWakeRequested()) {
                continue;
            }

            this.maybeRunRetentionCleanup(this.clock.nowMs());

            if (signal?.aborted) {
                break;
            }

            const sleepDurationMs = this.computeSleepDurationMs(targetClans, this.clock.nowMs());

            if (dueClans.length > 0) {
                this.logger?.info(
                    {
                        cycleIntervalMs: this.cycleIntervalMs,
                        sleepDurationMs,
                    },
                    '[Manager] Cycle finished. Sleeping before next cycle',
                );
            }

            const continued = await this.sleepInterruptible(sleepDurationMs, signal, true);
            if (!continued) {
                break;
            }
        }

        this.logger?.info('[Manager] Synchronization cycle stopped gracefully.');
    }

    private beginServicesSyncCycle(): void {
        for (const service of this.services) {
            service.beginSyncCycle?.();
        }
    }

    private endServicesSyncCycle(): void {
        for (const service of this.services) {
            try {
                service.endSyncCycle?.();
            } catch (error: unknown) {
                this.logger?.error(
                    { err: error, service: service.getServiceName() },
                    '[Manager] Failed to clean up service state at end of sync cycle',
                );
            }
        }
    }

    private async syncClan(clanTag: string, signal?: AbortSignal): Promise<boolean> {
        for (const service of this.services) {
            if (signal?.aborted) {
                return true;
            }

            const serviceName = service.getServiceName();
            this.logger?.debug(
                { service: serviceName, clanTag },
                '[Manager] Synchronizing service for clan',
            );

            let result: SyncResult;
            try {
                result = await this.syncWithRetry(service, clanTag, signal);
            } catch (error: unknown) {
                if (isAbortError(error) || signal?.aborted) {
                    this.logger?.info(
                        { service: serviceName, clanTag },
                        '[Manager] Synchronization cancelled during shutdown',
                    );
                    return true;
                }

                this.logger?.error(
                    { err: error, service: serviceName, clanTag },
                    '[Manager] Unhandled exception while synchronizing service for clan',
                );
                continue;
            }

            if (!result.successFlag) {
                if (signal?.aborted) {
                    this.logger?.info(
                        { service: serviceName, clanTag },
                        '[Manager] Synchronization interrupted during shutdown',
                    );
                    return true;
                }

                const sanitizedErrorMsg = sanitizeSecretString(result.errorMsg);
                this.logger?.error(
                    {
                        service: serviceName,
                        clanTag,
                        maxAttempts: this.retryPolicy.maxAttempts,
                        errorMsg: sanitizedErrorMsg,
                    },
                    '[ClanManager] Service completely failed after max attempts',
                );
                try {
                    this.handleSyncFailure(
                        sanitizedErrorMsg === result.errorMsg
                            ? result
                            : { ...result, errorMsg: sanitizedErrorMsg },
                    );
                } catch (error: unknown) {
                    this.logger?.error(
                        { err: error, service: serviceName, clanTag },
                        '[ClanManager] Failed to record sync failure outage',
                    );
                }
                continue;
            }

            try {
                this.handleSyncRecovery(result);
            } catch (error: unknown) {
                this.logger?.error(
                    { err: error, service: serviceName, clanTag },
                    '[ClanManager] Failed to record sync outage recovery',
                );
            }
        }

        return false;
    }

    private maybeRunRetentionCleanup(nowMs: number): void {
        if (this.nextRetentionCleanupMs !== undefined && nowMs < this.nextRetentionCleanupMs) {
            return;
        }

        try {
            const result = this.runRetentionCleanup(nowMs);
            this.nextRetentionCleanupMs = nowMs + this.retentionCleanupIntervalMs;

            const totalDeleted =
                result.deletedClanSnapshots +
                result.deletedPlayerSnapshots +
                result.deletedSyncOutages;

            if (totalDeleted > 0) {
                this.logger?.info(
                    {
                        snapshotRetentionDays: this.snapshotRetentionDays,
                        cutoffTimestamp: result.cutoffTimestamp,
                        deletedClanSnapshots: result.deletedClanSnapshots,
                        deletedPlayerSnapshots: result.deletedPlayerSnapshots,
                        deletedSyncOutages: result.deletedSyncOutages,
                    },
                    '[Manager] Snapshot retention cleanup completed',
                );
            } else {
                this.logger?.debug(
                    {
                        snapshotRetentionDays: this.snapshotRetentionDays,
                        cutoffTimestamp: result.cutoffTimestamp,
                    },
                    '[Manager] Snapshot retention cleanup completed with no expired rows',
                );
            }
        } catch (error: unknown) {
            this.logger?.error(
                { err: error, snapshotRetentionDays: this.snapshotRetentionDays },
                '[Manager] Failed to run snapshot retention cleanup',
            );
            const retryDelayMs = Math.min(
                this.retentionCleanupIntervalMs,
                Math.max(this.cycleIntervalMs, this.clanLoadRetryDelayMs),
            );
            this.nextRetentionCleanupMs = nowMs + retryDelayMs;
        }
    }

    private computeSleepDurationMs(targetClans: readonly string[], nowMs: number): number {
        const baseSleepMs = this.computeClanSleepDurationMs(targetClans, nowMs);
        if (this.nextRetentionCleanupMs === undefined) {
            return baseSleepMs;
        }
        const untilRetentionMs = Math.max(0, this.nextRetentionCleanupMs - nowMs);
        return Math.min(baseSleepMs, untilRetentionMs);
    }

    private computeClanSleepDurationMs(targetClans: readonly string[], nowMs: number): number {
        if (targetClans.length === 0) {
            return this.cycleIntervalMs;
        }

        let earliestDueMs = Number.POSITIVE_INFINITY;
        for (const clanTag of targetClans) {
            const dueMs = this.nextDueByClan.get(clanTag);
            if (dueMs === undefined) {
                return 0;
            }
            if (dueMs < earliestDueMs) {
                earliestDueMs = dueMs;
            }
        }

        if (!Number.isFinite(earliestDueMs)) {
            return this.cycleIntervalMs;
        }

        return Math.max(0, earliestDueMs - nowMs);
    }

    private async syncWithRetry(
        service: SyncService,
        clanTag: string,
        signal?: AbortSignal,
    ): Promise<SyncResult> {
        const serviceName = service.getServiceName();
        let result = createSyncError(serviceName, clanTag, '');

        for (let attempt = 1; attempt <= this.retryPolicy.maxAttempts; attempt += 1) {
            if (signal?.aborted) {
                throw new AbortError('Clan synchronization cancelled during shutdown');
            }

            try {
                result = await service.updateData(clanTag, signal);
            } catch (error: unknown) {
                if (isAbortError(error) || signal?.aborted) {
                    throw isAbortError(error)
                        ? error
                        : new AbortError('Clan synchronization cancelled during shutdown', {
                              cause: error,
                          });
                }

                const sanitizedErrorMsg = describeError(error);
                this.logger?.warn(
                    {
                        err: error,
                        service: serviceName,
                        clanTag,
                        attempt,
                        maxAttempts: this.retryPolicy.maxAttempts,
                    },
                    '[Manager] Unexpected exception from sync service, treating as sync error',
                );
                result = createSyncError(serviceName, clanTag, sanitizedErrorMsg);
            }

            if (result.successFlag) {
                return result;
            }

            if (signal?.aborted) {
                throw new AbortError('Clan synchronization cancelled during shutdown');
            }

            if (attempt < this.retryPolicy.maxAttempts) {
                this.logger?.warn(
                    {
                        service: serviceName,
                        clanTag,
                        attempt,
                        maxAttempts: this.retryPolicy.maxAttempts,
                    },
                    '[Manager] Service failed for clan, retrying',
                );

                await this.clock.sleep(this.retryPolicy.delayForAttempt(attempt), signal);
            }
        }

        return result;
    }

    private isClanStillTracked(clanTag: string): boolean {
        return this.clansRepo.isClanTracked?.(clanTag) ?? true;
    }

    private handleSyncFailure(syncResult: SyncResult): void {
        const recorded = this.transactionManager.retryInTransaction(() => {
            if (!this.isClanStillTracked(syncResult.clanTag)) {
                return false;
            }

            const outage = this.syncOutageRepo.recordFailure(
                syncResult.clanTag,
                syncResult.serviceName,
            );

            const events: readonly ApplicationEvent[] = [
                {
                    type: APPLICATION_EVENT_TYPES.syncFailure,
                    clanTag: syncResult.clanTag,
                    serviceName: syncResult.serviceName,
                    errorMsg: sanitizeSecretString(syncResult.errorMsg),
                    attempts: outage.failureCount,
                    outageId: outage.id,
                },
            ];

            this.domainEventRecorder.recordAll(events);
            return true;
        });

        if (!recorded) {
            this.logger?.info(
                {
                    service: syncResult.serviceName,
                    clanTag: syncResult.clanTag,
                },
                '[ClanManager] Skipping sync outage recording because clan tracking is disabled',
            );
        }
    }

    private handleSyncRecovery(syncResult: SyncResult): void {
        this.transactionManager.retryInTransaction(() => {
            const outageId = this.syncOutageRepo.getOpenOutageId(
                syncResult.clanTag,
                syncResult.serviceName,
            );

            if (outageId === null) {
                return;
            }

            this.syncOutageRepo.markRecovered(outageId);

            const events: readonly ApplicationEvent[] = [
                {
                    type: APPLICATION_EVENT_TYPES.syncRecovery,
                    clanTag: syncResult.clanTag,
                    serviceName: syncResult.serviceName,
                    outageId,
                },
            ];

            this.domainEventRecorder.recordAll(events);
        });
    }

    private isWakeRequested(): boolean {
        return this.wakeRequested;
    }

    private async sleepInterruptible(
        ms: number,
        signal: AbortSignal | undefined,
        allowWake: boolean,
    ): Promise<boolean> {
        if (signal?.aborted) {
            return false;
        }
        if (allowWake && this.isWakeRequested()) {
            return true;
        }

        if (!allowWake) {
            try {
                await this.clock.sleep(ms, signal);
                return !signal?.aborted;
            } catch (error: unknown) {
                if (isAbortError(error) || signal?.aborted) {
                    return false;
                }
                throw error;
            }
        }

        const sleepController = new AbortController();
        this.activeSleepController = sleepController;

        const onExternalAbort = (): void => {
            sleepController.abort(signal?.reason);
        };
        signal?.addEventListener('abort', onExternalAbort, { once: true });

        try {
            await this.clock.sleep(ms, sleepController.signal);
            return !signal?.aborted;
        } catch (error: unknown) {
            if (signal?.aborted) {
                return false;
            }
            if (isAbortError(error)) {
                return true;
            }
            throw error;
        } finally {
            signal?.removeEventListener('abort', onExternalAbort);
            if (this.activeSleepController === sleepController) {
                this.activeSleepController = undefined;
            }
        }
    }
}
