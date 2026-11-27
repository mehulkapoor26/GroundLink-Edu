import { Router } from 'express';
import adminRoutes from './admin.js';
import groups from './groups.js';
import attendance from './attendance.js';
import emergencySos from './emergency-sos.js';
import voice from './voice.js';
import gnani from './gnani.js';
import enterprise from './enterprise.js';
import { getEnterpriseStatus } from '../services/ge-enterprise.js';
import { getStore } from '../services/storage.js';
import { networkInterfaces } from 'node:os';

const router = Router();
router.get('/health', async (_req, res) => res.json({ status: 'ok', service: 'groundlink-api', time: new Date().toISOString(), ...(await getEnterpriseStatus()) }));
router.get('/network-info', (_req, res) => {
  const addresses = [];
  const interfaces = networkInterfaces();
  const preferred = Object.keys(interfaces).sort((a, b) => {
    const rank = name => /^(en0|wlan|wi-?fi|wireless)/i.test(name) ? 0 : /^(en|eth)/i.test(name) ? 1 : 2;
    return rank(a) - rank(b);
  });
  for (const name of preferred) for (const entry of interfaces[name] || []) {
    const address = entry.address;
    if (entry.internal || !(entry.family === 'IPv4' || entry.family === 4)) continue;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) && !addresses.includes(address)) addresses.push(address);
  }
  res.set('Cache-Control', 'no-store');
  res.json({ addresses, primaryIPv4: addresses[0] || '', backendPort: Number(process.env.PORT || 8000) });
});
router.use('/groups', groups);
router.use('/attendance', attendance);
router.use('/admin', adminRoutes);
router.use('/emergency-sos', emergencySos);
router.use('/voice', voice);
router.use('/gnani', gnani);
router.use('/enterprise', enterprise);
router.get('/groups/:code/messages', async (req, res, next) => {
  try {
    const store = await getStore();
    res.json(store.messages.filter(message => message.groupCode === req.params.code.toUpperCase()).slice(-100));
  } catch (e) { next(e); }
});
export default router;
