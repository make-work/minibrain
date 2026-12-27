// Tier routing, sorting and browser-local Seen and Snooze state.

import { deliveryDay, dueWord, matchesLegacyNowSnooze, svg, store, t3Env, validHttpsUrl } from './util.js';
import { groupOf } from './state.js';
import { isUnread, talkKey, talks } from './marks.js';

const KEY = 'agents-map.seen.v1';
const ITEM = 'item:';
const TOPIC = 'topic:';
const SNOOZE = 'agents-map.snooze.v1';
const ACK_SEEN_KEY = 'agents-map.ack-seen.v1';
const snoozeKeys = new WeakMap();
const ackKeys = new WeakMap();

function load(key = KEY) {
  const v = store('local', key);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

export const isDismissedReply = it => Boolean(it?.reply && it.reply.kind === 'dismissal');
// The card leaves the user's queue for an answer, a dismissal, or just the turn taking a discussion.
export const isResolvedReply = it => Boolean(it?.reply && (it.reply.kind !== 'ask' || it.reply.waiting));
const isActiveNow = it => it.tier === 'now' && !it.snoozedUntil && !isResolvedReply(it);
const hasActiveNow = it => isActiveNow(it) || (it.nestedChildren || []).some(hasActiveNow);
export const activeNowCount = items => items.filter(hasActiveNow).length;
// Unanswered Backlog cards as Focus Stage lists them: an answered parent hands its open children up a level.
const openRoots = items => items.flatMap(it => isResolvedReply(it) ? openRoots(it.nestedChildren || []) : [it]);
const activeBacklogCount = (topNow, topLater) =>
  openRoots([...topNow, ...topLater]).filter(it => it.tier === 'later').length;
// An unanswered high-priority Backlog task, at any nesting depth, tints the Backlog pill and tab.
const hasHighPriorityBacklog = items => (items || []).some(it =>
  (it.tier === 'later' && it.priority === 'high' && !isResolvedReply(it)) || hasHighPriorityBacklog(it.nestedChildren));
// Team work whose own state says it is under way or stuck. An unmet need alone does not make a task active.
export const isActiveWork = it => it.tier === 'team' && (it.state === 'in-progress' || it.state === 'blocked');
export const isLateWork = it => Boolean(it.pastDelivery || it.overdue);
export const backlogCue = (high, late) => [high && 'high priority', late && late + ' late'].filter(Boolean).join(', ');
// Fallback for consumers without the unified projector.
export function backlogSummary(topNow, topLater, teamItems) {
  const work = teamItems.filter(it => isActiveWork(it) && !it.followedInThreads), late = work.filter(isLateWork).length;
  const high = hasHighPriorityBacklog(topLater) || work.some(it => it.priority === 'high');
  return {
    count: activeBacklogCount(topNow, topLater) + work.length,
    cue: backlogCue(high, late),
  };
}

export function ackPayload(items) {
  return items.filter(it => it.role === 'acknowledgment' && it.content_hash)
    .map(it => ({source: it.source, id: it.id, hash: it.content_hash}));
}

const morningIn = (now, days) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9).getTime();
const eveningIn = now => new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18).getTime();
// Monday 09:00 of the next week: today (Monday) is a week out, otherwise the coming Monday.
const nextWeekIn = now => {
  const days = ((8 - now.getDay()) % 7) || 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9).getTime();
};
function snoozeUntil(now, value) {
  if (value === 'indefinite') return { indefinite: true, until: null };
  const until = value === 'hour' ? now.getTime() + 3600000
    : value === 'evening' ? eveningIn(now)
    : value === 'three' ? now.getTime() + 3 * 3600000
    : value === 'day' || value === 'tomorrow' ? morningIn(now, 1)
    : value === 'week' ? morningIn(now, 7)
    : value === 'next-week' ? nextWeekIn(now)
    : typeof value === 'number' ? value : NaN;
  return Number.isFinite(until) && until > now.getTime() ? { indefinite: false, until } : null;
}

// value: null, false or undefined unsnoozes ('indefinite' snoozes until a material change or a new reply);
// 'hour' is an hour from now; 'evening' is today at 18:00 local; 'three' is three hours from now; 'day'
// (or 'tomorrow') is tomorrow at 09:00 local; 'week' is seven days from today at 09:00 local;
// 'next-week' is next Monday at 09:00 local; a number is an epoch in ms (NaN or 0 never unsnoozes).
// Returns true when the snooze was saved or cleared, false (storage untouched) when the item is
// unknown or the time is not strictly in the future.
export function setSnooze(it, value) {
  const pair = snoozeKeys.get(it);
  if (!pair) return false;
  const [key, sig] = pair, saved = load(SNOOZE);
  if (!(value || typeof value === 'number')) {
    delete saved[key];
    store('local', SNOOZE, Object.keys(saved).length ? saved : null);
    return true;
  }
  // Stamp the signature of the version the user saw: non-material edits keep it,
  // while an unseen material edit resurfaces the task on rebuild.
  const when = snoozeUntil(new Date(), value);
  if (!when) return false;
  saved[key] = when.indefinite ? { until: null, indefinite: true, sig } : { until: when.until, sig };
  store('local', SNOOZE, Object.keys(saved).length ? saved : null);
  return true;
}

export const topicSnoozeKey = topicId => TOPIC + topicId;

// A conversation returns early on a newer reply/activity or a material card change, exactly as a card does.
function topicSnoozeState(topic) {
  const talk = topic?.talk || null, card = topic?.card || null;
  const talkSig = talk ? [Number(talk.asked) || 0, Number(talk.replied) || 0] : null;
  const cardSig = card ? [
    Number.isFinite(card.dueAt) ? '@' + card.dueAt : (card.due || ''),
    card.title || '', card.state || '', card.stateDetail || '',
    card.nowReason || (card.nowFlag ? true : ''), card.lead ?? null, sigPrio(card.priority),
  ] : null;
  return [talkSig, Number(topic?.eventAt) || 0, cardSig];
}

export function topicSnoozeSig(topic) {
  return JSON.stringify(topicSnoozeState(topic));
}

// Missing or older data (an unreachable app) never wakes a snooze; only newer times or a material card edit does.
function topicSnoozeWoken(savedSig, topic) {
  let saved;
  try { saved = JSON.parse(savedSig); } catch (e) { return false; }
  if (!Array.isArray(saved) || saved.length !== 3) return false;
  const [curTalk, curEventAt, curCard] = topicSnoozeState(topic);
  const [savedTalk, savedEventAt, savedCard] = saved;
  if ((Number(curTalk?.[0]) || 0) > (Number(savedTalk?.[0]) || 0)) return true;
  if ((Number(curTalk?.[1]) || 0) > (Number(savedTalk?.[1]) || 0)) return true;
  if (Number(curEventAt) > (Number(savedEventAt) || 0)) return true;
  return Array.isArray(savedCard) && Array.isArray(curCard) && JSON.stringify(savedCard) !== JSON.stringify(curCard);
}

export function setTopicSnooze(topic, value) {
  const topicId = topic?.topicId;
  if (!topicId) return false;
  const key = topicSnoozeKey(topicId), sig = topicSnoozeSig(topic), saved = load(SNOOZE);
  if (!(value || typeof value === 'number')) {
    delete saved[key];
    store('local', SNOOZE, Object.keys(saved).length ? saved : null);
    return true;
  }
  const when = snoozeUntil(new Date(), value);
  if (!when) return false;
  saved[key] = when.indefinite ? { until: null, indefinite: true, sig } : { until: when.until, sig };
  store('local', SNOOZE, Object.keys(saved).length ? saved : null);
  return true;
}

// A card item keeps its existing key and material signature; a conversation uses its topic key.
export function setSnoozeFor(target, value) {
  if (snoozeKeys.has(target)) return setSnooze(target, value);
  if (target?.topicId) return setTopicSnooze(target, value);
  return false;
}

export function topicSnooze(topicId) {
  if (!topicId) return null;
  const saved = load(SNOOZE)[topicSnoozeKey(topicId)];
  return saved && typeof saved === 'object' ? saved : null;
}

export function activeTopicSnooze(topicId, topic, now = Date.now()) {
  const saved = topicSnooze(topicId);
  if (!saved) return null;
  const indefinite = saved.indefinite === true;
  if (!indefinite && !(Number.isFinite(saved.until) && saved.until > now)) return null;
  if (topicSnoozeWoken(saved.sig, topic)) return null;
  return { until: indefinite ? Infinity : saved.until, indefinite };
}

export function clearTopicSnooze(topicId) {
  if (!topicId) return false;
  const saved = load(SNOOZE), key = topicSnoozeKey(topicId);
  if (!Object.prototype.hasOwnProperty.call(saved, key)) return false;
  delete saved[key];
  store('local', SNOOZE, Object.keys(saved).length ? saved : null);
  return true;
}

// True when a saved snooze has run out and a rebuild is due to bring it back.
export function snoozeExpired(now = Date.now()) {
  for (const saved of Object.values(load(SNOOZE))) {
    if (!saved || typeof saved !== 'object' || saved.indefinite === true) continue;
    if (Number.isFinite(saved.until) && saved.until <= now) return true;
  }
  return false;
}

function marked(s, mark) {
  return Object.prototype.hasOwnProperty.call(s, mark[0]) && s[mark[0]] === mark[1];
}

// Date-only keys stay as before; a timed deadline keys on its epoch, so editing the hour resets Seen and Snooze.
function dueKey(raw) {
  return Number.isFinite(raw.due_at) ? '@' + raw.due_at : (raw.due || '');
}

// Only high/low change the signature: unset and medium keep the legacy 5-element form so existing snoozes survive.
const sigPrio = p => p === 'high' || p === 'low' ? p : '';
function itemSig(raw) {
  const nowSig = raw.now_reason || (raw.now_flag ? true : '');
  const base = [Number.isFinite(raw.due_at) ? dueKey(raw) : raw.due, raw.title, raw.state_raw, nowSig, raw.lead];
  const prio = sigPrio(raw.priority);
  return JSON.stringify(prio ? [...base, prio] : base);
}

function itemSeenKey(source, id, due, title, stateRaw) {
  return ITEM + JSON.stringify([source, id, due || '', title || '', stateRaw || '']);
}

function ackKey(source, id, title, stateRaw) {
  return ITEM + JSON.stringify([source, id, title || '', stateRaw || '']);
}

function keySource(k) {
  if (k.startsWith(TOPIC)) {
    const tid = k.slice(TOPIC.length);
    if (!tid.startsWith('card:')) return null;
    const rest = tid.slice(5), cut = rest.indexOf('/');
    return cut > 0 ? rest.slice(0, cut) : '';
  }
  if (k.indexOf(ITEM) !== 0) return null;
  try {
    const parsed = JSON.parse(k.slice(ITEM.length));
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0]) return parsed[0];
  } catch (e) { /* malformed key */ }
  return '';
}

const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byRecordDate = (a, b) => lexical(b.recordDate || '', a.recordDate || '') ||
  (b.recordAt ?? -1) - (a.recordAt ?? -1);
const newestFirst = (a, b) => byRecordDate(a, b) || a.id.localeCompare(b.id);
const PRIO_RANK = { high: 0, medium: 1, '': 1, low: 2 };
const prioRank = it => PRIO_RANK[it.priority || ''] ?? 1;
// Mirror tasks._item_sort_key, including Python's lexical order for ASCII record IDs.
const nowRank = it => isResolvedReply(it) ? 2 : it.snoozedUntil ? 1 : 0;
const compareNow = (a, b) => nowRank(a) - nowRank(b) ||
  a.now_bucket - b.now_bucket || (a.now_bucket === ASK_BUCKET && (a.recordAt ?? 0) - (b.recordAt ?? 0)) || ([2, 4, 6].includes(a.now_bucket)
    ? byRecordDate(a, b)
    : (a.due || '').localeCompare(b.due || '') ||
      (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || prioRank(a) - prioRank(b)) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = n => String(n).padStart(2, '0');
const localDay = d => `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Parses a strict local YYYY-MM-DD at noon (DST-safe); null when the string is not a real calendar day.
function parseDay(isoDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate || '')) return null;
  const date = new Date(isoDate + 'T12:00:00');
  return Number.isFinite(date.getTime()) && localDay(date) === isoDate ? date : null;
}
// "17:00" in the browser's local time zone for a Unix epoch in seconds; '' when invalid.
export function formatTimeHHMM(epoch) {
  const d = new Date(epoch * 1000);
  return Number.isFinite(epoch) && Number.isFinite(d.getTime()) ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
}

const dayLabel = (date, now) =>
  `${date.getDate()} ${months[date.getMonth()]}${date.getFullYear() === now.getFullYear() ? '' : ' ' + date.getFullYear()}`;

// "6 Dec" in the current year, "1 Jan 2020" otherwise; invalid input is returned unchanged.
export function formatCalendarDay(isoDate, now = new Date()) {
  const date = parseDay(isoDate);
  return date ? dayLabel(date, now) : isoDate || '';
}

export function formatRecordDay(isoDate, now = new Date()) {
  const date = parseDay(isoDate);
  if (!date) return isoDate || '';
  if (isoDate === localDay(now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (isoDate === localDay(yesterday)) return 'Yesterday';
  return dayLabel(date, now);
}

export function formatRecordDate(it, now = new Date()) {
  if (Number.isFinite(it.recordAt)) {
    const date = new Date(it.recordAt * 1000);
    if (Number.isFinite(date.getTime())) {
      return `${formatRecordDay(localDay(date), now)} · ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
  }
  return formatRecordDay(it.recordDate, now);
}
// Mirror tasks._later_band. Calendar days come from the snapshot, independent of the browser time zone.
function laterBand(it) {
  if (!it.due && it.stale) return 5;
  const high = it.priority === 'high', days = it.days_until_due;
  if (high && (!it.due || Number.isFinite(days) && days - it.lead <= 7)) return 1;
  if (Number.isFinite(days) && days <= 10) return 2;
  return high ? 3 : 4;
}
export const compareLater = (a, b) => Number(isResolvedReply(a)) - Number(isResolvedReply(b)) ||
  laterBand(a) - laterBand(b) || prioRank(a) - prioRank(b) || Number(!a.due) - Number(!b.due) ||
  (a.due ? lexical(a.entersNow || a.due, b.entersNow || b.due) : byRecordDate(a, b)) ||
  lexical(a.id, b.id) || lexical(a.source, b.source);

// Past delivery first, then overdue, then today's; within each by priority, then the nearest date.
export function activeWork(items, now = new Date()) {
  const today = localDay(now), delivery = it => deliveryDay(it.deliveryDate, it.deliveryAt);
  const rank = it => it.pastDelivery ? 0 : it.overdue ? 1 : it.due === today || delivery(it) === today ? 2 : 3;
  const day = it => [it.due, delivery(it)].filter(Boolean).sort()[0] || '9999';
  const time = it => Math.min(it.dueAt ?? Infinity, it.deliveryAt ?? Infinity);
  const key = it => it.source + '/' + it.id;
  return items.filter(isActiveWork).sort((a, b) => rank(a) - rank(b) || prioRank(a) - prioRank(b) ||
    day(a).localeCompare(day(b)) || time(a) - time(b) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export function nestServedItems(items) {
  const keyOf = it => it.source + '/' + it.id;
  const nodes = new Map(items.map(it => {
    const node = { ...it, nestedChildren: [] };
    if (snoozeKeys.has(it)) snoozeKeys.set(node, snoozeKeys.get(it));
    return [keyOf(it), node];
  }));
  const parents = new Map();
  for (const key of [...nodes.keys()].sort()) {
    const child = nodes.get(key);
    for (const ref of child.serves) {
      const parent = nodes.get(ref);
      if (!parent || (child.tier === 'now' && parent.tier !== 'now')) continue;
      // Requiring an active parent at each step keeps the entire Now ancestry active.
      if (isActiveNow(child) && !isActiveNow(parent)) continue;
      let ancestor = ref;
      while (ancestor && ancestor !== key) ancestor = parents.get(ancestor);
      if (ancestor === key) continue;
      parents.set(key, ref);
      break;
    }
  }
  for (const [key, node] of nodes) {
    if (parents.has(key)) nodes.get(parents.get(key)).nestedChildren.push(node);
  }
  return [...nodes].filter(([key]) => !parents.has(key)).map(([, node]) => node);
}

export function topUserItems(nowItems, laterItems) {
  const roots = nestServedItems([...nowItems, ...laterItems]);
  return {topNow: roots.filter(it => it.tier === 'now'), topLater: roots.filter(it => it.tier === 'later')};
}

// What an agent asks through the map itself, as a Now item. It is no task: it has no content hash, Seen mark or snooze,
// and Focus Stage gives it a card of its own.
// Between the buckets of tasks._now_band: after overdue (0), imminent (1) and high-priority (2) tasks, before all others.
const ASK_BUCKET = 2.5;
function askItem(agent, created_at, obscure, {title, summary = '', ...fields}) {
  return {
    ...fields, tier: 'now', now_bucket: ASK_BUCKET, attention: true, role: '',
    title: obscure ? '•••' : title, sourceTitle: '', lane: '', kind: '', state: '', stateDetail: '',
    projectName: obscure ? '' : (groupOf(agent.win.id)?.name || agent.win.name || ''),
    nowReason: '', summary: obscure ? '' : summary, next: '', due: '', dueAt: null, priority: '', serves: [], waitingOn: [], choices: [], reply: null,
    recordDate: '', recordAt: Number.isFinite(created_at) ? created_at : null, snoozedUntil: null,
    agentId: agent.id, agentName: agent.name, agentCliName: agent.cliName, agentAbbr: agent.abbr, agentCliClass: agent.cliClass,
    agentModel: agent.model, agentEffort: agent.effort ?? '', groupId: groupOf(agent.win.id)?.id ?? null,
  };
}

// A question a T3 Code agent waits on (questions.js), without any of its words. No collection id can hold a colon.
const questionItem = (agent, {ref, created_at}, obscure) =>
  askItem(agent, created_at, obscure, {id: ref, source: 't3:question', question: true, title: 'Question from T3 Code'});
function minibrainPendingKind(agent) {
  if (agent.pending_kind === 'approval' || agent.pending_kind === 'question') return agent.pending_kind;
  if (agent.state === 'waitingForApproval') return 'approval';
  if (agent.state === 'waitingForQuestion') return 'question';
  return '';
}
const minibrainQuestionRef = (agent, kind = minibrainPendingKind(agent)) =>
  agent.pending_interaction_id ? agent.id + ':' + agent.pending_interaction_id : agent.id + ':' + kind;
const minibrainQuestionItem = (agent, obscure) => {
  const kind = minibrainPendingKind(agent);
  return askItem(agent, agent.state_at, obscure, {
    id: minibrainQuestionRef(agent, kind), source: 'minibrain:question', question: true, host: 'minibrain-agent',
    ...(agent.pending_interaction_id ? {pending_interaction_id: agent.pending_interaction_id} : {}),
    approval: kind === 'approval',
    title: kind === 'approval' ? 'Approval in minibrain Agent' : 'Question from minibrain Agent',
  });
};

// The first message between two agents, on the card of the one that sent it.
const bridgeItem = (from, to, raw, obscure) => askItem(from, raw.created_at, obscure, {id: raw.id, source: 'bridge:request',
  bridge: true, bridgeTo: to.id, bridgeEnv: JSON.stringify([t3Env(from), t3Env(to)]),
  title: 'Allow bridge: ' + from.label + ' ↔ ' + to.label, summary: raw.pending_preview});

const tiers = ['now', 'ack', 'later', 'coming', 'team'];
const comparators = { now: compareNow, ack: newestFirst, later: compareLater };
const itemField = tier => tier + 'Items';

function inboxTopics(inbox) {
  if (!inbox) return null;
  if (Array.isArray(inbox)) return inbox;
  if (Array.isArray(inbox.topics)) return inbox.topics;
  if (inbox.topics && typeof inbox.topics === 'object') {
    const topics = Object.entries(inbox.topics).filter(([, t]) => t && typeof t === 'object');
    return topics.length ? topics.map(([topicId, t]) => ({...t, topicId})) : null;
  }
  if (Array.isArray(inbox.items)) return inbox.items;
  return null;
}

const isSettledTopic = t => Boolean(
  t?.settled || t?.disposition === 'settled' || t?.home === 'settled' || t?.section === 'settled' || t?.status === 'settled'
);

function topicHome(t) {
  if (isSettledTopic(t)) return 'settled';
  const home = t?.home || t?.section;
  if (home === 'now' || home === 'threads' || home === 'backlog' || home === 'fyi' || home === 'snoozed') return home;
  return 'threads';
}

function topicItemKey(t) {
  if (typeof t?.card_key === 'string' && t.card_key) return t.card_key;
  const id = t?.topicId || t?.topic_id;
  if (typeof id === 'string' && id.startsWith('card:')) return id.slice(5);
  if (typeof t?.itemKey === 'string' && t.itemKey) return t.itemKey;
  if (typeof t?.item_key === 'string' && t.item_key) return t.item_key;
  if (typeof t?.source === 'string' && t.source && !t.source.startsWith('talk:') && typeof t?.id === 'string' && t.id) {
    return t.source + '/' + t.id;
  }
  if (typeof t?.thread === 'string' && t.thread.includes('/')) return t.thread;
  if (typeof t?.key === 'string' && t.key.includes('/')) return t.key;
  return '';
}

function topicAgentId(t) {
  return t?.agentId || t?.agent_id || t?.agent || null;
}

function topicUnread(t) {
  if (!t || isSettledTopic(t) && !t.unread && !(t.unread_count > 0)) return false;
  if (t.unread === true || (Number.isFinite(t.unread_count) && t.unread_count > 0)) return true;
  if (t.talk && isUnread(t.talk)) return true;
  if (Number.isFinite(t.replied) && t.agent && t.thread) return isUnread(t);
  return false;
}

function topicHasIssue(t) {
  return Boolean(
    t?.issue || t?.has_issue || t?.delivery_issue || t?.problem ||
    t?.delivery === 'failed' || t?.delivery === 'uncertain' || t?.delivery === 'error'
  );
}

function followedThreadKeys(inbox) {
  const keys = new Set();
  const list = inboxTopics(inbox);
  if (!list) return keys;
  for (const t of list) {
    if (isSettledTopic(t) || topicHome(t) !== 'threads') continue;
    const key = topicItemKey(t);
    if (key) keys.add(key);
  }
  return keys;
}

function settledTopicKeys(inbox) {
  const keys = new Set();
  const list = inboxTopics(inbox);
  if (!list) return keys;
  for (const t of list) {
    if (!isSettledTopic(t)) continue;
    for (const k of [topicItemKey(t), t?.thread, t?.topicId, t?.topic_id, t?.id]) {
      if (typeof k === 'string' && k) keys.add(k);
    }
  }
  return keys;
}

export function applyCollections(collections, agents, allById, obscure, bridges = [], inbox = null, minibrainQuestions = false) {
  if (typeof inbox === 'boolean') { minibrainQuestions = inbox; inbox = null; }
  return normalizeCollections(collections, agents, allById, obscure, false, bridges, inbox, minibrainQuestions);
}

export function projectCollections(collections, agents, inbox = null) {
  const stubs = (Array.isArray(agents) ? agents : []).filter(a => a?.id).map(a => ({...a, win: a.ws ? {id: a.ws} : null}));
  return normalizeCollections(collections, stubs, new Map(stubs.map(a => [a.id, a])), false, true, [], inbox, false);
}

function normalizeCollections(collections, agents, allById, obscure, readOnly, bridges = [], inbox = null, minibrainQuestions = false) {
  const s = load(), live = new Set(), snoozes = load(SNOOZE), activeSnoozes = new Set(), now = Date.now();
  const ackSeenMap = load(ACK_SEEN_KEY), liveAck = new Set(), authoritative = new Set();
  const followedKeys = followedThreadKeys(inbox), settledKeys = settledTopicKeys(inbox);
  let migratedSnooze = false;
  const buckets = Object.fromEntries(tiers.map(tier => [tier, []]));

  for (const a of agents) {
    for (const tier of tiers) a[itemField(tier)] = [];
    a.needMarks = (a.run === 'waiting' || a.run === 'failed') ? [[a.id, a.state_at ?? null]] : [];
  }

  for (const col of Array.isArray(collections) ? collections : []) {
    if (!col?.id || !Array.isArray(col.items)) continue;
    if (!col.incomplete) authoritative.add(col.id);
    for (const raw of col.items) {
      const tier = raw?.tier;
      if (!tiers.includes(tier)) continue;
      const target = allById.get(raw.agent);
      const {
        title, state_detail, state_raw, lane, kind, now_reason, summary, next,
        record_source, source_url, waiting_on, source_title, journey,
        choices, impact, image, prev_image, preview, preview_name, reply,
        layout, effort, gate, stakes, actions, metrics, checks, table, continuing,
        delivery, delivery_date, delivery_at, past_delivery, closed_agent,
        ...item
      } = raw;
      const it = {
        ...item, source: col.id, tier, attention: tier === 'now',
        ...(!obscure && journey ? {journey} : {}),
        role: tier === 'ack' ? 'acknowledgment' : '',
        sourceTitle: obscure ? 'Collection' : (source_title || col.title || col.id),
        projectName: obscure ? '' : (target?.win ? (groupOf(target.win.id)?.name || target.win.name || '') : (source_title || col.title || '')),
        title: obscure ? '•••' : title,
        stateDetail: obscure && state_detail ? '•••' : (state_detail || ''),
        lane: obscure && lane ? 'Agent' : (lane || ''),
        kind: obscure && kind ? '•••' : (kind || ''),
        nowFlag: Boolean(raw.now_flag),
        nowReason: obscure && now_reason ? '•••' : (now_reason || ''),
        summary: obscure ? '' : (summary || ''),
        next: obscure ? '' : (next || ''),
        choices: obscure || !Array.isArray(choices) ? [] : choices.map(c => ({
          key: c.key,
          label: c.label,
          recommended: Boolean(c.recommended),
          ...(c.note ? {note: c.note} : {}),
          ...(c.image?.url ? {image: c.image} : {}),
        })),
        impact: obscure ? '' : (impact || ''),
        image: obscure || !image?.url ? null : image,
        prevImage: obscure || !prev_image?.url ? null : prev_image,
        preview: obscure ? '' : (preview || ''),
        previewName: obscure ? '' : (preview_name || ''),
        layout: obscure ? '' : (layout || ''),
        effort: obscure ? '' : (effort || ''),
        gate: obscure ? '' : (gate || ''),
        stakes: obscure ? '' : (stakes || ''),
        continuing: obscure ? '' : (continuing || ''),
        delivery: obscure ? '' : (delivery || ''),
        deliveryDate: obscure ? '' : (delivery_date || ''),
        deliveryAt: obscure || !Number.isFinite(delivery_at) ? null : delivery_at,
        pastDelivery: obscure ? false : Boolean(past_delivery),
        actions: obscure || !Array.isArray(actions) ? [] : actions.filter(Boolean),
        metrics: obscure || !Array.isArray(metrics) ? [] : metrics.filter(m => m && m.value && m.label),
        checks: obscure || !Array.isArray(checks) ? [] : checks.filter(c => c && c.label),
        table: obscure || !table || !Array.isArray(table.headers) || !Array.isArray(table.rows) ? null : table,
        reply: reply ? (obscure ? {kind: reply.kind, waiting: reply.waiting, choice: '', summary: reply.kind === 'dismissal' ? 'Dismissed' : 'Replied', replied_at: reply.replied_at} : reply) : null,
        recordSource: obscure ? '' : (record_source || ''),
        sourceUrl: obscure ? '' : validHttpsUrl(source_url),
        waitingOn: obscure ? (waiting_on?.length ? ['•••'] : []) : (waiting_on || []),
        recordDate: raw.record_date || '',
        recordAt: Number.isFinite(raw.record_at) ? raw.record_at : null,
        dueAt: Number.isFinite(raw.due_at) ? raw.due_at : null,
        entersNow: raw.enters_now || '',
        priority: raw.priority || '',
        serves: raw.serves || [],
        agentId: target?.id ?? null,
        // The closed session it belongs to, for display alone: whatever sends goes by agentId.
        closedAgentId: !target && allById.get(closed_agent)?.closed ? closed_agent : null,
        agentName: target?.name ?? '',
        agentCliName: target?.brain ? '' : (target?.cliName ?? ''),
        agentAbbr: target?.brain ? '' : (target?.abbr ?? ''),
        agentCliClass: target?.brain ? '' : (target?.cliClass ?? ''),
        agentModel: target?.brain ? '' : (target?.model ?? ''),
        agentEffort: target?.brain ? '' : (target?.effort ?? ''),
        groupId: target?.win ? groupOf(target.win.id)?.id ?? null : null,
        snoozedUntil: null,
        followedInThreads: followedKeys.has(col.id + '/' + raw.id),
      };
      if (tier === 'ack') {
        const key = ackKey(col.id, raw.id, title, state_raw);
        liveAck.add(key);
        ackKeys.set(it, key);
        it.ackSeen = ackSeenMap[key] === true;
        if (!it.ackSeen) target?.needMarks.push([key, true]);
      } else if (tier === 'now') {
        const key = ITEM + JSON.stringify([col.id, raw.id]), sig = itemSig(raw);
        const saved = snoozes[key];
        const savedActive = saved && (saved.indefinite === true || (Number.isFinite(saved.until) && saved.until > now));
        if (savedActive) {
          const legacy = !now_reason && !raw.now_flag && sigPrio(raw.priority) === '' && (raw.lead == null || raw.lead === 14) && !Number.isFinite(raw.due_at) &&
            saved.sig === JSON.stringify([raw.due || '', title || '', state_raw || '']);
          const legacyNow = raw.now_flag && !now_reason && matchesLegacyNowSnooze(saved.sig, sig);
          if (!readOnly && (legacy || legacyNow) && saved.sig !== sig) {
            saved.sig = sig;
            migratedSnooze = true;
          }
          if (legacy || legacyNow || saved.sig === sig) {
            it.snoozedUntil = saved.indefinite ? Infinity : saved.until;
            activeSnoozes.add(key);
          }
        }
        snoozeKeys.set(it, [key, sig]);
        const mark = itemSeenKey(col.id, raw.id, dueKey(raw), title, state_raw);
        live.add(mark);
        if (isActiveNow(it)) target?.needMarks.push([mark, true]);
      }
      buckets[tier].push(it);
    }
  }

  if (!readOnly) for (const a of agents) {
    if (a.host === 'minibrain-agent' && minibrainQuestions && !a.stale && !a.closed && a.win && minibrainPendingKind(a)) {
      buckets.now.push(minibrainQuestionItem(a, obscure));
      continue;
    }
    if (a.host !== 't3code' || a.stale || !a.win || !Array.isArray(a.t3_questions)) continue;
    const refs = new Set();
    for (const q of a.t3_questions) {
      if (typeof q?.ref !== 'string' || !/^[0-9a-f]{1,256}$/.test(q.ref) || refs.has(q.ref)) continue;
      refs.add(q.ref);
      buckets.now.push(questionItem(a, q, obscure));
    }
  }
  for (const raw of bridges) {
    if (!raw.pending_from || raw.env_mismatch) continue;
    const a = allById.get(raw.a), b = allById.get(raw.b);
    if (!a || !b || a.closed || b.closed) continue;   // Settings still lists it
    buckets.now.push(raw.pending_from === 'a' ? bridgeItem(a, b, raw, obscure) : bridgeItem(b, a, raw, obscure));
  }

  for (const tier of tiers) {
    if (comparators[tier]) buckets[tier].sort(comparators[tier]);
    if (!readOnly) for (const it of buckets[tier]) allById.get(it.agentId || it.closedAgentId)?.[itemField(tier)].push(it);
  }
  const all = { allNow: buckets.now, allAck: buckets.ack, allLater: buckets.later,
    allComing: buckets.coming, allTeam: buckets.team, followedKeys, settledKeys };
  if (readOnly) return all;
  const general = [...buckets.now, ...buckets.ack, ...buckets.later, ...buckets.coming].filter(it => !it.agentId);
  const activeGeneral = general.filter(it => isActiveNow(it) || (it.tier === 'ack' && !it.ackSeen));

  for (const a of agents) {
    a.attItems = a.nowItems;
    a.otherItems = a.laterItems.concat(a.comingItems, a.teamItems);
    a.items = a.attItems.concat(a.otherItems);
    a.unseenAcks = a.ackItems.some(it => !it.ackSeen);
    a.needs = a.needMarks.length > 0;
    a.seen = a.needs && a.needMarks.every(m => marked(s, m));
    a.needMarks.forEach(m => live.add(m[0]));
    a.hay += ' ' + a.items.concat(a.ackItems).map(it =>
      [it.title, it.state, it.stateDetail, it.blocked ? 'blocked' : '', it.overdue ? 'overdue' : '', it.kind]
        .filter(Boolean).join(' ')).join(' ').toLowerCase();
    if (a.needs) {   // the bar count's filters ('attention', or 'active' beside running agents) must find every agent it counts
      if (!a.hay.includes('attention')) a.hay += ' attention';
      if (!a.hay.includes('active')) a.hay += ' active';
    }
  }

  // Prune per source: keep marks/snoozes for sources that were not authoritatively loaded.
  let pruned = false;
  Object.keys(s).forEach(function (k) {
    if (live.has(k)) return;
    const src = keySource(k);
    if (src !== null && !authoritative.has(src)) return;
    delete s[k];
    pruned = true;
  });
  if (pruned) store('local', KEY, Object.keys(s).length ? s : null);

  pruned = false;
  Object.keys(snoozes).forEach(function (k) {
    if (activeSnoozes.has(k)) return;
    const active = snoozes[k]?.indefinite === true || (Number.isFinite(snoozes[k]?.until) && snoozes[k].until > now);
    if (active) {
      if (k.startsWith(TOPIC)) return;   // conversation snoozes clear on reply/time in the projection
      const src = keySource(k);
      if (src !== null && !authoritative.has(src)) return;
    }
    delete snoozes[k];
    pruned = true;
  });
  if (pruned || migratedSnooze) store('local', SNOOZE, Object.keys(snoozes).length ? snoozes : null);

  let ackPruned = false;
  Object.keys(ackSeenMap).forEach(function (k) {
    if (liveAck.has(k)) return;
    const src = keySource(k);
    if (src !== null && !authoritative.has(src)) return;
    delete ackSeenMap[k];
    ackPruned = true;
  });
  if (ackPruned) store('local', ACK_SEEN_KEY, Object.keys(ackSeenMap).length ? ackSeenMap : null);

  return { general, activeGeneral, ...all };
}

export function markSeen(a) {
  const s = load();
  a.needMarks.forEach(function (m) { s[m[0]] = m[1]; });
  store('local', KEY, s);
  a.seen = true;
}

export function markAckSeen(a, items = a?.ackItems) {
  if (!a || !items?.length) return;
  const saved = load(ACK_SEEN_KEY), keys = new Set();
  items.forEach(function (it) {
    const ak = ackKeys.get(it);
    if (ak) { saved[ak] = true; keys.add(ak); }
    it.ackSeen = true;
  });
  store('local', ACK_SEEN_KEY, saved);
  a.unseenAcks = a.ackItems.some(it => !it.ackSeen);
  a.needMarks = a.needMarks.filter(([key]) => !keys.has(key));
  a.needs = !!a.needMarks.length;
  const seen = load();
  a.seen = a.needs && a.needMarks.every(mark => marked(seen, mark));
  a.el?.classList.toggle('glow', a.needs && !a.seen);
}

// Crisp diamond mark for Attention badges and items.
export function attentionIcon() {
  const s = svg('svg', { class: 'att-ic', viewBox: '0 0 12 12', 'aria-hidden': 'true' });
  s.appendChild(svg('path', { d: 'M6 1L11 6L6 11L1 6Z', fill: 'currentColor' }));
  return s;
}

// Crisp monochrome bell mark for urgent Now pills and bar badge.
export function bellIcon() {
  const s = svg('svg', { class: 'att-ic', viewBox: '0 0 12 12', 'aria-hidden': 'true' });
  s.appendChild(svg('path', { d: 'M6 1.2a3.2 3.2 0 0 0-3.2 3.2v2.1L1.7 8.1a.5.5 0 0 0 .4.8h7.8a.5.5 0 0 0 .4-.8L9.2 6.5V4.4A3.2 3.2 0 0 0 6 1.2Zm-1.3 8.4a1.3 1.3 0 0 0 2.6 0H4.7Z', fill: 'currentColor' }));
  return s;
}

// Crisp info-circle mark for FYI pills, bar badge and items.
export function infoIcon() {
  const s = svg('svg', { class: 'att-ic', viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' });
  s.appendChild(svg('circle', { cx: 6, cy: 6, r: 5, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3 }));
  s.appendChild(svg('circle', { cx: 6, cy: 3.7, r: 0.8, fill: 'currentColor' }));
  s.appendChild(svg('path', { d: 'M6 5.5v3', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.35, 'stroke-linecap': 'round' }));
  return s;
}

// Crisp stacked-list mark for Backlog pills.
export function backlogIcon() {
  const s = svg('svg', { class: 'att-ic', viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' });
  s.appendChild(svg('path', { d: 'M4.2 3h6M4.2 6h6M4.2 9h6', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round' }));
  s.appendChild(svg('circle', { cx: 2, cy: 3, r: 0.75, fill: 'currentColor' }));
  s.appendChild(svg('circle', { cx: 2, cy: 6, r: 0.75, fill: 'currentColor' }));
  s.appendChild(svg('circle', { cx: 2, cy: 9, r: 0.75, fill: 'currentColor' }));
  return s;
}

// Crisp speech-thread mark for Threads pill.
export function threadsIcon() {
  const s = svg('svg', { class: 'att-ic', viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' });
  s.appendChild(svg('path', {
    d: 'M2 3.2A1.7 1.7 0 0 1 3.7 1.5h4.6A1.7 1.7 0 0 1 10 3.2v3.6a1.7 1.7 0 0 1-1.7 1.7H5.5L3 10.6V8.5h-.3A1.7 1.7 0 0 1 2 6.8Z',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.25, 'stroke-linejoin': 'round'
  }));
  return s;
}

/* ---------- unified inbox projection (registerInboxProjector hook + local fallback) ---------- */
let inboxProjector = null;

// Lane 2 (web/inbox.js) registers projectInbox(model, opts) here so map chips and bar counts share one projection.
export function registerInboxProjector(fn) {
  inboxProjector = typeof fn === 'function' ? fn : null;
}

const ZERO_COUNTS = { now: 0, threads: 0, backlog: 0, fyi: 0, unread: 0, issues: 0 };
function normalizeCounts(raw, cue) {
  return {
    backlogCue: cue,
    now: Number(raw?.now) || 0,
    threads: Number(raw?.threads) || 0,
    backlog: Number(raw?.backlog) || 0,
    fyi: Number(raw?.fyi) || 0,
    unread: Number(raw?.unread) || 0,
    issues: Number(raw?.issues) || 0,
  };
}

function groupedRoots(nowItems, laterItems) {
  const owners = new Map();
  for (const it of [...nowItems, ...laterItems]) {
    const owner = it.agentId || it.closedAgentId || '';
    if (!owners.has(owner)) owners.set(owner, { now: [], later: [] });
    owners.get(owner)[it.tier].push(it);
  }
  const roots = new Map();
  for (const { now, later } of owners.values()) {
    const { topNow, topLater } = topUserItems(now, later);
    for (const it of [...topNow, ...topLater]) roots.set(it.source + '/' + it.id, it);
  }
  const ranked = items => items.map(it => roots.get(it.source + '/' + it.id)).filter(Boolean);
  return { topNow: ranked(nowItems), topLater: ranked(laterItems) };
}

function talkMatchesScope(model, t, inScope, agentId) {
  const known = model.allById?.get(t.agent);
  const sameEnv = known && t3Env(known) === (t.env || '');
  const liveAgentId = sameEnv ? known.id : null;
  if (agentId) return liveAgentId === agentId || (!liveAgentId && t.agent === agentId);
  const probe = liveAgentId && model.byId?.has(liveAgentId)
    ? { agentId: liveAgentId, closedAgentId: null, source: t.thread.includes('/') ? t.thread.slice(0, t.thread.lastIndexOf('/')) : '', id: t.thread.split('/').pop(), lane: '' }
    : { agentId: null, closedAgentId: liveAgentId || t.agent || null, source: '', id: t.thread || '', lane: '' };
  return inScope(probe);
}

function topicMatchesScope(model, t, inScope, agentId) {
  const aid = topicAgentId(t);
  if (agentId) return aid === agentId;
  if (!aid) return inScope({ agentId: null, closedAgentId: null, source: t?.source || '', id: t?.id || '', lane: t?.lane || '' });
  const inView = model.byId?.has(aid);
  return inScope({ agentId: inView ? aid : null, closedAgentId: inView ? null : aid, source: t?.source || '', id: t?.id || '', lane: t?.lane || '' });
}

function fallbackProjectInbox(model, opts = {}) {
  if (!model?.attention) {
    return { counts: { ...ZERO_COUNTS }, agentCounts: () => ({ ...ZERO_COUNTS }) };
  }
  const inScope = typeof opts.inScope === 'function' ? opts.inScope : () => true;
  const obscure = Boolean(opts.obscure);
  const issueAgents = opts.issueAgents instanceof Set ? opts.issueAgents : null;
  const topics = inboxTopics(model.inbox);
  const settledKeys = model.attention.settledKeys || settledTopicKeys(model.inbox);
  const liveTalks = obscure ? [] : talks();

  function computeFor(filterItem, agentId = null) {
    const nowItems = model.attention.allNow.filter(filterItem);
    const laterItems = model.attention.allLater.filter(filterItem);
    const ackItems = model.attention.allAck.filter(filterItem);
    const teamItems = model.attention.allTeam.filter(filterItem);
    const { topNow, topLater } = agentId ? topUserItems(nowItems, laterItems) : groupedRoots(nowItems, laterItems);

    const nowCount = activeNowCount(topNow);
    const backlog = backlogSummary(topNow, topLater, teamItems);
    const fyi = ackItems.length;

    const threadIds = new Set();
    const unreadIds = new Set();
    const issueIds = new Set();

    if (topics) {
      for (const t of topics) {
        if (!topicMatchesScope(model, t, inScope, agentId)) continue;
        const id = t.topicId || t.topic_id || topicItemKey(t) || t.thread || t.id;
        if (!id) continue;
        const settled = isSettledTopic(t);
        if (!obscure && !settled && topicHome(t) === 'threads') threadIds.add(id);
        if (!obscure && topicUnread(t)) unreadIds.add(id);
        if (topicHasIssue(t)) issueIds.add(id);
      }
      // Cross-check live unread talks when inbox metadata did not mark unread on a topic yet.
      if (!obscure) {
        for (const t of liveTalks) {
          if (!isUnread(t) || !talkMatchesScope(model, t, inScope, agentId)) continue;
          if (settledKeys.has(t.thread)) continue;
          const id = t.thread.includes('/') ? t.thread : talkKey(t);
          unreadIds.add(id);
        }
      }
    } else {
      // No model.inbox yet: derive Threads without Activity/Backlog/Chat double-counting.
      const openObligations = new Set();
      for (const it of [...nowItems, ...laterItems, ...ackItems]) {
        if (it.tier === 'ack' || !isResolvedReply(it)) openObligations.add(it.source + '/' + it.id);
      }
      if (!obscure) {
        for (const it of [...nowItems, ...laterItems]) {
          if (!isResolvedReply(it) || isDismissedReply(it)) continue;
          const k = it.source + '/' + it.id;
          if (!settledKeys.has(k)) threadIds.add(k);
        }
        for (const t of liveTalks) {
          if (!talkMatchesScope(model, t, inScope, agentId)) continue;
          if (t.settled || settledKeys.has(t.thread)) continue;
          const unread = isUnread(t);
          const id = t.thread.includes('/') ? t.thread : talkKey(t);
          if (unread) unreadIds.add(id);
          const visible = !t.closed || unread || (t.awaited && t.thread.includes('/'));
          if (visible && !openObligations.has(t.thread)) threadIds.add(id);
        }
      }
    }

    if (issueAgents) {
      if (agentId) {
        if (issueAgents.has(agentId)) issueIds.add('pending:' + agentId);
      } else {
        for (const aid of issueAgents) {
          if (inScope({ agentId: aid, closedAgentId: null, source: '', id: '', lane: '' })) issueIds.add('pending:' + aid);
        }
      }
    }

    return {
      now: nowCount,
      threads: threadIds.size,
      backlog: backlog.count,
      backlogCue: backlog.cue,
      fyi,
      unread: unreadIds.size,
      issues: issueIds.size,
    };
  }

  const cache = new Map();
  return {
    counts: computeFor(inScope, null),
    agentCounts(id) {
      if (!id) return { ...ZERO_COUNTS };
      if (!cache.has(id)) cache.set(id, computeFor(it => (it.agentId || it.closedAgentId) === id, id));
      return cache.get(id);
    },
  };
}

export function projectInboxCounts(model, opts = {}) {
  if (inboxProjector && model) {
    const res = inboxProjector(model, opts);
    if (res && typeof res.agentCounts === 'function') {
      // Derive the tint and late count from the same projected roots as the number on the pill.
      const high = new Set(), late = new Map();
      for (const topic of res.sections?.backlog || []) {
        const card = topic.card;
        if (!card) continue;
        for (const key of [null, topic.agentId || topic.closedAgentId || '']) {
          if (card.priority === 'high') high.add(key);
          if (isActiveWork(card) && isLateWork(card)) late.set(key, (late.get(key) || 0) + 1);
        }
      }
      const cue = id => backlogCue(high.has(id), late.get(id));
      return {
        counts: normalizeCounts(res.counts, cue(null)),
        agentCounts: id => normalizeCounts(res.agentCounts(id), cue(id)),
      };
    }
  }
  return fallbackProjectInbox(model, opts);
}

// Choice 5 (Option A): highest-priority active section for an agent's scoped coordination view.
export function pickAgentFocusTab(counts) {
  if (!counts) return 'threads';
  if (counts.now > 0) return 'now';
  if (counts.threads > 0 || counts.unread > 0) return 'threads';
  if (counts.backlog > 0) return 'backlog';
  if (counts.fyi > 0) return 'fyi';
  return 'threads';
}

// Returns the newest unread reply target in scope (or for a specific agent), or null when none exists.
export function firstUnreadTopic(model, { agentId = null, inScope = () => true, obscure = false } = {}) {
  if (!model || obscure) return null;
  const candidates = [];
  const topics = inboxTopics(model.inbox);
  if (topics) {
    for (const t of topics) {
      if (!topicUnread(t) || !topicMatchesScope(model, t, inScope, agentId)) continue;
      const itemKey = topicItemKey(t) || null;
      const topicId = t.topicId || t.topic_id || itemKey || t.thread || t.id || null;
      candidates.push({
        topicId,
        itemKey,
        agentId: topicAgentId(t),
        thread: t.thread || itemKey || null,
        at: Number(t.replied || t.unread_at || t.updated_at || t.asked || 0),
      });
    }
  }
  for (const t of talks()) {
    if (!isUnread(t) || !talkMatchesScope(model, t, inScope, agentId)) continue;
    const itemKey = t.thread.includes('/') ? t.thread : null;
    candidates.push({
      topicId: itemKey || t.thread || null,
      itemKey,
      agentId: t.agent || null,
      thread: t.thread || null,
      at: Number(t.replied || t.asked || 0),
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.at - a.at);
  return candidates[0];
}

export function itemStateText(it) {
  if (!it.state) return '';
  return it.stateDetail ? it.state + ' ' + it.stateDetail : it.state;
}

// What there is to say about an item besides its title, one fact at a time.
export function itemFacts(it, priority = true) {
  const parts = [];
  const st = itemStateText(it);
  const bareAckState = it.role === 'acknowledgment' && !it.stateDetail &&
    (it.state === 'awaiting-user' || it.state === 'open');
  if (st && !bareAckState) parts.push(st);
  if (it.overdue) parts.push('overdue');
  if (it.due) parts.push(dueWord(it.state) + ' ' + formatCalendarDay(it.due) + (Number.isFinite(it.dueAt) ? ' · ' + formatTimeHHMM(it.dueAt) : ''));
  if (priority && (it.priority === 'high' || it.priority === 'low')) parts.push(it.priority + ' priority');
  if (it.blocked && it.state !== 'blocked') parts.push('blocked');
  if (it.kind) parts.push(it.kind);
  return parts;
}
export const itemMeta = it => itemFacts(it).join(' · ');

// How a reply finds its way back to this card. The short id is enough, unless its agent has two cards with that id.
export function replyLine(it, items) {
  const twin = items.some(other => other.id === it.id && other.agentId === it.agentId && other.source !== it.source);
  return `${twin ? it.source + '/' : ''}${it.id}`;
}
