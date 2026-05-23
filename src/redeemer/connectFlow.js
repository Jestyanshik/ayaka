import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as CONSTS from '../consts.js';
import { files, webConfig } from '../config.js';
import { logToFile } from '../logger.js';
import { listSubscriberRows, upsertSubscriberPreferences } from '../subscribers.js';
import { listRedeemerAccounts, upsertRedeemerAccount } from './accountStore.js';
import { redeemCurrentActiveCodesForSubscriber } from './autoRedeem.js';
import { runAutoCheckInForUser } from './autoCheckIn.js';
import { getRedeemGame } from './constants.js';
import { probeStorageStateForGame } from './directRedeem.js';
import { loadPlaywright } from './playwrightLoader.js';
import { resolveHoYoverseAccountProfile } from './sessionProfile.js';
import { hasHoYoLabCookies, HOYOLAB_ROOT_URL, hydrateAccountSession } from './sessionHydration.js';

const pendingConnectRequests = new Map();
const remoteBrowserSessions = new Map();
const finalizeProgressByToken = new Map();
let connectRequestsLoaded = false;
let connectRequestsWriteQueue = Promise.resolve();
const MAX_ACTIVE_REDEEM_CONNECT_REQUESTS = 1;
const BLANK_POPUP_CLOSE_DELAY_MS = 1500;
const REMOTE_BROWSER_IDLE_TTL_MS = 10 * 60 * 1000;
const REMOTE_DRAG_THRESHOLD_PX = 24;

function nowMs() {
  return Date.now();
}

function setFinalizeProgress(token, {
  percent = 0,
  message = '',
  detail = '',
  done = false,
  ok = false,
} = {}) {
  finalizeProgressByToken.set(token, {
    percent: Math.max(0, Math.min(100, Number(percent) || 0)),
    message: String(message || ''),
    detail: String(detail || ''),
    done: Boolean(done),
    ok: Boolean(ok),
    updatedAt: nowMs(),
  });
}

function clearFinalizeProgress(token) {
  finalizeProgressByToken.delete(token);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function buildOwnedAccountId(userId, accountAlias) {
  const normalizedAlias = String(accountAlias || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');

  if (!normalizedAlias) {
    throw new Error('Account alias is required.');
  }

  return `${userId}-${normalizedAlias}`;
}

function mapRedeemGameKeyToConst(gameKey) {
  switch (String(gameKey || '').trim().toLowerCase()) {
    case 'genshin':
      return CONSTS.Games.Genshin_Impact;
    case 'hsr':
      return CONSTS.Games.HSR;
    case 'zzz':
      return CONSTS.Games.ZZZ;
    default:
      return null;
  }
}

function getGameTypesForAccounts(accounts) {
  return [...new Set(
    (Array.isArray(accounts) ? accounts : [])
      .flatMap((account) => (Array.isArray(account.games) ? account.games : []))
      .map((gameKey) => mapRedeemGameKeyToConst(gameKey))
      .filter(Boolean),
  )];
}

function buildValidationAccountId(accountAlias) {
  const normalizedAlias = String(accountAlias || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');

  if (!normalizedAlias) {
    throw new Error('Account alias is required.');
  }

  return `validation-${normalizedAlias}`;
}

function sanitizeAliasSegment(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '')
    .replace(/^_+|_+$/gu, '');

  return normalized;
}

function sanitizeServerSegment(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');

  return normalized || 'unknown';
}

function normalizeGames(games) {
  return [...new Set(
    (Array.isArray(games) ? games : [])
      .map((game) => String(game || '').trim().toLowerCase())
      .filter(Boolean),
  )].sort();
}

function findExistingOwnedAccount({ userId, games, server, existingAccounts }) {
  const normalizedGames = normalizeGames(games);
  const normalizedServer = String(server || '').trim().toLowerCase();

  return (Array.isArray(existingAccounts) ? existingAccounts : []).find((account) => {
    if (String(account.ownerUserId || '') !== String(userId || '')) {
      return false;
    }

    const accountGames = normalizeGames(account.games);
    const accountServer = String(account.server || '').trim().toLowerCase();
    return accountServer === normalizedServer
      && accountGames.length === normalizedGames.length
      && accountGames.every((game, index) => game === normalizedGames[index]);
  }) || null;
}

function buildGeneratedAccountAlias({ userId, userTag, games, server, existingAccounts }) {
  const normalizedGames = Array.isArray(games) && games.length > 0
    ? [...new Set(games.map((game) => String(game || '').trim().toLowerCase()).filter(Boolean))]
    : ['genshin'];
  const gameSegment = normalizedGames.join('-');
  const serverSegment = sanitizeServerSegment(server);
  const baseLabel = sanitizeAliasSegment(userTag) || `user${sanitizeAliasSegment(userId) || '0'}`;
  const ownerAccounts = Array.isArray(existingAccounts)
    ? existingAccounts.filter((account) => String(account.ownerUserId || '') === String(userId || ''))
    : [];
  const prefixPattern = new RegExp(`^${baseLabel}(\\d+)-`, 'u');
  const nextIndex = ownerAccounts.reduce((maxIndex, account) => {
    const label = String(account.label || '');
    const match = label.match(prefixPattern);
    if (!match) {
      return maxIndex;
    }

    const parsedIndex = Number.parseInt(match[1], 10);
    return Number.isFinite(parsedIndex) ? Math.max(maxIndex, parsedIndex) : maxIndex;
  }, -1) + 1;

  return `${baseLabel}${nextIndex}-${gameSegment}-${serverSegment}`;
}

function cleanupExpiredConnectRequests() {
  const now = nowMs();
  for (const [token, request] of pendingConnectRequests.entries()) {
    if (request.expiresAt <= now) {
      pendingConnectRequests.delete(token);
    }
  }
}

async function ensureConnectRequestsStorage() {
  await fs.mkdir(path.dirname(files.redeemerConnectRequests), { recursive: true });

  try {
    await fs.access(files.redeemerConnectRequests);
  } catch (error) {
    if (error.code === 'ENOENT') {
      await fs.writeFile(files.redeemerConnectRequests, JSON.stringify({ version: 1, requests: [] }, null, 2), 'utf8');
      return;
    }

    throw error;
  }
}

async function loadConnectRequests() {
  if (connectRequestsLoaded) {
    return;
  }

  await ensureConnectRequestsStorage();
  const raw = await fs.readFile(files.redeemerConnectRequests, 'utf8');
  let parsed = { requests: [] };

  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = { requests: [] };
  }

  pendingConnectRequests.clear();
  for (const request of Array.isArray(parsed.requests) ? parsed.requests : []) {
    if (request?.token) {
      pendingConnectRequests.set(request.token, request);
    }
  }

  cleanupExpiredConnectRequests();
  connectRequestsLoaded = true;
  await persistConnectRequests();
}

function persistConnectRequests() {
  connectRequestsWriteQueue = connectRequestsWriteQueue.then(async () => {
    await ensureConnectRequestsStorage();
    cleanupExpiredConnectRequests();
    await fs.writeFile(files.redeemerConnectRequests, JSON.stringify({
      version: 1,
      requests: [...pendingConnectRequests.values()],
    }, null, 2), 'utf8');
  });

  return connectRequestsWriteQueue;
}

function isConnectRequestActive(request) {
  if (!request) {
    return false;
  }

  if (Number(request.expiresAt || 0) <= nowMs()) {
    return false;
  }

  return request.status === 'pending' || request.status === 'processing';
}

function getActiveConnectRequests() {
  return [...pendingConnectRequests.values()].filter(isConnectRequestActive);
}

async function mutateConnectRequest(token, mutate) {
  await loadConnectRequests();
  const request = pendingConnectRequests.get(token);
  if (!request) {
    return null;
  }

  mutate(request);
  pendingConnectRequests.set(token, request);
  await persistConnectRequests();
  return request;
}

async function removeConnectRequest(token, { reason = '' } = {}) {
  await loadConnectRequests();
  const existing = pendingConnectRequests.get(token);
  if (!existing) {
    return false;
  }

  pendingConnectRequests.delete(token);
  clearFinalizeProgress(token);
  await closeRemoteBrowserSession(token).catch(() => {});
  await persistConnectRequests();

  if (reason) {
    logToFile(`Redeem-connect request ${token} removed: ${reason}`).catch(() => {});
  }

  return true;
}

export async function createRedeemConnectRequest({
  userId,
  userTag,
  accountAlias,
  game,
  games,
  server,
  validationAccount = false,
}) {
  await loadConnectRequests();
  cleanupExpiredConnectRequests();
  const normalizedUserId = String(userId || '').trim();
  const activeRequests = getActiveConnectRequests();
  const sameUserActiveRequests = normalizedUserId
    ? activeRequests.filter((request) => String(request.userId || '').trim() === normalizedUserId)
    : [];
  const conflictingActiveRequests = normalizedUserId
    ? activeRequests.filter((request) => String(request.userId || '').trim() !== normalizedUserId)
    : activeRequests;

  if (conflictingActiveRequests.length >= MAX_ACTIVE_REDEEM_CONNECT_REQUESTS) {
    const error = new Error('Bot занят другим пользователем. Попробуй позже, когда текущее подключение завершится.');
    error.code = 'REDEEM_CONNECT_BUSY';
    throw error;
  }

  for (const activeRequest of sameUserActiveRequests) {
    await removeConnectRequest(
      activeRequest.token,
      { reason: `replaced by a newer request for user ${normalizedUserId}` },
    );
  }

  const token = crypto.randomBytes(24).toString('hex');
  const normalizedGames = Array.isArray(games) && games.length > 0 ? [...new Set(games)] : [game];
  const existingAccounts = await listRedeemerAccounts().catch(() => []);
  const existingOwnedAccount = validationAccount
    ? null
    : findExistingOwnedAccount({
      userId,
      games: normalizedGames,
      server,
      existingAccounts,
    });
  const resolvedAccountAlias = String(accountAlias || '').trim()
    || existingOwnedAccount?.label
    || buildGeneratedAccountAlias({
      userId,
      userTag,
      games: normalizedGames,
      server,
      existingAccounts,
    });
  const accountId = existingOwnedAccount?.id || (
    validationAccount
      ? buildValidationAccountId(resolvedAccountAlias)
      : buildOwnedAccountId(userId, resolvedAccountAlias)
  );
  const request = {
    token,
    userId: validationAccount ? '' : userId,
    userTag: validationAccount ? '' : userTag,
    accountAlias: resolvedAccountAlias,
    accountId,
    game,
    games: normalizedGames,
    server,
    validationAccount,
    createdAt: nowMs(),
    expiresAt: nowMs() + webConfig.redeemConnectTtlMs,
    usedAt: 0,
    status: 'pending',
  };

  pendingConnectRequests.set(token, request);
  await persistConnectRequests();
  return request;
}

function getConnectActorLabel(request) {
  return request.validationAccount
    ? `validation account ${request.accountAlias}`
    : request.userTag;
}

async function getConnectRequest(token) {
  await loadConnectRequests();
  cleanupExpiredConnectRequests();
  const request = pendingConnectRequests.get(token);
  if (!request || request.expiresAt <= nowMs()) {
    return null;
  }

  return request;
}

async function ensureDebugDir() {
  const debugDir = path.join(process.cwd(), 'storage', 'redeemer-debug');
  await fs.mkdir(debugDir, { recursive: true });
  return debugDir;
}

function buildDebugStamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-');
}

async function tryClickFirstVisible(page, selectors) {
  const contexts = [page, ...page.frames()];

  for (const context of contexts) {
    for (const selector of selectors) {
      const locator = context.locator(selector).first();
      if (await locator.count() > 0 && await locator.isVisible().catch(() => false)) {
        await locator.click({ timeout: 5_000 }).catch(() => {});
        return {
          clicked: true,
          selector,
          contextUrl: typeof context.url === 'function' ? context.url() : page.url(),
        };
      }
    }
  }

  return {
    clicked: false,
    selector: '',
    contextUrl: page.url(),
  };
}

function getPreferredAuthContexts(page) {
  const allContexts = [page, ...page.frames()];
  const authContexts = allContexts.filter((context) => {
    const url = typeof context.url === 'function' ? context.url() : page.url();
    return /account\.hoyoverse\.com\/login-platform/iu.test(url || '');
  });

  return authContexts.length > 0 ? authContexts : allContexts;
}

async function fillFirstVisible(page, selectors, value) {
  const contexts = getPreferredAuthContexts(page);

  for (const context of contexts) {
    for (const selector of selectors) {
      const locator = context.locator(selector).first();
      const isVisible = await locator.isVisible().catch(() => false);
      const isEnabled = await locator.isEnabled().catch(() => false);
      const isEditable = await locator.isEditable().catch(() => false);

      if (await locator.count() > 0 && isVisible && isEnabled && isEditable) {
        await locator.fill(value, { timeout: 5_000 });
        return true;
      }
    }
  }

  return false;
}

async function waitForLoginForm(page, timeoutMs = 12_000, onStep = () => {}) {
  const deadline = Date.now() + timeoutMs;
  const selectors = [
    'input[name="username"]:not([disabled]):not([readonly])',
    'input[name="password"]:not([disabled]):not([readonly])',
    'input[type="password"]:not([disabled]):not([readonly])',
    'input[autocomplete="current-password"]:not([disabled]):not([readonly])',
    'input[type="email"]:not([disabled]):not([readonly])',
    'input[autocomplete="username"]:not([disabled]):not([readonly])',
  ];

  while (Date.now() < deadline) {
    const contexts = getPreferredAuthContexts(page);

    for (const context of contexts) {
      for (const selector of selectors) {
        const locator = context.locator(selector).first();
        const count = await locator.count().catch(() => 0);
        if (count === 0) {
          continue;
        }

        const visible = await locator.isVisible().catch(() => false);
        const enabled = await locator.isEnabled().catch(() => false);

        if (visible && enabled) {
          return true;
        }
      }
    }

    await page.waitForTimeout(300);
  }

  return false;
}

async function waitForAuthPopup(context, timeoutMs = 8_000) {
  try {
    const popup = await context.waitForEvent('page', { timeout: timeoutMs });
    await popup.waitForLoadState('domcontentloaded', { timeout: 20_000 }).catch(() => {});
    return popup;
  } catch {
    return null;
  }
}

function watchBlankPopups(context, primaryPage, onStep = () => {}) {
  context.on('page', (popup) => {
    if (popup === primaryPage) {
      return;
    }

    setTimeout(async () => {
      try {
        if (popup.isClosed()) {
          return;
        }

        const url = popup.url();
        if (!url || url === 'about:blank') {
          await popup.close().catch(() => {});
          await primaryPage.bringToFront().catch(() => {});
          onStep('Closed a stray about:blank popup and returned focus to the login page.');
        }
      } catch {
        // ignore popup cleanup failures
      }
    }, BLANK_POPUP_CLOSE_DELAY_MS);
  });
}

async function describeLoginSurface(page) {
  const contexts = [page, ...page.frames()];
  const lines = [];

  for (const context of contexts) {
    const url = typeof context.url === 'function' ? context.url() : page.url();
    const frameLabel = context === page ? 'page' : 'frame';
    const frameTitle = await context.title?.().catch(() => '') || '';

    const inputSummary = await context.locator('input').evaluateAll((elements) => (
      elements.slice(0, 10).map((element) => ({
        type: element.getAttribute('type') || '',
        name: element.getAttribute('name') || '',
        id: element.getAttribute('id') || '',
        placeholder: element.getAttribute('placeholder') || '',
        disabled: element.hasAttribute('disabled'),
        readOnly: element.hasAttribute('readonly'),
      }))
    )).catch(() => []);

    const authButtons = await context.locator('button, a').evaluateAll((elements) => (
      elements
        .map((element) => (element.textContent || '').trim())
        .filter(Boolean)
        .filter((text) => /log\s*in|login|sign\s*in|account|hoyoverse/i.test(text))
        .slice(0, 8)
    )).catch(() => []);

    lines.push(`${frameLabel} url=${url || 'unknown'} title=${frameTitle || 'unknown'} inputs=${JSON.stringify(inputSummary)} authButtons=${JSON.stringify(authButtons)}`);
  }

  return lines.join(' || ');
}

async function saveDebugArtifacts(page, prefix, onStep = () => {}) {
  try {
    const debugDir = await ensureDebugDir();
    const stamp = buildDebugStamp();
    const basePath = path.join(debugDir, `${prefix}-${stamp}`);
    const screenshotPath = `${basePath}.png`;
    const htmlPath = `${basePath}.html`;

    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => '');
    if (html) {
      await fs.writeFile(htmlPath, html, 'utf8');
    }

    onStep(`Debug artifacts saved: screenshot=${screenshotPath} html=${htmlPath}`);
  } catch (error) {
    onStep(`Failed to save debug artifacts: ${error.message}`);
  }
}

function getRemoteBrowserPage(session) {
  if (!session) {
    return null;
  }

  if (session.page && !session.page.isClosed()) {
    return session.page;
  }

  const openPages = session.context?.pages?.().filter((page) => !page.isClosed()) || [];
  session.page = openPages[openPages.length - 1] || null;
  return session.page;
}

async function getFocusedFieldMeta(page) {
  try {
    return await page.evaluate(() => {
      const active = document.activeElement;
      if (!active) {
        return { editable: false, type: '' };
      }

      const tagName = String(active.tagName || '').toLowerCase();
      const inputType = String(active.getAttribute?.('type') || active.type || '').toLowerCase();
      const isEditable = tagName === 'textarea'
        || tagName === 'select'
        || tagName === 'input'
        || Boolean(active.isContentEditable);

      return {
        editable: isEditable,
        tagName,
        type: inputType || (active.isContentEditable ? 'text' : ''),
      };
    });
  } catch {
    return { editable: false, type: '' };
  }
}

async function getFieldMetaAtPoint(page, x, y) {
  try {
    return await page.evaluate(({ x: clientX, y: clientY }) => {
      const findEditableTarget = (node) => {
        let current = node;
        while (current) {
          const tagName = String(current.tagName || '').toLowerCase();
          const inputType = String(current.getAttribute?.('type') || current.type || '').toLowerCase();
          const editable = tagName === 'textarea'
            || tagName === 'select'
            || tagName === 'input'
            || Boolean(current.isContentEditable);

          if (editable) {
            return {
              editable: true,
              tagName,
              type: inputType || (current.isContentEditable ? 'text' : ''),
            };
          }

          current = current.parentElement || null;
        }

        return { editable: false, tagName: '', type: '' };
      };

      const hit = document.elementFromPoint(clientX, clientY);
      return findEditableTarget(hit);
    }, { x, y });
  } catch {
    return { editable: false, tagName: '', type: '' };
  }
}

function touchRemoteBrowserSession(session) {
  if (!session) {
    return null;
  }

  session.lastActiveAt = nowMs();
  return session;
}

async function closeRemoteBrowserSession(token) {
  const session = remoteBrowserSessions.get(token);
  if (!session) {
    return;
  }

  remoteBrowserSessions.delete(token);
  try {
    await session.browser?.close();
  } catch {
    // ignore cleanup errors
  }
}

async function cleanupExpiredRemoteBrowserSessions() {
  const now = nowMs();

  for (const [token, session] of remoteBrowserSessions.entries()) {
    const expired = !session || (session.lastActiveAt + REMOTE_BROWSER_IDLE_TTL_MS) <= now;
    const request = await getConnectRequest(token).catch(() => null);
    if (!expired && request) {
      continue;
    }

    await closeRemoteBrowserSession(token);
  }
}

async function createRemoteBrowserSession(request) {
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  const session = {
    token: request.token,
    browser,
    context,
    page,
    createdAt: nowMs(),
    lastActiveAt: nowMs(),
    lastError: '',
  };

  context.on('page', async (popup) => {
    if (popup.isClosed()) {
      return;
    }

    await popup.waitForLoadState('domcontentloaded', { timeout: 20_000 }).catch(() => {});
    session.page = popup;
    touchRemoteBrowserSession(session);
  });

  watchBlankPopups(context, page, (message) => {
    logToFile(`Remote browser popup cleanup for ${getConnectActorLabel(request)}: ${message}`).catch(() => {});
  });

  await page.goto(HOYOLAB_ROOT_URL, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await page.waitForTimeout(1_000).catch(() => {});

  remoteBrowserSessions.set(request.token, session);
  return session;
}

async function getOrCreateRemoteBrowserSession(request) {
  await cleanupExpiredRemoteBrowserSessions();
  const existing = remoteBrowserSessions.get(request.token);
  if (existing) {
    return touchRemoteBrowserSession(existing);
  }

  return createRemoteBrowserSession(request);
}

function renderRemoteConnectPage({ request }) {
  const gameLabels = (request.games || [request.game]).map((gameKey) => {
    try {
      return getRedeemGame(gameKey).label;
    } catch {
      return gameKey;
    }
  });

  const text = {
    title: '\u0423\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0435 \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u0435 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430',
    saveSession: '\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c \u0441\u0435\u0441\u0441\u0438\u044e',
    intro: '\u0412\u043e\u0439\u0434\u0438 \u0432 \u0430\u043a\u043a\u0430\u0443\u043d\u0442 HoYoLab \u0432 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u043c \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0435, \u0447\u0442\u043e\u0431\u044b \u043c\u044b \u0441\u043e\u0445\u0440\u0430\u043d\u0438\u043b\u0438 \u0441\u0435\u0441\u0441\u0438\u044e, \u043d\u0443\u0436\u043d\u0443\u044e \u0434\u043b\u044f \u0430\u0432\u0442\u043e\u043c\u0430\u0442\u0438\u0447\u0435\u0441\u043a\u043e\u0433\u043e \u0432\u0432\u043e\u0434\u0430 \u043a\u043e\u0434\u043e\u0432.',
    user: '\u041f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u0442\u0435\u043b\u044c',
    games: '\u0418\u0433\u0440\u044b',
    server: '\u0421\u0435\u0440\u0432\u0435\u0440',
    serverFallback: '\u041d\u0435 \u0443\u043a\u0430\u0437\u0430\u043d',
    placeholder: '\u041d\u0430\u0436\u043c\u0438 <strong>\u0417\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u044b\u0439 \u0431\u0440\u0430\u0443\u0437\u0435\u0440</strong>, \u0447\u0442\u043e\u0431\u044b \u0443\u0432\u0438\u0434\u0435\u0442\u044c \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0443 \u0432\u0445\u043e\u0434\u0430.',
    viewportAlt: '\u0423\u0434\u0430\u043b\u0435\u043d\u043d\u044b\u0439 \u0431\u0440\u0430\u0443\u0437\u0435\u0440',
    inputTitle: '\u0412\u0432\u043e\u0434 \u0442\u0435\u043a\u0441\u0442\u0430',
    inputHint: '\u0412\u0432\u0435\u0434\u0438 \u0442\u0435\u043a\u0441\u0442 \u0438 \u043e\u0442\u043f\u0440\u0430\u0432\u044c \u0435\u0433\u043e \u0432 \u0430\u043a\u0442\u0438\u0432\u043d\u043e\u0435 \u043f\u043e\u043b\u0435 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430.',
    textMode: '\u0422\u0435\u043a\u0441\u0442',
    cancel: '\u041e\u0442\u043c\u0435\u043d\u0430',
    submit: '\u0412\u0432\u0435\u0441\u0442\u0438',
    actions: '\u0414\u0435\u0439\u0441\u0442\u0432\u0438\u044f',
    start: '\u0417\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u044b\u0439 \u0431\u0440\u0430\u0443\u0437\u0435\u0440',
    refresh: '\u041e\u0431\u043d\u043e\u0432\u0438\u0442\u044c \u043a\u0430\u0434\u0440',
    openInput: '\u041e\u0442\u043a\u0440\u044b\u0442\u044c \u043e\u043a\u043d\u043e \u0432\u0432\u043e\u0434\u0430',
    holdSlider: '\u0412\u0437\u044f\u0442\u044c \u0441\u043b\u0430\u0439\u0434\u0435\u0440',
    back: '\u041d\u0430\u0437\u0430\u0434',
    reload: '\u041f\u0435\u0440\u0435\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044c',
    scrollUp: '\u041f\u0440\u043e\u043a\u0440\u0443\u0442\u0438\u0442\u044c \u0432\u0432\u0435\u0440\u0445',
    scrollDown: '\u041f\u0440\u043e\u043a\u0440\u0443\u0442\u0438\u0442\u044c \u0432\u043d\u0438\u0437',
    order: '\u041f\u043e\u0440\u044f\u0434\u043e\u043a \u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0439',
    hints: '\u041f\u043e\u0434\u0441\u043a\u0430\u0437\u043a\u0438',
    waiting: '\u041e\u0436\u0438\u0434\u0430\u044e \u0437\u0430\u043f\u0443\u0441\u043a\u0430.',
    statusStarted: '\u0437\u0430\u043f\u0443\u0449\u0435\u043d',
    statusWaiting: '\u043e\u0436\u0438\u0434\u0430\u043d\u0438\u0435',
    statusUrl: 'URL',
    statusPage: '\u0421\u0442\u0440\u0430\u043d\u0438\u0446\u0430',
    urlFallback: '\u043d\u0435 \u043e\u0442\u043a\u0440\u044b\u0442',
    pageFallback: '\u043d\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043d\u043e',
    launching: '\u0417\u0430\u043f\u0443\u0441\u043a \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430...',
    enterTextFirst: '\u0412\u0432\u0435\u0434\u0438\u0442\u0435 \u0442\u0435\u043a\u0441\u0442 \u043f\u0435\u0440\u0435\u0434 \u043e\u0442\u043f\u0440\u0430\u0432\u043a\u043e\u0439.',
    saving: '\u0421\u043e\u0445\u0440\u0430\u043d\u044f\u044e \u0441\u0435\u0441\u0441\u0438\u044e...',
    savedFallback: '\u0421\u0435\u0441\u0441\u0438\u044f \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0430.',
  };

  const stepsHtml = [
    `\u041d\u0430\u0436\u043c\u0438 <strong>${text.start}</strong>.`,
    '\u041d\u0430 \u0433\u043b\u0430\u0432\u043d\u043e\u0439 HoYoLab-\u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0435 \u043d\u0430\u0436\u043c\u0438 \u043a\u043d\u043e\u043f\u043a\u0443 <strong>Log in</strong> \u0438\u043b\u0438 \u0438\u043a\u043e\u043d\u043a\u0443 \u0432\u0445\u043e\u0434\u0430.',
    '\u041d\u0430\u0436\u043c\u0438 \u043d\u0430 \u043f\u043e\u043b\u0435 \u043b\u043e\u0433\u0438\u043d\u0430 \u0438\u043b\u0438 \u043f\u0430\u0440\u043e\u043b\u044f, \u0438 \u0437\u0430\u0442\u0435\u043c \u0441\u043f\u0440\u0430\u0432\u0430 \u043e\u0442\u043a\u0440\u043e\u0439 \u043e\u043a\u043d\u043e \u0432\u0432\u043e\u0434\u0430.',
    `\u0415\u0441\u043b\u0438 \u043f\u043e\u044f\u0432\u0438\u043b\u0430\u0441\u044c captcha <strong>Slide to complete the puzzle</strong>, \u043d\u0430\u0436\u043c\u0438 <strong>${text.holdSlider}</strong>, \u043f\u043e\u0442\u043e\u043c \u043d\u0430\u0436\u043c\u0438 \u043d\u0430 \u0441\u0438\u043d\u044e\u044e \u043a\u043d\u043e\u043f\u043a\u0443 \u0441\u043b\u0430\u0439\u0434\u0435\u0440\u0430 \u0438 \u0437\u0430\u0442\u0435\u043c \u043d\u0430 \u043c\u0435\u0441\u0442\u043e, \u043a\u0443\u0434\u0430 \u0435\u0433\u043e \u043d\u0443\u0436\u043d\u043e \u0434\u043e\u0442\u0430\u0449\u0438\u0442\u044c.`,
    '\u041f\u043e\u0434\u043e\u0436\u0434\u0438, \u043f\u043e\u043a\u0430 HoYoLab \u043f\u043e\u043a\u0430\u0436\u0435\u0442, \u0447\u0442\u043e \u0442\u044b \u0432\u043e\u0448\u0451\u043b \u0432 \u0430\u043a\u043a\u0430\u0443\u043d\u0442 \u043d\u0430 \u0433\u043b\u0430\u0432\u043d\u043e\u0439 \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0435.',
    `\u041f\u043e\u0441\u043b\u0435 \u0432\u0445\u043e\u0434\u0430 \u043d\u0430\u0436\u043c\u0438 <strong>${text.saveSession}</strong>.`,
  ].map((step) => `<li>${step}</li>`).join('');

  const hintsHtml = [
    `\u0415\u0441\u043b\u0438 \u043f\u043e\u043b\u0435 \u0443\u0436\u0435 \u0432\u044b\u0434\u0435\u043b\u0435\u043d\u043e \u0438 \u043d\u043e\u0432\u043e\u0435 \u043e\u043a\u043d\u043e \u043d\u0435 \u043e\u0442\u043a\u0440\u044b\u043b\u043e\u0441\u044c, \u043d\u0430\u0436\u043c\u0438 <strong>${text.openInput}</strong>, \u0447\u0442\u043e\u0431\u044b \u043e\u0442\u043a\u0440\u044b\u0442\u044c popup \u0432\u0440\u0443\u0447\u043d\u0443\u044e.`,
    '\u041d\u0435 \u043b\u043e\u0433\u0438\u043d\u044c\u0441\u044f \u0442\u043e\u043b\u044c\u043a\u043e \u0432 \u0438\u0433\u0440\u043e\u0432\u043e\u043c \u0432\u0438\u0434\u0436\u0435\u0442\u0435. \u0412\u0430\u0436\u043d\u043e, \u0447\u0442\u043e\u0431\u044b \u0438\u043c\u0435\u043d\u043d\u043e HoYoLab \u043f\u043e\u043a\u0430\u0437\u044b\u0432\u0430\u043b \u0432\u0445\u043e\u0434 \u043d\u0430 \u0433\u043b\u0430\u0432\u043d\u043e\u0439 \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0435.',
    '\u041a\u043d\u043e\u043f\u043a\u0438 <strong>Tab</strong>, <strong>Enter</strong> \u0438 <strong>Backspace</strong> \u043f\u043e\u043c\u043e\u0433\u0430\u044e\u0442, \u0435\u0441\u043b\u0438 \u043a\u0443\u0440\u0441\u043e\u0440 \u0443\u0436\u0435 \u0441\u0442\u043e\u0438\u0442 \u0432 \u043d\u0443\u0436\u043d\u043e\u043c \u043f\u043e\u043b\u0435.',
    '\u0415\u0441\u043b\u0438 \u043e\u043a\u043d\u043e \u043d\u0435 \u043e\u0431\u043d\u043e\u0432\u0438\u043b\u043e\u0441\u044c, \u043d\u0430\u0436\u043c\u0438 \u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435.',
    '\u041f\u043e\u0441\u043b\u0435 \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0438\u044f \u0431\u043e\u0442 \u0441\u0430\u043c \u043e\u0442\u043a\u0440\u043e\u0435\u0442 \u043d\u0443\u0436\u043d\u044b\u0435 \u0438\u0433\u0440\u043e\u0432\u044b\u0435 \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u044b \u0438 \u0434\u043e\u0433\u0440\u0443\u0437\u0438\u0442 cookies \u0434\u043b\u044f \u0432\u044b\u0431\u0440\u0430\u043d\u043d\u044b\u0445 \u0438\u0433\u0440.',
  ].map((hint) => `<li>${hint}</li>`).join('');

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${text.title}</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0f1720; color: #edf2f7; }
    .wrap { width: min(1400px, calc(100vw - 24px)); margin: 12px auto 24px; display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr) 320px; }
    .panel, .sidebar { background: #17202b; border: 1px solid #273446; border-radius: 18px; box-shadow: 0 12px 40px rgba(0,0,0,.24); }
    .panel { padding: 14px; }
    .sidebar { padding: 16px; }
    h1 { margin: 0 0 8px; font-size: 24px; }
    h2 { margin: 0 0 10px; font-size: 18px; }
    p, li, .meta, .status { color: #b7c1d1; line-height: 1.45; }
    .meta strong { color: #fff; }
    .panel-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
    .panel-header h1 { margin: 0; }
    .save-inline { width: auto; min-width: 200px; }
    .viewport-shell { position: relative; background: #0b1118; border-radius: 14px; overflow: hidden; min-height: 720px; display: grid; place-items: center; }
    .viewport-shell img { width: 100%; height: auto; display: block; cursor: crosshair; user-select: none; touch-action: none; }
    .placeholder { padding: 28px; text-align: center; }
    .grid { display: grid; gap: 10px; }
    button, input { width: 100%; box-sizing: border-box; border-radius: 12px; border: 1px solid #334155; background: #0f1724; color: #edf2f7; padding: 11px 12px; }
    button { background: #374151; cursor: pointer; font-weight: 700; }
    button.primary { background: #4f46e5; border-color: #4f46e5; }
    button.success { background: #166534; border-color: #166534; }
    button:disabled { opacity: .6; cursor: wait; }
    .row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .row3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
    .small { font-size: 13px; }
    .status { min-height: 40px; white-space: pre-wrap; }
    code { color: #dbe7ff; }
    .tips { margin: 0; padding-left: 18px; display: grid; gap: 8px; }
    .tips strong { color: #fff; }
    .input-modal[hidden] { display: none; }
    .input-modal { position: absolute; inset: 0; background: rgba(3, 7, 18, .72); display: grid; place-items: center; padding: 18px; }
    .input-card { width: min(420px, calc(100% - 24px)); background: #111827; border: 1px solid #334155; border-radius: 16px; box-shadow: 0 20px 48px rgba(0,0,0,.35); padding: 16px; display: grid; gap: 12px; }
    .input-card h3 { margin: 0; font-size: 18px; }
    .input-card p { margin: 0; font-size: 14px; }
    .input-mode { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
    .input-mode button.active { background: #4f46e5; border-color: #4f46e5; }
    .input-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .progress-overlay[hidden] { display: none; }
    .progress-overlay { position: absolute; inset: 0; background: rgba(6, 10, 18, .92); display: grid; place-items: center; padding: 18px; z-index: 3; }
    .progress-card { width: min(460px, calc(100% - 24px)); background: #111827; border: 1px solid #334155; border-radius: 18px; box-shadow: 0 20px 48px rgba(0,0,0,.35); padding: 20px; display: grid; gap: 14px; text-align: center; }
    .progress-card h3 { margin: 0; font-size: 22px; color: #fff; }
    .progress-card p { margin: 0; color: #b7c1d1; }
    .progress-track { width: 100%; height: 14px; border-radius: 999px; background: #1f2937; overflow: hidden; border: 1px solid #334155; }
    .progress-fill { width: 0%; height: 100%; background: linear-gradient(90deg, #4f46e5 0%, #22c55e 100%); transition: width .25s ease; }
    .progress-card.error .progress-fill { background: linear-gradient(90deg, #b91c1c 0%, #ef4444 100%); }
    .progress-percent { font-weight: 700; color: #fff; }
    .progress-result { min-height: 24px; white-space: pre-wrap; color: #dbe7ff; }
    .progress-close[hidden] { display: none; }
    @media (max-width: 1080px) {
      .wrap { grid-template-columns: 1fr; }
      .viewport-shell { min-height: 400px; }
      .panel-header { align-items: stretch; flex-direction: column; }
      .save-inline { width: 100%; min-width: 0; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <section class="panel">
      <div class="panel-header">
        <h1>${text.title}</h1>
        <button class="success save-inline" id="save-btn" type="button">${text.saveSession}</button>
      </div>
      <p>${text.intro}</p>
      <div class="meta">
        <div><strong>${text.user}:</strong> ${escapeHtml(request.userTag)}</div>
        <div><strong>${text.games}:</strong> ${escapeHtml(gameLabels.join(', '))}</div>
        <div><strong>${text.server}:</strong> ${escapeHtml(request.server || text.serverFallback)}</div>
      </div>
      <div class="viewport-shell" id="viewport-shell">
        <div class="placeholder" id="placeholder">${text.placeholder}</div>
        <img id="viewport" alt="${text.viewportAlt}" hidden />
        <div class="input-modal" id="input-modal" hidden>
          <div class="input-card">
            <div>
              <h3 id="input-modal-title">${text.inputTitle}</h3>
              <p id="input-modal-hint">${text.inputHint}</p>
            </div>
            <div class="input-mode">
              <button class="active" id="modal-text-btn" type="button">${text.textMode}</button>
            </div>
            <input id="modal-input" type="text" autocomplete="off" />
            <div class="input-actions">
              <button id="modal-cancel-btn" type="button">${text.cancel}</button>
              <button class="primary" id="modal-submit-btn" type="button">${text.submit}</button>
            </div>
          </div>
        </div>
        <div class="progress-overlay" id="progress-overlay" hidden>
          <div class="progress-card" id="progress-card">
            <h3 id="progress-title">Сохранение сессии</h3>
            <p id="progress-message">Подготавливаю cookies и проверяю сохранение...</p>
            <div class="progress-track" aria-hidden="true">
              <div class="progress-fill" id="progress-fill"></div>
            </div>
            <div class="progress-percent" id="progress-percent">0%</div>
            <div class="progress-result" id="progress-result"></div>
            <button class="progress-close" id="progress-close-btn" type="button" hidden>${text.cancel}</button>
          </div>
        </div>
      </div>
    </section>
    <aside class="sidebar">
      <h2>${text.actions}</h2>
      <div class="grid">
        <button class="primary" id="start-btn" type="button">${text.start}</button>
        <button id="refresh-btn" type="button">${text.refresh}</button>
        <button id="open-input-btn" type="button">${text.openInput}</button>
        <button id="hold-slider-btn" type="button">${text.holdSlider}</button>
        <div class="row">
          <button id="back-btn" type="button">${text.back}</button>
          <button id="reload-btn" type="button">${text.reload}</button>
        </div>
        <div class="row">
          <button id="scroll-up-btn" type="button">${text.scrollUp}</button>
          <button id="scroll-down-btn" type="button">${text.scrollDown}</button>
        </div>
        <div class="row3">
          <button id="tab-btn" type="button">Tab</button>
          <button id="enter-btn" type="button">Enter</button>
          <button id="backspace-btn" type="button">Backspace</button>
        </div>
        <div class="small">
          <strong>${text.order}:</strong>
          <ol class="tips">${stepsHtml}</ol>
        </div>
        <div class="small">
          <strong>${text.hints}:</strong>
          <ul class="tips">${hintsHtml}</ul>
        </div>
        <div class="status" id="status">${text.waiting}</div>
      </div>
    </aside>
  </div>
  <script>
    const token = ${JSON.stringify(request.token)};
    const dragThresholdPx = ${JSON.stringify(REMOTE_DRAG_THRESHOLD_PX)};
    const labels = ${JSON.stringify({
      inputTitle: '\u0412\u0432\u043e\u0434 \u0442\u0435\u043a\u0441\u0442\u0430',
      inputHint: '\u0412\u0432\u0435\u0434\u0438 \u0442\u0435\u043a\u0441\u0442 \u0438 \u043e\u0442\u043f\u0440\u0430\u0432\u044c \u0435\u0433\u043e \u0432 \u0430\u043a\u0442\u0438\u0432\u043d\u043e\u0435 \u043f\u043e\u043b\u0435 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430.',
      statusStarted: '\u0437\u0430\u043f\u0443\u0449\u0435\u043d',
      statusWaiting: '\u043e\u0436\u0438\u0434\u0430\u043d\u0438\u0435',
      statusUrl: 'URL',
      statusPage: '\u0421\u0442\u0440\u0430\u043d\u0438\u0446\u0430',
      urlFallback: '\u043d\u0435 \u043e\u0442\u043a\u0440\u044b\u0442',
      pageFallback: '\u043d\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043d\u043e',
      launching: '\u0417\u0430\u043f\u0443\u0441\u043a \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430...',
      enterTextFirst: '\u0412\u0432\u0435\u0434\u0438\u0442\u0435 \u0442\u0435\u043a\u0441\u0442 \u043f\u0435\u0440\u0435\u0434 \u043e\u0442\u043f\u0440\u0430\u0432\u043a\u043e\u0439.',
      saving: '\u0421\u043e\u0445\u0440\u0430\u043d\u044f\u044e \u0441\u0435\u0441\u0441\u0438\u044e...',
      savedFallback: '\u0421\u0435\u0441\u0441\u0438\u044f \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0430.',
      progressTitle: '\u0421\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0438\u0435 \u0441\u0435\u0441\u0441\u0438\u0438',
      progressMessage: '\u041f\u043e\u0434\u0433\u043e\u0442\u0430\u0432\u043b\u0438\u0432\u0430\u044e cookies \u0438 \u043f\u0440\u043e\u0432\u0435\u0440\u044f\u044e \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0438\u0435...\n\u041d\u0435 \u0437\u0430\u043a\u0440\u044b\u0432\u0430\u0439\u0442\u0435 \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0443 \u0434\u043e \u043a\u043e\u043d\u0446\u0430 \u0437\u0430\u0433\u0440\u0443\u0437\u043a\u0438.',
      progressSuccess: '\u0423\u0441\u043f\u0435\u0448\u043d\u043e',
      progressFailed: '\u041d\u0435 \u0443\u0441\u043f\u0435\u0448\u043d\u043e',
      progressDoneMessage: '\u0421\u0435\u0441\u0441\u0438\u044f \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0430. \u041c\u043e\u0436\u043d\u043e \u0432\u0435\u0440\u043d\u0443\u0442\u044c\u0441\u044f \u0432 Discord.',
      progressFailedPrefix: '\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c: ',
    })};
    const viewport = document.getElementById('viewport');
    const placeholder = document.getElementById('placeholder');
    const statusNode = document.getElementById('status');
    const inputModal = document.getElementById('input-modal');
    const progressOverlay = document.getElementById('progress-overlay');
    const progressCard = document.getElementById('progress-card');
    const progressTitle = document.getElementById('progress-title');
    const progressMessage = document.getElementById('progress-message');
    const progressFill = document.getElementById('progress-fill');
    const progressPercent = document.getElementById('progress-percent');
    const progressResult = document.getElementById('progress-result');
    const progressCloseBtn = document.getElementById('progress-close-btn');
    const modalInput = document.getElementById('modal-input');
    const modalTitle = document.getElementById('input-modal-title');
    const modalHint = document.getElementById('input-modal-hint');
    const modalTextBtn = document.getElementById('modal-text-btn');
    const controlButtons = Array.from(document.querySelectorAll('button'));
    let viewportSize = { width: 1280, height: 900 };
    let pollTimer = null;
    let refreshInFlight = false;
    let pointerStart = null;
    let pointerLast = null;
    let dragGestureActive = false;
    let dragStartInFlight = null;
    let dragMoveInFlight = null;
    let pendingDragPoint = null;
    let ignoreNextViewportClick = false;
    let viewportObjectUrl = '';
    let sliderHoldArmed = false;
    let sliderHeldPoint = null;
    let progressPoller = null;
    let saveInFlight = false;

    viewport.addEventListener('error', () => {
      setStatus('\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u0437\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044c \u043a\u0430\u0434\u0440 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430. \u041f\u043e\u043f\u0440\u043e\u0431\u0443\u0439 \u043d\u0430\u0436\u0430\u0442\u044c \u00ab\u041e\u0431\u043d\u043e\u0432\u0438\u0442\u044c \u043a\u0430\u0434\u0440\u00bb.');
    });

    function setStatus(message) {
      statusNode.textContent = message;
    }

    function hideInputModal() {
      inputModal.hidden = true;
      modalInput.value = '';
      setInputMode();
    }

    function setControlsDisabled(disabled) {
      controlButtons.forEach((button) => {
        button.disabled = disabled;
      });
    }

    function stopProgressPolling() {
      if (progressPoller) {
        clearInterval(progressPoller);
        progressPoller = null;
      }
    }

    function setProgressValue(percent) {
      const safePercent = Math.max(0, Math.min(100, Number(percent) || 0));
      progressFill.style.width = safePercent + '%';
      progressPercent.textContent = Math.round(safePercent) + '%';
    }

    function updateProgressOverlay({ percent, message, detail }) {
      if (message) {
        progressMessage.textContent = message;
      }
      if (detail !== undefined) {
        progressResult.textContent = detail || '';
      }
      if (percent !== undefined) {
        setProgressValue(percent);
      }
    }

    function openProgressOverlay() {
      progressOverlay.hidden = false;
      progressCard.classList.remove('error');
      progressCloseBtn.hidden = true;
      progressTitle.textContent = labels.progressTitle;
      progressMessage.textContent = labels.progressMessage;
      progressResult.textContent = '';
      setProgressValue(0);
    }

    function finishProgressOverlay({ ok, message }) {
      stopProgressPolling();
      setProgressValue(100);
      progressCard.classList.toggle('error', !ok);
      progressCloseBtn.hidden = ok;
      progressTitle.textContent = ok ? labels.progressSuccess : labels.progressFailed;
      progressMessage.textContent = ok
        ? labels.progressDoneMessage
        : labels.progressFailedPrefix + message;
      progressResult.textContent = message || '';
    }

    function setInputMode() {
      modalTitle.textContent = labels.inputTitle;
      modalHint.textContent = labels.inputHint;
      modalInput.type = 'text';
      modalTextBtn.classList.add('active');
    }

    function showInputModal() {
      setInputMode();
      modalInput.value = '';
      inputModal.hidden = false;
      window.setTimeout(() => {
        modalInput.focus();
        modalInput.select();
      }, 0);
    }

    async function api(path, options = {}) {
      const response = await fetch(path, {
        method: options.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });

      const contentType = response.headers.get('content-type') || '';
      const payload = contentType.includes('application/json')
        ? await response.json()
        : { error: await response.text() };

      if (!response.ok) {
        throw new Error(payload.error || 'Request failed.');
      }

      return payload;
    }

    async function updateViewportImage() {
      const response = await fetch('/redeem/connect/' + token + '/screenshot?ts=' + Date.now(), {
        method: 'GET',
        cache: 'no-store',
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(errorText || 'Screenshot request failed.');
      }

      const blob = await response.blob();
      if (!blob || blob.size === 0) {
        throw new Error('\u0421\u0435\u0440\u0432\u0435\u0440 \u0432\u0435\u0440\u043d\u0443\u043b \u043f\u0443\u0441\u0442\u043e\u0439 \u043a\u0430\u0434\u0440.');
      }

      if (viewportObjectUrl) {
        URL.revokeObjectURL(viewportObjectUrl);
      }

      viewportObjectUrl = URL.createObjectURL(blob);
      viewport.src = viewportObjectUrl;
    }

    async function refreshState() {
      if (refreshInFlight) {
        return;
      }

      refreshInFlight = true;
      const state = await api('/redeem/connect/' + token + '/state');
      try {
        viewportSize = {
          width: state.viewport?.width || 1280,
          height: state.viewport?.height || 900,
        };
        if (state.started) {
          placeholder.hidden = true;
          viewport.hidden = false;
          await updateViewportImage();
        }
        setStatus('\\u0421\\u0442\\u0430\\u0442\\u0443\\u0441: ' + (state.started ? labels.statusStarted : labels.statusWaiting) + '\\n' + labels.statusUrl + ': ' + (state.url || labels.urlFallback) + '\\n' + labels.statusPage + ': ' + (state.title || labels.pageFallback));
      } finally {
        refreshInFlight = false;
      }
    }

    async function startSession() {
      setStatus(labels.launching);
      await api('/redeem/connect/' + token + '/start', { method: 'POST' });
      await refreshState();
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          refreshState().catch((error) => setStatus(error.message));
        }, 1500);
      }
    }

    async function postAction(action, payload = {}) {
      return api('/redeem/connect/' + token + '/action', {
        method: 'POST',
        body: { action, ...payload },
      });
    }

    function runAction(action, payload = {}) {
      return postAction(action, payload)
        .then((result) => refreshState().then(() => result));
    }

    function queueDragMove(point) {
      pendingDragPoint = point;
      if (dragMoveInFlight) {
        return dragMoveInFlight;
      }

      dragMoveInFlight = (async () => {
        while (pendingDragPoint) {
          const nextPoint = pendingDragPoint;
          pendingDragPoint = null;
          await postAction('dragmove', {
            x: nextPoint.x,
            y: nextPoint.y,
          });
        }
      })();

      return dragMoveInFlight.finally(() => {
        dragMoveInFlight = null;
      });
    }

    function ensureDragStarted(startPoint) {
      if (dragGestureActive) {
        return Promise.resolve();
      }
      if (dragStartInFlight) {
        return dragStartInFlight;
      }

      dragStartInFlight = postAction('dragstart', {
        x: startPoint.x,
        y: startPoint.y,
      }).then(() => {
        dragGestureActive = true;
      });

      return dragStartInFlight.finally(() => {
        dragStartInFlight = null;
      });
    }

    function handleViewportTap(x, y) {
      if (sliderHeldPoint) {
        const targetPoint = { x, y };
        return postAction('dragmove', targetPoint)
          .then(() => postAction('dragend', targetPoint))
          .then(() => {
            sliderHeldPoint = null;
            sliderHoldArmed = false;
            hideInputModal();
            setStatus('Слайдер отпущен. Обновляю кадр...');
            return refreshState();
          });
      }

      if (sliderHoldArmed) {
        return postAction('dragstart', { x, y }).then(() => {
          sliderHeldPoint = { x, y };
          sliderHoldArmed = false;
          hideInputModal();
          setStatus('Слайдер взят. Теперь кликни по месту, куда его нужно дотащить.');
          return refreshState();
        });
      }

      return postAction('click', { x, y }).then((result) => {
        const hitField = result?.hitField || {};
        const focusedField = result?.focusedField || {};
        const shouldOpenModal = Boolean(hitField.editable || focusedField.editable);

        if (shouldOpenModal) {
          showInputModal();
        } else {
          hideInputModal();
        }

        return refreshState();
      });
    }

    document.getElementById('start-btn').addEventListener('click', () => {
      startSession().catch((error) => setStatus(error.message));
    });
    document.getElementById('refresh-btn').addEventListener('click', () => {
      refreshState().catch((error) => setStatus(error.message));
    });
    document.getElementById('open-input-btn').addEventListener('click', () => {
      showInputModal();
    });
    document.getElementById('hold-slider-btn').addEventListener('click', () => {
      if (sliderHeldPoint) {
        runAction('dragend', sliderHeldPoint)
          .then(() => {
            sliderHeldPoint = null;
            sliderHoldArmed = false;
            setStatus('Слайдер отпущен. Режим слайдера выключен.');
          })
          .catch((error) => setStatus(error.message));
        return;
      }

      sliderHoldArmed = true;
      setStatus('Режим слайдера включен. Нажми на синюю кнопку слайдера на кадре.');
    });
    document.getElementById('back-btn').addEventListener('click', () => {
      runAction('back').catch((error) => setStatus(error.message));
    });
    document.getElementById('reload-btn').addEventListener('click', () => {
      runAction('reload').catch((error) => setStatus(error.message));
    });
    document.getElementById('scroll-up-btn').addEventListener('click', () => {
      runAction('wheel', { deltaY: -700 }).catch((error) => setStatus(error.message));
    });
    document.getElementById('scroll-down-btn').addEventListener('click', () => {
      runAction('wheel', { deltaY: 700 }).catch((error) => setStatus(error.message));
    });
    document.getElementById('tab-btn').addEventListener('click', () => {
      runAction('press', { key: 'Tab' }).catch((error) => setStatus(error.message));
    });
    document.getElementById('enter-btn').addEventListener('click', () => {
      runAction('press', { key: 'Enter' }).catch((error) => setStatus(error.message));
    });
    document.getElementById('backspace-btn').addEventListener('click', () => {
      runAction('press', { key: 'Backspace' }).catch((error) => setStatus(error.message));
    });
    document.getElementById('modal-cancel-btn').addEventListener('click', () => {
      hideInputModal();
    });
    modalTextBtn.addEventListener('click', () => {
      setInputMode();
      modalInput.focus();
    });
    document.getElementById('modal-submit-btn').addEventListener('click', () => {
      const textValue = modalInput.value;
      if (!textValue) {
        setStatus(labels.enterTextFirst);
        return;
      }
      runAction('type', { text: textValue }).then(() => {
        hideInputModal();
      }).catch((error) => setStatus(error.message));
    });
    modalInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        hideInputModal();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        document.getElementById('modal-submit-btn').click();
      }
    });
    inputModal.addEventListener('click', (event) => {
      if (event.target === inputModal) {
        hideInputModal();
      }
    });
    progressCloseBtn.addEventListener('click', () => {
      progressOverlay.hidden = true;
      progressCard.classList.remove('error');
      progressResult.textContent = '';
      stopProgressPolling();
      setProgressValue(0);
      setStatus(labels.statusWaiting);
    });
    document.getElementById('save-btn').addEventListener('click', async () => {
      if (saveInFlight) {
        return;
      }

      saveInFlight = true;
      try {
        setStatus(labels.saving);
        hideInputModal();
        setControlsDisabled(true);
        openProgressOverlay();
        stopProgressPolling();
        progressPoller = setInterval(async () => {
          try {
            const progress = await api('/redeem/connect/' + token + '/finalize-progress');
            updateProgressOverlay(progress);
            if (progress.done) {
              stopProgressPolling();
            }
          } catch (_) {
            // Ignore transient polling errors while finalize request is still running.
          }
        }, 350);
        const result = await api('/redeem/connect/' + token + '/finalize', { method: 'POST' });
        const message = result.message || labels.savedFallback;
        finishProgressOverlay({ ok: true, message });
        setStatus(message);
      } catch (error) {
        finishProgressOverlay({ ok: false, message: error.message });
        setStatus(error.message);
      } finally {
        saveInFlight = false;
        if (!progressCloseBtn.hidden) {
          setControlsDisabled(false);
        }
      }
    });
    viewport.addEventListener('pointerdown', (event) => {
      const rect = viewport.getBoundingClientRect();
      const scaleX = viewportSize.width / rect.width;
      const scaleY = viewportSize.height / rect.height;
      pointerStart = {
        x: Math.round((event.clientX - rect.left) * scaleX),
        y: Math.round((event.clientY - rect.top) * scaleY),
      };
      pointerLast = pointerStart;
      viewport.setPointerCapture(event.pointerId);
    });
    viewport.addEventListener('pointermove', (event) => {
      if (!pointerStart) {
        return;
      }

      const rect = viewport.getBoundingClientRect();
      const scaleX = viewportSize.width / rect.width;
      const scaleY = viewportSize.height / rect.height;
      pointerLast = {
        x: Math.round((event.clientX - rect.left) * scaleX),
        y: Math.round((event.clientY - rect.top) * scaleY),
      };

      if (
        Math.abs(pointerLast.x - pointerStart.x) < dragThresholdPx
        && Math.abs(pointerLast.y - pointerStart.y) < dragThresholdPx
      ) {
        return;
      }

      if (!dragGestureActive) {
        dragGestureActive = true;
        ensureDragStarted(pointerStart).catch((error) => setStatus(error.message));
        return;
      }

      queueDragMove(pointerLast).catch((error) => setStatus(error.message));
    });
    viewport.addEventListener('pointerup', (event) => {
      if (!pointerStart) {
        return;
      }

      viewport.releasePointerCapture(event.pointerId);
      const rect = viewport.getBoundingClientRect();
      const scaleX = viewportSize.width / rect.width;
      const scaleY = viewportSize.height / rect.height;
      const endX = Math.round((event.clientX - rect.left) * scaleX);
      const endY = Math.round((event.clientY - rect.top) * scaleY);
      const start = pointerStart;
      const last = pointerLast || start;
      const wasDragging = dragGestureActive || Boolean(dragStartInFlight);
      pointerStart = null;
      pointerLast = null;

      if (
        !wasDragging
        && Math.abs(endX - start.x) < dragThresholdPx
        && Math.abs(endY - start.y) < dragThresholdPx
      ) {
        ignoreNextViewportClick = true;
        handleViewportTap(endX, endY).catch((error) => setStatus(error.message));
        return;
      }

      Promise.resolve()
        .then(() => ensureDragStarted(start))
        .then(() => {
          if (last.x === start.x && last.y === start.y) {
            return Promise.resolve();
          }
          return queueDragMove(last);
        })
        .then(() => queueDragMove({ x: endX, y: endY }))
        .then(() => dragMoveInFlight || Promise.resolve())
        .then(() => runAction('dragend', { x: endX, y: endY }))
        .catch((error) => setStatus(error.message))
        .finally(() => {
          dragGestureActive = false;
          dragStartInFlight = null;
          pendingDragPoint = null;
        });
    });
    viewport.addEventListener('click', (event) => {
      if (ignoreNextViewportClick) {
        ignoreNextViewportClick = false;
        return;
      }
      if (pointerStart || dragGestureActive || dragStartInFlight) {
        return;
      }

      const rect = viewport.getBoundingClientRect();
      const scaleX = viewportSize.width / rect.width;
      const scaleY = viewportSize.height / rect.height;
      const x = Math.round((event.clientX - rect.left) * scaleX);
      const y = Math.round((event.clientY - rect.top) * scaleY);
      handleViewportTap(x, y).catch((error) => setStatus(error.message));
    });
    viewport.addEventListener('pointercancel', () => {
      pointerStart = null;
      pointerLast = null;
      dragGestureActive = false;
      dragStartInFlight = null;
      pendingDragPoint = null;
      ignoreNextViewportClick = false;
    });
  </script>
</body>
</html>`;
}

export function registerRedeemConnectRoutes(app) {
  app.get('/redeem/connect/:token', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).send('\u042d\u0442\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f \u043d\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043b\u044c\u043d\u0430 \u0438\u043b\u0438 \u0443\u0436\u0435 \u0438\u0441\u0442\u0435\u043a\u043b\u0430.');
      return;
    }

    res.send(renderRemoteConnectPage({ request }));
  });

  app.post('/redeem/connect/:token/start', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: '\u042d\u0442\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f \u043d\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043b\u044c\u043d\u0430 \u0438\u043b\u0438 \u0443\u0436\u0435 \u0438\u0441\u0442\u0435\u043a\u043b\u0430.' });
      return;
    }

    try {
      const session = await getOrCreateRemoteBrowserSession(request);
      const page = getRemoteBrowserPage(session);
      res.json({
        ok: true,
        started: true,
        url: page?.url?.() || '',
      });
    } catch (error) {
      logToFile(`Remote browser start failed for ${getConnectActorLabel(request)}: ${error.message}`, 'ERROR').catch(() => {});
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/redeem/connect/:token/state', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: '\u042d\u0442\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f \u043d\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043b\u044c\u043d\u0430 \u0438\u043b\u0438 \u0443\u0436\u0435 \u0438\u0441\u0442\u0435\u043a\u043b\u0430.' });
      return;
    }

    await cleanupExpiredRemoteBrowserSessions();
    const session = remoteBrowserSessions.get(req.params.token);
    const page = getRemoteBrowserPage(session);
    const viewportSize = page?.viewportSize?.() || { width: 1280, height: 900 };
    res.json({
      ok: true,
      started: Boolean(session && page),
      url: page?.url?.() || '',
      title: await page?.title?.().catch(() => '') || '',
      viewport: viewportSize,
      status: request.status,
    });
  });

  app.get('/redeem/connect/:token/screenshot', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).send('\u042d\u0442\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f \u043d\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043b\u044c\u043d\u0430 \u0438\u043b\u0438 \u0443\u0436\u0435 \u0438\u0441\u0442\u0435\u043a\u043b\u0430.');
      return;
    }

    const session = remoteBrowserSessions.get(req.params.token);
    const page = getRemoteBrowserPage(session);
    if (!page) {
      res.status(409).send('\u0423\u0434\u0430\u043b\u0435\u043d\u043d\u0430\u044f \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u043d\u0430\u044f \u0441\u0435\u0441\u0441\u0438\u044f \u0435\u0449\u0435 \u043d\u0435 \u0437\u0430\u043f\u0443\u0449\u0435\u043d\u0430.');
      return;
    }

    try {
      touchRemoteBrowserSession(session);
      logToFile(
        `Remote browser screenshot request for ${getConnectActorLabel(request)} token=${request.token} url=${typeof page?.url === 'function' ? page.url() : ''}`,
        'INFO',
      ).catch(() => {});
      const screenshot = await page.screenshot({
        type: 'png',
      });
      const screenshotBuffer = Buffer.isBuffer(screenshot) ? screenshot : Buffer.from(screenshot);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Disposition', 'inline; filename=\"remote-browser.png\"');
      res.setHeader('Content-Length', String(screenshotBuffer.length));
      res.end(screenshotBuffer);
      logToFile(
        `Remote browser screenshot sent for ${getConnectActorLabel(request)} token=${request.token} bytes=${screenshotBuffer.length}`,
        'INFO',
      ).catch(() => {});
    } catch (error) {
      const pageUrl = typeof page?.url === 'function' ? page.url() : '';
      const pageTitle = typeof page?.title === 'function'
        ? await page.title().catch(() => '')
        : '';
      const browserPages = session?.context?.pages?.().length ?? 0;
      logToFile(
        `Remote browser screenshot failed for ${getConnectActorLabel(request)} token=${request.token} url=${pageUrl} title=${pageTitle} pageClosed=${page?.isClosed?.() ? 'yes' : 'no'} pages=${browserPages} error=${error.stack || error.message}`,
        'ERROR',
      ).catch(() => {});
      res.status(500).send(error.message);
    }
  });

  app.post('/redeem/connect/:token/action', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: '\u042d\u0442\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f \u043d\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043b\u044c\u043d\u0430 \u0438\u043b\u0438 \u0443\u0436\u0435 \u0438\u0441\u0442\u0435\u043a\u043b\u0430.' });
      return;
    }

    const session = remoteBrowserSessions.get(req.params.token);
    const page = getRemoteBrowserPage(session);
    if (!page) {
      res.status(409).json({ error: '\u0423\u0434\u0430\u043b\u0435\u043d\u043d\u0430\u044f \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u043d\u0430\u044f \u0441\u0435\u0441\u0441\u0438\u044f \u0435\u0449\u0435 \u043d\u0435 \u0437\u0430\u043f\u0443\u0449\u0435\u043d\u0430.' });
      return;
    }

    const action = String(req.body?.action || '').trim().toLowerCase();

    try {
      touchRemoteBrowserSession(session);
      let focusedField = { editable: false, type: '' };
      let hitField = { editable: false, type: '' };
      switch (action) {
        case 'click': {
          const x = Number(req.body?.x || 0);
          const y = Number(req.body?.y || 0);
          hitField = await getFieldMetaAtPoint(page, x, y);
          await page.mouse.click(x, y);
          focusedField = await getFocusedFieldMeta(page);
          break;
        }
        case 'type':
          await page.keyboard.type(String(req.body?.text || ''));
          break;
        case 'press':
          await page.keyboard.press(String(req.body?.key || ''));
          break;
        case 'wheel':
          await page.mouse.wheel(0, Number(req.body?.deltaY || 0));
          break;
        case 'dragstart': {
          const x = Number(req.body?.x || 0);
          const y = Number(req.body?.y || 0);
          await page.mouse.move(x, y, { steps: 4 });
          await page.waitForTimeout(40);
          await page.mouse.down();
          break;
        }
        case 'dragmove': {
          const x = Number(req.body?.x || 0);
          const y = Number(req.body?.y || 0);
          await page.mouse.move(x, y, { steps: 6 });
          break;
        }
        case 'dragend': {
          const x = Number(req.body?.x || 0);
          const y = Number(req.body?.y || 0);
          await page.mouse.move(x, y, { steps: 6 });
          await page.waitForTimeout(40);
          await page.mouse.up();
          break;
        }
        case 'drag': {
          const startX = Number(req.body?.startX || 0);
          const startY = Number(req.body?.startY || 0);
          const endX = Number(req.body?.endX || 0);
          const endY = Number(req.body?.endY || 0);
          const steps = Math.max(12, Math.min(40, Number(req.body?.steps || 24)));

          await page.mouse.move(startX, startY);
          await page.mouse.down();
          await page.mouse.move(endX, endY, { steps });
          await page.mouse.up();
          break;
        }
        case 'reload':
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
          break;
        case 'back':
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          break;
        default:
          res.status(400).json({ error: '\u041d\u0435\u043f\u043e\u0434\u0434\u0435\u0440\u0436\u0438\u0432\u0430\u0435\u043c\u043e\u0435 \u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0435.' });
          return;
      }

      res.json({
        ok: true,
        url: page.url(),
        hitField,
        focusedField,
      });
    } catch (error) {
      session.lastError = error.message;
      res.status(500).json({ error: error.message });
    }
  });

  app.post('/redeem/connect/:token/finalize', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: '\u042d\u0442\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f \u043d\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043b\u044c\u043d\u0430 \u0438\u043b\u0438 \u0443\u0436\u0435 \u0438\u0441\u0442\u0435\u043a\u043b\u0430.' });
      return;
    }

    const session = remoteBrowserSessions.get(req.params.token);
    const page = getRemoteBrowserPage(session);
    if (!session || !page) {
      res.status(409).json({ error: '\u0423\u0434\u0430\u043b\u0435\u043d\u043d\u0430\u044f \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u043d\u0430\u044f \u0441\u0435\u0441\u0441\u0438\u044f \u0435\u0449\u0435 \u043d\u0435 \u0437\u0430\u043f\u0443\u0449\u0435\u043d\u0430.' });
      return;
    }

    await mutateConnectRequest(req.params.token, (draft) => {
      draft.status = 'processing';
    });
    setFinalizeProgress(req.params.token, {
      percent: 5,
      message: 'Начинаю сохранение сессии...',
      detail: 'Подготавливаю данные браузера.',
    });

    try {
      setFinalizeProgress(req.params.token, {
        percent: 20,
        message: 'Собираю cookies HoYoLab...',
        detail: 'Проверяю текущую браузерную сессию.',
      });
      const storageState = await hydrateAccountSession({
        context: session.context,
        page,
        games: request.games,
        onStep: (message) => {
          logToFile(`Remote browser hydration for ${getConnectActorLabel(request)}: ${message}`).catch(() => {});
          setFinalizeProgress(req.params.token, {
            percent: 35,
            message: 'Подготавливаю storage state...',
            detail: message,
          });
        },
      });

      if (!hasHoYoLabCookies(storageState)) {
        throw new Error('HoYoLab auth cookies were not found in the remote browser session yet. Finish login on HoYoLab and try saving again.');
      }
      const profile = await resolveHoYoverseAccountProfile(storageState).catch(() => ({
        accountName: '',
        accountId: '',
      }));
      if (!profile.accountId && !profile.accountName) {
        const requestedGames = Array.isArray(request.games)
          ? [...new Set(request.games.map((game) => String(game || '').trim().toLowerCase()).filter(Boolean))]
          : [];
        let gameProbeSucceeded = false;

        for (const gameKey of requestedGames) {
          try {
            setFinalizeProgress(req.params.token, {
              percent: 42,
              message: 'Проверяю, работает ли сессия для игры...',
              detail: `Пробую подтвердить сессию через ${gameKey.toUpperCase()}.`,
            });
            const probe = await probeStorageStateForGame({
              storageState,
              gameKey,
              server: request.server || '',
              onStep: (message) => {
                logToFile(`Remote browser probe for ${getConnectActorLabel(request)} game=${gameKey}: ${message}`).catch(() => {});
              },
            });

            if (probe.ok) {
              gameProbeSucceeded = true;
              logToFile(
                `Remote browser fallback probe succeeded for ${getConnectActorLabel(request)} game=${gameKey} classification=${probe.classification}`,
              ).catch(() => {});
              break;
            }

            logToFile(
              `Remote browser fallback probe failed for ${getConnectActorLabel(request)} game=${gameKey} classification=${probe.classification} text=${probe.result?.text || '(empty)'}`,
              'ERROR',
            ).catch(() => {});
          } catch (error) {
            logToFile(
              `Remote browser fallback probe crashed for ${getConnectActorLabel(request)} game=${gameKey}: ${error.message}`,
              'ERROR',
            ).catch(() => {});
          }
        }

        if (!gameProbeSucceeded) {
          throw new Error('Saved cookies do not confirm an authenticated HoYoLab account yet. Reopen the login page, make sure you are signed in, and save again.');
        }
      }
      setFinalizeProgress(req.params.token, {
        percent: 50,
        message: 'Cookies найдены.',
        detail: 'Сохраняю аккаунт в базе.',
      });

      await upsertRedeemerAccount({
        accountId: request.accountId,
        ownerUserId: request.validationAccount ? '' : request.userId,
        ownerUserTag: request.validationAccount ? '' : request.userTag,
        label: request.accountAlias,
        games: request.games,
        server: request.server,
        storageState,
        accountStatus: 'working',
      });
      setFinalizeProgress(req.params.token, {
        percent: 70,
        message: 'Аккаунт сохранен.',
        detail: 'Обновляю связанные настройки.',
      });

      if (!request.validationAccount && request.userId) {
        const currentSubscriberRow = (await listSubscriberRows()).find((row) => (
          String(row.userId || '').trim() === String(request.userId || '').trim()
        )) || null;
        await upsertSubscriberPreferences(request.userId, request.userTag || '', {
          autoCheckIn: currentSubscriberRow
            ? (currentSubscriberRow.autoCheckIn ? 'TRUE' : 'FALSE')
            : 'TRUE',
          autoCodeRedemption: currentSubscriberRow
            ? (currentSubscriberRow.autoCodeRedemption ? 'TRUE' : 'FALSE')
            : 'TRUE',
          sessionErrorDm: currentSubscriberRow
            ? (currentSubscriberRow.sessionErrorDm ? 'TRUE' : 'FALSE')
            : 'TRUE',
        });
        setFinalizeProgress(req.params.token, {
          percent: 80,
          message: 'Настройки подписчика обновлены.',
          detail: 'Запускаю follow-up задачи.',
        });

        const linkedAccounts = await listRedeemerAccounts();
        const subscriberAccounts = linkedAccounts.filter((account) => (
          String(account.ownerUserId || '').trim() === String(request.userId || '').trim()
          && account.sessionStateEnc
        ));
        const connectedGameTypes = getGameTypesForAccounts(subscriberAccounts);
        logToFile(
          `Redeem-connect backfill prepared: user=${request.userId} accounts=${subscriberAccounts.length} games=${connectedGameTypes.join(',') || 'none'}`,
        ).catch(() => {});

        try {
          setFinalizeProgress(req.params.token, {
            percent: 88,
            message: 'Выполняю авто check-in...',
            detail: 'Почти готово.',
          });
          await runAutoCheckInForUser(request.userId, (message, level = 'INFO') => {
            logToFile(`Redeem-connect follow-up: ${message}`, level).catch(() => {});
          });
        } catch (error) {
          logToFile(`Redeem-connect follow-up auto check-in failed for ${getConnectActorLabel(request)}: ${error.message}`, 'ERROR').catch(() => {});
        }

        if (connectedGameTypes.length > 0) {
          try {
            setFinalizeProgress(req.params.token, {
              percent: 95,
              message: 'Проверяю активные коды для аккаунта...',
              detail: 'Финальный этап сохранения.',
            });
            const backfillSummaries = await redeemCurrentActiveCodesForSubscriber({
              userId: request.userId,
              gameTypes: connectedGameTypes,
              logToFile: (message, level = 'INFO') => {
                logToFile(`Redeem-connect follow-up: ${message}`, level).catch(() => {});
              },
            });
            logToFile(
              `Redeem-connect backfill finished: user=${request.userId} ${backfillSummaries.map((summary) => `${summary.label}:a=${summary.activeCodes},t=${summary.attempted},s=${summary.success},r=${summary.alreadyRedeemed},f=${summary.failed}${summary.skipped ? `,skip=${summary.reason}` : ''}`).join(' | ') || 'no-summaries'}`,
            ).catch(() => {});
          } catch (error) {
            logToFile(`Redeem-connect follow-up active-code backfill failed for ${getConnectActorLabel(request)}: ${error.message}`, 'ERROR').catch(() => {});
          }
        }
      }

      await mutateConnectRequest(req.params.token, (draft) => {
        draft.usedAt = nowMs();
        draft.status = 'completed';
      });
      setFinalizeProgress(req.params.token, {
        percent: 100,
        message: 'Сессия сохранена.',
        detail: 'Можно вернуться в Discord.',
        done: true,
        ok: true,
      });
      await closeRemoteBrowserSession(req.params.token);
      logToFile(`Remote browser connect completed for ${getConnectActorLabel(request)}: ${request.accountAlias} (${request.games.join(',')})`).catch(() => {});
      res.json({
        ok: true,
        message: '\u0421\u0435\u0441\u0441\u0438\u044f \u0443\u0441\u043f\u0435\u0448\u043d\u043e \u0441\u043e\u0445\u0440\u0430\u043d\u0435\u043d\u0430. \u042d\u0442\u0443 \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0443 \u043c\u043e\u0436\u043d\u043e \u0437\u0430\u043a\u0440\u044b\u0442\u044c \u0438 \u0432\u0435\u0440\u043d\u0443\u0442\u044c\u0441\u044f \u0432 Discord.',
      });
      setTimeout(() => clearFinalizeProgress(req.params.token), 60_000);
    } catch (error) {
      await mutateConnectRequest(req.params.token, (draft) => {
        draft.status = 'pending';
      });
      setFinalizeProgress(req.params.token, {
        percent: Number.parseFloat(finalizeProgressByToken.get(req.params.token)?.percent || 0),
        message: 'Сохранение не удалось.',
        detail: error.message,
        done: true,
        ok: false,
      });
      logToFile(`Remote browser connect failed for ${getConnectActorLabel(request)}: ${error.message}`, 'ERROR').catch(() => {});
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/redeem/connect/:token/finalize-progress', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: '\u042d\u0442\u0430 \u0441\u0441\u044b\u043b\u043a\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0433\u043e \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f \u043d\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043b\u044c\u043d\u0430 \u0438\u043b\u0438 \u0443\u0436\u0435 \u0438\u0441\u0442\u0435\u043a\u043b\u0430.' });
      return;
    }

    const progress = finalizeProgressByToken.get(req.params.token) || {
      percent: 0,
      message: 'Ожидаю запуск сохранения...',
      detail: '',
      done: false,
      ok: false,
    };
    res.json(progress);
  });
}

export function buildRedeemConnectUrl(token) {
  return `${webConfig.publicBaseUrl.replace(/\/+$/u, '')}/redeem/connect/${token}`;
}
