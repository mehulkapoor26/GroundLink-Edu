/**
 * MessagePanel — live chat view (Messaging sidebar tab).
 *
 * Socket connection, group:join, and message/member/speaker state are
 * managed by App.jsx (lifted up) and passed in as props.  This prevents
 * the double group:join race that occurred when switching between the
 * Messaging and Walkie-Talkie tabs.
 */
import { useEffect, useRef, useState } from 'react';
import { socket } from '../../services/socket.js';
import AudioBubble from '../voice-messages/AudioBubble.jsx';
import TextToSpeech from '../voice-messages/TextToSpeech.jsx';
import WalkieTalkie from '../voice-messages/WalkieTalkie.jsx';
import SpeakingIndicator from '../voice-messages/SpeakingIndicator.jsx';
import RadioMode from '../voice-messages/RadioMode.jsx';
import { readEncryptedLocalRecord, writeEncryptedLocalRecord } from '../../services/offlineCrypto.js';

const initials = name => name.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase();
const NAME_STORAGE_KEY = 'groundlink-display-name';
const FILE_LIMIT_BYTES = 500 * 1024;
const FILES_STORAGE_KEY = groupCode => `groundlink-shared-files:${encodeURIComponent(groupCode)}`;
const FILE_QUEUE_KEY = groupCode => `groundlink-file-outbox:${encodeURIComponent(groupCode)}`;
const FILE_ACCEPT = '.pdf,.ppt,.pptx,.xls,.xlsx,.csv,.doc,.docx,.txt,image/*';

function fileScope(groupCode) { return `files:${groupCode}`; }
async function readList(key, groupCode) { try { const data = await readEncryptedLocalRecord(key, [], fileScope(groupCode)); return Array.isArray(data) ? data : []; } catch { return []; } }
async function saveList(key, groupCode, list) { try { await writeEncryptedLocalRecord(key, list, fileScope(groupCode)); return true; } catch { return false; } }
async function saveLocalFile(groupCode, file) {
  const key = FILES_STORAGE_KEY(groupCode);
  const files = await readList(key, groupCode);
  if (files.some(item => item.id === file.id)) return true;
  const usedBytes = files.reduce((sum, item) => sum + String(item.dataUrl || '').length, 0);
  if (usedBytes + file.dataUrl.length > 3_500_000) return false;
  return saveList(key, groupCode, [...files, file]);
}
function sendSharedFile(groupCode, file) {
  socket.timeout(5000).emit('file:share', file, (timeoutError, result) => {
    if (!timeoutError && result?.ok) {
      void readList(FILE_QUEUE_KEY(groupCode), groupCode).then(queue => saveList(FILE_QUEUE_KEY(groupCode), groupCode, queue.filter(item => item.id !== file.id)));
      return;
    }
    void readList(FILE_QUEUE_KEY(groupCode), groupCode).then(queue => {
      if (!queue.some(item => item.id === file.id)) return saveList(FILE_QUEUE_KEY(groupCode), groupCode, [...queue, file]);
    });
  });
}

function loadSavedName() {
  try {
    return (window.localStorage.getItem(NAME_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

export default function MessagePanel({
  group,
  messages,
  members,
  connection,
  speakers,
  onVoiceSent,
  currentUser,
  onUserNameChange,
  onFileCreated,
}) {
  const [text, setText] = useState('');
  const [displayName, setDisplayName] = useState(() => currentUser || loadSavedName());
  const [nameInput, setNameInput] = useState(() => currentUser || loadSavedName());
  const [nameSavedNotice, setNameSavedNotice] = useState(false);
  const [error, setError] = useState('');
  const gnaniAvailable = false;
  const bottom = useRef(null);

  // Cloud speech services are intentionally disabled in offline-only mode.

  useEffect(() => {
    if (currentUser && currentUser !== displayName) {
      setDisplayName(currentUser);
      setNameInput(currentUser);
    }
  }, [currentUser, displayName]);

  // Auto-scroll to newest message.
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    messages.filter(message => message.type === 'file').forEach(message => { void saveLocalFile(group.code, message); });
  }, [messages, group.code]);

  useEffect(() => {
    const flush = async () => {
      const queue = await readList(FILE_QUEUE_KEY(group.code), group.code);
      for (const file of queue) sendSharedFile(group.code, file);
    };
    socket.on('connect', flush);
    if (socket.connected) flush();
    return () => socket.off('connect', flush);
  }, [group.code]);

  function attachFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > FILE_LIMIT_BYTES) { setError('Choose a file smaller than 500 KB for offline sharing.'); return; }
    const reader = new FileReader();
    reader.onerror = () => setError('This file could not be read.');
    reader.onload = async () => {
      const record = { id: globalThis.crypto?.randomUUID?.() || `file-${Date.now()}-${Math.random().toString(36).slice(2)}`, type: 'file', groupCode: group.code, sender: activeUser || 'Student', fileName: file.name, mimeType: file.type || 'application/octet-stream', size: file.size, dataUrl: String(reader.result), createdAt: new Date().toISOString(), syncStatus: socket.connected ? 'SHARED_LOCAL_NETWORK' : 'SAVED_ON_DEVICE' };
      if (!await saveLocalFile(group.code, record)) { setError('Device storage is full or encrypted storage is unavailable. Remove older files and try again.'); return; }
      setError('');
      onFileCreated?.(record);
      if (socket.connected && !group.localOnly) {
        sendSharedFile(group.code, record);
      } else {
        const queue = await readList(FILE_QUEUE_KEY(group.code), group.code);
        if (!queue.some(item => item.id === record.id)) await saveList(FILE_QUEUE_KEY(group.code), group.code, [...queue, record]);
        setError('Saved on this device. It will share when the local network reconnects.');
      }
    };
    reader.readAsDataURL(file);
  }

  function send(event) {
    event.preventDefault();
    const body = text.trim();
    if (!body || !socket.connected) return;
    setText('');
    socket.emit('message:send', {
      text: body,
      clientId: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`,
    }, result => {
      if (!result?.ok) { setText(body); setError(result?.error || 'Message failed'); }
      else setError('');
    });
  }

  function saveDisplayName(event) {
    event.preventDefault();
    const cleaned = nameInput.trim().slice(0, 32);
    if (!cleaned) return;
    setDisplayName(cleaned);
    setNameInput(cleaned);
    try { window.localStorage.setItem(NAME_STORAGE_KEY, cleaned); } catch { /* Storage may be disabled. */ }
    onUserNameChange?.(cleaned);
    setNameSavedNotice(true);
    setTimeout(() => setNameSavedNotice(false), 1500);
  }

  const activeUser = displayName || currentUser;

  return (
    <section className="chat-panel">
      <div className="panel-heading">
        <div>
          <div className="eyebrow">LIVE CONVERSATION</div>
          <h2>{group.name}</h2>
        </div>
        <div className={`connection ${connection ? 'is-online' : ''}`}>
          <span /> {connection ? 'Connected' : 'Offline Local Mode'}
        </div>
      </div>

      <form onSubmit={saveDisplayName} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 12px', margin: '0 0 10px', borderRadius: 10, background: '#131915', border: '1px solid #263229' }}>
        <span style={{ fontSize: 12, color: '#8fa395', whiteSpace: 'nowrap' }}>DISPLAY NAME</span>
        <input
          value={nameInput}
          onChange={event => setNameInput(event.target.value)}
          placeholder={`Current: ${displayName}`}
          maxLength={32}
          aria-label="Your display name"
          style={{ flex: 1, minWidth: 0, padding: '7px 10px', borderRadius: 8, border: '1px solid #2c3a30', background: '#0c100d', color: '#f2f7f3', fontSize: 13, outline: 'none' }}
        />
        <button type="submit" disabled={!nameInput.trim() || nameInput.trim() === displayName} style={{ padding: '7px 12px', borderRadius: 8, border: '1px solid #88e636', background: !nameInput.trim() || nameInput.trim() === displayName ? '#1b241d' : '#88e636', color: !nameInput.trim() || nameInput.trim() === displayName ? '#7b8b80' : '#0b110c', fontWeight: 600, fontSize: 12, cursor: !nameInput.trim() || nameInput.trim() === displayName ? 'default' : 'pointer', whiteSpace: 'nowrap' }}>
          {nameSavedNotice ? 'Saved ✓' : 'Set name'}
        </button>
      </form>

      <div className="chat-body">
        <div className="chat-date">TODAY · LOCAL SESSION</div>
        {messages.length === 0 && (
          <div className="empty-chat">
            <span>↗</span>
            <strong>Your channel is ready</strong>
            <p>Send the first update to your group.</p>
          </div>
        )}
        {messages.map(message => {
          const own = message.sender === activeUser;
          return (
            <div className={`message ${own ? 'own' : ''}`} key={message.id}>
              <div className="avatar">{initials(message.sender)}</div>
              <div>
                <div className="message-meta">
                  <strong>{own ? 'You' : message.sender}</strong>
                  <time>
                    {new Date(message.createdAt).toLocaleTimeString([], {
                      hour: '2-digit', minute: '2-digit',
                    })}
                  </time>
                </div>
                {message.type === 'file' ? (
                  <div style={{ display: 'grid', gap: 6, minWidth: 210, padding: 10, border: '1px solid #354638', borderRadius: 8, background: '#111811', color: '#e6eee7' }}>
                    {message.mimeType?.startsWith('image/') && <img src={message.dataUrl} alt={message.fileName} style={{ maxWidth: 280, maxHeight: 200, objectFit: 'contain', borderRadius: 5 }} />}
                    <strong style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{message.fileName}</strong>
                    <small style={{ color: '#aab8aa' }}>{Math.max(1, Math.round(message.size / 1024))} KB · Saved locally on this device</small>
                    <a href={message.dataUrl} download={message.fileName} style={{ display: 'inline-flex', justifyContent: 'center', padding: '7px 10px', borderRadius: 5, background: '#88e636', color: '#0b110c', textDecoration: 'none', fontSize: 11, fontWeight: 800 }}>Save to Device</a>
                  </div>
                ) : message.type === 'voice' ? (
                  <AudioBubble message={message} />
                ) : (
                  <>
                    <div className="bubble">{message.text}</div>
                    <TextToSpeech text={message.text} gnaniAvailable={gnaniAvailable} />
                  </>
                )}
              </div>
            </div>
          );
        })}
        <div ref={bottom} />
      </div>

      <SpeakingIndicator speakers={speakers} />
      {error && <div className="chat-error">{error}</div>}

      {/* Text composer */}
      <form className="composer" onSubmit={send}>
        <label title="Attach a file" style={{ display: 'inline-flex', alignItems: 'center', padding: '0 10px', border: '1px solid #2c3a30', borderRadius: 8, color: '#d6f5b1', fontSize: 11, cursor: 'pointer', whiteSpace: 'nowrap' }}>＋ File
          <input type="file" accept={FILE_ACCEPT} onChange={attachFile} style={{ display: 'none' }} />
        </label>
        <input
          value={text}
          onChange={e => setText(e.target.value)}
          placeholder={connection ? 'Write a message…' : 'Waiting for network connection…'}
          maxLength={2000}
        />
        <button disabled={!connection || !text.trim()} aria-label="Send message">↑</button>
      </form>

      {/* Walkie-Talkie PTT bar */}
      <WalkieTalkie group={group} connection={connection} onSend={onVoiceSent} />

      {/* Radio Mode */}
      <RadioMode messages={messages} currentUser={activeUser} />

      <div className="chat-foot">
        <span>Messages save on this device</span>
        <span>{members.length} {members.length === 1 ? 'member' : 'members'} online</span>
      </div>
    </section>
  );
}
