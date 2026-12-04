import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ConfigError } from '../../src/common/errors.js';
import { isLoopbackHostname } from '../../src/config/configSchema.js';
import {
    DEFAULT_CONFIG_PATH,
    loadConfig,
    loadConfigFromArgs,
    loadDatabasePathFromConfig,
    loadDotEnv,
    parseDotEnv,
    resolveConfigPath,
} from '../../src/config/loadConfig.js';

const tempDirs: string[] = [];

function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clashbot-config-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

describe('resolveConfigPath', () => {
    it('uses the first CLI argument when provided', () => {
        expect(resolveConfigPath(['/app/config.json', '--extra'])).toBe('/app/config.json');
    });

    it('falls back to DEFAULT_CONFIG_PATH when no CLI argument is provided', () => {
        expect(resolveConfigPath([])).toBe(DEFAULT_CONFIG_PATH);
    });
});

describe('loadDotEnv', () => {
    it('loads KEY=VALUE pairs, ignores comments and empty lines, and preserves "=" in values', () => {
        const dir = createTempDir();
        const envPath = path.join(dir, '.env');
        fs.writeFileSync(
            envPath,
            [
                '# Comment line',
                '',
                'SUPERCELL_TOKEN=abc=def==',
                'TELEGRAM_TOKEN=12345:XYZ',
                '',
            ].join('\r\n'),
            'utf8',
        );

        const env: NodeJS.ProcessEnv = {};
        loadDotEnv(envPath, env);

        expect(env.SUPERCELL_TOKEN).toBe('abc=def==');
        expect(env.TELEGRAM_TOKEN).toBe('12345:XYZ');
    });

    it('does not overwrite already-defined environment variables', () => {
        const dir = createTempDir();
        const envPath = path.join(dir, '.env');
        fs.writeFileSync(
            envPath,
            'SUPERCELL_TOKEN=from-dotenv\nTELEGRAM_TOKEN=from-dotenv-tg\n',
            'utf8',
        );

        const env: NodeJS.ProcessEnv = {
            SUPERCELL_TOKEN: 'from-process-env',
        };
        loadDotEnv(envPath, env);

        expect(env.SUPERCELL_TOKEN).toBe('from-process-env');
        expect(env.TELEGRAM_TOKEN).toBe('from-dotenv-tg');
    });

    it('throws ConfigError on malformed .env lines', () => {
        const dir = createTempDir();
        const envPath = path.join(dir, '.env');
        fs.writeFileSync(envPath, 'SUPERCELL_TOKEN=ok\nINVALID_LINE_WITHOUT_EQUALS\n', 'utf8');

        expect(() => {
            loadDotEnv(envPath, {});
        }).toThrow(ConfigError);
    });

    it('throws ConfigError on line starting with "=" or whitespace before "="', () => {
        const dir = createTempDir();
        const envPath = path.join(dir, '.env');
        fs.writeFileSync(envPath, '=missing-key\n', 'utf8');

        expect(() => {
            loadDotEnv(envPath, {});
        }).toThrow(ConfigError);

        expect(() => {
            parseDotEnv('   =missing-key\n');
        }).toThrow(ConfigError);
    });
});

describe('parseDotEnv', () => {
    it('strips UTF-8 BOM at the beginning of content', () => {
        const entries = parseDotEnv(
            '\uFEFFSUPERCELL_TOKEN=sc-token\r\nTELEGRAM_TOKEN=tg-token\r\n',
        );
        expect(entries).toEqual([
            ['SUPERCELL_TOKEN', 'sc-token'],
            ['TELEGRAM_TOKEN', 'tg-token'],
        ]);

        const entriesWithLeadingComment = parseDotEnv(
            '\uFEFF   # BOM followed by indented comment\nSUPERCELL_TOKEN=sc-2\n',
        );
        expect(entriesWithLeadingComment).toEqual([['SUPERCELL_TOKEN', 'sc-2']]);

        expect(parseDotEnv('\uFEFF')).toEqual([]);
    });

    it('ignores whitespace-only lines and comments with leading whitespace', () => {
        const content = [
            '   ',
            '\t \t',
            '   # indented comment',
            '\t# tab-indented comment',
            'SUPERCELL_TOKEN=sc-ok',
            '   ',
            'CLAN_TAG=#2PP',
        ].join('\r\n');

        expect(parseDotEnv(content)).toEqual([
            ['SUPERCELL_TOKEN', 'sc-ok'],
            ['CLAN_TAG', '#2PP'],
        ]);
    });

    it('trims whitespace around keys and unquoted values while preserving internal spaces', () => {
        const content = [
            '  SUPERCELL_TOKEN  =  abc=def==  ',
            '\tTELEGRAM_TOKEN\t=\t12345:XYZ\t',
            '  PHRASE =  hello   world  ',
            'EMPTY=',
            'ONLY_SPACES=   \t  ',
        ].join('\n');

        expect(parseDotEnv(content)).toEqual([
            ['SUPERCELL_TOKEN', 'abc=def=='],
            ['TELEGRAM_TOKEN', '12345:XYZ'],
            ['PHRASE', 'hello   world'],
            ['EMPTY', ''],
            ['ONLY_SPACES', ''],
        ]);
    });

    it('strips paired outer single and double quotes and preserves inner whitespace', () => {
        const content = [
            'DOUBLE="sc=token==1"',
            "SINGLE='12345:XYZ'",
            '  SPACED_DOUBLE  =  "  keep inner spaces  "  ',
            "  SPACED_SINGLE  =  '  keep single spaces  '  ",
            'EMPTY_DOUBLE=""',
            "EMPTY_SINGLE=''",
            'INNER_SINGLE="it\'s ok"',
            'INNER_DOUBLE=\'say "hi"\'',
            'HASH_QUOTED="#2PP"',
        ].join('\n');

        expect(parseDotEnv(content)).toEqual([
            ['DOUBLE', 'sc=token==1'],
            ['SINGLE', '12345:XYZ'],
            ['SPACED_DOUBLE', '  keep inner spaces  '],
            ['SPACED_SINGLE', '  keep single spaces  '],
            ['EMPTY_DOUBLE', ''],
            ['EMPTY_SINGLE', ''],
            ['INNER_SINGLE', "it's ok"],
            ['INNER_DOUBLE', 'say "hi"'],
            ['HASH_QUOTED', '#2PP'],
        ]);
    });

    it('throws ConfigError with line number on unclosed or mismatched quotes without leaking values', () => {
        const invalidCases = [
            'SUPERCELL_TOKEN="secret-unclosed',
            "SUPERCELL_TOKEN='secret-unclosed",
            'SUPERCELL_TOKEN="',
            "SUPERCELL_TOKEN='",
            'SUPERCELL_TOKEN="mismatched-secret\'',
            'SUPERCELL_TOKEN=\'mismatched-secret"',
            'SUPERCELL_TOKEN="secret-value" trailing',
        ];

        for (const invalidLine of invalidCases) {
            let caught: unknown;
            try {
                parseDotEnv(`# header\n${invalidLine}\n`);
            } catch (error: unknown) {
                caught = error;
            }

            expect(caught).toBeInstanceOf(ConfigError);
            const configError = caught as ConfigError;
            expect(configError.message).toMatch(/Unclosed quote in \.env line 2/);
            expect(configError.message).not.toContain('secret');
            expect(configError.context).toEqual({ lineNumber: 2 });
        }
    });
});

describe('loadConfig', () => {
    it('loads full config.json and optional sibling .env', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        const envPath = path.join(dir, '.env');

        fs.writeFileSync(
            configPath,
            JSON.stringify({
                api: {
                    use_tunnel: true,
                    tunnel_base_url: 'https://localhost:8080/v1',
                    base_url: 'https://api.clashofclans.com/v1',
                },
                database: {
                    path: '/app/data/database.sqlite',
                    migrations_path: '/app/migrations',
                    snapshot_retention_days: 30,
                },
                telegram: {
                    attack_guides_path: '/app/resources/telegram/attack_guides.json',
                },
                limits: {
                    max_tracked_clans: 35,
                },
            }),
            'utf8',
        );
        fs.writeFileSync(
            envPath,
            'SUPERCELL_TOKEN=sc-secret-token\nTELEGRAM_TOKEN=tg-secret-token\n',
            'utf8',
        );

        const env: NodeJS.ProcessEnv = {};
        const config = loadConfig(configPath, { env });

        expect(config).toEqual({
            useTunnel: true,
            tunnelBaseUrl: 'https://localhost:8080/v1',
            baseUrl: 'https://api.clashofclans.com/v1',
            databasePath: '/app/data/database.sqlite',
            migrationPath: '/app/migrations',
            snapshotRetentionDays: 30,
            attackGuidesPath: '/app/resources/telegram/attack_guides.json',
            maxTrackedClans: 35,
            supercellToken: 'sc-secret-token',
            telegramToken: 'tg-secret-token',
        });
    });

    it('gives process environment variables priority over sibling .env', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        const envPath = path.join(dir, '.env');

        fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');
        fs.writeFileSync(envPath, 'SUPERCELL_TOKEN=dotenv-sc\nTELEGRAM_TOKEN=dotenv-tg\n', 'utf8');

        const env: NodeJS.ProcessEnv = {
            SUPERCELL_TOKEN: 'env-sc',
        };
        const config = loadConfig(configPath, { env });

        expect(config.supercellToken).toBe('env-sc');
        expect(config.telegramToken).toBe('dotenv-tg');
    });

    it('loads successfully without a .env file when env vars are already set', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');

        const config = loadConfigFromArgs([configPath], {
            env: {
                SUPERCELL_TOKEN: 'sc-only-env',
                TELEGRAM_TOKEN: 'tg-only-env',
            },
        });

        expect(config.useTunnel).toBe(false);
        expect(config.baseUrl).toBe('https://api.clashofclans.com/v1/');
        expect(config.tunnelBaseUrl).toBe('https://localhost:8080/v1');
        expect(config.databasePath).toBe('data/database.sqlite');
        expect(config.migrationPath).toBe('migrations');
        expect(config.snapshotRetentionDays).toBe(90);
        expect(config.attackGuidesPath).toBe('resources/telegram/attack_guides.json');
        expect(config.maxTrackedClans).toBe(20);
        expect(config.supercellToken).toBe('sc-only-env');
        expect(config.telegramToken).toBe('tg-only-env');
    });

    it('is idempotent across repeated loadConfig calls', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        const envPath = path.join(dir, '.env');

        fs.writeFileSync(configPath, JSON.stringify({ api: { use_tunnel: false } }), 'utf8');
        fs.writeFileSync(envPath, 'SUPERCELL_TOKEN=sc-1\nTELEGRAM_TOKEN=tg-1\n', 'utf8');

        const env: NodeJS.ProcessEnv = { SUPERCELL_TOKEN: 'sc-override' };
        const first = loadConfig(configPath, { env });
        const second = loadConfig(configPath, { env });

        expect(second).toEqual(first);
        expect(env.SUPERCELL_TOKEN).toBe('sc-override');
        expect(env.TELEGRAM_TOKEN).toBe('tg-1');
    });

    it('throws ConfigError when config file does not exist', () => {
        const dir = createTempDir();
        expect(() => {
            loadConfig(path.join(dir, 'missing.json'), {
                env: { SUPERCELL_TOKEN: 'a', TELEGRAM_TOKEN: 'b' },
            });
        }).toThrow(ConfigError);
    });

    it('throws ConfigError when config.json contains invalid JSON', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        fs.writeFileSync(configPath, '{ invalid json', 'utf8');

        expect(() => {
            loadConfig(configPath, {
                env: { SUPERCELL_TOKEN: 'a', TELEGRAM_TOKEN: 'b' },
            });
        }).toThrow(ConfigError);
    });

    it('throws ConfigError when required secrets are missing, empty, or whitespace-only', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');

        expect(() => {
            loadConfig(configPath, { env: { TELEGRAM_TOKEN: 'tg' } });
        }).toThrow(ConfigError);

        expect(() => {
            loadConfig(configPath, { env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: '' } });
        }).toThrow(ConfigError);

        expect(() => {
            loadConfig(configPath, { env: { SUPERCELL_TOKEN: '   ', TELEGRAM_TOKEN: 'tg' } });
        }).toThrow(ConfigError);

        expect(() => {
            loadConfig(configPath, { env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: '\t \n' } });
        }).toThrow(ConfigError);
    });

    it('loads .env with UTF-8 BOM, indented comments, whitespace, and quoted tokens', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        const envPath = path.join(dir, '.env');

        fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');
        fs.writeFileSync(
            envPath,
            [
                '\uFEFF   # Secrets file',
                '   ',
                '  SUPERCELL_TOKEN = "sc-bom-token==" ',
                "  TELEGRAM_TOKEN  = '12345:tg-quoted' ",
            ].join('\r\n'),
            'utf8',
        );

        const config = loadConfig(configPath, { env: {} });
        expect(config.supercellToken).toBe('sc-bom-token==');
        expect(config.telegramToken).toBe('12345:tg-quoted');
    });

    it('throws ConfigError when .env tokens are empty or whitespace-only', () => {
        const cases = [
            'SUPERCELL_TOKEN=   \nTELEGRAM_TOKEN=tg-ok\n',
            'SUPERCELL_TOKEN="   "\nTELEGRAM_TOKEN=tg-ok\n',
            "SUPERCELL_TOKEN=sc-ok\nTELEGRAM_TOKEN=' \t '\n",
        ];

        for (const envContent of cases) {
            const dir = createTempDir();
            const configPath = path.join(dir, 'config.json');
            const envPath = path.join(dir, '.env');

            fs.writeFileSync(configPath, JSON.stringify({}), 'utf8');
            fs.writeFileSync(envPath, envContent, 'utf8');

            expect(() => {
                loadConfig(configPath, { env: {} });
            }).toThrow(ConfigError);
        }
    });

    it('throws ConfigError when use_tunnel is true and tunnel_base_url is empty', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                api: {
                    use_tunnel: true,
                    tunnel_base_url: '',
                },
            }),
            'utf8',
        );

        expect(() => {
            loadConfig(configPath, {
                env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
            });
        }).toThrow(ConfigError);
    });

    it('allows empty tunnel_base_url when use_tunnel is false (C++ parity)', () => {
        const dir = createTempDir();
        const configPath = path.join(dir, 'config.json');
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                api: {
                    use_tunnel: false,
                    tunnel_base_url: '',
                },
            }),
            'utf8',
        );

        const config = loadConfig(configPath, {
            env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
        });
        expect(config.useTunnel).toBe(false);
        expect(config.tunnelBaseUrl).toBe('');
    });

    it('throws ConfigError when required config fields are empty or have invalid types', () => {
        const dir = createTempDir();
        const emptyBaseUrlPath = path.join(dir, 'empty-base-url.json');
        fs.writeFileSync(emptyBaseUrlPath, JSON.stringify({ api: { base_url: '' } }), 'utf8');

        expect(() => {
            loadConfig(emptyBaseUrlPath, {
                env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
            });
        }).toThrow(ConfigError);

        const badTypePath = path.join(dir, 'bad-type.json');
        fs.writeFileSync(badTypePath, JSON.stringify({ api: { use_tunnel: 'yes' } }), 'utf8');

        expect(() => {
            loadConfig(badTypePath, {
                env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
            });
        }).toThrow(ConfigError);
    });

    it('validates limits.max_tracked_clans as a positive integer', () => {
        const dir = createTempDir();
        const invalidValues: readonly unknown[] = [0, -5, 2.5, '20', null];

        for (let i = 0; i < invalidValues.length; i += 1) {
            const configPath = path.join(dir, `invalid-limit-${String(i)}.json`);
            fs.writeFileSync(
                configPath,
                JSON.stringify({ limits: { max_tracked_clans: invalidValues[i] } }),
                'utf8',
            );

            expect(() => {
                loadConfig(configPath, {
                    env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
                });
            }).toThrow(ConfigError);
        }
    });

    it('validates database.snapshot_retention_days as a positive integer', () => {
        const dir = createTempDir();
        const invalidValues: readonly unknown[] = [0, -10, 1.5, '90', null];

        for (let i = 0; i < invalidValues.length; i += 1) {
            const configPath = path.join(dir, `invalid-retention-${String(i)}.json`);
            fs.writeFileSync(
                configPath,
                JSON.stringify({ database: { snapshot_retention_days: invalidValues[i] } }),
                'utf8',
            );

            expect(() => {
                loadConfig(configPath, {
                    env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
                });
            }).toThrow(ConfigError);
        }
    });

    it('accepts valid https:// URLs for api.base_url', () => {
        const validBaseUrls = [
            'https://api.clashofclans.com/v1/',
            'https://api.clashofclans.com/v1',
            'HTTPS://API.CLASHOFCLANS.COM/v1',
            'https://127.0.0.1:8443/v1',
            'https://[::1]:8443/v1',
        ];

        for (const baseUrl of validBaseUrls) {
            const dir = createTempDir();
            const configPath = path.join(dir, 'config.json');
            fs.writeFileSync(configPath, JSON.stringify({ api: { base_url: baseUrl } }), 'utf8');

            const config = loadConfig(configPath, {
                env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
            });
            expect(config.baseUrl).toBe(baseUrl);
        }
    });

    it('rejects non-https, malformed, or credential-bearing api.base_url with ConfigError', () => {
        const invalidBaseUrls = [
            '',
            '   ',
            'http://api.clashofclans.com/v1',
            'http://localhost:8080/v1',
            'http://127.0.0.1:8080/v1',
            'ftp://api.clashofclans.com/v1',
            'ws://api.clashofclans.com/v1',
            'not-a-url',
            'api.clashofclans.com/v1',
            '/v1',
            'https://',
            ' https://api.clashofclans.com/v1',
            'https://api.clashofclans.com/v1 ',
            'https://user:pass@api.clashofclans.com/v1',
        ];

        for (const baseUrl of invalidBaseUrls) {
            const dir = createTempDir();
            const configPath = path.join(dir, 'config.json');
            fs.writeFileSync(configPath, JSON.stringify({ api: { base_url: baseUrl } }), 'utf8');

            let caught: unknown;
            try {
                loadConfig(configPath, {
                    env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
                });
            } catch (error: unknown) {
                caught = error;
            }

            expect(
                caught,
                `Expected ConfigError for api.base_url=${JSON.stringify(baseUrl)}`,
            ).toBeInstanceOf(ConfigError);
            expect((caught as ConfigError).message).toContain('api.base_url');
        }
    });

    it('accepts valid https:// loopback URLs for api.tunnel_base_url when use_tunnel is true', () => {
        const validTunnelUrls = [
            'https://localhost:8080/v1',
            'https://LOCALHOST:8080/v1',
            'https://localhost/v1',
            'https://127.0.0.1:8080/v1',
            'https://[::1]:8080/v1',
            'https://[::1]/v1',
        ];

        for (const tunnelBaseUrl of validTunnelUrls) {
            const dir = createTempDir();
            const configPath = path.join(dir, 'config.json');
            fs.writeFileSync(
                configPath,
                JSON.stringify({
                    api: {
                        use_tunnel: true,
                        tunnel_base_url: tunnelBaseUrl,
                    },
                }),
                'utf8',
            );

            const config = loadConfig(configPath, {
                env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
            });
            expect(config.useTunnel).toBe(true);
            expect(config.tunnelBaseUrl).toBe(tunnelBaseUrl);
        }
    });

    it('rejects http://, non-URL, and non-loopback api.tunnel_base_url when use_tunnel is true', () => {
        const invalidTunnelUrls = [
            '',
            '   ',
            'not-a-url',
            'localhost:8080/v1',
            'https://::1:8080/v1',
            'http://localhost:8080/v1',
            'http://127.0.0.1:8080/v1',
            'http://[::1]:8080/v1',
            'ftp://localhost:8080/v1',
            'https://localhost:8080/v1 ',
            'https://api.clashofclans.com/v1',
            'https://evil.example.com:8080/v1',
            'https://host.docker.internal:8080/v1',
            'https://0.0.0.0:8080/v1',
            'https://192.168.1.10:8080/v1',
            'https://127.0.0.2:8080/v1',
            'https://localhost.evil.com:8080/v1',
            'https://localhost@evil.com:8080/v1',
            'https://user:pass@localhost:8080/v1',
            'https://[::ffff:127.0.0.1]:8080/v1',
            'https://[::]:8080/v1',
        ];

        for (const tunnelBaseUrl of invalidTunnelUrls) {
            const dir = createTempDir();
            const configPath = path.join(dir, 'config.json');
            fs.writeFileSync(
                configPath,
                JSON.stringify({
                    api: {
                        use_tunnel: true,
                        tunnel_base_url: tunnelBaseUrl,
                    },
                }),
                'utf8',
            );

            let caught: unknown;
            try {
                loadConfig(configPath, {
                    env: { SUPERCELL_TOKEN: 'sc', TELEGRAM_TOKEN: 'tg' },
                });
            } catch (error: unknown) {
                caught = error;
            }

            expect(
                caught,
                `Expected ConfigError for api.tunnel_base_url=${JSON.stringify(tunnelBaseUrl)}`,
            ).toBeInstanceOf(ConfigError);
            expect((caught as ConfigError).message).toContain('api.tunnel_base_url');
        }
    });
});

describe('isLoopbackHostname', () => {
    it('recognizes only localhost, 127.0.0.1, ::1, and [::1]', () => {
        expect(isLoopbackHostname('localhost')).toBe(true);
        expect(isLoopbackHostname('LOCALHOST')).toBe(true);
        expect(isLoopbackHostname('127.0.0.1')).toBe(true);
        expect(isLoopbackHostname('::1')).toBe(true);
        expect(isLoopbackHostname('[::1]')).toBe(true);

        expect(isLoopbackHostname('127.0.0.2')).toBe(false);
        expect(isLoopbackHostname('0.0.0.0')).toBe(false);
        expect(isLoopbackHostname('::')).toBe(false);
        expect(isLoopbackHostname('host.docker.internal')).toBe(false);
        expect(isLoopbackHostname('localhost.evil.com')).toBe(false);
        expect(isLoopbackHostname('api.clashofclans.com')).toBe(false);
    });
});

describe('loadDatabasePathFromConfig', () => {
    it('loads database.path without requiring API tokens or .env and applies default when omitted', () => {
        const dir = createTempDir();
        const customConfigPath = path.join(dir, 'custom.json');
        fs.writeFileSync(
            customConfigPath,
            JSON.stringify({ database: { path: '/app/data/custom.sqlite' } }),
            'utf8',
        );
        expect(loadDatabasePathFromConfig(customConfigPath)).toBe('/app/data/custom.sqlite');

        const minimalConfigPath = path.join(dir, 'minimal.json');
        fs.writeFileSync(minimalConfigPath, '{}', 'utf8');
        expect(loadDatabasePathFromConfig(minimalConfigPath)).toBe('data/database.sqlite');
    });

    it('throws ConfigError for missing file, invalid JSON, or invalid schema', () => {
        const dir = createTempDir();
        expect(() => loadDatabasePathFromConfig(path.join(dir, 'missing.json'))).toThrow(
            ConfigError,
        );

        const badJsonPath = path.join(dir, 'bad.json');
        fs.writeFileSync(badJsonPath, '{not json', 'utf8');
        expect(() => loadDatabasePathFromConfig(badJsonPath)).toThrow(ConfigError);

        const badSchemaPath = path.join(dir, 'bad-schema.json');
        fs.writeFileSync(badSchemaPath, JSON.stringify({ database: { path: '' } }), 'utf8');
        expect(() => loadDatabasePathFromConfig(badSchemaPath)).toThrow(ConfigError);
    });
});
