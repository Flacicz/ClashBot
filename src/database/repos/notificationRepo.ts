import { APPLICATION_EVENT_TYPES } from '../../events/applicationEvents.js';
import { type DatabaseSource, getConnection, runRepoQuery } from './repoHelpers.js';
import type { SqliteConnection } from '../database.js';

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

interface IdRow {
    readonly id: number;
}

interface ExistsRow {
    readonly found: number;
}

interface StatusRow {
    readonly status: NotificationStatus;
}

interface PendingSyncRecoveryRow {
    readonly id: number;
    readonly event_id: string;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly subscription_id: number | null;
}

interface PendingNotificationRow {
    readonly id: number;
    readonly event_type: string;
    readonly event_id: string;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly message_text: string;
    readonly part_index: number;
    readonly part_count: number;
    readonly attempts: number;
    readonly expires_at: number | null;
}

interface FailedNotificationIdentityRow {
    readonly domain_event_destination_id: number | null;
    readonly event_type: string;
    readonly event_id: string;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly part_index: number;
    readonly part_count: number;
}

interface FailedNotificationRow {
    readonly id: number;
    readonly domain_event_destination_id: number | null;
    readonly subscription_id: number | null;
    readonly clan_tag: string | null;
    readonly event_type: string;
    readonly event_id: string;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly part_index: number;
    readonly part_count: number;
    readonly attempts: number;
    readonly last_error: string | null;
    readonly created_at: number | null;
    readonly expires_at: number | null;
    readonly subscription_active: number;
    readonly is_expired: number;
    readonly has_cancelled_previous_part: number;
}

interface FailedSummaryRow {
    readonly total_failed: number;
    readonly eligible_for_requeue: number;
    readonly skipped_inactive_subscription: number;
    readonly skipped_expired: number;
    readonly skipped_blocked_by_cancelled_part: number;
}

interface FailedEventTypeCountRow {
    readonly event_type: string;
    readonly count: number;
}

interface DestinationDeliveryHealthRow {
    readonly failed_count: number;
    readonly delayed_pending_count: number;
}

const REPO_NAME = 'NotificationRepo';

const SUBSCRIPTION_ACTIVE_EXPR = `CASE
    WHEN n.domain_event_destination_id IS NOT NULL THEN
        EXISTS (
            SELECT 1
            FROM clan_subscriptions cs
            WHERE cs.subscription_id = d.subscription_id
              AND d.status != 'cancelled'
        )
    ELSE
        EXISTS (
            SELECT 1
            FROM clan_subscriptions cs
            WHERE cs.chat_id = n.chat_id
              AND cs.message_thread_id = n.message_thread_id
        )
END`;

const HAS_CANCELLED_PREVIOUS_PART_EXPR = `EXISTS (
    SELECT 1
    FROM notifications prev
    WHERE prev.part_index < n.part_index
      AND prev.status = 'cancelled'
      AND (
          (n.domain_event_destination_id IS NOT NULL
              AND prev.domain_event_destination_id = n.domain_event_destination_id
              AND prev.event_type = n.event_type
              AND prev.event_id = n.event_id)
          OR
          (n.domain_event_destination_id IS NULL
              AND prev.domain_event_destination_id IS NULL
              AND prev.event_type = n.event_type
              AND prev.event_id = n.event_id
              AND prev.chat_id = n.chat_id
              AND prev.message_thread_id = n.message_thread_id)
      )
)`;

const FAILED_NOTIFICATION_SELECT = `SELECT n.id,
       n.domain_event_destination_id,
       d.subscription_id,
       e.clan_tag,
       n.event_type,
       n.event_id,
       n.chat_id,
       n.message_thread_id,
       n.part_index,
       n.part_count,
       n.attempts,
       n.last_error,
       n.created_at,
       n.expires_at,
       ${SUBSCRIPTION_ACTIVE_EXPR} AS subscription_active,
       CASE
           WHEN n.expires_at IS NOT NULL AND n.expires_at <= ? THEN 1
           ELSE 0
       END AS is_expired,
       ${HAS_CANCELLED_PREVIOUS_PART_EXPR} AS has_cancelled_previous_part
FROM notifications n
LEFT JOIN domain_event_destinations d ON d.id = n.domain_event_destination_id
LEFT JOIN domain_events e ON e.id = d.domain_event_id`;

function computeFailedSkipReason(
    subscriptionActive: boolean,
    isExpired: boolean,
    hasCancelledPreviousPart: boolean,
): FailedNotificationSkipReason | null {
    if (!subscriptionActive) {
        return 'inactive_subscription';
    }
    if (isExpired) {
        return 'expired';
    }
    if (hasCancelledPreviousPart) {
        return 'blocked_by_cancelled_part';
    }
    return null;
}

function mapFailedNotificationRow(row: FailedNotificationRow): FailedNotificationRecord {
    const subscriptionActive = row.subscription_active !== 0;
    const isExpired = row.is_expired !== 0;
    const hasCancelledPreviousPart = row.has_cancelled_previous_part !== 0;
    const skipReason = computeFailedSkipReason(
        subscriptionActive,
        isExpired,
        hasCancelledPreviousPart,
    );

    return {
        id: row.id,
        domainEventDestinationId: row.domain_event_destination_id,
        subscriptionId: row.subscription_id,
        clanTag: row.clan_tag,
        eventType: row.event_type,
        eventId: row.event_id,
        chatId: row.chat_id,
        messageThreadId: row.message_thread_id,
        partIndex: row.part_index,
        partCount: row.part_count,
        attempts: row.attempts,
        lastError: row.last_error,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        subscriptionActive,
        isExpired,
        canRequeue: skipReason === null,
        skipReason,
    };
}

function getLogicalMessageGroupKey(record: FailedNotificationRecord): string {
    if (record.domainEventDestinationId !== null) {
        return `dest:${String(record.domainEventDestinationId)}:${record.eventType}:${record.eventId}`;
    }
    return `legacy:${record.eventType}:${record.eventId}:${String(record.chatId)}:${String(record.messageThreadId)}`;
}

export class NotificationRepo {
    private readonly source: DatabaseSource;

    constructor(source: DatabaseSource) {
        this.source = source;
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
        return runRepoQuery(
            REPO_NAME,
            'enqueue notification',
            { eventType, eventId, chatId, messageThreadId, partIndex, partCount, expiresAt },
            () => {
                const row = getConnection(this.source)
                    .prepare<
                        [string, string, number, number, string, number, number, number | null],
                        IdRow
                    >(
                        `INSERT INTO notifications (
                             event_type,
                             event_id,
                             chat_id,
                             message_thread_id,
                             message_text,
                             part_index,
                             part_count,
                             expires_at
                         )
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT (
                             event_type,
                             event_id,
                             chat_id,
                             message_thread_id,
                             part_index
                         ) WHERE domain_event_destination_id IS NULL DO NOTHING
                         RETURNING id;`,
                    )
                    .get(
                        eventType,
                        eventId,
                        chatId,
                        messageThreadId,
                        message,
                        partIndex,
                        partCount,
                        expiresAt,
                    );
                return row !== undefined;
            },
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
        return runRepoQuery(
            REPO_NAME,
            'enqueue cancelled notification',
            { eventType, eventId, chatId, messageThreadId, partIndex, partCount, expiresAt },
            () => {
                const row = getConnection(this.source)
                    .prepare<
                        [
                            string,
                            string,
                            number,
                            number,
                            string,
                            number,
                            number,
                            string,
                            number | null,
                        ],
                        IdRow
                    >(
                        `INSERT INTO notifications (
                             event_type,
                             event_id,
                             chat_id,
                             message_thread_id,
                             message_text,
                             part_index,
                             part_count,
                             status,
                             next_attempt_at,
                             last_error,
                             expires_at
                         )
                         VALUES (?, ?, ?, ?, ?, ?, ?, 'cancelled', NULL, ?, ?)
                         ON CONFLICT (
                             event_type,
                             event_id,
                             chat_id,
                             message_thread_id,
                             part_index
                         ) WHERE domain_event_destination_id IS NULL DO NOTHING
                         RETURNING id;`,
                    )
                    .get(
                        eventType,
                        eventId,
                        chatId,
                        messageThreadId,
                        message,
                        partIndex,
                        partCount,
                        lastError,
                        expiresAt,
                    );
                return row !== undefined;
            },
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
        return runRepoQuery(
            REPO_NAME,
            'enqueue notification for domain event destination',
            { domainEventDestinationId, eventType, eventId, chatId, messageThreadId, expiresAt },
            () => {
                const row = getConnection(this.source)
                    .prepare<
                        [
                            number,
                            string,
                            string,
                            number,
                            number,
                            string,
                            number,
                            number,
                            number | null,
                        ],
                        IdRow
                    >(
                        `INSERT INTO notifications (
                             domain_event_destination_id,
                             event_type,
                             event_id,
                             chat_id,
                             message_thread_id,
                             message_text,
                             part_index,
                             part_count,
                             expires_at
                         )
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON CONFLICT (
                             domain_event_destination_id,
                             event_type,
                             event_id,
                             part_index
                         ) DO NOTHING
                         RETURNING id;`,
                    )
                    .get(
                        domainEventDestinationId,
                        eventType,
                        eventId,
                        chatId,
                        messageThreadId,
                        message,
                        partIndex,
                        partCount,
                        expiresAt,
                    );
                return row !== undefined;
            },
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
        return runRepoQuery(
            REPO_NAME,
            'enqueue cancelled notification for domain event destination',
            { domainEventDestinationId, eventType, eventId, chatId, messageThreadId, expiresAt },
            () => {
                const row = getConnection(this.source)
                    .prepare<
                        [
                            number,
                            string,
                            string,
                            number,
                            number,
                            string,
                            number,
                            number,
                            string,
                            number | null,
                        ],
                        IdRow
                    >(
                        `INSERT INTO notifications (
                             domain_event_destination_id,
                             event_type,
                             event_id,
                             chat_id,
                             message_thread_id,
                             message_text,
                             part_index,
                             part_count,
                             status,
                             next_attempt_at,
                             last_error,
                             expires_at
                         )
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cancelled', NULL, ?, ?)
                         ON CONFLICT (
                             domain_event_destination_id,
                             event_type,
                             event_id,
                             part_index
                         ) DO NOTHING
                         RETURNING id;`,
                    )
                    .get(
                        domainEventDestinationId,
                        eventType,
                        eventId,
                        chatId,
                        messageThreadId,
                        message,
                        partIndex,
                        partCount,
                        lastError,
                        expiresAt,
                    );
                return row !== undefined;
            },
        );
    }

    reconcileSyncRecoveryForDestination(
        params: SyncRecoveryDestinationParams,
    ): SyncOutagePairCancellationResult {
        return runRepoQuery(
            REPO_NAME,
            'reconcile sync recovery against paired sync failure',
            {
                outageId: params.outageId,
                chatId: params.chatId,
                messageThreadId: params.messageThreadId,
                ...(params.subscriptionId !== undefined
                    ? { subscriptionId: params.subscriptionId }
                    : {}),
            },
            () => {
                const conn = getConnection(this.source);
                const runAtomic = (): SyncOutagePairCancellationResult =>
                    this.reconcileSyncRecoveryInTransaction(conn, params);

                return conn.inTransaction ? runAtomic() : conn.transaction(runAtomic).immediate();
            },
        );
    }

    cancelSupersededSyncOutagePairs(): SupersededSyncOutageBatchResult {
        return runRepoQuery(REPO_NAME, 'cancel superseded sync outage pairs', {}, () => {
            const conn = getConnection(this.source);
            const loadPendingRecoveriesStmt = conn.prepare<[string], PendingSyncRecoveryRow>(
                `SELECT n.id,
                        n.event_id,
                        n.chat_id,
                        n.message_thread_id,
                        d.subscription_id
                 FROM notifications n
                 LEFT JOIN domain_event_destinations d ON d.id = n.domain_event_destination_id
                 WHERE n.status = 'pending'
                   AND n.event_type = ?
                 ORDER BY n.created_at, n.id;`,
            );

            if (loadPendingRecoveriesStmt.all(APPLICATION_EVENT_TYPES.syncRecovery).length === 0) {
                return {
                    cancelledFailures: 0,
                    cancelledFailureDestinations: 0,
                    cancelledRecoveries: 0,
                };
            }

            const runAtomic = (): SupersededSyncOutageBatchResult => {
                const pendingRecoveries = loadPendingRecoveriesStmt.all(
                    APPLICATION_EVENT_TYPES.syncRecovery,
                );
                if (pendingRecoveries.length === 0) {
                    return {
                        cancelledFailures: 0,
                        cancelledFailureDestinations: 0,
                        cancelledRecoveries: 0,
                    };
                }

                const groups = new Map<
                    string,
                    {
                        readonly params: SyncRecoveryDestinationParams;
                        readonly notificationIds: number[];
                    }
                >();

                for (const row of pendingRecoveries) {
                    const key = `${row.event_id}:${String(row.chat_id)}:${String(row.message_thread_id)}:${String(row.subscription_id ?? 'null')}`;
                    const existing = groups.get(key);
                    if (existing !== undefined) {
                        existing.notificationIds.push(row.id);
                    } else {
                        groups.set(key, {
                            params: {
                                outageId: row.event_id,
                                chatId: row.chat_id,
                                messageThreadId: row.message_thread_id,
                                ...(row.subscription_id !== null
                                    ? { subscriptionId: row.subscription_id }
                                    : {}),
                            },
                            notificationIds: [row.id],
                        });
                    }
                }

                const cancelRecoveryStmt = conn.prepare<[string, number]>(
                    `UPDATE notifications
                     SET status = 'cancelled',
                         claimed_at = NULL,
                         next_attempt_at = NULL,
                         last_error = ?
                     WHERE id = ?
                       AND status = 'pending';`,
                );

                let cancelledFailures = 0;
                let cancelledFailureDestinations = 0;
                let cancelledRecoveries = 0;

                for (const group of groups.values()) {
                    const result = this.reconcileSyncRecoveryInTransaction(conn, group.params);
                    cancelledFailures += result.cancelledFailureNotifications;
                    cancelledFailureDestinations += result.cancelledFailureDestinations;

                    if (result.suppressedRecovery) {
                        for (const notificationId of group.notificationIds) {
                            const updated = cancelRecoveryStmt.run(
                                SYNC_OUTAGE_RECOVERED_ERROR,
                                notificationId,
                            );
                            cancelledRecoveries += updated.changes;
                        }
                    }
                }

                return {
                    cancelledFailures,
                    cancelledFailureDestinations,
                    cancelledRecoveries,
                };
            };

            return conn.inTransaction ? runAtomic() : conn.transaction(runAtomic).immediate();
        });
    }

    private reconcileSyncRecoveryInTransaction(
        conn: SqliteConnection,
        params: SyncRecoveryDestinationParams,
    ): SyncOutagePairCancellationResult {
        const subscriptionId = params.subscriptionId ?? null;

        const sentFailure = conn
            .prepare<[string, string, number, number, number | null, number | null], ExistsRow>(
                `SELECT EXISTS (
                     SELECT 1
                     FROM notifications n
                     LEFT JOIN domain_event_destinations d ON d.id = n.domain_event_destination_id
                     WHERE n.event_type = ?
                       AND n.event_id = ?
                       AND n.status = 'sent'
                       AND (
                           (n.chat_id = ? AND n.message_thread_id = ?)
                           OR (? IS NOT NULL AND d.subscription_id = ?)
                       )
                 ) AS found;`,
            )
            .get(
                APPLICATION_EVENT_TYPES.syncFailure,
                params.outageId,
                params.chatId,
                params.messageThreadId,
                subscriptionId,
                subscriptionId,
            );

        if ((sentFailure?.found ?? 0) !== 0) {
            return {
                suppressedRecovery: false,
                cancelledFailureNotifications: 0,
                cancelledFailureDestinations: 0,
            };
        }

        const cancelledNotificationsResult = conn
            .prepare<[string, string, string, number, number, number | null, number | null]>(
                `UPDATE notifications
                 SET status = 'cancelled',
                     claimed_at = NULL,
                     next_attempt_at = NULL,
                     last_error = ?
                 WHERE event_type = ?
                   AND event_id = ?
                   AND status IN ('pending', 'sending', 'failed')
                   AND (
                       (chat_id = ? AND message_thread_id = ?)
                       OR (
                           ? IS NOT NULL
                           AND domain_event_destination_id IN (
                               SELECT id
                               FROM domain_event_destinations
                               WHERE subscription_id = ?
                           )
                       )
                   );`,
            )
            .run(
                SYNC_OUTAGE_RECOVERED_ERROR,
                APPLICATION_EVENT_TYPES.syncFailure,
                params.outageId,
                params.chatId,
                params.messageThreadId,
                subscriptionId,
                subscriptionId,
            );

        const cancelledDestinationsResult = conn
            .prepare<[string, number, number, number | null, number | null, string, string]>(
                `UPDATE domain_event_destinations
                 SET status = 'cancelled',
                     cancelled_at = strftime('%s', 'now'),
                     next_attempt_at = NULL,
                     last_error = ?
                 WHERE status = 'pending'
                   AND (
                       (chat_id = ? AND message_thread_id = ?)
                       OR (? IS NOT NULL AND subscription_id = ?)
                   )
                   AND domain_event_id IN (
                       SELECT id
                       FROM domain_events
                       WHERE event_type = ?
                         AND event_id = ?
                   );`,
            )
            .run(
                SYNC_OUTAGE_RECOVERED_ERROR,
                params.chatId,
                params.messageThreadId,
                subscriptionId,
                subscriptionId,
                APPLICATION_EVENT_TYPES.syncFailure,
                params.outageId,
            );

        if (cancelledNotificationsResult.changes > 0 || cancelledDestinationsResult.changes > 0) {
            return {
                suppressedRecovery: true,
                cancelledFailureNotifications: cancelledNotificationsResult.changes,
                cancelledFailureDestinations: cancelledDestinationsResult.changes,
            };
        }

        const existingCancelledFailure = conn
            .prepare<
                [
                    string,
                    string,
                    number,
                    number,
                    number | null,
                    number | null,
                    string,
                    string,
                    number,
                    number,
                    number | null,
                    number | null,
                ],
                ExistsRow
            >(
                `SELECT (
                     EXISTS (
                         SELECT 1
                         FROM notifications n
                         LEFT JOIN domain_event_destinations d ON d.id = n.domain_event_destination_id
                         WHERE n.event_type = ?
                           AND n.event_id = ?
                           AND n.status = 'cancelled'
                           AND (
                               (n.chat_id = ? AND n.message_thread_id = ?)
                               OR (? IS NOT NULL AND d.subscription_id = ?)
                           )
                     )
                     OR EXISTS (
                         SELECT 1
                         FROM domain_event_destinations d
                         JOIN domain_events e ON e.id = d.domain_event_id
                         WHERE e.event_type = ?
                           AND e.event_id = ?
                           AND d.status = 'cancelled'
                           AND (
                               (d.chat_id = ? AND d.message_thread_id = ?)
                               OR (? IS NOT NULL AND d.subscription_id = ?)
                           )
                     )
                 ) AS found;`,
            )
            .get(
                APPLICATION_EVENT_TYPES.syncFailure,
                params.outageId,
                params.chatId,
                params.messageThreadId,
                subscriptionId,
                subscriptionId,
                APPLICATION_EVENT_TYPES.syncFailure,
                params.outageId,
                params.chatId,
                params.messageThreadId,
                subscriptionId,
                subscriptionId,
            );

        return {
            suppressedRecovery: (existingCancelledFailure?.found ?? 0) !== 0,
            cancelledFailureNotifications: 0,
            cancelledFailureDestinations: 0,
        };
    }

    getPending(
        limit: number = DEFAULT_PENDING_NOTIFICATIONS_LIMIT,
        nowEpochSeconds?: number,
    ): PendingNotification[] {
        if (limit <= 0) {
            return [];
        }

        return runRepoQuery(
            REPO_NAME,
            'load pending notifications',
            { limit, ...(nowEpochSeconds !== undefined ? { nowEpochSeconds } : {}) },
            () => {
                const rows = getConnection(this.source)
                    .prepare<
                        [
                            number | null,
                            number | null,
                            number | null,
                            string,
                            string,
                            string,
                            string,
                            string,
                            number,
                        ],
                        PendingNotificationRow
                    >(
                        `WITH ranked AS (
                             SELECT n.id,
                                    n.event_type,
                                    n.event_id,
                                    n.chat_id,
                                    n.message_thread_id,
                                    n.message_text,
                                    n.part_index,
                                    n.part_count,
                                    n.attempts,
                                    n.expires_at,
                                    n.created_at,
                                    ROW_NUMBER() OVER (
                                        PARTITION BY n.chat_id, n.message_thread_id
                                        ORDER BY n.created_at, n.id
                                    ) AS rn
                             FROM notifications n
                             WHERE n.status = 'pending'
                               AND (n.next_attempt_at IS NULL
                                    OR (n.attempts = 0
                                        AND n.next_attempt_at <= MAX(COALESCE(?, 0), CAST(strftime('%s', 'now') AS INTEGER)))
                                    OR (n.attempts > 0
                                        AND n.next_attempt_at <= COALESCE(?, CAST(strftime('%s', 'now') AS INTEGER))))
                               AND (n.expires_at IS NULL
                                    OR n.expires_at > COALESCE(?, CAST(strftime('%s', 'now') AS INTEGER)))
                               AND (
                                   n.part_index = 1
                                   OR NOT EXISTS (
                                       SELECT 1
                                       FROM notifications prev
                                       WHERE prev.part_index < n.part_index
                                         AND prev.status != 'sent'
                                         AND (
                                             (n.domain_event_destination_id IS NOT NULL
                                                 AND prev.domain_event_destination_id = n.domain_event_destination_id
                                                 AND prev.event_type = n.event_type
                                                 AND prev.event_id = n.event_id)
                                             OR
                                             (n.domain_event_destination_id IS NULL
                                                 AND prev.domain_event_destination_id IS NULL
                                                 AND prev.event_type = n.event_type
                                                 AND prev.event_id = n.event_id
                                                 AND prev.chat_id = n.chat_id
                                                 AND prev.message_thread_id = n.message_thread_id)
                                         )
                                   )
                               )
                               AND (
                                   n.event_type != ?
                                   OR (
                                       NOT EXISTS (
                                           SELECT 1
                                           FROM notifications fail
                                           WHERE fail.event_type = ?
                                             AND fail.event_id = n.event_id
                                             AND fail.chat_id = n.chat_id
                                             AND fail.message_thread_id = n.message_thread_id
                                             AND fail.status IN ('pending', 'sending')
                                       )
                                       AND NOT EXISTS (
                                           SELECT 1
                                           FROM domain_event_destinations fd
                                           JOIN domain_events fe ON fe.id = fd.domain_event_id
                                           WHERE fe.event_type = ?
                                             AND fe.event_id = n.event_id
                                             AND fd.chat_id = n.chat_id
                                             AND fd.message_thread_id = n.message_thread_id
                                             AND fd.status = 'pending'
                                       )
                                       AND (
                                           EXISTS (
                                               SELECT 1
                                               FROM notifications fail_sent
                                               WHERE fail_sent.event_type = ?
                                                 AND fail_sent.event_id = n.event_id
                                                 AND fail_sent.chat_id = n.chat_id
                                                 AND fail_sent.message_thread_id = n.message_thread_id
                                                 AND fail_sent.status = 'sent'
                                           )
                                           OR NOT EXISTS (
                                               SELECT 1
                                               FROM notifications fail_any
                                               WHERE fail_any.event_type = ?
                                                 AND fail_any.event_id = n.event_id
                                                 AND fail_any.chat_id = n.chat_id
                                                 AND fail_any.message_thread_id = n.message_thread_id
                                           )
                                       )
                                   )
                               )
                         )
                         SELECT id,
                                event_type,
                                event_id,
                                chat_id,
                                message_thread_id,
                                message_text,
                                part_index,
                                part_count,
                                attempts,
                                expires_at
                         FROM ranked
                         ORDER BY rn, created_at, id
                         LIMIT ?;`,
                    )
                    .all(
                        nowEpochSeconds ?? null,
                        nowEpochSeconds ?? null,
                        nowEpochSeconds ?? null,
                        APPLICATION_EVENT_TYPES.syncRecovery,
                        APPLICATION_EVENT_TYPES.syncFailure,
                        APPLICATION_EVENT_TYPES.syncFailure,
                        APPLICATION_EVENT_TYPES.syncFailure,
                        APPLICATION_EVENT_TYPES.syncFailure,
                        limit,
                    );

                return rows.map((row) => ({
                    id: row.id,
                    eventType: row.event_type,
                    eventId: row.event_id,
                    chatId: row.chat_id,
                    messageThreadId: row.message_thread_id,
                    messageText: row.message_text,
                    partIndex: row.part_index,
                    partCount: row.part_count,
                    attempts: row.attempts,
                    expiresAt: row.expires_at,
                }));
            },
        );
    }

    isPending(notificationId: number): boolean {
        return runRepoQuery(
            REPO_NAME,
            'check pending status of notification',
            { notificationId },
            () => {
                const row = getConnection(this.source)
                    .prepare<[number], ExistsRow>(
                        `SELECT EXISTS(
                             SELECT 1
                             FROM notifications
                             WHERE id = ?
                               AND status = 'pending'
                         ) AS found;`,
                    )
                    .get(notificationId);
                return (row?.found ?? 0) !== 0;
            },
        );
    }

    claimForSending(notificationId: number, claimedAt: number): boolean {
        return runRepoQuery(
            REPO_NAME,
            'claim notification for sending',
            { notificationId, claimedAt },
            () => {
                const result = getConnection(this.source)
                    .prepare<[number, number, number]>(
                        `UPDATE notifications
                         SET status = 'sending',
                             claimed_at = ?
                         WHERE id = ?
                           AND status = 'pending'
                           AND (expires_at IS NULL OR expires_at > ?);`,
                    )
                    .run(claimedAt, notificationId, claimedAt);
                return result.changes === 1;
            },
        );
    }

    cancelExpiredPending(nowEpochSeconds: number): number {
        return runRepoQuery(
            REPO_NAME,
            'cancel expired pending notifications',
            { nowEpochSeconds },
            () => {
                const result = getConnection(this.source)
                    .prepare<[string, number]>(
                        `UPDATE notifications
                         SET status = 'cancelled',
                             next_attempt_at = NULL,
                             last_error = ?
                         WHERE status = 'pending'
                           AND expires_at IS NOT NULL
                           AND expires_at <= ?;`,
                    )
                    .run(NOTIFICATION_EXPIRED_ERROR, nowEpochSeconds);
                return result.changes;
            },
        );
    }

    cancelPendingIfExpired(notificationId: number, nowEpochSeconds: number): boolean {
        return runRepoQuery(
            REPO_NAME,
            'cancel expired pending notification by id',
            { notificationId, nowEpochSeconds },
            () => {
                const result = getConnection(this.source)
                    .prepare<[string, number, number]>(
                        `UPDATE notifications
                         SET status = 'cancelled',
                             next_attempt_at = NULL,
                             last_error = ?
                         WHERE id = ?
                           AND status = 'pending'
                           AND expires_at IS NOT NULL
                           AND expires_at <= ?;`,
                    )
                    .run(NOTIFICATION_EXPIRED_ERROR, notificationId, nowEpochSeconds);
                return result.changes === 1;
            },
        );
    }

    cancelSendingIfExpired(notificationId: number, effectiveEpochSeconds: number): boolean {
        return runRepoQuery(
            REPO_NAME,
            'cancel claimed notification that expired before retry',
            { notificationId, effectiveEpochSeconds },
            () => {
                const result = getConnection(this.source)
                    .prepare<[string, number, number]>(
                        `UPDATE notifications
                         SET status = 'cancelled',
                             claimed_at = NULL,
                             next_attempt_at = NULL,
                             last_error = ?
                         WHERE id = ?
                           AND status = 'sending'
                           AND expires_at IS NOT NULL
                           AND expires_at <= ?;`,
                    )
                    .run(NOTIFICATION_EXPIRED_ERROR, notificationId, effectiveEpochSeconds);
                return result.changes === 1;
            },
        );
    }

    markAsSent(notificationId: number): boolean {
        return runRepoQuery(REPO_NAME, 'mark notification as sent', { notificationId }, () => {
            const result = getConnection(this.source)
                .prepare<[number]>(
                    `UPDATE notifications
                     SET status = 'sent',
                         sent_at = strftime('%s', 'now'),
                         next_attempt_at = NULL,
                         claimed_at = NULL,
                         last_error = NULL
                     WHERE id = ?
                       AND status = 'sending';`,
                )
                .run(notificationId);
            return result.changes === 1;
        });
    }

    reschedule(notificationId: number, nextAttemptAt: number, error: string): boolean {
        return runRepoQuery(
            REPO_NAME,
            'reschedule notification',
            { notificationId, nextAttemptAt },
            () => {
                const result = getConnection(this.source)
                    .prepare<[number, string, number]>(
                        `UPDATE notifications
                         SET status = 'pending',
                             attempts = attempts + 1,
                             next_attempt_at = ?,
                             claimed_at = NULL,
                             last_error = ?
                         WHERE id = ?
                           AND status = 'sending';`,
                    )
                    .run(nextAttemptAt, error, notificationId);
                return result.changes === 1;
            },
        );
    }

    markAsFailed(notificationId: number, error: string): boolean {
        return runRepoQuery(REPO_NAME, 'mark notification as failed', { notificationId }, () => {
            const conn = getConnection(this.source);
            const runAtomic = (): boolean => {
                const updated = conn
                    .prepare<[string, number], FailedNotificationIdentityRow>(
                        `UPDATE notifications
                         SET status = 'failed',
                             attempts = attempts + 1,
                             next_attempt_at = NULL,
                             claimed_at = NULL,
                             last_error = ?,
                             sent_at = NULL
                         WHERE id = ?
                           AND status = 'sending'
                         RETURNING domain_event_destination_id,
                                   event_type,
                                   event_id,
                                   chat_id,
                                   message_thread_id,
                                   part_index,
                                   part_count;`,
                    )
                    .get(error, notificationId);

                if (updated === undefined) {
                    return false;
                }

                if (updated.part_index < updated.part_count) {
                    const cascadeError = `Previous part ${String(updated.part_index)}/${String(updated.part_count)} failed: ${error}`;
                    if (updated.domain_event_destination_id !== null) {
                        conn.prepare<[string, number, string, string, number]>(
                            `UPDATE notifications
                             SET status = 'failed',
                                 next_attempt_at = NULL,
                                 claimed_at = NULL,
                                 last_error = ?,
                                 sent_at = NULL
                             WHERE status = 'pending'
                               AND domain_event_destination_id = ?
                               AND event_type = ?
                               AND event_id = ?
                               AND part_index > ?;`,
                        ).run(
                            cascadeError,
                            updated.domain_event_destination_id,
                            updated.event_type,
                            updated.event_id,
                            updated.part_index,
                        );
                    } else {
                        conn.prepare<[string, string, string, number, number, number]>(
                            `UPDATE notifications
                             SET status = 'failed',
                                 next_attempt_at = NULL,
                                 claimed_at = NULL,
                                 last_error = ?,
                                 sent_at = NULL
                             WHERE status = 'pending'
                               AND domain_event_destination_id IS NULL
                               AND event_type = ?
                               AND event_id = ?
                               AND chat_id = ?
                               AND message_thread_id = ?
                               AND part_index > ?;`,
                        ).run(
                            cascadeError,
                            updated.event_type,
                            updated.event_id,
                            updated.chat_id,
                            updated.message_thread_id,
                            updated.part_index,
                        );
                    }
                }

                return true;
            };

            return conn.inTransaction ? runAtomic() : conn.transaction(runAtomic).immediate();
        });
    }

    cancelSendingIfSubscriptionInactive(notificationId: number): boolean {
        return runRepoQuery(
            REPO_NAME,
            'cancel claimed notification for inactive subscription',
            { notificationId },
            () => {
                const result = getConnection(this.source)
                    .prepare<[number]>(
                        `UPDATE notifications
                         SET status = 'cancelled',
                             claimed_at = NULL,
                             next_attempt_at = NULL,
                             last_error = 'subscription cancelled'
                         WHERE id = ?
                           AND status = 'sending'
                           AND domain_event_destination_id IS NOT NULL
                           AND NOT EXISTS (
                               SELECT 1
                               FROM domain_event_destinations d
                               JOIN clan_subscriptions cs ON cs.subscription_id = d.subscription_id
                               WHERE d.id = notifications.domain_event_destination_id
                           );`,
                    )
                    .run(notificationId);
                return result.changes === 1;
            },
        );
    }

    releaseClaimed(notificationId: number): ClaimReleaseOutcome {
        return runRepoQuery(REPO_NAME, 'release claimed notification', { notificationId }, () => {
            const row = getConnection(this.source)
                .prepare<[number], StatusRow>(
                    `UPDATE notifications
                         SET status = CASE
                                 WHEN domain_event_destination_id IS NOT NULL
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM domain_event_destinations d
                                      JOIN clan_subscriptions cs ON cs.subscription_id = d.subscription_id
                                      WHERE d.id = notifications.domain_event_destination_id
                                  ) THEN 'cancelled'
                                 ELSE 'pending'
                             END,
                             claimed_at = NULL,
                             next_attempt_at = CASE
                                 WHEN domain_event_destination_id IS NOT NULL
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM domain_event_destinations d
                                      JOIN clan_subscriptions cs ON cs.subscription_id = d.subscription_id
                                      WHERE d.id = notifications.domain_event_destination_id
                                  ) THEN NULL
                                 ELSE next_attempt_at
                             END,
                             last_error = CASE
                                 WHEN domain_event_destination_id IS NOT NULL
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM domain_event_destinations d
                                      JOIN clan_subscriptions cs ON cs.subscription_id = d.subscription_id
                                      WHERE d.id = notifications.domain_event_destination_id
                                  ) THEN 'subscription cancelled'
                                 ELSE last_error
                             END
                         WHERE id = ?
                           AND status = 'sending'
                         RETURNING status;`,
                )
                .get(notificationId);

            if (row === undefined) {
                return 'not_found';
            }
            return row.status === 'cancelled' ? 'cancelled' : 'requeued';
        });
    }

    recoverAllSending(): NotificationRecoveryResult {
        return this.recoverSending(null);
    }

    recoverStaleSending(claimedBeforeOrAtEpochSeconds: number): NotificationRecoveryResult {
        return this.recoverSending(claimedBeforeOrAtEpochSeconds);
    }

    private recoverSending(cutoffEpochSeconds: number | null): NotificationRecoveryResult {
        return runRepoQuery(
            REPO_NAME,
            cutoffEpochSeconds === null
                ? 'recover all sending notifications on startup'
                : 'recover stale sending notifications by TTL',
            cutoffEpochSeconds === null ? {} : { cutoffEpochSeconds },
            () => {
                const rows = getConnection(this.source)
                    .prepare<[number | null, number | null], StatusRow>(
                        `UPDATE notifications
                         SET status = CASE
                                 WHEN domain_event_destination_id IS NOT NULL
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM domain_event_destinations d
                                      JOIN clan_subscriptions cs ON cs.subscription_id = d.subscription_id
                                      WHERE d.id = notifications.domain_event_destination_id
                                  ) THEN 'cancelled'
                                 ELSE 'pending'
                             END,
                             claimed_at = NULL,
                             next_attempt_at = CASE
                                 WHEN domain_event_destination_id IS NOT NULL
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM domain_event_destinations d
                                      JOIN clan_subscriptions cs ON cs.subscription_id = d.subscription_id
                                      WHERE d.id = notifications.domain_event_destination_id
                                  ) THEN NULL
                                 ELSE next_attempt_at
                             END,
                             last_error = CASE
                                 WHEN domain_event_destination_id IS NOT NULL
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM domain_event_destinations d
                                      JOIN clan_subscriptions cs ON cs.subscription_id = d.subscription_id
                                      WHERE d.id = notifications.domain_event_destination_id
                                  ) THEN 'subscription cancelled'
                                 ELSE last_error
                             END
                         WHERE status = 'sending'
                           AND (? IS NULL OR claimed_at IS NULL OR claimed_at <= ?)
                         RETURNING status;`,
                    )
                    .all(cutoffEpochSeconds, cutoffEpochSeconds);

                let requeued = 0;
                let cancelled = 0;
                for (const row of rows) {
                    if (row.status === 'cancelled') {
                        cancelled += 1;
                    } else {
                        requeued += 1;
                    }
                }
                return { requeued, cancelled };
            },
        );
    }

    cancelForSubscription(subscriptionId: number): number {
        return runRepoQuery(
            REPO_NAME,
            'cancel pending notifications for subscription',
            { subscriptionId },
            () => {
                const result = getConnection(this.source)
                    .prepare<[number]>(
                        `UPDATE notifications
                         SET status = 'cancelled',
                             next_attempt_at = NULL,
                             last_error = 'subscription cancelled'
                         WHERE status = 'pending'
                           AND domain_event_destination_id IN (
                               SELECT id
                               FROM domain_event_destinations
                               WHERE subscription_id = ?
                           );`,
                    )
                    .run(subscriptionId);
                return result.changes;
            },
        );
    }

    migrateActiveChatId(oldChatId: number, newChatId: number): number {
        if (oldChatId === newChatId) {
            return 0;
        }

        return runRepoQuery(
            REPO_NAME,
            'migrate active notifications chat_id',
            { oldChatId, newChatId },
            () => {
                const conn = getConnection(this.source);
                const runAtomic = (): number => {
                    conn.prepare<[number, number]>(
                        `UPDATE notifications
                         SET status = 'cancelled',
                             claimed_at = NULL,
                             next_attempt_at = NULL,
                             last_error = 'chat migrated duplicate'
                         WHERE chat_id = ?
                           AND status IN ('pending', 'sending')
                           AND domain_event_destination_id IS NULL
                           AND EXISTS (
                               SELECT 1
                               FROM notifications existing
                               WHERE existing.domain_event_destination_id IS NULL
                                 AND existing.event_type = notifications.event_type
                                 AND existing.event_id = notifications.event_id
                                 AND existing.chat_id = ?
                                 AND existing.message_thread_id = notifications.message_thread_id
                                 AND existing.part_index = notifications.part_index
                           );`,
                    ).run(oldChatId, newChatId);

                    const result = conn
                        .prepare<[number, number]>(
                            `UPDATE notifications
                             SET chat_id = ?
                             WHERE chat_id = ?
                               AND status IN ('pending', 'sending');`,
                        )
                        .run(newChatId, oldChatId);

                    return result.changes;
                };

                return conn.inTransaction ? runAtomic() : conn.transaction(runAtomic).immediate();
            },
        );
    }

    requeueAfterChatMigration(
        notificationId: number,
        newChatId: number,
        nextAttemptAt: number,
        error: string,
    ): boolean {
        return runRepoQuery(
            REPO_NAME,
            'requeue notification after chat migration',
            { notificationId, newChatId, nextAttemptAt },
            () => {
                const result = getConnection(this.source)
                    .prepare<[number, number, string, number]>(
                        `UPDATE notifications
                         SET status = 'pending',
                             chat_id = ?,
                             attempts = attempts + 1,
                             next_attempt_at = ?,
                             claimed_at = NULL,
                             last_error = ?
                         WHERE id = ?
                           AND status = 'sending';`,
                    )
                    .run(newChatId, nextAttemptAt, error, notificationId);
                return result.changes === 1;
            },
        );
    }

    getFailedNotifications(
        filter: FailedNotificationsFilter = {},
        nowEpochSeconds?: number,
    ): FailedNotificationsReport {
        const effectiveNow = nowEpochSeconds ?? Math.floor(Date.now() / 1000);
        const filterId = filter.id ?? null;
        const filterEventType = filter.eventType ?? null;
        const filterChatId = filter.chatId ?? null;
        const limit = filter.limit ?? DEFAULT_FAILED_NOTIFICATIONS_LIMIT;

        return runRepoQuery(
            REPO_NAME,
            'load failed notifications report',
            {
                ...(filter.id !== undefined ? { id: filter.id } : {}),
                ...(filter.eventType !== undefined ? { eventType: filter.eventType } : {}),
                ...(filter.chatId !== undefined ? { chatId: filter.chatId } : {}),
                limit,
                nowEpochSeconds: effectiveNow,
            },
            () => {
                const conn = getConnection(this.source);
                const runSnapshot = (): FailedNotificationsReport => {
                    const summaryRow = conn
                        .prepare<
                            [
                                number,
                                number | null,
                                number | null,
                                string | null,
                                string | null,
                                number | null,
                                number | null,
                            ],
                            FailedSummaryRow
                        >(
                            `WITH failed_eval AS (
                                 SELECT ${SUBSCRIPTION_ACTIVE_EXPR} AS subscription_active,
                                        CASE
                                            WHEN n.expires_at IS NOT NULL AND n.expires_at <= ? THEN 1
                                            ELSE 0
                                        END AS is_expired,
                                        ${HAS_CANCELLED_PREVIOUS_PART_EXPR} AS has_cancelled_previous_part
                                 FROM notifications n
                                 LEFT JOIN domain_event_destinations d ON d.id = n.domain_event_destination_id
                                 WHERE n.status = 'failed'
                                   AND (? IS NULL OR n.id = ?)
                                   AND (? IS NULL OR n.event_type = ?)
                                   AND (? IS NULL OR n.chat_id = ?)
                             )
                             SELECT COUNT(*) AS total_failed,
                                    COALESCE(SUM(CASE
                                        WHEN subscription_active = 1
                                         AND is_expired = 0
                                         AND has_cancelled_previous_part = 0 THEN 1
                                        ELSE 0
                                    END), 0) AS eligible_for_requeue,
                                    COALESCE(SUM(CASE
                                        WHEN subscription_active = 0 THEN 1
                                        ELSE 0
                                    END), 0) AS skipped_inactive_subscription,
                                    COALESCE(SUM(CASE
                                        WHEN subscription_active = 1
                                         AND is_expired = 1 THEN 1
                                        ELSE 0
                                    END), 0) AS skipped_expired,
                                    COALESCE(SUM(CASE
                                        WHEN subscription_active = 1
                                         AND is_expired = 0
                                         AND has_cancelled_previous_part = 1 THEN 1
                                        ELSE 0
                                    END), 0) AS skipped_blocked_by_cancelled_part
                             FROM failed_eval;`,
                        )
                        .get(
                            effectiveNow,
                            filterId,
                            filterId,
                            filterEventType,
                            filterEventType,
                            filterChatId,
                            filterChatId,
                        );

                    const eventTypeRows = conn
                        .prepare<
                            [
                                number | null,
                                number | null,
                                string | null,
                                string | null,
                                number | null,
                                number | null,
                            ],
                            FailedEventTypeCountRow
                        >(
                            `SELECT n.event_type, COUNT(*) AS count
                             FROM notifications n
                             WHERE n.status = 'failed'
                               AND (? IS NULL OR n.id = ?)
                               AND (? IS NULL OR n.event_type = ?)
                               AND (? IS NULL OR n.chat_id = ?)
                             GROUP BY n.event_type
                             ORDER BY count DESC, n.event_type ASC;`,
                        )
                        .all(
                            filterId,
                            filterId,
                            filterEventType,
                            filterEventType,
                            filterChatId,
                            filterChatId,
                        );

                    const itemRows =
                        limit <= 0
                            ? []
                            : conn
                                  .prepare<
                                      [
                                          number,
                                          number | null,
                                          number | null,
                                          string | null,
                                          string | null,
                                          number | null,
                                          number | null,
                                          number,
                                      ],
                                      FailedNotificationRow
                                  >(
                                      `${FAILED_NOTIFICATION_SELECT}
                                       WHERE n.status = 'failed'
                                         AND (? IS NULL OR n.id = ?)
                                         AND (? IS NULL OR n.event_type = ?)
                                         AND (? IS NULL OR n.chat_id = ?)
                                       ORDER BY n.created_at ASC, n.id ASC
                                       LIMIT ?;`,
                                  )
                                  .all(
                                      effectiveNow,
                                      filterId,
                                      filterId,
                                      filterEventType,
                                      filterEventType,
                                      filterChatId,
                                      filterChatId,
                                      limit,
                                  );

                    return {
                        summary: {
                            totalFailed: summaryRow?.total_failed ?? 0,
                            eligibleForRequeue: summaryRow?.eligible_for_requeue ?? 0,
                            skippedInactiveSubscription:
                                summaryRow?.skipped_inactive_subscription ?? 0,
                            skippedExpired: summaryRow?.skipped_expired ?? 0,
                            skippedBlockedByCancelledPart:
                                summaryRow?.skipped_blocked_by_cancelled_part ?? 0,
                            byEventType: eventTypeRows.map((row) => ({
                                eventType: row.event_type,
                                count: row.count,
                            })),
                        },
                        items: itemRows.map(mapFailedNotificationRow),
                    };
                };

                return conn.inTransaction
                    ? runSnapshot()
                    : conn.transaction(runSnapshot).deferred();
            },
        );
    }

    requeueFailed(options: RequeueFailedOptions = {}): RequeueFailedResult {
        const dryRun = options.dryRun ?? false;
        const effectiveNow = options.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
        const filterId = options.id ?? null;
        const filterEventType = options.eventType ?? null;
        const filterChatId = options.chatId ?? null;
        const limit = options.limit ?? null;

        if (limit !== null && limit <= 0) {
            return {
                dryRun,
                matchedCount: 0,
                eligibleCount: 0,
                requeuedCount: 0,
                eligibleIds: [],
                requeuedIds: [],
                skippedInactiveSubscription: 0,
                skippedExpired: 0,
                skippedBlockedByCancelledPart: 0,
                skippedIds: [],
                expandedSiblingCount: 0,
                items: [],
            };
        }

        return runRepoQuery(
            REPO_NAME,
            dryRun ? 'dry-run requeue failed notifications' : 'requeue failed notifications',
            {
                dryRun,
                ...(options.id !== undefined ? { id: options.id } : {}),
                ...(options.eventType !== undefined ? { eventType: options.eventType } : {}),
                ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
                ...(options.limit !== undefined ? { limit: options.limit } : {}),
                nowEpochSeconds: effectiveNow,
            },
            () => {
                const conn = getConnection(this.source);
                const runAtomic = (): RequeueFailedResult => {
                    const seedRows = conn
                        .prepare<
                            [
                                number,
                                number | null,
                                number | null,
                                string | null,
                                string | null,
                                number | null,
                                number | null,
                                number | null,
                            ],
                            FailedNotificationRow
                        >(
                            `${FAILED_NOTIFICATION_SELECT}
                             WHERE n.status = 'failed'
                               AND (? IS NULL OR n.id = ?)
                               AND (? IS NULL OR n.event_type = ?)
                               AND (? IS NULL OR n.chat_id = ?)
                             ORDER BY n.created_at ASC, n.id ASC
                             LIMIT COALESCE(?, -1);`,
                        )
                        .all(
                            effectiveNow,
                            filterId,
                            filterId,
                            filterEventType,
                            filterEventType,
                            filterChatId,
                            filterChatId,
                            limit,
                        );

                    if (seedRows.length === 0) {
                        return {
                            dryRun,
                            matchedCount: 0,
                            eligibleCount: 0,
                            requeuedCount: 0,
                            eligibleIds: [],
                            requeuedIds: [],
                            skippedInactiveSubscription: 0,
                            skippedExpired: 0,
                            skippedBlockedByCancelledPart: 0,
                            skippedIds: [],
                            expandedSiblingCount: 0,
                            items: [],
                        };
                    }

                    const seedRecords = seedRows.map(mapFailedNotificationRow);
                    const seedIds = new Set(seedRecords.map((record) => record.id));

                    const loadDurableGroupStmt = conn.prepare<
                        [number, number, string, string],
                        FailedNotificationRow
                    >(
                        `${FAILED_NOTIFICATION_SELECT}
                         WHERE n.status = 'failed'
                           AND n.domain_event_destination_id = ?
                           AND n.event_type = ?
                           AND n.event_id = ?
                         ORDER BY n.part_index ASC, n.id ASC;`,
                    );
                    const loadLegacyGroupStmt = conn.prepare<
                        [number, string, string, number, number],
                        FailedNotificationRow
                    >(
                        `${FAILED_NOTIFICATION_SELECT}
                         WHERE n.status = 'failed'
                           AND n.domain_event_destination_id IS NULL
                           AND n.event_type = ?
                           AND n.event_id = ?
                           AND n.chat_id = ?
                           AND n.message_thread_id = ?
                         ORDER BY n.part_index ASC, n.id ASC;`,
                    );

                    const seenGroups = new Set<string>();
                    const evaluatedItems: FailedNotificationRecord[] = [];
                    const eligibleIds: number[] = [];
                    const skippedIds: number[] = [];
                    let skippedInactiveSubscription = 0;
                    let skippedExpired = 0;
                    let skippedBlockedByCancelledPart = 0;
                    let expandedSiblingCount = 0;

                    for (const seed of seedRecords) {
                        const groupKey = getLogicalMessageGroupKey(seed);
                        if (seenGroups.has(groupKey)) {
                            continue;
                        }
                        seenGroups.add(groupKey);

                        let groupRecords: FailedNotificationRecord[];
                        if (seed.partCount > 1) {
                            const siblingRows =
                                seed.domainEventDestinationId !== null
                                    ? loadDurableGroupStmt.all(
                                          effectiveNow,
                                          seed.domainEventDestinationId,
                                          seed.eventType,
                                          seed.eventId,
                                      )
                                    : loadLegacyGroupStmt.all(
                                          effectiveNow,
                                          seed.eventType,
                                          seed.eventId,
                                          seed.chatId,
                                          seed.messageThreadId,
                                      );
                            groupRecords = siblingRows.map(mapFailedNotificationRow);
                        } else {
                            groupRecords = [seed];
                        }

                        // Evaluate multi-part group atomically so we never leave trailing failed parts
                        // or create pending parts blocked by an earlier failed/cancelled/expired part.
                        let groupSkipReason: FailedNotificationSkipReason | null = null;
                        if (groupRecords.some((record) => !record.subscriptionActive)) {
                            groupSkipReason = 'inactive_subscription';
                        } else if (groupRecords.some((record) => record.isExpired)) {
                            groupSkipReason = 'expired';
                        } else if (
                            groupRecords.some(
                                (record) => record.skipReason === 'blocked_by_cancelled_part',
                            )
                        ) {
                            groupSkipReason = 'blocked_by_cancelled_part';
                        }

                        for (const record of groupRecords) {
                            if (!seedIds.has(record.id)) {
                                expandedSiblingCount += 1;
                            }

                            const effectiveRecord: FailedNotificationRecord =
                                groupSkipReason === record.skipReason
                                    ? record
                                    : {
                                          ...record,
                                          canRequeue: groupSkipReason === null,
                                          skipReason: groupSkipReason,
                                      };
                            evaluatedItems.push(effectiveRecord);

                            if (groupSkipReason === null) {
                                eligibleIds.push(record.id);
                            } else {
                                skippedIds.push(record.id);
                                if (groupSkipReason === 'inactive_subscription') {
                                    skippedInactiveSubscription += 1;
                                } else if (groupSkipReason === 'expired') {
                                    skippedExpired += 1;
                                } else {
                                    skippedBlockedByCancelledPart += 1;
                                }
                            }
                        }
                    }

                    const requeuedIds: number[] = [];
                    if (!dryRun && eligibleIds.length > 0) {
                        const updateStmt = conn.prepare<[number]>(
                            `UPDATE notifications
                             SET status = 'pending',
                                 attempts = 0,
                                 next_attempt_at = NULL,
                                 claimed_at = NULL,
                                 last_error = NULL,
                                 sent_at = NULL
                             WHERE id = ?
                               AND status = 'failed';`,
                        );
                        for (const notificationId of eligibleIds) {
                            const result = updateStmt.run(notificationId);
                            if (result.changes === 1) {
                                requeuedIds.push(notificationId);
                            }
                        }
                    }

                    return {
                        dryRun,
                        matchedCount: evaluatedItems.length,
                        eligibleCount: eligibleIds.length,
                        requeuedCount: requeuedIds.length,
                        eligibleIds,
                        requeuedIds,
                        skippedInactiveSubscription,
                        skippedExpired,
                        skippedBlockedByCancelledPart,
                        skippedIds,
                        expandedSiblingCount,
                        items: evaluatedItems,
                    };
                };

                if (conn.inTransaction) {
                    return runAtomic();
                }
                return dryRun
                    ? conn.transaction(runAtomic).deferred()
                    : conn.transaction(runAtomic).immediate();
            },
        );
    }

    getDestinationDeliveryHealth(
        chatId: number,
        messageThreadId: number,
        nowEpochSeconds?: number,
        delayedPendingThresholdSeconds: number = DEFAULT_DELAYED_PENDING_THRESHOLD_SECONDS,
    ): DestinationDeliveryHealth {
        const effectiveNow = Math.trunc(nowEpochSeconds ?? Math.floor(Date.now() / 1000));
        const threshold = Math.max(0, Math.trunc(delayedPendingThresholdSeconds));
        const staleCreatedBeforeOrAt = effectiveNow - threshold;

        return runRepoQuery(
            REPO_NAME,
            'load Telegram destination delivery health',
            {
                chatId,
                messageThreadId,
                nowEpochSeconds: effectiveNow,
                delayedPendingThresholdSeconds: threshold,
            },
            () => {
                const row = getConnection(this.source)
                    .prepare<
                        [number, number, number, number, number],
                        DestinationDeliveryHealthRow
                    >(
                        `SELECT
                             COALESCE(SUM(CASE
                                 WHEN n.status = 'failed' THEN 1
                                 ELSE 0
                             END), 0) AS failed_count,
                             COALESCE(SUM(CASE
                                 WHEN n.status = 'pending'
                                  AND (n.expires_at IS NULL OR n.expires_at > ?)
                                  AND (
                                      n.attempts > 0
                                      OR (n.next_attempt_at IS NOT NULL AND n.next_attempt_at > ?)
                                      OR (n.created_at IS NOT NULL AND n.created_at <= ?)
                                  ) THEN 1
                                 ELSE 0
                             END), 0) AS delayed_pending_count
                         FROM notifications n
                         LEFT JOIN domain_event_destinations d ON d.id = n.domain_event_destination_id
                         WHERE n.chat_id = ?
                           AND n.message_thread_id = ?
                           AND n.status IN ('failed', 'pending')
                           AND (${SUBSCRIPTION_ACTIVE_EXPR}) = 1;`,
                    )
                    .get(
                        effectiveNow,
                        effectiveNow,
                        staleCreatedBeforeOrAt,
                        chatId,
                        messageThreadId,
                    );

                return {
                    failedCount: row?.failed_count ?? 0,
                    delayedPendingCount: row?.delayed_pending_count ?? 0,
                };
            },
        );
    }
}
