---
name: implement-discord-feature
description: Реализация новой функции Discord-бота Ayaka по пользовательскому описанию в существующем стиле проекта. Использовать для новых команд, interactions, Discord-событий, форматирования и отправки сообщений; не использовать для чистой диагностики production-инцидента.
---

# Implement Discord feature

Следуй `AGENTS.md` и релевантным документам в `docs/`. Затем:

1. Проверь `git status`, найди существующий аналог и всех связанных callers/state.
2. Определи минимальный набор файлов и сообщи короткий implementation plan.
3. Реализуй функцию в существующем стиле без новой архитектуры или зависимости, если они не нужны.
4. По возможности отдели business logic от Discord send.
5. Учти permissions, interaction acknowledgement, Discord API errors и момент записи успешного состояния.
6. Не отправляй реальные сообщения во время тестов; используй mocks, fixtures или dry-run.
7. Выполни доступные syntax/static checks из `package.json` и релевантные локальные тесты.
8. Обновляй docs только при реальном изменении architecture, operations или configuration.

Финальный ответ оформи разделами:

- What changed
- Files
- How it works
- Validation
- Manual test steps
