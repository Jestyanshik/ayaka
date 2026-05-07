import { logViewerConfig, webConfig } from './config.js';
import {
  readAllLogs,
  readRecentLogs,
  subscribeToLogs,
  subscribeToPromoLogs,
} from './logger.js';
import { files } from './config.js';

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderServerEntry(entry) {
  const level = entry.level || 'INFO';
  const channel = entry.channel || 'main';
  const isRequest = String(entry.message || '').includes('USER_ACTION');
  const message = String(entry.message || '');

  return `<article class="entry ${escapeHtml(level)}${isRequest ? ' request' : ''}">
      <div class="meta">
        <span class="badge">${escapeHtml(entry.timestamp || '--.--.---- --:--:--')}</span>
        <span class="badge level-${escapeHtml(level)}">${escapeHtml(level)}</span>
        <span class="badge channel-${escapeHtml(channel)}">${escapeHtml(channel)}</span>
      </div>
      <pre class="msg${message.includes('\n') ? ' stack' : ''}">${escapeHtml(message)}</pre>
    </article>`;
}

function serializeForScript(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

function buildViewerHtml(basePath, {
  initialEntries = [],
  initialStatus = 'connecting',
  initialMessage = '',
} = {}) {
  const recentApi = `${basePath}/api/recent`;
  const streamUrlBase = `${basePath}/stream`;
  const initialLogHtml = initialEntries.length > 0
    ? initialEntries.map(renderServerEntry).join('')
    : `<div class="empty">${escapeHtml(initialMessage || 'Loading logs...')}</div>`;
  const initialEntriesJson = serializeForScript(initialEntries);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(logViewerConfig.title)}</title>
  <style>
    :root {
      --bg: #11151d;
      --panel: rgba(23,28,38,.92);
      --muted: #8c96a7;
      --text: #f3f5f8;
      --info: #59c3c3;
      --warn: #ffbf69;
      --error: #ff6b6b;
      --request: #4dabf7;
      --border: rgba(255,255,255,.08);
      --accent: #6c5ce7;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      background:
        radial-gradient(circle at top, rgba(108,92,231,.14), transparent 35%),
        linear-gradient(180deg, #0d1016 0%, var(--bg) 100%);
      color: var(--text);
      font: 14px/1.45 Consolas, "SFMono-Regular", Menlo, monospace;
    }
    .wrap {
      width: min(1200px, calc(100vw - 32px));
      margin: 16px auto 28px;
    }
    .toolbar, .log-panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 18px;
      backdrop-filter: blur(16px);
      box-shadow: 0 14px 40px rgba(0,0,0,.24);
    }
    .toolbar {
      position: sticky;
      top: 12px;
      z-index: 20;
      padding: 18px 20px;
      display: grid;
      gap: 14px;
      margin-bottom: 16px;
    }
    .title-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    h1 {
      margin: 0;
      font: 700 26px/1.1 system-ui, sans-serif;
      letter-spacing: -.02em;
    }
    .status {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: var(--muted);
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: #7f8ea3;
      box-shadow: 0 0 18px rgba(127,142,163,.6);
    }
    .dot.live { background: #44d17a; box-shadow: 0 0 18px rgba(68,209,122,.75); }
    .controls {
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
      align-items: center;
    }
    .tabs {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .tab {
      background: #202735;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 9px 14px;
      font: inherit;
      cursor: pointer;
    }
    .tab.active {
      border-color: rgba(108,92,231,.75);
      background: rgba(108,92,231,.16);
    }
    select, button {
      background: #202735;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 12px;
      font: inherit;
    }
    input[type="search"], input[type="datetime-local"] {
      background: #202735;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 12px;
      font: inherit;
    }
    button {
      cursor: pointer;
      transition: transform .12s ease, border-color .12s ease, background .12s ease;
    }
    button:hover {
      transform: translateY(-1px);
      border-color: rgba(108,92,231,.6);
      background: #252d3d;
    }
    .log-panel {
      padding: 12px;
      min-height: 70vh;
    }
    #log {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      display: grid;
      gap: 8px;
    }
    .entry {
      border-left: 4px solid #465062;
      background: rgba(255,255,255,.02);
      border-radius: 12px;
      padding: 10px 12px;
      display: grid;
      gap: 8px;
    }
    .entry.INFO { border-left-color: var(--info); }
    .entry.WARN { border-left-color: var(--warn); }
    .entry.ERROR { border-left-color: var(--error); }
    .entry.request { box-shadow: inset 0 0 0 1px rgba(77,171,247,.18); }
    .entry.request .meta::after {
      content: "  USER";
      color: var(--request);
      font-weight: 700;
      margin-left: 8px;
    }
    .meta {
      color: var(--muted);
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 12px;
      line-height: 1.2;
      background: rgba(255,255,255,.03);
      color: var(--text);
    }
    .badge.level-INFO { color: var(--info); }
    .badge.level-WARN { color: var(--warn); }
    .badge.level-ERROR { color: var(--error); }
    .badge.channel-main { color: var(--accent); }
    .badge.channel-promo { color: #7ee787; }
    .badge.channel-pm2-out { color: #4dabf7; }
    .badge.channel-pm2-error { color: #ff8787; }
    .msg {
      color: var(--text);
      white-space: pre-wrap;
      overflow-x: auto;
      padding: 10px 12px;
      margin: 0;
      border-radius: 10px;
      background: rgba(6, 10, 16, .48);
      border: 1px solid rgba(255,255,255,.05);
    }
    .msg.stack {
      font-size: 13px;
    }
    .empty {
      color: var(--muted);
      padding: 16px;
    }
    @media (max-width: 720px) {
      .wrap {
        width: min(100vw - 20px, 1200px);
      }
      .toolbar {
        top: 8px;
        padding: 14px;
      }
      .controls {
        gap: 8px;
      }
      select, button {
        width: 100%;
      }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <section class="toolbar">
      <div class="title-row">
        <h1>${escapeHtml(logViewerConfig.title)}</h1>
        <div class="status">
          <span id="dot" class="dot"></span>
          <span id="status-text">${escapeHtml(initialStatus)}</span>
        </div>
      </div>
      <div class="tabs">
        <button class="tab active" data-stream-tab="main">Main</button>
        <button class="tab" data-stream-tab="promo">Promo</button>
        <button class="tab" data-stream-tab="pm2">PM2</button>
      </div>
      <div class="controls">
        <select id="level">
          <option value="ALL">All levels</option>
          <option value="INFO">INFO</option>
          <option value="WARN">WARN</option>
          <option value="ERROR">ERROR</option>
        </select>
        <select id="request-filter">
          <option value="ALL">All entries</option>
          <option value="USER_ONLY">User requests</option>
          <option value="SYSTEM_ONLY">System only</option>
        </select>
        <select id="stream-filter">
          <option value="ALL">All streams</option>
          <option value="main">Main</option>
          <option value="promo">Promo Redeem</option>
          <option value="pm2">PM2</option>
        </select>
        <input id="search-query" type="search" placeholder="Search words...">
        <input id="date-from" type="datetime-local" title="From">
        <input id="date-to" type="datetime-local" title="To">
        <button id="to-top">Jump to top</button>
        <button id="clear">Clear screen</button>
        <button id="reload">Reload recent</button>
      </div>
    </section>
    <section class="log-panel">
      <div id="log">${initialLogHtml}</div>
    </section>
  </div>
  <script id="initial-entries-data" type="application/json">${initialEntriesJson}</script>
  <script>
    const logRoot = document.getElementById('log');
    const levelSelect = document.getElementById('level');
    const requestFilterSelect = document.getElementById('request-filter');
    const streamFilterSelect = document.getElementById('stream-filter');
    const tabButtons = Array.from(document.querySelectorAll('[data-stream-tab]'));
    const searchQueryInput = document.getElementById('search-query');
    const dateFromInput = document.getElementById('date-from');
    const dateToInput = document.getElementById('date-to');
    const dot = document.getElementById('dot');
    const statusText = document.getElementById('status-text');
    const token = new URLSearchParams(location.search).get('token') || '';
    const headers = token ? { 'x-log-token': token } : {};
    let allEntries = [];
    let source;
    let pm2PollTimer = null;
    let streamConnectTimer = null;

    function escapeHtmlClient(value) {
      return String(value || '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
    }

    function isUserRequest(entry) {
      return String(entry.message || '').includes('USER_ACTION');
    }

    function setStatus(text, live) {
      statusText.textContent = text;
      dot.classList.toggle('live', Boolean(live));
    }

    function stopPolling() {
      if (pm2PollTimer) {
        clearInterval(pm2PollTimer);
        pm2PollTimer = null;
      }
    }

    function closeStream() {
      if (streamConnectTimer) {
        clearTimeout(streamConnectTimer);
        streamConnectTimer = null;
      }

      if (source) {
        source.close();
        source = null;
      }
    }

    function startPolling(stream, status = 'polling logs') {
      stopPolling();
      closeStream();
      setStatus(status, false);
      pm2PollTimer = setInterval(() => {
        loadRecent({ silent: true }).catch((error) => {
          setStatus(error.message, false);
        });
      }, 5000);
    }

    function showViewerMessage(message) {
      logRoot.innerHTML = '<div class="empty">' + escapeHtmlClient(message) + '</div>';
    }

    function syncTabs() {
      const current = streamFilterSelect.value === 'ALL' ? 'main' : streamFilterSelect.value;
      for (const button of tabButtons) {
        button.classList.toggle('active', button.dataset.streamTab === current);
      }
    }

    function parseViewerDate(value) {
      if (!value) {
        return null;
      }

      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    function parseEntryDate(entry) {
      const match = String(entry.timestamp || '').match(/^(\\d{2})\\.(\\d{2})\\.(\\d{4})\\s+(\\d{2}):(\\d{2}):(\\d{2})$/);
      if (!match) {
        return null;
      }

      const [, dd, mm, yyyy, hh, mi, ss] = match;
      const parsed = new Date(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss));
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    function passesFilters(entry) {
      const level = entry.level || 'INFO';
      const requestFilter = requestFilterSelect.value;
      const streamFilter = streamFilterSelect.value;
      const query = String(searchQueryInput.value || '').trim().toLowerCase();
      const dateFrom = parseViewerDate(dateFromInput.value);
      const dateTo = parseViewerDate(dateToInput.value);
      const entryDate = parseEntryDate(entry);

      if (levelSelect.value !== 'ALL' && levelSelect.value !== level) {
        return false;
      }

      if (requestFilter === 'USER_ONLY' && !isUserRequest(entry)) {
        return false;
      }

      if (requestFilter === 'SYSTEM_ONLY' && isUserRequest(entry)) {
        return false;
      }

      if (streamFilter !== 'ALL' && (entry.channel || 'main') !== streamFilter) {
        return false;
      }

      if (query) {
        const haystack = [
          entry.timestamp || '',
          entry.level || '',
          entry.channel || 'main',
          entry.message || '',
        ].join(' ').toLowerCase();

        if (!haystack.includes(query)) {
          return false;
        }
      }

      if (dateFrom && (!entryDate || entryDate < dateFrom)) {
        return false;
      }

      if (dateTo && (!entryDate || entryDate > dateTo)) {
        return false;
      }

      return true;
    }

    function renderEntry(entry) {
      if (!passesFilters(entry)) {
        return null;
      }

      const level = entry.level || 'INFO';
      const channel = entry.channel || 'main';
      const isRequest = isUserRequest(entry);
      const message = String(entry.message || '');
      const node = document.createElement('article');
      node.className = 'entry ' + level + (isRequest ? ' request' : '');
      node.innerHTML =
        '<div class="meta">' +
          '<span class="badge">' + escapeHtmlClient(entry.timestamp || '--.--.---- --:--:--') + '</span>' +
          '<span class="badge level-' + escapeHtmlClient(level) + '">' + escapeHtmlClient(level) + '</span>' +
          '<span class="badge channel-' + escapeHtmlClient(channel) + '">' + escapeHtmlClient(channel) + '</span>' +
        '</div>' +
        '<pre class="msg"></pre>';
      const msgNode = node.querySelector('.msg');
      msgNode.textContent = message;
      if (message.includes('\n')) {
        msgNode.classList.add('stack');
      }
      return node;
    }

    try {
      const initialEntriesNode = document.getElementById('initial-entries-data');
      const parsedInitialEntries = initialEntriesNode ? JSON.parse(initialEntriesNode.textContent || '[]') : [];
      if (Array.isArray(parsedInitialEntries) && parsedInitialEntries.length > 0) {
        allEntries = parsedInitialEntries;
      }
    } catch {}

    function paintEntries() {
      logRoot.innerHTML = '';
      const nodes = allEntries
        .filter(passesFilters)
        .map(renderEntry)
        .filter(Boolean);

      if (nodes.length === 0) {
        logRoot.innerHTML = '<div class="empty">No logs for this filter yet.</div>';
        return;
      }

      for (const node of nodes) {
        logRoot.appendChild(node);
      }
    }

    function replaceEntries(entries) {
      allEntries = [...entries].reverse();
      paintEntries();
    }

    function prependEntry(entry) {
      allEntries.unshift(entry);
      if (allEntries.length > 500) {
        allEntries = allEntries.slice(0, 500);
      }
      paintEntries();
    }

    async function loadRecent({ silent = false } = {}) {
      if (!silent) {
        setStatus('loading recent logs', false);
      }
      const stream = streamFilterSelect.value === 'ALL' ? 'all' : streamFilterSelect.value;
      const hasSearch = Boolean(String(searchQueryInput.value || '').trim() || dateFromInput.value || dateToInput.value);
      const recentUrl = hasSearch
        ? '${recentApi}?mode=all&stream=' + encodeURIComponent(stream)
        : '${recentApi}?stream=' + encodeURIComponent(stream);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      let response;

      try {
        response = await fetch(recentUrl, {
          headers,
          cache: 'no-store',
          signal: controller.signal,
        });
      } catch (error) {
        if (error?.name === 'AbortError') {
          throw new Error('Timed out while loading logs');
        }

        throw error;
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        throw new Error('Failed to load logs: ' + response.status);
      }

      const data = await response.json();
      replaceEntries(data.entries || []);
    }

    function connectStream() {
      stopPolling();
      closeStream();

      const stream = streamFilterSelect.value === 'ALL' ? 'all' : streamFilterSelect.value;
      if (stream === 'pm2') {
        startPolling(stream, 'polling pm2 logs');
        return null;
      }

      startPolling(stream, 'polling logs');

      const streamUrl = token
        ? '${streamUrlBase}?token=' + encodeURIComponent(token) + '&stream=' + encodeURIComponent(stream)
        : '${streamUrlBase}?stream=' + encodeURIComponent(stream);
      setStatus('starting live stream', false);
      source = new EventSource(streamUrl);
      streamConnectTimer = setTimeout(() => {
        startPolling(stream, 'stream stalled, polling logs');
      }, 4000);

      source.onopen = () => {
        if (streamConnectTimer) {
          clearTimeout(streamConnectTimer);
          streamConnectTimer = null;
        }
        stopPolling();
        setStatus('live', true);
      };
      source.addEventListener('ready', () => {
        if (streamConnectTimer) {
          clearTimeout(streamConnectTimer);
          streamConnectTimer = null;
        }
        stopPolling();
        setStatus('live', true);
      });
      source.onerror = () => {
        startPolling(stream, 'live stream unavailable, polling logs');
      };
      source.onmessage = (event) => {
        try {
          prependEntry(JSON.parse(event.data));
        } catch {}
      };

      return source;
    }

    window.addEventListener('error', (event) => {
      const message = event?.error?.message || event?.message || 'Unknown viewer error';
      setStatus('viewer error', false);
      showViewerMessage('Viewer error: ' + message);
    });

    window.addEventListener('unhandledrejection', (event) => {
      const reason = event?.reason;
      const message = reason?.message || String(reason || 'Unknown promise rejection');
      setStatus('viewer error', false);
      showViewerMessage('Viewer error: ' + message);
    });

    document.getElementById('clear').addEventListener('click', () => {
      allEntries = [];
      logRoot.innerHTML = '<div class="empty">Screen cleared. New logs will keep appearing at the top.</div>';
    });

    document.getElementById('reload').addEventListener('click', () => {
      loadRecent().catch((error) => {
        setStatus(error.message, false);
      });
    });

    document.getElementById('to-top').addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    levelSelect.addEventListener('change', paintEntries);
    requestFilterSelect.addEventListener('change', paintEntries);
    searchQueryInput.addEventListener('input', () => {
      loadRecent().catch((error) => {
        setStatus(error.message, false);
      });
    });
    dateFromInput.addEventListener('change', () => {
      loadRecent().catch((error) => {
        setStatus(error.message, false);
      });
    });
    dateToInput.addEventListener('change', () => {
      loadRecent().catch((error) => {
        setStatus(error.message, false);
      });
    });
    streamFilterSelect.addEventListener('change', () => {
      syncTabs();
      loadRecent()
        .then(() => connectStream())
        .catch((error) => {
          setStatus(error.message, false);
        });
    });

    for (const button of tabButtons) {
      button.addEventListener('click', () => {
        streamFilterSelect.value = button.dataset.streamTab;
        syncTabs();
        loadRecent()
          .then(() => connectStream())
          .catch((error) => {
            setStatus(error.message, false);
          });
      });
    }

    loadRecent()
      .then(() => {
        syncTabs();
        return connectStream();
      })
      .catch((error) => {
        setStatus(error.message, false);
        showViewerMessage(error.message);
      });
  </script>
</body>
</html>`;
}

function authorizeLogViewer(req, res, next) {
  if (webConfig.uiPassword) {
    next();
    return;
  }

  if (!logViewerConfig.token) {
    next();
    return;
  }

  const token = req.get('x-log-token') || req.query.token;
  if (token === logViewerConfig.token) {
    next();
    return;
  }

  res.status(401).send('Log viewer token is required.');
}

export function registerLogViewerRoutes(app) {
  if (!logViewerConfig.enabled) {
    return;
  }

  const basePath = logViewerConfig.path.startsWith('/')
    ? logViewerConfig.path
    : `/${logViewerConfig.path}`;

  app.get(basePath, authorizeLogViewer, async (_req, res) => {
    try {
      const entries = await readRecentLogs({
        limit: logViewerConfig.recentLimit,
        maxBytes: logViewerConfig.recentBytes,
        filePath: files.botLog,
      });
      const initialEntries = entries
        .map((entry) => ({ ...entry, channel: 'main' }))
        .reverse();
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.type('html').send(buildViewerHtml(basePath, {
        initialEntries,
        initialStatus: initialEntries.length > 0 ? 'showing recent logs' : 'loading recent logs',
        initialMessage: 'No logs yet.',
      }));
    } catch (error) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.type('html').send(buildViewerHtml(basePath, {
        initialEntries: [],
        initialStatus: 'viewer preload failed',
        initialMessage: `Viewer preload failed: ${error.message}`,
      }));
    }
  });

  app.get(`${basePath}/api/recent`, authorizeLogViewer, async (_req, res, next) => {
    try {
      const stream = String(_req.query.stream || 'main').toLowerCase();
      const mode = String(_req.query.mode || 'recent').toLowerCase();
      const readEntries = mode === 'all'
        ? ({ filePath }) => readAllLogs({ filePath })
        : ({ filePath }) => readRecentLogs({
          limit: logViewerConfig.recentLimit,
          maxBytes: logViewerConfig.recentBytes,
          filePath,
        });
      let entries;

      if (stream === 'promo') {
        entries = await readEntries({
          filePath: files.promoRedeemLog,
        });
        entries = entries.map((entry) => ({ ...entry, channel: 'promo' }));
      } else if (stream === 'pm2') {
        const [outEntries, errorEntries] = await Promise.all([
          readEntries({
            filePath: files.pm2OutLog,
          }),
          readEntries({
            filePath: files.pm2ErrorLog,
          }),
        ]);
        entries = [
          ...outEntries.map((entry) => ({ ...entry, channel: 'pm2-out' })),
          ...errorEntries.map((entry) => ({ ...entry, channel: 'pm2-error', level: entry.level === 'INFO' ? 'ERROR' : entry.level })),
        ].sort((left, right) => left.id.localeCompare(right.id));
        if (mode !== 'all') {
          entries = entries.slice(-logViewerConfig.recentLimit);
        }
      } else if (stream === 'all') {
        const [mainEntries, promoEntries] = await Promise.all([
          readEntries({
            filePath: files.botLog,
          }),
          readEntries({
            filePath: files.promoRedeemLog,
          }),
        ]);
        entries = [
          ...mainEntries.map((entry) => ({ ...entry, channel: 'main' })),
          ...promoEntries.map((entry) => ({ ...entry, channel: 'promo' })),
        ].sort((left, right) => left.id.localeCompare(right.id));
        if (mode !== 'all') {
          entries = entries.slice(-logViewerConfig.recentLimit);
        }
      } else {
        entries = await readEntries({
          filePath: files.botLog,
        });
        entries = entries.map((entry) => ({ ...entry, channel: 'main' }));
      }
      res.json({ entries });
    } catch (error) {
      next(error);
    }
  });

  app.get(`${basePath}/stream`, authorizeLogViewer, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write('retry: 2000\n');
    res.write('event: ready\n');
    res.write('data: {"ok":true}\n\n');

    const stream = String(req.query.stream || 'main').toLowerCase();
    const unsubscribers = [];

    if (stream === 'promo') {
      unsubscribers.push(subscribeToPromoLogs((entry) => {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      }));
    } else if (stream === 'pm2') {
      res.write(': pm2 stream uses polling\n\n');
    } else if (stream === 'all') {
      unsubscribers.push(subscribeToLogs((entry) => {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      }));
      unsubscribers.push(subscribeToPromoLogs((entry) => {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      }));
    } else {
      unsubscribers.push(subscribeToLogs((entry) => {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      }));
    }

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribers.forEach((unsubscribe) => unsubscribe());
      res.end();
    });
  });
}
