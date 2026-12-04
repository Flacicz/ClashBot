import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createApplication } from '../../src/app/application.js';
import { DatabaseError } from '../../src/common/errors.js';
import { type AppConfig } from '../../src/config/configSchema.js';
import {
    Database,
    EXPECTED_LATEST_MIGRATION_VERSION,
    MigratorManager,
    TransactionManager,
} from '../../src/database/index.js';
import { createLogger } from '../../src/logging/logger.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');

const EXPECTED_MIGRATION_VERSIONS = [
    '001_initial_schema.sql',
    '002_war_schema_v1_to_v2.sql',
    '003_clan_info_schema_v1_to_v2.sql',
    '004_raid_schema_v1_to_v2.sql',
    '005_notifications_schema_v1_to_v2.sql',
    '006_telegram_topics.sql',
    '007_subscription_audience.sql',
    '008_clan_tracking.sql',
    '009_notification_outbox.sql',
    '010_sync_outages.sql',
    '011_domain_events.sql',
    '012_legacy_notification_idempotency.sql',
    '013_notification_claim_status.sql',
    '014_history_completeness.sql',
    '015_notification_expiry.sql',
    '016_subscription_presets_and_categories.sql',
    '017_sqlite_integrity_constraints.sql',
];

function createTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyRealMigrationsUpTo(targetDir: string, lastVersion: number): void {
    const entries = fs.readdirSync(REAL_MIGRATIONS_PATH);
    for (const filename of entries) {
        if (!filename.endsWith('.sql')) {
            continue;
        }
        const version = Number.parseInt(filename.slice(0, 3), 10);
        if (version > lastVersion) {
            continue;
        }
        fs.copyFileSync(path.join(REAL_MIGRATIONS_PATH, filename), path.join(targetDir, filename));
    }
}

function tableExists(db: Database, tableName: string): boolean {
    const row = db.connection
        .prepare<[string], { found: number }>(
            "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?;",
        )
        .get(tableName);
    return row !== undefined;
}

function getAppliedVersions(db: Database): string[] {
    return db.connection
        .prepare<[], { version: string }>(
            'SELECT version FROM schema_migrations ORDER BY rowid ASC;',
        )
        .all()
        .map((row) => row.version);
}

function rowCount(db: Database, tableName: string): number {
    const row = db.connection
        .prepare<[], { count: number }>(`SELECT COUNT(*) AS count FROM ${tableName};`)
        .get();
    return row?.count ?? 0;
}

function foreignKeysEnabled(db: Database): boolean {
    return db.connection.pragma('foreign_keys', { simple: true }) === 1;
}

function foreignKeysValid(db: Database): boolean {
    const violations = db.connection.pragma('foreign_key_check') as unknown[];
    return violations.length === 0;
}

function hasColumn(db: Database, tableName: string, columnName: string): boolean {
    const columns = db.connection.pragma(`table_info(${tableName})`) as readonly {
        name: string;
    }[];
    return columns.some((column) => column.name === columnName);
}

describe('MigratorManager', () => {
    const tempDirs: string[] = [];
    const openDatabases: Database[] = [];

    function trackDir(prefix: string): string {
        const dir = createTempDir(prefix);
        tempDirs.push(dir);
        return dir;
    }

    function trackDb(db: Database): Database {
        openDatabases.push(db);
        return db;
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir !== undefined) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('applies all 17 migrations to a fresh :memory: database in lexicographical order', () => {
        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        migrator.migrate(REAL_MIGRATIONS_PATH);

        expect(getAppliedVersions(db)).toEqual(EXPECTED_MIGRATION_VERSIONS);
        for (const table of [
            'schema_migrations',
            'clans',
            'players',
            'clan_memberships',
            'clan_snapshots',
            'player_snapshots',
            'wars',
            'war_clans',
            'war_members',
            'attacks',
            'cwl_seasons',
            'cwl_season_members',
            'clan_raids',
            'player_raid_snapshots',
            'telegram_chats',
            'clan_subscriptions',
            'notifications',
            'sync_outages',
            'domain_events',
            'domain_event_destinations',
        ]) {
            expect(tableExists(db, table), `expected table ${table} to exist`).toBe(true);
        }
        expect(hasColumn(db, 'clans', 'tracking_enabled')).toBe(true);
        expect(hasColumn(db, 'notifications', 'claimed_at')).toBe(true);
        expect(hasColumn(db, 'notifications', 'expires_at')).toBe(true);
        expect(hasColumn(db, 'wars', 'is_complete')).toBe(true);
        expect(hasColumn(db, 'wars', 'last_observed_at')).toBe(true);
        expect(hasColumn(db, 'clan_raids', 'is_complete')).toBe(true);
        expect(hasColumn(db, 'clan_raids', 'last_observed_at')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'notify_summaries')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'notify_reminders')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'notify_roster')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'notify_discipline')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'notify_system')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'mirror_rule_enabled')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'timezone_offset_hours')).toBe(true);
        expect(hasColumn(db, 'clan_subscriptions', 'audience')).toBe(false);
        expect(hasColumn(db, 'domain_event_destinations', 'category')).toBe(true);
        expect(hasColumn(db, 'domain_event_destinations', 'audience')).toBe(false);

        // Migration 014 enforces CHECK (is_complete IN (0, 1)) on wars and clan_raids
        db.exec("INSERT INTO clans (tag, name) VALUES ('#M14', 'Migration 14 Clan');");
        db.exec(
            "INSERT INTO telegram_chats (chat_id, message_thread_id, title) VALUES (-10016, 0, 'M16');",
        );

        // Migration 016 defaults for new subscriptions: mirror_rule_enabled = 0, timezone_offset_hours = 3
        db.exec(`
            INSERT INTO clan_subscriptions (clan_tag, chat_id, message_thread_id, notify_summaries)
                VALUES ('#M14', -10016, 0, 1);
        `);
        const freshSub = db.connection
            .prepare<
                [],
                {
                    notify_summaries: number;
                    notify_reminders: number;
                    notify_roster: number;
                    notify_discipline: number;
                    notify_system: number;
                    mirror_rule_enabled: number;
                    timezone_offset_hours: number;
                }
            >(
                "SELECT notify_summaries, notify_reminders, notify_roster, notify_discipline, notify_system, mirror_rule_enabled, timezone_offset_hours FROM clan_subscriptions WHERE clan_tag = '#M14';",
            )
            .get();
        expect(freshSub).toEqual({
            notify_summaries: 1,
            notify_reminders: 0,
            notify_roster: 0,
            notify_discipline: 0,
            notify_system: 0,
            mirror_rule_enabled: 0,
            timezone_offset_hours: 3,
        });

        // Migration 016 rejects 0 enabled categories, invalid mirror flag, and out-of-range timezone
        expect(() => {
            db.exec(`
                INSERT INTO clan_subscriptions (clan_tag, chat_id, message_thread_id)
                    VALUES ('#M14', -10016, 1);
            `);
        }).toThrow();
        expect(() => {
            db.exec(`
                UPDATE clan_subscriptions SET timezone_offset_hours = -13 WHERE clan_tag = '#M14';
            `);
        }).toThrow();
        expect(() => {
            db.exec(`
                UPDATE clan_subscriptions SET timezone_offset_hours = 15 WHERE clan_tag = '#M14';
            `);
        }).toThrow();
        expect(() => {
            db.exec(`
                UPDATE clan_subscriptions SET mirror_rule_enabled = 2 WHERE clan_tag = '#M14';
            `);
        }).toThrow();
        expect(() => {
            db.exec(`
                INSERT INTO wars (war_uid, clan_tag, state, war_type, team_size, preparation_start_time, is_complete)
                    VALUES ('bad-war', '#M14', 'warEnded', 'regular', 10, 1000, 2);
            `);
        }).toThrow();
        expect(() => {
            db.exec(`
                INSERT INTO clan_raids (clan_tag, start_time, end_time, state, is_complete)
                    VALUES ('#M14', 1000, 2000, 'ended', 2);
            `);
        }).toThrow();

        const warIndexNames = db.connection
            .prepare<[], { name: string }>(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'wars';",
            )
            .all()
            .map((row) => row.name);
        expect(warIndexNames).toContain('idx_wars_cwl_season_id');
        expect(warIndexNames).toContain('idx_wars_start');
        expect(warIndexNames).toContain('idx_wars_regular_history');

        const raidIndexNames = db.connection
            .prepare<[], { name: string }>(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'clan_raids';",
            )
            .all()
            .map((row) => row.name);
        expect(raidIndexNames).toContain('idx_clan_raids_history');

        // Migration 017: UNIQUE partial index on active clan_memberships
        const membershipIndexes = db.connection.pragma('index_list(clan_memberships)') as readonly {
            name: string;
            unique: number;
        }[];
        expect(membershipIndexes).toContainEqual(
            expect.objectContaining({ name: 'idx_memberships_active', unique: 1 }),
        );
        db.exec("INSERT INTO players (tag, name, clan_tag) VALUES ('#P17', 'Alice', '#M14');");
        db.exec(`
            INSERT INTO clan_memberships (clan_tag, player_tag, joined_at, left_at)
                VALUES
                    ('#M14', '#P17', 1000, 1500),
                    ('#M14', '#P17', 1600, 1800),
                    ('#M14', '#P17', 2000, NULL);
        `);
        expect(() => {
            db.exec(`
                INSERT INTO clan_memberships (clan_tag, player_tag, joined_at, left_at)
                    VALUES ('#M14', '#P17', 2100, NULL);
            `);
        }).toThrow();

        // Migration 017: wars.clan_tag FK -> clans(tag) ON DELETE NO ACTION
        const warForeignKeys = db.connection.pragma('foreign_key_list(wars)') as readonly {
            table: string;
            from: string;
            to: string;
            on_delete: string;
        }[];
        expect(warForeignKeys).toContainEqual(
            expect.objectContaining({
                table: 'clans',
                from: 'clan_tag',
                to: 'tag',
                on_delete: 'NO ACTION',
            }),
        );
        expect(() => {
            db.exec(`
                INSERT INTO wars (war_uid, clan_tag, state, war_type, team_size, preparation_start_time)
                    VALUES ('orphan-war', '#MISSING_CLAN', 'inWar', 'regular', 10, 1000);
            `);
        }).toThrow();

        // Migration 017: player_raid_snapshots.player_tag FK -> players(tag) ON DELETE NO ACTION
        const raidSnapshotForeignKeys = db.connection.pragma(
            'foreign_key_list(player_raid_snapshots)',
        ) as readonly {
            table: string;
            from: string;
            to: string;
            on_delete: string;
        }[];
        expect(raidSnapshotForeignKeys).toContainEqual(
            expect.objectContaining({
                table: 'players',
                from: 'player_tag',
                to: 'tag',
                on_delete: 'NO ACTION',
            }),
        );
        expect(raidSnapshotForeignKeys).toContainEqual(
            expect.objectContaining({
                table: 'clan_raids',
                from: 'raid_id',
                to: 'id',
                on_delete: 'CASCADE',
            }),
        );
        const raidSnapshotIndexNames = db.connection
            .prepare<[], { name: string }>(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'player_raid_snapshots';",
            )
            .all()
            .map((row) => row.name);
        expect(raidSnapshotIndexNames).toContain('idx_player_raid_snapshots_player_tag');

        // Migration 013 allows 'sending' status and rejects unknown statuses
        db.exec(`
            INSERT INTO notifications (event_type, event_id, chat_id, message_thread_id, message_text, status, claimed_at)
                VALUES ('war_ended', 'fresh-sending', -1001, 0, 'in flight', 'sending', 1700000000);
        `);
        expect(() => {
            db.exec(`
                INSERT INTO notifications (event_type, event_id, chat_id, message_thread_id, message_text, status)
                    VALUES ('war_ended', 'fresh-invalid', -1001, 0, 'bad', 'invalid_status');
            `);
        }).toThrow();

        const indexNames = db.connection
            .prepare<[], { name: string }>(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notifications';",
            )
            .all()
            .map((row) => row.name);
        expect(indexNames).toContain('idx_notifications_pending');
        expect(indexNames).toContain('idx_notifications_domain_destination');
        expect(indexNames).toContain('idx_notifications_legacy_event_destination');
        expect(indexNames).toContain('idx_notifications_sending');
        expect(indexNames).toContain('idx_notifications_pending_expires_at');

        expect(foreignKeysEnabled(db)).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);
    });

    it('applies all 17 migrations to a file-backed WAL database and is idempotent on rerun', () => {
        const dir = trackDir('clashbot-migrate-wal-');
        const dbPath = path.join(dir, 'clashbot.sqlite');

        const db = trackDb(new Database(dbPath));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(db.connection.pragma('journal_mode', { simple: true })).toBe('wal');
        expect(getAppliedVersions(db)).toEqual(EXPECTED_MIGRATION_VERSIONS);

        // Insert a row to confirm rerun preserves data
        db.exec("INSERT INTO clans (tag, name) VALUES ('#CLAN1', 'Test Clan');");

        // Second run must be a safe no-op
        migrator.migrate(REAL_MIGRATIONS_PATH);

        expect(getAppliedVersions(db)).toEqual(EXPECTED_MIGRATION_VERSIONS);
        expect(rowCount(db, 'clans')).toBe(1);
        expect(hasColumn(db, 'clans', 'tracking_enabled')).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);
    });

    it('preserves related rows when upgrading populated v002 database through 003 legacy rebuild', () => {
        const through002 = trackDir('clashbot-mig-002-');
        const through003 = trackDir('clashbot-mig-003-');
        copyRealMigrationsUpTo(through002, 2);
        copyRealMigrationsUpTo(through003, 3);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });

        migrator.migrate(through002);
        db.exec(`
            INSERT INTO clans(tag, name, type) VALUES ('#OLD', 'Old clan', 'open');
            INSERT INTO cwl_seasons(clan_tag, season_id) VALUES ('#OLD', '2026-08');
            INSERT INTO raid_summary(clan_tag, date, state) VALUES ('#OLD', 1000, 'ended');
        `);

        migrator.migrate(through003);

        expect(rowCount(db, 'schema_migrations')).toBe(3);
        expect(rowCount(db, 'clans')).toBe(1);
        expect(rowCount(db, 'cwl_seasons')).toBe(1);
        expect(rowCount(db, 'raid_summary')).toBe(1);
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('restores foreign_keys = ON and rolls back when 003 legacy rebuild fails before commit', () => {
        const through002 = trackDir('clashbot-mig-002-fail-');
        const through003 = trackDir('clashbot-mig-003-fail-');
        copyRealMigrationsUpTo(through002, 2);
        copyRealMigrationsUpTo(through003, 3);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });

        migrator.migrate(through002);
        db.exec(`
            INSERT INTO clans(tag, name, type) VALUES ('#OLD', 'Old clan', 'open');
            INSERT INTO cwl_seasons(clan_tag, season_id) VALUES ('#OLD', '2026-08');
            CREATE TRIGGER fail_legacy_version BEFORE INSERT ON schema_migrations
            WHEN NEW.version = '003_clan_info_schema_v1_to_v2.sql'
            BEGIN
                SELECT RAISE(ABORT, 'injected failure');
            END;
        `);

        expect(() => {
            migrator.migrate(through003);
        }).toThrow(DatabaseError);

        expect(rowCount(db, 'schema_migrations')).toBe(2);
        expect(rowCount(db, 'clans')).toBe(1);
        expect(rowCount(db, 'cwl_seasons')).toBe(1);
        expect(tableExists(db, 'clans_new')).toBe(false);
        expect(foreignKeysEnabled(db)).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);
    });

    it('upgrades populated v010 database through 011 and 012 preserving legacy notifications and idempotency', () => {
        const through010 = trackDir('clashbot-mig-010-');
        const through011 = trackDir('clashbot-mig-011-');
        copyRealMigrationsUpTo(through010, 10);
        copyRealMigrationsUpTo(through011, 11);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through010);
        db.exec(`
            INSERT INTO clans (tag, name) VALUES ('#OLD', 'Pending synchronization');
            INSERT INTO telegram_chats (chat_id, message_thread_id, title) VALUES (-1001, 7, 'old topic');
            INSERT INTO clan_subscriptions (clan_tag, chat_id, message_thread_id, audience)
                VALUES ('#OLD', -1001, 7, 'players');
            INSERT INTO notifications (event_type, event_id, chat_id, message_thread_id, message_text, status, attempts)
                VALUES ('old_report', 'historic-1', -1001, 7, 'already delivered', 'sent', 1);
        `);

        stagingMigrator.migrate(through011);
        expect(rowCount(db, 'schema_migrations')).toBe(11);
        expect(tableExists(db, 'domain_events')).toBe(true);
        expect(tableExists(db, 'domain_event_destinations')).toBe(true);

        const subRow = db.connection
            .prepare<[], { subscription_id: number }>(
                "SELECT subscription_id FROM clan_subscriptions WHERE clan_tag = '#OLD';",
            )
            .get();
        expect(subRow?.subscription_id).toBeGreaterThan(0);

        const oldNotif = db.connection
            .prepare<
                [],
                {
                    status: string;
                    message_text: string;
                    domain_event_destination_id: number | null;
                }
            >(
                "SELECT status, message_text, domain_event_destination_id FROM notifications WHERE event_id = 'historic-1';",
            )
            .get();
        expect(oldNotif).toEqual({
            status: 'sent',
            message_text: 'already delivered',
            domain_event_destination_id: null,
        });

        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);

        // Migration 012 partial unique index (recreated in 013) prevents duplicate legacy notification insert
        const insertResult = db.connection
            .prepare(
                "INSERT OR IGNORE INTO notifications (event_type, event_id, chat_id, message_thread_id, message_text) VALUES ('old_report', 'historic-1', -1001, 7, 'duplicate');",
            )
            .run();
        expect(insertResult.changes).toBe(0);
        expect(hasColumn(db, 'notifications', 'claimed_at')).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('upgrades populated v012 database through 013 preserving all notifications, IDs, FKs, and indexes', () => {
        const through012 = trackDir('clashbot-mig-012-');
        copyRealMigrationsUpTo(through012, 12);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through012);
        expect(rowCount(db, 'schema_migrations')).toBe(12);
        expect(hasColumn(db, 'notifications', 'claimed_at')).toBe(false);

        // Populate v012 DB with active subscriptions, domain events, durable notifications (all v012 statuses), and legacy notification
        db.exec(`
            INSERT INTO clans (tag, name) VALUES ('#V12', 'Populated Clan');
            INSERT INTO telegram_chats (chat_id, message_thread_id, title) VALUES (-10012, 0, 'Main');
            INSERT INTO clan_subscriptions (subscription_id, clan_tag, chat_id, message_thread_id, audience)
                VALUES (42, '#V12', -10012, 0, 'players');
            INSERT INTO domain_events (id, event_type, event_id, event_payload, payload_version, clan_tag)
                VALUES (100, 'war_ended', 'w-12', '{}', 1, '#V12');
            INSERT INTO domain_event_destinations (id, domain_event_id, chat_id, message_thread_id, audience, subscription_id, status)
                VALUES (200, 100, -10012, 0, 'players', 42, 'materialized');
            INSERT INTO notifications (id, domain_event_destination_id, event_type, event_id, chat_id, message_thread_id, message_text, status, attempts, next_attempt_at, last_error, created_at, sent_at)
                VALUES
                    (10, 200, 'war_ended', 'w-12', -10012, 0, 'Pending durable', 'pending', 0, 1700000000, NULL, 1700000000, NULL),
                    (11, 200, 'war_comparison', 'w-12', -10012, 0, 'Sent durable', 'sent', 1, NULL, NULL, 1700000001, 1700000010),
                    (12, 200, 'war_violations', 'w-12', -10012, 0, 'Failed durable', 'failed', 4, NULL, 'HTTP 403', 1700000002, NULL),
                    (13, 200, 'war_roster_reliability', 'w-12', -10012, 0, 'Cancelled durable', 'cancelled', 0, NULL, 'subscription cancelled', 1700000003, NULL),
                    (25, NULL, 'legacy_evt', 'leg-1', -10012, 0, 'Legacy pending', 'pending', 0, 1700000004, NULL, 1700000004, NULL);
        `);

        // Before 013, 'sending' is rejected by CHECK constraint
        expect(() => {
            db.exec("UPDATE notifications SET status = 'sending' WHERE id = 10;");
        }).toThrow();

        // Upgrade to v013+
        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(hasColumn(db, 'notifications', 'claimed_at')).toBe(true);

        const rows = db.connection
            .prepare<
                [],
                {
                    id: number;
                    domain_event_destination_id: number | null;
                    event_type: string;
                    status: string;
                    claimed_at: number | null;
                    attempts: number;
                    last_error: string | null;
                    sent_at: number | null;
                }
            >(
                'SELECT id, domain_event_destination_id, event_type, status, claimed_at, attempts, last_error, sent_at FROM notifications ORDER BY id ASC;',
            )
            .all();

        expect(rows).toEqual([
            {
                id: 10,
                domain_event_destination_id: 200,
                event_type: 'war_ended',
                status: 'pending',
                claimed_at: null,
                attempts: 0,
                last_error: null,
                sent_at: null,
            },
            {
                id: 11,
                domain_event_destination_id: 200,
                event_type: 'war_comparison',
                status: 'sent',
                claimed_at: null,
                attempts: 1,
                last_error: null,
                sent_at: 1700000010,
            },
            {
                id: 12,
                domain_event_destination_id: 200,
                event_type: 'war_violations',
                status: 'failed',
                claimed_at: null,
                attempts: 4,
                last_error: 'HTTP 403',
                sent_at: null,
            },
            {
                id: 13,
                domain_event_destination_id: 200,
                event_type: 'war_roster_reliability',
                status: 'cancelled',
                claimed_at: null,
                attempts: 0,
                last_error: 'subscription cancelled',
                sent_at: null,
            },
            {
                id: 25,
                domain_event_destination_id: null,
                event_type: 'legacy_evt',
                status: 'pending',
                claimed_at: null,
                attempts: 0,
                last_error: null,
                sent_at: null,
            },
        ]);

        // After 013, 'sending' with claimed_at is allowed
        db.exec(
            "UPDATE notifications SET status = 'sending', claimed_at = 1700000100 WHERE id = 10;",
        );
        const claimed = db.connection
            .prepare<[], { status: string; claimed_at: number | null }>(
                'SELECT status, claimed_at FROM notifications WHERE id = 10;',
            )
            .get();
        expect(claimed).toEqual({ status: 'sending', claimed_at: 1700000100 });

        // Both durable UNIQUE constraint and legacy partial unique index remain enforced
        const dupDurable = db.connection
            .prepare(
                "INSERT OR IGNORE INTO notifications (domain_event_destination_id, event_type, event_id, chat_id, message_thread_id, message_text) VALUES (200, 'war_ended', 'w-12', -10012, 0, 'dup');",
            )
            .run();
        expect(dupDurable.changes).toBe(0);

        const dupLegacy = db.connection
            .prepare(
                "INSERT OR IGNORE INTO notifications (event_type, event_id, chat_id, message_thread_id, message_text) VALUES ('legacy_evt', 'leg-1', -10012, 0, 'dup');",
            )
            .run();
        expect(dupLegacy.changes).toBe(0);

        // Idempotent rerun after upgrade
        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('upgrades populated v013 database through 014 backfilling is_complete and last_observed_at for wars and clan_raids', () => {
        const through013 = trackDir('clashbot-mig-013-');
        copyRealMigrationsUpTo(through013, 13);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through013);
        expect(rowCount(db, 'schema_migrations')).toBe(13);
        expect(hasColumn(db, 'wars', 'is_complete')).toBe(false);
        expect(hasColumn(db, 'wars', 'last_observed_at')).toBe(false);
        expect(hasColumn(db, 'clan_raids', 'is_complete')).toBe(false);
        expect(hasColumn(db, 'clan_raids', 'last_observed_at')).toBe(false);

        db.exec(`
            INSERT INTO clans (tag, name) VALUES ('#V13', 'Populated v013 Clan');
            INSERT INTO wars (war_uid, clan_tag, state, war_type, team_size, preparation_start_time, start_time, end_time, created_at)
                VALUES
                    ('w-ended', '#V13', 'warEnded', 'regular', 10, 1000, 1100, 1200, 1700001000),
                    ('w-inwar', '#V13', 'inWar', 'regular', 10, 2000, 2100, 2200, 1700002000),
                    ('w-prep', '#V13', 'preparation', 'regular', 10, 3000, 3100, 3200, 1700003000);
            INSERT INTO clan_raids (clan_tag, start_time, end_time, state, created_at)
                VALUES
                    ('#V13', 1000, 1500, 'ended', 1700011000),
                    ('#V13', 2000, 2500, 'ongoing', 1700012000),
                    ('#V13', 3000, 3500, 'scheduled', 1700013000);
        `);

        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(hasColumn(db, 'wars', 'is_complete')).toBe(true);
        expect(hasColumn(db, 'wars', 'last_observed_at')).toBe(true);
        expect(hasColumn(db, 'clan_raids', 'is_complete')).toBe(true);
        expect(hasColumn(db, 'clan_raids', 'last_observed_at')).toBe(true);

        const warRows = db.connection
            .prepare<
                [],
                { war_uid: string; state: string; is_complete: number; last_observed_at: number }
            >(
                'SELECT war_uid, state, is_complete, last_observed_at FROM wars ORDER BY preparation_start_time ASC;',
            )
            .all();
        expect(warRows).toEqual([
            {
                war_uid: 'w-ended',
                state: 'warEnded',
                is_complete: 1,
                last_observed_at: 1700001000,
            },
            {
                war_uid: 'w-inwar',
                state: 'inWar',
                is_complete: 0,
                last_observed_at: 1700002000,
            },
            {
                war_uid: 'w-prep',
                state: 'preparation',
                is_complete: 0,
                last_observed_at: 1700003000,
            },
        ]);

        const raidRows = db.connection
            .prepare<
                [],
                {
                    start_time: number;
                    state: string;
                    is_complete: number;
                    last_observed_at: number;
                }
            >(
                'SELECT start_time, state, is_complete, last_observed_at FROM clan_raids ORDER BY start_time ASC;',
            )
            .all();
        expect(raidRows).toEqual([
            {
                start_time: 1000,
                state: 'ended',
                is_complete: 1,
                last_observed_at: 1700011000,
            },
            {
                start_time: 2000,
                state: 'ongoing',
                is_complete: 0,
                last_observed_at: 1700012000,
            },
            {
                start_time: 3000,
                state: 'scheduled',
                is_complete: 0,
                last_observed_at: 1700013000,
            },
        ]);

        // Idempotent rerun after upgrade
        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('upgrades populated v014 database through 015 backfilling expires_at for active war and raid reminders only', () => {
        const through014 = trackDir('clashbot-mig-014-');
        copyRealMigrationsUpTo(through014, 14);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through014);
        expect(rowCount(db, 'schema_migrations')).toBe(14);
        expect(hasColumn(db, 'notifications', 'expires_at')).toBe(false);

        const endTime = 1_700_500_000;
        db.exec(`
            INSERT INTO clans (tag, name) VALUES ('#V14', 'Populated v014 Clan');
            INSERT INTO telegram_chats (chat_id, message_thread_id, title) VALUES (-10014, 0, 'Players');
            INSERT INTO clan_subscriptions (subscription_id, clan_tag, chat_id, message_thread_id, audience)
                VALUES (14, '#V14', -10014, 0, 'players');

            INSERT INTO domain_events (id, event_type, event_id, event_payload, payload_version, clan_tag)
                VALUES
                    (1, 'war_reminder', '10:started', '{"war_id":10,"end_time":${String(endTime)},"war_kind":"regular","reminder_kind":"started"}', 1, '#V14'),
                    (2, 'war_reminder', '10:six_hours_left', '{"war_id":10,"end_time":${String(endTime)},"war_kind":"regular","reminder_kind":"six_hours_left"}', 1, '#V14'),
                    (3, 'war_reminder', '10:one_hour_left', '{"war_id":10,"end_time":${String(endTime)},"war_kind":"cwl","reminder_kind":"one_hour_left"}', 1, '#V14'),
                    (4, 'raid_reminder', '20:started', '{"raid_reference":{"raid_id":20},"end_time":${String(endTime)},"reminder_kind":"started"}', 1, '#V14'),
                    (5, 'raid_reminder', '20:forty_eight_hours_left', '{"raid_reference":{"raid_id":20},"end_time":${String(endTime)},"reminder_kind":"forty_eight_hours_left"}', 1, '#V14'),
                    (6, 'raid_reminder', '20:twenty_four_hours_left', '{"raid_reference":{"raid_id":20},"end_time":${String(endTime)},"reminder_kind":"twenty_four_hours_left"}', 1, '#V14'),
                    (7, 'raid_reminder', '20:six_hours_left', '{"raid_reference":{"raid_id":20},"end_time":${String(endTime)},"reminder_kind":"six_hours_left"}', 1, '#V14'),
                    (8, 'raid_reminder', '20:one_hour_left', '{"raid_reference":{"raid_id":20},"end_time":${String(endTime)},"reminder_kind":"one_hour_left"}', 1, '#V14'),
                    (9, 'war_ended', '10', '{"war_reference":{"clan_tag":"#V14","war_id":10,"home_clan_id":1,"opponent_clan_id":2}}', 1, '#V14'),
                    (10, 'war_reminder', '11:one_hour_left', '{"war_id":11,"end_time":${String(endTime)},"war_kind":"regular","reminder_kind":"one_hour_left"}', 1, '#V14');

            INSERT INTO domain_event_destinations (id, domain_event_id, chat_id, message_thread_id, audience, subscription_id, status)
                VALUES
                    (101, 1, -10014, 0, 'players', 14, 'materialized'),
                    (102, 2, -10014, 0, 'players', 14, 'materialized'),
                    (103, 3, -10014, 0, 'players', 14, 'materialized'),
                    (104, 4, -10014, 0, 'players', 14, 'materialized'),
                    (105, 5, -10014, 0, 'players', 14, 'materialized'),
                    (106, 6, -10014, 0, 'players', 14, 'materialized'),
                    (107, 7, -10014, 0, 'players', 14, 'materialized'),
                    (108, 8, -10014, 0, 'players', 14, 'materialized'),
                    (109, 9, -10014, 0, 'players', 14, 'materialized'),
                    (110, 10, -10014, 0, 'players', 14, 'materialized');

            INSERT INTO notifications (id, domain_event_destination_id, event_type, event_id, chat_id, message_thread_id, message_text, status, claimed_at)
                VALUES
                    (1, 101, 'war_reminder', '10:started', -10014, 0, 'war started', 'pending', NULL),
                    (2, 102, 'war_reminder', '10:six_hours_left', -10014, 0, 'war 6h', 'pending', NULL),
                    (3, 103, 'war_reminder', '10:one_hour_left', -10014, 0, 'war 1h', 'sending', 1700499000),
                    (4, 104, 'raid_reminder', '20:started', -10014, 0, 'raid started', 'pending', NULL),
                    (5, 105, 'raid_reminder', '20:forty_eight_hours_left', -10014, 0, 'raid 48h', 'pending', NULL),
                    (6, 106, 'raid_reminder', '20:twenty_four_hours_left', -10014, 0, 'raid 24h', 'pending', NULL),
                    (7, 107, 'raid_reminder', '20:six_hours_left', -10014, 0, 'raid 6h', 'pending', NULL),
                    (8, 108, 'raid_reminder', '20:one_hour_left', -10014, 0, 'raid 1h', 'pending', NULL),
                    (9, 109, 'war_ended', '10', -10014, 0, 'war ended', 'pending', NULL),
                    (10, 110, 'war_reminder', '11:one_hour_left', -10014, 0, 'already sent reminder', 'sent', NULL),
                    (11, NULL, 'war_reminder', 'legacy:one_hour_left', -10014, 0, 'legacy reminder', 'pending', NULL);
        `);

        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(hasColumn(db, 'notifications', 'expires_at')).toBe(true);

        const rows = db.connection
            .prepare<[], { id: number; expires_at: number | null }>(
                'SELECT id, expires_at FROM notifications ORDER BY id ASC;',
            )
            .all();

        expect(rows).toEqual([
            { id: 1, expires_at: endTime - 6 * 3600 },
            { id: 2, expires_at: endTime - 1 * 3600 },
            { id: 3, expires_at: endTime },
            { id: 4, expires_at: endTime - 48 * 3600 },
            { id: 5, expires_at: endTime - 24 * 3600 },
            { id: 6, expires_at: endTime - 6 * 3600 },
            { id: 7, expires_at: endTime - 1 * 3600 },
            { id: 8, expires_at: endTime },
            { id: 9, expires_at: null },
            { id: 10, expires_at: null },
            { id: 11, expires_at: null },
        ]);

        // Idempotent rerun after upgrade
        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('upgrades populated v015 database through 016 backfilling presets, merging dual-audience pairs, remapping destinations, preserving outbox FKs and monotonic subscription_id', () => {
        const through015 = trackDir('clashbot-mig-015-');
        copyRealMigrationsUpTo(through015, 15);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through015);
        expect(rowCount(db, 'schema_migrations')).toBe(15);
        expect(hasColumn(db, 'clan_subscriptions', 'audience')).toBe(true);
        expect(hasColumn(db, 'domain_event_destinations', 'audience')).toBe(true);

        db.exec(`
            INSERT INTO clans (tag, name) VALUES ('#V15', 'Populated v015 Clan');
            INSERT INTO telegram_chats (chat_id, message_thread_id, title)
                VALUES
                    (-1001, 0, 'Players Group'),
                    (5001, 0, 'Management PM'),
                    (-2002, 7, 'Dual-Audience Topic'),
                    (-3003, 0, 'New Chat Post-Migration');

            INSERT INTO clan_subscriptions (subscription_id, clan_tag, chat_id, message_thread_id, audience, created_at)
                VALUES
                    (10, '#V15', -1001, 0, 'players', 1700000100),
                    (20, '#V15', 5001, 0, 'management', 1700000200),
                    (30, '#V15', -2002, 7, 'players', 1700000300),
                    (35, '#V15', -2002, 7, 'management', 1700000350);

            INSERT INTO domain_events (id, event_type, event_id, event_payload, payload_version, clan_tag)
                VALUES
                    (1, 'war_ended', '100', '{"war_reference":{"clan_tag":"#V15","war_id":100,"home_clan_id":1,"opponent_clan_id":2}}', 1, '#V15'),
                    (2, 'PlayerJoinedClanEvent', '200', '{"player_tag":"#P1","player_name":"Alice","membership_id":200}', 1, '#V15'),
                    (3, 'war_reminder', '100:one_hour_left', '{"war_id":100,"end_time":1700500000,"war_kind":"regular","reminder_kind":"one_hour_left"}', 1, '#V15'),
                    (4, 'SyncFailureEvent', '300', '{"service_name":"ClanInfoService","error_message":"err","attempts":1,"outage_id":300}', 1, '#V15');

            INSERT INTO domain_event_destinations (id, domain_event_id, chat_id, message_thread_id, audience, subscription_id, status)
                VALUES
                    (101, 1, -1001, 0, 'players', 10, 'materialized'),
                    (102, 1, 5001, 0, 'management', 20, 'pending'),
                    (103, 1, -2002, 7, 'players', 30, 'materialized'),
                    (104, 1, -2002, 7, 'management', 35, 'pending'),
                    (105, 2, -1001, 0, 'players', 10, 'pending'),
                    (106, 3, -1001, 0, 'players', 10, 'pending'),
                    (107, 4, 5001, 0, 'management', 20, 'pending'),
                    (108, 4, -2002, 7, 'management', 35, 'materialized'),
                    (109, 2, -9999, 0, 'players', 99, 'cancelled');

            INSERT INTO notifications (id, domain_event_destination_id, event_type, event_id, chat_id, message_thread_id, message_text, status, claimed_at)
                VALUES
                    (1, 101, 'war_ended', '100', -1001, 0, 'War summary', 'sent', NULL),
                    (2, 103, 'war_ended', '100', -2002, 7, 'Dual war summary', 'pending', NULL),
                    (3, 108, 'SyncFailureEvent', '300', -2002, 7, 'Dual sync alert', 'sending', 1700499000);
        `);

        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(hasColumn(db, 'clan_subscriptions', 'audience')).toBe(false);
        expect(hasColumn(db, 'domain_event_destinations', 'category')).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);

        const subs = db.connection
            .prepare<
                [],
                {
                    subscription_id: number;
                    clan_tag: string;
                    chat_id: number;
                    message_thread_id: number;
                    notify_summaries: number;
                    notify_reminders: number;
                    notify_roster: number;
                    notify_discipline: number;
                    notify_system: number;
                    mirror_rule_enabled: number;
                    timezone_offset_hours: number;
                    created_at: number;
                }
            >(
                `SELECT subscription_id, clan_tag, chat_id, message_thread_id,
                        notify_summaries, notify_reminders, notify_roster, notify_discipline, notify_system,
                        mirror_rule_enabled, timezone_offset_hours, created_at
                 FROM clan_subscriptions
                 ORDER BY subscription_id ASC;`,
            )
            .all();

        expect(subs).toEqual([
            {
                subscription_id: 10,
                clan_tag: '#V15',
                chat_id: -1001,
                message_thread_id: 0,
                notify_summaries: 1,
                notify_reminders: 1,
                notify_roster: 1,
                notify_discipline: 0,
                notify_system: 0,
                mirror_rule_enabled: 1,
                timezone_offset_hours: 3,
                created_at: 1700000100,
            },
            {
                subscription_id: 20,
                clan_tag: '#V15',
                chat_id: 5001,
                message_thread_id: 0,
                notify_summaries: 0,
                notify_reminders: 0,
                notify_roster: 0,
                notify_discipline: 1,
                notify_system: 1,
                mirror_rule_enabled: 1,
                timezone_offset_hours: 3,
                created_at: 1700000200,
            },
            {
                subscription_id: 30,
                clan_tag: '#V15',
                chat_id: -2002,
                message_thread_id: 7,
                notify_summaries: 1,
                notify_reminders: 1,
                notify_roster: 1,
                notify_discipline: 1,
                notify_system: 1,
                mirror_rule_enabled: 1,
                timezone_offset_hours: 3,
                created_at: 1700000300,
            },
        ]);

        const dests = db.connection
            .prepare<
                [],
                {
                    id: number;
                    category: string;
                    subscription_id: number;
                    status: string;
                }
            >(
                'SELECT id, category, subscription_id, status FROM domain_event_destinations ORDER BY id ASC;',
            )
            .all();

        expect(dests).toEqual([
            { id: 101, category: 'summaries', subscription_id: 10, status: 'materialized' },
            { id: 102, category: 'discipline', subscription_id: 20, status: 'pending' },
            { id: 103, category: 'summaries', subscription_id: 30, status: 'materialized' },
            { id: 104, category: 'discipline', subscription_id: 30, status: 'pending' },
            { id: 105, category: 'roster', subscription_id: 10, status: 'pending' },
            { id: 106, category: 'reminders', subscription_id: 10, status: 'pending' },
            { id: 107, category: 'system', subscription_id: 20, status: 'pending' },
            { id: 108, category: 'system', subscription_id: 30, status: 'materialized' },
            { id: 109, category: 'roster', subscription_id: 99, status: 'cancelled' },
        ]);

        // Notifications keep exact domain_event_destination_id references and statuses
        const notifs = db.connection
            .prepare<[], { id: number; domain_event_destination_id: number; status: string }>(
                'SELECT id, domain_event_destination_id, status FROM notifications ORDER BY id ASC;',
            )
            .all();
        expect(notifs).toEqual([
            { id: 1, domain_event_destination_id: 101, status: 'sent' },
            { id: 2, domain_event_destination_id: 103, status: 'pending' },
            { id: 3, domain_event_destination_id: 108, status: 'sending' },
        ]);

        // New subscription inserted after migration gets subscription_id > 99, mirror_rule_enabled = 0, timezone_offset_hours = 3
        db.exec(`
            INSERT INTO clan_subscriptions (clan_tag, chat_id, message_thread_id, notify_summaries, notify_reminders, notify_roster)
                VALUES ('#V15', -3003, 0, 1, 1, 1);
        `);
        const newSub = db.connection
            .prepare<
                [],
                {
                    subscription_id: number;
                    mirror_rule_enabled: number;
                    timezone_offset_hours: number;
                }
            >(
                'SELECT subscription_id, mirror_rule_enabled, timezone_offset_hours FROM clan_subscriptions WHERE chat_id = -3003;',
            )
            .get();
        expect(newSub?.subscription_id).toBeGreaterThan(99);
        expect(newSub?.mirror_rule_enabled).toBe(0);
        expect(newSub?.timezone_offset_hours).toBe(3);

        // Idempotent rerun after upgrade
        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('upgrades populated v016 database through 017 deduplicating active memberships, backfilling orphaned wars, and enforcing FK policies', () => {
        const through016 = trackDir('clashbot-mig-016-');
        copyRealMigrationsUpTo(through016, 16);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through016);
        expect(rowCount(db, 'schema_migrations')).toBe(16);

        db.exec(`
            INSERT INTO clans (tag, name, tracking_enabled) VALUES ('#V16', 'Populated v016 Clan', 1);
            INSERT INTO players (tag, name, clan_tag) VALUES
                ('#P1', 'Alice', '#V16'),
                ('#P2', 'Bob', '#V16'),
                ('#P3', 'Carol', '#V16'),
                ('#P4', 'Dave', '#V16');

            -- Duplicate active memberships:
            -- #P1: 1 historical closed row + 3 active rows (1000, 1500, 2000) -> keep id=4 (joined_at=2000)
            -- #P2: 2 active rows with identical joined_at=3000 -> keep higher id=6
            -- #P3: 2 active rows where lower id=7 has newer joined_at=4000 than id=8 (3500) -> keep id=7
            -- #P4: 1 active row -> untouched
            INSERT INTO clan_memberships (id, clan_tag, player_tag, joined_at, left_at) VALUES
                (1, '#V16', '#P1', 500, 800),
                (2, '#V16', '#P1', 1000, NULL),
                (3, '#V16', '#P1', 1500, NULL),
                (4, '#V16', '#P1', 2000, NULL),
                (5, '#V16', '#P2', 3000, NULL),
                (6, '#V16', '#P2', 3000, NULL),
                (7, '#V16', '#P3', 4000, NULL),
                (8, '#V16', '#P3', 3500, NULL),
                (9, '#V16', '#P4', 5000, NULL);

            INSERT INTO cwl_seasons (cwl_season_id, clan_tag, season_id) VALUES (1, '#V16', '2026-11');

            -- Valid war + orphaned wars (one with war_clans name, one without)
            INSERT INTO wars (
                war_id, war_uid, clan_tag, state, war_type, team_size, attacks_per_member,
                preparation_start_time, start_time, end_time, season_id, round_number,
                created_at, is_complete, last_observed_at
            ) VALUES
                (10, '#V16_cwl_1', '#V16', 'warEnded', 'cwl', 15, 1, 1000, 1100, 1200, 1, 1, 1250, 1, 1260),
                (20, '#ORPHAN_NAMED_w1', '#ORPHAN_NAMED', 'warEnded', 'regular', 10, 2, 2000, 2100, 2200, NULL, NULL, 2250, 1, 2260),
                (30, '#ORPHAN_BARE_w1', '#ORPHAN_BARE', 'inWar', 'regular', 10, 2, 3000, 3100, 3200, NULL, NULL, 3250, 0, 3260);

            INSERT INTO war_clans (war_clan_id, war_id, side, clan_tag, clan_name, clan_level, attacks_count, stars, destruction_percentage) VALUES
                (100, 10, 'home', '#V16', 'Populated v016 Clan', 15, 15, 42, 95.5),
                (101, 10, 'opponent', '#OPP1', 'Opp 1', 14, 14, 38, 88.0),
                (200, 20, 'home', '#ORPHAN_NAMED', 'Legacy Orphan Clan', 12, 18, 28, 91.0);

            INSERT INTO war_members (war_member_id, war_id, war_clan_id, player_tag, player_name, townhall_level, map_position) VALUES
                (1000, 10, 100, '#P1', 'Alice', 16, 1);

            INSERT INTO attacks (
                attack_id, war_id, attacker_war_clan_id, defender_war_clan_id,
                attacker_tag, defender_tag, attacker_position, defender_position,
                stars, destruction_percentage, order_num, duration
            ) VALUES
                (2000, 10, 100, 101, '#P1', '#E1', 1, 1, 3, 100, 1, 90);

            INSERT INTO clan_raids (id, clan_tag, start_time, end_time, state, total_loot, is_complete, last_observed_at)
                VALUES (50, '#V16', 10000, 20000, 'ended', 500000, 1, 20100);

            INSERT INTO player_raid_snapshots (id, raid_id, player_tag, attacks_count, bonus_attacks, total_loot, created_at)
                VALUES (500, 50, '#P1', 6, 1, 25000, 20050);
        `);

        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(foreignKeysEnabled(db)).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);

        // Verify clan_memberships deduplication kept newest (joined_at DESC, id DESC) and closed older duplicates
        const memberships = db.connection
            .prepare<
                [],
                { id: number; player_tag: string; joined_at: number; left_at: number | null }
            >('SELECT id, player_tag, joined_at, left_at FROM clan_memberships ORDER BY id ASC;')
            .all();
        expect(memberships).toEqual([
            { id: 1, player_tag: '#P1', joined_at: 500, left_at: 800 },
            { id: 2, player_tag: '#P1', joined_at: 1000, left_at: 2000 },
            { id: 3, player_tag: '#P1', joined_at: 1500, left_at: 2000 },
            { id: 4, player_tag: '#P1', joined_at: 2000, left_at: null },
            { id: 5, player_tag: '#P2', joined_at: 3000, left_at: 3000 },
            { id: 6, player_tag: '#P2', joined_at: 3000, left_at: null },
            { id: 7, player_tag: '#P3', joined_at: 4000, left_at: null },
            { id: 8, player_tag: '#P3', joined_at: 3500, left_at: 4000 },
            { id: 9, player_tag: '#P4', joined_at: 5000, left_at: null },
        ]);

        // Verify orphaned war clans were backfilled with tracking_enabled = 0
        const clans = db.connection
            .prepare<[], { tag: string; name: string; tracking_enabled: number }>(
                'SELECT tag, name, tracking_enabled FROM clans ORDER BY tag ASC;',
            )
            .all();
        expect(clans).toEqual([
            { tag: '#ORPHAN_BARE', name: 'Pending synchronization', tracking_enabled: 0 },
            { tag: '#ORPHAN_NAMED', name: 'Legacy Orphan Clan', tracking_enabled: 0 },
            { tag: '#V16', name: 'Populated v016 Clan', tracking_enabled: 1 },
        ]);

        // Verify wars and child tables kept exact IDs and columns (including is_complete & last_observed_at)
        const wars = db.connection
            .prepare<
                [],
                {
                    war_id: number;
                    clan_tag: string;
                    season_id: number | null;
                    is_complete: number;
                    last_observed_at: number | null;
                }
            >(
                'SELECT war_id, clan_tag, season_id, is_complete, last_observed_at FROM wars ORDER BY war_id ASC;',
            )
            .all();
        expect(wars).toEqual([
            { war_id: 10, clan_tag: '#V16', season_id: 1, is_complete: 1, last_observed_at: 1260 },
            {
                war_id: 20,
                clan_tag: '#ORPHAN_NAMED',
                season_id: null,
                is_complete: 1,
                last_observed_at: 2260,
            },
            {
                war_id: 30,
                clan_tag: '#ORPHAN_BARE',
                season_id: null,
                is_complete: 0,
                last_observed_at: 3260,
            },
        ]);
        expect(rowCount(db, 'war_clans')).toBe(3);
        expect(rowCount(db, 'war_members')).toBe(1);
        expect(rowCount(db, 'attacks')).toBe(1);

        // Verify player_raid_snapshots preserved data and switched player_tag FK to ON DELETE NO ACTION
        const raidSnap = db.connection
            .prepare<
                [],
                {
                    id: number;
                    raid_id: number;
                    player_tag: string;
                    attacks_count: number;
                    bonus_attacks: number;
                    total_loot: number;
                    created_at: number;
                }
            >(
                'SELECT id, raid_id, player_tag, attacks_count, bonus_attacks, total_loot, created_at FROM player_raid_snapshots;',
            )
            .get();
        expect(raidSnap).toEqual({
            id: 500,
            raid_id: 50,
            player_tag: '#P1',
            attacks_count: 6,
            bonus_attacks: 1,
            total_loot: 25000,
            created_at: 20050,
        });

        // Runtime enforcement of all three new constraints
        expect(() => {
            db.exec(
                "INSERT INTO clan_memberships (clan_tag, player_tag, joined_at) VALUES ('#V16', '#P1', 9000);",
            );
        }).toThrow();
        expect(() => {
            db.exec("DELETE FROM clans WHERE tag = '#ORPHAN_BARE';");
        }).toThrow();
        expect(() => {
            db.exec("DELETE FROM players WHERE tag = '#P1';");
        }).toThrow();
        // Deleting clan_raids still cascades to player_raid_snapshots
        db.exec('DELETE FROM clan_raids WHERE id = 50;');
        expect(rowCount(db, 'player_raid_snapshots')).toBe(0);

        // Idempotent rerun after upgrade
        migrator.migrate(REAL_MIGRATIONS_PATH);
        expect(rowCount(db, 'schema_migrations')).toBe(17);
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('restores foreign_keys = ON and rolls back cleanly when 017 migration fails before commit', () => {
        const through016 = trackDir('clashbot-mig-016-fail-');
        copyRealMigrationsUpTo(through016, 16);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through016);
        db.exec(`
            INSERT INTO clans (tag, name) VALUES ('#F17', 'Fail 17 Clan');
            INSERT INTO players (tag, name, clan_tag) VALUES ('#PF17', 'Alice', '#F17');
            INSERT INTO clan_memberships (clan_tag, player_tag, joined_at) VALUES
                ('#F17', '#PF17', 1000),
                ('#F17', '#PF17', 2000);
            INSERT INTO wars (war_uid, clan_tag, state, war_type, team_size, preparation_start_time)
                VALUES ('f17-w1', '#F17', 'inWar', 'regular', 10, 1000);
            CREATE TRIGGER fail_017_version BEFORE INSERT ON schema_migrations
            WHEN NEW.version = '017_sqlite_integrity_constraints.sql'
            BEGIN
                SELECT RAISE(ABORT, 'injected 017 failure');
            END;
        `);

        expect(() => {
            migrator.migrate(REAL_MIGRATIONS_PATH);
        }).toThrow(DatabaseError);

        expect(rowCount(db, 'schema_migrations')).toBe(16);
        expect(tableExists(db, 'wars_new')).toBe(false);
        expect(tableExists(db, 'player_raid_snapshots_new')).toBe(false);
        const activeMemberships = db.connection
            .prepare<[], { count: number }>(
                "SELECT COUNT(*) AS count FROM clan_memberships WHERE left_at IS NULL AND player_tag = '#PF17';",
            )
            .get();
        expect(activeMemberships?.count).toBe(2);
        expect(foreignKeysEnabled(db)).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);
    });

    it('restores foreign_keys = ON and rolls back cleanly when 016 migration fails before commit', () => {
        const through015 = trackDir('clashbot-mig-015-fail-');
        copyRealMigrationsUpTo(through015, 15);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const stagingMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        const migrator = new MigratorManager(db, transactions);

        stagingMigrator.migrate(through015);
        db.exec(`
            INSERT INTO clans (tag, name) VALUES ('#F16', 'Fail 16 Clan');
            INSERT INTO telegram_chats (chat_id, message_thread_id, title) VALUES (-10016, 0, 'Fail 16');
            INSERT INTO clan_subscriptions (subscription_id, clan_tag, chat_id, message_thread_id, audience)
                VALUES (16, '#F16', -10016, 0, 'players');
            CREATE TRIGGER fail_016_version BEFORE INSERT ON schema_migrations
            WHEN NEW.version = '016_subscription_presets_and_categories.sql'
            BEGIN
                SELECT RAISE(ABORT, 'injected 016 failure');
            END;
        `);

        expect(() => {
            migrator.migrate(REAL_MIGRATIONS_PATH);
        }).toThrow(DatabaseError);

        expect(rowCount(db, 'schema_migrations')).toBe(15);
        expect(hasColumn(db, 'clan_subscriptions', 'audience')).toBe(true);
        expect(tableExists(db, 'clan_subscriptions_new')).toBe(false);
        expect(tableExists(db, 'domain_event_destinations_new')).toBe(false);
        expect(foreignKeysEnabled(db)).toBe(true);
        expect(foreignKeysValid(db)).toBe(true);
    });

    it('rejects non-SQL files in migrations directory without applying any migrations', () => {
        const dir = trackDir('clashbot-mig-nonsql-');
        fs.writeFileSync(path.join(dir, '001_valid.sql'), 'CREATE TABLE ok_table (id INTEGER);');
        fs.writeFileSync(path.join(dir, 'README.md'), 'not a migration');

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        expect(() => {
            migrator.migrate(dir);
        }).toThrow(DatabaseError);

        expect(tableExists(db, 'ok_table')).toBe(false);
        expect(rowCount(db, 'schema_migrations')).toBe(0);
    });

    it('rejects subdirectories in migrations directory even if named .sql', () => {
        const dir = trackDir('clashbot-mig-subdir-');
        fs.mkdirSync(path.join(dir, '001_folder.sql'));

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        expect(() => {
            migrator.migrate(dir);
        }).toThrow(DatabaseError);
    });

    it('enforces ON DELETE CASCADE during ordinary migrations', () => {
        const dir = trackDir('clashbot-mig-cascade-');
        fs.writeFileSync(
            path.join(dir, '001_parent_and_child.sql'),
            `
            CREATE TABLE parent(id INTEGER PRIMARY KEY);
            CREATE TABLE child(
                id INTEGER PRIMARY KEY,
                parent_id INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE
            );
            INSERT INTO parent(id) VALUES (1);
            INSERT INTO child(id, parent_id) VALUES (1, 1);
            `,
        );
        fs.writeFileSync(
            path.join(dir, '002_delete_parent.sql'),
            'DELETE FROM parent WHERE id = 1;',
        );

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });

        migrator.migrate(dir);

        expect(rowCount(db, 'schema_migrations')).toBe(2);
        expect(rowCount(db, 'parent')).toBe(0);
        expect(rowCount(db, 'child')).toBe(0);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('rejects ordinary migration when PRAGMA foreign_keys is OFF', () => {
        const dir = trackDir('clashbot-mig-fkoff-');
        fs.writeFileSync(path.join(dir, '001_simple.sql'), 'CREATE TABLE t(id INTEGER);');

        const db = trackDb(new Database(':memory:'));
        db.exec('PRAGMA foreign_keys = OFF;');
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });

        expect(() => {
            migrator.migrate(dir);
        }).toThrow(DatabaseError);

        expect(tableExists(db, 't')).toBe(false);
        expect(rowCount(db, 'schema_migrations')).toBe(0);
    });

    it('rejects foreign key violations and rolls back migration without recording version', () => {
        const dir = trackDir('clashbot-mig-fkcheck-');
        fs.writeFileSync(
            path.join(dir, '001_marker.sql'),
            'CREATE TABLE migration_marker(id INTEGER);',
        );

        const db = trackDb(new Database(':memory:'));
        db.exec(`
            CREATE TABLE parent(id INTEGER PRIMARY KEY);
            CREATE TABLE child(parent_id INTEGER REFERENCES parent(id));
            PRAGMA foreign_keys = OFF;
            INSERT INTO child(parent_id) VALUES (123);
            PRAGMA foreign_keys = ON;
        `);
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });

        expect(() => {
            migrator.migrate(dir);
        }).toThrow(DatabaseError);

        expect(tableExists(db, 'migration_marker')).toBe(false);
        expect(rowCount(db, 'schema_migrations')).toBe(0);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('rolls back partial migration when failure occurs mid-script and recovers after fix', () => {
        const dir = trackDir('clashbot-mig-midfail-');
        const filePath = path.join(dir, '001_failure_mid_script.sql');
        fs.writeFileSync(
            filePath,
            `
            CREATE TABLE migration_test_mid_script (id INTEGER PRIMARY KEY);
            INSERT INTO missing_migration_test_table (id) VALUES (1);
            `,
        );

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });

        expect(() => {
            migrator.migrate(dir);
        }).toThrow(DatabaseError);

        expect(tableExists(db, 'migration_test_mid_script')).toBe(false);
        expect(rowCount(db, 'schema_migrations')).toBe(0);

        fs.writeFileSync(
            filePath,
            'CREATE TABLE migration_test_mid_script (id INTEGER PRIMARY KEY);',
        );

        migrator.migrate(dir);
        expect(tableExists(db, 'migration_test_mid_script')).toBe(true);
        expect(rowCount(db, 'schema_migrations')).toBe(1);
    });

    it('rejects TransactionManager belonging to a different SQLite connection', () => {
        const first = trackDb(new Database(':memory:'));
        const second = trackDb(new Database(':memory:'));
        const otherTransactions = new TransactionManager(second);

        expect(() => new MigratorManager(first, otherTransactions)).toThrow(DatabaseError);
    });

    it('throws DatabaseError when migrations directory does not exist', () => {
        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);
        const missingDir = path.join(os.tmpdir(), 'clashbot-missing-migrations-99999');

        expect(() => {
            migrator.migrate(missingDir);
        }).toThrow(DatabaseError);
    });

    it('preserves related rows when upgrading populated v005 through 006 and 007', () => {
        const through005 = trackDir('clashbot-mig-005-');
        const through006 = trackDir('clashbot-mig-006-');
        const through007 = trackDir('clashbot-mig-007-');
        copyRealMigrationsUpTo(through005, 5);
        copyRealMigrationsUpTo(through006, 6);
        copyRealMigrationsUpTo(through007, 7);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });

        migrator.migrate(through005);
        db.exec(`
            INSERT INTO clans(tag, name) VALUES ('#OLD', 'Old clan');
            INSERT INTO telegram_chats(chat_id, title) VALUES (-1001, 'Old chat');
            INSERT INTO clan_subscriptions(clan_tag, chat_id) VALUES ('#OLD', -1001);
            INSERT INTO notifications(event_type, event_id, chat_id)
                VALUES ('old_report', 'historic-1', -1001);
        `);

        migrator.migrate(through006);
        migrator.migrate(through007);

        expect(rowCount(db, 'schema_migrations')).toBe(7);
        expect(rowCount(db, 'telegram_chats')).toBe(1);
        expect(rowCount(db, 'clan_subscriptions')).toBe(1);
        expect(rowCount(db, 'notifications')).toBe(1);

        const subscription = db.connection
            .prepare<[], { message_thread_id: number; audience: string }>(
                "SELECT message_thread_id, audience FROM clan_subscriptions WHERE clan_tag = '#OLD';",
            )
            .get();
        expect(subscription).toEqual({ message_thread_id: 0, audience: 'players' });
        expect(foreignKeysValid(db)).toBe(true);
        expect(foreignKeysEnabled(db)).toBe(true);
    });

    it('rolls back migration when failure occurs before version insert and succeeds once fixed', () => {
        const dbDir = trackDir('clashbot-mig-before-version-db-');
        const dbPath = path.join(dbDir, 'test.sqlite');
        const migrationsDir = trackDir('clashbot-mig-before-version-');
        copyRealMigrationsUpTo(migrationsDir, 10);

        const migrationName = '011_failure_before_version.sql';
        const migrationFile = path.join(migrationsDir, migrationName);

        {
            const db = new Database(dbPath);
            try {
                const migrator = new MigratorManager(db, new TransactionManager(db), {
                    requiredMigrationVersion: null,
                });
                migrator.migrate(migrationsDir);
                expect(rowCount(db, 'schema_migrations')).toBe(10);
            } finally {
                db.close();
            }
        }

        fs.writeFileSync(
            migrationFile,
            `
            CREATE TABLE migration_test_before_version (id INTEGER PRIMARY KEY);
            CREATE TRIGGER fail_migration_version_insert
            BEFORE INSERT ON schema_migrations
            WHEN NEW.version = '${migrationName}'
            BEGIN
                SELECT RAISE(ABORT, 'injected failure before version insert');
            END;
            `,
        );

        {
            const db = new Database(dbPath);
            try {
                const migrator = new MigratorManager(db, new TransactionManager(db), {
                    requiredMigrationVersion: null,
                });
                expect(() => {
                    migrator.migrate(migrationsDir);
                }).toThrow(DatabaseError);
            } finally {
                db.close();
            }
        }

        {
            const db = new Database(dbPath);
            try {
                expect(tableExists(db, 'migration_test_before_version')).toBe(false);
                expect(rowCount(db, 'schema_migrations')).toBe(10);
            } finally {
                db.close();
            }
        }

        fs.writeFileSync(
            migrationFile,
            'CREATE TABLE migration_test_before_version (id INTEGER PRIMARY KEY);',
        );

        {
            const db = trackDb(new Database(dbPath));
            const migrator = new MigratorManager(db, new TransactionManager(db), {
                requiredMigrationVersion: null,
            });
            migrator.migrate(migrationsDir);
            expect(tableExists(db, 'migration_test_before_version')).toBe(true);
            expect(rowCount(db, 'schema_migrations')).toBe(11);
        }
    });

    it('rejects empty migrations directory with DatabaseError', () => {
        const emptyDir = trackDir('clashbot-mig-empty-');
        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        expect(() => {
            migrator.migrate(emptyDir);
        }).toThrowError(DatabaseError);
        expect(() => {
            migrator.migrate(emptyDir);
        }).toThrow(/no \.sql migration files/i);

        // Even with requiredMigrationVersion disabled in tests, an empty directory must still fail
        const unconstrainedMigrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: null,
        });
        expect(() => {
            unconstrainedMigrator.migrate(emptyDir);
        }).toThrowError(DatabaseError);
        expect(rowCount(db, 'schema_migrations')).toBe(0);
    });

    it('rejects missing expected latest migration by default without applying any migrations', () => {
        const through016 = trackDir('clashbot-mig-missing-017-');
        copyRealMigrationsUpTo(through016, 16);

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        let caught: unknown;
        try {
            migrator.migrate(through016);
        } catch (error: unknown) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(DatabaseError);
        const dbError = caught as DatabaseError;
        expect(dbError.message).toContain(EXPECTED_LATEST_MIGRATION_VERSION);
        expect(dbError.context).toMatchObject({
            migrationsPath: through016,
            requiredMigrationVersion: EXPECTED_LATEST_MIGRATION_VERSION,
            availableCount: 16,
        });
        expect(rowCount(db, 'schema_migrations')).toBe(0);
        expect(tableExists(db, 'clans')).toBe(false);
    });

    it('rejects synthetic migrations directory by default and respects custom requiredMigrationVersion option', () => {
        const dir = trackDir('clashbot-mig-custom-required-');
        fs.writeFileSync(path.join(dir, '001_first.sql'), 'CREATE TABLE first_t(id INTEGER);');

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);

        // Production default rejects synthetic directory without applying 001_first.sql
        expect(() => {
            new MigratorManager(db, transactions).migrate(dir);
        }).toThrowError(DatabaseError);
        expect(tableExists(db, 'first_t')).toBe(false);
        expect(rowCount(db, 'schema_migrations')).toBe(0);

        // Custom requiredMigrationVersion rejects when missing
        expect(() => {
            new MigratorManager(db, transactions, {
                requiredMigrationVersion: '002_second.sql',
            }).migrate(dir);
        }).toThrow(/002_second\.sql/);
        expect(tableExists(db, 'first_t')).toBe(false);

        // Adding the custom required migration lets it succeed
        fs.writeFileSync(path.join(dir, '002_second.sql'), 'CREATE TABLE second_t(id INTEGER);');
        new MigratorManager(db, transactions, {
            requiredMigrationVersion: '002_second.sql',
        }).migrate(dir);
        expect(tableExists(db, 'first_t')).toBe(true);
        expect(tableExists(db, 'second_t')).toBe(true);
        expect(getAppliedVersions(db)).toEqual(['001_first.sql', '002_second.sql']);
    });

    it('rejects blank requiredMigrationVersion in constructor', () => {
        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);

        expect(
            () => new MigratorManager(db, transactions, { requiredMigrationVersion: '' }),
        ).toThrowError(DatabaseError);
        expect(
            () => new MigratorManager(db, transactions, { requiredMigrationVersion: '   ' }),
        ).toThrowError(DatabaseError);
    });

    it('rejects unknown applied versions in schema_migrations listing all missing versions sorted and deduplicated', () => {
        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        migrator.migrate(REAL_MIGRATIONS_PATH);

        // Simulate uncoordinated code rollback after newer migrations were already applied
        db.exec(`
            INSERT INTO schema_migrations (version) VALUES
                ('019_future_beta.sql'),
                ('018_future_alpha.sql'),
                ('018_future_alpha.sql');
        `);

        let caught: unknown;
        try {
            migrator.migrate(REAL_MIGRATIONS_PATH);
        } catch (error: unknown) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(DatabaseError);
        const dbError = caught as DatabaseError;
        expect(dbError.message).toContain('018_future_alpha.sql, 019_future_beta.sql');
        expect(dbError.context).toEqual({
            migrationsPath: REAL_MIGRATIONS_PATH,
            unknownVersions: ['018_future_alpha.sql', '019_future_beta.sql'],
        });
    });

    it('rejects unknown applied versions before applying any pending migrations', () => {
        const dir = trackDir('clashbot-mig-unknown-before-apply-');
        fs.writeFileSync(path.join(dir, '001_first.sql'), 'CREATE TABLE first_t(id INTEGER);');
        fs.writeFileSync(path.join(dir, '002_pending.sql'), 'CREATE TABLE pending_t(id INTEGER);');

        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        db.exec(`
            CREATE TABLE schema_migrations(
                version TEXT NOT NULL,
                applied_at INTEGER DEFAULT (strftime('%s', 'now'))
            );
            CREATE TABLE first_t(id INTEGER);
            INSERT INTO schema_migrations (version) VALUES ('001_first.sql'), ('099_rolled_back.sql');
        `);

        const migrator = new MigratorManager(db, transactions, {
            requiredMigrationVersion: '002_pending.sql',
        });

        expect(() => {
            migrator.migrate(dir);
        }).toThrow(/099_rolled_back\.sql/);

        expect(tableExists(db, 'pending_t')).toBe(false);
        expect(getAppliedVersions(db)).toEqual(['001_first.sql', '099_rolled_back.sql']);
    });

    it('detects missing older applied migration even when expected latest migration is present', () => {
        const db = trackDb(new Database(':memory:'));
        const transactions = new TransactionManager(db);
        const migrator = new MigratorManager(db, transactions);

        migrator.migrate(REAL_MIGRATIONS_PATH);

        // Copy all real migrations except 001_initial_schema.sql
        const incompleteDir = trackDir('clashbot-mig-missing-001-');
        for (const filename of EXPECTED_MIGRATION_VERSIONS) {
            if (filename === '001_initial_schema.sql') {
                continue;
            }
            fs.copyFileSync(
                path.join(REAL_MIGRATIONS_PATH, filename),
                path.join(incompleteDir, filename),
            );
        }

        let caught: unknown;
        try {
            migrator.migrate(incompleteDir);
        } catch (error: unknown) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(DatabaseError);
        const dbError = caught as DatabaseError;
        expect(dbError.message).toContain('001_initial_schema.sql');
        expect(dbError.context).toEqual({
            migrationsPath: incompleteDir,
            unknownVersions: ['001_initial_schema.sql'],
        });
    });

    it('fails createApplication startup with DatabaseError before background loops start when migrations directory is empty', async () => {
        const tempRoot = trackDir('clashbot-app-empty-mig-');
        const emptyMigrationsDir = path.join(tempRoot, 'migrations');
        fs.mkdirSync(emptyMigrationsDir);
        const dbPath = path.join(tempRoot, 'clashbot.sqlite');

        const config: AppConfig = {
            useTunnel: false,
            tunnelBaseUrl: 'https://localhost:8080/v1',
            baseUrl: 'https://api.clashofclans.com/v1/',
            databasePath: dbPath,
            migrationPath: emptyMigrationsDir,
            snapshotRetentionDays: 90,
            attackGuidesPath: path.resolve(
                import.meta.dirname,
                '../../resources/telegram/attack_guides.json',
            ),
            maxTrackedClans: 20,
            supercellToken: 'test-token',
            telegramToken: '123456:TEST-TOKEN',
        };

        await expect(
            createApplication(config, {
                logger: createLogger({ level: 'silent', pretty: false }),
            }),
        ).rejects.toThrowError(DatabaseError);
    });
});
