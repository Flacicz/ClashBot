import { Database, type SqliteConnection } from '../database.js';
import { ClanwarAnalyticsQueries } from './clanwar/clanwarAnalyticsQueries.js';
import { ClanwarReportQueries } from './clanwar/clanwarReportQueries.js';
import { ClanwarViewQueries } from './clanwar/clanwarViewQueries.js';
import { ClanwarWriteStore } from './clanwar/clanwarWriteStore.js';
import {
    type ActiveWarMemberAttackCount,
    type ActiveWarSnapshot,
    type BestAttack,
    type Clanwar,
    type ClanwarAnalyticsWindow,
    type ClanwarAttack,
    type ClanwarAttackStats,
    type ClanwarClan,
    type ClanwarClansInput,
    type ClanwarDisciplineStats,
    type ClanwarMember,
    type ClanwarMembersInput,
    type ClanwarOverviews,
    type ClanwarPlayerAttack,
    type ClanwarReference,
    type ClanwarResultReportData,
    type ClanwarSlacker,
    type ClanwarWarStats,
    type CompletedRegularWarSummary,
    type LatestCompletedRegularWarReference,
    type NotMirrorAttack,
    type WarRoundDetails,
    type WarType,
} from './clanwar/types.js';

export {
    CLAN_SIDES,
    ClanType,
    ClanwarOutcome,
    WAR_TYPES,
    WarTypes,
    calculateClanwarOutcome,
} from './clanwar/types.js';
export type {
    ActiveWarMemberAttackCount,
    ActiveWarSnapshot,
    BestAttack,
    ClanSide,
    Clanwar,
    ClanwarAnalyticsWindow,
    ClanwarAttack,
    ClanwarAttackStats,
    ClanwarClan,
    ClanwarClansInput,
    ClanwarClansPair,
    ClanwarDisciplineStats,
    ClanwarMember,
    ClanwarMembersInput,
    ClanwarMembersPair,
    ClanwarOutcomeValue,
    ClanwarOverview,
    ClanwarOverviews,
    ClanwarPlayerAttack,
    ClanwarReference,
    ClanwarResultReportData,
    ClanwarSlacker,
    ClanwarWarStats,
    CompletedRegularWarSummary,
    LatestCompletedRegularWarReference,
    NotMirrorAttack,
    WarRoundDetails,
    WarType,
    WarTypeValue,
} from './clanwar/types.js';

export class ClanwarRepo {
    private readonly source: Database | SqliteConnection;
    private readonly writeStore: ClanwarWriteStore;
    private readonly reportQueries: ClanwarReportQueries;
    private readonly analyticsQueries: ClanwarAnalyticsQueries;
    private readonly viewQueries: ClanwarViewQueries;

    constructor(db: Database | SqliteConnection) {
        this.source = db;
        const getConnection = (): SqliteConnection => this.connection;
        this.writeStore = new ClanwarWriteStore(getConnection);
        this.reportQueries = new ClanwarReportQueries(getConnection);
        this.analyticsQueries = new ClanwarAnalyticsQueries(getConnection);
        this.viewQueries = new ClanwarViewQueries(getConnection);
    }

    private get connection(): SqliteConnection {
        return this.source instanceof Database ? this.source.connection : this.source;
    }

    saveCompleteClanwarData(
        war: Clanwar,
        clans: ClanwarClansInput,
        attacks: readonly ClanwarAttack[],
        members: ClanwarMembersInput,
        observedAt?: number,
    ): ClanwarReference {
        return this.writeStore.saveCompleteClanwarData(war, clans, attacks, members, observedAt);
    }

    saveClanwar(clanwar: Clanwar, observedAt?: number): number {
        return this.writeStore.saveClanwar(clanwar, observedAt);
    }

    getWarType(warId: number): WarType | null {
        return this.writeStore.getWarType(warId);
    }

    saveClanwarDetails(clanwarId: number, clanwarClan: ClanwarClan): number {
        return this.writeStore.saveClanwarDetails(clanwarId, clanwarClan);
    }

    saveClanwarAttacks(reference: ClanwarReference, attacks: readonly ClanwarAttack[]): void {
        this.writeStore.saveClanwarAttacks(reference, attacks);
    }

    saveClanwarMembers(reference: ClanwarReference, members: readonly ClanwarMember[]): void {
        this.writeStore.saveClanwarMembers(reference, members);
    }

    replaceClanwarMembers(reference: ClanwarReference, members: readonly ClanwarMember[]): void {
        this.writeStore.replaceClanwarMembers(reference, members);
    }

    getClanwarOverviews(reference: ClanwarReference): ClanwarOverviews {
        return this.reportQueries.getClanwarOverviews(reference);
    }

    getClanwarAttackStats(reference: ClanwarReference): ClanwarAttackStats {
        return this.reportQueries.getClanwarAttackStats(reference);
    }

    getBestAttacks(reference: ClanwarReference): BestAttack[] {
        return this.reportQueries.getBestAttacks(reference);
    }

    getSlackersWithNoAttacks(reference: ClanwarReference): ClanwarSlacker[] {
        return this.reportQueries.getSlackersWithNoAttacks(reference);
    }

    getSlackersWithOneAttack(reference: ClanwarReference): ClanwarSlacker[] {
        return this.reportQueries.getSlackersWithOneAttack(reference);
    }

    getPlayersWithFirstAttackNotOnMirror(reference: ClanwarReference): NotMirrorAttack[] {
        return this.reportQueries.getPlayersWithFirstAttackNotOnMirror(reference);
    }

    getClanwarDisciplineStats(reference: ClanwarReference): ClanwarDisciplineStats {
        return this.reportQueries.getClanwarDisciplineStats(reference);
    }

    getClanwarStats(reference: ClanwarReference): ClanwarWarStats {
        return this.reportQueries.getClanwarStats(reference);
    }

    getPreviousClanwars(currentWar: ClanwarReference, limit: number): ClanwarReference[] {
        return this.analyticsQueries.getPreviousClanwars(currentWar, limit);
    }

    countSkippedIncompleteClanwars(
        currentWar: ClanwarReference,
        limit: number,
        nowEpochSeconds?: number,
    ): number {
        return this.analyticsQueries.countSkippedIncompleteClanwars(
            currentWar,
            limit,
            nowEpochSeconds,
        );
    }

    getClanwarAnalyticsWindowBounds(
        currentWar: ClanwarReference,
        limit: number,
    ): ClanwarAnalyticsWindow | null {
        return this.analyticsQueries.getClanwarAnalyticsWindowBounds(currentWar, limit);
    }

    getHomeMemberTags(reference: ClanwarReference): string[] {
        return this.analyticsQueries.getHomeMemberTags(reference);
    }

    getHomeClanwarAttackResults(reference: ClanwarReference): ClanwarPlayerAttack[] {
        return this.analyticsQueries.getHomeClanwarAttackResults(reference);
    }

    getClanwarResultReportData(reference: ClanwarReference): ClanwarResultReportData {
        return this.reportQueries.getClanwarResultReportData(reference);
    }

    getWarRoundDetails(reference: ClanwarReference): WarRoundDetails {
        return this.reportQueries.getWarRoundDetails(reference);
    }

    getWarMemberAttackCounts(reference: ClanwarReference): ActiveWarMemberAttackCount[] {
        return this.reportQueries.getWarMemberAttackCounts(reference);
    }

    getActiveWar(
        clanTag: string,
        warType: WarType,
        nowEpochSeconds: number,
    ): ActiveWarSnapshot | null {
        return this.viewQueries.getActiveWar(clanTag, warType, nowEpochSeconds);
    }

    getLatestCompletedRegularWar(clanTag: string): CompletedRegularWarSummary | null {
        return this.viewQueries.getLatestCompletedRegularWar(clanTag);
    }

    getLatestCompletedRegularWarReference(
        clanTag: string,
    ): LatestCompletedRegularWarReference | null {
        return this.viewQueries.getLatestCompletedRegularWarReference(clanTag);
    }
}
