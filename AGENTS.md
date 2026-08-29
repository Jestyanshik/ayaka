# AGENTS.md

## Project

This repository contains Ayaka, a long-running Discord bot.

Treat this as a production application, not a throwaway script.

The bot contains multiple independent subsystems and integrations.
Before modifying behavior, inspect the existing implementation and identify
which subsystem owns the behavior.

Do not assume architecture from filenames alone.

## Primary goal

Make small, understandable, reversible changes.

Prefer fixing the root cause over masking symptoms.

Do not perform broad refactors unless the task explicitly requires one.

When debugging an existing problem:
1. reproduce or establish evidence of the problem;
2. trace the relevant execution path;
3. identify the root cause;
4. propose the smallest safe fix;
5. implement it;
6. validate the behavior.

Do not jump directly from a symptom to a speculative fix.

## Planning and change policy

Codex may implement without further approval only when the change is local and
well understood, touches no more than three source files, does not change
persistent state or schema, environment or configuration, authentication or
secrets, scheduler lifecycle, production deployment or PM2, adds no dependency,
and does not broadly change existing behavior.

Show a brief plan and wait for user approval before changing anything when the
task involves any of the following:

- more than three source files, refactoring, or an architecture change;
- Google Sheets schema, other persistent state, migration, or possible data loss;
- Discord permissions or command registration;
- scheduler or polling lifecycle;
- authentication, sessions, cookies, or secrets;
- a new npm dependency;
- production configuration or deployment;
- multiple materially different implementation approaches.

For a normal bug fix, establish and report the diagnosis/root cause first. A
small, safe patch may follow immediately; otherwise request approval for the
plan. For a small Discord feature, show a short implementation plan and proceed
unless an approval condition above applies.

Never run `git commit` or `git push` automatically, and never treat a restart as
a root-cause fix. Check `git status` before changes and show only the relevant
diff summary afterward. Do not fix unrelated issues incidentally; report them
only. Do not reformat or rewrite whole files unnecessarily. Preserve the
existing style and line endings.

## Before changing code

For every non-trivial task:

- inspect the relevant files first;
- search for all callers and related state;
- inspect existing logs;
- inspect package.json for available commands;
- check git status;
- explain briefly what you believe is happening before making a large change.

If the user's assumption conflicts with evidence in the repository or logs,
point it out.

## Production safety

This bot may be running under PM2 in production.

Production deployment is allowed only when the user explicitly requests it and
must follow `.agents/skills/deploy-production/SKILL.md`. Approval of code
changes, diagnostics, or validation does not authorize deployment.

NEVER do any of the following unless explicitly requested:

- restart PM2;
- restart the host;
- kill the production process;
- delete production data;
- clear caches or databases;
- alter production environment variables;
- send test messages to real Discord channels;
- redeem real promo codes as part of a test;
- perform destructive migrations;
- rotate tokens or credentials.

Reading PM2 status and logs is allowed when investigating an issue.

A fix must not rely only on restarting the process.

If a bug can return after restart, find and fix the underlying cause.

## Secrets

Never print, copy, commit, or expose secrets.

This includes:

- Discord tokens;
- API keys;
- cookies;
- HoYoverse sessions;
- webhook URLs;
- OAuth credentials;
- user credentials;
- private subscription URLs.

Do not commit `.env`.

When configuration documentation is needed, use `.env.example` with
placeholder values only.

If secrets appear in logs, redact them in summaries.

## External services

External APIs can fail, timeout, rate-limit, or return malformed data.

All long-running polling/integration code should account for:

- timeouts;
- HTTP errors;
- rate limits such as 429;
- temporary network failures;
- malformed responses;
- retries where appropriate;
- backoff and jitter where appropriate.

A single failed external request must not permanently stop a recurring worker.

Recurring workers must recover on the next cycle unless there is an explicit
reason to stop them.

Use `finally` or equivalent cleanup when state flags/locks are involved.

Avoid infinite retry loops.

## Background workers and schedulers

When changing polling, cron, interval, or scheduled jobs, verify:

- where the worker starts;
- whether it starts exactly once;
- what happens when one iteration throws;
- whether the next iteration still occurs;
- whether locks such as `running`, `fetching`, or `processing` are always reset;
- whether duplicate workers can be created;
- whether shutdown is handled cleanly.

Log enough information to distinguish:
- worker started;
- poll started;
- fetch result;
- items discovered;
- items skipped and why;
- items processed;
- poll failed;
- next retry / next poll.

Do not spam logs every few milliseconds.

## Discord behavior

Do not send live Discord messages during automated tests.

Separate:
- fetching/parsing data;
- deciding whether something should be posted;
- formatting the Discord message;
- sending the Discord message.

Where practical, make logic testable without requiring Discord connectivity.

A post/item should only be marked successfully delivered after the Discord
send succeeds.

## Deduplication

Be careful with deduplication state.

Never mark an external item as successfully processed before the operation
that matters has completed successfully.

When debugging missing posts, inspect:

- external item ID;
- stored item ID;
- permalink/URL;
- timestamps;
- cache/database state;
- filtering rules;
- when the item becomes marked as processed.

Diagnostic output should explain why an item was skipped.

## Logging

Prefer structured, searchable log prefixes such as:

[reddit]
[discord]
[promo]
[sheet-sync]
[scheduler]

Errors should contain enough context to identify:
- subsystem;
- operation;
- relevant non-secret identifier;
- status/error class.

Do not log credentials or full authentication data.

## Code style

Follow the existing project's style.

Do not introduce a new framework, dependency, abstraction, or architectural
pattern unless it clearly improves the requested task.

Prefer existing utilities and patterns over duplicating functionality.

Keep functions reasonably small.

Use descriptive names.

Comments should explain WHY something exists, not narrate obvious code.

## Dependencies

Do not add a dependency if the standard library or an existing dependency
already solves the task adequately.

If adding a dependency is necessary:
- explain why;
- check whether an equivalent dependency already exists;
- keep the change minimal.

Do not upgrade unrelated dependencies during feature/fix work.

## Tests and validation

Before claiming a fix is complete, run the relevant existing checks discovered
from package.json and repository documentation.

At minimum for changed JavaScript files, perform an appropriate syntax or
project-level validation if available.

Prefer focused tests for the changed subsystem.

For integrations with external services, prefer:
- mocked tests;
- fixture data;
- dry-run modes;
- read-only fetch tests.

Do not perform destructive live tests.

If a test cannot be run, explicitly say what was not tested and why.

## Git

Before modifications, inspect:

git status
git diff

Do not overwrite unrelated user changes.

After modifications, show a concise diff summary.

Do not commit secrets or generated junk.

Do not rewrite history.

Do not make unrelated cleanup changes in the same patch.

## Documentation

`docs/` is the source of truth for project knowledge that cannot be inferred
reliably from the code.

Read the relevant documentation before changing a subsystem.

If your change alters architecture, operations, configuration, or a known
failure mode, update the relevant documentation.

Keep AGENTS.md concise; put detailed subsystem knowledge in docs instead.

## Relevant documentation

Read when relevant:

- `docs/ARCHITECTURE.md` — components, data flow, startup, background workers
- `docs/OPERATIONS.md` — PM2, production startup, logs, safe operational commands
- `docs/DEBUGGING.md` — debugging workflows and diagnostic commands
- `docs/KNOWN_ISSUES.md` — known quirks, API limitations, recurring failures

## Task completion

When finished, report:

1. root cause or implementation approach;
2. files changed;
3. important behavior changes;
4. validation/tests performed;
5. anything that remains uncertain.

For bug fixes, distinguish clearly between:
- observed evidence;
- inferred root cause;
- confirmed root cause.

Never claim a problem is fixed solely because the application restarted.
