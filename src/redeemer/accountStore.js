import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files } from '../config.js';
import { ListRedeemerAccounts, UpsertRedeemerAccount } from '../database.js';
import { decryptSessionState, encryptSessionState } from './encryption.js';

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
    id: row.accountId,
    ownerUserId: row.ownerUserId || '',
    ownerUserTag: row.ownerUserTag || '',
    label: row.label || row.accountId,
    games: Array.isArray(row.games) ? row.games : [],
    createdAt: row.createdAt || '',
    updatedAt: row.updatedAt || '',
    lastLoginAt: row.lastLoginAt || '',
    sessionStateEnc: row.sessionStateEnc || '',
  };
}

export async function listRedeemerAccounts() {
  try {
    const rows = await ListRedeemerAccounts();
    return rows.map(mapSheetAccount);
  } catch {
    const data = await readFallbackAccountsFile();
    return data.accounts;
  }
}

export async function upsertRedeemerAccount({
  accountId,
  ownerUserId,
  ownerUserTag,
  label,
  games,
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

  const accountEntry = {
    accountId: normalizedAccountId,
    ownerUserId: ownerUserId || existing?.ownerUserId || '',
    ownerUserTag: ownerUserTag || existing?.ownerUserTag || '',
    label: label || existing?.label || normalizedAccountId,
    games: Array.isArray(games) && games.length > 0 ? [...new Set(games)] : (existing?.games || []),
    sessionStateEnc: encryptedState,
    createdAt: existing?.createdAt || timestamp,
    updatedAt: timestamp,
    lastLoginAt: timestamp,
  };

  const stored = await UpsertRedeemerAccount(accountEntry);

  try {
    const fallback = await readFallbackAccountsFile();
    const fallbackExisting = fallback.accounts.find((account) => account.id === normalizedAccountId);
    const compactAccount = {
      id: normalizedAccountId,
      ownerUserId: accountEntry.ownerUserId,
      ownerUserTag: accountEntry.ownerUserTag,
      label: accountEntry.label,
      games: accountEntry.games,
      createdAt: accountEntry.createdAt,
      updatedAt: accountEntry.updatedAt,
      lastLoginAt: accountEntry.lastLoginAt,
    };

    if (fallbackExisting) {
      Object.assign(fallbackExisting, compactAccount);
    } else {
      fallback.accounts.push(compactAccount);
    }

    await writeFallbackAccountsFile(fallback);
  } catch {
    // fallback cache failures should not break the main flow
  }

  return stored ? mapSheetAccount(stored) : {
    id: normalizedAccountId,
    label: accountEntry.label,
    games: accountEntry.games,
    createdAt: accountEntry.createdAt,
    updatedAt: accountEntry.updatedAt,
    lastLoginAt: accountEntry.lastLoginAt,
    sessionStateEnc: encryptedState,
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
