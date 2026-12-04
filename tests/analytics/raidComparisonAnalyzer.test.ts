import { describe, expect, it } from 'vitest';

import {
    buildRaidComparisonData,
    calculateRaidHistoricalAverages,
    calculateRaidLootSignificanceThreshold,
    classifyRaidMetricChange,
    compareRaidWithHistoricalAverage,
    MIN_RELIABLE_SAMPLE_SIZE,
    RAID_SIGNIFICANCE_THRESHOLDS,
    RaidMetricChangeDirection,
    RaidPerformanceTrend,
    raidsAnalytics,
    type RaidHistoricalAverages,
} from '../../src/analytics/index.js';
import type { RaidComparisonStats } from '../../src/models/raid.js';

function makeRaidStats(
    startTime: number,
    totalLoot: number,
    raidsCompleted: number,
    usedAttacks: number,
    availableAttacks: number,
    activeParticipants: number,
    eligibleParticipants: number,
    participantsWithAllAttacksUsed: number,
    participantsWithoutAttacks: number,
    enemyDistrictsDestroyed = 0,
    offensiveReward = 0,
    defensiveReward = 0,
    externalUsedAttacks = 0,
    externalParticipants = 0,
): RaidComparisonStats {
    return {
        startTime,
        totalLoot,
        raidsCompleted,
        usedAttacks,
        availableAttacks,
        activeParticipants,
        eligibleParticipants,
        participantsWithAllAttacksUsed,
        participantsWithoutAttacks,
        externalUsedAttacks,
        externalParticipants,
        enemyDistrictsDestroyed,
        offensiveReward,
        defensiveReward,
    };
}

function makeHistoricalAverages(
    averageLootPerUsedAttack: number,
    averageParticipantsWithAllAttacksUsedRate: number,
    averageParticipantsWithoutAttacksRate: number,
    raidsCount = 3,
): RaidHistoricalAverages {
    return {
        raidsCount,
        averageLootPerUsedAttack,
        averageParticipantsWithAllAttacksUsedRate,
        averageParticipantsWithoutAttacksRate,
        averageAttackUsageRate: 0.0,
        averageActiveParticipants: 0.0,
        averageEligibleParticipants: 0.0,
        averageParticipantsWithAllAttacksUsed: 0.0,
        averageParticipantsWithoutAttacks: 0.0,
        averageUsedAttacks: 0.0,
        averageAvailableAttacks: 0.0,
        averageExternalUsedAttacks: 0.0,
        averageExternalParticipants: 0.0,
        averageTotalLoot: 0.0,
        averageRaidsCompleted: 0.0,
        averageEnemyDistrictsDestroyed: 0.0,
        averageOffensiveReward: 0.0,
        averageDefensiveReward: 0.0,
    };
}

describe('raidComparisonAnalyzer.calculateRaidHistoricalAverages', () => {
    it('returns null for empty historical data', () => {
        expect(calculateRaidHistoricalAverages([])).toBeNull();
        expect(raidsAnalytics.calculateHistoricalAverages([])).toBeNull();
    });

    it('calculates weighted and arithmetic historical averages across previous raids', () => {
        const previousRaids: RaidComparisonStats[] = [
            makeRaidStats(1, 1000, 1, 10, 20, 4, 5, 2, 1, 10, 100, 50),
            makeRaidStats(2, 2400, 2, 20, 30, 5, 6, 4, 0, 12, 120, 60),
        ];

        const averages = calculateRaidHistoricalAverages(previousRaids);
        expect(averages).not.toBeNull();
        expect(averages?.raidsCount).toBe(2);
        expect(averages?.averageLootPerUsedAttack).toBe(3400.0 / 30.0);
        expect(averages?.averageParticipantsWithAllAttacksUsedRate).toBe(6.0 / 9.0);
        expect(averages?.averageParticipantsWithoutAttacksRate).toBe(1.0 / 11.0);
        expect(averages?.averageAttackUsageRate).toBe(30.0 / 50.0);
        expect(averages?.averageActiveParticipants).toBe(4.5);
        expect(averages?.averageEligibleParticipants).toBe(5.5);
        expect(averages?.averageParticipantsWithAllAttacksUsed).toBe(3.0);
        expect(averages?.averageParticipantsWithoutAttacks).toBe(0.5);
        expect(averages?.averageUsedAttacks).toBe(15.0);
        expect(averages?.averageAvailableAttacks).toBe(25.0);
        expect(averages?.averageTotalLoot).toBe(1700.0);
        expect(averages?.averageRaidsCompleted).toBe(1.5);
        expect(averages?.averageEnemyDistrictsDestroyed).toBe(11.0);
        expect(averages?.averageOffensiveReward).toBe(110.0);
        expect(averages?.averageDefensiveReward).toBe(55.0);
    });

    it('returns zero averages when historical totals are zero without NaN or Infinity', () => {
        const previousRaids: RaidComparisonStats[] = [makeRaidStats(1, 0, 0, 0, 0, 0, 0, 0, 0)];

        const averages = calculateRaidHistoricalAverages(previousRaids);
        expect(averages).toEqual({
            raidsCount: 1,
            averageLootPerUsedAttack: 0.0,
            averageParticipantsWithAllAttacksUsedRate: 0.0,
            averageParticipantsWithoutAttacksRate: 0.0,
            averageAttackUsageRate: 0.0,
            averageActiveParticipants: 0.0,
            averageEligibleParticipants: 0.0,
            averageParticipantsWithAllAttacksUsed: 0.0,
            averageParticipantsWithoutAttacks: 0.0,
            averageUsedAttacks: 0.0,
            averageAvailableAttacks: 0.0,
            averageExternalUsedAttacks: 0.0,
            averageExternalParticipants: 0.0,
            averageTotalLoot: 0.0,
            averageRaidsCompleted: 0.0,
            averageEnemyDistrictsDestroyed: 0.0,
            averageOffensiveReward: 0.0,
            averageDefensiveReward: 0.0,
        });
    });

    it('keeps cohort attack usage rate <= 100% while dividing full loot by all used attacks (including external)', () => {
        const previousRaids: RaidComparisonStats[] = [
            // Cohort: 20/20 attacks (100%), external: 10 attacks (2 guests/leavers), totalLoot: 300_000 => 10_000/attack
            makeRaidStats(1, 300_000, 4, 20, 20, 4, 4, 4, 0, 12, 500, 150, 10, 2),
            // Cohort: 15/20 attacks (75%), external: 0 attacks, totalLoot: 150_000 => 10_000/attack
            makeRaidStats(2, 150_000, 3, 15, 20, 3, 4, 2, 1, 10, 400, 100, 0, 0),
        ];

        const averages = calculateRaidHistoricalAverages(previousRaids);
        if (averages === null) {
            throw new Error('Expected historical averages to be non-null');
        }
        // Full loot (450_000) / all attacks (20 + 10 + 15 = 45) = 10_000
        expect(averages.averageLootPerUsedAttack).toBe(10_000.0);
        // Cohort attack usage rate = (20 + 15) / (20 + 20) = 0.875 (<= 1.0)
        expect(averages.averageAttackUsageRate).toBe(35.0 / 40.0);
        expect(averages.averageUsedAttacks).toBe(17.5);
        expect(averages.averageAvailableAttacks).toBe(20.0);
        expect(averages.averageExternalUsedAttacks).toBe(5.0);
        expect(averages.averageExternalParticipants).toBe(1.0);

        // Current raid has full loot 200_000 across 10 cohort + 10 external attacks = 10_000/attack (unchanged vs historical)
        const currentRaid = makeRaidStats(3, 200_000, 3, 10, 10, 2, 2, 2, 0, 8, 350, 100, 10, 2);
        const comparison = compareRaidWithHistoricalAverage(currentRaid, averages);
        // Loot/attack: 10_000 vs 10_000 (unchanged)
        // Full attacks rate: 1.0 vs 6/7 (improved)
        // Without attacks rate: 0.0 vs 1/8 (improved)
        expect(comparison.trend).toBe(RaidPerformanceTrend.Better);
        expect(comparison.improvedMetrics).toBe(2);
        expect(comparison.unchangedMetrics).toBe(1);
        expect(comparison.worsenedMetrics).toBe(0);
    });
});

describe('raidComparisonAnalyzer.buildRaidComparisonData', () => {
    it('builds comparison data from previous raids and caps historical average at 3 raids', () => {
        const currentRaid = makeRaidStats(3, 3000, 3, 25, 30, 6, 7, 5, 1);
        const previousRaids: RaidComparisonStats[] = [
            makeRaidStats(2, 2400, 2, 20, 30, 5, 6, 4, 0),
            makeRaidStats(1, 2000, 2, 18, 25, 4, 5, 3, 1),
            makeRaidStats(0, 1800, 1, 15, 20, 3, 4, 2, 1),
            makeRaidStats(-1, 1600, 1, 12, 20, 3, 4, 1, 2),
        ];

        const comparisonData = buildRaidComparisonData(currentRaid, previousRaids);

        expect(comparisonData.currentRaid.startTime).toBe(currentRaid.startTime);
        expect(comparisonData.previousRaid).not.toBeNull();
        expect(comparisonData.previousRaid?.startTime).toBe(2);
        expect(comparisonData.previousRaidsAverage).not.toBeNull();
        expect(comparisonData.previousRaidsAverage?.raidsCount).toBe(3);
        expect(comparisonData.performanceComparison).not.toBeNull();
    });

    it('builds comparison data without previous raids', () => {
        const currentRaid = makeRaidStats(10, 0, 0, 0, 0, 0, 0, 0, 0);
        const comparisonData = buildRaidComparisonData(currentRaid, []);

        expect(comparisonData.currentRaid.startTime).toBe(currentRaid.startTime);
        expect(comparisonData.previousRaid).toBeNull();
        expect(comparisonData.previousRaidsAverage).toBeNull();
        expect(comparisonData.performanceComparison).toBeNull();
    });

    it('is deterministic across repeated calls with the same input', () => {
        const currentRaid = makeRaidStats(3, 3000, 3, 25, 30, 6, 7, 5, 1);
        const previousRaids = [makeRaidStats(2, 2400, 2, 20, 30, 5, 6, 4, 0)];

        const first = raidsAnalytics.buildComparisonData(currentRaid, previousRaids);
        const second = raidsAnalytics.buildComparisonData(currentRaid, previousRaids);
        expect(second).toEqual(first);
    });
});

describe('raidComparisonAnalyzer.compareRaidWithHistoricalAverage', () => {
    it('reports Better performance when all 3 metrics improve', () => {
        const currentRaid = makeRaidStats(1, 1200, 1, 100, 100, 8, 10, 8, 1);
        const historicalAverages = makeHistoricalAverages(10.0, 0.6, 0.2);

        const comparison = compareRaidWithHistoricalAverage(currentRaid, historicalAverages);
        expect(comparison).toEqual({
            trend: RaidPerformanceTrend.Better,
            improvedMetrics: 3,
            worsenedMetrics: 0,
            unchangedMetrics: 0,
            totalMetrics: 3,
            improvedMetricsRate: 1.0,
            worsenedMetricsRate: 0.0,
            unchangedMetricsRate: 0.0,
            isSmallSample: false,
        });
    });

    it('reports Worse performance when all 3 metrics worsen', () => {
        const currentRaid = makeRaidStats(1, 800, 1, 100, 100, 8, 10, 4, 3);
        const historicalAverages = makeHistoricalAverages(10.0, 0.6, 0.2);

        const comparison = compareRaidWithHistoricalAverage(currentRaid, historicalAverages);
        expect(comparison).toEqual({
            trend: RaidPerformanceTrend.Worse,
            improvedMetrics: 0,
            worsenedMetrics: 3,
            unchangedMetrics: 0,
            totalMetrics: 3,
            improvedMetricsRate: 0.0,
            worsenedMetricsRate: 1.0,
            unchangedMetricsRate: 0.0,
            isSmallSample: false,
        });
    });

    it('reports Similar performance when all 3 metrics are unchanged or tied (1 vs 1)', () => {
        const currentRaid = makeRaidStats(1, 1000, 1, 100, 100, 8, 10, 6, 2);
        const historicalAverages = makeHistoricalAverages(10.0, 0.75, 0.2);

        const comparison = compareRaidWithHistoricalAverage(currentRaid, historicalAverages);
        expect(comparison).toEqual({
            trend: RaidPerformanceTrend.Similar,
            improvedMetrics: 0,
            worsenedMetrics: 0,
            unchangedMetrics: 3,
            totalMetrics: 3,
            improvedMetricsRate: 0.0,
            worsenedMetricsRate: 0.0,
            unchangedMetricsRate: 1.0,
            isSmallSample: false,
        });

        // 1 improved, 1 worsened, 1 unchanged
        const tiedRaid = makeRaidStats(1, 1200, 1, 100, 100, 8, 10, 4, 2);
        const tiedComparison = raidsAnalytics.compareWithHistoricalAverage(
            tiedRaid,
            historicalAverages,
        );
        expect(tiedComparison).toEqual({
            trend: RaidPerformanceTrend.Similar,
            improvedMetrics: 1,
            worsenedMetrics: 1,
            unchangedMetrics: 1,
            totalMetrics: 3,
            improvedMetricsRate: 1.0 / 3.0,
            worsenedMetricsRate: 1.0 / 3.0,
            unchangedMetricsRate: 1.0 / 3.0,
            isSmallSample: false,
        });
    });

    it('reports Similar performance with zero historical averages', () => {
        const currentRaid = makeRaidStats(1, 0, 0, 0, 0, 0, 0, 0, 0);
        const historicalAverages = makeHistoricalAverages(0.0, 0.0, 0.0);

        const comparison = compareRaidWithHistoricalAverage(currentRaid, historicalAverages);
        expect(comparison).toEqual({
            trend: RaidPerformanceTrend.Similar,
            improvedMetrics: 0,
            worsenedMetrics: 0,
            unchangedMetrics: 3,
            totalMetrics: 3,
            improvedMetricsRate: 0.0,
            worsenedMetricsRate: 0.0,
            unchangedMetricsRate: 1.0,
            isSmallSample: false,
        });
    });

    it('handles zero denominators for current raid without dividing by zero', () => {
        const currentRaid = makeRaidStats(1, 100, 0, 0, 0, 0, 0, 0, 0);
        const historicalAverages = makeHistoricalAverages(10.0, 0.5, 0.2);

        const comparison = compareRaidWithHistoricalAverage(currentRaid, historicalAverages);
        expect(comparison).toEqual({
            trend: RaidPerformanceTrend.Worse,
            improvedMetrics: 1,
            worsenedMetrics: 2,
            unchangedMetrics: 0,
            totalMetrics: 3,
            improvedMetricsRate: 1.0 / 3.0,
            worsenedMetricsRate: 2.0 / 3.0,
            unchangedMetricsRate: 0.0,
            isSmallSample: false,
        });
    });

    it('flags isSmallSample when historical raidsCount is below MIN_RELIABLE_SAMPLE_SIZE (3)', () => {
        expect(MIN_RELIABLE_SAMPLE_SIZE).toBe(3);
        const currentRaid = makeRaidStats(4, 1_200_000, 8, 100, 120, 20, 24, 14, 4);

        expect(
            compareRaidWithHistoricalAverage(
                currentRaid,
                makeHistoricalAverages(12_000, 0.7, 0.16, 1),
            ).isSmallSample,
        ).toBe(true);
        expect(
            compareRaidWithHistoricalAverage(
                currentRaid,
                makeHistoricalAverages(12_000, 0.7, 0.16, 2),
            ).isSmallSample,
        ).toBe(true);
        expect(
            compareRaidWithHistoricalAverage(
                currentRaid,
                makeHistoricalAverages(12_000, 0.7, 0.16, 3),
            ).isSmallSample,
        ).toBe(false);

        const prev = makeRaidStats(1, 1_200_000, 8, 100, 120, 20, 24, 14, 4);
        expect(
            buildRaidComparisonData(currentRaid, [prev]).performanceComparison?.isSmallSample,
        ).toBe(true);
        expect(
            buildRaidComparisonData(currentRaid, [prev, prev]).performanceComparison?.isSmallSample,
        ).toBe(true);
        expect(
            buildRaidComparisonData(currentRaid, [prev, prev, prev]).performanceComparison
                ?.isSmallSample,
        ).toBe(false);
    });

    it('treats deviations within significance thresholds (±3% loot, ±0.02 rates) as unchanged', () => {
        expect(RAID_SIGNIFICANCE_THRESHOLDS).toEqual({
            lootPerUsedAttackRelative: 0.03,
            participantsWithAllAttacksUsedRate: 0.02,
            participantsWithoutAttacksRate: 0.02,
        });

        // Loot ±3% relative to historical average
        const lootThreshold = calculateRaidLootSignificanceThreshold(10_000);
        expect(lootThreshold).toBe(300);
        expect(classifyRaidMetricChange(10_000, 10_300, true, lootThreshold)).toBe(
            RaidMetricChangeDirection.Unchanged,
        );
        expect(classifyRaidMetricChange(10_000, 9_700, true, lootThreshold)).toBe(
            RaidMetricChangeDirection.Unchanged,
        );
        expect(classifyRaidMetricChange(10_000, 10_301, true, lootThreshold)).toBe(
            RaidMetricChangeDirection.Improved,
        );
        expect(classifyRaidMetricChange(10_000, 9_699, true, lootThreshold)).toBe(
            RaidMetricChangeDirection.Worsened,
        );
        // Fractional relative boundary (13_850 * 1.03 = 14_265.5)
        expect(
            classifyRaidMetricChange(
                13_850,
                13_850 * 1.03,
                true,
                calculateRaidLootSignificanceThreshold(13_850),
            ),
        ).toBe(RaidMetricChangeDirection.Unchanged);
        // Zero baseline: 0 -> 0 unchanged, 0 -> positive improved
        expect(
            classifyRaidMetricChange(0, 0, true, calculateRaidLootSignificanceThreshold(0)),
        ).toBe(RaidMetricChangeDirection.Unchanged);
        expect(
            classifyRaidMetricChange(0, 100, true, calculateRaidLootSignificanceThreshold(0)),
        ).toBe(RaidMetricChangeDirection.Improved);

        // Rate ±0.02 boundaries (including binary64 tricky 0.30 -> 0.32)
        expect(classifyRaidMetricChange(0.3, 0.32, true, 0.02)).toBe(
            RaidMetricChangeDirection.Unchanged,
        );
        expect(classifyRaidMetricChange(0.32, 0.3, true, 0.02)).toBe(
            RaidMetricChangeDirection.Unchanged,
        );
        expect(classifyRaidMetricChange(0.3, 0.321, true, 0.02)).toBe(
            RaidMetricChangeDirection.Improved,
        );
        expect(classifyRaidMetricChange(0.3, 0.279, true, 0.02)).toBe(
            RaidMetricChangeDirection.Worsened,
        );

        // Micro-fluctuations across all 3 primary raid metrics => Similar (3 unchanged)
        // Loot/attack: 10_300 vs 10_000 (+3.0% => unchanged)
        // All attacks used rate: 31/50 = 0.62 vs 0.60 (+0.02 => unchanged)
        // Without attacks rate: 11/50 = 0.22 vs 0.20 (+0.02 => unchanged)
        const currentMicro = makeRaidStats(4, 1_030_000, 8, 100, 120, 50, 50, 31, 11);
        const avgMicro = makeHistoricalAverages(10_000, 0.6, 0.2, 3);
        expect(compareRaidWithHistoricalAverage(currentMicro, avgMicro)).toEqual({
            trend: RaidPerformanceTrend.Similar,
            improvedMetrics: 0,
            worsenedMetrics: 0,
            unchangedMetrics: 3,
            totalMetrics: 3,
            improvedMetricsRate: 0.0,
            worsenedMetricsRate: 0.0,
            unchangedMetricsRate: 1.0,
            isSmallSample: false,
        });

        // Just beyond thresholds: loot +3.1% (improved), full rate -2.5 pp (worsened), no-attacks -2.5 pp (improved)
        const currentBeyond = makeRaidStats(4, 1_031_000, 8, 100, 120, 40, 40, 23, 7); // full=0.575 (-0.025), noAtk=0.175 (-0.025)
        expect(compareRaidWithHistoricalAverage(currentBeyond, avgMicro)).toEqual({
            trend: RaidPerformanceTrend.Better,
            improvedMetrics: 2,
            worsenedMetrics: 1,
            unchangedMetrics: 0,
            totalMetrics: 3,
            improvedMetricsRate: 2.0 / 3.0,
            worsenedMetricsRate: 1.0 / 3.0,
            unchangedMetricsRate: 0.0,
            isSmallSample: false,
        });
    });
});
