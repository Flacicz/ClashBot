# База данных SQLite

## Подключение и базовые параметры (`src/database/database.ts`)

ClashBot хранит состояние отслеживаемых кланов, историю, подписки, доменные события и outbox-очередь в одном файле SQLite. Каталог видео-гайдов в БД не хранится — он загружается при старте из JSON.

При открытии `Database` (`better-sqlite3`) применяет обязательные настройки соединения:

```sql
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
```

- **Одно соединение и один процесс**: приложение делит одно соединение `better-sqlite3` между всеми кооперативными циклами в одном процессе Node.js ([ADR-0002](adr/0002-single-loop-better-sqlite3.md)). Запуск второго экземпляра ClashBot на ту же файловую БД блокируется при старте через `acquireDatabaseInstanceLock()` (`src/database/instanceLock.ts`): используется эксклюзивная файловая блокировка ОС (`PRAGMA locking_mode = EXCLUSIVE` + `BEGIN EXCLUSIVE` без записи страниц) на отдельном sidecar-файле `<dbPath>.lock` плюс внутрипроцессный реестр канонических путей. Блокировка не затрагивает саму БД (совместима с `WAL` и онлайн-бэкапом `scripts/backup-sqlite.sh`), пропускается для `:memory:`, освобождается при штатном завершении после `db.close()` и автоматически снимается ядром ОС при аварийном падении процесса без ручной очистки файла `.lock`.
- **Время**: все временные поля хранятся как Unix timestamp в секундах (`INTEGER`), значения по умолчанию — `strftime('%s', 'now')`.

## Транзакции и политика повторов

### `TransactionManager` и `TransactionGuard` (`src/database/transactionManager.ts`)

- Записывающие операции выполняются через `transactionManager.retryInTransaction(operation)` между `BEGIN IMMEDIATE` и `COMMIT`.
- При ошибке (включая исключение после начала транзакции) `TransactionGuard.rollback()` откатывает изменения.
- **Строгая синхронность**: `operation` не может возвращать `PromiseLike` — это проверяется на уровне типов TypeScript и в runtime (возврат промиса немедленно прерывается ошибкой `DatabaseError` с `SQLITE_MISUSE` и откатом). Внешние HTTP-вызовы к CoC API и Telegram внутри транзакций исключены.
- **Повтор при `SQLITE_BUSY`**: если SQLite возвращает `SQLITE_BUSY` или `SQLITE_BUSY_*` (например, при внешнем онлайн-бэкапе), `TransactionManager` повторяет транзакцию согласно `RetryPolicy` (`src/database/retryPolicy.ts`). По умолчанию: до `3` попыток с линейной задержкой от `100 мс` (`100 мс` перед 2-й попыткой, `200 мс` перед 3-й) через `Atomics.wait`.
- **Обработка ошибок**: `src/database/sqliteErrors.ts` (`toDatabaseError`) переводит исключения `better-sqlite3` в типизированный `DatabaseError` с сохранением `sqliteCode`.

## Миграции (`MigratorManager` и `ForeignKeysGuard`)

### Протокол применения (`src/database/migratorManager.ts`)

1. До цикла применения файлов создаётся таблица `schema_migrations`.
2. Читается каталог `database.migrations_path` (по умолчанию `migrations/`, в контейнере `/app/migrations`). Наличие любого не-`.sql` файла или подкаталога, а также пустой каталог (`0` `.sql`-файлов) немедленно выбрасывают `DatabaseError` и останавливают запуск до старта фоновых циклов.
3. Список `.sql`-файлов сортируется лексикографически по имени.
4. До применения каких-либо файлов выполняются проверки комплектности каталога и совместимости БД:
   - проверяется наличие обязательной последней известной приложению миграции (`EXPECTED_LATEST_MIGRATION_VERSION = '017_sqlite_integrity_constraints.sql'`); для изолированных unit-тестов с синтетическими каталогами это ожидание можно переопределить или отключить (`null`) через опцию `requiredMigrationVersion` в `MigratorManagerOptions`;
   - проверяется, что все уже записанные в `schema_migrations` версии присутствуют в каталоге миграций; при обнаружении неизвестных приложению версий (например, при несогласованном откате кода) выбрасывается `DatabaseError` со списком отсутствующих версий. Контрольные суммы файлов при этом не вычисляются и схема `schema_migrations` не меняется.
5. Для каждого файла в одной транзакции `BEGIN IMMEDIATE`:
   - проверяется, записано ли имя файла в `schema_migrations.version` (если да — файл пропускается);
   - выполняется SQL файла (`db.connection.exec()`);
   - выполняется `PRAGMA foreign_key_check` по всей базе; при наличии любого нарушения связей транзакция откатывается;
   - имя файла записывается в `schema_migrations.version` до `COMMIT`.
6. При любой ошибке транзакция откатывается, `migrate()` выбрасывает `DatabaseError` и приложение завершает старт с кодом `1`.

### Управление внешними ключами (`src/database/foreignKeysGuard.ts`)

- По умолчанию перед транзакцией мигратор проверяет `requireForeignKeysEnabled()` (`PRAGMA foreign_keys = ON`), чтобы корректно работали `ON DELETE CASCADE` и остальные ограничения.
- Исключения — миграции, пересобирающие таблицы, на которые ссылаются внешние ключи (`003_clan_info_schema_v1_to_v2.sql` для `clans`, `016_subscription_presets_and_categories.sql` для `domain_event_destinations` / `clan_subscriptions` и `017_sqlite_integrity_constraints.sql` для `wars` / `player_raid_snapshots`). Для них `ForeignKeysGuard` отключает `PRAGMA foreign_keys = OFF` **строго до** начала транзакции; целостность итоговых связей проверяется `PRAGMA foreign_key_check` **внутри** транзакции; после `COMMIT` вызывается `restore()`, а при исключении — `restoreBestEffort()` (ошибка восстановления логируется, а наружу уходит исходная ошибка).

### Правила эволюции схемы

- Уже применённые файлы `001`–`017` изменять запрещено ([ADR-0004](adr/0004-sqlite-drop-in-compatibility.md)). Новые изменения схемы добавляются только новым `.sql`-файлом с возрастающим числовым префиксом (`018_...`), с одновременным обновлением `EXPECTED_LATEST_MIGRATION_VERSION` в `MigratorManager`.
- SQL-файлы миграций не должны содержать собственных `BEGIN`, `COMMIT`, `ROLLBACK` или переключения `PRAGMA foreign_keys`, чтобы не нарушать транзакционный протокол `MigratorManager`.
- Если новая миграция требует пересборки таблицы при `foreign_keys = OFF`, необходимо явно расширить политику в `MigratorManager` и добавить интеграционный тест обновления заполненной БД.

### Применённые миграции (`migrations/001`–`017`)

| Версия | Содержание |
| --- | --- |
| `001_initial_schema.sql` | Первоначальные таблицы схемы v1 |
| `002_war_schema_v1_to_v2.sql` | Переход войн и CWL на схему v2 (`cwl_seasons`, `cwl_season_members`, `wars`, `war_clans`, `war_members`, `attacks`, переименование `clan_info` → `clans`) |
| `003_clan_info_schema_v1_to_v2.sql` | Пересборка `clans`, создание `players`, `clan_memberships`, `clan_snapshots`, `player_snapshots` |
| `004_raid_schema_v1_to_v2.sql` | Таблицы рейдов `clan_raids` и `player_raid_snapshots` |
| `005_notifications_schema_v1_to_v2.sql` | `telegram_chats`, `clan_subscriptions`, `notifications` v2 |
| `006_telegram_topics.sql` | Составной ключ `(chat_id, message_thread_id)` для форумных тем (`0` — общий чат) |
| `007_subscription_audience.sql` | Разделение `clan_subscriptions` по `audience` (`players` \| `management`) |
| `008_clan_tracking.sql` | Добавление `clans.tracking_enabled` (`0` \| `1`) |
| `009_notification_outbox.sql` | Преобразование `notifications` в outbox со статусами доставки; перенос старых записей как `sent` с пустым текстом |
| `010_sync_outages.sql` | Таблица `sync_outages` и частичный уникальный индекс открытого эпизода |
| `011_domain_events.sql` | Таблицы `domain_events` и `domain_event_destinations`, `subscription_id` в `clan_subscriptions`, связь `notifications.domain_event_destination_id` |
| `012_legacy_notification_idempotency.sql` | Частичный уникальный индекс `idx_notifications_legacy_event_destination` для строк без `domain_event_destination_id` |
| `013_notification_claim_status.sql` | Пересборка `notifications`: добавлен статус `'sending'` в `CHECK`, колонка `claimed_at INTEGER` и частичный индекс `idx_notifications_sending` |
| `014_history_completeness.sql` | Добавлены `is_complete` (`0` \| `1`) и `last_observed_at` в `wars` и `clan_raids`, backfill по финальным состояниям (`'warEnded'` / `'ended'`) и индексы `idx_wars_regular_history`, `idx_clan_raids_history` |
| `015_notification_expiry.sql` | Добавлена колонка `expires_at INTEGER` в `notifications`, backfill срока актуальности для активных (`pending` / `sending`) напоминаний `war_reminder` / `raid_reminder` и частичный индекс `idx_notifications_pending_expires_at` |
| `016_subscription_presets_and_categories.sql` | Переход `clan_subscriptions` и `domain_event_destinations` с `audience` на 5 категорий уведомлений (`notify_summaries`, `notify_reminders`, `notify_roster`, `notify_discipline`, `notify_system`), `mirror_rule_enabled` (`1` для перенесённых, `0` по умолчанию для новых) и `timezone_offset_hours` (`-12..14`, дефолт `3`); слияние дублей аудиторий на одной паре `(clan_tag, chat_id, message_thread_id)` с ремапом `subscription_id` и переносом `audience` → `category` |
| `017_sqlite_integrity_constraints.sql` | Дедупликация возможных дублей активных записей `clan_memberships` (`left_at IS NULL`, сохраняется самая свежая запись по `joined_at DESC, id DESC`) и пересоздание `idx_memberships_active` как `UNIQUE`; backfill осиротевших `wars.clan_tag` в `clans` (`tracking_enabled = 0`) и пересборка `wars` с `FOREIGN KEY (clan_tag) REFERENCES clans(tag) ON DELETE NO ACTION`; пересборка `player_raid_snapshots` с `FOREIGN KEY (player_tag) REFERENCES players(tag) ON DELETE NO ACTION` |

## Актуальная схема БД

### Граф связей

```text
clans
 ├── players.clan_tag (ON DELETE SET NULL)
 ├── clan_memberships (ON DELETE CASCADE; player_tag ON DELETE NO ACTION)
 ├── clan_snapshots (ON DELETE CASCADE)
 ├── player_snapshots.clan_tag (ON DELETE SET NULL; player_tag ON DELETE NO ACTION)
 ├── cwl_seasons (ON DELETE CASCADE)
 │    ├── cwl_season_members (ON DELETE CASCADE)
 │    └── wars.season_id (без ON DELETE)
 ├── wars (ON DELETE NO ACTION; FK также на cwl_seasons)
 │    ├── war_clans (ON DELETE CASCADE)
 │    ├── war_members (ON DELETE CASCADE на war_id и war_clan_id)
 │    └── attacks (ON DELETE CASCADE на war_id; FK на attacker/defender_war_clan_id)
 ├── clan_raids (ON DELETE CASCADE)
 │    └── player_raid_snapshots (ON DELETE CASCADE на raid_id; player_tag ON DELETE NO ACTION)
 ├── clan_subscriptions (ON DELETE CASCADE) ── telegram_chats (ON DELETE CASCADE)
 └── sync_outages (ON DELETE CASCADE)

domain_events ── domain_event_destinations (FK на domain_event_id) ── notifications (FK на domain_event_destination_id)
schema_migrations
```

### Кланы и игроки

| Таблица | PK и ключевые ограничения | Поля и FK-политика | Индексы |
| --- | --- | --- | --- |
| `clans` | PK: `tag` (`TEXT`); `CHECK (tracking_enabled IN (0, 1))` | `name`, `description`, `location_id`, `location_name`, `chat_language_id`, `chat_language`, `is_family_friendly` (`DEFAULT 0`), `created_at`, `tracking_enabled` (`DEFAULT 1`) | — |
| `players` | PK: `tag` (`TEXT`) | `name` (`NOT NULL`), `clan_tag` (`FK → clans(tag) ON DELETE SET NULL`), `created_at` | `idx_players_clan_tag (clan_tag)` |
| `clan_memberships` | PK: `id` (`AUTOINCREMENT`) | `clan_tag` (`FK → clans(tag) ON DELETE CASCADE`), `player_tag` (`FK → players(tag) ON DELETE NO ACTION`), `joined_at`, `left_at` (`NULL` = активное членство) | `UNIQUE idx_memberships_active (clan_tag, player_tag) WHERE left_at IS NULL` |
| `clan_snapshots` | PK: `id` (`AUTOINCREMENT`) | `clan_tag` (`FK → clans(tag) ON DELETE CASCADE`), `type`, `members_count`, `clan_level`, `clan_points`, `clan_builder_points`, `clan_capital_points`, `capital_hall_level`, `capital_league_id`, `required_trophies`, `required_builder_base_trophies`, `required_town_hall_level`, `war_frequency`, `is_war_log_public`, `war_win_streak`, `war_wins`, `war_ties`, `war_losses`, `war_league_id`, `created_at` | `idx_clan_snapshots_lookup (clan_tag, created_at DESC)` |
| `player_snapshots` | PK: `id` (`AUTOINCREMENT`) | `player_tag` (`FK → players(tag) ON DELETE NO ACTION`), `clan_tag` (`FK → clans(tag) ON DELETE SET NULL`), `role`, `th_level`, `exp_level`, `clan_rank`, `league_id`, `builder_base_league_id`, `trophies`, `builder_base_trophies`, `donations`, `donations_received`, `created_at` | `idx_player_snapshots_lookup (player_tag, created_at DESC)`, `idx_player_snapshots_clan_history (clan_tag, created_at DESC)` |

### Клановые войны и CWL

| Таблица | PK и ограничения | Поля и FK-политика | Индексы |
| --- | --- | --- | --- |
| `cwl_seasons` | PK: `cwl_season_id` (`AUTOINCREMENT`); `UNIQUE (clan_tag, season_id)` | `clan_tag` (`FK → clans(tag) ON DELETE CASCADE`), `season_id`, `created_at` | `idx_cwl_seasons_clan_tag (clan_tag)` |
| `cwl_season_members` (`WITHOUT ROWID`) | PK: `(cwl_season_id, player_tag)` | `cwl_season_id` (`FK → cwl_seasons(cwl_season_id) ON DELETE CASCADE`), `season_id`, `clan_tag`, `player_tag`, `player_name`, `townhall_level`, `created_at` | `idx_cwl_season_members_id (cwl_season_id)` |
| `wars` | PK: `war_id` (`AUTOINCREMENT`); `UNIQUE (war_uid)`; `CHECK (war_type IN ('regular', 'cwl', 'friendly'))`; `CHECK (is_complete IN (0, 1))` | `war_uid` (формат `${clanTag}_${tag1}_${tag2}_${prepTime}`, где `tag1 <= tag2`), `clan_tag` (`FK → clans(tag) ON DELETE NO ACTION`), `state`, `war_type`, `team_size`, `attacks_per_member` (`DEFAULT 2`), `preparation_start_time`, `start_time`, `end_time`, `season_id` (`FK → cwl_seasons(cwl_season_id)`), `round_number`, `created_at`, `is_complete` (`DEFAULT 0`; `1` при наблюдении в `'warEnded'`), `last_observed_at` | `idx_wars_cwl_season_id (season_id)`, `idx_wars_start (start_time)`, `idx_wars_regular_history (clan_tag, war_type, preparation_start_time DESC)` |
| `war_clans` | PK: `war_clan_id` (`AUTOINCREMENT`); `CHECK (side IN ('home', 'opponent'))`; `UNIQUE (war_id, side)`; `UNIQUE (war_id, clan_tag)` | `war_id` (`FK → wars(war_id) ON DELETE CASCADE`), `side`, `clan_tag`, `clan_name`, `clan_level`, `attacks_count`, `stars`, `destruction_percentage`, `created_at` | `idx_war_clans_war_id (war_id)`, `idx_war_clans_tag (clan_tag)` |
| `war_members` | PK: `war_member_id` (`AUTOINCREMENT`); `UNIQUE (war_id, player_tag)` | `war_id` (`FK → wars(war_id) ON DELETE CASCADE`), `war_clan_id` (`FK → war_clans(war_clan_id) ON DELETE CASCADE`), `player_tag`, `player_name`, `townhall_level`, `map_position`, `created_at` | `idx_war_members_war_id (war_id)`, `idx_war_members_war_clan_id (war_clan_id)`, `idx_members_player (player_tag)` |
| `attacks` | PK: `attack_id` (`AUTOINCREMENT`); `CHECK (stars BETWEEN 0 AND 3)`; `CHECK (order_num > 0)`; `UNIQUE (war_id, order_num)` | `war_id` (`FK → wars(war_id) ON DELETE CASCADE`), `attacker_war_clan_id` (`FK → war_clans(war_clan_id)`), `defender_war_clan_id` (`FK → war_clans(war_clan_id)`), `attacker_tag`, `defender_tag`, `attacker_position`, `defender_position`, `stars`, `destruction_percentage`, `order_num`, `duration`, `created_at` | `idx_attacks_war (war_id)`, `idx_attacks_attacker (attacker_tag)`, `idx_attacks_defender (defender_tag)` |

### Рейдовые выходные

| Таблица | PK и ограничения | Поля и FK-политика | Индексы |
| --- | --- | --- | --- |
| `clan_raids` | PK: `id` (`AUTOINCREMENT`); `UNIQUE (clan_tag, start_time)`; `CHECK (is_complete IN (0, 1))` | `clan_tag` (`FK → clans(tag) ON DELETE CASCADE`), `start_time`, `end_time`, `state`, `total_loot`, `raids_completed`, `total_attacks`, `enemy_districts_destroyed`, `offensive_reward`, `defensive_reward`, `created_at`, `is_complete` (`DEFAULT 0`; `1` при наблюдении в `'ended'`), `last_observed_at` | `idx_clan_raids_clan_tag (clan_tag)`, `idx_clan_raids_history (clan_tag, start_time DESC)` |
| `player_raid_snapshots` | PK: `id` (`AUTOINCREMENT`); `UNIQUE (raid_id, player_tag)` | `raid_id` (`FK → clan_raids(id) ON DELETE CASCADE`), `player_tag` (`FK → players(tag) ON DELETE NO ACTION`), `attacks_count`, `bonus_attacks`, `total_loot`, `created_at` | `idx_player_raid_snapshots_player_tag (player_tag)` |

### Telegram-подписки, события, outbox и служебные таблицы

| Таблица | PK и ограничения | Поля и FK-политика | Индексы |
| --- | --- | --- | --- |
| `telegram_chats` (`WITHOUT ROWID`) | PK: `(chat_id, message_thread_id)` | `chat_id`, `message_thread_id` (`DEFAULT 0`; `0` — общий чат, `> 0` — тема форума), `title`, `created_at` | — |
| `clan_subscriptions` | PK: `subscription_id` (`AUTOINCREMENT`); `UNIQUE (clan_tag, chat_id, message_thread_id)`; `CHECK (notify_* IN (0, 1))`; `CHECK (notify_summaries + notify_reminders + notify_roster + notify_discipline + notify_system > 0)`; `CHECK (mirror_rule_enabled IN (0, 1))`; `CHECK (timezone_offset_hours BETWEEN -12 AND 14)` | `clan_tag` (`FK → clans(tag) ON DELETE CASCADE`), `(chat_id, message_thread_id)` (`FK → telegram_chats ON DELETE CASCADE`), `notify_summaries`, `notify_reminders`, `notify_roster`, `notify_discipline`, `notify_system` (все `DEFAULT 0`), `mirror_rule_enabled` (`DEFAULT 0`; `1` для перенесённых миграцией `016`), `timezone_offset_hours` (`DEFAULT 3`), `created_at` | — |
| `domain_events` | PK: `id` (`AUTOINCREMENT`); `UNIQUE (clan_tag, event_type, event_id)` | `event_type`, `event_id`, `event_payload` (JSON), `payload_version` (`DEFAULT 1`), `clan_tag`, `created_at` | — |
| `domain_event_destinations` | PK: `id` (`AUTOINCREMENT`); `CHECK (category IN ('summaries', 'reminders', 'roster', 'discipline', 'system'))`; `CHECK (status IN ('pending', 'materialized', 'cancelled'))`; `CHECK (attempts >= 0)`; `UNIQUE (domain_event_id, chat_id, message_thread_id, category, subscription_id)` | `domain_event_id` (`FK → domain_events(id)`), `chat_id`, `message_thread_id`, `category`, `subscription_id` (логическая ссылка на поколение подписки без FK), `status`, `attempts`, `next_attempt_at`, `last_error`, `created_at`, `materialized_at`, `cancelled_at` | `idx_domain_event_destinations_pending (status, next_attempt_at, created_at, id)`, `idx_domain_event_destinations_subscription (subscription_id)` |
| `notifications` | PK: `id` (`AUTOINCREMENT`); `CHECK (part_index >= 1 AND part_index <= part_count)`; `CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled'))`; `CHECK (attempts >= 0)`; `UNIQUE (domain_event_destination_id, event_type, event_id, part_index)` | `domain_event_destination_id` (`FK → domain_event_destinations(id)`, `NULL` для исторического пути), `event_type`, `event_id`, `chat_id`, `message_thread_id`, `message_text`, `part_index` (`DEFAULT 1`), `part_count` (`DEFAULT 1`), `status` (`DEFAULT 'pending'`), `attempts`, `next_attempt_at`, `claimed_at` (`NULL`, если запись не в `'sending'`), `expires_at` (`NULL` для бессрочных отчётов и алертов; Unix timestamp границы актуальности для `war_reminder` / `raid_reminder`), `last_error`, `created_at`, `sent_at` | `idx_notifications_pending (status, next_attempt_at, created_at, id)`, `idx_notifications_domain_destination (domain_event_destination_id)`, `UNIQUE idx_notifications_legacy_event_destination (event_type, event_id, chat_id, message_thread_id, part_index) WHERE domain_event_destination_id IS NULL`, `idx_notifications_sending (claimed_at, id) WHERE status = 'sending'`, `idx_notifications_pending_expires_at (expires_at, id) WHERE status = 'pending' AND expires_at IS NOT NULL` |
| `sync_outages` | PK: `id` (`AUTOINCREMENT`); `CHECK (failure_count >= 1)` | `clan_tag` (`FK → clans(tag) ON DELETE CASCADE`), `service_name`, `failure_count`, `started_at`, `recovered_at` (`NULL` = открытый эпизод) | `UNIQUE idx_sync_outages_open (clan_tag, service_name) WHERE recovered_at IS NULL`, `idx_sync_outages_history (clan_tag, service_name, started_at DESC)` |
| `schema_migrations` | Без PK | `version` (`TEXT NOT NULL`), `applied_at` | — |

## Контракты репозиториев (`src/database/repos/`)

Все репозитории изолируют SQLite-запросы, работают поверх одного `Database` / `SqliteConnection` (через `BaseRepository` или `runRepoQuery` из `repoHelpers.ts`) и оборачивают ошибки SQLite в `DatabaseError`.

| Репозиторий | Зона ответственности и ключевые контракты |
| --- | --- |
| `ClansRepo` | `getTrackedClans()` (`tracking_enabled = 1`), `insertMinimalClan()` (имя `'Pending synchronization'`, при конфликте включает `tracking_enabled = 1`), `enableTracking()`, `disableTracking()`, `getLatestSnapshotCreatedAt()` (время последнего снимка `clan_snapshots` по `id DESC`), `getLatestClanSnapshot()` (последний снимок профиля клана: уровень, участники, флаг журнала войн, лига ЛВК и `created_at`), `getActiveRoster()` (активный состав по `clan_memberships.left_at IS NULL` с последними `role`, `th_level`, `clan_rank` из `player_snapshots`), `insertMinimal(tag, name?, options?)` для игроков (при непустом `name` создаёт запись или обновляет `players.name` без изменения `clan_tag`, а с `{ preserveExistingName: true }` — используется в `RaidService` — заменяет только пустое имя или плейсхолдер `'Unknown Player'`, не перезаписывая уже известное имя из `ClanInfoService`; при пустом/отсутствующем `name` вставляет `'Unknown Player'` через `INSERT OR IGNORE`, не затирая уже известное имя), `savePlayerSnapshots()` (дедуплицирует идентичные снапшоты по последнему снимку игрока в клане по 10 отслеживаемым полям и возвращает `Map` id только вновь вставленных строк), `saveCompleteClanData()` (возвращает `snapshotIds`), `deleteExpiredClanSnapshots(cutoff)` (удаляет `clan_snapshots` с `created_at < cutoff`, всегда сохраняя последний снимок `MAX(id)` каждого клана), `deleteExpiredPlayerSnapshots(cutoff)` (удаляет `player_snapshots` с `created_at < cutoff`, всегда сохраняя последний снимок `MAX(id)` каждой пары `(player_tag, clan_tag)`), `getActiveMemberships()`, `saveMembershipChanges()` (закрывает `left_at` + сбрасывает `players.clan_tag = NULL` или создаёт новую запись `clan_memberships`), `getLatestPlayerSnapshots()` (по `MAX(id)`). |
| `ClanwarRepo` | `saveCompleteClanwarData()` (возвращает `ClanwarReference`), `saveClanwar()` (выставляет `is_complete = 1` при `state === 'warEnded'`; при конфликте `war_uid` монотонно сохраняет `is_complete = MAX(is_complete, excluded.is_complete)` и финальный `state = 'warEnded'`, соблюдает строгий приоритет `cwl > regular` — обновляет `war_type`, `season_id`, `round_number`, `attacks_per_member`, `team_size` и временные метки при авторитетном `cwl`-обновлении или уточнении ранее нулевых значений, запрещает даунгрейд `cwl → regular` и затирание заполненных `season_id` / `round_number` значениями `NULL`, обновляет `last_observed_at`), `getWarType()`, `saveClanwarDetails()` (upsert сторон `home`/`opponent`), `saveClanwarAttacks()` (upsert по `(war_id, order_num)`), `replaceClanwarMembers()` (удаляет старых участников стороны и вставляет новых, но **пропускает операцию при пустом входящем массиве**, сохраняя прежний состав), выборки для отчётов, просмотра и аналитики (`getActiveWar`, `getLatestCompletedRegularWar`, `getLatestCompletedRegularWarReference`, `getClanwarStats`, `getBestAttacks`, `getSlackersWithNoAttacks`, `getSlackersWithOneAttack`, `getPlayersWithFirstAttackNotOnMirror`, `getPreviousClanwars` — только `state = 'warEnded' AND is_complete = 1`, `countSkippedIncompleteClanwars` — число отфильтрованных неполных обычных войн с прошедшим `end_time` в рассматриваемом окне, `getClanwarAnalyticsWindowBounds` — временные границы окна аналитики для проверки перекрывающих `sync_outages`). |
| `ClanwarsLeagueRepo` | `saveCompleteCWLData()` (upsert сезона и `INSERT OR IGNORE` участников), `getRoundInfo()` (читает `season_id` и `round_number` из `wars`), `getSeasonProgressSummary()` (читает метку сезона из `cwl_seasons` и считает победы / поражения / ничьи и сумму звёзд строго по завершённым раундам `state = 'warEnded' AND is_complete = 1`), `getLatestCwlObservedAt()` (время последнего наблюдения CWL-войны клана), `getCompletedRoundNumbers(clanTag, seasonId)` (возвращает множество 1-based номеров уже завершённых CWL-раундов `state = 'warEnded' AND is_complete = 1` для пропуска их повторного опроса). |
| `RaidRepo` | `saveCompleteRaidData()` (upsert по `(clan_tag, start_time)` с монотонным `is_complete = MAX(is_complete, excluded.is_complete)`, сохранением финального `state = 'ended'` и обновлением `last_observed_at`; `player_raid_snapshots` по `(raid_id, player_tag)`), `getActiveRaid()` (текущий активный рейд `state = 'ongoing' AND end_time > now` и его `eligible`-когорта), `getLatestCompletedRaid()` (последний завершённый рейд `state = 'ended' AND is_complete = 1`), `getRaidStats()`, `getBestRaidMembers()`, `getRaidSlackers()`, `getRaidComparisonStats()`, `getPreviousRaids()` (только `state = 'ended' AND is_complete = 1`), `getRaidObservationByStartTime()` (проверка прежнего наблюдения сезона по `start_time`), `countSkippedIncompleteRaids()` (неполные рейды с прошедшим `end_time`), `getRaidAnalyticsWindowBounds()` (границы окна аналитики для проверки перекрывающих `sync_outages`). В выборках для нарушений, просмотра `/raid` и сравнения `eligible`-участники вычисляются согласованно по `clan_memberships` как состоявшие в клане на момент начала рейда и не вышедшие до его окончания (`joined_at <= r.start_time AND (left_at IS NULL OR left_at >= r.end_time)`). В `getRaidComparisonStats()` числители и знаменатели всех долевых метрик (`used_attacks`, `available_attacks`, `active_participants`, `eligible_participants`, `participants_with_all_attacks_used`, `participants_without_attacks`) считаются строго по `eligible_members`, а атаки участников вне когорты (`attacks_count > 0` при отсутствии в `eligible_members` — гости, вышедшие до `end_time`, вступившие позже) выносятся в отдельные поля `external_used_attacks` и `external_participants`; `total_loot` остаётся полным (`clan_raids.total_loot`). Запись `player_raid_snapshots` с `attacks_count = 0` трактуется как «не атаковал» (исключена из `active_participants` и `external_participants`, включена в `participants_without_attacks` для `eligible_members`). |
| `SubscriptionRepo` | `saveTelegramChat()`, `deleteTelegramChat()`, `subscribeToChat(chatId, messageThreadId, clanTag, presetOrOptions)` (`INSERT OR IGNORE`, проверяет непустые категории и диапазон `timezone_offset_hours`), `getSubscription()`, `getSubscriptionById()`, `getSubscriptionId()`, `updateSubscriptionCategories()` (отклоняет 0 включённых категорий через `ValidationError`), `updateSubscriptionMirrorRule()`, `updateSubscriptionTimezone()`, `getSubscriptionsForDestination()`, `getSubscriptionSummariesForDestination()` и `getSubscriptionSummary()` (сводка подписки с `clans.name`, последним `clan_snapshots.is_war_log_public` и признаком открытого `sync_outages`), `getSubscriptionsForChat()`, `getDestinationsForClan(clanTag, category)`, `getSubscriptionDestinationsForClan(clanTag, category)` (возвращает `subscriptionId` поколения), `getClanTagsForChat(chatId, messageThreadId)`, `unsubscribeFromChat()` (удаляет подписку, чистит `telegram_chats` при отсутствии других подписок назначения и ставит `clans.tracking_enabled = 0` при отсутствии других подписок клана), `migrateChat(oldChatId, newChatId, newTitle?)` (атомарно переносит `telegram_chats` и `clan_subscriptions` на новый `chat_id` с сохранением `subscription_id`, категорий и настроек, а также дедупликацией пересечений). |
| `DomainEventsRepo` | `appendEvent()` (`INSERT ... ON CONFLICT (clan_tag, event_type, event_id) DO NOTHING RETURNING id`; если событие уже существовало, новые destinations не добавляются), `getPendingDestinations()` (учитывает `next_attempt_at` и `attempts`), `isDestinationPending()`, `markMaterialized()` (условный атомарный захват `WHERE id = ? AND status = 'pending'` с проверкой `changes === 1`), `reschedule()`, `cancelForSubscription(subscriptionId)` (переводит `pending` destinations и связанные `pending` notifications в `'cancelled'`), `migratePendingChatId(oldChatId, newChatId)` (переносит `chat_id` для `pending` destinations). |
| `NotificationRepo` | `enqueueDomainEventIfAbsent()` / `enqueueDomainEventCancelledIfAbsent()` (дедупликация по `(domain_event_destination_id, event_type, event_id, part_index)`, опциональный `expiresAt`), `enqueueIfAbsent()` / `enqueueCancelledIfAbsent()` (исторический путь с `ON CONFLICT ... WHERE domain_event_destination_id IS NULL DO NOTHING`, опциональный `expiresAt`), `reconcileSyncRecoveryForDestination()` и `cancelSupersededSyncOutagePairs()` (атомарная отмена пары `SyncFailureEvent` / `SyncRecoveryEvent` одного `outage_id` и назначения при недоставленном сбое в `pending`/`sending`/`failed` или `pending` destination), `getPending()` (round-robin fairness по `(chat_id, message_thread_id)` через `ROW_NUMBER()`, строгий порядок `part_index`, исключение просроченных `expires_at <= now` и защита `SyncRecoveryEvent` от обгона недоставленного `SyncFailureEvent`), `isPending()`, `claimForSending(id, claimedAt)` (атомарно переводит `pending` → `'sending'` с фиксацией `claimed_at` при `expires_at IS NULL OR expires_at > claimedAt`), `cancelExpiredPending(now)`, `cancelPendingIfExpired(id, now)`, `cancelSendingIfExpired(id, effectiveAt)` (переводят просроченные записи в `'cancelled'` с `last_error = 'notification expired'`), `markAsSent()`, `reschedule()`, `markAsFailed()` (все три обновляют только `status = 'sending'` и сбрасывают `claimed_at = NULL`), `cancelSendingIfSubscriptionInactive()`, `releaseClaimed()`, `recoverAllSending()` и `recoverStaleSending(cutoff)` (восстановление зависших `'sending'`-записей: перевод в `'cancelled'`, если подписка отсутствует в `clan_subscriptions`, иначе возврат в `'pending'` со сбросом `claimed_at = NULL`), `cancelForSubscription()`, `migrateActiveChatId(oldChatId, newChatId)` (переносит `chat_id` для `pending`/`sending` записей с безопасной отменой дублей legacy-индекса), `requeueAfterChatMigration(id, newChatId, nextAttemptAt, error)` (возвращает `'sending'`-запись в `'pending'` с новым `chat_id`), `getFailedNotifications(filter, now)` (сводка и список `failed`-записей с проверкой активности подписки и срока актуальности), `requeueFailed(options)` (безопасный атомарный возврат актуальных `failed`-записей в `'pending'` со сбросом попыток, поддержкой `dryRun` и согласованным возвратом `failed`-частей многочастных сообщений в порядке `part_index`), `getDestinationDeliveryHealth(chatId, messageThreadId, now, thresholdSeconds)` (счётчики `failed` и задержанных актуальных `pending`-записей по активным подпискам конкретного Telegram-назначения). |
| `SyncOutageRepo` | `recordFailure()` (атомарный upsert через частичный индекс `idx_sync_outages_open` с инкрементом `failure_count`), `getOpenOutageId()`, `markRecovered()`, `countOverlappingOutages()` (подсчёт эпизодов сбоев сервиса, перекрывающих окно аналитики, для пометок неполного покрытия), `deleteRecoveredBefore(cutoff)` (удаляет закрытые эпизоды с `recovered_at IS NOT NULL AND recovered_at < cutoff`, не затрагивая открытые сбои). |

## Идемпотентность и целостность на уровне БД

- **Изоляция проекций войн по отслеживаемому клану**: ключ `wars.war_uid` включает тег отслеживаемого клана (`${clanTag}_${tag1}_${tag2}_${prepTime}`, где `tag1 <= tag2`) как для обычных войн, так и для раундов CWL. Если два отслеживаемых клана встречаются друг с другом, для каждого создаётся собственная запись в `wars` (и связанные строки в `war_clans`, `war_members`, `attacks`, `getPreviousClanwars`), поэтому синхронизация сторон в любом порядке не перезаписывает данные соперника. Исторические строки со старым форматом `war_uid` (без префикса `clanTag`) не мигрируются; при первом синке незавершённой войны после обновления создаётся новая запись с новым `war_uid`.
- **Независимость поколений подписок**: `clan_subscriptions.subscription_id` (`AUTOINCREMENT`) идентифицирует конкретное поколение подписки от `/link` до `/unlink`. Отключение через `/unlink` отменяет `pending`-записи строго этого `subscription_id`; повторный `/link` получает новый `subscription_id` и не наследует старые `domain_event_destinations`.
- **Защита от дублей доменных событий**: `UNIQUE (clan_tag, event_type, event_id)` в `domain_events` гарантирует однократную фиксацию события и неизменность снимка его получателей при повторных циклах (например, в окне напоминаний).
- **Двойной контур дедупликации outbox**:
  - для durable-событий действует `UNIQUE (domain_event_destination_id, event_type, event_id, part_index)` в `notifications` — повторная материализация не создаёт дубль;
  - для исторического пути (`domain_event_destination_id IS NULL`) действует частичный уникальный индекс `idx_notifications_legacy_event_destination` по `(event_type, event_id, chat_id, message_thread_id, part_index)`, так как `NULL` не конфликтуют в обычном `UNIQUE`-ограничении SQLite.
- **Один активный сбой на сервис и клан**: `idx_sync_outages_open` не допускает двух незакрытых строк в `sync_outages` для одной пары `(clan_tag, service_name)`.
- **Одно активное членство на пару клан–игрок**: частичный уникальный индекс `idx_memberships_active` (`WHERE left_at IS NULL`) гарантирует отсутствие дублей незакрытых периодов в `clan_memberships` при сохранении неограниченной истории прошлых входов/выходов (`left_at IS NOT NULL`).
- **Сохранение истории игрока и войн**: `players.clan_tag` и `player_snapshots.clan_tag` используют `ON DELETE SET NULL`, `wars.clan_tag` — `ON DELETE NO ACTION`, а `clan_memberships.player_tag`, `player_snapshots.player_tag` и `player_raid_snapshots.player_tag` — `ON DELETE NO ACTION`, поэтому выход игрока из клана и операции обслуживания не разрушают исторические снимки, войны и отчёты.

## Политика хранения снапшотов и дедупликация

- **Срок хранения (`database.snapshot_retention_days`)**: задаётся в `config.json` (по умолчанию `90` дней, положительное целое, валидируется `zod`).
- **Дедупликация идентичных `player_snapshots`**: `ClansRepo.savePlayerSnapshots()` не вставляет новую строку, если все 10 отслеживаемых полей игрока (`role`, `th_level`, `exp_level`, `clan_rank`, `league_id`, `builder_base_league_id`, `trophies`, `builder_base_trophies`, `donations`, `donations_received`) совпадают с его последним снапшотом в этом клане. При смене `role` снапшот гарантированно отличается и вставляется с новым `id`, поэтому `PlayerRoleChangedEvent.snapshotId` сохраняется без изменений.
- **Свежесть `clan_snapshots` и суточная очистка**: `clan_snapshots` продолжают записываться на каждой синхронизации для актуальности `getLatestSnapshotCreatedAt()` / `/clan`. Раз в сутки (`ClanManager`, интервал `24` часа, первый прогон при старте) в одной транзакции SQLite удаляются записи старше `snapshot_retention_days`:
  - `clan_snapshots` с `created_at < cutoff`, **всегда сохраняя последний снимок (`MAX(id)`) каждого клана**;
  - `player_snapshots` с `created_at < cutoff`, **всегда сохраняя последний снимок (`MAX(id)`) каждой пары `(player_tag, clan_tag)`**;
  - закрытые `sync_outages` (`recovered_at IS NOT NULL AND recovered_at < cutoff`); открытые эпизоды сбоев не удаляются.
- **Неприкосновенность очередей**: `domain_events`, `domain_event_destinations` и `notifications` очисткой **не удаляются**, чтобы гарантированно сохранить идемпотентность outbox и защиту от повторной доставки.

Детали форматов `event_type`, `event_id`, `event_payload` и матрицы доставки по категориям см. в [`docs/reports.md`](reports.md); правила привязки чатов и `/unlink` — в [`docs/telegram.md`](telegram.md).

## Операционные правила ручной работы с БД

1. **Остановите приложение** перед любым ручным изменением файла БД (особенно таблицы `notifications` или `domain_event_destinations`), чтобы фоновые воркеры не обработали изменяемые строки.
2. **Сделайте резервную копию** основного файла БД и сопутствующих `-wal` / `-shm` файлов (или используйте штатный онлайн-бэкап через `.backup`, см. [`docs/deployment.md`](deployment.md)).
3. **Не удаляйте строки из `schema_migrations`** в рабочей базе и не редактируйте применённые файлы в `migrations/`.
4. **Не меняйте `clan_tag` вручную** без учёта `ON DELETE CASCADE` / `SET NULL` и внешней ссылки `wars.clan_tag` (`ON DELETE NO ACTION`).
5. **Подписки заводите через `/link`**, так как команда атомарно создаёт минимальную запись в `clans`, `telegram_chats` и `clan_subscriptions` с корректными `message_thread_id`, пресетом категорий и настройками по умолчанию.
6. **Диагностика и повтор `failed`-очереди**: для просмотра ошибок и безопасного возврата `failed`-уведомлений в `pending` используйте встроенную команду `node dist/cli.js outbox <failed|requeue>` (работает поверх живой WAL-БД без ручного SQL, см. [`docs/deployment.md`](deployment.md) и [`docs/reports.md`](reports.md)); для общей диагностики проверяйте `status`, `attempts`, `next_attempt_at` и `last_error` в `domain_event_destinations` и `notifications`, а также незакрытые строки `sync_outages` (`WHERE recovered_at IS NULL`).
