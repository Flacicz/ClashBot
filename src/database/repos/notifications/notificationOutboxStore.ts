import { type DatabaseSource, getConnection, runRepoQuery } from '../repoHelpers.js';
import { NOTIFICATION_REPO_NAME } from './sharedSql.js';

interface IdRow {
    readonly id: number;
}

export class NotificationOutboxStore {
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
            NOTIFICATION_REPO_NAME,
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
            NOTIFICATION_REPO_NAME,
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
            NOTIFICATION_REPO_NAME,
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
            NOTIFICATION_REPO_NAME,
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
}
