import { getRedeemGame } from './constants.js';

const HYDRATION_DELAY_MS = 1_500;
export const HOYOLAB_ROOT_URL = 'https://www.hoyolab.com/';
const HOYOLAB_ACT_ROOT_URL = 'https://act.hoyolab.com/';
const CHECK_IN_PAGE_URLS = {
  genshin: 'https://act.hoyolab.com/ys/event/signin-sea-v3/index.html?act_id=e202102251931481',
  hsr: 'https://act.hoyolab.com/bbs/event/signin/hkrpg/index.html?act_id=e202303301540311',
  zzz: 'https://act.hoyolab.com/bbs/event/signin/zzz/index.html?act_id=e202406031448091',
};
const AUTH_COOKIE_NAMES = new Set([
  'ltoken',
  'ltoken_v2',
  'cookie_token',
  'cookie_token_v2',
  'account_mid',
  'account_mid_v2',
  'ltmid',
  'ltmid_v2',
  'stoken',
  'stoken_v2',
]);

function normalizeCookieDomain(domain) {
  return String(domain || '').replace(/^\./u, '').toLowerCase();
}

function uniqueUrls(values) {
  const seen = new Set();
  const result = [];

  for (const value of values) {
    const url = String(value || '').trim();
    if (!url || seen.has(url)) {
      continue;
    }

    seen.add(url);
    result.push(url);
  }

  return result;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function buildHydrationUrls(games = []) {
  const normalizedGames = [...new Set(
    (Array.isArray(games) ? games : [])
      .map((game) => String(game || '').trim().toLowerCase())
      .filter(Boolean),
  )];

  return uniqueUrls([
    HOYOLAB_ROOT_URL,
    HOYOLAB_ACT_ROOT_URL,
    ...normalizedGames.map((gameKey) => CHECK_IN_PAGE_URLS[gameKey]).filter(Boolean),
    ...normalizedGames.map((gameKey) => {
      try {
        return getRedeemGame(gameKey).redeemUrl;
      } catch {
        return '';
      }
    }).filter(Boolean),
  ]);
}

export async function hydrateAccountSession({
  context,
  page = null,
  games = [],
  onStep = () => {},
}) {
  const targetPage = page || await context.newPage();
  const hydrationUrls = buildHydrationUrls(games);

  for (const url of hydrationUrls) {
    try {
      onStep(`Hydrating session via ${url}`);
      await targetPage.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      });
      await targetPage.waitForTimeout(HYDRATION_DELAY_MS).catch(() => sleep(HYDRATION_DELAY_MS));
    } catch (error) {
      onStep(`Hydration warning for ${url}: ${error.message}`);
    }
  }

  return context.storageState();
}

export function hasHoYoLabCookies(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  return cookies.some((cookie) => {
    const domain = normalizeCookieDomain(cookie.domain);
    const name = String(cookie?.name || '').trim().toLowerCase();
    const value = String(cookie?.value || '').trim();
    const supportedDomain = /(^|\.)hoyolab\.com$/iu.test(domain) || /(^|\.)hoyoverse\.com$/iu.test(domain);
    return supportedDomain && AUTH_COOKIE_NAMES.has(name) && Boolean(value);
  });
}
