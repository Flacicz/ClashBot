import type { CoverageGapInfo } from '../analytics/coverageGap.js';
import type { SyncServiceName } from '../database/repos/syncOutageRepo.js';

export type { CoverageGapInfo };

export interface AnalyticsTimeWindow {
    readonly periodStart: number;
    readonly periodEnd: number;
}

export interface SyncOutageCoverageReader {
    countOverlappingOutages(
        clanTag: string,
        serviceName: SyncServiceName | (string & {}),
        periodStartEpochSeconds: number,
        periodEndEpochSeconds: number,
    ): number;
}

function pluralForm(count: number): 'one' | 'few' | 'many' {
    const abs = Math.abs(count);
    const lastTwoDigits = abs % 100;
    const lastDigit = abs % 10;

    if (lastTwoDigits >= 11 && lastTwoDigits <= 14) {
        return 'many';
    }
    if (lastDigit === 1) {
        return 'one';
    }
    if (lastDigit >= 2 && lastDigit <= 4) {
        return 'few';
    }
    return 'many';
}

function formatSkippedIncompleteWarsClause(skippedCount: number): string {
    switch (pluralForm(skippedCount)) {
        case 'one':
            return `в периоде пропущена ${String(skippedCount)} неполная КВ (исключена из расчёта)`;
        case 'few':
            return `в периоде пропущены ${String(skippedCount)} неполные КВ (исключены из расчёта)`;
        case 'many':
            return `в периоде пропущено ${String(skippedCount)} неполных КВ (исключены из расчёта)`;
    }
}

function formatSkippedIncompleteRaidsClause(skippedCount: number): string {
    switch (pluralForm(skippedCount)) {
        case 'one':
            return `в периоде пропущен ${String(skippedCount)} неполный рейд (исключён из расчёта)`;
        case 'few':
            return `в периоде пропущены ${String(skippedCount)} неполных рейда (исключены из расчёта)`;
        case 'many':
            return `в периоде пропущено ${String(skippedCount)} неполных рейдов (исключены из расчёта)`;
    }
}

function formatSyncOutagesClause(
    outagesCount: number,
    domainGenitive: string,
    missingItemsClause: string,
): string {
    switch (pluralForm(outagesCount)) {
        case 'one':
            return `за период зафиксирован ${String(outagesCount)} сбой синхронизации ${domainGenitive}, ${missingItemsClause}`;
        case 'few':
            return `за период зафиксированы ${String(outagesCount)} сбоя синхронизации ${domainGenitive}, ${missingItemsClause}`;
        case 'many':
            return `за период зафиксировано ${String(outagesCount)} сбоев синхронизации ${domainGenitive}, ${missingItemsClause}`;
    }
}

export function hasCoverageGap(gap: CoverageGapInfo | undefined): boolean {
    if (gap === undefined) {
        return false;
    }
    return gap.skippedIncompleteCount > 0 || gap.overlappingOutagesCount > 0;
}

export function formatClanwarCoverageGapNote(gap: CoverageGapInfo | undefined): string {
    if (!hasCoverageGap(gap) || gap === undefined) {
        return '';
    }

    const parts: string[] = [];
    if (gap.skippedIncompleteCount > 0) {
        parts.push(formatSkippedIncompleteWarsClause(gap.skippedIncompleteCount));
    }
    if (gap.overlappingOutagesCount > 0) {
        parts.push(
            formatSyncOutagesClause(
                gap.overlappingOutagesCount,
                'КВ',
                'часть войн могла не попасть в расчёт',
            ),
        );
    }

    return `ℹ️ Неполное покрытие истории: ${parts.join('; ')}.`;
}

export function formatRaidCoverageGapNote(gap: CoverageGapInfo | undefined): string {
    if (!hasCoverageGap(gap) || gap === undefined) {
        return '';
    }

    const parts: string[] = [];
    if (gap.skippedIncompleteCount > 0) {
        parts.push(formatSkippedIncompleteRaidsClause(gap.skippedIncompleteCount));
    }
    if (gap.overlappingOutagesCount > 0) {
        parts.push(
            formatSyncOutagesClause(
                gap.overlappingOutagesCount,
                'рейдов',
                'часть рейдов могла не попасть в расчёт',
            ),
        );
    }

    return `ℹ️ Неполное покрытие истории: ${parts.join('; ')}.`;
}

export function formatClanwarOutageCoverageGapNote(overlappingOutagesCount: number): string {
    if (overlappingOutagesCount <= 0) {
        return '';
    }

    return `ℹ️ Неполное покрытие истории: ${formatSyncOutagesClause(overlappingOutagesCount, 'КВ', 'часть войн могла не попасть в расчёт')}.`;
}
