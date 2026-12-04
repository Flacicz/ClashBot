import fs from 'node:fs';

import { SystemClock, type Clock } from '../common/clock.js';
import { ValidationError } from '../common/errors.js';
import { formatUnixToDateTime } from '../common/formatUtils.js';
import { DEFAULT_CONFIG_PATH, loadDatabasePathFromConfig } from '../config/loadConfig.js';
import {
    Database,
    SQLITE_BUSY_TIMEOUT_MS,
    TransactionManager,
    NotificationRepo,
    type FailedNotificationRecord,
    type FailedNotificationSkipReason,
    type FailedNotificationsFilter,
    type FailedNotificationsReport,
    type RequeueFailedResult,
} from '../database/index.js';

export type OutboxCliAction = 'failed' | 'requeue';

export interface ParsedOutboxHelpCommand {
    readonly kind: 'help';
}

export interface ParsedOutboxRunCommand {
    readonly kind: 'run';
    readonly action: OutboxCliAction;
    readonly configPath: string;
    readonly id?: number;
    readonly eventType?: string;
    readonly chatId?: number;
    readonly limit?: number;
    readonly dryRun: boolean;
}

export type ParsedOutboxCliCommand = ParsedOutboxHelpCommand | ParsedOutboxRunCommand;

export interface OutboxCliOptions {
    readonly stdout?: (text: string) => void;
    readonly stderr?: (text: string) => void;
    readonly clock?: Clock;
    readonly loadDatabasePath?: (configPath: string) => string;
    readonly busyTimeoutMs?: number;
}

const OUTBOX_EXIT_OK = 0;
const OUTBOX_EXIT_FAILURE = 1;

const POSITIVE_INT_PATTERN = /^\d+$/;
const SIGNED_INT_PATTERN = /^-?\d+$/;

const SKIP_REASON_LABELS: Readonly<Record<FailedNotificationSkipReason, string>> = {
    inactive_subscription: 'inactive_subscription',
    expired: 'expired',
    blocked_by_cancelled_part: 'blocked_by_cancelled_part',
};

export function formatOutboxUsage(): string {
    return [
        'Использование:',
        '  node dist/cli.js outbox failed [--config <path>] [--id <n>] [--event-type <type>] [--chat-id <id>] [--limit <n>]',
        '  node dist/cli.js outbox requeue [--config <path>] [--id <n>] [--event-type <type>] [--chat-id <id>] [--limit <n>] [--dry-run]',
        '',
        'Команды:',
        '  failed    Показать статистику и список failed-уведомлений в outbox',
        '  requeue   Безопасно вернуть подходящие failed-уведомления в статус pending',
        '',
        'Опции:',
        `  --config <path>       Путь к config.json (по умолчанию: ${DEFAULT_CONFIG_PATH})`,
        '  --id <n>              Фильтр по ID уведомления (целое число > 0)',
        '  --event-type <type>   Фильтр по event_type уведомления',
        '  --chat-id <id>        Фильтр по Telegram chat_id (поддерживаются отрицательные ID)',
        '  --limit <n>           Максимальное число записей (целое число > 0)',
        '  --dry-run             Показать план без изменения БД (только для requeue)',
        '  -h, --help            Показать эту справку',
    ].join('\n');
}

function parsePositiveSafeInteger(flagName: string, rawValue: string): number {
    if (!POSITIVE_INT_PATTERN.test(rawValue)) {
        throw new ValidationError(
            `Некорректное значение для ${flagName}: "${rawValue}" (ожидается целое число > 0)`,
        );
    }
    const parsed = Number(rawValue);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new ValidationError(
            `Некорректное значение для ${flagName}: "${rawValue}" (ожидается целое число > 0)`,
        );
    }
    return parsed;
}

function parseSafeInteger(flagName: string, rawValue: string): number {
    if (!SIGNED_INT_PATTERN.test(rawValue)) {
        throw new ValidationError(
            `Некорректное значение для ${flagName}: "${rawValue}" (ожидается целое число)`,
        );
    }
    const parsed = Number(rawValue);
    if (!Number.isSafeInteger(parsed)) {
        throw new ValidationError(
            `Некорректное значение для ${flagName}: "${rawValue}" (ожидается целое число)`,
        );
    }
    return parsed;
}

function readRequiredOptionValue(
    argv: readonly string[],
    index: number,
    flagName: string,
    inlineValue: string | undefined,
    allowLeadingDash: boolean,
): { readonly value: string; readonly consumedNext: boolean } {
    if (inlineValue !== undefined) {
        if (inlineValue.trim().length === 0) {
            throw new ValidationError(`Пустое значение для ${flagName}`);
        }
        return { value: inlineValue, consumedNext: false };
    }

    const nextArg = argv[index + 1];
    if (nextArg === undefined || nextArg.trim().length === 0) {
        throw new ValidationError(`Отсутствует значение для ${flagName}`);
    }
    if (!allowLeadingDash && nextArg.startsWith('--')) {
        throw new ValidationError(`Отсутствует значение для ${flagName}`);
    }
    return { value: nextArg, consumedNext: true };
}

export function parseOutboxCliArgs(argv: readonly string[]): ParsedOutboxCliCommand {
    let action: OutboxCliAction | undefined;
    let configPath = DEFAULT_CONFIG_PATH;
    let id: number | undefined;
    let eventType: string | undefined;
    let chatId: number | undefined;
    let limit: number | undefined;
    let dryRun = false;

    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i];
        if (token === undefined) {
            continue;
        }

        if (token === '-h' || token === '--help') {
            return { kind: 'help' };
        }

        if (!token.startsWith('-')) {
            if (action === undefined) {
                if (token === 'failed' || token === 'requeue') {
                    action = token;
                    continue;
                }
                throw new ValidationError(
                    `Неизвестная подкоманда outbox: "${token}" (ожидается "failed" или "requeue")`,
                );
            }
            throw new ValidationError(`Неожиданный позиционный аргумент: "${token}"`);
        }

        const eqIndex = token.indexOf('=');
        const flagName = eqIndex === -1 ? token : token.slice(0, eqIndex);
        const inlineValue = eqIndex === -1 ? undefined : token.slice(eqIndex + 1);

        switch (flagName) {
            case '--config': {
                const { value, consumedNext } = readRequiredOptionValue(
                    argv,
                    i,
                    '--config',
                    inlineValue,
                    false,
                );
                configPath = value;
                if (consumedNext) {
                    i += 1;
                }
                break;
            }
            case '--id': {
                const { value, consumedNext } = readRequiredOptionValue(
                    argv,
                    i,
                    '--id',
                    inlineValue,
                    true,
                );
                id = parsePositiveSafeInteger('--id', value);
                if (consumedNext) {
                    i += 1;
                }
                break;
            }
            case '--event-type': {
                const { value, consumedNext } = readRequiredOptionValue(
                    argv,
                    i,
                    '--event-type',
                    inlineValue,
                    false,
                );
                eventType = value;
                if (consumedNext) {
                    i += 1;
                }
                break;
            }
            case '--chat-id': {
                const { value, consumedNext } = readRequiredOptionValue(
                    argv,
                    i,
                    '--chat-id',
                    inlineValue,
                    true,
                );
                chatId = parseSafeInteger('--chat-id', value);
                if (consumedNext) {
                    i += 1;
                }
                break;
            }
            case '--limit': {
                const { value, consumedNext } = readRequiredOptionValue(
                    argv,
                    i,
                    '--limit',
                    inlineValue,
                    true,
                );
                limit = parsePositiveSafeInteger('--limit', value);
                if (consumedNext) {
                    i += 1;
                }
                break;
            }
            case '--dry-run': {
                if (inlineValue !== undefined) {
                    throw new ValidationError('Флаг --dry-run не принимает значение');
                }
                dryRun = true;
                break;
            }
            default:
                throw new ValidationError(`Неизвестный флаг: "${flagName}"`);
        }
    }

    if (action === undefined) {
        throw new ValidationError(
            'Не указана подкоманда outbox (ожидается "failed" или "requeue")',
        );
    }

    if (action === 'failed' && dryRun) {
        throw new ValidationError('Флаг --dry-run поддерживается только для подкоманды "requeue"');
    }

    return {
        kind: 'run',
        action,
        configPath,
        ...(id !== undefined ? { id } : {}),
        ...(eventType !== undefined ? { eventType } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
        ...(limit !== undefined ? { limit } : {}),
        dryRun,
    };
}

function sanitizeSingleLine(value: string | null): string {
    if (value === null || value.trim().length === 0) {
        return 'none';
    }
    return value.replace(/[\r\n]+/g, ' ').trim();
}

function formatOptionalTimestamp(epochSeconds: number | null): string {
    if (epochSeconds === null) {
        return 'none';
    }
    return formatUnixToDateTime(epochSeconds);
}

function formatSkipBreakdown(
    skippedInactiveSubscription: number,
    skippedExpired: number,
    skippedBlockedByCancelledPart: number,
): string {
    const parts = [
        `неактивная подписка: ${String(skippedInactiveSubscription)}`,
        `просрочено: ${String(skippedExpired)}`,
    ];
    if (skippedBlockedByCancelledPart > 0) {
        parts.push(`заблокировано отменённой частью: ${String(skippedBlockedByCancelledPart)}`);
    }
    return parts.join(', ');
}

function formatFailedRecordLines(record: FailedNotificationRecord): string[] {
    const metaParts = [`event_id=${record.eventId}`];
    if (record.clanTag !== null) {
        metaParts.push(`clan=${record.clanTag}`);
    }
    if (record.subscriptionId !== null) {
        metaParts.push(`sub=${String(record.subscriptionId)}`);
    }

    const statusLabel =
        record.canRequeue || record.skipReason === null
            ? 'ready'
            : `skip:${SKIP_REASON_LABELS[record.skipReason]}`;

    const line1 =
        `#${String(record.id)} | ${record.eventType} (${metaParts.join(', ')}) | ` +
        `chat=${String(record.chatId)} thread=${String(record.messageThreadId)} | ` +
        `part ${String(record.partIndex)}/${String(record.partCount)} | ` +
        `attempts=${String(record.attempts)} | status=${statusLabel}`;

    const line2 =
        `  created=${formatOptionalTimestamp(record.createdAt)} | ` +
        `expires=${formatOptionalTimestamp(record.expiresAt)} | ` +
        `error=${sanitizeSingleLine(record.lastError)}`;

    return [line1, line2];
}

export function formatFailedNotificationsReport(report: FailedNotificationsReport): string {
    const { summary, items } = report;
    const lines: string[] = [];

    const breakdown = formatSkipBreakdown(
        summary.skippedInactiveSubscription,
        summary.skippedExpired,
        summary.skippedBlockedByCancelledPart,
    );
    lines.push(
        `Failed-уведомления в outbox: ${String(summary.totalFailed)} ` +
            `(доступно для requeue: ${String(summary.eligibleForRequeue)}, ${breakdown})`,
    );

    if (summary.byEventType.length > 0) {
        const byTypeText = summary.byEventType
            .map((entry) => `${entry.eventType}=${String(entry.count)}`)
            .join(', ');
        lines.push(`По типам событий: ${byTypeText}`);
    }

    if (items.length === 0) {
        lines.push('Подходящих failed-записей не найдено.');
        return lines.join('\n');
    }

    lines.push(`Показано ${String(items.length)} из ${String(summary.totalFailed)}:`);
    for (const item of items) {
        lines.push(...formatFailedRecordLines(item));
    }

    return lines.join('\n');
}

export function formatRequeueFailedResult(result: RequeueFailedResult): string {
    const lines: string[] = [];
    const skippedTotal = result.skippedIds.length;
    const breakdown = formatSkipBreakdown(
        result.skippedInactiveSubscription,
        result.skippedExpired,
        result.skippedBlockedByCancelledPart,
    );

    if (result.dryRun) {
        lines.push('[DRY-RUN] Изменения в БД не вносились.');
        lines.push(
            `Найдено failed-записей: ${String(result.matchedCount)} | ` +
                `будет возвращено в pending: ${String(result.eligibleCount)} | ` +
                `пропущено: ${String(skippedTotal)} (${breakdown})`,
        );
    } else {
        lines.push(
            `Найдено failed-записей: ${String(result.matchedCount)} | ` +
                `возвращено в pending: ${String(result.requeuedCount)} | ` +
                `пропущено: ${String(skippedTotal)} (${breakdown})`,
        );
    }

    if (result.expandedSiblingCount > 0) {
        lines.push(
            `Включено связанных failed-частей многочастных сообщений: ${String(result.expandedSiblingCount)}`,
        );
    }

    if (result.dryRun) {
        if (result.eligibleIds.length > 0) {
            lines.push(`Кандидаты на requeue (id): ${result.eligibleIds.join(', ')}`);
        }
    } else if (result.requeuedIds.length > 0) {
        lines.push(`Возвращены в pending (id): ${result.requeuedIds.join(', ')}`);
    }

    const skippedItems = result.items.filter(
        (item) => !item.canRequeue && item.skipReason !== null,
    );
    if (skippedItems.length > 0) {
        const skippedSummary = skippedItems
            .map(
                (item) =>
                    `#${String(item.id)} (${item.skipReason === null ? 'unknown' : SKIP_REASON_LABELS[item.skipReason]})`,
            )
            .join(', ');
        lines.push(`Пропущены: ${skippedSummary}`);
    }

    return lines.join('\n');
}

function toErrorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}

/**
 * Операционная подкоманда CLI: `node dist/cli.js outbox <failed|requeue> [options]`.
 *
 * Открывает SQLite в режиме WAL с `busy_timeout` без захвата демонского `acquireDatabaseInstanceLock`,
 * чтобы просмотр и безопасный `requeue` работали поверх живой БД без остановки бота.
 */
export function runOutboxCli(argv: readonly string[], options: OutboxCliOptions = {}): number {
    const writeStdout =
        options.stdout ??
        ((text: string): void => {
            process.stdout.write(`${text}\n`);
        });
    const writeStderr =
        options.stderr ??
        ((text: string): void => {
            process.stderr.write(`${text}\n`);
        });
    const clock = options.clock ?? new SystemClock();
    const resolveDatabasePath = options.loadDatabasePath ?? loadDatabasePathFromConfig;
    const busyTimeoutMs = options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS;

    let parsed: ParsedOutboxCliCommand;
    try {
        parsed = parseOutboxCliArgs(argv);
    } catch (error: unknown) {
        writeStderr(`Ошибка аргументов: ${toErrorMessage(error)}`);
        writeStderr('');
        writeStderr(formatOutboxUsage());
        return OUTBOX_EXIT_FAILURE;
    }

    if (parsed.kind === 'help') {
        writeStdout(formatOutboxUsage());
        return OUTBOX_EXIT_OK;
    }

    let databasePath: string;
    try {
        databasePath = resolveDatabasePath(parsed.configPath);
    } catch (error: unknown) {
        writeStderr(`Ошибка конфигурации: ${toErrorMessage(error)}`);
        return OUTBOX_EXIT_FAILURE;
    }

    if (databasePath !== ':memory:' && !fs.existsSync(databasePath)) {
        writeStderr(`Ошибка: файл базы данных не найден: ${databasePath}`);
        return OUTBOX_EXIT_FAILURE;
    }

    let db: Database | undefined;
    try {
        db = new Database(databasePath, { busyTimeoutMs });
        const notificationRepo = new NotificationRepo(db);
        const nowEpochSeconds = clock.nowEpochSeconds();
        const filter: FailedNotificationsFilter = {
            ...(parsed.id !== undefined ? { id: parsed.id } : {}),
            ...(parsed.eventType !== undefined ? { eventType: parsed.eventType } : {}),
            ...(parsed.chatId !== undefined ? { chatId: parsed.chatId } : {}),
            ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        };

        if (parsed.action === 'failed') {
            const report = notificationRepo.getFailedNotifications(filter, nowEpochSeconds);
            writeStdout(formatFailedNotificationsReport(report));
            return OUTBOX_EXIT_OK;
        }

        const requeueOptions = {
            ...filter,
            dryRun: parsed.dryRun,
            nowEpochSeconds,
        };
        const result = parsed.dryRun
            ? notificationRepo.requeueFailed(requeueOptions)
            : new TransactionManager(db).retryInTransaction(() =>
                  notificationRepo.requeueFailed(requeueOptions),
              );

        writeStdout(formatRequeueFailedResult(result));
        return OUTBOX_EXIT_OK;
    } catch (error: unknown) {
        writeStderr(`Ошибка выполнения outbox ${parsed.action}: ${toErrorMessage(error)}`);
        return OUTBOX_EXIT_FAILURE;
    } finally {
        db?.close();
    }
}
