import { APPLICATION_EVENT_TYPES } from '../../../events/applicationEvents.js';
import type { SqliteConnection } from '../../database.js';
import { type DatabaseSource, getConnection, runRepoQuery } from '../repoHelpers.js';
import { type ExistsRow, NOTIFICATION_REPO_NAME, runImmediate } from './sharedSql.js';
import {
    SYNC_OUTAGE_RECOVERED_ERROR,
    type SupersededSyncOutageBatchResult,
    type SyncOutagePairCancellationResult,
    type SyncRecoveryDestinationParams,
} from './types.js';

interface PendingSyncRecoveryRow {
    readonly id: number;
    readonly event_id: string;
    readonly chat_id: number;
    readonly message_thread_id: number;
    readonly subscription_id: number | null;
}

export class NotificationSyncOutageReconciler {
    private readonly source: DatabaseSource;

    constructor(source: DatabaseSource) {
        this.source = source;
    }

    reconcileSyncRecoveryForDestination(
        params: SyncRecoveryDestinationParams,
    ): SyncOutagePairCancellationResult {
        return runRepoQuery(
            NOTIFICATION_REPO_NAME,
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
                return runImmediate(conn, () =>
                    this.reconcileSyncRecoveryInTransaction(conn, params),
                );
            },
        );
    }

    cancelSupersededSyncOutagePairs(): SupersededSyncOutageBatchResult {
        return runRepoQuery(
            NOTIFICATION_REPO_NAME,
            'cancel superseded sync outage pairs',
            {},
            () => {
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

                if (
                    loadPendingRecoveriesStmt.all(APPLICATION_EVENT_TYPES.syncRecovery).length === 0
                ) {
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

                return runImmediate(conn, runAtomic);
            },
        );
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
}
