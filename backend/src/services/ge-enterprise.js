import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const GE_SOURCE = 'Google Cloud Gemini Enterprise — Local Offline Grounding Store';
export const ENTERPRISE_MODE = 'Offline-First GE Local Grounding';
const auditFile = resolve('backend/src/data/ge-audit.json');
const doubtsFile = resolve('backend/src/data/ge-doubts.json');
const defaultRubrics = {
  'DSA & Coding': { rubricRef: 'GE-DSA-CORE-01', module: 'Algorithms & Data Structures', checkpoints: ['State the input constraints and expected complexity.', 'Trace boundary cases before implementing.', 'Test correctness with a small hand-worked example.'], promptRule: 'Ask which input constraint rules out a simple approach and what invariant the chosen data structure preserves.', hint: 'Which input constraint rules out a simple approach, and what invariant would your chosen data structure preserve?' },
  'Lab Hardware': { rubricRef: 'GE-LAB-HW-01', module: 'Electronics & Instrumentation Lab', checkpoints: ['Identify the component and its rated operating range.', 'Check wiring, polarity, and instrument calibration.', 'Record observations and follow lab safety procedure.'], promptRule: 'Ask what measurement would distinguish a wiring fault from a component outside its rated range.', hint: 'What measurement would distinguish a wiring fault from a component configured outside its rated range?' },
  'Fieldwork Checkpoint': { rubricRef: 'GE-STEM-FIELD-01', module: 'STEM Field Methods', checkpoints: ['Record location, time, and observation conditions.', 'Separate measured evidence from interpretation.', 'Repeat or cross-check observations where practical.'], promptRule: 'Ask which observation can be repeated or compared with a second sample to test the interpretation.', hint: 'Which observation can you repeat or compare with a second sample to test your current interpretation?' },
  'Mentor / TA Help': { rubricRef: 'GE-MENTOR-SUPPORT-01', module: 'Peer Instruction & Lab Support', checkpoints: ['Describe the goal and current attempt.', 'Share the smallest reproducible blocker.', 'Explain what has already been tested.'], promptRule: 'Ask for the smallest failing step and the student’s expected result before suggesting a solution.', hint: 'What is the smallest step that still fails, and what did you expect to happen at that step?' },
};
const rubricStore = structuredClone(defaultRubrics);
const rubricsFile = resolve('backend/src/data/ge-rubrics.json');
let rubricsLoaded = false;

let auditCache = [];
let auditLoaded = false;
let auditTail = Promise.resolve();
let doubtTail = Promise.resolve();
let doubtsCache = [];
let doubtsLoaded = false;
let syncQueue = [];
const roles = new Set(['Student', 'TA / Lab Mentor', 'Faculty / Dean Admin']);

async function loadRubrics() {
  if (rubricsLoaded) return;
  try {
    const saved = JSON.parse(await readFile(rubricsFile, 'utf8'));
    for (const [category, rubric] of Object.entries(saved)) if (defaultRubrics[category]) rubricStore[category] = { ...rubric };
  } catch { /* Built-in rubrics remain available offline. */ }
  rubricsLoaded = true;
}

export async function listEnterpriseRubrics() {
  await loadRubrics();
  return Object.entries(rubricStore).map(([category, rubric]) => ({ category, ...structuredClone(rubric) }));
}

export async function updateEnterpriseRubric({ category, rubricRef, module, checkpoints, promptRule, hint, actor = 'Educator', role = 'TA / Lab Mentor' } = {}) {
  await loadRubrics();
  if (!defaultRubrics[category]) return { error: 'Choose a valid rubric category' };
  const current = rubricStore[category];
  const nextCheckpoints = Array.isArray(checkpoints) ? checkpoints.map(item => String(item || '').trim()).filter(Boolean).slice(0, 40) : current.checkpoints;
  if (!nextCheckpoints.length) return { error: 'A rubric must contain at least one checkpoint' };
  const next = {
    rubricRef: String(rubricRef || current.rubricRef).trim().slice(0, 80),
    module: String(module || current.module).trim().slice(0, 120),
    checkpoints: nextCheckpoints,
    promptRule: String(promptRule || current.promptRule || current.hint).trim().slice(0, 500),
    hint: String(hint || promptRule || current.hint).trim().slice(0, 500),
    updatedAt: new Date().toISOString(),
  };
  rubricStore[category] = next;
  try { await mkdir(dirname(rubricsFile), { recursive: true }); await writeFile(rubricsFile, JSON.stringify(rubricStore, null, 2)); } catch { /* In-memory store remains available. */ }
  await recordEnterpriseAudit({ actor, role, action: 'GE_RUBRIC_CHECKPOINT_UPDATED', rubricRef: next.rubricRef, details: { category, module, checkpointCount: next.checkpoints.length } });
  return { category, ...structuredClone(next) };
}

export async function getRubricGrounding(category = '') {
  await loadRubrics();
  const rubric = rubricStore[category] || rubricStore['Mentor / TA Help'];
  return { groundedHint: rubric.hint, rubricRef: rubric.rubricRef, enterpriseSource: GE_SOURCE, rubricCheckpoints: [...rubric.checkpoints], rubricModule: rubric.module, rubricPromptRule: rubric.promptRule };
}

export function normalizeEnterpriseRole(role) { return roles.has(role) ? role : 'Student'; }

async function loadAudit() {
  if (auditLoaded) return auditCache;
  try { auditCache = JSON.parse(await readFile(auditFile, 'utf8')); } catch { auditCache = []; }
  syncQueue = auditCache.filter(entry => entry.syncStatus === 'QUEUED_OFFLINE_GE_SYNC');
  auditLoaded = true;
  return auditCache;
}

export async function recordEnterpriseAudit({ actor = 'Guest', role, action, rubricRef = '', syncStatus = 'LOCAL_ONLY', details = {} }) {
  const operation = auditTail.then(async () => {
    const log = await loadAudit();
    const previousHash = log.at(-1)?.hash || 'GENESIS';
    const entry = { timestamp: new Date().toISOString(), actor: String(actor || 'Guest').slice(0, 80), role: normalizeEnterpriseRole(role), action, rubricRef, syncStatus, details };
    entry.hash = createHash('sha256').update(`${previousHash}\n${JSON.stringify(entry)}`).digest('hex');
    entry.previousHash = previousHash;
    log.push(entry);
    if (log.length > 5000) log.splice(0, log.length - 5000);
    auditCache = log;
    try { await mkdir(dirname(auditFile), { recursive: true }); await writeFile(auditFile, JSON.stringify(log, null, 2)); } catch { /* memory fallback keeps audit available */ }
    queueGeSync(entry);
    return entry;
  });
  auditTail = operation.catch(() => {});
  return operation;
}

function queueGeSync(entry) {
  const endpoint = process.env.GE_CLOUD_ENDPOINT;
  if (!endpoint) { syncQueue.push(entry); return; }
  syncQueue.push(entry);
  void flushGeSync();
}

export async function flushGeSync() {
  const endpoint = process.env.GE_CLOUD_ENDPOINT;
  if (!endpoint || !syncQueue.length) return { syncStatus: 'QUEUED_OFFLINE_GE_SYNC', queued: syncQueue.length };
  while (syncQueue.length) {
    const entry = syncQueue[0];
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entry), signal: AbortSignal.timeout(2500) });
      if (!response.ok) break;
      syncQueue.shift();
    } catch { break; }
  }
  return { syncStatus: syncQueue.length ? 'QUEUED_OFFLINE_GE_SYNC' : 'SYNCED_GE_CLOUD', queued: syncQueue.length };
}

export async function getEnterpriseAudit() { return [...await loadAudit()].reverse(); }

async function loadDoubts() {
  if (doubtsLoaded) return doubtsCache;
  try { doubtsCache = JSON.parse(await readFile(doubtsFile, 'utf8')); } catch { doubtsCache = []; }
  doubtsLoaded = true;
  return doubtsCache;
}

async function saveDoubts() {
  try { await mkdir(dirname(doubtsFile), { recursive: true }); await writeFile(doubtsFile, JSON.stringify(doubtsCache, null, 2)); } catch { /* memory and client localStorage fallback */ }
}

export async function listEnterpriseDoubts() { await loadDoubts(); return [...doubtsCache].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }

export async function submitEnterpriseDoubt(input = {}) {
  const category = String(input.category || '').trim();
  await loadRubrics();
  if (!rubricStore[category]) return { error: 'Choose a valid rubric category' };
  const id = String(input.id || `doubt-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`).slice(0, 100);
  const operation = doubtTail.then(async () => {
    await loadDoubts();
    const existing = doubtsCache.find(item => item.id === id);
    if (existing) return existing;
    const grounding = { ...await getRubricGrounding(category), ...(input.rubricRef ? { rubricRef: String(input.rubricRef).slice(0, 80) } : {}), ...(input.groundedHint ? { groundedHint: String(input.groundedHint).slice(0, 500) } : {}), ...(input.rubricCheckpoints ? { rubricCheckpoints: input.rubricCheckpoints } : {}) };
    const now = new Date().toISOString();
    const doubt = {
      id, studentName: String(input.studentName || input.actor || 'Student').trim().slice(0, 80) || 'Student',
      category, doubtText: String(input.doubtText || '').trim().slice(0, 1000), ...grounding,
      rubricCheckpoint: String(input.rubricCheckpoint || grounding.rubricCheckpoints?.[0] || '').slice(0, 500),
      rubricModule: String(input.rubricModule || grounding.rubricModule || '').slice(0, 120),
      rubricPromptRule: String(input.rubricPromptRule || grounding.rubricPromptRule || '').slice(0, 500),
      status: 'open', teacherAnswer: '', teacherName: '', createdAt: now, updatedAt: now,
      syncStatus: 'QUEUED_OFFLINE_GE_SYNC',
    };
    if (!doubt.doubtText) return { error: 'Enter your doubt before submitting' };
    doubtsCache = [doubt, ...doubtsCache];
    await saveDoubts();
    await recordEnterpriseAudit({ actor: doubt.studentName, role: 'Student', action: 'GE_RUBRIC_HINT_LOOKUP', rubricRef: doubt.rubricRef, details: { category, doubtId: id } });
    await recordEnterpriseAudit({ actor: doubt.studentName, role: 'Student', action: 'DOUBT_SUBMITTED', rubricRef: doubt.rubricRef, details: { category, doubtId: id } });
    return doubt;
  });
  doubtTail = operation.catch(() => {});
  return operation;
}

export async function answerEnterpriseDoubt({ id, teacherAnswer = '', actor = 'Teacher', role = 'TA / Lab Mentor', resolve = true } = {}) {
  const normalizedRole = normalizeEnterpriseRole(role);
  if (normalizedRole === 'Student') return { error: 'Teacher or Faculty role required' };
  const operation = doubtTail.then(async () => {
    await loadDoubts();
    const doubt = doubtsCache.find(item => item.id === id);
    if (!doubt) return { error: 'Doubt not found' };
    const answer = String(teacherAnswer || '').trim().slice(0, 2000);
    const teacher = String(actor || 'Teacher').trim().slice(0, 80) || 'Teacher';
    if (!answer && !resolve) return { error: 'Enter an answer or resolve directly' };
    doubt.teacherAnswer = answer || doubt.teacherAnswer || '';
    doubt.teacherName = teacher;
    doubt.status = resolve ? 'resolved' : 'answered';
    doubt.updatedAt = new Date().toISOString();
    doubt.syncStatus = 'QUEUED_OFFLINE_GE_SYNC';
    await saveDoubts();
    if (answer) await recordEnterpriseAudit({ actor: teacher, role: normalizedRole, action: 'DOUBT_ANSWERED_BY_TEACHER', rubricRef: doubt.rubricRef, details: { category: doubt.category, doubtId: id, studentName: doubt.studentName } });
    if (resolve) await recordEnterpriseAudit({ actor: teacher, role: normalizedRole, action: 'DOUBT_RESOLVED_BY_TEACHER', rubricRef: doubt.rubricRef, details: { category: doubt.category, doubtId: id, studentName: doubt.studentName } });
    return { ...doubt };
  });
  doubtTail = operation.catch(() => {});
  return operation;
}
export async function getEnterpriseStatus() {
  await loadAudit();
  return { enterpriseMode: process.env.GE_CLOUD_ENDPOINT ? 'Google Cloud GE Sync Ready' : ENTERPRISE_MODE, connector: 'Gemini Enterprise (Google Cloud) • Offline Grounded Mode', syncStatus: syncQueue.length ? 'QUEUED_OFFLINE_GE_SYNC' : (process.env.GE_CLOUD_ENDPOINT ? 'SYNC_READY' : 'LOCAL_GROUNDED'), queued: syncQueue.length, rubricCount: Object.keys(rubricStore).length };
}
