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
  cacheGroup, cacheMessage, getCachedGroup, getCachedGroupByCode,
  getCachedMessages, getVoiceNote, mergeMessages, updateVoiceNote,
} from '../services/localDb.js';
import {
  broadcastPendingVoiceNotes, resetInterruptedVoiceNotes, syncPendingVoiceNotes,
} from '../services/voiceNotes.js';

const ACTIVE_GROUP_KEY = 'groundlink-active-group-id';
const GE_AUDIT_KEY = 'groundlink-ge-enterprise-audit';
const GE_DOUBTS_KEY = 'groundlink-ge-doubts';
const GE_DOUBT_OUTBOX_KEY = 'groundlink-ge-doubt-outbox';
const GE_RUBRICS_KEY = 'groundlink-ge-rubrics';
const GE_RUBRIC_OUTBOX_KEY = 'groundlink-ge-rubric-outbox';
const CHECKLIST_STORAGE_KEY = 'groundlink-study-checklist';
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
function persistLocalDoubts(value) { try { localStorage.setItem(GE_DOUBTS_KEY, JSON.stringify(value)); } catch { /* in-memory state remains available for this session */ } }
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
function syncLabel(status) { return status === 'QUEUED_OFFLINE_GE_SYNC' ? 'Waiting offline' : status === 'LOCAL_DEMO' ? 'Sample' : status === 'SYNCED_GE_CLOUD' ? 'Synced' : 'Local'; }
function roleLabel(role) { return role === 'TA / Lab Mentor' ? 'Teacher' : role === 'Faculty / Dean Admin' ? 'Dean' : role; }

export default function App() {
  const initialCode = new URLSearchParams(window.location.search).get('join');
  const [active, setActive] = useState(() => {
    if (initialCode) return 'messaging';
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
  const [enterpriseRole, setEnterpriseRole] = useState(() => { try { return localStorage.getItem('groundlink-ge-role') || 'Student'; } catch { return 'Student'; } });
  const [rubricPreviewCategory, setRubricPreviewCategory] = useState('DSA & Coding');
  const [rubricDoubt, setRubricDoubt] = useState('');
  const [rubrics, setRubrics] = useState(() => {
    try { return { ...GE_RUBRIC_PREVIEW, ...JSON.parse(localStorage.getItem(GE_RUBRICS_KEY) || '{}') }; } catch { return GE_RUBRIC_PREVIEW; }
  });
  const [rubricEditor, setRubricEditor] = useState({ rubricRef: GE_RUBRIC_PREVIEW['DSA & Coding'].rubricRef, module: GE_RUBRIC_PREVIEW['DSA & Coding'].module, checkpoint: '', promptRule: GE_RUBRIC_PREVIEW['DSA & Coding'].promptRule, checkpointIndex: 'new' });
  const [rubricVaultCategory, setRubricVaultCategory] = useState('DSA & Coding');
  const [rubricSaveMessage, setRubricSaveMessage] = useState('');
  const [personalChecklist, setPersonalChecklist] = useState(loadChecklist);
  const [personalChecklistInput, setPersonalChecklistInput] = useState('');
  const [groupWorkspaceState, setGroupWorkspaceState] = useState({ key: '', checklist: [], polls: [], checklistUpdatedAt: 0, pollsUpdatedAt: 0 });
  const [groupChecklistInput, setGroupChecklistInput] = useState('');
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState(['', '']);
  const [sampleDataMessage, setSampleDataMessage] = useState('');
  const [doubts, setDoubts] = useState(readLocalDoubts);
  const [teacherDrafts, setTeacherDrafts] = useState({});
  const [enterpriseAudit, setEnterpriseAudit] = useState(() => { try { return JSON.parse(localStorage.getItem(GE_AUDIT_KEY) || '[]'); } catch { return []; } });
  const [enterpriseStatus, setEnterpriseStatus] = useState({ connector: 'Gemini Enterprise (Google Cloud) • Offline Grounded Mode', syncStatus: 'QUEUED_OFFLINE_GE_SYNC', queued: 0 });
  const [cohortSummary, setCohortSummary] = useState([]);
  const [mobileNav, setMobileNav]     = useState(false);
  const [joinError, setJoinError]     = useState('');
  const [currentUser, setCurrentUser] = useState(() => {
    const guestName = `Guest ${Math.floor(10 + Math.random() * 89)}`;
    try {
      return window.localStorage.getItem('groundlink-display-name') ||
        window.sessionStorage.getItem('groundlink-name') || guestName;
    } catch { return guestName; }
  });
  const userName = useRef(currentUser);
  const joinedRef = useRef(false);
  const applyGroupWorkspaceRef = useRef(null);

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
        const outbox = (() => { try { return JSON.parse(localStorage.getItem(GE_DOUBT_OUTBOX_KEY) || '[]'); } catch { return []; } })();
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
        localStorage.setItem(GE_DOUBT_OUTBOX_KEY, JSON.stringify(remaining));
        const remote = await api('/enterprise/doubts', { headers: { 'X-Enterprise-Role': enterpriseRole, 'X-Enterprise-Actor': currentUser } });
        if (mounted) setDoubts(current => {
          const merged = mergeDoubts(current, [...synced, ...remote]);
          persistLocalDoubts(merged);
          return merged;
        });
      } catch { /* local doubt queue is the offline source of truth */ }
      try {
        const rubricQueue = (() => { try { return JSON.parse(localStorage.getItem(GE_RUBRIC_OUTBOX_KEY) || '[]'); } catch { return []; } })();
        const unsynced = [];
        for (const item of rubricQueue) {
          try {
            const saved = await api('/enterprise/rubrics', { method: 'PUT', headers: { 'X-Enterprise-Role': item.role, 'X-Enterprise-Actor': item.actor }, body: JSON.stringify(item.rubric) });
            item.rubric = saved;
          } catch { unsynced.push(item); }
        }
        localStorage.setItem(GE_RUBRIC_OUTBOX_KEY, JSON.stringify(unsynced));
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
            const local = (() => { try { return JSON.parse(localStorage.getItem(GE_AUDIT_KEY) || '[]'); } catch { return []; } })();
            const combined = [...rows, ...local].filter((row, index, all) => all.findIndex(other =>
              (row.hash && other.hash && other.hash === row.hash) ||
              (row.details?.doubtId && other.details?.doubtId === row.details.doubtId && other.action === row.action && other.actor === row.actor)
            ) === index).slice(0, 100);
            setEnterpriseAudit(combined);
            try { localStorage.setItem(GE_AUDIT_KEY, JSON.stringify(combined)); } catch { /* audit API remains available when storage is full */ }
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
        try { localStorage.setItem(GE_AUDIT_KEY, JSON.stringify(next)); } catch { /* best-effort browser mirror */ }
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
      ? api(`/groups/${encodeURIComponent(initialCode)}/join`, { method: 'POST', body: JSON.stringify({}) })
      : savedGroupId
        ? api(`/groups/id/${encodeURIComponent(savedGroupId)}`)
        : Promise.resolve(null);
    const restore = restoreOnline.catch(async () => initialCode
      ? getCachedGroupByCode(initialCode)
      : getCachedGroup(savedGroupId));

    restore.then(restoredGroup => {
      if (mounted && restoredGroup) setActiveGroup(restoredGroup);
    }).catch(() => {});
    return () => { mounted = false; };
  }, [initialCode, setActiveGroup]);

  // ── Single socket subscription — lives as long as group is active ─
  // This runs once per group.code change, not per tab switch.
  // Both MessagePanel and VoicePanel read from the shared state below.
  useEffect(() => {
    if (!group) return;
    let mounted = true;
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
            setJoinError('');
            sessionStorage.setItem('groundlink-name', result.member.name);
            userName.current = result.member.name;
            setCurrentUser(result.member.name);
            if (result.workspace) applyGroupWorkspaceRef.current?.({ ...result.workspace, groupCode: group.code });
            syncAndPublish();
          } else {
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

    const onMemberUpdate = list => {
      if (!mounted) return;
      setMembers(list);
      setMembersOnline(list.length);
    };

    const onConnect    = () => { if (mounted) { setConnection(!group.localOnly); if (!group.localOnly) joinSocketGroup(); } };
    const onDisconnect = () => { joinedRef.current = false; if (mounted) setConnection(false); };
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
      socket.off('voice:speaking', onSpeaking);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      joinedRef.current = false;
    };
  }, [group]);

  // ── Optimistic append for voice messages sent from this client ───
  const onVoiceSent = useCallback(message => {
    if (message?.groupCode === group?.code) {
      setMessages(current => mergeMessages(current, [message]));
      cacheMessage(message).catch(() => {});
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
  }, []);

  // ── Sidebar navigation ───────────────────────────────────────────
  const chosenFeature = useMemo(
    () => features.find(item => item.id === active) || features[0],
    [active]
  );

  function selectFeature(id) {
    setActive(id);
    setMobileNav(false);
    try { window.localStorage.setItem('groundlink-active-tab', id); } catch {}
  }

  function logLocalEnterpriseAudit(action, { rubricRef = '', syncStatus = 'QUEUED_OFFLINE_GE_SYNC', details = {} } = {}) {
    window.dispatchEvent(new CustomEvent('groundlink:enterprise-audit', { detail: { timestamp: new Date().toISOString(), actor: currentUser, role: enterpriseRole, action, rubricRef, syncStatus, details } }));
  }

  function queueDoubtAction(action) {
    try {
      const queued = JSON.parse(localStorage.getItem(GE_DOUBT_OUTBOX_KEY) || '[]');
      localStorage.setItem(GE_DOUBT_OUTBOX_KEY, JSON.stringify([...queued, action]));
    } catch { /* Local doubt state remains saved even if the outbox is unavailable. */ }
  }

  async function submitDoubtToTeacher(event) {
    event.preventDefault();
    const text = rubricDoubt.trim();
    if (!text || enterpriseRole !== 'Student') return;
    const now = new Date().toISOString();
    const id = `doubt-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}`;
    const doubt = { id, studentName: currentUser, category: rubricPreviewCategory, doubtText: text, groundedHint: selectedRubric.hint, rubricRef: selectedRubric.rubricRef, rubricCheckpoint: selectedRubric.checkpoints?.[0] || selectedRubric.checkpoint, rubricCheckpoints: selectedRubric.checkpoints, rubricModule: selectedRubric.module, rubricPromptRule: selectedRubric.promptRule, status: 'open', teacherAnswer: '', teacherName: '', createdAt: now, updatedAt: now, syncStatus: 'QUEUED_OFFLINE_GE_SYNC' };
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
        const queue = JSON.parse(localStorage.getItem(GE_RUBRIC_OUTBOX_KEY) || '[]');
        localStorage.setItem(GE_RUBRIC_OUTBOX_KEY, JSON.stringify([...queue, { rubric, actor: currentUser, role: enterpriseRole }]));
      } catch { /* The current in-memory and local rubric copy remains active. */ }
      setRubricSaveMessage('Saved offline. This checkpoint will sync to the backend when it is reachable.');
    }
  }

  const groupStorageId = group ? encodeURIComponent(group.code || group.id) : '';
  const groupChecklistKey = groupStorageId ? `groundlink-study-checklist:group:${groupStorageId}` : '';
  const groupPollsKey = groupStorageId ? `groundlink-group-polls:${groupStorageId}` : '';
  const groupChecklistTimeKey = groupStorageId ? `groundlink-group-checklist-updated:${groupStorageId}` : '';
  const groupPollsTimeKey = groupStorageId ? `groundlink-group-polls-updated:${groupStorageId}` : '';
  const fallbackWorkspace = groupChecklistKey ? {
    key: groupChecklistKey,
    checklist: loadChecklist(groupChecklistKey),
    polls: loadList(groupPollsKey),
    checklistUpdatedAt: loadTimestamp(groupChecklistTimeKey),
    pollsUpdatedAt: loadTimestamp(groupPollsTimeKey),
  } : { key: '', checklist: [], polls: [], checklistUpdatedAt: 0, pollsUpdatedAt: 0 };
  const groupWorkspace = groupWorkspaceState.key === groupChecklistKey ? groupWorkspaceState : fallbackWorkspace;
  const groupChecklist = groupChecklistKey ? groupWorkspace.checklist.map(item => ({ ...item, createdBy: item.createdBy || currentUser, completedBy: Array.isArray(item.completedBy) ? item.completedBy : item.done ? [item.createdBy || currentUser] : [] })) : [];
  const groupPolls = groupWorkspace.polls;
  useEffect(() => { setGroupChecklistInput(''); setPollQuestion(''); setPollOptions(['', '']); }, [groupChecklistKey]);
  function persistGroupWorkspace(workspace) {
    try {
      localStorage.setItem(groupChecklistKey, JSON.stringify(workspace.checklist));
      localStorage.setItem(groupPollsKey, JSON.stringify(workspace.polls));
      localStorage.setItem(groupChecklistTimeKey, String(workspace.checklistUpdatedAt || 0));
      localStorage.setItem(groupPollsTimeKey, String(workspace.pollsUpdatedAt || 0));
    } catch { /* Keep the current group workspace in memory if storage is full. */ }
  }
  function publishGroupWorkspace(workspace) {
    if (!group || group.localOnly || !joinedRef.current || !socket.connected) return;
    socket.emit('group:workspace:update', {
      groupCode: group.code,
      checklist: workspace.checklist,
      polls: workspace.polls,
      checklistUpdatedAt: workspace.checklistUpdatedAt,
      pollsUpdatedAt: workspace.pollsUpdatedAt,
    }, result => { if (result?.ok && result.workspace) applyGroupWorkspace(result.workspace); });
  }
  function applyGroupWorkspace(incoming) {
    if (!incoming || !groupChecklistKey || String(incoming.groupCode || '').toUpperCase() !== String(group?.code || '').toUpperCase()) return;
    const local = groupWorkspaceState.key === groupChecklistKey ? groupWorkspaceState : fallbackWorkspace;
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
  function savePersonalChecklist(next) {
    setPersonalChecklist(next);
    try { localStorage.setItem(CHECKLIST_STORAGE_KEY, JSON.stringify(next)); } catch { /* keep tasks in memory for this session */ }
  }
  function saveGroupChecklist(next) {
    if (!groupChecklistKey) return;
    const workspace = { ...groupWorkspace, key: groupChecklistKey, checklist: next, checklistUpdatedAt: Date.now() };
    setGroupWorkspaceState(workspace);
    persistGroupWorkspace(workspace);
    publishGroupWorkspace(workspace);
  }
  function saveGroupPolls(next) {
    if (!groupChecklistKey) return;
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
    if (!text || !groupChecklistKey) return;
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
              <select aria-label="Your role" value={enterpriseRole} onChange={event => setEnterpriseRole(event.target.value)} style={{ border: 0, background: 'transparent', color: 'inherit', font: 'inherit', maxWidth: 155 }}>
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
              <GroupActions onJoined={setActiveGroup} />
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
          </section>}

          {isLabConsole && <section aria-label="Lab and Dean Console" style={{ display: 'grid', gap: 14 }}>
            <div className="section-head"><div><div className="eyebrow">LAB TOOLS · SAVED ON THIS DEVICE</div><h1>Lab &amp; Dean Console</h1><p style={{ margin: '5px 0 0', color: '#718073' }}>Check in, plan study tasks, and review class activity.</p></div></div>

            {enterpriseRole === 'Student' && <div className="checklist-grid">
              <article style={{ padding: 20, border: '1px solid #d8e0d8', borderRadius: 12, background: '#fff', color: '#111827' }}>
                <div className="eyebrow">JUST FOR YOU</div><h2 style={{ margin: '4px 0 12px', color: '#111827' }}>Personal Checklist</h2>
                <form onSubmit={addPersonalChecklistItem} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}><input value={personalChecklistInput} onChange={event => setPersonalChecklistInput(event.target.value)} placeholder="Add a personal task" maxLength={140} style={{ ...toolInputStyle, flex: '1 1 220px' }}/><button type="submit" style={toolButtonStyle}>Add Task</button><button type="button" onClick={() => savePersonalChecklist([])} style={toolButtonStyle}>Clear Personal</button></form>
                {renderChecklistItems(personalChecklist, savePersonalChecklist, 'Personal Checklist')}
              </article>
              <article style={{ padding: 20, border: '1px solid #d8e0d8', borderRadius: 12, background: '#fff', color: '#111827' }}>
                <div className="eyebrow">SHARED WITH THIS GROUP</div><h2 style={{ margin: '4px 0 12px', color: '#111827' }}>Group Checklist</h2>
                {groupChecklistKey ? <><form onSubmit={addGroupChecklistItem} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}><input value={groupChecklistInput} onChange={event => setGroupChecklistInput(event.target.value)} placeholder="Add a group task" maxLength={140} style={{ ...toolInputStyle, flex: '1 1 220px' }}/><button type="submit" style={toolButtonStyle}>Add Task</button><button type="button" onClick={() => saveGroupChecklist(groupChecklist.filter(task => task.createdBy !== currentUser))} style={toolButtonStyle}>Clear My Tasks</button></form><p className="group-study-note">You can check off anyone’s task. You can remove only your tasks.</p>{renderChecklistItems(groupChecklist, saveGroupChecklist, 'Group Checklist', { groupScoped: true })}</> : <p style={{ color: '#64748b', fontSize: 11 }}>Join or create a group to see its checklist.</p>}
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
              <QrAttendancePanel group={group} />
            </>
          )}

          {/* ── Group workspace panels ───────────────────────── */}
          {isMessaging && (
            group ? (
              <>
                <div className="section-head"><div><div className="eyebrow">LOCAL PEER LEARNING</div><h2>Group Chat &amp; Files</h2><p className="tab-subtitle">Chat, invite classmates, share files, and send voice notes.</p></div><div className="member-count"><span className="status-pulse" />{membersOnline} online</div></div>
                <GroupActions onJoined={setActiveGroup} />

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
                  <InvitePanel group={group} />
                </div>
                <section style={{ marginTop: 18 }}>
                  <div className="section-head"><div><div className="eyebrow">VOICE NOTES</div><h2>Record or listen to a note</h2></div></div>
                  <div className="workspace-grid">
                    <VoicePanel group={group} messages={messages} members={members} connection={connection} speakers={speakers} onVoiceSent={onVoiceSent} currentUser={currentUser} />
                  </div>
                </section>
                {enterpriseRole === 'Student' && <div className="group-study-tools-grid">
                  <section aria-label="Group Checklist" className="group-study-card">
                    <div className="group-study-card-heading"><div><div className="eyebrow">SHARED WITH THIS GROUP</div><h2>Group Checklist</h2></div><small>{group.name}</small></div>
                    <form onSubmit={addGroupChecklistItem} className="group-task-form"><input value={groupChecklistInput} onChange={event => setGroupChecklistInput(event.target.value)} placeholder="Add a group task" maxLength={140} /><button type="submit" className="button button-primary">Add Task</button><button type="button" className="button button-secondary" onClick={() => saveGroupChecklist(groupChecklist.filter(task => task.createdBy !== currentUser))}>Clear My Tasks</button></form>
                    <p className="group-study-note">You can check off anyone’s task. Only its creator can remove it.</p>
                    {renderChecklistItems(groupChecklist, saveGroupChecklist, 'Group Checklist', { groupScoped: true })}
                  </section>

                  <section aria-label="Group Polls" className="group-study-card">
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
                  </section>
                </div>}
              </>
            ) : isMessaging ? (
              <section aria-label="Study Pod Chat setup" style={{ maxWidth: 760, margin: '0 auto', padding: 24, border: '1px solid #d8e0d8', borderRadius: 14, background: '#fff' }}>
                <div className="eyebrow">LOCAL PEER LEARNING</div>
                <h2 style={{ margin: '8px 0', color: '#111827' }}>Group Chat &amp; Files</h2>
                <p style={{ color: '#475569' }}>Create a group, chat, share files, and send voice notes.</p>
                <GroupActions onJoined={setActiveGroup} />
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
