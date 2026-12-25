// Which conversations hold something he has not seen. The map knows when something new came in each of them, never what it
// says, and this browser remembers how far he has looked.

import { app } from './state.js';
import { store } from './util.js';

const SLOT = 'agents-map.talk-seen.v1';
const KEPT = 400;   // more than the map lists

let looked = null;   // {since, at: {key: the last news he has seen}}
addEventListener('storage', e => { if (e.key === SLOT || e.key === null) looked = null; });

export const talkKey = t => JSON.stringify([t.env || '', t.agent, t.thread]);
// A chat that becomes a task keeps its short id, and what he has read of it stays read.
const shortKey = t => talkKey({...t, thread: t.thread.split('/').pop()});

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

export function isUnread(t) {
  if (!t?.replied || app.ui.obfuscate) return false;
  const {since, at} = memory();
  return t.replied > Math.max(since, at[talkKey(t)] || 0, at[shortKey(t)] || 0);
}

// He has seen what came in up to `until`, also when the map has yet to say so. True when that took a mark away.
export function markSeen(t, until) {
  const {at} = memory(), key = talkKey(t), unread = isUnread(t);
  if (app.ui.obfuscate || !(until > (at[key] || 0))) return false;
  at[key] = until;
  const keys = Object.keys(at);
  for (const old of keys.sort((a, b) => at[a] - at[b]).slice(0, Math.max(0, keys.length - KEPT))) delete at[old];
  store('local', SLOT, looked);
  return unread && !isUnread(t);
}
