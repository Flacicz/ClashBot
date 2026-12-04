import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DatabaseError } from '../../src/common/errors.js';
import {
    Database,
    MigratorManager,
    SyncOutageRepo,
    TransactionManager,
} from '../../src/database/index.js';

const REAL_MIGRATIONS_PATH = path.resolve(import.meta.dirname, '../../migrations');

function createMigratedDb(): Database {
    const db = new Database(':memory:');
    const txManager = new TransactionManager(db);
    const migrator = new MigratorManager(db, txManager);
    migrator.migrate(REAL_MIGRATIONS_PATH);
    return db;
}

function seedClan(db: Database, clanTag: string): void {
    db.connection
        .prepare('INSERT INTO clans (tag, name, tracking_enabled) VALUES (?, ?, 1);')
        .run(clanTag, 'Test Clan');
}

describe('SyncOutageRepo', () => {
    const openDatabases: Database[] = [];

    function setup(): { db: Database; repo: SyncOutageRepo } {
        const db = createMigratedDb();
        openDatabases.push(db);
        return { db, repo: new SyncOutageRepo(db) };
    }

    afterEach(() => {
        while (openDatabases.length > 0) {
            openDatabases.pop()?.close();
        }
    });

    it('opens one outage per (clan_tag, service_name), increments failure_count, and opens a new ID after recovery', () => {
        const { db, repo } = setup();
        seedClan(db, '#CLAN1');

        expect(repo.getOpenOutageId('#CLAN1', 'ClanInfoService')).toBeNull();

        const first = repo.recordFailure('#CLAN1', 'ClanInfoService');
        expect(first.failureCount).toBe(1);
        expect(repo.getOpenOutageId('#CLAN1', 'ClanInfoService')).toBe(first.id);

        const second = repo.recordFailure('#CLAN1', 'ClanInfoService');
        expect(second).toEqual({ id: first.id, failureCount: 2 });

        const third = repo.recordFailure('#CLAN1', 'ClanInfoService');
        expect(third).toEqual({ id: first.id, failureCount: 3 });

        // Close the episode.
        expect(repo.markRecovered(first.id)).toBe(true);
        expect(repo.getOpenOutageId('#CLAN1', 'ClanInfoService')).toBeNull();

        // Repeated markRecovered is idempotent.
        expect(repo.markRecovered(first.id)).toBe(false);

        // Next failure after recovery creates a new episode with a strictly new ID.
        const nextEpisode = repo.recordFailure('#CLAN1', 'ClanInfoService');
        expect(nextEpisode.id).toBeGreaterThan(first.id);
        expect(nextEpisode.failureCount).toBe(1);
        expect(repo.getOpenOutageId('#CLAN1', 'ClanInfoService')).toBe(nextEpisode.id);

        const totalRows = db.connection
            .prepare<[], { count: number }>('SELECT COUNT(*) AS count FROM sync_outages;')
            .get();
        expect(totalRows?.count).toBe(2);
    });

    it('tracks independent open outages per service_name and clan_tag', () => {
        const { db, repo } = setup();
        seedClan(db, '#CLAN1');
        seedClan(db, '#CLAN2');

        const infoOutage = repo.recordFailure('#CLAN1', 'ClanInfoService');
        const warOutage = repo.recordFailure('#CLAN1', 'ClanwarService');
        const cwlOutage = repo.recordFailure('#CLAN1', 'ClanwarLeagueService');
        const raidOutage = repo.recordFailure('#CLAN1', 'RaidService');
        const otherClanOutage = repo.recordFailure('#CLAN2', 'ClanInfoService');

        const ids = new Set([
            infoOutage.id,
            warOutage.id,
            cwlOutage.id,
            raidOutage.id,
            otherClanOutage.id,
        ]);
        expect(ids.size).toBe(5);

        repo.markRecovered(warOutage.id);
        expect(repo.getOpenOutageId('#CLAN1', 'ClanwarService')).toBeNull();
        expect(repo.getOpenOutageId('#CLAN1', 'ClanInfoService')).toBe(infoOutage.id);
        expect(repo.getOpenOutageId('#CLAN2', 'ClanInfoService')).toBe(otherClanOutage.id);
    });

    it('deletes only recovered outages older than the retention cutoff while preserving open and recent ones', () => {
        const { db, repo } = setup();
        seedClan(db, '#CLAN1');

        const cutoff = 1_700_000_000;

        // 1. Expired recovered outage -> must be deleted
        const expiredRecovered = repo.recordFailure('#CLAN1', 'ClanInfoService');
        repo.markRecovered(expiredRecovered.id);
        db.connection
            .prepare('UPDATE sync_outages SET started_at = ?, recovered_at = ? WHERE id = ?;')
            .run(cutoff - 500, cutoff - 1, expiredRecovered.id);

        // 2. Boundary recovered outage (recovered_at === cutoff) -> must be preserved
        const boundaryRecovered = repo.recordFailure('#CLAN1', 'ClanInfoService');
        repo.markRecovered(boundaryRecovered.id);
        db.connection
            .prepare('UPDATE sync_outages SET started_at = ?, recovered_at = ? WHERE id = ?;')
            .run(cutoff - 400, cutoff, boundaryRecovered.id);

        // 3. Open outage started long before cutoff -> must NEVER be deleted
        const oldOpen = repo.recordFailure('#CLAN1', 'ClanwarService');
        db.connection
            .prepare('UPDATE sync_outages SET started_at = ? WHERE id = ?;')
            .run(cutoff - 10_000, oldOpen.id);

        expect(repo.deleteRecoveredBefore(cutoff)).toBe(1);
        expect(repo.deleteRecoveredBefore(cutoff)).toBe(0);

        const remainingIds = db.connection
            .prepare<[], { id: number }>('SELECT id FROM sync_outages ORDER BY id ASC;')
            .all()
            .map((row) => row.id);
        expect(remainingIds).toEqual([boundaryRecovered.id, oldOpen.id]);
        expect(repo.getOpenOutageId('#CLAN1', 'ClanwarService')).toBe(oldOpen.id);
    });

    it('throws DatabaseError when recording a failure for a non-existent clan', () => {
        const { repo } = setup();

        expect(() => {
            repo.recordFailure('#MISSING', 'ClanInfoService');
        }).toThrow(DatabaseError);
    });

    it('counts closed and open outages overlapping a given analytics period with strict clan and service isolation', () => {
        const { db, repo } = setup();
        seedClan(db, '#CLAN1');
        seedClan(db, '#CLAN2');

        const insertOutage = db.connection.prepare(
            `INSERT INTO sync_outages (clan_tag, service_name, failure_count, started_at, recovered_at)
             VALUES (?, ?, 1, ?, ?);`,
        );

        // Strictly before [1000, 5000] -> excluded
        insertOutage.run('#CLAN1', 'ClanwarService', 500, 999);
        // Touches start boundary (recovered_at === 1000) -> included
        insertOutage.run('#CLAN1', 'ClanwarService', 800, 1000);
        // Fully inside [1000, 5000] -> included
        insertOutage.run('#CLAN1', 'ClanwarService', 2000, 3000);
        // Open outage starting at end boundary (started_at === 5000, recovered_at IS NULL) -> included
        insertOutage.run('#CLAN1', 'ClanwarService', 5000, null);
        // Different service overlapping same window -> excluded for ClanwarService
        insertOutage.run('#CLAN1', 'RaidService', 2500, 3500);
        // Different clan overlapping same window -> excluded for #CLAN1
        insertOutage.run('#CLAN2', 'ClanwarService', 2500, 3500);

        expect(repo.countOverlappingOutages('#CLAN1', 'ClanwarService', 1000, 5000)).toBe(3);
        // Period strictly before the open outage [1000, 4999] -> excludes outage starting at 5000
        expect(repo.countOverlappingOutages('#CLAN1', 'ClanwarService', 1000, 4999)).toBe(2);
        // RaidService has only its own outage
        expect(repo.countOverlappingOutages('#CLAN1', 'RaidService', 1000, 5000)).toBe(1);
        // Out-of-range period strictly after closed outages but still overlapped by open outage at 5000
        expect(repo.countOverlappingOutages('#CLAN1', 'ClanwarService', 6000, 7000)).toBe(1);
        // Period strictly before all outages
        expect(repo.countOverlappingOutages('#CLAN1', 'ClanwarService', 100, 400)).toBe(0);
        // Invalid bounds -> 0
        expect(repo.countOverlappingOutages('#CLAN1', 'ClanwarService', 5000, 1000)).toBe(0);
        expect(repo.countOverlappingOutages('#CLAN1', 'ClanwarService', 0, 0)).toBe(0);
    });
});
