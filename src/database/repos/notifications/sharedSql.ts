import { APPLICATION_EVENT_TYPES } from '../../../events/applicationEvents.js';
import type { SqliteConnection } from '../../database.js';

export const NOTIFICATION_REPO_NAME = 'NotificationRepo';

export interface ExistsRow {
    readonly found: number;
}

export const SUBSCRIPTION_ACTIVE_EXPR = `CASE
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

export const HAS_CANCELLED_PREVIOUS_PART_EXPR = `EXISTS (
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

/**
 * Pair-consistency guard for SyncFailureEvent / SyncRecoveryEvent notifications.
 * Kept alongside sync-outage reconciliation semantics (NotificationSyncOutageReconciler)
 * so pending selection and pair cancellation stay aligned.
 */
export const SYNC_RECOVERY_PENDING_GUARD_EXPR = `(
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
)`;

export type SyncRecoveryPendingGuardParams = readonly [string, string, string, string, string];

export const SYNC_RECOVERY_PENDING_GUARD_PARAMS: SyncRecoveryPendingGuardParams = [
    APPLICATION_EVENT_TYPES.syncRecovery,
    APPLICATION_EVENT_TYPES.syncFailure,
    APPLICATION_EVENT_TYPES.syncFailure,
    APPLICATION_EVENT_TYPES.syncFailure,
    APPLICATION_EVENT_TYPES.syncFailure,
];

export function runImmediate<T>(conn: SqliteConnection, operation: () => T): T {
    return conn.inTransaction ? operation() : conn.transaction(operation).immediate();
}

export function runDeferred<T>(conn: SqliteConnection, operation: () => T): T {
    return conn.inTransaction ? operation() : conn.transaction(operation).deferred();
}
