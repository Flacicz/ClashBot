import type { PendingDomainEventDestination } from '../../database/repos/domainEventsRepo.js';
import type {
    ClanwarsLeagueRoundEndedEvent,
    RaidsEndedEvent,
    WarEndedEvent,
} from '../../events/applicationEvents.js';
import { NOTIFICATION_CATEGORIES } from '../../models/subscription.js';
import { NOTIFICATION_EVENT_TYPES } from '../notificationContracts.js';
import type { NotificationFormatterRegistry } from '../notificationFormatterRegistry.js';
import type { NotificationOutboxWriter } from '../notificationOutboxWriter.js';
import type { SubscriptionRenderSettingsResolver } from '../subscriptionRenderSettingsResolver.js';

export type BattleReportEventFormatters = Pick<
    NotificationFormatterRegistry,
    | 'clanwarEndedFormatter'
    | 'clanwarComparisonFormatter'
    | 'clanwarViolationsFormatter'
    | 'clanwarRosterFormatter'
    | 'raidsEndedFormatter'
    | 'raidsComparisonFormatter'
    | 'raidsViolationsFormatter'
    | 'clanwarsLeagueRoundEndedFormatter'
    | 'clanwarsLeagueRoundViolationsFormatter'
>;

export class BattleReportEventMaterializer {
    private readonly formatters: BattleReportEventFormatters;
    private readonly outboxWriter: NotificationOutboxWriter;
    private readonly settingsResolver: SubscriptionRenderSettingsResolver;

    constructor(
        formatters: BattleReportEventFormatters,
        outboxWriter: NotificationOutboxWriter,
        settingsResolver: SubscriptionRenderSettingsResolver,
    ) {
        this.formatters = formatters;
        this.outboxWriter = outboxWriter;
        this.settingsResolver = settingsResolver;
    }

    materializeWarEnded(event: WarEndedEvent, destination: PendingDomainEventDestination): void {
        if (destination.category === NOTIFICATION_CATEGORIES.summaries) {
            const message = this.formatters.clanwarEndedFormatter.format(event);
            this.outboxWriter.enqueueDomainEvent(
                message,
                destination,
                NOTIFICATION_EVENT_TYPES.warEnded,
            );

            const mirrorRuleEnabled = this.settingsResolver.resolveMirrorRuleEnabled(
                destination.subscriptionId,
            );
            const comparisonMessage = this.formatters.clanwarComparisonFormatter.format(event, {
                mirrorRuleEnabled,
            });
            if (comparisonMessage.length > 0) {
                this.outboxWriter.enqueueDomainEvent(
                    comparisonMessage,
                    destination,
                    NOTIFICATION_EVENT_TYPES.warComparison,
                );
            }
            return;
        }

        if (destination.category !== NOTIFICATION_CATEGORIES.discipline) {
            return;
        }

        const mirrorRuleEnabled = this.settingsResolver.resolveMirrorRuleEnabled(
            destination.subscriptionId,
        );
        const violationsMessage = this.formatters.clanwarViolationsFormatter.format(event, {
            mirrorRuleEnabled,
        });
        this.outboxWriter.enqueueDomainEvent(
            violationsMessage,
            destination,
            NOTIFICATION_EVENT_TYPES.warViolations,
        );

        const rosterMessage = this.formatters.clanwarRosterFormatter.format(event, {
            mirrorRuleEnabled,
        });
        if (rosterMessage.length > 0) {
            this.outboxWriter.enqueueDomainEvent(
                rosterMessage,
                destination,
                NOTIFICATION_EVENT_TYPES.warRosterReliability,
            );
        }
    }

    materializeRaidsEnded(
        event: RaidsEndedEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category === NOTIFICATION_CATEGORIES.summaries) {
            const message = this.formatters.raidsEndedFormatter.format(event);
            this.outboxWriter.enqueueDomainEvent(
                message,
                destination,
                NOTIFICATION_EVENT_TYPES.raidsEnded,
            );

            const timezoneOffsetHours = this.settingsResolver.resolveTimezoneOffsetHours(
                destination.subscriptionId,
            );
            const comparisonMessage = this.formatters.raidsComparisonFormatter.format(
                event,
                timezoneOffsetHours,
            );
            if (comparisonMessage.length > 0) {
                this.outboxWriter.enqueueDomainEvent(
                    comparisonMessage,
                    destination,
                    NOTIFICATION_EVENT_TYPES.raidsComparison,
                );
            }
            return;
        }

        if (destination.category !== NOTIFICATION_CATEGORIES.discipline) {
            return;
        }

        const violationsMessage = this.formatters.raidsViolationsFormatter.format(event);
        this.outboxWriter.enqueueDomainEvent(
            violationsMessage,
            destination,
            NOTIFICATION_EVENT_TYPES.raidsViolations,
        );
    }

    materializeCwlRoundEnded(
        event: ClanwarsLeagueRoundEndedEvent,
        destination: PendingDomainEventDestination,
    ): void {
        if (destination.category === NOTIFICATION_CATEGORIES.summaries) {
            const message = this.formatters.clanwarsLeagueRoundEndedFormatter.format(event);
            this.outboxWriter.enqueueDomainEvent(
                message,
                destination,
                NOTIFICATION_EVENT_TYPES.cwlRoundEnded,
            );
            return;
        }

        if (destination.category !== NOTIFICATION_CATEGORIES.discipline) {
            return;
        }

        const mirrorRuleEnabled = this.settingsResolver.resolveMirrorRuleEnabled(
            destination.subscriptionId,
        );
        const violationsMessage = this.formatters.clanwarsLeagueRoundViolationsFormatter.format(
            event,
            {
                mirrorRuleEnabled,
            },
        );
        this.outboxWriter.enqueueDomainEvent(
            violationsMessage,
            destination,
            NOTIFICATION_EVENT_TYPES.cwlViolations,
        );
    }
}
