const SECRET_KEY = 'groundlink-offline-vault-key-v1';
const writeQueues = new Map();
const encoder = new TextEncoder();
let backupDbHooks;
export function configureBackupDbHooks(hooks) { backupDbHooks = hooks; }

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
  if (!globalThis.crypto?.subtle) throw new Error('Web Crypto is unavailable; encrypted local storage is disabled.');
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
  if (envelope?.algorithm !== 'AES-GCM' || envelope?.version !== 1 || !globalThis.crypto?.subtle) throw new Error('Offline record is malformed or uses an unsupported encryption format.');
  if (!envelope.iv || !envelope.ciphertext || !envelope.integrity) throw new Error('Offline record integrity check failed: encryption metadata is incomplete.');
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
  let raw;
  try { raw = localStorage.getItem(storageKey); } catch { return fallback; }
  if (!raw) return fallback;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { const error = new Error(`Offline record integrity warning: “${storageKey}” contains invalid data.`); globalThis.dispatchEvent?.(new CustomEvent('groundlink-integrity-warning', { detail: error.message })); throw error; }
  let value;
  try { value = await decryptLocalRecord(parsed, scope); }
  catch (cause) { const error = new Error(`Offline record integrity warning: “${storageKey}” could not be verified. ${cause.message}`); globalThis.dispatchEvent?.(new CustomEvent('groundlink-integrity-warning', { detail: error.message })); throw error; }
  // Old local records were plain JSON; rewrite those as an authenticated envelope.
  if (!parsed?.algorithm) await writeEncryptedLocalRecord(storageKey, value, scope);
  return value;
}

export async function createEncryptedBackup(passphrase) {
  if (!passphrase || passphrase.length < 8) throw new Error('Use a backup passphrase with at least 8 characters.');
  const entries = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) entries.push([key, localStorage.getItem(key)]);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 250000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const indexedDb = await backupDbHooks?.export?.() || {};
  const plain = encoder.encode(JSON.stringify({ version: 1, entries, indexedDb }));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  return { format: 'groundlink-encrypted-backup', version: 1, salt: bytesToBase64(salt), iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)), integrity: bytesToBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', plain))) };
}

export async function restoreEncryptedBackup(backup, passphrase) {
  if (backup?.format !== 'groundlink-encrypted-backup' || backup.version !== 1) throw new Error('Unsupported or malformed backup file.');
  const material = await crypto.subtle.importKey('raw', encoder.encode(passphrase || ''), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: base64ToBytes(backup.salt), iterations: 250000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(backup.iv) }, key, base64ToBytes(backup.ciphertext)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', plain));
  const expected = base64ToBytes(backup.integrity || '');
  if (digest.length !== expected.length || digest.some((byte, i) => byte !== expected[i])) throw new Error('Backup integrity check failed.');
  const parsed = JSON.parse(new TextDecoder().decode(plain));
  if (parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.some(row => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || typeof row[1] !== 'string')) throw new Error('Backup contents are malformed.');
  for (const [storageKey, value] of parsed.entries) localStorage.setItem(storageKey, value);
  await backupDbHooks?.restore?.(parsed.indexedDb || {});
}
