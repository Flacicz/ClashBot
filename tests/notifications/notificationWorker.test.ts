import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FakeClock } from '../../src/common/clock.js';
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
    SYNC_OUTAGE_RECOVERED_ERROR,
    SubscriptionRepo,
    TransactionManager,
} from '../../src/database/index.js';
import {
    DomainEventPayloadDeserializer,
    DomainEventPayloadSerializer,
    DomainEventRecorder,
    DomainEventWorker,
} from '../../src/domainEvents/index.js';
import { APPLICATION_EVENT_TYPES, type ApplicationEvent } from '../../src/events/index.js';
import { createLogger } from '../../src/logging/index.js';
import {
    NotificationService,
    NotificationWorker,
    TelegramDeliveryError,
    type TelegramGateway,
} from '../../src/notifications/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');
const CLAN_TAG = '#2PPLQ';
const INITIAL_CLOCK_MS = 1_700_000_000_000;

interface DeliveredMessage {
    readonly chatId: number;
    readonly messageThreadId: number;
    readonly text: string;
}

interface NotificationStatusRow {
    readonly id: number;
    readonly event_type: string;
    readonly event_id: string;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly status: string;
    readonly claimed_at: number | null;
    readonly last_error: string | null;
}

function getNotificationsByEventId(db: Database, eventId: string): NotificationStatusRow[] {
    return db.connection
        .prepare<[string], NotificationStatusRow>(
            `SELECT id,
                    event_type,
                    event_id,
                    chat_id,
                    message_thread_id,
                    status,
                    claimed_at,
                    last_error
             FROM notifications
             WHERE event_id = ?
             ORDER BY id;`,
        )
        .all(eventId);
}

describe('NotificationWorker fairness and SyncFailureEvent -> SyncRecoveryEvent cancellation (#69)', () => {
    const openDatabases: Database[] = [];

    function createHarness(options?: {
        readonly batchSize?: number;
        readonly retryPolicy?: RetryPolicy;
    }) {
        const db = new Database(':memory:');
        openDatabases.push(db);
        const tx = new TransactionManager(db);
        new MigratorManager(db, tx).migrate(REAL_MIGRATIONS_PATH);

        const clock = new FakeClock(INITIAL_CLOCK_MS);
        const clansRepo = new ClansRepo(db);
        const clanwarRepo = new ClanwarRepo(db);
        const clanwarsLeagueRepo = new ClanwarsLeagueRepo(db);
        const raidRepo = new RaidRepo(db);
        const subscriptionRepo = new SubscriptionRepo(db);
        const domainEventsRepo = new DomainEventsRepo(db);
        const notificationRepo = new NotificationRepo(db);
        const serializer = new DomainEventPayloadSerializer();
        const deserializer = new DomainEventPayloadDeserializer();
        const recorder = new DomainEventRecorder(serializer, subscriptionRepo, domainEventsRepo);
        const logger = createLogger({ level: 'silent' });

        clansRepo.insertMinimalClan(CLAN_TAG);
        db.connection.prepare("UPDATE clans SET name = 'Alpha Clan' WHERE tag = ?;").run(CLAN_TAG);

        const delivered: DeliveredMessage[] = [];
        let responder:
            ((chatId: number, text: string, messageThreadId: number) => Promise<void>) | undefined;

        const telegramGateway: TelegramGateway = {
            async sendMessage(chatId, text, messageThreadId = 0) {
                expect(db.connection.inTransaction).toBe(false);
                if (responder !== undefined) {
                    await responder(chatId, text, messageThreadId);
                    return;
                }
                delivered.push({ chatId, messageThreadId, text });
            },
        };

        const notificationWorker = new NotificationWorker({
            notificationRepo,
            telegramGateway,
            clock,
            logger,
            ...(options?.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
            ...(options?.retryPolicy !== undefined ? { retryPolicy: options.retryPolicy } : {}),
        });

        const notificationService = new NotificationService({
            notificationRepo,
            clansRepo,
            clanwarRepo,
            clanwarsLeagueRepo,
            raidRepo,
            subscriptionRepo,
            transactionManager: tx,
            notificationWorker,
            logger,
        });

        const domainEventWorker = new DomainEventWorker({
            domainEventsRepo,
            deserializer,
            notificationService,
            notificationWorker,
            transactionManager: tx,
            clock,
            logger,
        });

        return {
            db,
            clock,
            subscriptionRepo,
            domainEventsRepo,
            notificationRepo,
            recorder,
            notificationService,
            notificationWorker,
            domainEventWorker,
            delivered,
            setResponder(
                fn:
                    | ((chatId: number, text: string, messageThreadId: number) => Promise<void>)
                    | undefined,
            ) {
                responder = fn;
            },
        };
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
    });

    it('prevents a noisy or failing chat from monopolizing a batch and delivers fairly across chats and forum topics', async () => {
        const h = createHarness({ batchSize: 3 });
        const now = h.clock.nowEpochSeconds();

        // Problematic chat -1001 (thread 0) has a backlog of 6 messages and hits Telegram 429
        for (let i = 1; i <= 6; i += 1) {
            h.notificationRepo.enqueueIfAbsent(
                `Noisy-${String(i)}`,
                'PlayerJoinedClanEvent',
                `noisy-${String(i)}`,
                -1001,
                0,
            );
        }
        // Healthy destinations enqueued AFTER the backlog
        h.notificationRepo.enqueueIfAbsent('Healthy-B-1', 'PlayerJoinedClanEvent', 'b-1', -2002, 0);
        h.notificationRepo.enqueueIfAbsent('Healthy-B-2', 'PlayerJoinedClanEvent', 'b-2', -2002, 0);
        h.notificationRepo.enqueueIfAbsent(
            'Healthy-Topic-1',
            'PlayerJoinedClanEvent',
            't-1',
            -1001,
            42,
        );

        h.db.connection
            .prepare('UPDATE notifications SET created_at = ?, next_attempt_at = ?;')
            .run(now, now);

        const attempted: string[] = [];
        h.setResponder((chatId, text, messageThreadId) => {
            attempted.push(`${String(chatId)}:${String(messageThreadId)}:${text}`);
            if (chatId === -1001 && messageThreadId === 0) {
                return Promise.reject(
                    new TelegramDeliveryError('Too Many Requests', {
                        kind: 'rate_limit',
                        statusCode: 429,
                        retryAfterSeconds: 30,
                    }),
                );
            }
            h.delivered.push({ chatId, messageThreadId, text });
            return Promise.resolve();
        });

        // A single processPending() with batchSize=3 serves all 3 destinations in round 1
        await h.notificationWorker.processPending();

        expect(attempted).toEqual([
            '-1001:0:Noisy-1',
            '-2002:0:Healthy-B-1',
            '-1001:42:Healthy-Topic-1',
        ]);
        expect(h.delivered).toEqual([
            { chatId: -2002, messageThreadId: 0, text: 'Healthy-B-1' },
            { chatId: -1001, messageThreadId: 42, text: 'Healthy-Topic-1' },
        ]);

        // Second processPending() serves Healthy-B-2 immediately without waiting behind remaining Noisy-2..6
        await h.notificationWorker.processPending();
        expect(h.delivered.map((m) => m.text)).toEqual([
            'Healthy-B-1',
            'Healthy-Topic-1',
            'Healthy-B-2',
        ]);
    });

    it('preserves strict 1..N part_index ordering for multi-part messages while keeping fairness against subsequent backlog messages', async () => {
        const h = createHarness({ batchSize: 2 });
        const now = h.clock.nowEpochSeconds();

        // Chat A has a 3-part report followed by 3 single-part backlog messages
        h.notificationRepo.enqueueIfAbsent(
            'A-part-1/3',
            'war_roster_reliability',
            'w1',
            -1001,
            0,
            1,
            3,
        );
        h.notificationRepo.enqueueIfAbsent(
            'A-part-2/3',
            'war_roster_reliability',
            'w1',
            -1001,
            0,
            2,
            3,
        );
        h.notificationRepo.enqueueIfAbsent(
            'A-part-3/3',
            'war_roster_reliability',
            'w1',
            -1001,
            0,
            3,
            3,
        );
        h.notificationRepo.enqueueIfAbsent('A-after-1', 'PlayerJoinedClanEvent', 'a1', -1001, 0);
        h.notificationRepo.enqueueIfAbsent('A-after-2', 'PlayerJoinedClanEvent', 'a2', -1001, 0);

        // Chat B has 1 message
        h.notificationRepo.enqueueIfAbsent('B-1', 'PlayerJoinedClanEvent', 'b1', -2002, 0);

        h.db.connection
            .prepare('UPDATE notifications SET created_at = ?, next_attempt_at = ?;')
            .run(now, now);

        // Run batches until drained
        await h.notificationWorker.processPending();
        await h.notificationWorker.processPending();
        await h.notificationWorker.processPending();

        // Parts 1->2->3 are strictly ordered, and Chat B is delivered BEFORE A-after-1/A-after-2
        expect(h.delivered.map((m) => m.text)).toEqual([
            'A-part-1/3',
            'A-part-2/3',
            'A-part-3/3',
            'B-1',
            'A-after-1',
            'A-after-2',
        ]);
    });

    it('silently cancels both SyncFailureEvent and SyncRecoveryEvent when failure is in retry backoff and outage recovers before delivery', async () => {
        const h = createHarness();
        const chatId = 5001;
        h.subscriptionRepo.saveTelegramChat(chatId, 0, 'Management');
        h.subscriptionRepo.subscribeToChat(chatId, 0, CLAN_TAG, 'management');

        const failureEvent: ApplicationEvent = {
            type: APPLICATION_EVENT_TYPES.syncFailure,
            clanTag: CLAN_TAG,
            serviceName: 'ClanInfoService',
            errorMsg: 'HTTP 503 Service Unavailable',
            attempts: 3,
            outageId: 42,
        };
        const recoveryEvent: ApplicationEvent = {
            type: APPLICATION_EVENT_TYPES.syncRecovery,
            clanTag: CLAN_TAG,
            serviceName: 'ClanInfoService',
            outageId: 42,
        };

        // 1. Failure recorded & materialized, first delivery attempt hits transient HTTP 503 -> retry backoff
        h.recorder.recordAll([failureEvent]);
        h.domainEventWorker.processPending();

        h.setResponder(() =>
            Promise.reject(
                new TelegramDeliveryError('Bad Gateway', { kind: 'transient', statusCode: 502 }),
            ),
        );
        await h.notificationWorker.processPending();
        expect(h.delivered).toHaveLength(0);

        const afterRetryRows = getNotificationsByEventId(h.db, '42');
        expect(afterRetryRows).toHaveLength(1);
        expect(afterRetryRows[0]?.status).toBe('pending');

        // 2. Telegram is healthy again, but before the retry fires the sync outage recovers
        h.setResponder(undefined);
        h.recorder.recordAll([recoveryEvent]);
        h.domainEventWorker.processPending();

        // Both SyncFailureEvent and SyncRecoveryEvent are silently cancelled
        const cancelledRows = getNotificationsByEventId(h.db, '42');
        expect(cancelledRows.map((r) => [r.event_type, r.status, r.last_error])).toEqual([
            ['SyncFailureEvent', 'cancelled', SYNC_OUTAGE_RECOVERED_ERROR],
            ['SyncRecoveryEvent', 'cancelled', SYNC_OUTAGE_RECOVERED_ERROR],
        ]);

        // 3. Even after advancing clock past retry delay, NotificationWorker sends ZERO messages
        h.clock.advance(60_000);
        await h.notificationWorker.processPending();
        expect(h.delivered).toHaveLength(0);
    });

    it('cancels both when SyncFailureEvent is permanently failed and outage subsequently recovers', async () => {
        const h = createHarness({
            retryPolicy: new RetryPolicy({
                maxAttempts: 1,
                initialDelayMs: 500,
                maxDelayMs: 1000,
            }),
        });
        const chatId = 5002;
        h.subscriptionRepo.saveTelegramChat(chatId, 0, 'Management');
        h.subscriptionRepo.subscribeToChat(chatId, 0, CLAN_TAG, 'management');

        h.recorder.recordAll([
            {
                type: APPLICATION_EVENT_TYPES.syncFailure,
                clanTag: CLAN_TAG,
                serviceName: 'RaidService',
                errorMsg: 'HTTP 500',
                attempts: 3,
                outageId: 43,
            },
        ]);
        h.domainEventWorker.processPending();

        h.setResponder(() =>
            Promise.reject(
                new TelegramDeliveryError('Internal Error', { kind: 'transient', statusCode: 500 }),
            ),
        );
        await h.notificationWorker.processPending();
        expect(getNotificationsByEventId(h.db, '43')[0]?.status).toBe('failed');

        // Outage recovers -> both failure and recovery become cancelled, nothing delivered
        h.setResponder(undefined);
        h.recorder.recordAll([
            {
                type: APPLICATION_EVENT_TYPES.syncRecovery,
                clanTag: CLAN_TAG,
                serviceName: 'RaidService',
                outageId: 43,
            },
        ]);
        h.domainEventWorker.processPending();
        await h.notificationWorker.processPending();

        expect(h.delivered).toHaveLength(0);
        expect(getNotificationsByEventId(h.db, '43').map((r) => [r.event_type, r.status])).toEqual([
            ['SyncFailureEvent', 'cancelled'],
            ['SyncRecoveryEvent', 'cancelled'],
        ]);
    });

    it('reconciles directly enqueued pending SyncFailureEvent + SyncRecoveryEvent pairs inside NotificationWorker.processPending without delivering recovery ahead of failure', async () => {
        const h = createHarness();
        const now = h.clock.nowEpochSeconds();

        // Directly enqueue SyncFailureEvent in retry backoff and SyncRecoveryEvent ready now
        h.notificationRepo.enqueueIfAbsent('Failure 44', 'SyncFailureEvent', '44', -3001, 0);
        const fail = h.notificationRepo.getPending(10, now)[0];
        expect(fail).toBeDefined();
        if (fail !== undefined) {
            expect(h.notificationRepo.claimForSending(fail.id, now)).toBe(true);
            expect(h.notificationRepo.reschedule(fail.id, now + 30, 'HTTP 429')).toBe(true);
        }
        h.notificationRepo.enqueueIfAbsent('Recovery 44', 'SyncRecoveryEvent', '44', -3001, 0);

        await h.notificationWorker.processPending();
        expect(h.delivered).toHaveLength(0);

        h.clock.advance(60_000);
        await h.notificationWorker.processPending();
        expect(h.delivered).toHaveLength(0);

        expect(getNotificationsByEventId(h.db, '44').map((r) => [r.event_type, r.status])).toEqual([
            ['SyncFailureEvent', 'cancelled'],
            ['SyncRecoveryEvent', 'cancelled'],
        ]);
    });

    it('delivers SyncRecoveryEvent normally to chats where SyncFailureEvent was sent while cancelling both for chats where failure was undelivered', async () => {
        const h = createHarness();
        const healthyChatId = 6001;
        const rateLimitedChatId = 6002;
        h.subscriptionRepo.saveTelegramChat(healthyChatId, 0, 'Healthy Admin');
        h.subscriptionRepo.saveTelegramChat(rateLimitedChatId, 0, 'Rate Limited Admin');
        h.subscriptionRepo.subscribeToChat(healthyChatId, 0, CLAN_TAG, 'management');
        h.subscriptionRepo.subscribeToChat(rateLimitedChatId, 0, CLAN_TAG, 'management');

        h.recorder.recordAll([
            {
                type: APPLICATION_EVENT_TYPES.syncFailure,
                clanTag: CLAN_TAG,
                serviceName: 'ClanwarService',
                errorMsg: 'HTTP 503',
                attempts: 3,
                outageId: 45,
            },
        ]);
        h.domainEventWorker.processPending();

        // Healthy chat receives SyncFailureEvent; rate-limited chat gets HTTP 429 retry backoff
        h.setResponder((chatId, text, messageThreadId) => {
            if (chatId === rateLimitedChatId) {
                return Promise.reject(
                    new TelegramDeliveryError('Too Many Requests', {
                        kind: 'rate_limit',
                        statusCode: 429,
                        retryAfterSeconds: 60,
                    }),
                );
            }
            h.delivered.push({ chatId, messageThreadId, text });
            return Promise.resolve();
        });
        await h.notificationWorker.processPending();

        expect(h.delivered).toHaveLength(1);
        expect(h.delivered[0]?.chatId).toBe(healthyChatId);
        expect(h.delivered[0]?.text).toContain('ClanwarService');

        // Outage recovers and Telegram is healthy for both chats
        h.setResponder(undefined);
        h.recorder.recordAll([
            {
                type: APPLICATION_EVENT_TYPES.syncRecovery,
                clanTag: CLAN_TAG,
                serviceName: 'ClanwarService',
                outageId: 45,
            },
        ]);
        h.domainEventWorker.processPending();
        await h.notificationWorker.processPending();

        // Advance clock past 60s retry window to verify rate-limited chat still gets nothing
        h.clock.advance(120_000);
        await h.notificationWorker.processPending();

        // Healthy chat received Failure followed by Recovery; rate-limited chat received ZERO messages
        expect(h.delivered).toHaveLength(2);
        expect(h.delivered.map((m) => m.chatId)).toEqual([healthyChatId, healthyChatId]);
        expect(h.delivered[1]?.text).toContain('ВОССТАНОВЛЕНА');

        expect(
            getNotificationsByEventId(h.db, '45').map((r) => ({
                chatId: r.chat_id,
                eventType: r.event_type,
                status: r.status,
            })),
        ).toEqual([
            { chatId: healthyChatId, eventType: 'SyncFailureEvent', status: 'sent' },
            { chatId: rateLimitedChatId, eventType: 'SyncFailureEvent', status: 'cancelled' },
            { chatId: healthyChatId, eventType: 'SyncRecoveryEvent', status: 'sent' },
            { chatId: rateLimitedChatId, eventType: 'SyncRecoveryEvent', status: 'cancelled' },
        ]);
    });

    it('cancels both when SyncFailureEvent is in sending status and outage recovers before completion', async () => {
        const h = createHarness();
        const chatId = 6003;
        h.subscriptionRepo.saveTelegramChat(chatId, 0, 'Management');
        h.subscriptionRepo.subscribeToChat(chatId, 0, CLAN_TAG, 'management');
        const now = h.clock.nowEpochSeconds();

        h.recorder.recordAll([
            {
                type: APPLICATION_EVENT_TYPES.syncFailure,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                errorMsg: 'HTTP 503',
                attempts: 3,
                outageId: 46,
            },
        ]);
        h.domainEventWorker.processPending();

        const failRow = getNotificationsByEventId(h.db, '46')[0];
        expect(failRow).toBeDefined();
        if (failRow !== undefined) {
            expect(h.notificationRepo.claimForSending(failRow.id, now)).toBe(true);
        }

        h.recorder.recordAll([
            {
                type: APPLICATION_EVENT_TYPES.syncRecovery,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                outageId: 46,
            },
        ]);
        h.domainEventWorker.processPending();
        await h.notificationWorker.processPending();

        expect(h.delivered).toHaveLength(0);
        expect(
            getNotificationsByEventId(h.db, '46').map((r) => ({
                eventType: r.event_type,
                status: r.status,
                claimedAt: r.claimed_at,
                lastError: r.last_error,
            })),
        ).toEqual([
            {
                eventType: 'SyncFailureEvent',
                status: 'cancelled',
                claimedAt: null,
                lastError: SYNC_OUTAGE_RECOVERED_ERROR,
            },
            {
                eventType: 'SyncRecoveryEvent',
                status: 'cancelled',
                claimedAt: null,
                lastError: SYNC_OUTAGE_RECOVERED_ERROR,
            },
        ]);

        // Late completion attempt on the cancelled sending row is a safe no-op
        if (failRow !== undefined) {
            expect(h.notificationRepo.markAsSent(failRow.id)).toBe(false);
            expect(h.notificationRepo.reschedule(failRow.id, now + 10, 'late error')).toBe(false);
        }
    });
});
