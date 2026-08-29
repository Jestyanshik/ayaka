import { get, request } from 'node:https';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { EmbedBuilder } from 'discord.js';
import { sendErrorReport } from './discordClient.js';
import { files, pythonBin } from './config.js';
import {
  commitRedditPost,
  markRedditPostFailed,
  markRedditPostTooLarge,
  migrateLegacyRedditSeenIds,
  reserveRedditPost,
} from './redditPostStore.js';

const MAX_DISCORD_ATTACHMENTS = 10;
const REDDIT_FETCH_LIMIT = 10;
const REDDIT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const REDDIT_BASE_URL = 'https://www.reddit.com';
const REDDIT_OAUTH_BASE_URL = 'https://oauth.reddit.com';
const REDDIT_ACCESS_TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const REDDIT_POST_HTML_HOSTS = [
  'https://www.reddit.com',
  'https://old.reddit.com',
];
const REDDIT_JSON_HOSTS = [
  'https://old.reddit.com',
  'https://www.reddit.com',
  'https://api.reddit.com',
];
const REDDIT_FEED_HOSTS = [
  'https://old.reddit.com',
  'https://www.reddit.com',
];
const REDDIT_USER_AGENT = 'AyakaDiscordBot/1.0 (+public feed parser)';
const REDDIT_HTTP_TIMEOUT_MS = 30_000;
const POST_SEND_DELAY_MS = 10_000;
const HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MIN_REDDIT_IMAGE_DIMENSION = 480;
const execFileAsync = promisify(execFile);
let redditAccessTokenCache = null;

const SUBREDDIT_TARGETS = [
  { subreddit: 'Genshin_Impact_Leaks', channelId: '1431357930501832855' },
  { subreddit: 'HonkaiStarRail_leaks', channelId: '1431357978535002212' },
  { subreddit: 'Zenlesszonezeroleaks_', channelId: '1431358027898032281' },
];

const GAME_TO_SUBREDDIT = {
  genshin: SUBREDDIT_TARGETS[0].subreddit,
  hsr: SUBREDDIT_TARGETS[1].subreddit,
  zzz: SUBREDDIT_TARGETS[2].subreddit,
};

if (!existsSync(files.mediaFolder)) {
  mkdirSync(files.mediaFolder, { recursive: true });
}

function loadLastPosts() {
  if (!existsSync(files.lastPosts)) {
    return {};
  }

  try {
    return JSON.parse(readFileSync(files.lastPosts, 'utf8'));
  } catch (error) {
    console.error('Failed to read last_posts.json:', error.message);
    return {};
  }
}

async function saveLastPosts(lastPosts) {
  try {
    mkdirSync(path.dirname(files.lastPosts), { recursive: true });
    await writeFile(files.lastPosts, JSON.stringify(lastPosts, null, 2), 'utf8');
  } catch (error) {
    console.error('Failed to save last_posts.json:', error.message);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeUrlForMarkdown(url) {
  if (!url) {
    return url;
  }

  try {
    url = decodeURI(url);
  } catch {}

  return url
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/_/g, '%5F')
    .replace(/\*/g, '%2A')
    .replace(/~/g, '%7E')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&amp;/g, '&');
}

function stripHtml(value) {
  return decodeHtmlEntities(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanFeedText(value) {
  return String(value || '')
    .replace(/\s*submitted by\s*\/u\/[^\n]+/giu, '')
    .replace(/\[link\]\s*(?:&#32;)?\s*\[comments\]/giu, '')
    .replace(/&#32;/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function scoreImageUrl(url) {
  const normalized = String(url || '').toLowerCase();
  let score = 0;

  if (normalized.includes('preview.redd.it')) {
    score += 4;
  }
  if (normalized.includes('i.redd.it')) {
    score += 5;
  }
  if (normalized.includes('external-preview.redd.it')) {
    score += 2;
  }
  if (/\b(width|w)=\d{3,4}\b/u.test(normalized)) {
    score += 2;
  }
  if (/\b(width|w)=\d{1,2}\b/u.test(normalized)) {
    score -= 3;
  }
  if (normalized.includes('award_images') || normalized.includes('emoji')) {
    score -= 5;
  }

  return score;
}

function normalizeImageCandidateUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) {
    return '';
  }

  try {
    const parsed = new URL(decodeHtmlEntities(raw));
    if (parsed.hostname === 'i.redd.it') {
      parsed.search = '';
    }

    return parsed.toString();
  } catch {
    return decodeHtmlEntities(raw);
  }
}

function getImageDedupKey(url) {
  const normalized = normalizeImageCandidateUrl(url);
  if (!normalized) {
    return '';
  }

  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname || '/';

    if (
      host === 'preview.redd.it'
      || host === 'external-preview.redd.it'
      || host === 'i.redd.it'
    ) {
      return `i.redd.it${pathname}`;
    }

    if (/\.(?:png|jpe?g|gif|webp|bmp|avif)$/iu.test(pathname)) {
      return `${host}${pathname}`;
    }

    return normalized;
  } catch {
    return normalized;
  }
}

function getImageDownloadUrls(url) {
  const normalized = normalizeImageCandidateUrl(url);
  if (!normalized) {
    return [];
  }

  const candidates = [normalized];

  try {
    const parsed = new URL(normalized);
    if (parsed.hostname === 'preview.redd.it') {
      const directImage = new URL(parsed.toString());
      directImage.hostname = 'i.redd.it';
      directImage.search = '';
      candidates.push(directImage.toString());
    }
  } catch {
    // Ignore malformed fallback candidates and keep the normalized URL.
  }

  return uniqueUrls(candidates);
}

function sortAndFilterImageCandidates(candidates) {
  const sorted = [...candidates]
    .filter((candidate) => candidate.url)
    .sort((left, right) => {
      const widthDiff = (right.width || 0) - (left.width || 0);
      if (widthDiff !== 0) {
        return widthDiff;
      }

      const heightDiff = (right.height || 0) - (left.height || 0);
      if (heightDiff !== 0) {
        return heightDiff;
      }

      return scoreImageUrl(right.url) - scoreImageUrl(left.url);
    });

  const filtered = sorted.filter((candidate) => (
    (candidate.width || 0) >= 240
    || (candidate.height || 0) >= 240
    || scoreImageUrl(candidate.url) >= 2
  ));

  const finalList = filtered.length > 0 ? filtered : sorted;
  const seenKeys = new Set();
  const deduped = [];

  for (const candidate of finalList) {
    const key = getImageDedupKey(candidate.url);
    if (!key || seenKeys.has(key)) {
      continue;
    }

    seenKeys.add(key);
    deduped.push(candidate.url);
  }

  return deduped;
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

function uniqueImageUrls(values) {
  const seen = new Set();
  const result = [];

  for (const value of values) {
    const url = normalizeImageCandidateUrl(value);
    const key = getImageDedupKey(url);
    if (!url || !key || seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(url);
  }

  return result;
}

function extractImageUrlsFromHtml(value) {
  const html = decodeHtmlEntities(value);
  const matches = [...html.matchAll(/<img([^>]+)>/gi)];

  const candidates = matches.map((match) => {
    const attrs = String(match[1] || '');
    const url = attrs.match(/\bsrc="([^"]+)"/i)?.[1] || '';
    const width = Number.parseInt(attrs.match(/\bwidth="(\d+)"/i)?.[1] || '', 10) || 0;
    const height = Number.parseInt(attrs.match(/\bheight="(\d+)"/i)?.[1] || '', 10) || 0;

    return {
      url: normalizeImageCandidateUrl(url),
      width,
      height,
    };
  });

  const srcSetMatches = [...html.matchAll(/\bsrcset="([^"]+)"/gi)];
  for (const match of srcSetMatches) {
    const variants = String(match[1] || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    for (const variant of variants) {
      const [urlPart, sizePart] = variant.split(/\s+/u);
      const width = Number.parseInt(String(sizePart || '').replace(/[^\d]/gu, ''), 10) || 0;
      candidates.push({
        url: normalizeImageCandidateUrl(urlPart),
        width,
        height: 0,
      });
    }
  }

  const anchorMatches = [...html.matchAll(/<a[^>]+href="([^"]+\.(?:png|jpe?g|gif|webp)(?:\?[^"]*)?)"/gi)];
  for (const match of anchorMatches) {
    candidates.push({
      url: normalizeImageCandidateUrl(match[1]),
      width: 4096,
      height: 4096,
    });
  }

  const ogImageMatch = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)
    || html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/i);
  if (ogImageMatch?.[1]) {
    candidates.push({
      url: normalizeImageCandidateUrl(ogImageMatch[1]),
      width: 4096,
      height: 4096,
    });
  }

  return sortAndFilterImageCandidates(candidates);
}

function extractDirectMediaUrlsFromHtml(value) {
  const html = decodeHtmlEntities(value);
  const candidates = [];
  const mediaMatches = [
    ...html.matchAll(/https?:\/\/i\.redd\.it\/[^\s"'<>\\]+/gi),
    ...html.matchAll(/https?:\/\/preview\.redd\.it\/[^\s"'<>\\]+/gi),
    ...html.matchAll(/https?:\/\/external-preview\.redd\.it\/[^\s"'<>\\]+/gi),
    ...html.matchAll(/https?:\/\/v\.redd\.it\/[^\s"'<>\\]+/gi),
    ...html.matchAll(/https?:\/\/[^\s"'<>\\]+\.(?:png|jpe?g|gif|webp)(?:\?[^"'<>\\\s]+)?/gi),
  ];

  for (const match of mediaMatches) {
    const url = normalizeImageCandidateUrl(match[0]);
    if (!url) {
      continue;
    }

    candidates.push({
      url,
      width: 8192,
      height: 8192,
    });
  }

  return sortAndFilterImageCandidates(candidates);
}

function extractHrefUrlsFromHtml(value) {
  const html = decodeHtmlEntities(value);
  const urls = [];
  const hrefMatches = [...html.matchAll(/<a[^>]+href="([^"]+)"/gi)];

  for (const match of hrefMatches) {
    const url = String(match[1] || '').trim();
    if (!url) {
      continue;
    }

    urls.push(url);
  }

  return uniqueUrls(urls);
}

function isRedditDomain(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'reddit.com'
    || host.endsWith('.reddit.com')
    || host === 'redd.it'
    || host.endsWith('.redd.it')
    || host === 'vxreddit.com'
    || host.endsWith('.vxreddit.com');
}

function isLikelyExternalMediaPage(url) {
  try {
    const parsed = new URL(url);
    if (isRedditDomain(parsed.hostname)) {
      return false;
    }

    const host = parsed.hostname.toLowerCase();
    return [
      'imgur.com',
      'i.imgur.com',
      'imgchest.com',
      'postimg.cc',
      'i.postimg.cc',
      'ibb.co',
      'i.ibb.co',
      'imgbb.com',
      'catbox.moe',
      'files.catbox.moe',
      'prnt.sc',
      'lensdump.com',
      'ibb.co',
      'freeimage.host',
    ].some((domain) => host === domain || host.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

function extractYouTubeUrlFromHtml(value) {
  const html = decodeHtmlEntities(value);
  const matches = [...html.matchAll(/https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\/[^\s"'<>]+/gi)];
  return matches.length > 0 ? matches[0][0] : '';
}

function cleanTag(tag) {
  if (!tag) {
    return null;
  }

  return String(tag).replace(/:[^:\s]+:/g, '').trim() || null;
}

function escapeLinks(text) {
  return String(text || '').replace(/(https?:\/\/[^\s]+)/g, (url) => {
    if (/https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(url)) {
      return url;
    }

    if (/https?:\/\/www\.vxreddit\.com\//i.test(url)) {
      return url;
    }

    return `<${url}>`;
  });
}

function isYouTubeUrl(url) {
  return /https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(String(url || ''));
}

function isImageUrl(url) {
  return /\.(jpg|jpeg|png|gif|webp)$/i.test(String(url || '').split('?')[0]);
}

function isResizableImagePath(filePath) {
  return /\.(png|jpe?g|bmp|webp)$/i.test(String(filePath || ''));
}

function chunkArray(items, chunkSize) {
  const chunks = [];

  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }

  return chunks;
}

function getAuthorName(post) {
  if (typeof post.author === 'string' && post.author.trim()) {
    return post.author.trim();
  }

  if (post.author?.name) {
    return post.author.name;
  }

  return 'unknown';
}

function getCanonicalPermalink(permalink) {
  if (!permalink) {
    return '';
  }

  if (/^https?:\/\//i.test(permalink)) {
    try {
      const url = new URL(permalink);
      return url.pathname;
    } catch {
      return permalink;
    }
  }

  return permalink.startsWith('/') ? permalink : `/${permalink}`;
}

function getXmlTagValue(block, tagName) {
  const match = block.match(new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i'));
  return match ? decodeHtmlEntities(match[1]).trim() : '';
}

function getXmlLinkHref(block) {
  const match = block.match(/<link[^>]+href="([^"]+)"/i);
  return match ? decodeHtmlEntities(match[1]).trim() : '';
}

function assertHttpsTarget(target) {
  if (target.protocol !== 'https:') {
    throw new Error(`Unsupported Reddit request protocol: ${target.protocol}`);
  }
}

function hasAuthorizationHeader(headers) {
  return Object.keys(headers).some((name) => name.toLowerCase() === 'authorization');
}

function runRequestWithDeadline(startRequest, deadlineAt) {
  const timeoutMs = Math.max(1, deadlineAt - Date.now());

  return new Promise((resolve, reject) => {
    let requestHandle = null;
    let deadlineTimer = null;
    let settled = false;

    const clearDeadline = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    const settle = (callback, value) => {
      if (settled) {
        return false;
      }

      settled = true;
      clearDeadline();
      callback(value);
      return true;
    };

    const succeed = (value) => settle(resolve, value);
    const fail = (error) => settle(reject, error);

    try {
      requestHandle = startRequest({ resolve: succeed, reject: fail });
      requestHandle.once('error', fail);
    } catch (error) {
      fail(error);
      return;
    }

    if (settled) {
      return;
    }

    deadlineTimer = setTimeout(() => {
      const error = new Error(`REDDIT_REQUEST_TIMEOUT: Reddit request timed out after ${timeoutMs}ms`);
      error.code = 'REDDIT_REQUEST_TIMEOUT';
      if (fail(error)) {
        requestHandle.destroy(error);
      }
    }, timeoutMs);
    deadlineTimer.unref?.();
  });
}

function requestBuffer(
  url,
  redirectCount = 0,
  extraHeaders = {},
  deadlineAt = Date.now() + REDDIT_HTTP_TIMEOUT_MS,
) {
  const target = new URL(url);
  assertHttpsTarget(target);

  return runRequestWithDeadline(({ resolve, reject }) => {
    const requestHandle = get(target, {
      headers: {
        'User-Agent': REDDIT_USER_AGENT,
        Accept: 'application/json,application/atom+xml,application/xml,text/xml,text/plain,*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: 'https://www.reddit.com/',
        DNT: '1',
        ...extraHeaders,
      },
    }, (res) => {
      const statusCode = res.statusCode ?? 500;

      res.once('error', reject);
      res.once('aborted', () => reject(new Error('Reddit response was aborted')));
      res.once('close', () => {
        if (!res.complete) {
          reject(new Error('Reddit response closed before completion'));
        }
      });

      if (HTTP_REDIRECT_STATUSES.has(statusCode) && res.headers.location) {
        if (redirectCount >= 5) {
          res.resume();
          reject(new Error('Too many redirects'));
          return;
        }

        let redirectedTarget;
        try {
          redirectedTarget = new URL(res.headers.location, target);
        } catch {
          res.resume();
          reject(new Error('Invalid Reddit redirect location'));
          return;
        }

        try {
          assertHttpsTarget(redirectedTarget);
        } catch (error) {
          res.resume();
          reject(error);
          return;
        }

        if (hasAuthorizationHeader(extraHeaders) && redirectedTarget.origin !== target.origin) {
          res.resume();
          reject(new Error('Authenticated Reddit redirect changed origin'));
          return;
        }

        res.resume();
        resolve(requestBuffer(
          redirectedTarget.toString(),
          redirectCount + 1,
          extraHeaders,
          deadlineAt,
        ));
        return;
      }

      if (statusCode >= 400) {
        res.resume();
        reject(new Error(`HTTP ${statusCode} ${res.statusMessage || 'Error'}`));
        return;
      }

      const data = [];
      res.on('data', (chunk) => data.push(chunk));
      res.on('end', () => {
        resolve(Buffer.concat(data));
      });
    });

    return requestHandle;
  }, deadlineAt);
}

async function requestText(url) {
  const body = await requestBuffer(url);
  return body.toString('utf8');
}

async function requestJson(url) {
  const body = await requestText(url);
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new Error(`Invalid JSON response: ${error.message}`);
  }
}

function hasRedditOAuthCredentials() {
  return Boolean(
    process.env.REDDIT_CLIENT_ID
    && process.env.REDDIT_CLIENT_SECRET
    && process.env.REDDIT_USERNAME
    && process.env.REDDIT_PASSWORD,
  );
}

async function requestUrlEncoded(
  url,
  payload,
  headers = {},
  deadlineAt = Date.now() + REDDIT_HTTP_TIMEOUT_MS,
) {
  const body = String(payload || '');
  const target = new URL(url);
  assertHttpsTarget(target);

  return runRequestWithDeadline(({ resolve, reject }) => {
    const requestHandle = request(target, {
      method: 'POST',
      headers: {
        'User-Agent': REDDIT_USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        Accept: 'application/json',
        ...headers,
      },
    }, (res) => {
      const chunks = [];

      res.once('error', reject);
      res.once('aborted', () => reject(new Error('Reddit response was aborted')));
      res.once('close', () => {
        if (!res.complete) {
          reject(new Error('Reddit response closed before completion'));
        }
      });
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const statusCode = res.statusCode ?? 500;
        const responseBody = Buffer.concat(chunks).toString('utf8');

        if (statusCode >= 400) {
          reject(new Error(`HTTP ${statusCode} ${res.statusMessage || 'Error'}`));
          return;
        }

        resolve(responseBody);
      });
    });

    requestHandle.write(body);
    requestHandle.end();
    return requestHandle;
  }, deadlineAt);
}

async function getRedditAccessToken() {
  if (!hasRedditOAuthCredentials()) {
    throw new Error('Reddit OAuth credentials are not configured');
  }

  const now = Date.now();
  if (redditAccessTokenCache?.token && redditAccessTokenCache.expiresAt > now + 60_000) {
    return redditAccessTokenCache.token;
  }

  const basicAuth = Buffer
    .from(`${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`, 'utf8')
    .toString('base64');

  const payload = new URLSearchParams({
    grant_type: 'password',
    username: process.env.REDDIT_USERNAME,
    password: process.env.REDDIT_PASSWORD,
    scope: 'read',
  }).toString();

  const rawResponse = await requestUrlEncoded(REDDIT_ACCESS_TOKEN_URL, payload, {
    Authorization: `Basic ${basicAuth}`,
  });

  let parsedResponse;
  try {
    parsedResponse = JSON.parse(rawResponse);
  } catch (error) {
    throw new Error(`Invalid Reddit OAuth response: ${error.message}`);
  }

  if (!parsedResponse?.access_token) {
    throw new Error(`Reddit OAuth did not return an access token: ${parsedResponse?.error || 'unknown error'}`);
  }

  redditAccessTokenCache = {
    token: parsedResponse.access_token,
    expiresAt: now + ((Number(parsedResponse.expires_in) || 3600) * 1000),
  };

  return parsedResponse.access_token;
}

async function requestRedditOAuthJson(pathnameWithQuery) {
  const accessToken = await getRedditAccessToken();
  const url = pathnameWithQuery.startsWith('http')
    ? pathnameWithQuery
    : `${REDDIT_OAUTH_BASE_URL}${pathnameWithQuery.startsWith('/') ? pathnameWithQuery : `/${pathnameWithQuery}`}`;

  const body = await requestBuffer(url, 0, {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  });

  try {
    return JSON.parse(body.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid Reddit OAuth JSON: ${error.message}`);
  }
}

async function downloadFile(url, filePath) {
  let lastError = null;

  for (const candidateUrl of getImageDownloadUrls(url)) {
    try {
      const buffer = await requestBuffer(candidateUrl, 0, {
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        Referer: 'https://www.reddit.com/',
      });
      await writeFile(filePath, buffer);
      return;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error('Image download failed');
}

async function enlargeImageIfNeeded(filePath) {
  if (!isResizableImagePath(filePath)) {
    return;
  }

  if (process.platform === 'win32') {
    await enlargeImageWithWindows(filePath);
    return;
  }

  await enlargeImageWithPython(filePath);
}

async function enlargeImageWithWindows(filePath) {
  const powershellScript = [
    'Add-Type -AssemblyName System.Drawing',
    `$path = ${JSON.stringify(filePath)}`,
    `$min = ${MIN_REDDIT_IMAGE_DIMENSION}`,
    '$image = [System.Drawing.Image]::FromFile($path)',
    'try {',
    '  if ($image.Width -ge $min -and $image.Height -ge $min) { return }',
    '  $scale = [Math]::Max($min / [double]$image.Width, $min / [double]$image.Height)',
    '  if ($scale -lt 1) { $scale = 1 }',
    '  $newWidth = [Math]::Max([int][Math]::Round($image.Width * $scale), 1)',
    '  $newHeight = [Math]::Max([int][Math]::Round($image.Height * $scale), 1)',
    '  $bitmap = New-Object System.Drawing.Bitmap($newWidth, $newHeight)',
    '  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)',
    '  try {',
    '    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic',
    '    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality',
    '    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality',
    '    $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality',
    '    $graphics.DrawImage($image, 0, 0, $newWidth, $newHeight)',
    "    $extension = [System.IO.Path]::GetExtension($path).ToLowerInvariant()",
    "    $tempPath = [System.IO.Path]::ChangeExtension($path, '.tmp' + $extension)",
    "    if ($extension -eq '.jpg' -or $extension -eq '.jpeg') {",
    '      $bitmap.Save($tempPath, [System.Drawing.Imaging.ImageFormat]::Jpeg)',
    "    } elseif ($extension -eq '.bmp') {",
    '      $bitmap.Save($tempPath, [System.Drawing.Imaging.ImageFormat]::Bmp)',
    '    } else {',
    '      $bitmap.Save($tempPath, [System.Drawing.Imaging.ImageFormat]::Png)',
    '    }',
    '    [System.IO.File]::Delete($path)',
    '    [System.IO.File]::Move($tempPath, $path)',
    '  } finally {',
    '    $graphics.Dispose()',
    '    $bitmap.Dispose()',
    '  }',
    '} finally {',
    '  $image.Dispose()',
    '}',
  ].join('; ');

  try {
    await execFileAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', powershellScript], {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
  } catch {
    // Keep the original image when resize tooling fails.
  }
}

async function enlargeImageWithPython(filePath) {
  const extension = path.extname(filePath) || '.png';
  const pythonScript = [
    'from PIL import Image',
    'import os, sys',
    `path = r'''${filePath.replace(/'/g, "''")}'''`,
    `extension = r'''${extension.replace(/'/g, "''")}'''`,
    `min_size = ${MIN_REDDIT_IMAGE_DIMENSION}`,
    'with Image.open(path) as img:',
    '    width, height = img.size',
    '    if width >= min_size and height >= min_size:',
    '        sys.exit(0)',
    '    scale = max(min_size / float(width), min_size / float(height))',
    '    new_size = (max(int(round(width * scale)), 1), max(int(round(height * scale)), 1))',
    '    resized = img.resize(new_size, Image.Resampling.LANCZOS)',
    '    temp_path = path + ".tmp" + extension',
    '    save_kwargs = {}',
    '    if resized.mode in ("RGBA", "LA") and path.lower().endswith((".jpg", ".jpeg")):',
    '        resized = resized.convert("RGB")',
    '    resized.save(temp_path)',
    '    os.replace(temp_path, path)',
  ].join('\n');

  try {
    await execFileAsync(pythonBin, ['-c', pythonScript], {
      maxBuffer: 1024 * 1024,
    });
  } catch {
    // Keep the original image when resize tooling fails.
  }
}

function pickVideoUrl(post) {
  const candidates = [
    post?.secure_media?.reddit_video?.fallback_url,
    post?.media?.reddit_video?.fallback_url,
    post?.preview?.reddit_video_preview?.fallback_url,
    post?.crosspost_parent_list?.[0]?.secure_media?.reddit_video?.fallback_url,
    post?.crosspost_parent_list?.[0]?.media?.reddit_video?.fallback_url,
  ];

  return candidates.find(Boolean) || '';
}

function pickImageUrls(post) {
  const galleryUrls = [];
  const candidates = [];
  const previewBuckets = [];
  const galleryBuckets = [
    {
      items: post?.gallery_data?.items,
      mediaMetadata: post?.media_metadata,
    },
    {
      items: post?.crosspost_parent_list?.[0]?.gallery_data?.items,
      mediaMetadata: post?.crosspost_parent_list?.[0]?.media_metadata,
    },
  ];

  for (const bucket of galleryBuckets) {
    if (!Array.isArray(bucket.items) || !bucket.mediaMetadata) {
      continue;
    }

    for (const item of bucket.items) {
      const mediaInfo = bucket.mediaMetadata[item.media_id];
      const galleryCandidateUrls = [];

      if (mediaInfo?.s?.u) {
        galleryCandidateUrls.push({
          url: normalizeImageCandidateUrl(mediaInfo.s.u),
          width: Number.parseInt(mediaInfo?.s?.x || 0, 10) || 0,
          height: Number.parseInt(mediaInfo?.s?.y || 0, 10) || 0,
        });
      }

      if (Array.isArray(mediaInfo?.p)) {
        for (const previewCandidate of mediaInfo.p) {
          if (!previewCandidate?.u) {
            continue;
          }

          galleryCandidateUrls.push({
            url: normalizeImageCandidateUrl(previewCandidate.u),
            width: Number.parseInt(previewCandidate?.x || 0, 10) || 0,
            height: Number.parseInt(previewCandidate?.y || 0, 10) || 0,
          });
        }
      }

      const bestGalleryUrl = sortAndFilterImageCandidates(galleryCandidateUrls)[0];
      if (bestGalleryUrl) {
        galleryUrls.push(bestGalleryUrl);
      }

      for (const galleryCandidate of galleryCandidateUrls) {
        if (galleryCandidate.url) {
          candidates.push(galleryCandidate);
        }
      }
    }
  }

  const previewImages = Array.isArray(post?.preview?.images) ? post.preview.images : [];
  previewBuckets.push(...previewImages);
  previewBuckets.push(...(Array.isArray(post?.crosspost_parent_list?.[0]?.preview?.images)
    ? post.crosspost_parent_list[0].preview.images
    : []));

  for (const previewImage of previewBuckets) {
    const previewVariants = [
      previewImage?.source,
      ...(Array.isArray(previewImage?.resolutions) ? previewImage.resolutions : []),
      ...(Array.isArray(previewImage?.variants?.gif?.resolutions) ? previewImage.variants.gif.resolutions : []),
      ...(previewImage?.variants?.gif?.source ? [previewImage.variants.gif.source] : []),
      ...(Array.isArray(previewImage?.variants?.mp4?.resolutions) ? previewImage.variants.mp4.resolutions : []),
      ...(previewImage?.variants?.mp4?.source ? [previewImage.variants.mp4.source] : []),
    ];

    for (const variant of previewVariants) {
      const variantUrl = variant?.url;
      if (!variantUrl) {
        continue;
      }

      candidates.push({
        url: normalizeImageCandidateUrl(variantUrl),
        width: Number.parseInt(variant?.width || 0, 10) || 0,
        height: Number.parseInt(variant?.height || 0, 10) || 0,
      });
    }
  }

  const crosspostDirectUrl = post?.crosspost_parent_list?.[0]?.url_overridden_by_dest
    || post?.crosspost_parent_list?.[0]?.url
    || '';
  if (isImageUrl(crosspostDirectUrl)) {
    candidates.push({
      url: normalizeImageCandidateUrl(crosspostDirectUrl),
      width: 8192,
      height: 8192,
    });
  }

  for (const previewImage of previewImages) {
    const previewSource = previewImage?.source?.url;
    if (previewSource) {
      candidates.push({
        url: normalizeImageCandidateUrl(previewSource),
        width: Number.parseInt(previewImage?.source?.width || 0, 10) || 0,
        height: Number.parseInt(previewImage?.source?.height || 0, 10) || 0,
      });
    }
  }

  const previewSource = post?.preview?.images?.[0]?.source?.url;
  if (previewSource) {
    candidates.push({
      url: normalizeImageCandidateUrl(previewSource),
      width: Number.parseInt(post?.preview?.images?.[0]?.source?.width || 0, 10) || 0,
      height: Number.parseInt(post?.preview?.images?.[0]?.source?.height || 0, 10) || 0,
    });
  }

  const directUrl = post?.url_overridden_by_dest || post?.url || '';
  if (isImageUrl(directUrl)) {
    candidates.push({ url: normalizeImageCandidateUrl(directUrl), width: 8192, height: 8192 });
  }

  const sortedCandidates = sortAndFilterImageCandidates(candidates);
  return uniqueImageUrls([...galleryUrls, ...sortedCandidates]);
}

function normalizeRedditJsonPost(rawPost) {
  const post = rawPost?.data ?? rawPost;
  const canonicalUrl = post.url_overridden_by_dest || post.url || '';
  const permalink = getCanonicalPermalink(post.permalink || '');
  const videoUrl = pickVideoUrl(post);
  const imageUrls = pickImageUrls(post);
  const youtubeUrl = isYouTubeUrl(canonicalUrl) ? canonicalUrl : '';
  const isSpoiler = post.spoiler === true;

  return {
    id: post.id,
    title: String(post.title || '').trim(),
    text: String(post.selftext || '').trim(),
    subreddit: String(post.subreddit || '').trim(),
    author: getAuthorName(post),
    permalink,
    postUrl: `${REDDIT_BASE_URL}${permalink}`,
    externalUrl: canonicalUrl,
    flair: cleanTag(post.link_flair_text),
    isSpoiler,
    youtubeUrl,
    videoUrl,
    imageUrls,
    hasNativeVideo: Boolean(videoUrl),
  };
}

function normalizeRedditFeedEntry(entryBlock) {
  const idValue = getXmlTagValue(entryBlock, 'id');
  const permalink = getCanonicalPermalink(getXmlLinkHref(entryBlock));
  const authorNameMatch = entryBlock.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/i);
  const contentValue = getXmlTagValue(entryBlock, 'content') || getXmlTagValue(entryBlock, 'summary');
  const text = cleanFeedText(stripHtml(contentValue));
  const title = cleanFeedText(stripHtml(getXmlTagValue(entryBlock, 'title')));
  const imageUrls = extractImageUrlsFromHtml(contentValue);
  const youtubeUrl = extractYouTubeUrlFromHtml(contentValue);

  return {
    id: idValue.split('/').filter(Boolean).pop() || permalink.split('/').filter(Boolean).pop() || '',
    title,
    text,
    subreddit: '',
    author: authorNameMatch ? decodeHtmlEntities(authorNameMatch[1]).trim() : 'unknown',
    permalink,
    postUrl: `${REDDIT_BASE_URL}${permalink}`,
    externalUrl: '',
    flair: null,
    isSpoiler: false,
    youtubeUrl,
    videoUrl: '',
    imageUrls,
    hasNativeVideo: false,
  };
}

function parseRedditAtomFeed(xml) {
  const entries = [...xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi)];
  return entries
    .map((match) => normalizeRedditFeedEntry(match[0]))
    .filter((post) => post.id && post.permalink);
}

async function fetchSubredditFeedPosts(subreddit, limit = REDDIT_FETCH_LIMIT) {
  let lastError = null;

  for (const baseUrl of REDDIT_FEED_HOSTS) {
    try {
      const url = `${baseUrl}/r/${encodeURIComponent(subreddit)}/new/.rss?limit=${limit}`;
      const xml = await requestText(url);
      const posts = parseRedditAtomFeed(xml);
      if (posts.length === 0) {
        throw new Error('Feed returned no entries');
      }

      return posts.map((post) => ({ ...post, subreddit }));
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error('Reddit feed request failed');
}

async function fetchSubredditOauthPosts(subreddit, limit = REDDIT_FETCH_LIMIT) {
  const payload = await requestRedditOAuthJson(`/r/${encodeURIComponent(subreddit)}/new.json?limit=${limit}&raw_json=1`);
  const children = payload?.data?.children;

  if (!Array.isArray(children)) {
    throw new Error('Unexpected Reddit OAuth response shape');
  }

  return children
    .map((child) => ({ ...normalizeRedditJsonPost(child), subreddit }))
    .filter((post) => post.id && post.permalink);
}

async function fetchSubredditNewPosts(subreddit, limit = REDDIT_FETCH_LIMIT) {
  let lastError = null;

  if (hasRedditOAuthCredentials()) {
    try {
      return await fetchSubredditOauthPosts(subreddit, limit);
    } catch (error) {
      lastError = error;
    }
  }

  for (const baseUrl of REDDIT_JSON_HOSTS) {
    try {
      const url = `${baseUrl}/r/${encodeURIComponent(subreddit)}/new.json?limit=${limit}&raw_json=1`;
      const payload = await requestJson(url);
      const children = payload?.data?.children;
      if (!Array.isArray(children)) {
        throw new Error('Unexpected Reddit response shape');
      }

      return children
        .map((child) => ({ ...normalizeRedditJsonPost(child), subreddit }))
        .filter((post) => post.id && post.permalink);
    } catch (error) {
      lastError = error;
    }
  }

  try {
    return await fetchSubredditFeedPosts(subreddit, limit);
  } catch (feedError) {
    throw feedError || lastError || new Error('Reddit request failed');
  }
}

async function buildPostFiles(post) {
  const filePaths = [];

  for (const [index, url] of post.imageUrls.slice(0, 20).entries()) {
    try {
      const ext = path.extname(url).split('?')[0] || '.jpg';
      const baseName = `${post.id}_${index}${ext}`;
      const fileName = post.isSpoiler ? `SPOILER_${baseName}` : baseName;
      const filePath = path.join(files.mediaFolder, fileName);
      await downloadFile(url, filePath);
      await enlargeImageIfNeeded(filePath);
      filePaths.push(filePath);
    } catch (error) {
      console.error(`[${post.id}] Failed to download image ${index + 1}/${post.imageUrls.length}: ${error.message}`);
    }
  }

  return filePaths;
}

async function enrichPostMediaFromHtml(post) {
  if (!post?.permalink && !post?.postUrl) {
    return post;
  }

  const candidateUrls = uniqueUrls([
    post.postUrl,
    ...REDDIT_POST_HTML_HOSTS.map((baseUrl) => `${baseUrl}${post.permalink}`),
    ...REDDIT_POST_HTML_HOSTS.map((baseUrl) => `${baseUrl}${post.permalink}?context=10000`),
  ]);

  let mergedImageUrls = [...post.imageUrls];
  let mergedYouTubeUrl = post.youtubeUrl || '';
  let fetchedAnyHtml = false;
  let externalMediaCandidates = [];

  for (const candidateUrl of candidateUrls) {
    try {
      const html = await requestText(candidateUrl);
      fetchedAnyHtml = true;
      const htmlImageUrls = extractImageUrlsFromHtml(html);
      const directMediaUrls = extractDirectMediaUrlsFromHtml(html);
      mergedImageUrls = uniqueImageUrls([
        ...mergedImageUrls,
        ...htmlImageUrls,
        ...directMediaUrls,
      ]);
      externalMediaCandidates = uniqueUrls([
        ...externalMediaCandidates,
        ...extractHrefUrlsFromHtml(html).filter((url) => isLikelyExternalMediaPage(url)),
      ]);

      if (!mergedYouTubeUrl) {
        mergedYouTubeUrl = extractYouTubeUrlFromHtml(html) || mergedYouTubeUrl;
      }
    } catch {
      // Try the next HTML source.
    }
  }

  if (!fetchedAnyHtml) {
    return post;
  }

  for (const externalUrl of externalMediaCandidates.slice(0, 5)) {
    try {
      const html = await requestText(externalUrl);
      mergedImageUrls = uniqueImageUrls([
        ...mergedImageUrls,
        ...extractImageUrlsFromHtml(html),
        ...extractDirectMediaUrlsFromHtml(html),
      ]);
    } catch {
      // Ignore external mirror pages that fail to load.
    }
  }

  return {
    ...post,
    imageUrls: mergedImageUrls,
    youtubeUrl: mergedYouTubeUrl,
  };
}

function buildPostContent(post) {
  return '';
}

function buildPostEmbed(post, attachedFiles = []) {
  const embed = new EmbedBuilder()
    .setColor(0xff6b6b)
    .setURL(post.postUrl)
    .setFooter({
      text: `r/${post.subreddit || 'reddit'} | ${post.author || 'unknown'}`,
    })
    .setTimestamp(new Date());

  embed.setTitle(post.title.slice(0, 256));

  if (post.text) {
    const description = post.text.length > 3500
      ? `${post.text.slice(0, 3500)}...`
      : post.text;
    embed.setDescription(description);
  }

  if (post.flair) {
    embed.addFields({
      name: 'Tag',
      value: post.flair.slice(0, 1024),
      inline: true,
    });
  }

  embed.addFields({
    name: 'Post',
    value: `[Open Reddit post](${sanitizeUrlForMarkdown(post.postUrl)})`.slice(0, 1024),
    inline: true,
  });

  return embed;
}

function buildAttachmentSequence(post, filesToSend) {
  const sequence = [];
  const fileChunks = filesToSend.length > 0
    ? chunkArray(filesToSend, MAX_DISCORD_ATTACHMENTS)
    : [];

  for (const [chunkIndex, fileChunk] of fileChunks.entries()) {
    sequence.push({
      type: 'images',
      chunkIndex,
      totalChunks: fileChunks.length,
      files: fileChunk,
    });
  }

  if (post.videoUrl) {
    sequence.push({
      type: 'link',
      label: `[Open vxreddit player: ${post.title.slice(0, 180)}](https://www.vxreddit.com${post.permalink})`,
    });
  }

  if (post.youtubeUrl) {
    sequence.push({
      type: 'link',
      label: `[Open YouTube video: ${post.title.slice(0, 180)}](${post.youtubeUrl})`,
    });
  }

  sequence.push({
    type: 'separator',
    label: '# -----------------------------------------',
  });

  return sequence;
}

function getPostsInPostingOrder(posts) {
  return [...posts].reverse();
}

async function cleanupFiles(filePaths) {
  await Promise.allSettled(filePaths.map((filePath) => unlink(filePath)));
}

async function sendPostToChannel(channel, post) {
  const preparedPost = await enrichPostMediaFromHtml(post);
  console.log(`[${preparedPost.id}] Media candidates: images=${preparedPost.imageUrls.length} video=${preparedPost.videoUrl ? 'yes' : 'no'} youtube=${preparedPost.youtubeUrl ? 'yes' : 'no'}`);
  const content = buildPostContent(preparedPost);
  let filesToSend = [];

  try {
    filesToSend = await buildPostFiles(preparedPost);
  } catch (error) {
    console.error(`[${preparedPost.id}] Media download error: ${error.message}`);
  }

  try {
    await channel.send({
      content,
      embeds: [buildPostEmbed(preparedPost, filesToSend)],
    });

    const attachmentSequence = buildAttachmentSequence(preparedPost, filesToSend);

    for (const [sequenceIndex, item] of attachmentSequence.entries()) {
      if (item.type === 'images') {
        await channel.send({
          content: undefined,
          files: item.files,
        });
        continue;
      }

      if (item.type === 'link') {
        await channel.send({
          content: item.label,
        });
        continue;
      }

      if (item.type === 'separator') {
        await channel.send({
          content: item.label,
        });
      }
    }
  } finally {
    await cleanupFiles(filesToSend);
  }
}

export async function previewRecentRedditPost(client, gameKey, targetChannelId, index = 0) {
  const normalizedGameKey = String(gameKey || '').trim().toLowerCase();
  const subreddit = GAME_TO_SUBREDDIT[normalizedGameKey];

  if (!subreddit) {
    throw new Error('Unknown Reddit preview target. Use genshin, hsr, or zzz.');
  }

  const targetChannel = await client.channels.fetch(targetChannelId).catch(() => null);
  if (!targetChannel?.isTextBased()) {
    throw new Error('Target channel was not found or is not text-based.');
  }

  const posts = getPostsInPostingOrder(await fetchSubredditNewPosts(subreddit));
  if (posts.length === 0) {
    throw new Error(`No recent posts were returned for r/${subreddit}.`);
  }

  const safeIndex = Number.isInteger(index) && index >= 0 ? index : 0;
  const post = posts[safeIndex];

  if (!post) {
    throw new Error(`Only ${posts.length} recent Reddit post(s) are available for ${normalizedGameKey}.`);
  }

  await sendPostToChannel(targetChannel, post);

  return {
    subreddit,
    index: safeIndex,
    title: post.title,
    postUrl: post.postUrl,
    isSpoiler: post.isSpoiler,
  };
}

function isRequestEntityTooLargeError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return message.includes('request entity too large')
    || message.includes('payload too large')
    || error?.status === 413
    || error?.code === 413;
}

async function sendPostToChannelTextOnly(channel, post) {
  const preparedPost = await enrichPostMediaFromHtml(post);
  const content = buildPostContent(preparedPost);
  await channel.send({
    content,
    embeds: [buildPostEmbed(preparedPost, [])],
  });

  const lightweightLinks = [];
  if (preparedPost.videoUrl) {
    lightweightLinks.push(`[Open vxreddit player: ${preparedPost.title.slice(0, 180)}](https://www.vxreddit.com${preparedPost.permalink})`);
  }
  if (preparedPost.youtubeUrl) {
    lightweightLinks.push(`[Open YouTube video: ${preparedPost.title.slice(0, 180)}](${preparedPost.youtubeUrl})`);
  }

  for (const link of lightweightLinks) {
    await channel.send({ content: link });
  }

  await channel.send({ content: '# -----------------------------------------' });
}

function createSubredditPoller({ client, subreddit, channelId, lastPostIds }) {
  let pollInProgress = false;

  return async function pollSubreddit() {
    if (pollInProgress) {
      console.log(`[${subreddit}] Poll skipped because the previous run is still in progress`);
      return;
    }

    pollInProgress = true;

    try {
      const posts = getPostsInPostingOrder(await fetchSubredditNewPosts(subreddit));
      console.log(`[${subreddit}] Loaded ${posts.length} posts`);

      const channel = await client.channels.fetch(channelId).catch((error) => {
        console.error(`[${subreddit}] Failed to fetch channel: ${error.message}`);
        return null;
      });

      if (!channel) {
        return;
      }

      let newPostsCount = 0;
      for (const post of posts) {
        const reservation = await reserveRedditPost({
          subreddit,
          postId: post.id,
          permalink: post.permalink,
          title: post.title,
        }).catch((error) => {
          console.error(`[${subreddit}] Reserve error for ${post.id}: ${error.message}`);
          return null;
        });

        if (!reservation) {
          continue;
        }

        if (reservation.duplicate) {
          console.log(`[${subreddit}] Duplicate skip: postId=${post.id} title=${post.title} reason=${reservation.reason || 'duplicate_reddit_post'}`);
          continue;
        }

        newPostsCount += 1;
        try {
          await sendPostToChannel(channel, post);
          await commitRedditPost({
            subreddit,
            postId: post.id,
            reservationId: reservation.reservationId,
          });
          lastPostIds[subreddit] = lastPostIds[subreddit] || {};
          lastPostIds[subreddit][post.id] = true;
          await saveLastPosts(lastPostIds);
          console.log(`[${subreddit}] Sent post: ${post.title}`);
        } catch (error) {
          console.error(`[${subreddit}] Send error: ${error.message}`);
          if (isRequestEntityTooLargeError(error)) {
            console.warn(`[${subreddit}] Too large: postId=${post.id} title=${post.title} reason=request_entity_too_large fallback=text_only`);
            try {
              await sendPostToChannelTextOnly(channel, post);
              await commitRedditPost({
                subreddit,
                postId: post.id,
                reservationId: reservation.reservationId,
              });
              lastPostIds[subreddit] = lastPostIds[subreddit] || {};
              lastPostIds[subreddit][post.id] = true;
              await saveLastPosts(lastPostIds);
              console.log(`[${subreddit}] Fallback sent: postId=${post.id} title=${post.title} fallback=text_only`);
            } catch (fallbackError) {
              await markRedditPostTooLarge({
                subreddit,
                postId: post.id,
                reservationId: reservation.reservationId,
                error: fallbackError.message || error.message,
              });
              console.warn(`[${subreddit}] Fallback skipped: postId=${post.id} title=${post.title} reason=request_entity_too_large fallback=failed_too_large`);
            }
          } else {
            await markRedditPostFailed({
              subreddit,
              postId: post.id,
              reservationId: reservation.reservationId,
              error: error.message,
            });
          }
          sendErrorReport(`[${subreddit}] Send error: ${error.stack || error.message}`, {
            title: 'Reddit poster send error',
            fileName: 'reddit-poster-send-error.txt',
          }).catch(() => {});
        }

        await sleep(POST_SEND_DELAY_MS);
      }
      console.log(`[${subreddit}] New posts to send: ${newPostsCount}`);
    } catch (error) {
      console.error(`[${subreddit}] Reddit fetch error: ${error.message}`);
      sendErrorReport(`[${subreddit}] Reddit fetch error: ${error.stack || error.message}`, {
        title: 'Reddit poster fetch error',
        fileName: 'reddit-poster-fetch-error.txt',
      }).catch(() => {});
    } finally {
      pollInProgress = false;
    }
  };
}

export function startRedditPoster(client) {
  client.once('clientReady', () => {
    console.log(`Reddit poster started for ${client.user.tag}`);

    const lastPostIds = loadLastPosts();
    void migrateLegacyRedditSeenIds(lastPostIds).catch((error) => {
      console.error(`Failed to migrate legacy reddit seen ids: ${error.message}`);
    });

    for (const target of SUBREDDIT_TARGETS) {
      const pollSubreddit = createSubredditPoller({
        client,
        subreddit: target.subreddit,
        channelId: target.channelId,
        lastPostIds,
      });

      void pollSubreddit();
      setInterval(() => {
        void pollSubreddit();
      }, REDDIT_POLL_INTERVAL_MS);

      console.log(`Reddit poster for r/${target.subreddit} -> channel ${target.channelId}`);
    }
  });
}
