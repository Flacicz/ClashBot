import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FakeClock } from '../../src/common/clock.js';
import { DatabaseError } from '../../src/common/errors.js';
import {
    ClansRepo,
    Database,
    DomainEventsRepo,
    MigratorManager,
    NOTIFICATION_EXPIRED_ERROR,
    NotificationRepo,
    SYNC_OUTAGE_RECOVERED_ERROR,
    SubscriptionRepo,
    TransactionManager,
} from '../../src/database/index.js';
import { NotificationWorker, type TelegramGateway } from '../../src/notifications/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');

function createMigratedDb(): Database {
    const db = new Database(':memory:');
    const txManager = new TransactionManager(db);
    const migrator = new MigratorManager(db, txManager);
    migrator.migrate(REAL_MIGRATIONS_PATH);
    return db;
}

function mustExist<T>(value: T | null | undefined, label: string): T {
    if (value === undefined || value === null) {
        throw new Error(`Expected ${label} to be defined`);
    }
    return value;
}

describe('NotificationRepo', () => {
    const openDatabases: Database[] = [];

    function setup(): {
        db: Database;
        clansRepo: ClansRepo;
        subscriptionRepo: SubscriptionRepo;
        domainEventsRepo: DomainEventsRepo;
        repo: NotificationRepo;
    } {
        const db = createMigratedDb();
        openDatabases.push(db);
        return {
            db,
            clansRepo: new ClansRepo(db),
            subscriptionRepo: new SubscriptionRepo(db),
            domainEventsRepo: new DomainEventsRepo(db),
            repo: new NotificationRepo(db),
        };
    }

    function createDestination(
        domainEventsRepo: DomainEventsRepo,
        eventId: string,
        subscriptionId: number,
        chatId = -1001,
        messageThreadId = 0,
    ): number {
        domainEventsRepo.appendEvent(
            {
                eventType: 'war_ended',
                eventId,
                payload: '{}',
                payloadVersion: 1,
                clanTag: '#CLAN1',
            },
            [
                {
                    chatId,
                    messageThreadId,
                    category: 'summaries',
                    subscriptionId,
                },
            ],
        );
        const destinations = domainEventsRepo.getPendingDestinations(100);
        const match = destinations.find(
            (d) => d.eventId === eventId && d.subscriptionId === subscriptionId,
        );
        if (match === undefined) {
            throw new Error('Expected destination to be created');
        }
        return match.destinationId;
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
    });

    it('enqueues domain-event notifications idempotently and supports composite event types per destination', () => {
        const { domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, '42', 10);

        expect(
            repo.enqueueDomainEventIfAbsent('War ended', destId, 'war_ended', '42', -1001, 0, 1, 1),
        ).toBe(true);
        // Duplicate for the same (destination, event_type, event_id, part_index) is ignored.
        expect(
            repo.enqueueDomainEventIfAbsent(
                'War ended duplicate',
                destId,
                'war_ended',
                '42',
                -1001,
                0,
                1,
                1,
            ),
        ).toBe(false);
        // Different composite event_type for the same destination is allowed.
        expect(
            repo.enqueueDomainEventIfAbsent(
                'War comparison',
                destId,
                'war_comparison',
                '42',
                -1001,
                0,
                1,
                1,
            ),
        ).toBe(true);

        const pending = repo.getPending(10);
        expect(pending).toHaveLength(2);
        expect(pending.map((n) => n.eventType)).toEqual(['war_ended', 'war_comparison']);
        expect(pending[0]).toMatchObject({
            eventType: 'war_ended',
            eventId: '42',
            chatId: -1001,
            messageThreadId: 0,
            messageText: 'War ended',
            attempts: 0,
        });
    });

    it('preserves legacy enqueueIfAbsent idempotency without colliding with durable destination rows', () => {
        const { domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, '50', 10, -1001, 0);

        expect(repo.enqueueIfAbsent('Legacy text', 'war_ended', '50', -1001, 0)).toBe(true);
        expect(repo.enqueueIfAbsent('Legacy dup', 'war_ended', '50', -1001, 0)).toBe(false);

        // Durable destination row with the same event/chat/thread is independent of legacy row.
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Durable text',
                destId,
                'war_ended',
                '50',
                -1001,
                0,
                1,
                1,
            ),
        ).toBe(true);

        expect(repo.getPending(10)).toHaveLength(2);
    });

    it('enforces claimForSending before reschedule, markAsSent and markAsFailed transitions', () => {
        const { db, domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, '60', 10);

        repo.enqueueDomainEventIfAbsent('Msg 1', destId, 'war_ended', '60', -1001, 0, 1, 1);
        repo.enqueueDomainEventIfAbsent('Msg 2', destId, 'war_comparison', '60', -1001, 0, 1, 1);

        expect(repo.getPending(0)).toEqual([]);
        expect(repo.getPending(-1)).toEqual([]);

        const pending = repo.getPending(10);
        expect(pending).toHaveLength(2);
        const msg1 = mustExist(pending[0], 'msg1');
        const msg2 = mustExist(pending[1], 'msg2');
        expect(repo.isPending(msg1.id)).toBe(true);
        expect(repo.isPending(999_999)).toBe(false);

        // Completion methods MUST NOT update records still in 'pending' status.
        const futureTs = Math.floor(Date.now() / 1000) + 600;
        expect(repo.markAsSent(msg1.id)).toBe(false);
        expect(repo.reschedule(msg1.id, futureTs, 'not claimed')).toBe(false);
        expect(repo.markAsFailed(msg1.id, 'not claimed')).toBe(false);

        // Claim msg1 atomically; second claim fails while already 'sending'.
        expect(repo.claimForSending(msg1.id, 1_700_000_000)).toBe(true);
        expect(repo.claimForSending(msg1.id, 1_700_000_001)).toBe(false);
        expect(repo.isPending(msg1.id)).toBe(false);

        const claimedRow = db.connection
            .prepare<[number], { status: string; claimed_at: number | null }>(
                'SELECT status, claimed_at FROM notifications WHERE id = ?;',
            )
            .get(msg1.id);
        expect(claimedRow).toEqual({ status: 'sending', claimed_at: 1_700_000_000 });

        // Reschedule msg1 from 'sending' -> 'pending' into the future, clearing claimed_at.
        expect(repo.reschedule(msg1.id, futureTs, 'HTTP 429 retry_after=600')).toBe(true);
        expect(repo.isPending(msg1.id)).toBe(true);
        expect(repo.getPending(10).map((n) => n.id)).toEqual([msg2.id]);
        const rescheduledRow = db.connection
            .prepare<[number], { status: string; claimed_at: number | null }>(
                'SELECT status, claimed_at FROM notifications WHERE id = ?;',
            )
            .get(msg1.id);
        expect(rescheduledRow).toEqual({ status: 'pending', claimed_at: null });

        // Claim msg1 again and mark as sent: transitions only from 'sending'.
        expect(repo.claimForSending(msg1.id, 1_700_000_600)).toBe(true);
        expect(repo.markAsSent(msg1.id)).toBe(true);
        expect(repo.isPending(msg1.id)).toBe(false);
        expect(repo.claimForSending(msg1.id, 1_700_000_700)).toBe(false);
        expect(repo.markAsSent(msg1.id)).toBe(false);
        expect(repo.reschedule(msg1.id, 1, 'late error')).toBe(false);
        expect(repo.markAsFailed(msg1.id, 'late fatal')).toBe(false);

        const sentRow = db.connection
            .prepare<
                [number],
                {
                    status: string;
                    sent_at: number | null;
                    next_attempt_at: number | null;
                    claimed_at: number | null;
                    last_error: string | null;
                    attempts: number;
                }
            >(
                'SELECT status, sent_at, next_attempt_at, claimed_at, last_error, attempts FROM notifications WHERE id = ?;',
            )
            .get(msg1.id);
        expect(sentRow?.status).toBe('sent');
        expect(sentRow?.sent_at).not.toBeNull();
        expect(sentRow?.next_attempt_at).toBeNull();
        expect(sentRow?.claimed_at).toBeNull();
        expect(sentRow?.last_error).toBeNull();
        expect(sentRow?.attempts).toBe(1);

        // Claim msg2 and mark as failed.
        expect(repo.claimForSending(msg2.id, 1_700_000_000)).toBe(true);
        expect(repo.markAsFailed(msg2.id, 'HTTP 403 bot was kicked')).toBe(true);
        expect(repo.isPending(msg2.id)).toBe(false);
        expect(repo.markAsSent(msg2.id)).toBe(false);

        const failedRow = db.connection
            .prepare<
                [number],
                {
                    status: string;
                    sent_at: number | null;
                    next_attempt_at: number | null;
                    claimed_at: number | null;
                    last_error: string | null;
                    attempts: number;
                }
            >(
                'SELECT status, sent_at, next_attempt_at, claimed_at, last_error, attempts FROM notifications WHERE id = ?;',
            )
            .get(msg2.id);
        expect(failedRow).toEqual({
            status: 'failed',
            sent_at: null,
            next_attempt_at: null,
            claimed_at: null,
            last_error: 'HTTP 403 bot was kicked',
            attempts: 1,
        });
    });

    it('cancels only pending notifications for the target subscription without touching sending/sent rows and blocks claim afterwards', () => {
        const { db, domainEventsRepo, repo } = setup();
        const destSub10 = createDestination(domainEventsRepo, '70', 10);
        const destSub20 = createDestination(domainEventsRepo, '71', 20);

        repo.enqueueDomainEventIfAbsent(
            'Pending sub10',
            destSub10,
            'war_ended',
            '70',
            -1001,
            0,
            1,
            1,
        );
        repo.enqueueDomainEventIfAbsent(
            'Sent sub10',
            destSub10,
            'war_comparison',
            '70',
            -1001,
            0,
            1,
            1,
        );
        repo.enqueueDomainEventIfAbsent(
            'Sending sub10',
            destSub10,
            'war_violations',
            '70',
            -1001,
            0,
            1,
            1,
        );
        repo.enqueueDomainEventIfAbsent(
            'Pending sub20',
            destSub20,
            'war_ended',
            '71',
            -1001,
            0,
            1,
            1,
        );
        repo.enqueueIfAbsent('Legacy pending', 'war_ended', 'legacy-70', -1001, 0);

        const all = repo.getPending(10);
        const pendingSub10 = mustExist(
            all.find((n) => n.messageText === 'Pending sub10'),
            'pendingSub10',
        );
        const sentSub10 = mustExist(
            all.find((n) => n.messageText === 'Sent sub10'),
            'sentSub10',
        );
        const sendingSub10 = mustExist(
            all.find((n) => n.messageText === 'Sending sub10'),
            'sendingSub10',
        );
        const pendingSub20 = mustExist(
            all.find((n) => n.messageText === 'Pending sub20'),
            'pendingSub20',
        );
        const legacyPending = mustExist(
            all.find((n) => n.messageText === 'Legacy pending'),
            'legacyPending',
        );

        expect(repo.claimForSending(sentSub10.id, 1_700_000_000)).toBe(true);
        expect(repo.markAsSent(sentSub10.id)).toBe(true);
        expect(repo.claimForSending(sendingSub10.id, 1_700_000_000)).toBe(true);

        const cancelledCount = repo.cancelForSubscription(10);
        expect(cancelledCount).toBe(1);

        expect(repo.isPending(pendingSub10.id)).toBe(false);
        expect(repo.claimForSending(pendingSub10.id, 1_700_000_010)).toBe(false);
        expect(repo.markAsSent(pendingSub10.id)).toBe(false);
        // In-flight sending row can still complete via markAsSent
        expect(repo.markAsSent(sendingSub10.id)).toBe(true);
        expect(repo.isPending(pendingSub20.id)).toBe(true);
        expect(repo.isPending(legacyPending.id)).toBe(true);

        const statusOf = (id: number): string | undefined =>
            db.connection
                .prepare<[number], { status: string }>(
                    'SELECT status FROM notifications WHERE id = ?;',
                )
                .get(id)?.status;

        expect(statusOf(pendingSub10.id)).toBe('cancelled');
        expect(statusOf(sentSub10.id)).toBe('sent');
        expect(statusOf(sendingSub10.id)).toBe('sent');
        expect(statusOf(pendingSub20.id)).toBe('pending');
        expect(statusOf(legacyPending.id)).toBe('pending');
    });

    it('recovers sending notifications on startup and by TTL while checking active subscription generations', () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, repo } = setup();
        clansRepo.insertMinimalClan('#CLAN1');
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Active Chat');
        subscriptionRepo.saveTelegramChat(-1002, 0, 'Cancelled Chat');
        subscriptionRepo.subscribeToChat(-1001, 0, '#CLAN1', 'players');
        subscriptionRepo.subscribeToChat(-1002, 0, '#CLAN1', 'players');

        const activeSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1001, 0, '#CLAN1') ?? undefined,
            'activeSubId',
        );
        const oldSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1002, 0, '#CLAN1') ?? undefined,
            'oldSubId',
        );

        const activeDestId = createDestination(domainEventsRepo, 'rec-active', activeSubId, -1001);
        const cancelledDestId = createDestination(domainEventsRepo, 'rec-cancel', oldSubId, -1002);

        repo.enqueueDomainEventIfAbsent(
            'Active fresh',
            activeDestId,
            'war_ended',
            'rec-active',
            -1001,
            0,
        );
        repo.enqueueDomainEventIfAbsent(
            'Active stale',
            activeDestId,
            'war_comparison',
            'rec-active',
            -1001,
            0,
        );
        repo.enqueueDomainEventIfAbsent(
            'Cancelled stale',
            cancelledDestId,
            'war_ended',
            'rec-cancel',
            -1002,
            0,
        );
        repo.enqueueIfAbsent('Legacy stale', 'war_ended', 'rec-legacy', -1003, 0);

        const queued = repo.getPending(10);
        const activeFresh = mustExist(
            queued.find((n) => n.messageText === 'Active fresh'),
            'activeFresh',
        );
        const activeStale = mustExist(
            queued.find((n) => n.messageText === 'Active stale'),
            'activeStale',
        );
        const cancelledStale = mustExist(
            queued.find((n) => n.messageText === 'Cancelled stale'),
            'cancelledStale',
        );
        const legacyStale = mustExist(
            queued.find((n) => n.messageText === 'Legacy stale'),
            'legacyStale',
        );

        expect(repo.claimForSending(activeFresh.id, 1_700_000_050)).toBe(true);
        expect(repo.claimForSending(activeStale.id, 1_700_000_000)).toBe(true);
        expect(repo.claimForSending(cancelledStale.id, 1_700_000_000)).toBe(true);
        expect(repo.claimForSending(legacyStale.id, 1_700_000_000)).toBe(true);

        // Unlink chat -1002 and re-link it to create a new subscription generation
        subscriptionRepo.unsubscribeFromChat(-1002, 0, '#CLAN1');
        subscriptionRepo.saveTelegramChat(-1002, 0, 'Cancelled Chat');
        subscriptionRepo.subscribeToChat(-1002, 0, '#CLAN1', 'players');
        const newSubId = subscriptionRepo.getSubscriptionId(-1002, 0, '#CLAN1');
        expect(newSubId).not.toBeNull();
        expect(newSubId).not.toBe(oldSubId);

        // TTL cutoff = 1_700_000_000 (exact boundary): recovers stale rows, leaves activeFresh untouched
        const ttlRecovered = repo.recoverStaleSending(1_700_000_000);
        expect(ttlRecovered).toEqual({ requeued: 2, cancelled: 1 });

        const inspect = (id: number) =>
            db.connection
                .prepare<
                    [number],
                    { status: string; claimed_at: number | null; last_error: string | null }
                >('SELECT status, claimed_at, last_error FROM notifications WHERE id = ?;')
                .get(id);

        expect(inspect(activeFresh.id)).toEqual({
            status: 'sending',
            claimed_at: 1_700_000_050,
            last_error: null,
        });
        expect(inspect(activeStale.id)).toEqual({
            status: 'pending',
            claimed_at: null,
            last_error: null,
        });
        expect(inspect(legacyStale.id)).toEqual({
            status: 'pending',
            claimed_at: null,
            last_error: null,
        });
        // Old subscription generation MUST be cancelled even though chat -1002 was re-linked
        expect(inspect(cancelledStale.id)).toEqual({
            status: 'cancelled',
            claimed_at: null,
            last_error: 'subscription cancelled',
        });

        // Startup recovery recovers ALL remaining 'sending' rows regardless of claimed_at
        const startupRecovered = repo.recoverAllSending();
        expect(startupRecovered).toEqual({ requeued: 1, cancelled: 0 });
        expect(inspect(activeFresh.id)).toEqual({
            status: 'pending',
            claimed_at: null,
            last_error: null,
        });
    });

    it('throws DatabaseError on invalid foreign key or part_index constraint violations', () => {
        const { domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, '80', 10);

        expect(() => {
            repo.enqueueDomainEventIfAbsent('Bad FK', 999_999, 'war_ended', '80', -1001, 0, 1, 1);
        }).toThrow(DatabaseError);

        expect(() => {
            repo.enqueueDomainEventIfAbsent('Bad part', destId, 'war_ended', '80', -1001, 0, 2, 1);
        }).toThrow(DatabaseError);
    });

    it('enforces strict 1..N ordering in getPending for multi-part durable and legacy notifications', () => {
        const { domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, '90', 10);

        // Durable 3-part report + independent 1-part report on the same destination
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Part 1',
                destId,
                'war_roster_reliability',
                '90',
                -1001,
                0,
                1,
                3,
            ),
        ).toBe(true);
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Part 2',
                destId,
                'war_roster_reliability',
                '90',
                -1001,
                0,
                2,
                3,
            ),
        ).toBe(true);
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Part 3',
                destId,
                'war_roster_reliability',
                '90',
                -1001,
                0,
                3,
                3,
            ),
        ).toBe(true);
        // Duplicate part_index=2 is ignored
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Part 2 dup',
                destId,
                'war_roster_reliability',
                '90',
                -1001,
                0,
                2,
                3,
            ),
        ).toBe(false);
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Violations',
                destId,
                'war_violations',
                '90',
                -1001,
                0,
                1,
                1,
            ),
        ).toBe(true);

        // Legacy 2-part report
        expect(repo.enqueueIfAbsent('Legacy 1', 'war_ended', 'legacy-90', -2002, 0, 1, 2)).toBe(
            true,
        );
        expect(repo.enqueueIfAbsent('Legacy 2', 'war_ended', 'legacy-90', -2002, 0, 2, 2)).toBe(
            true,
        );
        expect(repo.enqueueIfAbsent('Legacy 2 dup', 'war_ended', 'legacy-90', -2002, 0, 2, 2)).toBe(
            false,
        );

        // Initially only part 1 of each notification is eligible; round-robin selects one item
        // per destination (chat_id, message_thread_id) first while preserving part 1..N ordering.
        const batch1 = repo.getPending(20);
        expect(batch1.map((n) => [n.eventType, n.partIndex, n.partCount])).toEqual([
            ['war_roster_reliability', 1, 3],
            ['war_ended', 1, 2],
            ['war_violations', 1, 1],
        ]);

        const rosterPart1 = mustExist(batch1[0], 'rosterPart1');
        const legacyPart1 = mustExist(batch1[1], 'legacyPart1');
        const violations = mustExist(batch1[2], 'violations');

        const nowTs = Math.floor(Date.now() / 1000);

        // Claiming roster part 1 as 'sending' MUST keep part 2 and part 3 blocked while other notifications stay eligible
        expect(repo.claimForSending(rosterPart1.id, nowTs)).toBe(true);
        expect(repo.getPending(20).map((n) => n.id)).toEqual([violations.id, legacyPart1.id]);

        // Rescheduling roster part 1 keeps part 2 and part 3 blocked while other notifications remain eligible
        const futureTs = nowTs + 600;
        expect(repo.reschedule(rosterPart1.id, futureTs, 'HTTP 500')).toBe(true);
        expect(repo.getPending(20).map((n) => n.id)).toEqual([violations.id, legacyPart1.id]);

        // Claiming and marking part 1 sent unlocks ONLY part 2 (part 3 remains blocked)
        expect(repo.claimForSending(rosterPart1.id, futureTs)).toBe(true);
        expect(repo.claimForSending(violations.id, nowTs)).toBe(true);
        expect(repo.claimForSending(legacyPart1.id, nowTs)).toBe(true);
        expect(repo.markAsSent(rosterPart1.id)).toBe(true);
        expect(repo.markAsSent(violations.id)).toBe(true);
        expect(repo.markAsSent(legacyPart1.id)).toBe(true);

        const batch2 = repo.getPending(20);
        expect(batch2.map((n) => [n.eventType, n.partIndex, n.partCount])).toEqual([
            ['war_roster_reliability', 2, 3],
            ['war_ended', 2, 2],
        ]);

        const rosterPart2 = mustExist(batch2[0], 'rosterPart2');
        const legacyPart2 = mustExist(batch2[1], 'legacyPart2');
        expect(repo.claimForSending(rosterPart2.id, nowTs)).toBe(true);
        expect(repo.claimForSending(legacyPart2.id, nowTs)).toBe(true);
        expect(repo.markAsSent(rosterPart2.id)).toBe(true);
        expect(repo.markAsSent(legacyPart2.id)).toBe(true);

        const batch3 = repo.getPending(20);
        expect(batch3.map((n) => [n.eventType, n.partIndex, n.partCount])).toEqual([
            ['war_roster_reliability', 3, 3],
        ]);
    });

    it('atomically cascades failed status to remaining pending parts without touching sent parts or other notifications', () => {
        const { db, domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, '95', 10);

        repo.enqueueDomainEventIfAbsent(
            'Part 1',
            destId,
            'war_roster_reliability',
            '95',
            -1001,
            0,
            1,
            3,
        );
        repo.enqueueDomainEventIfAbsent(
            'Part 2',
            destId,
            'war_roster_reliability',
            '95',
            -1001,
            0,
            2,
            3,
        );
        repo.enqueueDomainEventIfAbsent(
            'Part 3',
            destId,
            'war_roster_reliability',
            '95',
            -1001,
            0,
            3,
            3,
        );
        repo.enqueueDomainEventIfAbsent(
            'Unrelated',
            destId,
            'war_violations',
            '95',
            -1001,
            0,
            1,
            1,
        );

        // Legacy 3-part notification where part 1 is sent and part 2 fails
        repo.enqueueIfAbsent('Legacy 1', 'war_ended', 'legacy-95', -2002, 0, 1, 3);
        repo.enqueueIfAbsent('Legacy 2', 'war_ended', 'legacy-95', -2002, 0, 2, 3);
        repo.enqueueIfAbsent('Legacy 3', 'war_ended', 'legacy-95', -2002, 0, 3, 3);

        const initial = repo.getPending(20);
        const rosterPart1 = mustExist(
            initial.find((n) => n.eventType === 'war_roster_reliability'),
            'rosterPart1',
        );
        const unrelated = mustExist(
            initial.find((n) => n.eventType === 'war_violations'),
            'unrelated',
        );
        const legacyPart1 = mustExist(
            initial.find((n) => n.eventId === 'legacy-95'),
            'legacyPart1',
        );

        const nowTs = Math.floor(Date.now() / 1000);

        // markAsFailed on an unclaimed pending row must NOT transition or cascade
        expect(repo.markAsFailed(rosterPart1.id, 'unclaimed fail')).toBe(false);
        expect(repo.isPending(rosterPart1.id)).toBe(true);

        // Claim and fail durable part 1 -> parts 2 and 3 cascade to failed with claimed_at = null; unrelated stays pending
        expect(repo.claimForSending(rosterPart1.id, nowTs)).toBe(true);
        expect(repo.markAsFailed(rosterPart1.id, 'HTTP 403 Forbidden')).toBe(true);

        const rosterRows = db.connection
            .prepare<
                [number],
                {
                    part_index: number;
                    status: string;
                    attempts: number;
                    claimed_at: number | null;
                    last_error: string | null;
                }
            >(
                `SELECT part_index, status, attempts, claimed_at, last_error
                 FROM notifications
                 WHERE domain_event_destination_id = ?
                   AND event_type = 'war_roster_reliability'
                 ORDER BY part_index;`,
            )
            .all(destId);

        expect(rosterRows).toEqual([
            {
                part_index: 1,
                status: 'failed',
                attempts: 1,
                claimed_at: null,
                last_error: 'HTTP 403 Forbidden',
            },
            {
                part_index: 2,
                status: 'failed',
                attempts: 0,
                claimed_at: null,
                last_error: 'Previous part 1/3 failed: HTTP 403 Forbidden',
            },
            {
                part_index: 3,
                status: 'failed',
                attempts: 0,
                claimed_at: null,
                last_error: 'Previous part 1/3 failed: HTTP 403 Forbidden',
            },
        ]);
        expect(repo.isPending(unrelated.id)).toBe(true);

        // Claim and send legacy part 1, then claim and fail legacy part 2 -> part 1 stays sent, part 3 cascades to failed
        expect(repo.claimForSending(legacyPart1.id, nowTs)).toBe(true);
        expect(repo.markAsSent(legacyPart1.id)).toBe(true);
        const legacyPart2 = mustExist(
            repo.getPending(20).find((n) => n.eventId === 'legacy-95'),
            'legacyPart2',
        );
        expect(legacyPart2.partIndex).toBe(2);
        expect(repo.claimForSending(legacyPart2.id, nowTs)).toBe(true);
        expect(repo.markAsFailed(legacyPart2.id, 'HTTP 400 Bad Request')).toBe(true);

        const legacyRows = db.connection
            .prepare<
                [string],
                {
                    part_index: number;
                    status: string;
                    attempts: number;
                    claimed_at: number | null;
                    last_error: string | null;
                }
            >(
                `SELECT part_index, status, attempts, claimed_at, last_error
                 FROM notifications
                 WHERE event_id = ?
                 ORDER BY part_index;`,
            )
            .all('legacy-95');

        expect(legacyRows).toEqual([
            { part_index: 1, status: 'sent', attempts: 0, claimed_at: null, last_error: null },
            {
                part_index: 2,
                status: 'failed',
                attempts: 1,
                claimed_at: null,
                last_error: 'HTTP 400 Bad Request',
            },
            {
                part_index: 3,
                status: 'failed',
                attempts: 0,
                claimed_at: null,
                last_error: 'Previous part 2/3 failed: HTTP 400 Bad Request',
            },
        ]);
    });

    it('enforces expires_at filtering, atomic claim guard, and cancellation helpers without affecting non-expiring rows', () => {
        const { db, domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, 'exp-1', 10);
        const expiresAt = 1_700_010_000;

        expect(
            repo.enqueueDomainEventIfAbsent(
                'Expiring war reminder',
                destId,
                'war_reminder',
                '10:one_hour_left',
                -1001,
                0,
                1,
                1,
                expiresAt,
            ),
        ).toBe(true);
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Eternal war report',
                destId,
                'war_ended',
                '10',
                -1001,
                0,
                1,
                1,
            ),
        ).toBe(true);
        expect(
            repo.enqueueIfAbsent(
                'Legacy expiring reminder',
                'raid_reminder',
                '20:one_hour_left',
                -1001,
                0,
                1,
                1,
                expiresAt,
            ),
        ).toBe(true);

        // 1 second before expiresAt: all 3 are returned with accurate expiresAt
        const beforeExpiry = repo.getPending(10, expiresAt - 1);
        expect(beforeExpiry).toHaveLength(3);
        const durableReminder = mustExist(
            beforeExpiry.find((n) => n.eventType === 'war_reminder'),
            'durableReminder',
        );
        const eternalReport = mustExist(
            beforeExpiry.find((n) => n.eventType === 'war_ended'),
            'eternalReport',
        );
        const legacyReminder = mustExist(
            beforeExpiry.find((n) => n.eventType === 'raid_reminder'),
            'legacyReminder',
        );
        expect(durableReminder.expiresAt).toBe(expiresAt);
        expect(eternalReport.expiresAt).toBeNull();
        expect(legacyReminder.expiresAt).toBe(expiresAt);

        // At exact expiresAt boundary: getPending hides expired rows, claimForSending refuses expired row
        expect(repo.getPending(10, expiresAt).map((n) => n.id)).toEqual([eternalReport.id]);
        expect(repo.claimForSending(durableReminder.id, expiresAt)).toBe(false);
        expect(repo.isPending(durableReminder.id)).toBe(true);

        // cancelPendingIfExpired cancels only the targeted expired row
        expect(repo.cancelPendingIfExpired(durableReminder.id, expiresAt - 1)).toBe(false);
        expect(repo.cancelPendingIfExpired(eternalReport.id, expiresAt + 10_000)).toBe(false);
        expect(repo.cancelPendingIfExpired(durableReminder.id, expiresAt)).toBe(true);

        // Claim legacyReminder BEFORE expiry, then cancelSendingIfExpired when next retry is >= expiresAt
        expect(repo.claimForSending(legacyReminder.id, expiresAt - 10)).toBe(true);
        expect(repo.cancelSendingIfExpired(legacyReminder.id, expiresAt - 1)).toBe(false);
        expect(repo.cancelSendingIfExpired(legacyReminder.id, expiresAt)).toBe(true);

        // Bulk cancelExpiredPending cancels another expired pending row (including rescheduled ones) without touching eternal report
        expect(
            repo.enqueueIfAbsent(
                'Bulk expired',
                'war_reminder',
                '30:six_hours_left',
                -1002,
                0,
                1,
                1,
                expiresAt,
            ),
        ).toBe(true);
        const bulkId = mustExist(
            repo.getPending(10, expiresAt - 1).find((n) => n.eventId === '30:six_hours_left'),
            'bulkId',
        ).id;
        expect(repo.claimForSending(bulkId, expiresAt - 5)).toBe(true);
        expect(repo.reschedule(bulkId, expiresAt + 60, 'HTTP 429')).toBe(true);

        expect(repo.cancelExpiredPending(expiresAt)).toBe(1);

        const inspect = (id: number) =>
            db.connection
                .prepare<
                    [number],
                    {
                        status: string;
                        claimed_at: number | null;
                        next_attempt_at: number | null;
                        last_error: string | null;
                    }
                >(
                    'SELECT status, claimed_at, next_attempt_at, last_error FROM notifications WHERE id = ?;',
                )
                .get(id);

        expect(inspect(durableReminder.id)).toEqual({
            status: 'cancelled',
            claimed_at: null,
            next_attempt_at: null,
            last_error: NOTIFICATION_EXPIRED_ERROR,
        });
        expect(inspect(legacyReminder.id)).toEqual({
            status: 'cancelled',
            claimed_at: null,
            next_attempt_at: null,
            last_error: NOTIFICATION_EXPIRED_ERROR,
        });
        expect(inspect(bulkId)).toEqual({
            status: 'cancelled',
            claimed_at: null,
            next_attempt_at: null,
            last_error: NOTIFICATION_EXPIRED_ERROR,
        });
        expect(inspect(eternalReport.id)?.status).toBe('pending');
    });

    it('migrates active pending/sending notifications to new chat_id, handles legacy collisions, and requeues after chat migration', () => {
        const { db, domainEventsRepo, repo } = setup();
        const destId = createDestination(domainEventsRepo, 'mig-n1', 10, -500);

        expect(
            repo.enqueueDomainEventIfAbsent(
                'Durable pending',
                destId,
                'war_ended',
                'mig-n1',
                -500,
                0,
            ),
        ).toBe(true);
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Durable sending',
                destId,
                'war_comparison',
                'mig-n1',
                -500,
                0,
            ),
        ).toBe(true);
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Durable sent',
                destId,
                'war_violations',
                'mig-n1',
                -500,
                0,
            ),
        ).toBe(true);

        // Legacy collision: both oldChatId and newChatId have the same legacy event
        expect(repo.enqueueIfAbsent('Legacy old dup', 'war_ended', 'leg-dup', -500, 0)).toBe(true);
        expect(repo.enqueueIfAbsent('Legacy target', 'war_ended', 'leg-dup', -1005000001, 0)).toBe(
            true,
        );

        const queued = repo.getPending(20);
        const pendingRow = mustExist(
            queued.find((n) => n.messageText === 'Durable pending'),
            'pendingRow',
        );
        const sendingRow = mustExist(
            queued.find((n) => n.messageText === 'Durable sending'),
            'sendingRow',
        );
        const sentRow = mustExist(
            queued.find((n) => n.messageText === 'Durable sent'),
            'sentRow',
        );
        const legacyDupRow = mustExist(
            queued.find((n) => n.messageText === 'Legacy old dup'),
            'legacyDupRow',
        );

        expect(repo.claimForSending(sendingRow.id, 1_700_000_000)).toBe(true);
        expect(repo.claimForSending(sentRow.id, 1_700_000_000)).toBe(true);
        expect(repo.markAsSent(sentRow.id)).toBe(true);

        expect(repo.migrateActiveChatId(-500, -500)).toBe(0);
        expect(repo.migrateActiveChatId(-500, -1005000001)).toBe(2);

        // Requeue the sending notification after migration
        expect(
            repo.requeueAfterChatMigration(
                sendingRow.id,
                -1005000001,
                1_700_000_001,
                'Bad Request: group chat was upgraded to a supergroup chat',
            ),
        ).toBe(true);
        // Requeue on a non-sending row returns false
        expect(
            repo.requeueAfterChatMigration(pendingRow.id, -1005000001, 1_700_000_001, 'noop'),
        ).toBe(false);

        const inspect = (id: number) =>
            db.connection
                .prepare<
                    [number],
                    {
                        chat_id: number;
                        status: string;
                        attempts: number;
                        claimed_at: number | null;
                        last_error: string | null;
                    }
                >(
                    'SELECT chat_id, status, attempts, claimed_at, last_error FROM notifications WHERE id = ?;',
                )
                .get(id);

        expect(inspect(pendingRow.id)).toEqual({
            chat_id: -1005000001,
            status: 'pending',
            attempts: 0,
            claimed_at: null,
            last_error: null,
        });
        expect(inspect(sendingRow.id)).toEqual({
            chat_id: -1005000001,
            status: 'pending',
            attempts: 1,
            claimed_at: null,
            last_error: 'Bad Request: group chat was upgraded to a supergroup chat',
        });
        expect(inspect(sentRow.id)?.chat_id).toBe(-500);
        expect(inspect(sentRow.id)?.status).toBe('sent');
        expect(inspect(legacyDupRow.id)).toEqual({
            chat_id: -500,
            status: 'cancelled',
            attempts: 0,
            claimed_at: null,
            last_error: 'chat migrated duplicate',
        });
    });

    it('lists failed notifications with summary statistics and supports id, eventType, chatId, and limit filters', () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, repo } = setup();
        clansRepo.insertMinimalClan('#CLAN1');
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Active Chat');
        subscriptionRepo.saveTelegramChat(-1002, 0, 'Unlinked Chat');
        subscriptionRepo.subscribeToChat(-1001, 0, '#CLAN1', 'all');
        subscriptionRepo.subscribeToChat(-1002, 0, '#CLAN1', 'all');

        const activeSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1001, 0, '#CLAN1'),
            'activeSubId',
        );
        const unlinkedSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1002, 0, '#CLAN1'),
            'unlinkedSubId',
        );

        const activeDest = createDestination(domainEventsRepo, 'f-1', activeSubId, -1001, 0);
        const unlinkedDest = createDestination(domainEventsRepo, 'f-2', unlinkedSubId, -1002, 0);

        const now = 1_700_000_000;
        repo.enqueueDomainEventIfAbsent('War ended', activeDest, 'war_ended', 'f-1', -1001, 0);
        repo.enqueueDomainEventIfAbsent(
            'Expired reminder',
            activeDest,
            'war_reminder',
            'f-1:one_hour_left',
            -1001,
            0,
            1,
            1,
            now,
        );
        repo.enqueueDomainEventIfAbsent(
            'Active reminder',
            activeDest,
            'war_reminder',
            'f-1:six_hours_left',
            -1001,
            0,
            1,
            1,
            now + 600,
        );
        repo.enqueueDomainEventIfAbsent(
            'Unlinked report',
            unlinkedDest,
            'war_ended',
            'f-2',
            -1002,
            0,
        );

        const allIds = db.connection
            .prepare<[], { id: number }>('SELECT id FROM notifications ORDER BY id ASC;')
            .all()
            .map((r) => r.id);
        for (const id of allIds) {
            expect(repo.claimForSending(id, now - 100)).toBe(true);
            expect(repo.markAsFailed(id, `failed-${String(id)}`)).toBe(true);
        }

        // Unlink -1002 after the notification failed
        subscriptionRepo.unsubscribeFromChat(-1002, 0, '#CLAN1');

        const fullReport = repo.getFailedNotifications({ limit: 2 }, now);
        expect(fullReport.summary).toEqual({
            totalFailed: 4,
            eligibleForRequeue: 2,
            skippedInactiveSubscription: 1,
            skippedExpired: 1,
            skippedBlockedByCancelledPart: 0,
            byEventType: [
                { eventType: 'war_ended', count: 2 },
                { eventType: 'war_reminder', count: 2 },
            ],
        });
        expect(fullReport.items).toHaveLength(2);
        expect(fullReport.items[0]).toMatchObject({
            eventType: 'war_ended',
            clanTag: '#CLAN1',
            chatId: -1001,
            subscriptionActive: true,
            isExpired: false,
            canRequeue: true,
            skipReason: null,
        });
        expect(fullReport.items[1]).toMatchObject({
            eventType: 'war_reminder',
            eventId: 'f-1:one_hour_left',
            subscriptionActive: true,
            isExpired: true,
            canRequeue: false,
            skipReason: 'expired',
        });

        const byChat = repo.getFailedNotifications({ chatId: -1002 }, now);
        expect(byChat.summary.totalFailed).toBe(1);
        expect(byChat.summary.skippedInactiveSubscription).toBe(1);
        expect(byChat.items[0]?.skipReason).toBe('inactive_subscription');

        const byEventType = repo.getFailedNotifications({ eventType: 'war_reminder' }, now);
        expect(byEventType.summary.totalFailed).toBe(2);
        expect(byEventType.summary.eligibleForRequeue).toBe(1);
        expect(byEventType.summary.skippedExpired).toBe(1);

        const targetId = mustExist(allIds[2], 'targetId');
        const byId = repo.getFailedNotifications({ id: targetId }, now);
        expect(byId.summary.totalFailed).toBe(1);
        expect(byId.items.map((item) => item.id)).toEqual([targetId]);
    });

    it('safely requeues failed notifications while rejecting inactive/stale subscription generations, expired reminders, and non-failed rows', () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, repo } = setup();
        clansRepo.insertMinimalClan('#CLAN1');
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Relinked Chat');
        subscriptionRepo.saveTelegramChat(-1002, 0, 'Cancelled Chat');
        subscriptionRepo.subscribeToChat(-1001, 0, '#CLAN1', 'all');
        subscriptionRepo.subscribeToChat(-1002, 0, '#CLAN1', 'all');

        const oldGenSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1001, 0, '#CLAN1'),
            'oldGenSubId',
        );
        const cancelledSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1002, 0, '#CLAN1'),
            'cancelledSubId',
        );

        const oldGenDest = createDestination(domainEventsRepo, 'gen-old', oldGenSubId, -1001, 0);
        const cancelledDest = createDestination(
            domainEventsRepo,
            'gen-cancel',
            cancelledSubId,
            -1002,
            0,
        );

        const now = 1_700_000_000;
        repo.enqueueDomainEventIfAbsent('Old gen', oldGenDest, 'war_ended', 'gen-old', -1001, 0);
        repo.enqueueDomainEventIfAbsent(
            'Cancelled sub',
            cancelledDest,
            'war_ended',
            'gen-cancel',
            -1002,
            0,
        );

        // Unlink both, then re-link -1001 so it gets a NEW subscription_id generation
        subscriptionRepo.unsubscribeFromChat(-1001, 0, '#CLAN1');
        subscriptionRepo.unsubscribeFromChat(-1002, 0, '#CLAN1');
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Relinked Chat');
        subscriptionRepo.subscribeToChat(-1001, 0, '#CLAN1', 'all');

        const newGenSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1001, 0, '#CLAN1'),
            'newGenSubId',
        );
        expect(newGenSubId).toBeGreaterThan(oldGenSubId);

        const newGenDest = createDestination(domainEventsRepo, 'gen-new', newGenSubId, -1001, 0);
        repo.enqueueDomainEventIfAbsent(
            'New gen report',
            newGenDest,
            'war_ended',
            'gen-new',
            -1001,
            0,
        );
        repo.enqueueDomainEventIfAbsent(
            'Expired reminder',
            newGenDest,
            'war_reminder',
            'gen-new:one_hour_left',
            -1001,
            0,
            1,
            1,
            now,
        );
        repo.enqueueDomainEventIfAbsent(
            'Valid reminder',
            newGenDest,
            'war_reminder',
            'gen-new:six_hours_left',
            -1001,
            0,
            1,
            1,
            now + 1,
        );
        repo.enqueueDomainEventIfAbsent(
            'Already sent',
            newGenDest,
            'war_comparison',
            'gen-new',
            -1001,
            0,
        );

        // Legacy notifications: one for active chat -1001, one for inactive chat -1002
        repo.enqueueIfAbsent('Legacy active', 'raids_ended', 'leg-1', -1001, 0);
        repo.enqueueIfAbsent('Legacy inactive', 'raids_ended', 'leg-2', -1002, 0);

        const rowsByText = new Map<string, number>();
        for (const row of db.connection
            .prepare<[], { id: number; message_text: string }>(
                'SELECT id, message_text FROM notifications;',
            )
            .all()) {
            rowsByText.set(row.message_text, row.id);
        }

        const idOf = (text: string): number => mustExist(rowsByText.get(text), text);

        // Mark "Already sent" as sent
        expect(repo.claimForSending(idOf('Already sent'), now - 10)).toBe(true);
        expect(repo.markAsSent(idOf('Already sent'))).toBe(true);

        // Mark all others as failed after multiple attempts
        for (const label of [
            'Old gen',
            'Cancelled sub',
            'New gen report',
            'Expired reminder',
            'Valid reminder',
            'Legacy active',
            'Legacy inactive',
        ]) {
            const id = idOf(label);
            expect(repo.claimForSending(id, now - 50)).toBe(true);
            expect(repo.reschedule(id, now - 20, 'HTTP 502')).toBe(true);
            expect(repo.claimForSending(id, now - 15)).toBe(true);
            expect(repo.markAsFailed(id, 'HTTP 500')).toBe(true);
        }

        // Dry-run reports exact plan without modifying DB
        const dryRunResult = repo.requeueFailed({ dryRun: true, nowEpochSeconds: now });
        expect(dryRunResult.dryRun).toBe(true);
        expect(dryRunResult.matchedCount).toBe(7);
        expect(dryRunResult.eligibleCount).toBe(3);
        expect(dryRunResult.requeuedCount).toBe(0);
        expect(dryRunResult.requeuedIds).toEqual([]);
        expect(dryRunResult.eligibleIds).toEqual([
            idOf('New gen report'),
            idOf('Valid reminder'),
            idOf('Legacy active'),
        ]);
        expect(dryRunResult.skippedInactiveSubscription).toBe(3);
        expect(dryRunResult.skippedExpired).toBe(1);
        expect(dryRunResult.skippedBlockedByCancelledPart).toBe(0);

        // Verify DB untouched after dry-run
        const statusOf = (label: string) =>
            db.connection
                .prepare<
                    [number],
                    {
                        status: string;
                        attempts: number;
                        next_attempt_at: number | null;
                        claimed_at: number | null;
                        last_error: string | null;
                        sent_at: number | null;
                    }
                >(
                    'SELECT status, attempts, next_attempt_at, claimed_at, last_error, sent_at FROM notifications WHERE id = ?;',
                )
                .get(idOf(label));

        expect(statusOf('New gen report')?.status).toBe('failed');
        expect(statusOf('New gen report')?.attempts).toBe(2);

        // Real requeue
        const realResult = repo.requeueFailed({ nowEpochSeconds: now });
        expect(realResult.dryRun).toBe(false);
        expect(realResult.requeuedCount).toBe(3);
        expect(realResult.requeuedIds).toEqual([
            idOf('New gen report'),
            idOf('Valid reminder'),
            idOf('Legacy active'),
        ]);
        expect(realResult.skippedInactiveSubscription).toBe(3);
        expect(realResult.skippedExpired).toBe(1);

        // Eligible rows reset cleanly to pending
        for (const label of ['New gen report', 'Valid reminder', 'Legacy active']) {
            expect(statusOf(label)).toEqual({
                status: 'pending',
                attempts: 0,
                next_attempt_at: null,
                claimed_at: null,
                last_error: null,
                sent_at: null,
            });
        }

        // Refused rows stay failed
        for (const label of ['Old gen', 'Cancelled sub', 'Expired reminder', 'Legacy inactive']) {
            expect(statusOf(label)?.status).toBe('failed');
        }
        // Non-failed row untouched
        expect(statusOf('Already sent')?.status).toBe('sent');
        expect(
            repo.requeueFailed({ id: idOf('Already sent'), nowEpochSeconds: now }).matchedCount,
        ).toBe(0);

        // Event deduplication history is preserved after requeue
        expect(
            repo.enqueueDomainEventIfAbsent(
                'Duplicate after requeue',
                newGenDest,
                'war_ended',
                'gen-new',
                -1001,
                0,
            ),
        ).toBe(false);
        expect(repo.enqueueIfAbsent('Legacy dup', 'raids_ended', 'leg-1', -1001, 0)).toBe(false);

        // Zero/negative limit is a safe no-op
        expect(repo.requeueFailed({ limit: 0, nowEpochSeconds: now }).matchedCount).toBe(0);
    });

    it('requeues multi-part failed notifications consistently in part_index order and delivers remaining parts via NotificationWorker without duplicating sent parts', async () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, repo } = setup();
        clansRepo.insertMinimalClan('#CLAN1');
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Multi-part Chat');
        subscriptionRepo.subscribeToChat(-1001, 0, '#CLAN1', 'all');
        const subId = mustExist(subscriptionRepo.getSubscriptionId(-1001, 0, '#CLAN1'), 'subId');

        const destId = createDestination(domainEventsRepo, 'mp-1', subId, -1001, 0);
        repo.enqueueDomainEventIfAbsent('Part 1', destId, 'war_ended', 'mp-1', -1001, 0, 1, 3);
        repo.enqueueDomainEventIfAbsent('Part 2', destId, 'war_ended', 'mp-1', -1001, 0, 2, 3);
        repo.enqueueDomainEventIfAbsent('Part 3', destId, 'war_ended', 'mp-1', -1001, 0, 3, 3);

        const now = 1_700_000_000;
        const part1 = mustExist(repo.getPending(10, now)[0], 'part1');
        expect(part1.partIndex).toBe(1);
        expect(repo.claimForSending(part1.id, now)).toBe(true);
        expect(repo.markAsSent(part1.id)).toBe(true);

        const part2 = mustExist(repo.getPending(10, now)[0], 'part2');
        expect(part2.partIndex).toBe(2);
        expect(repo.claimForSending(part2.id, now + 1)).toBe(true);
        // markAsFailed cascades part 3 from pending to failed
        expect(repo.markAsFailed(part2.id, 'HTTP 503 Service Unavailable')).toBe(true);

        const partRows = db.connection
            .prepare<
                [],
                { id: number; part_index: number; status: string; last_error: string | null }
            >(
                'SELECT id, part_index, status, last_error FROM notifications ORDER BY part_index ASC;',
            )
            .all();
        expect(partRows.map((r) => [r.part_index, r.status])).toEqual([
            [1, 'sent'],
            [2, 'failed'],
            [3, 'failed'],
        ]);
        const part3Id = mustExist(partRows[2], 'part3Row').id;

        // Targeting part 3 alone must automatically pull in failed earlier part 2 in part_index order
        const dryRunFromPart3 = repo.requeueFailed({
            id: part3Id,
            dryRun: true,
            nowEpochSeconds: now + 10,
        });
        expect(dryRunFromPart3.eligibleIds).toEqual([part2.id, part3Id]);
        expect(dryRunFromPart3.expandedSiblingCount).toBe(1);

        // Targeting part 2 with limit: 1 must also pull in failed trailing part 3 consistently
        const requeueResult = repo.requeueFailed({
            id: part2.id,
            limit: 1,
            nowEpochSeconds: now + 10,
        });
        expect(requeueResult.requeuedIds).toEqual([part2.id, part3Id]);
        expect(requeueResult.expandedSiblingCount).toBe(1);

        // Deliver through NotificationWorker after the outage is resolved
        const sentTexts: string[] = [];
        const gateway: TelegramGateway = {
            sendMessage: (_chatId, text) => {
                sentTexts.push(text);
                return Promise.resolve();
            },
        };
        const worker = new NotificationWorker({
            notificationRepo: repo,
            telegramGateway: gateway,
            clock: new FakeClock((now + 20) * 1000),
        });
        await worker.processPending();

        // Part 1 was never resent; parts 2 and 3 were delivered strictly in order
        expect(sentTexts).toEqual(['Part 2', 'Part 3']);
        const finalStatuses = db.connection
            .prepare<[], { part_index: number; status: string }>(
                'SELECT part_index, status FROM notifications ORDER BY part_index ASC;',
            )
            .all();
        expect(finalStatuses).toEqual([
            { part_index: 1, status: 'sent' },
            { part_index: 2, status: 'sent' },
            { part_index: 3, status: 'sent' },
        ]);
    });

    it('refuses to requeue a failed multi-part notification when an earlier part is cancelled', () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, repo } = setup();
        clansRepo.insertMinimalClan('#CLAN1');
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Blocked Chat');
        subscriptionRepo.subscribeToChat(-1001, 0, '#CLAN1', 'all');
        const subId = mustExist(subscriptionRepo.getSubscriptionId(-1001, 0, '#CLAN1'), 'subId');

        const destId = createDestination(domainEventsRepo, 'mp-cancel', subId, -1001, 0);
        repo.enqueueDomainEventIfAbsent('Part 1', destId, 'war_ended', 'mp-cancel', -1001, 0, 1, 2);
        repo.enqueueDomainEventIfAbsent('Part 2', destId, 'war_ended', 'mp-cancel', -1001, 0, 2, 2);

        const rows = db.connection
            .prepare<[], { id: number; part_index: number }>(
                'SELECT id, part_index FROM notifications ORDER BY part_index ASC;',
            )
            .all();
        const p1Id = mustExist(rows[0], 'p1').id;
        const p2Id = mustExist(rows[1], 'p2').id;

        db.connection
            .prepare("UPDATE notifications SET status = 'cancelled' WHERE id = ?;")
            .run(p1Id);
        db.connection
            .prepare("UPDATE notifications SET status = 'failed', last_error = 'err' WHERE id = ?;")
            .run(p2Id);

        const report = repo.getFailedNotifications({}, 1_700_000_000);
        expect(report.summary.totalFailed).toBe(1);
        expect(report.summary.skippedBlockedByCancelledPart).toBe(1);
        expect(report.items[0]?.skipReason).toBe('blocked_by_cancelled_part');

        const requeue = repo.requeueFailed({ nowEpochSeconds: 1_700_000_000 });
        expect(requeue.requeuedCount).toBe(0);
        expect(requeue.skippedBlockedByCancelledPart).toBe(1);
        expect(requeue.skippedIds).toEqual([p2Id]);
    });

    it('selects pending notifications fairly round-robin across (chat_id, message_thread_id) destinations while preserving intra-destination FIFO and part_index order', () => {
        const { db, repo } = setup();
        const baseTs = 1_700_000_000;

        // Backlog for chat -1001 thread 0 (including a 2-part message first, then 3 single-part messages)
        repo.enqueueIfAbsent('A-mp-1', 'war_ended', 'a-mp', -1001, 0, 1, 2);
        repo.enqueueIfAbsent('A-mp-2', 'war_ended', 'a-mp', -1001, 0, 2, 2);
        repo.enqueueIfAbsent('A-2', 'PlayerJoinedClanEvent', 'a-2', -1001, 0);
        repo.enqueueIfAbsent('A-3', 'PlayerJoinedClanEvent', 'a-3', -1001, 0);
        repo.enqueueIfAbsent('A-4', 'PlayerJoinedClanEvent', 'a-4', -1001, 0);

        // Two messages for another chat (-2002, thread 0)
        repo.enqueueIfAbsent('B-1', 'PlayerJoinedClanEvent', 'b-1', -2002, 0);
        repo.enqueueIfAbsent('B-2', 'PlayerJoinedClanEvent', 'b-2', -2002, 0);

        // Two messages for a separate forum topic of chat -1001 (thread 7)
        repo.enqueueIfAbsent('T-1', 'PlayerJoinedClanEvent', 't-1', -1001, 7);
        repo.enqueueIfAbsent('T-2', 'PlayerJoinedClanEvent', 't-2', -1001, 7);

        // Make timestamps explicit and deterministic so chat -1001 thread 0 is strictly oldest
        db.connection
            .prepare('UPDATE notifications SET created_at = ?, next_attempt_at = ?;')
            .run(baseTs, baseTs);

        // With limit=3, each of the 3 destinations gets exactly 1 slot in round 1
        const round1 = repo.getPending(3, baseTs);
        expect(round1.map((n) => n.messageText)).toEqual(['A-mp-1', 'B-1', 'T-1']);

        // With limit=6, round 1 completes across all 3 destinations before round 2 begins;
        // A-mp-2 remains blocked until A-mp-1 is sent.
        const twoRounds = repo.getPending(6, baseTs);
        expect(twoRounds.map((n) => n.messageText)).toEqual([
            'A-mp-1',
            'B-1',
            'T-1',
            'A-2',
            'B-2',
            'T-2',
        ]);

        // Once A-mp-1 is marked sent, A-mp-2 unlocks as rank 1 for (-1001, 0) ahead of A-2
        const aMp1 = mustExist(round1[0], 'A-mp-1');
        expect(repo.claimForSending(aMp1.id, baseTs)).toBe(true);
        expect(repo.markAsSent(aMp1.id)).toBe(true);

        const afterPart1 = repo.getPending(4, baseTs);
        expect(afterPart1.map((n) => n.messageText)).toEqual(['A-mp-2', 'B-1', 'T-1', 'A-2']);
    });

    it('guards SyncRecoveryEvent in getPending and atomically cancels undelivered SyncFailureEvent/SyncRecoveryEvent pairs across pending, sending, failed, and unmaterialized states', () => {
        const { db, domainEventsRepo, repo } = setup();
        const now = 1_700_000_000;

        // 1) Paired SyncFailureEvent in 'pending' (delayed retry backoff): SyncRecoveryEvent must not leak from getPending
        repo.enqueueIfAbsent('Fail 10', 'SyncFailureEvent', '10', -1001, 0);
        const fail10 = mustExist(repo.getPending(10, now)[0], 'fail10');
        expect(repo.claimForSending(fail10.id, now)).toBe(true);
        expect(repo.reschedule(fail10.id, now + 60, 'HTTP 503')).toBe(true);

        repo.enqueueIfAbsent('Rec 10', 'SyncRecoveryEvent', '10', -1001, 0);
        // Recovery MUST NOT be selected while failure is pending retry
        expect(repo.getPending(10, now)).toEqual([]);

        // Batch cancellation cancels BOTH failure and recovery
        const batchResult1 = repo.cancelSupersededSyncOutagePairs();
        expect(batchResult1).toEqual({
            cancelledFailures: 1,
            cancelledFailureDestinations: 0,
            cancelledRecoveries: 1,
        });
        expect(repo.getPending(10, now + 120)).toEqual([]);

        const outage10Rows = db.connection
            .prepare<[string], { event_type: string; status: string; last_error: string | null }>(
                'SELECT event_type, status, last_error FROM notifications WHERE event_id = ? ORDER BY id;',
            )
            .all('10');
        expect(outage10Rows).toEqual([
            {
                event_type: 'SyncFailureEvent',
                status: 'cancelled',
                last_error: SYNC_OUTAGE_RECOVERED_ERROR,
            },
            {
                event_type: 'SyncRecoveryEvent',
                status: 'cancelled',
                last_error: SYNC_OUTAGE_RECOVERED_ERROR,
            },
        ]);

        // 2) Paired SyncFailureEvent in 'sending': reconcile cancels failure (clearing claimed_at) and suppresses recovery
        repo.enqueueIfAbsent('Fail 11', 'SyncFailureEvent', '11', -1001, 0);
        const fail11 = mustExist(repo.getPending(10, now)[0], 'fail11');
        expect(repo.claimForSending(fail11.id, now)).toBe(true);

        const rec11 = repo.reconcileSyncRecoveryForDestination({
            outageId: '11',
            chatId: -1001,
            messageThreadId: 0,
        });
        expect(rec11).toEqual({
            suppressedRecovery: true,
            cancelledFailureNotifications: 1,
            cancelledFailureDestinations: 0,
        });

        const fail11Row = db.connection
            .prepare<
                [number],
                { status: string; claimed_at: number | null; last_error: string | null }
            >('SELECT status, claimed_at, last_error FROM notifications WHERE id = ?;')
            .get(fail11.id);
        expect(fail11Row).toEqual({
            status: 'cancelled',
            claimed_at: null,
            last_error: SYNC_OUTAGE_RECOVERED_ERROR,
        });

        // 3) Paired SyncFailureEvent in 'failed': reconcile cancels failure and suppresses recovery
        repo.enqueueIfAbsent('Fail 12', 'SyncFailureEvent', '12', -1001, 0);
        const fail12 = mustExist(repo.getPending(10, now)[0], 'fail12');
        expect(repo.claimForSending(fail12.id, now)).toBe(true);
        expect(repo.markAsFailed(fail12.id, 'HTTP 500 exhausted')).toBe(true);

        const rec12 = repo.reconcileSyncRecoveryForDestination({
            outageId: '12',
            chatId: -1001,
            messageThreadId: 0,
        });
        expect(rec12).toEqual({
            suppressedRecovery: true,
            cancelledFailureNotifications: 1,
            cancelledFailureDestinations: 0,
        });

        // 4) Paired SyncFailureEvent still pending in domain_event_destinations (not yet materialized)
        domainEventsRepo.appendEvent(
            {
                eventType: 'SyncFailureEvent',
                eventId: '13',
                payload: '{}',
                payloadVersion: 1,
                clanTag: '#CLAN1',
            },
            [{ chatId: -1001, messageThreadId: 0, category: 'system', subscriptionId: 77 }],
        );
        const rec13 = repo.reconcileSyncRecoveryForDestination({
            outageId: '13',
            chatId: -1001,
            messageThreadId: 0,
            subscriptionId: 77,
        });
        expect(rec13).toEqual({
            suppressedRecovery: true,
            cancelledFailureNotifications: 0,
            cancelledFailureDestinations: 1,
        });
        expect(domainEventsRepo.getPendingDestinations(10, now)).toEqual([]);

        // 5) Paired SyncFailureEvent already 'sent': recovery is NOT suppressed and is returned by getPending
        repo.enqueueIfAbsent('Fail 14', 'SyncFailureEvent', '14', -1001, 0);
        const fail14 = mustExist(repo.getPending(10, now)[0], 'fail14');
        expect(repo.claimForSending(fail14.id, now)).toBe(true);
        expect(repo.markAsSent(fail14.id)).toBe(true);

        const rec14 = repo.reconcileSyncRecoveryForDestination({
            outageId: '14',
            chatId: -1001,
            messageThreadId: 0,
        });
        expect(rec14).toEqual({
            suppressedRecovery: false,
            cancelledFailureNotifications: 0,
            cancelledFailureDestinations: 0,
        });
        repo.enqueueIfAbsent('Rec 14', 'SyncRecoveryEvent', '14', -1001, 0);
        expect(repo.getPending(10, now).map((n) => n.messageText)).toEqual(['Rec 14']);

        // 6) Different destination or standalone SyncRecoveryEvent (e.g. upgraded C++ DB without SyncFailureEvent row)
        repo.enqueueIfAbsent('Rec 15 standalone', 'SyncRecoveryEvent', '15', -2002, 5);
        expect(repo.getPending(10, now).map((n) => n.messageText)).toEqual([
            'Rec 14',
            'Rec 15 standalone',
        ]);
    });

    it('computes destination delivery health isolating forum topics, active subscriptions, expired and fresh pending notifications', () => {
        const { db, clansRepo, subscriptionRepo, domainEventsRepo, repo } = setup();
        const now = 1_750_000_000;
        const chatId = -7400;
        const topicA = 101;
        const topicB = 202;

        clansRepo.insertMinimalClan('#CLAN1');
        clansRepo.insertMinimalClan('#CLAN2');
        subscriptionRepo.saveTelegramChat(chatId, topicA, 'Forum Topic A');
        subscriptionRepo.saveTelegramChat(chatId, topicB, 'Forum Topic B');
        subscriptionRepo.subscribeToChat(chatId, topicA, '#CLAN1', 'management');
        subscriptionRepo.subscribeToChat(chatId, topicA, '#CLAN2', 'management');
        subscriptionRepo.subscribeToChat(chatId, topicB, '#CLAN1', 'management');

        const activeSubA = mustExist(
            subscriptionRepo.getSubscriptionId(chatId, topicA, '#CLAN1'),
            'activeSubA',
        );
        const unlinkedSubA = mustExist(
            subscriptionRepo.getSubscriptionId(chatId, topicA, '#CLAN2'),
            'unlinkedSubA',
        );
        const activeSubB = mustExist(
            subscriptionRepo.getSubscriptionId(chatId, topicB, '#CLAN1'),
            'activeSubB',
        );

        // Initially healthy in both topics
        expect(repo.getDestinationDeliveryHealth(chatId, topicA, now)).toEqual({
            failedCount: 0,
            delayedPendingCount: 0,
        });
        expect(repo.getDestinationDeliveryHealth(chatId, topicB, now)).toEqual({
            failedCount: 0,
            delayedPendingCount: 0,
        });

        // 1) Fresh pending notification (created 10s ago, attempts = 0, next_attempt_at <= now) -> NOT delayed
        const freshDest = createDestination(
            domainEventsRepo,
            'evt-fresh',
            activeSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventIfAbsent(
            'Fresh',
            freshDest,
            'war_ended',
            'evt-fresh',
            chatId,
            topicA,
        );
        db.connection
            .prepare(
                `UPDATE notifications SET created_at = ?, next_attempt_at = ? WHERE event_id = 'evt-fresh';`,
            )
            .run(now - 10, now - 10);

        // 2) Sent and cancelled notifications -> ignored
        const sentDest = createDestination(
            domainEventsRepo,
            'evt-sent',
            activeSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventIfAbsent('Sent', sentDest, 'war_ended', 'evt-sent', chatId, topicA);
        db.connection
            .prepare(
                `UPDATE notifications SET status = 'sent', sent_at = ? WHERE event_id = 'evt-sent';`,
            )
            .run(now - 5);
        const cancelledDest = createDestination(
            domainEventsRepo,
            'evt-cancelled',
            activeSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventCancelledIfAbsent(
            'Cancelled',
            cancelledDest,
            'war_ended',
            'evt-cancelled',
            chatId,
            topicA,
            'expired',
        );

        // 3) Expired pending notification (created long ago, but expires_at <= now) -> ignored
        const expiredDest = createDestination(
            domainEventsRepo,
            'evt-expired',
            activeSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventIfAbsent(
            'Expired reminder',
            expiredDest,
            'war_reminder',
            'evt-expired',
            chatId,
            topicA,
            1,
            1,
            now - 1,
        );
        db.connection
            .prepare(
                `UPDATE notifications SET created_at = ?, next_attempt_at = ? WHERE event_id = 'evt-expired';`,
            )
            .run(now - 600, now - 600);

        expect(repo.getDestinationDeliveryHealth(chatId, topicA, now)).toEqual({
            failedCount: 0,
            delayedPendingCount: 0,
        });

        // 4) Failed notification on active subscription in topicA -> counted in failedCount
        const failedDest = createDestination(
            domainEventsRepo,
            'evt-failed',
            activeSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventIfAbsent(
            'Failed',
            failedDest,
            'war_ended',
            'evt-failed',
            chatId,
            topicA,
        );
        db.connection
            .prepare(
                `UPDATE notifications SET status = 'failed', attempts = 4, last_error = '400 bad request' WHERE event_id = 'evt-failed';`,
            )
            .run();

        // 5) Delayed pending via retry backoff (attempts > 0) -> counted in delayedPendingCount
        const retryDest = createDestination(
            domainEventsRepo,
            'evt-retry',
            activeSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventIfAbsent(
            'Retried',
            retryDest,
            'war_ended',
            'evt-retry',
            chatId,
            topicA,
        );
        db.connection
            .prepare(
                `UPDATE notifications SET created_at = ?, next_attempt_at = ?, attempts = 1 WHERE event_id = 'evt-retry';`,
            )
            .run(now - 5, now + 30);

        // 6) Delayed pending via age >= 5 min (created_at <= now - 300, attempts = 0) -> counted in delayedPendingCount
        const oldPendingDest = createDestination(
            domainEventsRepo,
            'evt-old-pending',
            activeSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventIfAbsent(
            'Old pending',
            oldPendingDest,
            'war_ended',
            'evt-old-pending',
            chatId,
            topicA,
        );
        db.connection
            .prepare(
                `UPDATE notifications SET created_at = ?, next_attempt_at = ? WHERE event_id = 'evt-old-pending';`,
            )
            .run(now - 300, now - 300);

        // 7) Failed notification for an unlinked subscription generation in topicA -> ignored
        const unlinkedFailedDest = createDestination(
            domainEventsRepo,
            'evt-unlinked-failed',
            unlinkedSubA,
            chatId,
            topicA,
        );
        repo.enqueueDomainEventIfAbsent(
            'Unlinked failed',
            unlinkedFailedDest,
            'war_ended',
            'evt-unlinked-failed',
            chatId,
            topicA,
        );
        db.connection
            .prepare(
                `UPDATE notifications SET status = 'failed', attempts = 4 WHERE event_id = 'evt-unlinked-failed';`,
            )
            .run();
        subscriptionRepo.unsubscribeFromChat(chatId, topicA, '#CLAN2');

        // 8) Failed notification in topicB -> isolated from topicA, counted only in topicB
        const topicBFailedDest = createDestination(
            domainEventsRepo,
            'evt-topic-b-failed',
            activeSubB,
            chatId,
            topicB,
        );
        repo.enqueueDomainEventIfAbsent(
            'Topic B failed',
            topicBFailedDest,
            'war_ended',
            'evt-topic-b-failed',
            chatId,
            topicB,
        );
        db.connection
            .prepare(
                `UPDATE notifications SET status = 'failed', attempts = 2 WHERE event_id = 'evt-topic-b-failed';`,
            )
            .run();

        expect(repo.getDestinationDeliveryHealth(chatId, topicA, now)).toEqual({
            failedCount: 1,
            delayedPendingCount: 2,
        });
        expect(repo.getDestinationDeliveryHealth(chatId, topicB, now)).toEqual({
            failedCount: 1,
            delayedPendingCount: 0,
        });
    });
});
