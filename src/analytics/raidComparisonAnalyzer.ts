import type { RaidComparisonStats } from '../models/raid.js';
import type { CoverageGapInfo } from './coverageGap.js';

export interface RaidHistoricalAverages {
    readonly raidsCount: number;
    readonly averageLootPerUsedAttack: number;
    readonly averageParticipantsWithAllAttacksUsedRate: number;
    readonly averageParticipantsWithoutAttacksRate: number;
    readonly averageAttackUsageRate: number;
    readonly averageActiveParticipants: number;
    readonly averageEligibleParticipants: number;
    readonly averageParticipantsWithAllAttacksUsed: number;
    readonly averageParticipantsWithoutAttacks: number;
    readonly averageUsedAttacks: number;
    readonly averageAvailableAttacks: number;
    readonly averageExternalUsedAttacks: number;
    readonly averageExternalParticipants: number;
    readonly averageTotalLoot: number;
    readonly averageRaidsCompleted: number;
    readonly averageEnemyDistrictsDestroyed: number;
    readonly averageOffensiveReward: number;
    readonly averageDefensiveReward: number;
}

export const MIN_RELIABLE_SAMPLE_SIZE = 3;

export const RAID_SIGNIFICANCE_THRESHOLDS = {
    lootPerUsedAttackRelative: 0.03,
    participantsWithAllAttacksUsedRate: 0.02,
    participantsWithoutAttacksRate: 0.02,
} as const;

export const RaidMetricChangeDirection = {
    Improved: 'improved',
    Worsened: 'worsened',
    Unchanged: 'unchanged',
} as const;

export type RaidMetricChangeDirectionValue =
    (typeof RaidMetricChangeDirection)[keyof typeof RaidMetricChangeDirection];

export const RaidPerformanceTrend = {
    Better: 'better',
    Worse: 'worse',
    Similar: 'similar',
} as const;

export type RaidPerformanceTrendValue =
    (typeof RaidPerformanceTrend)[keyof typeof RaidPerformanceTrend];

export interface RaidPerformanceComparison {
    readonly trend: RaidPerformanceTrendValue;
    readonly improvedMetrics: number;
    readonly worsenedMetrics: number;
    readonly unchangedMetrics: number;
    readonly totalMetrics: number;
    readonly improvedMetricsRate: number;
    readonly worsenedMetricsRate: number;
    readonly unchangedMetricsRate: number;
    readonly isSmallSample: boolean;
}

export interface RaidComparisonData {
    readonly clanTag: string;
    readonly clanName: string;
    readonly currentRaid: RaidComparisonStats;
    readonly previousRaid: RaidComparisonStats | null;
    readonly previousRaidsAverage: RaidHistoricalAverages | null;
    readonly performanceComparison: RaidPerformanceComparison | null;
    readonly coverageGap?: CoverageGapInfo;
}

const AVERAGE_RAIDS_COUNT = 3;
const FLOAT_TOLERANCE_RATIO = 1e-9;

function calculateRate(value: number, total: number): number {
    if (total <= 0) {
        return 0.0;
    }
    return value / total;
}

export function calculateRaidLootSignificanceThreshold(baselineLootPerAttack: number): number {
    return Math.abs(baselineLootPerAttack) * RAID_SIGNIFICANCE_THRESHOLDS.lootPerUsedAttackRelative;
}

export function classifyRaidMetricChange(
    baselineValue: number,
    currentValue: number,
    higherIsBetter: boolean,
    threshold: number,
): RaidMetricChangeDirectionValue {
    const delta = currentValue - baselineValue;
    if (threshold <= 0 ? delta === 0 : Math.abs(delta) <= threshold * (1 + FLOAT_TOLERANCE_RATIO)) {
        return RaidMetricChangeDirection.Unchanged;
    }

    const improved = higherIsBetter ? delta > 0 : delta < 0;
    return improved ? RaidMetricChangeDirection.Improved : RaidMetricChangeDirection.Worsened;
}

function calculateTotalUsedAttacks(raid: RaidComparisonStats): number {
    return raid.usedAttacks + raid.externalUsedAttacks;
}

function calculateLootPerUsedAttack(raid: RaidComparisonStats): number {
    return calculateRate(raid.totalLoot, calculateTotalUsedAttacks(raid));
}

export function calculateRaidHistoricalAverages(
    previousRaids: readonly RaidComparisonStats[],
): RaidHistoricalAverages | null {
    if (previousRaids.length === 0) {
        return null;
    }

    let totalLoot = 0;
    let totalUsedAttacks = 0;
    let totalAllUsedAttacks = 0;
    let totalExternalUsedAttacks = 0;
    let totalExternalParticipants = 0;
    let totalActiveParticipants = 0;
    let totalEligibleParticipants = 0;
    let totalParticipantsWithAllAttacksUsed = 0;
    let totalParticipantsWithoutAttacks = 0;
    let totalAvailableAttacks = 0;

    let totalRaidsCompleted = 0;
    let totalEnemyDistrictsDestroyed = 0;
    let totalOffensiveReward = 0;
    let totalDefensiveReward = 0;

    for (const raid of previousRaids) {
        totalLoot += raid.totalLoot;
        totalUsedAttacks += raid.usedAttacks;
        totalAllUsedAttacks += calculateTotalUsedAttacks(raid);
        totalExternalUsedAttacks += raid.externalUsedAttacks;
        totalExternalParticipants += raid.externalParticipants;
        totalActiveParticipants += raid.activeParticipants;
        totalEligibleParticipants += raid.eligibleParticipants;
        totalParticipantsWithAllAttacksUsed += raid.participantsWithAllAttacksUsed;
        totalParticipantsWithoutAttacks += raid.participantsWithoutAttacks;
        totalAvailableAttacks += raid.availableAttacks;

        totalRaidsCompleted += raid.raidsCompleted;
        totalEnemyDistrictsDestroyed += raid.enemyDistrictsDestroyed;
        totalOffensiveReward += raid.offensiveReward;
        totalDefensiveReward += raid.defensiveReward;
    }

    const raidsCount = previousRaids.length;

    return {
        raidsCount,
        averageLootPerUsedAttack: calculateRate(totalLoot, totalAllUsedAttacks),
        averageParticipantsWithAllAttacksUsedRate: calculateRate(
            totalParticipantsWithAllAttacksUsed,
            totalActiveParticipants,
        ),
        averageParticipantsWithoutAttacksRate: calculateRate(
            totalParticipantsWithoutAttacks,
            totalEligibleParticipants,
        ),
        averageAttackUsageRate: calculateRate(totalUsedAttacks, totalAvailableAttacks),
        averageActiveParticipants: totalActiveParticipants / raidsCount,
        averageEligibleParticipants: totalEligibleParticipants / raidsCount,
        averageParticipantsWithAllAttacksUsed: totalParticipantsWithAllAttacksUsed / raidsCount,
        averageParticipantsWithoutAttacks: totalParticipantsWithoutAttacks / raidsCount,
        averageUsedAttacks: totalUsedAttacks / raidsCount,
        averageAvailableAttacks: totalAvailableAttacks / raidsCount,
        averageExternalUsedAttacks: totalExternalUsedAttacks / raidsCount,
        averageExternalParticipants: totalExternalParticipants / raidsCount,
        averageTotalLoot: totalLoot / raidsCount,
        averageRaidsCompleted: totalRaidsCompleted / raidsCount,
        averageEnemyDistrictsDestroyed: totalEnemyDistrictsDestroyed / raidsCount,
        averageOffensiveReward: totalOffensiveReward / raidsCount,
        averageDefensiveReward: totalDefensiveReward / raidsCount,
    };
}

export function compareRaidWithHistoricalAverage(
    currentRaid: RaidComparisonStats,
    historicalAverages: RaidHistoricalAverages,
): RaidPerformanceComparison {
    const currentLootPerUsedAttack = calculateLootPerUsedAttack(currentRaid);
    const currentParticipantsWithAllAttacksUsedRate = calculateRate(
        currentRaid.participantsWithAllAttacksUsed,
        currentRaid.activeParticipants,
    );
    const currentParticipantsWithoutAttacksRate = calculateRate(
        currentRaid.participantsWithoutAttacks,
        currentRaid.eligibleParticipants,
    );

    let improvedMetrics = 0;
    let worsenedMetrics = 0;
    let unchangedMetrics = 0;

    const recordComparison = (
        historicalValue: number,
        currentValue: number,
        higherIsBetter: boolean,
        threshold: number,
    ): void => {
        switch (
            classifyRaidMetricChange(historicalValue, currentValue, higherIsBetter, threshold)
        ) {
            case RaidMetricChangeDirection.Improved:
                improvedMetrics += 1;
                break;
            case RaidMetricChangeDirection.Worsened:
                worsenedMetrics += 1;
                break;
            case RaidMetricChangeDirection.Unchanged:
                unchangedMetrics += 1;
                break;
        }
    };

    recordComparison(
        historicalAverages.averageLootPerUsedAttack,
        currentLootPerUsedAttack,
        true,
        calculateRaidLootSignificanceThreshold(historicalAverages.averageLootPerUsedAttack),
    );
    recordComparison(
        historicalAverages.averageParticipantsWithAllAttacksUsedRate,
        currentParticipantsWithAllAttacksUsedRate,
        true,
        RAID_SIGNIFICANCE_THRESHOLDS.participantsWithAllAttacksUsedRate,
    );
    recordComparison(
        historicalAverages.averageParticipantsWithoutAttacksRate,
        currentParticipantsWithoutAttacksRate,
        false,
        RAID_SIGNIFICANCE_THRESHOLDS.participantsWithoutAttacksRate,
    );

    const totalMetrics = improvedMetrics + worsenedMetrics + unchangedMetrics;

    let trend: RaidPerformanceTrendValue = RaidPerformanceTrend.Similar;
    if (improvedMetrics > worsenedMetrics) {
        trend = RaidPerformanceTrend.Better;
    } else if (worsenedMetrics > improvedMetrics) {
        trend = RaidPerformanceTrend.Worse;
    }

    return {
        trend,
        improvedMetrics,
        worsenedMetrics,
        unchangedMetrics,
        totalMetrics,
        improvedMetricsRate: calculateRate(improvedMetrics, totalMetrics),
        worsenedMetricsRate: calculateRate(worsenedMetrics, totalMetrics),
        unchangedMetricsRate: calculateRate(unchangedMetrics, totalMetrics),
        isSmallSample: historicalAverages.raidsCount < MIN_RELIABLE_SAMPLE_SIZE,
    };
}

export function buildRaidComparisonData(
    currentRaid: RaidComparisonStats,
    previousRaids: readonly RaidComparisonStats[],
): RaidComparisonData {
    const previousRaid = previousRaids[0] ?? null;

    const averageRaids = previousRaids.slice(0, AVERAGE_RAIDS_COUNT);
    const previousRaidsAverage = calculateRaidHistoricalAverages(averageRaids);
    const performanceComparison =
        previousRaidsAverage !== null
            ? compareRaidWithHistoricalAverage(currentRaid, previousRaidsAverage)
            : null;

    return {
        clanTag: '',
        clanName: '',
        currentRaid,
        previousRaid,
        previousRaidsAverage,
        performanceComparison,
    };
}

export const calculateHistoricalAverages = calculateRaidHistoricalAverages;
export const compareWithHistoricalAverage = compareRaidWithHistoricalAverage;
export const buildComparisonData = buildRaidComparisonData;

export const raidsAnalytics = {
    calculateHistoricalAverages: calculateRaidHistoricalAverages,
    buildComparisonData: buildRaidComparisonData,
    compareWithHistoricalAverage: compareRaidWithHistoricalAverage,
} as const;
