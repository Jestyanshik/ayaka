import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { files } from './config.js';

const STORE_PATH = files.processedRedditPosts;
const LOCK_PATH = `${STORE_PATH}.lock`;
const LOCK_RETRY_MS = 100;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const FAILED_RETRY_AFTER_MS = 30 * 60 * 1000;
const PROCESSING_STALE_MS = 20 * 60 * 1000;

let storeQueueTail = Promise.resolve();

function nowIso() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureStoreDir() {
  mkdirSync(path.dirname(STORE_PATH), { recursive: true });
}

function makeKey(subreddit, postId) {
  return `${String(subreddit || '').trim().toLowerCase()}:${String(postId || '').trim()}`;
}

function createEmptyStore() {
  return {
    version: 1,
    entries: {},
  };
}

function readStore() {
  ensureStoreDir();
  if (!existsSync(STORE_PATH)) {
    return createEmptyStore();
  }

  try {
    const parsed = JSON.parse(readFileSync(STORE_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : createEmptyStore();
  } catch {
    return createEmptyStore();
  }
}

function writeStore(store) {
  ensureStoreDir();
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

async function acquireLock() {
  ensureStoreDir();
  const startedAt = Date.now();

  while (true) {
    try {
      mkdirSync(LOCK_PATH);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }

      try {
        const lockStats = await stat(LOCK_PATH);
        const ageMs = Date.now() - Number(lockStats.mtimeMs || 0);
        if (Number.isFinite(ageMs) && ageMs >= LOCK_STALE_MS) {
          await rm(LOCK_PATH, { recursive: true, force: true });
          console.warn(`[reddit-store] Removed stale lock: path=${LOCK_PATH} ageMs=${Math.floor(ageMs)} reason=stale_lock_cleanup`);
          continue;
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') {
          continue;
        }
      }

      if ((Date.now() - startedAt) >= LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for reddit post store lock: ${LOCK_PATH}`);
      }

      await sleep(LOCK_RETRY_MS);
    }
  }
}

async function releaseLock() {
  await rm(LOCK_PATH, { recursive: true, force: true }).catch(() => {});
}

async function withStoreLock(task) {
  const taskPromise = storeQueueTail.catch(() => {}).then(async () => {
    await acquireLock();
    try {
      return await task();
    } finally {
      await releaseLock();
    }
  });
  storeQueueTail = taskPromise.catch(() => {});
  return taskPromise;
}

function getRetryAfterMs(entry) {
  const retryAfterAtMs = Date.parse(String(entry?.retryAfterAt || '').trim());
  return Number.isFinite(retryAfterAtMs) ? retryAfterAtMs - Date.now() : 0;
}

function sanitizeError(value) {
  const normalized = String(value || '').replace(/\s+/gu, ' ').trim();
  return normalized.length > 300 ? `${normalized.slice(0, 297)}...` : normalized;
}

function isStaleProcessingEntry(entry) {
  if (entry?.status !== 'processing') {
    return false;
  }

  const updatedAtMs = Date.parse(String(entry?.updatedAt || entry?.firstSeenAt || '').trim());
  return Number.isFinite(updatedAtMs) && (Date.now() - updatedAtMs) >= PROCESSING_STALE_MS;
}

export function getProcessedRedditPostsStorePath() {
  return STORE_PATH;
}

export async function migrateLegacyRedditSeenIds(legacyLastPosts = {}) {
  return withStoreLock(async () => {
    const store = readStore();
    let imported = 0;

    for (const [subreddit, postIds] of Object.entries(legacyLastPosts || {})) {
      for (const postId of Object.keys(postIds || {})) {
        const key = makeKey(subreddit, postId);
        if (store.entries[key]) {
          continue;
        }

        store.entries[key] = {
          subreddit,
          postId,
          permalink: '',
          title: '',
          firstSeenAt: nowIso(),
          sentAt: nowIso(),
          status: 'sent',
          error: '',
          source: 'legacy_last_posts',
        };
        imported += 1;
      }
    }

    if (imported > 0) {
      writeStore(store);
    }

    return imported;
  });
}

export async function reserveRedditPost({
  subreddit,
  postId,
  permalink = '',
  title = '',
}) {
  const normalizedSubreddit = String(subreddit || '').trim();
  const normalizedPostId = String(postId || '').trim();
  if (!normalizedSubreddit || !normalizedPostId) {
    throw new Error('subreddit and postId are required to reserve a reddit post.');
  }

  return withStoreLock(async () => {
    const store = readStore();
    const key = makeKey(normalizedSubreddit, normalizedPostId);
    const existing = store.entries[key] || null;

    if (existing) {
      if (isStaleProcessingEntry(existing)) {
        console.warn(`[reddit-store] Released stale processing entry: subreddit=${normalizedSubreddit} postId=${normalizedPostId} title=${existing.title || ''} reason=stale_processing_cleanup`);
        delete store.entries[key];
      }
    }

    const current = store.entries[key] || null;

    if (current) {
      const retryAfterMs = getRetryAfterMs(current);
      if (
        current.status === 'sent'
        || current.status === 'processing'
        || current.status === 'failed_too_large'
        || (current.status === 'failed' && retryAfterMs > 0)
      ) {
        return {
          duplicate: true,
          reservationId: '',
          entry: current,
          reason: current.status === 'failed' ? 'retry_after' : 'duplicate_reddit_post',
        };
      }
    }

    const reservationId = randomUUID();
    const entry = {
      subreddit: normalizedSubreddit,
      postId: normalizedPostId,
      permalink: String(permalink || '').trim(),
      title: String(title || '').trim(),
      firstSeenAt: current?.firstSeenAt || nowIso(),
      sentAt: current?.sentAt || '',
      status: 'processing',
      error: '',
      retryAfterAt: '',
      reservationId,
      updatedAt: nowIso(),
    };
    store.entries[key] = entry;
    writeStore(store);

    return {
      duplicate: false,
      reservationId,
      entry,
      reason: 'reserved',
    };
  });
}

export async function commitRedditPost({
  subreddit,
  postId,
  reservationId,
}) {
  return withStoreLock(async () => {
    const store = readStore();
    const key = makeKey(subreddit, postId);
    const entry = store.entries[key];
    if (!entry || entry.reservationId !== reservationId) {
      return false;
    }

    store.entries[key] = {
      ...entry,
      status: 'sent',
      sentAt: nowIso(),
      retryAfterAt: '',
      error: '',
      updatedAt: nowIso(),
    };
    writeStore(store);
    return true;
  });
}

export async function markRedditPostTooLarge({
  subreddit,
  postId,
  reservationId,
  error = '',
}) {
  return withStoreLock(async () => {
    const store = readStore();
    const key = makeKey(subreddit, postId);
    const entry = store.entries[key];
    if (!entry || entry.reservationId !== reservationId) {
      return false;
    }

    store.entries[key] = {
      ...entry,
      status: 'failed_too_large',
      retryAfterAt: '',
      error: sanitizeError(error),
      updatedAt: nowIso(),
    };
    writeStore(store);
    return true;
  });
}

export async function markRedditPostFailed({
  subreddit,
  postId,
  reservationId,
  error = '',
  retryAfterMs = FAILED_RETRY_AFTER_MS,
}) {
  return withStoreLock(async () => {
    const store = readStore();
    const key = makeKey(subreddit, postId);
    const entry = store.entries[key];
    if (!entry || entry.reservationId !== reservationId) {
      return false;
    }

    store.entries[key] = {
      ...entry,
      status: 'failed',
      retryAfterAt: new Date(Date.now() + Math.max(1_000, retryAfterMs)).toISOString(),
      error: sanitizeError(error),
      updatedAt: nowIso(),
    };
    writeStore(store);
    return true;
  });
}

export async function releaseRedditPostReservation({
  subreddit,
  postId,
  reservationId,
}) {
  return withStoreLock(async () => {
    const store = readStore();
    const key = makeKey(subreddit, postId);
    const entry = store.entries[key];
    if (!entry || entry.reservationId !== reservationId) {
      return false;
    }

    delete store.entries[key];
    writeStore(store);
    return true;
  });
}
