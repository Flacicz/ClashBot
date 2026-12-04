import { loadConfigFromArgs } from './config/loadConfig.js';
import { type AppConfig } from './config/configSchema.js';
import { createLogger, type CreateLoggerOptions, type Logger } from './logging/logger.js';
import { createApplication, type Application, type ApplicationOptions } from './app/application.js';
import { runOutboxCli, type OutboxCliOptions } from './app/outboxCli.js';
import { ShutdownCoordinator, type SignalSource } from './app/shutdownCoordinator.js';

export interface MainDependencies {
    readonly logger?: Logger;
    readonly loggerOptions?: CreateLoggerOptions;
    readonly coordinator?: ShutdownCoordinator;
    readonly signalSource?: SignalSource;
    readonly loadConfig?: (argv: readonly string[]) => AppConfig;
    readonly createApplication?: (
        config: AppConfig,
        options: ApplicationOptions,
    ) => Promise<Application>;
    readonly applicationOptions?: Omit<ApplicationOptions, 'logger' | 'coordinator'>;
    readonly outboxCliOptions?: OutboxCliOptions;
}

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;

/**
 * Точка входа:
 * - `node dist/cli.js [config.json]` — запуск бота;
 * - `node dist/cli.js outbox <failed|requeue> [options]` — операционная работа с outbox.
 *
 * Возвращает код выхода процесса: 0 — штатное завершение, 1 — ошибка старта, авария цикла,
 * превышение бюджета остановки или ошибка CLI-команды.
 */
export async function main(argv: readonly string[], deps: MainDependencies = {}): Promise<number> {
    if (argv[0] === 'outbox') {
        return runOutboxCli(argv.slice(1), deps.outboxCliOptions);
    }

    let logger: Logger | undefined = deps.logger;
    let coordinator: ShutdownCoordinator | undefined = deps.coordinator;
    let removeSignalHandlers: (() => void) | undefined;

    try {
        const load = deps.loadConfig ?? ((args: readonly string[]) => loadConfigFromArgs(args));
        const config = load(argv);

        logger ??= createLogger({
            ...deps.loggerOptions,
            secrets: [
                ...(deps.loggerOptions?.secrets ?? []),
                config.supercellToken,
                config.telegramToken,
            ],
        });
        coordinator ??= new ShutdownCoordinator({
            logger,
            ...(deps.applicationOptions?.clock !== undefined
                ? { clock: deps.applicationOptions.clock }
                : {}),
        });
        removeSignalHandlers = coordinator.installSignalHandlers(deps.signalSource);

        logger.info('[Main] Starting ClashBot');
        logger.info('[Main] Configuration loaded successfully');

        const create = deps.createApplication ?? createApplication;
        const app = await create(config, {
            ...deps.applicationOptions,
            logger,
            coordinator,
        });
        app.start();
        logger.info('[Main] Application startup completed successfully');
        logger.info('[Main] Bot is running. Press Ctrl+C or send SIGTERM to stop');

        await coordinator.waitForShutdownRequest();
        logger.info({ reason: coordinator.reason }, '[Main] Stopping the service');

        const result = await coordinator.shutdown();
        if (
            !result.completedWithinBudget ||
            coordinator.crashed ||
            result.failedComponents.length > 0
        ) {
            if (result.failedComponents.length > 0 && result.completedWithinBudget) {
                logger.error(
                    { failedComponents: result.failedComponents },
                    '[Main] Shutdown completed with failed components',
                );
            }
            return EXIT_FAILURE;
        }
        logger.info('[Main] Shutdown completed successfully');
        return EXIT_OK;
    } catch (error: unknown) {
        const errorLogger = logger ?? createLogger(deps.loggerOptions);
        errorLogger.fatal({ err: error }, '[Main] Application startup failed');
        if (coordinator !== undefined) {
            await coordinator.shutdown().catch(() => undefined);
        }
        return EXIT_FAILURE;
    } finally {
        removeSignalHandlers?.();
    }
}
