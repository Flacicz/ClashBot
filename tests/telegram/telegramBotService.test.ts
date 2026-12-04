import path from 'node:path';

import { type Context, HttpError } from 'grammy';
import type { ApiResponse, ChatMember, Update, UserFromGetMe } from 'grammy/types';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CocApiError } from '../../src/api/errors.js';
import type { CompleteClanData } from '../../src/api/models.js';
import { type Clock, FakeClock } from '../../src/common/clock.js';
import { DatabaseError, ValidationError } from '../../src/common/errors.js';
import {
    ClansRepo,
    Database,
    DomainEventsRepo,
    MigratorManager,
    NotificationRepo,
    SubscriptionRepo,
    SyncOutageRepo,
    TransactionManager,
} from '../../src/database/index.js';
import { DomainEventPayloadSerializer, DomainEventRecorder } from '../../src/domainEvents/index.js';
import { createLogger, type Logger } from '../../src/logging/index.js';
import { ClanInfoService, type WakeableClanManager } from '../../src/services/index.js';
import {
    AttackGuideCatalog,
    type ClanLookupApiClient,
    COMMAND_RATE_LIMIT_EXCEEDED_TEXT,
    type CommandRateLimiter,
    DEFERRED_SYNC_HINT_TEXT,
    GUIDE_NOT_FOUND_TEXT,
    GUIDES_UNAVAILABLE_TEXT,
    MAX_CALLBACK_DATA_BYTES,
    PENDING_CLAN_SYNC_NAME,
    PRIVATE_WAR_LOG_WARNING_TEXT,
    SUPERCELL_FAN_CONTENT_DISCLAIMER,
    TELEGRAM_BOT_ALLOWED_UPDATES,
    TELEGRAM_BOT_COMMANDS,
    TELEGRAM_BOT_DESCRIPTION,
    TELEGRAM_BOT_SHORT_DESCRIPTION,
    TEMPORARY_CALLBACK_ERROR_TEXT,
    TEMPORARY_UPDATE_ERROR_TEXT,
    TelegramBotService,
    type UpdateRetryOptions,
} from '../../src/telegram/index.js';
import { type LoopbackServer, startLoopbackServer } from '../api/helpers/loopbackServer.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');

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
    failGetChatMember: boolean;
    failAnswerCallbackQuery: boolean;
    failSendMessage: boolean;
    failSetMyCommands: boolean;
    failSetMyDescription: boolean;
    failSetMyShortDescription: boolean;
    getUpdatesResponder?: (
        payload: Record<string, unknown>,
        signal?: GrammyAbortSignal,
    ) => Promise<ApiResponse<unknown>>;
    getChatMemberResponder?: (
        payload: Record<string, unknown>,
        signal?: GrammyAbortSignal,
    ) => Promise<ApiResponse<unknown>>;
    editMessageTextResponder?: (
        payload: Record<string, unknown>,
        signal?: GrammyAbortSignal,
    ) => Promise<ApiResponse<unknown>>;
    sendMessageResponder?: (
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
        failGetChatMember: false,
        failAnswerCallbackQuery: false,
        failSendMessage: false,
        failSetMyCommands: false,
        failSetMyDescription: false,
        failSetMyShortDescription: false,
        install(service: TelegramBotService): void {
            service.bot.api.config.use(async (_prev, method, payload, signal) => {
                // Pure transactions invariant: no Telegram API call may ever occur inside an open SQLite transaction.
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

                if (method === 'deleteWebhook') {
                    return { ok: true, result: true } as ApiResponse<never>;
                }

                if (method === 'setMyCommands') {
                    if (transport.failSetMyCommands) {
                        return {
                            ok: false,
                            error_code: 400,
                            description: 'Bad Request: failed to set commands',
                        };
                    }
                    return { ok: true, result: true } as ApiResponse<never>;
                }

                if (method === 'setMyDescription') {
                    if (transport.failSetMyDescription) {
                        return {
                            ok: false,
                            error_code: 400,
                            description: 'Bad Request: failed to set description',
                        };
                    }
                    return { ok: true, result: true } as ApiResponse<never>;
                }

                if (method === 'setMyShortDescription') {
                    if (transport.failSetMyShortDescription) {
                        return {
                            ok: false,
                            error_code: 400,
                            description: 'Bad Request: failed to set short description',
                        };
                    }
                    return { ok: true, result: true } as ApiResponse<never>;
                }

                if (method === 'getUpdates') {
                    if (transport.getUpdatesResponder !== undefined) {
                        return (await transport.getUpdatesResponder(
                            payloadRecord,
                            signal,
                        )) as ApiResponse<never>;
                    }
                    return { ok: true, result: [] } as ApiResponse<never>;
                }

                if (method === 'getChatMember') {
                    if (transport.getChatMemberResponder !== undefined) {
                        return (await transport.getChatMemberResponder(
                            payloadRecord,
                            signal,
                        )) as ApiResponse<never>;
                    }
                    if (transport.failGetChatMember) {
                        return {
                            ok: false,
                            error_code: 400,
                            description: 'Bad Request: user not found',
                        };
                    }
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
                    if (transport.failAnswerCallbackQuery) {
                        return {
                            ok: false,
                            error_code: 400,
                            description: 'Bad Request: query is too old',
                        };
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
                    if (transport.failSendMessage) {
                        return {
                            ok: false,
                            error_code: 403,
                            description: 'Forbidden: bot was blocked by the user',
                        };
                    }
                    const messageId = nextMessageId;
                    nextMessageId += 1;
                    return {
                        ok: true,
                        result: {
                            message_id: messageId,
                            date: 1_700_000_000,
                            chat: { id: Number(payloadRecord.chat_id), type: 'private' },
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

function createTestCatalog(): AttackGuideCatalog {
    return AttackGuideCatalog.fromJson({
        guides: [
            {
                id: 'zap_dragons_th14',
                army_id: 'zap_dragons',
                army_title: 'Zap Dragons',
                variant_id: 'classic',
                variant_title: 'Classic',
                title: 'Zap Dragons TH14',
                town_halls: [14],
                youtube_url: 'https://youtube.example/zap-dragons-th14',
                sort_order: 1,
                enabled: true,
            },
            {
                id: 'universal_funnel',
                army_id: 'fundamentals',
                army_title: 'Фаннелинг',
                variant_id: 'basic',
                variant_title: 'База',
                title: 'Универсальный гайд по фаннелингу',
                town_halls: [],
                youtube_url: 'https://youtube.example/funnel',
                sort_order: 2,
                enabled: true,
            },
            {
                id: 'disabled_guide',
                army_id: 'disabled_army',
                army_title: 'Disabled',
                variant_id: 'v1',
                variant_title: 'V1',
                title: 'Hidden Guide',
                town_halls: [14],
                youtube_url: 'https://youtube.example/hidden',
                sort_order: 3,
                enabled: false,
            },
        ],
    });
}

function makeMessageUpdate(params: {
    readonly updateId?: number;
    readonly chatId: number;
    readonly chatType: 'private' | 'group' | 'supergroup' | 'channel';
    readonly text?: string;
    readonly userId?: number;
    readonly messageThreadId?: number;
    readonly title?: string;
    readonly firstName?: string;
    readonly lastName?: string;
    readonly username?: string;
    readonly omitFrom?: boolean;
}): Update {
    const chat: Record<string, unknown> = {
        id: params.chatId,
        type: params.chatType,
    };
    if (params.title !== undefined) {
        chat.title = params.title;
    }
    if (params.firstName !== undefined) {
        chat.first_name = params.firstName;
    }
    if (params.lastName !== undefined) {
        chat.last_name = params.lastName;
    }
    if (params.username !== undefined) {
        chat.username = params.username;
    }

    const message: Record<string, unknown> = {
        message_id: params.updateId ?? 1,
        date: 1_700_000_000,
        chat,
    };

    if (!params.omitFrom) {
        message.from = {
            id: params.userId ?? params.chatId,
            is_bot: false,
            first_name: params.firstName ?? 'Tester',
        };
    }

    if (params.text !== undefined) {
        message.text = params.text;
    }

    if (params.messageThreadId !== undefined) {
        message.message_thread_id = params.messageThreadId;
    }

    return {
        update_id: params.updateId ?? 1,
        message,
    } as unknown as Update;
}

function makeCallbackUpdate(params: {
    readonly updateId?: number;
    readonly queryId?: string;
    readonly data?: string;
    readonly chatId?: number;
    readonly chatType?: 'private' | 'group' | 'supergroup' | 'channel';
    readonly userId?: number;
    readonly messageId?: number;
    readonly messageThreadId?: number;
    readonly omitMessage?: boolean;
}): Update {
    const chatId = params.chatId ?? 5001;
    const chatType = params.chatType ?? 'private';
    const userId = params.userId ?? 5001;

    const callbackQuery: Record<string, unknown> = {
        id: params.queryId ?? 'callback-query-id',
        from: {
            id: userId,
            is_bot: false,
            first_name: 'Tester',
        },
        chat_instance: 'test-instance',
    };

    if (params.data !== undefined) {
        callbackQuery.data = params.data;
    }

    if (!params.omitMessage) {
        const message: Record<string, unknown> = {
            message_id: params.messageId ?? 77,
            date: 1_700_000_000,
            chat: {
                id: chatId,
                type: chatType,
            },
        };
        if (params.messageThreadId !== undefined) {
            message.message_thread_id = params.messageThreadId;
        }
        callbackQuery.message = message;
    }

    return {
        update_id: params.updateId ?? 100,
        callback_query: callbackQuery,
    } as unknown as Update;
}

function rowStatus(
    db: Database,
    table: 'domain_event_destinations' | 'notifications',
    id: number,
): string {
    const row = db.connection
        .prepare<[number], { status: string }>(`SELECT status FROM ${table} WHERE id = ?;`)
        .get(id);
    if (row === undefined) {
        throw new Error(`Row ${String(id)} not found in ${table}`);
    }
    return row.status;
}

function getInlineKeyboard(payload: Record<string, unknown> | undefined): readonly (readonly {
    readonly text: string;
    readonly callback_data: string;
}[])[] {
    expect(payload).toBeDefined();
    const replyMarkup = payload?.reply_markup as {
        readonly inline_keyboard: readonly (readonly {
            readonly text: string;
            readonly callback_data: string;
        }[])[];
    };
    return replyMarkup.inline_keyboard;
}

function makeCompleteClanData(overrides?: {
    readonly tag?: string;
    readonly name?: string;
    readonly membersCount?: number;
    readonly isWarLogPublic?: boolean;
}): CompleteClanData {
    const tag = overrides?.tag ?? '#2PPLQ';
    const name = overrides?.name ?? 'Dark Dragons';
    const membersCount = overrides?.membersCount ?? 45;
    const isWarLogPublic = overrides?.isWarLogPublic ?? true;

    return {
        clan: {
            tag,
            name,
            description: 'Active war clan',
            locationId: 32000193,
            locationName: 'Russia',
            chatLanguageId: 75000011,
            chatLanguage: 'Russian',
            isFamilyFriendly: false,
        },
        clanSnapshot: {
            clanTag: tag,
            type: 'inviteOnly',
            membersCount,
            clanLevel: 18,
            clanPoints: 45_000,
            clanBuilderBasePoints: 30_000,
            clanCapitalPoints: 4_200,
            capitalHallLevel: 10,
            capitalLeagueId: 85000018,
            requiredTrophies: 2_000,
            requiredBuilderBaseTrophies: 1_000,
            requiredTownhallLevel: 13,
            warFrequency: 'always',
            isWarLogPublic,
            warWinStreak: 7,
            warWins: 210,
            warTies: 5,
            warLosses: 50,
            warLeagueId: 48000013,
        },
        players: [
            { tag: '#PLAYER1', name: 'Chief One', clanTag: tag },
            { tag: '#PLAYER2', name: 'Chief Two', clanTag: tag },
        ],
        playerSnapshots: [
            {
                playerTag: '#PLAYER1',
                clanTag: tag,
                role: 'leader',
                townHallLevel: 16,
                expLevel: 230,
                clanRank: 1,
                leagueId: 29000022,
                builderBaseLeagueId: 44000010,
                trophies: 5_400,
                builderBaseTrophies: 4_000,
                donations: 1_500,
                donationsReceived: 800,
            },
            {
                playerTag: '#PLAYER2',
                clanTag: tag,
                role: 'member',
                townHallLevel: 15,
                expLevel: 210,
                clanRank: 2,
                leagueId: 29000021,
                builderBaseLeagueId: 44000010,
                trophies: 5_000,
                builderBaseTrophies: 3_500,
                donations: 600,
                donationsReceived: 700,
            },
        ],
    };
}

interface TestHarness {
    readonly db: Database;
    readonly clansRepo: ClansRepo;
    readonly subscriptionRepo: SubscriptionRepo;
    readonly syncOutageRepo: SyncOutageRepo;
    readonly domainEventsRepo: DomainEventsRepo;
    readonly notificationRepo: NotificationRepo;
    readonly transactionManager: TransactionManager;
    readonly transport: FakeTelegramTransport;
    readonly service: TelegramBotService;
}

describe('TelegramBotService', () => {
    const openDatabases: Database[] = [];
    const openServers: LoopbackServer[] = [];

    function createHarness(options?: {
        readonly skipBotInfo?: boolean;
        readonly attackGuideCatalog?: AttackGuideCatalog;
        readonly pollingTimeoutSeconds?: number;
        readonly stopConfirmationTimeoutMs?: number;
        readonly cocApiClient?: ClanLookupApiClient;
        readonly clanManager?: WakeableClanManager;
        readonly clock?: Clock;
        readonly maxClansPerDestination?: number;
        readonly maxTrackedClans?: number;
        readonly commandRateLimiter?: CommandRateLimiter;
        readonly logger?: Logger;
        readonly updateRetry?: UpdateRetryOptions;
    }): TestHarness {
        const db = new Database(':memory:');
        openDatabases.push(db);
        const transactionManager = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactionManager);
        migrator.migrate(REAL_MIGRATIONS_PATH);

        const clansRepo = new ClansRepo(db);
        const subscriptionRepo = new SubscriptionRepo(db);
        const syncOutageRepo = new SyncOutageRepo(db);
        const domainEventsRepo = new DomainEventsRepo(db);
        const notificationRepo = new NotificationRepo(db);
        const logger = options?.logger ?? createLogger({ level: 'silent' });
        const transport = createFakeTelegramTransport(db);

        const service = new TelegramBotService({
            telegramToken: 'test-bot-token',
            attackGuideCatalog: options?.attackGuideCatalog ?? createTestCatalog(),
            clansRepo,
            subscriptionRepo,
            domainEventsRepo,
            notificationRepo,
            transactionManager,
            logger,
            ...(options?.cocApiClient !== undefined ? { cocApiClient: options.cocApiClient } : {}),
            ...(options?.clanManager !== undefined ? { clanManager: options.clanManager } : {}),
            ...(options?.clock !== undefined ? { clock: options.clock } : {}),
            ...(options?.maxClansPerDestination !== undefined
                ? { maxClansPerDestination: options.maxClansPerDestination }
                : {}),
            ...(options?.maxTrackedClans !== undefined
                ? { maxTrackedClans: options.maxTrackedClans }
                : {}),
            ...(options?.commandRateLimiter !== undefined
                ? { commandRateLimiter: options.commandRateLimiter }
                : {}),
            ...(options?.pollingTimeoutSeconds !== undefined
                ? { pollingTimeoutSeconds: options.pollingTimeoutSeconds }
                : {}),
            ...(options?.stopConfirmationTimeoutMs !== undefined
                ? { stopConfirmationTimeoutMs: options.stopConfirmationTimeoutMs }
                : {}),
            ...(options?.updateRetry !== undefined ? { updateRetry: options.updateRetry } : {}),
            ...(options?.skipBotInfo ? {} : { botConfig: { botInfo: TEST_BOT_INFO } }),
        });

        transport.install(service);

        return {
            db,
            clansRepo,
            subscriptionRepo,
            syncOutageRepo,
            domainEventsRepo,
            notificationRepo,
            transactionManager,
            transport,
            service,
        };
    }

    afterEach(async () => {
        while (openServers.length > 0) {
            await openServers.pop()?.close();
        }
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
    });

    describe('commands: /start, /help, unknown commands and ignored messages', () => {
        it('sends the main menu on /start without disclaimer, preserving forum topic message_thread_id', async () => {
            const { service, transport } = createHarness();

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 12,
                    chatId: 1011,
                    chatType: 'private',
                    text: '/start@ClashTestBot',
                    messageThreadId: 13,
                }),
            );

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(1);
            expect(sent[0]?.chat_id).toBe(1011);
            expect(sent[0]?.message_thread_id).toBe(13);
            expect(sent[0]?.parse_mode).toBe('HTML');
            const text = String(sent[0]?.text);
            expect(text).toContain('Добро пожаловать');
            expect(text).not.toContain('Supercell');
            expect(text).not.toContain('fan-content-policy');
            const keyboard = getInlineKeyboard(sent[0]);
            expect(keyboard[0]?.[0]?.callback_data).toBe('view:war');
            expect(keyboard[0]?.[1]?.callback_data).toBe('view:cwl');
            expect(keyboard[0]?.[2]?.callback_data).toBe('view:raid');
            expect(keyboard[0]?.[3]?.callback_data).toBe('view:clan');
            expect(keyboard[1]?.[0]?.callback_data).toBe('guides:townhalls');
            expect(keyboard[2]?.[0]?.callback_data).toBe('clans:link');
            expect(keyboard[3]?.[0]?.callback_data).toBe('clans:list');
            expect(keyboard[4]?.[0]?.callback_data).toBe('clans:unlink');
            expect(keyboard[5]?.[0]?.callback_data).toBe('help:main');
        });

        it('handles /start <arg> the same as /start, omits message_thread_id in general chats, and ignores non-command messages', async () => {
            const { service, transport } = createHarness();

            await service.bot.handleUpdate(
                makeMessageUpdate({ chatId: 1011, chatType: 'private', text: '/start' }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 1011,
                    chatType: 'private',
                    text: '/start deep_link_payload',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -1012,
                    chatType: 'supergroup',
                    messageThreadId: 9,
                    text: '/start@ClashTestBot ref123 extra',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({ chatId: 1011, chatType: 'private', text: 'hello world' }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({ chatId: 1011, chatType: 'private' }),
            );

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(3);
            expect(sent[0]?.message_thread_id).toBeUndefined();
            expect(sent[1]?.message_thread_id).toBeUndefined();
            expect(sent[1]?.text).toBe(sent[0]?.text);
            expect(getInlineKeyboard(sent[1])).toEqual(getInlineKeyboard(sent[0]));
            expect(sent[2]?.message_thread_id).toBe(9);
            expect(sent[2]?.text).toBe(sent[0]?.text);
        });

        it('handles /help with commands, permissions, presets and Supercell Fan Content Policy disclaimer', async () => {
            const { service, transport } = createHarness();

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 20,
                    chatId: 1011,
                    chatType: 'private',
                    text: '/help',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 21,
                    chatId: -1015,
                    chatType: 'supergroup',
                    messageThreadId: 19,
                    text: '/help@ClashTestBot',
                }),
            );

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(sent[0]?.chat_id).toBe(1011);
            expect(sent[0]?.message_thread_id).toBeUndefined();
            expect(sent[0]?.parse_mode).toBe('HTML');
            expect(sent[1]?.chat_id).toBe(-1015);
            expect(sent[1]?.message_thread_id).toBe(19);
            expect(sent[1]?.text).toBe(sent[0]?.text);

            const helpText = String(sent[0]?.text);
            expect(helpText).toContain('Помощь');
            expect(helpText).toContain('/start');
            expect(helpText).toContain('/war');
            expect(helpText).toContain('/cwl');
            expect(helpText).toContain('/raid');
            expect(helpText).toContain('/help');
            expect(helpText).toContain('/link #ТЕГ_КЛАНА');
            expect(helpText).toContain('/unlink #ТЕГ_КЛАНА');
            expect(helpText).toContain('администраторы');
            expect(helpText).toContain('«Игроки»');
            expect(helpText).toContain('«Руководство»');
            expect(helpText).toContain('«Всё вместе»');
            expect(helpText).toContain(SUPERCELL_FAN_CONTENT_DISCLAIMER);
            expect(getInlineKeyboard(sent[0])[0]?.[0]?.callback_data).toBe('menu:start');
        });

        it('replies to unknown commands in private chats and stays silent in groups, supergroups and channels', async () => {
            const { service, transport } = createHarness();

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 30,
                    chatId: 1011,
                    chatType: 'private',
                    text: '/unknown #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 31,
                    chatId: 1011,
                    chatType: 'private',
                    messageThreadId: 5,
                    text: '/foo@ClashTestBot',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 32,
                    chatId: -2001,
                    chatType: 'group',
                    userId: 42,
                    text: '/unknown',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 33,
                    chatId: -2002,
                    chatType: 'supergroup',
                    userId: 42,
                    text: '/unknown@ClashTestBot',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 34,
                    chatId: -2003,
                    chatType: 'channel',
                    userId: 42,
                    text: '/unknown',
                }),
            );

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(sent[0]?.chat_id).toBe(1011);
            expect(sent[0]?.message_thread_id).toBeUndefined();
            expect(sent[0]?.text).toBe('Не знаю такой команды, см. /help');
            expect(sent[1]?.chat_id).toBe(1011);
            expect(sent[1]?.message_thread_id).toBe(5);
            expect(sent[1]?.text).toBe('Не знаю такой команды, см. /help');
        });

        it('ignores /start, /help, /link, /unlink and unknown commands addressed to another bot without side effects', async () => {
            const { service, transport, subscriptionRepo } = createHarness();
            const chatId = -1001;
            const userId = 42;
            transport.chatMembers.set(memberKey(chatId, userId), 'administrator');

            // Seed an existing subscription so /unlink@OtherBot proves it does not remove it.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId,
                    chatType: 'supergroup',
                    title: 'Clan chat',
                    userId,
                    text: '/link #2PPLQ',
                }),
            );
            const subscriptionIdBefore = subscriptionRepo.getSubscriptionId(chatId, 0, '#2PPLQ');
            expect(subscriptionIdBefore).not.toBeNull();

            const callsBefore = transport.calls.length;

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 2,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/start@OtherBot payload',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 3,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/help@OtherBot',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 4,
                    chatId: 1011,
                    chatType: 'private',
                    userId: 1011,
                    text: '/unknown@OtherBot',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 5,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/link@OtherBot #2PP',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 6,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/link@OtherBot',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 7,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/link@OtherBot #INVALID',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 8,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/unlink@OtherBot #2PPLQ',
                }),
            );

            expect(transport.calls).toHaveLength(callsBefore);
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PP')).toBe(false);
            expect(subscriptionRepo.getSubscriptionId(chatId, 0, '#2PPLQ')).toBe(
                subscriptionIdBefore,
            );
        });

        it('executes /start, /link, and /unlink addressed to own bot username case-insensitively', async () => {
            const { service, transport, subscriptionRepo } = createHarness();
            const chatId = -1002;
            const userId = 43;
            transport.chatMembers.set(memberKey(chatId, userId), 'administrator');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 10,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/start@clashtestbot',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 11,
                    chatId,
                    chatType: 'supergroup',
                    title: 'Clan chat',
                    userId,
                    text: '/link@CLASHTESTBOT #2PPLQ',
                }),
            );

            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPLQ')).toBe(true);

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 12,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    text: '/unlink@cLaShTeStBoT #2PPLQ',
                }),
            );

            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPLQ')).toBe(false);
            expect(transport.sentMessages()).toHaveLength(3);
        });
    });

    describe('command: /link', () => {
        it('links a supergroup forum topic for an administrator with players preset by default (fallback without CoC API client)', async () => {
            const { service, transport, subscriptionRepo, clansRepo, db } = createHarness();
            const chatId = -1001;
            const userId = 42;
            const threadId = 17;

            transport.chatMembers.set(memberKey(chatId, userId), 'administrator');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId,
                    chatType: 'supergroup',
                    title: 'Clan chat',
                    userId,
                    text: '/link@ClashTestBot 2pplq',
                    messageThreadId: threadId,
                }),
            );

            expect(subscriptionRepo.hasSubscription(chatId, threadId, '#2PPLQ')).toBe(true);
            expect(subscriptionRepo.getSubscription(chatId, threadId, '#2PPLQ')).toMatchObject({
                clanTag: '#2PPLQ',
                chatId,
                messageThreadId: threadId,
                categories: {
                    summaries: true,
                    reminders: true,
                    roster: true,
                    discipline: false,
                    system: false,
                },
                mirrorRuleEnabled: false,
                timezoneOffsetHours: 3,
            });
            expect(clansRepo.getTrackedClans()).toEqual(['#2PPLQ']);
            expect(clansRepo.getClanNameByTag('#2PPLQ')).toBe('Pending synchronization');

            const titleRow = db.connection
                .prepare<[number, number], { title: string }>(
                    'SELECT title FROM telegram_chats WHERE chat_id = ? AND message_thread_id = ?;',
                )
                .get(chatId, threadId);
            expect(titleRow?.title).toBe('Clan chat');

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(1);
            expect(sent[0]?.message_thread_id).toBe(threadId);
            expect(String(sent[0]?.text)).toContain('Подключён клан #2PPLQ.');
            expect(String(sent[0]?.text)).toContain(DEFERRED_SYNC_HINT_TEXT);
            expect(String(sent[0]?.text)).toContain('«Игроки»');
            expect(getInlineKeyboard(sent[0])).toEqual([
                [{ text: '⚙️ Настройки', callback_data: 'settings:open:#2PPLQ' }],
            ]);
        });

        it('links a private chat with management preset without calling getChatMember and resolves title fallbacks', async () => {
            const { service, transport, subscriptionRepo, db } = createHarness();

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 1003,
                    chatType: 'private',
                    userId: 1003,
                    firstName: 'Clan',
                    lastName: 'Leader',
                    text: '/link #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 1004,
                    chatType: 'private',
                    userId: 1004,
                    username: 'leader_handle',
                    text: '/link #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 1005,
                    chatType: 'private',
                    userId: 1005,
                    text: '/link #2PPLQ',
                }),
            );

            expect(transport.calls.some((call) => call.method === 'getChatMember')).toBe(false);
            expect(subscriptionRepo.hasSubscription(1003, 0, '#2PPLQ')).toBe(true);
            expect(subscriptionRepo.getSubscription(1003, 0, '#2PPLQ')).toMatchObject({
                categories: {
                    summaries: false,
                    reminders: false,
                    roster: false,
                    discipline: true,
                    system: true,
                },
                mirrorRuleEnabled: false,
                timezoneOffsetHours: 3,
            });

            const getTitle = (chatId: number): string | undefined =>
                db.connection
                    .prepare<[number], { title: string }>(
                        'SELECT title FROM telegram_chats WHERE chat_id = ? AND message_thread_id = 0;',
                    )
                    .get(chatId)?.title;

            expect(getTitle(1003)).toBe('Clan Leader');
            expect(getTitle(1004)).toBe('leader_handle');
            expect(getTitle(1005)).toBe('Telegram-чат');

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(3);
            expect(String(sent[0]?.text)).toContain('Подключён клан #2PPLQ.');
            expect(String(sent[0]?.text)).toContain('«Руководство»');
            expect(String(sent[1]?.text)).toContain('Клан уже отслеживается в других чатах');
            expect(String(sent[1]?.text)).toContain('этот личный чат подключён');
            expect(getInlineKeyboard(sent[0])).toEqual([
                [{ text: '⚙️ Настройки', callback_data: 'settings:open:#2PPLQ' }],
            ]);
        });

        it('fetches clan from CoC API strictly outside SQLite transaction on /link, saves clan metadata and snapshot, replies with name, member count, preset and settings button, and preserves initial sync semantics', async () => {
            const observedInTransaction: boolean[] = [];
            const clanData = makeCompleteClanData({
                tag: '#2PPLQ',
                name: 'Dark <Dragons>',
                membersCount: 42,
                isWarLogPublic: true,
            });
            const getCompleteClanData = vi.fn<ClanLookupApiClient['getCompleteClanData']>();
            const notify = vi.fn();

            const {
                service,
                transport,
                clansRepo,
                subscriptionRepo,
                domainEventsRepo,
                transactionManager,
                db,
            } = createHarness({
                cocApiClient: { getCompleteClanData },
                clanManager: { notify },
            });
            getCompleteClanData.mockImplementation(async () => {
                observedInTransaction.push(db.connection.inTransaction);
                return await Promise.resolve(clanData);
            });

            const chatId = -1001;
            const userId = 42;
            transport.chatMembers.set(memberKey(chatId, userId), 'administrator');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId,
                    chatType: 'supergroup',
                    title: 'Clan chat',
                    userId,
                    text: '/link #2PPLQ',
                }),
            );

            expect(getCompleteClanData).toHaveBeenCalledTimes(1);
            expect(getCompleteClanData).toHaveBeenCalledWith('#2PPLQ', undefined);
            expect(observedInTransaction).toEqual([false]);
            expect(notify).toHaveBeenCalledTimes(1);

            expect(clansRepo.getTrackedClans()).toEqual(['#2PPLQ']);
            expect(clansRepo.getClanNameByTag('#2PPLQ')).toBe('Dark <Dragons>');
            const snapshotRow = db.connection
                .prepare<[string], { members_count: number; is_war_log_public: number }>(
                    'SELECT members_count, is_war_log_public FROM clan_snapshots WHERE clan_tag = ? ORDER BY id DESC LIMIT 1;',
                )
                .get('#2PPLQ');
            expect(snapshotRow).toEqual({ members_count: 42, is_war_log_public: 1 });
            expect(clansRepo.getActiveMemberships('#2PPLQ')).toEqual([]);
            expect(clansRepo.getLatestPlayerSnapshots('#2PPLQ')).toEqual([]);

            // First background ClanInfoService sync must still treat this clan as initial sync (no spurious join events)
            const recorder = new DomainEventRecorder(
                new DomainEventPayloadSerializer(),
                subscriptionRepo,
                domainEventsRepo,
            );
            const clanInfoService = new ClanInfoService(
                clansRepo,
                { getCompleteClanData: vi.fn().mockResolvedValue(clanData) },
                transactionManager,
                recorder,
            );
            const syncResult = await clanInfoService.updateData('#2PPLQ');
            expect(syncResult.successFlag).toBe(true);
            expect(syncResult.events).toEqual([]);

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(1);
            const text = String(sent[0]?.text);
            expect(text).toContain(
                'Подключён клан <b>Dark &lt;Dragons&gt;</b> (#2PPLQ), 42 участника.',
            );
            expect(text).toContain('Пресет по умолчанию: «Игроки»');
            expect(text).not.toContain('🔒');
            expect(text).not.toContain('⏳');
            expect(getInlineKeyboard(sent[0])).toEqual([
                [{ text: '⚙️ Настройки', callback_data: 'settings:open:#2PPLQ' }],
            ]);

            // Clicking the settings entry button opens settings screen with the synchronized clan name immediately
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    updateId: 2,
                    chatId,
                    chatType: 'supergroup',
                    userId,
                    data: 'settings:open:#2PPLQ',
                }),
            );
            const edited = transport.editedMessages();
            expect(edited).toHaveLength(1);
            expect(String(edited[0]?.text)).toContain('Клан: <b>Dark &lt;Dragons&gt;</b> (#2PPLQ)');
        });

        it('includes the exact private war log warning when isWarLogPublic is false', async () => {
            const getCompleteClanData = vi.fn().mockResolvedValue(
                makeCompleteClanData({
                    tag: '#2PPLQ',
                    name: 'Secret Clan',
                    membersCount: 30,
                    isWarLogPublic: false,
                }),
            );

            const { service, transport, db } = createHarness({
                cocApiClient: { getCompleteClanData },
            });

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );

            const snapshotRow = db.connection
                .prepare<[string], { is_war_log_public: number }>(
                    'SELECT is_war_log_public FROM clan_snapshots WHERE clan_tag = ? ORDER BY id DESC LIMIT 1;',
                )
                .get('#2PPLQ');
            expect(snapshotRow).toEqual({ is_war_log_public: 0 });

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(1);
            const text = String(sent[0]?.text);
            expect(text).toContain('Подключён клан <b>Secret Clan</b> (#2PPLQ), 30 участников.');
            expect(text).toContain('Пресет по умолчанию: «Руководство»');
            expect(text).toContain(PRIVATE_WAR_LOG_WARNING_TEXT);
            expect(getInlineKeyboard(sent[0])).toEqual([
                [{ text: '⚙️ Настройки', callback_data: 'settings:open:#2PPLQ' }],
            ]);
        });

        it('rejects /link on CoC API 404 without creating clan, chat, subscription, or notifying ClanManager', async () => {
            const getCompleteClanData = vi
                .fn()
                .mockResolvedValueOnce(null)
                .mockRejectedValueOnce(
                    new CocApiError('HTTP 404', {
                        kind: 'not_found',
                        statusCode: 404,
                        endpoint: '/clans/%23999888',
                    }),
                );
            const notify = vi.fn();

            const { service, transport, clansRepo, subscriptionRepo, db } = createHarness({
                cocApiClient: { getCompleteClanData },
                clanManager: { notify },
            });

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 2,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #999888',
                }),
            );

            expect(getCompleteClanData).toHaveBeenCalledTimes(2);
            expect(notify).not.toHaveBeenCalled();
            expect(clansRepo.getTrackedClans()).toEqual([]);
            expect(subscriptionRepo.getClanTagsForChat(2001, 0)).toEqual([]);
            const clansCount = db.connection
                .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM clans;')
                .get()?.count;
            const chatsCount = db.connection
                .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM telegram_chats;')
                .get()?.count;
            expect(clansCount).toBe(0);
            expect(chatsCount).toBe(0);

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(String(sent[0]?.text)).toContain('Клан #2PPLQ не найден');
            expect(sent[0]?.reply_markup).toBeUndefined();
            expect(String(sent[1]?.text)).toContain('Клан #999888 не найден');
            expect(sent[1]?.reply_markup).toBeUndefined();
        });

        it('falls back to deferred synchronization on CoC API timeout, 5xx, and network errors', async () => {
            const getCompleteClanData = vi
                .fn()
                .mockRejectedValueOnce(
                    new CocApiError('Request timed out', {
                        kind: 'timeout',
                        endpoint: '/clans/%232PPLQ',
                    }),
                )
                .mockRejectedValueOnce(
                    new CocApiError('HTTP 503', {
                        kind: 'server_error',
                        statusCode: 503,
                        endpoint: '/clans/%23999888',
                    }),
                )
                .mockRejectedValueOnce(
                    new CocApiError('ECONNRESET', {
                        kind: 'network',
                        endpoint: '/clans/%23888222',
                    }),
                );
            const notify = vi.fn();

            const { service, transport, clansRepo, subscriptionRepo } = createHarness({
                cocApiClient: { getCompleteClanData },
                clanManager: { notify },
            });

            for (const [index, tag] of ['#2PPLQ', '#999888', '#888222'].entries()) {
                await service.bot.handleUpdate(
                    makeMessageUpdate({
                        updateId: index + 1,
                        chatId: 2001,
                        chatType: 'private',
                        userId: 2001,
                        text: `/link ${tag}`,
                    }),
                );
            }

            expect(getCompleteClanData).toHaveBeenCalledTimes(3);
            expect(notify).toHaveBeenCalledTimes(3);
            expect(clansRepo.getTrackedClans()).toEqual(['#2PPLQ', '#999888', '#888222']);
            expect(subscriptionRepo.getClanTagsForChat(2001, 0)).toEqual([
                '#2PPLQ',
                '#999888',
                '#888222',
            ]);
            expect(clansRepo.getClanNameByTag('#2PPLQ')).toBe('Pending synchronization');

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(3);
            for (const [index, tag] of ['#2PPLQ', '#999888', '#888222'].entries()) {
                expect(String(sent[index]?.text)).toContain(`Подключён клан ${tag}.`);
                expect(String(sent[index]?.text)).toContain(DEFERRED_SYNC_HINT_TEXT);
                expect(String(sent[index]?.text)).toContain('«Руководство»');
                expect(getInlineKeyboard(sent[index])).toEqual([
                    [{ text: '⚙️ Настройки', callback_data: `settings:open:${tag}` }],
                ]);
            }
        });

        it('is idempotent on repeated /link, preserves subscription_id and custom categories, skips CoC API and ClanManager wake, and replies with already-linked status', async () => {
            const getCompleteClanData = vi.fn().mockResolvedValue(
                makeCompleteClanData({
                    tag: '#2PPLQ',
                    name: 'Dark Dragons',
                    membersCount: 45,
                }),
            );
            const notify = vi.fn();

            const { service, transport, subscriptionRepo } = createHarness({
                cocApiClient: { getCompleteClanData },
                clanManager: { notify },
            });

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );
            const firstSubscriptionId = subscriptionRepo.getSubscriptionId(2001, 0, '#2PPLQ');
            expect(firstSubscriptionId).not.toBeNull();

            // Customize categories before repeated /link to prove settings are preserved
            subscriptionRepo.updateSubscriptionCategories(2001, 0, '#2PPLQ', {
                summaries: true,
                reminders: false,
                roster: false,
                discipline: true,
                system: false,
            });

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 2,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );
            const secondSubscription = subscriptionRepo.getSubscription(2001, 0, '#2PPLQ');
            expect(secondSubscription?.subscriptionId).toBe(firstSubscriptionId);
            expect(secondSubscription?.categories).toEqual({
                summaries: true,
                reminders: false,
                roster: false,
                discipline: true,
                system: false,
            });
            expect(getCompleteClanData).toHaveBeenCalledTimes(1);
            expect(notify).toHaveBeenCalledTimes(1);

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(String(sent[1]?.text)).toContain('Клан <b>Dark Dragons</b> (#2PPLQ)');
            expect(String(sent[1]?.text)).toContain('уже подключён в этом личном чате');
            expect(String(sent[1]?.text)).toContain('Текущий пресет: своя настройка.');
            expect(getInlineKeyboard(sent[1])).toEqual([
                [{ text: '⚙️ Настройки', callback_data: 'settings:open:#2PPLQ' }],
            ]);
        });

        it('distinguishes linking a clan already tracked by another chat and reports fresh metadata plus war log warning', async () => {
            const getCompleteClanData = vi.fn().mockResolvedValue(
                makeCompleteClanData({
                    tag: '#2PPLQ',
                    name: 'Shared Clan',
                    membersCount: 48,
                    isWarLogPublic: false,
                }),
            );

            const { service, transport, subscriptionRepo } = createHarness({
                cocApiClient: { getCompleteClanData },
            });
            transport.chatMembers.set(memberKey(-1001, 42), 'administrator');

            // First chat links the clan
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );

            // Second chat (supergroup topic) links the same already-tracked clan
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 2,
                    chatId: -1001,
                    chatType: 'supergroup',
                    title: 'Clan forum',
                    userId: 42,
                    messageThreadId: 15,
                    text: '/link #2PPLQ',
                }),
            );

            expect(getCompleteClanData).toHaveBeenCalledTimes(2);
            expect(subscriptionRepo.hasSubscription(2001, 0, '#2PPLQ')).toBe(true);
            expect(subscriptionRepo.hasSubscription(-1001, 15, '#2PPLQ')).toBe(true);

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(String(sent[0]?.text)).not.toContain('уже отслеживается');
            expect(String(sent[1]?.text)).toContain(
                'Подключён клан <b>Shared Clan</b> (#2PPLQ), 48 участников.',
            );
            expect(String(sent[1]?.text)).toContain(
                'Клан уже отслеживается в других чатах — эта тема подключена к его обновлениям.',
            );
            expect(String(sent[1]?.text)).toContain('Пресет по умолчанию: «Игроки»');
            expect(String(sent[1]?.text)).toContain(PRIVATE_WAR_LOG_WARNING_TEXT);
            expect(getInlineKeyboard(sent[1])).toEqual([
                [{ text: '⚙️ Настройки', callback_data: 'settings:open:#2PPLQ' }],
            ]);
        });

        it('re-enables tracking and refreshes clan metadata when re-linking a previously unlinked clan via CoC API', async () => {
            const getCompleteClanData = vi.fn().mockResolvedValue(
                makeCompleteClanData({
                    tag: '#2PPLQ',
                    name: 'Renamed Clan',
                    membersCount: 35,
                    isWarLogPublic: true,
                }),
            );

            const { service, clansRepo, subscriptionRepo } = createHarness({
                cocApiClient: { getCompleteClanData },
            });

            // Simulate a previously synced and then unlinked clan (tracking_enabled = 0)
            clansRepo.insertMinimalClan('#2PPLQ');
            clansRepo.disableTracking('#2PPLQ');
            expect(clansRepo.getTrackedClans()).toEqual([]);

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );

            expect(clansRepo.getTrackedClans()).toEqual(['#2PPLQ']);
            expect(clansRepo.getClanNameByTag('#2PPLQ')).toBe('Renamed Clan');
            expect(subscriptionRepo.hasSubscription(2001, 0, '#2PPLQ')).toBe(true);
        });

        it('handles concurrent /link race cleanly as already_linked without changing subscription_id', async () => {
            let resolveLookup!: (value: CompleteClanData | null) => void;
            const lookupPromise = new Promise<CompleteClanData | null>((resolve) => {
                resolveLookup = resolve;
            });
            const getCompleteClanData = vi.fn().mockReturnValue(lookupPromise);

            const { service, transport, subscriptionRepo } = createHarness({
                cocApiClient: { getCompleteClanData },
            });

            const first = service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );
            const second = service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 2,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );

            resolveLookup(
                makeCompleteClanData({
                    tag: '#2PPLQ',
                    name: 'Race Clan',
                    membersCount: 25,
                }),
            );
            await Promise.all([first, second]);

            expect(subscriptionRepo.getSubscriptionId(2001, 0, '#2PPLQ')).not.toBeNull();
            const texts = transport.sentMessages().map((m) => String(m.text));
            expect(texts).toHaveLength(2);
            expect(texts.some((t) => t.includes('Подключён клан <b>Race Clan</b>'))).toBe(true);
            expect(texts.some((t) => t.includes('уже подключён'))).toBe(true);
        });

        it('notifies ClanManager strictly after /link transaction commits and skips notification on rejected or failed /link', async () => {
            const observedInTransaction: boolean[] = [];
            const observedTrackedOnNotify: string[][] = [];
            const notify = vi.fn();

            const { service, db, clansRepo, transactionManager, transport } = createHarness({
                clanManager: { notify },
                updateRetry: { baseDelayMs: 0 },
            });
            notify.mockImplementation(() => {
                observedInTransaction.push(db.connection.inTransaction);
                observedTrackedOnNotify.push(clansRepo.getTrackedClans());
            });

            // Rejected /link (invalid tag, non-admin) must not wake ClanManager
            transport.chatMembers.set(memberKey(-1002, 43), 'member');
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 1,
                    chatId: -1002,
                    chatType: 'supergroup',
                    userId: 43,
                    text: '/link #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 2,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #BAD!',
                }),
            );
            expect(notify).not.toHaveBeenCalled();

            // Exhausted failed DB transaction must not wake ClanManager
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('sqlite busy', { sqliteCode: 'SQLITE_BUSY' });
                });
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 3,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );
            txSpy.mockRestore();
            expect(notify).not.toHaveBeenCalled();

            // Successful /link notifies after commit with the new clan already tracked
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 4,
                    chatId: 2001,
                    chatType: 'private',
                    userId: 2001,
                    text: '/link #2PPLQ',
                }),
            );

            expect(notify).toHaveBeenCalledTimes(1);
            expect(observedInTransaction).toEqual([false]);
            expect(observedTrackedOnNotify).toEqual([['#2PPLQ']]);
        });

        it('rejects /link from non-administrator, private chat mismatch, unsupported chat types, invalid args and invalid tags without calling CoC API', async () => {
            const getCompleteClanData = vi.fn();
            const { service, transport, clansRepo } = createHarness({
                cocApiClient: { getCompleteClanData },
            });
            transport.chatMembers.set(memberKey(-1002, 43), 'member');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -1002,
                    chatType: 'group',
                    title: 'Clan chat',
                    userId: 43,
                    messageThreadId: 3,
                    text: '/link #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 3001,
                    chatType: 'private',
                    userId: 9999,
                    text: '/link #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -1008,
                    chatType: 'channel',
                    userId: 47,
                    text: '/link #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -1002,
                    chatType: 'supergroup',
                    userId: 43,
                    messageThreadId: 5,
                    text: '/link',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -1002,
                    chatType: 'supergroup',
                    userId: 43,
                    messageThreadId: 5,
                    text: '/link #INVALID_TAG!',
                }),
            );

            expect(getCompleteClanData).not.toHaveBeenCalled();
            expect(clansRepo.getTrackedClans()).toEqual([]);
            const sent = transport.sentMessages();
            expect(sent).toHaveLength(5);
            expect(String(sent[0]?.text)).toContain('Только администратор');
            expect(sent[0]?.message_thread_id).toBe(3);
            expect(String(sent[1]?.text)).toContain('Только администратор');
            expect(String(sent[2]?.text)).toContain('не поддерживается');
            expect(String(sent[3]?.text)).toContain('Использование: /link #ТЕГ_КЛАНА');
            expect(sent[3]?.message_thread_id).toBe(5);
            expect(String(sent[4]?.text)).toContain('Некорректный тег клана');
            expect(String(sent[4]?.text)).toContain('Например: /link #2PPLQ');
            expect(sent[4]?.message_thread_id).toBe(5);
        });

        it('handles getChatMember API failure, DatabaseError, and malformed message without from', async () => {
            const { service, transport, clansRepo, transactionManager } = createHarness();
            transport.failGetChatMember = true;

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -1007,
                    chatType: 'supergroup',
                    userId: 46,
                    text: '/link #2PPLQ',
                }),
            );

            expect(clansRepo.getTrackedClans()).toEqual([]);
            expect(String(transport.sentMessages()[0]?.text)).toContain('проверить права');

            transport.failGetChatMember = false;
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('simulated db failure');
                });

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 4001,
                    chatType: 'private',
                    userId: 4001,
                    text: '/link #2PPLQ',
                }),
            );
            txSpy.mockRestore();

            expect(String(transport.sentMessages()[1]?.text)).toContain(
                'Не удалось сохранить привязку',
            );

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 4001,
                    chatType: 'private',
                    omitFrom: true,
                    text: '/link #2PPLQ',
                }),
            );
            expect(transport.sentMessages()).toHaveLength(2);
        });
    });

    describe('command: /unlink and subscription generation cancellation', () => {
        it('unlinks last subscription for creator, cleans up telegram_chats and disables tracking without deleting clan row', async () => {
            const { service, transport, clansRepo, subscriptionRepo, db } = createHarness();
            const chatId = -1004;
            const userId = 44;
            const threadId = 9;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, threadId, 'Clan chat');
            subscriptionRepo.subscribeToChat(chatId, threadId, '#2PPLQ', 'players');
            transport.chatMembers.set(memberKey(chatId, userId), 'creator');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId,
                    chatType: 'supergroup',
                    title: 'Clan chat',
                    userId,
                    messageThreadId: threadId,
                    text: '/unlink #2PPLQ',
                }),
            );

            expect(subscriptionRepo.hasSubscription(chatId, threadId, '#2PPLQ')).toBe(false);
            expect(subscriptionRepo.getClanTagsForChat(chatId, threadId)).toEqual([]);
            expect(clansRepo.getTrackedClans()).toEqual([]);
            expect(clansRepo.getClanNameByTag('#2PPLQ')).toBe('Pending synchronization');

            const chatRow = db.connection
                .prepare<[number, number]>(
                    'SELECT 1 FROM telegram_chats WHERE chat_id = ? AND message_thread_id = ?;',
                )
                .get(chatId, threadId);
            expect(chatRow).toBeUndefined();
            expect(String(transport.sentMessages()[0]?.text)).toContain('отвязан');
        });

        it('keeps clan tracking enabled when another subscription remains', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(-1005, 0, 'First chat');
            subscriptionRepo.saveTelegramChat(-1006, 0, 'Second chat');
            subscriptionRepo.subscribeToChat(-1005, 0, '#2PPLQ', 'players');
            subscriptionRepo.subscribeToChat(-1006, 0, '#2PPLQ', 'players');
            transport.chatMembers.set(memberKey(-1005, 45), 'administrator');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -1005,
                    chatType: 'group',
                    userId: 45,
                    text: '/unlink #2PPLQ',
                }),
            );

            expect(subscriptionRepo.hasSubscription(-1005, 0, '#2PPLQ')).toBe(false);
            expect(subscriptionRepo.hasSubscription(-1006, 0, '#2PPLQ')).toBe(true);
            expect(clansRepo.getTrackedClans()).toEqual(['#2PPLQ']);
        });

        it('cancels only pending destinations and pending notifications of the current subscription generation, preserves sent/failed/other scopes, and creates a new generation on re-link', async () => {
            const {
                service,
                transport,
                clansRepo,
                subscriptionRepo,
                domainEventsRepo,
                notificationRepo,
                db,
            } = createHarness();
            const chatId = -1001;
            const otherChatId = 5001;
            const userId = 42;

            clansRepo.insertMinimalClan('#2PPLQ');
            clansRepo.insertMinimalClan('#999888');

            const subscribe = (
                targetChatId: number,
                topic: number,
                tag: string,
                preset: 'players' | 'management' | 'all',
            ): number => {
                subscriptionRepo.saveTelegramChat(targetChatId, topic, 'test chat');
                subscriptionRepo.subscribeToChat(targetChatId, topic, tag, preset);
                const id = subscriptionRepo.getSubscriptionId(targetChatId, topic, tag);
                if (id === null) {
                    throw new Error('Expected subscription_id');
                }
                return id;
            };

            const oldSubscription = subscribe(chatId, 7, '#2PPLQ', 'all');
            const otherTopic = subscribe(chatId, 8, '#2PPLQ', 'players');
            const otherChat = subscribe(otherChatId, 0, '#2PPLQ', 'management');
            const otherClan = subscribe(chatId, 7, '#999888', 'players');

            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: '42',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [
                    {
                        chatId,
                        messageThreadId: 7,
                        category: 'summaries',
                        subscriptionId: oldSubscription,
                    },
                ],
            );
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: '43',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [
                    {
                        chatId,
                        messageThreadId: 7,
                        category: 'summaries',
                        subscriptionId: oldSubscription,
                    },
                    {
                        chatId,
                        messageThreadId: 7,
                        category: 'discipline',
                        subscriptionId: oldSubscription,
                    },
                    {
                        chatId,
                        messageThreadId: 8,
                        category: 'summaries',
                        subscriptionId: otherTopic,
                    },
                    {
                        chatId: otherChatId,
                        messageThreadId: 0,
                        category: 'discipline',
                        subscriptionId: otherChat,
                    },
                ],
            );
            domainEventsRepo.appendEvent(
                {
                    eventType: 'PlayerJoinedClanEvent',
                    eventId: '55',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#999888',
                },
                [{ chatId, messageThreadId: 7, category: 'roster', subscriptionId: otherClan }],
            );

            const destinations = domainEventsRepo.getPendingDestinations(20);
            const findDestination = (eventId: string, subId: number, category?: string): number => {
                const match = destinations.find(
                    (d) =>
                        d.eventId === eventId &&
                        d.subscriptionId === subId &&
                        (category === undefined || d.category === category),
                );
                if (match === undefined) {
                    throw new Error(`Destination not found for ${eventId}/${String(subId)}`);
                }
                return match.destinationId;
            };

            const materializedTarget = findDestination('42', oldSubscription, 'summaries');
            const pendingTargetSummaries = findDestination('43', oldSubscription, 'summaries');
            const pendingTargetDiscipline = findDestination('43', oldSubscription, 'discipline');
            const unaffectedTopic = findDestination('43', otherTopic);
            const unaffectedChat = findDestination('43', otherChat);
            const unaffectedClan = findDestination('55', otherClan);

            expect(
                notificationRepo.enqueueDomainEventIfAbsent(
                    'report',
                    materializedTarget,
                    'pending_report',
                    '42',
                    chatId,
                    7,
                ),
            ).toBe(true);
            expect(
                notificationRepo.enqueueDomainEventIfAbsent(
                    'report',
                    materializedTarget,
                    'sent_report',
                    '42',
                    chatId,
                    7,
                ),
            ).toBe(true);
            expect(
                notificationRepo.enqueueDomainEventIfAbsent(
                    'report',
                    materializedTarget,
                    'failed_report',
                    '42',
                    chatId,
                    7,
                ),
            ).toBe(true);
            domainEventsRepo.markMaterialized(materializedTarget);

            const pendingNotifications = notificationRepo.getPending(10);
            const findNotification = (type: string): number => {
                const match = pendingNotifications.find((n) => n.eventType === type);
                if (match === undefined) {
                    throw new Error(`Notification not found: ${type}`);
                }
                return match.id;
            };

            const pendingNotification = findNotification('pending_report');
            const sentNotification = findNotification('sent_report');
            const failedNotification = findNotification('failed_report');
            expect(notificationRepo.claimForSending(sentNotification, 1_700_000_000)).toBe(true);
            expect(notificationRepo.markAsSent(sentNotification)).toBe(true);
            expect(notificationRepo.claimForSending(failedNotification, 1_700_000_000)).toBe(true);
            expect(notificationRepo.markAsFailed(failedNotification, 'permanent failure')).toBe(
                true,
            );

            transport.chatMembers.set(memberKey(chatId, userId), 'administrator');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 100,
                    chatId,
                    chatType: 'supergroup',
                    title: 'test chat',
                    userId,
                    messageThreadId: 7,
                    text: '/unlink #2PPLQ',
                }),
            );

            expect(rowStatus(db, 'domain_event_destinations', materializedTarget)).toBe(
                'materialized',
            );
            expect(rowStatus(db, 'domain_event_destinations', pendingTargetSummaries)).toBe(
                'cancelled',
            );
            expect(rowStatus(db, 'domain_event_destinations', pendingTargetDiscipline)).toBe(
                'cancelled',
            );
            expect(rowStatus(db, 'notifications', pendingNotification)).toBe('cancelled');
            expect(rowStatus(db, 'notifications', sentNotification)).toBe('sent');
            expect(rowStatus(db, 'notifications', failedNotification)).toBe('failed');
            expect(rowStatus(db, 'domain_event_destinations', unaffectedTopic)).toBe('pending');
            expect(rowStatus(db, 'domain_event_destinations', unaffectedChat)).toBe('pending');
            expect(rowStatus(db, 'domain_event_destinations', unaffectedClan)).toBe('pending');

            // Repeated /unlink is safe and reports missing subscription
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 101,
                    chatId,
                    chatType: 'supergroup',
                    title: 'test chat',
                    userId,
                    messageThreadId: 7,
                    text: '/unlink #2PPLQ',
                }),
            );
            expect(String(transport.sentMessages()[1]?.text)).toContain(
                'Этот чат не привязан к клану #2PPLQ.',
            );

            // Re-linking creates a new subscription_id generation without un-cancelling old work
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 102,
                    chatId,
                    chatType: 'supergroup',
                    title: 'test chat',
                    userId,
                    messageThreadId: 7,
                    text: '/link #2PPLQ',
                }),
            );
            const newSubscription = subscriptionRepo.getSubscriptionId(chatId, 7, '#2PPLQ');
            expect(newSubscription).not.toBeNull();
            expect(newSubscription).not.toBe(oldSubscription);
            expect(rowStatus(db, 'domain_event_destinations', pendingTargetSummaries)).toBe(
                'cancelled',
            );
            expect(rowStatus(db, 'domain_event_destinations', pendingTargetDiscipline)).toBe(
                'cancelled',
            );
            expect(rowStatus(db, 'notifications', pendingNotification)).toBe('cancelled');
        });

        it('rejects /unlink on unsupported chat, invalid args, invalid tag, non-admin, API error and DB error', async () => {
            const { service, transport, transactionManager } = createHarness();
            transport.chatMembers.set(memberKey(-2001, 10), 'member');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -2001,
                    chatType: 'channel',
                    userId: 10,
                    text: '/unlink #2PPLQ',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -2001,
                    chatType: 'group',
                    userId: 10,
                    text: '/unlink',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -2001,
                    chatType: 'group',
                    userId: 10,
                    text: '/unlink #BAD!',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -2001,
                    chatType: 'group',
                    userId: 10,
                    text: '/unlink #2PPLQ',
                }),
            );

            transport.failGetChatMember = true;
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: -2001,
                    chatType: 'group',
                    userId: 10,
                    text: '/unlink #2PPLQ',
                }),
            );
            transport.failGetChatMember = false;

            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('db error');
                });
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 5005,
                    chatType: 'private',
                    userId: 5005,
                    text: '/unlink #2PPLQ',
                }),
            );
            txSpy.mockRestore();

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(6);
            expect(String(sent[0]?.text)).toContain('не поддерживается');
            expect(String(sent[1]?.text)).toContain('Использование: /unlink #ТЕГ_КЛАНА');
            expect(String(sent[2]?.text)).toContain('Некорректный тег клана');
            expect(String(sent[3]?.text)).toContain('Только администратор');
            expect(String(sent[4]?.text)).toContain('проверить права');
            expect(String(sent[5]?.text)).toContain('Не удалось отвязать чат');
        });
    });

    describe('callback navigation: menu, help, clans, guides', () => {
        it('handles menu:start, help:main and clans:link callbacks with answerCallbackQuery first', async () => {
            const { service, transport } = createHarness();

            await service.bot.handleUpdate(makeCallbackUpdate({ data: 'menu:start' }));
            await service.bot.handleUpdate(makeCallbackUpdate({ data: 'help:main' }));
            await service.bot.handleUpdate(makeCallbackUpdate({ data: 'clans:link' }));

            expect(transport.answeredCallbackQueries()).toHaveLength(3);
            expect(transport.calls[0]?.method).toBe('answerCallbackQuery');
            expect(transport.calls[1]?.method).toBe('editMessageText');

            const edited = transport.editedMessages();
            expect(edited).toHaveLength(3);
            expect(String(edited[0]?.text)).toContain('Добро пожаловать');
            expect(getInlineKeyboard(edited[0])[0]?.[0]?.callback_data).toBe('view:war');
            expect(getInlineKeyboard(edited[0])[1]?.[0]?.callback_data).toBe('guides:townhalls');

            expect(String(edited[1]?.text)).toContain('Помощь');
            expect(String(edited[1]?.text)).toContain('/link #ТЕГ_КЛАНА');
            expect(String(edited[1]?.text)).toContain('«Игроки»');
            expect(String(edited[1]?.text)).toContain(SUPERCELL_FAN_CONTENT_DISCLAIMER);
            expect(getInlineKeyboard(edited[1])[0]?.[0]?.callback_data).toBe('menu:start');

            expect(String(edited[2]?.text)).toContain('/link #2PPLQ');
            expect(getInlineKeyboard(edited[2])[0]?.[0]?.callback_data).toBe('menu:start');
        });

        it('handles clans:list for empty, populated (topic-scoped), unsupported chat and DB error', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();

            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list', chatId: 5001, userId: 5001 }),
            );
            expect(String(transport.editedMessages()[0]?.text)).toContain(
                'пока нет подключённых кланов',
            );

            clansRepo.insertMinimalClan('#2PPLQ');
            clansRepo.insertMinimalClan('#999888');
            subscriptionRepo.saveTelegramChat(-3001, 11, 'Topic 11');
            subscriptionRepo.saveTelegramChat(-3001, 12, 'Topic 12');
            subscriptionRepo.subscribeToChat(-3001, 11, '#2PPLQ', 'players');
            subscriptionRepo.subscribeToChat(-3001, 12, '#999888', 'players');

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:list',
                    chatId: -3001,
                    chatType: 'supergroup',
                    userId: 501,
                    messageThreadId: 11,
                }),
            );
            const topicText = String(transport.editedMessages()[1]?.text);
            expect(topicText).toContain('Подключённые кланы:');
            expect(topicText).toContain('• #2PPLQ');
            expect(topicText).not.toContain('#999888');

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:list',
                    chatId: -3002,
                    chatType: 'channel',
                    userId: 501,
                }),
            );
            expect(String(transport.editedMessages()[2]?.text)).toContain('не поддерживается');

            const repoSpy = vi
                .spyOn(subscriptionRepo, 'getSubscriptionSummariesForDestination')
                .mockImplementation(() => {
                    throw new DatabaseError('read failed');
                });
            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list', chatId: 5001, userId: 5001 }),
            );
            repoSpy.mockRestore();
            expect(String(transport.editedMessages()[3]?.text)).toContain(
                'Не удалось загрузить список кланов',
            );
        });

        it('displays clan names, all four tracking statuses, and all four preset labels in My Clans and clan cards without Pending synchronization', async () => {
            const { service, transport, clansRepo, subscriptionRepo, syncOutageRepo } =
                createHarness();
            const chatId = 5100;
            const userId = 5100;

            subscriptionRepo.saveTelegramChat(chatId, 0, 'Leader Private');

            // 1. Pending sync (no snapshot, Pending synchronization) -> players preset
            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.subscribeToChat(chatId, 0, '#2PPLQ', 'players');

            // 2. Tracked (synced name with HTML chars, public war log) -> management preset
            const trackedData = makeCompleteClanData({
                tag: '#999888',
                name: 'Dark <Dragons>',
                isWarLogPublic: true,
            });
            clansRepo.saveClan(trackedData.clan);
            clansRepo.saveClanSnapshot(trackedData.clanSnapshot);
            subscriptionRepo.subscribeToChat(chatId, 0, '#999888', 'management');

            // 3. Private war log (is_war_log_public = 0, plus a recovered outage that must not trigger outage status) -> all preset
            const privateData = makeCompleteClanData({
                tag: '#888222',
                name: 'Secret Clan',
                isWarLogPublic: false,
            });
            clansRepo.saveClan(privateData.clan);
            clansRepo.saveClanSnapshot(privateData.clanSnapshot);
            const recoveredOutage = syncOutageRepo.recordFailure('#888222', 'ClanInfoService');
            syncOutageRepo.markRecovered(recoveredOutage.id);
            subscriptionRepo.subscribeToChat(chatId, 0, '#888222', 'all');

            // 4. Sync outage (active open outage takes priority even over private war log) -> custom categories
            const outageData = makeCompleteClanData({
                tag: '#777111',
                name: 'Outage Clan',
                isWarLogPublic: false,
            });
            clansRepo.saveClan(outageData.clan);
            clansRepo.saveClanSnapshot(outageData.clanSnapshot);
            syncOutageRepo.recordFailure('#777111', 'ClanwarService');
            subscriptionRepo.subscribeToChat(chatId, 0, '#777111', {
                categories: {
                    summaries: true,
                    reminders: false,
                    roster: false,
                    discipline: false,
                    system: false,
                },
            });

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-statuses',
                    data: 'clans:list',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );

            const listEdit = transport.editedMessages()[0];
            const listText = String(listEdit?.text);
            expect(listText).toContain('• #2PPLQ\n  ⏳ ожидает синхронизации · Пресет: Игроки');
            expect(listText).not.toContain(PENDING_CLAN_SYNC_NAME);
            expect(listText).toContain(
                '• <b>Dark &lt;Dragons&gt;</b> (#999888)\n  ✅ отслеживается · Пресет: Руководство',
            );
            expect(listText).toContain(
                '• <b>Secret Clan</b> (#888222)\n  🔒 журнал войн закрыт · Пресет: Всё вместе',
            );
            expect(listText).toContain(
                '• <b>Outage Clan</b> (#777111)\n  ⚠️ сбой синхронизации · Пресет: своя настройка',
            );

            const listKb = getInlineKeyboard(listEdit);
            expect(listKb).toEqual([
                [{ text: '⏳ #2PPLQ', callback_data: 'clans:card:#2PPLQ' }],
                [{ text: '✅ Dark <Dragons> (#999888)', callback_data: 'clans:card:#999888' }],
                [{ text: '🔒 Secret Clan (#888222)', callback_data: 'clans:card:#888222' }],
                [{ text: '⚠️ Outage Clan (#777111)', callback_data: 'clans:card:#777111' }],
                [{ text: '🏠 В главное меню', callback_data: 'menu:start' }],
            ]);

            // Click clan card -> shows details, Settings button (opens settings screen), Disconnect button, Back button
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-card',
                    data: 'clans:card:#999888',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            const cardEdit = transport.editedMessages()[1];
            const cardText = String(cardEdit?.text);
            expect(cardText).toContain('Клан: <b>Dark &lt;Dragons&gt;</b> (#999888)');
            expect(cardText).toContain('Статус: ✅ отслеживается');
            expect(cardText).toContain('Пресет: Руководство');
            expect(getInlineKeyboard(cardEdit)).toEqual([
                [{ text: '⚙️ Настройки', callback_data: 'settings:open:#999888' }],
                [{ text: '❌ Отключить', callback_data: 'clans:unlink_ask:#999888:c:1' }],
                [{ text: '⬅️ Назад', callback_data: 'clans:list' }],
            ]);

            // Clicking Settings button on the card opens the #89 settings screen
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-card-settings',
                    data: 'settings:open:#999888',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(String(transport.editedMessages()[2]?.text)).toContain('Настройки подписки');
            expect(String(transport.editedMessages()[2]?.text)).toContain(
                'Клан: <b>Dark &lt;Dragons&gt;</b> (#999888)',
            );
        });

        it('paginates My Clans and Unlink menus by 5 clans per page for 0, 5, 6 and 11 clans with <= 64 byte callbacks', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();
            const chatId = 5200;
            const userId = 5200;
            const tags = [
                '#2PP0',
                '#2PP2',
                '#2PP8',
                '#2PP9',
                '#2PPP',
                '#2PPY',
                '#2PPL',
                '#2PPQ',
                '#2PPG',
                '#2PPR',
                '#2PPJ',
            ];

            const seedCount = (count: number): void => {
                subscriptionRepo.saveTelegramChat(chatId, 0, 'Pagination Chat');
                for (const [idx, tag] of tags.slice(0, count).entries()) {
                    if (!subscriptionRepo.hasSubscription(chatId, 0, tag)) {
                        const data = makeCompleteClanData({
                            tag,
                            name: `Clan ${String(idx + 1)}`,
                            isWarLogPublic: true,
                        });
                        clansRepo.saveClan(data.clan);
                        clansRepo.saveClanSnapshot(data.clanSnapshot);
                        subscriptionRepo.subscribeToChat(chatId, 0, tag, 'players');
                    }
                }
            };

            const assertCallbackSizes = (payload: Record<string, unknown> | undefined): void => {
                for (const row of getInlineKeyboard(payload)) {
                    for (const button of row) {
                        expect(Buffer.byteLength(button.callback_data, 'utf8')).toBeLessThanOrEqual(
                            MAX_CALLBACK_DATA_BYTES,
                        );
                    }
                }
            };

            // 0 clans -> empty state, no pagination row
            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list', chatId, chatType: 'private', userId }),
            );
            expect(String(transport.editedMessages().at(-1)?.text)).toContain(
                'пока нет подключённых кланов',
            );
            expect(getInlineKeyboard(transport.editedMessages().at(-1))).toHaveLength(1);

            // 5 clans -> single page, 5 buttons + main menu, no pagination row
            seedCount(5);
            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list', chatId, chatType: 'private', userId }),
            );
            const fiveList = transport.editedMessages().at(-1);
            expect(String(fiveList?.text)).not.toContain('(страница');
            expect(getInlineKeyboard(fiveList)).toHaveLength(6);
            assertCallbackSizes(fiveList);

            // 6 clans -> 2 pages (5 + 1) in both My Clans and Unlink menus
            seedCount(6);
            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list', chatId, chatType: 'private', userId }),
            );
            const sixListP1 = transport.editedMessages().at(-1);
            expect(String(sixListP1?.text)).toContain('(страница 1 из 2)');
            expect(getInlineKeyboard(sixListP1)).toHaveLength(7);
            expect(getInlineKeyboard(sixListP1)[5]).toEqual([
                { text: 'След. ➡️', callback_data: 'clans:list:2' },
            ]);
            assertCallbackSizes(sixListP1);

            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list:2', chatId, chatType: 'private', userId }),
            );
            const sixListP2 = transport.editedMessages().at(-1);
            expect(String(sixListP2?.text)).toContain('(страница 2 из 2)');
            expect(String(sixListP2?.text)).toContain('#2PPY');
            expect(String(sixListP2?.text)).not.toContain('#2PPP');
            expect(getInlineKeyboard(sixListP2)[1]).toEqual([
                { text: '⬅️ Пред.', callback_data: 'clans:list' },
            ]);
            assertCallbackSizes(sixListP2);

            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:unlink', chatId, chatType: 'private', userId }),
            );
            const sixUnlinkP1 = transport.editedMessages().at(-1);
            expect(String(sixUnlinkP1?.text)).toContain('(страница 1 из 2)');
            expect(getInlineKeyboard(sixUnlinkP1)[5]).toEqual([
                { text: 'След. ➡️', callback_data: 'clans:unlink_list:2' },
            ]);
            assertCallbackSizes(sixUnlinkP1);

            // 11 clans -> 3 pages (5 + 5 + 1), page 2 has both prev and next, out-of-range page clamps to 3
            seedCount(11);
            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list:2', chatId, chatType: 'private', userId }),
            );
            const elevenListP2 = transport.editedMessages().at(-1);
            expect(String(elevenListP2?.text)).toContain('(страница 2 из 3)');
            expect(String(elevenListP2?.text)).toContain('#2PPY');
            expect(String(elevenListP2?.text)).toContain('#2PPR');
            expect(String(elevenListP2?.text)).not.toContain('#2PPP');
            expect(String(elevenListP2?.text)).not.toContain('#2PPJ');
            expect(getInlineKeyboard(elevenListP2)[5]).toEqual([
                { text: '⬅️ Пред.', callback_data: 'clans:list' },
                { text: 'След. ➡️', callback_data: 'clans:list:3' },
            ]);
            assertCallbackSizes(elevenListP2);

            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'clans:list:99', chatId, chatType: 'private', userId }),
            );
            const elevenListClamped = transport.editedMessages().at(-1);
            expect(String(elevenListClamped?.text)).toContain('(страница 3 из 3)');
            expect(String(elevenListClamped?.text)).toContain('#2PPJ');
            expect(getInlineKeyboard(elevenListClamped)).toHaveLength(3);
            assertCallbackSizes(elevenListClamped);

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_list:3',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            const elevenUnlinkP3 = transport.editedMessages().at(-1);
            expect(String(elevenUnlinkP3?.text)).toContain('(страница 3 из 3)');
            expect(getInlineKeyboard(elevenUnlinkP3)[0]?.[0]).toEqual({
                text: '❌ Clan 11 (#2PPJ)',
                callback_data: 'clans:unlink_ask:#2PPJ:u:3',
            });
            expect(getInlineKeyboard(elevenUnlinkP3)[1]).toEqual([
                { text: '⬅️ Пред.', callback_data: 'clans:unlink_list:2' },
            ]);
            assertCallbackSizes(elevenUnlinkP3);

            // Opening card on page 2 -> Disconnect -> Cancel returns to card with Back still pointing to page 2
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:card:#2PPY:2',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(getInlineKeyboard(transport.editedMessages().at(-1))[2]?.[0]).toEqual({
                text: '⬅️ Назад',
                callback_data: 'clans:list:2',
            });
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_ask:#2PPY:c:2',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            const confirmEdit = transport.editedMessages().at(-1);
            expect(String(confirmEdit?.text)).toContain(
                'Отключить клан <b>Clan 6</b> (#2PPY) от этого личного чата?',
            );
            expect(getInlineKeyboard(confirmEdit)).toEqual([
                [
                    { text: 'Да, отключить', callback_data: 'clans:unlink_confirm:#2PPY:c:2' },
                    { text: 'Отмена', callback_data: 'clans:unlink_cancel:#2PPY:c:2' },
                ],
            ]);
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPY')).toBe(true);

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_cancel:#2PPY:c:2',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            const restoredCard = transport.editedMessages().at(-1);
            expect(String(restoredCard?.text)).toContain('Карточка клана');
            expect(String(restoredCard?.text)).toContain('#2PPY');
            expect(getInlineKeyboard(restoredCard)[2]?.[0]).toEqual({
                text: '⬅️ Назад',
                callback_data: 'clans:list:2',
            });
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPY')).toBe(true);
        });

        it('isolates My Clans list, clan cards, and unlink confirmation across forum topics of the same supergroup', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();
            const chatId = -5300;
            const adminId = 5301;
            const topicA = 101;
            const topicB = 202;

            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');

            const clanA = makeCompleteClanData({ tag: '#2PP0L', name: 'Topic A Clan' });
            const clanShared = makeCompleteClanData({ tag: '#2PP0Q', name: 'Shared Clan' });
            clansRepo.saveClan(clanA.clan);
            clansRepo.saveClanSnapshot(clanA.clanSnapshot);
            clansRepo.saveClan(clanShared.clan);
            clansRepo.saveClanSnapshot(clanShared.clanSnapshot);

            subscriptionRepo.saveTelegramChat(chatId, topicA, 'Topic A');
            subscriptionRepo.saveTelegramChat(chatId, topicB, 'Topic B');
            subscriptionRepo.subscribeToChat(chatId, topicA, '#2PP0L', 'players');
            subscriptionRepo.subscribeToChat(chatId, topicA, '#2PP0Q', 'management');
            subscriptionRepo.subscribeToChat(chatId, topicB, '#2PP0Q', 'all');

            // Topic B sees only #2PP0Q with preset "Всё вместе"
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:list',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicB,
                }),
            );
            const topicBList = String(transport.editedMessages()[0]?.text);
            expect(topicBList).toContain('Shared Clan');
            expect(topicBList).toContain('Пресет: Всё вместе');
            expect(topicBList).not.toContain('#2PP0L');

            // Trying to open Topic A's clan card from Topic B is rejected via personal alert
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-cross-topic-card',
                    data: 'clans:card:#2PP0L',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicB,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(1);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-cross-topic-card',
                text: 'Этот чат не привязан к клану #2PP0L.',
                show_alert: true,
            });

            // Unlinking #2PP0Q from Topic A asks confirmation mentioning "этой темы" and leaves Topic B intact
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_ask:#2PP0Q:c:1',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(String(transport.editedMessages()[1]?.text)).toContain(
                'Отключить клан <b>Shared Clan</b> (#2PP0Q) от этой темы?',
            );
            expect(subscriptionRepo.hasSubscription(chatId, topicA, '#2PP0Q')).toBe(true);

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_confirm:#2PP0Q:c:1',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(subscriptionRepo.hasSubscription(chatId, topicA, '#2PP0Q')).toBe(false);
            expect(subscriptionRepo.hasSubscription(chatId, topicB, '#2PP0Q')).toBe(true);
            expect(clansRepo.getTrackedClans()).toContain('#2PP0Q');
        });

        it('shows data freshness to all users and delivery health only when system category is enabled, isolated by forum topic', async () => {
            const nowSec = 1_750_000_000;
            const clock = new FakeClock(nowSec * 1000);
            const {
                service,
                transport,
                db,
                clansRepo,
                subscriptionRepo,
                domainEventsRepo,
                notificationRepo,
            } = createHarness({ clock });

            const chatId = -7400;
            const topicA = 101;
            const topicB = 202;
            const adminId = 7401;
            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');

            // 1) Clan with fresh snapshot (12 min ago) subscribed with players preset (system = false)
            const freshClan = makeCompleteClanData({ tag: '#2PP0P', name: 'Fresh Clan' });
            clansRepo.saveClan(freshClan.clan);
            clansRepo.saveClanSnapshot(freshClan.clanSnapshot);
            db.connection
                .prepare(`UPDATE clan_snapshots SET created_at = ? WHERE clan_tag = '#2PP0P';`)
                .run(nowSec - 12 * 60);

            // 2) Clan with stale snapshot (2h 10m ago) subscribed with management preset (system = true)
            const staleClan = makeCompleteClanData({ tag: '#2PP0Y', name: 'Stale Clan' });
            clansRepo.saveClan(staleClan.clan);
            clansRepo.saveClanSnapshot(staleClan.clanSnapshot);
            db.connection
                .prepare(`UPDATE clan_snapshots SET created_at = ? WHERE clan_tag = '#2PP0Y';`)
                .run(nowSec - (2 * 3600 + 10 * 60));

            // 3) Clan without any snapshot yet
            clansRepo.insertMinimalClan('#2PP0G');

            subscriptionRepo.saveTelegramChat(chatId, topicA, 'Forum Topic A');
            subscriptionRepo.saveTelegramChat(chatId, topicB, 'Forum Topic B');
            subscriptionRepo.subscribeToChat(chatId, topicA, '#2PP0P', 'players');
            subscriptionRepo.subscribeToChat(chatId, topicA, '#2PP0Y', 'management');
            subscriptionRepo.subscribeToChat(chatId, topicA, '#2PP0G', 'players');
            subscriptionRepo.subscribeToChat(chatId, topicB, '#2PP0Y', 'management');

            const topicBSubId = subscriptionRepo.getSubscriptionId(chatId, topicB, '#2PP0Y');
            const topicASubId = subscriptionRepo.getSubscriptionId(chatId, topicA, '#2PP0Y');
            expect(topicASubId).not.toBeNull();
            expect(topicBSubId).not.toBeNull();
            if (topicASubId === null || topicBSubId === null) {
                throw new Error('Expected subscription IDs');
            }

            // Seed failed + delayed pending notifications in Topic A only
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'evt-fail-a',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PP0Y',
                },
                [
                    {
                        chatId,
                        messageThreadId: topicA,
                        category: 'summaries',
                        subscriptionId: topicASubId,
                    },
                ],
            );
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'evt-delay-a',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PP0Y',
                },
                [
                    {
                        chatId,
                        messageThreadId: topicA,
                        category: 'summaries',
                        subscriptionId: topicASubId,
                    },
                ],
            );
            const dests = domainEventsRepo.getPendingDestinations(10);
            const failDest = dests.find((d) => d.eventId === 'evt-fail-a');
            const delayDest = dests.find((d) => d.eventId === 'evt-delay-a');
            if (failDest === undefined || delayDest === undefined) {
                throw new Error('Expected destinations');
            }

            notificationRepo.enqueueDomainEventIfAbsent(
                'Failed msg',
                failDest.destinationId,
                'war_ended',
                'evt-fail-a',
                chatId,
                topicA,
            );
            db.connection
                .prepare(
                    `UPDATE notifications SET status = 'failed', attempts = 4 WHERE event_id = 'evt-fail-a';`,
                )
                .run();

            notificationRepo.enqueueDomainEventIfAbsent(
                'Delayed msg',
                delayDest.destinationId,
                'war_ended',
                'evt-delay-a',
                chatId,
                topicA,
            );
            db.connection
                .prepare(
                    `UPDATE notifications SET created_at = ?, next_attempt_at = ?, attempts = 1 WHERE event_id = 'evt-delay-a';`,
                )
                .run(nowSec - 60, nowSec + 120);

            // Card A in Topic A (players preset, system = false): shows freshness, hides delivery errors
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-card-players',
                    data: 'clans:card:#2PP0P',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            const playersCardText = String(transport.editedMessages().at(-1)?.text);
            expect(playersCardText).toContain('Обновлено: 12 мин назад');
            expect(playersCardText).not.toContain('данные могли устареть');
            expect(playersCardText).not.toContain('Доставка:');

            // Card C in Topic A (no snapshot, system = false): shows "Обновлено: нет данных", hides delivery
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-card-nosnap',
                    data: 'clans:card:#2PP0G',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            const noSnapCardText = String(transport.editedMessages().at(-1)?.text);
            expect(noSnapCardText).toContain('Обновлено: нет данных');
            expect(noSnapCardText).not.toContain('Доставка:');

            // Card B in Topic A (management preset, system = true): shows stale warning + delivery issues
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-card-mgmt-a',
                    data: 'clans:card:#2PP0Y',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            const mgmtCardAText = String(transport.editedMessages().at(-1)?.text);
            expect(mgmtCardAText).toContain('Обновлено: 2 ч 10 мин назад');
            expect(mgmtCardAText).toContain(
                '⚠️ данные могли устареть — возможен сбой синхронизации',
            );
            expect(mgmtCardAText).toContain(
                'Доставка: ⚠️ ошибок доставки: 1, в очереди с задержкой: 1',
            );

            // Card B in Topic B (management preset, system = true, no issues in Topic B): isolated -> "без ошибок"
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-card-mgmt-b',
                    data: 'clans:card:#2PP0Y',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicB,
                }),
            );
            const mgmtCardBText = String(transport.editedMessages().at(-1)?.text);
            expect(mgmtCardBText).toContain('Обновлено: 2 ч 10 мин назад');
            expect(mgmtCardBText).toContain('Доставка: ✅ без ошибок');

            // Cancelling unlink from Card B in Topic A restores card with freshness and delivery health
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-card-unlink-cancel',
                    data: 'clans:unlink_cancel:#2PP0Y:c:1',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            const restoredCardText = String(transport.editedMessages().at(-1)?.text);
            expect(restoredCardText).toContain('Обновлено: 2 ч 10 мин назад');
            expect(restoredCardText).toContain(
                'Доставка: ⚠️ ошибок доставки: 1, в очереди с задержкой: 1',
            );
        });

        it('handles clans:unlink list, confirmation/cancel, clan removal, repeat click, non-admin and API/DB errors', async () => {
            const {
                service,
                transport,
                clansRepo,
                subscriptionRepo,
                domainEventsRepo,
                notificationRepo,
                transactionManager,
                db,
            } = createHarness();
            const chatId = -4001;
            const adminId = 77;
            const memberId = 88;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, 0, 'Clan group');
            subscriptionRepo.subscribeToChat(chatId, 0, '#2PPLQ', 'players');
            const subId = subscriptionRepo.getSubscriptionId(chatId, 0, '#2PPLQ');
            expect(subId).not.toBeNull();
            if (subId === null) {
                throw new Error('Expected subscription_id');
            }

            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: '701',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [{ chatId, messageThreadId: 0, category: 'summaries', subscriptionId: subId }],
            );
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: '702',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [{ chatId, messageThreadId: 0, category: 'summaries', subscriptionId: subId }],
            );
            const dests = domainEventsRepo.getPendingDestinations(10);
            const materializedDest = dests.find((d) => d.eventId === '701');
            const pendingDest = dests.find((d) => d.eventId === '702');
            expect(materializedDest).toBeDefined();
            expect(pendingDest).toBeDefined();
            if (materializedDest === undefined || pendingDest === undefined) {
                throw new Error('Expected seeded destinations');
            }

            notificationRepo.enqueueDomainEventIfAbsent(
                'pending msg',
                materializedDest.destinationId,
                'war_ended',
                '701',
                chatId,
                0,
            );
            notificationRepo.enqueueDomainEventIfAbsent(
                'sent msg',
                materializedDest.destinationId,
                'war_comparison',
                '701',
                chatId,
                0,
            );
            domainEventsRepo.markMaterialized(materializedDest.destinationId);

            const queued = notificationRepo.getPending(10);
            const pendingNotif = queued.find((n) => n.eventType === 'war_ended');
            const sentNotif = queued.find((n) => n.eventType === 'war_comparison');
            if (pendingNotif === undefined || sentNotif === undefined) {
                throw new Error('Expected seeded notifications');
            }
            expect(notificationRepo.claimForSending(sentNotif.id, 1_700_000_000)).toBe(true);
            expect(notificationRepo.markAsSent(sentNotif.id)).toBe(true);

            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');
            transport.chatMembers.set(memberKey(chatId, memberId), 'member');

            // Non-admin is rejected via personal alert without overwriting the shared menu
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'non-admin-unlink',
                    data: 'clans:unlink',
                    chatId,
                    chatType: 'group',
                    userId: memberId,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(0);
            expect(transport.answeredCallbackQueries()).toEqual([
                {
                    callback_query_id: 'non-admin-unlink',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
            ]);

            // Admin sees informative list of linked clans
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'admin-unlink-list',
                    data: 'clans:unlink',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            expect(String(transport.editedMessages()[0]?.text)).toContain(
                'Выберите клан для отключения:',
            );
            expect(String(transport.editedMessages()[0]?.text)).toContain(
                '⏳ ожидает синхронизации · Пресет: Игроки',
            );
            expect(getInlineKeyboard(transport.editedMessages()[0])[0]?.[0]).toEqual({
                text: '❌ #2PPLQ',
                callback_data: 'clans:unlink_ask:#2PPLQ:u:1',
            });
            expect(transport.answeredCallbackQueries()[1]).toEqual({
                callback_query_id: 'admin-unlink-list',
            });

            // Admin clicks clan to disconnect -> bot asks for confirmation without unlinking yet
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_ask:#2PPLQ:u:1',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPLQ')).toBe(true);
            expect(String(transport.editedMessages()[1]?.text)).toContain(
                'Отключить клан #2PPLQ от этого чата?',
            );
            expect(getInlineKeyboard(transport.editedMessages()[1])).toEqual([
                [
                    { text: 'Да, отключить', callback_data: 'clans:unlink_confirm:#2PPLQ:u:1' },
                    { text: 'Отмена', callback_data: 'clans:unlink_cancel:#2PPLQ:u:1' },
                ],
            ]);

            // Admin clicks Cancel -> returns to unlink list without disconnecting
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_cancel:#2PPLQ:u:1',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPLQ')).toBe(true);
            expect(String(transport.editedMessages()[2]?.text)).toContain(
                'Выберите клан для отключения:',
            );

            // Admin confirms disconnect -> removes subscription and cancels pending destinations/notifications
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_confirm:#2PPLQ:u:1',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPLQ')).toBe(false);
            expect(clansRepo.getTrackedClans()).toEqual([]);
            expect(rowStatus(db, 'domain_event_destinations', pendingDest.destinationId)).toBe(
                'cancelled',
            );
            expect(rowStatus(db, 'notifications', pendingNotif.id)).toBe('cancelled');
            expect(rowStatus(db, 'notifications', sentNotif.id)).toBe('sent');
            expect(String(transport.editedMessages()[3]?.text)).toContain(
                'Готово! Клан #2PPLQ отключён.',
            );

            // Clicking the same stale confirm button again reports not linked
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_confirm:#2PPLQ:u:1',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            expect(String(transport.editedMessages()[4]?.text)).toContain(
                'Этот чат не привязан к клану #2PPLQ.',
            );

            // Empty list state after unlink
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            expect(transport.editedMessages()[5]?.text).toBe(
                'В этом чате нет подключённых кланов.',
            );

            // Unsupported chat type
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink',
                    chatId: -4002,
                    chatType: 'channel',
                    userId: adminId,
                }),
            );
            expect(String(transport.editedMessages()[6]?.text)).toContain('не поддерживается');

            // getChatMember error responds via personal alert without overwriting the shared menu
            const editsBeforePermissionError = transport.editedMessages().length;
            transport.failGetChatMember = true;
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'perm-check-error',
                    data: 'clans:unlink',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            transport.failGetChatMember = false;
            expect(transport.editedMessages()).toHaveLength(editsBeforePermissionError);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'perm-check-error',
                text: 'Не удалось проверить права пользователя. Попробуйте ещё раз позже.',
                show_alert: true,
            });

            // DB error during inline unlink confirm
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('unlink failed');
                });
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'clans:unlink_confirm:#2PPLQ:u:1',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            txSpy.mockRestore();
            expect(String(transport.editedMessages()[7]?.text)).toContain(
                'Не удалось отключить клан',
            );
        });

        it('keeps shared group inline menu intact on repeated non-admin, owner-mismatch and permission-error unlink callbacks', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();
            const chatId = -4100;
            const adminId = 700;
            const memberId = 701;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, 15, 'Forum clan chat');
            subscriptionRepo.subscribeToChat(chatId, 15, '#2PPLQ', 'players');
            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');
            transport.chatMembers.set(memberKey(chatId, memberId), 'member');

            // Repeated non-admin clicks on all unlink callbacks (list, paginate, ask, confirm, cancel)
            for (const [queryId, data] of [
                ['q-member-1', 'clans:unlink'],
                ['q-member-2', 'clans:unlink:#2PPLQ'],
                ['q-member-3', 'clans:unlink_list:2'],
                ['q-member-4', 'clans:unlink_ask:#2PPLQ:c:1'],
                ['q-member-5', 'clans:unlink_confirm:#2PPLQ:c:1'],
                ['q-member-6', 'clans:unlink_cancel:#2PPLQ:c:1'],
            ] as const) {
                await service.bot.handleUpdate(
                    makeCallbackUpdate({
                        queryId,
                        data,
                        chatId,
                        chatType: 'supergroup',
                        userId: memberId,
                        messageThreadId: 15,
                    }),
                );
            }

            // Private chat owner mismatch on unlink confirm
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-priv-mismatch',
                    data: 'clans:unlink_confirm:#2PPLQ:c:1',
                    chatId: 8888,
                    chatType: 'private',
                    userId: 9999,
                }),
            );

            // Permission check API error on unlink confirm
            transport.failGetChatMember = true;
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-perm-err',
                    data: 'clans:unlink_confirm:#2PPLQ:c:1',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: 15,
                }),
            );
            transport.failGetChatMember = false;

            // Failure in answerCallbackQuery during denial does not throw or overwrite the menu
            transport.failAnswerCallbackQuery = true;
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-member-fail-answer',
                    data: 'clans:unlink',
                    chatId,
                    chatType: 'supergroup',
                    userId: memberId,
                    messageThreadId: 15,
                }),
            );
            transport.failAnswerCallbackQuery = false;

            expect(transport.editedMessages()).toHaveLength(0);
            expect(transport.sentMessages()).toHaveLength(0);
            expect(subscriptionRepo.hasSubscription(chatId, 15, '#2PPLQ')).toBe(true);
            expect(transport.answeredCallbackQueries()).toEqual([
                {
                    callback_query_id: 'q-member-1',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-member-2',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-member-3',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-member-4',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-member-5',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-member-6',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-priv-mismatch',
                    text: 'Только владелец чата может управлять подключениями кланов.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-perm-err',
                    text: 'Не удалось проверить права пользователя. Попробуйте ещё раз позже.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-member-fail-answer',
                    text: 'Только администратор группы может управлять подключениями кланов.',
                    show_alert: true,
                },
            ]);

            // Admin can still use the untouched menu right after
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-admin-ok',
                    data: 'clans:unlink',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: 15,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(1);
            expect(String(transport.editedMessages()[0]?.text)).toContain(
                'Выберите клан для отключения:',
            );
            expect(transport.answeredCallbackQueries()).toHaveLength(10);
            expect(transport.answeredCallbackQueries()[9]).toEqual({
                callback_query_id: 'q-admin-ok',
            });
        });

        it('opens settings screen, applies all 3 presets, toggles categories to custom, and blocks disabling last category', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();
            const chatId = 6001;
            const userId = 6001;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, 0, 'Leader Private');
            subscriptionRepo.subscribeToChat(chatId, 0, '#2PPLQ', 'management');
            const initialSubId = subscriptionRepo.getSubscriptionId(chatId, 0, '#2PPLQ');
            expect(initialSubId).not.toBeNull();

            // Open before clan sync: Pending synchronization placeholder is hidden, no getChatMember in private chat
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-open-unsynced',
                    data: 'settings:open:#2PPLQ',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(transport.calls.some((call) => call.method === 'getChatMember')).toBe(false);
            const openEdit = transport.editedMessages()[0];
            expect(String(openEdit?.text)).toContain('Клан: #2PPLQ');
            expect(String(openEdit?.text)).not.toContain('Pending synchronization');
            expect(String(openEdit?.text)).toContain('Пресет: Руководство');
            expect(String(openEdit?.text)).toContain('Первая атака не по зеркалу: выкл');
            expect(String(openEdit?.text)).toContain('Часовой пояс: UTC+3');
            const openKeyboard = getInlineKeyboard(openEdit);
            expect(openKeyboard).toHaveLength(9);
            expect(openKeyboard[0]?.map((b) => b.text)).toEqual([
                'Игроки',
                'Руководство',
                'Всё вместе',
            ]);
            expect(openKeyboard[1]?.[0]?.text).toBe('▫️ Итоги и сравнения');
            expect(openKeyboard[4]?.[0]?.text).toBe('✅ Дисциплина и аналитика');
            expect(openKeyboard[5]?.[0]?.text).toBe('✅ Системные оповещения');
            expect(openKeyboard[6]?.[0]).toEqual({
                text: '▫️ Первая атака не по зеркалу',
                callback_data: 'settings:mirror:#2PPLQ',
            });
            expect(openKeyboard[7]?.[0]).toEqual({
                text: '🕒 Часовой пояс: UTC+3',
                callback_data: 'settings:tz:#2PPLQ',
            });
            expect(openKeyboard[8]?.[0]).toEqual({ text: '⬅️ Назад', callback_data: 'clans:list' });

            // Sync clan name (including HTML chars) and apply all 3 presets
            clansRepo.saveClan({
                tag: '#2PPLQ',
                name: 'Dark <Dragons>',
                description: 'desc',
                locationId: 0,
                locationName: '',
                chatLanguageId: 0,
                chatLanguage: '',
                isFamilyFriendly: true,
            });

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-preset-players',
                    data: 'settings:preset:#2PPLQ:players',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(subscriptionRepo.getSubscription(chatId, 0, '#2PPLQ')?.categories).toEqual({
                summaries: true,
                reminders: true,
                roster: true,
                discipline: false,
                system: false,
            });
            expect(String(transport.editedMessages()[1]?.text)).toContain(
                'Клан: <b>Dark &lt;Dragons&gt;</b> (#2PPLQ)',
            );
            expect(String(transport.editedMessages()[1]?.text)).toContain('Пресет: Игроки');

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-preset-all',
                    data: 'settings:preset:#2PPLQ:all',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(subscriptionRepo.getSubscription(chatId, 0, '#2PPLQ')?.categories).toEqual({
                summaries: true,
                reminders: true,
                roster: true,
                discipline: true,
                system: true,
            });
            expect(String(transport.editedMessages()[2]?.text)).toContain('Пресет: Всё вместе');

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-preset-management',
                    data: 'settings:preset:#2PPLQ:management',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(subscriptionRepo.getSubscription(chatId, 0, '#2PPLQ')?.categories).toEqual({
                summaries: false,
                reminders: false,
                roster: false,
                discipline: true,
                system: true,
            });
            expect(String(transport.editedMessages()[3]?.text)).toContain('Пресет: Руководство');

            // Disable system -> only discipline remains -> custom preset status
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-toggle-system-off',
                    data: 'settings:category:#2PPLQ:system',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(subscriptionRepo.getSubscription(chatId, 0, '#2PPLQ')?.categories).toEqual({
                summaries: false,
                reminders: false,
                roster: false,
                discipline: true,
                system: false,
            });
            const customEdit = transport.editedMessages()[4];
            expect(String(customEdit?.text)).toContain('Пресет: своя настройка');
            expect(getInlineKeyboard(customEdit)[4]?.[0]?.text).toBe('✅ Дисциплина и аналитика');
            expect(getInlineKeyboard(customEdit)[5]?.[0]?.text).toBe('▫️ Системные оповещения');

            // Attempt to disable the LAST remaining category -> alert, no editMessageText, DB unchanged
            const editsBeforeLastCategory = transport.editedMessages().length;
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-disable-last',
                    data: 'settings:category:#2PPLQ:discipline',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(editsBeforeLastCategory);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-disable-last',
                text: 'Оставьте хотя бы одну категорию или отключите клан',
                show_alert: true,
            });
            expect(subscriptionRepo.getSubscription(chatId, 0, '#2PPLQ')?.categories).toEqual({
                summaries: false,
                reminders: false,
                roster: false,
                discipline: true,
                system: false,
            });

            // Re-enable system -> automatically recognizes preset "Руководство" again, same subscription_id
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-toggle-system-on',
                    data: 'settings:category:#2PPLQ:system',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(String(transport.editedMessages()[5]?.text)).toContain('Пресет: Руководство');
            expect(subscriptionRepo.getSubscriptionId(chatId, 0, '#2PPLQ')).toBe(initialSubId);
        });

        it('enforces group/supergroup admin and private owner permissions on settings callbacks without overwriting shared message', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();
            const chatId = -6100;
            const adminId = 801;
            const creatorId = 802;
            const memberId = 803;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, 0, 'Clan Group');
            subscriptionRepo.subscribeToChat(chatId, 0, '#2PPLQ', 'players');
            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');
            transport.chatMembers.set(memberKey(chatId, creatorId), 'creator');
            transport.chatMembers.set(memberKey(chatId, memberId), 'member');

            // Regular member cannot open, apply preset, toggle category, or toggle mirror rule; shared message untouched
            for (const [queryId, data] of [
                ['q-mem-open', 'settings:open:#2PPLQ'],
                ['q-mem-preset', 'settings:preset:#2PPLQ:all'],
                ['q-mem-cat', 'settings:category:#2PPLQ:discipline'],
                ['q-mem-mirror', 'settings:mirror:#2PPLQ'],
            ] as const) {
                await service.bot.handleUpdate(
                    makeCallbackUpdate({
                        queryId,
                        data,
                        chatId,
                        chatType: 'group',
                        userId: memberId,
                    }),
                );
            }
            expect(transport.editedMessages()).toHaveLength(0);
            expect(subscriptionRepo.getSubscription(chatId, 0, '#2PPLQ')?.categories).toEqual({
                summaries: true,
                reminders: true,
                roster: true,
                discipline: false,
                system: false,
            });
            expect(subscriptionRepo.getSubscription(chatId, 0, '#2PPLQ')?.mirrorRuleEnabled).toBe(
                false,
            );
            expect(transport.answeredCallbackQueries()).toEqual([
                {
                    callback_query_id: 'q-mem-open',
                    text: 'Только администратор группы может изменять настройки подписки.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-mem-preset',
                    text: 'Только администратор группы может изменять настройки подписки.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-mem-cat',
                    text: 'Только администратор группы может изменять настройки подписки.',
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-mem-mirror',
                    text: 'Только администратор группы может изменять настройки подписки.',
                    show_alert: true,
                },
            ]);

            // getChatMember error sends personal alert without overwriting shared message
            transport.failGetChatMember = true;
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-perm-err',
                    data: 'settings:preset:#2PPLQ:all',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            transport.failGetChatMember = false;
            expect(transport.editedMessages()).toHaveLength(0);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-perm-err',
                text: 'Не удалось проверить права пользователя. Попробуйте ещё раз позже.',
                show_alert: true,
            });

            // Unsupported chat type & private chat mismatch do not overwrite message
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-channel',
                    data: 'settings:open:#2PPLQ',
                    chatId: -6199,
                    chatType: 'channel',
                    userId: adminId,
                }),
            );
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-priv-mismatch',
                    data: 'settings:open:#2PPLQ',
                    chatId: 7777,
                    chatType: 'private',
                    userId: 8888,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(0);
            expect(transport.answeredCallbackQueries().at(-2)).toEqual({
                callback_query_id: 'q-channel',
                text: 'Этот тип Telegram-чата пока не поддерживается.',
                show_alert: true,
            });
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-priv-mismatch',
                text: 'Только владелец чата может изменять настройки подписки.',
                show_alert: true,
            });

            // Creator and administrator succeed
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-creator-preset',
                    data: 'settings:preset:#2PPLQ:all',
                    chatId,
                    chatType: 'group',
                    userId: creatorId,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(1);
            expect(String(transport.editedMessages()[0]?.text)).toContain('Пресет: Всё вместе');

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-admin-toggle',
                    data: 'settings:category:#2PPLQ:roster',
                    chatId,
                    chatType: 'group',
                    userId: adminId,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(2);
            expect(String(transport.editedMessages()[1]?.text)).toContain('Пресет: своя настройка');
        });

        it('isolates subscription settings between different forum topics of the same supergroup', async () => {
            const { service, transport, clansRepo, subscriptionRepo } = createHarness();
            const chatId = -6200;
            const adminId = 901;
            const topicA = 11;
            const topicB = 22;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, topicA, 'Topic A');
            subscriptionRepo.saveTelegramChat(chatId, topicB, 'Topic B');
            subscriptionRepo.subscribeToChat(chatId, topicA, '#2PPLQ', 'players');
            subscriptionRepo.subscribeToChat(chatId, topicB, '#2PPLQ', 'players');
            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');

            // Change topic A to management preset and disable system
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-topic-a-preset',
                    data: 'settings:preset:#2PPLQ:management',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-topic-a-cat',
                    data: 'settings:category:#2PPLQ:system',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );

            // Topic A updated, topic B completely untouched
            expect(subscriptionRepo.getSubscription(chatId, topicA, '#2PPLQ')?.categories).toEqual({
                summaries: false,
                reminders: false,
                roster: false,
                discipline: true,
                system: false,
            });
            expect(subscriptionRepo.getSubscription(chatId, topicB, '#2PPLQ')?.categories).toEqual({
                summaries: true,
                reminders: true,
                roster: true,
                discipline: false,
                system: false,
            });

            // Opening settings in topic B shows its own players preset
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-topic-b-open',
                    data: 'settings:open:#2PPLQ',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicB,
                }),
            );
            expect(String(transport.editedMessages().at(-1)?.text)).toContain('Пресет: Игроки');
        });

        it('applies settings changes only to new events without cancelling already queued notifications and handles stale/DB/not-modified errors', async () => {
            const {
                service,
                transport,
                clansRepo,
                subscriptionRepo,
                domainEventsRepo,
                notificationRepo,
                transactionManager,
                db,
            } = createHarness();
            const chatId = 6300;
            const userId = 6300;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, 0, 'Leader');
            subscriptionRepo.subscribeToChat(chatId, 0, '#2PPLQ', 'players');
            const subId = subscriptionRepo.getSubscriptionId(chatId, 0, '#2PPLQ');
            expect(subId).not.toBeNull();
            if (subId === null) {
                throw new Error('Expected subscription_id');
            }

            // Seed already-queued domain event destination + notification for summaries before changing preset
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: '8901',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [{ chatId, messageThreadId: 0, category: 'summaries', subscriptionId: subId }],
            );
            const [dest] = domainEventsRepo.getPendingDestinations(10);
            expect(dest).toBeDefined();
            if (dest === undefined) {
                throw new Error('Expected seeded destination');
            }
            notificationRepo.enqueueDomainEventIfAbsent(
                'existing war summary',
                dest.destinationId,
                'war_ended',
                '8901',
                chatId,
                0,
            );
            const [notif] = notificationRepo.getPending(10);
            expect(notif).toBeDefined();
            if (notif === undefined) {
                throw new Error('Expected seeded notification');
            }

            // Switch preset to management (disables summaries, enables discipline & system)
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-switch-mgmt',
                    data: 'settings:preset:#2PPLQ:management',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );

            // Already queued destination and notification are NOT cancelled
            expect(rowStatus(db, 'domain_event_destinations', dest.destinationId)).toBe('pending');
            expect(rowStatus(db, 'notifications', notif.id)).toBe('pending');
            // Future event routing reflects the new categories
            expect(
                subscriptionRepo.getSubscriptionDestinationsForClan('#2PPLQ', 'summaries'),
            ).toEqual([]);
            expect(
                subscriptionRepo.getSubscriptionDestinationsForClan('#2PPLQ', 'discipline'),
            ).toEqual([{ subscriptionId: subId, chatId, messageThreadId: 0 }]);

            // Clicking the already-active preset when Telegram responds "message is not modified" succeeds cleanly
            transport.editMessageTextResponder = () =>
                Promise.resolve({
                    ok: false,
                    error_code: 400,
                    description: 'Bad Request: message is not modified',
                });
            await expect(
                service.bot.handleUpdate(
                    makeCallbackUpdate({
                        queryId: 'q-not-modified',
                        data: 'settings:preset:#2PPLQ:management',
                        chatId,
                        chatType: 'private',
                        userId,
                    }),
                ),
            ).resolves.toBeUndefined();
            transport.editMessageTextResponder = undefined;

            // Stale button for unlinked clan shows personal alert without editing
            const editsBeforeErrors = transport.editedMessages().length;
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-unlinked',
                    data: 'settings:open:#999888',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(editsBeforeErrors);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-unlinked',
                text: 'Этот чат не привязан к клану #999888.',
                show_alert: true,
            });

            // DB error during settings update shows personal alert without editing
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('settings write failed');
                });
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-db-err',
                    data: 'settings:preset:#2PPLQ:all',
                    chatId,
                    chatType: 'private',
                    userId,
                }),
            );
            txSpy.mockRestore();
            expect(transport.editedMessages()).toHaveLength(editsBeforeErrors);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-db-err',
                text: 'Не удалось обновить настройки. Попробуйте ещё раз позже.',
                show_alert: true,
            });
        });

        it('toggles mirror rule on/off, preserves preset/categories and subscription_id, and isolates across forum topics', async () => {
            const { service, transport, clansRepo, subscriptionRepo, transactionManager } =
                createHarness();
            const chatId = -6400;
            const adminId = 950;
            const topicA = 101;
            const topicB = 202;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(chatId, topicA, 'Topic A');
            subscriptionRepo.saveTelegramChat(chatId, topicB, 'Topic B');
            subscriptionRepo.subscribeToChat(chatId, topicA, '#2PPLQ', 'players');
            subscriptionRepo.subscribeToChat(chatId, topicB, '#2PPLQ', 'players');
            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');

            const initialSubIdA = subscriptionRepo.getSubscriptionId(chatId, topicA, '#2PPLQ');
            expect(
                subscriptionRepo.getSubscription(chatId, topicA, '#2PPLQ')?.mirrorRuleEnabled,
            ).toBe(false);
            expect(
                subscriptionRepo.getSubscription(chatId, topicB, '#2PPLQ')?.mirrorRuleEnabled,
            ).toBe(false);

            // Toggle mirror rule ON in topic A
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-mirror-on',
                    data: 'settings:mirror:#2PPLQ',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(
                subscriptionRepo.getSubscription(chatId, topicA, '#2PPLQ')?.mirrorRuleEnabled,
            ).toBe(true);
            expect(
                subscriptionRepo.getSubscription(chatId, topicB, '#2PPLQ')?.mirrorRuleEnabled,
            ).toBe(false);
            expect(subscriptionRepo.getSubscriptionId(chatId, topicA, '#2PPLQ')).toBe(
                initialSubIdA,
            );
            const editOn = transport.editedMessages()[0];
            expect(String(editOn?.text)).toContain('Первая атака не по зеркалу: вкл');
            expect(String(editOn?.text)).toContain('Пресет: Игроки');
            expect(getInlineKeyboard(editOn)[6]?.[0]).toEqual({
                text: '✅ Первая атака не по зеркалу',
                callback_data: 'settings:mirror:#2PPLQ',
            });

            // Switching preset preserves mirrorRuleEnabled=true
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-preset-keep-mirror',
                    data: 'settings:preset:#2PPLQ:all',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(
                subscriptionRepo.getSubscription(chatId, topicA, '#2PPLQ')?.mirrorRuleEnabled,
            ).toBe(true);
            const editAfterPreset = transport.editedMessages()[1];
            expect(String(editAfterPreset?.text)).toContain('Пресет: Всё вместе');
            expect(String(editAfterPreset?.text)).toContain('Первая атака не по зеркалу: вкл');
            expect(getInlineKeyboard(editAfterPreset)[6]?.[0]?.text).toBe(
                '✅ Первая атака не по зеркалу',
            );

            // Toggle mirror rule OFF in topic A
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-mirror-off',
                    data: 'settings:mirror:#2PPLQ',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(
                subscriptionRepo.getSubscription(chatId, topicA, '#2PPLQ')?.mirrorRuleEnabled,
            ).toBe(false);
            const editOff = transport.editedMessages()[2];
            expect(String(editOff?.text)).toContain('Первая атака не по зеркалу: выкл');
            expect(getInlineKeyboard(editOff)[6]?.[0]?.text).toBe('▫️ Первая атака не по зеркалу');

            // Stale unlinked clan and DB error show personal alert without overwriting message
            const editsBeforeErrors = transport.editedMessages().length;
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-mirror-unlinked',
                    data: 'settings:mirror:#999888',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(transport.editedMessages()).toHaveLength(editsBeforeErrors);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-mirror-unlinked',
                text: 'Этот чат не привязан к клану #999888.',
                show_alert: true,
            });

            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('mirror write failed');
                });
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-mirror-db-err',
                    data: 'settings:mirror:#2PPLQ',
                    chatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            txSpy.mockRestore();
            expect(transport.editedMessages()).toHaveLength(editsBeforeErrors);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-mirror-db-err',
                text: 'Не удалось обновить настройки. Попробуйте ещё раз позже.',
                show_alert: true,
            });
        });

        it('selects timezone via CIS quick list and full UTC-12..UTC+14 grid, enforces permissions, and isolates forum topics', async () => {
            const { service, transport, clansRepo, subscriptionRepo, transactionManager } =
                createHarness();
            const groupChatId = -6400;
            const adminId = 951;
            const memberId = 952;
            const topicA = 101;
            const topicB = 202;

            clansRepo.insertMinimalClan('#2PPLQ');
            clansRepo.saveClan({
                tag: '#2PPLQ',
                name: 'Nordic <Clan>',
                description: 'desc',
                locationId: 0,
                locationName: '',
                chatLanguageId: 0,
                chatLanguage: '',
                isFamilyFriendly: true,
            });
            subscriptionRepo.saveTelegramChat(groupChatId, topicA, 'Topic A');
            subscriptionRepo.saveTelegramChat(groupChatId, topicB, 'Topic B');
            subscriptionRepo.subscribeToChat(groupChatId, topicA, '#2PPLQ', 'players');
            subscriptionRepo.subscribeToChat(groupChatId, topicB, '#2PPLQ', 'players');
            const initialSubIdA = subscriptionRepo.getSubscriptionId(groupChatId, topicA, '#2PPLQ');
            transport.chatMembers.set(memberKey(groupChatId, adminId), 'administrator');
            transport.chatMembers.set(memberKey(groupChatId, memberId), 'member');

            // Regular member cannot open quick list, full grid, or update timezone; shared message untouched
            for (const [queryId, data] of [
                ['q-tz-mem-open', 'settings:tz:#2PPLQ'],
                ['q-tz-mem-all', 'settings:tzall:#2PPLQ'],
                ['q-tz-mem-set', 'settings:tzset:#2PPLQ:5'],
            ] as const) {
                await service.bot.handleUpdate(
                    makeCallbackUpdate({
                        queryId,
                        data,
                        chatId: groupChatId,
                        chatType: 'supergroup',
                        userId: memberId,
                        messageThreadId: topicA,
                    }),
                );
            }
            expect(transport.editedMessages()).toHaveLength(0);
            expect(
                subscriptionRepo.getSubscription(groupChatId, topicA, '#2PPLQ')
                    ?.timezoneOffsetHours,
            ).toBe(3);
            expect(transport.answeredCallbackQueries()).toHaveLength(3);
            for (const answer of transport.answeredCallbackQueries()) {
                expect(answer.show_alert).toBe(true);
                expect(answer.text).toBe(
                    'Только администратор группы может изменять настройки подписки.',
                );
            }

            // Admin opens CIS quick-pick screen
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-tz-open',
                    data: 'settings:tz:#2PPLQ',
                    chatId: groupChatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            const quickEdit = transport.editedMessages()[0];
            expect(String(quickEdit?.text)).toContain('🕒 <b>Часовой пояс подписки</b>');
            expect(String(quickEdit?.text)).toContain('Клан: <b>Nordic &lt;Clan&gt;</b> (#2PPLQ)');
            expect(String(quickEdit?.text)).toContain('Текущий пояс: UTC+3');
            const quickKeyboard = getInlineKeyboard(quickEdit);
            expect(quickKeyboard.map((row) => row[0]?.text)).toEqual([
                'UTC+2 Кишинёв',
                '✅ UTC+3 Москва/Минск',
                'UTC+4 Баку',
                'UTC+5 Астана/Ташкент',
                'UTC+6 Бишкек',
                'UTC+7 Новосибирск',
                '🌍 Другой пояс',
                '⬅️ Назад',
            ]);

            // Admin selects UTC+5 Астана/Ташкент from CIS list -> returns to settings screen
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-tz-cis-5',
                    data: 'settings:tzset:#2PPLQ:5',
                    chatId: groupChatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(
                subscriptionRepo.getSubscription(groupChatId, topicA, '#2PPLQ')
                    ?.timezoneOffsetHours,
            ).toBe(5);
            expect(
                subscriptionRepo.getSubscription(groupChatId, topicB, '#2PPLQ')
                    ?.timezoneOffsetHours,
            ).toBe(3);
            expect(subscriptionRepo.getSubscriptionId(groupChatId, topicA, '#2PPLQ')).toBe(
                initialSubIdA,
            );
            const afterCisEdit = transport.editedMessages()[1];
            expect(String(afterCisEdit?.text)).toContain('⚙️ <b>Настройки подписки</b>');
            expect(String(afterCisEdit?.text)).toContain('Часовой пояс: UTC+5');
            expect(getInlineKeyboard(afterCisEdit)[7]?.[0]).toEqual({
                text: '🕒 Часовой пояс: UTC+5',
                callback_data: 'settings:tz:#2PPLQ',
            });

            // Admin opens "🌍 Другой пояс" -> full UTC-12..UTC+14 grid
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-tz-all',
                    data: 'settings:tzall:#2PPLQ',
                    chatId: groupChatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            const allEdit = transport.editedMessages()[2];
            expect(String(allEdit?.text)).toContain(
                '🌍 <b>Выбор часового пояса (UTC-12..UTC+14)</b>',
            );
            expect(String(allEdit?.text)).toContain('Текущий пояс: UTC+5');
            const allKeyboard = getInlineKeyboard(allEdit);
            expect(allKeyboard).toHaveLength(10);
            const flatOffsets = allKeyboard.slice(0, 9).flat();
            expect(flatOffsets).toHaveLength(27);
            expect(flatOffsets[0]?.text).toBe('UTC-12');
            expect(flatOffsets[17]?.text).toBe('✅ UTC+5');
            expect(flatOffsets[26]?.text).toBe('UTC+14');
            expect(allKeyboard[9]?.[0]).toEqual({
                text: '⬅️ Назад',
                callback_data: 'settings:tz:#2PPLQ',
            });

            // Admin selects UTC-5 from full grid -> saved and returns to settings screen
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-tz-set-neg5',
                    data: 'settings:tzset:#2PPLQ:-5',
                    chatId: groupChatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            expect(
                subscriptionRepo.getSubscription(groupChatId, topicA, '#2PPLQ')
                    ?.timezoneOffsetHours,
            ).toBe(-5);
            const afterNeg5Edit = transport.editedMessages()[3];
            expect(String(afterNeg5Edit?.text)).toContain('Часовой пояс: UTC-5');
            expect(getInlineKeyboard(afterNeg5Edit)[7]?.[0]?.text).toBe('🕒 Часовой пояс: UTC-5');

            // DB failure during tz update returns personal alert without overwriting message
            const editsBeforeDbErr = transport.editedMessages().length;
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('tz write failed');
                });
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'q-tz-db-err',
                    data: 'settings:tzset:#2PPLQ:14',
                    chatId: groupChatId,
                    chatType: 'supergroup',
                    userId: adminId,
                    messageThreadId: topicA,
                }),
            );
            txSpy.mockRestore();
            expect(transport.editedMessages()).toHaveLength(editsBeforeDbErr);
            expect(transport.answeredCallbackQueries().at(-1)).toEqual({
                callback_query_id: 'q-tz-db-err',
                text: 'Не удалось обновить настройки. Попробуйте ещё раз позже.',
                show_alert: true,
            });
        });

        it('navigates all attack guide screens (TH7-TH18 -> strategies -> guides -> single combined HTML message)', async () => {
            const { service, transport } = createHarness();

            await service.bot.handleUpdate(makeCallbackUpdate({ data: 'guides:townhalls' }));
            const thEdit = transport.editedMessages()[0];
            expect(thEdit?.text).toBe('Выберите ратушу:');
            const thKeyboard = getInlineKeyboard(thEdit);
            expect(thKeyboard).toHaveLength(5);
            expect(thKeyboard[0]?.[0]?.callback_data).toBe('guides:townhall:7');
            expect(thKeyboard[2]?.[1]?.callback_data).toBe('guides:townhall:14');
            expect(thKeyboard[3]?.[2]?.callback_data).toBe('guides:townhall:18');
            expect(thKeyboard[4]).toEqual([
                { text: '🏠 В главное меню', callback_data: 'menu:start' },
            ]);

            await service.bot.handleUpdate(makeCallbackUpdate({ data: 'guides:townhall:14' }));
            const strategyEdit = transport.editedMessages()[1];
            expect(strategyEdit?.text).toBe('Выберите стратегию:');
            const strategyKeyboard = getInlineKeyboard(strategyEdit);
            // zap_dragons + universal fundamentals + back button (disabled_army excluded)
            expect(strategyKeyboard).toHaveLength(3);
            expect(strategyKeyboard[0]?.[0]?.callback_data).toBe('guides:strategy:14:zap_dragons');
            expect(strategyKeyboard[1]?.[0]?.callback_data).toBe('guides:strategy:14:fundamentals');
            expect(strategyKeyboard[2]?.[0]?.callback_data).toBe('guides:townhalls');

            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'guides:strategy:14:zap_dragons' }),
            );
            const guideEdit = transport.editedMessages()[2];
            expect(guideEdit?.text).toBe('Выберите гайд:');
            const guideKeyboard = getInlineKeyboard(guideEdit);
            expect(guideKeyboard).toHaveLength(2);
            expect(guideKeyboard[0]?.[0]?.callback_data).toBe('guides:guide:14:zap_dragons_th14');
            expect(guideKeyboard[1]?.[0]?.callback_data).toBe('guides:townhall:14');

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    data: 'guides:guide:14:zap_dragons_th14',
                    chatId: -5001,
                    chatType: 'supergroup',
                    messageThreadId: 21,
                }),
            );
            const sent = transport.sentMessages();
            expect(sent).toHaveLength(1);
            expect(sent[0]?.parse_mode).toBe('HTML');
            expect(sent[0]?.message_thread_id).toBe(21);
            expect(sent[0]?.text).toBe(
                'Zap Dragons TH14\nhttps://youtube.example/zap-dragons-th14',
            );
            const navKeyboard = getInlineKeyboard(sent[0]);
            expect(navKeyboard).toEqual([
                [
                    {
                        text: '⬅️ Другие гайды: Zap Dragons',
                        callback_data: 'guides:strategy:14:zap_dragons',
                    },
                ],
                [{ text: '⬅️ К выбору стратегий', callback_data: 'guides:townhall:14' }],
                [{ text: '🏠 В главное меню', callback_data: 'menu:start' }],
            ]);
        });

        it('handles empty strategies list and empty guides list with clear text and back button', async () => {
            const sparseCatalog = AttackGuideCatalog.fromJson({
                guides: [
                    {
                        id: 'zap_dragons_th14',
                        army_id: 'zap_dragons',
                        army_title: 'Zap Dragons',
                        variant_id: 'classic',
                        variant_title: 'Classic',
                        title: 'Zap Dragons TH14',
                        town_halls: [14],
                        youtube_url: 'https://youtube.example/zap-dragons-th14',
                        sort_order: 1,
                        enabled: true,
                    },
                    {
                        id: 'disabled_th14_guide',
                        army_id: 'disabled_army',
                        army_title: 'Disabled Army',
                        variant_id: 'hidden',
                        variant_title: 'Hidden',
                        title: 'Disabled Guide',
                        town_halls: [14],
                        youtube_url: 'https://youtube.example/disabled',
                        sort_order: 2,
                        enabled: false,
                    },
                ],
            });
            const { service, transport } = createHarness({ attackGuideCatalog: sparseCatalog });

            // TH7 has no strategies in sparseCatalog
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    updateId: 8201,
                    queryId: 'q-empty-strategies',
                    data: 'guides:townhall:7',
                }),
            );
            // Missing strategy id on TH14 has no guides
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    updateId: 8202,
                    queryId: 'q-empty-guides-missing',
                    data: 'guides:strategy:14:missing_strategy',
                }),
            );
            // Disabled-only strategy on TH14 has no enabled guides
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    updateId: 8203,
                    queryId: 'q-empty-guides-disabled',
                    data: 'guides:strategy:14:disabled_army',
                }),
            );

            expect(transport.answeredCallbackQueries()).toHaveLength(3);
            expect(transport.sentMessages()).toHaveLength(0);
            const edits = transport.editedMessages();
            expect(edits).toHaveLength(3);

            expect(edits[0]?.text).toBe('Для Ратуши 7 пока нет доступных стратегий.');
            expect(getInlineKeyboard(edits[0])).toEqual([
                [{ text: '⬅️ К выбору ратуши', callback_data: 'guides:townhalls' }],
            ]);

            expect(edits[1]?.text).toBe(
                'Для выбранной стратегии на Ратуше 14 пока нет доступных гайдов.',
            );
            expect(getInlineKeyboard(edits[1])).toEqual([
                [{ text: '⬅️ К выбору стратегий', callback_data: 'guides:townhall:14' }],
            ]);

            expect(edits[2]?.text).toBe(
                'Для выбранной стратегии на Ратуше 14 пока нет доступных гайдов.',
            );
            expect(getInlineKeyboard(edits[2])).toEqual([
                [{ text: '⬅️ К выбору стратегий', callback_data: 'guides:townhall:14' }],
            ]);
        });

        it('responds with clear alert for missing or disabled guide without overwriting chat message', async () => {
            const { service, transport } = createHarness();

            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    updateId: 8301,
                    queryId: 'q-guide-disabled',
                    data: 'guides:guide:14:disabled_guide',
                }),
            );
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    updateId: 8302,
                    queryId: 'q-guide-missing',
                    data: 'guides:guide:14:missing_guide',
                }),
            );

            expect(transport.answeredCallbackQueries()).toEqual([
                {
                    callback_query_id: 'q-guide-disabled',
                    text: GUIDE_NOT_FOUND_TEXT,
                    show_alert: true,
                },
                {
                    callback_query_id: 'q-guide-missing',
                    text: GUIDE_NOT_FOUND_TEXT,
                    show_alert: true,
                },
            ]);
            expect(transport.editedMessages()).toHaveLength(0);
            expect(transport.sentMessages()).toHaveLength(0);
        });

        it('reports temporary unavailability with main menu button for all guide callbacks when catalog is unavailable', async () => {
            const { service, transport } = createHarness({
                attackGuideCatalog: AttackGuideCatalog.unavailable(),
            });

            const guideCallbacks = [
                'guides:townhalls',
                'guides:townhall:14',
                'guides:strategy:14:zap_dragons',
                'guides:guide:14:zap_dragons_th14',
            ];

            for (const [index, data] of guideCallbacks.entries()) {
                await service.bot.handleUpdate(
                    makeCallbackUpdate({
                        updateId: 8000 + index,
                        queryId: `q-unavail-${String(index)}`,
                        data,
                    }),
                );
            }

            expect(transport.answeredCallbackQueries()).toHaveLength(guideCallbacks.length);
            expect(transport.sentMessages()).toHaveLength(0);
            const edits = transport.editedMessages();
            expect(edits).toHaveLength(guideCallbacks.length);

            for (const edit of edits) {
                expect(edit.parse_mode).toBe('HTML');
                expect(edit.text).toBe(GUIDES_UNAVAILABLE_TEXT);
                expect(getInlineKeyboard(edit)).toEqual([
                    [{ text: '🏠 В главное меню', callback_data: 'menu:start' }],
                ]);
            }

            // Returning to main menu and other commands continue working normally
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    updateId: 8100,
                    queryId: 'q-back-menu',
                    data: 'menu:start',
                }),
            );
            const menuEdit = transport.editedMessages()[guideCallbacks.length];
            expect(String(menuEdit?.text)).toContain('Выберите раздел');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 8101,
                    chatId: 500,
                    chatType: 'private',
                    userId: 500,
                    text: '/help',
                }),
            );
            expect(transport.sentMessages()).toHaveLength(1);
            expect(String(transport.sentMessages()[0]?.text)).toContain('Помощь');
        });

        it('answers and safely ignores stale, unknown, broken callbacks and continues when answerCallbackQuery fails', async () => {
            const { service, transport } = createHarness();

            const brokenPayloads = [
                'invalid-callback-data',
                '',
                'unknown:command',
                'guides:townhall:6',
                'guides:townhall:19',
                'clans:unlink:#BAD_TAG!',
                'clans:unlink:#2PPLQ:extra',
            ];

            for (const data of brokenPayloads) {
                await service.bot.handleUpdate(makeCallbackUpdate({ data }));
            }

            expect(transport.answeredCallbackQueries()).toHaveLength(brokenPayloads.length);
            expect(transport.editedMessages()).toHaveLength(0);
            expect(transport.sentMessages()).toHaveLength(0);

            // Missing message in callback_query is ignored without throwing
            await service.bot.handleUpdate(
                makeCallbackUpdate({ data: 'menu:start', omitMessage: true }),
            );
            expect(transport.editedMessages()).toHaveLength(0);

            // Failure in answerCallbackQuery does not stop handling the callback screen
            transport.failAnswerCallbackQuery = true;
            await service.bot.handleUpdate(makeCallbackUpdate({ data: 'help:main' }));
            expect(transport.editedMessages()).toHaveLength(1);
            expect(String(transport.editedMessages()[0]?.text)).toContain('Помощь');
        });

        it('escapes HTML special characters in guide title and youtubeUrl before sending', async () => {
            const { db, clansRepo, subscriptionRepo, domainEventsRepo, transactionManager } =
                createHarness();
            const transport = createFakeTelegramTransport(db);
            const htmlCatalog = AttackGuideCatalog.fromJson({
                guides: [
                    {
                        id: 'html_special_guide',
                        army_id: 'zap_dragons',
                        army_title: 'Zap & Dragons',
                        variant_id: 'classic',
                        variant_title: 'Classic',
                        title: 'TH14 <Zap> & Dragons',
                        town_halls: [14],
                        youtube_url: 'https://www.youtube.com/watch?v=abc123&t=42',
                        sort_order: 1,
                        enabled: true,
                    },
                ],
            });
            const service = new TelegramBotService({
                telegramToken: 'test-bot-token',
                attackGuideCatalog: htmlCatalog,
                clansRepo,
                subscriptionRepo,
                domainEventsRepo,
                transactionManager,
                logger: createLogger({ level: 'silent' }),
                botConfig: { botInfo: TEST_BOT_INFO },
            });
            transport.install(service);

            // Repeat twice to verify deterministic, idempotent escaping
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'html-guide-1',
                    data: 'guides:guide:14:html_special_guide',
                }),
            );
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'html-guide-2',
                    data: 'guides:guide:14:html_special_guide',
                }),
            );

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(2);
            expect(sent[0]?.parse_mode).toBe('HTML');
            expect(sent[0]?.text).toBe(
                'TH14 &lt;Zap&gt; &amp; Dragons\nhttps://www.youtube.com/watch?v=abc123&amp;t=42',
            );
            expect(getInlineKeyboard(sent[0])).toEqual([
                [
                    {
                        text: '⬅️ Другие гайды: Zap & Dragons',
                        callback_data: 'guides:strategy:14:zap_dragons',
                    },
                ],
                [{ text: '⬅️ К выбору стратегий', callback_data: 'guides:townhall:14' }],
                [{ text: '🏠 В главное меню', callback_data: 'menu:start' }],
            ]);
            expect(sent[1]?.text).toBe(sent[0]?.text);
        });

        it('responds with alert when guide is incompatible with callback townHall and sends single message for universal guides', async () => {
            const { service, transport } = createHarness();

            // zap_dragons_th14 is only for TH14; requesting it under TH15 must respond with an alert
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'mismatch-1',
                    data: 'guides:guide:15:zap_dragons_th14',
                }),
            );
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'mismatch-2',
                    data: 'guides:guide:15:zap_dragons_th14',
                }),
            );

            expect(transport.answeredCallbackQueries()).toEqual([
                {
                    callback_query_id: 'mismatch-1',
                    text: GUIDE_NOT_FOUND_TEXT,
                    show_alert: true,
                },
                {
                    callback_query_id: 'mismatch-2',
                    text: GUIDE_NOT_FOUND_TEXT,
                    show_alert: true,
                },
            ]);
            expect(transport.sentMessages()).toHaveLength(0);
            expect(transport.editedMessages()).toHaveLength(0);

            // Universal guide (empty town_halls) is compatible with any valid TH (e.g. TH15)
            await service.bot.handleUpdate(
                makeCallbackUpdate({
                    queryId: 'universal-th15',
                    data: 'guides:guide:15:universal_funnel',
                }),
            );

            const sent = transport.sentMessages();
            expect(sent).toHaveLength(1);
            expect(sent[0]?.text).toBe(
                'Универсальный гайд по фаннелингу\nhttps://youtube.example/funnel',
            );
            const navKeyboard = getInlineKeyboard(sent[0]);
            expect(navKeyboard[0]?.[0]?.callback_data).toBe('guides:strategy:15:fundamentals');
            expect(navKeyboard[1]?.[0]?.callback_data).toBe('guides:townhall:15');
            expect(navKeyboard[2]?.[0]?.callback_data).toBe('menu:start');
        });
    });

    describe('long polling, transient API errors and AbortSignal shutdown', () => {
        it('returns immediately if AbortSignal is already aborted before start()', async () => {
            const { service, transport } = createHarness();
            const controller = new AbortController();
            controller.abort();

            await service.start(controller.signal);

            expect(transport.calls).toHaveLength(0);
        });

        it('registers setMyCommands, setMyDescription and setMyShortDescription with Fan Content Policy disclaimer on start()', async () => {
            const { service, transport } = createHarness();
            const controller = new AbortController();

            transport.getUpdatesResponder = async (payload, signal) => {
                if (payload.limit === 1 || controller.signal.aborted) {
                    return { ok: true, result: [] };
                }

                return await new Promise<ApiResponse<unknown>>((_resolve, reject) => {
                    queueMicrotask(() => {
                        controller.abort();
                    });
                    signal?.addEventListener(
                        'abort',
                        () => {
                            const err = new Error('Aborted');
                            err.name = 'AbortError';
                            reject(err);
                        },
                        { once: true },
                    );
                });
            };

            await service.start(controller.signal);

            const commandsCall = transport.calls.find((call) => call.method === 'setMyCommands');
            const descriptionCall = transport.calls.find(
                (call) => call.method === 'setMyDescription',
            );
            const shortDescriptionCall = transport.calls.find(
                (call) => call.method === 'setMyShortDescription',
            );

            expect(commandsCall?.payload.commands).toEqual(TELEGRAM_BOT_COMMANDS);
            expect(
                (commandsCall?.payload.commands as { command: string }[]).map((c) => c.command),
            ).toEqual(['start', 'war', 'cwl', 'raid', 'clan', 'help', 'link', 'unlink']);

            expect(descriptionCall?.payload.description).toBe(TELEGRAM_BOT_DESCRIPTION);
            expect(String(descriptionCall?.payload.description)).toContain(
                SUPERCELL_FAN_CONTENT_DISCLAIMER,
            );
            expect(TELEGRAM_BOT_DESCRIPTION.length).toBeLessThanOrEqual(512);

            expect(shortDescriptionCall?.payload.short_description).toBe(
                TELEGRAM_BOT_SHORT_DESCRIPTION,
            );
            expect(String(shortDescriptionCall?.payload.short_description)).toContain('Supercell');
            expect(TELEGRAM_BOT_SHORT_DESCRIPTION.length).toBeLessThanOrEqual(120);
        });

        it('logs warnings and still starts polling when setMyCommands, setMyDescription or setMyShortDescription fail', async () => {
            const logger = createLogger({ level: 'silent' });
            const warnSpy = vi.spyOn(logger, 'warn');
            const { service, transport } = createHarness({ logger });
            const controller = new AbortController();

            transport.failSetMyCommands = true;
            transport.failSetMyDescription = true;
            transport.failSetMyShortDescription = true;

            let pollCount = 0;
            transport.getUpdatesResponder = async (payload, signal) => {
                if (payload.limit === 1 || controller.signal.aborted) {
                    return { ok: true, result: [] };
                }

                pollCount += 1;
                if (pollCount === 1) {
                    return {
                        ok: true,
                        result: [
                            makeMessageUpdate({
                                updateId: 40,
                                chatId: 1040,
                                chatType: 'private',
                                text: '/help',
                            }),
                        ],
                    };
                }

                return await new Promise<ApiResponse<unknown>>((_resolve, reject) => {
                    queueMicrotask(() => {
                        controller.abort();
                    });
                    signal?.addEventListener(
                        'abort',
                        () => {
                            const err = new Error('Aborted');
                            err.name = 'AbortError';
                            reject(err);
                        },
                        { once: true },
                    );
                });
            };

            await service.start(controller.signal);

            expect(pollCount).toBe(2);
            expect(transport.calls.filter((c) => c.method === 'setMyCommands')).toHaveLength(1);
            expect(transport.calls.filter((c) => c.method === 'setMyDescription')).toHaveLength(1);
            expect(
                transport.calls.filter((c) => c.method === 'setMyShortDescription'),
            ).toHaveLength(1);
            expect(transport.sentMessages()).toHaveLength(1);
            expect(String(transport.sentMessages()[0]?.text)).toContain(
                SUPERCELL_FAN_CONTENT_DISCLAIMER,
            );

            const warnedMethods = warnSpy.mock.calls
                .map((args) => (args[0] as { method?: string } | undefined)?.method)
                .filter((method): method is string => method !== undefined);
            expect(warnedMethods).toEqual([
                'setMyCommands',
                'setMyDescription',
                'setMyShortDescription',
            ]);
        });

        it('polls with allowed_updates=[message, callback_query, my_chat_member], handles middleware errors without crashing and stops on AbortSignal', async () => {
            const { service, transport, subscriptionRepo } = createHarness({
                pollingTimeoutSeconds: 2,
            });
            const controller = new AbortController();
            let pollCount = 0;

            transport.getUpdatesResponder = async (payload, signal) => {
                if (payload.limit === 1 || controller.signal.aborted) {
                    return { ok: true, result: [] };
                }

                pollCount += 1;

                if (pollCount === 1) {
                    expect(payload.allowed_updates).toEqual([...TELEGRAM_BOT_ALLOWED_UPDATES]);
                    expect(payload.timeout).toBe(2);

                    // First update triggers a sendMessage 403 error, second update still succeeds
                    transport.failSendMessage = true;
                    return {
                        ok: true,
                        result: [
                            makeMessageUpdate({
                                updateId: 1,
                                chatId: 6001,
                                chatType: 'private',
                                userId: 6001,
                                text: '/start',
                            }),
                        ],
                    };
                }

                if (pollCount === 2) {
                    transport.failSendMessage = false;
                    return {
                        ok: true,
                        result: [
                            makeMessageUpdate({
                                updateId: 2,
                                chatId: 6001,
                                chatType: 'private',
                                userId: 6001,
                                text: '/link #2PPLQ',
                            }),
                        ],
                    };
                }

                // Wait on 3rd poll until aborted
                return await new Promise<ApiResponse<unknown>>((_resolve, reject) => {
                    queueMicrotask(() => {
                        controller.abort();
                    });
                    signal?.addEventListener(
                        'abort',
                        () => {
                            const err = new Error('Aborted');
                            err.name = 'AbortError';
                            reject(err);
                        },
                        { once: true },
                    );
                });
            };

            await service.start(controller.signal);

            expect(pollCount).toBe(3);
            expect(subscriptionRepo.hasSubscription(6001, 0, '#2PPLQ')).toBe(true);
            expect(service.isRunning()).toBe(false);
        });

        it('recovers after a transient getUpdates API error (HTTP 500) and processes subsequent updates', async () => {
            const { service, transport } = createHarness();
            const controller = new AbortController();
            let pollCount = 0;

            transport.getUpdatesResponder = async (payload, signal) => {
                if (payload.limit === 1 || controller.signal.aborted) {
                    return { ok: true, result: [] };
                }

                pollCount += 1;
                if (pollCount === 1) {
                    return {
                        ok: false,
                        error_code: 500,
                        description: 'Internal Server Error',
                    };
                }
                if (pollCount === 2) {
                    return {
                        ok: true,
                        result: [
                            makeMessageUpdate({
                                updateId: 14,
                                chatId: 1014,
                                chatType: 'private',
                                text: '/start',
                            }),
                        ],
                    };
                }

                return await new Promise<ApiResponse<unknown>>((_resolve, reject) => {
                    queueMicrotask(() => {
                        controller.abort();
                    });
                    signal?.addEventListener(
                        'abort',
                        () => {
                            const err = new Error('Aborted');
                            err.name = 'AbortError';
                            reject(err);
                        },
                        { once: true },
                    );
                });
            };

            await service.start(controller.signal);

            expect(pollCount).toBe(3);
            const sent = transport.sentMessages();
            expect(sent).toHaveLength(1);
            expect(String(sent[0]?.text)).toContain('Добро пожаловать');
        }, 10_000);

        it('aborts an active long poll against a loopback HTTP server promptly on AbortSignal', async () => {
            const db = new Database(':memory:');
            openDatabases.push(db);
            const txManager = new TransactionManager(db);
            new MigratorManager(db, txManager).migrate(REAL_MIGRATIONS_PATH);

            let resolvePollStarted!: () => void;
            const pollStarted = new Promise<void>((resolve) => {
                resolvePollStarted = resolve;
            });

            const server = await startLoopbackServer((_req, res, recorded) => {
                if (
                    recorded.url.endsWith('/deleteWebhook') ||
                    recorded.url.endsWith('/setMyCommands') ||
                    recorded.url.endsWith('/setMyDescription') ||
                    recorded.url.endsWith('/setMyShortDescription')
                ) {
                    res.setHeader('content-type', 'application/json');
                    res.end(JSON.stringify({ ok: true, result: true }));
                    return;
                }
                if (recorded.url.endsWith('/getUpdates')) {
                    resolvePollStarted();
                    // Keep the long-poll connection open until client aborts
                    return;
                }
                res.statusCode = 404;
                res.end();
            });
            openServers.push(server);

            const service = new TelegramBotService({
                telegramToken: 'loopback-token',
                attackGuideCatalog: createTestCatalog(),
                clansRepo: new ClansRepo(db),
                subscriptionRepo: new SubscriptionRepo(db),
                domainEventsRepo: new DomainEventsRepo(db),
                transactionManager: txManager,
                logger: createLogger({ level: 'silent' }),
                pollingTimeoutSeconds: 2,
                stopConfirmationTimeoutMs: 150,
                botConfig: {
                    botInfo: TEST_BOT_INFO,
                    client: {
                        apiRoot: server.baseUrl,
                    },
                },
            });

            const controller = new AbortController();
            const runPromise = service.start(controller.signal);

            await pollStarted;
            const stopStart = Date.now();
            controller.abort();
            await runPromise;
            const elapsedMs = Date.now() - stopStart;

            expect(elapsedMs).toBeLessThan(2000);
            expect(service.isRunning()).toBe(false);
        });

        it('cancels in-flight update processing without DB writes, error replies or processing the next update', async () => {
            const { service, transport, subscriptionRepo } = createHarness();
            const controller = new AbortController();
            let pollCount = 0;

            transport.getUpdatesResponder = () => {
                pollCount += 1;
                if (pollCount === 1) {
                    return Promise.resolve({
                        ok: true,
                        result: [
                            makeMessageUpdate({
                                updateId: 1,
                                chatId: -1001,
                                chatType: 'supergroup',
                                title: 'Clan',
                                userId: 42,
                                text: '/link #2PPLQ',
                            }),
                            makeMessageUpdate({
                                updateId: 2,
                                chatId: -1001,
                                chatType: 'supergroup',
                                title: 'Clan',
                                userId: 42,
                                text: '/start',
                            }),
                        ],
                    });
                }
                return Promise.resolve({ ok: true, result: [] });
            };

            transport.getChatMemberResponder = async (_payload, signal) => {
                return await new Promise<ApiResponse<unknown>>((_resolve, reject) => {
                    queueMicrotask(() => {
                        controller.abort();
                    });
                    signal?.addEventListener(
                        'abort',
                        () => {
                            const err = new Error('Aborted during getChatMember');
                            err.name = 'AbortError';
                            reject(err);
                        },
                        { once: true },
                    );
                });
            };

            await service.start(controller.signal);

            expect(subscriptionRepo.hasSubscription(-1001, 0, '#2PPLQ')).toBe(false);
            expect(transport.sentMessages()).toHaveLength(0);
        });
    });

    describe('chat migration (migrate_to_chat_id / migrate_from_chat_id) and my_chat_member lifecycle', () => {
        it('subscribes to my_chat_member in TELEGRAM_BOT_ALLOWED_UPDATES', () => {
            expect(TELEGRAM_BOT_ALLOWED_UPDATES).toEqual([
                'message',
                'callback_query',
                'my_chat_member',
            ]);
        });

        it('atomically migrates telegram_chats, clan_subscriptions, pending destinations and notifications on message.migrate_to_chat_id and ignores duplicate migrate_from_chat_id', async () => {
            const { service, db, clansRepo, subscriptionRepo, domainEventsRepo, notificationRepo } =
                createHarness();
            const oldChatId = -500;
            const newChatId = -1005000001;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(oldChatId, 0, 'Old Group');
            subscriptionRepo.subscribeToChat(oldChatId, 0, '#2PPLQ', 'players');
            const originalSubId = subscriptionRepo.getSubscriptionId(oldChatId, 0, '#2PPLQ');
            expect(originalSubId).not.toBeNull();

            // Seed one pending destination and one materialized destination with a pending notification
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'mig-dest-1',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [
                    {
                        chatId: oldChatId,
                        messageThreadId: 0,
                        category: 'summaries',
                        subscriptionId: originalSubId ?? 0,
                    },
                ],
            );
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'mig-notif-1',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [
                    {
                        chatId: oldChatId,
                        messageThreadId: 0,
                        category: 'summaries',
                        subscriptionId: originalSubId ?? 0,
                    },
                ],
            );
            const pendingDests = domainEventsRepo.getPendingDestinations(10);
            const matDest = pendingDests.find((d) => d.eventId === 'mig-notif-1');
            expect(matDest).toBeDefined();
            domainEventsRepo.markMaterialized(matDest?.destinationId ?? 0);
            notificationRepo.enqueueDomainEventIfAbsent(
                'Pending war report',
                matDest?.destinationId ?? 0,
                'war_ended',
                'mig-notif-1',
                oldChatId,
                0,
            );

            // Receive migrate_to_chat_id service message in old group
            await service.bot.handleUpdate({
                update_id: 501,
                message: {
                    message_id: 501,
                    date: 1_700_000_000,
                    chat: { id: oldChatId, type: 'group', title: 'Upgraded Group' },
                    migrate_to_chat_id: newChatId,
                },
            } as unknown as Update);

            expect(subscriptionRepo.hasSubscription(oldChatId, 0, '#2PPLQ')).toBe(false);
            expect(subscriptionRepo.getSubscriptionId(newChatId, 0, '#2PPLQ')).toBe(originalSubId);

            const migratedDest = domainEventsRepo.getPendingDestinations(10);
            expect(migratedDest).toHaveLength(1);
            expect(migratedDest[0]?.chatId).toBe(newChatId);

            const migratedNotifs = notificationRepo.getPending(10);
            expect(migratedNotifs).toHaveLength(1);
            expect(migratedNotifs[0]?.chatId).toBe(newChatId);

            const titleRow = db.connection
                .prepare<[number], { title: string }>(
                    'SELECT title FROM telegram_chats WHERE chat_id = ? AND message_thread_id = 0;',
                )
                .get(newChatId);
            expect(titleRow?.title).toBe('Upgraded Group');

            // Follow-up migrate_from_chat_id service message in new supergroup is an idempotent no-op
            await service.bot.handleUpdate({
                update_id: 502,
                message: {
                    message_id: 502,
                    date: 1_700_000_001,
                    chat: { id: newChatId, type: 'supergroup', title: 'Upgraded Group' },
                    migrate_from_chat_id: oldChatId,
                },
            } as unknown as Update);

            expect(subscriptionRepo.getSubscriptionId(newChatId, 0, '#2PPLQ')).toBe(originalSubId);
            expect(notificationRepo.getPending(10)).toHaveLength(1);
        });

        it('migrates subscriptions and queues on message.migrate_from_chat_id even when migrate_to_chat_id was missed', async () => {
            const { service, clansRepo, subscriptionRepo, notificationRepo } = createHarness();
            const oldChatId = -600;
            const newChatId = -1006000001;

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(oldChatId, 0, 'Old Group');
            subscriptionRepo.subscribeToChat(oldChatId, 0, '#2PPLQ', 'players');
            const originalSubId = subscriptionRepo.getSubscriptionId(oldChatId, 0, '#2PPLQ');
            notificationRepo.enqueueIfAbsent('Legacy pending', 'war_ended', 'mf-1', oldChatId, 0);

            await service.bot.handleUpdate({
                update_id: 601,
                message: {
                    message_id: 601,
                    date: 1_700_000_000,
                    chat: { id: newChatId, type: 'supergroup', title: 'New Supergroup' },
                    migrate_from_chat_id: oldChatId,
                },
            } as unknown as Update);

            expect(subscriptionRepo.getSubscriptionId(newChatId, 0, '#2PPLQ')).toBe(originalSubId);
            const pendingNotifs = notificationRepo.getPending(10);
            expect(pendingNotifs).toHaveLength(1);
            expect(pendingNotifs[0]?.chatId).toBe(newChatId);
        });

        it('automatically disables subscriptions and cancels pending queues on my_chat_member kicked, left, and restricted without send rights', async () => {
            const {
                service,
                db,
                clansRepo,
                subscriptionRepo,
                domainEventsRepo,
                notificationRepo,
                transport,
            } = createHarness();

            clansRepo.insertMinimalClan('#2PPLQ');
            clansRepo.insertMinimalClan('#SOLE');

            // Chat -7001 (multi-topic supergroup, kicked)
            subscriptionRepo.saveTelegramChat(-7001, 0, 'Group General');
            subscriptionRepo.saveTelegramChat(-7001, 15, 'Group Topic');
            subscriptionRepo.subscribeToChat(-7001, 0, '#2PPLQ', 'players');
            subscriptionRepo.subscribeToChat(-7001, 15, '#SOLE', 'players');
            // Chat -7002 (healthy supergroup keeping #2PPLQ tracked)
            subscriptionRepo.saveTelegramChat(-7002, 0, 'Healthy Group');
            subscriptionRepo.subscribeToChat(-7002, 0, '#2PPLQ', 'players');
            // Private chat 7003 (user blocks bot -> kicked)
            subscriptionRepo.saveTelegramChat(7003, 0, 'Leader PM');
            subscriptionRepo.subscribeToChat(7003, 0, '#2PPLQ', 'management');
            // Group -7004 (bot left)
            subscriptionRepo.saveTelegramChat(-7004, 0, 'Left Group');
            subscriptionRepo.subscribeToChat(-7004, 0, '#2PPLQ', 'players');
            // Group -7005 (bot restricted with can_send_messages = false)
            subscriptionRepo.saveTelegramChat(-7005, 0, 'Muted Group');
            subscriptionRepo.subscribeToChat(-7005, 0, '#2PPLQ', 'players');

            const sub7001Topic = subscriptionRepo.getSubscriptionId(-7001, 15, '#SOLE') ?? 0;
            const sub7003 = subscriptionRepo.getSubscriptionId(7003, 0, '#2PPLQ') ?? 0;

            // Pending destination for -7001 topic 15
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'mcm-1',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#SOLE',
                },
                [
                    {
                        chatId: -7001,
                        messageThreadId: 15,
                        category: 'summaries',
                        subscriptionId: sub7001Topic,
                    },
                ],
            );
            // Pending notification for private chat 7003
            domainEventsRepo.appendEvent(
                {
                    eventType: 'war_ended',
                    eventId: 'mcm-2',
                    payload: '{}',
                    payloadVersion: 1,
                    clanTag: '#2PPLQ',
                },
                [
                    {
                        chatId: 7003,
                        messageThreadId: 0,
                        category: 'discipline',
                        subscriptionId: sub7003,
                    },
                ],
            );
            const dest7003 = domainEventsRepo
                .getPendingDestinations(10)
                .find((d) => d.eventId === 'mcm-2');
            expect(dest7003).toBeDefined();
            domainEventsRepo.markMaterialized(dest7003?.destinationId ?? 0);
            notificationRepo.enqueueDomainEventIfAbsent(
                'Management alert',
                dest7003?.destinationId ?? 0,
                'war_violations',
                'mcm-2',
                7003,
                0,
            );
            const notif7003Id = notificationRepo.getPending(10)[0]?.id ?? 0;

            const makeMyChatMemberUpdate = (
                updateId: number,
                chatId: number,
                chatType: 'private' | 'group' | 'supergroup',
                oldStatus: string,
                newMember: Record<string, unknown>,
            ): Update =>
                ({
                    update_id: updateId,
                    my_chat_member: {
                        chat: { id: chatId, type: chatType },
                        from: { id: 1, is_bot: false, first_name: 'Admin' },
                        date: 1_700_000_000,
                        old_chat_member: { status: oldStatus, user: TEST_BOT_INFO },
                        new_chat_member: { user: TEST_BOT_INFO, ...newMember },
                    },
                }) as unknown as Update;

            // 1. Kicked from multi-topic supergroup -7001 -> disables both topics and untracks #SOLE
            await service.bot.handleUpdate(
                makeMyChatMemberUpdate(701, -7001, 'supergroup', 'administrator', {
                    status: 'kicked',
                    until_date: 0,
                }),
            );
            expect(subscriptionRepo.getSubscriptionsForChat(-7001)).toEqual([]);
            expect(clansRepo.getTrackedClans()).toEqual(['#2PPLQ']);
            expect(domainEventsRepo.getPendingDestinations(10)).toEqual([]);

            // 2. Blocked in private chat 7003 -> disables subscription and cancels pending notification
            await service.bot.handleUpdate(
                makeMyChatMemberUpdate(702, 7003, 'private', 'member', {
                    status: 'kicked',
                    until_date: 0,
                }),
            );
            expect(subscriptionRepo.getSubscriptionsForChat(7003)).toEqual([]);
            expect(rowStatus(db, 'notifications', notif7003Id)).toBe('cancelled');

            // 3. Removed (left) from group -7004
            await service.bot.handleUpdate(
                makeMyChatMemberUpdate(703, -7004, 'group', 'member', { status: 'left' }),
            );
            expect(subscriptionRepo.getSubscriptionsForChat(-7004)).toEqual([]);

            // 4. Restricted without can_send_messages in group -7005
            await service.bot.handleUpdate(
                makeMyChatMemberUpdate(704, -7005, 'supergroup', 'member', {
                    status: 'restricted',
                    is_member: true,
                    can_send_messages: false,
                }),
            );
            expect(subscriptionRepo.getSubscriptionsForChat(-7005)).toEqual([]);

            // 5. Non-blocking transitions on healthy chat -7002 MUST NOT disable subscriptions
            await service.bot.handleUpdate(
                makeMyChatMemberUpdate(705, -7002, 'supergroup', 'administrator', {
                    status: 'member',
                }),
            );
            await service.bot.handleUpdate(
                makeMyChatMemberUpdate(706, -7002, 'supergroup', 'member', {
                    status: 'restricted',
                    is_member: true,
                    can_send_messages: true,
                }),
            );
            expect(subscriptionRepo.hasSubscription(-7002, 0, '#2PPLQ')).toBe(true);

            // Zero Telegram HTTP calls were made during my_chat_member handling
            expect(transport.calls).toHaveLength(0);
        });
    });

    describe('clan limits, quotas and per-user command rate limiting (#5)', () => {
        it('enforces a limit of 5 clans per destination with independent quotas across forum topics and frees slot on /unlink', async () => {
            const clock = new FakeClock(1_000_000);
            const notify = vi.fn();
            const getCompleteClanData = vi.fn((tag: string) =>
                Promise.resolve(makeCompleteClanData({ tag, name: `Clan ${tag}` })),
            );
            const { service, transport, subscriptionRepo, clansRepo } = createHarness({
                clock,
                cocApiClient: { getCompleteClanData },
                clanManager: { notify },
            });

            const chatId = -1009001;
            const adminId = 9001;
            transport.chatMembers.set(memberKey(chatId, adminId), 'administrator');

            const generalTags = ['#2PP2', '#2PP8', '#2PP9', '#2PPP', '#2PPY'];
            for (const tag of generalTags) {
                await service.bot.handleUpdate(
                    makeMessageUpdate({
                        chatId,
                        chatType: 'supergroup',
                        title: 'Forum Guild',
                        userId: adminId,
                        text: `/link ${tag}`,
                    }),
                );
            }

            expect(subscriptionRepo.countSubscriptionsForDestination(chatId, 0)).toBe(5);
            expect(notify).toHaveBeenCalledTimes(5);
            expect(getCompleteClanData).toHaveBeenCalledTimes(5);

            // Reset rate-limit window so the 6th command tests destination limit, not rate limit.
            clock.advance(60_000);

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId,
                    chatType: 'supergroup',
                    title: 'Forum Guild',
                    userId: adminId,
                    text: '/link #2PPL',
                }),
            );

            expect(subscriptionRepo.countSubscriptionsForDestination(chatId, 0)).toBe(5);
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPL')).toBe(false);
            expect(clansRepo.isClanTracked('#2PPL')).toBe(false);
            expect(getCompleteClanData).toHaveBeenCalledTimes(5);
            expect(notify).toHaveBeenCalledTimes(5);
            const chatLimitMessage = String(transport.sentMessages().at(-1)?.text);
            expect(chatLimitMessage).toContain(
                'Достигнут лимит пилота: не более 5 кланов в одном чате',
            );

            // Forum topic 42 in the exact same supergroup has its own independent quota of 5 clans.
            const topicTags = ['#8PP2', '#8PP8', '#8PP9', '#8PPP', '#8PPY'];
            clock.advance(60_000);
            for (const tag of topicTags) {
                await service.bot.handleUpdate(
                    makeMessageUpdate({
                        chatId,
                        chatType: 'supergroup',
                        title: 'Forum Guild',
                        userId: adminId,
                        messageThreadId: 42,
                        text: `/link ${tag}`,
                    }),
                );
            }

            expect(subscriptionRepo.countSubscriptionsForDestination(chatId, 42)).toBe(5);
            expect(subscriptionRepo.countSubscriptionsForDestination(chatId, 0)).toBe(5);

            clock.advance(60_000);
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId,
                    chatType: 'supergroup',
                    title: 'Forum Guild',
                    userId: adminId,
                    messageThreadId: 42,
                    text: '/link #8PPL',
                }),
            );

            expect(subscriptionRepo.countSubscriptionsForDestination(chatId, 42)).toBe(5);
            expect(subscriptionRepo.hasSubscription(chatId, 42, '#8PPL')).toBe(false);
            const topicLimitReply = transport.sentMessages().at(-1);
            expect(topicLimitReply?.message_thread_id).toBe(42);
            expect(String(topicLimitReply?.text)).toContain(
                'Достигнут лимит пилота: не более 5 кланов в одной теме',
            );

            // Unlinking one clan from the general chat frees a destination slot for #2PPL.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId,
                    chatType: 'supergroup',
                    title: 'Forum Guild',
                    userId: adminId,
                    text: '/unlink #2PP2',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId,
                    chatType: 'supergroup',
                    title: 'Forum Guild',
                    userId: adminId,
                    text: '/link #2PPL',
                }),
            );

            expect(subscriptionRepo.countSubscriptionsForDestination(chatId, 0)).toBe(5);
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPL')).toBe(true);
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PP2')).toBe(false);
        });

        it('enforces configurable instance-wide tracked clans limit and re-checks untracked clans', async () => {
            const clock = new FakeClock(2_000_000);
            const notify = vi.fn();
            const getCompleteClanData = vi.fn((tag: string) =>
                Promise.resolve(makeCompleteClanData({ tag, name: `Clan ${tag}` })),
            );
            const { service, transport, clansRepo, subscriptionRepo } = createHarness({
                clock,
                maxTrackedClans: 3,
                cocApiClient: { getCompleteClanData },
                clanManager: { notify },
            });

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 8001,
                    chatType: 'private',
                    userId: 8001,
                    text: '/link #2PP2',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 8002,
                    chatType: 'private',
                    userId: 8002,
                    text: '/link #2PP8',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 8003,
                    chatType: 'private',
                    userId: 8003,
                    text: '/link #2PP9',
                }),
            );

            expect(clansRepo.countTrackedClans()).toBe(3);

            // A brand-new 4th clan from a fresh chat (0/5 destination) must be rejected by instance limit.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 8004,
                    chatType: 'private',
                    userId: 8004,
                    text: '/link #2PPP',
                }),
            );

            expect(clansRepo.countTrackedClans()).toBe(3);
            expect(clansRepo.isClanTracked('#2PPP')).toBe(false);
            expect(subscriptionRepo.hasSubscription(8004, 0, '#2PPP')).toBe(false);
            expect(getCompleteClanData).toHaveBeenCalledTimes(3);
            expect(notify).toHaveBeenCalledTimes(3);
            expect(String(transport.sentMessages().at(-1)?.text)).toContain(
                'Достигнут лимит пилота на число отслеживаемых кланов',
            );

            // Unlinking #2PP9 disables tracking (tracked count drops to 2) so #2PPP can now be linked.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 8003,
                    chatType: 'private',
                    userId: 8003,
                    text: '/unlink #2PP9',
                }),
            );
            expect(clansRepo.countTrackedClans()).toBe(2);
            expect(clansRepo.isClanTracked('#2PP9')).toBe(false);

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 8004,
                    chatType: 'private',
                    userId: 8004,
                    text: '/link #2PPP',
                }),
            );
            expect(clansRepo.countTrackedClans()).toBe(3);
            expect(subscriptionRepo.hasSubscription(8004, 0, '#2PPP')).toBe(true);

            // Re-linking previously untracked #2PP9 must respect instance limit again.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 8003,
                    chatType: 'private',
                    userId: 8003,
                    text: '/link #2PP9',
                }),
            );
            expect(clansRepo.countTrackedClans()).toBe(3);
            expect(clansRepo.isClanTracked('#2PP9')).toBe(false);
            expect(String(transport.sentMessages().at(-1)?.text)).toContain(
                'Достигнут лимит пилота на число отслеживаемых кланов',
            );
        });

        it('does not consume quota on repeated /link, allows already-tracked clans at instance limit, and still counts them toward chat limit', async () => {
            const clock = new FakeClock(3_000_000);
            const getCompleteClanData = vi.fn((tag: string) =>
                Promise.resolve(makeCompleteClanData({ tag, name: `Clan ${tag}` })),
            );
            const { service, transport, clansRepo, subscriptionRepo } = createHarness({
                clock,
                maxTrackedClans: 6,
                cocApiClient: { getCompleteClanData },
            });

            // Seed 6 tracked clans across other chats so instance is strictly at limit (6/6).
            const trackedTags = ['#2PP2', '#2PP8', '#2PP9', '#2PPP', '#2PPY', '#2PPL'];
            for (let i = 0; i < trackedTags.length; i += 1) {
                const tag = trackedTags[i] ?? '#2PP2';
                const otherChatId = 7100 + i;
                clansRepo.insertMinimalClan(tag);
                subscriptionRepo.saveTelegramChat(otherChatId, 0, `Other ${String(i)}`);
                subscriptionRepo.subscribeToChat(otherChatId, 0, tag, 'management');
            }
            expect(clansRepo.countTrackedClans()).toBe(6);

            // Fresh private chat 7200 links 5 already-tracked clans even though instance is at 6/6.
            for (let i = 0; i < 5; i += 1) {
                const tag = trackedTags[i] ?? '#2PP2';
                await service.bot.handleUpdate(
                    makeMessageUpdate({
                        chatId: 7200,
                        chatType: 'private',
                        userId: 7200,
                        text: `/link ${tag}`,
                    }),
                );
            }

            expect(clansRepo.countTrackedClans()).toBe(6);
            expect(subscriptionRepo.countSubscriptionsForDestination(7200, 0)).toBe(5);
            const originalSubId = subscriptionRepo.getSubscriptionId(7200, 0, '#2PP2');
            expect(originalSubId).not.toBeNull();

            clock.advance(60_000);
            const callsBeforeRepeat = getCompleteClanData.mock.calls.length;

            // Repeated /link of an already-linked clan at 5/5 chat and 6/6 instance must succeed idempotently.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 7200,
                    chatType: 'private',
                    userId: 7200,
                    text: '/link #2PP2',
                }),
            );

            expect(subscriptionRepo.getSubscriptionId(7200, 0, '#2PP2')).toBe(originalSubId);
            expect(getCompleteClanData).toHaveBeenCalledTimes(callsBeforeRepeat);
            expect(String(transport.sentMessages().at(-1)?.text)).toContain('уже подключён');

            // Connecting a 6th already-tracked clan (#2PPL) to chat 7200 must hit the 5-clan destination limit.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 7200,
                    chatType: 'private',
                    userId: 7200,
                    text: '/link #2PPL',
                }),
            );

            expect(subscriptionRepo.countSubscriptionsForDestination(7200, 0)).toBe(5);
            expect(subscriptionRepo.hasSubscription(7200, 0, '#2PPL')).toBe(false);
            expect(getCompleteClanData).toHaveBeenCalledTimes(callsBeforeRepeat);
            expect(String(transport.sentMessages().at(-1)?.text)).toContain(
                'Достигнут лимит пилота: не более 5 кланов в одном чате',
            );
        });

        it('does not consume destination or instance quota when CoC API returns 404 for a non-existent clan', async () => {
            const clock = new FakeClock(4_000_000);
            const notify = vi.fn();
            const getCompleteClanData = vi.fn((tag: string) => {
                if (tag === '#999PPP') {
                    return Promise.reject(
                        new CocApiError('Clan not found', {
                            kind: 'not_found',
                            endpoint: `/clans/${encodeURIComponent(tag)}`,
                            statusCode: 404,
                            retryable: false,
                        }),
                    );
                }
                return Promise.resolve(makeCompleteClanData({ tag, name: `Clan ${tag}` }));
            });

            const { service, transport, clansRepo, subscriptionRepo } = createHarness({
                clock,
                maxTrackedClans: 5,
                cocApiClient: { getCompleteClanData },
                clanManager: { notify },
            });

            // Seed 4 clans in private chat 7300 (4/5 destination, 4/5 instance).
            for (const tag of ['#2PP2', '#2PP8', '#2PP9', '#2PPP']) {
                clansRepo.insertMinimalClan(tag);
                subscriptionRepo.saveTelegramChat(7300, 0, 'Leader');
                subscriptionRepo.subscribeToChat(7300, 0, tag, 'management');
            }

            // Attempt linking a non-existent clan -> 404 must consume neither quota.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 7300,
                    chatType: 'private',
                    userId: 7300,
                    text: '/link #999PPP',
                }),
            );

            expect(String(transport.sentMessages().at(-1)?.text)).toContain(
                'Клан #999PPP не найден',
            );
            expect(subscriptionRepo.countSubscriptionsForDestination(7300, 0)).toBe(4);
            expect(clansRepo.countTrackedClans()).toBe(4);
            expect(notify).not.toHaveBeenCalled();

            // The 5th slot in both destination and instance is still available for a real clan.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: 7300,
                    chatType: 'private',
                    userId: 7300,
                    text: '/link #2PPY',
                }),
            );

            expect(subscriptionRepo.countSubscriptionsForDestination(7300, 0)).toBe(5);
            expect(clansRepo.countTrackedClans()).toBe(5);
            expect(subscriptionRepo.hasSubscription(7300, 0, '#2PPY')).toBe(true);
            expect(notify).toHaveBeenCalledTimes(1);
        });

        it('enforces destination and instance limits atomically inside SQLite transactions under concurrent /link races', async () => {
            const clock = new FakeClock(5_000_000);
            const notify = vi.fn();
            let releaseFirst!: () => void;
            let releaseSecond!: () => void;
            const firstGate = new Promise<void>((resolve) => {
                releaseFirst = resolve;
            });
            const secondGate = new Promise<void>((resolve) => {
                releaseSecond = resolve;
            });
            let lookupCalls = 0;

            const { service, db, transport, clansRepo, subscriptionRepo } = createHarness({
                clock,
                maxTrackedClans: 5,
                clanManager: { notify },
                cocApiClient: {
                    async getCompleteClanData(tag: string) {
                        // Pure transactions invariant: HTTP lookup must run outside any SQLite transaction.
                        expect(db.connection.inTransaction).toBe(false);
                        lookupCalls += 1;
                        if (lookupCalls === 1) {
                            await firstGate;
                        } else {
                            await secondGate;
                        }
                        return makeCompleteClanData({ tag, name: `Race ${tag}` });
                    },
                },
            });

            // Seed 4 clans in supergroup -1007400 (4/5 destination, 4/5 instance).
            const chatId = -1007400;
            transport.chatMembers.set(memberKey(chatId, 11), 'administrator');
            transport.chatMembers.set(memberKey(chatId, 12), 'administrator');
            for (const tag of ['#2PP2', '#2PP8', '#2PP9', '#2PPP']) {
                clansRepo.insertMinimalClan(tag);
                subscriptionRepo.saveTelegramChat(chatId, 0, 'Race Group');
                subscriptionRepo.subscribeToChat(chatId, 0, tag, 'players');
            }

            // Two admins concurrently pass pre-check and hit CoC API outside transaction.
            const firstLink = service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 901,
                    chatId,
                    chatType: 'supergroup',
                    title: 'Race Group',
                    userId: 11,
                    text: '/link #2PPY',
                }),
            );
            const secondLink = service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 902,
                    chatId,
                    chatType: 'supergroup',
                    title: 'Race Group',
                    userId: 12,
                    text: '/link #2PPL',
                }),
            );

            await vi.waitFor(() => {
                expect(lookupCalls).toBe(2);
            });

            releaseFirst();
            await firstLink;
            releaseSecond();
            await secondLink;

            expect(subscriptionRepo.countSubscriptionsForDestination(chatId, 0)).toBe(5);
            expect(clansRepo.countTrackedClans()).toBe(5);
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPY')).toBe(true);
            expect(subscriptionRepo.hasSubscription(chatId, 0, '#2PPL')).toBe(false);
            expect(notify).toHaveBeenCalledTimes(1);
            expect(transport.sentMessages().map((m) => String(m.text))).toEqual(
                expect.arrayContaining([
                    expect.stringContaining('Подключён клан <b>Race #2PPY</b>'),
                    expect.stringContaining(
                        'Достигнут лимит пилота: не более 5 кланов в одном чате',
                    ),
                ]),
            );
        });

        it('enforces instance limit atomically inside SQLite transactions under concurrent /link races across different chats', async () => {
            const clock = new FakeClock(5_500_000);
            const notify = vi.fn();
            let releaseFirst!: () => void;
            let releaseSecond!: () => void;
            const firstGate = new Promise<void>((resolve) => {
                releaseFirst = resolve;
            });
            const secondGate = new Promise<void>((resolve) => {
                releaseSecond = resolve;
            });
            let lookupCalls = 0;

            const { service, db, transport, clansRepo, subscriptionRepo } = createHarness({
                clock,
                maxTrackedClans: 1,
                clanManager: { notify },
                cocApiClient: {
                    async getCompleteClanData(tag: string) {
                        expect(db.connection.inTransaction).toBe(false);
                        lookupCalls += 1;
                        if (lookupCalls === 1) {
                            await firstGate;
                        } else {
                            await secondGate;
                        }
                        return makeCompleteClanData({ tag, name: `Race ${tag}` });
                    },
                },
            });

            const firstLink = service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 911,
                    chatId: 7411,
                    chatType: 'private',
                    userId: 7411,
                    text: '/link #2PPY',
                }),
            );
            const secondLink = service.bot.handleUpdate(
                makeMessageUpdate({
                    updateId: 912,
                    chatId: 7412,
                    chatType: 'private',
                    userId: 7412,
                    text: '/link #2PPL',
                }),
            );

            await vi.waitFor(() => {
                expect(lookupCalls).toBe(2);
            });

            releaseFirst();
            await firstLink;
            releaseSecond();
            await secondLink;

            expect(clansRepo.countTrackedClans()).toBe(1);
            expect(subscriptionRepo.hasSubscription(7411, 0, '#2PPY')).toBe(true);
            expect(subscriptionRepo.hasSubscription(7412, 0, '#2PPL')).toBe(false);
            expect(notify).toHaveBeenCalledTimes(1);
            expect(transport.sentMessages().map((m) => String(m.text))).toEqual(
                expect.arrayContaining([
                    expect.stringContaining('Подключён клан <b>Race #2PPY</b>'),
                    expect.stringContaining('Достигнут лимит пилота на число отслеживаемых кланов'),
                ]),
            );
        });

        it('rate-limits /link and /unlink at 5 commands/min per user, isolates other users and /start, and resets deterministically after 60s', async () => {
            const clock = new FakeClock(6_000_000);
            const getCompleteClanData = vi.fn((tag: string) =>
                Promise.resolve(makeCompleteClanData({ tag, name: `Clan ${tag}` })),
            );
            const { service, transport, subscriptionRepo } = createHarness({
                clock,
                cocApiClient: { getCompleteClanData },
            });

            const userA = 7501;
            const userB = 7502;

            // 5 commands from user A within 1 minute (mix of /link and /unlink) all proceed.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/link #2PP2',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/unlink #2PP2',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/link #2PP8',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/unlink #2PP8',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/link #2PP9',
                }),
            );

            expect(getCompleteClanData).toHaveBeenCalledTimes(3);
            expect(subscriptionRepo.hasSubscription(userA, 0, '#2PP9')).toBe(true);

            // 6th command (/link) and 7th command (/unlink) within the same minute are rejected before CoC API / DB.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/link #2PPP',
                }),
            );
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/unlink #2PP9',
                }),
            );

            expect(getCompleteClanData).toHaveBeenCalledTimes(3);
            expect(subscriptionRepo.hasSubscription(userA, 0, '#2PPP')).toBe(false);
            expect(subscriptionRepo.hasSubscription(userA, 0, '#2PP9')).toBe(true);
            const sentAfterThrottle = transport.sentMessages();
            expect(String(sentAfterThrottle.at(-2)?.text)).toBe(COMMAND_RATE_LIMIT_EXCEEDED_TEXT);
            expect(String(sentAfterThrottle.at(-1)?.text)).toBe(COMMAND_RATE_LIMIT_EXCEEDED_TEXT);

            // /start for user A and /link for user B remain unaffected.
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/start',
                }),
            );
            expect(String(transport.sentMessages().at(-1)?.text)).toContain('Добро пожаловать');

            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userB,
                    chatType: 'private',
                    userId: userB,
                    text: '/link #2PPP',
                }),
            );
            expect(subscriptionRepo.hasSubscription(userB, 0, '#2PPP')).toBe(true);

            // 1 ms before window expires -> user A is still rate-limited.
            clock.advance(59_999);
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/unlink #2PP9',
                }),
            );
            expect(subscriptionRepo.hasSubscription(userA, 0, '#2PP9')).toBe(true);
            expect(String(transport.sentMessages().at(-1)?.text)).toBe(
                COMMAND_RATE_LIMIT_EXCEEDED_TEXT,
            );

            // Exactly at 60_000 ms -> window resets and user A can execute /unlink again.
            clock.advance(1);
            await service.bot.handleUpdate(
                makeMessageUpdate({
                    chatId: userA,
                    chatType: 'private',
                    userId: userA,
                    text: '/unlink #2PP9',
                }),
            );
            expect(subscriptionRepo.hasSubscription(userA, 0, '#2PP9')).toBe(false);
            expect(String(transport.sentMessages().at(-1)?.text)).toContain('отвязан от клана');
        });

        it('rejects non-positive limit configuration in TelegramBotService constructor', () => {
            expect(() => createHarness({ maxClansPerDestination: 0 })).toThrow(ValidationError);
            expect(() => createHarness({ maxTrackedClans: 0 })).toThrow(ValidationError);
            expect(() => createHarness({ maxTrackedClans: -1 })).toThrow(ValidationError);
        });
    });

    describe('bounded update retry for transient errors (#56)', () => {
        function createRecordingClock(initialMs = 1_700_000_000_000): {
            readonly clock: Clock;
            readonly sleepCalls: number[];
        } {
            let currentMs = initialMs;
            const sleepCalls: number[] = [];
            const clock: Clock = {
                now: () => new Date(currentMs),
                nowMs: () => currentMs,
                nowEpochSeconds: () => Math.floor(currentMs / 1000),
                sleep: (ms: number, signal?: AbortSignal) => {
                    if (signal?.aborted) {
                        const err = new Error('Operation was aborted');
                        err.name = 'AbortError';
                        return Promise.reject(err);
                    }
                    sleepCalls.push(ms);
                    currentMs += Math.max(0, ms);
                    return Promise.resolve();
                },
            };
            return { clock, sleepCalls };
        }

        it('retries /link on transient SQLITE_BUSY and SQLITE_LOCKED with exponential backoff + jitter, preserves rate limit and CoC lookup memoization, and succeeds on 3rd attempt', async () => {
            const { clock, sleepCalls } = createRecordingClock();
            const notify = vi.fn();
            const getCompleteClanData = vi
                .fn()
                .mockResolvedValue(
                    makeCompleteClanData({ tag: '#2PPLQ', name: 'Busy Recovery Clan' }),
                );

            const { service, transactionManager, subscriptionRepo, transport } = createHarness({
                clock,
                clanManager: { notify },
                cocApiClient: { getCompleteClanData },
                updateRetry: {
                    maxAttempts: 3,
                    baseDelayMs: 200,
                    maxDelayMs: 5_000,
                    jitterRatio: 0.25,
                    random: () => 0.5,
                },
            });

            const originalRetryInTx =
                transactionManager.retryInTransaction.bind(transactionManager);
            let txAttempt = 0;
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation((operation) => {
                    txAttempt += 1;
                    if (txAttempt === 1) {
                        throw new DatabaseError('database is busy', { sqliteCode: 'SQLITE_BUSY' });
                    }
                    if (txAttempt === 2) {
                        throw new DatabaseError('database table is locked', {
                            sqliteCode: 'SQLITE_LOCKED',
                        });
                    }
                    return originalRetryInTx(operation);
                });

            await service.handleUpdate(
                makeMessageUpdate({
                    updateId: 5601,
                    chatId: 9001,
                    chatType: 'private',
                    userId: 9001,
                    text: '/link #2PPLQ',
                }),
            );
            txSpy.mockRestore();

            expect(txAttempt).toBe(3);
            // Attempt 1 -> 200 + round(200 * 0.25 * 0.5) = 225ms
            // Attempt 2 -> 400 + round(400 * 0.25 * 0.5) = 450ms
            expect(sleepCalls).toEqual([225, 450]);
            expect(subscriptionRepo.hasSubscription(9001, 0, '#2PPLQ')).toBe(true);
            expect(getCompleteClanData).toHaveBeenCalledTimes(1);
            expect(notify).toHaveBeenCalledTimes(1);
            expect(transport.sentMessages()).toHaveLength(1);
            expect(String(transport.sentMessages()[0]?.text)).toContain(
                'Подключён клан <b>Busy Recovery Clan</b>',
            );

            // Rate limiter was consumed only once across all 3 attempts (user still has 4 slots left)
            for (const tag of ['#2PP1', '#2PP2', '#2PP3', '#2PP4']) {
                await service.handleUpdate(
                    makeMessageUpdate({
                        chatId: 9001,
                        chatType: 'private',
                        userId: 9001,
                        text: `/unlink ${tag}`,
                    }),
                );
            }
            expect(
                transport
                    .sentMessages()
                    .some((msg) => String(msg.text) === COMMAND_RATE_LIMIT_EXCEEDED_TEXT),
            ).toBe(false);
        });

        it('retries /unlink on transient SQLITE_BUSY and transient Telegram 503/HttpError without losing the original unlink confirmation', async () => {
            const { clock, sleepCalls } = createRecordingClock();
            const { service, clansRepo, subscriptionRepo, transactionManager, transport } =
                createHarness({
                    clock,
                    updateRetry: {
                        maxAttempts: 3,
                        baseDelayMs: 100,
                        maxDelayMs: 1_000,
                        jitterRatio: 0,
                    },
                });

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(9002, 0, 'Private Chat');
            subscriptionRepo.subscribeToChat(9002, 0, '#2PPLQ', 'management');

            // Case 1: transient SQLITE_BUSY on /unlink attempt 1, then sendMessage fails with HttpError on attempt 2,
            // and succeeds on attempt 3 with the original "отвязан от клана" message (not "не привязан").
            const originalRetryInTx =
                transactionManager.retryInTransaction.bind(transactionManager);
            let txCalls = 0;
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation((operation) => {
                    txCalls += 1;
                    if (txCalls === 1) {
                        throw new DatabaseError('busy snapshot', {
                            sqliteCode: 'SQLITE_BUSY_SNAPSHOT',
                        });
                    }
                    return originalRetryInTx(operation);
                });

            let sendCalls = 0;
            transport.sendMessageResponder = (payload) => {
                sendCalls += 1;
                if (sendCalls === 1) {
                    return Promise.reject(new HttpError('Network reset', new Error('ECONNRESET')));
                }
                return Promise.resolve({
                    ok: true,
                    result: {
                        message_id: 2000 + sendCalls,
                        date: 1_700_000_000,
                        chat: { id: Number(payload.chat_id), type: 'private' },
                        text: String(payload.text),
                    },
                });
            };

            await service.handleUpdate(
                makeMessageUpdate({
                    updateId: 5602,
                    chatId: 9002,
                    chatType: 'private',
                    userId: 9002,
                    text: '/unlink #2PPLQ',
                }),
            );
            txSpy.mockRestore();

            expect(txCalls).toBe(2);
            expect(sendCalls).toBe(2);
            expect(sleepCalls).toEqual([100, 200]);
            expect(subscriptionRepo.hasSubscription(9002, 0, '#2PPLQ')).toBe(false);
            expect(String(transport.sentMessages().at(-1)?.text)).toContain(
                'Готово! Личный чат отвязан от клана #2PPLQ.',
            );
        });

        it('respects Telegram 429 retry_after and retries 5xx on /link without duplicating DB commit or ClanManager.notify', async () => {
            const { clock, sleepCalls } = createRecordingClock();
            const notify = vi.fn();
            const { service, subscriptionRepo, transport } = createHarness({
                clock,
                clanManager: { notify },
                updateRetry: {
                    maxAttempts: 3,
                    baseDelayMs: 250,
                    maxDelayMs: 5_000,
                    jitterRatio: 0,
                },
            });

            transport.chatMembers.set(memberKey(-9003, 77), 'administrator');

            let getChatMemberCalls = 0;
            transport.getChatMemberResponder = () => {
                getChatMemberCalls += 1;
                if (getChatMemberCalls === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 429,
                        description: 'Too Many Requests: retry after 2',
                        parameters: { retry_after: 2 },
                    });
                }
                return Promise.resolve({
                    ok: true,
                    result: {
                        status: 'administrator',
                        user: { id: 77, is_bot: false, first_name: 'Admin' },
                    },
                });
            };

            let sendCalls = 0;
            transport.sendMessageResponder = (payload) => {
                sendCalls += 1;
                if (sendCalls === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 503,
                        description: 'Service Unavailable',
                    });
                }
                return Promise.resolve({
                    ok: true,
                    result: {
                        message_id: 2100 + sendCalls,
                        date: 1_700_000_000,
                        chat: { id: Number(payload.chat_id), type: 'supergroup' },
                        text: String(payload.text),
                    },
                });
            };

            await service.handleUpdate(
                makeMessageUpdate({
                    updateId: 5603,
                    chatId: -9003,
                    chatType: 'supergroup',
                    title: 'Retry Squad',
                    userId: 77,
                    text: '/link #2PPLQ',
                }),
            );

            // Attempt 1 failed on 429 retry_after=2 -> max(250, 2000) = 2000ms
            // Attempt 2 committed DB, failed on sendMessage 503 -> backoff 500ms
            // Attempt 3 re-sent committed confirmation without re-calling getChatMember or notify()
            expect(sleepCalls).toEqual([2_000, 500]);
            expect(getChatMemberCalls).toBe(2);
            expect(sendCalls).toBe(2);
            expect(notify).toHaveBeenCalledTimes(1);
            expect(subscriptionRepo.hasSubscription(-9003, 0, '#2PPLQ')).toBe(true);
            expect(String(transport.sentMessages().at(-1)?.text)).toContain(
                'Подключён клан #2PPLQ.',
            );
        });

        it('does not double-toggle settings:mirror when editMessageText fails transiently after DB commit', async () => {
            const { clock, sleepCalls } = createRecordingClock();
            const { service, clansRepo, subscriptionRepo, transport } = createHarness({
                clock,
                updateRetry: {
                    maxAttempts: 3,
                    baseDelayMs: 100,
                    jitterRatio: 0,
                },
            });

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(9004, 0, 'Owner');
            subscriptionRepo.subscribeToChat(9004, 0, '#2PPLQ', 'management');
            expect(subscriptionRepo.getSubscription(9004, 0, '#2PPLQ')?.mirrorRuleEnabled).toBe(
                false,
            );

            let editCalls = 0;
            transport.editMessageTextResponder = () => {
                editCalls += 1;
                if (editCalls === 1) {
                    return Promise.resolve({
                        ok: false,
                        error_code: 502,
                        description: 'Bad Gateway',
                    });
                }
                return Promise.resolve({ ok: true, result: true });
            };

            await service.handleUpdate(
                makeCallbackUpdate({
                    updateId: 5604,
                    queryId: 'mirror-retry-1',
                    chatId: 9004,
                    chatType: 'private',
                    userId: 9004,
                    data: 'settings:mirror:#2PPLQ',
                }),
            );

            expect(editCalls).toBe(2);
            expect(sleepCalls).toEqual([100]);
            expect(subscriptionRepo.getSubscription(9004, 0, '#2PPLQ')?.mirrorRuleEnabled).toBe(
                true,
            );
            expect(transport.answeredCallbackQueries()).toHaveLength(1);
            expect(String(transport.editedMessages().at(-1)?.text)).toContain(
                'Первая атака не по зеркалу: вкл',
            );
        });

        it('sends best-effort temporary error reply/alert when retries are exhausted on commands and callbacks', async () => {
            const { clock, sleepCalls } = createRecordingClock();
            const notify = vi.fn();
            const { service, clansRepo, subscriptionRepo, transactionManager, transport } =
                createHarness({
                    clock,
                    clanManager: { notify },
                    updateRetry: {
                        maxAttempts: 3,
                        baseDelayMs: 100,
                        jitterRatio: 0,
                    },
                });

            transport.chatMembers.set(memberKey(-9005, 88), 'administrator');
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    throw new DatabaseError('sqlite busy', { sqliteCode: 'SQLITE_BUSY' });
                });

            await service.handleUpdate(
                makeMessageUpdate({
                    updateId: 5605,
                    chatId: -9005,
                    chatType: 'supergroup',
                    title: 'Forum Group',
                    userId: 88,
                    messageThreadId: 42,
                    text: '/link #2PPLQ',
                }),
            );
            txSpy.mockRestore();

            expect(sleepCalls).toEqual([100, 200]);
            expect(notify).not.toHaveBeenCalled();
            expect(subscriptionRepo.hasSubscription(-9005, 42, '#2PPLQ')).toBe(false);
            expect(transport.sentMessages()).toHaveLength(1);
            expect(transport.sentMessages()[0]?.text).toBe(TEMPORARY_UPDATE_ERROR_TEXT);
            expect(transport.sentMessages()[0]?.message_thread_id).toBe(42);

            // Callback query exhausted on SQLITE_BUSY -> best-effort show_alert: true
            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(9006, 0, 'Owner');
            subscriptionRepo.subscribeToChat(9006, 0, '#2PPLQ', 'management');

            const readSpy = vi
                .spyOn(subscriptionRepo, 'getSubscriptionSummariesForDestination')
                .mockImplementation(() => {
                    throw new DatabaseError('database is locked');
                });

            await service.handleUpdate(
                makeCallbackUpdate({
                    updateId: 5606,
                    queryId: 'cb-exhausted-1',
                    chatId: 9006,
                    chatType: 'private',
                    userId: 9006,
                    data: 'clans:list',
                }),
            );
            readSpy.mockRestore();

            expect(sleepCalls).toEqual([100, 200, 100, 200]);
            expect(transport.answeredCallbackQueries()).toEqual([
                {
                    callback_query_id: 'cb-exhausted-1',
                    text: TEMPORARY_CALLBACK_ERROR_TEXT,
                    show_alert: true,
                },
            ]);
            expect(transport.editedMessages()).toHaveLength(0);

            // Even if best-effort sendMessage also fails with 503, update completes cleanly without throwing
            transport.sendMessageResponder = () =>
                Promise.resolve({
                    ok: false,
                    error_code: 503,
                    description: 'Service Unavailable',
                });
            await expect(
                service.handleUpdate(
                    makeMessageUpdate({
                        updateId: 5607,
                        chatId: 9006,
                        chatType: 'private',
                        userId: 9006,
                        text: '/start',
                    }),
                ),
            ).resolves.toBeUndefined();
        });

        it('retries my_chat_member idempotently on transient SQLITE_BUSY and makes zero Telegram HTTP calls', async () => {
            const { clock, sleepCalls } = createRecordingClock();
            const { service, clansRepo, subscriptionRepo, transactionManager, transport } =
                createHarness({
                    clock,
                    updateRetry: {
                        maxAttempts: 3,
                        baseDelayMs: 150,
                        jitterRatio: 0,
                    },
                });

            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(-9007, 0, 'Clan Group');
            subscriptionRepo.subscribeToChat(-9007, 0, '#2PPLQ', 'players');

            const originalRetryInTx =
                transactionManager.retryInTransaction.bind(transactionManager);
            let txCalls = 0;
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation((operation) => {
                    txCalls += 1;
                    if (txCalls === 1) {
                        throw new DatabaseError('sqlite busy', { sqliteCode: 'SQLITE_BUSY' });
                    }
                    return originalRetryInTx(operation);
                });

            const myChatMemberUpdate = {
                update_id: 5608,
                my_chat_member: {
                    chat: { id: -9007, type: 'group', title: 'Clan Group' },
                    from: { id: 100, is_bot: false, first_name: 'Admin' },
                    date: 1_700_000_000,
                    old_chat_member: {
                        status: 'administrator',
                        user: TEST_BOT_INFO,
                    },
                    new_chat_member: {
                        status: 'kicked',
                        user: TEST_BOT_INFO,
                    },
                },
            } as unknown as Update;

            await service.handleUpdate(myChatMemberUpdate);
            txSpy.mockRestore();

            expect(txCalls).toBe(2);
            expect(sleepCalls).toEqual([150]);
            expect(subscriptionRepo.hasSubscription(-9007, 0, '#2PPLQ')).toBe(false);
            expect(clansRepo.isClanTracked('#2PPLQ')).toBe(false);
            expect(transport.calls).toHaveLength(0);

            // Re-delivering the same my_chat_member update is a safe idempotent no-op
            await service.handleUpdate(myChatMemberUpdate);
            expect(transport.calls).toHaveLength(0);
        });

        it('skips permanent errors and malformed or unsupported updates without retrying or blocking getUpdates', async () => {
            const { clock, sleepCalls } = createRecordingClock();
            const { service, subscriptionRepo, transport } = createHarness({
                clock,
                updateRetry: {
                    maxAttempts: 3,
                    baseDelayMs: 250,
                    jitterRatio: 0,
                },
            });

            const controller = new AbortController();
            let pollCount = 0;

            transport.getUpdatesResponder = async (payload, signal) => {
                if (payload.limit === 1 || controller.signal.aborted) {
                    return { ok: true, result: [] };
                }

                pollCount += 1;

                if (pollCount === 1) {
                    // Malformed message (missing chat), malformed callback_query (missing message),
                    // malformed my_chat_member (missing new_chat_member), and unsupported update
                    return {
                        ok: true,
                        result: [
                            { update_id: 10, message: { message_id: 1, date: 1_700_000_000 } },
                            { update_id: 11, callback_query: { id: 'bad-cb' } },
                            {
                                update_id: 12,
                                my_chat_member: { chat: null },
                            },
                            { update_id: 13 },
                        ],
                    };
                }

                if (pollCount === 2) {
                    // Permanent Telegram 403 error on /start must NOT be retried
                    transport.failSendMessage = true;
                    return {
                        ok: true,
                        result: [
                            makeMessageUpdate({
                                updateId: 14,
                                chatId: 9010,
                                chatType: 'private',
                                userId: 9010,
                                text: '/start',
                            }),
                        ],
                    };
                }

                if (pollCount === 3) {
                    // Subsequent valid /link update still succeeds immediately
                    transport.failSendMessage = false;
                    return {
                        ok: true,
                        result: [
                            makeMessageUpdate({
                                updateId: 15,
                                chatId: 9010,
                                chatType: 'private',
                                userId: 9010,
                                text: '/link #2PPLQ',
                            }),
                        ],
                    };
                }

                return await new Promise<ApiResponse<unknown>>((_resolve, reject) => {
                    queueMicrotask(() => {
                        controller.abort();
                    });
                    signal?.addEventListener(
                        'abort',
                        () => {
                            const err = new Error('Aborted');
                            err.name = 'AbortError';
                            reject(err);
                        },
                        { once: true },
                    );
                });
            };

            await service.start(controller.signal);

            expect(pollCount).toBe(4);
            expect(sleepCalls).toEqual([]);
            expect(subscriptionRepo.hasSubscription(9010, 0, '#2PPLQ')).toBe(true);
            // 1 failed 403 sendMessage (not retried) + 1 successful /link reply
            expect(transport.sentMessages()).toHaveLength(2);
        });

        it('cancels retry backoff immediately on AbortSignal without running further attempts or sending error replies', async () => {
            const fakeClock = new FakeClock(1_700_000_000_000);
            const { service, transactionManager, subscriptionRepo, transport } = createHarness({
                clock: fakeClock,
                updateRetry: {
                    maxAttempts: 3,
                    baseDelayMs: 500,
                    jitterRatio: 0,
                },
            });

            let resolveEnteredSleep: (() => void) | undefined;
            const enteredSleep = new Promise<void>((resolve) => {
                resolveEnteredSleep = resolve;
            });
            const originalSleep = fakeClock.sleep.bind(fakeClock);
            vi.spyOn(fakeClock, 'sleep').mockImplementation((ms, signal) => {
                const promise = originalSleep(ms, signal);
                resolveEnteredSleep?.();
                return promise;
            });

            let attempts = 0;
            const txSpy = vi
                .spyOn(transactionManager, 'retryInTransaction')
                .mockImplementation(() => {
                    attempts += 1;
                    throw new DatabaseError('sqlite busy', { sqliteCode: 'SQLITE_BUSY' });
                });

            const controller = new AbortController();
            const updatePromise = service.handleUpdate(
                makeMessageUpdate({
                    updateId: 5610,
                    chatId: 9020,
                    chatType: 'private',
                    userId: 9020,
                    text: '/link #2PPLQ',
                }),
                controller.signal,
            );

            // Wait deterministically until the handler enters retry backoff sleep
            await enteredSleep;
            expect(attempts).toBe(1);
            expect(fakeClock.pendingSleepCount()).toBe(1);

            controller.abort();
            await updatePromise;
            txSpy.mockRestore();

            expect(attempts).toBe(1);
            expect(fakeClock.pendingSleepCount()).toBe(0);
            expect(subscriptionRepo.hasSubscription(9020, 0, '#2PPLQ')).toBe(false);
            expect(transport.sentMessages()).toHaveLength(0);
        });

        it('rejects invalid updateRetry configuration in TelegramBotService constructor', () => {
            expect(() => createHarness({ updateRetry: { maxAttempts: 0 } })).toThrow(
                ValidationError,
            );
            expect(() => createHarness({ updateRetry: { baseDelayMs: -1 } })).toThrow(
                ValidationError,
            );
            expect(() =>
                createHarness({ updateRetry: { baseDelayMs: 500, maxDelayMs: 100 } }),
            ).toThrow(ValidationError);
            expect(() => createHarness({ updateRetry: { jitterRatio: 1.5 } })).toThrow(
                ValidationError,
            );
            expect(() => createHarness({ updateRetry: { jitterRatio: -0.1 } })).toThrow(
                ValidationError,
            );
        });
    });
});
