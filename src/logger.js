import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { files } from './config.js';

const LOG_TIME_ZONE = 'Europe/Moscow';
const logEvents = new EventEmitter();
const promoLogEvents = new EventEmitter();
const LOG_LINE_RE = /^\[(?<timestamp>[^\]]+)\] \[(?<level>[^\]]+)\] (?<message>.*)$/u;
const humanDateFormatter = new Intl.DateTimeFormat('ru-RU', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: LOG_TIME_ZONE,
});

const channelDefinitions = {
  main: {
    directory: path.join(files.logsRootDir, 'main'),
    echoToConsole: true,
    eventBus: logEvents,
    legacyFilePath: files.botLog,
  },
  promo: {
    directory: path.join(files.logsRootDir, 'promo'),
    echoToConsole: false,
    eventBus: promoLogEvents,
    legacyFilePath: files.promoRedeemLog,
  },
};

const channelState = new Map();
const legacyMigrationPromises = new Map();
let logSequence = 0;

function getLogDateParts(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: LOG_TIME_ZONE,
    }).formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  );

  return {
    year: parts.year || '0000',
    month: parts.month || '00',
    day: parts.day || '00',
  };
}

export function getCurrentLogDayKey(date = new Date()) {
  const { year, month, day } = getLogDateParts(date);
  return `${year}-${month}-${day}`;
}

function isValidLogDayKey(value) {
  return /^\d{4}-\d{2}-\d{2}$/u.test(String(value || '').trim());
}

function getChannelDefinition(channel = 'main') {
  const resolved = channelDefinitions[channel];
  if (!resolved) {
    throw new Error(`Unknown log channel: ${channel}`);
  }

  return resolved;
}

function getLogFilePath(channel, dayKey, compressed = false) {
  const definition = getChannelDefinition(channel);
  return path.join(definition.directory, `${dayKey}.log${compressed ? '.gz' : ''}`);
}

async function ensureChannelDirectory(channel) {
  const definition = getChannelDefinition(channel);
  await mkdir(definition.directory, { recursive: true });
}

function normalizeMessage(message) {
  if (message instanceof Error) {
    return message.stack || message.message;
  }

  if (typeof message === 'string') {
    return message;
  }

  return JSON.stringify(message);
}

function buildLogEntry(message, level = 'INFO') {
  const timestamp = humanDateFormatter.format(new Date()).replace(',', '');
  const normalizedMessage = normalizeMessage(message);

  return {
    id: `${Date.now()}-${++logSequence}`,
    timestamp,
    level: String(level || 'INFO').toUpperCase(),
    message: normalizedMessage,
    formatted: `[${timestamp}] [${String(level || 'INFO').toUpperCase()}] ${normalizedMessage}`,
  };
}

function parseLogLine(line) {
  const match = line.match(LOG_LINE_RE);
  if (!match?.groups) {
    return {
      id: `line-${++logSequence}`,
      timestamp: '--.--.---- --:--:--',
      level: 'INFO',
      message: line,
      formatted: line,
    };
  }

  return {
    id: `line-${++logSequence}`,
    timestamp: match.groups.timestamp,
    level: match.groups.level,
    message: match.groups.message,
    formatted: line,
  };
}

function getDayKeyFromTimestamp(timestamp) {
  const match = String(timestamp || '').match(/^(\d{2})\.(\d{2})\.(\d{4})\s+\d{2}:\d{2}:\d{2}$/u);
  if (!match) {
    return '';
  }

  const [, dd, mm, yyyy] = match;
  return `${yyyy}-${mm}-${dd}`;
}

function parseLogLines(lines) {
  const entries = [];

  for (const rawLine of lines) {
    const line = String(rawLine || '');
    if (!line) {
      continue;
    }

    if (!LOG_LINE_RE.test(line) && entries.length > 0) {
      const previous = entries[entries.length - 1];
      previous.message = `${previous.message}\n${line}`;
      previous.formatted = `${previous.formatted}\n${line}`;
      continue;
    }

    entries.push(parseLogLine(line));
  }

  return entries.filter(Boolean);
}

async function readPlainFileText({
  filePath,
  limit = 300,
  maxBytes = 512 * 1024,
} = {}) {
  const fileHandle = await open(filePath, 'r');

  try {
    const stats = await fileHandle.stat();
    const shouldReadAll = !Number.isFinite(maxBytes) || maxBytes <= 0;
    const start = shouldReadAll ? 0 : Math.max(0, stats.size - maxBytes);
    const buffer = Buffer.alloc(Math.max(0, stats.size - start));

    if (buffer.length > 0) {
      await fileHandle.read(buffer, 0, buffer.length, start);
    }

    const raw = buffer.toString('utf8');
    const lines = raw.split(/\r?\n/u).filter(Boolean);
    const limitedLines = Number.isFinite(limit) && limit > 0
      ? lines.slice(-limit)
      : lines;

    return limitedLines.join('\n');
  } finally {
    await fileHandle.close();
  }
}

async function readGzipFileText({
  filePath,
  limit = 300,
} = {}) {
  const chunks = [];
  const stream = createReadStream(filePath).pipe(createGunzip());
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  const lines = raw.split(/\r?\n/u).filter(Boolean);
  const limitedLines = Number.isFinite(limit) && limit > 0
    ? lines.slice(-limit)
    : lines;

  return limitedLines.join('\n');
}

async function readLogEntriesFromPath({
  filePath,
  compressed = false,
  limit = 300,
  maxBytes = 512 * 1024,
} = {}) {
  try {
    const raw = compressed
      ? await readGzipFileText({ filePath, limit })
      : await readPlainFileText({ filePath, limit, maxBytes });
    return parseLogLines(raw ? raw.split(/\r?\n/u) : []);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

async function appendTextToFile(filePath, text) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const stream = createWriteStream(filePath, {
    flags: 'a',
    encoding: 'utf8',
  });

  await new Promise((resolve, reject) => {
    stream.write(text, (error) => {
      if (error) {
        reject(error);
        return;
      }

      stream.end(resolve);
    });
  });
}

function buildCompressionQueue(previousPromise, task) {
  return previousPromise.then(task, task);
}

function getOrCreateChannelState(channel) {
  if (!channelState.has(channel)) {
    channelState.set(channel, {
      dayKey: '',
      streamPromise: null,
      compressionPromise: Promise.resolve(),
    });
  }

  return channelState.get(channel);
}

async function waitForStreamClose(stream) {
  await new Promise((resolve) => {
    stream.end(resolve);
  });
}

async function compressLogFile(channel, dayKey) {
  if (!isValidLogDayKey(dayKey) || dayKey === getCurrentLogDayKey()) {
    return;
  }

  const sourcePath = getLogFilePath(channel, dayKey, false);
  const targetPath = getLogFilePath(channel, dayKey, true);

  try {
    await pipeline(
      createReadStream(sourcePath),
      createGzip({ level: 9 }),
      createWriteStream(targetPath, { flags: 'w' }),
    );
    await unlink(sourcePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return;
    }

    throw error;
  }
}

async function migrateLegacyChannelFile(channel) {
  const definition = getChannelDefinition(channel);
  const legacyFilePath = String(definition.legacyFilePath || '').trim();
  if (!legacyFilePath) {
    return;
  }

  const normalizedLegacyPath = path.resolve(legacyFilePath);
  if (normalizedLegacyPath.startsWith(path.resolve(definition.directory) + path.sep)) {
    return;
  }

  const legacyEntries = await readLogEntriesFromPath({
    filePath: normalizedLegacyPath,
    compressed: false,
    limit: 0,
    maxBytes: 0,
  });
  if (legacyEntries.length === 0) {
    return;
  }

  const groupedLines = new Map();
  const fallbackDayKey = getCurrentLogDayKey();

  for (const entry of legacyEntries) {
    const dayKey = getDayKeyFromTimestamp(entry.timestamp) || fallbackDayKey;
    const existing = groupedLines.get(dayKey) || [];
    existing.push(entry.formatted || `[${entry.timestamp}] [${entry.level}] ${entry.message}`);
    groupedLines.set(dayKey, existing);
  }

  for (const [dayKey, lines] of groupedLines.entries()) {
    await appendTextToFile(getLogFilePath(channel, dayKey, false), `${lines.join('\n')}\n`);
  }

  await unlink(normalizedLegacyPath).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  });
}

async function ensureLegacyMigration(channel) {
  if (!legacyMigrationPromises.has(channel)) {
    legacyMigrationPromises.set(channel, (async () => {
      await ensureChannelDirectory(channel);
      await migrateLegacyChannelFile(channel);
    })().catch((error) => {
      legacyMigrationPromises.delete(channel);
      throw error;
    }));
  }

  return legacyMigrationPromises.get(channel);
}

async function compressStaleChannelLogs(channel, activeDayKey) {
  await ensureLegacyMigration(channel);
  await ensureChannelDirectory(channel);
  const definition = getChannelDefinition(channel);
  const entries = await readdir(definition.directory, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const match = entry.name.match(/^(?<day>\d{4}-\d{2}-\d{2})\.log$/u);
    const dayKey = match?.groups?.day || '';
    if (!dayKey || dayKey === activeDayKey) {
      continue;
    }

    await compressLogFile(channel, dayKey);
  }
}

async function ensureChannelWriteStream(channel) {
  const state = getOrCreateChannelState(channel);
  const currentDayKey = getCurrentLogDayKey();

  if (state.streamPromise && state.dayKey === currentDayKey) {
    return state.streamPromise;
  }

  if (state.streamPromise && state.dayKey && state.dayKey !== currentDayKey) {
    const existingStream = await state.streamPromise;
    await waitForStreamClose(existingStream);
    state.streamPromise = null;
  }

  state.compressionPromise = buildCompressionQueue(
    state.compressionPromise,
    () => compressStaleChannelLogs(channel, currentDayKey),
  );
  await state.compressionPromise;

  state.dayKey = currentDayKey;
  state.streamPromise = (async () => {
    await ensureChannelDirectory(channel);
    return createWriteStream(getLogFilePath(channel, currentDayKey), {
      flags: 'a',
      encoding: 'utf8',
    });
  })().catch((error) => {
    state.streamPromise = null;
    throw error;
  });

  return state.streamPromise;
}

async function appendChannelLogLine(channel, line) {
  const stream = await ensureChannelWriteStream(channel);

  await new Promise((resolve, reject) => {
    stream.write(`${line}\n`, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

async function readChannelLogDay({
  channel = 'main',
  dayKey = getCurrentLogDayKey(),
  limit = 300,
  maxBytes = 512 * 1024,
} = {}) {
  if (!isValidLogDayKey(dayKey)) {
    return [];
  }

  await ensureChannelDirectory(channel);
  await compressStaleChannelLogs(channel, getCurrentLogDayKey());

  const plainPath = getLogFilePath(channel, dayKey, false);
  const gzipPath = getLogFilePath(channel, dayKey, true);
  const isCurrentDay = dayKey === getCurrentLogDayKey();

  if (isCurrentDay) {
    return readLogEntriesFromPath({
      filePath: plainPath,
      compressed: false,
      limit,
      maxBytes,
    });
  }

  const plainEntries = await readLogEntriesFromPath({
    filePath: plainPath,
    compressed: false,
    limit,
    maxBytes,
  });
  if (plainEntries.length > 0) {
    return plainEntries;
  }

  return readLogEntriesFromPath({
    filePath: gzipPath,
    compressed: true,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 0,
    maxBytes: 0,
  });
}

export async function listLogDates(channel = 'main') {
  await ensureChannelDirectory(channel);
  await compressStaleChannelLogs(channel, getCurrentLogDayKey());

  const definition = getChannelDefinition(channel);
  const entries = await readdir(definition.directory, { withFileTypes: true }).catch(() => []);
  const uniqueDays = new Set();

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const match = entry.name.match(/^(?<day>\d{4}-\d{2}-\d{2})\.log(?:\.gz)?$/u);
    const dayKey = match?.groups?.day || '';
    if (dayKey) {
      uniqueDays.add(dayKey);
    }
  }

  return [...uniqueDays].sort((left, right) => right.localeCompare(left));
}

export async function readChannelLogs({
  channel = 'main',
  mode = 'recent',
  date = '',
  limit = 300,
  maxBytes = 512 * 1024,
} = {}) {
  const normalizedDate = String(date || '').trim();
  if (isValidLogDayKey(normalizedDate)) {
    return readChannelLogDay({
      channel,
      dayKey: normalizedDate,
      limit: mode === 'all' ? 0 : limit,
      maxBytes: mode === 'all' ? 0 : maxBytes,
    });
  }

  if (mode !== 'all') {
    return readChannelLogDay({
      channel,
      dayKey: getCurrentLogDayKey(),
      limit,
      maxBytes,
    });
  }

  const dayKeys = await listLogDates(channel);
  const entries = [];

  for (const dayKey of dayKeys) {
    const dayEntries = await readChannelLogDay({
      channel,
      dayKey,
      limit: 0,
      maxBytes: 0,
    });
    entries.push(...dayEntries);
  }

  return entries;
}

export async function readRecentLogs({
  limit = 300,
  maxBytes = 512 * 1024,
  filePath = files.botLog,
} = {}) {
  return readLogEntriesFromPath({
    filePath,
    compressed: false,
    limit,
    maxBytes,
  });
}

export async function readAllLogs({
  filePath = files.botLog,
} = {}) {
  return readLogEntriesFromPath({
    filePath,
    compressed: false,
    limit: 0,
    maxBytes: 0,
  });
}

function getEventBus(channel = 'main') {
  return getChannelDefinition(channel).eventBus;
}

export function subscribeToLogs(listener) {
  logEvents.on('entry', listener);
  return () => {
    logEvents.off('entry', listener);
  };
}

export function subscribeToPromoLogs(listener) {
  promoLogEvents.on('entry', listener);
  return () => {
    promoLogEvents.off('entry', listener);
  };
}

function writeLogEntry(message, level = 'INFO', {
  channel = 'main',
} = {}) {
  const definition = getChannelDefinition(channel);
  const entry = buildLogEntry(message, level);
  const writePromise = appendChannelLogLine(channel, entry.formatted)
    .catch((error) => {
      console.error(`Logger write failed: ${error.message}`);
    });

  if (definition.echoToConsole) {
    if (entry.level === 'ERROR') {
      console.error(entry.formatted);
    } else {
      console.log(entry.formatted);
    }
  }

  getEventBus(channel).emit('entry', {
    ...entry,
    channel,
  });

  return writePromise.then(() => entry);
}

export function logUserAction({
  userId,
  userTag,
  action,
  source,
  target = '',
  details = '',
} = {}) {
  const parts = [
    `USER_ACTION source=${source || 'unknown'}`,
    `action=${action || 'unknown'}`,
    `user=${userTag || 'unknown'} (${userId || 'unknown'})`,
  ];

  if (target) {
    parts.push(`target=${target}`);
  }

  if (details) {
    parts.push(`details=${details}`);
  }

  return logToFile(parts.join(' | '));
}

export function logToFile(message, level = 'INFO') {
  return writeLogEntry(message, level, { channel: 'main' });
}

export function logPromoRedeem(message, level = 'INFO') {
  return writeLogEntry(message, level, { channel: 'promo' });
}
