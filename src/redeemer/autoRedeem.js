import * as CONSTS from '../consts.js';
import {
  GetCodesForRevalidationGI,
  GetCodesForRevalidationHSR,
  GetCodesForRevalidationZZZ,
  UpdateCodeValidationGI,
  UpdateCodeValidationHSR,
  UpdateCodeValidationZZZ,
} from '../database.js';
import { listSubscriberRows } from '../subscribers.js';
import { listRedeemerAccounts } from './accountStore.js';
import {
  extractCooldownSeconds,
  redeemGenshinCodeDirect,
  redeemHSRCodeDirect,
  redeemZZZCodeDirect,
} from './directRedeem.js';

const REDEEM_STATUS_DELAY_MS = 5000;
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
    if (isAutoCodeRedemptionEnabled(account, subscriberPreferences)) {
      enabledAccounts.push(account);
      continue;
    }

    logToFile(`Auto-redeem skipped for ${gameLabel}: account ${account.id} is linked to Discord user ${account.ownerUserId} with Auto_Code_Redemption disabled.`);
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

function isLiveCodeClassification(classification) {
  return new Set(['success', 'already_redeemed']).has(normalizeStatus(classification));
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
        const redeemResult = await redeemGenshinCodeDirect({
          accountId: account.id,
          code: row.code,
          onStep: (message) => {
            logToFile(`Auto-redeem step: code=${row.code} account=${account.id} | ${message}`);
          },
        });

        redeemResults.push({
          accountId: account.id,
          classification: redeemResult.classification,
          text: redeemResult.result?.text || '',
        });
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
    });

    if (row !== rows[rows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
    }
  }

  if (validationUpdates.length > 0) {
    await UpdateCodeValidationGI(validationUpdates);
  }
}

export async function validateGenshinCodeWithPrimaryAccount(code, logToFile = () => {}) {
  const validationAccount = await getPrimaryGenshinValidationAccount();
  if (!validationAccount) {
    throw new Error('No configured Genshin redeemer accounts with stored sessions.');
  }
  const validationResult = await redeemGenshinCodeWithCooldownRetry({
    accountId: validationAccount.id,
    code,
    onStep: (message) => {
      logToFile(`Validation step: code=${code} account=${validationAccount.id} | ${message}`);
    },
    logToFile,
  });

  return {
    accountId: validationAccount.id,
    accountName: validationAccount.hoyoverseAccountName || validationAccount.label || validationAccount.id,
    classification: validationResult.classification,
    text: validationResult.result?.text || '',
    isLive: isLiveCodeClassification(validationResult.classification),
  };
}

async function validateDirectRedeemCodeWithPrimaryAccount(gameType, code, logToFile = () => {}) {
  const validationAccount = await getPrimaryValidationAccount(gameType);
  if (!validationAccount) {
    throw new Error(`No configured ${getGameKey(gameType)} redeemer accounts with stored sessions.`);
  }

  const result = await redeemCodeWithCooldownRetry({
    gameType,
    accountId: validationAccount.id,
    code,
    server: validationAccount.server || '',
    onStep: (message) => {
      logToFile(`Validation step: code=${code} account=${validationAccount.id} | ${message}`);
    },
    logToFile,
  });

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
  const otherAccounts = genshinAccounts.filter((account) => account.id !== validationAccount?.id);
  const rowsToPost = [];
  const rowNumbersToDelete = [];
  const rowNumbersToFinalize = [];
  const validationUpdates = [];

  for (const row of rows) {
    logToFile(`Auto-redeem started for Genshin code ${row.code} using validation account ${validationAccount.id}.`);

    let validationClassification = 'unknown';
    let validationText = '';

    try {
      const validationResult = await redeemGenshinCodeWithCooldownRetry({
        accountId: validationAccount.id,
        code: row.code,
        onStep: (message) => {
          logToFile(`Auto-redeem step: code=${row.code} account=${validationAccount.id} | ${message}`);
        },
        logToFile,
      });

      validationClassification = validationResult.classification;
      validationText = validationResult.result?.text || '';
      logToFile(`Auto-redeem result: code=${row.code} account=${validationAccount.id} classification=${validationClassification} text=${validationText || '(empty)'}`);
    } catch (error) {
      validationClassification = 'error';
      validationText = error.message;
      logToFile(`Auto-redeem failed: code=${row.code} account=${validationAccount.id} error=${error.message}`, 'ERROR');
    }

    const validationState = mapValidationState(validationClassification);
    validationUpdates.push({
      rowNumber: row.rowNumber,
      active: validationState.active,
      redeemStatus: validationState.redeemStatus,
      checkedAt: formatCheckedAt(),
    });

    if (normalizeStatus(validationClassification) === 'invalid') {
      rowNumbersToDelete.push(row.rowNumber);
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    if (!isLiveCodeClassification(validationClassification)) {
      rowNumbersToFinalize.push(row.rowNumber);
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    rowsToPost.push(row);

    for (const account of otherAccounts) {
      try {
        const redeemResult = await redeemGenshinCodeWithCooldownRetry({
          accountId: account.id,
          code: row.code,
          onStep: (message) => {
            logToFile(`Auto-redeem step: code=${row.code} account=${account.id} | ${message}`);
          },
          logToFile,
        });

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

  if (validationUpdates.length > 0) {
    await UpdateCodeValidationGI(validationUpdates);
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
  const otherAccounts = accounts.filter((account) => account.id !== validationAccount?.id);
  const rowsToPost = [];
  const rowNumbersToDelete = [];
  const rowNumbersToFinalize = [];
  const validationUpdates = [];

  for (const row of rows) {
    logToFile(`Auto-redeem started for ${gameKey.toUpperCase()} code ${row.code} using validation account ${validationAccount.id}.`);

    let validationClassification = 'unknown';
    let validationText = '';

    try {
      const validationResult = await redeemCodeWithCooldownRetry({
        gameType,
        accountId: validationAccount.id,
        code: row.code,
        server: validationAccount.server || '',
        onStep: (message) => {
          logToFile(`Auto-redeem step: code=${row.code} account=${validationAccount.id} | ${message}`);
        },
        logToFile,
      });

      validationClassification = validationResult.classification;
      validationText = validationResult.result?.text || '';
      logToFile(`Auto-redeem result: code=${row.code} account=${validationAccount.id} classification=${validationClassification} text=${validationText || '(empty)'}`);
    } catch (error) {
      validationClassification = 'error';
      validationText = error.message;
      logToFile(`Auto-redeem failed: code=${row.code} account=${validationAccount.id} error=${error.message}`, 'ERROR');
    }

    const validationState = mapValidationState(validationClassification);
    validationUpdates.push({
      rowNumber: row.rowNumber,
      active: validationState.active,
      redeemStatus: validationState.redeemStatus,
      checkedAt: formatCheckedAt(),
    });

    if (normalizeStatus(validationClassification) === 'invalid') {
      rowNumbersToDelete.push(row.rowNumber);
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    if (!isLiveCodeClassification(validationClassification)) {
      rowNumbersToFinalize.push(row.rowNumber);
      if (row !== rows[rows.length - 1]) {
        await waitBetweenRedeemStatusChecks(logToFile, 'next code validation');
      }
      continue;
    }

    rowsToPost.push(row);

    for (const account of otherAccounts) {
      try {
        const redeemResult = await redeemCodeWithCooldownRetry({
          gameType,
          accountId: account.id,
          code: row.code,
          server: account.server || '',
          onStep: (message) => {
            logToFile(`Auto-redeem step: code=${row.code} account=${account.id} | ${message}`);
          },
          logToFile,
        });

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
  if (validationUpdates.length > 0) {
    await updateRows(validationUpdates);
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

export async function revalidateActiveGenshinCodes(logToFile = () => {}) {
  const activeRows = await GetCodesForRevalidationGI();
  if (activeRows.length === 0) {
    logToFile('Daily Genshin revalidation skipped: no active codes or codes without status.');
    return;
  }

  const validationAccount = await getPrimaryGenshinValidationAccount();
  if (!validationAccount) {
    logToFile('Daily Genshin revalidation skipped: no configured accounts with stored sessions.');
    return;
  }

  logToFile(`Daily Genshin revalidation started for ${activeRows.length} active code(s) using ${validationAccount.id}.`);

  const updates = [];
  for (const row of activeRows) {
    try {
      const result = await validateGenshinCodeWithPrimaryAccount(row.code, (message) => {
        logToFile(`Daily revalidation step: code=${row.code} | ${message}`);
      });
      const state = mapValidationState(result.classification);
      updates.push({
        rowNumber: row.rowNumber,
        active: state.active,
        redeemStatus: state.redeemStatus,
        checkedAt: formatCheckedAt(),
      });
      logToFile(`Daily revalidation result: code=${row.code} classification=${result.classification} text=${result.text || '(empty)'}`);
    } catch (error) {
      updates.push({
        rowNumber: row.rowNumber,
        active: row.active,
        redeemStatus: row.redeemStatus || 'error',
        checkedAt: formatCheckedAt(),
      });
      logToFile(`Daily revalidation failed: code=${row.code} error=${error.message}`, 'ERROR');
    }

    if (row !== activeRows[activeRows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next daily code');
    }
  }

  if (updates.length > 0) {
    await UpdateCodeValidationGI(updates);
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
      });
      logToFile(`Daily revalidation result: code=${row.code} classification=${result.classification} text=${result.text || '(empty)'}`);
    } catch (error) {
      updates.push({
        rowNumber: row.rowNumber,
        active: row.active,
        redeemStatus: row.redeemStatus || 'error',
        checkedAt: formatCheckedAt(),
      });
      logToFile(`Daily revalidation failed: code=${row.code} error=${error.message}`, 'ERROR');
    }

    if (row !== activeRows[activeRows.length - 1]) {
      await waitBetweenRedeemStatusChecks(logToFile, 'next daily code');
    }
  }

  if (updates.length > 0) {
    await updateRows(updates);
  }
}

export async function revalidateActiveHSRCodes(logToFile = () => {}) {
  return revalidateActiveCodesForGame(CONSTS.Games.HSR, logToFile);
}

export async function revalidateActiveZZZCodes(logToFile = () => {}) {
  return revalidateActiveCodesForGame(CONSTS.Games.ZZZ, logToFile);
}
