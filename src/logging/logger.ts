import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import pinoPretty from 'pino-pretty';

export type { DestinationStream, Logger };

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

const VALID_LOG_LEVELS = new Set<LogLevel>([
    'fatal',
    'error',
    'warn',
    'info',
    'debug',
    'trace',
    'silent',
]);

const DEFAULT_REDACT_PATHS = [
    'supercellToken',
    'telegramToken',
    'token',
    'authorization',
    'Authorization',
    'headers.authorization',
    'headers.Authorization',
    '*.supercellToken',
    '*.telegramToken',
    '*.token',
    '*.authorization',
    '*.Authorization',
    '*.headers.authorization',
    '*.headers.Authorization',
    '*.*.headers.authorization',
    '*.*.headers.Authorization',
];

const SENSITIVE_KEY_NAMES = new Set(['supercelltoken', 'telegramtoken', 'authorization', 'token']);

export interface CreateLoggerOptions {
    readonly name?: string;
    readonly level?: LogLevel;
    readonly pretty?: boolean;
    readonly destination?: DestinationStream;
    readonly env?: NodeJS.ProcessEnv;
    readonly secrets?: readonly string[];
}

function resolveLogLevel(explicitLevel: LogLevel | undefined, env: NodeJS.ProcessEnv): LogLevel {
    if (explicitLevel !== undefined) {
        return explicitLevel;
    }

    const envLevel = env.LOG_LEVEL?.toLowerCase();
    if (envLevel !== undefined && VALID_LOG_LEVELS.has(envLevel as LogLevel)) {
        return envLevel as LogLevel;
    }

    return 'info';
}

function resolvePrettyMode(explicitPretty: boolean | undefined, env: NodeJS.ProcessEnv): boolean {
    if (explicitPretty !== undefined) {
        return explicitPretty;
    }

    return env.LOG_FORMAT?.toLowerCase() === 'pretty';
}

const TELEGRAM_BOT_URL_TOKEN_REGEX = /\bbot\d+(?::|%3a)[A-Za-z0-9_-]+/gi;
const BEARER_TOKEN_REGEX = /\bBearer\s+[^\s"']+/gi;
const MAX_SANITIZE_DEPTH = 5;

function isSensitiveKey(key: string): boolean {
    return SENSITIVE_KEY_NAMES.has(key.toLowerCase());
}

function collectKnownSecrets(
    env: NodeJS.ProcessEnv,
    extraSecrets: readonly string[] = [],
): readonly string[] {
    const unique = new Set<string>();
    const addSecret = (value: string | undefined): void => {
        if (value === undefined || value.length < 6) {
            return;
        }
        unique.add(value);
        const encoded = encodeURIComponent(value);
        if (encoded !== value) {
            unique.add(encoded);
        }
    };

    for (const key of ['SUPERCELL_TOKEN', 'TELEGRAM_TOKEN']) {
        addSecret(env[key]);
    }
    for (const secret of extraSecrets) {
        addSecret(secret);
    }

    return [...unique].sort((a, b) => b.length - a.length);
}

export function sanitizeSecretString(
    input: string,
    secrets: readonly string[] = collectKnownSecrets(process.env),
): string {
    let result = input
        .replace(TELEGRAM_BOT_URL_TOKEN_REGEX, 'bot[Redacted]')
        .replace(BEARER_TOKEN_REGEX, 'Bearer [Redacted]');

    for (const secret of secrets) {
        if (secret.length > 0 && result.includes(secret)) {
            result = result.split(secret).join('[Redacted]');
        }
    }
    return result;
}

export function describeError(
    error: unknown,
    secrets: readonly string[] = collectKnownSecrets(process.env),
): string {
    const raw = error instanceof Error ? error.message : String(error);
    return sanitizeSecretString(raw, secrets);
}

function sanitizeRecord(
    record: Record<string, unknown>,
    secrets: readonly string[],
    seen: WeakSet<object>,
    depth: number,
): Record<string, unknown> {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
        if (entry !== undefined && isSensitiveKey(key)) {
            sanitized[key] = '[Redacted]';
            continue;
        }
        sanitized[key] = sanitizeUnknown(entry, secrets, seen, depth + 1);
    }
    return sanitized;
}

function sanitizeUnknown(
    value: unknown,
    secrets: readonly string[],
    seen: WeakSet<object>,
    depth: number,
): unknown {
    if (typeof value === 'string') {
        return sanitizeSecretString(value, secrets);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (value instanceof Date) {
        return value;
    }
    if (depth >= MAX_SANITIZE_DEPTH) {
        return '[MaxDepth]';
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    seen.add(value);

    if (Array.isArray(value)) {
        return value.map((item) => sanitizeUnknown(item, secrets, seen, depth + 1));
    }

    if (value instanceof Error) {
        const serialized = pino.stdSerializers.err(value) as Record<string, unknown>;
        return sanitizeRecord(serialized, secrets, seen, depth);
    }

    return sanitizeRecord(value as Record<string, unknown>, secrets, seen, depth);
}

function sanitizeLogObject(
    object: Record<string, unknown>,
    secrets: readonly string[],
): Record<string, unknown> {
    const seen = new WeakSet<object>();
    seen.add(object);

    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(object)) {
        if (entry !== undefined && isSensitiveKey(key)) {
            sanitized[key] = '[Redacted]';
            continue;
        }
        if ((key === 'err' || key === 'error') && entry instanceof Error) {
            sanitized[key] = entry;
            continue;
        }
        sanitized[key] = sanitizeUnknown(entry, secrets, seen, 1);
    }
    return sanitized;
}

function sanitizeLogMethodArgs(
    inputArgs: Parameters<pino.LogFn>,
    secrets: readonly string[],
): Parameters<pino.LogFn> {
    const args = [...inputArgs] as unknown[];
    if (args.length === 0) {
        return inputArgs;
    }

    if (typeof args[0] === 'string') {
        args[0] = sanitizeSecretString(args[0], secrets);
        for (let i = 1; i < args.length; i += 1) {
            args[i] = sanitizeUnknown(args[i], secrets, new WeakSet<object>(), 0);
        }
        return args as Parameters<pino.LogFn>;
    }

    for (let i = 1; i < args.length; i += 1) {
        const arg = args[i];
        args[i] =
            typeof arg === 'string'
                ? sanitizeSecretString(arg, secrets)
                : sanitizeUnknown(arg, secrets, new WeakSet<object>(), 0);
    }
    return args as Parameters<pino.LogFn>;
}

function createErrorSerializer(getSecrets: () => readonly string[]): (error: unknown) => unknown {
    return (error: unknown): unknown => {
        const secrets = getSecrets();
        if (error === null || typeof error !== 'object') {
            return sanitizeUnknown(error, secrets, new WeakSet<object>(), 0);
        }
        const serialized = error instanceof Error ? pino.stdSerializers.err(error) : error;
        return sanitizeUnknown(serialized, secrets, new WeakSet<object>(), 0);
    };
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
    const env = options.env ?? process.env;
    const level = resolveLogLevel(options.level, env);
    const pretty = resolvePrettyMode(options.pretty, env);
    const extraSecrets = options.secrets ?? [];
    const getSecrets = (): readonly string[] => collectKnownSecrets(env, extraSecrets);

    const pinoOptions: LoggerOptions = {
        name: options.name ?? 'ClashBot',
        level,
        formatters: {
            log(object: Record<string, unknown>): Record<string, unknown> {
                return sanitizeLogObject(object, getSecrets());
            },
        },
        hooks: {
            logMethod(inputArgs, method) {
                const sanitizedArgs = sanitizeLogMethodArgs(inputArgs, getSecrets());
                method.apply(this, sanitizedArgs);
            },
        },
        serializers: {
            err: createErrorSerializer(getSecrets),
            error: createErrorSerializer(getSecrets),
            msg: (value: unknown): unknown =>
                typeof value === 'string'
                    ? sanitizeSecretString(value, getSecrets())
                    : sanitizeUnknown(value, getSecrets(), new WeakSet<object>(), 0),
        },
        redact: {
            paths: DEFAULT_REDACT_PATHS,
            censor: '[Redacted]',
        },
    };

    if (pretty) {
        const prettyStream = pinoPretty({
            destination: options.destination ?? process.stdout,
            colorize: options.destination === undefined && process.stdout.isTTY,
            translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
            ignore: 'pid,hostname',
            sync: true,
        });
        return pino(pinoOptions, prettyStream);
    }

    const destination = options.destination ?? pino.destination(1);
    return pino(pinoOptions, destination);
}
