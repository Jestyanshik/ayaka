---
name: debug-external-integration
description: Диагностика Reddit, Google Sheets, HoYoverse и других внешних API в Ayaka, включая polling, rate limits, deduplication и восстановление workers после ошибок. Использовать для таймаутов, 4xx/5xx, пропущенных или дублированных данных и остановившихся интеграций.
---

# Debug external integration

Следуй `AGENTS.md` и прочитай относящиеся к интеграции разделы в `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`, `docs/DEBUGGING.md` и `docs/KNOWN_ISSUES.md`. Проверь `git status`, затем проследи путь от конфигурации и scheduler до внешнего запроса, обработки ответа, dedup/state и конечного действия.

Обязательно проверь:

- URL и конфигурацию без вывода значений секретов;
- lifecycle scheduler/polling: старт, единственный экземпляр и назначение следующего цикла;
- timeout, HTTP status, `429`, retry/backoff/jitter и временные сетевые ошибки;
- Promise rejection, malformed responses и поведение после `throw`;
- зависшие `running`/`fetching`/`processing` flags и их очистку через `finally`;
- dedup: идентификаторы, фильтры и момент записи состояния `processed` относительно успешного действия;
- восстановление следующего polling cycle после ошибки.

Предпочитай read-only и dry-run проверки с fixtures/mocks. Не выполняй реальные Discord posts, promo redeem/check-in или destructive API actions. Перед patch отдели факты от гипотез и сообщи краткий diagnosis; исправляй только по запросу пользователя и минимальным изменением.
