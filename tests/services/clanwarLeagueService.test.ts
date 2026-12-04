import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    CocApiClient,
    CocApiError,
    type CompleteClanwarData,
    type CompleteClanwarsLeagueData,
    type CompleteClanwarsLeagueRoundData,
    WAR_TYPES,
} from '../../src/api/index.js';
import { FakeClock } from '../../src/common/clock.js';
import { AbortError } from '../../src/common/errors.js';
import {
    ClansRepo,
    ClanwarRepo,
    ClanwarsLeagueRepo,
    Database,
    DomainEventsRepo,
    MigratorManager,
    NotificationRepo,
    RaidRepo,
    RetryPolicy,
    SubscriptionRepo,
    SyncOutageRepo,
    TransactionManager,
} from '../../src/database/index.js';
import {
    DomainEventPayloadDeserializer,
    DomainEventPayloadSerializer,
    DomainEventRecorder,
    DomainEventWorker,
} from '../../src/domainEvents/index.js';
import {
    APPLICATION_EVENT_TYPES,
    WAR_REMINDER_KINDS,
    WAR_REMINDER_WAR_KINDS,
} from '../../src/events/applicationEvents.js';
import { NotificationService } from '../../src/notifications/index.js';
import {
    ClanManager,
    ClanwarLeagueService,
    ClanwarService,
    SECONDS_PER_HOUR,
    type ClanwarApiClient,
    type ClanwarLeagueApiClient,
} from '../../src/services/index.js';
import { startLoopbackServer } from '../api/helpers/loopbackServer.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');
const CLAN_TAG = '#2PPLQ';

interface CwlWarSpec {
    readonly clanTag?: string;
    readonly opponentTag: string;
    readonly warUID: string;
    readonly state: string;
    readonly roundNumber?: number;
    readonly warType?: CompleteClanwarData['clanwar']['warType'];
    readonly preparationStartTime: number;
    readonly startTime: number;
    readonly endTime: number;
    readonly withDetails?: boolean;
}

function makeCwlWar(spec: CwlWarSpec): CompleteClanwarsLeagueRoundData {
    const clanTag = spec.clanTag ?? CLAN_TAG;
    const withDetails = spec.withDetails ?? true;
    const roundNumber = spec.roundNumber ?? 1;

    return {
        roundNumber,
        clanwar: {
            warUID: spec.warUID,
            clanTag,
            state: spec.state,
            warType: spec.warType ?? WAR_TYPES.cwl,
            teamSize: 2,
            attacksPerMember: 1,
            preparationStartTime: spec.preparationStartTime,
            startTime: spec.startTime,
            endTime: spec.endTime,
            seasonId: null,
            roundNumber,
        },
        clans: [
            {
                side: 'home',
                clanTag,
                clanName: 'Home Clan',
                clanLevel: 10,
                attacksCount: 1,
                stars: 3,
                destructionPercentage: 100.0,
            },
            {
                side: 'opponent',
                clanTag: spec.opponentTag,
                clanName: 'Opponent Clan',
                clanLevel: 9,
                attacksCount: 1,
                stars: 0,
                destructionPercentage: 0.0,
            },
        ],
        attacks: withDetails
            ? [
                  {
                      attackerTag: '#P1',
                      defenderTag: '#OP1',
                      attackerClanTag: clanTag,
                      defenderClanTag: spec.opponentTag,
                      attackerPosition: 1,
                      defenderPosition: 1,
                      stars: 3,
                      destructionPercentage: 100.0,
                      orderNum: 1,
                      duration: 120,
                  },
              ]
            : [],
        members: withDetails
            ? [
                  [
                      {
                          clanTag,
                          playerTag: '#P1',
                          playerName: 'Alice',
                          townhallLevel: 14,
                          mapPosition: 1,
                      },
                  ],
                  [
                      {
                          clanTag: spec.opponentTag,
                          playerTag: '#OP1',
                          playerName: 'Opponent Player',
                          townhallLevel: 13,
                          mapPosition: 1,
                      },
                  ],
              ]
            : [[], []],
    };
}

class FakeClanwarLeagueApiClient implements ClanwarLeagueApiClient {
    leagueData: CompleteClanwarsLeagueData | null = null;
    errorToThrow: Error | null = null;
    onGetCompleteClanwarsLeagueData?: (clanTag: string, signal?: AbortSignal) => void;

    getCompleteClanwarsLeagueData(
        clanTag: string,
        signal?: AbortSignal,
    ): Promise<CompleteClanwarsLeagueData | null> {
        this.onGetCompleteClanwarsLeagueData?.(clanTag, signal);
        if (this.errorToThrow !== null) {
            return Promise.reject(this.errorToThrow);
        }
        return Promise.resolve(this.leagueData);
    }
}

function tableRowCount(db: Database, tableName: string): number {
    const row = db.connection
        .prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM ${tableName};`)
        .get();
    return row?.count ?? 0;
}

describe('ClanwarLeagueService', () => {
    const openDatabases: Database[] = [];

    function setup(initialEpochSeconds = 1_700_000_000): {
        db: Database;
        clock: FakeClock;
        clansRepo: ClansRepo;
        clanwarRepo: ClanwarRepo;
        leagueRepo: ClanwarsLeagueRepo;
        subscriptionRepo: SubscriptionRepo;
        domainEventsRepo: DomainEventsRepo;
        apiClient: FakeClanwarLeagueApiClient;
        service: ClanwarLeagueService;
    } {
        const db = new Database(':memory:');
        openDatabases.push(db);
        const txManager = new TransactionManager(db);
        const migrator = new MigratorManager(db, txManager);
        migrator.migrate(REAL_MIGRATIONS_PATH);

        const clansRepo = new ClansRepo(db);
        const clanwarRepo = new ClanwarRepo(db);
        const leagueRepo = new ClanwarsLeagueRepo(db);
        const subscriptionRepo = new SubscriptionRepo(db);
        const domainEventsRepo = new DomainEventsRepo(db);
        const serializer = new DomainEventPayloadSerializer();
        const recorder = new DomainEventRecorder(serializer, subscriptionRepo, domainEventsRepo);
        const apiClient = new FakeClanwarLeagueApiClient();
        const clock = new FakeClock(initialEpochSeconds * 1000);
        const service = new ClanwarLeagueService(
            clanwarRepo,
            leagueRepo,
            apiClient,
            txManager,
            recorder,
            clock,
        );

        return {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        };
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
    });

    it('returns the exact historical service name', () => {
        const { service } = setup();
        expect(service.getServiceName()).toBe('ClanwarLeagueService');
    });

    it('saves CWL season, members, rounds with 1-based round numbers, and cwl_round_ended events outside API transaction', async () => {
        const {
            db,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(10_000);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.saveTelegramChat(5001, 0, 'Management');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');
        subscriptionRepo.subscribeToChat(5001, 0, CLAN_TAG, 'management');

        let wasInTransactionDuringApiCall = true;
        apiClient.onGetCompleteClanwarsLeagueData = () => {
            wasInTransactionDuringApiCall = db.connection.inTransaction;
        };
        apiClient.leagueData = {
            clanwarsLeagueSeason: {
                clanTag: CLAN_TAG,
                seasonId: '2026-09',
            },
            clanwarsLeagueMembers: [
                {
                    playerTag: '#P1',
                    playerName: 'Alice',
                    townhallLevel: 14,
                    clanTag: CLAN_TAG,
                    seasonId: '2026-09',
                },
                {
                    playerTag: '#P2',
                    playerName: 'Bob',
                    townhallLevel: 13,
                    clanTag: CLAN_TAG,
                    seasonId: '2026-09',
                },
            ],
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP1',
                    warUID: 'cwl-war-1',
                    state: 'warEnded',
                    roundNumber: 1,
                    preparationStartTime: 1_000,
                    startTime: 1_100,
                    endTime: 2_000,
                    withDetails: true,
                }),
                makeCwlWar({
                    opponentTag: '#OPP2',
                    warUID: 'cwl-war-2',
                    state: 'warEnded',
                    roundNumber: 2,
                    preparationStartTime: 3_000,
                    startTime: 3_100,
                    endTime: 4_000,
                    withDetails: false,
                }),
            ],
        };

        const result = await service.updateData(CLAN_TAG);

        expect(wasInTransactionDuringApiCall).toBe(false);
        expect(result.successFlag).toBe(true);
        expect(result.serviceName).toBe('ClanwarLeagueService');
        expect(result.clanTag).toBe(CLAN_TAG);
        expect(result.events).toHaveLength(2);

        const firstEvent = result.events[0];
        const secondEvent = result.events[1];
        if (
            firstEvent?.type !== APPLICATION_EVENT_TYPES.cwlRoundEnded ||
            secondEvent?.type !== APPLICATION_EVENT_TYPES.cwlRoundEnded
        ) {
            throw new Error('Expected ClanwarsLeagueRoundEndedEvent entries');
        }

        expect(firstEvent.cwlSeasonId).toBe(secondEvent.cwlSeasonId);
        expect(leagueRepo.getRoundInfo(firstEvent.warReference)).toEqual({
            season: String(firstEvent.cwlSeasonId),
            roundNumber: 1,
        });
        expect(leagueRepo.getRoundInfo(secondEvent.warReference)).toEqual({
            season: String(secondEvent.cwlSeasonId),
            roundNumber: 2,
        });

        const firstOverviews = clanwarRepo.getClanwarOverviews(firstEvent.warReference);
        expect(firstOverviews.home.clanTag).toBe(CLAN_TAG);
        expect(firstOverviews.opponent.clanTag).toBe('#OPP1');

        const firstStats = clanwarRepo.getClanwarAttackStats(firstEvent.warReference);
        expect(firstStats.attacksUsed).toBe(1);
        expect(firstStats.maxAttacks).toBe(2);
        expect(firstStats.totalAttackStars).toBe(3);

        expect(tableRowCount(db, 'cwl_seasons')).toBe(1);
        expect(tableRowCount(db, 'cwl_season_members')).toBe(2);
        expect(tableRowCount(db, 'wars')).toBe(2);
        expect(tableRowCount(db, 'war_clans')).toBe(4);
        expect(tableRowCount(db, 'attacks')).toBe(1);
        expect(tableRowCount(db, 'war_members')).toBe(2);

        // 2 rounds * 2 audiences (players + management) = 4 pending destinations
        const pending = domainEventsRepo.getPendingDestinations(50);
        expect(pending).toHaveLength(4);
        for (const dest of pending) {
            expect(dest.eventType).toBe('cwl_round_ended');
            expect(dest.payloadVersion).toBe(1);
        }
    });

    it('returns empty success without modifying DB when no active CWL season exists', async () => {
        const { db, clansRepo, apiClient, service } = setup();
        clansRepo.insertMinimalClan(CLAN_TAG);
        apiClient.leagueData = null;

        const result = await service.updateData(CLAN_TAG);

        expect(result.successFlag).toBe(true);
        expect(result.serviceName).toBe('ClanwarLeagueService');
        expect(result.clanTag).toBe(CLAN_TAG);
        expect(result.errorMsg).toBe('');
        expect(result.events).toHaveLength(0);
        expect(tableRowCount(db, 'cwl_seasons')).toBe(0);
        expect(tableRowCount(db, 'wars')).toBe(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);
    });

    it('returns SyncResult error when API fails and rethrows AbortError on shutdown cancellation', async () => {
        const { db, clansRepo, apiClient, service } = setup();
        clansRepo.insertMinimalClan(CLAN_TAG);

        apiClient.errorToThrow = new CocApiError('API unavailable', {
            kind: 'server_error',
            statusCode: 503,
            endpoint: '/clans/%232PPLQ/currentwar/leaguegroup',
        });
        const errorResult = await service.updateData(CLAN_TAG);
        expect(errorResult.successFlag).toBe(false);
        expect(errorResult.serviceName).toBe('ClanwarLeagueService');
        expect(errorResult.clanTag).toBe(CLAN_TAG);
        expect(errorResult.errorMsg).toContain('API unavailable');
        expect(errorResult.events).toHaveLength(0);

        apiClient.errorToThrow = new AbortError('CWL sync aborted');
        await expect(service.updateData(CLAN_TAG)).rejects.toBeInstanceOf(AbortError);

        apiClient.errorToThrow = null;
        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-09' },
            clanwarsLeagueMembers: [],
            warDetails: [],
        };
        const controller = new AbortController();
        controller.abort();
        await expect(service.updateData(CLAN_TAG, controller.signal)).rejects.toBeInstanceOf(
            AbortError,
        );

        expect(tableRowCount(db, 'cwl_seasons')).toBe(0);
        expect(tableRowCount(db, 'wars')).toBe(0);
    });

    it('generates CWL reminders across 3 checkpoints per round with deduplication and upserts idempotently', async () => {
        const round1Start = 1_700_100_000;
        const round1End = round1Start + 24 * SECONDS_PER_HOUR;
        const round2Start = round1End;
        const round2End = round2Start + 24 * SECONDS_PER_HOUR;

        const { db, clock, clansRepo, subscriptionRepo, domainEventsRepo, apiClient, service } =
            setup(round1Start);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.saveTelegramChat(5001, 0, 'Management');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');
        subscriptionRepo.subscribeToChat(5001, 0, CLAN_TAG, 'management');

        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-09' },
            clanwarsLeagueMembers: [
                {
                    playerTag: '#P1',
                    playerName: 'Alice',
                    townhallLevel: 14,
                    clanTag: CLAN_TAG,
                    seasonId: '2026-09',
                },
            ],
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP1',
                    warUID: 'cwl-round-1',
                    state: 'inWar',
                    roundNumber: 1,
                    preparationStartTime: round1Start - 24 * SECONDS_PER_HOUR,
                    startTime: round1Start,
                    endTime: round1End,
                    withDetails: false,
                }),
                makeCwlWar({
                    opponentTag: '#OPP2',
                    warUID: 'cwl-round-2',
                    state: 'preparation',
                    roundNumber: 2,
                    preparationStartTime: round1Start,
                    startTime: round2Start,
                    endTime: round2End,
                    withDetails: false,
                }),
            ],
        };

        // At round1Start: round 1 gets 'started', round 2 gets none
        const firstSync = await service.updateData(CLAN_TAG);
        expect(firstSync.successFlag).toBe(true);
        expect(firstSync.events).toHaveLength(1);
        const firstReminder = firstSync.events[0];
        expect(firstReminder).toMatchObject({
            type: APPLICATION_EVENT_TYPES.warReminder,
            clanTag: CLAN_TAG,
            endTime: round1End,
            warKind: WAR_REMINDER_WAR_KINDS.cwl,
            kind: WAR_REMINDER_KINDS.started,
        });
        if (firstReminder?.type !== APPLICATION_EVENT_TYPES.warReminder) {
            throw new Error('Expected WarReminderEvent');
        }
        const round1WarId = firstReminder.warId;

        // Repeat at same time -> idempotent
        await service.updateData(CLAN_TAG);
        expect(tableRowCount(db, 'cwl_seasons')).toBe(1);
        expect(tableRowCount(db, 'cwl_season_members')).toBe(1);
        expect(tableRowCount(db, 'wars')).toBe(2);
        expect(tableRowCount(db, 'war_clans')).toBe(4);
        expect(tableRowCount(db, 'domain_events')).toBe(1);
        expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(1);

        // Advance to round 1 6h left -> only six_hours_left emitted
        clock.setNow((round1End - 6 * SECONDS_PER_HOUR) * 1000);
        const sixHoursSync = await service.updateData(CLAN_TAG);
        expect(sixHoursSync.successFlag).toBe(true);
        expect(sixHoursSync.events).toHaveLength(1);
        expect(tableRowCount(db, 'domain_events')).toBe(2);

        // Advance to round 1 1h left -> only one_hour_left emitted
        clock.setNow((round1End - SECONDS_PER_HOUR) * 1000);
        const oneHourSync = await service.updateData(CLAN_TAG);
        expect(oneHourSync.successFlag).toBe(true);
        expect(oneHourSync.events).toHaveLength(1);
        expect(tableRowCount(db, 'domain_events')).toBe(3);

        // Advance to round 2 6h left (skipping round 2 started), round 1 ended
        clock.setNow((round2End - 6 * SECONDS_PER_HOUR) * 1000);
        apiClient.leagueData = {
            ...apiClient.leagueData,
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP1',
                    warUID: 'cwl-round-1',
                    state: 'warEnded',
                    roundNumber: 1,
                    preparationStartTime: round1Start - 24 * SECONDS_PER_HOUR,
                    startTime: round1Start,
                    endTime: round1End,
                    withDetails: false,
                }),
                makeCwlWar({
                    opponentTag: '#OPP2',
                    warUID: 'cwl-round-2',
                    state: 'inWar',
                    roundNumber: 2,
                    preparationStartTime: round1Start,
                    startTime: round2Start,
                    endTime: round2End,
                    withDetails: false,
                }),
            ],
        };

        const transitionSync = await service.updateData(CLAN_TAG);
        const transitionRepeat = await service.updateData(CLAN_TAG);
        expect(transitionSync.successFlag).toBe(true);
        expect(transitionRepeat.successFlag).toBe(true);

        const round2SixHours = transitionSync.events.find(
            (e) => e.type === APPLICATION_EVENT_TYPES.warReminder && e.warId !== round1WarId,
        );
        if (round2SixHours?.type !== APPLICATION_EVENT_TYPES.warReminder) {
            throw new Error('Expected round 2 WarReminderEvent');
        }
        const round2WarId = round2SixHours.warId;

        // Total domain events:
        //   round 1: 3 reminders + 1 cwl_round_ended
        //   round 2: 2 reminders (started [skipped without destinations] + six_hours_left)
        // = 6 unique domain events
        expect(tableRowCount(db, 'domain_events')).toBe(6);

        const pending = domainEventsRepo.getPendingDestinations(50);
        // 4 players-only active reminders + 2 destinations (players + management) for round 1 cwl_round_ended = 6
        expect(pending).toHaveLength(6);

        const reminderEventIds = pending
            .filter((d) => d.eventType === 'war_reminder')
            .map((d) => d.eventId);
        expect(reminderEventIds).toEqual([
            `${String(round1WarId)}:${WAR_REMINDER_KINDS.started}`,
            `${String(round1WarId)}:${WAR_REMINDER_KINDS.sixHoursLeft}`,
            `${String(round1WarId)}:${WAR_REMINDER_KINDS.oneHourLeft}`,
            `${String(round2WarId)}:${WAR_REMINDER_KINDS.sixHoursLeft}`,
        ]);
        for (const reminderDest of pending.filter((d) => d.eventType === 'war_reminder')) {
            expect(reminderDest.category).toBe('reminders');
            expect(JSON.parse(reminderDest.payload)).toMatchObject({ war_kind: 'cwl' });
        }
    });

    it('rolls back season, members, and all rounds atomically when saving a round or domain event fails', async () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, apiClient, service } =
            setup(10_000);
        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        // 1. Second round fails CHECK constraint -> entire season + round 1 rolled back
        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-09' },
            clanwarsLeagueMembers: [
                {
                    playerTag: '#P1',
                    playerName: 'Alice',
                    townhallLevel: 14,
                    clanTag: CLAN_TAG,
                    seasonId: '2026-09',
                },
            ],
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP1',
                    warUID: 'cwl-valid-1',
                    state: 'warEnded',
                    preparationStartTime: 1_000,
                    startTime: 1_100,
                    endTime: 2_000,
                    withDetails: false,
                }),
                makeCwlWar({
                    opponentTag: '#OPP2',
                    warUID: 'cwl-invalid-2',
                    state: 'warEnded',
                    warType: 'invalid' as CompleteClanwarData['clanwar']['warType'],
                    preparationStartTime: 3_000,
                    startTime: 3_100,
                    endTime: 4_000,
                    withDetails: false,
                }),
            ],
        };

        const invalidResult = await service.updateData(CLAN_TAG);
        expect(invalidResult.successFlag).toBe(false);
        expect(invalidResult.events).toHaveLength(0);
        expect(invalidResult.errorMsg.length).toBeGreaterThan(0);
        expect(tableRowCount(db, 'cwl_seasons')).toBe(0);
        expect(tableRowCount(db, 'cwl_season_members')).toBe(0);
        expect(tableRowCount(db, 'wars')).toBe(0);
        expect(tableRowCount(db, 'war_clans')).toBe(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);

        // 2. Domain event insert failure rolls back valid season + round
        apiClient.leagueData = {
            ...apiClient.leagueData,
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP1',
                    warUID: 'cwl-valid-1',
                    state: 'warEnded',
                    preparationStartTime: 1_000,
                    startTime: 1_100,
                    endTime: 2_000,
                    withDetails: false,
                }),
            ],
        };
        db.connection.exec(`
            CREATE TEMP TRIGGER reject_cwl_domain_event
            BEFORE INSERT ON domain_events
            BEGIN
                SELECT RAISE(ABORT, 'simulated cwl event failure');
            END;
        `);

        const failed = await service.updateData(CLAN_TAG);
        expect(failed.successFlag).toBe(false);
        expect(tableRowCount(db, 'cwl_seasons')).toBe(0);
        expect(tableRowCount(db, 'cwl_season_members')).toBe(0);
        expect(tableRowCount(db, 'wars')).toBe(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);
        expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(0);

        db.connection.exec('DROP TRIGGER reject_cwl_domain_event;');

        const recovered = await service.updateData(CLAN_TAG);
        expect(recovered.successFlag).toBe(true);
        expect(recovered.events).toHaveLength(1);
        expect(tableRowCount(db, 'cwl_seasons')).toBe(1);
        expect(tableRowCount(db, 'wars')).toBe(1);
        expect(tableRowCount(db, 'domain_events')).toBe(1);
    });

    it('persists original non-contiguous CWL round_number values and stays idempotent when earlier rounds appear later', async () => {
        const { db, clansRepo, leagueRepo, apiClient, service } = setup(10_000);
        clansRepo.insertMinimalClan(CLAN_TAG);

        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-09' },
            clanwarsLeagueMembers: [],
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP3',
                    warUID: 'cwl-round-3',
                    state: 'warEnded',
                    roundNumber: 3,
                    preparationStartTime: 3_000,
                    startTime: 3_100,
                    endTime: 4_000,
                    withDetails: false,
                }),
                makeCwlWar({
                    opponentTag: '#OPP5',
                    warUID: 'cwl-round-5',
                    state: 'warEnded',
                    roundNumber: 5,
                    preparationStartTime: 5_000,
                    startTime: 5_100,
                    endTime: 6_000,
                    withDetails: false,
                }),
            ],
        };

        const firstResult = await service.updateData(CLAN_TAG);
        expect(firstResult.successFlag).toBe(true);

        const savedRoundsAfterFirst = db.connection
            .prepare<[], { war_uid: string; round_number: number }>(
                'SELECT war_uid, round_number FROM wars ORDER BY round_number ASC;',
            )
            .all();
        expect(savedRoundsAfterFirst).toEqual([
            { war_uid: 'cwl-round-3', round_number: 3 },
            { war_uid: 'cwl-round-5', round_number: 5 },
        ]);

        // Repeat sync when round 2 becomes available later
        apiClient.leagueData = {
            ...apiClient.leagueData,
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP2',
                    warUID: 'cwl-round-2',
                    state: 'warEnded',
                    roundNumber: 2,
                    preparationStartTime: 2_000,
                    startTime: 2_100,
                    endTime: 3_000,
                    withDetails: false,
                }),
                ...apiClient.leagueData.warDetails,
            ],
        };

        const secondResult = await service.updateData(CLAN_TAG);
        expect(secondResult.successFlag).toBe(true);

        const savedRoundsAfterSecond = db.connection
            .prepare<[], { war_uid: string; round_number: number }>(
                'SELECT war_uid, round_number FROM wars ORDER BY round_number ASC;',
            )
            .all();
        expect(savedRoundsAfterSecond).toEqual([
            { war_uid: 'cwl-round-2', round_number: 2 },
            { war_uid: 'cwl-round-3', round_number: 3 },
            { war_uid: 'cwl-round-5', round_number: 5 },
        ]);

        for (const event of secondResult.events) {
            if (event.type !== APPLICATION_EVENT_TYPES.cwlRoundEnded) {
                continue;
            }
            const row = db.connection
                .prepare<[number], { war_uid: string; round_number: number }>(
                    'SELECT war_uid, round_number FROM wars WHERE war_id = ?;',
                )
                .get(event.warReference.warId);
            expect(leagueRepo.getRoundInfo(event.warReference)).toEqual({
                season: String(event.cwlSeasonId),
                roundNumber: row?.round_number,
            });
        }
    });

    it('preserves wars.round_number end-to-end with CocApiClient across #0 placeholders and temporary 404 responses', async () => {
        const {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
        } = setup(1_790_000_000);
        const txManager = new TransactionManager(db);
        const serializer = new DomainEventPayloadSerializer();
        const recorder = new DomainEventRecorder(serializer, subscriptionRepo, domainEventsRepo);

        clansRepo.insertMinimalClan(CLAN_TAG);

        let round2Available = false;
        const server = await startLoopbackServer(
            (req, res) => {
                const sendJson = (status: number, body: unknown): void => {
                    res.statusCode = status;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify(body));
                };

                switch (req.url) {
                    case '/clans/%232PPLQ/currentwar/leaguegroup':
                        sendJson(200, {
                            state: 'inWar',
                            season: '2026-09',
                            clans: [
                                {
                                    tag: CLAN_TAG,
                                    members: [{ tag: '#P1', name: 'Alice', townHallLevel: 14 }],
                                },
                            ],
                            rounds: [
                                { warTags: ['#0', '#0'] },
                                { warTags: ['#WAR_R2_TEMP_404'] },
                                { warTags: ['#WAR_R3_OURS'] },
                                { warTags: ['#0'] },
                                { warTags: ['#WAR_R5_OURS'] },
                            ],
                        });
                        return;

                    case '/clanwarleagues/wars/%23WAR_R2_TEMP_404':
                        if (!round2Available) {
                            sendJson(404, { reason: 'notFound' });
                            return;
                        }
                        sendJson(200, {
                            state: 'warEnded',
                            teamSize: 15,
                            preparationStartTime: '20260902T000000.000Z',
                            startTime: '20260903T000000.000Z',
                            endTime: '20260904T000000.000Z',
                            clan: { tag: CLAN_TAG, name: 'Home Clan', members: [] },
                            opponent: { tag: '#OPP2', name: 'Opponent 2', members: [] },
                        });
                        return;

                    case '/clanwarleagues/wars/%23WAR_R3_OURS':
                        sendJson(200, {
                            state: 'warEnded',
                            teamSize: 15,
                            preparationStartTime: '20260903T000000.000Z',
                            startTime: '20260904T000000.000Z',
                            endTime: '20260905T000000.000Z',
                            clan: { tag: CLAN_TAG, name: 'Home Clan', members: [] },
                            opponent: { tag: '#OPP3', name: 'Opponent 3', members: [] },
                        });
                        return;

                    case '/clanwarleagues/wars/%23WAR_R5_OURS':
                        sendJson(200, {
                            state: 'inWar',
                            teamSize: 15,
                            preparationStartTime: '20260905T000000.000Z',
                            startTime: '20260906T000000.000Z',
                            endTime: '20260907T000000.000Z',
                            clan: { tag: '#OPP5', name: 'Opponent 5', members: [] },
                            opponent: { tag: CLAN_TAG, name: 'Home Clan', members: [] },
                        });
                        return;

                    default:
                        sendJson(404, { reason: 'notFound' });
                }
            },
            { tls: true },
        );

        const apiClient = new CocApiClient({
            token: 'test-token',
            baseUrl: server.baseUrl,
            ...(server.trustedDispatcher !== undefined
                ? { dispatcher: server.trustedDispatcher }
                : {}),
        });

        try {
            const service = new ClanwarLeagueService(
                clanwarRepo,
                leagueRepo,
                apiClient,
                txManager,
                recorder,
                clock,
            );

            // Sync 1: round 1 is #0, round 2 is 404, round 4 is #0 -> only rounds 3 and 5 saved
            const firstSync = await service.updateData(CLAN_TAG);
            expect(firstSync.successFlag).toBe(true);

            const rowsAfterFirst = db.connection
                .prepare<[], { war_uid: string; round_number: number }>(
                    'SELECT war_uid, round_number FROM wars ORDER BY round_number ASC;',
                )
                .all();
            expect(rowsAfterFirst).toEqual([
                { war_uid: '#2PPLQ_#2PPLQ_#OPP3_20260903T000000', round_number: 3 },
                { war_uid: '#2PPLQ_#2PPLQ_#OPP5_20260905T000000', round_number: 5 },
            ]);

            // Sync 2: temporary 404 on round 2 resolves -> round 2 saved with round_number = 2, 3 and 5 unchanged
            round2Available = true;
            const secondSync = await service.updateData(CLAN_TAG);
            expect(secondSync.successFlag).toBe(true);

            const rowsAfterSecond = db.connection
                .prepare<[], { war_uid: string; round_number: number }>(
                    'SELECT war_uid, round_number FROM wars ORDER BY round_number ASC;',
                )
                .all();
            expect(rowsAfterSecond).toEqual([
                { war_uid: '#2PPLQ_#2PPLQ_#OPP2_20260902T000000', round_number: 2 },
                { war_uid: '#2PPLQ_#2PPLQ_#OPP3_20260903T000000', round_number: 3 },
                { war_uid: '#2PPLQ_#2PPLQ_#OPP5_20260905T000000', round_number: 5 },
            ]);
        } finally {
            await apiClient.close();
            await server.close();
        }
    });

    it.each([
        { label: 'A then B', order: ['#CLAN_A', '#CLAN_B'] as const },
        { label: 'B then A', order: ['#CLAN_B', '#CLAN_A'] as const },
    ])(
        'isolates CWL round results, rosters, attacks, seasons, and shared-chat reports for two tracked opponents ($label)',
        async ({ order }) => {
            const {
                db,
                clock,
                clansRepo,
                clanwarRepo,
                leagueRepo,
                subscriptionRepo,
                domainEventsRepo,
            } = setup(1_800_000_000);
            const txManager = new TransactionManager(db);
            const serializer = new DomainEventPayloadSerializer();
            const recorder = new DomainEventRecorder(
                serializer,
                subscriptionRepo,
                domainEventsRepo,
            );
            const notificationRepo = new NotificationRepo(db);
            const raidRepo = new RaidRepo(db);
            const notificationService = new NotificationService({
                notificationRepo,
                clansRepo,
                clanwarRepo,
                clanwarsLeagueRepo: leagueRepo,
                raidRepo,
                subscriptionRepo,
            });
            const domainEventWorker = new DomainEventWorker({
                domainEventsRepo,
                transactionManager: txManager,
                deserializer: new DomainEventPayloadDeserializer(),
                materializer: notificationService,
                clock,
            });

            const CLAN_A = '#CLAN_A';
            const CLAN_B = '#CLAN_B';
            const SHARED_PLAYERS_CHAT = -100999;
            const SHARED_MANAGEMENT_CHAT = 500999;

            clansRepo.insertMinimalClan(CLAN_A);
            clansRepo.insertMinimalClan(CLAN_B);
            subscriptionRepo.saveTelegramChat(SHARED_PLAYERS_CHAT, 0, 'Shared Players');
            subscriptionRepo.saveTelegramChat(SHARED_MANAGEMENT_CHAT, 0, 'Shared Management');
            subscriptionRepo.subscribeToChat(SHARED_PLAYERS_CHAT, 0, CLAN_A, 'players');
            subscriptionRepo.subscribeToChat(SHARED_PLAYERS_CHAT, 0, CLAN_B, 'players');
            subscriptionRepo.subscribeToChat(SHARED_MANAGEMENT_CHAT, 0, CLAN_A, {
                preset: 'management',
                mirrorRuleEnabled: true,
            });
            subscriptionRepo.subscribeToChat(SHARED_MANAGEMENT_CHAT, 0, CLAN_B, {
                preset: 'management',
                mirrorRuleEnabled: true,
            });

            const leagueGroupBody = {
                state: 'inWar',
                season: '2026-10',
                clans: [
                    {
                        tag: CLAN_A,
                        members: [
                            { tag: '#A1', name: 'Alice', townHallLevel: 16 },
                            { tag: '#A2', name: 'Anton', townHallLevel: 15 },
                        ],
                    },
                    {
                        tag: CLAN_B,
                        members: [
                            { tag: '#B1', name: 'Boris', townHallLevel: 16 },
                            { tag: '#B2', name: 'Bella', townHallLevel: 15 },
                        ],
                    },
                ],
                rounds: [{ warTags: ['#0'] }, { warTags: ['#WAR_AB'] }],
            };

            const sharedCwlWarBody = {
                state: 'warEnded',
                teamSize: 2,
                preparationStartTime: '20261002T000000.000Z',
                startTime: '20261003T000000.000Z',
                endTime: '20261004T000000.000Z',
                clan: {
                    tag: CLAN_A,
                    name: 'Clan Alpha',
                    clanLevel: 20,
                    attacks: 1,
                    stars: 3,
                    destructionPercentage: 100.0,
                    members: [
                        {
                            tag: '#A1',
                            name: 'Alice',
                            townhallLevel: 16,
                            mapPosition: 1,
                            attacks: [
                                {
                                    defenderTag: '#B1',
                                    stars: 3,
                                    destructionPercentage: 100.0,
                                    order: 1,
                                    duration: 105,
                                },
                            ],
                        },
                        {
                            tag: '#A2',
                            name: 'Anton',
                            townhallLevel: 15,
                            mapPosition: 2,
                        },
                    ],
                },
                opponent: {
                    tag: CLAN_B,
                    name: 'Clan Beta',
                    clanLevel: 18,
                    attacks: 1,
                    stars: 1,
                    destructionPercentage: 55.0,
                    members: [
                        {
                            tag: '#B1',
                            name: 'Boris',
                            townhallLevel: 16,
                            mapPosition: 1,
                            attacks: [
                                {
                                    defenderTag: '#A2',
                                    stars: 1,
                                    destructionPercentage: 55.0,
                                    order: 2,
                                    duration: 135,
                                },
                            ],
                        },
                        {
                            tag: '#B2',
                            name: 'Bella',
                            townhallLevel: 15,
                            mapPosition: 2,
                        },
                    ],
                },
            };

            const server = await startLoopbackServer(
                (req, res) => {
                    const sendJson = (status: number, body: unknown): void => {
                        res.statusCode = status;
                        res.setHeader('Content-Type', 'application/json');
                        res.end(JSON.stringify(body));
                    };

                    switch (req.url) {
                        case '/clans/%23CLAN_A/currentwar/leaguegroup':
                        case '/clans/%23CLAN_B/currentwar/leaguegroup':
                            sendJson(200, leagueGroupBody);
                            return;
                        case '/clanwarleagues/wars/%23WAR_AB':
                            sendJson(200, sharedCwlWarBody);
                            return;
                        default:
                            sendJson(404, { reason: 'notFound' });
                    }
                },
                { tls: true },
            );

            const apiClient = new CocApiClient({
                token: 'test-token',
                baseUrl: server.baseUrl,
                ...(server.trustedDispatcher !== undefined
                    ? { dispatcher: server.trustedDispatcher }
                    : {}),
            });

            try {
                const service = new ClanwarLeagueService(
                    clanwarRepo,
                    leagueRepo,
                    apiClient,
                    txManager,
                    recorder,
                    clock,
                );

                const results = new Map<
                    string,
                    Awaited<ReturnType<ClanwarLeagueService['updateData']>>
                >();
                for (const tag of order) {
                    results.set(tag, await service.updateData(tag));
                }
                for (const tag of order) {
                    const repeated = await service.updateData(tag);
                    expect(repeated.successFlag).toBe(true);
                }

                const eventA = results.get(CLAN_A)?.events[0];
                const eventB = results.get(CLAN_B)?.events[0];
                expect(eventA?.type).toBe(APPLICATION_EVENT_TYPES.cwlRoundEnded);
                expect(eventB?.type).toBe(APPLICATION_EVENT_TYPES.cwlRoundEnded);
                if (
                    eventA?.type !== APPLICATION_EVENT_TYPES.cwlRoundEnded ||
                    eventB?.type !== APPLICATION_EVENT_TYPES.cwlRoundEnded
                ) {
                    throw new Error('Expected ClanwarsLeagueRoundEndedEvent for both clans');
                }

                const refA = eventA.warReference;
                const refB = eventB.warReference;
                expect(refA.warId).not.toBe(refB.warId);
                expect(eventA.cwlSeasonId).not.toBe(eventB.cwlSeasonId);

                const warRows = db.connection
                    .prepare<
                        [],
                        {
                            war_uid: string;
                            clan_tag: string;
                            round_number: number;
                            season_id: number;
                        }
                    >(
                        'SELECT war_uid, clan_tag, round_number, season_id FROM wars ORDER BY clan_tag ASC;',
                    )
                    .all();
                expect(warRows).toEqual([
                    {
                        war_uid: '#CLAN_A_#CLAN_A_#CLAN_B_20261002T000000',
                        clan_tag: CLAN_A,
                        round_number: 2,
                        season_id: eventA.cwlSeasonId,
                    },
                    {
                        war_uid: '#CLAN_B_#CLAN_A_#CLAN_B_20261002T000000',
                        clan_tag: CLAN_B,
                        round_number: 2,
                        season_id: eventB.cwlSeasonId,
                    },
                ]);

                // Overviews, rosters, attacks, and discipline are isolated
                const overviewA = clanwarRepo.getClanwarOverviews(refA);
                expect(overviewA.home).toMatchObject({
                    clanTag: CLAN_A,
                    clanName: 'Clan Alpha',
                    stars: 3,
                    destructionPercentage: 100.0,
                });
                expect(overviewA.opponent).toMatchObject({
                    clanTag: CLAN_B,
                    clanName: 'Clan Beta',
                    stars: 1,
                    destructionPercentage: 55.0,
                });

                const overviewB = clanwarRepo.getClanwarOverviews(refB);
                expect(overviewB.home).toMatchObject({
                    clanTag: CLAN_B,
                    clanName: 'Clan Beta',
                    stars: 1,
                    destructionPercentage: 55.0,
                });
                expect(overviewB.opponent).toMatchObject({
                    clanTag: CLAN_A,
                    clanName: 'Clan Alpha',
                    stars: 3,
                    destructionPercentage: 100.0,
                });

                expect(clanwarRepo.getHomeMemberTags(refA).sort()).toEqual(['#A1', '#A2']);
                expect(clanwarRepo.getHomeMemberTags(refB).sort()).toEqual(['#B1', '#B2']);

                expect(clanwarRepo.getSlackersWithNoAttacks(refA)).toEqual([
                    { playerTag: '#A2', playerName: 'Anton' },
                ]);
                expect(clanwarRepo.getSlackersWithNoAttacks(refB)).toEqual([
                    { playerTag: '#B2', playerName: 'Bella' },
                ]);

                expect(clanwarRepo.getPlayersWithFirstAttackNotOnMirror(refA)).toEqual([]);
                expect(clanwarRepo.getPlayersWithFirstAttackNotOnMirror(refB)).toEqual([
                    {
                        attackerTag: '#B1',
                        attackerName: 'Boris',
                        attackerPosition: 1,
                        defenderPosition: 2,
                    },
                ]);

                // Materialize and verify shared Telegram chats receive both CWL reports
                domainEventWorker.processPending();

                const notifications = notificationRepo.getPending(50);
                const sharedPlayersCwl = notifications.filter(
                    (n) => n.chatId === SHARED_PLAYERS_CHAT && n.eventType === 'cwl_round_ended',
                );
                expect(sharedPlayersCwl).toHaveLength(2);
                expect(
                    sharedPlayersCwl.some(
                        (n) =>
                            n.messageText.includes('ВТОРОМУ') &&
                            n.messageText.includes('Clan Alpha') &&
                            n.messageText.includes('3 - 1') &&
                            n.messageText.includes('Итог: Победа'),
                    ),
                ).toBe(true);
                expect(
                    sharedPlayersCwl.some(
                        (n) =>
                            n.messageText.includes('ВТОРОМУ') &&
                            n.messageText.includes('Clan Beta') &&
                            n.messageText.includes('1 - 3') &&
                            n.messageText.includes('Итог: Поражение'),
                    ),
                ).toBe(true);

                const sharedManagementCwl = notifications.filter(
                    (n) => n.chatId === SHARED_MANAGEMENT_CHAT && n.eventType === 'cwl_violations',
                );
                expect(sharedManagementCwl).toHaveLength(2);
                expect(
                    sharedManagementCwl.some(
                        (n) =>
                            n.messageText.includes('Anton [0/1]') &&
                            !n.messageText.includes('Bella'),
                    ),
                ).toBe(true);
                expect(
                    sharedManagementCwl.some(
                        (n) =>
                            n.messageText.includes('Bella [0/1]') &&
                            n.messageText.includes('Boris') &&
                            !n.messageText.includes('Anton'),
                    ),
                ).toBe(true);
            } finally {
                await apiClient.close();
                await server.close();
            }
        },
    );

    it('emits only the newest CWL reminder on late start and downtime recovery, skipping missed points and rendering actual time', async () => {
        const round1Start = 1_700_100_000;
        const round1End = round1Start + 24 * SECONDS_PER_HOUR;
        const round2Start = round1End;
        const round2End = round2Start + 24 * SECONDS_PER_HOUR;

        // Late start: 21 minutes before round 1 ends
        const {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(round1End - 21 * 60);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-09' },
            clanwarsLeagueMembers: [],
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP1',
                    warUID: 'cwl-late-round-1',
                    state: 'inWar',
                    roundNumber: 1,
                    preparationStartTime: round1Start - 24 * SECONDS_PER_HOUR,
                    startTime: round1Start,
                    endTime: round1End,
                    withDetails: false,
                }),
            ],
        };

        // 1. Late start in final hour of round 1 -> only one_hour_left sent; started & 6h skipped without destinations
        const lateSync = await service.updateData(CLAN_TAG);
        expect(lateSync.successFlag).toBe(true);
        expect(lateSync.events).toHaveLength(1);
        const r1Reminder = lateSync.events[0];
        if (r1Reminder?.type !== APPLICATION_EVENT_TYPES.warReminder) {
            throw new Error('Expected CWL WarReminderEvent');
        }
        expect(r1Reminder.warKind).toBe(WAR_REMINDER_WAR_KINDS.cwl);
        expect(r1Reminder.kind).toBe(WAR_REMINDER_KINDS.oneHourLeft);
        expect(r1Reminder.remainingSeconds).toBe(21 * 60);
        expect(tableRowCount(db, 'domain_events')).toBe(3);

        // Repeat sync 5 minutes later -> idempotent
        clock.setNow((round1End - 16 * 60) * 1000);
        await service.updateData(CLAN_TAG);
        expect(tableRowCount(db, 'domain_events')).toBe(3);
        expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(1);

        // 2. Downtime through round 2 start; recover at 4h 10m left in round 2
        clock.setNow((round2End - 4 * SECONDS_PER_HOUR - 10 * 60) * 1000);
        apiClient.leagueData = {
            ...apiClient.leagueData,
            warDetails: [
                makeCwlWar({
                    opponentTag: '#OPP2',
                    warUID: 'cwl-late-round-2',
                    state: 'inWar',
                    roundNumber: 2,
                    preparationStartTime: round1Start,
                    startTime: round2Start,
                    endTime: round2End,
                    withDetails: false,
                }),
            ],
        };

        const recoverySync = await service.updateData(CLAN_TAG);
        expect(recoverySync.successFlag).toBe(true);
        expect(recoverySync.events).toHaveLength(1);
        const r2Reminder = recoverySync.events[0];
        if (r2Reminder?.type !== APPLICATION_EVENT_TYPES.warReminder) {
            throw new Error('Expected round 2 CWL WarReminderEvent');
        }
        expect(r2Reminder.kind).toBe(WAR_REMINDER_KINDS.sixHoursLeft);
        expect(r2Reminder.remainingSeconds).toBe(4 * SECONDS_PER_HOUR + 10 * 60);

        // 3 events from round 1 + 2 events from round 2 (started skipped + 6h active) = 5 domain_events, 2 destinations
        expect(tableRowCount(db, 'domain_events')).toBe(5);
        const pending = domainEventsRepo.getPendingDestinations(50);
        expect(pending.map((d) => d.eventId)).toEqual([
            `${String(r1Reminder.warId)}:${WAR_REMINDER_KINDS.oneHourLeft}`,
            `${String(r2Reminder.warId)}:${WAR_REMINDER_KINDS.sixHoursLeft}`,
        ]);

        // Materialize and verify actual remaining times in notification texts
        const txManager = new TransactionManager(db);
        const notificationRepo = new NotificationRepo(db);
        const notificationService = new NotificationService({
            notificationRepo,
            clansRepo,
            clanwarRepo,
            clanwarsLeagueRepo: leagueRepo,
            raidRepo: new RaidRepo(db),
        });
        const worker = new DomainEventWorker({
            domainEventsRepo,
            transactionManager: txManager,
            deserializer: new DomainEventPayloadDeserializer(),
            materializer: notificationService,
            clock,
        });
        worker.processPending();

        const allMaterialized = db.connection
            .prepare<[], { event_id: string; message_text: string }>(
                'SELECT event_id, message_text FROM notifications ORDER BY id;',
            )
            .all();
        expect(allMaterialized).toHaveLength(2);
        expect(allMaterialized[0]?.message_text).toContain(
            'До окончания раунда ЛВК осталась 21 минута',
        );
        expect(allMaterialized[1]?.message_text).toContain(
            'До окончания раунда ЛВК осталось 4 часа 10 минут',
        );

        // At round 2 clock time, round 1 has already ended so only round 2's reminder is still deliverable
        const deliverable = notificationRepo.getPending(10, clock.nowEpochSeconds());
        expect(deliverable).toHaveLength(1);
        expect(deliverable[0]?.messageText).toContain(
            'До окончания раунда ЛВК осталось 4 часа 10 минут',
        );
    });

    it('captures CWL attack snapshots (counter with /cwl at 6h, compact list at 1h, and all-used) end-to-end', async () => {
        const startTime = 1_703_980_800;
        const endTime = 1_704_067_200;
        const {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(endTime - 6 * SECONDS_PER_HOUR);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        const baseRound = makeCwlWar({
            opponentTag: '#OPP1',
            warUID: 'cwl-snap-r1',
            state: 'inWar',
            roundNumber: 1,
            preparationStartTime: startTime - 24 * SECONDS_PER_HOUR,
            startTime,
            endTime,
            withDetails: true,
        });
        const roundWithMembers: CompleteClanwarsLeagueRoundData = {
            ...baseRound,
            clanwar: { ...baseRound.clanwar, teamSize: 3, attacksPerMember: 1 },
            members: [
                [
                    {
                        clanTag: CLAN_TAG,
                        playerTag: '#P1',
                        playerName: 'Alice',
                        townhallLevel: 16,
                        mapPosition: 1,
                    },
                    {
                        clanTag: CLAN_TAG,
                        playerTag: '#P2',
                        playerName: 'Bob',
                        townhallLevel: 15,
                        mapPosition: 2,
                    },
                    {
                        clanTag: CLAN_TAG,
                        playerTag: '#P3',
                        playerName: 'Bob',
                        townhallLevel: 14,
                        mapPosition: 3,
                    },
                ],
                baseRound.members[1],
            ],
        };

        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-09' },
            clanwarsLeagueMembers: [],
            warDetails: [roundWithMembers],
        };

        // 6h left -> counter with /cwl (2 of 3 pending: #P1 attacked, #P2 & #P3 pending)
        const sixHours = await service.updateData(CLAN_TAG);
        expect(sixHours.events).toHaveLength(1);
        const sixHoursEvent = sixHours.events[0];
        if (sixHoursEvent?.type !== APPLICATION_EVENT_TYPES.warReminder) {
            throw new Error('Expected CWL six_hours_left WarReminderEvent');
        }
        expect(sixHoursEvent.attackSnapshot).toEqual({
            snapshotAt: endTime - 6 * SECONDS_PER_HOUR,
            totalParticipants: 3,
            pendingParticipantsCount: 2,
        });

        // 1h left -> compact list with duplicate nicks disambiguated
        clock.setNow((endTime - SECONDS_PER_HOUR) * 1000);
        const oneHour = await service.updateData(CLAN_TAG);
        const oneHourEvent = oneHour.events[0];
        if (oneHourEvent?.type !== APPLICATION_EVENT_TYPES.warReminder) {
            throw new Error('Expected CWL one_hour_left WarReminderEvent');
        }
        expect(oneHourEvent.attackSnapshot).toEqual({
            snapshotAt: endTime - SECONDS_PER_HOUR,
            totalParticipants: 3,
            pendingParticipantsCount: 2,
            pendingPlayers: [
                { playerTag: '#P2', playerName: 'Bob', attacksUsed: 0, maxAttacks: 1 },
                { playerTag: '#P3', playerName: 'Bob', attacksUsed: 0, maxAttacks: 1 },
            ],
        });

        const txManager = new TransactionManager(db);
        const notificationRepo = new NotificationRepo(db);
        const notificationService = new NotificationService({
            notificationRepo,
            clansRepo,
            clanwarRepo,
            clanwarsLeagueRepo: leagueRepo,
            raidRepo: new RaidRepo(db),
            subscriptionRepo,
        });
        const worker = new DomainEventWorker({
            domainEventsRepo,
            transactionManager: txManager,
            deserializer: new DomainEventPayloadDeserializer(),
            materializer: notificationService,
            clock,
        });
        worker.processPending();

        const rows = db.connection
            .prepare<[], { message_text: string }>(
                'SELECT message_text FROM notifications ORDER BY id;',
            )
            .all();
        expect(rows).toHaveLength(2);
        expect(rows[0]?.message_text).toContain('Ещё не атаковали: 2 из 3 — список: /cwl');
        expect(rows[0]?.message_text).toContain('по данным на 21:00 (UTC+3)');
        expect(rows[1]?.message_text).toContain('Ещё не атаковали (2): Bob (#P2), Bob (#P3)');
        expect(rows[1]?.message_text).toContain('по данным на 02:00 (UTC+3)');
    });

    it('upgrades a war previously stored by ClanwarService (regular -> cwl) without polluting regular analytics', async () => {
        const {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(1_700_050_000);

        clansRepo.insertMinimalClan(CLAN_TAG);
        const txManager = new TransactionManager(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        // Two legitimate completed regular wars before and after the overlapping war
        const olderRegular = clanwarRepo.saveCompleteClanwarData(
            {
                warUID: 'regular-older',
                clanTag: CLAN_TAG,
                state: 'warEnded',
                warType: WAR_TYPES.regular,
                teamSize: 15,
                attacksPerMember: 2,
                preparationStartTime: 1_700_001_000,
                startTime: 1_700_002_000,
                endTime: 1_700_003_000,
                seasonId: null,
                roundNumber: null,
            },
            makeCwlWar({
                opponentTag: '#REG-OLD',
                warUID: 'regular-older',
                state: 'warEnded',
                preparationStartTime: 1_700_001_000,
                startTime: 1_700_002_000,
                endTime: 1_700_003_000,
            }).clans,
            [],
            [[], []],
            1_700_003_100,
        );
        const currentRegular = clanwarRepo.saveCompleteClanwarData(
            {
                warUID: 'regular-current',
                clanTag: CLAN_TAG,
                state: 'warEnded',
                warType: WAR_TYPES.regular,
                teamSize: 15,
                attacksPerMember: 2,
                preparationStartTime: 1_700_030_000,
                startTime: 1_700_031_000,
                endTime: 1_700_032_000,
                seasonId: null,
                roundNumber: null,
            },
            makeCwlWar({
                opponentTag: '#REG-CUR',
                warUID: 'regular-current',
                state: 'warEnded',
                preparationStartTime: 1_700_030_000,
                startTime: 1_700_031_000,
                endTime: 1_700_032_000,
            }).clans,
            [],
            [[], []],
            1_700_032_100,
        );

        const sharedWarUID = `${CLAN_TAG}_${CLAN_TAG}_#CWL-OPP_20261202T100000`;
        const cwlRound = makeCwlWar({
            opponentTag: '#CWL-OPP',
            warUID: sharedWarUID,
            state: 'warEnded',
            roundNumber: 2,
            preparationStartTime: 1_700_010_000,
            startTime: 1_700_015_000,
            endTime: 1_700_020_000,
        });

        // 1. Regular ClanwarService discovers the war first and stores it as regular
        const regularApiClient: ClanwarApiClient = {
            getCompleteClanwarData: () =>
                Promise.resolve({
                    clanwar: {
                        ...cwlRound.clanwar,
                        state: 'inWar',
                        warType: WAR_TYPES.regular,
                        teamSize: 15,
                        attacksPerMember: 2,
                        startTime: 0,
                        endTime: 0,
                        seasonId: null,
                        roundNumber: null,
                    },
                    clans: cwlRound.clans,
                    attacks: cwlRound.attacks,
                    members: cwlRound.members,
                }),
        };
        const regularService = new ClanwarService(
            clanwarRepo,
            regularApiClient,
            txManager,
            recorder,
            clock,
        );
        const regularResult = await regularService.updateData(CLAN_TAG);
        expect(regularResult.successFlag).toBe(true);

        // 2. ClanwarLeagueService rediscovers the same war_uid and upgrades it to CWL
        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-12' },
            clanwarsLeagueMembers: [],
            warDetails: [
                {
                    ...cwlRound,
                    clanwar: {
                        ...cwlRound.clanwar,
                        teamSize: 30,
                        attacksPerMember: 1,
                    },
                },
            ],
        };
        const cwlResult = await service.updateData(CLAN_TAG);
        expect(cwlResult.successFlag).toBe(true);
        expect(cwlResult.events).toHaveLength(1);
        const endedEvent = cwlResult.events[0];
        if (endedEvent?.type !== APPLICATION_EVENT_TYPES.cwlRoundEnded) {
            throw new Error('Expected cwlRoundEnded event');
        }

        // Metadata was upgraded in-place on the same row
        const upgradedRow = db.connection
            .prepare<
                [string],
                {
                    war_id: number;
                    state: string;
                    war_type: string;
                    team_size: number;
                    attacks_per_member: number;
                    start_time: number;
                    end_time: number;
                    season_id: number | null;
                    round_number: number | null;
                    is_complete: number;
                }
            >(
                `SELECT war_id, state, war_type, team_size, attacks_per_member,
                        start_time, end_time, season_id, round_number, is_complete
                 FROM wars WHERE war_uid = ?;`,
            )
            .get(sharedWarUID);
        expect(upgradedRow).toEqual({
            war_id: endedEvent.warReference.warId,
            state: 'warEnded',
            war_type: WAR_TYPES.cwl,
            team_size: 30,
            attacks_per_member: 1,
            start_time: 1_700_015_000,
            end_time: 1_700_020_000,
            season_id: endedEvent.cwlSeasonId,
            round_number: 2,
            is_complete: 1,
        });

        expect(leagueRepo.getRoundInfo(endedEvent.warReference)).toEqual({
            season: String(endedEvent.cwlSeasonId),
            roundNumber: 2,
        });
        expect(leagueRepo.getSeasonProgressSummary(CLAN_TAG, endedEvent.cwlSeasonId)).toEqual({
            seasonLabel: '2026-12',
            completedRounds: 1,
            victories: 1,
            defeats: 0,
            draws: 0,
            totalStars: 3,
        });

        // Regular war history and analytics are completely clean
        expect(clanwarRepo.getPreviousClanwars(currentRegular, 5).map((r) => r.warId)).toEqual([
            olderRegular.warId,
        ]);
        expect(clanwarRepo.countSkippedIncompleteClanwars(currentRegular, 5)).toBe(0);
        expect(clanwarRepo.getLatestCompletedRegularWar(CLAN_TAG)?.warId).toBe(
            currentRegular.warId,
        );
        expect(clanwarRepo.getLatestCompletedRegularWarReference(CLAN_TAG)?.reference.warId).toBe(
            currentRegular.warId,
        );
    });

    it('corrects CWL round_number when a subsequent league sync provides the authoritative round index', async () => {
        const { db, clansRepo, leagueRepo, apiClient, service } = setup(1_700_050_000);
        clansRepo.insertMinimalClan(CLAN_TAG);

        const baseRound = makeCwlWar({
            opponentTag: '#CWL-OPP-FIX',
            warUID: 'cwl-round-correction',
            state: 'inWar',
            roundNumber: 1,
            preparationStartTime: 1_700_010_000,
            startTime: 1_700_015_000,
            endTime: 1_700_020_000,
        });

        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-12' },
            clanwarsLeagueMembers: [],
            warDetails: [baseRound],
        };
        const firstSync = await service.updateData(CLAN_TAG);
        expect(firstSync.successFlag).toBe(true);

        // Next sync reports the corrected round_number = 4 and warEnded
        apiClient.leagueData = {
            clanwarsLeagueSeason: { clanTag: CLAN_TAG, seasonId: '2026-12' },
            clanwarsLeagueMembers: [],
            warDetails: [
                {
                    ...baseRound,
                    roundNumber: 4,
                    clanwar: {
                        ...baseRound.clanwar,
                        state: 'warEnded',
                        roundNumber: 4,
                    },
                },
            ],
        };
        const secondSync = await service.updateData(CLAN_TAG);
        expect(secondSync.successFlag).toBe(true);

        const endedEvent = secondSync.events[0];
        if (endedEvent?.type !== APPLICATION_EVENT_TYPES.cwlRoundEnded) {
            throw new Error('Expected cwlRoundEnded event');
        }

        expect(tableRowCount(db, 'wars')).toBe(1);
        expect(leagueRepo.getRoundInfo(endedEvent.warReference)).toEqual({
            season: String(endedEvent.cwlSeasonId),
            roundNumber: 4,
        });
    });

    it('rejects CWL league group or war round schema errors before any SQLite writes and events', async () => {
        const {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
        } = setup(1_790_000_000);
        const txManager = new TransactionManager(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        let scenario: 'bad-group-member' | 'bad-round-time' = 'bad-group-member';
        const server = await startLoopbackServer(
            (req, res) => {
                const sendJson = (status: number, body: unknown): void => {
                    res.statusCode = status;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify(body));
                };

                if (req.url === '/clans/%232PPLQ/currentwar/leaguegroup') {
                    if (scenario === 'bad-group-member') {
                        sendJson(200, {
                            state: 'inWar',
                            season: '2026-09',
                            clans: [{ tag: CLAN_TAG, members: [{ name: 'No Tag' }] }],
                            rounds: [{ warTags: ['#WAR1'] }],
                        });
                        return;
                    }
                    sendJson(200, {
                        state: 'inWar',
                        season: '2026-09',
                        clans: [
                            {
                                tag: CLAN_TAG,
                                members: [{ tag: '#P1', name: 'Alice', townHallLevel: 16 }],
                            },
                        ],
                        rounds: [{ warTags: ['#WAR1'] }],
                    });
                    return;
                }

                if (req.url === '/clanwarleagues/wars/%23WAR1') {
                    sendJson(200, {
                        state: 'inWar',
                        teamSize: 15,
                        preparationStartTime: '20260901T000000.000Z',
                        startTime: '20260902T000000.000Z',
                        endTime: '00000000T00000',
                        clan: { tag: CLAN_TAG, name: 'Home', members: [{ tag: '#P1' }] },
                        opponent: { tag: '#OPP1', name: 'Opp', members: [{ tag: '#E1' }] },
                    });
                    return;
                }

                sendJson(404, { reason: 'notFound' });
            },
            { tls: true },
        );

        const apiClient = new CocApiClient({
            token: 'test-token',
            baseUrl: server.baseUrl,
            ...(server.trustedDispatcher !== undefined
                ? { dispatcher: server.trustedDispatcher }
                : {}),
        });

        try {
            const service = new ClanwarLeagueService(
                clanwarRepo,
                leagueRepo,
                apiClient,
                txManager,
                recorder,
                clock,
            );

            const groupErr = await service.updateData(CLAN_TAG);
            expect(groupErr.successFlag).toBe(false);
            expect(groupErr.events).toEqual([]);

            scenario = 'bad-round-time';
            const roundErr = await service.updateData(CLAN_TAG);
            expect(roundErr.successFlag).toBe(false);
            expect(roundErr.events).toEqual([]);

            expect(tableRowCount(db, 'cwl_seasons')).toBe(0);
            expect(tableRowCount(db, 'cwl_season_members')).toBe(0);
            expect(tableRowCount(db, 'wars')).toBe(0);
            expect(tableRowCount(db, 'war_clans')).toBe(0);
            expect(tableRowCount(db, 'war_members')).toBe(0);
            expect(tableRowCount(db, 'attacks')).toBe(0);
            expect(tableRowCount(db, 'domain_events')).toBe(0);
        } finally {
            await apiClient.close();
            await server.close();
        }
    });

    it('skips already-completed warEnded rounds from DB on a 7-round CWL group while preserving original round numbers and polling active/incomplete rounds', async () => {
        const {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
        } = setup(1_790_000_000);
        const txManager = new TransactionManager(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        const roundStates: Record<number, 'warEnded' | 'inWar' | 'preparation'> = {
            1: 'warEnded',
            2: 'warEnded',
            3: 'warEnded',
            4: 'inWar',
            5: 'preparation',
        };
        const roundStars: Record<number, number> = {
            1: 35,
            2: 33,
            3: 31,
            4: 18,
            5: 0,
            6: 0,
        };
        let round6Opened = false;

        const server = await startLoopbackServer(
            (req, res) => {
                const sendJson = (status: number, body: unknown): void => {
                    res.statusCode = status;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify(body));
                };

                if (req.url === '/clans/%232PPLQ/currentwar/leaguegroup') {
                    sendJson(200, {
                        state: 'inWar',
                        season: '2026-10',
                        clans: [
                            {
                                tag: CLAN_TAG,
                                members: [{ tag: '#P1', name: 'Alice', townHallLevel: 16 }],
                            },
                        ],
                        rounds: [
                            { warTags: ['#R1_FOREIGN', '#R1_OURS'] },
                            { warTags: ['#R2_FOREIGN', '#R2_OURS'] },
                            { warTags: ['#R3_FOREIGN', '#R3_OURS'] },
                            { warTags: ['#R4_FOREIGN', '#R4_OURS'] },
                            { warTags: ['#R5_FOREIGN', '#R5_OURS'] },
                            { warTags: round6Opened ? ['#R6_OURS'] : ['#0', '#0'] },
                            { warTags: ['#0', '#0'] },
                        ],
                    });
                    return;
                }

                const match = /^\/clanwarleagues\/wars\/%23R(\d)_(FOREIGN|OURS)$/.exec(
                    req.url ?? '',
                );
                if (match !== null) {
                    const roundNum = Number(match[1]);
                    const kind = match[2];
                    const state = roundStates[roundNum];
                    if (state === undefined) {
                        sendJson(404, { reason: 'notFound' });
                        return;
                    }
                    const day = String(roundNum).padStart(2, '0');
                    const nextDay = String(roundNum + 1).padStart(2, '0');
                    const endDay = String(roundNum + 2).padStart(2, '0');
                    sendJson(200, {
                        state,
                        teamSize: 15,
                        preparationStartTime: `202610${day}T000000.000Z`,
                        startTime: `202610${nextDay}T000000.000Z`,
                        endTime: `202610${endDay}T000000.000Z`,
                        clan: {
                            tag: kind === 'OURS' ? CLAN_TAG : '#OTHER1',
                            name: kind === 'OURS' ? 'Home Clan' : 'Other 1',
                            clanLevel: 15,
                            attacks: 10,
                            stars: kind === 'OURS' ? (roundStars[roundNum] ?? 0) : 20,
                            destructionPercentage: 75.5,
                            members: [],
                        },
                        opponent: {
                            tag: kind === 'OURS' ? `#OPP${String(roundNum)}` : '#OTHER2',
                            name: kind === 'OURS' ? `Opp ${String(roundNum)}` : 'Other 2',
                            clanLevel: 14,
                            attacks: 10,
                            stars: 22,
                            destructionPercentage: 65.0,
                            members: [],
                        },
                    });
                    return;
                }

                sendJson(404, { reason: 'notFound' });
            },
            { tls: true },
        );

        const apiClient = new CocApiClient({
            token: 'test-token',
            baseUrl: server.baseUrl,
            ...(server.trustedDispatcher !== undefined
                ? { dispatcher: server.trustedDispatcher }
                : {}),
        });

        try {
            const service = new ClanwarLeagueService(
                clanwarRepo,
                leagueRepo,
                apiClient,
                txManager,
                recorder,
                clock,
            );

            // Cycle 1: polls rounds 1..5 (10 war requests: 2 per round)
            const cycle1 = await service.updateData(CLAN_TAG);
            expect(cycle1.successFlag).toBe(true);
            const cycle1WarRequests = server.requests
                .filter((r) => r.url.startsWith('/clanwarleagues/wars/'))
                .map((r) => r.url);
            expect(cycle1WarRequests).toHaveLength(10);
            expect(
                cycle1.events.filter((e) => e.type === APPLICATION_EVENT_TYPES.cwlRoundEnded),
            ).toHaveLength(3);

            // Mark round 2 as incomplete (is_complete = 0) to verify incomplete rows are NOT skipped
            db.connection
                .prepare(`UPDATE wars SET is_complete = 0 WHERE clan_tag = ? AND round_number = 2;`)
                .run(CLAN_TAG);

            // Transition round 4 -> warEnded, round 5 -> inWar, open round 6 -> preparation
            roundStates[4] = 'warEnded';
            roundStars[4] = 42;
            roundStates[5] = 'inWar';
            roundStars[5] = 15;
            roundStates[6] = 'preparation';
            round6Opened = true;

            const reqOffsetBeforeCycle2 = server.requests.length;
            const cycle2 = await service.updateData(CLAN_TAG);
            expect(cycle2.successFlag).toBe(true);

            const cycle2WarRequests = server.requests
                .slice(reqOffsetBeforeCycle2)
                .filter((r) => r.url.startsWith('/clanwarleagues/wars/'))
                .map((r) => r.url);

            // Rounds 1 and 3 are skipped (0 HTTP requests); round 2 (is_complete=0), 4, 5, 6 are polled
            expect(cycle2WarRequests).toEqual([
                '/clanwarleagues/wars/%23R2_FOREIGN',
                '/clanwarleagues/wars/%23R2_OURS',
                '/clanwarleagues/wars/%23R4_FOREIGN',
                '/clanwarleagues/wars/%23R4_OURS',
                '/clanwarleagues/wars/%23R5_FOREIGN',
                '/clanwarleagues/wars/%23R5_OURS',
                '/clanwarleagues/wars/%23R6_OURS',
            ]);

            // Verify round numbers preserved (CB-012) and round 4 updated to warEnded with 42 stars
            const savedRounds = db.connection
                .prepare<
                    [string],
                    { round_number: number; state: string; is_complete: number; stars: number }
                >(
                    `SELECT w.round_number, w.state, w.is_complete, wc.stars
                     FROM wars AS w
                     JOIN war_clans AS wc ON wc.war_id = w.war_id AND wc.side = 'home'
                     WHERE w.clan_tag = ? AND w.war_type = 'cwl'
                     ORDER BY w.round_number ASC;`,
                )
                .all(CLAN_TAG);
            expect(savedRounds).toEqual([
                { round_number: 1, state: 'warEnded', is_complete: 1, stars: 35 },
                { round_number: 2, state: 'warEnded', is_complete: 1, stars: 33 },
                { round_number: 3, state: 'warEnded', is_complete: 1, stars: 31 },
                { round_number: 4, state: 'warEnded', is_complete: 1, stars: 42 },
                { round_number: 5, state: 'inWar', is_complete: 0, stars: 15 },
                { round_number: 6, state: 'preparation', is_complete: 0, stars: 0 },
            ]);

            // Cycle 3: rounds 1..4 are ALL skipped (only 3 war requests for rounds 5 and 6)
            const reqOffsetBeforeCycle3 = server.requests.length;
            const cycle3 = await service.updateData(CLAN_TAG);
            expect(cycle3.successFlag).toBe(true);
            const cycle3WarRequests = server.requests
                .slice(reqOffsetBeforeCycle3)
                .filter((r) => r.url.startsWith('/clanwarleagues/wars/'))
                .map((r) => r.url);
            expect(cycle3WarRequests).toEqual([
                '/clanwarleagues/wars/%23R5_FOREIGN',
                '/clanwarleagues/wars/%23R5_OURS',
                '/clanwarleagues/wars/%23R6_OURS',
            ]);
        } finally {
            await apiClient.close();
            await server.close();
        }
    });

    it('reuses per-cycle CWL warTag cache across clans in the same group in ClanManager.syncAll and clears it between cycles', async () => {
        const CLAN_A = '#CLANA';
        const CLAN_B = '#CLANB';

        const {
            db,
            clock,
            clansRepo,
            clanwarRepo,
            leagueRepo,
            subscriptionRepo,
            domainEventsRepo,
        } = setup(1_790_000_000);
        const txManager = new TransactionManager(db);
        const syncOutageRepo = new SyncOutageRepo(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        clansRepo.insertMinimalClan(CLAN_A);
        clansRepo.insertMinimalClan(CLAN_B);
        subscriptionRepo.saveTelegramChat(-2001, 0, 'Players A');
        subscriptionRepo.saveTelegramChat(-2002, 0, 'Players B');
        subscriptionRepo.subscribeToChat(-2001, 0, CLAN_A, 'players');
        subscriptionRepo.subscribeToChat(-2002, 0, CLAN_B, 'players');

        let round2State: 'inWar' | 'warEnded' = 'inWar';
        let round2ClanAStars = 12;
        let round2ClanBStars = 14;
        let round3State: 'preparation' | 'inWar' = 'preparation';

        const server = await startLoopbackServer(
            (req, res) => {
                const sendJson = (status: number, body: unknown): void => {
                    res.statusCode = status;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify(body));
                };

                if (
                    req.url === '/clans/%23CLANA/currentwar/leaguegroup' ||
                    req.url === '/clans/%23CLANB/currentwar/leaguegroup'
                ) {
                    sendJson(200, {
                        state: 'inWar',
                        season: '2026-10',
                        clans: [
                            {
                                tag: CLAN_A,
                                members: [{ tag: '#PA1', name: 'Alpha', townHallLevel: 16 }],
                            },
                            {
                                tag: CLAN_B,
                                members: [{ tag: '#PB1', name: 'Beta', townHallLevel: 16 }],
                            },
                        ],
                        rounds: [
                            { warTags: ['#FOREIGN_R1', '#AB_R1'] },
                            { warTags: ['#FOREIGN_R2', '#B_R2', '#A_R2'] },
                            { warTags: ['#A_R3', '#B_R3'] },
                        ],
                    });
                    return;
                }

                switch (req.url) {
                    case '/clanwarleagues/wars/%23FOREIGN_R1':
                        sendJson(200, {
                            state: 'warEnded',
                            teamSize: 15,
                            preparationStartTime: '20261001T000000.000Z',
                            startTime: '20261002T000000.000Z',
                            endTime: '20261003T000000.000Z',
                            clan: { tag: '#OTHER1', name: 'Other 1', members: [] },
                            opponent: { tag: '#OTHER2', name: 'Other 2', members: [] },
                        });
                        return;

                    case '/clanwarleagues/wars/%23AB_R1':
                        sendJson(200, {
                            state: 'warEnded',
                            teamSize: 15,
                            preparationStartTime: '20261001T000000.000Z',
                            startTime: '20261002T000000.000Z',
                            endTime: '20261003T000000.000Z',
                            clan: {
                                tag: CLAN_A,
                                name: 'Clan A',
                                clanLevel: 15,
                                attacks: 15,
                                stars: 40,
                                destructionPercentage: 92.5,
                                members: [],
                            },
                            opponent: {
                                tag: CLAN_B,
                                name: 'Clan B',
                                clanLevel: 14,
                                attacks: 14,
                                stars: 35,
                                destructionPercentage: 84.0,
                                members: [],
                            },
                        });
                        return;

                    case '/clanwarleagues/wars/%23FOREIGN_R2':
                        sendJson(200, {
                            state: round2State,
                            teamSize: 15,
                            preparationStartTime: '20261002T000000.000Z',
                            startTime: '20261003T000000.000Z',
                            endTime: '20261004T000000.000Z',
                            clan: { tag: '#OTHER3', name: 'Other 3', members: [] },
                            opponent: { tag: '#OTHER4', name: 'Other 4', members: [] },
                        });
                        return;

                    case '/clanwarleagues/wars/%23B_R2':
                        sendJson(200, {
                            state: round2State,
                            teamSize: 15,
                            preparationStartTime: '20261002T000000.000Z',
                            startTime: '20261003T000000.000Z',
                            endTime: '20261004T000000.000Z',
                            clan: {
                                tag: CLAN_B,
                                name: 'Clan B',
                                clanLevel: 14,
                                attacks: 10,
                                stars: round2ClanBStars,
                                destructionPercentage: 60.0,
                                members: [],
                            },
                            opponent: {
                                tag: '#OTHER5',
                                name: 'Other 5',
                                clanLevel: 13,
                                attacks: 9,
                                stars: 11,
                                destructionPercentage: 55.0,
                                members: [],
                            },
                        });
                        return;

                    case '/clanwarleagues/wars/%23A_R2':
                        sendJson(200, {
                            state: round2State,
                            teamSize: 15,
                            preparationStartTime: '20261002T000000.000Z',
                            startTime: '20261003T000000.000Z',
                            endTime: '20261004T000000.000Z',
                            clan: {
                                tag: CLAN_A,
                                name: 'Clan A',
                                clanLevel: 15,
                                attacks: 10,
                                stars: round2ClanAStars,
                                destructionPercentage: 62.0,
                                members: [],
                            },
                            opponent: {
                                tag: '#OTHER6',
                                name: 'Other 6',
                                clanLevel: 13,
                                attacks: 8,
                                stars: 10,
                                destructionPercentage: 50.0,
                                members: [],
                            },
                        });
                        return;

                    case '/clanwarleagues/wars/%23A_R3':
                        sendJson(200, {
                            state: round3State,
                            teamSize: 15,
                            preparationStartTime: '20261003T000000.000Z',
                            startTime: '20261004T000000.000Z',
                            endTime: '20261005T000000.000Z',
                            clan: { tag: CLAN_A, name: 'Clan A', members: [] },
                            opponent: { tag: '#OTHER7', name: 'Other 7', members: [] },
                        });
                        return;

                    case '/clanwarleagues/wars/%23B_R3':
                        sendJson(200, {
                            state: round3State,
                            teamSize: 15,
                            preparationStartTime: '20261003T000000.000Z',
                            startTime: '20261004T000000.000Z',
                            endTime: '20261005T000000.000Z',
                            clan: { tag: CLAN_B, name: 'Clan B', members: [] },
                            opponent: { tag: '#OTHER8', name: 'Other 8', members: [] },
                        });
                        return;

                    default:
                        sendJson(404, { reason: 'notFound' });
                }
            },
            { tls: true },
        );

        const apiClient = new CocApiClient({
            token: 'test-token',
            baseUrl: server.baseUrl,
            ...(server.trustedDispatcher !== undefined
                ? { dispatcher: server.trustedDispatcher }
                : {}),
        });

        const controller = new AbortController();
        const cycleIntervalMs = 15 * 60 * 1000;

        try {
            const leagueService = new ClanwarLeagueService(
                clanwarRepo,
                leagueRepo,
                apiClient,
                txManager,
                recorder,
                clock,
            );
            const manager = new ClanManager(
                [leagueService],
                clansRepo,
                syncOutageRepo,
                txManager,
                recorder,
                {
                    clock,
                    cycleIntervalMs,
                    retryPolicy: new RetryPolicy({
                        maxAttempts: 1,
                        initialDelayMs: 0,
                        maxDelayMs: 0,
                    }),
                },
            );

            const waitForSleep = async (targetPendingSleeps = 1): Promise<void> => {
                for (let tick = 0; tick < 500; tick += 1) {
                    if (clock.pendingSleepCount() >= targetPendingSleeps) {
                        return;
                    }
                    await new Promise<void>((resolve) => {
                        setTimeout(resolve, 5);
                    });
                }
                throw new Error('Timed out waiting for ClanManager to finish sync cycle');
            };

            const syncPromise = manager.syncAll(controller.signal);

            // Wait for Cycle 1 to finish both clans and enter sleep
            await waitForSleep(1);

            const cycle1WarUrls = server.requests
                .filter((r) => r.url.startsWith('/clanwarleagues/wars/'))
                .map((r) => r.url);

            // Each warTag in Cycle 1 was requested over HTTP strictly ONCE across both clans!
            expect(cycle1WarUrls).toEqual([
                '/clanwarleagues/wars/%23FOREIGN_R1',
                '/clanwarleagues/wars/%23AB_R1',
                '/clanwarleagues/wars/%23FOREIGN_R2',
                '/clanwarleagues/wars/%23B_R2',
                '/clanwarleagues/wars/%23A_R2',
                '/clanwarleagues/wars/%23A_R3',
                '/clanwarleagues/wars/%23B_R3',
            ]);

            // Both clans saved their own isolated projection of Round 1 (#CLANA vs #CLANB)
            const round1Rows = db.connection
                .prepare<
                    [],
                    { clan_tag: string; home_tag: string; opp_tag: string; stars: number }
                >(
                    `SELECT w.clan_tag, home.clan_tag AS home_tag, opp.clan_tag AS opp_tag, home.stars
                     FROM wars AS w
                     JOIN war_clans AS home ON home.war_id = w.war_id AND home.side = 'home'
                     JOIN war_clans AS opp ON opp.war_id = w.war_id AND opp.side = 'opponent'
                     WHERE w.round_number = 1
                     ORDER BY w.clan_tag ASC;`,
                )
                .all();
            expect(round1Rows).toEqual([
                { clan_tag: CLAN_A, home_tag: CLAN_A, opp_tag: CLAN_B, stars: 40 },
                { clan_tag: CLAN_B, home_tag: CLAN_B, opp_tag: CLAN_A, stars: 35 },
            ]);

            // Mutate active rounds before Cycle 2
            round2State = 'warEnded';
            round2ClanAStars = 41;
            round2ClanBStars = 38;
            round3State = 'inWar';

            const reqOffsetBeforeCycle2 = server.requests.length;

            // Advance clock to trigger Cycle 2
            clock.advance(cycleIntervalMs);
            await waitForSleep(1);

            const cycle2WarUrls = server.requests
                .slice(reqOffsetBeforeCycle2)
                .filter((r) => r.url.startsWith('/clanwarleagues/wars/'))
                .map((r) => r.url);

            // Cycle 2:
            // - Round 1 (#FOREIGN_R1, #AB_R1) is completely skipped via DB for BOTH clans (0 HTTP calls)
            // - Round 2 & Round 3 were active in Cycle 1, so cache clear forces fresh HTTP fetches
            // - Within Cycle 2, #FOREIGN_R2, #B_R2, #A_R3 are AGAIN deduplicated across Clan A & Clan B!
            expect(cycle2WarUrls).toEqual([
                '/clanwarleagues/wars/%23FOREIGN_R2',
                '/clanwarleagues/wars/%23B_R2',
                '/clanwarleagues/wars/%23A_R2',
                '/clanwarleagues/wars/%23A_R3',
                '/clanwarleagues/wars/%23B_R3',
            ]);

            // Both clans observed fresh Cycle 2 state for Round 2 (warEnded + updated stars) and Round 3 (inWar)
            const cycle2Rows = db.connection
                .prepare<
                    [],
                    {
                        clan_tag: string;
                        round_number: number;
                        state: string;
                        is_complete: number;
                        stars: number;
                    }
                >(
                    `SELECT w.clan_tag, w.round_number, w.state, w.is_complete, home.stars
                     FROM wars AS w
                     JOIN war_clans AS home ON home.war_id = w.war_id AND home.side = 'home'
                     WHERE w.round_number IN (2, 3)
                     ORDER BY w.clan_tag ASC, w.round_number ASC;`,
                )
                .all();
            expect(cycle2Rows).toEqual([
                { clan_tag: CLAN_A, round_number: 2, state: 'warEnded', is_complete: 1, stars: 41 },
                { clan_tag: CLAN_A, round_number: 3, state: 'inWar', is_complete: 0, stars: 0 },
                { clan_tag: CLAN_B, round_number: 2, state: 'warEnded', is_complete: 1, stars: 38 },
                { clan_tag: CLAN_B, round_number: 3, state: 'inWar', is_complete: 0, stars: 0 },
            ]);

            controller.abort();
            await syncPromise;
        } finally {
            controller.abort();
            await apiClient.close();
            await server.close();
        }
    });
});
