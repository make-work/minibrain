// Floating map-overlay slots. Order and dock are the requested layout. Narrow screens and
// Table only project a smaller visible subset until the user changes that layout.
import { app, INBOX_IN_CHAT, staleSnapshot } from './state.js';
import { $, clamp, el, store, svg, t3Env, uiScale } from './util.js';
import { agentLink, agentPills, canChatAgent, hostBadge, openInHostLink, pinMark, syncOpenInHostLink } from './render.js';
import { decorateChipLike, decorationKey } from './decorations.js';
import { mountChat } from './chat.js';
import { mountTalk } from './talk.js';
import { cameUp, guard, showWait } from './guard.js';
import { canSettleTopic, topicsForChats } from './inbox.js';
import { onInboxBroadcast } from './marks.js';
import { collapseRoadmapDrawer } from './drawer.js';
import { keepsPlace, placeOf } from './reload.js';
import { clearScreenshot, paperclipIcon, renderStagedAttachment } from './screenshot.js';
import { destination, ownConversation, ownsDelivery, sameTarget, syncReaders, watchReaders } from './conversation.js';

const STORAGE = 'agents-map.chats.v1';
const PIN_STORAGE = 'agents-map.chat-pins.v1';
const FOLDED_STORAGE = 'agents-map.inbox-folded.v1';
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
// A presentation of an existing destination. Never put it in order, dock, pins or a named save.
let expansion = null;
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

// The map keeps its camera and a useful strip beside the chats. Reserve the drawer first.
export function expandedGeometry(width, height, index, scale, count, {fill, round, slim}) {
  const normal = chatGeometry(width, height, index, scale, count);
  const gap = normal.gap, room = width - 2 * gap;
  const map = Math.max(520, index + Math.ceil(320 * scale));
  const available = fill || !normal.capacity ? room : room - map;
  const single = available < Math.ceil(718 * scale);
  const preferred = round ? 838 : single ? 585 : 906;
  // Return the width of the hidden list to the map without rewrapping the conversation.
  const foldedList = slim && !round && !single;
  const fullRail = Math.ceil(288 * scale), rail = foldedList ? Math.ceil(52 * scale) : fullRail;
  const pane = Math.max(0, Math.min(available, fill ? room : Math.ceil(preferred * scale)) - (fill ? 0 : fullRail - rail));
  const offset = pane + gap;
  const companions = chatGeometry(width - offset, height, index, scale, Math.min(2, count));
  return {...companions, capacity: Math.min(2, companions.capacity), pane, offset, single, rail, foldedList,
    coversMap: room - pane < Math.ceil(256 * scale), stack: round && pane < Math.ceil(770 * scale)};
}

function geometry(withExpansion = false) {
  const workspace = $('workspace'), index = $('index');
  const taken = ['roadmap-drawer', 'split-resizer', 'roadmap-tab'].reduce((sum, id) => sum + $(id).offsetWidth, 0);
  const inset = index.classList.contains('collapsed') ? 0 : index.offsetWidth + 20;
  const width = workspace.clientWidth - taken, height = workspace.clientHeight, scale = uiScale();
  const size = withExpansion && expansion
    ? expandedGeometry(width, height, inset, scale, order.length, expansion)
    : chatGeometry(width, height, inset, scale, order.length);
  // At phone width, return into the saved layout (up to three open chats).
  // render() projects only this chat until there's room for its companions.
  if (!withExpansion && expansion?.shrinking && !size.capacity) size.capacity = 3;
  const covered = app.ui.tableOpen || (!$('roadmap-drawer').hidden && width < 24 + Math.min(440, Math.ceil(320 * scale)));
  return {...size, right: taken, covered};
}

function syncOverlay(size, visibleCount, minimizedCount) {
  const ws = $('workspace');
  const offset = size.offset || 0;
  // Do not leave the Display button or zoom path in the tab order off the left edge.
  ws.classList.toggle('review-over-map', !!size.coversMap && !size.covered);
  const insetRight = offset || visibleCount ? offset + visibleCount * (size.card + size.gap) + size.gap : 0;
  if (expansion && size.pane !== undefined) {
    const {root} = expansion;
    root.style.setProperty('--review-width', size.pane + 'px');
    root.style.setProperty('--review-rail', size.rail + 'px');
    root.classList.toggle('review-folded', size.foldedList);
    if (size.single && !root.classList.contains('single-pane') && root.contains(document.activeElement)) {
      const focused = document.activeElement;
      if (focused.closest('.fs-detail, .fs-session-wrap')) expansion.list = false;
      else if (focused.closest('.fs-rail, .fs-agent-scope, .fs-projects')) expansion.list = true;
    }
    root.classList.toggle('single-pane', size.single);
    root.classList.toggle('round-stack', !!size.stack);
    root.dataset.slot = visibleCount + 1;
    setReviewListVisible(size.single && expansion.list && !expansion.round);
    root.classList.toggle('review-fill', expansion.fill);
    // A wide roadmap takes the space temporarily. Closing it restores the exact
    // card and unsent editor, without accruing read time under the drawer.
    if (root.classList.toggle('review-covered', !!size.covered) !== root.inert) {
      root.inert = !!size.covered;
      queueMicrotask(syncReaders);
    }
  }
  if (offset) slots.style.right = (size.right + offset) + 'px';
  else slots.style.removeProperty('right');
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
  const open = new Set(order);
  const doc = {version: 1, open: order.map(c => c.ref), minimized: dock.filter(c => !open.has(c)).map(c => c.ref),
    chips: dock.map(c => c.ref), active: last?.ref || null};
  const auto = [...cards.values()].filter(c => c.auto && !open.has(c)).map(c => c.ref);
  // A starting timestamp keeps this chat quiet. Only a real cursor can clear a badge elsewhere.
  const seen = {}, baseline = {};
  // Put missing destinations back in their requested positions for reload, Save and Undo.
  for (const [ref, {list, index, options}] of waiting) {
    if (list === 'open' && doc.open.length >= 3) doc.minimized.push(ref);
    else doc[list].splice(index, 0, ref);
    if (options.auto && list !== 'open') auto.push(ref);
    if (options.seen !== null) seen[ref] = options.seen;
    else if (options.baseline) baseline[ref] = options.baseline;
  }
  const chipWaits = [...waiting.entries()].filter(([, item]) => Number.isInteger(item.chipIndex))
    .sort((a, b) => a[1].chipIndex - b[1].chipIndex);
  for (const [ref, {chipIndex}] of chipWaits) doc.chips.splice(Math.min(Math.max(chipIndex, 0), doc.chips.length), 0, ref);
  for (const [ref] of waiting) if (!doc.chips.includes(ref)) doc.chips.push(ref);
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
  const conversation = ['threads', 'settled'].includes(topic.section) || topic.snoozedConversation === true;
  return !!talk?.thread && conversation && !topic.isQuestion && !topic.isBridge &&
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
  const openList = [], minList = [];
  const take = (list, out) => {
    if (!Array.isArray(doc[list])) return;
    for (const ref of doc[list]) {
      if (placed.has(ref) || !validPinRef(ref)) continue;
      placed.add(ref);
      out.push(ref);
    }
  };
  take('open', openList);
  take('minimized', minList);
  const chipList = [], inChips = new Set();
  const addChip = ref => { if (placed.has(ref) && !inChips.has(ref)) { inChips.add(ref); chipList.push(ref); } };
  if (Array.isArray(doc.chips)) for (const ref of doc.chips) if (validPinRef(ref)) addChip(ref);
  for (const ref of minList) addChip(ref);
  for (const ref of openList) addChip(ref);
  for (const ref of openList) auto.delete(ref);
  const openIndex = new Map(openList.map((ref, index) => [ref, index]));
  const minIndex = new Map(minList.map((ref, index) => [ref, index]));
  const chipIndex = new Map(chipList.map((ref, index) => [ref, index]));
  function ensure(ref) {
    let c = cards.get(ref);
    const {seen, baseline} = marksFor(ref, shared, doc);
    const isOpen = openIndex.has(ref);
    if (!c) {
      const match = hiddenUnsent.get(ref) || resolve(ref, proj);
      const options = {auto: !isOpen && auto.has(ref), seen, baseline, dockBaseline: true};
      if (!match || ownsDelivery(match.key)) {
        waiting.set(ref, {list: isOpen ? 'open' : 'minimized', index: isOpen ? openIndex.get(ref) : minIndex.get(ref),
          chipIndex: chipIndex.get(ref), options});
        return null;
      }
      c = createCard(match, options);
    } else if (!c.topic && seen !== null && (!c.owner.hasCursor || seen > c.owner.seen)) {
      c.owner.seen = seen;
      c.owner.hasCursor = true;
      c.owner.needsBaseline = false;
    }
    c.auto = !isOpen && auto.has(ref);
    return c;
  }
  order = [];
  for (const ref of openList) { const c = ensure(ref); if (c) order.push(c); }
  dock = [];
  for (const ref of chipList) { const c = ensure(ref); if (c) dock.push(c); }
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
  const chips = refs(doc?.chips).filter(ref => placed.has(ref));
  if (chips.length) snapshot.chips = chips;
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
    (snapshot.chips === undefined || (Array.isArray(snapshot.chips) && snapshot.chips.every(validPinRef))) &&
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
    const chips = Array.isArray(snapshot.chips) ? snapshot.chips.filter(validPinRef) : null;
    publishLayout({version: 1, open, minimized, ...(chips ? {chips} : {})});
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
    for (const c of keep) if (!dock.includes(c)) dock.push(c);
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
  const chip = el('div', 'chat-chip'), restore = chip.appendChild(button('chat-restore', '', '', () => toggleChip(c)));
  chip.dataset.agentId = agent.id;
  if (topic) chip.dataset.topicId = topic.topicId;
  const small = label(restore, agent), pencil = restore.appendChild(el('span', 'chat-pencil', '✎'));
  pencil.setAttribute('aria-label', 'Draft');
  const file = restore.appendChild(el('span', 'chat-paperclip'));
  file.setAttribute('aria-label', 'Attachment');
  file.appendChild(paperclipIcon());
  const alert = chip.appendChild(button('chat-alert', '!', '', () => showIssue(c)));
  const chipPin = chip.appendChild(pinButton(() => togglePin(c, chipPin)));
  const chipClose = chip.appendChild(button('chat-close chat-chip-close', '×', 'Close', () => changeLayout(() => {
    if (cards.get(ref) !== c) return;
    if (inReview(c)) dismissReview(c, true);
    else remove(c, true);
  })));
  const issue = header.appendChild(button('chat-alert', '!', '', () => showIssue(c)));
  const hostOpen = header.appendChild(openInHostLink(agent, {compact: true}));
  const pinBtn = header.appendChild(pinButton(() => togglePin(c, pinBtn)));
  const minimize = header.appendChild(button('chat-minimize', '–', 'Minimize', () => remove(c, false)));
  const expand = header.appendChild(button('chat-expand', '□', 'Enlarge', () => expandCard(c)));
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
    issue, hostOpen, pinBtn, minimize, expand, close, chipClose, auto, decoKey: undefined, unread: false, unreadTopic: false,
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
  c.pulses?.forEach(pulse => pulse.cancel());
  c.pulses = [];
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
  const dots = [c.small.dot, c.title.dot].filter(dot => dot.isConnected);
  // The dock never polls a transcript. Compare only facts from the same live
  // destination, with a fresh baseline after a pause or unconfirmed snapshot.
  const live = running && app.ui.live && !agent.stale && !app.ui.refreshError && !staleSnapshot() &&
    !parked && !document.hidden && !document.documentElement.classList.contains('show-journeys');
  const activity = live ? JSON.stringify([agent.last, agent.state_at, agent.active_turn_id,
    agent.replies?.at(-1), agent.step_key]) : null;
  const previous = c.previous;
  c.previous = activity;
  if (!activity || !dots.length) { stopPulse(c); return; }
  if (!previous || activity === previous) return;
  stopPulse(c);
  if (reducedMotion.matches) {
    for (const dot of dots) dot.classList.add('chat-activity');
    c.ring = setTimeout(() => dots.forEach(dot => dot.classList.remove('chat-activity')), 480);
  } else {
    c.pulses = dots.map(dot => dot.animate([{transform: 'scale(1)'}, {transform: 'scale(1.45)'}, {transform: 'scale(1)'}],
      {duration: 420, easing: 'ease-in-out'}));
  }
}

function inReview(c) {
  return expansion?.currentRef === c.ref && !expansion.root.classList.contains('review-list');
}

function syncChipOpen(c) {
  const open = c.chip.isConnected && (shown.includes(c) || inReview(c));
  c.chip.classList.toggle('open', open);
  c.restore.setAttribute('aria-expanded', String(open));
}

function updateStatus(c) {
  const {owner, agent, topic} = c;
  const running = c.available && agent.run === 'running';
  if (owner.needsBaseline && agent.replies?.length) {
    owner.seen = agent.replies.at(-1);
    owner.needsBaseline = false;
  }
  const unread = topic ? topic.unread : Math.max(owner.latest, agent.replies?.at(-1) || 0) > owner.seen;
  const chipUnread = !!unread && !(shown.includes(c) && c === active);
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
  c.root.classList.toggle('unread', !!unread);
  c.chip.classList.toggle('unread', chipUnread);
  for (const node of [c.root, c.chip]) node.classList.toggle('pinned', pinned);
  syncChipOpen(c);
  for (const b of [c.pinBtn, c.chipPin]) {
    b.setAttribute('aria-pressed', String(pinned));
    b.setAttribute('aria-label', (pinned ? 'Unpin ' : 'Pin ') + targetLabel);
  }
  for (const b of [c.alert, c.issue]) {
    b.hidden = !attention;
    b.setAttribute('aria-label', (issue ? 'Delivery issue for ' : 'Question from ') + agent.name);
  }
  c.close.disabled = owner.locked || !!topic?.queued || !!topic?.isSending;
  c.chipClose.disabled = c.close.disabled;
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

function represented(c) {
  return expansion && (c.topic ? c.topic.topicId === expansion.topicId : c.ref === expansion.session);
}

function projectedLayout(limit, reviewing = false, prior = reviewing ? shown : expansion?.prior || shown) {
  // The set visible before expansion still wins if a folded chat gains a pin
  // or a delivery issue while reading. Explicit moves still change order.
  const visible = reviewing ? order.filter(c => c !== expansion.origin && !represented(c)) : order.slice();
  while (visible.length > limit) {
    const hidden = visible.filter(c => !prior.includes(c));
    const old = displaced(hidden.length ? hidden : visible);
    visible.splice(visible.indexOf(old), 1);
  }
  return {visible, chips: orderDock(dock)};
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
    if (!c.auto || order.includes(c)) continue;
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
    c.root.classList.toggle('active', c === active && !expansion?.root.hasAttribute('data-review-active'));
  });
}

function render(size = geometry(true), {sync = false, transferring = false, prior} = {}) {
  if (parked || !app.model || showingJourneys() || (app.ui.obfuscate && !expansion)) return;
  const {capacity} = size;
  // A local draft or an explicitly contracted chat can stand alone on a narrow screen.
  if (!expansion && capacity) for (const c of order) c.compact = false;
  const local = !expansion && !capacity && !app.ui.tableOpen && active && (!active.available || active.compact) && order.includes(active);
  if (local) {
    const room = $('workspace').clientWidth - size.right - size.gap * 2;
    size.card = Math.min(Math.ceil(440 * uiScale()), room);
    size.coversMap = room - size.card < Math.ceil(256 * uiScale());
  }
  const placement = local ? {visible: [active], chips: orderDock(dock)}
    : projectedLayout(app.ui.tableOpen ? 0 : capacity, !!expansion, prior);
  const {visible, chips} = placement;
  const before = shown;
  for (const c of before) if (!visible.includes(c)) remember(c);
  syncOverlay(size, visible.length, chips.length);
  // Continuous splitter motion usually changes only the card width and right offset.
  if (!sync && visible.length === before.length && visible.every((c, i) => c === before[i]) &&
      chips.length === folded.length && chips.every((c, i) => c === folded[i])) return;
  shown = visible;
  folded = chips;
  arrangeSlots();
  arrange(tray, folded.map(c => c.chip));
  for (const c of folded) syncChipOpen(c);
  for (const c of shown) {
    if (!sync && before.includes(c)) continue;
    syncPills(c);
    showCard(c);
    updateStatus(c);
  }
  for (const c of shown) syncChipOpen(c);
  if (!transferring) syncReaders();
}

export function syncChatWorkspace(proj = null, prior) {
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
    render(geometry(true), {sync: true, prior});
    restorePrunedFocus(refocus);
  }
  if (layoutChanged) save();
}

function activate(c) {
  if (parked || !shown.includes(c)) return;
  c.touched = ++tick;
  if (active === c && last === c && !expansion?.root.hasAttribute('data-review-active')) return;
  expansion?.root.removeAttribute('data-review-active');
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

export function deferChatChange(run) {
  if (!composing && pointer === null) return false;
  deferred = run;
  return true;
}

function changeLayout(run) {
  if (!deferChatChange(run)) run();
}

function swap(c, other) {
  if (!other || other === c || parked || app.ui.tableOpen || !shown.includes(c) || !shown.includes(other)) return;
  const i = shown.indexOf(c), j = shown.indexOf(other);
  const focused = document.activeElement === c.grip;
  [shown[i], shown[j]] = [other, c];
  // A manual edit adopts the narrow layout, including any temporary chips.
  if (expansion) {
    const a = order.indexOf(c), b = order.indexOf(other);
    [order[a], order[b]] = [other, c];
  } else {
    order = shown.slice();
  }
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
    render(geometry(true), {sync: true});
    save();
    if (focused && trigger.isConnected && document.activeElement !== trigger) trigger.focus({preventScroll: true});
    else restorePrunedFocus(pruned.refocus);
  });
}

function toggleChip(c) {
  if (inReview(c)) expansion.minimize();
  else if (shown.includes(c)) remove(c, false);
  else open(c.ref);
}

function remove(c, close) {
  changeLayout(() => {
    const isShown = shown.includes(c);
    if (parked || (!isShown && !dock.includes(c))) return;
    if (close && (c.owner.locked || c.close.disabled)) return;
    // Closing a pinned chat minimizes it and keeps the pin.
    if (close && isPinned(c)) close = false;
    if (INBOX_IN_CHAT && close && hasUnsent(c)) close = false;
    const index = shown.indexOf(c);
    // A compact chat at phone width temporarily covers every other open chat.
    if (isShown && !expansion && !c.compact) order = shown.filter(other => other !== c);
    else order = order.filter(other => other !== c);
    if (last === c) last = null;
    if (active === c) active = null;
    let disposed = close;
    if (close) {
      pinnedRefs = readPins();
      pinsLoaded = true;
      if (pinnedRefs.delete(c.ref)) savePins();
      if (!c.topic && app.ui.autoDock && c.agent?.run === 'running') autoDismissed.add(c.ref);
      dock = dock.filter(other => other !== c);
      dispose(c);
    } else if (!dock.includes(c)) {
      dock.push(c);
    }
    render();
    save();
    if (!disposed) c.restore.focus({preventScroll: true});
    else ((shown[index] || shown.at(-1))?.root || dock[0]?.restore)?.focus({preventScroll: true});
  });
}

// Every open chat goes to the footer, with its draft and files. Those a narrow window holds back go too.
function minimizeChats() {
  changeLayout(() => {
    const focused = shown.find(c => c.root.contains(document.activeElement));
    for (const c of [...order, ...shown]) if (!dock.includes(c)) dock.push(c);
    order = [];
    active = last = null;
    render();
    save();
    focused?.restore.focus({preventScroll: true});
  });
}

function open(ref, trigger = null) {
  changeLayout(() => {
    const proj = projection(), existing = cards.get(ref), target = resolve(ref, proj);
    if (!target && !existing) return;
    autoDismissed.delete(ref);
    // Once he opens a chat it is his: only closing removes it.
    if (existing) existing.auto = false;
    if (app.ui.tableOpen) H.toggleTable(false);
    H.hideTip();
    H.closeSearchResults();
    const {agent, topic} = target || existing;
    const capacity = geometry().capacity || (target ? 0 : 1);
    if (!capacity) {
      if (existing) save();
      H.openFocusStage(topic ? topic.section : 'session', {agentId: agent.id, topicId: topic?.topicId, sessionView: !topic, trigger});
      return;
    }
    // Register first, so Focus exit can distinguish this attachment from its own.
    if (!existing && ownsDelivery(target.key)) return;
    const c = existing || createCard(target);
    c.auto = false;
    if (!dock.includes(c)) dock.push(c);
    const {visible} = projectedLayout(capacity);
    if (!visible.includes(c)) {
      const next = visible.filter(other => other !== c);
      if (next.length >= capacity) {
        const old = displaced(next);
        next[next.indexOf(old)] = c;
        order = next;
      } else {
        order = [...next, c];
      }
      dock = orderDock(dock);
    }
    active = last = c;
    // Keep the focused controller alive across release. Unpark only the final slots,
    // so a displaced transcript never starts a read on the way to the dock.
    if ((parked || expansion) && target) {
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

// Remove while the expanded window still protects the other slots. A locked
// chat (files or pending delivery) can only be minimized, never discarded.
function dismissReview(c, close) {
  remove(c, close && !c.owner.locked && !c.close.disabled);
  H.closePopover(false);
  (c.restore.isConnected ? c.restore : shown.at(-1)?.root || dock[0]?.restore)?.focus({preventScroll: true});
}

export function reviewWindowButtons(head, tools, {session, topic, round = false} = {}) {
  const agent = session || (topic && app.model.allById.get(topic.agentId));
  const allowed = !round && (!topic?.dismissed || (topic.section !== 'settled' && topic.talk)) && verified(agent, topic);
  const ref = allowed && destination(agent, topic);
  const close = button('fs-close-btn', '✕', 'Close', () => changeLayout(() => {
    if (!head.isConnected) return;
    // The origin determines layout only. All three controls address the displayed conversation.
    const c = expansion && cards.get(ref);
    if (c) dismissReview(c, true);
    else H.closePopover(true);
  }));
  close.dataset.fsCtrl = 'close';
  if (expansion) {
    // The subject can change without moving a single slot or chip.
    const previous = cards.get(expansion.currentRef);
    expansion.currentRef = ref;
    expansion.minimize = () => transfer(true);
    if (previous && previous.ref !== ref) syncChipOpen(previous);
    if (cards.has(ref)) syncChipOpen(cards.get(ref));
  }
  if (round) { tools.append(close); return; }
  function transfer(minimize) {
    changeLayout(() => {
      if (!head.isConnected || !ref || !sameTarget(agent) || app.ui.obfuscate) return;
      const target = resolve(ref, projection()), current = cards.get(ref);
      if (!target || (current ? current.key !== target.key : ownsDelivery(target.key))) return;
      if (!minimize) {
        if (expansion) expansion.shrinking = true;
        return open(ref);
      }
      const c = current || createCard(target);
      if (!current) dock.push(c);
      c.auto = false;
      autoDismissed.delete(ref);
      dismissReview(c, false);
    });
  }
  const minimize = button('review-minimize', '–', 'Minimize', () => transfer(true));
  minimize.dataset.fsCtrl = 'minimize';
  minimize.disabled = !ref;
  const compact = button('review-compact', '□', 'Return to floating chat', () => transfer(false));
  compact.dataset.fsCtrl = 'pop-out';
  compact.classList.toggle('chat-pop-out', !!ref);
  compact.disabled = !ref || (!INBOX_IN_CHAT && !geometry().capacity);
  if (INBOX_IN_CHAT) tools.append(minimize);
  tools.append(compact, close);
}

// The same mounted panel serves all inbox routes. Borrow it for the workspace while expanded,
// then return the empty host to the map menus. Never persist a projection of the reduced space.
export function beginReview(root, trigger, preferList = false) {
  if (!INBOX_IN_CHAT) { parkChats(true); return; }
  if (geometry().covered) collapseRoadmapDrawer();
  cancelChatDrag();
  // Following a link in a transcript opens a different subject. Closing that
  // subject must never close the chat containing the link.
  const origin = trigger instanceof Element && [...cards.values()].find(c => c.header.contains(trigger) || c.chip.contains(trigger));
  if (!expansion) {
    expansion = {root, home: root.nextElementSibling, origin, prior: shown.slice(), fill: false, round: false,
      list: false, slim: store('local', FOLDED_STORAGE) === true};
    tray.before(root);
    root.classList.add('chat-expanded');
  } else if (origin) expansion.origin = origin;
  // A map counter opens the whole list for this visit, without changing the chat preference.
  if (trigger?.closest?.('#bar-tiers')) expansion.slim = false;
  expansion.list = preferList && geometry(true).single;
  activateReview();
}

function activateReview() {
  if (!expansion || expansion.root.hasAttribute('data-review-active')) return;
  expansion.root.setAttribute('data-review-active', '');
  for (const c of shown) c.root.classList.remove('active');
  syncReaders();
}

export function presentReview({session, topicId, round = false} = {}) {
  if (!expansion) return;
  expansion.session = session && destination(session);
  expansion.topicId = topicId;
  expansion.round = round;
  // There can be only one form for a subject. Its draft, attachments and pending operation
  // belong to the controller and survive removing a compact thread's field.
  for (const c of cards.values()) if (c.message && represented(c)) clearEditor(c);
  // Let the destination claim the existing mount before readers see a detached transcript.
  render(geometry(true), {transferring: true});
  queueMicrotask(syncReaders);
}

function syncSidebarButton(toggle) {
  toggle.setAttribute('aria-expanded', String(!expansion.slim));
  toggle.setAttribute('aria-label', expansion.slim ? 'Expand list' : 'Collapse list');
}

function foldReviewList(slim) {
  expansion.slim = slim;
  store('local', FOLDED_STORAGE, slim || null);
  syncSidebarButton(expansion.root.querySelector('.review-sidebar'));
  render();
  syncReaders();
}

export function unfoldReviewList() {
  if (!expansion?.root.classList.contains('review-folded')) return false;
  foldReviewList(false);
  return true;
}

export function reviewSidebarButton() {
  const toggle = button('review-sidebar', '', '', () => changeLayout(() => {
    if (expansion && toggle.isConnected) foldReviewList(!expansion.slim);
  }));
  toggle.dataset.fsCtrl = 'sidebar';
  toggle.setAttribute('aria-controls', 'review-list');
  const icon = svg('svg', {viewBox: '0 0 18 18', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true'});
  icon.append(svg('rect', {x: 1.75, y: 2.75, width: 14.5, height: 12.5, rx: 2.4}), svg('path', {d: 'M6.5 3v12'}));
  toggle.append(icon);
  syncSidebarButton(toggle);
  return toggle;
}

function setReviewListVisible(show) {
  const {root, currentRef} = expansion;
  if (root.classList.contains('review-list') === show) return;
  root.classList.toggle('review-list', show);
  if (cards.has(currentRef)) syncChipOpen(cards.get(currentRef));
}

export function showReviewList(show) {
  if (!expansion || expansion.list === show) return;
  const {root} = expansion;
  expansion.list = show;
  if (!root.classList.contains('single-pane') || expansion.round) return;
  setReviewListVisible(show);
  syncReaders();
}

export function endReview() {
  if (!expansion) { parkChats(false); return; }
  const {root, home, prior} = expansion;
  if (active && expansion.shrinking) active.compact = true;
  expansion = null;
  root.classList.remove('chat-expanded', 'single-pane', 'review-list', 'review-folded', 'review-fill', 'review-covered', 'round-stack');
  delete root.dataset.slot;
  root.inert = false;
  root.removeAttribute('data-review-active');
  root.style.removeProperty('--review-width');
  root.style.removeProperty('--review-rail');
  home.before(root);
  if (cards.size && !app.ui.obfuscate) syncChatWorkspace(null, prior);
  else syncOverlay(geometry(), 0, 0);
  syncReaders();
}

function parkChats(park) {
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
  if (parked || e.isComposing || e.keyCode === 229 || app.ui.obfuscate || (!expansion && !$('popover').hidden)) return false;
  if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && /^Digit[123]$/.test(e.code)) {
    const index = Number(e.code.at(-1)) - 1;
    if (expansion && !expansion.root.inert && index === shown.length) {
      const {root} = expansion;
      const focus = selector => [...root.querySelectorAll(selector)].find(node => node.getClientRects().length);
      const target = focus('textarea:not([disabled], [readonly])') || focus('.fs-card, .fs-row.active, .chat-log') || focus('.fs-close-btn');
      if (!e.repeat) { activateReview(); target?.focus({preventScroll: true}); }
      return true;
    }
    const c = shown[index];
    if (!c) return false;
    if (!e.repeat) focusCard(c);
    return true;
  }
  if (e.key === 'Escape') {
    if (!shown.length || app.ui.tableOpen) return false;
    if (!e.repeat) minimizeChats();
    return true;
  }
  const c = shown.find(card => card.root.contains(e.target));
  if (!c) return false;
  if (e.target === c.grip && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (!e.shiftKey && pointer === null && !composing) swap(c, shown[shown.indexOf(c) + (e.key === 'ArrowLeft' ? -1 : 1)]);
    return true;   // Even at either end, the arrows belong to the grip, never map history.
  }
  if (e.key === 'Enter' && e.target.matches('.chat-log, .fs-scroll') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    if (!e.repeat) focusCard(c);
    return true;
  }
  if (INBOX_IN_CHAT && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.matches('textarea, input, select')) {
    if (e.key === 'Enter' && e.repeat) return true;
    return ['ArrowLeft', 'ArrowRight'].includes(e.key) || /^[1-9dfipctl/]$/i.test(e.key);
  }
  return false;
}

export function resizeChats() {
  const pop = !INBOX_IN_CHAT && $('popover').querySelector('.chat-pop-out');
  if (!expansion && !pop && !cards.size && !pendingSync) return;
  const size = geometry(true);
  if (pop) pop.disabled = !geometry().capacity;
  $('workspace').style.setProperty('--chat-right', size.right + 'px');
  if ((!expansion && !cards.size && !pendingSync) || composing || pointer !== null) return;
  if (pendingSync) {
    pendingSync = false;
    syncChatWorkspace();
    return;
  }
  render(size);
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
  if (INBOX_IN_CHAT) {
    const root = $('popover');
    for (const type of ['pointerdown', 'focusin']) root.addEventListener(type, activateReview);
    root.addEventListener('dblclick', e => {
      if (!expansion || !e.target.closest('.fs-window') || e.target.closest('button, a, input, select, textarea')) return;
      expansion.fill = !expansion.fill;
      render();
      syncReaders();
    });
    // A press on the uncovered map gives it the keyboard and ends the active read dwell.
    function outside(e) {
      if (!expansion || root.contains(e.target) || slots.contains(e.target) || tray.contains(e.target)) return;
      if (e.target.closest?.('#task-lightbox')) return;
      root.removeAttribute('data-review-active');
      active?.root.classList.remove('active');
      active = null;
      syncReaders();
    }
    for (const type of ['pointerdown', 'focusin']) document.addEventListener(type, outside, true);
    root.addEventListener('compositionstart', () => { if (expansion) composing = true; });
    root.addEventListener('compositionend', () => { if (expansion) { composing = false; resume(); } });
    root.addEventListener('pointerdown', e => {
      if (expansion && e.button === 0 && pointer === null) pointer = e.pointerId;
    }, true);
  }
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
