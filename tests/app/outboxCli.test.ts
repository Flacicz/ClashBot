import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    ClansRepo,
    Database,
    DomainEventsRepo,
    EXIT_FAILURE,
    EXIT_OK,
    FakeClock,
    MigratorManager,
    NotificationRepo,
    NotificationWorker,
    SubscriptionRepo,
    TransactionManager,
    ValidationError,
    acquireDatabaseInstanceLock,
    main,
    parseOutboxCliArgs,
    type DatabaseInstanceLock,
    type TelegramGateway,
} from '../../src/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');

function mustExist<T>(value: T | null | undefined, label: string): T {
    if (value === undefined || value === null) {
        throw new Error(`Expected ${label} to be defined`);
    }
    return value;
}

describe('parseOutboxCliArgs', () => {
    it('parses failed and requeue subcommands with all supported flags including negative chat IDs', () => {
        expect(parseOutboxCliArgs(['failed'])).toEqual({
            kind: 'run',
            action: 'failed',
            configPath: 'config.json',
            dryRun: false,
        });

        expect(
            parseOutboxCliArgs([
                'requeue',
                '--config',
                '/opt/clashbot/config.json',
                '--id',
                '42',
                '--event-type',
                'war_ended',
                '--chat-id',
                '-1001234567890',
                '--limit',
                '10',
                '--dry-run',
            ]),
        ).toEqual({
            kind: 'run',
            action: 'requeue',
            configPath: '/opt/clashbot/config.json',
            id: 42,
            eventType: 'war_ended',
            chatId: -1001234567890,
            limit: 10,
            dryRun: true,
        });

        // Inline --flag=value form and --config before subcommand
        expect(
            parseOutboxCliArgs([
                '--config=custom.json',
                'failed',
                '--chat-id=-500',
                '--id=7',
                '--event-type=war_reminder',
                '--limit=25',
            ]),
        ).toEqual({
            kind: 'run',
            action: 'failed',
            configPath: 'custom.json',
            id: 7,
            eventType: 'war_reminder',
            chatId: -500,
            limit: 25,
            dryRun: false,
        });

        expect(parseOutboxCliArgs(['--help'])).toEqual({ kind: 'help' });
        expect(parseOutboxCliArgs(['failed', '-h'])).toEqual({ kind: 'help' });
    });

    it('rejects missing/unknown subcommands, --dry-run on failed, unknown flags, and invalid numeric values', () => {
        const invalidCases: readonly (readonly string[])[] = [
            [],
            ['unknown'],
            ['failed', 'extra'],
            ['failed', '--dry-run'],
            ['requeue', '--dry-run=true'],
            ['failed', '--unknown-flag'],
            ['failed', '--config'],
            ['failed', '--config', '--limit', '5'],
            ['failed', '--id', '0'],
            ['failed', '--id', '-1'],
            ['failed', '--id', '1.5'],
            ['failed', '--id', 'abc'],
            ['failed', '--limit', '0'],
            ['failed', '--limit', '-5'],
            ['failed', '--chat-id', 'not-a-number'],
            ['failed', '--chat-id', '--limit'],
            ['failed', '--event-type', ''],
            ['failed', '--event-type='],
            ['failed', '--event-type', '--limit'],
        ];

        for (const args of invalidCases) {
            expect(() => parseOutboxCliArgs(args), `args=${JSON.stringify(args)}`).toThrow(
                ValidationError,
            );
        }
    });
});

describe('CLI outbox subcommand via main()', () => {
    const tempDirs: string[] = [];
    const openDatabases: Database[] = [];
    const activeLocks: DatabaseInstanceLock[] = [];

    function createWorkspace(): {
        dir: string;
        dbPath: string;
        configPath: string;
        db: Database;
        clansRepo: ClansRepo;
        subscriptionRepo: SubscriptionRepo;
        domainEventsRepo: DomainEventsRepo;
        notificationRepo: NotificationRepo;
    } {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clashbot-outbox-cli-'));
        tempDirs.push(dir);

        const dbPath = path.join(dir, 'database.sqlite');
        const configPath = path.join(dir, 'config.json');
        // Intentionally NO .env and NO API tokens: outbox CLI must not require secrets.
        fs.writeFileSync(
            configPath,
            JSON.stringify({ database: { path: dbPath, migrations_path: REAL_MIGRATIONS_PATH } }),
            'utf8',
        );

        const db = new Database(dbPath);
        openDatabases.push(db);
        const txManager = new TransactionManager(db);
        new MigratorManager(db, txManager).migrate(REAL_MIGRATIONS_PATH);

        return {
            dir,
            dbPath,
            configPath,
            db,
            clansRepo: new ClansRepo(db),
            subscriptionRepo: new SubscriptionRepo(db),
            domainEventsRepo: new DomainEventsRepo(db),
            notificationRepo: new NotificationRepo(db),
        };
    }

    function createDestination(
        domainEventsRepo: DomainEventsRepo,
        eventId: string,
        subscriptionId: number,
        chatId: number,
    ): number {
        domainEventsRepo.appendEvent(
            {
                eventType: 'war_ended',
                eventId,
                payload: '{}',
                payloadVersion: 1,
                clanTag: '#CLAN1',
            },
            [
                {
                    chatId,
                    messageThreadId: 0,
                    category: 'summaries',
                    subscriptionId,
                },
            ],
        );
        const pending = domainEventsRepo.getPendingDestinations(100);
        const dest = mustExist(
            pending.find((d) => d.eventId === eventId && d.subscriptionId === subscriptionId),
            'destination',
        );
        return dest.destinationId;
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
        while (activeLocks.length > 0) {
            activeLocks.pop()?.release();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir !== undefined) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('prints help text with EXIT_OK and returns EXIT_FAILURE on invalid arguments', async () => {
        const stdoutLines: string[] = [];
        const stderrLines: string[] = [];

        const helpCode = await main(['outbox', '--help'], {
            outboxCliOptions: {
                stdout: (line) => stdoutLines.push(line),
                stderr: (line) => stderrLines.push(line),
            },
        });
        expect(helpCode).toBe(EXIT_OK);
        expect(stdoutLines.join('\n')).toContain('outbox failed');
        expect(stdoutLines.join('\n')).toContain('outbox requeue');
        expect(stderrLines).toEqual([]);

        const errStdout: string[] = [];
        const errStderr: string[] = [];
        const invalidCode = await main(['outbox', 'failed', '--dry-run'], {
            outboxCliOptions: {
                stdout: (line) => errStdout.push(line),
                stderr: (line) => errStderr.push(line),
            },
        });
        expect(invalidCode).toBe(EXIT_FAILURE);
        expect(errStdout).toEqual([]);
        expect(errStderr.join('\n')).toContain('--dry-run');
    });

    it('fails cleanly without creating an empty database file when database.path does not exist', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clashbot-outbox-missing-'));
        tempDirs.push(dir);

        const missingDbPath = path.join(dir, 'does-not-exist.sqlite');
        const configPath = path.join(dir, 'config.json');
        fs.writeFileSync(configPath, JSON.stringify({ database: { path: missingDbPath } }), 'utf8');

        const stderrLines: string[] = [];
        const code = await main(['outbox', 'failed', '--config', configPath], {
            outboxCliOptions: {
                stdout: () => undefined,
                stderr: (line) => stderrLines.push(line),
            },
        });

        expect(code).toBe(EXIT_FAILURE);
        expect(stderrLines.join('\n')).toContain(missingDbPath);
        expect(fs.existsSync(missingDbPath)).toBe(false);
    });

    it('views failed notifications, runs dry-run, requeues safely on a live WAL DB with active instance lock, and refuses cancelled/expired rows', async () => {
        const {
            dbPath,
            configPath,
            db,
            clansRepo,
            subscriptionRepo,
            domainEventsRepo,
            notificationRepo,
        } = createWorkspace();

        const now = 1_700_000_000;
        const clock = new FakeClock(now * 1000);

        clansRepo.insertMinimalClan('#CLAN1');
        subscriptionRepo.saveTelegramChat(-1001, 0, 'Active Group');
        subscriptionRepo.saveTelegramChat(-1002, 0, 'Cancelled Group');
        subscriptionRepo.subscribeToChat(-1001, 0, '#CLAN1', 'all');
        subscriptionRepo.subscribeToChat(-1002, 0, '#CLAN1', 'all');

        const activeSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1001, 0, '#CLAN1'),
            'activeSubId',
        );
        const cancelledSubId = mustExist(
            subscriptionRepo.getSubscriptionId(-1002, 0, '#CLAN1'),
            'cancelledSubId',
        );

        const activeDest = createDestination(domainEventsRepo, 'cli-1', activeSubId, -1001);
        const cancelledDest = createDestination(domainEventsRepo, 'cli-2', cancelledSubId, -1002);

        // 1) Active multi-part report (part 1 sent, parts 2 & 3 failed)
        notificationRepo.enqueueDomainEventIfAbsent(
            'Report P1',
            activeDest,
            'war_ended',
            'cli-1',
            -1001,
            0,
            1,
            3,
        );
        notificationRepo.enqueueDomainEventIfAbsent(
            'Report P2',
            activeDest,
            'war_ended',
            'cli-1',
            -1001,
            0,
            2,
            3,
        );
        notificationRepo.enqueueDomainEventIfAbsent(
            'Report P3',
            activeDest,
            'war_ended',
            'cli-1',
            -1001,
            0,
            3,
            3,
        );
        // 2) Expired reminder on active subscription
        notificationRepo.enqueueDomainEventIfAbsent(
            'Expired reminder',
            activeDest,
            'war_reminder',
            'cli-1:one_hour_left',
            -1001,
            0,
            1,
            1,
            now - 5,
        );
        // 3) Failed report on cancelled subscription
        notificationRepo.enqueueDomainEventIfAbsent(
            'Cancelled chat report',
            cancelledDest,
            'war_ended',
            'cli-2',
            -1002,
            0,
        );

        const idByText = new Map<string, number>(
            db.connection
                .prepare<[], { id: number; message_text: string }>(
                    'SELECT id, message_text FROM notifications;',
                )
                .all()
                .map((row) => [row.message_text, row.id]),
        );
        const p1Id = mustExist(idByText.get('Report P1'), 'p1Id');
        const p2Id = mustExist(idByText.get('Report P2'), 'p2Id');
        const p3Id = mustExist(idByText.get('Report P3'), 'p3Id');
        const expiredId = mustExist(idByText.get('Expired reminder'), 'expiredId');
        const cancelledId = mustExist(idByText.get('Cancelled chat report'), 'cancelledId');

        expect(notificationRepo.claimForSending(p1Id, now - 60)).toBe(true);
        expect(notificationRepo.markAsSent(p1Id)).toBe(true);

        expect(notificationRepo.claimForSending(p2Id, now - 50)).toBe(true);
        expect(notificationRepo.markAsFailed(p2Id, 'HTTP 502 Bad Gateway')).toBe(true);

        expect(notificationRepo.claimForSending(expiredId, now - 40)).toBe(true);
        expect(notificationRepo.markAsFailed(expiredId, 'HTTP 503 Service Unavailable')).toBe(true);

        expect(notificationRepo.claimForSending(cancelledId, now - 30)).toBe(true);
        expect(notificationRepo.markAsFailed(cancelledId, 'Forbidden: bot was kicked')).toBe(true);

        subscriptionRepo.unsubscribeFromChat(-1002, 0, '#CLAN1');

        // Simulate a live running ClashBot daemon holding BOTH the instance lock and an open WAL connection
        const daemonLock = acquireDatabaseInstanceLock(dbPath);
        activeLocks.push(daemonLock);

        // 1. Inspect failed notifications via CLI
        const failedStdout: string[] = [];
        const failedStderr: string[] = [];
        const failedCode = await main(
            ['outbox', 'failed', '--config', configPath, '--chat-id', '-1001'],
            {
                outboxCliOptions: {
                    stdout: (line) => failedStdout.push(line),
                    stderr: (line) => failedStderr.push(line),
                    clock,
                },
            },
        );
        expect(failedCode).toBe(EXIT_OK);
        expect(failedStderr).toEqual([]);
        const failedOutput = failedStdout.join('\n');
        expect(failedOutput).toContain('Failed-уведомления в outbox: 3');
        expect(failedOutput).toContain('доступно для requeue: 2');
        expect(failedOutput).toContain('просрочено: 1');
        expect(failedOutput).toContain(`#${String(p2Id)}`);
        expect(failedOutput).toContain(`#${String(p3Id)}`);
        expect(failedOutput).toContain('status=skip:expired');

        // 2. Dry-run requeue on all chats
        const dryStdout: string[] = [];
        const dryCode = await main(['outbox', 'requeue', '--config', configPath, '--dry-run'], {
            outboxCliOptions: {
                stdout: (line) => dryStdout.push(line),
                stderr: () => undefined,
                clock,
            },
        });
        expect(dryCode).toBe(EXIT_OK);
        const dryOutput = dryStdout.join('\n');
        expect(dryOutput).toContain('[DRY-RUN]');
        expect(dryOutput).toContain('будет возвращено в pending: 2');
        expect(dryOutput).toContain('неактивная подписка: 1');
        expect(dryOutput).toContain('просрочено: 1');
        expect(dryOutput).toContain(`Кандидаты на requeue (id): ${String(p2Id)}, ${String(p3Id)}`);

        // Nothing changed in DB after dry-run
        expect(notificationRepo.getPending(10, now)).toEqual([]);

        // 3. Real requeue targeting only part 2 (must consistently requeue both parts 2 and 3)
        const requeueStdout: string[] = [];
        const requeueStderr: string[] = [];
        const requeueCode = await main(
            ['outbox', 'requeue', '--config', configPath, '--id', String(p2Id)],
            {
                outboxCliOptions: {
                    stdout: (line) => requeueStdout.push(line),
                    stderr: (line) => requeueStderr.push(line),
                    clock,
                },
            },
        );
        expect(requeueCode).toBe(EXIT_OK);
        expect(requeueStderr).toEqual([]);
        const requeueOutput = requeueStdout.join('\n');
        expect(requeueOutput).toContain('возвращено в pending: 2');
        expect(requeueOutput).toContain('связанных failed-частей многочастных сообщений: 1');
        expect(requeueOutput).toContain(
            `Возвращены в pending (id): ${String(p2Id)}, ${String(p3Id)}`,
        );

        // 4. Attempting to requeue cancelled subscription and expired reminder safely skips them
        const skipStdout: string[] = [];
        const skipCode = await main(['outbox', 'requeue', '--config', configPath], {
            outboxCliOptions: {
                stdout: (line) => skipStdout.push(line),
                stderr: () => undefined,
                clock,
            },
        });
        expect(skipCode).toBe(EXIT_OK);
        const skipOutput = skipStdout.join('\n');
        expect(skipOutput).toContain('возвращено в pending: 0');
        expect(skipOutput).toContain(`#${String(expiredId)} (expired)`);
        expect(skipOutput).toContain(`#${String(cancelledId)} (inactive_subscription)`);

        // 5. Running daemon's NotificationWorker picks up and delivers parts 2 and 3 in order
        const delivered: string[] = [];
        const gateway: TelegramGateway = {
            sendMessage: (_chatId, text) => {
                delivered.push(text);
                return Promise.resolve();
            },
        };
        const worker = new NotificationWorker({
            notificationRepo,
            telegramGateway: gateway,
            clock,
        });
        await worker.processPending();

        expect(delivered).toEqual(['Report P2', 'Report P3']);
        expect(daemonLock.isLocked).toBe(true);
    });
});
