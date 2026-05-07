import { listSubscriberRows } from '../subscribers.js';
import { listRedeemerAccounts, loadRedeemerAccount } from './accountStore.js';

const AUTO_CHECK_IN_DELAY_MS = 2_000;
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const DEFAULT_APP_VERSION = '2.34.1';
const SUPPORTED_CHECK_IN_GAMES = ['genshin', 'hsr', 'zzz'];
const CHECK_IN_GAME_CONFIGS = {
  genshin: {
    key: 'genshin',
    label: 'Genshin Impact',
    signUrl: 'https://sg-hk4e-api.hoyolab.com/event/sol/sign?lang=en-us&act_id=e202102251931481',
    extraHeaders: {},
  },
  hsr: {
    key: 'hsr',
    label: 'Honkai: Star Rail',
    signUrl: 'https://sg-public-api.hoyolab.com/event/luna/os/sign?lang=en-us&act_id=e202303301540311',
    extraHeaders: {},
  },
  zzz: {
    key: 'zzz',
    label: 'Zenless Zone Zero',
    signUrl: 'https://sg-act-nap-api.hoyolab.com/event/luna/zzz/os/sign?lang=en-us&act_id=e202406031448091',
    extraHeaders: {
      'x-rpc-signgame': 'zzz',
    },
  },
};

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeText(value) {
  return String(value || '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function buildCookieHeader(storageState, url) {
  const targetUrl = new URL(url);
  const targetHost = targetUrl.hostname.toLowerCase();
  const targetPath = targetUrl.pathname || '/';
  const isSecure = targetUrl.protocol === 'https:';
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];

  return cookies
    .filter((cookie) => {
      const cookieDomain = String(cookie.domain || '').replace(/^\./u, '').toLowerCase();
      const cookiePath = cookie.path || '/';
      const hostMatches = cookieDomain
        ? targetHost === cookieDomain || targetHost.endsWith(`.${cookieDomain}`)
        : false;
      const pathMatches = targetPath.startsWith(cookiePath);
      const secureMatches = !cookie.secure || isSecure;
      return hostMatches && pathMatches && secureMatches && String(cookie.value || '').trim();
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

function getSubscriberPreferencesMap() {
  return listSubscriberRows().then((rows) => (
    new Map(rows.map((row) => [String(row.userId || '').trim(), row]))
  ));
}

function getAccountLogLabel(account) {
  return account.hoyoverseAccountName || account.label || account.id;
}

function getEligibleGamesForAccount(account) {
  const configuredGames = Array.isArray(account?.games) ? account.games : [];
  return SUPPORTED_CHECK_IN_GAMES.filter((gameKey) => configuredGames.includes(gameKey));
}

function isTerminalSessionIssue(status) {
  return status === 'session_invalid' || status === 'missing_cookies';
}

function classifyCheckInResult(payload, responseStatus) {
  const message = normalizeText(payload?.message || payload?.msg || '');
  const retcode = Number(payload?.retcode);

  if (payload?.data?.gt_result?.is_risk) {
    return {
      status: 'captcha_blocked',
      message: message || 'Auto check-in failed due to CAPTCHA blocking.',
    };
  }

  if (payload?.retcode === 0 && /ok/iu.test(message || '')) {
    return {
      status: 'success',
      message: message || 'OK',
    };
  }

  if (/already|claimed today|checked in/iu.test(message) || payload?.retcode === -5003) {
    return {
      status: 'already_checked_in',
      message: message || 'Already checked in.',
    };
  }

  if (
    retcode === -100
    || retcode === 10001
    || /login expired|not login|auth|cookie|expired|invalid/i.test(message)
  ) {
    return {
      status: 'session_invalid',
      message: message || 'Stored session is no longer valid. Reconnect the account.',
    };
  }

  return {
    status: responseStatus >= 400 ? 'http_error' : 'error',
    message: message || `HTTP ${responseStatus}`,
  };
}

async function performGameCheckIn(storageState, gameKey) {
  const config = CHECK_IN_GAME_CONFIGS[gameKey];
  if (!config) {
    throw new Error(`Unsupported auto check-in game: ${gameKey}`);
  }

  const cookieHeader = buildCookieHeader(storageState, config.signUrl);
  if (!cookieHeader) {
    return {
      gameKey,
      gameLabel: config.label,
      status: 'missing_cookies',
      message: 'No matching HoYoLab cookies were found for this account.',
      responseStatus: 0,
    };
  }

  const response = await fetch(config.signUrl, {
    method: 'POST',
    headers: {
      Cookie: cookieHeader,
      Accept: 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate, br',
      Connection: 'keep-alive',
      'x-rpc-app_version': DEFAULT_APP_VERSION,
      'User-Agent': DEFAULT_USER_AGENT,
      'x-rpc-client_type': '4',
      Referer: 'https://act.hoyolab.com/',
      Origin: 'https://act.hoyolab.com',
      ...(config.extraHeaders || {}),
    },
  });

  const rawText = await response.text();
  let payload = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    payload = null;
  }

  const classification = classifyCheckInResult(payload, response.status);
  return {
    gameKey,
    gameLabel: config.label,
    status: classification.status,
    message: classification.message,
    responseStatus: response.status,
    retcode: payload?.retcode,
  };
}

export async function runDailyAutoCheckIn(logToFile = () => {}) {
  const subscriberPreferences = await getSubscriberPreferencesMap();
  const allAccounts = await listRedeemerAccounts();
  const eligibleAccounts = allAccounts.filter((account) => {
    const ownerUserId = String(account?.ownerUserId || '').trim();
    const subscriberRow = subscriberPreferences.get(ownerUserId);

    if (!ownerUserId || !subscriberRow) {
      return false;
    }

    if (subscriberRow.autoCheckIn === false) {
      return false;
    }

    if (!account.sessionStateEnc) {
      return false;
    }

    return getEligibleGamesForAccount(account).length > 0;
  });

  return runAutoCheckInForAccounts(eligibleAccounts, logToFile, 'Auto check-in');
}

async function runAutoCheckInForAccounts(eligibleAccounts, logToFile = () => {}, label = 'Auto check-in') {
  logToFile(`${label} started. Eligible accounts: ${eligibleAccounts.length}.`);

  if (eligibleAccounts.length === 0) {
    logToFile(`${label} finished: no eligible linked accounts with Auto_Check_In enabled.`);
    return {
      accountsProcessed: 0,
      gamesProcessed: 0,
      successCount: 0,
      alreadyCheckedInCount: 0,
      failedCount: 0,
      skippedCount: 0,
    };
  }

  let gamesProcessed = 0;
  let successCount = 0;
  let alreadyCheckedInCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  for (const account of eligibleAccounts) {
    const games = getEligibleGamesForAccount(account);
    const accountLabel = getAccountLogLabel(account);
    logToFile(`Auto check-in account started: ${account.id} (${accountLabel}) | games=${games.join(', ')}`);

    let loadedAccount;
    try {
      loadedAccount = await loadRedeemerAccount(account.id);
    } catch (error) {
      failedCount += games.length;
      logToFile(`Auto check-in failed: account=${account.id} load error=${error.message}`, 'ERROR');
      continue;
    }

    if (!loadedAccount?.storageState) {
      skippedCount += games.length;
      logToFile(`Auto check-in skipped: account=${account.id} has no decrypted storage state.`);
      continue;
    }

    for (const gameKey of games) {
      gamesProcessed += 1;

      try {
        logToFile(`Auto check-in request: account=${account.id} game=${gameKey}`);
        const result = await performGameCheckIn(loadedAccount.storageState, gameKey);
        logToFile(
          `Auto check-in result: account=${account.id} game=${result.gameKey} status=${result.status} http=${result.responseStatus || 0} retcode=${result.retcode ?? 'n/a'} message=${result.message}`,
          result.status === 'error' || result.status === 'http_error' ? 'ERROR' : 'INFO',
        );

        if (result.status === 'success') {
          successCount += 1;
        } else if (result.status === 'already_checked_in') {
          alreadyCheckedInCount += 1;
        } else if (result.status === 'missing_cookies') {
          skippedCount += 1;
        } else {
          failedCount += 1;
        }

        if (isTerminalSessionIssue(result.status)) {
          const remainingGames = games.filter((candidate) => candidate !== gameKey);
          if (remainingGames.length > 0) {
            skippedCount += remainingGames.length;
            logToFile(
              `Auto check-in stopping for account=${account.id}: stored session is stale for game=${gameKey}. Skipping remaining games (${remainingGames.join(', ')}) until the account is reconnected.`,
            );
          }
          break;
        }
      } catch (error) {
        failedCount += 1;
        logToFile(`Auto check-in failed: account=${account.id} game=${gameKey} error=${error.message}`, 'ERROR');
      }

      if (gameKey !== games[games.length - 1]) {
        await sleep(AUTO_CHECK_IN_DELAY_MS);
      }
    }

    if (account !== eligibleAccounts[eligibleAccounts.length - 1]) {
      await sleep(AUTO_CHECK_IN_DELAY_MS);
    }
  }

  logToFile(
    `${label} finished. Accounts=${eligibleAccounts.length} Games=${gamesProcessed} Success=${successCount} AlreadyCheckedIn=${alreadyCheckedInCount} Failed=${failedCount} Skipped=${skippedCount}.`,
  );

  return {
    accountsProcessed: eligibleAccounts.length,
    gamesProcessed,
    successCount,
    alreadyCheckedInCount,
    failedCount,
    skippedCount,
  };
}

export async function runAutoCheckInForUser(userId, logToFile = () => {}) {
  const normalizedUserId = String(userId || '').trim();
  if (!normalizedUserId) {
    return {
      accountsProcessed: 0,
      gamesProcessed: 0,
      successCount: 0,
      alreadyCheckedInCount: 0,
      failedCount: 0,
      skippedCount: 0,
    };
  }

  const subscriberPreferences = await getSubscriberPreferencesMap();
  const subscriberRow = subscriberPreferences.get(normalizedUserId);
  if (!subscriberRow || subscriberRow.autoCheckIn === false) {
    return {
      accountsProcessed: 0,
      gamesProcessed: 0,
      successCount: 0,
      alreadyCheckedInCount: 0,
      failedCount: 0,
      skippedCount: 0,
    };
  }

  const allAccounts = await listRedeemerAccounts();
  const eligibleAccounts = allAccounts.filter((account) => (
    String(account?.ownerUserId || '').trim() === normalizedUserId
    && account.sessionStateEnc
    && getEligibleGamesForAccount(account).length > 0
  ));

  return runAutoCheckInForAccounts(eligibleAccounts, logToFile, `Immediate auto check-in for user ${normalizedUserId}`);
}
