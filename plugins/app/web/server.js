// The only module that talks to the local server. Full state replaces the working
// copy; write acknowledgments never do.

import { app, compose, currentLayout, decompose, emptyArrangement, reconcileViewMembership } from './state.js';
import { holdsReload } from './reload.js';
import { store } from './util.js';

let sendToken = document.querySelector('meta[name="agents-map-token"]')?.content || '';

let changing = 0;   // requests on their way that are more than a look
async function api(method, ...rest) {
  if (method === 'GET') return request(method, ...rest);
  changing++;
  try { return await request(method, ...rest); } finally { changing--; }
}
async function request(method, path, body, headers = {}, signal) {
  const init = { method: method, headers: {...headers}, signal };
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
holdsReload(() => changing > 0 || pending > 0 || !!app.unsaved);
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
async function guarded(path, body, method = 'POST', signal) {
  // A send just after leaving Your name must not overtake its settings write.
  if ((path === '/api/send' || path === '/api/launch') && dirtySettings.has('your_name')) await queue;
  try { return await api(method, path, body, {'X-Agents-Map-Token': sendToken}, signal); }
  catch (err) {
    if (path === '/api/t3/model' && body.revision) throw err;  // T3 writes have no idempotency key.
    if (path === '/api/operator-presence' && body.action === 'announce') throw err;
    // A change that can prompt for native confirmation must never be replayed.
    if (err.status !== 403 || path === '/api/minibrain-agent/model' ||
        (path.startsWith('/api/minibrain-agent/computer-use') && !path.endsWith('/options')) ||
        !await refreshSendToken().catch(() => false)) throw err;
    return api(method, path, body, {'X-Agents-Map-Token': sendToken}, signal);
  }
}

function send(path, body) { return guarded('/api/send' + path, body); }

// One page of an agent's conversation, or of what came before it: `before` is an earlier reply's `earlier`,
// `env` the T3 Code environment its thread is known in.
export function readChat(agent, {env = '', limit, before = null, signal} = {}) {
  const query = new URLSearchParams({agent, limit, ...(env ? {env} : {}), ...(before === null ? {} : {before})});
  return guarded('/api/chat?' + query, null, 'GET', signal);
}

// Only an opaque reference from that message can retrieve a saved image.
export async function readChatImage(id) {
  if (app.ui.obfuscate || app.graph?.demo || !/^[a-f0-9]{32}$/.test(id)) return null;
  const image = await guarded('/api/chat-image/' + id, null, 'GET');
  if (!['image/png', 'image/jpeg'].includes(image?.mime) || typeof image.data !== 'string' ||
      !image.data || /[^a-zA-Z0-9+/=]/.test(image.data)) return null;
  return 'data:' + image.mime + ';base64,' + image.data;
}

// Open or reveal a chat-mentioned file by ephemeral server id.
export function openChatFile(fileId, obfuscate = false) {
  return guarded('/api/open-file', {file_id: fileId, ...(obfuscate ? {obfuscate: true} : {})});
}

// All that one agent and the user said about one card or in one chat, oldest first. `thread` is `<collection>/<id>` or a chat's id.
export function readThread(agent, {env = '', thread, signal} = {}) {
  return guarded('/api/chat?' + new URLSearchParams({agent, thread, ...(env ? {env} : {})}), null, 'GET', signal);
}

// His chats with their titles, and closing one. Writing in it opens it again.
export function listChats() { return guarded('/api/chats', null, 'GET'); }
export function closeChat(agent, env, thread) { return guarded('/api/chats/close', {agent, ...(env ? {env} : {}), thread}); }

// Unified inbox disposition & read-cursor sync (Phase 3).
function inboxPayload({env, card_key, kind, ...rest}) {
  if (env) rest.target = {...rest.target, env};
  if (card_key) rest.card_key = card_key;
  rest.kind = kind === 'question-follow' ? 'question' : kind;
  return rest;
}
export function settleTopic(payload) { return guarded('/api/inbox/settle', inboxPayload(payload)); }
export function restoreTopic(payload) { return guarded('/api/inbox/restore', payload); }
export function markTopicSeen(topic_id, seen_cursor) { return guarded('/api/inbox/seen', {topic_id, seen_cursor}); }
export function followTopic(payload) { return guarded('/api/inbox/follow', inboxPayload(payload)); }
export function queryInboxTopics({disposition = '', q = '', cursor = '', limit = 50} = {}) {
  const params = new URLSearchParams();
  if (disposition) params.set('disposition', disposition);
  if (q) params.set('q', q);
  if (cursor) params.set('cursor', cursor);
  if (limit != null) params.set('limit', String(limit));
  const qs = params.toString();
  return guarded('/api/inbox/topics' + (qs ? '?' + qs : ''), null, 'GET');
}

export function setOperatorPresence(action, updated_at) { return guarded('/api/operator-presence', {action, updated_at}); }

export function changeUpdates(body) { return guarded('/api/updates', body); }

// Watched folders: the list with the brains found in each; op is add, remove, rescan, choose or reveal.
export function listFolders() { return guarded('/api/folders', null, 'GET'); }
export function changeFolders(op, body) { return guarded('/api/folders/' + op, body); }

export function t3Model(body) { return guarded('/api/t3/model', body); }

// T3 Code: its state, and the map's own sign-in to it. Every reply but the status holds the new status as `t3`.
export function t3Status() { return guarded('/api/t3/status', null, 'GET'); }
export function t3Connect() { return guarded('/api/t3/connect', {}); }
export function t3ConnectFallback() { return guarded('/api/t3/connect/fallback', {}); }
export function t3CancelFallback() { return guarded('/api/t3/connect/cancel', {}); }
export function t3Disconnect() { return guarded('/api/t3/disconnect', {}); }
// Minibrain Agent. Only the fallback for older builds sends a pasted code.
export function minibrainComputerUse(agent) {
  return guarded('/api/minibrain-agent/computer-use/options', {agent});
}
export function queueComputerUse(agent, {target, queue_revision}, enabled) {
  return guarded('/api/minibrain-agent/computer-use/queue', {
    agent, target, expected_revision: queue_revision, request_id: crypto.randomUUID(), enabled,
  });
}
export function cancelComputerUse(agent, {target, request_id, enabled}) {
  return guarded('/api/minibrain-agent/computer-use/cancel', {agent, target, request_id, enabled});
}
export function minibrainControls(agent, receipt) {
  if (!receipt) return guarded('/api/minibrain-agent/controls', {agent, controls_version: 2});
  const {target, request_id, enabled, model_id, controls_version, turn_id} = receipt;
  return guarded('/api/minibrain-agent/controls', {agent, target, request_id, enabled, model_id, controls_version, turn_id});
}
export function changeAgentControl(agent, {target, request_id, enabled, model_id, controls_version, turn_id}, expected_revision) {
  const action = model_id === undefined ? 'computer-use' : 'model';
  return guarded('/api/minibrain-agent/' + action, {
    agent, target, expected_revision, request_id, enabled, model_id, controls_version, turn_id,
  });
}
export function minibrainStatus() {
  return guarded('/api/minibrain-agent/status' + (app.ui.obfuscate ? '?obfuscate=1' : ''), null, 'GET');
}
export function minibrainConnect(payload) {
  return guarded('/api/minibrain-agent/connect', {payload, ...(app.ui.obfuscate ? {obfuscate: true} : {})});
}
export function minibrainCancel() {
  return guarded('/api/minibrain-agent/connect/cancel', app.ui.obfuscate ? {obfuscate: true} : {});
}
export function minibrainDisconnect() {
  return guarded('/api/minibrain-agent/disconnect', app.ui.obfuscate ? {obfuscate: true} : {});
}
// Bridges between agents, and who muted whom. op: mode, create, approve, deny, pause, resume, remove or unmute.
// Every reply is the new list; that to approve also has the receipt of the message it sent.
export function listBridges() { return guarded('/api/bridges', null, 'GET'); }
export function changeBridges(op, body) { return guarded('/api/bridges', {op, ...body}); }

// A question a T3 Code agent waits on, by its opaque ref. `answers`: one {choices: [option index], text} per question.
export function readQuestion(ref) { return guarded('/api/t3/question/read', {ref}); }
export function respondQuestion(ref, revision, answers) { return guarded('/api/t3/question/respond', {ref, revision, answers}); }
// A pending interaction a Minibrain Agent session waits on.
export function readMinibrainQuestion(agent) {
  return guarded('/api/questions?' + new URLSearchParams({agent}), null, 'GET');
}
export function respondMinibrainQuestion({agent, interaction_id, revision, answers, request_id}) {
  return guarded('/api/questions/answer', {agent, interaction_id, revision, answers, request_id});
}

// Stale lane-links: point these registered collections at one open session (the server builds the link).
export function repairRoute(route, target, recent) {
  return guarded('/api/routes/repair', {
    collections: route.collections.map(c => c.id), expected_digest: route.old_link_digest,
    review_digest: route.review_digest, target_agent_id: target.id, target_digest: target.digest, recent,
  });
}

export function resolveSend(target) { return send('/resolve', {target}); }
// `allowResume`: the user was told that the T3 Code thread is stopped, and that this starts it again.
// `record`: what the server writes down before it sends this, for agents to check (threads.py).
function mediaFields(items) {
  if (!items) return {};
  if (typeof items === 'string') return {screenshot: items};  // Journeys
  return {attachments: items.map(({kind, name, data, base64}) =>
    kind === 'file' ? {attachment: {name, data}} : {screenshot: base64})};
}
export function submitSend(request_id, target, text, task = null, media = null, allowResume = false, record = null, when = null, tagged = false) {
  return send('', {request_id, target, text, ...(task ? {task} : {}), ...mediaFields(media),
    ...(allowResume ? {allow_resume: true} : {}), ...(record ? {record} : {}),
    ...(when ? {when} : {}), ...(tagged ? {tagged: true} : {})});
}
export function receiptSend(request_id, app_epoch) { return send('/receipt', {request_id, app_epoch}); }
export function launchSession({host = '', project, env = '', title = null, text = '', request_id, attachments}) {
  return guarded('/api/launch', {...(host ? {host} : {}), project, ...(env ? {env} : {}), ...(title ? {title} : {}), text, request_id,
    ...mediaFields(attachments)});
}
export function promoteSend(agent, {env = '', requestId, turnId = null} = {}) {
  return send('/promote', {agent, ...(env ? {env} : {}), request_id: requestId, ...(turnId ? {turn_id: turnId} : {})});
}
export function stopAgent(agent, {env = '', turnId, requestId} = {}) {
  return guarded('/api/stop', {agent, ...(env ? {env} : {}), turn_id: turnId, request_id: requestId});
}

// Takes back the answers to one version of a card, or only its Asked mark.
export function undoReply(payload) { return api('POST', '/api/replies', {...payload, undo: true}); }

// Dismisses an open task locally (without waking its agent), or retracts that dismissal when undo is true.
export function dismissTaskRequest(payload, undo = false) {
  return guarded('/api/task-dismiss', {...payload, ...(undo ? {undo: true} : {})});
}

export function ackItems(items, undo = false) { return api('POST', '/api/ack', {items, undo}); }

// {status: 200, data, etag} or, when the map is unchanged since `etag`, {status: 304, generated, etag}.
// An abort through `signal` rejects with the browser's AbortError.
// `closed`: ids of tasks to be told about when they are closed.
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

// Ends the request of `ctrl` with a TimeoutError once the server is stuck: too slow with something small as well.
// A slow answer is waited for, as asking again would only give a busy server more to do.
// Returns the function that stops watching, for when the request has ended.
const CHECK_MS = 5000, STUCK_MS = 10000;
export function endWhenStuck(ctrl) {
  let ended = false, timer = setTimeout(look, CHECK_MS);
  async function look() {
    let answers = true;
    try { await fetch('/api/brand', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(STUCK_MS) }); }
    catch (e) { answers = false; }
    if (ended || ctrl.signal.aborted) return;
    if (answers) timer = setTimeout(look, CHECK_MS);
    else ctrl.abort(new DOMException('request timed out', 'TimeoutError'));
  }
  return () => { ended = true; clearTimeout(timer); };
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

// Only a named restore changes the workspace. The server identifies the exact step,
// including across edits in other tabs. Only pins and decorations follow it between tabs.
const HISTORY = 'agents-map.restore-history.v2';
function exchangeWorkspace({restore_id: id, restore_ids: live}, kind, capture) {
  if (!id || !capture) return;
  const shared = store('local', HISTORY) || {}, tab = store('session', HISTORY) || {};
  if (live) for (const records of [shared, tab]) {
    for (const key of Object.keys(records)) if (!live.includes(key)) delete records[key];
  }
  const previous = shared[id];
  if (!live && !previous) return;
  const {chats: {pinned, ...placement}, decorations} = capture();
  const chats = tab[id]?.kind === kind ? tab[id].placement : placement;
  shared[id] = {pinned, decorations};
  if (live || tab[id]?.kind === kind) tab[id] = {kind: kind === 'undo' ? 'redo' : 'undo', placement};
  store('local', HISTORY, shared);
  store('session', HISTORY, tab);
  if (previous) return {chats: {...chats, pinned: previous.pinned}, decorations: previous.decorations};
}

async function write(body) {
  if (body.op === 'save' || body.op === 'forget' || body.op === 'layout' && ['groups', 'windows', 'include'].some(k => k in body.patch)) body.base_rev = app.rev;
  const reply = await api('PUT', '/api/arrangement', body);
  if (body.op === 'save' || body.op === 'forget') acknowledge(reply);
  return reply;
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
    forgetPoint(id);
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

// Puts a desktop app on the map or takes it off. Resolves to '' or to what went wrong: unlike the
// other settings nothing here is kept to be saved later.
export function commitSource(host, enabled) {
  return enqueue(async () => {
    try { await write({ op: 'settings', patch: { sources: { [host]: enabled } } }); }
    catch (e) { return e.message; }
    app.settings.sources = {...app.settings.sources, [host]: enabled};
    return '';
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
export function forgetPoint(id) { delete discoveredPoints[id]; delete pendingDiscovery[id]; }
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

export function step(kind, capture) {
  return enqueue(async () => {
    if (app.unsaved) {
      if (kind !== 'undo') return {result: 'dropped'};
      return {result: await reloadNow() ? 'discarded' : 'failed'};
    }
    let state;
    try { state = await api('POST', '/api/' + kind, {base_rev: app.rev}); }
    catch (e) {
      if (e.status === 409 && e.data?.version === 2) { adopt(e.data); return {result: 'conflict'}; }
      return {result: 'failed'};
    }
    const workspace = exchangeWorkspace(state, kind, capture);
    adopt(state);
    return {result: 'ok', workspace};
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

export function restoreSave(save, label, capture) {
  const layout_id = currentLayout().id, snapshot = structuredClone(save);
  return enqueue(async () => {
    if (app.unsaved) return 'dropped';
    let reply;
    try { reply = await write({op: 'save', layout_id, save: snapshot, label: label.slice(0, 120), amend: false, mode: 'restore'}); }
    catch (e) { return handleWriteError(e, label); }
    exchangeWorkspace(reply, 'restore', capture);
    return await reloadNow() ? 'ok' : 'failed';
  });
}

export function idle() { return queue.then(() => true); }
export function listSaves() { return api('GET', '/api/saves'); }
export function addSave(name, workspace) {
  return api('POST', '/api/saves', {name, workspace, save: decompose(app.arr, app.shared, currentLayout())});
}
export function getSave(id) { return api('GET', '/api/saves/' + encodeURIComponent(id)); }
export function deleteSave(id) { return api('DELETE', '/api/saves/' + encodeURIComponent(id)); }
