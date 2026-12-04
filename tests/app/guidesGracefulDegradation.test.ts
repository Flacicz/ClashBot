import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

import type { ApiResponse, Update, UserFromGetMe } from 'grammy/types';
import { afterEach, describe, expect, it } from 'vitest';

import {
    ClansRepo,
    createApplication,
    createLogger,
    FakeClock,
    GUIDES_UNAVAILABLE_TEXT,
    ShutdownCoordinator,
    SubscriptionRepo,
    TelegramBotService,
    type AppConfig,
    type Application,
    type ClosableCocApiClient,
    type CompleteClanData,
    type CompleteClanwarData,
    type CompleteClanwarsLeagueData,
    type CompleteRaidData,
    type TelegramGateway,
} from '../../src/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const MIGRATIONS_PATH = path.join(REPO_ROOT, 'migrations');

const TEST_BOT_INFO: UserFromGetMe = {
    id: 999000,
    is_bot: true,
    first_name: 'ClashBot',
    username: 'ClashTestBot',
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: true,
    allows_users_to_create_topics: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
};

interface LogRecord {
    readonly level: number;
    readonly msg?: string;
    readonly attackGuidesPath?: string;
    readonly err?: { readonly name?: string; readonly message?: string };
}

function createBufferingLogger(): {
    readonly logger: ReturnType<typeof createLogger>;
    readonly records: LogRecord[];
} {
    const records: LogRecord[] = [];
    const destination = new Writable({
        write(chunk, _encoding, callback) {
            const text = String(chunk).trim();
            for (const line of text.split('\n')) {
                const trimmed = line.trim();
                if (trimmed.length > 0) {
                    records.push(JSON.parse(trimmed) as LogRecord);
                }
            }
            callback();
        },
    });
    return {
        logger: createLogger({ level: 'debug', pretty: false, destination }),
        records,
    };
}

function makeTestConfig(
    dbPath: string,
    attackGuidesPath: string,
    overrides: Partial<AppConfig> = {},
): AppConfig {
    return {
        useTunnel: false,
        tunnelBaseUrl: 'https://localhost:8080/v1',
        baseUrl: 'https://api.clashofclans.com/v1/',
        databasePath: dbPath,
        migrationPath: MIGRATIONS_PATH,
        snapshotRetentionDays: 90,
        attackGuidesPath,
        maxTrackedClans: 20,
        supercellToken: 'test-supercell-token',
        telegramToken: '123456:TEST-TOKEN',
        ...overrides,
    };
}

function makeClanData(
    tag: string,
    players: readonly { readonly tag: string; readonly name: string }[],
): CompleteClanData {
    return {
        clan: {
            tag,
            name: 'Degraded Guides Clan',
            description: 'Monitoring still works',
            locationId: 32000193,
            locationName: 'Russia',
            chatLanguageId: 75000011,
            chatLanguage: 'Russian',
            isFamilyFriendly: false,
        },
        clanSnapshot: {
            clanTag: tag,
            type: 'inviteOnly',
            membersCount: players.length,
            clanLevel: 15,
            clanPoints: 40_000,
            clanBuilderBasePoints: 25_000,
            clanCapitalPoints: 3_500,
            capitalHallLevel: 10,
            capitalLeagueId: 85000018,
            requiredTrophies: 2_000,
            requiredBuilderBaseTrophies: 1_000,
            requiredTownhallLevel: 12,
            warFrequency: 'always',
            isWarLogPublic: true,
            warWinStreak: 4,
            warWins: 150,
            warTies: 2,
            warLosses: 30,
            warLeagueId: 48000013,
        },
        players: players.map((player) => ({
            tag: player.tag,
            name: player.name,
            clanTag: tag,
        })),
        playerSnapshots: players.map((player, index) => ({
            playerTag: player.tag,
            clanTag: tag,
            role: index === 0 ? 'leader' : 'member',
            townHallLevel: 16,
            expLevel: 210,
            clanRank: index + 1,
            leagueId: 29000022,
            builderBaseLeagueId: 44000010,
            trophies: 5_000,
            builderBaseTrophies: 3_500,
            donations: 100,
            donationsReceived: 100,
        })),
    };
}

function createStubCocClient(getClanData?: () => CompleteClanData | null): ClosableCocApiClient {
    return {
        getCompleteClanData(): Promise<CompleteClanData | null> {
            return Promise.resolve(getClanData ? getClanData() : null);
        },
        getCompleteClanwarData(): Promise<CompleteClanwarData | null> {
            return Promise.resolve(null);
        },
        getCompleteClanwarsLeagueData(): Promise<CompleteClanwarsLeagueData | null> {
            return Promise.resolve(null);
        },
        getCompleteRaidData(): Promise<CompleteRaidData | null> {
            return Promise.resolve(null);
        },
        close(): Promise<void> {
            return Promise.resolve();
        },
    };
}

interface RecordedBotCall {
    readonly method: string;
    readonly payload: Record<string, unknown>;
}

function installFakeBotTransport(service: TelegramBotService): RecordedBotCall[] {
    const calls: RecordedBotCall[] = [];
    service.bot.botInfo = TEST_BOT_INFO;
    service.bot.api.config.use((_prev, method, payload) => {
        const record = payload as Record<string, unknown>;
        calls.push({ method, payload: record });

        if (method === 'sendMessage') {
            const text = typeof record.text === 'string' ? record.text : '';
            return Promise.resolve({
                ok: true,
                result: {
                    message_id: calls.length,
                    date: Math.floor(Date.now() / 1000),
                    chat: { id: Number(record.chat_id ?? 0), type: 'private' },
                    text,
                },
            } as unknown as ApiResponse<never>);
        }

        return Promise.resolve({
            ok: true,
            result: true,
        } as unknown as ApiResponse<never>);
    });
    return calls;
}

function makeCallbackUpdate(data: string, updateId: number): Update {
    return {
        update_id: updateId,
        callback_query: {
            id: `cb-${String(updateId)}`,
            from: {
                id: 777,
                is_bot: false,
                first_name: 'Chief',
            },
            chat_instance: 'test-instance',
            data,
            message: {
                message_id: 42,
                date: 1_700_000_000,
                chat: {
                    id: 777,
                    type: 'private',
                    first_name: 'Chief',
                },
                text: 'menu',
            },
        },
    };
}

function makeMessageUpdate(text: string, updateId: number): Update {
    return {
        update_id: updateId,
        message: {
            message_id: updateId,
            date: 1_700_000_000,
            chat: {
                id: 777,
                type: 'private',
                first_name: 'Chief',
            },
            from: {
                id: 777,
                is_bot: false,
                first_name: 'Chief',
            },
            text,
        },
    };
}

describe('Attack guides catalog graceful degradation in createApplication (#61)', () => {
    const tempDirs: string[] = [];
    const activeApps: Application[] = [];

    afterEach(async () => {
        while (activeApps.length > 0) {
            const app = activeApps.pop();
            if (app !== undefined) {
                await app.coordinator.shutdown();
            }
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir !== undefined) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('starts application without throwing when attack_guides.json is missing, logs error, and degrades guides UI', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clashbot-guides-missing-'));
        tempDirs.push(dir);
        const dbPath = path.join(dir, 'test.sqlite');
        const missingGuidesPath = path.join(dir, 'does_not_exist.json');

        const { logger, records } = createBufferingLogger();
        const clock = new FakeClock(Date.parse('2026-04-01T12:00:00.000Z'));
        const coordinator = new ShutdownCoordinator({ clock, logger });

        const app = await createApplication(makeTestConfig(dbPath, missingGuidesPath), {
            logger,
            clock,
            coordinator,
            cocApiClient: createStubCocClient(),
            telegramGateway: {
                sendMessage: () => Promise.resolve(),
            },
        });
        activeApps.push(app);

        const errorLogs = records.filter((entry) => entry.level === 50);
        expect(errorLogs.length).toBeGreaterThanOrEqual(1);
        expect(errorLogs.some((entry) => entry.attackGuidesPath === missingGuidesPath)).toBe(true);

        if (!(app.telegramBotService instanceof TelegramBotService)) {
            throw new Error('Expected app.telegramBotService to be TelegramBotService');
        }
        const botService = app.telegramBotService;
        const calls = installFakeBotTransport(botService);

        await botService.bot.handleUpdate(makeCallbackUpdate('guides:townhalls', 1));
        await botService.bot.handleUpdate(
            makeCallbackUpdate('guides:guide:14:zap_dragons_th14', 2),
        );

        const edits = calls.filter((call) => call.method === 'editMessageText');
        expect(edits).toHaveLength(2);
        for (const edit of edits) {
            expect(edit.payload.text).toBe(GUIDES_UNAVAILABLE_TEXT);
            const markup = edit.payload.reply_markup as {
                inline_keyboard: { text: string; callback_data: string }[][];
            };
            expect(markup.inline_keyboard).toEqual([
                [{ text: '🏠 В главное меню', callback_data: 'menu:start' }],
            ]);
        }

        // Other Telegram commands keep working normally
        await botService.bot.handleUpdate(makeMessageUpdate('/help', 3));
        const sent = calls.filter((call) => call.method === 'sendMessage');
        expect(sent).toHaveLength(1);
        expect(sent[0]?.payload.text).toContain('Помощь');
    });

    it.each([
        ['invalid JSON', '{"guides":['],
        [
            'invalid schema',
            JSON.stringify({
                guides: [
                    {
                        id: 'bad_url_guide',
                        army_id: 'dragons',
                        variant_id: 'v1',
                        variant_title: 'V1',
                        title: 'Bad URL',
                        town_halls: [14],
                        youtube_url: 'not-a-url',
                    },
                ],
            }),
        ],
    ])(
        'starts application and continues clan monitoring + outbox delivery when attack_guides.json has %s',
        async (_label, brokenContent) => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clashbot-guides-broken-'));
            tempDirs.push(dir);
            const dbPath = path.join(dir, 'test.sqlite');
            const brokenGuidesPath = path.join(dir, 'attack_guides.json');
            fs.writeFileSync(brokenGuidesPath, brokenContent, 'utf8');

            const { logger, records } = createBufferingLogger();
            const clock = new FakeClock(Date.parse('2026-04-01T12:00:00.000Z'));
            const coordinator = new ShutdownCoordinator({ clock, logger });

            const delivered: { chatId: number; text: string; threadId: number }[] = [];
            const telegramGateway: TelegramGateway = {
                sendMessage(chatId: number, text: string, messageThreadId = 0): Promise<void> {
                    delivered.push({ chatId, text, threadId: messageThreadId });
                    return Promise.resolve();
                },
            };

            let syncPhase = 0;
            const cocApiClient = createStubCocClient(() => {
                syncPhase += 1;
                if (syncPhase === 1) {
                    return makeClanData('#2PPLQ', [{ tag: '#P1', name: 'Leader One' }]);
                }
                return makeClanData('#2PPLQ', [
                    { tag: '#P1', name: 'Leader One' },
                    { tag: '#P2', name: 'Newcomer Two' },
                ]);
            });

            const app = await createApplication(makeTestConfig(dbPath, brokenGuidesPath), {
                logger,
                clock,
                coordinator,
                cocApiClient,
                telegramGateway,
                clanManagerOptions: { cycleIntervalMs: 1_000 },
            });
            activeApps.push(app);

            const errorLogs = records.filter((entry) => entry.level === 50);
            expect(errorLogs.length).toBeGreaterThanOrEqual(1);
            expect(errorLogs.some((entry) => entry.attackGuidesPath === brokenGuidesPath)).toBe(
                true,
            );

            // Seed a tracked clan and chat subscription, then run two sync cycles to emit & deliver a member-join event
            const clansRepo = new ClansRepo(app.db);
            const subscriptionRepo = new SubscriptionRepo(app.db);
            clansRepo.insertMinimalClan('#2PPLQ');
            subscriptionRepo.saveTelegramChat(-100555, 0, 'Test Clan Chat');
            subscriptionRepo.subscribeToChat(-100555, 0, '#2PPLQ', 'all');

            const syncController = new AbortController();
            const syncLoop = app.clanManager.syncAll(syncController.signal);

            // Wait for cycle 1 (initial baseline) to complete all services and enter sleep
            for (let attempt = 0; attempt < 50 && clock.pendingSleepCount() === 0; attempt += 1) {
                await Promise.resolve();
            }
            expect(syncPhase).toBe(1);
            expect(clock.pendingSleepCount()).toBe(1);

            // Advance clock to trigger cycle 2 (detects Newcomer Two joining) and wait until it sleeps again
            clock.advance(1_000);
            for (
                let attempt = 0;
                attempt < 50 && (syncPhase < 2 || clock.pendingSleepCount() === 0);
                attempt += 1
            ) {
                await Promise.resolve();
            }
            expect(syncPhase).toBe(2);
            expect(clock.pendingSleepCount()).toBe(1);

            syncController.abort();
            await syncLoop;

            app.domainEventWorker.processPending();
            await app.notificationWorker.processPending();

            expect(delivered).toHaveLength(1);
            expect(delivered[0]?.chatId).toBe(-100555);
            expect(delivered[0]?.text).toContain('Newcomer Two');
        },
    );
});
