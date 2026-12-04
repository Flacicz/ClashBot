import {
    CLAN_SIDES,
    WAR_TYPES,
    type ClanSide,
    type Clanwar,
    type ClanwarAttack,
    type ClanwarClan,
    type ClanwarMember,
    type WarType,
} from '../../../api/models.js';

export {
    CLAN_SIDES,
    WAR_TYPES,
    type ClanSide,
    type Clanwar,
    type ClanwarAttack,
    type ClanwarClan,
    type ClanwarMember,
    type WarType,
};
export type WarTypeValue = WarType;

export const WarTypes = {
    Regular: WAR_TYPES.regular,
    CWL: WAR_TYPES.cwl,
    Friendly: WAR_TYPES.friendly,
} as const;

export const ClanType = {
    Home: CLAN_SIDES.home,
    Opponent: CLAN_SIDES.opponent,
} as const;

export const ClanwarOutcome = {
    Victory: 'victory',
    Defeat: 'defeat',
    Draw: 'draw',
} as const;
export type ClanwarOutcomeValue = (typeof ClanwarOutcome)[keyof typeof ClanwarOutcome];

export function calculateClanwarOutcome(
    homeStars: number,
    opponentStars: number,
    homeDestruction: number,
    opponentDestruction: number,
): ClanwarOutcomeValue {
    if (
        homeStars > opponentStars ||
        (homeStars === opponentStars && homeDestruction > opponentDestruction)
    ) {
        return ClanwarOutcome.Victory;
    }

    if (
        homeStars < opponentStars ||
        (homeStars === opponentStars && homeDestruction < opponentDestruction)
    ) {
        return ClanwarOutcome.Defeat;
    }

    return ClanwarOutcome.Draw;
}

export interface ClanwarClansPair {
    readonly home: ClanwarClan;
    readonly opponent: ClanwarClan;
}

export type ClanwarClansInput = ClanwarClansPair | readonly [ClanwarClan, ClanwarClan];

export interface ClanwarMembersPair {
    readonly home: readonly ClanwarMember[];
    readonly opponent: readonly ClanwarMember[];
}

export type ClanwarMembersInput =
    ClanwarMembersPair | readonly [readonly ClanwarMember[], readonly ClanwarMember[]];

export interface ClanwarReference {
    readonly clanTag: string;
    readonly warId: number;
    readonly homeClanId: number;
    readonly opponentClanId: number;
}

export interface ClanwarOverview {
    readonly clanTag: string;
    readonly clanName: string;
    readonly stars: number;
    readonly destructionPercentage: number;
}

export interface ClanwarOverviews {
    readonly home: ClanwarOverview;
    readonly opponent: ClanwarOverview;
}

export interface ClanwarAttackStats {
    readonly attacksUsed: number;
    readonly maxAttacks: number;
    readonly teamSize: number;
    readonly totalAttackStars: number;
    readonly averageStars: number;
    readonly averageDestruction: number;
    readonly threeStarAttacks: number;
    readonly twoStarAttacks: number;
    readonly oneStarAttacks: number;
    readonly zeroStarAttacks: number;
}

export interface BestAttack {
    readonly attackerTag: string;
    readonly attackerName: string;
    readonly stars: number;
    readonly destructionPercentage: number;
    readonly attackerPosition: number;
    readonly defenderPosition: number;
}

export interface ClanwarDisciplineStats {
    readonly playersWithoutAttacks: number;
    readonly playersWithOneAttack: number;
    readonly firstAttacksNotOnMirror: number;
}

export interface ClanwarSlacker {
    readonly playerTag: string;
    readonly playerName: string;
}

export interface NotMirrorAttack {
    readonly attackerTag: string;
    readonly attackerName: string;
    readonly attackerPosition: number;
    readonly defenderPosition: number;
}

export interface ClanwarWarStats {
    readonly homeStars: number;
    readonly opponentStars: number;
    readonly homeDestruction: number;
    readonly opponentDestruction: number;
    readonly result: ClanwarOutcomeValue;
    readonly maxAttacks: number;
    readonly attacksUsed: number;
    readonly teamSize: number;
    readonly totalAttackStars: number;
    readonly averageStarsPerAttack: number;
    readonly averageDestructionPerAttack: number;
    readonly disciplineStats: ClanwarDisciplineStats;
    readonly homeClanTag: string;
    readonly homeClanName: string;
    readonly opponentClanTag: string;
    readonly opponentClanName: string;
}

export interface ClanwarAnalyticsWindow {
    readonly periodStart: number;
    readonly periodEnd: number;
}

export interface ClanwarPlayerAttack {
    readonly playerTag: string;
    readonly stars: number;
    readonly destructionPercentage: number;
}

export interface ClanwarResultReportData {
    readonly home: ClanwarOverview;
    readonly opponent: ClanwarOverview;
    readonly attackStats: ClanwarAttackStats;
    readonly bestAttacks: readonly BestAttack[];
}

export interface WarRoundDetails {
    readonly home: ClanwarOverview;
    readonly opponent: ClanwarOverview;
    readonly attackStats: ClanwarAttackStats;
    readonly bestAttacks: readonly BestAttack[];
}

export interface ActiveWarMemberAttackCount {
    readonly playerTag: string;
    readonly playerName: string;
    readonly mapPosition: number;
    readonly attacksUsed: number;
}

export interface ActiveWarSnapshot {
    readonly warId: number;
    readonly clanTag: string;
    readonly state: string;
    readonly warType: WarType;
    readonly teamSize: number;
    readonly attacksPerMember: number;
    readonly preparationStartTime: number;
    readonly startTime: number;
    readonly endTime: number;
    readonly seasonId: number | null;
    readonly roundNumber: number | null;
    readonly lastObservedAt: number;
    readonly home: ClanwarOverview;
    readonly opponent: ClanwarOverview;
    readonly homeMembers: readonly ActiveWarMemberAttackCount[];
}

export interface CompletedRegularWarSummary {
    readonly warId: number;
    readonly clanTag: string;
    readonly endTime: number;
    readonly lastObservedAt: number;
    readonly home: ClanwarOverview;
    readonly opponent: ClanwarOverview;
    readonly outcome: ClanwarOutcomeValue;
}

export interface LatestCompletedRegularWarReference {
    readonly reference: ClanwarReference;
    readonly lastObservedAt: number;
}
