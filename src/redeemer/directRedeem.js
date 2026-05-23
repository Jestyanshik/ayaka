import { randomUUID } from 'node:crypto';
import { loadRedeemerAccount, markRedeemerAccountLastRedeemAttempt } from './accountStore.js';

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const DEFAULT_SDK_VERSION = '2.51.0';
const DEFAULT_LANGUAGE = 'ru';
const DEFAULT_LANGUAGE_RPC = 'ru-ru';

export const GENSHIN_ROLE_REGIONS = [
  { region: 'os_euro', server: 'Europe' },
  { region: 'os_usa', server: 'America' },
  { region: 'os_asia', server: 'Asia' },
  { region: 'os_cht', server: 'TW, HK, MO' },
];

const HSR_ROLE_REGIONS = [
  { region: 'prod_official_eur', server: 'Europe' },
];

const ZZZ_ROLE_REGIONS = [
  { region: 'prod_gf_eu', server: 'Europe' },
];

const DIRECT_GAME_CONFIGS = {
  genshin: {
    key: 'genshin',
    gameBiz: 'hk4e_global',
    refererOrigin: 'https://genshin.hoyoverse.com/',
    refererPage: 'https://genshin.hoyoverse.com/en/gift',
    verifyUrl: 'https://passport-api-sg.hoyoverse.com/account/ma-passport/token/verifyCookieToken',
    roleRegions: GENSHIN_ROLE_REGIONS,
    buildRoleRequest(region) {
      return {
        url: `https://api-account-os.hoyoverse.com/account/binding/api/getUserGameRolesByCookieToken?lang=en&region=${encodeURIComponent(region)}&game_biz=hk4e_global&sLangKey=en-us`,
        method: 'GET',
        headers: {
          referer: this.refererOrigin,
        },
      };
    },
    buildRedeemRequest({ uid, region, code }) {
      const submitUrl = `https://public-operation-hk4e.hoyoverse.com/common/apicdkey/api/webExchangeCdkey?uid=${encodeURIComponent(uid)}&region=${encodeURIComponent(region)}&lang=en&cdkey=${encodeURIComponent(code)}&game_biz=hk4e_global&sLangKey=en-us`;
      return {
        url: submitUrl,
        method: 'GET',
        headers: {
          referer: this.refererOrigin,
        },
        submitUrl,
      };
    },
    buildVerifyHeaders() {
      return {
        'x-rpc-app_id': 'ce1tbuwb00zk',
        'x-rpc-client_type': '5',
        'x-rpc-game_biz': 'hk4e_global',
        'x-rpc-language': 'en',
        'x-rpc-sdk_version': DEFAULT_SDK_VERSION,
      };
    },
  },
  hsr: {
    key: 'hsr',
    gameBiz: 'hkrpg_global',
    refererOrigin: 'https://hsr.hoyoverse.com/',
    refererPage: 'https://hsr.hoyoverse.com/gift',
    verifyUrl: 'https://passport-api-eu.hoyoverse.com/account/ma-passport/token/verifyCookieToken',
    roleRegions: HSR_ROLE_REGIONS,
    buildRoleRequest(region) {
      return {
        url: `https://api-account-os.hoyoverse.com/account/binding/api/getUserGameRolesOfRegionByCookieToken?t=${Date.now()}&game_biz=hkrpg_global&region=${encodeURIComponent(region)}`,
        method: 'GET',
        headers: {
          referer: this.refererOrigin,
          'x-rpc-language': DEFAULT_LANGUAGE_RPC,
        },
      };
    },
    buildRedeemRequest({ uid, region, code }) {
      return {
        url: 'https://public-operation-hkrpg.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk',
        method: 'POST',
        headers: {
          referer: this.refererOrigin,
          'content-type': 'application/json;',
        },
        body: {
          t: Date.now(),
          lang: DEFAULT_LANGUAGE,
          game_biz: 'hkrpg_global',
          uid: String(uid),
          region,
          cdkey: code,
          platform: '4',
          device_uuid: randomUUID(),
        },
        submitUrl: 'https://public-operation-hkrpg.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk',
      };
    },
    buildVerifyHeaders() {
      return buildModernVerifyHeaders({
        gameBiz: 'hkrpg_global',
        refererPage: this.refererPage,
      });
    },
  },
  zzz: {
    key: 'zzz',
    gameBiz: 'nap_global',
    refererOrigin: 'https://zenless.hoyoverse.com/',
    refererPage: 'https://zenless.hoyoverse.com/redemption',
    verifyUrl: 'https://passport-api-sg.hoyoverse.com/account/ma-passport/token/verifyCookieToken',
    roleRegions: ZZZ_ROLE_REGIONS,
    buildRoleRequest(region) {
      return {
        url: `https://api-account-os.hoyoverse.com/account/binding/api/getUserGameRolesOfRegionByCookieToken?t=${Date.now()}&game_biz=nap_global&region=${encodeURIComponent(region)}`,
        method: 'GET',
        headers: {
          referer: this.refererOrigin,
          'x-rpc-language': DEFAULT_LANGUAGE_RPC,
        },
      };
    },
    buildRedeemRequest({ uid, region, code }) {
      return {
        url: 'https://public-operation-nap.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk',
        method: 'POST',
        headers: {
          referer: this.refererOrigin,
          'content-type': 'application/json;',
        },
        body: {
          t: Date.now(),
          lang: DEFAULT_LANGUAGE,
          game_biz: 'nap_global',
          uid: String(uid),
          region,
          cdkey: code,
          platform: '4',
          device_uuid: randomUUID(),
        },
        submitUrl: 'https://public-operation-nap.hoyoverse.com/common/apicdkey/api/webExchangeCdkeyRisk',
      };
    },
    buildVerifyHeaders() {
      return buildModernVerifyHeaders({
        gameBiz: 'nap_global',
        refererPage: this.refererPage,
      });
    },
  },
};

function normalizeText(value) {
  return String(value || '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function buildCookieHeader(storageState) {
  const cookies = Array.isArray(storageState?.cookies) ? storageState.cookies : [];
  return cookies
    .filter((cookie) => cookie?.name)
    .map((cookie) => `${cookie.name}=${cookie.value || ''}`)
    .join('; ');
}

function buildModernVerifyHeaders({ gameBiz, refererPage }) {
  return {
    'x-rpc-device_os': 'Windows 10 64-bit',
    'x-rpc-domain_redirect': 'true',
    'x-rpc-app_id': 'dny1be34nvnk',
    'x-rpc-device_id': randomUUID(),
    'x-rpc-aigis_v4': 'true',
    'x-rpc-lifecycle_id': randomUUID(),
    'x-rpc-language': DEFAULT_LANGUAGE_RPC,
    'x-rpc-age_gate': 'true',
    'x-rpc-device_name': 'Chrome 147.0.0.0',
    'x-rpc-device_fp': randomUUID().replace(/-/gu, '').slice(0, 13),
    'x-rpc-age_gate_br': 'true',
    'x-rpc-client_type': '4',
    'x-rpc-game_biz': gameBiz,
    'x-rpc-sdk_version': DEFAULT_SDK_VERSION,
    'x-rpc-device_model': 'Chrome 147.0.0.0',
    'x-rpc-source': 'v2.webLogin',
    'x-rpc-referrer': refererPage,
  };
}

async function requestJson({
  url,
  method = 'GET',
  cookieHeader,
  headers = {},
  body,
  observedResponses,
}) {
  const response = await fetch(url, {
    method,
    headers: {
      'user-agent': DEFAULT_USER_AGENT,
      cookie: cookieHeader,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }

  observedResponses.push({
    url,
    status: response.status,
    body: normalizeText(text).slice(0, 600),
  });

  return {
    response,
    text,
    json: parsed,
  };
}

function normalizeServer(server) {
  return normalizeText(server).toLowerCase();
}

function getPreferredRegions(config, server) {
  const normalizedServer = normalizeServer(server);
  if (!normalizedServer) {
    return [...config.roleRegions];
  }

  const matching = config.roleRegions.filter((entry) => normalizeServer(entry.server) === normalizedServer);
  if (matching.length > 0) {
    return [...matching, ...config.roleRegions.filter((entry) => normalizeServer(entry.server) !== normalizedServer)];
  }

  return [...config.roleRegions];
}

async function resolveRole({ config, cookieHeader, server, observedResponses, onStep }) {
  const candidateRegions = getPreferredRegions(config, server);
  let lastFailure = null;

  for (const candidate of candidateRegions) {
    onStep(`Fetching game role for region ${candidate.region}`);
    const roleRequest = config.buildRoleRequest(candidate.region);
    const roleResponse = await requestJson({
      ...roleRequest,
      cookieHeader,
      observedResponses,
    });

    const roleList = roleResponse.json?.data?.list;
    if (Array.isArray(roleList) && roleList.length > 0) {
      const role = roleList[0];
      onStep(`Resolved role ${role.nickname || '(unknown)'} (${role.game_uid || role.gameUid || 'unknown'}) on ${candidate.region}`);
      return {
        role,
        region: candidate.region,
      };
    }

    lastFailure = {
      region: candidate.region,
      retcode: roleResponse.json?.retcode ?? null,
      message: roleResponse.json?.message || roleResponse.json?.msg || '',
      classification: classifyCommonApiResult(
        roleResponse.json?.message || roleResponse.json?.msg || '',
        roleResponse.json?.retcode,
      ),
    };
  }

  return {
    role: null,
    region: '',
    failure: lastFailure,
  };
}

export function extractCooldownSeconds(message) {
  const normalized = normalizeText(message);
  const match = normalized.match(/(\d+)\s*second/iu);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function classifyCommonApiResult(message, retcode) {
  const normalized = normalizeText(message);
  const lowered = normalized.toLowerCase();

  if (retcode === 0 || /redeemed successfully|^ok$/iu.test(normalized)) {
    return 'success';
  }

  if (retcode === -100 || /log in again|login status is invalid|not logged in/iu.test(normalized)) {
    return 'not_authenticated';
  }

  if (retcode === -2017 || /already redeemed|already used|already activated|already claimed|already in use|уже использован|уже активирован/iu.test(lowered)) {
    return 'already_redeemed';
  }

  if (retcode === -2006 || /max usage limit|достиг.*максимальн.*использован/iu.test(normalized)) {
    return 'max_usage_reached';
  }

  if (retcode === -2001 || /expired|истек|истёк/iu.test(normalized)) {
    return 'expired';
  }

  if (retcode === -2003 || /invalid|does not exist|redemption code error|cannot be redeemed|неверн/iu.test(normalized)) {
    return 'invalid';
  }

  if (/unable to use redemption code|не удалось использовать код обмена|невозможно использовать код обмена|невозможно использовать промокод|невозможно использовать код ваучера/iu.test(normalized)) {
    return 'unusable';
  }

  if (/cooldown|try again in \d+ second/iu.test(normalized)) {
    return 'cooldown';
  }

  if (/select character|select role|select uid|select nickname|character not found/iu.test(normalized)) {
    return 'character_required';
  }

  return 'unknown';
}

function buildFailureResult({
  classification,
  stage,
  retcode = null,
  selectedServer = '',
  submitUrl = '',
  source = '',
  url = '',
  text = '',
  observedResponses = [],
  role = null,
  loginVisible = false,
  serverSelection = { changed: false, reason: '' },
  sessionVerified = false,
}) {
  return {
    ok: false,
    loginVisible,
    selectedServer,
    serverSelection,
    classification,
    failureStage: stage,
    retcode,
    sessionVerified,
    submitUrl,
    result: {
      source,
      url,
      text,
    },
    observedResponses: observedResponses.slice(-8),
    role,
  };
}

export function classifyGenshinApiResult(message, retcode) {
  return classifyCommonApiResult(message, retcode);
}

export async function probeStorageStateForGame({
  storageState,
  gameKey,
  server = '',
  onStep = () => {},
}) {
  const config = DIRECT_GAME_CONFIGS[gameKey];
  if (!config) {
    throw new Error(`Direct redeem is not configured for game "${gameKey}".`);
  }

  const cookieHeader = buildCookieHeader(storageState);
  if (!cookieHeader) {
    return {
      ok: false,
      classification: 'not_authenticated',
      failureStage: 'cookies',
      retcode: null,
      sessionVerified: false,
      role: null,
      result: {
        source: 'cookies',
        text: 'Stored session does not contain cookies.',
      },
    };
  }

  const observedResponses = [];
  const selectedServer = server || config.roleRegions[0]?.server || '';

  onStep('Verifying stored HoYoverse session');
  const verifyResponse = await requestJson({
    url: config.verifyUrl,
    method: 'POST',
    cookieHeader,
    headers: {
      referer: config.refererOrigin,
      'content-type': 'application/json',
      ...config.buildVerifyHeaders(),
    },
    body: {},
    observedResponses,
  });

  const verifyRetcode = verifyResponse.json?.retcode;
  const verifyMessage = verifyResponse.json?.message || '';
  const verifyClassification = classifyCommonApiResult(verifyMessage, verifyRetcode);
  let resolvedRole = null;

  if (verifyRetcode !== 0 && gameKey === 'zzz' && verifyClassification === 'not_authenticated') {
    onStep('ZZZ verifyCookieToken returned not_authenticated. Trying role lookup before rejecting the session.');
    resolvedRole = await resolveRole({
      config,
      cookieHeader,
      server: selectedServer,
      observedResponses,
      onStep,
    });

    if (resolvedRole?.role) {
      onStep('ZZZ role lookup succeeded despite verifyCookieToken failure.');
      return {
        ok: true,
        classification: 'role_resolved',
        failureStage: '',
        retcode: 0,
        sessionVerified: true,
        role: resolvedRole.role,
        result: {
          source: 'role',
          text: 'Role lookup succeeded despite verifyCookieToken failure.',
        },
        observedResponses: observedResponses.slice(-8),
      };
    }
  }

  if (verifyRetcode !== 0) {
    return {
      ok: false,
      classification: verifyClassification,
      failureStage: 'verifyCookieToken',
      retcode: verifyRetcode ?? null,
      sessionVerified: false,
      role: null,
      result: {
        source: 'verifyCookieToken',
        text: verifyMessage,
      },
      observedResponses: observedResponses.slice(-8),
    };
  }

  resolvedRole = await resolveRole({
    config,
    cookieHeader,
    server: selectedServer,
    observedResponses,
    onStep,
  });

  return {
    ok: Boolean(resolvedRole?.role),
    classification: resolvedRole?.role ? 'verified' : 'character_required',
    failureStage: resolvedRole?.role ? '' : 'role_lookup',
    retcode: resolvedRole?.role ? 0 : (resolvedRole?.failure?.retcode ?? null),
    sessionVerified: true,
    role: resolvedRole?.role || null,
    result: {
      source: resolvedRole?.role ? 'role' : 'role_lookup',
      text: resolvedRole?.role ? 'Role lookup succeeded.' : (resolvedRole?.failure?.message || 'Select character'),
    },
    observedResponses: observedResponses.slice(-8),
  };
}

async function redeemCodeDirect({
  accountId,
  gameKey,
  code,
  server = '',
  onStep = () => {},
}) {
  const config = DIRECT_GAME_CONFIGS[gameKey];
  if (!config) {
    throw new Error(`Direct redeem is not configured for game "${gameKey}".`);
  }

  const account = await loadRedeemerAccount(accountId);
  if (!account?.storageState) {
    throw new Error(`Stored session for account "${accountId}" was not found.`);
  }

  await markRedeemerAccountLastRedeemAttempt(accountId).catch(() => {});

  const cookieHeader = buildCookieHeader(account.storageState);
  if (!cookieHeader) {
    throw new Error(`Stored session for account "${accountId}" does not contain cookies.`);
  }

  const observedResponses = [];
  const selectedServer = server || account.server || config.roleRegions[0]?.server || '';

  onStep(`Loading stored session for ${accountId}`);
  onStep('Verifying stored HoYoverse session');
  const verifyResponse = await requestJson({
    url: config.verifyUrl,
    method: 'POST',
    cookieHeader,
    headers: {
      referer: config.refererOrigin,
      'content-type': 'application/json',
      ...config.buildVerifyHeaders(),
    },
    body: {},
    observedResponses,
  });

  const verifyRetcode = verifyResponse.json?.retcode;
  const verifyMessage = verifyResponse.json?.message || '';
  const verifyClassification = classifyCommonApiResult(verifyMessage, verifyRetcode);
  let skipVerifyFailure = false;

  if (verifyRetcode !== 0 && gameKey === 'zzz' && verifyClassification === 'not_authenticated') {
    onStep('ZZZ verifyCookieToken returned not_authenticated. Trying role lookup before rejecting the session.');
    const zzzRoleProbe = await resolveRole({
      config,
      cookieHeader,
      server: selectedServer,
      observedResponses,
      onStep,
    });

    if (zzzRoleProbe?.role) {
      skipVerifyFailure = true;
      onStep('ZZZ role lookup succeeded despite verifyCookieToken failure. Continuing with direct redeem.');
    }
  }

  if (verifyRetcode !== 0 && !skipVerifyFailure) {
    const classification = verifyClassification;
    return buildFailureResult({
      classification,
      stage: 'verifyCookieToken',
      retcode: verifyRetcode ?? null,
      selectedServer,
      source: 'verifyCookieToken',
      url: config.verifyUrl,
      text: verifyMessage,
      observedResponses,
      role: null,
      loginVisible: classification === 'not_authenticated',
      serverSelection: { changed: false, reason: 'not_authenticated' },
      sessionVerified: false,
    });
  }

  const resolvedRole = await resolveRole({
    config,
    cookieHeader,
    server: selectedServer,
    observedResponses,
    onStep,
  });

  if (!resolvedRole?.role) {
    return buildFailureResult({
      classification: resolvedRole?.failure?.classification || 'character_required',
      stage: 'role_lookup',
      retcode: resolvedRole?.failure?.retcode ?? null,
      selectedServer,
      source: 'role',
      url: '',
      text: resolvedRole?.failure?.message || 'Select character',
      observedResponses,
      role: null,
      loginVisible: false,
      serverSelection: { changed: false, reason: 'character_required' },
      sessionVerified: true,
    });
  }

  const uid = resolvedRole.role.game_uid || resolvedRole.role.gameUid || '';
  const region = resolvedRole.role.region || resolvedRole.region;
  const redeemRequest = config.buildRedeemRequest({
    uid,
    region,
    code,
  });

  onStep(`Redeeming code via direct API for uid ${uid}`);
  const redeemResponse = await requestJson({
    ...redeemRequest,
    cookieHeader,
    observedResponses,
  });

  const redeemRetcode = redeemResponse.json?.retcode;
  const redeemMessage = redeemResponse.json?.data?.msg
    || redeemResponse.json?.message
    || redeemResponse.json?.msg
    || '';
  const classification = classifyCommonApiResult(redeemMessage, redeemRetcode);
  onStep(`Direct redeem result classification: ${classification}`);

  return {
    ok: classification === 'success' || classification === 'already_redeemed',
    loginVisible: false,
    selectedServer,
    serverSelection: {
      changed: true,
      reason: 'server_resolved',
    },
    classification,
    failureStage: classification === 'not_authenticated' ? 'redeem' : '',
    retcode: redeemRetcode ?? null,
    sessionVerified: true,
    submitUrl: redeemRequest.submitUrl || redeemRequest.url,
    result: {
      source: redeemRequest.url.includes('webExchangeCdkeyRisk') ? 'webExchangeCdkeyRisk' : 'webExchangeCdkey',
      url: redeemRequest.submitUrl || redeemRequest.url,
      text: redeemMessage,
    },
    observedResponses: observedResponses.slice(-8),
    role: resolvedRole.role,
  };
}

export async function redeemGenshinCodeDirect(options) {
  return redeemCodeDirect({
    ...options,
    gameKey: 'genshin',
  });
}

export async function redeemHSRCodeDirect(options) {
  return redeemCodeDirect({
    ...options,
    gameKey: 'hsr',
  });
}

export async function redeemZZZCodeDirect(options) {
  return redeemCodeDirect({
    ...options,
    gameKey: 'zzz',
  });
}

export async function redeemCodeDirectByGame(options) {
  return redeemCodeDirect({
    ...options,
    gameKey: options.gameKey,
  });
}
