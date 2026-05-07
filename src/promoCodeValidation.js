import * as CONSTS from './consts.js';

const MANUAL_CODE_LIMIT = 25;
const MANUAL_CODE_MIN_LENGTH = 5;
const PROMO_CODE_PATTERN = /^[A-Z0-9]{5,20}$/iu;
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

export function parseCodesFromString(rawCodes) {
  return rawCodes
    .split(/\s+/u)
    .map((code) => code.trim())
    .filter((code) => code.length > 0 && code.length < MANUAL_CODE_LIMIT)
    .slice(0, CONSTS.EMBED_LIMIT)
    .map((code) => new CONSTS.PromoCodeInfo(code, ''));
}

export function normalizePromoCode(code) {
  return String(code || '')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/gu, '')
    .trim()
    .toUpperCase();
}

export function validatePromoCodes(codes) {
  const invalidCodes = [];

  for (const promoCodeInfo of codes) {
    const code = normalizePromoCode(promoCodeInfo.Code);
    const hasBlockedSubstring = BLOCKED_CODE_SUBSTRINGS.some((blocked) => code.includes(blocked));
    const isSuspiciousAlphaOnlyCode = /^[A-Z]+$/u.test(code) && !KNOWN_ALPHA_ONLY_PROMO_CODES.has(code);

    if (
      code.length < MANUAL_CODE_MIN_LENGTH
      || code.length >= MANUAL_CODE_LIMIT
      || !PROMO_CODE_PATTERN.test(code)
      || hasBlockedSubstring
      || isSuspiciousAlphaOnlyCode
    ) {
      invalidCodes.push(code);
    }
  }

  return {
    valid: invalidCodes.length === 0,
    invalidCodes,
  };
}
