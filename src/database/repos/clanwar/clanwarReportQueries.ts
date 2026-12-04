import { DatabaseError } from '../../../common/errors.js';
import { type SqliteConnection } from '../../database.js';
import { toDatabaseError } from '../../sqliteErrors.js';
import {
    calculateClanwarOutcome,
    type ActiveWarMemberAttackCount,
    type BestAttack,
    type ClanwarAttackStats,
    type ClanwarDisciplineStats,
    type ClanwarOverview,
    type ClanwarOverviews,
    type ClanwarReference,
    type ClanwarResultReportData,
    type ClanwarSlacker,
    type ClanwarWarStats,
    type NotMirrorAttack,
    type WarRoundDetails,
} from './types.js';

const NORMALIZED_MEMBERS_CTE = `normalized_members AS (
        SELECT
            wm.war_id,
            wm.war_clan_id,
            wm.player_tag,
            ROW_NUMBER() OVER (
                PARTITION BY wm.war_id, wm.war_clan_id
                ORDER BY wm.map_position
            ) AS normalized_position
        FROM war_members AS wm
        WHERE wm.war_id = ?
    )`;

const GET_CLANWAR_OVERVIEW_SQL = `
    SELECT
        clan_tag,
        clan_name,
        stars,
        destruction_percentage
    FROM war_clans
    WHERE war_id = ? AND war_clan_id = ?;
`;

const GET_CLANWAR_ATTACK_STATS_SQL = `
    SELECT
        w.team_size,
        w.attacks_per_member,

        COUNT(a.attack_id) AS attacks_count,
        COALESCE(SUM(a.stars), 0) AS total_attack_stars,

        COALESCE(AVG(a.destruction_percentage), 0) AS avg_destruction,

        COALESCE(SUM(a.stars = 3), 0) AS three_stars,
        COALESCE(SUM(a.stars = 2), 0) AS two_stars,
        COALESCE(SUM(a.stars = 1), 0) AS one_star,
        COALESCE(SUM(a.stars = 0), 0) AS zero_stars
    FROM wars AS w
    LEFT JOIN attacks AS a
        ON a.war_id = w.war_id
       AND a.attacker_war_clan_id = ?
    WHERE w.war_id = ?
    GROUP BY
        w.war_id,
        w.team_size,
        w.attacks_per_member;
`;

const GET_BEST_ATTACKS_SQL = `
    WITH ${NORMALIZED_MEMBERS_CTE},
    filtered_attacks AS (
        SELECT
            a.war_id,
            a.attacker_war_clan_id,
            a.defender_war_clan_id,
            a.attacker_tag,
            wm.player_name,
            a.defender_tag,
            a.order_num,
            a.stars,
            a.destruction_percentage
        FROM attacks AS a
        JOIN war_members AS wm
            ON wm.player_tag = a.attacker_tag
           AND wm.war_id = a.war_id
           AND wm.war_clan_id = a.attacker_war_clan_id
        WHERE a.war_id = ?
          AND a.attacker_war_clan_id = ?
    )
    SELECT
        fa.attacker_tag,
        fa.player_name,
        fa.stars,
        fa.destruction_percentage,
        attacker_members.normalized_position AS attacker_position,
        defender_members.normalized_position AS defender_position
    FROM filtered_attacks AS fa
    JOIN normalized_members AS attacker_members
        ON attacker_members.war_id = fa.war_id
       AND attacker_members.war_clan_id = fa.attacker_war_clan_id
       AND attacker_members.player_tag = fa.attacker_tag
    JOIN normalized_members AS defender_members
        ON defender_members.war_id = fa.war_id
       AND defender_members.war_clan_id = fa.defender_war_clan_id
       AND defender_members.player_tag = fa.defender_tag
    ORDER BY
        fa.stars DESC,
        fa.destruction_percentage DESC,
        fa.order_num ASC
    LIMIT 3;
`;

const GET_SLACKERS_NO_ATTACKS_SQL = `
    SELECT
        wm.player_tag,
        wm.player_name
    FROM war_members wm
    LEFT JOIN attacks a
        ON a.attacker_tag = wm.player_tag
       AND a.war_id = wm.war_id
       AND a.attacker_war_clan_id = wm.war_clan_id
    WHERE wm.war_id = ? AND wm.war_clan_id = ? AND a.attack_id IS NULL;
`;

const GET_SLACKERS_ONE_ATTACK_SQL = `
    SELECT
        wm.player_tag,
        wm.player_name
    FROM war_members wm
    JOIN attacks a
        ON a.attacker_tag = wm.player_tag
       AND a.war_id = wm.war_id
       AND a.attacker_war_clan_id = wm.war_clan_id
    WHERE wm.war_id = ? AND wm.war_clan_id = ?
    GROUP BY wm.player_tag
    HAVING COUNT(a.attack_id) = 1;
`;

const GET_FIRST_ATTACK_NOT_ON_MIRROR_SQL = `
    WITH ${NORMALIZED_MEMBERS_CTE},
    filtered_attacks AS (
        SELECT
            a.war_id,
            a.attacker_war_clan_id,
            a.defender_war_clan_id,
            a.attacker_tag,
            wm.player_name,
            a.defender_tag,
            a.order_num
        FROM attacks AS a
        JOIN war_members AS wm
            ON wm.player_tag = a.attacker_tag
           AND wm.war_id = a.war_id
           AND wm.war_clan_id = a.attacker_war_clan_id
        WHERE a.war_id = ?
          AND a.attacker_war_clan_id = ?
    ),
    ranked_attacks AS (
        SELECT
            filtered_attacks.*,
            ROW_NUMBER() OVER (
                PARTITION BY attacker_tag
                ORDER BY order_num
            ) AS attack_number
        FROM filtered_attacks
    ),
    first_attacks AS (
        SELECT *
        FROM ranked_attacks
        WHERE attack_number = 1
    )
    SELECT
        fa.attacker_tag,
        fa.player_name,
        fa.defender_tag,
        attacker_members.normalized_position AS attacker_position,
        defender_members.normalized_position AS defender_position
    FROM first_attacks AS fa
    JOIN normalized_members AS attacker_members
        ON attacker_members.war_id = fa.war_id
       AND attacker_members.war_clan_id = fa.attacker_war_clan_id
       AND attacker_members.player_tag = fa.attacker_tag
    JOIN normalized_members AS defender_members
        ON defender_members.war_id = fa.war_id
       AND defender_members.war_clan_id = fa.defender_war_clan_id
       AND defender_members.player_tag = fa.defender_tag
    WHERE attacker_members.normalized_position
       <> defender_members.normalized_position;
`;

const GET_DISCIPLINE_STATS_SQL = `
    WITH member_attack_counts AS (
        SELECT
            wm.player_tag,
            COUNT(a.attack_id) AS attack_count
        FROM war_members AS wm
        LEFT JOIN attacks AS a
            ON a.attacker_tag = wm.player_tag
           AND a.war_id = wm.war_id
           AND a.attacker_war_clan_id = wm.war_clan_id
        WHERE wm.war_id = ? AND wm.war_clan_id = ?
        GROUP BY wm.player_tag
    ),
    ${NORMALIZED_MEMBERS_CTE},
    ranked_attacks AS (
        SELECT
            a.war_id,
            a.attacker_war_clan_id,
            a.defender_war_clan_id,
            a.attacker_tag,
            a.defender_tag,
            ROW_NUMBER() OVER (
                PARTITION BY a.attacker_tag
                ORDER BY a.order_num
            ) AS attack_number
        FROM attacks AS a
        WHERE a.war_id = ? AND a.attacker_war_clan_id = ?
    ),
    first_attacks AS (
        SELECT *
        FROM ranked_attacks
        WHERE attack_number = 1
    )
    SELECT
        COALESCE((
            SELECT SUM(attack_count = 0)
            FROM member_attack_counts
        ), 0) AS players_without_attacks,
        COALESCE((
            SELECT SUM(attack_count = 1)
            FROM member_attack_counts
        ), 0) AS players_with_one_attack,
        COALESCE((
            SELECT COUNT(*)
            FROM first_attacks AS fa
            JOIN normalized_members AS attacker_members
                ON attacker_members.war_id = fa.war_id
               AND attacker_members.war_clan_id = fa.attacker_war_clan_id
               AND attacker_members.player_tag = fa.attacker_tag
            JOIN normalized_members AS defender_members
                ON defender_members.war_id = fa.war_id
               AND defender_members.war_clan_id = fa.defender_war_clan_id
               AND defender_members.player_tag = fa.defender_tag
            WHERE attacker_members.normalized_position
               <> defender_members.normalized_position
        ), 0) AS first_attacks_not_on_mirror;
`;

export const GET_ACTIVE_WAR_HOME_MEMBER_ATTACK_COUNTS_SQL = `
    SELECT
        wm.player_tag,
        wm.player_name,
        wm.map_position,
        COUNT(a.attack_id) AS attacks_used
    FROM war_members AS wm
    LEFT JOIN attacks AS a
        ON a.war_id = wm.war_id
       AND a.attacker_war_clan_id = wm.war_clan_id
       AND a.attacker_tag = wm.player_tag
    WHERE wm.war_id = ?
      AND wm.war_clan_id = ?
    GROUP BY wm.war_member_id, wm.player_tag, wm.player_name, wm.map_position
    ORDER BY wm.map_position ASC, wm.player_tag ASC;
`;

export class ClanwarReportQueries {
    private readonly getConnection: () => SqliteConnection;

    constructor(getConnection: () => SqliteConnection) {
        this.getConnection = getConnection;
    }

    private get connection(): SqliteConnection {
        return this.getConnection();
    }

    getClanwarOverviews(reference: ClanwarReference): ClanwarOverviews {
        const loadOverview = (warClanId: number): ClanwarOverview => {
            try {
                const row = this.connection
                    .prepare<
                        [number, number],
                        {
                            clan_tag: string;
                            clan_name: string;
                            stars: number;
                            destruction_percentage: number;
                        }
                    >(GET_CLANWAR_OVERVIEW_SQL)
                    .get(reference.warId, warClanId);

                if (row === undefined) {
                    throw new DatabaseError(
                        `[ClanwarRepo] Failed to load clanwar overview (war_id = ${String(reference.warId)}, war_clan_id = ${String(warClanId)}): row not found`,
                    );
                }

                return {
                    clanTag: row.clan_tag,
                    clanName: row.clan_name,
                    stars: row.stars,
                    destructionPercentage: row.destruction_percentage,
                };
            } catch (error: unknown) {
                throw toDatabaseError(
                    error,
                    `[ClanwarRepo] Failed to load clanwar overview (war_id = ${String(reference.warId)}, war_clan_id = ${String(warClanId)})`,
                    { warId: reference.warId, warClanId },
                );
            }
        };

        return {
            home: loadOverview(reference.homeClanId),
            opponent: loadOverview(reference.opponentClanId),
        };
    }

    getClanwarAttackStats(reference: ClanwarReference): ClanwarAttackStats {
        try {
            const row = this.connection
                .prepare<
                    [number, number],
                    {
                        team_size: number;
                        attacks_per_member: number;
                        attacks_count: number;
                        total_attack_stars: number;
                        avg_destruction: number;
                        three_stars: number;
                        two_stars: number;
                        one_star: number;
                        zero_stars: number;
                    }
                >(GET_CLANWAR_ATTACK_STATS_SQL)
                .get(reference.homeClanId, reference.warId);

            if (row === undefined) {
                throw new DatabaseError(
                    `[ClanwarRepo] Failed to load clanwar attack stats (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)}): row not found`,
                );
            }

            const attacksUsed = row.attacks_count;
            const totalAttackStars = row.total_attack_stars;

            return {
                attacksUsed,
                maxAttacks: row.team_size * row.attacks_per_member,
                teamSize: row.team_size,
                totalAttackStars,
                averageStars: attacksUsed === 0 ? 0.0 : totalAttackStars / attacksUsed,
                averageDestruction: row.avg_destruction,
                threeStarAttacks: row.three_stars,
                twoStarAttacks: row.two_stars,
                oneStarAttacks: row.one_star,
                zeroStarAttacks: row.zero_stars,
            };
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load clanwar attack stats (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }

    getBestAttacks(reference: ClanwarReference): BestAttack[] {
        try {
            const rows = this.connection
                .prepare<
                    [number, number, number],
                    {
                        attacker_tag: string;
                        player_name: string;
                        stars: number;
                        destruction_percentage: number;
                        attacker_position: number;
                        defender_position: number;
                    }
                >(GET_BEST_ATTACKS_SQL)
                .all(reference.warId, reference.warId, reference.homeClanId);

            return rows.map((row) => ({
                attackerTag: row.attacker_tag,
                attackerName: row.player_name,
                stars: row.stars,
                destructionPercentage: row.destruction_percentage,
                attackerPosition: row.attacker_position,
                defenderPosition: row.defender_position,
            }));
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load clanwar best attacks (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }

    getSlackersWithNoAttacks(reference: ClanwarReference): ClanwarSlacker[] {
        try {
            const rows = this.connection
                .prepare<[number, number], { player_tag: string; player_name: string }>(
                    GET_SLACKERS_NO_ATTACKS_SQL,
                )
                .all(reference.warId, reference.homeClanId);

            return rows.map((row) => ({
                playerTag: row.player_tag,
                playerName: row.player_name,
            }));
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load clanwar slackers with no attacks (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }

    getSlackersWithOneAttack(reference: ClanwarReference): ClanwarSlacker[] {
        try {
            const rows = this.connection
                .prepare<[number, number], { player_tag: string; player_name: string }>(
                    GET_SLACKERS_ONE_ATTACK_SQL,
                )
                .all(reference.warId, reference.homeClanId);

            return rows.map((row) => ({
                playerTag: row.player_tag,
                playerName: row.player_name,
            }));
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load clanwar slackers with one attack (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }

    getPlayersWithFirstAttackNotOnMirror(reference: ClanwarReference): NotMirrorAttack[] {
        try {
            const rows = this.connection
                .prepare<
                    [number, number, number],
                    {
                        attacker_tag: string;
                        player_name: string;
                        defender_tag: string;
                        attacker_position: number;
                        defender_position: number;
                    }
                >(GET_FIRST_ATTACK_NOT_ON_MIRROR_SQL)
                .all(reference.warId, reference.warId, reference.homeClanId);

            return rows.map((row) => ({
                attackerTag: row.attacker_tag,
                attackerName: row.player_name,
                attackerPosition: row.attacker_position,
                defenderPosition: row.defender_position,
            }));
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load clanwar first attacks not on mirror (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }

    getClanwarDisciplineStats(reference: ClanwarReference): ClanwarDisciplineStats {
        try {
            const row = this.connection
                .prepare<
                    [number, number, number, number, number],
                    {
                        players_without_attacks: number;
                        players_with_one_attack: number;
                        first_attacks_not_on_mirror: number;
                    }
                >(GET_DISCIPLINE_STATS_SQL)
                .get(
                    reference.warId,
                    reference.homeClanId,
                    reference.warId,
                    reference.warId,
                    reference.homeClanId,
                );

            if (row === undefined) {
                throw new DatabaseError(
                    `[ClanwarRepo] Failed to load clanwar discipline stats (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)}): row not found`,
                );
            }

            return {
                playersWithoutAttacks: row.players_without_attacks,
                playersWithOneAttack: row.players_with_one_attack,
                firstAttacksNotOnMirror: row.first_attacks_not_on_mirror,
            };
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load clanwar discipline stats (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }

    getClanwarStats(reference: ClanwarReference): ClanwarWarStats {
        const { home, opponent } = this.getClanwarOverviews(reference);
        const attackStats = this.getClanwarAttackStats(reference);
        const disciplineStats = this.getClanwarDisciplineStats(reference);

        return {
            homeStars: home.stars,
            opponentStars: opponent.stars,
            homeDestruction: home.destructionPercentage,
            opponentDestruction: opponent.destructionPercentage,
            result: calculateClanwarOutcome(
                home.stars,
                opponent.stars,
                home.destructionPercentage,
                opponent.destructionPercentage,
            ),
            maxAttacks: attackStats.maxAttacks,
            attacksUsed: attackStats.attacksUsed,
            teamSize: attackStats.teamSize,
            totalAttackStars: attackStats.totalAttackStars,
            averageStarsPerAttack: attackStats.averageStars,
            averageDestructionPerAttack: attackStats.averageDestruction,
            disciplineStats,
            homeClanTag: home.clanTag,
            homeClanName: home.clanName,
            opponentClanTag: opponent.clanTag,
            opponentClanName: opponent.clanName,
        };
    }

    getClanwarResultReportData(reference: ClanwarReference): ClanwarResultReportData {
        const { home, opponent } = this.getClanwarOverviews(reference);
        const attackStats = this.getClanwarAttackStats(reference);
        const bestAttacks = this.getBestAttacks(reference);

        return {
            home,
            opponent,
            attackStats,
            bestAttacks,
        };
    }

    getWarRoundDetails(reference: ClanwarReference): WarRoundDetails {
        const { home, opponent } = this.getClanwarOverviews(reference);
        const attackStats = this.getClanwarAttackStats(reference);
        const bestAttacks = this.getBestAttacks(reference);

        return {
            home,
            opponent,
            attackStats,
            bestAttacks,
        };
    }

    getWarMemberAttackCounts(reference: ClanwarReference): ActiveWarMemberAttackCount[] {
        try {
            const memberRows = this.connection
                .prepare<
                    [number, number],
                    {
                        player_tag: string;
                        player_name: string;
                        map_position: number;
                        attacks_used: number;
                    }
                >(GET_ACTIVE_WAR_HOME_MEMBER_ATTACK_COUNTS_SQL)
                .all(reference.warId, reference.homeClanId);

            return memberRows.map((member) => ({
                playerTag: member.player_tag,
                playerName: member.player_name,
                mapPosition: member.map_position,
                attacksUsed: member.attacks_used,
            }));
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load home war member attack counts (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }
}
