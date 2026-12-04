import { type Bot, type Context, GrammyError, HttpError } from 'grammy';
import type {
    BotCommand as GrammyBotCommand,
    InlineKeyboardMarkup as GrammyInlineKeyboardMarkup,
} from 'grammy/types';

import { isAbortError } from '../common/errors.js';
import type { Logger } from '../logging/logger.js';
import type { InlineKeyboardMarkup } from './keyboards.js';

const GENERAL_CHAT_THREAD_ID = 0;

export type GrammyAbortSignal = Parameters<Context['api']['getChatMember']>[2];

export interface CallbackAnswerState {
    callbackAnswered?: boolean;
}

export interface TelegramBotMetadata {
    readonly commands: readonly GrammyBotCommand[];
    readonly description: string;
    readonly shortDescription: string;
}

export interface TelegramApiAdapterDependencies {
    readonly bot: Bot;
    readonly logger: Logger;
    readonly stopConfirmationTimeoutMs: number;
    readonly metadata: TelegramBotMetadata;
    readonly getSignal: () => AbortSignal | undefined;
}

export function toGrammyAbortSignal(signal: AbortSignal | undefined): GrammyAbortSignal {
    // grammY types reference the legacy abort-controller package, while Node.js 24 native AbortSignal is runtime-compatible.
    return signal as unknown as GrammyAbortSignal;
}

export function isTelegramCancelledError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) {
        return true;
    }
    if (isAbortError(error)) {
        return true;
    }
    if (error instanceof HttpError && isAbortError(error.error)) {
        return true;
    }
    if (error instanceof Error && error.cause !== undefined && isAbortError(error.cause)) {
        return true;
    }
    return false;
}

function isMessageNotModifiedError(error: unknown): boolean {
    return (
        error instanceof GrammyError &&
        error.error_code === 400 &&
        error.description.toLowerCase().includes('message is not modified')
    );
}

function toGrammyReplyMarkup(markup: InlineKeyboardMarkup): GrammyInlineKeyboardMarkup {
    return {
        inline_keyboard: markup.inline_keyboard.map((row) =>
            row.map((button) => ({
                text: button.text,
                callback_data: button.callback_data,
            })),
        ),
    };
}

export class TelegramApiAdapter {
    private readonly bot: Bot;
    private readonly logger: Logger;
    private readonly stopConfirmationTimeoutMs: number;
    private readonly metadata: TelegramBotMetadata;
    private readonly getSignal: () => AbortSignal | undefined;

    constructor(deps: TelegramApiAdapterDependencies) {
        this.bot = deps.bot;
        this.logger = deps.logger;
        this.stopConfirmationTimeoutMs = deps.stopConfirmationTimeoutMs;
        this.metadata = deps.metadata;
        this.getSignal = deps.getSignal;
    }

    isCancelledError(error: unknown): boolean {
        return isTelegramCancelledError(error, this.getSignal());
    }

    async syncBotMetadata(signal?: AbortSignal): Promise<void> {
        const metadataTasks: readonly {
            readonly method: 'setMyCommands' | 'setMyDescription' | 'setMyShortDescription';
            readonly run: () => Promise<unknown>;
        }[] = [
            {
                method: 'setMyCommands',
                run: () =>
                    this.bot.api.setMyCommands(
                        [...this.metadata.commands],
                        undefined,
                        toGrammyAbortSignal(signal),
                    ),
            },
            {
                method: 'setMyDescription',
                run: () =>
                    this.bot.api.setMyDescription(
                        this.metadata.description,
                        undefined,
                        toGrammyAbortSignal(signal),
                    ),
            },
            {
                method: 'setMyShortDescription',
                run: () =>
                    this.bot.api.setMyShortDescription(
                        this.metadata.shortDescription,
                        undefined,
                        toGrammyAbortSignal(signal),
                    ),
            },
        ];

        for (const task of metadataTasks) {
            if (signal?.aborted) {
                return;
            }
            try {
                await task.run();
            } catch (error: unknown) {
                if (signal?.aborted || this.isCancelledError(error)) {
                    return;
                }
                this.logger.warn(
                    { err: error, method: task.method },
                    'Failed to sync Telegram bot metadata on startup',
                );
            }
        }
    }

    installTransportGuards(): void {
        this.bot.api.config.use(async (prev, method, payload, signal) => {
            const effectiveSignal =
                method === 'getUpdates' && signal === undefined && !this.bot.isRunning()
                    ? toGrammyAbortSignal(AbortSignal.timeout(this.stopConfirmationTimeoutMs))
                    : signal;

            try {
                const response = await prev(method, payload, effectiveSignal);
                if (method === 'getUpdates' && !response.ok && this.bot.isRunning()) {
                    this.logger.error(
                        {
                            method,
                            errorCode: response.error_code,
                            description: response.description,
                        },
                        'Telegram getUpdates returned API error',
                    );
                }
                return response;
            } catch (error: unknown) {
                if (
                    method === 'getUpdates' &&
                    this.bot.isRunning() &&
                    !this.isCancelledError(error) &&
                    !effectiveSignal?.aborted
                ) {
                    this.logger.error({ err: error, method }, 'Telegram getUpdates request failed');
                }
                throw error;
            }
        });
    }

    async sendHtmlMessage(
        api: Context['api'],
        chatId: number,
        text: string,
        messageThreadId: number = GENERAL_CHAT_THREAD_ID,
        replyMarkup?: InlineKeyboardMarkup,
    ): Promise<void> {
        const other: Parameters<Context['api']['sendMessage']>[2] = {
            parse_mode: 'HTML',
            ...(messageThreadId !== GENERAL_CHAT_THREAD_ID
                ? { message_thread_id: messageThreadId }
                : {}),
            ...(replyMarkup !== undefined
                ? { reply_markup: toGrammyReplyMarkup(replyMarkup) }
                : {}),
        };

        await api.sendMessage(chatId, text, other, toGrammyAbortSignal(this.getSignal()));
    }

    async editHtmlMessage(
        api: Context['api'],
        chatId: number,
        messageId: number,
        text: string,
        replyMarkup?: InlineKeyboardMarkup,
    ): Promise<void> {
        const other: Parameters<Context['api']['editMessageText']>[3] = {
            parse_mode: 'HTML',
            ...(replyMarkup !== undefined
                ? { reply_markup: toGrammyReplyMarkup(replyMarkup) }
                : {}),
        };

        try {
            await api.editMessageText(
                chatId,
                messageId,
                text,
                other,
                toGrammyAbortSignal(this.getSignal()),
            );
        } catch (error: unknown) {
            if (isMessageNotModifiedError(error)) {
                return;
            }
            throw error;
        }
    }

    async safeAnswerCallbackQuery(
        api: Context['api'],
        queryId: string,
        other?: Parameters<Context['api']['answerCallbackQuery']>[1],
        state?: CallbackAnswerState,
    ): Promise<void> {
        if (other === undefined && state?.callbackAnswered === true) {
            return;
        }

        try {
            await api.answerCallbackQuery(queryId, other, toGrammyAbortSignal(this.getSignal()));
            if (state !== undefined) {
                state.callbackAnswered = true;
            }
        } catch (error: unknown) {
            if (this.isCancelledError(error)) {
                return;
            }
            this.logger.error({ err: error, queryId }, 'Failed to answer callback query');
        }
    }
}
