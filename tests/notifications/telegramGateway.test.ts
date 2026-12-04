import { Api, GrammyError, HttpError } from 'grammy';
import type { ApiResponse } from 'grammy/types';
import { afterEach, describe, expect, it } from 'vitest';

import { AbortError, ConfigError, isAbortError } from '../../src/common/errors.js';
import {
    GrammyTelegramGateway,
    type TelegramDeliveryError,
    TelegramGateway,
    classifyTelegramError,
    isTelegramDeliveryError,
} from '../../src/notifications/index.js';
import { type LoopbackServer, startLoopbackServer } from '../api/helpers/loopbackServer.js';

interface RecordedApiCall {
    readonly method: string;
    readonly payload: Record<string, unknown>;
}

function createFakeApi(
    responder?: (method: string, payload: Record<string, unknown>) => Promise<ApiResponse<unknown>>,
): {
    readonly api: Api;
    readonly calls: RecordedApiCall[];
} {
    const calls: RecordedApiCall[] = [];
    const api = new Api('test-token');

    api.config.use(async (_prev, method, payload, signal) => {
        const record = payload as Record<string, unknown>;
        calls.push({ method, payload: { ...record } });

        if (signal?.aborted) {
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        if (responder !== undefined) {
            return (await responder(method, record)) as ApiResponse<never>;
        }

        return {
            ok: true,
            result: {
                message_id: 1,
                date: 1_700_000_000,
                chat: { id: Number(record.chat_id), type: 'private' },
                text: typeof record.text === 'string' ? record.text : '',
            },
        } as ApiResponse<never>;
    });

    return { api, calls };
}

describe('TelegramGateway', () => {
    const openServers: LoopbackServer[] = [];

    afterEach(async () => {
        while (openServers.length > 0) {
            await openServers.pop()?.close();
        }
    });

    it('sends HTML messages omitting message_thread_id when 0 and including it for forum topics (> 0)', async () => {
        const { api, calls } = createFakeApi();
        const gateway = new TelegramGateway(api);

        await gateway.sendMessage(-1001, '<b>General chat</b>');
        await gateway.sendMessage(-1001, '<b>Explicit zero</b>', 0);
        await gateway.sendMessage(-1001, '<b>Forum topic</b>', 42);

        expect(calls).toHaveLength(3);
        expect(calls[0]).toEqual({
            method: 'sendMessage',
            payload: {
                chat_id: -1001,
                text: '<b>General chat</b>',
                parse_mode: 'HTML',
            },
        });
        expect(calls[1]).toEqual({
            method: 'sendMessage',
            payload: {
                chat_id: -1001,
                text: '<b>Explicit zero</b>',
                parse_mode: 'HTML',
            },
        });
        expect('message_thread_id' in (calls[1]?.payload ?? {})).toBe(false);
        expect(calls[2]).toEqual({
            method: 'sendMessage',
            payload: {
                chat_id: -1001,
                text: '<b>Forum topic</b>',
                parse_mode: 'HTML',
                message_thread_id: 42,
            },
        });
    });

    it('validates bot token and timeoutSeconds when constructing GrammyTelegramGateway', () => {
        expect(() => new TelegramGateway('')).toThrow(ConfigError);
        expect(() => new TelegramGateway('   ')).toThrow(ConfigError);
        expect(() => new TelegramGateway({ token: '' })).toThrow(ConfigError);
        expect(() => new TelegramGateway('valid-token', { timeoutSeconds: 0 })).toThrow(RangeError);
        expect(
            () => new TelegramGateway({ telegramToken: 'valid-token', timeoutSeconds: -5 }),
        ).toThrow(RangeError);

        const gateway = new TelegramGateway({
            telegramToken: 'valid-token',
            timeoutSeconds: 15,
            client: { apiRoot: 'http://127.0.0.1:9999///' },
        });
        expect(gateway).toBeInstanceOf(GrammyTelegramGateway);
        expect(gateway.api.config.installedTransformers()).toHaveLength(0);
    });

    it('classifies 429 Too Many Requests with retry_after immediately without sleeping in client', async () => {
        const server = await startLoopbackServer((_req, res) => {
            res.statusCode = 429;
            res.setHeader('content-type', 'application/json');
            res.end(
                JSON.stringify({
                    ok: false,
                    parameters: { retry_after: 60 },
                }),
            );
        });
        openServers.push(server);

        const gateway = new TelegramGateway('test-token', {
            apiRoot: server.baseUrl,
        });

        const startedAt = Date.now();
        let caught: unknown;
        try {
            await gateway.sendMessage(-1001, 'Rate limited message', 7);
        } catch (error: unknown) {
            caught = error;
        }
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(1_500);
        expect(server.requests).toHaveLength(1);
        expect(isTelegramDeliveryError(caught)).toBe(true);
        const deliveryError = caught as TelegramDeliveryError;
        expect(deliveryError.kind).toBe('rate_limit');
        expect(deliveryError.statusCode).toBe(429);
        expect(deliveryError.retryable).toBe(true);
        expect(deliveryError.retryAfterSeconds).toBe(60);
    });

    it('handles 429 with invalid JSON response by classifying as rate_limit without retryAfterSeconds', async () => {
        const server = await startLoopbackServer((_req, res) => {
            res.statusCode = 429;
            res.setHeader('content-type', 'text/plain');
            res.end('Too Many Requests - non-json');
        });
        openServers.push(server);

        const gateway = new TelegramGateway('test-token', {
            apiRoot: server.baseUrl,
        });

        let caught: unknown;
        try {
            await gateway.sendMessage(-1001, 'Test');
        } catch (error: unknown) {
            caught = error;
        }

        expect(isTelegramDeliveryError(caught)).toBe(true);
        const deliveryError = caught as TelegramDeliveryError;
        expect(deliveryError.kind).toBe('rate_limit');
        expect(deliveryError.statusCode).toBe(429);
        expect(deliveryError.retryable).toBe(true);
        expect(deliveryError.retryAfterSeconds).toBeUndefined();
    });

    it('classifies 5xx server errors and plain-text 502 responses as transient and retryable', async () => {
        let requestIndex = 0;
        const server = await startLoopbackServer((_req, res) => {
            requestIndex += 1;
            if (requestIndex === 1) {
                res.statusCode = 500;
                res.setHeader('content-type', 'application/json');
                res.end(
                    JSON.stringify({
                        ok: false,
                        error_code: 500,
                        description: 'Internal Server Error',
                    }),
                );
                return;
            }

            res.statusCode = 502;
            res.setHeader('content-type', 'text/plain');
            res.end('Bad Gateway');
        });
        openServers.push(server);

        const gateway = new TelegramGateway('test-token', {
            apiRoot: server.baseUrl,
        });

        for (const expectedStatus of [500, 502]) {
            let caught: unknown;
            try {
                await gateway.sendMessage(-1001, 'Server error test');
            } catch (error: unknown) {
                caught = error;
            }

            expect(isTelegramDeliveryError(caught)).toBe(true);
            const deliveryError = caught as TelegramDeliveryError;
            expect(deliveryError.kind).toBe('transient');
            expect(deliveryError.statusCode).toBe(expectedStatus);
            expect(deliveryError.retryable).toBe(true);
        }
    });

    it('classifies 400, 403, and 404 responses as permanent and non-retryable', async () => {
        const statuses = [400, 403, 404];
        let index = 0;

        const server = await startLoopbackServer((_req, res) => {
            const status = statuses[index] ?? 400;
            index += 1;
            res.statusCode = status;
            res.setHeader('content-type', 'application/json');
            res.end(
                JSON.stringify({
                    ok: false,
                    error_code: status,
                    description: `Telegram error ${String(status)}`,
                }),
            );
        });
        openServers.push(server);

        const gateway = new TelegramGateway('test-token', {
            apiRoot: server.baseUrl,
        });

        for (const expectedStatus of statuses) {
            let caught: unknown;
            try {
                await gateway.sendMessage(-1001, 'Permanent failure test');
            } catch (error: unknown) {
                caught = error;
            }

            expect(isTelegramDeliveryError(caught)).toBe(true);
            const deliveryError = caught as TelegramDeliveryError;
            expect(deliveryError.kind).toBe('permanent');
            expect(deliveryError.statusCode).toBe(expectedStatus);
            expect(deliveryError.retryable).toBe(false);
        }
    });

    it('aborts pre-aborted and in-flight HTTP requests via AbortSignal and throws AbortError', async () => {
        let resolveRequestReceived!: () => void;
        const requestReceived = new Promise<void>((resolve) => {
            resolveRequestReceived = resolve;
        });

        const server = await startLoopbackServer(() => {
            resolveRequestReceived();
            // Keep connection open until client aborts
        });
        openServers.push(server);

        const gateway = new TelegramGateway('test-token', {
            apiRoot: server.baseUrl,
        });

        // Pre-aborted signal does not send an HTTP request
        const preAborted = new AbortController();
        preAborted.abort(new AbortError('Already aborted'));
        await expect(
            gateway.sendMessage(-1001, 'Should not send', 0, preAborted.signal),
        ).rejects.toThrow(AbortError);
        expect(server.requests).toHaveLength(0);

        // In-flight request aborted mid-request
        const inFlight = new AbortController();
        const sendPromise = gateway.sendMessage(-1001, 'In-flight', 5, inFlight.signal);

        await requestReceived;
        const abortStart = Date.now();
        inFlight.abort();

        let caught: unknown;
        try {
            await sendPromise;
        } catch (error: unknown) {
            caught = error;
        }

        expect(Date.now() - abortStart).toBeLessThan(1_500);
        expect(isAbortError(caught)).toBe(true);
        expect(caught).toBeInstanceOf(AbortError);
    });

    it('classifyTelegramError handles GrammyError, HttpError, AbortError, and generic errors', () => {
        const rateLimitGrammy = new GrammyError(
            'Too Many Requests',
            {
                ok: false,
                error_code: 429,
                description: 'Too Many Requests: retry after 15',
                parameters: { retry_after: 15 },
            },
            'sendMessage',
            {},
        );
        expect(classifyTelegramError(rateLimitGrammy)).toEqual({
            kind: 'rate_limit',
            retryable: true,
            statusCode: 429,
            retryAfterSeconds: 15,
            message: rateLimitGrammy.message,
        });

        const forbiddenGrammy = new GrammyError(
            'Forbidden',
            {
                ok: false,
                error_code: 403,
                description: 'Forbidden: bot was blocked by the user',
            },
            'sendMessage',
            {},
        );
        expect(classifyTelegramError(forbiddenGrammy)).toEqual({
            kind: 'permanent',
            retryable: false,
            statusCode: 403,
            destinationUnavailableScope: 'chat',
            message: forbiddenGrammy.message,
        });

        const networkHttpError = new HttpError('Network failure', new Error('ECONNRESET'));
        expect(classifyTelegramError(networkHttpError)).toEqual({
            kind: 'transient',
            retryable: true,
            message: 'Network failure',
        });

        const abortedInner = new Error('The operation was aborted');
        abortedInner.name = 'AbortError';
        const abortedHttpError = new HttpError('Request aborted', abortedInner);
        // Without an aborted signal, transport AbortError is classified as transient (retryable)
        expect(classifyTelegramError(abortedHttpError)).toEqual({
            kind: 'transient',
            retryable: true,
            message: 'Request aborted',
        });

        const nonAbortedController = new AbortController();
        expect(classifyTelegramError(abortedHttpError, nonAbortedController.signal)).toEqual({
            kind: 'transient',
            retryable: true,
            message: 'Request aborted',
        });
        expect(
            classifyTelegramError(
                new AbortError('Foreign transport abort'),
                nonAbortedController.signal,
            ),
        ).toEqual({
            kind: 'transient',
            retryable: true,
            message: 'Foreign transport abort',
        });
        expect(
            classifyTelegramError(
                new DOMException('The operation was aborted', 'AbortError'),
                nonAbortedController.signal,
            ),
        ).toEqual({
            kind: 'transient',
            retryable: true,
            message: 'The operation was aborted',
        });

        // Once the caller's signal IS aborted, classification becomes 'aborted'
        nonAbortedController.abort();
        expect(classifyTelegramError(abortedHttpError, nonAbortedController.signal)).toEqual({
            kind: 'aborted',
            retryable: false,
            message: 'Request aborted',
        });
    });

    it('classifies transport AbortError as retryable transient when caller AbortSignal is not aborted, and succeeds on retry', async () => {
        let attempts = 0;
        const customFetch = (): Promise<Response> => {
            attempts += 1;
            if (attempts === 1) {
                return Promise.reject(new DOMException('Transport timed out', 'AbortError'));
            }
            return Promise.resolve(
                new Response(
                    JSON.stringify({
                        ok: true,
                        result: {
                            message_id: 42,
                            date: 1_700_000_000,
                            chat: { id: -1001, type: 'supergroup' },
                            text: 'Delivered on retry',
                        },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                ),
            );
        };

        const gateway = new TelegramGateway('test-token', {
            fetch: customFetch as never,
        });
        const callerController = new AbortController();

        // First attempt: transport throws AbortError while caller signal is still active -> transient TelegramDeliveryError
        let caught: unknown;
        try {
            await gateway.sendMessage(-1001, 'Retry test', 0, callerController.signal);
        } catch (error: unknown) {
            caught = error;
        }

        expect(isAbortError(caught)).toBe(false);
        expect(isTelegramDeliveryError(caught)).toBe(true);
        const deliveryError = caught as TelegramDeliveryError;
        expect(deliveryError.kind).toBe('transient');
        expect(deliveryError.retryable).toBe(true);

        // Second attempt with the same active signal succeeds
        await expect(
            gateway.sendMessage(-1001, 'Delivered on retry', 0, callerController.signal),
        ).resolves.toBeUndefined();
        expect(attempts).toBe(2);
    });

    it('classifies HTTP 400 parameters.migrate_to_chat_id as chat_migrated via loopback server and GrammyError', async () => {
        const server = await startLoopbackServer((_req, res) => {
            res.statusCode = 400;
            res.setHeader('content-type', 'application/json');
            res.end(
                JSON.stringify({
                    ok: false,
                    error_code: 400,
                    description: 'Bad Request: group chat was upgraded to a supergroup chat',
                    parameters: { migrate_to_chat_id: -1001234567890 },
                }),
            );
        });
        openServers.push(server);

        const gateway = new TelegramGateway('test-token', {
            apiRoot: server.baseUrl,
        });

        let caught: unknown;
        try {
            await gateway.sendMessage(-500, 'Migrating group');
        } catch (error: unknown) {
            caught = error;
        }

        expect(isTelegramDeliveryError(caught)).toBe(true);
        const deliveryError = caught as TelegramDeliveryError;
        expect(deliveryError.kind).toBe('chat_migrated');
        expect(deliveryError.statusCode).toBe(400);
        expect(deliveryError.retryable).toBe(false);
        expect(deliveryError.migrateToChatId).toBe(-1001234567890);
        expect(deliveryError.destinationUnavailableScope).toBeUndefined();

        const migratedGrammy = new GrammyError(
            'Bad Request',
            {
                ok: false,
                error_code: 400,
                description: 'Bad Request: group chat was upgraded to a supergroup chat',
                parameters: { migrate_to_chat_id: -1009876543210 },
            },
            'sendMessage',
            {},
        );
        expect(classifyTelegramError(migratedGrammy)).toEqual({
            kind: 'chat_migrated',
            retryable: false,
            statusCode: 400,
            migrateToChatId: -1009876543210,
            message: migratedGrammy.message,
        });
    });

    it('distinguishes chat-wide unavailability, forum topic unavailability, and non-destination 4xx errors', () => {
        const makeGrammy = (code: number, description: string): GrammyError =>
            new GrammyError(
                'Telegram API error',
                { ok: false, error_code: code, description },
                'sendMessage',
                {},
            );

        expect(
            classifyTelegramError(
                makeGrammy(403, 'Forbidden: bot was kicked from the supergroup chat'),
            ).destinationUnavailableScope,
        ).toBe('chat');
        expect(
            classifyTelegramError(makeGrammy(403, 'Forbidden: user is deactivated'))
                .destinationUnavailableScope,
        ).toBe('chat');
        expect(
            classifyTelegramError(makeGrammy(400, 'Bad Request: chat not found'))
                .destinationUnavailableScope,
        ).toBe('chat');
        expect(
            classifyTelegramError(makeGrammy(400, 'Bad Request: have no rights to send a message'))
                .destinationUnavailableScope,
        ).toBe('chat');
        expect(
            classifyTelegramError(makeGrammy(400, 'Bad Request: CHAT_WRITE_FORBIDDEN'))
                .destinationUnavailableScope,
        ).toBe('chat');

        expect(
            classifyTelegramError(makeGrammy(400, 'Bad Request: message thread not found'))
                .destinationUnavailableScope,
        ).toBe('destination');
        expect(
            classifyTelegramError(makeGrammy(400, 'Bad Request: TOPIC_DELETED'))
                .destinationUnavailableScope,
        ).toBe('destination');
        expect(
            classifyTelegramError(makeGrammy(400, 'Bad Request: TOPIC_CLOSED'))
                .destinationUnavailableScope,
        ).toBe('destination');

        // Formatting/payload/auth/method errors must NOT mark destination unavailable
        expect(
            classifyTelegramError(
                makeGrammy(400, "Bad Request: can't parse entities: Can't find end tag"),
            ).destinationUnavailableScope,
        ).toBeUndefined();
        expect(
            classifyTelegramError(makeGrammy(400, 'Bad Request: message is too long'))
                .destinationUnavailableScope,
        ).toBeUndefined();
        expect(
            classifyTelegramError(makeGrammy(401, 'Unauthorized')).destinationUnavailableScope,
        ).toBeUndefined();
        expect(
            classifyTelegramError(makeGrammy(404, 'Not Found')).destinationUnavailableScope,
        ).toBeUndefined();
    });
});
