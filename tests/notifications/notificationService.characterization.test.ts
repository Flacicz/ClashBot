import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatabaseError } from '../../src/common/errors.js';
import {
    ClansRepo,
    ClanwarRepo,
    ClanwarsLeagueRepo,
    Database,
    DomainEventsRepo,
    MigratorManager,
    NotificationRepo,
    RaidRepo,
    SYNC_OUTAGE_RECOVERED_ERROR,
    SubscriptionRepo,
    TransactionManager,
    type PendingDomainEventDestination,
} from '../../src/database/index.js';
import {
    APPLICATION_EVENT_TYPES,
    RAID_REMINDER_KINDS,
    WAR_REMINDER_KINDS,
    WAR_REMINDER_WAR_KINDS,
    type ClanwarsLeagueRoundEndedEvent,
    type PlayerJoinedClanEvent,
    type RaidReminderEvent,
    type RaidsEndedEvent,
    type SyncFailureEvent,
    type SyncRecoveryEvent,
    type WarEndedEvent,
    type WarReminderEvent,
} from '../../src/events/index.js';
import { createLogger } from '../../src/logging/index.js';
import {
    DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED,
    DEFAULT_TIMEZONE_OFFSET_HOURS,
    NOTIFICATION_CATEGORIES,
    type NotificationCategory,
} from '../../src/models/subscription.js';
import * as notificationsModule from '../../src/notifications/index.js';
import {
    DEFAULT_NOTIFICATION_PART_COUNT,
    DEFAULT_NOTIFICATION_PART_INDEX,
    NOTIFICATION_EVENT_TYPES,
    NotificationService,
    countTelegramHtmlVisibleLength,
    type EventFormatter,
    type NotificationServiceDependencies,
    type TimezoneAwareEventFormatter,
} from '../../src/notifications/index.js';
import type {
    ClanwarComparisonFormatOptions,
    ClanwarRosterFormatOptions,
    ClanwarViolationsFormatOptions,
    CwlRoundViolationsFormatOptions,
} from '../../src/reports/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');
const CLAN_TAG = '#2PPLQ';
const CHAT_ID = -1001;
const THREAD_ID = 7;

interface NotificationRow {
    readonly id: number;
    readonly domain_event_destination_id: number | null;
    readonly event_type: string;
    readonly event_id: string;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly message_text: string;
    readonly part_index: number;
    readonly part_count: number;
    readonly status: string;
    readonly last_error: string | null;
    readonly expires_at: number | null;
}

interface DbFixture {
    readonly db: Database;
    readonly tx: TransactionManager;
    readonly clansRepo: ClansRepo;
    readonly clanwarRepo: ClanwarRepo;
    readonly clanwarsLeagueRepo: ClanwarsLeagueRepo;
    readonly raidRepo: RaidRepo;
    readonly subscriptionRepo: SubscriptionRepo;
    readonly domainEventsRepo: DomainEventsRepo;
    readonly notificationRepo: NotificationRepo;
}

const openDatabases: Database[] = [];

afterEach(() => {
    while (openDatabases.length > 0) {
        const db = openDatabases.pop();
        db?.close();
    }
    vi.restoreAllMocks();
});

function createDbFixture(): DbFixture {
    const db = new Database(':memory:');
    openDatabases.push(db);
    const tx = new TransactionManager(db);
    const migrator = new MigratorManager(db, tx);
    migrator.migrate(REAL_MIGRATIONS_PATH);

    return {
        db,
        tx,
        clansRepo: new ClansRepo(db),
        clanwarRepo: new ClanwarRepo(db),
        clanwarsLeagueRepo: new ClanwarsLeagueRepo(db),
        raidRepo: new RaidRepo(db),
        subscriptionRepo: new SubscriptionRepo(db),
        domainEventsRepo: new DomainEventsRepo(db),
        notificationRepo: new NotificationRepo(db),
    };
}

function createStubFormatters(): {
    readonly deps: Pick<
        NotificationServiceDependencies,
        | 'playerJoinedFormatter'
        | 'playerLeftFormatter'
        | 'playerRoleChangedFormatter'
        | 'raidsEndedFormatter'
        | 'raidsComparisonFormatter'
        | 'raidsViolationsFormatter'
        | 'clanwarEndedFormatter'
        | 'clanwarViolationsFormatter'
        | 'clanwarComparisonFormatter'
        | 'clanwarRosterFormatter'
        | 'clanwarsLeagueRoundEndedFormatter'
        | 'clanwarsLeagueRoundViolationsFormatter'
    >;
    readonly spies: {
        readonly playerJoined: ReturnType<
            typeof vi.fn<EventFormatter<PlayerJoinedClanEvent>['format']>
        >;
        readonly raidsComparison: ReturnType<
            typeof vi.fn<TimezoneAwareEventFormatter<RaidsEndedEvent>['format']>
        >;
        readonly clanwarEnded: ReturnType<typeof vi.fn<EventFormatter<WarEndedEvent>['format']>>;
        readonly clanwarViolations: ReturnType<
            typeof vi.fn<EventFormatter<WarEndedEvent, ClanwarViolationsFormatOptions>['format']>
        >;
        readonly clanwarComparison: ReturnType<
            typeof vi.fn<EventFormatter<WarEndedEvent, ClanwarComparisonFormatOptions>['format']>
        >;
        readonly clanwarRoster: ReturnType<
            typeof vi.fn<EventFormatter<WarEndedEvent, ClanwarRosterFormatOptions>['format']>
        >;
        readonly cwlRoundEnded: ReturnType<
            typeof vi.fn<EventFormatter<ClanwarsLeagueRoundEndedEvent>['format']>
        >;
        readonly cwlRoundViolations: ReturnType<
            typeof vi.fn<
                EventFormatter<
                    ClanwarsLeagueRoundEndedEvent,
                    CwlRoundViolationsFormatOptions
                >['format']
            >
        >;
    };
} {
    const playerJoined = vi
        .fn<EventFormatter<PlayerJoinedClanEvent>['format']>()
        .mockReturnValue('Player joined');
    const raidsComparison = vi
        .fn<TimezoneAwareEventFormatter<RaidsEndedEvent>['format']>()
        .mockReturnValue('Raids comparison');
    const clanwarEnded = vi
        .fn<EventFormatter<WarEndedEvent>['format']>()
        .mockReturnValue('War ended');
    const clanwarViolations = vi
        .fn<EventFormatter<WarEndedEvent, ClanwarViolationsFormatOptions>['format']>()
        .mockReturnValue('War violations');
    const clanwarComparison = vi
        .fn<EventFormatter<WarEndedEvent, ClanwarComparisonFormatOptions>['format']>()
        .mockReturnValue('War comparison');
    const clanwarRoster = vi
        .fn<EventFormatter<WarEndedEvent, ClanwarRosterFormatOptions>['format']>()
        .mockReturnValue('War roster');
    const cwlRoundEnded = vi
        .fn<EventFormatter<ClanwarsLeagueRoundEndedEvent>['format']>()
        .mockReturnValue('CWL round ended');
    const cwlRoundViolations = vi
        .fn<
            EventFormatter<ClanwarsLeagueRoundEndedEvent, CwlRoundViolationsFormatOptions>['format']
        >()
        .mockReturnValue('CWL violations');

    return {
        deps: {
            playerJoinedFormatter: { format: playerJoined },
            playerLeftFormatter: { format: vi.fn().mockReturnValue('Player left') },
            playerRoleChangedFormatter: { format: vi.fn().mockReturnValue('Role changed') },
            raidsEndedFormatter: { format: vi.fn().mockReturnValue('Raids ended') },
            raidsComparisonFormatter: { format: raidsComparison },
            raidsViolationsFormatter: { format: vi.fn().mockReturnValue('Raids violations') },
            clanwarEndedFormatter: { format: clanwarEnded },
            clanwarViolationsFormatter: { format: clanwarViolations },
            clanwarComparisonFormatter: { format: clanwarComparison },
            clanwarRosterFormatter: { format: clanwarRoster },
            clanwarsLeagueRoundEndedFormatter: { format: cwlRoundEnded },
            clanwarsLeagueRoundViolationsFormatter: { format: cwlRoundViolations },
        },
        spies: {
            playerJoined,
            raidsComparison,
            clanwarEnded,
            clanwarViolations,
            clanwarComparison,
            clanwarRoster,
            cwlRoundEnded,
            cwlRoundViolations,
        },
    };
}

function makeDestination(
    overrides: Partial<PendingDomainEventDestination> & {
        readonly category: NotificationCategory;
        readonly eventType: string;
        readonly eventId: string;
    },
): PendingDomainEventDestination {
    return {
        destinationId: overrides.destinationId ?? 1,
        domainEventId: overrides.domainEventId ?? 1,
        eventType: overrides.eventType,
        eventId: overrides.eventId,
        payload: overrides.payload ?? '{}',
        payloadVersion: overrides.payloadVersion ?? 1,
        clanTag: overrides.clanTag ?? CLAN_TAG,
        chatId: overrides.chatId ?? CHAT_ID,
        messageThreadId: overrides.messageThreadId ?? THREAD_ID,
        category: overrides.category,
        subscriptionId: overrides.subscriptionId ?? 10,
        attempts: overrides.attempts ?? 0,
    };
}

function getNotificationRows(db: Database): NotificationRow[] {
    return db.connection
        .prepare<[], NotificationRow>(
            `SELECT id,
                    domain_event_destination_id,
                    event_type,
                    event_id,
                    chat_id,
                    message_thread_id,
                    message_text,
                    part_index,
                    part_count,
                    status,
                    last_error,
                    expires_at
             FROM notifications
             ORDER BY id;`,
        )
        .all();
}

function seedSubscription(
    fixture: DbFixture,
    options?: {
        readonly mirrorRuleEnabled?: boolean;
        readonly timezoneOffsetHours?: number;
    },
): number {
    fixture.clansRepo.saveClan({
        tag: CLAN_TAG,
        name: 'Alpha Clan',
        description: '',
        locationId: 32000001,
        locationName: 'International',
        chatLanguageId: 75000000,
        chatLanguage: 'English',
        isFamilyFriendly: false,
    });
    fixture.subscriptionRepo.saveTelegramChat(CHAT_ID, THREAD_ID, 'Alpha Chat');
    fixture.subscriptionRepo.subscribeToChat(CHAT_ID, THREAD_ID, CLAN_TAG, 'all');
    if (options?.mirrorRuleEnabled !== undefined) {
        fixture.subscriptionRepo.updateSubscriptionMirrorRule(
            CHAT_ID,
            THREAD_ID,
            CLAN_TAG,
            options.mirrorRuleEnabled,
        );
    }
    if (options?.timezoneOffsetHours !== undefined) {
        fixture.subscriptionRepo.updateSubscriptionTimezone(
            CHAT_ID,
            THREAD_ID,
            CLAN_TAG,
            options.timezoneOffsetHours,
        );
    }
    const subId = fixture.subscriptionRepo.getSubscriptionId(CHAT_ID, THREAD_ID, CLAN_TAG);
    if (subId === null) {
        throw new Error('Expected seeded subscription id');
    }
    return subId;
}

function makeWarEndedEvent(): WarEndedEvent {
    return {
        type: APPLICATION_EVENT_TYPES.warEnded,
        clanTag: CLAN_TAG,
        warReference: { clanTag: CLAN_TAG, warId: 101, homeClanId: 1, opponentClanId: 2 },
    };
}

function makeCwlRoundEndedEvent(): ClanwarsLeagueRoundEndedEvent {
    return {
        type: APPLICATION_EVENT_TYPES.cwlRoundEnded,
        clanTag: CLAN_TAG,
        cwlSeasonId: 5,
        warReference: { clanTag: CLAN_TAG, warId: 202, homeClanId: 3, opponentClanId: 4 },
    };
}

function makeRaidsEndedEvent(): RaidsEndedEvent {
    return {
        type: APPLICATION_EVENT_TYPES.raidsEnded,
        clanTag: CLAN_TAG,
        raidReference: { raidId: 303 },
    };
}

function makePlayerJoinedEvent(): PlayerJoinedClanEvent {
    return {
        type: APPLICATION_EVENT_TYPES.playerJoinedClan,
        clanTag: CLAN_TAG,
        playerTag: '#P1',
        playerName: 'Alice',
        membershipId: 77,
    };
}

describe('NotificationService characterization', () => {
    describe('requireDep validation and maxMessageLength RangeError', () => {
        it('throws missing required dependency errors for omitted default formatter repos in order', () => {
            const fixture = createDbFixture();

            expect(
                () =>
                    new NotificationService({
                        notificationRepo: fixture.notificationRepo,
                    }),
            ).toThrow('NotificationService missing required dependency: clansRepo');

            expect(
                () =>
                    new NotificationService({
                        notificationRepo: fixture.notificationRepo,
                        clansRepo: fixture.clansRepo,
                    }),
            ).toThrow('NotificationService missing required dependency: raidRepo');

            expect(
                () =>
                    new NotificationService({
                        notificationRepo: fixture.notificationRepo,
                        clansRepo: fixture.clansRepo,
                        raidRepo: fixture.raidRepo,
                    }),
            ).toThrow('NotificationService missing required dependency: clanwarRepo');

            expect(
                () =>
                    new NotificationService({
                        notificationRepo: fixture.notificationRepo,
                        clansRepo: fixture.clansRepo,
                        raidRepo: fixture.raidRepo,
                        clanwarRepo: fixture.clanwarRepo,
                    }),
            ).toThrow('NotificationService missing required dependency: clanwarsLeagueRepo');
        });

        it('constructs without domain repos when all custom formatters are supplied, and checks handle() deps via requireDep', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();

            const serviceWithoutSubRepo = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                ...stubs.deps,
            });
            expect(() => {
                serviceWithoutSubRepo.handle(makePlayerJoinedEvent());
            }).toThrow('NotificationService missing required dependency: subscriptionRepo');

            const serviceWithoutTx = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                ...stubs.deps,
            });
            expect(() => {
                serviceWithoutTx.handle(makePlayerJoinedEvent());
            }).toThrow('NotificationService missing required dependency: transactionManager');
        });

        it.each([0, -1, -50, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
            'throws RangeError when maxMessageLength is %s',
            (invalidLength) => {
                const fixture = createDbFixture();
                const stubs = createStubFormatters();

                expect(
                    () =>
                        new NotificationService({
                            notificationRepo: fixture.notificationRepo,
                            ...stubs.deps,
                            maxMessageLength: invalidLength,
                        }),
                ).toThrow(RangeError);
                expect(
                    () =>
                        new NotificationService({
                            notificationRepo: fixture.notificationRepo,
                            ...stubs.deps,
                            maxMessageLength: invalidLength,
                        }),
                ).toThrow(
                    `NotificationService maxMessageLength must be a positive integer, got ${String(invalidLength)}`,
                );
            },
        );
    });

    describe('mirrorRuleEnabled and timezoneOffsetHours resolution fallbacks', () => {
        it('falls back to defaults when subscriptionRepo is omitted', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            const enqueueMock = vi
                .spyOn(fixture.notificationRepo, 'enqueueDomainEventIfAbsent')
                .mockReturnValue(true);

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                ...stubs.deps,
            });

            const warEvent = makeWarEndedEvent();
            service.materialize(
                warEvent,
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.summaries,
                    eventType: APPLICATION_EVENT_TYPES.warEnded,
                    eventId: '101',
                }),
            );
            service.materialize(
                warEvent,
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.discipline,
                    eventType: APPLICATION_EVENT_TYPES.warEnded,
                    eventId: '101',
                }),
            );
            service.materialize(
                makeCwlRoundEndedEvent(),
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.discipline,
                    eventType: APPLICATION_EVENT_TYPES.cwlRoundEnded,
                    eventId: '202',
                }),
            );
            service.materialize(
                makeRaidsEndedEvent(),
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.summaries,
                    eventType: APPLICATION_EVENT_TYPES.raidsEnded,
                    eventId: '303',
                }),
            );

            const warReminder: WarReminderEvent = {
                type: APPLICATION_EVENT_TYPES.warReminder,
                clanTag: CLAN_TAG,
                warId: 101,
                endTime: 1_700_000_000,
                warKind: WAR_REMINDER_WAR_KINDS.regular,
                kind: WAR_REMINDER_KINDS.oneHourLeft,
            };
            service.materialize(
                warReminder,
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.reminders,
                    eventType: APPLICATION_EVENT_TYPES.warReminder,
                    eventId: '101:one_hour_left',
                }),
            );

            const raidReminder: RaidReminderEvent = {
                type: APPLICATION_EVENT_TYPES.raidReminder,
                clanTag: CLAN_TAG,
                raidReference: { raidId: 303 },
                endTime: 1_700_000_000,
                kind: RAID_REMINDER_KINDS.oneHourLeft,
            };
            service.materialize(
                raidReminder,
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.reminders,
                    eventType: APPLICATION_EVENT_TYPES.raidReminder,
                    eventId: '303:one_hour_left',
                }),
            );

            expect(stubs.spies.clanwarComparison).toHaveBeenCalledWith(warEvent, {
                mirrorRuleEnabled: DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED,
            });
            expect(stubs.spies.clanwarViolations).toHaveBeenCalledWith(warEvent, {
                mirrorRuleEnabled: DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED,
            });
            expect(stubs.spies.clanwarRoster).toHaveBeenCalledWith(warEvent, {
                mirrorRuleEnabled: DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED,
            });
            expect(stubs.spies.cwlRoundViolations).toHaveBeenCalledWith(expect.anything(), {
                mirrorRuleEnabled: DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED,
            });
            expect(stubs.spies.raidsComparison).toHaveBeenCalledWith(
                expect.anything(),
                DEFAULT_TIMEZONE_OFFSET_HOURS,
            );

            const reminderCalls = enqueueMock.mock.calls.filter(
                (call) =>
                    call[2] === NOTIFICATION_EVENT_TYPES.warReminder ||
                    call[2] === NOTIFICATION_EVENT_TYPES.raidReminder,
            );
            expect(reminderCalls).toHaveLength(2);
            expect(reminderCalls[0]?.[0]).toContain('UTC+3');
            expect(reminderCalls[1]?.[0]).toContain('UTC+3');
        });

        it('falls back to defaults when subscriptionRepo has no record for subscriptionId, and uses stored settings when present', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            vi.spyOn(fixture.notificationRepo, 'enqueueDomainEventIfAbsent').mockReturnValue(true);

            const existingSubId = seedSubscription(fixture, {
                mirrorRuleEnabled: true,
                timezoneOffsetHours: 5,
            });
            const missingSubId = existingSubId + 999;

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                ...stubs.deps,
            });

            // Missing subscription record -> falls back to defaults
            service.materialize(
                makeWarEndedEvent(),
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.discipline,
                    eventType: APPLICATION_EVENT_TYPES.warEnded,
                    eventId: '101',
                    subscriptionId: missingSubId,
                }),
            );
            service.materialize(
                makeRaidsEndedEvent(),
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.summaries,
                    eventType: APPLICATION_EVENT_TYPES.raidsEnded,
                    eventId: '303',
                    subscriptionId: missingSubId,
                }),
            );

            expect(stubs.spies.clanwarViolations).toHaveBeenLastCalledWith(expect.anything(), {
                mirrorRuleEnabled: DEFAULT_NEW_SUBSCRIPTION_MIRROR_RULE_ENABLED,
            });
            expect(stubs.spies.raidsComparison).toHaveBeenLastCalledWith(
                expect.anything(),
                DEFAULT_TIMEZONE_OFFSET_HOURS,
            );

            // Existing subscription record -> uses subscription settings
            service.materialize(
                makeWarEndedEvent(),
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.discipline,
                    eventType: APPLICATION_EVENT_TYPES.warEnded,
                    eventId: '101',
                    subscriptionId: existingSubId,
                }),
            );
            service.materialize(
                makeRaidsEndedEvent(),
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.summaries,
                    eventType: APPLICATION_EVENT_TYPES.raidsEnded,
                    eventId: '303',
                    subscriptionId: existingSubId,
                }),
            );

            expect(stubs.spies.clanwarViolations).toHaveBeenLastCalledWith(expect.anything(), {
                mirrorRuleEnabled: true,
            });
            expect(stubs.spies.raidsComparison).toHaveBeenLastCalledWith(expect.anything(), 5);
        });
    });

    describe('handle() for warEnded and cwlRoundEnded (RUNTIME-11)', () => {
        it('calls warEnded and cwlRoundEnded formatters without mirrorRuleEnabled options even when subscription has mirrorRuleEnabled=true', () => {
            // RUNTIME-11: characterization of current divergence — legacy handle() formats warEnded
            // and cwlRoundEnded once per event without passing `{ mirrorRuleEnabled }`, whereas
            // materialize() resolves per-subscription `mirrorRuleEnabled`.
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            const subId = seedSubscription(fixture, { mirrorRuleEnabled: true });

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                transactionManager: fixture.tx,
                ...stubs.deps,
            });

            const warEvent = makeWarEndedEvent();
            service.handle(warEvent);

            expect(stubs.spies.clanwarEnded).toHaveBeenCalledWith(warEvent);
            expect(stubs.spies.clanwarViolations).toHaveBeenCalledWith(warEvent);
            expect(stubs.spies.clanwarViolations.mock.calls[0]).toHaveLength(1);
            expect(stubs.spies.clanwarComparison).toHaveBeenCalledWith(warEvent);
            expect(stubs.spies.clanwarComparison.mock.calls[0]).toHaveLength(1);
            expect(stubs.spies.clanwarRoster).toHaveBeenCalledWith(warEvent);
            expect(stubs.spies.clanwarRoster.mock.calls[0]).toHaveLength(1);

            const cwlEvent = makeCwlRoundEndedEvent();
            service.handle(cwlEvent);

            expect(stubs.spies.cwlRoundEnded).toHaveBeenCalledWith(cwlEvent);
            expect(stubs.spies.cwlRoundViolations).toHaveBeenCalledWith(cwlEvent);
            expect(stubs.spies.cwlRoundViolations.mock.calls[0]).toHaveLength(1);

            expect(getNotificationRows(fixture.db).map((row) => row.event_type)).toEqual([
                NOTIFICATION_EVENT_TYPES.warEnded,
                NOTIFICATION_EVENT_TYPES.warViolations,
                NOTIFICATION_EVENT_TYPES.warComparison,
                NOTIFICATION_EVENT_TYPES.warRosterReliability,
                NOTIFICATION_EVENT_TYPES.cwlRoundEnded,
                NOTIFICATION_EVENT_TYPES.cwlViolations,
            ]);

            // Contrast with materialize() for the very same subscription: passes { mirrorRuleEnabled: true }
            vi.spyOn(fixture.notificationRepo, 'enqueueDomainEventIfAbsent').mockReturnValue(true);
            service.materialize(
                warEvent,
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.discipline,
                    eventType: APPLICATION_EVENT_TYPES.warEnded,
                    eventId: '101',
                    subscriptionId: subId,
                }),
            );
            service.materialize(
                cwlEvent,
                makeDestination({
                    category: NOTIFICATION_CATEGORIES.discipline,
                    eventType: APPLICATION_EVENT_TYPES.cwlRoundEnded,
                    eventId: '202',
                    subscriptionId: subId,
                }),
            );

            expect(stubs.spies.clanwarViolations).toHaveBeenLastCalledWith(warEvent, {
                mirrorRuleEnabled: true,
            });
            expect(stubs.spies.clanwarRoster).toHaveBeenLastCalledWith(warEvent, {
                mirrorRuleEnabled: true,
            });
            expect(stubs.spies.cwlRoundViolations).toHaveBeenLastCalledWith(cwlEvent, {
                mirrorRuleEnabled: true,
            });
        });

        it('skips warComparison and warRosterReliability in handle() when formatters return empty strings', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            stubs.spies.clanwarComparison.mockReturnValue('');
            stubs.spies.clanwarRoster.mockReturnValue('');
            seedSubscription(fixture);

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                transactionManager: fixture.tx,
                ...stubs.deps,
            });

            service.handle(makeWarEndedEvent());

            expect(getNotificationRows(fixture.db).map((row) => row.event_type)).toEqual([
                NOTIFICATION_EVENT_TYPES.warEnded,
                NOTIFICATION_EVENT_TYPES.warViolations,
            ]);
        });
    });

    describe('DatabaseError swallowing in handle()', () => {
        it('swallows DatabaseError inside transaction, logs error, and skips notificationWorker.notify()', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            seedSubscription(fixture);

            const logger = createLogger({ level: 'silent' });
            const errorSpy = vi.spyOn(logger, 'error');
            const notifySpy = vi.fn<() => void>();

            const dbFailure = new DatabaseError('SQLITE_CONSTRAINT_UNIQUE');
            vi.spyOn(fixture.notificationRepo, 'enqueueIfAbsent').mockImplementation(() => {
                throw dbFailure;
            });

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                transactionManager: fixture.tx,
                notificationWorker: { notify: notifySpy },
                logger,
                ...stubs.deps,
            });

            expect(() => {
                service.handle(makePlayerJoinedEvent());
            }).not.toThrow();

            expect(notifySpy).not.toHaveBeenCalled();
            expect(errorSpy).toHaveBeenCalledWith(
                {
                    err: dbFailure,
                    eventName: 'PlayerJoinedClanEvent',
                    clanTag: CLAN_TAG,
                },
                '[NotificationService] Failed to enqueue notification',
            );
        });

        it('rethrows non-DatabaseError thrown inside transaction without notifying worker', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            seedSubscription(fixture);
            const notifySpy = vi.fn<() => void>();

            vi.spyOn(fixture.notificationRepo, 'enqueueIfAbsent').mockImplementation(() => {
                throw new TypeError('unexpected non-db failure');
            });

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                transactionManager: fixture.tx,
                notificationWorker: { notify: notifySpy },
                ...stubs.deps,
            });

            expect(() => {
                service.handle(makePlayerJoinedEvent());
            }).toThrow(TypeError);
            expect(notifySpy).not.toHaveBeenCalled();
        });
    });

    describe('cancelled-enqueue part ordering, last_error, and cancelled recovery branch', () => {
        it('records multi-part cancelled recovery in ascending part_index order with SYNC_OUTAGE_RECOVERED_ERROR in materialize()', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            const subId = seedSubscription(fixture);
            const logger = createLogger({ level: 'silent' });
            const infoSpy = vi.spyOn(logger, 'info');
            const debugSpy = vi.spyOn(logger, 'debug');

            const outageId = 9001;
            const failureEvent: SyncFailureEvent = {
                type: APPLICATION_EVENT_TYPES.syncFailure,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                errorMsg: 'API timeout',
                attempts: 3,
                outageId,
            };
            const recoveryEvent: SyncRecoveryEvent = {
                type: APPLICATION_EVENT_TYPES.syncRecovery,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                outageId,
            };

            const failureDomainEventId = fixture.domainEventsRepo.appendEvent(
                {
                    eventType: APPLICATION_EVENT_TYPES.syncFailure,
                    eventId: String(outageId),
                    payload: JSON.stringify(failureEvent),
                    payloadVersion: 1,
                    clanTag: CLAN_TAG,
                },
                [
                    {
                        chatId: CHAT_ID,
                        messageThreadId: THREAD_ID,
                        category: NOTIFICATION_CATEGORIES.system,
                        subscriptionId: subId,
                    },
                ],
            );
            const recoveryDomainEventId = fixture.domainEventsRepo.appendEvent(
                {
                    eventType: APPLICATION_EVENT_TYPES.syncRecovery,
                    eventId: String(outageId),
                    payload: JSON.stringify(recoveryEvent),
                    payloadVersion: 1,
                    clanTag: CLAN_TAG,
                },
                [
                    {
                        chatId: CHAT_ID,
                        messageThreadId: THREAD_ID,
                        category: NOTIFICATION_CATEGORIES.system,
                        subscriptionId: subId,
                    },
                ],
            );
            expect(failureDomainEventId).not.toBeNull();
            expect(recoveryDomainEventId).not.toBeNull();

            const pendingDests = fixture.domainEventsRepo.getPendingDestinations(10);
            const failureDest = pendingDests.find(
                (d) => d.eventType === APPLICATION_EVENT_TYPES.syncFailure,
            );
            const recoveryDest = pendingDests.find(
                (d) => d.eventType === APPLICATION_EVENT_TYPES.syncRecovery,
            );
            if (failureDest === undefined || recoveryDest === undefined) {
                throw new Error('Expected both failure and recovery destinations');
            }

            const smallMaxLength = 40;
            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                maxMessageLength: smallMaxLength,
                logger,
                ...stubs.deps,
            });

            // 1. Materialize SyncFailure (stays pending, never delivered)
            service.materialize(failureEvent, failureDest);
            // 2. Materialize SyncRecovery -> suppresses recovery and cancels pending failure parts
            service.materialize(recoveryEvent, recoveryDest);

            const allRows = getNotificationRows(fixture.db);
            const failureRows = allRows.filter(
                (row) => row.event_type === NOTIFICATION_EVENT_TYPES.syncFailure,
            );
            const recoveryRows = allRows.filter(
                (row) => row.event_type === NOTIFICATION_EVENT_TYPES.syncRecovery,
            );

            expect(failureRows.length).toBeGreaterThan(0);
            for (const row of failureRows) {
                expect(row.status).toBe('cancelled');
                expect(row.last_error).toBe(SYNC_OUTAGE_RECOVERED_ERROR);
            }

            expect(recoveryRows.length).toBeGreaterThanOrEqual(2);
            expect(recoveryRows.map((row) => row.part_index)).toEqual(
                recoveryRows.map((_, idx) => idx + 1),
            );
            for (const row of recoveryRows) {
                expect(row.part_count).toBe(recoveryRows.length);
                expect(row.status).toBe('cancelled');
                expect(row.last_error).toBe(SYNC_OUTAGE_RECOVERED_ERROR);
                expect(row.expires_at).toBeNull();
                expect(row.domain_event_destination_id).toBe(recoveryDest.destinationId);
                expect(countTelegramHtmlVisibleLength(row.message_text)).toBeLessThanOrEqual(
                    smallMaxLength,
                );
            }

            expect(infoSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    clanTag: CLAN_TAG,
                    outageId,
                    chatId: CHAT_ID,
                    messageThreadId: THREAD_ID,
                    destinationId: recoveryDest.destinationId,
                    cancelledFailureNotifications: failureRows.length,
                }),
                '[NotificationService] Cancelled SyncFailureEvent/SyncRecoveryEvent pair because failure was not delivered',
            );

            // Re-materializing the same recovery is idempotent and logs debug for each duplicate part
            service.materialize(recoveryEvent, recoveryDest);
            expect(
                getNotificationRows(fixture.db).filter(
                    (row) => row.event_type === NOTIFICATION_EVENT_TYPES.syncRecovery,
                ),
            ).toHaveLength(recoveryRows.length);
            expect(debugSpy).toHaveBeenCalledTimes(recoveryRows.length);
            expect(debugSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    eventType: NOTIFICATION_EVENT_TYPES.syncRecovery,
                    destinationId: recoveryDest.destinationId,
                }),
                '[NotificationService] Cancelled notification is already recorded',
            );
        });

        it('enqueues recovery as pending when failure was already delivered, and ignores non-system categories', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            const subId = seedSubscription(fixture);

            const outageId = 9002;
            const failureEvent: SyncFailureEvent = {
                type: APPLICATION_EVENT_TYPES.syncFailure,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                errorMsg: 'API timeout',
                attempts: 3,
                outageId,
            };
            const recoveryEvent: SyncRecoveryEvent = {
                type: APPLICATION_EVENT_TYPES.syncRecovery,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                outageId,
            };

            fixture.domainEventsRepo.appendEvent(
                {
                    eventType: APPLICATION_EVENT_TYPES.syncFailure,
                    eventId: String(outageId),
                    payload: JSON.stringify(failureEvent),
                    payloadVersion: 1,
                    clanTag: CLAN_TAG,
                },
                [
                    {
                        chatId: CHAT_ID,
                        messageThreadId: THREAD_ID,
                        category: NOTIFICATION_CATEGORIES.system,
                        subscriptionId: subId,
                    },
                ],
            );
            fixture.domainEventsRepo.appendEvent(
                {
                    eventType: APPLICATION_EVENT_TYPES.syncRecovery,
                    eventId: String(outageId),
                    payload: JSON.stringify(recoveryEvent),
                    payloadVersion: 1,
                    clanTag: CLAN_TAG,
                },
                [
                    {
                        chatId: CHAT_ID,
                        messageThreadId: THREAD_ID,
                        category: NOTIFICATION_CATEGORIES.system,
                        subscriptionId: subId,
                    },
                ],
            );

            const pendingDests = fixture.domainEventsRepo.getPendingDestinations(10);
            const failureDest = pendingDests.find(
                (d) => d.eventType === APPLICATION_EVENT_TYPES.syncFailure,
            );
            const recoveryDest = pendingDests.find(
                (d) => d.eventType === APPLICATION_EVENT_TYPES.syncRecovery,
            );
            if (failureDest === undefined || recoveryDest === undefined) {
                throw new Error('Expected failure and recovery destinations');
            }

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                ...stubs.deps,
            });

            // Non-system category is ignored without touching reconciliation or notifications
            const reconcileSpy = vi.spyOn(
                fixture.notificationRepo,
                'reconcileSyncRecoveryForDestination',
            );
            service.materialize(recoveryEvent, {
                ...recoveryDest,
                category: NOTIFICATION_CATEGORIES.summaries,
            });
            expect(reconcileSpy).not.toHaveBeenCalled();

            // Failure materialized & delivered -> recovery must be enqueued as pending
            service.materialize(failureEvent, failureDest);
            expect(fixture.domainEventsRepo.markMaterialized(failureDest.destinationId)).toBe(true);
            const failureRow = getNotificationRows(fixture.db)[0];
            if (failureRow === undefined) {
                throw new Error('Expected failure notification row');
            }
            expect(fixture.notificationRepo.claimForSending(failureRow.id, 1_700_000_000)).toBe(
                true,
            );
            expect(fixture.notificationRepo.markAsSent(failureRow.id)).toBe(true);

            service.materialize(recoveryEvent, recoveryDest);

            const recoveryRows = getNotificationRows(fixture.db).filter(
                (row) => row.event_type === NOTIFICATION_EVENT_TYPES.syncRecovery,
            );
            expect(recoveryRows).toHaveLength(1);
            expect(recoveryRows[0]?.status).toBe('pending');
            expect(recoveryRows[0]?.last_error).toBeNull();
        });

        it('preserves part ordering and last_error for cancelled recovery in legacy handle()', () => {
            const fixture = createDbFixture();
            const stubs = createStubFormatters();
            seedSubscription(fixture);
            const notifySpy = vi.fn<() => void>();

            const service = new NotificationService({
                notificationRepo: fixture.notificationRepo,
                subscriptionRepo: fixture.subscriptionRepo,
                transactionManager: fixture.tx,
                notificationWorker: { notify: notifySpy },
                maxMessageLength: 40,
                ...stubs.deps,
            });

            const outageId = 9003;
            service.handle({
                type: APPLICATION_EVENT_TYPES.syncFailure,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                errorMsg: 'API timeout',
                attempts: 3,
                outageId,
            });
            service.handle({
                type: APPLICATION_EVENT_TYPES.syncRecovery,
                clanTag: CLAN_TAG,
                serviceName: 'ClanInfoService',
                outageId,
            });

            const recoveryRows = getNotificationRows(fixture.db).filter(
                (row) => row.event_type === NOTIFICATION_EVENT_TYPES.syncRecovery,
            );
            expect(recoveryRows.length).toBeGreaterThanOrEqual(2);
            expect(recoveryRows.map((row) => row.part_index)).toEqual(
                recoveryRows.map((_, idx) => idx + 1),
            );
            for (const row of recoveryRows) {
                expect(row.part_count).toBe(recoveryRows.length);
                expect(row.status).toBe('cancelled');
                expect(row.last_error).toBe(SYNC_OUTAGE_RECOVERED_ERROR);
                expect(row.domain_event_destination_id).toBeNull();
            }
            expect(notifySpy).toHaveBeenCalledTimes(2);
        });
    });

    describe('src/notifications/index.ts named exports snapshot', () => {
        it('preserves the exact sorted set of runtime named exports and core constants', () => {
            expect(Object.keys(notificationsModule).sort()).toEqual([
                'DEFAULT_NOTIFICATION_CLAIM_TTL_SECONDS',
                'DEFAULT_NOTIFICATION_PART_COUNT',
                'DEFAULT_NOTIFICATION_PART_INDEX',
                'DEFAULT_NOTIFICATION_POLL_INTERVAL_MS',
                'DEFAULT_TELEGRAM_MAX_VISIBLE_LENGTH',
                'DEFAULT_TELEGRAM_REQUEST_TIMEOUT_SECONDS',
                'DEFAULT_TELEGRAM_RETRY_INITIAL_DELAY_MS',
                'DEFAULT_TELEGRAM_RETRY_MAX_ATTEMPTS',
                'DEFAULT_TELEGRAM_RETRY_MAX_DELAY_MS',
                'GrammyTelegramGateway',
                'NOTIFICATION_EVENT_TYPES',
                'NotificationService',
                'NotificationWorker',
                'TELEGRAM_HARD_MAX_VISIBLE_LENGTH',
                'TelegramDeliveryError',
                'TelegramGateway',
                'classifyTelegramError',
                'countTelegramHtmlVisibleLength',
                'createDefaultTelegramRetryPolicy',
                'inferDestinationUnavailableScope',
                'isTelegramDeliveryError',
                'splitHtmlMessage',
            ]);

            expect(DEFAULT_NOTIFICATION_PART_INDEX).toBe(1);
            expect(DEFAULT_NOTIFICATION_PART_COUNT).toBe(1);
            expect(NOTIFICATION_EVENT_TYPES).toEqual({
                playerJoinedClan: 'PlayerJoinedClanEvent',
                playerLeftClan: 'PlayerLeftClanEvent',
                playerRoleChanged: 'PlayerRoleChangedEvent',
                warEnded: 'war_ended',
                warComparison: 'war_comparison',
                warViolations: 'war_violations',
                warRosterReliability: 'war_roster_reliability',
                raidsEnded: 'raids_ended',
                raidsComparison: 'raids_comparison',
                raidsViolations: 'raids_violations',
                cwlRoundEnded: 'cwl_round_ended',
                cwlViolations: 'cwl_violations',
                syncFailure: 'SyncFailureEvent',
                syncRecovery: 'SyncRecoveryEvent',
                warReminder: 'war_reminder',
                raidReminder: 'raid_reminder',
            });
        });
    });
});
