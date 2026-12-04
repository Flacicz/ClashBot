import { type DatabaseSource, getConnection, runRepoQuery } from '../repoHelpers.js';
import { NOTIFICATION_REPO_NAME, SUBSCRIPTION_ACTIVE_EXPR } from './sharedSql.js';
import {
    DEFAULT_DELAYED_PENDING_THRESHOLD_SECONDS,
    type DestinationDeliveryHealth,
} from './types.js';

interface DestinationDeliveryHealthRow {
    readonly failed_count: number;
    readonly delayed_pending_count: number;
}

export class NotificationHealthReader {
    private readonly source: DatabaseSource;

    constructor(source: DatabaseSource) {
        this.source = source;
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
            NOTIFICATION_REPO_NAME,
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
