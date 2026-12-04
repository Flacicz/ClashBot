# ClashBot

Автономный сервис мониторинга кланов Clash of Clans на TypeScript и Node.js 24 LTS. Получает данные из официального
Clash of Clans API, хранит состояние и доменные события в SQLite и доставляет уведомления в Telegram.

## Системные требования

- **Локальный запуск и разработка**: Node.js `>=24.0.0` (24 LTS), `pnpm` (`12.21.0`), Git (при отсутствии готовой сборки
  `better-sqlite3` под платформу также нужны Python и инструменты нативной сборки Node.js).
- **Контейнерный запуск**: Docker Engine с плагином `docker compose` (Linux-контейнеры).

## Быстрый локальный запуск

Из корня репозитория:

```powershell
pnpm install --frozen-lockfile
```

Подготовьте конфигурацию и секреты:

1. Скопируйте [`config.example.json`](config.example.json) в `config.json` и замените контейнерные пути `/app/...` на
   локальные (например, `data/database.sqlite`, `migrations`, `resources/telegram/attack_guides.json`), затем создайте
   каталог `data/`. Поле `api.base_url` должно быть валидным `https://`-URL; при включении локального SSH-туннеля
   (`api.use_tunnel: true`) поле `api.tunnel_base_url` также обязано быть `https://`-URL с loopback-хостом
   (`localhost`, `127.0.0.1`, `::1`, `[::1]`). При необходимости скорректируйте лимит отслеживаемых кланов инстанса
   `limits.max_tracked_clans` (по умолчанию `20`) и срок хранения исторических снапшотов
   `database.snapshot_retention_days` (по умолчанию `90` дней; последние снапшоты каждого клана и игрока всегда
   сохраняются).
2. Скопируйте [`.env.example`](.env.example) в `.env` рядом с `config.json` и заполните `SUPERCELL_TOKEN` и
   `TELEGRAM_TOKEN` (встроенный парсер `.env` поддерживает UTF-8 BOM, CRLF/LF, пробелы и парные кавычки; для Docker
   Compose рекомендуется обычный формат `KEY=value` с окончаниями строк LF).

Соберите и запустите сервис:

```powershell
pnpm build
pnpm start config.json
```

Команды проверки (тесты используют локальные фикстуры и заглушки внешних API):

```powershell
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
```

## Быстрый Docker-запуск

Подготовьте `config.json` (из [`config.example.json`](config.example.json)), `.env` (из [`.env.example`](.env.example))
и каталог `data/`, затем запустите опубликованный образ `ghcr.io/flacicz/clashbot`:

```bash
docker compose up -d
```

Для локальной сборки образа используйте `docker build -t clashbot:local .`. Полная инструкция по серверному деплою,
CI/CD, обновлениям, SSH-туннелю и онлайн-бэкапам SQLite — в [`docs/deployment.md`](docs/deployment.md).

## Краткий обзор возможностей

- **Мультиклановый мониторинг и надёжная доставка**: синхронизация профиля и состава клана, обычных войн, раундов CWL
  (с двухуровневым кэшированием раундов) и до 4 последних рейдовых сезонов с транзакционной фиксацией **доменных
  событий**, двухэтапным outbox в SQLite (семантика доставки `at-least-once`, round-robin fairness между чатами,
  взаимная отмена недоставленного сбоя при восстановлении и встроенный операционный CLI
  `pnpm outbox <failed|requeue>`, подробнее в [`docs/architecture.md`](docs/architecture.md) и
  [`docs/deployment.md`](docs/deployment.md)).
- **Отчёты, нарушения и напоминания**: итоги войн, CWL и рейдов, сравнительная динамика, **напоминания** о контрольных
  точках, отчёты по **нарушениям** и надёжности состава с гибкой маршрутизацией по 5 **категориям уведомлений** и 3
  **пресетам подписки** (`Игроки`, `Руководство`, `Всё вместе`, [`docs/reports.md`](docs/reports.md)).
- **Telegram-бот (`grammY`)**: команды `/start` (в т.ч. `/start <arg>`), `/war [#TAG]`, `/cwl [#TAG]`, `/raid [#TAG]` и
  `/clan [#TAG]` (интерактивный просмотр текущей обычной КВ, текущего сезона/раунда ЛВК, рейдового уикенда, карточки клана
  с настройками чата, активным составом и сводкой надёжности состава строго из локальной SQLite, кнопки `⚔️ КВ`, `🏆 ЛВК`,
  `🏰 Рейд` и `🛡 Клан` в меню `/start`, обновление по кнопке `🔄 Обновить`), `/help`, `/link`, `/unlink`,
  регистрация подсказок команд и описания бота
  при старте, автоматический выбор **пресета подписки** по типу чата, поддержка форумных тем (`message_thread_id`), квоты
  подключения кланов (`5` на чат/тему и настраиваемый `limits.max_tracked_clans`, по умолчанию `20` на инстанс), per-user
  rate-limit (`5` запросов/мин на `/link`, `/unlink` и команды просмотра), свежесть данных и состояние доставки в
  «Моих кланах», ограниченный retry временных ошибок обработки обновлений и интерактивный каталог из 49 видео-гайдов
  для ратуш TH7–TH18 с мягкой деградацией при недоступности файла каталога ([`docs/telegram.md`](docs/telegram.md)).

Актуальное подтверждённое состояние **AS-IS** и известные ограничения зафиксированы в
[`docs/roadmap.md`](docs/roadmap.md).

## Документация

| Документ                                               | Назначение                                                                             |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [`AGENTS.md`](AGENTS.md)                               | Правила работы AI-агента, команды проверок, инварианты и Definition of Done            |
| [`GLOSSARY.md`](GLOSSARY.md)                           | Канонические термины предметной области и запрещённые синонимы                         |
| [`docs/architecture.md`](docs/architecture.md)         | Архитектура TS/Node.js 24, границы модулей `src/`, схема `config.json`/`.env` и циклы  |
| [`docs/database.md`](docs/database.md)                 | SQLite WAL, транзакции, миграции `001`–`017`, схема таблиц и контракты репозиториев    |
| [`docs/reports.md`](docs/reports.md)                   | `ApplicationEvent`, payload, матрица доставки, форматтеры, напоминания и outbox        |
| [`docs/telegram.md`](docs/telegram.md)                 | `grammY`, команды, права администратора чата, форумные темы, меню и `TelegramGateway`  |
| [`docs/deployment.md`](docs/deployment.md)             | Серверные требования, Docker, GHCR CI/CD, SSH-туннель и бэкапы/восстановление SQLite   |
| [`docs/roadmap.md`](docs/roadmap.md)                   | Подтверждённый функционал AS-IS, известные ограничения и направления развития          |
| [`docs/adr/`](docs/adr/)                               | Архитектурные решения (ADR `0001`–`0006`)                                              |
| [`docs/research/competitors.md`](docs/research/competitors.md) | Рыночный обзор аналогов и позиционирование ClashBot                            |

## Правовая информация

This material is unofficial and is not endorsed by Supercell. For more information see
[Supercell's Fan Content Policy](https://supercell.com/en/fan-content-policy/).
