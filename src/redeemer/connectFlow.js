import crypto from 'node:crypto';
import { webConfig } from '../config.js';
import { logToFile } from '../logger.js';
import { upsertRedeemerAccount } from './accountStore.js';
import { getRedeemGame } from './constants.js';
import { loadPlaywright } from './playwrightLoader.js';

const pendingConnectRequests = new Map();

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

function cleanupExpiredConnectRequests() {
  const now = nowMs();
  for (const [token, request] of pendingConnectRequests.entries()) {
    if (request.expiresAt <= now || request.usedAt) {
      pendingConnectRequests.delete(token);
    }
  }
}

export function createRedeemConnectRequest({
  userId,
  userTag,
  accountAlias,
  game,
}) {
  cleanupExpiredConnectRequests();
  const token = crypto.randomBytes(24).toString('hex');
  const accountId = buildOwnedAccountId(userId, accountAlias);
  const request = {
    token,
    userId,
    userTag,
    accountAlias,
    accountId,
    game,
    createdAt: nowMs(),
    expiresAt: nowMs() + webConfig.redeemConnectTtlMs,
    usedAt: 0,
    status: 'pending',
  };

  pendingConnectRequests.set(token, request);
  return request;
}

function getConnectRequest(token) {
  cleanupExpiredConnectRequests();
  const request = pendingConnectRequests.get(token);
  if (!request || request.expiresAt <= nowMs()) {
    return null;
  }

  return request;
}

async function tryClickFirstVisible(page, selectors) {
  const contexts = [page, ...page.frames()];

  for (const context of contexts) {
    for (const selector of selectors) {
      const locator = context.locator(selector).first();
      if (await locator.count() > 0 && await locator.isVisible().catch(() => false)) {
        await locator.click({ timeout: 5_000 }).catch(() => {});
        return true;
      }
    }
  }

  return false;
}

async function fillFirstVisible(page, selectors, value) {
  const contexts = [page, ...page.frames()];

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

async function waitForLoginForm(page, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  const selectors = [
    'input[type="password"]:not([disabled]):not([readonly])',
    'input[autocomplete="current-password"]:not([disabled]):not([readonly])',
    'input[type="email"]:not([disabled]):not([readonly])',
    'input[autocomplete="username"]:not([disabled]):not([readonly])',
  ];

  while (Date.now() < deadline) {
    const contexts = [page, ...page.frames()];

    for (const context of contexts) {
      for (const selector of selectors) {
        const locator = context.locator(selector).first();
        const visible = await locator.isVisible().catch(() => false);
        const enabled = await locator.isEnabled().catch(() => false);

        if (await locator.count() > 0 && visible && enabled) {
          return true;
        }
      }
    }

    await page.waitForTimeout(300);
  }

  return false;
}

async function loginWithCredentials({
  gameKey,
  login,
  password,
  onStep = () => {},
}) {
  const game = getRedeemGame(gameKey);
  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    onStep(`Opening redeem page: ${game.redeemUrl}`);

    await page.goto(game.redeemUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60_000,
    });
    onStep(`Redeem page loaded. Title: ${await page.title().catch(() => 'unknown')}`);

    await page.waitForTimeout(1_500);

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
    onStep(`Login trigger clicked: ${clickedLogin}`);

    const loginFormVisible = await waitForLoginForm(page);
    onStep(`Login form visible after trigger: ${loginFormVisible} | frames=${page.frames().length}`);
    await page.waitForTimeout(1_000);

    const emailFilled = await fillFirstVisible(page, [
      'input[type="email"]:not([disabled]):not([readonly])',
      'input[name*="email" i]:not([disabled]):not([readonly])',
      'input[name*="account" i]:not([disabled]):not([readonly])',
      'input[autocomplete="username"]:not([disabled]):not([readonly])',
      'input[placeholder*="mail" i]:not([disabled]):not([readonly])',
      'input[placeholder*="email" i]:not([disabled]):not([readonly])',
      'input[placeholder*="account" i]:not([disabled]):not([readonly])',
      'input[id*="account" i]:not([disabled]):not([readonly])',
    ], login);
    onStep(`Login field filled: ${emailFilled}`);

    const passwordFilled = await fillFirstVisible(page, [
      'input[type="password"]:not([disabled]):not([readonly])',
      'input[name*="password" i]:not([disabled]):not([readonly])',
      'input[autocomplete="current-password"]:not([disabled]):not([readonly])',
      'input[placeholder*="password" i]:not([disabled]):not([readonly])',
    ], password);
    onStep(`Password field filled: ${passwordFilled}`);

    if (!emailFilled || !passwordFilled) {
      throw new Error('Login form was not detected. The page layout may have changed.');
    }

    const submitClicked = await tryClickFirstVisible(page, [
      'button[type="submit"]',
      'button:has-text("Log In")',
      'button:has-text("Login")',
      'button:has-text("Sign In")',
      'button:has-text("Continue")',
      'text=/^log in$/i',
      'text=/^sign in$/i',
    ]);
    onStep(`Login submit clicked: ${submitClicked}`);

    if (!submitClicked) {
      throw new Error('Login submit button was not detected.');
    }

    await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(4_000);
    onStep(`Post-login page title: ${await page.title().catch(() => 'unknown')}`);

    const storageState = await context.storageState();
    const hasSessionCookies = storageState.cookies.some((cookie) => (
      /hoyoverse|mihoyo|hoyo/iu.test(cookie.domain)
    ));
    const passwordFieldStillVisible = await page.locator('input[type="password"]').first().isVisible().catch(() => false);
    onStep(`Session cookies detected: ${hasSessionCookies} | password field visible: ${passwordFieldStillVisible}`);

    if (!hasSessionCookies || passwordFieldStillVisible) {
      throw new Error('Login did not complete. It may require captcha, 2FA, or updated selectors.');
    }

    return storageState;
  } finally {
    await browser.close();
  }
}

function renderConnectPage({ request, errorMessage = '', successMessage = '' }) {
  const game = getRedeemGame(request.game);
  const title = successMessage ? 'Account Connected' : 'Connect Redeem Account';
  const statusBlock = successMessage
    ? `<div class="status success">${escapeHtml(successMessage)}</div>`
    : errorMessage
      ? `<div class="status error">${escapeHtml(errorMessage)}</div>`
      : '';

  const formBlock = successMessage
    ? '<p class="hint">You can close this page and return to Discord.</p>'
    : `
      <form method="post" id="connect-form">
        <label>HoYoverse login
          <input type="text" name="login" autocomplete="username" required />
        </label>
        <label>HoYoverse password
          <input type="password" name="password" autocomplete="current-password" required />
        </label>
        <button type="submit" id="connect-submit">Connect account</button>
      </form>
      <div id="connect-progress" class="status progress hidden">Connecting account... This can take up to a minute. Please do not close the page.</div>
      <p class="hint">Credentials are used only for this login attempt. The bot stores only encrypted session cookies.</p>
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
    .hidden { display: none; }
    .hint { font-size: 14px; }
    button[disabled] { opacity: .7; cursor: wait; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>Use this page to connect your HoYoverse account for automatic promo code redemption.</p>
    <div class="meta">
      <div><strong>Discord user:</strong> ${escapeHtml(request.userTag)}</div>
      <div><strong>Account alias:</strong> ${escapeHtml(request.accountAlias)}</div>
      <div><strong>Game:</strong> ${escapeHtml(game.label)}</div>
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
  app.get('/redeem/connect/:token', (req, res) => {
    const request = getConnectRequest(req.params.token);
    if (!request) {
      res.status(410).send('This connect link is invalid or expired.');
      return;
    }

    res.send(renderConnectPage({ request }));
  });

  app.post('/redeem/connect/:token', async (req, res) => {
    const request = getConnectRequest(req.params.token);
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

    request.status = 'processing';
    logToFile(`Redeem connect started for ${request.userTag}: ${request.accountAlias} (${request.game})`).catch(() => {});

    try {
      const storageState = await loginWithCredentials({
        gameKey: request.game,
        login,
        password,
        onStep: (message) => {
          logToFile(`Redeem connect step for ${request.userTag}: ${message}`).catch(() => {});
        },
      });

      await upsertRedeemerAccount({
        accountId: request.accountId,
        ownerUserId: request.userId,
        ownerUserTag: request.userTag,
        label: request.accountAlias,
        games: [request.game],
        storageState,
      });

      request.usedAt = nowMs();
      request.status = 'completed';
      pendingConnectRequests.delete(request.token);
      logToFile(`Redeem account connected for ${request.userTag}: ${request.accountAlias} (${request.game})`).catch(() => {});
      res.send(renderConnectPage({
        request,
        successMessage: 'Account connected successfully. The encrypted session has been saved.',
      }));
    } catch (error) {
      request.status = 'pending';
      logToFile(`Redeem connect failed for ${request.userTag}: ${error.message}`, 'ERROR').catch(() => {});
      res.status(500).send(renderConnectPage({
        request,
        errorMessage: error.message,
      }));
    }
  });
}

export function buildRedeemConnectUrl(token) {
  return `${webConfig.publicBaseUrl.replace(/\/+$/u, '')}/redeem/connect/${token}`;
}
