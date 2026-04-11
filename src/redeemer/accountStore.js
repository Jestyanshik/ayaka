import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files } from '../config.js';
import { ReadLegacyRedeemerAccountSessions, ReplaceRedeemerAccountsSheet } from '../database.js';
import { decryptSessionState, encryptSessionState } from './encryption.js';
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
  };
}

export async function listRedeemerAccounts() {
  const data = await migrateMissingSessionsFromLegacySheet(await readFallbackAccountsFile());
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

  if (storageState) {
    try {
      const profile = await resolveHoYoverseAccountProfile(storageState);
      hoyoverseAccountName = profile.accountName || hoyoverseAccountName;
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
    games: Array.isArray(games) && games.length > 0 ? [...new Set(games)] : (existing?.games || []),
    server: server || existing?.server || '',
    hoyoverseAccountName,
    sessionStateEnc: encryptedState,
    createdAt: existing?.createdAt || timestamp,
    updatedAt: timestamp,
    lastLoginAt: timestamp,
  };

  try {
    const fallback = await readFallbackAccountsFile();
    const fallbackExisting = fallback.accounts.find((account) => account.id === normalizedAccountId);

    if (fallbackExisting) {
      Object.assign(fallbackExisting, accountEntry);
    } else {
      fallback.accounts.push(accountEntry);
    }

    await writeFallbackAccountsFile(fallback);
    await ReplaceRedeemerAccountsSheet(fallback.accounts);
  } catch {
    // fallback cache failures should not break the main flow
  }

  return mapSheetAccount(accountEntry);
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
