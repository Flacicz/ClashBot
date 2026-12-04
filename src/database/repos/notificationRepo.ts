import { NotificationDeliveryStore } from './notifications/notificationDeliveryStore.js';
import { NotificationFailedQueueStore } from './notifications/notificationFailedQueueStore.js';
import { NotificationHealthReader } from './notifications/notificationHealthReader.js';
import { NotificationMigrationStore } from './notifications/notificationMigrationStore.js';
import { NotificationOutboxStore } from './notifications/notificationOutboxStore.js';
import { NotificationSyncOutageReconciler } from './notifications/notificationSyncOutageReconciler.js';
import {
    DEFAULT_DELAYED_PENDING_THRESHOLD_SECONDS,
    DEFAULT_PENDING_NOTIFICATIONS_LIMIT,
    type ClaimReleaseOutcome,
    type DestinationDeliveryHealth,
    type FailedNotificationsFilter,
    type FailedNotificationsReport,
    type NotificationRecoveryResult,
    type PendingNotification,
    type RequeueFailedOptions,
    type RequeueFailedResult,
    type SupersededSyncOutageBatchResult,
    type SyncOutagePairCancellationResult,
    type SyncRecoveryDestinationParams,
} from './notifications/types.js';
import type { DatabaseSource } from './repoHelpers.js';

export {
    DEFAULT_DELAYED_PENDING_THRESHOLD_SECONDS,
    DEFAULT_FAILED_NOTIFICATIONS_LIMIT,
    DEFAULT_PENDING_NOTIFICATIONS_LIMIT,
    NOTIFICATION_EXPIRED_ERROR,
    SYNC_OUTAGE_RECOVERED_ERROR,
    type ClaimReleaseOutcome,
    type DestinationDeliveryHealth,
    type FailedNotificationRecord,
    type FailedNotificationSkipReason,
    type FailedNotificationsByEventType,
    type FailedNotificationsFilter,
    type FailedNotificationsReport,
    type FailedNotificationsSummary,
    type NotificationRecoveryResult,
    type NotificationStatus,
    type PendingNotification,
    type RequeueFailedOptions,
    type RequeueFailedResult,
    type SupersededSyncOutageBatchResult,
    type SyncOutagePairCancellationResult,
    type SyncRecoveryDestinationParams,
} from './notifications/types.js';

export class NotificationRepo {
    private readonly outboxStore: NotificationOutboxStore;
    private readonly deliveryStore: NotificationDeliveryStore;
    private readonly syncOutageReconciler: NotificationSyncOutageReconciler;
    private readonly migrationStore: NotificationMigrationStore;
    private readonly failedQueueStore: NotificationFailedQueueStore;
    private readonly healthReader: NotificationHealthReader;

    constructor(source: DatabaseSource) {
        this.outboxStore = new NotificationOutboxStore(source);
        this.deliveryStore = new NotificationDeliveryStore(source);
        this.syncOutageReconciler = new NotificationSyncOutageReconciler(source);
        this.migrationStore = new NotificationMigrationStore(source);
        this.failedQueueStore = new NotificationFailedQueueStore(source);
        this.healthReader = new NotificationHealthReader(source);
    }

    enqueueIfAbsent(
        message: string,
        eventType: string,
        eventId: string,
        chatId: number,
        messageThreadId: number,
        partIndex = 1,
        partCount = 1,
        expiresAt: number | null = null,
    ): boolean {
        return this.outboxStore.enqueueIfAbsent(
            message,
            eventType,
            eventId,
            chatId,
            messageThreadId,
            partIndex,
            partCount,
            expiresAt,
        );
    }

    enqueueCancelledIfAbsent(
        message: string,
        eventType: string,
        eventId: string,
        chatId: number,
        messageThreadId: number,
        lastError: string,
        partIndex = 1,
        partCount = 1,
        expiresAt: number | null = null,
    ): boolean {
        return this.outboxStore.enqueueCancelledIfAbsent(
            message,
            eventType,
            eventId,
            chatId,
            messageThreadId,
            lastError,
            partIndex,
            partCount,
            expiresAt,
        );
    }

    enqueueDomainEventIfAbsent(
        message: string,
        domainEventDestinationId: number,
        eventType: string,
        eventId: string,
        chatId: number,
        messageThreadId: number,
        partIndex = 1,
        partCount = 1,
        expiresAt: number | null = null,
    ): boolean {
        return this.outboxStore.enqueueDomainEventIfAbsent(
            message,
            domainEventDestinationId,
            eventType,
            eventId,
            chatId,
            messageThreadId,
            partIndex,
            partCount,
            expiresAt,
        );
    }

    enqueueDomainEventCancelledIfAbsent(
        message: string,
        domainEventDestinationId: number,
        eventType: string,
        eventId: string,
        chatId: number,
        messageThreadId: number,
        lastError: string,
        partIndex = 1,
        partCount = 1,
        expiresAt: number | null = null,
    ): boolean {
        return this.outboxStore.enqueueDomainEventCancelledIfAbsent(
            message,
            domainEventDestinationId,
            eventType,
            eventId,
            chatId,
            messageThreadId,
            lastError,
            partIndex,
            partCount,
            expiresAt,
        );
    }

    reconcileSyncRecoveryForDestination(
        params: SyncRecoveryDestinationParams,
    ): SyncOutagePairCancellationResult {
        return this.syncOutageReconciler.reconcileSyncRecoveryForDestination(params);
    }

    cancelSupersededSyncOutagePairs(): SupersededSyncOutageBatchResult {
        return this.syncOutageReconciler.cancelSupersededSyncOutagePairs();
    }

    getPending(
        limit: number = DEFAULT_PENDING_NOTIFICATIONS_LIMIT,
        nowEpochSeconds?: number,
    ): PendingNotification[] {
        return this.deliveryStore.getPending(limit, nowEpochSeconds);
    }

    isPending(notificationId: number): boolean {
        return this.deliveryStore.isPending(notificationId);
    }

    claimForSending(notificationId: number, claimedAt: number): boolean {
        return this.deliveryStore.claimForSending(notificationId, claimedAt);
    }

    cancelExpiredPending(nowEpochSeconds: number): number {
        return this.deliveryStore.cancelExpiredPending(nowEpochSeconds);
    }

    cancelPendingIfExpired(notificationId: number, nowEpochSeconds: number): boolean {
        return this.deliveryStore.cancelPendingIfExpired(notificationId, nowEpochSeconds);
    }

    cancelSendingIfExpired(notificationId: number, effectiveEpochSeconds: number): boolean {
        return this.deliveryStore.cancelSendingIfExpired(notificationId, effectiveEpochSeconds);
    }

    markAsSent(notificationId: number): boolean {
        return this.deliveryStore.markAsSent(notificationId);
    }

    reschedule(notificationId: number, nextAttemptAt: number, error: string): boolean {
        return this.deliveryStore.reschedule(notificationId, nextAttemptAt, error);
    }

    markAsFailed(notificationId: number, error: string): boolean {
        return this.deliveryStore.markAsFailed(notificationId, error);
    }

    cancelSendingIfSubscriptionInactive(notificationId: number): boolean {
        return this.deliveryStore.cancelSendingIfSubscriptionInactive(notificationId);
    }

    releaseClaimed(notificationId: number): ClaimReleaseOutcome {
        return this.deliveryStore.releaseClaimed(notificationId);
    }

    recoverAllSending(): NotificationRecoveryResult {
        return this.deliveryStore.recoverAllSending();
    }

    recoverStaleSending(claimedBeforeOrAtEpochSeconds: number): NotificationRecoveryResult {
        return this.deliveryStore.recoverStaleSending(claimedBeforeOrAtEpochSeconds);
    }

    cancelForSubscription(subscriptionId: number): number {
        return this.migrationStore.cancelForSubscription(subscriptionId);
    }

    migrateActiveChatId(oldChatId: number, newChatId: number): number {
        return this.migrationStore.migrateActiveChatId(oldChatId, newChatId);
    }

    requeueAfterChatMigration(
        notificationId: number,
        newChatId: number,
        nextAttemptAt: number,
        error: string,
    ): boolean {
        return this.migrationStore.requeueAfterChatMigration(
            notificationId,
            newChatId,
            nextAttemptAt,
            error,
        );
    }

    getFailedNotifications(
        filter: FailedNotificationsFilter = {},
        nowEpochSeconds?: number,
    ): FailedNotificationsReport {
        return this.failedQueueStore.getFailedNotifications(filter, nowEpochSeconds);
    }

    requeueFailed(options: RequeueFailedOptions = {}): RequeueFailedResult {
        return this.failedQueueStore.requeueFailed(options);
    }

    getDestinationDeliveryHealth(
        chatId: number,
        messageThreadId: number,
        nowEpochSeconds?: number,
        delayedPendingThresholdSeconds: number = DEFAULT_DELAYED_PENDING_THRESHOLD_SECONDS,
    ): DestinationDeliveryHealth {
        return this.healthReader.getDestinationDeliveryHealth(
            chatId,
            messageThreadId,
            nowEpochSeconds,
            delayedPendingThresholdSeconds,
        );
    }
}
