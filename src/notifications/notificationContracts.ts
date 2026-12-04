import type { ClansRepo } from '../database/repos/clansRepo.js';
import type { ClanwarRepo } from '../database/repos/clanwarRepo.js';
import type { ClanwarsLeagueRepo } from '../database/repos/clanwarsLeagueRepo.js';
import type { PendingDomainEventDestination } from '../database/repos/domainEventsRepo.js';
import type { NotificationRepo } from '../database/repos/notificationRepo.js';
import type { RaidRepo } from '../database/repos/raidRepo.js';
import type { SubscriptionRepo } from '../database/repos/subscriptionRepo.js';
import type { SyncOutageRepo } from '../database/repos/syncOutageRepo.js';
import type { TransactionManager } from '../database/transactionManager.js';
import {
    APPLICATION_EVENT_TYPES,
    type ApplicationEvent,
    type ClanwarsLeagueRoundEndedEvent,
    type PlayerJoinedClanEvent,
    type PlayerLeftClanEvent,
    type PlayerRoleChangedEvent,
    type RaidsEndedEvent,
    type WarEndedEvent,
} from '../events/applicationEvents.js';
import type { Logger } from '../logging/logger.js';
import {
    ClanwarComparisonFormatter,
    ClanwarRosterFormatter,
    ClanwarsLeagueRoundViolationsFormatter,
    ClanwarViolationsFormatter,
    RaidsComparisonFormatter,
    RaidsViolationsFormatter,
    type ClanwarComparisonFormatOptions,
    type ClanwarRosterFormatOptions,
    type ClanwarViolationsFormatOptions,
    type CwlRoundViolationsFormatOptions,
} from '../reports/index.js';

export const DEFAULT_NOTIFICATION_PART_INDEX = 1;
export const DEFAULT_NOTIFICATION_PART_COUNT = 1;

export const NOTIFICATION_EVENT_TYPES = {
    playerJoinedClan: APPLICATION_EVENT_TYPES.playerJoinedClan,
    playerLeftClan: APPLICATION_EVENT_TYPES.playerLeftClan,
    playerRoleChanged: APPLICATION_EVENT_TYPES.playerRoleChanged,
    warEnded: APPLICATION_EVENT_TYPES.warEnded,
    warComparison: ClanwarComparisonFormatter.EventType,
    warViolations: ClanwarViolationsFormatter.eventType,
    warRosterReliability: ClanwarRosterFormatter.EventType,
    raidsEnded: APPLICATION_EVENT_TYPES.raidsEnded,
    raidsComparison: RaidsComparisonFormatter.EventType,
    raidsViolations: RaidsViolationsFormatter.EventType,
    cwlRoundEnded: APPLICATION_EVENT_TYPES.cwlRoundEnded,
    cwlViolations: ClanwarsLeagueRoundViolationsFormatter.eventType,
    syncFailure: APPLICATION_EVENT_TYPES.syncFailure,
    syncRecovery: APPLICATION_EVENT_TYPES.syncRecovery,
    warReminder: APPLICATION_EVENT_TYPES.warReminder,
    raidReminder: APPLICATION_EVENT_TYPES.raidReminder,
} as const;

export type NotificationEventType =
    (typeof NOTIFICATION_EVENT_TYPES)[keyof typeof NOTIFICATION_EVENT_TYPES];

export interface EventFormatter<TEvent, TOptions = undefined> {
    format(event: TEvent, options?: TOptions): string;
}

export interface TimezoneAwareEventFormatter<TEvent> {
    format(event: TEvent, timezoneOffsetHours?: number): string;
}

export interface DomainEventMaterializer {
    materialize(event: ApplicationEvent, destination: PendingDomainEventDestination): void;
}

export interface WakeableNotificationWorker {
    notify(): void;
}

export interface NotificationServiceDependencies {
    readonly notificationRepo: NotificationRepo;
    readonly clansRepo?: ClansRepo;
    readonly clanwarRepo?: ClanwarRepo;
    readonly clanwarsLeagueRepo?: ClanwarsLeagueRepo;
    readonly raidRepo?: RaidRepo;
    readonly subscriptionRepo?: SubscriptionRepo;
    readonly syncOutageRepo?: SyncOutageRepo;
    readonly transactionManager?: TransactionManager;
    readonly notificationWorker?: WakeableNotificationWorker;
    readonly playerJoinedFormatter?: EventFormatter<PlayerJoinedClanEvent>;
    readonly playerLeftFormatter?: EventFormatter<PlayerLeftClanEvent>;
    readonly playerRoleChangedFormatter?: EventFormatter<PlayerRoleChangedEvent>;
    readonly raidsEndedFormatter?: EventFormatter<RaidsEndedEvent>;
    readonly raidsComparisonFormatter?: TimezoneAwareEventFormatter<RaidsEndedEvent>;
    readonly raidsViolationsFormatter?: EventFormatter<RaidsEndedEvent>;
    readonly clanwarEndedFormatter?: EventFormatter<WarEndedEvent>;
    readonly clanwarViolationsFormatter?: EventFormatter<
        WarEndedEvent,
        ClanwarViolationsFormatOptions
    >;
    readonly clanwarComparisonFormatter?: EventFormatter<
        WarEndedEvent,
        ClanwarComparisonFormatOptions
    >;
    readonly clanwarRosterFormatter?: EventFormatter<WarEndedEvent, ClanwarRosterFormatOptions>;
    readonly clanwarsLeagueRoundEndedFormatter?: EventFormatter<ClanwarsLeagueRoundEndedEvent>;
    readonly clanwarsLeagueRoundViolationsFormatter?: EventFormatter<
        ClanwarsLeagueRoundEndedEvent,
        CwlRoundViolationsFormatOptions
    >;
    readonly maxMessageLength?: number;
    readonly logger?: Logger;
}

export function requireNotificationServiceDep<T>(value: T | undefined, name: string): T {
    if (value === undefined) {
        throw new Error(`NotificationService missing required dependency: ${name}`);
    }
    return value;
}
