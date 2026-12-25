// Focus Stage modal and shared rich declarative decision-card renderers.

import { app, groupOf } from './state.js';
import { $, ago, appendLinkedText, clamp, deliveryDay, deliveryLabel, dueWord, el, formatSnoozeUntil, hostOfId, store, t3Env } from './util.js';
import { ackPayload, activeWork, backlogSummary, formatCalendarDay, formatRecordDate, formatRecordDay, formatTimeHHMM, isActiveWork, isLateWork, isResolvedReply, itemFacts, itemMeta, markAckSeen, replyLine, topUserItems } from './attention.js';
import { agentLink, canChatAgent, chatIcon, hostBadge } from './render.js';
import { hostName, stateText } from './model.js';
import { canEdit, changeAcks, flash, isAckPending, refresh, refreshAfterChange, replyRecorded, takeBackReply } from './actions.js';
import { closeChat, launchSession, listChats, changeBridges } from './server.js';
import { openRoadmapDrawer } from './drawer.js';
import { acceptedText, bridgeOutcomes, isSavedNotStarted, launchNotice, noticeText, sentStatus, taskStaleNotice } from './delivery.js';
import { recordSent, sameSession, sentTarget } from './sent.js';
import { clearScreenshot, keepScreenshotFor, screenshotControl, screenshotScope } from './screenshot.js';
import { arrived, cameBack, configureDecide, decided, decideKeydown, leaveDeciding, questionMoved, renderNext, snoozed, startDeciding, stepOf, syncNext, syncNextButtons } from './decide.js';
import { cameUp, showWait } from './guard.js';
import { clearChats, configureChat, mountChat, unmountChat } from './chat.js';
import { clearTalks, configureTalk, mountTalk, noteSent, selectingTalk, settleTalk, startTalk, syncTalk, syncTalkTools, unmountTalk, wroteAbout } from './talk.js';
import { keepsField, keptMap } from './drafts.js';
import { clearQuestions, onQuestionChange, openQuestion, questionLive, renderQuestion } from './questions.js';
import { chatId, chatLines, chatTitle, openingLines } from './threads.js';
import { isUnread, markSeen, talkKey, talks } from './marks.js';
import { holdsReload, holdsWritten, keepsPlace, placeOf } from './reload.js';

const HISTORY_KEY = 'agents-map.history.v1';
const HISTORY_MAX = 100;
const MAX_PINS = 8;
const WORK_PREVIEW = 3;   // Active work rows shown while decisions follow them

let H = null;
export function configureFocus(host) {
  H = host;
  configureDecide(host, {
    fs, itemKey, cardKey, messageKey, ownerLabel, isReadOnlyItem, isResolvedForFocus, answeringBridges, unsentMessage, wordsFor, answeredInWords,
    render: () => renderFocusStage(), waiting: () => filterByProject(getTabData().activeNow), reopen: reopenTask, tagLinks: tagCardLinks,
    draw: it => it.question ? renderQuestionDetail(it) : it.bridge ? renderBridgeDetail(it) : renderTaskDetail(it),
    allClear: () => renderAllClear(getTabData()),
  });
  configureChat(host);
  host.sawTalk = sawTalk;
  configureTalk(host);
  // A reply to an FYI that he had begun before a reload stands in its field again.
  for (const key of host.composerDrafts.keys()) if (key.startsWith('fyi:')) fyiReplyOpen.add(key.slice(4).split('\n')[0]);
}

/* ---------- ephemeral rich-card & Focus Stage state ---------- */
const heroVersions = new Map();             // itemKey -> 'v1' | 'v2'
const pinState = new Map();                 // `${message key}@${imgUrl}` -> { mode: boolean, pins: Array<{x, y, text}> }
const fyiReplyOpen = new Set();             // itemKeys with inline FYI reply composer open
const messageDrafts = keptMap('drafts');    // message key -> string
const WRITTEN_TO = 'agents-map.new-chat-to.v1';   // {id, env} of the agent that what stands in New chat is for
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
const activeChildrenMap = new WeakMap();    // original item -> active unresolved nestedChildren
const freshAcks = new Set();                // itemKeys of FYIs first seen during this visit to the FYI tab
const fyiCollapsed = new Set();             // agent group keys collapsed in the grouped FYI rail

function activeChildrenOf(it) {
  if (!it) return [];
  return activeChildrenMap.has(it) ? activeChildrenMap.get(it) : (it.nestedChildren || []);
}

const fs = {
  open: false,
  tab: 'now',                               // 'now' | 'backlog' | 'fyi' | 'activity' | 'chat'
  project: 'All',
  next: null,                               // Decide next, one card of Now at a time (decide.js); null: the list
  shown: null,                              // the card last drawn beside the list, and its version: the buttons of another one wait (guard.js)
  workExpanded: false,                      // Backlog lists all Active work, not only its first rows
  selectedKey: null,
  historySelectedId: null,
  agentId: null,                            // one agent's items only; null covers the active Map view
  cardAgentId: null,                        // the agent of the card last shown, whom the Chat tab goes to
  allClear: false,                          // the list on show is empty: Chat then goes to whom this visit last wrote
  chatFrom: null,                           // {tab, key, historyId, project, agentId}: where Chat was opened from
  trigger: null,                            // {node, agentId, pill}: the map control that gets focus back
  card: null,                               // {item, tab, idx, message, fyi, acked}: the card last shown, its place, where its words are kept, and his Ack under way
  question: null,                           // {item, ref, agentId, env}: the question last shown
  compose: null,                            // {id, env} of the agent the open New chat is for; {} before one is picked
  whole: false,                             // Chat shows all that its agent and the user said, not one conversation
  talk: null,                               // {agent, env, id, draft}: the conversation last shown on Chat
  visit: 0,                                 // counts openings, so a late send never counts for a later one
  sentTo: null,                             // {id, ws, env, turn}: whom this visit's latest accepted message or answer went to
};

// The agent the stage is scoped to, or null when it is view-wide or that agent left the View.
function scopedAgent() {
  return fs.agentId ? H.agentInView(fs.agentId) : null;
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
  const agent = ref && H.agentInView(ref.id);
  return agent && sameSession(agent.ws, ref.ws) && t3Env(agent) === ref.env ? agent : null;
}

let toastTimer = 0;

function itemKey(it) { return it.source + '/' + it.id; }

// Whose state an item's card shows. A closed owner is told, never written to: everything that sends goes by agentId.
const ownerOf = it => app.model.allById.get(it.agentId || it.closedAgentId);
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
// so a draft never follows an item to another one. A chat-only task's messages are kept apart: they are not stored.
function messageKey(it) {
  if (it.fresh) return 'followup:new-chat';   // its words are nobody's until they go out
  const agent = app.model?.allById.get(it.agentId);
  return cardKey(it.chatOnly ? 'private' : 'followup', it) + '\n' + encodeURIComponent(JSON.stringify([agent?.ws, agent?.id]));
}

// `key`: the item's message key, so pins stay with its agent, and never cross between a chat-only task and any other.
function pinKey(key, imgData) {
  // Include full URL (slot path + ?v=<hash>) so switching slots always isolates pins.
  return key + '@' + (imgData?.url || 'none');
}

function hasActiveDelivery(deliveryKey) {
  return isUnsettled(H?.pendingSends?.get(deliveryKey));
}
// Sent, or perhaps sent: its item must not be filed away. H.deliveryLocked says whether its text can be edited.
const isUnsettled = state => !!(state && (state.busy || state.request || state.uncertain));
// An FYI stays until its reply and its discussion are both settled.
const fyiUnsettled = it => hasActiveDelivery(cardKey('fyi', it)) || hasActiveDelivery(messageKey(it));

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
  if (card?.querySelector('.stopped-note:not([hidden])')) return;
  focusFailedItem(tab, key, text, href, agent.name, message);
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

// Binds pasted images and attached files to a composer's delivery state. `scope` names what it was staged for.
function cardScreenshot(input, deliveryKey, state, agent, scope, change, held = () => false, dropTarget = null) {
  return screenshotControl(input, state, {
    enabled: () => H.sendEnabled(agent), locked: () => inFlight(state) || held(), change,
    onPaste: () => H.stageScreenshot(deliveryKey, state, scope),
    allowFiles: true, dropTarget,
  });
}

// Escape leaves a field that holds something and keeps it all; from the card, the next one closes the window.
function leaveOnEscape(field, state = null) {
  field.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || field.readOnly || !(field.value || state?.screenshot || state?.screenshotPending)) return;
    e.stopPropagation();
    e.preventDefault();
    field.closest('.fs-card')?.focus({preventScroll: true});
  });
}

// What an image is staged for: this item, at this revision, in this agent's session.
function cardScope(it) {
  if (it.fresh) return screenshotScope(null, itemKey(it));   // it goes along to whomever he picks
  return screenshotScope(app.model.allById.get(it.agentId), itemKey(it),
    it.talk ? 'chat' : it.content_hash || [it.title, it.summary, it.recordDate]);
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
    keepScreenshotFor(state, cardScope(it));
    if (!state.screenshotScope) dropped = true;
  }
  return dropped;
}

function dropStagedScreenshots() {
  for (const [deliveryKey, state] of H.pendingSends) {
    if (/^(task|fyi|followup|thread):/.test(deliveryKey) && !inFlight(state)) clearScreenshot(state);
  }
}

// The notes pinned to one image: their words for a message, and what take() returns: a call that drops exactly the
// notes it saw, once they are delivered. Notes added or changed since then were not sent, so they stay.
function pinnedNotes(key, img) {
  const slot = pinKey(key, img);
  return {
    text: () => formatPinnedNotes(key, img),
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

function clearPins(key) {
  const prefix = key + '@';
  for (const k of [...pinState.keys()]) {
    if (k === key || k.startsWith(prefix)) pinState.delete(k);
  }
}

// Names are masked. What he has not sent yet stays: no masked card shows it or can send it.
export function clearAllFocusEphemeral() {
  clearChats();
  clearTalks();
  optimisticallyResolved.clear();
  optimisticallyReopened.clear();
  clearQuestions();
  forgetSentTo();
  fs.question = fs.compose = fs.talk = null;
  chatTitles.clear();
  untitled.clear();
  freshTalks.clear();
  fyiCollapsed.clear();
  fs.project = 'All';
  fs.historySelectedId = fs.next = null;
  clearTimeout(toastTimer);
  const toast = $('focus-toast');
  if (toast) {
    toast.classList.remove('show');
    toast.hidden = true;
    toast.textContent = '';
  }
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

// Without an agent, forgets everything; with one, only that agent's entries.
function clearActivityHistory(agent = null) {
  const kept = agent ? loadActivityHistory().filter(h => !isHistoryOf(h, agent)) : [];
  store('local', HISTORY_KEY, kept.length ? kept : null);
  fs.historySelectedId = null;
}

function syncClearedHistoryDom() {
  if (!isFocusStageOpen() || fs.tab !== 'activity') return;
  const popover = $('popover');
  if (!holdingFocusStage()) {
    H?.refreshFocusStage?.();
    return;
  }
  // Remove history rows and history-only projects in place without disturbing an active follow-up input.
  if (!loadActivityHistory().length) {
    popover.querySelector('.fs-divider-history')?.remove();
    for (const node of popover.querySelectorAll('.fs-row[data-history-id]')) node.remove();
    const data = getTabData();
    popover.querySelector('.fs-projects')?.replaceWith(renderProjectScope(data));
    const list = popover.querySelector('.fs-rail-list');
    if (list && !list.querySelector('.fs-row') && !list.querySelector('.fs-rail-empty')) {
      list.appendChild(el('div', 'fs-rail-empty', 'Nothing here'));
    }
    const histDetail = popover.querySelector('.fs-history-detail');
    if (histDetail) {
      fs.historySelectedId = null;
      histDetail.replaceWith(renderAllClear(data));
    }
  }
}

window.addEventListener('storage', e => {
  if (e.key === HISTORY_KEY || e.key === null) syncClearedHistoryDom();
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
  if (it.prevImage?.url && getHeroVersion(key) === 'v1') return it.prevImage;
  if (layoutOf(it) === 'hero-choices') {
    return selectedChoice?.image || it.image || (it.choices || []).find(c => c.image?.url)?.image || null;
  }
  return it.image || null;
}

function formatPinnedNotes(key, imgData) {
  if (app.ui.obfuscate || !imgData) return '';
  const st = pinState.get(pinKey(key, imgData));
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
  if (app.ui.obfuscate || !it.prevImage?.url || isVisualGrid(it)) return null;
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

function renderVisualChoiceGrid(it, key, {editable = true, selectedKey = null, locked = false, onSelect} = {}) {
  if (app.ui.obfuscate || !it.choices?.length) return null;
  const wrap = el('div', 'rc-vis-wrap');
  const grid = el('div', 'rc-vis-grid');
  let selectedChoice = null;
  for (const choice of it.choices) {
    const isSel = selectedKey === choice.key;
    if (isSel) selectedChoice = choice;
    const card = el('div', 'rc-vis-opt' + (isSel ? ' selected' : '') + (locked || !editable ? ' disabled' : ''));
    card.dataset.choice = choice.key;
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
    card.append(thumb, foot);
    grid.appendChild(card);
  }
  wrap.appendChild(grid);

  // The picked option's note, or on a card that is only there to read the recommended one's.
  const told = selectedChoice || (editable ? null : it.choices.find(c => c.recommended));
  if (told?.note) {
    const bar = el('div', 'rc-rationale');
    bar.append(el('strong', '', `${told.key} · ${told.label}`), document.createTextNode(' '));
    appendLinkedText(bar, told.note);
    wrap.appendChild(bar);
  }
  return wrap;
}

function renderChoiceRows(it, key, {editable = true, selectedKey = null, locked = false, onSelect} = {}) {
  if (app.ui.obfuscate || !it.choices?.length) return null;
  const list = el('div', 'rc-choice-list');
  for (const choice of it.choices) {
    const isSel = selectedKey === choice.key;
    const btn = el('button', 'rc-choice-row' + (isSel ? ' selected' : ''));
    btn.type = 'button';
    btn.dataset.choice = choice.key;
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
  const pKey = pinKey(messageKey(it), imgData);
  const wrap = el('div', 'rc-hero-wrap');

  const st = pinState.get(pKey) || {mode: false, pins: []};
  const pinning = Boolean(editable && st.mode);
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

/* ---------- Focus Stage data partitioning & recursive nested tree lookup ---------- */
function isOptimisticallyResolved(it) {
  const opt = optimisticallyResolved.get(itemKey(it));
  return Boolean(opt && opt.hash === it.content_hash);
}

function isOptimisticallyReopened(it) {
  const hash = optimisticallyReopened.get(itemKey(it));
  return Boolean(hash && hash === it.content_hash);
}

function isResolvedForFocus(it) {
  if (isOptimisticallyResolved(it)) return true;
  if (isOptimisticallyReopened(it)) return false;
  return isResolvedReply(it);
}

function pruneOptimisticMaps(allItems) {
  if (!optimisticallyResolved.size && !optimisticallyReopened.size) return;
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
    if (!it || isResolvedReply(it) || it.content_hash !== opt.hash) {
      optimisticallyResolved.delete(k);
    }
  }
  for (const [k, hash] of [...optimisticallyReopened.entries()]) {
    const it = byKey.get(k);
    if (!it || !isResolvedReply(it) || it.content_hash !== hash) {
      optimisticallyReopened.delete(k);
    }
  }
}

function partitionNested(children, inProgress, seenProgress) {
  if (!children?.length) return [];
  const kept = [];
  for (const child of children) {
    const k = itemKey(child);
    const nextKids = partitionNested(child.nestedChildren, inProgress, seenProgress);
    // Preserve original object identity so WeakMap lookups (e.g. snoozeKeys) keep working.
    activeChildrenMap.set(child, nextKids);
    if (isResolvedForFocus(child)) {
      if (!seenProgress.has(k)) {
        seenProgress.add(k);
        inProgress.push(child);
      }
      // Keep any still-open descendants accessible as siblings if parent resolved.
      for (const grand of nextKids) kept.push(grand);
    } else {
      kept.push(child);
    }
  }
  return kept;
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

function routePromotedChild(kid, activeNow, snoozedNow, activeBacklog) {
  if (kid.tier === 'now') {
    if (kid.snoozedUntil) snoozedNow.push(kid);
    else activeNow.push(kid);
  } else {
    activeBacklog.push(kid);
  }
}

// The question on screen when the lists dropped it though it may still be asked: its window went out of the map's
// sight (a resize, a text size), or the map could not confirm its agent just now. It stays, with its draft.
function heldQuestion(agent, listed) {
  const held = fs.question, key = held && itemKey(held.item);
  if (!held || fs.tab !== 'now' || fs.selectedKey !== key || (agent && agent.id !== held.agentId) ||
      listed.some(it => itemKey(it) === key) || !H.agentInView(held.agentId) || !questionLive(held)) return null;
  return currentItem(key) || held.item;
}

// The card on screen when the list dropped it without his doing: its agent closed it, or it went elsewhere. It stays, only
// to be read, until he moves on. In its place another card would stand with its own buttons.
function goneCard() {
  const {item, tab, message, fyi, acked} = fs.card || {}, key = fs.selectedKey;
  if (!item || acked || tab !== fs.tab || itemKey(item) !== key || isAckPending(key) || optimisticallyResolved.has(key)) return null;
  const live = currentItem(key), source = app.graph.collections?.find(c => c.id === item.source);
  // Still where it was: he answered it, or moved the map or the filter away from it.
  if (live && (isResolvedForFocus(live) || (live.agentId === item.agentId && live.tier === item.tier))) return null;
  const by = ownerLabel(item), now = live && live.agentId !== item.agentId && ownerLabel(live);
  const state = !live ? (source && !source.incomplete ? 'Closed' + (by && ' by ' + by) : 'Not on the map')
    : !live.agentId ? 'Not open' : now ? 'Now with ' + now : 'Moved to ' + (live.tier === 'now' ? 'Now' : 'Backlog');
  return {...item, gone: {state, message, fyi}, attention: false, overdue: false, priority: '', now_bucket: null, reply: null, nestedChildren: []};
}

// What he wrote on such a card and did not send, to read and to copy.
function keptWords({message, fyi}) {
  const kept = [];
  for (const key of [message, fyi]) {
    const state = H.pendingSends.get(key), words = state?.draft || messageDrafts.get(key) || H.composerDrafts.get(key) || '';
    if (state?.screenshot) {
      const box = el('div', 'screenshot-attachment'), canvas = box.appendChild(state.screenshot.preview.cloneNode());
      canvas.getContext('2d').drawImage(state.screenshot.preview, 0, 0);
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'Attached screenshot');
      kept.push(box);
    }
    if (!words) continue;
    const row = el('div', 'fs-note-row fs-followup-row'), field = row.appendChild(el('textarea', 'card-note-in fs-followup-in fs-kept'));
    field.rows = 1;
    field.value = words;
    field.readOnly = true;
    field.setAttribute('aria-label', 'Not sent');
    field.dataset.tierControl = 'kept:' + key;
    kept.push(row);
  }
  return kept;
}

// Scoped to an agent, the lists are the ones its map card counts; otherwise the whole active Map view.
function getTabData(agent = scopedAgent()) {
  const {allNow, allLater} = app.model.attention;
  pruneOptimisticMaps([...allNow, ...allLater]);   // every item, so a scope never drops another agent's state
  let {scopeNow, scopeLater, scopeAck, scopeTeam, inScope} = H.getScopes();
  if (agent) {
    ({topNow: scopeNow, topLater: scopeLater} = topUserItems(agent.nowItems, agent.laterItems));
    scopeAck = agent.ackItems;
    scopeTeam = agent.teamItems;
  }
  const activeNow = [], snoozedNow = [], activeBacklog = [], inProgress = [];
  const seenProgress = new Set();

  for (const it of scopeNow) {
    const k = itemKey(it);
    const openKids = partitionNested(it.nestedChildren, inProgress, seenProgress);
    activeChildrenMap.set(it, openKids);
    if (isResolvedForFocus(it)) {
      if (!seenProgress.has(k)) { seenProgress.add(k); inProgress.push(it); }
      for (const kid of openKids) routePromotedChild(kid, activeNow, snoozedNow, activeBacklog);
    } else if (it.snoozedUntil) snoozedNow.push(it);
    else activeNow.push(it);
  }

  for (const it of scopeLater) {
    const k = itemKey(it);
    const openKids = partitionNested(it.nestedChildren, inProgress, seenProgress);
    activeChildrenMap.set(it, openKids);
    if (isResolvedForFocus(it)) {
      if (!seenProgress.has(k)) { seenProgress.add(k); inProgress.push(it); }
      for (const kid of openKids) routePromotedChild(kid, activeNow, snoozedNow, activeBacklog);
    } else activeBacklog.push(it);
  }

  const held = heldQuestion(agent, activeNow);
  if (held) activeNow.push(held);

  const history = loadActivityHistory();
  return {
    agent,
    scopeNow, scopeLater, scopeAck,
    activeNow, snoozedNow,
    nowAll: [...activeNow, ...snoozedNow],
    activeBacklog,
    chats: listTalks(agent, inScope),
    activeWork: activeWork(scopeTeam),
    coming: agent?.comingItems || [],
    team: agent ? scopeTeam.filter(it => !isActiveWork(it)) : [],
    inProgress,
    history: agent ? history.filter(h => isHistoryOf(h, agent)) : history,
  };
}

function tabProjects(data, tab) {
  if (app.ui.obfuscate || data.agent) return [];
  const raw = tab === 'now' ? data.nowAll
    : tab === 'backlog' ? [...data.activeWork, ...data.activeBacklog]
    : tab === 'chat' ? data.chats
    : tab === 'fyi' ? data.scopeAck
    : [...data.inProgress, ...data.history];
  const distinct = [];
  const seen = new Set();
  for (const it of raw) {
    const p = (it.projectName || '').trim();
    if (p && !seen.has(p)) { seen.add(p); distinct.push(p); }
  }
  return distinct.sort((a, b) => a.localeCompare(b));   // by name, so that none moves when a card is answered
}

function filterByProject(items) {
  if (app.ui.obfuscate || fs.project === 'All') return items;
  return items.filter(it => (it.projectName || '').trim() === fs.project);
}

const fyiGroupKey = it => it.agentId ? 'a:' + it.agentId : it.closedAgentId ? 'c:' + it.closedAgentId : 's:' + (ownerLabel(it) || it.source || 'other');

function groupFyis(items) {
  const groups = [], byKey = new Map();
  for (const it of items) {
    const key = fyiGroupKey(it);
    let g = byKey.get(key);
    if (!g) {
      g = {key, name: ownerLabel(it) || 'Unassigned', abbr: it.agentAbbr, cliClass: it.agentCliClass, items: []};
      byKey.set(key, g);
      groups.push(g);
    }
    g.items.push(it);
  }
  return groups;
}

function visibleTabEntries(data, tab) {
  if (tab === 'now') {
    const active = filterByProject(data.activeNow);
    const snoozed = filterByProject(data.snoozedNow);
    return {active, snoozed, ordered: [...active, ...snoozed]};
  }
  if (tab === 'backlog') {
    const active = filterByProject(data.activeBacklog), work = filterByProject(data.activeWork);
    // Decisions follow a short preview, which never hides the selected task.
    const shownWork = fs.workExpanded || !active.length ? work
      : work.filter((it, i) => i < WORK_PREVIEW || itemKey(it) === fs.selectedKey);
    return {active, work, shownWork, snoozed: [], ordered: [...shownWork, ...active, ...data.coming, ...data.team]};
  }
  if (tab === 'fyi') {
    const active = filterByProject(data.scopeAck);
    const groups = !data.agent ? groupFyis(active) : [];
    const grouped = groups.length > 1;
    if (!grouped) return {active, groups: [], grouped: false, allOrdered: active, snoozed: [], ordered: active};
    const allOrdered = groups.flatMap(g => g.items);
    const ordered = groups.flatMap(g => fyiCollapsed.has(g.key) ? [] : g.items);
    return {active, groups, grouped: true, allOrdered, snoozed: [], ordered};
  }
  if (tab === 'chat') {   // opens on the first that has something new
    const ordered = filterByProject(data.chats);
    return {ordered, active: ordered.filter(it => isUnread(talkFor(it))), snoozed: []};
  }
  const inProgress = filterByProject(data.inProgress);
  const history = app.ui.obfuscate ? [] : filterByProject(data.history);
  return {
    inProgress,
    history,
    ordered: [
      ...inProgress.map(it => ({kind: 'progress', key: itemKey(it), item: it})),
      ...history.map(h => ({kind: 'history', key: 'hist:' + h.id, item: h})),
    ],
  };
}

function findOwningTab(data, key, preferredTab) {
  const order = [preferredTab, 'now', 'backlog', 'fyi', 'activity'].filter((t, i, arr) => t && arr.indexOf(t) === i);
  for (const tab of order) {
    if (tab === 'now' && findInTree(data.nowAll, key)) return 'now';
    if (tab === 'backlog' && findInTree([...data.activeBacklog, ...data.activeWork, ...data.coming, ...data.team], key)) return 'backlog';
    if (tab === 'fyi' && data.scopeAck.some(it => itemKey(it) === key)) return 'fyi';
    if (tab === 'activity' && data.inProgress.some(it => itemKey(it) === key)) return 'activity';
  }
  return null;
}

/* ---------- Focus Stage lifecycle ---------- */
export function isFocusStageOpen() {
  const popover = $('popover');
  return fs.open && !popover.hidden && popover.classList.contains('focus-stage');
}

// A redraw would interrupt typing, an open preview or an open snooze picker, so Live refreshes wait. Chat's pane
// stays through a redraw.
export function holdingFocusStage() {
  const popover = $('popover');
  if (!isFocusStageOpen()) return false;
  if (selectingTalk()) return true;
  const active = document.activeElement;
  // An empty message field has nothing to lose, and a redraw hands it the focus back.
  if (active?.matches('.fs-kept')) return true;   // he may be copying from it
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

function setActiveTabMeta(tab) {
  const popover = $('popover');
  popover.dataset.kind = tab;
  popover.setAttribute('aria-labelledby', tab === 'fyi' ? 'tier-ack' : 'tier-' + tab);
  syncBarExpanded(tab);
}

// Focus Stage and Settings take Display off the page, and its panel with it: it would cover their bottom-right corner.
export function hideDisplay(hidden) {
  $('view').hidden = hidden;
  if (!hidden) return;
  $('view-panel').hidden = true;
  $('btn-view').setAttribute('aria-expanded', 'false');
}

export function openFocusStage(tab, {itemKey: wantedKey = null, agentId = null, trigger = null} = {}) {
  if (!app.model) return;
  const popover = $('popover');
  const backdrop = $('focus-backdrop');
  fs.next = fs.shown = null;
  H.prepareFocusStage();
  fs.agentId = agentId && H.agentInView(agentId) ? agentId : null;
  fs.chatFrom = fs.cardAgentId = fs.compose = fs.talk = null;
  fs.whole = tab === 'chat' && canChatAgent(scopedAgent());
  let validTab = ['now', 'backlog', 'fyi', 'activity'].includes(tab) || (tab === 'chat' && (fs.whole || !agentId)) ? tab : 'now';
  if (wantedKey && validTab !== 'chat') {
    const owner = findOwningTab(getTabData(), wantedKey, validTab);
    if (owner) validTab = owner;
  }
  fs.open = true;
  fs.trigger = {node: trigger, agentId, pill: MAP_PILLS[validTab]};
  fs.tab = validTab;
  fs.project = 'All';
  fs.workExpanded = false;
  fs.selectedKey = wantedKey || null;
  fs.card = null;
  fs.historySelectedId = null;
  freshAcks.clear();

  unmountTalk();   // the conversation on show opens anew, at what came in
  hideDisplay(true);
  syncBarHeight();
  popover.hidden = false;
  popover.classList.add('focus-stage');
  popover.style.left = '';
  popover.style.top = '';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-modal', 'true');
  setActiveTabMeta(validTab);

  if (backdrop) backdrop.hidden = false;
  document.body.classList.add('focus-stage-open');
  const chat = renderFocusStage();
  if (chat) chat.focus();
  else focusActiveTab();
}

/* ---------- a reload after an update ---------- */
const hasWords = draft => [draft?.title, draft?.text ?? draft].some(words => typeof words === 'string' && words.trim());
// Whether the card of this message, delivery or pin is no longer in its list: nothing kept for it can be sent any more.
function cardGone(deliveryKey) {
  const key = /^(?:task|fyi|followup|private):([^\n]+)/.exec(deliveryKey)?.[1];
  const list = key && app.graph.collections?.find(collection => collection.id === key.slice(0, key.lastIndexOf('/')));
  return Array.isArray(list?.items) && !list.incomplete && !currentItem(key);
}
// Words that are not sent, and that a reload would not bring back.
const keptWord = (key, words) => messageDrafts.keeps(key, words) || H.composerDrafts.keeps(key, words);
holdsWritten(() => !!app.model && [...H.composerDrafts, ...messageDrafts, ...[...H.pendingSends].map(([key, state]) => [key, state.draft])]
  .some(([key, draft]) => hasWords(draft) && !keptWord(key, draft) && !cardGone(key)));
holdsWritten(() => !!app.model && ([...pinState].some(([key, {pins}]) => pins.length && !cardGone(key)) ||
  [...H.pendingSends].some(([key, state]) => (state.screenshot || state.screenshotPending) && !cardGone(key))));
// "Decide next", which a reload would leave.
holdsReload(() => !!fs.next);
// Messages on their way or without a clear outcome, which shows for a moment. One whose agent did not start is saved.
holdsReload(() => !!app.model && ([...H.pendingSends].some(([key, state]) => state.busy || state.marking ||
  ((state.request || state.uncertain || (state.failed && state.failed !== 'not_started')) && !cardGone(key))) ||
  !$('focus-toast').hidden));

// Ids and places on the page only; the address in a link's key stays out.
keepsPlace('inbox', () => {
  if (!isFocusStageOpen()) return null;
  const {tab, agentId, project, workExpanded, selectedKey, historySelectedId, chatFrom, compose, whole, talk, trigger} = fs;
  const view = captureFocusView($('popover'));
  if (view.fsCtrl?.startsWith('link:')) view.fsCtrl = null;
  return {tab, agentId, project, workExpanded, selectedKey, historySelectedId, chatFrom, compose, whole, talk, from: trigger?.agentId, view,
    versions: [...heroVersions], replies: [...fyiReplyOpen], fresh: [...freshAcks]};
});
export function restoreFocusStage() {
  const place = placeOf('inbox');
  if (!place) return;
  for (const [key, version] of place.versions) heroVersions.set(key, version);
  for (const key of place.replies) fyiReplyOpen.add(key);
  // All that one agent said keeps the item it was opened from, which would lead away from it. The list of conversations of
  // one agent opens like that of everyone, and is narrowed below.
  const listed = place.tab === 'chat' && !place.whole;
  openFocusStage(place.tab, {itemKey: place.whole ? null : place.selectedKey, agentId: listed ? null : place.agentId});
  if (!isFocusStageOpen() || fs.tab !== place.tab) return;   // answered or closed meanwhile: its own place is the right one
  for (const key of place.fresh) freshAcks.add(key);
  const {workExpanded, chatFrom, selectedKey} = place;
  Object.assign(fs, {workExpanded, chatFrom, selectedKey});
  fs.trigger.agentId = place.from;
  if (listed) fs.agentId = H.agentInView(place.agentId)?.id ?? null;
  if (!app.ui.obfuscate) {   // names, and what only their real owner may see
    const {project, historySelectedId, compose, talk} = place;
    Object.assign(fs, {project, historySelectedId, compose, talk});
  } else if (chatFrom) chatFrom.project = 'All';
  renderFocusStage();
  restoreScroll(place.view);
}
// Once more when the card's pictures are in, unless it was scrolled or redrawn since.
function restoreScroll(view) {
  const popover = $('popover');
  restoreFocusView(popover, view);
  const detail = popover.querySelector('.fs-scroll'), at = detail?.scrollTop;
  const pictures = [...detail?.querySelectorAll('img') || []].filter(img => !img.complete);
  if (pictures.length) {
    Promise.all(pictures.map(img => new Promise(done => { img.onload = img.onerror = done; })))
      .then(() => { if (detail.isConnected && detail.scrollTop === at) detail.scrollTop = view.detailScroll; });
  }
}

export function closeFocusStage() {
  if (!fs.open) return;
  const popover = $('popover');
  const backdrop = $('focus-backdrop');
  if (!app.ui.obfuscate) dropStagedScreenshots();
  unmountChat();
  unmountTalk();
  fs.open = false;
  forgetSentTo();
  fs.agentId = fs.chatFrom = fs.cardAgentId = fs.compose = fs.talk = null;
  fs.whole = false;
  fs.trigger = null;
  freshAcks.clear();
  fs.next = null;
  popover.classList.remove('focus-stage', 'next');
  popover.removeAttribute('aria-modal');
  if (backdrop) backdrop.hidden = true;
  document.body.classList.remove('focus-stage-open');
  hideDisplay(false);
  syncBarExpanded(null);
}

// Open with every agent of the active Map view, on this tab (or on any).
export function isFocusStageViewWide(tab = fs.tab) {
  return isFocusStageOpen() && !fs.agentId && fs.tab === tab;
}

const MAP_PILLS = {now: '.now-chip', backlog: '.backlog-chip', fyi: '.ack-pill', chat: '.agent-chat'};

// Where closing puts keyboard focus: the control that opened the stage, the same pill on the
// redrawn agent, the agent (or the parent holding it), then the top bar. Read it before closing.
export function focusReturnTarget() {
  const {node, agentId, pill} = fs.trigger || {};
  const agent = agentId ? H.agentInView(agentId) : null;
  return [node, pill && agent?.el?.querySelector(pill), agent?.el, agent?.subagentParent?.el]
    .find(n => n?.isConnected && !n.closest('[hidden]') && n.getClientRects().length > 0 &&
      getComputedStyle(n).visibility === 'visible') || H.tierFocusTarget(fs.tab);   // Chat on a box shows only under the pointer
}

function focusActiveTab() {
  $('popover').querySelector('.fs-tab.active')?.focus({preventScroll: true});
}

function switchTab(tab) {
  // Chat narrowed the stage to one agent only for itself; its list and card come back.
  const from = fs.tab === 'chat' ? fs.chatFrom : null, back = from?.tab === tab ? from : null;
  H.closeSnoozePicker(false);
  freshAcks.clear();
  if (from) fs.agentId = from.agentId;
  fs.chatFrom = fs.compose = fs.talk = null;
  fs.whole = false;
  fs.tab = tab;
  fs.project = back?.project || 'All';
  fs.workExpanded = false;
  fs.selectedKey = back?.key || null;
  fs.historySelectedId = back?.historyId || null;
  setActiveTabMeta(tab);
  renderFocusStage();
}

// Whom Chat goes to from what is on show. A card without an open owner leads to nobody, never to an earlier recipient.
const chatTarget = () => fs.agentId || fs.cardAgentId || (fs.allClear && liveAgentOf(fs.sentTo)?.id) || null;

// One agent's conversation, in the stage that is already open, at this message or at its end.
function openChat(agentId, messageId = null) {
  const agent = H.agentInView(agentId);
  if (!canChatAgent(agent)) return;
  H.closeSnoozePicker(false);
  freshAcks.clear();
  if (!fs.whole) {
    fs.chatFrom = {tab: fs.tab, key: fs.selectedKey, historyId: fs.historySelectedId, project: fs.project, agentId: fs.agentId};
  }
  fs.agentId = agentId;
  fs.compose = null;
  fs.tab = 'chat';
  fs.whole = true;
  setActiveTabMeta('chat');
  const pane = renderFocusStage();
  if (messageId) pane?.reveal(messageId);
  else pane?.focus();
}

// Widens to the active Map view, keeping the tab and the selected item while it is still listed.
function clearAgentScope() {
  if (fs.whole) {   // all that one agent said: back to the list it was opened from
    fs.chatFrom = {...(fs.chatFrom || {tab: 'now'}), agentId: null};
    switchTab(fs.chatFrom.tab);
    focusActiveTab();
    return;
  }
  H.closeSnoozePicker(false);
  fs.agentId = fs.card = null;
  setActiveTabMeta(fs.tab);
  renderFocusStage();
  focusActiveTab();
}

// The top-bar pills describe the view-wide lists, so an agent scope leaves them unpressed.
function syncBarExpanded(activeTab) {
  if (!H?.tierButtons) return;
  for (const [k, btn] of Object.entries(H.tierButtons)) {
    btn.setAttribute('aria-expanded', String(activeTab === k && !fs.agentId));
  }
}

// Opening the FYI list counts as seeing it: the map pills and the bar calm at once,
// while the rows keep their cue until this visit to the tab ends.
function calmFyis(items) {
  const fresh = items.filter(it => !it.ackSeen);
  if (!fresh.length) return;
  const agents = new Set(), unassigned = [];
  for (const it of fresh) {
    freshAcks.add(itemKey(it));
    const agent = app.model.allById.get(it.agentId);
    if (agent) agents.add(agent);
    else unassigned.push(it);
  }
  for (const agent of agents) markAckSeen(agent);
  markAckSeen({ackItems: unassigned, needMarks: []});
  H.syncSeenAcks(agents);
}

const isFreshAck = it => !it.ackSeen || freshAcks.has(itemKey(it));

// Someone else's turn: nothing to answer, so the item's card shows no delivery outcome either.
const isReadOnlyItem = it => it.tier === 'coming' || it.tier === 'team';
function isReadOnlyKey(key) {
  const {allComing, allTeam} = app.model.attention;
  return [...allComing, ...allTeam].some(it => itemKey(it) === key);
}

// Brings a failed item back on screen: in the current scope, then across the view, then on its own agent.
// An item that is gone, or read-only by now, leaves the user's place alone, and so does an open conversation: the notice
// stands by itself. A `message` can be sent about read-only work too, so that comes back. In Decide next the item comes up
// after the one he is on.
function focusFailedItem(preferredTab, key, fallbackNotice = '', fallbackHref = null, fallbackAgent = '', message = false) {
  const open = isFocusStageOpen(), readOnly = (!message && isReadOnlyKey(key)) || fs.tab === 'chat' || key.startsWith('talk:') || key.startsWith('new-chat/');
  let agentId = fs.agentId;
  if (fs.next && cameBack(key, {message})) return;
  const stays = readOnly || !!fs.next;
  let owner = stays ? null : findOwningTab(getTabData(), key, preferredTab);
  if (!owner && !stays && open && agentId) {
    agentId = null;
    owner = findOwningTab(getTabData(null), key, preferredTab);
  }
  if (!owner && !stays && open) {
    const {allNow, allLater, allAck, allComing, allTeam} = app.model.attention;
    const item = [...allNow, ...allLater, ...allAck, ...allComing, ...allTeam].find(it => itemKey(it) === key);
    const own = H.agentInView(item?.agentId || item?.closedAgentId);   // a workspace closed since only picks the list
    if (own) {
      agentId = own.id;
      owner = findOwningTab(getTabData(own), key, preferredTab);
    }
  }
  if (!owner || !open) {
    if (!app.ui.obfuscate && fallbackNotice) {
      showFocusToast(fallbackNotice);
      flash(fallbackNotice, fallbackHref && fallbackAgent ? {label: 'Open ' + fallbackAgent + ' ↗', href: fallbackHref} : null,
        15000, {sensitive: true});
    }
    return;
  }
  if (owner !== fs.tab) freshAcks.clear();
  fs.agentId = agentId;
  fs.compose = null;
  fs.project = 'All';
  fs.tab = owner;
  fs.selectedKey = key;
  fs.historySelectedId = null;
  setActiveTabMeta(owner);
  if (holdingFocusStage()) {
    if (!app.ui.obfuscate && fallbackNotice) showFocusToast(fallbackNotice);
    H.refreshFocusStage();
  } else {
    renderFocusStage();
  }
}

/* ---------- capture / restore scroll & focus across 1s Live refreshes ---------- */
function captureFocusView(popover) {
  const active = document.activeElement;
  const inPop = active && popover.contains(active);
  return {
    tab: popover.querySelector('.fs-rail')?.dataset.tab || null,
    shellScroll: popover.querySelector('.fs-shell')?.scrollTop || 0,
    projectScroll: popover.querySelector('.fs-projects')?.scrollLeft || 0,
    railScroll: popover.querySelector('.fs-rail-list')?.scrollTop || 0,
    detailScroll: popover.querySelector('.fs-scroll')?.scrollTop || 0,
    fsTab: inPop ? active.dataset.fsTab || null : null,
    fsKey: inPop ? active.dataset.fsKey || null : null,
    fsCtrl: inPop ? active.dataset.fsCtrl || null : null,
    tierCtrl: inPop ? active.dataset.tierControl || null : null,
    ackCtrl: inPop ? active.dataset.ackCtrl || null : null,
    ackKey: inPop ? active.dataset.ackKey || null : null,
    inside: inPop,
  };
}

function restoreFocusView(popover, view) {
  if (!view) return;
  const shell = popover.querySelector('.fs-shell');
  const projects = popover.querySelector('.fs-projects');
  const rail = popover.querySelector('.fs-rail-list');
  const detail = popover.querySelector('.fs-scroll');
  if (shell && view.shellScroll) shell.scrollTop = view.shellScroll;
  if (projects && view.projectScroll) projects.scrollLeft = view.projectScroll;
  if (view.tab && view.tab !== fs.tab) rail?.querySelector('.fs-row.active')?.scrollIntoView({block: 'nearest'});   // another list
  else {
    if (rail && view.railScroll) rail.scrollTop = view.railScroll;
    if (detail && view.detailScroll) detail.scrollTop = view.detailScroll;
  }
  let target = null;
  if (view.tierCtrl) target = [...popover.querySelectorAll('[data-tier-control]')].find(n => n.dataset.tierControl === view.tierCtrl);
  else if (view.ackCtrl) target = [...popover.querySelectorAll('[data-ack-ctrl]')].find(n => n.dataset.ackCtrl === view.ackCtrl && n.dataset.ackKey === view.ackKey);
  else if (view.fsCtrl) target = [...popover.querySelectorAll('[data-fs-ctrl]')].find(n => n.dataset.fsCtrl === view.fsCtrl);
  else if (view.fsTab) target = popover.querySelector(`[data-fs-tab="${view.fsTab}"]`);
  else if (view.fsKey) target = [...popover.querySelectorAll('[data-fs-key]')].find(n => n.dataset.fsKey === view.fsKey);
  if (target && !target.disabled && !target.hidden && !target.closest('[hidden]')) {
    target.focus({preventScroll: true});
  }
  if (view.inside) recoverFocus();
}

// When the focused control is gone, the open card takes the focus, or Back to Map once all is clear.
function recoverFocus() {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  $('popover').querySelector('.fs-card, .fs-all-clear .fs-pri-btn')?.focus({preventScroll: true});
}

function refreshAfterReply() {
  if (!isFocusStageOpen()) return;
  H.refreshFocusStage();
  recoverFocus();
}

// Links in the card's text get stable keys, so a Live refresh hands focus back to the same one.
function tagCardLinks(detail) {
  const seen = new Map();
  for (const link of detail.querySelectorAll('.fs-scroll a:not([data-tier-control])')) {
    const count = (seen.get(link.href) || 0) + 1;
    seen.set(link.href, count);
    link.dataset.tierControl = 'link:' + (detail.dataset.itemKey || '') + ':' + count + ':' + link.href;
  }
}

function collapsedStepTarget(entries, curKey, delta) {
  const all = entries.allOrdered;
  if (!all?.length || !curKey) return null;
  const visible = new Set(entries.ordered.map(itemKey));
  const allKeys = all.map(itemKey), at = allKeys.indexOf(curKey);
  if (at < 0) return null;
  for (let i = at + delta; i >= 0 && i < allKeys.length; i += delta) {
    if (visible.has(allKeys[i])) return allKeys[i];
  }
  return null;
}

function stepSelection(delta, {focusRow = false} = {}) {
  const data = getTabData();
  const entries = visibleTabEntries(data, fs.tab);
  const list = entries.ordered;
  if (!list.length) return;
  const keys = fs.tab === 'activity' ? list.map(e => e.key) : list.map(itemKey);
  let curKey = fs.tab === 'activity'
    ? (fs.historySelectedId ? 'hist:' + fs.historySelectedId : fs.selectedKey)
    : fs.selectedKey;
  if (fs.tab !== 'activity' && curKey && !keys.includes(curKey)) {
    const hit = findInTree(list, curKey);
    if (hit?.ancestors?.length) curKey = itemKey(hit.ancestors[0]);
  }
  const rawIdx = keys.indexOf(curKey);
  if (fs.tab === 'fyi' && rawIdx < 0 && entries.grouped) {
    const target = collapsedStepTarget(entries, curKey, delta);
    if (target) selectEntry(target, {focusRow, resetDetailScroll: true});
    return;
  }
  // From a card that has left the list, the next one is what stands in its place.
  const left = fs.tab !== 'activity' && curKey && !keys.includes(curKey) && fs.card && fs.card.idx >= 0 && itemKey(fs.card.item) === curKey;
  const idx = left ? fs.card.idx - (delta > 0 ? 1 : 0) : rawIdx < 0 ? (delta > 0 ? -1 : keys.length) : rawIdx;
  const nextIdx = clamp(idx + delta, 0, keys.length - 1);
  if (nextIdx === idx) return;
  selectEntry(keys[nextIdx], {focusRow, resetDetailScroll: true});
}

function selectEntry(key, {focusRow = false, resetDetailScroll = false} = {}) {
  fs.compose = fs.talk = null;
  if (fs.whole) {   // back from all that one agent said, to whom the list was for
    fs.whole = false;
    fs.agentId = fs.chatFrom?.agentId || null;
    fs.chatFrom = null;
  }
  if (fs.tab === 'activity' && key.startsWith('hist:')) {
    fs.historySelectedId = key.slice(5);
    fs.selectedKey = null;
  } else {
    fs.selectedKey = key;
    fs.historySelectedId = null;
  }
  renderFocusStage();
  const popover = $('popover');
  if (resetDetailScroll) {
    const detailScroll = popover.querySelector('.fs-scroll');
    if (detailScroll) detailScroll.scrollTop = 0;
  }
  if (focusRow) {
    const row = popover.querySelector('.fs-row.active');
    if (row) {
      row.focus({preventScroll: true});
      row.scrollIntoView({block: 'nearest'});
    }
  }
}

/* ---------- keyboard handler & focus trap (called from main.js while Focus Stage is open) ---------- */
function focusableIn(container) {
  return [...container.querySelectorAll(
    'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'
  )].filter(node => node.getClientRects().length > 0 && !node.closest('[hidden]'));
}

// On a narrow screen the whole card scrolls, so the field may be out of view.
function focusMessage() {
  const field = $('popover').querySelector('.fs-followup-in, .fs-chat .chat-in');
  if (field?.closest('[hidden]')) return false;
  field?.focus({preventScroll: true});
  field?.scrollIntoView({block: 'nearest'});
  return !!field;
}

const focusChatField = () => fs.tab === 'chat' && !fs.compose && focusMessage();

export function handleFocusKeydown(e) {
  if (!isFocusStageOpen()) return false;
  if (e.key === 'Escape') return leaveDeciding();   // from Decide next back to the list; false otherwise
  const popover = $('popover');

  // Contain Tab / Shift+Tab within Focus Stage unless Display panel or lightbox is open.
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
  if (e.key === 'c' || e.key === 'C') {
    e.preventDefault();
    if (!e.repeat && !focusChatField()) openChat(chatTarget());
    return true;
  }
  if (fs.whole && !fs.compose && ['ArrowDown', 'ArrowUp', 'j', 'k'].includes(e.key)) return true;   // the messages scroll
  if (e.key === 'ArrowDown' || e.key === 'j') {
    e.preventDefault();
    stepSelection(1, {focusRow: true});
    return true;
  }
  if (e.key === 'ArrowUp' || e.key === 'k') {
    e.preventDefault();
    stepSelection(-1, {focusRow: true});
    return true;
  }
  if (e.key === 'Enter') {
    if (e.repeat) { e.preventDefault(); return true; }
    const active = document.activeElement;
    const onInteractive = active && active.closest('button, a[href], input, textarea, select, [role="button"], summary');
    if (onInteractive) return true;
    // With a message field on the card, Enter goes there: it never sends the draft, acknowledges or answers.
    if (focusMessage()) {
      e.preventDefault();
      return true;
    }
    const primary = popover?.querySelector('.fs-pri-btn:not(:disabled):not([data-action])');
    if (primary) {
      e.preventDefault();
      primary.click();
    }
    return true;
  }
  if (['ArrowLeft', 'ArrowRight', '/', 'f', 'F', 'p', 'P', 't', 'T', 'l', 'L', 'w', 'W'].includes(e.key) ||
      /^[1-9]$/.test(e.key)) {
    e.preventDefault();
    return true;
  }
  return false;
}

/* ---------- syncPendingAcks inside Focus Stage ---------- */
let syncOpenFyi = null;   // the controls of the FYI card on show
export function syncFocusPendingAcks() {
  const popover = $('popover');
  if (!isFocusStageOpen()) return;
  syncOpenFyi?.();
  for (const node of popover.querySelectorAll('.fs-row[data-item-key], .ack[data-item-key]')) {
    node.classList.toggle('acking', isAckPending(node.dataset.itemKey));
  }
  for (const btn of popover.querySelectorAll('.ack-one[data-ack-key]')) {
    const k = btn.dataset.ackKey;
    if (!k) continue;
    if (isAckPending(k)) btn.setAttribute('aria-disabled', 'true');
    else btn.removeAttribute('aria-disabled');
    const it = liveItem(k, app.model?.attention.allAck);
    btn.disabled = !!it && fyiUnsettled(it);
  }
  const groupAckBtns = popover.querySelectorAll('.fs-fyi-group-ack[data-fyi-group-ack]');
  if (groupAckBtns.length) {
    const entries = visibleTabEntries(getTabData(), 'fyi');
    const byKey = new Map(entries.groups.map(g => [g.key, g]));
    for (const btn of groupAckBtns) {
      const g = byKey.get(btn.dataset.fyiGroupAck);
      btn.disabled = !g || ackPayload(g.items.filter(a => !fyiUnsettled(a) && !isAckPending(itemKey(a)))).length < 1;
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

function renderRailRow(it, {active, tab, history = false, grouped = false} = {}) {
  const key = history ? ('hist:' + it.id) : itemKey(it);
  const talk = talkFor(it, history), fresh = tab === 'fyi' && isFreshAck(it);
  const row = el('button', 'fs-row' + (active ? ' active' : '') + (!history && it.snoozedUntil ? ' snoozed' : '') +
    (fresh || isUnread(talk) ? ' ack-unseen' : '') + (tab === 'fyi' && isAckPending(key) ? ' acking' : ''));
  row.type = 'button';
  row.dataset.fsKey = key;
  rowTalks.set(row, {it, history, fresh});
  if (history) row.dataset.historyId = it.id;
  else row.dataset.itemKey = key;

  const said = grouped || saidByHeader(it, history), top = el('div', 'fs-row-top');
  if (!said) {
    const disc = cliDiscEl(it.agentAbbr, it.agentCliClass, true);
    if (disc) top.appendChild(disc);
    const agentLabel = ownerLabel(it), project = projectOf(it);
    if (agentLabel) top.appendChild(el('span', 'fs-row-agent', agentLabel));
    if (project && project !== agentLabel) top.appendChild(el('span', 'fs-row-proj', '· ' + project));
  } else if (!grouped && otherProject(it)) top.appendChild(el('span', 'fs-row-proj', otherProject(it)));
  else if (grouped && projectOf(it) && projectOf(it) !== ownerLabel(it)) top.appendChild(el('span', 'fs-row-proj', projectOf(it)));
  if (!said || top.hasChildNodes()) row.appendChild(top);

  row.appendChild(el('div', 'fs-row-title', it.title));

  const opt = !history ? optimisticallyResolved.get(key) : null;
  const preview = app.ui.obfuscate || tab === 'chat' ? '' : history
    ? (it.outcome || '')
    : (it.reply?.summary || opt?.summary || it.nowReason || it.summary || it.next || '');
  const line = el('div', 'fs-row-line'), when = el('span', 'fs-row-when');
  if (preview) line.appendChild(el('span', 'fs-row-sub', preview));
  if (!history && (tab === 'now' || tab === 'backlog') && it.priority) when.appendChild(renderPrioritySignal(it.priority));
  const ageText = history ? ago(it.at / 1000, true) : tab === 'chat' ? ago(lastWord(talk || it.talk), true) : rowAgeText(it);
  if (ageText) when.appendChild(el('span', 'fs-row-age' + (ageText === 'overdue' ? ' over' : ''), ageText));
  if (when.hasChildNodes()) line.appendChild(when);
  if (line.hasChildNodes()) row.appendChild(line);

  // What else there is to know, in plain words: what is late or at stake first.
  const badges = [], work = !history && isActiveWork(it), shown = !history && !app.ui.obfuscate;
  if (work && it.overdue) badges.push(['over', 'overdue']);
  if (shown && it.pastDelivery) badges.push(['over', 'past delivery' + (work ? ' · ' + formatDeliveryDay(it) : '')]);
  if (shown && it.gate) badges.push([it.stakes === 'high' ? 'gate' : 'neutral', it.gate]);
  if (work) badges.push(['neutral', it.state.replace('-', ' ')]);
  if (shown && it.continuing) badges.push(['continuing', 'Continuing']);
  if (shown && !it.pastDelivery && it.tier === 'team' && it.delivery) {
    badges.push(['neutral', 'delivery ' + (formatDeliveryDay(it) || it.delivery.replace(/(\S)\s*\([^()]*\)$/, '$1'))]);   // the card has all of it
  }
  if (!history && it.snoozedUntil) badges.push(['snoozed', 'snoozed']);
  if (badges.length) {
    const bRow = el('div', 'fs-row-badges');
    for (const [cls, text] of badges) bRow.appendChild(el('span', 'fs-badge ' + cls, text));
    row.appendChild(bRow);
  }

  row.addEventListener('click', () => {
    selectEntry(key, {resetDetailScroll: true});
    if (it.question) openQuestion(it);   // a press opens it; stepping through the list does not
  });
  return row;
}

/* ---------- the header of the whole window, and whose card is open ---------- */
// An agent's group, and its workspace where that has another name.
const projectsOf = agent => [...new Set([groupOf(agent.win.id)?.name, agent.win.name])].filter(name => name && name !== agent.name);

// In one agent's window the header says whose everything is. Only a past entry from before the agent got its present
// name still shows the old one.
function saidByHeader(it, history = false) {
  const agent = !fs.next && scopedAgent();
  return !!agent && (history ? isHistoryOf(it, agent) && it.agentName === agent.name : ownerOf(it) === agent);
}

// What a closed agent left behind can come from a collection with a title of its own, which its header does not say.
function otherProject(it) {
  const agent = scopedAgent();
  return app.ui.obfuscate || [...projectsOf(agent), agent.name].includes(it.projectName) ? '' : it.projectName || '';
}

// One agent in one line: its mark and name, what it is doing and with which model, or why nobody is there, and its project.
function renderAgentLine(cls, {name, abbr, cliClass, project = '', agent = null, why = ''}, small = false) {
  const line = el('div', cls), disc = cliDiscEl(abbr, cliClass, small);
  if (disc) line.appendChild(disc);
  if (name) line.appendChild(el('strong', 'fs-agent-name', name));
  if (agent && !agent.brain) line.appendChild(agentStatus(agent));
  if (!agent && NOBODY[why]) line.appendChild(runPill(null, why));
  if (!app.ui.obfuscate && project && project !== name) line.appendChild(el('span', 'fs-project', project));
  return line;
}

// What works on an agent rather than on one of its items: its conversation, and the link to its app.
function agentTools(agent, it = null) {
  const tools = [], open = agent && !agent.closed && !app.ui.obfuscate;
  if (open && canChatAgent(agent) && H.agentInView(agent.id) && !app.graph?.demo) {
    const chat = el('button', 'fs-chat-btn');
    chat.type = 'button';
    chat.dataset.fsCtrl = 'chat';
    chat.setAttribute('aria-label', 'Chat with ' + agent.name);
    chat.append(chatIcon(), 'Chat');
    chat.addEventListener('click', () => openChat(agent.id));
    tools.push(chat);
  }
  const href = open ? agentLink(agent) : null;
  if (href) {
    const link = H.openRef(href, agent.name);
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
  const bar = renderAgentLine('fs-agent-scope', {name: agent.name, abbr: agent.brain ? '' : agent.abbr, cliClass: agent.cliClass,
    project: projectsOf(agent).join(' · '), agent});
  bar.querySelector('.fs-agent-name').classList.add('fs-scope-name');
  const clear = el('button', 'fs-scope-clear', 'Show all ');
  clear.type = 'button';
  clear.dataset.fsCtrl = 'clear-agent';
  clear.setAttribute('aria-label', 'Show all');
  clear.appendChild(el('span', '', '×'));
  clear.addEventListener('click', clearAgentScope);
  bar.appendChild(clear);
  return bar;
}

// Every agent, or the agents of one project (>= 2 distinct projects and !obfuscate).
function renderProjectScope(data) {
  const projects = tabProjects(data, fs.tab), bar = el('div', 'fs-projects');
  if (projects.length < 2) {
    fs.project = 'All';
    bar.appendChild(el('strong', 'fs-scope-all', 'All agents'));
    return bar;
  }
  if (fs.project !== 'All' && !projects.includes(fs.project)) fs.project = 'All';
  for (const p of ['All', ...projects]) {
    const chip = el('button', 'fs-proj-chip' + (fs.project === p ? ' active' : ''), p === 'All' ? 'All agents' : p);
    chip.type = 'button';
    chip.dataset.fsCtrl = 'project:' + p;
    chip.setAttribute('aria-pressed', String(fs.project === p));
    chip.addEventListener('click', () => {
      fs.project = p;
      fs.card = null;
      renderFocusStage();
      $('popover').querySelector('.fs-proj-chip.active')?.scrollIntoView({block: 'nearest', inline: 'nearest'});
    });
    bar.appendChild(chip);
  }
  bar.addEventListener('wheel', e => { if (!e.deltaX) bar.scrollLeft += e.deltaY; }, {passive: true});   // also with an ordinary mouse
  return bar;
}

// Whose things these are, and what works on the whole window. Without one agent it never follows the open card, so it
// stays as it is while cards are stepped through. The three buttons at its end are always there, in the same place.
function renderWindowHead(data, {idx = -1, total = 0, canPrev = null, canNext = null} = {}) {
  const head = el('div', 'fs-window'), end = el('div', 'fs-window-end');
  head.append(data.agent ? renderAgentScope(data.agent) : renderProjectScope(data), end);
  const own = data.agent ? agentTools(data.agent) : [];
  // On the Chat tab its button only keeps its room, so that the header is the same there.
  if (fs.whole && !fs.compose) own.find(tool => tool.matches('.fs-chat-btn'))?.classList.add('here');
  if (own.length) end.appendChild(renderTools('fs-agent-tools', own));
  if (fs.tab === 'now' && data.activeNow.length && !app.ui.obfuscate) {
    const next = end.appendChild(el('button', 'fs-sec-btn fs-next-btn', 'Decide next'));
    next.type = 'button';
    next.dataset.fsCtrl = 'decide-next';
    next.addEventListener('click', startDeciding);
  }

  const step = (text, label, ctrl, delta, disabled) => {
    const btn = el('button', '', text);
    btn.type = 'button';
    btn.disabled = disabled;
    btn.setAttribute('aria-label', label);
    btn.dataset.fsCtrl = ctrl;
    btn.addEventListener('click', () => stepSelection(delta));
    return btn;
  };
  const close = el('button', 'fs-close-btn', '✕');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close');
  close.dataset.fsCtrl = 'close';
  close.addEventListener('click', () => H.closePopover(true));
  end.appendChild(renderTools('fs-window-tools', [step('↑', 'Previous', 'prev', -1, canPrev !== null ? !canPrev : idx <= 0),
    step('↓', 'Next', 'next', 1, canNext !== null ? !canNext : idx < 0 || idx >= total - 1), close]));
  return head;
}

const fact = (text, cls = '') => el('span', 'fs-meta-pill' + (cls && ' ' + cls), text);

// The top of a card: its title with what works on the item, whose it is unless the header says so, and its facts.
function renderCardTop(it, {title = it.title, facts = [], tools = [], beside = null, history = false} = {}) {
  const top = el('div', 'fs-top'), row = top.appendChild(el('div', 'fs-title-row'));
  row.appendChild(el('h2', 't-reason fs-title', title));
  if (beside) row.appendChild(beside);
  tools = tools.filter(Boolean);
  if (tools.length) row.appendChild(renderTools('fs-item-tools', tools));
  if (saidByHeader(it, history)) {
    if (otherProject(it)) facts = [...facts, fact(otherProject(it))];
  } else if (ownerLabel(it)) {
    const line = top.appendChild(el('div', 'fs-agent-line'));
    line.appendChild(renderAgentLine('fs-agent-facts', {name: ownerLabel(it), abbr: it.agentAbbr, cliClass: it.agentCliClass,
      project: projectOf(it), agent: history ? null : ownerOf(it), why: it.agent_why}, true));
    const owner = app.model.allById.get(it.agentId);   // a past item's agent can have a namesake by now
    const own = history && !(owner && isHistoryOf(it, owner)) ? [] : agentTools(owner, it.id && !history ? it : null);
    if (own.length) line.appendChild(renderTools('fs-agent-tools', own));
  }
  if (facts.length) top.appendChild(el('div', 'fs-facts')).append(...facts);
  return top;
}

// Copies the item's id and title.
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
  if (!it.has_graph || !it.source) return null;
  const btn = el('button', '', 'Roadmap');
  btn.type = 'button';
  btn.dataset.tierControl = 'roadmap:' + itemKey(it);
  btn.addEventListener('click', () => {
    H.closePopover();
    openRoadmapDrawer(it.source, null, it.id);
  });
  return btn;
}
// Opens the HTML page that the card's record names.
function pageTool(it) {
  if (app.ui.obfuscate || !it?.preview) return null;
  const link = H.taskLink(it.preview, 'Open page');
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.dataset.tierControl = 'preview:' + itemKey(it);
  return link;
}

const lateCount = items => items.filter(isLateWork).length;
const lateBadge = late => el('span', 'fs-tab-cnt prio-high', late + ' late');

function renderCountedDivider(label, count, late = 0) {
  const head = el('div', 'fs-divider', label + ' ');
  head.appendChild(el('span', 'fs-tab-cnt', String(count)));
  if (late) head.append(' ', lateBadge(late));
  return head;
}

// Opens and closes the rest of Active work in place, naming how much of it is late.
function renderWorkToggle({work, shownWork}) {
  const hidden = work.filter(it => !shownWork.includes(it)), late = lateCount(hidden);
  const btn = el('button', 'fs-work-toggle', fs.workExpanded ? 'Show fewer' : `Show ${hidden.length} more`);
  if (late) btn.append(' ', lateBadge(late));
  btn.type = 'button';
  btn.dataset.fsCtrl = 'toggle-work';
  btn.setAttribute('aria-expanded', String(fs.workExpanded));
  btn.addEventListener('click', () => {
    fs.workExpanded = !fs.workExpanded;
    renderFocusStage();
  });
  return btn;
}

function renderRail(data, entries, activeRootKey) {
  const rail = el('aside', 'fs-rail');
  rail.dataset.tab = fs.tab;

  // Single-line tabs
  const tabsBar = el('div', 'fs-tabs');
  tabsBar.setAttribute('role', 'tablist');
  const nowCnt = data.activeNow.length;
  const backlogCnt = data.activeBacklog.length + data.activeWork.length;
  const backlogCue = backlogSummary(data.scopeNow, data.scopeLater, data.activeWork).cue;
  const fyiCnt = data.scopeAck.length;
  const fyiUnseen = data.scopeAck.some(it => !it.ackSeen);
  const actCnt = data.inProgress.length, unread = unreadCount(data);

  const tabs = [
    {id: 'now', label: 'Now', count: nowCnt, cls: nowCnt > 0 ? 'urgent' : ''},
    {id: 'backlog', label: 'Backlog', count: backlogCnt, cls: backlogCue ? 'prio-high' : ''},
    {id: 'fyi', label: 'FYI', count: fyiCnt, cls: fyiUnseen ? 'unseen' : ''},
    {id: 'activity', label: 'Activity', count: actCnt, cls: ''},
    {id: 'chat', label: 'Chat', count: unread, cls: 'unseen'},
  ];
  tabsBar.style.setProperty('--digits', tabs.map(t => t.count).join('').length);
  for (const t of tabs) {
    const isAct = fs.tab === t.id;
    const btn = el('button', 'fs-tab' + (isAct ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.fsTab = t.id;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(isAct));
    if (isAct) btn.id = t.id === 'fyi' ? 'tier-ack' : 'tier-' + t.id;
    btn.append(t.label);
    const count = el('span', 'fs-tab-cnt' + (t.cls ? ' ' + t.cls : ''), String(t.count));
    count.hidden = t.id === 'chat' && !t.count;   // it counts what is new, not what is there
    btn.append(' ', count);
    btn.addEventListener('click', () => {
      if (fs.tab !== t.id || fs.compose || fs.whole) switchTab(t.id);
    });
    tabsBar.appendChild(btn);
  }
  rail.appendChild(tabsBar);

  if (!app.ui.obfuscate && (data.agent ? H.sendEnabled(data.agent) : (chatAgents().length || launchableProjects().length))) {
    const start = el('button', 'fs-new-chat', '+ New chat');
    start.type = 'button';
    start.dataset.fsCtrl = 'new-chat';
    start.setAttribute('aria-expanded', String(!!fs.compose));
    start.addEventListener('click', () => openNewChat(data.agent || H.agentInView(fs.cardAgentId)));
    rail.appendChild(start);
  }

  // Rail list
  const list = el('div', 'fs-rail-list');
  list.addEventListener('scroll', () => list.classList.toggle('scrolled', list.scrollTop > 0), {passive: true});
  if (fs.tab === 'now') {
    for (const it of entries.active) {
      list.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'now'}));
    }
    if (entries.snoozed.length) {
      list.appendChild(el('div', 'fs-divider', 'Snoozed'));
      for (const it of entries.snoozed) {
        list.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'now'}));
      }
    }
    if (!entries.active.length && !entries.snoozed.length) {
      list.appendChild(el('div', 'fs-rail-empty', 'Nothing here'));
    }
  } else if (fs.tab === 'backlog') {
    const {active, work, shownWork} = entries;
    if (work.length) {
      list.appendChild(renderCountedDivider('Active work', work.length, lateCount(work)));
      for (const it of shownWork) {
        list.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'backlog'}));
      }
      if (active.length) {
        if (shownWork.length < work.length || (fs.workExpanded && work.length > WORK_PREVIEW)) {
          list.appendChild(renderWorkToggle(entries));
        }
        list.appendChild(renderCountedDivider('Later decisions', active.length));
      }
    }
    for (const it of active) {
      list.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'backlog'}));
    }
    for (const [label, items] of [['Coming once others deliver', data.coming], ['Team open', data.team]]) {
      if (!items.length) continue;
      list.appendChild(el('div', 'fs-divider', label));
      for (const it of items) list.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'backlog'}));
    }
    if (!entries.ordered.length) list.appendChild(el('div', 'fs-rail-empty', 'Nothing here'));
  } else if (fs.tab === 'fyi') {
    if (entries.grouped) {
      for (const g of entries.groups) {
        const collapsed = fyiCollapsed.has(g.key);
        const sec = el('div', 'fs-fyi-group' + (collapsed ? ' collapsed' : ''));
        const head = el('div', 'fs-fyi-group-head');
        const toggle = el('button', 'fs-fyi-group-toggle');
        toggle.type = 'button';
        toggle.dataset.fsCtrl = 'fyi-group:' + g.key;
        toggle.setAttribute('aria-expanded', String(!collapsed));
        toggle.appendChild(el('span', 'fs-fyi-group-chev', collapsed ? '▸' : '▾'));
        const disc = cliDiscEl(g.abbr, g.cliClass, true);
        if (disc) toggle.appendChild(disc);
        toggle.appendChild(el('span', 'fs-fyi-group-name', g.name));
        const unseen = g.items.some(it => isFreshAck(it) || isUnread(talkFor(it)));
        const cnt = el('span', 'fs-tab-cnt' + (unseen ? ' unseen' : ''), String(g.items.length));
        cnt.dataset.fyiGroupCnt = g.key;
        toggle.appendChild(cnt);
        toggle.addEventListener('click', () => {
          if (fyiCollapsed.has(g.key)) fyiCollapsed.delete(g.key);
          else fyiCollapsed.add(g.key);
          renderFocusStage();
        });
        head.appendChild(toggle);
        if (canEdit() && ackPayload(g.items).length >= 1) {
          const ackBtn = el('button', 'fs-fyi-group-ack', 'Ack all');
          ackBtn.type = 'button';
          ackBtn.dataset.fsCtrl = 'fyi-ack-group:' + g.key;
          ackBtn.dataset.fyiGroupAck = g.key;
          ackBtn.disabled = ackPayload(g.items.filter(a => !fyiUnsettled(a) && !isAckPending(itemKey(a)))).length < 1;
          ackBtn.addEventListener('click', () => ackFyiBatch(g.items, {minCount: 1, data}));
          head.appendChild(ackBtn);
        }
        sec.appendChild(head);
        if (!collapsed) {
          for (const it of g.items) {
            sec.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'fyi', grouped: true}));
          }
        }
        list.appendChild(sec);
      }
    } else {
      for (const it of entries.active) {
        list.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'fyi'}));
      }
    }
    if (!entries.active.length) list.appendChild(el('div', 'fs-rail-empty', 'Nothing here'));
  } else if (fs.tab === 'chat') {
    for (const it of entries.ordered) list.appendChild(renderRailRow(it, {active: !fs.whole && itemKey(it) === activeRootKey, tab: 'chat'}));
    if (!entries.ordered.length) list.appendChild(el('div', 'fs-rail-empty', 'Nothing here'));
  } else {
    if (entries.inProgress.length) {
      list.appendChild(el('div', 'fs-divider', 'In progress'));
      for (const it of entries.inProgress) {
        list.appendChild(renderRailRow(it, {
          active: !fs.historySelectedId && itemKey(it) === activeRootKey,
          tab: 'activity',
        }));
      }
    }
    if (!app.ui.obfuscate && entries.history.length) {
      const head = el('div', 'fs-divider fs-divider-row fs-divider-history');
      head.appendChild(el('span', '', 'History'));
      const clearBtn = el('button', 'fs-clear-history', 'Clear');
      clearBtn.type = 'button';
      clearBtn.dataset.fsCtrl = 'clear-history';
      clearBtn.addEventListener('click', () => {
        // The agent this list was drawn for: a Live refresh may drop it before the click, and that must not clear everyone's.
        clearActivityHistory(data.agent);
        renderFocusStage();
      });
      head.appendChild(clearBtn);
      list.appendChild(head);
      for (const h of entries.history) {
        list.appendChild(renderRailRow(h, {
          active: fs.historySelectedId === h.id,
          tab: 'activity',
          history: true,
        }));
      }
    }
    if (!entries.inProgress.length && (!entries.history.length || app.ui.obfuscate)) {
      list.appendChild(el('div', 'fs-rail-empty', 'Nothing here'));
    }
  }
  rail.appendChild(list);
  return rail;
}

// One press from All clear to this agent on the map.
function renderAgentJump(agent) {
  const ref = {id: agent.id, ws: agent.ws, env: t3Env(agent)};
  const row = el('div', 'fs-clear-agent');
  const go = el('button', 'fs-sec-btn', (H.sendEnabled(agent) ? 'Chat with ' : 'Show ') + agent.name);
  go.type = 'button';
  go.dataset.fsCtrl = 'open-agent';
  go.addEventListener('click', () => {
    const live = liveAgentOf(ref);   // a press holds back the redraw that would have dropped this button
    if (!live) renderFocusStage();
    else if (H.sendEnabled(live)) openChat(live.id);
    else H.openAgentOnMap(live);
  });
  row.appendChild(go);
  if (!agent.brain && agent !== scopedAgent()) row.appendChild(agentStatus(agent));   // which the header says of its own
  return row;
}

function renderAllClear(data) {
  const detail = el('div', 'fs-detail');
  const box = el('div', 'fs-all-clear');
  const circle = el('div', 'fs-clear-circle', '✓');
  circle.setAttribute('aria-hidden', 'true');
  if (fs.tab === 'chat') box.append(el('div', 'fs-clear-title', 'No conversations'));
  else box.append(circle, el('div', 'fs-clear-title', 'All clear'));
  const agent = !fs.next && (data.agent || liveAgentOf(fs.sentTo));
  if (agent && !agent.closed && !agent.win.closed) box.appendChild(renderAgentJump(agent));

  const actions = el('div', 'fs-clear-actions');
  const addJump = (tabId, label) => {
    const b = el('button', 'fs-sec-btn', label);
    b.type = 'button';
    b.addEventListener('click', () => {
      switchTab(tabId);
      focusActiveTab();
    });
    actions.appendChild(b);
  };
  if (fs.tab !== 'now' && data.activeNow.length > 0) {
    addJump('now', `Now (${data.activeNow.length})`);
  }
  const backlogCnt = data.activeBacklog.length + data.activeWork.length;
  if (fs.tab !== 'backlog' && backlogCnt > 0) {
    addJump('backlog', `Backlog (${backlogCnt})`);
  }
  if (fs.tab !== 'fyi' && data.scopeAck.length > 0) {
    addJump('fyi', `FYI (${data.scopeAck.length})`);
  }
  const back = el('button', 'fs-pri-btn', 'Back to Map');
  back.type = 'button';
  back.addEventListener('click', () => H.closePopover(true));
  actions.appendChild(back);
  box.appendChild(actions);
  detail.appendChild(box);
  return detail;
}

function renderNestedTree(children, depth = 0) {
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
    btn.addEventListener('click', () => selectEntry(childKey, {resetDetailScroll: true}));
    li.appendChild(btn);
    const grandKids = activeChildrenOf(child);
    if (grandKids.length) {
      li.appendChild(renderNestedTree(grandKids, depth + 1));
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
const cardPrefix = (it, kind = 'task') => `Re: ${kind} ${it.id} - ${it.title}\n${replyTo(it)}\n\n`;

function resolvedCardFor(thread, title, agentId) {
  const at = typeof thread === 'string' ? thread.lastIndexOf('/') : -1;
  if (at <= 0) return null;
  return {source: thread.slice(0, at), id: thread.slice(at + 1), title: title || '', agentId: agentId ?? null};
}

function carryCardDraft(card, from = null) {
  if (!card) return;
  const target = messageKey(card);
  if (H.pendingSends.get(target)?.draft || messageDrafts.has(target)) return;
  const sources = [from && messageKey(from), cardKey('fyi', card)].filter(k => k && k !== target);
  for (const src of sources) {
    const pending = H.pendingSends.get(src);
    const draft = pending?.draft || messageDrafts.get(src) || H.composerDrafts.get(src) || '';
    if (!draft) continue;
    messageDrafts.set(target, draft);
    messageDrafts.delete(src);
    H.composerDrafts.delete(src);
    if (pending) {
      pending.draft = '';
      if (!isUnsettled(pending)) H.pendingSends.delete(src);
    }
    return;
  }
}

// Names the exact item and says what the message is not, for the agent that reads it.
function discussionPrefix(it, agent, tab) {
  const kind = tab === 'fyi' ? 'FYI' : it.bridge ? 'request' : 'task';
  return `Re: ${kind} ${itemKey(it)} - ${it.title}\n` +
    `Discussion only: not an answer, choice, approval or acknowledgment. The ${kind} stays open` +
    (it.chatOnly ? `, and its decision is made directly in ${hostName(agent)}` : '') + '.\n' + (it.bridge ? '' : replyTo(it) + '\n') + '\n';
}

// Opens the reply that a part comes from; null without an agent, or with one that has closed.
const wholeReply = agent => agent && canChatAgent(H.agentInView(agent.id)) ? id => openChat(agent.id, id) : null;

// What he and this agent said about the item, as the last part of its card; null where there can be nothing.
const cardTalk = (it, agent, options = {}) => mountTalk(agent || wroteWith(it), threadOf(it), {whole: wholeReply(agent), ...options});
// Whom he last wrote to about it, where its agent has closed: the app still has what was said.
function wroteWith(it) {
  const talk = it.talk || talks().filter(t => t.thread === threadOf(it)).sort((a, b) => lastWord(b) - lastWord(a))[0];
  return talk ? {id: talk.agent, env: talk.env, host: hostOfId(talk.agent), name: 'The agent'} : null;
}

// The message on an item's card that is not sent yet: its words, and the state that holds its image.
function unsentMessage(key) {
  const state = H.pendingSends.get(key);
  return {state, words: (state?.draft ?? messageDrafts.get(key) ?? '').trim(), image: state?.screenshot || null, preparing: !!state?.screenshotPending};
}

// An accepted message or answer stands in the conversation on its card, also when that card is in Activity by then.
function noteTalk(it, req, result, kind, hash) {
  const {to} = req;
  noteSent({id: to.id, env: to.env}, req.chat || threadOf(it), {request: req.id, text: req.text, kind, hash, status: sentStatus(result),
    screenshot: !!req.attached, attachment: req.attachment || '', preview: req.preview || null});
}

const wrote = key => { const {words, image, preparing} = unsentMessage(key); return !!words || !!image || preparing; };

// The field of a card and what leaves it as a message: the discussion of an open item, or the follow-up on an answered one.
// `tab` is the list the item belongs to; `change` runs whenever the delivery state may have moved. `pins` are the pinnedNotes
// that go along. The caller calls sync() once its own controls exist, and edited() when a pin changes.
// A task card answers with the same words. Its buttons are the `row` below the field, where it places `send`. `onEnter`: Enter
// answers there. Nothing is sent while `held()`: the words are on their way with an answer or a reply. `spent`: they may have
// arrived with one, so only an edit, told to `edit`, makes them new.
function renderMessageBox(it, {agent, href, tab, change = () => {}, pins = null, held = () => false, spent = () => false, edit = () => {}, row = null, onEnter = null, accepted = () => {}, cardKind = 'task', closedCard = false}) {
  const key = itemKey(it), deliveryKey = messageKey(it), open = tab !== 'activity' && !closedCard;
  const state = H.pendingSends.get(deliveryKey) || {keepFailed: true, draft: messageDrafts.get(deliveryKey) || ''};
  state.keepFailed = true;
  // A new chat gets its id from his words as it goes out. Until then the field counts one of the same length.
  const prefix = it.fresh ? '' : it.talk ? chatLines(threadOf(it), it.title) : open ? discussionPrefix(it, agent, tab) : cardPrefix(it, cardKind);
  const linesFor = (words, chat) => it.fresh ? openingLines(chat || chatId(words)) : prefix;
  // On a decision card a question leaves its Asked mark. It is saved, so a chat-only task never gets one.
  const marksAsked = open && tab !== 'fyi' && !it.chatOnly && !isReadOnlyItem(it) && !!it.content_hash &&
    !!(it.choices?.length || it.actions?.length);
  // A chat-only task's messages are kept nowhere. One about a bridge has no card that an agent could look up.
  function recordOf(words, chat) {
    if (it.chatOnly) return null;
    if (chat) return {kind: 'thread', name: agent.name, words, thread: chat};
    if (it.bridge) return {kind: 'chat', name: agent.name, words};
    const asked = replySummary(words.trim() ? 'Asked: ' + words.trim() : (state.screenshot?.kind === 'file' ? 'Asked (file)' : 'Asked (screenshot)'));
    return cardRecord(it, agent, open ? 'discussion' : 'follow-up', words, marksAsked ? {mark: {kind: 'ask', choice: '', summary: asked}} : {});
  }
  const box = el('div', 'fs-message');

  const chatting = !!(it.talk || it.fresh);
  if (open && !chatting && (it.chatOnly || !row)) box.appendChild(el('div', 'fs-message-label', it.chatOnly ? 'Discussion only' : 'Discussion'));

  const form = el('form', 'fs-note-row fs-followup-row');
  const input = el('textarea', 'card-note-in fs-followup-in'), label = open && !chatting ? (onEnter ? 'Discuss' : 'Discuss ↵') : 'Send ↵';
  input.rows = 1;
  input.value = state.draft || '';
  input.placeholder = onEnter ? 'Answer...' : open ? `Message ${agent.name}...` : `Send follow-up to ${agent.name}...`;
  input.setAttribute('aria-label', onEnter ? 'Answer' : open ? `Message ${agent.name}` : `Follow-up to ${agent.name}`);
  input.dataset.tierControl = 'message:' + key;
  keepsField(input, deliveryKey);
  // On an open item the primary button is the answer, the acknowledgment or the link to the app.
  const send = el('button', open && !chatting ? 'fs-sec-btn' : 'fs-pri-btn', label);
  send.type = onEnter ? 'button' : 'submit';
  send.dataset.tierControl = 'message-send:' + key;
  form.classList.toggle('with-row', !!row);

  // A pasted image or attached file is written to disk to be sent, so a chat-only task takes words alone.
  let attachment = null;
  if (!it.chatOnly) {
    const imageScope = cardScope(it);
    if (!inFlight(state)) keepScreenshotFor(state, imageScope);
    attachment = cardScreenshot(input, deliveryKey, state, agent, imageScope, () => sync(), held, form);
  }
  if (attachment?.button) attachment.button.dataset.tierControl = 'attach:' + key;
  if (row) {
    const left = row.querySelector('.fs-foot-left');
    if (attachment?.button && left) left.append(attachment.button);
    else if (attachment?.button) row.prepend(attachment.button);
    form.append(input, row);
  } else {
    form.append(input);
    if (attachment?.button) form.append(attachment.button);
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

  const tooLong = () => new TextEncoder().encode(linesFor(input.value) + input.value + (pins?.text() || '')).length > 8192;

  function syncLock() {
    input.readOnly = H.deliveryLocked(state) || held();
    send.disabled = !!state.busy || !!state.request || held() || spent() || tooLong() || !!state.screenshotPending ||
      (!input.value.trim() && !state.screenshot);
  }

  function sync({resetDraft = false} = {}) {
    if (resetDraft) input.value = '';
    const over = tooLong(), busy = !!state.busy;
    syncLock();
    send.textContent = H.syncStopped(stopped, state, agent) ? resumeLabel(label) : label;
    send.hidden = !!state.uncertain;
    attachment?.draw();
    checkBtn.hidden = !H.canCheck(state);
    checkBtn.disabled = busy;
    if (failOpen) failOpen.hidden = !state.failed && !state.uncertain;
    notice.textContent = over ? 'Over 8192 bytes' : noticeText(state.notice, app.ui.obfuscate);
    status.hidden = !notice.textContent && checkBtn.hidden && (!failOpen || failOpen.hidden);
    change();
  }

  state.render = opts => {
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
      focusFailedItem(tab, key, state.notice, href, agent.name, true);
    }
  };

  async function accept(result) {
    const req = H.clearAcceptedSend(deliveryKey, state);
    noteSentTo(req?.to, req?.target);
    messageDrafts.delete(deliveryKey);
    if (req && !it.chatOnly && H.sentAvailable()) {
      void recordSent({
        id: req.id, name: req.name, target: sentTarget(req.target, agent), text: req.text,
        status: sentStatus(result), context: req.context, subject: req.subject, attached: req.attached,
        attachment: req.attachment,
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
    state.render?.({resetDraft: true});
    refreshAfterReply();
    if (req && marksAsked && !notStarted) {
      if (result.settled !== false) replyRecorded();
    }
    setTimeout(refresh, 400);
  }

  // The item may have been revised, closed or handed to another agent while typing held back the redraw.
  function itemChanged() {
    if (chatting || closedCard) return false;
    const live = currentItem(key);
    return !live || messageKey(live) !== deliveryKey || live.content_hash !== it.content_hash;
  }
  function reviewAgain() {
    showFocusToast('Item changed; review before sending');
    if (box.contains(document.activeElement)) box.closest('.fs-card')?.focus({preventScroll: true});
    refreshAfterReply();
  }

  // A changed message is a new one, except while the last can still be settled: then nothing about it may change.
  function edited() {
    if (H.deliveryLocked(state)) return;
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
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!e.repeat) form.requestSubmit();   // a held Enter that came to this field must not send the saved draft
    }
  });
  if (!it.fresh) leaveOnEscape(input, state);   // New chat closes at once, and keeps it all
  form.addEventListener('submit', e => {
    e.preventDefault();
    (onEnter || sendMessage)();
  });
  if (onEnter) send.addEventListener('click', sendMessage);
  async function sendMessage() {
    const words = input.value, text = words + (pins?.text() || ''), dropPins = pins?.take(), image = state.screenshot;
    if (!H.sendEnabled(agent) || state.busy || state.request || held() || spent() || state.screenshotPending || (!words.trim() && !image) || tooLong()) return;
    if (itemChanged()) { reviewAgain(); return; }
    const warned = H.stoppedShown(stopped), to = pressedFor(agent);
    state.busy = true;
    state.obfuscated = false;
    state.draft = words;
    H.pendingSends.set(deliveryKey, state);
    sync();
    syncFocusPendingAcks();
    await H.resolveForSend(state, agent, warned);
    const changed = itemChanged();
    if (changed || !state.target || state.obfuscated || !H.sendEnabled(agent) || state.screenshot !== image) {
      state.busy = false;
      if (changed || !(state.failed || H.isStopped(state, agent)) || app.ui.obfuscate || state.obfuscated) H.releasePending(deliveryKey, state);
      if (changed) { reviewAgain(); return; }
      state.render?.();
      showStopped(state, agent, tab, key, href, true);
      return;
    }
    const chat = it.fresh ? chatId(words) : it.talk ? threadOf(it) : null;
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target, chat,
      name: agent.name, text, dropPins, subject: it.fresh ? chatTitle(words, chat) : it.title || it.id || '',
      record: recordOf(text, chat), preview: image?.preview || null,
      context: chatting ? 'Agents Map · Chat' : tab === 'fyi' ? 'Agents Map · FYI discussion' : open ? 'Agents Map · Task discussion' : cardKind === 'FYI' ? 'Agents Map · FYI follow-up' : 'Agents Map · Task reply',
      attached: !!image, attachment: image?.kind === 'file' ? image.name : '', allowResume: warned, to,
      // The server refuses a revision that is no longer current. It keeps none of this, and does not look up FYIs.
      task: open && tab !== 'fyi' && it.content_hash ? {source: it.source, id: it.id, hash: it.content_hash} : null,
    };
    if (await H.submitDelivery(deliveryKey, state, linesFor(words, chat) + text, accept, key, image)) {
      showStopped(state, agent, tab, key, href, true);
    }
    syncFocusPendingAcks();
  }
  checkBtn.addEventListener('click', () => {
    if (H.sendEnabled(agent)) H.checkDelivery(deliveryKey, state, accept, lockedNotice(agent));
  });
  return {box, send, sync, syncLock, edited, locked: () => H.deliveryLocked(state)};
}

// Tells the agent that an answer no longer counts. It is withdrawn already, so nothing depends on this line arriving, and
// it never waits in the card's field: what stands there can go out as his answer.
const reopening = new Map();   // itemKey -> that line on its way: a new answer waits for it, so it cannot arrive before
async function tellReopened(it, agent, href) {
  if (!H.sendEnabled(agent)) {
    flash('Task reopened; agent not told');
    return;
  }
  const ownKey = 'reopen:' + messageKey(it), said = (optimisticallyResolved.get(itemKey(it)) || it.reply)?.summary;
  const words = `I take back my answer${said ? ': "' + said + '"' : ''}. Don't act on it. This task is open again.`;
  const state = {busy: true, obfuscated: false}, to = pressedFor(agent);
  H.pendingSends.set(ownKey, state);
  await H.resolveForSend(state, agent, false);
  if (state.target && !state.obfuscated && H.sendEnabled(agent)) {
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target, name: agent.name, text: words, subject: it.title || it.id || '',
      context: 'Agents Map · Task reply', attached: false, allowResume: false, to, task: null, record: cardRecord(it, agent, 'withdrawal', words),
    };
    let taken = false;
    await H.submitDelivery(ownKey, state, cardPrefix(it) + words, result => {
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

/* ---------- Focus Stage: conversations, and New chat ---------- */
const chatTitles = new Map();   // talkKey -> a chat's first line or a closed card's title, as far as this page knows
const untitled = new Set();     // those the server had none for
const freshTalks = new Map();   // talkKey -> a chat that this page began, until the map lists it
const rowTalks = new WeakMap(); // row -> {it, history, fresh}: what its mark is for
const lastWord = t => Math.max(t?.asked || 0, t?.replied || 0);

// The name of what the user and the agent say about this item: a chat's own, or its card.
const threadOf = it => it.talk ? it.talk.thread : itemKey(it);
// The map's entry for it, with its times; null where he wrote nothing. A past item is known by its card.
function talkFor(it, history = false) {
  const agent = history ? it.agentId : it.talk?.agent || it.agentId;
  if (!agent) return null;
  const env = history ? it.agentEnv : it.talk ? it.talk.env || '' : t3Env(app.model.allById.get(agent)), thread = history ? it.key : threadOf(it);
  return talks().find(t => t.thread === thread && t.agent === agent && (t.env || '') === (env || '')) || null;
}

// A conversation that is not about an open card: a chat, or a card that is done. No collection id can hold a colon.
function chatItem(talk, title = '') {
  const known = app.model.allById.get(talk.agent), agent = known && t3Env(known) === (talk.env || '') ? known : null;
  const id = talk.thread.split('/').pop();
  return {
    talk, source: 'talk:' + encodeURIComponent(JSON.stringify([talk.agent, talk.env || ''])), id: talk.thread,
    title: title || chatTitles.get(talkKey(talk)) || loadActivityHistory().find(h => h.key === talk.thread)?.title || chatTitle('', id) || 'Chat',
    agentId: agent?.id ?? null, closedAgentId: agent ? null : talk.agent, agentName: agent?.name ?? '',
    agentAbbr: agent?.abbr ?? '', agentCliClass: agent?.cliClass ?? '', projectName: agent ? groupOf(agent.win.id)?.name || agent.win.name : '',
  };
}

// Every conversation he wrote in, the latest first. A closed one is back while it has something new, and stays as long as
// it is open here. A card that is open is listed as that card.
function listTalks(agent, inScope) {
  const listed = talks(), known = new Set(listed.map(talkKey));
  for (const key of freshTalks.keys()) if (known.has(key)) freshTalks.delete(key);
  const all = app.ui.obfuscate ? [] : [...freshTalks.values(), ...listed];
  return all.filter(t => !t.closed || isUnread(t) || (t.awaited && t.thread.includes('/')) || (fs.tab === 'chat' && isSameTalk(fs.talk, t)))
    .sort((a, b) => lastWord(b) - lastWord(a))
    .map(t => {
      const card = t.thread.includes('/') ? currentItem(t.thread) : null;
      return card?.agentId === t.agent ? card : chatItem(t, card?.title);
    })
    .filter(it => agent ? it.agentId === agent.id
      : inScope(!it.agentId || app.model.byId.has(it.agentId) ? it : {...it, agentId: null, closedAgentId: it.agentId}));
}
// A chat that becomes a task keeps its short id.
const isSameTalk = (was, t) => !!was && was.agent === t.agent && was.env === (t.env || '') && was.id === t.thread.split('/').pop();

// The conversation on show stays on show when its card closes or when it becomes a task, and what stands in its field goes along.
const talkOf = it => talkFor(it) || it.talk;
const followTalk = ordered => fs.selectedKey && fs.talk && ordered.find(it => talkOf(it) && isSameTalk(fs.talk, talkOf(it))) || null;
function keepTalk(cur) {
  const was = fs.talk, talk = cur && talkOf(cur);
  if (!talk) return;
  const draftItem = cur.talk?.thread.includes('/') ? resolvedCardFor(cur.talk.thread, cur.title, cur.agentId) || cur : cur;
  const draft = messageKey(draftItem);
  if (was && was.draft !== draft && isSameTalk(was, talk) && messageDrafts.has(was.draft) && !messageDrafts.has(draft)) {
    messageDrafts.set(draft, messageDrafts.get(was.draft));
    messageDrafts.delete(was.draft);
  }
  fs.selectedKey = itemKey(cur);
  fs.talk = {agent: talk.agent, env: talk.env || '', id: talk.thread.split('/').pop(), draft};
}

// Titles are asked for when a chat is listed that this page can't name.
async function askTitles() {
  const missing = talks().filter(t => !(t.thread.includes('/') && currentItem(t.thread)) && !chatTitles.has(talkKey(t)) && !untitled.has(talkKey(t)));
  if (!missing.length) return;
  for (const t of missing) untitled.add(talkKey(t));
  let chats;
  try { ({chats} = await listChats()); } catch { return; }
  if (app.ui.obfuscate || !Array.isArray(chats)) return;
  for (const chat of chats) if (chat.title) chatTitles.set(talkKey(chat), chatTitle(chat.title));
  if (isFocusStageOpen() && fs.tab === 'chat') H.refreshFocusStage();
}

/* ----- something new ----- */
const unreadCount = data => data.chats.filter(it => isUnread(talkFor(it))).length;
export const unreadTalks = inScope => listTalks(null, inScope).filter(it => isUnread(talkFor(it))).length;

// Marks come and go in place, also while something else holds back a redraw.
function syncMarks() {
  if (!isFocusStageOpen()) return;
  for (const row of $('popover').querySelectorAll('.fs-row')) {
    const {it, history, fresh} = rowTalks.get(row);
    row.classList.toggle('ack-unseen', fresh || isUnread(talkFor(it, history)));
  }
  const groupCnts = $('popover').querySelectorAll('[data-fyi-group-cnt]');
  if (groupCnts.length) {
    const byKey = new Map(visibleTabEntries(getTabData(), 'fyi').groups.map(g => [g.key, g]));
    for (const cnt of groupCnts) {
      const g = byKey.get(cnt.dataset.fyiGroupCnt);
      cnt.classList.toggle('unseen', !!g && g.items.some(it => isFreshAck(it) || isUnread(talkFor(it))));
    }
  }
  const count = $('popover').querySelector('[data-fs-tab=chat] .fs-tab-cnt'), unread = unreadCount(getTabData());
  if (!count) return;
  count.textContent = String(unread);
  count.hidden = !unread;
}
export function sawTalk(t, until) {
  if (!markSeen(t, until)) return;
  syncMarks();
  H.syncRepliesPill();
}

/* ----- one chat ----- */
function renderChatDetail(it) {
  const {talk} = it, agent = app.model.allById.get(it.agentId), href = agent ? agentLink(agent) : null, isChat = !talk.thread.includes('/');
  const detail = el('div', 'fs-detail fs-card fs-one-chat');
  detail.dataset.itemKey = itemKey(it);
  detail.tabIndex = -1;
  const scroll = detail.appendChild(el('div', 'fs-scroll'));
  scroll.appendChild(renderCardTop(it, {facts: talk.closed ? [fact(isChat ? 'Closed' : 'Resolved')] : []}));
  if (!agent) scroll.appendChild(el('p', 'fs-sub', 'This agent is no longer on the map'));
  const said = cardTalk(it, agent);
  if (said) scroll.appendChild(said);
  if (!isChat) {
    const card = resolvedCardFor(talk.thread, it.title, it.agentId);
    if (card) detail.dataset.cardKey = itemKey(card);
    const cardKind = talk.fyi || loadActivityHistory().find(h => h.key === talk.thread)?.kind === 'fyi' ? 'FYI' : 'task';
    if (!app.ui.obfuscate && H.sendEnabled(agent) && card) {
      carryCardDraft(card, it);
      const foot = detail.appendChild(el('div', 'fs-foot')), row = el('div', 'fs-foot-actions');
      row.appendChild(el('div', 'fs-foot-left'));
      const right = row.appendChild(el('div', 'fs-foot-right'));
      const message = renderMessageBox(card, {agent, href, tab: 'activity', cardKind, closedCard: true, row});
      right.appendChild(message.send);
      foot.appendChild(message.box);
      message.sync();
      return detail;
    }
    const kept = card ? keptWords({message: messageKey(card), fyi: cardKey('fyi', card)}) : [];
    if (kept.length) detail.appendChild(el('div', 'fs-foot')).append(...kept);
    return detail;
  }

  const foot = detail.appendChild(el('div', 'fs-foot')), row = el('div', 'fs-foot-actions');
  const left = row.appendChild(el('div', 'fs-foot-left')), right = row.appendChild(el('div', 'fs-foot-right'));
  const close = el('button', 'fs-quiet-btn', 'Close');
  close.type = 'button';
  close.dataset.tierControl = 'close-chat:' + itemKey(it);
  close.hidden = !!talk.closed;
  close.addEventListener('click', () => endChat(it, close));
  left.appendChild(close);
  const message = H.sendEnabled(agent) ? renderMessageBox(it, {agent, href, tab: 'chat', row,
    change: () => { close.disabled = hasActiveDelivery(messageKey(it)); },
    accepted: () => { if (talk.closed) showChat({...talk, asked: Date.now() / 1000, closed: false}, it.title); }}) : null;
  if (message) {
    right.appendChild(message.send);
    foot.appendChild(message.box);
    message.sync();
  } else foot.appendChild(row);
  return detail;
}

async function endChat(it, button) {
  const {talk} = it;
  button.disabled = true;
  try { await closeChat(talk.agent, talk.env, talk.thread); }
  catch (error) {
    button.disabled = false;
    showFocusToast('Not closed: ' + error.message);
    return;
  }
  talk.closed = true;
  freshTalks.delete(talkKey(talk));
  recordActivityHistory({key: talk.thread, kind: 'chat', title: it.title, outcome: 'Closed', agentId: talk.agent, agentEnv: talk.env,
    agentName: it.agentName, agentAbbr: it.agentAbbr, agentCliClass: it.agentCliClass, projectName: it.projectName});
  if (fs.tab === 'chat' && fs.selectedKey === itemKey(it)) {
    fs.selectedKey = findNextKey(getTabData(), 'chat', itemKey(it));
    fs.talk = null;
  }
  refreshAfterReply();
  refresh();
}

// The conversation of this chat, open to go on with.
function showChat(talk, title) {
  if (title) chatTitles.set(talkKey(talk), title);
  freshTalks.set(talkKey(talk), talk);
  if (!isFocusStageOpen()) return;
  const it = chatItem(talk);
  fs.compose = fs.chatFrom = fs.talk = null;
  fs.whole = false;
  fs.tab = 'chat';
  fs.project = 'All';
  fs.selectedKey = itemKey(it);
  fs.historySelectedId = null;
  if (fs.agentId && fs.agentId !== talk.agent) fs.agentId = null;
  setActiveTabMeta('chat');
  renderFocusStage();
  focusMessage();
}

/* ----- New chat: whom he writes to, and the field ----- */
const TILES = 6;
const agentRef = agent => ({id: agent.id, env: t3Env(agent)});
const launchRef = win => ({launch: true, project: win.project_id, winId: win.id, env: win.env || ''});
// The agents that can be written to now.
const chatAgents = () => [...app.model.allById.values()].filter(a => H.sendEnabled(a) && H.agentInView(a.id));
// Connected T3 Code projects that can start a fresh session in this View.
const launchAvailable = win => !app.ui.obfuscate && !app.graph?.demo && app.graph?.send_hosts?.t3code === true &&
  !!win && win.host === 't3code' && win.can_launch === true && !!win.project_id;
function launchableProjects() {
  if (app.ui.obfuscate || app.graph?.demo || app.graph?.send_hosts?.t3code !== true || !app.model) return [];
  const label = w => groupOf(w.id)?.name || w.name;
  return app.model.wins.filter(launchAvailable)
    .sort((a, b) => label(a).localeCompare(label(b)) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
const projectHasOpenAgent = win => !!win && (win.has_open_agent === true ||
  app.model.allAgents.some(a => a.win.id === win.id && !a.closed && !a.brain));

// What kept the last one from going out says nothing about the next agent or project.
function forgetRefusal() {
  const key = messageKey({fresh: true}), state = H.pendingSends.get(key);
  if (state && !state.uncertain && !H.deliveryLocked(state)) {
    H.forgetOutcome(key, state);
    delete state.launchPending;
  }
}

// What he left in it stays with the agent or project he wrote it to, also after a reload. The agent of the open card would get it otherwise.
function writeTo(agent) {
  fs.compose = agent ? agentRef(agent) : {};
  store('session', WRITTEN_TO, agent ? fs.compose : null);
}
function writeToLaunch(win) {
  fs.compose = win ? launchRef(win) : {};
  store('session', WRITTEN_TO, win ? fs.compose : null);
}

function openNewChat(agent) {
  H.closeSnoozePicker(false);
  forgetRefusal();
  const {state, words, image, preparing} = unsentMessage(messageKey({fresh: true}));
  const to = (words || image || preparing || state?.request || state?.busy || state?.uncertain) && store('session', WRITTEN_TO);
  if (to) fs.compose = to;
  else writeTo(agent && H.sendEnabled(agent) ? agent : null);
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
  input.placeholder = `New session in ${launchWin.name}...`;
  input.setAttribute('aria-label', `New session in ${launchWin.name}`);
  input.dataset.tierControl = 'message:' + key;
  keepsField(input, deliveryKey);
  const send = el('button', 'fs-pri-btn', 'Start session ↵');
  send.type = 'submit';
  send.dataset.tierControl = 'launch-send:' + launchWin.project_id;
  form.append(input, row);

  const imageScope = cardScope(it);
  if (!inFlight(state)) keepScreenshotFor(state, imageScope);
  const attachment = screenshotControl(input, state, {
    enabled: () => launchAvailable(launchWin), locked: () => inFlight(state), change: () => sync(),
    onPaste: () => H.stageScreenshot(deliveryKey, state, imageScope),
  });
  const status = el('div', 'card-send-status');
  const notice = el('span');
  notice.setAttribute('role', 'status');
  status.append(notice);
  box.append(attachment.box, status, form);

  const tooLong = () => new TextEncoder().encode(input.value).length > 8192;

  function sync({resetDraft = false} = {}) {
    if (resetDraft) input.value = '';
    const over = tooLong(), busy = !!state.busy;
    input.readOnly = H.deliveryLocked(state);
    send.disabled = busy || !launchAvailable(launchWin) || over || !!state.screenshotPending ||
      (!input.value.trim() && !state.screenshot);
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

  input.addEventListener('input', () => {
    state.draft = input.value;
    if (input.value) messageDrafts.set(deliveryKey, input.value);
    else messageDrafts.delete(deliveryKey);
    if (!H.deliveryLocked(state)) {
      H.forgetOutcome(deliveryKey, state);
      delete state.launchPending;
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
    const words = input.value, image = state.screenshot;
    if (state.busy || state.screenshotPending || (!words.trim() && !image) || tooLong() || !launchAvailable(launchWin)) return;
    const prev = state.launchPending;
    const sameRetry = prev && prev.project === launchWin.project_id && prev.env === (launchWin.env || '') &&
      prev.text === words && prev.screenshot === (image?.base64 || null);
    const requestId = sameRetry ? prev.requestId : H.requestId();
    const sameLaunchTarget = () => !!fs.compose?.launch && fs.compose.project === launchWin.project_id &&
      (fs.compose.env || '') === (launchWin.env || '');
    state.busy = true;
    state.failed = false;
    state.uncertain = false;
    state.notice = '';
    state.draft = words;
    H.pendingSends.set(deliveryKey, state);
    sync();
    let res = null, errNotice = '', uncertain = false;
    try {
      res = await launchSession({
        project: launchWin.project_id, env: launchWin.env || '', text: words, request_id: requestId,
        screenshot: image?.base64 || null,
      });
    } catch (err) {
      errNotice = err.status === 0 ? 'Map server is not running' : err.message || 'Could not start session';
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
      store('session', WRITTEN_TO, null);
      await refresh();
      if (!H.agentInView(res.agent_id)) {
        await new Promise(done => setTimeout(done, 250));
        await refresh();
      }
      if (isFocusStageOpen() && !app.ui.obfuscate && sameLaunchTarget() && H.agentInView(res.agent_id)) {
        openChat(res.agent_id);
      } else if (!app.ui.obfuscate) {
        if (sameLaunchTarget()) {
          fs.compose = null;
          if (isFocusStageOpen()) renderFocusStage();
        }
        showFocusToast('Started session in ' + launchWin.name);
      }
      return;
    }
    state.busy = false;
    state.failed = true;
    if (res?.status === 'uncertain' || uncertain) {
      state.uncertain = true;
      state.launchPending = {requestId, project: launchWin.project_id, env: launchWin.env || '', text: words, screenshot: image?.base64 || null};
    } else {
      state.uncertain = false;
      delete state.launchPending;
    }
    state.notice = errNotice || launchNotice(res?.reason) || 'Could not start session';
    if (isFocusStageOpen()) state.render?.();
    else if (!app.ui.obfuscate) flash(launchWin.name + ': ' + state.notice, null, 15000, {sensitive: true});
  });
  return {box, send, sync};
}

function renderNewChat() {
  const agents = chatAgents(), projects = launchableProjects();
  const launchWin = fs.compose.launch
    ? projects.find(w => w.project_id === fs.compose.project && (w.env || '') === (fs.compose.env || '')) || null
    : null;
  const agent = !fs.compose.launch
    ? agents.find(a => a.id === fs.compose.id && t3Env(a) === fs.compose.env) || null
    : null;
  const pick = to => {
    forgetRefusal();
    writeTo(to);
    renderFocusStage();
    focusMessage();
  };
  const pickLaunch = win => {
    forgetRefusal();
    writeToLaunch(win);
    renderFocusStage();
    focusMessage();
  };
  const detail = el('div', 'fs-detail fs-card fs-start-chat');
  detail.tabIndex = -1;
  const scroll = detail.appendChild(el('div', 'fs-scroll'));
  scroll.appendChild(el('div', 'fs-title-row')).appendChild(el('h2', 't-reason fs-title', 'New chat'));
  const tiles = chatTiles(agents, agent);
  if (tiles.length) {
    const grid = scroll.appendChild(el('div', 'fs-pick'));
    for (const to of tiles) {
      const tile = grid.appendChild(el('button')), words = el('span'), disc = cliDiscEl(to.abbr, to.cliClass, true);
      tile.type = 'button';
      tile.dataset.tierControl = 'chat-to:' + to.id;
      tile.setAttribute('aria-pressed', String(to === agent));
      words.append(el('b', '', to.name), el('small', '', [groupOf(to.win.id)?.name || to.win.name, app.ui.multiHost && hostName(to)].filter(Boolean).join(' · ')));
      if (disc) tile.appendChild(disc);
      tile.appendChild(words);
      tile.addEventListener('click', () => pick(to));
    }
  }
  if (agents.length > tiles.length) {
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
      btn.dataset.tierControl = 'launch-in:' + win.project_id;
      btn.setAttribute('aria-pressed', String(win === launchWin));
      const words = el('span', 'fs-launch-name'), group = groupOf(win.id)?.name;
      words.append(el('b', '', win.name));
      if (group && group !== win.name) words.append(el('small', '', group));
      btn.append(el('span', 'fs-launch-plus', '+'), words);
      if (projectHasOpenAgent(win)) btn.append(el('span', 'fs-launch-tag', 'open agent'));
      btn.addEventListener('click', () => pickLaunch(win));
    }
  }

  const it = {fresh: true, source: 'new-chat', id: 'new', title: 'New chat', agentId: agent?.id ?? null};
  const foot = detail.appendChild(el('div', 'fs-foot')), row = el('div', 'fs-foot-actions');
  const left = row.appendChild(el('div', 'fs-foot-left')), right = row.appendChild(el('div', 'fs-foot-right'));
  const cancel = left.appendChild(el('button', 'fs-quiet-btn', 'Cancel'));
  cancel.type = 'button';
  cancel.dataset.tierControl = 'chat-cancel';
  const leave = () => {   // his words wait for the next time
    fs.compose = null;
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
  const syncPickers = () => {
    const locked = hasActiveDelivery(messageKey(it));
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
    if (fs.compose) showChat(talk, req.subject);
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
  if (shown && it.chatOnly) add('Chat only');
  if (it.tier === 'later' && it.stale) add(formatRecordDay(it.recordDate) + ' · stale', 'reason-chip stale');
  return facts;
}

function renderTaskDetail(it, ancestors = []) {
  if (it.tier === 'team') it = {...it, choices: []};   // left over from a decision that is now being carried out
  const popover = $('popover');
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const readOnly = isReadOnlyItem(it) || !!it.gone;
  const editable = !readOnly && H.sendEnabled(agent);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  const deliveryKey = cardKey('task', it);
  const state = H.pendingSends.get(deliveryKey) || {keepFailed: true};
  state.panel = popover;
  // An unsent answer waits for the task to ask again. What he has written or pinned is part of it.
  const pinsKey = it.gone?.message || messageKey(it);
  const syncRevision = () => H.syncCardRevision(it, deliveryKey, state, hasPins(pinsKey) || (!hasActiveDelivery(pinsKey) && wrote(pinsKey)));
  if (!readOnly) syncRevision();

  const detail = el('div', 'fs-detail fs-card' + (it.snoozedUntil ? ' snoozed' : ''));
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

  scroll.appendChild(renderCardTop(it, {facts: it.gone ? [fact(it.gone.state, 'reason-chip')] : taskFacts(it), tools: [copyTool(it), roadmapTool(it), pageTool(it)],
    beside: renderVersionSwitch(it, key, () => renderFocusStage())}));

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

  function clearFailed() {
    H.forgetOutcome(deliveryKey, state);
    syncRevision();
    if (!choices.length) H.cardChoices.delete(deliveryKey);   // with nothing to pick, an edit is the review
  }
  function pick(choiceKey) {
    clearFailed();
    H.cardChoices.set(deliveryKey, choiceKey);
    renderFocusStage();
  }

  // Whose picture is in view. It stays, with the notes pinned to it, when writing takes the pick away.
  const shown = selectedChoice() || (changed() ? null : recommended);
  const choosable = editable && !it.chatOnly;   // a chat-only task shows its choices to read
  // Where no option can be picked none looks picked, except in an answer that was sent, or perhaps sent.
  const choiceActive = choosable || locked || state.uncertain;

  // Rich declarative blocks (masked when obfuscated)
  if (!app.ui.obfuscate) {
    const kpis = renderMetricsGrid(it.metrics);
    if (kpis) scroll.appendChild(kpis);
    let hero = null;
    if (isVisualGrid(it)) {
      const grid = renderVisualChoiceGrid(it, key, {
        editable: choosable,
        selectedKey: choiceActive ? selectedChoice()?.key : null,
        locked,
        onSelect: pick,
      });
      if (grid) scroll.appendChild(grid);
    } else if (hasHeroPreview(it)) {
      hero = renderHeroPreview(it, key, {
        editable: editable || !!it.gone,
        selectedChoice: shown,
        // Pins are part of the message, so they are locked with it.
        locked: pinsLocked,
        onPinEdit: () => {
          if (!inFlight(state)) clearFailed();
          syncFooterState();
          message?.edited();
        },
        onPinChange: opts => {
          renderFocusStage();
          if (opts?.focusPin != null) {
            popover.querySelector(`.rc-pin-in[data-pin-index="${opts.focusPin}"]`)?.focus({preventScroll: true});
          }
        },
      });
      if (hero) scroll.appendChild(hero);
    }

    const checks = renderChecksList(it.checks);
    if (checks) scroll.appendChild(checks);
    const table = renderComparisonTable(it.table);
    if (table) scroll.appendChild(table);

    if (choices.length && !isVisualGrid(it)) {
      const rows = renderChoiceRows(it, key, {
        editable: choosable,
        selectedKey: choiceActive ? selectedChoice()?.key : null,
        locked,
        onSelect: pick,
      });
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

  // Recursive nested serves: sub-tasks
  const activeNested = activeChildrenOf(it);
  if (activeNested.length) {
    const nestWrap = el('div', 'fs-nested');
    nestWrap.appendChild(el('div', 'fs-nested-head', `Serves (${activeNested.length})`));
    nestWrap.appendChild(renderNestedTree(activeNested));
    scroll.appendChild(nestWrap);
  }

  detail.appendChild(scroll);

  // Sticky Footer
  const foot = el('div', 'fs-foot');
  const snoozeSlot = el('div', 'fs-snooze-slot');

  const prefix = cardPrefix(it);
  const tooLong = text => new TextEncoder().encode(prefix + text).length > 8192;

  const sel = selectedChoice();
  // The message field can hold the first words or no more: then another option is picked, or none. A redraw replaces the
  // field, so it waits for the end of an accent or a character that is still being composed.
  let composing = false;
  function messageChanged() {
    syncFooterState();
    if (detail.isConnected && !composing && selectedChoice() !== sel) renderFocusStage();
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
  const answers = editable && !it.chatOnly && !app.ui.obfuscate, isPlain = !choices.length && !actions.length;
  const message = H.sendEnabled(agent) && !it.gone ? renderMessageBox(it, {
    agent, href, tab: origTab, pins: pinnedNotes(pinsKey, activeHeroImage(it, key, shown)),
    change: messageChanged, held: () => !!state.taken && inFlight(state), spent: () => !!state.taken && !!state.uncertain,
    // An uncertain answer without words of his stays: these are not part of it.
    edit: () => { if (!state.uncertain || state.taken) clearFailed(); },
    row: actionsRow, onEnter: answers && isPlain ? () => { if (!primaryBtn.disabled) runSend(buildAnswer()); } : null,
  }) : null;
  if (message) footRight.appendChild(message.send);
  message?.box.addEventListener('compositionstart', () => { composing = true; });
  message?.box.addEventListener('compositionend', () => { composing = false; messageChanged(); });
  if (!readOnly && !(it.chatOnly && message)) foot.append(stopped, status);   // also what became of an answer whose owner has closed since

  if (!app.ui.obfuscate) {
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
            const nextKey = !fs.next && fs.tab === 'now' && fs.selectedKey === key ? nextAfterSnooze(key) : null;
            H.openSnoozePicker(snBtn, it, snoozeSlot, () => {
              if (fs.next) { snoozed(); return; }
              if (fs.tab !== 'now' || fs.selectedKey !== key) return;
              const entries = visibleTabEntries(getTabData(), 'now');
              const live = liveItem(key, app.model?.attention.allNow);
              const fallback = entries.active[0] || entries.snoozed.find(x => itemKey(x) !== key);
              const target = (nextKey && entries.ordered.some(x => itemKey(x) === nextKey)) ? nextKey : (fallback ? itemKey(fallback) : key);
              fs.selectedKey = target;
              if (!app.ui.obfuscate && live?.snoozedUntil) showFocusToast('Snoozed until ' + formatSnoozeUntil(live.snoozedUntil));
              renderFocusStage();
              if (target !== key) {
                const detailScroll = $('popover').querySelector('.fs-scroll');
                if (detailScroll) detailScroll.scrollTop = 0;
                $('popover').querySelector('.fs-card')?.focus({preventScroll: true});
              }
            });
          }
        });
        footLeft.prepend(snBtn, snoozeSlot);
      }
    }
  }

  // `asking`: the card still asks, so what was picked stays picked.
  function clearAnswer(asking = false) {
    if (!asking || !choices.length) H.cardChoices.delete(deliveryKey);
    clearPins(pinsKey);
    if (state.taken) {
      messageDrafts.delete(pinsKey);
      const box = H.pendingSends.get(pinsKey);
      if (box) H.clearAcceptedSend(pinsKey, box);
      state.taken = false;
    }
  }

  async function finalizeAcceptedTask(req, result) {
    const {to} = req;   // not `agent`: the task can be with another one by now
    noteSentTo(to, req.target);
    if (H.sentAvailable()) {
      void recordSent({
        id: req.id, name: to.name, target: sentTarget(req.target, to), text: req.text,
        status: sentStatus(result), context: 'Agents Map · Task reply', subject: req.subject, attached: req.attached,
        attachment: req.attachment,
      });
    }
    const message = acceptedText(result, to.name, to.host);
    if (!app.ui.obfuscate && !state.obfuscated) noteTalk(it, req, result, req.record.kind, it.content_hash);
    if (isSavedNotStarted(result)) {
      H.clearAcceptedSend(deliveryKey, state);
      clearAnswer(true);
      state.busy = false;
      warnNotStarted(deliveryKey, state, message, to);
      state.render?.({resetDraft: true});
      refreshAfterReply();
      setTimeout(refresh, 400);
      return;
    }
    state.busy = false;
    state.request = null;
    state.marking = true;
    state.notice = app.ui.obfuscate ? '' : message;
    // Being carried out by now, the task is something to read: it stays selected.
    if (fs.tab !== 'chat' && fs.selectedKey === key && !isReadOnlyKey(key)) fs.selectedKey = findNextKey(getTabData(), origTab, key);
    optimisticallyResolved.set(key, {
      hash: it.content_hash,
      summary: req.record.mark.summary,
      replied_at: new Date().toISOString(),
    });
    // Sending redrew this card, so find it by key: a focused note or pin would hold back the next card.
    const field = document.activeElement, card = field?.closest('.fs-card');
    if (card?.dataset.itemKey === key && field.matches('.card-note-in, .rc-pin-in')) card.focus({preventScroll: true});
    refreshAfterReply();
    const failed = result.settled === false;
    if (failed) optimisticallyResolved.delete(key);
    else replyRecorded();
    clearAnswer(failed);
    state.uncertain = false;
    state.marking = false;
    H.pendingSends.delete(deliveryKey);
    if (!app.ui.obfuscate) {
      recordActivityHistory({
        key, kind: 'task', title: req.subject, outcome: req.record.mark.summary,
        agentId: to.id, agentEnv: to.env, agentName: to.name, agentAbbr: to.abbr, agentCliClass: to.cliClass,
        projectName: to.projectName,
      });
      const told = arrived(key, message, {reopen: !failed, open: failed});   // its header says it, but not what he may have to act on
      if (!told || failed || result.recorded === false) {
        showFocusToast(message);
        flash(failed ? message + '; could not mark answered' : message,
          to.href ? {label: 'Open ' + to.name + ' ↗', href: to.href} : null, 15000, {sensitive: true});
      }
    }
    state.render?.({resetDraft: true});
    refreshAfterReply();
    setTimeout(refresh, 400);
  }

  async function runSend({kind, choiceKey = '', text, summary, words, said}) {
    const box = messageAlong(), image = box?.image;
    if (inFlight(state) || state.uncertain || box?.preparing || messageBusy() || !it.content_hash || (kind === 'choice' && !choiceKey) || (!text && !image) || tooLong(text) ||
        !H.sendEnabled(agent)) return;
    // Words typed for another version of the card: the first press says so, and the next one sends them. An option picked on
    // this version says he has seen it, for what goes out with that option.
    if (box?.words && wordsFor.get(pinsKey) !== it.content_hash && !(said.kind !== 'answer' && said.choice && ownPick()) && state.notice !== taskStaleNotice) {
      wordsFor.set(pinsKey, it.content_hash);
      showFocusToast(taskStaleNotice);
      return;
    }
    state.taken = !!(box?.words || image);
    if (state.taken) answeredInWords.set(pinsKey, it.content_hash);
    if (state.taken && box.state) H.forgetOutcome(pinsKey, box.state);
    const warned = H.stoppedShown(stopped), to = state.to = recipient(agent, it, href);
    if (sel) H.cardChoices.set(deliveryKey, sel.key);   // pressed, so picked, if it can't be sent
    state.obfuscated = false;
    state.busy = true;
    H.pendingSends.set(deliveryKey, state);
    syncFooterState();
    decided(it, {label: kind === 'choice' ? sel.label : said.action, words: box?.words, picture: kind === 'choice' ? sel.image?.url : '', check: checkAnswer});

    await reopening.get(key);
    await H.resolveForSend(state, agent, warned);
    if (!state.target || !H.sendEnabled(agent) || (image && box.state.screenshot !== image)) {
      state.busy = false;
      if (!(state.failed || H.isStopped(state, agent)) || app.ui.obfuscate || state.obfuscated) H.releasePending(deliveryKey, state);
      if (detail.isConnected) syncFooterState();
      else if (state.failed || !H.isStopped(state, agent)) focusFailedItem(origTab, key, failedText(state, agent.name), href, agent.name);
      else state.render?.();
      showStopped(state, agent, origTab, key, href);
      return;
    }

    const task = {source: it.source, id: it.id, hash: it.content_hash};
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target, task,
      name: agent.name, subject: it.title, text, attached: !!image, attachment: image?.kind === 'file' ? image.name : '', allowResume: warned, to,
      preview: image?.preview || null,
      record: cardRecord(it, agent, said.kind, words, {...said, stakes: it.stakes,
        mark: {kind, choice: choiceKey, summary: replySummary(summary) || 'Replied'}}),
    };

    if (await H.submitDelivery(deliveryKey, state, prefix + text, res => finalizeAcceptedTask(state.request, res), key, image)) {
      showStopped(state, agent, origTab, key, href);
    }
  }

  // What the message field holds goes along with an answer, unless it was sent, or perhaps sent, as a message.
  const messageBusy = () => !!H.pendingSends.get(pinsKey)?.busy;
  const messageAlong = () => message && !hasActiveDelivery(pinsKey) ? unsentMessage(pinsKey) : null;

  // The answer as his words alone. Where nothing else can be the answer, they need no name. The agent is also told which
  // option he had picked himself.
  function buildAnswer() {
    const box = messageAlong(), said = box?.words || '', pins = formatPinnedNotes(pinsKey, activeHeroImage(it, key, shown));
    const picked = ownPick() ? selectedChoice() : null;
    const isFile = box?.image?.kind === 'file';
    const beside = picked ? `\n\nOption selected on the card: ${picked.key} - ${picked.label}. ${said ? 'The words above are' : isFile ? 'The attached file is' : 'The screenshot is'} the answer.` : '';
    return {
      kind: 'reply', choiceKey: '', text: said || box?.image ? ((isPlain ? '' : 'Answer: ') + said).trim() + pins + beside : '',
      summary: said || (isFile ? box.image.name : 'Screenshot'), words: (said + pins).trim(), said: {kind: 'answer', choice: picked?.key || ''},
    };
  }

  // The answer as an option, or as one of the card's own buttons. What he wrote goes along as the note.
  function buildPayload(actionLabel = null) {
    const note = messageAlong()?.words || '', pins = formatPinnedNotes(pinsKey, activeHeroImage(it, key, shown)), words = (note + pins).trim();
    const along = (note ? `\nNote: ${note}` : '') + pins, choice = sel ? `Choice: ${sel.key} - ${sel.label}` : '';
    if (actionLabel != null) {
      // agents_map.py requires choice: '' whenever kind === 'reply'.
      return {
        kind: 'reply',
        choiceKey: '',
        text: `Action: ${actionLabel}${choice && '\n' + choice}` + along,
        summary: actionLabel + (sel ? ` (${sel.key})` : '') + (note ? ` - ${note}` : ''),
        words, said: {kind: 'action', action: actionLabel, choice: sel?.key || ''},
      };
    }
    if (!sel) return {kind: 'choice', choiceKey: '', text: '', summary: ''};
    return {
      kind: 'choice',
      choiceKey: sel.key,
      text: choice + along,
      summary: `Choice ${sel.key}: ${sel.label}` + (note ? ` - ${note}` : ''),
      words, said: {kind: 'choice', choice: sel.key},
    };
  }

  // His last message can become the answer, as long as he wrote it about the card as it is and nothing newer waits in the field.
  const usable = said => answers && !fs.next && said.kind === 'discussion' && said.hash === it.content_hash && !!said.text.trim() &&
    !['sending', 'uncertain'].includes(said.status) && !ownPick() && !wrote(pinsKey) && !hasPins(pinsKey) && !hasActiveDelivery(pinsKey) &&
    !inFlight(state) && !state.uncertain;
  const talk = cardTalk(it, agent, {
    canAnswer: usable,
    answer: ({text}) => runSend({kind: 'reply', choiceKey: '', text: (isPlain ? '' : 'Answer: ') + text.trim(), summary: text.trim(), words: text.trim(),
      said: {kind: 'answer'}}),
  });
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

  if (it.chatOnly) {
    if (href) footRight.appendChild(H.taskLink(href, 'Open in ' + hostName(agent) + ' ↗', 'fs-pri-btn fs-link-btn'));
  } else if (answers) {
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
      primaryBtn = actions.length ? answerButton(actions[0], 'send', () => runSend(buildPayload(actions[0])))
        : answerButton(sel ? `Go with ${sel.key}` : '', 'send', () => runSend(buildPayload()));
      if (actions.length) primaryBtn.dataset.action = actions[0];
      answerBtn = answerButton('Send as my answer', 'answer', () => runSend(buildAnswer()));
    }
  }

  const primaryLabel = primaryBtn?.textContent;

  const checkAnswer = () => H.sendEnabled(agent) && H.checkDelivery(deliveryKey, state, res => finalizeAcceptedTask(state.request, res), 'Delivery uncertain');
  checkBtn.addEventListener('click', checkAnswer);

  function syncFooterState() {
    const isLocked = inFlight(state);
    const payload = isPlain ? buildAnswer() : buildPayload(actions[0]);
    const over = tooLong(payload.text);
    const unsent = unsentMessage(pinsKey), waits = isLocked || unsent.preparing || messageBusy() || !it.content_hash;
    syncPins();
    checkBtn.hidden = !H.canCheck(state) || !!state.marking;
    checkBtn.disabled = !!(state.busy || state.marking);
    if (failOpen) syncFailOpen(failOpen, state.failed || (state.uncertain && !state.marking), state, agent, href);
    const resumes = H.syncStopped(stopped, state, primaryBtn && !state.marking ? agent : null);
    const said = [...new Set([state.notice, choosable && changed() && !isLocked ? taskStaleNotice : ''])].filter(Boolean).join(' · ');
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
      const {text} = buildAnswer();
      answerBtn.textContent = resumes ? resumeLabel('Send as my answer') : 'Send as my answer';
      answerBtn.hidden = !!state.uncertain || !!unsent.state?.uncertain || !wrote(pinsKey);
      answerBtn.disabled = waits || hasActiveDelivery(pinsKey) || (!text && !unsent.image) || tooLong(text);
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
    syncTalkTools();
  }

  state.render = () => {
    if (detail.isConnected && !readOnly) {
      const nextLocked = inFlight(state);
      const hashChanged = !nextLocked && H.cardHashes.has(deliveryKey) && H.cardHashes.get(deliveryKey) !== it.content_hash;
      if (hashChanged || nextLocked !== renderedLocked) {
        if (hashChanged) {
          const activeEl = document.activeElement;
          if (activeEl && detail.contains(activeEl) && activeEl.matches('.card-note-in, .rc-pin-in')) {
            detail.focus({preventScroll: true});
          }
        }
        renderFocusStage();
        return;
      }
      syncFooterState();
    } else if (state.failed || state.uncertain) {
      const to = contactOf(state, agent, href);
      focusFailedItem(origTab, key, failedText(state, to.name), to.href, to.name);
    }
  };
  syncFooterState();
  message?.sync();

  if (it.gone) {
    detail.dataset.gone = 'true';
    foot.replaceChildren(...keptWords(it.gone));
    if (foot.hasChildNodes()) detail.appendChild(foot);
    return detail;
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
  detail.dataset.itemKey = itemKey(it);
  detail.tabIndex = -1;
  const scroll = detail.appendChild(el('div', 'fs-scroll'));
  scroll.appendChild(renderCardTop(it, {tools: [roadmapTool(it)]}));
  return {detail, scroll, agent};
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
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  detail.question = fs.question = {item: it, ref: it.id, agentId: it.agentId, env: agent?.env};
  const {nodes, foot} = renderQuestion(it, {
    openLink: () => href && H.taskLink(href, 'Open in T3 Code ↗', 'fs-sec-btn fs-link-btn'),
    // The pressed button is about to go, and a focused field would hold back the redraw.
    settle: () => detail.focus({preventScroll: true}),
    step: stepOf(it.id),
  });
  scroll.append(...nodes);
  detail.appendChild(foot);
  return detail;
}

// True when the question on screen was answered or withdrawn: its card then goes at once, even while typing. In Decide next
// the card stays, and says so.
export function questionCardGone() {
  const card = !fs.next && isFocusStageOpen() && $('popover').querySelector('.fs-question');
  return !!card && !questionLive(card.question);
}

const answeredFor = new WeakMap();   // question entry -> whom its answer under way is for, never what it says
onQuestionChange((entry, outcome) => {
  const open = isFocusStageOpen();
  if (entry.phase === 'sending') {   // the press on Submit
    const agent = app.model.allById.get(entry.agentId);
    if (agent?.env === entry.env) answeredFor.set(entry, pressedFor(agent));
  } else if (outcome === 'recorded') noteSentTo(answeredFor.get(entry));
  const told = open && questionMoved(entry, outcome);
  const shown = open && $('popover').querySelector('.fs-question')?.question.ref === entry.ref;
  // The next refresh can take the card of an ended question, and its notice with it: the bar says it too.
  const ended = entry.phase === 'closed' && !entry.reload;
  if (outcome && entry.notice && !app.ui.obfuscate) {
    if (outcome === 'recorded') {
      if (open && !told) showFocusToast(entry.notice);
      else if (!open) flash(entry.notice, null, 15000, {sensitive: true});
    } else if ((!shown && !told) || ended) {
      // Another environment can hold the same thread id: only the thread that asked is offered.
      const agent = app.model.allById.get(entry.agentId), href = agent?.env === entry.env ? agentLink(agent) : null;
      flash(entry.notice, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    }
  }
  // All clear can be up already: the map may stop listing a question before its answer is confirmed.
  if (shown || outcome === 'recorded') refreshAfterReply();
});

/* ---------- Focus Stage: FYI Detail Pane ---------- */
function renderFyiDetail(it, data, filteredFyiItems) {
  const popover = $('popover');
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const editable = H.sendEnabled(agent);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;

  const detail = el('div', 'fs-detail fs-card ack' + (isFreshAck(it) ? ' ack-unseen' : '') + (isAckPending(key) ? ' acking' : ''));
  detail.dataset.itemKey = key;
  detail.tabIndex = -1;

  const scroll = el('div', 'fs-scroll'), date = formatRecordDate(it);
  scroll.appendChild(renderCardTop(it, {facts: it.gone ? [fact(it.gone.state, 'reason-chip')] : [...(date ? [date] : []), ...itemFacts(it)].map(text => fact(text)),
    tools: [copyTool(it), roadmapTool(it)]}));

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
  }
  const talk = cardTalk(it, agent);
  if (talk) scroll.appendChild(talk);
  detail.appendChild(scroll);

  const foot = el('div', 'fs-foot');
  if (it.gone) {
    foot.append(...keptWords(it.gone));
    if (foot.hasChildNodes()) detail.appendChild(foot);
    return detail;
  }
  const replyDraftKey = cardKey('fyi', it);
  const replyState = H.pendingSends.get(replyDraftKey) || {keepFailed: true, draft: H.composerDrafts.get(replyDraftKey) || ''};
  replyState.keepFailed = true;
  const prefix = cardPrefix(it, 'FYI');
  let message = null;
  let replyInput = null;
  let replyShot = null;
  const stopped = H.stoppedNote();
  let replySendBtn = null;
  let replyToggle = null;
  let ackBtn = null;
  let ackAllBtn = null;
  const status = el('div', 'card-send-status');
  const notice = el('span');
  notice.setAttribute('role', 'status');
  const checkBtn = el('button', '', 'Check status');
  checkBtn.type = 'button';
  const failOpen = href ? H.taskLink(href, 'Open ' + agent.name + ' ↗') : null;
  status.append(notice, checkBtn);
  if (failOpen) status.appendChild(failOpen);

  const showFyiComposer = editable && (fyiReplyOpen.has(key) || replyState.busy || replyState.request || replyState.failed || replyState.uncertain);

  const eligibleFilteredFyis = () => filteredFyiItems.filter(a => !fyiUnsettled(a));

  function syncFyiReply() {
    const text = replyInput ? replyInput.value : (replyState.draft || '');
    const over = new TextEncoder().encode(prefix + text).length > 8192;
    const busy = !!replyState.busy;
    if (replyInput) replyInput.readOnly = H.deliveryLocked(replyState);
    const resumes = H.syncStopped(stopped, replyState, replySendBtn ? agent : null);
    if (replySendBtn) {
      replySendBtn.textContent = resumes ? 'Send & resume' : 'Reply & ack ↵';
      replySendBtn.hidden = !!replyState.uncertain;
      // It also acknowledges, so it waits for a discussion that is still under way.
      replySendBtn.disabled = busy || !!replyState.request || hasActiveDelivery(messageKey(it)) || isAckPending(key) || over || !!replyState.screenshotPending ||
        (!text.trim() && !replyState.screenshot);
    }
    replyShot?.draw();
    message?.syncLock();   // one message at a time, whichever of the two it is
    if (replyToggle) replyToggle.disabled = fyiUnsettled(it);
    if (ackBtn) ackBtn.disabled = fyiUnsettled(it);
    if (ackAllBtn) {
      const livePayload = ackPayload(eligibleFilteredFyis());
      ackAllBtn.disabled = livePayload.length < 4;
    }
    checkBtn.hidden = !H.canCheck(replyState);
    checkBtn.disabled = busy;
    if (failOpen) syncFailOpen(failOpen, replyState.failed || replyState.uncertain, replyState, agent, href);
    notice.textContent = over ? 'Over 8192 bytes' : noticeText(replyState.notice, app.ui.obfuscate);
    status.hidden = !notice.textContent && checkBtn.hidden && (!failOpen || failOpen.hidden);
  }

  replyState.render = ({resetDraft = false} = {}) => {
    const revised = dropRevisedScreenshots();
    syncFocusPendingAcks();
    if (!isFocusStageOpen()) return;
    if (detail.isConnected) {
      if (resetDraft && replyInput) replyInput.value = '';
      if (revised) renderFocusStage();
      else syncFyiReply();
    }
    else if (replyState.failed || replyState.uncertain) {
      fyiReplyOpen.add(key);
      const to = contactOf(replyState, agent, href);
      focusFailedItem('fyi', key, replyState.notice, to.href, to.name);
    }
  };

  async function acceptFyiReply(result) {
    const req = H.clearAcceptedSend(replyDraftKey, replyState), {to} = req;   // not `agent`, as for a task
    noteSentTo(to, req.target);
    if (H.sentAvailable()) {
      void recordSent({
        id: req.id, name: to.name, target: sentTarget(req.target, to), text: req.text,
        status: sentStatus(result), context: 'Agents Map · FYI reply', subject: req.subject, attached: req.attached,
        attachment: req.attachment,
      });
    }
    replyState.busy = false;
    fyiReplyOpen.delete(key);
    H.composerDrafts.delete(replyDraftKey);
    syncFocusPendingAcks();
    const activeEl = document.activeElement;
    if (activeEl?.matches('.card-note-in') && activeEl.dataset.tierControl === 'fyi-note:' + key) {
      activeEl.closest('.fs-card')?.focus({preventScroll: true});
    }
    const msg = acceptedText(result, to.name, to.host);
    if (!app.ui.obfuscate && !replyState.obfuscated) noteTalk(it, req, result, 'acknowledgment', it.content_hash);
    if (isSavedNotStarted(result)) {
      warnNotStarted(replyDraftKey, replyState, msg, to);
      replyState.render?.({resetDraft: true});
      refreshAfterReply();
      setTimeout(refresh, 400);
      return;
    }
    if (fs.tab === 'fyi' && fs.selectedKey === key) fs.selectedKey = findNextKey(getTabData(), 'fyi', key);
    // Use the content_hash captured at submit time, never a newer live record hash.
    const ackBatch = req.ackItem ? [req.ackItem] : ackPayload([it]);
    const {saved, failed} = ackBatch.length ? await changeAcks(ackBatch, false, {silent: true}) : {saved: false, failed: false};
    if (!app.ui.obfuscate && !failed) {
      if (saved) {
        recordActivityHistory({
          key, kind: 'fyi', title: req.subject, outcome: 'Replied & acknowledged',
          agentId: to.id, agentEnv: to.env, agentName: to.name, agentAbbr: to.abbr, agentCliClass: to.cliClass,
          projectName: to.projectName,
        });
      }
      showFocusToast(msg);
      flash(msg, to.href ? {label: 'Open ' + to.name + ' ↗', href: to.href} : null, 15000, {sensitive: true});
    }
    refreshAfterReply();
    setTimeout(refresh, 400);
  }

  if (showFyiComposer) {
    const form = el('form', 'fs-note-row');
    replyInput = el('input', 'card-note-in fs-note-in');
    replyInput.type = 'text';
    replyInput.value = replyState.draft || '';
    keepsField(replyInput, replyDraftKey);
    replyInput.placeholder = `Reply to ${agent.name}...`;
    replyInput.setAttribute('aria-label', `Reply to ${agent.name}`);
    replyInput.dataset.tierControl = 'fyi-note:' + key;
    replySendBtn = el('button', 'fs-sec-btn', 'Reply & ack ↵');
    replySendBtn.type = 'submit';
    form.append(replyInput, replySendBtn);
    const imageScope = cardScope(it);
    if (!inFlight(replyState)) keepScreenshotFor(replyState, imageScope);
    replyShot = cardScreenshot(replyInput, replyDraftKey, replyState, agent, imageScope, () => syncFyiReply(), () => false, form);
    if (replyShot.button) form.insertBefore(replyShot.button, replySendBtn);
    replyInput.addEventListener('input', () => {
      replyState.draft = replyInput.value;
      if (replyInput.value) H.composerDrafts.set(replyDraftKey, replyInput.value);
      else H.composerDrafts.delete(replyDraftKey);
      H.forgetOutcome(replyDraftKey, replyState);
      syncFyiReply();
      syncFocusPendingAcks();
    });
    leaveOnEscape(replyInput, replyState);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const words = replyInput.value, image = replyState.screenshot;
      if (!H.sendEnabled(agent) || fyiUnsettled(it) || isAckPending(key) || replyState.screenshotPending ||
          (!words.trim() && !image) ||
          new TextEncoder().encode(prefix + words).length > 8192) return;
      const warned = H.stoppedShown(stopped), to = replyState.to = recipient(agent, it, href);
      replyState.busy = true;
      replyState.obfuscated = false;
      replyState.draft = words;
      replyState.keepFailed = true;
      H.pendingSends.set(replyDraftKey, replyState);
      syncFyiReply();
      syncFocusPendingAcks();
      await H.resolveForSend(replyState, agent, warned);
      if (!replyState.target || !H.sendEnabled(agent) || replyState.screenshot !== image) {
        replyState.busy = false;
        if (!(replyState.failed || H.isStopped(replyState, agent)) || app.ui.obfuscate || replyState.obfuscated) H.releasePending(replyDraftKey, replyState);
        if (H.isStopped(replyState, agent)) fyiReplyOpen.add(key);
        replyState.render?.();
        showStopped(replyState, agent, 'fyi', key, href);
        return;
      }
      replyState.request = {
        id: H.requestId(), epoch: replyState.target.app_epoch, target: replyState.target,
        name: agent.name, text: words, subject: it.title || it.id || '',
        context: 'Agents Map · FYI reply', attached: !!image, attachment: image?.kind === 'file' ? image.name : '', allowResume: warned, to,
        ackItem: it.content_hash ? {source: it.source, id: it.id, hash: it.content_hash} : null,
        record: cardRecord(it, agent, 'acknowledgment', words), preview: image?.preview || null,
      };
      if (await H.submitDelivery(replyDraftKey, replyState, prefix + words, acceptFyiReply, key, image)) {
        fyiReplyOpen.add(key);
        showStopped(replyState, agent, 'fyi', key, href);
      }
      syncFocusPendingAcks();
    });
    checkBtn.addEventListener('click', () => {
      if (H.sendEnabled(agent)) H.checkDelivery(replyDraftKey, replyState, acceptFyiReply, lockedNotice(agent));
    });
    foot.append(stopped, replyShot.box, form);
  }
  if (editable) {
    message = renderMessageBox(it, {agent, href, tab: 'fyi', change: () => syncFyiReply(), held: () => hasActiveDelivery(replyDraftKey) || isAckPending(key)});
  }
  foot.appendChild(status);

  const actionsRow = el('div', 'fs-foot-actions');
  const footLeft = el('div', 'fs-foot-left');
  const footRight = el('div', 'fs-foot-right');

  if (editable) {
    replyToggle = el('button', 'fs-quiet-btn' + (showFyiComposer ? ' active' : ''), 'Reply & ack');
    replyToggle.type = 'button';
    replyToggle.dataset.fsCtrl = 'fyi-reply:' + key;
    replyToggle.addEventListener('click', () => {
      if (fyiReplyOpen.has(key)) {
        fyiReplyOpen.delete(key);
        clearScreenshot(replyState);
      } else {
        fyiReplyOpen.add(key);
      }
      renderFocusStage();
      if (fyiReplyOpen.has(key)) popover.querySelector('.fs-note-in')?.focus({preventScroll: true});
    });
    footLeft.append(replyToggle);
  }

  // Acknowledge ONLY currently displayed (filtered) FYIs that have no active/uncertain reply delivery.
  if (canEdit() && ackPayload(filteredFyiItems).length >= 4) {
    ackAllBtn = el('button', 'ack-all fs-sec-btn', 'Ack all');
    ackAllBtn.type = 'button';
    ackAllBtn.dataset.ackKey = '';
    ackAllBtn.dataset.ackCtrl = 'Ack all';
    ackAllBtn.addEventListener('click', () => ackFyiBatch(filteredFyiItems, {minCount: 4, data}));
    footRight.appendChild(ackAllBtn);
  }

  const singlePayload = ackPayload([it]);
  if (canEdit() && singlePayload.length) {
    ackBtn = el('button', 'ack-one fs-pri-btn', 'Ack');
    ackBtn.type = 'button';
    ackBtn.dataset.ackKey = key;
    ackBtn.dataset.ackCtrl = 'ack';
    if (isAckPending(key)) ackBtn.setAttribute('aria-disabled', 'true');
    ackBtn.addEventListener('click', async () => {
      if (isAckPending(key) || fyiUnsettled(it)) return;
      fs.selectedKey = findNextKey(data, 'fyi', key);
      const {saved} = await changeAcks(singlePayload);
      if (saved && !app.ui.obfuscate) {
        recordActivityHistory({
          key, kind: 'fyi', title: it.title, outcome: 'Acknowledged',
          agentId: it.agentId, agentEnv: t3Env(agent), agentName: ownerLabel(it), agentAbbr: it.agentAbbr,
          agentCliClass: it.agentCliClass, projectName: it.projectName,
        });
        showFocusToast('Acknowledged');
      }
    });
    footRight.appendChild(ackBtn);
  }

  syncOpenFyi = () => { if (detail.isConnected) syncFyiReply(); };
  syncFyiReply();
  message?.sync();
  actionsRow.append(footLeft, footRight);
  foot.appendChild(actionsRow);
  if (message) foot.appendChild(message.box);
  detail.appendChild(foot);
  return detail;
}

async function ackFyiBatch(items, {minCount = 1, data = null} = {}) {
  const eligible = items.filter(a => !fyiUnsettled(a) && !isAckPending(itemKey(a)));
  const livePayload = ackPayload(eligible);
  if (livePayload.length < minCount) { syncOpenFyi?.(); return false; }
  const batchKeys = new Set(livePayload.map(p => p.source + '/' + p.id));
  if (fs.tab === 'fyi' && fs.selectedKey && batchKeys.has(fs.selectedKey)) {
    const entries = visibleTabEntries(data || getTabData(), 'fyi');
    const pool = entries.ordered.length ? entries.ordered : (entries.allOrdered || entries.active);
    const remaining = pool.find(a => !batchKeys.has(itemKey(a)));
    fs.selectedKey = remaining ? itemKey(remaining) : null;
  }
  // With each agent's environment, which can change while the server answers.
  const candidates = eligible.filter(a => a.role === 'acknowledgment' && a.content_hash)
    .map(a => [a, t3Env(app.model?.allById.get(a.agentId))]);
  const {saved, savedKeys} = await changeAcks(livePayload);
  const confirmed = new Set(savedKeys || []);
  if (saved && !app.ui.obfuscate) {
    for (const [a, agentEnv] of candidates.reverse()) {
      if (!confirmed.has(itemKey(a))) continue;
      recordActivityHistory({
        key: itemKey(a), kind: 'fyi', title: a.title, outcome: 'Acknowledged',
        agentId: a.agentId, agentEnv, agentName: ownerLabel(a), agentAbbr: a.agentAbbr,
        agentCliClass: a.agentCliClass, projectName: a.projectName,
      });
    }
    const n = confirmed.size || livePayload.length;
    showFocusToast(n === 1 ? 'Acknowledged' : `Acknowledged ${n} items`);
  }
  return saved;
}

function nextAfterSnooze(key) {
  const entries = visibleTabEntries(getTabData(), 'now');
  const activeKeys = entries.active.map(itemKey);
  const idx = activeKeys.indexOf(key);
  if (idx >= 0) {
    const nextActive = activeKeys[idx + 1] || activeKeys[idx - 1];
    if (nextActive) return nextActive;
  }
  return entries.snoozed.map(itemKey).find(k => k !== key) || null;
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
  if (tag.dataset.shown !== shown) {
    tag.dataset.shown = shown;
    tag.replaceChildren(...(badge ? [badge, label] : [label]));
  }
  tag.hidden = !label;
}
function agentStatus(agent) {
  const status = document.createDocumentFragment(), tag = el('span', 'fs-agent-model');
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
}

// Takes an answer back, for the version it was given for, and tells the agent. True once the task asks again.
async function reopenTask(it, hash = it.content_hash) {
  const key = itemKey(it), agent = app.model.allById.get(it.agentId);
  const {saved} = await takeBackReply({source: it.source, id: it.id, hash});
  if (!saved) return false;
  const told = tellReopened(it, agent, !app.ui.obfuscate && agent ? agentLink(agent) : null).finally(() => { if (reopening.get(key) === told) reopening.delete(key); });
  reopening.set(key, told);
  optimisticallyResolved.delete(key);
  optimisticallyReopened.set(key, hash);
  return true;
}

function renderProgressDetail(it) {
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  const opt = optimisticallyResolved.get(key);

  const detail = el('div', 'fs-detail fs-card answered');
  detail.dataset.itemKey = key;
  detail.tabIndex = -1;

  const scroll = el('div', 'fs-scroll');
  scroll.appendChild(renderCardTop(it, {facts: [fact('Working')], tools: [roadmapTool(it), pageTool(it)]}));

  const card = el('div', 'fs-thread-card');
  const replyObj = it.reply || opt;
  const summaryText = app.ui.obfuscate ? 'Replied' : (replyObj?.summary || 'Replied');
  const decisionRow = el('div', 'fs-thread-decision');
  decisionRow.appendChild(el('strong', '', summaryText));
  if (replyObj?.replied_at && !app.ui.obfuscate) decisionRow.appendChild(H.replyTime(replyObj));
  card.appendChild(decisionRow);
  if (!app.ui.obfuscate && (it.summary || it.nowReason)) {
    const p = el('div', 'fs-thread-sub');
    appendLinkedText(p, it.summary || it.nowReason);
    card.appendChild(p);
  }
  scroll.appendChild(card);
  const talk = cardTalk(it, agent);
  if (talk) scroll.appendChild(talk);
  detail.appendChild(scroll);

  const foot = el('div', 'fs-foot');
  const followupKey = messageKey(it);
  let reopen = null;
  const message = !app.ui.obfuscate && H.sendEnabled(agent) ? renderMessageBox(it, {agent, href, tab: 'activity', change: () => {
    if (reopen) reopen.disabled = !canEdit() || !isResolvedReply(it) || hasActiveDelivery(followupKey);
  }}) : null;
  if (message) foot.appendChild(message.box);

  const actionsRow = el('div', 'fs-foot-actions');
  const footLeft = el('div', 'fs-foot-left');
  const footRight = el('div', 'fs-foot-right');

  reopen = el('button', 'fs-sec-btn', 'Reopen');
  reopen.type = 'button';
  reopen.dataset.tierControl = 'reopen:' + key;
  reopen.disabled = !canEdit() || !isResolvedReply(it) || hasActiveDelivery(followupKey);
  reopen.addEventListener('click', async () => {
    if (hasActiveDelivery(followupKey)) return;
    const turn = H.getPopoverTurn();
    reopen.disabled = true;
    if (await reopenTask(it)) {
      if (H.getPopoverTurn() !== turn || !isFocusStageOpen()) return;
      const preferred = it.tier === 'now' ? 'now' : 'backlog';
      const targetTab = findOwningTab(getTabData(), key, preferred) || preferred;
      fs.project = 'All';
      fs.tab = targetTab;
      fs.selectedKey = key;
      fs.historySelectedId = null;
      setActiveTabMeta(targetTab);
      renderFocusStage();
    } else if (reopen.isConnected) {
      reopen.disabled = !canEdit() || !isResolvedReply(it) || hasActiveDelivery(followupKey);
    }
  });
  footLeft.appendChild(reopen);

  if (href) {
    footRight.appendChild(H.taskLink(href, 'Open ↗', 'fs-sec-btn fs-link-btn'));
  }

  message?.sync();
  actionsRow.append(footLeft, footRight);
  foot.appendChild(actionsRow);
  detail.appendChild(foot);
  return detail;
}

function renderHistoryDetail(entry) {
  const detail = el('div', 'fs-detail fs-card fs-history-detail');
  detail.tabIndex = -1;
  const scroll = el('div', 'fs-scroll');
  scroll.appendChild(renderCardTop(entry, {facts: [fact('Resolved'), ...(entry.at ? [fact(ago(entry.at / 1000))] : [])], history: true}));
  const card = el('div', 'fs-thread-card');
  card.appendChild(el('div', 'fs-history-outcome', '✓ ' + entry.outcome));
  scroll.appendChild(card);
  const agent = app.model.allById.get(entry.agentId);
  if (agent && entry.kind === 'chat' && isHistoryOf(entry, agent)) {   // he can go on with it: that opens it again
    return renderChatDetail(chatItem({agent: agent.id, env: t3Env(agent), thread: entry.key, closed: true}, entry.title));
  }
  const sameAgent = agent && isHistoryOf(entry, agent);
  const talk = sameAgent ? mountTalk(agent, entry.key, {whole: wholeReply(agent)}) : null;
  if (talk) scroll.appendChild(talk);
  detail.appendChild(scroll);
  const resolved = sameAgent && !app.ui.obfuscate && H.sendEnabled(agent) ? resolvedCardFor(entry.key, entry.title, agent.id) : null;
  if (resolved) {
    detail.dataset.cardKey = itemKey(resolved);
    carryCardDraft(resolved);
    const foot = detail.appendChild(el('div', 'fs-foot'));
    const cardKind = entry.kind === 'fyi' ? 'FYI' : 'task';
    const message = renderMessageBox(resolved, {agent, href: agentLink(agent), tab: 'activity', cardKind, closedCard: true});
    foot.appendChild(message.box);
    message.sync();
  }
  return detail;
}

function findNextKey(data, tab, currentKey) {
  const entries = visibleTabEntries(data, tab);
  // Active work, Coming and Team open items cannot be answered, so Backlog advances through its decisions only.
  const list = tab === 'activity' ? entries.ordered.map(e => e.key)
    : (tab === 'backlog' ? entries.active : entries.ordered).map(itemKey);
  const idx = list.indexOf(currentKey);
  if (idx < 0) return list[0] || null;
  return list[idx + 1] || list[idx - 1] || null;
}

/* ---------- Focus Stage: one agent's conversation ---------- */
function renderChatStage(popover, data, saved) {
  const pane = mountChat(data.agent), head = renderWindowHead(data), rail = renderRail(data, visibleTabEntries(data, 'chat'), null);
  const shell = popover.querySelector(':scope > .fs-shell');
  if (shell?.contains(pane.node)) {
    shell.querySelector(':scope > .fs-window').replaceWith(head);
    shell.querySelector(':scope > .fs-rail').replaceWith(rail);
  } else {
    const fresh = el('div', 'fs-shell fs-chatting');
    fresh.append(head, rail, pane.node);
    popover.replaceChildren(fresh);
    pane.shown();
  }
  syncFocusRunState();
  restoreFocusView(popover, saved);
  return pane;
}

// Returns the open conversation, when that is what the stage shows.
// `refresh`: only because the map may say something new.
export function renderFocusStage(refresh = false) {
  const popover = $('popover');
  if (!isFocusStageOpen()) return null;
  syncBarHeight();
  const saved = captureFocusView(popover);
  if (fs.agentId && !scopedAgent()) {   // the agent closed or left the View
    fs.agentId = null;
    if (fs.whole) {
      fs.tab = fs.chatFrom?.tab || 'now';
      fs.chatFrom = null;
      fs.whole = false;
    }
    setActiveTabMeta(fs.tab);
  }
  if (fs.tab !== 'now') fs.next = null;
  popover.classList.toggle('next', !!fs.next);
  if (fs.next) {
    fs.shown = null;
    renderNext(popover, {refresh, restore: () => restoreFocusView(popover, saved)});
    return null;
  }
  const data = getTabData();
  if (fs.tab === 'chat') askTitles();
  if (fs.whole && !fs.compose) {
    fs.shown = null;
    unmountTalk();
    return renderChatStage(popover, data, saved);
  }
  unmountChat();
  startTalk();
  fs.cardAgentId = null;

  // Keep project filter valid
  const projects = tabProjects(data, fs.tab);
  if (fs.project !== 'All' && !projects.includes(fs.project)) fs.project = 'All';

  const entries = visibleTabEntries(data, fs.tab);
  if (fs.tab === 'fyi') calmFyis(entries.active);

  // Resolve selection (including recursive nested serves: descendants)
  let detailNode = null;
  let activeRootKey = fs.selectedKey;
  let place = {};   // where the open card stands in the list
  if (fs.compose) {
    activeRootKey = null;
    fs.allClear = false;
    fs.cardAgentId = fs.compose.id || null;
    detailNode = renderNewChat(data);
  } else if (fs.tab === 'activity') {
    const ordered = entries.ordered;
    let cur = null;
    if (fs.historySelectedId) {
      cur = ordered.find(e => e.kind === 'history' && e.item.id === fs.historySelectedId) || null;
    } else if (fs.selectedKey) {
      cur = ordered.find(e => e.kind === 'progress' && e.key === fs.selectedKey) || null;
    }
    if (!cur && ordered.length) {
      cur = ordered[0];
      if (cur.kind === 'history') {
        fs.historySelectedId = cur.item.id;
        fs.selectedKey = null;
      } else {
        fs.selectedKey = cur.key;
        fs.historySelectedId = null;
      }
    }
    activeRootKey = cur?.kind === 'progress' ? cur.key : null;
    const idx = cur ? ordered.indexOf(cur) : -1;
    place = {idx, total: ordered.length};
    fs.allClear = !cur;
    const owner = cur && H.agentInView(cur.item.agentId);   // a past item's agent can have a namesake by now
    fs.cardAgentId = owner && (cur.kind === 'progress' || isHistoryOf(cur.item, owner)) ? owner.id : null;
    if (!cur) detailNode = renderAllClear(data);
    else if (cur.kind === 'progress') detailNode = renderProgressDetail(cur.item);
    else detailNode = renderHistoryDetail(cur.item);
  } else {
    const ordered = entries.ordered;
    const pool = fs.tab === 'fyi' ? (entries.allOrdered || entries.active) : ordered;
    let cur = ordered.find(it => itemKey(it) === fs.selectedKey) || (fs.tab === 'fyi' ? pool.find(it => itemKey(it) === fs.selectedKey) : null) || null;
    let ancestors = [];
    let next = null;   // the open card, as Chat lists it once it is closed
    if (!cur && fs.tab === 'chat') {
      const found = followTalk(ordered);
      if (found?.talk?.thread === fs.selectedKey) next = found;
      else cur = found;
    } else if (!cur && fs.selectedKey) {
      const nested = findInTree(ordered, fs.selectedKey);
      if (nested) {
        cur = nested.item;
        ancestors = nested.ancestors;
        activeRootKey = itemKey(ancestors[0]);
      }
    }
    const gone = cur ? null : goneCard();
    if (gone) {
      cur = gone;
      if (next) activeRootKey = itemKey(next);
    } else if (next) cur = next;
    else if (!cur && pool.length) {
      cur = fs.tab === 'fyi' ? (ordered[0] || pool[0]) : (entries.active[0] || ordered[0]);   // Backlog opens on its first decision, below any Active work
      fs.selectedKey = itemKey(cur);
      activeRootKey = fs.selectedKey;
    } else if (!pool.length) {
      fs.selectedKey = null;
      activeRootKey = null;
    }
    const rootItem = ancestors.length ? ancestors[0] : next || cur;
    const idx = rootItem ? ordered.indexOf(rootItem) : -1;
    if (gone) fs.card.idx = next ? idx : Math.min(fs.card.idx, ordered.length);
    else fs.card = cur && !cur.question && !cur.talk && !cur.bridge ? {item: cur, tab: fs.tab, idx, message: messageKey(cur), fyi: cardKey('fyi', cur), acked: isAckPending(itemKey(cur))} : null;
    const hiddenSel = fs.tab === 'fyi' && entries.grouped && !!cur && idx < 0;
    place = gone ? {idx: fs.card.idx, total: ordered.length + !next}
      : hiddenSel ? {idx, total: ordered.length, canPrev: !!collapsedStepTarget(entries, itemKey(cur), -1), canNext: !!collapsedStepTarget(entries, itemKey(cur), 1)}
      : {idx, total: ordered.length};
    fs.allClear = !cur;
    fs.cardAgentId = cur?.agentId || null;
    if (fs.tab === 'chat' && !gone) keepTalk(cur);
    if (!cur) detailNode = renderAllClear(data);
    else if (cur.question) detailNode = renderQuestionDetail(cur);
    else if (cur.talk) detailNode = renderChatDetail(cur);
    else if (cur.bridge) detailNode = renderBridgeDetail(cur);
    else if (fs.tab === 'chat' && isResolvedForFocus(cur)) detailNode = renderProgressDetail(cur);
    else if (fs.tab === 'chat' && cur.tier === 'ack') detailNode = renderFyiDetail(cur, data, [cur]);
    else if (fs.tab === 'fyi') detailNode = renderFyiDetail(cur, data, entries.active);
    else detailNode = renderTaskDetail(cur, ancestors);
  }

  tagCardLinks(detailNode);

  const shell = el('div', 'fs-shell');
  shell.append(renderWindowHead(data, place), renderRail(data, entries, activeRootKey), detailNode);
  if (detailNode.dataset.gone) {   // the pictures of a closed card are not served any more
    for (const img of detailNode.querySelectorAll('img')) {
      const old = [...popover.querySelectorAll('.fs-card img')].find(n => n.src === img.src && n.naturalWidth);
      if (!old) continue;
      img.replaceWith(old);
      img.removeAttribute('src');
    }
  }
  popover.replaceChildren(shell);
  settleTalk();
  restoreFocusView(popover, saved);
  const live = fs.compose ? null : currentItem(fs.selectedKey);
  const shown = [fs.tab, fs.selectedKey, fs.historySelectedId, !!fs.compose, live?.content_hash, !!live && isResolvedForFocus(live)].join();
  if (shown !== fs.shown) cameUp();
  fs.shown = shown;
  showWait();
  return null;
}
