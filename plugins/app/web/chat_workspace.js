// Floating map-overlay slots. Order and dock are the requested layout. Narrow screens and
// Table only project a smaller visible subset until the user changes that layout.
import { app, staleSnapshot } from './state.js';
import { $, clamp, el, store, t3Env, uiScale } from './util.js';
import { agentLink, agentPills, canChatAgent, hostBadge, openInHostLink, pinMark, syncOpenInHostLink } from './render.js';
import { decorateChipLike, decorationKey } from './decorations.js';
import { mountChat } from './chat.js';
import { mountTalk } from './talk.js';
import { cameUp, guard, showWait } from './guard.js';
import { canSettleTopic, topicsForChats } from './inbox.js';
import { onInboxBroadcast } from './marks.js';
import { keepsPlace, placeOf } from './reload.js';
import { clearScreenshot, paperclipIcon, renderStagedAttachment } from './screenshot.js';
import { destination, ownConversation, ownsDelivery, sameTarget, syncReaders, watchReaders } from './conversation.js';

export const FLOAT_BODY_CLICK = false;
const STORAGE = 'agents-map.chats.v1';
const PIN_STORAGE = 'agents-map.chat-pins.v1';
const MAX_PINS = 64, MAX_MARKS = 1024;
const waiting = new Map();    // destinations whose host or topic has not loaded yet
const slots = $('chat-slots'), tray = $('chat-tray');
const cards = new Map();
// A destination can disappear while names are hidden. Keep its delivery key in memory
// so the unavailable chat can still hold a draft or attachment when names return.
const hiddenUnsent = new Map();
let hiddenLayout = null;
let H, order = [], dock = [], shown = [], folded = [], active = null, last = null;
let parked = false, generation = 0, tick = 0, composing = false, pointer = null, deferred = null;
let drag = null, requestLayout, pendingSync = false;
let pinnedRefs = new Set(), autoDismissed = new Set(), restored = false, bootPending = true, pinsLoaded = false;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const showingJourneys = () => document.documentElement.classList.contains('show-journeys');
const pinsAllowed = () => !!app.model && !app.ui.obfuscate && !app.graph?.demo;
const isPinned = c => !!c && pinnedRefs.has(c.ref);
const orderDock = list => [...list.filter(isPinned), ...list.filter(c => !isPinned(c))];

export function chatGeometry(width, height, index, scale, count) {
  const gap = 12, minCard = Math.ceil(336 * scale), trayHeight = Math.ceil(42 * scale);
  const minStage = Math.max(520, index + Math.ceil(320 * scale));
  const preferred = Math.max(minStage, index + Math.ceil(400 * scale));
  const capacity = height - trayHeight - gap * 2 < Math.ceil(400 * scale) ? 0 :
    clamp(Math.floor((width - minStage - gap) / (minCard + gap)), 0, 3);
  const n = Math.min(capacity, count);
  const card = n ? clamp(Math.floor((width - preferred - gap * (n + 1)) / n), minCard, Math.floor(440 * scale)) : 0;
  return {capacity, card, gap, trayHeight};
}

function geometry() {
  const workspace = $('workspace'), index = $('index');
  const taken = ['roadmap-drawer', 'split-resizer', 'roadmap-tab'].reduce((sum, id) => sum + $(id).offsetWidth, 0);
  const inset = index.classList.contains('collapsed') ? 0 : index.offsetWidth + 20;
  return {...chatGeometry(workspace.clientWidth - taken, workspace.clientHeight, inset, uiScale(), order.length), right: taken};
}

function syncOverlay(size, visibleCount, minimizedCount) {
  const ws = $('workspace');
  const insetRight = visibleCount ? visibleCount * size.card + (visibleCount + 1) * size.gap : 0;
  const bottom = minimizedCount ? size.trayHeight : 0;
  ws.style.setProperty('--chat-right', size.right + 'px');
  ws.style.setProperty('--chat-bottom', bottom + 'px');
  ws.style.setProperty('--chat-inset-right', insetRight + 'px');
  ws.style.setProperty('--chat-inset-bottom', bottom + 'px');
  slots.style.setProperty('--chat-width', size.card + 'px');
  slots.style.setProperty('--chat-gap', size.gap + 'px');
  tray.style.height = size.trayHeight + 'px';
}

const layout = () => {
  const doc = {version: 1, open: order.map(c => c.ref), minimized: dock.map(c => c.ref), active: last?.ref || null};
  const auto = [...cards.values()].filter(c => c.auto).map(c => c.ref);
  // A starting timestamp keeps this chat quiet. Only a real cursor can clear a badge elsewhere.
  const seen = {}, baseline = {};
  // Put missing destinations back in their requested positions for reload, Save and Undo.
  for (const [ref, {list, index, options}] of waiting) {
    if (list === 'open' && doc.open.length >= 3) doc.minimized.push(ref);
    else doc[list].splice(index, 0, ref);
    if (options.auto) auto.push(ref);
    if (options.seen !== null) seen[ref] = options.seen;
    else if (options.baseline) baseline[ref] = options.baseline;
  }
  if (auto.length) doc.auto = auto;
  for (const c of [...order, ...dock]) {
    if (c.topic) continue;
    if (c.owner.hasCursor) seen[c.ref] = c.owner.seen;
    else if (c.owner.seen) baseline[c.ref] = c.owner.seen;
  }
  if (Object.keys(seen).length) doc.seen = seen;
  if (Object.keys(baseline).length) doc.baseline = baseline;
  if (autoDismissed.size) doc.dismissed = [...autoDismissed];
  return doc;
};
const hasSaved = () => !!(cards.size || waiting.size || autoDismissed.size);
const remembered = () => hiddenLayout || store('session', STORAGE) || store('local', STORAGE);

// Read progress belongs to the destination even while another layout is showing.
// Keep recently used destinations last so they survive pruning.
function keepMarks(prior, updates, combine) {
  const marks = new Map();
  for (const source of [prior, updates]) {
    for (const [ref, at] of Object.entries(source || {})) {
      if (!ref.startsWith('["session",') || !Number.isFinite(at) || at < 0 || !validPinRef(ref)) continue;
      const value = combine(at, marks.get(ref) ?? at);
      marks.delete(ref);
      marks.set(ref, value);
    }
  }
  return Object.fromEntries([...marks].slice(-MAX_MARKS));
}

function publishLayout(positions) {
  const shared = store('local', STORAGE);
  positions.seen = keepMarks(shared?.seen, positions.seen, Math.max);
  // Auto-docking in another window must not advance a starting timestamp.
  positions.baseline = keepMarks(shared?.baseline, positions.baseline, Math.min);
  store('local', STORAGE, positions);
}

// A new tab starts from the last layout in this browser. Once open it owns its copy,
// even if that copy is empty. Keep the newest read mark when switching windows.
function save(publish = true) {
  if (!restored || app.ui.obfuscate) return;
  const doc = layout();
  store('session', STORAGE, doc);
  if (publish) {
    const {active, ...positions} = doc;
    publishLayout(positions);
  }
}

// Reading a reply can be the last thing done before closing the window. Update the
// mark immediately without replacing a layout chosen in another window.
function saveRead(ref, at) {
  save(false);
  const shared = store('local', STORAGE) || {version: 1, open: [], minimized: []};
  if (at <= (shared.seen?.[ref] ?? -1)) return;
  shared.seen = keepMarks(shared.seen, {[ref]: at}, Math.max);
  store('local', STORAGE, shared);
}

// Another window can advance a read mark, but only this window changes its positions.
function receiveMarks(marks) {
  let changed = false;
  for (const [ref, at] of Object.entries(marks || {})) {
    if (!ref.startsWith('["session",') || !Number.isFinite(at) || at < 0) continue;
    const card = cards.get(ref), target = card?.owner || waiting.get(ref)?.options;
    if (!target) continue;
    const prior = card && !target.hasCursor && !target.seen ? null : target.seen;
    if (at <= (prior ?? -1)) continue;
    target.seen = at;
    if (card) {
      target.hasCursor = true;
      target.needsBaseline = false;
      updateStatus(card);
    }
    changed = true;
  }
  if (changed) save(false);
}

keepsPlace('chats', () => restored && hasSaved() && !app.ui.obfuscate ? layout() : null);

function validPinRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 4096) return false;
  let parts;
  try { parts = JSON.parse(ref); } catch { return false; }
  if (!Array.isArray(parts) || !parts.every(p => typeof p === 'string')) return false;
  if (parts[0] === 'session') return parts.length === 5 && !!parts[2] && !!parts[3];
  if (parts[0] === 'thread') return parts.length === 7 && !!parts[2] && !!parts[3] && !!parts[5] && !!parts[6];
  return false;
}

function readPins() {
  const raw = store('local', PIN_STORAGE);
  if (!Array.isArray(raw)) return new Set();
  const next = new Set();
  for (const ref of raw) {
    if (validPinRef(ref)) next.add(ref);
    if (next.size >= MAX_PINS) break;
  }
  return next;
}

function savePins(refs = pinnedRefs) {
  const list = [...refs].slice(-MAX_PINS);
  store('local', PIN_STORAGE, list.length ? list : null);
}

function verified(agent, topic) {
  if (app.ui.obfuscate || app.graph?.demo || !canChatAgent(agent)) return false;
  if (!topic) return true;
  const talk = topic.talk;
  return !!talk?.thread && ['threads', 'settled'].includes(topic.section) && !topic.isQuestion && !topic.isBridge &&
    !['launch', 'question-follow'].includes(topic.kind) && topic.agentId === agent.id && talk.agent === agent.id &&
    (talk.env || '') === t3Env(agent) && (topic.agentEnv || '') === t3Env(agent) &&
    (topic.isChat || topic.cardKey === talk.thread) && (!topic.card || topic.card.agentId === agent.id);
}

const projection = () => H.projectCurrentInbox({agentId: null, project: 'All', query: ''});
function resolve(ref, proj) {
  let parts;
  try { parts = JSON.parse(ref); } catch { return null; }
  if (!Array.isArray(parts)) return null;
  const agent = app.model?.allById.get(parts[3]);
  const topic = parts[0] === 'thread' ? proj.allByTopic.get(parts[5]) : null;
  if (!verified(agent, topic) || destination(agent, topic) !== ref) return null;
  const item = topic && H.threadItem(topic, agent);
  const key = item ? H.messageKey(item) : H.composerKey(agent);
  return {ref, agent, topic, item, key};
}

function ensurePinsLoaded() {
  if (!pinsAllowed()) { pinnedRefs = new Set(); pinsLoaded = false; return; }
  if (pinsLoaded) return;
  pinnedRefs = readPins();
  pinsLoaded = true;
}

// Named saves have no marks and Undo can hold a cursor older than another tab's.
function marksFor(ref, shared, doc) {
  const reads = [shared?.seen?.[ref], doc?.seen?.[ref]].filter(Number.isFinite);
  const starts = [shared?.baseline?.[ref], doc?.baseline?.[ref]].filter(Number.isFinite);
  return {seen: reads.length ? Math.max(...reads) : null, baseline: starts.length ? Math.min(...starts) : null};
}

function placeChats(doc, proj) {
  const shared = store('local', STORAGE);
  waiting.clear();
  const auto = new Set(Array.isArray(doc.auto) ? doc.auto : []), placed = new Set();
  function place(list) {
    const next = [];
    if (!Array.isArray(doc[list])) return next;
    for (const [index, ref] of doc[list].entries()) {
      if (placed.has(ref) || !validPinRef(ref)) continue;
      placed.add(ref);
      let c = cards.get(ref);
      const {seen, baseline} = marksFor(ref, shared, doc);
      if (!c) {
        const match = hiddenUnsent.get(ref) || resolve(ref, proj);
        const options = {auto: auto.has(ref), seen, baseline, dockBaseline: true};
        if (!match || ownsDelivery(match.key)) {
          waiting.set(ref, {list, index, options});
          continue;
        }
        c = createCard(match, options);
      } else if (!c.topic && seen !== null && (!c.owner.hasCursor || seen > c.owner.seen)) {
        c.owner.seen = seen;
        c.owner.hasCursor = true;
        c.owner.needsBaseline = false;
      }
      c.auto = auto.has(ref);
      next.push(c);
    }
    return next;
  }
  order = place('open');
  dock = place('minimized');
}

function restoreDestinations(proj) {
  ensurePinsLoaded();
  if (!pinsAllowed()) return false;
  let changed = false;
  for (const ref of waiting.keys()) {
    const match = resolve(ref, proj);
    if (!match || ownsDelivery(match.key)) continue;
    placeChats(layout(), proj);
    changed = true;
    break;
  }
  let shared;
  for (const ref of pinnedRefs) {
    if (cards.has(ref)) continue;
    const match = resolve(ref, proj);
    if (!match || ownsDelivery(match.key)) continue;
    shared ??= store('local', STORAGE) || {};
    dock.push(createCard(match, {dockBaseline: true, ...marksFor(ref, shared)}));
    changed = true;
  }
  return changed;
}

// Keep only destinations. In particular, leave read cursors and delivery state in this tab.
export function savedChats(forUndo = false) {
  if (app.graph?.demo) return {open: [], minimized: [], pinned: []};
  const session = restored ? layout() : remembered();
  const pending = validLayout(session?.pending);
  const doc = pending ? session.pending : session;
  const refs = list => Array.isArray(list) ? list.filter(validPinRef) : [];
  const open = refs(doc?.open), minimized = refs(doc?.minimized);
  const placed = new Set([...open, ...minimized]);
  const pinned = [...readPins()];
  for (const ref of pinned) if (!placed.has(ref)) minimized.push(ref);
  const snapshot = {open, minimized, pinned};
  if (forUndo && (!pending || doc?.seen)) {
    snapshot.auto = refs(doc?.auto);
    snapshot.dismissed = refs(doc?.dismissed);
    snapshot.seen = doc?.seen || {};
    if (doc?.baseline) snapshot.baseline = doc.baseline;
  }
  return snapshot;
}

function hasUnsent(c) {
  return c.owner.words || c.owner.locked || c.owner.state?.failed || c.topic?.queued || c.topic?.isSending;
}

// Pending restores and undo snapshots can come from session storage after a reload.
function validLayout(snapshot) {
  return ['open', 'minimized', 'pinned'].every(k => Array.isArray(snapshot?.[k]) && snapshot[k].every(validPinRef)) &&
    ['auto', 'dismissed'].every(k => snapshot[k] === undefined || Array.isArray(snapshot[k])) &&
    new Set([...snapshot.open, ...snapshot.minimized]).size === snapshot.open.length + snapshot.minimized.length;
}

export function restoreSavedChats(snapshot) {
  if (app.graph?.demo || !validLayout(snapshot)) return;
  if (!restored || app.ui.obfuscate) {
    // Pins are shared immediately. Only this tab's placement waits for names to return.
    savePins(snapshot.pinned);
    hiddenLayout = {...remembered(), pending: {...snapshot, pinned: []}};
    store('session', STORAGE, hiddenLayout);
    const {open, minimized} = snapshot;
    publishLayout({version: 1, open, minimized});
    return;
  }
  changeLayout(() => {
    const proj = projection();
    const wanted = new Set([...snapshot.open, ...snapshot.minimized]);
    const keep = [];
    for (const c of [...order, ...dock]) {
      if (wanted.has(c.ref)) continue;
      if (hasUnsent(c)) keep.push(c);
      else dispose(c);
    }
    active = last = null;
    placeChats(snapshot, proj);
    dock.push(...keep);
    pinnedRefs = new Set(snapshot.pinned);
    pinsLoaded = true;
    savePins();
    dock = orderDock(dock);
    // As with an explicit close, keep Auto-dock from immediately reopening omitted chats.
    autoDismissed = new Set(snapshot.dismissed);
    if (app.ui.autoDock && !snapshot.dismissed) {
      for (const agent of app.model.allById.values()) {
        if (agent.run !== 'running' || !autoDockEligible(agent)) continue;
        const ref = destination(agent);
        if (!cards.has(ref)) autoDismissed.add(ref);
      }
    }
    syncChatWorkspace(proj);
    save();
  });
}

export function bootChatSettled() {
  bootPending = false;
}

export function restoreChats() {
  bootPending = false;
  if (!app.model) return;
  if (app.ui.obfuscate || app.graph?.demo) return;
  restored = true;
  pinnedRefs = readPins();
  pinsLoaded = true;
  const proj = projection();
  const session = remembered(), saved = placeOf('chats') || session;
  hiddenLayout = null;
  if (Array.isArray(saved?.dismissed)) {
    for (const ref of saved.dismissed) if (validPinRef(ref) && ref.startsWith('["session",')) autoDismissed.add(ref);
  }
  if (saved?.version === 1) {
    placeChats(saved, proj);
    last = order.find(card => card.ref === saved.active) || null;
  }
  hiddenUnsent.clear();
  if (validLayout(session?.pending)) {
    // Seed pending chats before restoring pins, which would otherwise start at the latest reply.
    return restoreSavedChats({...session.pending, pinned: [...pinnedRefs]});
  }
  restoreDestinations(proj);
  dock = orderDock(dock);
  // Restoring a position is not an activation. No field gets focus or a read mark.
  syncChatWorkspace(proj);
  save(!store('local', STORAGE));   // migrate an existing tab once
}

function wipe() {
  if (restored) {
    hiddenLayout = layout();
    store('session', STORAGE, hiddenLayout);
  }
  generation++;
  deferred = pointer = null;
  composing = pendingSync = pinsLoaded = restored = false;
  pinnedRefs = new Set();
  autoDismissed.clear();
  clearDrag();
  for (const c of cards.values()) {
    if (hasUnsent(c)) {
      const {ref, agent, topic, item, key} = c;
      hiddenUnsent.set(ref, {ref, agent, topic, item, key});
    }
    dispose(c);
  }
  cards.clear();
  waiting.clear();
  active = last = null;
  order = []; dock = []; shown = []; folded = [];
  slots.replaceChildren(); tray.replaceChildren();
  slots.hidden = tray.hidden = true;
  syncOverlay(geometry(), 0, 0);
}

function button(cls, text, label, run) {
  const b = el('button', cls, text);
  b.type = 'button';
  if (label) b.setAttribute('aria-label', label);
  if (run) b.addEventListener('click', run);
  return b;
}

function pinButton(run) {
  const b = button('chat-pin', '', '', run);
  b.setAttribute('aria-pressed', 'false');
  b.appendChild(pinMark());
  return b;
}

function label(parent, agent) {
  const badge = hostBadge(agent) || el('span', 'cli-tag ' + agent.cliClass, agent.abbr);
  badge.removeAttribute('title');
  const name = el('span', 'chat-name'), topic = el('span', 'chat-topic'), dot = el('span', 'chat-state-dot running');
  dot.setAttribute('aria-label', 'Running');
  parent.append(badge, dot, name, topic);
  return {name, topic, dot};
}

function syncDecoration(c) {
  const key = decorationKey(c.agent.id);
  if (c.decoKey === key) return;
  c.decoKey = key;
  decorateChipLike(c.chip, c.agent.id, {pinSlot: c.restore});
  decorateChipLike(c.header, c.agent.id, {pinSlot: c.titleEl, pinBefore: c.title.topic});
}

function createCard(match, {auto = false, dockBaseline = false, seen = null, baseline = null} = {}) {
  const {ref, agent, topic, key} = match;
  const root = el('article', 'chat-slot'), header = root.appendChild(el('div', 'chat-slot-head'));
  root.tabIndex = -1;
  root.dataset.agentId = agent.id;
  if (topic) root.dataset.topicId = topic.topicId;
  guard(root);
  const grip = header.appendChild(button('chat-grip', '⠿', 'Move chat'));
  grip.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight');
  const titleEl = header.appendChild(el('div', 'chat-slot-title'));
  const title = label(titleEl, agent);
  const identity = el('span', 'chat-identity');
  title.model = el('span', 'chat-model');
  title.name.replaceWith(identity);
  identity.append(title.name, title.model);
  const chip = el('div', 'chat-chip'), restore = chip.appendChild(button('chat-restore', '', '', () => open(ref)));
  chip.dataset.agentId = agent.id;
  if (topic) chip.dataset.topicId = topic.topicId;
  const small = label(restore, agent), pencil = restore.appendChild(el('span', 'chat-pencil', '✎'));
  pencil.setAttribute('aria-label', 'Draft');
  const file = restore.appendChild(el('span', 'chat-paperclip'));
  file.setAttribute('aria-label', 'Attachment');
  file.appendChild(paperclipIcon());
  const alert = chip.appendChild(button('chat-alert', '!', '', () => showIssue(c)));
  const chipPin = chip.appendChild(pinButton(() => togglePin(c, chipPin)));
  const issue = header.appendChild(button('chat-alert', '!', '', () => showIssue(c)));
  const hostOpen = header.appendChild(openInHostLink(agent, {compact: true}));
  const pinBtn = header.appendChild(pinButton(() => togglePin(c, pinBtn)));
  const minimize = header.appendChild(button('chat-minimize', '–', 'Minimize', () => remove(c, false)));
  const expand = header.appendChild(button('chat-expand', '□', 'Expand in Focus', () => expandCard(c)));
  const close = header.appendChild(button('chat-close', '×', 'Close', () => remove(c, true)));
  const owner = ownConversation(ref, key, topic ? H.messageDrafts : H.composerDrafts, H.pendingSends, read => {
    updateStatus(c);
    if (read) saveRead(ref, owner.seen);
  });
  if (!topic) {
    owner.seen = seen ?? (dockBaseline ? (baseline ?? agent.replies?.at(-1) ?? 0) : 0);
    // A known empty session starts at zero. A stale or transcript-only host may still
    // have history we have not received. Unresolved destinations stay in waiting.
    const empty = !owner.seen && !agent.stale && agent.host !== 't3code';
    owner.hasCursor = seen !== null || !dockBaseline || empty || (auto && !owner.seen);
    owner.needsBaseline = !owner.hasCursor && !owner.seen;
  }
  const c = {...match, owner, root, header, grip, titleEl, title, chip, restore, small, pencil, file, alert, chipPin,
    issue, hostOpen, pinBtn, minimize, expand, close, auto, decoKey: undefined, unread: false, unreadTopic: false,
    touched: 0, available: true, previous: null, undoTimer: 0, undoAction: null};
  c.fits = () => {
    if (cards.get(ref) !== c || !sameTarget(c.agent)) return false;
    const live = resolve(ref, projection());
    return live?.key === key && live.item?.content_hash === c.item?.content_hash;
  };
  c.undo = action => {
    if (cards.get(ref) !== c) return;
    clearTimeout(c.undoTimer);
    c.undoAction = action;
    if (action) c.undoTimer = setTimeout(() => c.undo(null), 15000);
    syncChatWorkspace();
  };
  header.addEventListener('click', event => {
    const pill = event.target.closest('.tier-slot button');
    if (!pill || parked || !shown.includes(c) || !c.available || !c.fits()) return;
    H.openAgentPill(c.agent.id, pill);
  });
  for (const type of ['pointerdown', 'focusin', 'keydown']) root.addEventListener(type, () => activate(c));
  syncDecoration(c);
  cards.set(ref, c);
  return c;
}

function stopPulse(c) {
  c.pulse?.cancel();
  c.pulse = null;
  clearTimeout(c.ring);
  c.small.dot.classList.remove('chat-activity');
  c.title.dot.classList.remove('chat-activity');
}

export function resetChatActivity() {
  for (const c of cards.values()) {
    c.previous = null;
    stopPulse(c);
  }
}

function updateActivity(c, running) {
  const {agent} = c;
  const dot = c.chip.isConnected ? c.small.dot : c.title.dot;
  // The dock never polls a transcript. Compare only facts from the same live
  // destination, with a fresh baseline after a pause or unconfirmed snapshot.
  const live = running && app.ui.live && !agent.stale && !app.ui.refreshError && !staleSnapshot() &&
    !parked && !document.hidden && !document.documentElement.classList.contains('show-journeys');
  const activity = live ? JSON.stringify([agent.last, agent.state_at, agent.active_turn_id,
    agent.replies?.at(-1), agent.step_key]) : null;
  const previous = c.previous;
  c.previous = activity;
  if (!activity || !dot.isConnected) { stopPulse(c); return; }
  if (!previous || activity === previous) return;
  stopPulse(c);
  if (reducedMotion.matches) {
    dot.classList.add('chat-activity');
    c.ring = setTimeout(() => dot.classList.remove('chat-activity'), 480);
  } else {
    c.pulse = dot.animate([{transform: 'scale(1)'}, {transform: 'scale(1.45)'}, {transform: 'scale(1)'}],
      {duration: 420, easing: 'ease-in-out'});
  }
}

function updateStatus(c) {
  const {owner, agent, topic} = c;
  const running = c.available && agent.run === 'running';
  if (owner.needsBaseline && agent.replies?.length) {
    owner.seen = agent.replies.at(-1);
    owner.needsBaseline = false;
  }
  const unread = topic ? topic.unread : Math.max(owner.latest, agent.replies?.at(-1) || 0) > owner.seen;
  const issue = owner.state?.uncertain || owner.state?.failed || topic?.hasIssue || c.issueTopic;
  const attention = !!(issue || c.question);
  const pinned = isPinned(c);
  const targetLabel = [agent.name, topic?.title].filter(Boolean).join(' · ');
  c.unread = !!unread;
  updateActivity(c, running);
  syncDecoration(c);
  for (const part of [c.title, c.small]) {
    part.name.textContent = agent.name;
    part.topic.textContent = topic?.title || '';
    part.topic.hidden = !topic;
    part.dot.hidden = !running;
  }
  const model = c.available && !app.ui.obfuscate && !agent.stale && !agent.closed && agent.model !== 'default'
    ? H.modelLabel(agent.model, agent.effort) : '';
  c.title.model.textContent = model;
  c.title.model.hidden = !model;
  c.root.setAttribute('aria-label', targetLabel);
  for (const node of [c.root, c.chip]) {
    node.classList.toggle('unread', !!unread);
    node.classList.toggle('pinned', pinned);
  }
  for (const b of [c.pinBtn, c.chipPin]) {
    b.setAttribute('aria-pressed', String(pinned));
    b.setAttribute('aria-label', (pinned ? 'Unpin ' : 'Pin ') + targetLabel);
  }
  for (const b of [c.alert, c.issue]) {
    b.hidden = !attention;
    b.setAttribute('aria-label', (issue ? 'Delivery issue for ' : 'Question from ') + agent.name);
  }
  c.close.disabled = owner.locked || !!topic?.queued || !!topic?.isSending;
  c.expand.disabled = !c.available;
  syncOpenInHostLink(c.hostOpen, c.available ? agent : null);
  c.pencil.hidden = !owner.words;
  c.file.hidden = !owner.media;
  c.priority = attention || owner.words || c.close.disabled ? 3 : unread ? 2 : running || topic?.awaited ? 1 : 0;
  if (c.settle) {
    const settled = topic.section === 'settled' || !!topic.dismissed;
    const allowed = c.available && (settled || canSettleTopic({...topic, hasDraft: !!owner.words, hasAttachment: owner.media,
      preparingAttachment: owner.pending, hasIssue: !!(topic.hasIssue || owner.state?.failed || owner.state?.uncertain)}).ok);
    c.settle.hidden = c.settle.disabled = !allowed;
    c.settle.textContent = settled ? (c.undoAction ? 'Undo' : 'Restore') : '✓ Settle';
    c.settle.dataset.tierControl = (settled ? 'restore:' : 'settle:') + topic.topicId;
  }
}

function showIssue(c) {
  if (!c.available) return;
  const problem = c.owner.state?.uncertain || c.owner.state?.failed || c.topic?.hasIssue;
  const target = problem ? c.topic : c.issueTopic || c.question;
  expandCard(c, target, c.chip.isConnected ? c.alert : c.issue);
}

function expandCard(c, topic = c.topic, trigger = c.expand) {
  if (!c.fits()) { syncChatWorkspace(); return false; }
  H.openFocusStage(topic ? topic.section : 'session', {agentId: c.agent.id, topicId: topic?.topicId, trigger, sessionView: !topic});
  return true;
}

function clearEditor(c) {
  c.message?.detach();
  c.message?.box.remove();
  c.message = null;
}

function claimThread(c) {
  const {agent, topic, owner} = c;
  return mountTalk(agent, topic.talk.thread, {topicId: topic.topicId, whole: id => {
    if (expandCard(c)) H.openChat(agent.id, id);
  }}, owner.mount);
}

function showThread(c) {
  const {agent, topic, item, owner} = c;
  if (!c.detail) {
    c.detail = c.root.appendChild(el('div', 'fs-detail fs-card fs-thread-detail'));
    c.log = c.detail.appendChild(el('div', 'fs-scroll'));
    c.log.tabIndex = 0;
    c.log.setAttribute('role', 'log');
    c.foot = c.detail.appendChild(el('div', 'fs-foot'));
    c.settle = c.foot.appendChild(button('fs-quiet-btn fs-settle-btn', '✓ Settle', '', () => {
      if (!c.fits() || parked || !shown.includes(c)) return;
      if (c.topic.dismissed && c.topic.card) void H.restoreDismissedTask(c.topic.card, {reselect: false});
      else if (c.topic.section !== 'settled') void H.settleSelectedTopic(c.topic, c);
      else if (c.undoAction) c.undoAction();
      else void H.restoreSelectedTopic(c.topic.topicId, {reselect: false});
    }));
  }
  const talk = claimThread(c);
  if (talk && talk.parentNode !== c.log) c.log.appendChild(talk);
  owner.mount.current?.shown();
  const version = JSON.stringify([agent.name, agent.tab, item.content_hash, item.title, topic.section, !!topic.dismissed, H.sendEnabled(agent)]);
  if (version !== c.version) {
    clearEditor(c);
    c.version = version;
    cameUp(c.root);
  }
  if (!c.message && !topic.dismissed && H.sendEnabled(agent)) {
    c.message = H.renderMessageBox(item, {
      agent, href: agentLink(agent), tab: topic.isChat ? 'chat' : 'activity',
      closedCard: !topic.isChat && !topic.card, cardKind: topic.kind === 'fyi' ? 'FYI' : 'task', compact: c,
      change: () => updateStatus(c), accepted: () => H.followedThread(c.topic),
    });
    c.foot.appendChild(c.message.box);
  }
  c.message?.sync();
  showWait(c.root);
}

function remember(c, root = c.root) {
  const log = root.querySelector('.chat-log, .fs-scroll');
  if (!log?.clientHeight) return;
  const top = log.getBoundingClientRect().top;
  const first = [...log.querySelectorAll('.chat-msg')].find(row => row.getBoundingClientRect().bottom > top);
  c.anchor = {top: log.scrollTop, end: log.scrollHeight - log.scrollTop - log.clientHeight < 60,
    first, offset: first && first.getBoundingClientRect().top - top};
}

function showCard(c) {
  const {root, agent, owner} = c;
  if (!c.available) {
    if (c.unavailable && c.unavailableFiles === owner.state?.attachments) return;
    c.unavailable?.remove();
    c.unavailableFiles = owner.state?.attachments;
    remember(c);
    clearEditor(c);
    owner.mount.release();
    c.detail?.remove();
    c.detail = c.settle = null;
    root.querySelector('.fs-chat')?.remove();
    c.unavailable = root.appendChild(el('div', 'chat-unavailable', 'Conversation unavailable'));
    if (owner.words) {
      const draft = c.unavailable.appendChild(el('textarea'));
      draft.readOnly = true;
      draft.setAttribute('aria-label', 'Draft');
      draft.value = owner.words;
    }
    for (const item of owner.state?.attachments || []) {
      const file = renderStagedAttachment(item);
      file.appendChild(button('', '×', 'Remove attachment', () => {
        if (owner.pending) return;
        const rest = owner.state.attachments.filter(other => other !== item);
        H.forgetOutcome(owner.key, owner.state);
        if (rest.length) owner.state.attachments = rest;
        else clearScreenshot(owner.state);
        file.remove();
        updateStatus(c);
      }));
      c.unavailable.appendChild(file);
    }
    return;
  }
  c.unavailable?.remove();
  c.unavailable = null;
  c.unavailableFiles = null;
  if (c.topic) showThread(c);
  else {
    const pane = mountChat(agent, owner.mount);
    if (pane.node.parentNode !== root) {
      root.appendChild(pane.node);
      pane.shown();
    }
  }
  restoreAnchor(c);
}

function restoreAnchor(c) {
  if (!c.anchor) return;
  const log = c.root.querySelector('.chat-log, .fs-scroll');
  if (!log) return;   // Keep the anchor until the conversation is available again.
  const {end, first, offset, top} = c.anchor;
  if (end) log.scrollTop = log.scrollHeight;
  else if (first && log.contains(first)) log.scrollTop += first.getBoundingClientRect().top - log.getBoundingClientRect().top - offset;
  else log.scrollTop = top;
  c.anchor = null;
}

function dispose(c) {
  stopPulse(c);
  clearTimeout(c.undoTimer);
  clearEditor(c);
  c.owner.dispose();
  c.root.remove();
  c.chip.remove();
  cards.delete(c.ref);
}

function displaced(list) {
  const pool = list.length > 1 ? list.filter(c => c !== last) : list;
  return pool.slice().sort((a, b) => a.priority - b.priority || (isPinned(a) ? 1 : 0) - (isPinned(b) ? 1 : 0) || a.touched - b.touched)[0];
}

// Reconcile in place. A Live tick must not detach a textarea or a selected message.
function arrange(parent, nodes) {
  for (const child of [...parent.children]) if (!nodes.includes(child)) child.remove();
  nodes.forEach((node, i) => {
    const before = parent.children[i] || null;
    if (before === node) return;
    if (node.parentNode === parent && parent.moveBefore) parent.moveBefore(node, before);
    else parent.insertBefore(node, before);
  });
  parent.hidden = !nodes.length;
}

function projectedLayout(limit) {
  // Keep the same subset across Live ticks. Only a smaller limit should evict
  // a visible card. The full order retains the exact positions for restoration.
  const visible = order.slice();
  while (visible.length > limit) {
    const hidden = visible.filter(c => !shown.includes(c));
    const old = displaced(hidden.length ? hidden : visible);
    visible.splice(visible.indexOf(old), 1);
  }
  return {visible, minimized: orderDock([...dock, ...order.filter(c => !visible.includes(c))])};
}

function autoDockEligible(a) {
  return !!a && !!a.win?.minibrain?.length && !!app.model?.winById?.has(a.win.id) &&
    canChatAgent(a) && H.sendEnabled(a) && verified(a);
}

function keepAutoCard(c) {
  if (isPinned(c) || order.includes(c)) return true;
  if (hasUnsent(c)) return true;
  if (c.available && c.agent.run === 'waiting') return true;
  if (c.unread || c.unreadTopic) return true;
  if (c.topic?.hasIssue || c.issueTopic || c.question) return true;
  return false;
}

function syncCardTopics(c, topics) {
  const summary = c.available && topics.get(c.agent.id);
  c.pillCounts = summary || {};
  c.issueTopic = summary?.issueTopic;
  c.question = summary?.question;
  c.unreadTopic = !!summary?.unreadTopic;
}

function pruneAutoDock() {
  let changed = false, refocus = -1;
  for (let i = dock.length - 1; i >= 0; i--) {
    const c = dock[i];
    if (!c.auto) continue;
    const keepRunning = app.ui.autoDock && c.available && autoDockEligible(c.agent) && c.agent.run === 'running';
    if (keepRunning || keepAutoCard(c)) continue;
    if (c.chip.contains(document.activeElement)) refocus = i;
    dock.splice(i, 1);
    dispose(c);
    changed = true;
  }
  return {changed, refocus};
}

function restorePrunedFocus(refocus) {
  if (refocus < 0) return;
  if (document.activeElement && document.activeElement !== document.body) return;
  const fallback = dock[Math.min(refocus, dock.length - 1)] || dock.at(-1);
  fallback?.restore.focus({preventScroll: true});
}

function reconcileAutoDock(proj, topics) {
  let changed = false;
  for (const ref of [...autoDismissed]) {
    const match = resolve(ref, proj);
    if (!match || !autoDockEligible(match.agent) || match.agent.run !== 'running') {
      autoDismissed.delete(ref);
      changed = true;
    }
  }
  if (app.ui.autoDock && pinsAllowed() && !parked && !showingJourneys()) {
    let shared;
    for (const a of app.model.allById.values()) {
      if (a.run !== 'running' || !autoDockEligible(a)) continue;
      const ref = destination(a);
      if (cards.has(ref) || autoDismissed.has(ref)) continue;
      const match = resolve(ref, proj);
      if (!match || ownsDelivery(match.key)) continue;
      shared ??= store('local', STORAGE) || {};
      const c = createCard(match, {auto: true, dockBaseline: true, ...marksFor(ref, shared)});
      syncCardTopics(c, topics);
      updateStatus(c);
      dock.push(c);
      changed = true;
    }
  }
  const pruned = pruneAutoDock();
  if (changed || pruned.changed) dock = orderDock(dock);
  return {changed: changed || pruned.changed, refocus: pruned.refocus};
}

export function onAutoDockChange() {
  const cleared = autoDismissed.size > 0;
  autoDismissed.clear();
  if (cleared) save();
  if (!restored || !H || !app.model || app.ui.obfuscate) return;
  syncChatWorkspace();
}

// Never replace an unchanged button under a pointer or a keyboard user. The tray has no pills.
function syncPills(c) {
  const old = c.header.querySelector('.tier-slot');
  const next = c.available && agentPills(c.agent, c.pillCounts);
  if (!next?.childElementCount && !old) return;
  if (old && next && old.isEqualNode(next)) return;
  const focused = old?.contains(document.activeElement) && document.activeElement;
  if (next?.childElementCount) {
    if (old) old.replaceWith(next);
    else c.header.appendChild(next);
  } else old.remove();
  if (focused) {
    const key = ['now-chip', 'backlog-chip', 'ack-pill', 'threads-chip'].find(cls => focused.classList.contains(cls));
    const fallback = c.expand.disabled ? c.root : c.expand;
    (c.header.querySelector('.' + key) || fallback).focus({preventScroll: true});
  }
}

function arrangeSlots() {
  arrange(slots, shown.map(c => c.root));
  shown.forEach((c, index) => {
    c.root.dataset.slot = index + 1;
    c.root.classList.toggle('active', c === active);
  });
}

function render(size = geometry(), sync = false) {
  if (parked || app.ui.obfuscate || !app.model || document.documentElement.classList.contains('show-journeys')) return;
  const {capacity} = size;
  // A missing agent has no Focus view. Allow its local draft to open on narrow screens too.
  const local = !capacity && !app.ui.tableOpen && active && !active.available && order.includes(active);
  if (local) size.card = Math.min(440, $('workspace').clientWidth - size.right - size.gap * 2);
  const {visible, minimized} = local ? {visible: [active], minimized: orderDock([...dock, ...order.filter(c => c !== active)])}
    : projectedLayout(app.ui.tableOpen ? 0 : capacity);
  const before = shown;
  for (const c of before) if (!visible.includes(c)) remember(c);
  syncOverlay(size, visible.length, minimized.length);
  // Continuous splitter motion usually changes only the card width and right offset.
  if (!sync && visible.length === before.length && visible.every((c, i) => c === before[i]) &&
      minimized.length === folded.length && minimized.every((c, i) => c === folded[i])) return;
  shown = visible;
  folded = minimized;
  arrangeSlots();
  arrange(tray, folded.map(c => c.chip));
  for (const c of shown) {
    if (!sync && before.includes(c)) continue;
    syncPills(c);
    showCard(c);
    updateStatus(c);
  }
  syncReaders();
}

export function syncChatWorkspace(proj = null) {
  if (!H || !app.model || app.ui.obfuscate) return;
  const busy = composing || pointer !== null;
  if (!restored && !bootPending && pinsAllowed()) {
    if (busy) { pendingSync = true; return; }
    restoreChats();
    return;
  }
  const activeMode = restored && pinsAllowed() && !parked && !showingJourneys();
  if (activeMode && !busy) ensurePinsLoaded();
  const canAuto = activeMode && app.ui.autoDock;
  const wantsPins = activeMode && (!pinsLoaded || pinnedRefs.size > 0);
  if (!hasSaved() && !canAuto && !wantsPins && !shown.length && !folded.length) return;
  proj ||= projection();
  const topics = topicsForChats(proj, app.model.allById);
  let layoutChanged = false;
  if (activeMode && !busy && restoreDestinations(proj)) {
    dock = orderDock(dock);
    layoutChanged = true;
  }
  for (const c of cards.values()) {
    const target = resolve(c.ref, proj);
    c.available = target?.key === c.key;
    if (c.available) Object.assign(c, target);
    syncCardTopics(c, topics);
    if (c.topic?.section !== 'settled') c.undoAction = null;
    updateStatus(c);
  }
  let refocus = -1;
  if (activeMode && !busy) {
    const auto = reconcileAutoDock(proj, topics);
    if (auto.changed) layoutChanged = true;
    refocus = auto.refocus;
  }
  pendingSync = busy;
  if (!pendingSync) {
    render(geometry(), true);
    restorePrunedFocus(refocus);
  }
  if (layoutChanged) save();
}

function activate(c) {
  if (parked || !shown.includes(c)) return;
  c.touched = ++tick;
  if (active === c && last === c) return;
  active = last = c;
  for (const other of shown) other.root.classList.toggle('active', other === c);
  syncReaders();
  save();
}

function focusCard(c) {
  activate(c);
  const field = c.root.querySelector('textarea');
  const target = field?.getClientRects().length ? field : c.root.querySelector('.chat-log, .fs-scroll') || c.root;
  target.focus({preventScroll: true});
}

function changeLayout(run) {
  if (composing || pointer !== null) { deferred = run; return; }
  run();
}

function swap(c, other) {
  if (!other || other === c || parked || app.ui.tableOpen || !shown.includes(c) || !shown.includes(other)) return;
  const i = shown.indexOf(c), j = shown.indexOf(other);
  const focused = document.activeElement === c.grip;
  [shown[i], shown[j]] = [other, c];
  // A manual edit adopts the narrow layout, including any temporary chips.
  order = shown.slice();
  dock = folded.slice();
  // Swapping the outer cards with insertBefore detaches the middle card too.
  if (!slots.moveBefore) for (const card of shown) remember(card);
  arrangeSlots();
  if (!slots.moveBefore) for (const card of shown) restoreAnchor(card);
  if (focused && document.activeElement !== c.grip) c.grip.focus({preventScroll: true});
  save();
  syncReaders();
}

function togglePin(c, trigger) {
  changeLayout(() => {
    if (parked || !pinsAllowed() || cards.get(c.ref) !== c) return;
    const focused = document.activeElement === trigger;
    pinnedRefs = readPins();
    pinsLoaded = true;
    if (pinnedRefs.has(c.ref)) {
      pinnedRefs.delete(c.ref);
    } else {
      if (!validPinRef(c.ref)) return;
      if (pinnedRefs.size >= MAX_PINS) pinnedRefs.delete(pinnedRefs.values().next().value);
      pinnedRefs.add(c.ref);
    }
    savePins();
    updateStatus(c);
    const pruned = pruneAutoDock();
    dock = orderDock(dock);
    render(geometry(), true);
    save();
    if (focused && trigger.isConnected && document.activeElement !== trigger) trigger.focus({preventScroll: true});
    else restorePrunedFocus(pruned.refocus);
  });
}

function remove(c, close) {
  changeLayout(() => {
    if (parked || !shown.includes(c) || (close && (c.owner.locked || c.close.disabled))) return;
    const index = shown.indexOf(c);
    order = shown.filter(other => other !== c);
    dock = folded.slice();
    if (last === c) last = null;
    if (active === c) active = null;
    let disposed = close;
    if (close) {
      pinnedRefs = readPins();
      pinsLoaded = true;
      if (pinnedRefs.delete(c.ref)) savePins();
      if (!c.topic && app.ui.autoDock && c.agent?.run === 'running') autoDismissed.add(c.ref);
      dispose(c);
    } else {
      dock.push(c);
      if (c.auto && !(app.ui.autoDock && c.available && autoDockEligible(c.agent) && c.agent.run === 'running') && !keepAutoCard(c)) {
        dock.pop();
        dispose(c);
        disposed = true;
      } else {
        dock = orderDock(dock);
      }
    }
    render();
    save();
    if (!disposed) c.restore.focus({preventScroll: true});
    else ((shown[index] || shown.at(-1))?.root || dock[0]?.restore)?.focus({preventScroll: true});
  });
}

function open(ref, trigger = null) {
  changeLayout(() => {
    const proj = projection(), existing = cards.get(ref), target = resolve(ref, proj);
    if (!target && !existing) return;
    autoDismissed.delete(ref);
    if (app.ui.tableOpen) H.toggleTable(false);
    H.hideTip();
    H.closeSearchResults();
    const {agent, topic} = target || existing;
    const capacity = geometry().capacity || (target ? 0 : 1);
    if (!capacity) {
      H.openFocusStage(topic ? topic.section : 'session', {agentId: agent.id, topicId: topic?.topicId, sessionView: !topic, trigger});
      return;
    }
    // Register first, so Focus exit can distinguish this attachment from its own.
    if (!existing && ownsDelivery(target.key)) return;
    const c = existing || createCard(target);
    const {visible, minimized} = projectedLayout(capacity);
    if (!visible.includes(c)) {
      order = visible;
      dock = minimized;
      const chip = dock.indexOf(c);
      if (order.length >= capacity) {
        const old = displaced(order);
        order[order.indexOf(old)] = c;
        if (chip >= 0) dock[chip] = old;
        else dock.push(old);
      } else {
        if (chip >= 0) dock.splice(chip, 1);
        order.push(c);
      }
      dock = orderDock(dock);
    }
    active = last = c;
    // Keep the focused controller alive across release. Unpark only the final slots,
    // so a displaced transcript never starts a read on the way to the dock.
    if (parked && target) {
      Object.assign(c, target);
      if (topic) claimThread(c);
      else mountChat(agent, c.owner.mount);
      if ($('popover').contains(c.owner.mount.current?.node)) remember(c, $('popover'));
    }
    if (!$('popover').hidden) H.closePopover(false);
    syncChatWorkspace(proj);
    save();
    focusCard(c);
  });
}

export function openSession(id, trigger = null) {
  const agent = app.model?.allById.get(id);
  if (!verified(agent) || !H.sendEnabled(agent)) return false;
  if (H.keepsFocus()) H.openChat(id);
  else open(destination(agent), trigger);
  return true;
}

export function popOutButton(agent, topic = null) {
  if (!verified(agent, topic)) return null;
  const ref = destination(agent, topic);
  const pop = button('fs-quiet-btn chat-pop-out', 'Pop out', '', () => open(ref));
  pop.dataset.noGuard = 'true';
  pop.dataset.fsCtrl = 'pop-out';
  pop.hidden = !geometry().capacity;
  return pop;
}

export function parkChats(park) {
  if (parked === park) return;
  parked = park;
  if (park) {
    cancelChatDrag();
    resetChatActivity();
    for (const c of shown) remember(c);
    for (const c of cards.values()) clearEditor(c);
    syncOverlay(geometry(), 0, 0);
  }
  slots.inert = tray.inert = park;
  if (!park) syncChatWorkspace();
  syncReaders();
}

export function handleChatKeydown(e) {
  if (parked || e.isComposing || e.keyCode === 229 || app.ui.obfuscate || !$('popover').hidden) return false;
  if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && /^Digit[123]$/.test(e.code)) {
    const c = shown[Number(e.code.at(-1)) - 1];
    if (!c) return false;
    if (!e.repeat) focusCard(c);
    return true;
  }
  const c = shown.find(card => card.root.contains(e.target));
  if (!c) return false;
  if (e.target === c.grip && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (!e.shiftKey && pointer === null && !composing) swap(c, shown[shown.indexOf(c) + (e.key === 'ArrowLeft' ? -1 : 1)]);
    return true;   // Even at either end, the arrows belong to the grip, never map history.
  }
  if (e.key === 'Escape') {
    if (e.repeat) return true;
    if (e.target.matches('textarea') && (e.target.value || c.owner.media)) c.root.focus({preventScroll: true});
    else remove(c, false);
    return true;
  }
  if (e.key === 'Enter' && e.target.matches('.chat-log, .fs-scroll') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    if (!e.repeat) focusCard(c);
    return true;
  }
  return false;
}

export function resizeChats() {
  const pop = $('popover').querySelector('.chat-pop-out');
  if (!pop && !cards.size && !pendingSync) return;
  const size = geometry();
  if (pop) pop.hidden = !size.capacity;
  $('workspace').style.setProperty('--chat-right', size.right + 'px');
  if ((!cards.size && !pendingSync) || composing || pointer !== null) return;
  if (pendingSync) {
    pendingSync = false;
    syncChatWorkspace();
    return;
  }
  render(size, false);
}

function dragTarget(e) {
  if (!drag.started && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) <= 6) return null;
  drag.started = true;
  const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('.chat-slot');
  return shown.find(c => c !== drag.card && c.root === hit);
}

function clearDrag() {
  if (!drag) return;
  const {card, target, id} = drag;
  drag = null;
  target?.root.classList.remove('chat-swap-target');
  if (card.grip.hasPointerCapture(id)) card.grip.releasePointerCapture(id);
}

export function cancelChatDrag() {
  if (!drag) return false;
  clearDrag();
  pointer = null;
  resume();
  return true;
}

function trackPointer(e) {
  if (pointer === null) return;
  const cancel = e.type === 'contextmenu' || (e.type === 'blur' && e.target === window);
  if (!cancel && e.pointerId !== pointer) return;
  if (e.type === 'pointermove' && (e.buttons & 1)) {
    if (!drag) return;
    const target = dragTarget(e);
    if (target !== drag.target) {
      drag.target?.root.classList.remove('chat-swap-target');
      target?.root.classList.add('chat-swap-target');
      drag.target = target;
    }
    return;
  }
  // Hit test the release itself, even when capture routes it back to the grip.
  const card = drag?.card;
  const target = card && e.type === 'pointerup' && e.button === 0 && dragTarget(e);
  clearDrag();
  pointer = null;
  if (target) swap(card, target);
  resume();
}

function resume() {
  if (composing || pointer !== null) return;
  const run = deferred;
  deferred = null;
  if (run) run();
  requestLayout();
}

export function configureChatWorkspace(host) { H = host; }

export function initChatWorkspace(schedule) {
  requestLayout = schedule;
  watchReaders();
  tray.addEventListener('focusin', e => {
    e.target.closest('.chat-chip')?.scrollIntoView({block: 'nearest', inline: 'nearest',
      behavior: reducedMotion.matches ? 'instant' : 'smooth'});
  });
  slots.addEventListener('compositionstart', () => { composing = true; });
  slots.addEventListener('compositionend', () => { composing = false; resume(); });
  slots.addEventListener('pointerdown', e => {
    if (e.button !== 0 || pointer !== null || parked) return;
    pointer = e.pointerId;
    const card = shown.find(c => c.grip === e.target);
    if (!card || composing) return;
    drag = {card, id: pointer, x: e.clientX, y: e.clientY};
    if (e.isTrusted) {
      try { card.grip.setPointerCapture(pointer); }
      catch { cancelChatDrag(); }
    }
  }, true);
  slots.addEventListener('lostpointercapture', e => {
    if (drag?.id === e.pointerId && drag.card.grip === e.target) cancelChatDrag();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointermove', 'contextmenu', 'blur']) window.addEventListener(type, trackPointer, true);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancelChatDrag(); resetChatActivity(); }
  });
  reducedMotion.addEventListener('change', resetChatActivity);
  window.addEventListener('agents-obfuscate-change', () => {
    if (app.ui.obfuscate) wipe();
    else pinsLoaded = false;
  });
  window.addEventListener('agents-decoration-change', e => {
    const id = e.detail?.id;
    for (const c of cards.values()) {
      if (!id || c.agent.id === id) syncDecoration(c);
    }
  });
  window.addEventListener('storage', e => {
    if (e.key === STORAGE && restored && pinsAllowed()) receiveMarks(store('local', STORAGE)?.seen);
    if (e.key !== PIN_STORAGE && e.key !== null) return;
    pinsLoaded = false;
    if (!restored || !pinsAllowed()) { pinnedRefs = new Set(); return; }
    if (composing || pointer !== null) { pendingSync = true; return; }
    if (parked || showingJourneys()) return;
    pinnedRefs = readPins();
    pinsLoaded = true;
    const proj = projection();
    restoreDestinations(proj);
    dock = orderDock(dock);
    syncChatWorkspace(proj);
    save(false);
  });
  window.addEventListener('agents-view-change', () => {
    if (showingJourneys()) cancelChatDrag();
    syncChatWorkspace();
  });
  for (const type of ['agents-map-rebuilt', 'agents-map-volatile']) window.addEventListener(type, () => syncChatWorkspace());
  onInboxBroadcast(() => {
    const epoch = generation;
    queueMicrotask(() => { if (epoch === generation) syncChatWorkspace(); });
  });
}
