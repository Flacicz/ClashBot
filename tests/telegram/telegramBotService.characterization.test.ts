import path from 'node:path';

import { type Context } from 'grammy';
import type { ApiResponse, ChatMember, Update, UserFromGetMe } from 'grammy/types';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CompleteClanData } from '../../src/api/models.js';
import { FakeClock } from '../../src/common/clock.js';
import { DatabaseError } from '../../src/common/errors.js';
import {
    ClansRepo,
    Database,
    DomainEventsRepo,
    MigratorManager,
    NotificationRepo,
    SubscriptionRepo,
    TransactionManager,
} from '../../src/database/index.js';
import { createLogger, type Logger } from '../../src/logging/index.js';
import { NOTIFICATION_CATEGORIES } from '../../src/models/subscription.js';
import type { WakeableClanManager } from '../../src/services/index.js';
import * as telegramModule from '../../src/telegram/index.js';
import {
    AttackGuideCatalog,
    type ClanLookupApiClient,
    CommandRateLimiter,
    TEMPORARY_CALLBACK_ERROR_TEXT,
    TelegramBotService,
    type UpdateRetryOptions,
    formatLinkedClanText,
    formatUnlinkResultText,
    parseCallbackContext,
} from '../../src/telegram/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');
const CLAN_TAG = '#2PPLQ';
const SECOND_CLAN_TAG = '#8Q9R0';

const TEST_BOT_INFO: UserFromGetMe = {
    id: 999000,
    is_bot: true,
    first_name: 'ClashBot',
    username: 'ClashTestBot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: true,
    allows_users_to_create_topics: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
};

type GrammyAbortSignal = Parameters<Context['api']['getChatMember']>[2];

interface RecordedApiCall {
    readonly method: string;
    readonly payload: Record<string, unknown>;
}

interface FakeTelegramTransport {
    readonly calls: RecordedApiCall[];
    readonly chatMembers: Map<string, ChatMember['status']>;
    sendMessageResponder?: (
        payload: Record<string, unknown>,
        signal?: GrammyAbortSignal,
    ) => Promise<ApiResponse<unknown>>;
    editMessageTextResponder?: (
        payload: Record<string, unknown>,
        signal?: GrammyAbortSignal,
    ) => Promise<ApiResponse<unknown>>;
    answerCallbackQueryResponder?: (
        payload: Record<string, unknown>,
        signal?: GrammyAbortSignal,
    ) => Promise<ApiResponse<unknown>>;
    install(service: TelegramBotService): void;
    sentMessages(): Record<string, unknown>[];
    editedMessages(): Record<string, unknown>[];
    answeredCallbackQueries(): Record<string, unknown>[];
}

interface TestHarness {
    readonly db: Database;
    readonly tx: TransactionManager;
    readonly clansRepo: ClansRepo;
    readonly subscriptionRepo: SubscriptionRepo;
    readonly domainEventsRepo: DomainEventsRepo;
    readonly notificationRepo: NotificationRepo;
    readonly clock: FakeClock;
    readonly rateLimiter: CommandRateLimiter;
    readonly transport: FakeTelegramTransport;
    readonly service: TelegramBotService;
    readonly logger: Logger;
    readonly clanManagerNotify: ReturnType<typeof vi.fn<() => void>>;
}

const openDatabases: Database[] = [];

afterEach(() => {
    while (openDatabases.length > 0) {
        const db = openDatabases.pop();
        db?.close();
    }
    vi.restoreAllMocks();
});

function memberKey(chatId: number, userId: number): string {
    return `${String(chatId)}:${String(userId)}`;
}

function createFakeTelegramTransport(db: Database): FakeTelegramTransport {
    const calls: RecordedApiCall[] = [];
    const chatMembers = new Map<string, ChatMember['status']>();
    let nextMessageId = 1000;

    const transport: FakeTelegramTransport = {
        calls,
        chatMembers,
        install(service: TelegramBotService): void {
            service.bot.api.config.use(async (_prev, method, payload, signal) => {
                expect(db.connection.inTransaction).toBe(false);

                const payloadRecord = payload as Record<string, unknown>;
                calls.push({ method, payload: { ...payloadRecord } });

                if (signal?.aborted) {
                    const abortError = new Error('The operation was aborted');
                    abortError.name = 'AbortError';
                    throw abortError;
                }

                if (method === 'getMe') {
                    return { ok: true, result: TEST_BOT_INFO } as ApiResponse<never>;
                }

                if (method === 'getChatMember') {
                    const chatId = Number(payloadRecord.chat_id);
                    const userId = Number(payloadRecord.user_id);
                    const status = chatMembers.get(memberKey(chatId, userId)) ?? 'member';
                    return {
                        ok: true,
                        result: {
                            status,
                            user: {
                                id: userId,
                                is_bot: false,
                                first_name: 'User',
                            },
                        },
                    } as ApiResponse<never>;
                }

                if (method === 'answerCallbackQuery') {
                    if (transport.answerCallbackQueryResponder !== undefined) {
                        return (await transport.answerCallbackQueryResponder(
                            payloadRecord,
                            signal,
                        )) as ApiResponse<never>;
                    }
                    return { ok: true, result: true } as ApiResponse<never>;
                }

                if (method === 'sendMessage') {
                    if (transport.sendMessageResponder !== undefined) {
                        return (await transport.sendMessageResponder(
                            payloadRecord,
                            signal,
                        )) as ApiResponse<never>;
                    }
                    const messageId = nextMessageId;
                    nextMessageId += 1;
                    return {
                        ok: true,
                        result: {
                            message_id: messageId,
                            date: 1_700_000_000,
                            chat: { id: Number(payloadRecord.chat_id), type: 'supergroup' },
                            text: typeof payloadRecord.text === 'string' ? payloadRecord.text : '',
                        },
                    } as ApiResponse<never>;
                }

                if (method === 'editMessageText') {
                    if (transport.editMessageTextResponder !== undefined) {
                        return (await transport.editMessageTextResponder(
                            payloadRecord,
                            signal,
                        )) as ApiResponse<never>;
                    }
                    return { ok: true, result: true } as ApiResponse<never>;
                }

                throw new Error(`Unexpected Telegram API method in test: ${method}`);
            });
        },
        sentMessages(): Record<string, unknown>[] {
            return calls.filter((call) => call.method === 'sendMessage').map((c) => c.payload);
        },
        editedMessages(): Record<string, unknown>[] {
            return calls.filter((call) => call.method === 'editMessageText').map((c) => c.payload);
        },
        answeredCallbackQueries(): Record<string, unknown>[] {
            return calls
                .filter((call) => call.method === 'answerCallbackQuery')
                .map((c) => c.payload);
        },
    };

    return transport;
}

function createTestHarness(options?: {
    readonly includeNotificationRepo?: boolean;
    readonly cocApiClient?: ClanLookupApiClient;
    readonly updateRetry?: UpdateRetryOptions;
    readonly logger?: Logger;
}): TestHarness {
    const db = new Database(':memory:');
    openDatabases.push(db);
    const tx = new TransactionManager(db);
    const migrator = new MigratorManager(db, tx);
    migrator.migrate(REAL_MIGRATIONS_PATH);
    const clansRepo = new ClansRepo(db);
    const subscriptionRepo = new SubscriptionRepo(db);
    const domainEventsRepo = new DomainEventsRepo(db);
    const notificationRepo = new NotificationRepo(db);
    const clock = new FakeClock(1_700_000_000_000);
    const rateLimiter = new CommandRateLimiter({ clock });
    const logger = options?.logger ?? createLogger({ level: 'silent' });
    const clanManagerNotify = vi.fn<() => void>();
    const clanManager: WakeableClanManager = { notify: clanManagerNotify };
    const transport = createFakeTelegramTransport(db);

    const service = new TelegramBotService({
        telegramToken: '123456:characterization-token',
        attackGuideCatalog: AttackGuideCatalog.unavailable(),
        clansRepo,
        subscriptionRepo,
        domainEventsRepo,
        ...(options?.includeNotificationRepo === true ? { notificationRepo } : {}),
        transactionManager: tx,
        ...(options?.cocApiClient !== undefined ? { cocApiClient: options.cocApiClient } : {}),
        clanManager,
        clock,
        commandRateLimiter: rateLimiter,
        logger,
        botConfig: { botInfo: TEST_BOT_INFO },
        updateRetry: options?.updateRetry ?? {
            maxAttempts: 3,
            baseDelayMs: 0,
            maxDelayMs: 0,
            jitterRatio: 0,
        },
    });
    transport.install(service);

    return {
        db,
        tx,
        clansRepo,
        subscriptionRepo,
        domainEventsRepo,
        notificationRepo,
        clock,
        rateLimiter,
        transport,
        service,
        logger,
        clanManagerNotify,
    };
}

function makeCompleteClanData(clanTag: string, name = 'Alpha Clan'): CompleteClanData {
    return {
        clan: {
            tag: clanTag,
            name,
            description: 'Test clan',
            locationId: 32000001,
            locationName: 'International',
            chatLanguageId: 75000000,
            chatLanguage: 'English',
            isFamilyFriendly: false,
        },
        clanSnapshot: {
            clanTag,
            type: 'open',
            membersCount: 35,
            clanLevel: 15,
            clanPoints: 45000,
            clanBuilderBasePoints: 40000,
            clanCapitalPoints: 3000,
            capitalHallLevel: 9,
            capitalLeagueId: 85000015,
            requiredTrophies: 2000,
            requiredBuilderBaseTrophies: 0,
            requiredTownhallLevel: 12,
            warFrequency: 'always',
            isWarLogPublic: true,
            warWinStreak: 3,
            warWins: 120,
            warTies: 2,
            warLosses: 40,
            warLeagueId: 48000012,
        },
        players: [],
        playerSnapshots: [],
    };
}

function makeMessageUpdate(params: {
    readonly updateId?: number;
    readonly chatId: number;
    readonly chatType: 'private' | 'group' | 'supergroup' | 'channel';
    readonly text: string;
    readonly userId?: number;
    readonly messageThreadId?: number;
    readonly isForum?: boolean;
    readonly isTopicMessage?: boolean;
    readonly title?: string;
}): Update {
    const chat: Record<string, unknown> = {
        id: params.chatId,
        type: params.chatType,
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.isForum !== undefined ? { is_forum: params.isForum } : {}),
    };

    const message: Record<string, unknown> = {
        message_id: 100,
        date: 1_700_000_000,
        chat,
        text: params.text,
        from: {
            id: params.userId ?? 501,
            is_bot: false,
            first_name: 'Admin',
        },
        ...(params.messageThreadId !== undefined
            ? { message_thread_id: params.messageThreadId }
            : {}),
        ...(params.isTopicMessage !== undefined ? { is_topic_message: params.isTopicMessage } : {}),
    };

    return {
        update_id: params.updateId ?? 1,
        message,
    } as unknown as Update;
}

function makeCallbackUpdate(params: {
    readonly updateId?: number;
    readonly queryId?: string;
    readonly data: string;
    readonly chatId: number;
    readonly chatType: 'private' | 'group' | 'supergroup' | 'channel';
    readonly messageId?: number;
    readonly messageThreadId?: number;
    readonly userId?: number;
    readonly inaccessible?: boolean;
    readonly isForum?: boolean;
}): Update {
    const chat: Record<string, unknown> = {
        id: params.chatId,
        type: params.chatType,
        ...(params.isForum !== undefined ? { is_forum: params.isForum } : {}),
    };

    const message: Record<string, unknown> = params.inaccessible
        ? {
              // Telegram InaccessibleMessage shape: date = 0 and no message_thread_id
              message_id: params.messageId ?? 200,
              date: 0,
              chat,
          }
        : {
              message_id: params.messageId ?? 200,
              date: 1_700_000_000,
              chat,
              ...(params.messageThreadId !== undefined
                  ? { message_thread_id: params.messageThreadId }
                  : {}),
          };

    return {
        update_id: params.updateId ?? 10,
        callback_query: {
            id: params.queryId ?? 'cbq-1',
            from: {
                id: params.userId ?? 501,
                is_bot: false,
                first_name: 'Admin',
            },
            chat_instance: 'ci-1',
            data: params.data,
            message,
        },
    } as unknown as Update;
}

function makeMigrationUpdate(params: {
    readonly updateId?: number;
    readonly oldChatId: number;
    readonly newChatId: number;
    readonly title?: string;
}): Update {
    return {
        update_id: params.updateId ?? 20,
        message: {
            message_id: 300,
            date: 1_700_000_000,
            chat: {
                id: params.oldChatId,
                type: 'group',
                ...(params.title !== undefined ? { title: params.title } : {}),
            },
            migrate_to_chat_id: params.newChatId,
        },
    } as unknown as Update;
}

function makeMyChatMemberUpdate(params: {
    readonly updateId?: number;
    readonly chatId: number;
    readonly chatType: 'group' | 'supergroup';
    readonly oldStatus: string;
    readonly newStatus: 'kicked' | 'left' | 'restricted';
    readonly canSendMessages?: boolean;
}): Update {
    const newChatMember: Record<string, unknown> = {
        status: params.newStatus,
        user: {
            id: TEST_BOT_INFO.id,
            is_bot: true,
            first_name: TEST_BOT_INFO.first_name,
        },
        ...(params.newStatus === 'restricted'
            ? { can_send_messages: params.canSendMessages ?? false }
            : {}),
    };

    return {
        update_id: params.updateId ?? 30,
        my_chat_member: {
            chat: {
                id: params.chatId,
                type: params.chatType,
                title: 'Clan Group',
            },
            from: {
                id: 501,
                is_bot: false,
                first_name: 'Admin',
            },
            date: 1_700_000_000,
            old_chat_member: {
                status: params.oldStatus,
                user: {
                    id: TEST_BOT_INFO.id,
                    is_bot: true,
                    first_name: TEST_BOT_INFO.first_name,
                },
            },
            new_chat_member: newChatMember,
        },
    } as unknown as Update;
}

function seedClanAndSubscription(
    harness: TestHarness,
    params: {
        readonly chatId: number;
        readonly messageThreadId: number;
        readonly clanTag: string;
        readonly clanName?: string;
        readonly title?: string;
        readonly preset?: 'players' | 'management' | 'all';
    },
): number {
    harness.clansRepo.saveClan({
        tag: params.clanTag,
        name: params.clanName ?? 'Alpha Clan',
        description: '',
        locationId: 32000001,
        locationName: 'International',
        chatLanguageId: 75000000,
        chatLanguage: 'English',
        isFamilyFriendly: false,
    });
    harness.clansRepo.enableTracking(params.clanTag);
    harness.subscriptionRepo.saveTelegramChat(
        params.chatId,
        params.messageThreadId,
        params.title ?? 'Clan Chat',
    );
    harness.subscriptionRepo.subscribeToChat(
        params.chatId,
        params.messageThreadId,
        params.clanTag,
        params.preset ?? 'all',
    );
    const subId = harness.subscriptionRepo.getSubscriptionId(
        params.chatId,
        params.messageThreadId,
        params.clanTag,
    );
    if (subId === null) {
        throw new Error('Expected seeded subscription to have an id');
    }
    return subId;
}

function queryDomainEventDestinationRows(db: Database): {
    readonly id: number;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly subscription_id: number;
    readonly status: string;
}[] {
    return db.connection
        .prepare<
            [],
            {
                readonly id: number;
                readonly chat_id: number;
                readonly message_thread_id: number;
                readonly subscription_id: number;
                readonly status: string;
            }
        >(
            `SELECT id, chat_id, message_thread_id, subscription_id, status
             FROM domain_event_destinations
             ORDER BY id;`,
        )
        .all();
}

function queryNotificationRows(db: Database): {
    readonly id: number;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly status: string;
}[] {
    return db.connection
        .prepare<
            [],
            {
                readonly id: number;
                readonly chat_id: number;
                readonly message_thread_id: number;
                readonly status: string;
            }
        >(
            `SELECT id, chat_id, message_thread_id, status
             FROM notifications
             ORDER BY id;`,
        )
        .all();
}

describe('TelegramBotService characterization', () => {
    describe('messageThreadId handling', () => {
        it('uses message_thread_id for messages in a forum topic', async () => {
            const cocApiClient: ClanLookupApiClient = {
                getCompleteClanData: vi.fn().mockResolvedValue(makeCompleteClanData(CLAN_TAG)),
            };
            const harness = createTestHarness({ cocApiClient });
            harness.transport.chatMembers.set(memberKey(-100100, 501), 'administrator');

            await harness.service.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId: -100100,
                    chatType: 'supergroup',
                    isForum: true,
                    isTopicMessage: true,
                    messageThreadId: 42,
                    text: '/start',
                    title: 'Forum Clan',
                }),
            );

            await harness.service.handleUpdate(
                makeMessageUpdate({
                    updateId: 2,
                    chatId: -100100,
                    chatType: 'supergroup',
                    isForum: true,
                    isTopicMessage: true,
                    messageThreadId: 42,
                    text: `/link ${CLAN_TAG}`,
                    title: 'Forum Clan',
                }),
            );

            const sent = harness.transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(sent[0]?.message_thread_id).toBe(42);
            expect(sent[1]?.message_thread_id).toBe(42);
            expect(harness.subscriptionRepo.getSubscription(-100100, 42, CLAN_TAG)).not.toBeNull();
            expect(harness.subscriptionRepo.getSubscription(-100100, 0, CLAN_TAG)).toBeNull();
        });

        it('keeps message_thread_id verbatim for replies in non-forum chats', async () => {
            // TG-01: characterization of current behavior — handleMessage reads message_thread_id
            // directly without gating on chat.is_forum or message.is_topic_message.
            const cocApiClient: ClanLookupApiClient = {
                getCompleteClanData: vi.fn().mockResolvedValue(makeCompleteClanData(CLAN_TAG)),
            };
            const harness = createTestHarness({ cocApiClient });
            harness.transport.chatMembers.set(memberKey(-100101, 501), 'administrator');

            await harness.service.handleUpdate(
                makeMessageUpdate({
                    updateId: 3,
                    chatId: -100101,
                    chatType: 'supergroup',
                    isForum: false,
                    isTopicMessage: false,
                    messageThreadId: 77,
                    text: '/start',
                    title: 'Non-Forum Supergroup',
                }),
            );

            await harness.service.handleUpdate(
                makeMessageUpdate({
                    updateId: 4,
                    chatId: -100101,
                    chatType: 'supergroup',
                    isForum: false,
                    isTopicMessage: false,
                    messageThreadId: 77,
                    text: `/link ${CLAN_TAG}`,
                    title: 'Non-Forum Supergroup',
                }),
            );

            const sent = harness.transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(sent[0]?.message_thread_id).toBe(77);
            expect(sent[1]?.message_thread_id).toBe(77);
            expect(harness.subscriptionRepo.getSubscription(-100101, 77, CLAN_TAG)).not.toBeNull();
            expect(harness.subscriptionRepo.getSubscription(-100101, 0, CLAN_TAG)).toBeNull();
        });

        it('resolves callback messageThreadId to 0 for InaccessibleMessage', async () => {
            // TG-01: characterization of current behavior — InaccessibleMessage omits
            // message_thread_id, so parseCallbackContext defaults messageThreadId to 0.
            const inaccessibleUpdate = makeCallbackUpdate({
                updateId: 5,
                queryId: 'cbq-inaccessible-1',
                data: `settings:open:${CLAN_TAG}`,
                chatId: -100102,
                chatType: 'supergroup',
                isForum: true,
                inaccessible: true,
            });
            expect(parseCallbackContext(inaccessibleUpdate.callback_query)).toEqual({
                queryId: 'cbq-inaccessible-1',
                data: `settings:open:${CLAN_TAG}`,
                chatId: -100102,
                messageId: 200,
                messageThreadId: 0,
                userId: 501,
                chatType: 'supergroup',
            });

            const harness = createTestHarness();
            harness.transport.chatMembers.set(memberKey(-100102, 501), 'administrator');
            // Linked only in topic 42, not in general thread 0
            seedClanAndSubscription(harness, {
                chatId: -100102,
                messageThreadId: 42,
                clanTag: CLAN_TAG,
            });

            await harness.service.handleUpdate(inaccessibleUpdate);

            const answersAfterTopicOnly = harness.transport.answeredCallbackQueries();
            expect(answersAfterTopicOnly).toHaveLength(1);
            expect(answersAfterTopicOnly[0]).toMatchObject({
                callback_query_id: 'cbq-inaccessible-1',
                text: `Этот чат не привязан к клану ${CLAN_TAG}.`,
                show_alert: true,
            });
            expect(harness.transport.editedMessages()).toHaveLength(0);

            // Once linked in thread 0, the same InaccessibleMessage callback resolves against thread 0
            seedClanAndSubscription(harness, {
                chatId: -100102,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
            });

            await harness.service.handleUpdate(
                makeCallbackUpdate({
                    updateId: 6,
                    queryId: 'cbq-inaccessible-2',
                    data: `settings:open:${CLAN_TAG}`,
                    chatId: -100102,
                    chatType: 'supergroup',
                    isForum: true,
                    inaccessible: true,
                }),
            );

            expect(harness.transport.editedMessages()).toHaveLength(1);
        });
    });

    describe('answerCallbackQuery ordering and retry exhaustion (TG-03)', () => {
        it('answers callback query before editing message and skips duplicate empty answer on retry', async () => {
            const harness = createTestHarness({
                updateRetry: {
                    maxAttempts: 2,
                    baseDelayMs: 0,
                    maxDelayMs: 0,
                    jitterRatio: 0,
                },
            });

            let editAttempts = 0;
            harness.transport.editMessageTextResponder = () => {
                editAttempts += 1;
                if (editAttempts === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 503,
                        description: 'Service Unavailable',
                    });
                }
                return Promise.resolve({ ok: true, result: true });
            };

            await harness.service.handleUpdate(
                makeCallbackUpdate({
                    updateId: 11,
                    queryId: 'cbq-order-1',
                    data: 'menu:start',
                    chatId: 9001,
                    chatType: 'private',
                }),
            );

            expect(harness.transport.calls.map((call) => call.method)).toEqual([
                'answerCallbackQuery',
                'editMessageText',
                'editMessageText',
            ]);
            expect(harness.transport.answeredCallbackQueries()).toEqual([
                { callback_query_id: 'cbq-order-1' },
            ]);
        });

        it('calls answerCallbackQuery a second time with alert on retry exhaustion (TG-03 as-is)', async () => {
            // TG-03: characterization of current behavior — initial safeAnswerCallbackQuery sets
            // state.callbackAnswered = true before editMessageText; when editMessageText exhausts
            // retries, sendBestEffortCallbackError passes alert options (`other !== undefined`),
            // which bypasses the `other === undefined && state?.callbackAnswered === true` guard
            // and issues a second answerCallbackQuery for the same queryId.
            const harness = createTestHarness({
                updateRetry: {
                    maxAttempts: 2,
                    baseDelayMs: 0,
                    maxDelayMs: 0,
                    jitterRatio: 0,
                },
            });

            harness.transport.editMessageTextResponder = () =>
                Promise.resolve({
                    ok: false,
                    error_code: 503,
                    description: 'Service Unavailable',
                });

            let answerAttempts = 0;
            harness.transport.answerCallbackQueryResponder = () => {
                answerAttempts += 1;
                if (answerAttempts === 2) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 400,
                        description: 'Bad Request: query is too old',
                    });
                }
                return Promise.resolve({ ok: true, result: true });
            };

            await expect(
                harness.service.handleUpdate(
                    makeCallbackUpdate({
                        updateId: 12,
                        queryId: 'cbq-exhaust-1',
                        data: 'menu:start',
                        chatId: 9002,
                        chatType: 'private',
                    }),
                ),
            ).resolves.toBeUndefined();

            expect(harness.transport.calls.map((call) => call.method)).toEqual([
                'answerCallbackQuery',
                'editMessageText',
                'editMessageText',
                'answerCallbackQuery',
            ]);

            const answers = harness.transport.answeredCallbackQueries();
            expect(answers).toHaveLength(2);
            expect(answers[0]).toEqual({ callback_query_id: 'cbq-exhaust-1' });
            expect(answers[1]).toEqual({
                callback_query_id: 'cbq-exhaust-1',
                text: TEMPORARY_CALLBACK_ERROR_TEXT,
                show_alert: true,
            });
        });
    });

    describe('fallback without destinationLifecycle', () => {
        it('migrates subscriptions and pending domain event destinations on migrate_to_chat_id while leaving notifications untouched', async () => {
            const logger = createLogger({ level: 'silent' });
            const warnSpy = vi.spyOn(logger, 'warn');
            const harness = createTestHarness({
                includeNotificationRepo: false,
                logger,
            });

            const oldChatId = -500;
            const newChatId = -100500;

            const dupSubId = seedClanAndSubscription(harness, {
                chatId: oldChatId,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
                clanName: 'Alpha Clan',
                title: 'Old Group',
            });
            const uniqueSubId = seedClanAndSubscription(harness, {
                chatId: oldChatId,
                messageThreadId: 0,
                clanTag: SECOND_CLAN_TAG,
                clanName: 'Beta Clan',
                title: 'Old Group',
            });
            // Destination chat already has a subscription for CLAN_TAG to exercise deduplication
            seedClanAndSubscription(harness, {
                chatId: newChatId,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
                clanName: 'Alpha Clan',
                title: 'Upgraded Supergroup',
            });

            harness.domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'war-1',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: CLAN_TAG,
                },
                [
                    {
                        chatId: oldChatId,
                        messageThreadId: 0,
                        category: NOTIFICATION_CATEGORIES.summaries,
                        subscriptionId: dupSubId,
                    },
                ],
            );
            harness.domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'war-2',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: SECOND_CLAN_TAG,
                },
                [
                    {
                        chatId: oldChatId,
                        messageThreadId: 0,
                        category: NOTIFICATION_CATEGORIES.summaries,
                        subscriptionId: uniqueSubId,
                    },
                ],
            );

            // Pending outbox row inserted directly into notifications table; fallback has no notificationRepo
            harness.notificationRepo.enqueueIfAbsent(
                'Pending war report',
                'war_ended',
                'war-2',
                oldChatId,
                0,
                1,
                1,
            );

            await harness.service.handleUpdate(
                makeMigrationUpdate({
                    updateId: 21,
                    oldChatId,
                    newChatId,
                    title: 'Upgraded Supergroup',
                }),
            );

            expect(harness.subscriptionRepo.getSubscriptionsForChat(oldChatId)).toHaveLength(0);
            expect(
                harness.subscriptionRepo
                    .getSubscriptionsForChat(newChatId)
                    .map((sub) => sub.clanTag)
                    .sort(),
            ).toEqual([CLAN_TAG, SECOND_CLAN_TAG].sort());

            const destRows = queryDomainEventDestinationRows(harness.db);
            expect(destRows).toEqual([
                expect.objectContaining({
                    subscription_id: dupSubId,
                    chat_id: oldChatId,
                    status: 'cancelled',
                }),
                expect.objectContaining({
                    subscription_id: uniqueSubId,
                    chat_id: newChatId,
                    status: 'pending',
                }),
            ]);

            expect(queryNotificationRows(harness.db)).toEqual([
                expect.objectContaining({
                    chat_id: oldChatId,
                    status: 'pending',
                }),
            ]);

            expect(warnSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    oldChatId,
                    newChatId,
                    deduplicatedSubscriptions: 1,
                    migratedDestinations: 1,
                }),
                'Migrated Telegram chat without notificationRepo; pending notifications were not updated',
            );
        });

        it('disables all chat subscriptions, deletes telegram_chats, cancels destinations, and disables orphaned clan tracking on my_chat_member fallback', async () => {
            const harness = createTestHarness({ includeNotificationRepo: false });

            const kickedChatId = -600;
            const otherChatId = -700;

            const subAlphaId = seedClanAndSubscription(harness, {
                chatId: kickedChatId,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
                clanName: 'Alpha Clan',
            });
            const subBetaId = seedClanAndSubscription(harness, {
                chatId: kickedChatId,
                messageThreadId: 12,
                clanTag: SECOND_CLAN_TAG,
                clanName: 'Beta Clan',
            });
            seedClanAndSubscription(harness, {
                chatId: otherChatId,
                messageThreadId: 0,
                clanTag: SECOND_CLAN_TAG,
                clanName: 'Beta Clan',
            });

            harness.domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'war-alpha',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: CLAN_TAG,
                },
                [
                    {
                        chatId: kickedChatId,
                        messageThreadId: 0,
                        category: NOTIFICATION_CATEGORIES.summaries,
                        subscriptionId: subAlphaId,
                    },
                ],
            );
            harness.domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'war-beta',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: SECOND_CLAN_TAG,
                },
                [
                    {
                        chatId: kickedChatId,
                        messageThreadId: 12,
                        category: NOTIFICATION_CATEGORIES.summaries,
                        subscriptionId: subBetaId,
                    },
                ],
            );
            harness.notificationRepo.enqueueIfAbsent(
                'Pending notification before kick',
                'war_ended',
                'war-alpha',
                kickedChatId,
                0,
                1,
                1,
            );

            await harness.service.handleUpdate(
                makeMyChatMemberUpdate({
                    updateId: 31,
                    chatId: kickedChatId,
                    chatType: 'supergroup',
                    oldStatus: 'administrator',
                    newStatus: 'kicked',
                }),
            );

            expect(harness.subscriptionRepo.getSubscriptionsForChat(kickedChatId)).toHaveLength(0);
            const remainingChatRows = harness.db.connection
                .prepare<[number], { readonly chat_id: number }>(
                    'SELECT chat_id FROM telegram_chats WHERE chat_id = ?;',
                )
                .all(kickedChatId);
            expect(remainingChatRows).toHaveLength(0);

            expect(harness.clansRepo.isClanTracked(CLAN_TAG)).toBe(false);
            expect(harness.clansRepo.isClanTracked(SECOND_CLAN_TAG)).toBe(true);

            expect(queryDomainEventDestinationRows(harness.db)).toEqual([
                expect.objectContaining({ subscription_id: subAlphaId, status: 'cancelled' }),
                expect.objectContaining({ subscription_id: subBetaId, status: 'cancelled' }),
            ]);

            // Without destinationLifecycle/notificationRepo, outbox rows stay pending
            expect(queryNotificationRows(harness.db)).toEqual([
                expect.objectContaining({ chat_id: kickedChatId, status: 'pending' }),
            ]);
        });

        it('also runs my_chat_member fallback when bot is restricted with can_send_messages=false', async () => {
            const harness = createTestHarness({ includeNotificationRepo: false });

            const restrictedChatId = -601;
            seedClanAndSubscription(harness, {
                chatId: restrictedChatId,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
            });

            await harness.service.handleUpdate(
                makeMyChatMemberUpdate({
                    updateId: 32,
                    chatId: restrictedChatId,
                    chatType: 'supergroup',
                    oldStatus: 'member',
                    newStatus: 'restricted',
                    canSendMessages: false,
                }),
            );

            expect(harness.subscriptionRepo.getSubscriptionsForChat(restrictedChatId)).toHaveLength(
                0,
            );
            expect(harness.clansRepo.isClanTracked(CLAN_TAG)).toBe(false);
        });
    });

    describe('UpdateExecutionState retry idempotency', () => {
        it('/link reuses committed reply on retry after sendMessage transient error without repeating lookup or commit', async () => {
            const clanData = makeCompleteClanData(CLAN_TAG, 'Alpha Clan');
            const getCompleteClanData = vi.fn().mockResolvedValue(clanData);
            const harness = createTestHarness({
                cocApiClient: { getCompleteClanData },
                updateRetry: {
                    maxAttempts: 2,
                    baseDelayMs: 0,
                    maxDelayMs: 0,
                    jitterRatio: 0,
                },
            });
            harness.transport.chatMembers.set(memberKey(-800, 501), 'administrator');
            const rateLimitSpy = vi.spyOn(harness.rateLimiter, 'consume');

            let sendAttempts = 0;
            harness.transport.sendMessageResponder = () => {
                sendAttempts += 1;
                if (sendAttempts === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 503,
                        description: 'Service Unavailable',
                    });
                }
                return Promise.resolve({
                    ok: true,
                    result: {
                        message_id: 1001,
                        date: 1_700_000_000,
                        chat: { id: -800, type: 'supergroup' },
                        text: 'ok',
                    },
                });
            };

            await harness.service.handleUpdate(
                makeMessageUpdate({
                    updateId: 40,
                    chatId: -800,
                    chatType: 'supergroup',
                    text: `/link ${CLAN_TAG}`,
                    userId: 501,
                    title: 'Clan Group',
                }),
            );

            expect(getCompleteClanData).toHaveBeenCalledTimes(1);
            expect(harness.clanManagerNotify).toHaveBeenCalledTimes(1);
            expect(rateLimitSpy).toHaveBeenCalledTimes(1);
            expect(
                harness.transport.calls.filter((call) => call.method === 'getChatMember'),
            ).toHaveLength(1);

            const sent = harness.transport.sentMessages();
            expect(sent).toHaveLength(2);
            const expectedText = formatLinkedClanText({
                clanTag: CLAN_TAG,
                clanName: 'Alpha Clan',
                membersCount: 35,
                isWarLogPublic: true,
                preset: 'players',
                alreadyTrackedByOtherChats: false,
                syncDeferred: false,
                chatType: 'supergroup',
                messageThreadId: 0,
            });
            expect(sent[0]?.text).toBe(expectedText);
            expect(sent[1]?.text).toBe(expectedText);
            expect(sent[1]?.reply_markup).toEqual(sent[0]?.reply_markup);
            expect(harness.subscriptionRepo.getSubscription(-800, 0, CLAN_TAG)).not.toBeNull();
        });

        it('/link reuses cached linkLookup when DB commit fails with transient SQLITE_BUSY', async () => {
            const clanData = makeCompleteClanData(CLAN_TAG, 'Alpha Clan');
            const getCompleteClanData = vi.fn().mockResolvedValue(clanData);
            const harness = createTestHarness({
                cocApiClient: { getCompleteClanData },
                updateRetry: {
                    maxAttempts: 2,
                    baseDelayMs: 0,
                    maxDelayMs: 0,
                    jitterRatio: 0,
                },
            });
            harness.transport.chatMembers.set(memberKey(-801, 501), 'administrator');
            const rateLimitSpy = vi.spyOn(harness.rateLimiter, 'consume');

            const originalRetryInTransaction = harness.tx.retryInTransaction.bind(harness.tx);
            let txAttempts = 0;
            vi.spyOn(harness.tx, 'retryInTransaction').mockImplementation((fn) => {
                txAttempts += 1;
                if (txAttempts === 1) {
                    throw new DatabaseError('database is locked', { sqliteCode: 'SQLITE_BUSY' });
                }
                return originalRetryInTransaction(fn);
            });

            await harness.service.handleUpdate(
                makeMessageUpdate({
                    updateId: 41,
                    chatId: -801,
                    chatType: 'supergroup',
                    text: `/link ${CLAN_TAG}`,
                    userId: 501,
                    title: 'Clan Group',
                }),
            );

            expect(getCompleteClanData).toHaveBeenCalledTimes(1);
            expect(rateLimitSpy).toHaveBeenCalledTimes(1);
            expect(txAttempts).toBe(2);
            expect(harness.transport.sentMessages()).toHaveLength(1);
            expect(harness.subscriptionRepo.getSubscription(-801, 0, CLAN_TAG)).not.toBeNull();
        });

        it('/unlink reuses committed reply on retry after sendMessage transient error', async () => {
            const harness = createTestHarness({
                updateRetry: {
                    maxAttempts: 2,
                    baseDelayMs: 0,
                    maxDelayMs: 0,
                    jitterRatio: 0,
                },
            });
            harness.transport.chatMembers.set(memberKey(-802, 501), 'administrator');
            seedClanAndSubscription(harness, {
                chatId: -802,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
            });
            const rateLimitSpy = vi.spyOn(harness.rateLimiter, 'consume');
            const unsubscribeSpy = vi.spyOn(harness.subscriptionRepo, 'unsubscribeFromChat');

            let sendAttempts = 0;
            harness.transport.sendMessageResponder = () => {
                sendAttempts += 1;
                if (sendAttempts === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 503,
                        description: 'Service Unavailable',
                    });
                }
                return Promise.resolve({
                    ok: true,
                    result: {
                        message_id: 1002,
                        date: 1_700_000_000,
                        chat: { id: -802, type: 'supergroup' },
                        text: 'ok',
                    },
                });
            };

            await harness.service.handleUpdate(
                makeMessageUpdate({
                    updateId: 42,
                    chatId: -802,
                    chatType: 'supergroup',
                    text: `/unlink ${CLAN_TAG}`,
                    userId: 501,
                }),
            );

            expect(rateLimitSpy).toHaveBeenCalledTimes(1);
            expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
            expect(
                harness.transport.calls.filter((call) => call.method === 'getChatMember'),
            ).toHaveLength(1);

            const sent = harness.transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(sent[0]?.text).toBe(`Готово! Общий чат отвязан от клана ${CLAN_TAG}.`);
            expect(sent[1]?.text).toBe(`Готово! Общий чат отвязан от клана ${CLAN_TAG}.`);
            expect(harness.subscriptionRepo.getSubscription(-802, 0, CLAN_TAG)).toBeNull();
        });

        it('clans:unlink_confirm reuses committed result on retry after editMessageText transient error', async () => {
            const harness = createTestHarness({
                updateRetry: {
                    maxAttempts: 2,
                    baseDelayMs: 0,
                    maxDelayMs: 0,
                    jitterRatio: 0,
                },
            });
            harness.transport.chatMembers.set(memberKey(-803, 501), 'administrator');
            seedClanAndSubscription(harness, {
                chatId: -803,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
                clanName: 'Alpha Clan',
            });
            const unsubscribeSpy = vi.spyOn(harness.subscriptionRepo, 'unsubscribeFromChat');

            let editAttempts = 0;
            harness.transport.editMessageTextResponder = () => {
                editAttempts += 1;
                if (editAttempts === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 503,
                        description: 'Service Unavailable',
                    });
                }
                return Promise.resolve({ ok: true, result: true });
            };

            await harness.service.handleUpdate(
                makeCallbackUpdate({
                    updateId: 43,
                    queryId: 'cbq-unlink-confirm-1',
                    data: `clans:unlink_confirm:${CLAN_TAG}:u:1`,
                    chatId: -803,
                    chatType: 'supergroup',
                    userId: 501,
                }),
            );

            expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
            expect(
                harness.transport.calls.filter((call) => call.method === 'getChatMember'),
            ).toHaveLength(1);
            expect(harness.transport.answeredCallbackQueries()).toHaveLength(1);

            const edits = harness.transport.editedMessages();
            expect(edits).toHaveLength(2);
            const expectedText = formatUnlinkResultText(CLAN_TAG, 'Alpha Clan', true);
            expect(edits[0]?.text).toBe(expectedText);
            expect(edits[1]?.text).toBe(expectedText);
            expect(harness.subscriptionRepo.getSubscription(-803, 0, CLAN_TAG)).toBeNull();
        });

        it('settings:mirror and settings:category do not double-toggle on retry after editMessageText transient error', async () => {
            const harness = createTestHarness({
                updateRetry: {
                    maxAttempts: 2,
                    baseDelayMs: 0,
                    maxDelayMs: 0,
                    jitterRatio: 0,
                },
            });
            harness.transport.chatMembers.set(memberKey(-804, 501), 'administrator');
            seedClanAndSubscription(harness, {
                chatId: -804,
                messageThreadId: 0,
                clanTag: CLAN_TAG,
                clanName: 'Alpha Clan',
                preset: 'all',
            });

            const updateMirrorSpy = vi.spyOn(
                harness.subscriptionRepo,
                'updateSubscriptionMirrorRule',
            );
            const updateCategoriesSpy = vi.spyOn(
                harness.subscriptionRepo,
                'updateSubscriptionCategories',
            );

            let mirrorEditAttempts = 0;
            harness.transport.editMessageTextResponder = () => {
                mirrorEditAttempts += 1;
                if (mirrorEditAttempts === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 503,
                        description: 'Service Unavailable',
                    });
                }
                return Promise.resolve({ ok: true, result: true });
            };

            expect(
                harness.subscriptionRepo.getSubscription(-804, 0, CLAN_TAG)?.mirrorRuleEnabled,
            ).toBe(false);

            await harness.service.handleUpdate(
                makeCallbackUpdate({
                    updateId: 44,
                    queryId: 'cbq-settings-mirror-1',
                    data: `settings:mirror:${CLAN_TAG}`,
                    chatId: -804,
                    chatType: 'supergroup',
                    userId: 501,
                }),
            );

            expect(updateMirrorSpy).toHaveBeenCalledTimes(1);
            expect(
                harness.transport.calls.filter((call) => call.method === 'getChatMember'),
            ).toHaveLength(1);
            expect(harness.transport.answeredCallbackQueries()).toHaveLength(1);
            expect(harness.transport.editedMessages()).toHaveLength(2);
            expect(
                harness.subscriptionRepo.getSubscription(-804, 0, CLAN_TAG)?.mirrorRuleEnabled,
            ).toBe(true);

            let categoryEditAttempts = 0;
            harness.transport.editMessageTextResponder = () => {
                categoryEditAttempts += 1;
                if (categoryEditAttempts === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 503,
                        description: 'Service Unavailable',
                    });
                }
                return Promise.resolve({ ok: true, result: true });
            };

            await harness.service.handleUpdate(
                makeCallbackUpdate({
                    updateId: 45,
                    queryId: 'cbq-settings-category-1',
                    data: `settings:category:${CLAN_TAG}:roster`,
                    chatId: -804,
                    chatType: 'supergroup',
                    userId: 501,
                }),
            );

            expect(updateCategoriesSpy).toHaveBeenCalledTimes(1);
            expect(
                harness.transport.calls.filter((call) => call.method === 'getChatMember'),
            ).toHaveLength(2);
            expect(harness.transport.answeredCallbackQueries()).toHaveLength(2);
            expect(harness.transport.editedMessages()).toHaveLength(4);
            expect(
                harness.subscriptionRepo.getSubscription(-804, 0, CLAN_TAG)?.categories,
            ).not.toContain(NOTIFICATION_CATEGORIES.roster);
        });
    });

    describe('src/telegram/index.ts export surface snapshot', () => {
        it('preserves the exact sorted set of runtime exports', () => {
            expect(Object.keys(telegramModule).sort()).toEqual([
                'AttackGuideCatalog',
                'CALLBACK_COMMANDS',
                'CIS_TIMEZONE_PRESETS',
                'CLANS_PAGE_SIZE',
                'CLAN_RELIABILITY_FORBIDDEN_TEXT',
                'CLAN_TRACKING_STATUS_ICONS',
                'CLAN_TRACKING_STATUS_LABELS',
                'COMMAND_RATE_LIMIT_EXCEEDED_TEXT',
                'CUSTOM_PRESET_LABEL',
                'CWL_TOTAL_ROUNDS',
                'CommandRateLimiter',
                'DEFAULT_COMMAND_RATE_LIMIT_MAX_REQUESTS',
                'DEFAULT_COMMAND_RATE_LIMIT_WINDOW_MS',
                'DEFAULT_MAX_CLANS_PER_DESTINATION',
                'DEFAULT_POLLING_TIMEOUT_SECONDS',
                'DEFAULT_STOP_CONFIRMATION_TIMEOUT_MS',
                'DEFAULT_UPDATE_RETRY_BASE_DELAY_MS',
                'DEFAULT_UPDATE_RETRY_JITTER_RATIO',
                'DEFAULT_UPDATE_RETRY_MAX_ATTEMPTS',
                'DEFAULT_UPDATE_RETRY_MAX_DELAY_MS',
                'DEFERRED_SYNC_HINT_TEXT',
                'GUIDES_UNAVAILABLE_TEXT',
                'GUIDE_NOT_FOUND_TEXT',
                'LAST_CATEGORY_ALERT_TEXT',
                'LINK_INVALID_ARGUMENTS_TEXT',
                'LINK_INVALID_TAG_TEXT',
                'MAX_CALLBACK_DATA_BYTES',
                'MAX_CLAN_MEMBERS',
                'MAX_TOWN_HALL',
                'MIN_TOWN_HALL',
                'MIRROR_RULE_LABEL',
                'NOTIFICATION_CATEGORY_LABELS',
                'OTHER_TIMEZONE_BUTTON_LABEL',
                'PENDING_CLAN_SYNC_NAME',
                'PRIVATE_WAR_LOG_WARNING_TEXT',
                'SUBSCRIPTION_PRESET_LABELS',
                'SUPERCELL_FAN_CONTENT_DISCLAIMER',
                'TELEGRAM_BOT_ALLOWED_UPDATES',
                'TELEGRAM_BOT_COMMANDS',
                'TELEGRAM_BOT_DESCRIPTION',
                'TELEGRAM_BOT_SHORT_DESCRIPTION',
                'TEMPORARY_CALLBACK_ERROR_TEXT',
                'TEMPORARY_UPDATE_ERROR_TEXT',
                'TelegramBotService',
                'VIEW_COMMAND_NAMES',
                'VIEW_COMMAND_TITLES',
                'VIEW_LOAD_ERROR_TEXT',
                'attackGuideCatalogSchema',
                'buildClanCardCallbackData',
                'buildClanUnlinkAskCallbackData',
                'buildClanUnlinkCallbackData',
                'buildClanUnlinkCancelCallbackData',
                'buildClanUnlinkConfirmCallbackData',
                'buildClanUnlinkListCallbackData',
                'buildClanViewReliabilityCallbackData',
                'buildClanViewRosterCallbackData',
                'buildClansListCallbackData',
                'buildGuideCallbackData',
                'buildSettingsCategoryCallbackData',
                'buildSettingsMirrorCallbackData',
                'buildSettingsOpenCallbackData',
                'buildSettingsPresetCallbackData',
                'buildSettingsTimezoneAllCallbackData',
                'buildSettingsTimezoneCallbackData',
                'buildSettingsTimezoneSetCallbackData',
                'buildStrategyCallbackData',
                'buildTownHallCallbackData',
                'buildViewClanCallbackData',
                'buildViewEntryCallbackData',
                'formatAlreadyLinkedText',
                'formatClanButtonLabel',
                'formatClanCardFreshnessLines',
                'formatClanCardText',
                'formatClanCardView',
                'formatClanDisplayTitleHtml',
                'formatClanNotFoundText',
                'formatClanReliabilityView',
                'formatClanRosterView',
                'formatCwlView',
                'formatDeliveryHealthLine',
                'formatDestinationClanLimitText',
                'formatInstanceClanLimitText',
                'formatLinkedClanText',
                'formatMirrorRuleStatusLabel',
                'formatMyClansListText',
                'formatPresetStatusLabel',
                'formatRaidView',
                'formatSubscriptionSettingsText',
                'formatTimezoneAllSelectText',
                'formatTimezoneQuickSelectText',
                'formatUnlinkConfirmText',
                'formatUnlinkListText',
                'formatUnlinkResultText',
                'formatViewClanNotSubscribedText',
                'formatViewClanSelectText',
                'formatViewInvalidArgumentsText',
                'formatViewInvalidTagText',
                'formatViewNoClansText',
                'formatWarView',
                'isSupportedTelegramChatType',
                'isViewCommandName',
                'isWithinCallbackDataLimit',
                'loadAttackGuideCatalog',
                'loadClanCardViewData',
                'loadClanReliabilityViewData',
                'loadClanRosterViewData',
                'loadCwlViewData',
                'loadRaidViewData',
                'loadWarViewData',
                'makeClanCardKeyboard',
                'makeClanReliabilityViewKeyboard',
                'makeClanRosterViewKeyboard',
                'makeClanUnlinkConfirmKeyboard',
                'makeClanUnlinkKeyboard',
                'makeClanUnlinkListKeyboard',
                'makeClanViewKeyboard',
                'makeGuideListKeyboard',
                'makeGuideNavigationKeyboard',
                'makeGuidesUnavailableKeyboard',
                'makeHelpNavigationKeyboard',
                'makeLinkInstructionsKeyboard',
                'makeMirrorRuleToggleButton',
                'makeMyClansListKeyboard',
                'makeMyClansNavigationKeyboard',
                'makeStartMenuKeyboard',
                'makeStrategyListKeyboard',
                'makeSubscriptionSettingsButton',
                'makeSubscriptionSettingsEntryKeyboard',
                'makeSubscriptionSettingsKeyboard',
                'makeSubscriptionSettingsTimezoneButton',
                'makeTimezoneAllSelectKeyboard',
                'makeTimezoneQuickSelectKeyboard',
                'makeTownHallListKeyboard',
                'makeViewBackToMenuKeyboard',
                'makeViewClanPickerKeyboard',
                'makeViewResultKeyboard',
                'paginateItems',
                'parseBotCommand',
                'parseCallbackContext',
                'parseCallbackData',
                'parseClanTag',
                'parseCommand',
                'parseKnownCallbackData',
                'parseTownHall',
                'resolveClanTrackingStatus',
                'resolveDefaultPreset',
                'resolveSynchronizedClanName',
                'resolveViewClanSubscription',
                'resolveWarLeagueLabel',
            ]);
        });
    });
});
