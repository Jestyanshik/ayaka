# Эксплуатация Ayaka

## Предпосылки

Основной runtime — Node.js ES modules. Зависимости из `package.json`: `discord.js`, `dotenv`, `express`, `googleapis`, `playwright`, `date-fns`; `node-hide-console-window` указан как optional dependency, но текущий `src/` его не импортирует.

Автоматический parser дополнительно требует Python и пакет `requests`. Redeem-connect и browser-based diagnostic scripts требуют установленного Chromium для Playwright.

Минимальная подготовка нового окружения:

```powershell
npm ci
npx playwright install chromium
python -m pip install requests
```

Последняя команда относится к выбранному `PYTHON_BIN`. В репозитории нет `requirements.txt` или npm postinstall для Python/Chromium.

## NPM scripts

| Script | Команда | Назначение |
| --- | --- | --- |
| `npm start` | `node src/index.js` | основной bot + web server |
| `npm test` | placeholder, завершается с ошибкой | автоматических тестов нет |
| `npm run redeem:login` | `node src/redeemer-login.js` | интерактивный Playwright login и сохранение redeemer account |
| `npm run redeem:accounts` | `node src/redeemer-accounts.js` | вывести configured account metadata; не выводит decrypted cookies |
| `npm run redeem:probe` | `node src/redeemer-probe.js` | browser probe одного code/account |
| `npm run redeem:sniff` | `node src/redeemer-sniff.js` | diagnostic capture network/browser artifacts |

Slash-команды регистрируются отдельно:

```powershell
node src/register-commands.js
```

Это пишет в Discord API и должно выполняться только при осознанном обновлении guild commands.

## Запуск

### Прямой запуск

```powershell
npm start
```

На Windows `start.bat` делает то же самое, но содержит абсолютный путь текущей машины и непереносим без изменения.

### PM2

`ecosystem.config.cjs` определяет:

- имя `ayaka`;
- working directory = каталог конфигурации;
- script `src/index.js`;
- interpreter `node`;
- один instance;
- fork mode;
- autorestart включён;
- file watching выключен;
- memory restart threshold 700 MB;
- kill timeout 15 секунд;
- `NODE_ENV` = production.

Первичный запуск:

```powershell
pm2 start ecosystem.config.cjs
```

Безопасные read-only проверки:

```powershell
pm2 status
pm2 describe ayaka
pm2 logs ayaka --lines 200 --nostream
```

Операции `pm2 restart`, `pm2 reload`, `pm2 delete`, `pm2 save` изменяют production state и не должны выполняться в рамках диагностики без отдельного решения.

На момент анализа 29 августа 2026 года `pm2 status` был пуст. Исторические `ayaka-out-0.log` и `ayaka-error-0.log` существуют, но активный process подтверждён не был.

## Конфигурация окружения

Не коммитить `.env`, service-account JSON, cookies или sessions. `.gitignore` исключает `.env`, `storage/`, `data/`, logs и `secrets/`.

Имена, используемые runtime:

- `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`;
- `ADMIN_USER_IDS`, `ADMIN_DM_USER_IDS`, `ERROR_REPORT_CHANNEL_ID`;
- `BOT_NAME`, `PORT`, `PUBLIC_BASE_URL`, `WEB_UI_PASSWORD`, `WEB_UI_SESSION_TTL_SECONDS`;
- `GOOGLE_SERVICE_ACCOUNT_FILE`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SHEETS_SPREADSHEET_ID`, `GOOGLE_SHEETS_SPREADSHEET_TITLE`, `GOOGLE_SHEETS_STATE_FILE`;
- `CODE_CHECK_INTERVAL_MS`, `MAX_CODES_PER_MESSAGE`, `SUBSCRIBER_DM_DELAY_MS`, `SUBSCRIBER_NOTIFICATIONS_ENABLED`;
- `PYTHON_BIN`;
- `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USERNAME`, `REDDIT_PASSWORD`, `REDDIT_MEDIA_FOLDER`, `REDDIT_LAST_POSTS_FILE`, `PROCESSED_REDDIT_POSTS_FILE`;
- `REDEEM_CONNECT_TTL_MS`, `REDEEMER_DEFAULT_GAME`, `REDEEMER_ACCOUNTS_FILE`, `REDEEMER_CONNECT_REQUESTS_FILE`, `REDEEMER_SESSIONS_DIR`, `REDEEMER_ENCRYPTION_KEY`, `AUTO_REDEEM_ATTEMPTS_FILE`;
- `BOT_LOG_FILE`, `PROMO_REDEEM_LOG_FILE`, `PM2_OUT_LOG_FILE`, `PM2_ERROR_LOG_FILE`, `LOG_VIEWER_ENABLED`, `LOG_VIEWER_PATH`, `LOG_VIEWER_TITLE`, `LOG_VIEWER_TOKEN`, `LOG_VIEWER_RECENT_LIMIT`, `LOG_VIEWER_RECENT_BYTES`.

`LOCALAPPDATA` используется на Windows как стандартная системная подсказка для поиска Python. `DISCORD_CHANNEL_ID` есть в `.env.example`, но текущий runtime его не читает.

Имена, отсутствующие в `.env.example`, но читаемые кодом: `ADMIN_USER_IDS`, `ADMIN_DM_USER_IDS`, `ERROR_REPORT_CHANNEL_ID`, `AUTO_REDEEM_ATTEMPTS_FILE`, `LOG_VIEWER_TOKEN`, `PROCESSED_REDDIT_POSTS_FILE`, `PROMO_REDEEM_LOG_FILE`, `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USERNAME`, `REDDIT_PASSWORD`, `REDEEMER_CONNECT_REQUESTS_FILE`, `SUBSCRIBER_NOTIFICATIONS_ENABLED`.

## Google Sheets

Credentials выбираются в порядке:

1. `GOOGLE_SERVICE_ACCOUNT_JSON`;
2. файл `GOOGLE_SERVICE_ACCOUNT_FILE`;
3. иначе операция завершается ошибкой.

Spreadsheet ID выбирается в порядке:

1. `GOOGLE_SHEETS_SPREADSHEET_ID`;
2. `storage/google_sheets.json`;
3. автоматическое создание через Google Drive API.

Service account должен иметь доступ к spreadsheet. При автоматическом создании необходим Drive API. Код создаёт/проверяет пять листов и их headers лениво при первом запросе к database; обязательного database check при startup нет.

Read-only проверка из Discord — owner-only `!sheetscheck`, но она отправляет ответ в реальный Discord channel. Для локальной статической проверки безопаснее не запускать bot и проверить только config/syntax.

## Логи

### Application logs

Logger пишет два канала в московской временной зоне:

- `storage/logs/main/YYYY-MM-DD.log` — startup, Discord, Sheets, scheduler, user actions; также echo в stdout;
- `storage/logs/promo/YYYY-MM-DD.log` — detailed validation/redeem/check-in; без echo в stdout.

При первом обращении в новый день старые `.log` сжимаются в `.log.gz`. Legacy paths `BOT_LOG_FILE` и `PROMO_REDEEM_LOG_FILE` мигрируются в дневную структуру и удаляются после успешной миграции.

Чтение последних строк без изменения процесса:

```powershell
Get-Content storage/logs/main/2026-06-08.log -Tail 200
Get-Content "$env:USERPROFILE\.pm2\logs\ayaka-out-0.log" -Tail 200
Get-Content "$env:USERPROFILE\.pm2\logs\ayaka-error-0.log" -Tail 200
```

Для `.gz` нужен gzip-capable reader. Не публиковать полные логи: в них есть Discord user IDs, account aliases, promo codes, external URLs и diagnostic details.

### Web log viewer

При `LOG_VIEWER_ENABLED=true` routes находятся под `LOG_VIEWER_PATH`:

- viewer page;
- `/api/dates`;
- `/api/recent`;
- `/stream` (SSE).

Доступ может защищаться двумя независимыми механизмами:

- общий web login через `WEB_UI_PASSWORD`;
- viewer token через `LOG_VIEWER_TOKEN`.

Если оба значения пусты, viewer не имеет application-level authentication. TLS/reverse proxy в репозитории не настроены. `LOG_URLS.md` содержит исторические token-like URL и public endpoint; не копировать значение из этого файла в новую документацию и считать его раскрытым.

По умолчанию viewer ожидает PM2-файлы `ayaka-out.log` и `ayaka-error.log`. Фактически найденные historical PM2 files имеют суффикс `-0`; для корректного PM2 stream надо явно указать `PM2_OUT_LOG_FILE` и `PM2_ERROR_LOG_FILE` либо согласовать PM2 output paths.

## Health-check после запуска

Не отправляя тестовые Discord messages и не вызывая redeem:

1. `pm2 status` — process online, restart counter не растёт.
2. Main log — есть startup banner и `Web server started`.
3. Main log — после gateway ready есть `Bot is ready`.
4. Reddit stdout — три строки `Reddit poster for ...` и результаты первого poll.
5. После одного полного `CODE_CHECK_INTERVAL_MS` — parser success или конкретная ошибка запуска/сети.
6. Web root/login открывается только в разрешённой сети; log viewer не проверять через URL с секретом в history/shared logs.

Отсутствие `Bot is ready` при работающем web server означает, что Discord subsystem не готов. Отсутствие первого code check сразу после startup штатно.

## Backup и восстановление

Перед изменениями, затрагивающими state, сохранять:

- Google spreadsheet или его export;
- `storage/redeemer/accounts.json`;
- `storage/redeemer/connect_requests.json`;
- `storage/redeemer/auto-redeem-attempts.json`;
- `storage/processed-reddit-posts.json` и `storage/last_posts.json`;
- `storage/promo-validation-cache.json`;
- `data/processed-codes.json`, `data/recent-posted-codes.json`, `data/subscriber-active-code-backfill.json`;
- `REDEEMER_ENCRYPTION_KEY` в защищённом secret store, отдельно от backup blobs.

Без исходного encryption key encrypted sessions восстановить нельзя. Не помещать backup этих файлов в Git.

## Обслуживающие scripts

В `scripts/` есть ручные utilities для cleanup/migration/reconnect validation accounts и отдельный standalone Crimson Witch redeemer. Они не запускаются основным процессом и не входят в PM2 ecosystem. Часть из них изменяет account data или делает реальные HoYoverse requests; перед использованием читать конкретный script и выполнять backup.

ZIP/bundle copies и каталог `scripts/Новая папка/` являются дубликатами/дистрибутивами, а не runtime dependency основного bot.

Не использовать `dist/redeem-helper/bundle/Start-RedeemHelper.*` с текущим server без отдельной проверки совместимости: helper запрашивает `bootstrap`/`upload` routes, отсутствующие в текущем Express app.

## Безопасные проверки перед изменением кода

```powershell
git status --short
git diff
node --check src/index.js
Get-ChildItem src -Recurse -Filter *.js | ForEach-Object { node --check $_.FullName }
python -c "from pathlib import Path; compile(Path('src/code_parser.pyw').read_text(encoding='utf-8-sig'), 'src/code_parser.pyw', 'exec')"
```

`npm test` сейчас не является проверкой: script намеренно завершается с кодом 1. Live Discord posting, real promo redemption, PM2 restart и изменение Sheets не подходят для автоматической validation.
