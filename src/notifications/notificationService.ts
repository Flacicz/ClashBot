import type { PendingDomainEventDestination } from '../database/repos/domainEventsRepo.js';
import { APPLICATION_EVENT_TYPES, type ApplicationEvent } from '../events/applicationEvents.js';
import { DEFAULT_TELEGRAM_MAX_VISIBLE_LENGTH } from './htmlMessageSplitter.js';
import { LegacyNotificationHandler } from './legacyNotificationHandler.js';
import { BattleReportEventMaterializer } from './materializers/battleReportEventMaterializer.js';
import { ReminderEventMaterializer } from './materializers/reminderEventMaterializer.js';
import { RosterEventMaterializer } from './materializers/rosterEventMaterializer.js';
import { SystemAlertEventMaterializer } from './materializers/systemAlertEventMaterializer.js';
import type {
    DomainEventMaterializer,
    NotificationServiceDependencies,
} from './notificationContracts.js';
import { createNotificationFormatters } from './notificationFormatterRegistry.js';
import { NotificationOutboxWriter } from './notificationOutboxWriter.js';
import { SubscriptionRenderSettingsResolver } from './subscriptionRenderSettingsResolver.js';

export {
    DEFAULT_NOTIFICATION_PART_COUNT,
    DEFAULT_NOTIFICATION_PART_INDEX,
    NOTIFICATION_EVENT_TYPES,
    type DomainEventMaterializer,
    type EventFormatter,
    type NotificationEventType,
    type NotificationServiceDependencies,
    type TimezoneAwareEventFormatter,
    type WakeableNotificationWorker,
} from './notificationContracts.js';

function assertNever(value: never): never {
    throw new Error(`Unhandled application event in NotificationService: ${JSON.stringify(value)}`);
}

export class NotificationService implements DomainEventMaterializer {
    private readonly rosterMaterializer: RosterEventMaterializer;
    private readonly battleReportMaterializer: BattleReportEventMaterializer;
    private readonly reminderMaterializer: ReminderEventMaterializer;
    private readonly systemAlertMaterializer: SystemAlertEventMaterializer;
    private readonly legacyHandler: LegacyNotificationHandler;

    constructor(deps: NotificationServiceDependencies) {
        const maxMessageLength = deps.maxMessageLength ?? DEFAULT_TELEGRAM_MAX_VISIBLE_LENGTH;
        if (!Number.isInteger(maxMessageLength) || maxMessageLength <= 0) {
            throw new RangeError(
                `NotificationService maxMessageLength must be a positive integer, got ${String(maxMessageLength)}`,
            );
        }

        const formatters = createNotificationFormatters(deps);
        const settingsResolver = new SubscriptionRenderSettingsResolver(deps.subscriptionRepo);
        const outboxWriter = new NotificationOutboxWriter({
            notificationRepo: deps.notificationRepo,
            maxMessageLength,
            ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
        });

        this.rosterMaterializer = new RosterEventMaterializer(formatters, outboxWriter);
        this.battleReportMaterializer = new BattleReportEventMaterializer(
            formatters,
            outboxWriter,
            settingsResolver,
        );
        this.reminderMaterializer = new ReminderEventMaterializer(outboxWriter, settingsResolver);
        this.systemAlertMaterializer = new SystemAlertEventMaterializer({
            notificationRepo: deps.notificationRepo,
            outboxWriter,
            ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
        });
        this.legacyHandler = new LegacyNotificationHandler({
            notificationRepo: deps.notificationRepo,
            formatters,
            outboxWriter,
            settingsResolver,
            ...(deps.subscriptionRepo !== undefined
                ? { subscriptionRepo: deps.subscriptionRepo }
                : {}),
            ...(deps.transactionManager !== undefined
                ? { transactionManager: deps.transactionManager }
                : {}),
            ...(deps.notificationWorker !== undefined
                ? { notificationWorker: deps.notificationWorker }
                : {}),
            ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
        });
    }

    materialize(event: ApplicationEvent, destination: PendingDomainEventDestination): void {
        switch (event.type) {
            case APPLICATION_EVENT_TYPES.playerJoinedClan:
                this.rosterMaterializer.materializePlayerJoined(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.playerLeftClan:
                this.rosterMaterializer.materializePlayerLeft(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.playerRoleChanged:
                this.rosterMaterializer.materializePlayerRoleChanged(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.warEnded:
                this.battleReportMaterializer.materializeWarEnded(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.raidsEnded:
                this.battleReportMaterializer.materializeRaidsEnded(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.cwlRoundEnded:
                this.battleReportMaterializer.materializeCwlRoundEnded(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.syncFailure:
                this.systemAlertMaterializer.materializeSyncFailure(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.syncRecovery:
                this.systemAlertMaterializer.materializeSyncRecovery(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.warReminder:
                this.reminderMaterializer.materializeWarReminder(event, destination);
                return;
            case APPLICATION_EVENT_TYPES.raidReminder:
                this.reminderMaterializer.materializeRaidReminder(event, destination);
                return;
            default:
                assertNever(event);
        }
    }

    handle(event: ApplicationEvent): void {
        this.legacyHandler.handle(event);
    }
}
