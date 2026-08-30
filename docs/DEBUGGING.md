# Диагностика Ayaka

## Базовый порядок

1. Зафиксировать время, subsystem, Discord command или external item ID.
2. Проверить `pm2 status`, не перезапуская process.
3. Найти событие в main, promo и PM2 stdout/stderr logs.
4. Проследить конкретный data path по коду.
5. Проверить persistent state и Google row без вывода sessions/credentials.
6. Отделить external/transient failure от локального state/logic failure.
7. Только после подтверждения root cause планировать минимальное изменение.

Не использовать restart как доказательство исправления: он сбрасывает in-memory locks/sessions, но не устраняет причину.

## Карта логов

| Признак | Где искать первым |
| --- | --- |
| startup, Discord, Sheets, scheduler | `storage/logs/main/` |
| promo validation, redeem, check-in | `storage/logs/promo/` |
| Reddit console, Python stderr, PM2 crash | PM2 out/error files |
| web routes | main log, затем PM2 stderr |
| historical day | соответствующий `.log.gz` |
| live view | web log viewer, если доступ защищён |

Полезные prefixes/messages: `[sheet-sync]`, `[dedupe-store]`, `[reddit-store]`, `Auto-redeem`, `Auto check-in`, `Daily revalidation`, `Reconnect cleanup`, `Critical interval error`, `Reddit fetch error`, `USER_ACTION`.

В Reddit коде большая часть сообщений пишется напрямую в stdout/stderr без `[reddit]`; искать также по subreddit name, `Loaded`, `Duplicate skip`, `Send error`, `Fetch error`.

## Процесс не стартует или быстро перезапускается

Read-only сбор:

```powershell
pm2 status
pm2 describe ayaka
pm2 logs ayaka --lines 200 --nostream
node --check src/index.js
```

Проверить:

- доступность `DISCORD_TOKEN` и обязательных config files;
- занятость `PORT`;
- import/syntax failure;
- память около PM2 threshold;
- последний startup banner и stack trace;
- наличие Chromium только если ошибка возникает в redeem-connect, а не при обычном startup.

`unhandledRejection` и `uncaughtException` логируются, но код не вызывает exit. Если process online после uncaught exception, не считать его состояние автоматически здоровым.

## Discord не готов, web работает

Это возможно по архитектуре: Express startup не ждёт Discord login.

Искать `Login failed`, `Bot is ready`, `Channel fetch error`. Затем проверить intents/permissions, guild/channel mapping и token configuration. Основные game channel IDs находятся в `src/consts.js`; `DISCORD_CHANNEL_ID` из `.env.example` их не меняет.

Не отправлять test messages в production channels. Для статической проверки использовать command registration definitions и channel permission inspection вне bot send path.

## Промокоды не обнаруживаются

Путь: `bot.js.runCodeCheck` → `parserRunner.js` → `code_parser.pyw` → `database.js`.

Проверить последовательно:

1. Был ли уже первый interval после startup.
2. Нет ли `Code check skipped because the previous cycle is still running`.
3. Есть ли `Parser executed successfully via ...`.
4. При spawn failure — какой Python candidate и error code указаны.
5. Python import: `requests` установлен именно для `PYTHON_BIN`.
6. Parser stderr: отдельный source может вернуть 401/403/404/429 и быть штатно пропущен; весь parser всё равно должен вернуть JSON.
7. При invalid JSON проверить, не пишет ли dependency/tool дополнительный текст в stdout. Warnings должны идти в stderr.
8. После parser проверить Sheets import logs и rows source=`parser`.

Безопасная локальная проверка синтаксиса не делает network requests:

```powershell
python -c "from pathlib import Path; compile(Path('src/code_parser.pyw').read_text(encoding='utf-8-sig'), 'src/code_parser.pyw', 'exec')"
```

Прямой запуск parser делает HTTP-запросы к внешним promo sites, поэтому это уже integration test.

## Код найден, но не опубликован

Проследить один normalized code:

1. Google row: `Code`, `Posted to Discord`, `Active`, `Redeem status`, `Checked at`, `Post reason`, `Source`.
2. `data/processed-codes.json`: нет ли `processing`/`processed` entry для game+code.
3. `data/recent-posted-codes.json`: нет ли 24-hour cache entry.
4. Main log: `Prepared ... pending rows`, `Skipped duplicate`, `Sending`, `Posted`, `Marked ... as sent`.
5. Promo log: validation classification и выбранный validation account.
6. Discord channel fetch/send error.

Порядок commit важен:

- до Discord send есть reservation;
- после успешного send — persistent dedupe commit;
- затем best-effort mark sent в Sheets;
- затем subscriber DMs и auto-redeem.

Поэтому `processed` при `Posted to Discord = FALSE` может означать успешный Discord post и неудачный Sheets update, а не пропущенную отправку. Не удалять dedupe entry без сверки Discord history.

Если reservation осталась `processing`, store очищает её только спустя 15 минут при следующем обращении. Directory lock timeout — 10 секунд.

## Google Sheets ошибки

Код сериализует Google requests, выдерживает spacing, даёт каждой попытке 20 секунд и делает до четырёх retries после первой попытки. Для 429 используется общий cooldown 45 секунд.

Проверять:

- credentials настроены одним из двух поддерживаемых способов;
- service account имеет доступ к spreadsheet;
- Spreadsheet API и, при auto-create, Drive API включены;
- spreadsheet ID берётся из ожидаемого источника;
- headers/названия пяти листов соответствуют коду;
- в логах нет 429 quota, ETIMEDOUT, DNS/connection errors;
- local proxy/network settings не отправляют OAuth traffic в недоступный endpoint.

Timeout реализован через `Promise.race`, не отменяя underlying Google request. После timeout поздно завершившийся request теоретически продолжает работу; при диагностике повторных writes сверять фактические Sheet rows.

Admin `!sheetscheck` проверяет connectivity, но пишет в реальный Discord channel. Не запускать его в automated test.

## Subscriber DM

Путь: успешный channel post → `sendCodesToSubscribers` → лист `subscribers` → `client.users.fetch()` → DM → delivery status update.

Проверить game-specific flags, `UserId`, Discord DM permissions, `DM Failures`, `Notification Status`, `Last Notification`. Между успешными DM есть delay `SUBSCRIBER_DM_DELAY_MS`; failures delay не добавляют.

Важно: `SUBSCRIBER_NOTIFICATIONS_ENABLED` читается config, но `sendCodesToSubscribers()` его не проверяет и всегда сообщает `notificationsEnabled: true`. Нельзя использовать эту env как подтверждённый global kill switch.

## Reddit posts отсутствуют

Путь: `clientReady` → immediate poll → OAuth/public JSON/RSS → reservation → Discord send → commit.

Проверить:

1. Есть ли `Reddit poster started` и три target lines.
2. Для конкретного subreddit — `Loaded N posts` или `Reddit fetch error`.
3. `storage/processed-reddit-posts.json`: status и retry time по subreddit+postId.
4. `storage/last_posts.json`: legacy seen ID.
5. Discord channel fetch permission.
6. Media files и payload size; при `Request entity too large` должен быть text-only fallback.
7. OAuth credentials могут отсутствовать: тогда public JSON/RSS fallback является штатным.

`processing` старше 20 минут сбрасывается при следующем reservation; stale directory lock старше 5 минут удаляется. `failed` retry через 30 минут, `failed_too_large` автоматически больше не повторяется.

Reddit HTTP helper ограничивает каждый полный request, включая redirects и response body, абсолютным deadline 30 секунд. При timeout искать `REDDIT_REQUEST_TIMEOUT`/`Reddit request timed out`; poll должен завершиться с fetch error, сбросить `pollInProgress` в `finally` и снова запуститься на следующем interval. Если после timeout продолжаются только `Poll skipped because the previous run is still in progress`, проверить другой незавершённый await внутри poll; restart не является доказательством исправления.

## Redeem-connect

Проверить цепочку:

1. request создан и находится в `storage/redeemer/connect_requests.json`;
2. не превышен TTL `REDEEM_CONNECT_TTL_MS`;
3. нет другого active request — лимит глобально равен одному;
4. Playwright package и Chromium доступны;
5. server-side browser session существует в памяти;
6. screenshots/state endpoints отвечают;
7. после login `storageState` содержит cookies HoYoLab/HoYoverse;
8. probes по выбранным играм не возвращают authentication/role failure;
9. finalize upsert-ит local account до best-effort Sheet sync;
10. request/browser удаляются после success.

После process restart persisted request может остаться, но browser session потерян. State endpoint создаёт/ищет session по request; фактический login progress не сохраняется.

При `Interaction has already been acknowledged` искать повторный `reply/deferReply/editReply` в slash flow и не повторять command автоматически до понимания состояния request.

## Auto-redeem и revalidation

Для одного code/account сверять три слоя:

- sheet validation columns;
- `storage/promo-validation-cache.json` для candidate/retry/terminal validation;
- `storage/redeemer/auto-redeem-attempts.json` для per-account activation attempt.

Затем проверить account status в local fallback и `redeemer_accounts`. `reconnect_required`, `not_authenticated` и `session_invalid` исключают account из auto-redeem.

Для обычного auto-redeem классификации `success` и `already_redeemed` terminal и предотвращают повторную активацию той же парой code/account. Daily Genshin revalidation обходит этот cache: cached result не является fresh validation. Fresh `already_redeemed` неоднозначен для глобального статуса и сохраняет прежний `Active`; invalid/expired/unusable/max-usage отключают код. При cache hit или ошибке `Checked at` не должен изменяться. Network/API/cooldown результаты не доказывают неактивность.

Node `fetch` в direct redeem, profile resolve и auto check-in не имеет явного timeout. Внешний hang может удерживать ежедневную задачу или code processing дольше ожидаемого.

## Session check и reconnect cleanup

Ежедневная проверка scheduled на 03:00 MSK. Она имеет shared `runningSessionCheckPromise`, поэтому ручная и scheduled проверки не должны выполняться одновременно.

Cleanup удаляет только user-owned accounts, которые:

- имеют reconnect/auth-invalid status;
- имеют валидный `statusUpdatedAt`;
- оставались в таком статусе не менее трёх дней;
- не являются validation account.

После локального удаления Sheets sync и DM выполняются best effort. Для расследования удаления искать `Reconnect cleanup finished` и account status history; не восстанавливать account без владельца и актуальной session.

## Locks и corrupted JSON

Persistent stores используют разные стратегии:

- redeemer accounts и Reddit store умеют удалять stale directory lock после 5 минут;
- promo dedupe lock не имеет stale-lock cleanup и только timeout через 10 секунд;
- auto-redeem attempt lock также ждёт максимум 10 секунд;
- promo validation cache при SyntaxError переименовывается в `.corrupt`;
- часть других JSON readers на parse error молча возвращает пустой store/fallback.

Перед удалением `.lock` вручную убедиться, что process не выполняет write. Перед заменой corrupted JSON сделать копию и проверить, не содержит ли файл encrypted session.

## Подтверждённые исторические сигнатуры

Доступные логи содержат следующие полезные сигнатуры:

- Python spawn `EPERM` для всех candidates;
- Python `RequestsDependencyWarning` о несовместимых версиях urllib3/charset libraries;
- Google OAuth connection refused, quota exceeded и 20-second timeouts;
- invalid service-account JSON parse при account sync;
- missing Google credentials при redeemer account sync;
- массовый `not_authenticated`/`reconnect_required` для сохранённых HoYoverse sessions;
- `/redeem-connect`: interaction already acknowledged;
- Reddit oversized payload с text-only fallback.

Даты и классификация этих проблем приведены в `docs/KNOWN_ISSUES.md`.

