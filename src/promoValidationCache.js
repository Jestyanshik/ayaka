import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectRoot } from './config.js';
import { normalizeCodeValue } from './codeIdentity.js';
import { logToFile } from './logger.js';

const CACHE_PATH = path.join(projectRoot, 'storage', 'promo-validation-cache.json');
const CORRUPT_CACHE_PATH = `${CACHE_PATH}.corrupt`;
const RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const VALIDATION_ACCOUNT_ERROR_RETRY_MS = 15 * 60 * 1000;
const MAX_ENTRY_AGE_MS = 45 * 24 * 60 * 60 * 1000;
const MAX_TERMINAL_ENTRY_AGE_MS = 90 * 24 * 60 * 60 * 1000;

let writeQueue = Promise.resolve();

function normalizeGame(game) {
  return String(game || '').trim().toLowerCase();
}

function normalizeStatus(classification) {
  return String(classification || '').trim().toLowerCase();
}

function buildKey(game, code) {
  return `${normalizeGame(game)}:${normalizeCodeValue(code)}`;
}

async function loadCache() {
  try {
    const raw = await readFile(CACHE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return cleanupCache(parsed && typeof parsed === 'object' ? parsed : {});
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {};
    }

    if (error instanceof SyntaxError) {
      await rename(CACHE_PATH, CORRUPT_CACHE_PATH).catch(() => {});
      logToFile(`Promo validation cache JSON is corrupted; moved aside and using empty cache: ${error.message}`, 'WARN').catch(() => {});
      return {};
    }

    logToFile(`Promo validation cache read failed; using empty cache: ${error.message}`, 'WARN').catch(() => {});
    return {};
  }
}

async function saveCache(cache) {
  await mkdir(path.dirname(CACHE_PATH), { recursive: true });
  const tempPath = `${CACHE_PATH}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, JSON.stringify(cleanupCache(cache), null, 2), 'utf8');
  await rename(tempPath, CACHE_PATH);
}

function parseEntryTime(entry) {
  const candidates = [
    entry?.checkedAt,
    entry?.nextCheckAt,
    entry?.discoveredAt,
  ];

  for (const candidate of candidates) {
    const parsed = Date.parse(candidate || '');
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return Date.now();
}

function cleanupCache(cache, nowMs = Date.now()) {
  const sourceEntries = cache && typeof cache === 'object' ? Object.entries(cache) : [];
  const cleaned = {};

  for (const [key, entry] of sourceEntries) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const entryAgeMs = nowMs - parseEntryTime(entry);
    const terminal = entry.status === 'terminal_rejected' || isTerminalRejectedPromoClassification(entry.classification);
    const maxAgeMs = terminal ? MAX_TERMINAL_ENTRY_AGE_MS : MAX_ENTRY_AGE_MS;
    if (entryAgeMs > maxAgeMs) {
      continue;
    }

    cleaned[key] = entry;
  }

  return cleaned;
}

async function mutateCache(mutator) {
  writeQueue = writeQueue.then(async () => {
    const cache = await loadCache();
    const result = await mutator(cache);
    await saveCache(cache);
    return result;
  }, async () => {
    const cache = await loadCache();
    const result = await mutator(cache);
    await saveCache(cache);
    return result;
  });

  return writeQueue;
}

export function isLivePromoValidationClassification(classification) {
  return new Set(['success', 'already_redeemed']).has(normalizeStatus(classification));
}

export function isTerminalRejectedPromoClassification(classification) {
  return new Set(['invalid', 'unusable', 'expired', 'max_usage_reached']).has(normalizeStatus(classification));
}

export function isRetryablePromoValidationClassification(classification) {
  return new Set([
    '',
    'unknown',
    'cooldown',
    'api_error',
    'network_timeout',
    'unknown_error',
    'error',
  ]).has(normalizeStatus(classification));
}

export function isValidationAccountErrorClassification(classification) {
  return new Set([
    'not_authenticated',
    'reconnect_required',
    'session_invalid',
    'character_required',
    'no_role',
  ]).has(normalizeStatus(classification));
}

export function buildPromoValidationRetryAfterAt(checkedAt = new Date()) {
  const date = checkedAt instanceof Date ? checkedAt : new Date(checkedAt);
  const baseMs = Number.isFinite(date.getTime()) ? date.getTime() : Date.now();
  return new Date(baseMs + RETRY_COOLDOWN_MS).toISOString();
}

export async function getPromoValidationCacheEntry(game, code) {
  const normalizedCode = normalizeCodeValue(code);
  const normalizedGame = normalizeGame(game);
  if (!normalizedGame || !normalizedCode) {
    return null;
  }

  const cache = await loadCache();
  return cache[buildKey(normalizedGame, normalizedCode)] || null;
}

export async function checkPromoValidationCache(game, code, now = new Date()) {
  const entry = await getPromoValidationCacheEntry(game, code);
  if (!entry) {
    return { skip: false, reason: '', entry: null };
  }

  if (entry.status === 'terminal_rejected' || isTerminalRejectedPromoClassification(entry.classification)) {
    return { skip: true, reason: 'terminal_rejected', entry };
  }

  const retryAfterMs = Date.parse(entry.nextCheckAt || entry.retryAfterAt || '');
  if (entry.status === 'pending_retry' && Number.isFinite(retryAfterMs) && retryAfterMs > now.getTime()) {
    return { skip: true, reason: 'retry_cooldown', entry };
  }

  return { skip: false, reason: '', entry };
}

export async function listDuePromoValidationCandidates(game, now = new Date(), limit = 20) {
  const normalizedGame = normalizeGame(game);
  if (!normalizedGame) {
    return [];
  }

  const cache = await loadCache();
  return Object.values(cache)
    .filter((entry) => {
      if (normalizeGame(entry?.game) !== normalizedGame) {
        return false;
      }

      if (entry.status === 'terminal_rejected' || isTerminalRejectedPromoClassification(entry.classification)) {
        return false;
      }

      if (isLivePromoValidationClassification(entry.classification)) {
        return false;
      }

      const retryAfterMs = Date.parse(entry.nextCheckAt || entry.retryAfterAt || '');
      return !Number.isFinite(retryAfterMs) || retryAfterMs <= now.getTime();
    })
    .sort((left, right) => String(left.discoveredAt || '').localeCompare(String(right.discoveredAt || '')))
    .slice(0, limit)
    .map((entry) => ({
      game: normalizedGame,
      code: normalizeCodeValue(entry.normalizedCode || entry.originalCode),
      originalCode: entry.originalCode || entry.normalizedCode || '',
      description: entry.description || '',
      source: entry.source || 'validation-cache',
      discoveredAt: entry.discoveredAt || '',
      checkedAt: entry.checkedAt || '',
      classification: entry.classification || '',
      text: entry.text || '',
      nextCheckAt: entry.nextCheckAt || '',
      status: entry.status || '',
    }))
    .filter((entry) => entry.code);
}

export async function rememberPromoValidationCandidate({
  game,
  code,
  originalCode = code,
  source = '',
  discoveredAt = new Date().toISOString(),
}) {
  const normalizedGame = normalizeGame(game);
  const normalizedCode = normalizeCodeValue(code);
  if (!normalizedGame || !normalizedCode) {
    return null;
  }

  return mutateCache((cache) => {
    const key = buildKey(normalizedGame, normalizedCode);
    const existing = cache[key] || {};
    cache[key] = {
      ...existing,
      game: normalizedGame,
      normalizedCode,
      originalCode: originalCode || existing.originalCode || normalizedCode,
      source: source || existing.source || '',
      discoveredAt: existing.discoveredAt || discoveredAt,
      status: existing.status || 'candidate',
    };
    return cache[key];
  });
}

export async function savePromoValidationResult({
  game,
  code,
  originalCode = code,
  classification = 'unknown',
  text = '',
  source = '',
  checkedAt = new Date().toISOString(),
}) {
  const normalizedGame = normalizeGame(game);
  const normalizedCode = normalizeCodeValue(code);
  if (!normalizedGame || !normalizedCode) {
    return null;
  }

  const normalizedClassification = normalizeStatus(classification) || 'unknown';
  if (isLivePromoValidationClassification(normalizedClassification)) {
    return mutateCache((cache) => {
      delete cache[buildKey(normalizedGame, normalizedCode)];
      return null;
    });
  }

  const status = isTerminalRejectedPromoClassification(normalizedClassification)
    ? 'terminal_rejected'
    : isValidationAccountErrorClassification(normalizedClassification)
      ? 'validation_account_error'
      : 'pending_retry';
  const nextCheckAt = status === 'pending_retry'
    ? buildPromoValidationRetryAfterAt(checkedAt)
    : status === 'validation_account_error'
      ? new Date((Number.isFinite(Date.parse(checkedAt)) ? Date.parse(checkedAt) : Date.now()) + VALIDATION_ACCOUNT_ERROR_RETRY_MS).toISOString()
      : '';

  return mutateCache((cache) => {
    const key = buildKey(normalizedGame, normalizedCode);
    const existing = cache[key] || {};
    cache[key] = {
      ...existing,
      game: normalizedGame,
      normalizedCode,
      originalCode: originalCode || existing.originalCode || normalizedCode,
      classification: normalizedClassification,
      text: String(text || '').trim(),
      source: source || existing.source || '',
      checkedAt,
      nextCheckAt,
      status,
    };
    return cache[key];
  });
}
