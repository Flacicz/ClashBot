# Архитектура ClashBot

## Назначение и стек

ClashBot — автономный сервис мониторинга кланов Clash of Clans. Он периодически забирает данные из официального Clash of Clans API, хранит состояние и историю в SQLite и доставляет уведомления в Telegram.

- **Среда выполнения**: Node.js 24 LTS (`engines.node >= 24.0.0`), TypeScript (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`), ESM (`"type": "module"`), пакетный менеджер `pnpm`.
- **Ключевые библиотеки**: `better-sqlite3` (SQLite), `grammY` (Telegram Bot API), `undici` (HTTP-клиент CoC API), `zod` (валидация конфигов, API-ответов и payload событий), `pino` / `pino-pretty` (логирование), `Vitest` (тестирование).
- **Модель исполнения**: один процесс Node.js с одним event loop и одним общим соединением SQLite ([ADR-0001](adr/0001-typescript-nodejs-stack.md), [ADR-0002](adr/0002-single-loop-better-sqlite3.md)).

## Границы модулей `src/`

Точки входа и модули в `src/` разделены по слоям:

| Путь | Назначение | Границы и зависимости |
| --- | --- | --- |
| `src/cli.ts`, `src/main.ts`, `src/index.ts` | CLI-вход `dist/cli.js`, оркестрация `main()`, публичный barrel-экспорт | Диспетчеризует запуск демона или операционную подкоманду `outbox <failed|requeue>`; инициализирует логгер, `ShutdownCoordinator`, конфиг и `Application`; завершает процесс с кодом `0` или `1` |
| `src/app/` | Composition root (`application.ts`), остановка (`shutdownCoordinator.ts`) и outbox CLI (`outboxCli.ts`) | Собирает зависимости, запускает 4 цикла, управляет `AbortSignal` и общим бюджетом остановки; реализует `outbox failed` и `outbox requeue` поверх WAL-БД без остановки демона |
| `src/config/` | Схема (`configSchema.ts`) и загрузка конфига/секретов (`loadConfig.ts`) | Валидирует `config.json`, `.env` и обязательные переменные окружения через `zod` |
| `src/api/` | HTTP-клиент CoC API (`cocApiClient.ts`), ошибки, схемы `zod`, мапперы и парсер времени | Не знает о SQLite и Telegram; преобразует ответы API в доменные модели |
| `src/models/` | Типы предметной области (`clan.ts`, `raid.ts`) | Чистые структуры данных; реэкспортирует базовые модели из `src/api/models.ts` |
| `src/services/` | Оркестрация синхронизации (`ClanManager`, `SyncService`, 4 сервиса, `reminders.ts`) и жизненный цикл Telegram-подписок (`TelegramSubscriptionLifecycle`) | Вызывает API вне транзакций, пишет в БД через репозитории и `DomainEventRecorder` внутри транзакции; атомарно мигрирует и отключает подписки Telegram |
| `src/database/` | `Database`, `DatabaseInstanceLock`, `TransactionManager`, `MigratorManager`, `ForeignKeysGuard`, `RetryPolicy` | Инкапсулирует соединение `better-sqlite3`, single-instance lock (`<dbPath>.lock`), `PRAGMA`, транзакции и миграции |
| `src/database/repos/` | 8 предметных репозиториев, `BaseRepository`, `repoHelpers.ts`; подмодули `notifications/*` (фасад `NotificationRepo`) и `clanwar/*` (фасад `ClanwarRepo`) | Единственный слой с SQL-запросами; преобразует ошибки SQLite в `DatabaseError`. `NotificationRepo` делегирует в `notifications/{types,sharedSql,notificationOutboxStore,notificationDeliveryStore,notificationSyncOutageReconciler,notificationMigrationStore,notificationFailedQueueStore,notificationHealthReader}.ts`; `ClanwarRepo` — в `clanwar/{types,clanwarWriteStore,clanwarReportQueries,clanwarAnalyticsQueries,clanwarViewQueries}.ts` |
| `src/events/` | Дискриминируемое объединение `ApplicationEvent` и стабильные ключи `getApplicationEventKey` | Чистые типы и функции ключей дедупликации; не зависят от БД и форматтеров |
| `src/domainEvents/` | Сериализация/десериализация payload, `eventNotificationPolicy`, `DomainEventRecorder`, `DomainEventWorker` | Записывает доменные события в одной транзакции с источником; материализует их в outbox |
| `src/analytics/` | Сравнительные и ростерные анализаторы (`clanwar*`, `raid*`) | Чистые вычисления поверх данных из репозиториев и моделей |
| `src/reports/` | HTML-форматтеры отчётов, нарушений, напоминаний и системных алертов | Формируют текст уведомлений; не отправляют сообщения и не управляют транзакциями |
| `src/notifications/` | `NotificationService` (фасад) + подмодули контрактов/материализации, `htmlMessageSplitter.ts`, `NotificationWorker`, `TelegramGateway` (`GrammyTelegramGateway`) | Материализует события в таблицу `notifications` и доставляет outbox через `TelegramGateway`. `NotificationService` делегирует в `{notificationContracts,notificationFormatterRegistry,subscriptionRenderSettingsResolver,notificationOutboxWriter,legacyNotificationHandler}.ts` и `materializers/{roster,battleReport,reminder,systemAlert}EventMaterializer.ts` |
| `src/telegram/` | `TelegramBotService` (этап 1 декомпозиции), команды/view-модули, парсер команд/callback, клавиатуры, `AttackGuideCatalog` | Обрабатывает входящие команды/кнопки через `grammY`; управляет подписками в транзакциях. Из `TelegramBotService` выделены `telegramApiAdapter.ts`, `updateRetryRunner.ts`, `chatAccessGuard.ts` и `chatLifecycleHandler.ts` |
| `src/logging/` | Конфигурация `pino` (`logger.ts`) | Единая точка создания логгера и санитизации секретов |
| `src/common/` | Иерархия `AppError`, `Clock` (`SystemClock`/`FakeClock`), `formatUtils.ts` | Общие утилиты без зависимостей от слоёв приложения |

## Композиция и жизненный цикл

### Запуск (`src/cli.ts` → `src/main.ts` → `src/app/application.ts`)

1. `src/cli.ts` передаёт `process.argv.slice(2)` в `main()` и завершает процесс с возвращённым кодом (`EXIT_OK = 0`, `EXIT_FAILURE = 1`).
2. `main()` сначала вызывает `loadConfigFromArgs()`, читая `config.json` (или путь из `argv[0]`) и `.env`.
3. Затем `main()` создаёт корневой логгер (`createLogger()` с передачей загруженных секретов и учётом `LOG_LEVEL`/`LOG_FORMAT` из `.env`), `ShutdownCoordinator` и подписывается на сигналы `SIGINT` и `SIGTERM`.
4. `createApplication()` инициализирует компоненты в строгом порядке (при ошибке уже открытые ресурсы закрываются в обратном порядке через `cleanups`):
   - захватывает эксклюзивную блокировку единственного экземпляра `acquireDatabaseInstanceLock()` на sidecar-файле `<database.path>.lock` (пропускается для `:memory:`); при активном другом экземпляре немедленно завершается с `InstanceLockError` до открытия БД и запуска циклов;
   - открывает единственное соединение `Database` и применяет миграции `MigratorManager.migrate()`;
   - загружает каталог видео-гайдов `loadAttackGuideCatalog()` (при ошибке чтения/парсинга/валидации логирует её с уровнем `error` и продолжает запуск с `AttackGuideCatalog.unavailable()`);
   - создаёт `CocApiClient` с привязкой к `coordinator.signal`;
   - создаёт 8 репозиториев (`ClansRepo`, `ClanwarRepo`, `ClanwarsLeagueRepo`, `RaidRepo`, `SubscriptionRepo`, `DomainEventsRepo`, `NotificationRepo`, `SyncOutageRepo`);
   - собирает `NotificationWorker`, `NotificationService`, `DomainEventWorker` и `DomainEventRecorder`;
   - создаёт сервисы синхронизации в фиксированном порядке (`src/app/application.ts:192-213`): `ClanInfoService`, `ClanwarLeagueService`, `ClanwarService`, `RaidService` (`ClanwarLeagueService` идёт раньше `ClanwarService`, чтобы авторитетные метаданные `cwl` записывались до обычных КВ);
   - создаёт `ClanManager` и `TelegramBotService`;
   - регистрирует `closers` (`instanceLock`, `sqlite`, `cocHttpPool`) и `stopActions` (`domainEventWorker`, `telegramBotService`, `notificationWorker`).
5. `app.start()` запускает 4 асинхронных цикла через `coordinator.startLoop()`:
   - `syncLoop` → `clanManager.syncAll(signal)`
   - `notificationWorker` → `notificationWorker.run(signal)`
   - `telegramBotService` → `telegramBotService.start(signal)`
   - `domainEventWorker` → `domainEventWorker.run(signal)`

### Остановка (`src/app/shutdownCoordinator.ts`)

`ShutdownCoordinator` использует единый `AbortController` и бюджет остановки `DEFAULT_SHUTDOWN_BUDGET_MS = 15_000` (15 секунд; при деплое в Compose `stop_grace_period: 30s`).

1. При `SIGINT`, `SIGTERM`, вызове `shutdown()` или необработанной ошибке любого цикла (`crashed = true`) отменяется общий `AbortSignal`.
2. Одновременно запускаются зарегистрированные `stopActions` (`domainEventWorker.requestStop()`, `telegramBotService.stop()`, `notificationWorker.requestStop()`) и ожидание завершения всех 4 циклов.
3. После завершения циклов последовательно вызываются `closers` в обратном порядке регистрации: сначала `cocHttpPool` (`cocApiClient.close()`), затем `sqlite` (`db.close()`), затем `instanceLock` (`instanceLock.release()`).
4. При превышении 15-секундного бюджета координатор пишет запись уровня `fatal`, сбрасывает буфер логгера (`logger.flush()`) и принудительно завершает процесс с кодом `1`.

## Конфигурация и секреты (`src/config/`)

### `config.json` (`src/config/configSchema.ts`)

Конфигурационный файл содержит только несекретные параметры и валидируется схемой `jsonConfigSchema` (`zod`):

| Ключ JSON | Поле `AppConfig` | Тип | Значение по умолчанию | Назначение |
| --- | --- | --- | --- | --- |
| `api.use_tunnel` | `useTunnel` | `boolean` | `false` | Использовать `tunnel_base_url` вместо `base_url` |
| `api.tunnel_base_url` | `tunnelBaseUrl` | `string` | `'https://localhost:8080/v1'` | URL локального SSH-туннеля (при `use_tunnel: true` — валидный `https://`-URL с loopback-хостом `localhost`, `127.0.0.1`, `::1`, `[::1]`) |
| `api.base_url` | `baseUrl` | `string` | `'https://api.clashofclans.com/v1/'` | Прямой базовый URL Clash of Clans API (валидный `https://`-URL) |
| `database.path` | `databasePath` | `string` | `'data/database.sqlite'` | Путь к файлу SQLite (непустой) |
| `database.migrations_path` | `migrationPath` | `string` | `'migrations'` | Каталог `.sql`-миграций (непустой) |
| `database.snapshot_retention_days` | `snapshotRetentionDays` | `number` (int `>= 1`) | `90` | Срок хранения старых `clan_snapshots`, `player_snapshots` и закрытых `sync_outages` в днях (последние снапшоты каждого клана и игрока всегда сохраняются) |
| `telegram.attack_guides_path` | `attackGuidesPath` | `string` | `'resources/telegram/attack_guides.json'` | Путь к JSON-каталогу видео-гайдов (непустой) |
| `limits.max_tracked_clans` | `maxTrackedClans` | `number` (int `>= 1`) | `20` | Максимальное число отслеживаемых кланов на инстанс ClashBot |

Относительные пути внутри `config.json` разрешаются относительно текущего рабочего каталога процесса (`process.cwd()`), а не каталога `config.json`. Шаблон файла — [`config.example.json`](../config.example.json).

### Переменные окружения и `.env` (`src/config/loadConfig.ts`)

`loadConfigFromArgs()` берёт путь к конфигу из `argv[0]` или `DEFAULT_CONFIG_PATH = 'config.json'`. Файл `.env` ищется в одном каталоге с `config.json` (`path.dirname(path.resolve(configPath))`) и не является обязательным:

- `parseDotEnv` принимает строки вида `KEY=value`:
  - удаляет ведущий UTF-8 BOM (`\uFEFF`) в начале файла и обрезает `\r` в конце строк (LF и CRLF);
  - пропускает пустые/пробельные строки и строки комментариев `#` (включая комментарии с ведущими пробелами);
  - обрезает пробелы вокруг ключа и вокруг некавыченных значений;
  - поддерживает парные внешние одинарные (`'...'`) и двойные (`"..."`) кавычки со снятием внешних кавычек и сохранением внутренних пробелов, выбрасывая `ConfigError` при незакрытой/непарной кавычке или некорректной строке (без `=` или с пустым ключом);
  - экранирование, встроенные (inline) `#`-комментарии в значении и многострочные значения не поддерживаются.
- `loadDotEnv` записывает в окружение только те ключи, которые ещё не заданы (переменные процесса/контейнера имеют приоритет над `.env`).

Обязательные секреты (`envSecretsSchema`):
- `SUPERCELL_TOKEN` — Bearer-токен Clash of Clans API (непустая строка с непробельными символами);
- `TELEGRAM_TOKEN` — токен бота Telegram (непустая строка с непробельными символами).

Опциональные переменные окружения логгера (`src/logging/logger.ts`):
- `LOG_LEVEL` — `fatal | error | warn | info | debug | trace | silent` (по умолчанию `info`);
- `LOG_FORMAT` — значение `pretty` включает `pino-pretty` (по умолчанию JSON в `stdout`).

## Клиент Clash of Clans API (`src/api/`)

`CocApiClient` (`src/api/cocApiClient.ts`) использует `undici` (`fetch` + `Agent`) с таймаутом `DEFAULT_COC_API_TIMEOUT_MS = 20_000` (20 секунд) на запрос и двойным связыванием `AbortSignal` (общего сигнала остановки и сигнала вызова).

- **Заголовки**: `Authorization: Bearer <SUPERCELL_TOKEN>`, `Accept: Application/json`.
- **TLS и туннель**: конструктор `CocApiClient` (как и `loadConfig`) валидирует активный базовый URL и выбрасывает `ConfigError` при `http://`, невалидном URL, URL с учётными данными или non-loopback адресе в режиме туннеля. При `useTunnel: false` требуется `https://`-URL и используется стандартный `Agent` с проверкой TLS; при `useTunnel: true` требуется `https://`-URL с loopback-хостом (`localhost`, `127.0.0.1`, `::1`, `[::1]`) и создаётся изолированный `Agent({ connect: { rejectUnauthorized: false } })` только для клиента туннеля.
- **Теги и URL**: `encodeClanTag` гарантирует префикс `#` и URL-кодирование; `buildEndpointUrl` нормализует слэши на стыке `baseUrl` и пути.

Используемые endpoint'ы (`ClashOfClansApi`):

| Метод клиента | Endpoint | Поведение при `404` / отсутствии данных |
| --- | --- | --- |
| `getCompleteClanData` | `GET /clans/{tag}` | `404` → `null` |
| `getCompleteRaidData` | `GET /clans/{tag}/capitalraidseasons?limit=1` | `404`, пустой `items: []` или `state === 'scheduled'` → `null` |
| `getCompleteRaidSeasons` | `GET /clans/{tag}/capitalraidseasons?limit=4` (`DEFAULT_RAID_SEASONS_LIMIT = 4`) | `404` или пустой `items: []` → `[]`; элементы со `state === 'scheduled'` пропускаются, для остальных валидируются `members` и таймстампы |
| `getCompleteClanwarData` | `GET /clans/{tag}/currentwar` | `state === 'notInWar'` → `null`; `403` пробрасывается как `CocApiError` |
| `getCompleteClanwarsLeagueData` | `GET /clans/{tag}/currentwar/leaguegroup` + раунды `GET /clanwarleagues/wars/{warTag}` | `404` на группе или неактивном сезоне → `null`; пропускает `warTag === '#0'` и уже завершённые раунды из опции `completedRoundNumbers` (сохраняя исходный 1-based `roundNumber = roundIndex + 1`), переиспользует ответы `getLeagueWarRound(warTag)` через опциональный `CwlWarRoundCache` на цикл синхронизации и выбирает первый найденный раунд с участием целевого клана |

Все ответы `200 OK` валидируются схемами `zod` (`src/api/schemas.ts`) до любых записей в SQLite и генерации доменных событий: обязательные теги кланов, игроков и защитников должны быть непустыми и начинаться с `#` (без подстановок `'unknown'`/`''`), `getCompleteClanData` сверяет `clan.tag` с запрошенным тегом без учёта регистра, а для активных войн (`preparation`, `inWar`, `warEnded`) и не-`scheduled` рейдовых сезонов требуются валидные ненулевые временные метки (`parseApiTimeToUnix(...) > 0`); для `notInWar`, `scheduled` и необязательных декоративных полей сохраняется мягкая обработка. Ошибки классифицируются в `CocApiError` (`src/api/errors.ts`) со следующими `kind`:
- **Повторяемые (`retryable: true`)**: `network`, `timeout`, `rate_limit` (HTTP `429` с разбором заголовка `Retry-After`), `server_error` (`5xx`).
- **Неповторяемые (`retryable: false`)**: `forbidden` (`403`), `not_found` (`404`), `unexpected_status`, `invalid_json`, `invalid_schema`.

Временные метки API в формате `YYYYMMDDTHHMMSS[.fff]Z` преобразуются в Unix timestamp в секундах (`src/api/timeParser.ts`). Форматирование дат и времени для сообщений Telegram выполняется в часовом поясе подписки (`timezone_offset_hours`, по умолчанию `UTC+3`) с явным указанием `(UTC+N)` / `(UTC-N)` (`formatUnixToDateTime` / `formatUnixToDate` / `formatUtcOffset` в `src/common/formatUtils.ts`).

## Цикл синхронизации (`ClanManager` и `SyncService`)

### Сервисы синхронизации

Все фоновые синхронизаторы реализуют интерфейс `SyncService` (`getServiceName()`, `updateData(clanTag, signal)` и опциональные хуки границ цикла `beginSyncCycle?()` / `endSyncCycle?()`):

1. `ClanInfoService` — запрашивает состав и параметры клана; в одной транзакции сохраняет клан, игроков и снимки (`clans`, `players`, `clan_snapshots`, `player_snapshots`), обновляет `clan_memberships` и порождает события входа, выхода и смены игровой роли. При самой первой синхронизации клана (`activeMemberships.length === 0 && latestPlayerStates.length === 0`) события не генерируются (`isInitialSync`), чтобы не рассылать весь стартовый состав. Пустой ответ `null` трактуется как ошибка синхронизации.
2. `ClanwarLeagueService` — запускается раньше `ClanwarService`, чтобы авторитетные метаданные `cwl` (`war_type = 'cwl'`, `season_id`, `round_number`) фиксировались в `wars` до синхронизации обычных КВ. Синхронизирует сезон CWL, состав и все найденные раунды с двухуровневым кэшированием: до обхода `rounds` загружает из БД уже завершённые (`state = 'warEnded'` и `is_complete = 1`) раунды сезона для клана и пропускает их опрос (сохраняя исходный `roundNumber = roundIndex + 1`), а в рамках одного цикла `ClanManager.syncAll` переиспользует ответы `getLeagueWarRound(warTag)` через `CwlWarRoundCache` (с автоматическим сбросом в `endSyncCycle()`, поэтому активные раунды `preparation` / `inWar` между циклами не кэшируются). Отсутствие активного сезона (`null`) считается штатным успешным результатом.
3. `ClanwarService` — синхронизирует текущую обычную войну (`wars`, `war_clans`, `war_members`, `attacks`). Ответ `notInWar` и закрытый журнал войн (`403`, если это не `accessDenied.invalidIp` и не `invalid authorization`) считаются штатным успешным результатом без записи сбоя.
4. `RaidService` — запрашивает до 4 последних рейдовых сезонов (`getCompleteRaidSeasons`, `capitalraidseasons?limit=4`) для восстановления пропущенной после простоя истории. Все исторические завершённые сезоны (`index > 0`), а также ранее не наблюдавшийся в `ongoing` последний сезон (`index = 0`), завершившийся более 24 часов назад (`RAID_ENDED_REPORT_FRESHNESS_WINDOW_SECONDS = 86_400`), сохраняются тихо (`is_complete = 1`, `raids_ended` через `recordSkipped` без отправки запоздалых отчётов); актуальный сезон (`index = 0`) генерирует напоминания и `raids_ended` в обычном режиме. Перед сохранением `player_raid_snapshots` гарантирует наличие записей игроков через `clansRepo.insertMinimal(playerTag, playerName, { preserveExistingName: true })` в той же транзакции (сохраняя имя участника из рейдового ответа CoC API только для новых гостей и плейсхолдера `'Unknown Player'`, не перезаписывая уже известные ники из `ClanInfoService`). Штатное отсутствие данных рейда (`[]` / `null`: `404`, пустой `items: []` или только `state === 'scheduled'`) считается успешным пустым результатом без ретраев и без записи сбоя.

### Оркестрация в `ClanManager` (`src/services/clanManager.ts`)

| Параметр | Значение по умолчанию | Назначение |
| --- | --- | --- |
| `cycleIntervalMs` | `15 * 60 * 1000` (15 мин) | Целевой интервал опроса каждого отслеживаемого клана по расписанию `next_due` (без накопления дрейфа от длительности обхода) |
| `clanLoadRetryDelayMs` | `30 * 1000` (30 с) | Пауза при `DatabaseError` во время чтения списка отслеживаемых кланов |
| `retryPolicy` | `maxAttempts = 3`, `initialDelayMs = 2000`, `linear` | Повторы отдельного сервиса (задержка `2 с` перед 2-й и `2 с` перед 3-й попыткой) |
| `retentionCleanupIntervalMs` | `24 * 60 * 60 * 1000` (24 ч) | Интервал фоновой очистки устаревших `clan_snapshots`, `player_snapshots` и закрытых `sync_outages` старше `database.snapshot_retention_days` (с сохранением последних снапшотов) |

На каждой итерации `syncAll()`:
1. Загружает активные теги кланов через `clansRepo.getTrackedClans()` (`tracking_enabled = 1`), очищает из `nextDueByClan` снятые с отслеживания кланы и выбирает созревшие кланы (`due <= now`), ставя впервые обнаруженные кланы в начало очереди.
2. При наличии созревших кланов вызывает `beginSyncCycle?.()` у сервисов, последовательно обходит пары `(clanTag, service)` и после завершения клана пересчитывает его `next_due` от планового времени слота (`scheduledDue + cycleIntervalMs`), а по выходу из цикла (включая `AbortSignal` и пробуждение `notify()`) гарантированно вызывает `endSyncCycle?.()` в `finally` для сброса циклического кэша. При перерасходе интервала (`overrun`) пропущенные слоты перескакиваются до ближайшего будущего слота без серии догоняющих циклов.
3. Прерывание по `AbortSignal` выбрасывает `AbortError` и завершает цикл без инкремента сбоев.
4. Если сервис исчерпал попытки (`!result.successFlag`), `ClanManager` в отдельной транзакции регистрирует/инкрементирует открытый эпизод в `sync_outages` и записывает `SyncFailureEvent`.
5. При успешном результате (`result.successFlag`) проверяется открытый эпизод `sync_outages`; если он был открыт, эпизод закрывается (`recovered_at`) и в той же транзакции записывается `SyncRecoveryEvent`.
6. При старте и далее раз в `24` часа (`retentionCleanupIntervalMs`) `ClanManager` в одной транзакции SQLite очищает устаревшие `clan_snapshots`, `player_snapshots` и закрытые `sync_outages` старше `database.snapshot_retention_days`, сохраняя последний снапшот каждого клана и каждой пары `(player_tag, clan_tag)` и не затрагивая `domain_events` и `notifications`.
7. Между слотами `ClanManager` спит до ближайшего `next_due` среди отслеживаемых кланов (или `cycleIntervalMs`, если отслеживаемых кланов нет). Вызов `clanManager.notify()` (выполняемый `TelegramBotService` после коммита `/link`) немедленно пробуждает ожидание или перечитывает список сразу после завершения текущего клана, запуская первичную синхронизацию нового клана без повторного запуска ещё не созревших кланов.

## Кросс-слойные инварианты и поток событий

Сквозная цепочка доставки работает поверх двух SQLite-очередей без внешнего брокера сообщений ([ADR-0005](adr/0005-transactional-outbox-and-subscription-generations.md)):

```text
SyncService / ClanManager
  └─► TransactionManager.retryInTransaction()
        ├─ запись доменного состояния (wars / raids / players / sync_outages)
        └─ DomainEventRecorder.recordAll() ──► domain_events + domain_event_destinations (с subscription_id)
                                                     │
                                                     ▼ (commit; worker опрашивает раз в 1 с)
DomainEventWorker
  └─► TransactionManager.retryInTransaction()
        ├─ условный атомарный захват destination: markMaterialized (WHERE status = 'pending', changes === 1)
        ├─ десериализация payload (zod) → NotificationService.materialize() (форматтеры + аналитика)
        └─ запись в outbox notifications (ON CONFLICT DO NOTHING) ──► commit ──► пробуждение NotificationWorker.notify()
                                                     │
                                                     ▼ (вне транзакции)
NotificationWorker
  ├─ восстановление зависших sending-записей (при старте — всех; перед батчем — по TTL claimed_at <= now - claimTtlSeconds)
  ├─ отмена просроченных pending-напоминаний (expires_at <= now → cancelled) и пар SyncFailureEvent/SyncRecoveryEvent при недоставленном сбое
  ├─ выборка пачки pending в round-robin порядке по (chat_id, message_thread_id) со строгим порядком частей part_index
  ├─ атомарный захват записи: claimForSending (status = 'sending', claimed_at = now WHERE status = 'pending' AND (expires_at IS NULL OR expires_at > now))
  ├─ HTTP sendMessage через TelegramGateway (grammY Api)
  └─ markAsSent / migrateChat+requeue (при 400 migrate_to_chat_id) / reschedule (или cancel при неактивной подписке либо истечении expires_at до следующей попытки) / markAsFailed (+ автоотключение подписки аналогично /unlink при постоянной недоступности назначения) (только из status = 'sending')
```

Ключевые системные инварианты:
- **Атомарность событий и снимка получателей**: `domain_events` и `domain_event_destinations` (включая `subscription_id` поколения подписки) сохраняются в той же транзакции, что и изменение состояния клана/войны/рейда/сбоя.
- **Чистые транзакции**: транзакции в `TransactionManager` строго синхронны (`better-sqlite3`, проверка на `PromiseLike` на уровне типов и в runtime); сетевые вызовы CoC API и Telegram выполняются только за пределами транзакций.
- **Один активный процесс на файл БД**: запуск второго экземпляра ClashBot поверх той же файловой SQLite-базы программно блокируется на старте в `createApplication()` через эксклюзивную блокировку ОС на sidecar-файле `<database.path>.lock` (`acquireDatabaseInstanceLock` в `src/database/instanceLock.ts`, ошибка `InstanceLockError` до запуска фоновых циклов). Блокировка использует отдельный файл и не конфликтует с WAL и онлайн-бэкапом `scripts/backup-sqlite.sh`; при штатной остановке снимается после `db.close()`, а при аварийном падении автоматически освобождается ядром ОС без ручной очистки. Внутри процесса гонки между `/unlink` и воркерами закрыты условным атомарным захватом (`markMaterialized` в `DomainEventWorker`, `claimForSending` со статусом `'sending'` и `claimed_at` в `NotificationWorker`), а зависшие `'sending'`-записи восстанавливаются при старте воркера и по TTL (`claimTtlSeconds = 60` по умолчанию) с проверкой активности `subscription_id` в `clan_subscriptions`.
- **Семантика доставки `at-least-once`**: при падении процесса или сбое БД после успешного `sendMessage`, но до `markAsSent`, запись остаётся в `'sending'` и после восстановления (при рестарте или по истечении `claimTtlSeconds`) будет поставлена в `'pending'` и отправлена повторно (если подписка всё ещё активна). Отмена подписки через `/unlink` отменяет `pending`-записи по `subscription_id` и не допускает нового захвата или новой попытки повтора; уже захваченный (`'sending'`) HTTP-запрос считается in-flight и может завершиться.

Детальные контракты слоёв вынесены в SSOT-документы:
- схема SQLite, миграции `001`–`017`, `PRAGMA` и контракты репозиториев → [`docs/database.md`](database.md);
- каталог `ApplicationEvent`, payload, матрица доставки по категориям уведомлений, контрольные точки, форматтеры и дедупликация → [`docs/reports.md`](reports.md);
- входящий бот `TelegramBotService`, команды `/start`, `/war`, `/cwl`, `/raid`, `/clan`, `/help`, `/link`, `/unlink`, права, форумные темы и `TelegramGateway` → [`docs/telegram.md`](telegram.md).

## Логирование и обработка ошибок

- **Логирование (`src/logging/logger.ts`)**: `pino` пишет структурированные логи в `stdout` (JSON по умолчанию для контейнера, `pino-pretty` при `LOG_FORMAT=pretty`). Настроено редактирование полей (`supercellToken`, `telegramToken`, `token`, `authorization`/`Authorization`, вложенных `*.headers.authorization` и др.) и санитизация секретов (`Bearer ...`, `bot<id>:<token>` и `bot<id>%3A<token>`, актуальных значений `SUPERCELL_TOKEN` / `TELEGRAM_TOKEN`, с ограничением глубины `'[MaxDepth]'`) в `msg`, строковых полях, сериализаторах `err` / `error` и на границах описания ошибок (`sanitizeSecretString` / `describeError`).
- **Иерархия ошибок (`src/common/errors.ts`)**: базовый `AppError` (`code`, `context`, `cause`) и специализированные `ConfigError`, `ValidationError`, `AbortError`, `DatabaseError` (с `sqliteCode` и `isBusy()`), `InstanceLockError` (`databasePath`, `lockPath`), `DomainError`, `ExternalApiError` (`statusCode`, `retryable`).
- **Реакция на сбои**: ошибка отдельного сервиса синхронизации не валит приложение — она фиксируется в `SyncResult` и `sync_outages`. Неперехваченное исключение в любом из 4 фоновых циклов (`syncLoop`, `domainEventWorker`, `notificationWorker`, `telegramBotService`) логируется с уровнем `fatal` и инициирует остановку процесса с кодом возврата `1`.
- **Восстановление в воркерах**: `DomainEventWorker` (пачки до 100, опрос раз в 1 с) при ошибке материализации переносит destination экспоненциальным backoff (от 1 с до 3600 с), на 5-й ошибке пишет алерт уровня `error`, но оставляет строку `pending` для дальнейших повторов. Политика доставки `NotificationWorker` описана в [`docs/reports.md`](reports.md) и [`docs/telegram.md`](telegram.md).

## Смежные документы

- [`GLOSSARY.md`](../GLOSSARY.md) — канонические термины предметной области.
- [`docs/database.md`](database.md) — SQLite, транзакции, миграции и репозитории.
- [`docs/reports.md`](reports.md) — события, отчёты, напоминания и outbox-политика.
- [`docs/telegram.md`](telegram.md) — `TelegramBotService`, права, форумные темы и `TelegramGateway`.
- [`docs/deployment.md`](deployment.md) — Docker, GHCR, деплой, SSH-туннель и бэкапы SQLite.
- [`docs/roadmap.md`](roadmap.md) — подтверждённое состояние AS-IS и известные ограничения.
- [`docs/adr/`](adr/0001-typescript-nodejs-stack.md) — зафиксированные архитектурные решения (`0001`–`0006`).
