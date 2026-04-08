import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const srcDir = path.dirname(__filename);
export const projectRoot = path.resolve(srcDir, '..');

const resolveFromRoot = (...segments) => path.join(projectRoot, ...segments);
const parsePositiveIntEnv = (value, fallback) => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const files = {
  botLog: process.env.BOT_LOG_FILE
    ? path.resolve(process.env.BOT_LOG_FILE)
    : resolveFromRoot('bot.log'),
  parserScript: resolveFromRoot('src', 'code_parser.pyw'),
  ttsScript: resolveFromRoot('src', 'tts-ai.py'),
  mediaFolder: process.env.REDDIT_MEDIA_FOLDER
    ? path.resolve(process.env.REDDIT_MEDIA_FOLDER)
    : resolveFromRoot('storage', 'reddit-media'),
  lastPosts: process.env.REDDIT_LAST_POSTS_FILE
    ? path.resolve(process.env.REDDIT_LAST_POSTS_FILE)
    : resolveFromRoot('storage', 'last_posts.json'),
  moderationQueue: process.env.MODERATION_QUEUE_FILE
    ? path.resolve(process.env.MODERATION_QUEUE_FILE)
    : resolveFromRoot('storage', 'moderation_queue.json'),
  googleSheetsState: process.env.GOOGLE_SHEETS_STATE_FILE
    ? path.resolve(process.env.GOOGLE_SHEETS_STATE_FILE)
    : resolveFromRoot('storage', 'google_sheets.json'),
  redeemerAccounts: process.env.REDEEMER_ACCOUNTS_FILE
    ? path.resolve(process.env.REDEEMER_ACCOUNTS_FILE)
    : resolveFromRoot('storage', 'redeemer', 'accounts.json'),
  redeemerSessionsDir: process.env.REDEEMER_SESSIONS_DIR
    ? path.resolve(process.env.REDEEMER_SESSIONS_DIR)
    : resolveFromRoot('storage', 'redeemer', 'sessions'),
};

export const pythonBin = process.env.PYTHON_BIN
  || (process.platform === 'win32' ? 'python' : 'python3');

export const googleSheetsConfig = {
  serviceAccountFile: process.env.GOOGLE_SERVICE_ACCOUNT_FILE
    ? path.resolve(process.env.GOOGLE_SERVICE_ACCOUNT_FILE)
    : '',
  serviceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
  spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '',
  spreadsheetTitle: process.env.GOOGLE_SHEETS_SPREADSHEET_TITLE || 'Ayaka Bot Codes',
};

export const botConfig = {
  codeCheckIntervalMs: parsePositiveIntEnv(process.env.CODE_CHECK_INTERVAL_MS, 1_000_000),
  moderationCleanupIntervalMs: parsePositiveIntEnv(process.env.MODERATION_CLEANUP_INTERVAL_MS, 10 * 60 * 1000),
  moderationMessageTtlMs: parsePositiveIntEnv(process.env.MODERATION_MESSAGE_TTL_MS, 30 * 60 * 1000),
  maxCodesPerMessage: parsePositiveIntEnv(process.env.MAX_CODES_PER_MESSAGE, 5),
  subscriberDmDelayMs: parsePositiveIntEnv(process.env.SUBSCRIBER_DM_DELAY_MS, 1_000),
};

export const redeemerConfig = {
  defaultGame: process.env.REDEEMER_DEFAULT_GAME || 'genshin',
  encryptionKey: process.env.REDEEMER_ENCRYPTION_KEY || '',
};

export const logViewerConfig = {
  enabled: process.env.LOG_VIEWER_ENABLED === 'true',
  path: process.env.LOG_VIEWER_PATH || '/logs',
  title: process.env.LOG_VIEWER_TITLE || 'Ayaka Logs',
  token: process.env.LOG_VIEWER_TOKEN || '',
  recentLimit: parsePositiveIntEnv(process.env.LOG_VIEWER_RECENT_LIMIT, 300),
  recentBytes: parsePositiveIntEnv(process.env.LOG_VIEWER_RECENT_BYTES, 512 * 1024),
};

export const webConfig = {
  port: parsePositiveIntEnv(process.env.PORT, 3000),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || `http://localhost:${parsePositiveIntEnv(process.env.PORT, 3000)}`,
  redeemConnectTtlMs: parsePositiveIntEnv(process.env.REDEEM_CONNECT_TTL_MS, 15 * 60 * 1000),
};
