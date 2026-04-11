import crypto from 'node:crypto';

const TRANSPORT_ALGORITHM = 'aes-256-gcm';
const TRANSPORT_ENVELOPE_VERSION = 1;

let cachedTransportKeys = null;

function normalizePem(value) {
  return String(value || '')
    .trim()
    .replace(/\\n/gu, '\n');
}

function buildTransportKeysFromEnv() {
  const privateKey = normalizePem(process.env.REDEEMER_HELPER_PRIVATE_KEY);
  const publicKey = normalizePem(process.env.REDEEMER_HELPER_PUBLIC_KEY);

  if (privateKey) {
    return {
      privateKey,
      publicKey: publicKey || crypto.createPublicKey(privateKey).export({
        type: 'spki',
        format: 'pem',
      }),
      source: 'env',
    };
  }

  if (publicKey) {
    throw new Error('REDEEMER_HELPER_PUBLIC_KEY is configured without REDEEMER_HELPER_PRIVATE_KEY.');
  }

  return null;
}

function getTransportKeys() {
  if (cachedTransportKeys) {
    return cachedTransportKeys;
  }

  const configuredKeys = buildTransportKeysFromEnv();
  if (configuredKeys) {
    cachedTransportKeys = configuredKeys;
    return cachedTransportKeys;
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem',
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem',
    },
  });

  cachedTransportKeys = {
    privateKey,
    publicKey,
    source: 'ephemeral',
  };
  return cachedTransportKeys;
}

export function getRedeemerHelperPublicKey() {
  return getTransportKeys().publicKey;
}

export function getRedeemerHelperTransportSource() {
  return getTransportKeys().source;
}

export function encryptTransportPayload(payload, publicKeyPem) {
  const publicKey = normalizePem(publicKeyPem);
  if (!publicKey) {
    throw new Error('Public key is required for helper transport encryption.');
  }

  const iv = crypto.randomBytes(12);
  const sessionKey = crypto.randomBytes(32);
  const cipher = crypto.createCipheriv(TRANSPORT_ALGORITHM, sessionKey, iv);
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const encryptedData = Buffer.concat([
    cipher.update(json, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  const encryptedKey = crypto.publicEncrypt({
    key: publicKey,
    oaepHash: 'sha256',
    padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
  }, sessionKey);

  return JSON.stringify({
    v: TRANSPORT_ENVELOPE_VERSION,
    alg: `${TRANSPORT_ALGORITHM}+rsa-oaep-sha256`,
    key: encryptedKey.toString('base64'),
    iv: iv.toString('base64'),
    tag: authTag.toString('base64'),
    data: encryptedData.toString('base64'),
  });
}

export function decryptTransportPayload(encryptedEnvelope) {
  const envelope = typeof encryptedEnvelope === 'string'
    ? JSON.parse(encryptedEnvelope)
    : encryptedEnvelope;

  if (envelope?.v !== TRANSPORT_ENVELOPE_VERSION) {
    throw new Error(`Unsupported helper transport envelope version: ${envelope?.v}`);
  }

  const decryptedKey = crypto.privateDecrypt({
    key: getTransportKeys().privateKey,
    oaepHash: 'sha256',
    padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
  }, Buffer.from(envelope.key, 'base64'));

  const decipher = crypto.createDecipheriv(
    TRANSPORT_ALGORITHM,
    decryptedKey,
    Buffer.from(envelope.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));

  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');

  return JSON.parse(decrypted);
}
