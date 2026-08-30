import * as CONSTS from '../consts.js';
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../config.js';
import {
  GetCurrentActiveCodesGI,
  GetCurrentActiveCodesHSR,
  GetCurrentActiveCodesZZZ,
  GetCodesForRevalidationGI,
  GetCodesForRevalidationHSR,
  GetCodesForRevalidationZZZ,
  UpdateCodeValidationGI,
  UpdateCodeValidationHSR,
  UpdateCodeValidationZZZ,
} from '../database.js';
import { listSubscriberRows } from '../subscribers.js';
import { normalizeCodeValue } from '../codeIdentity.js';
import { sendErrorReport } from '../discordClient.js';
import { listRedeemerAccounts } from './accountStore.js';
import { markRedeemerAccountIssue, markRedeemerAccountWorking } from './accountStatus.js';
import {
  isValidationAccountErrorClassification,
  savePromoValidationResult,
} from '../promoValidationCache.js';
import {
  buildRetryAfterAt,
  checkAutoRedeemAttempt,
  resolveAutoRedeemAttemptStatus,
  saveAutoRedeemAttempt,
} from './autoRedeemAttemptStore.js';
import {
  extractCooldownSeconds,
  redeemGenshinCodeDirect,
  redeemHSRCodeDirect,
  redeemZZZCodeDirect,
} from './directRedeem.js';

const REDEEM_STATUS_DELAY_MS = 5000;
const REVALIDATION_INACTIVE_CLASSIFICATIONS = new Set(['expired', 'invalid', 'unusable', 'max_usage_reached']);
const VALIDATION_ACCOUNT_NAMES = {
  genshin: ['U****lH'],
  hsr: ['S****gs'],
  zzz: ['J****23'],
};
const VALIDATION_LABEL_FALLBACKS = {
  genshin: [],
  hsr: [],
  zzz: [],
};
const SUBSCRIBER_BACKFILL_CACHE_PATH = path.join(projectRoot, 'data', 'subscriber-active-code-backfill.json');
const validationAccountErrorReportLastSentAt = new Map();
const VALIDATION_ACCOUNT_ERROR_REPORT_THROTTLE_MS = 30 * 60 * 1000;

async function getSubscriberPreferencesMap() {
  const subscriberRows = await listSubscriberRows();
  return new Map(
    subscriberRows.map((row) => [row.userId, row]),
  );
}

function isAutoCodeRedemptionEnabled(account, subscriberPreferences) {
  const ownerUserId = String(account?.ownerUserId || '').trim();
  if (!ownerUserId) {
    return true;
  }

  const subscriberRow = subscriberPreferences.get(ownerUserId);
  if (!subscriberRow) {
    return true;
  }

  return subscriberRow.autoCodeRedemption !== false;
}

function filterAccountsByAutoCodeRedemption(accounts, subscriberPreferences, logToFile = () => {}, gameLabel = 'game') {
  const enabledAccounts = [];

  for (const account of accounts) {
    if (accountRequiresReconnect(account)) {
      logToFile(`Skipped auto-redeem: account requires reconnect. game=${gameLabel} account=${account.id}`);
      continue;
    }

    if (isAutoCodeRedemptionEnabled(account, subscriberPreferences)) {
      enabledAccounts.push(account);
    }
  }

  return enabledAccounts;
}

function formatCheckedAt(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');

  return [
    `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  ].join(' ');
}

function normalizeStatus(classification) {
  return String(classification || '').trim().toLowerCase();
}

function accountRequiresReconnect(account) {
  const status = normalizeStatus(account?.accountStatus);
  return status === 'reconnect_required'
    || status === 'not_authenticated'
    || status === 'session_invalid';
}

function isDeterministicValidationStatus(classification) {
  return new Set([
    'success',
    'already_redeemed',
    'expired',
    'invalid',
    'unusable',
    'max_usage_reached',
  ]).has(normalizeStatus(classification));
}

function mapValidationState(classification) {
  switch (normalizeStatus(classification)) {
    case 'success':
    case 'already_redeemed':
      return {
        active: 'TRUE',
        redeemStatus: normalizeStatus(classification),
      };
    case 'expired':
    case 'invalid':
    case 'unusable':
    case 'max_usage_reached':
      return {
        active: 'FALSE',
        redeemStatus: normalizeStatus(classification),
      };
    case 'cooldown':
    case 'not_authenticated':
    case 'character_required':
    case 'unknown':
    default:
      return {
        active: '',
        redeemStatus: normalizeStatus(classification) || 'unknown',
      };
  }
}

function buildPostReason(classification, text = '') {
  const normalizedClassification = normalizeStatus(classification) || 'unknown';
  const normalizedText = String(text || '').trim();
  return normalizedText
    ? `validation_${normalizedClassification}: ${normalizedText}`
    : `validation_${normalizedClassification}`;
}

function isLiveCodeClassification(classification) {
  return new Set(['success', 'already_redeemed']).has(normalizeStatus(classification));
}

async function rememberPromoValidationResult({
  gameKey,
  row,
  classification,
  text = '',
  logToFile = () => {},
}) {
  try {
    if (isValidationAccountErrorClassification(classification)) {
      const reportKey = `${gameKey}:${normalizeStatus(classification)}`;
      const lastSentAt = validationAccountErrorReportLastSentAt.get(reportKey) || 0;
      const message = `Validation account error while checking promo code. game=${gameKey} code=${row.code} classification=${normalizeStatus(classification)} text=${text || '(empty)'}`;
      logToFile(message, 'WARN');
      if (Date.now() - lastSentAt >= VALIDATION_ACCOUNT_ERROR_REPORT_THROTTLE_MS) {
        validationAccountErrorReportLastSentAt.set(reportKey, Date.now());
        sendErrorReport(message, {
          title: 'Promo validation account error',
          fileName: 'promo-validation-account-error.txt',
        }).catch(() => {});
      }
    }

    await savePromoValidationResult({
      game: gameKey,
      code: row.code,
      originalCode: row.code,
      classification,
      text,
      source: row.source || '',
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    logToFile(`Failed to store promo validation cache: game=${gameKey} code=${row.code} error=${error.message}`, 'WARN');
  }
}

function shouldRetryWithAnotherValidationAccount(classification) {
  const normalized = normalizeStatus(classification);
  return normalized === 'not_authenticated' || normalized === 'reconnect_required';
}

function getRetryDelayMsForClassification(classification) {
  const normalized = normalizeStatus(classification);
  if (normalized === 'network_timeout') {
    return 30 * 60 * 1000;
  }

  if (normalized === 'api_error' || normalized === 'unknown_error') {
    return 60 * 60 * 1000;
  }

  return 45 * 60 * 1000;
}

function classifyThrownAutoRedeemError(error) {
  const message = String(error?.message || '').trim();
  const normalizedMessage = message.toLowerCase();
  if (
    normalizedMessage.includes('timeout')
    || normalizedMessage.includes('timed out')
    || normalizedMessage.includes('etimedout')
  ) {
    return 'network_timeout';
  }

  if (
    normalizedMessage.includes('econnreset')
    || normalizedMessage.includes('econnrefused')
    || normalizedMessage.includes('enotfound')
    || normalizedMessage.includes('eai_again')
    || normalizedMessage.includes('network')
  ) {
    return 'api_error';
  }

  return 'unknown_error';
}

export async function executeAutoRedeemAttempt({
  gameKey,
  gameType,
  account,
  code,
  logPrefix,
  logToFile = () => {},
  freshValidation = false,
}, {
  checkAttempt = checkAutoRedeemAttempt,
  saveAttempt = saveAutoRedeemAttempt,
  redeemGenshin = redeemGenshinCodeWithCooldownRetry,
  redeemOther = redeemCodeWithCooldownRetry,
} = {}) {
  if (accountRequiresReconnect(account)) {
    logToFile(`Skipped auto-redeem: account requires reconnect. code=${code} account=${account.id}`);
    return {
      skipped: true,
      fromCache: false,
      requestPerformed: false,
      result: {
        classification: 'reconnect_required',
        retcode: null,
        sessionVerified: false,
        result: {
          text: account.accountStatusDetails || 'Account requires reconnect.',
        },
      },
    };
  }

  const normalizedCode = normalizeCodeValue(code);
  if (!freshValidation) {
    const dedupeCheck = await checkAttempt(gameKey, normalizedCode, account.id);
    if (dedupeCheck.skip) {
      const classification = dedupeCheck.entry?.classification || 'unknown';
      logToFile(
        `Skipped auto-redeem duplicate: code=${normalizedCode} account=${account.id} classification=${classification}`,
      );
      return {
        skipped: true,
        fromCache: true,
        requestPerformed: false,
        result: {
          classification,
          retcode: dedupeCheck.entry?.retcode ?? null,
          sessionVerified: classification !== 'not_authenticated',
          result: {
            text: dedupeCheck.entry?.text || '',
          },
        },
      };
    }
  }

  const onStep = (message) => {
    logToFile(`${logPrefix}: code=${code} account=${account.id} | ${message}`);
  };

  try {
    let result;
    if (gameType === CONSTS.Games.Genshin_Impact) {
      result = await redeemGenshin({
        accountId: account.id,
        code,
        onStep,
        logToFile,
      });
    } else {
      result = await redeemOther({
        gameType,
        accountId: account.id,
        code,
        server: account.server || '',
        onStep,
        logToFile,
      });
    }

    const classification = normalizeStatus(result.classification) || 'unknown_error';
    if (!freshValidation) {
      const status = resolveAutoRedeemAttemptStatus(classification);
      await saveAttempt({
        game: gameKey,
        code: normalizedCode,
        originalCode: code,
        accountId: account.id,
        classification,
        retcode: result.retcode ?? null,
        text: result.result?.text || '',
        status,
        retryAfterAt: status === 'retryable'
          ? buildRetryAfterAt(getRetryDelayMsForClassification(classification))
          : '',
      });
    }

    return {
      skipped: false,
      fromCache: false,
      requestPerformed: true,
      result,
    };
  } catch (error) {
    if (!freshValidation) {
      const classification = classifyThrownAutoRedeemError(error);
      await saveAttempt({
        game: gameKey,
        code: normalizedCode,
        originalCode: code,
        accountId: account.id,
        classification,
        retcode: null,
        text: error.message,
        status: resolveAutoRedeemAttemptStatus(classification),
        retryAfterAt: buildRetryAfterAt(getRetryDelayMsForClassification(classification)),
      });
    }
    throw error;
  }
}

async function runSheetSyncSafely(label, task, logToFile = () => {}) {
  try {
    return await task();
  } catch (error) {
    logToFile(`[sheet-sync] ${label} failed: ${error.message}`, 'ERROR');
    return null;
  }
}

async function syncRedeemerAccountHealth(account, gameKey, result, logToFile = () => {}) {
  if (!account?.id || !result || typeof result !== 'object') {
    return;
  }

  if (normalizeStatus(result.classification) !== 'not_authenticated') {
    if (result.sessionVerified) {
      const changed = await markRedeemerAccountWorking(account.id, {
        currentStatus: account.accountStatus || '',
      });
      if (changed) {
        account.accountStatus = 'working';
        account.accountStatusDetails = '';
      }
    }
    return;
  }

  await markRedeemerAccountIssue({
    account,
    gameKey,
    kind: 'not_authenticated',
    stage: result.failureStage || 'redeem',
    retcode: result.retcode,
    message: result.result?.text || '',
    logToFile,
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function getGameKey(gameType) {
  switch (gameType) {
    case CONSTS.Games.Genshin_Impact:
      return 'genshin';
    case CONSTS.Games.HSR:
      return 'hsr';
    case CONSTS.Games.ZZZ:
      return 'zzz';
    default:
      throw new Error(`Unsupported game type: ${gameType}`);
  }
}

function getGameTypeFromKey(gameKey) {
  switch (String(gameKey || '').trim().toLowerCase()) {
    case 'genshin':
      return CONSTS.Games.Genshin_Impact;
    case 'hsr':
      return CONSTS.Games.HSR;
    case 'zzz':
      return CONSTS.Games.ZZZ;
    default:
      return null;
  }
}

export function getAutoRedeemGameTypesForAccounts(accounts = []) {
  const gameTypes = new Set();

  for (const account of Array.isArray(accounts) ? accounts : []) {
    for (const gameKey of Array.isArray(account?.games) ? account.games : []) {
      const gameType = getGameTypeFromKey(gameKey);
      if (gameType !== null) {
        gameTypes.add(gameType);
      }
    }
  }

  return [...gameTypes];
}

function getGameValidationReadModel(gameType) {
  switch (gameType) {
    case CONSTS.Games.Genshin_Impact:
      return {
        getRows: GetCodesForRevalidationGI,
        updateRows: UpdateCodeValidationGI,
        label: 'Genshin',
      };
    case CONSTS.Games.HSR:
      return {
        getRows: GetCodesForRevalidationHSR,
        updateRows: UpdateCodeValidationHSR,
        label: 'HSR',
      };
    case CONSTS.Games.ZZZ:
      return {
        getRows: GetCodesForRevalidationZZZ,
        updateRows: UpdateCodeValidationZZZ,
        label: 'ZZZ',
      };
    default:
      throw new Error(`Unsupported game type: ${gameType}`);
  }
}

function getCurrentActiveCodesReadModel(gameType) {
  switch (gameType) {
    case CONSTS.Games.Genshin_Impact:
      return {
        getRows: GetCurrentActiveCodesGI,
        label: 'Genshin',
      };
    case CONSTS.Games.HSR:
      return {
        getRows: GetCurrentActiveCodesHSR,
        label: 'HSR',
      };
    case CONSTS.Games.ZZZ:
      return {
        getRows: GetCurrentActiveCodesZZZ,
        label: 'ZZZ',
      };
    default:
      throw new Error(`Unsupported game type: ${gameType}`);
  }
}

function loadSubscriberBackfillCache() {
  try {
    if (!fs.existsSync(SUBSCRIBER_BACKFILL_CACHE_PATH)) {
      return {};
    }

    return JSON.parse(fs.readFileSync(SUBSCRIBER_BACKFILL_CACHE_PATH, 'utf8')) || {};
  } catch (error) {
    console.error(`Failed to load subscriber backfill cache: ${error.message}`);
    return {};
  }
}

function saveSubscriberBackfillCache(cache) {
  try {
    fs.mkdirSync(path.dirname(SUBSCRIBER_BACKFILL_CACHE_PATH), { recursive: true });
    fs.writeFileSync(SUBSCRIBER_BACKFILL_CACHE_PATH, JSON.stringify(cache, null, 2));
  } catch (error) {
    console.error(`Failed to save subscriber backfill cache: ${error.message}`);
  }
}

async function waitBetweenRedeemStatusChecks(logToFile = () => {}, reason = '') {
  const suffix = reason ? ` (${reason})` : '';
  logToFile(`Waiting 5s between redeem status checks${suffix}.`);
  await sleep(REDEEM_STATUS_DELAY_MS);
}

async function redeemGenshinCodeWithCooldownRetry({
  accountId,
  code,
  onStep = () => {},
  logToFile = () => {},
  maxAttempts = 3,
}) {
  let attempt = 0;

  while (attempt < maxAttempts) {
    const result = await redeemGenshinCodeDirect({
      accountId,
      code,
      onStep,
    });

    if (normalizeStatus(result.classification) !== 'cooldown') {
      return result;
    }

    attempt += 1;
    if (attempt >= maxAttempts) {
      return result;
    }

    const cooldownSeconds = extractCooldownSeconds(result.result?.text || '') || 5;
    const waitMs = (cooldownSeconds + 1) * 1000;
    logToFile(`Cooldown detected for code=${code} account=${accountId}. Waiting ${cooldownSeconds + 1}s before retry ${attempt + 1}/${maxAttempts}.`);
    await sleep(waitMs);
  }

  return redeemGenshinCodeDirect({
    accountId,
    code,
    onStep,
  });
}

function getDirectRedeemer(gameType) {
  switch (gameType) {
    case CONSTS.Games.Genshin_Impact:
      return redeemGenshinCodeDirect;
    case CONSTS.Games.HSR:
      return redeemHSRCodeDirect;
    case CONSTS.Games.ZZZ:
      return redeemZZZCodeDirect;
    default:
      throw new Error(`Unsupported game type: ${gameType}`);
  }
}

async function redeemCodeWithCooldownRetry({
  gameType,
  accountId,
  code,
  server = '',
  onStep = () => {},
  logToFile = () => {},
  maxAttempts = 3,
}) {
  const directRedeemer = getDirectRedeemer(gameType);
  let attempt = 0;

  while (attempt < maxAttempts) {
    const result = await directRedeemer({
      accountId,
      code,
      server,
      onStep,
    });

    if (normalizeStatus(result.classification) !== 'cooldown') {
      return result;
    }

    attempt += 1;
    if (attempt >= maxAttempts) {
      return result;
    }

    const cooldownSeconds = extractCooldownSeconds(result.result?.text || '') || 5;
    const waitMs = (cooldownSeconds + 1) * 1000;
    logToFile(`Cooldown detected for code=${code} account=${accountId}. Waiting ${cooldownSeconds + 1}s before retry ${attempt + 1}/${maxAttempts}.`);
    await sleep(waitMs);
  }

  return directRedeemer({
    accountId,
    code,
    server,
    onStep,
  });
}

async function runValidationAttempt({
  gameType,
  account,
  code,
  logPrefix,
  logToFile = () => {},
  freshValidation = false,
}) {
  const attempt = await executeAutoRedeemAttempt({
    gameKey: getGameKey(gameType),
    gameType,
    account,
    code,
    logToFile,
    logPrefix,
    freshValidation,
  });

  return {
    ...attempt.result,
    requestPerformed: attempt.requestPerformed === true,
    cached: attempt.fromCache === true,
  };
}

async function findValidationAttempt({
  gameType,
  accounts,
  code,
  logPrefix,
  resultPrefix,
  failurePrefix,
  logToFile = () => {},
  freshValidation = false,
}) {
  let fallbackAttempt = null;
  const attemptedAccountIds = [];

  for (const account of accounts) {
    attemptedAccountIds.push(account.id);

    try {
      const result = await runValidationAttempt({
        gameType,
        account,
        code,
        logPrefix,
        logToFile,
        freshValidation,
      });
      const attempt = { account, result, attemptedAccountIds: [...attemptedAccountIds] };

      logToFile(
        `${resultPrefix}: code=${code} account=${account.id} classification=${result.classification} text=${result.result?.text || '(empty)'}`,
      );
      await syncRedeemerAccountHealth(account, getGameKey(gameType), result, logToFile);

      if (!fallbackAttempt) {
        fallbackAttempt = attempt;
      }

      if (shouldRetryWithAnotherValidationAccount(result.classification)) {
        logToFile(
          `Stored session looks expired for account ${account.id}. Trying another linked account for validation before finalizing code ${code}.`,
        );
        continue;
      }

      return attempt;
    } catch (error) {
      logToFile(`${failurePrefix}: code=${code} account=${account.id} error=${error.message}`, 'ERROR');

      if (!fallbackAttempt) {
        fallbackAttempt = {
          account,
          result: {
            classification: 'error',
            result: { text: error.message },
            requestPerformed: false,
            cached: false,
          },
          attemptedAccountIds: [...attemptedAccountIds],
        };
      }
    }
  }

  return fallbackAttempt;
}

function pickPreferredValidationAccount(accounts) {
  return accounts.find((account) => account.hoyoverseAccountName === 'U****lH')
    || accounts[0]
    || null;
}

function pickPreferredValidationAccountForGame(accounts, gameKey) {
  const normalizedNames = (VALIDATION_ACCOUNT_NAMES[gameKey] || []).map((entry) => entry.toLowerCase());
  const normalizedLabels = (VALIDATION_LABEL_FALLBACKS[gameKey] || []).map((entry) => entry.toLowerCase());

  return accounts.find((account) => normalizedNames.includes(String(account.hoyoverseAccountName || '').trim().toLowerCase()))
    || accounts.find((account) => normalizedLabels.includes(String(account.label || '').trim().toLowerCase()))
    || accounts[0]
    || null;
}

async function getPrimaryGenshinValidationAccount() {
  const subscriberPreferences = await getSubscriberPreferencesMap();
  const allAccounts = await listRedeemerAccounts();
  const genshinAccounts = filterAccountsByAutoCodeRedemption(allAccounts.filter((account) => (
    Array.isArray(account.games) && account.games.includes('genshin') && account.sessionStateEnc
  )), subscriberPreferences);

  if (genshinAccounts.length === 0) {
    return null;
  }

  return pickPreferredValidationAccount(genshinAccounts);
}

async function getAccountsForGame(gameKey) {
  const subscriberPreferences = await getSubscriberPreferencesMap();
  const allAccounts = await listRedeemerAccounts();
  return filterAccountsByAutoCodeRedemption(allAccounts.filter((account) => (
    Array.isArray(account.games) && account.games.includes(gameKey) && account.sessionStateEnc
  )), subscriberPreferences);
}

async function getPrimaryValidationAccount(gameType) {
  const gameKey = getGameKey(gameType);
  const accounts = await getAccountsForGame(gameKey);
  if (accounts.length === 0) {
    return null;
  }

  return pickPreferredValidationAccountForGame(accounts, gameKey);
}

function sortAccountsForProcessing(accounts, preferredAccountId) {
  if (!preferredAccountId) {
    return accounts;
  }

  return [
    ...accounts.filter((account) => account.id === preferredAccountId),
    ...accounts.filter((account) => account.id !== preferredAccountId),
  ];
}

function selectValidationResult(results, preferredAccountId) {
  const preferredResult = results.find((entry) => entry.accountId === preferredAccountId);
  if (preferredResult && isDeterministicValidationStatus(preferredResult.classification)) {
    return preferredResult;
  }

  return results.find((entry) => isDeterministicValidationStatus(entry.classification))
    || preferredResult
    || results[0]
    || null;
}

async function processGenshinRows(rows, logToFile = () => {}) {
  const subscriberPreferences = await getSubscriberPreferencesMap();
  const allAccounts = await listRedeemerAccounts();
  const genshinAccounts = filterAccountsByAutoCodeRedemption(allAccounts.filter((account) => (
    Array.isArray(account.games) && account.games.includes('genshin') && account.sessionStateEnc
  )), subscriberPreferences, logToFile, 'Genshin');

  if (genshinAccounts.length === 0) {
    logToFile('Auto-redeem skipped for Genshin: no configured accounts with stored sessions.');
    return;
  }

  const validationAccount = pickPreferredValidationAccount(genshinAccounts);
  const orderedAccounts = sortAccountsForProcessing(genshinAccounts, validationAccount?.id || '');
  const validationUpdates = [];

  for (const row of rows) {
    const redeemResults = [];
    logToFile(`Auto-redeem started for Genshin code ${row.code} across ${orderedAccounts.length} account(s).`);

    for (const account of orderedAccounts) {
      try {
        const { result: redeemResult } = await executeAutoRedeemAttempt({
          gameKey: 'genshin',
          gameType: CONSTS.Games.Genshin_Impact,
          account,
          code: row.code,
          logToFile,
          logPrefix: 'Auto-redeem step',
        });

        redeemResults.push({
          accountId: account.id,
          classification: redeemResult.classification,
          text: redeemResult.result?.text || '',
        });
        await syncRedeemerAccountHealth(account, 'genshin', redeemResult, logToFile);
        logToFile(`Auto-redeem result: code=${row.code} account=${account.id} classification=${redeemResult.classification} text=${redeemResult.result?.text || '(empty)'}`);
      } catch (error) {
        redeemResults.push({
          accountId: account.id,
          classification: 'error',
          text: error.message,
        });
        logToFile(`Auto-redeem failed: code=${row.code} account=${account.id} error=${error.message}`, 'ERROR');
      }

      if (account !== orderedAccounts[orderedAccounts.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, `next account for code=${row.code}`);
      }
    }

    const validationResult = selectValidationResult(redeemResults, validationAccount?.id || '');
    const validationState = mapValidationState(validationResult?.classification || 'unknown');
    validationUpdates.push({
      rowNumber: row.rowNumber,
      active: validationState.active,
      redeemStatus: validationState.redeemStatus,
      checkedAt: formatCheckedAt(),
      postReason: '',
    });

    if (row !== rows[rows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
    }
  }

  if (validationUpdates.length > 0) {
    await runSheetSyncSafely('Update Genshin validation rows', () => UpdateCodeValidationGI(validationUpdates), logToFile);
  }
}

export async function validateGenshinCodeWithPrimaryAccount(code, logToFile = () => {}, { freshValidation = false } = {}) {
  const accounts = await getAccountsForGame('genshin');
  if (accounts.length === 0) {
    throw new Error('No configured Genshin redeemer accounts with stored sessions.');
  }
  const orderedAccounts = sortAccountsForProcessing(accounts, pickPreferredValidationAccount(accounts)?.id || '');
  const attempt = await findValidationAttempt({
    gameType: CONSTS.Games.Genshin_Impact,
    accounts: orderedAccounts,
    code,
    logPrefix: 'Validation step',
    resultPrefix: 'Validation result',
    failurePrefix: 'Validation failed',
    logToFile,
    freshValidation,
  });
  const validationAccount = attempt?.account;
  const validationResult = attempt?.result;

  if (!validationAccount || !validationResult) {
    throw new Error('Genshin validation could not run because no linked account produced a result.');
  }

  return {
    accountId: validationAccount.id,
    accountName: validationAccount.hoyoverseAccountName || validationAccount.label || validationAccount.id,
    classification: validationResult.classification,
    text: validationResult.result?.text || '',
    isLive: isLiveCodeClassification(validationResult.classification),
    requestPerformed: validationResult.requestPerformed === true,
    cached: validationResult.cached === true,
  };
}

async function validateDirectRedeemCodeWithPrimaryAccount(gameType, code, logToFile = () => {}) {
  const gameKey = getGameKey(gameType);
  const accounts = await getAccountsForGame(gameKey);
  if (accounts.length === 0) {
    throw new Error(`No configured ${getGameKey(gameType)} redeemer accounts with stored sessions.`);
  }
  const orderedAccounts = sortAccountsForProcessing(accounts, pickPreferredValidationAccountForGame(accounts, gameKey)?.id || '');
  const attempt = await findValidationAttempt({
    gameType,
    accounts: orderedAccounts,
    code,
    logPrefix: 'Validation step',
    resultPrefix: 'Validation result',
    failurePrefix: 'Validation failed',
    logToFile,
  });
  const validationAccount = attempt?.account;
  const result = attempt?.result;

  if (!validationAccount || !result) {
    throw new Error(`${gameKey} validation could not run because no linked account produced a result.`);
  }

  return {
    accountId: validationAccount.id,
    accountName: validationAccount.hoyoverseAccountName || validationAccount.label || validationAccount.id,
    classification: result.classification,
    text: result.result?.text || '',
    isLive: isLiveCodeClassification(result.classification),
  };
}

export async function validateCodeWithPrimaryAccount(gameType, code, logToFile = () => {}) {
  if (gameType === CONSTS.Games.Genshin_Impact) {
    return validateGenshinCodeWithPrimaryAccount(code, logToFile);
  }

  if (gameType === CONSTS.Games.HSR || gameType === CONSTS.Games.ZZZ) {
    return validateDirectRedeemCodeWithPrimaryAccount(gameType, code, logToFile);
  }

  throw new Error(`Unsupported game type: ${gameType}`);
}

export async function prepareGenshinRowsForPublication(rows, logToFile = () => {}) {
  const subscriberPreferences = await getSubscriberPreferencesMap();
  const allAccounts = await listRedeemerAccounts();
  const genshinAccounts = filterAccountsByAutoCodeRedemption(allAccounts.filter((account) => (
    Array.isArray(account.games) && account.games.includes('genshin') && account.sessionStateEnc
  )), subscriberPreferences, logToFile, 'Genshin');

  if (genshinAccounts.length === 0) {
    logToFile('Auto-redeem skipped for Genshin: no configured accounts with stored sessions.');
    return {
      rowsToPost: rows,
      rowNumbersToDelete: [],
      rowNumbersToFinalize: [],
      validationUpdates: [],
    };
  }

  const validationAccount = pickPreferredValidationAccount(genshinAccounts);
  const rowsToPost = [];
  const rowNumbersToDelete = [];
  const rowNumbersToFinalize = [];
  const validationUpdates = [];

  for (const row of rows) {
    logToFile(`Auto-redeem started for Genshin code ${row.code} using validation account ${validationAccount.id}.`);
    const orderedAccounts = sortAccountsForProcessing(genshinAccounts, validationAccount?.id || '');
    const validationAttempt = await findValidationAttempt({
      gameType: CONSTS.Games.Genshin_Impact,
      accounts: orderedAccounts,
      code: row.code,
      logPrefix: 'Auto-redeem step',
      resultPrefix: 'Auto-redeem result',
      failurePrefix: 'Auto-redeem failed',
      logToFile,
    });

    const validationClassification = validationAttempt?.result?.classification || 'unknown';
    const validationText = validationAttempt?.result?.result?.text || '';
    const attemptedAccountIds = new Set(validationAttempt?.attemptedAccountIds || [validationAccount.id]);
    const otherAccounts = genshinAccounts.filter((account) => !attemptedAccountIds.has(account.id));

    const validationState = mapValidationState(validationClassification);
    validationUpdates.push({
      rowNumber: row.rowNumber,
      active: validationState.active,
      redeemStatus: validationState.redeemStatus,
      checkedAt: formatCheckedAt(),
    });
    await rememberPromoValidationResult({
      gameKey: 'genshin',
      row,
      classification: validationClassification,
      text: validationText,
      logToFile,
    });

    if (normalizeStatus(validationClassification) === 'invalid') {
      validationUpdates[validationUpdates.length - 1].postReason = buildPostReason(validationClassification, validationText);
      logToFile(`Code ${row.code} not posted: validation_result=${normalizeStatus(validationClassification) || 'unknown'} text="${validationText || '(empty)'}" action=cache_and_delete`);
      if (row.rowNumber > 0) {
        rowNumbersToDelete.push(row.rowNumber);
      }
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    if (!isLiveCodeClassification(validationClassification)) {
      rowNumbersToFinalize.push(row.rowNumber);
      if (row.rowNumber > 0 && !rowNumbersToDelete.includes(row.rowNumber)) {
        rowNumbersToDelete.push(row.rowNumber);
      }
      validationUpdates[validationUpdates.length - 1].postReason = buildPostReason(validationClassification, validationText);
      logToFile(`Code ${row.code} not posted: validation_result=${normalizeStatus(validationClassification) || 'unknown'} text="${validationText || '(empty)'}" action=cache_and_delete`);
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    rowsToPost.push({
      ...row,
      active: 'TRUE',
      validationClassification: normalizeStatus(validationClassification),
      validationText,
      checkedAt: validationUpdates[validationUpdates.length - 1].checkedAt,
    });

    for (const account of otherAccounts) {
      try {
        const { result: redeemResult } = await executeAutoRedeemAttempt({
          gameKey: 'genshin',
          gameType: CONSTS.Games.Genshin_Impact,
          account,
          code: row.code,
          logToFile,
          logPrefix: 'Auto-redeem step',
        });

        await syncRedeemerAccountHealth(account, 'genshin', redeemResult, logToFile);
        logToFile(`Auto-redeem result: code=${row.code} account=${account.id} classification=${redeemResult.classification} text=${redeemResult.result?.text || '(empty)'}`);
      } catch (error) {
        logToFile(`Auto-redeem failed: code=${row.code} account=${account.id} error=${error.message}`, 'ERROR');
      }

      if (account !== otherAccounts[otherAccounts.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, `next account for code=${row.code}`);
      }
    }

    if (row !== rows[rows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
    }
  }

  const sheetValidationUpdates = validationUpdates.filter((entry) => entry.rowNumber > 0);
  if (sheetValidationUpdates.length > 0) {
    await runSheetSyncSafely('Update Genshin validation rows', () => UpdateCodeValidationGI(sheetValidationUpdates), logToFile);
  }

  return {
    rowsToPost,
    rowNumbersToDelete,
    rowNumbersToFinalize,
    validationUpdates,
  };
}

async function prepareDirectRowsForPublication(gameType, rows, logToFile = () => {}) {
  const gameKey = getGameKey(gameType);
  const accounts = await getAccountsForGame(gameKey);

  if (accounts.length === 0) {
    logToFile(`Auto-redeem skipped for ${gameKey}: no configured accounts with stored sessions.`);
    return {
      rowsToPost: rows,
      rowNumbersToDelete: [],
      rowNumbersToFinalize: [],
      validationUpdates: [],
    };
  }

  const validationAccount = pickPreferredValidationAccountForGame(accounts, gameKey);
  const rowsToPost = [];
  const rowNumbersToDelete = [];
  const rowNumbersToFinalize = [];
  const validationUpdates = [];

  for (const row of rows) {
    logToFile(`Auto-redeem started for ${gameKey.toUpperCase()} code ${row.code} using validation account ${validationAccount.id}.`);
    const orderedAccounts = sortAccountsForProcessing(accounts, validationAccount?.id || '');
    const validationAttempt = await findValidationAttempt({
      gameType,
      accounts: orderedAccounts,
      code: row.code,
      logPrefix: 'Auto-redeem step',
      resultPrefix: 'Auto-redeem result',
      failurePrefix: 'Auto-redeem failed',
      logToFile,
    });

    const validationClassification = validationAttempt?.result?.classification || 'unknown';
    const validationText = validationAttempt?.result?.result?.text || '';
    const attemptedAccountIds = new Set(validationAttempt?.attemptedAccountIds || [validationAccount.id]);
    const otherAccounts = accounts.filter((account) => !attemptedAccountIds.has(account.id));

    const validationState = mapValidationState(validationClassification);
    validationUpdates.push({
      rowNumber: row.rowNumber,
      active: validationState.active,
      redeemStatus: validationState.redeemStatus,
      checkedAt: formatCheckedAt(),
      postReason: '',
    });
    await rememberPromoValidationResult({
      gameKey,
      row,
      classification: validationClassification,
      text: validationText,
      logToFile,
    });

    if (normalizeStatus(validationClassification) === 'invalid') {
      validationUpdates[validationUpdates.length - 1].postReason = buildPostReason(validationClassification, validationText);
      logToFile(`Code ${row.code} not posted: validation_result=${normalizeStatus(validationClassification) || 'unknown'} text="${validationText || '(empty)'}" action=cache_and_delete`);
      if (row.rowNumber > 0) {
        rowNumbersToDelete.push(row.rowNumber);
      }
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    if (!isLiveCodeClassification(validationClassification)) {
      rowNumbersToFinalize.push(row.rowNumber);
      if (row.rowNumber > 0 && !rowNumbersToDelete.includes(row.rowNumber)) {
        rowNumbersToDelete.push(row.rowNumber);
      }
      validationUpdates[validationUpdates.length - 1].postReason = buildPostReason(validationClassification, validationText);
      logToFile(`Code ${row.code} not posted: validation_result=${normalizeStatus(validationClassification) || 'unknown'} text="${validationText || '(empty)'}" action=cache_and_delete`);
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    rowsToPost.push({
      ...row,
      active: 'TRUE',
      validationClassification: normalizeStatus(validationClassification),
      validationText,
      checkedAt: validationUpdates[validationUpdates.length - 1].checkedAt,
    });

    for (const account of otherAccounts) {
      try {
        const { result: redeemResult } = await executeAutoRedeemAttempt({
          gameKey,
          gameType,
          account,
          code: row.code,
          logToFile,
          logPrefix: 'Auto-redeem step',
        });

        await syncRedeemerAccountHealth(account, gameKey, redeemResult, logToFile);
        logToFile(`Auto-redeem result: code=${row.code} account=${account.id} classification=${redeemResult.classification} text=${redeemResult.result?.text || '(empty)'}`);
      } catch (error) {
        logToFile(`Auto-redeem failed: code=${row.code} account=${account.id} error=${error.message}`, 'ERROR');
      }

      if (account !== otherAccounts[otherAccounts.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, `next account for code=${row.code}`);
      }
    }

    if (row !== rows[rows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
    }
  }

  const { updateRows } = getGameValidationReadModel(gameType);
  const sheetValidationUpdates = validationUpdates.filter((entry) => entry.rowNumber > 0);
  if (sheetValidationUpdates.length > 0) {
    await runSheetSyncSafely(`Update ${gameKey.toUpperCase()} validation rows`, () => updateRows(sheetValidationUpdates), logToFile);
  }

  return {
    rowsToPost,
    rowNumbersToDelete,
    rowNumbersToFinalize,
    validationUpdates,
  };
}

export async function prepareRowsForPublicationByGame(gameType, rows, logToFile = () => {}) {
  if (gameType === CONSTS.Games.Genshin_Impact) {
    return prepareGenshinRowsForPublication(rows, logToFile);
  }

  if (gameType === CONSTS.Games.HSR || gameType === CONSTS.Games.ZZZ) {
    return prepareDirectRowsForPublication(gameType, rows, logToFile);
  }

  return {
    rowsToPost: rows,
    rowNumbersToDelete: [],
    rowNumbersToFinalize: [],
  };
}

export async function autoRedeemPendingCodes({
  gameType,
  rows,
  logToFile = () => {},
}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return;
  }

  if (gameType === CONSTS.Games.Genshin_Impact) {
    await processGenshinRows(rows, logToFile);
    return;
  }

  if (gameType === CONSTS.Games.HSR || gameType === CONSTS.Games.ZZZ) {
    await prepareDirectRowsForPublication(gameType, rows, logToFile);
    return;
  }

  logToFile(`Auto-redeem is not implemented yet for game type ${gameType}.`);
}

export async function redeemCurrentActiveCodesForSubscriber({
  userId,
  gameTypes,
  logToFile = () => {},
}) {
  const normalizedUserId = String(userId || '').trim();
  const requestedGames = [...new Set((Array.isArray(gameTypes) ? gameTypes : []).filter(Boolean))];

  if (!normalizedUserId || requestedGames.length === 0) {
    return [];
  }

  const allAccounts = await listRedeemerAccounts();
  const subscriberAccounts = allAccounts.filter((account) => (
    String(account.ownerUserId || '').trim() === normalizedUserId
    && account.sessionStateEnc
  ));

  const summaries = [];

  for (const gameType of requestedGames) {
    const gameKey = getGameKey(gameType);
    const { getRows, label } = getCurrentActiveCodesReadModel(gameType);
    const gameAccounts = subscriberAccounts.filter((account) => (
      Array.isArray(account.games) && account.games.includes(gameKey)
    ));

    if (gameAccounts.length === 0) {
      logToFile(`Subscriber backfill skipped for ${label}: user ${normalizedUserId} has no linked account with a stored session.`);
      summaries.push({
        gameType,
        label,
        activeCodes: 0,
        attempted: 0,
        success: 0,
        alreadyRedeemed: 0,
        failed: 0,
        skipped: true,
        reason: 'no_linked_accounts',
      });
      continue;
    }

    const activeRows = await getRows();
    if (activeRows.length === 0) {
      logToFile(`Subscriber backfill skipped for ${label}: there are no active promo codes right now.`);
      summaries.push({
        gameType,
        label,
        activeCodes: 0,
        attempted: 0,
        success: 0,
        alreadyRedeemed: 0,
        failed: 0,
        skipped: true,
        reason: 'no_active_codes',
      });
      continue;
    }

    let attempted = 0;
    let success = 0;
    let alreadyRedeemed = 0;
    let failed = 0;

    logToFile(`Subscriber backfill started for ${label}: user=${normalizedUserId} activeCodes=${activeRows.length} accounts=${gameAccounts.length}.`);

    for (const row of activeRows) {
      for (const account of gameAccounts) {
        attempted += 1;
        try {
          const result = await runValidationAttempt({
            gameType,
            account,
            code: row.code,
            logPrefix: 'Subscriber backfill step',
            logToFile,
          });
          const classification = normalizeStatus(result.classification);

          if (classification === 'success') {
            success += 1;
          } else if (classification === 'already_redeemed') {
            alreadyRedeemed += 1;
          } else {
            failed += 1;
          }

          logToFile(`Subscriber backfill result: game=${label} code=${row.code} account=${account.id} classification=${classification || 'unknown'} text=${result.result?.text || '(empty)'}`);
        } catch (error) {
          failed += 1;
          logToFile(`Subscriber backfill failed: game=${label} code=${row.code} account=${account.id} error=${error.message}`, 'ERROR');
        }

        if (account !== gameAccounts[gameAccounts.length - 1]) {
          await waitBetweenRedeemStatusChecks(logToFile, `next account for subscriber backfill code=${row.code}`);
        }
      }

      if (row !== activeRows[activeRows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, `next subscriber backfill code for ${label}`);
      }
    }

    logToFile(`Subscriber backfill finished for ${label}: user=${normalizedUserId} attempted=${attempted} success=${success} alreadyRedeemed=${alreadyRedeemed} failed=${failed}.`);
    summaries.push({
      gameType,
      label,
      activeCodes: activeRows.length,
      attempted,
      success,
      alreadyRedeemed,
      failed,
      skipped: false,
      reason: '',
    });
  }

  return summaries;
}

export async function backfillActiveCodesForEligibleSubscribers(logToFile = () => {}) {
  const subscriberRows = await listSubscriberRows();
  const allAccounts = await listRedeemerAccounts();
  const cache = loadSubscriberBackfillCache();
  let cacheChanged = false;

  for (const subscriber of subscriberRows) {
    if (subscriber.autoCodeRedemption !== true) {
      continue;
    }

    const linkedAccounts = allAccounts.filter((account) => (
        String(account.ownerUserId || '').trim() === String(subscriber.userId || '').trim()
        && account.sessionStateEnc
      ));

    const redeemGameTypes = getAutoRedeemGameTypesForAccounts(linkedAccounts);
    if (redeemGameTypes.length === 0) {
      continue;
    }

    const linkedAccountSignature = linkedAccounts
      .map((account) => `${account.id}:${(Array.isArray(account.games) ? account.games : []).slice().sort().join(',')}`)
      .sort();

    if (linkedAccountSignature.length === 0) {
      continue;
    }

    const signature = JSON.stringify({
      redeemGames: redeemGameTypes.map((gameType) => getGameKey(gameType)).sort(),
      linkedAccounts: linkedAccountSignature,
    });

    if (cache[subscriber.userId] === signature) {
      continue;
    }

    logToFile(`Subscriber active-code backfill scheduled for user ${subscriber.userId}.`);
    await redeemCurrentActiveCodesForSubscriber({
      userId: subscriber.userId,
      gameTypes: redeemGameTypes,
      logToFile,
    });

    cache[subscriber.userId] = signature;
    cacheChanged = true;
  }

  if (cacheChanged) {
    saveSubscriberBackfillCache(cache);
  }
}

export async function revalidateActiveGenshinCodes(logToFile = () => {}, {
  getRows = GetCodesForRevalidationGI,
  getValidationAccount = getPrimaryGenshinValidationAccount,
  validateCode = validateGenshinCodeWithPrimaryAccount,
  updateRows = UpdateCodeValidationGI,
  now = () => new Date(),
} = {}) {
  const activeRows = await getRows();
  if (activeRows.length === 0) {
    logToFile('Daily Genshin revalidation skipped: no active codes or codes without status.');
    return;
  }

  const validationAccount = await getValidationAccount();
  if (!validationAccount) {
    logToFile('Daily Genshin revalidation skipped: no configured accounts with stored sessions.');
    return;
  }

  logToFile(`Daily Genshin revalidation started for ${activeRows.length} active code(s) using ${validationAccount.id}.`);

  const updates = [];
  for (const row of activeRows) {
    try {
      const result = await validateCode(row.code, (message) => {
        logToFile(`Daily revalidation step: code=${row.code} | ${message}`);
      }, { freshValidation: true });

      if (result.cached) {
        logToFile(`Daily revalidation ignored cached result: code=${row.code} classification=${result.classification}.`, 'WARN');
        continue;
      }

      if (!result.requestPerformed) {
        updates.push({
          rowNumber: row.rowNumber,
          active: row.active,
          redeemStatus: row.redeemStatus,
          checkedAt: row.checkedAt,
          postReason: buildPostReason('error', result.text || 'Fresh validation did not perform a HoYoVerse request.'),
        });
        logToFile(`Daily revalidation failed without a HoYoVerse result: code=${row.code} error=${result.text || 'request_not_performed'}`, 'ERROR');
        continue;
      }

      const classification = normalizeStatus(result.classification) || 'unknown';
      let active = row.active;
      if (classification === 'success') {
        active = 'TRUE';
      } else if (REVALIDATION_INACTIVE_CLASSIFICATIONS.has(classification)) {
        active = 'FALSE';
      }

      updates.push({
        rowNumber: row.rowNumber,
        active,
        redeemStatus: classification,
        checkedAt: formatCheckedAt(now()),
        postReason: classification === 'success'
          ? ''
          : buildPostReason(classification === 'already_redeemed' ? 'ambiguous_already_redeemed' : classification, result.text),
      });
      logToFile(`Daily revalidation result: code=${row.code} classification=${result.classification} text=${result.text || '(empty)'}`);
    } catch (error) {
      updates.push({
        rowNumber: row.rowNumber,
        active: row.active,
        redeemStatus: row.redeemStatus,
        checkedAt: row.checkedAt,
        postReason: buildPostReason('error', error.message),
      });
      logToFile(`Daily revalidation failed: code=${row.code} error=${error.message}`, 'ERROR');
    }

    if (row !== activeRows[activeRows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next daily code');
    }
  }

  if (updates.length > 0) {
    await runSheetSyncSafely('Update daily Genshin revalidation rows', () => updateRows(updates), logToFile);
  }
}

async function revalidateActiveCodesForGame(gameType, logToFile = () => {}) {
  const {
    getRows,
    updateRows,
    label,
  } = getGameValidationReadModel(gameType);
  const activeRows = await getRows();
  if (activeRows.length === 0) {
    logToFile(`Daily ${label} revalidation skipped: no active codes or codes without status.`);
    return;
  }

  const validationAccount = await getPrimaryValidationAccount(gameType);
  if (!validationAccount) {
    logToFile(`Daily ${label} revalidation skipped: no configured accounts with stored sessions.`);
    return;
  }

  logToFile(`Daily ${label} revalidation started for ${activeRows.length} active code(s) using ${validationAccount.id}.`);

  const updates = [];
  for (const row of activeRows) {
    try {
      const result = await validateCodeWithPrimaryAccount(gameType, row.code, (message) => {
        logToFile(`Daily revalidation step: code=${row.code} | ${message}`);
      });
      const state = mapValidationState(result.classification);
      updates.push({
        rowNumber: row.rowNumber,
        active: state.active,
        redeemStatus: state.redeemStatus,
        checkedAt: formatCheckedAt(),
        postReason: isLiveCodeClassification(result.classification) ? '' : buildPostReason(result.classification, result.text),
      });
      logToFile(`Daily revalidation result: code=${row.code} classification=${result.classification} text=${result.text || '(empty)'}`);
    } catch (error) {
      updates.push({
        rowNumber: row.rowNumber,
        active: row.active,
        redeemStatus: row.redeemStatus || 'error',
        checkedAt: formatCheckedAt(),
        postReason: buildPostReason('error', error.message),
      });
      logToFile(`Daily revalidation failed: code=${row.code} error=${error.message}`, 'ERROR');
    }

    if (row !== activeRows[activeRows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next daily code');
    }
  }

  if (updates.length > 0) {
    await runSheetSyncSafely(`Update daily ${label} revalidation rows`, () => updateRows(updates), logToFile);
  }
}

export async function revalidateActiveHSRCodes(logToFile = () => {}) {
  return revalidateActiveCodesForGame(CONSTS.Games.HSR, logToFile);
}

export async function revalidateActiveZZZCodes(logToFile = () => {}) {
  return revalidateActiveCodesForGame(CONSTS.Games.ZZZ, logToFile);
}
