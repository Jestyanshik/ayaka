import path from 'node:path';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const srcDir = path.dirname(__filename);
export const projectRoot = path.resolve(srcDir, '..');

const resolveFromRoot = (...segments) => path.join(projectRoot, ...segments);
const isWindowsAbsolutePath = (value) => /^[A-Za-z]:[\\/]/u.test(String(value || '').trim());
const resolveEnvPath = (value, fallback = '', options = {}) => {
  const rawValue = String(value || '').trim();
  if (!rawValue) {
    return fallback;
  }

  if (process.platform !== 'win32' && isWindowsAbsolutePath(rawValue)) {
    const normalized = rawValue.replace(/\\/gu, '/');
    const basename = path.posix.basename(normalized);
    const fallbackDir = options.windowsPathFallbackDir
      ? path.resolve(options.windowsPathFallbackDir)
      : '';

    if (fallbackDir && basename) {
      const candidate = path.join(fallbackDir, basename);
      if (existsSync(candidate)) {
        return candidate;
      }
    }

    return fallback;
  }

  return path.resolve(rawValue);
};

const parsePositiveIntEnv = (value, fallback) => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseCsvEnv = (value) => (
  String(value || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
);

export const files = {
  logsRootDir: resolveFromRoot('storage', 'logs'),
  botLog: resolveEnvPath(process.env.BOT_LOG_FILE, resolveFromRoot('bot.log')),
  promoRedeemLog: resolveEnvPath(process.env.PROMO_REDEEM_LOG_FILE, resolveFromRoot('storage', 'logs', 'promo-redeem.log')),
  pm2OutLog: resolveEnvPath(process.env.PM2_OUT_LOG_FILE, path.join(os.homedir(), '.pm2', 'logs', 'ayaka-out.log')),
  pm2ErrorLog: resolveEnvPath(process.env.PM2_ERROR_LOG_FILE, path.join(os.homedir(), '.pm2', 'logs', 'ayaka-error.log')),
  parserScript: resolveFromRoot('src', 'code_parser.pyw'),
  mediaFolder: resolveEnvPath(process.env.REDDIT_MEDIA_FOLDER, resolveFromRoot('storage', 'reddit-media')),
  lastPosts: resolveEnvPath(process.env.REDDIT_LAST_POSTS_FILE, resolveFromRoot('storage', 'last_posts.json')),
  processedRedditPosts: resolveEnvPath(process.env.PROCESSED_REDDIT_POSTS_FILE, resolveFromRoot('storage', 'processed-reddit-posts.json')),
  googleSheetsState: resolveEnvPath(process.env.GOOGLE_SHEETS_STATE_FILE, resolveFromRoot('storage', 'google_sheets.json')),
  redeemerAccounts: resolveEnvPath(process.env.REDEEMER_ACCOUNTS_FILE, resolveFromRoot('storage', 'redeemer', 'accounts.json')),
  redeemerConnectRequests: resolveEnvPath(process.env.REDEEMER_CONNECT_REQUESTS_FILE, resolveFromRoot('storage', 'redeemer', 'connect_requests.json')),
  redeemerSessionsDir: resolveEnvPath(process.env.REDEEMER_SESSIONS_DIR, resolveFromRoot('storage', 'redeemer', 'sessions')),
  autoRedeemAttempts: resolveEnvPath(process.env.AUTO_REDEEM_ATTEMPTS_FILE, resolveFromRoot('storage', 'redeemer', 'auto-redeem-attempts.json')),
};

export const pythonBin = process.env.PYTHON_BIN
  || (process.platform === 'win32' ? 'python' : 'python3');

export const googleSheetsConfig = {
  serviceAccountFile: resolveEnvPath(
    process.env.GOOGLE_SERVICE_ACCOUNT_FILE,
    '',
    { windowsPathFallbackDir: resolveFromRoot('secrets') },
  ),
  serviceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
  spreadsheetId: process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '',
  spreadsheetTitle: process.env.GOOGLE_SHEETS_SPREADSHEET_TITLE || 'Ayaka Bot Codes',
};

export const botConfig = {
  codeCheckIntervalMs: parsePositiveIntEnv(process.env.CODE_CHECK_INTERVAL_MS, 1_000_000),
  maxCodesPerMessage: parsePositiveIntEnv(process.env.MAX_CODES_PER_MESSAGE, 5),
  subscriberDmDelayMs: parsePositiveIntEnv(process.env.SUBSCRIBER_DM_DELAY_MS, 1_000),
  subscriberNotificationsEnabled: process.env.SUBSCRIBER_NOTIFICATIONS_ENABLED === 'true',
};

export const redeemerConfig = {
  defaultGame: process.env.REDEEMER_DEFAULT_GAME || 'genshin',
  encryptionKey: process.env.REDEEMER_ENCRYPTION_KEY || '',
};

export const notificationConfig = {
  adminDmUserIds: parseCsvEnv(process.env.ADMIN_DM_USER_IDS),
  errorReportChannelId: String(process.env.ERROR_REPORT_CHANNEL_ID || '1507762689173229608').trim() || '1507762689173229608',
};

export const adminConfig = {
  allowedUserIds: parseCsvEnv(process.env.ADMIN_USER_IDS || process.env.ADMIN_DM_USER_IDS),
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
  publicBaseUrl: process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${parsePositiveIntEnv(process.env.PORT, 3000)}`,
  redeemConnectTtlMs: parsePositiveIntEnv(process.env.REDEEM_CONNECT_TTL_MS, 15 * 60 * 1000),
  uiPassword: process.env.WEB_UI_PASSWORD || '',
  uiSessionTtlSeconds: parsePositiveIntEnv(process.env.WEB_UI_SESSION_TTL_SECONDS, 7 * 24 * 60 * 60),
};

