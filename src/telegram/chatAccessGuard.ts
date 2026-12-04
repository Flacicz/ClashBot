import type { Context } from 'grammy';

import type { Logger } from '../logging/logger.js';
import { type CallbackAnswerState, toGrammyAbortSignal } from './telegramApiAdapter.js';

const PERMISSION_CHECK_ERROR_TEXT =
    'Не удалось проверить права пользователя. Попробуйте ещё раз позже.';

export interface ChatAccessApiPort {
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

export interface ChatAccessGuardDependencies {
    readonly logger: Logger;
    readonly apiAdapter: ChatAccessApiPort;
    readonly getSignal: () => AbortSignal | undefined;
    readonly isTransientError: (error: unknown) => boolean;
}

export type ChatAccessResponseTarget =
    | {
          readonly kind: 'message';
          readonly messageThreadId: number;
          readonly deniedText: string;
      }
    | {
          readonly kind: 'callback';
          readonly queryId: string;
          readonly state: CallbackAnswerState;
          readonly deniedText: string;
      };

export interface EnsureCanManageChatParams {
    readonly api: Context['api'];
    readonly chatId: number;
    readonly userId: number;
    readonly chatType: string;
    readonly errorLogMessage: string;
    readonly errorLogContext?: Record<string, unknown>;
    readonly response: ChatAccessResponseTarget;
}

export class ChatAccessGuard {
    private readonly logger: Logger;
    private readonly apiAdapter: ChatAccessApiPort;
    private readonly getSignal: () => AbortSignal | undefined;
    private readonly isTransientError: (error: unknown) => boolean;

    constructor(deps: ChatAccessGuardDependencies) {
        this.logger = deps.logger;
        this.apiAdapter = deps.apiAdapter;
        this.getSignal = deps.getSignal;
        this.isTransientError = deps.isTransientError;
    }

    async canManageCurrentChat(
        api: Context['api'],
        chatId: number,
        userId: number,
        chatType: string,
    ): Promise<boolean> {
        if (chatType === 'private') {
            return chatId === userId;
        }

        if (chatType !== 'group' && chatType !== 'supergroup') {
            return false;
        }

        const member = await api.getChatMember(
            chatId,
            userId,
            toGrammyAbortSignal(this.getSignal()),
        );
        return member.status === 'administrator' || member.status === 'creator';
    }

    async ensureCanManageChat(params: EnsureCanManageChatParams): Promise<boolean> {
        let canManage: boolean;
        try {
            canManage = await this.canManageCurrentChat(
                params.api,
                params.chatId,
                params.userId,
                params.chatType,
            );
        } catch (error: unknown) {
            if (this.apiAdapter.isCancelledError(error)) {
                return false;
            }
            if (this.isTransientError(error)) {
                throw error;
            }
            this.logger.error(
                {
                    err: error,
                    chatId: params.chatId,
                    ...params.errorLogContext,
                },
                params.errorLogMessage,
            );
            await this.sendErrorReply(params.api, params.chatId, params.response);
            return false;
        }

        if (this.getSignal()?.aborted) {
            return false;
        }

        if (!canManage) {
            await this.sendDeniedReply(params.api, params.chatId, params.response);
            return false;
        }

        return true;
    }

    private async sendErrorReply(
        api: Context['api'],
        chatId: number,
        response: ChatAccessResponseTarget,
    ): Promise<void> {
        if (response.kind === 'message') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                PERMISSION_CHECK_ERROR_TEXT,
                response.messageThreadId,
            );
            return;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(
            api,
            response.queryId,
            {
                text: PERMISSION_CHECK_ERROR_TEXT,
                show_alert: true,
            },
            response.state,
        );
    }

    private async sendDeniedReply(
        api: Context['api'],
        chatId: number,
        response: ChatAccessResponseTarget,
    ): Promise<void> {
        if (response.kind === 'message') {
            await this.apiAdapter.sendHtmlMessage(
                api,
                chatId,
                response.deniedText,
                response.messageThreadId,
            );
            return;
        }

        await this.apiAdapter.safeAnswerCallbackQuery(
            api,
            response.queryId,
            {
                text: response.deniedText,
                show_alert: true,
            },
            response.state,
        );
    }
}
