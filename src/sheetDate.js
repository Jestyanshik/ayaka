const MOSCOW_OFFSET_MINUTES = 3 * 60;
const RUSSIAN_MONTHS = new Map([
  ['января', 0],
  ['февраля', 1],
  ['марта', 2],
  ['апреля', 3],
  ['мая', 4],
  ['июня', 5],
  ['июля', 6],
  ['августа', 7],
  ['сентября', 8],
  ['октября', 9],
  ['ноября', 10],
  ['декабря', 11],
]);

function pad2(value) {
  return String(value).padStart(2, '0');
}

function parseReadableSheetDate(value) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    return Number.NaN;
  }

  const compactMatch = normalized.match(
    /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+MSK)?$/u,
  );
  if (compactMatch) {
    const [, day, month, year, hours, minutes, seconds = '00'] = compactMatch;
    return Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hours) - 3,
      Number(minutes),
      Number(seconds),
    );
  }

  const longRuMatch = normalized.match(
    /^(\d{1,2})\s+([а-яё]+)\s+(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+GMT\+3)?$/iu,
  );
  if (longRuMatch) {
    const [, day, monthNameRaw, year, hours, minutes, seconds = '00'] = longRuMatch;
    const monthIndex = RUSSIAN_MONTHS.get(monthNameRaw.toLowerCase());
    if (monthIndex !== undefined) {
      return Date.UTC(
        Number(year),
        monthIndex,
        Number(day),
        Number(hours) - 3,
        Number(minutes),
        Number(seconds),
      );
    }
  }

  return Number.NaN;
}

export function parseSheetDateMs(value) {
  if (value instanceof Date) {
    return value.getTime();
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  const normalized = String(value || '').trim();
  if (!normalized) {
    return Number.NaN;
  }

  const directParsed = Date.parse(normalized);
  if (Number.isFinite(directParsed)) {
    return directParsed;
  }

  return parseReadableSheetDate(normalized);
}

export function normalizeSheetTimestamp(value) {
  const parsed = parseSheetDateMs(value);
  return Number.isFinite(parsed)
    ? new Date(parsed).toISOString()
    : String(value || '').trim();
}

export function formatSheetDate(value) {
  const parsed = parseSheetDateMs(value);
  if (!Number.isFinite(parsed)) {
    return '';
  }

  const shifted = new Date(parsed + (MOSCOW_OFFSET_MINUTES * 60 * 1000));
  const day = pad2(shifted.getUTCDate());
  const month = pad2(shifted.getUTCMonth() + 1);
  const year = shifted.getUTCFullYear();
  const hours = pad2(shifted.getUTCHours());
  const minutes = pad2(shifted.getUTCMinutes());

  return `${day}.${month}.${year} ${hours}:${minutes} MSK`;
}
