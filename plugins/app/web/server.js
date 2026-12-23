// The only module that talks to the local server. Full state replaces the working
// copy; write acknowledgments never do.

import { app, compose, currentLayout, decompose, emptyArrangement, reconcileViewMembership } from './state.js';

let sendToken = document.querySelector('meta[name="agents-map-token"]')?.content || '';

async function api(method, path, body, headers = {}) {
  const init = { method: method, headers: {...headers} };
  if (method !== 'GET') { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body || {}); }
  let res;
  try { res = await fetch(path, init); }
  catch (e) { const down = new Error('the map server is not running'); down.status = 0; throw down; }
  let data = null;
  try { data = await res.json(); } catch (e) { /* no body */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

// Only a full state replaces the working copy, invalidating queued captures.
let generation = 0, turn = 0, pending = 0;
let queue = Promise.resolve();
const dirtySettings = new Map(), pendingDiscovery = {}, discoveredPoints = {};

function acknowledge({rev, undo, redo}) { Object.assign(app, {rev, undo, redo}); }

function adopt(state) {
  acknowledge(state);
  app.shared = state.save || emptyArrangement();
  app.layouts = state.layouts;
  app.settings = state.settings;
  app.arr = compose(app.shared, currentLayout());
  app.unsaved = null;
  dirtySettings.clear();
  forgetDiscovery(discoveredPoints, discoveredPoints);
  forgetDiscovery(pendingDiscovery);
  generation++;
}

// A server restart mints a new token; an open page re-reads it from same-origin GET /.
async function refreshSendToken() {
  const res = await fetch('/', { cache: 'no-store' });
  const html = await res.text();
  const token = html.match(/<meta name="agents-map-token" content="([0-9a-f]+)">/i)?.[1];
  if (!token || token === sendToken) return false;
  sendToken = token;
  return true;
}

// Requests that act beyond the layout files carry the page's token.
async function guarded(path, body, method = 'POST') {
  try { return await api(method, path, body, {'X-Agents-Map-Token': sendToken}); }
  catch (err) {
    if (err.status !== 403 || !await refreshSendToken().catch(() => false)) throw err;
    return api(method, path, body, {'X-Agents-Map-Token': sendToken});
  }
}

function send(path, body) { return guarded('/api/send' + path, body); }

// Watched folders: the list with the brains found in each; op is add, remove, rescan, choose or reveal.
export function listFolders() { return guarded('/api/folders', null, 'GET'); }
export function changeFolders(op, body) { return guarded('/api/folders/' + op, body); }

// T3 Code: its state, and the map's own sign-in to it. Every reply but the status holds the new status as `t3`.
export function t3Status() { return guarded('/api/t3/status', null, 'GET'); }
export function t3Connect() { return guarded('/api/t3/connect', {}); }
export function t3ConnectFallback() { return guarded('/api/t3/connect/fallback', {}); }
export function t3CancelFallback() { return guarded('/api/t3/connect/cancel', {}); }
export function t3Disconnect() { return guarded('/api/t3/disconnect', {}); }
// A question a T3 Code agent waits on, by its opaque ref. `answers`: one {choices: [option index], text} per question.
export function readQuestion(ref) { return guarded('/api/t3/question/read', {ref}); }
export function respondQuestion(ref, revision, answers) { return guarded('/api/t3/question/respond', {ref, revision, answers}); }

// Stale lane-links: point these registered collections at one open session (the server builds the link).
export function repairRoute(collections, expected_digest, target_agent_id) {
  return guarded('/api/routes/repair', {collections, expected_digest, target_agent_id});
}

export function resolveSend(target) { return send('/resolve', {target}); }
// `allowResume`: the user was told that the T3 Code thread is stopped, and that this starts it again.
export function submitSend(request_id, target, text, task = null, screenshot = null, allowResume = false) {
  return send('', {request_id, target, text, ...(task ? {task} : {}), ...(screenshot ? {screenshot} : {}),
    ...(allowResume ? {allow_resume: true} : {})});
}
export function receiptSend(request_id, app_epoch) { return send('/receipt', {request_id, app_epoch}); }

export function saveReply(payload) { return api('POST', '/api/replies', payload); }

export function ackItems(items, undo = false) { return api('POST', '/api/ack', {items, undo}); }

// {status: 200, data, etag} or, when the map is unchanged since `etag`, {status: 304, generated, etag}.
// An abort through `signal` rejects with the browser's AbortError.
export async function fetchGraph(recent, { etag = null, signal = null } = {}) {
  const init = { cache: 'no-store', headers: etag ? { 'If-None-Match': etag } : {} };
  if (signal) init.signal = signal;
  let res;
  try { res = await fetch('/api/graph' + (recent ? '?recent=1' : ''), init); }
  catch (e) {
    if (e.name === 'AbortError' || signal?.aborted) throw e;   // refresh() reads signal.reason
    const down = new Error('the map server is not running'); down.status = 0; throw down;
  }
  const tag = res.headers.get('ETag');
  if (res.status === 304) {
    const generated = Number(res.headers.get('X-Generated'));
    return { status: 304, generated: Number.isFinite(generated) && generated > 0 ? generated : null, etag: tag || etag };
  }
  let data = null;
  try { data = await res.json(); } catch (e) { if (e.name === 'AbortError' || signal?.aborted) throw e; }
  if (!res.ok || !data) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.status = res.status; err.data = data;
    throw err;
  }
  return { status: 200, data, etag: tag };
}

function enqueue(run) {
  turn++;
  pending++;
  queue = queue.then(run).finally(() => { pending--; });
  return queue;
}

export async function loadArrangement(allowed = () => true) {
  if (pending || app.unsaved || !allowed()) return false;
  const made = ++turn, state = await api('GET', '/api/arrangement');
  if (made !== turn || pending || app.unsaved || !allowed()) return false;
  const next = state.layouts.find(l => l.id === state.settings.current);
  const changed = app.rev !== state.rev || !same(currentLayout(), next) || !same(app.settings, state.settings);
  if (changed) adopt(state);
  else app.layouts = state.layouts;
  return changed;
}

// Store order is irrelevant; null link entries are optimistic deletions.
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return Object.keys(a).every(k => same(a[k] ?? null, b[k] ?? null))
    && Object.keys(b).every(k => same(a[k] ?? null, b[k] ?? null));
}

function handleWriteError(e, label, firstSave = null) {
  if (e.status === 409 && e.data?.version === 2) { adopt(e.data); return 'conflict'; }
  app.unsaved = { reason: e.message, label, firstSave };
  return 'failed';
}

async function write(body) {
  if (body.op === 'save' || body.op === 'forget' || body.op === 'layout' && ['groups', 'windows', 'include'].some(k => k in body.patch)) body.base_rev = app.rev;
  const reply = await api('PUT', '/api/arrangement', body);
  if (body.op === 'save' || body.op === 'forget') acknowledge(reply);
}

function mutation(body, label) {
  const made = generation, payload = structuredClone(body);
  return enqueue(async () => {
    if (made !== generation) return 'dropped';
    if (app.unsaved) return 'failed';
    try { await write(payload); return 'ok'; }
    catch (e) { return handleWriteError(e, label, payload.op === 'save' && !payload.amend ? payload : null); }
  });
}

function captureSave() {
  const layout = currentLayout();
  // A migrated group can lack an anchor until its first save.
  for (const g of app.arr.groups) layout.groups[g.id] ??= {x: 0, y: 0};
  app.shared = decompose(app.arr, app.shared, layout);
  return app.shared;
}

export function commit(label, amend, { seeds = {}, layoutPatch = null } = {}) {
  const before = app.shared;
  captureSave();
  for (const layout of app.layouts) reconcileViewMembership(before, app.shared, layout, layout === currentLayout());
  const body = { op: 'save', layout_id: currentLayout().id, save: app.shared, label: label.slice(0, 120), amend: !!amend, mode: 'edit', seeds };
  if (layoutPatch) body.layout_patch = layoutPatch;
  return mutation(body, label);
}

export function forgetWindow(id, label) {
  const made = generation;
  return enqueue(async () => {
    if (made !== generation || app.unsaved) return 'dropped';
    try { await write({op: 'forget', window_id: id, label: label.slice(0, 120)}); }
    catch (e) {
      if (e.status === 409 && e.data?.version === 2) { adopt(e.data); return 'conflict'; }
      return 'failed';
    }
    delete app.shared.windows[id];
    const removed = new Set([id]);
    for (const group of app.shared.groups) {
      if (!group.members.includes(id)) continue;
      group.members = group.members.filter(wid => wid !== id);
      if (!group.members.length) removed.add(group.id);
    }
    for (const layout of app.layouts) {
      delete layout.windows[id];
      if (layout.include) layout.include = layout.include.filter(key => !removed.has(key));
      delete layout.links.windows[id];
    }
    delete discoveredPoints[id];
    app.arr = compose(app.shared, currentLayout());
    return 'ok';
  });
}

export function commitLayout(patch) {
  return mutation({ op: 'layout', layout_id: currentLayout().id, patch }, 'Layout');
}

function captureSettings(patch) {
  const tokens = Object.keys(patch).map(key => [key, {}]);
  for (const [key, token] of tokens) dirtySettings.set(key, token);
  return () => {
    for (const [key, token] of tokens) if (dirtySettings.get(key) === token) dirtySettings.delete(key);
  };
}

export function commitSettings(patch) {
  const saved = captureSettings(patch);
  return mutation({ op: 'settings', patch }, 'Settings').then(status => {
    if (status === 'ok') saved();
    return status;
  });
}

export function retryUnsaved() {
  if (!app.unsaved) return Promise.resolve('dropped');
  const save = structuredClone(captureSave());
  const {id, name, ...patch} = structuredClone(currentLayout());
  delete patch.hidden;
  delete patch.subgroup;   // set when the View is created, never changed
  if (id === 'main') delete patch.include;
  const settings = Object.fromEntries([...dirtySettings.keys()].map(k => [k, app.settings[k]]));
  const settingsSaved = captureSettings(settings);
  const label = app.unsaved.label, made = generation;
  // A discovery that did not reach the server still needs its atomic cross-layout seeds.
  const seeds = {main_windows: {...pendingDiscovery}};
  return enqueue(async () => {
    if (made !== generation || !app.unsaved) return 'dropped';
    let firstSave = app.unsaved.firstSave;
    try {
      // Retry a failed undoable step before amending it with later local edits.
      if (firstSave) { await write(firstSave); firstSave = null; }
      await write({ op: 'save', layout_id: id, save, label: label.slice(0, 120), amend: true, mode: 'edit', seeds });
      forgetDiscovery(seeds.main_windows);
      await write({ op: 'layout', layout_id: id, patch });
      if (Object.keys(settings).length) { await write({ op: 'settings', patch: settings }); settingsSaved(); }
      app.unsaved = null;
      return 'ok';
    } catch (e) { return handleWriteError(e, label, firstSave); }
  });
}

function forgetDiscovery(points, target = pendingDiscovery) {
  for (const id of Object.keys(points)) delete target[id];
}
export function discoveryPoint(id) { return discoveredPoints[id]; }
export function discover(seeds) {
  const points = seeds.main_windows || {};
  Object.assign(pendingDiscovery, points);
  Object.assign(discoveredPoints, points);
  return commit('Placed windows', true, {seeds}).then(result => {
    if (result === 'ok') forgetDiscovery(points);
    return result;
  });
}

export function step(kind) {
  return enqueue(async () => {
    if (app.unsaved) {
      if (kind !== 'undo') return 'dropped';
      return await reloadNow() ? 'discarded' : 'failed';
    }
    try { adopt(await api('POST', '/api/' + kind, {base_rev: app.rev})); return 'ok'; }
    catch (e) {
      if (e.status === 409 && e.data?.version === 2) { adopt(e.data); return 'conflict'; }
      return 'failed';
    }
  });
}

async function reloadNow() {
  try { adopt(await api('GET', '/api/arrangement')); return true; }
  catch (e) { app.ui.refreshError = e.message; return false; }
}

export function catalogue(body) {
  return enqueue(async () => {
    if (app.unsaved) return 'dropped';
    try { await write(body); }
    catch (e) {
      if (e.status === 409 && e.data?.version === 2) { adopt(e.data); return 'conflict'; }
      app.ui.refreshError = e.message;
      return 'failed';
    }
    return await reloadNow() ? 'ok' : 'failed';
  });
}

export function restoreSave(save, label) {
  const layout_id = currentLayout().id, snapshot = structuredClone(save);
  return enqueue(async () => {
    if (app.unsaved) return 'dropped';
    try { await write({op: 'save', layout_id, save: snapshot, label: label.slice(0, 120), amend: false, mode: 'restore'}); }
    catch (e) { return handleWriteError(e, label); }
    return await reloadNow() ? 'ok' : 'failed';
  });
}

export function idle() { return queue.then(() => true); }
export function listSaves() { return api('GET', '/api/saves'); }
export function addSave(name) {
  return api('POST', '/api/saves', {name, save: decompose(app.arr, app.shared, currentLayout())});
}
export function getSave(id) { return api('GET', '/api/saves/' + encodeURIComponent(id)); }
export function deleteSave(id) { return api('DELETE', '/api/saves/' + encodeURIComponent(id)); }
