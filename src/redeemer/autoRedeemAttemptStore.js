import fs from 'node:fs';
import path from 'node:path';
import { files } from '../config.js';
import { normalizeCodeValue } from '../codeIdentity.js';

const LOCK_PATH = `${files.autoRedeemAttempts}.lock`;
const LOCK_RETRY_MS = 100;
const LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 45 * 60 * 1000;

let storeQueueTail = Promise.resolve();

function nowIso() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function ensureStoreDir() {
  fs.mkdirSync(path.dirname(files.autoRedeemAttempts), { recursive: true });
}

function buildAttemptKey(game, normalizedCode, accountId) {
  return [
    String(game || '').trim().toLowerCase(),
    String(normalizedCode || '').trim().toUpperCase(),
    String(accountId || '').trim().toLowerCase(),
  ].join(':');
}

function createEmptyStore() {
  return {
    version: 1,
    entries: {},
  };
}

function readStore() {
  ensureStoreDir();
  if (!fs.existsSync(files.autoRedeemAttempts)) {
    return createEmptyStore();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(files.autoRedeemAttempts, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      return parsed;
    }
  } catch {
    // fall through
  }

  return createEmptyStore();
}

function writeStore(store) {
  ensureStoreDir();
  fs.writeFileSync(files.autoRedeemAttempts, JSON.stringify(store, null, 2), 'utf8');
}

async function acquireLock() {
  const startedAt = Date.now();
  ensureStoreDir();

  while (true) {
    try {
      fs.mkdirSync(LOCK_PATH);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }

      if ((Date.now() - startedAt) >= LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for auto-redeem attempt lock: ${LOCK_PATH}`);
      }

      await sleep(LOCK_RETRY_MS);
    }
  }
}

function releaseLock() {
  try {
    fs.rmdirSync(LOCK_PATH);
  } catch {
    // ignore lock cleanup issues
  }
}

async function withStoreLock(task) {
  const runTask = async () => {
    await acquireLock();
    try {
      return await task();
    } finally {
      releaseLock();
    }
  };

  const taskPromise = storeQueueTail.then(runTask, runTask);
  storeQueueTail = taskPromise.catch(() => {});
  return taskPromise;
}

function normalizeClassification(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeStatus(value) {
  return String(value || '').trim().toLowerCase();
}

function buildEntryPayload({
  game,
  normalizedCode,
  originalCode = '',
  accountId,
  firstAttemptAt = '',
  lastAttemptAt = '',
  classification = '',
  retcode = null,
  text = '',
  status = '',
  retryAfterAt = '',
}) {
  return {
    game: String(game || '').trim().toLowerCase(),
    normalizedCode: String(normalizedCode || '').trim().toUpperCase(),
    originalCode: String(originalCode || '').trim(),
    accountId: String(accountId || '').trim().toLowerCase(),
    firstAttemptAt: firstAttemptAt || lastAttemptAt || nowIso(),
    lastAttemptAt: lastAttemptAt || nowIso(),
    classification: normalizeClassification(classification),
    retcode: retcode ?? null,
    text: String(text || '').trim(),
    status: normalizeStatus(status),
    retryAfterAt: String(retryAfterAt || '').trim(),
  };
}

export function normalizeAutoRedeemCode(code) {
  return normalizeCodeValue(code);
}

export function isTerminalAutoRedeemClassification(classification) {
  return new Set([
    'success',
    'already_redeemed',
    'not_authenticated',
    'no_role',
    'expired',
    'invalid',
    'max_usage_reached',
    'unusable',
  ]).has(normalizeClassification(classification));
}

export function shouldRetryAutoRedeemClassification(classification) {
  return new Set([
    'network_timeout',
    'api_error',
    'unknown_error',
  ]).has(normalizeClassification(classification));
}

export function resolveAutoRedeemAttemptStatus(classification) {
  if (isTerminalAutoRedeemClassification(classification)) {
    return 'terminal';
  }

  if (shouldRetryAutoRedeemClassification(classification)) {
    return 'retryable';
  }

  return 'transient';
}

export function buildRetryAfterAt(delayMs = DEFAULT_RETRY_DELAY_MS) {
  return new Date(Date.now() + Math.max(0, Number(delayMs) || 0)).toISOString();
}

export async function checkAutoRedeemAttempt(game, code, accountId) {
  const normalizedCode = normalizeAutoRedeemCode(code);
  const normalizedGame = String(game || '').trim().toLowerCase();
  const normalizedAccountId = String(accountId || '').trim().toLowerCase();
  if (!normalizedGame || !normalizedCode || !normalizedAccountId) {
    return {
      normalizedCode,
      skip: false,
      entry: null,
    };
  }

  return withStoreLock(async () => {
    const store = readStore();
    const key = buildAttemptKey(normalizedGame, normalizedCode, normalizedAccountId);
    const entry = store.entries[key] || null;
    if (!entry) {
      return {
        normalizedCode,
        skip: false,
        entry: null,
      };
    }

    const status = normalizeStatus(entry.status);
    if (status === 'terminal') {
      return {
        normalizedCode,
        skip: true,
        entry,
      };
    }

    if (status === 'retryable' && entry.retryAfterAt) {
      const retryAfterMs = Date.parse(entry.retryAfterAt);
      if (Number.isFinite(retryAfterMs) && retryAfterMs > Date.now()) {
        return {
          normalizedCode,
          skip: true,
          entry,
        };
      }
    }

    return {
      normalizedCode,
      skip: false,
      entry,
    };
  });
}

export async function saveAutoRedeemAttempt({
  game,
  code,
  originalCode = '',
  accountId,
  classification = '',
  retcode = null,
  text = '',
  status = '',
  retryAfterAt = '',
}) {
  const normalizedCode = normalizeAutoRedeemCode(code || originalCode);
  const normalizedGame = String(game || '').trim().toLowerCase();
  const normalizedAccountId = String(accountId || '').trim().toLowerCase();
  if (!normalizedGame || !normalizedCode || !normalizedAccountId) {
    return null;
  }

  return withStoreLock(async () => {
    const store = readStore();
    const key = buildAttemptKey(normalizedGame, normalizedCode, normalizedAccountId);
    const existing = store.entries[key] || null;
    const now = nowIso();
    const resolvedStatus = normalizeStatus(status) || resolveAutoRedeemAttemptStatus(classification);
    const entry = buildEntryPayload({
      game: normalizedGame,
      normalizedCode,
      originalCode: originalCode || existing?.originalCode || code,
      accountId: normalizedAccountId,
      firstAttemptAt: existing?.firstAttemptAt || now,
      lastAttemptAt: now,
      classification,
      retcode,
      text,
      status: resolvedStatus,
      retryAfterAt: resolvedStatus === 'retryable'
        ? (retryAfterAt || buildRetryAfterAt())
        : '',
    });
    store.entries[key] = entry;
    writeStore(store);
    return entry;
  });
}
