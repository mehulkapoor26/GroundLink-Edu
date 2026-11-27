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
import EmergencySOSPanel from '../features/emergency-sos/EmergencySOSPanel.jsx';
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
import CampusVectorNav from "../components/CampusVectorNav";

const ACTIVE_GROUP_KEY = 'groundlink-active-group-id';
const GE_AUDIT_KEY = 'groundlink-ge-enterprise-audit';

export default function App() {
  const initialCode = new URLSearchParams(window.location.search).get('join');
  const [active, setActive] = useState(() => {
    if (initialCode) return 'messaging';
    try {
      return window.localStorage.getItem('groundlink-active-tab') || 'messaging';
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
  const [governanceOpen, setGovernanceOpen] = useState(false);
  const [enterpriseAudit, setEnterpriseAudit] = useState(() => { try { return JSON.parse(localStorage.getItem(GE_AUDIT_KEY) || '[]'); } catch { return []; } });
  const [enterpriseStatus, setEnterpriseStatus] = useState({ connector: 'Gemini Enterprise (Google Cloud) • Offline Grounded Mode', syncStatus: 'QUEUED_OFFLINE_GE_SYNC', queued: 0 });
  const [cohortSummary, setCohortSummary] = useState([]);
  const [mobileNav, setMobileNav]     = useState(false);
  const [joinError, setJoinError]     = useState('');
  const onMembers = useCallback(count => setMembersOnline(count), []);
  const [currentUser, setCurrentUser] = useState(() => {
    const guestName = `Guest ${Math.floor(10 + Math.random() * 89)}`;
    try {
      return window.localStorage.getItem('groundlink-display-name') ||
        window.sessionStorage.getItem('groundlink-name') || guestName;
    } catch { return guestName; }
  });
  const userName = useRef(currentUser);
  const joinedRef = useRef(false);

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
      if (privileged) {
        try {
          const rows = await api('/enterprise/audit', { headers: { 'X-Enterprise-Role': enterpriseRole } });
          if (mounted) {
            const local = (() => { try { return JSON.parse(localStorage.getItem(GE_AUDIT_KEY) || '[]'); } catch { return []; } })();
            const combined = [...rows, ...local].filter((row, index, all) => all.findIndex(other => other.hash ? other.hash === row.hash : other.timestamp === row.timestamp && other.action === row.action && other.actor === row.actor) === index).slice(0, 100);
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
  }, [enterpriseRole]);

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

  const isMessaging       = active === 'messaging';
  const isVoiceTab        = active === 'voice-messages';
  const isQrJoining       = active === 'qr-joining';
  const isEmergencySos    = active === 'emergency-sos';
  const isQrAttendance    = active === 'qr-attendance';
  const isAdminDashboard  = active === 'admin-dashboard';
  const isKnownFeature    = isMessaging || isVoiceTab || isQrJoining || isEmergencySos || isQrAttendance || isAdminDashboard;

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
            <label className="network-pill" style={{ gap: 7 }}>ROLE
              <select aria-label="Enterprise role" value={enterpriseRole} onChange={event => setEnterpriseRole(event.target.value)} style={{ border: 0, background: 'transparent', color: 'inherit', font: 'inherit', maxWidth: 155 }}>
                <option>Student</option><option>TA / Lab Mentor</option><option>Faculty / Dean Admin</option>
              </select>
            </label>
            <button type="button" className="network-pill" onClick={() => setGovernanceOpen(value => !value)} aria-expanded={governanceOpen}>GE Governance</button>
            <div className="network-pill">
              <span className={`status-pulse ${health ? '' : 'offline'}`} />
              {health ? 'LOCAL SERVER ONLINE' : 'SERVER UNAVAILABLE'}
            </div>
            <div className="profile-avatar">GL</div>
          </div>
        </header>

        <div className="page-content">
          {governanceOpen && <section style={{ marginBottom: 18, padding: 18, border: '1px solid #40513f', borderRadius: 10, background: '#111811', color: '#e3ebe4' }} aria-label="Gemini Enterprise governance and audit">
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 12, alignItems: 'center' }}>
              <div><div className="eyebrow">GEMINI ENTERPRISE GOVERNANCE</div><strong>{enterpriseStatus.connector}</strong></div>
              <span className="network-pill">Offline Sync Queue · {enterpriseStatus.queued || 0} · {enterpriseStatus.syncStatus}</span>
            </div>
            <div style={{ marginTop: 16 }}><strong>Cohort Bottleneck Summary</strong>
              {cohortSummary.length ? <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 8, marginTop: 8 }}>{cohortSummary.map(item => <div key={item.tag} style={{ padding: 10, border: '1px solid #344333', borderRadius: 6 }}>{item.tag}: {item.open} open · {item.resolved} resolved</div>)}</div> : <p style={{ color: '#aab5aa' }}>No locally cached cohort beacons yet.</p>}
            </div>
            <div style={{ marginTop: 16, overflowX: 'auto' }}><strong>Enterprise Audit Log</strong>
              {enterpriseRole === 'Student' ? <p style={{ color: '#c6f08e' }}>Audit entries are restricted to TA / Lab Mentor and Faculty / Dean Admin roles.</p> : <table style={{ width: '100%', marginTop: 8, borderCollapse: 'collapse', fontSize: 11 }}><thead><tr>{['Timestamp', 'Actor', 'Role', 'Action', 'Rubric ID', 'GE Sync'].map(label => <th key={label} style={{ padding: 8, textAlign: 'left', borderBottom: '1px solid #40513f' }}>{label}</th>)}</tr></thead><tbody>{enterpriseAudit.map((row, index) => <tr key={row.hash || `${row.timestamp}-${index}`}><td style={{ padding: 8 }}>{new Date(row.timestamp).toLocaleString()}</td><td style={{ padding: 8 }}>{row.actor}</td><td style={{ padding: 8 }}>{row.role}</td><td style={{ padding: 8 }}>{row.action}</td><td style={{ padding: 8 }}>{row.rubricRef || '—'}</td><td style={{ padding: 8 }}>{row.syncStatus}</td></tr>)}</tbody></table>}
            </div>
          </section>}
          {/* ── Hero (always visible) ────────────────────────── */}
          <section className="hero">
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
          </section>

          {/* ── Admin Dashboard tab ──────────────────────────── */}
          {isAdminDashboard && (
            <AdminDashboard />
          )}

          {/* ── QR Attendance tab ────────────────────────────── */}
          {isQrAttendance && (
            <>
              <div className="section-head">
                <div>
                  <div className="eyebrow">YOUR ACTIVE SPACE</div>
                  <h2>Lab Station &amp; Attendance Check-In</h2>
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
          {!isAdminDashboard && !isQrAttendance && (
            group ? (
              <>
                <div className="section-head">
                  <div>
                    <div className="eyebrow">YOUR ACTIVE SPACE</div>
                    <h2>{isEmergencySos ? 'Live Doubt & Fieldwork Beacons' : isVoiceTab ? 'Offline Doubt Discussion & Viva Notes' : 'Study Pod / Lab Cohort'}</h2>
                  </div>
                  <div className="member-count">
                    <span className="status-pulse" />{membersOnline} online
                  </div>
                </div>

                {joinError && <div className="chat-error">{joinError}</div>}

                {/* Messaging tab */}
                {isMessaging && (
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
                    />
                    <InvitePanel group={group} />
                  </div>
                )}

                {/* Offline voice discussion tab */}
                {isVoiceTab && (
                  <div className="workspace-grid">
                    <VoicePanel
                      group={group}
                      messages={messages}
                      members={members}
                      connection={connection}
                      speakers={speakers}
                      onVoiceSent={onVoiceSent}
                      currentUser={currentUser}
                    />
                  </div>
                )}

                {/* Emergency SOS tab */}
                {isEmergencySos && (
                  <EmergencySOSPanel group={group} onMembers={onMembers} governanceRole={enterpriseRole} onAudit={logLocalEnterpriseAudit} />
                )}

                {/* QR Joining tab */}
                {isQrJoining && (
                  <div className="workspace-grid">
                    <InvitePanel group={group} />
                  </div>
                )}
              </>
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
                {isEmergencySos && <EmergencySOSPanel group={null} governanceRole={enterpriseRole} onAudit={logLocalEnterpriseAudit} />}
              </>
            )
          )}

          {/* ── Coming-soon placeholder ──────────────────────── */}
          {chosenFeature?.id === "offline-directions" && <CampusVectorNav enterpriseRole={enterpriseRole} onAudit={logLocalEnterpriseAudit} />}
            {!isKnownFeature && chosenFeature?.id !== "offline-directions" && (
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
