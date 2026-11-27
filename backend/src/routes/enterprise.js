import { Router } from 'express';
import { answerEnterpriseDoubt, getEnterpriseAudit, getEnterpriseStatus, listEnterpriseDoubts, listEnterpriseRubrics, normalizeEnterpriseRole, submitEnterpriseDoubt, updateEnterpriseRubric } from '../services/ge-enterprise.js';

const router = Router();
router.get('/status', async (_req, res) => res.json(await getEnterpriseStatus()));
router.get('/rubrics', async (_req, res) => res.json(await listEnterpriseRubrics()));
router.put('/rubrics', async (req, res) => {
  const role = normalizeEnterpriseRole(req.get('x-enterprise-role'));
  if (role === 'Student') return res.status(403).json({ error: 'TA / Lab Mentor or Faculty / Dean Admin role required to update rubrics' });
  const result = await updateEnterpriseRubric({ ...req.body, actor: req.get('x-enterprise-actor') || 'Educator', role });
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});
router.get('/audit', async (req, res) => {
  const role = normalizeEnterpriseRole(req.get('x-enterprise-role'));
  if (role === 'Student') return res.status(403).json({ error: 'Audit log access requires TA / Lab Mentor or Faculty / Dean Admin role' });
  res.json(await getEnterpriseAudit());
});
router.get('/doubts', async (req, res) => {
  const role = normalizeEnterpriseRole(req.get('x-enterprise-role'));
  const doubts = await listEnterpriseDoubts();
  res.json(role === 'Student' ? doubts.filter(item => item.studentName === req.get('x-enterprise-actor')) : doubts);
});
router.post('/doubts', async (req, res) => {
  const role = normalizeEnterpriseRole(req.get('x-enterprise-role') || req.body?.role);
  if (role !== 'Student') return res.status(403).json({ error: 'Student role required to submit a doubt' });
  const result = await submitEnterpriseDoubt({ ...req.body, studentName: req.body?.studentName || req.get('x-enterprise-actor') });
  if (result.error) return res.status(400).json({ error: result.error });
  res.status(201).json(result);
});
router.post('/doubts/:id/answer', async (req, res) => {
  const role = normalizeEnterpriseRole(req.get('x-enterprise-role'));
  if (role === 'Student') return res.status(403).json({ error: 'TA / Lab Mentor or Faculty / Dean Admin role required' });
  const result = await answerEnterpriseDoubt({ id: req.params.id, teacherAnswer: req.body?.teacherAnswer, actor: req.get('x-enterprise-actor') || req.body?.actor, role, resolve: true });
  if (result.error) return res.status(result.error === 'Doubt not found' ? 404 : 400).json({ error: result.error });
  res.json(result);
});
router.post('/doubts/:id/resolve', async (req, res) => {
  const role = normalizeEnterpriseRole(req.get('x-enterprise-role'));
  if (role === 'Student') return res.status(403).json({ error: 'TA / Lab Mentor or Faculty / Dean Admin role required' });
  const result = await answerEnterpriseDoubt({ id: req.params.id, actor: req.get('x-enterprise-actor') || req.body?.actor, role, resolve: true });
  if (result.error) return res.status(result.error === 'Doubt not found' ? 404 : 400).json({ error: result.error });
  res.json(result);
});
export default router;
