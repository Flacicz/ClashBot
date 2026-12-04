import type {
    ClanwarsLeagueRoundEndedEvent,
    PlayerJoinedClanEvent,
    PlayerLeftClanEvent,
    PlayerRoleChangedEvent,
    RaidsEndedEvent,
    WarEndedEvent,
} from '../events/applicationEvents.js';
import {
    ClanwarComparisonFormatter,
    ClanwarEndedFormatter,
    ClanwarRosterFormatter,
    ClanwarsLeagueRoundEndedFormatter,
    ClanwarsLeagueRoundViolationsFormatter,
    ClanwarViolationsFormatter,
    PlayerJoinedFormatter,
    PlayerLeftFormatter,
    PlayerRoleChangedFormatter,
    RaidsComparisonFormatter,
    RaidsEndedFormatter,
    RaidsViolationsFormatter,
    type ClanwarComparisonFormatOptions,
    type ClanwarRosterFormatOptions,
    type ClanwarViolationsFormatOptions,
    type CwlRoundViolationsFormatOptions,
} from '../reports/index.js';
import {
    requireNotificationServiceDep,
    type EventFormatter,
    type NotificationServiceDependencies,
    type TimezoneAwareEventFormatter,
} from './notificationContracts.js';

export interface NotificationFormatterRegistry {
    readonly playerJoinedFormatter: EventFormatter<PlayerJoinedClanEvent>;
    readonly playerLeftFormatter: EventFormatter<PlayerLeftClanEvent>;
    readonly playerRoleChangedFormatter: EventFormatter<PlayerRoleChangedEvent>;
    readonly raidsEndedFormatter: EventFormatter<RaidsEndedEvent>;
    readonly raidsComparisonFormatter: TimezoneAwareEventFormatter<RaidsEndedEvent>;
    readonly raidsViolationsFormatter: EventFormatter<RaidsEndedEvent>;
    readonly clanwarEndedFormatter: EventFormatter<WarEndedEvent>;
    readonly clanwarViolationsFormatter: EventFormatter<
        WarEndedEvent,
        ClanwarViolationsFormatOptions
    >;
    readonly clanwarComparisonFormatter: EventFormatter<
        WarEndedEvent,
        ClanwarComparisonFormatOptions
    >;
    readonly clanwarRosterFormatter: EventFormatter<WarEndedEvent, ClanwarRosterFormatOptions>;
    readonly clanwarsLeagueRoundEndedFormatter: EventFormatter<ClanwarsLeagueRoundEndedEvent>;
    readonly clanwarsLeagueRoundViolationsFormatter: EventFormatter<
        ClanwarsLeagueRoundEndedEvent,
        CwlRoundViolationsFormatOptions
    >;
}

export function createNotificationFormatters(
    deps: NotificationServiceDependencies,
): NotificationFormatterRegistry {
    return {
        playerJoinedFormatter:
            deps.playerJoinedFormatter ??
            new PlayerJoinedFormatter(requireNotificationServiceDep(deps.clansRepo, 'clansRepo')),
        playerLeftFormatter:
            deps.playerLeftFormatter ??
            new PlayerLeftFormatter(requireNotificationServiceDep(deps.clansRepo, 'clansRepo')),
        playerRoleChangedFormatter:
            deps.playerRoleChangedFormatter ??
            new PlayerRoleChangedFormatter(
                requireNotificationServiceDep(deps.clansRepo, 'clansRepo'),
            ),
        raidsEndedFormatter:
            deps.raidsEndedFormatter ??
            new RaidsEndedFormatter(
                requireNotificationServiceDep(deps.clansRepo, 'clansRepo'),
                requireNotificationServiceDep(deps.raidRepo, 'raidRepo'),
            ),
        raidsComparisonFormatter:
            deps.raidsComparisonFormatter ??
            new RaidsComparisonFormatter(
                requireNotificationServiceDep(deps.clansRepo, 'clansRepo'),
                requireNotificationServiceDep(deps.raidRepo, 'raidRepo'),
                deps.syncOutageRepo,
            ),
        raidsViolationsFormatter:
            deps.raidsViolationsFormatter ??
            new RaidsViolationsFormatter(requireNotificationServiceDep(deps.raidRepo, 'raidRepo')),
        clanwarEndedFormatter:
            deps.clanwarEndedFormatter ??
            new ClanwarEndedFormatter(
                requireNotificationServiceDep(deps.clanwarRepo, 'clanwarRepo'),
            ),
        clanwarViolationsFormatter:
            deps.clanwarViolationsFormatter ??
            new ClanwarViolationsFormatter(
                requireNotificationServiceDep(deps.clanwarRepo, 'clanwarRepo'),
            ),
        clanwarComparisonFormatter:
            deps.clanwarComparisonFormatter ??
            new ClanwarComparisonFormatter(
                requireNotificationServiceDep(deps.clanwarRepo, 'clanwarRepo'),
                deps.syncOutageRepo,
            ),
        clanwarRosterFormatter:
            deps.clanwarRosterFormatter ??
            new ClanwarRosterFormatter(
                requireNotificationServiceDep(deps.clansRepo, 'clansRepo'),
                requireNotificationServiceDep(deps.clanwarRepo, 'clanwarRepo'),
                deps.syncOutageRepo,
            ),
        clanwarsLeagueRoundEndedFormatter:
            deps.clanwarsLeagueRoundEndedFormatter ??
            new ClanwarsLeagueRoundEndedFormatter(
                requireNotificationServiceDep(deps.clanwarsLeagueRepo, 'clanwarsLeagueRepo'),
                requireNotificationServiceDep(deps.clanwarRepo, 'clanwarRepo'),
            ),
        clanwarsLeagueRoundViolationsFormatter:
            deps.clanwarsLeagueRoundViolationsFormatter ??
            new ClanwarsLeagueRoundViolationsFormatter(
                requireNotificationServiceDep(deps.clanwarsLeagueRepo, 'clanwarsLeagueRepo'),
                requireNotificationServiceDep(deps.clanwarRepo, 'clanwarRepo'),
            ),
    };
}
