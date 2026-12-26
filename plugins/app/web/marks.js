// Which conversations hold something he has not seen. The map knows when something new came in each of them, never what it
// says, and this browser remembers how far he has looked. Also bridges cross-tab inbox invalidations.

import { app } from './state.js';
import { store } from './util.js';

const SLOT = 'agents-map.talk-seen.v1';
const KEPT = 400;   // more than the map lists
const CHANNEL = 'agents-map-inbox';

let looked = null;   // {since, at: {key: the last news he has seen}}
const listeners = new Set();
let channel = null;

function notifyInbox(msg) {
  for (const fn of listeners) {
    try { fn(msg); } catch { /* A listener error must not break sync. */ }
  }
}

if (typeof addEventListener === 'function') {
  addEventListener('storage', e => {
    if (e.key === SLOT || e.key === null) {
      looked = null;
      notifyInbox({type: 'seen-storage'});
    }
  });
}

if (typeof BroadcastChannel === 'function') {
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.unref?.();   // A headless module check can exit with the inbox listener registered.
    channel.addEventListener('message', e => {
      const msg = e?.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'seen') {
        looked = null;
        if (msg.talkKey && Number.isFinite(msg.until)) {
          const mem = memory();
          if (msg.until > (mem.at[msg.talkKey] || 0)) mem.at[msg.talkKey] = msg.until;
          if (msg.topicId && msg.until > (mem.at['topic:' + msg.topicId] || 0)) mem.at['topic:' + msg.topicId] = msg.until;
        }
      }
      notifyInbox(msg);
    });
  } catch { channel = null; }
}

export function onInboxBroadcast(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function broadcastInbox(msg) {
  if (!channel || !msg || typeof msg !== 'object') return;
  try { channel.postMessage(msg); } catch { /* BroadcastChannel unavailable or closed */ }
}

export const talkKey = t => JSON.stringify([t.env || '', t.agent, t.thread]);
// A chat that becomes a task keeps its short id, and what he has read of it stays read.
const shortKey = t => talkKey({...t, thread: String(t.thread || '').split('/').pop()});

function inboxTopicFor(t, topicId = '') {
  const topics = app.model?.inbox?.topics || app.graph?.inbox?.topics;
  if (!topics || typeof topics !== 'object') return null;
  const id = topicId || t?.topic_id || (t?.thread ? (t.thread.includes('/') ? 'card:' + t.thread : 'chat:' + t.thread) : '');
  return id ? topics[id] || null : null;
}

// A browser that has no memory of its own starts from now: nothing old turns blue.
function memory() {
  if (looked) return looked;
  const saved = store('local', SLOT);
  if (Number.isFinite(saved?.since) && saved.at && typeof saved.at === 'object') return looked = saved;
  looked = {since: Math.floor(app.graph?.generated || Date.now() / 1000), at: {}};
  store('local', SLOT, looked);
  return looked;
}

export function talks() {
  if (app.ui.obfuscate || app.graph?.demo || !Array.isArray(app.graph?.threads)) return [];
  memory();   // from the first map on, also when nothing has come in yet
  return app.graph.threads;
}

export function seenCursorOf(t, topicId = '') {
  if (!t) return 0;
  const {since, at} = memory();
  const id = topicId || t.topic_id || '';
  const serverSeen = Math.max(Number(t.seen_cursor) || 0, Number(inboxTopicFor(t, id)?.seen_cursor) || 0);
  const exactSeen = at[talkKey(t)] || 0;
  const topicSeen = id ? (at['topic:' + id] || 0) : 0;
  // Avoid cross-collection short-id collision when two active talks share a suffix for the same agent/env.
  const suffix = String(t.thread || '').split('/').pop();
  const ambiguous = suffix && t.thread?.includes('/') && talks().filter(other =>
    other.agent === t.agent && (other.env || '') === (t.env || '') &&
    other.thread !== t.thread && String(other.thread || '').split('/').pop() === suffix
  ).length > 0;
  const fallbackSeen = ambiguous ? 0 : (at[shortKey(t)] || 0);
  return Math.max(since, serverSeen, exactSeen, topicSeen, fallbackSeen);
}

export function isUnread(t, topicId = '') {
  if (!t?.replied || app.ui.obfuscate) return false;
  return t.replied > seenCursorOf(t, topicId);
}

// He has seen what came in up to `until`, also when the map has yet to say so. True when that took a mark away.
export function markSeen(t, until, topicId = '') {
  if (!t || app.ui.obfuscate || !Number.isFinite(until)) return false;
  const {at} = memory(), key = talkKey(t), id = topicId || t.topic_id || '';
  const unread = isUnread(t, id);
  const prev = Math.max(at[key] || 0, id ? (at['topic:' + id] || 0) : 0);
  if (!(until > prev)) return false;
  at[key] = until;
  if (id) at['topic:' + id] = until;
  const keys = Object.keys(at);
  for (const old of keys.sort((a, b) => at[a] - at[b]).slice(0, Math.max(0, keys.length - KEPT))) delete at[old];
  store('local', SLOT, looked);
  broadcastInbox({type: 'seen', talkKey: key, topicId: id, until});
  return unread && !isUnread(t, id);
}
