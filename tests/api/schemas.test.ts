import { describe, expect, it } from 'vitest';

import { CocApiError } from '../../src/api/errors.js';
import {
    parseClanResponse,
    parseCurrentWarResponse,
    parseCwlLeagueGroupResponse,
    parseCwlWarResponse,
    parseRaidSeasonsListResponse,
    parseRaidSeasonsResponse,
} from '../../src/api/schemas.js';

describe('CoC API zod schemas and domain mappers', () => {
    describe('parseClanResponse', () => {
        it('parses full clan payload into Clan, ClanSnapshot, Players, and PlayerSnapshots', () => {
            const payload = {
                tag: '#CLAN',
                name: 'Test Clan',
                description: 'Clan description',
                location: { id: 32000006, name: 'Russia', isCountry: true },
                chatLanguage: { id: 7, name: 'Russian', languageCode: 'RU' },
                isFamilyFriendly: true,
                type: 'inviteOnly',
                members: 2,
                clanLevel: 18,
                clanPoints: 32000,
                clanBuilderBasePoints: 12000,
                clanCapitalPoints: 9000,
                clanCapital: { capitalHallLevel: 10 },
                capitalLeague: { id: 48000012, name: 'Champion' },
                requiredTrophies: 2000,
                requiredBuilderBaseTrophies: 1000,
                requiredTownhallLevel: 12,
                warFrequency: 'always',
                isWarLogPublic: true,
                warWinStreak: 4,
                warWins: 30,
                warTies: 2,
                warLosses: 10,
                warLeague: { id: 48000020, name: 'Master I' },
                extraUnknownField: 'ignored',
                memberList: [
                    {
                        tag: '#P1',
                        name: 'Player One',
                        role: 'coLeader',
                        townHallLevel: 16,
                        expLevel: 240,
                        clanRank: 1,
                        league: { id: 29000022 },
                        builderBaseLeague: { id: 44000018 },
                        trophies: 5200,
                        builderBaseTrophies: 3500,
                        donations: 1200,
                        donationsReceived: 900,
                    },
                    {
                        // Minimal member keeps soft defaults for decorative fields, requires valid tag
                        tag: '#P2',
                        name: 'Player Two',
                    },
                ],
            };

            const result = parseClanResponse(payload, '/clans/%23CLAN', '#CLAN');

            expect(result.clan).toEqual({
                tag: '#CLAN',
                name: 'Test Clan',
                description: 'Clan description',
                locationId: 32000006,
                locationName: 'Russia',
                chatLanguageId: 7,
                chatLanguage: 'Russian',
                isFamilyFriendly: true,
            });

            expect(result.clanSnapshot).toEqual({
                clanTag: '#CLAN',
                type: 'inviteOnly',
                membersCount: 2,
                clanLevel: 18,
                clanPoints: 32000,
                clanBuilderBasePoints: 12000,
                clanCapitalPoints: 9000,
                capitalHallLevel: 10,
                capitalLeagueId: 48000012,
                requiredTrophies: 2000,
                requiredBuilderBaseTrophies: 1000,
                requiredTownhallLevel: 12,
                warFrequency: 'always',
                isWarLogPublic: true,
                warWinStreak: 4,
                warWins: 30,
                warTies: 2,
                warLosses: 10,
                warLeagueId: 48000020,
            });

            expect(result.players).toEqual([
                { tag: '#P1', name: 'Player One', clanTag: '#CLAN' },
                { tag: '#P2', name: 'Player Two', clanTag: '#CLAN' },
            ]);

            expect(result.playerSnapshots).toEqual([
                {
                    playerTag: '#P1',
                    clanTag: '#CLAN',
                    role: 'coLeader',
                    townHallLevel: 16,
                    expLevel: 240,
                    clanRank: 1,
                    leagueId: 29000022,
                    builderBaseLeagueId: 44000018,
                    trophies: 5200,
                    builderBaseTrophies: 3500,
                    donations: 1200,
                    donationsReceived: 900,
                },
                {
                    playerTag: '#P2',
                    clanTag: '#CLAN',
                    role: 'member',
                    townHallLevel: 1,
                    expLevel: 1,
                    clanRank: 0,
                    leagueId: 0,
                    builderBaseLeagueId: 0,
                    trophies: 0,
                    builderBaseTrophies: 0,
                    donations: 0,
                    donationsReceived: 0,
                },
            ]);
        });

        it('applies exact defaults when optional nested objects are empty or omitted', () => {
            const result = parseClanResponse(
                {
                    tag: '#MIN',
                    location: {},
                    chatLanguage: {},
                    clanCapital: {},
                    capitalLeague: {},
                    warLeague: {},
                    memberList: [{ tag: '#M1', league: {}, builderBaseLeague: {} }],
                },
                '/clans/%23MIN',
                '#min',
            );

            expect(result.clan.tag).toBe('#MIN');
            expect(result.clan.name).toBe('Unknown');
            expect(result.clan.locationName).toBe('International');
            expect(result.clan.chatLanguage).toBe('Not set');
            expect(result.clanSnapshot.capitalHallLevel).toBe(1);
            expect(result.clanSnapshot.capitalLeagueId).toBe(0);
            expect(result.clanSnapshot.warLeagueId).toBe(0);
            expect(result.players[0]).toEqual({ tag: '#M1', name: 'Unknown', clanTag: '#MIN' });
            expect(result.playerSnapshots[0]?.leagueId).toBe(0);
            expect(result.playerSnapshots[0]?.builderBaseLeagueId).toBe(0);
        });

        it('throws CocApiError(invalid_schema) when clan.tag does not match requested expectedClanTag', () => {
            let caught: unknown;
            try {
                parseClanResponse(
                    { tag: '#OTHER', memberList: [{ tag: '#P1' }] },
                    '/clans/%23CLAN',
                    '#CLAN',
                );
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(CocApiError);
            expect((caught as CocApiError).kind).toBe('invalid_schema');
            expect((caught as CocApiError).retryable).toBe(false);
            expect((caught as CocApiError).message).toContain('does not match requested clan tag');
        });

        it('throws CocApiError(invalid_schema) when tag, member tag, or memberList is missing or invalid', () => {
            for (const bad of [
                {},
                { tag: '#CLAN' },
                { tag: '', memberList: [] },
                { tag: '#', memberList: [] },
                { tag: 'unknown', memberList: [] },
                { tag: 'CLAN', memberList: [] },
                { tag: '#CL AN', memberList: [] },
                { tag: '#CLAN', memberList: 'not-an-array' },
                { tag: 123, memberList: [] },
                { tag: '#CLAN', members: '42', memberList: [] },
                { tag: '#CLAN', memberList: [{ name: 'No Tag' }] },
                { tag: '#CLAN', memberList: [{ tag: '' }] },
                { tag: '#CLAN', memberList: [{ tag: '#' }] },
                { tag: '#CLAN', memberList: [{ tag: 'unknown' }] },
                { tag: '#CLAN', memberList: [{ tag: 'P1' }] },
                { tag: '#CLAN', memberList: [{ tag: '#P1 ' }] },
                { tag: '#CLAN', memberList: [{ tag: '#P1', townHallLevel: '16' }] },
            ]) {
                let caught: unknown;
                try {
                    parseClanResponse(bad, '/clans/%23CLAN', '#CLAN');
                } catch (err) {
                    caught = err;
                }
                expect(caught, `Expected invalid_schema for ${JSON.stringify(bad)}`).toBeInstanceOf(
                    CocApiError,
                );
                expect((caught as CocApiError).kind).toBe('invalid_schema');
                expect((caught as CocApiError).retryable).toBe(false);
            }
        });
    });

    describe('parseCurrentWarResponse', () => {
        it('returns null when state is notInWar or missing', () => {
            expect(
                parseCurrentWarResponse(
                    { state: 'notInWar' },
                    '#CLAN',
                    '/clans/%23CLAN/currentwar',
                ),
            ).toBeNull();
            expect(parseCurrentWarResponse({}, '#CLAN', '/clans/%23CLAN/currentwar')).toBeNull();
        });

        it('parses regular war with sorted warUID, Unix timestamps, members, and cross-side attacks', () => {
            const payload = {
                state: 'warEnded',
                teamSize: 15,
                attacksPerMember: 2,
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: {
                    tag: '#Z',
                    name: 'Home Clan',
                    clanLevel: 20,
                    attacks: 14,
                    stars: 31,
                    destructionPercentage: 85.5,
                    members: [
                        {
                            tag: '#ATTACKER',
                            name: 'Attacker',
                            townhallLevel: 16,
                            mapPosition: 5,
                            attacks: [
                                {
                                    defenderTag: '#DEFENDER',
                                    stars: 3,
                                    destructionPercentage: 100.0,
                                    order: 1,
                                    duration: 120,
                                },
                                {
                                    defenderTag: '#MISSING',
                                    stars: 1,
                                    destructionPercentage: 51.5,
                                    order: 3,
                                    duration: 90,
                                },
                            ],
                        },
                    ],
                },
                opponent: {
                    tag: '#A',
                    name: 'Enemy Clan',
                    clanLevel: 19,
                    attacks: 10,
                    stars: 28,
                    destructionPercentage: 79.2,
                    members: [
                        {
                            tag: '#DEFENDER',
                            name: 'Defender',
                            townhallLevel: 15,
                            mapPosition: 4,
                            attacks: [
                                {
                                    defenderTag: '#ATTACKER',
                                    stars: 2,
                                    destructionPercentage: 75.0,
                                    order: 2,
                                    duration: 100,
                                },
                            ],
                        },
                    ],
                },
            };

            const result = parseCurrentWarResponse(payload, '#Z', '/clans/%23Z/currentwar');
            expect(result).not.toBeNull();
            expect(result?.clanwar).toEqual({
                warUID: '#Z_#A_#Z_20240101T000000',
                clanTag: '#Z',
                state: 'warEnded',
                warType: 'regular',
                teamSize: 15,
                attacksPerMember: 2,
                preparationStartTime: 1704067200,
                startTime: 1704153600,
                endTime: 1704240000,
                seasonId: null,
                roundNumber: null,
            });
            expect(result?.clans).toEqual([
                {
                    side: 'home',
                    clanTag: '#Z',
                    clanName: 'Home Clan',
                    clanLevel: 20,
                    attacksCount: 14,
                    stars: 31,
                    destructionPercentage: 85.5,
                },
                {
                    side: 'opponent',
                    clanTag: '#A',
                    clanName: 'Enemy Clan',
                    clanLevel: 19,
                    attacksCount: 10,
                    stars: 28,
                    destructionPercentage: 79.2,
                },
            ]);
            expect(result?.attacks).toEqual([
                {
                    attackerTag: '#ATTACKER',
                    defenderTag: '#DEFENDER',
                    attackerClanTag: '#Z',
                    defenderClanTag: '#A',
                    attackerPosition: 5,
                    defenderPosition: 4,
                    stars: 3,
                    destructionPercentage: 100,
                    orderNum: 1,
                    duration: 120,
                },
                {
                    attackerTag: '#ATTACKER',
                    defenderTag: '#MISSING',
                    attackerClanTag: '#Z',
                    defenderClanTag: 'unknown',
                    attackerPosition: 5,
                    defenderPosition: 0,
                    stars: 1,
                    destructionPercentage: 51.5,
                    orderNum: 3,
                    duration: 90,
                },
                {
                    attackerTag: '#DEFENDER',
                    defenderTag: '#ATTACKER',
                    attackerClanTag: '#A',
                    defenderClanTag: '#Z',
                    attackerPosition: 4,
                    defenderPosition: 5,
                    stars: 2,
                    destructionPercentage: 75,
                    orderNum: 2,
                    duration: 100,
                },
            ]);
            expect(result?.members[0]).toEqual([
                {
                    clanTag: '#Z',
                    playerTag: '#ATTACKER',
                    playerName: 'Attacker',
                    townhallLevel: 16,
                    mapPosition: 5,
                },
            ]);
            expect(result?.members[1]).toEqual([
                {
                    clanTag: '#A',
                    playerTag: '#DEFENDER',
                    playerName: 'Defender',
                    townhallLevel: 15,
                    mapPosition: 4,
                },
            ]);
        });

        it('orients home/opponent relative to clanTag and produces distinct warUIDs for tracked opponents', () => {
            const payload = {
                state: 'warEnded',
                teamSize: 10,
                attacksPerMember: 2,
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: {
                    tag: '#CLAN_A',
                    name: 'Clan Alpha',
                    stars: 3,
                    destructionPercentage: 100.0,
                    members: [{ tag: '#A1', name: 'Alice', townhallLevel: 16, mapPosition: 1 }],
                },
                opponent: {
                    tag: '#CLAN_B',
                    name: 'Clan Beta',
                    stars: 1,
                    destructionPercentage: 55.0,
                    members: [{ tag: '#B1', name: 'Boris', townhallLevel: 15, mapPosition: 1 }],
                },
            };

            const viewA = parseCurrentWarResponse(
                payload,
                '#CLAN_A',
                '/clans/%23CLAN_A/currentwar',
            );
            const viewB = parseCurrentWarResponse(
                payload,
                '#CLAN_B',
                '/clans/%23CLAN_B/currentwar',
            );

            expect(viewA?.clanwar.warUID).toBe('#CLAN_A_#CLAN_A_#CLAN_B_20240101T000000');
            expect(viewA?.clanwar.clanTag).toBe('#CLAN_A');
            expect(viewA?.clans[0]).toMatchObject({ side: 'home', clanTag: '#CLAN_A', stars: 3 });
            expect(viewA?.clans[1]).toMatchObject({
                side: 'opponent',
                clanTag: '#CLAN_B',
                stars: 1,
            });
            expect(viewA?.members[0].map((m) => m.playerTag)).toEqual(['#A1']);
            expect(viewA?.members[1].map((m) => m.playerTag)).toEqual(['#B1']);

            expect(viewB?.clanwar.warUID).toBe('#CLAN_B_#CLAN_A_#CLAN_B_20240101T000000');
            expect(viewB?.clanwar.clanTag).toBe('#CLAN_B');
            expect(viewB?.clans[0]).toMatchObject({ side: 'home', clanTag: '#CLAN_B', stars: 1 });
            expect(viewB?.clans[1]).toMatchObject({
                side: 'opponent',
                clanTag: '#CLAN_A',
                stars: 3,
            });
            expect(viewB?.members[0].map((m) => m.playerTag)).toEqual(['#B1']);
            expect(viewB?.members[1].map((m) => m.playerTag)).toEqual(['#A1']);
        });

        it('throws CocApiError(invalid_schema) when tracked clanTag does not match either war participant', () => {
            const payload = {
                state: 'inWar',
                teamSize: 10,
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: { tag: '#OTHER1', name: 'Other 1', members: [] },
                opponent: { tag: '#OTHER2', name: 'Other 2', members: [] },
            };

            let caught: unknown;
            try {
                parseCurrentWarResponse(payload, '#OUR', '/clans/%23OUR/currentwar');
            } catch (err) {
                caught = err;
            }

            expect(caught).toBeInstanceOf(CocApiError);
            expect((caught as CocApiError).kind).toBe('invalid_schema');
            expect((caught as CocApiError).retryable).toBe(false);
            expect((caught as CocApiError).message).toContain('does not match war participants');
        });

        it('parses preparation war with valid timestamps and decorative defaults', () => {
            const payload = {
                state: 'preparation',
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240101T230000.000Z',
                endTime: '20240102T230000.000Z',
                clan: { tag: '#A', members: [{ tag: '#P1' }] },
                opponent: { tag: '#B', members: [{ tag: '#P2' }] },
            };

            const result = parseCurrentWarResponse(payload, '#A', '/clans/%23A/currentwar');
            expect(result).not.toBeNull();
            expect(result?.clanwar.state).toBe('preparation');
            expect(result?.clanwar.preparationStartTime).toBe(1704067200);
            expect(result?.clanwar.startTime).toBe(1704150000);
            expect(result?.clanwar.endTime).toBe(1704236400);
            expect(result?.clans[0].clanName).toBe('Unknown');
            expect(result?.members[0][0]?.playerName).toBe('Unknown');
        });

        it('throws CocApiError(invalid_schema) for active war with invalid tags or missing/zero timestamps', () => {
            const validBase = {
                state: 'inWar',
                teamSize: 10,
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: {
                    tag: '#A',
                    members: [
                        {
                            tag: '#P1',
                            attacks: [{ defenderTag: '#P2', stars: 3 }],
                        },
                    ],
                },
                opponent: {
                    tag: '#B',
                    members: [{ tag: '#P2' }],
                },
            };

            const invalidPayloads: unknown[] = [
                { state: 'inWar', clan: { tag: '#A' } },
                { state: 'inWar', teamSize: '15', clan: { tag: '#A' }, opponent: { tag: '#B' } },
                {
                    ...validBase,
                    clan: { ...validBase.clan, destructionPercentage: '85.5' },
                },
                // Missing or invalid clan/opponent tags
                { ...validBase, clan: { members: [] } },
                { ...validBase, clan: { tag: 'unknown', members: [] } },
                { ...validBase, opponent: { tag: '', members: [] } },
                { ...validBase, opponent: { tag: '#', members: [] } },
                // Missing or invalid member tags
                { ...validBase, clan: { tag: '#A', members: [{}] } },
                { ...validBase, clan: { tag: '#A', members: [{ tag: 'unknown' }] } },
                { ...validBase, opponent: { tag: '#B', members: [{ tag: 'P2' }] } },
                // Missing or invalid attack defenderTag
                {
                    ...validBase,
                    clan: {
                        tag: '#A',
                        members: [{ tag: '#P1', attacks: [{ stars: 3 }] }],
                    },
                },
                {
                    ...validBase,
                    clan: {
                        tag: '#A',
                        members: [{ tag: '#P1', attacks: [{ defenderTag: 'unknown', stars: 3 }] }],
                    },
                },
                {
                    ...validBase,
                    clan: {
                        tag: '#A',
                        members: [{ tag: '#P1', attacks: [{ defenderTag: '', stars: 3 }] }],
                    },
                },
                // Missing, zero, or malformed timestamps across active states
                { ...validBase, state: 'preparation', preparationStartTime: undefined },
                { ...validBase, state: 'preparation', startTime: '00000000T00000' },
                { ...validBase, state: 'preparation', endTime: '19700101T000000.000Z' },
                { ...validBase, state: 'inWar', startTime: undefined },
                { ...validBase, state: 'inWar', endTime: 'not-a-timestamp' },
                { ...validBase, state: 'inWar', preparationStartTime: '20240101T000000.abcZ' },
                { ...validBase, state: 'warEnded', endTime: undefined },
                { ...validBase, state: 'warEnded', preparationStartTime: '' },
            ];

            for (const bad of invalidPayloads) {
                let caught: unknown;
                try {
                    parseCurrentWarResponse(bad, '#A', '/clans/%23A/currentwar');
                } catch (err) {
                    caught = err;
                }
                expect(caught, `Expected invalid_schema for ${JSON.stringify(bad)}`).toBeInstanceOf(
                    CocApiError,
                );
                expect((caught as CocApiError).kind).toBe('invalid_schema');
                expect((caught as CocApiError).retryable).toBe(false);
            }
        });
    });

    describe('parseCwlWarResponse', () => {
        it('orients home/opponent when tracked clan appears as opponent and defaults attacksPerMember to 1', () => {
            const payload = {
                state: 'inWar',
                teamSize: 15,
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: {
                    tag: '#ENEMY',
                    name: 'Enemy',
                    members: [{ tag: '#E1', name: 'E1', townhallLevel: 16, mapPosition: 1 }],
                },
                opponent: {
                    tag: '#OUR',
                    name: 'Our Clan',
                    members: [{ tag: '#O1', name: 'O1', townhallLevel: 15, mapPosition: 1 }],
                },
            };

            const result = parseCwlWarResponse(payload, '#OUR', '/clanwarleagues/wars/%23WAR1');
            expect(result).not.toBeNull();
            expect(result?.clanwar.warType).toBe('cwl');
            expect(result?.clanwar.attacksPerMember).toBe(1);
            expect(result?.clanwar.clanTag).toBe('#OUR');
            expect(result?.clanwar.warUID).toBe('#OUR_#ENEMY_#OUR_20240101T000000');
            expect(result?.clans[0].side).toBe('home');
            expect(result?.clans[0].clanTag).toBe('#OUR');
            expect(result?.clans[1].side).toBe('opponent');
            expect(result?.clans[1].clanTag).toBe('#ENEMY');
            expect(result?.members[0][0]?.playerTag).toBe('#O1');
            expect(result?.members[1][0]?.playerTag).toBe('#E1');
        });

        it('produces distinct warUIDs and mirrored home/opponent views for two tracked opponents in one CWL war', () => {
            const payload = {
                state: 'warEnded',
                teamSize: 15,
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: {
                    tag: '#CLAN_A',
                    name: 'Clan Alpha',
                    stars: 30,
                    destructionPercentage: 90.0,
                    members: [{ tag: '#A1', name: 'Alice', townhallLevel: 16, mapPosition: 1 }],
                },
                opponent: {
                    tag: '#CLAN_B',
                    name: 'Clan Beta',
                    stars: 20,
                    destructionPercentage: 70.0,
                    members: [{ tag: '#B1', name: 'Boris', townhallLevel: 15, mapPosition: 1 }],
                },
            };

            const viewA = parseCwlWarResponse(payload, '#CLAN_A', '/clanwarleagues/wars/%23WAR1');
            const viewB = parseCwlWarResponse(payload, '#CLAN_B', '/clanwarleagues/wars/%23WAR1');

            expect(viewA?.clanwar.warUID).toBe('#CLAN_A_#CLAN_A_#CLAN_B_20240101T000000');
            expect(viewA?.clans[0]).toMatchObject({ side: 'home', clanTag: '#CLAN_A', stars: 30 });
            expect(viewA?.clans[1]).toMatchObject({
                side: 'opponent',
                clanTag: '#CLAN_B',
                stars: 20,
            });

            expect(viewB?.clanwar.warUID).toBe('#CLAN_B_#CLAN_A_#CLAN_B_20240101T000000');
            expect(viewB?.clans[0]).toMatchObject({ side: 'home', clanTag: '#CLAN_B', stars: 20 });
            expect(viewB?.clans[1]).toMatchObject({
                side: 'opponent',
                clanTag: '#CLAN_A',
                stars: 30,
            });
        });

        it('returns null when state is notInWar or tracked clan is not in the CWL war', () => {
            expect(
                parseCwlWarResponse({ state: 'notInWar' }, '#OUR', '/clanwarleagues/wars/%23WAR1'),
            ).toBeNull();

            const payload = {
                state: 'inWar',
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: { tag: '#OTHER1' },
                opponent: { tag: '#OTHER2' },
            };
            expect(parseCwlWarResponse(payload, '#OUR', '/clanwarleagues/wars/%23WAR1')).toBeNull();
        });

        it('throws CocApiError(invalid_schema) for active CWL war with missing/zero timestamps or invalid tags', () => {
            const validCwlWar = {
                state: 'inWar',
                preparationStartTime: '20240101T000000.000Z',
                startTime: '20240102T000000.000Z',
                endTime: '20240103T000000.000Z',
                clan: { tag: '#OUR', members: [{ tag: '#P1' }] },
                opponent: { tag: '#ENEMY', members: [{ tag: '#E1' }] },
            };

            for (const bad of [
                { ...validCwlWar, startTime: undefined },
                { ...validCwlWar, endTime: '00000000T00000' },
                { ...validCwlWar, clan: { tag: 'unknown', members: [] } },
                { ...validCwlWar, opponent: { tag: '#ENEMY', members: [{ tag: '' }] } },
            ]) {
                let caught: unknown;
                try {
                    parseCwlWarResponse(bad, '#OUR', '/clanwarleagues/wars/%23WAR1');
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(CocApiError);
                expect((caught as CocApiError).kind).toBe('invalid_schema');
                expect((caught as CocApiError).retryable).toBe(false);
            }
        });

        it('returns null before strict schema validation for non-target CWL matches with broken timestamps or members', () => {
            const brokenForeignMatch = {
                state: 'inWar',
                preparationStartTime: undefined,
                startTime: '00000000T00000',
                endTime: 'invalid',
                clan: {
                    tag: '#OTHER1',
                    members: [{ tag: '' }],
                },
                opponent: {
                    tag: '#OTHER2',
                    members: 'not-an-array',
                },
            };

            // Normal + repeated: broken foreign match returns null deterministically for our clan
            expect(
                parseCwlWarResponse(brokenForeignMatch, '#OUR', '/clanwarleagues/wars/%23WAR1'),
            ).toBeNull();
            expect(
                parseCwlWarResponse(brokenForeignMatch, '#OUR', '/clanwarleagues/wars/%23WAR1'),
            ).toBeNull();

            // Boundary: when our clan participates (including case-insensitive / without '#'), strict validation still throws
            for (const matchingTarget of ['#OTHER1', '#other2', 'other1']) {
                expect(() =>
                    parseCwlWarResponse(
                        brokenForeignMatch,
                        matchingTarget,
                        '/clanwarleagues/wars/%23WAR1',
                    ),
                ).toThrow(CocApiError);
            }

            // Boundary: incomplete or invalid participant envelope still falls through to strict validation
            for (const incompleteEnvelope of [
                { state: 'inWar', clan: { tag: '#OTHER1' } },
                { state: 'inWar', opponent: { tag: '#OTHER2' } },
                { state: 'inWar', clan: { tag: 'unknown' }, opponent: { tag: '#OTHER2' } },
                { state: 'inWar', clan: { tag: '#OTHER1' }, opponent: { tag: '' } },
                { state: 'inWar', clan: { tag: '#OTHER 1' }, opponent: { tag: '#OTHER2' } },
            ]) {
                let caught: unknown;
                try {
                    parseCwlWarResponse(incompleteEnvelope, '#OUR', '/clanwarleagues/wars/%23WAR1');
                } catch (err) {
                    caught = err;
                }
                expect(caught).toBeInstanceOf(CocApiError);
                expect((caught as CocApiError).kind).toBe('invalid_schema');
            }
        });

        it('produces identical warUID and timestamps for .000Z and Z formats across regular and CWL wars', () => {
            const basePayload = {
                state: 'inWar',
                teamSize: 15,
                clan: {
                    tag: '#OUR',
                    name: 'Our Clan',
                    members: [{ tag: '#P1', name: 'P1', townhallLevel: 16, mapPosition: 1 }],
                },
                opponent: {
                    tag: '#ENEMY',
                    name: 'Enemy Clan',
                    members: [{ tag: '#E1', name: 'E1', townhallLevel: 15, mapPosition: 1 }],
                },
            };

            const withMillis = {
                ...basePayload,
                preparationStartTime: '20260401T120000.000Z',
                startTime: '20260402T120000.000Z',
                endTime: '20260403T120000.000Z',
            };
            const withoutMillis = {
                ...basePayload,
                preparationStartTime: '20260401T120000Z',
                startTime: '20260402T120000Z',
                endTime: '20260403T120000Z',
            };

            const regularWithMillis = parseCurrentWarResponse(
                withMillis,
                '#OUR',
                '/clans/%23OUR/currentwar',
            );
            const regularWithoutMillis = parseCurrentWarResponse(
                withoutMillis,
                '#OUR',
                '/clans/%23OUR/currentwar',
            );
            expect(regularWithMillis?.clanwar.warUID).toBe('#OUR_#ENEMY_#OUR_20260401T120000');
            expect(regularWithoutMillis?.clanwar.warUID).toBe(regularWithMillis?.clanwar.warUID);
            expect(regularWithoutMillis?.clanwar.preparationStartTime).toBe(
                regularWithMillis?.clanwar.preparationStartTime,
            );

            const cwlWithMillis = parseCwlWarResponse(
                withMillis,
                '#OUR',
                '/clanwarleagues/wars/%23WAR1',
            );
            const cwlWithoutMillis = parseCwlWarResponse(
                withoutMillis,
                '#OUR',
                '/clanwarleagues/wars/%23WAR1',
            );
            const cwlWithoutMillisRepeated = parseCwlWarResponse(
                withoutMillis,
                '#OUR',
                '/clanwarleagues/wars/%23WAR1',
            );
            expect(cwlWithMillis?.clanwar.warUID).toBe('#OUR_#ENEMY_#OUR_20260401T120000');
            expect(cwlWithoutMillis?.clanwar.warUID).toBe(cwlWithMillis?.clanwar.warUID);
            expect(cwlWithoutMillisRepeated?.clanwar.warUID).toBe(cwlWithMillis?.clanwar.warUID);
        });
    });

    describe('parseRaidSeasonsResponse', () => {
        it('parses raid season with Unix timestamps and member snapshots', () => {
            const payload = {
                items: [
                    {
                        state: 'ended',
                        startTime: '20240101T000000.000Z',
                        endTime: '20240102T000000.000Z',
                        capitalTotalLoot: 250000,
                        raidsCompleted: 5,
                        totalAttacks: 80,
                        enemyDistrictsDestroyed: 12,
                        offensiveReward: 1500,
                        defensiveReward: 700,
                        members: [
                            {
                                tag: '#P1',
                                name: 'Raid Leader',
                                attacks: 6,
                                bonusAttackLimit: 1,
                                capitalResourcesLooted: 32000,
                            },
                            { tag: '#P2' },
                        ],
                    },
                ],
            };

            const result = parseRaidSeasonsResponse(
                payload,
                '#CLAN',
                '/clans/%23CLAN/capitalraidseasons?limit=1',
            );
            expect(result).toEqual({
                clanRaid: {
                    clanTag: '#CLAN',
                    startTime: 1704067200,
                    endTime: 1704153600,
                    state: 'ended',
                    totalLoot: 250000,
                    raidsCompleted: 5,
                    totalAttacks: 80,
                    enemyDistrictsDestroyed: 12,
                    offensiveReward: 1500,
                    defensiveReward: 700,
                },
                playerRaidSnapshots: [
                    {
                        playerTag: '#P1',
                        playerName: 'Raid Leader',
                        attacksCount: 6,
                        bonusAttack: 1,
                        totalLoot: 32000,
                    },
                    { playerTag: '#P2', attacksCount: 0, bonusAttack: 0, totalLoot: 0 },
                ],
            });
        });

        it('trims non-empty member names and omits playerName when name is missing, null, or blank', () => {
            const payload = {
                items: [
                    {
                        state: 'ended',
                        startTime: '20240101T000000.000Z',
                        endTime: '20240102T000000.000Z',
                        members: [
                            { tag: '#P1', name: '  Guest Hero  ', attacks: 6 },
                            { tag: '#P2', attacks: 5 },
                            { tag: '#P3', name: null, attacks: 4 },
                            { tag: '#P4', name: '', attacks: 3 },
                            { tag: '#P5', name: '   ', attacks: 2 },
                        ],
                    },
                ],
            };

            const result = parseRaidSeasonsResponse(
                payload,
                '#CLAN',
                '/clans/%23CLAN/capitalraidseasons?limit=1',
            );

            expect(result?.playerRaidSnapshots).toEqual([
                {
                    playerTag: '#P1',
                    playerName: 'Guest Hero',
                    attacksCount: 6,
                    bonusAttack: 0,
                    totalLoot: 0,
                },
                { playerTag: '#P2', attacksCount: 5, bonusAttack: 0, totalLoot: 0 },
                { playerTag: '#P3', attacksCount: 4, bonusAttack: 0, totalLoot: 0 },
                { playerTag: '#P4', attacksCount: 3, bonusAttack: 0, totalLoot: 0 },
                { playerTag: '#P5', attacksCount: 2, bonusAttack: 0, totalLoot: 0 },
            ]);
        });

        it('returns null for empty items array (clan without raid history)', () => {
            const result = parseRaidSeasonsResponse(
                { items: [] },
                '#CLAN',
                '/clans/%23CLAN/capitalraidseasons?limit=1',
            );
            expect(result).toBeNull();
        });

        it('returns null for scheduled raid season even without members array or valid timestamps', () => {
            for (const scheduled of [
                { items: [{ state: 'scheduled' }] },
                { items: [{ state: 'scheduled', startTime: '00000000T00000', endTime: '' }] },
            ]) {
                const result = parseRaidSeasonsResponse(
                    scheduled,
                    '#CLAN',
                    '/clans/%23CLAN/capitalraidseasons?limit=1',
                );
                expect(result).toBeNull();
            }
        });

        it('throws CocApiError(invalid_schema) for missing items, missing members, invalid tags, or invalid/zero timestamps', () => {
            const validSeason = {
                state: 'ongoing',
                startTime: '20240101T000000.000Z',
                endTime: '20240104T000000.000Z',
                members: [{ tag: '#P1' }],
            };

            for (const bad of [
                {},
                { items: 'not-an-array' },
                { items: [{ state: 'ongoing' }] },
                { items: [{ ...validSeason, members: undefined }] },
                { items: [{ state: 1, members: [] }] },
                { items: [{ ...validSeason, startTime: undefined }] },
                { items: [{ ...validSeason, endTime: undefined }] },
                { items: [{ ...validSeason, startTime: '00000000T00000' }] },
                { items: [{ ...validSeason, endTime: '19700101T000000.000Z' }] },
                { items: [{ ...validSeason, state: 'ended', startTime: 'invalid' }] },
                { items: [{ ...validSeason, members: [{}] }] },
                { items: [{ ...validSeason, members: [{ tag: 'unknown' }] }] },
                { items: [{ ...validSeason, members: [{ tag: '' }] }] },
                { items: [{ ...validSeason, members: [{ tag: '#' }] }] },
                { items: [{ ...validSeason, members: [{ tag: '#P1', attacks: '6' }] }] },
                { items: [{ ...validSeason, members: [{ tag: '#P1', name: 123 }] }] },
            ]) {
                let caught: unknown;
                try {
                    parseRaidSeasonsResponse(
                        bad,
                        '#CLAN',
                        '/clans/%23CLAN/capitalraidseasons?limit=1',
                    );
                } catch (err) {
                    caught = err;
                }
                expect(caught, `Expected invalid_schema for ${JSON.stringify(bad)}`).toBeInstanceOf(
                    CocApiError,
                );
                expect((caught as CocApiError).kind).toBe('invalid_schema');
                expect((caught as CocApiError).retryable).toBe(false);
            }
        });
    });

    describe('parseRaidSeasonsListResponse', () => {
        it('parses multiple raid seasons in order and skips scheduled items', () => {
            const payload = {
                items: [
                    {
                        state: 'scheduled',
                    },
                    {
                        state: 'ongoing',
                        startTime: '20260821T070000.000Z',
                        endTime: '20260824T070000.000Z',
                        capitalTotalLoot: 50000,
                        raidsCompleted: 2,
                        totalAttacks: 12,
                        enemyDistrictsDestroyed: 4,
                        offensiveReward: 400,
                        defensiveReward: 100,
                        members: [
                            {
                                tag: '#P1',
                                name: 'Alice',
                                attacks: 6,
                                bonusAttackLimit: 1,
                                capitalResourcesLooted: 25000,
                            },
                        ],
                    },
                    {
                        state: 'ended',
                        startTime: '20260814T070000.000Z',
                        endTime: '20260817T070000.000Z',
                        capitalTotalLoot: 120000,
                        raidsCompleted: 5,
                        totalAttacks: 30,
                        enemyDistrictsDestroyed: 15,
                        offensiveReward: 1000,
                        defensiveReward: 250,
                        members: [
                            {
                                tag: '#P2',
                                name: 'Bob',
                                attacks: 5,
                                bonusAttackLimit: 0,
                                capitalResourcesLooted: 18000,
                            },
                        ],
                    },
                ],
            };

            const seasons = parseRaidSeasonsListResponse(
                payload,
                '#CLAN',
                '/clans/%23CLAN/capitalraidseasons?limit=4',
            );

            expect(seasons).toHaveLength(2);
            expect(seasons[0]?.clanRaid).toMatchObject({
                clanTag: '#CLAN',
                state: 'ongoing',
                totalLoot: 50000,
            });
            expect(seasons[0]?.playerRaidSnapshots).toEqual([
                {
                    playerTag: '#P1',
                    playerName: 'Alice',
                    attacksCount: 6,
                    bonusAttack: 1,
                    totalLoot: 25000,
                },
            ]);
            expect(seasons[1]?.clanRaid).toMatchObject({
                clanTag: '#CLAN',
                state: 'ended',
                totalLoot: 120000,
            });
            expect(seasons[1]?.playerRaidSnapshots).toEqual([
                {
                    playerTag: '#P2',
                    playerName: 'Bob',
                    attacksCount: 5,
                    bonusAttack: 0,
                    totalLoot: 18000,
                },
            ]);
        });

        it('returns empty array on empty items or only scheduled seasons and rejects missing members in any season', () => {
            expect(
                parseRaidSeasonsListResponse(
                    { items: [] },
                    '#CLAN',
                    '/clans/%23CLAN/capitalraidseasons?limit=4',
                ),
            ).toEqual([]);
            expect(
                parseRaidSeasonsListResponse(
                    { items: [{ state: 'scheduled' }] },
                    '#CLAN',
                    '/clans/%23CLAN/capitalraidseasons?limit=4',
                ),
            ).toEqual([]);

            expect(() =>
                parseRaidSeasonsListResponse(
                    {
                        items: [
                            {
                                state: 'ended',
                                startTime: '20260821T070000.000Z',
                                endTime: '20260824T070000.000Z',
                                members: [],
                            },
                            {
                                state: 'ended',
                                startTime: '20260814T070000.000Z',
                                endTime: '20260817T070000.000Z',
                            },
                        ],
                    },
                    '#CLAN',
                    '/clans/%23CLAN/capitalraidseasons?limit=4',
                ),
            ).toThrow(CocApiError);
        });
    });

    describe('parseCwlLeagueGroupResponse', () => {
        it('returns null when state is notInWar', () => {
            expect(
                parseCwlLeagueGroupResponse(
                    { state: 'notInWar' },
                    '#CLAN',
                    '/clans/%23CLAN/currentwar/leaguegroup',
                ),
            ).toBeNull();
        });

        it('parses season, members across clans, and rounds warTags', () => {
            const payload = {
                state: 'inWar',
                season: '2026-08',
                clans: [
                    {
                        tag: '#C1',
                        members: [{ tag: '#P1', name: 'One', townHallLevel: 16 }, { tag: '#P2' }],
                    },
                ],
                rounds: [{ warTags: ['#W1', '#0'] }],
            };

            const result = parseCwlLeagueGroupResponse(
                payload,
                '#C1',
                '/clans/%23C1/currentwar/leaguegroup',
            );

            expect(result).toEqual({
                season: { clanTag: '#C1', seasonId: '2026-08' },
                members: [
                    {
                        playerTag: '#P1',
                        playerName: 'One',
                        townhallLevel: 16,
                        clanTag: '#C1',
                        seasonId: '2026-08',
                    },
                    {
                        playerTag: '#P2',
                        playerName: 'Unknown',
                        townhallLevel: 0,
                        clanTag: '#C1',
                        seasonId: '2026-08',
                    },
                ],
                rounds: [['#W1', '#0']],
            });
        });

        it('throws CocApiError(invalid_schema) when season, rounds, clan tag, or member tag are missing or malformed', () => {
            for (const bad of [
                { state: 'inWar', season: '2026-08' },
                { state: 'inWar', rounds: [] },
                { state: 'inWar', season: 2026, rounds: [] },
                {
                    state: 'inWar',
                    season: '2026-08',
                    rounds: [],
                    clans: [{ members: [{ tag: '#P1' }] }],
                },
                {
                    state: 'inWar',
                    season: '2026-08',
                    rounds: [],
                    clans: [{ tag: 'unknown', members: [] }],
                },
                {
                    state: 'inWar',
                    season: '2026-08',
                    rounds: [],
                    clans: [{ tag: '#C1', members: [{}] }],
                },
                {
                    state: 'inWar',
                    season: '2026-08',
                    rounds: [],
                    clans: [{ tag: '#C1', members: [{ tag: '' }] }],
                },
                {
                    state: 'inWar',
                    season: '2026-08',
                    rounds: [],
                    clans: [{ tag: '#C1', members: [{ tag: 'unknown' }] }],
                },
                {
                    state: 'inWar',
                    season: '2026-08',
                    rounds: [],
                    clans: [{ tag: '#C1', members: [{ tag: '#P1', townHallLevel: '16' }] }],
                },
            ]) {
                let caught: unknown;
                try {
                    parseCwlLeagueGroupResponse(bad, '#C1', '/clans/%23C1/currentwar/leaguegroup');
                } catch (err) {
                    caught = err;
                }
                expect(caught, `Expected invalid_schema for ${JSON.stringify(bad)}`).toBeInstanceOf(
                    CocApiError,
                );
                expect((caught as CocApiError).kind).toBe('invalid_schema');
                expect((caught as CocApiError).retryable).toBe(false);
            }
        });
    });
});
