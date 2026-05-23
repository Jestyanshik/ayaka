import 'dotenv/config';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import express from 'express';
import { DiscordBot } from './bot.js';
import { sendErrorReport } from './discordClient.js';
import { logViewerConfig, webConfig } from './config.js';
import { logToFile } from './logger.js';
import { registerLogViewerRoutes } from './logViewer.js';
import { registerRedeemConnectRoutes } from './redeemer/connectFlow.js';

const botName = process.env.BOT_NAME || 'Discord Bot';
const PORT = webConfig.port;
const WEB_AUTH_COOKIE = 'ayaka_web_auth';
const webSessions = new Map();

const originalEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const warningName = typeof warning === 'object' && warning ? warning.name : args[0];
  const warningMessage = typeof warning === 'string'
    ? warning
    : typeof warning === 'object' && warning
      ? warning.message
      : '';

  if (warningName === 'ExperimentalWarning' && /buffer\.File/u.test(String(warningMessage || ''))) {
    return;
  }

  return originalEmitWarning(warning, ...args);
};

process.title = `${botName} | PID: ${process.pid}`;

if (process.platform === 'win32') {
  const safeTitle = `${botName} | PID: ${process.pid}`.replace(/'/g, "''");
  try {
    exec(`powershell -command "$host.ui.RawUI.WindowTitle = '${safeTitle}'"`, (error) => {
      if (error) {
        console.warn(`Unable to update console title: ${error.message}`);
      }
    });
  } catch (error) {
    console.warn(`Unable to update console title: ${error.message}`);
  }
}

await logToFile([
  '==================================',
  `Starting ${botName}`,
  `PID: ${process.pid}`,
  `Time: ${new Date().toLocaleString()}`,
  '==================================',
].join('\n'));

try {
  new DiscordBot(process.env.DISCORD_TOKEN);

  process.on('exit', () => {
    console.log('Bot shut down cleanly.');
  });
} catch (error) {
  await logToFile(`Fatal startup error: ${error.stack || error.message}`, 'ERROR');
  process.exit(1);
}

const app = express();
app.use(express.urlencoded({ extended: false, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function parseCookies(req) {
  const header = String(req.headers.cookie || '');
  const cookies = {};

  for (const chunk of header.split(';')) {
    const [rawName, ...rest] = chunk.split('=');
    const name = String(rawName || '').trim();
    if (!name) {
      continue;
    }

    cookies[name] = decodeURIComponent(rest.join('=').trim());
  }

  return cookies;
}

function cleanupExpiredWebSessions() {
  const now = Date.now();
  for (const [token, expiresAt] of webSessions.entries()) {
    if (expiresAt <= now) {
      webSessions.delete(token);
    }
  }
}

function isAuthenticated(req) {
  if (!webConfig.uiPassword) {
    return true;
  }

  cleanupExpiredWebSessions();
  const token = parseCookies(req)[WEB_AUTH_COOKIE];
  if (!token) {
    return false;
  }

  const expiresAt = webSessions.get(token);
  if (!expiresAt || expiresAt <= Date.now()) {
    webSessions.delete(token);
    return false;
  }

  return true;
}

function requireWebAuth(req, res, next) {
  if (isAuthenticated(req)) {
    next();
    return;
  }

  res.redirect('/login');
}

function buildLoginPage(errorMessage = '') {
  const introText = '\u0412\u0432\u0435\u0434\u0438\u0442\u0435 \u043f\u0430\u0440\u043e\u043b\u044c \u0434\u043b\u044f \u0434\u043e\u0441\u0442\u0443\u043f\u0430 \u043a \u0432\u0435\u0431-\u0438\u043d\u0442\u0435\u0440\u0444\u0435\u0439\u0441\u0443.';
  const passwordLabel = '\u041f\u0430\u0440\u043e\u043b\u044c';
  const submitLabel = '\u0412\u043e\u0439\u0442\u0438';
  const errorBlock = errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : '';

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Ayaka Web Login</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0e1117; color: #eef2ff; display: grid; min-height: 100vh; place-items: center; padding: 20px; }
    .card { width: min(420px, 100%); background: #171c26; border: 1px solid rgba(255,255,255,.08); border-radius: 18px; padding: 24px; box-shadow: 0 20px 60px rgba(0,0,0,.35); }
    h1 { margin: 0 0 8px; font-size: 28px; }
    p { margin: 0 0 18px; color: #aeb9cd; }
    label { display: block; font-weight: 600; margin-bottom: 12px; }
    input { width: 100%; box-sizing: border-box; margin-top: 8px; padding: 12px 14px; border-radius: 12px; border: 1px solid rgba(255,255,255,.1); background: #0f141d; color: #eef2ff; }
    button { width: 100%; margin-top: 8px; padding: 12px 14px; border: 0; border-radius: 12px; background: #4f46e5; color: white; font-weight: 700; cursor: pointer; }
    .error { margin-bottom: 14px; padding: 10px 12px; border-radius: 12px; background: rgba(239,68,68,.12); color: #fecaca; }
  </style>
</head>
<body>
  <form class="card" method="post" action="/login">
    <h1>Ayaka Web</h1>
    <p>${introText}</p>
    ${errorBlock}
    <label>${passwordLabel}
      <input type="password" name="password" autocomplete="current-password" required>
    </label>
    <button type="submit">${submitLabel}</button>
  </form>
</body>
</html>`;
}

function buildHomePage() {
  const links = [
    {
      title: 'Log Viewer',
      href: logViewerConfig.path,
      description: '\u041f\u0440\u043e\u0441\u043c\u043e\u0442\u0440 \u043b\u043e\u0433\u043e\u0432 \u0441 \u043f\u043e\u0442\u043e\u043a\u0430\u043c\u0438 Main \u0438 Promo Redeem.',
    },
  ];

  const homeIntro = '\u0414\u043e\u043c\u0430\u0448\u043d\u044f\u044f \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0430 \u0432\u0435\u0431-\u0438\u043d\u0442\u0435\u0440\u0444\u0435\u0439\u0441\u0430 \u043d\u0430';
  const logoutLabel = '\u0412\u044b\u0439\u0442\u0438';
  const openLabel = '\u041e\u0442\u043a\u0440\u044b\u0442\u044c';
  const sectionTitle = '\u0427\u0442\u043e \u0434\u043e\u0441\u0442\u0443\u043f\u043d\u043e \u043d\u0430 \u044d\u0442\u043e\u043c \u0434\u043e\u043c\u0435\u043d\u0435';
  const rootLine = '\u044d\u0442\u0430 \u0441\u0442\u0430\u0440\u0442\u043e\u0432\u0430\u044f \u0441\u0442\u0440\u0430\u043d\u0438\u0446\u0430 \u0441\u043e \u0441\u0441\u044b\u043b\u043a\u0430\u043c\u0438.';
  const logsLine = '\u043f\u0440\u043e\u0441\u043c\u043e\u0442\u0440 \u043b\u043e\u0433\u043e\u0432.';
  const redeemLine = '\u043e\u0434\u043d\u043e\u0440\u0430\u0437\u043e\u0432\u044b\u0435 \u0441\u0441\u044b\u043b\u043a\u0438 \u043d\u0430 \u0443\u0434\u0430\u043b\u0435\u043d\u043d\u043e\u0435 \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u0435, \u043a\u043e\u0442\u043e\u0440\u044b\u0435 \u0431\u043e\u0442 \u0432\u044b\u0434\u0430\u0435\u0442 \u043e\u0442\u0434\u0435\u043b\u044c\u043d\u043e \u0432 Discord.';
  const linksHtml = links.map((link) => `
        <article class="card">
          <h2>${escapeHtml(link.title)}</h2>
          <p>${escapeHtml(link.description)}</p>
          <a class="button" href="${escapeHtml(link.href)}">${openLabel}</a>
        </article>
      `).join('');

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Ayaka Web</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; color: #edf2ff; background:
      radial-gradient(circle at top, rgba(79,70,229,.22), transparent 32%),
      linear-gradient(180deg, #0d1016 0%, #111827 100%); min-height: 100vh; }
    .wrap { width: min(1080px, calc(100vw - 32px)); margin: 24px auto 40px; }
    .topbar, .card { background: rgba(23,28,38,.92); border: 1px solid rgba(255,255,255,.08); border-radius: 20px; backdrop-filter: blur(16px); box-shadow: 0 16px 50px rgba(0,0,0,.28); }
    .topbar { padding: 20px 22px; display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 30px; }
    p { color: #b7c1d1; }
    .grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
    .card { padding: 18px; }
    .card h2 { margin: 0 0 8px; font-size: 20px; }
    .card p { margin: 0 0 14px; min-height: 48px; }
    a.button, button { display: inline-block; text-decoration: none; border: 0; border-radius: 12px; padding: 11px 14px; background: #4f46e5; color: white; font-weight: 700; cursor: pointer; }
    .meta { margin-top: 18px; padding: 16px 18px; background: rgba(255,255,255,.03); border-radius: 16px; }
    form { margin: 0; }
    code { color: #dbe7ff; }
  </style>
</head>
<body>
  <div class="wrap">
    <section class="topbar">
      <div>
        <h1>Ayaka Web</h1>
        <p>${homeIntro} ${escapeHtml(webConfig.publicBaseUrl)}.</p>
      </div>
      <form method="post" action="/logout">
        <button type="submit">${logoutLabel}</button>
      </form>
    </section>

    <section class="grid">
      ${linksHtml}
    </section>

    <section class="card meta">
      <h2>${sectionTitle}</h2>
      <p><code>/</code> - ${rootLine}</p>
      <p><code>${escapeHtml(logViewerConfig.path)}</code> - ${logsLine}</p>
      <p><code>/redeem/connect/&lt;token&gt;</code> - ${redeemLine}</p>
    </section>
  </div>
</body>
</html>`;
}

app.get('/login', (req, res) => {
  if (isAuthenticated(req)) {
    res.redirect('/');
    return;
  }

  res.type('html').send(buildLoginPage());
});

app.post('/login', (req, res) => {
  if (!webConfig.uiPassword) {
    res.redirect('/');
    return;
  }

  const password = String(req.body?.password || '');
  if (password !== webConfig.uiPassword) {
    res.status(401).type('html').send(buildLoginPage('\u041d\u0435\u0432\u0435\u0440\u043d\u044b\u0439 \u043f\u0430\u0440\u043e\u043b\u044c.'));
    return;
  }

  cleanupExpiredWebSessions();
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + (webConfig.uiSessionTtlSeconds * 1000);
  webSessions.set(token, expiresAt);

  res.setHeader('Set-Cookie', `${WEB_AUTH_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${webConfig.uiSessionTtlSeconds}`);
  res.redirect('/');
});

app.post('/logout', (req, res) => {
  const token = parseCookies(req)[WEB_AUTH_COOKIE];
  if (token) {
    webSessions.delete(token);
  }

  res.setHeader('Set-Cookie', `${WEB_AUTH_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
  res.redirect('/login');
});

app.use((req, res, next) => {
  if (req.path === '/login' || req.path === '/logout') {
    next();
    return;
  }

  if (req.path === '/' || req.path.startsWith(logViewerConfig.path)) {
    requireWebAuth(req, res, next);
    return;
  }

  next();
});

registerLogViewerRoutes(app);
registerRedeemConnectRoutes(app);

app.get('/', (_req, res) => {
  res.type('html').send(buildHomePage());
});

app.use((error, _req, res, _next) => {
  logToFile(`Web server error: ${error.stack || error.message}`, 'ERROR').catch(() => {});
  sendErrorReport(`Web server error: ${error.stack || error.message}`, {
    title: 'Web server error',
    fileName: 'web-server-error.txt',
  }).catch(() => {});
  res.status(500).send('Internal server error');
});

app.listen(PORT, () => {
  const viewerHint = logViewerConfig.enabled ? ` | log viewer: ${logViewerConfig.path}` : '';
  logToFile(`Web server started on port ${PORT}${viewerHint}`).catch(() => {});
});

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
  logToFile(`Unhandled rejection: ${message}`, 'ERROR').catch(() => {});
  sendErrorReport(`Unhandled rejection: ${message}`, {
    title: 'Unhandled rejection',
    fileName: 'unhandled-rejection.txt',
  }).catch(() => {});
});

process.on('uncaughtException', (error) => {
  logToFile(`Uncaught exception: ${error.stack || error.message}`, 'ERROR').catch(() => {});
  sendErrorReport(`Uncaught exception: ${error.stack || error.message}`, {
    title: 'Uncaught exception',
    fileName: 'uncaught-exception.txt',
  }).catch(() => {});
});
