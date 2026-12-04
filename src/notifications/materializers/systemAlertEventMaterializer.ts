import type { PendingDomainEventDestination } from '../../database/repos/domainEventsRepo.js';
import {
    SYNC_OUTAGE_RECOVERED_ERROR,
    type NotificationRepo,
} from '../../database/repos/notificationRepo.js';
import type { SyncFailureEvent, SyncRecoveryEvent } from '../../events/applicationEvents.js';
import type { Logger } from '../../logging/logger.js';
import { NOTIFICATION_CATEGORIES } from '../../models/subscription.js';
import { SystemAlertReportFormatter } from '../../reports/index.js';
import { NOTIFICATION_EVENT_TYPES } from '../notificationContracts.js';
import type { NotificationOutboxWriter } from '../notificationOutboxWriter.js';

export interface SystemAlertEventMaterializerDependencies {
    readonly notificationRepo: NotificationRepo;
    readonly outboxWriter: NotificationOutboxWriter;
    readonly logger?: Logger;
}

export class SystemAlertEventMaterializer {
    private readonly notificationRepo: NotificationRepo;
    private readonly outboxWriter: NotificationOutboxWriter;
    private readonly logger?: Logger;

    constructor(deps: SystemAlertEventMaterializerDependencies) {
        this.notificationRepo = deps.notificationRepo;
        this.outboxWriter = deps.outboxWriter;
        if (deps.logger !== undefined) {
            this.logger = deps.logger;
        }
    }

    materializeSyncFailure(
        event: SyncFailureEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category !== NOTIFICATION_CATEGORIES.system) {
            return;
        }

        const message = SystemAlertReportFormatter.formatFailureAlert(event);
        this.outboxWriter.enqueueDomainEvent(
            message,
            destination,
            NOTIFICATION_EVENT_TYPES.syncFailure,
        );
    }

    materializeSyncRecovery(
        event: SyncRecoveryEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category !== NOTIFICATION_CATEGORIES.system) {
            return;
        }

        const reconciliation = this.notificationRepo.reconcileSyncRecoveryForDestination({
            outageId: destination.eventId,
            chatId: destination.chatId,
            messageThreadId: destination.messageThreadId,
            subscriptionId: destination.subscriptionId,
        });

        const message = SystemAlertReportFormatter.formatRecoveryAlert(event);

        if (reconciliation.suppressedRecovery) {
            this.outboxWriter.enqueueCancelledDomainEvent(
                message,
                destination,
                NOTIFICATION_EVENT_TYPES.syncRecovery,
                SYNC_OUTAGE_RECOVERED_ERROR,
            );
            this.logger?.info(
                {
                    clanTag: destination.clanTag,
                    outageId: event.outageId,
                    chatId: destination.chatId,
                    messageThreadId: destination.messageThreadId,
                    destinationId: destination.destinationId,
                    cancelledFailureNotifications: reconciliation.cancelledFailureNotifications,
                    cancelledFailureDestinations: reconciliation.cancelledFailureDestinations,
                },
                '[NotificationService] Cancelled SyncFailureEvent/SyncRecoveryEvent pair because failure was not delivered',
            );
            return;
        }

        this.outboxWriter.enqueueDomainEvent(
            message,
            destination,
            NOTIFICATION_EVENT_TYPES.syncRecovery,
        );
    }
}
