import forge from 'node-forge';
import { networkInterfaces } from 'node:os';
import { mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = dirname(fileURLToPath(import.meta.url));
const certificateDirectory = resolve(projectRoot, 'node_modules/.vite/groundlink-https');
const certificatePath = resolve(certificateDirectory, 'lan-cert.pem');
const keyPath = resolve(certificateDirectory, 'lan-key.pem');
const metadataPath = resolve(certificateDirectory, 'lan-cert.json');

export function getLanIPv4() {
  const interfaces = networkInterfaces();
  const names = Object.keys(interfaces).sort((a, b) => {
    const rank = name => /^(en0|wlan|wi-?fi|wireless)/i.test(name) ? 0 : /^(en|eth)/i.test(name) ? 1 : 2;
    return rank(a) - rank(b);
  });
  for (const name of names) {
    const entry = (interfaces[name] || []).find(item => !item.internal && (item.family === 'IPv4' || item.family === 4) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address));
    if (entry) return entry.address;
  }
  return '';
}

function lanAddresses() {
  const addresses = new Set();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.internal) continue;
      const family = entry.family;
      const address = entry.address.split('%')[0];
      if (family === 'IPv4' || family === 4 || family === 'IPv6' || family === 6) {
        addresses.add(address);
      }
    }
  }
  return [...addresses].sort();
}

async function createCertificate(addresses) {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  // X.509 serials are positive integers. Prefixing 01 prevents random values
  // whose high bit is set from being interpreted as a negative serial.
  certificate.serialNumber = `01${forge.util.bytesToHex(forge.random.getBytesSync(15))}`;
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

  const name = [{ name: 'commonName', value: 'GroundLink LAN Development' }];
  certificate.setSubject(name);
  certificate.setIssuer(name);
  certificate.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 7, ip: '127.0.0.1' },
        ...addresses.map(address => ({ type: 7, ip: address })),
      ],
    },
  ]);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(certificate),
  };
}

export async function getLanHttpsOptions() {
  const addresses = lanAddresses();
  await mkdir(certificateDirectory, { recursive: true });
  const readMatchingCertificate = async () => {
    try {
      const [metadataText, key, cert] = await Promise.all([readFile(metadataPath, 'utf8'), readFile(keyPath, 'utf8'), readFile(certificatePath, 'utf8')]);
      const metadata = JSON.parse(metadataText);
      const recentEnough = Date.now() - metadata.createdAt < 180 * 24 * 60 * 60 * 1000;
      if (metadata.serialVersion === 2 && recentEnough && JSON.stringify(metadata.addresses) === JSON.stringify(addresses)) return { key, cert };
    } catch { /* Generate a certificate if none matches the current LAN addresses. */ }
    return null;
  };
  const cached = await readMatchingCertificate();
  if (cached) return cached;

  const lockPath = resolve(certificateDirectory, 'generation.lock');
  let locked = false;
  for (let attempt = 0; attempt < 600; attempt += 1) {
    try { await mkdir(lockPath); locked = true; break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const matching = await readMatchingCertificate();
      if (matching) return matching;
      try { if (Date.now() - (await stat(lockPath)).mtimeMs > 30_000) await rm(lockPath, { recursive: true, force: true }); } catch { /* another process may be replacing the lock */ }
      await new Promise(resolveWait => setTimeout(resolveWait, 100));
    }
  }
  if (!locked) throw new Error('Timed out preparing the local HTTPS certificate.');
  try {
    const matching = await readMatchingCertificate();
    if (matching) return matching;
    const tls = await createCertificate(addresses);
    await writeFile(keyPath, tls.key, { mode: 0o600 });
    await writeFile(certificatePath, tls.cert);
    await writeFile(metadataPath, JSON.stringify({ serialVersion: 2, createdAt: Date.now(), addresses }, null, 2));
    return tls;
  } finally { await rm(lockPath, { recursive: true, force: true }); }
}
