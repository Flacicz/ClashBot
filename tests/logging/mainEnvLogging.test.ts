import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { EXIT_FAILURE, EXIT_OK, main } from '../../src/main.js';
import type { Application } from '../../src/app/application.js';

const MANAGED_ENV_KEYS = ['SUPERCELL_TOKEN', 'TELEGRAM_TOKEN', 'LOG_LEVEL', 'LOG_FORMAT'] as const;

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

function writeMinimalConfig(dir: string): string {
    const configPath = path.join(dir, 'config.json');
    const config = {
        api: {
            use_tunnel: false,
            tunnel_base_url: 'https://127.0.0.1:8080/v1',
            base_url: 'https://api.clashofclans.com/v1',
        },
        database: {
            path: path.join(dir, 'test.sqlite'),
            migrations_path: path.join(dir, 'migrations'),
            snapshot_retention_days: 90,
        },
        telegram: {
            attack_guides_path: path.join(dir, 'guides.json'),
        },
        limits: {
            max_tracked_clans: 20,
        },
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    return configPath;
}

describe('main() .env loading order for logging and secret redaction', () => {
    const tempDirs: string[] = [];
    const savedEnv = new Map<string, string | undefined>();

    function snapshotAndClearEnv(): void {
        for (const key of MANAGED_ENV_KEYS) {
            if (!savedEnv.has(key)) {
                savedEnv.set(key, process.env[key]);
            }
            Reflect.deleteProperty(process.env, key);
        }
    }

    function createTempFixtureDir(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clashbot-main-env-'));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        for (const [key, value] of savedEnv.entries()) {
            if (value === undefined) {
                Reflect.deleteProperty(process.env, key);
            } else {
                process.env[key] = value;
            }
        }
        savedEnv.clear();

        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir !== undefined) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    it('loads .env before creating the main logger so LOG_LEVEL and raw .env tokens are redacted', async () => {
        snapshotAndClearEnv();
        const dir = createTempFixtureDir();
        const configPath = writeMinimalConfig(dir);

        const rawSupercellToken = 'dotenv-raw-supercell-secret-9988';
        const rawTelegramToken = '777888:dotenv-raw-telegram-secret-1122';
        fs.writeFileSync(
            path.join(dir, '.env'),
            [
                `SUPERCELL_TOKEN=${rawSupercellToken}`,
                `TELEGRAM_TOKEN=${rawTelegramToken}`,
                'LOG_LEVEL=debug',
                'LOG_FORMAT=json',
            ].join('\n'),
            'utf8',
        );

        const { stream, getOutput } = createMemoryStream();

        const exitCode = await main([configPath], {
            loggerOptions: { destination: stream },
            createApplication: (_config, options) => {
                options.logger.debug(
                    {
                        detail: `raw sc=${rawSupercellToken}`,
                        other: `raw tg=${rawTelegramToken}`,
                    },
                    `Debug check with ${rawSupercellToken} and ${rawTelegramToken}`,
                );
                options.logger.error(
                    {
                        err: new Error(
                            `Failure carrying ${rawSupercellToken} and ${rawTelegramToken}`,
                        ),
                    },
                    `Error message leaking ${rawSupercellToken}`,
                );

                return Promise.resolve({
                    start: () => {
                        options.coordinator?.requestShutdown('test-complete');
                    },
                } as unknown as Application);
            },
        });

        expect(exitCode).toBe(EXIT_OK);

        const output = getOutput();
        expect(output).not.toContain(rawSupercellToken);
        expect(output).not.toContain(rawTelegramToken);

        const lines = output
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>);

        const debugEntry = lines.find((entry) => entry.level === 20);
        expect(debugEntry).toBeDefined();
        expect(debugEntry?.msg).toBe('Debug check with [Redacted] and [Redacted]');
        expect(debugEntry?.detail).toBe('raw sc=[Redacted]');
        expect(debugEntry?.other).toBe('raw tg=[Redacted]');

        const errorEntry = lines.find((entry) => entry.level === 50);
        expect(errorEntry).toBeDefined();
        expect(errorEntry?.msg).toBe('Error message leaking [Redacted]');
    });

    it('applies LOG_FORMAT=pretty from .env when creating the main logger', async () => {
        snapshotAndClearEnv();
        const dir = createTempFixtureDir();
        const configPath = writeMinimalConfig(dir);

        const rawSupercellToken = 'pretty-supercell-secret-4455';
        const rawTelegramToken = '333444:pretty-telegram-secret-6677';
        fs.writeFileSync(
            path.join(dir, '.env'),
            [
                `SUPERCELL_TOKEN=${rawSupercellToken}`,
                `TELEGRAM_TOKEN=${rawTelegramToken}`,
                'LOG_LEVEL=info',
                'LOG_FORMAT=pretty',
            ].join('\n'),
            'utf8',
        );

        const { stream, getOutput } = createMemoryStream();

        const exitCode = await main([configPath], {
            loggerOptions: { destination: stream },
            createApplication: (_config, options) => {
                options.logger.info(`Pretty log with ${rawSupercellToken}`);
                return Promise.resolve({
                    start: () => {
                        options.coordinator?.requestShutdown('test-complete');
                    },
                } as unknown as Application);
            },
        });

        expect(exitCode).toBe(EXIT_OK);

        const output = getOutput();
        expect(output).toContain('INFO');
        expect(output).toContain('Pretty log with [Redacted]');
        expect(output).not.toContain(rawSupercellToken);
        expect(output).not.toContain(rawTelegramToken);
        expect(() => {
            JSON.parse(output.trim().split('\n')[0] ?? '');
        }).toThrow();
    });

    it('still redacts .env tokens if startup fails after .env is loaded', async () => {
        snapshotAndClearEnv();
        const dir = createTempFixtureDir();
        const configPath = writeMinimalConfig(dir);

        const rawSupercellToken = 'startup-fail-supercell-secret-8899';
        const rawTelegramToken = '555666:startup-fail-telegram-secret-0011';
        fs.writeFileSync(
            path.join(dir, '.env'),
            [
                `SUPERCELL_TOKEN=${rawSupercellToken}`,
                `TELEGRAM_TOKEN=${rawTelegramToken}`,
                'LOG_LEVEL=info',
                'LOG_FORMAT=json',
            ].join('\n'),
            'utf8',
        );

        const { stream, getOutput } = createMemoryStream();

        const exitCode = await main([configPath], {
            loggerOptions: { destination: stream },
            createApplication: () =>
                Promise.reject(
                    new Error(
                        `Startup exploded with ${rawSupercellToken} and https://api.telegram.org/bot${encodeURIComponent(rawTelegramToken)}/getMe`,
                    ),
                ),
        });

        expect(exitCode).toBe(EXIT_FAILURE);

        const output = getOutput();
        expect(output).toContain('[Main] Application startup failed');
        expect(output).not.toContain(rawSupercellToken);
        expect(output).not.toContain(rawTelegramToken);
        expect(output).not.toContain(encodeURIComponent(rawTelegramToken));
        expect(output).toContain('bot[Redacted]');
    });

    it('creates the fallback startup-error logger after .env is loaded when config parsing fails', async () => {
        snapshotAndClearEnv();
        const dir = createTempFixtureDir();
        const rawSupercellToken = 'invalid-config-secret-12345';
        fs.writeFileSync(
            path.join(dir, '.env'),
            [
                `SUPERCELL_TOKEN=${rawSupercellToken}`,
                'TELEGRAM_TOKEN=111222:invalid-config-tg-secret',
                'LOG_FORMAT=pretty',
            ].join('\n'),
            'utf8',
        );
        const badConfigPath = path.join(dir, `bad-${rawSupercellToken}.json`);
        fs.writeFileSync(badConfigPath, '{ not valid json', 'utf8');

        const { stream, getOutput } = createMemoryStream();
        const exitCode = await main([badConfigPath], {
            loggerOptions: { destination: stream },
        });

        expect(exitCode).toBe(EXIT_FAILURE);

        const output = getOutput();
        expect(output).toContain('FATAL');
        expect(output).toContain('[Main] Application startup failed');
        expect(output).not.toContain(rawSupercellToken);
        expect(output).toContain('[Redacted]');
    });
});
