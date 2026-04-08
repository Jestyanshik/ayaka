import crypto from 'node:crypto';
import { redeemerConfig } from '../config.js';

const ALGORITHM = 'aes-256-gcm';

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
  const encrypted = Buffer.concat([
    cipher.update(json, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return JSON.stringify({
    v: 1,
    alg: ALGORITHM,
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
  ]).toString('utf8');

  return JSON.parse(decrypted);
}
