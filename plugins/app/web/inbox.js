// Pure inbox projection: one canonical topicId and one primary home per subject across
// Now, Backlog, FYI, Snoozed, and Settled. No DOM or side effects.

import { app, groupOf } from './state.js';
import { hostOfId, hostTitle, t3Env } from './util.js';
import { activeWork, activeTopicSnooze, backlogCue, clearTopicSnooze, compareLater, isActiveWork, isDismissedReply, isLateWork, isResolvedReply, topicSnooze, topUserItems } from './attention.js';
import { chatTitle } from './threads.js';
import { isUnread as defaultIsUnread, talkKey, talks as defaultTalks } from './marks.js';

export const FLAT_THRESHOLD = 24;
export const BACKLOG_PREVIEW = 6;
export const FYI_GROUPS_PREVIEW = 5;
export const FYI_ITEMS_PREVIEW = 5;
export const PAGE_SIZE = 30;

const CANONICAL_RE = /^(?:card|chat|q|launch|bridge):/;
const UNSETTLEABLE_DELIVERIES = new Set([
  'checking', 'sending', 'queued', 'failed', 'uncertain',
  'not_started', 'record_sync_error', 'ack_pending', 'ack_failed',
]);

/* ---------- canonical topic identity ---------- */
export function topicIdFor(item) {
  if (!item) return '';
  if (typeof item === 'string') return CANONICAL_RE.test(item) ? item : (item.includes('/') ? 'card:' + item : 'chat:' + item);
  const direct = item.topic_id || item.topicId;
  if (typeof direct === 'string' && CANONICAL_RE.test(direct)) return direct;

  if (item.launch || item.kind === 'launch' || item.source === 'launch') {
    const op = item.opId || item.op_id || item.requestId || item.id || '';
    return 'launch:' + op;
  }
  if (item.question || item.source === 't3:question' || item.source === 'minibrain:question' || item.kind === 'question') {
    const agent = item.agentId || item.agent || '';
    const ref = item.pending_interaction_id || item.ref || item.id || '';
    return `q:${agent}:${ref}`;
  }
  if (item.bridge || item.source === 'bridge:request' || item.kind === 'bridge') {
    return 'bridge:' + (item.id || '');
  }
  if (item.talk && typeof item.talk === 'object') {
    if (typeof item.talk.topic_id === 'string' && CANONICAL_RE.test(item.talk.topic_id)) return item.talk.topic_id;
    const thread = String(item.talk.thread || item.id || '');
    return thread.includes('/') ? 'card:' + thread : 'chat:' + thread;
  }
  if (typeof item.card_key === 'string' && item.card_key) {
    return 'card:' + item.card_key;
  }
  if (typeof item.thread === 'string' && item.thread && !item.source) {
    return item.thread.includes('/') ? 'card:' + item.thread : 'chat:' + item.thread;
  }
  if (typeof item.source === 'string' && item.source.startsWith('talk:')) {
    const id = String(item.id || '');
    return id.includes('/') ? 'card:' + id : 'chat:' + id;
  }
  if (typeof item.source === 'string' && item.source && item.id != null && item.id !== '') {
    return `card:${item.source}/${item.id}`;
  }
  if (typeof item.key === 'string' && item.key) {
    if (item.kind === 'chat' && !item.key.includes('/')) return 'chat:' + item.key;
    return item.key.includes('/') ? 'card:' + item.key : 'chat:' + item.key;
  }
  if (item.id != null && item.id !== '') {
    const id = String(item.id);
    return id.includes('/') ? 'card:' + id : 'chat:' + id;
  }
  return '';
}

export function cardKeyOfTopic(topicId) {
  return typeof topicId === 'string' && topicId.startsWith('card:') ? topicId.slice(5) : '';
}

// The server reports the strongest unresolved delivery across all sends in a thread.
// A success on a different send cannot clear it.
function deliveryCode(raw) {
  const code = String(raw || '').toLowerCase();
  if (code === 'saved_not_started') return 'not_started';
  return UNSETTLEABLE_DELIVERIES.has(code) ? code : '';
}

function topicDelivery(t, pending, followed, talkStatuses, generated) {
  const talk = t.talk, agent = t.agentId || t.closedAgentId;
  const server = deliveryCode(talk?.delivery) || deliveryCode(t.inboxRecord?.delivery);
  const key = talk || {agent, env: t.agentEnv, thread: t.cardKey};
  const local = talkStatuses?.get(talkKey(key));
  const sameOwner = !followed?.agentId || (followed.agentId === agent && followed.agentEnv === t.agentEnv);
  // A later graph that covers the same send supersedes a cached receipt, even after a queued turn starts.
  const covered = at => talk?.asked >= Math.floor(at) && generated > at;
  const cached = local && !covered(local.at) ? deliveryCode(local.status) : '';
  const receipt = sameOwner && followed && !covered(followed.followedAt) ? deliveryCode(followed.status) : '';
  return deliveryCode(pending?.status) || cached || receipt || server || deliveryCode(talk?.status) ||
    (t.launchState === 'uncertain' ? 'uncertain' : t.launchState === 'starting' ? 'sending' : '');
}

/* ---------- settle eligibility gate (Choice 3 & 4 Option A) ---------- */
export function canSettleTopic(topic) {
  if (!topic || typeof topic !== 'object') return { ok: false, reason: 'unavailable' };
  if (topic.obfuscated || topic.sourceUnavailable || topic.inboxUnavailable) {
    return { ok: false, reason: 'unavailable' };
  }
  if (topic.dismissed || topic.disposition === 'settled' || topic.section === 'settled') {
    return { ok: false, reason: 'already_settled' };
  }
  const delivery = deliveryCode(topic.deliveryStatus) || deliveryCode(topic.delivery) || deliveryCode(topic.status);
  if (topic.sending || topic.busy || delivery === 'checking' || delivery === 'sending') {
    return { ok: false, reason: 'sending' };
  }
  if (topic.queued || delivery === 'queued') {
    return { ok: false, reason: 'queued' };
  }
  if (topic.failed || delivery === 'failed') {
    return { ok: false, reason: 'failed' };
  }
  if (topic.uncertain || topic.notStarted || topic.ackPending || topic.ackFailed || topic.hasIssue || UNSETTLEABLE_DELIVERIES.has(delivery)) {
    const reason = topic.ackFailed ? 'ack_failed'
      : topic.ackPending ? 'ack_pending'
      : topic.notStarted ? 'not_started'
      : UNSETTLEABLE_DELIVERIES.has(delivery) ? delivery : 'uncertain';
    return { ok: false, reason };
  }
  if (topic.isSending) return { ok: false, reason: 'sending' };
  if (topic.reopenPending) return { ok: false, reason: 'reopening' };
  if (topic.needsReview) return { ok: false, reason: 'needs_review' };
  if (topic.hasOpenObligation || topic.isBridge || topic.isQuestion || topic.isOpenFyi || topic.isOpenDecision) {
    return { ok: false, reason: 'open_obligation' };
  }
  if (topic.state === 'awaiting-user' && !topic.resolved && !topic.done) {
    return { ok: false, reason: 'open_obligation' };
  }
  if (topic.section === 'now' || topic.section === 'fyi' || topic.section === 'snoozed') {
    return { ok: false, reason: 'open_obligation' };
  }
  if (topic.section === 'backlog' && !topic.conversation) {
    return { ok: false, reason: 'not_following' };
  }
  if (topic.hasDraft || topic.hasAttachment || topic.hasPins || topic.preparingAttachment) {
    return { ok: false, reason: 'unsent_draft' };
  }
  return { ok: true };
}

/* ---------- helpers ---------- */
const itemKey = it => `${it.source}/${it.id}`;
const lastWord = t => Math.max(Number(t?.asked) || 0, Number(t?.replied) || 0);

// A conversation the reader can answer, settle or snooze. All but the general chat are in Backlog.
export const isConversation = t => !!t.conversation;

const UNREAD_IN = { now: 'unreadNow', backlog: 'unreadBacklog' };

function emptyAgentCounts() {
  return { now: 0, backlog: 0, fyi: 0, unread: 0, unreadNow: 0, unreadBacklog: 0, issues: 0 };
}

function countAgentTopic(counts, {section, unread, hasIssue, finished}) {
  if (section === 'settled' || section === 'backlogContext' || finished) return;
  if (section === 'now' || section === 'backlog' || section === 'fyi') counts[section]++;
  if (unread) {
    counts.unread++;
    if (UNREAD_IN[section]) counts[UNREAD_IN[section]]++;
  }
  if (hasIssue) counts.issues++;
}

// An older environment's thread is still readable in the general inbox.
function topicOwnerId(t, allById) {
  const id = t.agentId || t.closedAgentId;
  const live = allById.get(id);
  return live && t3Env(live) !== (t.agentEnv || '') ? null : id;
}

// Chats can outlive the View that opened them. Index the current projection once,
// before View filters and after local changes (including a pending Settle or Undo).
export function topicsForChats(projection, allById) {
  const byAgent = new Map();
  for (const t of projection.allByTopic.values()) {
    const id = topicOwnerId(t, allById);
    if (!id) continue;
    let summary = byAgent.get(id);
    if (!summary) byAgent.set(id, summary = {...emptyAgentCounts(), high: false, late: 0});
    countAgentTopic(summary, t);
    if (t.section === 'backlog' && t.card) {
      if (t.card.priority === 'high' && !t.resolved) summary.high = true;
      if (isActiveWork(t.card) && isLateWork(t.card)) summary.late++;
      summary.backlogCue = backlogCue(summary.high, summary.late);
    }
    if (!t.agentId) continue;
    if (t.hasIssue) summary.issueTopic ??= t;
    if (t.isQuestion && t.section === 'now') summary.question ??= t;
    if (t.unread) summary.unreadTopic = true;
    if (t.hasDraft || t.hasAttachment || t.preparingAttachment) (summary.drafts ??= []).push(t);
    if (t.hasPins) summary.hasPins = true;
    if (t.queued || t.isSending) summary.sending = true;
  }
  return byAgent;
}

function emptyProjection() {
  return {
    byTopic: new Map(),
    allByTopic: new Map(),
    promotedChats: new Map(),
    sections: { now: [], done: [], backlog: [], fyi: [], snoozed: [], settled: [], backlogContext: [] },
    preview: {
      compact: false, totalOrdinary: 0,
      now: { shown: [], hidden: 0 },
      backlog: { shown: [], hidden: 0, high: [], dueThisWeek: [], hiddenHigh: [], hiddenLate: [] },
      fyi: { shown: [], hidden: 0, groups: [], shownGroups: [], hiddenGroups: 0, hiddenItems: 0 },
    },
    counts: { now: 0, backlog: 0, fyi: 0, unread: 0, issues: 0, snoozed: 0, settled: 0 },
    projects: [],
    agentCounts: () => emptyAgentCounts(),
    totalVisible: 0,
  };
}

function ownerLabelOf(it, allById) {
  if (!it) return '';
  return it.agentName || (it.closedAgentId && allById.get(it.closedAgentId)?.name) || it.lane || it.sourceTitle || '';
}

function projectNameOf(it, agent, masked) {
  if (masked) return '';
  if (it?.projectName) return String(it.projectName).trim();
  if (it?.project) return String(it.project).trim();
  if (agent?.win) return String(groupOf(agent.win.id)?.name || agent.win.name || '').trim();
  return String(it?.sourceTitle || '').trim();
}

function resolveAgentStrict(allById, agentId, expectedEnv = null) {
  if (!agentId) return null;
  const agent = allById.get(agentId) || null;
  if (!agent) return null;
  if (expectedEnv !== null && t3Env(agent) !== expectedEnv) return null;
  return agent;
}

function nestScopedRoots(nowItems, laterItems) {
  const owners = new Map();
  for (const it of [...nowItems, ...laterItems]) {
    const owner = it.agentId || it.closedAgentId || '';
    if (!owners.has(owner)) owners.set(owner, { now: [], later: [] });
    owners.get(owner)[it.tier === 'now' ? 'now' : 'later'].push(it);
  }
  const roots = new Map();
  for (const { now, later } of owners.values()) {
    const { topNow, topLater } = topUserItems(now, later);
    for (const it of [...topNow, ...topLater]) roots.set(itemKey(it), it);
  }
  const ranked = items => items.map(it => roots.get(itemKey(it))).filter(Boolean);
  return { topNow: ranked(nowItems), topLater: ranked(laterItems) };
}

function partitionNestedTree(children, checkResolved, resolvedOut, seenResolved, activeChildrenMap) {
  if (!children?.length) return [];
  const kept = [];
  for (const child of children) {
    const k = itemKey(child);
    const nextKids = partitionNestedTree(child.nestedChildren, checkResolved, resolvedOut, seenResolved, activeChildrenMap);
    activeChildrenMap.set(child, nextKids);
    if (checkResolved(child)) {
      if (!seenResolved.has(k)) {
        seenResolved.add(k);
        resolvedOut.push(child);
      }
      for (const grand of nextKids) kept.push(grand);
    } else {
      kept.push(child);
    }
  }
  return kept;
}

function isMateriallyWoken(topic, checkUnread) {
  if (topic.hasOpenObligation || topic.isBridge || topic.isQuestion || topic.isOpenFyi || topic.isOpenDecision) return true;
  if (topic.hasIssue || topic.isSending) return true;
  if (topic.wokeReason) return true;
  if (topic.localFollowed) return true;
  const settledCursor = Math.max(Number(topic.settledCursor) || 0, Number(topic.settledAt) || 0);
  if (topic.talk && checkUnread(topic.talk, topic.topicId)) {
    const replied = Number(topic.talk.replied) || 0;
    if (!settledCursor || replied > settledCursor) return true;
  }
  return false;
}

function threadBand(t) {
  if (t.hasIssue) return 0;
  if (t.unread) return 1;
  if (t.isSending || t.queued) return 2;
  if (t.awaited || t.kind === 'launch' || t.kind === 'question-follow') return 3;
  if (t.sourceStatus === 'in-progress' || t.sourceStatus === 'blocked' || t.resolved) return 4;
  return 5;
}

function computeStatusLabel(t) {
  if (t.deliveryStatus === 'checking') return 'Checking';
  if (t.deliveryStatus === 'sending') return 'Sending';
  if (t.deliveryStatus === 'queued' || t.queued) return 'Queued';
  if (t.deliveryStatus === 'failed') return 'Not sent';
  if (t.deliveryStatus === 'uncertain') return 'Delivery uncertain';
  if (t.deliveryStatus === 'not_started') return 'Saved · did not start';
  if (t.deliveryStatus === 'ack_failed') return 'Ack failed';
  if (t.deliveryStatus === 'ack_pending') return 'Ack pending';
  if (t.deliveryStatus === 'record_sync_error') return 'Not marked answered';
  if (t.kind === 'launch') return t.launchState === 'uncertain' ? 'Launch uncertain' : 'Starting session';
  if (t.kind === 'question-follow') return 'Answer recorded';
  if (t.section === 'settled') return t.dismissed ? 'Dismissed' : 'Settled';
  if (t.section === 'snoozed') return 'Snoozed';
  if (t.dismissed) return 'Dismissed';
  if (t.resolved && t.card?.tier !== 'team') return t.card?.reply?.waiting ? 'Waiting' : 'Answered';
  if (t.card?.tier === 'team') {
    if (t.card.state === 'blocked') return 'Blocked';
    if (t.card.state === 'in-progress') return 'In progress';
    return t.card.state ? t.card.state.replace('-', ' ') : 'Active';
  }
  if (t.sourceStatus === 'done') return 'Done';
  if (t.sourceStatus === 'missing' || t.sourceStatus === 'removed') return 'Closed';
  if (t.sourceStatus === 'unconfirmed') return 'Source unavailable';
  if (t.awaited) return 'Waiting';
  if (t.talk?.closed && !t.isChat) return 'Done';
  return '';
}

function matchesQuery(t, q) {
  if (!q) return true;
  const hay = [
    t.title, t.agentName, t.projectName, t.topicId, t.cardKey,
    t.summary, t.statusLabel, t.kind, t.card?.state, t.card?.lane,
  ].filter(Boolean).join(' ').toLowerCase();
  return hay.includes(q);
}

function buildFyiGroups(items, allById) {
  const groups = [], byKey = new Map();
  for (const t of items) {
    const it = t.card || t;
    const key = t.agentId ? `a:${t.agentId}:${t.agentEnv || ''}`
      : t.closedAgentId ? `c:${t.closedAgentId}:${t.agentEnv || ''}`
      : `s:${t.agentName || it.sourceTitle || it.source || 'other'}`;
    let g = byKey.get(key);
    if (!g) {
      const live = t.agentId ? allById.get(t.agentId) : null;
      g = {
        key,
        agentId: t.agentId || null,
        agentEnv: t.agentEnv || '',
        name: t.agentName || ownerLabelOf(it, allById) || 'Unassigned',
        abbr: t.agentAbbr || live?.abbr || '',
        cliClass: t.agentCliClass || live?.cliClass || '',
        items: [],
        unseenCount: 0,
        unreadCount: 0,
        issueCount: 0,
        sendingCount: 0,
      };
      byKey.set(key, g);
      groups.push(g);
    }
    g.items.push(t);
    if (t.freshAck || (t.card && !t.card.ackSeen)) g.unseenCount++;
    if (t.unread) g.unreadCount++;
    if (t.hasIssue) g.issueCount++;
    if (t.isSending) g.sendingCount++;
  }
  return groups;
}

function sliceWithProtected(list, limit, isProtected) {
  if (!Number.isFinite(limit) || list.length <= limit) return { shown: list, hidden: 0 };
  const shown = [];
  let ordinary = 0;
  for (const item of list) {
    if (isProtected(item)) {
      shown.push(item);
    } else if (ordinary < limit) {
      shown.push(item);
      ordinary++;
    }
  }
  return { shown, hidden: Math.max(0, list.length - shown.length) };
}

/* ---------- main projection ---------- */
export function projectInbox(model, {
  agentId = null,
  project = null,
  query = '',
  expanded = {},
  inScope = null,
  reveal = null,
  graph = null,
  inbox = null,
  talks = null,
  freshTalks = null,
  pendingLaunches = null,
  questionFollows = null,
  chatTitles = null,
  isUnread = null,
  isResolved = null,
  isDismissed = null,
  pendingByTopic = null,
  talkStatuses = null,
  draftsByTopic = null,
  held = null,
  freshAcks = null,
  ackPending = null,
  localSettled = null,
  localFollowed = null,
  history = null,
  obfuscate = null,
} = {}) {
  if (!model?.attention) return emptyProjection();

  const masked = obfuscate ?? !!app.ui?.obfuscate;
  const allById = model.allById || new Map();
  const byId = model.byId || allById;
  const inboxState = inbox ?? model.inbox ?? graph?.inbox ?? app.graph?.inbox ?? null;
  const inboxTopics = (inboxState && typeof inboxState.topics === 'object' && inboxState.topics) || {};
  const watchedStatus = (inboxState && typeof inboxState.watched_status === 'object' && inboxState.watched_status) || {};
  const checkDismissed = isDismissed || isDismissedReply;
  const checkResolved = isResolved || isResolvedReply;
  const checkUnread = masked ? () => false : (isUnread || ((t, tid) => defaultIsUnread(t, tid)));
  const rawTalks = masked ? [] : (talks ?? model.threads ?? defaultTalks() ?? []);

  const defaultInScope = it => {
    if (it.agentId) return byId.has(it.agentId) || allById.get(it.agentId)?.win?.removed === true;
    if (it.closedAgentId) return !byId.size || byId.has(it.closedAgentId) || !allById.has(it.closedAgentId);
    return true;
  };
  const scopeFn = inScope || defaultInScope;

  const { allNow = [], allLater = [], allAck = [], allTeam = [], allComing = [] } = model.attention;
  const { topNow, topLater } = nestScopedRoots(allNow, allLater);

  const activeChildrenMap = new WeakMap();
  const resolvedCards = [];
  const seenResolved = new Set();
  const openNow = [];
  const openSnoozed = [];
  const openLater = [];

  const routePromoted = kid => {
    if (kid.tier === 'now') {
      if (kid.snoozedUntil) openSnoozed.push(kid);
      else openNow.push(kid);
    } else {
      openLater.push(kid);
    }
  };

  for (const it of topNow) {
    const k = itemKey(it);
    const openKids = partitionNestedTree(it.nestedChildren, checkResolved, resolvedCards, seenResolved, activeChildrenMap);
    activeChildrenMap.set(it, openKids);
    if (checkResolved(it)) {
      if (!seenResolved.has(k)) { seenResolved.add(k); resolvedCards.push(it); }
      for (const kid of openKids) routePromoted(kid);
    } else if (it.snoozedUntil) {
      openSnoozed.push(it);
    } else {
      openNow.push(it);
    }
  }
  for (const it of topLater) {
    const k = itemKey(it);
    const openKids = partitionNestedTree(it.nestedChildren, checkResolved, resolvedCards, seenResolved, activeChildrenMap);
    activeChildrenMap.set(it, openKids);
    if (checkResolved(it)) {
      if (!seenResolved.has(k)) { seenResolved.add(k); resolvedCards.push(it); }
      for (const kid of openKids) routePromoted(kid);
    } else {
      openLater.push(it);
    }
  }

  // Canonical topic map: each topicId has exactly ONE entry.
  const allTopics = new Map();

  function upsertCardTopic(it, { resolved = false, contextual = false } = {}) {
    const tid = topicIdFor(it);
    if (!tid) return null;
    const liveAgent = it.agentId ? allById.get(it.agentId) || null : null;
    const closedAgent = !liveAgent && it.closedAgentId ? allById.get(it.closedAgentId) || null : null;
    const env = t3Env(liveAgent || closedAgent);
    const cKey = itemKey(it);
    const dismissed = Boolean(resolved && checkDismissed(it));
    const topic = {
      topicId: tid,
      cardKey: it.question || it.bridge ? '' : cKey,
      itemKey: cKey,
      kind: it.question ? 'question' : it.bridge ? 'bridge' : it.tier === 'ack' ? 'fyi' : 'task',
      card: it,
      nestedChildren: activeChildrenMap.get(it) || it.nestedChildren || [],
      talk: null,
      inboxRecord: inboxTopics[tid] || null,
      title: it.title || '',
      summary: masked ? '' : (dismissed ? (it.nowReason || it.summary || it.next || '') : (it.reply?.summary || it.nowReason || it.summary || it.next || '')),
      agentId: liveAgent?.id || null,
      closedAgentId: !liveAgent ? (it.closedAgentId || null) : null,
      agentEnv: env,
      agentName: ownerLabelOf(it, allById),
      agentAbbr: it.agentAbbr || liveAgent?.abbr || '',
      agentCliClass: it.agentCliClass || liveAgent?.cliClass || '',
      host: liveAgent?.host || closedAgent?.host || (it.agentId ? hostOfId(it.agentId) : ''),
      projectName: projectNameOf(it, liveAgent || closedAgent, masked),
      isChat: false,
      isQuestion: !!it.question,
      isBridge: !!it.bridge,
      isOpenFyi: it.tier === 'ack' && !ackPending?.has?.(cKey),
      isOpenDecision: (it.tier === 'now' || it.tier === 'later') && !it.question && !it.bridge && !resolved,
      resolved: !!resolved,
      dismissed,
      contextual: !!contextual,
      snoozedUntil: it.snoozedUntil || null,
      sourceStatus: watchedStatus[cKey] || (it.tier === 'team' ? (it.state || 'in-progress') : 'open'),
      freshAck: it.tier === 'ack' && (!it.ackSeen || !!freshAcks?.has?.(cKey)),
      eventAt: Number(it.reply?.replied_at ? Date.parse(it.reply.replied_at) / 1000 : 0) || Number(it.recordAt) || 0,
      inScopeHint: scopeFn(it),
    };
    allTopics.set(tid, topic);
    return topic;
  }

  for (const it of openNow) upsertCardTopic(it);
  for (const it of openSnoozed) upsertCardTopic(it);
  for (const it of resolvedCards) upsertCardTopic(it, { resolved: true });
  for (const it of allAck) upsertCardTopic(it);
  for (const it of openLater) upsertCardTopic(it);
  for (const it of activeWork(allTeam)) upsertCardTopic(it);
  for (const it of allComing) if (!allTopics.has(topicIdFor(it))) upsertCardTopic(it, { contextual: true });
  for (const it of allTeam) if (!isActiveWork(it) && !allTopics.has(topicIdFor(it))) upsertCardTopic(it, { contextual: true });

  // Merge talks (B16: verify both agent id AND T3 environment on every join!).
  const listedKeys = new Set(rawTalks.map(talkKey));
  // When the server renames a standalone chat to a card, its old read receipt
  // must not resurrect a second row. Never guess between matching collections.
  const promotedChats = new Map(), renamedReceipts = new Set();
  const candidates = new Map();
  for (const it of [...allNow, ...allLater, ...allAck, ...allTeam, ...allComing]) {
    if (!it.agentId || it.question || it.bridge) continue;
    const key = talkKey({agent: it.agentId, env: t3Env(allById.get(it.agentId)), thread: it.id});
    const id = topicIdFor(it);
    if (!candidates.has(key)) candidates.set(key, id);
    else if (candidates.get(key) !== id) candidates.set(key, null);
  }
  for (const talk of rawTalks) {
    if (!talk.thread?.includes('/')) continue;
    const thread = talk.thread.split('/').pop(), key = talkKey({...talk, thread});
    if (listedKeys.has(key) || candidates.get(key) !== topicIdFor(talk)) continue;
    const card = allTopics.get(candidates.get(key));
    if (!card?.card) continue;
    promotedChats.set(key, card);
    renamedReceipts.add('chat:' + thread);
  }
  const combinedTalks = [
    ...(!masked && freshTalks ? [...freshTalks.values()].filter(t => !listedKeys.has(talkKey(t))) : []),
    ...rawTalks,
  ];
  for (const raw of combinedTalks) {
    if (!raw?.thread) continue;
    const fresh = !masked && freshTalks?.get(talkKey(raw));
    const t = fresh?.asked > (raw.asked || 0) ? {...raw, ...fresh,
      delivery: deliveryCode(fresh.delivery) || deliveryCode(fresh.status) || raw.delivery} : raw;
    const baseTid = topicIdFor(t);
    const talkEnv = t.env || '';
    const isCardThread = t.thread.includes('/');
    const existing = allTopics.get(baseTid);
    if (existing) {
      // B16: only attach talk to live card if agent AND T3 env match!
      const liveAgent = existing.agentId ? allById.get(existing.agentId) : null;
      const sameOwner = existing.agentId === t.agent && t3Env(liveAgent) === talkEnv;
      const sameClosed = !existing.agentId && existing.closedAgentId === t.agent && existing.agentEnv === talkEnv;
      if (sameOwner || sameClosed) {
        if (!existing.talk || lastWord(t) >= lastWord(existing.talk)) {
          existing.talk = t;
          existing.eventAt = Math.max(existing.eventAt, lastWord(t));
          if (t.asking_thread_id) existing.askingThreadId = t.asking_thread_id;
          if (t.asking_env) existing.askingEnv = t.asking_env;
        }
        continue;
      }
      // Cross-environment collision (B16): keep as a separate addressed topic so neither substitutes the other.
      const altTid = `chat:${t.agent}@${talkEnv}:${t.thread}`;
      const altAgent = resolveAgentStrict(allById, t.agent, talkEnv);
      const title = t.title || chatTitles?.get?.(talkKey(t)) || existing.title || chatTitle('', t.thread.split('/').pop()) || 'Chat';
      allTopics.set(altTid, {
        topicId: altTid,
        cardKey: isCardThread ? t.thread : '',
        itemKey: `talk:${encodeURIComponent(JSON.stringify([t.agent, talkEnv]))}/${t.thread}`,
        kind: isCardThread ? 'task' : 'chat',
        card: null,
        nestedChildren: [],
        talk: t,
        inboxRecord: inboxTopics[altTid] || null,
        title: masked ? '•••' : title,
        summary: '',
        agentId: altAgent?.id || null,
        closedAgentId: altAgent ? null : t.agent,
        agentEnv: talkEnv,
        agentName: altAgent?.name || '',
        agentAbbr: altAgent?.abbr || '',
        agentCliClass: altAgent?.cliClass || '',
        host: altAgent?.host || hostOfId(t.agent),
        projectName: projectNameOf(t, altAgent, masked),
        isChat: !isCardThread,
        isQuestion: false,
        isBridge: false,
        isOpenFyi: false,
        isOpenDecision: false,
        resolved: false,
        contextual: false,
        snoozedUntil: null,
        sourceStatus: t.source_status || watchedStatus[t.thread] || (t.closed ? 'done' : 'open'),
        freshAck: false,
        eventAt: lastWord(t),
        inScopeHint: scopeFn({ agentId: altAgent?.id || null, closedAgentId: altAgent ? null : t.agent, source: '', id: t.thread }),
      });
      continue;
    }

    const agent = resolveAgentStrict(allById, t.agent, talkEnv);
    const rec = inboxTopics[baseTid] || null;
    const suffix = t.thread.split('/').pop();
    const title = t.title || rec?.title || chatTitles?.get?.(talkKey(t)) || chatTitle('', suffix) || 'Chat';
    const topic = {
      topicId: baseTid,
      cardKey: isCardThread ? t.thread : '',
      itemKey: isCardThread ? t.thread : `talk:${encodeURIComponent(JSON.stringify([t.agent, talkEnv]))}/${t.thread}`,
      kind: isCardThread ? (t.fyi ? 'fyi' : 'task') : 'chat',
      card: null,
      nestedChildren: [],
      talk: t,
      inboxRecord: rec,
      title: masked ? '•••' : title,
      summary: '',
      agentId: agent?.id || null,
      closedAgentId: agent ? null : t.agent,
      agentEnv: talkEnv,
      agentName: agent?.name || rec?.agent_name || '',
      agentAbbr: agent?.abbr || '',
      agentCliClass: agent?.cliClass || '',
      host: agent?.host || hostOfId(t.agent),
      projectName: projectNameOf(rec || t, agent, masked),
      isChat: !isCardThread,
      isQuestion: false,
      isBridge: false,
      isOpenFyi: false,
      isOpenDecision: false,
      resolved: false,
      contextual: false,
      snoozedUntil: null,
      sourceStatus: watchedStatus[t.thread] || t.source_status || (isCardThread ? (t.closed ? 'done' : 'done') : 'chat'),
      freshAck: false,
      eventAt: lastWord(t),
      askingThreadId: t.asking_thread_id || '',
      askingEnv: t.asking_env || '',
      inScopeHint: scopeFn({ agentId: agent?.id || null, closedAgentId: agent ? null : t.agent, source: '', id: t.thread }),
    };
    allTopics.set(baseTid, topic);
  }

  // Merge server inbox.topics records not yet present (e.g. settled topics, pure Ack refs, >200 threads).
  if (!masked) {
    for (const [tid, rec] of Object.entries(inboxTopics)) {
      if (!rec || typeof rec !== 'object') continue;
      if (allTopics.has(tid)) {
        const existing = allTopics.get(tid);
        existing.inboxRecord = rec;
        if (!existing.title && rec.title) existing.title = rec.title;
        if (!existing.projectName && rec.project) existing.projectName = rec.project;
        continue;
      }
      // A live question receipt below also carries the asking thread and environment.
      if (questionFollows?.has(tid)) continue;
      const env = rec.env || rec.target?.env || '';
      const agent = resolveAgentStrict(allById, rec.agent, env || null);
      const cKey = rec.card_key || cardKeyOfTopic(tid);
      allTopics.set(tid, {
        topicId: tid,
        cardKey: cKey,
        itemKey: cKey || tid,
        kind: tid.startsWith('q:') ? 'question-follow' : rec.kind || (tid.startsWith('chat:') ? 'chat' : tid.startsWith('launch:') ? 'launch' : 'task'),
        card: null,
        nestedChildren: [],
        talk: null,
        inboxRecord: rec,
        title: rec.title || chatTitle('', cKey.split('/').pop() || tid.split(':').pop()) || 'Topic',
        summary: '',
        agentId: agent?.id || null,
        closedAgentId: agent ? null : (rec.agent || null),
        agentEnv: env || t3Env(agent),
        agentName: agent?.name || rec.agent_name || '',
        agentAbbr: agent?.abbr || '',
        agentCliClass: agent?.cliClass || '',
        host: agent?.host || (rec.agent ? hostOfId(rec.agent) : ''),
        projectName: projectNameOf(rec, agent, masked),
        isChat: tid.startsWith('chat:'),
        isQuestion: false,
        isBridge: false,
        isOpenFyi: false,
        isOpenDecision: false,
        resolved: false,
        contextual: false,
        snoozedUntil: null,
        sourceStatus: watchedStatus[cKey] || rec.source_status || (rec.disposition === 'settled' ? 'done' : 'done'),
        freshAck: false,
        eventAt: Number(rec.settled_at) || Number(rec.settled_cursor) || Number(rec.updated_at) || 0,
        inScopeHint: scopeFn({ agentId: agent?.id || null, closedAgentId: agent ? null : (rec.agent || null), source: '', id: tid }),
      });
    }
  }

  // Merge live-question follow-ups (A14/A15: question submitted stays in Backlog!).
  if (!masked && questionFollows) {
    for (const [tid, qf] of questionFollows) {
      if (allTopics.has(tid)) continue;
      const agent = resolveAgentStrict(allById, qf.agentId, qf.env ?? null);
      allTopics.set(tid, {
        topicId: tid,
        cardKey: '',
        itemKey: qf.itemKey || tid,
        kind: 'question-follow',
        card: null,
        nestedChildren: [],
        talk: null,
        inboxRecord: inboxTopics[tid] || null,
        questionFollow: qf,
        title: qf.title || 'Question',
        summary: 'Answer recorded',
        agentId: agent?.id || null,
        closedAgentId: agent ? null : (qf.agentId || null),
        agentEnv: qf.env || t3Env(agent),
        agentName: agent?.name || qf.agentName || '',
        agentAbbr: agent?.abbr || qf.agentAbbr || '',
        agentCliClass: agent?.cliClass || qf.agentCliClass || '',
        host: agent?.host || qf.host || (qf.agentId ? hostOfId(qf.agentId) : ''),
        projectName: projectNameOf(qf, agent, masked),
        isChat: false,
        isQuestion: false,
        isBridge: false,
        isOpenFyi: false,
        isOpenDecision: false,
        resolved: true,
        contextual: false,
        snoozedUntil: null,
        sourceStatus: 'recorded',
        freshAck: false,
        eventAt: qf.recordedAt || Math.floor(Date.now() / 1000),
        askingThreadId: qf.askingThreadId || '',
        askingEnv: qf.askingEnv || qf.env || '',
        inScopeHint: scopeFn({ agentId: agent?.id || null, closedAgentId: agent ? null : (qf.agentId || null), source: '', id: tid }),
      });
    }
  }

  // Merge pending new-session launches (D16/D17).
  if (!masked && pendingLaunches) {
    for (const [tid, launch] of pendingLaunches) {
      if (allTopics.has(tid)) continue;
      const agent = launch.agentId ? resolveAgentStrict(allById, launch.agentId, launch.env ?? null) : null;
      allTopics.set(tid, {
        topicId: tid,
        cardKey: '',
        itemKey: tid,
        kind: 'launch',
        card: null,
        nestedChildren: [],
        talk: null,
        inboxRecord: inboxTopics[tid] || null,
        launch,
        launchState: launch.state || 'starting',
        title: launch.title || `New session · ${launch.projectName || hostTitle(launch.host || 't3code')}`,
        summary: launch.notice || '',
        agentId: agent?.id || null,
        closedAgentId: null,
        agentEnv: launch.env || '',
        agentName: agent?.name || launch.projectName || hostTitle(launch.host || 't3code'),
        agentAbbr: agent?.abbr || (launch.host === 'minibrain-agent' ? 'MA' : 'T3'),
        agentCliClass: agent?.cliClass || 'other',
        host: launch.host || 't3code',
        projectName: launch.projectName || '',
        isChat: false,
        isQuestion: false,
        isBridge: false,
        isOpenFyi: false,
        isOpenDecision: false,
        resolved: false,
        contextual: false,
        snoozedUntil: null,
        sourceStatus: launch.state === 'started' ? 'open' : 'starting',
        freshAck: false,
        eventAt: launch.at || Math.floor(Date.now() / 1000),
        inScopeHint: true,
      });
    }
  }

  // Merge localSettled snapshots (so settled items stay browseable even if backend /api/inbox returns 404).
  if (!masked && localSettled) {
    for (const [tid, rec] of localSettled) {
      if (allTopics.has(tid) || !rec?.snapshot) continue;
      const s = rec.snapshot;
      const agent = s.agentId ? resolveAgentStrict(allById, s.agentId, s.agentEnv ?? null) : null;
      allTopics.set(tid, {
        ...s,
        topicId: tid,
        agentId: agent?.id || null,
        closedAgentId: agent ? null : (s.agentId || s.closedAgentId || null),
        inScopeHint: scopeFn({ agentId: agent?.id || null, closedAgentId: agent ? null : (s.agentId || s.closedAgentId || null), source: '', id: tid }),
      });
    }
  }

  // Merge pure local history entries ONLY into settled fallback when not represented anywhere else.
  if (!masked && Array.isArray(history)) {
    for (const h of history) {
      if (!h?.key) continue;
      const tid = topicIdFor(h);
      if (!tid || allTopics.has(tid)) continue;
      const agent = resolveAgentStrict(allById, h.agentId, h.agentEnv ?? null);
      allTopics.set(tid, {
        topicId: tid,
        cardKey: h.key.includes('/') ? h.key : '',
        itemKey: h.key,
        kind: h.kind || 'task',
        card: null,
        nestedChildren: [],
        talk: null,
        inboxRecord: null,
        historyEntry: h,
        title: h.title || 'Item',
        summary: h.outcome || '',
        agentId: agent?.id || null,
        closedAgentId: agent ? null : (h.agentId || null),
        agentEnv: h.agentEnv || t3Env(agent),
        agentName: agent?.name || h.agentName || '',
        agentAbbr: agent?.abbr || h.agentAbbr || '',
        agentCliClass: agent?.cliClass || h.agentCliClass || '',
        host: agent?.host || (h.agentId ? hostOfId(h.agentId) : ''),
        projectName: projectNameOf(h, agent, masked),
        isChat: h.kind === 'chat',
        isQuestion: false,
        isBridge: false,
        isOpenFyi: false,
        isOpenDecision: false,
        resolved: false,
        contextual: false,
        snoozedUntil: null,
        sourceStatus: 'done',
        freshAck: false,
        legacySettled: true,
        eventAt: Number.isFinite(h.at) ? h.at / 1000 : 0,
        inScopeHint: scopeFn({ agentId: agent?.id || null, closedAgentId: agent ? null : (h.agentId || null), source: '', id: h.key }),
      });
    }
  }

  // A closed dismissal can have neither a conversation nor a local history row.
  const savedDecisions = masked ? {} : graph?.decisions || {};
  for (const [key, decision] of Object.entries(savedDecisions)) {
    if (decision.kind !== 'dismissal' || allTopics.has('card:' + key)) continue;
    const [source, id] = key.split('/');
    const topic = upsertCardTopic({source, id, title: (decision.question || decision.asked).title || id,
      reply: decision}, {resolved: true});
    topic.card = null;
    topic.sourceStatus = 'done';
  }

  // Enrich every topic with delivery, draft, unread, disposition, and assign its single primary home!
  // A nested card has no row of its own, but its conversation does.
  const openCards = new Map();
  for (const it of [...allNow, ...allLater, ...allTeam, ...allComing]) {
    if (it.state !== 'done' && !it.question && !it.bridge && !checkResolved(it)) openCards.set(topicIdFor(it), it);
  }
  const openWork = t => {
    const it = t.card || openCards.get(t.topicId);
    return !!it && it.state !== 'done' && ['now', 'later', 'team', 'coming'].includes(it.tier) &&
      (it === t.card || ((it.agentId || it.closedAgentId) === (t.agentId || t.closedAgentId) &&
        t3Env(allById.get(it.agentId || it.closedAgentId)) === t.agentEnv));
  };
  const scopedTopics = [];
  const allByTopic = new Map();
  const agentBucketCounts = new Map();

  for (const t of allTopics.values()) {
    const decision = savedDecisions[t.cardKey];
    if (decision && (!decision.agent || (!t.agentId && !t.closedAgentId) ||
        (decision.agent === (t.agentId || t.closedAgentId) && (decision.env || '') === t.agentEnv))) {
      t.decision = decision;
      if (!t.card) {
        t.dismissed = decision.kind === 'dismissal' && !(t.talk?.awaited && t.talk.asked > Date.parse(decision.replied_at) / 1000);
        t.title = (decision.question || decision.asked).title || t.title;
      }
    }
    const pending = pendingByTopic?.get?.(t.topicId) || null;
    const draftInfo = draftsByTopic?.get?.(t.topicId) || null;
    if (t.isChat && !pending && !draftInfo) {
      const key = talkKey(t.talk || {agent: t.agentId, env: t.agentEnv, thread: t.topicId.slice(5)});
      const receiptOnly = !t.talk && !t.inboxRecord?.agent && t.inboxRecord?.seen_cursor != null;
      if (promotedChats.has(key) || (receiptOnly && renamedReceipts.has(t.topicId))) continue;
    }
    const locSettled = localSettled?.get?.(t.topicId) || null;
    const locFollowedRec = localFollowed?.get?.(t.topicId) || null;
    const locFollowed = !!locFollowedRec;

    const deliveryStatus = topicDelivery(t, pending, locFollowedRec, talkStatuses, graph?.generated ?? model.generated);
    const hasIssue = Boolean(pending?.hasIssue || ['failed', 'uncertain', 'not_started', 'ack_failed', 'record_sync_error'].includes(deliveryStatus));
    const isSending = Boolean(pending?.isSending || pending?.queued || ['checking', 'sending', 'queued', 'ack_pending'].includes(deliveryStatus));
    const queued = Boolean(pending?.queued || deliveryStatus === 'queued');

    t.deliveryStatus = deliveryStatus;
    t.deliveryNotice = pending?.notice || '';
    t.hasIssue = hasIssue;
    t.isSending = isSending;
    t.queued = queued;
    t.hasDraft = !!draftInfo?.hasDraft;
    t.hasAttachment = !!draftInfo?.hasAttachment;
    t.preparingAttachment = !!draftInfo?.preparing;
    t.hasPins = !!draftInfo?.hasPins;
    t.needsReview = !!pending?.needsReview;
    t.reopenPending = !!pending?.reopenPending;
    t.obfuscated = masked;
    t.awaited = Boolean(t.talk?.awaited);
    const effectiveTalk = t.talk && t.inboxRecord?.seen_cursor != null
      ? { ...t.talk, seen_cursor: Math.max(Number(t.talk.seen_cursor) || 0, Number(t.inboxRecord.seen_cursor) || 0) }
      : t.talk;
    t.wokeReason = t.inboxRecord?.woke_reason || t.talk?.woke_reason || '';
    const dismissedStamp = t.card?.reply?.replied_at || t.decision?.replied_at;
    const dismissedAt = t.dismissed
      ? (Number(dismissedStamp ? Date.parse(dismissedStamp) / 1000 : 0) || t.eventAt || Math.floor(Date.now() / 1000))
      : 0;
    const dismissedUnread = Boolean(
      t.dismissed && effectiveTalk && checkUnread(effectiveTalk, t.topicId) &&
      (!dismissedAt || (Number(effectiveTalk.replied) || 0) > dismissedAt)
    );
    t.unread = t.dismissed ? dismissedUnread : Boolean(effectiveTalk && checkUnread(effectiveTalk, t.topicId));
    t.settledAt = Number(locSettled?.settledAt ?? t.inboxRecord?.settled_at ?? t.talk?.settled_at ?? 0) || dismissedAt || 0;
    t.settledCursor = Number(locSettled?.settledCursor ?? t.inboxRecord?.settled_cursor ?? t.talk?.settled_cursor ?? 0) || 0;
    t.localFollowed = locFollowed;

    // Disposition: local override > server inbox > talk disposition > legacy closed flag
    let disposition = locSettled ? 'settled'
      : locFollowed ? 'following'
      : (t.inboxRecord?.disposition || t.talk?.disposition || (t.legacySettled ? 'settled' : null));
    if (!disposition && t.talk?.closed) {
      // Closed standalone chat -> settled unless unread; closed card talk -> followed if awaited or unread, else settled.
      disposition = (t.talk.awaited && !t.isChat) || t.unread ? 'following' : 'settled';
    }

    t.hasOpenObligation = Boolean(t.isQuestion || t.isBridge || t.isOpenFyi || t.isOpenDecision);
    const woken = disposition === 'settled' && isMateriallyWoken(t, checkUnread);
    if (woken) disposition = 'following';

    const isFollowed = t.dismissed
      ? Boolean(hasIssue || isSending || dismissedUnread)
      : (
        disposition === 'following'
        || t.resolved
        || t.kind === 'question-follow'
        || t.kind === 'launch'
        || Boolean(t.talk && !t.talk.closed && disposition !== 'settled')
        || hasIssue
        || isSending
      );

    // Single primary home assignment (§8.3 precedence)
    let section = null, loose = false;   // loose: a conversation without open work
    if (t.isQuestion || t.isBridge) {
      section = 'now';
    } else if (t.dismissed && !hasIssue && !isSending && !dismissedUnread) {
      section = 'settled';
    } else if (t.dismissed) {
      section = 'backlog';
      loose = true;
    } else if (t.card?.tier === 'now' && !t.resolved) {
      section = (t.snoozedUntil && !hasIssue && !t.unread && !isSending) ? 'snoozed' : 'now';
    } else if (t.isOpenFyi) {
      section = 'fyi';
    } else if (hasIssue && !t.card && !isFollowed) {
      section = 'now';
    } else if (disposition === 'settled' && !woken) {
      section = 'settled';
    } else if (t.card?.tier === 'later' && !t.resolved) {
      // A Later decision comes back here when its discussion turn ends.
      section = 'backlog';
    } else if (isFollowed && openWork(t)) {
      // Open work stays in Backlog with its conversation, whoever spoke last.
      section = 'backlog';
      t.conversation = true;
      if (!t.card) t.sourceStatus = 'open';
    } else if (isFollowed) {
      // Conversations without open work: chats, finished tasks, launches, question follow-ups.
      section = 'backlog';
      loose = true;
    } else if (t.card?.tier === 'team' && isActiveWork(t.card)) {
      section = 'backlog';
    } else if (t.contextual) {
      section = 'backlogContext';
    } else {
      continue;
    }

    if (loose) t.conversation = true;

    // A snoozed conversation sits in the Snoozed section until its time passes or a new reply arrives.
    if (!masked && t.conversation && topicSnooze(t.topicId)) {
      const sn = activeTopicSnooze(t.topicId, t);
      if (sn) {
        t.snoozedUntil = sn.until;
        t.snoozeIndefinite = sn.indefinite;
        t.snoozedConversation = true;
        section = 'snoozed';
      } else {
        clearTopicSnooze(t.topicId);
      }
    }

    if (section === 'settled') t.unread = false;   // settled unread is dealt with; Restore brings the mark back
    t.disposition = section === 'settled' ? 'settled' : isFollowed ? 'following' : 'unfollowed';
    t.section = section;
    t.statusLabel = computeStatusLabel(t);
    // Nothing left to read, wait for or send. It folds under Done and leaves the count.
    t.loose = loose;
    t.finished = loose && section === 'backlog' && ['Done', 'Closed'].includes(t.statusLabel) && !t.unread && !t.awaited &&
      !pending && !draftInfo && !held?.has(t.topicId);
    t.canSettle = canSettleTopic(t);
    allByTopic.set(t.topicId, t);

    // Keep view-wide scoped topics (also keep any topic with an active issue or launch visible).
    if (!t.inScopeHint && t.topicId !== reveal && !hasIssue && t.kind !== 'launch' && !t.localFollowed) continue;
    scopedTopics.push(t);
    const owner = topicOwnerId(t, allById);
    if (owner) {
      if (!agentBucketCounts.has(owner)) agentBucketCounts.set(owner, emptyAgentCounts());
      countAgentTopic(agentBucketCounts.get(owner), t);
    }
  }

  // Agent filter
  const agentFiltered = agentId
    ? scopedTopics.filter(t => topicOwnerId(t, allById) === agentId)
    : scopedTopics;

  // Available projects (collected before applying project filter so chips stay stable)
  const projectsSet = new Set();
  if (!masked && !agentId) {
    for (const t of agentFiltered) {
      if (t.section === 'settled' || t.section === 'backlogContext') continue;
      if (t.projectName) projectsSet.add(t.projectName);
    }
  }
  const projects = [...projectsSet].sort((a, b) => a.localeCompare(b));

  // Project + query filter
  const qNorm = String(query || '').trim().toLowerCase();
  const projNorm = !masked && project && project !== 'All' ? String(project).trim() : '';
  const filtered = agentFiltered.filter(t => {
    if (projNorm && t.projectName !== projNorm) return false;
    if (qNorm && !matchesQuery(t, qNorm)) return false;
    return true;
  });

  // Partition into sections
  const sections = { now: [], done: [], backlog: [], fyi: [], snoozed: [], settled: [], backlogContext: [] };
  const byTopic = new Map();
  for (const t of filtered) {
    if (!sections[t.section]) continue;
    sections[t.finished ? 'done' : t.section].push(t);
    byTopic.set(t.topicId, t);
  }

  // Section ordering (§7.2)
  // 1. Now: delivery issues first, preserving existing attention Now order for the rest.
  sections.now.sort((a, b) => Number(b.hasIssue) - Number(a.hasIssue));
  sections.done.sort((a, b) => (b.eventAt - a.eventAt) || a.topicId.localeCompare(b.topicId));
  // 2. Backlog: decisions, ranked again after promoting children of answered parents. Then whatever has news, and
  // in each band the work before the chats, the newest conversation first.
  sections.backlog.sort((a, b) => {
    const aDec = a.card?.tier === 'later' && !a.conversation, bDec = b.card?.tier === 'later' && !b.conversation;
    return aDec && bDec ? compareLater(a.card, b.card) : Number(bDec) - Number(aDec) || threadBand(a) - threadBand(b) ||
      Number(!!a.loose) - Number(!!b.loose) || Number(!!b.conversation) - Number(!!a.conversation) ||
      (a.conversation ? b.eventAt - a.eventAt || a.topicId.localeCompare(b.topicId) : 0);
  });
  // 4. FYI: issues & unread first, then newest first (already sorted by attention).
  sections.fyi.sort((a, b) => Number(b.hasIssue) - Number(a.hasIssue) || Number(b.unread) - Number(a.unread) ||
    Number(b.isSending) - Number(a.isSending));
  // 5. Snoozed: soonest wake first, indefinite ones last.
  const wakeAt = t => Number.isFinite(t.snoozedUntil) ? t.snoozedUntil : Infinity;
  sections.snoozed.sort((a, b) => (wakeAt(a) - wakeAt(b)) || a.topicId.localeCompare(b.topicId));
  // 6. Settled: most recently settled first.
  sections.settled.sort((a, b) => ((b.settledAt || b.eventAt) - (a.settledAt || a.eventAt)) || a.topicId.localeCompare(b.topicId));

  // Counts (each unique topic counted ONCE; unread & issues are overlays across active sections!)
  const activeAll = [...sections.now, ...sections.backlog, ...sections.fyi, ...sections.snoozed];
  const counts = {
    now: sections.now.length,
    backlog: sections.backlog.length,
    fyi: sections.fyi.length,
    done: sections.done.length,
    unread: activeAll.filter(t => t.unread).length,
    unreadNow: sections.now.filter(t => t.unread).length,
    unreadBacklog: sections.backlog.filter(t => t.unread).length,
    issues: activeAll.filter(t => t.hasIssue).length,
    snoozed: sections.snoozed.length,
    settled: sections.settled.length,
    // Reached from Backlog, outside its number.
    past: sections.done.length + sections.settled.length + sections.snoozed.filter(t => t.snoozedConversation).length,
  };

  // Density scaling (Choice 2 Option A):
  // <= 24 total ordinary items -> all ordinary sections open flat.
  // > 24 items -> Now open in full; Backlog previews 6; FYI previews 5 agent groups (or 6 items in single-agent scope).
  // Protected rows (unread / delivery issue / active sending) always stay visible beyond caps.
  const totalOrdinary = counts.now + counts.backlog + counts.fyi;
  const compact = !qNorm && totalOrdinary > FLAT_THRESHOLD;

  const backlogCap = !compact ? Infinity : (Number.isFinite(expanded.backlog) ? expanded.backlog : BACKLOG_PREVIEW);
  const fyiCap = !compact ? Infinity : (Number.isFinite(expanded.fyi) ? expanded.fyi : (agentId ? BACKLOG_PREVIEW : FYI_GROUPS_PREVIEW));

  const protectedRow = t => t.hasIssue || t.unread || t.isSending;
  const backlogSlice = sliceWithProtected(sections.backlog, backlogCap, protectedRow);
  // Shortcuts point at distinct scoped roots. Protected rows can extend a preview past its ordinary cap.
  const shown = new Set(backlogSlice.shown.map(t => t.topicId));
  const omitted = t => !shown.has(t.topicId);
  const decisions = sections.backlog.filter(t => t.isOpenDecision && t.card?.tier === 'later' && !t.snoozedUntil);
  backlogSlice.high = decisions.filter(t => t.card.priority === 'high');
  backlogSlice.dueThisWeek = decisions.filter(({card}) => !card.blocked && !card.nowFlag && !card.nowReason &&
    card.lead < card.days_until_due && card.days_until_due <= 7);
  backlogSlice.hiddenHigh = backlogSlice.high.filter(omitted);
  backlogSlice.hiddenLate = sections.backlog.filter(t => omitted(t) && t.card?.tier === 'team' && isLateWork(t.card));

  const fyiGroups = !agentId ? buildFyiGroups(sections.fyi, allById) : [];
  let fyiPreview;
  if (!agentId && (fyiGroups.length > 1 || sections.fyi.length > FYI_ITEMS_PREVIEW)) {
    for (const group of fyiGroups) {
      const cap = qNorm || expanded.fyiItems?.[group.key] ? Infinity : FYI_ITEMS_PREVIEW;
      Object.assign(group, sliceWithProtected(group.items, cap, protectedRow));
    }
    const groupSlice = sliceWithProtected(fyiGroups, fyiCap, g => g.issueCount || g.unreadCount || g.sendingCount);
    const shownSet = new Set(groupSlice.shown);
    const hiddenGroupItems = fyiGroups.filter(g => !shownSet.has(g)).reduce((acc, g) => acc + g.items.length, 0);
    fyiPreview = {
      grouped: true,
      groups: fyiGroups,
      shownGroups: groupSlice.shown,
      hiddenGroups: groupSlice.hidden,
      hiddenItems: hiddenGroupItems,
      shown: groupSlice.shown.flatMap(g => g.shown),
      hidden: hiddenGroupItems + groupSlice.shown.reduce((sum, g) => sum + g.hidden, 0),
    };
  } else {
    const itemSlice = sliceWithProtected(sections.fyi, fyiCap, protectedRow);
    fyiPreview = {
      grouped: false,
      groups: fyiGroups,
      shownGroups: fyiGroups,
      hiddenGroups: 0,
      hiddenItems: itemSlice.hidden,
      shown: itemSlice.shown,
      hidden: itemSlice.hidden,
    };
  }

  const totalVisible = sections.now.length + backlogSlice.shown.length +
    (fyiPreview.grouped ? fyiPreview.shownGroups.length : fyiPreview.shown.length);

  return {
    byTopic,
    allByTopic,
    promotedChats,
    sections,
    preview: {
      compact,
      totalOrdinary,
      now: { shown: sections.now, hidden: 0 },
      backlog: backlogSlice,
      fyi: fyiPreview,
    },
    counts,
    projects,
    agentCounts: id => agentBucketCounts.get(id) ? { ...agentBucketCounts.get(id) } : emptyAgentCounts(),
    totalVisible,
  };
}
