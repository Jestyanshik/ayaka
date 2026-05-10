import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files } from '../config.js';
import {
  ListRedeemerAccounts,
  ReadLegacyRedeemerAccountSessions,
  ReplaceRedeemerAccountsSheet,
} from '../database.js';
import { decryptSessionState, encryptSessionState } from './encryption.js';
import { getRedeemGame, REDEEM_GAME_KEYS } from './constants.js';
import { resolveHoYoverseAccountProfile } from './sessionProfile.js';

function nowIso() {
  return new Date().toISOString();
}

function sanitizeAccountId(accountId) {
  return String(accountId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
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
    id: row.accountId || '',
    ownerUserId: row.discordId || '',
    ownerUserTag: row.discordUsername || '',
    label: row.accountId || '',
    games: parseGamesFromSheetValue(row.games),
    server: row.server || '',
    hoyoverseAccountName: row.hoyoverseAccountName || '',
    hoyoverseAccountId: '',
    sessionStateEnc: row.sessionStateEnc || '',
    createdAt: row.addedAt || '',
    updatedAt: row.updatedAt || '',
    lastLoginAt: row.lastLoginAt || '',
  };
}

function mergeAccountFromSheet(sheetAccount, fallbackAccount) {
  const sheetGames = normalizeGames(sheetAccount.games);
  const fallbackGames = normalizeGames(fallbackAccount?.games);

  return {
    id: sheetAccount.id,
    ownerUserId: sheetAccount.ownerUserId || fallbackAccount?.ownerUserId || '',
    ownerUserTag: sheetAccount.ownerUserTag || fallbackAccount?.ownerUserTag || '',
    label: fallbackAccount?.label || sheetAccount.label || sheetAccount.id,
    games: sheetGames.length > 0 ? sheetGames : fallbackGames,
    server: sheetAccount.server || fallbackAccount?.server || '',
    hoyoverseAccountName: fallbackAccount?.hoyoverseAccountName || sheetAccount.hoyoverseAccountName || '',
    hoyoverseAccountId: fallbackAccount?.hoyoverseAccountId || '',
    sessionStateEnc: fallbackAccount?.sessionStateEnc || sheetAccount.sessionStateEnc || '',
    createdAt: sheetAccount.createdAt || fallbackAccount?.createdAt || '',
    updatedAt: sheetAccount.updatedAt || fallbackAccount?.updatedAt || sheetAccount.lastLoginAt || fallbackAccount?.lastLoginAt || '',
    lastLoginAt: sheetAccount.lastLoginAt || fallbackAccount?.lastLoginAt || fallbackAccount?.updatedAt || '',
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

export function buildSessionFilePath(accountId) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    throw new Error('Account ID is required.');
  }

  return path.join(files.redeemerSessionsDir, `${normalizedAccountId}.json`);
}

function mapSheetAccount(row) {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId || '',
    ownerUserTag: row.ownerUserTag || '',
    label: row.label || row.id,
    games: Array.isArray(row.games) ? row.games : [],
    server: row.server || '',
    createdAt: row.createdAt || '',
    updatedAt: row.updatedAt || '',
    lastLoginAt: row.lastLoginAt || '',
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
}) {
  const normalizedAccountId = sanitizeAccountId(accountId);
  if (!normalizedAccountId) {
    throw new Error('Account ID is required.');
  }

  const existingAccounts = await listRedeemerAccounts();
  const existing = existingAccounts.find((account) => account.id === normalizedAccountId);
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

  const accountEntry = {
    id: normalizedAccountId,
    ownerUserId: ownerUserId || existing?.ownerUserId || '',
    ownerUserTag: ownerUserTag || existing?.ownerUserTag || '',
    label: resolvedLabel,
    games: Array.isArray(games) && games.length > 0 ? mergeGames(existing?.games, games) : (existing?.games || []),
    server: server || existing?.server || '',
    hoyoverseAccountName,
    hoyoverseAccountId,
    sessionStateEnc: encryptedState,
    createdAt: existing?.createdAt || timestamp,
    updatedAt: timestamp,
    lastLoginAt: timestamp,
  };

  try {
    const fallback = await hydrateAccountsFromSheetIfNeeded(await readFallbackAccountsFile());
    const replacementTarget = findReplacementTarget(fallback.accounts, {
      accountId: normalizedAccountId,
      ownerUserId: accountEntry.ownerUserId,
      server: accountEntry.server,
      games: accountEntry.games,
      hoyoverseAccountName: accountEntry.hoyoverseAccountName,
      hoyoverseAccountId: accountEntry.hoyoverseAccountId,
    });
    const effectiveAccountId = replacementTarget?.id || normalizedAccountId;
    accountEntry.id = effectiveAccountId;
    const fallbackExisting = fallback.accounts.find((account) => account.id === effectiveAccountId);

    if (replacementTarget) {
      accountEntry.games = mergeGames(replacementTarget.games, accountEntry.games);
    }

    if (fallbackExisting) {
      Object.assign(fallbackExisting, {
        ...accountEntry,
        games: mergeGames(fallbackExisting.games, accountEntry.games),
      });
    } else {
      fallback.accounts.push(accountEntry);
    }

    fallback.accounts = fallback.accounts.filter((account, index, items) => {
      if (account.id === effectiveAccountId) {
        return items.findIndex((item) => item.id === effectiveAccountId) === index;
      }

      return !(
        hasLinkedOwner(account)
        && hasLinkedOwner(accountEntry)
        && String(account?.ownerUserId || '').trim() === String(accountEntry.ownerUserId || '').trim()
        && String(account?.server || '').trim().toLowerCase() === String(accountEntry.server || '').trim().toLowerCase()
        && isSamePhysicalAccount(account, accountEntry)
      );
    });

    await writeFallbackAccountsFile(fallback);
    await ReplaceRedeemerAccountsSheet(fallback.accounts);
  } catch {
    // fallback cache failures should not break the main flow
  }

  return mapSheetAccount(accountEntry);
}

export async function removeRedeemerAccountsByPredicate(predicate) {
  const fallback = await hydrateAccountsFromSheetIfNeeded(await readFallbackAccountsFile());
  const beforeCount = fallback.accounts.length;
  fallback.accounts = fallback.accounts.filter((account) => !predicate(mapSheetAccount(account)));
  const removedCount = beforeCount - fallback.accounts.length;

  if (removedCount > 0) {
    await writeFallbackAccountsFile(fallback);
    await ReplaceRedeemerAccountsSheet(fallback.accounts);
  }

  return removedCount;
}

export async function updateRedeemerAccountsByPredicate(predicate, updater) {
  const fallback = await hydrateAccountsFromSheetIfNeeded(await readFallbackAccountsFile());
  let changed = false;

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
    const nextUpdatedAt = Object.prototype.hasOwnProperty.call(updates, 'updatedAt')
      ? updates.updatedAt
      : nowIso();
    return {
      ...account,
      ...updates,
      updatedAt: nextUpdatedAt,
    };
  });

  if (changed) {
    await writeFallbackAccountsFile(fallback);
    await ReplaceRedeemerAccountsSheet(fallback.accounts);
  }

  return changed;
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
