import { Router } from 'express';
import { requireUser } from '../middleware/auth.js';

const router = Router();

router.get('/status', (_req, res) => res.json({ configured: false, localOnly: true, message: 'Online voice services are disabled in offline mode.' }));
router.post('/transcribe/:audioId', requireUser, (_req, res) => res.status(503).json({ error: 'Voice transcription is not available offline. Add a text note instead.' }));
router.post('/speak', requireUser, (_req, res) => res.status(503).json({ error: 'Use this device’s built-in speech voices.' }));

export default router;
