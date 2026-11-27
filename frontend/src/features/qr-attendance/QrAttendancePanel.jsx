import React, { useEffect, useState } from "react";
import QRCode from "qrcode";
import { resolveShareOrigin } from '../../utils/shareOrigin.js';
import { readEncryptedLocalRecord, writeEncryptedLocalRecord } from '../../services/offlineCrypto.js';

const API_BASE = "/api";
const STORAGE_KEY = "groundlink-qr-attendance-state";

function loadSavedState() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export default function QrAttendancePanel({ group, role = 'Student', isLocalNetwork = true }) {
  const saved = loadSavedState();
  const params = new URLSearchParams(window.location.search);
  const urlAttendanceCode = (params.get("attendance") || "").trim().toUpperCase();
  const urlGroupId = (params.get("groupId") || "").trim();

  const [groupId, setGroupId] = useState(() =>
    group?.id ? String(group.id) : urlGroupId || saved?.groupId || "1"
  );
  const [title, setTitle] = useState(() => saved?.title || "Class Check-In");
  const [subjectName, setSubjectName] = useState(() => saved?.subjectName || saved?.session?.subjectName || "");
  const [session, setSession] = useState(() => saved?.session || null);
  const [activeSessions, setActiveSessions] = useState(() => saved?.session && saved.session.isActive !== false && saved.session.status !== 'closed' ? [saved.session] : []);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [qrTargetUrl, setQrTargetUrl] = useState("");
  const [qrTargetStatus, setQrTargetStatus] = useState('');
  const [copiedQrUrl, setCopiedQrUrl] = useState(false);

  const [sessionCode, setSessionCode] = useState(
    () => urlAttendanceCode || saved?.sessionCode || saved?.session?.sessionCode || ""
  );
  const [memberName, setMemberName] = useState("");
  const [attendees, setAttendees] = useState(() => saved?.attendees || []);
  const [storageReady, setStorageReady] = useState(false);

  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const canCreateSession = role === 'Teacher' || role === 'Dean';

  useEffect(() => {
    let active = true;
    readEncryptedLocalRecord(STORAGE_KEY, null, 'attendance').then(value => {
      if (!active) return;
      if (value && typeof value === 'object') {
        if (!group?.id && !urlGroupId && value.groupId) setGroupId(String(value.groupId));
        if (value.title) setTitle(value.title);
        if (value.subjectName) setSubjectName(value.subjectName);
        if (value.session) setSession(value.session);
        if (!urlAttendanceCode && value.sessionCode) setSessionCode(value.sessionCode);
        if (Array.isArray(value.attendees)) setAttendees(value.attendees);
        if (value.session && value.session.isActive !== false && value.session.status !== 'closed') setActiveSessions([value.session]);
      }
    }).catch(() => {}).finally(() => { if (active) setStorageReady(true); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (group?.id) {
      setGroupId(String(group.id));
    }
  }, [group?.id]);

  useEffect(() => {
    if (urlAttendanceCode) {
      setSessionCode(urlAttendanceCode);
      if (urlGroupId) setGroupId(urlGroupId);
      try {
        const cleanUrl = `${window.location.pathname}${window.location.hash || ""}`;
        window.history.replaceState({}, "", cleanUrl);
      } catch {
        // Ignore history restrictions
      }
    }
  }, [urlAttendanceCode, urlGroupId]);

  useEffect(() => {
    if (!storageReady) return;
    void writeEncryptedLocalRecord(STORAGE_KEY, { groupId, title, subjectName, session, sessionCode, attendees }, 'attendance').catch(() => {});
  }, [storageReady, groupId, title, subjectName, session, sessionCode, attendees]);

  useEffect(() => {
    if (!isLocalNetwork) return;
    let mounted = true;
    fetch(`${API_BASE}/attendance/sessions`).then(response => response.ok ? response.json() : []).then(sessions => {
      if (!mounted || !Array.isArray(sessions)) return;
      setActiveSessions(sessions.filter(item => item.status !== 'closed').map(item => ({ ...item, isActive: true, sessionCode: item.sessionCode })));
    }).catch(() => { /* The local session remains available from this device. */ });
    return () => { mounted = false; };
  }, [isLocalNetwork]);

  useEffect(() => {
    if (!urlAttendanceCode) return;
    const matchingSession = activeSessions.find(item => item.sessionCode === urlAttendanceCode);
    if (matchingSession) selectSession(matchingSession);
  }, [activeSessions, urlAttendanceCode]);

  useEffect(() => {
    if (!session?.sessionCode) {
      setQrDataUrl("");
      setQrTargetUrl("");
      setQrTargetStatus('');
      return;
    }
    let current = true;
    setQrDataUrl('');
    setQrTargetUrl('');
    setQrTargetStatus('Finding the current phone address…');
    resolveShareOrigin().then(base => {
      if (!current) return;
      if (!base) {
        setQrTargetStatus('Connect Mac to Wi-Fi or Hotspot to get a phone LAN IP—never use localhost on a phone');
        return;
      }
      const targetUrl = `${base}/?attendance=${encodeURIComponent(session.sessionCode)}&groupId=${encodeURIComponent(groupId || "1")}`;
      setQrTargetUrl(targetUrl);
      setQrTargetStatus('Attendance link ready for this local network.');
      QRCode.toDataURL(targetUrl, { width: 184, margin: 2, color: { dark: "#0a0d08", light: "#b7f337" } })
        .then(url => current && setQrDataUrl(url))
        .catch(() => current && setQrDataUrl(""));
    }).catch(() => { if (current) { setQrTargetUrl(''); setQrDataUrl(''); setQrTargetStatus('Connect Mac to Wi-Fi or Hotspot to get a phone LAN IP—never use localhost on a phone'); } });
    return () => { current = false; };
  }, [session?.sessionCode, groupId, isLocalNetwork]);

  async function copyQrTarget() {
    if (!qrTargetUrl) return;
    try { await navigator.clipboard.writeText(qrTargetUrl); }
    catch {
      const field = document.querySelector('[data-attendance-qr-url]');
      field?.focus(); field?.select(); document.execCommand?.('copy');
    }
    setCopiedQrUrl(true); window.setTimeout(() => setCopiedQrUrl(false), 1500);
  }

  async function handleCreateSession(e) {
    e.preventDefault();
    if (!canCreateSession) return;
    const cleanTitle = title.trim();
    const cleanSubject = subjectName.trim();
    if (!cleanTitle || !cleanSubject) {
      setStatus({ type: "error", text: "Enter a session name and subject." });
      return;
    }

    setLoading(true);
    setStatus(null);
    try {
      const res = await fetch(`${API_BASE}/attendance/createSession`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          groupId: Number(groupId) || 1,
          title: cleanTitle,
          subjectName: cleanSubject,
          groupCode: group?.code || '',
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setSession(data);
      setSubjectName(data.subjectName || cleanSubject);
      setActiveSessions(current => [data, ...current.filter(item => item.sessionCode !== data.sessionCode)]);
      setSessionCode(data.sessionCode || "");
      setAttendees([]);
      setStatus({
        type: "success",
        text: `Session "${data.title || cleanTitle}" created (Code: ${data.sessionCode}).`,
      });
    } catch {
      const generatedCode = Math.random().toString(36).substring(2, 8).toUpperCase();
      const localSession = {
        id: Date.now(),
        groupId: Number(groupId) || 1,
        title: cleanTitle,
        subjectName: cleanSubject,
        sessionCode: generatedCode,
        isActive: true,
      };
      setSession(localSession);
      setSubjectName(cleanSubject);
      setActiveSessions(current => [localSession, ...current]);
      setSessionCode(generatedCode);
      setAttendees([]);
      setStatus({
        type: "success",
        text: `Session "${cleanTitle}" ready with code ${generatedCode}.`,
      });
    } finally {
      setLoading(false);
    }
  }

  async function handleCheckIn(e) {
    e.preventDefault();
    const code = sessionCode.trim().toUpperCase();
    const name = memberName.trim();

    if (!code || !name) {
      setStatus({ type: "error", text: "Enter both Session Code and Member Name." });
      return;
    }

    if (session && session.sessionCode === code && session.isActive === false) {
      setStatus({ type: "error", text: "Invalid or closed attendance session." });
      return;
    }

    const alreadyCheckedIn = attendees.some(
      (item) => item.memberName.toLowerCase() === name.toLowerCase()
    );
    if (alreadyCheckedIn) {
      setStatus({ type: "error", text: `${name} has already checked in.` });
      return;
    }

    setLoading(true);
    setStatus(null);
    try {
      const res = await fetch(`${API_BASE}/attendance/checkIn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionCode: code, memberName: name }),
      });
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || "Check-in failed");
      }
      const record = await res.json();
      setAttendees((prev) => [
        ...prev,
        {
          id: record.id || Date.now(),
          memberName: record.memberName || name,
          subjectName: record.subjectName || session?.subjectName || activeSessions.find(item => item.sessionCode === code)?.subjectName || '',
          checkedInAt: record.checkedInAt || new Date().toISOString(),
        },
      ]);
      setActiveSessions(current => current.map(item => item.sessionCode === code ? { ...item, attendees: [...(item.attendees || []), { memberName: name, subjectName: item.subjectName, checkedInAt: new Date().toISOString() }] } : item));
      setMemberName("");
      setStatus({ type: "success", text: `${name} checked in!` });
    } catch (err) {
      const message = err?.message || "";
      if (
        message.toLowerCase().includes("already") ||
        message.toLowerCase().includes("duplicate")
      ) {
        setStatus({ type: "error", text: `${name} has already checked in.` });
        return;
      }
      setAttendees((prev) => [
        ...prev,
        {
          id: Date.now(),
          memberName: name,
          subjectName: session?.subjectName || activeSessions.find(item => item.sessionCode === code)?.subjectName || '',
          checkedInAt: new Date().toISOString(),
        },
      ]);
      setActiveSessions(current => current.map(item => item.sessionCode === code ? { ...item, attendees: [...(item.attendees || []), { memberName: name, subjectName: item.subjectName, checkedInAt: new Date().toISOString() }] } : item));
      setMemberName("");
      setStatus({ type: "success", text: `${name} checked in!` });
    } finally {
      setLoading(false);
    }
  }

  async function handleRefreshAttendees() {
    if (!session?.id) return;
    setLoading(true);
    try {
      const res = await fetch(`${API_BASE}/attendance/attendees/${session.id}`);
      if (!res.ok) throw new Error("Failed to refresh");
      const list = await res.json();
      if (Array.isArray(list)) {
        setAttendees(list);
      }
      setStatus({ type: "success", text: "Attendee list refreshed." });
    } catch {
      setStatus({
        type: "success",
        text: `Showing ${attendees.length} checked-in member(s).`,
      });
    } finally {
      setLoading(false);
    }
  }

  async function handleCloseSession() {
    if (!canCreateSession) return;
    if (!session?.id) return;
    setLoading(true);
    try {
      await fetch(`${API_BASE}/attendance/closeSession`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: session.id }),
      });
    } catch {
      // Ignore network fallback in local mode
    } finally {
      setSession((prev) => (prev ? { ...prev, isActive: false } : null));
      setActiveSessions(current => current.filter(item => item.sessionCode !== session.sessionCode));
      setStatus({ type: "success", text: "Attendance session closed." });
      setLoading(false);
    }
  }

  function handleResetSession() {
    setSession(null);
    setSessionCode("");
    setAttendees([]);
    setQrDataUrl("");
    setQrTargetUrl("");
    setStatus(null);
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  function selectSession(item) {
    setSession(item);
    setSessionCode(item.sessionCode || '');
    setSubjectName(item.subjectName || '');
    setAttendees(item.attendees || []);
    setStatus(null);
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleSaveBothToLaptop() {
    if (!session) return;

    const payload = {
      exportedAt: new Date().toISOString(),
      session,
      attendees,
    };

    downloadFile(
      `attendance-${session.sessionCode}.json`,
      JSON.stringify(payload, null, 2),
      "application/json"
    );

    const escapeCsv = (val) => `"${String(val ?? "").replace(/"/g, '""')}"`;
    const rows = [
      ["Subject Name", "Session Title", "Session Code", "Status", "Member Name", "Checked In At"],
      ...(attendees.length > 0
        ? attendees.map((item) => [
            session.subjectName || subjectName,
            session.title,
            session.sessionCode,
            session.isActive === false ? "Closed" : "Active",
            item.memberName,
            item.checkedInAt,
          ])
        : [[
            session.subjectName || subjectName,
            session.title,
            session.sessionCode,
            session.isActive === false ? "Closed" : "Active",
            "",
            "",
          ]]),
    ];
    const csvContent = rows.map((r) => r.map(escapeCsv).join(",")).join("\n");

    downloadFile(
      `attendance-${session.sessionCode}.csv`,
      csvContent,
      "text/csv;charset=utf-8;"
    );

    setStatus({
      type: "success",
      text: "Class report files saved to Downloads.",
    });
  }

  const inputStyle = {
    padding: "10px 12px",
    borderRadius: 8,
    border: "1px solid rgba(255,255,255,0.14)",
    background: "#12160f",
    color: "#f4f6f0",
    outline: "none",
  };

  const primaryBtnStyle = {
    padding: "10px 16px",
    borderRadius: 8,
    border: "none",
    background: "#b7f337",
    color: "#0a0d08",
    fontWeight: 600,
    cursor: "pointer",
  };

  const secondaryBtnStyle = {
    padding: "9px 14px",
    borderRadius: 8,
    border: "1px solid rgba(255,255,255,0.16)",
    background: "#161b12",
    color: "#e6ebe0",
    cursor: "pointer",
  };

  if (!isLocalNetwork) return <section style={{ padding: 20, border: '1px solid #574326', borderRadius: 12, background: '#17130c', color: '#f3e8c8' }}><strong>QR check-in is locked</strong><p style={{ margin: '8px 0 0', fontSize: 12 }}>QR attendance and QR group join only work on the same local/offline network.</p><p style={{ margin: '8px 0 0', fontSize: 12 }}>Make sure both devices are on the same hotspot or local Wi-Fi without client isolation, and open {qrTargetUrl || 'the host LAN address and port'}.</p>{qrTargetUrl && <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}><input data-attendance-qr-url readOnly value={qrTargetUrl} onFocus={event => event.target.select()} aria-label="Attendance URL" style={{ minWidth: 240, flex: '1 1 300px', padding: 8 }}/><button type="button" onClick={copyQrTarget}>{copiedQrUrl ? 'Copied' : 'Copy URL'}</button></div>}</section>;

  return (
    <section
      style={{
        background: "#0f130c",
        border: "1px solid rgba(255,255,255,0.1)",
        borderRadius: 14,
        padding: 20,
        color: "#f4f6f0",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <div>
          <div
            style={{
              fontSize: 11,
              letterSpacing: "0.08em",
              color: "#b7f337",
              fontWeight: 600,
            }}
          >
            CLASS & LAB CHECK-IN
          </div>
          <h3 style={{ margin: "4px 0 0", fontSize: 20 }}>Class Check-In</h3>
        </div>
        {session && canCreateSession && (
          <button type="button" onClick={handleResetSession} style={secondaryBtnStyle}>
            New / Clear
          </button>
        )}
      </div>

      {status && (
        <div
          style={{
            padding: "10px 14px",
            borderRadius: 8,
            marginBottom: 16,
            border:
              status.type === "error"
                ? "1px solid rgba(248,113,113,0.45)"
                : "1px solid rgba(183,243,55,0.4)",
            background:
              status.type === "error"
                ? "rgba(127,29,29,0.35)"
                : "rgba(183,243,55,0.12)",
            color: status.type === "error" ? "#fca5a5" : "#d9f99d",
          }}
        >
          {status.text}
        </div>
      )}

      {activeSessions.length > 0 && <div style={{ marginBottom: 20, padding: 14, border: '1px solid rgba(255,255,255,0.1)', borderRadius: 10, background: '#131810' }}><strong style={{ fontSize: 14 }}>Active Sessions</strong><div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', gap: 8, marginTop: 10 }}>{activeSessions.map(item => <button key={item.sessionCode} type="button" onClick={() => selectSession(item)} style={{ padding: 11, border: `1px solid ${session?.sessionCode === item.sessionCode ? '#b7f337' : 'rgba(255,255,255,0.12)'}`, borderRadius: 7, background: '#0f130c', color: '#f4f6f0', textAlign: 'left', cursor: 'pointer' }}><strong>{item.subjectName || 'General Class'}</strong><span style={{ display: 'block', marginTop: 4, color: '#aab4a3', fontSize: 11 }}>{item.title} · {item.sessionCode}</span></button>)}</div></div>}

      {canCreateSession && <form onSubmit={handleCreateSession} style={{ marginBottom: 24 }}>
        <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 10, color: "#dce3d5" }}>
          Start a Check-In
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <input
            type="number"
            value={groupId}
            onChange={(e) => setGroupId(e.target.value)}
            placeholder="Group number"
            style={{ ...inputStyle, width: 110 }}
          />
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Session Name"
            style={{ ...inputStyle, flex: 1, minWidth: 200 }}
          />
          <input type="text" value={subjectName} onChange={event => setSubjectName(event.target.value)} placeholder="Subject Name (e.g. DBMS)" maxLength={80} style={{ ...inputStyle, flex: 1, minWidth: 200 }} />
          <button type="submit" disabled={loading} style={primaryBtnStyle}>
            Create Session &amp; QR
          </button>
        </div>
      </form>}

      {session && (canCreateSession || (session.isActive !== false && session.status !== 'closed')) && (
        <div
          style={{
            background: "#131810",
            border: "1px solid rgba(255,255,255,0.1)",
            borderRadius: 12,
            padding: 16,
            marginBottom: 24,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 12,
            }}
          >
            <h4 style={{ margin: 0, fontSize: 17 }}>
              {session.subjectName || subjectName || 'Class'} · {session.title}{" "}
              <span
                style={{
                  color: session.isActive === false ? "#fca5a5" : "#b7f337",
                  fontSize: 13,
                }}
              >
                ({session.isActive === false ? "Closed" : "Active"})
              </span>
            </h4>
            <span
              style={{
                padding: "4px 10px",
                borderRadius: 999,
                background: "rgba(183,243,55,0.14)",
                color: "#b7f337",
                fontSize: 13,
                fontWeight: 700,
                letterSpacing: "0.06em",
              }}
            >
              CODE: {session.sessionCode}
            </span>
          </div>

          {qrDataUrl && (
            <div style={{ marginTop: 14 }}>
              <img
                src={qrDataUrl}
                alt="Attendance QR Code"
                width={176}
                height={176}
                style={{ borderRadius: 10, display: "block" }}
              />
              {qrTargetUrl && (
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 7, marginTop: 8, alignItems: 'center' }}>
                  <input data-attendance-qr-url readOnly value={qrTargetUrl} onFocus={event => event.target.select()} aria-label="Attendance URL" style={{ minWidth: 0, padding: 7, borderRadius: 5, border: '1px solid #39443a', background: '#090e0a', color: '#dce4dc', fontSize: 10 }}/>
                  <button type="button" className="button button-secondary" onClick={copyQrTarget}>{copiedQrUrl ? 'Copied' : 'Copy URL'}</button>
                </div>
              )}
              <p style={{ margin: '7px 0 0', fontSize: 11, color: '#9aa392', wordBreak: 'break-word' }}>Make sure both devices are on the same hotspot or local Wi-Fi without client isolation, and open {qrTargetUrl || 'the host LAN address and port'}.</p>
            </div>
          )}
          {session?.sessionCode && !qrDataUrl && qrTargetStatus && <div role="status" style={{ marginTop: 12, padding: 10, border: '1px solid #6b582e', borderRadius: 7, background: '#201a0d', color: '#f2dfaa', fontSize: 12 }}>{qrTargetStatus}</div>}

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 14 }}>
            <button
              type="button"
              onClick={handleRefreshAttendees}
              disabled={loading}
              style={secondaryBtnStyle}
            >
              Refresh List ({attendees.length})
            </button>
            {canCreateSession && <button type="button" onClick={handleCloseSession} disabled={loading || session.isActive === false} style={secondaryBtnStyle}>Close Session</button>}
            {canCreateSession && <button type="button" onClick={handleSaveBothToLaptop} disabled={!session} style={secondaryBtnStyle}>Download Class Report</button>}
          </div>

          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "#b9c2b0" }}>
          Checked-In Students
            </div>
            {attendees.length === 0 ? (
              <p style={{ margin: "6px 0 0", color: "#8d9685", fontSize: 14 }}>
                No check-ins yet.
              </p>
            ) : (
              <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                {attendees.map((item) => (
                  <li key={item.id} style={{ marginBottom: 4, fontSize: 14 }}>
                    <strong>{item.memberName}</strong>{" "}<span style={{ color: '#b7f337', fontSize: 12 }}>{item.subjectName || session.subjectName || subjectName}</span>{" "}
                    <span style={{ color: "#9aa392", fontSize: 12 }}>
                      — {new Date(item.checkedInAt).toLocaleTimeString()}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <form onSubmit={handleCheckIn}>
        <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 10, color: "#dce3d5" }}>
          Student Check-In
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <input
            type="text"
            value={sessionCode}
            onChange={(e) => setSessionCode(e.target.value.toUpperCase())}
            placeholder="Check-In Code"
            style={{ ...inputStyle, width: 150 }}
          />
          <input
            type="text"
            value={memberName}
            onChange={(e) => setMemberName(e.target.value)}
            placeholder="Student Name"
            style={{ ...inputStyle, flex: 1, minWidth: 220 }}
          />
          <button type="submit" disabled={loading} style={primaryBtnStyle}>
            Check In
          </button>
        </div>
      </form>
    </section>
  );
}
