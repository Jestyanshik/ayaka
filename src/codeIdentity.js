const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u00A0]/gu;
const WHITESPACE_RE = /\s+/gu;

export function normalizeCodeValue(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .replace(WHITESPACE_RE, '')
    .trim()
    .toUpperCase();
}
