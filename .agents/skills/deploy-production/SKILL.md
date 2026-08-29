---
name: deploy-production
description: Безопасный deployment Ayaka в production через Remote SSH. Использовать только по явной просьбе пользователя развернуть уже подготовленные изменения; не использовать для локальной разработки или диагностики без deployment.
---

# Deploy production

Следуй `AGENTS.md` и `docs/OPERATIONS.md`. Deployment разрешён только по явной
просьбе пользователя.

## Production context

- SSH user: `codex`.
- Repository: `/root/ayaka/ayaka`.
- PM2 текущего пользователя содержит только process `ayaka`.
- Никогда не используй `sudo`, не трогай `game-rpc-server` и не выполняй
  `pm2 restart all`.

## Workflow

1. Подключись через Remote SSH как `codex` и перейди в `/root/ayaka/ayaka`.
2. Выполни `git status`, затем `git fetch origin`. Покажи текущий `HEAD` и
   целевой `origin/main`, проверь tracked changes и server-only untracked files.
   Не удаляй и не перезаписывай untracked/backup files. При конфликтующем или
   непонятном dirty state остановись и сообщи пользователю.
3. Определи изменённые файлы между `HEAD` и `origin/main`. Deployment допускает
   только fast-forward через `git pull --ff-only`. Никогда не используй
   `git reset --hard`, не выполняй commit или push на production.
4. Запускай `npm ci` или `npm install` только если изменились `package.json` или
   lockfile. Перед restart выполни релевантные проверки обновлённых файлов; для
   изменённых JavaScript-файлов как минимум `node --check`, когда применимо.
5. Перезапусти только `pm2 restart ayaka`.
6. После restart выполни `pm2 status` и
   `pm2 logs ayaka --lines 100 --nostream`. Убедись, что нет crash loop,
   `EACCES`, uncaught errors и bot дошёл до ready-состояния.

Если pull, проверки или startup неуспешны, не делай хаотичных исправлений на
production. Остановись, зафиксируй факты и предложи безопасный rollback либо
исправление вне production.
