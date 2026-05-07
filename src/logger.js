import { EventEmitter } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { files } from './config.js';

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
  timeZone: 'Europe/Moscow',
});

let writeStreamPromise;
const extraWriteStreamPromises = new Map();
let logSequence = 0;

async function ensureLogDirectory(filePath = files.botLog) {
  await mkdir(path.dirname(filePath), { recursive: true });
}

async function getWriteStream(filePath = files.botLog) {
  if (filePath === files.botLog) {
    if (!writeStreamPromise) {
      writeStreamPromise = (async () => {
        await ensureLogDirectory(filePath);
        return createWriteStream(filePath, {
          flags: 'a',
          encoding: 'utf8',
        });
      })().catch((error) => {
        writeStreamPromise = undefined;
        throw error;
      });
    }

    return writeStreamPromise;
  }

  if (!extraWriteStreamPromises.has(filePath)) {
    extraWriteStreamPromises.set(filePath, (async () => {
      await ensureLogDirectory(filePath);
      return createWriteStream(filePath, {
        flags: 'a',
        encoding: 'utf8',
      });
    })().catch((error) => {
      extraWriteStreamPromises.delete(filePath);
      throw error;
    }));
  }

  return extraWriteStreamPromises.get(filePath);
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

function getEventBus(channel = 'main') {
  return channel === 'promo' ? promoLogEvents : logEvents;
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

async function appendLogLine(line, filePath = files.botLog) {
  const stream = await getWriteStream(filePath);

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

async function readLogEntries({
  limit = 300,
  maxBytes = 512 * 1024,
  filePath = files.botLog,
} = {}) {
  try {
    await ensureLogDirectory(filePath);
    const fileHandle = await open(filePath, 'r');

    try {
      const stats = await fileHandle.stat();
      const shouldReadAll = !Number.isFinite(maxBytes) || maxBytes <= 0;
      const start = shouldReadAll ? 0 : Math.max(0, stats.size - maxBytes);
      const buffer = Buffer.alloc(stats.size - start);

      if (buffer.length > 0) {
        await fileHandle.read(buffer, 0, buffer.length, start);
      }

      const raw = buffer.toString('utf8');
      const lines = raw
        .split(/\r?\n/u)
        .filter(Boolean);

      const limitedLines = Number.isFinite(limit) && limit > 0
        ? lines.slice(-limit)
        : lines;

      return parseLogLines(limitedLines);
    } finally {
      await fileHandle.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

export async function readRecentLogs({
  limit = 300,
  maxBytes = 512 * 1024,
  filePath = files.botLog,
} = {}) {
  return readLogEntries({
    limit,
    maxBytes,
    filePath,
  });
}

export async function readAllLogs({
  filePath = files.botLog,
} = {}) {
  return readLogEntries({
    limit: 0,
    maxBytes: 0,
    filePath,
  });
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
  filePath = files.botLog,
  echoToConsole = true,
  emitToViewer = false,
  channel = 'main',
} = {}) {
  const entry = buildLogEntry(message, level);
  const writePromise = appendLogLine(entry.formatted, filePath)
    .catch((error) => {
      console.error(`Logger write failed: ${error.message}`);
    });

  if (echoToConsole) {
    if (entry.level === 'ERROR') {
      console.error(entry.formatted);
    } else {
      console.log(entry.formatted);
    }
  }

  if (emitToViewer) {
    getEventBus(channel).emit('entry', {
      ...entry,
      channel,
    });
  }

  return writePromise.then(() => entry);
}

export function logToFile(message, level = 'INFO') {
  return writeLogEntry(message, level, {
    filePath: files.botLog,
    echoToConsole: true,
    emitToViewer: true,
    channel: 'main',
  });
}

export function logPromoRedeem(message, level = 'INFO') {
  return writeLogEntry(message, level, {
    filePath: files.promoRedeemLog,
    echoToConsole: false,
    emitToViewer: true,
    channel: 'promo',
  });
}
