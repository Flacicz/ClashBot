import { DatabaseError } from '../common/errors.js';
import {
    SYNC_OUTAGE_RECOVERED_ERROR,
    type NotificationRepo,
} from '../database/repos/notificationRepo.js';
import type { SubscriptionRepo } from '../database/repos/subscriptionRepo.js';
import type { TransactionManager } from '../database/transactionManager.js';
import {
    APPLICATION_EVENT_TYPES,
    type ApplicationEvent,
    getApplicationEventKey,
} from '../events/applicationEvents.js';
import type { Logger } from '../logging/logger.js';
import { NOTIFICATION_CATEGORIES, type NotificationCategory } from '../models/subscription.js';
import {
    RaidReminderFormatter,
    SystemAlertReportFormatter,
    WarReminderFormatter,
} from '../reports/index.js';
import { getRaidReminderExpiresAt, getWarReminderExpiresAt } from '../services/reminders.js';
import {
    NOTIFICATION_EVENT_TYPES,
    requireNotificationServiceDep,
    type NotificationEventType,
    type WakeableNotificationWorker,
} from './notificationContracts.js';
import type { NotificationFormatterRegistry } from './notificationFormatterRegistry.js';
import type { NotificationOutboxWriter } from './notificationOutboxWriter.js';
import type { SubscriptionRenderSettingsResolver } from './subscriptionRenderSettingsResolver.js';

export interface LegacyNotificationHandlerDependencies {
    readonly notificationRepo: NotificationRepo;
    readonly formatters: NotificationFormatterRegistry;
    readonly outboxWriter: NotificationOutboxWriter;
    readonly settingsResolver: SubscriptionRenderSettingsResolver;
    readonly subscriptionRepo?: SubscriptionRepo;
    readonly transactionManager?: TransactionManager;
    readonly notificationWorker?: WakeableNotificationWorker;
    readonly logger?: Logger;
}

function assertNever(value: never): never {
    throw new Error(`Unhandled application event in NotificationService: ${JSON.stringify(value)}`);
}

export class LegacyNotificationHandler {
    private readonly notificationRepo: NotificationRepo;
    private readonly formatters: NotificationFormatterRegistry;
    private readonly outboxWriter: NotificationOutboxWriter;
    private readonly settingsResolver: SubscriptionRenderSettingsResolver;
    private readonly subscriptionRepo?: SubscriptionRepo;
    private readonly transactionManager?: TransactionManager;
    private readonly notificationWorker?: WakeableNotificationWorker;
    private readonly logger?: Logger;

    constructor(deps: LegacyNotificationHandlerDependencies) {
        this.notificationRepo = deps.notificationRepo;
        this.formatters = deps.formatters;
        this.outboxWriter = deps.outboxWriter;
        this.settingsResolver = deps.settingsResolver;
        if (deps.subscriptionRepo !== undefined) {
            this.subscriptionRepo = deps.subscriptionRepo;
        }
        if (deps.transactionManager !== undefined) {
            this.transactionManager = deps.transactionManager;
        }
        if (deps.notificationWorker !== undefined) {
            this.notificationWorker = deps.notificationWorker;
        }
        if (deps.logger !== undefined) {
            this.logger = deps.logger;
        }
    }

    handle(event: ApplicationEvent): void {
        const eventId = getApplicationEventKey(event);

        switch (event.type) {
            case APPLICATION_EVENT_TYPES.playerJoinedClan: {
                const message = this.formatters.playerJoinedFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.playerJoinedClan,
                    eventId,
                    'PlayerJoinedClanEvent',
                    message,
                    NOTIFICATION_CATEGORIES.roster,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.playerLeftClan: {
                const message = this.formatters.playerLeftFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.playerLeftClan,
                    eventId,
                    'PlayerLeftClanEvent',
                    message,
                    NOTIFICATION_CATEGORIES.roster,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.playerRoleChanged: {
                const message = this.formatters.playerRoleChangedFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.playerRoleChanged,
                    eventId,
                    'PlayerRoleChangedEvent',
                    message,
                    NOTIFICATION_CATEGORIES.roster,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.raidsEnded: {
                const message = this.formatters.raidsEndedFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.raidsEnded,
                    eventId,
                    'RaidsReport',
                    message,
                    NOTIFICATION_CATEGORIES.summaries,
                );

                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.raidsComparison,
                    eventId,
                    'RaidsComparisonReport',
                    (timezoneOffsetHours) =>
                        this.formatters.raidsComparisonFormatter.format(event, timezoneOffsetHours),
                    NOTIFICATION_CATEGORIES.summaries,
                );

                const violationsMessage = this.formatters.raidsViolationsFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.raidsViolations,
                    eventId,
                    'RaidsViolationsReport',
                    violationsMessage,
                    NOTIFICATION_CATEGORIES.discipline,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.warEnded: {
                const message = this.formatters.clanwarEndedFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.warEnded,
                    eventId,
                    'WarReport',
                    message,
                    NOTIFICATION_CATEGORIES.summaries,
                );

                const violationsMessage = this.formatters.clanwarViolationsFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.warViolations,
                    eventId,
                    'WarViolationsReport',
                    violationsMessage,
                    NOTIFICATION_CATEGORIES.discipline,
                );

                const comparisonMessage = this.formatters.clanwarComparisonFormatter.format(event);
                if (comparisonMessage.length > 0) {
                    this.enqueueToDestinations(
                        event.clanTag,
                        NOTIFICATION_EVENT_TYPES.warComparison,
                        eventId,
                        'WarComparisonReport',
                        comparisonMessage,
                        NOTIFICATION_CATEGORIES.summaries,
                    );
                }

                const rosterMessage = this.formatters.clanwarRosterFormatter.format(event);
                if (rosterMessage.length > 0) {
                    this.enqueueToDestinations(
                        event.clanTag,
                        NOTIFICATION_EVENT_TYPES.warRosterReliability,
                        eventId,
                        'WarRosterReport',
                        rosterMessage,
                        NOTIFICATION_CATEGORIES.discipline,
                    );
                }
                return;
            }
            case APPLICATION_EVENT_TYPES.cwlRoundEnded: {
                const message = this.formatters.clanwarsLeagueRoundEndedFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.cwlRoundEnded,
                    eventId,
                    'CwlRoundReport',
                    message,
                    NOTIFICATION_CATEGORIES.summaries,
                );

                const violationsMessage =
                    this.formatters.clanwarsLeagueRoundViolationsFormatter.format(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.cwlViolations,
                    eventId,
                    'CwlRoundViolationsReport',
                    violationsMessage,
                    NOTIFICATION_CATEGORIES.discipline,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.syncFailure: {
                const message = SystemAlertReportFormatter.formatFailureAlert(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.syncFailure,
                    eventId,
                    'SyncFailureEvent',
                    message,
                    NOTIFICATION_CATEGORIES.system,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.syncRecovery: {
                const message = SystemAlertReportFormatter.formatRecoveryAlert(event);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.syncRecovery,
                    eventId,
                    'SyncRecoveryEvent',
                    message,
                    NOTIFICATION_CATEGORIES.system,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.warReminder: {
                const expiresAt = getWarReminderExpiresAt(event.endTime, event.kind);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.warReminder,
                    eventId,
                    'WarReminderEvent',
                    (timezoneOffsetHours) =>
                        WarReminderFormatter.format(event, timezoneOffsetHours),
                    NOTIFICATION_CATEGORIES.reminders,
                    expiresAt,
                );
                return;
            }
            case APPLICATION_EVENT_TYPES.raidReminder: {
                const expiresAt = getRaidReminderExpiresAt(event.endTime, event.kind);
                this.enqueueToDestinations(
                    event.clanTag,
                    NOTIFICATION_EVENT_TYPES.raidReminder,
                    eventId,
                    'RaidReminderEvent',
                    (timezoneOffsetHours) =>
                        RaidReminderFormatter.format(event, timezoneOffsetHours),
                    NOTIFICATION_CATEGORIES.reminders,
                    expiresAt,
                );
                return;
            }
            default:
                assertNever(event);
        }
    }

    private enqueueToDestinations(
        clanTag: string,
        eventType: NotificationEventType,
        eventId: string,
        eventName: string,
        messageOrBuilder: string | ((timezoneOffsetHours: number) => string),
        category: NotificationCategory,
        expiresAt: number | null = null,
    ): void {
        const subscriptionRepo = requireNotificationServiceDep(
            this.subscriptionRepo,
            'subscriptionRepo',
        );
        const transactionManager = requireNotificationServiceDep(
            this.transactionManager,
            'transactionManager',
        );

        const destinations = subscriptionRepo.getSubscriptionDestinationsForClan(clanTag, category);
        const staticParts =
            typeof messageOrBuilder === 'string'
                ? this.outboxWriter.splitMessage(messageOrBuilder)
                : null;

        try {
            transactionManager.retryInTransaction(() => {
                for (const { subscriptionId, chatId, messageThreadId } of destinations) {
                    const suppressSyncRecovery =
                        eventType === NOTIFICATION_EVENT_TYPES.syncRecovery &&
                        this.notificationRepo.reconcileSyncRecoveryForDestination({
                            outageId: eventId,
                            chatId,
                            messageThreadId,
                            subscriptionId,
                        }).suppressedRecovery;

                    const parts =
                        staticParts ??
                        (() => {
                            const timezoneOffsetHours =
                                this.settingsResolver.resolveTimezoneOffsetHours(subscriptionId);
                            const built = (
                                messageOrBuilder as (timezoneOffsetHours: number) => string
                            )(timezoneOffsetHours);
                            return built.length > 0 ? this.outboxWriter.splitMessage(built) : [];
                        })();

                    this.outboxWriter.enqueueLegacyParts({
                        parts,
                        clanTag,
                        eventType,
                        eventId,
                        eventName,
                        chatId,
                        messageThreadId,
                        expiresAt,
                        ...(suppressSyncRecovery
                            ? { cancelledError: SYNC_OUTAGE_RECOVERED_ERROR }
                            : {}),
                    });
                }
            });

            this.notificationWorker?.notify();
        } catch (error: unknown) {
            if (error instanceof DatabaseError) {
                this.logger?.error(
                    {
                        err: error,
                        eventName,
                        clanTag,
                    },
                    '[NotificationService] Failed to enqueue notification',
                );
                return;
            }
            throw error;
        }
    }
}
