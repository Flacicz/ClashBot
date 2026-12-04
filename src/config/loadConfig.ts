import fs from 'node:fs';
import path from 'node:path';

import { ConfigError } from '../common/errors.js';
import { type AppConfig, envSecretsSchema, jsonConfigSchema } from './configSchema.js';

export const DEFAULT_CONFIG_PATH = 'config.json';

export interface LoadConfigOptions {
    readonly env?: NodeJS.ProcessEnv;
    readonly loadDotEnvFile?: boolean;
}

export interface LoadConfigFromArgsOptions extends LoadConfigOptions {
    readonly defaultPath?: string;
}

export function resolveConfigPath(
    argv: readonly string[] = process.argv.slice(2),
    defaultPath: string = DEFAULT_CONFIG_PATH,
): string {
    const firstArg = argv[0];
    if (firstArg !== undefined && firstArg.length > 0) {
        return firstArg;
    }
    return defaultPath;
}

function parseDotEnvValue(rawValue: string, lineNumber: number): string {
    const trimmedValue = rawValue.trim();
    if (trimmedValue.length === 0) {
        return '';
    }

    const firstChar = trimmedValue[0];
    if (firstChar === '"' || firstChar === "'") {
        if (trimmedValue.length < 2 || !trimmedValue.endsWith(firstChar)) {
            throw new ConfigError(`Unclosed quote in .env line ${String(lineNumber)}`, {
                context: { lineNumber },
            });
        }
        return trimmedValue.slice(1, -1);
    }

    return trimmedValue;
}

export function parseDotEnv(content: string): [string, string][] {
    const entries: [string, string][] = [];
    const normalizedContent = content.startsWith('\uFEFF') ? content.slice(1) : content;
    const lines = normalizedContent.split('\n');

    for (let i = 0; i < lines.length; i += 1) {
        const rawLine = lines[i] ?? '';
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        const trimmedLine = line.trim();
        const lineNumber = i + 1;

        if (trimmedLine.length === 0 || trimmedLine.startsWith('#')) {
            continue;
        }

        const separatorIndex = line.indexOf('=');
        if (separatorIndex === -1) {
            throw new ConfigError(`Malformed .env line ${String(lineNumber)}`, {
                context: { lineNumber },
            });
        }

        const key = line.slice(0, separatorIndex).trim();
        if (key.length === 0) {
            throw new ConfigError(`Malformed .env line ${String(lineNumber)}`, {
                context: { lineNumber },
            });
        }

        const value = parseDotEnvValue(line.slice(separatorIndex + 1), lineNumber);
        entries.push([key, value]);
    }

    return entries;
}

export function loadDotEnv(envPath: string, targetEnv: NodeJS.ProcessEnv = process.env): void {
    let content: string;
    try {
        content = fs.readFileSync(envPath, 'utf8');
    } catch (error: unknown) {
        throw new ConfigError(`Failed to read .env file: ${envPath}`, {
            cause: error,
            context: { envPath },
        });
    }

    const entries = parseDotEnv(content);
    for (const [key, value] of entries) {
        if (!Object.prototype.hasOwnProperty.call(targetEnv, key) || targetEnv[key] === undefined) {
            targetEnv[key] = value;
        }
    }
}

function parseJsonConfigFile(configPath: string) {
    const resolvedConfigPath = path.resolve(configPath);

    let rawJson: string;
    try {
        rawJson = fs.readFileSync(resolvedConfigPath, 'utf8');
    } catch (error: unknown) {
        throw new ConfigError(`Failed to read config file: ${configPath}`, {
            cause: error,
            context: { configPath: resolvedConfigPath },
        });
    }

    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(rawJson);
    } catch (error: unknown) {
        throw new ConfigError(`Invalid JSON in config file: ${configPath}`, {
            cause: error,
            context: { configPath: resolvedConfigPath },
        });
    }

    const jsonResult = jsonConfigSchema.safeParse(parsedJson);
    if (!jsonResult.success) {
        const details = jsonResult.error.issues
            .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
            .join('; ');
        throw new ConfigError(`Invalid configuration in ${configPath}: ${details}`, {
            cause: jsonResult.error,
            context: { configPath: resolvedConfigPath },
        });
    }

    return jsonResult.data;
}

export function loadDatabasePathFromConfig(configPath: string): string {
    return parseJsonConfigFile(configPath).database.path;
}

export function loadConfig(configPath: string, options?: LoadConfigOptions): AppConfig {
    const env = options?.env ?? process.env;
    const shouldLoadDotEnv = options?.loadDotEnvFile ?? true;

    const resolvedConfigPath = path.resolve(configPath);
    if (shouldLoadDotEnv) {
        const dotEnvPath = path.join(path.dirname(resolvedConfigPath), '.env');
        if (fs.existsSync(dotEnvPath)) {
            loadDotEnv(dotEnvPath, env);
        }
    }

    const jsonData = parseJsonConfigFile(configPath);

    const envResult = envSecretsSchema.safeParse({
        SUPERCELL_TOKEN: env.SUPERCELL_TOKEN,
        TELEGRAM_TOKEN: env.TELEGRAM_TOKEN,
    });
    if (!envResult.success) {
        const details = envResult.error.issues
            .map((issue) => `${issue.path.join('.') || '<env>'}: ${issue.message}`)
            .join('; ');
        throw new ConfigError(`Invalid environment secrets: ${details}`, {
            cause: envResult.error,
        });
    }

    return {
        useTunnel: jsonData.api.use_tunnel,
        tunnelBaseUrl: jsonData.api.tunnel_base_url,
        baseUrl: jsonData.api.base_url,
        databasePath: jsonData.database.path,
        migrationPath: jsonData.database.migrations_path,
        snapshotRetentionDays: jsonData.database.snapshot_retention_days,
        attackGuidesPath: jsonData.telegram.attack_guides_path,
        maxTrackedClans: jsonData.limits.max_tracked_clans,
        supercellToken: envResult.data.SUPERCELL_TOKEN,
        telegramToken: envResult.data.TELEGRAM_TOKEN,
    };
}

export function loadConfigFromArgs(
    argv: readonly string[] = process.argv.slice(2),
    options?: LoadConfigFromArgsOptions,
): AppConfig {
    const configPath = resolveConfigPath(argv, options?.defaultPath);
    return loadConfig(configPath, options);
}
