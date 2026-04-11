const VERIFY_URL = 'https://passport-api-sg.hoyoverse.com/account/ma-passport/token/verifyCookieToken';
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

function normalizeValue(value) {
  return String(value || '').trim();
}

function pickBestAccountName(userInfo) {
  const linkedNickname = Array.isArray(userInfo?.links)
    ? userInfo.links.map((entry) => normalizeValue(entry?.nickname)).find(Boolean) || ''
    : '';

  return [
    linkedNickname,
    normalizeValue(userInfo?.account_name),
    normalizeValue(userInfo?.unmasked_email),
    normalizeValue(userInfo?.email),
    normalizeValue(userInfo?.aid),
  ].find(Boolean) || '';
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
      return hostMatches && pathMatches && secureMatches;
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

export async function resolveHoYoverseAccountProfile(storageState) {
  const cookieHeader = buildCookieHeader(storageState, VERIFY_URL);
  if (!cookieHeader) {
    return {
      accountName: '',
      accountId: '',
    };
  }

  const response = await fetch(VERIFY_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'user-agent': DEFAULT_USER_AGENT,
      referer: 'https://genshin.hoyoverse.com/',
      'x-rpc-app_id': 'ce1tbuwb00zk',
      'x-rpc-client_type': '5',
      'x-rpc-game_biz': 'hk4e_global',
      'x-rpc-language': 'en',
      'x-rpc-sdk_version': '2.51.0',
      cookie: cookieHeader,
    },
    body: JSON.stringify({}),
  });

  const payload = await response.json().catch(() => null);
  const userInfo = payload?.data?.user_info || {};

  return {
    accountName: pickBestAccountName(userInfo),
    accountId: normalizeValue(userInfo.aid),
  };
}
