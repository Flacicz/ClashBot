import { type DatabaseSource, getConnection, runRepoQuery } from '../repoHelpers.js';
import {
    HAS_CANCELLED_PREVIOUS_PART_EXPR,
    NOTIFICATION_REPO_NAME,
    SUBSCRIPTION_ACTIVE_EXPR,
    runDeferred,
    runImmediate,
} from './sharedSql.js';
import {
    DEFAULT_FAILED_NOTIFICATIONS_LIMIT,
    type FailedNotificationRecord,
    type FailedNotificationSkipReason,
    type FailedNotificationsFilter,
    type FailedNotificationsReport,
    type RequeueFailedOptions,
    type RequeueFailedResult,
} from './types.js';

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

export class NotificationFailedQueueStore {
    private readonly source: DatabaseSource;

    constructor(source: DatabaseSource) {
        this.source = source;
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
            NOTIFICATION_REPO_NAME,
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

                return runDeferred(conn, runSnapshot);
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
            NOTIFICATION_REPO_NAME,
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

                return dryRun ? runDeferred(conn, runAtomic) : runImmediate(conn, runAtomic);
            },
        );
    }
}
