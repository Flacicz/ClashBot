import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    CocApiError,
    type CompleteRaidData,
    parseRaidSeasonsResponse,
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
    SubscriptionRepo,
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
    RAID_REMINDER_KINDS,
} from '../../src/events/applicationEvents.js';
import { NotificationService } from '../../src/notifications/index.js';
import {
    RAID_ENDED_REPORT_FRESHNESS_WINDOW_SECONDS,
    RaidService,
    SECONDS_PER_HOUR,
    type RaidApiClient,
} from '../../src/services/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');
const CLAN_TAG = '#2PPLQ';

interface RaidDataSpec {
    readonly clanTag?: string;
    readonly startTime?: number;
    readonly endTime?: number;
    readonly state?: string;
    readonly totalLoot?: number;
    readonly raidsCompleted?: number;
    readonly participants?: CompleteRaidData['playerRaidSnapshots'];
}

function makeRaidData(spec: RaidDataSpec = {}): CompleteRaidData {
    return {
        clanRaid: {
            clanTag: spec.clanTag ?? CLAN_TAG,
            startTime: spec.startTime ?? 1_000,
            endTime: spec.endTime ?? 2_000,
            state: spec.state ?? 'ended',
            totalLoot: spec.totalLoot ?? 1_500,
            raidsCompleted: spec.raidsCompleted ?? 6,
            totalAttacks: 8,
            enemyDistrictsDestroyed: 3,
            offensiveReward: 120,
            defensiveReward: 60,
        },
        playerRaidSnapshots: spec.participants ?? [
            {
                playerTag: '#P1',
                attacksCount: 5,
                bonusAttack: 1,
                totalLoot: 1_000,
            },
            {
                playerTag: '#P2',
                attacksCount: 3,
                bonusAttack: 0,
                totalLoot: 500,
            },
        ],
    };
}

class FakeRaidApiClient implements RaidApiClient {
    raidData: CompleteRaidData | null = null;
    errorToThrow: Error | null = null;
    onGetCompleteRaidData?: (clanTag: string, signal?: AbortSignal) => void;

    getCompleteRaidData(clanTag: string, signal?: AbortSignal): Promise<CompleteRaidData | null> {
        this.onGetCompleteRaidData?.(clanTag, signal);
        if (this.errorToThrow !== null) {
            return Promise.reject(this.errorToThrow);
        }
        return Promise.resolve(this.raidData);
    }
}

function tableRowCount(db: Database, tableName: string): number {
    const row = db.connection
        .prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM ${tableName};`)
        .get();
    return row?.count ?? 0;
}

describe('RaidService', () => {
    const openDatabases: Database[] = [];

    function setup(initialEpochSeconds = 1_700_000_000): {
        db: Database;
        clock: FakeClock;
        clansRepo: ClansRepo;
        raidRepo: RaidRepo;
        subscriptionRepo: SubscriptionRepo;
        domainEventsRepo: DomainEventsRepo;
        apiClient: FakeRaidApiClient;
        service: RaidService;
    } {
        const db = new Database(':memory:');
        openDatabases.push(db);
        const txManager = new TransactionManager(db);
        const migrator = new MigratorManager(db, txManager);
        migrator.migrate(REAL_MIGRATIONS_PATH);

        const clansRepo = new ClansRepo(db);
        const raidRepo = new RaidRepo(db);
        const subscriptionRepo = new SubscriptionRepo(db);
        const domainEventsRepo = new DomainEventsRepo(db);
        const serializer = new DomainEventPayloadSerializer();
        const recorder = new DomainEventRecorder(serializer, subscriptionRepo, domainEventsRepo);
        const apiClient = new FakeRaidApiClient();
        const clock = new FakeClock(initialEpochSeconds * 1000);
        const service = new RaidService(clansRepo, raidRepo, apiClient, txManager, recorder, clock);

        return {
            db,
            clock,
            clansRepo,
            raidRepo,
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
        expect(service.getServiceName()).toBe('RaidService');
    });

    it('ensures missing players exist, saves raid and snapshots, and records raids_ended outside API transaction', async () => {
        const { db, clansRepo, raidRepo, subscriptionRepo, domainEventsRepo, apiClient, service } =
            setup(10_000);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.saveTelegramChat(5001, 0, 'Management');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');
        subscriptionRepo.subscribeToChat(5001, 0, CLAN_TAG, 'management');
        const playersSubId = subscriptionRepo.getSubscriptionId(-1001, 0, CLAN_TAG);
        const managementSubId = subscriptionRepo.getSubscriptionId(5001, 0, CLAN_TAG);

        let wasInTransactionDuringApiCall = true;
        apiClient.onGetCompleteRaidData = () => {
            wasInTransactionDuringApiCall = db.connection.inTransaction;
        };
        apiClient.raidData = makeRaidData();

        const result = await service.updateData(CLAN_TAG);

        expect(wasInTransactionDuringApiCall).toBe(false);
        expect(result.successFlag).toBe(true);
        expect(result.serviceName).toBe('RaidService');
        expect(result.clanTag).toBe(CLAN_TAG);
        expect(result.events).toHaveLength(1);

        const endedEvent = result.events[0];
        if (endedEvent?.type !== APPLICATION_EVENT_TYPES.raidsEnded) {
            throw new Error('Expected RaidsEndedEvent');
        }

        const stats = raidRepo.getRaidStats(endedEvent.raidReference);
        expect(stats).toEqual({
            totalLoot: 1_500,
            raidsCompleted: 6,
            totalAttacks: 8,
            enemyDistrictsDestroyed: 3,
            offensiveReward: 120,
            defensiveReward: 60,
        });

        const bestMembers = raidRepo.getBestRaidMembers(endedEvent.raidReference);
        expect(bestMembers).toHaveLength(2);
        expect(bestMembers[0]).toMatchObject({
            playerTag: '#P1',
            totalLoot: 1_000,
            attacksCount: 5,
            bonusAttacks: 1,
        });
        expect(bestMembers[1]).toMatchObject({
            playerTag: '#P2',
            totalLoot: 500,
        });

        expect(tableRowCount(db, 'players')).toBe(2);

        const pending = domainEventsRepo.getPendingDestinations(50);
        expect(pending).toHaveLength(2);
        expect(pending).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    eventType: 'raids_ended',
                    eventId: String(endedEvent.raidReference.raidId),
                    payloadVersion: 1,
                    chatId: -1001,
                    category: 'summaries',
                    subscriptionId: playersSubId,
                }),
                expect.objectContaining({
                    eventType: 'raids_ended',
                    eventId: String(endedEvent.raidReference.raidId),
                    payloadVersion: 1,
                    chatId: 5001,
                    category: 'discipline',
                    subscriptionId: managementSubId,
                }),
            ]),
        );
    });

    it('treats absent raid (null) as successful empty SyncResult without modifying DB, including repeated runs', async () => {
        const { db, clansRepo, apiClient, service } = setup();
        clansRepo.insertMinimalClan(CLAN_TAG);
        apiClient.raidData = null;

        const first = await service.updateData(CLAN_TAG);
        const second = await service.updateData(CLAN_TAG);

        for (const result of [first, second]) {
            expect(result.successFlag).toBe(true);
            expect(result.serviceName).toBe('RaidService');
            expect(result.clanTag).toBe(CLAN_TAG);
            expect(result.events).toHaveLength(0);
            expect(result.errorMsg).toBe('');
        }
        expect(tableRowCount(db, 'clan_raids')).toBe(0);
        expect(tableRowCount(db, 'player_raid_snapshots')).toBe(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);
    });

    it('returns SyncResult error on API failure (5xx, network, invalid_schema) and rethrows AbortError on cancellation', async () => {
        const { db, clansRepo, apiClient, service } = setup();
        clansRepo.insertMinimalClan(CLAN_TAG);

        for (const error of [
            new CocApiError('HTTP 503', {
                kind: 'server_error',
                statusCode: 503,
                retryable: true,
                endpoint: '/clans/%232PPLQ/capitalraidseasons?limit=1',
            }),
            new CocApiError('Network error: ECONNRESET', {
                kind: 'network',
                retryable: true,
                endpoint: '/clans/%232PPLQ/capitalraidseasons?limit=1',
            }),
            new CocApiError('Invalid capital raid seasons response', {
                kind: 'invalid_schema',
                retryable: false,
                endpoint: '/clans/%232PPLQ/capitalraidseasons?limit=1',
            }),
        ]) {
            apiClient.errorToThrow = error;
            const errorResult = await service.updateData(CLAN_TAG);
            expect(errorResult.successFlag).toBe(false);
            expect(errorResult.errorMsg).toContain(error.message);
            expect(errorResult.events).toHaveLength(0);
        }

        apiClient.errorToThrow = new AbortError('Raid sync aborted');
        await expect(service.updateData(CLAN_TAG)).rejects.toBeInstanceOf(AbortError);

        apiClient.errorToThrow = null;
        apiClient.raidData = makeRaidData();
        const controller = new AbortController();
        controller.abort();
        await expect(service.updateData(CLAN_TAG, controller.signal)).rejects.toBeInstanceOf(
            AbortError,
        );

        expect(tableRowCount(db, 'clan_raids')).toBe(0);
    });

    it('records all 5 raid reminder checkpoints via FakeClock for players only and deduplicates across repeated runs', async () => {
        const startTime = 1_700_100_000;
        const endTime = startTime + 72 * SECONDS_PER_HOUR;

        const {
            db,
            clock,
            clansRepo,
            raidRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(startTime - 10);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.saveTelegramChat(5001, 0, 'Management');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');
        subscriptionRepo.subscribeToChat(5001, 0, CLAN_TAG, 'management');

        const baseSpec: RaidDataSpec = {
            startTime,
            endTime,
            state: 'ongoing',
            totalLoot: 100,
            raidsCompleted: 1,
            participants: [{ playerTag: '#P1', attacksCount: 1, bonusAttack: 0, totalLoot: 100 }],
        };

        // Before startTime -> 0 reminders
        apiClient.raidData = makeRaidData(baseSpec);
        const beforeStart = await service.updateData(CLAN_TAG);
        expect(beforeStart.successFlag).toBe(true);
        expect(beforeStart.events).toHaveLength(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);

        // 1. startTime -> started
        clock.setNow(startTime * 1000);
        const started = await service.updateData(CLAN_TAG);
        expect(started.successFlag).toBe(true);
        expect(started.events).toHaveLength(1);
        const firstReminder = started.events[0];
        if (firstReminder?.type !== APPLICATION_EVENT_TYPES.raidReminder) {
            throw new Error('Expected RaidReminderEvent');
        }
        const raidId = firstReminder.raidReference.raidId;
        expect(firstReminder.kind).toBe(RAID_REMINDER_KINDS.started);

        // Repeat in same window -> idempotent
        await service.updateData(CLAN_TAG);
        expect(tableRowCount(db, 'domain_events')).toBe(1);

        // 2. 48h left
        clock.setNow((endTime - 48 * SECONDS_PER_HOUR) * 1000);
        await service.updateData(CLAN_TAG);
        expect(tableRowCount(db, 'domain_events')).toBe(2);

        // 3. 24h left
        clock.setNow((endTime - 24 * SECONDS_PER_HOUR) * 1000);
        await service.updateData(CLAN_TAG);
        expect(tableRowCount(db, 'domain_events')).toBe(3);

        // 4. 6h left
        clock.setNow((endTime - 6 * SECONDS_PER_HOUR) * 1000);
        await service.updateData(CLAN_TAG);
        expect(tableRowCount(db, 'domain_events')).toBe(4);

        // 5. 1h left (twice to verify idempotency)
        clock.setNow((endTime - SECONDS_PER_HOUR) * 1000);
        const oneHour = await service.updateData(CLAN_TAG);
        await service.updateData(CLAN_TAG);
        expect(oneHour.events.map((e) => (e.type === 'raid_reminder' ? e.kind : e.type))).toEqual([
            RAID_REMINDER_KINDS.oneHourLeft,
        ]);
        expect(tableRowCount(db, 'domain_events')).toBe(5);

        const pendingReminders = domainEventsRepo.getPendingDestinations(50);
        expect(pendingReminders).toHaveLength(5);
        expect(pendingReminders.map((d) => d.eventId)).toEqual([
            `${String(raidId)}:started`,
            `${String(raidId)}:forty_eight_hours_left`,
            `${String(raidId)}:twenty_four_hours_left`,
            `${String(raidId)}:six_hours_left`,
            `${String(raidId)}:one_hour_left`,
        ]);
        for (const dest of pendingReminders) {
            expect(dest.eventType).toBe('raid_reminder');
            expect(dest.category).toBe('reminders');
            expect(dest.chatId).toBe(-1001);
        }

        // 6. Ended: upserts stats, records raids_ended once (players + management)
        clock.setNow(endTime * 1000);
        apiClient.raidData = makeRaidData({
            ...baseSpec,
            state: 'ended',
            totalLoot: 2_000,
            raidsCompleted: 5,
        });
        const endedFirst = await service.updateData(CLAN_TAG);
        const endedSecond = await service.updateData(CLAN_TAG);
        expect(endedFirst.successFlag).toBe(true);
        expect(endedSecond.successFlag).toBe(true);
        expect(endedFirst.events).toHaveLength(1);
        expect(endedFirst.events[0]?.type).toBe(APPLICATION_EVENT_TYPES.raidsEnded);

        expect(tableRowCount(db, 'clan_raids')).toBe(1);
        expect(tableRowCount(db, 'player_raid_snapshots')).toBe(1);
        expect(raidRepo.getRaidStats({ raidId })).toMatchObject({
            totalLoot: 2_000,
            raidsCompleted: 5,
        });
        expect(tableRowCount(db, 'domain_events')).toBe(6);
        // 5 players-only reminders + 2 destinations (players + management) for raids_ended = 7
        expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(7);
    });

    it('rolls back minimal players, raid, snapshots, and domain events atomically on failure, then succeeds on retry', async () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, apiClient, service } =
            setup(10_000);

        // 1. Missing clan FK fails raid insert -> rolls back insertMinimal(player) too!
        apiClient.raidData = makeRaidData({ clanTag: '#MISSING' });
        const fkFailed = await service.updateData(CLAN_TAG);
        expect(fkFailed.successFlag).toBe(false);
        expect(fkFailed.events).toHaveLength(0);
        expect(fkFailed.errorMsg.length).toBeGreaterThan(0);
        expect(tableRowCount(db, 'clan_raids')).toBe(0);
        expect(tableRowCount(db, 'player_raid_snapshots')).toBe(0);
        expect(tableRowCount(db, 'players')).toBe(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);

        // 2. Domain event insert failure rolls back players + raid + snapshots atomically
        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');
        apiClient.raidData = makeRaidData({ clanTag: CLAN_TAG });

        db.connection.exec(`
            CREATE TEMP TRIGGER reject_raid_domain_event
            BEFORE INSERT ON domain_events
            BEGIN
                SELECT RAISE(ABORT, 'simulated raid event failure');
            END;
        `);

        const eventFailed = await service.updateData(CLAN_TAG);
        expect(eventFailed.successFlag).toBe(false);
        expect(eventFailed.events).toHaveLength(0);
        expect(tableRowCount(db, 'players')).toBe(0);
        expect(tableRowCount(db, 'clan_raids')).toBe(0);
        expect(tableRowCount(db, 'player_raid_snapshots')).toBe(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);
        expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(0);

        db.connection.exec('DROP TRIGGER reject_raid_domain_event;');

        const recovered = await service.updateData(CLAN_TAG);
        expect(recovered.successFlag).toBe(true);
        expect(recovered.events).toHaveLength(1);
        expect(tableRowCount(db, 'players')).toBe(2);
        expect(tableRowCount(db, 'clan_raids')).toBe(1);
        expect(tableRowCount(db, 'player_raid_snapshots')).toBe(2);
        expect(tableRowCount(db, 'domain_events')).toBe(1);
        expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(1);
    });

    it('emits only the newest reminder on late raid sync start and skips earlier checkpoints without sending', async () => {
        const startTime = 1_700_100_000;
        const endTime = startTime + 72 * SECONDS_PER_HOUR;
        // Late sync start: 25 minutes before raid ends
        const { db, clock, clansRepo, subscriptionRepo, domainEventsRepo, apiClient, service } =
            setup(endTime - 25 * 60);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        apiClient.raidData = makeRaidData({
            startTime,
            endTime,
            state: 'ongoing',
        });

        const first = await service.updateData(CLAN_TAG);
        expect(first.successFlag).toBe(true);
        expect(first.events).toHaveLength(1);
        const activeReminder = first.events[0];
        if (activeReminder?.type !== APPLICATION_EVENT_TYPES.raidReminder) {
            throw new Error('Expected RaidReminderEvent');
        }
        const raidId = activeReminder.raidReference.raidId;
        expect(activeReminder.kind).toBe(RAID_REMINDER_KINDS.oneHourLeft);
        expect(activeReminder.remainingSeconds).toBe(25 * 60);

        // All 5 checkpoints recorded in domain_events (4 skipped + 1 active),
        // but only the newest open checkpoint has a pending destination
        expect(tableRowCount(db, 'domain_events')).toBe(5);
        const pending = domainEventsRepo.getPendingDestinations(50);
        expect(pending).toHaveLength(1);
        expect(pending[0]?.eventId).toBe(`${String(raidId)}:${RAID_REMINDER_KINDS.oneHourLeft}`);

        // Repeat sync 10 minutes later -> still no extra destinations or re-emitted skipped points
        clock.setNow((endTime - 15 * 60) * 1000);
        const repeat = await service.updateData(CLAN_TAG);
        expect(repeat.successFlag).toBe(true);
        expect(tableRowCount(db, 'domain_events')).toBe(5);
        expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(1);
    });

    it('skips missed raid checkpoints after downtime recovery and renders actual remaining time', async () => {
        const startTime = 1_700_100_000;
        const endTime = startTime + 72 * SECONDS_PER_HOUR;
        const {
            db,
            clock,
            clansRepo,
            raidRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(startTime + 5 * 60);

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        apiClient.raidData = makeRaidData({
            startTime,
            endTime,
            state: 'ongoing',
        });

        // 1. On-time start reminder
        const started = await service.updateData(CLAN_TAG);
        expect(started.events).toHaveLength(1);
        const startedEvent = started.events[0];
        if (startedEvent?.type !== APPLICATION_EVENT_TYPES.raidReminder) {
            throw new Error('Expected started RaidReminderEvent');
        }
        const raidId = startedEvent.raidReference.raidId;
        expect(startedEvent.kind).toBe(RAID_REMINDER_KINDS.started);

        // 2. Outage across 48h and 24h windows; recovery at 3h 45m left (inside 6h window)
        clock.setNow((endTime - 3 * SECONDS_PER_HOUR - 45 * 60) * 1000);
        const recovered = await service.updateData(CLAN_TAG);
        expect(recovered.successFlag).toBe(true);
        expect(recovered.events).toHaveLength(1);
        expect(recovered.events[0]).toMatchObject({
            type: APPLICATION_EVENT_TYPES.raidReminder,
            kind: RAID_REMINDER_KINDS.sixHoursLeft,
            remainingSeconds: 3 * SECONDS_PER_HOUR + 45 * 60,
        });

        // Repeat sync after recovery -> idempotent
        await service.updateData(CLAN_TAG);

        // 4 rows in domain_events (started, 48h skipped, 24h skipped, 6h active)
        expect(tableRowCount(db, 'domain_events')).toBe(4);
        const pending = domainEventsRepo.getPendingDestinations(50);
        expect(pending.map((d) => d.eventId)).toEqual([
            `${String(raidId)}:${RAID_REMINDER_KINDS.started}`,
            `${String(raidId)}:${RAID_REMINDER_KINDS.sixHoursLeft}`,
        ]);

        // Materialize pending reminders and verify actual remaining time in notification text
        const txManager = new TransactionManager(db);
        const notificationRepo = new NotificationRepo(db);
        const notificationService = new NotificationService({
            notificationRepo,
            clansRepo,
            clanwarRepo: new ClanwarRepo(db),
            clanwarsLeagueRepo: new ClanwarsLeagueRepo(db),
            raidRepo,
        });
        const worker = new DomainEventWorker({
            domainEventsRepo,
            transactionManager: txManager,
            deserializer: new DomainEventPayloadDeserializer(),
            materializer: notificationService,
            clock,
        });
        worker.processPending();

        // At 3h 45m left, the earlier `started` reminder is superseded (expires at -48h), so only `six_hours_left` is deliverable
        const notifications = notificationRepo.getPending(10, clock.nowEpochSeconds());
        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.eventId).toBe(
            `${String(raidId)}:${RAID_REMINDER_KINDS.sixHoursLeft}`,
        );
        expect(notifications[0]?.messageText).toContain(
            'До окончания рейдовых выходных осталось 3 часа 45 минут',
        );
    });

    it('persists raid member names for guests and placeholders, preserves known member names from ClanInfoService, and renders guest names in raids_ended', async () => {
        const {
            db,
            clock,
            clansRepo,
            raidRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(10_000);

        clansRepo.insertMinimalClan(CLAN_TAG);
        // Existing clan member with authoritative nickname from ClanInfoService
        clansRepo.savePlayers([
            { tag: '#MEMBER', name: 'Current ClanInfo Name', clanTag: CLAN_TAG },
        ]);
        // Legacy guest previously inserted as Unknown Player
        clansRepo.insertMinimal('#LEGACY_GUEST');

        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        apiClient.raidData = makeRaidData({
            startTime: 1_000,
            endTime: 2_000,
            state: 'ended',
            totalLoot: 75_000,
            participants: [
                {
                    playerTag: '#GUEST',
                    playerName: 'Guest Hero',
                    attacksCount: 6,
                    bonusAttack: 1,
                    totalLoot: 35_000,
                },
                {
                    playerTag: '#MEMBER',
                    playerName: 'Stale Raid Member Name',
                    attacksCount: 6,
                    bonusAttack: 1,
                    totalLoot: 25_000,
                },
                {
                    playerTag: '#LEGACY_GUEST',
                    playerName: 'Resolved Guest',
                    attacksCount: 5,
                    bonusAttack: 0,
                    totalLoot: 15_000,
                },
            ],
        });

        const firstResult = await service.updateData(CLAN_TAG);
        expect(firstResult.successFlag).toBe(true);
        const endedEvent = firstResult.events[0];
        if (endedEvent?.type !== APPLICATION_EVENT_TYPES.raidsEnded) {
            throw new Error('Expected RaidsEndedEvent');
        }

        // Verify players table: guest gets API name, legacy guest loses Unknown Player,
        // existing member keeps authoritative ClanInfoService name and clan_tag
        const playersAfterFirst = db.connection
            .prepare('SELECT tag, name, clan_tag FROM players ORDER BY tag ASC')
            .all() as { tag: string; name: string; clan_tag: string | null }[];
        expect(playersAfterFirst).toEqual([
            { tag: '#GUEST', name: 'Guest Hero', clan_tag: null },
            { tag: '#LEGACY_GUEST', name: 'Resolved Guest', clan_tag: null },
            { tag: '#MEMBER', name: 'Current ClanInfo Name', clan_tag: CLAN_TAG },
        ]);

        // Materialize raids_ended notification and verify guest appears by API nick, not Unknown Player
        const txManager = new TransactionManager(db);
        const notificationRepo = new NotificationRepo(db);
        const notificationService = new NotificationService({
            notificationRepo,
            clansRepo,
            clanwarRepo: new ClanwarRepo(db),
            clanwarsLeagueRepo: new ClanwarsLeagueRepo(db),
            raidRepo,
        });
        const worker = new DomainEventWorker({
            domainEventsRepo,
            transactionManager: txManager,
            deserializer: new DomainEventPayloadDeserializer(),
            materializer: notificationService,
            clock,
        });
        worker.processPending();

        const notifications = notificationRepo.getPending(10, clock.nowEpochSeconds());
        expect(notifications).toHaveLength(1);
        expect(notifications[0]?.messageText).toContain('1. Guest Hero — 35000 золота');
        expect(notifications[0]?.messageText).toContain('2. Current ClanInfo Name — 25000 золота');
        expect(notifications[0]?.messageText).toContain('3. Resolved Guest — 15000 золота');
        expect(notifications[0]?.messageText).not.toContain('Unknown Player');

        // Subsequent raid sync with missing/empty/whitespace names must NOT overwrite known names,
        // while a brand-new nameless participant still falls back to Unknown Player
        apiClient.raidData = makeRaidData({
            startTime: 3_000,
            endTime: 4_000,
            state: 'ongoing',
            participants: [
                {
                    playerTag: '#GUEST',
                    attacksCount: 2,
                    bonusAttack: 0,
                    totalLoot: 8_000,
                },
                {
                    playerTag: '#MEMBER',
                    playerName: '',
                    attacksCount: 2,
                    bonusAttack: 0,
                    totalLoot: 7_000,
                },
                {
                    playerTag: '#LEGACY_GUEST',
                    playerName: '   ',
                    attacksCount: 1,
                    bonusAttack: 0,
                    totalLoot: 4_000,
                },
                {
                    playerTag: '#NAMELESS',
                    attacksCount: 1,
                    bonusAttack: 0,
                    totalLoot: 2_000,
                },
            ],
        });

        const secondResult = await service.updateData(CLAN_TAG);
        expect(secondResult.successFlag).toBe(true);

        const playersAfterSecond = db.connection
            .prepare('SELECT tag, name, clan_tag FROM players ORDER BY tag ASC')
            .all() as { tag: string; name: string; clan_tag: string | null }[];
        expect(playersAfterSecond).toEqual([
            { tag: '#GUEST', name: 'Guest Hero', clan_tag: null },
            { tag: '#LEGACY_GUEST', name: 'Resolved Guest', clan_tag: null },
            { tag: '#MEMBER', name: 'Current ClanInfo Name', clan_tag: CLAN_TAG },
            { tag: '#NAMELESS', name: 'Unknown Player', clan_tag: null },
        ]);
    });

    it('captures #47 eligible raid cohort snapshots across checkpoints (bonus attacks, late joiner and leaver excluded, duplicate nicks, all-used)', async () => {
        const endTime = 1_704_067_200; // 2024-01-01 00:00 UTC
        const startTime = endTime - 72 * SECONDS_PER_HOUR;

        const {
            db,
            clock,
            clansRepo,
            raidRepo,
            subscriptionRepo,
            domainEventsRepo,
            apiClient,
            service,
        } = setup(startTime);

        clansRepo.insertMinimalClan(CLAN_TAG);
        clansRepo.savePlayers([
            { tag: '#P1', name: 'FinishedBase', clanTag: CLAN_TAG },
            { tag: '#P2', name: 'FinishedBonus', clanTag: CLAN_TAG },
            { tag: '#P3', name: 'Алекс', clanTag: CLAN_TAG },
            { tag: '#P4', name: 'Алекс', clanTag: CLAN_TAG },
            { tag: '#P5', name: 'BonusFiveOfSix', clanTag: CLAN_TAG },
            { tag: '#P6', name: 'ZeroSnapshot', clanTag: CLAN_TAG },
            { tag: '#P7', name: 'LateJoiner', clanTag: CLAN_TAG },
            { tag: '#P8', name: 'EarlyLeaver', clanTag: CLAN_TAG },
        ]);

        const insertMembership = db.connection.prepare(
            'INSERT INTO clan_memberships (clan_tag, player_tag, joined_at, left_at) VALUES (?, ?, ?, ?);',
        );
        // 6 eligible members present at startTime and not left before endTime
        for (const tag of ['#P1', '#P2', '#P3', '#P4', '#P5', '#P6']) {
            insertMembership.run(CLAN_TAG, tag, startTime - 1_000, null);
        }
        // Joined AFTER raid start -> excluded from cohort
        insertMembership.run(CLAN_TAG, '#P7', startTime + 60, null);
        // Left BEFORE raid end -> excluded from cohort
        insertMembership.run(CLAN_TAG, '#P8', startTime - 1_000, endTime - 10_000);

        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        const participants: CompleteRaidData['playerRaidSnapshots'] = [
            {
                playerTag: '#P1',
                playerName: 'FinishedBase',
                attacksCount: 5,
                bonusAttack: 0,
                totalLoot: 10_000,
            },
            {
                playerTag: '#P2',
                playerName: 'FinishedBonus',
                attacksCount: 6,
                bonusAttack: 1,
                totalLoot: 12_000,
            },
            // #P3 has NO snapshot at all -> 0/5 (pending in Без атак)
            {
                playerTag: '#P4',
                playerName: 'Алекс',
                attacksCount: 3,
                bonusAttack: 1,
                totalLoot: 6_000,
            },
            {
                playerTag: '#P5',
                playerName: 'BonusFiveOfSix',
                attacksCount: 5,
                bonusAttack: 1,
                totalLoot: 10_000,
            },
            {
                playerTag: '#P6',
                playerName: 'ZeroSnapshot',
                attacksCount: 0,
                bonusAttack: 0,
                totalLoot: 0,
            },
            // Late joiner and leaver have partial attacks, but MUST be excluded from cohort
            {
                playerTag: '#P7',
                playerName: 'LateJoiner',
                attacksCount: 2,
                bonusAttack: 0,
                totalLoot: 4_000,
            },
            {
                playerTag: '#P8',
                playerName: 'EarlyLeaver',
                attacksCount: 1,
                bonusAttack: 0,
                totalLoot: 2_000,
            },
        ];

        apiClient.raidData = makeRaidData({
            startTime,
            endTime,
            state: 'ongoing',
            participants,
        });

        // 1. started -> no attackSnapshot
        const started = await service.updateData(CLAN_TAG);
        const startedEvent = started.events[0];
        if (startedEvent?.type !== APPLICATION_EVENT_TYPES.raidReminder) {
            throw new Error('Expected started RaidReminderEvent');
        }
        expect(startedEvent.attackSnapshot).toBeUndefined();

        // 2. 48h left -> counter (4 of 6 eligible pending; LateJoiner and EarlyLeaver excluded)
        clock.setNow((endTime - 48 * SECONDS_PER_HOUR) * 1000);
        const fortyEight = await service.updateData(CLAN_TAG);
        const fortyEightEvent = fortyEight.events[0];
        if (fortyEightEvent?.type !== APPLICATION_EVENT_TYPES.raidReminder) {
            throw new Error('Expected 48h RaidReminderEvent');
        }
        expect(fortyEightEvent.attackSnapshot).toEqual({
            snapshotAt: endTime - 48 * SECONDS_PER_HOUR,
            totalParticipants: 6,
            pendingParticipantsCount: 4,
        });

        // 3. 1h left -> compact list with bonus attack limits and duplicate nicks
        clock.setNow((endTime - SECONDS_PER_HOUR) * 1000);
        const oneHour = await service.updateData(CLAN_TAG);
        const oneHourEvent = oneHour.events[0];
        if (oneHourEvent?.type !== APPLICATION_EVENT_TYPES.raidReminder) {
            throw new Error('Expected 1h RaidReminderEvent');
        }
        expect(oneHourEvent.attackSnapshot).toEqual({
            snapshotAt: endTime - SECONDS_PER_HOUR,
            totalParticipants: 6,
            pendingParticipantsCount: 4,
            pendingPlayers: [
                { playerTag: '#P6', playerName: 'ZeroSnapshot', attacksUsed: 0, maxAttacks: 5 },
                { playerTag: '#P3', playerName: 'Алекс', attacksUsed: 0, maxAttacks: 5 },
                { playerTag: '#P4', playerName: 'Алекс', attacksUsed: 3, maxAttacks: 6 },
                { playerTag: '#P5', playerName: 'BonusFiveOfSix', attacksUsed: 5, maxAttacks: 6 },
            ],
        });

        // Materialize and verify rendered notifications
        const txManager = new TransactionManager(db);
        const notificationRepo = new NotificationRepo(db);
        const notificationService = new NotificationService({
            notificationRepo,
            clansRepo,
            clanwarRepo: new ClanwarRepo(db),
            clanwarsLeagueRepo: new ClanwarsLeagueRepo(db),
            raidRepo,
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
            .prepare<[], { event_id: string; message_text: string }>(
                'SELECT event_id, message_text FROM notifications ORDER BY id;',
            )
            .all();
        expect(rows).toHaveLength(3);
        expect(rows[0]?.message_text).not.toContain('по данным на');
        expect(rows[1]?.message_text).toContain('Ещё не атаковали: 4 из 6 — список: /raid');
        expect(rows[1]?.message_text).toContain('по данным на 03:00 (UTC+3)');
        expect(rows[2]?.message_text).toContain('Без атак (2): ZeroSnapshot, Алекс (#P3)');
        expect(rows[2]?.message_text).toContain(
            'Не все атаки (2): Алекс (#P4) 3/6, BonusFiveOfSix 5/6',
        );
        expect(rows[2]?.message_text).toContain('по данным на 02:00 (UTC+3)');
        expect(rows[2]?.message_text).not.toContain('LateJoiner');
        expect(rows[2]?.message_text).not.toContain('EarlyLeaver');
        expect(rows[2]?.message_text).not.toContain('FinishedBase');
        expect(rows[2]?.message_text).not.toContain('FinishedBonus');
    });

    it('rejects raid payloads with invalid/zero timestamps or missing/unknown member tags before SQLite writes and events', async () => {
        const { db, clock, clansRepo, raidRepo, subscriptionRepo, domainEventsRepo } =
            setup(1_704_200_000);
        const txManager = new TransactionManager(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        let rawPayload: unknown;
        const apiClient: RaidApiClient = {
            getCompleteRaidData: (clanTag) => {
                try {
                    return Promise.resolve(
                        parseRaidSeasonsResponse(
                            rawPayload,
                            clanTag,
                            `/clans/${encodeURIComponent(clanTag)}/capitalraidseasons?limit=1`,
                        ),
                    );
                } catch (error: unknown) {
                    return Promise.reject(
                        error instanceof Error ? error : new Error(String(error)),
                    );
                }
            },
        };
        const service = new RaidService(clansRepo, raidRepo, apiClient, txManager, recorder, clock);

        const invalidPayloads: unknown[] = [
            {
                items: [
                    {
                        state: 'ongoing',
                        startTime: '00000000T00000',
                        endTime: '20240104T000000.000Z',
                        members: [{ tag: '#P1', attacks: 5 }],
                    },
                ],
            },
            {
                items: [
                    {
                        state: 'ended',
                        startTime: '20240101T000000.000Z',
                        endTime: '20240104T000000.000Z',
                        members: [{ tag: 'unknown', attacks: 6 }],
                    },
                ],
            },
            {
                items: [
                    {
                        state: 'ended',
                        startTime: '20240101T000000.000Z',
                        endTime: '20240104T000000.000Z',
                        members: [{ name: 'Missing Tag', attacks: 3 }],
                    },
                ],
            },
        ];

        for (const payload of invalidPayloads) {
            rawPayload = payload;
            const result = await service.updateData(CLAN_TAG);
            expect(result.successFlag).toBe(false);
            expect(result.events).toEqual([]);
        }

        expect(tableRowCount(db, 'clan_raids')).toBe(0);
        expect(tableRowCount(db, 'player_raid_snapshots')).toBe(0);
        expect(tableRowCount(db, 'players')).toBe(0);
        expect(tableRowCount(db, 'domain_events')).toBe(0);
    });

    it('recovers up to 4 raid seasons after downtime quietly for historical seasons and emits raids_ended only for fresh index=0', async () => {
        const weekSeconds = 7 * 24 * SECONDS_PER_HOUR;
        const season3Start = 1_700_000_000;
        const season2Start = season3Start + weekSeconds;
        const season1Start = season2Start + weekSeconds;
        const season0Start = season1Start + weekSeconds;
        const raidDuration = 72 * SECONDS_PER_HOUR;

        const { db, clock, clansRepo, raidRepo, subscriptionRepo, domainEventsRepo } = setup(
            season0Start + raidDuration + 2 * SECONDS_PER_HOUR,
        );
        const txManager = new TransactionManager(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        clansRepo.insertMinimalClan(CLAN_TAG);
        clansRepo.saveClan({
            tag: CLAN_TAG,
            name: 'Recovery Clan',
            description: '',
            locationId: 0,
            locationName: '',
            chatLanguageId: 0,
            chatLanguage: '',
            isFamilyFriendly: false,
        });
        clansRepo.savePlayers([
            { tag: '#P1', name: 'Alpha', clanTag: CLAN_TAG },
            { tag: '#P2', name: 'Bravo', clanTag: CLAN_TAG },
        ]);
        db.connection
            .prepare(
                'INSERT INTO clan_memberships (clan_tag, player_tag, joined_at, left_at) VALUES (?, ?, ?, NULL);',
            )
            .run(CLAN_TAG, '#P1', season3Start - 1_000);
        db.connection
            .prepare(
                'INSERT INTO clan_memberships (clan_tag, player_tag, joined_at, left_at) VALUES (?, ?, ?, NULL);',
            )
            .run(CLAN_TAG, '#P2', season3Start - 1_000);

        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.saveTelegramChat(5001, 0, 'Management');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');
        subscriptionRepo.subscribeToChat(5001, 0, CLAN_TAG, 'management');

        // Pre-seed season1 as an incomplete ongoing raid left behind before downtime
        const staleOngoingRef = raidRepo.saveRaid({
            clanTag: CLAN_TAG,
            startTime: season1Start,
            endTime: season1Start + raidDuration,
            state: 'ongoing',
            totalLoot: 10_000,
            raidsCompleted: 1,
            totalAttacks: 2,
            enemyDistrictsDestroyed: 1,
            offensiveReward: 100,
            defensiveReward: 20,
        });

        const seasonsFromApi: CompleteRaidData[] = [
            makeRaidData({
                startTime: season0Start,
                endTime: season0Start + raidDuration,
                state: 'ended',
                totalLoot: 150_000,
                raidsCompleted: 6,
            }),
            makeRaidData({
                startTime: season1Start,
                endTime: season1Start + raidDuration,
                state: 'ended',
                totalLoot: 130_000,
                raidsCompleted: 5,
            }),
            makeRaidData({
                startTime: season2Start,
                endTime: season2Start + raidDuration,
                state: 'ended',
                totalLoot: 120_000,
                raidsCompleted: 5,
            }),
            makeRaidData({
                startTime: season3Start,
                endTime: season3Start + raidDuration,
                state: 'ended',
                totalLoot: 110_000,
                raidsCompleted: 4,
            }),
        ];

        const requestedLimits: (number | undefined)[] = [];
        const apiClient: RaidApiClient = {
            getCompleteRaidData: () => Promise.resolve(seasonsFromApi[0] ?? null),
            getCompleteRaidSeasons: (_tag, _signal, limit) => {
                requestedLimits.push(limit);
                return Promise.resolve(seasonsFromApi);
            },
        };
        const service = new RaidService(clansRepo, raidRepo, apiClient, txManager, recorder, clock);

        const first = await service.updateData(CLAN_TAG);
        const second = await service.updateData(CLAN_TAG);

        expect(requestedLimits).toEqual([4, 4]);
        expect(first.successFlag).toBe(true);
        expect(second.successFlag).toBe(true);
        // Only index=0 emits a live raids_ended event
        expect(first.events).toHaveLength(1);
        const liveEvent = first.events[0];
        if (liveEvent?.type !== APPLICATION_EVENT_TYPES.raidsEnded) {
            throw new Error('Expected live RaidsEndedEvent for index=0');
        }

        // All 4 seasons persisted as ended + is_complete = 1, including upgrading the stale ongoing season1
        const storedRaids = db.connection
            .prepare<
                [],
                {
                    id: number;
                    start_time: number;
                    state: string;
                    is_complete: number;
                    total_loot: number;
                }
            >(
                'SELECT id, start_time, state, is_complete, total_loot FROM clan_raids ORDER BY start_time ASC;',
            )
            .all();
        expect(storedRaids).toHaveLength(4);
        for (const row of storedRaids) {
            expect(row.state).toBe('ended');
            expect(row.is_complete).toBe(1);
        }
        const recoveredSeason1 = storedRaids.find((row) => row.start_time === season1Start);
        expect(recoveredSeason1).toMatchObject({
            id: staleOngoingRef.raidId,
            state: 'ended',
            is_complete: 1,
            total_loot: 130_000,
        });

        // All 4 seasons have raids_ended in domain_events (3 via recordSkipped + 1 live),
        // but ONLY the latest season (index=0) has pending destinations (summaries + discipline = 2)
        expect(tableRowCount(db, 'domain_events')).toBe(4);
        const pending = domainEventsRepo.getPendingDestinations(50);
        expect(pending).toHaveLength(2);
        expect(new Set(pending.map((d) => d.eventId))).toEqual(
            new Set([String(liveEvent.raidReference.raidId)]),
        );

        // Materializing index=0 produces raids_comparison using all 3 recovered previous raids
        const notificationRepo = new NotificationRepo(db);
        const notificationService = new NotificationService({
            notificationRepo,
            clansRepo,
            clanwarRepo: new ClanwarRepo(db),
            clanwarsLeagueRepo: new ClanwarsLeagueRepo(db),
            raidRepo,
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

        const comparisonRow = db.connection
            .prepare<[], { message_text: string }>(
                "SELECT message_text FROM notifications WHERE event_type = 'raids_comparison';",
            )
            .get();
        expect(comparisonRow?.message_text).toContain('СРАВНЕНИЕ СО СРЕДНИМ ЗА 3 ПРЕДЫДУЩИХ РЕЙДА');
        expect(comparisonRow?.message_text).not.toContain('Малая выборка');
        expect(comparisonRow?.message_text).not.toContain('Неполное покрытие истории');
    });

    it('saves unobserved ended index=0 quietly when older than 24h, emits normally at exact 24h boundary or when previously observed ongoing', async () => {
        const startTime = 1_700_000_000;
        const endTime = startTime + 72 * SECONDS_PER_HOUR;

        // 1. Unobserved index=0 ended > 24h ago (exact boundary + 1s) -> quiet via recordSkipped
        {
            const {
                db,
                clock,
                clansRepo,
                raidRepo,
                subscriptionRepo,
                domainEventsRepo,
                apiClient,
                service,
            } = setup(endTime + RAID_ENDED_REPORT_FRESHNESS_WINDOW_SECONDS + 1);
            clansRepo.insertMinimalClan(CLAN_TAG);
            subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
            subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

            apiClient.raidData = makeRaidData({ startTime, endTime, state: 'ended' });
            const result = await service.updateData(CLAN_TAG);
            expect(result.successFlag).toBe(true);
            expect(result.events).toHaveLength(0);
            expect(tableRowCount(db, 'clan_raids')).toBe(1);
            expect(raidRepo.getRaidObservationByStartTime(CLAN_TAG, startTime)).toMatchObject({
                state: 'ended',
                isComplete: true,
            });
            // Recorded via recordSkipped for idempotency with 0 destinations
            expect(tableRowCount(db, 'domain_events')).toBe(1);
            expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(0);

            // Even if polled again later -> still 0 destinations
            clock.advance(15 * 60 * 1000);
            await service.updateData(CLAN_TAG);
            expect(tableRowCount(db, 'domain_events')).toBe(1);
            expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(0);
        }

        // 2. Unobserved index=0 ended at exact 24h boundary (now - endTime === 86400) -> normal raids_ended
        {
            const { db, clansRepo, subscriptionRepo, domainEventsRepo, apiClient, service } = setup(
                endTime + RAID_ENDED_REPORT_FRESHNESS_WINDOW_SECONDS,
            );
            clansRepo.insertMinimalClan(CLAN_TAG);
            subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
            subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

            apiClient.raidData = makeRaidData({ startTime, endTime, state: 'ended' });
            const result = await service.updateData(CLAN_TAG);
            expect(result.successFlag).toBe(true);
            expect(result.events).toHaveLength(1);
            expect(result.events[0]?.type).toBe(APPLICATION_EVENT_TYPES.raidsEnded);
            expect(tableRowCount(db, 'domain_events')).toBe(1);
            expect(domainEventsRepo.getPendingDestinations(50)).toHaveLength(1);
        }

        // 3. Previously observed ongoing index=0 that ended 36h ago (> 24h) -> STILL emits raids_ended normally
        {
            const { db, clock, clansRepo, subscriptionRepo, domainEventsRepo, apiClient, service } =
                setup(startTime + 2 * SECONDS_PER_HOUR);
            clansRepo.insertMinimalClan(CLAN_TAG);
            subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
            subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

            apiClient.raidData = makeRaidData({ startTime, endTime, state: 'ongoing' });
            await service.updateData(CLAN_TAG);

            // Outage across endTime + 36h
            clock.setNow((endTime + 36 * SECONDS_PER_HOUR) * 1000);
            apiClient.raidData = makeRaidData({ startTime, endTime, state: 'ended' });

            const ended = await service.updateData(CLAN_TAG);
            expect(ended.successFlag).toBe(true);
            expect(ended.events).toHaveLength(1);
            expect(ended.events[0]?.type).toBe(APPLICATION_EVENT_TYPES.raidsEnded);
            expect(
                domainEventsRepo
                    .getPendingDestinations(50)
                    .filter((d) => d.eventType === APPLICATION_EVENT_TYPES.raidsEnded),
            ).toHaveLength(1);

            // Subsequent poll 15 min later does not duplicate destinations
            clock.advance(15 * 60 * 1000);
            const repeated = await service.updateData(CLAN_TAG);
            expect(repeated.successFlag).toBe(true);
            expect(repeated.events).toHaveLength(0);
            expect(
                domainEventsRepo
                    .getPendingDestinations(50)
                    .filter((d) => d.eventType === APPLICATION_EVENT_TYPES.raidsEnded),
            ).toHaveLength(1);
            expect(tableRowCount(db, 'clan_raids')).toBe(1);
        }
    });

    it('keeps active index=0 reminders normal while quietly backfilling historical index > 0 seasons', async () => {
        const weekSeconds = 7 * 24 * SECONDS_PER_HOUR;
        const prevStart = 1_700_000_000;
        const currStart = prevStart + weekSeconds;
        const raidDuration = 72 * SECONDS_PER_HOUR;

        const { db, clock, clansRepo, raidRepo, subscriptionRepo, domainEventsRepo } = setup(
            currStart + 10 * 60,
        );
        const txManager = new TransactionManager(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        clansRepo.insertMinimalClan(CLAN_TAG);
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Players');
        subscriptionRepo.subscribeToChat(-1001, 0, CLAN_TAG, 'players');

        const apiClient: RaidApiClient = {
            getCompleteRaidData: () => Promise.resolve(null),
            getCompleteRaidSeasons: () =>
                Promise.resolve([
                    makeRaidData({
                        startTime: currStart,
                        endTime: currStart + raidDuration,
                        state: 'ongoing',
                        totalLoot: 50_000,
                    }),
                    makeRaidData({
                        startTime: prevStart,
                        endTime: prevStart + raidDuration,
                        state: 'ended',
                        totalLoot: 120_000,
                    }),
                ]),
        };
        const service = new RaidService(clansRepo, raidRepo, apiClient, txManager, recorder, clock);

        const result = await service.updateData(CLAN_TAG);
        expect(result.successFlag).toBe(true);
        expect(result.events).toHaveLength(1);
        expect(result.events[0]).toMatchObject({
            type: APPLICATION_EVENT_TYPES.raidReminder,
            kind: RAID_REMINDER_KINDS.started,
        });
        expect(tableRowCount(db, 'clan_raids')).toBe(2);
        // 1 skipped raids_ended for prevStart + 1 live raid_reminder for currStart
        expect(tableRowCount(db, 'domain_events')).toBe(2);
        const pending = domainEventsRepo.getPendingDestinations(50);
        expect(pending).toHaveLength(1);
        expect(pending[0]?.eventType).toBe(APPLICATION_EVENT_TYPES.raidReminder);
    });

    it('never overwrites fresh ClanInfoService nicknames across multi-season raid backfills and repeated syncs, while filling placeholders newest-first', async () => {
        const weekSeconds = 7 * 24 * SECONDS_PER_HOUR;
        const oldStart = 1_700_000_000;
        const latestStart = oldStart + 3 * weekSeconds;
        const raidDuration = 72 * SECONDS_PER_HOUR;

        const { db, clock, clansRepo, raidRepo, subscriptionRepo, domainEventsRepo } = setup(
            latestStart + raidDuration + 60,
        );
        const txManager = new TransactionManager(db);
        const recorder = new DomainEventRecorder(
            new DomainEventPayloadSerializer(),
            subscriptionRepo,
            domainEventsRepo,
        );

        clansRepo.insertMinimalClan(CLAN_TAG);
        // ClanInfoService wrote the player's renamed nickname
        clansRepo.savePlayers([{ tag: '#RENAMED', name: 'NewClanInfoNick', clanTag: CLAN_TAG }]);
        // Placeholder rows: empty string and 'Unknown Player'
        db.connection
            .prepare('INSERT INTO players(tag, name, clan_tag) VALUES (?, ?, ?)')
            .run('#EMPTY_PLACEHOLDER', '', null);
        clansRepo.insertMinimal('#UNKNOWN_PLACEHOLDER');

        const apiClient: RaidApiClient = {
            getCompleteRaidData: () => Promise.resolve(null),
            getCompleteRaidSeasons: () =>
                Promise.resolve([
                    makeRaidData({
                        startTime: latestStart,
                        endTime: latestStart + raidDuration,
                        state: 'ended',
                        participants: [
                            {
                                playerTag: '#MULTI_GUEST',
                                playerName: 'NewestGuestNick',
                                attacksCount: 6,
                                bonusAttack: 1,
                                totalLoot: 20_000,
                            },
                            {
                                playerTag: '#EMPTY_PLACEHOLDER',
                                playerName: 'ResolvedFromLatest',
                                attacksCount: 5,
                                bonusAttack: 0,
                                totalLoot: 10_000,
                            },
                        ],
                    }),
                    makeRaidData({
                        startTime: oldStart,
                        endTime: oldStart + raidDuration,
                        state: 'ended',
                        participants: [
                            {
                                playerTag: '#RENAMED',
                                playerName: 'OldHistoricalNick',
                                attacksCount: 6,
                                bonusAttack: 1,
                                totalLoot: 18_000,
                            },
                            {
                                playerTag: '#MULTI_GUEST',
                                playerName: 'OldGuestNick',
                                attacksCount: 6,
                                bonusAttack: 1,
                                totalLoot: 15_000,
                            },
                            {
                                playerTag: '#UNKNOWN_PLACEHOLDER',
                                playerName: 'ResolvedFromHistory',
                                attacksCount: 5,
                                bonusAttack: 0,
                                totalLoot: 12_000,
                            },
                        ],
                    }),
                ]),
        };
        const service = new RaidService(clansRepo, raidRepo, apiClient, txManager, recorder, clock);

        const first = await service.updateData(CLAN_TAG);
        const second = await service.updateData(CLAN_TAG);
        expect(first.successFlag).toBe(true);
        expect(second.successFlag).toBe(true);

        const rows = db.connection
            .prepare('SELECT tag, name, clan_tag FROM players ORDER BY tag ASC')
            .all() as { tag: string; name: string; clan_tag: string | null }[];
        expect(rows).toEqual([
            { tag: '#EMPTY_PLACEHOLDER', name: 'ResolvedFromLatest', clan_tag: null },
            { tag: '#MULTI_GUEST', name: 'NewestGuestNick', clan_tag: null },
            { tag: '#RENAMED', name: 'NewClanInfoNick', clan_tag: CLAN_TAG },
            { tag: '#UNKNOWN_PLACEHOLDER', name: 'ResolvedFromHistory', clan_tag: null },
        ]);
    });
});
