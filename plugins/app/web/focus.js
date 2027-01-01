// Focus Stage modal and shared rich declarative decision-card renderers.

import { app, groupOf, INBOX_IN_CHAT } from './state.js';
import { syncAgentControls } from './agent_controls.js';
import { $, ago, appendLinkedText, clamp, deliveryDay, deliveryLabel, dueWord, el, formatSnoozeStatus, formatSnoozeUntil, hostOfId, store, svg, t3Env } from './util.js';
import { ackPayload, backlogIcon, bellIcon, infoIcon, formatCalendarDay, formatRecordDate, formatRecordDay, formatTimeHHMM, isActiveWork, isDismissedReply, isLateWork, isResolvedReply, itemFacts, itemMeta, markAckSeen, pickAgentFocusTab, replyLine } from './attention.js';
import { agentLink, canChatAgent, chatIcon, hostBadge, hostOpenMark, openInHostLink, syncOpenInHostLink, tabPill } from './render.js';
import { hostName, stateText } from './model.js';
import { canEdit, changeAcks, dismissTaskMark, flash, isAckPending, refresh, refreshAfterChange, replyRecorded, takeBackReply } from './actions.js';
import { closeChat, followTopic, launchSession, listChats, markTopicSeen, queryInboxTopics, restoreTopic, settleTopic, changeBridges } from './server.js';
import { openRoadmapDrawer } from './drawer.js';
import { acceptedText, bridgeOutcomes, inboxNotice, isSavedNotStarted, launchNotice, messageTooLong, noticeText, sentStatus, taskStaleNotice } from './delivery.js';
import { recordSent, sameSession, sentTarget } from './sent.js';
import { attachmentMarks, clearScreenshot, keepScreenshotFor, moveFilesTo, renderStagedAttachment, screenshotControl, screenshotScope } from './screenshot.js';
import { arrived, cameBack, configureDecide, decided, decideKeydown, dismissed as decidedDismissed, leaveDeciding, pausedQueueCount, pendingDecision, questionMoved, renderNext, resumeDeciding, snoozed, startDeciding, stepOf, syncNext, syncNextButtons } from './decide.js';
import { cameUp, showWait } from './guard.js';
import { cardScroller, deliveryChanged, focusThread, nearConversationEnd, sameTarget } from './conversation.js';
import { beginReview, configureChatWorkspace, deferChatChange, endReview, moveWindows, openExistingSubject, presentReview, reviewChatTitle, reviewSidebarButton, reviewWindowButtons, setWholeChat, showReviewList, stepChatsDown, syncChatWorkspace, unfoldReviewList } from './chat_workspace.js';
import { clearChats, composerPlaceholder, configureChat, mountChat, unmountChat } from './chat.js';
import { activeTalkStatuses, clearTalks, configureTalk, mountTalk, noteSent, selectingTalk, settleTalk, startTalk, syncTalk, syncTalkTools, unmountTalk, wroteAbout } from './talk.js';
import { keepsField, keptMap } from './drafts.js';
import { clearQuestions, onQuestionChange, openQuestion, questionLive, questionState, renderQuestion } from './questions.js';
import { chatId, chatTitle } from './threads.js';
import { messageTag } from './message.js';
import { broadcastInbox, isUnread, markSeen, onInboxBroadcast, talkKey, talks } from './marks.js';
import { BACKLOG_PREVIEW, canSettleTopic, cardKeyOfTopic, FYI_GROUPS_PREVIEW, isConversation, PAGE_SIZE, projectInbox, topicIdFor } from './inbox.js';
import { holdsReload, holdsWritten, keepsPlace, placeOf } from './reload.js';

const HISTORY_KEY = 'agents-map.history.v1';
const HISTORY_MAX = 100;
const MAX_PINS = 8;
const POPOVER_KIND = { now: 'now', backlog: 'backlog', fyi: 'fyi', snoozed: 'now', settled: 'backlog' };
const VALID_SECTIONS = new Set(['now', 'backlog', 'fyi', 'snoozed', 'settled']);

let H = null;
export function configureFocus(host) {
  H = host;
  configureDecide(host, {
    fs, itemKey, cardKey, messageKey, hasPins, ownerLabel, isReadOnlyItem, isResolvedForFocus, isDismissedForFocus, answeringBridges, unsentMessage, wordsFor, answeredInWords,
    root: $('popover'), reviewWindowButtons,
    render: () => renderFocusStage(),
    syncPaused: () => syncRoundButton($('popover').querySelector('[data-fs-ctrl="decide-resume"]')),
    begin: () => {
      navigation++;
      fs.compose = fs.moveFrom = fs.sessionOrigin = fs.sessionAgentId = fs.sessionMessageId = null;
      fs.sessionView = false;
      showReviewList(false);
    },
    list: () => {
      navigation++;
      leaveChatTab();
      unfoldReviewList();
      if ($('popover').classList.contains('single-pane')) focusReviewList();
      else ($('popover').querySelector('.fs-row.active') || $('popover').querySelector('.fs-jump-pill.active'))?.focus({preventScroll: true});
    },
    scope: () => ({agentId: fs.agentId, owner: scopedAgent() && agentRef(scopedAgent()),
      project: fs.project, reveal: fs.revealed, ...captureSearch()}),
    restoreSearch,
    waiting: scope => {
      if (scope?.owner && (!verifiedCompose(scope.owner) || !focusAgent(scope.agentId))) return [];
      return projectCurrentInbox(scope || {}).sections.now.map(t => t.card).filter(Boolean);
    },
    allWaitingCount: () => projectCurrentInbox({ project: 'All' }).counts.now,
    inspectTopic: tid => {
      if (!tid) { renderFocusStage(); return; }
      selectTopic(tid, { resetDetailScroll: true, scrollRow: true });
    },
    reopen: reopenTask, tagLinks: tagCardLinks,
    draw: it => it.question ? renderQuestionDetail(it) : it.bridge ? renderBridgeDetail(it) : renderTaskDetail(it),
    allClear: () => renderAllClear(projectCurrentInbox()),
  });
  configureChat(host);
  host.sawTalk = sawTalk;
  configureTalk(host);
  configureChatWorkspace({
    ...host, openFocusStage, openChat, leaveChatTab, selectTopic, keepsFocus, projectCurrentInbox, messageDrafts, messageKey, threadItem,
    renderTopicDetail, captureFocusView, restoreFocusView, calmFyis, syncUndoBannerDom, leaveReviewLayer,
    suspendInbox: () => ({...captureInbox(), linkOrigin: fs.linkOrigin, fresh: [...freshAcks]}),
  });
  // Migrate any legacy fyi: drafts into unified messageDrafts keyed by item+session when opened.
  onInboxBroadcast(handleInboxBroadcast);
}

/* ---------- ephemeral rich-card & Focus Stage state ---------- */
const heroVersions = new Map();             // itemKey -> 'v1' | 'v2'
const pinState = new Map();                 // message, revision and image -> {mode, pins}
const messageDrafts = keptMap('drafts');    // message key -> string
const WRITTEN_TO = 'agents-map.new-chat-to.v1';   // last explicit New chat destination
const FIRST_MESSAGE = 'followup:new-chat';
const UNASSIGNED = FIRST_MESSAGE + '\nunassigned';
// The New thread window kept its threads in this browser. What never went out stands in New chat; the rest is on record.
const unsentThread = (store('local', 'agents-map.threads.v1') || []).find?.(t => t?.status === 'not_sent');
if (unsentThread && !messageDrafts.has('followup:new-chat')) {
  messageDrafts.set('followup:new-chat', [unsentThread.title, unsentThread.text].filter(Boolean).join('\n'));
  if (unsentThread.agentId) store('session', WRITTEN_TO, {id: unsentThread.agentId, env: unsentThread.env || ''});
}
store('local', 'agents-map.threads.v1', null);
const wordsFor = keptMap('drafts-for');     // message key -> the version of the card its words were typed for
const answeredInWords = new Map();          // message key -> the version of the card that an answer took words along for
const optimisticallyResolved = new Map();   // itemKey -> { hash, summary, replied_at }
const optimisticallyReopened = new Map();   // itemKey -> hash
const optimisticallyDismissed = new Map();  // itemKey -> { hash, replied_at, opId, settled, settledGraph }
const optimisticallyUndismissed = new Map();// itemKey -> { hash, opId, settled, settledGraph }
const dismissQueues = new Map();            // itemKey -> Promise chain serializing dismiss/restore
const latestDismissOp = new Map();          // itemKey -> latest operation id
let dismissOpSeq = 0;
const localFollowed = new Map();            // topicId -> { followedAt, title, answerSummary, status, cardSnapshot }
const localSettled = new Map();             // topicId -> { settledAt, settledCursor, opId, snapshot }
const questionFollows = new Map();          // topicId -> non-content recorded question receipt + verified session handle
const pendingLaunches = new Map();          // topicId (`launch:<op>`) -> pending new-session destination
const fyiAckErrors = new Map();           // topicId -> { ackItem, message, to, key }
const fyiAckPending = new Set();            // topicId currently waiting on Ack write after Reply & ack
const recordSyncErrors = new Map();         // topicId -> { message, to, key }
const needsReviewMap = new Map();           // topicId -> { hash }
const freshAcks = new Set();                // itemKeys of FYIs first seen during this visit
const fyiCollapsed = new Set();             // agent group keys collapsed in the grouped FYI rail
let settledFetchTimer = 0;
let settledFetchGen = 0;
let focusHeadingOnNextRender = false;
// Only navigation invalidates a pending return. A redraw of the same subject does not.
let navigation = 0;
const navigationTurn = () => INBOX_IN_CHAT ? navigation : H.getPopoverTurn();
const viewingTopic = tid => fs.selectedTopicId === tid && (!INBOX_IN_CHAT ||
  (isFocusStageOpen() && !fs.sessionView && !fs.compose && !fs.next));

const fs = {
  open: false,
  tab: 'now',                               // legacy alias synced with section
  section: 'now',                           // active section jump ('now' | 'backlog' | 'fyi' | 'snoozed' | 'settled')
  project: 'All',
  query: '',                                // in-stage search across active + settled
  next: null,                               // Decide next, one card of Now at a time (decide.js); null: the list
  pausedNext: null,                         // paused Decide next snapshot when inspecting a receipt
  shown: null,                              // the card last drawn beside the list, and its version: guard.js
  expanded: {},                             // section -> visible ordinary item/group cap (pages of 30)
  snoozedOpen: false,                       // collapsed Snoozed footer
  settledOpen: false,                       // collapsed Settled footer
  settledRemote: [],                        // server-returned settled topics from /api/inbox/topics
  settledCursor: '',                        // next pagination cursor for settled archive
  settledLoading: false,
  selectedTopicId: null,                    // canonical topicId, independent of rail section!
  selectedKey: null,                        // legacy itemKey mirror for decide/restore compatibility
  linkOrigin: null,                         // one return to the list, search and scroll before an inline link
  revealed: null,                           // an explicitly linked root outside the current map View
  agentId: null,                            // one agent's items only; null covers the active Map view
  cardAgentId: null,                        // the agent of the topic last shown
  allClear: false,
  sessionView: false,                       // explicit Session full-transcript deep dive
  sessionAgentId: null,
  sessionOrigin: null,                      // { topicId, section, agentId, project, railScroll, detailScroll }
  sessionMessageId: null,                   // target message id for Whole reply
  trigger: null,                            // {node, agentId, pill}: the map control that gets focus back
  card: null,                               // {topicId, item, idx, message, hash, agentId, agentEnv, acked}
  question: null,                           // {item, ref, interactionId, agentId, env, topicId}
  compose: null,                            // exact agent or launch project for New chat
  moveFrom: null,                           // previous picker address, never an implicit send target
  undoBanner: null,                         // inline stage banner: { kind, text, undoLabel, undo, timer }
  listTab: null,                            // {id, subject}: a tab browsed while that subject stays open
  doneOpen: false,                          // finished chats folded under Backlog
  visit: 0,                                 // counts openings, so a late send never counts for a later one
  sentTo: null,                             // {id, ws, env, turn}: whom this visit's latest accepted message or answer went to
};

function normalizeSection(tab) {
  if (tab === 'chat' || tab === 'threads' || tab === 'activity') return 'backlog';
  if (VALID_SECTIONS.has(tab)) return tab;
  return 'now';
}

function activeChildrenOf(it) {
  return it?.nestedChildren || [];
}

function handleInboxBroadcast(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'settle' && msg.topicId) {
    // Preserve any active draft in THIS tab without wiping it (§8.6 multi-tab rule).
    localFollowed.delete(msg.topicId);
    localSettled.set(msg.topicId, {
      settledAt: msg.settledAt || Math.floor(Date.now() / 1000),
      settledCursor: msg.settledCursor || 0,
      opId: msg.opId || '',
      snapshot: msg.snapshot || null,
    });
    if (isFocusStageOpen() && !holdingFocusStage()) renderFocusStage(true);
    else H?.syncRepliesPill?.();
  } else if ((msg.type === 'restore' || msg.type === 'follow') && msg.topicId) {
    localSettled.delete(msg.topicId);
    localFollowed.set(msg.topicId, { followedAt: Math.floor(Date.now() / 1000) });
    if (isFocusStageOpen() && !holdingFocusStage()) renderFocusStage(true);
    else H?.syncRepliesPill?.();
  } else if (msg.type === 'task-dismiss' && msg.key && msg.hash) {
    const opId = ++dismissOpSeq;
    latestDismissOp.set(msg.key, opId);
    optimisticallyUndismissed.delete(msg.key);
    optimisticallyDismissed.set(msg.key, {
      hash: msg.hash, replied_at: msg.replied_at || new Date().toISOString(),
      opId, settled: true, settledGraph: app.graph,
    });
    replyRecorded();
    syncChatWorkspace();
    if (isFocusStageOpen() && !holdingFocusStage()) renderFocusStage(true);
    else H?.syncRepliesPill?.();
  } else if (msg.type === 'task-undismiss' && msg.key && msg.hash) {
    const opId = ++dismissOpSeq;
    latestDismissOp.set(msg.key, opId);
    optimisticallyDismissed.delete(msg.key);
    optimisticallyUndismissed.set(msg.key, {hash: msg.hash, opId, settled: true, settledGraph: app.graph});
    replyRecorded();
    syncChatWorkspace();
    if (isFocusStageOpen() && !holdingFocusStage()) renderFocusStage(true);
    else H?.syncRepliesPill?.();
  } else if (msg.type === 'seen' || msg.type === 'seen-storage') {
    syncMarks();
    H?.syncRepliesPill?.();
  }
}

// The agent the stage is scoped to, or null when it is view-wide or that agent left the View.
// A floating chat can stay open after the map switches to a different saved view.
function focusAgent(id) {
  // A Session in the View follows a live tab/environment change. Its controller
  // remounts at the new address. Only the exception outside the View is pinned.
  const live = H.agentInView(id);
  if (live) return live;
  const from = fs.trigger?.chatAgent;
  return from && from.id === id && sameTarget(from) ? app.model.allById.get(id) : null;
}

function scopedAgent() {
  return fs.agentId ? focusAgent(fs.agentId) : null;
}

/* ---------- the agent All clear leads to ---------- */
let sendTurn = 0;
// Whom a press writes to. Taken at the press: it can be accepted late or in another order, with its item at another agent by then.
const pressedFor = agent => ({visit: fs.visit, turn: ++sendTurn, id: agent.id, ws: agent.ws, env: t3Env(agent)});
// The same for a message, with what its outcome is told by.
const recipient = (agent, it, href) => ({...pressedFor(agent), name: agent.name, host: agent.host, href, open_url: agent.open_url,
  abbr: it.agentAbbr, cliClass: it.agentCliClass, projectName: it.projectName});

// `target`: where the message was really sent. If that is not the agent it was written to, All clear leads nowhere.
function noteSentTo(to, target = null) {
  if (to?.visit !== fs.visit || to.turn < (fs.sentTo?.turn || 0)) return;
  const {turn, id, ws, env} = to;
  const fits = !target || (sameSession(target.session_id, id) && sameSession(target.workspace_id, ws) && t3Env(target) === env);
  fs.sentTo = {turn, id: fits ? id : '', ws, env};
}

// While a card's message is unsettled or failed, its Open link is for the agent that message was for.
const contactOf = (state, agent, href) => (state.request || state.uncertain || state.failed) && state.to || {name: agent?.name, href};
// Why an answer did not go out. His card says the reason alone, but with the window closed there is no card beside it.
const failedText = (state, name) => state.failed === true && !isFocusStageOpen() ? `Not sent to ${name}: ${state.notice}` : state.notice;
function syncFailOpen(link, shown, state, agent, href) {
  const to = contactOf(state, agent, href);
  link.hidden = !shown || !to.href;
  if (!to.href) return;
  link.href = to.href;
  link.textContent = 'Open ' + to.name + ' ↗';
}

function forgetSentTo() {
  fs.visit++;
  fs.sentTo = null;
}

// That exact agent while this View shows it: not one in another project, nor a namesake in another T3 Code environment.
function liveAgentOf(ref) {
  const agent = ref && (ref.id === fs.agentId ? scopedAgent() : H.agentInView(ref.id));
  return agent && sameSession(agent.ws, ref.ws) && t3Env(agent) === ref.env ? agent : null;
}

let toastTimer = 0;

function itemKey(it) { return it.source + '/' + it.id; }

// Whose state an item's card shows. A closed owner is told, never written to: everything that sends goes by agentId.
const ownerOf = it => app.model.allById.get(it.agentId || it.closedAgentId);
// Closing a session does not reassign its cards. T3 session IDs are local to an environment.
function reassigned(it, to) {
  const id = it.agentId || it.closedAgentId;
  const owner = ownerOf(it);
  return !!id && (id !== to.id || (owner && t3Env(owner) !== to.env));
}
// An item's own link can name another session than the lane it inherits, so a known closed owner goes by its own name.
const ownerLabel = it => it.agentName || (it.closedAgentId && ownerOf(it)?.name) || it.lane || it.sourceTitle || '';
// The project beside that name. Where another open agent has the name too, it is the agent's own one and not the group's.
const projectOf = it => app.ui.obfuscate ? '' : ownerOf(it)?.place || it.projectName;

// A card's draft and delivery belong to its agent, and so to one T3 Code environment. Item keys hold no line break.
function cardKey(kind, it) {
  const env = t3Env(app.model?.allById.get(it.agentId));
  return kind + ':' + itemKey(it) + (env && '\n' + encodeURIComponent(env));
}

// A message that leaves its item as it is (Discuss, or a follow-up in Activity) belongs to the exact agent as well,
// so a draft never follows an item to another one.
function messageKey(it) {
  if (it.fresh) return composeKey(it.to);
  const agent = app.model?.allById.get(it.agentId);
  return cardKey('followup', it) + '\n' + encodeURIComponent(JSON.stringify([agent?.ws, agent?.id]));
}

// A new task revision can keep the very same image bytes and URL.
function pinKey(it, imgData) {
  const key = it.gone?.message || messageKey(it);
  const revision = INBOX_IN_CHAT ? (it.content_hash || '') + '@' : '';
  return key + '@' + revision + (imgData?.url || 'none');
}

function hasActiveDelivery(deliveryKey) {
  return isUnsettled(H?.pendingSends?.get(deliveryKey));
}
// Sent, or perhaps sent: its item must not be filed away. H.deliveryLocked says whether its text can be edited.
const isUnsettled = state => !!(state && (state.busy || state.request || state.uncertain));
// An FYI stays until its reply, ack, and discussion are all settled.
const fyiUnsettled = it => hasActiveDelivery(cardKey('fyi', it)) || hasActiveDelivery(messageKey(it)) ||
  fyiAckPending.has(topicIdFor(it)) || fyiAckErrors.has(topicIdFor(it));

function hasUnsentDraftOrMedia(it) {
  if (!it) return false;
  for (const key of [messageKey(it), cardKey('fyi', it)]) {
    const state = H.pendingSends.get(key);
    const words = (state?.draft ?? messageDrafts.get(key) ?? H.composerDrafts.get(key) ?? '').trim();
    if (words || state?.attachments || state?.screenshotPending || state?.failed || state?.uncertain) return true;
  }
  return hasPins(messageKey(it));
}

// Discuss and Reply & ack can lose their editor while the destination is being checked.
function showUnsentMessage(state, agent, tab, key, href) {
  if (state.render) state.render();
  else if (state.failed && !state.obfuscated && !app.ui.obfuscate) {
    const text = failedText(state, agent.name);
    showFocusToast(text);
    flash(text, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    H.syncRepliesPill();
    syncChatWorkspace();
  }
  showStopped(state, agent, tab, key, href, true);
}

// A press that found the thread stopped sent nothing: its card comes back with the warning, even when a
// redraw was held back or the user has moved on.
function showStopped(state, agent, tab, key, href, message = false) {
  if (state.failed || state.obfuscated || app.ui.obfuscate || !H.isStopped(state, agent)) return;
  const text = 'Thread is stopped; message not sent';
  if (!isFocusStageOpen()) {
    flash(text, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    return;
  }
  const card = [...$('popover').querySelectorAll('.fs-card')].find(node => node.dataset.itemKey === key || node.dataset.cardKey === key);
  if (card?.querySelector('.stopped-note:not([hidden])')) {
    // Inspecting the receipt already shows the warning. The stopped answer
    // must still leave the round's in-flight list. A discussion never owns it.
    if (!message && pendingDecision(key)) cameBack(key, {text});
    return;
  }
  focusFailedItem(tab, key, text, href, agent.name, {message});
}

const inFlight = state => H.deliveryLocked(state) || !!state.marking;

const lockedNotice = agent => 'Delivery uncertain; check ' + hostName(agent);

// An accepted message whose agent did not start on it. Its item stays as it was, neither answered nor
// acknowledged, and its card keeps the warning and the agent's link until something is written in it.
function warnNotStarted(deliveryKey, state, message, to) {
  if (app.ui.obfuscate) return;
  Object.assign(state, {failed: 'not_started', notice: message, to});
  H.pendingSends.set(deliveryKey, state);
  showFocusToast(message);
  flash(message, to.href ? {label: 'Open ' + to.name + ' ↗', href: to.href} : null, 15000, {sensitive: true});
}

// A message that went out. What he may have to act on stays in the status line, as in Chat.
function tellAccepted(result, name, host, href) {
  const said = acceptedText(result, name, host);
  showFocusToast(said);
  if (isSavedNotStarted(result) || result.recorded === false) {
    flash(said, href ? {label: 'Open ' + name + ' ↗', href} : null, 15000, {sensitive: true});
  }
}

// The send button's words once a stopped thread is involved; other labels also name what is sent.
function resumeLabel(label) {
  const words = label.replace(/ ↵$/, '');
  return words === 'Send' ? 'Send & resume' : words + ' & resume' + (words === label ? '' : ' ↵');
}

// The button that turns the large window into a floating chat, when it shows a conversation.
const shrinkButton = () => INBOX_IN_CHAT && $('popover').querySelector('.review-compact:enabled');

// Escape leaves a field that holds something and keeps it all; from the card, the next one closes the window.
// A message goes along when the window shrinks, so its field needs no step of its own.
function leaveOnEscape(field, state = null) {
  field.addEventListener('keydown', e => {
    if (field.matches('.fs-followup-in, .chat-in') && shrinkButton()) return;
    if (e.key !== 'Escape' || e.isComposing || field.readOnly || !(field.value || state?.attachments || state?.screenshotPending)) return;
    e.stopPropagation();
    e.preventDefault();
    field.closest('.fs-card')?.focus({preventScroll: true});
  });
}

function cardScope(it) {
  if (it.fresh) return INBOX_IN_CHAT ? screenshotScope(app.model.allById.get(it.agentId), composeKey(it.to))
    : screenshotScope(null, itemKey(it));
  const agent = app.model.allById.get(it.agentId);
  if (INBOX_IN_CHAT && !it.talk) return screenshotScope(agent, itemKey(it), 'card', it.content_hash || '');
  return screenshotScope(agent, itemKey(it), it.talk ? 'chat' : 'card');
}

// A closed or reassigned card can lose its only row. Keep its address in memory
// while there is unsent work. Words and pins still have exactly one owner.
const draftSources = new Map();
function rememberDraft(it, agent, key) {
  if (!INBOX_IN_CHAT || it.fresh || it.talk || !agent || app.ui.obfuscate || draftSources.has(key)) return;
  draftSources.set(key, {item: itemKey(it), title: it.title || it.id, project: projectOf(it),
    id: agent.id, name: agent.name, env: t3Env(agent), files: [], open: false});
}

export function keepDraftFiles(key, state, scope) {
  keepScreenshotFor(state, scope, INBOX_IN_CHAT && (batch => {
    // Session, thread and first-message words already have a home. Retain
    // only their detached files here, separately from any new attachments.
    if (!draftSources.has(key)) {
      const [ws, id, , env] = JSON.parse(batch.scope), agent = app.model.allById.get(id);
      const owner = agent && agent.ws === ws && t3Env(agent) === env ? agent : null;
      const title = key.startsWith(FIRST_MESSAGE) ? 'New chat' : key.startsWith('followup:') ? 'Thread' : 'Session';
      draftSources.set(key, {filesOnly: true, id, env, title, name: owner?.name || 'Unavailable',
        project: owner && (groupOf(ws)?.name || owner.win.name), files: []});
    }
    draftSources.get(key).files.push(batch);
  }));
}

// Show recovery only for drafts that have no writable original or media that
// no longer belong to the current version. Never give them a submit button.
function appendRetainedDrafts(list, proj, detail) {
  if (!INBOX_IN_CHAT || app.ui.obfuscate) return;
  for (const [key, source] of draftSources) {
    const {state, words, image, preparing} = unsentMessage(key);
    if (preparing || isUnsettled(state)) continue;
    if (!source.files.length && (source.filesOnly || (!words && !image && !hasPins(key)))) {
      draftSources.delete(key);
      continue;
    }
    if (proj.agent && (proj.agent.id !== source.id || t3Env(proj.agent) !== source.env)) continue;
    if (fs.project !== 'All' && source.project !== fs.project) continue;
    if (fs.query && !`${source.name} ${source.title}`.toLowerCase().includes(fs.query.trim().toLowerCase())) continue;
    const live = source.item && currentItem(source.item);
    const writable = source.filesOnly || (live && messageKey(live) === key && H.sendEnabled(ownerOf(live)));
    const currentPins = new Set(live && writable && !isResolvedForFocus(live)
      ? [live.image, live.prevImage, ...(live.choices || []).map(c => c.image)].filter(Boolean).map(img => pinKey(live, img)) : []);
    const lost = [...pinState].filter(([slot, st]) => slot.startsWith(key + '@') && !currentPins.has(slot) && st.pins.length);
    const text = [!writable && words, ...lost.map(([, st]) => st.pins.filter(p => p.text).map(p => `(${p.x}%, ${p.y}%) ${p.text}`).join('\n'))].filter(Boolean).join('\n');
    const capturedFiles = source.files.length;
    if (!text && !capturedFiles && (writable || !image)) continue;
    const group = el('details', 'fs-retained');
    group.open = source.open;
    group.ontoggle = () => { if (group.isConnected) source.open = group.open; };
    group.appendChild(el('summary', '', `Not sent · ${source.name} · ${source.title}`));
    if (text) {
      const copy = el('button', 'fs-sec-btn', 'Copy draft');
      copy.type = 'button';
      copy.onclick = async () => { if (await H.copyText(text)) showFocusToast('Draft copied'); };
      group.append(el('p', '', text), copy);
    }
    for (const batch of [...source.files, ...(!writable && image ? [{files: image}] : [])]) {
      const preview = group.appendChild(el('div'));
      const show = () => {
        if (!group.open) return;
        preview.replaceChildren();
        if (batch.preparing) preview.appendChild(el('span', '', 'Preparing file…'));
        if (batch.notice) preview.appendChild(el('span', '', batch.notice));
        preview.appendChild(renderStagedAttachment(batch.files));
        const move = batch.scope && moveFilesTo(detail, batch);
        if (!move) return;
        const button = preview.appendChild(el('button', 'fs-sec-btn', batch.files.length === 1 ? 'Move file' : 'Move files'));
        button.type = 'button';
        button.onclick = () => {
          if (!group.isConnected || app.ui.obfuscate || !source.files.includes(batch) || !move()) return;
          source.files = source.files.filter(other => other !== batch);
          renderFocusStage();
        };
      };
      if (batch.preparing) batch.changed = () => { if (group.isConnected && !app.ui.obfuscate) show(); };
      group.addEventListener('toggle', show);
      show();
    }
    const remove = el('button', 'fs-quiet-btn', writable ? 'Discard old media' : 'Discard draft');
    remove.type = 'button';
    remove.onclick = () => {
      if (!group.isConnected || hasActiveDelivery(key) || app.ui.obfuscate) return;
      const now = unsentMessage(key), updated = currentItem(source.item);
      if (now.words !== words || now.image !== image || now.preparing || source.files.length !== capturedFiles ||
          (!writable && updated && messageKey(updated) === key && H.sendEnabled(ownerOf(updated)))) return;
      if (!writable) {
        messageDrafts.delete(key);
        H.pendingSends.delete(key);
      }
      for (const [slot] of lost) pinState.delete(slot);
      source.files = [];
      renderFocusStage();
    };
    group.appendChild(remove);
    list.appendChild(group);
  }
}

function liveItem(key, items) {
  for (const it of items || []) {
    const hit = itemKey(it) === key ? it : liveItem(key, it.nestedChildren);
    if (hit) return hit;
  }
  return null;
}

function currentItem(key) {
  const {allNow, allLater, allAck, allComing, allTeam} = app.model.attention;
  return liveItem(key, [...allNow, ...allLater, ...allAck, ...allComing, ...allTeam]);
}

// Typing holds back redraws, and only a task card has a server check, so FYI replies and follow-ups are checked here.
// True when an image was dropped: its card should then redraw at once, on the new revision.
export function dropRevisedScreenshots() {
  if (!app.model || app.ui.obfuscate) return false;
  let dropped = false;
  for (const [deliveryKey, state] of H.pendingSends) {
    const key = /^(?:fyi|followup):([^\n]+)/.exec(deliveryKey)?.[1];
    if (!key || !state.screenshotScope || state.request) continue;
    const it = currentItem(key), shown = fs.card?.item;
    if (!it || (shown && itemKey(shown) === key && shown.agentId !== it.agentId)) continue;   // goneCard() still shows it
    if (INBOX_IN_CHAT && draftSources.has(deliveryKey) && messageKey(it) !== deliveryKey) continue;
    keepDraftFiles(deliveryKey, state, cardScope(it));
    if (!state.screenshotScope) dropped = true;
  }
  return dropped;
}

// The notes pinned to one image: their words for a message, and what take() returns: a call that drops exactly the
// notes it saw, once they are delivered. Notes added or changed since then were not sent, so they stay.
function pinnedNotes(it, img) {
  const slot = pinKey(it, img);
  return {
    text: () => formatPinnedNotes(slot, img),
    take: () => {
      const sent = (pinState.get(slot)?.pins || []).filter(p => (p.text || '').trim()).map(p => ({...p}));
      return () => {
        const st = pinState.get(slot);
        if (!st) return;
        st.pins = st.pins.filter(p => !sent.some(q => q.x === p.x && q.y === p.y && q.text === p.text));
        if (!st.pins.length) pinState.delete(slot);
      };
    },
  };
}

const hasPins = key => [...pinState].some(([slot, st]) => slot.startsWith(key + '@') && st.pins.some(p => (p.text || '').trim()));

// Names are masked. What he has not sent yet stays: no masked card shows it or can send it.
export function clearAllFocusEphemeral() {
  clearChats();
  clearTalks();
  optimisticallyResolved.clear();
  optimisticallyReopened.clear();
  optimisticallyDismissed.clear();
  optimisticallyUndismissed.clear();
  localFollowed.clear();
  localSettled.clear();
  questionFollows.clear();
  pendingLaunches.clear();
  fyiAckErrors.clear();
  fyiAckPending.clear();
  recordSyncErrors.clear();
  needsReviewMap.clear();
  clearQuestions();
  forgetSentTo();
  clearUndoBanner();
  fs.question = fs.compose = fs.sessionOrigin = fs.pausedNext = null;
  fs.sessionView = false;
  fs.sessionAgentId = fs.sessionMessageId = null;
  cancelSettledSearch();
  fs.query = '';
  fs.settledRemote = [];
  fs.settledCursor = '';
  fs.settledOpen = fs.snoozedOpen = false;
  chatTitles.clear();
  untitled.clear();
  freshTalks.clear();
  fyiCollapsed.clear();
  fs.project = 'All';
  fs.next = null;
  clearTimeout(toastTimer);
  const toast = $('focus-toast');
  if (toast) {
    toast.classList.remove('show');
    toast.hidden = true;
    toast.textContent = '';
  }
}

function clearUndoBanner() {
  if (!fs.undoBanner) return;
  clearTimeout(fs.undoBanner.timer);
  fs.undoBanner.bar.remove();
  fs.undoBanner = null;
}

function showUndoBanner({ kind, text, subject = '', undoLabel = 'Undo', undo = null, duration = 15000, opId = null, key = '' }) {
  clearUndoBanner();
  if (app.ui.obfuscate) return;
  const banner = {kind, text, subject, undoLabel, undo, opId, key, navigation};
  banner.bar = renderUndoBanner(banner);
  banner.timer = setTimeout(() => {
    if (fs.undoBanner === banner) clearUndoBanner();
  }, duration);
  fs.undoBanner = banner;
  syncUndoBannerDom();
}

function syncUndoBannerDom() {
  const bar = fs.undoBanner?.bar;
  if (!bar) return;
  const popover = $('popover'), visible = isFocusStageOpen() && !popover.inert;
  const pane = popover.classList.contains('review-list') ? '.fs-rail' : '.fs-detail, .fs-session-wrap';
  const host = visible ? popover.querySelector(pane) : INBOX_IN_CHAT && $('workspace');
  if (!host || app.ui.obfuscate) { bar.remove(); return; }
  if (bar.parentNode === host) return;
  bar.classList.toggle('chat-receipt', !visible);
  if (!visible) host.append(bar);
  else if (bar.isConnected && host.moveBefore) host.moveBefore(bar, host.firstChild);
  else host.prepend(bar);
}

function renderUndoBanner(b) {
  const bar = el('div', 'fs-stage-banner');
  bar.setAttribute('role', 'status');
  bar.appendChild(el('span', 'fs-stage-banner-text', INBOX_IN_CHAT && b.subject ? b.text + ' · ' + b.subject : b.text));
  if (b.undo) {
    const btn = el('button', 'fs-stage-banner-btn', b.undoLabel || 'Undo');
    btn.type = 'button';
    btn.dataset.noGuard = 'true';
    btn.dataset.fsCtrl = 'stage-undo';
    btn.addEventListener('click', () => {
      if (fs.undoBanner !== b) return;
      const reselect = !INBOX_IN_CHAT || (navigation === b.navigation && !fs.sessionView && !fs.compose && !fs.next);
      clearUndoBanner();
      b.undo(reselect);
    });
    bar.appendChild(btn);
  }
  const dismiss = el('button', 'fs-stage-banner-close', '×');
  dismiss.type = 'button';
  dismiss.dataset.noGuard = 'true';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.addEventListener('click', clearUndoBanner);
  bar.appendChild(dismiss);
  return bar;
}

function getHeroVersion(key) {
  return heroVersions.get(key) === 'v1' ? 'v1' : 'v2';
}

function setHeroVersion(key, ver) {
  heroVersions.set(key, ver === 'v1' ? 'v1' : 'v2');
}

function showFocusToast(message) {
  const toast = $('focus-toast');
  if (!toast || !message || app.ui.obfuscate) return;
  toast.textContent = message;
  toast.hidden = false;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
    toastTimer = setTimeout(() => { toast.hidden = true; }, 180);
  }, 2400);
}

/* ---------- browser-local Activity history ring ---------- */
function loadActivityHistory() {
  if (app.ui.obfuscate) return [];
  const raw = store('local', HISTORY_KEY);
  return Array.isArray(raw) ? raw.filter(e => e && typeof e === 'object' && e.id && e.title) : [];
}

function recordActivityHistory(entry) {
  if (app.ui.obfuscate || !entry?.title) return;
  const list = loadActivityHistory();
  const next = [{
    id: entry.id || ('h-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7)),
    key: entry.key || '',
    kind: entry.kind || 'task',
    title: String(entry.title),
    outcome: String(entry.outcome || 'Resolved'),
    agentId: String(entry.agentId || ''),
    agentEnv: String(entry.agentEnv || ''),
    agentName: String(entry.agentName || ''),
    agentAbbr: String(entry.agentAbbr || ''),
    agentCliClass: String(entry.agentCliClass || ''),
    projectName: String(entry.projectName || ''),
    at: Number.isFinite(entry.at) ? entry.at : Date.now(),
  }, ...list].slice(0, HISTORY_MAX);
  store('local', HISTORY_KEY, next);
}

// Entries saved before agent ids were recorded match by name. A T3 Code thread id counts within its environment only.
function isHistoryOf(entry, agent) {
  if ((entry.agentEnv || '') !== t3Env(agent)) return false;
  return entry.agentId ? entry.agentId === agent.id : entry.agentName === agent.name && !agent.place;
}

window.addEventListener('storage', e => {
  if ((e.key === HISTORY_KEY || e.key === null) && isFocusStageOpen() && !holdingFocusStage()) {
    renderFocusStage(true);
  }
});

/* ---------- shared rich-card helpers ---------- */
// One card at a time has one large picture: where the options have pictures, that of the chosen one.
const layoutOf = it => !fs.next ? it.layout : it.choices?.some(c => c.image?.url) ? 'hero-choices' : '';

function isVisualGrid(it) {
  if (app.ui.obfuscate || !it) return false;
  const choices = it.choices || [], layout = layoutOf(it);
  if (layout === 'visual-grid') return choices.length > 0;
  // Choice images imply the grid; a single one yields to the task's own image.
  return layout !== 'hero-choices' && choices.filter(c => c.image?.url).length >= (it.image?.url ? 2 : 1);
}

function hasHeroPreview(it) {
  if (app.ui.obfuscate || !it || isVisualGrid(it)) return false;
  if (it.image?.url) return true;
  return layoutOf(it) === 'hero-choices' && (it.choices || []).some(c => c.image?.url);
}

function activeHeroImage(it, key, selectedChoice) {
  if (app.ui.obfuscate || !it) return null;
  if (INBOX_IN_CHAT && isVisualGrid(it)) return selectedChoice?.image || null;
  if (it.prevImage?.url && getHeroVersion(key) === 'v1') return it.prevImage;
  if (layoutOf(it) === 'hero-choices') {
    return selectedChoice?.image || it.image || (it.choices || []).find(c => c.image?.url)?.image || null;
  }
  return it.image || null;
}

function formatPinnedNotes(slot, imgData) {
  if (app.ui.obfuscate || !imgData) return '';
  const st = pinState.get(slot);
  if (!st?.pins?.length) return '';
  const filled = st.pins.filter(p => (p.text || '').trim());
  if (!filled.length) return '';
  const lines = filled.map((p, i) => `#${i + 1} (${p.x}%, ${p.y}%): ${p.text.trim()}`);
  return `\n\nPinned screenshot notes (${imgData.name || 'preview'}):\n` + lines.join('\n');
}

function renderPrioritySignal(priority) {
  const cls = priority === 'high' ? 'high' : priority === 'low' ? 'low' : 'med';
  const sig = el('span', 'rc-sig ' + cls);
  sig.setAttribute('aria-hidden', 'true');
  sig.append(el('i'), el('i'), el('i'));
  return sig;
}

function renderVersionSwitch(it, key, onChange) {
  if (app.ui.obfuscate || !it.prevImage?.url || !hasHeroPreview(it)) return null;
  const cur = getHeroVersion(key);
  const box = el('div', 'rc-ver-switch');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Version');
  for (const ver of ['v1', 'v2']) {
    const btn = el('button', 'rc-ver-btn' + (cur === ver ? ' active' : ''), ver);
    btn.type = 'button';
    btn.dataset.ver = ver;
    btn.dataset.tierControl = 'ver:' + key + ':' + ver;
    btn.setAttribute('aria-pressed', String(cur === ver));
    btn.addEventListener('click', () => {
      if (getHeroVersion(key) === ver) return;
      setHeroVersion(key, ver);
      if (INBOX_IN_CHAT) cameUp(btn.closest('.chat-expanded, .chat-slot') || $('popover'));
      onChange?.(ver);
    });
    box.appendChild(btn);
  }
  return box;
}

function renderMetricsGrid(metrics) {
  if (app.ui.obfuscate || !Array.isArray(metrics) || !metrics.length) return null;
  const grid = el('div', 'rc-kpi-grid');
  grid.dataset.cols = String(Math.min(4, Math.max(2, metrics.length)));
  for (const m of metrics.slice(0, 4)) {
    const tile = el('div', 'rc-kpi');
    const valCls = 'rc-kpi-val' + (m.tone === 'good' ? ' good' : m.tone === 'warn' ? ' warn' : '');
    tile.append(el('div', valCls, m.value), el('div', 'rc-kpi-lbl', m.label));
    grid.appendChild(tile);
  }
  return grid;
}

function renderChecksList(checks) {
  if (app.ui.obfuscate || !Array.isArray(checks) || !checks.length) return null;
  const box = el('div', 'rc-check-rows');
  for (const c of checks.slice(0, 6)) {
    const row = el('div', 'rc-check-row');
    const left = el('span', 'rc-check-main');
    const failed = c.ok === false;
    const mark = el('span', failed ? 'rc-check-fail' : 'rc-check-ok', failed ? '!' : '✓');
    mark.setAttribute('aria-hidden', 'true');
    const sr = el('span', 'sr-only', failed ? 'Failed: ' : 'Passed: ');
    left.append(mark, sr, el('span', 'rc-check-lbl', c.label));
    row.appendChild(left);
    if (c.meta) row.appendChild(el('span', 'rc-check-meta', c.meta));
    box.appendChild(row);
  }
  return box;
}

function renderComparisonTable(table) {
  if (app.ui.obfuscate || !table?.headers?.length || !table?.rows?.length) return null;
  const wrap = el('div', 'rc-table-wrap');
  const tbl = el('table', 'rc-cmp-table');
  const thead = el('thead');
  const hr = el('tr');
  for (const h of table.headers) hr.appendChild(el('th', '', h));
  thead.appendChild(hr);
  const tbody = el('tbody');
  for (const r of table.rows) {
    const tr = el('tr', r.recommended ? 'rec-row' : '');
    (r.cells || []).forEach((cell, idx) => {
      const td = el('td');
      if (idx === 0) td.appendChild(el('strong', '', cell));
      else td.textContent = cell;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  tbl.append(thead, tbody);
  wrap.appendChild(tbl);
  return wrap;
}

// Work the agent keeps doing while this task waits.
function renderContinuing(it) {
  if (app.ui.obfuscate || !it?.continuing) return null;
  const strip = el('div', 'fs-continuing');
  const dot = el('span', 'fs-continuing-dot');
  dot.setAttribute('aria-hidden', 'true');
  const text = el('span', 'fs-continuing-text');
  text.append(el('strong', '', 'Continuing'), document.createTextNode(' · '));
  appendLinkedText(text, it.continuing);
  strip.append(dot, text);
  return strip;
}

function renderImpactBanner(it) {
  if (app.ui.obfuscate || !it) return null;
  if (it.stakes === 'high') {
    if (!it.impact) return null;   // the gate itself is among the facts
    const banner = el('div', 'rc-gate-banner');
    const icon = el('span', 'rc-gate-ic', '⚠');
    icon.setAttribute('aria-hidden', 'true');
    const body = el('span', 'rc-gate-text');
    appendLinkedText(body, it.impact);
    banner.append(icon, body);
    return banner;
  }
  if (!it.impact) return null;
  const stripe = el('div', 'impact-stripe');
  const prose = el('span');
  prose.append(el('strong', '', 'Impact: '), appendLinkedText(el('span'), it.impact));
  stripe.appendChild(prose);
  return stripe;
}

const choiceLightboxLabel = choice => choice.label ? `${choice.key} · ${choice.label}` : choice.key;

function cardLightboxItems(it, fallbackImg = null) {
  const items = [], seen = new Set();
  const push = (url, name) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    items.push({url, name});
  };
  const choiceImgs = (it.choices || []).filter(c => c.image?.url);
  if (choiceImgs.length) {
    if (it.image?.url && !choiceImgs.some(c => c.image.url === it.image.url)) push(it.image.url, it.title || it.image.name || 'Image');
    if (it.prevImage?.url && !choiceImgs.some(c => c.image.url === it.prevImage.url)) push(it.prevImage.url, (it.title || 'Image') + ' · Before');
    for (const c of choiceImgs) push(c.image.url, choiceLightboxLabel(c));
  } else if (it.prevImage?.url && it.image?.url) {
    push(it.prevImage.url, (it.title || 'Image') + ' · Before');
    push(it.image.url, (it.title || 'Image') + ' · After');
  } else if (fallbackImg?.url) {
    push(fallbackImg.url, it.title || fallbackImg.name || 'Image');
  }
  return items;
}

function renderVisualChoiceGrid(it, key, {editable = true, selectedKey = null, locked = false, previous = false, onSelect} = {}) {
  if (app.ui.obfuscate || !it.choices?.length) return null;
  const wrap = el('div', 'rc-vis-wrap');
  const grid = el('div', 'rc-vis-grid');
  let selectedChoice = null;
  for (const choice of it.choices) {
    const isSel = selectedKey === choice.key;
    if (isSel) selectedChoice = choice;
    const card = el('div', 'rc-vis-opt' + (isSel ? ' selected' : '') + (locked || !editable ? ' disabled' : ''));
    if (!previous) card.dataset.choice = choice.key;
    card.dataset.tierControl = 'choice:' + key + ':' + choice.key;
    if (editable) {   // otherwise only its zoom button is a control
      card.setAttribute('role', 'button');
      card.tabIndex = locked ? -1 : 0;
      card.setAttribute('aria-pressed', String(isSel));
      if (locked) card.setAttribute('aria-disabled', 'true');
    }
    const activate = () => {
      if (locked || !editable) return;
      onSelect?.(choice.key);
    };
    card.addEventListener('click', e => {
      if (e.target.closest('.rc-thumb-zoom')) return;
      activate();
    });
    card.addEventListener('keydown', e => {
      if (e.target !== card || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      activate();
    });

    const thumb = el('div', 'rc-vis-thumb');
    if (choice.image?.url) {
      const img = el('img');
      img.alt = '';
      img.addEventListener('error', () => {
        img.hidden = true;
        H.refreshTaskImage(choice.image.url);
      });
      img.src = choice.image.url;
      thumb.appendChild(img);
      const zoom = el('button', 'rc-thumb-zoom', '⤢');
      zoom.type = 'button';
      zoom.setAttribute('aria-label', 'Zoom ' + choice.label);
      zoom.dataset.tierControl = 'zoom:' + key + ':' + choice.key;
      zoom.addEventListener('click', e => {
        e.stopPropagation();
        H.openLightbox(choice.image.url, choiceLightboxLabel(choice), zoom, cardLightboxItems(it, choice.image));
      });
      thumb.appendChild(zoom);
    } else {
      thumb.appendChild(el('span', 'rc-vis-placeholder', choice.key));
    }

    const foot = el('div', 'rc-vis-foot');
    const name = el('span', 'rc-opt-name');
    name.append(el('span', 'rc-opt-key', choice.key), el('span', 'rc-opt-lbl', choice.label));
    foot.appendChild(name);
    if (choice.recommended) foot.appendChild(el('span', 'rc-rec-tag', 'Recommended'));
    if (!editable && choice.note) foot.appendChild(el('span', 'rc-choice-desc', choice.note));
    card.append(thumb, foot);
    grid.appendChild(card);
  }
  wrap.appendChild(grid);

  // The picked option's note, or on a card that is only there to read the recommended one's.
  const told = selectedChoice || (editable ? null : it.choices.find(c => c.recommended));
  if (editable && told?.note) {
    const bar = el('div', 'rc-rationale');
    bar.append(el('strong', '', `${told.key} · ${told.label}`), document.createTextNode(' '));
    appendLinkedText(bar, told.note);
    wrap.appendChild(bar);
  }
  return wrap;
}

function renderChoiceRows(it, key, {editable = true, selectedKey = null, locked = false, previous = false, onSelect} = {}) {
  if (app.ui.obfuscate || !it.choices?.length) return null;
  const list = el('div', 'rc-choice-list');
  for (const choice of it.choices) {
    const isSel = selectedKey === choice.key;
    const btn = el('button', 'rc-choice-row' + (isSel ? ' selected' : ''));
    btn.type = 'button';
    if (!previous) btn.dataset.choice = choice.key;
    btn.dataset.tierControl = 'choice:' + key + ':' + choice.key;
    btn.setAttribute('aria-pressed', String(isSel));
    btn.disabled = locked || !editable;
    btn.appendChild(el('span', 'rc-opt-key', choice.key));
    const main = el('span', 'rc-choice-main');
    const top = el('span', 'rc-choice-top');
    top.appendChild(el('span', 'rc-opt-lbl', choice.label));
    if (choice.recommended) top.appendChild(el('span', 'rc-rec-tag', 'Recommended'));
    main.appendChild(top);
    if (choice.note) main.appendChild(el('span', 'rc-choice-desc', choice.note));
    btn.appendChild(main);
    btn.addEventListener('click', () => {
      if (!locked && editable) onSelect?.(choice.key);
    });
    list.appendChild(btn);
  }
  return list;
}

function renderHeroPreview(it, key, {editable = true, selectedChoice = null, locked = () => false, onPinEdit, onPinChange} = {}) {
  if (app.ui.obfuscate) return null;
  const imgData = activeHeroImage(it, key, selectedChoice);
  if (!imgData?.url) return null;
  const pKey = pinKey(it, imgData);
  const wrap = el('div', 'rc-hero-wrap');

  const st = pinState.get(pKey) || {mode: false, pins: []};
  const pinning = Boolean(editable && st.mode);
  // A grid stays compact until a choice needs notes. Zoom alone never selects it.
  if (INBOX_IN_CHAT && isVisualGrid(it) && !pinning && !st.pins.length) {
    if (!editable || it.gone) return null;
    const start = el('button', 'fs-quiet-btn rc-pin-btn', 'Pin note · ' + selectedChoice.key);
    start.type = 'button';
    start.dataset.tierControl = 'pin-mode:' + key;
    start.addEventListener('click', () => {
      if (locked()) return;
      st.mode = true;
      pinState.set(pKey, st);
      onPinChange?.({reveal: true});
    });
    wrap.appendChild(start);
    return wrap;
  }
  const box = el('div', 'rc-hero-box' + (pinning ? ' pinning' : ''));
  const stage = el('div', 'rc-hero-stage');
  const imgWrap = el('div', 'rc-hero-img-wrap');
  const img = el('img', 'rc-hero-img');
  img.alt = '';
  img.addEventListener('error', () => {
    box.hidden = true;
    H.refreshTaskImage(imgData.url);
  });
  img.src = imgData.url;
  imgWrap.appendChild(img);

  if (editable && st.pins.length) {
    st.pins.forEach((p, idx) => {
      const dot = el('span', 'rc-pin-dot', String(idx + 1));
      dot.style.left = p.x + '%';
      dot.style.top = p.y + '%';
      imgWrap.appendChild(dot);
    });
  }

  const gallery = cardLightboxItems(it, imgData);
  const currentImg = gallery.find(g => g.url === imgData.url) || gallery[0] || {url: imgData.url, name: it.title || imgData.name || 'Image'};

  imgWrap.addEventListener('click', e => {
    if (e.target.closest('.rc-pin-dot')) return;
    const cur = pinState.get(pKey) || {mode: false, pins: []};
    if (editable && cur.mode) {
      if (locked() || cur.pins.length >= MAX_PINS) return;
      const r = img.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const x = clamp(Math.round(((e.clientX - r.left) / r.width) * 100), 0, 100);
      const y = clamp(Math.round(((e.clientY - r.top) / r.height) * 100), 0, 100);
      cur.pins.push({x, y, text: ''});
      pinState.set(pKey, cur);
      onPinEdit?.();
      onPinChange?.({focusPin: cur.pins.length - 1});
      return;
    }
    H.openLightbox(imgData.url, currentImg.name, zoomBtn, gallery);
  });

  stage.appendChild(imgWrap);

  const tools = el('div', 'rc-hero-tools');
  if (editable) {
    const pinBtn = el('button', 'rc-hero-tool rc-pin-btn' + (pinning ? ' active' : ''), pinning ? 'Pinning' : 'Pin note');
    pinBtn.type = 'button';
    pinBtn.dataset.tierControl = 'pin-mode:' + key;
    pinBtn.setAttribute('aria-pressed', String(pinning));
    pinBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (locked()) return;
      const cur = pinState.get(pKey) || {mode: false, pins: []};
      cur.mode = !cur.mode;
      pinState.set(pKey, cur);
      onPinChange?.();
    });
    tools.appendChild(pinBtn);
  }
  const zoomBtn = el('button', 'rc-hero-tool rc-zoom-btn', '⤢');
  zoomBtn.type = 'button';
  zoomBtn.setAttribute('aria-label', 'Zoom ' + currentImg.name);
  zoomBtn.dataset.tierControl = 'image:' + key;
  zoomBtn.addEventListener('click', e => {
    e.stopPropagation();
    H.openLightbox(imgData.url, currentImg.name, zoomBtn, gallery);
  });
  tools.appendChild(zoomBtn);

  box.append(stage, tools);
  wrap.appendChild(box);

  if (editable && st.pins.length) {
    const list = el('div', 'rc-pins-list');
    st.pins.forEach((p, idx) => {
      const row = el('div', 'rc-pin-item');
      row.appendChild(el('span', 'rc-pin-num', '#' + (idx + 1)));
      const inp = el('input', 'rc-pin-in');
      inp.type = 'text';
      inp.value = p.text || '';
      inp.dataset.pinIndex = String(idx);
      inp.dataset.tierControl = 'pin:' + key + ':' + idx;
      inp.placeholder = `Note (${p.x}%, ${p.y}%)`;
      inp.setAttribute('aria-label', `Pin ${idx + 1} note`);
      inp.addEventListener('input', () => {
        if (locked()) return;
        p.text = inp.value;
        const cur = pinState.get(pKey) || {mode: false, pins: []};
        if (!cur.pins.includes(p)) cur.pins.push(p);   // its earlier words were sent meanwhile: these are new
        pinState.set(pKey, cur);
        onPinEdit?.();
      });
      leaveOnEscape(inp);
      const del = el('button', 'rc-pin-del', '×');
      del.type = 'button';
      del.setAttribute('aria-label', `Remove pin ${idx + 1}`);
      del.dataset.tierControl = 'pin-del:' + key + ':' + idx;
      del.addEventListener('click', () => {
        if (locked()) return;
        const cur = pinState.get(pKey);
        if (cur) cur.pins = cur.pins.filter(pin => pin !== p);
        if (cur && !cur.pins.length && !cur.mode) pinState.delete(pKey);
        onPinEdit?.();
        onPinChange?.();
      });
      row.append(inp, del);
      list.appendChild(row);
    });
    wrap.appendChild(list);
  }
  return wrap;
}

/* ---------- Focus Stage projection bridge & safety state ---------- */
function isOptimisticallyResolved(it) {
  const opt = optimisticallyResolved.get(itemKey(it));
  return Boolean(opt && opt.hash === it.content_hash);
}

function isOptimisticallyReopened(it) {
  const hash = optimisticallyReopened.get(itemKey(it));
  return Boolean(hash && hash === it.content_hash);
}

function isOptimisticallyDismissed(it) {
  const opt = optimisticallyDismissed.get(itemKey(it));
  return Boolean(opt && opt.hash === it.content_hash);
}

function isOptimisticallyUndismissed(it) {
  const opt = optimisticallyUndismissed.get(itemKey(it));
  return Boolean(opt && opt.hash === it.content_hash);
}

function isDismissedForFocus(it) {
  if (isOptimisticallyDismissed(it)) return true;
  if (isOptimisticallyUndismissed(it)) return false;
  return isDismissedReply(it);
}

function isResolvedForFocus(it) {
  if (isOptimisticallyDismissed(it)) return true;
  if (isOptimisticallyUndismissed(it)) return isResolvedReply(it) && !isDismissedReply(it);
  if (isOptimisticallyResolved(it)) return true;
  if (isOptimisticallyReopened(it)) return false;
  return isResolvedReply(it);
}

function pruneOptimisticMaps(allItems) {
  const byKey = new Map();
  const walk = list => {
    for (const it of list || []) {
      byKey.set(itemKey(it), it);
      if (it.nestedChildren?.length) walk(it.nestedChildren);
    }
  };
  walk(allItems);
  for (const [k, opt] of [...optimisticallyResolved.entries()]) {
    const it = byKey.get(k);
    if (!it || isResolvedReply(it) || it.content_hash !== opt.hash || (opt.waiting && opt.graph !== app.graph)) {
      optimisticallyResolved.delete(k);
    }
  }
  for (const [k, hash] of [...optimisticallyReopened.entries()]) {
    const it = byKey.get(k);
    if (!it || !isResolvedReply(it) || it.content_hash !== hash) {
      optimisticallyReopened.delete(k);
    }
  }
  for (const [k, opt] of [...optimisticallyDismissed.entries()]) {
    const it = byKey.get(k);
    if (!it || isDismissedReply(it) || it.content_hash !== opt.hash || (opt.settled && app.graph !== opt.settledGraph)) {
      optimisticallyDismissed.delete(k);
    }
  }
  for (const [k, opt] of [...optimisticallyUndismissed.entries()]) {
    const it = byKey.get(k);
    if (!it || it.content_hash !== opt.hash || (opt.settled && (!isDismissedReply(it) || app.graph !== opt.settledGraph))) {
      optimisticallyUndismissed.delete(k);
    }
  }
  // Reconcile localSettled / localFollowed when server inbox confirms or wakes them.
  const serverTopics = app.model?.inbox?.topics || app.graph?.inbox?.topics;
  if (serverTopics && typeof serverTopics === 'object') {
    for (const [tid, loc] of [...localSettled.entries()]) {
      const srv = serverTopics[tid];
      if (!srv) continue;
      if (srv.disposition === 'settled' && Number(srv.settled_at || 0) >= Number(loc.settledAt || 0) - 5) {
        localSettled.delete(tid);
      } else if (srv.woke_reason || (srv.disposition === 'following' && Number(srv.updated_at || 0) > Number(loc.settledAt || 0))) {
        localSettled.delete(tid);
      }
    }
    for (const [tid] of [...localFollowed.entries()]) {
      const srv = serverTopics[tid];
      if (srv?.disposition === 'following') localFollowed.delete(tid);
    }
  }
  for (const [tid, rec] of [...recordSyncErrors.entries()]) {
    const live = currentItem(rec.key);
    if (!live || isResolvedReply(live)) recordSyncErrors.delete(tid);
  }
  for (const [tid, rec] of [...fyiAckErrors.entries()]) {
    const live = currentItem(rec.key);
    if (!live || live.tier !== 'ack') fyiAckErrors.delete(tid);
  }
}

function findInTree(items, targetKey, ancestors = []) {
  for (const it of items || []) {
    if (itemKey(it) === targetKey) return {item: it, ancestors};
    const kids = activeChildrenOf(it);
    if (kids.length) {
      const hit = findInTree(kids, targetKey, [...ancestors, it]);
      if (hit) return hit;
    }
  }
  return null;
}

// The card on screen when the list dropped it without his doing: its agent closed it, or it went elsewhere.
// Keeps drafts and staged files safe on screen with Copy draft and verified Use as follow-up (C19–C25).
function goneCard(proj) {
  const {topicId, item, message, fyi, acked, agentId, agentEnv} = fs.card || {};
  if (!item || acked || topicId !== fs.selectedTopicId) return null;
  const key = itemKey(item);
  if (isAckPending(key) || optimisticallyResolved.has(key) || optimisticallyDismissed.has(key) || localFollowed.has(topicId) || localSettled.has(topicId)) return null;
  if (proj?.byTopic?.has(topicId)) {
    const liveTopic = proj.byTopic.get(topicId);
    // If card is still in scope under the same agent & env without an incompatible owner swap, render live topic.
    if (liveTopic.card && liveTopic.card.agentId === agentId && liveTopic.agentEnv === agentEnv) return null;
    // If user has NO draft/attachment/pins, follow the live topic directly instead of locking a read-only snapshot.
    if (!hasUnsentDraftOrMedia(item)) return null;
  }
  const live = currentItem(key), source = app.graph.collections?.find(c => c.id === item.source);
  if (live && (isResolvedForFocus(live) || (live.agentId === item.agentId && t3Env(app.model.allById.get(live.agentId)) === agentEnv && live.tier === item.tier))) {
    return null;
  }
  const by = ownerLabel(item);
  const liveAgent = live?.agentId ? app.model.allById.get(live.agentId) : null;
  const sameSessionLive = Boolean(agentId && app.model.allById.get(agentId) &&
    t3Env(app.model.allById.get(agentId)) === agentEnv && H.sendEnabled(app.model.allById.get(agentId)));
  const ownerChanged = live && (live.agentId !== agentId || (liveAgent && t3Env(liveAgent) !== agentEnv));
  const now = ownerChanged ? ownerLabel(live) : '';
  const state = !live ? (source && !source.incomplete ? 'Closed' + (by ? ' by ' + by : '') : 'Not on the map')
    : !live.agentId ? 'Not open'
    : ownerChanged ? 'Moved to ' + (now || 'another agent')
    : live.tier === 'team' ? 'In progress'
    : 'Moved to ' + (live.tier === 'now' ? 'Now' : 'Backlog');
  return {
    ...item,
    gone: {state, message, fyi, sameSessionLive: !ownerChanged && sameSessionLive, origAgentId: agentId, origEnv: agentEnv, live},
    attention: false, overdue: false, priority: '', now_bucket: null, reply: null, nestedChildren: [],
  };
}

// What he wrote on a closed/moved card and did not send, to read, copy, or explicitly use as follow-up (C22 safe!).
function keptWords({message, fyi, sameSessionLive = false, origAgentId = null, origEnv = ''}, topic = null) {
  const kept = [];
  let combinedText = '';
  let keptMedia = null;
  let sourceKey = '';
  for (const key of [message, fyi].filter(Boolean)) {
    const state = H.pendingSends.get(key);
    const words = state?.draft || messageDrafts.get(key) || H.composerDrafts.get(key) || '';
    if (state?.attachments) {
      const attNode = renderStagedAttachment(state.attachments);
      if (attNode) kept.push(attNode);
      if (!keptMedia) keptMedia = state.attachments;
      if (!sourceKey) sourceKey = key;
    }
    if (!words) continue;
    if (!combinedText) { combinedText = words; sourceKey = key; }
    const row = el('div', 'fs-note-row fs-followup-row'), field = row.appendChild(el('textarea', 'card-note-in fs-followup-in fs-kept'));
    field.rows = 1;
    field.value = words;
    field.readOnly = true;
    field.setAttribute('aria-label', 'Not sent');
    field.dataset.tierControl = 'kept:' + key;
    kept.push(row);
  }
  if (combinedText || keptMedia) {
    const actions = el('div', 'fs-kept-actions');
    if (combinedText) {
      const copyBtn = el('button', 'fs-sec-btn', 'Copy draft');
      copyBtn.type = 'button';
      copyBtn.dataset.noGuard = 'true';
      copyBtn.addEventListener('click', async () => {
        if (await H.copyText(combinedText)) showFocusToast('Draft copied');
      });
      actions.appendChild(copyBtn);
    }
    if (sameSessionLive && origAgentId && topic) {
      const origAgent = app.model.allById.get(origAgentId);
      if (origAgent && t3Env(origAgent) === origEnv && H.sendEnabled(origAgent)) {
        const useBtn = el('button', 'fs-pri-btn', 'Use as follow-up');
        useBtn.type = 'button';
        useBtn.addEventListener('click', () => {
          const card = resolvedCardFor(topic.cardKey || itemKey(topic.card || topic), topic.title || topic.card?.title, origAgent.id);
          if (!card) return;
          const targetKey = messageKey(card);
          if (INBOX_IN_CHAT && (!useBtn.isConnected || !sameTarget(origAgent) || !H.sendEnabled(origAgent) ||
              card.agentId !== origAgent.id || hasActiveDelivery(targetKey) || (sourceKey !== targetKey && wrote(targetKey)))) {
            showFocusToast('Draft kept');
            return;
          }
          if (combinedText) messageDrafts.set(targetKey, combinedText);
          if (keptMedia) {
            const targetState = H.pendingSends.get(targetKey) || {keepFailed: true, draft: combinedText};
            targetState.attachments = keptMedia;
            targetState.screenshotScope = cardScope(card);
            H.pendingSends.set(targetKey, targetState);
          }
          if (sourceKey && sourceKey !== targetKey) {
            messageDrafts.delete(sourceKey);
            H.composerDrafts.delete(sourceKey);
            const oldState = H.pendingSends.get(sourceKey);
            if (oldState && !isUnsettled(oldState)) H.pendingSends.delete(sourceKey);
          }
          // A closed card with no previous conversation has no rail row to select yet.
          fs.card = null;
          showChat({agent: origAgentId, env: origEnv, thread: itemKey(card), fyi: topic.section === 'fyi'}, card.title);
        });
        actions.appendChild(useBtn);
      }
    }
    if (actions.hasChildNodes()) kept.push(actions);
  }
  return kept;
}

function collectPendingAndDrafts() {
  const pendingByTopic = new Map();
  const draftsByTopic = new Map();

  const notePending = (tid, info) => {
    if (!tid) return;
    const prev = pendingByTopic.get(tid);
    if (!prev || (info.hasIssue && !prev.hasIssue) || (info.isSending && !prev.isSending && !prev.hasIssue)) {
      pendingByTopic.set(tid, {...prev, ...info});
    }
  };
  const noteDraft = (tid, info) => {
    if (!tid) return;
    const prev = draftsByTopic.get(tid) || {hasDraft: false, hasAttachment: false, preparing: false, hasPins: false};
    draftsByTopic.set(tid, {
      hasDraft: prev.hasDraft || !!info.hasDraft,
      hasAttachment: prev.hasAttachment || !!info.hasAttachment,
      preparing: prev.preparing || !!info.preparing,
      hasPins: prev.hasPins || !!info.hasPins,
    });
  };
  const heldChats = new Map();
  const topicFromDeliveryKey = key => {
    const m = /^(?:task|fyi|followup):([^\n]+)/.exec(key);
    if (!m) return '';
    const raw = m[1];
    if (raw === 'new-chat/new' || raw === 'new-chat') return '';
    if (raw.startsWith('talk:')) {
      const slash = raw.indexOf('/');
      if (slash > 0) {
        const thread = raw.slice(slash + 1);
        if (thread.includes('/')) return 'card:' + thread;
        // The graph may already have replaced this chat with a task. The draft
        // still names its original recipient even if the read receipt does not.
        try {
          const [agent, env] = JSON.parse(decodeURIComponent(raw.slice(5, slash)));
          const talk = {agent, env, thread};
          if (typeof agent === 'string' && typeof env === 'string') heldChats.set(talkKey(talk), talk);
        } catch { /* Ignore malformed browser-local draft keys. */ }
        return 'chat:' + thread;
      }
    }
    return raw.includes('/') ? 'card:' + raw : 'chat:' + raw;
  };

  for (const [key, state] of H?.pendingSends || []) {
    const tid = topicFromDeliveryKey(key);
    if (!tid) continue;
    const queued = state.status === 'queued';
    const isSending = Boolean(state.busy || state.marking || queued);
    const hasIssue = Boolean(state.failed || state.uncertain);
    const status = state.busy ? 'sending'
      : state.marking ? 'sending'
      : queued ? 'queued'
      : state.failed === 'not_started' ? 'not_started'
      : state.uncertain ? 'uncertain'
      : state.failed ? 'failed' : '';
    if (status || isSending || hasIssue) {
      notePending(tid, {status, hasIssue, isSending, queued, notice: state.notice || ''});
    }
    const words = (state.draft || '').trim();
    if (words || state.attachments || state.screenshotPending) {
      noteDraft(tid, {hasDraft: !!words, hasAttachment: !!state.attachments, preparing: !!state.screenshotPending});
    }
  }
  for (const [key, words] of messageDrafts) {
    if (!words || !String(words).trim()) continue;
    const tid = topicFromDeliveryKey(key);
    if (tid) noteDraft(tid, {hasDraft: true});
  }
  for (const [key, words] of H?.composerDrafts || []) {
    if (!words || !String(words).trim()) continue;
    const tid = topicFromDeliveryKey(key);
    if (tid) noteDraft(tid, {hasDraft: true});
  }
  for (const [slot, st] of pinState) {
    if (!st?.pins?.some(p => (p.text || '').trim())) continue;
    const base = slot.split('@')[0];
    const tid = topicFromDeliveryKey(base);
    if (tid) noteDraft(tid, {hasPins: true});
  }
  for (const [tid, rec] of fyiAckErrors) {
    notePending(tid, {status: 'ack_failed', hasIssue: true, isSending: false, notice: rec.message || 'Ack failed'});
  }
  for (const tid of fyiAckPending) {
    notePending(tid, {status: 'ack_pending', hasIssue: false, isSending: true, notice: 'Acknowledging...'});
  }
  for (const [tid, rec] of recordSyncErrors) {
    notePending(tid, {status: 'record_sync_error', hasIssue: true, isSending: false, notice: rec.message || 'Not marked answered'});
  }
  for (const [tid] of needsReviewMap) {
    notePending(tid, {needsReview: true});
  }
  for (const [k] of reopening) {
    notePending('card:' + k, {reopenPending: true});
  }
  for (const [key, talk] of heldChats) {
    const tid = topicIdFor(talk);
    if (!pendingByTopic.has(tid) && !draftsByTopic.has(tid)) heldChats.delete(key);
  }
  return {pendingByTopic, draftsByTopic, heldChats};
}

function mergeInboxWithRemoteSettled() {
  const base = app.model?.inbox || app.graph?.inbox || null;
  if (!fs.settledRemote.length) return base;
  const topics = {...(base?.topics || {})};
  for (const rec of fs.settledRemote) {
    const tid = rec?.topic_id || rec?.topicId;
    if (tid && !topics[tid]) topics[tid] = rec;
  }
  return {...(base || {version: 1, revision: 0, watched_status: {}}), topics};
}

function projectCurrentInbox(overrides = {}) {
  if (!app.model) return projectInbox(null);
  const {allNow = [], allLater = []} = app.model.attention;
  pruneOptimisticMaps([...allNow, ...allLater]);
  const agent = overrides.agentId !== undefined
    ? (overrides.agentId ? focusAgent(overrides.agentId) : null)
    : scopedAgent();
  const scopes = H?.getScopes ? H.getScopes() : {};
  const {pendingByTopic, draftsByTopic, heldChats} = collectPendingAndDrafts();
  const ackPendingSet = new Set();
  for (const it of app.model.attention.allAck || []) {
    if (isAckPending(itemKey(it))) ackPendingSet.add(itemKey(it));
  }
  const proj = projectInbox(app.model, {
    agentId: agent?.id || null,
    project: overrides.project !== undefined ? overrides.project : fs.project,
    query: overrides.query !== undefined ? overrides.query : fs.query,
    expanded: overrides.expanded !== undefined ? overrides.expanded : fs.expanded,
    inScope: agent ? () => true : scopes.inScope || null,
    reveal: overrides.reveal || (INBOX_IN_CHAT && overrides.agentId === undefined ? fs.revealed : null),
    graph: app.graph,
    inbox: mergeInboxWithRemoteSettled(),
    freshTalks: heldChats.size ? new Map([...heldChats, ...freshTalks]) : freshTalks,
    pendingLaunches,
    questionFollows,
    chatTitles,
    isUnread,
    isResolved: isResolvedForFocus,
    isDismissed: isDismissedForFocus,
    pendingByTopic,
    talkStatuses: activeTalkStatuses(),
    draftsByTopic,
    freshAcks,
    ackPending: ackPendingSet,
    localSettled,
    localFollowed,
    history: loadActivityHistory(),
    obfuscate: !!app.ui.obfuscate,
  });
  proj.agent = agent;
  return proj;
}

export function heldTopics() {
  const {pendingByTopic, draftsByTopic} = collectPendingAndDrafts();
  return new Set([...pendingByTopic.keys(), ...draftsByTopic.keys()]);
}

const LIST_TABS = ['now', 'backlog', 'fyi'];
const LIST_TAB_KEY = 'agents-map.chat-tab.v1';
const openSubject = () => JSON.stringify([fs.selectedTopicId, fs.sessionView]);

// The tab on show. Browsing another one leaves the open conversation alone, until the reader opens something else.
function listTab(proj) {
  if (fs.listTab?.subject === openSubject()) return fs.listTab.id;
  if (fs.sessionView) return 'chat';   // the general chat has no list
  if (fs.section === 'settled') return 'backlog';
  if (fs.section === 'snoozed') return proj.allByTopic.get(fs.selectedTopicId)?.snoozedConversation ? 'backlog' : 'now';
  return LIST_TABS.includes(fs.section) ? fs.section : 'now';
}

function browseTab(id) {
  fs.listTab = {id, subject: openSubject()};
  store('local', LIST_TAB_KEY, id);
}

// The list beside the general chat, once it is asked for: what waits for him, else the tab he used last.
function leaveChatTab() {
  const proj = projectCurrentInbox();
  if (listTab(proj) !== 'chat') return false;
  showTab(firstListTab(proj));
  return true;
}

function firstListTab(proj) {
  const last = store('local', LIST_TAB_KEY), has = id => proj.counts[id] > 0;
  return has('now') ? 'now' : LIST_TABS.includes(last) && has(last) ? last : LIST_TABS.find(has) || 'backlog';
}

const snoozedIn = (proj, tab) => proj.sections.snoozed.filter(t => !tab || tab === (t.snoozedConversation ? 'backlog' : 'now'));

// Flat ordered list of the topics on show (used by j/k, ↑/↓, and sibling advance). A search lists every tab.
function visibleOrderedTopics(proj) {
  const out = [], tab = fs.query.trim() ? null : listTab(proj), on = id => !tab || tab === id;
  if (on('now')) out.push(...proj.preview.now.shown);
  if (on('backlog')) {
    out.push(...proj.preview.backlog.shown);
    if (proj.agent && (!proj.preview.compact || fs.expanded.backlogContext)) out.push(...proj.sections.backlogContext);
    if (fs.doneOpen || !tab) out.push(...proj.sections.done);
  }
  if (on('fyi')) {
    if (proj.preview.fyi.grouped) {
      for (const g of proj.preview.fyi.shownGroups) if (!fyiCollapsed.has(g.key)) out.push(...g.shown);
    } else out.push(...proj.preview.fyi.shown);
  }
  if (fs.snoozedOpen) out.push(...snoozedIn(proj, tab));
  if (on('backlog') && (fs.settledOpen || !tab)) out.push(...proj.sections.settled);
  return out;
}

function firstUsefulTopicInSection(proj, section) {
  if (section === 'now') return proj.sections.now[0] || null;
  if (section === 'backlog') {
    return proj.sections.backlog.find(t => t.card?.tier === 'later') ||
      proj.sections.backlog[0] ||
      (proj.agent ? proj.sections.backlogContext[0] : null) || null;
  }
  if (section === 'fyi') {
    if (proj.preview.fyi.grouped) {
      const unseenGroup = proj.preview.fyi.groups.find(g => g.unseenCount > 0 || g.unreadCount > 0 || g.issueCount > 0) || proj.preview.fyi.groups[0];
      if (unseenGroup) {
        fyiCollapsed.delete(unseenGroup.key);
        return unseenGroup.items[0] || null;
      }
    }
    return proj.sections.fyi.find(t => t.freshAck || t.unread) || proj.sections.fyi[0] || null;
  }
  if (section === 'snoozed') return proj.sections.snoozed[0] || null;
  if (section === 'settled') return proj.sections.settled[0] || null;
  return null;
}

function firstAvailableTopic(proj, preferredSection = fs.section) {
  const order = [preferredSection, ...LIST_TABS].filter((s, i, a) => s && a.indexOf(s) === i);
  for (const sec of order) {
    const hit = firstUsefulTopicInSection(proj, sec);
    if (hit) return hit;
  }
  return null;
}

/* ---------- Focus Stage lifecycle ---------- */
export function isFocusStageOpen() {
  const popover = $('popover');
  return fs.open && !popover.hidden && popover.classList.contains('focus-stage');
}

// A redraw would interrupt typing, an open preview or an open snooze picker, so Live refreshes wait.
export function holdingFocusStage() {
  const popover = $('popover');
  if (!isFocusStageOpen()) return false;
  if (selectingTalk() || popover.querySelector('.chat-control[aria-expanded=true]')) return true;
  const active = document.activeElement;
  if (active?.matches('.fs-kept')) return true;
  if (active && popover.contains(active) && !active.closest('.fs-chat') && !(active.matches('.fs-followup-in') && !active.value) &&
      ((active instanceof HTMLInputElement && active.type !== 'checkbox' && !active.readOnly) ||
       (active instanceof HTMLTextAreaElement && !active.readOnly) ||
       active instanceof HTMLSelectElement)) {
    return true;
  }
  if ($('task-lightbox').open) return true;
  const picker = H.getSnoozePicker()?.picker;
  return Boolean(picker?.isConnected && !picker.closest('[hidden]'));
}

export function syncBarHeight() {
  const bar = $('bar');
  if (!bar) return;
  const bottom = Math.ceil(bar.getBoundingClientRect().bottom);
  if (bottom > 0) document.documentElement.style.setProperty('--bar-h', bottom + 'px');
}

// An answer or a reply can leave the open item in Backlog or make it a chat.
function showSectionOf(topicId) {
  const proj = projectCurrentInbox(), section = proj.byTopic.get(topicId)?.section, tab = listTab(proj);
  fs.section = fs.tab = LIST_TABS.includes(section) ? section : 'backlog';
  // He may be working down this list. Leave it only when nothing remains.
  fs.listTab = proj.sections[tab]?.length ? {id: tab, subject: openSubject()} : null;
  setActiveTabMeta(fs.section);
}

function setActiveTabMeta(section) {
  const sec = normalizeSection(section);
  const popover = $('popover');
  const kind = fs.sessionView ? 'chat' : POPOVER_KIND[sec] || 'now';
  popover.dataset.kind = kind;
  popover.dataset.section = sec;
  if (INBOX_IN_CHAT) {
    const label = sec === 'fyi' ? 'FYI' : sec[0].toUpperCase() + sec.slice(1);
    popover.removeAttribute('aria-labelledby');
    popover.setAttribute('aria-label', fs.next ? 'Decide next' : fs.compose ? 'New chat' : fs.sessionView ? 'Conversation' : label);
  } else popover.setAttribute('aria-labelledby', sec === 'fyi' ? 'tier-ack' : 'tier-' + kind);
  syncBarExpanded(fs.sessionView ? null : sec);
}

// Focus Stage and Settings take Display off the page, and its panel with it: it would cover their bottom-right corner.
export function hideDisplay(hidden) {
  $('view').hidden = hidden;
  if (!hidden) return;
  $('view-panel').hidden = true;
  $('btn-view').setAttribute('aria-expanded', 'false');
}

export function linkNotice(notice) {
  if (isFocusStageOpen()) showFocusToast(notice);
  else flash(notice);
}

function captureInbox() {
  const {section, tab, project, expanded, snoozedOpen, selectedTopicId, selectedKey,
    agentId, card, sessionView, sessionAgentId, sessionOrigin, sessionMessageId, trigger, revealed, pausedNext, next} = fs;
  return {view: captureFocusView($('popover')), list: $('popover').classList.contains('review-list'),
    search: captureSearch(),
    place: {section, tab, project, expanded, snoozedOpen, selectedTopicId, selectedKey,
      agentId, card, sessionView, sessionAgentId, sessionOrigin, sessionMessageId, trigger, revealed, pausedNext, next}};
}

function restoreInbox(origin, focus = true) {
  Object.assign(fs, origin.place);
  restoreSearch(origin.search);
  fs.shown = null;
  setActiveTabMeta(fs.section);
  // Bind the selected card before switching a single-pane window back to its list.
  renderFocusStage();
  showReviewList(origin.list);
  restoreScroll(origin.view, focus);
}

function linkReturn() {
  const origin = fs.linkOrigin;
  if (!origin) return false;
  navigation++;
  fs.linkOrigin = null;
  restoreInbox(origin);
  return true;
}

// Check before changing the stage: without a match it would pick the first available card.
export async function openLinkedCard(key, trigger, current) {
  const tid = topicIdFor(key);
  const turn = navigation;
  const cancelled = () => !current() || app.ui.obfuscate || (trigger && !trigger.isConnected) || (INBOX_IN_CHAT && navigation !== turn);
  function lookup() {
    const proj = projectCurrentInbox({agentId: null, project: 'All', query: ''});
    const hit = proj.allByTopic.get(tid) || selectedNestedTopic(proj, key)?.root;
    if (hit || !INBOX_IN_CHAT) return hit;
    for (const topic of proj.allByTopic.values()) {
      if (topic.card && findInTree([topic.card], key)) return topic;
    }
    return null;
  }
  let target = lookup();
  if (!target && !app.graph?.demo) {
    // Only recent settled topics come with the graph. Search by the canonical ID,
    // leaving the user's Settled search and pagination alone.
    let cursor = '';
    try {
      do {
        const res = await queryInboxTopics({disposition: 'settled', q: tid, cursor});
        if (cancelled()) return;
        const match = res.items?.find(row => row.topic_id === tid);
        if (match) {
          fs.settledRemote.push(match);
          break;
        }
        cursor = res.next_cursor;
      } while (cursor);
    } catch { /* the card may still have arrived on a live refresh */ }
    if (cancelled()) return;
    target = lookup();
  }
  if (cancelled()) return;
  if (!target) return linkNotice('Card not found');
  const linkOrigin = INBOX_IN_CHAT && isFocusStageOpen() && $('popover').contains(trigger) ? captureInbox() : null;
  const agent = target.agentId && app.model.allById.get(target.agentId);
  const owner = INBOX_IN_CHAT && agent && t3Env(agent) === target.agentEnv ? agentRef(agent) : null;
  const fromAgent = isFocusStageOpen() && fs.agentId;
  openFocusStage(target.section, {
    itemKey: key, trigger, linkOrigin, reveal: target.topicId, owner,
    ...(fromAgent ? {agentId: owner?.id || fs.agentId} : {}),
  });
}

export function openFocusStage(tab, options = {}) {
  if (!app.model) return;
  if (INBOX_IN_CHAT) {
    const {trigger, agentId} = options;
    const owner = agentId && app.model.allById.get(agentId);
    if (deferChatChange(() => {
      if (app.ui.obfuscate || (trigger && !trigger.isConnected)) return;
      const current = agentId && app.model?.allById.get(agentId);
      if (owner && (!current || current.ws !== owner.ws || t3Env(current) !== t3Env(owner))) return;
      openFocusStage(tab, options);
    })) return;
  }
  if (INBOX_IN_CHAT && !options.enlarge && !options.restoring && !options.sessionView && !options.linkOrigin &&
      !options.trigger?.closest?.('#bar-tiers') && (options.agentId || options.itemKey || options.topicId)) {
    const proj = projectCurrentInbox({agentId: options.agentId || null, project: 'All', query: ''});
    const id = options.topicId || (options.itemKey && topicIdFor(options.itemKey));
    const section = tab === 'agent' ? pickAgentFocusTab(proj.counts) : normalizeSection(options.section || tab);
    const issue = options.trigger?.matches?.('.delivery-issue') && [...proj.byTopic.values()].find(t => t.hasIssue);
    const unread = options.unreadOnly && proj.sections[section]?.filter(t => t.unread)
      .sort((a, b) => (b.talk?.replied || 0) - (a.talk?.replied || 0))[0];   // the counter he pressed comes first
    const topic = unread || (id ? proj.allByTopic.get(id) : issue || firstUsefulTopicInSection(proj, section) || firstAvailableTopic(proj, section));
    if (openExistingSubject(topic, options.trigger, tab === 'agent' ? options.agentId : null)) return;
  }
  if (INBOX_IN_CHAT && !options.restoring) moveWindows(() => showFocusStage(tab, options));
  else showFocusStage(tab, options);
}

function showFocusStage(tab, {
  itemKey: wantedKey = null,
  agentId = null,
  trigger = null,
  section = null,
  topicId: wantedTopicId = null,
  unreadOnly = false,
  sessionView = false,
  sessionAgentId = null,
  linkOrigin = null,
  reveal = null,
  list = null,
  owner = null,
  restoring = false,
  restoreDrawer = false,
  resume = null,
} = {}) {
  if (!app.model) return;
  const popover = $('popover');
  const toggleFocused = trigger && trigger === document.activeElement;
  navigation++;
  fs.next = fs.pausedNext = fs.shown = null;
  if (!INBOX_IN_CHAT) clearUndoBanner();
  else $('workspace').querySelector(':scope > .chat-receipt')?.remove();
  H.prepareFocusStage();
  const slot = trigger?.closest?.(INBOX_IN_CHAT ? '.chat-slot, .chat-chip, article.chat-expanded' : '.chat-slot');
  const chatAgent = slot && slot.dataset.agentId === agentId ? app.model.allById.get(agentId)
    : INBOX_IN_CHAT && owner?.id && verifiedCompose(owner) ? app.model.allById.get(owner.id) : null;
  fs.trigger = {node: trigger, agentId, slot, chatAgent};
  fs.linkOrigin = linkOrigin;
  fs.revealed = reveal;
  const preferList = !agentId && !sessionView && !wantedKey && !wantedTopicId && !unreadOnly && tab !== 'session';
  beginReview(popover, trigger, list ?? preferList, restoring, resume?.slim, restoreDrawer);
  fs.sessionAgentId = null;
  fs.agentId = agentId && focusAgent(agentId) ? agentId : null;
  fs.cardAgentId = fs.compose = fs.sessionOrigin = null;
  fs.sessionMessageId = null;
  cancelSettledSearch();
  fs.query = '';
  fs.expanded = {};
  fs.snoozedOpen = false;
  fs.settledOpen = fs.doneOpen = false;
  fs.listTab = null;
  fs.project = 'All';
  fs.card = null;
  freshAcks.clear();
  fs.open = true;
  if (resume) {
    fs.linkOrigin = resume.linkOrigin;
    for (const key of resume.fresh) freshAcks.add(key);
    mountFocusStage(popover);
    restoreInbox(resume, resume.focus);
    return;
  }

  const wantsSession = tab === 'session' || sessionView === true;
  const wantsUnread = tab === 'unread' || unreadOnly === true;
  let targetSection = normalizeSection(section || (wantsSession || wantsUnread ? 'backlog' : tab));
  let resolvedTopicId = wantedTopicId || (wantedKey ? topicIdFor(wantedKey) : null);

  fs.sessionView = wantsSession && !app.ui.obfuscate && canChatAgent(sessionAgentId ? focusAgent(sessionAgentId) : scopedAgent());
  if (fs.sessionView) {
    fs.sessionAgentId = sessionAgentId;
    fs.sessionOrigin = {topicId: resolvedTopicId, section: targetSection, agentId: fs.agentId, project: 'All', railScroll: 0, detailScroll: 0};
  }

  fs.section = targetSection;
  fs.tab = targetSection;

  const proj = projectCurrentInbox();
  if (INBOX_IN_CHAT && tab === 'agent') {
    targetSection = pickAgentFocusTab(proj.counts);
    if (trigger?.matches?.('.delivery-issue')) resolvedTopicId = [...proj.byTopic.values()].find(t => t.hasIssue)?.topicId || null;
  }
  const nestedRoot = wantedKey && !proj.allByTopic.has(resolvedTopicId) && selectedNestedTopic(proj, wantedKey)?.root;
  if (wantsUnread) {
    const all = [...proj.sections.now, ...proj.sections.backlog, ...proj.sections.fyi, ...proj.sections.snoozed]
      .filter(t => t.unread);
    const here = all.filter(t => t.section === targetSection), unread = here.length ? here : all;   // the counter he pressed
    const firstUnread = INBOX_IN_CHAT ? unread.find(t => t.topicId === resolvedTopicId) ||
      unread.sort((a, b) => (b.talk?.replied || 0) - (a.talk?.replied || 0))[0] : unread[0];
    if (INBOX_IN_CHAT && !firstUnread) resolvedTopicId = null;
    if (firstUnread) {
      resolvedTopicId = firstUnread.topicId;
      targetSection = firstUnread.section;
    }
  } else if (resolvedTopicId) {
    const hit = proj.byTopic.get(resolvedTopicId) || proj.allByTopic.get(resolvedTopicId) || nestedRoot;
    if (hit) {
      targetSection = hit.section === 'backlogContext' ? 'backlog' : hit.section;
      if (targetSection === 'snoozed') fs.snoozedOpen = true;
      if (targetSection === 'settled') fs.settledOpen = true;
    }
  } else {
    // An empty Backlog can still hold past conversations below its list.
    const past = targetSection === 'backlog' && !proj.sections.backlog.length && (proj.sections.done[0] ||
      proj.sections.settled[0] || proj.sections.snoozed.find(t => t.snoozedConversation));
    const pick = firstUsefulTopicInSection(proj, targetSection) || past || firstAvailableTopic(proj, targetSection);
    if (pick) {
      resolvedTopicId = pick.topicId;
      if (!proj.sections[targetSection]?.length) {
        targetSection = pick.section === 'backlogContext' ? 'backlog' : pick.section;
      }
      if (targetSection === 'snoozed') fs.snoozedOpen = true;
      if (targetSection === 'settled') fs.settledOpen = true;
    }
  }

  // Ensure the jumped-to section is expanded enough to show its target row.
  ensureTopicMaterialized(proj, targetSection, nestedRoot?.topicId || resolvedTopicId);

  fs.section = targetSection;
  fs.tab = targetSection;
  fs.selectedTopicId = resolvedTopicId;
  fs.selectedKey = resolvedTopicId ? (cardKeyOfTopic(resolvedTopicId) || resolvedTopicId) : null;
  fs.trigger.pill = MAP_PILLS[POPOVER_KIND[targetSection] || 'now'];

  mountFocusStage(popover);
  if (!fs.sessionView && LIST_TABS.includes(targetSection)) store('local', LIST_TAB_KEY, targetSection);
  setActiveTabMeta(targetSection);
  if (fs.sessionView && trigger?.matches?.('.chat-list-toggle')) browseTab(firstListTab(proj));
  const chat = renderFocusStage();
  if (restoring && INBOX_IN_CHAT) return;
  // Keep keyboard focus on the control being replaced. An overlay also
  // needs focus on the list because the composer is covered.
  if (INBOX_IN_CHAT && trigger?.matches?.('.chat-list-toggle') && (toggleFocused || popover.classList.contains('review-list'))) {
    const sidebar = popover.querySelector('.review-sidebar');
    if (sidebar?.getClientRects().length) sidebar.focus({preventScroll: true});
    else focusReviewList();
  } else if (chat) chat.focus();
  else if (INBOX_IN_CHAT && trigger?.matches?.('.chat-expand') && focusMessage()) return;
  else {
    scrollRailToSection(targetSection, {instant: true});
    if (INBOX_IN_CHAT && (wantedKey || wantedTopicId)) popover.querySelector('.fs-row.active')?.scrollIntoView({block: 'nearest'});
    focusActiveJump();
  }
}

function mountFocusStage(popover) {
  unmountTalk();   // the conversation on show opens anew, at what came in
  if (!INBOX_IN_CHAT) hideDisplay(true);
  syncBarHeight();
  popover.hidden = false;
  popover.classList.add('focus-stage');
  popover.style.left = '';
  popover.style.top = '';
  popover.setAttribute('role', 'dialog');
  if (!INBOX_IN_CHAT) popover.setAttribute('aria-modal', 'true');
  const backdrop = $('focus-backdrop');
  if (backdrop) backdrop.hidden = INBOX_IN_CHAT;
  document.body.classList.add(INBOX_IN_CHAT ? 'chat-review-open' : 'focus-stage-open');
}

function ensureTopicMaterialized(proj, section, topicId) {
  if (!proj?.preview) return;
  if (proj.preview.compact && (section === 'backlog' || (section === 'fyi' && !proj.preview.fyi.grouped))) {
    const list = proj.sections[section] || [];
    const idx = topicId ? list.findIndex(t => t.topicId === topicId) : 0;
    if (idx >= (fs.expanded[section] || BACKLOG_PREVIEW)) {
      fs.expanded[section] = Math.max(PAGE_SIZE, Math.ceil((idx + 1) / PAGE_SIZE) * PAGE_SIZE);
    }
  } else if (section === 'fyi' && proj.preview.fyi.grouped && topicId) {
    const gIdx = proj.preview.fyi.groups.findIndex(g => g.items.some(t => t.topicId === topicId));
    if (gIdx >= 0) {
      const group = proj.preview.fyi.groups[gIdx];
      fyiCollapsed.delete(group.key);
      if (!group.shown.some(t => t.topicId === topicId)) expandFyiGroup(group.key);
      if (gIdx >= (fs.expanded.fyi || FYI_GROUPS_PREVIEW)) {
        fs.expanded.fyi = Math.max(PAGE_SIZE, Math.ceil((gIdx + 1) / PAGE_SIZE) * PAGE_SIZE);
      }
    }
  }
}

function expandFyiGroup(key) {
  fs.expanded.fyiItems = {...fs.expanded.fyiItems, [key]: true};
}

/* ---------- a reload after an update ---------- */
const hasWords = draft => [draft?.title, draft?.text ?? draft].some(words => typeof words === 'string' && words.trim());
function cardGone(deliveryKey) {
  const key = /^(?:task|fyi|followup):([^\n]+)/.exec(deliveryKey)?.[1];
  const list = key && app.graph.collections?.find(collection => collection.id === key.slice(0, key.lastIndexOf('/')));
  return Array.isArray(list?.items) && !list.incomplete && !currentItem(key);
}
const keptWord = (key, words) => messageDrafts.keeps(key, words) || H.composerDrafts.keeps(key, words);
holdsWritten(() => !!app.model && [...H.composerDrafts, ...messageDrafts, ...[...H.pendingSends].map(([key, state]) => [key, state.draft])]
  .some(([key, draft]) => hasWords(draft) && !keptWord(key, draft) && !cardGone(key)));
holdsWritten(() => !!app.model && ([...pinState].some(([key, {pins}]) => pins.length && !cardGone(key)) ||
  [...H.pendingSends].some(([key, state]) => (state.attachments || state.screenshotPending) && !cardGone(key))));
holdsWritten(() => INBOX_IN_CHAT && !!app.model && [...draftSources].some(([key, source]) => {
  const live = currentItem(source.item);
  return source.files.length || ((!live || messageKey(live) !== key) && (wrote(key) || hasPins(key)));
}));
holdsReload(() => !!fs.next || !!fs.pausedNext || !!fs.linkOrigin?.place.next || !!fs.linkOrigin?.place.pausedNext);
holdsWritten(() => !!app.model && fs.open && closedUnsent());
holdsReload(() => !!app.model && ([...H.pendingSends].some(([key, state]) => state.busy || state.marking ||
  ((state.request || state.uncertain || (state.failed && state.failed !== 'not_started')) && !cardGone(key))) ||
  fyiAckPending.size > 0 || fyiAckErrors.size > 0 || !$('focus-toast').hidden));

keepsPlace('inbox', () => {
  if (!isFocusStageOpen()) return null;
  const {section, agentId, project, expanded, selectedTopicId, selectedKey, sessionView, sessionAgentId, sessionOrigin, compose, snoozedOpen, settledOpen, trigger} = fs;
  const view = captureFocusView($('popover'));
  if (view.fsCtrl?.startsWith('link:')) view.fsCtrl = null;
  return {
    section, agentId, project, expanded, selectedTopicId, selectedKey, sessionView, sessionAgentId, sessionOrigin,
    compose, snoozedOpen, settledOpen, from: trigger?.agentId, view,
    ...(INBOX_IN_CHAT ? {list: $('popover').matches('.review-list, .review-small:not(.single-pane, .review-folded)'), reveal: fs.revealed,
      drawer: $('popover').classList.contains('review-small'),
      owner: trigger?.chatAgent && agentRef(trigger.chatAgent)} : {}),
    versions: [...heroVersions], fresh: [...freshAcks],
  };
});

export function restoreFocusStage() {
  const place = placeOf('inbox');
  if (!place) return;
  if (INBOX_IN_CHAT && place.owner && !verifiedCompose(place.owner) && place.sessionView) return;
  for (const [key, version] of place.versions || []) heroVersions.set(key, version);
  openFocusStage(place.section || place.tab || 'now', {
    topicId: place.selectedTopicId || null,
    itemKey: place.selectedTopicId ? null : place.selectedKey,
    agentId: place.agentId,
    sessionView: !!place.sessionView,
    sessionAgentId: place.sessionAgentId || null,
    list: place.list, reveal: place.reveal, owner: place.owner, restoring: true, restoreDrawer: !!place.drawer,
  });
  if (!isFocusStageOpen()) return;
  for (const key of place.fresh || []) freshAcks.add(key);
  if (place.expanded && typeof place.expanded === 'object') fs.expanded = {...place.expanded};
  fs.snoozedOpen = !!place.snoozedOpen;
  fs.settledOpen = !!place.settledOpen;
  if (fs.trigger) fs.trigger.agentId = place.from;
  if (!app.ui.obfuscate) {
    fs.project = 'All';
    if (place.compose && (!fs.agentId || (!place.compose.launch && place.compose.id === fs.agentId))) {
      fs.compose = restoreCompose(place.compose);
    }
    if (place.sessionOrigin) fs.sessionOrigin = place.sessionOrigin;
  }
  renderFocusStage();
  restoreScroll(place.view);
}

function detailReader(root) {
  return cardScroller(root.querySelector('.fs-scroll'));
}

function restoreScroll(view, focus = true) {
  const popover = $('popover');
  restoreFocusView(popover, view, focus);
  const detail = detailReader(popover), at = detail?.scrollTop;
  const pictures = [...detail?.querySelectorAll('img') || []].filter(img => !img.complete);
  if (pictures.length) {
    Promise.all(pictures.map(img => new Promise(done => { img.onload = img.onerror = done; })))
      .then(() => { if (detail.isConnected && detail.scrollTop === at) detail.scrollTop = view.detailScroll; });
  }
}

// Closing Focus ends a Decide next round, also a paused one, and drops a closed card, the only way back to what is written there.
const closedUnsent = () => !!fs.card?.item && !currentItem(itemKey(fs.card.item)) && hasUnsentDraftOrMedia(fs.card.item);
const keepsFocus = () => isFocusStageOpen() && (!!(fs.next || fs.pausedNext) || closedUnsent());

export function closeFocusStage() {
  if (!fs.open) return;
  navigation++;
  const popover = $('popover');
  const backdrop = $('focus-backdrop');
  unmountChat();
  unmountTalk();
  if (!INBOX_IN_CHAT) clearUndoBanner();
  fs.open = false;
  fs.linkOrigin = fs.revealed = fs.moveFrom = null;
  if (INBOX_IN_CHAT) popover.removeAttribute('aria-label');
  forgetSentTo();
  fs.agentId = fs.cardAgentId = fs.compose = fs.sessionOrigin = fs.pausedNext = null;
  fs.sessionView = false;
  fs.sessionAgentId = fs.sessionMessageId = null;
  cancelSettledSearch();
  fs.query = '';
  const trigger = fs.trigger;
  fs.trigger = null;
  freshAcks.clear();
  fs.next = null;
  popover.classList.remove('focus-stage', 'next');
  popover.removeAttribute('aria-modal');
  delete popover.dataset.section;
  if (backdrop) backdrop.hidden = true;
  document.body.classList.remove('focus-stage-open', 'chat-review-open');
  popover.hidden = true;
  endReview();
  if (INBOX_IN_CHAT) syncUndoBannerDom();
  else hideDisplay(false);
  syncBarExpanded(null);
  return trigger;
}

export function isFocusStageViewWide(tab = fs.section) {
  return isFocusStageOpen() && !fs.agentId && fs.section === normalizeSection(tab);
}

const MAP_PILLS = {now: '.now-chip', backlog: '.backlog-chip', fyi: '.ack-pill', chat: '.agent-chat'};

export function focusReturnTarget(trigger = fs.trigger) {
  const {node, agentId, pill, slot} = trigger || {};
  const agent = agentId ? H.agentInView(agentId) : null;
  return [node, pill && slot?.querySelector(pill), slot?.querySelector('.chat-expand'), slot,
    pill && agent?.el?.querySelector(pill), agent?.el, agent?.subagentParent?.el]
    .find(n => n?.isConnected && !n.disabled && !n.closest('[hidden], [inert]') && n.getClientRects().length > 0 &&
      getComputedStyle(n).visibility === 'visible') || H.tierFocusTarget(POPOVER_KIND[fs.section] || 'now');
}

function focusActiveJump() {
  const root = $('popover');
  const target = root.matches('.single-pane:not(.review-list)') ? root.querySelector('.fs-card')
    : root.querySelector('.fs-jump-pill.active');
  target?.focus({preventScroll: true});
}

function scrollRailToSection(section, {instant = false} = {}) {
  const rail = $('popover').querySelector('.fs-rail-list');
  const head = rail?.querySelector(`[data-fs-section-head="${section}"]`);
  if (rail && !head) rail.scrollTop = 0;   // a tab opens at its top
  if (!rail || !head) return;
  const reduced = instant || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const top = Math.max(0, rail.scrollTop + head.getBoundingClientRect().top - rail.getBoundingClientRect().top - 4);
  if (reduced) rail.scrollTop = top;
  else rail.scrollTo({top, behavior: 'smooth'});
}

function jumpToSection(section, {selectFirst = true, focusSection = false} = {}) {
  const sec = normalizeSection(section);
  fs.listTab = null;
  if (LIST_TABS.includes(sec)) store('local', LIST_TAB_KEY, sec);
  navigation++;
  H.closeSnoozePicker(false);
  fs.compose = null;
  if (fs.sessionView) {
    fs.sessionView = false;
    fs.sessionAgentId = fs.sessionMessageId = null;
  }
  if (sec === 'snoozed') fs.snoozedOpen = true;
  if (sec === 'settled') {
    fs.settledOpen = true;
    void loadSettledRemote(false);
  }
  const proj = projectCurrentInbox();
  if (proj.preview.compact && (sec === 'backlog' || sec === 'fyi')) {
    fs.expanded[sec] = Math.max(fs.expanded[sec] || 0, PAGE_SIZE);
  }
  const switching = fs.section !== sec;
  fs.section = sec;
  fs.tab = sec;
  setActiveTabMeta(sec);
  if (selectFirst && (switching || !fs.selectedTopicId || proj.byTopic.get(fs.selectedTopicId)?.section !== sec)) {
    const first = firstUsefulTopicInSection(proj, sec);
    if (first) {
      fs.selectedTopicId = first.topicId;
      fs.selectedKey = first.cardKey || first.itemKey || first.topicId;
    }
  }
  renderFocusStage();
  scrollRailToSection(sec);
  if (focusSection) {
    const row = $('popover').querySelector('.fs-row.active');
    (row || $('popover').querySelector(`[data-fs-jump="${sec}"]`))?.focus({preventScroll: true});
  }
}

// Whom Session goes to from what is on show.
const chatTarget = () => fs.compose ? verifiedCompose(fs.compose)?.id || null
  : fs.agentId || fs.cardAgentId || (fs.allClear && liveAgentOf(fs.sentTo)?.id) || null;

// Explicit full-transcript Session deep dive with crisp ← Back return to the selected topic.
function openChat(agentId, messageId = null) {
  const agent = focusAgent(agentId);
  if (!canChatAgent(agent)) return;
  if (fs.next) leaveDeciding();
  navigation++;
  showReviewList(false);
  H.closeSnoozePicker(false);
  if (!fs.sessionView) {
    const pop = $('popover');
    fs.sessionOrigin = {
      topicId: fs.selectedTopicId,
      section: fs.section,
      agentId: fs.agentId,
      project: fs.project,
      railScroll: pop.querySelector('.fs-rail-list')?.scrollTop || 0,
      detailScroll: detailReader(pop)?.scrollTop || 0,
      caret: INBOX_IN_CHAT ? fieldSelection(pop.querySelector('.fs-detail .fs-followup-in:not([readonly])')) : null,
    };
  }
  fs.sessionView = true;
  fs.listTab = null;
  fs.sessionAgentId = agentId;
  fs.sessionMessageId = messageId || null;
  fs.compose = null;
  setActiveTabMeta(fs.section);
  const pane = renderFocusStage();
  if (messageId) pane?.reveal(messageId);
  else pane?.focus();
}

function leaveSession() {
  if (!fs.sessionView) return false;
  navigation++;
  const origin = fs.sessionOrigin;
  fs.sessionView = false;
  fs.sessionAgentId = null;
  fs.sessionMessageId = null;
  fs.sessionOrigin = null;
  if (origin) {
    fs.section = origin.section || fs.section;
    fs.tab = fs.section;
    if (origin.topicId) {
      fs.selectedTopicId = origin.topicId;
      fs.selectedKey = cardKeyOfTopic(origin.topicId) || origin.topicId;
    }
    if (origin.project) fs.project = origin.project;
  }
  setActiveTabMeta(fs.section);
  renderFocusStage();
  if (origin) {
    const pop = $('popover');
    const rail = pop.querySelector('.fs-rail-list'), detail = detailReader(pop);
    if (rail && origin.railScroll) rail.scrollTop = origin.railScroll;
    if (detail && origin.detailScroll) detail.scrollTop = origin.detailScroll;
    if (origin.caret && origin.topicId === fs.selectedTopicId) {
      const field = pop.querySelector('.fs-detail .fs-followup-in:not([readonly])');
      if (field?.dataset.tierControl === origin.caret.control) {
        field.focus({preventScroll: true});
        field.setSelectionRange(...origin.caret.range);
        return true;
      }
    }
  }
  $('popover').querySelector('.fs-card, .fs-row.active')?.focus({preventScroll: true});
  return true;
}

function syncBarExpanded(activeSection) {
  if (!H?.tierButtons) return;
  const section = activeSection && normalizeSection(activeSection);
  const kind = section === 'settled' ? 'backlog' : section === 'snoozed' ? 'now' : section;
  for (const [k, btn] of Object.entries(H.tierButtons)) {
    btn.setAttribute('aria-expanded', String(kind === k && !fs.agentId));
  }
}

function calmFyis(items) {
  const fresh = items.filter(it => it && !it.ackSeen);
  if (!fresh.length) return;
  const byOwner = new Map();
  for (const it of fresh) {
    freshAcks.add(itemKey(it));
    const agent = app.model.allById.get(it.agentId);
    if (!byOwner.has(agent)) byOwner.set(agent, []);
    byOwner.get(agent).push(it);
  }
  for (const [agent, items] of byOwner) markAckSeen(agent || {ackItems: items, needMarks: []}, items);
  H.syncSeenAcks([...byOwner.keys()].filter(agent => agent && !agent.unseenAcks));
}

const isFreshAck = it => !!it && (!it.ackSeen || freshAcks.has(itemKey(it)));

const isReadOnlyItem = it => it.tier === 'coming' || it.tier === 'team';
function isReadOnlyKey(key) {
  const {allComing, allTeam} = app.model.attention;
  return [...allComing, ...allTeam].some(it => itemKey(it) === key);
}

function focusFailedItem(preferredTab, key, fallbackNotice = '', fallbackHref = null, fallbackAgent = '', {message = false, unsure = null} = {}) {
  const open = isFocusStageOpen();
  if ((fs.next || (!message && pendingDecision(key))) && cameBack(key, {message, unsure})) return;
  // A task can become read-only during a send. Its new card has no delivery controls.
  if (!open || fs.next || isReadOnlyKey(key)) {
    if (!app.ui.obfuscate && fallbackNotice) {
      showFocusToast(fallbackNotice);
      flash(fallbackNotice, fallbackHref && fallbackAgent ? {label: 'Open ' + fallbackAgent + ' ↗', href: fallbackHref} : null,
        15000, {sensitive: true});
    }
    return;
  }
  const tid = topicIdFor(key);
  // A late refusal belongs to its original row. Never replace a different editor with it.
  if (INBOX_IN_CHAT && (fs.compose || fs.sessionView || fs.selectedTopicId !== tid)) {
    if (!app.ui.obfuscate && fallbackNotice) showFocusToast(fallbackNotice);
    H.syncRepliesPill();
    syncChatWorkspace();
    return;
  }
  const proj = projectCurrentInbox();
  const hit = proj.byTopic.get(tid) || proj.allByTopic.get(tid);
  if (!hit) {
    if (!app.ui.obfuscate && fallbackNotice) showFocusToast(fallbackNotice);
    return;
  }
  if (!proj.byTopic.has(tid) && fs.agentId) {
    if (!app.ui.obfuscate && fallbackNotice) showFocusToast(fallbackNotice);
    return;
  }
  if (!proj.byTopic.has(tid) && fs.project !== 'All') fs.project = 'All';
  fs.compose = null;
  fs.sessionView = false;
  fs.sessionAgentId = null;
  fs.selectedTopicId = hit.topicId;
  fs.selectedKey = hit.cardKey || hit.itemKey || hit.topicId;
  fs.section = hit.section === 'backlogContext' ? 'backlog' : hit.section;
  fs.tab = fs.section;
  setActiveTabMeta(fs.section);
  if (holdingFocusStage()) {
    if (!app.ui.obfuscate && fallbackNotice) showFocusToast(fallbackNotice);
    H.refreshFocusStage();
  } else {
    renderFocusStage();
  }
}

/* ---------- capture / restore scroll & focus across 1s Live refreshes ---------- */
function fieldSelection(field) {
  return field?.matches('textarea, input[type=text]') ? {control: field.dataset.tierControl,
    range: [field.selectionStart, field.selectionEnd, field.selectionDirection]} : null;
}

function captureFocusView(popover) {
  const active = document.activeElement;
  const inPop = active && popover.contains(active);
  const detail = detailReader(popover);
  const detailAtEnd = !!detail && !!detail.querySelector('.fs-talk:not([hidden])') && nearConversationEnd(detail);
  return {
    topicId: popover.querySelector('.fs-card')?.dataset.topicId || null,
    shellScroll: popover.querySelector('.fs-shell')?.scrollTop || 0,
    projectScroll: popover.querySelector('.fs-projects')?.scrollLeft || 0,
    railScroll: popover.querySelector('.fs-rail-list')?.scrollTop || 0,
    detailScroll: detail?.scrollTop || 0,
    detailAtEnd,
    heading: inPop && active.matches('.fs-detail h2.fs-title'),
    detail: INBOX_IN_CHAT && inPop && active.matches('.fs-detail.fs-card'),
    fsJump: inPop ? active.dataset.fsJump || null : null,
    fsTopic: inPop ? active.dataset.topicId || null : null,
    fsKey: inPop ? active.dataset.fsKey || null : null,
    fsCtrl: inPop ? active.dataset.fsCtrl || null : null,
    tierCtrl: inPop ? active.dataset.tierControl || null : null,
    ackCtrl: inPop ? active.dataset.ackCtrl || null : null,
    ackKey: inPop ? active.dataset.ackKey || null : null,
    searchSel: inPop && active.matches('.fs-search-in') ? [active.selectionStart, active.selectionEnd] : null,
    caret: INBOX_IN_CHAT && inPop ? fieldSelection(active) : null,
    // An editor keeps its selection while another window has the keyboard.
    editor: INBOX_IN_CHAT ? fieldSelection(popover.querySelector('.fs-card .fs-followup-in')) : null,
    inside: inPop,
  };
}

function restoreFocusView(popover, view, focus = true) {
  if (!view) return;
  const shell = popover.querySelector('.fs-shell');
  const projects = popover.querySelector('.fs-projects');
  const rail = popover.querySelector('.fs-rail-list');
  const detail = detailReader(popover);
  const inbox = popover === $('popover');
  const sameTopic = !view.topicId || view.topicId === (inbox ? fs.selectedTopicId : popover.querySelector('.fs-card')?.dataset.topicId);
  const newHeading = inbox && focusHeadingOnNextRender;
  if (shell && view.shellScroll) shell.scrollTop = view.shellScroll;
  if (projects && view.projectScroll) projects.scrollLeft = view.projectScroll;
  if (rail && view.railScroll) rail.scrollTop = view.railScroll;
  // A new heading gets the top of the card. Ordinary refreshes keep the reader's place,
  // or stay pinned to the bottom of a live conversation when the reader was at the end.
  if (detail && newHeading) {
    detail.scrollTop = 0;
    // A second refresh can reattach the conversation before a scroll event fires.
    if (detail.contains(focusThread.current?.node || null)) focusThread.current.syncScroll();
  } else if (detail && sameTopic && view.detailAtEnd) detail.scrollTop = detail.scrollHeight;
  else if (detail && sameTopic && view.detailScroll) detail.scrollTop = view.detailScroll;
  if (sameTopic && view.editor) {
    const editor = popover.querySelector('.fs-card .fs-followup-in');
    if (editor?.dataset.tierControl === view.editor.control) editor.setSelectionRange(...view.editor.range);
  }
  if (!focus) return;
  if (newHeading || (sameTopic && view.heading)) {
    if (inbox) focusHeadingOnNextRender = false;
    const h = popover.querySelector('.fs-detail h2.fs-title');
    if (h) {
      h.tabIndex = -1;
      // Delivery can finish after the reader has started work in another window.
      if (view.inside || document.activeElement === document.body) h.focus({preventScroll: true});
      return;
    }
  }
  let target = null;
  if (view.detail && sameTopic) target = popover.querySelector('.fs-detail.fs-card');
  else if (view.searchSel) target = popover.querySelector('.fs-search-in');
  else if (view.tierCtrl) target = [...popover.querySelectorAll('[data-tier-control]')].find(n => n.dataset.tierControl === view.tierCtrl);
  else if (view.ackCtrl) target = [...popover.querySelectorAll('[data-ack-ctrl]')].find(n => n.dataset.ackCtrl === view.ackCtrl && n.dataset.ackKey === view.ackKey);
  else if (view.fsCtrl) target = [...popover.querySelectorAll('[data-fs-ctrl]')].find(n => n.dataset.fsCtrl === view.fsCtrl);
  else if (view.fsJump) target = popover.querySelector(`[data-fs-jump="${view.fsJump}"]`);
  else if (view.fsTopic) target = [...popover.querySelectorAll('.fs-row[data-topic-id]')].find(n => n.dataset.topicId === view.fsTopic);
  else if (view.fsKey) target = [...popover.querySelectorAll('[data-fs-key]')].find(n => n.dataset.fsKey === view.fsKey);
  if (target && !target.disabled && !target.hidden && !target.closest('[hidden]')) {
    target.focus({preventScroll: true});
    if (view.searchSel && target.setSelectionRange) target.setSelectionRange(...view.searchSel);
    else if (sameTopic && view.caret && target.dataset.tierControl === view.caret.control) target.setSelectionRange?.(...view.caret.range);
  }
  if (view.inside) recoverFocus(popover);
}

function recoverFocus(root = $('popover')) {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  root.querySelector('.fs-card h2.fs-title, .fs-card, .fs-all-clear .fs-pri-btn')?.focus({preventScroll: true});
}

function refreshAfterReply() {
  if (INBOX_IN_CHAT) syncChatWorkspace();
  if (!isFocusStageOpen()) return;
  H.refreshFocusStage();
  recoverFocus();
}

function tagCardLinks(detail) {
  const seen = new Map();
  for (const link of detail.querySelectorAll('.fs-scroll a:not([data-tier-control])')) {
    const count = (seen.get(link.href) || 0) + 1;
    seen.set(link.href, count);
    link.dataset.tierControl = 'link:' + (detail.dataset.itemKey || '') + ':' + count + ':' + link.href;
  }
}

// Step continuously across ALL visible subjects in the unified rail (crossing section dividers cleanly.).
function stepSelection(delta, {focusRow = false} = {}) {
  const proj = projectCurrentInbox();
  const list = visibleOrderedTopics(proj);
  if (!list.length) return;
  let idx = list.findIndex(t => t.topicId === fs.selectedTopicId);
  if (idx < 0 && fs.selectedKey) {
    // Selected nested child -> locate its ancestor root row.
    idx = list.findIndex(t => t.card && findInTree([t.card], fs.selectedKey));
  }
  // A card closed while being read leaves its successor at the old index.
  if (idx < 0 && fs.card?.topicId === fs.selectedTopicId && fs.card.index >= 0 && fs.card.tab === listTab(proj)) {
    idx = fs.card.index - (delta > 0 ? 1 : 0);
  }
  const baseIdx = idx < 0 ? (delta > 0 ? -1 : list.length) : idx;
  const nextIdx = clamp(baseIdx + delta, 0, list.length - 1);
  if (nextIdx === baseIdx || !list[nextIdx]) return;
  selectTopic(list[nextIdx].topicId, {focusRow, resetDetailScroll: true, scrollRow: true});
}

function selectTopic(topicId, {focusRow = false, resetDetailScroll = false, scrollRow = false, focusHeading = false} = {}) {
  if (!isFocusStageOpen()) return;
  fs.listTab = null;
  navigation++;
  if (INBOX_IN_CHAT && !focusRow) {
    if ($('popover').classList.contains('review-list')) fs.shown = null;
    showReviewList(false);
    focusHeading = true;
  }
  fs.compose = null;
  if (fs.sessionView) {
    fs.sessionView = false;
    fs.sessionAgentId = null;
    fs.sessionMessageId = null;
    fs.sessionOrigin = null;
  }
  const proj = projectCurrentInbox();
  const hit = proj.byTopic.get(topicId) || proj.allByTopic.get(topicId);
  fs.selectedTopicId = topicId;
  fs.selectedKey = hit ? (hit.cardKey || hit.itemKey || topicId) : (cardKeyOfTopic(topicId) || topicId);
  if (hit) {
    const sec = hit.section === 'backlogContext' ? 'backlog' : hit.section;
    fs.section = sec;
    fs.tab = sec;
    if (sec === 'snoozed') fs.snoozedOpen = true;
    if (sec === 'settled') fs.settledOpen = true;
    ensureTopicMaterialized(proj, sec, topicId);
    setActiveTabMeta(sec);
  }
  if (focusHeading) focusHeadingOnNextRender = true;
  renderFocusStage();
  const popover = $('popover');
  if (resetDetailScroll) {
    const detailScroll = detailReader(popover);
    if (detailScroll) detailScroll.scrollTop = 0;
  }
  const row = popover.querySelector('.fs-row.active');
  if (scrollRow && row) row.scrollIntoView({block: 'nearest'});
  if (focusRow && row) row.focus({preventScroll: true});
}

function selectEntry(key, opts = {}) {
  selectTopic(topicIdFor(key), opts);
}

/* ---------- keyboard handler & focus trap (called from main.js while Focus Stage is open) ---------- */
function focusableIn(container) {
  return [...container.querySelectorAll(
    'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'
  )].filter(node => node.getClientRects().length > 0 && !node.closest('[hidden]'));
}

function focusMessage() {
  const field = $('popover').querySelector('.fs-followup-in, .fs-chat .chat-in');
  if (field?.closest('[hidden], [inert]') || (INBOX_IN_CHAT && !field?.getClientRects().length)) return false;
  field?.focus({preventScroll: true});
  field?.scrollIntoView({block: 'nearest'});
  return !!field;
}

const focusChatField = () => fs.sessionView && !fs.compose && focusMessage();

export function focusOwnsKeys(e) {
  if (!isFocusStageOpen()) return false;
  if (!INBOX_IN_CHAT) return true;
  const root = $('popover');
  const target = e.target === document ? document.activeElement : e.target;
  return !root.inert && (root.contains(target) || (target === document.body && root.hasAttribute('data-review-active')));
}

function focusReviewList() {
  leaveChatTab();
  showReviewList(true);
  const root = $('popover');
  // A closed subject may have lost its row and left the current section empty.
  // An empty search box would consume the next Escape instead of closing.
  const row = root.querySelector('.fs-row.active') || root.querySelector('.fs-jump-pill.active:enabled') ||
    root.querySelector('.fs-jump-pill:enabled') || root.querySelector('.fs-close-btn');
  row?.focus({preventScroll: true});
  row?.scrollIntoView({block: 'nearest'});
}

function leaveReviewLayer() {
  if (!isFocusStageOpen()) return false;
  if (leaveDeciding()) return true;
  if (fs.query) { searchInbox(''); return true; }
  if (INBOX_IN_CHAT && linkReturn()) return true;
  if (INBOX_IN_CHAT && fs.sessionView && !$('popover').classList.contains('review-list') && !fs.agentId && fs.sessionOrigin?.topicId) {
    leaveSession();
    return true;
  }
  return false;
}

// `anywhere`: Escape reaches the open window from the whole map.
export function handleFocusKeydown(e, anywhere = false) {
  if (!(anywhere && isFocusStageOpen()) && !focusOwnsKeys(e)) return false;
  const popover = $('popover');
  const list = popover.classList.contains('review-list');
  const singleDetail = popover.classList.contains('single-pane') && !list;
  const rowsVisible = !singleDetail && !popover.classList.contains('review-folded');
  if (INBOX_IN_CHAT && (e.isComposing || e.keyCode === 229 || e.defaultPrevented)) return true;
  if (e.key === 'Escape') {
    if (INBOX_IN_CHAT && e.repeat) return true;
    if (INBOX_IN_CHAT && popover.contains(e.target) && e.target.matches?.(shrinkButton() ? '.fs-question-in' : '.chat-in, .fs-question-in') &&
        (e.target.value || popover.querySelector('.chat-foot .attachment-list:not([hidden])'))) {
      popover.querySelector('.fs-card, .fs-chat .chat-log')?.focus({preventScroll: true});
      return true;
    }
    if (leaveReviewLayer()) return true;
    if (INBOX_IN_CHAT && stepChatsDown({restoreFocus: true})) return true;
    if (fs.sessionView && !list) {
      leaveSession();
      if (singleDetail) focusReviewList();
      return true;
    }
    if (singleDetail && !fs.sessionView) { focusReviewList(); return true; }
    return false;
  }
  if (INBOX_IN_CHAT && e.key === 'Tab') return false;

  // The legacy modal alone contains Tab. The expanded chat shares the keyboard with the map.
  if (e.key === 'Tab' && $('view-panel')?.hidden && !$('task-lightbox')?.open) {
    const nodes = focusableIn(popover);
    if (nodes.length) {
      const first = nodes[0], last = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (!popover.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus({preventScroll: true});
        return true;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus({preventScroll: true});
        return true;
      }
      if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus({preventScroll: true});
        return true;
      }
    }
    return false;
  }

  const typing = (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') ||
    e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
  if (typing) return false;
  if (e.metaKey || e.ctrlKey || e.altKey) {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      return true;
    }
    return false;
  }
  if (e.key === 'r' || e.key === 'R') return false;
  if (fs.next) return decideKeydown(e);
  if (INBOX_IN_CHAT && (e.key === 'd' || e.key === 'D')) {
    e.preventDefault();
    if (!e.repeat) popover.querySelector('.fs-next-btn:not(:disabled)')?.click();
    return true;
  }
  if (e.key === 'c' || e.key === 'C') {
    e.preventDefault();
    if (e.repeat || app.ui.obfuscate || app.graph?.demo || focusChatField()) return true;
    if (INBOX_IN_CHAT && !fs.compose && (fs.sessionView || !fs.allClear)) {
      popover.querySelector('.fs-rail-chat, .fs-window .fs-chat-btn')?.click();
    } else openChat(chatTarget());
    return true;
  }
  if (fs.sessionView && !fs.compose && !list && ['ArrowDown', 'ArrowUp', 'j', 'k'].includes(e.key)) return true;
  if (e.key === 'ArrowDown' || e.key === 'j') {
    e.preventDefault();
    stepSelection(1, {focusRow: rowsVisible});
    return true;
  }
  if (e.key === 'ArrowUp' || e.key === 'k') {
    e.preventDefault();
    stepSelection(-1, {focusRow: rowsVisible});
    return true;
  }
  if (e.key === '/') {
    const inp = popover.querySelector('.fs-search-in');
    if (inp && !inp.hidden && !popover.classList.contains('review-empty')) {
      e.preventDefault();
      leaveChatTab();
      if (singleDetail) showReviewList(true);
      else unfoldReviewList();
      inp.focus();
      inp.select();
      return true;
    }
  }
  if (e.key === 'Enter') {
    if (e.repeat) { e.preventDefault(); return true; }
    const active = document.activeElement;
    const onInteractive = active && active.closest('button, a[href], input, textarea, select, [role="button"], summary');
    if (onInteractive) return true;
    if (focusMessage()) {
      e.preventDefault();
      return true;
    }
    const primarySelector = '.fs-pri-btn:not(:disabled):not([data-action])';
    const primary = INBOX_IN_CHAT ? [...popover.querySelectorAll('.fs-detail ' + primarySelector)]
      .find(node => !node.closest('[hidden], [inert]') && node.getClientRects().length && getComputedStyle(node).visibility === 'visible')
      : popover.querySelector(primarySelector);
    if (primary) {
      e.preventDefault();
      primary.click();
    }
    return true;
  }
  if ((INBOX_IN_CHAT && ['i', 'I'].includes(e.key)) || ['ArrowLeft', 'ArrowRight', '/', 'f', 'F', 'p', 'P', 't', 'T', 'l', 'L', 'w', 'W'].includes(e.key) ||
      /^[1-9]$/.test(e.key)) {
    e.preventDefault();
    return true;
  }
  return false;
}

/* ---------- syncPendingAcks inside Focus Stage ---------- */
const fyiControls = new WeakMap();
function syncOpenFyi() {
  for (const detail of document.querySelectorAll('.fs-card.ack')) fyiControls.get(detail)?.();
}
function isFyiTopicEligibleForBatchAck(topic) {
  const it = topic?.card;
  if (!it || it.role !== 'acknowledgment' || !it.content_hash) return false;
  const k = itemKey(it);
  if (isAckPending(k) || fyiUnsettled(it) || hasUnsentDraftOrMedia(it)) return false;
  if (topic.hasDraft || topic.hasAttachment || topic.preparingAttachment || topic.hasIssue || topic.isSending) return false;
  return true;
}

// A refresh can change which records fit above the fold while the mounted rows are held for typing.
const fyiBatches = new WeakMap();
function displayedBatch(btn, group) {
  if (!group?.shown || fyiCollapsed.has(group.key) || !canEdit() || app.ui.obfuscate) return [];
  const visible = new Map(group.shown.map(t => [t.topicId, t]));
  const eligible = [];
  for (const row of btn.closest('.fs-fyi-group').querySelectorAll('.fs-row')) {
    const shown = rowTalks.get(row)?.topic;
    const live = visible.get(shown?.topicId);
    if (live && live.card.content_hash === shown.card.content_hash && isFyiTopicEligibleForBatchAck(live)) eligible.push(live);
  }
  return eligible;
}

export function syncFocusPendingAcks() {
  const popover = $('popover');
  syncOpenFyi();
  if (!isFocusStageOpen()) return;
  for (const node of popover.querySelectorAll('.fs-row[data-item-key], .ack[data-item-key]')) {
    node.classList.toggle('acking', isAckPending(node.dataset.itemKey));
  }
  for (const btn of popover.querySelectorAll('.ack-one[data-ack-key]')) {
    const k = btn.dataset.ackKey;
    if (!k) continue;
    if (isAckPending(k)) btn.setAttribute('aria-disabled', 'true');
    else btn.removeAttribute('aria-disabled');
    const it = liveItem(k, app.model?.attention.allAck);
    btn.disabled = !!it && (fyiUnsettled(it) || hasUnsentDraftOrMedia(it));
  }
  const groupAckBtns = popover.querySelectorAll('.fs-fyi-group-ack[data-fyi-group-ack]');
  if (groupAckBtns.length) {
    const proj = projectCurrentInbox();
    const byKey = new Map(proj.preview.fyi.shownGroups.map(g => [g.key, g]));
    for (const btn of groupAckBtns) {
      const g = byKey.get(btn.dataset.fyiGroupAck);
      const eligible = displayedBatch(btn, g);
      fyiBatches.set(btn, eligible);
      btn.hidden = eligible.length < 1;
      btn.disabled = eligible.length < 1;
      if (g && eligible.length >= 1) btn.textContent = `Ack ${eligible.length} · ${g.name}`;
    }
  }
}

/* ---------- Focus Stage rendering ---------- */
function cliDiscEl(abbr, cliClass, sm = false) {
  if (!abbr) return null;
  return el('span', 'cli-tag ' + (cliClass || 'other') + ' fs-disc' + (sm ? ' sm' : ''), abbr);
}

function rowAgeText(it) {
  // The day stays readable beside the overdue badge, and a bare record date would read as a deadline.
  if (isActiveWork(it)) return it.due ? dueWord(it.state) + ' ' + formatCalendarDay(it.due) : '';
  if (it.overdue) return 'overdue';
  if (it.due) return 'due ' + formatCalendarDay(it.due);
  return formatRecordDate(it);
}

const formatDeliveryDay = it => formatCalendarDay(deliveryDay(it.deliveryDate, it.deliveryAt));
const formatDeliveryWhen = it => formatDeliveryDay(it) + (Number.isFinite(it.deliveryAt) ? ' · ' + formatTimeHHMM(it.deliveryAt) : '');
const formatDelivery = it => deliveryLabel(it.delivery, it.deliveryDate && formatDeliveryWhen(it));

/* ---------- row actions: clock + the row's own action ---------- */
function rowClockIcon() {
  const s = svg('svg', {viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false'});
  s.appendChild(svg('circle', {cx: 8, cy: 8, r: 6.25, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3}));
  s.appendChild(svg('path', {d: 'M8 4.7v3.6l2.4 1.5', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'}));
  return s;
}
function rowCheckIcon() {
  const s = svg('svg', {viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false'});
  s.appendChild(svg('path', {d: 'M2.6 8.4l3.4 3.4 7.4-7.6', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'}));
  return s;
}
function snoozeTargetForTopic(topic) {
  if (topic.snoozedConversation) return topic;
  if ((topic.section === 'now' || topic.section === 'snoozed') && topic.card && !topic.isQuestion && !topic.isBridge &&
      !topic.card.question && !topic.card.bridge && topic.card.tier === 'now' && topic.card.attention) return topic.card;
  return topic;
}
function rowSnoozeable(topic) {
  if (app.ui.obfuscate || !canEdit() || topic.dismissed) return false;
  if (isConversation(topic)) return topic.kind !== 'launch';
  if (topic.section === 'snoozed') return !!topic.snoozedConversation ||
    (!!topic.card && topic.card.tier === 'now' && !!topic.card.attention && !topic.card.question && !topic.card.bridge);
  if (topic.section === 'now') return !!topic.card && topic.card.tier === 'now' && !!topic.card.attention &&
    !topic.isQuestion && !topic.isBridge && !topic.card.question && !topic.card.bridge;
  return false;
}
function nextAfterSnoozeTopic(topic) {
  const proj = projectCurrentInbox();
  if (topic.section === 'now') return nextAfterSnooze(topic.topicId);
  const list = proj.sections[topic.section] || [];
  const idx = list.findIndex(t => t.topicId === topic.topicId);
  if (idx >= 0) {
    const next = list[idx + 1] || list[idx - 1];
    if (next) return next.topicId;
  }
  return null;
}
function snoozeFinished({topicId, title, section, key = ''}, {wasOpen = false, nextKey = null} = {}) {
  if (fs.next) { snoozed(); return; }
  if (wasOpen && fs.selectedTopicId !== topicId) return;
  const proj = projectCurrentInbox();
  const live = key ? liveItem(key, app.model?.attention.allNow)
    : (proj.byTopic.get(topicId) || proj.allByTopic.get(topicId));
  const snoozedUntil = live?.snoozedUntil;
  const unsnoozeCurrent = () => {
    const current = key ? liveItem(key, app.model?.attention.allNow)
      : (projectCurrentInbox().byTopic.get(topicId) || projectCurrentInbox().allByTopic.get(topicId));
    if (current?.snoozedUntil === snoozedUntil) H.applySnooze(current, null);
  };
  if (wasOpen) {
    const fallback = section === 'now' ? (proj.sections.now[0]?.topicId || null)
      : (firstAvailableTopic(proj, section)?.topicId || null);
    const targetId = nextKey && proj.byTopic.has(nextKey) ? nextKey : fallback;
    const targetTopic = targetId ? (proj.byTopic.get(targetId) || proj.allByTopic.get(targetId)) : null;
    if (targetId) {
      fs.selectedTopicId = targetId;
      fs.selectedKey = cardKeyOfTopic(targetId) || targetId;
      if (targetTopic) {
        const sec = targetTopic.section === 'backlogContext' ? 'backlog' : targetTopic.section;
        fs.section = sec;
        fs.tab = sec;
        setActiveTabMeta(sec);
      }
    }
    if (!app.ui.obfuscate && snoozedUntil) {
      showUndoBanner({
        kind: 'snooze', subject: title, text: formatSnoozeStatus(snoozedUntil), undoLabel: 'Undo',
        undo: reselect => {
          unsnoozeCurrent();
          if (reselect) selectTopic(topicId, {resetDetailScroll: true, scrollRow: true});
        },
      });
    }
    renderFocusStage();
    if (targetId && targetId !== topicId) {
      const detailScroll = detailReader($('popover'));
      if (detailScroll) detailScroll.scrollTop = 0;
      $('popover').querySelector('.fs-card h2.fs-title, .fs-card')?.focus({preventScroll: true});
    }
  } else if (!app.ui.obfuscate && snoozedUntil) {
    showUndoBanner({
      kind: 'snooze', subject: title, text: formatSnoozeStatus(snoozedUntil), undoLabel: 'Undo',
      undo: () => { unsnoozeCurrent(); },
    });
  }
}
function rowCheckAction(topic) {
  const tid = topic.topicId, open = viewingTopic(tid);
  if (topic.section === 'snoozed' && !topic.dismissed) {
    if (app.ui.obfuscate || !canEdit()) return null;
    const target = snoozeTargetForTopic(topic);
    return {kind: 'unsnooze', label: 'Unsnooze', run: () => { H.applySnooze(target, null); }};
  }
  if (topic.section === 'settled' || topic.dismissed) {
    if (app.ui.obfuscate) return null;
    const liveCard = topic.card || null;
    const disabled = !canEdit() || Boolean(topic.dismissed && liveCard && isOptimisticallyUndismissed(liveCard));
    return {
      kind: 'restore', label: 'Restore', disabled,
      run: () => {
        if (topic.dismissed && liveCard) void restoreDismissedTask(liveCard, {reselect: open});
        else void restoreSelectedTopic(tid, {reselect: open});
      },
    };
  }
  if (topic.section === 'fyi' && topic.card) {
    const it = topic.card;
    if (it.role !== 'acknowledgment' || !it.content_hash || !canEdit()) return null;
    const draft = unsentMessage(messageKey(it));
    if (draft.words || draft.image || draft.preparing) return null;
    const key = itemKey(it);
    return {kind: 'ack', label: 'Ack', disabled: isAckPending(key) || fyiUnsettled(it),
      run: () => void ackFyiTopic(topic, {reselectOnUndo: open})};
  }
  if (isConversation(topic)) {
    if (!canSettleTopic(topic).ok) return null;
    return {kind: 'settle', label: 'Settle', run: () => void settleSelectedTopic(topic, null, {reselectOnUndo: open})};
  }
  const it = topic.card;
  if (!it || topic.isQuestion || topic.isBridge || it.question || it.bridge) return null;
  const canDismiss = !app.ui.obfuscate && !isReadOnlyItem(it) && !it.gone &&
    (it.tier === 'now' || it.tier === 'later') && it.role !== 'acknowledgment' && !!it.content_hash && canEdit();
  if (!canDismiss) return null;
  const key = itemKey(it), deliveryKey = cardKey('task', it), pinsKey = messageKey(it), state = H.pendingSends.get(deliveryKey);
  const disabled = isOptimisticallyDismissed(it) || (!!state && (inFlight(state) || !!state.request)) ||
    !!H.pendingSends.get(pinsKey)?.busy || serverHasSendingDelivery(key);
  return {kind: 'dismiss', label: 'Dismiss', disabled, run: () => void dismissTask(it, {reselectOnUndo: open})};
}

function buildRowActions(topic, check = rowCheckAction(topic), snoozeable = rowSnoozeable(topic)) {
  if (!check && !snoozeable) return null;
  const actions = el('div', 'fs-row-actions');
  if (snoozeable) {
    const clock = el('button', 'fs-row-snooze');
    clock.type = 'button';
    clock.dataset.fsRowAction = 'snooze';
    clock.setAttribute('aria-label', 'Snooze');
    clock.setAttribute('aria-expanded', 'false');
    clock.appendChild(rowClockIcon());
    clock.addEventListener('click', e => {
      e.stopPropagation();
      if (H.getSnoozePicker()?.trigger === clock) { H.closeSnoozePicker(false); return; }
      H.closeSnoozePicker(false);
      const wasOpen = viewingTopic(topic.topicId), target = snoozeTargetForTopic(topic);
      const isCard = target !== topic, nextKey = wasOpen ? nextAfterSnoozeTopic(topic) : null;
      H.openSnoozePicker(clock, target, null, () => snoozeFinished({
        topicId: topic.topicId, title: topic.title, section: topic.section,
        key: isCard ? itemKey(target) : '',
      }, {wasOpen, nextKey}));
    });
    actions.appendChild(clock);
  }
  if (check) {
    const btn = el('button', 'fs-row-act');
    btn.type = 'button';
    btn.dataset.fsRowAction = check.kind;
    btn.disabled = !!check.disabled;
    btn.append(rowCheckIcon(), el('span', 'fs-row-act-label', check.label));
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (!btn.disabled) check.run();
    });
    actions.appendChild(btn);
  }
  return actions;
}

function attachRowActions(wrap, topic, row) {
  const old = wrap.querySelector(':scope > .fs-row-actions'), check = rowCheckAction(topic), snoozeable = rowSnoozeable(topic);
  const actions = buildRowActions(topic, check, snoozeable);
  wrap.classList.toggle('has-row-snooze', snoozeable);
  if (check) wrap.dataset.rowAction = check.kind; else delete wrap.dataset.rowAction;
  if (!actions) { old?.remove(); return null; }
  if (old) old.replaceWith(actions); else wrap.appendChild(actions);
  return actions;
}

function refreshRowActions(topicId, topic) {
  const popover = $('popover');
  if (!isFocusStageOpen() || !popover) return;
  const row = [...popover.querySelectorAll('.fs-row[data-topic-id]')].find(r => r.dataset.topicId === topicId);
  const wrap = row?.closest('.fs-row-wrap');
  if (!wrap) return;
  attachRowActions(wrap, topic || rowTalks.get(row)?.topic, row);
}

function renderRailRow(topic, {active, grouped = false} = {}) {
  const it = topic.card || topic;
  const key = topic.itemKey || topic.topicId;
  const section = topic.section, talking = isConversation(topic);
  const fresh = section === 'fyi' && topic.freshAck;
  const unread = !!topic.unread;
  const row = el('button', 'fs-row' +
    (active ? ' active' : '') +
    (section === 'snoozed' ? ' snoozed' : '') +
    (section === 'settled' ? ' settled' : '') +
    (topic.finished ? ' finished' : '') +
    (topic.hasIssue ? ' has-issue' : '') +
    (fresh || unread ? ' ack-unseen' : '') +
    (section === 'fyi' && isAckPending(key) ? ' acking' : ''));
  row.type = 'button';
  row.dataset.fsKey = key;
  row.dataset.topicId = topic.topicId;
  row.dataset.itemKey = key;
  rowTalks.set(row, {topic, fresh});

  const said = grouped || saidByHeader(it, false), top = el('div', 'fs-row-top');
  if (!said) {
    const disc = cliDiscEl(topic.agentAbbr, topic.agentCliClass, true);
    if (disc) top.appendChild(disc);
    const agentLabel = topic.agentName || ownerLabel(it), project = projectOf(topic);
    if (agentLabel) top.appendChild(el('span', 'fs-row-agent', agentLabel));
    if (project && project !== agentLabel) top.appendChild(el('span', 'fs-row-proj', '· ' + project));
  } else if (!grouped && otherProject(it)) top.appendChild(el('span', 'fs-row-proj', otherProject(it)));
  else if (grouped && topic.projectName && topic.projectName !== topic.agentName) top.appendChild(el('span', 'fs-row-proj', topic.projectName));
  if (!said || top.hasChildNodes()) row.appendChild(top);

  row.appendChild(el('div', 'fs-row-title', topic.title || 'Untitled'));

  const opt = topic.card ? optimisticallyResolved.get(key) : null;
  const preview = app.ui.obfuscate || topic.finished ? ''
    : topic.deliveryNotice ? noticeText(topic.deliveryNotice, false)
    : talking ? (topic.statusLabel || topic.summary || '')
    : topic.dismissed ? (it.nowReason || it.summary || it.next || topic.summary || '')
    : (it.reply?.summary || opt?.summary || it.nowReason || it.summary || it.next || topic.summary || '');
  const line = el('div', 'fs-row-line'), when = el('span', 'fs-row-when');
  if (preview) line.appendChild(el('span', 'fs-row-sub' + (topic.hasIssue ? ' issue' : ''), preview));
  if ((section === 'now' || section === 'backlog') && it.priority) when.appendChild(renderPrioritySignal(it.priority));
  const ageText = talking || section === 'settled'
    ? (topic.eventAt ? ago(topic.eventAt, true) : '')
    : topic.card ? rowAgeText(topic.card) : (topic.eventAt ? ago(topic.eventAt, true) : '');
  if (ageText) when.appendChild(el('span', 'fs-row-age' + (ageText === 'overdue' ? ' over' : ''), ageText));
  if (when.hasChildNodes()) line.appendChild(when);
  if (line.hasChildNodes()) row.appendChild(line);

  const badges = [], work = topic.card && isActiveWork(topic.card), shown = !app.ui.obfuscate;
  if (topic.hasIssue) badges.push(['over', '! ' + (topic.statusLabel || 'Issue')]);
  else if (talking && !topic.finished && topic.statusLabel && topic.statusLabel !== preview) {
    badges.push([topic.statusLabel === 'Done' ? 'done' : 'neutral', topic.statusLabel]);
  } else if (section === 'settled' && topic.dismissed) {
    badges.push(['neutral', 'Dismissed']);
  }
  if (work && topic.card.overdue) badges.push(['over', 'overdue']);
  if (shown && topic.card?.pastDelivery) badges.push(['over', 'past delivery' + (work ? ' · ' + formatDeliveryDay(topic.card) : '')]);
  if (shown && topic.card?.gate) badges.push([topic.card.stakes === 'high' ? 'gate' : 'neutral', topic.card.gate]);
  if (work && !talking) badges.push(['neutral', topic.card.state.replace('-', ' ')]);
  if (shown && topic.card?.continuing) badges.push(['continuing', 'Continuing']);
  if (shown && topic.card && !topic.card.pastDelivery && topic.card.tier === 'team' && topic.card.delivery) {
    badges.push(['neutral', 'delivery ' + (formatDeliveryDay(topic.card) || topic.card.delivery.replace(/(\S)\s*\([^()]*\)$/, '$1'))]);
  }
  if (section === 'snoozed' && topic.snoozedUntil) badges.push(['snoozed', Number.isFinite(topic.snoozedUntil) ? 'until ' + formatSnoozeUntil(topic.snoozedUntil) : 'indefinitely']);
  if (topic.hasDraft || topic.hasAttachment) badges.push(['neutral', 'Draft']);
  if (badges.length) {
    const bRow = el('div', 'fs-row-badges');
    for (const [cls, text] of badges) bRow.appendChild(el('span', 'fs-badge ' + cls, text));
    row.appendChild(bRow);
  }

  row.addEventListener('click', () => {
    selectTopic(topic.topicId, {resetDetailScroll: true});
    if (topic.card?.question && !topic.card.approval && topic.card.kind !== 'approval') openQuestion(topic.card);   // a press opens it; stepping through the list does not
  });
  const wrap = el('div', 'fs-row-wrap');
  wrap.appendChild(row);
  attachRowActions(wrap, topic, row);
  return wrap;
}

/* ---------- the header of the whole window, and whose card is open ---------- */
const projectsOf = agent => [...new Set([groupOf(agent.win.id)?.name, agent.win.name])].filter(name => name && name !== agent.name);

function saidByHeader(it, history = false) {
  const agent = !fs.next && scopedAgent();
  return !!agent && (history ? isHistoryOf(it, agent) && it.agentName === agent.name : ownerOf(it) === agent);
}

function otherProject(it) {
  const agent = scopedAgent();
  if (!agent) return '';
  return app.ui.obfuscate || [...projectsOf(agent), agent.name].includes(it.projectName) ? '' : it.projectName || '';
}

function renderAgentLine(cls, {name, abbr, cliClass, project = '', agent = null, why = ''}, small = false) {
  const line = el('div', cls), disc = cliDiscEl(abbr, cliClass, small);
  if (disc) line.appendChild(disc);
  if (name) line.appendChild(el('strong', 'fs-agent-name', name));
  if (agent && !agent.brain) line.appendChild(agentStatus(agent, line.classList.contains('review-agent')));
  if (!agent && NOBODY[why]) line.appendChild(runPill(null, why));
  if (!app.ui.obfuscate && project && project !== name) line.appendChild(el('span', 'fs-project', project));
  return line;
}

function sessionButton(agent, rail = false) {
  if (app.ui.obfuscate || app.graph?.demo || !canChatAgent(agent) || !focusAgent(agent.id)) return null;
  const btn = el('button', rail ? 'fs-jump-pill fs-rail-chat' : 'fs-chat-btn');
  btn.type = 'button';
  btn.dataset.fsCtrl = rail ? 'full-chat' : 'session';
  btn.dataset.noGuard = 'true';
  const label = rail ? 'Chat' : 'Session';
  btn.setAttribute('aria-label', label + ' · ' + agent.name);
  btn.append(chatIcon(rail));
  if (!rail) btn.append(label);
  btn.addEventListener('click', () => {
    if (btn.isConnected && !app.ui.obfuscate && !app.graph?.demo && sameTarget(agent)) openChat(agent.id);
  });
  return btn;
}

// The general inbox follows the selected card. An agent window has one fixed conversation in its list.
function agentTools(agent, it = null, withSession = true) {
  const tools = [], open = agent && !agent.closed && !app.ui.obfuscate;
  const session = withSession && sessionButton(agent);
  if (session) tools.push(session);
  const href = open ? agentLink(agent) : null;
  if (href) {
    const link = H.openRef(href, agent.name);
    link.prepend(hostOpenMark(agent));
    if (it?.role === 'acknowledgment') {
      link.dataset.ackKey = itemKey(it);
      link.dataset.ackCtrl = 'open';
    } else if (it) link.dataset.tierControl = 'lane:' + itemKey(it);
    else link.dataset.fsCtrl = 'open-app';
    tools.push(link);
  }
  return tools;
}

function renderTools(cls, tools) {
  const box = el('div', cls + ' fs-tools item-controls');
  box.append(...tools);
  return box;
}

function renderAgentScope(agent) {
  const bar = renderAgentLine('fs-agent-scope', INBOX_IN_CHAT ? {name: agent.name} : {
    name: agent.name, abbr: agent.brain ? '' : agent.abbr, cliClass: agent.cliClass, project: projectsOf(agent).join(' · '), agent});
  bar.querySelector('.fs-agent-name').classList.add('fs-scope-name');
  return bar;
}

function renderProjectScope() {
  fs.project = 'All';
  const bar = el('div', 'fs-projects');
  bar.appendChild(el('strong', 'fs-scope-all', 'Everything'));
  return bar;
}

// A result may arrive while another editor holds back the rest of the list.
// Reuse the same button so its count and action change without moving focus.
function syncRoundButton(btn, proj) {
  if (!btn || app.ui.obfuscate) return false;
  const remaining = pausedQueueCount(), sending = INBOX_IN_CHAT && fs.pausedNext?.sent.size;
  if (remaining || sending) {
    btn.className = 'fs-pri-btn fs-next-btn';
    btn.textContent = remaining ? `Resume (${remaining})` : `Resume · ${sending} sending`;
    btn.dataset.fsCtrl = 'decide-resume';
    return true;
  }
  const count = (proj || projectCurrentInbox()).sections.now.filter(t => t.card && !t.card.approval && t.card.kind !== 'approval' && !t.card.answer_in_host).length;
  if (!count) { btn.remove(); return false; }
  btn.className = 'fs-sec-btn fs-next-btn';
  btn.textContent = `Decide next ${count}`;
  btn.dataset.fsCtrl = 'decide-next';
  return true;
}

// The transcript follows the displayed owner, including a retained card after reassignment.
function renderWindowNav(proj, conversation, activeTopicId, detail) {
  const topic = detail.dataset.gone ? fs.card : conversation.topic;
  let agent = conversation.session || proj.agent;
  if (INBOX_IN_CHAT && topic) {
    // Keep a closed workspace's identity and status in its own window.
    // Only an open agent can supply Chat or Open actions.
    const closed = !topic.agentId && proj.agent?.closed && topic.closedAgentId === proj.agent.id;
    const owner = closed ? proj.agent : topic.agentId && focusAgent(topic.agentId);
    agent = owner && t3Env(owner) === (topic.agentEnv || '') ? owner : null;
  } else if (!INBOX_IN_CHAT && !agent && fs.cardAgentId) {
    agent = focusAgent(fs.cardAgentId);
  }
  const withRail = INBOX_IN_CHAT && !$('popover').classList.contains('review-empty');
  const head = renderWindowHead(proj, conversation, agent, !withRail);
  const rail = renderRail(proj, activeTopicId, detail, withRail && !fs.compose ? agent : null);
  return {head, rail};
}

function renderWindowHead(proj, conversation, sessionAgent, withSession) {
  const head = el('div', 'fs-window'), end = el('div', 'fs-window-end');
  if (INBOX_IN_CHAT) head.append(reviewSidebarButton());
  head.append(proj.agent ? renderAgentScope(proj.agent) : renderProjectScope(proj), end);

  if (!app.ui.obfuscate) {
    const searchIn = el('input', 'fs-search-in');
    searchIn.type = 'search';
    searchIn.value = fs.query;
    searchIn.placeholder = 'Search';
    searchIn.setAttribute('aria-label', 'Search inbox');
    searchIn.dataset.fsCtrl = 'search';
    searchIn.addEventListener('input', e => {
      if (!INBOX_IN_CHAT || !e.isComposing) searchInbox(searchIn.value);
    });
    if (INBOX_IN_CHAT) searchIn.addEventListener('compositionend', () => {
      if (searchIn.isConnected && searchIn.value !== fs.query) searchInbox(searchIn.value);
    });
    searchIn.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229 || e.repeat) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        if (fs.query) searchInbox('');
        else searchIn.blur();
      } else if (e.key === 'Enter' && !e.isComposing) {
        const firstRow = $('popover').querySelector('.fs-rail-list .fs-row');
        if (firstRow) {
          e.preventDefault();
          firstRow.focus({preventScroll: true});
          firstRow.click();
        }
      }
    });
    end.appendChild(searchIn);
  }

  const next = el('button');
  if (syncRoundButton(next, proj)) {
    next.type = 'button';
    next.dataset.noGuard = 'true';
    next.addEventListener('click', () => next.dataset.fsCtrl === 'decide-resume' ? resumeDeciding() : startDeciding());
    end.appendChild(next);
  }

  const own = sessionAgent && !(INBOX_IN_CHAT && fs.compose)
    ? agentTools(sessionAgent, null, withSession && !(INBOX_IN_CHAT && fs.sessionView)) : [];
  let title = null;
  if (INBOX_IN_CHAT && sessionAgent && !fs.compose) {
    const identity = 'review-agent fs-agent-facts' + (fs.sessionView ? ' fs-session-agent' : '');
    const project = sessionAgent.place || projectsOf(sessionAgent).join(' · ');
    if (proj.agent && sameTarget(sessionAgent, proj.agent)) {
      title = reviewChatTitle(sessionAgent, identity, project, runPill(sessionAgent));
    }
    end.prepend(title?.line || renderAgentLine(identity, {name: sessionAgent.name, agent: sessionAgent,
      abbr: sessionAgent.brain ? '' : sessionAgent.abbr, cliClass: sessionAgent.cliClass, project}, true));
  }
  if (fs.sessionView) own.find(tool => tool.matches('.fs-chat-btn'))?.classList.add('here');
  if (own.length) end.appendChild(renderTools('fs-agent-tools', own));

  const tools = end.appendChild(renderTools('fs-window-tools', []));
  reviewWindowButtons(head, tools, {...conversation, general: !proj.agent, title});
  return head;
}

// Move the existing controls rather than duplicating their listeners or selection state.
function arrangeReviewHead(head, rail, sessionBar = null) {
  if (!INBOX_IN_CHAT) return;
  const search = head.querySelector('.fs-search-in');
  if (search) rail.querySelector('.fs-jump-bar').before(search);
  const actions = el('div', 'review-actions');
  for (const node of [rail.querySelector('.fs-new-chat'), head.querySelector('.fs-next-btn')]) {
    if (node) actions.append(node);
  }
  if (actions.childElementCount) rail.append(actions);
  const end = head.querySelector('.fs-window-end');
  const list = el('button', 'fs-quiet-btn review-back', '‹ List');
  list.type = 'button';
  list.dataset.fsCtrl = 'list';
  list.addEventListener('click', focusReviewList);
  end.prepend(list);
  if (fs.linkOrigin && !fs.compose && !fs.sessionView) {
    const back = el('button', 'fs-quiet-btn review-return', '← Back');
    back.type = 'button';
    back.dataset.fsCtrl = 'return';
    back.addEventListener('click', linkReturn);
    end.querySelector('.fs-window-tools').before(back);
  }
  if (sessionBar) {
    const back = sessionBar.querySelector('.fs-session-back');
    const tools = head.querySelector('.fs-window-tools');
    if (back) tools.before(back);
  }
}

const fact = (text, cls = '') => el('span', 'fs-meta-pill' + (cls && ' ' + cls), text);

function renderCardTop(it, {title = it.title, facts = [], tools = [], beside = null, history = false, slot = null} = {}) {
  const top = el('div', 'fs-top'), row = top.appendChild(el('div', 'fs-title-row'));
  const h = el('h2', 't-reason fs-title', title);
  h.tabIndex = -1;
  row.appendChild(h);
  if (beside) row.appendChild(beside);
  tools = tools.filter(Boolean);
  if (tools.length) row.appendChild(renderTools('fs-item-tools', tools));
  if (saidByHeader(it, history)) {
    if (otherProject(it)) facts = [...facts, fact(otherProject(it))];
  } else if (!slot && ownerLabel(it) && !(INBOX_IN_CHAT && !fs.next && !history && it.agentId && fs.cardAgentId === it.agentId && focusAgent(it.agentId))) {
    const line = top.appendChild(el('div', 'fs-agent-line'));
    line.appendChild(renderAgentLine('fs-agent-facts', {name: ownerLabel(it), abbr: it.agentAbbr, cliClass: it.agentCliClass,
      project: projectOf(it), agent: history ? null : ownerOf(it), why: it.agent_why}, true));
    const owner = app.model.allById.get(it.agentId);
    const own = history && !(owner && isHistoryOf(it, owner)) ? [] : agentTools(owner, it.id && !history ? it : null);
    if (own.length) line.appendChild(renderTools('fs-agent-tools', own));
  }
  if (facts.length) top.appendChild(el('div', 'fs-facts')).append(...facts);
  return top;
}

function copyTool(it) {
  if (app.ui.obfuscate || !it.id) return null;
  const key = itemKey(it), btn = el('button', 'copy-ref');
  btn.type = 'button';
  H.setCopyState(btn, H.copiedRefs.has(key));
  if (it.role === 'acknowledgment') {
    btn.dataset.ackKey = key;
    btn.dataset.ackCtrl = 'copy';
  } else btn.dataset.tierControl = 'copy:' + key;
  btn.addEventListener('click', async () => {
    if (app.ui.obfuscate || !await H.copyText(String(it.id).trim() + ': ' + String(it.title || '').trim())) return;
    clearTimeout(H.copiedRefs.get(key));
    H.copiedRefs.set(key, setTimeout(() => {
      H.copiedRefs.delete(key);
      H.updateCopyControls(key);
    }, 1200));
    H.updateCopyControls(key);
  });
  return btn;
}

function roadmapTool(it) {
  if (!it?.has_graph || !it.source) return null;
  const btn = el('button', '', 'Roadmap');
  btn.type = 'button';
  btn.dataset.tierControl = 'roadmap:' + itemKey(it);
  btn.addEventListener('click', () => {
    if (!INBOX_IN_CHAT) H.closePopover();
    openRoadmapDrawer(it.source, null, it.id);
  });
  return btn;
}

function pageTool(it) {
  if (app.ui.obfuscate || !it?.preview) return null;
  const link = H.taskLink(it.preview, 'Open page');
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.dataset.tierControl = 'preview:' + itemKey(it);
  return link;
}

function renderSectionHead(section, label, count, {cls = '', collapsible = false, open = true, onToggle = null, countHidden = false} = {}) {
  const head = el('div', 'fs-sec-head' + (collapsible ? ' collapsible' : ''));
  head.dataset.fsSectionHead = section;
  if (collapsible) {
    const btn = el('button', 'fs-sec-toggle');
    btn.type = 'button';
    btn.dataset.fsCtrl = 'section-toggle:' + section;
    btn.setAttribute('aria-expanded', String(open));
    btn.append(el('span', 'fs-fyi-group-chev', open ? '▾' : '▸'), el('span', 'fs-sec-label', label));
    if (!countHidden && count > 0) btn.append(el('span', 'fs-tab-cnt' + (cls ? ' ' + cls : ''), String(count)));
    btn.addEventListener('click', onToggle);
    head.appendChild(btn);
  } else {
    head.append(el('span', 'fs-sec-label', label));
    if (!countHidden) head.append(el('span', 'fs-tab-cnt' + (cls ? ' ' + cls : ''), String(count)));
  }
  return head;
}

function renderShowMoreBtn(section, hiddenCount, onExpand) {
  const btn = el('button', 'fs-work-toggle fs-show-more', `Show ${hiddenCount} more`);
  btn.type = 'button';
  btn.dataset.fsCtrl = 'show-more:' + section;
  btn.addEventListener('click', onExpand);
  return btn;
}

function backlogJump(kind, target, label) {
  const button = el('button', 'fs-backlog-jump', label);
  button.type = 'button';
  button.dataset.fsCtrl = 'backlog:' + kind;
  button.addEventListener('click', () => {
    if (!projectCurrentInbox().byTopic.has(target.topicId)) return renderFocusStage();
    selectTopic(target.topicId, {focusRow: true, resetDetailScroll: true, scrollRow: true});
  });
  return button;
}

function sectionPills(proj) {
  const backlogCue = proj.sections.backlog.some(({card, resolved}) => card && ((card.priority === 'high' && !resolved) || (isActiveWork(card) && isLateWork(card))));
  const fyiUnseen = proj.sections.fyi.some(t => t.freshAck || t.unread);
  return {
    now: {label: 'Now', icon: bellIcon, count: proj.counts.now, cls: proj.counts.now ? 'urgent' : '', unread: proj.counts.unreadNow > 0},
    backlog: {label: 'Backlog', icon: backlogIcon, count: proj.counts.backlog, cls: backlogCue ? 'prio-high' : '',
      unread: proj.counts.unreadBacklog > 0},
    fyi: {label: 'FYI', icon: infoIcon, count: proj.counts.fyi, cls: fyiUnseen ? 'unseen' : '', unread: fyiUnseen},
  };
}

function syncSectionPill(btn, p) {
  const number = btn.querySelector('.fs-tab-cnt');
  if (number.textContent !== String(p.count)) number.textContent = String(p.count);
  number.className = 'fs-tab-cnt' + (p.cls ? ' ' + p.cls : '');
  btn.classList.toggle('none', p.count === 0);
  btn.setAttribute('aria-label', `${p.label} ${p.count}${p.unread ? ', unread' : ''}`);
}

function renderRail(proj, activeTopicId, detail, chatAgent) {
  const rail = el('aside', 'fs-rail');
  rail.dataset.section = fs.section;
  const chat = chatAgent && sessionButton(chatAgent, true);
  const jumpBar = el('div', 'fs-jump-bar');
  jumpBar.setAttribute('role', 'tablist');
  jumpBar.setAttribute('aria-label', 'Lists');
  if (chat) {
    chat.setAttribute('role', 'tab');
    jumpBar.appendChild(chat);
  }
  const pills = sectionPills(proj), tab = listTab(proj);
  for (const [id, p] of Object.entries(pills)) {
    const btn = el('button', 'fs-jump-pill');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset.fsJump = id;
    btn.append(tabPill(p.icon()));
    syncSectionPill(btn, p);
    btn.addEventListener('click', () => {
      // A tab changes the list only. Never replace the editor or mark a reply read.
      unfoldReviewList();
      showTab(id);
    });
    jumpBar.appendChild(btn);
  }
  markTab(jumpBar, tab);
  rail.appendChild(jumpBar);

  if (!app.ui.obfuscate && (proj.agent ? H.sendEnabled(proj.agent)
      : (chatAgents().length || launchableProjects().length || (INBOX_IN_CHAT && (messageDrafts.has(FIRST_MESSAGE) || firstDrafts().size))))) {
    const start = el('button', 'fs-new-chat', '+ New chat');
    start.type = 'button';
    start.dataset.fsCtrl = 'new-chat';
    start.dataset.noGuard = 'true';
    start.setAttribute('aria-expanded', String(!!fs.compose));
    start.addEventListener('click', () => openNewChat(proj.agent || H.agentInView(fs.cardAgentId)));
    rail.appendChild(start);
  }

  rail.appendChild(renderRailList(proj, activeTopicId, detail));
  return rail;
}

function markTab(jumpBar, tab) {
  for (const btn of jumpBar.querySelectorAll('[data-fs-jump]')) {
    const id = btn.dataset.fsJump, on = id === tab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
    if (on) btn.id = id === 'fyi' ? 'tier-ack' : 'tier-' + (POPOVER_KIND[id] || id);
    else btn.removeAttribute('id');
  }
  const chat = jumpBar.querySelector('.fs-rail-chat');
  chat?.classList.toggle('active', tab === 'chat');
  chat?.setAttribute('aria-selected', String(tab === 'chat'));
}

function showTab(id) {
  browseTab(id);
  const popover = $('popover'), list = popover.querySelector('.fs-rail-list');
  if (!list) return;
  const {activeTopicId, detail, topic} = railLists.get(list);
  H.closeSnoozePicker(false);
  const next = renderRailList(projectCurrentInbox(), activeTopicId, detail);
  railLists.get(next).topic = topic;   // The conversation on screen is still the one last drawn.
  list.replaceWith(next);
  markTab(popover.querySelector('.fs-jump-bar'), id);
  setWholeChat(false);
}

const railLists = new WeakMap();   // what each drawn list was drawn for

function renderRailList(proj, activeTopicId, detail) {
  const pills = sectionPills(proj), searching = !!fs.query.trim(), tab = searching ? null : listTab(proj);
  const on = id => !tab || tab === id;
  // A tab already names its list. Search results need headings.
  const headed = (sec, ...head) => { if (searching) sec.appendChild(renderSectionHead(...head)); };
  const {high, dueThisWeek, hiddenHigh, hiddenLate} = proj.preview.backlog;
  const highLabel = count => count === 1 ? 'high decision' : 'high decisions';
  const highJump = on('backlog') && !proj.counts.now && high.length && high[0].topicId !== activeTopicId
    ? backlogJump('high', high[0], `View ${high.length} ${highLabel(high.length)}`) : null;
  const list = el('div', 'fs-rail-list');
  railLists.set(list, {activeTopicId, detail, topic: fs.sessionView ? null : proj.allByTopic.get(activeTopicId)});
  if (INBOX_IN_CHAT) list.id = 'review-list';
  list.addEventListener('scroll', () => list.classList.toggle('scrolled', list.scrollTop > 0), {passive: true});
  if (highJump) {
    highJump.hidden = true;
    list.appendChild(highJump);
  }

  // 1. Now
  if (on('now') && (proj.sections.now.length > 0 || tab)) {
    const sec = el('section', 'fs-section');
    sec.dataset.fsSection = 'now';
    headed(sec, 'now', 'Now', proj.counts.now, {cls: proj.counts.now > 0 ? 'urgent' : ''});
    for (const t of proj.preview.now.shown) {
      sec.appendChild(renderRailRow(t, {active: !fs.sessionView && t.topicId === activeTopicId}));
    }
    if (!proj.sections.now.length) sec.appendChild(el('div', 'fs-sec-empty', 'No open decisions'));
    list.appendChild(sec);
  }

  // 2. Backlog
  if (on('backlog') && (tab || proj.sections.backlog.length > 0 || (proj.agent && proj.sections.backlogContext.length > 0))) {
    const sec = el('section', 'fs-section');
    sec.dataset.fsSection = 'backlog';
    headed(sec, 'backlog', 'Backlog', proj.counts.backlog, {cls: pills.backlog.cls});
    const jumps = el('div', 'fs-backlog-jumps');
    if (dueThisWeek.length) jumps.appendChild(backlogJump('week', dueThisWeek[0], `Due this week · ${dueThisWeek.length}`));
    if (hiddenLate.length) jumps.appendChild(backlogJump('late', hiddenLate[0], `Late work · ${hiddenLate.length}`));
    if (hiddenHigh.length && (!highJump || hiddenHigh[0] !== high[0])) {
      jumps.appendChild(backlogJump('more-high', hiddenHigh[0], `${hiddenHigh.length} more ${highLabel(hiddenHigh.length)}`));
    }
    if (jumps.childElementCount) sec.appendChild(jumps);
    for (const t of proj.preview.backlog.shown) {
      sec.appendChild(renderRailRow(t, {active: !fs.sessionView && t.topicId === activeTopicId}));
    }
    if (proj.preview.backlog.hidden > 0) {
      sec.appendChild(renderShowMoreBtn('backlog', proj.preview.backlog.hidden, () => {
        fs.expanded.backlog = (fs.expanded.backlog || BACKLOG_PREVIEW) + PAGE_SIZE;
        renderFocusStage();
      }));
    }
    if (proj.agent && proj.sections.backlogContext.length > 0) {
      const ctxOpen = !proj.preview.compact || !!fs.expanded.backlogContext;
      const ctxBtn = el('button', 'fs-work-toggle', ctxOpen ? 'Hide context' : `Context (${proj.sections.backlogContext.length})`);
      ctxBtn.type = 'button';
      ctxBtn.dataset.fsCtrl = 'toggle-backlog-ctx';
      ctxBtn.setAttribute('aria-expanded', String(ctxOpen));
      ctxBtn.addEventListener('click', () => {
        fs.expanded.backlogContext = !ctxOpen;
        renderFocusStage();
      });
      if (proj.preview.compact) sec.appendChild(ctxBtn);
      else sec.appendChild(el('div', 'fs-divider', 'Context'));
      if (ctxOpen) {
        for (const t of proj.sections.backlogContext) {
          sec.appendChild(renderRailRow(t, {active: !fs.sessionView && t.topicId === activeTopicId}));
        }
      }
    }
    if (!proj.sections.backlog.length && !(proj.agent && proj.sections.backlogContext.length)) sec.appendChild(el('div', 'fs-sec-empty', 'Nothing open'));
    list.appendChild(sec);
  }

  // 3. Finished chats, folded
  if (on('backlog') && proj.sections.done.length > 0) {
    const open = searching || !!fs.doneOpen, sec = el('section', 'fs-section fs-footer-section fs-done-section');
    sec.dataset.fsSection = 'done';
    sec.appendChild(renderSectionHead('done', 'Done', proj.counts.done, {
      collapsible: true, open,
      onToggle: () => {
        fs.doneOpen = !fs.doneOpen;
        browseTab('backlog');
        renderFocusStage();
      },
    }));
    // The one being read stays in sight when the rest are folded.
    for (const t of proj.sections.done) {
      const active = !fs.sessionView && t.topicId === activeTopicId;
      if (open || active) sec.appendChild(renderRailRow(t, {active}));
    }
    list.appendChild(sec);
  }

  // 4. FYI (grouped by agent at multi-agent scale, flat in single-agent scope)
  if (on('fyi') && (proj.sections.fyi.length > 0 || tab)) {
    const sec = el('section', 'fs-section');
    sec.dataset.fsSection = 'fyi';
    headed(sec, 'fyi', 'FYI', proj.counts.fyi, {cls: pills.fyi.cls});
    if (!proj.sections.fyi.length) sec.appendChild(el('div', 'fs-sec-empty', 'No open FYIs'));
    if (proj.preview.fyi.grouped) {
      for (const g of proj.preview.fyi.shownGroups) {
        const collapsed = fyiCollapsed.has(g.key);
        const grp = el('div', 'fs-fyi-group' + (collapsed ? ' collapsed' : ''));
        const head = el('div', 'fs-fyi-group-head');
        const toggle = el('button', 'fs-fyi-group-toggle');
        toggle.type = 'button';
        toggle.dataset.fsCtrl = 'fyi-group:' + g.key;
        toggle.setAttribute('aria-expanded', String(!collapsed));
        toggle.appendChild(el('span', 'fs-fyi-group-chev', collapsed ? '▸' : '▾'));
        const disc = cliDiscEl(g.abbr, g.cliClass, true);
        if (disc) toggle.appendChild(disc);
        toggle.appendChild(el('span', 'fs-fyi-group-name', g.name));
        const cnt = el('span', 'fs-tab-cnt' + (g.unseenCount > 0 || g.unreadCount > 0 ? ' unseen' : ''), String(g.items.length));
        cnt.dataset.fyiGroupCnt = g.key;
        toggle.appendChild(cnt);
        toggle.addEventListener('click', () => {
          if (fyiCollapsed.has(g.key)) fyiCollapsed.delete(g.key);
          else fyiCollapsed.add(g.key);
          renderFocusStage();
        });
        head.appendChild(toggle);
        // Scoped Ack N · Agent: only shown when expanded, strictly excluding drafts/attachments/pending/failed sends (A24).
        const eligible = !collapsed ? g.shown.filter(isFyiTopicEligibleForBatchAck) : [];
        if (!app.ui.obfuscate && canEdit() && eligible.length >= 1) {
          const ackBtn = el('button', 'fs-fyi-group-ack', `Ack ${eligible.length} · ${g.name}`);
          ackBtn.type = 'button';
          ackBtn.dataset.fsCtrl = 'fyi-ack-group:' + g.key;
          ackBtn.dataset.fyiGroupAck = g.key;
          fyiBatches.set(ackBtn, eligible);
          ackBtn.addEventListener('click', () => {
            const current = projectCurrentInbox();
            const live = displayedBatch(ackBtn, current.preview.fyi.shownGroups.find(group => group.key === g.key));
            const displayed = fyiBatches.get(ackBtn);
            if (!live.length || live.length !== displayed.length || live.some((t, i) => t.topicId !== displayed[i].topicId)) {
              renderFocusStage();
              return;
            }
            void ackFyiBatch(live, {groupName: g.name, proj: current});
          });
          head.appendChild(ackBtn);
        }
        grp.appendChild(head);
        if (!collapsed) {
          for (const t of g.shown) {
            grp.appendChild(renderRailRow(t, {active: !fs.sessionView && t.topicId === activeTopicId, grouped: true}));
          }
          if (g.hidden) grp.appendChild(renderShowMoreBtn('fyi:' + g.key, g.hidden, () => {
            expandFyiGroup(g.key);
            renderFocusStage();
            const firstNew = g.items.find(t => !g.shown.includes(t));
            const row = [...$('popover').querySelectorAll('.fs-row')].find(r => r.dataset.topicId === firstNew?.topicId);
            row?.focus({preventScroll: true});
            row?.scrollIntoView({block: 'nearest'});
          }));
        }
        sec.appendChild(grp);
      }
      if (proj.preview.fyi.hiddenGroups > 0) {
        sec.appendChild(renderShowMoreBtn('fyi', proj.preview.fyi.hiddenItems || proj.preview.fyi.hiddenGroups, () => {
          fs.expanded.fyi = (fs.expanded.fyi || FYI_GROUPS_PREVIEW) + PAGE_SIZE;
          renderFocusStage();
        }));
      }
    } else {
      for (const t of proj.preview.fyi.shown) {
        sec.appendChild(renderRailRow(t, {active: !fs.sessionView && t.topicId === activeTopicId}));
      }
      if (proj.preview.fyi.hidden > 0) {
        sec.appendChild(renderShowMoreBtn('fyi', proj.preview.fyi.hidden, () => {
          fs.expanded.fyi = (fs.expanded.fyi || BACKLOG_PREVIEW) + PAGE_SIZE;
          renderFocusStage();
        }));
      }
    }
    list.appendChild(sec);
  }

  // 5. Snoozed (collapsed footer; omitted when empty)
  const snoozed = snoozedIn(proj, tab);
  if (snoozed.length > 0) {
    const sec = el('section', 'fs-section fs-footer-section');
    sec.dataset.fsSection = 'snoozed';
    sec.appendChild(renderSectionHead('snoozed', 'Snoozed', snoozed.length, {
      collapsible: true, open: fs.snoozedOpen,
      onToggle: () => { fs.snoozedOpen = !fs.snoozedOpen; renderFocusStage(); },
    }));
    if (fs.snoozedOpen) {
      for (const t of snoozed) {
        sec.appendChild(renderRailRow(t, {active: !fs.sessionView && t.topicId === activeTopicId}));
      }
    }
    list.appendChild(sec);
  }

  // 6. Settled (quiet collapsed footer, no badge; searchable & paginated)
  if (on('backlog') && !app.ui.obfuscate) list.appendChild(renderSettledSection(proj, activeTopicId));

  appendRetainedDrafts(list, proj, detail);
  if (highJump) {
    const row = [...list.querySelectorAll('.fs-row')].find(r => r.dataset.topicId === high[0].topicId);
    if (!row) highJump.hidden = false;
    else {
      // Measure after mount and scroll restoration. A row already in the rail viewport needs no shortcut.
      const syncHighJump = () => {
        if (!list.isConnected) return;
        const bounds = list.getBoundingClientRect(), target = row.getBoundingClientRect();
        highJump.hidden = target.bottom > bounds.top && target.top < bounds.bottom;
      };
      list.addEventListener('scroll', syncHighJump, {passive: true});
      requestAnimationFrame(syncHighJump);
    }
  }
  return list;
}

function renderSettledSection(proj, activeTopicId) {
  const open = fs.settledOpen || !!fs.query.trim();
  const sec = el('section', 'fs-section fs-footer-section fs-settled-section');
  sec.dataset.fsSection = 'settled';
  sec.appendChild(renderSectionHead('settled', 'Settled', proj.counts.settled, {
    collapsible: true, open, countHidden: !fs.query.trim(),
    onToggle: () => {
      fs.settledOpen = !fs.settledOpen;
      if (fs.settledOpen) void loadSettledRemote();
      renderFocusStage();
    },
  }));
  if (!open) return sec;
  for (const t of proj.sections.settled) {
    sec.appendChild(renderRailRow(t, {active: !fs.sessionView && t.topicId === activeTopicId}));
  }
  if (fs.settledLoading) {
    sec.appendChild(el('div', 'fs-sec-empty', 'Loading...'));
  } else if (!proj.sections.settled.length) {
    sec.appendChild(el('div', 'fs-sec-empty', fs.query.trim() ? 'No settled matches' : 'No settled topics'));
  } else if (fs.settledCursor) {
    sec.appendChild(renderShowMoreBtn('settled', 30, () => void loadSettledRemote(true)));
  }
  return sec;
}

// One press from empty state to an agent's Session or map card.
function renderAgentJump(agent) {
  const ref = {id: agent.id, ws: agent.ws, env: t3Env(agent)};
  const row = el('div', 'fs-clear-agent');
  const go = el('button', 'fs-sec-btn', (H.sendEnabled(agent) ? 'Session · ' : 'Show ') + agent.name);
  go.type = 'button';
  go.dataset.fsCtrl = 'open-agent';
  go.addEventListener('click', () => {
    const live = liveAgentOf(ref);
    if (!live) renderFocusStage();
    else if (H.sendEnabled(live)) openChat(live.id);
    else H.openAgentOnMap(live);
  });
  row.appendChild(go);
  if (!agent.brain && agent !== scopedAgent()) row.appendChild(agentStatus(agent));
  return row;
}

function renderAllClear(proj) {
  const detail = el('div', 'fs-detail');
  const box = el('div', 'fs-all-clear');
  const titleText = fs.query.trim() ? 'No matches' : 'No open items';
  if (!fs.query.trim()) {
    const circle = el('div', 'fs-clear-circle', '✓');
    circle.setAttribute('aria-hidden', 'true');
    box.appendChild(circle);
  }
  box.appendChild(el('div', 'fs-clear-title', titleText));
  const agent = !fs.next && (proj.agent || liveAgentOf(fs.sentTo));
  if (agent && !agent.closed && !agent.win.closed) box.appendChild(renderAgentJump(agent));

  const actions = el('div', 'fs-clear-actions');
  if (fs.query.trim()) {
    const clearSearch = el('button', 'fs-sec-btn', 'Clear search');
    clearSearch.type = 'button';
    clearSearch.dataset.noGuard = 'true';
    clearSearch.addEventListener('click', () => searchInbox(''));
    actions.appendChild(clearSearch);
  } else if (!app.ui.obfuscate && (proj.agent ? H.sendEnabled(proj.agent) : (chatAgents().length || launchableProjects().length))) {
    const start = el('button', 'fs-sec-btn', '+ New chat');
    start.type = 'button';
    start.dataset.noGuard = 'true';
    start.addEventListener('click', () => openNewChat(proj.agent || null));
    actions.appendChild(start);
  }
  if (!app.ui.obfuscate && !fs.settledOpen && proj.counts.settled > 0) {
    const settledBtn = el('button', 'fs-sec-btn', 'Settled');
    settledBtn.type = 'button';
    settledBtn.dataset.noGuard = 'true';
    settledBtn.addEventListener('click', () => jumpToSection('settled'));
    actions.appendChild(settledBtn);
  }
  const back = el('button', 'fs-pri-btn', 'Back to Map');
  back.type = 'button';
  back.dataset.noGuard = 'true';
  back.addEventListener('click', () => H.closePopover(true));
  actions.appendChild(back);
  box.appendChild(actions);
  detail.appendChild(box);
  return detail;
}

function renderNestedTree(children, depth = 0, slot = null) {
  const list = el('ul', 'fs-nested-list' + (depth > 0 ? ' deep' : ''));
  for (const child of children) {
    const childKey = itemKey(child);
    const li = el('li', 'fs-nested-item');
    li.dataset.itemKey = childKey;
    const btn = el('button', 'fs-nested-btn');
    btn.type = 'button';
    btn.dataset.fsNested = childKey;
    btn.appendChild(el('div', 'fs-nested-title', child.title));
    const meta = itemMeta(child);
    if (meta) btn.appendChild(el('div', 'fs-nested-meta', meta));
    if (!app.ui.obfuscate && (child.summary || child.next)) {
      btn.appendChild(el('div', 'fs-nested-sub', child.summary || child.next));
    }
    btn.addEventListener('click', () => slot ? openLinkedCard(childKey, btn, slot.fits) : selectEntry(childKey, {resetDetailScroll: true}));
    li.appendChild(btn);
    const grandKids = activeChildrenOf(child);
    if (grandKids.length) {
      li.appendChild(renderNestedTree(grandKids, depth + 1, slot));
    }
    list.appendChild(li);
  }
  return list;
}

/* ---------- Focus Stage: messages that leave their item as it is ---------- */
// A saved reply's summary: one line of at most 160 characters.
const replySummary = text => Array.from(text.replace(/[^\S ]/gu, ' ').replace(/\p{C}/gu, '')).slice(0, 160).join('').trim();

// The words above an item's fields, each once.
const cardProse = it => [...new Set([it.tier === 'now' ? it.nowReason : '', it.summary, it.next].map(p => (p || '').trim()).filter(Boolean))];
// The rest of what a card says for the decision, a line each.
const cardDetails = it => [
  it.impact && 'Impact: ' + it.impact,
  it.delivery && 'Delivery: ' + it.delivery,
  ...(it.metrics || []).map(m => m.label + ': ' + m.value),
  ...(it.checks || []).map(c => (c.ok === false ? 'Not passed: ' : 'Passed: ') + c.label + (c.meta ? ' (' + c.meta + ')' : '')),
  ...(it.choices || []).filter(c => c.note).map(c => 'Option ' + c.key + ': ' + c.note),
  ...[['Picture', it.image], ['Previous picture', it.prevImage], ...(it.choices || []).map(c => ['Option ' + c.key + ' picture', c.image])]
    .filter(([, image]) => image?.url).map(([label, image]) => label + ': ' + image.name),
  it.previewName && 'Page: ' + it.previewName,
  it.table?.headers.join(' | '),
  ...(it.table?.rows || []).map(r => r.cells.join(' | ')),
].filter(Boolean).join('\n');
// What the server writes down before a message goes out: what it is, his words, and the card as he sees it.
const cardRecord = (it, agent, kind, words, more = {}) => ({kind, name: agent.name, words, ...more, card: {
  source: it.source, id: it.id, hash: it.content_hash || '', title: it.title || '', summary: cardProse(it).join('\n'), details: cardDetails(it),
  fyi: it.tier === 'ack',
  options: (it.choices || []).map(c => ({key: c.key, label: c.label})), recommended: it.choices?.find(c => c.recommended)?.key || '',
}});

const replyTo = it => {
  const {allNow, allLater, allAck, allComing, allTeam} = app.model.attention;
  const peers = talks().filter(t => t.thread.includes('/')).map(t => {
    const at = t.thread.lastIndexOf('/');
    return {source: t.thread.slice(0, at), id: t.thread.slice(at + 1), agentId: t.agent};
  });
  return replyLine(it, [...allNow, ...allLater, ...allAck, ...allComing, ...allTeam, ...peers]);
};
const cardTarget = it => it.bridge ? itemKey(it) : replyTo(it);
const cardMessage = (it, attrs, body) => messageTag({from: 'user', reply_to: cardTarget(it), ...attrs}, body);

function resolvedCardFor(thread, title, agentId) {
  const at = typeof thread === 'string' ? thread.lastIndexOf('/') : -1;
  if (at <= 0) return null;
  return {source: thread.slice(0, at), id: thread.slice(at + 1), title: title || '', agentId: agentId ?? null};
}

function carryCardDraft(card) {
  const target = messageKey(card), src = cardKey('fyi', card);
  if (H.pendingSends.get(target)?.draft || messageDrafts.has(target)) return;
  if (INBOX_IN_CHAT && (hasActiveDelivery(target) || wrote(target))) return;
  const pending = H.pendingSends.get(src);
  const draft = pending?.draft || messageDrafts.get(src) || H.composerDrafts.get(src) || '';
  if (!draft) return;
  messageDrafts.set(target, draft);
  messageDrafts.delete(src);
  H.composerDrafts.delete(src);
  if (pending) {
    pending.draft = '';
    if (!isUnsettled(pending)) H.pendingSends.delete(src);
  }
}

// What he writes counts as said to the agent, though the card stays open. A bridge request is settled with its own buttons.

// Opens the reply that a part comes from; null without an agent, or with one that has closed.
const wholeReply = agent => agent && canChatAgent(focusAgent(agent.id)) ? id => openChat(agent.id, id) : null;

// What he and this agent said about the item, as the last part of its card; null where there can be nothing.
const cardTalk = (it, agent, options = {}, slot = null) => mountTalk(agent || wroteWith(it), threadOf(it), {
  whole: slot?.whole || wholeReply(agent), topicId: options.topicId || topicIdFor(it), ...options,
}, slot?.mount);
// Whom he last wrote to about it, where its agent has closed: the app still has what was said.
function wroteWith(it) {
  const talk = it.talk || talks().filter(t => t.thread === threadOf(it)).sort((a, b) => lastWord(b) - lastWord(a))[0];
  return talk ? {id: talk.agent, env: talk.env, host: hostOfId(talk.agent), name: 'The agent'} : null;
}

// The message on an item's card that is not sent yet: its words, and the state that holds its image.
function unsentMessage(key) {
  const state = H.pendingSends.get(key);
  return {state, words: (state?.draft ?? messageDrafts.get(key) ?? '').trim(), image: state?.attachments || null, preparing: !!state?.screenshotPending};
}

// An accepted message or answer stands in the conversation on its card, also when that card is in Activity by then.
function noteTalk(it, req, result, kind, hash) {
  const {to} = req;
  noteSent(to, req.chat || threadOf(it), {request: req.id, text: req.text, kind, hash, status: sentStatus(result),
    screenshot: !!req.attached, attachments: req.attachments, preview: req.preview || null});
}

const wrote = key => { const {words, image, preparing} = unsentMessage(key); return !!words || !!image || preparing; };

// Keep the same conversation selected as it moves to Backlog. A discussion may be back by the first refresh.
function handedToAgent(it, req, result, originalCard) {
  const tid = topicIdFor(it), key = itemKey(it), {to, task, record} = req;
  const waiting = record.mark.kind === 'ask';
  recordSyncErrors.delete(tid);
  optimisticallyResolved.set(key, {
    ...record.mark, choice: record.choice || record.mark.choice, hash: task.hash, replied_at: new Date().toISOString(),
    ...(waiting ? {waiting, request: req.id, graph: app.graph} : {}),
  });
  localSettled.delete(tid);
  localFollowed.set(tid, {
    followedAt: Math.floor(Date.now() / 1000), answerSummary: record.mark.summary, originalCard,
    agentId: to.id, agentEnv: to.env || '', status: sentStatus(result),
  });
  if (!fs.next && viewingTopic(tid)) {
    showSectionOf(tid);
    focusHeadingOnNextRender = true;
  }
  followTopic({topic_id: tid, card_key: key, title: req.subject, agent: to.id, env: to.env,
    project: to.projectName || it.projectName, kind: 'task'}).catch(() => {});
  broadcastInbox({type: 'follow', topicId: tid});
  replyRecorded();
}

function pickedOption(it) {
  const key = cardKey('task', it), pick = H.cardChoices.get(key);
  if (!pick || H.cardHashes.get(key) !== it.content_hash) return null;
  return it.choices?.find(c => c.key === pick) || null;
}

// Enter answers a plain task or an explicit pick. It never accepts a recommendation by itself.
const answersOnEnter = it => !it.actions?.length && (!it.choices?.length || !!pickedOption(it));

// The field of a card and what leaves it as a message: the discussion of an open item, or the follow-up on an answered one.
// `tab` is the list the item belongs to; `change` runs whenever the delivery state may have moved. `pins` are the pinnedNotes
// that go along. The caller calls sync() once its own controls exist, and edited() when a pin changes.
// A task card answers with the same words. Its buttons are the `row` below the field, where it places `send`. `onEnter`: Enter
// answers there, and `send` only talks. Nothing is sent while `held()`: the words are on their way with an answer or a reply. `spent`: they may have
// arrived with one, so only an edit, told to `edit`, makes them new.
function renderMessageBox(it, {agent, href, tab, change = () => {}, pins = null, held = () => false, spent = () => false, edit = () => {}, row = null, onEnter = null, accepted = () => {}, cardKind = 'task', closedCard = false, slot = null}) {
  const key = itemKey(it), deliveryKey = messageKey(it), open = tab !== 'activity' && !closedCard;
  const state = H.pendingSends.get(deliveryKey) || {keepFailed: true, draft: messageDrafts.get(deliveryKey) || ''};
  state.keepFailed = true;
  // A new chat gets its id from his words as it goes out. Until then the field counts one of the same length.
  const replyTarget = it.fresh ? null : it.talk ? threadOf(it) : it.bridge ? itemKey(it) : replyTo(it);
  const wireFor = (words, chat) => messageTag({from: 'user', reply_to: it.fresh ? (chat || chatId(words)) : replyTarget,
    ...(it.fresh ? {new: 'true'} : {})}, words + (pins?.text() || ''));
  const marksAsked = open && !isReadOnlyItem(it) && !!it.content_hash && (it.tier === 'now' || it.tier === 'later');
  // A message about a bridge has no card that an agent could look up.
  function recordOf(words, chat) {
    if (chat) return {kind: 'thread', name: agent.name, words, thread: chat};
    if (it.bridge) return {kind: 'chat', name: agent.name, words};
    const asked = replySummary(words.trim() ? 'Asked: ' + words.trim() : (state.attachments?.length > 1 ? 'Asked (attachments)' : state.attachments?.[0].name ? 'Asked (file)' : 'Asked (screenshot)'));
    return cardRecord(it, agent, open ? 'discussion' : 'follow-up', words, marksAsked ? {mark: {kind: 'ask', choice: '', summary: asked}} : {});
  }
  const box = el('div', 'fs-message');

  const chatting = !!(it.talk || it.fresh);
  // The draft belongs to the delivery until accepted. A reopened editor must
  // show the same pending state and recover the original words on refusal.
  const followUp = !it.fresh && (!open || chatting);
  const sendingFollowUp = () => followUp && state.busy && !state.uncertain;
  if (state.draft || state.attachments) rememberDraft(it, agent, deliveryKey);
  if (INBOX_IN_CHAT && it.fresh) {
    box.appendChild(el('div', 'fs-message-label', `Message · ${agent.name} · ${agent.win.name}`));
  } else if (INBOX_IN_CHAT) {
    const action = onEnter ? 'Answer' : !open || chatting ? 'Follow-up' : 'Discuss';
    box.appendChild(el('div', 'fs-message-label', `${action} · ${it.title || it.id}`));
  } else if (open && !chatting && !row) box.appendChild(el('div', 'fs-message-label', onEnter ? 'Answer' : 'Discussion'));

  const form = el('form', 'fs-note-row fs-followup-row');
  const input = el('textarea', 'card-note-in fs-followup-in'), label = open && !chatting ? (onEnter ? 'Discuss' : 'Discuss ↵') : 'Send ↵';
  input.rows = 1;
  input.value = sendingFollowUp() ? '' : state.draft || '';
  composerPlaceholder(input, onEnter ? 'Answer...' : open ? `Message ${agent.name}...` : `Send follow-up to ${agent.name}...`);
  const address = box.querySelector('.fs-message-label');
  input.setAttribute('aria-label', INBOX_IN_CHAT && address ? `${agent.name} · ${address.textContent}`
    : onEnter ? 'Answer' : open ? `Message ${agent.name}` : `Follow-up to ${agent.name}`);
  input.dataset.tierControl = 'message:' + key;
  keepsField(input);
  // On an open item the primary button is the answer, the acknowledgment or the link to the app.
  const send = el('button', open && !chatting ? 'fs-sec-btn' : 'fs-pri-btn', label);
  send.type = onEnter ? 'button' : 'submit';
  send.dataset.tierControl = 'message-send:' + key;
  form.classList.toggle('with-row', !!row);
  form.toggleAttribute('data-answers', !!onEnter);

  const imageScope = cardScope(it);
  if (!inFlight(state)) keepDraftFiles(deliveryKey, state, imageScope);
  const attachment = screenshotControl(input, state, {
    enabled: () => H.sendEnabled(agent), locked: () => inFlight(state) || held(), change: () => sync(),
    scope: () => sameTarget(agent) && !itemChanged() && imageScope,
    onPaste: () => {
      rememberDraft(it, agent, deliveryKey);
      H.stageScreenshot(deliveryKey, state, imageScope);
    },
    onEdit: () => {
      H.forgetOutcome(deliveryKey, state);
      if (it.content_hash) wordsFor.set(deliveryKey, it.content_hash);
      edit();
    },
    allowFiles: true, dropTarget: form,
  });
  if (attachment?.button) attachment.button.dataset.tierControl = 'attach:' + key;
  const hostOpen = openInHostLink(agent);
  if (hostOpen) hostOpen.dataset.tierControl = 'host-open:' + key;
  if (row) {
    // Beside the send button, as in the small chat.
    row.querySelector('.fs-foot-right').append(...[attachment?.button, hostOpen].filter(Boolean));
    form.append(input, row);
  } else {
    form.append(input);
    if (attachment?.button) form.append(attachment.button);
    if (hostOpen) form.append(hostOpen);
    form.append(send);
  }
  const stopped = H.stoppedNote();
  const status = el('div', 'card-send-status');
  const notice = el('span');
  notice.setAttribute('role', 'status');
  const checkBtn = el('button', '', 'Check status');
  checkBtn.type = 'button';
  const failOpen = href ? H.taskLink(href, 'Open ' + agent.name + ' ↗') : null;
  status.append(notice, checkBtn);
  if (failOpen) status.appendChild(failOpen);
  box.append(stopped);
  if (attachment) box.appendChild(attachment.box);
  box.append(status, form);

  const tooLong = () => messageTooLong(wireFor(input.value), agent?.host, true);

  function syncLock() {
    input.readOnly = H.deliveryLocked(state) || held();
    send.disabled = !!state.busy || !!state.request || held() || spent() || tooLong() || !!state.screenshotPending ||
      (!input.value.trim() && !state.attachments);
  }

  function sync({resetDraft = false} = {}) {
    if (resetDraft || sendingFollowUp()) input.value = '';
    else if (followUp && !input.value && state.draft) input.value = state.draft;
    const over = tooLong();
    syncLock();
    if (hostOpen) syncOpenInHostLink(hostOpen, app.model ? app.model.allById.get(agent.id) || null : agent);
    send.textContent = H.syncStopped(stopped, state, agent) ? resumeLabel(label) : label;
    send.hidden = !!state.uncertain;
    attachment?.draw();
    checkBtn.hidden = !H.canCheck(state);
    checkBtn.disabled = !!state.busy;
    if (failOpen) failOpen.hidden = !state.failed && !state.uncertain;
    notice.textContent = over ? 'Over 8192 bytes' : sendingFollowUp() ? 'Sending...' : noticeText(state.notice, app.ui.obfuscate);
    status.hidden = !notice.textContent && checkBtn.hidden && (!failOpen || failOpen.hidden);
    deliveryChanged(deliveryKey);
    change();
  }

  const detach = slot ? H.attachDeliveryView(deliveryKey, state, sync) : null;
  if (!detach) state.render = opts => {
    deliveryChanged(deliveryKey);
    const revised = dropRevisedScreenshots();
    syncFocusPendingAcks();
    if (!isFocusStageOpen() && !isReadOnlyKey(key)) return;
    if (box.isConnected) {
      if (revised) renderFocusStage();
      else sync(opts);
    } else if (state.failed || state.uncertain) {
      const live = currentItem(key);
      if (live && messageKey(live) !== deliveryKey) {   // the item is with someone else now
        showFocusToast(agent.name + ': ' + state.notice);
        return;
      }
      focusFailedItem(tab, key, state.notice, href, agent.name, {message: true});
    }
  };

  async function accept(result) {
    const req = H.clearAcceptedSend(deliveryKey, state);
    noteSentTo(req?.to, req?.target);
    messageDrafts.delete(deliveryKey);
    if (req && H.sentAvailable()) {
      void recordSent({
        id: req.id, name: req.name, target: sentTarget(req.target, agent), text: req.text,
        status: sentStatus(result), context: req.context, subject: req.subject, attached: req.attached,
        attachments: req.attachments,
      });
    }
    req?.dropPins?.();
    const notStarted = isSavedNotStarted(result), said = acceptedText(result, agent.name, agent.host);
    if (req && !app.ui.obfuscate && !state.obfuscated) {
      noteTalk(it, req, result, chatting ? 'thread' : open ? 'discussion' : 'follow-up', it.content_hash);
      accepted(req, result);
      if (notStarted) warnNotStarted(deliveryKey, state, said, {name: agent.name, href});
      else tellAccepted(result, agent.name, agent.host, href);
    }
    state.busy = false;
    if (req?.record?.mark && !notStarted && result.settled !== false && result.recorded !== false && !state.obfuscated && !app.ui.obfuscate) {
      const live = currentItem(key);
      if (live?.content_hash === req.task.hash && !reassigned(live, req.to)) {
        handedToAgent(it, req, result, it);
        if (fs.next?.key === key) arrived(key, said, {checkedRound: fs.next});
      }
    }
    state.render?.({resetDraft: true});
    refreshAfterReply();
    setTimeout(refresh, 400);
  }

  // The item may have been revised, closed or handed to another agent while typing held back the redraw.
  function itemChanged() {
    if (slot && !slot.fits()) return true;
    if (chatting || closedCard) return false;
    const live = currentItem(key);
    return !live || messageKey(live) !== deliveryKey || live.content_hash !== it.content_hash ||
      (INBOX_IN_CHAT && it.bridge && !sameBridge(it));
  }
  function reviewAgain() {
    if (state.obfuscated || app.ui.obfuscate) return;
    if (slot || !isFocusStageOpen()) {
      flash('Item changed');
      syncChatWorkspace();
      return;
    }
    showFocusToast('Item changed; review before sending');
    if (box.contains(document.activeElement)) box.closest('.fs-card')?.focus({preventScroll: true});
    refreshAfterReply();
  }

  // A changed message is a new one, except while the last can still be settled: then nothing about it may change.
  function edited() {
    if (H.deliveryLocked(state)) return;
    rememberDraft(it, agent, deliveryKey);
    H.forgetOutcome(deliveryKey, state);
    edit();
    sync();
    syncFocusPendingAcks();
  }
  input.addEventListener('input', () => {
    state.draft = input.value;
    wordsFor.set(deliveryKey, it.content_hash);
    if (input.value) messageDrafts.set(deliveryKey, input.value);
    else messageDrafts.delete(deliveryKey);
    edited();
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!e.repeat) form.requestSubmit();   // a held Enter that came to this field must not send the saved draft
    }
  });
  if (!slot && !it.fresh) leaveOnEscape(input, state);   // New chat closes at once, and keeps it all
  form.addEventListener('submit', e => {
    e.preventDefault();
    (onEnter || sendMessage)();
  });
  if (onEnter) send.addEventListener('click', sendMessage);
  async function sendMessage() {
    if (INBOX_IN_CHAT && (!form.isConnected || !form.getClientRects().length)) return;
    const words = input.value, text = words + (pins?.text() || ''), dropPins = pins?.take(), image = state.attachments;
    if (state.busy || state.request || held() || spent() || state.screenshotPending || (!words.trim() && !image) || tooLong()) return;
    if (!sameTarget(agent) || itemChanged()) { reviewAgain(); return; }
    if (!H.sendEnabled(agent)) return;
    const warned = H.stoppedShown(stopped), to = pressedFor(agent);
    state.busy = true;
    state.obfuscated = false;
    state.draft = words;
    H.pendingSends.set(deliveryKey, state);
    sync();
    syncFocusPendingAcks();
    await H.resolveForSend(state, agent, warned);
    const changed = !sameTarget(agent) || itemChanged() || (state.target && !H.targetFits(state, agent));
    if (changed || !state.target || state.obfuscated || !H.sendEnabled(agent) || state.attachments !== image) {
      state.busy = false;
      if (changed || !(state.failed || H.isStopped(state, agent)) || app.ui.obfuscate || state.obfuscated) H.releasePending(deliveryKey, state);
      if (changed) { state.render?.(); reviewAgain(); return; }
      showUnsentMessage(state, agent, tab, key, href);
      return;
    }
    const chat = it.fresh ? chatId(words) : it.talk ? threadOf(it) : null;
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target, chat,
      name: agent.name, text, dropPins, subject: it.fresh ? chatTitle(words, chat) : it.title || it.id || '', tagged: true,
      record: recordOf(text, chat),
      context: chatting ? 'Map · Chat' : tab === 'fyi' ? 'Map · FYI discussion' : open ? 'Map · Task discussion' : cardKind === 'FYI' ? 'Map · FYI follow-up' : 'Map · Task reply',
      ...attachmentMarks(image), allowResume: warned, to,
      when: it.fresh && agent.host === 'minibrain-agent' && app.graph?.minibrain_agent?.connected === true ? 'after_turn' : null,
      // The server refuses a revision that is no longer current. It keeps none of this, and does not look up FYIs.
      task: open && tab !== 'fyi' && it.content_hash ? {source: it.source, id: it.id, hash: it.content_hash} : null,
    };
    if (await H.submitDelivery(deliveryKey, state, wireFor(words, chat), accept, key, image)) {
      showStopped(state, agent, tab, key, href, true);
    }
    syncFocusPendingAcks();
  }
  checkBtn.addEventListener('click', () => {
    if (H.sendEnabled(agent)) H.checkDelivery(deliveryKey, state, state.request?.onAccepted || accept, lockedNotice(agent));
  });
  const message = {box, send, state, sync, syncLock, edited, detach, locked: () => H.deliveryLocked(state)};
  if (slot) slot.message = message;
  return message;
}

// Tells the agent that an answer no longer counts. It is withdrawn already, so nothing depends on this line arriving, and
// it never waits in the card's field: what stands there can go out as his answer.
const reopening = new Map();   // itemKey -> that line on its way: a new answer waits for it, so it cannot arrive before
async function tellReopened(it, agent, href, ownKey, state) {
  if (state.obfuscated || !H.sendEnabled(agent) || (INBOX_IN_CHAT && !sameTarget(agent))) {
    if (H.pendingSends.get(ownKey) === state) H.pendingSends.delete(ownKey);
    flash('Task reopened; agent not told');
    return;
  }
  const said = (optimisticallyResolved.get(itemKey(it)) || it.reply)?.summary;
  const words = `I take back my answer${said ? ': "' + said + '"' : ''}. Don't act on it. This task is open again.`;
  const wire = cardMessage(it, {withdrawn: said || 'true'}, '');
  const to = pressedFor(agent);
  if (!INBOX_IN_CHAT) H.pendingSends.set(ownKey, state);
  await H.resolveForSend(state, agent, false);
  if (state.target && !state.obfuscated && H.sendEnabled(agent) &&
      (!INBOX_IN_CHAT || (sameTarget(agent) && H.targetFits(state, agent)))) {
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target, name: agent.name, text: words, subject: it.title || it.id || '', tagged: true,
      context: 'Map · Task reply', attached: false, allowResume: false, to, task: null, record: cardRecord(it, agent, 'withdrawal', ''),
    };
    let taken = false;
    await H.submitDelivery(ownKey, state, wire, result => {
      taken = true;
      const req = H.clearAcceptedSend(ownKey, state);
      noteSentTo(req.to, req.target);
      if (!app.ui.obfuscate && !state.obfuscated) noteTalk(it, req, result, 'withdrawal', it.content_hash);
      if (H.sentAvailable()) {
        void recordSent({
          id: req.id, name: req.name, target: sentTarget(req.target, agent), text: req.text,
          status: sentStatus(result), context: req.context, subject: req.subject,
        });
      }
      // Decide next says itself that he took it back. "Sent" beside that would read as if his answer had gone out again.
      const quiet = fs.next && !isSavedNotStarted(result) && result.recorded !== false;
      if (!app.ui.obfuscate && !state.obfuscated && !quiet) tellAccepted(result, agent.name, agent.host, href);
    }, itemKey(it));
    if (taken) return;
  }
  H.pendingSends.delete(ownKey);
  const masked = app.ui.obfuscate || state.obfuscated;
  flash(state.uncertain || masked ? 'Task reopened; agent may not know' : 'Task reopened; agent not told',
    href && !masked ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: !masked});
}

/* ---------- Focus Stage: conversations, Settle / Restore, and New chat ---------- */
const chatTitles = new Map();   // talkKey -> a chat's first line or a closed card's title, as far as this page knows
const untitled = new Set();     // those the server had none for
const freshTalks = new Map();   // talkKey -> a chat that this page began, until the map lists it
const rowTalks = new WeakMap(); // row -> {topic, fresh}: what its mark is for
const lastWord = t => Math.max(t?.asked || 0, t?.replied || 0);

const threadOf = it => it.talk ? it.talk.thread : itemKey(it);

// B16 fix: match history fallback strictly by BOTH agent id AND T3 environment!
function chatItem(talk, title = '') {
  const known = app.model.allById.get(talk.agent), env = talk.env || '';
  const agent = known && t3Env(known) === env ? known : null;
  const id = talk.thread.split('/').pop();
  const histMatch = loadActivityHistory().find(h =>
    h.key === talk.thread && (h.agentEnv || '') === env && (!h.agentId || h.agentId === talk.agent)
  );
  return {
    talk, source: 'talk:' + encodeURIComponent(JSON.stringify([talk.agent, env])), id: talk.thread,
    title: title || talk.title || chatTitles.get(talkKey(talk)) || histMatch?.title || chatTitle('', id) || 'Chat',
    agentId: agent?.id ?? null, closedAgentId: agent ? null : talk.agent, agentName: agent?.name ?? '',
    agentAbbr: agent?.abbr ?? '', agentCliClass: agent?.cliClass ?? '', projectName: agent ? groupOf(agent.win.id)?.name || agent.win.name : '',
  };
}

// Titles are asked for when a chat is listed that this page can't name.
async function askTitles() {
  const missing = talks().filter(t => !(t.thread.includes('/') && currentItem(t.thread)) && !chatTitles.has(talkKey(t)) && !untitled.has(talkKey(t)));
  if (!missing.length) return;
  for (const t of missing) untitled.add(talkKey(t));
  let chats;
  try { ({chats} = await listChats()); } catch { return; }
  if (app.ui.obfuscate || !Array.isArray(chats) || !chats.some(chat => chat.title)) return;
  for (const chat of chats) if (chat.title) chatTitles.set(talkKey(chat), chatTitle(chat.title));
  if (isFocusStageOpen()) H.refreshFocusStage();
}

// A cursor belongs to one query. Invalidate it as soon as the text changes,
// before the delay for the next request, and when leaving or returning to a list.
function cancelSettledSearch() {
  if (!INBOX_IN_CHAT) return;
  clearTimeout(settledFetchTimer);
  settledFetchTimer = 0;
  settledFetchGen++;
  fs.settledLoading = false;
  fs.settledCursor = '';
}

// Back and Resume restore the results and cursor together with the query.
function captureSearch() {
  const {query, settledOpen, settledRemote, settledCursor} = fs;
  return {query, settledOpen, settledRemote: settledRemote.slice(), settledCursor,
    pending: !!settledFetchTimer || (fs.settledLoading && !settledCursor)};
}

function restoreSearch({query, settledOpen, settledRemote, settledCursor, pending}) {
  cancelSettledSearch();
  Object.assign(fs, {query, settledOpen, settledRemote, settledCursor});
  if (pending) void loadSettledRemote();
}

function searchInbox(query) {
  navigation++;
  fs.query = query;
  if (INBOX_IN_CHAT) cancelSettledSearch();
  else clearTimeout(settledFetchTimer);
  if (query.trim() || (INBOX_IN_CHAT && fs.settledOpen)) {
    settledFetchTimer = setTimeout(() => {
      settledFetchTimer = 0;
      void loadSettledRemote();
    }, 180);
  }
  renderFocusStage();
}

async function loadSettledRemote(append = false) {
  if (app.ui.obfuscate || app.graph?.demo) return;
  if (append && !fs.settledCursor) return;
  const gen = ++settledFetchGen;
  fs.settledLoading = true;
  if (isFocusStageOpen()) syncSettledLoading();
  try {
    const res = await queryInboxTopics({
      disposition: 'settled',
      q: fs.query.trim(),
      cursor: append ? fs.settledCursor : '',
      limit: PAGE_SIZE,
    });
    if (gen !== settledFetchGen || app.ui.obfuscate) return;
    const rows = Array.isArray(res?.topics) ? res.topics : Array.isArray(res?.items) ? res.items : [];
    fs.settledRemote = append ? [...fs.settledRemote, ...rows] : rows;
    fs.settledCursor = typeof res?.next_cursor === 'string' ? res.next_cursor : '';
  } catch (err) {
    // Gracefully degrade when backend Lane 1 endpoint returns 404 or is unavailable.
    if (gen !== settledFetchGen) return;
    if (!append) fs.settledRemote = [];
    fs.settledCursor = '';
  } finally {
    if (gen === settledFetchGen) {
      fs.settledLoading = false;
      if (isFocusStageOpen() && !holdingFocusStage()) renderFocusStage(true);
      else if (INBOX_IN_CHAT && isFocusStageOpen() && !app.ui.obfuscate) {
        // A search or draft in progress blocks a full refresh. Updating the
        // archive alone leaves the editor, selection and composition intact.
        $('popover').querySelector('.fs-settled-section')?.replaceWith(
          renderSettledSection(projectCurrentInbox(), fs.compose ? null : fs.selectedTopicId));
      } else syncSettledLoading();
    }
  }
}

function syncSettledLoading() {
  const sec = $('popover')?.querySelector('[data-fs-section="settled"]');
  if (sec) sec.setAttribute('aria-busy', String(fs.settledLoading));
}

function syncMarks() {
  if (!isFocusStageOpen()) return;
  const proj = projectCurrentInbox();
  for (const row of $('popover').querySelectorAll('.fs-row')) {
    const meta = rowTalks.get(row);
    if (!meta) continue;
    const liveTopic = proj.allByTopic.get(meta.topic.topicId) || meta.topic;
    row.classList.toggle('ack-unseen', meta.fresh || !!liveTopic.unread);
  }
  const groupCnts = $('popover').querySelectorAll('[data-fyi-group-cnt]');
  if (groupCnts.length) {
    const byKey = new Map((proj.preview.fyi.groups || []).map(g => [g.key, g]));
    for (const cnt of groupCnts) {
      const g = byKey.get(cnt.dataset.fyiGroupCnt);
      cnt.classList.toggle('unseen', !!g && (g.unseenCount > 0 || g.unreadCount > 0));
    }
  }
  // A live refresh may be holding the editor in place. The visible counters still update.
  const jumpBar = $('popover').querySelector('.fs-jump-bar');
  if (jumpBar) {
    const pills = sectionPills(proj);
    for (const btn of jumpBar.querySelectorAll('[data-fs-jump]')) syncSectionPill(btn, pills[btn.dataset.fsJump]);
  }
}

export function sawTalk(t, until, topicId = '') {
  const tid = topicId || topicIdFor(t);
  if (!markSeen(t, until, tid)) return;
  if (tid && Number.isFinite(until) && !app.ui.obfuscate && !app.graph?.demo) {
    markTopicSeen(tid, until).catch(() => {});   // gracefully ignore 404 during standalone frontend testing
  }
  syncMarks();
  H.syncRepliesPill();
  syncChatWorkspace();
}

function snapshotTopic(topic) {
  if (!topic) return null;
  return {
    topicId: topic.topicId,
    cardKey: topic.cardKey || '',
    itemKey: topic.itemKey || topic.topicId,
    kind: topic.kind || 'task',
    title: topic.title || '',
    summary: topic.summary || '',
    agentId: topic.agentId || null,
    closedAgentId: topic.closedAgentId || null,
    agentEnv: topic.agentEnv || '',
    agentName: topic.agentName || '',
    agentAbbr: topic.agentAbbr || '',
    agentCliClass: topic.agentCliClass || '',
    host: topic.host || '',
    projectName: topic.projectName || '',
    isChat: !!topic.isChat,
    talk: topic.talk ? {...topic.talk} : null,
    sourceStatus: topic.sourceStatus || 'done',
    eventAt: topic.eventAt || Math.floor(Date.now() / 1000),
    askingThreadId: topic.askingThreadId || '',
    askingEnv: topic.askingEnv || '',
  };
}

function nextSiblingAfterSettle(proj, topicId) {
  const own = proj.byTopic.get(topicId);
  const section = 'backlog', threads = proj.sections[own?.finished ? 'done' : section];
  const idx = threads.findIndex(t => t.topicId === topicId);
  if (idx >= 0) {
    const next = threads[idx + 1] || threads[idx - 1];
    if (next) return {topicId: next.topicId, section};
  }
  for (const sec of LIST_TABS) {
    const hit = (proj.sections[sec] || []).find(t => t.topicId !== topicId);
    if (hit) return {topicId: hit.topicId, section: sec};
  }
  return {topicId: null, section: 'backlog'};
}

async function settleSelectedTopic(shown, slot = null, {reselectOnUndo = true} = {}) {
  // A press can span an inbox update, a send, a new draft or a transfer to Focus.
  const proj = projectCurrentInbox();
  const tid = shown.topicId, topic = proj.allByTopic.get(tid);
  if (!canSettleTopic(topic).ok || topic.agentId !== shown.agentId || topic.agentEnv !== shown.agentEnv ||
      topic.card?.content_hash !== shown.card?.content_hash || topic.talk?.thread !== shown.talk?.thread ||
      topic.talk?.replied !== shown.talk?.replied || (slot && !slot.fits())) return;
  const settledAt = Math.floor(Date.now() / 1000);
  const settledCursor = Math.max(Number(topic.talk?.replied) || 0, Number(topic.talk?.asked) || 0, Number(topic.eventAt) || 0, settledAt);
  const opId = H.requestId();
  const snap = snapshotTopic(topic);
  const prevFollowed = localFollowed.get(tid) || null;
  const next = nextSiblingAfterSettle(proj, tid);

  localFollowed.delete(tid);
  localSettled.set(tid, {settledAt, settledCursor, opId, snapshot: snap});
  if (!slot && fs.selectedTopicId === tid) {
    fs.selectedTopicId = next.topicId;
    fs.selectedKey = next.topicId ? (cardKeyOfTopic(next.topicId) || next.topicId) : null;
    fs.section = next.section;
    fs.tab = next.section;
    setActiveTabMeta(fs.section);
  }
  broadcastInbox({type: 'settle', topicId: tid, settledAt, settledCursor, opId, snapshot: snap});
  const undoSettle = (reselect = true) => {
    if (localSettled.get(tid)?.opId === opId) void restoreSelectedTopic(tid, {undoOpId: opId, reselect: reselect && !slot && reselectOnUndo, prevFollowed, snap});
  };
  if (slot) slot.undo(undoSettle);
  else {
    renderFocusStage();
    showUndoBanner({kind: 'settle', opId, text: 'Settled', subject: topic.title, undoLabel: 'Undo', undo: undoSettle});
  }
  H.syncRepliesPill();

  try {
    await settleTopic({
      topic_id: tid,
      expected_cursor: topic.talk?.replied || topic.talk?.asked || topic.eventAt || 0,
      op_id: opId,
      title: topic.title || '',
      agent: topic.agentId || topic.closedAgentId || '',
      env: topic.agentEnv || '',
      project: topic.projectName || '',
      kind: topic.kind || 'task',
      card_key: topic.cardKey || '',
    });
    if (localSettled.get(tid)?.opId === opId && topic.isChat && topic.talk && !topic.talk.closed) {
      closeChat(topic.talk.agent, topic.talk.env, topic.talk.thread).catch(() => {});
    }
    setTimeout(refresh, 300);
  } catch (err) {
    if (err?.status === 404) {
      // Backend Lane 1 not running yet: fall back to legacy closeChat for standalone chats while keeping local settle.
      if (topic.isChat && topic.talk && !topic.talk.closed) {
        closeChat(topic.talk.agent, topic.talk.env, topic.talk.thread).catch(() => {});
      }
      return;
    }
    if (localSettled.get(tid)?.opId !== opId) return;
    localSettled.delete(tid);
    if (prevFollowed) localFollowed.set(tid, prevFollowed);
    broadcastInbox({type: 'restore', topicId: tid});
    if (slot) slot.undo(null);
    else if (fs.undoBanner?.opId === opId) clearUndoBanner();
    (slot ? flash : showFocusToast)(inboxNotice(err?.data?.reason) || 'Not settled');
    H.syncRepliesPill();
    if (isFocusStageOpen()) renderFocusStage();
  }
}

async function restoreSelectedTopic(topicId, {undoOpId = '', reselect = true, prevFollowed = null, snap = null, silent = false} = {}) {
  const prevSettled = localSettled.get(topicId) || null;
  localSettled.delete(topicId);
  localFollowed.set(topicId, prevFollowed || {followedAt: Math.floor(Date.now() / 1000), cardSnapshot: snap});
  if (reselect && isFocusStageOpen()) {
    fs.selectedTopicId = topicId;
    fs.selectedKey = cardKeyOfTopic(topicId) || topicId;
    showSectionOf(topicId);
  }
  broadcastInbox({type: 'restore', topicId});
  syncChatWorkspace();
  H.syncRepliesPill();
  if (isFocusStageOpen()) renderFocusStage();
  try {
    await restoreTopic({
      topic_id: topicId,
      op_id: H.requestId(),
      ...(undoOpId ? {undo_op_id: undoOpId} : {}),
    });
    setTimeout(refresh, 300);
  } catch (err) {
    if (err?.status === 404) return;   // graceful standalone degradation
    if (prevSettled) localSettled.set(topicId, prevSettled);
    localFollowed.delete(topicId);
    if (prevSettled) broadcastInbox({type: 'settle', topicId, ...prevSettled});
    syncChatWorkspace();
    H.syncRepliesPill();
    if (!silent) (isFocusStageOpen() ? showFocusToast : flash)(inboxNotice(err?.data?.reason) || 'Not restored');
    if (isFocusStageOpen()) renderFocusStage();
  }
}

function nextSiblingAfterDismiss(proj, topicId, fromSection) {
  const list = proj.sections[fromSection] || [];
  const idx = list.findIndex(t => t.topicId === topicId);
  if (idx >= 0) {
    const next = list[idx + 1] || list[idx - 1];
    if (next) return {topicId: next.topicId, section: fromSection};
  }
  for (const sec of LIST_TABS) {
    const hit = (proj.sections[sec] || []).find(t => t.topicId !== topicId);
    if (hit) return {topicId: hit.topicId, section: sec};
  }
  return {topicId: null, section: fromSection};
}

function serverHasSendingDelivery(key) {
  return talks().some(t => t.thread === key && (t.delivery === 'sending' || t.delivery === 'queued'));
}

function enqueueDismissOp(key, run) {
  const prev = dismissQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(run);
  const settled = next.finally(() => {
    if (dismissQueues.get(key) === settled) dismissQueues.delete(key);
  });
  dismissQueues.set(key, settled);
  return next;
}

async function dismissTask(it, {reselectOnUndo = true} = {}) {
  const key = itemKey(it), tid = topicIdFor(it), hash = it?.content_hash;
  if (app.ui.obfuscate || !canEdit() || !hash || isOptimisticallyDismissed(it)) return false;
  const deliveryKey = cardKey('task', it), pinsKey = messageKey(it);
  if (inFlight(H.pendingSends.get(deliveryKey) || {}) || hasActiveDelivery(pinsKey) || serverHasSendingDelivery(key)) return false;
  const projBefore = projectCurrentInbox();
  const fromSection = projBefore.byTopic.get(tid)?.section || (it.tier === 'now' ? (it.snoozedUntil ? 'snoozed' : 'now') : 'backlog');
  const nextTarget = nextSiblingAfterDismiss(projBefore, tid, fromSection);
  const replied_at = new Date().toISOString();
  const opId = ++dismissOpSeq;

  latestDismissOp.set(key, opId);
  optimisticallyUndismissed.delete(key);
  optimisticallyDismissed.set(key, {hash, replied_at, opId, settled: false, settledGraph: null});
  if (fs.next) {
    decidedDismissed(it, () => restoreDismissedTask(it, {reselect: false, fromDecide: true}), opId);
  } else {
    if (viewingTopic(tid)) {
      fs.selectedTopicId = nextTarget.topicId;
      fs.selectedKey = nextTarget.topicId ? (cardKeyOfTopic(nextTarget.topicId) || nextTarget.topicId) : null;
      fs.section = nextTarget.section;
      fs.tab = nextTarget.section;
      setActiveTabMeta(fs.section);
    }
    renderFocusStage();
    showUndoBanner({
      kind: 'dismiss',
      opId,
      key,
      text: 'Dismissed', subject: it.title,
      undoLabel: 'Undo',
      undo: reselect => void restoreDismissedTask(it, {reselect: reselect && reselectOnUndo}),
    });
  }
  syncChatWorkspace();
  H.syncRepliesPill();

  const res = await enqueueDismissOp(key, () => dismissTaskMark({source: it.source, id: it.id, hash}, false));
  const isLatest = latestDismissOp.get(key) === opId;
  if (!res.saved) {
    if (optimisticallyDismissed.get(key)?.opId === opId) optimisticallyDismissed.delete(key);
    if (fs.next?.last?.opId === opId) fs.next.last = null;
    if (fs.undoBanner?.opId === opId) clearUndoBanner();
    if (isLatest) {
      showFocusToast(res.stale ? 'Task changed; refresh to review' : res.code === 'send_in_progress' ? 'Send in progress' : 'Could not dismiss task');
      if (res.stale) refresh();
      syncChatWorkspace();
      if (isFocusStageOpen()) renderFocusStage();
      H.syncRepliesPill();
    }
    return false;
  }
  const opt = optimisticallyDismissed.get(key);
  if (opt?.opId === opId) {
    opt.settled = true;
    opt.settledGraph = app.graph;
  }
  if (isLatest) {
    broadcastInbox({type: 'task-dismiss', key, topicId: tid, hash, replied_at});
    syncChatWorkspace();
    H.syncRepliesPill();
  }
  return true;
}

async function restoreDismissedTask(it, {reselect = true, fromDecide = false} = {}) {
  const key = itemKey(it), tid = topicIdFor(it), hash = it?.content_hash;
  if (app.ui.obfuscate || !canEdit() || !hash || isOptimisticallyUndismissed(it)) return false;
  const prevDismissed = optimisticallyDismissed.get(key) || null;
  const opId = ++dismissOpSeq;
  latestDismissOp.set(key, opId);
  optimisticallyDismissed.delete(key);
  optimisticallyUndismissed.set(key, {hash, opId, settled: false, settledGraph: null});
  if (fs.undoBanner?.kind === 'dismiss' && fs.undoBanner?.key === key) clearUndoBanner();
  if (reselect && isFocusStageOpen() && !fs.next) {
    const live = currentItem(key) || it;
    const isSnoozedNow = live.tier === 'now' && !!live.snoozedUntil;
    const targetSec = isSnoozedNow ? 'snoozed' : (live.tier === 'now' ? 'now' : 'backlog');
    if (isSnoozedNow) fs.snoozedOpen = true;
    fs.selectedTopicId = tid;
    fs.selectedKey = key;
    fs.section = targetSec;
    fs.tab = targetSec;
    focusHeadingOnNextRender = true;
    setActiveTabMeta(targetSec);
  }
  if (isFocusStageOpen() && !fromDecide) renderFocusStage();
  syncChatWorkspace();
  H.syncRepliesPill();

  const res = await enqueueDismissOp(key, () => dismissTaskMark({source: it.source, id: it.id, hash}, true));
  const isLatest = latestDismissOp.get(key) === opId;
  if (!res.saved) {
    if (optimisticallyUndismissed.get(key)?.opId === opId) optimisticallyUndismissed.delete(key);
    if (isLatest && prevDismissed) optimisticallyDismissed.set(key, prevDismissed);
    if (isLatest) {
      showFocusToast('Could not restore task');
      syncChatWorkspace();
      if (isFocusStageOpen()) renderFocusStage();
      H.syncRepliesPill();
    }
    return false;
  }
  const opt = optimisticallyUndismissed.get(key);
  if (opt?.opId === opId) {
    opt.settled = true;
    opt.settledGraph = app.graph;
  }
  if (isLatest) {
    broadcastInbox({type: 'task-undismiss', key, topicId: tid, hash});
    syncChatWorkspace();
    H.syncRepliesPill();
  }
  return true;
}

function resumeWatchOnSend(topic) {
  if (!topic) return;
  const tid = topic.topicId;
  const wasSettled = topic.section === 'settled' || localSettled.has(tid);
  localSettled.delete(tid);
  localFollowed.set(tid, {followedAt: Math.floor(Date.now() / 1000), cardSnapshot: snapshotTopic(topic)});
  if (wasSettled) {
    if (isFocusStageOpen() && viewingTopic(tid)) {
      showSectionOf(tid);
    }
    broadcastInbox({type: 'restore', topicId: tid});
    restoreTopic({topic_id: tid, op_id: H.requestId()}).catch(() => {});
  } else {
    broadcastInbox({type: 'follow', topicId: tid});
    followTopic({
      topic_id: tid,
      title: topic.title || '',
      agent: topic.agentId || topic.closedAgentId || '',
      env: topic.agentEnv || '',
      project: topic.projectName || '',
      kind: topic.kind || 'task',
      card_key: topic.cardKey || '',
    }).catch(() => {});
  }
}

/* ----- Unified Thread / Settled / Question-Follow / Launch Detail ----- */
function nextNowButton(proj) {
  if (!proj || proj.counts.now <= 0) return null;
  const btn = el('button', 'fs-sec-btn fs-next-now-btn', `Next Now (${proj.counts.now})`);
  btn.type = 'button';
  btn.dataset.noGuard = 'true';
  btn.dataset.fsCtrl = 'next-now';
  btn.addEventListener('click', () => {
    const liveProj = projectCurrentInbox();
    const first = liveProj.sections.now[0];
    if (!first) { renderFocusStage(); return; }
    selectTopic(first.topicId, {resetDetailScroll: true, scrollRow: true, focusHeading: true});
  });
  return btn;
}

function threadItem(topic, agent) {
  if (topic.isChat) return chatItem(topic.talk || {agent: agent.id, env: topic.agentEnv, thread: topic.topicId.slice(5)}, topic.title);
  return topic.card || resolvedCardFor(topic.cardKey, topic.title, agent.id);
}

function followedThread(topic) {
  resumeWatchOnSend(topic);
  if (topic.isChat && topic.talk?.closed) {
    freshTalks.set(talkKey(topic.talk), {...topic.talk, asked: Math.floor(Date.now() / 1000), closed: false});
  }
}

function renderQuestionBody(scroll, it, key, shown, options, pins = {}) {
  // Full un-clamped summary/next/nowReason
  const parts = cardProse(it);
  if (parts.length) {
    const bodyBox = el('div', 'tier-body fs-body');
    parts.forEach((part, i) => {
      const para = el('p', i === 0 ? 'fs-lead' : 'fs-sub');
      appendLinkedText(para, part);
      bodyBox.appendChild(para);
    });
    scroll.appendChild(bodyBox);
  }
  const continuing = renderContinuing(it);
  if (continuing) scroll.appendChild(continuing);
  const banner = renderImpactBanner(it);
  if (banner) scroll.appendChild(banner);

  renderCardEvidence(scroll, it, key, shown, options, pins);
}

function renderCardEvidence(scroll, it, key, shown, options, pins = {}) {
  const {editable} = options;
  if (!app.ui.obfuscate) {
    const kpis = renderMetricsGrid(it.metrics);
    if (kpis) scroll.appendChild(kpis);
    let hero = null;
    if (isVisualGrid(it)) {
      const grid = renderVisualChoiceGrid(it, key, options);
      if (grid) scroll.appendChild(grid);
    }
    if (hasHeroPreview(it) || (INBOX_IN_CHAT && isVisualGrid(it) && shown?.image?.url)) {
      hero = renderHeroPreview(it, key, {
        editable: editable || (!!it.gone && !!pins.onPinEdit),   // an FYI has no pins to keep
        selectedChoice: shown,
        // Pins are part of the message, so they are locked with it.
        ...pins,
      });
      if (hero) scroll.appendChild(hero);
    }

    const checks = renderChecksList(it.checks);
    if (checks) scroll.appendChild(checks);
    const table = renderComparisonTable(it.table);
    if (table) scroll.appendChild(table);

    if (it.choices?.length && !isVisualGrid(it)) {
      const rows = renderChoiceRows(it, key, options);
      if (hero) {   // seen at once: side by side, and a wide picture above its choices
        const pair = el('div', 'fs-decide'), img = hero.querySelector('.rc-hero-img');
        const place = () => {
          pair.classList.toggle('loading', !img.naturalWidth);
          pair.classList.toggle('wide', img.naturalWidth > 2.2 * img.naturalHeight);
        };
        img.addEventListener('load', place);
        place();
        hero.replaceWith(pair);
        pair.append(hero, rows);
      } else scroll.appendChild(rows);
    }
  }
}

// Older records have only the words. Borrow the rest only from the very same revision.
function savedQuestion(key, decision, live = null) {
  const [source, id] = key.split('/');
  const q = decision.question;
  const same = live?.content_hash === decision.hash ? live : null;
  if (q) return {...q, source, id, content_hash: decision.hash, waitingOn: [],
    image: q.image || same?.image, prevImage: q.prev_image || same?.prevImage,
    preview: q.preview || same?.preview, previewName: q.preview_name || same?.previewName,
    choices: q.choices?.map(c => ({...c, image: c.image || same?.choices?.find(o => o.key === c.key)?.image})),
    deliveryDate: q.delivery_date, deliveryAt: q.delivery_at, pastDelivery: q.past_delivery};
  if (same) return same;
  const asked = decision.asked || {};
  return {source, id, title: asked.title, summary: asked.summary, next: asked.details,
    choices: Object.entries(asked.options || {}).map(([key, label]) => ({key, label, recommended: key === asked.recommended}))};
}

function renderDecision(reply, card, previous = false, slot = null) {
  const sum = el('details', 'fs-decision-summary');
  sum.open = true;
  const head = sum.appendChild(el('summary', 'fs-decision-summary-head'));
  head.appendChild(el('strong', '', reply.kind === 'dismissal' ? 'Dismissed' : (reply.summary || 'Answered')));
  if (reply.replied_at) head.appendChild(H.replyTime(reply));
  if (card) {
    const body = sum.appendChild(el('div', 'fs-thread-sub'));
    const key = 'decision:' + itemKey(card);
    if (previous && card.title) body.appendChild(renderCardTop(card, {
      facts: card.tier ? taskFacts(card) : [], tools: [pageTool(card)],
      slot, beside: renderVersionSwitch(card, key, () => slot ? slot.redraw() : renderFocusStage()),
    }));
    const selected = card.choices?.find(c => c.key === reply.choice);
    renderQuestionBody(body, card, key, selected || card.choices?.find(c => c.recommended),
      {editable: false, selectedKey: selected?.key, locked: true, previous});
  }
  return sum;
}

function threadDecision({card: liveCard, cardKey, decision, topicId}) {
  const key = liveCard && itemKey(liveCard);
  const dismissed = key && optimisticallyDismissed.get(key);
  const opt = key && (optimisticallyResolved.get(key) || (dismissed && {kind: 'dismissal', summary: 'Dismissed without answering', replied_at: dismissed.replied_at}));
  const followed = !app.ui.obfuscate && localFollowed.get(topicId);
  const replyObj = opt || decision || liveCard?.reply || (followed?.answerSummary ? {summary: followed.answerSummary} : null);
  const srcCard = decision && !opt ? savedQuestion(cardKey, decision, liveCard) : liveCard || followed?.originalCard;
  const revised = !!(liveCard && decision && !opt && decision.hash !== liveCard.content_hash);
  return {replyObj, srcCard, revised};
}

function renderThreadDetail(topic, proj, slot = null) {
  const tid = topic.topicId;
  const liveCard = topic.card || null;
  const isSettled = topic.section === 'settled';
  const agent = topic.agentId ? app.model.allById.get(topic.agentId) : null;
  const validAgent = agent && t3Env(agent) === (topic.agentEnv || '') ? agent : null;
  const href = !app.ui.obfuscate && validAgent ? agentLink(validAgent) : null;

  const detail = el('div', 'fs-detail fs-card fs-thread-detail' + (isSettled ? ' is-settled' : '') + (topic.dismissed ? ' dismissed' : topic.resolved ? ' answered' : ''));
  detail.dataset.topicId = tid;
  detail.dataset.itemKey = topic.itemKey || tid;
  if (topic.cardKey) detail.dataset.cardKey = topic.cardKey;
  detail.tabIndex = -1;

  const scroll = detail.appendChild(el('div', 'fs-scroll'));
  if (slot) {
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'log');
  }
  const facts = [];
  if (topic.statusLabel) {
    facts.push(fact(topic.statusLabel, topic.hasIssue ? 'over' : topic.statusLabel === 'Done' ? 'done' : ''));
  }
  if (isSettled && topic.settledAt) facts.push(fact(ago(topic.settledAt)));
  const {replyObj, srcCard, revised} = threadDecision(topic);
  const top = revised ? liveCard : srcCard;
  const cardForTop = liveCard || {
    id: topic.cardKey?.split('/').pop() || tid,
    source: topic.cardKey?.includes('/') ? topic.cardKey.slice(0, topic.cardKey.lastIndexOf('/')) : '',
    title: topic.title,
    agentId: validAgent?.id || null,
    closedAgentId: validAgent ? null : (topic.closedAgentId || null),
    agentName: topic.agentName,
    agentAbbr: topic.agentAbbr,
    agentCliClass: topic.agentCliClass,
    projectName: topic.projectName,
  };
  scroll.appendChild(renderCardTop(cardForTop, {
    slot, title: top?.title || topic.title || 'Conversation',
    facts: replyObj && top?.tier && !app.ui.obfuscate ? [...facts, ...taskFacts(top)] : facts,
    tools: [liveCard && roadmapTool(liveCard), pageTool(top)],
    beside: top && renderVersionSwitch(top, (revised ? '' : 'decision:') + itemKey(top), () => slot ? slot.redraw() : renderFocusStage()),
  }));
  if (revised && !app.ui.obfuscate) {
    renderQuestionBody(scroll, {...liveCard, choices: []}, itemKey(liveCard), null, {editable: false});
  }

  // Record sync warning if accepted by host but server outcome write failed (A09).
  const syncErr = recordSyncErrors.get(tid);
  if (syncErr && !app.ui.obfuscate) {
    const warn = el('div', 'fs-inline-alert bad');
    warn.setAttribute('role', 'status');
    warn.appendChild(el('span', '', syncErr.message));
    if (href) warn.appendChild(H.taskLink(href, 'Open ' + validAgent.name + ' ↗', 'fs-text-btn'));
    scroll.appendChild(warn);
  }

  // Launch pending / uncertain card
  if (topic.kind === 'launch' && topic.launch) {
    const box = el('div', 'fs-thread-card');
    box.appendChild(el('div', 'fs-thread-sub', topic.launch.notice || (topic.launchState === 'uncertain' ? 'Launch status uncertain' : 'Starting session...')));
    if (topic.launch.words && !app.ui.obfuscate) {
      box.appendChild(el('div', 'fs-thread-sub', topic.launch.words));
    }
    if (INBOX_IN_CHAT && topic.launchState === 'uncertain' && topic.launch.to && !app.ui.obfuscate) {
      const target = topic.launch.to;
      const pending = () => H.pendingSends.get(composeKey(target))?.launchPending?.requestId === topic.launch.opId;
      if (pending() && verifiedCompose(target)) {
        const revisit = el('button', 'fs-sec-btn', 'Review start');
        revisit.type = 'button';
        revisit.addEventListener('click', () => {
          if (!pending() || !verifiedCompose(target) || app.ui.obfuscate) return;
          selectCompose(target);
          renderFocusStage();
          focusMessage();
        });
        box.appendChild(revisit);
      }
    }
    scroll.appendChild(box);
  }

  // Live question recorded receipt & verified session follow (A14, A15, D27)
  if (topic.kind === 'question-follow') {
    const qf = topic.questionFollow || {};
    const card = el('div', 'fs-thread-card');
    card.appendChild(el('div', 'fs-history-outcome', '✓ Answer recorded'));
    const sideThread = qf.askingThreadId && qf.askingThreadId !== topic.agentId;
    if (sideThread) {
      const sideAgent = app.model.allById.get(qf.askingThreadId);
      const sideHref = sideAgent && t3Env(sideAgent) === (qf.askingEnv || topic.agentEnv) ? agentLink(sideAgent) : href;
      if (sideHref) card.appendChild(H.taskLink(sideHref, 'Open in ' + hostName(validAgent || {host: topic.host}) + ' ↗', 'fs-sec-btn fs-link-btn'));
    } else if (validAgent && canChatAgent(validAgent) && !app.ui.obfuscate) {
      const openSess = el('button', 'fs-sec-btn', 'Session · ' + validAgent.name);
      openSess.type = 'button';
      openSess.dataset.noGuard = 'true';
      openSess.addEventListener('click', () => openChat(validAgent.id));
      card.appendChild(openSess);
    }
    scroll.appendChild(card);
  }

  // Expandable original question & decision summary for answered or dismissed tasks
  if (replyObj && !app.ui.obfuscate) {
    scroll.appendChild(renderDecision(replyObj, srcCard, revised, slot));
  } else if (topic.historyEntry && !app.ui.obfuscate) {
    const card = el('div', 'fs-thread-card');
    card.appendChild(el('div', 'fs-history-outcome', '✓ ' + topic.historyEntry.outcome));
    scroll.appendChild(card);
  }

  if (!validAgent && topic.kind !== 'launch') {
    scroll.appendChild(el('p', 'fs-sub', 'This agent is no longer on the map'));
  }

  // Mount live attributable thread conversation
  const threadKey = topic.talk?.thread || topic.cardKey || (topic.isChat ? tid.slice(5) : '');
  const talkAgent = validAgent || (topic.talk ? {id: topic.talk.agent, env: topic.talk.env || '', host: hostOfId(topic.talk.agent), name: topic.agentName || 'The agent'} : null);
  if (talkAgent && threadKey && topic.kind !== 'launch' && topic.kind !== 'question-follow' && (!topic.dismissed || topic.talk)) {
    const said = mountTalk(talkAgent, threadKey, {whole: slot?.whole || wholeReply(validAgent), topicId: tid}, slot?.mount);
    if (said) scroll.appendChild(said);
  }

  // Footer: quiet left (Reopen / ✓ Settle / Restore), right (Next Now (n) + follow-up Send ↵)
  const foot = detail.appendChild(el('div', 'fs-foot'));
  const actionsRow = el('div', 'fs-foot-actions');
  const footLeft = actionsRow.appendChild(el('div', 'fs-foot-left'));
  const footRight = actionsRow.appendChild(el('div', 'fs-foot-right'));

  let reopenBtn = null;
  let settleBtn = null;

  // Reopen only while the live card is still at the answered revision (never on dismissed tasks).
  const canReopenLive = !isSettled && !topic.dismissed && liveCard && isResolvedForFocus(liveCard) && !recordSyncErrors.has(tid) && liveCard.tier !== 'team' && canEdit();
  if (canReopenLive) {
    reopenBtn = el('button', 'fs-quiet-btn', 'Reopen');
    reopenBtn.type = 'button';
    reopenBtn.dataset.tierControl = 'reopen:' + itemKey(liveCard);
    reopenBtn.addEventListener('click', async () => {
      const fKey = messageKey(liveCard);
      if (hasActiveDelivery(fKey)) return;
      const turn = navigationTurn();
      reopenBtn.disabled = true;
      if (await reopenTask(liveCard)) {
        localFollowed.delete(tid);
        if (slot) { refreshAfterReply(); return; }
        if (navigationTurn() !== turn || !isFocusStageOpen()) return;
        const targetSec = liveCard.tier === 'now' ? 'now' : 'backlog';
        fs.section = targetSec;
        fs.tab = targetSec;
        fs.selectedTopicId = tid;
        fs.selectedKey = itemKey(liveCard);
        focusHeadingOnNextRender = true;
        setActiveTabMeta(targetSec);
        renderFocusStage();
      } else if (reopenBtn.isConnected) {
        reopenBtn.disabled = false;
      }
    });
    footLeft.appendChild(reopenBtn);
  }

  if (topic.section === 'snoozed' && topic.snoozedConversation && topic.snoozedUntil && !app.ui.obfuscate) {
    footLeft.prepend(H.snoozeBadge(topic));
  }

  // Restore button on Settled or dismissed topics (no automatic send; hidden under Obfuscate!)
  if (isSettled || topic.dismissed) {
    if (!app.ui.obfuscate) {
      const restoreBtn = el('button', 'fs-sec-btn', slot?.undoAction ? 'Undo' : 'Restore');
      restoreBtn.type = 'button';
      restoreBtn.dataset.noGuard = 'true';
      restoreBtn.dataset.tierControl = 'restore:' + tid;
      restoreBtn.disabled = !canEdit() || Boolean(topic.dismissed && liveCard && isOptimisticallyUndismissed(liveCard));
      restoreBtn.addEventListener('click', () => {
        if (topic.dismissed && liveCard) void restoreDismissedTask(liveCard, {reselect: !slot});
        else if (slot?.undoAction) slot.undoAction();
        else void restoreSelectedTopic(tid, {reselect: !slot});
      });
      footLeft.appendChild(restoreBtn);
    }
  } else {
    // ✓ Settle on eligible Backlog / completed topics (withheld automatically by canSettleTopic!)
    const gate = canSettleTopic(topic);
    settleBtn = el('button', 'fs-quiet-btn fs-settle-btn', '✓ Settle');
    settleBtn.type = 'button';
    settleBtn.dataset.tierControl = 'settle:' + tid;
    settleBtn.hidden = !gate.ok;
    settleBtn.disabled = !gate.ok;
    settleBtn.addEventListener('click', () => void settleSelectedTopic(topic, slot));
    footLeft.appendChild(settleBtn);
  }

  if (isConversation(topic) && !topic.dismissed && !app.ui.obfuscate && canEdit()) {
    const snBtn = el('button', 'fs-quiet-btn snooze-btn', 'Snooze ▾');
    snBtn.type = 'button';
    snBtn.setAttribute('aria-label', 'Snooze');
    snBtn.setAttribute('aria-expanded', 'false');
    snBtn.dataset.tierControl = 'snooze:' + tid;
    snBtn.addEventListener('click', () => {
      const open = H.getSnoozePicker()?.trigger === snBtn;
      H.closeSnoozePicker(false);
      if (!open && canEdit()) {
        const wasOpen = viewingTopic(tid), nextKey = wasOpen ? nextAfterSnoozeTopic(topic) : null;
        H.openSnoozePicker(snBtn, topic, null, () => snoozeFinished({
          topicId: tid, title: topic.title, section: topic.section,
        }, {wasOpen, nextKey}));
      }
    });
    footLeft.appendChild(snBtn);
  }

  const nextNow = nextNowButton(proj);
  if (nextNow) footRight.appendChild(nextNow);

  // Follow-up composer (sending from Settled immediately resumes watch in Backlog; withheld on dismissed tasks until restored)
  let message = null;
  const sideQuestion = topic.kind === 'question-follow' && topic.askingThreadId && topic.askingThreadId !== topic.agentId;
  if (!app.ui.obfuscate && !topic.dismissed && validAgent && H.sendEnabled(validAgent) && !sideQuestion && topic.kind !== 'launch') {
    const targetItem = threadItem(topic, validAgent), tabArg = topic.isChat ? 'chat' : 'activity';
    const closedCard = !topic.isChat && !liveCard, cardKind = topic.kind === 'fyi' ? 'FYI' : 'task';
    if (closedCard && targetItem) carryCardDraft(targetItem);
    if (targetItem) {
      const fKey = messageKey(targetItem);
      message = renderMessageBox(targetItem, {
        agent: validAgent, href, tab: tabArg, cardKind, closedCard, row: actionsRow, slot,
        change: () => {
          const draft = unsentMessage(fKey);
          const live = {...topic, hasDraft: !!draft.words, hasAttachment: !!draft.image,
            preparingAttachment: draft.preparing, hasPins: hasPins(fKey), isSending: hasActiveDelivery(fKey)};
          if (reopenBtn) reopenBtn.disabled = !canEdit() || !isResolvedForFocus(liveCard) || live.isSending;
          if (settleBtn) settleBtn.hidden = settleBtn.disabled = !canSettleTopic(live).ok;
          refreshRowActions(tid, live);
        },
        accepted: () => followedThread(topic),
      });
      footRight.appendChild(message.send);
      foot.appendChild(message.box);
      message.sync();
    }
  }
  if (!message && (footLeft.hasChildNodes() || footRight.hasChildNodes())) {
    foot.appendChild(actionsRow);
  }
  return detail;
}

// Legacy helper retained for New chat accepted flow: mounts new chat in Backlog immediately.
function showChat(talk, title) {
  const tid = topicIdFor(talk);
  if (title) chatTitles.set(talkKey(talk), title);
  freshTalks.set(talkKey(talk), talk);
  localSettled.delete(tid);
  localFollowed.set(tid, {followedAt: Math.floor(Date.now() / 1000)});
  if (!isFocusStageOpen()) return;
  navigation++;
  fs.compose = null;
  fs.sessionView = false;
  fs.sessionAgentId = null;
  fs.section = 'backlog';
  fs.tab = 'backlog';
  fs.selectedTopicId = tid;
  fs.selectedKey = talk.thread;
  if (fs.agentId && fs.agentId !== talk.agent) return;
  if (INBOX_IN_CHAT) {
    cancelSettledSearch();
    fs.query = '';
    fs.project = 'All';
    fs.revealed = tid;
    fs.moveFrom = null;
  }
  setActiveTabMeta('backlog');
  renderFocusStage();
  focusMessage();
}

/* ----- New chat: whom he writes to, and the field ----- */
const TILES = 6;
const agentRef = agent => ({id: agent.id, env: t3Env(agent),
  ...(INBOX_IN_CHAT ? {host: agent.host || hostOfId(agent.id), ws: agent.ws} : {})});
const launchRef = win => ({launch: true, host: win.host || 't3code', project: win.project_id, winId: win.id, env: win.env || ''});
// A picker selection addresses a fresh message. It can never borrow a Session
// or card draft, or the draft of another host, workspace or environment.
function composeKey(to, enabled = INBOX_IN_CHAT) {
  if (!enabled) return FIRST_MESSAGE;
  if (!to?.id && !to?.launch) return Number.isSafeInteger(to?.copy) && to.copy > 0 ? UNASSIGNED + ':' + to.copy : UNASSIGNED;
  const address = to.launch ? ['launch', to.host, to.winId, to.project, to.env]
    : ['agent', to.host, to.ws, to.id, to.env];
  return FIRST_MESSAGE + '\n' + JSON.stringify(address);
}

function verifiedCompose(to) {
  if (to?.launch) {
    const win = app.model.allWinById.get(to.winId);
    return win && win.project_id === to.project && (win.env || '') === (to.env || '') &&
      (!to.host || to.host === (win.host || 't3code')) ? launchRef(win) : null;
  }
  const a = to?.id && app.model.allById.get(to.id);
  if (!a || t3Env(a) !== (to.env || '') || (to.ws && to.ws !== a.ws) ||
      (to.host && to.host !== (a.host || hostOfId(a.id)))) return null;
  return agentRef(a);
}

function restoreCompose(to) {
  const verified = verifiedCompose(to);
  const old = messageDrafts.get(FIRST_MESSAGE);
  if (!INBOX_IN_CHAT) {
    // A rollback can recover the last verified addressed draft into the old picker.
    const addressed = composeKey(to, true);
    if (!old && verified && messageDrafts.has(addressed)) {
      messageDrafts.set(FIRST_MESSAGE, messageDrafts.get(addressed));
      messageDrafts.delete(addressed);
    }
    return to;
  }
  if (old) {
    // An earlier upgrade can already have an unaddressed draft. Never leave
    // old words under the shared key where a later picker could claim them.
    let target = verified || {};
    if (pendingFirst(composeKey(target))) target = {};
    for (let copy = 1; pendingFirst(composeKey(target)); copy++) target = {copy};
    messageDrafts.set(composeKey(target), old);
    messageDrafts.delete(FIRST_MESSAGE);
    store('session', WRITTEN_TO, target);
    return target;
  }
  return verified || to;
}

const pendingFirst = key => wrote(key) || hasActiveDelivery(key);

// If the original agent leaves the View, its first message still has a way
// back. Only the address lives in the key. A missing recipient is read-only.
function firstDrafts() {
  const drafts = new Map();
  if (!INBOX_IN_CHAT || app.ui.obfuscate) return drafts;
  const prefix = FIRST_MESSAGE + '\n';
  for (const key of new Set([...messageDrafts.keys(), ...H.pendingSends.keys()])) {
    if (!key.startsWith(prefix) || !pendingFirst(key)) continue;
    if (key === UNASSIGNED || key.startsWith(UNASSIGNED + ':')) {
      const address = key === UNASSIGNED ? {} : {copy: Number(key.slice(UNASSIGNED.length + 1))};
      if (composeKey(address) === key) drafts.set(key, address);
      continue;
    }
    try {
      const [kind, host, ws, id, env] = JSON.parse(key.slice(prefix.length));
      const address = kind === 'launch' ? {launch: true, host, winId: ws, project: id, env} : {id, host, ws, env};
      if (composeKey(address) === key) drafts.set(key, address);
    } catch { /* Ignore an unknown address, never guess another recipient. */ }
  }
  return drafts;
}

function canMoveDraft(from, to) {
  const draft = unsentMessage(from);
  return !!(from && from !== to && (draft.words || draft.image) && !draft.preparing &&
    !hasActiveDelivery(from) && !draft.state?.launchPending && !pendingFirst(to));
}

function selectCompose(to) {
  navigation++;
  const previous = fs.compose;
  fs.moveFrom = INBOX_IN_CHAT && previous && canMoveDraft(composeKey(previous), composeKey(to)) ? previous : null;
  fs.compose = to || {};
  store('session', WRITTEN_TO, to || null);
}

// The agents that can be written to now.
function chatAgents() {
  const scoped = scopedAgent();
  return [...app.model.allById.values()].filter(a => H.sendEnabled(a) && (a === scoped || H.agentInView(a.id)));
}
// Connected T3 Code projects and Minibrain Agent workspaces that can start a fresh session in this View.
function launchAvailable(win) {
  const live = app.model?.allWinById.get(win?.id);
  if (app.ui.obfuscate || app.graph?.demo || !live?.inView || live.removed || live.closed || !live.can_launch ||
      !live.project_id || live.project_id !== win.project_id || live.env !== win.env || live.host !== win.host) return false;
  if (live.host === 't3code') return live.sourceName.trim().toLowerCase() !== 'no project' && app.graph?.send_hosts?.t3code === true;
  return live.host === 'minibrain-agent' && app.graph?.send_hosts?.['minibrain-agent'] === true && app.graph?.minibrain_agent?.connected === true;
}
function launchableProjects() {
  if (app.ui.obfuscate || app.graph?.demo || !app.model) return [];
  const label = w => groupOf(w.id)?.name || w.name;
  return app.model.allWins.filter(launchAvailable)
    .sort((a, b) => label(a).localeCompare(label(b)) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
const projectHasOpenAgent = win => !!win && (win.has_open_agent === true ||
  app.model.allAgents.some(a => a.win.id === win.id && !a.closed && !a.brain));

// What kept the last one from going out says nothing about the next agent or project.
function forgetRefusal() {
  if (INBOX_IN_CHAT) return;    // only the legacy picker shares delivery state
  const key = FIRST_MESSAGE, state = H.pendingSends.get(key);
  if (state && !state.uncertain && !H.deliveryLocked(state)) {
    H.forgetOutcome(key, state);
    delete state.launchPending;
  }
}

// What he left in it stays with the agent or project he wrote it to, also after a reload. The agent of the open card would get it otherwise.
function writeTo(agent) {
  selectCompose(agent && agentRef(agent));
}
function writeToLaunch(win) {
  selectCompose(win && launchRef(win));
}

function openNewChat(agent) {
  showReviewList(false);
  H.closeSnoozePicker(false);
  forgetRefusal();
  const scoped = scopedAgent();
  navigation++;
  fs.moveFrom = null;
  if (scoped) {
    writeTo(H.sendEnabled(scoped) ? scoped : null);
  } else {
    const to = restoreCompose(store('session', WRITTEN_TO));
    if (to && pendingFirst(composeKey(to))) fs.compose = to;
    else if (INBOX_IN_CHAT && pendingFirst(UNASSIGNED)) fs.compose = {};
    else if (INBOX_IN_CHAT && !agent && firstDrafts().size) selectCompose(firstDrafts().values().next().value);
    else writeTo(agent && H.sendEnabled(agent) ? agent : null);
  }
  renderFocusStage();
  if (!focusMessage()) $('popover').querySelector('.fs-pick button, .fs-launch-row')?.focus({preventScroll: true});
}

// Those he wrote to last come first, then those at work last, and helpers that another agent started after both.
// The tiles keep their places while one of them is picked.
function chatTiles(agents, picked) {
  const recent = [...new Set(talks().map(t => t.agent))], rank = a => recent.indexOf(a.id) + 1 || recent.length + (a.lane_of || a.subagent_of ? 2 : 1);
  const tiles = [...agents].sort((a, b) => rank(a) - rank(b) || (b.last || 0) - (a.last || 0) || a.name.localeCompare(b.name)).slice(0, TILES);
  return picked && !tiles.includes(picked) ? [...tiles.slice(0, TILES - 1), picked] : tiles;
}

function renderLaunchBox(it, launchWin, {row, change = () => {}}) {
  const key = itemKey(it), deliveryKey = messageKey(it);
  const state = H.pendingSends.get(deliveryKey) || {keepFailed: true, draft: messageDrafts.get(deliveryKey) || ''};
  state.keepFailed = true;
  const box = el('div', 'fs-message');
  const form = el('form', 'fs-note-row fs-followup-row with-row');
  const input = el('textarea', 'card-note-in fs-followup-in');
  input.rows = 1;
  input.value = state.draft || '';
  composerPlaceholder(input, `New session in ${launchWin.name}...`);
  input.setAttribute('aria-label', `New session in ${launchWin.name}`);
  input.dataset.tierControl = 'message:' + key;
  keepsField(input);
  const send = el('button', 'fs-pri-btn', 'Start session ↵');
  send.type = 'submit';
  send.dataset.tierControl = 'launch-send:' + launchWin.project_id;
  form.append(input, row);

  const imageScope = cardScope(it);
  if (INBOX_IN_CHAT) box.appendChild(el('div', 'fs-message-label', `Start session · ${hostName(launchWin)} · ${launchWin.name}`));
  if (!inFlight(state)) keepDraftFiles(deliveryKey, state, imageScope);
  const attachment = screenshotControl(input, state, {
    allowFiles: true, dropTarget: form, enabled: () => launchAvailable(launchWin), locked: () => inFlight(state), change: () => sync(),
    scope: () => imageScope,
    onPaste: () => H.stageScreenshot(deliveryKey, state, imageScope),
    onEdit: forgetLaunch,
  });
  row.querySelector('.fs-foot-right').prepend(attachment.button);
  const status = el('div', 'card-send-status');
  const notice = el('span');
  notice.setAttribute('role', 'status');
  status.append(notice);
  box.append(attachment.box, status, form);

  const tooLong = () => messageTooLong(input.value, launchWin.host || 't3code');

  function sync({resetDraft = false} = {}) {
    if (resetDraft) input.value = '';
    const over = tooLong(), busy = !!state.busy;
    input.readOnly = H.deliveryLocked(state);
    send.disabled = busy || !launchAvailable(launchWin) || over || !!state.screenshotPending ||
      (!input.value.trim() && !state.attachments);
    attachment.draw();
    notice.textContent = over ? 'Over 8192 bytes' : busy ? 'Starting session...' : noticeText(state.notice, app.ui.obfuscate);
    status.hidden = !notice.textContent;
    change();
  }

  state.render = opts => {
    const revised = dropRevisedScreenshots();
    if (!isFocusStageOpen()) return;
    if (box.isConnected) {
      if (revised) renderFocusStage();
      else sync(opts);
    } else if ((state.failed || state.uncertain) && !app.ui.obfuscate) {
      showFocusToast(launchWin.name + ': ' + state.notice);
    }
  };

  function forgetLaunch() {
    H.forgetOutcome(deliveryKey, state);
    delete state.launchPending;
  }
  input.addEventListener('input', () => {
    state.draft = input.value;
    if (input.value) messageDrafts.set(deliveryKey, input.value);
    else messageDrafts.delete(deliveryKey);
    if (!H.deliveryLocked(state)) {
      forgetLaunch();
      sync();
    }
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!e.repeat) form.requestSubmit();
    }
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (INBOX_IN_CHAT && (!form.isConnected || !form.getClientRects().length || fs.compose !== it.to)) return;
    const words = input.value, image = state.attachments;
    if (state.busy || state.screenshotPending || (!words.trim() && !image) || tooLong() || !launchAvailable(launchWin)) return;
    const prev = state.launchPending;
    const winHost = launchWin.host || 't3code';
    const sameRetry = prev && (prev.host || 't3code') === winHost && prev.project === launchWin.project_id && prev.env === (launchWin.env || '') &&
      prev.text === words && prev.attachments === image;
    const requestId = sameRetry ? prev.requestId : H.requestId();
    const launchTid = 'launch:' + requestId;
    const label = launchWin.name;
    state.busy = true;
    state.failed = false;
    state.uncertain = false;
    state.notice = '';
    state.draft = words;
    H.pendingSends.set(deliveryKey, state);
    // Mount a pending destination immediately in Backlog so the user can watch or move on (D16/D17, §9 row 11).
    pendingLaunches.set(launchTid, {
      opId: requestId, to: it.to, project: launchWin.project_id, projectName: label, env: launchWin.env || '',
      host: winHost, title: chatTitle(words, '') || `New session · ${label}`,
      words, state: 'starting', notice: 'Starting session...', at: Math.floor(Date.now() / 1000), agentId: null,
    });
    if (INBOX_IN_CHAT) {
      navigation++;
      fs.agentId = null;
      cancelSettledSearch();
      fs.query = '';
      fs.project = 'All';
    }
    fs.compose = null;
    fs.section = 'backlog';
    fs.tab = 'backlog';
    fs.selectedTopicId = launchTid;
    fs.selectedKey = launchTid;
    setActiveTabMeta('backlog');
    renderFocusStage();

    let res = null, errNotice = '', uncertain = false;
    try {
      res = await launchSession({
        host: winHost, project: launchWin.project_id, env: launchWin.env || '', text: words, request_id: requestId,
        attachments: image,
      });
    } catch (err) {
      errNotice = err.status === 0 ? 'Map server is not running' : err.data?.error || err.message || 'Could not start session';
      uncertain = !err.status || err.status >= 500;
    }
    if (res?.ok && res.agent_id) {
      messageDrafts.delete(deliveryKey);
      clearScreenshot(state);
      delete state.launchPending;
      state.draft = '';
      state.busy = false;
      state.failed = false;
      state.uncertain = false;
      state.notice = '';
      H.pendingSends.delete(deliveryKey);
      if (!INBOX_IN_CHAT || composeKey(store('session', WRITTEN_TO)) === deliveryKey) store('session', WRITTEN_TO, null);
      const watchingLaunch = isFocusStageOpen() && viewingTopic(launchTid);
      await refresh();
      if (!H.agentInView(res.agent_id)) {
        await new Promise(done => setTimeout(done, 250));
        await refresh();
      }
      pendingLaunches.delete(launchTid);
      const live = H.agentInView(res.agent_id);
      if (watchingLaunch && isFocusStageOpen() && !app.ui.obfuscate && viewingTopic(launchTid) && live &&
          (!INBOX_IN_CHAT || (live.ws === launchWin.id && (live.host || hostOfId(live.id)) === winHost && t3Env(live) === (launchWin.env || '')))) {
        openChat(res.agent_id);
      } else if (!app.ui.obfuscate) {
        if (isFocusStageOpen()) renderFocusStage();
        showFocusToast('Started session in ' + label);
      }
      return;
    }
    state.busy = false;
    state.failed = true;
    const noticeMsg = errNotice || launchNotice(res?.reason, winHost) || 'Could not start session';
    // A refused retry cannot rule out the first launch having reached the app.
    if (sameRetry || res?.status === 'uncertain' || uncertain) {
      state.uncertain = true;
      state.launchPending = {requestId, host: winHost, project: launchWin.project_id, env: launchWin.env || '', text: words, attachments: image};
      pendingLaunches.set(launchTid, {
        ...(pendingLaunches.get(launchTid) || {}),
        state: 'uncertain', notice: noticeMsg,
      });
    } else {
      state.uncertain = false;
      delete state.launchPending;
      pendingLaunches.delete(launchTid);
      if (isFocusStageOpen() && !app.ui.obfuscate && viewingTopic(launchTid) && !fs.compose) {
        writeToLaunch(launchWin);
      }
    }
    state.notice = noticeMsg;
    if (isFocusStageOpen()) renderFocusStage();
    else if (!app.ui.obfuscate) flash(label + ': ' + noticeMsg, null, 15000, {sensitive: true});
  });
  return {box, send, sync};
}

function renderNewChat() {
  const scoped = scopedAgent();
  const agents = scoped ? (H.sendEnabled(scoped) ? [scoped] : []) : chatAgents();
  const projects = scoped ? [] : launchableProjects();
  const validAddress = !INBOX_IN_CHAT || !!verifiedCompose(fs.compose);
  const launchWin = !scoped && validAddress && fs.compose.launch
    ? projects.find(w => (!INBOX_IN_CHAT || w.id === fs.compose.winId) && w.project_id === fs.compose.project && (w.env || '') === (fs.compose.env || '') &&
        (!fs.compose.host || (w.host || 't3code') === fs.compose.host)) || null
    : null;
  const agent = validAddress && !fs.compose.launch
    ? agents.find(a => a.id === fs.compose.id && t3Env(a) === fs.compose.env) || null
    : null;
  const pick = to => {
    if (INBOX_IN_CHAT && to && (!sameTarget(to) || !H.sendEnabled(to))) { renderFocusStage(); return; }
    forgetRefusal();
    writeTo(to);
    renderFocusStage();
    focusMessage();
  };
  const pickLaunch = win => {
    if (INBOX_IN_CHAT && !launchAvailable(win)) { renderFocusStage(); return; }
    forgetRefusal();
    writeToLaunch(win);
    renderFocusStage();
    focusMessage();
  };
  const detail = el('div', 'fs-detail fs-card fs-start-chat');
  detail.tabIndex = -1;
  const scroll = detail.appendChild(el('div', 'fs-scroll'));
  scroll.appendChild(el('div', 'fs-title-row')).appendChild(el('h2', 't-reason fs-title', 'New chat'));
  const tiles = scoped ? [] : chatTiles(agents, agent);
  if (tiles.length) {
    const grid = scroll.appendChild(el('div', 'fs-pick'));
    for (const to of tiles) {
      const tile = grid.appendChild(el('button')), words = el('span'), disc = cliDiscEl(to.abbr, to.cliClass, true);
      tile.type = 'button';
      tile.dataset.tierControl = 'chat-to:' + to.id;
      tile.setAttribute('aria-pressed', String(to === agent));
      words.append(el('b', '', to.name), el('small', '', [groupOf(to.win.id)?.name || to.win.name, app.ui.multiHost && hostName(to)].filter(Boolean).join(' · ')));
      if (disc) tile.appendChild(disc);
      if (INBOX_IN_CHAT && to !== agent && pendingFirst(composeKey(agentRef(to)))) words.appendChild(el('small', '', 'Draft'));
      tile.appendChild(words);
      tile.addEventListener('click', () => pick(to));
    }
  }
  if (!scoped && agents.length > tiles.length) {
    const all = scroll.appendChild(agentPicker(agents));
    all.addEventListener('change', () => pick(agents.find(a => a.id === all.value)));
  }
  if (projects.length) {
    const sec = scroll.appendChild(el('div', 'fs-launch-section'));
    sec.appendChild(el('div', 'fs-launch-head', 'New session'));
    const list = sec.appendChild(el('div', 'fs-launch-list'));
    for (const win of projects) {
      const btn = list.appendChild(el('button', 'fs-launch-row'));
      btn.type = 'button';
      btn.dataset.tierControl = 'launch-in:' + (win.host || 't3code') + ':' + win.project_id;
      btn.setAttribute('aria-pressed', String(win === launchWin));
      const words = el('span', 'fs-launch-name'), group = groupOf(win.id)?.name;
      words.append(el('b', '', `New session · ${hostName(win)} · ${win.name}`));
      if (group && group !== win.name) words.append(el('small', '', group));
      btn.append(el('span', 'fs-launch-plus', '+'), words);
      if (INBOX_IN_CHAT && win !== launchWin && pendingFirst(composeKey(launchRef(win)))) btn.append(el('span', 'fs-launch-tag', 'Draft'));
      else if (projectHasOpenAgent(win)) btn.append(el('span', 'fs-launch-tag', 'open agent'));
      btn.addEventListener('click', () => pickLaunch(win));
    }
  }

  if (INBOX_IN_CHAT && !scoped) {
    const available = new Set([...agents.map(a => composeKey(agentRef(a))), ...projects.map(w => composeKey(launchRef(w)))]);
    for (const [key, address] of firstDrafts()) {
      if (key === composeKey(fs.compose) || available.has(key)) continue;
      const subject = unsentMessage(key).words.split('\n')[0].slice(0, 60) || 'Attachment';
      const held = scroll.appendChild(el('button', 'fs-sec-btn', 'Not sent · ' + subject));
      held.type = 'button';
      held.addEventListener('click', () => {
        if (!held.isConnected || !pendingFirst(key) || app.ui.obfuscate) return;
        selectCompose(address);
        renderFocusStage();
      });
    }
  }
  const it = {fresh: true, source: 'new-chat', id: 'new', title: 'New chat', agentId: agent?.id ?? null, to: fs.compose};
  const foot = detail.appendChild(el('div', 'fs-foot')), row = el('div', 'fs-foot-actions');
  const left = row.appendChild(el('div', 'fs-foot-left')), right = row.appendChild(el('div', 'fs-foot-right'));
  const cancel = left.appendChild(el('button', 'fs-quiet-btn', 'Cancel'));
  cancel.type = 'button';
  cancel.dataset.tierControl = 'chat-cancel';
  const leave = () => {   // his words wait for the next time
    navigation++;
    fs.compose = fs.moveFrom = null;
    renderFocusStage();
    $('popover').querySelector('[data-fs-ctrl="new-chat"]')?.focus({preventScroll: true});
  };
  cancel.addEventListener('click', leave);
  detail.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    leave();
  });
  const from = fs.moveFrom, oldKey = composeKey(from), newKey = messageKey(it);
  let move;
  if (INBOX_IN_CHAT && from && (agent || launchWin) && canMoveDraft(oldKey, newKey)) {
    const source = from.launch ? app.model.allWinById.get(from.winId) : app.model.allById.get(from.id);
    const label = source && verifiedCompose(from) ? 'Move draft from ' + source.name : 'Move draft';
    move = left.appendChild(el('button', 'fs-quiet-btn', label));
    move.type = 'button';
    move.dataset.fsCtrl = 'move-draft';
    move.addEventListener('click', () => {
      if (!detail.isConnected || !canMoveDraft(oldKey, newKey) || fs.compose !== it.to || app.ui.obfuscate ||
          !(agent ? sameTarget(agent) && H.sendEnabled(agent) : launchAvailable(launchWin))) return;
      const {state, image} = unsentMessage(oldKey);
      const draft = state?.draft ?? messageDrafts.get(oldKey) ?? '';
      if (draft) messageDrafts.set(newKey, draft);
      H.pendingSends.delete(newKey);
      if (image) H.pendingSends.set(newKey, {keepFailed: true, draft, attachments: image, screenshotScope: cardScope(it)});
      messageDrafts.delete(oldKey);
      H.pendingSends.delete(oldKey);
      fs.moveFrom = null;
      renderFocusStage();
      focusMessage();
    });
  }
  const syncPickers = () => {
    if (move) move.hidden = !canMoveDraft(oldKey, newKey);
    const locked = INBOX_IN_CHAT ? !!H.pendingSends.get(newKey)?.busy : hasActiveDelivery(newKey);
    for (const other of detail.querySelectorAll('.fs-pick > button, .fs-all-agents, .fs-launch-row')) other.disabled = locked;
  };
  if (launchWin) {
    const launch = renderLaunchBox(it, launchWin, {row, change: syncPickers});
    right.appendChild(launch.send);
    foot.appendChild(launch.box);
    launch.sync();
    return detail;
  }
  if (!agent) {
    foot.append(...keptWords({message: messageKey(it)}), row);
    return detail;
  }
  const message = renderMessageBox(it, {agent, href: agentLink(agent), tab: 'chat', row, change: syncPickers, accepted: req => {
    const talk = {agent: req.to.id, ...(req.to.env ? {env: req.to.env} : {}), thread: req.chat, asked: Math.floor(Date.now() / 1000), replied: null, awaited: true};
    if (fs.compose && (!INBOX_IN_CHAT || (composeKey(fs.compose) === messageKey(it) && sameTarget(agent)))) showChat(talk, req.subject);
    else {
      freshTalks.set(talkKey(talk), talk);
      chatTitles.set(talkKey(talk), req.subject);
    }
  }});
  right.appendChild(message.send);
  foot.appendChild(message.box);
  message.sync();
  return detail;
}

// Every agent that can be written to, by project.
function agentPicker(agents) {
  const pick = el('select', 'fs-all-agents'), groups = new Map();
  const apps = new Set(agents.map(a => a.host)).size > 1;   // the same names can be in two apps
  const option = (value, text) => {
    const node = el('option', '', text);
    node.value = value;
    return node;
  };
  pick.setAttribute('aria-label', 'All agents');
  pick.dataset.tierControl = 'chat-all';
  const first = pick.appendChild(option('', 'All agents'));
  first.disabled = first.selected = true;
  for (const agent of agents) {
    const project = groupOf(agent.win.id)?.name || agent.win.name;
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project).push(agent);
  }
  for (const [project, list] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    const group = pick.appendChild(el('optgroup'));
    group.label = project;
    group.append(...list.sort((a, b) => a.name.localeCompare(b.name)).map(a =>
      option(a.id, [a.name, a.win.name !== project && a.win.name, apps && hostName(a)].filter(Boolean).join(' · '))));
  }
  return pick;
}

/* ---------- Focus Stage: Task Decision Card (Now / Backlog) ---------- */
// What there is to know about a task besides its title: what is late or at stake first, the rest in plain words. In Decide
// next, only what bears on the decision.
function taskFacts(it) {
  const shown = !app.ui.obfuscate, all = shown && !fs.next, facts = [], add = (text, cls) => facts.push(fact(text, cls));
  const dueTime = Number.isFinite(it.dueAt) ? ' · ' + formatTimeHHMM(it.dueAt) : '';
  const work = it.tier === 'team' ? itemFacts(it, false).map(text => text === it.state ? text.replace('-', ' ') : text) : [];
  if (shown && it.gate && it.stakes === 'high') add(it.gate, 'gate');
  if (work.includes('overdue')) add(work.splice(work.indexOf('overdue'), 2).join(' · '), 'reason-chip over');   // with its day
  if (it.tier === 'now' && it.overdue) {
    add('overdue since ' + formatRecordDay(it.due).replace(/^(Today|Yesterday)$/, s => s.toLowerCase()) + dueTime, 'reason-chip over');
  } else if (it.tier === 'now' && it.due) {
    const due = fact(H.dueChip(it), 'reason-chip soon');
    if (Number.isFinite(it.dueAt)) {
      const cd = due.appendChild(el('span'));
      cd.dataset.dueAt = it.dueAt;
      H.syncDueCountdown(cd);
    }
    facts.push(due);
  }
  if (all && it.pastDelivery) {
    const when = formatDeliveryWhen(it), note = formatDelivery(it).slice(when.length).replace(/^[.,;\s]+/, '');
    add('past delivery · ' + when, 'reason-chip over');
    if (note) add(note);
  }
  if (!fs.next && (it.priority === 'high' || it.priority === 'low')) {
    const priority = fact(it.priority === 'high' ? 'High' : 'Low', 'reason-chip prio-' + it.priority);
    priority.prepend(renderPrioritySignal(it.priority));
    facts.push(priority);
  }
  for (const text of work) add(text, 'reason-chip');
  if (it.tier === 'coming' || it.waitingOn.length) {
    add('blocked' + (it.waitingOn.length ? ' · needs ' + it.waitingOn.join(', ') : ''), 'reason-chip blocked');
  }
  if (it.tier === 'later') {
    if (it.due) add('due ' + formatCalendarDay(it.due) + dueTime, 'reason-chip');
    if (it.entersNow) add('moves to Now ' + formatCalendarDay(it.entersNow), 'reason-chip');
  }
  if (all && it.delivery && !it.pastDelivery) add('delivery ' + formatDelivery(it), 'reason-chip');
  if (shown && it.gate && it.stakes !== 'high') add(it.gate);
  if (all && it.effort) add(it.effort);
  if (it.tier === 'later' && it.stale) add(formatRecordDay(it.recordDate) + ' · stale', 'reason-chip stale');
  return facts;
}

// Both window sizes submit and check the same task answer, independently of a discussion.
function taskAnswers(it, {detail, message, state, status, stopped, sel, notes, syncFooterState, render = syncFooterState, redraw = renderFocusStage}) {
  const agent = app.model.allById.get(it.agentId), href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  const key = itemKey(it), deliveryKey = cardKey('task', it), pinsKey = it.gone?.message || messageKey(it);
  const choices = it.choices || [], isPlain = !choices.length && !it.actions?.length;
  const origTab = it.tier === 'now' ? 'now' : 'backlog';
  const ownPick = () => !!sel && pickedOption(it) === sel;
  const wireFor = (body, attrs = {}) => cardMessage(it, it.stakes === 'high' ? {...attrs, stakes: 'high'} : attrs, body);
  const tooLong = (body, attrs = {}) => messageTooLong(wireFor(body, attrs), agent?.host, true);

  // A send or receipt check can outlive several editors. Only the latest one draws inline.
  state.render = render;
  state.answerStatus = status;
  function detach() {
    if (state.answerStatus !== status) return;
    state.render = state.answerStatus = null;
  }

  function reportFailure() {
    // A saved message that did not start the agent already went through warnNotStarted.
    if (state.busy || state.obfuscated || app.ui.obfuscate || (state.failed !== true && !state.uncertain)) return;
    if (!isReadOnlyKey(key) && (!isFocusStageOpen() || viewingTopic(topicIdFor(key))) &&
        state.answerStatus?.getClientRects().length) {
      // A receipt inspected on the card must still finish its paused round.
      if (pendingDecision(key)) cameBack(key, {unsure: state.uncertain});
      return;
    }
    const to = contactOf(state, agent, href);
    focusFailedItem(origTab, key, failedText(state, to.name), to.href, to.name, {unsure: state.uncertain});
  }

  // `asking`: the card still asks, so what was picked stays picked. Only drop pins that were actually sent (C24).
  function clearAnswer(asking = false, dropSentPins = null) {
    if (!asking || !choices.length) H.cardChoices.delete(deliveryKey);
    if (dropSentPins) dropSentPins();
    if (state.taken) {
      messageDrafts.delete(pinsKey);
      const box = H.pendingSends.get(pinsKey);
      if (box) H.clearAcceptedSend(pinsKey, box);
      state.taken = false;
    }
  }

  async function finalizeAcceptedTask(req, result, checkedRound = null) {
    const {to} = req;   // not `agent`: the task can be with another one by now
    const tid = topicIdFor(it);
    noteSentTo(to, req.target);
    if (H.sentAvailable()) {
      void recordSent({
        id: req.id, name: to.name, target: sentTarget(req.target, to), text: req.text,
        status: sentStatus(result), context: 'Map · Task reply', subject: req.subject, attached: req.attached,
        attachments: req.attachments,
      });
    }
    const msg = acceptedText(result, to.name, to.host);
    if (!app.ui.obfuscate && !state.obfuscated) noteTalk(it, req, result, req.record.kind, req.task.hash);
    if (isSavedNotStarted(result)) {
      // Keep draft/attachment recoverable when saved without start (A10).
      H.pendingSends.delete(deliveryKey);
      Object.assign(state, {request: null, target: null, busy: false, uncertain: false});
      warnNotStarted(deliveryKey, state, msg, to);
      state.render?.({resetDraft: false});
      refreshAfterReply();
      setTimeout(refresh, 400);
      return;
    }
    state.busy = false;
    state.request = null;
    state.marking = true;
    state.notice = app.ui.obfuscate ? '' : msg;
    const origCardSnap = it;
    const failed = result.settled === false;
    const live = currentItem(key);
    const moved = live && reassigned(live, to);
    if (failed) {
      // A09: accepted by host but server outcome write failed; stay on this topic with explicit warning.
      recordSyncErrors.set(tid, {key, message: msg + '; not marked answered', to});
      localFollowed.set(tid, {followedAt: Math.floor(Date.now() / 1000), answerSummary: req.record.mark.summary, originalCard: origCardSnap});
    } else if (!moved) {
      handedToAgent(it, req, result, origCardSnap);
    }
    clearAnswer(failed, req.dropPins);
    needsReviewMap.delete(tid);
    state.uncertain = false;
    state.marking = false;
    H.pendingSends.delete(deliveryKey);
    if (!app.ui.obfuscate) {
      recordActivityHistory({
        key, kind: 'task', title: req.subject, outcome: req.record.mark.summary,
        agentId: to.id, agentEnv: to.env, agentName: to.name, agentAbbr: to.abbr, agentCliClass: to.cliClass,
        projectName: to.projectName,
      });
      const told = arrived(key, msg, {reopen: !failed, open: failed, checkedRound});
      if (!told || failed || moved || result.recorded === false) {
        showFocusToast(msg);
        if (failed || moved || result.recorded === false || isReadOnlyKey(key)) {
          flash(failed ? msg + '; not marked answered' : msg,
            to.href ? {label: 'Open ' + to.name + ' ↗', href: to.href} : null, 15000, {sensitive: true});
        }
      }
    }
    state.render?.({resetDraft: true});
    refreshAfterReply();
    setTimeout(refresh, 400);
  }

  async function runSend({kind, choiceKey = '', text, summary, words, said, body, attrs = {}}) {
    const box = messageAlong(), image = box?.image, tid = topicIdFor(it);
    const stillAddressed = () => {
      const live = currentItem(key);
      return sameTarget(agent) && live?.agentId === agent.id && live.content_hash === it.content_hash &&
        !isReadOnlyItem(live) && !isDismissedForFocus(live) && !isResolvedForFocus(live);
    };
    if (INBOX_IN_CHAT) {
      if (!detail.isConnected || !detail.getClientRects().length) return;
      if (!stillAddressed()) {
        showFocusToast('Item changed');
        if (message?.box.contains(document.activeElement)) detail.focus({preventScroll: true});   // as a message does
        redraw();
        return;
      }
    }
    if (inFlight(state) || state.uncertain || box?.preparing || messageBusy() || !it.content_hash || (kind === 'choice' && !choiceKey) || (!text && !image) || tooLong(body !== undefined ? body : text, attrs) ||
        !H.sendEnabled(agent)) return;
    // Draft & revision safety (C19/C20): if the card changed under a draft, show Review change instead of sending blindly.
    if (box?.words && wordsFor.get(pinsKey) && wordsFor.get(pinsKey) !== it.content_hash && !(said.kind !== 'answer' && said.choice && ownPick())) {
      needsReviewMap.set(tid, {hash: it.content_hash});
      redraw();
      return;
    }
    const dropPins = notes.take();
    state.taken = !!(box?.words || image);
    if (state.taken) answeredInWords.set(pinsKey, it.content_hash);
    if (state.taken && box.state) H.forgetOutcome(pinsKey, box.state);
    const warned = H.stoppedShown(stopped), to = state.to = recipient(agent, it, href);
    if (sel) H.cardChoices.set(deliveryKey, sel.key);
    state.obfuscated = false;
    state.busy = true;
    H.pendingSends.set(deliveryKey, state);
    syncFooterState();
    decided(it, {label: kind === 'choice' ? sel.label : said.action, words: box?.words, picture: kind === 'choice' ? sel.image?.url : '', check: checkAnswer});

    await reopening.get(key);
    if (!INBOX_IN_CHAT || !state.obfuscated) await H.resolveForSend(state, agent, warned);
    if (INBOX_IN_CHAT && (state.obfuscated || !stillAddressed() || (state.target && !H.targetFits(state, agent)))) {
      state.busy = state.taken = false;
      state.target = null;
      answeredInWords.delete(pinsKey);
      H.releasePending(deliveryKey, state);
      if (!app.ui.obfuscate) {
        if (!state.obfuscated && !cameBack(key, {text: 'Item changed'})) showFocusToast('Item changed');
        refreshAfterReply();
      }
      return;
    }
    if (!state.target || !H.sendEnabled(agent) || (image && box.state.attachments !== image)) {
      state.busy = false;
      if (!(state.failed || H.isStopped(state, agent)) || app.ui.obfuscate || state.obfuscated) H.releasePending(deliveryKey, state);
      state.render?.();
      reportFailure();
      showStopped(state, agent, origTab, key, href);
      return;
    }

    const task = {source: it.source, id: it.id, hash: it.content_hash};
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target, task, dropPins,
      name: agent.name, subject: it.title, text, tagged: true, ...attachmentMarks(image), allowResume: warned, to,
      record: cardRecord(it, agent, said.kind, words, {...said, stakes: it.stakes,
        mark: {kind, choice: choiceKey, summary: replySummary(summary) || 'Replied'}}),
    };

    if (await H.submitDelivery(deliveryKey, state, wireFor(body !== undefined ? body : text, attrs), res => finalizeAcceptedTask(state.request, res), key, image)) {
      showStopped(state, agent, origTab, key, href);
    } else reportFailure();
  }

  // What the message field holds goes along with an answer, unless it was sent, or perhaps sent, as a message.
  const messageBusy = () => !!H.pendingSends.get(pinsKey)?.busy;
  const messageAlong = () => message && !hasActiveDelivery(pinsKey) ? unsentMessage(pinsKey) : null;

  // The answer as his words alone. Where nothing else can be the answer, they need no name. The agent is also told which
  // option he had picked himself.
  function buildAnswer() {
    const box = messageAlong(), said = box?.words || '', pins = notes.text();
    const picked = ownPick() ? sel : null;
    const multiple = box?.image?.length > 1, filename = box?.image?.[0].name;
    const beside = picked ? `\n\nOption selected on the card: ${picked.key} - ${picked.label}. ${said ? 'The words above are' : multiple ? 'The attachments are' : filename ? 'The attached file is' : 'The screenshot is'} the answer.` : '';
    const attrs = {};
    if (!isPlain) attrs.answer = 'true';
    if (picked) attrs.choice = `${picked.key} - ${picked.label}`;
    return {
      kind: 'reply', choiceKey: '', text: said || box?.image ? ((isPlain ? '' : 'Answer: ') + said).trim() + pins + beside : '',
      body: said + pins, attrs,
      summary: said || (multiple ? 'Attachments' : filename || 'Screenshot'), words: (said + pins).trim(), said: {kind: 'answer', choice: picked?.key || ''},
    };
  }

  // The answer as an option, or as one of the card's own buttons. What he wrote goes along as the note.
  function buildPayload(actionLabel = null) {
    const note = messageAlong()?.words || '', pins = notes.text(), words = (note + pins).trim();
    const along = (note ? `\nNote: ${note}` : '') + pins, choiceLabel = sel ? `${sel.key} - ${sel.label}` : '';
    const choice = sel ? `Choice: ${choiceLabel}` : '', body = note + pins;
    if (actionLabel != null) {
      // agents_map.py requires choice: '' whenever kind === 'reply'.
      const attrs = {action: actionLabel};
      if (choiceLabel) attrs.choice = choiceLabel;
      return {
        kind: 'reply',
        choiceKey: '',
        text: `Action: ${actionLabel}${choice && '\n' + choice}` + along,
        body, attrs,
        summary: actionLabel + (sel ? ` (${sel.key})` : '') + (note ? ` - ${note}` : ''),
        words, said: {kind: 'action', action: actionLabel, choice: sel?.key || ''},
      };
    }
    if (!sel) return {kind: 'choice', choiceKey: '', text: '', body: '', attrs: {}, summary: ''};
    return {
      kind: 'choice',
      choiceKey: sel.key,
      text: choice + along,
      body, attrs: {choice: choiceLabel},
      summary: `Choice ${sel.key}: ${sel.label}` + (note ? ` - ${note}` : ''),
      words, said: {kind: 'choice', choice: sel.key},
    };
  }

  async function checkAnswer() {
    if (!H.sendEnabled(agent) || state.busy || !H.canCheck(state) || !state.request) return;
    const checkedRound = detail.isConnected && fs.next?.key === key ? fs.next : null;
    await H.checkDelivery(deliveryKey, state,
      res => finalizeAcceptedTask(state.request, res, checkedRound), 'Delivery uncertain');
    reportFailure();
  }
  const answerOnEnter = () => runSend(isPlain ? buildAnswer() : buildPayload());
  return {runSend, buildAnswer, buildPayload, answerOnEnter, checkAnswer, messageAlong, messageBusy, tooLong, detach};
}

function renderTaskDetail(it, ancestors = [], previous = null, slot = null) {
  if (it.tier === 'team') it = {...it, choices: []};   // left over from a decision that is now being carried out
  const popover = slot?.root || $('popover'), redraw = slot?.redraw || renderFocusStage;
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const readOnly = isReadOnlyItem(it) || !!it.gone;
  const editable = !readOnly && H.sendEnabled(agent);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  const deliveryKey = cardKey('task', it);
  const state = H.pendingSends.get(deliveryKey) || {keepFailed: true};
  // An unsent answer waits for the task to ask again. What he has written or pinned is part of it.
  const pinsKey = it.gone?.message || messageKey(it);
  const syncRevision = () => H.syncCardRevision(it, deliveryKey, state, hasPins(pinsKey) || (!hasActiveDelivery(pinsKey) && wrote(pinsKey)));
  if (!readOnly) syncRevision();

  const detail = el('div', 'fs-detail fs-card' + (it.snoozedUntil ? ' snoozed' : ''));
  detail.dataset.topicId = topicIdFor(it);
  detail.dataset.itemKey = key;
  detail.dataset.stakes = it.stakes || '';
  detail.tabIndex = -1;
  const imminent = it.now_bucket === 1 && Number.isFinite(it.dueAt);
  const urgent = it.tier === 'now' && !it.snoozedUntil && (it.overdue || it.priority === 'high' || imminent);
  detail.classList.toggle('urgent', urgent);

  // Scroll body
  const scroll = el('div', 'fs-scroll');
  if (ancestors.length) {
    const parent = ancestors[ancestors.length - 1];
    const backBtn = el('button', 'fs-parent-back', '↑ Back to ' + parent.title);
    backBtn.type = 'button';
    backBtn.dataset.fsCtrl = 'back-parent';
    backBtn.addEventListener('click', () => selectEntry(itemKey(parent), {resetDetailScroll: true}));
    scroll.appendChild(backBtn);
  }

  scroll.appendChild(renderCardTop(it, {slot, facts: it.gone ? [fact(it.gone.state, 'reason-chip')] : taskFacts(it), tools: [copyTool(it), roadmapTool(it), pageTool(it)],
    beside: renderVersionSwitch(it, key, () => redraw())}));

  const choices = it.choices || [];
  const actions = it.actions || [];
  // Once he has written about this version of the card, the recommended option is no longer picked for him.
  const written = () => wrote(pinsKey) || it.reply?.kind === 'ask' || answeredInWords.get(pinsKey) === it.content_hash ||
    wroteAbout(agent, key, it.content_hash);
  const recommended = choices.find(c => c.recommended) || null;
  const selectedChoice = () => H.cardChoices.has(deliveryKey) ? choices.find(c => c.key === H.cardChoices.get(deliveryKey)) || null
    : written() || fs.next?.touched.has(key) ? null : recommended;
  // An option that he picked himself is the answer, and what he wrote goes along with it.
  const ownPick = () => H.cardChoices.has(deliveryKey) && !!selectedChoice();
  // The card changed under an unsent answer, and no option has been picked since.
  const changed = () => H.cardChoices.get(deliveryKey) === '';
  const locked = inFlight(state);
  const renderedLocked = locked;
  const pinsLocked = () => inFlight(state) || !!message?.locked() || !!it.gone;
  function syncPins() {
    const held = pinsLocked();
    for (const field of detail.querySelectorAll('.rc-pin-in')) field.readOnly = held;
    for (const button of detail.querySelectorAll('.rc-pin-btn, .rc-pin-del')) button.disabled = held;
  }

  const tidTask = topicIdFor(it);
  const needsCardReview = () => !readOnly && (needsReviewMap.has(tidTask) || (wrote(pinsKey) && wordsFor.get(pinsKey) && wordsFor.get(pinsKey) !== it.content_hash));

  function clearFailed() {
    H.forgetOutcome(deliveryKey, state);
    syncRevision();
    if (!choices.length) H.cardChoices.delete(deliveryKey);   // with nothing to pick, an edit is the review
  }
  function pick(choiceKey) {
    clearFailed();
    needsReviewMap.delete(tidTask);
    if (it.content_hash) wordsFor.set(pinsKey, it.content_hash);
    H.cardChoices.set(deliveryKey, choiceKey);
    redraw();
  }

  // Whose picture is in view. It stays, with the notes pinned to it, when writing takes the pick away.
  const shown = selectedChoice() || (changed() ? null : recommended);
  // Where no option can be picked none looks picked, except in an answer that was sent, or perhaps sent.
  const choiceActive = editable || locked || state.uncertain;

  renderQuestionBody(scroll, it, key, shown, {
    editable, selectedKey: choiceActive ? selectedChoice()?.key : null, locked, onSelect: pick,
  }, {
    locked: pinsLocked,
    onPinEdit: () => {
      if (!inFlight(state)) clearFailed();
      syncFooterState();
      message?.edited();
    },
    onPinChange: opts => {
      redraw();
      if (opts?.reveal) popover.querySelector('.rc-hero-box')?.scrollIntoView({block: 'nearest'});
      if (opts?.focusPin != null) {
        const pin = popover.querySelector(`.rc-pin-in[data-pin-index="${opts.focusPin}"]`);
        pin?.focus({preventScroll: true});
        if (INBOX_IN_CHAT) pin?.scrollIntoView({block: 'nearest'});
      }
    },
  });
  if (!app.ui.obfuscate && previous && previous.hash !== it.content_hash && !fs.next && !it.gone) {
    scroll.appendChild(renderDecision(previous, savedQuestion(key, previous), true, slot));
  }

  // Recursive nested serves: sub-tasks
  const activeNested = activeChildrenOf(it);
  if (activeNested.length) {
    const nestWrap = el('div', 'fs-nested');
    nestWrap.appendChild(el('div', 'fs-nested-head', `Serves (${activeNested.length})`));
    nestWrap.appendChild(renderNestedTree(activeNested, 0, slot));
    scroll.appendChild(nestWrap);
  }

  detail.appendChild(scroll);

  // Sticky Footer
  const foot = el('div', 'fs-foot');
  const snoozeSlot = el('div', 'fs-snooze-slot');

  const sel = selectedChoice();
  // The message field can hold the first words or no more: then another option is picked, or none. A redraw replaces the
  // field, so it waits for the end of an accent or a character that is still being composed.
  let composing = false;
  function messageChanged() {
    syncFooterState();
    if (detail.isConnected && !composing && selectedChoice() !== sel) redraw();
  }

  // Delivery status row (error, uncertain, check status, open link)
  const status = el('div', 'card-send-status');
  const notice = el('span');
  notice.setAttribute('role', 'status');
  const checkBtn = el('button', '', 'Check status');
  checkBtn.type = 'button';
  checkBtn.dataset.tierControl = 'check:' + key;
  const failOpen = href ? H.taskLink(href, 'Open ' + agent.name + ' ↗') : null;
  status.append(notice, checkBtn);
  if (failOpen) status.appendChild(failOpen);
  const stopped = H.stoppedNote();
  const origTab = it.tier === 'now' ? 'now' : 'backlog';
  // One field, and below it one row: what files the card away on the left, what is sent on the right.
  const actionsRow = el('div', 'fs-foot-actions'), footLeft = el('div', 'fs-foot-left'), footRight = el('div', 'fs-foot-right');
  actionsRow.append(footLeft, footRight);
  const answers = editable && !app.ui.obfuscate, isPlain = !choices.length && !actions.length;
  const enterAnswers = answers && answersOnEnter(it);
  const notes = pinnedNotes(it, activeHeroImage(it, key, shown));
  const message = H.sendEnabled(agent) && !it.gone ? renderMessageBox(it, {
    agent, href, tab: origTab, pins: notes, slot,
    change: messageChanged, held: () => (!!state.taken && inFlight(state)) || needsCardReview(), spent: () => !!state.taken && !!state.uncertain,
    // An uncertain answer without words of his stays: these are not part of it.
    edit: () => { if (!state.uncertain || state.taken) clearFailed(); },
    row: actionsRow,
    onEnter: enterAnswers ? () => {
      if (!primaryBtn.hidden && !primaryBtn.disabled) answerOnEnter();
    } : null,
  }) : null;
  if (message) footRight.appendChild(message.send);
  message?.box.addEventListener('compositionstart', () => { composing = true; });
  message?.box.addEventListener('compositionend', () => { composing = false; messageChanged(); });
  if (!readOnly) foot.append(stopped, status);   // also what became of an answer whose owner has closed since

  let dismissBtn = null;
  if (!app.ui.obfuscate) {
    const canDismiss = !readOnly && (it.tier === 'now' || it.tier === 'later') && it.role !== 'acknowledgment' && !it.question && !it.bridge && !!it.content_hash && canEdit();
    if (canDismiss) {
      dismissBtn = el('button', 'fs-quiet-btn fs-dismiss-btn', 'Dismiss');
      dismissBtn.type = 'button';
      dismissBtn.dataset.tierControl = 'dismiss:' + key;
      dismissBtn.addEventListener('click', () => void dismissTask(it, {reselectOnUndo: !slot}));
      footLeft.prepend(dismissBtn);
    }
    if (it.attention && canEdit()) {
      if (it.snoozedUntil) {
        footLeft.prepend(H.snoozeBadge(it));
      } else {
        const snBtn = el('button', 'fs-quiet-btn snooze-btn', 'Snooze ▾');
        snBtn.type = 'button';
        snBtn.setAttribute('aria-label', 'Snooze');
        snBtn.setAttribute('aria-expanded', 'false');
        snBtn.dataset.tierControl = 'snooze:' + key;
        snBtn.addEventListener('click', () => {
          const open = H.getSnoozePicker()?.trigger === snBtn;
          H.closeSnoozePicker(false);
          if (!open && canEdit()) {
            const curTid = topicIdFor(it);
            const nextKey = !fs.next && fs.selectedTopicId === curTid ? nextAfterSnooze(curTid) : null;
            const wasOpen = viewingTopic(curTid);
            H.openSnoozePicker(snBtn, it, snoozeSlot, () => snoozeFinished({
              topicId: curTid, title: it.title, section: 'now', key,
            }, {wasOpen, nextKey}));
          }
        });
        footLeft.prepend(snBtn, snoozeSlot);
      }
    }
  }

  const {runSend, buildAnswer, buildPayload, answerOnEnter, checkAnswer, messageAlong, messageBusy, tooLong, detach} =
    taskAnswers(it, {detail, message, state, status, stopped, sel, notes, syncFooterState, render: renderAnswer, redraw});
  if (slot && message) {
    const detachMessage = message.detach;
    message.detach = () => { detachMessage(); detach(); };
  }

  // His last message can become the answer, as long as he wrote it about the card as it is and nothing newer waits in the field.
  const usable = said => answers && !fs.next && said.kind === 'discussion' && said.hash === it.content_hash && !!said.text.trim() &&
    !['sending', 'uncertain'].includes(said.status) && !ownPick() && !wrote(pinsKey) && !hasPins(pinsKey) && !hasActiveDelivery(pinsKey) &&
    !inFlight(state) && !state.uncertain;
  const talk = cardTalk(it, agent, {
    canAnswer: usable,
    answer: ({text}) => runSend({kind: 'reply', choiceKey: '', text: (isPlain ? '' : 'Answer: ') + text.trim(),
      body: text.trim(), attrs: isPlain ? {} : {answer: 'true'}, summary: text.trim(), words: text.trim(), said: {kind: 'answer'}}),
  }, slot);
  if (talk) scroll.appendChild(talk);

  const answerButton = (label, control, run) => {
    const button = el('button', 'btn-send fs-pri-btn' + (it.stakes === 'high' ? ' danger' : ''), label);
    button.type = 'button';
    button.dataset.tierControl = control + ':' + key;
    button.addEventListener('click', run);
    footRight.appendChild(button);
    return button;
  };
  // primaryBtn answers with an option, with the card's first button, or on a plain card with his words. answerBtn: with his words.
  let primaryBtn = null, answerBtn = null;
  const secondaryActionBtns = [];

  if (answers) {
    for (const label of actions.slice(1)) {
      const b = el('button', 'fs-sec-btn', label);
      b.type = 'button';
      b.dataset.action = label;
      b.addEventListener('click', () => runSend(buildPayload(label)));
      secondaryActionBtns.push(b);
      footRight.appendChild(b);
    }
    if (isPlain) primaryBtn = answerButton('Answer ↵', 'send', () => runSend(buildAnswer()));
    else {
      const pictureName = INBOX_IN_CHAT && isVisualGrid(it) && sel?.image?.url && sel.label ? ` · ${sel.label}` : '';
      primaryBtn = actions.length ? answerButton(actions[0], 'send', () => runSend(buildPayload(actions[0])))
        : answerButton(sel ? `Go with ${sel.key}${pictureName}${enterAnswers ? ' ↵' : ''}` : '', 'send', () => runSend(buildPayload()));
      if (actions.length) primaryBtn.dataset.action = actions[0];
      answerBtn = answerButton('Send as my answer', 'answer', () => runSend(buildAnswer()));
    }
  }

  const primaryLabel = primaryBtn?.textContent;

  checkBtn.addEventListener('click', checkAnswer);

  function syncFooterState() {
    const isLocked = inFlight(state);
    const payload = isPlain ? buildAnswer() : buildPayload(actions[0]);
    const over = tooLong(payload.body, payload.attrs);
    const unsent = unsentMessage(pinsKey), reviewPending = needsCardReview();
    const waits = isLocked || reviewPending || unsent.preparing || messageBusy() || !it.content_hash;
    syncPins();
    checkBtn.hidden = !H.canCheck(state) || !!state.marking;
    checkBtn.disabled = !!(state.busy || state.marking);
    if (failOpen) syncFailOpen(failOpen, state.failed || (state.uncertain && !state.marking), state, agent, href);
    const resumes = H.syncStopped(stopped, state, primaryBtn && !state.marking ? agent : null);
    const said = [...new Set([state.notice, editable && changed() && !isLocked ? taskStaleNotice : ''])].filter(Boolean).join(' · ');
    notice.textContent = over ? 'Over 8192 bytes' : noticeText(said, app.ui.obfuscate);
    status.hidden = !notice.textContent && checkBtn.hidden && (!failOpen || failOpen.hidden);
    // The card shows another answer than this would send, or it has changed and no option is picked since.
    const outdated = selectedChoice() !== sel, unchosen = actions.length > 0 && choices.length > 0 && changed();
    if (primaryBtn) {
      primaryBtn.textContent = resumes ? resumeLabel(primaryLabel) : primaryLabel;
      primaryBtn.hidden = !!state.uncertain || (!isPlain && !actions.length && !selectedChoice());
      primaryBtn.disabled = waits || outdated || unchosen || over || (!payload.text && !(isPlain && messageAlong()?.image));
    }
    if (answerBtn) {
      const {text, body, attrs} = buildAnswer();
      answerBtn.textContent = resumes ? resumeLabel('Send as my answer') : 'Send as my answer';
      answerBtn.hidden = !!state.uncertain || !!unsent.state?.uncertain || !wrote(pinsKey);
      answerBtn.disabled = waits || hasActiveDelivery(pinsKey) || (!text && !unsent.image) || tooLong(body, attrs);
      // One solid button at a time: the option he picked, or else his words.
      const byWords = !answerBtn.hidden && !ownPick();
      for (const [button, solid] of [[primaryBtn, !byWords], [answerBtn, byWords]]) {
        button.classList.toggle('fs-pri-btn', solid);
        button.classList.toggle('fs-sec-btn', !solid);
      }
    }
    if (fs.next) syncNextButtons(detail);
    for (const b of secondaryActionBtns) {
      b.textContent = resumes ? resumeLabel(b.dataset.action) : b.dataset.action;
      b.hidden = !!state.uncertain;
      b.disabled = waits || outdated || unchosen || over;
    }
    if (dismissBtn) {
      dismissBtn.disabled = !canEdit() || !it.content_hash || isLocked || hasActiveDelivery(pinsKey) || messageBusy() || serverHasSendingDelivery(key) || isOptimisticallyDismissed(it);
    }
    if (slot) slot.mount.current?.tools();
    else syncTalkTools();
  }

  function renderAnswer() {
    if (!detail.isConnected || readOnly) return;
    const nextLocked = inFlight(state);
    const hashChanged = !nextLocked && H.cardHashes.has(deliveryKey) && H.cardHashes.get(deliveryKey) !== it.content_hash;
    if (!hashChanged && nextLocked === renderedLocked) return syncFooterState();
    const activeEl = document.activeElement;
    if (hashChanged && detail.contains(activeEl) && activeEl.matches('.card-note-in, .rc-pin-in')) {
      detail.focus({preventScroll: true});
    }
    redraw();
  }
  syncFooterState();
  message?.sync();

  if (it.gone) {
    detail.dataset.gone = 'true';
    foot.replaceChildren(...keptWords(it.gone, {topicId: topicIdFor(it), cardKey: key, title: it.title, card: it}));
    if (foot.hasChildNodes()) detail.appendChild(foot);
    return detail;
  }
  if (needsCardReview()) {
    const revBar = el('div', 'fs-inline-alert warn');
    revBar.setAttribute('role', 'status');
    revBar.appendChild(el('span', '', 'Changed'));
    const reviewBtn = el('button', 'fs-sec-btn', 'Review change');
    reviewBtn.type = 'button';
    reviewBtn.dataset.noGuard = 'true';
    reviewBtn.addEventListener('click', () => {
      needsReviewMap.delete(tidTask);
      wordsFor.set(pinsKey, it.content_hash);
      H.cardChoices.set(deliveryKey, '');
      H.cardHashes.set(deliveryKey, it.content_hash);
      redraw();
    });
    revBar.appendChild(reviewBtn);
    foot.prepend(revBar);
  }
  if (message) foot.appendChild(message.box);
  else if (footLeft.hasChildNodes() || footRight.hasChildNodes()) foot.appendChild(actionsRow);
  if (!readOnly || foot.contains(actionsRow) || message) detail.appendChild(foot);
  return detail;
}

/* ---------- Focus Stage: what an agent asks through the map itself ---------- */
function askCard(it, className) {
  const agent = app.model.allById.get(it.agentId);
  const detail = el('div', 'fs-detail fs-card ' + className);
  detail.dataset.topicId = topicIdFor(it);
  detail.dataset.itemKey = itemKey(it);
  detail.tabIndex = -1;
  const scroll = detail.appendChild(el('div', 'fs-scroll'));
  scroll.appendChild(renderCardTop(it, {tools: [roadmapTool(it)]}));
  return {detail, scroll, agent};
}

function sameBridge(it) {
  const live = currentItem(itemKey(it));
  return live?.bridge && live.agentId === it.agentId && live.bridgeTo === it.bridgeTo &&
    live.recordAt === it.recordAt && live.summary === it.summary && live.bridgeEnv === it.bridgeEnv;
}

const answeringBridges = new Set();   // ids of the requests whose answer is under way
const bridgeErrors = new Map();   // id -> why its last answer changed nothing
async function answerBridge(it, op) {
  if (app.ui.obfuscate || answeringBridges.has(it.id)) return;
  answeringBridges.add(it.id);
  bridgeErrors.delete(it.id);
  const inView = decided(it, {label: it.title, text: op === 'approve' ? 'Allowing…' : 'Denying…'});
  if (!inView) renderFocusStage();
  let notice = 'Denied';
  try {
    const {receipt} = await changeBridges(op, {id: it.id});
    if (op === 'approve') notice = ['Allowed', bridgeOutcomes[receipt?.status]].filter(Boolean).join(' · ');
  } catch (error) { bridgeErrors.set(it.id, notice = 'Not changed: ' + error.message); }
  const failed = bridgeErrors.has(it.id), say = () => isFocusStageOpen() ? showFocusToast(notice) : flash(notice, null, null, {sensitive: true});
  if (failed ? !inView : !arrived(itemKey(it), notice)) say();
  await refreshAfterChange();
  answeringBridges.delete(it.id);
  if (failed && inView && !cameBack(itemKey(it), {text: 'Not changed'})) say();
  refreshAfterReply();
}

// The first message of a pair that has no bridge yet.
function renderBridgeDetail(it) {
  const {detail, scroll, agent} = askCard(it, 'fs-bridge');
  if (app.ui.obfuscate) return detail;
  if (INBOX_IN_CHAT) {
    detail.bridge = it;
    const to = app.model.allById.get(it.bridgeTo);
    if (!sameBridge(it) || !agent || !to) return detail;
    scroll.appendChild(el('div', 'fs-sub', `${agent.name} → ${to.name}`));
  }
  if (it.summary) scroll.appendChild(el('div', 'fs-thread-card')).appendChild(el('div', 'fs-thread-sub', it.summary));
  const foot = detail.appendChild(el('div', 'fs-foot'));
  if (fs.next && bridgeErrors.has(it.id)) foot.appendChild(el('div', 'card-send-status bad', bridgeErrors.get(it.id)));
  const actions = foot.appendChild(el('div', 'fs-foot-actions'));
  actions.appendChild(el('div', 'fs-foot-left'));
  const right = actions.appendChild(el('div', 'fs-foot-right'));
  for (const [op, label, className] of [['deny', 'Deny', 'fs-sec-btn'], ['approve', 'Allow', 'fs-pri-btn']]) {
    const button = right.appendChild(el('button', className, label));
    button.type = 'button';
    button.disabled = answeringBridges.has(it.id);
    button.dataset.action = op;   // keeps Enter elsewhere on the card from pressing it
    button.dataset.tierControl = 'bridge-' + op + ':' + it.id;
    button.addEventListener('click', () => {
      if (INBOX_IN_CHAT && (!detail.isConnected || !detail.getClientRects().length || !sameBridge(it))) return;
      detail.focus({preventScroll: true});   // the pressed button is about to go
      answerBridge(it, op);
    });
  }
  if (H.sendEnabled(agent)) {
    const message = renderMessageBox(it, {agent, href: agentLink(agent), tab: 'now'});
    foot.appendChild(message.box);
    message.sync();
  }
  const talk = cardTalk(it, agent, {local: true});
  if (talk) scroll.appendChild(talk);
  return detail;
}

function renderQuestionDetail(it) {
  const {detail, scroll, agent} = askCard(it, 'fs-question');
  const tid = topicIdFor(it);
  detail.dataset.topicId = tid;
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  detail.question = fs.question = {
    item: it, ref: it.id, source: it.source, host: agent?.host, interactionId: it.pending_interaction_id || '',
    agentId: it.agentId, env: agent?.env, topicId: tid,
  };
  const {nodes, foot} = renderQuestion(it, {
    openLink: () => href && H.taskLink(href, 'Open in ' + hostName(agent) + ' ↗', 'fs-sec-btn fs-link-btn'),
    // The pressed button is about to go, and a focused field would hold back the redraw.
    settle: () => detail.focus({preventScroll: true}),
    step: stepOf(it.id),
  });
  scroll.append(...nodes);
  detail.appendChild(foot);
  return detail;
}

// Keep question detail in place while submitting or recorded so it transitions smoothly to Backlog (A14/A15).
export function questionCardGone() {
  const bridge = INBOX_IN_CHAT && isFocusStageOpen() && $('popover').querySelector('.fs-bridge')?.bridge;
  if (bridge && !sameBridge(bridge)) return true;
  const card = !fs.next && isFocusStageOpen() && $('popover').querySelector('.fs-question');
  if (!card?.question) return false;
  const st = questionState(card.question.item);
  if (st.phase === 'sending' || st.phase === 'recorded') return false;
  return !questionLive(card.question);
}

const answeredFor = new WeakMap();   // question entry -> whom its answer under way is for, never what it says
onQuestionChange((entry, outcome) => {
  const open = isFocusStageOpen();
  const sameEnv = agent => !!agent && (agent.env || '') === (entry.env || '');
  const tid = topicIdFor({question: true, agentId: entry.agentId, id: entry.ref, pending_interaction_id: entry.interactionId});
  if (entry.phase === 'sending') {
    const agent = app.model.allById.get(entry.agentId);
    if (sameEnv(agent)) answeredFor.set(entry, pressedFor(agent));
  } else if (outcome === 'recorded') {
    noteSentTo(answeredFor.get(entry));
    const agent = app.model.allById.get(entry.agentId);
    const liveTitle = fs.question?.ref === entry.ref ? (fs.question.item?.title || 'Question') : 'Question';
    questionFollows.set(tid, {
      topicId: tid, ref: entry.ref, interactionId: entry.interactionId || '',
      agentId: entry.agentId, env: entry.env || '', host: entry.host || agent?.host || 't3code',
      askingThreadId: entry.askingThreadId || '', askingEnv: entry.askingEnv || entry.env || '',
      title: liveTitle, agentName: agent?.name || '', agentAbbr: agent?.abbr || '', agentCliClass: agent?.cliClass || '',
      projectName: agent?.win ? (groupOf(agent.win.id)?.name || agent.win.name || '') : '',
      recordedAt: Math.floor(Date.now() / 1000),
    });
    localSettled.delete(tid);
    localFollowed.set(tid, {followedAt: Math.floor(Date.now() / 1000)});
    followTopic({topic_id: tid, kind: 'question', agent: entry.agentId, env: entry.env || '', title: liveTitle}).catch(() => {});
    if (open && !fs.next && viewingTopic(tid)) {
      showSectionOf(tid);
      focusHeadingOnNextRender = true;
    }
  }
  const told = open && questionMoved(entry, outcome);
  const shown = open && $('popover').querySelector('.fs-question')?.question?.ref === entry.ref;
  const ended = entry.phase === 'closed' && !entry.reload;
  if (outcome && entry.notice && !app.ui.obfuscate) {
    if (outcome === 'recorded') {
      if (open && !told) showFocusToast(entry.notice);
      else if (!open) flash(entry.notice, null, 15000, {sensitive: true});
    } else if ((!shown && !told) || ended) {
      const agent = app.model.allById.get(entry.agentId), href = sameEnv(agent) ? agentLink(agent) : null;
      flash(entry.notice, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    }
  }
  if (shown || outcome === 'recorded') refreshAfterReply();
});

/* ---------- Focus Stage: Unified Single-Composer FYI Detail Pane (A19–A22) ---------- */
function renderFyiDetail(topic, slot = null) {
  const it = topic.card;
  const tid = topic.topicId;
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const editable = H.sendEnabled(agent) && !it.gone;
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;

  // Migrate any legacy fyi: draft key into unified messageKey(it) once.
  const legacyFyiKey = cardKey('fyi', it);
  const deliveryKey = messageKey(it);
  if (!it.gone && H.composerDrafts.has(legacyFyiKey) && !messageDrafts.has(deliveryKey)) {
    messageDrafts.set(deliveryKey, H.composerDrafts.get(legacyFyiKey));
    H.composerDrafts.delete(legacyFyiKey);
  }

  const detail = el('div', 'fs-detail fs-card ack' + (isFreshAck(it) ? ' ack-unseen' : '') + (isAckPending(key) ? ' acking' : ''));
  detail.dataset.topicId = tid;
  detail.dataset.itemKey = key;
  detail.tabIndex = -1;

  const scroll = el('div', 'fs-scroll'), date = formatRecordDate(it);
  scroll.appendChild(renderCardTop(it, {
    slot, facts: it.gone ? [fact(it.gone.state, 'reason-chip')] : [...(date ? [date] : []), ...itemFacts(it)].map(text => fact(text)),
    tools: [copyTool(it), roadmapTool(it)],
    beside: renderVersionSwitch(it, key, () => slot ? slot.redraw() : renderFocusStage()),
  }));

  if (!app.ui.obfuscate) {
    const body = el('div', 'tier-body fs-body');
    if (it.summary) {
      const p = el('p', 'fs-lead');
      appendLinkedText(p, it.summary);
      body.appendChild(p);
      if (it.sourceUrl) body.appendChild(H.ackSourceLink(it.sourceUrl));
    } else {
      if (it.recordSource || it.sourceUrl) {
        const source = el('p', 'fs-sub', 'Source: ');
        if (it.sourceUrl) {
          source.appendChild(H.ackSourceLink(it.sourceUrl));
          const trailing = it.recordSource.replace(/^\S+/, '').trim();
          if (trailing) appendLinkedText(source, ' ' + trailing);
        } else {
          appendLinkedText(source, it.recordSource);
        }
        body.appendChild(source);
      }
      if (it.next) {
        const nextP = el('p', 'fs-sub');
        appendLinkedText(nextP, 'Next: ' + it.next);
        body.appendChild(nextP);
      }
    }
    if (body.hasChildNodes()) scroll.appendChild(body);
    const banner = renderImpactBanner(it);
    if (banner) scroll.appendChild(banner);
    renderCardEvidence(scroll, it, key, it.choices?.find(choice => choice.recommended), {editable: false});
  }
  const talk = cardTalk(it, agent, {topicId: tid}, slot);
  if (talk) scroll.appendChild(talk);
  detail.appendChild(scroll);

  const foot = el('div', 'fs-foot');
  if (it.gone) {
    detail.dataset.gone = 'true';
    foot.append(...keptWords(it.gone, topic));
    if (foot.hasChildNodes()) detail.appendChild(foot);
    return detail;
  }

  // Split Reply & ack error recovery (A22): send succeeded, Ack failed -> inline Retry Ack without re-sending!
  const ackErr = fyiAckErrors.get(tid);
  let retryBtn = null;
  if (ackErr && !app.ui.obfuscate) {
    const bar = el('div', 'fs-inline-alert warn');
    bar.setAttribute('role', 'status');
    bar.appendChild(el('span', '', 'Reply sent · Ack failed'));
    retryBtn = el('button', 'fs-pri-btn', 'Retry Ack');
    retryBtn.type = 'button';
    retryBtn.dataset.noGuard = 'true';
    retryBtn.dataset.tierControl = 'retry-ack:' + key;
    retryBtn.addEventListener('click', async () => {
      retryBtn.disabled = true;
      fyiAckPending.add(tid);
      const {saved} = await changeAcks([ackErr.ackItem], false, {silent: true});
      fyiAckPending.delete(tid);
      if (saved) {
        fyiAckErrors.delete(tid);
        localFollowed.set(tid, {followedAt: Math.floor(Date.now() / 1000), cardSnapshot: snapshotTopic(topic)});
        if (viewingTopic(tid)) {
          showSectionOf(tid);
        }
        showUndoBanner({
          kind: 'ack', text: 'Replied & acked', subject: it.title, undoLabel: 'Undo Ack',
          undo: () => void changeAcks([ackErr.ackItem], true, {silent: true}),
        });
        renderFocusStage();
      } else syncOpenFyi();
    });
    bar.appendChild(retryBtn);
    foot.appendChild(bar);
  }

  const actionsRow = el('div', 'fs-foot-actions');
  const footLeft = actionsRow.appendChild(el('div', 'fs-foot-left'));
  const footRight = actionsRow.appendChild(el('div', 'fs-foot-right'));

  const replyWire = (body, attrs = {}) => cardMessage(it, {acknowledged: 'true', ...attrs}, body);
  let ackBtn = null;
  let replyAckBtn = null;
  let message = null;

  // Live item + revision validation identical to Discuss (A21).
  function fyiItemChanged() {
    const live = currentItem(key);
    return !live || live.tier !== 'ack' || messageKey(live) !== deliveryKey || live.content_hash !== it.content_hash;
  }

  async function runReplyAndAck() {
    if (!editable || !canEdit() || fyiUnsettled(it) || isAckPending(key)) return;
    if (INBOX_IN_CHAT && (!detail.isConnected || !detail.getClientRects().length || !sameTarget(agent))) return;
    // Reply & ack and Discuss share one editor, including its delivery lock and status.
    const state = message.state;
    const words = (state.draft ?? messageDrafts.get(deliveryKey) ?? '').trim(), image = state.attachments;
    const rawWords = state.draft ?? messageDrafts.get(deliveryKey) ?? '';
    if (state.busy || state.request || state.screenshotPending || (!words && !image)) return;
    if (messageTooLong(replyWire(rawWords), agent?.host, true)) return;
    if (fyiItemChanged()) {
      showFocusToast('Item changed; review before sending');
      refreshAfterReply();
      return;
    }
    const stoppedEl = foot.querySelector('.stopped-note');
    const warned = stoppedEl ? H.stoppedShown(stoppedEl) : false;
    const to = state.to = recipient(agent, it, href);
    const capturedAck = it.content_hash ? {source: it.source, id: it.id, hash: it.content_hash} : null;

    H.forgetOutcome(deliveryKey, state);
    state.busy = true;
    state.obfuscated = false;
    state.draft = rawWords;
    state.keepFailed = true;
    H.pendingSends.set(deliveryKey, state);
    message.sync();
    syncFocusPendingAcks();

    await H.resolveForSend(state, agent, warned);
    const changed = fyiItemChanged() || (INBOX_IN_CHAT && (!sameTarget(agent) || (state.target && !H.targetFits(state, agent))));
    if (changed || !state.target || state.obfuscated || !H.sendEnabled(agent) || state.attachments !== image) {
      state.busy = false;
      if (changed || !(state.failed || H.isStopped(state, agent)) || app.ui.obfuscate || state.obfuscated) H.releasePending(deliveryKey, state);
      if (changed) {
        showFocusToast('Item changed; review before sending');
        refreshAfterReply();
        return;
      }
      showUnsentMessage(state, agent, 'fyi', key, href);
      return;
    }

    const onAccepted = async result => {
      const req = H.clearAcceptedSend(deliveryKey, state);
      noteSentTo(req.to, req.target);
      messageDrafts.delete(deliveryKey);
      if (H.sentAvailable()) {
        void recordSent({
          id: req.id, name: req.to.name, target: sentTarget(req.target, req.to), text: req.text,
          status: sentStatus(result), context: 'Map · FYI reply', subject: req.subject, attached: req.attached,
          attachments: req.attachments,
        });
      }
      state.busy = false;
      const msg = acceptedText(result, req.to.name, req.to.host);
      if (!app.ui.obfuscate && !state.obfuscated) noteTalk(it, req, result, 'acknowledgment', it.content_hash);
      if (isSavedNotStarted(result)) {
        warnNotStarted(deliveryKey, state, msg, req.to);
        state.render?.({resetDraft: true});
        refreshAfterReply();
        setTimeout(refresh, 400);
        return;
      }
      // A late receipt belongs to the original agent. Never acknowledge the revised or reassigned FYI.
      const live = currentItem(key);
      if (!live || live.tier !== 'ack' || live.content_hash !== it.content_hash || reassigned(live, req.to)) {
        if (!app.ui.obfuscate && !state.obfuscated) {
          showFocusToast(msg);
          flash(msg, req.to.href ? {label: 'Open ' + req.to.name + ' ↗', href: req.to.href} : null, 15000, {sensitive: true});
        }
        state.render?.({resetDraft: true});
        refreshAfterReply();
        return;
      }
      // Keep conversation on screen in Backlog; execute Ack as an explicit separate step (A21/A22)!
      localSettled.delete(tid);
      localFollowed.set(tid, {followedAt: Math.floor(Date.now() / 1000), cardSnapshot: snapshotTopic(topic),
        agentId: req.to.id, agentEnv: req.to.env || '', status: sentStatus(result)});
      followTopic({topic_id: tid, card_key: key, title: req.subject, agent: req.to.id, env: req.to.env, project: req.to.projectName, kind: 'fyi'}).catch(() => {});
      broadcastInbox({type: 'follow', topicId: tid});
      state.render?.({resetDraft: true});

      if (req.ackItem) {
        fyiAckPending.add(tid);
        syncFocusPendingAcks();
        const {saved, failed} = await changeAcks([req.ackItem], false, {silent: true});
        fyiAckPending.delete(tid);
        if (failed || !saved) {
          // Never drop the card when Ack fails; expose inline Retry Ack.
          fyiAckErrors.set(tid, {ackItem: req.ackItem, message: msg, to: req.to, key});
          refreshAfterReply();
          return;
        }
        fyiAckErrors.delete(tid);
        if (viewingTopic(tid)) {
          showSectionOf(tid);
          focusHeadingOnNextRender = true;
        }
        if (!app.ui.obfuscate) {
          recordActivityHistory({
            key, kind: 'fyi', title: req.subject, outcome: 'Replied & acknowledged',
            agentId: req.to.id, agentEnv: req.to.env, agentName: req.to.name, agentAbbr: req.to.abbr,
            agentCliClass: req.to.cliClass, projectName: req.to.projectName,
          });
          showUndoBanner({
            kind: 'ack', text: 'Replied & acked', subject: it.title, undoLabel: 'Undo Ack',
            undo: () => void changeAcks([req.ackItem], true, {silent: true}),
          });
        }
      }
      refreshAfterReply();
      setTimeout(refresh, 400);
    };

    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target,
      name: agent.name, text: rawWords, subject: it.title || it.id || '', tagged: true,
      context: 'Map · FYI reply', ...attachmentMarks(image), allowResume: warned, to,
      ackItem: capturedAck, onAccepted,
      record: cardRecord(it, agent, 'acknowledgment', rawWords),
    };

    if (await H.submitDelivery(deliveryKey, state, replyWire(rawWords), onAccepted, key, image)) {
      showStopped(state, agent, 'fyi', key, href, true);
    }
    syncFocusPendingAcks();
  }

  function syncFyiControls() {
    const unsent = unsentMessage(deliveryKey);
    const hasDraft = Boolean(unsent.words || unsent.image || unsent.preparing);
    const state = H.pendingSends.get(deliveryKey);
    const unsettled = fyiUnsettled(it);
    const over = messageTooLong(replyWire(state?.draft || messageDrafts.get(deliveryKey) || ''), agent?.host, true);
    // Empty field -> Ack; typing reveals Discuss ↵ and Reply & ack in the same row!
    if (message?.send) message.send.hidden = !hasDraft || !!state?.uncertain;
    if (retryBtn) retryBtn.disabled = fyiAckPending.has(tid) || isAckPending(key);
    if (replyAckBtn) {
      replyAckBtn.hidden = !hasDraft || !!state?.uncertain;
      replyAckBtn.disabled = unsettled || isAckPending(key) || !!unsent.preparing || over || (!unsent.words && !unsent.image);
      const stoppedNote = foot.querySelector('.stopped-note');
      replyAckBtn.textContent = stoppedNote && !stoppedNote.hidden ? 'Reply, ack & resume' : 'Reply & ack';
    }
    if (ackBtn) {
      ackBtn.hidden = hasDraft;
      ackBtn.disabled = unsettled || hasDraft || isAckPending(key);
    }
    refreshRowActions(tid, topic);
  }

  if (editable) {
    message = renderMessageBox(it, {
      agent, href, tab: 'fyi', row: actionsRow, slot,
      change: () => syncFyiControls(),
      held: () => fyiAckPending.has(tid) || isAckPending(key),
    });
    footRight.appendChild(message.send);
    if (canEdit() && it.content_hash) {
      replyAckBtn = el('button', 'fs-pri-btn', 'Reply & ack');
      replyAckBtn.type = 'button';
      replyAckBtn.dataset.tierControl = 'fyi-reply-ack:' + key;
      replyAckBtn.addEventListener('click', runReplyAndAck);
      footRight.appendChild(replyAckBtn);
    }
  }

  const singlePayload = ackPayload([it]);
  if (canEdit() && singlePayload.length) {
    ackBtn = el('button', 'ack-one fs-pri-btn', 'Ack');
    ackBtn.type = 'button';
    ackBtn.dataset.ackKey = key;
    ackBtn.dataset.ackCtrl = 'ack';
    if (isAckPending(key)) ackBtn.setAttribute('aria-disabled', 'true');
    ackBtn.addEventListener('click', () => void ackFyiTopic(topic, {reselectOnUndo: !slot}));
    footRight.appendChild(ackBtn);
  }

  fyiControls.set(detail, syncFyiControls);
  refreshRowActions(tid, topic);
  if (message) {
    foot.appendChild(message.box);
    message.sync();
  } else if (footLeft.hasChildNodes() || footRight.hasChildNodes()) {
    foot.appendChild(actionsRow);
  }
  syncFyiControls();
  detail.appendChild(foot);
  return detail;
}

// Acknowledge one FYI, from its open card or its row. Undo brings it back; a row that was not open keeps the view it had.
async function ackFyiTopic(topic, {reselectOnUndo = true} = {}) {
  const it = topic?.card, tid = topic?.topicId;
  if (!it || !tid || !canEdit() || isAckPending(itemKey(it)) || fyiUnsettled(it) || hasUnsentDraftOrMedia(it)) return false;
  const singlePayload = ackPayload([it]);
  if (!singlePayload.length) return false;
  const key = itemKey(it), agent = app.model.allById.get(it.agentId);
  const liveProj = projectCurrentInbox();
  const fyiList = liveProj.sections.fyi;
  const curIdx = fyiList.findIndex(t => t.topicId === tid);
  const nextTopic = fyiList[curIdx + 1] || fyiList[curIdx - 1] || firstAvailableTopic(liveProj, 'fyi');
  const nextTid = nextTopic && nextTopic.topicId !== tid ? nextTopic.topicId : null;
  const {saved} = await changeAcks(singlePayload, false, {silent: true});
  if (!saved) return false;
  if (viewingTopic(tid)) {
    fs.selectedTopicId = nextTid;
    fs.selectedKey = nextTid ? (cardKeyOfTopic(nextTid) || nextTid) : null;
  }
  if (!app.ui.obfuscate) {
    recordActivityHistory({
      key, kind: 'fyi', title: it.title, outcome: 'Acknowledged',
      agentId: it.agentId, agentEnv: t3Env(agent), agentName: ownerLabel(it), agentAbbr: it.agentAbbr,
      agentCliClass: it.agentCliClass, projectName: it.projectName,
    });
    showUndoBanner({
      kind: 'ack', text: 'Acknowledged', subject: it.title, undoLabel: 'Undo',
      undo: async reselect => {
        const visit = fs.visit;
        await changeAcks(singlePayload, true, {silent: true});
        if (reselect && reselectOnUndo && visit === fs.visit) selectTopic(tid, {resetDetailScroll: true, scrollRow: true});
      },
    });
  }
  renderFocusStage();
  return true;
}

// Scoped group Ack N · Agent: strictly excludes drafts, staged files, pending/failed sends, and collapsed rows (A24/A25).
async function ackFyiBatch(topics, {groupName = '', proj = null} = {}) {
  const eligibleTopics = topics.filter(isFyiTopicEligibleForBatchAck);
  const eligibleItems = eligibleTopics.map(t => t.card);
  const livePayload = ackPayload(eligibleItems);
  if (!livePayload.length) { syncOpenFyi(); return false; }
  const skipped = topics.length - livePayload.length;
  const batchTopicIds = new Set(eligibleTopics.map(t => t.topicId));
  const prevTopicId = fs.selectedTopicId;
  const candidates = eligibleItems.map(a => [a, t3Env(app.model?.allById.get(a.agentId))]);

  const {saved, savedKeys} = await changeAcks(livePayload, false, {silent: true});
  const confirmed = new Set(savedKeys || []);
  const savedPayload = livePayload.filter(p => confirmed.has(p.source + '/' + p.id));
  if (saved) {
    if (fs.selectedTopicId && batchTopicIds.has(fs.selectedTopicId) && viewingTopic(fs.selectedTopicId) &&
        (!INBOX_IN_CHAT || confirmed.has(cardKeyOfTopic(fs.selectedTopicId)))) {
      const liveProj = proj || projectCurrentInbox();
      const remaining = liveProj.sections.fyi.find(t => !batchTopicIds.has(t.topicId)) || firstAvailableTopic(liveProj, 'fyi');
      fs.selectedTopicId = remaining && !batchTopicIds.has(remaining.topicId) ? remaining.topicId : null;
      fs.selectedKey = fs.selectedTopicId ? (cardKeyOfTopic(fs.selectedTopicId) || fs.selectedTopicId) : null;
    }
    if (!app.ui.obfuscate) {
      for (const [a, agentEnv] of candidates.reverse()) {
        if (!confirmed.has(itemKey(a))) continue;
        recordActivityHistory({
          key: itemKey(a), kind: 'fyi', title: a.title, outcome: 'Acknowledged',
          agentId: a.agentId, agentEnv, agentName: ownerLabel(a), agentAbbr: a.agentAbbr,
          agentCliClass: a.agentCliClass, projectName: a.projectName,
        });
      }
      const n = savedPayload.length;
      const label = [`Acknowledged ${n}`, groupName, skipped > 0 ? `${skipped} kept` : ''].filter(Boolean).join(' · ');
      showUndoBanner({
        kind: 'ack-batch', text: label, undoLabel: 'Undo',
        undo: async reselect => {
          const visit = fs.visit;
          await changeAcks(savedPayload, true, {silent: true});
          if (reselect && visit === fs.visit && prevTopicId) selectTopic(prevTopicId, {resetDetailScroll: true, scrollRow: true});
        },
      });
    }
    renderFocusStage();
  }
  return saved;
}

function nextAfterSnooze(topicId) {
  const nowList = projectCurrentInbox().sections.now;
  const idx = nowList.findIndex(t => t.topicId === topicId);
  if (idx >= 0) {
    const next = nowList[idx + 1] || nowList[idx - 1];
    if (next) return next.topicId;
  }
  return null;
}

/* ---------- Focus Stage: Activity Detail (In progress / History) ---------- */
// Why nobody has an item, for the reasons in routing.py.
const NOBODY = {ambiguous: 'several agents fit', elsewhere: 'open elsewhere', hidden: 'open, not shown', not_open: 'not open', unnamed: 'no agent named'};
// What the agent is doing now, in the map's own words: only a confirmed idle agent is called idle.
function syncRunPill(pill, agent, why) {
  const label = !agent ? NOBODY[why] || 'not on the map' : agent.closed ? stateText(agent) : agent.run !== 'failed' && stateText(agent).startsWith('idle') ? 'idle' : stateText(agent, true);
  const live = agent && !agent.closed;
  pill.className = 'fs-run-pill ' + (live && agent.run === 'running' ? 'running'
    : live && (agent.run === 'waiting' || agent.run === 'failed') ? 'waiting' : 'idle');
  pill.classList.toggle('plain-state', live && (label === 'idle' || label === 'running'));
  pill.lastChild.textContent = label[0].toUpperCase() + label.slice(1);
}
function runPill(agent, why) {
  const pill = el('span'), dot = el('span', 'fs-run-dot');
  dot.setAttribute('aria-hidden', 'true');
  pill.append(dot, el('span'));
  if (agent) pill.dataset.runAgent = agent.id;
  syncRunPill(pill, agent, why);
  return pill;
}
// Its model beside that state, worded as in its chat: only for the open, confirmed session the card names, and only a model that is known.
// Its app's mark goes with the model, while the map shows more than one app.
function syncModelTag(tag, agent) {
  const known = agent && !app.ui.obfuscate && !agent.closed && !agent.stale && t3Env(agent) === tag.dataset.modelEnv && agent.model !== 'default';
  const label = known ? H.modelLabel(agent.model, agent.effort) : '';
  const badge = label && app.ui.multiHost ? hostBadge(agent) : null, shown = JSON.stringify([label, badge?.title]);
  if (tag.hasAttribute('data-control-header')) return syncAgentControls(tag, agent, label, badge);
  if (tag.dataset.shown !== shown) {
    tag.dataset.shown = shown;
    tag.replaceChildren(...(badge ? [badge, label] : [label]));
  }
  tag.hidden = !label;
}
function agentStatus(agent, header = false) {
  const status = document.createDocumentFragment(), tag = el('span', 'fs-agent-model');
  if (header) tag.dataset.controlHeader = '';
  tag.dataset.modelAgent = agent.id;
  tag.dataset.modelEnv = t3Env(agent);
  syncModelTag(tag, agent);
  status.append(runPill(agent), tag);
  return status;
}
// Typing holds back redraws of the card, but not of what its agent is doing, or with which model.
export function syncFocusRunState() {
  if (fs.next) syncNext();
  if (!isFocusStageOpen()) return;
  syncTalk();
  syncMarks();
  for (const tag of $('popover').querySelectorAll('[data-model-agent]')) syncModelTag(tag, app.model.allById.get(tag.dataset.modelAgent));
  for (const pill of $('popover').querySelectorAll('[data-run-agent]')) syncRunPill(pill, app.model.allById.get(pill.dataset.runAgent));
  for (const link of $('popover').querySelectorAll('.host-open-link[data-host-open-agent]')) {
    syncOpenInHostLink(link, app.model?.allById.get(link.dataset.hostOpenAgent) || null);
  }
}

// Takes an answer back, for the version it was given for, and tells the agent. True once the task asks again.
async function reopenTask(it, hash = it.content_hash) {
  const key = itemKey(it), agent = app.model.allById.get(it.agentId);
  // Register before the first await. Masking during the undo must also
  // cancel the later notification, even if names are already visible again.
  const ownKey = 'reopen:' + messageKey(it), state = {busy: true, obfuscated: false};
  if (INBOX_IN_CHAT) H.pendingSends.set(ownKey, state);
  const reply = optimisticallyResolved.get(key) || it.reply;
  const discussion = reply?.kind === 'ask';
  const {saved} = await takeBackReply({source: it.source, id: it.id, hash,
    ...(discussion ? {if_kind: 'ask', if_request: reply.request} : {})});
  if (!saved) {
    if (H.pendingSends.get(ownKey) === state) H.pendingSends.delete(ownKey);
    return false;
  }
  if (discussion) {
    // There was no answer to withdraw.
    if (H.pendingSends.get(ownKey) === state) H.pendingSends.delete(ownKey);
  } else {
    const told = tellReopened(it, agent, !app.ui.obfuscate && agent ? agentLink(agent) : null, ownKey, state)
      .finally(() => { if (reopening.get(key) === told) reopening.delete(key); });
    reopening.set(key, told);
  }
  optimisticallyResolved.delete(key);
  optimisticallyReopened.set(key, hash);
  return true;
}

/* ---------- Focus Stage: explicit Session deep dive with ← Back ---------- */
function renderSessionStage(popover, proj, sessionAgent, saved) {
  const pane = mountChat(sessionAgent);
  const {head, rail} = renderWindowNav(proj, {session: sessionAgent}, fs.selectedTopicId, pane.node);

  const sessionBar = INBOX_IN_CHAT ? document.createDocumentFragment() : el('div', 'fs-session-bar');
  const backBtn = el('button', 'fs-quiet-btn fs-session-back', '← Back');
  backBtn.type = 'button';
  backBtn.dataset.noGuard = 'true';
  backBtn.dataset.fsCtrl = 'session-back';
  backBtn.addEventListener('click', leaveSession);
  if (!INBOX_IN_CHAT || fs.sessionOrigin?.topicId) sessionBar.appendChild(backBtn);
  if (!INBOX_IN_CHAT) sessionBar.appendChild(renderAgentLine('fs-session-agent', {
    name: sessionAgent.name, abbr: sessionAgent.brain ? '' : sessionAgent.abbr,
    cliClass: sessionAgent.cliClass, project: projectsOf(sessionAgent).join(' · '), agent: sessionAgent,
  }, true));
  const href = !app.ui.obfuscate && !sessionAgent.closed ? agentLink(sessionAgent) : null;
  if (!INBOX_IN_CHAT && href) sessionBar.appendChild(H.openRef(href, sessionAgent.name));
  arrangeReviewHead(head, rail, sessionBar);

  const shell = popover.querySelector(':scope > .fs-shell');
  if (shell?.contains(pane.node)) {
    shell.querySelector(':scope > .fs-window').replaceWith(head);
    shell.querySelector(':scope > .fs-rail').replaceWith(rail);
    shell.querySelector('.fs-session-bar')?.replaceWith(sessionBar);
  } else {
    const wrap = el('div', 'fs-session-wrap');
    wrap.append(sessionBar, pane.node);
    const fresh = el('div', 'fs-shell fs-chatting');
    fresh.append(head, rail, wrap);
    popover.replaceChildren(fresh);
    pane.shown();
  }
  syncFocusRunState();
  if (INBOX_IN_CHAT) syncUndoBannerDom();
  restoreFocusView(popover, saved);
  return pane;
}

function selectedNestedTopic(proj, key = fs.selectedKey) {
  if (!key) return null;
  for (const root of [...proj.sections.now, ...proj.sections.backlog, ...proj.sections.snoozed]) {
    const hit = root.card && findInTree([root.card], key);
    if (hit) return {root, hit};
  }
  return null;
}

// A detail can belong to the inbox or to an agent window with its own transcript
// and redraw cycle. Only the inbox owns list navigation and Decide next.
function renderTopicDetail(topic, proj, slot = null) {
  let detail;
  if (isConversation(topic) || topic.section === 'settled' || topic.snoozedConversation || !topic.card) {
    detail = renderThreadDetail(topic, proj, slot);
  } else if (topic.isQuestion) detail = renderQuestionDetail(topic.card);
  else if (topic.isBridge) detail = renderBridgeDetail(topic.card);
  else if (topic.section === 'fyi') detail = renderFyiDetail(topic, slot);
  else detail = renderTaskDetail(topic.card, [], topic.decision, slot);
  if (slot) tagCardLinks(detail);
  return detail;
}

// Returns the open Session pane when Session deep dive is active; null otherwise.
export function renderFocusStage(refresh = false, scopeChanged = false) {
  const popover = $('popover');
  if (!isFocusStageOpen()) return null;
  syncBarHeight();
  const saved = captureFocusView(popover);
  if (INBOX_IN_CHAT) setActiveTabMeta(fs.section);

  // If scoped agent closed or left the view, close its window rather than turning it into the general inbox.
  if (fs.agentId && !scopedAgent()) {
    H.closePopover(false);
    return null;
  }

  popover.classList.toggle('next', !!fs.next);
  if (fs.next) {
    fs.shown = null;
    presentReview({round: true});
    unmountChat();
    renderNext(popover, {refresh, restore: () => restoreFocusView(popover, saved)});
    return null;
  }

  let proj = projectCurrentInbox();
  // Explicit links can cross a View. Changing scope must leave the old editor
  // behind, with its words and files still keyed to the original recipient.
  if (scopeChanged && fs.selectedTopicId && !proj.byTopic.has(fs.selectedTopicId) && !selectedNestedTopic(proj)) {
    fs.selectedTopicId = fs.selectedKey = fs.card = fs.cardAgentId = null;
  }
  askTitles();

  // A search with no matches still needs its rail. If the last item vanished,
  // hide the list but keep any retained card or draft in place.
  const empty = INBOX_IN_CHAT && proj.agent && !fs.compose && !fs.query && !proj.byTopic.size;
  popover.classList.toggle('review-empty', !!empty);
  if (empty) {
    showReviewList(false);
    if (!fs.sessionView && !fs.card && !app.ui.obfuscate && !app.graph?.demo && canChatAgent(proj.agent)) {
      fs.sessionView = true;
      fs.sessionAgentId = proj.agent.id;
      fs.sessionOrigin = null;
      setActiveTabMeta(fs.section);
    }
  }

  // Explicit full-transcript Session deep dive
  const sessionAgent = fs.sessionView ? focusAgent(fs.sessionAgentId || fs.agentId || fs.cardAgentId) : null;
  if (fs.sessionView && !fs.compose && canChatAgent(sessionAgent)) {
    setWholeChat(listTab(proj) === 'chat');
    presentReview({session: sessionAgent, general: !fs.agentId});
    fs.shown = null;
    unmountTalk();
    return renderSessionStage(popover, proj, sessionAgent, saved);
  }
  fs.sessionView = false;
  fs.sessionAgentId = null;
  setWholeChat(false);
  unmountChat();
  startTalk();
  fs.cardAgentId = null;

  // Keep project filter valid
  if (fs.project !== 'All' && !proj.projects.includes(fs.project)) {
    fs.project = 'All';
  }

  // Resolve independent selectedTopicId across the unified projection
  let detailNode = null;
  let activeTopicId = fs.selectedTopicId;
  let curTopic = proj.byTopic.get(activeTopicId) || null;
  if (!curTopic && activeTopicId) {
    const direct = proj.allByTopic.get(activeTopicId);
    if (direct && (!proj.agent || ((direct.agentId || direct.closedAgentId) === proj.agent.id &&
        (direct.agentEnv || '') === t3Env(proj.agent))) && (fs.project === 'All' || direct.projectName === fs.project)) curTopic = direct;
  }
  const previous = railLists.get(popover.querySelector('.fs-rail-list'))?.topic;
  // Follow this card between its question and its conversation, unless the reader
  // deliberately jumped to a different section while keeping the card open.
  const moved = INBOX_IN_CHAT && curTopic?.cardKey && previous?.topicId === activeTopicId &&
    previous.section !== curTopic.section && [previous.section, curTopic.section].includes(fs.section) &&
    LIST_TABS.includes(curTopic.section) && (curTopic.isOpenDecision || previous.isOpenDecision || isConversation(curTopic) ||
      curTopic.isOpenFyi);   // Undo brought the FYI back.
  if (moved) {
    fs.section = fs.tab = curTopic.section;
    setActiveTabMeta(fs.section);
    ensureTopicMaterialized(proj, fs.section, activeTopicId);
  }
  // A standalone chat can acquire a collection prefix when its agent makes it a task.
  const promoted = previous?.isChat && previous.talk && proj.promotedChats.get(talkKey(previous.talk));
  if (promoted && previous.topicId === activeTopicId && proj.byTopic.has(promoted.topicId) &&
      !curTopic?.hasIssue && !curTopic?.isSending && !promoted.hasIssue && !promoted.isSending) {
    const from = messageKey(chatItem(previous.talk)), to = messageKey(promoted.card);
    const {state, image, preparing} = unsentMessage(from);
    if (!preparing && !wrote(to) && !hasActiveDelivery(from) && !hasActiveDelivery(to)) {
      const draft = state?.draft ?? messageDrafts.get(from) ?? '';
      H.pendingSends.delete(to);   // An empty editor left after removing a file would hide the draft.
      if (draft) messageDrafts.set(to, draft);
      if (image) {
        H.pendingSends.set(to, {keepFailed: true, draft, attachments: image, screenshotScope: cardScope(promoted.card)});
      }
      messageDrafts.delete(from);
      if (state) H.pendingSends.delete(from);
      if (curTopic) proj = projectCurrentInbox();
      curTopic = proj.byTopic.get(promoted.topicId);
      const browsing = fs.listTab?.subject === openSubject();
      fs.selectedTopicId = activeTopicId = promoted.topicId;
      fs.selectedKey = promoted.itemKey;
      if (browsing) fs.listTab.subject = openSubject();
      if (LIST_TABS.includes(curTopic.section)) {
        fs.section = fs.tab = curTopic.section;
        setActiveTabMeta(fs.section);
      }
      ensureTopicMaterialized(proj, curTopic.section, activeTopicId);
    }
  }
  const nested = curTopic ? null : selectedNestedTopic(proj);
  const nestedHit = nested?.hit;
  if (nested) {
    curTopic = nested.root;
    if (INBOX_IN_CHAT && nestedHit.ancestors.length) {
      // Shared owner and list position, separate revision, discussion and draft.
      const card = nestedHit.item, key = itemKey(card);
      curTopic = {...nested.root, topicId: topicIdFor(card), card, cardKey: key, itemKey: key};
    }
    activeTopicId = curTopic.topicId;
  }

  // Calm newly visible FYIs when user opens an FYI topic or jumps to FYI section
  const visibleList = visibleOrderedTopics(proj);
  if (!INBOX_IN_CHAT) {
    if (curTopic?.section === 'fyi' && curTopic.card) calmFyis([curTopic.card]);
    if (!curTopic && fs.section === 'fyi') calmFyis(visibleList.filter(t => t.section === 'fyi').map(t => t.card));
  }

  if (fs.compose) {
    activeTopicId = null;
    presentReview(fs.agentId ? {session: scopedAgent()} : {general: true});
    fs.allClear = false;
    fs.cardAgentId = fs.compose.id || null;
    detailNode = renderNewChat(proj);
  } else {
    const gone = (!curTopic || (fs.card && fs.card.topicId === activeTopicId && fs.card.agentId && curTopic.agentId !== fs.card.agentId && hasUnsentDraftOrMedia(fs.card.item)))
      ? goneCard(proj) : null;
    if (gone) {
      // Keep the closed card in its agent's place so its old buttons don't land on the rail.
      presentReview({unboundAgent: gone.agentId, general: !fs.agentId});
      fs.allClear = false;
      fs.cardAgentId = gone.agentId || null;
      detailNode = gone.role === 'acknowledgment'
        ? renderFyiDetail({topicId: activeTopicId, card: gone, itemKey: itemKey(gone), section: 'fyi'})
        : renderTaskDetail(gone, []);
    } else {
      if (!curTopic) {
        const pick = firstUsefulTopicInSection(proj, fs.section) || firstAvailableTopic(proj, fs.section);
        curTopic = pick;
        activeTopicId = pick?.topicId || null;
        fs.selectedTopicId = activeTopicId;
        fs.selectedKey = pick ? (pick.cardKey || pick.itemKey || pick.topicId) : null;
      }
      presentReview({topic: curTopic, general: !fs.agentId});
      if (INBOX_IN_CHAT && curTopic?.section === 'fyi' && curTopic.card && !popover.inert &&
          !popover.classList.contains('review-list') && popover.hasAttribute('data-review-active')) calmFyis([curTopic.card]);
      fs.allClear = !curTopic;
      fs.cardAgentId = curTopic?.agentId || null;

      if (curTopic?.card && !curTopic.isQuestion && !curTopic.isBridge && !curTopic.isChat) {
        fs.card = {
          topicId: curTopic.topicId,
          index: visibleList.findIndex(t => t.topicId === (nested?.root.topicId || curTopic.topicId)),
          tab: listTab(proj),
          item: curTopic.card,
          hash: curTopic.card.content_hash || '',
          message: messageKey(curTopic.card),
          fyi: cardKey('fyi', curTopic.card),
          agentId: curTopic.agentId,
          agentEnv: curTopic.agentEnv,
          acked: isAckPending(curTopic.itemKey),
        };
      } else {
        fs.card = null;
      }

      if (!curTopic) {
        detailNode = renderAllClear(proj);
      } else if (nestedHit && nestedHit.ancestors.length) {
        detailNode = renderTaskDetail(nestedHit.item, nestedHit.ancestors);
      } else detailNode = renderTopicDetail(curTopic, proj);
    }
  }

  tagCardLinks(detailNode);

  const rowId = activeTopicId && (nested?.root.topicId || activeTopicId);
  const shell = el('div', 'fs-shell');
  const topic = INBOX_IN_CHAT || detailNode.matches('.fs-thread-detail') ? curTopic : null;
  const {head, rail} = renderWindowNav(proj, {topic}, rowId, detailNode);
  arrangeReviewHead(head, rail);
  shell.append(head, rail, detailNode);
  if (detailNode.dataset.gone) {
    for (const img of detailNode.querySelectorAll('img')) {
      const old = [...popover.querySelectorAll('.fs-card img')].find(n => n.src === img.src && n.naturalWidth);
      if (!old) continue;
      img.replaceWith(old);
      img.removeAttribute('src');
    }
  }
  popover.replaceChildren(shell);
  syncUndoBannerDom();
  settleTalk();
  restoreFocusView(popover, saved);
  if (moved) rail.querySelector('.fs-row.active')?.scrollIntoView({block: 'nearest'});
  const live = fs.compose || !curTopic?.cardKey ? null : currentItem(curTopic.cardKey);
  const shown = JSON.stringify([fs.section, fs.selectedTopicId, !!fs.compose, live?.content_hash,
    !!live && isResolvedForFocus(live), !!live && isDismissedForFocus(live), curTopic?.section,
    INBOX_IN_CHAT && [curTopic?.agentId, curTopic?.agentEnv, fs.selectedKey, getHeroVersion(fs.selectedKey), !!detailNode.dataset.gone,
      curTopic?.isBridge && [curTopic.card.bridgeTo, curTopic.card.bridgeEnv, curTopic.card.recordAt, curTopic.card.summary]]]);
  if (shown !== fs.shown) cameUp();
  fs.shown = shown;
  showWait();
  return null;
}
