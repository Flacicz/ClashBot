import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseError } from '../../src/common/errors.js';
import {
    ClanType,
    ClanwarOutcome,
    ClanwarRepo,
    ClanwarsLeagueRepo,
    Database,
    MigratorManager,
    TransactionManager,
    WarTypes,
    calculateClanwarOutcome,
    type Clanwar,
    type ClanwarAttack,
    type ClanwarClan,
    type ClanwarMember,
} from '../../src/database/index.js';
import * as clanwarRepoModule from '../../src/database/repos/clanwarRepo.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');

function createMigratedDb(): {
    db: Database;
    transactions: TransactionManager;
    repo: ClanwarRepo;
} {
    const db = new Database(':memory:');
    const transactions = new TransactionManager(db);
    const migrator = new MigratorManager(db, transactions);
    migrator.migrate(REAL_MIGRATIONS_PATH);
    db.exec(`
        INSERT INTO clans(tag, name) VALUES
            ('#HOME', 'Home Clan'),
            ('#OTHER', 'Other Clan');
    `);
    return { db, transactions, repo: new ClanwarRepo(db) };
}

function rowCount(db: Database, tableName: string): number {
    const row = db.connection
        .prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM ${tableName};`)
        .get();
    return row?.count ?? 0;
}

function makeWar(overrides: Partial<Clanwar> = {}): Clanwar {
    return {
        warUID: 'war-1',
        clanTag: '#HOME',
        state: 'inWar',
        warType: WarTypes.Regular,
        teamSize: 3,
        attacksPerMember: 2,
        preparationStartTime: 1_700_000_000,
        startTime: 1_700_086_400,
        endTime: 1_700_172_800,
        seasonId: null,
        roundNumber: null,
        ...overrides,
    };
}

function makeHomeClan(overrides: Partial<ClanwarClan> = {}): ClanwarClan {
    return {
        side: ClanType.Home,
        clanTag: '#HOME',
        clanName: 'Home Clan',
        clanLevel: 15,
        attacksCount: 3,
        stars: 7,
        destructionPercentage: 84.5,
        ...overrides,
    };
}

function makeOpponentClan(overrides: Partial<ClanwarClan> = {}): ClanwarClan {
    return {
        side: ClanType.Opponent,
        clanTag: '#OPP',
        clanName: 'Opponent Clan',
        clanLevel: 14,
        attacksCount: 2,
        stars: 5,
        destructionPercentage: 70.25,
        ...overrides,
    };
}

describe('calculateClanwarOutcome', () => {
    it('determines victory, defeat, and draw using stars and destruction tie-breaker', () => {
        expect(calculateClanwarOutcome(30, 29, 80.0, 99.0)).toBe(ClanwarOutcome.Victory);
        expect(calculateClanwarOutcome(28, 29, 99.0, 80.0)).toBe(ClanwarOutcome.Defeat);
        expect(calculateClanwarOutcome(29, 29, 91.5, 91.0)).toBe(ClanwarOutcome.Victory);
        expect(calculateClanwarOutcome(29, 29, 90.0, 91.0)).toBe(ClanwarOutcome.Defeat);
        expect(calculateClanwarOutcome(29, 29, 91.0, 91.0)).toBe(ClanwarOutcome.Draw);
    });
});

describe('ClanwarRepo', () => {
    const openDatabases: Database[] = [];

    function setup(): {
        db: Database;
        transactions: TransactionManager;
        repo: ClanwarRepo;
    } {
        const ctx = createMigratedDb();
        openDatabases.push(ctx.db);
        return ctx;
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
    });

    it('saves complete clanwar data and computes overview, attack stats, best attacks, and report data', () => {
        const { db, repo } = setup();

        // Sparse map positions (2, 5, 9 vs 4, 8, 12) verify normalization to 1, 2, 3.
        const homeMembers: ClanwarMember[] = [
            {
                clanTag: '#HOME',
                playerTag: '#H1',
                playerName: 'Alice',
                townhallLevel: 16,
                mapPosition: 2,
            },
            {
                clanTag: '#HOME',
                playerTag: '#H2',
                playerName: 'Bob',
                townhallLevel: 15,
                mapPosition: 5,
            },
            {
                clanTag: '#HOME',
                playerTag: '#H3',
                playerName: 'Charlie',
                townhallLevel: 14,
                mapPosition: 9,
            },
        ];

        const opponentMembers: ClanwarMember[] = [
            {
                clanTag: '#OPP',
                playerTag: '#O1',
                playerName: 'OppOne',
                townhallLevel: 16,
                mapPosition: 4,
            },
            {
                clanTag: '#OPP',
                playerTag: '#O2',
                playerName: 'OppTwo',
                townhallLevel: 15,
                mapPosition: 8,
            },
            {
                clanTag: '#OPP',
                playerTag: '#O3',
                playerName: 'OppThree',
                townhallLevel: 14,
                mapPosition: 12,
            },
        ];

        const attacks: ClanwarAttack[] = [
            // Alice (#H1, norm pos 1) attacks mirror (#O1, norm pos 1) -> 3 stars 100%
            {
                attackerTag: '#H1',
                defenderTag: '#O1',
                attackerClanTag: '#HOME',
                defenderClanTag: '#OPP',
                attackerPosition: 2,
                defenderPosition: 4,
                stars: 3,
                destructionPercentage: 100,
                orderNum: 1,
                duration: 120,
            },
            // Alice (#H1, norm pos 1) second attack on #O2 (norm pos 2) -> 2 stars 85%
            {
                attackerTag: '#H1',
                defenderTag: '#O2',
                attackerClanTag: '#HOME',
                defenderClanTag: '#OPP',
                attackerPosition: 2,
                defenderPosition: 8,
                stars: 2,
                destructionPercentage: 85,
                orderNum: 2,
                duration: 140,
            },
            // Bob (#H2, norm pos 2) first attack NOT on mirror (#O3, norm pos 3) -> 3 stars 100%
            {
                attackerTag: '#H2',
                defenderTag: '#O3',
                attackerClanTag: '#HOME',
                defenderClanTag: '#OPP',
                attackerPosition: 5,
                defenderPosition: 12,
                stars: 3,
                destructionPercentage: 100,
                orderNum: 3,
                duration: 110,
            },
            // Opponent attack (must be excluded from home stats, slackers, best attacks)
            {
                attackerTag: '#O1',
                defenderTag: '#H1',
                attackerClanTag: '#OPP',
                defenderClanTag: '#HOME',
                attackerPosition: 4,
                defenderPosition: 2,
                stars: 3,
                destructionPercentage: 100,
                orderNum: 4,
                duration: 130,
            },
        ];

        const ref = repo.saveCompleteClanwarData(
            makeWar({ state: 'warEnded' }),
            { home: makeHomeClan(), opponent: makeOpponentClan() },
            attacks,
            { home: homeMembers, opponent: opponentMembers },
        );

        expect(ref.clanTag).toBe('#HOME');
        expect(ref.warId).toBeGreaterThan(0);
        expect(ref.homeClanId).toBeGreaterThan(0);
        expect(ref.opponentClanId).toBeGreaterThan(0);
        expect(ref.homeClanId).not.toBe(ref.opponentClanId);

        expect(rowCount(db, 'wars')).toBe(1);
        expect(rowCount(db, 'war_clans')).toBe(2);
        expect(rowCount(db, 'war_members')).toBe(6);
        expect(rowCount(db, 'attacks')).toBe(4);

        const overviews = repo.getClanwarOverviews(ref);
        expect(overviews).toEqual({
            home: {
                clanTag: '#HOME',
                clanName: 'Home Clan',
                stars: 7,
                destructionPercentage: 84.5,
            },
            opponent: {
                clanTag: '#OPP',
                clanName: 'Opponent Clan',
                stars: 5,
                destructionPercentage: 70.25,
            },
        });

        const attackStats = repo.getClanwarAttackStats(ref);
        expect(attackStats.attacksUsed).toBe(3);
        expect(attackStats.maxAttacks).toBe(6);
        expect(attackStats.teamSize).toBe(3);
        expect(attackStats.totalAttackStars).toBe(8);
        expect(attackStats.averageStars).toBeCloseTo(8 / 3, 6);
        expect(attackStats.averageDestruction).toBeCloseTo(285 / 3, 6);
        expect(attackStats.threeStarAttacks).toBe(2);
        expect(attackStats.twoStarAttacks).toBe(1);
        expect(attackStats.oneStarAttacks).toBe(0);
        expect(attackStats.zeroStarAttacks).toBe(0);

        const bestAttacks = repo.getBestAttacks(ref);
        expect(bestAttacks).toEqual([
            {
                attackerTag: '#H1',
                attackerName: 'Alice',
                stars: 3,
                destructionPercentage: 100,
                attackerPosition: 1,
                defenderPosition: 1,
            },
            {
                attackerTag: '#H2',
                attackerName: 'Bob',
                stars: 3,
                destructionPercentage: 100,
                attackerPosition: 2,
                defenderPosition: 3,
            },
            {
                attackerTag: '#H1',
                attackerName: 'Alice',
                stars: 2,
                destructionPercentage: 85,
                attackerPosition: 1,
                defenderPosition: 2,
            },
        ]);

        expect(repo.getSlackersWithNoAttacks(ref)).toEqual([
            { playerTag: '#H3', playerName: 'Charlie' },
        ]);
        expect(repo.getSlackersWithOneAttack(ref)).toEqual([
            { playerTag: '#H2', playerName: 'Bob' },
        ]);
        expect(repo.getPlayersWithFirstAttackNotOnMirror(ref)).toEqual([
            {
                attackerTag: '#H2',
                attackerName: 'Bob',
                attackerPosition: 2,
                defenderPosition: 3,
            },
        ]);

        expect(repo.getClanwarDisciplineStats(ref)).toEqual({
            playersWithoutAttacks: 1,
            playersWithOneAttack: 1,
            firstAttacksNotOnMirror: 1,
        });

        const warStats = repo.getClanwarStats(ref);
        expect(warStats.result).toBe(ClanwarOutcome.Victory);
        expect(warStats.homeStars).toBe(7);
        expect(warStats.opponentStars).toBe(5);
        expect(warStats.homeDestruction).toBe(84.5);
        expect(warStats.opponentDestruction).toBe(70.25);
        expect(warStats.attacksUsed).toBe(3);
        expect(warStats.maxAttacks).toBe(6);
        expect(warStats.disciplineStats).toEqual({
            playersWithoutAttacks: 1,
            playersWithOneAttack: 1,
            firstAttacksNotOnMirror: 1,
        });
        expect(warStats.homeClanTag).toBe('#HOME');
        expect(warStats.opponentClanTag).toBe('#OPP');

        expect(repo.getHomeMemberTags(ref).sort()).toEqual(['#H1', '#H2', '#H3']);
        expect(repo.getHomeClanwarAttackResults(ref)).toEqual([
            { playerTag: '#H1', stars: 3, destructionPercentage: 100 },
            { playerTag: '#H1', stars: 2, destructionPercentage: 85 },
            { playerTag: '#H2', stars: 3, destructionPercentage: 100 },
        ]);

        const reportData = repo.getClanwarResultReportData(ref);
        expect(reportData.home).toEqual(overviews.home);
        expect(reportData.opponent).toEqual(overviews.opponent);
        expect(reportData.attackStats).toEqual(attackStats);
        expect(reportData.bestAttacks).toEqual(bestAttacks);

        const roundDetails = repo.getWarRoundDetails(ref);
        expect(roundDetails).toEqual(reportData);
    });

    it('handles zero attacks without division by zero and counts 0-star and 1-star attacks', () => {
        const { repo } = setup();

        const ref = repo.saveCompleteClanwarData(
            makeWar({ warUID: 'war-zero-attacks', teamSize: 2, attacksPerMember: 2 }),
            {
                home: makeHomeClan({ stars: 0, destructionPercentage: 0, attacksCount: 0 }),
                opponent: makeOpponentClan({ stars: 0, destructionPercentage: 0, attacksCount: 0 }),
            },
            [],
            {
                home: [
                    {
                        clanTag: '#HOME',
                        playerTag: '#H1',
                        playerName: 'Alice',
                        townhallLevel: 15,
                        mapPosition: 1,
                    },
                    {
                        clanTag: '#HOME',
                        playerTag: '#H2',
                        playerName: 'Bob',
                        townhallLevel: 15,
                        mapPosition: 2,
                    },
                ],
                opponent: [
                    {
                        clanTag: '#OPP',
                        playerTag: '#O1',
                        playerName: 'Opp1',
                        townhallLevel: 15,
                        mapPosition: 1,
                    },
                ],
            },
        );

        const emptyStats = repo.getClanwarAttackStats(ref);
        expect(emptyStats).toEqual({
            attacksUsed: 0,
            maxAttacks: 4,
            teamSize: 2,
            totalAttackStars: 0,
            averageStars: 0,
            averageDestruction: 0,
            threeStarAttacks: 0,
            twoStarAttacks: 0,
            oneStarAttacks: 0,
            zeroStarAttacks: 0,
        });
        expect(repo.getBestAttacks(ref)).toEqual([]);
        expect(repo.getClanwarStats(ref).result).toBe(ClanwarOutcome.Draw);

        // Add 0-star and 1-star attacks and verify distribution.
        repo.saveClanwarAttacks(ref, [
            {
                attackerTag: '#H1',
                defenderTag: '#O1',
                attackerClanTag: '#HOME',
                defenderClanTag: '#OPP',
                attackerPosition: 1,
                defenderPosition: 1,
                stars: 0,
                destructionPercentage: 42,
                orderNum: 1,
                duration: 90,
            },
            {
                attackerTag: '#H2',
                defenderTag: '#O1',
                attackerClanTag: '#HOME',
                defenderClanTag: '#OPP',
                attackerPosition: 2,
                defenderPosition: 1,
                stars: 1,
                destructionPercentage: 55,
                orderNum: 2,
                duration: 100,
            },
        ]);

        const updatedStats = repo.getClanwarAttackStats(ref);
        expect(updatedStats.attacksUsed).toBe(2);
        expect(updatedStats.oneStarAttacks).toBe(1);
        expect(updatedStats.zeroStarAttacks).toBe(1);
        expect(updatedStats.averageStars).toBeCloseTo(0.5, 6);
        expect(updatedStats.averageDestruction).toBeCloseTo(48.5, 6);
    });

    it('replaces side roster on non-empty update and preserves existing roster on empty update', () => {
        const { db, repo } = setup();

        const initialHome: ClanwarMember[] = [
            {
                clanTag: '#HOME',
                playerTag: '#H1',
                playerName: 'OldAlice',
                townhallLevel: 15,
                mapPosition: 1,
            },
            {
                clanTag: '#HOME',
                playerTag: '#H2',
                playerName: 'RemovedBob',
                townhallLevel: 14,
                mapPosition: 2,
            },
        ];
        const initialOpp: ClanwarMember[] = [
            {
                clanTag: '#OPP',
                playerTag: '#O1',
                playerName: 'OppOne',
                townhallLevel: 15,
                mapPosition: 1,
            },
        ];

        const ref = repo.saveCompleteClanwarData(
            makeWar({ warUID: 'war-roster-replace' }),
            { home: makeHomeClan(), opponent: makeOpponentClan() },
            [],
            { home: initialHome, opponent: initialOpp },
        );

        // Non-empty update for home side replaces #H2 with #H3 and updates #H1 without touching #O1.
        repo.replaceClanwarMembers(ref, [
            {
                clanTag: '#HOME',
                playerTag: '#H1',
                playerName: 'NewAlice',
                townhallLevel: 16,
                mapPosition: 1,
            },
            {
                clanTag: '#HOME',
                playerTag: '#H3',
                playerName: 'NewCharlie',
                townhallLevel: 15,
                mapPosition: 2,
            },
        ]);

        expect(repo.getHomeMemberTags(ref).sort()).toEqual(['#H1', '#H3']);
        expect(rowCount(db, 'war_members')).toBe(3); // 2 home + 1 opponent

        // Unexpectedly empty member list must NOT delete already saved roster.
        repo.replaceClanwarMembers(ref, []);
        expect(repo.getHomeMemberTags(ref).sort()).toEqual(['#H1', '#H3']);
        expect(rowCount(db, 'war_members')).toBe(3);
    });

    it('is idempotent when re-saving the same war_uid with updated state, clan totals, and attacks', () => {
        const { db, repo } = setup();

        const war = makeWar({ warUID: 'war-idem', state: 'inWar' });
        const home = makeHomeClan({ stars: 3, destructionPercentage: 40.0, attacksCount: 1 });
        const opp = makeOpponentClan({ stars: 2, destructionPercentage: 35.0, attacksCount: 1 });
        const attack: ClanwarAttack = {
            attackerTag: '#H1',
            defenderTag: '#O1',
            attackerClanTag: '#HOME',
            defenderClanTag: '#OPP',
            attackerPosition: 1,
            defenderPosition: 1,
            stars: 2,
            destructionPercentage: 75,
            orderNum: 1,
            duration: 95,
        };
        const homeMembers: ClanwarMember[] = [
            {
                clanTag: '#HOME',
                playerTag: '#H1',
                playerName: 'Alice',
                townhallLevel: 16,
                mapPosition: 1,
            },
        ];
        const oppMembers: ClanwarMember[] = [
            {
                clanTag: '#OPP',
                playerTag: '#O1',
                playerName: 'Opp1',
                townhallLevel: 16,
                mapPosition: 1,
            },
        ];

        const firstRef = repo.saveCompleteClanwarData(war, { home, opponent: opp }, [attack], {
            home: homeMembers,
            opponent: oppMembers,
        });

        const secondRef = repo.saveCompleteClanwarData(
            { ...war, state: 'warEnded' },
            {
                home: { ...home, stars: 6, destructionPercentage: 92.5, attacksCount: 2 },
                opponent: { ...opp, stars: 4, destructionPercentage: 66.0, attacksCount: 2 },
            },
            [{ ...attack, stars: 3, destructionPercentage: 100, duration: 120 }],
            { home: homeMembers, opponent: oppMembers },
        );

        expect(secondRef).toEqual(firstRef);
        expect(rowCount(db, 'wars')).toBe(1);
        expect(rowCount(db, 'war_clans')).toBe(2);
        expect(rowCount(db, 'war_members')).toBe(2);
        expect(rowCount(db, 'attacks')).toBe(1);

        const stateRow = db.connection
            .prepare<[number], { state: string }>('SELECT state FROM wars WHERE war_id = ?;')
            .get(firstRef.warId);
        expect(stateRow?.state).toBe('warEnded');

        const overviews = repo.getClanwarOverviews(secondRef);
        expect(overviews.home.stars).toBe(6);
        expect(overviews.home.destructionPercentage).toBe(92.5);
        expect(overviews.opponent.stars).toBe(4);

        expect(repo.getHomeClanwarAttackResults(secondRef)).toEqual([
            { playerTag: '#H1', stars: 3, destructionPercentage: 100 },
        ]);
    });

    it('returns previous regular wars ordered by preparation_start_time DESC and excludes CWL, other clans, and future wars', () => {
        const { db, repo } = setup();

        const seasonRow = db.connection
            .prepare<[], { cwl_season_id: number }>(
                "INSERT INTO cwl_seasons(clan_tag, season_id) VALUES ('#HOME', '2026-11') RETURNING cwl_season_id;",
            )
            .get();
        const seasonId = seasonRow?.cwl_season_id ?? 0;

        const saveRegular = (
            uid: string,
            prepTime: number,
            clanTag = '#HOME',
            state = 'warEnded',
        ) =>
            repo.saveCompleteClanwarData(
                makeWar({
                    warUID: uid,
                    clanTag,
                    state,
                    warType: WarTypes.Regular,
                    preparationStartTime: prepTime,
                    startTime: prepTime + 100,
                    endTime: prepTime + 200,
                }),
                {
                    home: makeHomeClan({ clanTag }),
                    opponent: makeOpponentClan({ clanTag: `#OPP-${uid}` }),
                },
                [],
                { home: [], opponent: [] },
            );

        const w1 = saveRegular('w1', 1_000);
        const w2 = saveRegular('w2', 2_000);
        const w3 = saveRegular('w3', 3_000);
        const w4 = saveRegular('w4', 4_000);
        const w5 = saveRegular('w5', 5_000);
        const current = saveRegular('w6', 6_000);
        saveRegular('w7-future', 7_000);
        saveRegular('other-clan', 5_500, '#OTHER');

        const cwlRound = repo.saveCompleteClanwarData(
            makeWar({
                warUID: 'cwl-r1',
                clanTag: '#HOME',
                warType: WarTypes.CWL,
                preparationStartTime: 5_800,
                seasonId,
                roundNumber: 1,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#CWL-OPP' }) },
            [],
            { home: [], opponent: [] },
        );

        // Limit 3 (comparison report)
        expect(repo.getPreviousClanwars(current, 3).map((r) => r.warId)).toEqual([
            w5.warId,
            w4.warId,
            w3.warId,
        ]);

        // Limit 5 (roster reliability report)
        expect(repo.getPreviousClanwars(current, 5).map((r) => r.warId)).toEqual([
            w5.warId,
            w4.warId,
            w3.warId,
            w2.warId,
            w1.warId,
        ]);

        // Oldest war has no previous wars
        expect(repo.getPreviousClanwars(w1, 3)).toEqual([]);

        // Non-positive limit returns empty array
        expect(repo.getPreviousClanwars(current, 0)).toEqual([]);
        expect(repo.getPreviousClanwars(current, -2)).toEqual([]);

        // CWL war does not match current_war (war_type = 'regular')
        expect(repo.getPreviousClanwars(cwlRound, 3)).toEqual([]);
    });

    it('tracks is_complete monotonically and updates last_observed_at on every save', () => {
        const { db, repo } = setup();

        const baseWar = makeWar({ warUID: 'war-completeness', state: 'preparation' });
        const warId1 = repo.saveClanwar(baseWar, 1_700_000_100);
        const prepRow = db.connection
            .prepare<[number], { state: string; is_complete: number; last_observed_at: number }>(
                'SELECT state, is_complete, last_observed_at FROM wars WHERE war_id = ?;',
            )
            .get(warId1);
        expect(prepRow).toEqual({
            state: 'preparation',
            is_complete: 0,
            last_observed_at: 1_700_000_100,
        });

        const warId2 = repo.saveClanwar({ ...baseWar, state: 'inWar' }, 1_700_000_200);
        expect(warId2).toBe(warId1);
        const inWarRow = db.connection
            .prepare<[number], { state: string; is_complete: number; last_observed_at: number }>(
                'SELECT state, is_complete, last_observed_at FROM wars WHERE war_id = ?;',
            )
            .get(warId1);
        expect(inWarRow).toEqual({
            state: 'inWar',
            is_complete: 0,
            last_observed_at: 1_700_000_200,
        });

        const warId3 = repo.saveClanwar({ ...baseWar, state: 'warEnded' }, 1_700_000_300);
        expect(warId3).toBe(warId1);
        const endedRow = db.connection
            .prepare<[number], { state: string; is_complete: number; last_observed_at: number }>(
                'SELECT state, is_complete, last_observed_at FROM wars WHERE war_id = ?;',
            )
            .get(warId1);
        expect(endedRow).toEqual({
            state: 'warEnded',
            is_complete: 1,
            last_observed_at: 1_700_000_300,
        });

        // Stale non-final save must NOT regress is_complete or state, while updating last_observed_at
        const warId4 = repo.saveClanwar({ ...baseWar, state: 'inWar' }, 1_700_000_400);
        expect(warId4).toBe(warId1);
        const afterStaleRow = db.connection
            .prepare<[number], { state: string; is_complete: number; last_observed_at: number }>(
                'SELECT state, is_complete, last_observed_at FROM wars WHERE war_id = ?;',
            )
            .get(warId1);
        expect(afterStaleRow).toEqual({
            state: 'warEnded',
            is_complete: 1,
            last_observed_at: 1_700_000_400,
        });
    });

    it('excludes unfinished/incomplete wars from getPreviousClanwars and counts skipped incomplete wars in window', () => {
        const { db, repo } = setup();

        const saveWar = (
            uid: string,
            prepTime: number,
            state: string,
            warType: (typeof WarTypes)[keyof typeof WarTypes] = WarTypes.Regular,
            clanTag = '#HOME',
        ) =>
            repo.saveCompleteClanwarData(
                makeWar({
                    warUID: uid,
                    clanTag,
                    state,
                    warType,
                    preparationStartTime: prepTime,
                    startTime: prepTime + 100,
                    endTime: prepTime + 200,
                }),
                {
                    home: makeHomeClan({ clanTag }),
                    opponent: makeOpponentClan({ clanTag: `#OPP-${uid}` }),
                },
                [],
                { home: [], opponent: [] },
            );

        // History for #HOME:
        // T=1000: incomplete (inWar) -> older than 4th complete war when limit=4
        saveWar('w-old-inwar', 1_000, 'inWar');
        // T=2000: complete
        const c1 = saveWar('w-c1', 2_000, 'warEnded');
        // T=3000: complete
        const c2 = saveWar('w-c2', 3_000, 'warEnded');
        // T=3500: incomplete (preparation) inside window
        saveWar('w-prep-gap', 3_500, 'preparation');
        // T=4000: state=warEnded but forced is_complete=0 (corrupted/incomplete)
        const incompleteEnded = saveWar('w-incomplete-ended', 4_000, 'warEnded');
        db.connection
            .prepare('UPDATE wars SET is_complete = 0 WHERE war_id = ?;')
            .run(incompleteEnded.warId);
        // T=4500: CWL inWar and other clan inWar must NOT be counted
        saveWar('cwl-inwar', 4_500, 'inWar', WarTypes.CWL, '#HOME');
        saveWar('other-inwar', 4_600, 'inWar', WarTypes.Regular, '#OTHER');
        // T=5000: complete
        const c3 = saveWar('w-c3', 5_000, 'warEnded');
        // T=6000: incomplete (inWar) inside window
        saveWar('w-recent-inwar', 6_000, 'inWar');
        // T=7000: complete
        const c4 = saveWar('w-c4', 7_000, 'warEnded');
        // T=8000: current war (complete)
        const current = saveWar('w-current', 8_000, 'warEnded');
        // T=9000: future incomplete war must NOT be counted
        saveWar('w-future-inwar', 9_000, 'inWar');

        // Limit 4 reaches 4 complete wars [c4, c3, c2, c1] (oldest included T=2000).
        // Incomplete regular wars in [2000, 8000): w-recent-inwar (6000), w-incomplete-ended (4000), w-prep-gap (3500) => 3.
        // w-old-inwar (1000) is outside the [2000, 8000) window!
        expect(repo.getPreviousClanwars(current, 4).map((r) => r.warId)).toEqual([
            c4.warId,
            c3.warId,
            c2.warId,
            c1.warId,
        ]);
        expect(repo.countSkippedIncompleteClanwars(current, 4)).toBe(3);

        // Limit 2 reaches [c4, c3] (oldest included T=5000) => only w-recent-inwar (6000) is in window.
        expect(repo.getPreviousClanwars(current, 2).map((r) => r.warId)).toEqual([
            c4.warId,
            c3.warId,
        ]);
        expect(repo.countSkippedIncompleteClanwars(current, 2)).toBe(1);

        // Limit 5 has fewer complete wars than limit (4 < 5) => spans all available history before current,
        // so w-old-inwar (1000) is ALSO counted => 4 skipped incomplete wars.
        expect(repo.getPreviousClanwars(current, 5).map((r) => r.warId)).toEqual([
            c4.warId,
            c3.warId,
            c2.warId,
            c1.warId,
        ]);
        expect(repo.countSkippedIncompleteClanwars(current, 5)).toBe(4);

        // Non-positive limit returns 0
        expect(repo.countSkippedIncompleteClanwars(current, 0)).toBe(0);
        expect(repo.countSkippedIncompleteClanwars(current, -1)).toBe(0);

        // New clan with fewer than 4 complete wars and NO incomplete wars => 0 skipped
        db.exec("INSERT INTO clans(tag, name) VALUES ('#NEWCLAN', 'New Clan');");
        const newClanPrev = saveWar('new-1', 1_000, 'warEnded', WarTypes.Regular, '#NEWCLAN');
        const newClanCurr = saveWar('new-2', 2_000, 'warEnded', WarTypes.Regular, '#NEWCLAN');
        expect(repo.getPreviousClanwars(newClanCurr, 4).map((r) => r.warId)).toEqual([
            newClanPrev.warId,
        ]);
        expect(repo.countSkippedIncompleteClanwars(newClanCurr, 4)).toBe(0);
    });

    it('enforces SQLite CHECK constraints on attack stars and order_num and throws DatabaseError on missing rows', () => {
        const { repo } = setup();

        const ref = repo.saveCompleteClanwarData(
            makeWar({ warUID: 'war-constraints' }),
            { home: makeHomeClan(), opponent: makeOpponentClan() },
            [],
            { home: [], opponent: [] },
        );

        const baseAttack: ClanwarAttack = {
            attackerTag: '#H1',
            defenderTag: '#O1',
            attackerClanTag: '#HOME',
            defenderClanTag: '#OPP',
            attackerPosition: 1,
            defenderPosition: 1,
            stars: 3,
            destructionPercentage: 100,
            orderNum: 1,
            duration: 90,
        };

        expect(() => {
            repo.saveClanwarAttacks(ref, [{ ...baseAttack, stars: 4 }]);
        }).toThrow(DatabaseError);

        expect(() => {
            repo.saveClanwarAttacks(ref, [{ ...baseAttack, stars: -1 }]);
        }).toThrow(DatabaseError);

        expect(() => {
            repo.saveClanwarAttacks(ref, [{ ...baseAttack, orderNum: 0 }]);
        }).toThrow(DatabaseError);

        // Saving war for an unknown clan_tag violates wars.clan_tag FK -> clans(tag)
        expect(() => {
            repo.saveClanwar(makeWar({ warUID: 'war-unknown-clan', clanTag: '#UNKNOWN' }));
        }).toThrow(DatabaseError);

        const missingRef = {
            clanTag: '#HOME',
            warId: 9999,
            homeClanId: 9998,
            opponentClanId: 9997,
        };
        expect(() => repo.getClanwarOverviews(missingRef)).toThrow(DatabaseError);
        expect(() => repo.getClanwarAttackStats(missingRef)).toThrow(DatabaseError);
        expect(() => repo.getClanwarResultReportData(missingRef)).toThrow(DatabaseError);
    });

    it('returns the latest completed regular war reference while ignoring incomplete and CWL wars', () => {
        const { repo } = setup();

        expect(repo.getLatestCompletedRegularWarReference('#HOME')).toBeNull();

        // Older completed regular war
        const olderRef = repo.saveCompleteClanwarData(
            makeWar({
                warUID: 'w-old',
                state: 'warEnded',
                warType: 'regular',
                preparationStartTime: 1000,
                startTime: 2000,
                endTime: 3000,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan() },
            [],
            { home: [], opponent: [] },
            3100,
        );
        expect(repo.getLatestCompletedRegularWarReference('#HOME')).toEqual({
            reference: olderRef,
            lastObservedAt: 3100,
        });

        // Newer completed regular war -> becomes latest
        const newerRef = repo.saveCompleteClanwarData(
            makeWar({
                warUID: 'w-new',
                state: 'warEnded',
                warType: 'regular',
                preparationStartTime: 4000,
                startTime: 5000,
                endTime: 6000,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan() },
            [],
            { home: [], opponent: [] },
            6200,
        );

        // Even newer active/incomplete regular war and completed CWL war -> must be ignored
        repo.saveCompleteClanwarData(
            makeWar({
                warUID: 'w-active',
                state: 'inWar',
                warType: 'regular',
                preparationStartTime: 7000,
                startTime: 8000,
                endTime: 9000,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan() },
            [],
            { home: [], opponent: [] },
            8500,
        );
        repo.saveCompleteClanwarData(
            makeWar({
                warUID: 'w-cwl',
                state: 'warEnded',
                warType: 'cwl',
                preparationStartTime: 10000,
                startTime: 11000,
                endTime: 12000,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan() },
            [],
            { home: [], opponent: [] },
            12100,
        );

        expect(repo.getLatestCompletedRegularWarReference('#HOME')).toEqual({
            reference: newerRef,
            lastObservedAt: 6200,
        });
    });

    it('rolls back partial writes atomically when an error occurs inside TransactionManager', () => {
        const { db, transactions, repo } = setup();

        expect(() => {
            transactions.retryInTransaction(() => {
                repo.saveCompleteClanwarData(
                    makeWar({ warUID: 'war-rollback' }),
                    { home: makeHomeClan(), opponent: makeOpponentClan() },
                    [
                        {
                            attackerTag: '#H1',
                            defenderTag: '#O1',
                            attackerClanTag: '#HOME',
                            defenderClanTag: '#OPP',
                            attackerPosition: 1,
                            defenderPosition: 1,
                            stars: 99, // Violates CHECK (stars BETWEEN 0 AND 3)
                            destructionPercentage: 100,
                            orderNum: 1,
                            duration: 90,
                        },
                    ],
                    { home: [], opponent: [] },
                );
            });
        }).toThrow(DatabaseError);

        expect(rowCount(db, 'wars')).toBe(0);
        expect(rowCount(db, 'war_clans')).toBe(0);
        expect(rowCount(db, 'attacks')).toBe(0);
    });

    it('upgrades regular war metadata to authoritative CWL on conflict and excludes it from regular analytics', () => {
        const { db, repo } = setup();
        const leagueRepo = new ClanwarsLeagueRepo(db);
        const seasonId = leagueRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-12' });

        // Existing completed regular wars framing the window
        const olderRegular = repo.saveCompleteClanwarData(
            makeWar({
                warUID: 'reg-older',
                state: 'warEnded',
                warType: WarTypes.Regular,
                preparationStartTime: 1_000,
                startTime: 1_100,
                endTime: 1_200,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-OLD' }) },
            [],
            { home: [], opponent: [] },
            1_250,
        );
        const newerRegular = repo.saveCompleteClanwarData(
            makeWar({
                warUID: 'reg-newer',
                state: 'warEnded',
                warType: WarTypes.Regular,
                preparationStartTime: 5_000,
                startTime: 5_100,
                endTime: 5_200,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-NEW' }) },
            [],
            { home: [], opponent: [] },
            5_250,
        );

        // First discovered via regular /currentwar endpoint with missing start/end timestamps
        const regularRef = repo.saveCompleteClanwarData(
            makeWar({
                warUID: '#HOME_#HOME_#OPP-CWL_20261202T100000',
                state: 'inWar',
                warType: WarTypes.Regular,
                teamSize: 15,
                attacksPerMember: 2,
                preparationStartTime: 3_000,
                startTime: 0,
                endTime: 0,
                seasonId: null,
                roundNumber: null,
            }),
            { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-CWL' }) },
            [],
            { home: [], opponent: [] },
            3_100,
        );

        expect(repo.getWarType(regularRef.warId)).toBe(WarTypes.Regular);
        expect(repo.getWarType(999_999)).toBeNull();
        expect(repo.getClanwarAttackStats(regularRef).maxAttacks).toBe(30);

        // Rediscovered via authoritative CWL endpoint with newer timestamps and CWL metadata
        const upgradedRef = repo.saveCompleteClanwarData(
            makeWar({
                warUID: '#HOME_#HOME_#OPP-CWL_20261202T100000',
                state: 'warEnded',
                warType: WarTypes.CWL,
                teamSize: 30,
                attacksPerMember: 1,
                preparationStartTime: 6_000,
                startTime: 6_100,
                endTime: 6_200,
                seasonId,
                roundNumber: 2,
            }),
            {
                home: makeHomeClan({ stars: 25 }),
                opponent: makeOpponentClan({ clanTag: '#OPP-CWL', stars: 20 }),
            },
            [],
            { home: [], opponent: [] },
            6_250,
        );

        expect(upgradedRef).toEqual(regularRef);
        expect(rowCount(db, 'wars')).toBe(3);

        const row = db.connection
            .prepare<
                [number],
                {
                    state: string;
                    war_type: string;
                    team_size: number;
                    attacks_per_member: number;
                    preparation_start_time: number;
                    start_time: number;
                    end_time: number;
                    season_id: number | null;
                    round_number: number | null;
                    is_complete: number;
                    last_observed_at: number;
                }
            >(
                `SELECT state, war_type, team_size, attacks_per_member,
                        preparation_start_time, start_time, end_time,
                        season_id, round_number, is_complete, last_observed_at
                 FROM wars WHERE war_id = ?;`,
            )
            .get(regularRef.warId);

        expect(row).toEqual({
            state: 'warEnded',
            war_type: WarTypes.CWL,
            team_size: 30,
            attacks_per_member: 1,
            preparation_start_time: 6_000,
            start_time: 6_100,
            end_time: 6_200,
            season_id: seasonId,
            round_number: 2,
            is_complete: 1,
            last_observed_at: 6_250,
        });

        expect(repo.getWarType(regularRef.warId)).toBe(WarTypes.CWL);
        expect(repo.getClanwarAttackStats(upgradedRef).maxAttacks).toBe(30);

        // Regular war analytics and latest regular lookups must not be polluted by the upgraded CWL war
        expect(repo.getPreviousClanwars(newerRegular, 5).map((r) => r.warId)).toEqual([
            olderRegular.warId,
        ]);
        expect(repo.countSkippedIncompleteClanwars(newerRegular, 5)).toBe(0);
        expect(repo.getLatestCompletedRegularWar('#HOME')?.warId).toBe(newerRegular.warId);
        expect(repo.getLatestCompletedRegularWarReference('#HOME')?.reference.warId).toBe(
            newerRegular.warId,
        );

        // CWL queries see the upgraded round with accurate season and round number
        expect(leagueRepo.getRoundInfo(upgradedRef)).toEqual({
            season: String(seasonId),
            roundNumber: 2,
        });
        expect(leagueRepo.getSeasonProgressSummary('#HOME', seasonId)).toEqual({
            seasonLabel: '2026-12',
            completedRounds: 1,
            victories: 1,
            defeats: 0,
            draws: 0,
            totalStars: 25,
        });
    });

    it('forbids downgrading CWL metadata to regular and preserves non-NULL season_id and round_number', () => {
        const { db, repo } = setup();
        const leagueRepo = new ClanwarsLeagueRepo(db);
        const seasonId = leagueRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-12' });

        const warId = repo.saveClanwar(
            makeWar({
                warUID: 'war-cwl-protected',
                state: 'inWar',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 10_000,
                startTime: 11_000,
                endTime: 12_000,
                seasonId,
                roundNumber: 4,
            }),
            11_500,
        );

        // Non-authoritative regular rediscovery must NOT downgrade CWL metadata or overwrite non-zero values
        const sameIdAfterRegular = repo.saveClanwar(
            makeWar({
                warUID: 'war-cwl-protected',
                state: 'warEnded',
                warType: WarTypes.Regular,
                teamSize: 30,
                attacksPerMember: 2,
                preparationStartTime: 10_999,
                startTime: 11_999,
                endTime: 12_999,
                seasonId: null,
                roundNumber: null,
            }),
            12_100,
        );
        expect(sameIdAfterRegular).toBe(warId);

        const afterRegular = db.connection
            .prepare<
                [number],
                {
                    state: string;
                    war_type: string;
                    team_size: number;
                    attacks_per_member: number;
                    preparation_start_time: number;
                    start_time: number;
                    end_time: number;
                    season_id: number | null;
                    round_number: number | null;
                    is_complete: number;
                }
            >(
                `SELECT state, war_type, team_size, attacks_per_member,
                        preparation_start_time, start_time, end_time,
                        season_id, round_number, is_complete
                 FROM wars WHERE war_id = ?;`,
            )
            .get(warId);

        expect(afterRegular).toEqual({
            state: 'warEnded',
            war_type: WarTypes.CWL,
            team_size: 15,
            attacks_per_member: 1,
            preparation_start_time: 10_000,
            start_time: 11_000,
            end_time: 12_000,
            season_id: seasonId,
            round_number: 4,
            is_complete: 1,
        });

        // Subsequent CWL save with NULL season/round and zeroed dimensions/times must NOT clobber populated metadata
        const sameIdAfterPartialCwl = repo.saveClanwar(
            makeWar({
                warUID: 'war-cwl-protected',
                state: 'inWar',
                warType: WarTypes.CWL,
                teamSize: 0,
                attacksPerMember: 0,
                preparationStartTime: 0,
                startTime: 0,
                endTime: 0,
                seasonId: null,
                roundNumber: null,
            }),
            12_200,
        );
        expect(sameIdAfterPartialCwl).toBe(warId);

        const afterPartialCwl = db.connection
            .prepare<
                [number],
                {
                    state: string;
                    war_type: string;
                    team_size: number;
                    attacks_per_member: number;
                    preparation_start_time: number;
                    start_time: number;
                    end_time: number;
                    season_id: number | null;
                    round_number: number | null;
                    is_complete: number;
                }
            >(
                `SELECT state, war_type, team_size, attacks_per_member,
                        preparation_start_time, start_time, end_time,
                        season_id, round_number, is_complete
                 FROM wars WHERE war_id = ?;`,
            )
            .get(warId);

        expect(afterPartialCwl).toEqual(afterRegular);
    });

    it('corrects CWL round_number and refines previously zero or NULL war dimensions and timestamps', () => {
        const { db, repo } = setup();
        const leagueRepo = new ClanwarsLeagueRepo(db);
        const season1 = leagueRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-11' });
        const season2 = leagueRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-12' });

        // Initial CWL row with zero dimensions/timestamps and wrong round_number
        const warId = repo.saveClanwar(
            makeWar({
                warUID: 'war-refine-cwl',
                state: 'preparation',
                warType: WarTypes.CWL,
                teamSize: 0,
                attacksPerMember: 1,
                preparationStartTime: 0,
                startTime: 0,
                endTime: 0,
                seasonId: season1,
                roundNumber: 1,
            }),
            1_000,
        );
        // Simulate legacy NULL start_time / end_time in DB
        db.connection
            .prepare('UPDATE wars SET start_time = NULL, end_time = NULL WHERE war_id = ?;')
            .run(warId);

        // Regular update fills previously 0/NULL dimensions & timestamps without downgrading CWL fields
        repo.saveClanwar(
            makeWar({
                warUID: 'war-refine-cwl',
                state: 'inWar',
                warType: WarTypes.Regular,
                teamSize: 15,
                attacksPerMember: 2,
                preparationStartTime: 20_000,
                startTime: 21_000,
                endTime: 22_000,
                seasonId: null,
                roundNumber: null,
            }),
            2_000,
        );

        const afterZeroFill = db.connection
            .prepare<
                [number],
                {
                    war_type: string;
                    team_size: number;
                    attacks_per_member: number;
                    preparation_start_time: number;
                    start_time: number;
                    end_time: number;
                    season_id: number | null;
                    round_number: number | null;
                }
            >(
                `SELECT war_type, team_size, attacks_per_member,
                        preparation_start_time, start_time, end_time,
                        season_id, round_number
                 FROM wars WHERE war_id = ?;`,
            )
            .get(warId);

        expect(afterZeroFill).toEqual({
            war_type: WarTypes.CWL,
            team_size: 15,
            attacks_per_member: 1,
            preparation_start_time: 20_000,
            start_time: 21_000,
            end_time: 22_000,
            season_id: season1,
            round_number: 1,
        });

        // Authoritative CWL update corrects round_number, season_id, team_size, and timestamps
        repo.saveClanwar(
            makeWar({
                warUID: 'war-refine-cwl',
                state: 'inWar',
                warType: WarTypes.CWL,
                teamSize: 30,
                attacksPerMember: 1,
                preparationStartTime: 20_500,
                startTime: 21_500,
                endTime: 22_500,
                seasonId: season2,
                roundNumber: 3,
            }),
            3_000,
        );

        const afterCorrection = db.connection
            .prepare<
                [number],
                {
                    war_type: string;
                    team_size: number;
                    attacks_per_member: number;
                    preparation_start_time: number;
                    start_time: number;
                    end_time: number;
                    season_id: number | null;
                    round_number: number | null;
                }
            >(
                `SELECT war_type, team_size, attacks_per_member,
                        preparation_start_time, start_time, end_time,
                        season_id, round_number
                 FROM wars WHERE war_id = ?;`,
            )
            .get(warId);

        expect(afterCorrection).toEqual({
            war_type: WarTypes.CWL,
            team_size: 30,
            attacks_per_member: 1,
            preparation_start_time: 20_500,
            start_time: 21_500,
            end_time: 22_500,
            season_id: season2,
            round_number: 3,
        });

        // Same-type regular war refinement fills zeroed fields and updates extended end_time
        const regWarId = repo.saveClanwar(
            makeWar({
                warUID: 'war-refine-regular',
                state: 'preparation',
                warType: WarTypes.Regular,
                teamSize: 0,
                attacksPerMember: 1,
                preparationStartTime: 0,
                startTime: 0,
                endTime: 0,
            }),
            1_000,
        );
        repo.saveClanwar(
            makeWar({
                warUID: 'war-refine-regular',
                state: 'inWar',
                warType: WarTypes.Regular,
                teamSize: 20,
                attacksPerMember: 2,
                preparationStartTime: 30_000,
                startTime: 31_000,
                endTime: 32_000,
            }),
            2_000,
        );
        const regRow = db.connection
            .prepare<
                [number],
                {
                    war_type: string;
                    team_size: number;
                    attacks_per_member: number;
                    preparation_start_time: number;
                    start_time: number;
                    end_time: number;
                }
            >(
                `SELECT war_type, team_size, attacks_per_member,
                        preparation_start_time, start_time, end_time
                 FROM wars WHERE war_id = ?;`,
            )
            .get(regWarId);
        expect(regRow).toEqual({
            war_type: WarTypes.Regular,
            team_size: 20,
            attacks_per_member: 2,
            preparation_start_time: 30_000,
            start_time: 31_000,
            end_time: 32_000,
        });
    });

    it('enforces passed end_time in countSkippedIncompleteClanwars and computes analytics window bounds', () => {
        const { repo } = setup();

        const saveWar = (uid: string, prep: number, end: number, state: string) =>
            repo.saveCompleteClanwarData(
                makeWar({
                    warUID: uid,
                    state,
                    warType: WarTypes.Regular,
                    preparationStartTime: prep,
                    startTime: prep + 100,
                    endTime: end,
                }),
                {
                    home: makeHomeClan(),
                    opponent: makeOpponentClan({ clanTag: `#OPP-${uid}` }),
                },
                [],
                { home: [], opponent: [] },
            );

        saveWar('w-c1', 1_000, 1_200, 'warEnded');
        // Incomplete war whose end_time already passed relative to current (2_200 <= 3_200)
        saveWar('w-inc-past', 2_000, 2_200, 'inWar');
        // Incomplete war whose end_time is still in the future relative to current (9_999 > 3_200)
        saveWar('w-inc-future', 2_500, 9_999, 'inWar');
        const current = saveWar('w-current', 3_000, 3_200, 'warEnded');

        expect(repo.countSkippedIncompleteClanwars(current, 4)).toBe(1);
        expect(repo.countSkippedIncompleteClanwars(current, 4, 2_100)).toBe(0);
        expect(repo.countSkippedIncompleteClanwars(current, 4, 2_200)).toBe(1);

        // Fewer complete wars than limit (1 < 4) => window starts at 0
        expect(repo.getClanwarAnalyticsWindowBounds(current, 4)).toEqual({
            periodStart: 0,
            periodEnd: 3_200,
        });
        // Full window (limit = 1) => window starts at oldest included war prep time (1_000)
        expect(repo.getClanwarAnalyticsWindowBounds(current, 1)).toEqual({
            periodStart: 1_000,
            periodEnd: 3_200,
        });
        expect(repo.getClanwarAnalyticsWindowBounds(current, 0)).toBeNull();
    });

    describe('characterization (W6-01)', () => {
        it('matches runtime exports snapshot of clanwarRepo module (values and classes)', () => {
            expect(Object.keys(clanwarRepoModule).sort()).toEqual([
                'CLAN_SIDES',
                'ClanType',
                'ClanwarOutcome',
                'ClanwarRepo',
                'WAR_TYPES',
                'WarTypes',
                'calculateClanwarOutcome',
            ]);
            expect(clanwarRepoModule.ClanwarRepo).toBe(ClanwarRepo);
            expect(clanwarRepoModule.ClanwarRepo.name).toBe('ClanwarRepo');
            expect(clanwarRepoModule.calculateClanwarOutcome).toBe(calculateClanwarOutcome);
            expect(clanwarRepoModule.CLAN_SIDES).toEqual({ home: 'home', opponent: 'opponent' });
            expect(clanwarRepoModule.ClanType).toEqual({ Home: 'home', Opponent: 'opponent' });
            expect(clanwarRepoModule.WAR_TYPES).toEqual({
                regular: 'regular',
                cwl: 'cwl',
                friendly: 'friendly',
            });
            expect(clanwarRepoModule.WarTypes).toEqual({
                Regular: 'regular',
                CWL: 'cwl',
                Friendly: 'friendly',
            });
            expect(clanwarRepoModule.ClanwarOutcome).toEqual({
                Victory: 'victory',
                Defeat: 'defeat',
                Draw: 'draw',
            });
        });

        it('characterizes getActiveWar priority (inWar > preparation), end_time boundaries (= now / < now), warType filter, and tie-breakers', () => {
            const { db, repo } = setup();
            const leagueRepo = new ClanwarsLeagueRepo(db);
            const cwlSeasonId = leagueRepo.saveCWLSeason({
                clanTag: '#HOME',
                seasonId: '2026-12',
            });

            // 1) Newer preparation regular war vs older inWar regular war
            const prepRef = repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-reg-prep',
                    state: 'preparation',
                    warType: WarTypes.Regular,
                    preparationStartTime: 5_000,
                    startTime: 6_000,
                    endTime: 10_000,
                }),
                {
                    home: makeHomeClan({ stars: 0, destructionPercentage: 0 }),
                    opponent: makeOpponentClan({
                        clanTag: '#OPP-PREP',
                        clanName: 'Prep Opp',
                        stars: 0,
                        destructionPercentage: 0,
                    }),
                },
                [],
                { home: [], opponent: [] },
                7_001,
            );

            const inWarRef = repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-reg-inwar',
                    state: 'inWar',
                    warType: WarTypes.Regular,
                    preparationStartTime: 4_000,
                    startTime: 5_000,
                    endTime: 9_000,
                }),
                {
                    home: makeHomeClan({ stars: 6, destructionPercentage: 75.5 }),
                    opponent: makeOpponentClan({
                        clanTag: '#OPP-INWAR',
                        clanName: 'InWar Opp',
                        stars: 4,
                        destructionPercentage: 60.0,
                    }),
                },
                [
                    {
                        attackerTag: '#H1',
                        defenderTag: '#O1',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-INWAR',
                        attackerPosition: 2,
                        defenderPosition: 1,
                        stars: 3,
                        destructionPercentage: 100,
                        orderNum: 1,
                        duration: 95,
                    },
                ],
                {
                    home: [
                        {
                            clanTag: '#HOME',
                            playerTag: '#H2',
                            playerName: 'Beta',
                            townhallLevel: 15,
                            mapPosition: 5,
                        },
                        {
                            clanTag: '#HOME',
                            playerTag: '#H1',
                            playerName: 'Alpha',
                            townhallLevel: 16,
                            mapPosition: 2,
                        },
                    ],
                    opponent: [
                        {
                            clanTag: '#OPP-INWAR',
                            playerTag: '#O1',
                            playerName: 'Opp1',
                            townhallLevel: 16,
                            mapPosition: 1,
                        },
                    ],
                },
                7_002,
            );

            // warEnded with future end_time MUST be ignored
            repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-reg-ended',
                    state: 'warEnded',
                    warType: WarTypes.Regular,
                    preparationStartTime: 6_000,
                    startTime: 7_000,
                    endTime: 12_000,
                }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-ENDED' }) },
                [],
                { home: [], opponent: [] },
                7_003,
            );

            // War row without war_clans rows MUST be ignored (INNER JOIN war_clans)
            repo.saveClanwar(
                makeWar({
                    warUID: 'aw-no-clans',
                    state: 'inWar',
                    warType: WarTypes.Regular,
                    preparationStartTime: 8_000,
                    startTime: 9_000,
                    endTime: 20_000,
                }),
                7_004,
            );

            // Active CWL, Friendly, and #OTHER clan wars for warType & clan isolation
            const cwlRef = repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-cwl-inwar',
                    state: 'inWar',
                    warType: WarTypes.CWL,
                    attacksPerMember: 1,
                    preparationStartTime: 4_500,
                    startTime: 5_500,
                    endTime: 9_500,
                    seasonId: cwlSeasonId,
                    roundNumber: 2,
                }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-CWL' }) },
                [],
                { home: [], opponent: [] },
                7_005,
            );

            const friendlyRef = repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-friendly-prep',
                    state: 'preparation',
                    warType: WarTypes.Friendly,
                    preparationStartTime: 4_800,
                    startTime: 5_800,
                    endTime: 9_800,
                }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-FR' }) },
                [],
                { home: [], opponent: [] },
                7_006,
            );

            repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-other-clan',
                    clanTag: '#OTHER',
                    state: 'inWar',
                    warType: WarTypes.Regular,
                    preparationStartTime: 7_000,
                    startTime: 8_000,
                    endTime: 15_000,
                }),
                {
                    home: makeHomeClan({ clanTag: '#OTHER', clanName: 'Other Clan' }),
                    opponent: makeOpponentClan({ clanTag: '#OPP-OTHER' }),
                },
                [],
                { home: [], opponent: [] },
                7_007,
            );

            // inWar wins over newer preparation when end_time > now (including fractional truncation)
            const activeInWar = repo.getActiveWar('#HOME', WarTypes.Regular, 8_999.9);
            expect(activeInWar).toEqual({
                warId: inWarRef.warId,
                clanTag: '#HOME',
                state: 'inWar',
                warType: WarTypes.Regular,
                teamSize: 3,
                attacksPerMember: 2,
                preparationStartTime: 4_000,
                startTime: 5_000,
                endTime: 9_000,
                seasonId: null,
                roundNumber: null,
                lastObservedAt: 7_002,
                home: {
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    stars: 6,
                    destructionPercentage: 75.5,
                },
                opponent: {
                    clanTag: '#OPP-INWAR',
                    clanName: 'InWar Opp',
                    stars: 4,
                    destructionPercentage: 60.0,
                },
                homeMembers: [
                    { playerTag: '#H1', playerName: 'Alpha', mapPosition: 2, attacksUsed: 1 },
                    { playerTag: '#H2', playerName: 'Beta', mapPosition: 5, attacksUsed: 0 },
                ],
            });

            // At exact end_time === now (9_000): inWar is excluded, falls back to active preparation war
            const activePrep = repo.getActiveWar('#HOME', WarTypes.Regular, 9_000);
            expect(activePrep?.warId).toBe(prepRef.warId);
            expect(activePrep?.state).toBe('preparation');

            // At end_time === now (10_000) and end_time < now (10_001) for preparation war -> null
            expect(repo.getActiveWar('#HOME', WarTypes.Regular, 10_000)).toBeNull();
            expect(repo.getActiveWar('#HOME', WarTypes.Regular, 10_001)).toBeNull();

            // warType filter returns CWL and Friendly independently with exact end_time > now cutoff
            const activeCwl = repo.getActiveWar('#HOME', WarTypes.CWL, 9_499);
            expect(activeCwl).toMatchObject({
                warId: cwlRef.warId,
                warType: WarTypes.CWL,
                seasonId: cwlSeasonId,
                roundNumber: 2,
            });
            expect(repo.getActiveWar('#HOME', WarTypes.CWL, 9_500)).toBeNull();

            const activeFriendly = repo.getActiveWar('#HOME', WarTypes.Friendly, 9_799);
            expect(activeFriendly?.warId).toBe(friendlyRef.warId);
            expect(repo.getActiveWar('#HOME', WarTypes.Friendly, 9_800)).toBeNull();

            // Tie-breaker among two active inWar wars: higher preparation_start_time, then higher war_id
            const inWarTieA = repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-tie-a',
                    state: 'inWar',
                    warType: WarTypes.Regular,
                    preparationStartTime: 4_500,
                    startTime: 5_500,
                    endTime: 9_200,
                }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-TA' }) },
                [],
                { home: [], opponent: [] },
            );
            const inWarTieB = repo.saveCompleteClanwarData(
                makeWar({
                    warUID: 'aw-tie-b',
                    state: 'inWar',
                    warType: WarTypes.Regular,
                    preparationStartTime: 4_500,
                    startTime: 5_500,
                    endTime: 9_200,
                }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-TB' }) },
                [],
                { home: [], opponent: [] },
            );
            expect(inWarTieB.warId).toBeGreaterThan(inWarTieA.warId);
            expect(repo.getActiveWar('#HOME', WarTypes.Regular, 8_000)?.warId).toBe(
                inWarTieB.warId,
            );
        });

        it('characterizes getWarMemberAttackCounts (home side only, 0 attacks, ordering, cross-war isolation, empty roster)', () => {
            const { repo } = setup();

            const ref = repo.saveCompleteClanwarData(
                makeWar({ warUID: 'wmac-1', state: 'inWar' }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-WMAC' }) },
                [
                    // Home #H1 makes 2 attacks
                    {
                        attackerTag: '#H1',
                        defenderTag: '#O1',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-WMAC',
                        attackerPosition: 2,
                        defenderPosition: 1,
                        stars: 3,
                        destructionPercentage: 100,
                        orderNum: 1,
                        duration: 90,
                    },
                    {
                        attackerTag: '#H1',
                        defenderTag: '#O2',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-WMAC',
                        attackerPosition: 2,
                        defenderPosition: 2,
                        stars: 2,
                        destructionPercentage: 85,
                        orderNum: 2,
                        duration: 110,
                    },
                    // Home #H2 makes 1 attack
                    {
                        attackerTag: '#H2',
                        defenderTag: '#O2',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-WMAC',
                        attackerPosition: 10,
                        defenderPosition: 2,
                        stars: 1,
                        destructionPercentage: 55,
                        orderNum: 3,
                        duration: 130,
                    },
                    // Opponent #O1 makes 2 attacks (MUST be excluded)
                    {
                        attackerTag: '#O1',
                        defenderTag: '#H1',
                        attackerClanTag: '#OPP-WMAC',
                        defenderClanTag: '#HOME',
                        attackerPosition: 1,
                        defenderPosition: 2,
                        stars: 3,
                        destructionPercentage: 100,
                        orderNum: 4,
                        duration: 80,
                    },
                    {
                        attackerTag: '#O1',
                        defenderTag: '#H3',
                        attackerClanTag: '#OPP-WMAC',
                        defenderClanTag: '#HOME',
                        attackerPosition: 1,
                        defenderPosition: 2,
                        stars: 2,
                        destructionPercentage: 70,
                        orderNum: 5,
                        duration: 100,
                    },
                ],
                {
                    home: [
                        {
                            clanTag: '#HOME',
                            playerTag: '#H2',
                            playerName: 'Two',
                            townhallLevel: 15,
                            mapPosition: 10,
                        },
                        // Same mapPosition=2 as #H1 to verify player_tag ASC tie-breaker; 0 attacks
                        {
                            clanTag: '#HOME',
                            playerTag: '#H3',
                            playerName: 'ThreeZeroAttacks',
                            townhallLevel: 14,
                            mapPosition: 2,
                        },
                        {
                            clanTag: '#HOME',
                            playerTag: '#H1',
                            playerName: 'One',
                            townhallLevel: 16,
                            mapPosition: 2,
                        },
                    ],
                    opponent: [
                        {
                            clanTag: '#OPP-WMAC',
                            playerTag: '#O1',
                            playerName: 'OppOne',
                            townhallLevel: 16,
                            mapPosition: 1,
                        },
                        {
                            clanTag: '#OPP-WMAC',
                            playerTag: '#O2',
                            playerName: 'OppTwo',
                            townhallLevel: 15,
                            mapPosition: 2,
                        },
                    ],
                },
            );

            // Second war where #H3 attacks MUST NOT affect wmac-1 counts
            repo.saveCompleteClanwarData(
                makeWar({ warUID: 'wmac-2', state: 'inWar' }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-WMAC2' }) },
                [
                    {
                        attackerTag: '#H3',
                        defenderTag: '#O9',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-WMAC2',
                        attackerPosition: 1,
                        defenderPosition: 1,
                        stars: 3,
                        destructionPercentage: 100,
                        orderNum: 1,
                        duration: 80,
                    },
                ],
                {
                    home: [
                        {
                            clanTag: '#HOME',
                            playerTag: '#H3',
                            playerName: 'ThreeZeroAttacks',
                            townhallLevel: 14,
                            mapPosition: 1,
                        },
                    ],
                    opponent: [
                        {
                            clanTag: '#OPP-WMAC2',
                            playerTag: '#O9',
                            playerName: 'OppNine',
                            townhallLevel: 14,
                            mapPosition: 1,
                        },
                    ],
                },
            );

            expect(repo.getWarMemberAttackCounts(ref)).toEqual([
                { playerTag: '#H1', playerName: 'One', mapPosition: 2, attacksUsed: 2 },
                {
                    playerTag: '#H3',
                    playerName: 'ThreeZeroAttacks',
                    mapPosition: 2,
                    attacksUsed: 0,
                },
                { playerTag: '#H2', playerName: 'Two', mapPosition: 10, attacksUsed: 1 },
            ]);

            // Empty home roster returns []
            const emptyRef = repo.saveCompleteClanwarData(
                makeWar({ warUID: 'wmac-empty', state: 'preparation' }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-EMPTY' }) },
                [],
                { home: [], opponent: [] },
            );
            expect(repo.getWarMemberAttackCounts(emptyRef)).toEqual([]);
        });

        it('characterizes cwl > regular priority and is_complete/state monotonicity on war_uid conflict', () => {
            const { db, repo } = setup();
            const leagueRepo = new ClanwarsLeagueRepo(db);
            const seasonId = leagueRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-12' });

            const readWarRow = (warId: number) =>
                db.connection
                    .prepare<
                        [number],
                        {
                            state: string;
                            war_type: string;
                            team_size: number;
                            attacks_per_member: number;
                            preparation_start_time: number;
                            start_time: number;
                            end_time: number;
                            season_id: number | null;
                            round_number: number | null;
                            is_complete: number;
                            last_observed_at: number;
                        }
                    >(
                        `SELECT state, war_type, team_size, attacks_per_member,
                                preparation_start_time, start_time, end_time,
                                season_id, round_number, is_complete, last_observed_at
                         FROM wars WHERE war_id = ?;`,
                    )
                    .get(warId);

            // 1) regular (inWar, is_complete=0) -> cwl (warEnded, is_complete=1) upgrades war_type & locks completion
            const cwlWarId = repo.saveClanwar(
                makeWar({
                    warUID: 'mono-cwl-1',
                    state: 'inWar',
                    warType: WarTypes.Regular,
                    teamSize: 10,
                    attacksPerMember: 2,
                    preparationStartTime: 10_000,
                    startTime: 11_000,
                    endTime: 12_000,
                }),
                1_000,
            );
            expect(readWarRow(cwlWarId)).toMatchObject({
                state: 'inWar',
                war_type: WarTypes.Regular,
                is_complete: 0,
                last_observed_at: 1_000,
            });

            repo.saveClanwar(
                makeWar({
                    warUID: 'mono-cwl-1',
                    state: 'warEnded',
                    warType: WarTypes.CWL,
                    teamSize: 15,
                    attacksPerMember: 1,
                    preparationStartTime: 10_100,
                    startTime: 11_100,
                    endTime: 12_100,
                    seasonId,
                    roundNumber: 4,
                }),
                2_000,
            );
            expect(readWarRow(cwlWarId)).toEqual({
                state: 'warEnded',
                war_type: WarTypes.CWL,
                team_size: 15,
                attacks_per_member: 1,
                preparation_start_time: 10_100,
                start_time: 11_100,
                end_time: 12_100,
                season_id: seasonId,
                round_number: 4,
                is_complete: 1,
                last_observed_at: 2_000,
            });

            // 2) Subsequent regular save (inWar) CANNOT downgrade war_type, state, is_complete, dimensions, or CWL metadata
            repo.saveClanwar(
                makeWar({
                    warUID: 'mono-cwl-1',
                    state: 'inWar',
                    warType: WarTypes.Regular,
                    teamSize: 30,
                    attacksPerMember: 2,
                    preparationStartTime: 99_000,
                    startTime: 99_100,
                    endTime: 99_200,
                    seasonId: null,
                    roundNumber: null,
                }),
                3_000,
            );
            expect(readWarRow(cwlWarId)).toEqual({
                state: 'warEnded',
                war_type: WarTypes.CWL,
                team_size: 15,
                attacks_per_member: 1,
                preparation_start_time: 10_100,
                start_time: 11_100,
                end_time: 12_100,
                season_id: seasonId,
                round_number: 4,
                is_complete: 1,
                last_observed_at: 3_000,
            });

            // 3) Subsequent CWL save with state='preparation' and null season/round keeps warEnded, is_complete=1, and prior season/round
            repo.saveClanwar(
                makeWar({
                    warUID: 'mono-cwl-1',
                    state: 'preparation',
                    warType: WarTypes.CWL,
                    teamSize: 15,
                    attacksPerMember: 1,
                    preparationStartTime: 10_100,
                    startTime: 11_100,
                    endTime: 12_100,
                    seasonId: null,
                    roundNumber: null,
                }),
                4_000,
            );
            expect(readWarRow(cwlWarId)).toMatchObject({
                state: 'warEnded',
                war_type: WarTypes.CWL,
                season_id: seasonId,
                round_number: 4,
                is_complete: 1,
                last_observed_at: 4_000,
            });

            // 4) Non-CWL conflict: regular (warEnded) -> friendly (inWar) updates war_type to friendly while keeping is_complete=1 & state='warEnded'
            const nonCwlId = repo.saveClanwar(
                makeWar({
                    warUID: 'mono-noncwl-1',
                    state: 'warEnded',
                    warType: WarTypes.Regular,
                }),
                1_000,
            );
            repo.saveClanwar(
                makeWar({
                    warUID: 'mono-noncwl-1',
                    state: 'inWar',
                    warType: WarTypes.Friendly,
                }),
                2_000,
            );
            expect(readWarRow(nonCwlId)).toMatchObject({
                state: 'warEnded',
                war_type: WarTypes.Friendly,
                is_complete: 1,
                last_observed_at: 2_000,
            });
        });

        it('characterizes empty replaceClanwarMembers preserving both rosters and single-side replacement isolation', () => {
            const { db, repo } = setup();

            const homeMembers: ClanwarMember[] = [
                {
                    clanTag: '#HOME',
                    playerTag: '#H1',
                    playerName: 'Home1',
                    townhallLevel: 16,
                    mapPosition: 1,
                },
                {
                    clanTag: '#HOME',
                    playerTag: '#H2',
                    playerName: 'Home2',
                    townhallLevel: 15,
                    mapPosition: 2,
                },
            ];
            const oppMembers: ClanwarMember[] = [
                {
                    clanTag: '#OPP-R',
                    playerTag: '#O1',
                    playerName: 'Opp1',
                    townhallLevel: 16,
                    mapPosition: 1,
                },
                {
                    clanTag: '#OPP-R',
                    playerTag: '#O2',
                    playerName: 'Opp2',
                    townhallLevel: 15,
                    mapPosition: 2,
                },
            ];

            const ref = repo.saveCompleteClanwarData(
                makeWar({ warUID: 'replace-empty-1', state: 'inWar' }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-R' }) },
                [],
                { home: homeMembers, opponent: oppMembers },
            );
            expect(rowCount(db, 'war_members')).toBe(4);

            // Direct empty replaceClanwarMembers is a complete no-op for both sides
            repo.replaceClanwarMembers(ref, []);
            expect(rowCount(db, 'war_members')).toBe(4);
            expect(repo.getHomeMemberTags(ref).sort()).toEqual(['#H1', '#H2']);

            // saveCompleteClanwarData with empty rosters on re-save preserves existing members
            repo.saveCompleteClanwarData(
                makeWar({ warUID: 'replace-empty-1', state: 'warEnded' }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-R' }) },
                [],
                { home: [], opponent: [] },
            );
            expect(rowCount(db, 'war_members')).toBe(4);

            // Non-empty replace for home replaces ONLY home side, leaving opponent intact
            repo.replaceClanwarMembers(ref, [
                {
                    clanTag: '#HOME',
                    playerTag: '#H9',
                    playerName: 'HomeReplacement',
                    townhallLevel: 17,
                    mapPosition: 1,
                },
            ]);
            expect(repo.getHomeMemberTags(ref)).toEqual(['#H9']);
            const oppTags = db.connection
                .prepare<[number, number], { player_tag: string }>(
                    'SELECT player_tag FROM war_members WHERE war_id = ? AND war_clan_id = ? ORDER BY player_tag;',
                )
                .all(ref.warId, ref.opponentClanId)
                .map((r) => r.player_tag);
            expect(oppTags).toEqual(['#O1', '#O2']);
        });

        it('characterizes map_position normalization with gaps across best attacks, mirror detection, discipline stats, vs raw attack counts', () => {
            const { repo } = setup();

            // Asymmetric gaps: home [3, 10, 25] -> [1, 2, 3]; opponent [2, 7, 40] -> [1, 2, 3]
            const ref = repo.saveCompleteClanwarData(
                makeWar({ warUID: 'gaps-1', state: 'warEnded', teamSize: 3, attacksPerMember: 2 }),
                { home: makeHomeClan(), opponent: makeOpponentClan({ clanTag: '#OPP-GAPS' }) },
                [
                    // #H1 (raw 3 -> norm 1) first attack on #O1 (raw 2 -> norm 1): mirror despite raw 3 !== 2
                    {
                        attackerTag: '#H1',
                        defenderTag: '#O1',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-GAPS',
                        attackerPosition: 3,
                        defenderPosition: 2,
                        stars: 3,
                        destructionPercentage: 100,
                        orderNum: 1,
                        duration: 90,
                    },
                    // #H2 (raw 10 -> norm 2) first attack on #O3 (raw 40 -> norm 3): NOT mirror
                    {
                        attackerTag: '#H2',
                        defenderTag: '#O3',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-GAPS',
                        attackerPosition: 10,
                        defenderPosition: 40,
                        stars: 2,
                        destructionPercentage: 88,
                        orderNum: 2,
                        duration: 120,
                    },
                    // #H2 (raw 10 -> norm 2) second attack on #O2 (raw 7 -> norm 2): does not clear first-attack violation
                    {
                        attackerTag: '#H2',
                        defenderTag: '#O2',
                        attackerClanTag: '#HOME',
                        defenderClanTag: '#OPP-GAPS',
                        attackerPosition: 10,
                        defenderPosition: 7,
                        stars: 3,
                        destructionPercentage: 95,
                        orderNum: 3,
                        duration: 115,
                    },
                ],
                {
                    home: [
                        {
                            clanTag: '#HOME',
                            playerTag: '#H3',
                            playerName: 'Hero3',
                            townhallLevel: 14,
                            mapPosition: 25,
                        },
                        {
                            clanTag: '#HOME',
                            playerTag: '#H1',
                            playerName: 'Hero1',
                            townhallLevel: 16,
                            mapPosition: 3,
                        },
                        {
                            clanTag: '#HOME',
                            playerTag: '#H2',
                            playerName: 'Hero2',
                            townhallLevel: 15,
                            mapPosition: 10,
                        },
                    ],
                    opponent: [
                        {
                            clanTag: '#OPP-GAPS',
                            playerTag: '#O3',
                            playerName: 'Opp3',
                            townhallLevel: 14,
                            mapPosition: 40,
                        },
                        {
                            clanTag: '#OPP-GAPS',
                            playerTag: '#O1',
                            playerName: 'Opp1',
                            townhallLevel: 16,
                            mapPosition: 2,
                        },
                        {
                            clanTag: '#OPP-GAPS',
                            playerTag: '#O2',
                            playerName: 'Opp2',
                            townhallLevel: 15,
                            mapPosition: 7,
                        },
                    ],
                },
            );

            // Mirror detection uses normalized positions (1 vs 1 is mirror; 2 vs 3 is violation)
            expect(repo.getPlayersWithFirstAttackNotOnMirror(ref)).toEqual([
                {
                    attackerTag: '#H2',
                    attackerName: 'Hero2',
                    attackerPosition: 2,
                    defenderPosition: 3,
                },
            ]);
            expect(repo.getClanwarDisciplineStats(ref)).toEqual({
                playersWithoutAttacks: 1,
                playersWithOneAttack: 1,
                firstAttacksNotOnMirror: 1,
            });
            // Best attacks also report normalized positions rather than raw gapped positions
            expect(repo.getBestAttacks(ref)).toEqual([
                {
                    attackerTag: '#H1',
                    attackerName: 'Hero1',
                    stars: 3,
                    destructionPercentage: 100,
                    attackerPosition: 1,
                    defenderPosition: 1,
                },
                {
                    attackerTag: '#H2',
                    attackerName: 'Hero2',
                    stars: 3,
                    destructionPercentage: 95,
                    attackerPosition: 2,
                    defenderPosition: 2,
                },
                {
                    attackerTag: '#H2',
                    attackerName: 'Hero2',
                    stars: 2,
                    destructionPercentage: 88,
                    attackerPosition: 2,
                    defenderPosition: 3,
                },
            ]);
            // By contrast, getWarMemberAttackCounts returns raw map_position from war_members
            expect(repo.getWarMemberAttackCounts(ref)).toEqual([
                { playerTag: '#H1', playerName: 'Hero1', mapPosition: 3, attacksUsed: 1 },
                { playerTag: '#H2', playerName: 'Hero2', mapPosition: 10, attacksUsed: 2 },
                { playerTag: '#H3', playerName: 'Hero3', mapPosition: 25, attacksUsed: 0 },
            ]);
        });

        it('characterizes countSkippedIncompleteClanwars and getClanwarAnalyticsWindowBounds exact boundary semantics', () => {
            const { db, repo } = setup();
            const leagueRepo = new ClanwarsLeagueRepo(db);
            const seasonId = leagueRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-12' });

            const saveWar = (
                uid: string,
                prep: number,
                end: number,
                state: string,
                overrides: Partial<Clanwar> = {},
            ) =>
                repo.saveCompleteClanwarData(
                    makeWar({
                        warUID: uid,
                        state,
                        warType: WarTypes.Regular,
                        preparationStartTime: prep,
                        startTime: prep + 100,
                        endTime: end,
                        ...overrides,
                    }),
                    {
                        home: makeHomeClan({ clanTag: overrides.clanTag ?? '#HOME' }),
                        opponent: makeOpponentClan({ clanTag: `#OPP-${uid}` }),
                    },
                    [],
                    { home: [], opponent: [] },
                );

            // Two complete previous regular wars: prep 2_000 and 4_000
            saveWar('wb-c1', 2_000, 2_500, 'warEnded');
            saveWar('wb-c2', 4_000, 4_500, 'warEnded');

            // 1) Incomplete war strictly older than oldest included complete war (1_999 < 2_000)
            saveWar('wb-inc-before-window', 1_999, 2_200, 'inWar');
            // 2) Incomplete war at exact inclusive lower boundary (2_000 === oldest included)
            saveWar('wb-inc-at-lower-bound', 2_000, 2_600, 'inWar');
            // 3) Incomplete war with state='warEnded' but is_complete=0 inside window
            const incEndedRef = saveWar('wb-inc-ended-flag0', 3_000, 3_500, 'warEnded');
            db.connection
                .prepare('UPDATE wars SET is_complete = 0 WHERE war_id = ?;')
                .run(incEndedRef.warId);
            // 4) Incomplete war with end_time === current.end_time (5_500)
            saveWar('wb-inc-end-eq', 3_200, 5_500, 'inWar');
            // 5) Incomplete war with end_time === current.end_time + 1 (5_501)
            saveWar('wb-inc-end-gt', 3_300, 5_501, 'inWar');
            // 6) Incomplete war at exact upper prep boundary (5_000 === current.prep) -> excluded (<)
            saveWar('wb-inc-at-upper-bound', 5_000, 5_200, 'inWar');
            // 7) Incomplete CWL war inside window -> excluded
            saveWar('wb-inc-cwl', 3_500, 4_000, 'inWar', {
                warType: WarTypes.CWL,
                seasonId,
                roundNumber: 1,
            });
            // 8) Incomplete regular war for #OTHER clan inside window -> excluded
            saveWar('wb-inc-other', 3_500, 4_000, 'inWar', { clanTag: '#OTHER' });

            const current = saveWar('wb-current', 5_000, 5_500, 'warEnded');
            const cwlCurrent = saveWar('wb-current-cwl', 5_000, 5_500, 'warEnded', {
                warType: WarTypes.CWL,
                seasonId,
                roundNumber: 2,
            });

            // limit <= 0 and non-regular / missing currentWar
            expect(repo.countSkippedIncompleteClanwars(current, 0)).toBe(0);
            expect(repo.countSkippedIncompleteClanwars(current, -2)).toBe(0);
            expect(repo.getClanwarAnalyticsWindowBounds(current, 0)).toBeNull();
            expect(repo.getClanwarAnalyticsWindowBounds(current, -2)).toBeNull();
            expect(repo.countSkippedIncompleteClanwars(cwlCurrent, 2)).toBe(0);
            expect(repo.getClanwarAnalyticsWindowBounds(cwlCurrent, 2)).toBeNull();
            expect(repo.countSkippedIncompleteClanwars({ ...current, warId: 999_999 }, 2)).toBe(0);
            expect(
                repo.getClanwarAnalyticsWindowBounds({ ...current, warId: 999_999 }, 2),
            ).toBeNull();

            // Full window (limit = 2 => oldest complete prep = 2_000):
            // Default cutoff uses cw.end_time (5_500): counts wb-inc-at-lower-bound + wb-inc-ended-flag0 + wb-inc-end-eq = 3
            expect(repo.countSkippedIncompleteClanwars(current, 2)).toBe(3);
            // Explicit nowEpochSeconds = 5_499 excludes wb-inc-end-eq (end_time 5_500 > 5_499) -> 2
            expect(repo.countSkippedIncompleteClanwars(current, 2, 5_499)).toBe(2);
            // Explicit nowEpochSeconds = 5_500 includes wb-inc-end-eq -> 3
            expect(repo.countSkippedIncompleteClanwars(current, 2, 5_500)).toBe(3);
            // Explicit nowEpochSeconds = 5_501 also includes wb-inc-end-gt -> 4
            expect(repo.countSkippedIncompleteClanwars(current, 2, 5_501)).toBe(4);
            expect(repo.getClanwarAnalyticsWindowBounds(current, 2)).toEqual({
                periodStart: 2_000,
                periodEnd: 5_500,
            });

            // Underfilled window (limit = 3, only 2 complete wars): window opens to 0 and also includes wb-inc-before-window
            expect(repo.countSkippedIncompleteClanwars(current, 3)).toBe(4);
            expect(repo.getClanwarAnalyticsWindowBounds(current, 3)).toEqual({
                periodStart: 0,
                periodEnd: 5_500,
            });

            // Special fallback: when current war has end_time === 0 and nowEpochSeconds is omitted, ELSE 1 includes future end_time
            const zeroEndCurrent = saveWar('wb-current-zero-end', 5_000, 0, 'warEnded');
            expect(repo.countSkippedIncompleteClanwars(zeroEndCurrent, 2)).toBe(4);
            expect(repo.getClanwarAnalyticsWindowBounds(zeroEndCurrent, 2)).toEqual({
                periodStart: 2_000,
                periodEnd: 0,
            });
        });
    });
});
