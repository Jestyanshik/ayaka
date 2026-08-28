# Известные проблемы

Здесь перечислены только проблемы, подтверждённые текущим кодом, конфигурацией, файловым состоянием или доступными логами. Потенциальные архитектурные риски без наблюдавшегося инцидента вынесены в `ARCHITECTURE.md`.

## 1. PM2 сейчас не управляет Ayaka

**Доказательство:** `pm2 status` 29 августа 2026 года вернул пустой список. При этом historical PM2 logs существуют, последний найденный `ayaka` log датирован 23 мая 2026 года.

**Влияние:** autorestart и memory limit из `ecosystem.config.cjs` сейчас не защищают bot, если он не запущен иным способом.

**Не установлено:** должен ли process быть активен именно на этой машине в момент анализа.

## 2. Log viewer по умолчанию не совпадает с фактическими именами PM2 logs

**Доказательство:** `src/config.js` по умолчанию ожидает `ayaka-out.log` и `ayaka-error.log`. В PM2 directory обнаружены `ayaka-out-0.log` и `ayaka-error-0.log`; ожидаемых файлов без `-0` нет. `ecosystem.config.cjs` не задаёт `out_file`/`error_file`.

**Влияние:** вкладка PM2 в web viewer может быть пустой, хотя PM2 logs существуют.

**Workaround без изменения кода:** задать `PM2_OUT_LOG_FILE` и `PM2_ERROR_LOG_FILE` на реальные файлы deployment.

## 3. Автоматический Python parser исторически не запускался с `EPERM`

**Доказательство:** main log 23 мая 2026 года содержит повторяющиеся `Critical interval error`: все найденные Python candidates завершались `EPERM`.

**Влияние:** целиком пропускался code discovery cycle для всех трёх игр. Следующий interval продолжал запускаться, то есть worker не умер навсегда.

**Текущий статус:** не проверен live запуском, потому что задача запрещает внешние integration actions.

## 4. Python environment выдавал dependency compatibility warning

**Доказательство:** PM2 stderr многократно содержит `RequestsDependencyWarning` о несовместимой комбинации `urllib3` и `chardet`/`charset_normalizer`.

**Влияние:** parser мог продолжать работу, но Python dependency set не воспроизводим и потенциально нестабилен. В репозитории нет `requirements.txt`.

## 5. Google Sheets операции реально сталкивались с несколькими классами отказов

**Доказательство из логов:**

- 23 мая 2026 года — OAuth request получил connection refused;
- 23 мая 2026 года — read/write quota exceeded;
- 23 мая 2026 года — repeated 20-second timeouts, после retries операции завершились permanently failed;
- 23 мая 2026 года — service-account JSON parse failure;
- 23 мая 2026 года — credentials reported as not configured;
- 8 июня 2026 года — OAuth connection refused повторился и исчерпал retries.

**Влияние:** code processing, subscription commands и sync `redeemer_accounts` были частично или полностью недоступны. Код имеет retry/backoff, но после пяти attempts текущая операция завершается ошибкой.

**Текущий статус:** credentials/network values намеренно не проверялись и не раскрывались.

## 6. Исторически многие HoYoverse sessions стали недействительными

**Доказательство:** promo/main logs 23 мая 2026 года содержат массовые `not_authenticated`, `reconnect_required` и retcode authentication timeout для нескольких user-owned accounts и игр; subscriber backfill завершался с failures.

**Влияние:** auto-redeem и часть check-in операций пропускаются до reconnect. Cleanup может удалить user-owned account после трёх дней reconnect-required состояния.

**Примечание:** это подтверждённая operational проблема внешних sessions, а не доказанный дефект шифрования или account store.

## 7. `/redeem-connect` уже приводил к двойному acknowledgement interaction

**Доказательство:** main и PM2 error logs 23 мая 2026 года содержат `Interaction error in redeem-connect: Interaction has already been acknowledged.`

**Влияние:** пользователь получает ошибку Discord interaction, хотя connect request мог быть частично создан. Требуется сопоставлять лог со `storage/redeemer/connect_requests.json` перед повтором.

**Root cause:** по имеющимся логам не подтверждён; не следует утверждать, что виновата конкретная строка без воспроизведения.

## 8. `SUBSCRIBER_NOTIFICATIONS_ENABLED` не работает как global switch

**Доказательство в коде:** `src/config.js` читает переменную, но других ссылок на `botConfig.subscriberNotificationsEnabled` нет. `sendCodesToSubscribers()` всегда возвращает `notificationsEnabled: true` и выполняет DM loop.

**Влияние:** изменение этой env не отключает subscriber DMs, хотя admin response содержит текст о возможном global disable.

## 9. Discord channel configuration частично hardcoded

**Доказательство в коде:** `.env.example` объявляет `DISCORD_CHANNEL_ID`, но `src/` не читает `process.env.DISCORD_CHANNEL_ID`. Main и три game channel IDs находятся в `src/consts.js`; Reddit targets также hardcoded в `src/redditParser.js`.

**Влияние:** изменение env не перенаправляет публикации; перенос в другой guild требует изменения source и несёт риск отправки в прежние channels.

## 10. Часть пользовательских строк повреждена mojibake

**Доказательство в коде:** в `src/interactionCommands.js` ответы `/code` и `/current_codes` содержат литералы вида `Р...С...`, тогда как соседние русские сообщения представлены корректным Unicode escape или нормальным UTF-8.

**Влияние:** пользователи могут видеть нечитаемый текст при missing input, oversized input, invalid code, пустом результате и некоторых `/current_codes` ответах.

## 11. `CHANGELOG_USER.md` не соответствует текущему `/code` flow

**Доказательство:** changelog утверждает, что `/code` создаёт persistent moderation request с Approve/Reject. Текущий `interactionCommands.js` после format и live validation вызывает `publishCodeSubmission()` напрямую. В `src/` нет ссылки на `storage/moderation_queue.json` и нет button moderation handlers; `bot.js` игнорирует все button interactions.

**Влияние:** оператор может ошибочно ожидать ручную модерацию и безопасную очередь, которых в текущем runtime нет.

## 12. Tracked `LOG_URLS.md` содержит token-like query и публичный endpoint

**Доказательство:** файл отслеживается Git и содержит готовые viewer URLs с query token и public IP. Значение здесь намеренно не повторяется.

**Влияние:** если token всё ещё действителен, его следует считать раскрытым всем, у кого есть repository history. HTTP URL также не обеспечивает TLS.

**Не выполнено:** token rotation, изменение файла или production config — вне scope этой задачи.

## 13. Нет автоматических тестов

**Доказательство:** `npm test` — placeholder, который всегда печатает `Error: no test specified` и завершается с кодом 1. В репозитории нет test directory/config.

**Влияние:** regression validation ограничена syntax checks и ручными/live integrations, многие из которых затрагивают Discord, Sheets или HoYoverse.

## 14. Расписание и текст лога revalidation расходятся

**Доказательство:** `bot.js` планирует daily maintenance на 08:00 MSK, но `runDailyCodeRevalidation()` пишет `Starting daily promo code revalidation (12:01 MSK)`.

**Влияние:** журнал вводит оператора в заблуждение при расследовании времени запуска. Фактический scheduler определяется 08:00 constants.

## 15. Остаточные Reddit media files присутствуют

**Доказательство:** в `storage/reddit-media/` обнаружено множество файлов с `.tmp` в имени, хотя штатный send flow вызывает cleanup в `finally`.

**Влияние:** каталог может постепенно занимать диск после process interruption или путей, не дошедших до cleanup.

**Root cause:** не подтверждён. Нельзя автоматически удалять эти файлы без сопоставления с active process и debug needs.

## 16. Bundled Windows Redeem Helper несовместим с текущим server API

**Доказательство:** `dist/redeem-helper/bundle/Start-RedeemHelper.ps1` запрашивает `<connect URL>/bootstrap` и отправляет данные на предоставленный upload URL. В текущих `src/index.js` и `src/redeemer/connectFlow.js` нет bootstrap/upload routes или transport public-key flow; доступны только server-side remote-browser routes `start`, `state`, `screenshot`, `action`, `finalize` и `finalize-progress`.

**Влияние:** инструкции из `dist/redeem-helper/bundle/README.txt` не могут завершить подключение против текущей версии server.

**Не установлено:** относится ли bundle к незавершённой или удалённой версии API.
