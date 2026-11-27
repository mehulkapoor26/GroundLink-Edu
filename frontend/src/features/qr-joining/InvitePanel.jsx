import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { resolveShareOrigin } from '../../utils/shareOrigin.js';
export default function InvitePanel({ group, isLocalNetwork = true }) {
  const [qr, setQr] = useState(''); const [copied, setCopied] = useState(false); const [url, setUrl] = useState(''); const [urlStatus, setUrlStatus] = useState('Finding the current phone address…');
  useEffect(() => {
    let current = true;
    setQr(''); setUrl(''); setUrlStatus('Finding the current phone address…');
    resolveShareOrigin().then(base => {
      if (!current) return;
      if (!base) { setUrlStatus('Connect Mac to Wi-Fi or Hotspot to get a phone LAN IP—never use localhost on a phone'); return; }
      const target = `${base}/?join=${encodeURIComponent(group.code)}`;
      setUrl(target);
      if (!isLocalNetwork) { setUrlStatus('QR group join works only on the same local network.'); return; }
      setUrlStatus('Join link ready for this local network.');
      QRCode.toDataURL(target, { width: 220, margin: 1, color: { dark: '#111713', light: '#ffffff' } }).then(value => current && setQr(value)).catch(() => current && setQr(''));
    }).catch(() => { if (current) { setQr(''); setUrl(''); setUrlStatus('Connect Mac to Wi-Fi or Hotspot to get a phone LAN IP—never use localhost on a phone'); } });
    return () => { current = false; };
  }, [group.code, isLocalNetwork]);
  async function copy() {
    if (!url) return;
    try { await navigator.clipboard.writeText(url); }
    catch {
      const field = document.querySelector('[data-group-join-url]');
      field?.focus(); field?.select(); document.execCommand?.('copy');
    }
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  }
  const guidance = 'Make sure both devices are on the same hotspot or local Wi-Fi without client isolation, and open';
  return <div className="invite-panel"><div><div className="eyebrow">{url && isLocalNetwork ? 'INVITE CLASSMATES' : 'CHECK YOUR NETWORK'}</div><h3>{url && isLocalNetwork ? <>Join this<br/>study group.</> : <>Group invite<br/>is paused.</>}</h3><p>{url && isLocalNetwork ? 'Scan or open this link on the same Wi-Fi or hotspot.' : urlStatus}</p><div className="invite-code"><span>GROUP CODE</span><strong>{group.code}</strong></div>{url && <div style={{ display: 'grid', gap: 6, marginTop: 10 }}><label htmlFor="group-join-url" style={{ color: '#aab5aa', fontSize: 9 }}>Join URL</label><input id="group-join-url" data-group-join-url readOnly value={url} onFocus={event => event.target.select()} style={{ width: '100%', minWidth: 0, padding: '7px 8px', border: '1px solid #39443a', borderRadius: 5, background: '#090e0a', color: '#dce4dc', fontSize: 10 }}/><button className="button button-secondary copy-button" onClick={copy}>{copied ? 'Link copied' : 'Copy Join URL'}</button></div>}</div><div className="qr-frame">{qr && <img src={qr} alt={`QR invite for ${group.name}`}/>}</div><p style={{ flexBasis: '100%', maxWidth: 'none', margin: '8px 0 0' }}>{urlStatus}{url ? ` ${guidance} ${url}.` : ''}</p></div>;
}
