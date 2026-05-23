import { logViewerConfig, webConfig } from './config.js';
import {
  getCurrentLogDayKey,
  listLogDates,
  readChannelLogs,
  readAllLogs,
  readRecentLogs,
  subscribeToLogs,
  subscribeToPromoLogs,
} from './logger.js';
import { ListSubscriberRows } from './database.js';
import { files } from './config.js';

const VIEWER_NOISE_PATTERNS = [
  /Parser executed successfully via python3/iu,
  /Starting code check\.\.\./iu,
  /Code check finished/iu,
  /Waiting \d+ms before/iu,
];

const viewerDayFormatter = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'Europe/Moscow',
});

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function parseLogTimestamp(timestamp) {
  const match = String(timestamp || '').match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/u);
  if (!match) {
    return null;
  }

  const [, dd, mm, yyyy, hh, mi, ss] = match;
  const parsed = new Date(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function getDayKey(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return '';
  }

  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = String(date.getFullYear());
  return `${yyyy}-${mm}-${dd}`;
}

function formatDayLabel(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return 'Без даты';
  }

  return viewerDayFormatter.format(date);
}

function isNoiseEntry(entry) {
  const message = String(entry?.message || '');
  return VIEWER_NOISE_PATTERNS.some((pattern) => pattern.test(message));
}

function sortViewerEntries(entries) {
  return [...entries].sort((left, right) => {
    const leftDate = parseLogTimestamp(left.timestamp);
    const rightDate = parseLogTimestamp(right.timestamp);
    const leftTime = leftDate?.getTime() ?? 0;
    const rightTime = rightDate?.getTime() ?? 0;
    return rightTime - leftTime;
  });
}

function normalizeViewerEntries(entries) {
  return sortViewerEntries(entries.filter((entry) => !isNoiseEntry(entry)));
}

function buildSubscriberOptions(subscriberRows) {
  const unique = new Map();

  for (const row of subscriberRows) {
    const userId = String(row.userId || '').trim();
    if (!userId || unique.has(userId)) {
      continue;
    }

    const username = String(row.username || '').trim();
    unique.set(userId, {
      value: `USER:${userId}`,
      label: username ? `${username} (${userId})` : userId,
      userId,
      username,
    });
  }

  return [
    { value: 'ALL', label: 'Все логи', userId: '', username: '' },
    { value: 'SUBSCRIBERS', label: 'Любой subscriber', userId: '', username: '' },
    ...Array.from(unique.values()).sort((left, right) => left.label.localeCompare(right.label, 'ru')),
  ];
}

function buildDateOptions(dayKeys) {
  const normalized = [...new Set(
    (Array.isArray(dayKeys) ? dayKeys : [])
      .map((dayKey) => String(dayKey || '').trim())
      .filter(Boolean),
  )].sort((left, right) => right.localeCompare(left));

  return [
    { value: 'ALL', label: 'Все даты' },
    ...normalized.map((dayKey) => {
      const parsed = new Date(`${dayKey}T00:00:00+03:00`);
      return {
        value: dayKey,
        label: formatDayLabel(parsed),
      };
    }),
  ];
}

async function loadSubscriberOptions() {
  try {
    const rows = await ListSubscriberRows();
    return buildSubscriberOptions(rows);
  } catch {
    return buildSubscriberOptions([]);
  }
}

function entryMatchesSubscriberOption(entry, option) {
  if (!option || option.value === 'ALL') {
    return true;
  }

  const haystack = [
    entry.message || '',
    entry.timestamp || '',
    entry.channel || '',
  ].join(' ').toLowerCase();

  if (option.value === 'SUBSCRIBERS') {
    return false;
  }

  const userId = String(option.userId || '').trim();
  const username = String(option.username || '').trim().toLowerCase();
  return (userId && haystack.includes(userId)) || (username && haystack.includes(username));
}

function renderEntriesMarkup(entries) {
  if (entries.length === 0) {
    return '<div class="empty">No logs for this filter yet.</div>';
  }

  let html = '';
  let previousDayKey = '';

  for (const entry of entries) {
    const entryDate = parseLogTimestamp(entry.timestamp);
    const dayKey = getDayKey(entryDate);
    if (dayKey !== previousDayKey) {
      previousDayKey = dayKey;
      html += `<div class="day-group">${escapeHtml(formatDayLabel(entryDate))}</div>`;
    }

    html += renderServerEntry(entry);
  }

  return html;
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
  subscriberOptions = [],
  dateOptions = [],
  currentDayKey = '',
  initialDate = 'ALL',
  initialStatus = 'connecting',
  initialMessage = '',
} = {}) {
  const recentApi = `${basePath}/api/recent`;
  const datesApi = `${basePath}/api/dates`;
  const streamApi = `${basePath}/stream`;
  const initialLogHtml = initialEntries.length > 0
    ? renderEntriesMarkup(initialEntries)
    : `<div class="empty">${escapeHtml(initialMessage || 'Loading logs...')}</div>`;
  const initialEntriesJson = serializeForScript(initialEntries);
  const subscriberOptionsJson = serializeForScript(subscriberOptions);
  const dateOptionsJson = serializeForScript(dateOptions);
  const subscriberOptionsHtml = subscriberOptions
    .map((option) => `<option value="${escapeHtml(option.value)}" data-user-id="${escapeHtml(option.userId || '')}" data-username="${escapeHtml(option.username || '')}">${escapeHtml(option.label)}</option>`)
    .join('');
  const dateOptionsHtml = dateOptions
    .map((option) => `<option value="${escapeHtml(option.value)}"${option.value === initialDate ? ' selected' : ''}>${escapeHtml(option.label)}</option>`)
    .join('');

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
    select {
      background: #202735;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 12px;
      font: inherit;
    }
    input[type="search"] {
      background: #202735;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px 12px;
      font: inherit;
    }
    .action-btn {
      background: linear-gradient(135deg, #3b82f6, #2563eb);
      color: #fff;
      border: 0;
      border-radius: 12px;
      padding: 10px 14px;
      font: inherit;
      font-weight: 700;
      cursor: pointer;
    }
    .action-btn.secondary {
      background: #202735;
      border: 1px solid var(--border);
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
    .day-group {
      position: sticky;
      top: 92px;
      z-index: 5;
      padding: 8px 12px;
      border-radius: 999px;
      background: rgba(108,92,231,.14);
      border: 1px solid rgba(108,92,231,.25);
      color: #d9dcff;
      font: 700 13px/1.2 system-ui, sans-serif;
      width: fit-content;
      margin: 8px 0 4px;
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
      select {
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
      <div class="controls">
        <select id="level">
          <option value="ALL">Все уровни</option>
          <option value="INFO">INFO</option>
          <option value="WARN">WARN</option>
          <option value="ERROR">ERROR</option>
        </select>
        <select id="subscriber-filter">
          ${subscriberOptionsHtml}
        </select>
        <select id="stream-filter">
          <option value="ALL">Все потоки</option>
          <option value="main">Main</option>
          <option value="promo">Promo</option>
          <option value="pm2">PM2</option>
        </select>
        <select id="date-filter">
          ${dateOptionsHtml}
        </select>
        <input id="search-query" type="search" placeholder="Поиск по логам...">
      </div>
    </section>
    <section class="toolbar">
      <div class="controls">
        <button id="refresh-btn" class="action-btn" type="button">Refresh</button>
        <button id="today-btn" class="action-btn secondary" type="button">Today</button>
        <button id="live-btn" class="action-btn secondary" type="button">Live</button>
      </div>
    </section>
    <section class="log-panel">
      <div id="log">${initialLogHtml}</div>
    </section>
  </div>
  <script id="initial-entries-data" type="application/json">${initialEntriesJson}</script>
  <script id="subscriber-options-data" type="application/json">${subscriberOptionsJson}</script>
  <script id="date-options-data" type="application/json">${dateOptionsJson}</script>
  <script>
    const logRoot = document.getElementById('log');
    const levelSelect = document.getElementById('level');
    const subscriberFilterSelect = document.getElementById('subscriber-filter');
    const streamFilterSelect = document.getElementById('stream-filter');
    const dateFilterSelect = document.getElementById('date-filter');
    const searchQueryInput = document.getElementById('search-query');
    const refreshButton = document.getElementById('refresh-btn');
    const todayButton = document.getElementById('today-btn');
    const liveButton = document.getElementById('live-btn');
    const dot = document.getElementById('dot');
    const statusText = document.getElementById('status-text');
    const currentDayKey = ${serializeForScript(currentDayKey)};
    const token = new URLSearchParams(location.search).get('token') || '';
    const headers = token ? { 'x-log-token': token } : {};
    let allEntries = [];
    let subscriberOptions = [];
    let dateOptions = [];
    let pm2PollTimer = null;
    let liveStream = null;
    let loadedMode = 'recent';
    let lastControlState = null;
    let controlSyncBusy = false;
    let pendingControlState = null;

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

    function closeLiveStream() {
      if (liveStream) {
        liveStream.close();
        liveStream = null;
      }
    }

    function startPolling(status = 'обновляю логи') {
      closeLiveStream();
      stopPolling();
      setStatus(status, false);
      pm2PollTimer = setInterval(() => {
        loadEntries({ silent: true, mode: loadedMode }).catch((error) => {
          setStatus(error.message, false);
        });
      }, 5000);
    }

    function showViewerMessage(message) {
      logRoot.innerHTML = '<div class="empty">' + escapeHtmlClient(message) + '</div>';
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

    function getEntryDayKey(entry) {
      const entryDate = parseEntryDate(entry);
      if (!entryDate) {
        return '';
      }

      const dd = String(entryDate.getDate()).padStart(2, '0');
      const mm = String(entryDate.getMonth() + 1).padStart(2, '0');
      const yyyy = String(entryDate.getFullYear());
      return yyyy + '-' + mm + '-' + dd;
    }

    function getEntryDayLabel(entry) {
      const entryDate = parseEntryDate(entry);
      if (!entryDate) {
        return 'Без даты';
      }

      return entryDate.toLocaleDateString('ru-RU', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
    }

    function matchesStreamFilter(entry, streamFilter) {
      const channel = String(entry.channel || 'main');
      if (streamFilter === 'ALL') {
        return true;
      }

      if (streamFilter === 'pm2') {
        return channel === 'pm2-out' || channel === 'pm2-error';
      }

      return channel === streamFilter;
    }

    function renderDateOptions(options, selectedValue) {
      const fallbackOptions = Array.isArray(options) && options.length > 0
        ? options
        : [{ value: 'ALL', label: 'All dates' }];
      dateFilterSelect.innerHTML = fallbackOptions
        .map((option) => (
          '<option value="' + escapeHtmlClient(option.value) + '"'
          + (option.value === selectedValue ? ' selected' : '')
          + '>' + escapeHtmlClient(option.label) + '</option>'
        ))
        .join('');
    }

    function getSelectedDateValue() {
      return String(dateFilterSelect.value || 'ALL');
    }

    function readControlState() {
      return {
        level: String(levelSelect.value || 'ALL'),
        subscriber: String(subscriberFilterSelect.value || 'ALL'),
        stream: String(streamFilterSelect.value || 'ALL'),
        date: getSelectedDateValue(),
        query: String(searchQueryInput.value || ''),
      };
    }

    function shouldUseLiveStream() {
      const selectedDate = getSelectedDateValue();
      return selectedDate === 'ALL' || selectedDate === currentDayKey;
    }

    async function refreshDateOptions(stream, preserveValue = true) {
      const currentValue = preserveValue ? getSelectedDateValue() : 'ALL';
      const query = new URLSearchParams({ stream });
      if (token) {
        query.set('token', token);
      }

      const response = await fetch('${datesApi}?' + query.toString(), {
        headers,
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error('Failed to load available log dates: ' + response.status);
      }

      const data = await response.json();
      dateOptions = Array.isArray(data.options) ? data.options : [];
      const nextValue = dateOptions.some((option) => option.value === currentValue)
        ? currentValue
        : (dateOptions[0]?.value || 'ALL');
      renderDateOptions(dateOptions, nextValue);
      return nextValue;
    }

    function getSelectedSubscriberMeta() {
      const selectedOptionNode = subscriberFilterSelect.selectedOptions?.[0];
      const value = String(subscriberFilterSelect.value || '');
      const optionFromState = subscriberOptions.find((option) => option.value === value);
      const derivedUserId = selectedOptionNode?.dataset?.userId || '';
      const derivedUsername = selectedOptionNode?.dataset?.username || '';

      return {
        value,
        userId: String(optionFromState?.userId || derivedUserId || '').trim(),
        username: String(optionFromState?.username || derivedUsername || '').trim().toLowerCase(),
      };
    }

    function passesSubscriberFilter(entry) {
      const selectedSubscriber = getSelectedSubscriberMeta();
      if (selectedSubscriber.value === 'ALL') {
        return true;
      }

      const haystack = [
        entry.timestamp || '',
        entry.channel || '',
        entry.message || '',
      ].join(' ').toLowerCase();

      if (selectedSubscriber.value === 'SUBSCRIBERS') {
        const knownSubscribers = subscriberOptions.length > 0
          ? subscriberOptions
          : Array.from(subscriberFilterSelect.options).map((option) => ({
            value: option.value,
            userId: option.dataset.userId || '',
            username: option.dataset.username || '',
          }));

        return knownSubscribers
          .filter((option) => String(option.value || '').startsWith('USER:'))
          .some((option) => {
            const userId = String(option.userId || '').trim();
            const username = String(option.username || '').trim().toLowerCase();
            return (userId && haystack.includes(userId)) || (username && haystack.includes(username));
          });
      }

      if (!selectedSubscriber.userId && !selectedSubscriber.username) {
        return false;
      }

      return (selectedSubscriber.userId && haystack.includes(selectedSubscriber.userId))
        || (selectedSubscriber.username && haystack.includes(selectedSubscriber.username));
    }

    function passesFilters(entry) {
      const level = entry.level || 'INFO';
      const streamFilter = streamFilterSelect.value;
      const query = String(searchQueryInput.value || '').trim().toLowerCase();
      const dateFilter = dateFilterSelect.value;

      if (levelSelect.value !== 'ALL' && levelSelect.value !== level) {
        return false;
      }

      if (!passesSubscriberFilter(entry)) {
        return false;
      }

      if (!matchesStreamFilter(entry, streamFilter)) {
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

      if (dateFilter !== 'ALL' && getEntryDayKey(entry) !== dateFilter) {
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
      if (message.includes('\\n')) {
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

      const subscriberOptionsNode = document.getElementById('subscriber-options-data');
      const parsedSubscriberOptions = subscriberOptionsNode ? JSON.parse(subscriberOptionsNode.textContent || '[]') : [];
      if (Array.isArray(parsedSubscriberOptions) && parsedSubscriberOptions.length > 0) {
        subscriberOptions = parsedSubscriberOptions;
      }

      const dateOptionsNode = document.getElementById('date-options-data');
      const parsedDateOptions = dateOptionsNode ? JSON.parse(dateOptionsNode.textContent || '[]') : [];
      if (Array.isArray(parsedDateOptions) && parsedDateOptions.length > 0) {
        dateOptions = parsedDateOptions;
      }
    } catch {}

    renderDateOptions(dateOptions, ${serializeForScript(initialDate)});

    function updateDateOptions() {
      const currentValue = dateFilterSelect.value || 'ALL';
      const options = new Map([['ALL', 'Все даты']]);

      for (const entry of allEntries) {
        const dayKey = getEntryDayKey(entry);
        if (!dayKey || options.has(dayKey)) {
          continue;
        }

        options.set(dayKey, getEntryDayLabel(entry));
      }

      dateFilterSelect.innerHTML = Array.from(options.entries())
        .map(([value, label]) => '<option value="' + escapeHtmlClient(value) + '">' + escapeHtmlClient(label) + '</option>')
        .join('');
      dateFilterSelect.value = options.has(currentValue) ? currentValue : 'ALL';
    }

    function paintEntries() {
      logRoot.innerHTML = '';
      const filteredEntries = allEntries.filter(passesFilters);

      if (filteredEntries.length === 0) {
        logRoot.innerHTML = '<div class="empty">No logs for this filter yet.</div>';
        return;
      }

      let previousDayKey = '';
      for (const entry of filteredEntries) {
        const dayKey = getEntryDayKey(entry);
        if (dayKey !== previousDayKey) {
          previousDayKey = dayKey;
          const dayNode = document.createElement('div');
          dayNode.className = 'day-group';
          dayNode.textContent = getEntryDayLabel(entry);
          logRoot.appendChild(dayNode);
        }

        const node = renderEntry(entry);
        if (node) {
          logRoot.appendChild(node);
        }
      }
    }

    function replaceEntries(entries, mode = 'recent') {
      allEntries = [...entries];
      loadedMode = mode;
      paintEntries();
    }

    async function refreshViewer({ forceLive = false } = {}) {
      await loadEntries({ mode: 'all' });
      if (forceLive || shouldUseLiveStream()) {
        startLiveStream();
        return;
      }

      closeLiveStream();
      stopPolling();
      setStatus('archive log day loaded', false);
    }

    function appendEntry(entry) {
      if (!entry || typeof entry !== 'object') {
        return;
      }

      const entryId = String(entry.id || '');
      if (entryId && allEntries.some((existingEntry) => String(existingEntry.id || '') === entryId)) {
        return;
      }

      allEntries = [entry, ...allEntries];
      paintEntries();
    }

    async function loadEntries({ silent = false, mode = 'all' } = {}) {
      if (!silent) {
        setStatus('загружаю логи', false);
      }
      const stream = streamFilterSelect.value === 'ALL' ? 'all' : streamFilterSelect.value;
      const selectedDate = getSelectedDateValue();
      const recentUrl = '${recentApi}?stream='
        + encodeURIComponent(stream)
        + '&mode=' + encodeURIComponent(mode)
        + '&date=' + encodeURIComponent(selectedDate);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), mode === 'all' ? 30000 : 4000);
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
      replaceEntries(data.entries || [], mode);
      if (!silent) {
        setStatus('логи обновлены', true);
      }
    }

    function startLiveStream() {
      closeLiveStream();
      stopPolling();

      const stream = streamFilterSelect.value === 'ALL' ? 'all' : streamFilterSelect.value;
      if (stream === 'pm2') {
        startPolling('обновляю PM2 логи');
        return;
      }

      const query = new URLSearchParams({ stream });
      if (token) {
        query.set('token', token);
      }

      liveStream = new EventSource('${streamApi}?' + query.toString());
      setStatus('живое обновление логов', true);

      liveStream.addEventListener('ready', () => {
        setStatus('живое обновление логов', true);
      });

      liveStream.onmessage = (event) => {
        try {
          const entry = JSON.parse(event.data || '{}');
          appendEntry(entry);
          setStatus('живое обновление логов', true);
        } catch {
          setStatus('viewer stream parse error', false);
        }
      };

      liveStream.onerror = () => {
        closeLiveStream();
        startPolling('stream reconnect via polling');
      };
    }

    async function applyControlState(nextState, previousState = null) {
      const previous = previousState || lastControlState;
      const streamChanged = !previous || nextState.stream !== previous.stream;
      const dateChanged = !previous || nextState.date !== previous.date;
      const visualChanged = !previous
        || nextState.level !== previous.level
        || nextState.subscriber !== previous.subscriber
        || nextState.query !== previous.query;

      if (streamChanged) {
        await refreshDateOptions(nextState.stream === 'ALL' ? 'all' : nextState.stream);
        await loadEntries({ mode: 'all' });
        if (shouldUseLiveStream()) {
          startLiveStream();
        } else {
          closeLiveStream();
          stopPolling();
          setStatus('archive log day loaded', false);
        }
        paintEntries();
        return;
      }

      if (dateChanged) {
        await loadEntries({ mode: 'all' });
        if (shouldUseLiveStream()) {
          startLiveStream();
        } else {
          closeLiveStream();
          stopPolling();
          setStatus('archive log day loaded', false);
        }
        paintEntries();
        return;
      }

      if (visualChanged) {
        paintEntries();
      }
    }

    function startControlSync() {
      lastControlState = readControlState();
      setInterval(() => {
        const nextState = readControlState();
        if (JSON.stringify(nextState) === JSON.stringify(lastControlState)) {
          return;
        }

        const previousState = lastControlState;
        lastControlState = nextState;
        pendingControlState = { nextState, previousState };
        if (controlSyncBusy) {
          return;
        }

        controlSyncBusy = true;
        const run = async () => {
          while (pendingControlState) {
            const current = pendingControlState;
            pendingControlState = null;
            await applyControlState(current.nextState, current.previousState);
          }
        };

        run()
          .catch((error) => {
            setStatus(error.message, false);
            showViewerMessage(error.message);
          })
          .finally(() => {
            controlSyncBusy = false;
          });
      }, 250);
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

    refreshButton?.addEventListener('click', () => {
      refreshViewer().catch((error) => {
        setStatus(error.message, false);
        showViewerMessage(error.message);
      });
    });

    todayButton?.addEventListener('click', () => {
      const hasCurrentDay = Array.from(dateFilterSelect.options).some((option) => option.value === currentDayKey);
      dateFilterSelect.value = hasCurrentDay ? currentDayKey : 'ALL';
    });

    liveButton?.addEventListener('click', () => {
      const hasCurrentDay = Array.from(dateFilterSelect.options).some((option) => option.value === currentDayKey);
      dateFilterSelect.value = hasCurrentDay ? currentDayKey : 'ALL';
      refreshViewer({ forceLive: true }).catch((error) => {
        setStatus(error.message, false);
        showViewerMessage(error.message);
      });
    });

    startControlSync();

    refreshDateOptions('all')
      .then(() => loadEntries({ mode: 'all' }))
      .then(() => {
        if (shouldUseLiveStream()) {
          startLiveStream();
        }
        return;
      })
      .catch((error) => {
        setStatus(error.message, false);
        showViewerMessage(error.message);
      });
  </script>
</body>
</html>`;
}

function isViewerDayKey(value) {
  return /^\d{4}-\d{2}-\d{2}$/u.test(String(value || '').trim());
}

function getEntryChannel(entry, fallback) {
  return {
    ...entry,
    channel: fallback,
  };
}

function getServerEntryDayKey(entry) {
  return getDayKey(parseLogTimestamp(entry?.timestamp || ''));
}

async function loadPm2ViewerEntries({
  mode = 'recent',
  date = '',
} = {}) {
  const readEntries = mode === 'all'
    ? ({ filePath }) => readAllLogs({ filePath })
    : ({ filePath }) => readRecentLogs({
      limit: logViewerConfig.recentLimit,
      maxBytes: logViewerConfig.recentBytes,
      filePath,
    });

  const [outEntries, errorEntries] = await Promise.all([
    readEntries({ filePath: files.pm2OutLog }),
    readEntries({ filePath: files.pm2ErrorLog }),
  ]);

  let entries = [
    ...outEntries.map((entry) => ({ ...entry, channel: 'pm2-out' })),
    ...errorEntries.map((entry) => ({ ...entry, channel: 'pm2-error', level: entry.level === 'INFO' ? 'ERROR' : entry.level })),
  ];

  if (isViewerDayKey(date)) {
    entries = entries.filter((entry) => getServerEntryDayKey(entry) === date);
  }

  return entries;
}

async function loadViewerDateOptions(stream = 'all') {
  const uniqueDays = new Set([getCurrentLogDayKey()]);

  if (stream === 'main' || stream === 'all') {
    for (const dayKey of await listLogDates('main')) {
      uniqueDays.add(dayKey);
    }
  }

  if (stream === 'promo' || stream === 'all') {
    for (const dayKey of await listLogDates('promo')) {
      uniqueDays.add(dayKey);
    }
  }

  if (stream === 'pm2' || stream === 'all') {
    const pm2Entries = await loadPm2ViewerEntries({ mode: 'all' }).catch(() => []);
    for (const entry of pm2Entries) {
      const dayKey = getServerEntryDayKey(entry);
      if (dayKey) {
        uniqueDays.add(dayKey);
      }
    }
  }

  return buildDateOptions([...uniqueDays]);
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

async function loadViewerEntries({
  stream = 'all',
  mode = 'recent',
  date = '',
} = {}) {
  let entries;

  if (stream === 'promo') {
    entries = await readChannelLogs({
      channel: 'promo',
      mode,
      date,
      limit: logViewerConfig.recentLimit,
      maxBytes: logViewerConfig.recentBytes,
    });
    entries = entries.map((entry) => getEntryChannel(entry, 'promo'));
  } else if (stream === 'pm2') {
    entries = await loadPm2ViewerEntries({ mode, date });
  } else if (stream === 'main') {
    entries = await readChannelLogs({
      channel: 'main',
      mode,
      date,
      limit: logViewerConfig.recentLimit,
      maxBytes: logViewerConfig.recentBytes,
    });
    entries = entries.map((entry) => getEntryChannel(entry, 'main'));
  } else {
    const [mainEntries, promoEntries, pm2Entries] = await Promise.all([
      readChannelLogs({
        channel: 'main',
        mode,
        date,
        limit: logViewerConfig.recentLimit,
        maxBytes: logViewerConfig.recentBytes,
      }),
      readChannelLogs({
        channel: 'promo',
        mode,
        date,
        limit: logViewerConfig.recentLimit,
        maxBytes: logViewerConfig.recentBytes,
      }),
      loadPm2ViewerEntries({ mode, date }),
    ]);

    entries = [
      ...mainEntries.map((entry) => getEntryChannel(entry, 'main')),
      ...promoEntries.map((entry) => getEntryChannel(entry, 'promo')),
      ...pm2Entries,
    ];
  }

  return normalizeViewerEntries(entries);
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
      const currentDayKey = getCurrentLogDayKey();
      const [initialEntries, subscriberOptions, dateOptions] = await Promise.all([
        loadViewerEntries({ stream: 'all', mode: 'all', date: currentDayKey }),
        loadSubscriberOptions(),
        loadViewerDateOptions('all'),
      ]);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.type('html').send(buildViewerHtml(basePath, {
        initialEntries,
        subscriberOptions,
        dateOptions,
        currentDayKey,
        initialDate: currentDayKey,
        initialStatus: initialEntries.length > 0 ? 'показаны свежие логи' : 'загружаю свежие логи',
        initialMessage: 'No logs yet.',
      }));
    } catch (error) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.type('html').send(buildViewerHtml(basePath, {
        initialEntries: [],
        subscriberOptions: await loadSubscriberOptions(),
        dateOptions: await loadViewerDateOptions('all').catch(() => buildDateOptions([getCurrentLogDayKey()])),
        currentDayKey: getCurrentLogDayKey(),
        initialDate: getCurrentLogDayKey(),
        initialStatus: 'viewer preload failed',
        initialMessage: `Viewer preload failed: ${error.message}`,
      }));
    }
  });

  app.get(`${basePath}/api/dates`, authorizeLogViewer, async (_req, res, next) => {
    try {
      const stream = String(_req.query.stream || 'all').toLowerCase();
      const options = await loadViewerDateOptions(stream);
      res.json({
        currentDayKey: getCurrentLogDayKey(),
        options,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get(`${basePath}/api/recent`, authorizeLogViewer, async (_req, res, next) => {
    try {
      const stream = String(_req.query.stream || 'all').toLowerCase();
      const mode = String(_req.query.mode || 'recent').toLowerCase();
      const date = String(_req.query.date || '').trim();
      const entries = await loadViewerEntries({ stream, mode, date });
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
