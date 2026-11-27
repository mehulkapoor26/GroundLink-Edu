export function getShareOrigin() {
  const { hostname, origin, protocol, port } = window.location;
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
  const lanIp = import.meta.env.VITE_LAN_IP;
  if (isLoopback && lanIp) return `${protocol}//${lanIp}${port ? `:${port}` : ''}`;
  return origin;
}

export async function resolveShareOrigin() {
  const { hostname, origin, protocol, port } = window.location;
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
  if (!isLoopback) return origin;
  try {
    const response = await fetch(`${origin}/api/network-info`, { cache: 'no-store' });
    if (response.ok) {
      const info = await response.json();
      const ip = info.primaryIPv4 || info.addresses?.[0];
      if (ip) return `${protocol}//${ip}${port ? `:${port}` : ''}`;
    }
  } catch { /* Use the startup interface address if the backend is unavailable. */ }
  return getShareOrigin();
}
