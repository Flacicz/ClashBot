import type { ClanwarOutcomeValue, ClanwarWarStats } from '../database/repos/clanwarRepo.js';
import type { CoverageGapInfo } from './coverageGap.js';

export interface ClanwarHistoricalAverages {
    readonly warsCount: number;
    readonly averageStarsPerAttack: number;
    readonly averageDestructionPerAttack: number;
    readonly averageAttacksUsed: number;
    readonly averageMaxAttacks: number;
    readonly averageMissedAttacks: number;
    readonly averagePlayersWithoutAttacks: number;
    readonly averagePlayersWithOneAttack: number;
    readonly averageFirstAttacksNotOnMirror: number;
    readonly averageMissedAttacksRate: number;
    readonly averagePlayersWithoutAttacksRate: number;
    readonly averagePlayersWithOneAttackRate: number;
    readonly averageFirstAttacksNotOnMirrorRate: number;
}

export const MIN_RELIABLE_SAMPLE_SIZE = 3;

export const CLANWAR_SIGNIFICANCE_THRESHOLDS = {
    averageStarsPerAttack: 0.05,
    averageDestructionPerAttack: 1.5,
    playersWithoutAttacksRate: 0.02,
    firstAttacksNotOnMirrorRate: 0.02,
} as const;

export const MetricChangeDirection = {
    Improved: 'improved',
    Worsened: 'worsened',
    Unchanged: 'unchanged',
} as const;

export type MetricChangeDirectionValue =
    (typeof MetricChangeDirection)[keyof typeof MetricChangeDirection];

export const ClanwarPerformanceTrend = {
    Better: 'better',
    Worse: 'worse',
    Similar: 'similar',
} as const;

export type ClanwarPerformanceTrendValue =
    (typeof ClanwarPerformanceTrend)[keyof typeof ClanwarPerformanceTrend];

export interface ClanwarPerformanceComparison {
    readonly trend: ClanwarPerformanceTrendValue;
    readonly improvedMetrics: number;
    readonly worsenedMetrics: number;
    readonly unchangedMetrics: number;
    readonly totalMetrics: number;
    readonly improvedMetricsRate: number;
    readonly worsenedMetricsRate: number;
    readonly unchangedMetricsRate: number;
    readonly isSmallSample: boolean;
}

export interface ClanwarComparisonOptions {
    readonly mirrorRuleEnabled?: boolean;
}

export interface ClanwarComparisonData {
    readonly currentWar: ClanwarWarStats;
    readonly previousWar: ClanwarWarStats | null;
    readonly previousWarsAverage: ClanwarHistoricalAverages | null;
    readonly performanceComparison: ClanwarPerformanceComparison | null;
    readonly recentWarResults: readonly ClanwarOutcomeValue[];
    readonly mirrorRuleEnabled?: boolean;
    readonly coverageGap?: CoverageGapInfo;
}

const AVERAGE_WARS_COUNT = 3;
const FLOAT_TOLERANCE_RATIO = 1e-9;

function calculateRate(value: number, total: number): number {
    if (total <= 0) {
        return 0.0;
    }
    return value / total;
}

export function classifyClanwarMetricChange(
    baselineValue: number,
    currentValue: number,
    higherIsBetter: boolean,
    threshold: number,
): MetricChangeDirectionValue {
    const delta = currentValue - baselineValue;
    if (threshold <= 0 ? delta === 0 : Math.abs(delta) <= threshold * (1 + FLOAT_TOLERANCE_RATIO)) {
        return MetricChangeDirection.Unchanged;
    }

    const improved = higherIsBetter ? delta > 0 : delta < 0;
    return improved ? MetricChangeDirection.Improved : MetricChangeDirection.Worsened;
}

export function calculateHistoricalAverages(
    previousWars: readonly ClanwarWarStats[],
): ClanwarHistoricalAverages | null {
    if (previousWars.length === 0) {
        return null;
    }

    let totalAttackStars = 0;
    let totalAttacks = 0;
    let totalMaxAttacks = 0;
    let totalDestruction = 0;
    let totalMissedAttacks = 0;
    let totalPlayersWithoutAttacks = 0;
    let totalPlayersWithOneAttack = 0;
    let totalFirstAttacksNotOnMirror = 0;
    let totalTeamSize = 0;
    let totalParticipantsWithAttacks = 0;

    for (const war of previousWars) {
        totalAttackStars += war.totalAttackStars;
        totalAttacks += war.attacksUsed;
        totalMaxAttacks += war.maxAttacks;
        totalDestruction += war.averageDestructionPerAttack * war.attacksUsed;
        totalMissedAttacks += war.maxAttacks - war.attacksUsed;
        totalPlayersWithoutAttacks += war.disciplineStats.playersWithoutAttacks;
        totalPlayersWithOneAttack += war.disciplineStats.playersWithOneAttack;
        totalFirstAttacksNotOnMirror += war.disciplineStats.firstAttacksNotOnMirror;
        totalTeamSize += war.teamSize;
        totalParticipantsWithAttacks += war.teamSize - war.disciplineStats.playersWithoutAttacks;
    }

    const warCount = previousWars.length;

    return {
        warsCount: warCount,
        averageStarsPerAttack: totalAttacks === 0 ? 0.0 : totalAttackStars / totalAttacks,
        averageDestructionPerAttack: totalAttacks === 0 ? 0.0 : totalDestruction / totalAttacks,
        averageAttacksUsed: totalAttacks / warCount,
        averageMaxAttacks: totalMaxAttacks / warCount,
        averageMissedAttacks: totalMissedAttacks / warCount,
        averagePlayersWithoutAttacks: totalPlayersWithoutAttacks / warCount,
        averagePlayersWithOneAttack: totalPlayersWithOneAttack / warCount,
        averageFirstAttacksNotOnMirror: totalFirstAttacksNotOnMirror / warCount,
        averageMissedAttacksRate: calculateRate(totalMissedAttacks, totalMaxAttacks),
        averagePlayersWithoutAttacksRate: calculateRate(totalPlayersWithoutAttacks, totalTeamSize),
        averagePlayersWithOneAttackRate: calculateRate(totalPlayersWithOneAttack, totalTeamSize),
        averageFirstAttacksNotOnMirrorRate: calculateRate(
            totalFirstAttacksNotOnMirror,
            totalParticipantsWithAttacks,
        ),
    };
}

export function compareWithHistoricalAverage(
    currentWar: ClanwarWarStats,
    historicalAverages: ClanwarHistoricalAverages,
    options?: ClanwarComparisonOptions,
): ClanwarPerformanceComparison {
    const mirrorRuleEnabled = options?.mirrorRuleEnabled ?? true;
    const currentPlayersWithoutAttacks = currentWar.disciplineStats.playersWithoutAttacks;

    const currentPlayersWithoutAttacksRate = calculateRate(
        currentPlayersWithoutAttacks,
        currentWar.teamSize,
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
            classifyClanwarMetricChange(historicalValue, currentValue, higherIsBetter, threshold)
        ) {
            case MetricChangeDirection.Improved:
                improvedMetrics += 1;
                break;
            case MetricChangeDirection.Worsened:
                worsenedMetrics += 1;
                break;
            case MetricChangeDirection.Unchanged:
                unchangedMetrics += 1;
                break;
        }
    };

    recordComparison(
        historicalAverages.averageStarsPerAttack,
        currentWar.averageStarsPerAttack,
        true,
        CLANWAR_SIGNIFICANCE_THRESHOLDS.averageStarsPerAttack,
    );
    recordComparison(
        historicalAverages.averageDestructionPerAttack,
        currentWar.averageDestructionPerAttack,
        true,
        CLANWAR_SIGNIFICANCE_THRESHOLDS.averageDestructionPerAttack,
    );
    // The missed-attacks rate is kept as an activity context metric in the
    // report. It describes overall attack usage and is not part of the
    // primary score.
    recordComparison(
        historicalAverages.averagePlayersWithoutAttacksRate,
        currentPlayersWithoutAttacksRate,
        false,
        CLANWAR_SIGNIFICANCE_THRESHOLDS.playersWithoutAttacksRate,
    );
    if (mirrorRuleEnabled) {
        const currentFirstAttacksNotOnMirror = currentWar.disciplineStats.firstAttacksNotOnMirror;
        const currentFirstAttacksNotOnMirrorRate = calculateRate(
            currentFirstAttacksNotOnMirror,
            currentWar.teamSize - currentWar.disciplineStats.playersWithoutAttacks,
        );
        recordComparison(
            historicalAverages.averageFirstAttacksNotOnMirrorRate,
            currentFirstAttacksNotOnMirrorRate,
            false,
            CLANWAR_SIGNIFICANCE_THRESHOLDS.firstAttacksNotOnMirrorRate,
        );
    }

    const totalMetrics = improvedMetrics + worsenedMetrics + unchangedMetrics;

    let trend: ClanwarPerformanceTrendValue = ClanwarPerformanceTrend.Similar;
    if (improvedMetrics > worsenedMetrics) {
        trend = ClanwarPerformanceTrend.Better;
    } else if (worsenedMetrics > improvedMetrics) {
        trend = ClanwarPerformanceTrend.Worse;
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
        isSmallSample: historicalAverages.warsCount < MIN_RELIABLE_SAMPLE_SIZE,
    };
}

export function buildComparisonData(
    currentWar: ClanwarWarStats,
    previousWars: readonly ClanwarWarStats[],
    options?: ClanwarComparisonOptions,
): ClanwarComparisonData {
    const mirrorRuleEnabled = options?.mirrorRuleEnabled ?? true;
    const previousWar = previousWars[0] ?? null;

    const averageWars = previousWars.slice(0, AVERAGE_WARS_COUNT);
    const previousWarsAverage = calculateHistoricalAverages(averageWars);
    const performanceComparison =
        previousWarsAverage !== null
            ? compareWithHistoricalAverage(currentWar, previousWarsAverage, { mirrorRuleEnabled })
            : null;

    const recentWarResults: ClanwarOutcomeValue[] = [];
    for (let index = previousWars.length - 1; index >= 0; index -= 1) {
        const war = previousWars[index];
        if (war !== undefined) {
            recentWarResults.push(war.result);
        }
    }
    recentWarResults.push(currentWar.result);

    return {
        currentWar,
        previousWar,
        previousWarsAverage,
        performanceComparison,
        recentWarResults,
        mirrorRuleEnabled,
    };
}
