# Архитектура Ayaka

## Область анализа

Документ описывает состояние репозитория на 29 августа 2026 года. Источники: исполняемый код в `src/`, служебные скрипты в `scripts/`, `package.json`, `package-lock.json`, `.env.example`, `ecosystem.config.cjs`, `start.bat`, текущие локальные JSON-файлы и доступные application/PM2-логи. Значения переменных окружения и содержимое сохранённых сессий не анализировались и здесь не приводятся.

`CHANGELOG_USER.md` использовался только как историческая справка. Если он расходится с исполняемым кодом, ниже описано поведение кода.

## Точка запуска и процесс

Основная точка запуска — `src/index.js`:

- `package.json.main` указывает на `src/index.js`;
- `npm start` выполняет `node src/index.js`;
- `start.bat` переходит в корень проекта и запускает тот же файл;
- PM2 запускает тот же файл как приложение `ayaka`.

Один Node.js-процесс одновременно содержит:

1. экземпляр `DiscordBot` и Discord gateway client;
2. Express-сервер с домашней страницей, web login, log viewer и `/redeem/connect/:token`;
3. интервалы проверки промокодов и Reddit;
4. ежедневные таймеры auto check-in, revalidation и session check;
5. in-memory очереди, locks, caches и web sessions.

Express начинает слушать порт независимо от результата Discord login. Ошибка `client.login()` логируется, но сама по себе не завершает процесс.

### Последовательность запуска

1. `dotenv/config` загружает `.env`.
2. `src/index.js` задаёт title процесса и инициализирует файловый logger.
3. Создаётся `DiscordBot`, регистрируются Discord event handlers, Reddit poster и фоновые таймеры, затем вызывается `client.login()`.
4. Создаётся Express app, подключаются web-auth middleware, log viewer и redeem-connect routes.
5. Express начинает слушать `PORT`.
6. После Discord `clientReady` глобальный Discord client становится доступен подсистемам, проверяется один жёстко заданный канал и выполняется cleanup старых reconnect-required аккаунтов.
7. После того же `clientReady` Reddit poster немедленно запускает по одному poll для каждого subreddit, затем создаёт три независимых интервала.

Проверка промокодов при старте не выполняется: первый вызов происходит только после `CODE_CHECK_INTERVAL_MS`.

## Основные модули

| Модуль | Ответственность | Основные зависимости |
| --- | --- | --- |
| `src/index.js` | Bootstrap, Express, web login, глобальные обработчики ошибок | `bot.js`, `logViewer.js`, `redeemer/connectFlow.js`, `logger.js` |
| `src/bot.js` | Discord client, event routing, фоновые расписания | `codePosting.js`, `interactionCommands.js`, `adminCommands.js`, `redditParser.js`, redeemer |
| `src/config.js` | Разбор env и разрешение файловых путей | Node `path`, `os`, `fs` |
| `src/gameCatalog.js` | Реестр трёх игр и привязка к Sheets/Discord | `consts.js`, `database.js` |
| `src/database.js` | Google Sheets/Drive, схема листов, codes/subscribers/redeemer accounts | `googleapis`, logger, validation cache |
| `src/parserRunner.js` | Запуск Python-парсера и разбор JSON stdout | `src/code_parser.pyw` |
| `src/code_parser.pyw` | Сбор кодов с внешних сайтов | Python `requests` |
| `src/codePosting.js` | Проверка, дедупликация, публикация в канал и DM, запуск auto-redeem | Sheets, Discord, `dedupeStore.js`, redeemer |
| `src/interactionCommands.js` | Slash-команды | subscriptions, posting, Sheets, redeem-connect |
| `src/adminCommands.js` | Owner-only текстовые команды и session diagnostics | Sheets, Discord, Reddit, redeemer |
| `src/embedcreater.js` | Discord Components V2 карточки и redeem links | `discord.js` |
| `src/logger.js` | Дневные main/promo логи, gzip старых дней, SSE events | файловая система |
| `src/logViewer.js` | Web UI/API/SSE для main, promo и PM2 логов | logger, Sheets subscribers, PM2 files |
| `src/redditParser.js` | Reddit polling, media extraction/download, Discord posting | Reddit HTTP/OAuth, Discord, `redditPostStore.js` |
| `src/redditPostStore.js` | Persistent Reddit dedupe/retry state | JSON-файл и directory lock |
| `src/dedupeStore.js` | Persistent reservation/commit dedupe промокодов | JSON-файл и directory lock |
| `src/promoValidationCache.js` | Retry/terminal cache результатов проверки кодов | атомарная замена JSON-файла |
| `src/redeemer/accountStore.js` | Локальное хранилище аккаунтов, merge с Sheets, шифрование sessions | Sheets, encryption, Discord DM |
| `src/redeemer/connectFlow.js` | Одноразовый web flow удалённого Playwright login | Express, Playwright, account store |
| `src/redeemer/directRedeem.js` | HoYoverse verify, role lookup и direct redeem | HoYoverse HTTP APIs |
| `src/redeemer/autoRedeem.js` | Валидация, auto-redeem, backfill и revalidation | Sheets, accounts, attempt/cache stores |
| `src/redeemer/autoCheckIn.js` | HoYoLab daily check-in | subscribers, accounts, HoYoLab APIs |
| `src/redeemer/accountStatus.js` | Статусы аккаунта и reconnect/error DM | account store, Discord |

`src/functions.js` содержит старые Mudae/legacy helpers и не импортируется текущей основной цепочкой. `src/data/processed-codes.json` также не используется: рабочий dedupe path — `data/processed-codes.json`.

## Discord: поток данных

### Автоматическое обнаружение промокодов

```text
setInterval
  -> parserRunner.js
  -> code_parser.pyw -> внешние сайты
  -> JSON {genshin, hsr, zzz}
  -> gameCatalog.js
  -> database.js: import/update Google Sheets
  -> pending rows
  -> persistent + in-memory dedupe reservation
  -> HoYoverse validation
  -> materialize live rows in Sheets
  -> Discord game channel
  -> dedupe commit
  -> mark "Posted to Discord" in Sheets
  -> subscriber DMs
  -> auto-redeem for eligible accounts
```

Три игры обрабатываются параллельно через `Promise.all`. Внутри игры публикация идёт chunks размером `MAX_CODES_PER_MESSAGE`. Код фиксируется в persistent dedupe только после успешного `channel.send()`. Если Discord send падает, reservation освобождается. Ошибка последующего обновления Sheets логируется отдельно и не откатывает уже отправленное Discord-сообщение.

Целевые game channel IDs находятся непосредственно в `src/consts.js`, а не в env.

### Slash-команды

Определения команд находятся в `src/register-commands.js`; регистрация — отдельный ручной запуск, не npm script.

- `/code`: локальная проверка формата, live-validation через redeemer account, немедленный импорт и публикация принятых кодов. Очереди модерации в текущем execution path нет.
- `/subscribe`: upsert настроек в лист `subscribers`; при включении auto features может предложить redeem-connect и выполнить backfill активных кодов.
- `/redeem-connect`: создаёт одноразовую ссылку на web flow.
- `/current_codes`: читает активные коды из Sheets и отвечает компактным embed или cards.
- `/urlconvert`: строит прямые HoYoverse redeem links без внешнего запроса.
- `/daily`: оставлена как информационный ответ в `bot.js`, но не зарегистрирована текущим `register-commands.js`.

Текстовые admin-команды принимаются только от IDs из `ADMIN_USER_IDS`/`ADMIN_DM_USER_IDS`, а при пустой конфигурации — от встроенного fallback ID. Они позволяют проверять Sheets, подписчиков, sessions, pending posts, Reddit preview и redeem probes. Некоторые команды вызывают реальные Discord/HoYoverse операции и не являются read-only.

### Ошибки Discord

`src/discordClient.js` хранит готовый client в памяти и отправляет error reports в отдельный channel. Пока `clientReady` не состоялся, такие отчёты возвращают `false`; основной файловый лог остаётся доступен.

## Reddit integration

`startRedditPoster()` подключается до login, но фактически начинает работу по `client.once('clientReady')`.

Настроены три жёстко заданных пары subreddit → Discord channel:

- Genshin leaks;
- Honkai: Star Rail leaks;
- Zenless Zone Zero leaks.

Для каждого subreddit:

1. сразу запрашиваются 10 последних posts;
2. затем poll повторяется каждые 5 минут;
3. локальный `pollInProgress` не допускает overlap одного subreddit;
4. источники пробуются в порядке OAuth JSON, public JSON через несколько hosts, затем RSS/Atom;
5. media извлекается из Reddit JSON/HTML, скачивается в `storage/reddit-media`, при необходимости увеличивается Windows PowerShell или Python;
6. post резервируется в `storage/processed-reddit-posts.json`;
7. после успешной Discord-отправки reservation становится `sent`, а legacy `storage/last_posts.json` обновляется;
8. обычная ошибка получает retry delay 30 минут; oversized payload пробует text-only fallback и при повторном провале становится `failed_too_large`;
9. временные файлы удаляются в `finally` внутри send flow.

Каждый Reddit HTTP-запрос имеет абсолютный deadline 30 секунд, включающий установление соединения, ожидание ответа, чтение body и всю цепочку redirect. При timeout request уничтожается, Promise завершается ошибкой, а `pollInProgress` сбрасывается в `finally`, поэтому следующий цикл может продолжить работу.

## Promo/redeem система

### Аккаунты и sessions

Основной локальный fallback — `storage/redeemer/accounts.json`. Запись сериализуется in-process queue и directory lock. После локальной записи выполняется best-effort sync в лист `redeemer_accounts`. При чтении локальные записи merge-ятся с Sheets; если Google недоступен, используется локальное состояние.

Playwright `storageState` с cookies сжимается Brotli и шифруется AES-256-GCM ключом из `REDEEMER_ENCRYPTION_KEY`. Зашифрованная session хранится и локально, и в колонке `Encrypted session` Google Sheets. Отдельные файлы в `REDEEMER_SESSIONS_DIR` текущим production flow не записываются.

### Redeem-connect

`/redeem-connect` создаёт persisted request в `storage/redeemer/connect_requests.json`. Одновременно разрешён один active request на весь процесс. Web page запускает headless Chromium на сервере, отдаёт screenshots и принимает remote click/type/scroll actions. Finalize:

1. hydrates HoYoLab/HoYoverse domains;
2. проверяет наличие auth cookies;
3. определяет account profile;
4. делает probe по выбранным играм;
5. шифрует и upsert-ит session/account;
6. включает subscriber preferences;
7. запускает immediate check-in и active-code backfill;
8. закрывает browser session и удаляет одноразовый request.

Remote browser sessions и finalize progress живут в памяти. Requests persisted, но открытый browser не переживает рестарт.

### Проверка и активация кодов

Для Genshin, HSR и ZZZ используются прямые HoYoverse APIs: verify cookie, role lookup и redeem endpoint. Результаты классифицируются как success, already redeemed, invalid/expired, cooldown, authentication/role problem или transient error.

Перед публикацией parser/manual code проходит validation account. Только `success` и `already_redeemed` считаются live. Terminal rejected rows удаляются или помечаются неактивными; transient results сохраняются в `storage/promo-validation-cache.json` для повторной проверки.

Daily Genshin revalidation выполняет fresh request в обход `auto-redeem-attempts.json`, не изменяя этот store. `success` подтверждает `Active=TRUE`; `expired`, `invalid`, `unusable` и `max_usage_reached` дают `FALSE`. Fresh `already_redeemed` считается неоднозначным и сохраняет прежний `Active`. Cached result не обновляет строку, а при ошибке сохраняются прежние `Active`, `Redeem status` и `Checked at`.

После публикации auto-redeem проходит по аккаунтам, подходящим игре и subscriber preferences. `storage/redeemer/auto-redeem-attempts.json` предотвращает повтор terminal attempts и задаёт retry time для временных ошибок. Validation/redeem results синхронизируются обратно в Sheets best effort.

Daily auto check-in вызывает отдельные HoYoLab sign endpoints. Session errors обновляют account status и могут инициировать reconnect DM. Аккаунты обычных пользователей, остававшиеся в reconnect-required состоянии три дня, удаляются startup/daily cleanup; validation accounts и записи без owner/status timestamp не удаляются автоматически.

## Фоновые задачи и таймеры

| Где | Триггер | Работа | Защита/восстановление |
| --- | --- | --- | --- |
| `bot.js` | каждые `CODE_CHECK_INTERVAL_MS`, default 1 000 000 ms | Python parser → Sheets → Discord → DM → redeem | `codeCheckInProgress`; `finally` всегда сбрасывает flag; следующий interval остаётся |
| `bot.js` | ежедневно 08:00 MSK | auto check-in, затем revalidation трёх игр | self-rescheduling `setTimeout` в `finally` |
| `bot.js` | ежедневно 03:00 MSK | проверка всех saved sessions и reconnect cleanup | self-rescheduling `setTimeout` в `finally`; внутренний catch |
| `redditParser.js` | сразу после ready и каждые 5 минут, отдельно для 3 subreddit | fetch/format/send Reddit posts | `pollInProgress` сбрасывается в `finally` |
| `database.js` | отложенно, не чаще 45 секунд на sheet | сортировка promo sheet по Active | one timer per sheet key; ошибка логируется |
| `logViewer.js` | на каждый SSE client каждые 15 секунд | keepalive ping | timer очищается при close |
| browser JS log viewer | каждые 5 секунд для PM2 stream | poll API | живёт только во вкладке браузера |
| browser JS log viewer | каждые 250 ms | sync UI filters/state | живёт только во вкладке браузера |
| browser JS redeem-connect | 1,5 секунды | screenshots/state и finalize progress | очищается UI-кодом |

Остальные `setTimeout` — retry delays, request timeouts, DM throttling, Playwright UI delays и отложенная очистка progress; это не самостоятельные workers. Cron-библиотека и OS cron в репозитории отсутствуют.

## Данные и persistent state

| Хранилище | Назначение | Характер |
| --- | --- | --- |
| Google spreadsheet, листы `genshin_codes`, `hsr_codes`, `zzz_codes` | коды, publish/active/redeem statuses | главный источник кода |
| Google spreadsheet, `subscribers` | Discord user IDs и feature preferences/delivery status | главный источник subscriptions |
| Google spreadsheet, `redeemer_accounts` | account metadata и encrypted session | синхронизируется с local fallback |
| `storage/google_sheets.json` | автоматически созданный spreadsheet ID | локальный state |
| `storage/redeemer/accounts.json` | fallback/working copy аккаунтов | JSON + directory lock |
| `storage/redeemer/connect_requests.json` | одноразовые connect requests | JSON, queued writes |
| `storage/redeemer/auto-redeem-attempts.json` | dedupe/retry redeem attempts | JSON + directory lock |
| `storage/processed-reddit-posts.json` | Reddit reservation/sent/failed state | JSON + stale-lock cleanup |
| `storage/last_posts.json` | legacy Reddit seen IDs | мигрируется и всё ещё обновляется |
| `storage/reddit-media/` | временные media downloads | cleanup после send; остатки возможны после аварии |
| `storage/promo-validation-cache.json` | rejected/retry validation candidates | atomic temp-file rename |
| `data/processed-codes.json` | 90-day Discord-post dedupe | JSON + reservation state |
| `data/recent-posted-codes.json` | дополнительный 24-hour post cache | синхронный JSON |
| `data/subscriber-active-code-backfill.json` | signature уже выполненного subscriber backfill | синхронный JSON |
| `storage/logs/main/`, `storage/logs/promo/` | дневные application logs | старые дни gzip |
| PM2 home `logs/` | stdout/stderr процесса | PM2-managed |
| in-memory Maps/Sets | web sessions, browser sessions, active progress, Sheets clients/caches, in-flight codes | теряются при restart |

Файлы `storage/moderation_queue.json` и `src/data/processed-codes.json` существуют в рабочем окружении, но текущий `src/` на них не ссылается. Standalone scripts дополнительно используют `storage/standalone-cookies/` и `storage/standalone-crimsonwitch-history.json`; это отдельный от бота workflow.

## Внешние интеграции

- Discord API/gateway через `discord.js`.
- Google Sheets API и Google Drive API через `googleapis` service account.
- Reddit OAuth password grant, public JSON, RSS/Atom, Reddit/media hosts.
- HoYoverse passport, role lookup и redeem APIs.
- HoYoLab daily sign-in APIs.
- HoYoLab/HoYoverse web pages через Playwright Chromium.
- Promo source sites из `src/code_parser.pyw`: Online Station, Crimson Witch, Seria Moe, GamingOnPhone, Beebom, Prydwen, Dexerto, GamesRadar, ZZZ.GG и Game Zoom.
- Discord embed thumbnails с Imgur URLs; Imgur API client в текущем runtime отсутствует.

`dist/redeem-helper/` — отдельный Windows helper, который скачивает portable Node.js/Playwright и ожидает transport-encrypted `bootstrap`/`upload` endpoints. Таких routes в текущем server code нет; подтверждённый production flow использует server-side remote browser routes. Поэтому helper не входит в рабочую основную цепочку.

## Переменные окружения

Код напрямую читает только следующие имена:

- Discord/admin: `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`, `ADMIN_USER_IDS`, `ADMIN_DM_USER_IDS`, `ERROR_REPORT_CHANNEL_ID`.
- Process/web: `BOT_NAME`, `PORT`, `PUBLIC_BASE_URL`, `WEB_UI_PASSWORD`, `WEB_UI_SESSION_TTL_SECONDS`.
- Google: `GOOGLE_SERVICE_ACCOUNT_FILE`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SHEETS_SPREADSHEET_ID`, `GOOGLE_SHEETS_SPREADSHEET_TITLE`, `GOOGLE_SHEETS_STATE_FILE`.
- Promo/notification: `CODE_CHECK_INTERVAL_MS`, `MAX_CODES_PER_MESSAGE`, `SUBSCRIBER_DM_DELAY_MS`, `SUBSCRIBER_NOTIFICATIONS_ENABLED`.
- Python: `PYTHON_BIN`, `LOCALAPPDATA`.
- Reddit: `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USERNAME`, `REDDIT_PASSWORD`, `REDDIT_MEDIA_FOLDER`, `REDDIT_LAST_POSTS_FILE`, `PROCESSED_REDDIT_POSTS_FILE`.
- Redeemer: `REDEEM_CONNECT_TTL_MS`, `REDEEMER_DEFAULT_GAME`, `REDEEMER_ACCOUNTS_FILE`, `REDEEMER_CONNECT_REQUESTS_FILE`, `REDEEMER_SESSIONS_DIR`, `REDEEMER_ENCRYPTION_KEY`, `AUTO_REDEEM_ATTEMPTS_FILE`.
- Logs: `BOT_LOG_FILE`, `PROMO_REDEEM_LOG_FILE`, `PM2_OUT_LOG_FILE`, `PM2_ERROR_LOG_FILE`, `LOG_VIEWER_ENABLED`, `LOG_VIEWER_PATH`, `LOG_VIEWER_TITLE`, `LOG_VIEWER_TOKEN`, `LOG_VIEWER_RECENT_LIMIT`, `LOG_VIEWER_RECENT_BYTES`.

`DISCORD_CHANNEL_ID` присутствует в `.env.example`, но runtime читает hardcoded constants. Локальный `.env` также содержит legacy Imgur/subscriber names, на которые текущий `src/` не ссылается. Значения намеренно не перечислены.

## Single points of failure и границы отказа

- Один Node.js process и один PM2 instance содержат все subsystems. CPU/memory crash или необработанное зависание затрагивает Discord, web, Reddit и schedules одновременно.
- Google Sheets — центральный источник codes и subscribers. При его недоступности новый code flow, subscriptions и часть account sync не работают; только локальный redeemer fallback продолжает читаться.
- Python + `requests` обязательны для автоматического discovery. Неудачный spawn пропускает весь code-check cycle для всех игр.
- Один общий `codeCheckInProgress` означает, что зависший parser/API cycle блокирует все следующие code checks.
- Direct HoYoverse Node HTTP calls не имеют явного request timeout. Reddit requests ограничены абсолютным deadline 30 секунд.
- `REDEEMER_ENCRYPTION_KEY` обязателен для чтения и записи sessions. Смена/потеря ключа делает сохранённые session blobs нечитаемыми.
- Redeem-connect допускает только один active request и один server-side Chromium flow на процесс.
- Web auth sessions находятся только в памяти; restart разлогинивает web UI.
- Channel/subreddit mappings и fallback admin/error IDs находятся в коде, поэтому deployment configuration не полностью переносима через env.
- `uncaughtException` и `unhandledRejection` логируются, но process принудительно не завершается; состояние после uncaught exception может быть частично повреждено, а PM2 restart не гарантирован.
