import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files } from '../config.js';
import { sendDirectMessage } from '../discordClient.js';
import { logToFile } from '../logger.js';
import {
  ListRedeemerAccounts,
  PatchRedeemerAccountsSheet,
  ReadLegacyRedeemerAccountSessions,
  ReplaceRedeemerAccountsSheet,
} from '../database.js';
import { normalizeSheetTimestamp } from '../sheetDate.js';
import { decryptSessionState, encryptSessionState } from './encryption.js';
import { getRedeemGame, REDEEM_GAME_KEYS } from './constants.js';
import { resolveHoYoverseAccountProfile } from './sessionProfile.js';

function nowIso() {
  return new Date().toISOString();
}

function normalizeAccountStatus(value, fallback = '') {
  const normalized = String(value || '').trim();
  return normalized || fallback;
}

function normalizeAccountStatusDetails(value, fallback = '') {
  const normalized = String(value || '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!normalized) {
    return fallback;
  }

  return normalized.length > 250
    ? `${normalized.slice(0, 247)}...`
    : normalized;
}

function normalizeAccountStatusDetailsValue(value) {
  const normalized = String(value || '')
    .replace(/\s+/gu, ' ')
    .trim();

  return normalized.length > 250
    ? `${normalized.slice(0, 247)}...`
    : normalized;
}

let redeemerMutationQueue = Promise.resolve();
const ACCOUNT_LOCK_RETRY_MS = 100;
const ACCOUNT_LOCK_TIMEOUT_MS = 10_000;
const ACCOUNT_LOCK_STALE_MS = 5 * 60 * 1000;

function sanitizeAccountId(accountId) {
  return String(accountId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

function normalizeTimestampValue(value) {
  return normalizeSheetTimestamp(value);
}

async function ensureRedeemerStorage() {
  await mkdir(path.dirname(files.redeemerAccounts), { recursive: true });
  await mkdir(files.redeemerSessionsDir, { recursive: true });

  try {
    await readFile(files.redeemerAccounts, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      await writeFile(files.redeemerAccounts, JSON.stringify({ version: 1, accounts: [] }, null, 2), 'utf8');
      return;
    }

    throw error;
  }
}

async function readFallbackAccountsFile() {
  await ensureRedeemerStorage();
  const raw = await readFile(files.redeemerAccounts, 'utf8');

  try {
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.accounts)) {
      return parsed;
    }
  } catch {
    // fall through
  }

  return { version: 1, accounts: [] };
}

function parseGamesFromSheetValue(value) {
  const labelToGameKey = new Map(
    REDEEM_GAME_KEYS.map((gameKey) => {
      const definition = getRedeemGame(gameKey);
      return [definition.label.toLowerCase(), gameKey];
    }),
  );

  return [...new Set(
    String(value || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .map((entry) => labelToGameKey.get(entry) || entry)
      .filter((entry) => REDEEM_GAME_KEYS.includes(entry)),
  )];
}

function isEncryptedSessionBlob(value) {
  return /^\s*\{"v":\d+,"alg":"aes-256-gcm"/u.test(String(value || '').trim());
}

function isUsableHydratedAccount(account) {
  if (!account?.id) {
    return false;
  }

  if (!account.server || isEncryptedSessionBlob(account.server)) {
    return false;
  }

  return normalizeGames(account.games).length > 0;
}

function normalizeSheetAccountRow(row) {
  return {
    id: sanitizeAccountId(row.accountId),
    ownerUserId: row.discordId || '',
    ownerUserTag: row.discordUsername || '',
    label: row.accountId || '',
    games: parseGamesFromSheetValue(row.games),
    server: row.server || '',
    hoyoverseAccountName: row.hoyoverseAccountName || '',
    hoyoverseAccountId: '',
    sessionStateEnc: row.sessionStateEnc || '',
    connectedAt: normalizeTimestampValue(row.addedAt),
    lastSessionSaveAt: normalizeTimestampValue(row.updatedAt || row.lastLoginAt || ''),
    lastRedeemAttemptAt: normalizeTimestampValue(row.lastRedeemAttemptAt),
    lastSessionCheckAt: normalizeTimestampValue(row.lastSessionCheckAt),
    statusUpdatedAt: normalizeTimestampValue(row.statusUpdatedAt || ''),
    accountStatus: normalizeAccountStatus(row.accountStatus, ''),
    accountStatusDetails: normalizeAccountStatusDetails(row.accountStatusDetails, ''),
    createdAt: normalizeTimestampValue(row.addedAt),
    updatedAt: normalizeTimestampValue(row.updatedAt),
    lastLoginAt: normalizeTimestampValue(row.lastLoginAt),
  };
}

function mergeAccountFromSheet(sheetAccount, fallbackAccount) {
  const sheetGames = normalizeGames(sheetAccount.games);
  const fallbackGames = normalizeGames(fallbackAccount?.games);

  return {
    id: sanitizeAccountId(sheetAccount.id || fallbackAccount?.id || ''),
    ownerUserId: sheetAccount.ownerUserId || fallbackAccount?.ownerUserId || '',
    ownerUserTag: sheetAccount.ownerUserTag || fallbackAccount?.ownerUserTag || '',
    label: fallbackAccount?.label || sheetAccount.label || sheetAccount.id,
    games: sheetGames.length > 0 ? sheetGames : fallbackGames,
    server: sheetAccount.server || fallbackAccount?.server || '',
    hoyoverseAccountName: fallbackAccount?.hoyoverseAccountName || sheetAccount.hoyoverseAccountName || '',
    hoyoverseAccountId: fallbackAccount?.hoyoverseAccountId || '',
    sessionStateEnc: sheetAccount.sessionStateEnc || fallbackAccount?.sessionStateEnc || '',
    connectedAt: pickLatestTimeValue(
      fallbackAccount?.connectedAt || fallbackAccount?.createdAt || '',
      sheetAccount.connectedAt || '',
    ),
    lastSessionSaveAt: pickLatestTimeValue(
      fallbackAccount?.lastSessionSaveAt || fallbackAccount?.lastLoginAt || fallbackAccount?.updatedAt || '',
      sheetAccount.lastSessionSaveAt || '',
    ),
    lastRedeemAttemptAt: pickLatestTimeValue(
      fallbackAccount?.lastRedeemAttemptAt || '',
      sheetAccount.lastRedeemAttemptAt || '',
    ),
    lastSessionCheckAt: pickLatestTimeValue(
      fallbackAccount?.lastSessionCheckAt || '',
      sheetAccount.lastSessionCheckAt || '',
    ),
    statusUpdatedAt: pickLatestTimeValue(
      fallbackAccount?.statusUpdatedAt || '',
      sheetAccount.statusUpdatedAt || '',
    ),
    accountStatus: normalizeAccountStatus(sheetAccount.accountStatus, fallbackAccount?.accountStatus || ''),
    accountStatusDetails: normalizeAccountStatusDetails(sheetAccount.accountStatusDetails, fallbackAccount?.accountStatusDetails || ''),
    createdAt: pickLatestTimeValue(fallbackAccount?.createdAt || '', sheetAccount.createdAt || ''),
    updatedAt: pickLatestTimeValue(
      fallbackAccount?.updatedAt || fallbackAccount?.lastLoginAt || '',
      sheetAccount.updatedAt || sheetAccount.lastLoginAt || '',
    ),
    lastLoginAt: pickLatestTimeValue(
      fallbackAccount?.lastLoginAt || fallbackAccount?.updatedAt || '',
      sheetAccount.lastLoginAt || '',
    ),
  };
}

async function hydrateAccountsFromSheetIfNeeded(data) {
  const fallbackAccounts = Array.isArray(data.accounts) ? data.accounts : [];

  try {
    const sheetRows = await ListRedeemerAccounts();
    const sheetAccounts = sheetRows
      .map(normalizeSheetAccountRow)
      .filter(isUsableHydratedAccount);

    const fallbackById = new Map(
      fallbackAccounts
        .filter((account) => account?.id)
        .map((account) => [account.id, account]),
    );
    const mergedAccounts = sheetAccounts.map((sheetAccount) => (
      mergeAccountFromSheet(sheetAccount, fallbackById.get(sheetAccount.id))
    ));

    const hydratedData = {
      version: 1,
      accounts: mergedAccounts,
    };

    if (JSON.stringify(hydratedData) !== JSON.stringify(data)) {
      await writeFallbackAccountsFile(hydratedData);
    }

    return hydratedData;
  } catch {
    return data;
  }
}

async function migrateMissingSessionsFromLegacySheet(data) {
  const missingSessions = data.accounts.some((account) => !account.sessionStateEnc);
  if (!missingSessions) {
    return data;
  }

  try {
    const legacyRows = await ReadLegacyRedeemerAccountSessions();
    let changed = false;

    for (const account of data.accounts) {
      if (account.sessionStateEnc) {
        continue;
      }

      const legacy = legacyRows.find((row) => row.accountId === account.id);
      if (!legacy) {
        continue;
      }

      account.sessionStateEnc = legacy.sessionStateEnc;
      account.connectedAt = account.connectedAt || legacy.createdAt;
      account.lastSessionSaveAt = account.lastSessionSaveAt || legacy.updatedAt || legacy.lastLoginAt;
      account.lastRedeemAttemptAt = account.lastRedeemAttemptAt || legacy.lastRedeemAttemptAt || '';
      account.lastSessionCheckAt = account.lastSessionCheckAt || legacy.lastSessionCheckAt || '';
      account.statusUpdatedAt = account.statusUpdatedAt || legacy.statusUpdatedAt || '';
      account.accountStatus = normalizeAccountStatus(account.accountStatus, legacy.accountStatus || '');
      account.accountStatusDetails = normalizeAccountStatusDetails(account.accountStatusDetails, legacy.accountStatusDetails || '');
      account.createdAt = account.createdAt || legacy.createdAt;
      account.updatedAt = account.updatedAt || legacy.updatedAt;
      account.lastLoginAt = account.lastLoginAt || legacy.lastLoginAt;
      account.server = account.server || legacy.server;
      account.ownerUserId = account.ownerUserId || legacy.ownerUserId;
      account.ownerUserTag = account.ownerUserTag || legacy.ownerUserTag;
      account.label = account.label || legacy.label;
      changed = true;
    }

    if (changed) {
      await writeFallbackAccountsFile(data);
    }
  } catch {
    // ignore migration issues and keep local fallback as-is
  }

  return data;
}

async function writeFallbackAccountsFile(data) {
  await ensureRedeemerStorage();
  await writeFile(files.redeemerAccounts, JSON.stringify(data, null, 2), 'utf8');
}

function getAccountsLockPath() {
  return `${files.redeemerAccounts}.lock`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireAccountsLock() {
  const startedAt = Date.now();
  const lockPath = getAccountsLockPath();

  while (true) {
    try {
      await mkdir(lockPath);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }

      try {
        const lockStats = await stat(lockPath);
        const ageMs = Date.now() - Number(lockStats.mtimeMs || 0);
        if (Number.isFinite(ageMs) && ageMs >= ACCOUNT_LOCK_STALE_MS) {
          await rm(lockPath, { recursive: true, force: true });
          logToFile(`[redeemer-lock] Removed stale account lock: path=${lockPath} ageMs=${Math.floor(ageMs)} reason=stale_lock_cleanup`, 'WARN').catch(() => {});
          continue;
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') {
          continue;
        }
      }

      if ((Date.now() - startedAt) >= ACCOUNT_LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for redeemer account lock: ${lockPath}`);
      }

      await sleep(ACCOUNT_LOCK_RETRY_MS);
    }
  }
}

async function releaseAccountsLock() {
  await rm(getAccountsLockPath(), { recursive: true, force: true }).catch(() => {});
}

function toTimeMs(value) {
  const parsed = Date.parse(normalizeTimestampValue(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickLatestTimeValue(currentValue, incomingValue) {
  const normalizedCurrentValue = normalizeTimestampValue(currentValue);
  const normalizedIncomingValue = normalizeTimestampValue(incomingValue);
  if (!normalizedIncomingValue) {
    return normalizedCurrentValue || '';
  }

  if (!normalizedCurrentValue) {
    return normalizedIncomingValue || '';
  }

  const currentMs = toTimeMs(normalizedCurrentValue);
  const incomingMs = toTimeMs(normalizedIncomingValue);
  if (currentMs === 0 && incomingMs === 0) {
    return normalizedCurrentValue;
  }

  return incomingMs >= currentMs
    ? normalizedIncomingValue
    : normalizedCurrentValue;
}

function mergeAccountRecord(current, updates) {
  return {
    ...current,
    ...updates,
    connectedAt: pickLatestTimeValue(current?.connectedAt || current?.createdAt || '', updates?.connectedAt || ''),
    lastSessionSaveAt: pickLatestTimeValue(current?.lastSessionSaveAt || current?.lastLoginAt || current?.updatedAt || '', updates?.lastSessionSaveAt || ''),
    lastRedeemAttemptAt: pickLatestTimeValue(current?.lastRedeemAttemptAt || '', updates?.lastRedeemAttemptAt || ''),
    lastSessionCheckAt: pickLatestTimeValue(current?.lastSessionCheckAt || '', updates?.lastSessionCheckAt || ''),
    statusUpdatedAt: pickLatestTimeValue(current?.statusUpdatedAt || '', updates?.statusUpdatedAt || ''),
    updatedAt: pickLatestTimeValue(current?.updatedAt || '', updates?.updatedAt || nowIso()),
    createdAt: current?.createdAt || updates?.createdAt || '',
    accountStatus: Object.prototype.hasOwnProperty.call(updates || {}, 'accountStatus')
      ? normalizeAccountStatus(updates.accountStatus, current?.accountStatus || '')
      : normalizeAccountStatus(current?.accountStatus || '', ''),
    accountStatusDetails: Object.prototype.hasOwnProperty.call(updates || {}, 'accountStatusDetails')
      ? normalizeAccountStatusDetailsValue(updates.accountStatusDetails)
      : normalizeAccountStatusDetails(current?.accountStatusDetails || '', ''),
  };
}

async function runRedeemerMutation(task) {
  redeemerMutationQueue = redeemerMutationQueue.then(async () => {
    await acquireAccountsLock();
    try {
      return await task();
    } finally {
      await releaseAccountsLock();
    }
  }, async () => {
    await acquireAccountsLock();
    try {
      return await task();
    } finally {
      await releaseAccountsLock();
    }
  });
  return redeemerMutationQueue;
}

async function persistAccountsWithBestEffort(data) {
  try {
    await ReplaceRedeemerAccountsSheet(data.accounts);
  } catch (error) {
    logToFile(`[sheet-sync] Failed to sync redeemer_accounts: ${error.message}`, 'ERROR').catch(() => {});
  }
}

async function patchAccountsWithBestEffort(accountPatches) {
  try {
    await PatchRedeemerAccountsSheet(accountPatches);
  } catch (error) {
    logToFile(`[sheet-sync] Failed to patch redeemer_accounts: ${error.message}`, 'ERROR').catch(() => {});
  }
}

function buildRedeemerAccountSheetPatch(updates) {
  const patch = {};
  const allowedKeys = [
    'ownerUserId',
    'ownerUserTag',
    'games',
    'server',
    'sessionStateEnc',
    'connectedAt',
    'lastSessionSaveAt',
    'lastRedeemAttemptAt',
    'lastSessionCheckAt',
    'statusUpdatedAt',
    'accountStatus',
    'accountStatusDetails',
  ];

  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(updates || {}, key)) {
      patch[key] = updates[key];
    }
  }

  return patch;
}

export function buildSessionFilePath(accountId) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    throw new Error('Account ID is required.');
  }

  return path.join(files.redeemerSessionsDir, `${normalizedAccountId}.json`);
}

function mapSheetAccount(row) {
  return {
    id: sanitizeAccountId(row.id),
    ownerUserId: row.ownerUserId || '',
    ownerUserTag: row.ownerUserTag || '',
    label: row.label || row.id,
    games: Array.isArray(row.games) ? row.games : [],
    server: row.server || '',
    connectedAt: normalizeTimestampValue(row.connectedAt || row.createdAt || ''),
    lastSessionSaveAt: normalizeTimestampValue(row.lastSessionSaveAt || row.lastLoginAt || row.updatedAt || ''),
    lastRedeemAttemptAt: normalizeTimestampValue(row.lastRedeemAttemptAt || ''),
    lastSessionCheckAt: normalizeTimestampValue(row.lastSessionCheckAt || ''),
    statusUpdatedAt: normalizeTimestampValue(row.statusUpdatedAt || ''),
    accountStatus: normalizeAccountStatus(row.accountStatus, ''),
    accountStatusDetails: normalizeAccountStatusDetails(row.accountStatusDetails, ''),
    createdAt: normalizeTimestampValue(row.createdAt || ''),
    updatedAt: normalizeTimestampValue(row.updatedAt || ''),
    lastLoginAt: normalizeTimestampValue(row.lastLoginAt || ''),
    sessionStateEnc: row.sessionStateEnc || '',
    hoyoverseAccountName: row.hoyoverseAccountName || '',
    hoyoverseAccountId: row.hoyoverseAccountId || '',
  };
}

function normalizeGames(games) {
  return [...new Set(
    (Array.isArray(games) ? games : [])
      .map((game) => String(game || '').trim().toLowerCase())
      .filter((game) => REDEEM_GAME_KEYS.includes(game)),
  )];
}

function haveSameGames(left, right) {
  const leftGames = normalizeGames(left);
  const rightGames = normalizeGames(right);
  return leftGames.length === rightGames.length
    && leftGames.every((game, index) => game === rightGames[index]);
}

function mergeGames(left, right) {
  return normalizeGames([
    ...(Array.isArray(left) ? left : []),
    ...(Array.isArray(right) ? right : []),
  ]);
}

function hasLinkedOwner(account) {
  return String(account?.ownerUserId || '').trim().length > 0;
}

function isSamePhysicalAccount(left, right) {
  const leftProfileId = String(left?.hoyoverseAccountId || '').trim();
  const rightProfileId = String(right?.hoyoverseAccountId || '').trim();
  if (leftProfileId && rightProfileId) {
    return leftProfileId === rightProfileId;
  }

  const leftName = String(left?.hoyoverseAccountName || '').trim().toLowerCase();
  const rightName = String(right?.hoyoverseAccountName || '').trim().toLowerCase();
  if (leftName && rightName) {
    return leftName === rightName;
  }

  return false;
}

function isSameLogicalAccount(left, right) {
  const sameOwner = String(left?.ownerUserId || '').trim() === String(right?.ownerUserId || '').trim();
  if (!sameOwner) {
    return false;
  }

  const sameServer = String(left?.server || '').trim().toLowerCase() === String(right?.server || '').trim().toLowerCase();
  if (!sameServer) {
    return false;
  }

  if (!haveSameGames(left?.games, right?.games)) {
    return false;
  }

  if (isSamePhysicalAccount(left, right)) {
    return true;
  }

  const leftProfileId = String(left?.hoyoverseAccountId || '').trim();
  const rightProfileId = String(right?.hoyoverseAccountId || '').trim();
  const leftName = String(left?.hoyoverseAccountName || '').trim().toLowerCase();
  const rightName = String(right?.hoyoverseAccountName || '').trim().toLowerCase();
  return !leftProfileId && !rightProfileId && !leftName && !rightName;
}

function findReplacementTarget(accounts, {
  accountId,
  ownerUserId,
  server,
  games,
  hoyoverseAccountName,
  hoyoverseAccountId,
}) {
  if (!String(ownerUserId || '').trim()) {
    return null;
  }

  return accounts.find((account) => {
    if (account.id === accountId) {
      return false;
    }

    const sameOwner = String(account?.ownerUserId || '').trim() === String(ownerUserId || '').trim();
    if (!sameOwner) {
      return false;
    }

    const sameServer = String(account?.server || '').trim().toLowerCase() === String(server || '').trim().toLowerCase();
    if (!sameServer) {
      return false;
    }

    return isSamePhysicalAccount(account, {
      ownerUserId,
      server,
      games,
      hoyoverseAccountName,
      hoyoverseAccountId,
    });
  }) || null;
}

export async function listRedeemerAccounts() {
  const fallbackData = await readFallbackAccountsFile();
  const hydratedData = await hydrateAccountsFromSheetIfNeeded(fallbackData);
  const data = await migrateMissingSessionsFromLegacySheet(hydratedData);
  return data.accounts.map(mapSheetAccount);
}

export async function upsertRedeemerAccount({
  accountId,
  ownerUserId,
  ownerUserTag,
  label,
  games,
  server,
  storageState,
  accountStatus,
}) {
  const mutation = await runRedeemerMutation(async () => {
    const normalizedAccountId = sanitizeAccountId(accountId);
    if (!normalizedAccountId) {
      throw new Error('Account ID is required.');
    }

    const fallback = await hydrateAccountsFromSheetIfNeeded(await readFallbackAccountsFile());
    const existing = fallback.accounts.find((account) => account.id === normalizedAccountId);
    const timestamp = nowIso();
    const encryptedState = storageState ? encryptSessionState(storageState) : (existing?.sessionStateEnc || '');
    let hoyoverseAccountName = existing?.hoyoverseAccountName || '';
    let hoyoverseAccountId = existing?.hoyoverseAccountId || '';

    if (storageState) {
      try {
        const profile = await resolveHoYoverseAccountProfile(storageState);
        hoyoverseAccountName = profile.accountName || hoyoverseAccountName;
        hoyoverseAccountId = profile.accountId || hoyoverseAccountId;
      } catch {
        // keep existing account name if profile resolution fails
      }
    }

    const incomingLabel = String(label || '').trim();
    const existingLabel = String(existing?.label || '').trim();
    const resolvedLabel = existingLabel || incomingLabel || normalizedAccountId;

    const baseEntry = {
      id: normalizedAccountId,
      ownerUserId: ownerUserId || existing?.ownerUserId || '',
      ownerUserTag: ownerUserTag || existing?.ownerUserTag || '',
      label: resolvedLabel,
      games: Array.isArray(games) && games.length > 0 ? mergeGames(existing?.games, games) : (existing?.games || []),
      server: server || existing?.server || '',
      hoyoverseAccountName,
      hoyoverseAccountId,
      sessionStateEnc: encryptedState,
      connectedAt: storageState ? timestamp : (existing?.connectedAt || existing?.createdAt || ''),
      lastSessionSaveAt: storageState ? timestamp : (existing?.lastSessionSaveAt || existing?.lastLoginAt || existing?.updatedAt || ''),
      lastRedeemAttemptAt: existing?.lastRedeemAttemptAt || '',
      lastSessionCheckAt: existing?.lastSessionCheckAt || '',
      statusUpdatedAt: timestamp,
      accountStatus: normalizeAccountStatus(accountStatus, storageState ? 'working' : (existing?.accountStatus || '')),
      accountStatusDetails: storageState
        ? ''
        : normalizeAccountStatusDetails(existing?.accountStatusDetails || '', ''),
      createdAt: storageState ? (existing?.createdAt || timestamp) : (existing?.createdAt || timestamp),
      updatedAt: timestamp,
      lastLoginAt: storageState ? timestamp : (existing?.lastLoginAt || existing?.updatedAt || ''),
    };

    const replacementTarget = findReplacementTarget(fallback.accounts, {
      accountId: normalizedAccountId,
      ownerUserId: baseEntry.ownerUserId,
      server: baseEntry.server,
      games: baseEntry.games,
      hoyoverseAccountName: baseEntry.hoyoverseAccountName,
      hoyoverseAccountId: baseEntry.hoyoverseAccountId,
    });
    const effectiveAccountId = replacementTarget?.id || normalizedAccountId;
    const fallbackExisting = fallback.accounts.find((account) => account.id === effectiveAccountId);
    const currentAccount = fallbackExisting || replacementTarget || existing || null;
    const mergedEntry = mergeAccountRecord(currentAccount || {}, {
      ...baseEntry,
      id: effectiveAccountId,
      games: replacementTarget ? mergeGames(replacementTarget.games, baseEntry.games) : baseEntry.games,
    });

    if (fallbackExisting) {
      Object.assign(fallbackExisting, mergedEntry);
    } else {
      fallback.accounts.push(mergedEntry);
    }

    fallback.accounts = fallback.accounts.filter((account, index, items) => {
      if (account.id === effectiveAccountId) {
        return items.findIndex((item) => item.id === effectiveAccountId) === index;
      }

      return !(
        hasLinkedOwner(account)
        && hasLinkedOwner(mergedEntry)
        && String(account?.ownerUserId || '').trim() === String(mergedEntry.ownerUserId || '').trim()
        && String(account?.server || '').trim().toLowerCase() === String(mergedEntry.server || '').trim().toLowerCase()
        && isSamePhysicalAccount(account, mergedEntry)
      );
    });

    await writeFallbackAccountsFile(fallback);
    return {
      account: mapSheetAccount(mergedEntry),
      syncData: fallback,
    };
  });
  await persistAccountsWithBestEffort(mutation.syncData);
  return mutation.account;
}

export async function removeRedeemerAccountsByPredicate(predicate) {
  const mutation = await runRedeemerMutation(async () => {
    const fallback = await hydrateAccountsFromSheetIfNeeded(await readFallbackAccountsFile());
    const beforeCount = fallback.accounts.length;
    fallback.accounts = fallback.accounts.filter((account) => !predicate(mapSheetAccount(account)));
    const removedCount = beforeCount - fallback.accounts.length;

    if (removedCount > 0) {
      await writeFallbackAccountsFile(fallback);
    }

    return {
      removedCount,
      syncData: removedCount > 0 ? fallback : null,
    };
  });
  if (mutation.syncData) {
    await persistAccountsWithBestEffort(mutation.syncData);
  }
  return mutation.removedCount;
}

export async function updateRedeemerAccountsByPredicate(predicate, updater) {
  const mutation = await runRedeemerMutation(async () => {
    const fallback = await hydrateAccountsFromSheetIfNeeded(await readFallbackAccountsFile());
    let changed = false;
    const accountPatches = [];

    fallback.accounts = fallback.accounts.map((account) => {
      const mappedAccount = mapSheetAccount(account);
      if (!predicate(mappedAccount)) {
        return account;
      }

      const updates = updater(mappedAccount);
      if (!updates || typeof updates !== 'object') {
        return account;
      }

      changed = true;
      const mergedAccount = mergeAccountRecord(account, updates);
      const patch = buildRedeemerAccountSheetPatch(updates);
      if (Object.keys(patch).length > 0) {
        accountPatches.push({
          accountId: mergedAccount.id,
          patch,
        });
      }
      return mergedAccount;
    });

    if (changed) {
      await writeFallbackAccountsFile(fallback);
    }

    return {
      changed,
      syncData: changed ? fallback : null,
      accountPatches,
    };
  });
  if (mutation.accountPatches?.length > 0) {
    await patchAccountsWithBestEffort(mutation.accountPatches);
  }
  return mutation.changed;
}

export async function updateRedeemerAccountStatus(accountId, accountStatus, extraUpdates = {}) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    return false;
  }

  const statusCode = typeof accountStatus === 'object' && accountStatus !== null
    ? normalizeAccountStatus(accountStatus.status, '')
    : normalizeAccountStatus(accountStatus, '');
  const statusDetails = typeof accountStatus === 'object' && accountStatus !== null
    ? normalizeAccountStatusDetailsValue(accountStatus.details)
    : normalizeAccountStatusDetailsValue(extraUpdates.accountStatusDetails);

  return updateRedeemerAccountsByPredicate(
    (account) => account.id === normalizedAccountId,
    (account) => {
      const nextStatus = normalizeAccountStatus(statusCode, account.accountStatus || '');
      const nextDetails = Object.prototype.hasOwnProperty.call(extraUpdates, 'accountStatusDetails')
        || typeof accountStatus === 'object'
        ? statusDetails
        : normalizeAccountStatusDetails(account.accountStatusDetails || '', '');
      const statusChanged = nextStatus !== normalizeAccountStatus(account.accountStatus, '')
        || nextDetails !== normalizeAccountStatusDetails(account.accountStatusDetails || '', '');

      return {
        ...extraUpdates,
        statusUpdatedAt: Object.prototype.hasOwnProperty.call(extraUpdates, 'statusUpdatedAt')
          ? normalizeTimestampValue(extraUpdates.statusUpdatedAt)
          : (statusChanged ? nowIso() : (account.statusUpdatedAt || '')),
        accountStatus: nextStatus,
        accountStatusDetails: nextDetails,
      };
    },
  );
}

export async function markRedeemerAccountLastRedeemAttempt(accountId, attemptedAt = nowIso()) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    return false;
  }

  return updateRedeemerAccountsByPredicate(
    (account) => account.id === normalizedAccountId,
    () => ({
      lastRedeemAttemptAt: normalizeTimestampValue(attemptedAt),
    }),
  );
}

export async function markRedeemerAccountLastSessionCheck(accountId, checkedAt = nowIso()) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    return false;
  }

  return updateRedeemerAccountsByPredicate(
    (account) => account.id === normalizedAccountId,
    () => ({
      lastSessionCheckAt: normalizeTimestampValue(checkedAt),
    }),
  );
}

export async function updateRedeemerAccountLastSessionSave(accountId, savedAt = nowIso()) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    return false;
  }

  return updateRedeemerAccountsByPredicate(
    (account) => account.id === normalizedAccountId,
    () => ({
      lastSessionSaveAt: normalizeTimestampValue(savedAt),
    }),
  );
}

export async function updateRedeemerAccountConnectedAt(accountId, connectedAt = nowIso()) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    return false;
  }

  return updateRedeemerAccountsByPredicate(
    (account) => account.id === normalizedAccountId,
    () => ({
      connectedAt: normalizeTimestampValue(connectedAt),
    }),
  );
}

function isReconnectCleanupStatus(status) {
  const normalized = String(status || '').trim().toLowerCase();
  return normalized === 'reconnect_required'
    || normalized === 'not_authenticated'
    || normalized === 'session_invalid';
}

function isValidationOrSystemAccount(account) {
  return String(account?.id || '').trim().toLowerCase().startsWith('validation-');
}

function buildReconnectCleanupDmText(account) {
  const label = String(account?.label || account?.id || 'account').trim();
  return [
    `Ваш аккаунт ${label} был удалён из автоактивации промокодов, потому что он 3 дня находился в статусе reconnect_required и не был переподключён.`,
    '',
    'Если хотите снова использовать автоактивацию, подключите аккаунт заново через /redeem-connect.',
  ].join('\n');
}

export async function cleanupExpiredReconnectRequiredAccounts({
  maxAgeMs = 3 * 24 * 60 * 60 * 1000,
  logToFile: cleanupLogToFile = logToFile,
} = {}) {
  const mutation = await runRedeemerMutation(async () => {
    const fallback = await hydrateAccountsFromSheetIfNeeded(await readFallbackAccountsFile());
    const nowMs = Date.now();
    const removableAccounts = [];
    const skippedAccounts = [];

    for (const account of fallback.accounts) {
      const mapped = mapSheetAccount(account);
      if (!isReconnectCleanupStatus(mapped.accountStatus)) {
        continue;
      }

      if (isValidationOrSystemAccount(mapped)) {
        skippedAccounts.push({ account: mapped, reason: 'validation_account' });
        continue;
      }

      const ownerUserId = String(mapped.ownerUserId || '').trim();
      if (!ownerUserId) {
        skippedAccounts.push({ account: mapped, reason: 'missing_owner_user_id' });
        continue;
      }

      const statusUpdatedAtMs = Date.parse(String(mapped.statusUpdatedAt || '').trim());
      if (!Number.isFinite(statusUpdatedAtMs)) {
        skippedAccounts.push({ account: mapped, reason: 'missing_status_updated_at' });
        continue;
      }

      if ((nowMs - statusUpdatedAtMs) < maxAgeMs) {
        continue;
      }

      removableAccounts.push(mapped);
    }

    if (removableAccounts.length === 0) {
      return {
        removedAccounts: [],
        skippedAccounts,
        syncData: null,
      };
    }

    const removableIds = new Set(removableAccounts.map((account) => account.id));
    fallback.accounts = fallback.accounts.filter((account) => !removableIds.has(account.id));
    await writeFallbackAccountsFile(fallback);

    return {
      removedAccounts: removableAccounts,
      skippedAccounts,
      syncData: fallback,
    };
  });

  for (const skipped of mutation.skippedAccounts || []) {
    if (skipped.reason === 'missing_owner_user_id') {
      cleanupLogToFile(
        `Reconnect cleanup skipped for account ${skipped.account.id}: owner Discord id is missing, account will not be auto-deleted.`,
        'WARN',
      );
      continue;
    }

    if (skipped.reason === 'missing_status_updated_at') {
      cleanupLogToFile(
        `Reconnect cleanup skipped for account ${skipped.account.id}: statusUpdatedAt is missing or invalid, account will not be auto-deleted.`,
        'WARN',
      );
    }
  }

  if (mutation.syncData) {
    await persistAccountsWithBestEffort(mutation.syncData);
  }

  for (const account of mutation.removedAccounts || []) {
    const ownerUserId = String(account.ownerUserId || '').trim();
    if (!ownerUserId) {
      continue;
    }

    sendDirectMessage(ownerUserId, buildReconnectCleanupDmText(account)).catch((error) => {
      cleanupLogToFile(`Failed to send reconnect cleanup DM to ${ownerUserId} for account ${account.id}: ${error.message}`, 'ERROR');
    });
  }

  return {
    removedCount: mutation.removedAccounts?.length || 0,
    removedAccountIds: (mutation.removedAccounts || []).map((account) => account.id),
    skippedCount: mutation.skippedAccounts?.length || 0,
  };
}

export async function loadRedeemerAccount(accountId) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  const accounts = await listRedeemerAccounts();
  const account = accounts.find((item) => item.id === normalizedAccountId) || null;

  if (!account) {
    return null;
  }

  return {
    ...account,
    storageState: account.sessionStateEnc ? decryptSessionState(account.sessionStateEnc) : null,
  };
}
