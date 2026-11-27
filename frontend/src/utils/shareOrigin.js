function isLoopback(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}
function isLocalHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isLoopback(host) || host.endsWith('.local') || host.startsWith('fe80:') || /^(fc|fd)[0-9a-f]*:/i.test(host)) return true;
  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  return octets[0] === 10 || octets[0] === 127 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31);
}
function isIPv4(hostname) { return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname); }
function isPrivateIPv4(hostname) {
  if (!isIPv4(hostname)) return false;
  const octets = hostname.split('.').map(Number);
  if (octets.some(value => value < 0 || value > 255)) return false;
  return octets[0] === 10 || (octets[0] === 192 && octets[1] === 168) || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31);
}

export async function resolveShareOrigin() {
  const { hostname, origin, protocol } = window.location;
  const port = window.location.port || '5173';
  if (!isLocalHostname(hostname)) return '';
  let liveIPv4 = '';
  try {
    const response = await fetch(`${origin}/api/network-info`, { cache: 'no-store' });
    if (response.ok) {
      const info = await response.json();
      const candidates = [info.primaryIPv4, ...(Array.isArray(info.addresses) ? info.addresses : [])].filter(isPrivateIPv4);
      liveIPv4 = candidates[0] || '';
    }
  } catch { /* The current LAN hostname still works when the API is offline. */ }

  // Prefer fresh interface data so a changed Wi-Fi/hotspot address is not reused.
  if (liveIPv4) return `${protocol}//${liveIPv4}:${port}`;
  // A current private IPv4 host is still valid if the local API is unavailable.
  if (!isLoopback(hostname) && isPrivateIPv4(hostname)) return `${protocol}//${hostname}:${port}`;
  // Never create a phone link containing localhost or 127.0.0.1.
  return '';
}
