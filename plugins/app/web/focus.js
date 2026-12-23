// Focus Stage modal and shared rich declarative decision-card renderers.

import { app } from './state.js';
import { $, ago, appendLinkedText, clamp, deliveryDay, deliveryLabel, dueWord, el, store, t3Env } from './util.js';
import { ackPayload, activeWork, backlogSummary, formatCalendarDay, formatRecordDate, formatRecordDay, formatTimeHHMM, isActiveWork, isLateWork, isResolvedReply, itemMeta, markAckSeen, topUserItems } from './attention.js';
import { agentLink } from './render.js';
import { hostName, stateText } from './model.js';
import { canEdit, changeAcks, changeReply, flash, isAckPending, refresh } from './actions.js';
import { openRoadmapDrawer } from './drawer.js';
import { acceptedText, isSavedNotStarted, noticeText, sentStatus } from './delivery.js';
import { recordSent, sameSession, sentTarget } from './sent.js';
import { clearScreenshot, keepScreenshotFor, screenshotControl, screenshotScope } from './screenshot.js';
import { clearQuestions, onQuestionChange, openQuestion, questionLive, renderQuestion } from './questions.js';

const HISTORY_KEY = 'agents-map.history.v1';
const HISTORY_MAX = 100;
const MAX_PINS = 8;
const MAX_TRAIL = 5;
const WORK_PREVIEW = 3;   // Active work rows shown while decisions follow them

let H = null;
export function configureFocus(host) {
  H = host;
}

/* ---------- ephemeral rich-card & Focus Stage state ---------- */
const heroVersions = new Map();             // itemKey -> 'v1' | 'v2'
const pinState = new Map();                 // `${message key}@${imgUrl}` -> { mode: boolean, pins: Array<{x, y, text}> }
const noteOpen = new Set();                 // itemKeys with optional note row toggled open in Focus Stage
const fyiReplyOpen = new Set();             // itemKeys with inline FYI reply composer open
const discussOpen = new Set();              // itemKeys showing Discuss in place of the answer controls
const messageDrafts = new Map();            // message key -> string
const messageTrail = new Map();             // message key -> [{text, status, at}]: the user's own messages, in memory only
const optimisticallyResolved = new Map();   // itemKey -> { hash, summary, replied_at }
const optimisticallyReopened = new Map();   // itemKey -> hash
const activeChildrenMap = new WeakMap();    // original item -> active unresolved nestedChildren
const freshAcks = new Set();                // itemKeys of FYIs first seen during this visit to the FYI tab

function activeChildrenOf(it) {
  if (!it) return [];
  return activeChildrenMap.has(it) ? activeChildrenMap.get(it) : (it.nestedChildren || []);
}

const fs = {
  open: false,
  tab: 'now',                               // 'now' | 'backlog' | 'fyi' | 'activity'
  project: 'All',
  workExpanded: false,                      // Backlog lists all Active work, not only its first rows
  selectedKey: null,
  historySelectedId: null,
  agentId: null,                            // one agent's items only; null covers the active Map view
  trigger: null,                            // {node, agentId, pill}: the map control that gets focus back
  question: null,                           // {item, ref, agentId, env}: the question last shown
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

// A card's draft and delivery belong to its agent, and so to one T3 Code environment. Item keys hold no line break.
function cardKey(kind, it) {
  const env = t3Env(app.model?.allById.get(it.agentId));
  return kind + ':' + itemKey(it) + (env && '\n' + encodeURIComponent(env));
}

// A message that leaves its item as it is (Discuss, or a follow-up in Activity) belongs to the exact agent as well,
// so a draft never follows an item to another one. A chat-only task's messages are kept apart: they are not stored.
function messageKey(it) {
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
function showStopped(state, agent, tab, key, href) {
  if (state.failed || state.obfuscated || app.ui.obfuscate || !H.isStopped(state, agent)) return;
  const text = 'Thread is stopped; message not sent';
  if (!isFocusStageOpen()) {
    flash(text, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    return;
  }
  const card = [...$('popover').querySelectorAll('.fs-card')].find(node => node.dataset.itemKey === key);
  if (card?.querySelector('.stopped-note:not([hidden])')) return;
  focusFailedItem(tab, key, text, href, agent.name);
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

// The send button's words once a stopped thread is involved; other labels also name what is sent.
function resumeLabel(label) {
  const words = label.replace(/ ↵$/, '');
  return words === 'Send' ? 'Send & resume' : words + ' & resume' + (words === label ? '' : ' ↵');
}

// Binds pasted images to a composer's delivery state. `scope` names what the image was staged for.
function cardScreenshot(input, deliveryKey, state, agent, scope, change) {
  return screenshotControl(input, state, {
    enabled: () => H.sendEnabled(agent), locked: () => inFlight(state), change,
    onPaste: () => H.stageScreenshot(deliveryKey, state, scope),
  });
}

// What an image is staged for: this item, at this revision, in this agent's session.
function cardScope(it) {
  return screenshotScope(app.model.allById.get(it.agentId), itemKey(it),
    it.content_hash || [it.title, it.summary, it.recordDate]);
}

function liveItem(key, items) {
  for (const it of items || []) {
    const hit = itemKey(it) === key ? it : liveItem(key, it.nestedChildren);
    if (hit) return hit;
  }
  return null;
}

function currentItem(key) {
  const {allNow, allLater, allAck} = app.model.attention;
  return liveItem(key, [...allNow, ...allLater, ...allAck]);
}

// Typing holds back redraws, and only a task card has a server check, so FYI replies and follow-ups are checked here.
// True when an image was dropped: its card should then redraw at once, on the new revision.
export function dropRevisedScreenshots() {
  if (!app.model) return false;
  let dropped = false;
  for (const [deliveryKey, state] of H.pendingSends) {
    const key = /^(?:fyi|followup):([^\n]+)/.exec(deliveryKey)?.[1];
    if (!key || !state.screenshotScope || state.request) continue;
    const it = currentItem(key);
    if (!it) continue;
    keepScreenshotFor(state, cardScope(it));
    if (!state.screenshotScope) dropped = true;
  }
  return dropped;
}

function dropStagedScreenshots() {
  for (const [deliveryKey, state] of H.pendingSends) {
    if (/^(task|fyi|followup):/.test(deliveryKey) && !inFlight(state)) clearScreenshot(state);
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

function clearPins(key) {
  const prefix = key + '@';
  for (const k of [...pinState.keys()]) {
    if (k === key || k.startsWith(prefix)) pinState.delete(k);
  }
}

export function clearAllFocusEphemeral() {
  heroVersions.clear();
  pinState.clear();
  noteOpen.clear();
  fyiReplyOpen.clear();
  discussOpen.clear();
  messageDrafts.clear();
  messageTrail.clear();
  optimisticallyResolved.clear();
  optimisticallyReopened.clear();
  clearQuestions();
  forgetSentTo();
  fs.question = null;
  fs.project = 'All';
  fs.historySelectedId = null;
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
  return entry.agentId ? entry.agentId === agent.id : entry.agentName === agent.name;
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
  // Remove history rows and history-only project chips in place without disturbing an active follow-up input.
  if (!loadActivityHistory().length) {
    popover.querySelector('.fs-divider-history')?.remove();
    for (const node of popover.querySelectorAll('.fs-row[data-history-id]')) node.remove();
    const data = getTabData();
    const liveProjects = tabProjects(data, 'activity');
    const projBar = popover.querySelector('.fs-projects');
    if (projBar) {
      if (liveProjects.length < 2) {
        projBar.remove();
        fs.project = 'All';
      } else {
        for (const chip of projBar.querySelectorAll('.fs-proj-chip')) {
          const p = chip.dataset.fsProj;
          if (p && p !== 'All' && !liveProjects.includes(p)) chip.remove();
        }
        if (fs.project !== 'All' && !liveProjects.includes(fs.project)) {
          fs.project = 'All';
          const allChip = projBar.querySelector('.fs-proj-chip[data-fs-proj="All"]');
          if (allChip) {
            allChip.classList.add('active');
            allChip.setAttribute('aria-pressed', 'true');
          }
        }
      }
    }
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
function isVisualGrid(it) {
  if (app.ui.obfuscate || !it) return false;
  const choices = it.choices || [];
  if (it.layout === 'visual-grid') return choices.length > 0;
  // Choice images imply the grid; a single one yields to the task's own image.
  return it.layout !== 'hero-choices' && choices.filter(c => c.image?.url).length >= (it.image?.url ? 2 : 1);
}

function hasHeroPreview(it) {
  if (app.ui.obfuscate || !it || isVisualGrid(it)) return false;
  if (it.image?.url) return true;
  return it.layout === 'hero-choices' && (it.choices || []).some(c => c.image?.url);
}

function activeHeroImage(it, key, selectedChoice) {
  if (app.ui.obfuscate || !it) return null;
  if (it.prevImage?.url && getHeroVersion(key) === 'v1') return it.prevImage;
  if (it.layout === 'hero-choices') {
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
    const text = it.impact || it.gate;
    if (!text) return null;
    const banner = el('div', 'rc-gate-banner');
    const icon = el('span', 'rc-gate-ic', '⚠');
    icon.setAttribute('aria-hidden', 'true');
    const body = el('span', 'rc-gate-text');
    appendLinkedText(body, text);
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
        H.openLightbox(choice.image.url, choice.image.name || choice.label, zoom);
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

  if (selectedChoice?.note) {
    const bar = el('div', 'rc-rationale');
    bar.append(el('strong', '', `${selectedChoice.key} · ${selectedChoice.label}`), document.createTextNode(' '));
    appendLinkedText(bar, selectedChoice.note);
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
    H.openLightbox(imgData.url, imgData.name || it.title, zoomBtn);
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
  zoomBtn.setAttribute('aria-label', 'Zoom ' + (imgData.name || 'image'));
  zoomBtn.dataset.tierControl = 'image:' + key;
  zoomBtn.addEventListener('click', e => {
    e.stopPropagation();
    H.openLightbox(imgData.url, imgData.name || it.title, zoomBtn);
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

// Scoped to an agent, the lists are the ones its map card counts; otherwise the whole active Map view.
function getTabData(agent = scopedAgent()) {
  const {allNow, allLater} = app.model.attention;
  pruneOptimisticMaps([...allNow, ...allLater]);   // every item, so a scope never drops another agent's state
  let {scopeNow, scopeLater, scopeAck, scopeTeam} = H.getScopes();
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
    : tab === 'fyi' ? data.scopeAck
    : [...data.inProgress, ...data.history];
  const distinct = [];
  const seen = new Set();
  for (const it of raw) {
    const p = (it.projectName || '').trim();
    if (p && !seen.has(p)) { seen.add(p); distinct.push(p); }
  }
  return distinct;
}

function filterByProject(items) {
  if (app.ui.obfuscate || fs.project === 'All') return items;
  return items.filter(it => (it.projectName || '').trim() === fs.project);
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
    return {active, snoozed: [], ordered: active};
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

// A redraw would interrupt typing, an open preview or an open snooze picker, so Live refreshes wait.
export function holdingFocusStage() {
  const popover = $('popover');
  if (!isFocusStageOpen()) return false;
  const active = document.activeElement;
  // An empty message field has nothing to lose, and a redraw hands it the focus back.
  if (active && popover.contains(active) && !(active.matches('.fs-followup-in') && !active.value) &&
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

export function openFocusStage(tab, {itemKey: wantedKey = null, agentId = null, trigger = null} = {}) {
  if (!app.model) return;
  const popover = $('popover');
  const backdrop = $('focus-backdrop');
  H.prepareFocusStage();
  fs.agentId = agentId && H.agentInView(agentId) ? agentId : null;
  let validTab = ['now', 'backlog', 'fyi', 'activity'].includes(tab) ? tab : 'now';
  if (wantedKey) {
    const owner = findOwningTab(getTabData(), wantedKey, validTab);
    if (owner) validTab = owner;
  }
  fs.open = true;
  fs.trigger = {node: trigger, agentId, pill: MAP_PILLS[validTab]};
  fs.tab = validTab;
  fs.project = 'All';
  fs.workExpanded = false;
  fs.selectedKey = wantedKey || null;
  fs.historySelectedId = null;
  freshAcks.clear();

  // Display is hidden behind the stage, so its panel must not stay open there.
  $('view-panel').hidden = true;
  $('btn-view').setAttribute('aria-expanded', 'false');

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
  renderFocusStage();
  focusActiveTab();
}

export function closeFocusStage() {
  if (!fs.open) return;
  const popover = $('popover');
  const backdrop = $('focus-backdrop');
  dropStagedScreenshots();
  fs.open = false;
  forgetSentTo();
  fs.agentId = null;
  fs.trigger = null;
  freshAcks.clear();
  popover.classList.remove('focus-stage');
  popover.removeAttribute('aria-modal');
  if (backdrop) backdrop.hidden = true;
  document.body.classList.remove('focus-stage-open');
  syncBarExpanded(null);
}

// Open with every agent of the active Map view, on this tab (or on any).
export function isFocusStageViewWide(tab = fs.tab) {
  return isFocusStageOpen() && !fs.agentId && fs.tab === tab;
}

const MAP_PILLS = {now: '.now-chip', backlog: '.backlog-chip', fyi: '.ack-pill'};

// Where closing puts keyboard focus: the control that opened the stage, the same pill on the
// redrawn agent, the agent (or the parent holding it), then the top bar. Read it before closing.
export function focusReturnTarget() {
  const {node, agentId, pill} = fs.trigger || {};
  const agent = agentId ? H.agentInView(agentId) : null;
  return [node, pill && agent?.el?.querySelector(pill), agent?.el, agent?.subagentParent?.el]
    .find(n => n?.isConnected && !n.closest('[hidden]') && n.getClientRects().length > 0) || H.tierFocusTarget(fs.tab);
}

function focusActiveTab() {
  $('popover').querySelector('.fs-tab.active')?.focus({preventScroll: true});
}

function switchTab(tab) {
  H.closeSnoozePicker(false);
  freshAcks.clear();
  fs.tab = tab;
  fs.project = 'All';
  fs.workExpanded = false;
  fs.selectedKey = null;
  fs.historySelectedId = null;
  setActiveTabMeta(tab);
  renderFocusStage();
}

// Widens to the active Map view, keeping the tab and the selected item while it is still listed.
function clearAgentScope() {
  H.closeSnoozePicker(false);
  fs.agentId = null;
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
// An item that is gone, or read-only by now, leaves the user's place alone: the notice stands by itself.
function focusFailedItem(preferredTab, key, fallbackNotice = '', fallbackHref = null, fallbackAgent = '') {
  const open = isFocusStageOpen(), readOnly = isReadOnlyKey(key);
  let agentId = fs.agentId;
  let owner = readOnly ? null : findOwningTab(getTabData(), key, preferredTab);
  if (!owner && !readOnly && open && agentId) {
    agentId = null;
    owner = findOwningTab(getTabData(null), key, preferredTab);
  }
  if (!owner && !readOnly && open) {
    const {allNow, allLater, allAck} = app.model.attention;
    const item = [...allNow, ...allLater, ...allAck].find(it => itemKey(it) === key);
    const own = H.agentInView(item?.agentId || item?.closedAgentId);   // a workspace closed since only picks the list
    if (own) {
      agentId = own.id;
      owner = findOwningTab(getTabData(own), key, preferredTab);
    }
  }
  if (!owner) {
    if (!app.ui.obfuscate && fallbackNotice) {
      showFocusToast(fallbackNotice);
      flash(fallbackNotice, fallbackHref && fallbackAgent ? {label: 'Open ' + fallbackAgent + ' ↗', href: fallbackHref} : null,
        15000, {sensitive: true});
    }
    return;
  }
  if (!open) return;
  if (owner !== fs.tab) freshAcks.clear();
  fs.agentId = agentId;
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
    shellScroll: popover.querySelector('.fs-shell')?.scrollTop || 0,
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
  const rail = popover.querySelector('.fs-rail-list');
  const detail = popover.querySelector('.fs-scroll');
  if (shell && view.shellScroll) shell.scrollTop = view.shellScroll;
  if (rail && view.railScroll) rail.scrollTop = view.railScroll;
  if (detail && view.detailScroll) detail.scrollTop = view.detailScroll;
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
  const idx = Math.max(0, keys.indexOf(curKey));
  const nextIdx = clamp(idx + delta, 0, keys.length - 1);
  if (nextIdx === idx) return;
  selectEntry(keys[nextIdx], {focusRow, resetDetailScroll: true});
}

function selectEntry(key, {focusRow = false, resetDetailScroll = false} = {}) {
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
  const field = $('popover').querySelector('.fs-followup-in');
  field?.focus({preventScroll: true});
  field?.scrollIntoView({block: 'nearest'});
  return !!field;
}

export function handleFocusKeydown(e) {
  if (!isFocusStageOpen()) return false;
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
export function syncFocusPendingAcks() {
  const popover = $('popover');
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
    btn.disabled = !!it && fyiUnsettled(it);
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

function formatDelivery(it) {
  const time = Number.isFinite(it.deliveryAt) ? ' · ' + formatTimeHHMM(it.deliveryAt) : '';
  return deliveryLabel(it.delivery, it.deliveryDate && formatDeliveryDay(it) + time);
}

function renderRailRow(it, {active, tab, badge = null, history = false} = {}) {
  const key = history ? ('hist:' + it.id) : itemKey(it);
  const row = el('button', 'fs-row' + (active ? ' active' : '') + (!history && it.snoozedUntil ? ' snoozed' : '') +
    (tab === 'fyi' && isFreshAck(it) ? ' ack-unseen' : '') + (tab === 'fyi' && isAckPending(key) ? ' acking' : ''));
  row.type = 'button';
  row.dataset.fsKey = key;
  if (history) row.dataset.historyId = it.id;
  else row.dataset.itemKey = key;

  const top = el('div', 'fs-row-top');
  const disc = cliDiscEl(it.agentAbbr, it.agentCliClass, true);
  if (disc) top.appendChild(disc);
  const agentLabel = ownerLabel(it);
  if (agentLabel) top.appendChild(el('span', 'fs-row-agent', agentLabel));
  if (!app.ui.obfuscate && it.projectName && it.projectName !== agentLabel) {
    top.appendChild(el('span', 'fs-row-proj', '· ' + it.projectName));
  }
  top.appendChild(el('span', 'fs-row-spacer'));
  if (!history && (tab === 'now' || tab === 'backlog') && it.priority) {
    top.appendChild(renderPrioritySignal(it.priority));
  }
  const ageText = history ? ago(it.at / 1000, true) : rowAgeText(it);
  if (ageText) top.appendChild(el('span', 'fs-row-age', ageText));
  row.appendChild(top);

  row.appendChild(el('div', 'fs-row-title', it.title));

  const opt = !history ? optimisticallyResolved.get(key) : null;
  const preview = history
    ? (it.outcome || '')
    : (it.reply?.summary || opt?.summary || it.nowReason || it.summary || it.next || '');
  if (preview && !app.ui.obfuscate) {
    row.appendChild(el('div', 'fs-row-sub', preview));
  }

  const badges = [], work = !history && isActiveWork(it);
  if (work) badges.push([it.state === 'blocked' ? 'neutral' : 'working', it.state.replace('-', ' ')]);
  if (!history && !app.ui.obfuscate && it.gate) badges.push([it.stakes === 'high' ? 'gate' : 'neutral', it.gate]);
  if (!history && !app.ui.obfuscate && it.continuing) badges.push(['continuing', 'Continuing']);
  if (!history && it.overdue) badges.push(['over', 'overdue']);
  if (!history && !app.ui.obfuscate) {
    if (it.pastDelivery) badges.push(['over', 'past delivery' + (work ? ' · ' + formatDeliveryDay(it) : '')]);
    else if (it.tier === 'team' && it.delivery) {
      badges.push(['neutral', 'delivery ' + (formatDeliveryDay(it) || it.delivery)]);
    }
  }
  if (!history && it.snoozedUntil) badges.push(['snoozed', 'snoozed']);
  if (badge) badges.push(badge);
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

function renderAgentScope(agent) {
  const bar = el('div', 'fs-agent-scope');
  const disc = cliDiscEl(agent.brain ? '' : agent.abbr, agent.cliClass, true);
  if (disc) bar.appendChild(disc);
  bar.appendChild(el('span', 'fs-scope-name', app.ui.obfuscate ? '•••' : agent.name));
  const clear = el('button', 'fs-scope-clear', 'Show all ');
  clear.type = 'button';
  clear.dataset.fsCtrl = 'clear-agent';
  clear.setAttribute('aria-label', 'Show all');
  clear.appendChild(el('span', '', '×'));
  clear.addEventListener('click', clearAgentScope);
  bar.appendChild(clear);
  return bar;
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

  // 4 single-line tabs
  const tabsBar = el('div', 'fs-tabs');
  tabsBar.setAttribute('role', 'tablist');
  const nowCnt = data.activeNow.length;
  const backlogCnt = data.activeBacklog.length + data.activeWork.length;
  const backlogCue = backlogSummary(data.scopeNow, data.scopeLater, data.activeWork).cue;
  const fyiCnt = data.scopeAck.length;
  const fyiUnseen = data.scopeAck.some(it => !it.ackSeen);
  const actCnt = data.inProgress.length;

  const tabs = [
    {id: 'now', label: 'Now', count: nowCnt, cls: nowCnt > 0 ? 'urgent' : ''},
    {id: 'backlog', label: 'Backlog', count: backlogCnt, cls: backlogCue ? 'prio-high' : ''},
    {id: 'fyi', label: 'FYI', count: fyiCnt, cls: fyiUnseen ? 'unseen' : ''},
    {id: 'activity', label: 'Activity', count: actCnt, cls: ''},
  ];
  for (const t of tabs) {
    const isAct = fs.tab === t.id;
    const btn = el('button', 'fs-tab' + (isAct ? ' active' : ''));
    btn.type = 'button';
    btn.dataset.fsTab = t.id;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(isAct));
    if (isAct) btn.id = t.id === 'fyi' ? 'tier-ack' : 'tier-' + t.id;
    btn.append(document.createTextNode(t.label + ' '));
    const cnt = el('span', 'fs-tab-cnt' + (t.cls ? ' ' + t.cls : ''), String(t.count));
    btn.appendChild(cnt);
    btn.addEventListener('click', () => {
      if (fs.tab !== t.id) switchTab(t.id);
    });
    tabsBar.appendChild(btn);
  }
  rail.appendChild(tabsBar);

  // The agent scope, or project filter chips (>= 2 distinct projects and !obfuscate)
  const projects = tabProjects(data, fs.tab);
  if (data.agent) rail.appendChild(renderAgentScope(data.agent));
  if (projects.length >= 2) {
    if (fs.project !== 'All' && !projects.includes(fs.project)) fs.project = 'All';
    const projBar = el('div', 'fs-projects');
    for (const p of ['All', ...projects]) {
      const chip = el('button', 'fs-proj-chip' + (fs.project === p ? ' active' : ''), p);
      chip.type = 'button';
      chip.dataset.fsProj = p;
      chip.setAttribute('aria-pressed', String(fs.project === p));
      chip.addEventListener('click', () => {
        fs.project = p;
        renderFocusStage();
      });
      projBar.appendChild(chip);
    }
    rail.appendChild(projBar);
  } else {
    fs.project = 'All';
  }

  // Rail list
  const list = el('div', 'fs-rail-list');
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
    for (const it of entries.active) {
      list.appendChild(renderRailRow(it, {active: itemKey(it) === activeRootKey, tab: 'fyi'}));
    }
    if (!entries.active.length) list.appendChild(el('div', 'fs-rail-empty', 'Nothing here'));
  } else {
    if (entries.inProgress.length) {
      list.appendChild(el('div', 'fs-divider', 'In progress'));
      for (const it of entries.inProgress) {
        list.appendChild(renderRailRow(it, {
          active: !fs.historySelectedId && itemKey(it) === activeRootKey,
          tab: 'activity',
          badge: ['working', 'Working'],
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
          badge: ['done', 'Resolved'],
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

function renderHeadControls(it, {idx, total, agent, showCopy = true, showOpen = true} = {}) {
  const right = el('div', 'fs-head-right item-controls');

  const prev = el('button', 'fs-icon-btn', '↑');
  prev.type = 'button';
  prev.disabled = idx <= 0;
  prev.setAttribute('aria-label', 'Previous');
  prev.dataset.fsCtrl = 'prev';
  prev.addEventListener('click', () => stepSelection(-1));

  const next = el('button', 'fs-icon-btn', '↓');
  next.type = 'button';
  next.disabled = idx < 0 || idx >= total - 1;
  next.setAttribute('aria-label', 'Next');
  next.dataset.fsCtrl = 'next';
  next.addEventListener('click', () => stepSelection(1));

  right.append(prev, next);

  if (showCopy && it && !app.ui.obfuscate && it.id) {
    const key = itemKey(it);
    const btn = el('button', 'copy-ref');
    btn.type = 'button';
    H.setCopyState(btn, H.copiedRefs.has(key));
    if (it.role === 'acknowledgment') {
      btn.dataset.ackKey = key;
      btn.dataset.ackCtrl = 'copy';
    } else {
      btn.dataset.tierControl = 'copy:' + key;
    }
    btn.addEventListener('click', async () => {
      if (app.ui.obfuscate || !await H.copyText(String(it.id).trim() + ': ' + String(it.title || '').trim())) return;
      clearTimeout(H.copiedRefs.get(key));
      H.copiedRefs.set(key, setTimeout(() => {
        H.copiedRefs.delete(key);
        H.updateCopyControls(key);
      }, 1200));
      H.updateCopyControls(key);
    });
    right.appendChild(btn);
  }

  if (it?.has_graph && it.source) {
    const rmBtn = el('button', '', 'Roadmap');
    rmBtn.type = 'button';
    rmBtn.dataset.tierControl = 'roadmap:' + itemKey(it);
    rmBtn.addEventListener('click', () => {
      H.closePopover();
      openRoadmapDrawer(it.source, null, it.id);
    });
    right.appendChild(rmBtn);
  }

  const href = showOpen && !app.ui.obfuscate && agent ? agentLink(agent) : null;
  if (href) {
    const link = H.openRef(href, agent.name);
    if (it?.role === 'acknowledgment') {
      link.dataset.ackKey = itemKey(it);
      link.dataset.ackCtrl = 'open';
    } else if (it) {
      link.dataset.tierControl = 'lane:' + itemKey(it);
    }
    right.appendChild(link);
  }

  const closeBtn = el('button', 'fs-icon-btn fs-close-btn', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.dataset.fsCtrl = 'close';
  closeBtn.addEventListener('click', () => H.closePopover(true));
  right.appendChild(closeBtn);
  return right;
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
    if (live) H.openAgentOnMap(live);
    else renderFocusStage();
  });
  row.appendChild(go);
  if (!agent.brain) row.appendChild(agentStatus(agent));
  return row;
}

function renderAllClear(data) {
  const detail = el('div', 'fs-detail');
  const head = el('div', 'fs-head');
  head.appendChild(el('div', 'fs-head-left'));
  const right = el('div', 'fs-head-right item-controls');
  const closeBtn = el('button', 'fs-icon-btn fs-close-btn', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.addEventListener('click', () => H.closePopover(true));
  right.appendChild(closeBtn);
  head.appendChild(right);
  detail.appendChild(head);

  const box = el('div', 'fs-all-clear');
  const circle = el('div', 'fs-clear-circle', '✓');
  circle.setAttribute('aria-hidden', 'true');
  box.append(circle, el('div', 'fs-clear-title', 'All clear'));
  const agent = data.agent || liveAgentOf(fs.sentTo);
  if (agent && !agent.closed) box.appendChild(renderAgentJump(agent));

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

// Names the exact item and says what the message is not, for the agent that reads it.
function discussionPrefix(it, agent, tab) {
  const kind = tab === 'fyi' ? 'FYI' : 'task';
  return `Re: ${kind} ${itemKey(it)} - ${it.title}\n` +
    `Discussion only: not an answer, choice, approval or acknowledgment. The ${kind} stays open` +
    (it.chatOnly ? `, and its decision is made directly in ${hostName(agent)}` : '') + '.\n\n';
}

// Discuss on an open item, or the follow-up on an answered one. `tab` is the list the item belongs to; `change` runs
// whenever the delivery state may have moved. `pins` are the pinnedNotes that go along.
// The caller calls sync() once its own controls exist, and edited() when a pin changes.
function renderMessageBox(it, {agent, href, tab, change = () => {}, pins = null}) {
  const key = itemKey(it), deliveryKey = messageKey(it), open = tab !== 'activity';
  const state = H.pendingSends.get(deliveryKey) || {keepFailed: true, draft: messageDrafts.get(deliveryKey) || ''};
  state.keepFailed = true;
  const prefix = open ? discussionPrefix(it, agent, tab) : `Re: task ${it.id} - ${it.title}\n\n`;
  // On a decision card a question leaves its Asked mark. It is saved, so a chat-only task never gets one.
  const marksAsked = open && tab !== 'fyi' && !it.chatOnly && !!it.content_hash && !!(it.choices?.length || it.actions?.length);
  const box = el('div', 'fs-message');

  if (open) box.appendChild(el('div', 'fs-message-label', it.chatOnly ? 'Discussion only' : 'Discussion'));
  const trail = el('ul', 'fs-message-trail');
  trail.setAttribute('aria-label', 'Your messages');
  let drawn = null;
  function drawTrail() {
    const list = messageTrail.get(deliveryKey) || [], last = list.at(-1) || null;
    trail.hidden = !last;
    if (last === drawn) return;
    drawn = last;
    trail.replaceChildren(...[...list].reverse().map(message => {
      const row = el('li');
      row.append(el('span', 'fs-message-meta', `You · ${message.status} ${formatTimeHHMM(message.at)}`),
        el('span', 'fs-message-text', message.text));
      return row;
    }));
  }

  const form = el('form', 'fs-note-row fs-followup-row');
  const input = el('input', 'card-note-in fs-followup-in');
  input.type = 'text';
  input.value = state.draft || '';
  input.placeholder = open ? `Message ${agent.name}...` : `Send follow-up to ${agent.name}...`;
  input.setAttribute('aria-label', open ? `Message ${agent.name}` : `Follow-up to ${agent.name}`);
  input.dataset.tierControl = 'message:' + key;
  // On an open item the primary button is the answer, the acknowledgment or the link to the app.
  const send = el('button', open ? 'fs-sec-btn' : 'fs-pri-btn', 'Send ↵');
  send.type = 'submit';
  form.append(input, send);

  // A pasted image is written to disk to be sent, so a chat-only task takes words alone.
  let attachment = null;
  if (!it.chatOnly) {
    const imageScope = cardScope(it);
    if (!inFlight(state)) keepScreenshotFor(state, imageScope);
    attachment = cardScreenshot(input, deliveryKey, state, agent, imageScope, () => sync());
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
  box.append(trail, stopped);
  if (attachment) box.appendChild(attachment.box);
  box.append(form, status);

  const tooLong = () => new TextEncoder().encode(prefix + input.value + (pins?.text() || '')).length > 8192;

  function sync({resetDraft = false} = {}) {
    if (resetDraft) input.value = '';
    const over = tooLong(), busy = !!state.busy;
    input.readOnly = H.deliveryLocked(state);
    send.textContent = H.syncStopped(stopped, state, agent) ? 'Send & resume' : 'Send ↵';
    send.hidden = !!state.uncertain;
    send.disabled = busy || !!state.request || over || !!state.screenshotPending || (!input.value.trim() && !state.screenshot);
    attachment?.draw();
    checkBtn.hidden = !H.canCheck(state);
    checkBtn.disabled = busy;
    if (failOpen) failOpen.hidden = !state.failed && !state.uncertain;
    notice.textContent = over ? 'Over 8192 bytes' : noticeText(state.notice, app.ui.obfuscate);
    status.hidden = !notice.textContent && checkBtn.hidden && (!failOpen || failOpen.hidden);
    drawTrail();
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
      if (open) discussOpen.add(key);
      focusFailedItem(tab, key, state.notice, href, agent.name);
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
      });
    }
    req?.dropPins?.();
    const notStarted = isSavedNotStarted(result), said = acceptedText(result, agent.name, agent.host);
    if (req && !app.ui.obfuscate && !state.obfuscated) {
      messageTrail.set(deliveryKey, [...(messageTrail.get(deliveryKey) || []),
        {text: req.text || 'Screenshot', status: notStarted ? 'Saved · did not start' : result.status === 'queued' ? 'Queued' : 'Sent',
          at: Date.now() / 1000}].slice(-MAX_TRAIL));
      if (notStarted) warnNotStarted(deliveryKey, state, said, {name: agent.name, href});
      else showFocusToast(said);
    }
    state.busy = false;
    state.render?.({resetDraft: true});
    refreshAfterReply();
    if (req && marksAsked && !notStarted) {
      const {failed} = await changeReply({...req.task, kind: 'ask', choice: '', summary: req.asked}, {silent: true});
      if (failed && !app.ui.obfuscate) flash(said + '; could not mark asked', null, 15000, {sensitive: true});
    }
    setTimeout(refresh, 400);
  }

  // The item may have been revised, closed or handed to another agent while typing held back the redraw.
  function itemChanged() {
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
    sync();
    syncFocusPendingAcks();
  }
  input.addEventListener('input', () => {
    state.draft = input.value;
    if (input.value) messageDrafts.set(deliveryKey, input.value);
    else messageDrafts.delete(deliveryKey);
    edited();
  });
  input.addEventListener('keydown', e => {
    // A held Enter that opened Discuss must not send the saved draft.
    if (e.key === 'Enter' && e.repeat) e.preventDefault();
    if (open && e.key === 'Escape' && !e.isComposing && !input.readOnly && (input.value || state.screenshot || state.screenshotPending)) {
      e.stopPropagation();
      e.preventDefault();
      input.value = state.draft = '';
      messageDrafts.delete(deliveryKey);
      clearScreenshot(state);
      edited();
    }
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const words = input.value, text = words + (pins?.text() || ''), dropPins = pins?.take(), image = state.screenshot;
    if (!H.sendEnabled(agent) || state.busy || state.request || state.screenshotPending || (!words.trim() && !image) || tooLong()) return;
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
      if (open && H.isStopped(state, agent)) discussOpen.add(key);
      showStopped(state, agent, tab, key, href);
      return;
    }
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target,
      name: agent.name, text, dropPins, subject: it.title || it.id || '',
      asked: replySummary(words.trim() ? 'Asked: ' + words.trim() : 'Asked (screenshot)'),
      context: tab === 'fyi' ? 'Agents Map · FYI discussion' : open ? 'Agents Map · Task discussion' : 'Agents Map · Task reply',
      attached: !!image, allowResume: warned, to,
      // The server refuses a revision that is no longer current. It keeps none of this, and does not look up FYIs.
      task: open && tab !== 'fyi' && it.content_hash ? {source: it.source, id: it.id, hash: it.content_hash} : null,
    };
    if (await H.submitDelivery(deliveryKey, state, prefix + text, accept, key, image?.base64)) {
      if (open) discussOpen.add(key);
      showStopped(state, agent, tab, key, href);
    }
    syncFocusPendingAcks();
  });
  checkBtn.addEventListener('click', () => {
    if (H.sendEnabled(agent)) H.checkDelivery(deliveryKey, state, accept, lockedNotice(agent));
  });
  return {box, sync, edited, locked: () => H.deliveryLocked(state)};
}

// Swaps a card's answer controls for its message box and back. A message left behind it shows on the button.
function discussButton(it, open, closeLabel) {
  const key = itemKey(it), deliveryKey = messageKey(it), state = H.pendingSends.get(deliveryKey);
  const left = state?.uncertain ? 'uncertain' : state?.failed === 'not_started' ? 'did not start' : state?.failed ? 'not sent' : state?.busy || state?.request ? 'sending'
    : messageDrafts.has(deliveryKey) || state?.screenshot ? 'draft' : '';
  const button = el('button', 'fs-quiet-btn' + (open ? ' active' : ''), open ? closeLabel : 'Discuss' + (left && ' · ' + left));
  button.type = 'button';
  button.dataset.tierControl = 'discuss:' + key;
  button.setAttribute('aria-expanded', String(open));
  button.addEventListener('click', () => {
    if (open) discussOpen.delete(key);
    else {
      discussOpen.add(key);
      fyiReplyOpen.delete(key);
    }
    renderFocusStage();
    if (!open) focusMessage();
  });
  return button;
}

/* ---------- Focus Stage: Task Decision Card (Now / Backlog) ---------- */
function renderTaskDetail(it, data, idx, total, ancestors = []) {
  if (it.tier === 'team') it = {...it, choices: []};   // left over from a decision that is now being carried out
  const popover = $('popover');
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const readOnly = isReadOnlyItem(it);
  const editable = !readOnly && H.sendEnabled(agent);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  const deliveryKey = cardKey('task', it);
  const state = H.pendingSends.get(deliveryKey) || {keepFailed: true};
  state.panel = popover;
  if (!readOnly) H.syncCardRevision(it, deliveryKey, state);   // an unsent answer waits for the task to ask again

  const detail = el('div', 'fs-detail fs-card' + (it.snoozedUntil ? ' snoozed' : ''));
  detail.dataset.itemKey = key;
  detail.tabIndex = -1;
  const imminent = it.now_bucket === 1 && Number.isFinite(it.dueAt);
  const urgent = it.tier === 'now' && !it.snoozedUntil && (it.overdue || it.priority === 'high' || imminent);
  detail.classList.toggle('urgent', urgent);

  // Header
  const head = el('div', 'fs-head');
  const left = el('div', 'fs-head-left');
  const disc = cliDiscEl(it.agentAbbr, it.agentCliClass);
  if (disc) left.appendChild(disc);
  const agentName = ownerLabel(it);
  if (agentName) left.appendChild(el('strong', 'fs-agent-name', agentName));
  const owner = ownerOf(it);
  if (owner && !owner.brain) left.appendChild(agentStatus(owner));
  if (!app.ui.obfuscate && it.projectName && it.projectName !== agentName) {
    left.appendChild(el('span', 'fs-meta-pill', it.projectName));
  }
  if (!readOnly && (it.priority === 'high' || it.priority === 'low')) {
    const pPill = el('span', 'fs-meta-pill reason-chip ' + (it.priority === 'high' ? 'prio-high' : 'prio-low'));
    pPill.append(renderPrioritySignal(it.priority), document.createTextNode(' ' + (it.priority === 'high' ? 'High' : 'Low')));
    left.appendChild(pPill);
  }
  if (!app.ui.obfuscate && it.effort) left.appendChild(el('span', 'fs-meta-pill', it.effort));
  if (!app.ui.obfuscate && it.gate) {
    left.appendChild(el('span', 'fs-meta-pill' + (it.stakes === 'high' ? ' gate' : ''), it.gate));
  }
  if (!app.ui.obfuscate && it.chatOnly) left.appendChild(el('span', 'fs-meta-pill', 'Chat only'));
  if (it.tier === 'coming' || it.waitingOn.length) {
    left.appendChild(el('span', 'fs-meta-pill reason-chip blocked',
      'blocked' + (it.waitingOn.length ? ' · needs ' + it.waitingOn.join(', ') : '')));
  }
  if (it.tier === 'now') {
    if (it.overdue) {
      const dueTime = Number.isFinite(it.dueAt) ? ' · ' + formatTimeHHMM(it.dueAt) : '';
      left.appendChild(el('span', 'fs-meta-pill reason-chip over',
        'overdue since ' + formatRecordDay(it.due).replace(/^(Today|Yesterday)$/, s => s.toLowerCase()) + dueTime));
    } else if (it.due) {
      const due = el('span', 'fs-meta-pill reason-chip soon', H.dueChip(it));
      if (Number.isFinite(it.dueAt)) {
        const cd = due.appendChild(el('span'));
        cd.dataset.dueAt = it.dueAt;
        H.syncDueCountdown(cd);
      }
      left.appendChild(due);
    }
  } else if (it.tier === 'later') {
    const dueTime = Number.isFinite(it.dueAt) ? ' · ' + formatTimeHHMM(it.dueAt) : '';
    if (it.due) left.appendChild(el('span', 'fs-meta-pill reason-chip', 'due ' + formatCalendarDay(it.due) + dueTime));
    if (it.entersNow) left.appendChild(el('span', 'fs-meta-pill reason-chip', 'moves to Now ' + formatCalendarDay(it.entersNow)));
    if (it.stale) left.appendChild(el('span', 'fs-meta-pill reason-chip stale', formatRecordDay(it.recordDate) + ' · stale'));
  } else if (it.tier === 'team') {
    const meta = itemMeta(it);
    if (meta) left.appendChild(el('span', 'fs-meta-pill reason-chip' + (it.overdue ? ' over' : ''), meta));
  }
  if (!app.ui.obfuscate && it.delivery) {
    left.appendChild(el('span', 'fs-meta-pill reason-chip' + (it.pastDelivery ? ' over' : ''),
      (it.pastDelivery ? 'past delivery · ' : 'delivery · ') + formatDelivery(it)));
  }
  head.append(left, renderHeadControls(it, {idx, total, agent}));
  detail.appendChild(head);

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

  const titleRow = el('div', 'fs-title-row');
  titleRow.appendChild(el('h2', 't-reason fs-title', it.title));
  const verSwitch = renderVersionSwitch(it, key, () => renderFocusStage());
  if (verSwitch) titleRow.appendChild(verSwitch);
  scroll.appendChild(titleRow);

  // Full un-clamped summary/next/nowReason
  const prose = [it.tier === 'now' ? it.nowReason : '', it.summary, it.next];
  const parts = [...new Set(prose.map(p => (p || '').trim()).filter(Boolean))];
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

  const choices = it.choices || [];
  const actions = it.actions || [];
  const hasChoices = choices.length > 0 && actions.length === 0;
  const activeMode = () => {
    if (H.cardModes.get(deliveryKey) === 'none' && hasChoices) return 'none';
    if (actions.length) return 'action';
    if (choices.length) return 'choice';
    return 'reply';
  };
  const selectedChoice = () => choices.find(c => c.key === H.cardChoices.get(deliveryKey)) || choices.find(c => c.recommended) || null;
  const locked = inFlight(state);
  const renderedLocked = locked;
  const pinsKey = messageKey(it);
  const pinsLocked = () => inFlight(state) || !!message?.locked();
  function syncPins() {
    const held = pinsLocked();
    for (const field of detail.querySelectorAll('.rc-pin-in')) field.readOnly = held;
    for (const button of detail.querySelectorAll('.rc-pin-btn, .rc-pin-del')) button.disabled = held;
  }

  function clearFailed() {
    H.forgetOutcome(deliveryKey, state);
    H.syncCardRevision(it, deliveryKey, state);
  }

  const curMode = activeMode();
  // One composer at a time: a message box takes the place of the answer controls. A chat-only task has no others.
  const discussing = editable && (it.chatOnly || (discussOpen.has(key) && !isUnsettled(state) && !state.marking));
  // A closed owner can take no answer, and a chat-only task none here, so its card shows no choice as made.
  const choiceActive = !discussing && !it.chatOnly && !it.closedAgentId && (curMode === 'choice' || curMode === 'action');
  const choosable = editable && !it.chatOnly;   // a chat-only task shows its choices to read

  // Rich declarative blocks (masked when obfuscated)
  if (!app.ui.obfuscate) {
    if (isVisualGrid(it)) {
      const grid = renderVisualChoiceGrid(it, key, {
        editable: choosable,
        selectedKey: choiceActive ? selectedChoice()?.key : null,
        locked,
        onSelect: choiceKey => {
          clearFailed();
          discussOpen.delete(key);
          H.cardChoices.set(deliveryKey, choiceKey);
          if (!actions.length) H.cardModes.set(deliveryKey, 'choice');
          renderFocusStage();
        },
      });
      if (grid) scroll.appendChild(grid);
    } else if (hasHeroPreview(it)) {
      const hero = renderHeroPreview(it, key, {
        editable,
        selectedChoice: selectedChoice(),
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

    const kpis = renderMetricsGrid(it.metrics);
    if (kpis) scroll.appendChild(kpis);
    const checks = renderChecksList(it.checks);
    if (checks) scroll.appendChild(checks);
    const table = renderComparisonTable(it.table);
    if (table) scroll.appendChild(table);
    const banner = renderImpactBanner(it);
    if (banner) scroll.appendChild(banner);

    if (choices.length && !isVisualGrid(it)) {
      const rows = renderChoiceRows(it, key, {
        editable: choosable,
        selectedKey: choiceActive ? selectedChoice()?.key : null,
        locked,
        onSelect: choiceKey => {
          clearFailed();
          discussOpen.delete(key);
          H.cardChoices.set(deliveryKey, choiceKey);
          if (!actions.length) H.cardModes.set(deliveryKey, 'choice');
          renderFocusStage();
        },
      });
      if (rows) scroll.appendChild(rows);
    }
  }

  if (it.reply?.kind === 'ask') {
    scroll.appendChild(H.askedNote(it, key));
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
  foot.appendChild(snoozeSlot);

  const prefix = `Re: task ${it.id} - ${it.title}\n\n`;
  const tooLong = text => new TextEncoder().encode(prefix + text).length > 8192;

  const mode = curMode;
  const sel = selectedChoice();
  const isPlain = !it.chatOnly && !choices.length && !actions.length;
  const showNoteRow = !app.ui.obfuscate && editable && !it.chatOnly && !discussing &&
    (mode === 'none' || isPlain || noteOpen.has(key));

  // The image belongs to the visible note, on this revision of the card.
  const imageScope = cardScope(it);
  if (editable && !locked) {
    if (showNoteRow || discussing) keepScreenshotFor(state, imageScope);
    else clearScreenshot(state);
  }

  let input = null, attachment = null;
  if (showNoteRow) {
    const noteRow = el('div', 'fs-note-row');
    input = el('input', 'card-note-in fs-note-in');
    input.type = 'text';
    input.value = H.composerDrafts.get(deliveryKey) || '';
    input.readOnly = locked;
    input.dataset.tierControl = 'note:' + key;
    input.placeholder = mode === 'none' ? 'What should happen instead...'
      : isPlain ? 'Reply...' : `Add a note for ${agent.name}...`;
    input.setAttribute('aria-label', mode === 'choice' || mode === 'action' ? 'Note' : 'Reply');
    input.addEventListener('input', () => {
      clearFailed();
      if (input.value) H.composerDrafts.set(deliveryKey, input.value);
      else H.composerDrafts.delete(deliveryKey);
      if (activeMode() !== mode) {
        renderFocusStage();
        return;
      }
      syncFooterState();
    });
    input.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && !input.readOnly && (input.value || state.screenshot || state.screenshotPending)) {
        e.stopPropagation();
        e.preventDefault();
        input.value = '';
        H.composerDrafts.delete(deliveryKey);
        clearScreenshot(state);
        syncFooterState();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (e.repeat || activeMode() === 'action') return;
        const pri = foot.querySelector('.fs-pri-btn:not(:disabled):not([data-action])');
        pri?.click();
      }
    });
    noteRow.appendChild(input);
    attachment = cardScreenshot(input, deliveryKey, state, agent, imageScope, () => syncFooterState());
    foot.append(attachment.box, noteRow);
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
  const origTab = it.tier === 'later' ? 'backlog' : 'now';
  const message = discussing ? renderMessageBox(it, {
    agent, href, tab: origTab, change: syncPins, pins: pinnedNotes(pinsKey, activeHeroImage(it, key, sel)),
  }) : null;
  if (message) foot.appendChild(message.box);
  else foot.append(stopped, status);

  // Actions row
  const actionsRow = el('div', 'fs-foot-actions');
  const footLeft = el('div', 'fs-foot-left');
  const footRight = el('div', 'fs-foot-right');

  let discussBtn = null, noteBtn = null, noneBtn = null;

  if (!app.ui.obfuscate) {
    if (editable && !it.chatOnly) {
      discussBtn = discussButton(it, discussing, '← Back to answer');
      footLeft.appendChild(discussBtn);
    }
    if (editable && !it.chatOnly && !discussing && (choices.length || actions.length)) {
      noteBtn = el('button', 'fs-quiet-btn' + (noteOpen.has(key) ? ' active' : ''), 'Note');
      noteBtn.type = 'button';
      noteBtn.dataset.fsCtrl = 'note-toggle:' + key;
      noteBtn.disabled = locked;
      noteBtn.addEventListener('click', () => {
        clearFailed();
        if (noteOpen.has(key)) noteOpen.delete(key);
        else noteOpen.add(key);
        renderFocusStage();
        if (noteOpen.has(key)) popover.querySelector('.fs-note-in')?.focus({preventScroll: true});
      });

      footLeft.appendChild(noteBtn);
    }

    if (it.attention && canEdit()) {
      if (it.snoozedUntil) {
        footLeft.appendChild(H.snoozeBadge(it));
      } else {
        const snBtn = el('button', 'fs-quiet-btn snooze-btn', 'Snooze ▾');
        snBtn.type = 'button';
        snBtn.setAttribute('aria-label', 'Snooze');
        snBtn.setAttribute('aria-expanded', 'false');
        snBtn.dataset.tierControl = 'snooze:' + key;
        snBtn.addEventListener('click', () => {
          const open = H.getSnoozePicker()?.trigger === snBtn;
          H.closeSnoozePicker(false);
          if (!open && canEdit()) H.openSnoozePicker(snBtn, it, snoozeSlot);
        });
        footLeft.appendChild(snBtn);
      }
    }
  }

  function clearAnswer() {
    H.composerDrafts.delete(deliveryKey);
    H.cardModes.delete(deliveryKey);
    H.cardChoices.delete(deliveryKey);
    noteOpen.delete(key);
    clearPins(pinsKey);
  }

  async function finalizeAcceptedTask(req, result) {
    const {to} = req;   // not `agent`: the task can be with another one by now
    noteSentTo(to, req.target);
    if (H.sentAvailable()) {
      void recordSent({
        id: req.id, name: to.name, target: sentTarget(req.target, to), text: req.text,
        status: sentStatus(result), context: 'Agents Map · Task reply', subject: req.subject, attached: req.attached,
      });
    }
    const message = acceptedText(result, to.name, to.host);
    if (isSavedNotStarted(result)) {
      H.clearAcceptedSend(deliveryKey, state);
      clearAnswer();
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
    clearScreenshot(state);
    state.notice = app.ui.obfuscate ? '' : message;
    // Being carried out by now, the task is something to read: it stays selected.
    if (fs.selectedKey === key && !isReadOnlyKey(key)) fs.selectedKey = findNextKey(getTabData(), origTab, key);
    optimisticallyResolved.set(key, {
      hash: it.content_hash,
      summary: req?.reply?.summary || 'Replied',
      replied_at: new Date().toISOString(),
    });
    // Sending redrew this card, so find it by key: a focused note or pin would hold back the next card.
    const field = document.activeElement, card = field?.closest('.fs-card');
    if (card?.dataset.itemKey === key && field.matches('.card-note-in, .rc-pin-in')) card.focus({preventScroll: true});
    refreshAfterReply();
    const {saved, failed, stale} = req?.reply ? await changeReply(req.reply, {silent: true}) : {saved: false, failed: false, stale: false};
    if (!saved) optimisticallyResolved.delete(key);
    clearAnswer();
    state.uncertain = false;
    state.marking = false;
    H.pendingSends.delete(deliveryKey);
    if (!app.ui.obfuscate) {
      recordActivityHistory({
        key, kind: 'task', title: req.subject, outcome: req.reply.summary,
        agentId: to.id, agentEnv: to.env, agentName: to.name, agentAbbr: to.abbr, agentCliClass: to.cliClass,
        projectName: to.projectName,
      });
      showFocusToast(message);
      flash(stale ? message + '; task updated' : failed ? message + '; could not mark answered' : message,
        to.href ? {label: 'Open ' + to.name + ' ↗', href: to.href} : null, 15000, {sensitive: true});
    }
    state.render?.({resetDraft: true});
    refreshAfterReply();
    setTimeout(refresh, 400);
  }

  async function runSend({kind, choiceKey = '', text, summary}) {
    const image = showNoteRow ? state.screenshot : null;
    if (inFlight(state) || state.uncertain || state.screenshotPending || !it.content_hash || (kind === 'choice' && !choiceKey) || (!text && !image) || tooLong(text) ||
        !H.sendEnabled(agent)) return;
    const warned = H.stoppedShown(stopped), to = state.to = recipient(agent, it, href);
    state.obfuscated = false;
    state.busy = true;
    H.pendingSends.set(deliveryKey, state);
    syncFooterState();

    await H.resolveForSend(state, agent, warned);
    if (!state.target || !H.sendEnabled(agent) || (image && state.screenshot !== image)) {
      state.busy = false;
      if (!(state.failed || H.isStopped(state, agent)) || app.ui.obfuscate || state.obfuscated) H.releasePending(deliveryKey, state);
      if (detail.isConnected) syncFooterState();
      else if (state.failed || !H.isStopped(state, agent)) focusFailedItem(origTab, key, state.notice, href, agent.name);
      else state.render?.();
      showStopped(state, agent, origTab, key, href);
      return;
    }

    const task = {source: it.source, id: it.id, hash: it.content_hash};
    state.request = {
      id: H.requestId(), epoch: state.target.app_epoch, target: state.target, task,
      name: agent.name, subject: it.title, text, attached: !!image, allowResume: warned, to,
      reply: {...task, kind, choice: choiceKey, summary: replySummary(summary) || 'Replied'},
    };

    if (await H.submitDelivery(deliveryKey, state, prefix + text, res => finalizeAcceptedTask(state.request, res), key, image?.base64)) {
      showStopped(state, agent, origTab, key, href);
    }
  }

  function buildPayload(actionLabel = null) {
    // Include note text ONLY when the note composer is actually visible.
    const note = showNoteRow && input ? input.value.trim() : '';
    const shot = showNoteRow && !!state.screenshot;   // an image can stand in for the words
    const img = activeHeroImage(it, key, sel);
    const pins = formatPinnedNotes(pinsKey, img);
    if (actionLabel != null) {
      const choiceLine = sel ? `\nChoice: ${sel.key} - ${sel.label}` : '';
      // agents_map.py requires choice: '' whenever kind === 'reply'.
      return {
        kind: 'reply',
        choiceKey: '',
        text: `Action: ${actionLabel}${choiceLine}` + (note ? `\nNote: ${note}` : '') + pins,
        summary: actionLabel + (sel ? ` (${sel.key})` : '') + (note ? ` - ${note}` : ''),
      };
    }
    const m = activeMode();
    if (m === 'none') {
      return {
        kind: 'none', choiceKey: '',
        text: note || shot ? 'Choice: None of these' + (note ? `\nNote: ${note}` : '') + pins : '',
        summary: note ? `None: ${note}` : shot ? 'None (screenshot)' : '',
      };
    }
    if (m === 'choice') {
      if (!sel) return {kind: 'choice', choiceKey: '', text: '', summary: ''};
      return {
        kind: 'choice',
        choiceKey: sel.key,
        text: `Choice: ${sel.key} - ${sel.label}` + (note ? `\nNote: ${note}` : '') + pins,
        summary: `Choice ${sel.key}: ${sel.label}` + (note ? ` - ${note}` : ''),
      };
    }
    return {
      kind: 'reply', choiceKey: '', text: note || shot ? `${note}${pins}`.trim() : '',
      summary: note || (shot ? 'Screenshot' : ''),
    };
  }

  const dangerCls = it.stakes === 'high' ? ' danger' : '';
  let primaryBtn = null;
  const secondaryActionBtns = [];

  if (!app.ui.obfuscate) {
    if (it.chatOnly) {
      if (href) {
        const link = H.taskLink(href, 'Open in ' + hostName(agent) + ' ↗', 'fs-pri-btn fs-link-btn');
        footRight.appendChild(link);
      }
    } else if (editable && !discussing) {
      if (actions.length) {
        for (const label of actions.slice(1)) {
          const b = el('button', 'fs-sec-btn', label);
          b.type = 'button';
          b.dataset.action = label;
          b.addEventListener('click', () => runSend(buildPayload(label)));
          secondaryActionBtns.push(b);
          footRight.appendChild(b);
        }
        primaryBtn = el('button', 'btn-send fs-pri-btn' + dangerCls, actions[0]);
        primaryBtn.type = 'button';
        primaryBtn.dataset.action = actions[0];
        primaryBtn.dataset.tierControl = 'send:' + key;
        primaryBtn.addEventListener('click', () => runSend(buildPayload(actions[0])));
        footRight.appendChild(primaryBtn);
      } else if (choices.length) {
        noneBtn = el('button', 'fs-sec-btn' + (mode === 'none' ? ' active' : ''), 'None of these');
        noneBtn.type = 'button';
        noneBtn.dataset.mode = 'none';
        noneBtn.dataset.tierControl = 'none:' + key;
        noneBtn.addEventListener('click', () => {
          clearFailed();
          if (H.cardModes.get(deliveryKey) === 'none') H.cardModes.set(deliveryKey, 'choice');
          else H.cardModes.set(deliveryKey, 'none');
          renderFocusStage();
          if (H.cardModes.get(deliveryKey) === 'none') popover.querySelector('.fs-note-in')?.focus({preventScroll: true});
        });
        footRight.appendChild(noneBtn);

        const priLabel = mode === 'none' ? 'Send ↵' : (sel ? `Go with ${sel.key} ↵` : 'Send ↵');
        primaryBtn = el('button', 'btn-send fs-pri-btn' + dangerCls, priLabel);
        primaryBtn.type = 'button';
        primaryBtn.dataset.tierControl = 'send:' + key;
        primaryBtn.addEventListener('click', () => runSend(buildPayload()));
        footRight.appendChild(primaryBtn);
      } else {
        primaryBtn = el('button', 'btn-send fs-pri-btn' + dangerCls, 'Send ↵');
        primaryBtn.type = 'button';
        primaryBtn.dataset.tierControl = 'send:' + key;
        primaryBtn.addEventListener('click', () => runSend(buildPayload()));
        footRight.appendChild(primaryBtn);
      }
    }
  }

  const primaryLabel = primaryBtn?.textContent;

  checkBtn.addEventListener('click', () => {
    if (!H.sendEnabled(agent)) return;
    H.checkDelivery(deliveryKey, state, res => finalizeAcceptedTask(state.request, res), 'Delivery uncertain');
  });

  function syncFooterState({resetDraft = false} = {}) {
    if (resetDraft && input) input.value = '';
    const isLocked = inFlight(state);
    const liveMode = activeMode();
    const payload = actions.length ? buildPayload(actions[0]) : buildPayload();
    const over = tooLong(payload.text);
    const unchosen = payload.kind === 'choice' && !payload.choiceKey;   // None sends without a choice
    const preparing = !!state.screenshotPending;
    if (input) input.readOnly = isLocked;
    attachment?.draw();
    if (discussBtn) discussBtn.disabled = isUnsettled(state) || !!state.marking;
    syncPins();
    if (noteBtn) noteBtn.disabled = isLocked;
    if (noneBtn) noneBtn.disabled = isLocked;
    checkBtn.hidden = !H.canCheck(state) || !!state.marking;
    checkBtn.disabled = !!(state.busy || state.marking);
    if (failOpen) syncFailOpen(failOpen, state.failed || (state.uncertain && !state.marking), state, agent, href);
    const resumes = H.syncStopped(stopped, state, editable && !discussing && !state.marking ? agent : null);
    notice.textContent = over ? 'Over 8192 bytes' : noticeText(state.notice, app.ui.obfuscate);
    status.hidden = !notice.textContent && checkBtn.hidden && (!failOpen || failOpen.hidden);
    const modeMismatch = mode !== liveMode;
    if (primaryBtn) {
      primaryBtn.textContent = resumes ? resumeLabel(primaryLabel) : primaryLabel;
      primaryBtn.hidden = !!state.uncertain;
      primaryBtn.disabled = isLocked || !!state.uncertain || preparing || modeMismatch || unchosen || !it.content_hash ||
        (!payload.text && !(showNoteRow && state.screenshot)) || over;
    }
    for (const b of secondaryActionBtns) {
      b.textContent = resumes ? resumeLabel(b.dataset.action) : b.dataset.action;
      b.hidden = !!state.uncertain;
      b.disabled = isLocked || !!state.uncertain || preparing || modeMismatch || !it.content_hash || over;
    }
  }

  state.render = opts => {
    if (!isFocusStageOpen() && !isReadOnlyKey(key)) return;
    if (detail.isConnected && !readOnly) {
      const nextLocked = inFlight(state);
      const hashChanged = !nextLocked && H.cardHashes.has(deliveryKey) && H.cardHashes.get(deliveryKey) !== it.content_hash;
      if (hashChanged || nextLocked !== renderedLocked) {
        if (hashChanged) {
          H.syncCardRevision(it, deliveryKey, state);
          const activeEl = document.activeElement;
          if (activeEl && detail.contains(activeEl) && activeEl.matches('.card-note-in, .rc-pin-in')) {
            detail.focus({preventScroll: true});
          }
        }
        renderFocusStage();
        return;
      }
      syncFooterState(opts);
    } else if (state.failed || state.uncertain) {
      const to = contactOf(state, agent, href);
      focusFailedItem(origTab, key, state.notice, to.href, to.name);
    }
  };
  syncFooterState();
  message?.sync();

  actionsRow.append(footLeft, footRight);
  foot.appendChild(actionsRow);
  if (!readOnly || footRight.hasChildNodes()) detail.appendChild(foot);
  return detail;
}

/* ---------- Focus Stage: a question from T3 Code ---------- */
function renderQuestionDetail(it, idx, total) {
  const agent = app.model.allById.get(it.agentId);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  const detail = el('div', 'fs-detail fs-card fs-question');
  detail.dataset.itemKey = itemKey(it);
  detail.tabIndex = -1;
  detail.question = fs.question = {item: it, ref: it.id, agentId: it.agentId, env: agent?.env};

  const head = el('div', 'fs-head');
  const left = el('div', 'fs-head-left');
  const disc = cliDiscEl(it.agentAbbr, it.agentCliClass);
  if (disc) left.appendChild(disc);
  left.appendChild(el('strong', 'fs-agent-name', it.agentName));
  if (agent) left.appendChild(agentStatus(agent));
  if (it.projectName && it.projectName !== it.agentName) left.appendChild(el('span', 'fs-meta-pill', it.projectName));
  head.append(left, renderHeadControls(it, {idx, total, agent, showCopy: false}));

  const scroll = el('div', 'fs-scroll');
  const {nodes, foot} = renderQuestion(it, {
    openLink: () => href && H.taskLink(href, 'Open in T3 Code ↗', 'fs-sec-btn fs-link-btn'),
    // The pressed button is about to go, and a focused field would hold back the redraw.
    settle: () => detail.focus({preventScroll: true}),
  });
  scroll.append(el('h2', 't-reason fs-title', it.title), ...nodes);
  detail.append(head, scroll, foot);
  return detail;
}

// True when the question on screen was answered or withdrawn: its card then goes at once, even while typing.
export function questionCardGone() {
  const card = isFocusStageOpen() && $('popover').querySelector('.fs-question');
  return !!card && !questionLive(card.question);
}

const answeredFor = new WeakMap();   // question entry -> whom its answer under way is for, never what it says
onQuestionChange((entry, outcome) => {
  const open = isFocusStageOpen();
  if (entry.phase === 'sending') {   // the press on Submit
    const agent = app.model.allById.get(entry.agentId);
    if (agent?.env === entry.env) answeredFor.set(entry, pressedFor(agent));
  } else if (outcome === 'recorded') noteSentTo(answeredFor.get(entry));
  const shown = open && $('popover').querySelector('.fs-question')?.question.ref === entry.ref;
  // The next refresh can take the card of an ended question, and its notice with it: the bar says it too.
  const ended = entry.phase === 'closed' && !entry.reload;
  if (outcome && entry.notice && !app.ui.obfuscate) {
    if (outcome === 'recorded') {
      if (open) showFocusToast(entry.notice);
      else flash(entry.notice, null, 15000, {sensitive: true});
    } else if (!shown || ended) {
      // Another environment can hold the same thread id: only the thread that asked is offered.
      const agent = app.model.allById.get(entry.agentId), href = agent?.env === entry.env ? agentLink(agent) : null;
      flash(entry.notice, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    }
  }
  // All clear can be up already: the map may stop listing a question before its answer is confirmed.
  if (shown || outcome === 'recorded') refreshAfterReply();
});

/* ---------- Focus Stage: FYI Detail Pane ---------- */
function renderFyiDetail(it, data, filteredFyiItems, idx, total) {
  const popover = $('popover');
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const editable = H.sendEnabled(agent);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;

  const detail = el('div', 'fs-detail fs-card ack' + (isFreshAck(it) ? ' ack-unseen' : '') + (isAckPending(key) ? ' acking' : ''));
  detail.dataset.itemKey = key;
  detail.tabIndex = -1;

  const head = el('div', 'fs-head');
  const left = el('div', 'fs-head-left');
  const disc = cliDiscEl(it.agentAbbr, it.agentCliClass);
  if (disc) left.appendChild(disc);
  const agentName = ownerLabel(it);
  if (agentName) left.appendChild(el('strong', 'fs-agent-name', agentName));
  if (!app.ui.obfuscate && it.projectName && it.projectName !== agentName) {
    left.appendChild(el('span', 'fs-meta-pill', it.projectName));
  }
  const owner = ownerOf(it);
  if (owner && !owner.brain) left.insertBefore(agentStatus(owner), left.querySelector('.fs-meta-pill'));
  const dateLabel = formatRecordDate(it);
  if (dateLabel) left.appendChild(el('span', 'fs-meta-pill', dateLabel));
  const meta = itemMeta(it);
  if (meta) left.appendChild(el('span', 'fs-meta-pill', meta));
  head.append(left, renderHeadControls(it, {idx, total, agent}));
  detail.appendChild(head);

  const scroll = el('div', 'fs-scroll');
  scroll.appendChild(el('h2', 't-reason fs-title', it.title));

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
  detail.appendChild(scroll);

  const foot = el('div', 'fs-foot');
  const replyDraftKey = cardKey('fyi', it);
  const replyState = H.pendingSends.get(replyDraftKey) || {keepFailed: true, draft: H.composerDrafts.get(replyDraftKey) || ''};
  replyState.keepFailed = true;
  const prefix = `Re: FYI ${it.id} - ${it.title}\n\n`;
  let replyInput = null;
  let replyShot = null;
  const stopped = H.stoppedNote();
  let replySendBtn = null;
  let replyToggle = null;
  let discussBtn = null;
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

  // One composer at a time: a reply under way, or one that must be checked, comes before the discussion.
  const discussing = editable && discussOpen.has(key) && !isUnsettled(replyState);
  const showFyiComposer = editable && !discussing && (fyiReplyOpen.has(key) || replyState.busy || replyState.request || replyState.failed || replyState.uncertain);

  const eligibleFilteredFyis = () => filteredFyiItems.filter(a => !fyiUnsettled(a));

  function syncFyiReply() {
    const text = replyInput ? replyInput.value : (replyState.draft || '');
    const over = new TextEncoder().encode(prefix + text).length > 8192;
    const busy = !!replyState.busy;
    if (replyInput) replyInput.readOnly = H.deliveryLocked(replyState);
    const resumes = H.syncStopped(stopped, replyState, replySendBtn ? agent : null);
    if (replySendBtn) {
      replySendBtn.textContent = resumes ? 'Send & resume' : 'Send ↵';
      replySendBtn.hidden = !!replyState.uncertain;
      replySendBtn.disabled = busy || !!replyState.request || over || !!replyState.screenshotPending ||
        (!text.trim() && !replyState.screenshot);
    }
    replyShot?.draw();
    // A reply also acknowledges, so it waits for a discussion that is still under way.
    if (replyToggle) replyToggle.disabled = fyiUnsettled(it);
    if (discussBtn) discussBtn.disabled = isUnsettled(replyState);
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
    replyInput.placeholder = `Reply to ${agent.name}...`;
    replyInput.setAttribute('aria-label', `Reply to ${agent.name}`);
    replyInput.dataset.tierControl = 'fyi-note:' + key;
    replySendBtn = el('button', 'fs-sec-btn', 'Send ↵');
    replySendBtn.type = 'submit';
    form.append(replyInput, replySendBtn);
    const imageScope = cardScope(it);
    if (!inFlight(replyState)) keepScreenshotFor(replyState, imageScope);
    replyShot = cardScreenshot(replyInput, replyDraftKey, replyState, agent, imageScope, () => syncFyiReply());
    replyInput.addEventListener('input', () => {
      replyState.draft = replyInput.value;
      if (replyInput.value) H.composerDrafts.set(replyDraftKey, replyInput.value);
      else H.composerDrafts.delete(replyDraftKey);
      H.forgetOutcome(replyDraftKey, replyState);
      syncFyiReply();
      syncFocusPendingAcks();
    });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const words = replyInput.value, image = replyState.screenshot;
      if (!H.sendEnabled(agent) || replyState.busy || replyState.request || replyState.screenshotPending ||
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
        context: 'Agents Map · FYI reply', attached: !!image, allowResume: warned, to,
        ackItem: it.content_hash ? {source: it.source, id: it.id, hash: it.content_hash} : null,
      };
      if (await H.submitDelivery(replyDraftKey, replyState, prefix + words, acceptFyiReply, key, image?.base64)) {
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
  const message = discussing ? renderMessageBox(it, {agent, href, tab: 'fyi', change: () => syncFyiReply()}) : null;
  foot.appendChild(message ? message.box : status);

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
        discussOpen.delete(key);
      }
      renderFocusStage();
      if (fyiReplyOpen.has(key)) popover.querySelector('.fs-note-in')?.focus({preventScroll: true});
    });
    discussBtn = discussButton(it, discussing, 'Discuss');
    footLeft.append(replyToggle, discussBtn);
  }

  // Acknowledge ONLY currently displayed (filtered) FYIs that have no active/uncertain reply delivery.
  if (canEdit() && ackPayload(filteredFyiItems).length >= 4) {
    ackAllBtn = el('button', 'ack-all fs-sec-btn', 'Ack all');
    ackAllBtn.type = 'button';
    ackAllBtn.dataset.ackKey = '';
    ackAllBtn.dataset.ackCtrl = 'Ack all';
    ackAllBtn.addEventListener('click', async () => {
      // Recompute eligible items at click time so an active/uncertain FYI reply is never discarded.
      const eligible = eligibleFilteredFyis();
      const livePayload = ackPayload(eligible);
      if (livePayload.length < 4) { syncFyiReply(); return; }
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
        showFocusToast(`Acknowledged ${confirmed.size || livePayload.length} items`);
      }
    });
    footRight.appendChild(ackAllBtn);
  }

  const singlePayload = ackPayload([it]);
  if (canEdit() && singlePayload.length) {
    ackBtn = el('button', 'ack-one fs-pri-btn', 'Ack ↵');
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

  syncFyiReply();
  message?.sync();
  actionsRow.append(footLeft, footRight);
  foot.appendChild(actionsRow);
  detail.appendChild(foot);
  return detail;
}

/* ---------- Focus Stage: Activity Detail (In progress / History) ---------- */
// What the agent is doing now, in the map's own words: only a confirmed idle agent is called idle.
function syncRunPill(pill, agent) {
  const label = !agent ? 'not on the map' : agent.closed ? stateText(agent) : agent.run !== 'failed' && stateText(agent).startsWith('idle') ? 'idle' : stateText(agent, true);
  const live = agent && !agent.closed;
  pill.className = 'fs-run-pill ' + (live && agent.run === 'running' ? 'running'
    : live && (agent.run === 'waiting' || agent.run === 'failed') ? 'waiting' : 'idle');
  pill.lastChild.textContent = label[0].toUpperCase() + label.slice(1);
}
function runPill(agent) {
  const pill = el('span'), dot = el('span', 'fs-run-dot');
  dot.setAttribute('aria-hidden', 'true');
  pill.append(dot, el('span'));
  pill.dataset.runAgent = agent.id;
  syncRunPill(pill, agent);
  return pill;
}
// Its model beside that state, worded as in Mini Chat: only for the open, confirmed session the card names, and only a model that is known.
function syncModelTag(tag, agent) {
  const known = agent && !app.ui.obfuscate && !agent.closed && !agent.stale && t3Env(agent) === tag.dataset.modelEnv && agent.model !== 'default';
  const label = known ? H.modelLabel(agent.model, agent.effort) : '';
  if (tag.textContent !== label) tag.textContent = label;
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
  if (!isFocusStageOpen()) return;
  for (const tag of $('popover').querySelectorAll('[data-model-agent]')) syncModelTag(tag, app.model.allById.get(tag.dataset.modelAgent));
  for (const pill of $('popover').querySelectorAll('[data-run-agent]')) syncRunPill(pill, app.model.allById.get(pill.dataset.runAgent));
}

function renderProgressDetail(it, idx, total) {
  const key = itemKey(it);
  const agent = app.model.allById.get(it.agentId);
  const href = !app.ui.obfuscate && agent ? agentLink(agent) : null;
  const opt = optimisticallyResolved.get(key);

  const detail = el('div', 'fs-detail fs-card answered');
  detail.dataset.itemKey = key;
  detail.tabIndex = -1;

  const head = el('div', 'fs-head');
  const left = el('div', 'fs-head-left');
  const disc = cliDiscEl(it.agentAbbr, it.agentCliClass);
  if (disc) left.appendChild(disc);
  const agentName = ownerLabel(it);
  if (agentName) left.appendChild(el('strong', 'fs-agent-name', agentName));
  if (!app.ui.obfuscate && it.projectName && it.projectName !== agentName) {
    left.appendChild(el('span', 'fs-meta-pill', it.projectName));
  }
  const owner = ownerOf(it);
  if (owner && !owner.brain) left.insertBefore(agentStatus(owner), left.querySelector('.fs-meta-pill'));
  head.append(left, renderHeadControls(it, {idx, total, agent, showCopy: false}));
  detail.appendChild(head);

  const scroll = el('div', 'fs-scroll');
  scroll.appendChild(el('h2', 't-reason fs-title', it.title));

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
    const {saved} = await changeReply({source: it.source, id: it.id, hash: it.content_hash, undo: true});
    if (saved) {
      optimisticallyResolved.delete(key);
      optimisticallyReopened.set(key, it.content_hash);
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

function renderHistoryDetail(entry, idx, total) {
  const detail = el('div', 'fs-detail fs-card fs-history-detail');
  detail.tabIndex = -1;
  const head = el('div', 'fs-head');
  const left = el('div', 'fs-head-left');
  const disc = cliDiscEl(entry.agentAbbr, entry.agentCliClass);
  if (disc) left.appendChild(disc);
  if (entry.agentName) left.appendChild(el('strong', 'fs-agent-name', entry.agentName));
  if (entry.projectName && entry.projectName !== entry.agentName) {
    left.appendChild(el('span', 'fs-meta-pill', entry.projectName));
  }
  if (entry.at) left.appendChild(el('span', 'fs-meta-pill', ago(entry.at / 1000)));
  head.append(left, renderHeadControls(null, {idx, total, showCopy: false, showOpen: false}));
  detail.appendChild(head);

  const scroll = el('div', 'fs-scroll');
  scroll.appendChild(el('h2', 't-reason fs-title', entry.title));
  const card = el('div', 'fs-thread-card');
  card.appendChild(el('div', 'fs-history-outcome', '✓ ' + entry.outcome));
  scroll.appendChild(card);
  detail.appendChild(scroll);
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

export function renderFocusStage() {
  const popover = $('popover');
  if (!isFocusStageOpen()) return;
  syncBarHeight();
  const saved = captureFocusView(popover);
  if (fs.agentId && !scopedAgent()) {   // the agent closed or left the View
    fs.agentId = null;
    setActiveTabMeta(fs.tab);
  }
  const data = getTabData();

  // Keep project filter valid
  const projects = tabProjects(data, fs.tab);
  if (fs.project !== 'All' && !projects.includes(fs.project)) fs.project = 'All';

  const entries = visibleTabEntries(data, fs.tab);
  if (fs.tab === 'fyi') calmFyis(entries.active);

  // Resolve selection (including recursive nested serves: descendants)
  let detailNode = null;
  let activeRootKey = fs.selectedKey;
  if (fs.tab === 'activity') {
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
    if (!cur) detailNode = renderAllClear(data);
    else if (cur.kind === 'progress') detailNode = renderProgressDetail(cur.item, idx, ordered.length);
    else detailNode = renderHistoryDetail(cur.item, idx, ordered.length);
  } else {
    const ordered = entries.ordered;
    let cur = ordered.find(it => itemKey(it) === fs.selectedKey) || null;
    let ancestors = [];
    if (!cur && fs.selectedKey) {
      const nested = findInTree(ordered, fs.selectedKey);
      if (nested) {
        cur = nested.item;
        ancestors = nested.ancestors;
        activeRootKey = itemKey(ancestors[0]);
      }
    }
    if (!cur && ordered.length) {
      cur = entries.active[0] || ordered[0];   // Backlog opens on its first decision, below any Active work
      fs.selectedKey = itemKey(cur);
      activeRootKey = fs.selectedKey;
    } else if (!ordered.length) {
      fs.selectedKey = null;
      activeRootKey = null;
    }
    const rootItem = ancestors.length ? ancestors[0] : cur;
    const idx = rootItem ? ordered.indexOf(rootItem) : -1;
    if (!cur) detailNode = renderAllClear(data);
    else if (cur.question) detailNode = renderQuestionDetail(cur, idx, ordered.length);
    else if (fs.tab === 'fyi') detailNode = renderFyiDetail(cur, data, entries.active, idx, ordered.length);
    else detailNode = renderTaskDetail(cur, data, idx, ordered.length, ancestors);
  }

  tagCardLinks(detailNode);

  const shell = el('div', 'fs-shell');
  shell.append(renderRail(data, entries, activeRootKey), detailNode);
  popover.replaceChildren(shell);
  restoreFocusView(popover, saved);
}
