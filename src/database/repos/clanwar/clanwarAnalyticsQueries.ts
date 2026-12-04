import { type SqliteConnection } from '../../database.js';
import { toDatabaseError } from '../../sqliteErrors.js';
import {
    type ClanwarAnalyticsWindow,
    type ClanwarPlayerAttack,
    type ClanwarReference,
} from './types.js';

const GET_PREVIOUS_CLANWARS_SQL = `
    WITH current_war AS (
        SELECT
            war_id,
            clan_tag,
            preparation_start_time
        FROM wars
        WHERE war_id = ?
          AND clan_tag = ?
          AND war_type = 'regular'
    ),
    previous_wars AS (
        SELECT
            w.clan_tag,
            w.war_id,
            w.preparation_start_time
        FROM wars AS w
        JOIN current_war AS cw
            ON cw.clan_tag = w.clan_tag
        WHERE w.war_type = 'regular'
          AND w.state = 'warEnded'
          AND w.is_complete = 1
          AND w.war_id <> cw.war_id
          AND w.preparation_start_time < cw.preparation_start_time
        ORDER BY w.preparation_start_time DESC
        LIMIT ?
    )
    SELECT
        pw.clan_tag,
        pw.war_id,
        home.war_clan_id AS home_clan_id,
        opponent.war_clan_id AS opponent_clan_id
    FROM previous_wars AS pw
    JOIN war_clans AS home
        ON home.war_id = pw.war_id
       AND home.side = 'home'
    JOIN war_clans AS opponent
        ON opponent.war_id = pw.war_id
       AND opponent.side = 'opponent'
    ORDER BY pw.preparation_start_time DESC;
`;

const COUNT_SKIPPED_INCOMPLETE_CLANWARS_SQL = `
    WITH current_war AS (
        SELECT
            war_id,
            clan_tag,
            preparation_start_time,
            end_time
        FROM wars
        WHERE war_id = ?
          AND clan_tag = ?
          AND war_type = 'regular'
    ),
    included_complete_wars AS (
        SELECT
            w.war_id,
            w.preparation_start_time
        FROM wars AS w
        JOIN current_war AS cw
            ON cw.clan_tag = w.clan_tag
        WHERE w.war_type = 'regular'
          AND w.state = 'warEnded'
          AND w.is_complete = 1
          AND w.war_id <> cw.war_id
          AND w.preparation_start_time < cw.preparation_start_time
        ORDER BY w.preparation_start_time DESC
        LIMIT ?
    ),
    window_bounds AS (
        SELECT
            COUNT(*) AS included_count,
            MIN(preparation_start_time) AS oldest_included_prep_time
        FROM included_complete_wars
    )
    SELECT COUNT(*) AS skipped_count
    FROM wars AS w
    JOIN current_war AS cw
        ON cw.clan_tag = w.clan_tag
    CROSS JOIN window_bounds AS wb
    WHERE w.war_type = 'regular'
      AND (w.is_complete = 0 OR w.state <> 'warEnded')
      AND w.war_id <> cw.war_id
      AND w.preparation_start_time < cw.preparation_start_time
      AND (
          CASE
              WHEN ? IS NOT NULL THEN w.end_time <= ?
              WHEN cw.end_time > 0 THEN w.end_time <= cw.end_time
              ELSE 1
          END
      )
      AND (
          wb.included_count < ?
          OR w.preparation_start_time >= wb.oldest_included_prep_time
      );
`;

const GET_CLANWAR_ANALYTICS_WINDOW_BOUNDS_SQL = `
    WITH current_war AS (
        SELECT
            war_id,
            clan_tag,
            preparation_start_time,
            end_time
        FROM wars
        WHERE war_id = ?
          AND clan_tag = ?
          AND war_type = 'regular'
    ),
    included_complete_wars AS (
        SELECT w.preparation_start_time
        FROM wars AS w
        JOIN current_war AS cw
            ON cw.clan_tag = w.clan_tag
        WHERE w.war_type = 'regular'
          AND w.state = 'warEnded'
          AND w.is_complete = 1
          AND w.war_id <> cw.war_id
          AND w.preparation_start_time < cw.preparation_start_time
        ORDER BY w.preparation_start_time DESC
        LIMIT ?
    )
    SELECT
        CASE
            WHEN (SELECT COUNT(*) FROM included_complete_wars) < ? THEN 0
            ELSE COALESCE((SELECT MIN(preparation_start_time) FROM included_complete_wars), 0)
        END AS period_start,
        cw.end_time AS period_end
    FROM current_war AS cw;
`;

const GET_HOME_MEMBER_TAGS_SQL = `
    SELECT player_tag
    FROM war_members
    WHERE war_id = ?
      AND war_clan_id = ?;
`;

const GET_HOME_ATTACK_RESULTS_SQL = `
    SELECT attacker_tag, stars, destruction_percentage
    FROM attacks
    WHERE war_id = ?
      AND attacker_war_clan_id = ?;
`;

export class ClanwarAnalyticsQueries {
    private readonly getConnection: () => SqliteConnection;

    constructor(getConnection: () => SqliteConnection) {
        this.getConnection = getConnection;
    }

    private get connection(): SqliteConnection {
        return this.getConnection();
    }

    getPreviousClanwars(currentWar: ClanwarReference, limit: number): ClanwarReference[] {
        if (limit <= 0) {
            return [];
        }

        try {
            const rows = this.connection
                .prepare<
                    [number, string, number],
                    {
                        clan_tag: string;
                        war_id: number;
                        home_clan_id: number;
                        opponent_clan_id: number;
                    }
                >(GET_PREVIOUS_CLANWARS_SQL)
                .all(currentWar.warId, currentWar.clanTag, limit);

            return rows.map((row) => ({
                clanTag: row.clan_tag,
                warId: row.war_id,
                homeClanId: row.home_clan_id,
                opponentClanId: row.opponent_clan_id,
            }));
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load previous clanwars (clan_tag = ${currentWar.clanTag}, current_war_id = ${String(currentWar.warId)}, limit = ${String(limit)})`,
                { clanTag: currentWar.clanTag, currentWarId: currentWar.warId, limit },
            );
        }
    }

    countSkippedIncompleteClanwars(
        currentWar: ClanwarReference,
        limit: number,
        nowEpochSeconds?: number,
    ): number {
        if (limit <= 0) {
            return 0;
        }

        const cutoff = nowEpochSeconds ?? null;

        try {
            const row = this.connection
                .prepare<
                    [number, string, number, number | null, number | null, number],
                    { skipped_count: number }
                >(COUNT_SKIPPED_INCOMPLETE_CLANWARS_SQL)
                .get(currentWar.warId, currentWar.clanTag, limit, cutoff, cutoff, limit);

            return row?.skipped_count ?? 0;
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to count skipped incomplete clanwars (clan_tag = ${currentWar.clanTag}, current_war_id = ${String(currentWar.warId)}, limit = ${String(limit)})`,
                { clanTag: currentWar.clanTag, currentWarId: currentWar.warId, limit },
            );
        }
    }

    getClanwarAnalyticsWindowBounds(
        currentWar: ClanwarReference,
        limit: number,
    ): ClanwarAnalyticsWindow | null {
        if (limit <= 0) {
            return null;
        }

        try {
            const row = this.connection
                .prepare<
                    [number, string, number, number],
                    { period_start: number; period_end: number }
                >(GET_CLANWAR_ANALYTICS_WINDOW_BOUNDS_SQL)
                .get(currentWar.warId, currentWar.clanTag, limit, limit);

            if (row === undefined) {
                return null;
            }

            return {
                periodStart: row.period_start,
                periodEnd: row.period_end,
            };
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load clanwar analytics window bounds (clan_tag = ${currentWar.clanTag}, current_war_id = ${String(currentWar.warId)}, limit = ${String(limit)})`,
                { clanTag: currentWar.clanTag, currentWarId: currentWar.warId, limit },
            );
        }
    }

    getHomeMemberTags(reference: ClanwarReference): string[] {
        try {
            const rows = this.connection
                .prepare<[number, number], { player_tag: string }>(GET_HOME_MEMBER_TAGS_SQL)
                .all(reference.warId, reference.homeClanId);

            return rows.map((row) => row.player_tag);
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load home member tags (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }

    getHomeClanwarAttackResults(reference: ClanwarReference): ClanwarPlayerAttack[] {
        try {
            const rows = this.connection
                .prepare<
                    [number, number],
                    {
                        attacker_tag: string;
                        stars: number;
                        destruction_percentage: number;
                    }
                >(GET_HOME_ATTACK_RESULTS_SQL)
                .all(reference.warId, reference.homeClanId);

            return rows.map((row) => ({
                playerTag: row.attacker_tag,
                stars: row.stars,
                destructionPercentage: row.destruction_percentage,
            }));
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load home clanwar attacks results (war_id = ${String(reference.warId)}, war_clan_id = ${String(reference.homeClanId)})`,
                { warId: reference.warId, warClanId: reference.homeClanId },
            );
        }
    }
}
