import { describe, expect, it, vi } from 'vitest';

import {
    buildRaidComparisonData,
    RaidPerformanceTrend,
    type RaidComparisonData,
    type RaidHistoricalAverages,
    type RaidPerformanceComparison,
    type RaidPerformanceTrendValue,
} from '../../src/analytics/index.js';
import type { ClansRepo, RaidRepo } from '../../src/database/index.js';
import { APPLICATION_EVENT_TYPES, type RaidsEndedEvent } from '../../src/events/index.js';
import type { RaidComparisonStats, RaidReference } from '../../src/models/raid.js';
import {
    RaidsComparisonFormatter,
    type ClanNameReader,
    type RaidComparisonReader,
} from '../../src/reports/index.js';
import { expectMatchesGolden } from './goldenHelper.js';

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
    enemyDistrictsDestroyed: number,
    offensiveReward: number,
    defensiveReward: number,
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

function makeCurrentRaid(): RaidComparisonStats {
    return makeRaidStats(86_400, 1_312_000, 9, 96, 120, 20, 24, 13, 4, 12, 1_850, 640);
}

function makePreviousRaid(): RaidComparisonStats {
    return makeRaidStats(1, 1_180_000, 7, 84, 120, 18, 24, 10, 6, 10, 1_720, 590);
}

function makeHistoricalAverages(raidsCount = 3): RaidHistoricalAverages {
    return {
        raidsCount,
        averageLootPerUsedAttack: 13_850.0,
        averageParticipantsWithAllAttacksUsedRate: 10.5 / 18.7,
        averageParticipantsWithoutAttacksRate: 5.3 / 23.7,
        averageAttackUsageRate: 88.9 / 120.0,
        averageActiveParticipants: 18.7,
        averageEligibleParticipants: 23.7,
        averageParticipantsWithAllAttacksUsed: 10.5,
        averageParticipantsWithoutAttacks: 5.3,
        averageUsedAttacks: 88.9,
        averageAvailableAttacks: 120.0,
        averageExternalUsedAttacks: 0.0,
        averageExternalParticipants: 0.0,
        averageTotalLoot: 1_130_000.0,
        averageRaidsCompleted: 7.3,
        averageEnemyDistrictsDestroyed: 9.3,
        averageOffensiveReward: 1_650.0,
        averageDefensiveReward: 560.0,
    };
}

function makePerformance(
    trend: RaidPerformanceTrendValue,
    improvedMetrics = 2,
    worsenedMetrics = 0,
    unchangedMetrics = 1,
    totalMetrics = 3,
    isSmallSample = false,
): RaidPerformanceComparison {
    return {
        trend,
        improvedMetrics,
        worsenedMetrics,
        unchangedMetrics,
        totalMetrics,
        improvedMetricsRate: improvedMetrics / totalMetrics,
        worsenedMetricsRate: worsenedMetrics / totalMetrics,
        unchangedMetricsRate: unchangedMetrics / totalMetrics,
        isSmallSample,
    };
}

function makeComparisonData(
    currentRaid: RaidComparisonStats,
    previousRaid: RaidComparisonStats,
): RaidComparisonData {
    return {
        clanTag: '#2J8PJ9VLG',
        clanName: 'aurus',
        currentRaid,
        previousRaid,
        previousRaidsAverage: null,
        performanceComparison: null,
    };
}

function makeFullComparisonData(): RaidComparisonData {
    return {
        clanTag: '#2J8PJ9VLG',
        clanName: 'aurus',
        currentRaid: makeCurrentRaid(),
        previousRaid: makePreviousRaid(),
        previousRaidsAverage: makeHistoricalAverages(),
        performanceComparison: makePerformance(RaidPerformanceTrend.Better),
    };
}

describe('RaidsComparisonFormatter (golden parity)', () => {
    it('exposes EventType and eventType "raids_comparison"', () => {
        expect(RaidsComparisonFormatter.EventType).toBe('raids_comparison');
        expect(RaidsComparisonFormatter.eventType).toBe('raids_comparison');
    });

    it('returns empty string when there is no previous raid', () => {
        const data = buildRaidComparisonData(makeCurrentRaid(), []);
        expect(RaidsComparisonFormatter.buildReport(data)).toBe('');
    });

    it('matches C++ golden snapshot: 1 previous raid, Better, HTML escaping', () => {
        const currentRaid = makeRaidStats(
            1_710_000_000,
            1_312_000,
            9,
            96,
            120,
            20,
            24,
            13,
            4,
            12,
            1_850,
            640,
        );
        const prevRaid1 = makeRaidStats(
            1_709_395_200,
            1_180_000,
            7,
            84,
            120,
            18,
            24,
            10,
            6,
            10,
            1_720,
            590,
        );
        const data: RaidComparisonData = {
            ...buildRaidComparisonData(currentRaid, [prevRaid1]),
            clanTag: '#<2J8PJ9VLG&>',
            clanName: 'Aurus & <Clan>',
        };

        expectMatchesGolden(
            RaidsComparisonFormatter.buildReport(data),
            'raidsComparison',
            'one-previous-raid-better',
        );
    });

    it('matches C++ golden snapshot: 2 previous raids, Worse', () => {
        const currentRaid = makeRaidStats(
            1_710_000_000,
            960_000,
            6,
            80,
            125,
            17,
            25,
            8,
            8,
            28,
            1_320,
            480,
        );
        const prevRaid1 = makeRaidStats(
            1_709_395_200,
            1_250_000,
            8,
            95,
            120,
            20,
            24,
            14,
            4,
            36,
            1_750,
            610,
        );
        const prevRaid2 = makeRaidStats(
            1_708_790_400,
            1_310_000,
            9,
            100,
            120,
            21,
            24,
            15,
            3,
            39,
            1_820,
            630,
        );
        const data: RaidComparisonData = {
            ...buildRaidComparisonData(currentRaid, [prevRaid1, prevRaid2]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        };

        expectMatchesGolden(
            RaidsComparisonFormatter.buildReport(data),
            'raidsComparison',
            'two-previous-raids-worse',
        );
    });

    it('matches C++ golden snapshot: 3 previous raids, Better (fractional historical averages)', () => {
        expectMatchesGolden(
            RaidsComparisonFormatter.buildReport(makeFullComparisonData()),
            'raidsComparison',
            'three-previous-raids-better',
        );
    });

    it('matches C++ golden snapshot: 4 previous raids (average capped at 3)', () => {
        const currentRaid = makeRaidStats(
            1_710_000_000,
            1_400_000,
            10,
            100,
            120,
            20,
            24,
            15,
            4,
            42,
            1_900,
            660,
        );
        const prevRaid1 = makeRaidStats(
            1_709_395_200,
            1_200_000,
            8,
            90,
            120,
            19,
            24,
            12,
            5,
            35,
            1_700,
            600,
        );
        const prevRaid2 = makeRaidStats(
            1_708_790_400,
            1_150_000,
            7,
            85,
            115,
            18,
            23,
            11,
            5,
            33,
            1_650,
            580,
        );
        const prevRaid3 = makeRaidStats(
            1_708_185_600,
            1_250_000,
            9,
            95,
            125,
            20,
            25,
            13,
            5,
            37,
            1_750,
            620,
        );
        const prevRaid4Excluded = makeRaidStats(
            1_707_580_800,
            100_000,
            1,
            10,
            120,
            2,
            24,
            0,
            22,
            3,
            100,
            50,
        );

        const data: RaidComparisonData = {
            ...buildRaidComparisonData(currentRaid, [
                prevRaid1,
                prevRaid2,
                prevRaid3,
                prevRaid4Excluded,
            ]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        };

        expectMatchesGolden(
            RaidsComparisonFormatter.buildReport(data),
            'raidsComparison',
            'four-previous-raids-capped-at-three',
        );
    });

    it('matches C++ golden snapshot: 3 previous raids, Similar tie (1v1v1)', () => {
        const currentRaid = makeRaidStats(
            1_710_000_000,
            1_500_000,
            8,
            100,
            120,
            20,
            24,
            10,
            6,
            35,
            1_750,
            600,
        );
        const prevRaid1 = makeRaidStats(
            1_709_395_200,
            1_200_000,
            8,
            100,
            120,
            20,
            24,
            12,
            6,
            34,
            1_700,
            600,
        );
        const prevRaid2 = makeRaidStats(
            1_708_790_400,
            1_200_000,
            8,
            100,
            120,
            20,
            24,
            12,
            6,
            36,
            1_800,
            600,
        );
        const prevRaid3 = makeRaidStats(
            1_708_185_600,
            1_200_000,
            8,
            100,
            120,
            20,
            24,
            12,
            6,
            35,
            1_750,
            600,
        );

        const data: RaidComparisonData = {
            ...buildRaidComparisonData(currentRaid, [prevRaid1, prevRaid2, prevRaid3]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        };

        expectMatchesGolden(
            RaidsComparisonFormatter.buildReport(data),
            'raidsComparison',
            'three-previous-raids-similar-tie',
        );
    });

    it('matches C++ golden snapshot: zero attacks and zero participants', () => {
        const emptyRaid = makeRaidStats(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        const data: RaidComparisonData = {
            ...buildRaidComparisonData(emptyRaid, [emptyRaid]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        };

        expectMatchesGolden(
            RaidsComparisonFormatter.buildReport(data),
            'raidsComparison',
            'zero-attacks-and-zero-participants',
        );
    });

    it('matches C++ golden snapshot: all metrics equal (Similar)', () => {
        const raid = makeRaidStats(
            1_710_000_000,
            1_200_000,
            8,
            96,
            120,
            20,
            24,
            12,
            4,
            34,
            1_680,
            590,
        );
        const data: RaidComparisonData = {
            ...buildRaidComparisonData(raid, [raid]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        };

        expectMatchesGolden(
            RaidsComparisonFormatter.buildReport(data),
            'raidsComparison',
            'all-metrics-equal',
        );
    });

    it('formats RaidsEndedEvent via readers idempotently and requests limit=3', () => {
        const currentRef: RaidReference = { raidId: 10 };
        const prevRef: RaidReference = { raidId: 9 };
        const raidStats = makeRaidStats(
            1_710_000_000,
            1_200_000,
            8,
            96,
            120,
            20,
            24,
            12,
            4,
            34,
            1_680,
            590,
        );

        const getClanNameByTag = vi.fn(() => 'aurus');
        const getPreviousRaids = vi.fn(() => [prevRef]);
        const getRaidComparisonStats = vi.fn(() => raidStats);

        const clansReader: ClanNameReader = { getClanNameByTag };
        const raidReader: RaidComparisonReader = {
            getRaidComparisonStats,
            getPreviousRaids,
        };

        const formatter = new RaidsComparisonFormatter(clansReader, raidReader);
        const event: RaidsEndedEvent = {
            type: APPLICATION_EVENT_TYPES.raidsEnded,
            clanTag: '#2J8PJ9VLG',
            raidReference: currentRef,
        };

        const first = formatter.format(event);
        const second = formatter.format(event);

        expect(getPreviousRaids).toHaveBeenCalledWith(currentRef, 3);
        expect(first).toBe(second);
        expectMatchesGolden(first, 'raidsComparison', 'all-metrics-equal');
    });

    it('formats historical average count with correct Russian declension (1, 2, 3, 5, 11)', () => {
        const cases = [
            {
                count: 1,
                expectedLabel: '📉 <b>СРАВНЕНИЕ СО СРЕДНИМ ЗА 1 ПРЕДЫДУЩИЙ РЕЙД</b>\n',
                expectedPeriod: 'за последний рейд',
            },
            {
                count: 2,
                expectedLabel: '📉 <b>СРАВНЕНИЕ СО СРЕДНИМ ЗА 2 ПРЕДЫДУЩИХ РЕЙДА</b>\n',
                expectedPeriod: 'за последние 2 рейда',
            },
            {
                count: 3,
                expectedLabel: '📉 <b>СРАВНЕНИЕ СО СРЕДНИМ ЗА 3 ПРЕДЫДУЩИХ РЕЙДА</b>\n',
                expectedPeriod: 'за последние 3 рейда',
            },
            {
                count: 5,
                expectedLabel: '📉 <b>СРАВНЕНИЕ СО СРЕДНИМ ЗА 5 ПРЕДЫДУЩИХ РЕЙДОВ</b>\n',
                expectedPeriod: 'за последние 5 рейдов',
            },
            {
                count: 11,
                expectedLabel: '📉 <b>СРАВНЕНИЕ СО СРЕДНИМ ЗА 11 ПРЕДЫДУЩИХ РЕЙДОВ</b>\n',
                expectedPeriod: 'за последние 11 рейдов',
            },
        ] as const;

        for (const testCase of cases) {
            const comparisonData: RaidComparisonData = {
                ...makeFullComparisonData(),
                previousRaidsAverage: makeHistoricalAverages(testCase.count),
            };

            const report = RaidsComparisonFormatter.buildReport(comparisonData);
            expect(report).toContain(testCase.expectedLabel);
            expect(report).toContain(`✅ Динамика лучше среднего ${testCase.expectedPeriod}\n`);
            if (testCase.count < 3) {
                expect(report).toContain(
                    `ℹ️ Малая выборка: в истории меньше 3 завершённых рейдов (${String(testCase.count)} из 3), оценка предварительная.`,
                );
            } else {
                expect(report).not.toContain('Малая выборка');
            }
        }
    });

    it('omits historical comparison and performance when previousRaidsAverage or performanceComparison is missing', () => {
        const withoutAverages = makeComparisonData(makeCurrentRaid(), makePreviousRaid());
        const reportWithoutAverages = RaidsComparisonFormatter.buildReport(withoutAverages);

        expect(reportWithoutAverages).not.toContain('📉 <b>СРАВНЕНИЕ СО СРЕДНИМ');
        expect(reportWithoutAverages).not.toContain('Итог по ');
        expect(reportWithoutAverages.endsWith('\n')).toBe(false);

        const withoutPerformance: RaidComparisonData = {
            ...makeFullComparisonData(),
            performanceComparison: null,
        };
        const reportWithoutPerformance = RaidsComparisonFormatter.buildReport(withoutPerformance);
        expect(reportWithoutPerformance).toContain(
            '📉 <b>СРАВНЕНИЕ СО СРЕДНИМ ЗА 3 ПРЕДЫДУЩИХ РЕЙДА</b>',
        );
        expect(reportWithoutPerformance).not.toContain('Динамика ');
        expect(reportWithoutPerformance).not.toContain('Итог по ');
    });

    it('does not produce negative incomplete participant count when participantsWithAllAttacksUsed exceeds activeParticipants', () => {
        const currentRaid: RaidComparisonStats = {
            ...makeCurrentRaid(),
            activeParticipants: 3,
            participantsWithAllAttacksUsed: 5,
        };
        const previousRaid: RaidComparisonStats = {
            ...makePreviousRaid(),
            activeParticipants: 3,
            participantsWithAllAttacksUsed: 2,
        };

        const report = RaidsComparisonFormatter.buildReport(
            makeComparisonData(currentRaid, previousRaid),
        );

        expect(report).toContain(
            'Использовали не все атаки\n' +
                '(среди активных участников):\n' +
                '33.3% → 0.0% (−33.3 п.п.; 1/3 → 0/3; ✅ лучше)',
        );
    });

    it('formats integral and fractional historical averages accurately', () => {
        const comparisonData: RaidComparisonData = {
            ...makeFullComparisonData(),
            currentRaid: {
                ...makeCurrentRaid(),
                totalLoot: 1_234_568,
                raidsCompleted: 8,
                enemyDistrictsDestroyed: 10,
                offensiveReward: 2_345,
                defensiveReward: 0,
            },
            previousRaidsAverage: {
                ...makeHistoricalAverages(),
                averageTotalLoot: 1_234_567.0,
                averageRaidsCompleted: 7.0,
                averageEnemyDistrictsDestroyed: 9.5,
                averageOffensiveReward: 1_234.0,
                averageDefensiveReward: 0.0,
                averageParticipantsWithAllAttacksUsed: 10.0,
                averageActiveParticipants: 20.0,
                averageParticipantsWithoutAttacks: 4.0,
                averageEligibleParticipants: 24.0,
                averageParticipantsWithAllAttacksUsedRate: 0.5,
            },
        };

        const report = RaidsComparisonFormatter.buildReport(comparisonData);
        expect(report).toContain(
            'Полностью использовали доступные атаки\n' +
                '(среди активных участников):\n' +
                '50.0% → 65.0% (+15.0 п.п.; 10/20 → 13/20; ✅ лучше)',
        );
        expect(report).toContain('Заработано золота:\n1 234 567 → 1 234 568 (+1)');
        expect(report).toContain('Завершено рейдов:\n7 → 8 (+1.0)');
        expect(report).toContain('Уничтожено районов:\n9.5 → 10 (+0.5)');
        expect(report).toContain('Награда за нападение:\n1 234 → 2 345 (+1 111)');
        expect(report).toContain('Награда за оборону:\n0 → 0 (0)');
    });

    it('matches golden snapshot: leaver and guest attacks shown in separate context line without >100% shares', () => {
        // Current raid: 4 eligible members (3 active, 2 full, 1 no attacks, 18/21 attacks)
        // + 1 leaver (5 attacks) + 1 guest (6 attacks) => externalUsedAttacks = 11, externalParticipants = 2
        // Total loot (full from CoC API) = 147_000 across 18 + 11 = 29 attacks => 5 069 gold/attack
        const currentRaid = makeRaidStats(
            1_710_000_000,
            147_000,
            6,
            18,
            21,
            3,
            4,
            2,
            1,
            24,
            1_150,
            320,
            11,
            2,
        );
        // Previous raid 1: 4 eligible members, 0 external attacks
        const prevRaid1 = makeRaidStats(
            1_709_395_200,
            100_000,
            5,
            20,
            20,
            4,
            4,
            4,
            0,
            20,
            1_000,
            280,
            0,
            0,
        );
        // Previous raid 2: 4 eligible members + 1 leaver (5 attacks)
        const prevRaid2 = makeRaidStats(
            1_708_790_400,
            112_500,
            5,
            15,
            20,
            3,
            4,
            2,
            1,
            21,
            1_050,
            290,
            5,
            1,
        );

        const data: RaidComparisonData = {
            ...buildRaidComparisonData(currentRaid, [prevRaid1, prevRaid2]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        };

        const report = RaidsComparisonFormatter.buildReport(data);
        expectMatchesGolden(report, 'raidsComparison', 'external-leaver-and-guest-context');

        // Invariant: no percentage anywhere in the report exceeds 100.0%
        const percentageMatches = [...report.matchAll(/(\d+(?:\.\d+)?)%/g)];
        expect(percentageMatches.length).toBeGreaterThan(0);
        for (const match of percentageMatches) {
            expect(Number(match[1])).toBeLessThanOrEqual(100.0);
        }
    });

    it('omits external attacks context line when absent and shows it only in sections with external attacks', () => {
        const currentNoExternal = makeRaidStats(
            1_710_000_000,
            100_000,
            5,
            20,
            20,
            4,
            4,
            4,
            0,
            20,
            1_000,
            280,
            0,
            0,
        );
        const prev1NoExternal = makeRaidStats(
            1_709_395_200,
            95_000,
            5,
            18,
            20,
            4,
            4,
            3,
            0,
            19,
            980,
            270,
            0,
            0,
        );
        const prev2WithExternal = makeRaidStats(
            1_708_790_400,
            110_000,
            5,
            15,
            20,
            3,
            4,
            2,
            1,
            20,
            1_020,
            275,
            5,
            1,
        );

        // No external attacks anywhere => line completely absent
        const cleanReport = RaidsComparisonFormatter.buildReport({
            ...buildRaidComparisonData(currentNoExternal, [prev1NoExternal]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        });
        expect(cleanReport).not.toContain('Атаки вне основного состава');

        // External attacks only in older historical raid (prev2) => absent in previous-raid section, present in historical section
        const historicalOnlyReport = RaidsComparisonFormatter.buildReport({
            ...buildRaidComparisonData(currentNoExternal, [prev1NoExternal, prev2WithExternal]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        });
        const [previousSection, historicalSection] = historicalOnlyReport.split(
            '📉 <b>СРАВНЕНИЕ СО СРЕДНИМ',
        );
        expect(previousSection).not.toContain('Атаки вне основного состава');
        expect(historicalSection).toContain(
            'ℹ️ Атаки вне основного состава (не входят в доли): 2.5 → 0 (игроков: 0.5 → 0)',
        );
    });

    it('accepts ClansRepo and RaidRepo structurally as readers', () => {
        const assertClansAssignable = (repo: ClansRepo): ClanNameReader => repo;
        const assertRaidAssignable = (repo: RaidRepo): RaidComparisonReader => repo;
        expect(typeof assertClansAssignable).toBe('function');
        expect(typeof assertRaidAssignable).toBe('function');
    });

    it('formats raid dates in custom timezone offsets (UTC-5, UTC+0, UTC+14) including day rollover', () => {
        // 2024-03-09 22:00:00 UTC -> 09.03.2024 in UTC-5/UTC+0, 10.03.2024 in UTC+3/UTC+14
        const currentRaid = makeRaidStats(
            1_710_021_600,
            1_300_000,
            8,
            96,
            120,
            20,
            24,
            12,
            4,
            34,
            1_680,
            590,
        );
        // 2024-03-02 01:00:00 UTC -> 01.03.2024 in UTC-5, 02.03.2024 in UTC+0/UTC+3/UTC+14
        const previousRaid = makeRaidStats(
            1_709_341_200,
            1_200_000,
            8,
            96,
            120,
            20,
            24,
            12,
            4,
            34,
            1_680,
            590,
        );
        const data = makeComparisonData(currentRaid, previousRaid);

        const utcMinus5 = RaidsComparisonFormatter.buildReport(data, -5);
        expect(utcMinus5).toContain(
            'Последний рейд: 09.03.2024 (UTC-5)\nПредыдущий рейд: 01.03.2024 (UTC-5)',
        );

        const utcZero = RaidsComparisonFormatter.buildReport(data, 0);
        expect(utcZero).toContain(
            'Последний рейд: 09.03.2024 (UTC+0)\nПредыдущий рейд: 02.03.2024 (UTC+0)',
        );

        const utcPlus14 = RaidsComparisonFormatter.buildReport(data, 14);
        expect(utcPlus14).toContain(
            'Последний рейд: 10.03.2024 (UTC+14)\nПредыдущий рейд: 02.03.2024 (UTC+14)',
        );
    });

    it('matches golden snapshot: micro-fluctuations within significance thresholds stay unchanged with no small-sample warning for 3 raids', () => {
        const makeBaselineRaid = (startTime: number): RaidComparisonStats =>
            makeRaidStats(startTime, 1_000_000, 8, 100, 120, 40, 50, 24, 10, 35, 1_700, 600);

        const currentRaid = makeRaidStats(
            1_710_000_000,
            1_019_700,
            8,
            99,
            120,
            41,
            50,
            25,
            9,
            36,
            1_720,
            610,
        );
        const prev1 = makeBaselineRaid(1_709_395_200);
        const prev2 = makeBaselineRaid(1_708_790_400);
        const prev3 = makeBaselineRaid(1_708_185_600);

        const report3 = RaidsComparisonFormatter.buildReport({
            ...buildRaidComparisonData(currentRaid, [prev1, prev2, prev3]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        });
        expect(report3).not.toContain('Малая выборка');
        expectMatchesGolden(report3, 'raidsComparison', 'micro-fluctuations-within-thresholds');

        // Verify small-sample warning boundary for 1 and 2 previous raids
        const report1 = RaidsComparisonFormatter.buildReport({
            ...buildRaidComparisonData(currentRaid, [prev1]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        });
        expect(report1).toContain(
            'ℹ️ Малая выборка: в истории меньше 3 завершённых рейдов (1 из 3), оценка предварительная.',
        );

        const report2 = RaidsComparisonFormatter.buildReport({
            ...buildRaidComparisonData(currentRaid, [prev1, prev2]),
            clanTag: '#2J8PJ9VLG',
            clanName: 'aurus',
        });
        expect(report2).toContain(
            'ℹ️ Малая выборка: в истории меньше 3 завершённых рейдов (2 из 3), оценка предварительная.',
        );
    });

    it('renders coverage gap notes for incomplete raids and overlapping sync outages without altering clean output', () => {
        const base = makeFullComparisonData();
        const cleanReport = RaidsComparisonFormatter.buildReport(base);
        const zeroGapReport = RaidsComparisonFormatter.buildReport({
            ...base,
            coverageGap: { skippedIncompleteCount: 0, overlappingOutagesCount: 0 },
        });
        expect(zeroGapReport).toBe(cleanReport);
        expect(cleanReport).not.toContain('Неполное покрытие истории');

        const incompleteOnly = RaidsComparisonFormatter.buildReport({
            ...base,
            coverageGap: { skippedIncompleteCount: 1, overlappingOutagesCount: 0 },
        });
        expect(incompleteOnly).toContain(
            'ℹ️ Неполное покрытие истории: в периоде пропущен 1 неполный рейд (исключён из расчёта).',
        );

        const outagesOnly = RaidsComparisonFormatter.buildReport({
            ...base,
            coverageGap: { skippedIncompleteCount: 0, overlappingOutagesCount: 5 },
        });
        expect(outagesOnly).toContain(
            'ℹ️ Неполное покрытие истории: за период зафиксировано 5 сбоев синхронизации рейдов, часть рейдов могла не попасть в расчёт.',
        );

        const combined = RaidsComparisonFormatter.buildReport({
            ...base,
            coverageGap: { skippedIncompleteCount: 2, overlappingOutagesCount: 2 },
        });
        expect(combined).toContain(
            'ℹ️ Неполное покрытие истории: в периоде пропущены 2 неполных рейда (исключены из расчёта); за период зафиксированы 2 сбоя синхронизации рейдов, часть рейдов могла не попасть в расчёт.',
        );
    });
});
