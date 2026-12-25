// Tier routing, sorting and browser-local Seen and Snooze state.

import { deliveryDay, dueWord, matchesLegacyNowSnooze, svg, store, validHttpsUrl } from './util.js';
import { groupOf } from './state.js';

const KEY = 'agents-map.seen.v1';
const ITEM = 'item:';
const SNOOZE = 'agents-map.snooze.v1';
const ACK_SEEN_KEY = 'agents-map.ack-seen.v1';
const snoozeKeys = new WeakMap();
const ackKeys = new WeakMap();

function load(key = KEY) {
  const v = store('local', key);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

export const isResolvedReply = it => Boolean(it?.reply && it.reply.kind !== 'ask');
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
// What every Backlog pill and tab counts: decisions plus active work, and the words
// behind an amber tint ('' for none).
export function backlogSummary(topNow, topLater, teamItems) {
  const work = teamItems.filter(isActiveWork), late = work.filter(isLateWork).length;
  const high = hasHighPriorityBacklog(topLater) || work.some(it => it.priority === 'high');
  return {
    count: activeBacklogCount(topNow, topLater) + work.length,
    cue: [high && 'high priority', late && late + ' late'].filter(Boolean).join(', '),
  };
}

export function ackPayload(items) {
  return items.filter(it => it.role === 'acknowledgment' && it.content_hash)
    .map(it => ({source: it.source, id: it.id, hash: it.content_hash}));
}

const morningIn = (now, days) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9).getTime();

// value: null, false or undefined unsnoozes; 'hour' is an hour from now; 'day' (or 'tomorrow') is tomorrow at 09:00
// local; 'week' is seven days from today at 09:00 local; a number is an epoch in ms (NaN or 0 never unsnoozes).
// Returns true when the snooze was saved or cleared, false (storage untouched) when the item is
// unknown or the time is not strictly in the future.
export function setSnooze(it, value) {
  const pair = snoozeKeys.get(it);
  if (!pair) return false;
  let until = null;
  if (value || typeof value === 'number') {
    const now = new Date();
    until = value === 'hour' ? now.getTime() + 3600000
      : value === 'day' || value === 'tomorrow' ? morningIn(now, 1)
      : value === 'week' ? morningIn(now, 7)
      : typeof value === 'number' ? value : NaN;
    if (!Number.isFinite(until) || until <= Date.now()) return false;
  }
  // Stamp the signature of the version the user saw: non-material edits keep it,
  // while an unseen material edit resurfaces the task on rebuild.
  const [key, sig] = pair, saved = load(SNOOZE);
  if (until === null) delete saved[key];
  else saved[key] = { until, sig };
  store('local', SNOOZE, Object.keys(saved).length ? saved : null);
  return true;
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
  if (k.indexOf(ITEM) !== 0) return null;
  try {
    const parsed = JSON.parse(k.slice(ITEM.length));
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0]) return parsed[0];
  } catch (e) { /* malformed key */ }
  return '';
}

const byRecordDate = (a, b) => b.recordDate.localeCompare(a.recordDate) ||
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
const laterRank = it => it.due ? 0 : it.stale ? 2 : 1;
const compareLater = (a, b) => Number(isResolvedReply(a)) - Number(isResolvedReply(b)) || laterRank(a) - laterRank(b) || (a.due
  ? (a.entersNow || a.due).localeCompare(b.entersNow || b.due) || a.id.localeCompare(b.id)
  : prioRank(a) - prioRank(b) || newestFirst(a, b));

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

// The first message between two agents, on the card of the one that sent it.
const bridgeItem = (from, to, raw, obscure) => askItem(from, raw.created_at, obscure, {id: raw.id, source: 'bridge:request',
  bridge: true, title: 'Allow bridge: ' + from.label + ' ↔ ' + to.label, summary: raw.pending_preview});

const tiers = ['now', 'ack', 'later', 'coming', 'team'];
const comparators = { now: compareNow, ack: newestFirst, later: compareLater };
const itemField = tier => tier + 'Items';

export function applyCollections(collections, agents, allById, obscure, bridges = []) {
  return normalizeCollections(collections, agents, allById, obscure, false, bridges);
}

export function projectCollections(collections, agents) {
  const stubs = (Array.isArray(agents) ? agents : []).filter(a => a?.id).map(a => ({...a, win: a.ws ? {id: a.ws} : null}));
  return normalizeCollections(collections, stubs, new Map(stubs.map(a => [a.id, a])), false, true);
}

function normalizeCollections(collections, agents, allById, obscure, readOnly, bridges = []) {
  const s = load(), live = new Set(), snoozes = load(SNOOZE), activeSnoozes = new Set(), now = Date.now();
  const ackSeenMap = load(ACK_SEEN_KEY), liveAck = new Set(), authoritative = new Set();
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
        choices, impact, chat_only, image, prev_image, preview, preview_name, reply,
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
        chatOnly: Boolean(chat_only),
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
        reply: reply ? (obscure ? {kind: reply.kind, choice: '', summary: 'Replied', replied_at: reply.replied_at} : reply) : null,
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
        if (Number.isFinite(saved?.until) && saved.until > now) {
          const legacy = !now_reason && !raw.now_flag && sigPrio(raw.priority) === '' && (raw.lead == null || raw.lead === 14) && !Number.isFinite(raw.due_at) &&
            saved.sig === JSON.stringify([raw.due || '', title || '', state_raw || '']);
          const legacyNow = raw.now_flag && !now_reason && matchesLegacyNowSnooze(saved.sig, sig);
          if (!readOnly && (legacy || legacyNow) && saved.sig !== sig) {
            saved.sig = sig;
            migratedSnooze = true;
          }
          if (legacy || legacyNow || saved.sig === sig) {
            it.snoozedUntil = saved.until;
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
    allComing: buckets.coming, allTeam: buckets.team };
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
    const active = Number.isFinite(snoozes[k]?.until) && snoozes[k].until > now;
    if (active) {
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

export function markAckSeen(a) {
  if (!a || !a.ackItems || !a.ackItems.length) return;
  const saved = load(ACK_SEEN_KEY), keys = new Set();
  a.ackItems.forEach(function (it) {
    const ak = ackKeys.get(it);
    if (ak) { saved[ak] = true; keys.add(ak); }
    it.ackSeen = true;
  });
  store('local', ACK_SEEN_KEY, saved);
  a.unseenAcks = false;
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
  return `Start every reply about this with the line "Re: ${twin ? it.source + '/' : ''}${it.id}".`;
}
