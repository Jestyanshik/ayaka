import { logViewerConfig } from './config.js';
import { readRecentLogs, subscribeToLogs } from './logger.js';

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function buildViewerHtml(basePath) {
  const recentApi = `${basePath}/api/recent`;
  const streamUrlBase = `${basePath}/stream`;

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
    select, button {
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
      margin-bottom: 4px;
    }
    .msg {
      color: var(--text);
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
          <span id="status-text">connecting</span>
        </div>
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
        <button id="to-top">Jump to top</button>
        <button id="clear">Clear screen</button>
        <button id="reload">Reload recent</button>
      </div>
    </section>
    <section class="log-panel">
      <div id="log"><div class="empty">Loading logs...</div></div>
    </section>
  </div>
  <script>
    const logRoot = document.getElementById('log');
    const levelSelect = document.getElementById('level');
    const requestFilterSelect = document.getElementById('request-filter');
    const dot = document.getElementById('dot');
    const statusText = document.getElementById('status-text');
    const token = new URLSearchParams(location.search).get('token') || '';
    const headers = token ? { 'x-log-token': token } : {};
    let allEntries = [];

    function isUserRequest(entry) {
      return String(entry.message || '').includes('USER_ACTION');
    }

    function setStatus(text, live) {
      statusText.textContent = text;
      dot.classList.toggle('live', Boolean(live));
    }

    function passesFilters(entry) {
      const level = entry.level || 'INFO';
      const requestFilter = requestFilterSelect.value;

      if (levelSelect.value !== 'ALL' && levelSelect.value !== level) {
        return false;
      }

      if (requestFilter === 'USER_ONLY' && !isUserRequest(entry)) {
        return false;
      }

      if (requestFilter === 'SYSTEM_ONLY' && isUserRequest(entry)) {
        return false;
      }

      return true;
    }

    function renderEntry(entry) {
      if (!passesFilters(entry)) {
        return null;
      }

      const level = entry.level || 'INFO';
      const isRequest = isUserRequest(entry);
      const node = document.createElement('article');
      node.className = 'entry ' + level + (isRequest ? ' request' : '');
      node.innerHTML =
        '<div class="meta">[' + entry.timestamp + '] [' + level + ']</div>' +
        '<div class="msg"></div>';
      node.querySelector('.msg').textContent = entry.message;
      return node;
    }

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

    async function loadRecent() {
      setStatus('loading recent logs', false);
      const response = await fetch('${recentApi}', { headers });
      if (!response.ok) {
        throw new Error('Failed to load logs: ' + response.status);
      }

      const data = await response.json();
      replaceEntries(data.entries || []);
    }

    function connectStream() {
      const streamUrl = token
        ? '${streamUrlBase}?token=' + encodeURIComponent(token)
        : '${streamUrlBase}';
      const source = new EventSource(streamUrl);

      source.onopen = () => setStatus('live', true);
      source.onerror = () => setStatus('reconnecting', false);
      source.onmessage = (event) => {
        try {
          prependEntry(JSON.parse(event.data));
        } catch {}
      };

      return source;
    }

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

    loadRecent()
      .then(() => connectStream())
      .catch((error) => {
        setStatus(error.message, false);
      });
  </script>
</body>
</html>`;
}

function authorizeLogViewer(req, res, next) {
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

  app.get(basePath, authorizeLogViewer, (_req, res) => {
    res.type('html').send(buildViewerHtml(basePath));
  });

  app.get(`${basePath}/api/recent`, authorizeLogViewer, async (_req, res, next) => {
    try {
      const entries = await readRecentLogs({
        limit: logViewerConfig.recentLimit,
        maxBytes: logViewerConfig.recentBytes,
      });
      res.json({ entries });
    } catch (error) {
      next(error);
    }
  });

  app.get(`${basePath}/stream`, authorizeLogViewer, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const unsubscribe = subscribeToLogs((entry) => {
      res.write(`data: ${JSON.stringify(entry)}\n\n`);
    });

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
      res.end();
    });
  });
}
