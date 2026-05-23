import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeCodeValue } from './codeIdentity.js';
import { logToFile } from './logger.js';

const DEDUPE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const PROCESSING_TIMEOUT_MS = 15 * 60 * 1000;
const STORE_PATH = path.join(process.cwd(), 'data', 'processed-codes.json');
const LOCK_PATH = `${STORE_PATH}.lock`;
const LOCK_RETRY_MS = 100;
const LOCK_TIMEOUT_MS = 10_000;

let processQueueTail = Promise.resolve();

function nowIso() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildKey(game, normalizedCode) {
  return `${String(game || '').trim()}:${String(normalizedCode || '').trim()}`;
}

function createEmptyStore() {
  return {
    version: 1,
    entries: {},
  };
}

function getEntryStartedAtMs(entry) {
  const candidate = entry?.processingStartedAt || entry?.firstSeenAt || '';
  const parsed = Date.parse(candidate);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isStaleProcessingEntry(entry, nowMs = Date.now()) {
  if (String(entry?.state || '') !== 'processing') {
    return false;
  }

  const startedAtMs = getEntryStartedAtMs(entry);
  if (!startedAtMs) {
    return true;
  }

  return (nowMs - startedAtMs) > PROCESSING_TIMEOUT_MS;
}

function logStaleProcessingCleanup(entry, ageMs) {
  const normalizedCode = String(entry?.normalizedCode || '').trim();
  const game = String(entry?.game || '').trim();
  const reservationId = String(entry?.reservationId || '').trim();
  logToFile(
    `[dedupe-store] stale_processing_cleanup normalizedCode=${normalizedCode} game=${game} reservationId=${reservationId} ageMs=${ageMs} reason=stale_processing_cleanup`,
    'WARN',
  ).catch(() => {});
}

function cleanupStore(store, {
  nowMs = Date.now(),
  onStaleProcessing = null,
} = {}) {
  const entries = store?.entries && typeof store.entries === 'object' ? store.entries : {};
  for (const [key, entry] of Object.entries(entries)) {
    const firstSeenAtMs = Date.parse(entry?.firstSeenAt || '');
    const startedAtMs = getEntryStartedAtMs(entry);

    if (isStaleProcessingEntry(entry, nowMs)) {
      delete entries[key];
      if (typeof onStaleProcessing === 'function') {
        const ageMs = startedAtMs > 0 ? Math.max(0, nowMs - startedAtMs) : -1;
        onStaleProcessing(entry, ageMs);
      }
      continue;
    }

    if (!Number.isFinite(firstSeenAtMs) || (nowMs - firstSeenAtMs) > DEDUPE_TTL_MS) {
      delete entries[key];
    }
  }

  return {
    version: 1,
    entries,
  };
}

function ensureStoreDir() {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
}

function readStore() {
  ensureStoreDir();
  if (!fs.existsSync(STORE_PATH)) {
    return createEmptyStore();
  }

  try {
    return cleanupStore(JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')));
  } catch {
    return createEmptyStore();
  }
}

function writeStore(store) {
  ensureStoreDir();
  fs.writeFileSync(STORE_PATH, JSON.stringify(cleanupStore(store), null, 2), 'utf8');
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
        throw new Error(`Timed out waiting for dedupe lock: ${LOCK_PATH}`);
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

  const taskPromise = processQueueTail.then(runTask, runTask);
  processQueueTail = taskPromise.catch(() => {});
  return taskPromise;
}

export function normalizeProcessedCode(code) {
  return normalizeCodeValue(code);
}

export async function reserveProcessedCode({
  code,
  game,
  originalCode = '',
  sourceMessageId = '',
}) {
  const normalizedCode = normalizeProcessedCode(code);
  if (!normalizedCode) {
    return {
      duplicate: false,
      normalizedCode: '',
      entry: null,
    };
  }

  return withStoreLock(async () => {
    const store = cleanupStore(readStore(), {
      onStaleProcessing: (entry, ageMs) => {
        logStaleProcessingCleanup(entry, ageMs);
      },
    });
    const key = buildKey(game, normalizedCode);
    const existing = store.entries[key] || null;

    if (existing) {
      return {
        duplicate: true,
        normalizedCode,
        reservationId: '',
        entry: existing,
      };
    }

    const reservationId = randomUUID();
    const entry = {
      normalizedCode,
      game,
      firstSeenAt: nowIso(),
      processingStartedAt: nowIso(),
      sourceMessageId: String(sourceMessageId || '').trim(),
      originalCode: String(originalCode || code || '').trim(),
      state: 'processing',
      reservationId,
    };
    store.entries[key] = entry;
    writeStore(store);
    return {
      duplicate: false,
      normalizedCode,
      reservationId,
      entry,
    };
  });
}

export async function commitProcessedCode({ game, normalizedCode, reservationId }) {
  if (!normalizedCode || !reservationId) {
    return false;
  }

  return withStoreLock(async () => {
    const store = readStore();
    const key = buildKey(game, normalizedCode);
    const entry = store.entries[key];
    if (!entry || entry.reservationId !== reservationId) {
      return false;
    }

    store.entries[key] = {
      ...entry,
      state: 'processed',
      processedAt: nowIso(),
    };
    writeStore(store);
    return true;
  });
}

export async function releaseProcessedCodeReservation({ game, normalizedCode, reservationId }) {
  if (!normalizedCode || !reservationId) {
    return false;
  }

  return withStoreLock(async () => {
    const store = readStore();
    const key = buildKey(game, normalizedCode);
    const entry = store.entries[key];
    if (!entry || entry.reservationId !== reservationId) {
      return false;
    }

    delete store.entries[key];
    writeStore(store);
    return true;
  });
}

export async function cleanupProcessedCodes() {
  return withStoreLock(async () => {
    const before = Object.keys(readStore().entries).length;
    const store = cleanupStore(readStore(), {
      onStaleProcessing: (entry, ageMs) => {
        logStaleProcessingCleanup(entry, ageMs);
      },
    });
    const after = Object.keys(store.entries).length;
    writeStore(store);
    return {
      before,
      after,
      removed: before - after,
      ttlDays: 90,
      processingTimeoutMs: PROCESSING_TIMEOUT_MS,
    };
  });
}
