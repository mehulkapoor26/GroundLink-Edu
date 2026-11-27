import { createId } from '../utils/ids.js';
import { getStore, updateStore } from '../services/storage.js';
import {
  createSosAlert,
  dispatchSosVolunteer,
  updateSosAlert,
  updateSosVolunteerStatus
} from '../services/emergency-sos.js';

const presence = new Map();
const room = code => `group:${code}`;

export function configureSockets(io) {
  io.on('connection', socket => {
    socket.on('group:join', async ({ code, name } = {}, acknowledge = () => { }) => {
      try {
        const normalized = String(code || '').toUpperCase();
        const store = await getStore();
        const group = store.groups.find(item => item.code === normalized) || (normalized === 'DEFAULT-GROUP' ? { id: 'default-group', code: 'DEFAULT-GROUP', name: 'Offline Group', localOnly: false } : null);
        if (!group) return acknowledge({ ok: false, error: 'Group not found' });
        const memberName = String(name || 'Guest').trim().slice(0, 32) || 'Guest';
        const member = { id: socket.id, name: memberName, joinedAt: new Date().toISOString() };
        socket.data.memberName = memberName;
        for (const [previous, sockets] of presence) {
          if (sockets.has(socket.id)) { sockets.delete(socket.id); io.to(room(previous)).emit('members:update', [...sockets.values()]); }
        }
        socket.data.groupCode = normalized;
        socket.join(room(normalized));
        if (!presence.has(normalized)) presence.set(normalized, new Map());
        presence.get(normalized).set(socket.id, member);
        io.to(room(normalized)).emit('members:update', [...presence.get(normalized).values()]);
        const workspace = store.groupWorkspaces?.[normalized] || { checklist: [], polls: [], checklistUpdatedAt: 0, pollsUpdatedAt: 0 };
        acknowledge({ ok: true, group, member, workspace: { ...workspace, groupCode: normalized } });
      } catch { acknowledge({ ok: false, error: 'Unable to join right now' }); }
    });
    socket.on('group:workspace:update', async (payload = {}, acknowledge = () => {}) => {
      const groupCode = socket.data.groupCode;
      const member = presence.get(groupCode)?.get(socket.id);
      if (!groupCode || !member) return acknowledge({ ok: false, error: 'Join a group to update its checklist or polls' });

      const cleanText = (value, max) => String(value || '').trim().slice(0, max);
      const incomingChecklist = (Array.isArray(payload.checklist) ? payload.checklist : []).slice(0, 200).map(item => ({
        id: cleanText(item.id, 100),
        text: cleanText(item.text, 140),
        createdBy: cleanText(item.createdBy, 32),
        createdAt: cleanText(item.createdAt, 40),
        completedBy: Array.isArray(item.completedBy) ? [...new Set(item.completedBy.map(name => cleanText(name, 32)).filter(Boolean))].slice(0, 100) : [],
      })).filter(item => item.id && item.text);
      const incomingPolls = (Array.isArray(payload.polls) ? payload.polls : []).slice(0, 100).map(poll => ({
        id: cleanText(poll.id, 100),
        question: cleanText(poll.question, 200),
        options: (Array.isArray(poll.options) ? poll.options : []).slice(0, 10).map(option => ({ id: cleanText(option.id, 100), text: cleanText(option.text, 100) })).filter(option => option.id && option.text),
        createdBy: cleanText(poll.createdBy, 32),
        createdAt: cleanText(poll.createdAt, 40),
        closed: !!poll.closed,
        votes: poll.votes && typeof poll.votes === 'object' && !Array.isArray(poll.votes) ? poll.votes : {},
      })).filter(poll => poll.id && poll.question && poll.options.length >= 2);
      const checklistTime = Math.max(0, Number(payload.checklistUpdatedAt) || 0);
      const pollsTime = Math.max(0, Number(payload.pollsUpdatedAt) || 0);

      try {
        const workspace = await updateStore(store => {
          store.groupWorkspaces ||= {};
          const current = store.groupWorkspaces[groupCode] || { checklist: [], polls: [], checklistUpdatedAt: 0, pollsUpdatedAt: 0 };
          let checklist = current.checklist || [];
          let savedChecklistTime = current.checklistUpdatedAt || 0;
          if (checklistTime >= savedChecklistTime) {
            const submitted = new Map(incomingChecklist.map(item => [item.id, item]));
            const next = [];
            for (const oldItem of checklist) {
              const edited = submitted.get(oldItem.id);
              if (!edited) {
                if (oldItem.createdBy !== member.name) next.push(oldItem);
                continue;
              }
              const completedBy = new Set(Array.isArray(oldItem.completedBy) ? oldItem.completedBy : []);
              if (edited.completedBy.includes(member.name)) completedBy.add(member.name);
              else completedBy.delete(member.name);
              next.push({ ...oldItem, completedBy: [...completedBy] });
              submitted.delete(oldItem.id);
            }
            for (const item of submitted.values()) next.push({ ...item, createdBy: member.name, completedBy: [] });
            checklist = next;
            savedChecklistTime = checklistTime;
          }

          let polls = current.polls || [];
          let savedPollsTime = current.pollsUpdatedAt || 0;
          if (pollsTime >= savedPollsTime) {
            const submitted = new Map(incomingPolls.map(poll => [poll.id, poll]));
            const next = [];
            for (const oldPoll of polls) {
              const edited = submitted.get(oldPoll.id);
              if (!edited) {
                if (oldPoll.createdBy !== member.name) next.push(oldPoll);
                continue;
              }
              const votes = { ...(oldPoll.votes || {}) };
              const votedOption = cleanText(edited.votes[member.name], 100);
              if (oldPoll.options?.some(option => option.id === votedOption)) votes[member.name] = votedOption;
              else delete votes[member.name];
              next.push({ ...oldPoll, votes, closed: oldPoll.createdBy === member.name ? edited.closed : !!oldPoll.closed });
              submitted.delete(oldPoll.id);
            }
            for (const poll of submitted.values()) next.push({ ...poll, createdBy: member.name, closed: false, votes: {} });
            polls = next;
            savedPollsTime = pollsTime;
          }
          store.groupWorkspaces[groupCode] = { checklist, polls, checklistUpdatedAt: savedChecklistTime, pollsUpdatedAt: savedPollsTime };
          return store.groupWorkspaces[groupCode];
        });
        const update = { ...workspace, groupCode };
        io.to(room(groupCode)).emit('group:workspace:updated', update);
        acknowledge({ ok: true, workspace: update });
      } catch { acknowledge({ ok: false, error: 'Group checklist or polls could not be saved' }); }
    });
    socket.on('message:send', async ({ text, clientId } = {}, acknowledge = () => { }) => {
      const groupCode = socket.data.groupCode;
      const body = String(text || '').trim().slice(0, 2000);
      const member = presence.get(groupCode)?.get(socket.id);
      if (!groupCode || !member || !body) return acknowledge({ ok: false, error: 'Join a group and enter a message first' });
      const message = { id: createId(10), clientId, groupCode, sender: member.name, text: body, createdAt: new Date().toISOString() };
      try {
        await updateStore(store => store.messages.push(message));
        io.to(room(groupCode)).emit('message:new', message);
        acknowledge({ ok: true, message });
      } catch { acknowledge({ ok: false, error: 'Message could not be saved' }); }
    });
    socket.on('file:share', async (payload = {}, acknowledge = () => {}) => {
      const groupCode = socket.data.groupCode;
      const member = presence.get(groupCode)?.get(socket.id);
      const fileName = String(payload.fileName || '').trim().slice(0, 160);
      const dataUrl = String(payload.dataUrl || '');
      if (!groupCode || !member) return acknowledge({ ok: false, error: 'Join your pod before sharing files' });
      if (!fileName || !dataUrl.startsWith('data:') || dataUrl.length > 950_000) return acknowledge({ ok: false, error: 'File is too large or could not be read for local sharing' });
      const message = { id: String(payload.id || createId(10)), type: 'file', groupCode, sender: member.name, fileName, mimeType: String(payload.mimeType || 'application/octet-stream').slice(0, 100), size: Number(payload.size) || 0, dataUrl, createdAt: payload.createdAt || new Date().toISOString() };
      try {
        const saved = await updateStore(store => {
          store.messages ||= [];
          if (store.messages.some(item => item.id === message.id)) return false;
          store.messages.push(message);
          return true;
        });
        if (saved) io.to(room(groupCode)).emit('file:shared', message);
        acknowledge({ ok: true, message });
      } catch { acknowledge({ ok: false, error: 'File could not be shared right now' }); }
    });
    socket.on('sos:create', async (payload = {}, acknowledge = () => {}) => {
      const groupCode = socket.data.groupCode;
      const member = presence.get(groupCode)?.get(socket.id);
      if (!groupCode || !member) return acknowledge({ ok: false, error: 'Join a group before sending an SOS' });
      try {
        const result = await createSosAlert({ ...payload, groupCode, reporter: member.name });
        if (result.error) return acknowledge({ ok: false, error: result.error });
        io.to(room(groupCode)).emit('sos:created', result.alert);
        for (const alert of result.surgeAlerts || []) {
          if (alert.id !== result.alert.id) io.to(room(groupCode)).emit('sos:updated', alert);
        }
        acknowledge({ ok: true, alert: result.alert });
      } catch { acknowledge({ ok: false, error: 'SOS alert could not be saved' }); }
    });
    for (const action of ['acknowledge', 'resolve']) {
      socket.on(`sos:${action}`, async ({ alertId } = {}, acknowledge = () => {}) => {
        const groupCode = socket.data.groupCode;
        const member = presence.get(groupCode)?.get(socket.id);
        if (!groupCode || !member) return acknowledge({ ok: false, error: 'Join a group before updating an SOS' });
        try {
          const result = await updateSosAlert({ groupCode, alertId, action, actor: member.name });
          if (result.error) return acknowledge({ ok: false, error: result.error });
          io.to(room(groupCode)).emit('sos:updated', result.alert);
          acknowledge({ ok: true, alert: result.alert });
        } catch { acknowledge({ ok: false, error: 'SOS alert could not be updated' }); }
      });
    }
    socket.on('sos:dispatch', async ({ alertId, volunteer, volunteerId, eta, etaMinutes } = {}, acknowledge = () => {}) => {
      const groupCode = socket.data.groupCode;
      const member = presence.get(groupCode)?.get(socket.id);
      if (!groupCode || !member) return acknowledge({ ok: false, error: 'Join a group before dispatching a volunteer' });
      const groupMembers = [...(presence.get(groupCode)?.values() || [])];
      const requestedVolunteer = String(volunteerId || volunteer || '').trim();
      const assignedVolunteer = groupMembers.find(candidate => candidate.id === requestedVolunteer || candidate.name.toLowerCase() === requestedVolunteer.toLowerCase());
      if (!assignedVolunteer) return acknowledge({ ok: false, error: 'Choose an online volunteer from this group' });
      try {
        const result = await dispatchSosVolunteer({
          groupCode,
          alertId,
          volunteer: assignedVolunteer.name,
          volunteerId: assignedVolunteer.id,
          eta: eta ?? etaMinutes,
          dispatcher: member.name
        });
        if (result.error) return acknowledge({ ok: false, error: result.error });
        io.to(room(groupCode)).emit('sos:dispatch', result.alert);
        acknowledge({ ok: true, alert: result.alert });
      } catch { acknowledge({ ok: false, error: 'Volunteer dispatch could not be saved' }); }
    });
    socket.on('sos:volunteer_update', async ({ alertId, status, governanceRole } = {}, acknowledge = () => {}) => {
      const groupCode = socket.data.groupCode;
      const member = presence.get(groupCode)?.get(socket.id);
      if (!groupCode || !member) return acknowledge({ ok: false, error: 'Join a group before updating a dispatch' });
      try {
        const result = await updateSosVolunteerStatus({ groupCode, alertId, status, actor: member.name, actorId: member.id, role: governanceRole });
        if (result.error) return acknowledge({ ok: false, error: result.error });
        io.to(room(groupCode)).emit('sos:volunteer_update', result.alert);
        acknowledge({ ok: true, alert: result.alert });
      } catch { acknowledge({ ok: false, error: 'Volunteer update could not be saved' }); }
    });
    socket.on('disconnect', () => {
      const code = socket.data.groupCode;
      if (code && presence.has(code)) {
        presence.get(code).delete(socket.id);
        io.to(room(code)).emit('members:update', [...presence.get(code).values()]);
        if (!presence.get(code).size) presence.delete(code);
      }
    });
  });
}
