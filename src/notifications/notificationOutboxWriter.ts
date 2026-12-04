import type { PendingDomainEventDestination } from '../database/repos/domainEventsRepo.js';
import type { NotificationRepo } from '../database/repos/notificationRepo.js';
import type { Logger } from '../logging/logger.js';
import { splitHtmlMessage } from './htmlMessageSplitter.js';
import type { NotificationEventType } from './notificationContracts.js';

export interface NotificationOutboxWriterDependencies {
    readonly notificationRepo: NotificationRepo;
    readonly maxMessageLength: number;
    readonly logger?: Logger;
}

export interface LegacyOutboxPartsOptions {
    readonly parts: readonly string[];
    readonly clanTag: string;
    readonly eventType: NotificationEventType;
    readonly eventId: string;
    readonly eventName: string;
    readonly chatId: number;
    readonly messageThreadId: number;
    readonly expiresAt: number | null;
    readonly cancelledError?: string;
}

export class NotificationOutboxWriter {
    private readonly notificationRepo: NotificationRepo;
    private readonly maxMessageLength: number;
    private readonly logger?: Logger;

    constructor(deps: NotificationOutboxWriterDependencies) {
        this.notificationRepo = deps.notificationRepo;
        this.maxMessageLength = deps.maxMessageLength;
        if (deps.logger !== undefined) {
            this.logger = deps.logger;
        }
    }

    splitMessage(message: string): string[] {
        return splitHtmlMessage(message, {
            maxVisibleLength: this.maxMessageLength,
        });
    }

    enqueueDomainEvent(
        message: string,
        destination: PendingDomainEventDestination,
        eventType: NotificationEventType,
        expiresAt: number | null = null,
    ): void {
        const parts = this.splitMessage(message);
        const partCount = parts.length;

        for (let index = 0; index < partCount; index += 1) {
            const partText = parts[index];
            if (partText === undefined) {
                continue;
            }
            const partIndex = index + 1;
            const inserted = this.notificationRepo.enqueueDomainEventIfAbsent(
                partText,
                destination.destinationId,
                eventType,
                destination.eventId,
                destination.chatId,
                destination.messageThreadId,
                partIndex,
                partCount,
                expiresAt,
            );

            if (!inserted) {
                this.logger?.debug(
                    {
                        eventType,
                        clanTag: destination.clanTag,
                        chatId: destination.chatId,
                        destinationId: destination.destinationId,
                        partIndex,
                        partCount,
                    },
                    '[NotificationService] Notification is already queued',
                );
            }
        }
    }

    enqueueCancelledDomainEvent(
        message: string,
        destination: PendingDomainEventDestination,
        eventType: NotificationEventType,
        lastError: string,
        expiresAt: number | null = null,
    ): void {
        const parts = this.splitMessage(message);
        const partCount = parts.length;

        for (let index = 0; index < partCount; index += 1) {
            const partText = parts[index];
            if (partText === undefined) {
                continue;
            }
            const partIndex = index + 1;
            const inserted = this.notificationRepo.enqueueDomainEventCancelledIfAbsent(
                partText,
                destination.destinationId,
                eventType,
                destination.eventId,
                destination.chatId,
                destination.messageThreadId,
                lastError,
                partIndex,
                partCount,
                expiresAt,
            );

            if (!inserted) {
                this.logger?.debug(
                    {
                        eventType,
                        clanTag: destination.clanTag,
                        chatId: destination.chatId,
                        destinationId: destination.destinationId,
                        partIndex,
                        partCount,
                    },
                    '[NotificationService] Cancelled notification is already recorded',
                );
            }
        }
    }

    enqueueLegacyParts(options: LegacyOutboxPartsOptions): void {
        const partCount = options.parts.length;

        for (let index = 0; index < partCount; index += 1) {
            const partText = options.parts[index];
            if (partText === undefined) {
                continue;
            }
            const partIndex = index + 1;
            const inserted =
                options.cancelledError !== undefined
                    ? this.notificationRepo.enqueueCancelledIfAbsent(
                          partText,
                          options.eventType,
                          options.eventId,
                          options.chatId,
                          options.messageThreadId,
                          options.cancelledError,
                          partIndex,
                          partCount,
                          options.expiresAt,
                      )
                    : this.notificationRepo.enqueueIfAbsent(
                          partText,
                          options.eventType,
                          options.eventId,
                          options.chatId,
                          options.messageThreadId,
                          partIndex,
                          partCount,
                          options.expiresAt,
                      );

            if (!inserted) {
                this.logger?.debug(
                    {
                        eventName: options.eventName,
                        clanTag: options.clanTag,
                        chatId: options.chatId,
                        partIndex,
                        partCount,
                    },
                    '[NotificationService] Notification is already queued',
                );
            }
        }
    }
}
