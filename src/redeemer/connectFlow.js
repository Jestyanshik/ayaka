import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { files, webConfig } from '../config.js';
import { logToFile } from '../logger.js';
import { listRedeemerAccounts, upsertRedeemerAccount } from './accountStore.js';
import { getRedeemGame } from './constants.js';
import { loadPlaywright } from './playwrightLoader.js';
import { hasHoYoLabCookies, hydrateAccountSession } from './sessionHydration.js';
import {
  decryptTransportPayload,
  getRedeemerHelperPublicKey,
  getRedeemerHelperTransportSource,
} from './transportEncryption.js';

const pendingConnectRequests = new Map();
const remoteBrowserSessions = new Map();
let connectRequestsLoaded = false;
let connectRequestsWriteQueue = Promise.resolve();
const BLANK_POPUP_CLOSE_DELAY_MS = 1500;
const REMOTE_BROWSER_IDLE_TTL_MS = 10 * 60 * 1000;
const REMOTE_DRAG_THRESHOLD_PX = 24;

function nowMs() {
  return Date.now();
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

function buildHelperCommand(token) {
  return `Start-RedeemHelper.cmd "${buildRedeemConnectUrl(token)}"`;
}

export function buildRedeemHelperDownloadUrl() {
  return `${webConfig.publicBaseUrl.replace(/\/+$/u, '')}/redeem/helper/windows`;
}

function buildConnectBootstrap(request) {
  const loginGame = getRedeemGame(request.game);
  return {
    token: request.token,
    accountAlias: request.accountAlias,
    accountId: request.accountId,
    games: request.games,
    server: request.server || '',
    loginGame: loginGame.key,
    loginGameLabel: loginGame.label,
    loginUrl: loginGame.loginUrl || loginGame.redeemUrl,
    expiresAt: request.expiresAt,
    uploadUrl: `${buildRedeemConnectUrl(request.token)}/upload`,
    publicKeyPem: getRedeemerHelperPublicKey(),
    transportKeySource: getRedeemerHelperTransportSource(),
  };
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

async function loginWithCredentials({
  gameKey,
  games = [gameKey],
  login,
  password,
  onStep = () => {},
}) {
  const game = getRedeemGame(gameKey);
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });
  let captchaRequired = false;

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    watchBlankPopups(context, page, onStep);
    page.on('response', async (response) => {
      const url = response.url();
      if (!/webLoginByPassword/iu.test(url)) {
        return;
      }

      try {
        const body = await response.json();
        if (body?.retcode === -3101) {
          captchaRequired = true;
        }
      } catch {
        if (response.headers()['x-rpc-aigis']) {
          captchaRequired = true;
        }
      }
    });
    const loginUrl = game.loginUrl || game.redeemUrl;
    onStep(`Opening HoYoLab login page: ${loginUrl}`);

    await page.goto(loginUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    onStep(`Login page loaded. Title: ${await page.title().catch(() => 'unknown')}`);

    await page.waitForTimeout(1_500);

    const popupPromise = waitForAuthPopup(context);
    const clickedLogin = await tryClickFirstVisible(page, [
      'button:has-text("Log In")',
      'button:has-text("Login")',
      'button:has-text("Sign In")',
      'a:has-text("Log In")',
      'a:has-text("Login")',
      'a:has-text("Sign In")',
      'text=/^log in$/i',
      'text=/^sign in$/i',
    ]);
    onStep(`Login trigger clicked: ${clickedLogin.clicked} | selector=${clickedLogin.selector || 'none'} | context=${clickedLogin.contextUrl || 'unknown'}`);

    const authPage = await popupPromise || page;
    if (authPage !== page) {
      onStep(`Auth popup detected. URL: ${authPage.url() || 'unknown'} | title: ${await authPage.title().catch(() => 'unknown')}`);
    } else {
      onStep(`No auth popup detected. Staying on page URL: ${page.url()}`);
    }
    const loginFormVisible = await waitForLoginForm(authPage, 12_000, onStep);
    onStep(`Login form visible after trigger: ${loginFormVisible} | frames=${authPage.frames().length} | url=${authPage.url() || 'unknown'}`);
    if (!loginFormVisible) {
      onStep(`Login surface snapshot: ${await describeLoginSurface(authPage)}`);
      await saveDebugArtifacts(authPage, 'login-surface', onStep);
    }
    await authPage.waitForTimeout(1_000);

    const emailSelectors = [
      'input[name="username"]:not([disabled]):not([readonly])',
      'input[type="email"]:not([disabled]):not([readonly])',
      'input[name*="email" i]:not([disabled]):not([readonly])',
      'input[name*="account" i]:not([disabled]):not([readonly])',
      'input[autocomplete="username"]:not([disabled]):not([readonly])',
      'input[placeholder*="mail" i]:not([disabled]):not([readonly])',
      'input[placeholder*="email" i]:not([disabled]):not([readonly])',
      'input[placeholder*="account" i]:not([disabled]):not([readonly])',
      'input[id*="account" i]:not([disabled]):not([readonly])',
    ];
    const passwordSelectors = [
      'input[name="password"]:not([disabled]):not([readonly])',
      'input[type="password"]:not([disabled]):not([readonly])',
      'input[name*="password" i]:not([disabled]):not([readonly])',
      'input[autocomplete="current-password"]:not([disabled]):not([readonly])',
      'input[placeholder*="password" i]:not([disabled]):not([readonly])',
    ];

    const emailFilled = await fillFirstVisible(authPage, emailSelectors, login);
    onStep(`Login field filled: ${emailFilled}`);

    const passwordFilled = await fillFirstVisible(authPage, passwordSelectors, password);
    onStep(`Password field filled: ${passwordFilled}`);

    if (!emailFilled || !passwordFilled) {
      await saveDebugArtifacts(authPage, 'login-form-missing', onStep);
      throw new Error('Login form was not detected. The page layout may have changed.');
    }

    const submitClicked = await tryClickFirstVisible(authPage, [
      'button[type="submit"]',
      'button:has-text("Log In with password")',
      'button:has-text("Log in with password")',
      'button:has-text("Log In")',
      'button:has-text("Login")',
      'button:has-text("Sign In")',
      'button:has-text("Continue")',
      'text=/^log in$/i',
      'text=/^sign in$/i',
    ]);
    onStep(`Login submit clicked: ${submitClicked.clicked} | selector=${submitClicked.selector || 'none'} | context=${submitClicked.contextUrl || 'unknown'}`);

    if (!submitClicked.clicked) {
      throw new Error('Login submit button was not detected.');
    }

    await authPage.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    await authPage.waitForTimeout(4_000);
    onStep(`Post-login page title: ${await authPage.title().catch(() => 'unknown')} | url=${authPage.url() || 'unknown'}`);

    if (captchaRequired) {
      await saveDebugArtifacts(authPage, 'login-captcha-required', onStep);
      throw new Error('Automatic login is blocked by HoYoverse captcha. Use manual login to refresh the session cookies.');
    }

    let storageState = await context.storageState();
    const hasSessionCookies = storageState.cookies.some((cookie) => (
      /hoyoverse|mihoyo|hoyo/iu.test(cookie.domain)
    ));
    const passwordFieldStillVisible = await authPage.locator('input[type="password"]').first().isVisible().catch(() => false);
    onStep(`Session cookies detected: ${hasSessionCookies} | password field visible: ${passwordFieldStillVisible}`);

    if (!hasSessionCookies || passwordFieldStillVisible) {
      await saveDebugArtifacts(authPage, 'login-incomplete', onStep);
      throw new Error('Login did not complete. It may require captcha, 2FA, or updated selectors.');
    }

    onStep(`Hydrating session coverage for games: ${games.join(', ')}`);
    storageState = await hydrateAccountSession({
      context,
      page: authPage,
      games,
      onStep,
    });

    if (!hasHoYoLabCookies(storageState)) {
      throw new Error('HoYoLab cookies were not captured. Open hoyolab.com in the same browser session, confirm you are signed in, and try reconnecting again.');
    }

    return storageState;
  } finally {
    await browser.close();
  }
}

function touchRemoteBrowserSession(session) {
  session.lastActiveAt = nowMs();
  return session;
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

  const game = getRedeemGame(request.game);
  const loginUrl = game.loginUrl || game.redeemUrl;
  await page.goto(loginUrl, {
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

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Удалённое подключение браузера</title>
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
    .input-mode { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .input-mode button.active { background: #4f46e5; border-color: #4f46e5; }
    .input-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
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
        <h1>Удалённое подключение браузера</h1>
        <button class="success save-inline" id="save-btn" type="button">Сохранить сессию</button>
      </div>
      <p>Открой официальный HoYoLab в удалённом браузере, войди в аккаунт вручную, пройди капчу и только после этого сохрани сессию.</p>
      <div class="meta">
        <div><strong>Пользователь:</strong> ${escapeHtml(request.userTag)}</div>
        <div><strong>Игры:</strong> ${escapeHtml(gameLabels.join(', '))}</div>
        <div><strong>Сервер:</strong> ${escapeHtml(request.server || 'Не выбран')}</div>
      </div>
      <div class="viewport-shell" id="viewport-shell">
        <div class="placeholder" id="placeholder">Нажми <strong>Запустить удалённый браузер</strong>, чтобы открыть страницу входа.</div>
        <img id="viewport" alt="Удалённый браузер" hidden />
        <div class="input-modal" id="input-modal" hidden>
          <div class="input-card">
            <div>
              <h3 id="input-modal-title">Ввод текста</h3>
              <p id="input-modal-hint">Введи текст в выбранное поле удалённого браузера.</p>
            </div>
            <div class="input-mode">
              <button class="active" id="modal-text-btn" type="button">Текст</button>
              <button id="modal-password-btn" type="button">Пароль</button>
            </div>
            <input id="modal-input" type="text" autocomplete="off" />
            <div class="input-actions">
              <button id="modal-cancel-btn" type="button">Отмена</button>
              <button class="primary" id="modal-submit-btn" type="button">Ввести</button>
            </div>
          </div>
        </div>
      </div>
    </section>
    <aside class="sidebar">
      <h2>Управление</h2>
      <div class="grid">
        <button class="primary" id="start-btn" type="button">Запустить удалённый браузер</button>
        <button id="refresh-btn" type="button">Обновить экран</button>
        <button id="open-input-btn" type="button">Открыть окно ввода</button>
        <div class="row">
          <button id="back-btn" type="button">Назад</button>
          <button id="reload-btn" type="button">Перезагрузить</button>
        </div>
        <div class="row">
          <button id="scroll-up-btn" type="button">Прокрутить вверх</button>
          <button id="scroll-down-btn" type="button">Прокрутить вниз</button>
        </div>
        <div class="row3">
          <button id="tab-btn" type="button">Tab</button>
          <button id="enter-btn" type="button">Enter</button>
          <button id="backspace-btn" type="button">Backspace</button>
        </div>
        <div class="small">
          <strong>Последовательность действий:</strong>
          <ol class="tips">
            <li>Нажми <strong>Запустить удалённый браузер</strong>.</li>
            <li>Если открылся экран наград, нажми на область вроде <strong>Day 1</strong> или на кнопку входа, чтобы появилось окно авторизации.</li>
            <li>Нажми на поле логина или пароля на скриншоте, чтобы поставить курсор в нужное место.</li>
            <li>После этого нажми <strong>Открыть окно ввода</strong> и введи текст в появившемся окне.</li>
            <li>Если вводишь пароль, переключи режим окна на <strong>Пароль</strong>, чтобы текст скрывался звёздочками.</li>
            <li>Если появилась слайдер-капча, чтобы двинуть слайдер, нажми ПКМ по слайдеру и затем ЛКМ по месту, куда хочешь подвинуть слайдер.</li>
            <li>После успешного входа нажми <strong>Сохранить сессию</strong>.</li>
          </ol>
        </div>
        <div class="small">
          <strong>Подсказки:</strong>
          <ul class="tips">
            <li>Окно ввода можно открыть в любой момент кнопкой <strong>Открыть окно ввода</strong>, даже если popup после клика не появился сам.</li>
            <li>Если после клика курсор, похоже, не попал в поле, попробуй нажать точнее и затем открой окно ввода вручную.</li>
            <li>Кнопки <strong>Tab</strong>, <strong>Enter</strong> и <strong>Backspace</strong> помогают, если элементы на странице плохо ловят клик.</li>
            <li>Если окно авторизации не помещается, используй прокрутку.</li>
            <li>Сохранять сессию нужно только после того, как видно, что ты уже вошёл в HoYoLab.</li>
          </ul>
        </div>
        <div class="status" id="status">Ожидание запуска.</div>
      </div>
    </aside>
  </div>
  <script>
    const token = ${JSON.stringify(request.token)};
    const dragThresholdPx = ${JSON.stringify(REMOTE_DRAG_THRESHOLD_PX)};
    const viewport = document.getElementById('viewport');
    const placeholder = document.getElementById('placeholder');
    const statusNode = document.getElementById('status');
    const inputModal = document.getElementById('input-modal');
    const modalInput = document.getElementById('modal-input');
    const modalTitle = document.getElementById('input-modal-title');
    const modalHint = document.getElementById('input-modal-hint');
    const modalTextBtn = document.getElementById('modal-text-btn');
    const modalPasswordBtn = document.getElementById('modal-password-btn');
    let viewportSize = { width: 1280, height: 900 };
    let pollTimer = null;
    let refreshInFlight = false;
    let pointerStart = null;
    let pointerLast = null;
    let dragGestureActive = false;
    let dragStartInFlight = null;
    let dragMoveInFlight = null;
    let pendingDragPoint = null;
    let pendingFieldType = 'text';
    let ignoreNextViewportClick = false;

    function setStatus(message) {
      statusNode.textContent = message;
    }

    function hideInputModal() {
      inputModal.hidden = true;
      modalInput.value = '';
      setInputMode('text');
    }

    function setInputMode(mode) {
      pendingFieldType = mode === 'password' ? 'password' : 'text';
      modalTitle.textContent = pendingFieldType === 'password' ? 'Ввод пароля' : 'Ввод текста';
      modalHint.textContent = pendingFieldType === 'password'
        ? 'Ввод скрыт звёздочками и будет отправлен в выбранное поле пароля.'
        : 'Текст будет введён в текущее активное поле удалённого браузера.';
      modalInput.type = pendingFieldType;
      modalTextBtn.classList.toggle('active', pendingFieldType === 'text');
      modalPasswordBtn.classList.toggle('active', pendingFieldType === 'password');
    }

    function showInputModal(fieldInfo = {}) {
      setInputMode(fieldInfo.type === 'password' ? 'password' : pendingFieldType);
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

    async function refreshState() {
      if (refreshInFlight) {
        return;
      }

      refreshInFlight = true;
      const state = await api('/redeem/remote/' + token + '/state');
      try {
        viewportSize = {
          width: state.viewport?.width || 1280,
          height: state.viewport?.height || 900,
        };
        if (state.started) {
          placeholder.hidden = true;
          viewport.hidden = false;
          viewport.src = '/redeem/remote/' + token + '/screenshot?ts=' + Date.now();
        }
        setStatus('Статус: ' + (state.started ? 'активен' : 'ожидание') + '\\nURL: ' + (state.url || 'не загружен') + '\\nЗаголовок: ' + (state.title || 'неизвестно'));
      } finally {
        refreshInFlight = false;
      }
    }

    async function startSession() {
      setStatus('Запускаю удалённый браузер...');
      await api('/redeem/remote/' + token + '/start', { method: 'POST' });
      await refreshState();
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          refreshState().catch((error) => setStatus(error.message));
        }, 1500);
      }
    }

    async function postAction(action, payload = {}) {
      return api('/redeem/remote/' + token + '/action', {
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
      return postAction('click', { x, y }).then((result) => {
        const hitField = result?.hitField || {};
        const focusedField = result?.focusedField || {};
        const shouldOpenModal = Boolean(hitField.editable || focusedField.editable);

        if (shouldOpenModal) {
          showInputModal(focusedField.editable ? focusedField : hitField);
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
      showInputModal({ type: pendingFieldType });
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
      setInputMode('text');
      modalInput.focus();
    });
    modalPasswordBtn.addEventListener('click', () => {
      setInputMode('password');
      modalInput.focus();
    });
    document.getElementById('modal-submit-btn').addEventListener('click', () => {
      const text = modalInput.value;
      if (!text) {
        setStatus('Сначала введи текст.');
        return;
      }
      runAction('type', { text }).then(() => {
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
    document.getElementById('save-btn').addEventListener('click', async () => {
      try {
        setStatus('Сохраняю сессию...');
        const result = await api('/redeem/remote/' + token + '/finalize', { method: 'POST' });
        setStatus(result.message || 'Session saved.');
      } catch (error) {
        setStatus(error.message);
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

      ensureDragStarted(pointerStart)
        .then(() => queueDragMove(pointerLast))
        .catch((error) => setStatus(error.message));
    });
    viewport.addEventListener('pointerup', (event) => {
      if (!pointerStart) {
        return;
      }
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
      }).then(() => {
        return queueDragMove({ x: endX, y: endY });
      }).then(() => {
        return dragMoveInFlight || Promise.resolve();
      }).then(() => {
        return runAction('dragend', {
          x: endX,
          y: endY,
        });
      }).catch((error) => setStatus(error.message))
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

function renderConnectPage({ request, errorMessage = '', successMessage = '' }) {
  const game = getRedeemGame(request.game);
  const gameLabels = (request.games || [request.game]).map((gameKey) => {
    try {
      return getRedeemGame(gameKey).label;
    } catch {
      return gameKey;
    }
  });
  const title = successMessage ? 'Account Connected' : 'Connect Redeem Account';
  const helperCommand = buildHelperCommand(request.token);
  const statusBlock = successMessage
    ? `<div class="status success">${escapeHtml(successMessage)}</div>`
    : errorMessage
      ? `<div class="status error">${escapeHtml(errorMessage)}</div>`
      : '';

  const formBlock = successMessage
    ? '<p class="hint">You can close this page and return to Discord.</p>'
    : `
      <div class="helper">
        <strong>Recommended:</strong> run the local helper so the user logs in directly in the browser and the encrypted cookies are uploaded automatically.
        <pre>${escapeHtml(helperCommand)}</pre>
      </div>
      <form method="post" id="connect-form">
        <label>HoYoLab login
          <input type="text" name="login" autocomplete="username" required />
        </label>
        <label>HoYoLab password
          <input type="password" name="password" autocomplete="current-password" required />
        </label>
        <button type="submit" id="connect-submit">Connect account</button>
      </form>
      <div id="connect-progress" class="status progress hidden">Connecting account... This can take up to a minute. Please do not close the page.</div>
      <p class="hint">Credentials are used only for this login attempt. The bot stores only encrypted session cookies for redeem and HoYoLab check-in.</p>
    `;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #10151f; color: #edf2f7; margin: 0; padding: 32px 16px; }
    .card { max-width: 520px; margin: 0 auto; background: #18202d; border: 1px solid #263244; border-radius: 18px; padding: 24px; box-shadow: 0 18px 50px rgba(0,0,0,.25); }
    h1 { margin: 0 0 8px; font-size: 28px; }
    p { color: #b7c1d1; line-height: 1.5; }
    .meta { margin: 18px 0 22px; padding: 14px 16px; border-radius: 12px; background: #111823; }
    .meta strong { color: #fff; }
    label { display: block; margin-bottom: 14px; font-weight: 600; }
    input { width: 100%; box-sizing: border-box; margin-top: 8px; padding: 12px 14px; border-radius: 10px; border: 1px solid #334155; background: #0f1724; color: #edf2f7; }
    button { width: 100%; margin-top: 8px; padding: 13px 16px; border: 0; border-radius: 12px; background: #4f46e5; color: #fff; font-weight: 700; cursor: pointer; }
    .status { margin: 0 0 18px; padding: 12px 14px; border-radius: 12px; }
    .status.error { background: rgba(239,68,68,.15); color: #fecaca; }
    .status.success { background: rgba(34,197,94,.15); color: #bbf7d0; }
    .status.progress { background: rgba(79,70,229,.16); color: #c7d2fe; }
    .helper { margin: 0 0 18px; padding: 12px 14px; border-radius: 12px; background: #111823; color: #dbe7ff; }
    .helper pre { margin: 10px 0 0; white-space: pre-wrap; word-break: break-word; }
    .hidden { display: none; }
    .hint { font-size: 14px; }
    button[disabled] { opacity: .7; cursor: wait; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>Use this page to connect your HoYoLab session for automatic promo code redemption and HoYoLab daily check-in.</p>
      <div class="meta">
        <div><strong>Discord user:</strong> ${escapeHtml(request.userTag)}</div>
        <div><strong>Games:</strong> ${escapeHtml(gameLabels.join(', '))}</div>
        <div><strong>Login page:</strong> ${escapeHtml(game.label)}</div>
        <div><strong>Server:</strong> ${escapeHtml(request.server || 'Not set')}</div>
    </div>
    ${statusBlock}
    ${formBlock}
  </div>
  <script>
    const form = document.getElementById('connect-form');
    const submit = document.getElementById('connect-submit');
    const progress = document.getElementById('connect-progress');

    if (form && submit && progress) {
      form.addEventListener('submit', () => {
        submit.disabled = true;
        submit.textContent = 'Connecting...';
        progress.classList.remove('hidden');
      });
    }
  </script>
</body>
</html>`;
}

export function registerRedeemConnectRoutes(app) {
  app.get('/redeem/helper/windows', (req, res) => {
    const bundlePath = path.join(process.cwd(), 'dist', 'redeem-helper', 'redeem-helper-windows.zip');

    if (!existsSync(bundlePath)) {
      res.status(404).send('Redeem helper bundle was not found on the server.');
      return;
    }

    res.download(bundlePath, 'redeem-helper-windows.zip');
  });

  app.get('/redeem/connect/:token', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).send('This connect link is invalid or expired.');
      return;
    }

    res.send(renderConnectPage({ request }));
  });

  app.post('/redeem/connect/:token', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).send('This connect link is invalid or expired.');
      return;
    }

    if (request.status === 'processing') {
      res.status(409).send('This connect request is already being processed.');
      return;
    }

    const login = String(req.body?.login || '').trim();
    const password = String(req.body?.password || '');
    if (!login || !password) {
      res.status(400).send(renderConnectPage({ request, errorMessage: 'Login and password are required.' }));
      return;
    }

    await mutateConnectRequest(req.params.token, (draft) => {
      draft.status = 'processing';
    });
    logToFile(`Redeem connect started for ${getConnectActorLabel(request)}: ${request.accountAlias} (${request.game})`).catch(() => {});

    try {
      const storageState = await loginWithCredentials({
        gameKey: request.game,
        games: request.games,
        login,
        password,
        onStep: (message) => {
          logToFile(`Redeem connect step for ${getConnectActorLabel(request)}: ${message}`).catch(() => {});
        },
      });

      await upsertRedeemerAccount({
        accountId: request.accountId,
        ownerUserId: request.validationAccount ? '' : request.userId,
        ownerUserTag: request.validationAccount ? '' : request.userTag,
        label: request.accountAlias,
        games: request.games,
        server: request.server,
        storageState,
      });

      await mutateConnectRequest(req.params.token, (draft) => {
        draft.usedAt = nowMs();
        draft.status = 'completed';
      });
      logToFile(`Redeem account connected for ${getConnectActorLabel(request)}: ${request.accountAlias} (${request.game})`).catch(() => {});
      res.send(renderConnectPage({
        request: {
          ...request,
          usedAt: nowMs(),
          status: 'completed',
        },
        successMessage: 'Account connected successfully. The encrypted session has been saved.',
      }));
    } catch (error) {
      await mutateConnectRequest(req.params.token, (draft) => {
        draft.status = 'pending';
      });
      logToFile(`Redeem connect failed for ${getConnectActorLabel(request)}: ${error.message}`, 'ERROR').catch(() => {});
      res.status(500).send(renderConnectPage({
        request,
        errorMessage: error.message,
      }));
    }
  });

  app.get('/redeem/connect/:token/bootstrap', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: 'This connect link is invalid or expired.' });
      return;
    }

    res.json(buildConnectBootstrap(request));
  });

  app.post('/redeem/connect/:token/upload', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: 'This connect link is invalid or expired.' });
      return;
    }

    if (request.status === 'completed') {
      res.json({
        ok: true,
        message: 'Encrypted session had already been uploaded successfully.',
      });
      return;
    }

    if (request.status === 'processing') {
      res.status(409).json({ error: 'This connect request is already being processed.' });
      return;
    }

    const encryptedPayload = typeof req.body?.payload === 'string' ? req.body.payload : '';
    if (!encryptedPayload) {
      res.status(400).json({ error: 'Encrypted payload is required.' });
      return;
    }

    await mutateConnectRequest(req.params.token, (draft) => {
      draft.status = 'processing';
    });

    try {
      const decryptedPayload = decryptTransportPayload(encryptedPayload);
      const storageState = decryptedPayload?.storageState;
      if (!storageState || !Array.isArray(storageState.cookies)) {
        throw new Error('Uploaded payload does not contain a valid storage state.');
      }

      await upsertRedeemerAccount({
        accountId: request.accountId,
        ownerUserId: request.validationAccount ? '' : request.userId,
        ownerUserTag: request.validationAccount ? '' : request.userTag,
        label: request.accountAlias,
        games: request.games,
        server: request.server,
        storageState,
      });

      await mutateConnectRequest(req.params.token, (draft) => {
        draft.usedAt = nowMs();
        draft.status = 'completed';
      });
      logToFile(`Redeem helper upload completed for ${getConnectActorLabel(request)}: ${request.accountAlias} (${request.games.join(',')})`).catch(() => {});
      res.json({
        ok: true,
        message: 'Encrypted session uploaded successfully.',
      });
    } catch (error) {
      await mutateConnectRequest(req.params.token, (draft) => {
        draft.status = 'pending';
      });
      logToFile(`Redeem helper upload failed for ${getConnectActorLabel(request)}: ${error.message}`, 'ERROR').catch(() => {});
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/redeem/remote/:token', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).send('Эта ссылка удалённого подключения недействительна или уже истекла.');
      return;
    }

    res.send(renderRemoteConnectPage({ request }));
  });

  app.post('/redeem/remote/:token/start', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: 'Эта ссылка удалённого подключения недействительна или уже истекла.' });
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

  app.get('/redeem/remote/:token/state', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: 'Эта ссылка удалённого подключения недействительна или уже истекла.' });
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

  app.get('/redeem/remote/:token/screenshot', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).send('Эта ссылка удалённого подключения недействительна или уже истекла.');
      return;
    }

    const session = remoteBrowserSessions.get(req.params.token);
    const page = getRemoteBrowserPage(session);
    if (!page) {
      res.status(409).send('Удалённая браузерная сессия ещё не запущена.');
      return;
    }

    try {
      touchRemoteBrowserSession(session);
      const screenshot = await page.screenshot({
        type: 'jpeg',
        quality: 60,
      });
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(screenshot);
    } catch (error) {
      res.status(500).send(error.message);
    }
  });

  app.post('/redeem/remote/:token/action', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: 'Эта ссылка удалённого подключения недействительна или уже истекла.' });
      return;
    }

    const session = remoteBrowserSessions.get(req.params.token);
    const page = getRemoteBrowserPage(session);
    if (!page) {
      res.status(409).json({ error: 'Удалённая браузерная сессия ещё не запущена.' });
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
          res.status(400).json({ error: 'Неподдерживаемое действие.' });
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

  app.post('/redeem/remote/:token/finalize', async (req, res) => {
    const request = await getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).json({ error: 'Эта ссылка удалённого подключения недействительна или уже истекла.' });
      return;
    }

    const session = remoteBrowserSessions.get(req.params.token);
    const page = getRemoteBrowserPage(session);
    if (!session || !page) {
      res.status(409).json({ error: 'Удалённая браузерная сессия ещё не запущена.' });
      return;
    }

    await mutateConnectRequest(req.params.token, (draft) => {
      draft.status = 'processing';
    });

    try {
      const storageState = await hydrateAccountSession({
        context: session.context,
        page,
        games: request.games,
        onStep: (message) => {
          logToFile(`Remote browser hydration for ${getConnectActorLabel(request)}: ${message}`).catch(() => {});
        },
      });

      if (!hasHoYoLabCookies(storageState)) {
        throw new Error('HoYoLab cookies were not found in the remote browser session yet.');
      }

      await upsertRedeemerAccount({
        accountId: request.accountId,
        ownerUserId: request.validationAccount ? '' : request.userId,
        ownerUserTag: request.validationAccount ? '' : request.userTag,
        label: request.accountAlias,
        games: request.games,
        server: request.server,
        storageState,
      });

      await mutateConnectRequest(req.params.token, (draft) => {
        draft.usedAt = nowMs();
        draft.status = 'completed';
      });
      await closeRemoteBrowserSession(req.params.token);
      logToFile(`Remote browser connect completed for ${getConnectActorLabel(request)}: ${request.accountAlias} (${request.games.join(',')})`).catch(() => {});
      res.json({
        ok: true,
        message: 'Сессия успешно сохранена. Эту страницу можно закрыть и вернуться в Discord.',
      });
    } catch (error) {
      await mutateConnectRequest(req.params.token, (draft) => {
        draft.status = 'pending';
      });
      logToFile(`Remote browser connect failed for ${getConnectActorLabel(request)}: ${error.message}`, 'ERROR').catch(() => {});
      res.status(500).json({ error: error.message });
    }
  });
}

export function buildRedeemConnectUrl(token) {
  return `${webConfig.publicBaseUrl.replace(/\/+$/u, '')}/redeem/connect/${token}`;
}

export function buildRedeemRemoteConnectUrl(token) {
  return `${webConfig.publicBaseUrl.replace(/\/+$/u, '')}/redeem/remote/${token}`;
}
