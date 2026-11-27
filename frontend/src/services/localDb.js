import { decryptLocalRecord, encryptLocalRecord } from './offlineCrypto.js';

const DB_NAME = 'groundlink-local';
const DB_VERSION = 2;

function openDb() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('IndexedDB is unavailable'));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('messages')) db.createObjectStore('messages', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('voiceNotes')) db.createObjectStore('voiceNotes', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('groups')) db.createObjectStore('groups', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open local storage'));
  });
}

function runTransaction(stores, mode, operation) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result;
    try { result = operation(tx); }
    catch (error) { db.close(); reject(error); return; }
    tx.oncomplete = () => { db.close(); resolve(result); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Local storage operation failed')); };
    tx.onabort = () => { db.close(); reject(tx.error || new Error('Local storage operation was cancelled')); };
  }));
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Local storage request failed'));
  });
}

async function sealDbRecord(record, collection) {
  const scope = collection === 'groups' ? 'groups' : `${collection}:${record.groupCode || 'local'}`;
  return { id: record.id, __groundlinkEncryptedRecord: await encryptLocalRecord(record, scope), __groundlinkScope: scope };
}
async function openDbRecord(record) {
  if (!record?.__groundlinkEncryptedRecord) return record;
  try { return await decryptLocalRecord(record.__groundlinkEncryptedRecord, record.__groundlinkScope); }
  catch (error) {
    globalThis.dispatchEvent?.(new CustomEvent('groundlink-integrity-warning', { detail: `A locally stored ${record.__groundlinkScope || 'group'} record failed its integrity check and was withheld. ${error.message}` }));
    return null;
  }
}

export function mergeMessages(...lists) {
  const merged = new Map();
  for (const message of lists.flat()) {
    const key = message.clientMessageId || message.clientId || message.id;
    const previous = merged.get(key);
    merged.set(key, previous
      ? { ...previous, ...message, id: previous.id, audioBlob: message.audioBlob || previous.audioBlob }
      : message);
  }
  return [...merged.values()].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
}

export async function cacheMessage(message) {
  if (!globalThis.indexedDB || !message?.id) return;
  const sealed = await sealDbRecord(message, 'messages');
  await runTransaction(['messages'], 'readwrite', tx => tx.objectStore('messages').put(sealed));
}

export async function getCachedMessages(groupCode) {
  if (!globalThis.indexedDB) return [];
  const db = await openDb();
  try {
    const tx = db.transaction(['messages', 'voiceNotes'], 'readonly');
    const [messages, voiceNotes] = await Promise.all([
      requestResult(tx.objectStore('messages').getAll()),
      requestResult(tx.objectStore('voiceNotes').getAll()),
    ]);
    const decoded = await Promise.all([...messages, ...voiceNotes].map(openDbRecord));
    return mergeMessages(decoded.slice(0, messages.length).filter(Boolean), decoded.slice(messages.length).filter(Boolean))
      .filter(message => message.groupCode === groupCode)
      .map(message => message.type === 'voice' && !message.status ? { ...message, status: 'synced' } : message);
  } finally { db.close(); }
}

export async function saveVoiceNote(note) {
  if (!note?.id || !note?.audioBlob) throw new Error('A voice note needs an id and audio recording');
  const record = { ...note, type: 'voice', timestamp: note.timestamp || note.createdAt || new Date().toISOString() };
  const [sealedVoice, sealedMessage] = await Promise.all([sealDbRecord(record, 'voiceNotes'), sealDbRecord(record, 'messages')]);
  await runTransaction(['messages', 'voiceNotes'], 'readwrite', tx => {
    tx.objectStore('voiceNotes').put(sealedVoice);
    tx.objectStore('messages').put(sealedMessage);
  });
  return record;
}

export async function updateVoiceNote(id, updates) {
  const db = await openDb();
  let notes;
  try {
    notes = await Promise.all((await requestResult(db.transaction('voiceNotes', 'readonly').objectStore('voiceNotes').getAll())).map(openDbRecord));
  } finally { db.close(); }
  const current = notes.find(note => note.id === id || note.clientMessageId === id || note.clientId === id);
  if (!current) return null;
  const updated = { ...current, ...updates };
  const [sealedVoice, sealedMessage] = await Promise.all([sealDbRecord(updated, 'voiceNotes'), sealDbRecord(updated, 'messages')]);
  await runTransaction(['messages', 'voiceNotes'], 'readwrite', tx => {
    tx.objectStore('voiceNotes').put(sealedVoice);
    tx.objectStore('messages').put(sealedMessage);
  });
  return updated;
}

export async function getVoiceNotes(groupCode) {
  if (!globalThis.indexedDB) return [];
  const db = await openDb();
  try {
    const notes = await Promise.all((await requestResult(db.transaction('voiceNotes').objectStore('voiceNotes').getAll())).map(openDbRecord));
    return notes.filter(Boolean).filter(note => !groupCode || note.groupCode === groupCode)
      .sort((a, b) => String(a.timestamp || a.createdAt || '').localeCompare(String(b.timestamp || b.createdAt || '')));
  } finally { db.close(); }
}

export async function getVoiceNote(id) {
  if (!globalThis.indexedDB || !id) return null;
  const db = await openDb();
  try {
    const notes = await Promise.all((await requestResult(db.transaction('voiceNotes').objectStore('voiceNotes').getAll())).map(openDbRecord));
    return notes.filter(Boolean).find(note => note.id === id || note.clientMessageId === id || note.clientId === id) || null;
  } finally { db.close(); }
}

export async function getPendingVoiceNotes(groupCode) {
  return (await getVoiceNotes(groupCode))
    .filter(note => !note.localOnly && note.status !== 'synced')
    .sort((a, b) => String(a.timestamp || a.createdAt || '').localeCompare(String(b.timestamp || b.createdAt || '')));
}

export async function cacheGroup(group) {
  if (!globalThis.indexedDB || !group?.id) return;
  const sealed = await sealDbRecord(group, 'groups');
  await runTransaction(['groups'], 'readwrite', tx => tx.objectStore('groups').put(sealed));
}

export async function getCachedGroup(groupId) {
  if (!globalThis.indexedDB || !groupId) return null;
  const db = await openDb();
  try {
    const groups = await Promise.all((await requestResult(db.transaction('groups').objectStore('groups').getAll())).map(openDbRecord));
    return groups.filter(Boolean).find(group => String(group.id) === String(groupId)) || null;
  }
  finally { db.close(); }
}

export async function getCachedGroupByCode(code) {
  if (!globalThis.indexedDB || !code) return null;
  const db = await openDb();
  try {
    const groups = await Promise.all((await requestResult(db.transaction('groups').objectStore('groups').getAll())).map(openDbRecord));
    return groups.filter(Boolean).find(group => String(group.code).toUpperCase() === String(code).toUpperCase()) || null;
  } finally { db.close(); }
}

export async function exportLocalDbRecords() {
  if (!globalThis.indexedDB) return {};
  const db = await openDb();
  try {
    const names = ['messages', 'voiceNotes', 'groups'].filter(name => db.objectStoreNames.contains(name));
    const tx = db.transaction(names, 'readonly');
    const result = {};
    await Promise.all(names.map(async name => { result[name] = await requestResult(tx.objectStore(name).getAll()); }));
    return result;
  } finally { db.close(); }
}

export async function restoreLocalDbRecords(records) {
  if (!globalThis.indexedDB || !records || typeof records !== 'object') return;
  const valid = ['messages', 'voiceNotes', 'groups'].filter(name => Array.isArray(records[name]));
  if (!valid.length) return;
  await runTransaction(valid, 'readwrite', tx => {
    for (const name of valid) for (const record of records[name]) {
      if (record && typeof record.id === 'string' && record.__groundlinkEncryptedRecord) tx.objectStore(name).put(record);
    }
  });
}
