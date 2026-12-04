import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ShutdownCoordinator } from '../../src/app/shutdownCoordinator.js';
import { FakeClock } from '../../src/common/clock.js';
import { RetryPolicy } from '../../src/database/retryPolicy.js';
import type {
    DomainEventsRepo,
    PendingDomainEventDestination,
} from '../../src/database/repos/domainEventsRepo.js';
import type {
    NotificationRepo,
    PendingNotification,
} from '../../src/database/repos/notificationRepo.js';
import type { SyncOutageRepo } from '../../src/database/repos/syncOutageRepo.js';
import type { TransactionManager } from '../../src/database/transactionManager.js';
import type { DomainEventRecorder } from '../../src/domainEvents/domainEventRecorder.js';
import { DomainEventWorker } from '../../src/domainEvents/domainEventWorker.js';
import {
    APPLICATION_EVENT_TYPES,
    type ApplicationEvent,
} from '../../src/events/applicationEvents.js';
import {
    createLogger,
    describeError,
    sanitizeSecretString,
    type Logger,
} from '../../src/logging/logger.js';
import { NotificationWorker } from '../../src/notifications/notificationWorker.js';
import { ClanManager } from '../../src/services/clanManager.js';
import { createSyncError } from '../../src/services/syncResult.js';
import type { SyncService } from '../../src/services/syncService.js';

function createMemoryStream(): { stream: Writable; getOutput: () => string } {
    const chunks: string[] = [];
    const stream = new Writable({
        write(chunk, _encoding, callback) {
            chunks.push(String(chunk));
            callback();
        },
    });
    return {
        stream,
        getOutput: () => chunks.join(''),
    };
}

describe('createLogger', () => {
    it('writes structured JSON logs to the destination stream by default', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({ destination: stream, env: {} });

        logger.info({ clanTag: '#ABC123' }, 'Sync completed');

        const line = getOutput().trim();
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(parsed.msg).toBe('Sync completed');
        expect(parsed.clanTag).toBe('#ABC123');
        expect(parsed.name).toBe('ClashBot');
        expect(parsed.level).toBe(30);
    });

    it('redacts sensitive token fields from structured logs', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({ destination: stream, env: {} });

        logger.info(
            {
                supercellToken: 'secret-sc',
                telegramToken: 'secret-tg',
                authorization: 'Bearer secret-sc',
            },
            'Config loaded',
        );

        const output = getOutput();
        expect(output).not.toContain('secret-sc');
        expect(output).not.toContain('secret-tg');
        expect(output).toContain('[Redacted]');
    });

    it('supports human-readable pretty output for local development', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({
            pretty: true,
            destination: stream,
            env: {},
        });

        logger.info({ component: 'Main' }, 'Starting ClashBot');

        const output = getOutput();
        expect(output).toContain('Starting ClashBot');
        expect(output).toContain('INFO');
        expect(() => {
            JSON.parse(output.trim());
        }).toThrow();
    });

    it('respects LOG_LEVEL and LOG_FORMAT environment variables', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({
            destination: stream,
            env: { LOG_LEVEL: 'debug', LOG_FORMAT: 'json' },
        });

        logger.debug('debug message');

        const parsed = JSON.parse(getOutput().trim()) as Record<string, unknown>;
        expect(parsed.msg).toBe('debug message');
        expect(parsed.level).toBe(20);
    });

    it('is idempotent when called repeatedly', () => {
        const firstDest = createMemoryStream();
        const secondDest = createMemoryStream();

        const logger1 = createLogger({ destination: firstDest.stream, env: {} });
        const logger2 = createLogger({ destination: secondDest.stream, env: {} });

        logger1.info('first');
        logger2.info('second');

        expect(firstDest.getOutput()).toContain('first');
        expect(firstDest.getOutput()).not.toContain('second');
        expect(secondDest.getOutput()).toContain('second');
        expect(secondDest.getOutput()).not.toContain('first');
    });

    it('redacts Telegram bot tokens, Bearer tokens, and env secrets inside serialized errors', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({
            destination: stream,
            env: {
                SUPERCELL_TOKEN: 'ci-dummy-supercell-token',
                TELEGRAM_TOKEN: '123456:ci-dummy-telegram-token',
            },
        });

        const err = new Error(
            "Network request for 'https://api.telegram.org/bot123456:ci-dummy-telegram-token/getUpdates' failed (Authorization: Bearer ci-dummy-supercell-token)",
        );
        logger.error({ err }, 'Telegram getUpdates request failed');

        const output = getOutput();
        expect(output).not.toContain('123456:ci-dummy-telegram-token');
        expect(output).not.toContain('ci-dummy-supercell-token');
        expect(output).toContain('bot[Redacted]');
        expect(output).toContain('Bearer [Redacted]');
    });

    it('sanitizes secrets in msg across plain, structured, printf-interpolated, and Error-first logs', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({
            destination: stream,
            env: {
                SUPERCELL_TOKEN: 'raw-supercell-secret-111',
                TELEGRAM_TOKEN: '987654:raw-telegram-secret-222',
            },
        });

        logger.error(
            'Plain msg failed: https://api.telegram.org/bot987654:raw-telegram-secret-222/sendMessage raw-supercell-secret-111',
        );
        logger.warn(
            { notificationId: 42 },
            'Structured msg failed: https://api.telegram.org/bot987654%3Araw-telegram-secret-222/getMe Bearer inline-bearer-999',
        );
        logger.info('Formatted header: Bearer %s', 'printf-secret-token-777');
        logger.error(
            new Error('Direct error with raw-supercell-secret-111 and bot111222%3Aabc_XYZ'),
        );
        logger.error({ err: new Error('Implicit msg error with Bearer implicit-bearer-555') });

        const output = getOutput();
        expect(output).not.toContain('raw-supercell-secret-111');
        expect(output).not.toContain('raw-telegram-secret-222');
        expect(output).not.toContain('inline-bearer-999');
        expect(output).not.toContain('printf-secret-token-777');
        expect(output).not.toContain('abc_XYZ');
        expect(output).not.toContain('implicit-bearer-555');

        const entries = output
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(entries).toHaveLength(5);
        expect(entries[0]?.msg).toBe(
            'Plain msg failed: https://api.telegram.org/bot[Redacted]/sendMessage [Redacted]',
        );
        expect(entries[1]?.msg).toBe(
            'Structured msg failed: https://api.telegram.org/bot[Redacted]/getMe Bearer [Redacted]',
        );
        expect(entries[2]?.msg).toBe('Formatted header: Bearer [Redacted]');
        expect(entries[3]?.msg).toBe('Direct error with [Redacted] and bot[Redacted]');
        expect(entries[4]?.msg).toBe('Implicit msg error with Bearer [Redacted]');
    });

    it('sanitizes arbitrary string fields, arrays, nested errors, and preserves Date values', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({
            destination: stream,
            env: {
                SUPERCELL_TOKEN: 'sc-arbitrary-secret-333',
                TELEGRAM_TOKEN: '222333:tg-arbitrary-secret-444',
            },
        });
        const timestamp = new Date('2026-01-02T03:04:05.000Z');

        logger.error(
            {
                deliveryError: 'bot222333%3atg-arbitrary-secret-444 failed',
                originalError: 'Authorization: Bearer custom-token-abc',
                errorMsg: 'raw sc-arbitrary-secret-333 leaked',
                details: ['222333%3Atg-arbitrary-secret-444', 'ok'],
                nestedErr: new Error('nested sc-arbitrary-secret-333'),
                timestamp,
            },
            'Arbitrary fields check',
        );

        const output = getOutput();
        expect(output).not.toContain('sc-arbitrary-secret-333');
        expect(output).not.toContain('tg-arbitrary-secret-444');
        expect(output).not.toContain('custom-token-abc');

        const parsed = JSON.parse(output.trim()) as Record<string, unknown>;
        expect(parsed.deliveryError).toBe('bot[Redacted] failed');
        expect(parsed.originalError).toBe('Authorization: Bearer [Redacted]');
        expect(parsed.errorMsg).toBe('raw [Redacted] leaked');
        expect(parsed.details).toEqual(['[Redacted]', 'ok']);
        expect((parsed.nestedErr as Record<string, unknown>).message).toBe('nested [Redacted]');
        expect(parsed.timestamp).toBe('2026-01-02T03:04:05.000Z');
    });

    it('returns [MaxDepth] instead of raw objects beyond depth 5 in both errors and arbitrary fields', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({
            destination: stream,
            env: {
                SUPERCELL_TOKEN: 'deep-supercell-secret-555',
            },
        });

        const deepPayload = {
            l1: {
                l2: {
                    l3: {
                        l4: {
                            l5: {
                                secret: 'deep-supercell-secret-555',
                                authorization: 'Bearer deep-bearer-secret-666',
                            },
                        },
                    },
                },
            },
        };
        const deepError = Object.assign(new Error('Deep error'), {
            cause: {
                cause: {
                    cause: {
                        cause: {
                            headers: {
                                Authorization: 'Bearer deep-err-bearer-777',
                                raw: 'deep-supercell-secret-555',
                            },
                        },
                    },
                },
            },
        });

        logger.info({ deepPayload }, 'Deep payload');
        logger.error({ err: deepError }, 'Deep error');

        const output = getOutput();
        expect(output).not.toContain('deep-supercell-secret-555');
        expect(output).not.toContain('deep-bearer-secret-666');
        expect(output).not.toContain('deep-err-bearer-777');
        expect(output).toContain('[MaxDepth]');

        const [payloadEntry, errorEntry] = output
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        const l4 = (
            (
                (
                    (payloadEntry?.deepPayload as Record<string, unknown>).l1 as Record<
                        string,
                        unknown
                    >
                ).l2 as Record<string, unknown>
            ).l3 as Record<string, unknown>
        ).l4;
        expect(l4).toBe('[MaxDepth]');

        const errCause4 = (
            (
                ((errorEntry?.err as Record<string, unknown>).cause as Record<string, unknown>)
                    .cause as Record<string, unknown>
            ).cause as Record<string, unknown>
        ).cause as Record<string, unknown>;
        expect(errCause4.headers).toBe('[MaxDepth]');
    });

    it('redacts Authorization case-insensitively at top level, headers, *.headers.*, and inside errors', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({ destination: stream, env: {} });

        const httpError = Object.assign(new Error('HTTP 403'), {
            headers: {
                Authorization: 'raw-err-header-secret-1',
            },
            request: {
                headers: {
                    AUTHORIZATION: 'raw-err-req-header-secret-2',
                },
            },
        });

        logger.info(
            {
                Authorization: 'raw-top-secret-1',
                AUTHORIZATION: 'raw-top-secret-2',
                AuThOrIzAtIoN: 'raw-top-secret-3',
                token: 'raw-token-secret-4',
                headers: {
                    Authorization: 'raw-header-secret-5',
                    authorization: 'raw-header-secret-6',
                },
                req: {
                    headers: {
                        Authorization: 'raw-req-header-secret-7',
                        AUTHORIZATION: 'raw-req-header-secret-8',
                    },
                },
                err: httpError,
            },
            'Case-insensitive Authorization check',
        );

        const output = getOutput();
        for (const secret of [
            'raw-err-header-secret-1',
            'raw-err-req-header-secret-2',
            'raw-top-secret-1',
            'raw-top-secret-2',
            'raw-top-secret-3',
            'raw-token-secret-4',
            'raw-header-secret-5',
            'raw-header-secret-6',
            'raw-req-header-secret-7',
            'raw-req-header-secret-8',
        ]) {
            expect(output).not.toContain(secret);
        }

        const parsed = JSON.parse(output.trim()) as Record<string, unknown>;
        expect(parsed.Authorization).toBe('[Redacted]');
        expect(parsed.AUTHORIZATION).toBe('[Redacted]');
        expect(parsed.AuThOrIzAtIoN).toBe('[Redacted]');
        expect(parsed.token).toBe('[Redacted]');
        expect((parsed.headers as Record<string, unknown>).Authorization).toBe('[Redacted]');
        expect(
            ((parsed.req as Record<string, unknown>).headers as Record<string, unknown>)
                .Authorization,
        ).toBe('[Redacted]');
        expect(
            ((parsed.err as Record<string, unknown>).headers as Record<string, unknown>)
                .Authorization,
        ).toBe('[Redacted]');
    });

    it('handles circular references safely while sanitizing remaining fields', () => {
        const { stream, getOutput } = createMemoryStream();
        const logger = createLogger({ destination: stream, env: {} });

        const cyclic: Record<string, unknown> = {
            note: 'Bearer cyclic-secret-123',
        };
        cyclic.self = cyclic;

        logger.info({ cyclic }, 'Circular object');

        const output = getOutput();
        expect(output).not.toContain('cyclic-secret-123');
        const parsed = JSON.parse(output.trim()) as Record<string, unknown>;
        const loggedCyclic = parsed.cyclic as Record<string, unknown>;
        expect(loggedCyclic.note).toBe('Bearer [Redacted]');
        expect(loggedCyclic.self).toBe('[Circular]');
    });
});

describe('sanitizeSecretString and describeError', () => {
    const originalSupercell = process.env.SUPERCELL_TOKEN;
    const originalTelegram = process.env.TELEGRAM_TOKEN;

    afterEach(() => {
        if (originalSupercell === undefined) {
            Reflect.deleteProperty(process.env, 'SUPERCELL_TOKEN');
        } else {
            process.env.SUPERCELL_TOKEN = originalSupercell;
        }
        if (originalTelegram === undefined) {
            Reflect.deleteProperty(process.env, 'TELEGRAM_TOKEN');
        } else {
            process.env.TELEGRAM_TOKEN = originalTelegram;
        }
    });

    it('redacts Telegram URL tokens with : and %3A/%3a, Bearer tokens, and env secrets', () => {
        process.env.SUPERCELL_TOKEN = 'env-sc-token-9999';
        process.env.TELEGRAM_TOKEN = '123456:env-tg-token-8888';

        const input = [
            'https://api.telegram.org/bot123456:env-tg-token-8888/sendMessage',
            'https://api.telegram.org/bot123456%3Aenv-tg-token-8888/getUpdates',
            'https://api.telegram.org/bot999999%3aother_token-1/getMe',
            'Authorization: Bearer bearer-secret-7777',
            'raw=env-sc-token-9999',
            'encoded=123456%3Aenv-tg-token-8888',
        ].join(' | ');

        const sanitized = sanitizeSecretString(input);
        expect(sanitized).not.toContain('env-tg-token-8888');
        expect(sanitized).not.toContain('other_token-1');
        expect(sanitized).not.toContain('bearer-secret-7777');
        expect(sanitized).not.toContain('env-sc-token-9999');
        expect(sanitized).toBe(
            [
                'https://api.telegram.org/bot[Redacted]/sendMessage',
                'https://api.telegram.org/bot[Redacted]/getUpdates',
                'https://api.telegram.org/bot[Redacted]/getMe',
                'Authorization: Bearer [Redacted]',
                'raw=[Redacted]',
                'encoded=[Redacted]',
            ].join(' | '),
        );
    });

    it('sanitizes Error and non-Error values in describeError', () => {
        const errText = describeError(
            new Error('Failed calling https://api.telegram.org/bot555555%3Asecret_xyz/sendMessage'),
            ['explicit-secret-123'],
        );
        expect(errText).toBe('Failed calling https://api.telegram.org/bot[Redacted]/sendMessage');

        const nonErrText = describeError('raw explicit-secret-123 and Bearer abcdef', [
            'explicit-secret-123',
        ]);
        expect(nonErrText).toBe('raw [Redacted] and Bearer [Redacted]');
    });
});

describe('secret sanitization at error boundaries', () => {
    function createRawSpyLogger(): {
        logger: Logger;
        records: { level: string; obj: unknown; msg: string | undefined }[];
    } {
        const records: { level: string; obj: unknown; msg: string | undefined }[] = [];
        const push = (level: string) => (obj: unknown, msg?: string) => {
            records.push({ level, obj, msg });
        };
        const logger = {
            fatal: push('fatal'),
            error: push('error'),
            warn: push('warn'),
            info: push('info'),
            debug: push('debug'),
            trace: push('trace'),
            flush: () => undefined,
        } as unknown as Logger;
        return { logger, records };
    }

    it('sanitizes msg, last_error, and deliveryError in NotificationWorker', async () => {
        const secretUrl = 'https://api.telegram.org/bot123456%3Aworker-secret-token/sendMessage';
        const notification: PendingNotification = {
            id: 101,
            chatId: -1001,
            messageThreadId: 0,
            messageText: 'Hello',
            eventType: 'PlayerJoinedClanEvent',
            eventId: 'evt-1',
            partIndex: 1,
            partCount: 1,
            attempts: 0,
            expiresAt: null,
        };

        const markAsFailed = vi.fn();
        const reschedule = vi.fn();
        const notificationRepo = {
            recoverAllSending: vi.fn(() => ({ requeued: 0, cancelled: 0 })),
            recoverStaleSending: vi.fn(() => ({ requeued: 0, cancelled: 0 })),
            cancelExpiredPending: vi.fn(() => 0),
            cancelSupersededSyncOutagePairs: vi.fn(() => ({
                cancelledFailures: 0,
                cancelledFailureDestinations: 0,
                cancelledRecoveries: 0,
            })),
            getPending: vi
                .fn()
                .mockReturnValueOnce([notification])
                .mockReturnValueOnce([notification])
                .mockReturnValue([]),
            claimForSending: vi.fn(() => true),
            markAsFailed,
            reschedule,
            cancelSendingIfSubscriptionInactive: vi.fn(() => false),
            cancelSendingIfExpired: vi.fn(() => false),
        } as unknown as NotificationRepo;

        const { logger, records } = createRawSpyLogger();
        const worker = new NotificationWorker({
            notificationRepo,
            telegramGateway: {
                sendMessage: () => Promise.reject(new Error(`Request to ${secretUrl} failed`)),
            },
            retryPolicy: new RetryPolicy({
                maxAttempts: 1,
                initialDelayMs: 1_000,
                maxDelayMs: 1_000,
                backoffStrategy: 'linear',
            }),
            clock: new FakeClock(1_700_000_000_000),
            logger,
        });

        await worker.processPending();

        expect(markAsFailed).toHaveBeenCalledTimes(1);
        const persistedLastError = String(markAsFailed.mock.calls[0]?.[1]);
        expect(persistedLastError).not.toContain('worker-secret-token');
        expect(persistedLastError).toContain('bot[Redacted]');

        const serializedLogs = JSON.stringify(records);
        expect(serializedLogs).not.toContain('worker-secret-token');
        expect(serializedLogs).toContain('bot[Redacted]');

        // Also verify deliveryError in catch path when DB update fails
        markAsFailed.mockImplementationOnce(() => {
            throw new Error('SQLITE_BUSY');
        });
        records.length = 0;

        await worker.processPending();

        const dbFailureRecord = records.find((r) =>
            r.msg?.includes('Failed to update notification'),
        );
        expect(dbFailureRecord).toBeDefined();
        const deliveryError = (dbFailureRecord?.obj as Record<string, unknown>).deliveryError;
        expect(String(deliveryError)).not.toContain('worker-secret-token');
        expect(String(deliveryError)).toContain('bot[Redacted]');
    });

    it('sanitizes last_error, msg, and originalError in DomainEventWorker', () => {
        const destination: PendingDomainEventDestination = {
            destinationId: 77,
            domainEventId: 12,
            clanTag: '#2PP',
            eventType: 'PlayerJoinedClanEvent',
            eventId: 'evt-77',
            payload: '{}',
            payloadVersion: 1,
            chatId: -1001,
            messageThreadId: 0,
            category: 'roster',
            subscriptionId: 1,
            attempts: 0,
        };

        const reschedule = vi.fn();
        const domainEventsRepo = {
            getPendingDestinations: vi.fn(() => [destination]),
            markMaterialized: vi.fn(() => true),
            reschedule,
        } as unknown as DomainEventsRepo;

        const transactionManager = {
            retryInTransaction: <T>(fn: () => T): T => fn(),
        } as unknown as TransactionManager;

        const { logger, records } = createRawSpyLogger();
        const worker = new DomainEventWorker({
            domainEventsRepo,
            transactionManager,
            deserializer: {
                deserialize: () => {
                    throw new Error('Bad payload with Authorization: Bearer dew-secret-token-99');
                },
            },
            materializer: {
                materialize: vi.fn(),
            },
            clock: new FakeClock(1_700_000_000_000),
            logger,
        });

        worker.processPending();

        expect(reschedule).toHaveBeenCalledTimes(1);
        const persistedLastError = String(reschedule.mock.calls[0]?.[2]);
        expect(persistedLastError).not.toContain('dew-secret-token-99');
        expect(persistedLastError).toContain('Bearer [Redacted]');
        expect(JSON.stringify(records)).not.toContain('dew-secret-token-99');

        // Also verify originalError + msg when reschedule throws
        reschedule.mockImplementationOnce(() => {
            throw new Error('DB locked');
        });
        records.length = 0;

        worker.processPending();

        const rescheduleFailRecord = records.find((r) =>
            r.msg?.includes('Failed to reschedule destination'),
        );
        expect(rescheduleFailRecord).toBeDefined();
        expect(rescheduleFailRecord?.msg).not.toContain('dew-secret-token-99');
        expect(rescheduleFailRecord?.msg).toContain('Bearer [Redacted]');
        const originalError = (rescheduleFailRecord?.obj as Record<string, unknown>).originalError;
        expect(String(originalError)).not.toContain('dew-secret-token-99');
        expect(String(originalError)).toContain('Bearer [Redacted]');
    });

    it('sanitizes SyncFailureEvent.errorMsg and log errorMsg in ClanManager without changing payload shape', async () => {
        const recordedEvents: ApplicationEvent[] = [];
        const clock = new FakeClock(1_700_000_000_000);
        const abortController = new AbortController();

        let called = false;
        const service: SyncService = {
            getServiceName: () => 'ClanInfoService',
            updateData: () => {
                if (!called) {
                    called = true;
                    return Promise.resolve(
                        createSyncError(
                            'ClanInfoService',
                            '#2PP',
                            'CoC request failed with Bearer coc-secret-token-888 and bot123456%3Atg-leak',
                        ),
                    );
                }
                abortController.abort();
                return Promise.resolve(createSyncError('ClanInfoService', '#2PP', 'aborted'));
            },
        };

        const { logger, records } = createRawSpyLogger();
        const manager = new ClanManager(
            [service],
            {
                getTrackedClans: () => {
                    if (called) {
                        abortController.abort();
                        return [];
                    }
                    return ['#2PP'];
                },
            },
            {
                recordFailure: () => ({ id: 5, failureCount: 1 }),
                getOpenOutageId: () => null,
                markRecovered: vi.fn(),
                deleteRecoveredBefore: () => 0,
            } as unknown as SyncOutageRepo,
            {
                retryInTransaction: <T>(fn: () => T): T => fn(),
            } as unknown as TransactionManager,
            {
                recordAll: (events: readonly ApplicationEvent[]) => {
                    recordedEvents.push(...events);
                },
            } as unknown as DomainEventRecorder,
            {
                retryPolicy: new RetryPolicy({
                    maxAttempts: 1,
                    initialDelayMs: 100,
                    maxDelayMs: 100,
                    backoffStrategy: 'linear',
                }),
                clock,
                cycleIntervalMs: 0,
                logger,
            },
        );

        await manager.syncAll(abortController.signal);

        expect(recordedEvents).toHaveLength(1);
        expect(recordedEvents[0]).toEqual({
            type: APPLICATION_EVENT_TYPES.syncFailure,
            clanTag: '#2PP',
            serviceName: 'ClanInfoService',
            errorMsg: 'CoC request failed with Bearer [Redacted] and bot[Redacted]',
            attempts: 1,
            outageId: 5,
        });

        const failLog = records.find((r) =>
            r.msg?.includes('Service completely failed after max attempts'),
        );
        expect(failLog).toBeDefined();
        expect((failLog?.obj as Record<string, unknown>).errorMsg).toBe(
            'CoC request failed with Bearer [Redacted] and bot[Redacted]',
        );
    });

    it('sanitizes failure error descriptions in ShutdownCoordinator msg', async () => {
        const { logger, records } = createRawSpyLogger();
        const coordinator = new ShutdownCoordinator({
            clock: new FakeClock(1_700_000_000_000),
            logger,
        });

        coordinator.addStopAction('telegramBot', () => {
            throw new Error(
                'Stop failed: https://api.telegram.org/bot654321%3Ashutdown-secret/close Bearer shutdown-bearer',
            );
        });

        const result = await coordinator.shutdown();

        expect(result.failedComponents).toEqual(['stop:telegramBot']);
        const failRecord = records.find((r) =>
            r.msg?.includes('[Shutdown] stop:telegramBot failed'),
        );
        expect(failRecord).toBeDefined();
        expect(failRecord?.msg).not.toContain('shutdown-secret');
        expect(failRecord?.msg).not.toContain('shutdown-bearer');
        expect(failRecord?.msg).toBe(
            '[Shutdown] stop:telegramBot failed: Stop failed: https://api.telegram.org/bot[Redacted]/close Bearer [Redacted]',
        );
    });
});
