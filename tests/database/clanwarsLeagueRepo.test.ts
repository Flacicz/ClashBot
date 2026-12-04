import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseError } from '../../src/common/errors.js';
import {
    ClansRepo,
    ClanType,
    ClanwarRepo,
    ClanwarsLeagueRepo,
    Database,
    MigratorManager,
    TransactionManager,
    WarTypes,
    type ClanwarsLeagueMember,
    type ClanwarsLeagueSeason,
} from '../../src/database/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');

function createMigratedDb(): {
    db: Database;
    transactions: TransactionManager;
    warRepo: ClanwarRepo;
    cwlRepo: ClanwarsLeagueRepo;
} {
    const db = new Database(':memory:');
    const transactions = new TransactionManager(db);
    const migrator = new MigratorManager(db, transactions);
    migrator.migrate(REAL_MIGRATIONS_PATH);
    return {
        db,
        transactions,
        warRepo: new ClanwarRepo(db),
        cwlRepo: new ClanwarsLeagueRepo(db),
    };
}

function rowCount(db: Database, tableName: string): number {
    const row = db.connection
        .prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM ${tableName};`)
        .get();
    return row?.count ?? 0;
}

describe('ClanwarsLeagueRepo', () => {
    const openDatabases: Database[] = [];

    function setup() {
        const ctx = createMigratedDb();
        openDatabases.push(ctx.db);
        return ctx;
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
    });

    it('saves CWL season and members, links CWL rounds, and loads round info', () => {
        const { db, warRepo, cwlRepo } = setup();
        db.exec("INSERT INTO clans(tag, name) VALUES ('#HOME', 'Home Clan');");

        const season: ClanwarsLeagueSeason = {
            clanTag: '#HOME',
            seasonId: '2026-11',
        };
        const members: ClanwarsLeagueMember[] = [
            {
                playerTag: '#P1',
                playerName: 'Alice',
                townhallLevel: 16,
                clanTag: '#HOME',
                seasonId: '2026-11',
            },
            {
                playerTag: '#P2',
                playerName: 'Bob',
                townhallLevel: 15,
                clanTag: '#HOME',
                seasonId: '2026-11',
            },
        ];

        const cwlSeasonId = cwlRepo.saveCompleteCWLData(season, members);
        expect(cwlSeasonId).toBeGreaterThan(0);
        expect(rowCount(db, 'cwl_seasons')).toBe(1);
        expect(rowCount(db, 'cwl_season_members')).toBe(2);

        const round1Ref = warRepo.saveCompleteClanwarData(
            {
                warUID: 'cwl-2026-11-r1',
                clanTag: '#HOME',
                state: 'warEnded',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 1_700_000_000,
                startTime: 1_700_086_400,
                endTime: 1_700_172_800,
                seasonId: cwlSeasonId,
                roundNumber: 1,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 40,
                    destructionPercentage: 95.2,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP1',
                    clanName: 'Opp One',
                    clanLevel: 14,
                    attacksCount: 14,
                    stars: 35,
                    destructionPercentage: 88.0,
                },
            },
            [],
            { home: [], opponent: [] },
        );

        const round2Ref = warRepo.saveCompleteClanwarData(
            {
                warUID: 'cwl-2026-11-r2',
                clanTag: '#HOME',
                state: 'warEnded',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 1_700_172_800,
                startTime: 1_700_259_200,
                endTime: 1_700_345_600,
                seasonId: cwlSeasonId,
                roundNumber: 2,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 42,
                    destructionPercentage: 96.8,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP2',
                    clanName: 'Opp Two',
                    clanLevel: 14,
                    attacksCount: 13,
                    stars: 30,
                    destructionPercentage: 80.5,
                },
            },
            [],
            { home: [], opponent: [] },
        );

        expect(cwlRepo.getRoundInfo(round1Ref)).toEqual({
            season: String(cwlSeasonId),
            roundNumber: 1,
        });
        expect(cwlRepo.getRoundInfo(round2Ref)).toEqual({
            season: String(cwlSeasonId),
            roundNumber: 2,
        });

        const roundDetails = warRepo.getWarRoundDetails(round1Ref);
        expect(roundDetails.home.stars).toBe(40);
        expect(roundDetails.opponent.clanTag).toBe('#OPP1');
        expect(roundDetails.attackStats.maxAttacks).toBe(15);
    });

    it('is idempotent when re-saving the same CWL season and overlapping members', () => {
        const { db, cwlRepo } = setup();
        db.exec("INSERT INTO clans(tag, name) VALUES ('#HOME', 'Home Clan');");

        const season: ClanwarsLeagueSeason = { clanTag: '#HOME', seasonId: '2026-11' };
        const initialMembers: ClanwarsLeagueMember[] = [
            {
                playerTag: '#P1',
                playerName: 'Alice',
                townhallLevel: 16,
                clanTag: '#HOME',
                seasonId: '2026-11',
            },
        ];

        const firstId = cwlRepo.saveCompleteCWLData(season, initialMembers);
        const secondId = cwlRepo.saveCompleteCWLData(season, [
            ...initialMembers,
            {
                playerTag: '#P2',
                playerName: 'Bob',
                townhallLevel: 15,
                clanTag: '#HOME',
                seasonId: '2026-11',
            },
        ]);

        expect(secondId).toBe(firstId);
        expect(rowCount(db, 'cwl_seasons')).toBe(1);
        expect(rowCount(db, 'cwl_season_members')).toBe(2);
    });

    it('handles empty member list without error and enforces foreign keys and missing-row errors', () => {
        const { db, warRepo, cwlRepo } = setup();
        db.exec("INSERT INTO clans(tag, name) VALUES ('#HOME', 'Home Clan');");

        const seasonId = cwlRepo.saveCompleteCWLData({ clanTag: '#HOME', seasonId: '2026-12' }, []);
        expect(seasonId).toBeGreaterThan(0);
        expect(rowCount(db, 'cwl_seasons')).toBe(1);
        expect(rowCount(db, 'cwl_season_members')).toBe(0);

        // Missing clan_tag violates FK on cwl_seasons
        expect(() => cwlRepo.saveCWLSeason({ clanTag: '#UNKNOWN', seasonId: '2026-12' })).toThrow(
            DatabaseError,
        );

        // Missing war_id in getRoundInfo throws DatabaseError
        expect(() =>
            cwlRepo.getRoundInfo({
                clanTag: '#HOME',
                warId: 9999,
                homeClanId: 9998,
                opponentClanId: 9997,
            }),
        ).toThrow(DatabaseError);

        // Regular war with NULL season_id and round_number maps cleanly to { season: '', roundNumber: 0 }
        const regularRef = warRepo.saveCompleteClanwarData(
            {
                warUID: 'regular-war-null-cwl',
                clanTag: '#HOME',
                state: 'warEnded',
                warType: WarTypes.Regular,
                teamSize: 5,
                attacksPerMember: 2,
                preparationStartTime: 1_700_000_000,
                startTime: 1_700_086_400,
                endTime: 1_700_172_800,
                seasonId: null,
                roundNumber: null,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    clanLevel: 15,
                    attacksCount: 0,
                    stars: 0,
                    destructionPercentage: 0,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP',
                    clanName: 'Opp Clan',
                    clanLevel: 14,
                    attacksCount: 0,
                    stars: 0,
                    destructionPercentage: 0,
                },
            },
            [],
            { home: [], opponent: [] },
        );

        expect(cwlRepo.getRoundInfo(regularRef)).toEqual({
            season: '',
            roundNumber: 0,
        });

        // Deleting clan is blocked while wars reference it (ON DELETE NO ACTION),
        // and cascades to cwl_seasons and cwl_season_members once wars are removed
        cwlRepo.saveCWLMembers(seasonId, [
            {
                playerTag: '#P1',
                playerName: 'Alice',
                townhallLevel: 16,
                clanTag: '#HOME',
                seasonId: '2026-12',
            },
        ]);
        expect(rowCount(db, 'cwl_season_members')).toBe(1);
        expect(() => {
            db.exec("DELETE FROM clans WHERE tag = '#HOME';");
        }).toThrow(DatabaseError);

        db.exec("DELETE FROM wars WHERE clan_tag = '#HOME';");
        db.exec("DELETE FROM clans WHERE tag = '#HOME';");
        expect(rowCount(db, 'cwl_seasons')).toBe(0);
        expect(rowCount(db, 'cwl_season_members')).toBe(0);
    });

    it('computes season progress summary over completed rounds only, respects round gaps and clan isolation, and reports latest CWL observation time', () => {
        const { db, warRepo, cwlRepo } = setup();
        db.exec("INSERT INTO clans(tag, name) VALUES ('#HOME', 'Home Clan');");
        db.exec("INSERT INTO clans(tag, name) VALUES ('#OTHER', 'Other Clan');");

        expect(cwlRepo.getLatestCwlObservedAt('#HOME')).toBeNull();

        const seasonId = cwlRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-11' });
        const otherSeasonId = cwlRepo.saveCWLSeason({ clanTag: '#OTHER', seasonId: '2026-11' });

        // Empty season before any completed rounds
        expect(cwlRepo.getSeasonProgressSummary('#HOME', seasonId)).toEqual({
            seasonLabel: '2026-11',
            completedRounds: 0,
            victories: 0,
            defeats: 0,
            draws: 0,
            totalStars: 0,
        });

        // Round 1: victory by destruction percentage on equal stars
        warRepo.saveCompleteClanwarData(
            {
                warUID: '#HOME_#HOME_#OPP1_1',
                clanTag: '#HOME',
                state: 'warEnded',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 1_700_000_000,
                startTime: 1_700_050_000,
                endTime: 1_700_100_000,
                seasonId,
                roundNumber: 1,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 35,
                    destructionPercentage: 90.5,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP1',
                    clanName: 'Opp 1',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 35,
                    destructionPercentage: 88.2,
                },
            },
            [],
            { home: [], opponent: [] },
            1_700_100_500,
        );

        // Round 2 skipped (#43); Round 3: defeat
        warRepo.saveCompleteClanwarData(
            {
                warUID: '#HOME_#HOME_#OPP3_3',
                clanTag: '#HOME',
                state: 'warEnded',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 1_700_200_000,
                startTime: 1_700_250_000,
                endTime: 1_700_300_000,
                seasonId,
                roundNumber: 3,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 30,
                    destructionPercentage: 80.0,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP3',
                    clanName: 'Opp 3',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 33,
                    destructionPercentage: 85.0,
                },
            },
            [],
            { home: [], opponent: [] },
            1_700_300_500,
        );

        // Round 4: exact draw
        warRepo.saveCompleteClanwarData(
            {
                warUID: '#HOME_#HOME_#OPP4_4',
                clanTag: '#HOME',
                state: 'warEnded',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 1_700_400_000,
                startTime: 1_700_450_000,
                endTime: 1_700_500_000,
                seasonId,
                roundNumber: 4,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 32,
                    destructionPercentage: 82.0,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP4',
                    clanName: 'Opp 4',
                    clanLevel: 15,
                    attacksCount: 15,
                    stars: 32,
                    destructionPercentage: 82.0,
                },
            },
            [],
            { home: [], opponent: [] },
            1_700_500_500,
        );

        // Round 5: active inWar (must NOT be counted in completed rounds)
        warRepo.saveCompleteClanwarData(
            {
                warUID: '#HOME_#HOME_#OPP5_5',
                clanTag: '#HOME',
                state: 'inWar',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 1_700_600_000,
                startTime: 1_700_650_000,
                endTime: 1_700_700_000,
                seasonId,
                roundNumber: 5,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#HOME',
                    clanName: 'Home Clan',
                    clanLevel: 15,
                    attacksCount: 5,
                    stars: 14,
                    destructionPercentage: 30.0,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP5',
                    clanName: 'Opp 5',
                    clanLevel: 15,
                    attacksCount: 4,
                    stars: 10,
                    destructionPercentage: 25.0,
                },
            },
            [],
            { home: [], opponent: [] },
            1_700_660_000,
        );

        // Incomplete ended round (is_complete = 0) must be excluded
        db.connection
            .prepare(
                `INSERT INTO wars(war_uid, clan_tag, state, war_type, team_size, attacks_per_member, preparation_start_time, start_time, end_time, season_id, round_number, is_complete, last_observed_at)
                 VALUES ('#HOME_incomplete_r2', '#HOME', 'warEnded', 'cwl', 15, 1, 1700100000, 1700150000, 1700200000, ?, 2, 0, 1700200100);`,
            )
            .run(seasonId);

        // Other clan's completed round in its own season must not leak
        warRepo.saveCompleteClanwarData(
            {
                warUID: '#OTHER_#OTHER_#OPP9_1',
                clanTag: '#OTHER',
                state: 'warEnded',
                warType: WarTypes.CWL,
                teamSize: 15,
                attacksPerMember: 1,
                preparationStartTime: 1_700_000_000,
                startTime: 1_700_050_000,
                endTime: 1_700_100_000,
                seasonId: otherSeasonId,
                roundNumber: 1,
            },
            {
                home: {
                    side: ClanType.Home,
                    clanTag: '#OTHER',
                    clanName: 'Other Clan',
                    clanLevel: 10,
                    attacksCount: 15,
                    stars: 45,
                    destructionPercentage: 100,
                },
                opponent: {
                    side: ClanType.Opponent,
                    clanTag: '#OPP9',
                    clanName: 'Opp 9',
                    clanLevel: 10,
                    attacksCount: 10,
                    stars: 20,
                    destructionPercentage: 50,
                },
            },
            [],
            { home: [], opponent: [] },
            1_700_999_000,
        );

        expect(cwlRepo.getSeasonProgressSummary('#HOME', seasonId)).toEqual({
            seasonLabel: '2026-11',
            completedRounds: 3,
            victories: 1,
            defeats: 1,
            draws: 1,
            totalStars: 97,
        });
        expect(cwlRepo.getSeasonProgressSummary('#HOME', 999999)).toEqual({
            seasonLabel: null,
            completedRounds: 0,
            victories: 0,
            defeats: 0,
            draws: 0,
            totalStars: 0,
        });
        expect(cwlRepo.getLatestCwlObservedAt('#HOME')).toBe(1_700_660_000);
    });

    it('loads only completed CWL warEnded round numbers for a specific clan and season', () => {
        const { db, warRepo, cwlRepo } = setup();
        const clansRepo = new ClansRepo(db);

        clansRepo.insertMinimalClan('#HOME');
        clansRepo.insertMinimalClan('#OTHER');

        const currentSeasonId = cwlRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-11' });
        const previousSeasonId = cwlRepo.saveCWLSeason({ clanTag: '#HOME', seasonId: '2026-10' });
        const otherClanSeasonId = cwlRepo.saveCWLSeason({
            clanTag: '#OTHER',
            seasonId: '2026-11',
        });

        // Empty before any rounds exist
        expect(cwlRepo.getCompletedRoundNumbers('#HOME', '2026-11')).toEqual(new Set());
        expect(cwlRepo.getCompletedRoundNumbers('#HOME', '2099-01')).toEqual(new Set());

        const saveRound = (
            clanTag: string,
            warUID: string,
            state: string,
            warType: (typeof WarTypes)[keyof typeof WarTypes],
            seasonId: number | null,
            roundNumber: number | null,
            prepTime: number,
        ): void => {
            warRepo.saveCompleteClanwarData(
                {
                    warUID,
                    clanTag,
                    state,
                    warType,
                    teamSize: 15,
                    attacksPerMember: warType === WarTypes.CWL ? 1 : 2,
                    preparationStartTime: prepTime,
                    startTime: prepTime + 10_000,
                    endTime: prepTime + 20_000,
                    seasonId,
                    roundNumber,
                },
                {
                    home: {
                        side: ClanType.Home,
                        clanTag,
                        clanName: 'Home',
                        clanLevel: 10,
                        attacksCount: 15,
                        stars: 30,
                        destructionPercentage: 80,
                    },
                    opponent: {
                        side: ClanType.Opponent,
                        clanTag: '#OPP',
                        clanName: 'Opp',
                        clanLevel: 10,
                        attacksCount: 15,
                        stars: 25,
                        destructionPercentage: 70,
                    },
                },
                [],
                { home: [], opponent: [] },
                prepTime + 25_000,
            );
        };

        // Completed CWL rounds 1 and 4 for (#HOME, 2026-11) -> MUST be included
        saveRound('#HOME', '#HOME_r1', 'warEnded', WarTypes.CWL, currentSeasonId, 1, 1_700_000_000);
        saveRound('#HOME', '#HOME_r4', 'warEnded', WarTypes.CWL, currentSeasonId, 4, 1_700_300_000);

        // Active rounds (inWar / preparation) -> MUST be excluded
        saveRound('#HOME', '#HOME_r5', 'inWar', WarTypes.CWL, currentSeasonId, 5, 1_700_400_000);
        saveRound(
            '#HOME',
            '#HOME_r6',
            'preparation',
            WarTypes.CWL,
            currentSeasonId,
            6,
            1_700_500_000,
        );

        // Incomplete warEnded round (is_complete = 0) -> MUST be excluded
        db.connection
            .prepare(
                `INSERT INTO wars(war_uid, clan_tag, state, war_type, team_size, attacks_per_member, preparation_start_time, start_time, end_time, season_id, round_number, is_complete, last_observed_at)
                 VALUES ('#HOME_r2_incomplete', '#HOME', 'warEnded', 'cwl', 15, 1, 1700100000, 1700110000, 1700120000, ?, 2, 0, 1700125000);`,
            )
            .run(currentSeasonId);

        // Regular war -> MUST be excluded
        saveRound('#HOME', '#HOME_reg', 'warEnded', WarTypes.Regular, null, null, 1_699_000_000);

        // Previous season of same clan -> MUST be excluded from 2026-11
        saveRound(
            '#HOME',
            '#HOME_prev_r3',
            'warEnded',
            WarTypes.CWL,
            previousSeasonId,
            3,
            1_698_000_000,
        );

        // Other clan in the same season label '2026-11' -> MUST be excluded from #HOME
        saveRound(
            '#OTHER',
            '#OTHER_r2',
            'warEnded',
            WarTypes.CWL,
            otherClanSeasonId,
            2,
            1_700_100_000,
        );

        expect(cwlRepo.getCompletedRoundNumbers('#HOME', '2026-11')).toEqual(new Set([1, 4]));
        expect(cwlRepo.getCompletedRoundNumbers('#HOME', '2026-10')).toEqual(new Set([3]));
        expect(cwlRepo.getCompletedRoundNumbers('#OTHER', '2026-11')).toEqual(new Set([2]));
    });
});
