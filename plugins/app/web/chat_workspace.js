// Order and enlarged are the requested row. Dock is the independent footer order.
// Only one window borrows the inbox rail. Other large windows own their detail directly.
// Resizing and reading in the middle only change what is shown.
import { app, INBOX_IN_CHAT, staleSnapshot } from './state.js';
import { $, clamp, el, store, svg, t3Env, uiScale } from './util.js';
import { agentPills, canChatAgent, chatIcon, hostBadge, keepFooterMoving, openInHostLink, pinMark, syncOpenInHostLink, tabPill } from './render.js';
import { decorateChipLike, decorationKey } from './decorations.js';
import { mountChat } from './chat.js';
import { syncAgentControls } from './agent_controls.js';
import { mountTalk } from './talk.js';
import { cameUp, guard, showWait } from './guard.js';
import { isConversation, topicsForChats } from './inbox.js';
import { bellIcon, backlogIcon, infoIcon } from './attention.js';
import { onInboxBroadcast } from './marks.js';
import { collapseRoadmapDrawer } from './drawer.js';
import { keepsPlace, placeOf } from './reload.js';
import { clearScreenshot, paperclipIcon, renderStagedAttachment } from './screenshot.js';
import { cardScroller, destination, nearConversationEnd, ownConversation, ownsDelivery, sameTarget, syncReaders, watchReaders } from './conversation.js';

const STORAGE = 'agents-map.chats.v1';
const READING = 'agents-map.chat-reading.v1';
const COMPACT_STORAGE = 'agents-map.compact-chats.v1';
const PIN_STORAGE = 'agents-map.chat-pins.v1';
const FOLDED_STORAGE = 'agents-map.inbox-folded.v1';
const MAX_PINS = 64, MAX_MARKS = 1024, MAX_CHATS = 503;
const waiting = new Map();    // destinations whose host or topic has not loaded yet
const slots = $('chat-slots'), tray = $('chat-tray');
const cards = new Map();
// A destination can disappear while names are hidden. Keep its delivery key in memory
// so the unavailable chat can still hold a draft or attachment when names return.
const hiddenUnsent = new Map();
let hiddenLayout = null;
let H, order = [], dock = [], shown = [], folded = [], active = null, last = null;
let parked = false, generation = 0, composing = false, pointer = null, deferred = null;
let drag = null, requestLayout, pendingSync = false;
let expansion = null, middle = null, suspendedInbox = null;
let enlarged = new Set();   // agent addresses, including those still loading
let useSeq = 0;
let reading = {};
let pinnedRefs = new Set(), autoDismissed = new Set(), restored = false, bootPending = true, pinsLoaded = false;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const showingJourneys = () => document.documentElement.classList.contains('show-journeys');
const pinsAllowed = () => !!app.model && !app.ui.obfuscate && !app.graph?.demo;
const isPinned = c => !!c && pinnedRefs.has(c.ref);
const orderDock = list => [...list.filter(isPinned), ...list.filter(c => !isPinned(c))];

// Size the conversation first. The sidebar takes its own space on the left.
const COMPACT = 372, EXPANDED = 600, FOCUS = 1080, LIST = 216;
const MIN_SPLIT = 618;
const listWidth = (folded, scale) => folded ? clamp(48 * scale, 42, 58) : Math.ceil(LIST * scale);
const hasSidebar = c => INBOX_IN_CHAT && c.available && (c.hasInbox || !!c.topic);

export function chatGeometry(width, height, index, scale) {
  const gap = 12, trayHeight = Math.ceil(42 * scale);
  const room = Math.max(0, width - 2 * gap);
  const icons = listWidth(true, scale);
  const bare = Math.ceil(COMPACT * scale);
  const card = Math.min(INBOX_IN_CHAT ? bare + icons : Math.ceil(420 * scale), room);
  const minStage = Math.max(240, index);
  // An upper bound only. Fit actual sidebars before displacing any chat.
  const minimum = INBOX_IN_CHAT ? bare : card;
  const capacity = height - trayHeight - gap * 2 < Math.ceil(400 * scale) ? 0 :
    clamp(Math.floor((width - minStage - gap) / (minimum + gap)), 0, MAX_CHATS);
  return {capacity, card, gap, trayHeight, minStage, room, icons, scale};
}

function chatWidth(size, c, wide) {
  if (middle === c || !INBOX_IN_CHAT) return size.card;
  const small = !wide || size.room < Math.ceil(MIN_SPLIT * size.scale);
  const body = Math.ceil((small ? COMPACT : EXPANDED) * size.scale);
  return Math.min(size.room, body + (hasSidebar(c) ? size.icons : 0));
}

function expandedGeometry(width, height, index, scale, row, large, growing, review, newChat) {
  const normal = chatGeometry(width, height, index, scale);
  const {gap, capacity, minStage, room, icons} = normal;
  const keep = growing || (review && !review.card ? review : [...large].at(-1));
  const round = review?.round;
  const narrow = room < Math.ceil(MIN_SPLIT * scale);
  const empty = !round && review?.root.classList.contains('review-empty');
  const full = listWidth(false, scale);
  const side = empty ? 0 : icons;
  const base = (w, big) => w === review
    ? Math.min(room, Math.ceil((big && !narrow ? EXPANDED : COMPACT) * scale) + side)
    : chatWidth(normal, w, big);
  const need = shrink => row.reduce((sum, w) => sum + base(w, large.has(w) && !shrink?.has(w)) + gap, -gap);
  const evict = () => large.delete(row.splice(row[0] === keep ? 1 : 0, 1)[0]);
  const available = room - minStage;
  // An in-place list visit honors the compact row's pins and visibility.
  if (!large.size && !growing) row = capacityRow(normal, review);
  while (row.length > Math.max(1, capacity)) evict();
  // A new arrival can open compact. A deliberate press on Enlarge wins.
  const canShrink = w => (w !== keep || newChat) && (w !== review || !!review.card);
  while (row.length > 1 && need() > available) {
    const flexible = new Set(row.filter(w => large.has(w) && canShrink(w)));
    if (need(flexible) > available) evict();
    else large.delete(flexible.values().next().value);
  }
  // The general inbox borrows a different chat as each row is picked.
  // Keep its list steady if the returning neighbour fits at compact width.
  if (review?.general && !round && !narrow && row.length > 1 && need() + full - icons > available) {
    const neighbour = row.find(w => w !== review && large.has(w) && canShrink(w));
    if (neighbour && need(new Set([neighbour])) + full - icons <= available) large.delete(neighbour);
  }
  // A list that cannot fit beside its conversation overlays it temporarily.
  // It must never shrink the conversation or displace another open window.
  const compactReview = !!review?.inPlace && row.includes(review) && !large.has(review);
  const spare = (row.length > 1 ? available : room) - need();
  const overlay = !!review && !empty && !round && (!narrow || compactReview) && spare < full - icons;
  const single = empty || overlay || (narrow && !compactReview);
  const foldedList = !!(review?.slim || review?.whole) && !round && !single;
  const rail = foldedList ? icons : full;
  const extra = single || foldedList ? 0 : full - side;
  const pane = !review ? 0 : round ? Math.min(room, Math.ceil(838 * scale))
    : Math.min(room, base(review, large.has(review)) + extra);
  return {...normal, row, large, pane, single, rail, foldedList, compactReview, overlay,
    coversMap: room - (round ? pane : need() + (review ? extra : 0)) < Math.ceil(220 * scale),
    stack: round && pane < Math.ceil(770 * scale)};
}

function geometry(withExpansion = false, growing = null, newChat = false) {
  const workspace = $('workspace'), index = $('index');
  const taken = ['roadmap-drawer', 'split-resizer', 'roadmap-tab'].reduce((sum, id) => sum + $(id).offsetWidth, 0);
  const inset = index.classList.contains('collapsed') ? 0 : index.offsetWidth + 20;
  const width = workspace.clientWidth - taken, height = workspace.clientHeight, scale = uiScale();
  const row = order.filter(c => c.agent.id !== expansion?.unboundAgent).map(c => c === expansion?.card ? expansion : c);
  if (expansion && !expansion.card) {
    // Decide next can show any agent's exact editor and transcript.
    if (expansion.round) row.length = 0;
    // A borrowed conversation can change with each selection. Keep the
    // inbox in its slot, with any returning chat in the free space on the left.
    const right = order.filter(c => expansion.rightPeers?.has(c.ref)).length;
    row.splice(Math.max(0, row.length - right), 0, expansion);
  }
  // A sidebar opened in an existing chat inherits its requested size. Fit the
  // row first so a temporary squeeze never becomes a permanent size choice.
  const inPlace = expansion?.inPlace && expansion.card && !expansion.round;
  const large = new Set(row.filter(w => w === expansion ? !inPlace || enlarged.has(w.card.ref) : enlarged.has(w.ref)));
  const size = withExpansion && (large.size || inPlace || growing)
    ? expandedGeometry(width, height, inset, scale, row, large, growing, expansion, newChat)
    : chatGeometry(width, height, inset, scale);
  if (middle && withExpansion) {
    const pane = Math.min(width - size.gap * 2, Math.ceil(FOCUS * scale));
    size.card = size.pane = pane;
    size.compactReview = size.overlay = false;
    size.large = new Set(middle === expansion || middle.wide ? [middle] : []);
    size.single = pane < Math.ceil(MIN_SPLIT * scale) || !!expansion?.root.classList.contains('review-empty');
    size.foldedList = !size.single && !!(expansion?.slim || expansion?.whole);
    size.rail = listWidth(size.foldedList, scale);
    size.coversMap = (width - pane) / 2 < Math.ceil(256 * scale);
  }
  const covered = app.ui.tableOpen || (!$('roadmap-drawer').hidden && width < 24 + Math.min(440, Math.ceil(320 * scale)));
  return {...size, right: taken, covered};
}

function syncOverlay(size, visible, minimizedCount) {
  const ws = $('workspace');
  let offset = 0;
  for (const w of visible) {
    const width = w === expansion ? size.pane : chatWidth(size, w, size.large?.has(w));
    if (w !== expansion) w.root.style.width = width + 'px';
    offset += width + size.gap;
  }
  // Do not leave the Display button or zoom path in the tab order off the left edge.
  ws.classList.toggle('review-over-map', !!size.coversMap && !size.covered);
  const insetRight = middle ? (ws.clientWidth - size.right + size.card) / 2
    : offset ? offset + size.gap : 0;
  if (expansion && size.pane !== undefined) {
    const {root} = expansion;
    root.style.setProperty('--review-width', size.pane + 'px');
    root.style.setProperty('--review-rail', size.rail + 'px');
    root.classList.toggle('review-folded', size.foldedList);
    // A resize never replaces an agent's conversation with a list. Only a
    // deliberate visit to a section can show the list alone on a small screen.
    if (!size.single) expansion.list = false;
    root.classList.toggle('single-pane', size.single);
    root.classList.toggle('review-drawer', !!size.overlay);
    root.classList.toggle('review-small', !!size.compactReview);
    const resize = root.querySelector('[data-fs-ctrl=pop-out]');
    if (resize) syncSizeButton(resize, !size.compactReview);
    root.classList.toggle('round-stack', !!size.stack);
    setReviewListVisible(size.single && expansion.list && !expansion.round);
    // A wide roadmap takes the space temporarily. Closing it restores the exact
    // card and unsent editor, without accruing read time under the drawer.
    const hidden = size.covered || !!middle && middle !== expansion;
    if (root.classList.toggle('review-covered', hidden) !== root.inert) {
      root.inert = hidden;
      H.syncUndoBannerDom();
      queueMicrotask(syncReaders);
    }
  }
  slots.classList.toggle('chat-middle', !!middle);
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
    if (list === 'open' && doc.open.length >= MAX_CHATS) doc.minimized.push(ref);
    else doc[list].splice(index, 0, ref);
    if (options.pendingSubject) (doc.subjects ??= {})[ref] = options.pendingSubject;
    if (options.auto && list !== 'open') auto.push(ref);
    if (options.seen !== null) seen[ref] = options.seen;
    else if (options.baseline) baseline[ref] = options.baseline;
  }
  const large = doc.open.filter(ref => enlarged.has(ref));
  const inbox = expansion?.card?.ref || suspendedInbox?.card.ref;
  if (large.length) doc.expanded = large.includes(inbox) ? inbox : large.at(-1);
  if (large.length > 1) doc.expandedRefs = large;
  const chipWaits = [...waiting.entries()].filter(([, item]) => Number.isInteger(item.chipIndex))
    .sort((a, b) => a[1].chipIndex - b[1].chipIndex);
  for (const [ref, {chipIndex}] of chipWaits) doc.chips.splice(Math.min(Math.max(chipIndex, 0), doc.chips.length), 0, ref);
  for (const [ref] of waiting) if (!doc.chips.includes(ref)) doc.chips.push(ref);
  if (auto.length) doc.auto = auto;
  for (const {ref, topic, session, pendingSubject} of dock) {
    const subject = topic?.topicId || pendingSubject;
    if (subject) (doc.subjects ??= {})[ref] = subject;
    if (session.hasCursor) seen[ref] = session.seen;
    else if (session.seen) baseline[ref] = session.seen;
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
      if (!ref.startsWith('["session",') || !Number.isFinite(at) || at < 0 || !sessionRef(ref)) continue;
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
    const card = cards.get(ref), target = card?.session || waiting.get(ref)?.options;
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

// A v1 thread pin or placement becomes its agent's session address. Older
// browsers can still read these rows, without knowing the selected subject.
function sessionRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 4096) return null;
  let parts;
  try { parts = JSON.parse(ref); } catch { return null; }
  if (!Array.isArray(parts) || !parts.every(p => typeof p === 'string') || !parts[2] || !parts[3]) return null;
  if (parts[0] === 'session' && parts.length === 5) return ref;
  if (parts[0] === 'thread' && parts.length === 7 && parts[5] && parts[6]) return JSON.stringify(['session', ...parts.slice(1, 5)]);
  return null;
}

function agentLayout(doc) {
  if (!doc) return doc;
  const refs = list => [...new Set(Array.isArray(list) ? list.map(sessionRef).filter(Boolean) : [])];
  const open = refs(doc.open), minimized = refs(doc.minimized).filter(ref => !open.includes(ref));
  return {...doc, open, minimized, chips: refs(doc.chips), pinned: refs(doc.pinned),
    active: sessionRef(doc.active), expanded: sessionRef(doc.expanded),
    expandedRefs: refs(doc.expandedRefs || [doc.expanded]).filter(ref => open.includes(ref))};
}

// Only explicit size buttons change this preference. Key it by exact session
// address so two agents with the same name can remember different sizes.
function compactChats() {
  const saved = store('local', COMPACT_STORAGE);
  return new Set(Array.isArray(saved) ? saved.slice(-MAX_MARKS).map(sessionRef).filter(Boolean) : []);
}

function rememberSize(c, compact) {
  if (!pinsAllowed() || !c.available) return;
  const refs = compactChats();
  refs.delete(c.ref);
  if (compact) refs.add(c.ref);
  store('local', COMPACT_STORAGE, refs.size ? [...refs].slice(-MAX_MARKS) : null);
}

function readPins() {
  const raw = store('local', PIN_STORAGE);
  if (!Array.isArray(raw)) return new Set();
  const next = new Set(raw.slice(0, MAX_PINS).map(sessionRef).filter(Boolean));
  if (raw.length !== next.size || raw.some(ref => !next.has(ref))) savePins(next);
  return next;
}

function savePins(refs = pinnedRefs) {
  const list = [...refs].slice(-MAX_PINS);
  store('local', PIN_STORAGE, list.length ? list : null);
}

const conversation = topic => isConversation(topic) || topic.section === 'settled' || topic.snoozedConversation;

function verified(agent, topic) {
  if (app.ui.obfuscate || app.graph?.demo || !canChatAgent(agent)) return false;
  if (!topic) return true;
  const talk = topic.talk;
  if (topic.isQuestion || topic.isBridge || ['launch', 'question-follow'].includes(topic.kind) ||
      topic.agentId !== agent.id || (topic.agentEnv || '') !== t3Env(agent) ||
      (topic.card && topic.card.agentId !== agent.id)) return false;
  if (talk && (!talk.thread || talk.agent !== agent.id || (talk.env || '') !== t3Env(agent) ||
      (!topic.isChat && topic.cardKey !== talk.thread))) return false;
  return !!(talk && conversation(topic) || INBOX_IN_CHAT && topic.card && topic.cardKey);
}

const projection = () => H.projectCurrentInbox({agentId: null, project: 'All', query: ''});
function resolve(ref, proj, subject = null) {
  if (!sessionRef(ref)) return null;
  const agent = app.model?.allById.get(JSON.parse(ref)[3]);
  const topic = subject && proj.allByTopic.get(subject);
  if ((subject && !topic) || !verified(agent, topic) || destination(agent) !== ref) return null;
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
  const placed = new Set([...doc.open, ...doc.minimized]);
  const chips = [...new Set([...doc.chips, ...doc.minimized, ...doc.open])].filter(ref => placed.has(ref));
  const positions = new Map(chips.map((ref, i) => [ref, i]));
  for (const ref of placed) {
    let c = cards.get(ref);
    const {seen, baseline} = marksFor(ref, shared, doc);
    const list = doc.open.includes(ref) ? 'open' : 'minimized';
    const auto = list === 'minimized' && Array.isArray(doc.auto) && doc.auto.includes(ref);
    if (!c) {
      const match = hiddenUnsent.get(ref) || resolve(ref, proj);
      const subject = doc.subjects?.[ref];
      const options = {auto, seen, baseline, dockBaseline: true, pendingSubject: typeof subject === 'string' ? subject : null};
      if (!match || ownsDelivery(match.key)) {
        waiting.set(ref, {list, index: doc[list].indexOf(ref), chipIndex: positions.get(ref), options});
        continue;
      }
      c = createCard(match, options);
    } else if (seen !== null && (!c.session.hasCursor || seen > c.session.seen)) {
      c.session.seen = seen;
      c.session.hasCursor = true;
      c.session.needsBaseline = false;
    }
    c.auto = auto;
  }
  const ready = refs => refs.map(ref => cards.get(ref)).filter(Boolean);
  order = ready(doc.open);
  enlarged = new Set(INBOX_IN_CHAT ? doc.expandedRefs : []);
  if (!enlarged.has(suspendedInbox?.card.ref)) suspendedInbox = null;
  dock = ready(chips);
}

function restoreDestinations(proj) {
  ensurePinsLoaded();
  if (!pinsAllowed()) return false;
  let changed = false;
  for (const ref of waiting.keys()) {
    const match = resolve(ref, proj);
    if (!match || ownsDelivery(match.key)) continue;
    placeChats(agentLayout(layout()), proj);
    changed = true;
    break;
  }
  // The agent and its saved subject can arrive in different graph updates.
  for (const c of cards.values()) {
    if (!c.pendingSubject) continue;
    const target = resolve(c.ref, proj, c.pendingSubject);
    if (!target) continue;
    if (expansion?.card === c) H.selectTopic(c.pendingSubject);
    else if (!selectSubject(c, target)) continue;
    changed = true;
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
  const doc = agentLayout(pending ? session.pending : session);
  const refs = list => Array.isArray(list) ? list.filter(sessionRef) : [];
  const open = refs(doc?.open), minimized = refs(doc?.minimized);
  const placed = new Set([...open, ...minimized]);
  const pinned = [...readPins()];
  for (const ref of pinned) if (!placed.has(ref)) minimized.push(ref);
  const snapshot = {open, minimized, pinned};
  if (doc?.expandedRefs.length) snapshot.expandedRefs = doc.expandedRefs;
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
  return c.otherWords || c.otherFiles || c.pillCounts?.hasPins || c.pillCounts?.sending ||
    [...c.owners.values()].some(owner => owner.words || owner.locked || owner.state?.failed || owner.state?.uncertain);
}

// Pending restores and undo snapshots can come from session storage after a reload.
function validLayout(snapshot) {
  return ['open', 'minimized', 'pinned'].every(k => Array.isArray(snapshot?.[k]) && snapshot[k].every(sessionRef)) &&
    ['auto', 'dismissed'].every(k => snapshot[k] === undefined || Array.isArray(snapshot[k])) &&
    (snapshot.chips === undefined || (Array.isArray(snapshot.chips) && snapshot.chips.every(sessionRef))) &&
    (snapshot.expandedRefs === undefined || (Array.isArray(snapshot.expandedRefs) && snapshot.expandedRefs.every(ref => snapshot.open.includes(ref)))) &&
    new Set([...snapshot.open, ...snapshot.minimized]).size === snapshot.open.length + snapshot.minimized.length;
}

export function restoreSavedChats(snapshot) {
  if (app.graph?.demo || !validLayout(snapshot)) return;
  snapshot = agentLayout(snapshot);
  if (!restored || app.ui.obfuscate) {
    // Pins are shared immediately. Only this tab's placement waits for names to return.
    savePins(snapshot.pinned);
    hiddenLayout = {...remembered(), pending: {...snapshot, pinned: []}};
    store('session', STORAGE, hiddenLayout);
    const {open, minimized, expandedRefs} = snapshot;
    const chips = Array.isArray(snapshot.chips) ? snapshot.chips.filter(sessionRef) : null;
    publishLayout({version: 1, open, minimized, expandedRefs, ...(chips ? {chips} : {})});
    return;
  }
  const restore = () => {
    middle = null;
    if (expansion) H.closePopover(false);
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
    for (const c of order) c.usedAt = ++useSeq;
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
    restoreLarge();
    syncChatWorkspace(proj);
    save();
  };
  if (!deferChatChange(restore)) restore();
}

export function bootChatSettled() {
  bootPending = false;
}

function restoreLarge(preferred) {
  if (app.ui.tableOpen || !enlarged.size) return;
  const visible = [...(geometry(true).large || [])];
  const c = visible.find(c => c.ref === preferred) || visible.at(-1);
  if (c) expandCard(c, c.topic, c.restore, {restoring: true});
}

export function restoreChats() {
  if (bootPending) {
    const saved = store('session', READING);
    store('session', READING, null);
    if (saved && performance.getEntriesByType('navigation')[0]?.type === 'reload') reading = saved;
  }
  bootPending = false;
  if (!app.model) return;
  if (app.ui.obfuscate || app.graph?.demo) return;
  restored = true;
  pinnedRefs = readPins();
  pinsLoaded = true;
  const proj = projection();
  const session = remembered(), place = placeOf('chats'), saved = agentLayout(place || session);
  hiddenLayout = null;
  if (Array.isArray(saved?.dismissed)) {
    for (const ref of saved.dismissed) if (sessionRef(ref) && ref.startsWith('["session",')) autoDismissed.add(ref);
  }
  if (saved?.version === 1) {
    placeChats(saved, proj);
    for (const c of order) c.usedAt = ++useSeq;
    last = order.find(card => card.ref === saved.active) || null;
    if (last) last.usedAt = ++useSeq;
  }
  hiddenUnsent.clear();
  if (validLayout(session?.pending)) {
    // Seed pending chats before restoring pins, which would otherwise start at the latest reply.
    return restoreSavedChats({...session.pending, pinned: [...pinnedRefs]});
  }
  restoreDestinations(proj);
  dock = orderDock(dock);
  // On an update restoreFocusStage will restore the full inbox, including its own
  // selection. On an ordinary reload only the size and position were saved.
  if (!place) restoreLarge(saved?.expanded);
  syncChatWorkspace(proj);
  const focused = reading.focus && shown.find(w => (w.card || w).key === reading.focus);
  if (focused && document.activeElement === document.body) {
    if (focused === expansion) focusReview();
    else focusCard(focused);
  }
  delete reading.focus;
  const shared = store('local', STORAGE);
  if (shared && [shared.open, shared.minimized].some(list => Array.isArray(list) && list.some(ref => sessionRef(ref) !== ref))) {
    publishLayout(agentLayout(shared));
  }
  save(!shared);
}

function wipe() {
  if (restored) {
    hiddenLayout = layout();
    store('session', STORAGE, hiddenLayout);
  }
  generation++;
  stopMoves();
  deferred = pointer = null;
  composing = pendingSync = pinsLoaded = restored = false;
  pinnedRefs = new Set();
  autoDismissed.clear();
  clearDrag();
  for (const c of cards.values()) {
    if (hasUnsent(c)) {
      const {ref, agent, session} = c;
      hiddenUnsent.set(ref, {ref, agent, key: session.key});
    }
    dispose(c);
  }
  cards.clear();
  waiting.clear();
  enlarged.clear();
  middle = suspendedInbox = active = last = null;
  order = []; dock = []; shown = []; folded = [];
  if (expansion) expansion.card = null;
  tray.replaceChildren();
  slots.hidden = tray.hidden = true;
  syncOverlay(geometry(), [], 0);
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

function syncPin(b, c, target = null) {
  const pinned = isPinned(c);
  if (target) b.disabled = !c.available || !sameTarget(target);
  b.setAttribute('aria-pressed', String(pinned));
  b.setAttribute('aria-label', (pinned ? 'Unpin ' : 'Pin ') + c.agent.name);
}

function chatGrip() {
  const grip = button('chat-grip', '⠿', 'Move chat');
  grip.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight');
  return grip;
}

// The window may switch between a regular conversation and the inbox rail.
// Both surfaces own their layout, but the controls always work on the same chat.
function chatWindowButtons(parent, {pin, minimize, resize, close}, wide) {
  const pinBtn = pinButton(pin);
  const min = button('chat-minimize', '–', 'Minimize', minimize);
  const expand = button('', '', '', resize);
  syncSizeButton(expand, wide);
  const exit = button('chat-close', '×', 'Close', close);
  parent.append(pinBtn, min, expand, exit);
  return {pinBtn, minimize: min, expand, close: exit};
}

function label(parent, agent) {
  const badge = hostBadge(agent) || el('span', 'cli-tag ' + agent.cliClass, agent.abbr);
  badge.removeAttribute('title');
  const name = el('span', 'chat-name'), dot = el('span', 'chat-state-dot running');
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', 'Running');
  parent.append(badge, dot, name);
  return {name, dot};
}

function windowTitle(parent, agent) {
  const title = label(parent, agent);
  title.line = parent;
  title.topic = parent.appendChild(el('span', 'chat-topic'));
  const identity = el('span', 'chat-identity');
  title.model = el('span', 'chat-model');
  title.name.replaceWith(identity);
  identity.append(title.name, title.model);
  return title;
}

function syncTitle(title, c) {
  const {agent, available} = c;
  title.name.textContent = agent.name;
  title.dot.hidden = !available || agent.run !== 'running';
  const model = available && !app.ui.obfuscate && !agent.stale && !agent.closed && agent.model !== 'default'
    ? H.modelLabel(agent.model, agent.effort) : '';
  syncAgentControls(title.model, available ? agent : null, model);
}

// Only a review bound to this exact chat shares the chat's header and pin.
export function reviewChatTitle(agent, cls, project, status) {
  const card = expansion?.card;
  if (!card || card.ref !== destination(agent) || !sameTarget(agent, card.agent)) return null;
  const line = el('div', cls + ' chat-slot-title');
  const title = windowTitle(line, agent);
  // Live can replace card.agent under an active pointer before the header redraws.
  const {id, ws, tab, host} = agent;
  title.target = {id, ws, tab, host, env: t3Env(agent)};
  title.name.classList.add('fs-agent-name');
  title.model.classList.add('fs-agent-model');
  title.model.before(status);
  if (project && project !== agent.name && !app.ui.obfuscate) {
    title.topic.classList.add('fs-project');
    title.topic.textContent = project;
  } else title.topic.remove();
  syncTitle(title, card);
  return title;
}

function syncDecoration(c) {
  const key = decorationKey(c.agent.id);
  if (c.decoKey === key) return;
  c.decoKey = key;
  decorateChipLike(c.chip, c.agent.id, {pinSlot: c.restore});
  decorateTitle(c, c.agent.id);
  if (expansion?.card === c && expansion.header) decorateTitle(expansion, c.agent.id);
}

function decorateTitle({header, title}, id) {
  decorateChipLike(header, id, {pinSlot: title.line, pinBefore: title.topic});
}

function createCard(match, {auto = false, dockBaseline = false, seen = null, baseline = null, pendingSubject = null} = {}) {
  const {ref, agent, key} = match;
  const root = el('article', 'chat-slot'), header = root.appendChild(el('div', 'chat-slot-head'));
  root.tabIndex = -1;
  root.dataset.agentId = agent.id;
  guard(root);
  const grip = header.appendChild(chatGrip());
  const title = windowTitle(header.appendChild(el('div', 'chat-slot-title')), agent);
  const chip = el('div', 'chat-chip'), restore = chip.appendChild(button('chat-restore', '', '', () => open(c.ref, restore)));
  chip.dataset.agentId = agent.id;
  const small = label(restore, agent), pencil = restore.appendChild(el('span', 'chat-pencil', '✎'));
  pencil.setAttribute('aria-label', 'Draft');
  const file = restore.appendChild(el('span', 'chat-paperclip'));
  file.setAttribute('aria-label', 'Attachment');
  file.appendChild(paperclipIcon());
  const alert = chip.appendChild(button('chat-alert', '!', '', () => showIssue(c, false)));
  const chipOpen = chip.appendChild(openInHostLink(agent, {iconOnly: true}));
  const chipPin = chip.appendChild(pinButton(() => togglePin(c, chipPin)));
  const chipClose = chip.appendChild(button('chat-close chat-chip-close', '×', 'Close', () => remove(c, true, {fromChip: true})));
  const whole = header.appendChild(button('fs-chat-btn', '', '', () => open(ref, whole, null)));
  whole.append(chatIcon(), 'Session');
  const issue = header.appendChild(button('chat-alert', '!', '', () => showIssue(c, true)));
  const hostOpen = header.appendChild(openInHostLink(agent, {compact: true}));
  const {pinBtn, minimize, expand, close} = chatWindowButtons(header, {
    pin: () => togglePin(c, pinBtn), minimize: () => remove(c, false),
    resize: () => resizeCard(c), close: () => remove(c, true),
  }, false);
  const owner = ownConversation(ref, key, H.composerDrafts, H.pendingSends, read => {
    updateStatus(c);
    if (read) saveRead(ref, owner.seen);
  });
  owner.seen = seen ?? (dockBaseline ? (baseline ?? agent.replies?.at(-1) ?? 0) : 0);
  const empty = !owner.seen && !agent.stale && agent.host !== 't3code';
  owner.hasCursor = seen !== null || !dockBaseline || empty || (auto && !owner.seen);
  owner.needsBaseline = !owner.hasCursor && !owner.seen;
  const c = {...match, owner, session: owner, owners: new Map([[key, owner]]), whole, pendingSubject,
    root, header, grip, title, chip, restore, small, pencil, file, alert, chipOpen, chipPin,
    issue, hostOpen, pinBtn, minimize, expand, close, chipClose, auto, decoKey: undefined, unread: false, unreadTopic: false,
    available: true, previous: null};
  c.fits = () => {
    if (cards.get(ref) !== c || !sameTarget(c.agent)) return false;
    const live = resolve(ref, projection(), c.topic?.topicId);
    return live?.key === c.key && live.item?.content_hash === c.item?.content_hash;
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
  if (expansion?.card === c) expansion.title?.dot.classList.remove('chat-activity');
}

export function resetChatActivity() {
  for (const c of cards.values()) {
    c.previous = null;
    stopPulse(c);
  }
}

function updateActivity(c, running) {
  const {agent} = c;
  const dots = [c.small.dot, c.title.dot, expansion?.card === c && expansion.title?.dot].filter(dot => dot?.isConnected);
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
  return expansion?.card === c && shown.includes(expansion) && !expansion.root.classList.contains('review-list');
}

function syncChipOpen(c) {
  const open = c.chip.isConnected && (shown.includes(c) || inReview(c));
  c.chip.classList.toggle('open', open);
  c.restore.setAttribute('aria-expanded', String(open));
}

function updateStatus(c) {
  const {owner, agent, topic, session} = c, owners = [...c.owners.values()];
  const running = c.available && agent.run === 'running';
  if (session.needsBaseline && agent.replies?.length) {
    session.seen = agent.replies.at(-1);
    session.needsBaseline = false;
  }
  const chatUnread = Math.max(session.latest, agent.replies?.at(-1) || 0) > session.seen;
  const unread = topic ? topic.unread : chatUnread;
  const chipUnread = chatUnread || c.unreadTopic;
  const issue = owners.some(o => o.state?.uncertain || o.state?.failed) || c.issueTopic;
  const attention = !!(issue || c.question);
  const pinned = isPinned(c);
  const targetLabel = [agent.name, topic?.title].filter(Boolean).join(' · ');
  c.unread = !!unread;
  updateActivity(c, running);
  syncDecoration(c);
  syncTitle(c.title, c);
  c.small.name.textContent = agent.name;
  const footerRunning = running && !agent.stale && !agent.closed;
  c.small.dot.hidden = !footerRunning;
  if (c.chip.classList.contains('running') !== footerRunning) {
    c.chip.classList.toggle('running', footerRunning);
    if (footerRunning && c.chip.isConnected) keepFooterMoving();
  }
  c.title.topic.textContent = topic?.title || '';
  c.title.topic.hidden = !topic;
  c.whole.hidden = !c.rail && !topic;
  c.whole.setAttribute('aria-label', (c.rail ? 'General chat · ' : 'Session · ') + agent.name);
  c.root.setAttribute('aria-label', targetLabel);
  c.root.classList.toggle('unread', !!unread);
  c.chip.classList.toggle('unread', chipUnread);
  for (const node of [c.root, c.chip]) node.classList.toggle('pinned', pinned);
  syncChipOpen(c);
  syncPin(c.pinBtn, c);
  syncPin(c.chipPin, c);
  if (expansion?.card === c && expansion.pinBtn) {
    syncTitle(expansion.title, c);
    syncPin(expansion.pinBtn, c, expansion.title.target);
    expansion.header.classList.toggle('unread', !!unread);
  }
  for (const b of [c.alert, c.issue]) {
    b.hidden = !attention;
    b.setAttribute('aria-label', (issue ? 'Delivery issue for ' : 'Question from ') + agent.name);
  }
  c.closeBlocked = owners.some(o => o.locked) || !!c.pillCounts?.sending;
  c.close.disabled = false;
  c.chipClose.disabled = c.closeBlocked;
  c.expand.disabled = !c.available && !c.wide;
  syncOpenInHostLink(c.hostOpen, c.available ? agent : null);
  syncOpenInHostLink(c.chipOpen, c.available && !agent.stale ? agent : null);
  c.pencil.hidden = !owners.some(o => o.words) && !c.otherWords && !c.pillCounts?.hasPins;
  c.file.hidden = !owners.some(o => o.media) && !c.otherFiles;
  c.priority = attention || !c.pencil.hidden || c.closeBlocked ? 3 : chipUnread ? 2 : running || topic?.awaited ? 1 : 0;
}

function showIssue(c, fromHeader = false) {
  if (!c.available) return;
  const problem = c.owner.state?.uncertain || c.owner.state?.failed || c.topic?.hasIssue;
  const target = problem ? c.topic : c.issueTopic || c.question;
  expandCard(c, target, fromHeader ? c.issue : c.alert);
}

function resizeCard(c) {
  changeLayout(() => {
    if (!shown.includes(c)) return;
    if (c.wide) return shrinkCard(c, true);
    if (!c.fits()) return syncChatWorkspace();
    rememberSize(c, false);
    if (!expansion || (!expansion.card && !expansion.general) || middle) return expandCard(c);
    // The inbox keeps its selection, rail, and live editor when another window grows.
    adoptRow();
    enlarged.add(c.ref);
    const size = fitOpened(c);
    if (!size.compactReview && !size.large.has(expansion)) return expandCard(c);
    render(size);
    save();
    focusCard(c);
  });
}

function expandCard(c, topic = c.topic, trigger = c.expand, options = {}) {
  if (!c.fits()) { syncChatWorkspace(); return false; }
  H.openFocusStage(topic ? topic.section : 'session', {agentId: c.agent.id, topicId: topic?.topicId, trigger, sessionView: !topic, enlarge: true, ...options});
  return true;
}

// The window and its pin belong to the agent. Each editor, transcript and
// reading position belongs to one exact delivery address, even while hidden.
function selectSubject(c, target) {
  if (!target || target.ref !== c.ref) return false;
  const {topic, key} = target;
  if (c.key === key && c.topic?.topicId === topic?.topicId) {
    // Live renders the task header before the workspace sync. The same
    // conversation can be on a new tab while keeping its editor and draft.
    c.agent = target.agent;
    c.available = true;
    return true;
  }
  if (!c.owners.has(key)) {
    if (ownsDelivery(key)) return false;
    const owner = ownConversation(c.ref, key, H.messageDrafts, H.pendingSends, () => updateStatus(c));
    owner.undo = action => {
      if (cards.get(c.ref) !== c) return;
      clearTimeout(owner.undoTimer);
      owner.undoAction = action;
      if (action) owner.undoTimer = setTimeout(() => owner.undo(null), 15000);
      syncChatWorkspace();
    };
    c.owners.set(key, owner);
  }
  if (suspendedInbox?.card === c) suspendedInbox = null;
  remember(c, expansion?.card === c ? expansion.root : c.root);
  clearEditor(c);
  c.root.querySelector('.fs-chat, .fs-detail')?.remove();
  c.detail = c.version = null;
  Object.assign(c, target, {owner: c.owners.get(key), available: true, pendingSubject: null});
  if (topic) c.root.dataset.topicId = topic.topicId;
  else delete c.root.dataset.topicId;
  return true;
}

function clearEditor(c) {
  c.message?.detach();
  c.message?.box.remove();
  c.message = null;
}

function setWide(c, wide) {
  c.wide = wide;
  c.root.classList.toggle('chat-slot', !wide);
  c.root.classList.toggle('chat-expanded', wide);
  c.root.classList.toggle('focus-stage', wide);
  syncSizeButton(c.expand, wide);
  c.minimize.classList.toggle('review-minimize', wide);
  c.close.classList.toggle('fs-close-btn', wide);
}

function calmActiveFyi(c) {
  if (!c.available || c !== active || !c.root.classList.contains('active') || c.root.inert || app.ui.obfuscate ||
      c.topic?.section !== 'fyi' || !c.topic.card) return;
  H.calmFyis([c.topic.card]);
  if (!c.agent.unseenAcks) c.header.querySelector('.ack-pill')?.classList.remove('unseen');
}

// Both sizes use the same controls. Resizing a slot leaves its editor in place.
function showSubject(c, force = false) {
  const {root, owner, topic, item, agent} = c;
  calmActiveFyi(c);
  const version = JSON.stringify([agent.name, agent.tab, H.sendEnabled(agent), item.content_hash, item.title,
    item.image?.url, item.prevImage?.url,   // an FYI's hash leaves its pictures out
    topic.section, topic.statusLabel, topic.dismissed, topic.decision?.replied_at, topic.decision?.hash, topic.decision?.choice, topic.hasIssue, !!owner.undoAction,
    topic.talk?.replied, topic.talk?.asked, topic.talk?.thread, topic.snoozedUntil]);
  if (!force && c.version === version && c.detail) {
    owner.mount.current?.sync(agent);
    c.message?.sync();
    return;
  }
  const previous = c.detail;
  // Return focus before capturing the view so it follows the rebuilt Snooze button.
  const snooze = H.getSnoozePicker();
  if (snooze && previous?.contains(snooze.trigger)) H.closeSnoozePicker(snooze.picker.contains(document.activeElement));
  if (previous) remember(c);
  const view = previous && H.captureFocusView(root);
  clearEditor(c);
  owner.mount.start();
  const slot = {root, mount: owner.mount, undo: owner.undo, undoAction: owner.undoAction,
    fits: () => cards.get(c.ref) === c && resolve(c.ref, projection(), topic.topicId)?.key === owner.key,
    whole: id => {
      if (c.owner !== owner || !c.fits()) return;
      open(c.ref, c.whole, null);
      c.session.mount.current?.reveal(id);
    },
    redraw: () => {
      if (c.owner === owner && c.topic && shown.includes(c) && c.available) showSubject(c, true);
    }};
  const detail = H.renderTopicDetail(topic, null, slot);
  if (previous) previous.replaceWith(detail);
  else root.appendChild(detail);
  c.detail = detail;
  c.message = slot.message;
  if (c.version !== version) cameUp(root);
  c.version = version;
  owner.mount.settle();
  if (view) H.restoreFocusView(root, view);
  restoreAnchor(c);
  showWait(root);
}

function claimThread(c) {
  const {agent, topic, owner} = c;
  return mountTalk(agent, topic.talk?.thread || topic.cardKey, {topicId: topic.topicId, whole: id => {
    if (expandCard(c)) H.openChat(agent.id, id);
  }}, owner.mount);
}

function saveReading(event) {
  if (event.persisted || !restored || app.ui.obfuscate || !cards.size) return;
  const positions = {...reading.positions};
  let focus;
  for (const w of shown) {
    const c = w.card || w;
    if (!c.owner) continue;
    remember(c, w.root);
    if (w.root.contains(document.activeElement) && document.activeElement.matches('.chat-in, .fs-followup-in')) focus = c.key;
  }
  for (const c of cards.values()) for (const {key, anchor} of c.owners.values()) {
    if (anchor) positions[key] = anchor;
  }
  store('session', READING, {positions, focus});
}

function remember(c, root = c.root) {
  const log = cardScroller(root.querySelector('.chat-log, .fs-scroll'));
  if (!log?.clientHeight) return;
  const top = log.getBoundingClientRect().top;
  const first = [...log.querySelectorAll('.chat-msg')].find(row => row.getBoundingClientRect().bottom > top);
  const field = root.querySelector('.fs-followup-in, .chat-in');
  const caret = field && [field.selectionStart, field.selectionEnd, field.selectionDirection];
  const owner = c.owner || c;
  if (!first && owner.anchor?.first) return;
  const near = nearConversationEnd(log);
  const end = log.matches('.chat-log')
    ? (owner.mount.current?.atEnd?.() ?? near)
    : (near && (log.scrollTop > 0 || !!log.querySelector('.fs-talk:not([hidden])')));
  owner.anchor = {caret, top: log.scrollTop, end,
    first: first?.dataset.messageId, offset: first && first.getBoundingClientRect().top - top};
}

function showCard(c, reentered = false) {
  const {root, agent, owner} = c;
  if (!c.available) {
    if (c.unavailable && c.unavailableFiles === owner.state?.attachments) return;
    c.unavailable?.remove();
    c.unavailableFiles = owner.state?.attachments;
    remember(c);
    clearEditor(c);
    owner.mount.release();
    c.detail?.remove();
    c.detail = c.version = null;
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
  if (c.topic) showSubject(c);
  else {
    const pane = mountChat(agent, owner.mount);
    if (pane.node.parentNode !== root) {
      root.appendChild(pane.node);
      pane.shown();
    } else if (reentered) {
      pane.shown();
    }
  }
  restoreAnchor(c);
}

function restoreAnchor(c, root = c.root) {
  const owner = c.owner || c;
  if (!owner.anchor && reading.positions?.[owner.key]) {
    owner.anchor = reading.positions[owner.key];
    delete reading.positions[owner.key];
  }
  if (!owner.anchor) return;
  const log = cardScroller(root.querySelector('.chat-log, .fs-scroll'));
  if (!log?.clientHeight) return;   // Keep the anchor until the conversation is available again.
  const {caret, end, first, offset, top} = owner.anchor;
  if (caret) root.querySelector('.fs-followup-in, .chat-in')?.setSelectionRange(...caret);
  owner.waitForLog?.disconnect();
  owner.waitForLog = null;
  if (first && !log.querySelector('.chat-msg')) {
    // After a reload the editor is ready before its messages arrive.
    const observer = owner.waitForLog = new MutationObserver(() => {
      if (!log.querySelector('.chat-msg')) return;
      observer.disconnect();
      if (owner === c.owner && root.contains(log)) restoreAnchor(c, root);
    });
    observer.observe(log, {childList: true, subtree: true});
    return;
  }
  if (first) owner.mount?.current?.unfoldTo?.(first);
  const row = first && log.querySelector(`[data-message-id="${CSS.escape(first)}"]`);
  if (end) {
    if (owner.mount.current?.toBottom) owner.mount.current.toBottom();
    else log.scrollTop = log.scrollHeight;
  } else if (row && offset < log.clientHeight) {
    log.scrollTop += row.getBoundingClientRect().top - log.getBoundingClientRect().top - offset;
    owner.mount.current?.syncScroll?.();
  } else if (first && !row && log.querySelector('.chat-older:not([hidden])')) {
    void owner.mount.current.reveal(first, offset);
  } else {
    log.scrollTop = top;
    owner.mount.current?.syncScroll?.();
  }
  owner.anchor = null;
}

function dispose(c) {
  stopPulse(c);
  clearEditor(c);
  for (const owner of c.owners.values()) {
    clearTimeout(owner.undoTimer);
    owner.waitForLog?.disconnect();
    owner.dispose();
  }
  c.root.remove();
  c.chip.remove();
  cards.delete(c.ref);
}

// Only automatic folding gives priority to a problem or a pin. Ties go left first.
function displaced(list) {
  return list.slice().sort((a, b) => a.priority - b.priority || Number(isPinned(a)) - Number(isPinned(b)))[0];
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

function projectedRow(size) {
  if (size.covered) return [];
  if (middle) return [middle];
  if (size.row) return size.row;
  return capacityRow(size);
}

function capacityRow(size, review = null, keep = null) {
  if (review && !size.capacity) return [review];
  const row = order.slice();
  const cost = c => chatWidth(size, c, false) + size.gap;
  let used = row.reduce((sum, c) => sum + cost(c), -size.gap);
  while (row.length && (row.length > size.capacity || used > size.room - size.minStage)) {
    if (row.length === 1 && (review || keep)) break;
    const hidden = row.filter(c => !shown.includes(c) && !(c === review?.card && shown.includes(review)));
    const remove = keep ? row[row[0] === keep ? 1 : 0] : displaced(hidden.length ? hidden : row);
    used -= cost(remove);
    row.splice(row.indexOf(remove), 1);
  }
  return review ? row.map(c => c === review.card ? review : c) : row;
}

function adoptRow() {
  suspendedInbox = null;
  order = shown.map(w => w === expansion ? w.card : w).filter(Boolean);
  for (const c of cards.values()) if (!order.includes(c) || (c !== expansion?.card && !c.wide)) {
    enlarged.delete(c.ref);
  }
}

// Commit the fitted sizes only on explicit opening or enlargement.
function fitOpened(w, newChat = false) {
  const size = geometry(true, w, newChat);
  if (!size.large) return size;
  // An explicit opening can displace a window even when all would fit at
  // compact size. Save that displacement so Live cannot evict the new one
  // when it lays out the row again without a protected target.
  const placed = new Set(size.row.map(item => item === expansion ? item.card : item));
  for (const other of order) {
    if (other.agent.id === expansion?.unboundAgent) continue;
    if (!size.large.has(other === expansion?.card ? expansion : other)) {
      enlarged.delete(other.ref);
    }
  }
  if (!middle && !size.covered && (w !== expansion || expansion.card)) {
    order = order.filter(c => placed.has(c) || c.agent.id === expansion?.unboundAgent);
  }
  return size;
}

function placeInRow(c, limit) {
  // The row is anchored on the right. Every new window uses the free left edge,
  // replacing just the leftmost window when every slot is occupied.
  expansion?.rightPeers?.delete(c.ref);
  const others = order.filter(other => other !== c);
  const displaced = others.splice(0, Math.max(0, others.length + 1 - limit));
  order = [c, ...others];
  for (const other of displaced) {
    enlarged.delete(other.ref);
  }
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
  c.hasInbox = !!summary;
  c.pillCounts = summary || {};
  // A restored draft may belong to a subject not visited yet. For a live
  // editor the controller has newer information than the last inbox snapshot.
  const others = summary?.drafts?.filter(t => verified(c.agent, t) && !c.owners.has(H.messageKey(H.threadItem(t, c.agent))));
  c.otherWords = others?.some(t => t.hasDraft);
  c.otherFiles = others?.some(t => t.hasAttachment || t.preparingAttachment);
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

// The tab that lists a conversation, also while it is settled or snoozed.
function topicTab(topic) {
  if (topic?.section === 'snoozed') return topic.snoozedConversation ? 'backlog' : 'now';
  return ['settled', 'backlogContext'].includes(topic?.section) ? 'backlog' : topic?.section;
}

// A small window keeps the same shortcuts. Only the open list needs the full inbox.
function syncChatRail(c) {
  const visible = hasSidebar(c);
  if (!visible && !c.rail) return;
  if (!c.rail) {
    const toggle = c.listToggle = button('chat-list-toggle', '', 'Expand list', () => changeLayout(() => {
      if (!toggle.isConnected || !c.available || parked || !shown.includes(c) || app.ui.obfuscate) return;
      expandCard(c, c.topic, toggle, {list: true});
    }));
    toggle.setAttribute('aria-expanded', 'false');
    toggle.append(windowIcon('sidebar'));
    c.header.prepend(toggle);
    const rail = c.rail = el('nav', 'chat-side-nav');
    rail.setAttribute('aria-label', 'Conversations');
    c.header.after(rail);
    c.whole.replaceChildren(chatIcon(true));
    rail.append(c.whole);
    for (const [id, label, icon] of [['now', 'Now', bellIcon], ['backlog', 'Backlog', backlogIcon],
      ['fyi', 'FYI', infoIcon]]) {
      const btn = button('chat-side-section', '', label, () => {
        if (!c.available || !shown.includes(c) || parked || !c.fits()) return;
        H.openFocusStage(id, {agentId: c.agent.id, trigger: btn, section: id, enlarge: true, list: true});
      });
      btn.dataset.section = id;
      btn.dataset.label = label;
      btn.append(tabPill(icon()));
      rail.append(btn);
    }
  }
  c.listToggle.hidden = c.rail.hidden = !visible;
  if (!visible) return;
  c.whole.hidden = false;
  c.whole.setAttribute('aria-current', c.topic ? 'false' : 'page');
  const counts = c.pillCounts || {};
  for (const btn of c.rail.querySelectorAll('[data-section]')) {
    const id = btn.dataset.section, count = counts[id] || 0;
    const unread = !!({now: counts.unreadNow, backlog: counts.unreadBacklog})[id];
    btn.disabled = !count && id !== 'backlog';
    btn.setAttribute('aria-current', topicTab(c.topic) === id ? 'page' : 'false');
    btn.setAttribute('aria-label', btn.dataset.label + ' ' + count + (unread ? ', unread' : ''));
    const number = btn.querySelector('.fs-tab-cnt');
    if (number.textContent !== String(count)) number.textContent = count;
    number.classList.toggle('urgent', id === 'now' && count > 0);
    number.classList.toggle('prio-high', id === 'backlog' && !!counts.backlogCue);
    number.classList.toggle('unseen', id === 'fyi' && !!c.agent.unseenAcks);
  }
}

// Never replace an unchanged button under a pointer or a keyboard user. The tray has no pills.
function syncPills(c) {
  if (INBOX_IN_CHAT) return syncChatRail(c);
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
    const key = ['now-chip', 'backlog-chip', 'ack-pill'].find(cls => focused.classList.contains(cls));
    const fallback = c.expand.disabled ? c.root : c.expand;
    (c.header.querySelector('.' + key) || fallback).focus({preventScroll: true});
  }
}

function arrangeSlots() {
  const nodes = shown.map(w => w.root);
  // Keep the singleton inbox available to Live even under Table or behind a centered chat.
  if (expansion && !shown.includes(expansion)) nodes.push(expansion.root);
  arrange(slots, nodes);
  shown.forEach((w, index) => {
    w.root.dataset.slot = index + 1;
    w.root.classList.toggle('active', w === active && !expansion?.root.hasAttribute('data-review-active'));
  });
}

function render(size = geometry(true), {sync = false, transferring = false} = {}) {
  if (parked || !app.model || showingJourneys() || (app.ui.obfuscate && !expansion)) return;
  const {capacity} = size;
  // A local draft or an explicitly contracted chat can stand alone on a narrow screen.
  const fits = capacity && (!active || chatWidth(size, active, false) <= size.room - size.minStage);
  if (!expansion && fits) for (const c of order) c.compact = false;
  const local = !middle && !expansion && !fits && !app.ui.tableOpen && active && (!active.available || active.compact) && order.includes(active);
  if (local) {
    const room = $('workspace').clientWidth - size.right - size.gap * 2;
    size.card = chatWidth(size, active, false);
    size.coversMap = room - size.card < Math.ceil(256 * uiScale());
  }
  if (expansion?.card && !middle && !size.covered && !size.compactReview && !size.large?.has(expansion)) {
    // A Live redraw can get here before the resize frame. Let Focus finish
    // installing its controls before returning the host to the map.
    if (transferring) { requestLayout(); return; }
    // The rail's agent is the leftmost to step down. Release its host before
    // remounting the same conversation in the row. Preserve the requested size.
    const c = expansion.card, editing = expansion.root.contains(document.activeElement);
    remember(c, expansion.root);
    suspendedInbox = {card: c, slim: expansion.slim, origin: H.suspendInbox()};
    expansion.card = null;
    H.closePopover(false);
    if (editing && shown.includes(c)) focusCard(c);
    return;
  }
  if (suspendedInbox && !middle && !size.covered && size.large?.has(suspendedInbox.card) &&
      $('bar-popup').hidden && !$('task-lightbox').open && suspendedInbox.card.available) {
    const {card: c, slim, origin} = suspendedInbox, focus = c.root.contains(document.activeElement);
    suspendedInbox = null;
    const opened = expandCard(c, c.topic, c.restore, {restoring: true, resume: {...origin, slim, focus}});
    if (opened && focus && !expansion.root.contains(document.activeElement)) focusReview();
    return;
  }
  const visible = local ? [active] : projectedRow(size), chips = orderDock(dock);
  const before = shown;
  // Adding a neighbour can rewrap a chat that never left the row.
  const isWide = c => !!size.large?.has(c);
  const resized = visible.filter(c => c !== expansion && !!c.wide !== isWide(c));
  const reflow = before.filter(w => visible.includes(w) && (w === expansion
    ? !transferring && w.card && (w.root.offsetWidth !== size.pane ||
      w.root.style.getPropertyValue('--review-rail') !== size.rail + 'px')
    : resized.includes(w) || w.root.offsetWidth !== Math.round(chatWidth(size, w, isWide(w)))));
  for (const c of before) if (c.owner && c !== expansion?.card && !visible.includes(c)) remember(c);
  for (const w of reflow) remember(w.card || w, w.root);
  const editing = resized.find(c => c.root.contains(document.activeElement));
  for (const c of resized) setWide(c, isWide(c));
  syncOverlay(size, visible, chips.length);
  for (const w of reflow) if (!resized.includes(w)) restoreAnchor(w.card || w, w.root);
  // Continuous splitter motion usually changes only the card width and right offset.
  if (!sync && !resized.length && visible.length === before.length && visible.every((c, i) => c === before[i]) &&
      chips.length === folded.length && chips.every((c, i) => c === folded[i])) return;
  shown = visible;
  folded = chips;
  arrangeSlots();
  arrange(tray, folded.map(c => c.chip));
  if (tray.querySelector('.chat-chip.running')) keepFooterMoving();
  for (const c of folded) syncChipOpen(c);
  for (const c of shown) {
    if (c === expansion || (!sync && before.includes(c) && !resized.includes(c))) continue;
    syncPills(c);
    showCard(c, !before.includes(c) || resized.includes(c));
    updateStatus(c);
  }
  if (editing && document.activeElement === document.body) focusCard(editing);
  if (!transferring) syncReaders();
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
    const target = resolve(c.ref, proj, c.topic?.topicId);
    c.available = target?.key === c.key;
    if (c.available) Object.assign(c, target);
    else if (c !== expansion?.card && (c.wide || c.topic?.section === 'fyi') && c.topic && !hasUnsent(c) && !proj.allByTopic.has(c.topic.topicId)) {
      // An acknowledged FYI can disappear without leaving a thread.
      selectSubject(c, resolve(c.ref, proj));
    }
    syncCardTopics(c, topics);
    if (c.topic?.section !== 'settled') c.owner.undoAction = null;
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
    render(geometry(true), {sync: true});
    restorePrunedFocus(refocus);
  }
  if (layoutChanged) save();
}

function activate(c) {
  if (parked || !shown.includes(c)) return;
  c.usedAt = ++useSeq;
  if (active === c && last === c && !expansion?.root.hasAttribute('data-review-active')) return;
  expansion?.root.removeAttribute('data-review-active');
  active = last = c;
  for (const other of shown) other.root.classList.toggle('active', other === c);
  calmActiveFyi(c);
  syncReaders();
  save();
}

function visibleIn(root, selector) {
  return [...root.querySelectorAll(selector)].find(node => node.getClientRects().length);
}

function visibleComposer(root) {
  return visibleIn(root, 'textarea:not([disabled], [readonly])') ||
    visibleIn(root, ':is(.chat-in, .fs-followup-in:not(.fs-kept)):not([disabled])');
}

function focusCard(c) {
  activate(c);
  const target = visibleComposer(c.root) || c.root.querySelector('.chat-log, .fs-card[tabindex], .fs-scroll') || c.root;
  target.focus({preventScroll: true});
}

export function deferChatChange(run) {
  if (!composing && pointer === null) return false;
  deferred = run;
  return true;
}

// Only a newly visible chat fades in. Existing conversations stay opaque.
let moving = false;
const moves = new Set();
export function stopMoves() {
  for (const fade of moves) fade.cancel();
  moves.clear();
}

export function moveWindows(run) {
  if (moving || drag || expansion?.round || !restored || document.hidden || !$('bar-popup').hidden ||
      reducedMotion.matches || !Element.prototype.animate || $('split-resizer').classList.contains('dragging')) return run();
  stopMoves();
  const before = new Set(shown.map(w => w.card || w));
  moving = true;
  try { run(); } finally { moving = false; }
  if (expansion?.round) return;
  for (const w of shown) {
    if (before.has(w.card || w)) continue;
    const fade = w.root.animate({opacity: [0.72, 1]}, {duration: 100, easing: 'ease-out'});
    moves.add(fade);
    fade.onfinish = fade.oncancel = () => moves.delete(fade);
  }
}

function changeLayout(run) {
  if (!deferChatChange(() => moveWindows(run))) moveWindows(run);
}

function swap(c, other) {
  if (!other || other === c || parked || app.ui.tableOpen || !shown.includes(c) || !shown.includes(other)) return;
  if ((other === expansion || c === expansion) && !expansion.card) return;
  const i = shown.indexOf(c), j = shown.indexOf(other);
  const focused = document.activeElement === c.grip;
  [shown[i], shown[j]] = [other, c];
  // A manual edit adopts the narrow layout, including any temporary chips.
  adoptRow();
  // Swapping the outer cards with insertBefore detaches the middle card too.
  const reflow = slots.moveBefore ? [] : shown.filter(w => w !== expansion || w.card);
  for (const w of reflow) remember(w.card || w, w.root);
  arrangeSlots();
  for (const w of reflow) restoreAnchor(w.card || w, w.root);
  if (focused && document.activeElement !== c.grip) c.grip.focus({preventScroll: true});
  save();
  syncReaders();
}

function togglePin(c, trigger, target = null) {
  changeLayout(() => {
    if (parked || !pinsAllowed() || cards.get(c.ref) !== c) return;
    if (target && (!trigger.isConnected || expansion?.pinBtn !== trigger || expansion.card !== c ||
        !c.available || !sameTarget(target))) return;
    const focused = document.activeElement === trigger;
    pinnedRefs = readPins();
    pinsLoaded = true;
    if (pinnedRefs.has(c.ref)) {
      pinnedRefs.delete(c.ref);
    } else {
      if (!sessionRef(c.ref)) return;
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

function remove(c, close, {focus = true, fromChip = false, fromEscape = false} = {}) {
  changeLayout(() => {
    if (parked || cards.get(c.ref) !== c) return;
    const large = expansion?.card === c;
    if (close && c.closeBlocked) {
      if (fromChip) return;
      close = false;
    }
    if ((!fromChip && isPinned(c)) || (INBOX_IN_CHAT && hasUnsent(c))) close = false;
    const index = shown.indexOf(large ? expansion : c);
    if (large) remember(c, expansion.root);
    // Explicitly removing a visible chat also commits any automatic folding.
    if (!middle && index >= 0 && !large && !c.compact) adoptRow();
    if (middle === (large ? expansion : c)) middle = null;
    order = order.filter(other => other !== c);
    enlarged.delete(c.ref);
    if (suspendedInbox?.card === c) suspendedInbox = null;
    if (last === c) last = null;
    if (active === c) active = null;
    if (close) {
      pinnedRefs = readPins();
      pinsLoaded = true;
      if (pinnedRefs.delete(c.ref)) savePins();
      if (app.ui.autoDock && c.agent?.run === 'running') autoDismissed.add(c.ref);
      dock = dock.filter(other => other !== c);
      dispose(c);
    }
    if (large) {
      expansion.card = null;
      H.closePopover(close && focus);
    } else render();
    save();
    if (!focus) return;
    if (!close) c.restore.focus({preventScroll: true});
    else if (!large) {
      const next = fromEscape ? escapeTarget() : (shown[index] || shown.at(-1));
      if (next && next === expansion) focusReview();
      else (next?.root || dock[0]?.restore)?.focus({preventScroll: true});
    }
  });
}

function shrinkCard(c, focus) {
  rememberSize(c, true);
  const review = c === expansion?.card;
  if (review) remember(c, expansion.root);
  enlarged.delete(c.ref);
  middle = null;
  c.compact = true;
  const size = geometry();
  if (size.capacity) order = capacityRow(size, null, c);
  if (focus || !size.capacity) active = last = c;
  if (review) H.closePopover(false);
  else render();
  c.usedAt = ++useSeq;
  if (focus) focusCard(c);
  save();
}

// Target the focused window, else the active one, else the most recently opened/used (LIFO).
function escapeTarget() {
  const visible = shown.filter(w => !w.root.inert && !w.root.hidden);
  if (!visible.length) return null;
  const focused = document.activeElement;
  if (focused && focused !== document.body) {
    const hit = visible.find(w => w.root.contains(focused));
    if (hit) return hit;
  }
  if (expansion && visible.includes(expansion) && expansion.root.hasAttribute('data-review-active')) return expansion;
  if (active && visible.includes(active) && active.root.classList.contains('active')) return active;
  let best = visible.at(-1);
  for (const w of visible) {
    if ((w.usedAt || 0) > (best.usedAt || 0)) best = w;
  }
  return best;
}

export function reviewOwnsEscape() {
  if (!expansion || expansion.root.hidden || expansion.root.inert) return false;
  const target = escapeTarget();
  return !target || target === expansion;
}

// Escape and empty map clicks close one chat, protecting pins and pending work just like Close.
export function stepChatsDown({restoreFocus = false, fromMap = false} = {}) {
  const target = escapeTarget();
  if (!target) return false;
  if (fromMap && target === expansion && H.leaveReviewLayer?.()) return true;
  changeLayout(() => {
    if (escapeTarget() !== target) return;
    const focus = target.root.contains(document.activeElement);
    if (target === expansion && !expansion.card) {
      H.closePopover(focus || (restoreFocus && document.activeElement === document.body));
      return;
    }
    const c = target === expansion ? target.card : target;
    remove(c, true, {focus, fromEscape: true});
  });
  return true;
}

function takeCard(target) {
  const {ref, agent} = target;
  const key = H.composerKey(agent);
  const seen = store('local', STORAGE)?.seen?.[ref];
  const c = cards.get(ref) || (!ownsDelivery(key) && createCard({ref, agent, key}, Number.isFinite(seen) ? {seen} : {}));
  if (!c || !selectSubject(c, target)) return null;
  autoDismissed.delete(c.ref);
  c.auto = false;
  if (!dock.includes(c)) dock = orderDock([...dock, c]);
  return c;
}

function chooseSession(c) {
  if (!c?.pendingSubject) return;
  c.pendingSubject = null;
  save();
}

// No subject argument means resume the footer's last view. Null means Session.
function open(ref, trigger = null, subject) {
  changeLayout(() => {
    const proj = projection(), existing = cards.get(ref);
    const target = resolve(ref, proj, subject === undefined ? existing?.topic?.topicId : subject);
    if (!target && (!existing || subject)) return;
    if (subject === null) chooseSession(existing);
    const reading = !!middle;
    middle = null;
    if (app.ui.tableOpen) H.toggleTable(false);
    H.hideTip();
    H.closeSearchResults();
    const {agent, topic} = target || existing;
    if (reading) render();
    if (existing && existing === expansion?.card) {
      showReviewList(false);
      if (subject === null && existing.topic) H.openChat(agent.id);
      else if (subject && subject !== existing.topic?.topicId) H.selectTopic(subject, {resetDetailScroll: true, scrollRow: true});
      else focusReview();
      return;
    }
    const capacity = geometry().capacity || (target ? 0 : 1);
    if (!capacity && !shown.includes(existing)) {
      H.openFocusStage(topic ? topic.section : 'session', {agentId: agent.id, topicId: topic?.topicId, sessionView: !topic, trigger, enlarge: true});
      return;
    }
    const c = takeCard(target || existing);
    if (!c) return;
    const large = expansion?.card;
    const keepGeneral = !!(expansion?.general && c.agent.id !== expansion.unboundAgent);
    let size = null;
    if (!shown.includes(c)) {
      adoptRow();
      placeInRow(c, capacity);
      if (target && INBOX_IN_CHAT && !compactChats().has(c.ref)) enlarged.add(c.ref);
      else enlarged.delete(c.ref);
      syncCardTopics(c, topicsForChats(proj, app.model.allById));
      size = fitOpened(c, true);
    }
    active = last = c;
    c.usedAt = ++useSeq;
    if (parked && target) {
      if (topic) claimThread(c);
      else mountChat(agent, c.owner.mount);
      if ($('popover').contains(c.owner.mount.current?.node)) remember(c, $('popover'));
    }
    const keeps = (keepGeneral && (size || geometry(true, c)).large?.has(expansion)) ||
      (large && order.includes(large) && (expansion.inPlace || enlarged.has(large.ref)));
    if (!$('popover').hidden && !keeps) {
      if (large) remember(large, expansion.root);
      H.closePopover(false);
    }
    syncChatWorkspace(proj);
    // A link can open its neighbour while keyboard focus is still on the rail.
    if (trigger?.closest('#popover .fs-detail, #popover .fs-session-wrap')) showReviewList(false);
    save();
    focusCard(c);
  });
}

export function openSession(id, trigger = null) {
  const agent = app.model?.allById.get(id);
  if (!verified(agent) || !H.sendEnabled(agent)) return false;
  if (H.keepsFocus()) H.openChat(id);
  else open(destination(agent), trigger, null);
  return true;
}

// Map targets reuse an agent's visible window, whatever its size. An agent
// without a current topic can still have an open Session with a draft.
export function openExistingSubject(topic, trigger, agentId) {
  const agent = app.model.allById.get(topic?.agentId || agentId);
  if (!verified(agent, topic)) return false;
  const ref = destination(agent), c = cards.get(ref);
  const ownsSidebar = c && expansion?.inPlace && expansion.card === c && shown.includes(expansion);
  if (!c || !(shown.includes(c) || ownsSidebar || (!topic && inReview(c)))) {
    if (!agentId || !compactChats().has(ref) || !resolve(ref, projection(), topic?.topicId)) return false;
  }
  open(ref, trigger, topic?.topicId ?? null);
  return true;
}

export function reviewWindowButtons(head, tools, {session, topic, round = false, general = false, title = null} = {}) {
  const agent = session || (topic && app.model.allById.get(topic.agentId));
  const ref = expansion ? expansion.card?.ref : !topic?.dismissed && verified(agent, topic) && destination(agent);
  const onClose = () => changeLayout(() => {
    if (!head.isConnected) return;
    if (expansion?.card && !round) remove(expansion.card, true);
    else H.closePopover(true);
  });
  if (expansion) expansion.header = expansion.grip = expansion.pinBtn = expansion.title = null;
  const card = expansion?.card;
  if (card && title && !round && !general) {
    expansion.header = head;
    expansion.title = title;
    head.classList.add('agent-window-head');
    head.classList.toggle('unread', card.unread);
    const grip = expansion.grip = chatGrip();
    grip.dataset.fsCtrl = 'move';
    head.querySelector('.fs-window-end').prepend(grip);
    decorateTitle(expansion, card.agent.id);
    tools.className = 'fs-window-tools chat-window-actions';
    const {pinBtn, minimize, expand, close} = chatWindowButtons(tools, {
      pin: () => togglePin(card, pinBtn, title.target),
      minimize: () => transfer(true), resize: () => transfer(false), close: onClose,
    }, !expansion.root.classList.contains('review-small'));
    expansion.pinBtn = pinBtn;
    syncPin(pinBtn, card, title.target);
    pinBtn.dataset.fsCtrl = 'pin';
    minimize.dataset.fsCtrl = 'minimize';
    minimize.classList.add('review-minimize');
    expand.dataset.fsCtrl = 'pop-out';
    expand.classList.add('chat-pop-out');
    close.dataset.fsCtrl = 'close';
    close.classList.add('fs-close-btn');
    return;
  }
  const close = button('fs-close-btn', '✕', 'Close', onClose);
  close.dataset.fsCtrl = 'close';
  if (round || general) { tools.append(close); return; }
  function transfer(minimize) {
    changeLayout(() => {
      if (!head.isConnected || !ref || !sameTarget(agent) || app.ui.obfuscate) return;
      if (!expansion) return open(ref, head, topic?.topicId || null);
      if (expansion.card?.ref !== ref || !expansion.card.fits()) return;
      if (minimize) remove(expansion.card, false);
      else if (expansion.root.classList.contains('review-small')) {
        const c = expansion.card;
        rememberSize(c, false);
        enlarged.add(c.ref);
        expansion.inPlace = false;
        render(fitOpened(expansion));
        save();
      } else shrinkCard(expansion.card, true);
    });
  }
  const minimize = button('review-minimize', '–', 'Minimize', () => transfer(true));
  minimize.dataset.fsCtrl = 'minimize';
  minimize.disabled = !ref;
  const compact = button('', '', '', () => transfer(false));
  syncSizeButton(compact, !expansion?.root.classList.contains('review-small'));
  compact.classList.toggle('chat-pop-out', !!ref);
  compact.dataset.fsCtrl = 'pop-out';
  compact.disabled = !ref || (!INBOX_IN_CHAT && !geometry().capacity);
  if (INBOX_IN_CHAT) tools.append(minimize);
  tools.append(compact, close);
}

// The same mounted panel serves all inbox routes. Borrow it for the workspace while expanded,
// then return the empty host to the map menus. Never persist a projection of the reduced space.
export function beginReview(root, trigger, preferList = false, restoring = false, slim, restoreDrawer = false) {
  if (!INBOX_IN_CHAT) { parkChats(true); return; }
  suspendedInbox = null;
  if (geometry().covered) collapseRoadmapDrawer();
  cancelChatDrag();
  const sidebar = trigger?.matches?.('.chat-list-toggle');
  const centered = sidebar && middle?.root.contains(trigger);
  if (middle && !centered) { middle = null; render(); }
  if (!restoring && !sidebar && !expansion && shown.length && geometry().capacity) adoptRow();
  if (!expansion) {
    expansion = {root, home: root.nextElementSibling, card: null, round: false, slim: slim ?? store('local', FOLDED_STORAGE) === true};
    root.classList.add('chat-expanded');
  }
  if (centered) middle = expansion;
  expansion.inPlace = !!sidebar || restoreDrawer;
  if (restoreDrawer) expansion.slim = !preferList;
  expansion.opening = restoring ? 'restore' : !trigger || !root.contains(trigger);
  // A map counter opens the whole list for this visit, without changing the chat preference.
  if (trigger?.closest?.('#bar-tiers, .chat-side-nav, .chat-list-toggle')) expansion.slim = false;
  expansion.preferList = preferList;
  // Until the topic is bound, the row can count its chat twice. An overlay
  // here must not prevent the real target from claiming its own window.
  const initial = preferList && geometry(true);
  expansion.list = preferList && initial.single && !initial.overlay;
  if (!restoring) activateReview();
}

function activateReview() {
  if (!expansion) return;
  expansion.usedAt = ++useSeq;
  if (expansion.card) expansion.card.usedAt = expansion.usedAt;
  if (expansion.root.hasAttribute('data-review-active')) return;
  expansion.root.setAttribute('data-review-active', '');
  for (const c of shown) c.root.classList.remove('active');
  syncReaders();
}

export function presentReview({session, topic, round = false, unboundAgent, general = false} = {}) {
  if (!expansion) return;
  if (round) stopMoves();
  const {card: previous, opening, root} = expansion, owner = previous?.owner;
  const startingRound = round && !expansion.round;
  const agent = session || (topic && app.model.allById.get(topic.agentId));
  const allowed = !topic?.dismissed || (topic.section !== 'settled' && topic.talk);
  const target = !round && !general && (!expansion.list || previous || expansion.inPlace) && allowed && verified(agent, topic) &&
    resolve(destination(agent), projection(), topic?.topicId);
  const c = target ? takeCard(target) : null;
  expansion.opening = false;
  expansion.unboundAgent = c ? null : agent?.id || unboundAgent;
  if (c) expansion.rightPeers = null;
  else if (!expansion.rightPeers || expansion.general !== general) {
    // Reuse the selected agent's slot when its chat is already open.
    // Otherwise open at the left edge like any new conversation.
    const borrowed = order.findIndex(w => w.agent.id === expansion.unboundAgent);
    expansion.rightPeers = new Set(order.slice(borrowed + 1).map(w => w.ref));
  }
  expansion.general = general;
  expansion.round = round;
  const changed = opening || c !== previous || owner !== c?.owner;
  if (changed) {
    if (previous && previous !== c) remember(previous, root);
    if (!opening && c && previous && c !== previous && order.includes(previous) && !enlarged.has(c.ref)) {
      // The inbox list changes the owner of this place. The old agent stays
      // in the footer and the incoming agent gives up its other place, if any.
      order = order.filter(other => other !== c);
      enlarged.delete(previous.ref);
      order[order.indexOf(previous)] = c;
    } else if (c && (!order.includes(c) || (opening === true && c !== previous && !shown.includes(c)))) {
      placeInRow(c, Math.max(1, geometry().capacity));
    }
    if (previous !== c) {
      expansion.header = expansion.grip = expansion.pinBtn = expansion.title = null;
    }
    expansion.card = c;
    if (opening === true || (opening !== 'restore' && (expansion.root.hasAttribute('data-review-active') || expansion.root.contains(document.activeElement)))) {
      expansion.usedAt = ++useSeq;
      if (c) c.usedAt = expansion.usedAt;
    }
    if (c) {
      if (!expansion.inPlace) enlarged.add(c.ref);
      root.dataset.agentId = c.agent.id;
      if (shown.includes(c)) remember(c);
      clearEditor(c);
      c.version = null;
      // Keep a claim on the shared transcript when Focus releases it for another subject.
      if (c.topic) claimThread(c);
      else mountChat(c.agent, c.owner.mount);
      updateStatus(c);
    } else {
      delete root.dataset.agentId;
      if (previous) {
        if (!general) {
          enlarged.delete(previous.ref);
        }
        clearEditor(previous);
        previous.version = null;
      }
    }
    if (previous && previous !== c) syncChipOpen(previous);
  }
  if (expansion.unboundAgent) {
    for (const other of order) {
      if (other.agent.id !== expansion.unboundAgent) continue;
      clearEditor(other);
      other.version = null;
    }
  }
  const size = !expansion.inPlace && (c || general) && changed && opening !== 'restore' ? fitOpened(expansion) : geometry(true);
  if (opening && expansion.preferList && size.single && !root.classList.contains('review-empty')) expansion.list = true;
  if (changed) save();
  render(size, {transferring: true, sync: changed});
  // A round may borrow any card's transcript and delivery. Reconnect its
  // original editor to the current state when the row is shown again.
  if (startingRound) for (const other of order) {
    if (!other.topic) continue;
    clearEditor(other);
    other.version = null;
  }
  queueMicrotask(() => {
    if (c && expansion?.card === c) restoreAnchor(c, root);
    syncReaders();
  });
}

function syncSidebarButton(toggle) {
  const folded = expansion.root.matches('.review-folded, .review-drawer:not(.review-list)');
  toggle.setAttribute('aria-expanded', String(!folded));
  toggle.setAttribute('aria-label', folded ? 'Expand list' : 'Collapse list');
}

function foldReviewList(slim) {
  stopMoves();
  expansion.slim = slim;
  store('local', FOLDED_STORAGE, slim || null);
  render();
  syncReaders();
}

// The general chat takes the window. Its lists wait beside it, folded.
export function setWholeChat(on) {
  if (!expansion || !!expansion.whole === on) return;
  expansion.whole = on;
  if (expansion.opening) return;   // presentReview draws it with its conversation
  render();
  syncReaders();
}

export function unfoldReviewList() {
  if (expansion?.root.matches('.single-pane:not(.review-list, .review-empty, .next)')) {
    showReviewList(true);
    return true;
  }
  if (!expansion?.root.classList.contains('review-folded')) return false;
  foldReviewList(false);
  return true;
}

function syncSizeButton(button, wide) {
  if (button.classList.contains(wide ? 'review-compact' : 'chat-expand')) return;
  button.classList.toggle('review-compact', wide);
  button.classList.toggle('chat-expand', !wide);
  button.setAttribute('aria-label', wide ? 'Return to floating chat' : 'Enlarge');
  button.replaceChildren(windowIcon(wide ? 'compact' : 'expanded'));
}

function windowIcon(kind) {
  const icon = svg('svg', {viewBox: '0 0 18 18', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true'});
  const width = kind === 'compact' ? 8.5 : 14.5;
  icon.append(svg('rect', {x: 9 - width / 2, y: 2.75, width, height: 12.5, rx: 2.4}));
  if (kind === 'sidebar') icon.append(svg('path', {d: 'M6.5 3v12'}));
  return icon;
}

export function reviewSidebarButton() {
  const toggle = button('review-sidebar', '', '', () => {
    const toggleList = () => {
      if (!expansion || !toggle.isConnected) return;
      if (H.leaveChatTab()) { unfoldReviewList(); return; }
      if (expansion.root.classList.contains('review-drawer')) showReviewList(!expansion.list);
      else foldReviewList(!expansion.root.classList.contains('review-folded'));
    };
    if (!deferChatChange(toggleList)) toggleList();
  });
  toggle.dataset.fsCtrl = 'sidebar';
  toggle.setAttribute('aria-controls', 'review-list');
  toggle.append(windowIcon('sidebar'));
  syncSidebarButton(toggle);
  return toggle;
}

function setReviewListVisible(show) {
  const {root, card} = expansion;
  if (root.classList.contains('review-empty')) show = false;
  const changed = root.classList.contains('review-list') !== show;
  root.classList.toggle('review-list', show);
  const toggle = root.querySelector('.review-sidebar');
  if (toggle) syncSidebarButton(toggle);
  if (!changed) return;
  H.syncUndoBannerDom();
  if (card) syncChipOpen(card);
}

export function showReviewList(show) {
  if (!expansion || expansion.list === show || (show && expansion.root.classList.contains('review-empty'))) return;
  const {root} = expansion;
  expansion.list = show;
  if (!root.classList.contains('single-pane') || expansion.round) return;
  if (root.classList.contains('review-drawer')) expansion.slim = !show;
  setReviewListVisible(show);
  syncReaders();
}

export function endReview() {
  if (!expansion) { parkChats(false); return; }
  const {root, home} = expansion;
  if (expansion.card) enlarged.delete(expansion.card.ref);
  if (middle === expansion) middle = null;
  expansion = null;
  root.classList.remove('chat-expanded', 'single-pane', 'review-list', 'review-drawer', 'review-small', 'review-folded', 'review-empty', 'review-covered', 'round-stack');
  delete root.dataset.slot;
  delete root.dataset.agentId;
  root.inert = false;
  root.removeAttribute('data-review-active');
  root.style.removeProperty('--review-width');
  root.style.removeProperty('--review-rail');
  home.before(root);
  if (!app.ui.obfuscate) syncChatWorkspace();
  if (!cards.size) {
    shown = [];
    slots.hidden = true;
    syncOverlay(geometry(), [], 0);
  }
  save();
  syncReaders();
}

function parkChats(park) {
  if (parked === park) return;
  parked = park;
  if (park) {
    cancelChatDrag();
    resetChatActivity();
    for (const c of shown) remember(c);
    for (const c of cards.values()) {
      clearEditor(c);
      c.version = null;
    }
    syncOverlay(geometry(), [], 0);
  }
  slots.inert = tray.inert = park;
  if (!park) syncChatWorkspace();
  syncReaders();
}

function focusReview() {
  const {root} = expansion;
  // A drawer covers a mounted editor. Its rectangle still exists, but focusing
  // that inert editor would leave typing directed at the previous window.
  const target = root.classList.contains('review-list')
    ? visibleIn(root, '.review-sidebar, .fs-rail-chat.active, .fs-row.active') || visibleIn(root, '.fs-jump-pill:enabled')
    : visibleComposer(root) || visibleIn(root, '.fs-card, .fs-row.active, .chat-log');
  activateReview();
  (target || visibleIn(root, '.fs-close-btn'))?.focus({preventScroll: true});
}

function toggleMiddle(w) {
  changeLayout(() => {
    if (!shown.includes(w)) return;
    const c = w === expansion ? w.card : w;
    if (c) remember(c, w.root);
    middle = middle ? null : w;
    render();
    if (c) restoreAnchor(c, w.root);
    if (document.activeElement === w.root || !w.root.contains(document.activeElement)) {
      if (w === expansion) focusReview();
      else focusCard(w);
    }
    syncReaders();
  });
}

export function handleChatKeydown(e) {
  if (parked || e.isComposing || e.keyCode === 229 || app.ui.obfuscate || (!expansion && !$('popover').hidden)) return false;
  if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && /^Digit[1-9]$/.test(e.code)) {
    const index = Number(e.code.at(-1)) - 1;
    const c = shown[index];
    if (!c || c.root.inert) return false;
    if (!e.repeat) {
      if (c === expansion) focusReview();
      else focusCard(c);
    }
    return true;
  }
  if (e.key === 'Escape') {
    if (!shown.length || app.ui.tableOpen) return false;
    return e.repeat || stepChatsDown({restoreFocus: true});
  }
  const c = shown.find(card => card.root.contains(e.target));
  if (!c) return false;
  if (e.target === c.grip && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (!e.shiftKey && pointer === null && !composing) swap(c, shown[shown.indexOf(c) + (e.key === 'ArrowLeft' ? -1 : 1)]);
    return true;   // Even at either end, the arrows belong to the grip, never map history.
  }
  if (c === expansion) return false;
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
  const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('.chat-slot, .chat-expanded');
  return shown.find(c => c !== drag.card && c.root === hit);
}

function clearDrag() {
  if (!drag) return;
  const {grip, target, id} = drag;
  drag = null;
  target?.root.classList.remove('chat-swap-target');
  if (grip.hasPointerCapture(id)) grip.releasePointerCapture(id);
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
  const target = card && card.grip === drag.grip && e.type === 'pointerup' && e.button === 0 && dragTarget(e);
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
  window.addEventListener('pagehide', saveReading);
  watchReaders();
  if (INBOX_IN_CHAT) {
    const root = $('popover');
    for (const type of ['pointerdown', 'focusin']) root.addEventListener(type, activateReview);
    // The shade covers the conversation so the first click cannot send a hidden draft.
    root.addEventListener('click', e => {
      if (!e.target.matches('.review-drawer.review-list > .fs-shell')) return;
      showReviewList(false);
      root.querySelector('.review-sidebar')?.focus({preventScroll: true});
    });
    slots.addEventListener('dblclick', e => {
      if (e.target.closest('button, a, input, select, textarea, .tier-slot')) return;
      const head = e.target.closest('.chat-slot-head, .fs-window');
      const w = head && shown.find(w => w.root.contains(head));
      if (w) toggleMiddle(w);
    });
    // A press on the uncovered map gives it the keyboard and ends the active read dwell.
    function outside(e) {
      if ((!expansion && !active?.wide) || root.contains(e.target) || slots.contains(e.target) || tray.contains(e.target)) return;
      if (e.target.closest?.('#task-lightbox')) return;
      root.removeAttribute('data-review-active');
      active?.root.classList.remove('active');
      active = null;
      syncReaders();
    }
    for (const type of ['pointerdown', 'focusin']) document.addEventListener(type, outside, true);
  }
  tray.addEventListener('focusin', e => {
    e.target.closest('.chat-chip')?.scrollIntoView({block: 'nearest', inline: 'nearest',
      behavior: reducedMotion.matches ? 'instant' : 'smooth'});
  });
  slots.addEventListener('input', e => {
    if (!e.target.matches('.chat-in')) return;
    const w = shown.find(w => w.root.contains(e.target));
    chooseSession(w?.card || w);
  });
  slots.addEventListener('compositionstart', () => { composing = true; });
  slots.addEventListener('compositionend', () => { composing = false; resume(); });
  slots.addEventListener('pointerdown', e => {
    if (e.button !== 0 || pointer !== null || parked) return;
    pointer = e.pointerId;
    const card = shown.find(c => c.grip === e.target);
    if (!card || composing) return;
    drag = {card, grip: e.target, id: pointer, x: e.clientX, y: e.clientY};
    if (e.isTrusted) {
      try { card.grip.setPointerCapture(pointer); }
      catch { cancelChatDrag(); }
    }
  }, true);
  slots.addEventListener('lostpointercapture', e => {
    if (drag?.id === e.pointerId && drag.grip === e.target) cancelChatDrag();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointermove', 'contextmenu', 'blur']) window.addEventListener(type, trackPointer, true);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancelChatDrag(); resetChatActivity(); }
  });
  for (const type of ['resize', 'keydown', 'beforeinput', 'pointerdown']) window.addEventListener(type, stopMoves, true);
  reducedMotion.addEventListener('change', () => { stopMoves(); resetChatActivity(); });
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
