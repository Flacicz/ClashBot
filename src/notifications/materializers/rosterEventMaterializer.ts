import type { PendingDomainEventDestination } from '../../database/repos/domainEventsRepo.js';
import type {
    PlayerJoinedClanEvent,
    PlayerLeftClanEvent,
    PlayerRoleChangedEvent,
} from '../../events/applicationEvents.js';
import { NOTIFICATION_CATEGORIES } from '../../models/subscription.js';
import { NOTIFICATION_EVENT_TYPES } from '../notificationContracts.js';
import type { NotificationFormatterRegistry } from '../notificationFormatterRegistry.js';
import type { NotificationOutboxWriter } from '../notificationOutboxWriter.js';

export type RosterEventFormatters = Pick<
    NotificationFormatterRegistry,
    'playerJoinedFormatter' | 'playerLeftFormatter' | 'playerRoleChangedFormatter'
>;

export class RosterEventMaterializer {
    private readonly formatters: RosterEventFormatters;
    private readonly outboxWriter: NotificationOutboxWriter;

    constructor(formatters: RosterEventFormatters, outboxWriter: NotificationOutboxWriter) {
        this.formatters = formatters;
        this.outboxWriter = outboxWriter;
    }

    materializePlayerJoined(
        event: PlayerJoinedClanEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category !== NOTIFICATION_CATEGORIES.roster) {
            return;
        }

        const message = this.formatters.playerJoinedFormatter.format(event);
        this.outboxWriter.enqueueDomainEvent(
            message,
            destination,
            NOTIFICATION_EVENT_TYPES.playerJoinedClan,
        );
    }

    materializePlayerLeft(
        event: PlayerLeftClanEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category !== NOTIFICATION_CATEGORIES.roster) {
            return;
        }

        const message = this.formatters.playerLeftFormatter.format(event);
        this.outboxWriter.enqueueDomainEvent(
            message,
            destination,
            NOTIFICATION_EVENT_TYPES.playerLeftClan,
        );
    }

    materializePlayerRoleChanged(
        event: PlayerRoleChangedEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category !== NOTIFICATION_CATEGORIES.roster) {
            return;
        }

        const message = this.formatters.playerRoleChangedFormatter.format(event);
        this.outboxWriter.enqueueDomainEvent(
            message,
            destination,
            NOTIFICATION_EVENT_TYPES.playerRoleChanged,
        );
    }
}
