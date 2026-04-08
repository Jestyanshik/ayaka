import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { google } from 'googleapis';
import { EMBED_LIMIT } from './consts.js';
import { files, googleSheetsConfig } from './config.js';

const SHEET_NAMES = {
  Genshin_Impact_Codes: 'genshin_codes',
  Honkai_Star_Rail_Codes: 'hsr_codes',
  Zenless_Zone_Zero_Codes: 'zzz_codes',
  Subscribers: 'subscribers',
};
const SHEET_HEADERS = {
  codes: [['Code', 'Contents', 'AddedAt', 'Sent']],
  subscribers: [['Username', 'UserId', 'AddedAt']],
};

let sheetsClientPromise;
let driveClientPromise;
let spreadsheetIdPromise;
let sheetsReadyPromise;
let sheetsStateWriteQueue = Promise.resolve();
const GOOGLE_RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const GOOGLE_RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

function parsePromoCodes(data) {
  return data
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [code, ...descriptionParts] = line.split('+');
      return {
        code: code?.trim(),
        description: descriptionParts.join('+').trim() || '',
      };
    })
    .filter(({ code }) => Boolean(code));
}

function formatAddedAt(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');

  return [
    `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  ].join(' ');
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

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function shouldRetryGoogleRequest(error) {
  const status = error?.code ?? error?.status ?? error?.response?.status;
  const errorCode = error?.cause?.code ?? error?.error?.code ?? error?.errno;

  return GOOGLE_RETRYABLE_STATUS_CODES.has(status)
    || GOOGLE_RETRYABLE_ERROR_CODES.has(errorCode);
}

async function runGoogleRequest(request, { retries = 4, label = 'Google API request' } = {}) {
  let attempt = 0;

  while (true) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= retries || !shouldRetryGoogleRequest(error)) {
        throw error;
      }

      const delayMs = Math.min(1500 * (2 ** attempt), 10_000);
      console.warn(
        `${label} failed (attempt ${attempt + 1}/${retries + 1}). Retrying in ${delayMs}ms...`,
      );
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

async function ensureSheetExists(sheets, spreadsheetId, sheetTitle) {
  const spreadsheet = await runGoogleRequest(
    () => sheets.spreadsheets.get({ spreadsheetId }),
    { label: `Load spreadsheet metadata for ${sheetTitle}` },
  );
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
  }

  const expectedHeaders = sheetTitle === SHEET_NAMES.Subscribers
    ? SHEET_HEADERS.subscribers
    : SHEET_HEADERS.codes;
  const lastColumn = sheetTitle === SHEET_NAMES.Subscribers ? 'C' : 'D';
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
      range: `${sheetTitle}!A2:D`,
    }),
    { label: `Read existing codes from ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  return new Map(
    rows
      .map((row, index) => ({
        rowNumber: index + 2,
        code: row[0]?.trim(),
        description: row[1]?.trim() || '',
        addedAt: row[2]?.trim() || '',
        sentRaw: row[3],
      }))
      .filter((row) => row.code)
      .map((row) => [row.code, row]),
  );
}

async function appendCodes(sheets, spreadsheetId, sheetTitle, rows) {
  await runGoogleRequest(
    () => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${sheetTitle}!A:D`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: rows,
      },
    }),
    { label: `Append codes to ${sheetTitle}` },
  );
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
        data: updates.map(({ rowNumber, description }) => ({
          range: `${sheetTitle}!B${rowNumber}`,
          values: [[description]],
        })),
      },
    }),
    { label: `Update descriptions in ${sheetTitle}` },
  );
}

async function getPendingCodes(sheets, spreadsheetId, sheetTitle) {
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetTitle}!A2:D`,
    }),
    { label: `Read pending codes from ${sheetTitle}` },
  );

  const rows = response.data.values ?? [];
  return rows
    .map((row, index) => ({
      rowNumber: index + 2,
      code: row[0]?.trim(),
      description: row[1]?.trim() || '',
      addedAt: row[2]?.trim() || '',
      sent: String(row[3] ?? '').toLowerCase() === 'true',
    }))
    .filter((row) => row.code && !row.sent);
}

async function markCodesAsSent(sheets, spreadsheetId, sheetTitle, rowNumbers) {
  if (rowNumbers.length === 0) {
    return;
  }

  await runGoogleRequest(
    () => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'RAW',
        data: rowNumbers.map((rowNumber) => ({
          range: `${sheetTitle}!D${rowNumber}`,
          values: [['true']],
        })),
      },
    }),
    { label: `Mark codes as sent in ${sheetTitle}` },
  );
}

async function importCodes(sheetTitle, data) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const parsedCodes = parsePromoCodes(data);

  if (parsedCodes.length === 0) {
    return [];
  }

  const existingCodes = await getExistingCodes(sheets, spreadsheetId, sheetTitle);
  const newCodes = [];
  const descriptionUpdates = [];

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
      continue;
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
    });

    if (newCodes.length >= EMBED_LIMIT) {
      break;
    }
  }

  if (newCodes.length === 0) {
    if (descriptionUpdates.length > 0) {
      await updateCodeDescriptions(sheets, spreadsheetId, sheetTitle, descriptionUpdates);
    }
    return [];
  }

  if (descriptionUpdates.length > 0) {
    await updateCodeDescriptions(sheets, spreadsheetId, sheetTitle, descriptionUpdates);
  }

  await appendCodes(
    sheets,
    spreadsheetId,
    sheetTitle,
    newCodes.map(({ code, description, addedAt }) => [code, description, addedAt, 'false']),
  );

  return newCodes.map(({ code }) => code);
}

export async function ensureDatabaseReady() {
  return ensureSheetsReady();
}

async function getPendingPromoCodes(sheetTitle) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  return getPendingCodes(sheets, spreadsheetId, sheetTitle);
}

async function markPromoCodesSent(sheetTitle, rowNumbers) {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  return markCodesAsSent(sheets, spreadsheetId, sheetTitle, rowNumbers);
}

async function listSubscribersFromSheet() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:C`,
    }),
    { label: 'Read subscribers list' },
  ).catch(() => ({ data: {} }));

  const rows = response.data.values ?? [];
  return rows
    .map((row) => (row.length >= 3 ? row[1] : row[0])?.trim())
    .filter(Boolean);
}

async function getSubscriberRows() {
  const { sheets, spreadsheetId } = await ensureSheetsReady();
  const response = await runGoogleRequest(
    () => sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A2:C`,
    }),
    { label: 'Read subscriber rows' },
  ).catch(() => ({ data: {} }));

  const rows = response.data.values ?? [];
  return {
    sheets,
    spreadsheetId,
    rows: rows.map((row, index) => ({
      rowNumber: index + 2,
      username: (row.length >= 3 ? row[0] : '')?.trim() || '',
      userId: (row.length >= 3 ? row[1] : row[0])?.trim(),
      addedAt: (row.length >= 3 ? row[2] : row[1])?.trim() || '',
    })).filter((row) => row.userId),
  };
}

async function addSubscriberToSheet(userId, username = '') {
  await addSubscribersToSheet([{ userId, username }]);
  return { subscribed: true };
}

async function removeSubscriberFromSheet(userId) {
  const { sheets, spreadsheetId, rows } = await getSubscriberRows();
  const target = rows.find((row) => row.userId === userId);

  if (!target) {
    return { subscribed: false };
  }

  const spreadsheet = await runGoogleRequest(
    () => sheets.spreadsheets.get({ spreadsheetId }),
    { label: 'Load spreadsheet metadata for subscriber deletion' },
  );
  const sheet = (spreadsheet.data.sheets ?? []).find(
    (item) => item.properties?.title === SHEET_NAMES.Subscribers,
  );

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

async function toggleSubscriberInSheet(userId, username = '') {
  const subscribers = await listSubscribersFromSheet();

  if (subscribers.includes(userId)) {
    return removeSubscriberFromSheet(userId);
  }

  return addSubscriberToSheet(userId, username);
}

async function addSubscribersToSheet(subscribers) {
  const normalizedSubscribers = [];
  const seenUserIds = new Set();

  for (const entry of subscribers) {
    const userId = typeof entry === 'string' ? entry.trim() : entry?.userId?.trim();
    const username = typeof entry === 'string' ? '' : (entry?.username || '').trim();

    if (!userId || seenUserIds.has(userId)) {
      continue;
    }

    seenUserIds.add(userId);
    normalizedSubscribers.push({ userId, username });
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
  await runGoogleRequest(
    () => sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${SHEET_NAMES.Subscribers}!A:C`,
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: missingSubscribers.map(({ userId, username }) => [username, userId, addedAt]),
      },
    }),
    { label: `Append ${missingSubscribers.length} subscriber(s)` },
  );

  return missingSubscribers.map(({ userId }) => userId);
}

async function updateSubscriberUsernames(entries) {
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

      const username = entry.username?.trim() || '';
      if (!username || target.username === username) {
        return null;
      }

      return {
        rowNumber: target.rowNumber,
        username,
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
        data: updates.map(({ rowNumber, username }) => ({
          range: `${SHEET_NAMES.Subscribers}!A${rowNumber}`,
          values: [[username]],
        })),
      },
    }),
    { label: `Update ${updates.length} subscriber username(s)` },
  );

  return updates.length;
}

export const ImportCodeGI = (data) => importCodes(SHEET_NAMES.Genshin_Impact_Codes, data);
export const ImportCodeHSR = (data) => importCodes(SHEET_NAMES.Honkai_Star_Rail_Codes, data);
export const ImportCodeZZZ = (data) => importCodes(SHEET_NAMES.Zenless_Zone_Zero_Codes, data);
export const GetPendingCodeInfosGI = () => getPendingPromoCodes(SHEET_NAMES.Genshin_Impact_Codes);
export const GetPendingCodeInfosHSR = () => getPendingPromoCodes(SHEET_NAMES.Honkai_Star_Rail_Codes);
export const GetPendingCodeInfosZZZ = () => getPendingPromoCodes(SHEET_NAMES.Zenless_Zone_Zero_Codes);
export const MarkCodesSentGI = (rowNumbers) => markPromoCodesSent(SHEET_NAMES.Genshin_Impact_Codes, rowNumbers);
export const MarkCodesSentHSR = (rowNumbers) => markPromoCodesSent(SHEET_NAMES.Honkai_Star_Rail_Codes, rowNumbers);
export const MarkCodesSentZZZ = (rowNumbers) => markPromoCodesSent(SHEET_NAMES.Zenless_Zone_Zero_Codes, rowNumbers);
export const ListSubscribers = () => listSubscribersFromSheet();
export const ListSubscriberRows = () => getSubscriberRows().then(({ rows }) => rows);
export const AddSubscribers = (userIds) => addSubscribersToSheet(userIds);
export const UpdateSubscriberUsernames = (entries) => updateSubscriberUsernames(entries);
export const ToggleSubscriber = (userId, username = '') => toggleSubscriberInSheet(userId, username);
