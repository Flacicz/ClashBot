import type { ChatMemberUpdated, Message } from 'grammy/types';

import { DatabaseError } from '../common/errors.js';
import type {
    ClansRepo,
    DomainEventsRepo,
    SubscriptionRepo,
    TransactionManager,
} from '../database/index.js';
import type { Logger } from '../logging/logger.js';
import type {
    DisableSubscriptionsResult,
    TelegramDestinationLifecycle,
} from '../services/telegramSubscriptionLifecycle.js';
import { isTransientSqliteError } from './updateRetryRunner.js';

export interface ChatMigrationInfo {
    readonly oldChatId: number;
    readonly newChatId: number;
    readonly newTitle?: string;
}

export interface ChatLifecycleHandlerDependencies {
    readonly clansRepo: Pick<ClansRepo, 'disableTracking'>;
    readonly subscriptionRepo: Pick<
        SubscriptionRepo,
        | 'migrateChat'
        | 'getSubscriptionsForChat'
        | 'unsubscribeFromChat'
        | 'hasSubscriptionsForChat'
        | 'deleteTelegramChat'
        | 'hasSubscriptionsForClan'
    >;
    readonly domainEventsRepo: Pick<
        DomainEventsRepo,
        'cancelForSubscription' | 'migratePendingChatId'
    >;
    readonly transactionManager: TransactionManager;
    readonly destinationLifecycle?: TelegramDestinationLifecycle;
    readonly logger: Logger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function hasValidMyChatMemberPayload(update: unknown): update is ChatMemberUpdated {
    if (!isRecord(update)) {
        return false;
    }
    const chat = update.chat;
    const newMember = update.new_chat_member;
    return (
        isRecord(chat) &&
        typeof chat.id === 'number' &&
        Number.isSafeInteger(chat.id) &&
        isRecord(newMember) &&
        typeof newMember.status === 'string'
    );
}

function extractOldChatMemberStatus(update: unknown): string {
    if (!isRecord(update)) {
        return 'unknown';
    }
    const oldMember = update.old_chat_member;
    return isRecord(oldMember) && typeof oldMember.status === 'string'
        ? oldMember.status
        : 'unknown';
}

export class ChatLifecycleHandler {
    private readonly clansRepo: ChatLifecycleHandlerDependencies['clansRepo'];
    private readonly subscriptionRepo: ChatLifecycleHandlerDependencies['subscriptionRepo'];
    private readonly domainEventsRepo: ChatLifecycleHandlerDependencies['domainEventsRepo'];
    private readonly transactionManager: TransactionManager;
    private readonly destinationLifecycle?: TelegramDestinationLifecycle;
    private readonly logger: Logger;

    constructor(deps: ChatLifecycleHandlerDependencies) {
        this.clansRepo = deps.clansRepo;
        this.subscriptionRepo = deps.subscriptionRepo;
        this.domainEventsRepo = deps.domainEventsRepo;
        this.transactionManager = deps.transactionManager;
        if (deps.destinationLifecycle !== undefined) {
            this.destinationLifecycle = deps.destinationLifecycle;
        }
        this.logger = deps.logger;
    }

    extractChatMigration(message: Message): ChatMigrationInfo | null {
        const chatTitle =
            'title' in message.chat &&
            typeof message.chat.title === 'string' &&
            message.chat.title.length > 0
                ? message.chat.title
                : undefined;

        if (
            'migrate_to_chat_id' in message &&
            typeof message.migrate_to_chat_id === 'number' &&
            Number.isSafeInteger(message.migrate_to_chat_id) &&
            message.migrate_to_chat_id !== 0 &&
            message.migrate_to_chat_id !== message.chat.id
        ) {
            return {
                oldChatId: message.chat.id,
                newChatId: message.migrate_to_chat_id,
                ...(chatTitle !== undefined ? { newTitle: chatTitle } : {}),
            };
        }

        if (
            'migrate_from_chat_id' in message &&
            typeof message.migrate_from_chat_id === 'number' &&
            Number.isSafeInteger(message.migrate_from_chat_id) &&
            message.migrate_from_chat_id !== 0 &&
            message.migrate_from_chat_id !== message.chat.id
        ) {
            return {
                oldChatId: message.migrate_from_chat_id,
                newChatId: message.chat.id,
                ...(chatTitle !== undefined ? { newTitle: chatTitle } : {}),
            };
        }

        return null;
    }

    handleChatMigration(oldChatId: number, newChatId: number, newTitle?: string): void {
        try {
            if (this.destinationLifecycle !== undefined) {
                const result = this.destinationLifecycle.migrateChat(
                    oldChatId,
                    newChatId,
                    newTitle,
                );
                if (
                    result.migratedChats > 0 ||
                    result.migratedSubscriptions > 0 ||
                    result.deduplicatedSubscriptions > 0 ||
                    result.migratedDestinations > 0 ||
                    result.migratedNotifications > 0
                ) {
                    this.logger.info(
                        {
                            oldChatId,
                            newChatId,
                            migratedChats: result.migratedChats,
                            migratedSubscriptions: result.migratedSubscriptions,
                            deduplicatedSubscriptions: result.deduplicatedSubscriptions,
                            migratedDestinations: result.migratedDestinations,
                            migratedNotifications: result.migratedNotifications,
                        },
                        'Migrated Telegram chat subscriptions and queues after group upgrade',
                    );
                }
                return;
            }

            const result = this.transactionManager.retryInTransaction(() => {
                const subResult = this.subscriptionRepo.migrateChat(oldChatId, newChatId, newTitle);
                for (const dupSubId of subResult.duplicateSubscriptionIds) {
                    this.domainEventsRepo.cancelForSubscription(dupSubId);
                }
                const migratedDestinations = this.domainEventsRepo.migratePendingChatId(
                    oldChatId,
                    newChatId,
                );
                return { subResult, migratedDestinations };
            });

            if (
                result.subResult.migratedChats > 0 ||
                result.subResult.migratedSubscriptions > 0 ||
                result.subResult.duplicateSubscriptionIds.length > 0 ||
                result.migratedDestinations > 0
            ) {
                this.logger.warn(
                    {
                        oldChatId,
                        newChatId,
                        migratedChats: result.subResult.migratedChats,
                        migratedSubscriptions: result.subResult.migratedSubscriptions,
                        deduplicatedSubscriptions: result.subResult.duplicateSubscriptionIds.length,
                        migratedDestinations: result.migratedDestinations,
                    },
                    'Migrated Telegram chat without notificationRepo; pending notifications were not updated',
                );
            }
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    { err: error, oldChatId, newChatId },
                    'Failed to migrate Telegram chat after group upgrade',
                );
                return;
            }
            throw error;
        }
    }

    handleMyChatMember(rawUpdate: unknown): void {
        if (!hasValidMyChatMemberPayload(rawUpdate)) {
            this.logger.warn(
                'Ignoring malformed my_chat_member update without required chat or member metadata',
            );
            return;
        }
        const update = rawUpdate;
        const newMember = update.new_chat_member;
        const oldStatus = extractOldChatMemberStatus(update);
        const isUnavailable =
            newMember.status === 'kicked' ||
            newMember.status === 'left' ||
            (newMember.status === 'restricted' && !newMember.can_send_messages);

        if (!isUnavailable) {
            return;
        }

        const chatId = update.chat.id;
        let result: DisableSubscriptionsResult;
        try {
            if (this.destinationLifecycle !== undefined) {
                result = this.destinationLifecycle.disableChat(chatId);
            } else {
                result = this.disableChatSubscriptionsFallback(chatId);
            }
        } catch (error: unknown) {
            if (isTransientSqliteError(error)) {
                throw error;
            }
            if (error instanceof DatabaseError) {
                this.logger.error(
                    {
                        err: error,
                        chatId,
                        oldStatus,
                        newStatus: newMember.status,
                    },
                    'Failed to disable Telegram subscriptions after my_chat_member update',
                );
                return;
            }
            throw error;
        }

        if (result.disabledSubscriptionIds.length > 0) {
            this.logger.warn(
                {
                    chatId,
                    chatType: update.chat.type,
                    oldStatus,
                    newStatus: newMember.status,
                    disabledSubscriptionIds: result.disabledSubscriptionIds,
                    disabledClanTags: result.disabledClanTags,
                    untrackedClanTags: result.untrackedClanTags,
                },
                'Automatically disabled Telegram subscriptions after my_chat_member update',
            );
        }
    }

    private disableChatSubscriptionsFallback(chatId: number): DisableSubscriptionsResult {
        return this.transactionManager.retryInTransaction(() => {
            const subscriptions = this.subscriptionRepo.getSubscriptionsForChat(chatId);
            if (subscriptions.length === 0) {
                return {
                    disabledSubscriptionIds: [],
                    disabledClanTags: [],
                    untrackedClanTags: [],
                };
            }

            const disabledSubscriptionIds: number[] = [];
            const disabledClanTags = new Set<string>();
            const untrackedClanTags = new Set<string>();

            for (const subscription of subscriptions) {
                this.domainEventsRepo.cancelForSubscription(subscription.subscriptionId);
                const removed = this.subscriptionRepo.unsubscribeFromChat(
                    subscription.chatId,
                    subscription.messageThreadId,
                    subscription.clanTag,
                );
                if (!removed) {
                    continue;
                }

                disabledSubscriptionIds.push(subscription.subscriptionId);
                disabledClanTags.add(subscription.clanTag);

                if (
                    !this.subscriptionRepo.hasSubscriptionsForChat(
                        subscription.chatId,
                        subscription.messageThreadId,
                    )
                ) {
                    this.subscriptionRepo.deleteTelegramChat(
                        subscription.chatId,
                        subscription.messageThreadId,
                    );
                }

                if (!this.subscriptionRepo.hasSubscriptionsForClan(subscription.clanTag)) {
                    this.clansRepo.disableTracking(subscription.clanTag);
                    untrackedClanTags.add(subscription.clanTag);
                }
            }

            return {
                disabledSubscriptionIds,
                disabledClanTags: [...disabledClanTags],
                untrackedClanTags: [...untrackedClanTags],
            };
        });
    }
}
