---
name: debug-production
description: Расследование и минимальное исправление production-багов работающего Discord-бота Ayaka по коду и доступным логам. Использовать для инцидентов, регрессий, зависших workers, пропавших публикаций и симптомов PM2/runtime; не использовать для разработки новых функций.
---

# Debug production

Следуй `AGENTS.md`. До любых изменений:

1. Прочитай `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md` и `docs/DEBUGGING.md`.
2. Проверь `git status`, локализуй подсистему и найди её точку запуска, код, зависимости и состояние.
3. Изучи доступные логи безопасными read-only командами из документации.
4. Раздели наблюдаемые факты, гипотезы и подтверждённую root cause.
5. До patch выдай короткий diagnosis. Если пользователь просил только диагностику, не меняй файлы.
6. Если исправление запрошено, внеси минимальный patch без unrelated changes и проверь его локально доступными checks.

Не перезапускай PM2 без явной команды пользователя. Не отправляй тестовые сообщения в Discord, не выполняй реальные promo redeem/check-in операции и не изменяй production data, secrets или environment.

Финальный ответ оформи разделами:

- Root cause
- Evidence
- Files changed
- Validation
- Remaining uncertainty
