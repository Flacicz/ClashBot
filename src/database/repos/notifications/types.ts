export const DEFAULT_PENDING_NOTIFICATIONS_LIMIT = 100;
export const DEFAULT_FAILED_NOTIFICATIONS_LIMIT = 50;
export const DEFAULT_DELAYED_PENDING_THRESHOLD_SECONDS = 5 * 60;
export const NOTIFICATION_EXPIRED_ERROR = 'notification expired';
export const SYNC_OUTAGE_RECOVERED_ERROR = 'superseded by sync recovery';

export type NotificationStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';

export type FailedNotificationSkipReason =
    'inactive_subscription' | 'expired' | 'blocked_by_cancelled_part';

export interface FailedNotificationsFilter {
    readonly id?: number;
    readonly eventType?: string;
    readonly chatId?: number;
    readonly limit?: number;
}

export interface FailedNotificationRecord {
    readonly id: number;
    readonly domainEventDestinationId: number | null;
    readonly subscriptionId: number | null;
    readonly clanTag: string | null;
    readonly eventType: string;
    readonly eventId: string;
    readonly chatId: number;
    readonly messageThreadId: number;
    readonly partIndex: number;
    readonly partCount: number;
    readonly attempts: number;
    readonly lastError: string | null;
    readonly createdAt: number | null;
    readonly expiresAt: number | null;
    readonly subscriptionActive: boolean;
    readonly isExpired: boolean;
    readonly canRequeue: boolean;
    readonly skipReason: FailedNotificationSkipReason | null;
}

export interface FailedNotificationsByEventType {
    readonly eventType: string;
    readonly count: number;
}

export interface FailedNotificationsSummary {
    readonly totalFailed: number;
    readonly eligibleForRequeue: number;
    readonly skippedInactiveSubscription: number;
    readonly skippedExpired: number;
    readonly skippedBlockedByCancelledPart: number;
    readonly byEventType: readonly FailedNotificationsByEventType[];
}

export interface FailedNotificationsReport {
    readonly summary: FailedNotificationsSummary;
    readonly items: readonly FailedNotificationRecord[];
}

export interface RequeueFailedOptions extends FailedNotificationsFilter {
    readonly dryRun?: boolean;
    readonly nowEpochSeconds?: number;
}

export interface RequeueFailedResult {
    readonly dryRun: boolean;
    readonly matchedCount: number;
    readonly eligibleCount: number;
    readonly requeuedCount: number;
    readonly eligibleIds: readonly number[];
    readonly requeuedIds: readonly number[];
    readonly skippedInactiveSubscription: number;
    readonly skippedExpired: number;
    readonly skippedBlockedByCancelledPart: number;
    readonly skippedIds: readonly number[];
    readonly expandedSiblingCount: number;
    readonly items: readonly FailedNotificationRecord[];
}

export interface DestinationDeliveryHealth {
    readonly failedCount: number;
    readonly delayedPendingCount: number;
}

export interface NotificationRecoveryResult {
    readonly requeued: number;
    readonly cancelled: number;
}

export interface SyncRecoveryDestinationParams {
    readonly outageId: string;
    readonly chatId: number;
    readonly messageThreadId: number;
    readonly subscriptionId?: number;
}

export interface SyncOutagePairCancellationResult {
    readonly suppressedRecovery: boolean;
    readonly cancelledFailureNotifications: number;
    readonly cancelledFailureDestinations: number;
}

export interface SupersededSyncOutageBatchResult {
    readonly cancelledFailures: number;
    readonly cancelledFailureDestinations: number;
    readonly cancelledRecoveries: number;
}

export type ClaimReleaseOutcome = 'requeued' | 'cancelled' | 'not_found';

export interface PendingNotification {
    readonly id: number;
    readonly eventType: string;
    readonly eventId: string;
    readonly chatId: number;
    readonly messageThreadId: number;
    readonly messageText: string;
    readonly partIndex: number;
    readonly partCount: number;
    readonly attempts: number;
    readonly expiresAt: number | null;
}
