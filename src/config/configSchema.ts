import { z } from 'zod';

import { ConfigError } from '../common/errors.js';

export const DEFAULT_TUNNEL_BASE_URL = 'https://localhost:8080/v1';
export const DEFAULT_BASE_URL = 'https://api.clashofclans.com/v1/';
export const DEFAULT_DATABASE_PATH = 'data/database.sqlite';
export const DEFAULT_MIGRATION_PATH = 'migrations';
export const DEFAULT_SNAPSHOT_RETENTION_DAYS = 90;
export const DEFAULT_ATTACK_GUIDES_PATH = 'resources/telegram/attack_guides.json';
export const DEFAULT_MAX_TRACKED_CLANS = 20;

export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
    'localhost',
    '127.0.0.1',
    '::1',
    '[::1]',
]);

export function isLoopbackHostname(hostname: string): boolean {
    return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

export interface ValidateApiBaseUrlOptions {
    readonly fieldName: string;
    readonly requireLoopback?: boolean;
    readonly emptyMessage?: string;
}

export function getApiBaseUrlValidationError(
    rawUrl: string,
    options: ValidateApiBaseUrlOptions,
): string | null {
    const { fieldName, requireLoopback = false } = options;

    if (rawUrl.trim().length === 0) {
        return options.emptyMessage ?? `${fieldName} must not be empty`;
    }

    if (/\s/.test(rawUrl)) {
        return `${fieldName} must be a valid https:// URL without whitespace`;
    }

    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return `${fieldName} must be a valid https:// URL`;
    }

    if (parsed.protocol !== 'https:') {
        return `${fieldName} must use the https:// scheme (got ${parsed.protocol})`;
    }

    if (parsed.hostname.length === 0) {
        return `${fieldName} must be a valid https:// URL with a host`;
    }

    if (parsed.username.length > 0 || parsed.password.length > 0) {
        return `${fieldName} must not contain URL credentials`;
    }

    if (requireLoopback && !isLoopbackHostname(parsed.hostname)) {
        return (
            `${fieldName} must use a loopback host (localhost, 127.0.0.1, ::1, [::1]) ` +
            `when tunnel mode is enabled (got ${parsed.hostname})`
        );
    }

    return null;
}

export function assertValidApiBaseUrl(rawUrl: string, options: ValidateApiBaseUrlOptions): URL {
    const errorMessage = getApiBaseUrlValidationError(rawUrl, options);
    if (errorMessage !== null) {
        throw new ConfigError(errorMessage, {
            context: {
                field: options.fieldName,
                requireLoopback: options.requireLoopback ?? false,
            },
        });
    }
    return new URL(rawUrl);
}

const apiConfigSchema = z
    .object({
        use_tunnel: z.boolean().default(false),
        tunnel_base_url: z.string().default(DEFAULT_TUNNEL_BASE_URL),
        base_url: z
            .string()
            .default(DEFAULT_BASE_URL)
            .superRefine((value, ctx) => {
                const error = getApiBaseUrlValidationError(value, {
                    fieldName: 'api.base_url',
                });
                if (error !== null) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: error,
                    });
                }
            }),
    })
    .default({});

const databaseConfigSchema = z
    .object({
        path: z.string().min(1, 'database.path must not be empty').default(DEFAULT_DATABASE_PATH),
        migrations_path: z
            .string()
            .min(1, 'database.migrations_path must not be empty')
            .default(DEFAULT_MIGRATION_PATH),
        snapshot_retention_days: z
            .number()
            .int('database.snapshot_retention_days must be an integer')
            .positive('database.snapshot_retention_days must be a positive integer')
            .default(DEFAULT_SNAPSHOT_RETENTION_DAYS),
    })
    .default({});

const telegramConfigSchema = z
    .object({
        attack_guides_path: z
            .string()
            .min(1, 'telegram.attack_guides_path must not be empty')
            .default(DEFAULT_ATTACK_GUIDES_PATH),
    })
    .default({});

const limitsConfigSchema = z
    .object({
        max_tracked_clans: z
            .number()
            .int('limits.max_tracked_clans must be an integer')
            .positive('limits.max_tracked_clans must be a positive integer')
            .default(DEFAULT_MAX_TRACKED_CLANS),
    })
    .default({});

export const jsonConfigSchema = z
    .object({
        api: apiConfigSchema,
        database: databaseConfigSchema,
        telegram: telegramConfigSchema,
        limits: limitsConfigSchema,
    })
    .superRefine((data, ctx) => {
        if (data.api.use_tunnel) {
            const error = getApiBaseUrlValidationError(data.api.tunnel_base_url, {
                fieldName: 'api.tunnel_base_url',
                requireLoopback: true,
                emptyMessage: 'api.tunnel_base_url must not be empty when api.use_tunnel is true',
            });
            if (error !== null) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['api', 'tunnel_base_url'],
                    message: error,
                });
            }
        }
    });

export const envSecretsSchema = z.object({
    SUPERCELL_TOKEN: z
        .string()
        .refine(
            (value) => value.trim().length > 0,
            'SUPERCELL_TOKEN is required and must not be empty',
        ),
    TELEGRAM_TOKEN: z
        .string()
        .refine(
            (value) => value.trim().length > 0,
            'TELEGRAM_TOKEN is required and must not be empty',
        ),
});

export interface AppConfig {
    readonly useTunnel: boolean;
    readonly tunnelBaseUrl: string;
    readonly baseUrl: string;
    readonly databasePath: string;
    readonly migrationPath: string;
    readonly snapshotRetentionDays: number;
    readonly attackGuidesPath: string;
    readonly maxTrackedClans: number;
    readonly supercellToken: string;
    readonly telegramToken: string;
}
