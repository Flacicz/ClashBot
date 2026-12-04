import { DatabaseError } from '../../../common/errors.js';
import { type SqliteConnection } from '../../database.js';
import { toDatabaseError } from '../../sqliteErrors.js';
import {
    type Clanwar,
    type ClanwarAttack,
    type ClanwarClan,
    type ClanwarClansInput,
    type ClanwarMember,
    type ClanwarMembersInput,
    type ClanwarReference,
    type WarType,
} from './types.js';

const SAVE_CLANWAR_SQL = `
    INSERT INTO wars(
        war_uid, clan_tag, state, war_type, team_size,
        attacks_per_member, preparation_start_time,
        start_time, end_time, season_id, round_number,
        is_complete, last_observed_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CAST(strftime('%s', 'now') AS INTEGER)))
    ON CONFLICT(war_uid) DO UPDATE SET
        state = CASE
            WHEN wars.is_complete = 1 AND wars.state = 'warEnded' THEN wars.state
            ELSE excluded.state
        END,
        war_type = CASE
            WHEN wars.war_type = 'cwl' OR excluded.war_type = 'cwl' THEN 'cwl'
            ELSE excluded.war_type
        END,
        team_size = CASE
            WHEN excluded.team_size > 0
                AND (
                    wars.team_size <= 0
                    OR excluded.war_type = 'cwl'
                    OR wars.war_type <> 'cwl'
                ) THEN excluded.team_size
            ELSE wars.team_size
        END,
        attacks_per_member = CASE
            WHEN excluded.attacks_per_member > 0
                AND (
                    wars.attacks_per_member <= 0
                    OR excluded.war_type = 'cwl'
                    OR wars.war_type <> 'cwl'
                ) THEN excluded.attacks_per_member
            ELSE wars.attacks_per_member
        END,
        preparation_start_time = CASE
            WHEN excluded.preparation_start_time > 0
                AND (
                    wars.preparation_start_time <= 0
                    OR excluded.war_type = 'cwl'
                    OR wars.war_type <> 'cwl'
                ) THEN excluded.preparation_start_time
            ELSE wars.preparation_start_time
        END,
        start_time = CASE
            WHEN COALESCE(excluded.start_time, 0) > 0
                AND (
                    COALESCE(wars.start_time, 0) <= 0
                    OR excluded.war_type = 'cwl'
                    OR wars.war_type <> 'cwl'
                ) THEN excluded.start_time
            ELSE wars.start_time
        END,
        end_time = CASE
            WHEN COALESCE(excluded.end_time, 0) > 0
                AND (
                    COALESCE(wars.end_time, 0) <= 0
                    OR excluded.war_type = 'cwl'
                    OR wars.war_type <> 'cwl'
                ) THEN excluded.end_time
            ELSE wars.end_time
        END,
        season_id = CASE
            WHEN excluded.war_type = 'cwl' THEN COALESCE(excluded.season_id, wars.season_id)
            ELSE wars.season_id
        END,
        round_number = CASE
            WHEN excluded.war_type = 'cwl' THEN COALESCE(excluded.round_number, wars.round_number)
            ELSE wars.round_number
        END,
        is_complete = MAX(wars.is_complete, excluded.is_complete),
        last_observed_at = excluded.last_observed_at
    RETURNING war_id;
`;

const GET_WAR_TYPE_SQL = `
    SELECT war_type
    FROM wars
    WHERE war_id = ?;
`;

const SAVE_CLANWAR_DETAILS_SQL = `
    INSERT INTO war_clans(
        war_id, side, clan_tag, clan_name, clan_level,
        attacks_count, stars, destruction_percentage
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(war_id, side) DO UPDATE SET
        clan_level = excluded.clan_level,
        attacks_count = excluded.attacks_count,
        stars = excluded.stars,
        destruction_percentage = excluded.destruction_percentage
    RETURNING war_clan_id;
`;

const SAVE_CLANWAR_ATTACK_SQL = `
    INSERT INTO attacks(
        war_id, attacker_war_clan_id, defender_war_clan_id, attacker_tag, defender_tag,
        attacker_position, defender_position, stars, destruction_percentage,
        order_num, duration
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(war_id, order_num) DO UPDATE SET
        stars = excluded.stars,
        destruction_percentage = excluded.destruction_percentage,
        duration = excluded.duration,
        attacker_position = excluded.attacker_position,
        defender_position = excluded.defender_position;
`;

const SAVE_CLANWAR_MEMBER_SQL = `
    INSERT INTO war_members(
        war_id, war_clan_id, player_tag, player_name, townhall_level, map_position
    )
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(war_id, player_tag) DO UPDATE SET
        player_name = excluded.player_name,
        townhall_level = excluded.townhall_level,
        map_position = excluded.map_position;
`;

const DELETE_CLANWAR_MEMBERS_SQL = `
    DELETE FROM war_members
    WHERE war_id = ? AND war_clan_id = ?;
`;

export class ClanwarWriteStore {
    private readonly getConnection: () => SqliteConnection;

    constructor(getConnection: () => SqliteConnection) {
        this.getConnection = getConnection;
    }

    private get connection(): SqliteConnection {
        return this.getConnection();
    }

    saveCompleteClanwarData(
        war: Clanwar,
        clans: ClanwarClansInput,
        attacks: readonly ClanwarAttack[],
        members: ClanwarMembersInput,
        observedAt?: number,
    ): ClanwarReference {
        const homeClan = 'home' in clans ? clans.home : clans[0];
        const opponentClan = 'opponent' in clans ? clans.opponent : clans[1];
        const homeMembers = 'home' in members ? members.home : members[0];
        const opponentMembers = 'opponent' in members ? members.opponent : members[1];

        const warId = this.saveClanwar(war, observedAt);
        const homeClanId = this.saveClanwarDetails(warId, homeClan);
        const opponentClanId = this.saveClanwarDetails(warId, opponentClan);

        const reference: ClanwarReference = {
            clanTag: war.clanTag,
            warId,
            homeClanId,
            opponentClanId,
        };

        this.saveClanwarAttacks(reference, attacks);
        this.replaceClanwarMembers(reference, homeMembers);
        this.replaceClanwarMembers(reference, opponentMembers);

        return reference;
    }

    saveClanwar(clanwar: Clanwar, observedAt?: number): number {
        const isComplete = clanwar.state === 'warEnded' ? 1 : 0;

        try {
            const row = this.connection
                .prepare<
                    [
                        string,
                        string,
                        string,
                        string,
                        number,
                        number,
                        number,
                        number,
                        number,
                        number | null,
                        number | null,
                        number,
                        number | null,
                    ],
                    { war_id: number }
                >(SAVE_CLANWAR_SQL)
                .get(
                    clanwar.warUID,
                    clanwar.clanTag,
                    clanwar.state,
                    clanwar.warType,
                    clanwar.teamSize,
                    clanwar.attacksPerMember,
                    clanwar.preparationStartTime,
                    clanwar.startTime,
                    clanwar.endTime,
                    clanwar.seasonId ?? null,
                    clanwar.roundNumber ?? null,
                    isComplete,
                    observedAt ?? null,
                );

            if (row === undefined) {
                throw new DatabaseError(
                    `[ClanwarRepo] Failed to save general clanwar info (clan_tag = ${clanwar.clanTag}, war_uid = ${clanwar.warUID}): row not found`,
                );
            }

            return row.war_id;
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to save general clanwar info (clan_tag = ${clanwar.clanTag}, war_uid = ${clanwar.warUID})`,
                { clanTag: clanwar.clanTag, warUID: clanwar.warUID },
            );
        }
    }

    getWarType(warId: number): WarType | null {
        try {
            const row = this.connection
                .prepare<[number], { war_type: WarType }>(GET_WAR_TYPE_SQL)
                .get(warId);

            return row?.war_type ?? null;
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to load war type (war_id = ${String(warId)})`,
                { warId },
            );
        }
    }

    saveClanwarDetails(clanwarId: number, clanwarClan: ClanwarClan): number {
        try {
            const row = this.connection
                .prepare<
                    [number, string, string, string, number, number, number, number],
                    { war_clan_id: number }
                >(SAVE_CLANWAR_DETAILS_SQL)
                .get(
                    clanwarId,
                    clanwarClan.side,
                    clanwarClan.clanTag,
                    clanwarClan.clanName,
                    clanwarClan.clanLevel,
                    clanwarClan.attacksCount,
                    clanwarClan.stars,
                    clanwarClan.destructionPercentage,
                );

            if (row === undefined) {
                throw new DatabaseError(
                    `[ClanwarRepo] Failed to save clanwar details (clan_tag = ${clanwarClan.clanTag}, war_id = ${String(clanwarId)}): row not found`,
                );
            }

            return row.war_clan_id;
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to save clanwar details (clan_tag = ${clanwarClan.clanTag}, war_id = ${String(clanwarId)})`,
                { clanTag: clanwarClan.clanTag, warId: clanwarId },
            );
        }
    }

    saveClanwarAttacks(reference: ClanwarReference, attacks: readonly ClanwarAttack[]): void {
        if (attacks.length === 0) {
            return;
        }

        const stmt =
            this.connection.prepare<
                [
                    number,
                    number,
                    number,
                    string,
                    string,
                    number,
                    number,
                    number,
                    number,
                    number,
                    number,
                ]
            >(SAVE_CLANWAR_ATTACK_SQL);

        for (const attack of attacks) {
            const isHomeAttack = attack.attackerClanTag === reference.clanTag;
            const attackerWarClanId = isHomeAttack
                ? reference.homeClanId
                : reference.opponentClanId;
            const defenderWarClanId = isHomeAttack
                ? reference.opponentClanId
                : reference.homeClanId;

            try {
                stmt.run(
                    reference.warId,
                    attackerWarClanId,
                    defenderWarClanId,
                    attack.attackerTag,
                    attack.defenderTag,
                    attack.attackerPosition,
                    attack.defenderPosition,
                    attack.stars,
                    attack.destructionPercentage,
                    attack.orderNum,
                    attack.duration,
                );
            } catch (error: unknown) {
                throw toDatabaseError(
                    error,
                    `[ClanwarRepo] Failed to save clanwar attack (clan_tag = ${attack.attackerClanTag}, attacker_tag = ${attack.attackerTag}, war_id = ${String(reference.warId)})`,
                    {
                        clanTag: attack.attackerClanTag,
                        attackerTag: attack.attackerTag,
                        warId: reference.warId,
                    },
                );
            }
        }
    }

    saveClanwarMembers(reference: ClanwarReference, members: readonly ClanwarMember[]): void {
        const firstMember = members[0];
        if (firstMember === undefined) {
            return;
        }

        const warClanId =
            firstMember.clanTag === reference.clanTag
                ? reference.homeClanId
                : reference.opponentClanId;

        const stmt =
            this.connection.prepare<[number, number, string, string, number, number]>(
                SAVE_CLANWAR_MEMBER_SQL,
            );

        for (const member of members) {
            try {
                stmt.run(
                    reference.warId,
                    warClanId,
                    member.playerTag,
                    member.playerName,
                    member.townhallLevel,
                    member.mapPosition,
                );
            } catch (error: unknown) {
                throw toDatabaseError(
                    error,
                    `[ClanwarRepo] Failed to save clanwar member (clan_tag = ${member.clanTag}, player_tag = ${member.playerTag}, war_id = ${String(reference.warId)})`,
                    {
                        clanTag: member.clanTag,
                        playerTag: member.playerTag,
                        warId: reference.warId,
                    },
                );
            }
        }
    }

    replaceClanwarMembers(reference: ClanwarReference, members: readonly ClanwarMember[]): void {
        const firstMember = members[0];
        if (firstMember === undefined) {
            return;
        }

        const warClanId =
            firstMember.clanTag === reference.clanTag
                ? reference.homeClanId
                : reference.opponentClanId;

        try {
            this.connection
                .prepare<[number, number]>(DELETE_CLANWAR_MEMBERS_SQL)
                .run(reference.warId, warClanId);
        } catch (error: unknown) {
            throw toDatabaseError(
                error,
                `[ClanwarRepo] Failed to delete old clanwar members (war_id = ${String(reference.warId)}, war_clan_id = ${String(warClanId)})`,
                { warId: reference.warId, warClanId },
            );
        }

        this.saveClanwarMembers(reference, members);
    }
}
