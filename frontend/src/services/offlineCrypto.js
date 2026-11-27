const SECRET_KEY = 'groundlink-offline-vault-key-v1';
const writeQueues = new Map();
const encoder = new TextEncoder();

function bytesToBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function base64ToBytes(value) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}
function getSecret() {
  let secret = localStorage.getItem(SECRET_KEY);
  if (!secret) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    secret = bytesToBase64(bytes);
    localStorage.setItem(SECRET_KEY, secret);
  }
  return secret;
}
async function getAesKey(scope) {
  const material = await crypto.subtle.digest('SHA-256', encoder.encode(`${getSecret()}:${scope}`));
  return crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
async function encodeBlobs(value) {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return { __groundlinkBlob: true, type: value.type, data: bytesToBase64(new Uint8Array(await value.arrayBuffer())) };
  }
  if (Array.isArray(value)) return Promise.all(value.map(encodeBlobs));
  if (value && typeof value === 'object') {
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await encodeBlobs(item)]));
    return Object.fromEntries(entries);
  }
  return value;
}
function decodeBlobs(value) {
  if (value && typeof value === 'object' && value.__groundlinkBlob) return new Blob([base64ToBytes(value.data)], { type: value.type || '' });
  if (Array.isArray(value)) return value.map(decodeBlobs);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeBlobs(item)]));
  return value;
}

export async function encryptLocalRecord(value, scope = 'default') {
  if (!globalThis.crypto?.subtle) return { version: 1, algorithm: 'PLAIN_OFFLINE_FALLBACK', value };
  const plaintext = encoder.encode(JSON.stringify(await encodeBlobs(value)));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await getAesKey(scope);
  const [ciphertext, digest] = await Promise.all([
    crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext),
    crypto.subtle.digest('SHA-256', plaintext),
  ]);
  return { version: 1, algorithm: 'AES-GCM', iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)), integrity: bytesToBase64(new Uint8Array(digest)) };
}

export async function decryptLocalRecord(envelope, scope = 'default') {
  if (envelope?.algorithm === 'PLAIN_OFFLINE_FALLBACK') return envelope.value;
  if (envelope?.algorithm !== 'AES-GCM' || !globalThis.crypto?.subtle) return envelope;
  const key = await getAesKey(scope);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(envelope.iv) }, key, base64ToBytes(envelope.ciphertext)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', plaintext));
  const expected = base64ToBytes(envelope.integrity || '');
  if (digest.length !== expected.length || digest.some((byte, index) => byte !== expected[index])) throw new Error('Offline record integrity check failed.');
  return decodeBlobs(JSON.parse(new TextDecoder().decode(plaintext)));
}

export async function writeEncryptedLocalRecord(storageKey, value, scope = storageKey) {
  const previous = writeQueues.get(storageKey) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const envelope = await encryptLocalRecord(value, scope);
    localStorage.setItem(storageKey, JSON.stringify(envelope));
    return envelope;
  });
  writeQueues.set(storageKey, next);
  return next;
}

export async function readEncryptedLocalRecord(storageKey, fallback, scope = storageKey) {
  const raw = localStorage.getItem(storageKey);
  if (!raw) return fallback;
  const parsed = JSON.parse(raw);
  const value = await decryptLocalRecord(parsed, scope);
  // Old local records were plain JSON; rewrite those as an authenticated envelope.
  if (!parsed?.algorithm) await writeEncryptedLocalRecord(storageKey, value, scope);
  return value;
}
