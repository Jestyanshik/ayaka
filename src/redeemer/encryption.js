import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { redeemerConfig } from '../config.js';

const ALGORITHM = 'aes-256-gcm';
const COMPRESSION = 'br';

function getKeyMaterial() {
  const raw = String(redeemerConfig.encryptionKey || '').trim();

  if (!raw) {
    throw new Error('REDEEMER_ENCRYPTION_KEY is not configured.');
  }

  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function encryptSessionState(payload) {
  const key = getKeyMaterial();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const plaintext = Buffer.from(json, 'utf8');
  const compressed = zlib.brotliCompressSync(plaintext, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    },
  });
  const encrypted = Buffer.concat([
    cipher.update(compressed),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return JSON.stringify({
    v: 2,
    alg: ALGORITHM,
    cmp: COMPRESSION,
    iv: iv.toString('base64'),
    tag: authTag.toString('base64'),
    data: encrypted.toString('base64'),
  });
}

export function decryptSessionState(encryptedPayload) {
  const key = getKeyMaterial();
  const parsed = JSON.parse(encryptedPayload);

  if (parsed.alg !== ALGORITHM) {
    throw new Error(`Unsupported encryption algorithm: ${parsed.alg}`);
  }

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(parsed.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.data, 'base64')),
    decipher.final(),
  ]);

  const decoded = parsed.cmp === COMPRESSION
    ? zlib.brotliDecompressSync(decrypted).toString('utf8')
    : decrypted.toString('utf8');

  return JSON.parse(decoded);
}
