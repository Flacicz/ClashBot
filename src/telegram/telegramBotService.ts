import { Bot, type BotConfig, type Context } from 'grammy';
import type { BotCommand as GrammyBotCommand, Chat, Message, Update } from 'grammy/types';

import { isCocApiError } from '../api/errors.js';
import type { ClashOfClansApi, CompleteClanData } from '../api/models.js';
import { SystemClock, type Clock } from '../common/clock.js';
import { DatabaseError, ValidationError } from '../common/errors.js';
import { escapeHtml } from '../common/formatUtils.js';
import { DEFAULT_MAX_TRACKED_CLANS } from '../config/configSchema.js';
import {
    type ClansRepo,
    type ClanSubscriptionSummary,
    type ClanwarRepo,
    type ClanwarsLeagueRepo,
    type DomainEventsRepo,
    type NotificationRepo,
    type RaidRepo,
    type SubscriptionRecord,
    type SubscriptionRepo,
    type SyncOutageRepo,
    type TransactionManager,
} from '../database/index.js';
import { createLogger, type Logger } from '../logging/logger.js';
import {
    getPresetCategories,
    toggleSubscriptionCategory,
    type SubscriptionPreset,
} from '../models/subscription.js';
import type { WakeableClanManager } from '../services/clanManager.js';
import {
    type TelegramDestinationLifecycle,
    TelegramSubscriptionLifecycle,
} from '../services/telegramSubscriptionLifecycle.js';
import type { AttackGuideCatalog } from './attackGuideCatalog.js';
import {
    type CallbackContext,
    type KnownCallbackData,
    parseCallbackContext,
    parseKnownCallbackData,
} from './callbackData.js';
import { ChatAccessGuard } from './chatAccessGuard.js';
import { ChatLifecycleHandler } from './chatLifecycleHandler.js';
import {
    CLAN_RELIABILITY_FORBIDDEN_TEXT,
    formatClanCardView,
    formatClanReliabilityView,
    formatClanRosterView,
    loadClanCardViewData,
    loadClanReliabilityViewData,
    loadClanRosterViewData,
} from './clanView.js';
import { CommandRateLimiter } from './commandRateLimiter.js';
import { type BotCommand, parseBotCommand } from './commands.js';
import {
    type InlineKeyboardMarkup,
    makeClanCardKeyboard,
    makeClanReliabilityViewKeyboard,
    makeClanRosterViewKeyboard,
    makeClanUnlinkConfirmKeyboard,
    makeClanUnlinkListKeyboard,
    makeClanViewKeyboard,
    makeGuideListKeyboard,
    makeGuideNavigationKeyboard,
    makeGuidesUnavailableKeyboard,
    makeHelpNavigationKeyboard,
    makeLinkInstructionsKeyboard,
    makeMirrorRuleToggleButton,
    makeMyClansListKeyboard,
    makeMyClansNavigationKeyboard,
    makeStartMenuKeyboard,
    makeStrategyListKeyboard,
    makeSubscriptionSettingsEntryKeyboard,
    makeSubscriptionSettingsKeyboard,
    makeTimezoneAllSelectKeyboard,
    makeTimezoneQuickSelectKeyboard,
    makeTownHallListKeyboard,
    makeViewBackToMenuKeyboard,
    makeViewClanPickerKeyboard,
    makeViewResultKeyboard,
} from './keyboards.js';
import {
    COMMAND_RATE_LIMIT_EXCEEDED_TEXT,
    formatAlreadyLinkedText,
    formatClanNotFoundText,
    formatDestinationClanLimitText,
    formatInstanceClanLimitText,
    formatLinkedClanText,
    LINK_INVALID_ARGUMENTS_TEXT,
    LINK_INVALID_TAG_TEXT,
} from './linkOnboarding.js';
import {
    CLANS_PAGE_SIZE,
    formatClanCardText,
    formatMyClansListText,
    formatUnlinkConfirmText,
    formatUnlinkListText,
    formatUnlinkResultText,
    paginateItems,
    resolveClanTrackingStatus,
} from './myClans.js';
import { formatRaidView, loadRaidViewData } from './raidView.js';
import {
    formatSubscriptionSettingsText,
    formatTimezoneAllSelectText,
    formatTimezoneQuickSelectText,
    LAST_CATEGORY_ALERT_TEXT,
} from './subscriptionSettings.js';
import { isSupportedTelegramChatType, resolveDefaultPreset } from './validation.js';
import {
    formatViewClanNotSubscribedText,
    formatViewClanSelectText,
    formatViewInvalidArgumentsText,
    formatViewInvalidTagText,
    formatViewNoClansText,
    resolveViewClanSubscription,
    VIEW_LOAD_ERROR_TEXT,
    type ViewCallbackSource,
    type ViewCommandName,
} from './viewCommon.js';
import { formatCwlView, loadCwlViewData } from './cwlView.js';
import { TelegramApiAdapter } from './telegramApiAdapter.js';
import {
    DEFAULT_UPDATE_RETRY_BASE_DELAY_MS,
    DEFAULT_UPDATE_RETRY_JITTER_RATIO,
    DEFAULT_UPDATE_RETRY_MAX_ATTEMPTS,
    DEFAULT_UPDATE_RETRY_MAX_DELAY_MS,
    isTransientSqliteError,
    resolveUpdateRetryConfig,
    TEMPORARY_CALLBACK_ERROR_TEXT,
    TEMPORARY_UPDATE_ERROR_TEXT,
    type UpdateRetryOptions,
    UpdateRetryRunner,
} from './updateRetryRunner.js';
import { formatWarView, loadWarViewData } from './warView.js';

export {
    DEFAULT_UPDATE_RETRY_BASE_DELAY_MS,
    DEFAULT_UPDATE_RETRY_JITTER_RATIO,
    DEFAULT_UPDATE_RETRY_MAX_ATTEMPTS,
    DEFAULT_UPDATE_RETRY_MAX_DELAY_MS,
    TEMPORARY_CALLBACK_ERROR_TEXT,
    TEMPORARY_UPDATE_ERROR_TEXT,
    type UpdateRetryOptions,
};

export const TELEGRAM_BOT_ALLOWED_UPDATES = [
    'message',
    'callback_query',
    'my_chat_member',
] as const;
export const DEFAULT_POLLING_TIMEOUT_SECONDS = 2;
export const DEFAULT_STOP_CONFIRMATION_TIMEOUT_MS = 2_000;
export const DEFAULT_MAX_CLANS_PER_DESTINATION = 5;
export const GUIDES_UNAVAILABLE_TEXT =
    'Раздел «Гайды по атакам» временно недоступен. Попробуйте позже.';
export const GUIDE_NOT_FOUND_TEXT = 'Гайд не найден или недоступен для выбранной ратуши.';

export const SUPERCELL_FAN_CONTENT_DISCLAIMER =
    'ClashBot — неофициальный фанатский проект, не связанный с Supercell и не одобренный ею. ' +
    'Подробнее: Supercell Fan Content Policy — https://supercell.com/en/fan-content-policy/';

export const TELEGRAM_BOT_COMMANDS: readonly GrammyBotCommand[] = [
    { command: 'start', description: 'Главное меню и гайды по атакам' },
    { command: 'war', description: 'Текущая война кланов: /war [#ТЕГ_КЛАНА]' },
    { command: 'cwl', description: 'Текущий сезон и раунд ЛВК: /cwl [#ТЕГ_КЛАНА]' },
    { command: 'raid', description: 'Текущий рейдовый уикенд: /raid [#ТЕГ_КЛАНА]' },
    { command: 'clan', description: 'Карточка клана и состав: /clan [#ТЕГ_КЛАНА]' },
    { command: 'help', description: 'Справка по командам, правам и пресетам' },
    { command: 'link', description: 'Подключить клан: /link #ТЕГ_КЛАНА' },
    { command: 'unlink', description: 'Отключить клан: /unlink #ТЕГ_КЛАНА' },
];

export const TELEGRAM_BOT_DESCRIPTION =
    'ClashBot — бот для мониторинга кланов Clash of Clans: отчёты по КВ, ЛВК и рейдам, ' +
    'напоминания об атаках, контроль нарушений и гайды по атакам.\n\n' +
    SUPERCELL_FAN_CONTENT_DISCLAIMER;

export const TELEGRAM_BOT_SHORT_DESCRIPTION =
    'Мониторинг кланов Clash of Clans. Неофициальный фанатский проект, не связанный с Supercell и не одобренный ею.';

const GENERAL_CHAT_THREAD_ID = 0;

const START_MENU_TEXT = 'Добро пожаловать! Выберите раздел:';
const HELP_TEXT =
    '❓ Помощь\n\n' +
    '<b>Команды:</b>\n' +
    '/start — главное меню и гайды по атакам\n' +
    '/war [#ТЕГ_КЛАНА] — текущая обычная КВ из локальной базы\n' +
    '/cwl [#ТЕГ_КЛАНА] — текущий сезон и раунд ЛВК из локальной базы\n' +
    '/raid [#ТЕГ_КЛАНА] — текущий рейдовый уикенд из локальной базы\n' +
    '/clan [#ТЕГ_КЛАНА] — карточка клана, настройки чата и состав из локальной базы\n' +
    '/help — эта справка\n' +
    '/link #ТЕГ_КЛАНА — подключить клан к чату или теме форума\n' +
    '/unlink #ТЕГ_КЛАНА — отключить клан\n\n' +
    'Кнопка «📋 Мои кланы» показывает подключённые кланы.\n\n' +
    '<b>Права:</b>\n' +
    'Команды просмотра (/war, /cwl, /raid, /clan) доступны любому участнику чата без прав администратора. ' +
    'В личном чате управлять подписками может владелец чата. В группе и супергруппе ' +
    'подключать и отключать кланы могут только администраторы и создатель группы; ' +
    'бот должен быть администратором группы.\n\n' +
    '<b>Пресеты подписки:</b>\n' +
    '• «Игроки» (по умолчанию для групп и тем) — итоги, напоминания и кадры\n' +
    '• «Руководство» (по умолчанию для личного чата) — дисциплина, аналитика и системные оповещения\n' +
    '• «Всё вместе» — все категории уведомлений\n\n' +
    SUPERCELL_FAN_CONTENT_DISCLAIMER;
const UNKNOWN_COMMAND_TEXT = 'Не знаю такой команды, см. /help';
const LINK_INSTRUCTIONS_TEXT =
    'Чтобы подключить клан, отправьте команду:\n\n' +
    '/link #ТЕГ_КЛАНА\n\n' +
    'Например:\n' +
    '/link #2PPLQ';
const ONLY_ADMIN_TEXT = 'Только администратор группы может управлять подключениями кланов.';
const ONLY_OWNER_TEXT = 'Только владелец чата может управлять подключениями кланов.';
const CARD_LOAD_ERROR_TEXT = 'Не удалось загрузить карточку клана. Попробуйте ещё раз позже.';
const UNLINK_LOAD_ERROR_TEXT =
    'Не удалось загрузить данные для отключения. Попробуйте ещё раз позже.';
const SETTINGS_ONLY_ADMIN_TEXT = 'Только администратор группы может изменять настройки подписки.';
const SETTINGS_ONLY_OWNER_TEXT = 'Только владелец чата может изменять настройки подписки.';
const SETTINGS_LOAD_ERROR_TEXT = 'Не удалось загрузить настройки. Попробуйте ещё раз позже.';
const SETTINGS_UPDATE_ERROR_TEXT = 'Не удалось обновить настройки. Попробуйте ещё раз позже.';

export type ClanLookupApiClient = Pick<ClashOfClansApi, 'getCompleteClanData'>;

export interface TelegramBotServiceDependencies {
    readonly telegramToken: string;
    readonly attackGuideCatalog: AttackGuideCatalog;
    readonly clansRepo: ClansRepo;
    readonly clanwarRepo?: ClanwarRepo;
    readonly clanwarsLeagueRepo?: ClanwarsLeagueRepo;
    readonly raidRepo?: RaidRepo;
    readonly subscriptionRepo: SubscriptionRepo;
    readonly syncOutageRepo?: SyncOutageRepo;
    readonly domainEventsRepo: DomainEventsRepo;
    readonly notificationRepo?: NotificationRepo;
    readonly transactionManager: TransactionManager;
    readonly destinationLifecycle?: TelegramDestinationLifecycle;
    readonly cocApiClient?: ClanLookupApiClient;
    readonly clanManager?: WakeableClanManager;
    readonly clock?: Clock;
    readonly maxClansPerDestination?: number;
    readonly maxTrackedClans?: number;
    readonly commandRateLimiter?: CommandRateLimiter;
    readonly logger?: Logger;
    readonly botConfig?: BotConfig<Context>;
    readonly pollingTimeoutSeconds?: number;
    readonly stopConfirmationTimeoutMs?: number;
    readonly updateRetry?: UpdateRetryOptions;
}

type ClanSubscriptionCommand = Extract<BotCommand, { readonly kind: 'link' | 'unlink' }>;
type ViewBotCommand = Extract<BotCommand, { readonly kind: 'view' }>;
type ViewCallbackData = Extract<
    KnownCallbackData,
    {
        readonly kind: 'view:open' | 'view:clan' | 'view:clan_roster' | 'view:clan_reliability';
    }
>;
type UnlinkCallbackData = Extract<
    KnownCallbackData,
    {
        readonly kind:
            | 'clans:unlink'
            | 'clans:unlink_list'
            | 'clans:unlink_ask'
            | 'clans:unlink_confirm'
            | 'clans:unlink_cancel';
    }
>;
interface UnlinkClanResult {
    readonly unlinked: boolean;
    readonly clanName: string | null;
}
type SettingsCallbackData = Extract<
    KnownCallbackData,
    {
        readonly kind:
            | 'settings:open'
            | 'settings:preset'
            | 'settings:category'
            | 'settings:mirror'
            | 'settings:tz'
            | 'settings:tzall'
            | 'settings:tzset';
    }
>;
type SettingsActionOutcome =
    | { readonly status: 'not_found' }
    | { readonly status: 'last_category' }
    | {
          readonly status: 'ready';
          readonly subscription: SubscriptionRecord;
          readonly clanName: string | null;
      };
type ClanLookupOutcome =
    | { readonly status: 'found'; readonly data: CompleteClanData }
    | { readonly status: 'not_found' }
    | { readonly status: 'unavailable' }
    | { readonly status: 'aborted' };
type LinkPrecheckOutcome =
    | { readonly status: 'proceed' }
    | {
          readonly status: 'already_linked';
          readonly subscription: SubscriptionRecord;
          readonly clanName: string;
      }
    | { readonly status: 'destination_limit_reached' }
    | { readonly status: 'instance_limit_reached' };
type LinkClanOutcome =
    | {
          readonly status: 'already_linked';
          readonly subscription: SubscriptionRecord;
          readonly clanName: string;
      }
    | { readonly status: 'destination_limit_reached' }
    | { readonly status: 'instance_limit_reached' }
    | {
          readonly status: 'linked_new_clan' | 'linked_existing_clan';
          readonly clanName: string;
      };

interface UpdateExecutionState {
    userCommandTarget?: {
        readonly chatId: number;
        readonly messageThreadId: number;
    };
    callbackContext?: CallbackContext;
    rateLimitPassed?: boolean;
    callbackAnswered?: boolean;
    linkLookup?: ClanLookupOutcome;
    linkCommittedReply?: {
        readonly text: string;
        readonly replyMarkup?: InlineKeyboardMarkup;
    };
    unlinkCommittedReply?: {
        readonly text: string;
    };
    unlinkCallbackCommitted?: UnlinkClanResult;
    settingsCallbackCommitted?: SettingsActionOutcome;
}

function assertPositiveInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new ValidationError(
            `TelegramBotService ${name} must be a positive integer, got ${String(value)}`,
            { context: { [name]: value } },
        );
    }
    return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function hasValidMessageChat(message: unknown): message is Message {
    if (!isRecord(message)) {
        return false;
    }
    const chat = message.chat;
    return isRecord(chat) && typeof chat.id === 'number' && Number.isSafeInteger(chat.id);
}

function extractValidSenderId(from: unknown): number | null {
    if (!isRecord(from)) {
        return null;
    }
    return typeof from.id === 'number' && Number.isSafeInteger(from.id) ? from.id : null;
}

function resolveChatTitle(chat: Chat): string {
    if ('title' in chat && typeof chat.title === 'string' && chat.title.length > 0) {
        return chat.title;
    }

    const firstName =
        'first_name' in chat && typeof chat.first_name === 'string' ? chat.first_name : '';
    const lastName =
        'last_name' in chat && typeof chat.last_name === 'string' ? chat.last_name : '';

    if (firstName.length > 0 && lastName.length > 0) {
        return `${firstName} ${lastName}`;
    }

    if (firstName.length > 0) {
        return firstName;
    }

    if ('username' in chat && typeof chat.username === 'string' && chat.username.length > 0) {
        return chat.username;
    }

    return 'Telegram-чат';
}

export class TelegramBotService {
    readonly bot: Bot;
    private readonly attackGuideCatalog: AttackGuideCatalog;
    private readonly clansRepo: ClansRepo;
    private readonly clanwarRepo?: ClanwarRepo;
    private readonly clanwarsLeagueRepo?: ClanwarsLeagueRepo;
    private readonly raidRepo?: RaidRepo;
    private readonly subscriptionRepo: SubscriptionRepo;
    private readonly syncOutageRepo?: SyncOutageRepo;
    private readonly domainEventsRepo: DomainEventsRepo;
    private readonly notificationRepo?: NotificationRepo;
    private readonly transactionManager: TransactionManager;
    private readonly cocApiClient?: ClanLookupApiClient;
    private readonly clanManager?: WakeableClanManager;
    private readonly clock: Clock;
    private readonly maxClansPerDestination: number;
    private readonly maxTrackedClans: number;
    private readonly commandRateLimiter: CommandRateLimiter;
    private readonly logger: Logger;
    private readonly pollingTimeoutSeconds: number;
    private readonly apiAdapter: TelegramApiAdapter;
    private readonly updateRetryRunner: UpdateRetryRunner;
    private readonly chatAccessGuard: ChatAccessGuard;
    private readonly chatLifecycleHandler: ChatLifecycleHandler;
    private activeSignal: AbortSignal | undefined;

    constructor(deps: TelegramBotServiceDependencies) {
        this.attackGuideCatalog = deps.attackGuideCatalog;
        this.clansRepo = deps.clansRepo;
        if (deps.clanwarRepo !== undefined) {
            this.clanwarRepo = deps.clanwarRepo;
        }
        if (deps.clanwarsLeagueRepo !== undefined) {
            this.clanwarsLeagueRepo = deps.clanwarsLeagueRepo;
        }
        if (deps.raidRepo !== undefined) {
            this.raidRepo = deps.raidRepo;
        }
        if (deps.syncOutageRepo !== undefined) {
            this.syncOutageRepo = deps.syncOutageRepo;
        }
        this.subscriptionRepo = deps.subscriptionRepo;
        this.domainEventsRepo = deps.domainEventsRepo;
        if (deps.notificationRepo !== undefined) {
            this.notificationRepo = deps.notificationRepo;
        }
        this.transactionManager = deps.transactionManager;
        let destinationLifecycle: TelegramDestinationLifecycle | undefined;
        if (deps.destinationLifecycle !== undefined) {
            destinationLifecycle = deps.destinationLifecycle;
        } else if (deps.notificationRepo !== undefined) {
            destinationLifecycle = new TelegramSubscriptionLifecycle({
                transactionManager: deps.transactionManager,
                clansRepo: deps.clansRepo,
                subscriptionRepo: deps.subscriptionRepo,
                domainEventsRepo: deps.domainEventsRepo,
                notificationRepo: deps.notificationRepo,
            });
        }
        if (deps.cocApiClient !== undefined) {
            this.cocApiClient = deps.cocApiClient;
        }
        if (deps.clanManager !== undefined) {
            this.clanManager = deps.clanManager;
        }
        this.clock = deps.clock ?? new SystemClock();
        this.maxClansPerDestination = assertPositiveInteger(
            deps.maxClansPerDestination ?? DEFAULT_MAX_CLANS_PER_DESTINATION,
            'maxClansPerDestination',
        );
        this.maxTrackedClans = assertPositiveInteger(
            deps.maxTrackedClans ?? DEFAULT_MAX_TRACKED_CLANS,
            'maxTrackedClans',
        );
        this.commandRateLimiter =
            deps.commandRateLimiter ?? new CommandRateLimiter({ clock: this.clock });
        this.logger = deps.logger ?? createLogger({ name: 'TelegramBotService' });
        this.pollingTimeoutSeconds = deps.pollingTimeoutSeconds ?? DEFAULT_POLLING_TIMEOUT_SECONDS;
        const stopConfirmationTimeoutMs =
            deps.stopConfirmationTimeoutMs ?? DEFAULT_STOP_CONFIRMATION_TIMEOUT_MS;
        const updateRetryConfig = resolveUpdateRetryConfig(deps.updateRetry);

        const defaultRequestTimeoutSeconds = Math.max(10, this.pollingTimeoutSeconds + 5);
        const mergedBotConfig: BotConfig<Context> = {
            ...deps.botConfig,
            client: {
                timeoutSeconds: defaultRequestTimeoutSeconds,
                ...deps.botConfig?.client,
            },
        };

        this.bot = new Bot(deps.telegramToken, mergedBotConfig);
        const getSignal = (): AbortSignal | undefined => this.activeSignal;
        this.apiAdapter = new TelegramApiAdapter({
            bot: this.bot,
            logger: this.logger,
            stopConfirmationTimeoutMs,
            metadata: {
                commands: TELEGRAM_BOT_COMMANDS,
                description: TELEGRAM_BOT_DESCRIPTION,
                shortDescription: TELEGRAM_BOT_SHORT_DESCRIPTION,
            },
            getSignal,
        });
        this.updateRetryRunner = new UpdateRetryRunner({
            clock: this.clock,
            logger: this.logger,
            apiAdapter: this.apiAdapter,
            getSignal,
            config: updateRetryConfig,
        });
        this.chatAccessGuard = new ChatAccessGuard({
            logger: this.logger,
            apiAdapter: this.apiAdapter,
            getSignal,
            isTransientError: (error: unknown) =>
                this.updateRetryRunner.classifyTransientUpdateError(error) !== null,
        });
        this.chatLifecycleHandler = new ChatLifecycleHandler({
            clansRepo: this.clansRepo,
            subscriptionRepo: this.subscriptionRepo,
            domainEventsRepo: this.domainEventsRepo,
            transactionManager: this.transactionManager,
            ...(destinationLifecycle !== undefined ? { destinationLifecycle } : {}),
            logger: this.logger,
        });

        this.apiAdapter.installTransportGuards();
        this.registerHandlers();
    }

    isRunning(): boolean {
        return this.bot.isRunning();
    }

    async handleUpdate(update: Update, signal?: AbortSignal): Promise<void> {
        if (signal === undefined) {
            await this.bot.handleUpdate(update);
            return;
        }

        const previousSignal = this.activeSignal;
        this.activeSignal = signal;
        try {
            await this.bot.handleUpdate(update);
        } finally {
            this.activeSignal = previousSignal;
        }
    }

    async start(signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) {
            return;
        }

        this.activeSignal = signal;
        let stopPromise: Promise<void> | undefined;

        const onAbort = (): void => {
            stopPromise = this.stop();
        };

        signal?.addEventListener('abort', onAbort, { once: true });

        try {
            await this.apiAdapter.syncBotMetadata(signal);
            if (signal?.aborted) {
                return;
            }

            await this.bot.start({
                allowed_updates: [...TELEGRAM_BOT_ALLOWED_UPDATES],
                timeout: this.pollingTimeoutSeconds,
                onStart: (botInfo) => {
                    this.logger.info(
                        { username: botInfo.username },
                        'TelegramBotService long polling started',
                    );
                },
            });
        } catch (error: unknown) {
            if (signal?.aborted || this.apiAdapter.isCancelledError(error)) {
                this.logger.info('TelegramBotService polling cancelled during shutdown');
                return;
            }
            throw error;
        } finally {
            signal?.removeEventListener('abort', onAbort);
            this.activeSignal = undefined;
            if (stopPromise !== undefined) {
                await stopPromise;
            }
        }
    }

    async stop(): Promise<void> {
        if (!this.bot.isRunning()) {
            return;
        }

        try {
            await this.bot.stop();
        } catch (error: unknown) {
            this.logger.warn(
                { err: error },
                'TelegramBotService stop confirmation request did not complete cleanly',
            );
        }
    }

    private registerHandlers(): void {
        this.bot.catch((botError) => {
            if (this.apiAdapter.isCancelledError(botError.error)) {
                this.logger.info(
                    { updateId: botError.ctx.update.update_id },
                    'Update processing cancelled during shutdown',
                );
                return;
            }

            this.logger.error(
                { err: botError.error, updateId: botError.ctx.update.update_id },
                'Failed to process Telegram update',
            );
        });

        this.bot.on('message', async (ctx) => {
            if (this.activeSignal?.aborted) {
                return;
            }
            const state: UpdateExecutionState = {};
            await this.updateRetryRunner.executeUpdateWithRetry({
                updateId: ctx.update.update_id,
                updateType: 'message',
                run: () => this.handleMessage(ctx.api, ctx.message, ctx.me.username, state),
                onExhausted: () =>
                    this.updateRetryRunner.sendBestEffortMessageError(ctx.api, state),
            });
        });

        this.bot.on('callback_query', async (ctx) => {
            if (this.activeSignal?.aborted) {
                return;
            }
            const state: UpdateExecutionState = {};
            await this.updateRetryRunner.executeUpdateWithRetry({
                updateId: ctx.update.update_id,
                updateType: 'callback_query',
                run: () => this.handleCallbackQuery(ctx.api, ctx.callbackQuery, state),
                onExhausted: () =>
                    this.updateRetryRunner.sendBestEffortCallbackError(ctx.api, state),
            });
        });

        this.bot.on('my_chat_member', async (ctx) => {
            if (this.activeSignal?.aborted) {
                return;
            }
            await this.updateRetryRunner.executeUpdateWithRetry({
                updateId: ctx.update.update_id,
                updateType: 'my_chat_member',
                run: () => {
                    this.chatLifecycleHandler.handleMyChatMember(ctx.myChatMember);
                    return Promise.resolve();
                },
            });
        });
    }

    private async handleMessage(
        api: Context['api'],
        rawMessage: unknown,
        ownBotUsername: string,
        state: UpdateExecutionState,
    ): Promise<void> {
        if (!hasValidMessageChat(rawMessage)) {
            this.logger.warn('Ignoring malformed message update without valid chat context');
            return;
        }
        const message = rawMessage;

        const migration = this.chatLifecycleHandler.extractChatMigration(message);
        if (migration !== null) {
            this.chatLifecycleHandler.handleChatMigration(
                migration.oldChatId,
                migration.newChatId,
                migration.newTitle,
            );
            return;
        }

        const text = 'text' in message && typeof message.text === 'string' ? message.text : '';
        const command = parseBotCommand(text);
        if (command === null) {
            return;
        }

        if (
            command.botUsername !== undefined &&
            command.botUsername.toLowerCase() !== ownBotUsername.toLowerCase()
        ) {
            return;
        }

        const chatId = message.chat.id;
        const messageThreadId =
            typeof message.message_thread_id === 'number' &&
            Number.isSafeInteger(message.message_thread_id)
                ? message.message_thread_id
                : GENERAL_CHAT_THREAD_ID;

        if (command.kind === 'start') {
            state.userCommandTarget = { chatId, messageThreadId };
            await this.sendStartMenu(api, chatId, messageThreadId);
            return;
        }

        if (command.kind === 'help') {
            state.userCommandTarget = { chatId, messageThreadId };
            await this.sendHelpMessage(api, chatId, messageThreadId);
            return;
        }

        if (command.kind === 'unknown') {
            if (message.chat.type === 'private') {
                state.userCommandTarget = { chatId, messageThreadId };
                await this.apiAdapter.sendHtmlMessage(
                    api,
                    chatId,
                    UNKNOWN_COMMAND_TEXT,
                    messageThreadId,
                );
            }
            return;
        }

        const userId = extractValidSenderId(message.from);
        if (userId === null) {
            this.logger.warn(
                { chatId, command: command.kind },
                'Ignoring command message without sender metadata',
            );
            return;
        }

        state.userCommandTarget = { chatId, messageThreadId };

        if (!state.rateLimitPassed) {
            const rateLimit = this.commandRateLimiter.consume(userId);
            if (!rateLimit.allowed) {
                this.logger.info(
                    {
                        chatId,
                        messageThreadId,
                        userId,
                        command: command.kind,
                        retryAfterMs: rateLimit.retryAfterMs,
                    },
                    'Rejected Telegram command due to per-user rate limit',
                );
                await this.apiAdapter.sendHtmlMessage(
                    api,
                    chatId,
                    COMMAND_RATE_LIMIT_EXCEEDED_TEXT,
                    messageThreadId,
                );
                return;
            }
            state.rateLimitPassed = true;
        }

        if (command.kind === 'view') {
            await this.handleViewCommand(api, chatId, messageThreadId, message.chat.type, command);
            return;
        }

        if (command.kind === 'link') {
            await this.handleLinkCommand(
                api,
                chatId,
                userId,
                messageThreadId,
                message.chat,
                command,
                state,
            );
            return;
        }

        await this.handleUnlinkCommand(
            api,
            chatId,
            userId,
            messageThreadId,
            message.chat,
            command,
            state,
        );
    }

    private async lookupClanForLink(clanTag: string): Promise<ClanLookupOutcome> {
        if (this.cocApiClient === undefined) {
            return { status: 'unavailable' };
        }

        try {
            const data = await this.cocApiClient.getCompleteClanData(clanTag, this.activeSignal);
            if (this.activeSignal?.aborted) {
                return { status: 'aborted' };
            }
            if (data === null) {
                return { status: 'not_found' };
            }
            return { status: 'found', data };
        } catch (error: unknown) {
            if (this.apiAdapter.isCancelledError(error)) {
                return { status: 'aborted' };
            }
            if (isCocApiError(error) && (error.kind === 'not_found' || error.statusCode === 404)) {
                return { status: 'not_found' };
            }

            this.logger.warn(
                { err: error, clanTag },
                'CoC API lookup failed during /link; falling back to deferred synchronization',
            );
            return { status: 'unavailable' };
        }
    }

    private evaluateLinkPrecheck(
        chatId: number,
        messageThreadId: number,
        clanTag: string,
    ): LinkPrecheckOutcome {
        const existing = this.subscriptionRepo.getSubscription(chatId, messageThreadId, clanTag);
        if (existing !== null) {
            return {
                status: 'already_linked',
                subscription: existing,
                clanName: this.clansRepo.getClanNameByTag(clanTag),
            };
        }

        if (
            this.subscriptionRepo.countSubscriptionsForDestination(chatId, messageThreadId) >=
            this.maxClansPerDestination
        ) {
            return { status: 'destination_limit_reached' };
        }

        if (
            !this.clansRepo.isClanTracked(clanTag) &&
            this.clansRepo.countTrackedClans() >= this.maxTrackedClans
        ) {
            return { status: 'instance_limit_reached' };
        }

        return { status: 'proceed' };
    }

    private linkClanToChat(
        chatId: number,
        messageThreadId: number,
        title: string,
        clanTag: string,
        preset: SubscriptionPreset,
        clanData: CompleteClanData | null,
    ): LinkClanOutcome {
        return this.transactionManager.retryInTransaction((): LinkClanOutcome => {
            const precheck = this.evaluateLinkPrecheck(chatId, messageThreadId, clanTag);
            if (precheck.status !== 'proceed') {
                return precheck;
            }

            const alreadyTrackedByOtherChats =
                this.subscriptionRepo.hasSubscriptionsForClan(clanTag);

            if (clanData !== null) {
                this.clansRepo.saveClan({ ...clanData.clan, tag: clanTag });
                this.clansRepo.enableTracking(clanTag);
                this.clansRepo.saveClanSnapshot({ ...clanData.clanSnapshot, clanTag });
            } else {
                this.clansRepo.insertMinimalClan(clanTag);
            }

            this.subscriptionRepo.saveTelegramChat(chatId, messageThreadId, title);
            this.subscriptionRepo.subscribeToChat(chatId, messageThreadId, clanTag, preset);

            return {
                status: alreadyTrackedByOtherChats ? 'linked_existing_clan' : 'linked_new_clan',
                clanName: this.clansRepo.getClanNameByTag(clanTag),
            };
        });
    }

    private unlinkClanFromChatWithName(
        chatId: number,
        messageThreadId: number,
        clanTag: string,
    ): UnlinkClanResult {
        return this.transactionManager.retryInTransaction(() => {
            const subscriptionId = this.subscriptionRepo.getSubscriptionId(
                chatId,
                messageThreadId,
                clanTag,
            );
            if (subscriptionId === null) {
                return { unlinked: false, clanName: null };
            }

            const clanName = this.clansRepo.getClanNameByTag(clanTag);
            this.domainEventsRepo.cancelForSubscription(subscriptionId);
            this.subscriptionRepo.unsubscribeFromChat(chatId, messageThreadId, clanTag);

            if (!this.subscriptionRepo.hasSubscriptionsForChat(chatId, messageThreadId)) {
                this.subscriptionRepo.deleteTelegramChat(chatId, messageThreadId);
            }

            if (!this.subscriptionRepo.hasSubscriptionsForClan(clanTag)) {
                this.clansRepo.disableTracking(clanTag);
            }

            return { unlinked: true, clanName };
        });
    }

    private unlinkClanFromChat(chatId: number, messageThreadId: number, clanTag: string): boolean {
        return this.unlinkClanFromChatWithName(chatId, messageThreadId, clanTag).unlinked;
    }

    private async handleLinkCommand(
        api: Context['api'],
        chatId: number,
        userId: number,
        messageThreadId: number,
        chat: Chat,
        command: ClanSubscriptionCommand,
        state: UpdateExecutionState,
    ): Promise<void> {
        if (state.linkCommittedReply !== undefined) {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                state.linkCommittedReply.text,
                messageThreadId,
                state.linkCommittedReply.replyMarkup,
            );
            return;
        }

        const defaultPreset = resolveDefaultPreset(chat.type);
        if (defaultPreset === null) {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                'Этот тип Telegram-чата пока не поддерживается для привязки.',
                messageThreadId,
            );
            return;
        }

        if (command.status === 'invalid_arguments') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                LINK_INVALID_ARGUMENTS_TEXT,
                messageThreadId,
            );
            return;
        }

        if (command.status === 'invalid_clan_tag') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                LINK_INVALID_TAG_TEXT,
                messageThreadId,
            );
            return;
        }

        const canManage = await this.chatAccessGuard.ensureCanManageChat({
            api,
            chatId,
            userId,
            chatType: chat.type,
            errorLogMessage: 'Failed to check permissions for /link',
            response: {
                kind: 'message',
                messageThreadId,
                deniedText: ONLY_ADMIN_TEXT,
            },
        });
        if (!canManage) {
            return;
        }

        const title = resolveChatTitle(chat);
        const { clanTag } = command;

        let precheck: LinkPrecheckOutcome;
        try {
            precheck = this.evaluateLinkPrecheck(chatId, messageThreadId, clanTag);
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, chatId, clanTag },
                    'Failed to check existing subscription or limits for /link',
                );
                await this.apiAdapter.sendHtmlMessage(
                    api,
                    chatId,
                    'Не удалось сохранить привязку. Попробуйте ещё раз позже.',
                    messageThreadId,
                );
                return;
            }
            throw error;
        }

        if (precheck.status === 'already_linked') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatAlreadyLinkedText({
                    clanTag,
                    clanName: precheck.clanName,
                    categories: precheck.subscription.categories,
                    chatType: chat.type,
                    messageThreadId,
                }),
                messageThreadId,
                makeSubscriptionSettingsEntryKeyboard(clanTag),
            );
            return;
        }

        if (precheck.status === 'destination_limit_reached') {
            this.logger.info(
                {
                    chatId,
                    messageThreadId,
                    userId,
                    clanTag,
                    maxClansPerDestination: this.maxClansPerDestination,
                },
                'Rejected /link because Telegram destination reached clan limit',
            );
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatDestinationClanLimitText(this.maxClansPerDestination, messageThreadId),
                messageThreadId,
            );
            return;
        }

        if (precheck.status === 'instance_limit_reached') {
            this.logger.info(
                {
                    chatId,
                    messageThreadId,
                    userId,
                    clanTag,
                    maxTrackedClans: this.maxTrackedClans,
                },
                'Rejected /link because instance reached tracked clans limit',
            );
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatInstanceClanLimitText(this.maxTrackedClans),
                messageThreadId,
            );
            return;
        }

        const lookup = state.linkLookup ?? (await this.lookupClanForLink(clanTag));
        if (lookup.status === 'aborted' || this.activeSignal?.aborted) {
            return;
        }
        state.linkLookup = lookup;

        if (lookup.status === 'not_found') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatClanNotFoundText(clanTag),
                messageThreadId,
            );
            return;
        }

        const clanData = lookup.status === 'found' ? lookup.data : null;

        let linkOutcome: LinkClanOutcome;
        try {
            linkOutcome = this.linkClanToChat(
                chatId,
                messageThreadId,
                title,
                clanTag,
                defaultPreset,
                clanData,
            );
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error({ err: error, chatId, clanTag }, 'Failed to link clan to chat');
                await this.apiAdapter.sendHtmlMessage(
                    api,
                    chatId,
                    'Не удалось сохранить привязку. Попробуйте ещё раз позже.',
                    messageThreadId,
                );
                return;
            }
            throw error;
        }

        if (linkOutcome.status === 'already_linked') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatAlreadyLinkedText({
                    clanTag,
                    clanName: linkOutcome.clanName,
                    categories: linkOutcome.subscription.categories,
                    chatType: chat.type,
                    messageThreadId,
                }),
                messageThreadId,
                makeSubscriptionSettingsEntryKeyboard(clanTag),
            );
            return;
        }

        if (linkOutcome.status === 'destination_limit_reached') {
            this.logger.info(
                {
                    chatId,
                    messageThreadId,
                    userId,
                    clanTag,
                    maxClansPerDestination: this.maxClansPerDestination,
                },
                'Rejected /link in transaction because Telegram destination reached clan limit',
            );
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatDestinationClanLimitText(this.maxClansPerDestination, messageThreadId),
                messageThreadId,
            );
            return;
        }

        if (linkOutcome.status === 'instance_limit_reached') {
            this.logger.info(
                {
                    chatId,
                    messageThreadId,
                    userId,
                    clanTag,
                    maxTrackedClans: this.maxTrackedClans,
                },
                'Rejected /link in transaction because instance reached tracked clans limit',
            );
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatInstanceClanLimitText(this.maxTrackedClans),
                messageThreadId,
            );
            return;
        }

        this.clanManager?.notify();

        const responseText = formatLinkedClanText({
            clanTag,
            clanName: linkOutcome.clanName,
            ...(clanData !== null
                ? {
                      membersCount: clanData.clanSnapshot.membersCount,
                      isWarLogPublic: clanData.clanSnapshot.isWarLogPublic,
                  }
                : {}),
            preset: defaultPreset,
            alreadyTrackedByOtherChats: linkOutcome.status === 'linked_existing_clan',
            syncDeferred: lookup.status === 'unavailable',
            chatType: chat.type,
            messageThreadId,
        });

        const replyMarkup = makeSubscriptionSettingsEntryKeyboard(clanTag);
        state.linkCommittedReply = {
            text: responseText,
            replyMarkup,
        };

        await this.apiAdapter.sendHtmlMessage(
            api,
            chatId,
            responseText,
            messageThreadId,
            replyMarkup,
        );
    }

    private async handleUnlinkCommand(
        api: Context['api'],
        chatId: number,
        userId: number,
        messageThreadId: number,
        chat: Chat,
        command: ClanSubscriptionCommand,
        state: UpdateExecutionState,
    ): Promise<void> {
        if (state.unlinkCommittedReply !== undefined) {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                state.unlinkCommittedReply.text,
                messageThreadId,
            );
            return;
        }

        if (!isSupportedTelegramChatType(chat.type)) {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                'Этот тип Telegram-чата пока не поддерживается для отвязки.',
                messageThreadId,
            );
            return;
        }

        if (command.status === 'invalid_arguments') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                'Использование: /unlink #ТЕГ_КЛАНА\nНапример: /unlink #2PPLQ',
                messageThreadId,
            );
            return;
        }

        if (command.status === 'invalid_clan_tag') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                'Некорректный тег клана. Используйте формат #TAG или TAG.',
                messageThreadId,
            );
            return;
        }

        const canManage = await this.chatAccessGuard.ensureCanManageChat({
            api,
            chatId,
            userId,
            chatType: chat.type,
            errorLogMessage: 'Failed to check permissions for /unlink',
            response: {
                kind: 'message',
                messageThreadId,
                deniedText: ONLY_ADMIN_TEXT,
            },
        });
        if (!canManage) {
            return;
        }

        const { clanTag } = command;
        let unlinked: boolean;
        try {
            unlinked = this.unlinkClanFromChat(chatId, messageThreadId, clanTag);
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, chatId, clanTag },
                    'Failed to unlink clan from chat',
                );
                await this.apiAdapter.sendHtmlMessage(
                    api,
                    chatId,
                    'Не удалось отвязать чат. Попробуйте ещё раз позже.',
                    messageThreadId,
                );
                return;
            }
            throw error;
        }

        const replyText = unlinked
            ? `Готово! ${chat.type === 'private' ? 'Личный чат' : 'Общий чат'} отвязан от клана ${clanTag}.`
            : `Этот чат не привязан к клану ${clanTag}.`;
        state.unlinkCommittedReply = { text: replyText };
        await this.apiAdapter.sendHtmlMessage(api, chatId, replyText, messageThreadId);
    }

    private renderViewScreen(
        view: ViewCommandName,
        subscription: ClanSubscriptionSummary,
        source: ViewCallbackSource,
    ): { readonly text: string; readonly keyboard: InlineKeyboardMarkup } {
        const renderers: Readonly<
            Record<
                ViewCommandName,
                (target: ClanSubscriptionSummary) => {
                    readonly text: string;
                    readonly keyboard: InlineKeyboardMarkup;
                }
            >
        > = {
            war: (target) => {
                if (this.clanwarRepo === undefined) {
                    throw new DatabaseError(
                        '[TelegramBotService] ClanwarRepo is required for /war view',
                        { context: { clanTag: target.clanTag, view } },
                    );
                }
                const nowEpochSeconds = this.clock.nowEpochSeconds();
                const warViewData = loadWarViewData(
                    {
                        clanwarRepo: this.clanwarRepo,
                        clansRepo: this.clansRepo,
                    },
                    target,
                    nowEpochSeconds,
                );
                return {
                    text: formatWarView(warViewData, nowEpochSeconds),
                    keyboard: makeViewResultKeyboard('war', target.clanTag, source),
                };
            },
            cwl: (target) => {
                if (this.clanwarRepo === undefined || this.clanwarsLeagueRepo === undefined) {
                    throw new DatabaseError(
                        '[TelegramBotService] ClanwarRepo and ClanwarsLeagueRepo are required for /cwl view',
                        { context: { clanTag: target.clanTag, view } },
                    );
                }
                const nowEpochSeconds = this.clock.nowEpochSeconds();
                const cwlViewData = loadCwlViewData(
                    {
                        clanwarRepo: this.clanwarRepo,
                        clanwarsLeagueRepo: this.clanwarsLeagueRepo,
                        clansRepo: this.clansRepo,
                    },
                    target,
                    nowEpochSeconds,
                );
                return {
                    text: formatCwlView(cwlViewData, nowEpochSeconds),
                    keyboard: makeViewResultKeyboard('cwl', target.clanTag, source),
                };
            },
            raid: (target) => {
                if (this.raidRepo === undefined) {
                    throw new DatabaseError(
                        '[TelegramBotService] RaidRepo is required for /raid view',
                        { context: { clanTag: target.clanTag, view } },
                    );
                }
                const nowEpochSeconds = this.clock.nowEpochSeconds();
                const raidViewData = loadRaidViewData(
                    {
                        raidRepo: this.raidRepo,
                        clansRepo: this.clansRepo,
                    },
                    target,
                    nowEpochSeconds,
                );
                return {
                    text: formatRaidView(raidViewData, nowEpochSeconds),
                    keyboard: makeViewResultKeyboard('raid', target.clanTag, source),
                };
            },
            clan: (target) => {
                const nowEpochSeconds = this.clock.nowEpochSeconds();
                const clanCardData = loadClanCardViewData({ clansRepo: this.clansRepo }, target);
                return {
                    text: formatClanCardView(clanCardData, nowEpochSeconds),
                    keyboard: makeClanViewKeyboard(
                        target.clanTag,
                        source,
                        target.categories.discipline,
                    ),
                };
            },
        };

        return renderers[view](subscription);
    }

    private renderClanRosterScreen(
        subscription: ClanSubscriptionSummary,
        source: ViewCallbackSource,
    ): { readonly text: string; readonly keyboard: InlineKeyboardMarkup } {
        const nowEpochSeconds = this.clock.nowEpochSeconds();
        const rosterData = loadClanRosterViewData({ clansRepo: this.clansRepo }, subscription);
        return {
            text: formatClanRosterView(rosterData, nowEpochSeconds),
            keyboard: makeClanRosterViewKeyboard(subscription.clanTag, source),
        };
    }

    private renderClanReliabilityScreen(
        subscription: ClanSubscriptionSummary,
        source: ViewCallbackSource,
    ): { readonly text: string; readonly keyboard: InlineKeyboardMarkup } {
        if (this.clanwarRepo === undefined) {
            throw new DatabaseError(
                '[TelegramBotService] ClanwarRepo is required for /clan reliability view',
                { context: { clanTag: subscription.clanTag, view: 'clan_reliability' } },
            );
        }
        const nowEpochSeconds = this.clock.nowEpochSeconds();
        const reliabilityData = loadClanReliabilityViewData(
            {
                clansRepo: this.clansRepo,
                clanwarRepo: this.clanwarRepo,
                ...(this.syncOutageRepo !== undefined
                    ? { syncOutageRepo: this.syncOutageRepo }
                    : {}),
            },
            subscription,
        );
        return {
            text: formatClanReliabilityView(reliabilityData, nowEpochSeconds),
            keyboard: makeClanReliabilityViewKeyboard(subscription.clanTag, source),
        };
    }

    private async handleViewCommand(
        api: Context['api'],
        chatId: number,
        messageThreadId: number,
        chatType: string,
        command: ViewBotCommand,
    ): Promise<void> {
        if (!isSupportedTelegramChatType(chatType)) {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                'Этот тип Telegram-чата пока не поддерживается.',
                messageThreadId,
            );
            return;
        }

        if (command.status === 'invalid_arguments') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatViewInvalidArgumentsText(command.view),
                messageThreadId,
            );
            return;
        }

        if (command.status === 'invalid_clan_tag') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatViewInvalidTagText(command.view),
                messageThreadId,
            );
            return;
        }

        let subscriptions: ClanSubscriptionSummary[];
        try {
            subscriptions = this.subscriptionRepo.getSubscriptionSummariesForDestination(
                chatId,
                messageThreadId,
            );
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, chatId, messageThreadId, view: command.view },
                    'Failed to load subscriptions for view command',
                );
                await this.apiAdapter.sendHtmlMessage(
                    api,
                    chatId,
                    VIEW_LOAD_ERROR_TEXT,
                    messageThreadId,
                );
                return;
            }
            throw error;
        }

        const resolution = resolveViewClanSubscription(subscriptions, command.clanTag);

        if (resolution.status === 'no_clans') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatViewNoClansText(),
                messageThreadId,
            );
            return;
        }

        if (resolution.status === 'not_subscribed') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatViewClanNotSubscribedText(resolution.clanTag),
                messageThreadId,
            );
            return;
        }

        if (resolution.status === 'select_clan') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                formatViewClanSelectText(command.view),
                messageThreadId,
                makeViewClanPickerKeyboard(command.view, resolution.subscriptions, 'command'),
            );
            return;
        }

        let screen: { readonly text: string; readonly keyboard: InlineKeyboardMarkup };
        try {
            screen = this.renderViewScreen(command.view, resolution.subscription, 'command');
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    {
                        err: error,
                        chatId,
                        messageThreadId,
                        clanTag: resolution.subscription.clanTag,
                        view: command.view,
                    },
                    'Failed to render SQLite view for command',
                );
                await this.apiAdapter.sendHtmlMessage(
                    api,
                    chatId,
                    VIEW_LOAD_ERROR_TEXT,
                    messageThreadId,
                );
                return;
            }
            throw error;
        }

        await this.apiAdapter.sendHtmlMessage(
            api,
            chatId,
            screen.text,
            messageThreadId,
            screen.keyboard,
        );
    }

    private async handleViewCallback(
        api: Context['api'],
        context: CallbackContext,
        callbackData: ViewCallbackData,
        state: UpdateExecutionState,
    ): Promise<void> {
        if (!isSupportedTelegramChatType(context.chatType)) {
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: 'Этот тип Telegram-чата пока не поддерживается.',
                    show_alert: true,
                },
                state,
            );
            return;
        }

        const logView =
            callbackData.kind === 'view:open' || callbackData.kind === 'view:clan'
                ? callbackData.view
                : callbackData.kind;

        if (!state.rateLimitPassed) {
            const rateLimit = this.commandRateLimiter.consume(context.userId);
            if (!rateLimit.allowed) {
                this.logger.info(
                    {
                        chatId: context.chatId,
                        messageThreadId: context.messageThreadId,
                        userId: context.userId,
                        callbackKind: callbackData.kind,
                        view: logView,
                        retryAfterMs: rateLimit.retryAfterMs,
                    },
                    'Rejected Telegram view callback due to per-user rate limit',
                );
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    {
                        text: COMMAND_RATE_LIMIT_EXCEEDED_TEXT,
                        show_alert: true,
                    },
                    state,
                );
                return;
            }
            state.rateLimitPassed = true;
        }

        if (callbackData.kind === 'view:open') {
            let subscriptions: ClanSubscriptionSummary[];
            try {
                subscriptions = this.subscriptionRepo.getSubscriptionSummariesForDestination(
                    context.chatId,
                    context.messageThreadId,
                );
            } catch (error: unknown) {
                if (isTransientSqliteError(error)) {
                    throw error;
                }
                if (error instanceof DatabaseError) {
                    this.logger.error(
                        {
                            err: error,
                            chatId: context.chatId,
                            messageThreadId: context.messageThreadId,
                            view: callbackData.view,
                        },
                        'Failed to load subscriptions for view callback',
                    );
                    await this.apiAdapter.safeAnswerCallbackQuery(
                        api,
                        context.queryId,
                        {
                            text: VIEW_LOAD_ERROR_TEXT,
                            show_alert: true,
                        },
                        state,
                    );
                    return;
                }
                throw error;
            }

            const resolution = resolveViewClanSubscription(subscriptions, null);

            if (resolution.status === 'no_clans') {
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.apiAdapter.editHtmlMessage(
                    api,
                    context.chatId,
                    context.messageId,
                    formatViewNoClansText(),
                    makeViewBackToMenuKeyboard(),
                );
                return;
            }

            if (resolution.status === 'select_clan') {
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.apiAdapter.editHtmlMessage(
                    api,
                    context.chatId,
                    context.messageId,
                    formatViewClanSelectText(callbackData.view),
                    makeViewClanPickerKeyboard(callbackData.view, resolution.subscriptions, 'menu'),
                );
                return;
            }

            if (resolution.status !== 'ready') {
                return;
            }

            let screen: { readonly text: string; readonly keyboard: InlineKeyboardMarkup };
            try {
                screen = this.renderViewScreen(callbackData.view, resolution.subscription, 'menu');
            } catch (error: unknown) {
                if (isTransientSqliteError(error)) {
                    throw error;
                }
                if (error instanceof DatabaseError) {
                    this.logger.error(
                        {
                            err: error,
                            chatId: context.chatId,
                            messageThreadId: context.messageThreadId,
                            clanTag: resolution.subscription.clanTag,
                            view: callbackData.view,
                        },
                        'Failed to render SQLite view for menu callback',
                    );
                    await this.apiAdapter.safeAnswerCallbackQuery(
                        api,
                        context.queryId,
                        {
                            text: VIEW_LOAD_ERROR_TEXT,
                            show_alert: true,
                        },
                        state,
                    );
                    return;
                }
                throw error;
            }

            await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
            if (this.activeSignal?.aborted) {
                return;
            }
            await this.apiAdapter.editHtmlMessage(
                api,
                context.chatId,
                context.messageId,
                screen.text,
                screen.keyboard,
            );
            return;
        }

        let subscription: ClanSubscriptionSummary | null;
        try {
            subscription = this.subscriptionRepo.getSubscriptionSummary(
                context.chatId,
                context.messageThreadId,
                callbackData.clanTag,
            );
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    {
                        err: error,
                        chatId: context.chatId,
                        messageThreadId: context.messageThreadId,
                        clanTag: callbackData.clanTag,
                        view: logView,
                    },
                    'Failed to load subscription for view clan callback',
                );
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    {
                        text: VIEW_LOAD_ERROR_TEXT,
                        show_alert: true,
                    },
                    state,
                );
                return;
            }
            throw error;
        }

        if (subscription === null) {
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: formatViewClanNotSubscribedText(callbackData.clanTag),
                    show_alert: true,
                },
                state,
            );
            return;
        }

        if (callbackData.kind === 'view:clan_reliability' && !subscription.categories.discipline) {
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: CLAN_RELIABILITY_FORBIDDEN_TEXT,
                    show_alert: true,
                },
                state,
            );
            return;
        }

        let screen: { readonly text: string; readonly keyboard: InlineKeyboardMarkup };
        try {
            if (callbackData.kind === 'view:clan_roster') {
                screen = this.renderClanRosterScreen(subscription, callbackData.source);
            } else if (callbackData.kind === 'view:clan_reliability') {
                screen = this.renderClanReliabilityScreen(subscription, callbackData.source);
            } else {
                screen = this.renderViewScreen(
                    callbackData.view,
                    subscription,
                    callbackData.source,
                );
            }
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    {
                        err: error,
                        chatId: context.chatId,
                        messageThreadId: context.messageThreadId,
                        clanTag: subscription.clanTag,
                        view: logView,
                    },
                    'Failed to render SQLite view for clan callback',
                );
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    {
                        text: VIEW_LOAD_ERROR_TEXT,
                        show_alert: true,
                    },
                    state,
                );
                return;
            }
            throw error;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
        if (this.activeSignal?.aborted) {
            return;
        }
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            screen.text,
            screen.keyboard,
        );
    }

    private async handleCallbackQuery(
        api: Context['api'],
        callbackQuery: unknown,
        state: UpdateExecutionState,
    ): Promise<void> {
        const context = parseCallbackContext(callbackQuery);
        if (context === null) {
            this.logger.warn('Ignoring invalid callback query without required message context');
            return;
        }
        state.callbackContext = context;

        const callbackData = parseKnownCallbackData(context.data);
        if (callbackData === null) {
            await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
            this.logger.warn({ callbackData: context.data }, 'Ignoring invalid callback data');
            return;
        }

        if (
            callbackData.kind === 'view:open' ||
            callbackData.kind === 'view:clan' ||
            callbackData.kind === 'view:clan_roster' ||
            callbackData.kind === 'view:clan_reliability'
        ) {
            await this.handleViewCallback(api, context, callbackData, state);
            return;
        }

        if (callbackData.kind === 'clans:list') {
            await this.handleMyClansCallback(api, context, callbackData.page, state);
            return;
        }

        if (callbackData.kind === 'clans:card') {
            await this.handleClanCardCallback(
                api,
                context,
                callbackData.clanTag,
                callbackData.page,
                state,
            );
            return;
        }

        if (
            callbackData.kind === 'clans:unlink' ||
            callbackData.kind === 'clans:unlink_list' ||
            callbackData.kind === 'clans:unlink_ask' ||
            callbackData.kind === 'clans:unlink_confirm' ||
            callbackData.kind === 'clans:unlink_cancel'
        ) {
            await this.handleUnlinkCallback(api, context, callbackData, state);
            return;
        }

        if (
            callbackData.kind === 'settings:open' ||
            callbackData.kind === 'settings:preset' ||
            callbackData.kind === 'settings:category' ||
            callbackData.kind === 'settings:mirror' ||
            callbackData.kind === 'settings:tz' ||
            callbackData.kind === 'settings:tzall' ||
            callbackData.kind === 'settings:tzset'
        ) {
            await this.handleSettingsCallback(api, context, callbackData, state);
            return;
        }

        if (callbackData.kind === 'guides:guide') {
            if (!this.attackGuideCatalog.isAvailable) {
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.handleGuidesUnavailableCallback(api, context);
                return;
            }
            await this.handleVideoGuideCallback(
                api,
                context,
                callbackData.townHall,
                callbackData.guideId,
                state,
            );
            return;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);

        if (this.activeSignal?.aborted) {
            return;
        }

        switch (callbackData.kind) {
            case 'menu:start':
                await this.handleMainMenuCallback(api, context);
                break;
            case 'help:main':
                await this.handleHelpCallback(api, context);
                break;
            case 'clans:link':
                await this.handleLinkInstructionsCallback(api, context);
                break;
            case 'guides:townhalls':
                if (!this.attackGuideCatalog.isAvailable) {
                    await this.handleGuidesUnavailableCallback(api, context);
                    break;
                }
                await this.handleTownHallListCallback(api, context);
                break;
            case 'guides:townhall':
                if (!this.attackGuideCatalog.isAvailable) {
                    await this.handleGuidesUnavailableCallback(api, context);
                    break;
                }
                await this.handleStrategyListCallback(api, context, callbackData.townHall);
                break;
            case 'guides:strategy':
                if (!this.attackGuideCatalog.isAvailable) {
                    await this.handleGuidesUnavailableCallback(api, context);
                    break;
                }
                await this.handleGuideListCallback(
                    api,
                    context,
                    callbackData.townHall,
                    callbackData.armyId,
                );
                break;
        }
    }

    private async sendStartMenu(
        api: Context['api'],
        chatId: number,
        messageThreadId: number,
    ): Promise<void> {
        await this.apiAdapter.sendHtmlMessage(
            api,
            chatId,
            START_MENU_TEXT,
            messageThreadId,
            makeStartMenuKeyboard(),
        );
    }

    private async sendHelpMessage(
        api: Context['api'],
        chatId: number,
        messageThreadId: number,
    ): Promise<void> {
        await this.apiAdapter.sendHtmlMessage(
            api,
            chatId,
            HELP_TEXT,
            messageThreadId,
            makeHelpNavigationKeyboard(),
        );
    }

    private async handleMainMenuCallback(
        api: Context['api'],
        context: CallbackContext,
    ): Promise<void> {
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            START_MENU_TEXT,
            makeStartMenuKeyboard(),
        );
    }

    private async handleHelpCallback(api: Context['api'], context: CallbackContext): Promise<void> {
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            HELP_TEXT,
            makeHelpNavigationKeyboard(),
        );
    }

    private async handleLinkInstructionsCallback(
        api: Context['api'],
        context: CallbackContext,
    ): Promise<void> {
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            LINK_INSTRUCTIONS_TEXT,
            makeLinkInstructionsKeyboard(),
        );
    }

    private async handleMyClansCallback(
        api: Context['api'],
        context: CallbackContext,
        page = 1,
        state?: UpdateExecutionState,
    ): Promise<void> {
        if (!isSupportedTelegramChatType(context.chatType)) {
            await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
            if (this.activeSignal?.aborted) {
                return;
            }
            await this.apiAdapter.editHtmlMessage(
                api,
                context.chatId,
                context.messageId,
                'Этот тип Telegram-чата пока не поддерживается.',
                makeMyClansNavigationKeyboard(),
            );
            return;
        }

        let summaries: ClanSubscriptionSummary[];
        try {
            summaries = this.subscriptionRepo.getSubscriptionSummariesForDestination(
                context.chatId,
                context.messageThreadId,
            );
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, chatId: context.chatId },
                    'Failed to load linked clans for chat',
                );
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.apiAdapter.editHtmlMessage(
                    api,
                    context.chatId,
                    context.messageId,
                    'Не удалось загрузить список кланов. Попробуйте ещё раз позже.',
                    makeMyClansNavigationKeyboard(),
                );
                return;
            }
            throw error;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
        if (this.activeSignal?.aborted) {
            return;
        }

        const pageSlice = paginateItems(summaries, page, CLANS_PAGE_SIZE);
        const keyboardSlice = {
            ...pageSlice,
            items: pageSlice.items.map((item) => ({
                clanTag: item.clanTag,
                clanName: item.clanName,
                status: resolveClanTrackingStatus(item),
            })),
        };

        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            formatMyClansListText(pageSlice),
            makeMyClansListKeyboard(keyboardSlice),
        );
    }

    private loadClanCardText(
        summary: ClanSubscriptionSummary,
        chatId: number,
        messageThreadId: number,
    ): string {
        const nowEpochSeconds = this.clock.nowEpochSeconds();
        const latestSnapshotCreatedAt = this.clansRepo.getLatestSnapshotCreatedAt(summary.clanTag);
        const deliveryHealth =
            summary.categories.system && this.notificationRepo !== undefined
                ? this.notificationRepo.getDestinationDeliveryHealth(
                      chatId,
                      messageThreadId,
                      nowEpochSeconds,
                  )
                : null;

        return formatClanCardText(summary, {
            latestSnapshotCreatedAt,
            nowEpochSeconds,
            deliveryHealth,
        });
    }

    private async handleClanCardCallback(
        api: Context['api'],
        context: CallbackContext,
        clanTag: string,
        page: number,
        state: UpdateExecutionState,
    ): Promise<void> {
        if (!isSupportedTelegramChatType(context.chatType)) {
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: 'Этот тип Telegram-чата пока не поддерживается.',
                    show_alert: true,
                },
                state,
            );
            return;
        }

        let summary: ClanSubscriptionSummary | null;
        let cardText: string | null = null;
        try {
            summary = this.subscriptionRepo.getSubscriptionSummary(
                context.chatId,
                context.messageThreadId,
                clanTag,
            );
            if (summary !== null) {
                cardText = this.loadClanCardText(summary, context.chatId, context.messageThreadId);
            }
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, chatId: context.chatId, clanTag },
                    'Failed to load clan card',
                );
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    {
                        text: CARD_LOAD_ERROR_TEXT,
                        show_alert: true,
                    },
                    state,
                );
                return;
            }
            throw error;
        }

        if (summary === null || cardText === null) {
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: `Этот чат не привязан к клану ${clanTag}.`,
                    show_alert: true,
                },
                state,
            );
            return;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);

        if (this.activeSignal?.aborted) {
            return;
        }

        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            cardText,
            makeClanCardKeyboard(summary.clanTag, page),
        );
    }

    private async renderUnlinkList(
        api: Context['api'],
        context: CallbackContext,
        page: number,
        state: UpdateExecutionState,
    ): Promise<void> {
        let summaries: ClanSubscriptionSummary[];
        try {
            summaries = this.subscriptionRepo.getSubscriptionSummariesForDestination(
                context.chatId,
                context.messageThreadId,
            );
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, chatId: context.chatId },
                    'Failed to load clans for unlink menu',
                );
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.apiAdapter.editHtmlMessage(
                    api,
                    context.chatId,
                    context.messageId,
                    'Не удалось отключить клан. Попробуйте ещё раз позже.',
                    makeStartMenuKeyboard(),
                );
                return;
            }
            throw error;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
        if (this.activeSignal?.aborted) {
            return;
        }

        const pageSlice = paginateItems(summaries, page, CLANS_PAGE_SIZE);
        const keyboardSlice = {
            ...pageSlice,
            items: pageSlice.items.map((item) => ({
                clanTag: item.clanTag,
                clanName: item.clanName,
            })),
        };

        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            formatUnlinkListText(pageSlice),
            makeClanUnlinkListKeyboard(keyboardSlice),
        );
    }

    private async handleUnlinkCallback(
        api: Context['api'],
        context: CallbackContext,
        callbackData: UnlinkCallbackData,
        state: UpdateExecutionState,
    ): Promise<void> {
        if (
            callbackData.kind === 'clans:unlink_confirm' &&
            state.unlinkCallbackCommitted !== undefined
        ) {
            await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
            if (this.activeSignal?.aborted) {
                return;
            }
            await this.apiAdapter.editHtmlMessage(
                api,
                context.chatId,
                context.messageId,
                formatUnlinkResultText(
                    callbackData.clanTag,
                    state.unlinkCallbackCommitted.clanName,
                    state.unlinkCallbackCommitted.unlinked,
                ),
                makeStartMenuKeyboard(),
            );
            return;
        }

        if (!isSupportedTelegramChatType(context.chatType)) {
            if (callbackData.kind === 'clans:unlink' && callbackData.clanTag === null) {
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.apiAdapter.editHtmlMessage(
                    api,
                    context.chatId,
                    context.messageId,
                    'Этот тип Telegram-чата пока не поддерживается.',
                    makeStartMenuKeyboard(),
                );
                return;
            }
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: 'Этот тип Telegram-чата пока не поддерживается.',
                    show_alert: true,
                },
                state,
            );
            return;
        }

        const canManage = await this.chatAccessGuard.ensureCanManageChat({
            api,
            chatId: context.chatId,
            userId: context.userId,
            chatType: context.chatType,
            errorLogMessage: 'Failed to check permissions for unlink callback',
            errorLogContext: { kind: callbackData.kind },
            response: {
                kind: 'callback',
                queryId: context.queryId,
                state,
                deniedText: context.chatType === 'private' ? ONLY_OWNER_TEXT : ONLY_ADMIN_TEXT,
            },
        });
        if (!canManage) {
            return;
        }

        if (
            callbackData.kind === 'clans:unlink_list' ||
            (callbackData.kind === 'clans:unlink' && callbackData.clanTag === null)
        ) {
            const page = callbackData.kind === 'clans:unlink_list' ? callbackData.page : 1;
            await this.renderUnlinkList(api, context, page, state);
            return;
        }

        if (callbackData.kind === 'clans:unlink' || callbackData.kind === 'clans:unlink_ask') {
            const clanTag = callbackData.clanTag;
            if (clanTag === null) {
                return;
            }
            const source =
                callbackData.kind === 'clans:unlink_ask' ? callbackData.source : 'unlink';
            const page = callbackData.kind === 'clans:unlink_ask' ? callbackData.page : 1;

            let summary: ClanSubscriptionSummary | null;
            try {
                summary = this.subscriptionRepo.getSubscriptionSummary(
                    context.chatId,
                    context.messageThreadId,
                    clanTag,
                );
            } catch (error: unknown) {
                if (isTransientSqliteError(error)) {
                    throw error;
                }
                if (error instanceof DatabaseError) {
                    this.logger.error(
                        { err: error, chatId: context.chatId, clanTag },
                        'Failed to load subscription for unlink confirmation',
                    );
                    await this.apiAdapter.safeAnswerCallbackQuery(
                        api,
                        context.queryId,
                        {
                            text: UNLINK_LOAD_ERROR_TEXT,
                            show_alert: true,
                        },
                        state,
                    );
                    return;
                }
                throw error;
            }

            if (summary === null) {
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    {
                        text: `Этот чат не привязан к клану ${clanTag}.`,
                        show_alert: true,
                    },
                    state,
                );
                return;
            }

            await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
            if (this.activeSignal?.aborted) {
                return;
            }

            await this.apiAdapter.editHtmlMessage(
                api,
                context.chatId,
                context.messageId,
                formatUnlinkConfirmText(
                    summary.clanTag,
                    summary.clanName,
                    context.chatType,
                    context.messageThreadId,
                ),
                makeClanUnlinkConfirmKeyboard(summary.clanTag, source, page),
            );
            return;
        }

        if (callbackData.kind === 'clans:unlink_cancel') {
            if (callbackData.source === 'unlink') {
                await this.renderUnlinkList(api, context, callbackData.page, state);
                return;
            }

            let summary: ClanSubscriptionSummary | null;
            let cardText: string | null = null;
            try {
                summary = this.subscriptionRepo.getSubscriptionSummary(
                    context.chatId,
                    context.messageThreadId,
                    callbackData.clanTag,
                );
                if (summary !== null) {
                    cardText = this.loadClanCardText(
                        summary,
                        context.chatId,
                        context.messageThreadId,
                    );
                }
            } catch (error: unknown) {
                if (isTransientSqliteError(error)) {
                    throw error;
                }
                if (error instanceof DatabaseError) {
                    this.logger.error(
                        { err: error, chatId: context.chatId, clanTag: callbackData.clanTag },
                        'Failed to reload clan card after unlink cancel',
                    );
                    await this.apiAdapter.safeAnswerCallbackQuery(
                        api,
                        context.queryId,
                        undefined,
                        state,
                    );
                    if (this.activeSignal?.aborted) {
                        return;
                    }
                    await this.apiAdapter.editHtmlMessage(
                        api,
                        context.chatId,
                        context.messageId,
                        'Не удалось загрузить список кланов. Попробуйте ещё раз позже.',
                        makeMyClansNavigationKeyboard(),
                    );
                    return;
                }
                throw error;
            }

            if (summary !== null && cardText !== null) {
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.apiAdapter.editHtmlMessage(
                    api,
                    context.chatId,
                    context.messageId,
                    cardText,
                    makeClanCardKeyboard(summary.clanTag, callbackData.page),
                );
                return;
            }

            await this.handleMyClansCallback(api, context, callbackData.page, state);
            return;
        }

        const { clanTag } = callbackData;
        let result: UnlinkClanResult;
        try {
            result = this.unlinkClanFromChatWithName(
                context.chatId,
                context.messageThreadId,
                clanTag,
            );
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, chatId: context.chatId, clanTag },
                    'Failed to unlink clan via callback',
                );
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    undefined,
                    state,
                );
                if (this.activeSignal?.aborted) {
                    return;
                }
                await this.apiAdapter.editHtmlMessage(
                    api,
                    context.chatId,
                    context.messageId,
                    'Не удалось отключить клан. Попробуйте ещё раз позже.',
                    makeStartMenuKeyboard(),
                );
                return;
            }
            throw error;
        }

        state.unlinkCallbackCommitted = result;
        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);
        if (this.activeSignal?.aborted) {
            return;
        }

        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            formatUnlinkResultText(clanTag, result.clanName, result.unlinked),
            makeStartMenuKeyboard(),
        );
    }

    private buildSubscriptionSettingsScreen(
        subscription: SubscriptionRecord,
        clanName: string | null,
    ): { readonly text: string; readonly keyboard: InlineKeyboardMarkup } {
        return {
            text: formatSubscriptionSettingsText({
                clanTag: subscription.clanTag,
                clanName,
                categories: subscription.categories,
                mirrorRuleEnabled: subscription.mirrorRuleEnabled,
                timezoneOffsetHours: subscription.timezoneOffsetHours,
            }),
            keyboard: makeSubscriptionSettingsKeyboard(
                subscription.clanTag,
                subscription.categories,
                {
                    extraRows: [
                        [
                            makeMirrorRuleToggleButton(
                                subscription.clanTag,
                                subscription.mirrorRuleEnabled,
                            ),
                        ],
                    ],
                    timezoneOffsetHours: subscription.timezoneOffsetHours,
                },
            ),
        };
    }

    private buildTimezoneQuickSelectScreen(
        subscription: SubscriptionRecord,
        clanName: string | null,
    ): { readonly text: string; readonly keyboard: InlineKeyboardMarkup } {
        return {
            text: formatTimezoneQuickSelectText({
                clanTag: subscription.clanTag,
                clanName,
                timezoneOffsetHours: subscription.timezoneOffsetHours,
            }),
            keyboard: makeTimezoneQuickSelectKeyboard(
                subscription.clanTag,
                subscription.timezoneOffsetHours,
            ),
        };
    }

    private buildTimezoneAllSelectScreen(
        subscription: SubscriptionRecord,
        clanName: string | null,
    ): { readonly text: string; readonly keyboard: InlineKeyboardMarkup } {
        return {
            text: formatTimezoneAllSelectText({
                clanTag: subscription.clanTag,
                clanName,
                timezoneOffsetHours: subscription.timezoneOffsetHours,
            }),
            keyboard: makeTimezoneAllSelectKeyboard(
                subscription.clanTag,
                subscription.timezoneOffsetHours,
            ),
        };
    }

    private applySettingsCallbackAction(
        chatId: number,
        messageThreadId: number,
        callbackData: SettingsCallbackData,
    ): SettingsActionOutcome {
        if (
            callbackData.kind === 'settings:open' ||
            callbackData.kind === 'settings:tz' ||
            callbackData.kind === 'settings:tzall'
        ) {
            const subscription = this.subscriptionRepo.getSubscription(
                chatId,
                messageThreadId,
                callbackData.clanTag,
            );
            if (subscription === null) {
                return { status: 'not_found' };
            }

            const clanName = this.clansRepo.getClanNameByTag(callbackData.clanTag);
            return { status: 'ready', subscription, clanName };
        }

        if (callbackData.kind === 'settings:tzset') {
            return this.transactionManager.retryInTransaction((): SettingsActionOutcome => {
                const subscription = this.subscriptionRepo.getSubscription(
                    chatId,
                    messageThreadId,
                    callbackData.clanTag,
                );
                if (subscription === null) {
                    return { status: 'not_found' };
                }

                const updated = this.subscriptionRepo.updateSubscriptionTimezone(
                    chatId,
                    messageThreadId,
                    callbackData.clanTag,
                    callbackData.timezoneOffsetHours,
                );
                if (!updated) {
                    return { status: 'not_found' };
                }

                const clanName = this.clansRepo.getClanNameByTag(callbackData.clanTag);
                return {
                    status: 'ready',
                    subscription: {
                        ...subscription,
                        timezoneOffsetHours: callbackData.timezoneOffsetHours,
                    },
                    clanName,
                };
            });
        }

        return this.transactionManager.retryInTransaction((): SettingsActionOutcome => {
            const subscription = this.subscriptionRepo.getSubscription(
                chatId,
                messageThreadId,
                callbackData.clanTag,
            );
            if (subscription === null) {
                return { status: 'not_found' };
            }

            if (callbackData.kind === 'settings:mirror') {
                const nextMirrorRuleEnabled = !subscription.mirrorRuleEnabled;
                const updated = this.subscriptionRepo.updateSubscriptionMirrorRule(
                    chatId,
                    messageThreadId,
                    callbackData.clanTag,
                    nextMirrorRuleEnabled,
                );
                if (!updated) {
                    return { status: 'not_found' };
                }

                const clanName = this.clansRepo.getClanNameByTag(callbackData.clanTag);
                return {
                    status: 'ready',
                    subscription: {
                        ...subscription,
                        mirrorRuleEnabled: nextMirrorRuleEnabled,
                    },
                    clanName,
                };
            }

            const nextCategories =
                callbackData.kind === 'settings:preset'
                    ? getPresetCategories(callbackData.preset)
                    : toggleSubscriptionCategory(subscription.categories, callbackData.category);

            if (nextCategories === null) {
                return { status: 'last_category' };
            }

            const updated = this.subscriptionRepo.updateSubscriptionCategories(
                chatId,
                messageThreadId,
                callbackData.clanTag,
                nextCategories,
            );
            if (!updated) {
                return { status: 'not_found' };
            }

            const clanName = this.clansRepo.getClanNameByTag(callbackData.clanTag);
            return {
                status: 'ready',
                subscription: {
                    ...subscription,
                    categories: nextCategories,
                },
                clanName,
            };
        });
    }

    private async handleSettingsCallback(
        api: Context['api'],
        context: CallbackContext,
        callbackData: SettingsCallbackData,
        state: UpdateExecutionState,
    ): Promise<void> {
        let outcome: SettingsActionOutcome;
        if (state.settingsCallbackCommitted !== undefined) {
            outcome = state.settingsCallbackCommitted;
        } else {
            if (!isSupportedTelegramChatType(context.chatType)) {
                await this.apiAdapter.safeAnswerCallbackQuery(
                    api,
                    context.queryId,
                    {
                        text: 'Этот тип Telegram-чата пока не поддерживается.',
                        show_alert: true,
                    },
                    state,
                );
                return;
            }

            const canManage = await this.chatAccessGuard.ensureCanManageChat({
                api,
                chatId: context.chatId,
                userId: context.userId,
                chatType: context.chatType,
                errorLogMessage: 'Failed to check permissions for settings callback',
                errorLogContext: { kind: callbackData.kind },
                response: {
                    kind: 'callback',
                    queryId: context.queryId,
                    state,
                    deniedText:
                        context.chatType === 'private'
                            ? SETTINGS_ONLY_OWNER_TEXT
                            : SETTINGS_ONLY_ADMIN_TEXT,
                },
            });
            if (!canManage) {
                return;
            }

            try {
                outcome = this.applySettingsCallbackAction(
                    context.chatId,
                    context.messageThreadId,
                    callbackData,
                );
            } catch (error: unknown) {
                if (isTransientSqliteError(error)) {
                    throw error;
                }
                if (error instanceof DatabaseError) {
                    this.logger.error(
                        {
                            err: error,
                            chatId: context.chatId,
                            messageThreadId: context.messageThreadId,
                            clanTag: callbackData.clanTag,
                            kind: callbackData.kind,
                        },
                        'Failed to process subscription settings callback',
                    );
                    const isReadOnlySettingsAction =
                        callbackData.kind === 'settings:open' ||
                        callbackData.kind === 'settings:tz' ||
                        callbackData.kind === 'settings:tzall';
                    await this.apiAdapter.safeAnswerCallbackQuery(
                        api,
                        context.queryId,
                        {
                            text: isReadOnlySettingsAction
                                ? SETTINGS_LOAD_ERROR_TEXT
                                : SETTINGS_UPDATE_ERROR_TEXT,
                            show_alert: true,
                        },
                        state,
                    );
                    return;
                }
                throw error;
            }

            state.settingsCallbackCommitted = outcome;
        }

        if (outcome.status === 'not_found') {
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: `Этот чат не привязан к клану ${callbackData.clanTag}.`,
                    show_alert: true,
                },
                state,
            );
            return;
        }

        if (outcome.status === 'last_category') {
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: LAST_CATEGORY_ALERT_TEXT,
                    show_alert: true,
                },
                state,
            );
            return;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);

        if (this.activeSignal?.aborted) {
            return;
        }

        const screen =
            callbackData.kind === 'settings:tz'
                ? this.buildTimezoneQuickSelectScreen(outcome.subscription, outcome.clanName)
                : callbackData.kind === 'settings:tzall'
                  ? this.buildTimezoneAllSelectScreen(outcome.subscription, outcome.clanName)
                  : this.buildSubscriptionSettingsScreen(outcome.subscription, outcome.clanName);
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            screen.text,
            screen.keyboard,
        );
    }

    private async handleGuidesUnavailableCallback(
        api: Context['api'],
        context: CallbackContext,
    ): Promise<void> {
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            GUIDES_UNAVAILABLE_TEXT,
            makeGuidesUnavailableKeyboard(),
        );
    }

    private async handleTownHallListCallback(
        api: Context['api'],
        context: CallbackContext,
    ): Promise<void> {
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            'Выберите ратушу:',
            makeTownHallListKeyboard(),
        );
    }

    private async handleStrategyListCallback(
        api: Context['api'],
        context: CallbackContext,
        townHall: number,
    ): Promise<void> {
        const strategies = this.attackGuideCatalog.getStrategiesForTownHall(townHall);
        const text =
            strategies.length > 0
                ? 'Выберите стратегию:'
                : `Для Ратуши ${String(townHall)} пока нет доступных стратегий.`;
        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            text,
            makeStrategyListKeyboard(townHall, strategies),
        );
    }

    private async handleGuideListCallback(
        api: Context['api'],
        context: CallbackContext,
        townHall: number,
        armyId: string,
    ): Promise<void> {
        const guides = this.attackGuideCatalog.getGuidesForStrategy(townHall, armyId);
        if (guides.length === 0) {
            this.logger.warn({ townHall, armyId }, 'No guides found for strategy callback');
            await this.apiAdapter.editHtmlMessage(
                api,
                context.chatId,
                context.messageId,
                `Для выбранной стратегии на Ратуше ${String(townHall)} пока нет доступных гайдов.`,
                makeGuideListKeyboard(townHall, guides),
            );
            return;
        }

        await this.apiAdapter.editHtmlMessage(
            api,
            context.chatId,
            context.messageId,
            'Выберите гайд:',
            makeGuideListKeyboard(townHall, guides),
        );
    }

    private async handleVideoGuideCallback(
        api: Context['api'],
        context: CallbackContext,
        townHall: number,
        guideId: string,
        state: UpdateExecutionState,
    ): Promise<void> {
        const guide = this.attackGuideCatalog.findById(guideId, townHall);
        if (guide === null) {
            this.logger.warn(
                { townHall, guideId },
                'Guide not found or not available for town hall callback',
            );
            await this.apiAdapter.safeAnswerCallbackQuery(
                api,
                context.queryId,
                {
                    text: GUIDE_NOT_FOUND_TEXT,
                    show_alert: true,
                },
                state,
            );
            return;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(api, context.queryId, undefined, state);

        if (this.activeSignal?.aborted) {
            return;
        }

        await this.apiAdapter.sendHtmlMessage(
            api,
            context.chatId,
            `${escapeHtml(guide.title)}\n${escapeHtml(guide.youtubeUrl)}`,
            context.messageThreadId,
            makeGuideNavigationKeyboard(townHall, guide.armyId, guide.armyTitle),
        );
    }
}
