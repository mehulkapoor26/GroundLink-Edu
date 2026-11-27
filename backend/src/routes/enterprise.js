import { Router } from 'express';
import { getEnterpriseAudit, getEnterpriseStatus, normalizeEnterpriseRole } from '../services/ge-enterprise.js';

const router = Router();
router.get('/status', async (_req, res) => res.json(await getEnterpriseStatus()));
router.get('/audit', async (req, res) => {
  const role = normalizeEnterpriseRole(req.get('x-enterprise-role'));
  if (role === 'Student') return res.status(403).json({ error: 'Audit log access requires TA / Lab Mentor or Faculty / Dean Admin role' });
  res.json(await getEnterpriseAudit());
});
export default router;
