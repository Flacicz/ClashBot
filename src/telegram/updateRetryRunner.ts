import { type Context, GrammyError, HttpError } from 'grammy';

import type { Clock } from '../common/clock.js';
import { DatabaseError, ValidationError } from '../common/errors.js';
import { extractSqliteCode, isSqliteBusyError } from '../database/index.js';
import type { Logger } from '../logging/logger.js';
import type { CallbackContext } from './callbackData.js';
import type { CallbackAnswerState } from './telegramApiAdapter.js';

export const DEFAULT_UPDATE_RETRY_MAX_ATTEMPTS = 3;
export const DEFAULT_UPDATE_RETRY_BASE_DELAY_MS = 250;
export const DEFAULT_UPDATE_RETRY_MAX_DELAY_MS = 5_000;
export const DEFAULT_UPDATE_RETRY_JITTER_RATIO = 0.25;
export const TEMPORARY_UPDATE_ERROR_TEXT =
    'Временная ошибка при обработке команды. Попробуйте ещё раз позже.';
export const TEMPORARY_CALLBACK_ERROR_TEXT =
    'Временная ошибка при обработке запроса. Попробуйте ещё раз позже.';

export interface UpdateRetryOptions {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly jitterRatio?: number;
    readonly random?: () => number;
}

export interface ResolvedUpdateRetryConfig {
    readonly maxAttempts: number;
    readonly baseDelayMs: number;
    readonly maxDelayMs: number;
    readonly jitterRatio: number;
    readonly random: () => number;
}

export type TransientUpdateErrorReason =
    'sqlite_busy' | 'telegram_network' | 'telegram_rate_limit' | 'telegram_5xx';

export interface TransientUpdateErrorInfo {
    readonly reason: TransientUpdateErrorReason;
    readonly statusCode?: number;
    readonly retryAfterMs?: number;
}

export interface BestEffortMessageErrorState {
    readonly userCommandTarget?: {
        readonly chatId: number;
        readonly messageThreadId: number;
    };
}

export interface BestEffortCallbackErrorState extends CallbackAnswerState {
    readonly callbackContext?: Pick<CallbackContext, 'queryId'>;
}

export interface UpdateRetryApiPort {
    sendHtmlMessage(
        api: Context['api'],
        chatId: number,
        text: string,
        messageThreadId?: number,
    ): Promise<void>;
    safeAnswerCallbackQuery(
        api: Context['api'],
        queryId: string,
        other?: Parameters<Context['api']['answerCallbackQuery']>[1],
        state?: CallbackAnswerState,
    ): Promise<void>;
    isCancelledError(error: unknown): boolean;
}

export interface UpdateRetryRunnerDependencies {
    readonly clock: Clock;
    readonly logger: Logger;
    readonly apiAdapter: UpdateRetryApiPort;
    readonly getSignal: () => AbortSignal | undefined;
    readonly config?: ResolvedUpdateRetryConfig;
    readonly options?: UpdateRetryOptions;
}

export interface ExecuteUpdateWithRetryParams {
    readonly updateId: number;
    readonly updateType: 'message' | 'callback_query' | 'my_chat_member';
    readonly run: () => Promise<void>;
    readonly onExhausted?: () => Promise<void>;
}

const SQLITE_LOCK_MESSAGE_PATTERN =
    /\b(?:sqlite_busy|sqlite_locked)\b|database (?:is|table is) locked/i;

function assertPositiveInteger(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw new ValidationError(
            `TelegramBotService ${name} must be a positive integer, got ${String(value)}`,
            { context: { [name]: value } },
        );
    }
    return value;
}

function assertNonNegativeFiniteNumber(value: number, name: string): number {
    if (!Number.isFinite(value) || value < 0) {
        throw new ValidationError(
            `TelegramBotService ${name} must be a non-negative finite number, got ${String(value)}`,
            { context: { [name]: value } },
        );
    }
    return value;
}

function assertJitterRatio(value: number): number {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new ValidationError(
            `TelegramBotService updateRetry.jitterRatio must be in [0, 1], got ${String(value)}`,
            { context: { jitterRatio: value } },
        );
    }
    return value;
}

export function resolveUpdateRetryConfig(options?: UpdateRetryOptions): ResolvedUpdateRetryConfig {
    const maxAttempts = assertPositiveInteger(
        options?.maxAttempts ?? DEFAULT_UPDATE_RETRY_MAX_ATTEMPTS,
        'updateRetry.maxAttempts',
    );
    const baseDelayMs = assertNonNegativeFiniteNumber(
        options?.baseDelayMs ?? DEFAULT_UPDATE_RETRY_BASE_DELAY_MS,
        'updateRetry.baseDelayMs',
    );
    const maxDelayMs = assertNonNegativeFiniteNumber(
        options?.maxDelayMs ?? Math.max(DEFAULT_UPDATE_RETRY_MAX_DELAY_MS, baseDelayMs),
        'updateRetry.maxDelayMs',
    );
    if (maxDelayMs < baseDelayMs) {
        throw new ValidationError(
            `TelegramBotService updateRetry.maxDelayMs (${String(maxDelayMs)}) must not be less than updateRetry.baseDelayMs (${String(baseDelayMs)})`,
            {
                context: {
                    baseDelayMs,
                    maxDelayMs,
                },
            },
        );
    }
    const jitterRatio = assertJitterRatio(
        options?.jitterRatio ?? DEFAULT_UPDATE_RETRY_JITTER_RATIO,
    );
    const random = options?.random ?? Math.random;

    return {
        maxAttempts,
        baseDelayMs,
        maxDelayMs,
        jitterRatio,
        random,
    };
}

export function isTransientSqliteError(error: unknown): boolean {
    if (isSqliteBusyError(error)) {
        return true;
    }

    const sqliteCode = extractSqliteCode(error);
    if (sqliteCode === 'SQLITE_LOCKED' || (sqliteCode?.startsWith('SQLITE_LOCKED_') ?? false)) {
        return true;
    }

    if (
        error instanceof DatabaseError &&
        error.sqliteCode === undefined &&
        SQLITE_LOCK_MESSAGE_PATTERN.test(error.message)
    ) {
        return true;
    }

    return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function extractGrammyRetryAfterMs(error: GrammyError): number | undefined {
    const parameters: unknown = error.parameters;
    if (!isRecord(parameters)) {
        return undefined;
    }
    const retryAfterSeconds = parameters.retry_after;
    if (
        typeof retryAfterSeconds !== 'number' ||
        !Number.isFinite(retryAfterSeconds) ||
        retryAfterSeconds <= 0
    ) {
        return undefined;
    }
    return Math.ceil(retryAfterSeconds * 1_000);
}

export class UpdateRetryRunner {
    private readonly clock: Clock;
    private readonly logger: Logger;
    private readonly apiAdapter: UpdateRetryApiPort;
    private readonly getSignal: () => AbortSignal | undefined;
    private readonly maxAttempts: number;
    private readonly baseDelayMs: number;
    private readonly maxDelayMs: number;
    private readonly jitterRatio: number;
    private readonly random: () => number;

    constructor(deps: UpdateRetryRunnerDependencies) {
        const config = deps.config ?? resolveUpdateRetryConfig(deps.options);
        this.clock = deps.clock;
        this.logger = deps.logger;
        this.apiAdapter = deps.apiAdapter;
        this.getSignal = deps.getSignal;
        this.maxAttempts = config.maxAttempts;
        this.baseDelayMs = config.baseDelayMs;
        this.maxDelayMs = config.maxDelayMs;
        this.jitterRatio = config.jitterRatio;
        this.random = config.random;
    }

    classifyTransientUpdateError(error: unknown): TransientUpdateErrorInfo | null {
        if (this.apiAdapter.isCancelledError(error)) {
            return null;
        }

        if (isTransientSqliteError(error)) {
            return { reason: 'sqlite_busy' };
        }

        if (error instanceof HttpError) {
            return { reason: 'telegram_network' };
        }

        if (error instanceof GrammyError) {
            const statusCode =
                typeof error.error_code === 'number' && Number.isInteger(error.error_code)
                    ? error.error_code
                    : undefined;
            const retryAfterMs = extractGrammyRetryAfterMs(error);

            if (statusCode === 429 || retryAfterMs !== undefined) {
                return {
                    reason: 'telegram_rate_limit',
                    statusCode: 429,
                    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
                };
            }

            if (statusCode !== undefined && statusCode >= 500 && statusCode <= 599) {
                return {
                    reason: 'telegram_5xx',
                    statusCode,
                };
            }
        }

        return null;
    }

    computeUpdateRetryDelayMs(attempt: number, retryAfterMs?: number): number {
        const exponentialBaseMs = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
        const rawRandom = this.random();
        const clampedRandom = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0;
        const jitterMs = Math.round(exponentialBaseMs * this.jitterRatio * clampedRandom);
        const backoffMs = exponentialBaseMs + jitterMs;

        if (retryAfterMs !== undefined) {
            return Math.max(backoffMs, retryAfterMs);
        }

        return backoffMs;
    }

    async executeUpdateWithRetry(params: ExecuteUpdateWithRetryParams): Promise<void> {
        const { updateId, updateType, run, onExhausted } = params;

        for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
            if (this.getSignal()?.aborted) {
                this.logger.info(
                    { updateId, updateType, attempt },
                    'Update processing cancelled during shutdown',
                );
                return;
            }

            try {
                await run();
                if (attempt > 1) {
                    this.logger.info(
                        { updateId, updateType, attempt, maxAttempts: this.maxAttempts },
                        'Telegram update succeeded after retry',
                    );
                }
                return;
            } catch (error: unknown) {
                if (this.apiAdapter.isCancelledError(error)) {
                    this.logger.info(
                        { updateId, updateType, attempt },
                        'Update processing cancelled during shutdown',
                    );
                    return;
                }

                const transient = this.classifyTransientUpdateError(error);
                if (transient === null) {
                    this.logger.error(
                        { err: error, updateId, updateType, attempt },
                        'Skipping Telegram update after non-retryable error',
                    );
                    return;
                }

                if (attempt >= this.maxAttempts) {
                    this.logger.error(
                        {
                            err: error,
                            updateId,
                            updateType,
                            attempts: attempt,
                            maxAttempts: this.maxAttempts,
                            reason: transient.reason,
                            ...(transient.statusCode !== undefined
                                ? { statusCode: transient.statusCode }
                                : {}),
                            ...(transient.retryAfterMs !== undefined
                                ? { retryAfterMs: transient.retryAfterMs }
                                : {}),
                        },
                        'Exhausted retries for transient Telegram update error',
                    );

                    if (onExhausted !== undefined && !this.getSignal()?.aborted) {
                        await onExhausted();
                    }
                    return;
                }

                const delayMs = this.computeUpdateRetryDelayMs(attempt, transient.retryAfterMs);
                this.logger.warn(
                    {
                        err: error,
                        updateId,
                        updateType,
                        attempt,
                        nextAttempt: attempt + 1,
                        maxAttempts: this.maxAttempts,
                        delayMs,
                        reason: transient.reason,
                        ...(transient.statusCode !== undefined
                            ? { statusCode: transient.statusCode }
                            : {}),
                        ...(transient.retryAfterMs !== undefined
                            ? { retryAfterMs: transient.retryAfterMs }
                            : {}),
                    },
                    'Retrying Telegram update after transient error',
                );

                try {
                    await this.clock.sleep(delayMs, this.getSignal());
                } catch (sleepError: unknown) {
                    if (this.apiAdapter.isCancelledError(sleepError)) {
                        this.logger.info(
                            {
                                updateId,
                                updateType,
                                attempt,
                                maxAttempts: this.maxAttempts,
                            },
                            'Update retry backoff cancelled during shutdown',
                        );
                        return;
                    }
                    throw sleepError;
                }
            }
        }
    }

    async sendBestEffortMessageError(
        api: Context['api'],
        state: BestEffortMessageErrorState,
    ): Promise<void> {
        const target = state.userCommandTarget;
        if (target === undefined || this.getSignal()?.aborted) {
            return;
        }

        try {
            await this.apiAdapter.sendHtmlMessage(
                api,
                target.chatId,
                TEMPORARY_UPDATE_ERROR_TEXT,
                target.messageThreadId,
            );
        } catch (error: unknown) {
            if (this.apiAdapter.isCancelledError(error)) {
                return;
            }
            this.logger.warn(
                {
                    err: error,
                    chatId: target.chatId,
                    messageThreadId: target.messageThreadId,
                },
                'Failed to send best-effort temporary error message after update retry exhaustion',
            );
        }
    }

    async sendBestEffortCallbackError(
        api: Context['api'],
        state: BestEffortCallbackErrorState,
    ): Promise<void> {
        const context = state.callbackContext;
        if (context === undefined || this.getSignal()?.aborted) {
            return;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(
            api,
            context.queryId,
            {
                text: TEMPORARY_CALLBACK_ERROR_TEXT,
                show_alert: true,
            },
            state,
        );
    }
}
