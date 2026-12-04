import type { PendingDomainEventDestination } from '../../database/repos/domainEventsRepo.js';
import type { RaidReminderEvent, WarReminderEvent } from '../../events/applicationEvents.js';
import { NOTIFICATION_CATEGORIES } from '../../models/subscription.js';
import { RaidReminderFormatter, WarReminderFormatter } from '../../reports/index.js';
import { getRaidReminderExpiresAt, getWarReminderExpiresAt } from '../../services/reminders.js';
import { NOTIFICATION_EVENT_TYPES } from '../notificationContracts.js';
import type { NotificationOutboxWriter } from '../notificationOutboxWriter.js';
import type { SubscriptionRenderSettingsResolver } from '../subscriptionRenderSettingsResolver.js';

export class ReminderEventMaterializer {
    private readonly outboxWriter: NotificationOutboxWriter;
    private readonly settingsResolver: SubscriptionRenderSettingsResolver;

    constructor(
        outboxWriter: NotificationOutboxWriter,
        settingsResolver: SubscriptionRenderSettingsResolver,
    ) {
        this.outboxWriter = outboxWriter;
        this.settingsResolver = settingsResolver;
    }

    materializeWarReminder(
        event: WarReminderEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category !== NOTIFICATION_CATEGORIES.reminders) {
            return;
        }

        const timezoneOffsetHours = this.settingsResolver.resolveTimezoneOffsetHours(
            destination.subscriptionId,
        );
        const message = WarReminderFormatter.format(event, timezoneOffsetHours);
        const expiresAt = getWarReminderExpiresAt(event.endTime, event.kind);
        this.outboxWriter.enqueueDomainEvent(
            message,
            destination,
            NOTIFICATION_EVENT_TYPES.warReminder,
            expiresAt,
        );
    }

    materializeRaidReminder(
        event: RaidReminderEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category !== NOTIFICATION_CATEGORIES.reminders) {
            return;
        }

        const timezoneOffsetHours = this.settingsResolver.resolveTimezoneOffsetHours(
            destination.subscriptionId,
        );
        const message = RaidReminderFormatter.format(event, timezoneOffsetHours);
        const expiresAt = getRaidReminderExpiresAt(event.endTime, event.kind);
        this.outboxWriter.enqueueDomainEvent(
            message,
            destination,
            NOTIFICATION_EVENT_TYPES.raidReminder,
            expiresAt,
        );
    }
}
