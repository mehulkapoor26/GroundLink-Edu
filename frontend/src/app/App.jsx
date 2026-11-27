/**
 * App — root shell.
 *
 * Socket + group membership is managed HERE (lifted up), so switching
 * between Messaging and Walkie-Talkie tabs never causes a double
 * group:join, duplicate listeners, or a mid-switch message gap.
 *
 * Both MessagePanel and VoicePanel receive messages/connection/speakers
 * as props and no longer manage their own socket subscription.
 * Doubt beacons, lab check-in, and educator tools are integrated alongside them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Sidebar from '../components/Sidebar.jsx';
import FeatureCard from '../components/FeatureCard.jsx';
import GroupActions from '../features/group-management/GroupActions.jsx';
import MessagePanel from '../features/messaging/MessagePanel.jsx';
import InvitePanel from '../features/qr-joining/InvitePanel.jsx';
import VoicePanel from '../features/voice-messages/VoicePanel.jsx';
import AdminDashboard from '../features/admin-dashboard/AdminDashboard.jsx';
import QrAttendancePanel from '../features/qr-attendance/QrAttendancePanel.jsx';
import { features } from '../utils/features.js';
import { api } from '../services/api.js';
import { socket } from '../services/socket.js';
import {
  cacheGroup, cacheMessage, exportLocalDbRecords, getCachedGroup, getCachedGroupByCode,
  getCachedMessages, getVoiceNote, mergeMessages, updateVoiceNote,
  restoreLocalDbRecords,
} from '../services/localDb.js';
import {
  broadcastPendingVoiceNotes, resetInterruptedVoiceNotes, syncPendingVoiceNotes,
} from '../services/voiceNotes.js';
import { configureBackupDbHooks, createEncryptedBackup, decryptLocalRecord, encryptLocalRecord, readEncryptedLocalRecord, restoreEncryptedBackup, writeEncryptedLocalRecord } from '../services/offlineCrypto.js';

const ACTIVE_GROUP_KEY = 'groundlink-active-group-id';
const GE_AUDIT_KEY = 'groundlink-ge-enterprise-audit';
const GE_DOUBTS_KEY = 'groundlink-ge-doubts';
const GE_DOUBT_OUTBOX_KEY = 'groundlink-ge-doubt-outbox';
const GE_RUBRICS_KEY = 'groundlink-ge-rubrics';
const GE_RUBRIC_OUTBOX_KEY = 'groundlink-ge-rubric-outbox';
const CHECKLIST_STORAGE_KEY = 'groundlink-study-checklist';
const STUDY_MATERIALS_KEY = 'groundlink-study-materials';
const DOUBT_NOTIFICATIONS_KEY = 'groundlink-doubt-notifications';
const QR_NETWORK_NOTICE = 'QR attendance and QR group join only work on the same local/offline network.';
const GE_CATEGORIES = ['DSA & Coding', 'Lab Hardware', 'Fieldwork Checkpoint', 'Mentor / TA Help'];
const vaultInputStyle = { minHeight: 36, padding: '0 9px', border: '1px solid #cbd8ca', borderRadius: 5, background: '#fff', color: '#26382b', font: 'inherit' };
const toolInputStyle = { minHeight: 38, padding: '0 10px', border: '1px solid #ccd8ca', borderRadius: 6, background: '#fff', color: '#29382d', font: 'inherit' };
const toolButtonStyle = { minHeight: 36, padding: '0 12px', border: '1px solid #cbd8ca', borderRadius: 6, background: '#f2f7ef', color: '#315d3c', fontWeight: 800, cursor: 'pointer' };
const GE_RUBRIC_PREVIEW = {
  'DSA & Coding': { rubricRef: 'GE-DSA-CORE-01', module: 'Algorithms & Data Structures', hint: 'Which input constraint rules out a simple approach, and what invariant would your chosen data structure preserve?', promptRule: 'Ask which input constraint rules out a simple approach and what invariant the chosen data structure preserves.', checkpoints: ['State the input constraints and expected complexity.', 'Trace boundary cases before implementing.', 'Test correctness with a small hand-worked example.'], checkpoint: 'State constraints, justify complexity, trace boundary cases, and test correctness.' },
  'Lab Hardware': { rubricRef: 'GE-LAB-HW-01', module: 'Electronics & Instrumentation Lab', hint: 'What measurement would distinguish a wiring fault from a component configured outside its rated range?', promptRule: 'Ask what measurement would distinguish a wiring fault from a component outside its rated range.', checkpoints: ['Identify the component and its rated operating range.', 'Check wiring, polarity, and instrument calibration.', 'Record observations and follow lab safety procedure.'], checkpoint: 'Identify component ratings, verify wiring and calibration, and record observations safely.' },
  'Fieldwork Checkpoint': { rubricRef: 'GE-STEM-FIELD-01', module: 'STEM Field Methods', hint: 'Which observation can you repeat or compare with a second sample to test your current interpretation?', promptRule: 'Ask which observation can be repeated or compared with a second sample to test the interpretation.', checkpoints: ['Record location, time, and observation conditions.', 'Separate measured evidence from interpretation.', 'Repeat or cross-check observations where practical.'], checkpoint: 'Record location and conditions, separate evidence from interpretation, and cross-check observations.' },
  'Mentor / TA Help': { rubricRef: 'GE-MENTOR-SUPPORT-01', module: 'Peer Instruction & Lab Support', hint: 'What is the smallest step that still fails, and what did you expect to happen at that step?', promptRule: 'Ask for the smallest failing step and the student’s expected result before suggesting a solution.', checkpoints: ['Describe the goal and current attempt.', 'Share the smallest reproducible blocker.', 'Explain what has already been tested.'], checkpoint: 'Describe the goal, share a reproducible blocker, and explain what has already been tested.' },
};

function readLocalDoubts() { try { const value = JSON.parse(localStorage.getItem(GE_DOUBTS_KEY) || '[]'); return Array.isArray(value) ? value : []; } catch { return []; } }
function persistLocalDoubts(value) { void writeEncryptedLocalRecord(GE_DOUBTS_KEY, value, 'enterprise-doubts').catch(() => {}); }
function mergeDoubts(current, incoming) {
  const byId = new Map(current.map(item => [item.id, item]));
  for (const item of incoming) {
    const previous = byId.get(item.id);
    if (!previous || Date.parse(item.updatedAt || item.createdAt) >= Date.parse(previous.updatedAt || previous.createdAt)) byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
function loadChecklist(key = CHECKLIST_STORAGE_KEY) { try { const value = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(value) ? value : []; } catch { return []; } }
function loadList(key) { try { const value = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(value) ? value : []; } catch { return []; } }
function loadTimestamp(key) { try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; } }
function isLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1' || host.startsWith('fe80:') || /^(fc|fd)[0-9a-f]*:/i.test(host)) return true;
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 || (parts[0] === 192 && parts[1] === 168) || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 127);
}
function browserIsLocalNetwork() { return globalThis.navigator?.onLine === false || isLocalHost(window.location.hostname); }
function loadStudyMaterials() { try { const value = JSON.parse(localStorage.getItem(STUDY_MATERIALS_KEY) || '[]'); return Array.isArray(value) ? value : []; } catch { return []; } }
function loadDoubtNotifications() { try { const value = JSON.parse(localStorage.getItem(DOUBT_NOTIFICATIONS_KEY) || '{"teacher":[],"student":[]}'); return { teacher: Array.isArray(value.teacher) ? value.teacher : [], student: Array.isArray(value.student) ? value.student : [] }; } catch { return { teacher: [], student: [] }; } }
function saveDoubtNotifications(value) { try { localStorage.setItem(DOUBT_NOTIFICATIONS_KEY, JSON.stringify(value)); } catch { /* Alerts remain available for this session. */ } }
async function broadcastGroupMessage(message) {
  if (!message?.groupCode || typeof BroadcastChannel === 'undefined') return;
  try {
    const channel = new BroadcastChannel('groundlink-group-messages');
    const envelope = await encryptLocalRecord(message, `messages:${message.groupCode}`);
    channel.postMessage({ groupCode: message.groupCode, envelope });
    window.setTimeout(() => channel.close(), 250);
  } catch { /* Local persistence remains available if channels are blocked. */ }
}
function addDoubtNotification(role, notification) {
  const current = loadDoubtNotifications();
  const rows = current[role].filter(item => item.id !== notification.id);
  saveDoubtNotifications({ ...current, [role]: [...rows, notification] });
}
async function playOfflineNotificationTone(count = 1) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return false;
  let context;
  try {
    context = new AudioContextClass();
    if (context.state === 'suspended') await context.resume();
    const compressor = context.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-22, context.currentTime);
    compressor.knee.setValueAtTime(18, context.currentTime);
    compressor.ratio.setValueAtTime(12, context.currentTime);
    compressor.attack.setValueAtTime(0.003, context.currentTime);
    compressor.release.setValueAtTime(0.16, context.currentTime);
    const master = context.createGain();
    master.gain.setValueAtTime(1.8, context.currentTime);
    compressor.connect(master); master.connect(context.destination);
    const notes = [1046.5, 1318.5, 1567.98, 2093];
    const pulse = 0.19;
    const ringGap = 0.22;
    const start = context.currentTime + 0.03;
    for (let ring = 0; ring < Math.min(count, 8); ring += 1) {
      for (let note = 0; note < notes.length; note += 1) {
        const at = start + ring * (notes.length * pulse + ringGap) + note * pulse;
        const oscillator = context.createOscillator();
        const envelope = context.createGain();
        oscillator.type = 'triangle';
        oscillator.frequency.setValueAtTime(notes[note], at);
        envelope.gain.setValueAtTime(0.0001, at);
        envelope.gain.exponentialRampToValueAtTime(0.72, at + 0.012);
        envelope.gain.setValueAtTime(0.72, at + 0.11);
        envelope.gain.exponentialRampToValueAtTime(0.0001, at + pulse - 0.015);
        oscillator.connect(envelope); envelope.connect(compressor);
        oscillator.start(at); oscillator.stop(at + pulse);
      }
    }
    window.setTimeout(() => context.close().catch(() => {}), Math.min(count, 8) * (notes.length * pulse + ringGap) * 1000 + 500);
    return true;
  } catch { if (context) context.close().catch(() => {}); return false; }
}
function decodePdfLiteral(value) {
  return value.replace(/\\(\\|\(|\)|n|r|t|b|f|\r?\n|[0-7]{1,3})/g, (_, escape) => {
    if (escape === 'n') return '\n'; if (escape === 'r') return '\r'; if (escape === 't') return '\t';
    if (escape === 'b') return '\b'; if (escape === 'f') return '\f';
    if (/^[0-7]/.test(escape)) return String.fromCharCode(parseInt(escape, 8));
    return escape === '\r' || escape === '\n' ? '' : escape;
  });
}
function extractPdfStrings(source) {
  const parts = [];
  const literalPattern = /\(((?:\\.|[^\\)])*)\)\s*Tj\b/g;
  let match;
  while ((match = literalPattern.exec(source))) parts.push(decodePdfLiteral(match[1]));
  const arrayPattern = /\[([\s\S]*?)\]\s*TJ\b/g;
  while ((match = arrayPattern.exec(source))) {
    const strings = match[1].matchAll(/\(((?:\\.|[^\\)])*)\)/g);
    for (const item of strings) parts.push(decodePdfLiteral(item[1]));
  }
  const hexPattern = /<([0-9a-f\s]+)>\s*Tj\b/gi;
  while ((match = hexPattern.exec(source))) {
    const hex = match[1].replace(/\s/g, '');
    const bytes = Uint8Array.from(hex.match(/.{1,2}/g) || [], pair => parseInt(pair.padEnd(2, '0'), 16));
    try { parts.push(new TextDecoder(bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8').decode(bytes)); } catch { /* skip unreadable PDF text */ }
  }
  return parts.join(' ');
}
function scanPdfReadableText(source) {
  return (source.match(/[\x20-\x7e]{10,}/g) || [])
    .map(run => run.replace(/\s+/g, ' ').trim())
    .filter(run => /[a-z]{3}/i.test(run) && !/^\/?(?:Type|Length|Filter|FlateDecode|DecodeParms|stream|endstream|endobj|obj|xref|trailer|Catalog|Pages|Page|Font|Resources|Contents)\b/i.test(run))
    .filter(run => run.split(/\s+/).length >= 3)
    .join('\n');
}
function normalizeStudyText(value) {
  return String(value || '')
    .replace(/\b(?:([A-Za-z])\s+){2,}([A-Za-z])\b/g, match => match.replace(/\s+/g, ''))
    .replace(/[\t\f\v ]+/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ ]*\n[ ]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
async function extractPdfText(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const source = new TextDecoder('latin1').decode(bytes);
  const sources = [source, new TextDecoder('utf-8').decode(bytes)];
  if ('DecompressionStream' in globalThis) {
    const streamPattern = /stream\r?\n/g;
    let match;
    while ((match = streamPattern.exec(source))) {
      const objectStart = source.lastIndexOf('obj', match.index);
      const dictionary = source.slice(Math.max(0, objectStart < 0 ? match.index - 5000 : objectStart), match.index);
      if (!dictionary.includes('FlateDecode')) continue;
      const end = source.indexOf('endstream', match.index + match[0].length);
      if (end < 0) continue;
      let startByte = match.index + match[0].length;
      let endByte = end;
      while (endByte > startByte && (bytes[endByte - 1] === 10 || bytes[endByte - 1] === 13)) endByte -= 1;
      try {
        const compressed = new Blob([bytes.slice(startByte, endByte)]).stream().pipeThrough(new DecompressionStream('deflate'));
        const expanded = new Uint8Array(await new Response(compressed).arrayBuffer());
        sources.push(new TextDecoder('latin1').decode(expanded), new TextDecoder('utf-8').decode(expanded));
      } catch { /* scanned or unsupported PDF streams fall back to readable text runs */ }
    }
  }
  const operatorText = [...new Set(sources.map(extractPdfStrings).map(text => text.trim()).filter(Boolean))].join(' ').replace(/\s+/g, ' ').trim();
  if (operatorText.length >= 40) return normalizeStudyText(operatorText);
  const scannedText = [...new Set(sources.map(scanPdfReadableText).map(text => text.trim()).filter(Boolean))].join('\n');
  return normalizeStudyText([operatorText, scannedText].filter(Boolean).join('\n').slice(0, 200000));
}
function syncLabel(status) { return status === 'QUEUED_OFFLINE_GE_SYNC' ? 'Waiting offline' : status === 'LOCAL_DEMO' ? 'Sample' : status === 'SYNCED_GE_CLOUD' ? 'Synced' : 'Local'; }
function roleLabel(role) { return role === 'TA / Lab Mentor' ? 'Teacher' : role === 'Faculty / Dean Admin' ? 'Dean' : role; }

export default function App() {
  const initialParams = new URLSearchParams(window.location.search);
  const initialCode = initialParams.get('join');
  const initialAttendanceCode = initialParams.get('attendance');
  const [active, setActive] = useState(() => {
    if (initialCode) return 'messaging';
    if (initialAttendanceCode) return 'lab-console';
    try {
      const savedTab = window.localStorage.getItem('groundlink-active-tab') || 'messaging';
      if (savedTab === 'offline-directions') return 'rubric-vault';
      if (['voice-messages', 'qr-joining', 'group-management'].includes(savedTab)) return 'messaging';
      if (['student-tools', 'qr-attendance', 'admin-dashboard'].includes(savedTab)) return 'lab-console';
      if (savedTab === 'emergency-sos') return 'ge-portal';
      return savedTab;
    } catch {
      return 'messaging';
    }
  });
  const [group, setGroup]             = useState(null);
  const [messages, setMessages]       = useState([]);
  const [members, setMembers]         = useState([]);
  const [connection, setConnection]   = useState(socket.connected);
  const [speakers, setSpeakers]       = useState([]);
  const [membersOnline, setMembersOnline] = useState(0);
  const [health, setHealth]           = useState(false);
  const [isLocalNetwork, setIsLocalNetwork] = useState(browserIsLocalNetwork);
  const [enterpriseRole, setEnterpriseRole] = useState(() => { try { return localStorage.getItem('groundlink-ge-role') || 'Student'; } catch { return 'Student'; } });
  const [rubricPreviewCategory, setRubricPreviewCategory] = useState('DSA & Coding');
  const [rubricDoubt, setRubricDoubt] = useState('');
  const [rubrics, setRubrics] = useState(() => {
    try { return { ...GE_RUBRIC_PREVIEW, ...JSON.parse(localStorage.getItem(GE_RUBRICS_KEY) || '{}') }; } catch { return GE_RUBRIC_PREVIEW; }
  });
  const [rubricEditor, setRubricEditor] = useState({ rubricRef: GE_RUBRIC_PREVIEW['DSA & Coding'].rubricRef, module: GE_RUBRIC_PREVIEW['DSA & Coding'].module, checkpoint: '', promptRule: GE_RUBRIC_PREVIEW['DSA & Coding'].promptRule, checkpointIndex: 'new' });
  const [rubricVaultCategory, setRubricVaultCategory] = useState('DSA & Coding');
  const [rubricSaveMessage, setRubricSaveMessage] = useState('');
  const [studyMaterials, setStudyMaterials] = useState(loadStudyMaterials);
  const notificationPlayback = useRef(false);
  const [studyMaterialSelection, setStudyMaterialSelection] = useState('all');
  const [studyNotesDraft, setStudyNotesDraft] = useState('');
  const [studyQuestion, setStudyQuestion] = useState('');
  const [studyAnswer, setStudyAnswer] = useState(null);
  const [studyMaterialMessage, setStudyMaterialMessage] = useState('');
  const [studyFileBusy, setStudyFileBusy] = useState(false);
  const [personalChecklist, setPersonalChecklist] = useState(loadChecklist);
  const [personalChecklistInput, setPersonalChecklistInput] = useState('');
  const [groupWorkspaceState, setGroupWorkspaceState] = useState({ key: '', checklist: [], polls: [], checklistUpdatedAt: 0, pollsUpdatedAt: 0 });
  const [groupChecklistInput, setGroupChecklistInput] = useState('');
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState(['', '']);
  const [sampleDataMessage, setSampleDataMessage] = useState('');
  const [doubts, setDoubts] = useState(readLocalDoubts);
  const [teacherDrafts, setTeacherDrafts] = useState({});
  const [enterpriseAudit, setEnterpriseAudit] = useState(() => { try { const value = JSON.parse(localStorage.getItem(GE_AUDIT_KEY) || '[]'); return Array.isArray(value) ? value : []; } catch { return []; } });
  const [enterpriseStatus, setEnterpriseStatus] = useState({ connector: 'Gemini Enterprise (Google Cloud) • Offline Grounded Mode', syncStatus: 'QUEUED_OFFLINE_GE_SYNC', queued: 0 });
  const [cohortSummary, setCohortSummary] = useState([]);
  const [mobileNav, setMobileNav]     = useState(false);
  const [joinError, setJoinError]     = useState('');
  const [integrityWarning, setIntegrityWarning] = useState('');
  const [backupStatus, setBackupStatus] = useState('');
  useEffect(() => { configureBackupDbHooks({ export: exportLocalDbRecords, restore: restoreLocalDbRecords }); }, []);
  useEffect(() => { const handler = event => setIntegrityWarning(event.detail || 'Local data integrity could not be verified.'); window.addEventListener('groundlink-integrity-warning', handler); return () => window.removeEventListener('groundlink-integrity-warning', handler); }, []);
  async function exportBackup() {
    const passphrase = window.prompt('Choose a backup passphrase (8 or more characters). You will need it to restore this backup:');
    if (!passphrase) return;
    try { const backup = await createEncryptedBackup(passphrase); const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'groundlink-encrypted-backup.json'; link.click(); URL.revokeObjectURL(url); setBackupStatus('Encrypted backup exported. Keep your passphrase safe.'); }
    catch (error) { setBackupStatus(error.message || 'Backup export failed.'); }
  }
  async function importBackup(event) {
    const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
    const passphrase = window.prompt('Enter the backup passphrase:'); if (!passphrase) return;
    try { await restoreEncryptedBackup(JSON.parse(await file.text()), passphrase); setBackupStatus('Backup restored. Reload GroundLink Edu to load the restored data.'); }
    catch (error) { setBackupStatus(error.message || 'Backup restore failed.'); }
  }
  const [currentUser, setCurrentUser] = useState(() => {
    const guestName = `Guest ${Math.floor(10 + Math.random() * 89)}`;
    try {
      return window.localStorage.getItem('groundlink-display-name') ||
        window.sessionStorage.getItem('groundlink-name') || guestName;
    } catch { return guestName; }
  });
  useEffect(() => {
    let active = true;
    Promise.all([
      readEncryptedLocalRecord(GE_DOUBTS_KEY, [], 'enterprise-doubts'),
      readEncryptedLocalRecord(STUDY_MATERIALS_KEY, [], 'study-materials'),
      readEncryptedLocalRecord(GE_AUDIT_KEY, [], 'enterprise-audit'),
      readEncryptedLocalRecord(CHECKLIST_STORAGE_KEY, [], 'personal-checklist'),
    ]).then(([savedDoubts, savedMaterials, savedAudit, savedPersonalTasks]) => {
      if (!active) return;
      if (Array.isArray(savedDoubts)) setDoubts(current => mergeDoubts(current, savedDoubts));
      if (Array.isArray(savedMaterials)) setStudyMaterials(current => current.length ? current : savedMaterials);
      if (Array.isArray(savedAudit)) setEnterpriseAudit(current => current.length ? current : savedAudit);
      if (Array.isArray(savedPersonalTasks)) setPersonalChecklist(current => current.length ? current : savedPersonalTasks);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const userName = useRef(currentUser);
  const joinedRef = useRef(false);
  const applyGroupWorkspaceRef = useRef(null);

  useEffect(() => {
    const updateNetwork = () => setIsLocalNetwork(browserIsLocalNetwork());
    window.addEventListener('online', updateNetwork);
    window.addEventListener('offline', updateNetwork);
    updateNetwork();
    return () => {
      window.removeEventListener('online', updateNetwork);
      window.removeEventListener('offline', updateNetwork);
    };
  }, []);

  useEffect(() => {
    try { localStorage.setItem('groundlink-ge-role', enterpriseRole); } catch { /* local role is a convenience; server RBAC remains authoritative */ }
    const privileged = enterpriseRole !== 'Student';
    let mounted = true;
    async function refreshEnterprise() {
      try {
        const status = await api('/enterprise/status');
        const pending = (() => { try { return JSON.parse(localStorage.getItem('groundlink-ge-sync-queue') || '[]'); } catch { return []; } })();
        if (mounted) setEnterpriseStatus({ ...status, queued: (status.queued || 0) + pending.length });
        if (pending.length) {
          const remaining = [];
          for (const item of pending) {
            try {
              if (item.type === 'resolve') await api(`/emergency-sos/${encodeURIComponent(item.groupCode)}/${encodeURIComponent(item.alertId)}/resolve`, { method: 'POST', headers: { 'X-Enterprise-Role': item.actorRole }, body: JSON.stringify({ actor: currentUser }) });
            } catch { remaining.push(item); }
          }
          localStorage.setItem('groundlink-ge-sync-queue', JSON.stringify(remaining));
        }
      } catch { /* display local grounded mode */ }
      try {
        const outbox = await readEncryptedLocalRecord(GE_DOUBT_OUTBOX_KEY, [], 'doubt-outbox');
        const remaining = [];
        const synced = [];
        for (const action of outbox) {
          try {
            const headers = { 'X-Enterprise-Role': action.role, 'X-Enterprise-Actor': action.actor };
            const path = action.type === 'submit' ? '/enterprise/doubts' : `/enterprise/doubts/${encodeURIComponent(action.doubt.id)}/${action.type === 'answer' ? 'answer' : 'resolve'}`;
            const body = action.type === 'submit' ? action.doubt : action.type === 'answer' ? { teacherAnswer: action.teacherAnswer } : {};
            const saved = await api(path, { method: 'POST', headers, body: JSON.stringify(body) });
            synced.push(saved);
          } catch { remaining.push(action); }
        }
        await writeEncryptedLocalRecord(GE_DOUBT_OUTBOX_KEY, remaining, 'doubt-outbox');
        const remote = await api('/enterprise/doubts', { headers: { 'X-Enterprise-Role': enterpriseRole, 'X-Enterprise-Actor': currentUser } });
        if (mounted) setDoubts(current => {
          const merged = mergeDoubts(current, [...synced, ...remote]);
          persistLocalDoubts(merged);
          return merged;
        });
      } catch { /* local doubt queue is the offline source of truth */ }
      try {
        const rubricQueue = await readEncryptedLocalRecord(GE_RUBRIC_OUTBOX_KEY, [], 'rubric-outbox');
        const unsynced = [];
        for (const item of rubricQueue) {
          try {
            const saved = await api('/enterprise/rubrics', { method: 'PUT', headers: { 'X-Enterprise-Role': item.role, 'X-Enterprise-Actor': item.actor }, body: JSON.stringify(item.rubric) });
            item.rubric = saved;
          } catch { unsynced.push(item); }
        }
        await writeEncryptedLocalRecord(GE_RUBRIC_OUTBOX_KEY, unsynced, 'rubric-outbox');
        const remote = await api('/enterprise/rubrics');
        const local = (() => { try { return JSON.parse(localStorage.getItem(GE_RUBRICS_KEY) || '{}'); } catch { return {}; } })();
        const merged = { ...GE_RUBRIC_PREVIEW, ...Object.fromEntries(remote.map(item => [item.category, item])) };
        for (const [category, rubric] of Object.entries(local)) {
          const remoteRubric = merged[category];
          if (!remoteRubric || Date.parse(rubric.updatedAt || 0) > Date.parse(remoteRubric.updatedAt || 0)) merged[category] = rubric;
        }
        if (mounted) setRubrics(merged);
        try { localStorage.setItem(GE_RUBRICS_KEY, JSON.stringify(merged)); } catch { /* built-in data remains available in memory */ }
      } catch { /* Local rubric vault remains usable without the backend. */ }
      if (privileged) {
        try {
          const rows = await api('/enterprise/audit', { headers: { 'X-Enterprise-Role': enterpriseRole } });
          if (mounted) {
            const local = await readEncryptedLocalRecord(GE_AUDIT_KEY, [], 'enterprise-audit');
            const combined = [...rows, ...local].filter((row, index, all) => all.findIndex(other =>
              (row.hash && other.hash && other.hash === row.hash) ||
              (row.details?.doubtId && other.details?.doubtId === row.details.doubtId && other.action === row.action && other.actor === row.actor)
            ) === index).slice(0, 100);
            setEnterpriseAudit(combined);
            void writeEncryptedLocalRecord(GE_AUDIT_KEY, combined, 'enterprise-audit').catch(() => {});
          }
        } catch { /* local audit cache remains available offline */ }
      }
      const counts = new Map();
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i);
          if (!key?.startsWith('groundlink-sos:alerts:')) continue;
          const cached = JSON.parse(localStorage.getItem(key) || '[]');
          for (const alert of Array.isArray(cached) ? cached : []) {
            const tag = alert.subjectTag || alert.beaconType || alert.category || 'Uncategorized';
            const item = counts.get(tag) || { tag, open: 0, resolved: 0 };
            item[alert.status === 'resolved' ? 'resolved' : 'open'] += 1;
            counts.set(tag, item);
          }
        }
      } catch { /* malformed local cache does not block governance view */ }
      if (mounted) setCohortSummary([...counts.values()]);
    }
    const onLocalAudit = event => {
      const row = event.detail;
      if (!row) return;
      setEnterpriseAudit(current => {
        const next = [row, ...current].slice(0, 100);
        void writeEncryptedLocalRecord(GE_AUDIT_KEY, next, 'enterprise-audit').catch(() => {});
        return next;
      });
    };
    window.addEventListener('groundlink:enterprise-audit', onLocalAudit);
    refreshEnterprise();
    const timer = window.setInterval(refreshEnterprise, 5000);
    return () => { mounted = false; window.clearInterval(timer); window.removeEventListener('groundlink:enterprise-audit', onLocalAudit); };
  }, [enterpriseRole, currentUser]);

  const updateUserName = useCallback(nextName => {
    const cleaned = String(nextName || '').trim().slice(0, 32);
    if (!cleaned) return;
    userName.current = cleaned;
    setCurrentUser(cleaned);
    try {
      window.localStorage.setItem('groundlink-display-name', cleaned);
      window.sessionStorage.setItem('groundlink-name', cleaned);
    } catch { /* Storage may be disabled. */ }
    if (group?.code && socket.connected) {
      try {
        socket.emit('group:join', { code: group.code, name: cleaned }, result => {
          if (result?.ok && result.member?.name) {
            userName.current = result.member.name;
            setCurrentUser(result.member.name);
            try { window.sessionStorage.setItem('groundlink-name', result.member.name); } catch { /* ignore */ }
          }
        });
      } catch { /* A local display name still works while offline. */ }
    }
  }, [group?.code]);

  // ── Persist / restore active group ───────────────────────────────
  const setActiveGroup = useCallback(nextGroup => {
    setGroup(nextGroup);
    cacheGroup(nextGroup).catch(() => {});
    setMessages([]);   // clear stale messages when group changes
    setMembers([]);
    setSpeakers([]);
    try {
      if (nextGroup?.id) window.localStorage.setItem(ACTIVE_GROUP_KEY, nextGroup.id);
      else window.localStorage.removeItem(ACTIVE_GROUP_KEY);
    } catch { /* ignore */ }
  }, []);

  // ── Health check + group restore on mount ────────────────────────
  useEffect(() => {
    let mounted = true;
    api('/health')
      .then(() => { if (mounted) setHealth(true); })
      .catch(() => { if (mounted) setHealth(false); });

    let savedGroupId = null;
    try { savedGroupId = window.localStorage.getItem(ACTIVE_GROUP_KEY); }
    catch { /* ignore */ }

    const restoreOnline = initialCode
      ? (isLocalNetwork ? api(`/groups/${encodeURIComponent(initialCode)}/join`, { method: 'POST', body: JSON.stringify({}) }) : Promise.resolve(null))
      : savedGroupId ? api(`/groups/id/${encodeURIComponent(savedGroupId)}`) : Promise.resolve(null);
    const restore = restoreOnline.catch(async () => initialCode
      ? (isLocalNetwork ? getCachedGroupByCode(initialCode) : null)
      : getCachedGroup(savedGroupId));

    restore.then(restoredGroup => {
      if (initialCode && !isLocalNetwork) { setJoinError(QR_NETWORK_NOTICE); return; }
      if (mounted && restoredGroup) setActiveGroup(restoredGroup);
    }).catch(() => {});
    return () => { mounted = false; };
  }, [initialCode, setActiveGroup, isLocalNetwork]);

  // ── Single socket subscription — lives as long as group is active ─
  // This runs once per group.code change, not per tab switch.
  // Both MessagePanel and VoicePanel read from the shared state below.
  useEffect(() => {
    if (!group) return;
    let mounted = true;
    let localMessageChannel;
    joinedRef.current = false;

    function onQueueChange(message) {
      if (!mounted) return;
      setMessages(current => mergeMessages(current, [message]));
      cacheMessage(message).catch(() => {});
    }

    async function syncAndPublish() {
      await syncPendingVoiceNotes(group.code, onQueueChange);
      if (joinedRef.current) await broadcastPendingVoiceNotes(group.code, onQueueChange);
    }

    async function join() {
      // Load cached messages immediately (offline-first).
      try {
        const cached = await getCachedMessages(group.code);
        if (mounted) setMessages(cached);
        if (group.localOnly) {
          if (socket.connected) socket.disconnect();
          if (mounted) setConnection(false);
          return;
        }
        // Fetch authoritative history.
        const history = await api(`/groups/${group.code}/messages`);
        if (mounted) {
          const hydratedHistory = history.map(message => message.type === 'voice'
            ? { ...message, status: 'synced' }
            : message);
          setMessages(current => mergeMessages(current, hydratedHistory));
          await Promise.all(hydratedHistory.map(async message => {
            cacheMessage(message).catch(() => {});
            const clientMessageId = message.clientMessageId || message.clientId;
            if (message.type === 'voice' && clientMessageId) {
              const localNote = await getVoiceNote(clientMessageId).catch(() => null);
              if (localNote && localNote.status !== 'synced') {
                await updateVoiceNote(clientMessageId, { ...message, status: 'synced', broadcastPending: true }).catch(() => {});
              }
            }
          }));
        }
      } catch { /* Cached messages and voice blobs remain available offline. */ }

      socket.connect();
      if (socket.connected) joinSocketGroup();
    }

    function joinSocketGroup() {
      if (!socket.connected) return;
      try {
        socket.emit('group:join', { code: group.code, name: userName.current }, result => {
          if (!mounted) return;
          if (result?.ok) {
            joinedRef.current = true;
            setConnection(true);
            setJoinError('');
            sessionStorage.setItem('groundlink-name', result.member.name);
            userName.current = result.member.name;
            setCurrentUser(result.member.name);
            if (result.workspace) {
              const defaultId = encodeURIComponent('default-group');
              let importedTo = '';
              try { importedTo = localStorage.getItem('groundlink-default-workspace-migrated-to') || ''; } catch { /* use server workspace when storage is unavailable */ }
              const scope = `group:${defaultId}`;
              void Promise.all([readEncryptedLocalRecord(`groundlink-study-checklist:group:${defaultId}`, [], scope), readEncryptedLocalRecord(`groundlink-group-polls:${defaultId}`, [], scope)]).then(([defaultChecklist, defaultPolls]) => {
                if (!mounted) return;
                if (!importedTo && (defaultChecklist.length || defaultPolls.length)) {
                  const workspace = {
                    ...result.workspace, key: groupChecklistKey, groupCode: group.code,
                    checklist: [...(result.workspace.checklist || []), ...defaultChecklist.filter(item => !(result.workspace.checklist || []).some(existing => existing.id === item.id))],
                    polls: [...(result.workspace.polls || []), ...defaultPolls.filter(item => !(result.workspace.polls || []).some(existing => existing.id === item.id))],
                    checklistUpdatedAt: Math.max(Number(result.workspace.checklistUpdatedAt) || 0, loadTimestamp(`groundlink-group-checklist-updated:${defaultId}`), Date.now()),
                    pollsUpdatedAt: Math.max(Number(result.workspace.pollsUpdatedAt) || 0, loadTimestamp(`groundlink-group-polls-updated:${defaultId}`), Date.now()),
                  };
                  setGroupWorkspaceState(workspace); persistGroupWorkspace(workspace);
                  try { localStorage.setItem('groundlink-default-workspace-migrated-to', group.code); } catch { /* keep the in-memory merge */ }
                  publishGroupWorkspace(workspace);
                } else applyGroupWorkspaceRef.current?.({ ...result.workspace, key: groupChecklistKey, groupCode: group.code });
              }).catch(() => applyGroupWorkspaceRef.current?.({ ...result.workspace, key: groupChecklistKey, groupCode: group.code }));
            }
            syncAndPublish();
          } else {
            setConnection(false);
            setJoinError(result?.error || 'Unable to join group');
          }
        });
      } catch { /* Socket access is optional; local voice notes remain usable. */ }
    }

    const onMessage = message => {
      if (message.groupCode !== group.code) return;
      const deliveredMessage = message.type === 'voice' ? { ...message, status: 'synced' } : message;
      setMessages(current => mergeMessages(current, [deliveredMessage]));
      const clientMessageId = message.clientMessageId || message.clientId;
      if (clientMessageId) {
        updateVoiceNote(clientMessageId, { ...deliveredMessage, status: 'synced', broadcastPending: false }).catch(() => {});
      }
      cacheMessage(deliveredMessage).catch(() => {});
    };

    const onFileShared = message => {
      if (message.groupCode !== group.code) return;
      setMessages(current => mergeMessages(current, [message]));
      cacheMessage(message).catch(() => {});
    };

    const onGroupWorkspace = workspace => {
      if (workspace.groupCode === group.code) applyGroupWorkspaceRef.current?.(workspace);
    };
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        localMessageChannel = new BroadcastChannel('groundlink-group-messages');
        localMessageChannel.onmessage = event => {
          const incoming = event.data;
          if (!mounted || incoming?.groupCode !== group.code || (!incoming.message && !incoming.envelope)) return;
          void (incoming.envelope ? decryptLocalRecord(incoming.envelope, `messages:${group.code}`) : Promise.resolve(incoming.message)).then(message => {
            if (!mounted || !message) return;
            setMessages(current => mergeMessages(current, [message]));
            cacheMessage(message).catch(() => {});
          }).catch(() => {});
        };
      }
    } catch { /* Socket and local storage remain available. */ }

    const onMemberUpdate = list => {
      if (!mounted) return;
      setMembers(list);
      setMembersOnline(list.length);
    };

    const onConnect    = () => { if (mounted) { setConnection(false); if (!group.localOnly) joinSocketGroup(); } };
    const onDisconnect = () => { joinedRef.current = false; if (mounted) setConnection(false); };
    const onConnectError = () => { if (mounted) setConnection(false); };
    const onOnline = () => { syncAndPublish(); };
    const onOffline = () => { resetInterruptedVoiceNotes(group.code, onQueueChange); };
    const onFocus = () => { if (document.visibilityState === 'visible') syncAndPublish(); };
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') syncAndPublish(); };

    const onSpeaking = ({ socketId, name: speakerName, speaking }) => {
      if (!mounted) return;
      setSpeakers(prev => {
        const without = prev.filter(s => s.socketId !== socketId);
        return speaking
          ? [...without, { socketId, name: speakerName, speaking: true }]
          : without;
      });
    };

    socket.on('message:new',    onMessage);
    socket.on('file:shared', onFileShared);
    socket.on('group:workspace:updated', onGroupWorkspace);
    socket.on('members:update', onMemberUpdate);
    socket.on('connect',        onConnect);
    socket.on('disconnect',     onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.on('voice:speaking', onSpeaking);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    syncAndPublish();

    join();

    return () => {
      mounted = false;
      socket.off('message:new',    onMessage);
      socket.off('file:shared', onFileShared);
      socket.off('group:workspace:updated', onGroupWorkspace);
      socket.off('members:update', onMemberUpdate);
      socket.off('connect',        onConnect);
      socket.off('disconnect',     onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off('voice:speaking', onSpeaking);
      localMessageChannel?.close();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      joinedRef.current = false;
    };
  }, [group]);

  useEffect(() => {
    if (group) return;
    let mounted = true;
    const defaultChecklistKey = `groundlink-study-checklist:group:${encodeURIComponent('default-group')}`;
    const joinDefault = () => {
      if (!socket.connected) return;
      socket.emit('group:join', { code: 'DEFAULT-GROUP', name: userName.current }, result => {
        if (!mounted || !result?.ok) return;
        joinedRef.current = true;
        const workspace = result.workspace || { checklist: [], polls: [], checklistUpdatedAt: 0, pollsUpdatedAt: 0 };
        applyGroupWorkspaceRef.current?.({ ...workspace, key: defaultChecklistKey, groupCode: 'DEFAULT-GROUP' });
      });
    };
    const onWorkspace = workspace => {
      if (mounted && workspace.groupCode === 'DEFAULT-GROUP') applyGroupWorkspaceRef.current?.({ ...workspace, key: defaultChecklistKey });
    };
    socket.on('connect', joinDefault);
    socket.on('group:workspace:updated', onWorkspace);
    socket.connect();
    if (socket.connected) joinDefault();
    return () => {
      mounted = false;
      socket.off('connect', joinDefault);
      socket.off('group:workspace:updated', onWorkspace);
      joinedRef.current = false;
    };
  }, [group]);

  // ── Optimistic append for voice messages sent from this client ───
  const onVoiceSent = useCallback(message => {
    if (message?.groupCode === group?.code) {
      setMessages(current => mergeMessages(current, [message]));
      cacheMessage(message).catch(() => {});
      broadcastGroupMessage(message);
      if (message.status === 'synced' && message.broadcastPending && joinedRef.current) {
        broadcastPendingVoiceNotes(group.code, updated => {
          setMessages(current => mergeMessages(current, [updated]));
          cacheMessage(updated).catch(() => {});
        });
      }
    }
  }, [group]);

  const onFileCreated = useCallback(file => {
    setMessages(current => mergeMessages(current, [file]));
    cacheMessage(file).catch(() => {});
    broadcastGroupMessage(file);
  }, [group?.code]);

  // ── Sidebar navigation ───────────────────────────────────────────
  const chosenFeature = useMemo(
    () => features.find(item => item.id === active) || features[0],
    [active]
  );

  async function playRoleNotifications(role = enterpriseRole) {
    if (notificationPlayback.current || !['Student', 'TA / Lab Mentor'].includes(role)) return;
    const queue = loadDoubtNotifications();
    const key = role === 'Student' ? 'student' : 'teacher';
    const pending = queue[key].filter(item => !item.heard && (key !== 'student' || item.studentName === currentUser));
    if (!pending.length) return;
    notificationPlayback.current = true;
    try {
      if (await playOfflineNotificationTone(pending.length)) {
        const ids = new Set(pending.map(item => item.id));
        saveDoubtNotifications({ ...queue, [key]: queue[key].map(item => ids.has(item.id) ? { ...item, heard: true, heardAt: new Date().toISOString() } : item) });
      }
    } finally { notificationPlayback.current = false; }
  }

  useEffect(() => {
    if (active === 'ge-portal') playRoleNotifications(enterpriseRole);
  }, [active, enterpriseRole, currentUser]);

  function selectFeature(id) {
    setActive(id);
    setMobileNav(false);
    try { window.localStorage.setItem('groundlink-active-tab', id); } catch {}
  }

  function logLocalEnterpriseAudit(action, { rubricRef = '', syncStatus = 'QUEUED_OFFLINE_GE_SYNC', details = {} } = {}) {
    window.dispatchEvent(new CustomEvent('groundlink:enterprise-audit', { detail: { timestamp: new Date().toISOString(), actor: currentUser, role: enterpriseRole, action, rubricRef, syncStatus, details } }));
  }

  async function queueDoubtAction(action) {
    try {
      const queued = await readEncryptedLocalRecord(GE_DOUBT_OUTBOX_KEY, [], 'doubt-outbox');
      await writeEncryptedLocalRecord(GE_DOUBT_OUTBOX_KEY, [...queued, action], 'doubt-outbox');
    } catch { /* Local doubt state remains saved even if the outbox is unavailable. */ }
  }

  async function submitDoubtToTeacher(event) {
    event.preventDefault();
    const text = rubricDoubt.trim();
    if (!text || enterpriseRole !== 'Student') return;
    const now = new Date().toISOString();
    const id = `doubt-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}`;
    const doubt = { id, studentName: currentUser, category: rubricPreviewCategory, doubtText: text, groundedHint: selectedRubric.hint, rubricRef: selectedRubric.rubricRef, rubricCheckpoint: selectedRubric.checkpoints?.[0] || selectedRubric.checkpoint, rubricCheckpoints: selectedRubric.checkpoints, rubricModule: selectedRubric.module, rubricPromptRule: selectedRubric.promptRule, status: 'open', teacherAnswer: '', teacherName: '', createdAt: now, updatedAt: now, syncStatus: 'QUEUED_OFFLINE_GE_SYNC' };
    addDoubtNotification('teacher', { id, doubtId: id, studentName: currentUser, createdAt: now, heard: false });
    setDoubts(current => { const next = mergeDoubts(current, [doubt]); persistLocalDoubts(next); return next; });
    logLocalEnterpriseAudit('GE_RUBRIC_HINT_LOOKUP', { rubricRef: doubt.rubricRef, details: { category: doubt.category, doubtId: id } });
    logLocalEnterpriseAudit('DOUBT_SUBMITTED', { rubricRef: doubt.rubricRef, details: { category: doubt.category, doubtId: id } });
    setRubricDoubt('');
    const action = { type: 'submit', doubt, actor: currentUser, role: 'Student' };
    try {
      const saved = await api('/enterprise/doubts', { method: 'POST', headers: { 'X-Enterprise-Role': 'Student', 'X-Enterprise-Actor': currentUser }, body: JSON.stringify(doubt) });
      setDoubts(current => { const next = mergeDoubts(current, [saved]); persistLocalDoubts(next); return next; });
    } catch { queueDoubtAction(action); }
  }

  async function answerAndResolveDoubt(doubt, answer) {
    if (enterpriseRole === 'Student') return;
    const teacherAnswer = String(answer || '').trim();
    const updated = { ...doubt, teacherAnswer, teacherName: currentUser, status: 'resolved', updatedAt: new Date().toISOString(), syncStatus: 'QUEUED_OFFLINE_GE_SYNC' };
    if (teacherAnswer) addDoubtNotification('student', { id: `${doubt.id}:${updated.updatedAt}`, doubtId: doubt.id, studentName: doubt.studentName, createdAt: updated.updatedAt, heard: false });
    setDoubts(current => { const next = mergeDoubts(current, [updated]); persistLocalDoubts(next); return next; });
    if (teacherAnswer) logLocalEnterpriseAudit('DOUBT_ANSWERED_BY_TEACHER', { rubricRef: doubt.rubricRef, details: { category: doubt.category, doubtId: doubt.id, studentName: doubt.studentName } });
    logLocalEnterpriseAudit('DOUBT_RESOLVED_BY_TEACHER', { rubricRef: doubt.rubricRef, details: { category: doubt.category, doubtId: doubt.id, studentName: doubt.studentName } });
    const action = teacherAnswer
      ? { type: 'answer', doubt: updated, teacherAnswer, actor: currentUser, role: enterpriseRole }
      : { type: 'resolve', doubt: updated, actor: currentUser, role: enterpriseRole };
    try {
      const endpoint = teacherAnswer ? 'answer' : 'resolve';
      const saved = await api(`/enterprise/doubts/${encodeURIComponent(doubt.id)}/${endpoint}`, { method: 'POST', headers: { 'X-Enterprise-Role': enterpriseRole, 'X-Enterprise-Actor': currentUser }, body: JSON.stringify(teacherAnswer ? { teacherAnswer } : {}) });
      setDoubts(current => { const next = mergeDoubts(current, [saved]); persistLocalDoubts(next); return next; });
      setTeacherDrafts(current => ({ ...current, [doubt.id]: '' }));
    } catch { queueDoubtAction(action); }
  }

  function changeVaultCategory(category) {
    setRubricVaultCategory(category);
    const rubric = rubrics[category] || GE_RUBRIC_PREVIEW[category];
    setRubricEditor({ rubricRef: rubric.rubricRef, module: rubric.module, promptRule: rubric.promptRule || rubric.hint, checkpoint: '', checkpointIndex: 'new' });
    setRubricSaveMessage('');
  }

  async function saveRubricCheckpoint(event) {
    event.preventDefault();
    if (enterpriseRole === 'Student') return;
    const current = rubrics[rubricVaultCategory] || GE_RUBRIC_PREVIEW[rubricVaultCategory];
    const checkpoint = rubricEditor.checkpoint.trim();
    if (!checkpoint) { setRubricSaveMessage('Enter a rubric checkpoint before saving.'); return; }
    const checkpoints = [...(current.checkpoints || [])];
    if (rubricEditor.checkpointIndex === 'new') checkpoints.push(checkpoint);
    else checkpoints[Number(rubricEditor.checkpointIndex)] = checkpoint;
    const rubric = { category: rubricVaultCategory, rubricRef: rubricEditor.rubricRef.trim() || current.rubricRef, module: rubricEditor.module.trim() || current.module, checkpoints, promptRule: rubricEditor.promptRule.trim() || current.promptRule || current.hint, hint: rubricEditor.promptRule.trim() || current.hint, updatedAt: new Date().toISOString() };
    const next = { ...rubrics, [rubricVaultCategory]: rubric };
    setRubrics(next);
    try { localStorage.setItem(GE_RUBRICS_KEY, JSON.stringify(next)); } catch { /* in-memory update still grounds this session */ }
    logLocalEnterpriseAudit('GE_RUBRIC_CHECKPOINT_UPDATED', { rubricRef: rubric.rubricRef, details: { category: rubricVaultCategory, module: rubric.module } });
    try {
      const saved = await api('/enterprise/rubrics', { method: 'PUT', headers: { 'X-Enterprise-Role': enterpriseRole, 'X-Enterprise-Actor': currentUser }, body: JSON.stringify(rubric) });
      const synced = { ...next, [rubricVaultCategory]: saved };
      setRubrics(synced);
      localStorage.setItem(GE_RUBRICS_KEY, JSON.stringify(synced));
      setRubricSaveMessage('Rubric checkpoint saved to the local vault and backend.');
    } catch {
      try {
        const queue = await readEncryptedLocalRecord(GE_RUBRIC_OUTBOX_KEY, [], 'rubric-outbox');
        await writeEncryptedLocalRecord(GE_RUBRIC_OUTBOX_KEY, [...queue, { rubric, actor: currentUser, role: enterpriseRole }], 'rubric-outbox');
      } catch { /* The current in-memory and local rubric copy remains active. */ }
      setRubricSaveMessage('Saved offline. This checkpoint will sync to the backend when it is reachable.');
    }
  }

  function storeStudyMaterials(next) {
    setStudyMaterials(next);
    void writeEncryptedLocalRecord(STUDY_MATERIALS_KEY, next, 'study-materials').then(() => setStudyMaterialMessage('Saved encrypted on this device.')).catch(() => setStudyMaterialMessage('Saved for this session, but device storage is full.'));
  }
  async function uploadStudyMaterial(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const extension = file.name.split('.').pop()?.toLowerCase();
    if (!['pdf', 'txt', 'md', 'csv'].includes(extension)) { setStudyMaterialMessage('Choose a PDF, TXT, MD, or CSV file.'); return; }
    if (file.size > 400 * 1024) { setStudyMaterialMessage('Choose a file under 400 KB to save it offline.'); return; }
    setStudyFileBusy(true);
    setStudyMaterialMessage('Reading file on this device…');
    try {
      const text = extension === 'pdf' ? await extractPdfText(file) : (await file.text()).slice(0, 200000);
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Could not save this file.'));
        reader.readAsDataURL(file);
      });
      const item = { id: `material-${globalThis.crypto?.randomUUID?.() || Date.now()}`, name: file.name, type: extension, size: file.size, rawText: text.slice(0, 200000), text: normalizeStudyText(text).slice(0, 200000), dataUrl, createdAt: new Date().toISOString(), note: '' };
      const next = [item, ...studyMaterials];
      if (JSON.stringify(next).length > 3_700_000) { setStudyMaterialMessage('Device storage is full. Remove an older file first.'); return; }
      storeStudyMaterials(next);
      setStudyMaterialSelection(item.id);
    } catch (error) {
      setStudyMaterialMessage(error.message || 'Could not read this file.');
    } finally { setStudyFileBusy(false); }
  }
  function saveStudyNotes(event) {
    event.preventDefault();
    const text = studyNotesDraft.trim();
    if (!text) return;
    const item = { id: `notes-${globalThis.crypto?.randomUUID?.() || Date.now()}`, name: 'Pasted Study Notes', type: 'txt', size: text.length, rawText: text.slice(0, 200000), text: normalizeStudyText(text).slice(0, 200000), createdAt: new Date().toISOString(), note: '' };
    const next = [item, ...studyMaterials];
    if (JSON.stringify(next).length > 3_700_000) { setStudyMaterialMessage('Device storage is full. Remove an older file first.'); return; }
    storeStudyMaterials(next);
    setStudyMaterialSelection(item.id);
    setStudyNotesDraft('');
  }
  function removeStudyMaterial(id) {
    const next = studyMaterials.filter(item => item.id !== id);
    storeStudyMaterials(next);
    if (studyMaterialSelection === id) setStudyMaterialSelection('all');
    setStudyAnswer(null);
  }
  function updateStudyMaterialText(id, text) {
    setStudyMaterials(current => current.map(item => item.id === id ? { ...item, text: text.slice(0, 200000), note: '' } : item));
  }
  function persistStudyMaterialText() {
    void writeEncryptedLocalRecord(STUDY_MATERIALS_KEY, studyMaterials, 'study-materials').then(() => setStudyMaterialMessage('Text saved encrypted on this device.')).catch(() => setStudyMaterialMessage('Text is available for this session, but device storage is full.'));
  }
  function answerFromStudyMaterials(event) {
    event.preventDefault();
    const question = studyQuestion.trim();
    if (!question) return;
    const selected = studyMaterialSelection === 'all' ? studyMaterials : studyMaterials.filter(item => item.id === studyMaterialSelection);
    const ignored = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'could', 'did', 'do', 'does', 'for', 'from', 'have', 'has', 'how', 'i', 'in', 'is', 'it', 'me', 'of', 'on', 'or', 'please', 'tell', 'that', 'the', 'this', 'to', 'was', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'you', 'your']);
    const normalizedQuestion = normalizeStudyText(question).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ');
    const terms = [...new Set((normalizedQuestion.match(/[a-z0-9]+/g) || []).filter(term => term.length > 1 && !ignored.has(term)))];
    const phrases = [];
    for (let size = 2; size <= 3; size += 1) for (let index = 0; index <= terms.length - size; index += 1) phrases.push(terms.slice(index, index + size).join(' '));
    const topicWords = new Set(terms);
    const topicGroups = [
      ['syllabus', 'course', 'curriculum', 'unit', 'module', 'topic', 'subject', 'chapter'],
      ['evaluation', 'assessment', 'exam', 'test', 'grading', 'marks'],
      ['lab', 'practical', 'experiment', 'hardware'],
    ];
    for (const group of topicGroups) if (terms.some(term => group.includes(term))) group.forEach(term => topicWords.add(term));
    const matches = [];
    for (const material of selected) {
      const raw = String(material.rawText || '');
      const cleaned = normalizeStudyText(material.text || raw);
      const searchable = normalizeStudyText(`${cleaned}\n${raw}`);
      const snippets = searchable.split(/\n{2,}|(?<=[.!?])\s+|\n+/).map(text => normalizeStudyText(text)).filter(Boolean);
      for (const snippet of snippets) {
        const content = snippet.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').replace(/\s+/g, ' ').trim();
        const words = content.split(/\s+/);
        const exactScore = terms.reduce((total, term) => total + (words.includes(term) ? 4 : words.some(word => word.startsWith(term) || term.startsWith(word) && word.length >= 3 ? true : false) ? 2 : 0), 0);
        const relatedScore = [...topicWords].filter(term => !terms.includes(term)).reduce((total, term) => total + (words.includes(term) ? 1 : 0), 0);
        const phraseScore = phrases.reduce((total, phrase) => total + (content.includes(phrase) ? 3 : 0), 0);
        const score = exactScore + relatedScore + phraseScore;
        if (score > 0) matches.push({ name: material.name, snippet: snippet.slice(0, 420), score });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    const sources = matches.slice(0, 3);
    setStudyAnswer(sources.length
      ? { text: `Answer: ${sources.slice(0, 2).map(source => source.snippet).join(' ')}`, sources }
      : { text: 'I could not find those terms in the selected material’s extracted text. Try another file or edit its notes.', sources: [] });
  }

  const groupStorageId = encodeURIComponent(group?.code || group?.id || 'default-group');
  const groupChecklistKey = `groundlink-study-checklist:group:${groupStorageId}`;
  const groupPollsKey = `groundlink-group-polls:${groupStorageId}`;
  const groupChecklistTimeKey = `groundlink-group-checklist-updated:${groupStorageId}`;
  const groupPollsTimeKey = `groundlink-group-polls-updated:${groupStorageId}`;
  const fallbackWorkspace = {
    key: groupChecklistKey,
    checklist: loadChecklist(groupChecklistKey),
    polls: loadList(groupPollsKey),
    checklistUpdatedAt: loadTimestamp(groupChecklistTimeKey),
    pollsUpdatedAt: loadTimestamp(groupPollsTimeKey),
  };
  const groupWorkspace = groupWorkspaceState.key === groupChecklistKey ? groupWorkspaceState : fallbackWorkspace;
  const groupChecklist = groupWorkspace.checklist.map(item => ({ ...item, createdBy: item.createdBy || 'Unknown member', completedBy: Array.isArray(item.completedBy) ? item.completedBy : item.done && item.createdBy ? [item.createdBy] : [] }));
  const groupPolls = groupWorkspace.polls;
  useEffect(() => { setGroupChecklistInput(''); setPollQuestion(''); setPollOptions(['', '']); }, [groupChecklistKey]);
  function persistGroupWorkspace(workspace) {
    try {
      const keyId = encodeURIComponent(group?.code || group?.id || 'default-group');
      const scope = `group:${keyId}`;
      void writeEncryptedLocalRecord(`groundlink-study-checklist:group:${keyId}`, workspace.checklist, scope).catch(() => {});
      void writeEncryptedLocalRecord(`groundlink-group-polls:${keyId}`, workspace.polls, scope).catch(() => {});
      localStorage.setItem(`groundlink-group-checklist-updated:${keyId}`, String(workspace.checklistUpdatedAt || 0));
      localStorage.setItem(`groundlink-group-polls-updated:${keyId}`, String(workspace.pollsUpdatedAt || 0));
    } catch { /* Keep the current group workspace in memory if storage is full. */ }
  }
  function publishGroupWorkspace(workspace) {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const channel = new BroadcastChannel('groundlink-group-workspace');
        const scope = `group:${encodeURIComponent(group?.code || group?.id || 'default-group')}`;
        void encryptLocalRecord(workspace, scope).then(envelope => channel.postMessage({ key: groupChecklistKey, envelope })).catch(() => channel.postMessage({ key: groupChecklistKey, workspace }));
        window.setTimeout(() => channel.close(), 1000);
      } catch { /* localStorage remains the offline fallback */ }
    }
    if (group?.localOnly || !joinedRef.current || !socket.connected) return;
    socket.emit('group:workspace:update', {
      groupCode: group?.code || 'DEFAULT-GROUP',
      key: groupChecklistKey,
      checklist: workspace.checklist,
      polls: workspace.polls,
      checklistUpdatedAt: workspace.checklistUpdatedAt,
      pollsUpdatedAt: workspace.pollsUpdatedAt,
    }, result => { if (result?.ok && result.workspace) applyGroupWorkspace(result.workspace); });
  }
  async function applyGroupWorkspace(incoming) {
    if (!incoming || (incoming.key && incoming.key !== groupChecklistKey) || String(incoming.groupCode || 'DEFAULT-GROUP').toUpperCase() !== String(group?.code || 'DEFAULT-GROUP').toUpperCase()) return;
    let storedWorkspace = fallbackWorkspace;
    try {
      const scope = `group:${groupStorageId}`;
      const [storedChecklist, storedPolls] = await Promise.all([readEncryptedLocalRecord(groupChecklistKey, [], scope), readEncryptedLocalRecord(groupPollsKey, [], scope)]);
      storedWorkspace = { ...fallbackWorkspace, checklist: storedChecklist, polls: storedPolls };
    } catch { /* Keep the current in-memory workspace if encrypted storage is unavailable. */ }
    const stateIsCurrent = groupWorkspaceState.key === groupChecklistKey;
    const local = stateIsCurrent && groupWorkspaceState.checklistUpdatedAt >= storedWorkspace.checklistUpdatedAt && groupWorkspaceState.pollsUpdatedAt >= storedWorkspace.pollsUpdatedAt
      ? groupWorkspaceState
      : storedWorkspace;
    const remoteChecklistTime = Number(incoming.checklistUpdatedAt) || 0;
    const remotePollsTime = Number(incoming.pollsUpdatedAt) || 0;
    const incomingChecklist = Array.isArray(incoming.checklist) ? incoming.checklist : [];
    const incomingPolls = Array.isArray(incoming.polls) ? incoming.polls : [];
    const localChecklistIsNewer = local.checklistUpdatedAt > remoteChecklistTime || (local.checklistUpdatedAt === remoteChecklistTime && local.checklist.length > 0 && incomingChecklist.length === 0);
    const localPollsAreNewer = local.pollsUpdatedAt > remotePollsTime || (local.pollsUpdatedAt === remotePollsTime && local.polls.length > 0 && incomingPolls.length === 0);
    const useRemoteChecklist = !localChecklistIsNewer;
    const useRemotePolls = !localPollsAreNewer;
    const merged = {
      key: groupChecklistKey,
      checklist: useRemoteChecklist ? incomingChecklist : local.checklist,
      polls: useRemotePolls ? incomingPolls : local.polls,
      checklistUpdatedAt: useRemoteChecklist ? remoteChecklistTime : local.checklistUpdatedAt,
      pollsUpdatedAt: useRemotePolls ? remotePollsTime : local.pollsUpdatedAt,
    };
    setGroupWorkspaceState(merged);
    persistGroupWorkspace(merged);
    if (localChecklistIsNewer || localPollsAreNewer) publishGroupWorkspace(merged);
  }
  applyGroupWorkspaceRef.current = applyGroupWorkspace;
  useEffect(() => {
    let channel;
    const receive = incoming => applyGroupWorkspaceRef.current?.(incoming);
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('groundlink-group-workspace');
        channel.onmessage = event => {
          const message = event.data;
          if (message?.key !== groupChecklistKey || (!message.workspace && !message.envelope)) return;
          const scope = `group:${encodeURIComponent(group?.code || group?.id || 'default-group')}`;
          void (message.envelope ? decryptLocalRecord(message.envelope, scope) : Promise.resolve(message.workspace)).then(workspace => receive({ ...workspace, key: message.key, groupCode: group?.code || 'DEFAULT-GROUP' })).catch(() => {});
        };
      }
    } catch { /* Storage events remain the local cross-tab fallback. */ }
    const onStorage = event => {
      if (![groupChecklistKey, groupPollsKey, groupChecklistTimeKey, groupPollsTimeKey].includes(event.key)) return;
      const scope = `group:${encodeURIComponent(group?.code || group?.id || 'default-group')}`;
      void Promise.all([readEncryptedLocalRecord(groupChecklistKey, [], scope), readEncryptedLocalRecord(groupPollsKey, [], scope)]).then(([checklist, polls]) => receive({
        key: groupChecklistKey, groupCode: group?.code || 'DEFAULT-GROUP', checklist, polls,
        checklistUpdatedAt: loadTimestamp(groupChecklistTimeKey), pollsUpdatedAt: loadTimestamp(groupPollsTimeKey),
      })).catch(() => {});
    };
    window.addEventListener('storage', onStorage);
    return () => { channel?.close(); window.removeEventListener('storage', onStorage); };
  }, [groupChecklistKey, groupPollsKey, groupChecklistTimeKey, groupPollsTimeKey, group?.code]);
  useEffect(() => {
    let active = true;
    const scope = `group:${groupStorageId}`;
    Promise.all([readEncryptedLocalRecord(groupChecklistKey, [], scope), readEncryptedLocalRecord(groupPollsKey, [], scope)]).then(([checklist, polls]) => {
      if (!active) return;
      const saved = { key: groupChecklistKey, checklist: Array.isArray(checklist) ? checklist : [], polls: Array.isArray(polls) ? polls : [], checklistUpdatedAt: loadTimestamp(groupChecklistTimeKey), pollsUpdatedAt: loadTimestamp(groupPollsTimeKey) };
      setGroupWorkspaceState(current => current.key === groupChecklistKey && (current.checklistUpdatedAt > saved.checklistUpdatedAt || current.pollsUpdatedAt > saved.pollsUpdatedAt) ? current : saved);
    }).catch(() => {});
    return () => { active = false; };
  }, [groupChecklistKey, groupPollsKey, groupChecklistTimeKey, groupPollsTimeKey, groupStorageId]);
  useEffect(() => {
    if (!group?.localOnly) return;
    let active = true;
    const defaultId = encodeURIComponent('default-group');
    let importedTo = '';
    try { importedTo = localStorage.getItem('groundlink-default-workspace-migrated-to') || ''; } catch { /* stay local in memory */ }
    if (importedTo) return undefined;
    const defaultScope = `group:${defaultId}`;
    const activeScope = `group:${groupStorageId}`;
    void Promise.all([
      readEncryptedLocalRecord(`groundlink-study-checklist:group:${defaultId}`, [], defaultScope),
      readEncryptedLocalRecord(`groundlink-group-polls:${defaultId}`, [], defaultScope),
      readEncryptedLocalRecord(groupChecklistKey, [], activeScope),
      readEncryptedLocalRecord(groupPollsKey, [], activeScope),
    ]).then(([checklist, polls, activeChecklist, activePolls]) => {
      if (!active || (!checklist.length && !polls.length)) return;
      const base = groupWorkspaceState.key === groupChecklistKey ? groupWorkspaceState : { ...groupWorkspace, checklist: activeChecklist, polls: activePolls };
      const workspace = {
        ...base, key: groupChecklistKey,
        checklist: [...base.checklist, ...checklist.filter(item => !base.checklist.some(existing => existing.id === item.id))],
        polls: [...base.polls, ...polls.filter(item => !base.polls.some(existing => existing.id === item.id))],
        checklistUpdatedAt: Math.max(base.checklistUpdatedAt, loadTimestamp(`groundlink-group-checklist-updated:${defaultId}`), Date.now()),
        pollsUpdatedAt: Math.max(base.pollsUpdatedAt, loadTimestamp(`groundlink-group-polls-updated:${defaultId}`), Date.now()),
      };
      setGroupWorkspaceState(workspace); persistGroupWorkspace(workspace);
      try { localStorage.setItem('groundlink-default-workspace-migrated-to', group.code || group.id); } catch { /* local state is already updated */ }
      publishGroupWorkspace(workspace);
    }).catch(() => {});
    return () => { active = false; };
  }, [group?.localOnly, group?.code, group?.id, groupChecklistKey, groupPollsKey, groupStorageId]);
  function savePersonalChecklist(next) {
    setPersonalChecklist(next);
    void writeEncryptedLocalRecord(CHECKLIST_STORAGE_KEY, next, 'personal-checklist').catch(() => {});
  }
  function saveGroupChecklist(next) {
    const workspace = { ...groupWorkspace, key: groupChecklistKey, checklist: next, checklistUpdatedAt: Date.now() };
    setGroupWorkspaceState(workspace);
    persistGroupWorkspace(workspace);
    publishGroupWorkspace(workspace);
  }
  function saveGroupPolls(next) {
    const workspace = { ...groupWorkspace, key: groupChecklistKey, polls: next, pollsUpdatedAt: Date.now() };
    setGroupWorkspaceState(workspace);
    persistGroupWorkspace(workspace);
    publishGroupWorkspace(workspace);
  }
  function addPersonalChecklistItem(event) {
    event.preventDefault();
    const text = personalChecklistInput.trim();
    if (!text) return;
    savePersonalChecklist([{ id: `personal-task-${Date.now()}`, text, done: false }, ...personalChecklist]);
    setPersonalChecklistInput('');
  }
  function addGroupChecklistItem(event) {
    event.preventDefault();
    const text = groupChecklistInput.trim();
    if (!text) return;
    saveGroupChecklist([{ id: `group-task-${globalThis.crypto?.randomUUID?.() || Date.now()}`, text, createdBy: currentUser, createdAt: new Date().toISOString(), completedBy: [] }, ...groupChecklist]);
    setGroupChecklistInput('');
  }
  function createGroupPoll(event) {
    event.preventDefault();
    const question = pollQuestion.trim();
    const options = pollOptions.map(text => text.trim()).filter(Boolean);
    if (!question || options.length < 2) return;
    const poll = { id: `poll-${globalThis.crypto?.randomUUID?.() || Date.now()}`, question, options: options.map((text, index) => ({ id: `option-${index}-${Date.now()}`, text })), createdBy: currentUser, createdAt: new Date().toISOString(), closed: false, votes: {} };
    saveGroupPolls([poll, ...groupPolls]);
    setPollQuestion('');
    setPollOptions(['', '']);
  }
  function castPollVote(poll, optionId) {
    if (poll.closed) return;
    saveGroupPolls(groupPolls.map(item => item.id === poll.id ? { ...item, votes: { ...(item.votes || {}), [currentUser]: optionId } } : item));
  }
  function toggleGroupTask(task) {
    const completedBy = Array.isArray(task.completedBy) ? task.completedBy : [];
    const nextCompletedBy = completedBy.includes(currentUser)
      ? completedBy.filter(name => name !== currentUser)
      : [...completedBy, currentUser];
    saveGroupChecklist(groupChecklist.map(item => item.id === task.id ? { ...item, completedBy: nextCompletedBy } : item));
  }
  function renderChecklistItems(items, saveItems, listName, { groupScoped = false } = {}) {
    return items.length ? <ul style={{ display: 'grid', gap: 8, padding: 0, margin: '14px 0 0', listStyle: 'none' }}>{items.map(task => {
      const completedBy = Array.isArray(task.completedBy) ? task.completedBy : task.done && task.createdBy === currentUser ? [currentUser] : [];
      const checked = groupScoped ? completedBy.includes(currentUser) : !!task.done;
      const canRemove = !groupScoped || !task.createdBy || task.createdBy === currentUser;
      return <li key={task.id} style={{ display: 'flex', alignItems: 'center', gap: 9, padding: 9, border: '1px solid #e1e8df', borderRadius: 7 }}><input type="checkbox" aria-label={`Mark ${task.text} ${checked ? 'not done' : 'done'}`} checked={checked} onChange={() => groupScoped ? toggleGroupTask(task) : saveItems(items.map(item => item.id === task.id ? { ...item, done: !item.done } : item))}/><span style={{ flex: 1, textDecoration: checked ? 'line-through' : 'none', color: checked ? '#829083' : '#344738' }}>{task.text}{groupScoped && <small style={{ display: 'block', color: '#64748b', textDecoration: 'none' }}>Added by {task.createdBy || currentUser}</small>}</span>{canRemove && <button type="button" aria-label={`Remove ${task.text} from ${listName}`} onClick={() => saveItems(items.filter(item => item.id !== task.id))} style={{ border: 0, background: 'transparent', color: '#475569', cursor: 'pointer' }}>Remove</button>}</li>;
    })}</ul> : <p style={{ color: '#64748b', fontSize: 11 }}>No tasks yet.</p>;
  }

  function renderGroupTaskCard() {
    return <section aria-label="Group Tasks" className="group-study-card">
      <div className="group-study-card-heading"><div><div className="eyebrow">SHARED WITH THIS GROUP</div><h2>Group Tasks</h2></div><small>{group?.name || 'Offline group'}</small></div>
      <form onSubmit={addGroupChecklistItem} className="group-task-form"><input value={groupChecklistInput} onChange={event => setGroupChecklistInput(event.target.value)} placeholder="Add a group task" maxLength={140} /><button type="submit" className="button button-primary">Add Task</button><button type="button" className="button button-secondary" onClick={() => saveGroupChecklist(groupChecklist.filter(task => task.createdBy === currentUser))}>Clear My Tasks</button></form>
      <p className="group-study-note">Everyone can check tasks. Only the person who added one can remove it.</p>
      {renderChecklistItems(groupChecklist, saveGroupChecklist, 'Group Tasks', { groupScoped: true })}
    </section>;
  }

  function renderGroupPollCard() {
    return <section aria-label="Group Polls" className="group-study-card">
      <div className="group-study-card-heading"><div><div className="eyebrow">QUICK GROUP VOTE</div><h2>Create Poll</h2></div></div>
      <form onSubmit={createGroupPoll} className="poll-create-form">
        <label>Poll Question<input required maxLength={200} value={pollQuestion} onChange={event => setPollQuestion(event.target.value)} placeholder="What should we work on next?" /></label>
        {pollOptions.map((option, index) => <label key={`poll-option-${index}`}>Option {index + 1}<div className="poll-option-input"><input required maxLength={100} value={option} onChange={event => setPollOptions(current => current.map((item, itemIndex) => itemIndex === index ? event.target.value : item))} placeholder={`Option ${index + 1}`} />{pollOptions.length > 2 && <button type="button" className="button button-secondary" aria-label={`Remove option ${index + 1}`} onClick={() => setPollOptions(current => current.filter((_, itemIndex) => itemIndex !== index))}>Remove</button>}</div></label>)}
        {pollOptions.length < 10 && <button type="button" className="button button-secondary poll-add-option" onClick={() => setPollOptions(current => [...current, ''])}>+ Add Option</button>}
        <button type="submit" className="button button-primary">Create Poll</button>
      </form>
      <div className="group-poll-list">{groupPolls.length ? groupPolls.map(poll => {
        const votes = poll.votes || {};
        const voters = Object.keys(votes);
        return <article key={poll.id} className="group-poll-card">
          <div className="group-study-card-heading"><div><strong>{poll.question}</strong><small>By {poll.createdBy} · {poll.closed ? 'Closed' : 'Open'}</small></div>{poll.createdBy === currentUser && <div className="poll-owner-actions">{!poll.closed && <button type="button" className="button button-secondary" onClick={() => saveGroupPolls(groupPolls.map(item => item.id === poll.id ? { ...item, closed: true } : item))}>Close Poll</button>}<button type="button" className="button button-secondary" onClick={() => saveGroupPolls(groupPolls.filter(item => item.id !== poll.id))}>Delete</button></div>}</div>
          <div className="poll-results">{poll.options.map(option => {
            const count = Object.values(votes).filter(votedOption => votedOption === option.id).length;
            const percent = voters.length ? Math.round(count / voters.length * 100) : 0;
            const selected = votes[currentUser] === option.id;
            return <div key={option.id} className="poll-result"><button type="button" aria-pressed={selected} disabled={poll.closed} onClick={() => castPollVote(poll, option.id)} className={`poll-vote-option ${selected ? 'selected' : ''}`}><span>{option.text}</span><strong>{count} · {percent}%</strong></button><div className="poll-bar"><span style={{ width: `${percent}%` }} /></div><small>Voted by: {Object.entries(votes).filter(([, votedOption]) => votedOption === option.id).map(([name]) => name).join(', ') || 'No one yet'}</small></div>;
          })}</div>
        </article>;
      }) : <p className="group-study-note">No polls yet. Create one for your group.</p>}</div>
    </section>;
  }

  function loadSampleData() {
    const now = Date.now();
    const sample = [
      { id: 'demo-ge-doubt-1', studentName: 'Maya Student', category: 'DSA & Coding', doubtText: 'Why does my two-pointer solution miss one pair when the list contains duplicates?', groundedHint: rubrics['DSA & Coding'].hint, rubricRef: rubrics['DSA & Coding'].rubricRef, rubricCheckpoint: rubrics['DSA & Coding'].checkpoints[0], status: 'open', teacherAnswer: '', teacherName: '', createdAt: new Date(now - 8 * 60_000).toISOString(), updatedAt: new Date(now - 8 * 60_000).toISOString() },
      { id: 'demo-ge-doubt-2', studentName: 'Arun Student', category: 'Lab Hardware', doubtText: 'The sensor readings jump when I change the supply voltage. Is the wiring correct?', groundedHint: rubrics['Lab Hardware'].hint, rubricRef: rubrics['Lab Hardware'].rubricRef, rubricCheckpoint: rubrics['Lab Hardware'].checkpoints[1], status: 'resolved', teacherAnswer: 'Measure the supply and sensor output separately, then compare both with the sensor rating and wiring diagram.', teacherName: 'Taylor TA', createdAt: new Date(now - 32 * 60_000).toISOString(), updatedAt: new Date(now - 14 * 60_000).toISOString() },
      { id: 'demo-ge-doubt-3', studentName: 'Leah Student', category: 'Fieldwork Checkpoint', doubtText: 'How can we tell whether the change is real or caused by taking readings at different times?', groundedHint: rubrics['Fieldwork Checkpoint'].hint, rubricRef: rubrics['Fieldwork Checkpoint'].rubricRef, rubricCheckpoint: rubrics['Fieldwork Checkpoint'].checkpoints[1], status: 'resolved', teacherAnswer: 'Record the time and conditions for each reading, then repeat measurements at matching intervals before comparing.', teacherName: 'Taylor TA', createdAt: new Date(now - 55 * 60_000).toISOString(), updatedAt: new Date(now - 27 * 60_000).toISOString() },
    ];
    const present = readLocalDoubts();
    if (present.some(item => item.id.startsWith('demo-ge-'))) { setSampleDataMessage('Sample data is already loaded.'); return; }
    const next = mergeDoubts(present, sample);
    persistLocalDoubts(next);
    setDoubts(next);
    const auditRows = sample.flatMap((item, index) => {
      const time = new Date(now - (index + 1) * 1_000).toISOString();
      const rows = [
        { timestamp: new Date(Date.parse(time) - 250).toISOString(), actor: item.studentName, role: 'Student', action: 'GE_RUBRIC_HINT_LOOKUP', rubricRef: item.rubricRef, syncStatus: 'LOCAL_DEMO', details: { category: item.category, doubtId: item.id } },
        { timestamp: time, actor: item.studentName, role: 'Student', action: 'DOUBT_SUBMITTED', rubricRef: item.rubricRef, syncStatus: 'LOCAL_DEMO', details: { category: item.category, doubtId: item.id } },
      ];
      if (item.teacherAnswer) rows.push({ timestamp: new Date(Date.parse(time) + 500).toISOString(), actor: item.teacherName, role: 'TA / Lab Mentor', action: 'DOUBT_ANSWERED_BY_TEACHER', rubricRef: item.rubricRef, syncStatus: 'LOCAL_DEMO', details: { category: item.category, doubtId: item.id } });
      return rows;
    });
    auditRows.forEach(row => window.dispatchEvent(new CustomEvent('groundlink:enterprise-audit', { detail: row })));
    setSampleDataMessage('Sample doubts and activity loaded on this device.');
  }

  const isMessaging       = active === 'messaging';
  const isGePortal        = active === 'ge-portal';
  const isLabConsole      = active === 'lab-console';
  const isRubricVault     = active === 'rubric-vault';
  const isKnownFeature    = isMessaging || isGePortal || isRubricVault || isLabConsole;
  const selectedRubric = rubrics[rubricPreviewCategory] || GE_RUBRIC_PREVIEW[rubricPreviewCategory];
  const doubtMetrics = useMemo(() => GE_CATEGORIES.map(tag => {
    const matching = doubts.filter(item => item.category === tag);
    return { tag, open: matching.filter(item => item.status !== 'resolved').length, resolved: matching.filter(item => item.status === 'resolved').length };
  }), [doubts]);
  const visibleDoubts = enterpriseRole === 'Student' ? doubts.filter(item => item.studentName === currentUser) : doubts;
  const previewHint = rubricDoubt.trim()
    ? `${selectedRubric.hint} Apply that question to: “${rubricDoubt.trim().slice(0, 160)}”`
    : selectedRubric.hint;
  return (
    <div className="app-shell">
      {/* ── Mobile top bar ─────────────────────────────────────── */}
      <div className="mobile-top">
        <button className="hamburger" onClick={() => setMobileNav(v => !v)}>☰</button>
        <span>GROUNDLINK <b>EDU</b></span>
        <span className={`mini-status ${health ? 'up' : ''}`} />
      </div>

      <Sidebar active={active} onSelect={selectFeature} />

      {mobileNav && (
        <button
          aria-label="Close navigation"
          className="mobile-scrim"
          onClick={() => setMobileNav(false)}
        />
      )}

      <main className="main-content">
        {/* ── Top bar ──────────────────────────────────────────── */}
        <header className="topbar">
          <div className="breadcrumb">
            GROUNDLINK <span>/</span> {chosenFeature.label.toUpperCase()}
          </div>
          <div className="topbar-right">
            <label className="network-pill" style={{ gap: 7 }}>Role
              <select aria-label="Your role" value={enterpriseRole} onChange={event => { const nextRole = event.target.value; setEnterpriseRole(nextRole); playRoleNotifications(nextRole); }} style={{ border: 0, background: 'transparent', color: 'inherit', font: 'inherit', maxWidth: 155 }}>
                <option value="Student">Student</option><option value="TA / Lab Mentor">Teacher</option><option value="Faculty / Dean Admin">Dean</option>
              </select>
            </label>
            <div className="network-pill">
              <span className={`status-pulse ${health ? '' : 'offline'}`} />
              {health ? 'LOCAL SERVER ONLINE' : 'SERVER UNAVAILABLE'}
            </div>
            <div className="profile-avatar">GL</div>
          </div>
        </header>

        <div className="page-content">
          <section aria-label="Offline data backup" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <button type="button" onClick={exportBackup} className="button button-secondary">Export Encrypted Backup</button>
            <label className="button button-secondary" style={{ cursor: 'pointer' }}>Restore Encrypted Backup<input type="file" accept="application/json,.json" onChange={importBackup} hidden /></label>
            {backupStatus && <small role="status">{backupStatus}</small>}
          </section>
          {integrityWarning && <div role="alert" style={{ marginBottom: 12, padding: 12, border: '1px solid #b42318', borderRadius: 6, background: '#fff1f0', color: '#8a1c13' }}><strong>Data integrity warning:</strong> {integrityWarning}</div>}
          {/* ── Hero (always visible) ────────────────────────── */}
          {!isMessaging && !isGePortal && !isRubricVault && !isLabConsole && <section className="hero">
            <div>
              <div className="eyebrow">
                <span className="eyebrow-line" /> OFFLINE COLLABORATIVE CLASSROOM & FIELDWORK HUB
              </div>
                <h1>GroundLink Edu<br /><span>Offline Classroom &amp; Fieldwork Hub</span></h1>
              <p>
                Real-time peer doubt routing, lab check-ins, and fieldwork navigation.<br className="desktop-break" />
                No internet required. Works on your local network.
              </p>
              <GroupActions onJoined={setActiveGroup} allowJoin={isLocalNetwork} networkNotice={QR_NETWORK_NOTICE} />
            </div>
            <div className="hero-graphic" aria-hidden="true">
              <div className="orbit orbit-one" />
              <div className="orbit orbit-two" />
              <div className="orbit orbit-three" />
              <div className="signal-core"><span>G</span><i /></div>
              <div className="orbit-label label-a">LOCAL<br />WI-FI</div>
              <div className="orbit-label label-b">TEAM<br />LINKED</div>
            </div>
          </section>}

          {isGePortal && <section aria-label="Gemini Enterprise governance and live rubric preview" style={{ margin: '0 0 22px', padding: 18, border: '1px solid #40513f', borderRadius: 12, background: 'linear-gradient(135deg,#111811,#172218)', color: '#e3ebe4', boxShadow: '0 12px 30px #0002' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 14 }}>
              <div><div className="eyebrow">GEMINI ENTERPRISE · OFFLINE STUDY HELP</div><h2 style={{ margin: '5px 0 0', fontSize: 20 }}>{enterpriseRole === 'Faculty / Dean Admin' ? 'Dean View' : enterpriseRole === 'TA / Lab Mentor' ? 'Teacher Doubt Queue' : 'Send a Doubt'}</h2><p className="tab-subtitle">Ask questions, get study hints, and help classmates.</p>{enterpriseRole === 'Faculty / Dean Admin' && <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}><button type="button" onClick={loadSampleData} style={toolButtonStyle}>Load Sample Data</button>{sampleDataMessage && <small role="status" style={{ color: '#aab8a9' }}>{sampleDataMessage}</small>}</div>}</div>
              <div style={{ display: 'grid', gap: 5, justifyItems: 'end' }}><span style={{ padding: '7px 10px', border: '1px solid #638451', borderRadius: 20, background: '#1b2d1d', color: '#c9f58d', fontSize: 10, fontWeight: 800 }}>Offline Course Guide • Gemini Enterprise</span><small style={{ color: '#aab8a9' }}>{enterpriseStatus.queued ? `${enterpriseStatus.queued} changes waiting to sync` : 'Nothing waiting to sync'}</small></div>
            </div>

            <div className="portal-card-grid">
              {enterpriseRole === 'Faculty / Dean Admin' && <div style={{ padding: 14, border: '1px solid #344333', borderRadius: 9, background: '#0c120d' }}>
                <strong>Doubts by Subject</strong>
                <div style={{ marginTop: 14 }}>
                  <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>{doubtMetrics.map(item => <div key={item.tag} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '7px 9px', border: '1px solid #29362a', borderRadius: 5, color: '#c4d0c3', fontSize: 10 }}><span>{item.tag}</span><span>{item.open} open · {item.resolved} resolved</span></div>)}</div>
                </div>
              </div>}

              {enterpriseRole === 'Student' && <div style={{ display: 'grid', alignContent: 'start', gap: 9, padding: 14, border: '1px solid #344333', borderRadius: 9, background: '#0c120d' }}>
                <div><strong>Preview a study hint</strong><p style={{ margin: '4px 0 0', color: '#9fac9f', fontSize: 10 }}>Get a helpful question from the offline course guide.</p></div>
                <label style={{ display: 'grid', gap: 5, color: '#aeb9ae', fontSize: 9 }}>Class topic
                  <select value={rubricPreviewCategory} onChange={event => setRubricPreviewCategory(event.target.value)} style={{ minHeight: 36, padding: '0 9px', border: '1px solid #394638', borderRadius: 5, background: '#111811', color: '#e3ebe4' }}>{Object.keys(rubrics).map(topic => <option key={topic}>{topic}</option>)}</select>
                </label>
                <label style={{ display: 'grid', gap: 5, color: '#aeb9ae', fontSize: 9 }}>Your question
                  <input value={rubricDoubt} onChange={event => setRubricDoubt(event.target.value)} placeholder="Type a doubt to ground the preview…" style={{ minHeight: 36, padding: '0 9px', border: '1px solid #394638', borderRadius: 5, background: '#111811', color: '#e3ebe4' }} />
                </label>
                <div aria-live="polite" style={{ padding: 10, borderLeft: '3px solid #8bbf55', borderRadius: 4, background: '#172218' }}><strong style={{ color: '#c9f58d', fontSize: 10 }}>Study Hint · {selectedRubric.rubricRef}</strong><p style={{ margin: '5px 0 0', color: '#e0e8df', fontSize: 10, lineHeight: 1.5 }}>{previewHint}</p><small style={{ display: 'block', marginTop: 6, color: '#9fac9f', fontSize: 9 }}>Checkpoint: {selectedRubric.checkpoint}</small></div>
                {enterpriseRole === 'Student' && <button type="button" onClick={submitDoubtToTeacher} disabled={!rubricDoubt.trim()} style={{ minHeight: 38, border: '1px solid #779a53', borderRadius: 6, background: rubricDoubt.trim() ? '#26371f' : '#172018', color: rubricDoubt.trim() ? '#d6f5b1' : '#879487', fontWeight: 800, cursor: rubricDoubt.trim() ? 'pointer' : 'not-allowed' }}>Submit Doubt to Teacher</button>}
                {enterpriseRole !== 'Student' && <small style={{ color: '#9fac9f' }}>Teacher tools are available in the Doubt Queue below.</small>}
              </div>}
            </div>

            {enterpriseRole !== 'Student' && <div style={{ marginTop: 13, padding: 13, border: '1px solid #344333', borderRadius: 9, background: '#0c120d', overflowX: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}><strong>Activity &amp; Review Log</strong></div>
              {enterpriseAudit.length ? <table style={{ width: '100%', marginTop: 8, borderCollapse: 'collapse', fontSize: 10, textAlign: 'left' }}><thead><tr>{['Time', 'Person', 'Role', 'Action', 'Rubric', 'Sync'].map(label => <th key={label} style={{ padding: '7px 8px', borderBottom: '1px solid #40513f', color: '#9fac9f' }}>{label}</th>)}</tr></thead><tbody>{enterpriseAudit.slice(0, 5).map((row, index) => <tr key={row.hash || `${row.timestamp}-${index}`}><td style={{ padding: '7px 8px' }}>{new Date(row.timestamp).toLocaleString()}</td><td style={{ padding: '7px 8px' }}>{row.actor}</td><td style={{ padding: '7px 8px' }}>{roleLabel(row.role)}</td><td style={{ padding: '7px 8px' }}>{row.action.replaceAll('_', ' ').toLowerCase()}</td><td style={{ padding: '7px 8px' }}>{row.rubricRef || '—'}</td><td style={{ padding: '7px 8px' }}>{syncLabel(row.syncStatus)}</td></tr>)}</tbody></table> : <p style={{ margin: '8px 0 0', color: '#93a092', fontSize: 10 }}>No activity yet.</p>}
            </div>}
          </section>}

          {isGePortal && <section aria-label="Teacher and faculty doubt queue" style={{ margin: '0 0 22px', padding: 18, border: '1px solid #344333', borderRadius: 12, background: '#101710', color: '#e3ebe4' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 10, alignItems: 'center' }}><div><div className="eyebrow">{enterpriseRole === 'Faculty / Dean Admin' ? 'DEAN OVERVIEW' : enterpriseRole === 'TA / Lab Mentor' ? 'TEACHER WORKSPACE' : 'YOUR QUESTIONS'}</div><h2 style={{ margin: '4px 0 0', fontSize: 18 }}>{enterpriseRole === 'Student' ? 'My Submitted Doubts' : 'Teacher Question Queue'}</h2></div><span className="network-pill">{visibleDoubts.filter(item => item.status !== 'resolved').length} open · {visibleDoubts.filter(item => item.status === 'resolved').length} resolved</span></div>
            {visibleDoubts.length === 0 ? <p style={{ color: '#9fac9f', fontSize: 11 }}>No questions yet. Send one from the study hint above.</p> : <div style={{ display: 'grid', gap: 9, marginTop: 12 }}>{visibleDoubts.map(doubt => <article key={doubt.id} style={{ padding: 13, border: '1px solid #354333', borderRadius: 8, background: '#0b110c' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8 }}><strong>{doubt.category} · {doubt.studentName}</strong><span style={{ color: doubt.status === 'resolved' ? '#9be279' : '#ffd27b', fontSize: 10, fontWeight: 800 }}>{doubt.status.toUpperCase()}</span></div>
              <p style={{ margin: '8px 0', color: '#dce5dc', fontSize: 11, lineHeight: 1.5 }}>{doubt.doubtText}</p>
              <div style={{ padding: 9, borderLeft: '2px solid #779a53', background: '#152017', color: '#cbd9c8', fontSize: 10 }}><strong>GE hint · {doubt.rubricRef}</strong><p style={{ margin: '4px 0' }}>{doubt.groundedHint}</p><small>Checkpoint: {doubt.rubricCheckpoint || rubrics[doubt.category]?.checkpoints?.[0] || GE_RUBRIC_PREVIEW[doubt.category]?.checkpoint}</small></div>
              {doubt.teacherAnswer ? <div style={{ marginTop: 9, padding: 9, border: '1px solid #354333', borderRadius: 5, color: '#d6f5b1', fontSize: 10 }}><strong>Teacher Answer · {doubt.teacherName}</strong><p style={{ margin: '4px 0 0', color: '#e3ebe4' }}>{doubt.teacherAnswer}</p></div> : null}
              {enterpriseRole !== 'Student' && doubt.status !== 'resolved' && <div style={{ display: 'grid', gap: 7, marginTop: 9 }}><textarea value={teacherDrafts[doubt.id] || ''} onChange={event => setTeacherDrafts(current => ({ ...current, [doubt.id]: event.target.value }))} rows={2} placeholder="Write a teacher answer…" style={{ resize: 'vertical', padding: 9, border: '1px solid #394638', borderRadius: 5, background: '#111811', color: '#e3ebe4', font: 'inherit', fontSize: 10 }} /><div style={{ display: 'flex', flexWrap: 'wrap', gap: 7 }}><button type="button" disabled={!(teacherDrafts[doubt.id] || '').trim()} onClick={() => answerAndResolveDoubt(doubt, teacherDrafts[doubt.id])} style={{ minHeight: 34, padding: '0 11px', border: '1px solid #779a53', borderRadius: 5, background: '#26371f', color: '#d6f5b1', fontWeight: 800, cursor: 'pointer' }}>Send Answer &amp; Close</button><button type="button" onClick={() => answerAndResolveDoubt(doubt, '')} style={{ minHeight: 34, padding: '0 11px', border: '1px solid #586750', borderRadius: 5, background: '#182118', color: '#cbd9c8', fontWeight: 700, cursor: 'pointer' }}>Close Without Answer</button></div></div>}
            </article>)}</div>}
          </section>}

          {isRubricVault && <section aria-label="Study Guides and Rules" className="vault-panel" style={{ padding: 24, border: '1px solid #d6e0d5', borderRadius: 14, background: '#fff', color: '#28382c', boxShadow: '0 10px 26px #1c35220c' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 20 }}><div><div className="eyebrow">OFFLINE COURSE GUIDE</div><h1 style={{ margin: '5px 0', fontSize: 25, color: '#0f172a' }}>Study Guides &amp; Rules</h1><p style={{ margin: 0, color: '#475569', fontSize: 12 }}>Review course topics and grading rules, even offline.</p></div><span style={{ padding: '8px 11px', border: '1px solid #b7d0b1', borderRadius: 20, background: '#eff7ec', color: '#285b3d', fontSize: 10, fontWeight: 850 }}>Offline Course Guide • Gemini Enterprise</span></div>
            <div className="rubric-grid">
              {Object.entries(rubrics).map(([category, rubric]) => <article key={category} style={{ padding: 14, border: '1px solid #dbe5d9', borderRadius: 9, background: '#fbfdf9' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: 8 }}><div><small style={{ color: '#64748b', fontWeight: 800, letterSpacing: '.7px' }}>COURSE TOPIC</small><h2 style={{ margin: '4px 0', fontSize: 16, color: '#111827' }}>{category}</h2></div><span style={{ padding: '5px 7px', borderRadius: 5, background: '#eaf2e6', color: '#315d3c', fontSize: 9, fontWeight: 850 }}>{rubric.rubricRef}</span></div>
                <p style={{ margin: '4px 0 10px', color: '#475569', fontSize: 11 }}>{rubric.module}</p><strong style={{ fontSize: 10, color: '#111827' }}>Grading Checkpoints</strong><ol style={{ margin: '5px 0 11px', paddingLeft: 20, color: '#334155', fontSize: 10, lineHeight: 1.6 }}>{(rubric.checkpoints || []).map((checkpoint, index) => <li key={`${category}-${index}`}>{checkpoint}</li>)}</ol>
                <div style={{ padding: 10, borderLeft: '3px solid #84a970', background: '#f0f6ed', color: '#334155', fontSize: 10 }}><strong style={{ color: '#111827' }}>Study Hint</strong><p style={{ margin: '4px 0 0' }}>{rubric.promptRule || rubric.hint}</p></div>
              </article>)}
            </div>
            {enterpriseRole === 'Student' ? <p style={{ margin: '18px 0 0', color: '#475569', fontSize: 11 }}>Read-only guide. Review checkpoints before asking a teacher.</p> : <form onSubmit={saveRubricCheckpoint} style={{ display: 'grid', gap: 12, marginTop: 20, padding: 18, border: '1px solid #d6e0d5', borderRadius: 10, background: '#f7faf5' }}>
              <div><div className="eyebrow">STUDY GUIDE · {roleLabel(enterpriseRole)}</div><h2 style={{ margin: '4px 0', fontSize: 17, color: '#111827' }}>Edit a Checkpoint</h2></div>
              <div className="rubric-edit-grid">
                <label style={{ display: 'grid', gap: 4, fontSize: 10, color: '#586b5b' }}>Rubric category<select value={rubricVaultCategory} onChange={event => changeVaultCategory(event.target.value)} style={vaultInputStyle}>{Object.keys(rubrics).map(category => <option key={category}>{category}</option>)}</select></label>
                <label style={{ display: 'grid', gap: 4, fontSize: 10, color: '#586b5b' }}>Rubric ID<input value={rubricEditor.rubricRef} onChange={event => setRubricEditor(current => ({ ...current, rubricRef: event.target.value }))} style={vaultInputStyle}/></label>
                <label style={{ display: 'grid', gap: 4, fontSize: 10, color: '#586b5b' }}>Course module<input value={rubricEditor.module} onChange={event => setRubricEditor(current => ({ ...current, module: event.target.value }))} style={vaultInputStyle}/></label>
              </div>
                <label style={{ display: 'grid', gap: 4, fontSize: 10, color: '#586b5b' }}>Choose a checkpoint, or add a new one<select value={rubricEditor.checkpointIndex} onChange={event => { const value = event.target.value; setRubricEditor(current => ({ ...current, checkpointIndex: value, checkpoint: value === 'new' ? '' : (rubrics[rubricVaultCategory].checkpoints || [])[Number(value)] || '' })); }} style={vaultInputStyle}><option value="new">Add new checkpoint</option>{(rubrics[rubricVaultCategory]?.checkpoints || []).map((checkpoint, index) => <option key={`${index}-${checkpoint}`} value={String(index)}>{checkpoint}</option>)}</select></label>
              <label style={{ display: 'grid', gap: 4, fontSize: 10, color: '#586b5b' }}>Grading checkpoint<textarea required rows={2} value={rubricEditor.checkpoint} onChange={event => setRubricEditor(current => ({ ...current, checkpoint: event.target.value }))} style={{ ...vaultInputStyle, resize: 'vertical', padding: 9 }}/></label>
              <label style={{ display: 'grid', gap: 4, fontSize: 10, color: '#586b5b' }}>Study Hint rule<textarea rows={2} value={rubricEditor.promptRule} onChange={event => setRubricEditor(current => ({ ...current, promptRule: event.target.value }))} style={{ ...vaultInputStyle, resize: 'vertical', padding: 9 }}/></label>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}><button type="submit" style={{ minHeight: 38, padding: '0 14px', border: '1px solid #557c49', borderRadius: 6, background: '#285b3d', color: '#fff', fontWeight: 800, cursor: 'pointer' }}>Save Checkpoint</button>{rubricSaveMessage && <span role="status" style={{ color: '#456548', fontSize: 10 }}>{rubricSaveMessage}</span>}</div>
            </form>}
            {enterpriseRole === 'Student' && <section className="study-tools-section" aria-label="Offline study materials and chat">
              <div className="study-tools-heading"><h2>Study Materials &amp; Offline Chat</h2><p>Add notes and ask questions using files saved on this device.</p></div>
              <div className="study-material-grid">
                <article className="study-tool-card">
                  <h3>My Study Materials</h3>
                  <label className="study-file-picker">Add a PDF, TXT, MD, or CSV<input type="file" accept=".pdf,.txt,.md,.csv,application/pdf,text/plain,text/markdown,text/csv" onChange={uploadStudyMaterial} disabled={studyFileBusy} /></label>
                  <small className="study-material-status">{studyFileBusy ? 'Reading on this device…' : studyMaterialMessage || 'Files stay on this device. No internet is used.'}</small>
                  <form onSubmit={saveStudyNotes} className="study-notes-form"><label htmlFor="paste-study-notes">Paste Study Notes</label><textarea id="paste-study-notes" rows={4} maxLength={200000} value={studyNotesDraft} onChange={event => setStudyNotesDraft(event.target.value)} placeholder="Paste class notes here…" /><button type="submit" disabled={!studyNotesDraft.trim()}>Save Study Notes</button></form>
                  <div className="study-material-list">{studyMaterials.length ? studyMaterials.map(item => {
                    const noPdfText = item.type === 'pdf' && String(item.text || '').trim().length < 40;
                    return <div key={item.id} className="study-material-row" style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 10, alignItems: 'start' }}><div style={{ minWidth: 0 }}><strong>{item.name}</strong><small>{item.type.toUpperCase()} · Saved offline</small><small className={noPdfText ? 'study-material-warning' : ''}>{noPdfText ? 'No selectable text found in PDF—paste or edit notes below to query offline' : item.text?.trim() ? 'Text extracted and ready to search offline.' : 'No text is available yet. Add notes below.'}</small><textarea aria-label={`Extracted text or notes for ${item.name}`} value={item.text || ''} onChange={event => updateStudyMaterialText(item.id, event.target.value)} onBlur={persistStudyMaterialText} rows={4} maxLength={200000} placeholder={item.type === 'pdf' ? 'No selectable text found in PDF—paste or edit notes below to query offline' : 'Review or add notes for offline questions…'} style={{ width: '100%', marginTop: 7, padding: 8, border: '1px solid #cbd8ca', borderRadius: 6, background: '#fff', color: '#172118', font: 'inherit', fontSize: 11, boxSizing: 'border-box' }} /></div><button type="button" onClick={() => removeStudyMaterial(item.id)} aria-label={`Remove ${item.name}`}>Remove</button></div>;
                  }) : <p>No study files yet.</p>}</div>
                </article>
                <article className="study-tool-card">
                  <h3>Ask Your Study Materials</h3>
                  <form onSubmit={answerFromStudyMaterials} className="study-chat-form"><label htmlFor="study-material-select">Use</label><select id="study-material-select" value={studyMaterialSelection} onChange={event => setStudyMaterialSelection(event.target.value)}><option value="all">All Uploaded Materials</option>{studyMaterials.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><label htmlFor="study-question">Your question</label><textarea id="study-question" rows={3} maxLength={500} value={studyQuestion} onChange={event => setStudyQuestion(event.target.value)} placeholder="Ask anything from your uploaded study material…" /><button type="submit" disabled={!studyQuestion.trim()}>Ask Offline</button></form>
                  <div className="study-answer" aria-live="polite"><strong>Offline Study Chat</strong>{studyAnswer ? <><p>{studyAnswer.text}</p>{studyAnswer.sources.map((source, index) => <div key={`${source.name}-${index}`} className="study-source"><strong>Source: {source.name}</strong><p>{source.snippet}</p></div>)}</> : <p>Your answer will use only the study materials saved here.</p>}</div>
                </article>
              </div>
            </section>}
          </section>}

          {isLabConsole && <section aria-label="Lab and Dean Console" style={{ display: 'grid', gap: 14 }}>
            <div className="section-head"><div><div className="eyebrow">LAB TOOLS · SAVED ON THIS DEVICE</div><h1>Lab &amp; Dean Console</h1><p style={{ margin: '5px 0 0', color: '#718073' }}>Check in, plan study tasks, and review class activity.</p></div></div>

            {enterpriseRole === 'Student' && <div className="checklist-grid" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
              <article style={{ padding: 20, border: '1px solid #d8e0d8', borderRadius: 12, background: '#fff', color: '#111827' }}>
                <div className="eyebrow">JUST FOR YOU</div><h2 style={{ margin: '4px 0 12px', color: '#111827' }}>Personal Checklist</h2>
                <form onSubmit={addPersonalChecklistItem} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}><input value={personalChecklistInput} onChange={event => setPersonalChecklistInput(event.target.value)} placeholder="Add a personal task" maxLength={140} style={{ ...toolInputStyle, flex: '1 1 220px' }}/><button type="submit" style={toolButtonStyle}>Add Task</button><button type="button" onClick={() => savePersonalChecklist([])} style={toolButtonStyle}>Clear Personal</button></form>
                {renderChecklistItems(personalChecklist, savePersonalChecklist, 'Personal Checklist')}
              </article>
              <article style={{ padding: 20, border: '1px solid #d8e0d8', borderRadius: 12, background: '#fff', color: '#111827' }}>
                <div className="eyebrow">SHARED WITH THIS GROUP</div><h2 style={{ margin: '4px 0 12px', color: '#111827' }}>Group Tasks</h2>
                <form onSubmit={addGroupChecklistItem} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}><input value={groupChecklistInput} onChange={event => setGroupChecklistInput(event.target.value)} placeholder="Add a group task" maxLength={140} style={{ ...toolInputStyle, flex: '1 1 220px' }}/><button type="submit" style={toolButtonStyle}>Add Task</button><button type="button" onClick={() => saveGroupChecklist(groupChecklist.filter(task => task.createdBy === currentUser))} style={toolButtonStyle}>Clear My Tasks</button></form>
                <p className="group-study-note">Everyone can check tasks. Only the person who added one can remove it.</p>
                {renderChecklistItems(groupChecklist, saveGroupChecklist, 'Group Tasks', { groupScoped: true })}
              </article>
            </div>}
          </section>}

          {/* ── Admin Dashboard tab ──────────────────────────── */}
          {isLabConsole && (
            <AdminDashboard />
          )}

          {/* ── QR Attendance tab ────────────────────────────── */}
          {isLabConsole && (
            <>
              <div className="section-head">
                <div>
                  <div className="eyebrow">YOUR ACTIVE SPACE</div>
                  <h2>Class &amp; Lab Check-In</h2>
                </div>
                {group && (
                  <div className="member-count">
                    <span className="status-pulse" />{membersOnline} online
                  </div>
                )}
              </div>
              <QrAttendancePanel group={group} role={roleLabel(enterpriseRole)} isLocalNetwork={isLocalNetwork} />
            </>
          )}

          {/* ── Group workspace panels ───────────────────────── */}
          {isMessaging && (
            group ? (
              <>
                <div className="section-head"><div><div className="eyebrow">LOCAL PEER LEARNING</div><h2>Group Chat &amp; Files</h2><p className="tab-subtitle">Chat, invite classmates, share files, and send voice notes.</p></div><div className="member-count"><span className="status-pulse" />{membersOnline} online</div></div>
                <div style={{ display: 'grid', gridTemplateColumns: enterpriseRole === 'Student' ? 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))' : 'minmax(0, 1fr)', gap: 14, alignItems: 'start' }}>
                  <GroupActions onJoined={setActiveGroup} allowJoin={isLocalNetwork} networkNotice={QR_NETWORK_NOTICE} />
                  {enterpriseRole === 'Student' && renderGroupTaskCard()}
                </div>

                {joinError && <div className="chat-error">{joinError}</div>}

                <div className="workspace-grid">
                  <MessagePanel
                    group={group}
                    messages={messages}
                    members={members}
                    connection={connection}
                    speakers={speakers}
                    onVoiceSent={onVoiceSent}
                    currentUser={currentUser}
                    onUserNameChange={updateUserName}
                    onFileCreated={onFileCreated}
                  />
                  <InvitePanel group={group} isLocalNetwork={isLocalNetwork} />
                </div>
                <section style={{ marginTop: 18 }}>
                  <div className="section-head"><div><div className="eyebrow">VOICE NOTES</div><h2>Record or listen to a note</h2></div></div>
                  <div className="workspace-grid">
                    <VoicePanel group={group} messages={messages} members={members} connection={connection} speakers={speakers} onVoiceSent={onVoiceSent} currentUser={currentUser} />
                  </div>
                </section>
                {enterpriseRole === 'Student' && <div className="group-study-tools-grid">{renderGroupPollCard()}</div>}
              </>
            ) : isMessaging ? (
              <section aria-label="Study Pod Chat setup" style={{ maxWidth: 760, margin: '0 auto', padding: 24, border: '1px solid #d8e0d8', borderRadius: 14, background: '#fff' }}>
                <div className="eyebrow">LOCAL PEER LEARNING</div>
                <h2 style={{ margin: '8px 0', color: '#111827' }}>Group Chat &amp; Files</h2>
                <p style={{ color: '#475569' }}>Create a group, chat, share files, and send voice notes.</p>
                <GroupActions onJoined={setActiveGroup} allowJoin={isLocalNetwork} networkNotice={QR_NETWORK_NOTICE} />
                {enterpriseRole === 'Student' && <div className="group-study-tools-grid" style={{ marginTop: 14 }}>{renderGroupTaskCard()}{renderGroupPollCard()}</div>}
              </section>
            ) : (
              <>
                <div className="section-head">
                  <div>
                    <div className="eyebrow">BUILT FOR THE FIELD</div>
                    <h2>Everything your team needs</h2>
                  </div>
                  <span className="section-note">A LOCAL-FIRST TOOLKIT</span>
                </div>
                <div className="feature-grid">
                  {features.map(feature => (
                    <FeatureCard
                      key={feature.id}
                      feature={feature}
                      onClick={() => selectFeature(feature.id)}
                    />
                  ))}
                </div>
              </>
            )
          )}

          {/* ── Coming-soon placeholder ──────────────────────── */}
            {!isKnownFeature && (
            <section className="placeholder">
              <div className="placeholder-icon">{chosenFeature.icon}</div>
              <div className="eyebrow">FEATURE MODULE / IN DEVELOPMENT</div>
              <h2>{chosenFeature.label}</h2>
              <p>{chosenFeature.description}. This module is reserved in the foundation and is not implemented yet.</p>
              <span className="tag">COMING SOON</span>
            </section>
          )}

          <footer>
            <span>© 2026 GROUNDLINK EDU</span>
            <span>PEER LEARNING, EVEN OFFLINE <b>↗</b></span>
          </footer>
        </div>
      </main>
    </div>
  );
}
