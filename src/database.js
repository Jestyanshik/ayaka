import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { google } from 'googleapis';
import { EMBED_LIMIT } from './consts.js';
import { files, googleSheetsConfig } from './config.js';
import { sendErrorReport } from './discordClient.js';
import { logToFile } from './logger.js';
import { normalizeCodeValue } from './codeIdentity.js';
import { formatSheetDate, normalizeSheetTimestamp, parseSheetDateMs } from './sheetDate.js';
import { getRedeemGame } from './redeemer/constants.js';
import {
  checkPromoValidationCache,
  listDuePromoValidationCandidates,
  rememberPromoValidationCandidate,
} from './promoValidationCache.js';

const SHEET_NAMES = {
  Genshin_Impact_Codes: 'genshin_codes',
  Honkai_Star_Rail_Codes: 'hsr_codes',
  Zenless_Zone_Zero_Codes: 'zzz_codes',
  Subscribers: 'subscribers',
  RedeemerAccounts: 'redeemer_accounts',
};
const SHEET_HEADERS = {
  codes: [['Code', 'Contents', 'AddedAt', 'Posted to Discord', 'Posted at', 'Source', 'Active', 'Redeem status', 'Checked at', 'Post reason']],
  subscribers: [[
    'Username',
    'UserId',
    'GI Notifications',
    'HSR Notifications',
    'ZZZ Notifications',
    'Auto Check-In',
    'Auto Redeem',
    'Reconnect DM',
    'Subscribed At',
    'Last Notification',
    'Notification Status',
    'DM Failures',
  ]],
  redeemerAccounts: [[
    'Account ID',
    'Username',
    'Discord id',
    'Games',
    'Server',
    'Encrypted session',
    'Connected at',
    'Last session save',
    'Last redeem attempt',
    'Last session check at',
    'Status updated at',
    'Status',
    'Status details',
  ]],
};

const REDEEMER_ACCOUNT_SHEET_COLUMN_COUNT = SHEET_HEADERS.redeemerAccounts[0].length;
const REDEEMER_ACCOUNT_SHEET_LAST_COLUMN = columnNumberToLetters(REDEEMER_ACCOUNT_SHEET_COLUMN_COUNT);
const REDEEMER_ACCOUNT_SHEET_REPAIR_READ_LAST_COLUMN = 'Z';
const REDEEMER_ACCOUNT_SHEET_EXTRA_CLEAR_START_COLUMN = 'N';

let sheetsClientPromise;
let driveClientPromise;
let spreadsheetIdPromise;
let sheetsReadyPromise;
let sheetsStateWriteQueue = Promise.resolve();
let redeemerAccountRowsCache = null;
let googleRequestQueue = Promise.resolve();
let googleRequestNextAllowedAt = 0;
let googleQuotaCooldownUntil = 0;
let lastQuotaWarningAt = 0;
let spreadsheetMetadataCache = null;
const sheetPresentationEnsuredAt = new Map();
const promoSheetSortLastRunAt = new Map();
const promoSheetSortDebounceState = new Map();
const GOOGLE_RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const GOOGLE_RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
]);
const GOOGLE_REQUEST_TIMEOUT_MS = 20_000;
const GOOGLE_REQUEST_BASE_SPACING_MS = 450;
const GOOGLE_REQUEST_SPACING_JITTER_MS = 250;
const GOOGLE_QUOTA_COOLDOWN_MS = 45_000;
const GOOGLE_QUOTA_LOG_INTERVAL_MS = 30_000;
const SPREADSHEET_METADATA_TTL_MS = 10 * 60_000;
const SHEET_PRESENTATION_TTL_MS = 15 * 60_000;
const PROMO_SHEET_SORT_DEBOUNCE_MS = 45_000;
const PROMO_CODE_VALIDATION_RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const PROMO_CODE_PATTERN = /^[A-Z0-9]{5,20}$/u;
const BLOCKED_CODE_SUBSTRINGS = [
  'FUCK',
  'SHIT',
  'BITCH',
  'CUNT',
  'NIGGER',
  'NIGGA',
  'WHORE',
  'SLUT',
  'PENIS',
  'VAGINA',
  'HITLER',
];
const KNOWN_ALPHA_ONLY_PROMO_CODES = new Set([
  'GENSHINGIFT',
  'STARRAILGIFT',
  'ZZZGIFT',
]);
const SUBSCRIBER_BOOLEAN_COLUMN_START = 2;
const SUBSCRIBER_BOOLEAN_COLUMN_END = 8;
const SUBSCRIBER_HEADER_NOTES = [
  '',
  '',
  'Receive Genshin promo codes.',
  'Receive Honkai: Star Rail promo codes.',
  'Receive Zenless Zone Zero promo codes.',
  'Run daily HoYoLab check-in automatically.',
  'Redeem active promo codes automatically.',
  'Receive a DM when a saved HoYoverse session expires and needs reconnect.',
  'When the subscriber first appeared in the sheet.',
  'When Ayaka last sent a notification DM.',
  'Readable notification delivery state.',
  'How many DM delivery failures happened in a row.',
];

function parsePromoCodes(data) {
  return data
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [code, ...descriptionParts] = line.split('+');
      return {
        code: normalizePromoCodeToken(code),
        description: descriptionParts.join('+').trim() || '',
      };
    })
    .filter(({ code }) => Boolean(code));
}

function normalizePromoCodeToken(value) {
  const normalized = normalizeCodeValue(value);

  if (!normalized) {
    return '';
  }

  if (!PROMO_CODE_PATTERN.test(normalized)) {
    return '';
  }

  if (BLOCKED_CODE_SUBSTRINGS.some((blocked) => normalized.includes(blocked))) {
    return '';
  }

  return normalized;
}

function formatAddedAt(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');

  return [
    `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  ].join(' ');
}

function columnNumberToLetters(columnNumber) {
  let value = Number(columnNumber);
  let letters = '';

  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }

  return letters || 'A';
}

function isLikelyDiscordUserId(value) {
  return /^\d{15,20}$/u.test((value || '').trim());
}

function isLikelyAddedAt(value) {
  return /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}(?::\d{2})?$/u.test((value || '').trim());
}

function normalizeSource(source, fallback = '') {
  return (source || fallback || '').trim();
}

function parseFailuresCount(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function normalizeBooleanCellValue(value, fallback = 'FALSE') {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (['TRUE', 'ON', '1', 'YES'].includes(normalized)) {
    return 'TRUE';
  }

  if (['FALSE', 'OFF', '0', 'NO'].includes(normalized)) {
    return 'FALSE';
  }

  if (normalized === 'TRUE' || normalized === 'FALSE') {
    return normalized;
  }

  return fallback;
}

function booleanCellToPrimitive(value, fallback = true) {
  const normalized = normalizeBooleanCellValue(value, fallback ? 'TRUE' : 'FALSE');
  return normalized === 'TRUE';
}

function booleanCellToDisplayValue(value, fallback = true) {
  return booleanCellToPrimitive(value, fallback) ? 'ON' : 'OFF';
}

function isMeaningfulSubscriberCell(value) {
  return String(value ?? '').trim() !== '';
}

function hasSubscriberIdentity(rawRow) {
  const row = Array.isArray(rawRow) ? rawRow : [];
  return Boolean(String(row[0] ?? '').trim() || String(row[1] ?? '').trim());
}

function parseSubscriberRawRow(rawRow, index) {
  const row = Array.isArray(rawRow) ? rawRow : [];
  const rowNumber = index + 2;
  const hasModernSchema = row.length >= 12;
  const hasLegacyStructuredSchema = row.length >= 6 && isLikelyDiscordUserId(row[1]);
  const hasLegacyTwoColumnRow = row.length === 2 && isLikelyDiscordUserId(row[0]) && isLikelyAddedAt(row[1]);

  const username = (
    hasModernSchema || hasLegacyStructuredSchema
      ? row[0]
      : hasLegacyTwoColumnRow
        ? ''
        : ''
  )?.trim() || '';
  const userId = (
    hasModernSchema || hasLegacyStructuredSchema
      ? row[1]
      : hasLegacyTwoColumnRow
        ? row[0]
        : ''
  )?.trim() || '';

  const genericNotifications = normalizeBooleanCellValue(row[2], 'TRUE') === 'TRUE';
  const codeNotificationsGI = hasModernSchema
    ? normalizeBooleanCellValue(row[2], 'TRUE') === 'TRUE'
    : hasLegacyStructuredSchema
      ? genericNotifications
      : true;
  const codeNotificationsHSR = hasModernSchema
    ? normalizeBooleanCellValue(row[3], 'TRUE') === 'TRUE'
    : hasLegacyStructuredSchema
      ? genericNotifications
      : true;
  const codeNotificationsZZZ = hasModernSchema
    ? normalizeBooleanCellValue(row[4], 'TRUE') === 'TRUE'
    : hasLegacyStructuredSchema
      ? genericNotifications
      : true;
  const autoCheckIn = hasModernSchema
    ? normalizeBooleanCellValue(row[5], 'TRUE') === 'TRUE'
    : hasLegacyStructuredSchema
      ? normalizeBooleanCellValue(row[3], 'TRUE') === 'TRUE'
      : true;
  const autoCodeRedemption = hasModernSchema
    ? normalizeBooleanCellValue(row[6], 'TRUE') === 'TRUE'
    : hasLegacyStructuredSchema
      ? normalizeBooleanCellValue(row[4], 'TRUE') === 'TRUE'
      : true;
  const sessionErrorDm = hasModernSchema
    ? normalizeBooleanCellValue(row[7], 'TRUE') === 'TRUE'
    : true;
  const addedAt = (
    hasModernSchema
      ? row[8]
      : hasLegacyStructuredSchema
        ? row[5]
        : hasLegacyTwoColumnRow
          ? row[1]
          : ''
  )?.trim() || '';
  const lastDeliveredAt = (
    hasModernSchema
      ? row[9]
      : hasLegacyStructuredSchema && row.length >= 7
        ? row[6]
        : ''
  )?.trim() || '';
  const deliveryStatus = normalizeSubscriberStatusForDisplay(
    hasModernSchema
      ? row[10]?.trim() || ''
      : hasLegacyStructuredSchema && row.length >= 8
        ? row[7]?.trim() || ''
        : '',
    lastDeliveredAt,
  );
  const failuresCount = hasModernSchema
    ? parseFailuresCount(row[11])
    : hasLegacyStructuredSchema && row.length >= 9
      ? parseFailuresCount(row[8])
      : 0;

  return {
    rowNumber,
    username,
    userId,
    codeNotificationsGI,
    codeNotificationsHSR,
    codeNotificationsZZZ,
    codeNotifications: codeNotificationsGI || codeNotificationsHSR || codeNotificationsZZZ,
    autoCheckIn,
    autoCodeRedemption,
    sessionErrorDm,
    addedAt,
    lastDeliveredAt,
    deliveryStatus,
    failuresCount,
    rawRow: [...row],
  };
}

function parseSubscriberNotificationStatus(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) {
    return 'never_sent';
  }

  if (['ok', 'true', 'on', '1', 'sent', 'success'].includes(normalized)) {
    return 'ok';
  }

  if (['failed', 'false', 'off', '0', 'error'].includes(normalized)) {
    return 'failed';
  }

  if (['never_sent', 'never sent', 'not sent', 'no notifications', 'never'].includes(normalized)) {
    return 'never_sent';
  }

  return normalized;
}

function formatSubscriberNotificationStatus(value) {
  switch (parseSubscriberNotificationStatus(value)) {
    case 'ok':
      return 'OK';
    case 'failed':
      return 'Failed';
    case 'never_sent':
    default:
      return 'Never Sent';
  }
}

function normalizeSubscriberStatusForDisplay(notificationStatus, lastNotification = '') {
  const normalizedStatus = parseSubscriberNotificationStatus(notificationStatus);
  if (!parseDisplayDateTime(lastNotification) && normalizedStatus === 'ok') {
    return 'never_sent';
  }

  return normalizedStatus;
}

function parseDisplayDateTime(value) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    return null;
  }

  const directParsed = Date.parse(normalized);
  if (Number.isFinite(directParsed)) {
    return new Date(directParsed);
  }

  const match = normalized.match(/^(\d{2})\.(\d{2})\.(\d{4})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?$/u);
  if (!match) {
    return null;
  }

  const [, day, month, year, hours = '00', minutes = '00', seconds = '00'] = match;
  const parsed = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hours),
    Number(minutes),
    Number(seconds),
  );

  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatReadableDateTime(value, fallback = 'Never') {
  const parsed = value instanceof Date ? value : parseDisplayDateTime(value);
  if (!parsed) {
    return fallback;
  }

  const pad = (entry) => String(entry).padStart(2, '0');
  return `${pad(parsed.getDate())}.${pad(parsed.getMonth() + 1)}.${parsed.getFullYear()} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function buildSubscriberRowValues({
  username = '',
  userId = '',
  codeNotificationsGI = 'TRUE',
  codeNotificationsHSR = 'TRUE',
  codeNotificationsZZZ = 'TRUE',
  autoCheckIn = 'TRUE',
  autoCodeRedemption = 'TRUE',
  sessionErrorDm = 'TRUE',
  subscribedAt = '',
  lastNotification = '',
  notificationStatus = 'never_sent',
  failuresCount = 0,
}) {
  const effectiveNotificationStatus = normalizeSubscriberStatusForDisplay(notificationStatus, lastNotification);
  return [
    String(username || '').trim(),
    String(userId || '').trim(),
    booleanCellToDisplayValue(codeNotificationsGI, true),
    booleanCellToDisplayValue(codeNotificationsHSR, true),
    booleanCellToDisplayValue(codeNotificationsZZZ, true),
    booleanCellToDisplayValue(autoCheckIn, true),
    booleanCellToDisplayValue(autoCodeRedemption, true),
    booleanCellToDisplayValue(sessionErrorDm, true),
    formatReadableDateTime(subscribedAt, 'Never'),
    formatReadableDateTime(lastNotification, 'Not Sent'),
    formatSubscriberNotificationStatus(effectiveNotificationStatus || 'never_sent') || 'No Notifications',
    String(parseFailuresCount(failuresCount)),
  ];
}

function getDescriptionScore(description) {
  const normalized = description.trim();
  const lowered = normalized.toLowerCase();

  if (!normalized) {
    return 0;
  }
  if (lowered === 'reward details unavailable') {
    return 1;
  }
  if (lowered.startsWith('discovered:') || lowered === 'active' || lowered === 'expired') {
    return 2;
  }
  if (normalized.includes(',') || /\d/.test(normalized)) {
    return 5;
  }

  return 3;
}

function isSuspiciousCodeDescription(description) {
  const normalized = String(description || '').trim();
  if (!normalized) {
    return false;
  }

  const lowered = normalized.toLowerCase();
  const suspiciousFragments = [
    'parseint(',
    'includes(',
    'appendchild',
    'childnodes',
    'contentsunwrap',
    'copyright',
    'function(',
    '=>',
    '</',
    '&&',
    '||',
    '?>',
  ];

  if (suspiciousFragments.some((fragment) => lowered.includes(fragment))) {
    return true;
  }

  if (/[<>{}\[\]\\]|==|===|!==/u.test(normalized)) {
    return true;
  }

  if (normalized.length > 120 && (normalized.match(/,/gu) || []).length === 0) {
    return true;
  }

  const compact = normalized.replace(/\s+/gu, '');
  if (compact.length > 80 && !/\d/u.test(normalized) && normalized.indexOf(',') === -1) {
    return true;
  }

  const lowValueLabels = new Set([
    'zzz.gg',
    'seria moe',
    'gamingonphone',
    'beebom',
    'arca live',
    'dexerto',
    'gamespot',
    'game zoom',
    'fandom',
    'copy',
  ]);

  return lowValueLabels.has(lowered);
}

function isRewardLikeDescription(description) {
  const normalized = String(description || '').trim();
  if (!normalized) {
    return false;
  }

  const lowered = normalized.toLowerCase();
  return normalized.includes(',')
    || /\d/u.test(normalized)
    || lowered.includes('reward')
    || lowered.includes('primogem')
    || lowered.includes('stellar jade')
    || lowered.includes('polychrome')
    || lowered.includes('mora')
    || lowered.includes('enhancement ore');
}

function isSuspiciousParserCodeEntry(code, description, source) {
  const normalizedSource = normalizeSource(source).toLowerCase();
  if (normalizedSource !== 'parser') {
    return false;
  }

  const normalizedCode = normalizePromoCodeToken(code);
  if (!normalizedCode) {
    return true;
  }

  if (/^[A-Z]+$/u.test(normalizedCode)) {
    return !KNOWN_ALPHA_ONLY_PROMO_CODES.has(normalizedCode) && !isRewardLikeDescription(description);
  }

  return false;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function shouldRetryGoogleRequest(error) {
  const status = error?.code ?? error?.status ?? error?.response?.status;
  const errorCode = error?.cause?.code ?? error?.error?.code ?? error?.errno;
  const message = String(error?.message || '').toLowerCase();

  return GOOGLE_RETRYABLE_STATUS_CODES.has(status)
    || GOOGLE_RETRYABLE_ERROR_CODES.has(errorCode)
    || message.includes('timed out');
}

function isQuotaGoogleRequestError(error) {
  const status = error?.code ?? error?.status ?? error?.response?.status;
  const message = String(error?.message || '').toLowerCase();
  return status === 429
    || message.includes('quota exceeded')
    || message.includes('rate limit');
}

async function runQueuedGoogleRequest(request, label) {
  const run = async () => {
    const waitUntil = Math.max(googleRequestNextAllowedAt, googleQuotaCooldownUntil);
    const delayMs = waitUntil - Date.now();
    if (delayMs > 0) {
      await sleep(delayMs);
    }

    try {
      return await Promise.race([
        request(),
        new Promise((_, reject) => {
          setTimeout(() => {
            const timeoutError = new Error(`${label} timed out after ${GOOGLE_REQUEST_TIMEOUT_MS}ms.`);
            timeoutError.code = 'ETIMEDOUT';
            reject(timeoutError);
          }, GOOGLE_REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      googleRequestNextAllowedAt = Date.now()
        + GOOGLE_REQUEST_BASE_SPACING_MS
        + Math.floor(Math.random() * GOOGLE_REQUEST_SPACING_JITTER_MS);
    }
  };

  const queuedRequest = googleRequestQueue.then(run, run);
  googleRequestQueue = queuedRequest.catch(() => {});
  return queuedRequest;
}

async function runGoogleRequest(request, { retries = 4, label = 'Google API request' } = {}) {
  let attempt = 0;

  while (true) {
    try {
      return await runQueuedGoogleRequest(request, label);
    } catch (error) {
      if (attempt >= retries || !shouldRetryGoogleRequest(error)) {
        logToFile(`[sheet-sync] ${label} failed permanently: ${error.message}`, 'ERROR').catch(() => {});
        sendErrorReport(`[sheet-sync] ${label} failed permanently: ${error.stack || error.message}`, {
          title: 'Google Sheets sync failure',
          fileName: 'google-sheets-sync-failure.txt',
        }).catch(() => {});
        throw error;
      }

      const quotaError = isQuotaGoogleRequestError(error);
      if (quotaError) {
        googleQuotaCooldownUntil = Math.max(googleQuotaCooldownUntil, Date.now() + GOOGLE_QUOTA_COOLDOWN_MS);
      }

      const delayMs = (quotaError ? GOOGLE_QUOTA_COOLDOWN_MS : Math.min(1500 * (2 ** attempt), 10_000))
        + Math.floor(Math.random() * 1000);
      const shouldLogWarning = !quotaError || Date.now() - lastQuotaWarningAt >= GOOGLE_QUOTA_LOG_INTERVAL_MS;
      if (shouldLogWarning) {
        if (quotaError) {
          lastQuotaWarningAt = Date.now();
        }
        console.warn(
          `${label} failed (attempt ${attempt + 1}/${retries + 1}). Retrying in ${delayMs}ms...`,
        );
        logToFile(`[sheet-sync] ${label} failed (attempt ${attempt + 1}/${retries + 1}): ${error.message}. Retrying in ${delayMs}ms.`, 'WARN').catch(() => {});
      }
      await sleep(delayMs);
      attempt += 1;
    }
  }
}

async function ensureStateFile() {
  await mkdir(path.dirname(files.googleSheetsState), { recursive: true });

  try {
    await readFile(files.googleSheetsState, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      await writeFile(files.googleSheetsState, '{}', 'utf8');
      return;
    }

    throw error;
  }
}

async function readStateFile() {
  await ensureStateFile();
  const raw = await readFile(files.googleSheetsState, 'utf8');

  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function writeStateFile(state) {
  sheetsStateWriteQueue = sheetsStateWriteQueue.then(async () => {
    await ensureStateFile();
    await writeFile(files.googleSheetsState, JSON.stringify(state, null, 2), 'utf8');
  });

  return sheetsStateWriteQueue;
}

async function getGoogleCredentials() {
  if (googleSheetsConfig.serviceAccountJson) {
    return JSON.parse(googleSheetsConfig.serviceAccountJson);
  }

  if (googleSheetsConfig.serviceAccountFile) {
    const raw = await readFile(googleSheetsConfig.serviceAccountFile, 'utf8');
    return JSON.parse(raw);
  }

  throw new Error(
    'Google Sheets credentials are not configured. Set GOOGLE_SERVICE_ACCOUNT_FILE or GOOGLE_SERVICE_ACCOUNT_JSON.',
  );
}

async function getSheetsClient() {
  if (!sheetsClientPromise) {
    sheetsClientPromise = (async () => {
      const credentials = await getGoogleCredentials();
      const auth = new google.auth.GoogleAuth({
        credentials,
        scopes: [
          'https://www.googleapis.com/auth/spreadsheets',
          'https://www.googleapis.com/auth/drive.file',
        ],
      });

      return google.sheets({ version: 'v4', auth });
    })();
  }

  return sheetsClientPromise;
}

async function getDriveClient() {
  if (!driveClientPromise) {
    driveClientPromise = (async () => {
      const credentials = await getGoogleCredentials();
      const auth = new google.auth.GoogleAuth({
        credentials,
        scopes: [
          'https://www.googleapis.com/auth/spreadsheets',
          'https://www.googleapis.com/auth/drive.file',
        ],
      });

      return google.drive({ version: 'v3', auth });
    })();
  }

  return driveClientPromise;
}

function invalidateSpreadsheetMetadataCache() {
  spreadsheetMetadataCache = null;
}

async function getSpreadsheetMetadata(sheets, spreadsheetId, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (
    !forceRefresh
    && spreadsheetMetadataCache?.spreadsheetId === spreadsheetId
    && now - spreadsheetMetadataCache.loadedAt < SPREADSHEET_METADATA_TTL_MS
  ) {
    return spreadsheetMetadataCache.metadata;
  }

  const metadata = await runGoogleRequest(
    () => sheets.spreadsheets.get({ spreadsheetId }),
    { label: 'Load spreadsheet metadata' },
  );
  spreadsheetMetadataCache = {
    spreadsheetId,
    loadedAt: now,
    metadata,
  };
  return metadata;
}

async function ensureSheetExists(sheets, spreadsheetId, sheetTitle) {
  const spreadsheet = await getSpreadsheetMetadata(sheets, spreadsheetId);
  const existingSheets = spreadsheet.data.sheets ?? [];
  const found = existingSheets.some((sheet) => sheet.properties?.title === sheetTitle);

  if (!found) {
    await runGoogleRequest(
      () => sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: sheetTitle,
                },
              },
            },
          ],
        },
      }),
      { label: `Create sheet ${sheetTitle}` },
    );
    invalidateSpreadsheetMetadataCache();
  }

  const expectedHeaders = sheetTitle === SHEET_NAMES.Subscribers
    ? SHEET_HEADERS.subscribers
    : sheetTitle === SHEET_NAMES.RedeemerAccounts
      ? SHEET_HEADERS.redeemerAccounts
      : SHEET_HEADERS.codes;
  const lastColumn = columnNumberToLetters(expectedHeaders[0]?.length || 1);
  const range = `${sheetTitle}!A1:${lastColumn}1`;
  const headerResponse = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    }),
    { label: `Read headers for ${sheetTitle}` },
  ).catch(() => ({ data: {} }));

  const currentHeader = headerResponse.data.values ?? [];
  const headerMatches = JSON.stringify(currentHeader) === JSON.stringify(expectedHeaders);

  if (!headerMatches) {
    await runGoogleRequest(
      () => sheets.spreadsheets.values.update({
        spreadsheetId,
        range,
        valueInputOption: 'RAW',
        requestBody: {
          values: expectedHeaders,
        },
      }),
      { label: `Write headers for ${sheetTitle}` },
    );
  }

  if (sheetTitle === SHEET_NAMES.Subscribers) {
    await ensureSubscriberSheetPresentationSafely(sheets, spreadsheetId);
  }

  if (sheetTitle === SHEET_NAMES.RedeemerAccounts) {
    await ensureRedeemerAccountsSheetPresentationSafely(sheets, spreadsheetId);
  }
}

async function createSpreadsheet() {
  try {
    const sheets = await getSheetsClient();
    const drive = await getDriveClient();
    const file = await runGoogleRequest(
      () => drive.files.create({
        requestBody: {
          name: googleSheetsConfig.spreadsheetTitle,
          mimeType: 'application/vnd.google-apps.spreadsheet',
        },
        fields: 'id',
      }),
      { label: 'Create Google spreadsheet' },
    );

    const spreadsheetId = file.data.id;
    if (!spreadsheetId) {
      throw new Error('Google Sheets API did not return a spreadsheet ID.');
    }

    const state = await readStateFile();
    state.spreadsheetId = spreadsheetId;
    await writeStateFile(state);

    for (const sheetTitle of Object.values(SHEET_NAMES)) {
      await ensureSheetExists(sheets, spreadsheetId, sheetTitle);
    }

    return spreadsheetId;
  } catch (error) {
    if (error?.code === 403) {
      throw new Error(
        'Unable to auto-create Google Sheets storage. Enable Google Drive API for this project or create a spreadsheet manually, share it with the service account, and set GOOGLE_SHEETS_SPREADSHEET_ID.',
      );
    }

    throw error;
  }
}

async function getSpreadsheetId() {
  if (!spreadsheetIdPromise) {
    spreadsheetIdPromise = (async () => {
      if (googleSheetsConfig.spreadsheetId) {
        return googleSheetsConfig.spreadsheetId;
      }

      const state = await readStateFile();
      if (state.spreadsheetId) {
        return state.spreadsheetId;
      }

      return createSpreadsheet();
    })();
  }

  return spreadsheetIdPromise;
}

async function ensureSheetsReady() {
  if (!sheetsReadyPromise) {
    sheetsReadyPromise = (async () => {
      const sheets = await getSheetsClient();
      const spreadsheetId = await getSpreadsheetId();

      for (const sheetTitle of Object.values(SHEET_NAMES)) {
        await ensureSheetExists(sheets, spreadsheetId, sheetTitle);
      }

      await repairRedeemerAccountsSheetSchema(sheets, spreadsheetId);
      await ensureSubscriberSheetPresentationSafely(sheets, spreadsheetId);
      await ensureRedeemerAccountsSheetPresentationSafely(sheets, spreadsheetId);

      return { sheets, spreadsheetId };
    })().catch((error) => {
      sheetsReadyPromise = undefined;
      throw error;
    });
  }

  return sheetsReadyPromise;
}

async function getExistingCodes(sheets, spreadsheetId, sheetTitle) {
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:J`,
    }),
    { label: `Read existing codes from ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  return new Map(
    rows
      .map((row, index) => ({
        rowNumber: index + 2,
        code: normalizePromoCodeToken(row[0]),
        description: row[1]?.trim() || '',
        addedAt: row[2]?.trim() || '',
        sentRaw: row[3],
        sentAt: row[4]?.trim() || '',
        source: row[5]?.trim() || '',
        active: row[6]?.trim() || '',
        redeemStatus: row[7]?.trim() || '',
        checkedAt: row[8]?.trim() || '',
        postReason: row[9]?.trim() || '',
      }))
      .filter((row) => row.code)
      .map((row) => [row.code, row]),
  );
}

async function appendCodes(sheets, spreadsheetId, sheetTitle, rows) {
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${sheetTitle}!A:J`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: rows,
      },
    }),
    { label: `Append codes to ${sheetTitle}` },
  );

  const rowNumbers = parseUpdatedRowNumbers(response.data.updates?.updatedRange || '');
  if (rowNumbers.length > 0) {
    await formatBooleanColumnCells(
      sheets,
      spreadsheetId,
      sheetTitle,
      rowNumbers.map((rowNumber) => ({ rowNumber, value: 'FALSE' })),
      3,
      'sent status',
    );
  }
  return rowNumbers;
}

async function updateCodeDescriptions(sheets, spreadsheetId, sheetTitle, updates) {
  if (updates.length === 0) {
    return;
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'RAW',
        data: updates.flatMap(({ rowNumber, description, source }) => {
          const batchItems = [];

          if (description !== undefined) {
            batchItems.push({
              range: `${sheetTitle}!B${rowNumber}`,
              values: [[description]],
            });
          }

          if (source !== undefined) {
            batchItems.push({
              range: `${sheetTitle}!F${rowNumber}`,
              values: [[source]],
            });
          }

          return batchItems;
        }),
      },
    }),
    { label: `Update descriptions in ${sheetTitle}` },
  );
}

async function getPendingCodes(sheets, spreadsheetId, sheetTitle) {
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:J`,
    }),
    { label: `Read pending codes from ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  const finalizedStatuses = new Set([
    'expired',
    'invalid',
    'unusable',
    'max_usage_reached',
  ]);
  const gameKey = getPromoValidationGameKeyForSheet(sheetTitle);

  let normalizedRows = rows
    .map((row, index) => ({
      rowNumber: index + 2,
      code: normalizePromoCodeToken(row[0]),
      description: row[1]?.trim() || '',
      addedAt: row[2]?.trim() || '',
      sent: String(row[3] ?? '').toLowerCase() === 'true',
      sentAt: row[4]?.trim() || '',
      source: row[5]?.trim() || '',
      active: row[6]?.trim() || '',
      redeemStatus: row[7]?.trim() || '',
      checkedAt: row[8]?.trim() || '',
      postReason: row[9]?.trim() || '',
    }))
    .filter((row) => Boolean(row.code));

  if (gameKey) {
    const existingCodes = new Set(normalizedRows.map((row) => row.code));
    const dueCacheCandidates = (await listDuePromoValidationCandidates(gameKey))
      .filter((entry) => !existingCodes.has(entry.code))
      .slice(0, EMBED_LIMIT);

    if (dueCacheCandidates.length > 0) {
      const addedAt = formatAddedAt();
      normalizedRows = [
        ...normalizedRows,
        ...dueCacheCandidates.map((entry, index) => ({
          rowNumber: -(index + 1),
          code: entry.code,
          description: entry.description || '',
          addedAt: entry.discoveredAt || addedAt,
          sent: false,
          sentAt: '',
          source: entry.source || 'validation-cache',
          active: '',
          redeemStatus: '',
          checkedAt: '',
          postReason: 'pending_validation_retry',
        })),
      ];
      logToFile(
        `Queued ${dueCacheCandidates.length} cached promo validation candidate(s) for ${gameKey}: ${dueCacheCandidates.map((entry) => entry.code).join(', ')}`,
      ).catch(() => {});
    }
  }

  const sentCodes = new Set(
    normalizedRows
      .filter((row) => row.sent)
      .map((row) => row.code),
  );
  const dedupedPendingRows = new Map();

  for (const row of normalizedRows) {
    if (row.sent || sentCodes.has(row.code)) {
      continue;
    }

    const normalizedStatus = String(row.redeemStatus || '').trim().toLowerCase();
    const hasValidationStatus = Boolean(normalizedStatus);
    const isNonLiveUnpostedSheetRow = hasValidationStatus && !row.sent;

    if (
      isPromoCodeValidationRetryStatus(normalizedStatus)
      && isPromoCodeValidationCooldownActive(row.checkedAt)
      && !isNonLiveUnpostedSheetRow
    ) {
      continue;
    }

    if (gameKey) {
      const cacheCheck = await checkPromoValidationCache(gameKey, row.code);
      if (cacheCheck.skip && !isNonLiveUnpostedSheetRow) {
        continue;
      }
    }

    if (finalizedStatuses.has(normalizedStatus) && !isNonLiveUnpostedSheetRow) {
      continue;
    }

    dedupedPendingRows.set(row.code, row);
  }

  return [...dedupedPendingRows.values()];
}

async function cleanSuspiciousCodeDescriptionsInSheet(sheetTitle) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:J`,
    }),
    { label: `Read codes for description cleanup from ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  const updates = rows
    .map((row, index) => ({
      rowNumber: index + 2,
      code: normalizePromoCodeToken(row[0]),
      description: row[1]?.trim() || '',
    }))
    .filter((row) => row.code && isSuspiciousCodeDescription(row.description))
    .map((row) => ({
      rowNumber: row.rowNumber,
      description: '',
    }));

  if (updates.length === 0) {
    return 0;
  }

  await updateCodeDescriptions(sheets, spreadsheetId, sheetTitle, updates);
  return updates.length;
}

async function cleanSuspiciousCodeDescriptions() {
  const [genshin, hsr, zzz] = await Promise.all([
    cleanSuspiciousCodeDescriptionsInSheet(SHEET_NAMES.Genshin_Impact_Codes),
    cleanSuspiciousCodeDescriptionsInSheet(SHEET_NAMES.Honkai_Star_Rail_Codes),
    cleanSuspiciousCodeDescriptionsInSheet(SHEET_NAMES.Zenless_Zone_Zero_Codes),
  ]);

  return {
    genshin,
    hsr,
    zzz,
    total: genshin + hsr + zzz,
  };
}

function buildBooleanCellFormat(value) {
  const normalized = String(value ?? '').trim().toUpperCase();

  if (normalized === 'TRUE' || normalized === 'ON' || normalized === '1') {
    return {
      backgroundColor: {
        red: 0.80,
        green: 0.94,
        blue: 0.84,
      },
      textFormat: {
        foregroundColor: {
          red: 0.11,
          green: 0.37,
          blue: 0.13,
        },
        bold: true,
      },
    };
  }

  if (normalized === 'FALSE' || normalized === 'OFF' || normalized === '0') {
    return {
      backgroundColor: {
        red: 0.96,
        green: 0.85,
        blue: 0.85,
      },
      textFormat: {
        foregroundColor: {
          red: 0.50,
          green: 0.11,
          blue: 0.11,
        },
        bold: true,
      },
    };
  }

  return {
    backgroundColor: {
      red: 1,
      green: 1,
      blue: 1,
    },
    textFormat: {
      foregroundColor: {
        red: 0,
        green: 0,
        blue: 0,
      },
      bold: false,
    },
  };
}

async function getSheetMetadata(sheets, spreadsheetId, sheetTitle) {
  const spreadsheet = await getSpreadsheetMetadata(sheets, spreadsheetId);
  const sheet = (spreadsheet.data.sheets ?? []).find(
    (item) => item.properties?.title === sheetTitle,
  );

  if (!sheet?.properties?.sheetId && sheet?.properties?.sheetId !== 0) {
    throw new Error(`Sheet is missing: ${sheetTitle}`);
  }

  return sheet;
}

async function ensureSubscriberSheetPresentation(sheets, spreadsheetId) {
  const sheet = await getSheetMetadata(sheets, spreadsheetId, SHEET_NAMES.Subscribers);
  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            updateSheetProperties: {
              properties: {
                sheetId: sheet.properties.sheetId,
                gridProperties: {
                  frozenRowCount: 1,
                },
              },
              fields: 'gridProperties.frozenRowCount',
            },
          },
          {
            repeatCell: {
              range: {
                sheetId: sheet.properties.sheetId,
                startRowIndex: 0,
                endRowIndex: 1,
              },
              cell: {
                userEnteredFormat: {
                  backgroundColor: {
                    red: 0.89,
                    green: 0.93,
                    blue: 0.98,
                  },
                  textFormat: {
                    bold: true,
                    foregroundColor: {
                      red: 0.12,
                      green: 0.24,
                      blue: 0.36,
                    },
                  },
                },
              },
              fields: 'userEnteredFormat(backgroundColor,textFormat.bold,textFormat.foregroundColor)',
            },
          },
          {
            repeatCell: {
              range: {
                sheetId: sheet.properties.sheetId,
                startRowIndex: 1,
                startColumnIndex: SUBSCRIBER_BOOLEAN_COLUMN_START,
                endColumnIndex: SUBSCRIBER_BOOLEAN_COLUMN_END,
              },
              cell: {
                dataValidation: {
                  condition: {
                    type: 'ONE_OF_LIST',
                    values: [
                      { userEnteredValue: 'ON' },
                      { userEnteredValue: 'OFF' },
                    ],
                  },
                  strict: true,
                  showCustomUi: true,
                },
              },
              fields: 'dataValidation',
            },
          },
          {
            autoResizeDimensions: {
              dimensions: {
                sheetId: sheet.properties.sheetId,
                dimension: 'COLUMNS',
                startIndex: 0,
                endIndex: 12,
              },
            },
          },
        ],
      },
    }),
    { label: 'Ensure subscriber sheet presentation' },
  );

  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            updateCells: {
              rows: [
                {
                  values: SUBSCRIBER_HEADER_NOTES.map((note) => ({
                    note,
                  })),
                },
              ],
              fields: 'note',
              start: {
                sheetId: sheet.properties.sheetId,
                rowIndex: 0,
                columnIndex: 0,
              },
            },
          },
        ],
      },
    }),
    { label: 'Ensure subscriber header notes' },
  );
}

async function ensureSubscriberSheetPresentationSafely(sheets, spreadsheetId) {
  const cacheKey = `${spreadsheetId}:${SHEET_NAMES.Subscribers}`;
  const lastEnsuredAt = sheetPresentationEnsuredAt.get(cacheKey) || 0;
  if (Date.now() - lastEnsuredAt < SHEET_PRESENTATION_TTL_MS) {
    return;
  }

  try {
    await ensureSubscriberSheetPresentation(sheets, spreadsheetId);
    await refreshSubscriberToggleFormatting(sheets, spreadsheetId);
    sheetPresentationEnsuredAt.set(cacheKey, Date.now());
  } catch (error) {
    logToFile(`[sheet-sync] Ensure subscriber sheet presentation failed: ${error.message}`, 'ERROR').catch(() => {});
  }
}

async function ensureRedeemerAccountsSheetPresentation(sheets, spreadsheetId) {
  const sheet = await getSheetMetadata(sheets, spreadsheetId, SHEET_NAMES.RedeemerAccounts);
  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            updateSheetProperties: {
              properties: {
                sheetId: sheet.properties.sheetId,
                gridProperties: {
                  frozenRowCount: 1,
                },
              },
              fields: 'gridProperties.frozenRowCount',
            },
          },
          {
            repeatCell: {
              range: {
                sheetId: sheet.properties.sheetId,
                startRowIndex: 0,
                endRowIndex: 1,
              },
              cell: {
                userEnteredFormat: {
                  backgroundColor: {
                    red: 0.89,
                    green: 0.93,
                    blue: 0.98,
                  },
                  textFormat: {
                    bold: true,
                    foregroundColor: {
                      red: 0.12,
                      green: 0.24,
                      blue: 0.36,
                    },
                  },
                },
              },
              fields: 'userEnteredFormat(backgroundColor,textFormat.bold,textFormat.foregroundColor)',
            },
          },
          {
            autoResizeDimensions: {
              dimensions: {
                sheetId: sheet.properties.sheetId,
                dimension: 'COLUMNS',
                startIndex: 0,
                endIndex: REDEEMER_ACCOUNT_SHEET_COLUMN_COUNT,
              },
            },
          },
          {
            updateDimensionProperties: {
              range: {
                sheetId: sheet.properties.sheetId,
                dimension: 'COLUMNS',
                startIndex: 5,
                endIndex: 6,
              },
              properties: {
                pixelSize: 50,
                hiddenByUser: false,
              },
              fields: 'pixelSize,hiddenByUser',
            },
          },
          {
            updateDimensionProperties: {
              range: {
                sheetId: sheet.properties.sheetId,
                dimension: 'COLUMNS',
                startIndex: 6,
                endIndex: 11,
              },
              properties: {
                pixelSize: 170,
              },
              fields: 'pixelSize',
            },
          },
          {
            repeatCell: {
              range: {
                sheetId: sheet.properties.sheetId,
                startRowIndex: 1,
                startColumnIndex: 5,
                endColumnIndex: 6,
              },
              cell: {
                userEnteredFormat: {
                  wrapStrategy: 'CLIP',
                },
              },
              fields: 'userEnteredFormat.wrapStrategy',
            },
          },
        ],
      },
    }),
    { label: 'Ensure redeemer account sheet presentation' },
  );
}

async function ensureRedeemerAccountsSheetPresentationSafely(sheets, spreadsheetId) {
  const cacheKey = `${spreadsheetId}:${SHEET_NAMES.RedeemerAccounts}`;
  const lastEnsuredAt = sheetPresentationEnsuredAt.get(cacheKey) || 0;
  if (Date.now() - lastEnsuredAt < SHEET_PRESENTATION_TTL_MS) {
    return;
  }

  try {
    await ensureRedeemerAccountsSheetPresentation(sheets, spreadsheetId);
    sheetPresentationEnsuredAt.set(cacheKey, Date.now());
  } catch (error) {
    logToFile(`[sheet-sync] Ensure redeemer account sheet presentation failed: ${error.message}`, 'ERROR').catch(() => {});
  }
}

async function formatBooleanColumnCells(sheets, spreadsheetId, sheetTitle, updates, columnIndex, label) {
  if (!updates.length) {
    return;
  }

  const sheet = await getSheetMetadata(sheets, spreadsheetId, sheetTitle);
  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: updates.map(({ rowNumber, value }) => ({
          repeatCell: {
            range: {
              sheetId: sheet.properties.sheetId,
              startRowIndex: rowNumber - 1,
              endRowIndex: rowNumber,
              startColumnIndex: columnIndex,
              endColumnIndex: columnIndex + 1,
            },
            cell: {
              userEnteredFormat: buildBooleanCellFormat(value),
            },
            fields: 'userEnteredFormat(backgroundColor,textFormat.foregroundColor,textFormat.bold)',
          },
        })),
      },
    }),
    { label: `Format ${label} cells in ${sheetTitle}` },
  );
}

async function formatSubscriberToggleCells(sheets, spreadsheetId, updates) {
  if (!updates.length) {
    return;
  }

  const sheet = await getSheetMetadata(sheets, spreadsheetId, SHEET_NAMES.Subscribers);
  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: updates.flatMap(({ rowNumber, values }) => (
          (Array.isArray(values) ? values : [])
            .slice(0, SUBSCRIBER_BOOLEAN_COLUMN_END - SUBSCRIBER_BOOLEAN_COLUMN_START)
            .map((value, index) => ({
              repeatCell: {
                range: {
                  sheetId: sheet.properties.sheetId,
                  startRowIndex: rowNumber - 1,
                  endRowIndex: rowNumber,
                  startColumnIndex: SUBSCRIBER_BOOLEAN_COLUMN_START + index,
                  endColumnIndex: SUBSCRIBER_BOOLEAN_COLUMN_START + index + 1,
                },
                cell: {
                  userEnteredFormat: buildBooleanCellFormat(value),
                },
                fields: 'userEnteredFormat(backgroundColor,textFormat.foregroundColor,textFormat.bold)',
              },
            }))
        )),
      },
    }),
    { label: `Format ${updates.length} subscriber toggle row(s)` },
  );
}

async function refreshSubscriberToggleFormatting(sheets, spreadsheetId) {
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:L`,
    }),
    { label: 'Read subscriber rows for toggle formatting refresh' },
  ).catch(() => ({ data: {} }));

  const rows = response.data.values ?? [];
  const updates = rows
    .map((row, index) => ({
      rowNumber: index + 2,
      values: (Array.isArray(row) ? row : []).slice(SUBSCRIBER_BOOLEAN_COLUMN_START, SUBSCRIBER_BOOLEAN_COLUMN_END),
    }))
    .filter(({ values }) => values.some((value) => String(value ?? '').trim() !== ''));

  await formatSubscriberToggleCells(sheets, spreadsheetId, updates);
}

async function performPromoCodeSheetSortByActive(sheets, spreadsheetId, sheetTitle) {
  const sortKey = `${spreadsheetId}:${sheetTitle}`;
  const sheet = await getSheetMetadata(sheets, spreadsheetId, sheetTitle);
  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            sortRange: {
              range: {
                sheetId: sheet.properties.sheetId,
                startRowIndex: 1,
                startColumnIndex: 0,
                endColumnIndex: 10,
              },
              sortSpecs: [
                {
                  dimensionIndex: 6,
                  sortOrder: 'DESCENDING',
                },
                {
                  dimensionIndex: 2,
                  sortOrder: 'DESCENDING',
                },
              ],
            },
          },
        ],
      },
    }),
    { label: `Sort ${sheetTitle} by active status` },
  );
  promoSheetSortLastRunAt.set(sortKey, Date.now());
}

async function sortPromoCodeSheetByActive(sheets, spreadsheetId, sheetTitle) {
  const sortKey = `${spreadsheetId}:${sheetTitle}`;
  const lastSortedAt = promoSheetSortLastRunAt.get(sortKey) || 0;
  const elapsedMs = Date.now() - lastSortedAt;
  if (elapsedMs >= PROMO_SHEET_SORT_DEBOUNCE_MS) {
    await performPromoCodeSheetSortByActive(sheets, spreadsheetId, sheetTitle);
    return true;
  }

  if (!promoSheetSortDebounceState.has(sortKey)) {
    const delayMs = Math.max(PROMO_SHEET_SORT_DEBOUNCE_MS - elapsedMs, 1000);
    const timer = setTimeout(() => {
      promoSheetSortDebounceState.delete(sortKey);
      performPromoCodeSheetSortByActive(sheets, spreadsheetId, sheetTitle)
        .catch((error) => {
          logToFile(`[sheet-sync] Debounced sort ${sheetTitle} failed: ${error.message}`, 'ERROR').catch(() => {});
        });
    }, delayMs);

    promoSheetSortDebounceState.set(sortKey, timer);
  }

  return true;
}

async function sortAllPromoCodeSheets() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  await Promise.all([
    sortPromoCodeSheetByActive(sheets, spreadsheetId, SHEET_NAMES.Genshin_Impact_Codes),
    sortPromoCodeSheetByActive(sheets, spreadsheetId, SHEET_NAMES.Honkai_Star_Rail_Codes),
    sortPromoCodeSheetByActive(sheets, spreadsheetId, SHEET_NAMES.Zenless_Zone_Zero_Codes),
  ]);
}

function parseUpdatedRowNumbers(updatedRange = '') {
  const match = String(updatedRange).match(/![A-Z]+(?<start>\d+):[A-Z]+(?<end>\d+)$/u);
  if (!match?.groups) {
    return [];
  }

  const start = Number.parseInt(match.groups.start, 10);
  const end = Number.parseInt(match.groups.end, 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return [];
  }

  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function isPromoCodeValidationRetryStatus(status) {
  return new Set([
    'unknown',
    'cooldown',
    'api_error',
    'network_timeout',
    'unknown_error',
    'error',
  ]).has(
    String(status || '').trim().toLowerCase(),
  );
}

function getPromoValidationGameKeyForSheet(sheetTitle) {
  switch (sheetTitle) {
    case SHEET_NAMES.Genshin_Impact_Codes:
      return 'genshin';
    case SHEET_NAMES.Honkai_Star_Rail_Codes:
      return 'hsr';
    case SHEET_NAMES.Zenless_Zone_Zero_Codes:
      return 'zzz';
    default:
      return '';
  }
}

function isPromoCodeValidationCooldownActive(checkedAt, nowMs = Date.now()) {
  const checkedAtMs = parseSheetDateMs(checkedAt);
  return Number.isFinite(checkedAtMs)
    && (nowMs - checkedAtMs) < PROMO_CODE_VALIDATION_RETRY_COOLDOWN_MS;
}

function createCachedPromoSkipStats() {
  return {
    total: 0,
    reasons: {},
    classifications: {},
    sample: [],
  };
}

function incrementCounter(counter, key) {
  const normalizedKey = String(key || 'unknown').trim() || 'unknown';
  counter[normalizedKey] = (counter[normalizedKey] || 0) + 1;
}

function recordCachedPromoSkip(stats, code, cacheCheck) {
  const classification = cacheCheck?.entry?.classification || 'unknown';
  const reason = cacheCheck?.reason || 'cached';
  stats.total += 1;
  incrementCounter(stats.reasons, reason);
  incrementCounter(stats.classifications, classification);

  if (stats.sample.length < 5) {
    const nextCheckAt = cacheCheck?.entry?.nextCheckAt || '';
    stats.sample.push(
      `${code}:${reason}:${classification}${nextCheckAt ? ` nextCheckAt=${nextCheckAt}` : ''}`,
    );
  }
}

function formatCounter(counter) {
  return Object.entries(counter)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

async function updatePromoCodeValidation(sheetTitle, updates) {
  if (updates.length === 0) {
    return;
  }

  const { sheets, spreadsheetId } = await ensureSheetsReady();
  await runGoogleRequest(
    () => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'RAW',
        data: updates.flatMap(({
          rowNumber,
          active,
          redeemStatus,
          checkedAt,
          postReason = '',
        }) => ([
          {
            range: `${sheetTitle}!G${rowNumber}`,
            values: [[active]],
          },
          {
            range: `${sheetTitle}!H${rowNumber}`,
            values: [[redeemStatus]],
          },
          {
            range: `${sheetTitle}!I${rowNumber}`,
            values: [[checkedAt]],
          },
          {
            range: `${sheetTitle}!J${rowNumber}`,
            values: [[postReason]],
          },
        ])),
      },
    }),
    { label: `Update promo code validation in ${sheetTitle}` },
  );
  await formatBooleanColumnCells(
    sheets,
    spreadsheetId,
    sheetTitle,
    updates.map(({ rowNumber, active }) => ({ rowNumber, value: active })),
    6,
    'active status',
  );
  await sortPromoCodeSheetByActive(sheets, spreadsheetId, sheetTitle);
}

async function markCodesAsSent(sheets, spreadsheetId, sheetTitle, rowNumbers) {
  if (rowNumbers.length === 0) {
    return;
  }

  const sentAt = formatAddedAt();

  await runGoogleRequest(
    () => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'RAW',
        data: rowNumbers.flatMap((rowNumber) => ([
          {
            range: `${sheetTitle}!D${rowNumber}`,
            values: [['true']],
          },
          {
            range: `${sheetTitle}!E${rowNumber}`,
            values: [[sentAt]],
          },
        ])),
      },
    }),
    { label: `Mark codes as sent in ${sheetTitle}` },
  );

  await formatBooleanColumnCells(
    sheets,
    spreadsheetId,
    sheetTitle,
    rowNumbers.map((rowNumber) => ({ rowNumber, value: 'TRUE' })),
    3,
    'sent status',
  );
}

async function importCodes(sheetTitle, data, { source = 'parser' } = {}) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  await cleanupMalformedPromoCodeRows(sheets, spreadsheetId, sheetTitle);
  const parsedCodes = parsePromoCodes(data).filter(({ code, description }) => !isSuspiciousParserCodeEntry(code, description, source));
  const gameKey = getPromoValidationGameKeyForSheet(sheetTitle);

  if (parsedCodes.length === 0) {
    return [];
  }

  const existingCodes = await getExistingCodes(sheets, spreadsheetId, sheetTitle);
  const newCodes = [];
  const descriptionUpdates = [];
  const cachedSkipStats = createCachedPromoSkipStats();

  for (const { code, description } of parsedCodes) {
    const existingRow = existingCodes.get(code);
    if (existingRow) {
      if (getDescriptionScore(description) > getDescriptionScore(existingRow.description)) {
        descriptionUpdates.push({
          rowNumber: existingRow.rowNumber,
          description,
        });
        existingRow.description = description;
      }

      const normalizedIncomingSource = normalizeSource(source, 'parser');
      if (!existingRow.source && normalizedIncomingSource) {
        descriptionUpdates.push({
          rowNumber: existingRow.rowNumber,
          source: normalizedIncomingSource,
        });
        existingRow.source = normalizedIncomingSource;
      }
      continue;
    }

    if (gameKey) {
      const cacheCheck = await checkPromoValidationCache(gameKey, code);
      if (cacheCheck.skip) {
        recordCachedPromoSkip(cachedSkipStats, code, cacheCheck);
        continue;
      }

      await rememberPromoValidationCandidate({
        game: gameKey,
        code,
        originalCode: code,
        source: normalizeSource(source, 'parser'),
        discoveredAt: new Date().toISOString(),
      }).catch((error) => {
        logToFile(`Failed to remember promo validation candidate ${gameKey}/${code}: ${error.message}`, 'WARN').catch(() => {});
      });
    }

    existingCodes.set(code, {
      rowNumber: -1,
      code,
      description,
    });
    newCodes.push({
      code,
      description,
      addedAt: formatAddedAt(),
      source: normalizeSource(source, 'parser'),
    });

    if (newCodes.length >= EMBED_LIMIT) {
      break;
    }
  }

  if (cachedSkipStats.total > 0) {
    logToFile(
      `Skipped cached non-live ${gameKey || sheetTitle} promo codes before sheet import: total=${cachedSkipStats.total} reasons={${formatCounter(cachedSkipStats.reasons)}} classifications={${formatCounter(cachedSkipStats.classifications)}} sample=${cachedSkipStats.sample.join(', ')}`,
    ).catch(() => {});
  }

  if (newCodes.length === 0) {
    if (descriptionUpdates.length > 0) {
      await updateCodeDescriptions(sheets, spreadsheetId, sheetTitle, descriptionUpdates);
    }
    await sortPromoCodeSheetByActive(sheets, spreadsheetId, sheetTitle);
    return [];
  }

  if (descriptionUpdates.length > 0) {
    await updateCodeDescriptions(sheets, spreadsheetId, sheetTitle, descriptionUpdates);
  }

  return newCodes.map(({ code }) => code);
}

async function materializeLivePromoCodes(sheetTitle, rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return [];
  }

  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const existingCodes = await getExistingCodes(sheets, spreadsheetId, sheetTitle);
  const materializedRows = [];
  const rowsToAppend = [];

  for (const row of rows) {
    const code = normalizePromoCodeToken(row.code);
    if (!code) {
      continue;
    }

    const existingRow = existingCodes.get(code);
    if (existingRow) {
      materializedRows.push({
        ...row,
        rowNumber: existingRow.rowNumber,
      });
      continue;
    }

    rowsToAppend.push({
      ...row,
      code,
      addedAt: row.addedAt || formatAddedAt(),
      source: normalizeSource(row.source, 'validation-cache'),
      checkedAt: row.checkedAt || formatAddedAt(),
      redeemStatus: row.validationClassification || row.redeemStatus || 'success',
    });
  }

  if (rowsToAppend.length > 0) {
    const appendedRowNumbers = await appendCodes(
      sheets,
      spreadsheetId,
      sheetTitle,
      rowsToAppend.map((row) => [
        row.code,
        row.description || '',
        row.addedAt,
        'false',
        '',
        row.source,
        'TRUE',
        row.redeemStatus,
        row.checkedAt,
        '',
      ]),
    );

    materializedRows.push(...rowsToAppend.map((row, index) => ({
      ...row,
      rowNumber: appendedRowNumbers[index] || row.rowNumber,
      active: 'TRUE',
      postReason: '',
    })));
    await sortPromoCodeSheetByActive(sheets, spreadsheetId, sheetTitle);
  }

  return materializedRows;
}

export async function ensureDatabaseReady() {
  return ensureSheetsReady();
}

async function getPendingPromoCodes(sheetTitle) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  return getPendingCodes(sheets, spreadsheetId, sheetTitle);
}

async function getRevalidationPromoCodes(sheetTitle) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:J`,
    }),
    { label: `Read codes for revalidation from ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  return rows
    .map((row, index) => ({
      rowNumber: index + 2,
      code: normalizePromoCodeToken(row[0]),
      description: row[1]?.trim() || '',
      addedAt: row[2]?.trim() || '',
      sent: String(row[3] ?? '').toLowerCase() === 'true',
      sentAt: row[4]?.trim() || '',
      source: row[5]?.trim() || '',
      active: row[6]?.trim() || '',
      redeemStatus: row[7]?.trim() || '',
      checkedAt: row[8]?.trim() || '',
      postReason: row[9]?.trim() || '',
    }))
    .filter((row) => {
      if (!row.code) {
        return false;
      }

      const normalizedStatus = String(row.redeemStatus || '').trim().toLowerCase();
      if (
        isPromoCodeValidationRetryStatus(normalizedStatus)
        && isPromoCodeValidationCooldownActive(row.checkedAt)
      ) {
        return false;
      }

      return String(row.active).toUpperCase() === 'TRUE'
        || normalizedStatus === ''
        || isPromoCodeValidationRetryStatus(normalizedStatus);
    });
}

async function getCurrentActivePromoCodes(sheetTitle) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:J`,
    }),
    { label: `Read active codes from ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  return rows
    .map((row, index) => ({
      rowNumber: index + 2,
      code: normalizePromoCodeToken(row[0]),
      description: row[1]?.trim() || '',
      addedAt: row[2]?.trim() || '',
      sent: String(row[3] ?? '').toLowerCase() === 'true',
      sentAt: row[4]?.trim() || '',
      source: row[5]?.trim() || '',
      active: row[6]?.trim() || '',
      redeemStatus: row[7]?.trim() || '',
      checkedAt: row[8]?.trim() || '',
      postReason: row[9]?.trim() || '',
    }))
    .filter((row) => row.code && String(row.active).trim().toUpperCase() === 'TRUE');
}

async function refreshPromoCodeBooleanFormatting(sheetTitle) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:J`,
    }),
    { label: `Read rows for boolean formatting in ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  const sentUpdates = rows.map((row, index) => ({
    rowNumber: index + 2,
    value: String(row[3] ?? '').trim().toLowerCase() === 'true' ? 'TRUE' : 'FALSE',
  }));
  const activeUpdates = rows.map((row, index) => ({
    rowNumber: index + 2,
    value: row[6]?.trim() || '',
  }));

  await formatBooleanColumnCells(sheets, spreadsheetId, sheetTitle, sentUpdates, 3, 'sent status');
  await formatBooleanColumnCells(sheets, spreadsheetId, sheetTitle, activeUpdates, 6, 'active status');
  await sortPromoCodeSheetByActive(sheets, spreadsheetId, sheetTitle);
}

async function refreshAllPromoCodeBooleanFormatting() {
  await refreshPromoCodeBooleanFormatting(SHEET_NAMES.Genshin_Impact_Codes);
  await refreshPromoCodeBooleanFormatting(SHEET_NAMES.Honkai_Star_Rail_Codes);
  await refreshPromoCodeBooleanFormatting(SHEET_NAMES.Zenless_Zone_Zero_Codes);
}

async function markPromoCodesSent(sheetTitle, rowNumbers) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  return markCodesAsSent(sheets, spreadsheetId, sheetTitle, rowNumbers);
}

async function deletePromoCodeRowsWithClient(sheets, spreadsheetId, sheetTitle, rowNumbers) {
  if (!rowNumbers.length) {
    return;
  }

  const sheet = await getSheetMetadata(sheets, spreadsheetId, sheetTitle);

  if (!sheet?.properties?.sheetId && sheet?.properties?.sheetId !== 0) {
    throw new Error(`Sheet is missing: ${sheetTitle}`);
  }

  const sortedRowNumbers = [...new Set(rowNumbers)].sort((left, right) => right - left);
  for (const rowNumber of sortedRowNumbers) {
    await runGoogleRequest(
      () => sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              deleteDimension: {
                range: {
                  sheetId: sheet.properties.sheetId,
                  dimension: 'ROWS',
                  startIndex: rowNumber - 1,
                  endIndex: rowNumber,
                },
              },
            },
          ],
        },
      }),
      { label: `Delete row ${rowNumber} from ${sheetTitle}` },
    );
  }
}

async function deletePromoCodeRows(sheetTitle, rowNumbers) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  await deletePromoCodeRowsWithClient(sheets, spreadsheetId, sheetTitle, rowNumbers);
  await sortPromoCodeSheetByActive(sheets, spreadsheetId, sheetTitle);
}

async function cleanupMalformedPromoCodeRows(sheets, spreadsheetId, sheetTitle) {
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:J`,
    }),
    { label: `Read rows for malformed code cleanup in ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  const rowNumbersToDelete = rows
    .map((row, index) => {
      const rowNumber = index + 2;
      const code = normalizePromoCodeToken(row[0]);
      const description = row[1]?.trim() || '';
      const source = row[5]?.trim() || '';
      const hasAnyData = row.some((cell) => String(cell ?? '').trim() !== '');

      if (!hasAnyData) {
        return null;
      }

      if (!code) {
        return rowNumber;
      }

      if (isSuspiciousParserCodeEntry(code, description, source)) {
        return rowNumber;
      }

      return null;
    })
    .filter((rowNumber) => Number.isInteger(rowNumber));

  if (!rowNumbersToDelete.length) {
    return 0;
  }

  await deletePromoCodeRowsWithClient(sheets, spreadsheetId, sheetTitle, rowNumbersToDelete);
  return rowNumbersToDelete.length;
}

async function cleanupAllMalformedPromoCodeRows() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const [genshin, hsr, zzz] = await Promise.all([
    cleanupMalformedPromoCodeRows(sheets, spreadsheetId, SHEET_NAMES.Genshin_Impact_Codes),
    cleanupMalformedPromoCodeRows(sheets, spreadsheetId, SHEET_NAMES.Honkai_Star_Rail_Codes),
    cleanupMalformedPromoCodeRows(sheets, spreadsheetId, SHEET_NAMES.Zenless_Zone_Zero_Codes),
  ]);

  return {
    genshin,
    hsr,
    zzz,
    total: genshin + hsr + zzz,
  };
}

async function listSubscribersFromSheet() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:L`,
    }),
    { label: 'Read subscribers list' },
  ).catch(() => ({ data: {} }));

  const rows = response.data.values ?? [];
  return rows
    .map((row) => {
      if (row.length >= 9) {
        return row[1]?.trim();
      }

      if (row.length >= 3) {
        return row[1]?.trim();
      }

      if (row.length === 2 && isLikelyDiscordUserId(row[0]) && isLikelyAddedAt(row[1])) {
        return row[0]?.trim();
      }

      return null;
    })
    .filter(Boolean);
}

async function getSubscriberRows() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:L`,
    }),
    { label: 'Read subscriber rows' },
  ).catch(() => ({ data: {} }));

  const rows = response.data.values ?? [];
  return {
    sheets,
    spreadsheetId,
    rows: rows
      .map((row, index) => parseSubscriberRawRow(row, index))
      .filter((row) => row.userId),
  };
}

async function addSubscriberToSheet(userId, username = '', options = {}) {
  await addSubscribersToSheet([{
    userId,
    username,
    codeNotificationsGI: options.codeNotificationsGI ?? options.codeNotifications,
    codeNotificationsHSR: options.codeNotificationsHSR ?? options.codeNotifications,
    codeNotificationsZZZ: options.codeNotificationsZZZ ?? options.codeNotifications,
    autoCheckIn: options.autoCheckIn,
    autoCodeRedemption: options.autoCodeRedemption,
    sessionErrorDm: options.sessionErrorDm,
  }]);
  return { subscribed: true };
}

async function removeSubscriberFromSheet(userId) {
  const { sheets, spreadsheetId, rows } = await getSubscriberRows();
  const target = rows.find((row) => row.userId === userId);

  if (!target) {
    return { subscribed: false };
  }

  const sheet = await getSheetMetadata(sheets, spreadsheetId, SHEET_NAMES.Subscribers);

  if (!sheet?.properties?.sheetId && sheet?.properties?.sheetId !== 0) {
    throw new Error('Subscribers sheet is missing.');
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId: sheet.properties.sheetId,
                dimension: 'ROWS',
                startIndex: target.rowNumber - 1,
                endIndex: target.rowNumber,
              },
            },
          },
        ],
      },
    }),
    { label: `Delete subscriber ${userId}` },
  );

  return { subscribed: false };
}

async function addSubscribersToSheet(subscribers) {
  const normalizedSubscribers = [];
  const seenUserIds = new Set();

  for (const entry of subscribers) {
    const userId = typeof entry === 'string' ? entry.trim() : entry?.userId?.trim();
    const username = typeof entry === 'string' ? '' : (entry?.username || '').trim();
    const codeNotificationsGI = typeof entry === 'string' ? 'TRUE' : normalizeBooleanCellValue(entry?.codeNotificationsGI ?? entry?.codeNotifications ?? 'TRUE', 'TRUE');
    const codeNotificationsHSR = typeof entry === 'string' ? 'TRUE' : normalizeBooleanCellValue(entry?.codeNotificationsHSR ?? entry?.codeNotifications ?? 'TRUE', 'TRUE');
    const codeNotificationsZZZ = typeof entry === 'string' ? 'TRUE' : normalizeBooleanCellValue(entry?.codeNotificationsZZZ ?? entry?.codeNotifications ?? 'TRUE', 'TRUE');
    const autoCheckIn = typeof entry === 'string' ? 'TRUE' : normalizeBooleanCellValue(entry?.autoCheckIn ?? 'TRUE', 'TRUE');
    const autoCodeRedemption = typeof entry === 'string' ? 'TRUE' : normalizeBooleanCellValue(entry?.autoCodeRedemption ?? 'TRUE', 'TRUE');
    const sessionErrorDm = typeof entry === 'string' ? 'TRUE' : normalizeBooleanCellValue(entry?.sessionErrorDm ?? 'TRUE', 'TRUE');

    if (!userId || seenUserIds.has(userId)) {
      continue;
    }

    seenUserIds.add(userId);
    normalizedSubscribers.push({
      userId,
      username,
      codeNotificationsGI,
      codeNotificationsHSR,
      codeNotificationsZZZ,
      autoCheckIn,
      autoCodeRedemption,
      sessionErrorDm,
    });
  }

  if (normalizedSubscribers.length === 0) {
    return [];
  }

  const { sheets, spreadsheetId, rows } = await getSubscriberRows();
  const existingSubscribers = new Set(rows.map((row) => row.userId));
  const missingSubscribers = normalizedSubscribers.filter((entry) => !existingSubscribers.has(entry.userId));

  if (missingSubscribers.length === 0) {
    return [];
  }

  const addedAt = formatAddedAt();
  const appendedRows = missingSubscribers.map(({
    userId,
    username,
    codeNotificationsGI,
    codeNotificationsHSR,
    codeNotificationsZZZ,
    autoCheckIn,
    autoCodeRedemption,
    sessionErrorDm,
  }) => buildSubscriberRowValues({
    username,
    userId,
    codeNotificationsGI,
    codeNotificationsHSR,
    codeNotificationsZZZ,
    autoCheckIn,
    autoCodeRedemption,
    sessionErrorDm,
    subscribedAt: addedAt,
    lastNotification: '',
    notificationStatus: 'never_sent',
    failuresCount: 0,
  }));
  await runGoogleRequest(
    () => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A:L`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: appendedRows,
      },
    }),
    { label: `Append ${missingSubscribers.length} subscriber(s)` },
  );

  const appendResponse = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:L`,
    }),
    { label: 'Read subscriber rows after append' },
  ).catch(() => ({ data: {} }));
  const totalRows = appendResponse.data.values?.length || 0;
  const startRowNumber = Math.max(2, totalRows - missingSubscribers.length + 2);
  await formatSubscriberToggleCells(
    sheets,
    spreadsheetId,
    appendedRows.map((values, index) => ({
      rowNumber: startRowNumber + index,
      values: values.slice(SUBSCRIBER_BOOLEAN_COLUMN_START, SUBSCRIBER_BOOLEAN_COLUMN_END),
    })),
  ).catch(() => {});

  return missingSubscribers.map(({ userId }) => userId);
}

async function updateSubscriberUsernames(entries) {
  if (!entries.length) {
    return 0;
  }

  const { sheets, spreadsheetId, rows } = await getSubscriberRows();
  const rawResponse = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:L`,
    }),
    { label: 'Read raw subscriber rows for username migration' },
  ).catch(() => ({ data: {} }));
  const rawRows = rawResponse.data.values ?? [];
  const updates = entries
    .map((entry) => {
      const target = rows.find((row) => row.userId === entry.userId);
      if (!target) {
        return null;
      }

      const username = entry.username?.trim() || '';
      if (!username || target.username === username) {
        return null;
      }

      return {
        rowNumber: target.rowNumber,
        username,
        rawRow: rawRows[target.rowNumber - 2] ?? [],
        addedAt: target.addedAt,
        userId: target.userId,
      };
    })
    .filter(Boolean);

  if (!updates.length) {
    return 0;
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'USER_ENTERED',
        data: updates.map(({ rowNumber, username, rawRow, userId, addedAt }) => {
          const isLegacyTwoColumnRow = rawRow.length === 2
            && isLikelyDiscordUserId(rawRow[0])
            && isLikelyAddedAt(rawRow[1]);
          const target = rows.find((row) => row.rowNumber === rowNumber);
          const isLegacyStructuredRow = rawRow.length >= 3 && rawRow.length < 12;

          return isLegacyTwoColumnRow
            ? {
                range: `${SHEET_NAMES.Subscribers}!A${rowNumber}:L${rowNumber}`,
                values: [buildSubscriberRowValues({
                  username,
                  userId,
                  codeNotificationsGI: 'TRUE',
                  codeNotificationsHSR: 'TRUE',
                  codeNotificationsZZZ: 'TRUE',
                  autoCheckIn: 'TRUE',
                  autoCodeRedemption: 'TRUE',
                  sessionErrorDm: 'TRUE',
                  subscribedAt: addedAt,
                  lastNotification: '',
                  notificationStatus: 'never_sent',
                  failuresCount: 0,
                })],
              }
            : isLegacyStructuredRow
              ? {
                  range: `${SHEET_NAMES.Subscribers}!A${rowNumber}:L${rowNumber}`,
                  values: [buildSubscriberRowValues({
                    username,
                    userId,
                    codeNotificationsGI: target?.codeNotificationsGI ? 'TRUE' : 'FALSE',
                    codeNotificationsHSR: target?.codeNotificationsHSR ? 'TRUE' : 'FALSE',
                    codeNotificationsZZZ: target?.codeNotificationsZZZ ? 'TRUE' : 'FALSE',
                    autoCheckIn: target?.autoCheckIn ? 'TRUE' : 'FALSE',
                    autoCodeRedemption: target?.autoCodeRedemption ? 'TRUE' : 'FALSE',
                    sessionErrorDm: target?.sessionErrorDm ? 'TRUE' : 'FALSE',
                    subscribedAt: target?.addedAt,
                    lastNotification: target?.lastDeliveredAt,
                    notificationStatus: target?.deliveryStatus || 'never_sent',
                    failuresCount: target?.failuresCount || 0,
                  })],
                }
            : {
                range: `${SHEET_NAMES.Subscribers}!A${rowNumber}`,
                values: [[username]],
              };
        }),
      },
    }),
    { label: `Update ${updates.length} subscriber username(s)` },
  );

  await formatSubscriberToggleCells(
    sheets,
    spreadsheetId,
    updates
      .filter(({ rawRow }) => (
        (rawRow.length === 2 && isLikelyDiscordUserId(rawRow[0]) && isLikelyAddedAt(rawRow[1]))
        || (rawRow.length >= 3 && rawRow.length < 12)
      ))
      .map(({ rowNumber }) => {
        const target = rows.find((row) => row.rowNumber === rowNumber);
        return {
          rowNumber,
          values: buildSubscriberRowValues({
            codeNotificationsGI: target?.codeNotificationsGI ? 'TRUE' : 'FALSE',
            codeNotificationsHSR: target?.codeNotificationsHSR ? 'TRUE' : 'FALSE',
            codeNotificationsZZZ: target?.codeNotificationsZZZ ? 'TRUE' : 'FALSE',
            autoCheckIn: target?.autoCheckIn ? 'TRUE' : 'FALSE',
            autoCodeRedemption: target?.autoCodeRedemption ? 'TRUE' : 'FALSE',
            sessionErrorDm: target?.sessionErrorDm ? 'TRUE' : 'FALSE',
          }).slice(SUBSCRIBER_BOOLEAN_COLUMN_START, SUBSCRIBER_BOOLEAN_COLUMN_END),
        };
      }),
  ).catch(() => {});

  return updates.length;
}

async function upsertSubscriberPreferences(userId, username = '', options = {}) {
  const { sheets, spreadsheetId, rows } = await getSubscriberRows();
  const target = rows.find((row) => row.userId === userId);
  const values = buildSubscriberRowValues({
    username: username || target?.username || '',
    userId,
    codeNotificationsGI: options.codeNotificationsGI ?? (target?.codeNotificationsGI ? 'TRUE' : 'FALSE'),
    codeNotificationsHSR: options.codeNotificationsHSR ?? (target?.codeNotificationsHSR ? 'TRUE' : 'FALSE'),
    codeNotificationsZZZ: options.codeNotificationsZZZ ?? (target?.codeNotificationsZZZ ? 'TRUE' : 'FALSE'),
    autoCheckIn: options.autoCheckIn ?? (target?.autoCheckIn ? 'TRUE' : 'FALSE'),
    autoCodeRedemption: options.autoCodeRedemption ?? (target?.autoCodeRedemption ? 'TRUE' : 'FALSE'),
    sessionErrorDm: options.sessionErrorDm ?? (target?.sessionErrorDm ? 'TRUE' : 'FALSE'),
    subscribedAt: target?.addedAt || formatAddedAt(),
    lastNotification: target?.lastDeliveredAt || '',
    notificationStatus: target?.deliveryStatus || 'never_sent',
    failuresCount: target?.failuresCount ?? 0,
  });

  if (!target) {
    await addSubscribersToSheet([{
      userId,
      username,
      codeNotificationsGI: values[2],
      codeNotificationsHSR: values[3],
      codeNotificationsZZZ: values[4],
      autoCheckIn: values[5],
      autoCodeRedemption: values[6],
      sessionErrorDm: values[7],
    }]);
    return { subscribed: true, created: true };
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A${target.rowNumber}:L${target.rowNumber}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [values],
      },
    }),
    { label: `Update subscriber preferences for ${userId}` },
  );

  await formatSubscriberToggleCells(sheets, spreadsheetId, [{
    rowNumber: target.rowNumber,
    values: values.slice(SUBSCRIBER_BOOLEAN_COLUMN_START, SUBSCRIBER_BOOLEAN_COLUMN_END),
  }]).catch(() => {});

  return { subscribed: true, created: false };
}

async function updateSubscriberDeliveryStatuses(entries) {
  if (!entries.length) {
    return 0;
  }

  const { sheets, spreadsheetId, rows } = await getSubscriberRows();
  const updates = entries
    .map((entry) => {
      const target = rows.find((row) => row.userId === entry.userId);
      if (!target) {
        return null;
      }

      const nextFailuresCount = entry.success
        ? 0
        : target.failuresCount + 1;
      const nextStatus = entry.success ? 'ok' : 'failed';
      const nextDeliveredAt = entry.success
        ? formatAddedAt()
        : target.lastDeliveredAt;

      return {
        rowNumber: target.rowNumber,
        lastDeliveredAt: nextDeliveredAt,
        deliveryStatus: nextStatus,
        failuresCount: String(nextFailuresCount),
      };
    })
    .filter(Boolean);

  if (!updates.length) {
    return 0;
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'RAW',
        data: updates.flatMap(({
          rowNumber,
          lastDeliveredAt,
          deliveryStatus,
          failuresCount,
        }) => ([
          {
            range: `${SHEET_NAMES.Subscribers}!J${rowNumber}`,
            values: [[formatReadableDateTime(lastDeliveredAt, 'Not Sent')]],
          },
          {
            range: `${SHEET_NAMES.Subscribers}!K${rowNumber}`,
            values: [[formatSubscriberNotificationStatus(deliveryStatus)]],
          },
          {
            range: `${SHEET_NAMES.Subscribers}!L${rowNumber}`,
            values: [[failuresCount]],
          },
        ])),
      },
    }),
    { label: `Update ${updates.length} subscriber delivery status row(s)` },
  );

  return updates.length;
}

async function migrateSubscribersSheetSchema() {
  const { sheets, spreadsheetId, rows } = await getSubscriberRows();
  const updates = rows
    .map((row) => {
      return {
        rowNumber: row.rowNumber,
        values: [buildSubscriberRowValues({
          username: row.username,
          userId: row.userId,
          codeNotificationsGI: row.codeNotificationsGI === true ? 'TRUE' : 'FALSE',
          codeNotificationsHSR: row.codeNotificationsHSR === true ? 'TRUE' : 'FALSE',
          codeNotificationsZZZ: row.codeNotificationsZZZ === true ? 'TRUE' : 'FALSE',
          autoCheckIn: row.autoCheckIn === true ? 'TRUE' : 'FALSE',
          autoCodeRedemption: row.autoCodeRedemption === true ? 'TRUE' : 'FALSE',
          sessionErrorDm: row.sessionErrorDm === true ? 'TRUE' : 'FALSE',
          subscribedAt: row.addedAt || formatAddedAt(),
          lastNotification: row.lastDeliveredAt || '',
          notificationStatus: row.deliveryStatus || 'never_sent',
          failuresCount: row.failuresCount || 0,
        })],
      };
    })
    .filter(Boolean);

  if (updates.length > 0) {
    await runGoogleRequest(
      () => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: 'USER_ENTERED',
          data: updates.map(({ rowNumber, values }) => ({
            range: `${SHEET_NAMES.Subscribers}!A${rowNumber}:L${rowNumber}`,
            values,
          })),
        },
      }),
      { label: `Migrate ${updates.length} subscriber row(s)` },
    );
  }

  await formatSubscriberToggleCells(
    sheets,
    spreadsheetId,
    updates.map(({ rowNumber, values }) => ({
      rowNumber,
      values: values[0].slice(SUBSCRIBER_BOOLEAN_COLUMN_START, SUBSCRIBER_BOOLEAN_COLUMN_END),
    })),
  ).catch(() => {});
  await ensureSubscriberSheetPresentationSafely(sheets, spreadsheetId);
  return updates.length;
}

async function cleanupMalformedSubscriberRows() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:L`,
    }),
    { label: 'Read raw subscriber rows for cleanup' },
  ).catch(() => ({ data: {} }));
  const rawRows = response.data.values ?? [];
  const rowsToDelete = rawRows
    .map((row, index) => ({
      rowNumber: index + 2,
      row,
    }))
    .filter(({ row }) => !hasSubscriberIdentity(row) && row.some(isMeaningfulSubscriberCell))
    .map(({ rowNumber }) => rowNumber)
    .sort((left, right) => right - left);

  if (rowsToDelete.length === 0) {
    return 0;
  }

  const sheet = await getSheetMetadata(sheets, spreadsheetId, SHEET_NAMES.Subscribers);
  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: rowsToDelete.map((rowNumber) => ({
          deleteDimension: {
            range: {
              sheetId: sheet.properties.sheetId,
              dimension: 'ROWS',
              startIndex: rowNumber - 1,
              endIndex: rowNumber,
            },
          },
        })),
      },
    }),
    { label: `Delete ${rowsToDelete.length} malformed subscriber row(s)` },
  );

  return rowsToDelete.length;
}

async function repairSubscribersSheetUi() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const deletedRows = await cleanupMalformedSubscriberRows();
  const { rows } = await getSubscriberRows();
  const rewrites = rows.map((row) => ({
    rowNumber: row.rowNumber,
    values: [buildSubscriberRowValues({
      username: row.username,
      userId: row.userId,
      codeNotificationsGI: row.codeNotificationsGI ? 'TRUE' : 'FALSE',
      codeNotificationsHSR: row.codeNotificationsHSR ? 'TRUE' : 'FALSE',
      codeNotificationsZZZ: row.codeNotificationsZZZ ? 'TRUE' : 'FALSE',
      autoCheckIn: row.autoCheckIn ? 'TRUE' : 'FALSE',
      autoCodeRedemption: row.autoCodeRedemption ? 'TRUE' : 'FALSE',
      sessionErrorDm: row.sessionErrorDm ? 'TRUE' : 'FALSE',
      subscribedAt: row.addedAt || '',
      lastNotification: row.lastDeliveredAt || '',
      notificationStatus: row.deliveryStatus || 'never_sent',
      failuresCount: row.failuresCount ?? 0,
    })],
  }));

  if (rewrites.length > 0) {
    await runGoogleRequest(
      () => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: 'USER_ENTERED',
          data: rewrites.map(({ rowNumber, values }) => ({
            range: `${SHEET_NAMES.Subscribers}!A${rowNumber}:L${rowNumber}`,
            values,
          })),
        },
      }),
      { label: `Repair ${rewrites.length} subscriber row(s)` },
    );
  }

  await formatSubscriberToggleCells(
    sheets,
    spreadsheetId,
    rewrites.map(({ rowNumber, values }) => ({
      rowNumber,
      values: values[0].slice(SUBSCRIBER_BOOLEAN_COLUMN_START, SUBSCRIBER_BOOLEAN_COLUMN_END),
    })),
  ).catch(() => {});
  await ensureSubscriberSheetPresentationSafely(sheets, spreadsheetId);

  return {
    rewrittenRows: rewrites.length,
    deletedRows,
  };
}

async function getRedeemerAccountRows() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.RedeemerAccounts}!A2:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}`,
    }),
    { label: 'Read redeemer account rows' },
  ).catch(() => ({ data: {} }));

  const rows = response.data.values ?? [];
  return rows.map((row, index) => {
    const isCurrentFormatWithSession = row.length >= 6
      && isEncryptedSessionCell(row[5])
      && !isEncryptedSessionCell(row[4])
      && !isEncryptedSessionCell(row[3]);
    const isCurrentFormatWithSessionAndStatusUpdatedAt = row.length >= 13
      && isCurrentFormatWithSession;
    const isCurrentFormatWithoutSession = row.length >= 11
      && !isEncryptedSessionCell(row[5]);
    const isLegacyFormat = /^\d{15,20}-/u.test(row[0] || '') || row.length >= 9;

    if (isCurrentFormatWithSession) {
      return {
        rowNumber: index + 2,
        accountId: normalizeRedeemerSheetAccountId(row[0]),
        discordUsername: row[1]?.trim() || '',
        discordId: row[2]?.trim() || '',
        hoyoverseAccountName: '',
        games: row[3]?.trim() || '',
        server: row[4]?.trim() || '',
        sessionStateEnc: isEncryptedSessionCell(row[5]) ? row[5].trim() : '',
        addedAt: row[6]?.trim() || '',
        updatedAt: row[7]?.trim() || '',
        lastLoginAt: row[7]?.trim() || '',
        lastRedeemAttemptAt: row[8]?.trim() || '',
        lastSessionCheckAt: row[9]?.trim() || '',
        statusUpdatedAt: isCurrentFormatWithSessionAndStatusUpdatedAt ? row[10]?.trim() || '' : '',
        accountStatus: row[isCurrentFormatWithSessionAndStatusUpdatedAt ? 11 : 10]?.trim() || '',
        accountStatusDetails: row[isCurrentFormatWithSessionAndStatusUpdatedAt ? 12 : 11]?.trim() || '',
      };
    }

    if (isCurrentFormatWithoutSession) {
      const hasStatusUpdatedAtColumn = row.length >= 12;
      return {
        rowNumber: index + 2,
        accountId: normalizeRedeemerSheetAccountId(row[0]),
        discordUsername: row[1]?.trim() || '',
        discordId: row[2]?.trim() || '',
        hoyoverseAccountName: '',
        games: row[3]?.trim() || '',
        server: row[4]?.trim() || '',
        sessionStateEnc: '',
        addedAt: row[5]?.trim() || '',
        updatedAt: row[6]?.trim() || '',
        lastLoginAt: row[6]?.trim() || '',
        lastRedeemAttemptAt: row[7]?.trim() || '',
        lastSessionCheckAt: row[8]?.trim() || '',
        statusUpdatedAt: hasStatusUpdatedAtColumn ? row[9]?.trim() || '' : '',
        accountStatus: row[hasStatusUpdatedAtColumn ? 10 : 9]?.trim() || '',
        accountStatusDetails: row[hasStatusUpdatedAtColumn ? 11 : 10]?.trim() || '',
      };
    }

    if (isLegacyFormat) {
      const hasLegacyUpdatedAtColumn = row.length >= 10;
      const lastLoginAt = hasLegacyUpdatedAtColumn
        ? row[9]?.trim() || ''
        : row[8]?.trim() || '';
      return {
        rowNumber: index + 2,
        accountId: normalizeRedeemerSheetAccountId(row[0]),
        discordUsername: row[1]?.trim() || '',
        discordId: row[2]?.trim() || '',
        hoyoverseAccountName: row[3]?.trim() || '',
        games: row[4]?.trim() || row[3]?.trim() || '',
        server: row[5]?.trim() || row[4]?.trim() || '',
        sessionStateEnc: isEncryptedSessionCell(row[6]) ? row[6].trim() : (isEncryptedSessionCell(row[5]) ? row[5].trim() : ''),
        addedAt: row[7]?.trim() || row[6]?.trim() || '',
        updatedAt: hasLegacyUpdatedAtColumn ? row[8]?.trim() || '' : lastLoginAt,
        lastLoginAt,
        lastRedeemAttemptAt: row[10]?.trim() || '',
        lastSessionCheckAt: row[11]?.trim() || '',
        statusUpdatedAt: row[12]?.trim() || '',
        accountStatus: row[13]?.trim() || row[12]?.trim() || '',
        accountStatusDetails: row[14]?.trim() || row[13]?.trim() || '',
      };
    }

    return {
      rowNumber: index + 2,
      accountId: '',
      discordUsername: row[0]?.trim() || '',
      discordId: row[1]?.trim() || '',
      hoyoverseAccountName: row[2]?.trim() || '',
      games: row[3]?.trim() || '',
      server: row[4]?.trim() || '',
      sessionStateEnc: isEncryptedSessionCell(row[5]) ? row[5].trim() : '',
      addedAt: row[6]?.trim() || '',
      updatedAt: '',
      lastLoginAt: row[7]?.trim() || '',
      lastRedeemAttemptAt: row[8]?.trim() || '',
      lastSessionCheckAt: row[9]?.trim() || '',
      statusUpdatedAt: row[10]?.trim() || '',
      accountStatus: row[11]?.trim() || row[10]?.trim() || '',
      accountStatusDetails: row[12]?.trim() || row[11]?.trim() || '',
    };
  }).filter((row) => row.discordId || row.accountId);
}

function cloneRedeemerAccountRows(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({ ...row }));
}

function setRedeemerAccountRowsCache(rows) {
  redeemerAccountRowsCache = {
    rows: cloneRedeemerAccountRows(rows),
  };
}

function invalidateRedeemerAccountRowsCache() {
  redeemerAccountRowsCache = null;
}

async function getRedeemerAccountRowsCached({ forceRefresh = false } = {}) {
  if (!forceRefresh && redeemerAccountRowsCache?.rows) {
    return cloneRedeemerAccountRows(redeemerAccountRowsCache.rows);
  }

  const rows = await getRedeemerAccountRows();
  setRedeemerAccountRowsCache(rows);
  return cloneRedeemerAccountRows(rows);
}

async function compactRedeemerAccountsSheetRows(sheets, spreadsheetId) {
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.RedeemerAccounts}!A2:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}`,
    }),
    { label: 'Read raw redeemer account rows for compaction' },
  ).catch(() => ({ data: {} }));

  const rawRows = response.data.values ?? [];
  const rowsToDelete = rawRows
    .map((row, index) => {
      const hasVisibleData = (Array.isArray(row) ? row : []).some((cell) => String(cell || '').trim());
      return hasVisibleData ? null : index + 2;
    })
    .filter((rowNumber) => Number.isInteger(rowNumber))
    .sort((left, right) => right - left);

  if (rowsToDelete.length === 0) {
    return 0;
  }

  const sheet = await getSheetMetadata(sheets, spreadsheetId, SHEET_NAMES.RedeemerAccounts);
  await runGoogleRequest(
    () => sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: rowsToDelete.map((rowNumber) => ({
          deleteDimension: {
            range: {
              sheetId: sheet.properties.sheetId,
              dimension: 'ROWS',
              startIndex: rowNumber - 1,
              endIndex: rowNumber,
            },
          },
        })),
      },
    }),
    { label: `Compact ${rowsToDelete.length} blank redeemer account row(s)` },
  );

  invalidateRedeemerAccountRowsCache();
  const compactedRows = await getRedeemerAccountRowsCached({ forceRefresh: true });
  setRedeemerAccountRowsCache(compactedRows);
  return rowsToDelete.length;
}

async function readLegacyRedeemerAccountSessions() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.RedeemerAccounts}!A2:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}`,
    }),
    { label: 'Read legacy redeemer account rows' },
  ).catch(() => ({ data: {} }));

  const rows = response.data.values ?? [];
  return rows
    .map((row) => {
      const isCurrentFormat = row.length >= 6
        && isEncryptedSessionCell(row[5])
        && !isEncryptedSessionCell(row[4])
        && !isEncryptedSessionCell(row[3]);
      if (isCurrentFormat) {
        const hasStatusUpdatedAtColumn = row.length >= 13;
        return {
          accountId: normalizeRedeemerSheetAccountId(row[0]),
          ownerUserId: row[2]?.trim() || '',
          ownerUserTag: row[1]?.trim() || '',
          label: row[0]?.trim() || '',
          server: row[4]?.trim() || '',
          sessionStateEnc: isEncryptedSessionCell(row[5]) ? row[5].trim() : '',
          createdAt: row[6]?.trim() || '',
          updatedAt: row[7]?.trim() || '',
          lastLoginAt: row[7]?.trim() || '',
          lastRedeemAttemptAt: row[8]?.trim() || '',
          lastSessionCheckAt: row[9]?.trim() || '',
          statusUpdatedAt: hasStatusUpdatedAtColumn ? row[10]?.trim() || '' : '',
          accountStatus: row[hasStatusUpdatedAtColumn ? 11 : 10]?.trim() || '',
          accountStatusDetails: row[hasStatusUpdatedAtColumn ? 12 : 11]?.trim() || '',
        };
      }

      const hasLegacyUpdatedAtColumn = row.length >= 10;
      const lastLoginAt = hasLegacyUpdatedAtColumn
        ? row[9]?.trim() || ''
        : row[8]?.trim() || '';
      return {
        accountId: normalizeRedeemerSheetAccountId(row[0]),
        ownerUserId: row[1]?.trim() || '',
        ownerUserTag: row[2]?.trim() || '',
        label: row[3]?.trim() || '',
        server: row[5]?.trim() || '',
        sessionStateEnc: isEncryptedSessionCell(row[6]) ? row[6].trim() : '',
        createdAt: row[7]?.trim() || '',
        updatedAt: hasLegacyUpdatedAtColumn ? row[8]?.trim() || '' : lastLoginAt,
        lastLoginAt,
        lastRedeemAttemptAt: row[10]?.trim() || '',
        lastSessionCheckAt: row[11]?.trim() || '',
        statusUpdatedAt: row[12]?.trim() || '',
        accountStatus: row[13]?.trim() || row[12]?.trim() || '',
        accountStatusDetails: row[14]?.trim() || row[13]?.trim() || '',
      };
    })
    .filter((row) => row.accountId && row.sessionStateEnc);
}

function formatRedeemerSheetTimestamp(value) {
  return normalizeSheetTimestamp(value);
}

function normalizeRedeemerSheetAccountId(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

function normalizeRedeemerSheetText(value) {
  return String(value || '').trim();
}

function toRedeemerSheetTimeMs(value) {
  const normalized = formatRedeemerSheetTimestamp(value);
  const parsed = parseSheetDateMs(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pickLatestRedeemerSheetTimestamp(currentValue, incomingValue) {
  const normalizedCurrent = formatRedeemerSheetTimestamp(currentValue);
  const normalizedIncoming = formatRedeemerSheetTimestamp(incomingValue);
  if (!normalizedIncoming) {
    return normalizedCurrent;
  }

  if (!normalizedCurrent) {
    return normalizedIncoming;
  }

  const currentMs = toRedeemerSheetTimeMs(normalizedCurrent);
  const incomingMs = toRedeemerSheetTimeMs(normalizedIncoming);
  if (currentMs === 0 && incomingMs === 0) {
    return normalizedIncoming;
  }

  return incomingMs >= currentMs
    ? normalizedIncoming
    : normalizedCurrent;
}

function normalizeRedeemerSheetRowRecord(row) {
  return {
    rowNumber: row.rowNumber,
    accountId: normalizeRedeemerSheetAccountId(row.accountId),
    username: normalizeRedeemerSheetText(row.discordUsername),
    discordId: normalizeRedeemerSheetText(row.discordId),
    games: normalizeRedeemerSheetText(row.games),
    server: normalizeRedeemerSheetText(row.server),
    sessionStateEnc: normalizeRedeemerSheetText(row.sessionStateEnc),
    connectedAt: formatRedeemerSheetTimestamp(row.addedAt),
    lastSessionSaveAt: formatRedeemerSheetTimestamp(row.updatedAt || row.lastLoginAt || ''),
    lastRedeemAttemptAt: formatRedeemerSheetTimestamp(row.lastRedeemAttemptAt),
    lastSessionCheckAt: formatRedeemerSheetTimestamp(row.lastSessionCheckAt),
    statusUpdatedAt: formatRedeemerSheetTimestamp(row.statusUpdatedAt || ''),
    status: normalizeRedeemerSheetText(row.accountStatus),
    statusDetails: normalizeRedeemerSheetText(row.accountStatusDetails),
  };
}

function buildRedeemerSheetGamesValue(games) {
  return (Array.isArray(games) ? games : [])
    .map((game) => {
      try {
        return getRedeemGame(game).label;
      } catch {
        return normalizeRedeemerSheetText(game);
      }
    })
    .filter(Boolean)
    .join(', ');
}

function buildRedeemerSheetRowValues(record) {
  const values = [
    normalizeRedeemerSheetText(record.accountId),
    normalizeRedeemerSheetText(record.username),
    normalizeRedeemerSheetText(record.discordId),
    normalizeRedeemerSheetText(record.games),
    normalizeRedeemerSheetText(record.server),
    formatRedeemerSessionCell(record.sessionStateEnc),
    formatSheetDate(record.connectedAt),
    formatSheetDate(record.lastSessionSaveAt),
    formatSheetDate(record.lastRedeemAttemptAt),
    formatSheetDate(record.lastSessionCheckAt),
    formatSheetDate(record.statusUpdatedAt),
    normalizeRedeemerSheetText(record.status),
    normalizeRedeemerSheetText(record.statusDetails),
  ];

  if (values.length !== REDEEMER_ACCOUNT_SHEET_COLUMN_COUNT) {
    throw new Error(`Redeemer sheet row width mismatch: expected ${REDEEMER_ACCOUNT_SHEET_COLUMN_COUNT}, got ${values.length} for account ${record.accountId || '(unknown)'}`);
  }

  return [values];
}

function mergeRedeemerAccountWithSheetRow(account, existingRow = null) {
  const normalizedAccountId = normalizeRedeemerSheetAccountId(account.id);
  const mergedRecord = {
    rowNumber: existingRow?.rowNumber || null,
    accountId: normalizedAccountId,
    username: normalizeRedeemerSheetText(account.ownerUserTag) || normalizeRedeemerSheetText(existingRow?.username),
    discordId: normalizeRedeemerSheetText(account.ownerUserId) || normalizeRedeemerSheetText(existingRow?.discordId),
    games: buildRedeemerSheetGamesValue(account.games) || normalizeRedeemerSheetText(existingRow?.games),
    server: normalizeRedeemerSheetText(account.server) || normalizeRedeemerSheetText(existingRow?.server),
    sessionStateEnc: normalizeRedeemerSheetText(account.sessionStateEnc) || normalizeRedeemerSheetText(existingRow?.sessionStateEnc),
    connectedAt: pickLatestRedeemerSheetTimestamp(existingRow?.connectedAt, account.connectedAt || account.createdAt),
    lastSessionSaveAt: pickLatestRedeemerSheetTimestamp(existingRow?.lastSessionSaveAt, account.lastSessionSaveAt || account.lastLoginAt || account.updatedAt),
    lastRedeemAttemptAt: pickLatestRedeemerSheetTimestamp(existingRow?.lastRedeemAttemptAt, account.lastRedeemAttemptAt),
    lastSessionCheckAt: pickLatestRedeemerSheetTimestamp(existingRow?.lastSessionCheckAt, account.lastSessionCheckAt),
    statusUpdatedAt: pickLatestRedeemerSheetTimestamp(existingRow?.statusUpdatedAt, account.statusUpdatedAt),
    status: normalizeRedeemerSheetText(account.accountStatus),
    statusDetails: normalizeRedeemerSheetText(account.accountStatusDetails),
  };

  if (!Object.prototype.hasOwnProperty.call(account, 'accountStatus')) {
    mergedRecord.status = normalizeRedeemerSheetText(existingRow?.status);
  }

  if (!Object.prototype.hasOwnProperty.call(account, 'accountStatusDetails')) {
    mergedRecord.statusDetails = normalizeRedeemerSheetText(existingRow?.statusDetails);
  }

  return mergedRecord;
}

function applyRedeemerSheetPatch(existingRow, patch) {
  const currentRecord = normalizeRedeemerSheetRowRecord(existingRow);
  const nextRecord = { ...currentRecord };

  if (Object.prototype.hasOwnProperty.call(patch, 'ownerUserTag')) {
    nextRecord.username = normalizeRedeemerSheetText(patch.ownerUserTag) || currentRecord.username;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'ownerUserId')) {
    nextRecord.discordId = normalizeRedeemerSheetText(patch.ownerUserId) || currentRecord.discordId;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'games')) {
    nextRecord.games = buildRedeemerSheetGamesValue(patch.games) || currentRecord.games;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'server')) {
    nextRecord.server = normalizeRedeemerSheetText(patch.server) || currentRecord.server;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sessionStateEnc')) {
    nextRecord.sessionStateEnc = normalizeRedeemerSheetText(patch.sessionStateEnc) || currentRecord.sessionStateEnc;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'connectedAt')) {
    nextRecord.connectedAt = pickLatestRedeemerSheetTimestamp(currentRecord.connectedAt, patch.connectedAt);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastSessionSaveAt')) {
    nextRecord.lastSessionSaveAt = pickLatestRedeemerSheetTimestamp(currentRecord.lastSessionSaveAt, patch.lastSessionSaveAt);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastRedeemAttemptAt')) {
    nextRecord.lastRedeemAttemptAt = pickLatestRedeemerSheetTimestamp(currentRecord.lastRedeemAttemptAt, patch.lastRedeemAttemptAt);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastSessionCheckAt')) {
    nextRecord.lastSessionCheckAt = pickLatestRedeemerSheetTimestamp(currentRecord.lastSessionCheckAt, patch.lastSessionCheckAt);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'statusUpdatedAt')) {
    nextRecord.statusUpdatedAt = pickLatestRedeemerSheetTimestamp(currentRecord.statusUpdatedAt, patch.statusUpdatedAt);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'accountStatus')) {
    nextRecord.status = normalizeRedeemerSheetText(patch.accountStatus);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'accountStatusDetails')) {
    nextRecord.statusDetails = normalizeRedeemerSheetText(patch.accountStatusDetails);
  }

  return nextRecord;
}

function isEncryptedSessionCell(value) {
  return /^\s*\{"v":\d+,"alg":"aes-256-gcm"/u.test(String(value || '').trim());
}

function formatRedeemerSessionCell(value) {
  return String(value || '').trim();
}

function isLikelyRedeemerStatus(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return new Set([
    'working',
    'reconnect_required',
    'not_authenticated',
    'session_invalid',
    'api_error',
    'unknown_error',
    'network_timeout',
    'no_role',
    'invalid',
    'expired',
    'verify_failed',
    'redeem_failed',
    'unusable',
    'max_usage_reached',
    'missing_cookies',
    'character_required',
  ]).has(normalized);
}

function isLikelyRedeemerTimestamp(value) {
  return Number.isFinite(parseSheetDateMs(String(value || '').trim()));
}

function pickRedeemerStatusBaselineDate(row) {
  const candidates = [
    row[10],
    row[9],
    row[8],
    row[7],
    row[6],
  ];

  for (const candidate of candidates) {
    const normalized = formatSheetDate(candidate);
    if (normalized) {
      return normalized;
    }
  }

  return '';
}

function normalizeRedeemerSheetCell(value) {
  return String(value || '').trim();
}

function isReconnectLikeRedeemerStatus(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'reconnect_required'
    || normalized === 'not_authenticated'
    || normalized === 'session_invalid';
}

function looksLikeStaleRedeemerErrorDetails(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  return normalized.includes('retcode=-100')
    || normalized.includes('login status is invalid')
    || normalized.includes('превышено время ожидания')
    || normalized.includes('stage=verifycookietoken')
    || normalized.includes('not_authenticated');
}

function normalizeRedeemerStatusAndDetails(record) {
  const normalizedStatus = normalizeRedeemerSheetCell(record.status).toLowerCase();
  const normalizedDetails = normalizeRedeemerSheetCell(record.statusDetails);
  const normalizedDetailsStatus = normalizedDetails.toLowerCase();

  const stats = {
    clearedWorkingStatusDetails: false,
    clearedDuplicatedStatusDetails: false,
    restoredStatusFromDetails: false,
    preservedReconnectDetails: false,
  };

  if (!normalizedStatus && isLikelyRedeemerStatus(normalizedDetails)) {
    record.status = normalizedDetailsStatus;
    record.statusDetails = '';
    stats.restoredStatusFromDetails = true;
    return stats;
  }

  if (!normalizedStatus) {
    return stats;
  }

  if (normalizedDetails && isLikelyRedeemerStatus(normalizedDetails) && normalizedDetailsStatus === normalizedStatus) {
    record.statusDetails = '';
    stats.clearedDuplicatedStatusDetails = true;
    return stats;
  }

  if (normalizedStatus === 'working') {
    if (normalizedDetails && (isLikelyRedeemerStatus(normalizedDetails) || looksLikeStaleRedeemerErrorDetails(normalizedDetails))) {
      record.statusDetails = '';
      if (isLikelyRedeemerStatus(normalizedDetails)) {
        stats.clearedDuplicatedStatusDetails = true;
      } else {
        stats.clearedWorkingStatusDetails = true;
      }
    }
    return stats;
  }

  if (isReconnectLikeRedeemerStatus(normalizedStatus) && normalizedDetails) {
    stats.preservedReconnectDetails = true;
  }

  return stats;
}

function buildNormalizedRedeemerSheetRowFromRaw(rawRow, rowNumber) {
  const row = Array.isArray(rawRow) ? rawRow : [];
  const normalizedBase = {
    rowNumber,
    accountId: normalizeRedeemerSheetCell(row[0]),
    username: normalizeRedeemerSheetCell(row[1]),
    discordId: normalizeRedeemerSheetCell(row[2]),
    games: normalizeRedeemerSheetCell(row[3]),
    server: normalizeRedeemerSheetCell(row[4]),
    sessionStateEnc: normalizeRedeemerSheetCell(row[5]),
    connectedAt: formatSheetDate(row[6]),
    lastSessionSaveAt: formatSheetDate(row[7]),
    lastRedeemAttemptAt: formatSheetDate(row[8]),
    lastSessionCheckAt: formatSheetDate(row[9]),
    statusUpdatedAt: '',
    status: '',
    statusDetails: '',
  };

  const colK = normalizeRedeemerSheetCell(row[10]);
  const colL = normalizeRedeemerSheetCell(row[11]);
  const colM = normalizeRedeemerSheetCell(row[12]);
  const colN = normalizeRedeemerSheetCell(row[13]);

  let shape = 'unknown';
  if (!colK && isLikelyRedeemerTimestamp(colL) && isLikelyRedeemerStatus(colM)) {
    shape = 'k_empty_l_timestamp_m_status';
    normalizedBase.statusUpdatedAt = formatSheetDate(colL);
    normalizedBase.status = colM;
    normalizedBase.statusDetails = colN || '';
  } else if (!colK && isLikelyRedeemerStatus(colL)) {
    shape = 'k_empty_l_status_m_details';
    normalizedBase.statusUpdatedAt = pickRedeemerStatusBaselineDate(row);
    normalizedBase.status = colL;
    normalizedBase.statusDetails = colM || '';
  } else if (isLikelyRedeemerTimestamp(colK) && isLikelyRedeemerStatus(colL)) {
    shape = 'correct';
    normalizedBase.statusUpdatedAt = formatSheetDate(colK);
    normalizedBase.status = colL;
    normalizedBase.statusDetails = colM || '';
  } else if (isLikelyRedeemerStatus(colK)) {
    shape = 'legacy_status_in_k';
    normalizedBase.statusUpdatedAt = pickRedeemerStatusBaselineDate(row);
    normalizedBase.status = colK;
    normalizedBase.statusDetails = colL || '';
  } else {
    normalizedBase.statusUpdatedAt = formatSheetDate(colK);
    normalizedBase.status = isLikelyRedeemerStatus(colL)
      ? colL
      : (isLikelyRedeemerStatus(colM) ? colM : '');
    normalizedBase.statusDetails = normalizedBase.status === colL
      ? (colM || colN || '')
      : (normalizedBase.status === colM ? (colN || '') : (colM || colL || colN || ''));
  }

  const normalizationStats = normalizeRedeemerStatusAndDetails(normalizedBase);

  return {
    shape,
    record: normalizedBase,
    normalizationStats,
  };
}

async function repairRedeemerAccountsSheetSchema(sheets, spreadsheetId) {
  const headerRange = `${SHEET_NAMES.RedeemerAccounts}!A1:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}1`;
  const rawRange = `${SHEET_NAMES.RedeemerAccounts}!A2:${REDEEMER_ACCOUNT_SHEET_REPAIR_READ_LAST_COLUMN}`;
  const [headerResponse, rawResponse] = await Promise.all([
    runGoogleRequest(
      () => sheets.spreadsheets.values.get({
        spreadsheetId,
        range: headerRange,
      }),
      { label: 'Read redeemer account repair headers' },
    ).catch(() => ({ data: {} })),
    runGoogleRequest(
      () => sheets.spreadsheets.values.get({
        spreadsheetId,
        range: rawRange,
      }),
      { label: 'Read redeemer account raw rows for repair' },
    ).catch(() => ({ data: {} })),
  ]);

  const expectedHeaders = SHEET_HEADERS.redeemerAccounts;
  const currentHeader = headerResponse.data.values ?? [];
  const rawRows = rawResponse.data.values ?? [];
  const normalizedRows = [];
  const currentNormalizedRows = [];
  let shiftedTimestampStatusRows = 0;
  let statusWithoutTimestampRows = 0;
  let correctRows = 0;
  let legacyStatusInKRows = 0;
  let rowsWithExtraData = 0;
  let clearedWorkingStatusDetailsRows = 0;
  let clearedDuplicatedStatusDetailsRows = 0;
  let restoredStatusFromDetailsRows = 0;
  let preservedReconnectDetailsRows = 0;

  for (let index = 0; index < rawRows.length; index += 1) {
    const rawRow = rawRows[index];
    const hasVisibleData = (Array.isArray(rawRow) ? rawRow : []).some((cell) => String(cell || '').trim());
    if (!hasVisibleData) {
      continue;
    }

    if ((Array.isArray(rawRow) ? rawRow : []).slice(REDEEMER_ACCOUNT_SHEET_COLUMN_COUNT).some((cell) => String(cell || '').trim())) {
      rowsWithExtraData += 1;
    }

    const { shape, record, normalizationStats } = buildNormalizedRedeemerSheetRowFromRaw(rawRow, index + 2);
    if (!record.accountId && !record.discordId && !record.username) {
      continue;
    }

    if (shape === 'k_empty_l_timestamp_m_status') {
      shiftedTimestampStatusRows += 1;
    } else if (shape === 'k_empty_l_status_m_details') {
      statusWithoutTimestampRows += 1;
    } else if (shape === 'correct') {
      correctRows += 1;
    } else if (shape === 'legacy_status_in_k') {
      legacyStatusInKRows += 1;
    }

    if (normalizationStats.clearedWorkingStatusDetails) {
      clearedWorkingStatusDetailsRows += 1;
    }
    if (normalizationStats.clearedDuplicatedStatusDetails) {
      clearedDuplicatedStatusDetailsRows += 1;
    }
    if (normalizationStats.restoredStatusFromDetails) {
      restoredStatusFromDetailsRows += 1;
    }
    if (normalizationStats.preservedReconnectDetails) {
      preservedReconnectDetailsRows += 1;
    }

    const normalizedRowValues = buildRedeemerSheetRowValues(record)[0];
    normalizedRows.push(normalizedRowValues);
    currentNormalizedRows.push(normalizedRowValues);
  }

  const expectedData = [expectedHeaders[0], ...normalizedRows];
  const currentData = [
    ...(currentHeader[0] ? [currentHeader[0]] : []),
    ...currentNormalizedRows,
  ];
  const headerMismatch = JSON.stringify(currentHeader) !== JSON.stringify(expectedHeaders);
  const dataMismatch = JSON.stringify(currentData) !== JSON.stringify(expectedData);
  const shouldRewrite = headerMismatch
    || dataMismatch
    || shiftedTimestampStatusRows > 0
    || statusWithoutTimestampRows > 0
    || legacyStatusInKRows > 0
    || clearedWorkingStatusDetailsRows > 0
    || clearedDuplicatedStatusDetailsRows > 0
    || restoredStatusFromDetailsRows > 0
    || rowsWithExtraData > 0;

  if (!shouldRewrite) {
    return {
      rawRowsRead: rawRows.length,
      rewrittenRows: 0,
      shiftedTimestampStatusRows,
      statusWithoutTimestampRows,
      clearedWorkingStatusDetailsRows,
      clearedDuplicatedStatusDetailsRows,
      restoredStatusFromDetailsRows,
      preservedReconnectDetailsRows,
      clearedExtraColumns: false,
    };
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${SHEET_NAMES.RedeemerAccounts}!A1:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}${normalizedRows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: {
        values: expectedData,
      },
    }),
    { label: `Repair ${normalizedRows.length} redeemer account row(s)` },
  );

  if (rawRows.length > normalizedRows.length) {
    await runGoogleRequest(
      () => sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `${SHEET_NAMES.RedeemerAccounts}!A${normalizedRows.length + 2}:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}${rawRows.length + 1}`,
      }),
      { label: 'Clear stale redeemer account rows after repair' },
    ).catch(() => {});
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: `${SHEET_NAMES.RedeemerAccounts}!${REDEEMER_ACCOUNT_SHEET_EXTRA_CLEAR_START_COLUMN}:Z`,
    }),
    { label: 'Clear extra redeemer account columns N:Z after repair' },
  ).catch(() => {});

  setRedeemerAccountRowsCache(normalizedRows.map((row, index) => ({
    rowNumber: index + 2,
    accountId: row[0] || '',
    discordUsername: row[1] || '',
    discordId: row[2] || '',
    hoyoverseAccountName: '',
    games: row[3] || '',
    server: row[4] || '',
    sessionStateEnc: row[5] || '',
    addedAt: row[6] || '',
    updatedAt: row[7] || '',
    lastLoginAt: row[7] || '',
    lastRedeemAttemptAt: row[8] || '',
    lastSessionCheckAt: row[9] || '',
    statusUpdatedAt: row[10] || '',
    accountStatus: row[11] || '',
    accountStatusDetails: row[12] || '',
  })));

  logToFile(
    `Redeemer accounts sheet headers repaired to A:M schema. rawRows=${rawRows.length} rewrittenRows=${normalizedRows.length} shiftedRows=${shiftedTimestampStatusRows} statusOnlyRows=${statusWithoutTimestampRows} legacyStatusInK=${legacyStatusInKRows} clearedWorkingDetails=${clearedWorkingStatusDetailsRows} clearedDuplicatedDetails=${clearedDuplicatedStatusDetailsRows} restoredStatusFromDetails=${restoredStatusFromDetailsRows} preservedReconnectDetails=${preservedReconnectDetailsRows} extraRightDataRows=${rowsWithExtraData}`,
  ).catch(() => {});

  return {
    rawRowsRead: rawRows.length,
    rewrittenRows: normalizedRows.length,
    shiftedTimestampStatusRows,
    statusWithoutTimestampRows,
    clearedWorkingStatusDetailsRows,
    clearedDuplicatedStatusDetailsRows,
    restoredStatusFromDetailsRows,
    preservedReconnectDetailsRows,
    clearedExtraColumns: true,
  };
}

async function syncRedeemerAccountsSheet(accounts) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const existingRows = await getRedeemerAccountRowsCached().catch(() => []);
  const existingRowById = new Map(
    existingRows.map((row) => [normalizeRedeemerSheetAccountId(row.accountId), normalizeRedeemerSheetRowRecord(row)]),
  );
  const validationOrder = new Map([
    ['genshin', 0],
    ['hsr', 1],
    ['zzz', 2],
  ]);
  const sortedAccounts = [...accounts].sort((left, right) => {
    const leftValidation = String(left.id || '').startsWith('validation-');
    const rightValidation = String(right.id || '').startsWith('validation-');
    if (leftValidation !== rightValidation) {
      return leftValidation ? -1 : 1;
    }

    if (leftValidation && rightValidation) {
      const leftGame = Array.isArray(left.games) ? String(left.games[0] || '').trim().toLowerCase() : '';
      const rightGame = Array.isArray(right.games) ? String(right.games[0] || '').trim().toLowerCase() : '';
      return (validationOrder.get(leftGame) ?? 99) - (validationOrder.get(rightGame) ?? 99);
    }

    return String(left.label || left.id || '').localeCompare(String(right.label || right.id || ''), 'ru');
  });

  const rows = sortedAccounts.map((account) => {
    const mergedRecord = mergeRedeemerAccountWithSheetRow(
      account,
      existingRowById.get(normalizeRedeemerSheetAccountId(account.id)),
    );
    return buildRedeemerSheetRowValues(mergedRecord)[0];
  });

  if (rows.length === 0) {
    await runGoogleRequest(
      () => sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `${SHEET_NAMES.RedeemerAccounts}!A2:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}`,
      }),
      { label: 'Clear redeemer account rows' },
    );
    invalidateRedeemerAccountRowsCache();
    return [];
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${SHEET_NAMES.RedeemerAccounts}!A1:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}1`,
      valueInputOption: 'RAW',
      requestBody: {
        values: SHEET_HEADERS.redeemerAccounts,
      },
    }),
    { label: 'Update redeemer accounts header row' },
  );

  await runGoogleRequest(
    () => sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${SHEET_NAMES.RedeemerAccounts}!A2:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}${rows.length + 1}`,
      valueInputOption: 'RAW',
      requestBody: {
        values: rows,
      },
    }),
    { label: `Sync ${rows.length} redeemer account row(s)` },
  );

  if (existingRows.length > rows.length) {
    await runGoogleRequest(
      () => sheets.spreadsheets.values.clear({
        spreadsheetId,
        range: `${SHEET_NAMES.RedeemerAccounts}!A${rows.length + 2}:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}${existingRows.length + 1}`,
      }),
      { label: 'Trim stale redeemer account rows' },
    );
  }

  setRedeemerAccountRowsCache(rows.map((row, index) => ({
    rowNumber: index + 2,
    accountId: row[0] || '',
    discordUsername: row[1] || '',
    discordId: row[2] || '',
    hoyoverseAccountName: '',
    games: row[3] || '',
    server: row[4] || '',
    sessionStateEnc: row[5] || '',
    addedAt: row[6] || '',
    updatedAt: row[7] || '',
    lastLoginAt: row[7] || '',
    lastRedeemAttemptAt: row[8] || '',
    lastSessionCheckAt: row[9] || '',
    statusUpdatedAt: row[10] || '',
    accountStatus: row[11] || '',
    accountStatusDetails: row[12] || '',
  })));
  await ensureRedeemerAccountsSheetPresentationSafely(sheets, spreadsheetId);

  return rows;
}

async function patchRedeemerAccountsSheet(accountPatches) {
  const normalizedPatches = (Array.isArray(accountPatches) ? accountPatches : [])
    .map((entry) => ({
      accountId: normalizeRedeemerSheetAccountId(entry?.accountId),
      patch: entry?.patch && typeof entry.patch === 'object' ? entry.patch : null,
    }))
    .filter((entry) => entry.accountId && entry.patch);

  if (normalizedPatches.length === 0) {
    return 0;
  }

  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const existingRows = await getRedeemerAccountRowsCached();
  const existingRowById = new Map(
    existingRows.map((row) => [normalizeRedeemerSheetAccountId(row.accountId), row]),
  );
  const batchUpdates = [];

  for (const { accountId, patch } of normalizedPatches) {
    const existingRow = existingRowById.get(accountId);
    if (!existingRow?.rowNumber) {
      continue;
    }

    const nextRecord = applyRedeemerSheetPatch(existingRow, patch);
    batchUpdates.push({
      range: `${SHEET_NAMES.RedeemerAccounts}!A${existingRow.rowNumber}:${REDEEMER_ACCOUNT_SHEET_LAST_COLUMN}${existingRow.rowNumber}`,
      values: buildRedeemerSheetRowValues(nextRecord),
    });
  }

  if (batchUpdates.length === 0) {
    return 0;
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'RAW',
        data: batchUpdates,
      },
    }),
    { label: `Patch ${batchUpdates.length} redeemer account row(s)` },
  );

  const patchedRows = cloneRedeemerAccountRows(existingRows).map((row) => {
    const patch = normalizedPatches.find((entry) => entry.accountId === normalizeRedeemerSheetAccountId(row.accountId));
    if (!patch) {
      return row;
    }

    const nextRecord = applyRedeemerSheetPatch(row, patch.patch);
    return {
      rowNumber: row.rowNumber,
      accountId: nextRecord.accountId,
      discordUsername: nextRecord.username,
      discordId: nextRecord.discordId,
      hoyoverseAccountName: '',
      games: nextRecord.games,
      server: nextRecord.server,
      sessionStateEnc: nextRecord.sessionStateEnc,
      addedAt: formatSheetDate(nextRecord.connectedAt),
      updatedAt: formatSheetDate(nextRecord.lastSessionSaveAt),
      lastLoginAt: formatSheetDate(nextRecord.lastSessionSaveAt),
      lastRedeemAttemptAt: formatSheetDate(nextRecord.lastRedeemAttemptAt),
      lastSessionCheckAt: formatSheetDate(nextRecord.lastSessionCheckAt),
      statusUpdatedAt: formatSheetDate(nextRecord.statusUpdatedAt),
      accountStatus: nextRecord.status,
      accountStatusDetails: nextRecord.statusDetails,
    };
  });
  setRedeemerAccountRowsCache(patchedRows);
  await ensureRedeemerAccountsSheetPresentationSafely(sheets, spreadsheetId);

  return batchUpdates.length;
}

async function normalizeRedeemerAccountSheetDates() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const existingRows = await getRedeemerAccountRowsCached({ forceRefresh: true });
  const dateColumns = [
    { columnIndex: 6, field: 'addedAt' },
    { columnIndex: 7, field: 'updatedAt' },
    { columnIndex: 8, field: 'lastRedeemAttemptAt' },
    { columnIndex: 9, field: 'lastSessionCheckAt' },
    { columnIndex: 10, field: 'statusUpdatedAt' },
  ];
  const batchUpdates = [];
  let migratedRows = 0;
  let updatedCells = 0;

  for (const row of existingRows) {
    let rowChanged = false;

    for (const { columnIndex, field } of dateColumns) {
      const currentValue = String(row[field] || '').trim();
      if (!currentValue) {
        continue;
      }

      const formattedValue = formatSheetDate(currentValue);
      if (!formattedValue || formattedValue === currentValue) {
        continue;
      }

      batchUpdates.push({
        range: `${SHEET_NAMES.RedeemerAccounts}!${columnNumberToLetters(columnIndex + 1)}${row.rowNumber}`,
        values: [[formattedValue]],
      });
      row[field] = formattedValue;
      if (field === 'updatedAt') {
        row.lastLoginAt = formattedValue;
      }
      rowChanged = true;
      updatedCells += 1;
    }

    if (rowChanged) {
      migratedRows += 1;
    }
  }

  if (batchUpdates.length > 0) {
    await runGoogleRequest(
      () => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: 'RAW',
          data: batchUpdates,
        },
      }),
      { label: `Normalize ${batchUpdates.length} redeemer account date cell(s)` },
    );
    setRedeemerAccountRowsCache(existingRows);
  }

  await ensureRedeemerAccountsSheetPresentationSafely(sheets, spreadsheetId);

  return {
    migratedRows,
    updatedCells,
    totalRows: existingRows.length,
  };
}

export const ImportCodeGI = (data) => importCodes(SHEET_NAMES.Genshin_Impact_Codes, data);
export const ImportCodeHSR = (data) => importCodes(SHEET_NAMES.Honkai_Star_Rail_Codes, data);
export const ImportCodeZZZ = (data) => importCodes(SHEET_NAMES.Zenless_Zone_Zero_Codes, data);
export const GetPendingCodeInfosGI = () => getPendingPromoCodes(SHEET_NAMES.Genshin_Impact_Codes);
export const GetPendingCodeInfosHSR = () => getPendingPromoCodes(SHEET_NAMES.Honkai_Star_Rail_Codes);
export const GetPendingCodeInfosZZZ = () => getPendingPromoCodes(SHEET_NAMES.Zenless_Zone_Zero_Codes);
export const GetCodesForRevalidationGI = () => getRevalidationPromoCodes(SHEET_NAMES.Genshin_Impact_Codes);
export const GetCodesForRevalidationHSR = () => getRevalidationPromoCodes(SHEET_NAMES.Honkai_Star_Rail_Codes);
export const GetCodesForRevalidationZZZ = () => getRevalidationPromoCodes(SHEET_NAMES.Zenless_Zone_Zero_Codes);
export const GetCurrentActiveCodesGI = () => getCurrentActivePromoCodes(SHEET_NAMES.Genshin_Impact_Codes);
export const GetCurrentActiveCodesHSR = () => getCurrentActivePromoCodes(SHEET_NAMES.Honkai_Star_Rail_Codes);
export const GetCurrentActiveCodesZZZ = () => getCurrentActivePromoCodes(SHEET_NAMES.Zenless_Zone_Zero_Codes);
export const MaterializeLiveCodeRowsGI = (rows) => materializeLivePromoCodes(SHEET_NAMES.Genshin_Impact_Codes, rows);
export const MaterializeLiveCodeRowsHSR = (rows) => materializeLivePromoCodes(SHEET_NAMES.Honkai_Star_Rail_Codes, rows);
export const MaterializeLiveCodeRowsZZZ = (rows) => materializeLivePromoCodes(SHEET_NAMES.Zenless_Zone_Zero_Codes, rows);
export const MarkCodesSentGI = (rowNumbers) => markPromoCodesSent(SHEET_NAMES.Genshin_Impact_Codes, rowNumbers);
export const MarkCodesSentHSR = (rowNumbers) => markPromoCodesSent(SHEET_NAMES.Honkai_Star_Rail_Codes, rowNumbers);
export const MarkCodesSentZZZ = (rowNumbers) => markPromoCodesSent(SHEET_NAMES.Zenless_Zone_Zero_Codes, rowNumbers);
export const DeleteCodeRowsGI = (rowNumbers) => deletePromoCodeRows(SHEET_NAMES.Genshin_Impact_Codes, rowNumbers);
export const DeleteCodeRowsHSR = (rowNumbers) => deletePromoCodeRows(SHEET_NAMES.Honkai_Star_Rail_Codes, rowNumbers);
export const DeleteCodeRowsZZZ = (rowNumbers) => deletePromoCodeRows(SHEET_NAMES.Zenless_Zone_Zero_Codes, rowNumbers);
export const UpdateCodeValidationGI = (updates) => updatePromoCodeValidation(SHEET_NAMES.Genshin_Impact_Codes, updates);
export const UpdateCodeValidationHSR = (updates) => updatePromoCodeValidation(SHEET_NAMES.Honkai_Star_Rail_Codes, updates);
export const UpdateCodeValidationZZZ = (updates) => updatePromoCodeValidation(SHEET_NAMES.Zenless_Zone_Zero_Codes, updates);
export const ListSubscribers = () => listSubscribersFromSheet();
export const ListSubscriberRows = () => getSubscriberRows().then(({ rows }) => rows);
export const AddSubscribers = (userIds) => addSubscribersToSheet(userIds);
export const UpdateSubscriberUsernames = (entries) => updateSubscriberUsernames(entries);
export const UpdateSubscriberDeliveryStatuses = (entries) => updateSubscriberDeliveryStatuses(entries);
export const UpsertSubscriberPreferences = (userId, username = '', options = {}) => upsertSubscriberPreferences(userId, username, options);
export const RemoveSubscriber = (userId) => removeSubscriberFromSheet(userId);
export const MigrateSubscribersSheetSchema = () => migrateSubscribersSheetSchema();
export const RepairSubscribersSheetUi = () => repairSubscribersSheetUi();
export const ListRedeemerAccounts = () => getRedeemerAccountRows();
export const ReplaceRedeemerAccountsSheet = (accounts) => syncRedeemerAccountsSheet(accounts);
export const PatchRedeemerAccountsSheet = (accountPatches) => patchRedeemerAccountsSheet(accountPatches);
export const NormalizeRedeemerAccountSheetDates = () => normalizeRedeemerAccountSheetDates();
export const RepairRedeemerAccountsSheetSchema = async () => {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  return repairRedeemerAccountsSheetSchema(sheets, spreadsheetId);
};
export const ReadLegacyRedeemerAccountSessions = () => readLegacyRedeemerAccountSessions();
export const CleanSuspiciousCodeDescriptions = () => cleanSuspiciousCodeDescriptions();
export const CleanupMalformedPromoCodeRows = () => cleanupAllMalformedPromoCodeRows();
export const SortAllPromoCodeSheets = () => sortAllPromoCodeSheets();
export const RefreshAllPromoCodeBooleanFormatting = () => refreshAllPromoCodeBooleanFormatting();
