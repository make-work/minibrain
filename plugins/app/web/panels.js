// Everything around the map: the bar (stats, status, history, saves), the tooltip,
// the filter, the table, the group index and the legend's notes.

import { app, currentLayout, findSubgroup, groupOf, hiddenWindows, INBOX_IN_CHAT, staleSnapshot, topLevelIds, visible } from './state.js';
import { $, el, ago, byName, clamp, cleanName, fmtTokens, formatSnoozeStatus, formatSnoozeUntil, hostOfId, plural, store, svg, t3Env, uiScale } from './util.js';
import { groupByPrefix, openMembers, restoreToMap } from './layout.js';
import { cliOrder, duration, groupName, hasOversight, hostName, isMinibrainAgent, isT3, layoutName, minibrainVersions, mixedHosts, stateText, subgroupName, subgroupPath, subgroupViewName, wakingLanes } from './model.js';
import { addSave, changeBridges, changeFolders, changeUpdates, commitSettings, commitSource, deleteSave, listBridges, listFolders, listSaves, minibrainCancel, minibrainConnect, minibrainDisconnect, minibrainStatus, receiptSend, repairRoute, resolveSend, setOperatorPresence, submitSend, t3CancelFallback, t3Connect, t3ConnectFallback, t3Disconnect, t3Status } from './server.js';
import { CRIT, WARN, centerOn, fitWindow, frames, soloView, subframes, syncAgentChips, viewportScope, agentLink, canSendAgent, chatIcon, hostBadge, visibleArea, zoomWinIds } from './render.js';
import { activeNowCount, backlogIcon, bellIcon, firstUnreadTopic, infoIcon, isDismissedReply, formatCalendarDay, formatTimeHHMM, pickAgentFocusTab, projectInboxCounts, setSnoozeFor, threadsIcon, topUserItems } from './attention.js';
import { canEdit, changeLayout, changed, createBoxView, createSubgroupView, flash, rebuild, refresh, refreshAfterChange, restoreNamedSave, savedWorkspace, retry, revealFolder, setBoxHidden, setHover, setPin, zoomOutAll, zoomToGroup, zoomToSubgroup } from './actions.js';
import { openRoadmapDrawer } from './drawer.js';
import { acceptedText, bridgeNotice, bridgeOutcomes, messageTooLong, noticeText, sendNotice, sentStatus, taskStaleNotice } from './delivery.js';
import { clearSentHistory, hasSentHistory, isT3Target, onSentChange, recordSent, sameSession, sentTarget } from './sent.js';
import { clearScreenshot, screenshotScope } from './screenshot.js';
import { clearClosedUnderFocus, holdsReload, holdsWritten, isClosedUnderFocus, keepsPlace, placeOf, tellsUpdate } from './reload.js';
import { keptMap } from './drafts.js';
import { controllers, deliveryChanged, destination } from './conversation.js';
import { openSession, resetChatActivity, stopMoves } from './chat_workspace.js';
import {
  clearAllFocusEphemeral, closeFocusStage, configureFocus, dropRevisedScreenshots, focusReturnTarget, hideDisplay, holdingFocusStage, keepDraftFiles,
  isFocusStageOpen, isFocusStageViewWide, openFocusStage, questionCardGone, renderFocusStage, syncBarHeight, syncFocusRunState, unreadTalks,
} from './focus.js';

const sentAvailable = () => !!app.graph && !app.graph.demo && !app.ui.obfuscate;

/* ---------- tooltip ---------- */
const tip = $('tip');
const tipVolatile = new Map();

// A running strip may finish while its Details or Chat is open. Its parent still
// anchors the card, as long as the window is part of this View.
function tipAgent(id) {
  const a = app.model?.allById.get(id);
  return a && app.model.winById.has(a.win.id) ? a : null;
}

let tipPointerId = null, tipRefreshDeferred = false, tipObfuscated = false;
let popPointerId = null, popRefreshDeferred = false, popObfuscated = false;
// The one open snooze picker, in Focus Stage: {trigger, picker}.
let snoozePicker = null, snoozePickerSeq = 0;
const composerDrafts = keptMap('composer');
// By delivery key: a choice belongs to one card revision and, for T3 Code, one environment.
const cardChoices = new Map(), cardHashes = new Map();
const cardKeys = new Map();   // item key -> the delivery key its card had last, with an agent
// A picked option comes back after a reload, with the version of the card it was picked on: on a changed card none is selected.
keepsPlace('picks', () => [...cardChoices].map(([key, choice]) => [key, choice, cardHashes.get(key)]));
for (const [key, choice, hash] of placeOf('picks') || []) {
  cardChoices.set(key, choice);
  cardHashes.set(key, hash);
}
// With the key each card had, so that one whose agent has moved meanwhile shows nothing selected either.
keepsPlace('card-keys', () => [...cardKeys]);
for (const [item, key] of placeOf('card-keys') || []) cardKeys.set(item, key);
const lightbox = $('task-lightbox');
let lightboxTrigger = null;
let lightboxItems = [];
let lightboxIndex = 0;
const staleImageUrls = new Set();

function refreshTaskImage(url) {
  if (url.startsWith('data:') || staleImageUrls.has(url)) return false;
  if (staleImageUrls.size >= 200) staleImageUrls.delete(staleImageUrls.values().next().value);
  staleImageUrls.add(url);
  refresh();
  return true;
}

$('task-lightbox-image').addEventListener('error', event => {
  const url = event.currentTarget.getAttribute('src');
  if (!lightbox.open || !url) return;
  closeLightbox();
  flash(refreshTaskImage(url) ? 'Preview updated; refreshing' : 'Preview unavailable');
});

function syncLightboxSlide() {
  const cur = lightboxItems[lightboxIndex];
  if (!cur) return;
  $('task-lightbox-name').textContent = cur.name || '';
  $('task-lightbox-image').src = cur.url;
  const nav = $('task-lightbox-nav');
  if (nav) {
    const multi = lightboxItems.length > 1;
    nav.hidden = !multi;
    if (multi) $('task-lightbox-pos').textContent = `${lightboxIndex + 1} / ${lightboxItems.length}`;
  }
}

function stepLightbox(delta) {
  if (!lightbox.open || lightboxItems.length <= 1) return false;
  lightboxIndex = (lightboxIndex + delta + lightboxItems.length) % lightboxItems.length;
  syncLightboxSlide();
  return true;
}

function openLightbox(url, name, trigger, items = null) {
  if (app.ui.obfuscate || lightbox.open) return;
  lightboxTrigger = trigger;
  lightboxItems = Array.isArray(items) && items.length ? items : [{url, name}];
  const idx = lightboxItems.findIndex(item => item.url === url);
  lightboxIndex = idx >= 0 ? idx : 0;
  syncLightboxSlide();
  lightbox.hidden = false;
  lightbox.showModal();
}

export function closeLightbox(restoreFocus = true) {
  if (!lightbox.open) return false;
  const trigger = lightboxTrigger;
  lightboxTrigger = null;
  lightboxItems = [];
  lightboxIndex = 0;
  lightbox.close();
  lightbox.hidden = true;
  $('task-lightbox-image').removeAttribute('src');
  $('task-lightbox-name').textContent = '';
  const nav = $('task-lightbox-nav');
  if (nav) nav.hidden = true;
  if (restoreFocus && trigger?.isConnected) trigger.focus({preventScroll: true});
  if (!restoreFocus && document.activeElement === trigger) trigger.blur();
  if (restoreFocus) setTimeout(() => { if (popRefreshDeferred) fillTierPopover(); }, 0);
  return true;
}

lightbox.addEventListener('click', e => {
  if (e.target === lightbox || e.target === $('task-lightbox-close')) closeLightbox();
  else if (e.target === $('task-lightbox-prev')) stepLightbox(-1);
  else if (e.target === $('task-lightbox-next')) stepLightbox(1);
});
document.addEventListener('keydown', e => {
  if (!lightbox.open || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'ArrowLeft' && stepLightbox(-1)) { e.preventDefault(); e.stopPropagation(); }
  else if (e.key === 'ArrowRight' && stepLightbox(1)) { e.preventDefault(); e.stopPropagation(); }
}, true);
lightbox.addEventListener('cancel', e => { e.preventDefault(); closeLightbox(); });

function clearObfuscatedAcks() {
  if (!app.ui.obfuscate) return;
  closeLightbox(false);
  clearAllFocusEphemeral();
  clearMinibrainAuthUi();
  // Drafts, their images and the picks stay for when names are shown again.
  for (const [k, s] of pendingSends) {
    if (s.marking) s.notice = '';
    if (s.request || s.launchPending || s.busy) s.obfuscated = true;
    else if (!s.marking) { forgetOutcome(k, s); releasePending(k, s); }
  }
  // Forget a notice naming an agent, so it does not return when obfuscation is turned off.
  if (app.flash?.sensitive) {
    app.flash = null;
    renderStatus();
  }
}

function ackItemKey(it) { return it.source + '/' + it.id; }

const copiedRefs = new Map();

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Try the legacy clipboard path if the browser rejects the write.
  }
  const active = document.activeElement;
  const field = el('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  document.body.appendChild(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    active?.focus({ preventScroll: true });
  }
}

function setCopyState(btn, copied) {
  const icon = svg('svg', {
    width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.25,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  });
  if (copied) {
    icon.append(svg('path', { d: 'M2.5 6.5 5 9l4.5-5.5' }));
  } else {
    icon.append(
      svg('rect', { x: 4.5, y: 4.5, width: 6, height: 6, rx: 1.2 }),
      svg('path', { d: 'M2.5 7.5H2a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h4.5a1 1 0 0 1 1 1v.5' }),
    );
  }
  btn.classList.toggle('copied', copied);
  btn.setAttribute('aria-label', copied ? 'Copied' : 'Copy reference');
  btn.replaceChildren(icon);
}

function updateCopyControls(key) {
  for (const btn of document.querySelectorAll('.focus-stage .copy-ref')) {
    if (btn.dataset.ackKey === key || btn.dataset.tierControl === 'copy:' + key) {
      setCopyState(btn, copiedRefs.has(key));
    }
  }
}

const pendingSends = new Map();

const itemKeyFromDelivery = key => /^(?:task|fyi|followup):([^\n]+)/.exec(key || '')?.[1] || '';
const hasDraftWords = draft => [draft?.title, draft?.text ?? draft].some(w => typeof w === 'string' && w.trim());

function isSourceClosed(deliveryKey) {
  const itemKey = itemKeyFromDelivery(deliveryKey);
  if (!itemKey) return false;
  if (isClosedUnderFocus(itemKey)) return true;
  if (!isFocusStageOpen() || !app.model?.attention) return false;
  const lists = [app.model.attention.allNow, app.model.attention.allLater, app.model.attention.allAck, app.model.attention.allTeam];
  return !lists.some(list => list.some(it => (it.source + '/' + it.id) === itemKey));
}

// Protect unsent drafts, staged files/screenshots, and unsettled deliveries on cards whose source item closed underneath Focus.
holdsWritten(() => {
  if (!app.model) return false;
  for (const [key, draft] of composerDrafts) {
    if (hasDraftWords(draft) && isSourceClosed(key)) return true;
  }
  for (const [key, state] of pendingSends) {
    if (!isSourceClosed(key)) continue;
    if (hasDraftWords(state.draft) || state.attachments || state.screenshotPending || state.attachment) return true;
  }
  return false;
});
holdsReload(() => !!app.model && [...pendingSends].some(([key, state]) =>
  isSourceClosed(key) && (state.busy || state.marking || state.request || state.uncertain || (state.failed && state.failed !== 'not_started'))
));

function pendingIssueAgents() {
  const ids = new Set();
  for (const [key, state] of pendingSends) {
    if (!(state.uncertain || (state.failed && state.failed !== 'not_started'))) continue;
    let aid = state.target?.session_id || state.request?.target?.session_id || state.target?.agent || state.request?.target?.agent || null;
    if (!aid && key.startsWith('[')) {
      try { const parsed = JSON.parse(key); if (Array.isArray(parsed) && parsed[1]) aid = parsed[1]; } catch { /* ignore */ }
    }
    if (!aid) {
      const itemKey = itemKeyFromDelivery(key);
      if (itemKey && app.model?.attention) {
        for (const list of [app.model.attention.allNow, app.model.attention.allLater, app.model.attention.allAck, app.model.attention.allTeam]) {
          const found = list.find(it => (it.source + '/' + it.id) === itemKey);
          if (found?.agentId) { aid = found.agentId; break; }
        }
      }
    }
    if (aid) ids.add(aid);
  }
  return ids;
}
window.addEventListener('storage', e => {
  if ((e.key === 'agents-map.talk-seen.v1' || e.key === null) && app.model) syncRepliesPill();
});

// Delivery outlives a surface. Each subscriber only renders its own state and key.
const deliveryViews = new Map();
function composerKey(agent) { return JSON.stringify([agent.ws, agent.id, t3Env(agent)]); }

function attachDeliveryView(key, state, render) {
  const views = deliveryViews.get(key) || new Map();
  deliveryViews.set(key, views);
  views.set(render, state);
  state.render = opts => {
    for (const [draw, target] of views) if (target === state) draw(opts);
    deliveryChanged(key);
  };
  return () => {
    views.delete(render);
    if (!views.size) deliveryViews.delete(key);
    if (![...views.values()].includes(state)) state.render = null;
  };
}

// T3 Code cannot be asked about a delivery later, nor can an app that has restarted since (`untold`), so there an uncertain
// one leaves the message open to edits.
const canCheck = state => !!state.uncertain && !state.untold && !isT3Target(state.request?.target);
const deliveryLocked = state => !!(state.busy || (state.request && (!state.uncertain || canCheck(state))));

// A changed message is a new one: forget the last outcome, so the next send gets a fresh request ID.
function forgetOutcome(key, state) {
  if (state.busy || state.marking || !(state.failed || state.uncertain)) return;
  if (state.uncertain) state.target = null;
  Object.assign(state, {request: null, failed: false, uncertain: false, notice: ''});
  releasePending(key, state);
  syncAgentChips({ issueAgents: pendingIssueAgents() });
}

function uncertainNotice(host, result) {
  if (host !== 't3code') return 'Delivery uncertain';
  return (result?.reason?.code === 'in_progress' ? 'Still delivering' : 'Delivery uncertain') + '; check in T3 Code before resending';
}

// Whether a message would start a stopped thread again. A lookup's answer holds until the map reports a change.
function isStopped(state, agent) {
  const live = liveAgent(agent).stopped === true;
  if (state.stoppedLive !== live) Object.assign(state, {stoppedLive: live, stopped: live});
  return state.stopped;
}
function setStopped(state, agent, stopped) {
  Object.assign(state, {stoppedLive: liveAgent(agent).stopped === true, stopped});
}
const stoppedText = 'Thread is stopped. Sending starts it again and releases held messages.';
function stoppedNote() {
  const note = el('div', 'stopped-note');
  note.setAttribute('role', 'status');
  note.hidden = true;
  return note;
}
// Whether the warning is in front of the user: read as Send is pressed, before anything redraws.
const stoppedShown = note => note.isConnected && !note.hidden;
// Shows or clears the warning; true while the send button should say that it resumes the thread.
function syncStopped(note, state, agent) {
  const stopped = !!agent && isStopped(state, agent), shown = stopped && !state.busy && !state.uncertain;
  note.hidden = !shown;
  note.textContent = shown ? stoppedText : '';
  return shown;
}

function clearAcceptedSend(key, state) {
  const request = state.request;
  pendingSends.delete(key);
  composerDrafts.delete(key);
  if (request) setStopped(state, {id: request.target.session_id}, false);   // the message started it again
  Object.assign(state, {request: null, target: null, failed: false, uncertain: false, notice: '', draft: ''});
  clearScreenshot(state);
  return request;
}

// Text drafts live in composerDrafts, but a staged screenshot lives only in its state: keep that state.
function releasePending(key, state) {
  if (!state.attachments && !state.screenshotPending) pendingSends.delete(key);
}

// An open conversation can hold an older snapshot of its agent than the graph does.
function liveAgent(agent) { return app.model?.allById.get(agent.id) || agent; }

// A cached target serves only the workspace, session and tab it was resolved for.
function targetFits(state, agent) {
  const target = state.target;
  return !!target && state.targetScope === screenshotScope(agent) && sameSession(target.session_id, agent.id) &&
    sameSession(target.workspace_id, agent.ws) && (!agent.tab || sameSession(target.tab_id, agent.tab));
}

// Before a submit: reuse a target that still fits, else resolve once more for where the agent is now.
// `warned`: the user pressed Send with the stopped warning on screen. Without it a stopped thread gets
// nothing: the target is dropped and the warning appears, for a second press.
async function freshTarget(state, agent, resolve, active, warned) {
  if (!await findTarget(state, agent, resolve, active)) return false;
  if (warned || !isStopped(state, agent())) return true;
  state.target = null;
  return false;
}

async function findTarget(state, agent, resolve, active) {
  // A T3 Code thread can stop at any moment, so it is looked up on every send.
  const reusable = () => !isT3(agent()) && targetFits(state, agent());
  if (reusable()) return true;
  state.target = null;
  if (state.resolving) await state.resolving;
  if (reusable()) return true;
  state.target = null;
  if (!active()) return false;
  await resolve(agent());
  if (targetFits(state, agent())) return true;
  if (state.target && active()) failDelivery(state, {reason: {code: 'target_changed'}});
  state.target = null;
  return false;
}

// The agent can move to another tab while a send is in flight; its image stays behind.
function dropMovedScreenshot(key, state, agentId) {
  const live = app.model?.allById.get(agentId);
  if (live && !state.request) keepDraftFiles(key, state, screenshotScope(live));
}

// Keep the draft while a file is being prepared. Only a successful edit changes the last outcome.
function stageScreenshot(key, state, scope) {
  if (INBOX_IN_CHAT) keepDraftFiles(key, state, scope);
  state.screenshotScope = scope;
  pendingSends.set(key, state);
}

const sendEnabled = agent => canSendAgent(agent);

// agentLink returns a URL, with its ids, even while names are masked.
function unmaskedLink(a) { return app.ui.obfuscate ? null : agentLink(a); }

function requestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

function chatButton(agent) {
  if (!sendEnabled(agent)) return null;
  const button = el('button', 'message-agent');
  button.type = 'button';
  button.setAttribute('aria-label', 'Session: ' + agent.name);
  button.appendChild(chatIcon());
  button.addEventListener('click', () => openSession(agent.id, button));
  return button;
}

function openRef(href, name) {
  const link = el('a', 'open-ref');
  link.href = href;
  link.draggable = false;
  link.setAttribute('aria-label', 'Open ' + name);
  const icon = svg('svg', {width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true'});
  icon.appendChild(svg('path', {d: 'M3.5 8.5L8.5 3.5M4.5 3.5h4v4', fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.25, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'}));
  link.appendChild(icon);
  return link;
}

function failDelivery(state, result, host) {
  state.notice = sendNotice(result?.reason?.code, host) || sendNotice(result?.status, host) ||
    result?.screenshotError || 'Not sent';
  state.failed = true;
  state.target = null;
}

// These HTTP errors occur before the CLI is invoked. Any other error leaves the outcome unknown.
function refusedSubmit(error, screenshot) {
  if (![400, 403, 413, 415].includes(error.status)) return null;
  return {accepted: false, screenshotError: screenshot && error.data?.error, reason: {
    code: error.data?.error === 'direct send unavailable' ? 'app_unavailable' : 'refused'}};
}

// `silent` looks ahead while the user is still writing: it reports no problem.
async function resolveDelivery(state, agent, silent = false) {
  const lookup = {session_id: agent.id, workspace_id: agent.ws};
  if (agent.tab) lookup.tab_id = agent.tab;
  if (!silent) {
    state.notice = 'Checking...';
    state.failed = false;
    state.render?.();
  }
  try {
    const result = await resolveSend(lookup);
    if (result?.target && t3Env(result.target) !== t3Env(agent)) {   // T3 Code runs another environment now
      if (!silent) failDelivery(state, {reason: {code: 'target_changed'}});
    } else if (result?.target) {
      state.target = result.target;
      state.targetScope = screenshotScope(agent);
      setStopped(state, agent, result.stopped === true);
      if (!silent) state.notice = '';
    } else if (!silent) failDelivery(state, result, agent.host);
  } catch (error) {
    if (!silent) failDelivery(state, {status: error?.status === 0 || error?.data?.error === 'direct send unavailable'
      ? 'app_unavailable' : 'refused'}, agent.host);
  }
}

// For a card's Send, which looks its target up on every press. No target is left when the press must not
// send; `warned` is as in freshTarget.
async function resolveForSend(state, agent, warned) {
  await resolveDelivery(state, agent);
  if (!warned && isStopped(state, agent)) state.target = null;
}

function resetDelivery(key, state, result) {
  const host = hostOfId(state.request?.target.session_id);
  state.uncertain = false;
  state.request = null;
  if (!state.keepFailed || app.ui.obfuscate || state.obfuscated) releasePending(key, state);
  failDelivery(state, result, host);
}

// The thread stopped between the lookup and the submit, and nothing was sent: the warning appears, for a second press.
function stoppedMeanwhile(key, state, result) {
  if (result?.accepted !== false || result.reason?.code !== 'thread_stopped' || result.reason.acceptance_unknown) return false;
  setStopped(state, {id: state.request.target.session_id}, true);
  Object.assign(state, {request: null, target: null, failed: false, uncertain: false, notice: ''});
  if (app.ui.obfuscate || state.obfuscated) releasePending(key, state);
  return true;
}

// True when the thread turned out to be stopped.
async function submitDelivery(key, state, text, accept, itemKey, media = null) {
  pendingSends.set(key, state);
  state.untold = false;
  state.notice = 'Sending...';
  state.render?.();
  let result;
  try { result = await submitSend(state.request.id, state.request.target, text, state.request.task, media, state.request.allowResume, state.request.record, state.request.when || null, !!state.request.tagged); }
  catch (error) {
    if (error.status === 409 && error.data?.code === 'task_stale') {
      result = {accepted: false, reason: {code: 'task_stale'}};
      flash(taskStaleNotice);
      const active = document.activeElement;
      if (active?.matches('.card-note-in') && active.dataset.tierControl === 'message:' + itemKey) {
        active.closest('.fs-card')?.focus({preventScroll: true});
      }
      refresh();
    } else result = refusedSubmit(error, !!media);
  }
  if (result?.recorded === false) state.request.unrecorded = true;
  if (result?.accepted === true) { await accept(result); return false; }
  state.busy = false;
  const stopped = stoppedMeanwhile(key, state, result);
  if (stopped) { /* The warning says it. */ }
  else if (!result || result.reason?.acceptance_unknown === true) {
    state.uncertain = true;
    state.notice = uncertainNotice(hostOfId(state.request.target.session_id), result);
  } else resetDelivery(key, state, result);
  state.render?.();
  syncAgentChips({ issueAgents: pendingIssueAgents() });
  return stopped;
}

async function checkDelivery(key, state, accept, unsettledNotice) {
  if (state.busy || !canCheck(state) || !state.request) return;
  state.busy = true;
  state.notice = 'Checking...';
  state.render?.();
  let result;
  try { result = await receiptSend(state.request.id, state.request.epoch); }
  catch { /* A failed lookup does not settle delivery. */ }
  if (result?.accepted === true) { await accept(state.request.unrecorded ? {...result, recorded: false} : result); syncAgentChips({ issueAgents: pendingIssueAgents() }); return; }
  state.busy = false;
  if (result?.accepted === false && result.reason?.acceptance_unknown === false) {
    resetDelivery(key, state, result);
  } else if (result?.reason?.code === 'in_progress') state.notice = 'Still delivering...';
  else {
    state.untold = result?.reason?.code === 'epoch_mismatch';
    state.notice = !result || ['epoch_mismatch', 'receipt_unavailable'].includes(result.reason?.code)
      ? unsettledNotice : 'Delivery uncertain';
  }
  state.render?.();
  syncAgentChips({ issueAgents: pendingIssueAgents() });
}

function names(list, pick, hiddenCount) {
  const shown = list.slice(0, 6).map(function (l) { return pick(l).label; }).join(', ');
  const more = list.length > 6 ? ', +' + (list.length - 6) + ' more' : '';
  const hid = hiddenCount ? ' (+' + hiddenCount + ' not shown)' : '';
  return list.length ? list.length + ': ' + shown + more + hid : (hiddenCount ? 'none drawn' + hid : 'none');
}

const localTimeFormat = new Intl.DateTimeFormat(undefined, {hour: 'numeric', minute: '2-digit'});
const localWeekdayFormat = new Intl.DateTimeFormat(undefined, {weekday: 'short'});
const cleanClock = text => text.replace(/[\u00a0\u202f]/g, ' ');
const clockTime = ms => cleanClock(localTimeFormat.format(new Date(ms)));
const weekdayClock = ms => cleanClock(localWeekdayFormat.format(new Date(ms))) + ' ' + clockTime(ms);

function snoozeBadge(target) {
  const wrap = el('span', 'snooze-group');
  const label = el('span', 'snooze-label', formatSnoozeStatus(target.snoozedUntil));
  const btn = el('button', 'fs-quiet-btn snooze-unsnooze', 'Unsnooze');
  btn.type = 'button';
  btn.dataset.tierControl = 'snooze:' + (target.topicId || ackItemKey(target));
  btn.addEventListener('click', () => applySnooze(target, null));
  wrap.append(label, btn);
  return wrap;
}

const localDate = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()]
  .map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-');

// One floating snooze menu, anchored under its trigger. `done` runs once a choice has snoozed the target.
function openSnoozePicker(trigger, target, slot, done = () => {}) {
  if (snoozePicker) closeSnoozePicker(false);
  const picker = el('div', 'snooze-picker');
  picker.id = 'snooze-picker-' + (++snoozePickerSeq);
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', 'Snooze');
  const now = new Date(), nowMs = now.getTime();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const tomorrow9 = new Date(tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 9).getTime();
  const nextWeekDays = ((8 - now.getDay()) % 7) || 7;
  const nextWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() + nextWeekDays, 9).getTime();
  const evening = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 18).getTime();
  const presets = el('div', 'snooze-presets');
  const preset = (value, label, until, time = '') => {
    const b = el('button', 'snooze-option');
    b.type = 'button';
    b.dataset.snoozePreset = value;
    b.appendChild(el('span', 'snooze-option-label', label));
    if (time) b.appendChild(el('span', 'snooze-option-time', time));
    if (value !== 'custom') b.addEventListener('click', () => {
      if (applySnooze(target, until != null ? until : value)) done();
    });
    presets.appendChild(b);
    return b;
  };
  preset('hour', 'In 1 hour', nowMs + 3600000, clockTime(nowMs + 3600000));
  if (evening > nowMs) preset('evening', 'This evening', evening, clockTime(evening));
  preset('three', 'In 3 hours', nowMs + 3 * 3600000, clockTime(nowMs + 3 * 3600000));
  preset('tomorrow', 'Tomorrow', tomorrow9, clockTime(tomorrow9));
  preset('week', 'Next week', nextWeek, weekdayClock(nextWeek));
  preset('indefinite', 'Indefinitely', 'indefinite');
  picker.appendChild(presets);
  picker.appendChild(el('div', 'snooze-sep'));
  const custom = preset('custom', 'Custom…');
  custom.setAttribute('aria-expanded', 'false');
  picker.appendChild(custom);

  const form = el('form', 'snooze-custom');
  form.hidden = true;
  form.noValidate = true;
  const date = el('input', 'snooze-date');
  date.type = 'date';
  date.setAttribute('aria-label', 'Snooze date');
  date.min = localDate(now);
  date.value = localDate(tomorrow);
  const time = el('input', 'snooze-time');
  time.type = 'time';
  time.setAttribute('aria-label', 'Snooze time');
  time.value = '09:00';
  const apply = el('button', 'snooze-apply', 'Snooze');
  apply.type = 'submit';
  const notice = el('span', 'snooze-notice');
  notice.setAttribute('role', 'status');
  form.append(date, time, apply, notice);
  custom.setAttribute('aria-controls', picker.id + '-custom');
  form.id = picker.id + '-custom';
  picker.appendChild(form);

  // Local wall-clock time from the two fields; NaN unless both name a real moment.
  const customUntil = () => {
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.value), t = /^(\d{2}):(\d{2})/.exec(time.value);
    if (!d || !t) return NaN;
    const at = new Date(+d[1], d[2] - 1, +d[3], +t[1], +t[2]);
    // Also refuses a wall-clock time skipped by a daylight-saving change.
    return at.getFullYear() === +d[1] && at.getMonth() === d[2] - 1 && at.getDate() === +d[3] &&
      at.getHours() === +t[1] && at.getMinutes() === +t[2] ? at.getTime() : NaN;
  };
  const sync = () => {
    const until = customUntil(), passed = Number.isFinite(until) && until <= Date.now();
    apply.disabled = !Number.isFinite(until) || passed;
    const text = passed ? 'Time has passed'
      : (date.value && time.value && !Number.isFinite(until)) ? 'Unavailable local time' : '';
    if (notice.textContent !== text) notice.textContent = text;
  };
  for (const field of [date, time]) {
    field.addEventListener('input', sync);
    field.addEventListener('change', sync);
  }
  form.addEventListener('submit', e => {
    e.preventDefault();
    sync();
    if (apply.disabled) return;
    if (applySnooze(target, customUntil())) done();
    else sync();
  });
  custom.addEventListener('click', () => {
    form.hidden = !form.hidden;
    custom.setAttribute('aria-expanded', String(!form.hidden));
    if (!form.hidden) {
      sync();
      position();
      form.scrollIntoView({block: 'nearest'});
      date.focus({preventScroll: true});
    }
  });

  document.body.appendChild(picker);
  const rowWrap = trigger.closest?.('.fs-row-wrap') || null;
  rowWrap?.classList.add('menu-open');
  const viewport = window.visualViewport, margin = 8;
  const position = () => {
    if (!picker.isConnected) return;
    const x = viewport?.offsetLeft || 0, y = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    picker.style.maxWidth = Math.max(0, width - 2 * margin) + 'px';
    picker.style.maxHeight = Math.max(0, height - 2 * margin) + 'px';
    const r = trigger.getBoundingClientRect(), m = picker.getBoundingClientRect();
    const right = rowWrap ? rowWrap.getBoundingClientRect().right : r.right;
    const below = r.bottom + margin, above = r.top - margin - m.height;
    const lastTop = y + height - margin - m.height;
    // Prefer the gap below or above the clock. If neither fits, overlap the row.
    const top = below > lastTop && above >= y + margin ? above : below;
    picker.style.left = clamp(right - m.width, x + margin, x + width - margin - m.width) + 'px';
    picker.style.top = clamp(top, y + margin, lastTop) + 'px';
  };
  const size = new ResizeObserver(position);
  size.observe(picker);   // Custom, validation messages and text size can all resize the menu.
  position();
  window.addEventListener('resize', position);
  document.addEventListener('scroll', position, true);
  viewport?.addEventListener('resize', position);
  viewport?.addEventListener('scroll', position);
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-controls', picker.id);
  snoozePicker = {trigger, picker, rowWrap, position, size};
  picker.querySelector('[data-snooze-preset]')?.focus({preventScroll: true});
}

// True when an open, visible picker was closed (so Escape stops there).
export function closeSnoozePicker(restoreFocus = true) {
  if (!snoozePicker) return false;
  const {trigger, picker, rowWrap, position, size} = snoozePicker;
  const shown = picker.isConnected && !picker.closest('[hidden]');
  snoozePicker = null;
  size.disconnect();
  window.removeEventListener('resize', position);
  document.removeEventListener('scroll', position, true);
  window.visualViewport?.removeEventListener('resize', position);
  window.visualViewport?.removeEventListener('scroll', position);
  rowWrap?.classList.remove('menu-open');
  picker.remove();
  trigger.setAttribute('aria-expanded', 'false');
  trigger.removeAttribute('aria-controls');
  if (restoreFocus && trigger.isConnected) trigger.focus({preventScroll: true});
  // Run the Live refresh held while the picker was open.
  setTimeout(() => {
    if (!snoozePicker && popRefreshDeferred && isFocusStageOpen()) fillTierPopover();
  }, 0);
  return shown;
}

// A click anywhere but a picker or its trigger closes the open picker. Click, not pointerdown:
// a scroll gesture leaves it open, and nothing moves under the pointer before the click lands.
document.addEventListener('click', e => {
  if (snoozePicker && !(e.target instanceof Element && (e.target.closest('.snooze-picker') || snoozePicker.trigger.contains(e.target)))) {
    closeSnoozePicker(false);
  }
}, true);

// value as for setSnooze; null unsnoozes. False when the time is no longer in the future.
function applySnooze(target, value) {
  if (!canEdit() || !setSnoozeFor(target, value)) return false;
  closeSnoozePicker(!!snoozePicker?.picker.contains(document.activeElement));
  rebuild();
  return true;
}

function ackSourceLink(url) {
  const link = el('a', 'ack-link', url.slice('https://'.length).replace(/\/$/, '') + ' ↗');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function modelLabel(model, effort) {
  return !model || model === 'unknown' ? '' : model + (effort ? ' · ' + effort : '');
}

function cliTag(abbr, cliClass) {
  return abbr ? el('span', 'cli-tag ' + cliClass, abbr) : null;
}

function agentSubEl(a) {
  const sub = el('div', 't-sub agent-sub');
  const tag = cliTag(a.abbr, a.cliClass);
  if (tag) sub.appendChild(tag);
  const badge = app.ui.multiHost && hostBadge(a);
  if (badge) sub.appendChild(badge);
  const label = [a.cliName, modelLabel(a.model, a.effort)].filter(Boolean).join(' · ');
  if (label) sub.appendChild(el('span', '', label));
  return sub;
}

const dueTime = it => Number.isFinite(it.dueAt) ? ' · ' + formatTimeHHMM(it.dueAt) : '';

function dueChip(it) {
  const days = it.days_until_due;
  if (days === 0) return 'due today' + dueTime(it);
  const label = 'due ' + formatCalendarDay(it.due) + dueTime(it);
  if (days === 1) return label + ' · tomorrow';
  return Number.isFinite(days) && days > 1 ? label + ' · ' + days + ' d' : label;
}

function syncDueCountdown(span) {
  const remSec = Number(span.dataset.dueAt) - Date.now() / 1000;
  const imminent = remSec > 0 && remSec <= 86400;
  span.parentElement.classList.toggle('imminent', imminent);
  const text = !imminent ? '' : remSec < 3600
    ? ' · in ' + Math.max(1, Math.ceil(remSec / 60)) + ' m'
    : ' · in ' + Math.round(remSec / 3600) + ' h';
  if (span.textContent !== text) span.textContent = text;
}

function taskLink(href, label, cls) {
  const link = el('a', cls, label);
  link.href = href;
  link.draggable = false;
  return link;
}

function replyTime(reply) {
  const time = el('time', 'ans-time', formatTimeHHMM(Date.parse(reply.replied_at) / 1000));
  if (time.textContent) time.dateTime = reply.replied_at;
  return time;
}

// An unsent answer was made for the card as it was. Once that changes, his words stay, and an empty choice says that no
// option is selected, not even the recommended one, until he picks again. The same goes for a card that comes under another
// key with its agent, but his words stay with the old one. `written`: there are words, an image or pins for it.
function syncCardRevision(it, key, delivery, written = false) {
  if (delivery?.busy || delivery?.request || delivery?.marking) return;
  const item = ackItemKey(it), last = it.agentId && cardKeys.get(item) || key;
  if ((last !== key || (cardHashes.has(key) && cardHashes.get(key) !== it.content_hash)) &&
      (written || cardChoices.has(key) || cardChoices.has(last))) cardChoices.set(key, '');
  if (it.agentId) cardKeys.set(item, key);
  cardHashes.set(key, it.content_hash);
}

function brainButton(label, run) {
  const button = el('button', 't-open', label);
  button.type = 'button';
  button.addEventListener('click', run);
  return button;
}

// The graph carries no paths; the folders list does, for the brains under watched folders.
async function copyBrainPath(windowId) {
  if (app.ui.obfuscate) return;
  try {
    const brain = (await listFolders()).folders.flatMap(f => f.brains).find(b => b.id === windowId);
    if (app.ui.obfuscate) return;
    flash(brain && await copyText(brain.path) ? 'Path copied' : 'Path not copied');
  } catch (e) { flash('Path not copied: ' + e.message); }
}

function resolveAgentTipMode(agent, mode) {
  if (mode === 'subagents' && agent.subagents.length) return 'subagents';
  return 'details';
}

// Subagents and Details switch what the card shows. Session and the tier buttons, which carry the
// map pills' counts, leave the card for Focus Stage, scoped to this agent.
function tipTabs(agentObj, activeMode, current = null) {
  const {topNow, topLater} = topUserItems(agentObj.nowItems, agentObj.laterItems);
  const canChat = sendEnabled(agentObj), subs = agentObj.subagents.length, jumps = [];
  const inboxCounts = projectInboxCounts(app.model, { obscure: app.ui.obfuscate, issueAgents: pendingIssueAgents() }).agentCounts(agentObj.id);
  // The inbox's own order: Now, Threads, Backlog, FYI.
  if (topNow.some(it => !isDismissedReply(it)) || inboxCounts.now > 0) jumps.push({tier: 'now', label: 'Now', count: inboxCounts.now});
  if (!app.ui.obfuscate && (inboxCounts.threads > 0 || canChat)) jumps.push({tier: 'threads', label: 'Threads', count: inboxCounts.threads});
  if (inboxCounts.backlog || topLater.some(it => !isDismissedReply(it)) || agentObj.comingItems.length || agentObj.teamItems.length) {
    jumps.push({tier: 'backlog', label: 'Backlog', count: inboxCounts.backlog, cue: inboxCounts.backlogCue});
  }
  if (inboxCounts.fyi) jumps.push({tier: 'fyi', label: 'FYI', count: inboxCounts.fyi});
  if (!canChat && !subs && !jumps.length) return null;
  const closed = !!agentObj.closed;   // muted, as its map pills are
  const signature = JSON.stringify([activeMode, canChat, subs, jumps, closed]);
  if (current?.dataset.signature === signature) return current;

  const bar = el('div', 'tip-tabs');
  bar.dataset.signature = signature;
  if (canChat) {
    const chat = bar.appendChild(el('button', 'tip-tab t-chat'));
    chat.type = 'button';
    chat.dataset.tipJump = 'session';
    chat.setAttribute('aria-haspopup', 'dialog');
    chat.append(chatIcon(), 'Session');
    chat.addEventListener('click', () => openSession(agentObj.id, chat));
  }
  const tabs = bar.appendChild(el('div', 'tip-tab-list'));
  tabs.setAttribute('role', 'tablist');
  function addTab(mode, label, count = null) {
    const btn = el('button', 'tip-tab t-' + mode);
    btn.type = 'button';
    btn.dataset.tipTab = mode;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(activeMode === mode));
    btn.classList.toggle('active', activeMode === mode);
    btn.append(label);
    if (count != null) {
      btn.setAttribute('aria-label', label + ' (' + count + ')');
      btn.append(' ', el('span', 'tip-tab-n', '(' + count + ')'));
    }
    btn.addEventListener('click', () => {
      if (activeMode === mode) return;
      const restoreFocus = document.activeElement === btn;
      keptId = agentObj.id;
      showTip({kind: 'agent', id: agentObj.id, mode});
      if (restoreFocus) tip.querySelector('[data-tip-tab="' + mode + '"]')?.focus({preventScroll: true});
    });
    tabs.appendChild(btn);
  }
  if (subs) addTab('subagents', 'Subagents', subs);
  addTab('details', 'Details');

  if (jumps.length) {
    const sep = bar.appendChild(el('span', 'tip-tabs-sep'));
    sep.setAttribute('aria-hidden', 'true');
    const icons = {now: bellIcon, threads: threadsIcon, backlog: backlogIcon, fyi: infoIcon};
    for (const {tier, label, count, cue} of jumps) {
      const btn = el('button', 'tip-tab t-tier t-' + tier + (closed ? ' closed' : (tier === 'now' && count > 0 ? ' alert' : '') + (cue ? ' prio-high' : '')));
      btn.type = 'button';
      btn.dataset.tipJump = tier;
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-label', label + ' (' + count + ')' + (cue ? ', ' + cue : ''));
      btn.append(icons[tier](), el('span', 'tip-tab-n', String(count)));
      btn.addEventListener('click', () => {
        if (INBOX_IN_CHAT && tier === 'threads' && inboxCounts.unread) openFirstUnread(agentObj.id, btn);
        else openFocusStage(tier, {agentId: agentObj.id, section: tier, trigger: btn});
      });
      bar.appendChild(btn);
    }
  }
  return bar;
}

// Selector of the focused tab or tier button, so a redraw can hand the focus to its replacement.
function focusedTipTab() {
  const active = document.activeElement;
  if (!tip.contains(active)) return null;
  const {tipTab, tipJump} = active.dataset;
  return tipTab ? `[data-tip-tab="${tipTab}"]` : tipJump ? `[data-tip-jump="${tipJump}"]` : null;
}

function focusTipTab(selector) {
  (tip.querySelector(selector) || tip.querySelector('.tip-tab.active'))?.focus({preventScroll: true});
}

function subagentPercent(a) { return a.pct == null ? '–' : Math.round(a.pct) + '%'; }

function listedSubagents(parent) {
  if (!hasFilterQuery()) return parent.subagents;
  const matches = parent.subagents.filter(a => a.match);
  return matches.length ? matches : parent.subagents;   // a parent-only search still opens the full list
}

// This is the only surface that builds DOM for compacted subagents, and only while open.
function renderSubagents(parent) {
  const list = el('ul', 'subagent-list');
  list.setAttribute('aria-label', 'Subagents of ' + parent.name);
  for (const a of listedSubagents(parent)) {
    const row = el('li', 'subagent-row');
    row.dataset.subagentId = a.id;
    const dot = el('span', 'chat-state-dot ' + (a.run || 'idle'));
    dot.setAttribute('role', 'img');
    dot.title = stateText(a, true);
    dot.setAttribute('aria-label', dot.title);
    const identity = el('span', 'subagent-identity');
    const name = el('span', 'subagent-name', a.name);
    name.title = a.name;
    identity.append(name, el('span', 'subagent-model', modelLabel(a.model, a.effort)));
    const percent = el('span', 'pct', subagentPercent(a));
    const controls = el('span', 'item-controls');
    const chat = chatButton(a);
    if (chat) {
      chat.dataset.tierControl = 'message:' + a.id;
      controls.appendChild(chat);
    }
    const href = unmaskedLink(a);
    if (href) {
      const open = openRef(href, a.name);
      open.dataset.tierControl = 'open:' + a.id;
      controls.appendChild(open);
    }
    row.append(dot, cliTag(a.abbr || '–', a.cliClass), identity, percent, controls);
    list.appendChild(row);
  }
  tip.appendChild(list);
}

function tipRows(title, sub, rows, cls, roadmaps = null, laneHref = null, agentObj = null, mode = 'details') {
  tipVolatile.clear();
  tip.textContent = '';
  const head = el('div', 't-head');
  const heading = el('div', 't-name', title);
  heading.id = 'tip-name';
  head.appendChild(heading);
  if (agentObj?.brain && !app.ui.obfuscate) {   // in place of Open: the folder, for whichever tool the user works in
    const actions = el('span', 't-actions');
    if (app.graph?.watch?.reveal) actions.appendChild(brainButton('Reveal folder', () => revealFolder(agentObj.ws)));
    actions.appendChild(brainButton('Copy path', () => copyBrainPath(agentObj.ws)));
    head.appendChild(actions);
  }
  if (laneHref) {
    const open = el('a', 't-open', 'Open ↗');
    open.href = laneHref;
    open.draggable = false;
    if (agentObj && !app.ui.obfuscate) open.title = 'Open in ' + hostName(agentObj);
    head.appendChild(open);
  }
  tip.appendChild(head);
  if (sub) tip.appendChild(typeof sub === 'string' ? el('div', 't-sub', sub) : sub);
  const tabs = agentObj ? tipTabs(agentObj, mode) : null;
  tip.classList.toggle('has-tabs', !!tabs);
  if (tabs) tip.appendChild(tabs);
  if (roadmaps && roadmaps.length) {
    const box = el('div', 't-roadmaps');
    roadmaps.forEach(function (r) {
      const btn = el('button', 't-rm-btn');
      btn.type = 'button';
      const left = el('span');
      left.appendChild(el('span', 't-rm-title', r.mode === 'owner' ? r.title : r.title + ' · lane'));
      left.appendChild(el('span', 't-rm-sub', r.open + ' open' + (r.attention ? ' · ' + r.attention + ' attention' : '')));
      btn.appendChild(left);
      btn.appendChild(el('span', 't-rm-go', '→'));
      btn.addEventListener('click', function () {
        openRoadmapDrawer(r.id, r.mode === 'owner' ? null : r.lane, null);
      });
      box.appendChild(btn);
    });
    tip.appendChild(box);
  }
  if (mode === 'subagents') renderSubagents(agentObj);
  if (!rows) return;
  const dl = el('dl', cls || '');
  for (const [label, value] of rows) {
    const dd = el('dd', '', typeof value === 'function' ? value(agentObj) : value);
    if (typeof value === 'function') tipVolatile.set(dd, value);
    dl.append(el('dt', '', label), dd);
  }
  tip.appendChild(dl);
}

export function updateTipVolatile() {
  if (tip.hidden || tipTarget?.kind !== 'agent') return;
  const a = tipAgent(tipTarget.id);
  if (!a) return;
  if (tipTarget.mode === 'subagents') {
    const rows = tip.querySelector('.subagent-list')?.children, children = listedSubagents(a);
    if (rows?.length !== children.length) { refreshTip(); return; }
    for (const [i, child] of children.entries()) {
      if (rows[i]?.dataset.subagentId !== child.id) { refreshTip(); return; }
      const pct = rows[i].querySelector('.pct'), text = subagentPercent(child);
      if (pct.textContent !== text) pct.textContent = text;
    }
    return;
  }
  if (tipTarget.mode !== 'details') return;
  for (const [dd, format] of tipVolatile) {
    const text = format(a);
    if (dd.textContent !== text) dd.textContent = text;
  }
}

export function fillTip(target) {
  if (target.kind === 'agent') {
    const a = tipAgent(target.id);
    const mode = resolveAgentTipMode(a, target.mode);
    if (mode === 'subagents') {
      tipRows(a.name, a.brain ? '' : agentSubEl(a), null, '', null, unmaskedLink(a), a, mode);
      return;
    }
    if (a.brain) {   // no session: only what the folder itself says
      const facts = [['Changed', a => ago(a.last)], ['Brain', a.win.name]];
      if (a.win.minibrain?.length) facts.push(['minibrain', minibrainVersions(a.win)]);
      tipRows(a.name, '', facts, 't-stats', a.roadmaps, null, a);
      return;
    }
    const rows = [
      ['Context', a => a.pct != null ? Math.round(a.pct) + '% · ' + fmtTokens(a.used) + ' of ' + fmtTokens(a.window)
        : (a.used ? fmtTokens(a.used) + ' used, window size unknown' : 'not recorded yet')],
      ['State', a => stateText(a) + (a.run && a.state_at ? ' · saved ' + ago(a.state_at) : '')],
      ['Last active', a => ago(a.last)],
      ['Window', a.win.name]
    ];
    if (a.win.minibrain?.length) rows.push(['minibrain', minibrainVersions(a.win)]);
    if (hasOversight(a)) {
      rows.push(['Oversees', names(a.out, function (l) { return l.dst; }, a.out_hidden)]);
      rows.push(['Overseen by', names(a.inn, function (l) { return l.src; }, a.in_hidden)]);
    } else if (!a.linked) rows.push(['Links', 'no oversight links']);
    if (a.talks.length || a.talks_hidden) rows.push(['Talks with', names(a.talks, l => l.src === a ? l.dst : l.src, a.talks_hidden)]);
    const bridged = app.model.bridges.flatMap(l => l.src === a ? [l.dst.label] : l.dst === a ? [l.src.label] : []);
    if (bridged.length) rows.push(['Bridged with', bridged.join(', ')]);
    const creator = a.lane_of && tipAgent(a.lane_of);
    if (creator) rows.push(['Created by', creator.label]);
    const starter = a.subagent_of && tipAgent(a.subagent_of);   // in another window it has no strip of its own
    const owner = a.subagentParent || (starter?.win !== a.win && starter);
    if (owner) rows.push(['Subagent of', owner.label]);
    if (a.pinned) rows.push(['Pinned', 'yes, in the sidebar']);
    if (a.wakeText) {
      const w = a.wake, chosen = wakingLanes(a);
      rows.push(['Wakes on', w.all ? 'updates from every lane'
        : chosen.length ? 'updates from ' + chosen.map(function (l) { return l.dst.label; }).join(', ') : 'no lane updates (auto-wake off)']);
      if (w.all || chosen.length) rows.push(['At most', w.limit ? 'once every ' + duration(w.limit) : 'no delay']);
      rows.push(['Idle wake', w.idle ? 'after ' + duration(w.idle) + ' idle' : 'off']);
    }
    const href = unmaskedLink(a);
    tipRows(a.name, agentSubEl(a), rows, 't-stats', a.roadmaps, href, a);
    return;
  }
  const g = app.arr.groups.filter(function (x) { return x.id === target.id; })[0];
  const wins = openMembers(g), title = groupName(g), sub = 'Group of ' + plural(wins.length, 'open window', 'open windows');
  const inside = new Set();
  let linked = 0, unlinked = 0;
  wins.forEach(function (w) { w.agents.forEach(function (a) { inside.add(a); if (a.linked) linked++; else unlinked++; }); });
  let out = 0, inn = 0, within = 0;
  inside.forEach(function (a) {
    a.out.forEach(function (l) { if (inside.has(l.dst)) within++; else out++; });
    a.inn.forEach(function (l) { if (!inside.has(l.src)) inn++; });
  });
  const talks = new Set([...inside].flatMap(a => a.talks)).size;
  tipRows(title, sub, [
    ['Agents', linked + ' linked' + (unlinked ? ', ' + unlinked + ' without links' : '')],
    ['Links out', String(out)], ['Links in', String(inn)], ['Links inside', String(within)],
    ...(talks ? [['Talks', String(talks)]] : [])
  ]);
}

// The card sits beside the selected agent's window, not in a corner and not under the pointer:
// to its right when the whole card fits in the map, else below, above or left; otherwise on the
// side with the most room, capped and scrolling as before. It never covers that window.
const TIP_INSET = 12, TIP_GAP = 10, TIP_WIDTH = 480;   // from the map's edges, from the window, and wide at 100% text
const tipMax = () => TIP_WIDTH * uiScale();

function frameOf(target) {
  const m = app.model;
  if (!m) return null;
  if (target.kind === 'agent') {
    const a = tipAgent(target.id);
    return m.winById.get(a?.ws)?.fg?.getBoundingClientRect() || null;
  }
  if (target.kind === 'window') {
    const w = m.winById.get(target.id);
    return w && w.fg ? w.fg.getBoundingClientRect() : null;
  }
  if (target.kind === 'group') {
    const f = frames.filter(function (x) { return x.g.id === target.id; })[0];
    return f ? f.el.getBoundingClientRect() : null;
  }
  return null;
}

function covers(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function placeTip(target) {
  const stage = $('stage').getBoundingClientRect(), index = $('index').getBoundingClientRect();
  const box = frameOf(target);
  const bounds = {
    left: stage.left + TIP_INSET, top: stage.top + TIP_INSET,
    right: Math.max(stage.left + TIP_INSET, stage.right - TIP_INSET),
    bottom: Math.max(stage.top + TIP_INSET, stage.bottom - TIP_INSET)
  };
  const bw = bounds.right - bounds.left, bh = bounds.bottom - bounds.top;
  const measure = function (maxW, maxH) {
    tip.style.maxWidth = Math.max(1, Math.min(tipMax(), maxW)) + 'px';
    tip.style.maxHeight = Math.max(1, Math.min(bh, maxH)) + 'px';
    tip.style.left = '0px'; tip.style.top = '0px';   // measure at a known spot
    return { w: tip.offsetWidth, h: tip.offsetHeight };
  };
  const size = measure(bw, bh);
  if (!box) {   // never for a drawn target, but the card still needs a spot
    tip.style.left = (bounds.right - size.w) + 'px'; tip.style.top = bounds.top + 'px';
    return;
  }
  const rect = function (c) { return { left: c.left, right: c.left + c.w, top: c.top, bottom: c.top + c.h }; };
  const inside = function (r) {
    return r.left >= bounds.left - 0.5 && r.right <= bounds.right + 0.5 &&
           r.top >= bounds.top - 0.5 && r.bottom <= bounds.bottom + 0.5;
  };
  // Aligned with the anchor's top (right/left) or left edge (below/above), clamped into the map.
  const putFrom = function (anchor, side, w, h) {
    const y = clamp(anchor.top, bounds.top, Math.max(bounds.top, bounds.bottom - h));
    const x = clamp(anchor.left, bounds.left, Math.max(bounds.left, bounds.right - w));
    if (side === 'right') return { side: side, left: anchor.right + TIP_GAP, top: y, w: w, h: h };
    if (side === 'left') return { side: side, left: anchor.left - TIP_GAP - w, top: y, w: w, h: h };
    if (side === 'below') return { side: side, left: x, top: anchor.bottom + TIP_GAP, w: w, h: h };
    return { side: side, left: x, top: anchor.top - TIP_GAP - h, w: w, h: h };
  };
  const put = function (side, w, h) { return putFrom(box, side, w, h); };
  // Clear the left index panel when the card would cover it, if a shift right still fits.
  const clearIndex = function (c) {
    if (!covers(rect(c), index)) return c;
    if (c.side === 'left') return null;   // shifting right would cover the anchor
    const left = index.right + TIP_GAP;
    if (left + c.w > bounds.right) return null;
    return { side: c.side, left: left, top: c.top, w: c.w, h: c.h };
  };

  let pick = null;
  ['right', 'below', 'above', 'left'].some(function (side) {
    const c = clearIndex(put(side, size.w, size.h));
    if (c && inside(rect(c))) { pick = c; return true; }
    return false;
  });
  if (pick) { tip.style.left = pick.left + 'px'; tip.style.top = pick.top + 'px'; return; }

  // When a large window leaves no full-size side, keep the list usable beside its anchor chip.
  if (target.kind === 'agent' && target.mode === 'subagents') {
    const agent = tipAgent(target.id);
    const chipBox = (agent?.el || agent?.subagentParent?.el)?.getBoundingClientRect();
    if (chipBox) {
      ['right', 'left', 'below', 'above'].some(function (side) {
        const c = clearIndex(putFrom(chipBox, side, size.w, size.h));
        if (c && inside(rect(c))) { pick = c; return true; }
        return false;
      });
      if (pick) { tip.style.left = pick.left + 'px'; tip.style.top = pick.top + 'px'; return; }
    }
    const indexClear = index.width > 0 ? index.right + TIP_GAP : bounds.left;
    const minLeft = bounds.right - indexClear >= Math.min(280 * uiScale(), bw) ? indexClear : bounds.left;
    const fitted = measure(bounds.right - minLeft, bh);
    const anchor = chipBox || box;
    const left = clamp(anchor.right + TIP_GAP <= bounds.right - fitted.w ? anchor.right + TIP_GAP : anchor.left - TIP_GAP - fitted.w,
                       minLeft, Math.max(minLeft, bounds.right - fitted.w));
    const top = clamp(anchor.top, bounds.top, Math.max(bounds.top, bounds.bottom - fitted.h));
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
    return;
  }

  // No side holds the whole card: take the roomiest, capped so it stays clear of the window.
  const leftEdge = index.width > 0 && box.top < index.bottom && box.bottom > index.top
    ? Math.max(bounds.left, index.right + TIP_GAP) : bounds.left;
  const room = {
    right: bounds.right - (box.right + TIP_GAP), below: bounds.bottom - (box.bottom + TIP_GAP),
    above: (box.top - TIP_GAP) - bounds.top, left: (box.left - TIP_GAP) - leftEdge
  };
  let side = 'right';
  ['below', 'above', 'left'].forEach(function (s) { if (room[s] > room[side]) side = s; });
  const sideways = side === 'right' || side === 'left';
  const capped = measure(sideways ? Math.min(tipMax(), bw, Math.max(1, room[side])) : bw,
                         sideways ? bh : Math.min(bh, Math.max(1, room[side])));
  let c = put(side, capped.w, capped.h);
  if (covers(rect(c), index)) {   // shrink into the strip clear of the index panel
    let left = c.left;
    if (side === 'left') left = box.left - TIP_GAP - capped.w;
    else left = Math.max(c.left, index.right + TIP_GAP);
    const avail = side === 'left' ? box.left - TIP_GAP - (index.right + TIP_GAP) : bounds.right - left;
    if (avail > 20) {
      const narrower = measure(Math.min(capped.w, avail), capped.h);
      c = put(side, narrower.w, narrower.h);
      if (side !== 'left') c.left = left;
    }
  }
  c.left = clamp(c.left, bounds.left, Math.max(bounds.left, bounds.right - c.w));
  c.top = clamp(c.top, bounds.top, Math.max(bounds.top, bounds.bottom - c.h));
  tip.style.left = c.left + 'px'; tip.style.top = c.top + 'px';
}

let tipTarget = null, keptId = null;

export function showTip(target) {
  const agent = target.kind === 'agent' ? tipAgent(target.id) : null;
  if (agent) target = {...target, mode: resolveAgentTipMode(agent, target.mode)};
  if (target.mode === 'subagents') target.query = filterQuery();
  const sameTarget = !tip.hidden && tipTarget?.kind === target.kind && tipTarget.id === target.id && tipTarget.mode === target.mode;
  const scrollTop = sameTarget ? tip.scrollTop : 0;
  const snapshot = sameTarget ? captureTipView() : null;
  if (snapshot && target.query !== tipTarget.query) snapshot.subScroll = 0;
  if (!sameTarget) {
    closeSearchResults();
    tipPointerId = null;
    tipRefreshDeferred = false;
  }
  clearObfuscatedAcks();
  tipTarget = target;
  fillTip(target); tip.hidden = false; placeTip(target);
  tipObfuscated = !!app.ui.obfuscate;
  tip.scrollTop = scrollTop;
  restoreTipView(snapshot);
}

function captureTipView() {
  const active = document.activeElement;
  return {
    subScroll: tip.querySelector('.subagent-list')?.scrollTop,
    tab: focusedTipTab(),
    key: tip.contains(active) && active.dataset.tierControl,
  };
}

function restoreTipView(view) {
  if (!view) return;
  const list = tip.querySelector('.subagent-list');
  if (list && view.subScroll) list.scrollTop = view.subScroll;
  if (view.tab) focusTipTab(view.tab);
  else if (view.key) {
    const control = [...tip.querySelectorAll('[data-tier-control]')].find(node => node.dataset.tierControl === view.key);
    (control || app.model.byId.get(tipTarget?.id)?.el)?.focus({preventScroll: true});
  }
}

export function toggleTip(id, mode = null) {
  const agent = app.model?.byId.get(id);
  if (!agent) return;
  const nextMode = resolveAgentTipMode(agent, mode);
  if (keptId === id && !tip.hidden && (mode == null || tipTarget?.mode === nextMode)) { hideTip(); return; }
  keptId = id;
  showTip({kind: 'agent', id, mode: nextMode});
  if (nextMode === 'subagents') tip.querySelector('.t-subagents')?.focus({preventScroll: true});
}

function activeMapAgentId() {
  return document.activeElement?.closest?.('.agent')?.dataset.id
    || (app.ui.hover?.kind === 'agent' ? app.ui.hover.id : null)
    || (app.ui.pin?.kind === 'agent' ? app.ui.pin.id : null)
    || keptId;
}

// Opens the Details inspector for the focused, hovered, pinned, or open-tip agent.
export function openMapDetails() {
  const id = activeMapAgentId();
  const agent = id && tipAgent(id);
  if (!agent) return false;
  toggleTip(id, 'details');
  return true;
}

// Opens the Session view of the focused, hovered, pinned, or open-tip agent.
export function openMapChat() {
  const id = activeMapAgentId();
  const agent = id && tipAgent(id);
  if (!agent || !sendEnabled(agent)) return false;
  return openSession(id, agent.el);
}

// Choice 5 (Option A): open an agent's scoped Focus Stage at its highest-priority active section.
export function openAgentCoordination(agentId, trigger = null) {
  if (!app.model) return false;
  const agent = tipAgent(agentId) || app.model.allById.get(agentId);
  if (!agent) return false;
  if (INBOX_IN_CHAT) {
    openFocusStage('agent', {agentId: agent.id, trigger});
    return true;
  }
  const counts = projectInboxCounts(app.model, { obscure: app.ui.obfuscate, issueAgents: pendingIssueAgents() }).agentCounts(agent.id);
  const tab = pickAgentFocusTab(counts);
  openFocusStage(tab, { agentId: agent.id, trigger, section: tab });
  return true;
}

// Jump directly to the first unread reply in the given scope (whole map or one agent).
export function openFirstUnread(agentId = null, trigger = null) {
  if (!app.model || app.ui.obfuscate) return false;
  const hit = firstUnreadTopic(app.model, {
    agentId,
    inScope: agentId ? () => true : inScope,
    obscure: app.ui.obfuscate,
  });
  openFocusStage('unread', {
    agentId: agentId || null,
    itemKey: hit?.itemKey || null,
    topicId: hit?.topicId || null,
    unreadOnly: true,
    trigger,
    section: 'threads',
  });
  return true;
}

export function openAgentPill(agentId, trigger) {
  if (!app.model?.allById.has(agentId)) return;
  if (trigger.matches('.threads-chip') && Number(trigger.dataset.unread) > 0) return openFirstUnread(agentId, trigger);
  const section = trigger.matches('.threads-chip') ? 'threads' : trigger.matches('.now-chip') ? 'now'
    : trigger.matches('.backlog-chip') ? 'backlog' : 'fyi';
  openFocusStage(section, {agentId, trigger, section});
}

export function openDecideNext(trigger = null) {
  if (!app.model || app.ui.obfuscate) return false;
  const counts = projectInboxCounts(app.model, { inScope, obscure: app.ui.obfuscate, issueAgents: pendingIssueAgents() }).counts;
  if (!counts.now && !activeNowCount(scopeNow)) return false;
  openFocusStage('now', { trigger: trigger || barDecide, section: 'now' });
  const btn = stage.querySelector('[data-fs-ctrl="decide-next"]');
  if (btn && !btn.disabled) btn.click();
  return true;
}

export function dismissTipOutside(chip) {
  if (keptId !== null && chip?.dataset.id !== keptId) hideTip();
}

export function refreshTip() {
  if (!(app.ui.obfuscate && !tipObfuscated) && tipPointerId !== null && !tip.hidden && tipTarget) {
    tipRefreshDeferred = true;
    return;
  }
  tipRefreshDeferred = false;
  if (tipTarget && (tipTarget.kind === 'group'
    ? app.arr.groups.some(g => g.id === tipTarget.id)
    : tipAgent(tipTarget.id))) showTip(tipTarget);
  else if (tipTarget) hideTip();
}

export function hideTip() {
  if (tipTarget?.mode === 'subagents' && tip.contains(document.activeElement)) {
    app.model?.byId.get(tipTarget.id)?.el?.querySelector('.sub-pill')?.focus({preventScroll: true});
  }
  tipPointerId = null;
  tipRefreshDeferred = false;
  tipVolatile.clear();
  tip.classList.remove('has-tabs');
  tip.hidden = true;
  tip.textContent = '';
  tipTarget = null;
  keptId = null;
}

/* ---------- filter ---------- */
const search = $('search');
function filterQuery() { return search.value.trim().toLowerCase(); }
export function hasFilterQuery() { return !!search.value.trim(); }
export function queryKey() { return app.ui.obfuscate ? 'agents-map.obfuscated-query.v1' : 'agents-map.query.v2'; }

// What the bar's "N running" button filters to.
export function activeQuery() { return 'running'; }

// The button's own filter: a click sets or clears it, and the button counts as pressed while it is on.
// 'attention', 'waiting', 'failed' and 'active' still work when typed, without pressing the button.
export function isActiveQuery(q) { return q === 'running'; }

// The legend's app names filter the same way: the whole name in the box goes by the app an agent runs in.
function syncAppFilters() {
  for (const item of $('lg-clis').children) item.setAttribute('aria-pressed', String(item.dataset.query === filterQuery()));
}

// The agents the filter and the table cover: while zoomed in, only those shown.
function shownAgents() {
  const only = zoomWinIds();
  return only ? app.model.agents.filter(a => only.has(a.win.id)) : app.model.agents;
}

export function applyFilter() {
  const m = app.model;
  if (!m) return;
  const q = filterQuery();
  const terms = q ? q.split(/\s+/) : [];
  const shown = new Set(shownAgents());
  const active = terms.length > 0, only = zoomWinIds();
  // The bar's running filter goes by run state and an app's name by the app: a name that contains either is not a match.
  const inApp = a => !a.brain && a.cliName.toLowerCase() === q;
  const runOnly = isActiveQuery(q), appOnly = m.allAgents.some(inApp), byText = active && !runOnly && !appOnly;
  const matches = a => runOnly ? a.run === 'running' : appOnly ? inApp(a) : terms.every(t => a.hay.includes(t) || a.win.hay.includes(t));
  let hits = 0, winHits = 0;
  m.agents.forEach(function (a) {
    // All terms must match the same session (or its window), never two different children.
    for (const child of a.compactedSubagents) child.match = !active || matches(child);
    // Folded subagents match their parent only for text search, not for the running or app filters.
    a.match = !active || matches(a) || (byText && a.compactedSubagents.some(child => child.match));
    // A card is dimmed whenever it does not match; a running subagent keeps its own strip bright below.
    a.el.classList.toggle('nomatch', !a.match);
    if (a.match && shown.has(a)) hits++;
  });
  for (const w of m.wins) {
    w.titleMatch = byText && (w.sources || [w]).some(source => terms.every(t => source.hay.includes(t)));
    w.match = !active || w.titleMatch || w.agents.some(a => a.match);
    for (const node of [w.bg, w.fg]) {
      node.classList.toggle('nomatch', active && !w.match);
      node.classList.toggle('filter-hit', w.titleMatch);
    }
    if (w.titleMatch && (!only || only.has(w.id))) winHits++;
  }
  const labelHit = f => byText && terms.every(t => (f.sg ? subgroupName(f.sg) : groupName(f.g)).toLowerCase().includes(t));
  // A group whose subgroup matches keeps full strength around it, like a group whose window matches.
  const subHit = new Set(subframes.filter(labelHit).map(f => f.g.id));
  for (const f of [...frames, ...subframes]) {
    const hit = labelHit(f);
    f.el.classList.toggle('nomatch', active && !(hit || f.members.some(w => w.match) || (!f.sg && subHit.has(f.g.id))));
    f.el.classList.toggle('filter-hit', hit);
  }
  [...m.links, ...m.bridges].forEach(function (l) { l.path.classList.toggle('nomatch', !(l.src.match && l.dst.match)); });
  $('world').classList.toggle('filtering', terms.length > 0);
  $('btn-active').setAttribute('aria-pressed', String(isActiveQuery(q)));
  syncAppFilters();
  $('match').textContent = active ? `${hits} of ${shown.size} match${winHits ? ' · ' + plural(winHits, 'window', 'windows') : ''}` : '';
  store('session', queryKey(), q || null);
  if (!tip.hidden && tipTarget?.mode === 'subagents' && q !== tipTarget.query) refreshTip();
  renderTable();
  if (!searchResults.hidden) renderSearchResults();
}

/* ---------- search results: agents whose name matches, listed under the search box ---------- */
const searchResults = $('search-results');
let resultActiveId = null, resultSignature = '', resultLayoutId = null, resultHover = false;
let resultsPressed = false, resultsDeferred = false;

const isWordStart = (name, term) => {
  for (let i = name.indexOf(term); i >= 0; i = name.indexOf(term, i + 1)) {
    if (!i || !/[\p{L}\p{N}]/u.test(name[i - 1])) return true;
  }
  return false;
};

// Name matches only: a state, model or group word filters the map without listing anyone.
function searchMatches() {
  const q = filterQuery(), terms = q ? q.split(/\s+/) : [];
  if (!terms.length) return [];
  const found = [];
  for (const a of shownAgents().flatMap(a => [a, ...a.compactedSubagents])) {
    const name = a.name.toLowerCase();
    if (!terms.every(t => name.includes(t))) continue;
    const fit = name === q ? 0 : name.startsWith(q) ? 1 : terms.every(t => isWordStart(name, t)) ? 2 : 3;
    found.push({a, rank: [fit, a.closed ? 1 : 0, a.needs ? 0 : a.run ? 1 : 2, a.subagentCompacted ? 1 : 0]});
  }
  return found.sort((x, y) => {
    const i = x.rank.findIndex((n, k) => n !== y.rank[k]);
    return i >= 0 ? x.rank[i] - y.rank[i] : x.a.name.localeCompare(y.a.name) ||
      x.a.win.name.localeCompare(y.a.win.name) || (x.a.id < y.a.id ? -1 : 1);
  }).map(f => f.a);
}

function resultRow(a, index, marked) {
  const row = el('div', 'sr-row');
  row.id = 'sr-' + index;
  row.dataset.id = a.id;
  row.setAttribute('role', 'row');
  const cell = el('div', 'sr-cell'), main = el('button', 'sr-main'), text = el('span', 'sr-text');
  cell.setAttribute('role', 'gridcell');
  main.type = 'button';
  const tag = a.brain ? null : cliTag(a.abbr, a.cliClass);
  if (tag) main.appendChild(tag);
  const line = el('span', 'sr-line'), name = el('span', 'sr-name', a.name), meta = el('span', 'sr-meta');
  name.title = a.name;
  line.appendChild(name);
  if (a.run) {
    const dot = el('span', 'chat-state-dot ' + a.run);
    dot.setAttribute('role', 'img');
    dot.title = stateText(a, true);
    dot.setAttribute('aria-label', dot.title);
    line.appendChild(dot);
  }
  meta.appendChild(el('span', '', a.win.name));
  const badge = marked && hostBadge(a);
  if (badge) meta.appendChild(badge);
  if (a.subagentCompacted) meta.appendChild(el('span', '', '↳ ' + a.subagentParent.name));
  if (a.closed) meta.appendChild(el('span', 'sr-closed', 'closed'));
  text.append(line, meta);
  main.appendChild(text);
  cell.appendChild(main);
  row.appendChild(cell);

  const href = unmaskedLink(a), actions = el('div', 'sr-actions');
  actions.setAttribute('role', 'gridcell');
  if (sendEnabled(a)) {
    const chat = el('button', 'sr-chat');
    chat.type = 'button';
    chat.setAttribute('aria-label', 'Session: ' + a.name);
    chat.append(chatIcon(), 'Session');
    actions.appendChild(chat);
  }
  const details = el('button', 'sr-details');
  details.type = 'button';
  details.setAttribute('aria-label', 'Details: ' + a.name);
  details.append(infoIcon());
  actions.appendChild(details);
  if (href) {
    const open = el('a', 'sr-open', 'Open ↗');
    open.href = href;
    open.draggable = false;
    open.setAttribute('aria-label', 'Open ' + a.name + ' in ' + hostName(a));
    actions.appendChild(open);
  }
  if (actions.childElementCount) row.appendChild(actions);
  return row;
}

function placeSearchResults() {
  if (searchResults.hidden) return;
  syncBarHeight();
  const box = search.getBoundingClientRect(), bar = $('bar').getBoundingClientRect();
  searchResults.style.left = clamp(box.left, 8, Math.max(8, window.innerWidth - searchResults.offsetWidth - 8)) + 'px';
  searchResults.style.top = Math.max(box.bottom + 6, bar.bottom + 4) + 'px';   // the bar paints over the list
}

function markActiveResult(scroll = false) {
  for (const row of searchResults.children) {
    const active = row.dataset.id === resultActiveId;
    row.classList.toggle('sr-active', active);
    row.setAttribute('aria-selected', String(active));
    if (!active) continue;
    search.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({block: 'nearest'});
  }
}

function hoverResult(row) {
  const a = row && app.model?.byId.get(row.dataset.id);   // a compacted subagent is not drawn on the map
  if (!a && !resultHover) return;
  resultHover = !!a;
  setHover(a ? {kind: 'agent', id: a.id} : null);
}

// Rows are replaced only when what they show changed, and never between a press and its click.
function renderSearchResults() {
  if (resultsPressed) { resultsDeferred = true; return; }
  resultsDeferred = false;
  const found = resultLayoutId === currentLayout()?.id && $('table-panel').hidden ? searchMatches() : [];
  if (!found.length) { closeSearchResults(); return; }
  if (!found.some(a => a.id === resultActiveId)) resultActiveId = found[0].id;
  const marked = mixedHosts(found);
  const signature = JSON.stringify([marked, ...found.map(a => [a.id, a.name, a.win.name, a.abbr, a.cliClass, a.run, stateText(a, true), a.closed,
    a.subagentCompacted && a.subagentParent.name, sendEnabled(a), unmaskedLink(a)])]);
  searchResults.hidden = false;
  search.setAttribute('aria-expanded', 'true');
  const redrawn = signature !== resultSignature;
  if (redrawn) {
    resultSignature = signature;
    const top = searchResults.scrollTop;
    searchResults.replaceChildren(...found.map((a, i) => resultRow(a, i, marked)));
    searchResults.scrollTop = top;
    if (resultHover && !found.some(a => a.id === app.ui.hover?.id)) hoverResult(null);
  }
  placeSearchResults();
  markActiveResult(redrawn);   // Enter must never act on a row scrolled out of sight
}

// A Live refresh can add or drop a bar row after the list is placed.
new ResizeObserver(() => {
  if (resultsPressed) { resultsDeferred = true; return; }   // no row moves under a press
  placeSearchResults();
}).observe($('bar'), {box: 'border-box'});

// Only the user opens the list: by typing, or by going back to a box that still holds a query.
export function openSearchResults({typed = false} = {}) {
  if (!app.model || document.activeElement !== search || !popover.hidden) return;
  if (!searchResults.hidden && !typed) return;
  resultActiveId = null;
  resultLayoutId = currentLayout().id;
  renderSearchResults();
  searchResults.scrollTop = 0;
  // The card would cover the list. An open Subagents list stays: it follows the filter.
  if (!searchResults.hidden && tipTarget?.mode !== 'subagents') hideTip();
}

// Emptied, not just hidden, so no name stays in the page. True if the list was open.
export function closeSearchResults() {
  if (searchResults.hidden) return false;
  searchResults.hidden = true;
  searchResults.textContent = '';
  search.setAttribute('aria-expanded', 'false');
  search.removeAttribute('aria-activedescendant');
  resultActiveId = resultLayoutId = null;
  resultSignature = '';
  resultsPressed = resultsDeferred = false;
  hoverResult(null);
  return true;
}

// Focus handed back to the search box by a closing panel does not open the list.
function returnFocus(node) {
  node?.focus({preventScroll: true});
  if (node === search) closeSearchResults();
}

function openResult(id, mode = 'focus') {
  closeSearchResults();
  const a = tipAgent(id);
  if (!a) return;
  if (mode === 'session' && sendEnabled(a)) { openSession(id, search); return; }
  if (mode === 'details') {
    keptId = id;
    showTip({kind: 'agent', id, mode: 'details'});
    return;
  }
  openAgentCoordination(id, search);
}

// Leaves Focus Stage for the details of one agent that takes no messages. The camera moves only when the agent is out of sight.
function openAgentOnMap(a) {
  closeStage();
  const only = zoomWinIds(), card = a.el ? a : a.subagentParent;   // a compacted subagent is inside its parent
  if (only && !only.has(a.win.id)) zoomOutAll(false);
  if (card?.el) {
    const box = card.el.getBoundingClientRect(), stage = $('stage').getBoundingClientRect(), area = visibleArea();
    const left = stage.left + area.left;
    if (box.left < left || box.right > left + area.w || box.top < stage.top || box.bottom > stage.top + area.h) {
      centerOn(card);
      $('world').classList.remove('anim');   // at once: the card is placed by where the agent is now
    }
  }
  openResult(a.id, 'details');
  card?.el?.focus({preventScroll: true});
}

// A window that regains focus focuses its box again; that is not the user going back to it.
let searchLeftWithWindow = false;
search.addEventListener('blur', () => { searchLeftWithWindow = document.activeElement === search; });
search.addEventListener('focus', () => {
  if (!searchLeftWithWindow) openSearchResults();
  searchLeftWithWindow = false;
});
search.addEventListener('click', () => openSearchResults());
search.addEventListener('keydown', e => {
  if (searchResults.hidden || e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const rows = [...searchResults.children], at = rows.findIndex(row => row.dataset.id === resultActiveId);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    resultActiveId = rows[clamp(at + (e.key === 'ArrowDown' ? 1 : -1), 0, rows.length - 1)].dataset.id;
    markActiveResult(true);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (e.repeat) return;
    const a = app.model?.allById.get(resultActiveId);
    if (a) openResult(a.id, 'focus');
  }
});
// A press in the list leaves the focus in the search box.
searchResults.addEventListener('mousedown', e => e.preventDefault());
searchResults.addEventListener('pointerdown', () => { resultsPressed = true; });
for (const type of ['pointerup', 'pointercancel', 'blur']) {
  window.addEventListener(type, () => {
    if (!resultsPressed) return;
    // After the click this release produces.
    setTimeout(() => {
      resultsPressed = false;
      if (resultsDeferred) renderSearchResults();
    }, 0);
  });
}
searchResults.addEventListener('pointerover', e => hoverResult(e.target.closest('.sr-row')));
searchResults.addEventListener('pointerleave', () => hoverResult(null));
searchResults.addEventListener('click', e => {
  const row = e.target.closest('.sr-row');
  if (!row || e.target.closest('.sr-open')) return;
  const mode = e.target.closest('.sr-details') ? 'details' : e.target.closest('.sr-chat') ? 'session' : 'focus';
  openResult(row.dataset.id, mode);
});

/* ---------- table ---------- */
const COLS = [
  { key: 'name', label: 'Agent', get: function (a) { return a.name.toLowerCase(); } },
  { key: 'win', label: 'Window', get: function (a) { return a.win.name.toLowerCase(); } },
  { key: 'cli', label: 'CLI', get: function (a) { return a.cliName; } },
  { key: 'model', label: 'Model · effort', get: function (a) { return a.model + ' ' + (a.effort || ''); } },
  { key: 'pct', label: 'Context', num: true, get: function (a) { return a.pct == null ? -1 : a.pct; } },
  { key: 'out', label: '→', title: 'Oversees: how many agents this one watches', num: true, get: function (a) { return a.out.length; } },
  { key: 'inn', label: '←', title: 'Overseen by: how many agents watch this one', num: true, get: function (a) { return a.inn.length; } },
  { key: 'state', label: 'State', get: function (a) { return stateText(a, true); } },
  { key: 'last', label: 'Active', title: 'Time since the last activity', num: true, get: function (a) { return a.last || 0; } }
];
const rowById = new Map();
const volatileCells = new Map();   // agent id -> {pct, last}: the cells a Live poll can change

function pctCell(a) { return a.pct != null ? Math.round(a.pct) + '% of ' + fmtTokens(a.window) : (a.used ? fmtTokens(a.used) : '–'); }

function tableRows() {
  const m = app.model, sort = app.ui.sort;
  const col = COLS.filter(function (c) { return c.key === sort.key; })[0] || COLS[0];
  return shownAgents().filter(function (a) { return a.match !== false; }).sort(function (a, b) {
    const x = col.get(a), y = col.get(b);
    return (x < y ? -1 : x > y ? 1 : 0) * sort.dir || byName(a, b);
  });
}

// After a Live poll that changed only times and token counts: rewrite those cells in place,
// keeping rows (and a click in progress). Sorted by one of them, re-sort only if the order moved.
export function updateTableVolatile() {
  if ($('table-panel').hidden || !app.model) return;
  if (app.ui.sort.key === 'pct' || app.ui.sort.key === 'last') {
    const ids = [...rowById.keys()], rows = tableRows();
    if (rows.length !== ids.length || rows.some((a, i) => a.id !== ids[i])) { renderTable(); return; }
  }
  volatileCells.forEach(function (cells, id) {
    const a = app.model.byId.get(id);
    if (!a) return;
    const pct = pctCell(a), last = ago(a.last, true);
    if (cells.pct.textContent !== pct) cells.pct.textContent = pct;
    if (cells.last.textContent !== last) cells.last.textContent = last;
  });
}

function renderHead() {
  const tr = $('thead-row'), sort = app.ui.sort;
  tr.textContent = '';
  COLS.forEach(function (c) {
    const th = el('th', c.num ? 'num' : '', c.label);
    th.tabIndex = 0;
    if (c.title) { th.title = c.title; th.setAttribute('aria-label', c.title); }
    if (sort.key === c.key) th.setAttribute('aria-sort', sort.dir > 0 ? 'ascending' : 'descending');
    function go() {
      app.ui.sort = { key: c.key, dir: sort.key === c.key ? -sort.dir : (c.num ? -1 : 1) };
      store('session', 'agents-map.sort.v2', app.ui.sort);
      renderHead(); renderTable();
    }
    th.addEventListener('click', go);
    th.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    tr.appendChild(th);
  });
}

export function renderTable() {
  if ($('table-panel').hidden || !app.model) return;
  const rows = tableRows(), marked = mixedHosts(rows);
  const body = $('tbody');
  body.textContent = ''; rowById.clear(); volatileCells.clear();
  rows.forEach(function (a) {
    const tr = el('tr');
    const name = el('td', 'agent-cell');
    const inner = el('div', 'agent-cell-inner');
    if (a.subagentParent) name.title = 'Subagent of ' + a.subagentParent.name;
    inner.appendChild(el('span', 'agent-cell-name', (a.subagentParent ? '↳ ' : '') + a.name));
    const href = agentLink(a);
    if (href) {
      const open = el('a', 'open', '↗');
      open.href = href;
      open.draggable = false;
      open.setAttribute('aria-label', 'Open ' + a.name);
      inner.appendChild(open);
    }
    name.appendChild(inner);
    tr.appendChild(name);
    tr.appendChild(el('td', '', a.win.name));
    const cli = el('td'), k = el('span', 'k');
    if (!a.brain) { k.appendChild(el('span', 'sw ' + a.cliClass)); k.appendChild(el('span', '', a.cliName)); cli.appendChild(k); }
    tr.appendChild(cli);
    const model = el('td'), badge = marked && !a.brain && hostBadge(a);
    if (badge) model.appendChild(badge);
    if (!a.brain) model.append(a.model + (a.effort ? ' · ' + a.effort : ''));
    tr.appendChild(model);
    const pct = el('td', 'num', pctCell(a)), last = el('td', 'num', ago(a.last, true));
    tr.appendChild(pct);
    tr.appendChild(el('td', 'num', String(a.out.length)));
    tr.appendChild(el('td', 'num', String(a.inn.length)));
    tr.appendChild(el('td', '', stateText(a, true)));
    tr.appendChild(last);
    volatileCells.set(a.id, { pct, last });
    tr.addEventListener('click', function (e) {
      if (e.target.closest('a')) return;
      setPin({ kind: 'agent', id: a.id }); centerOn(a); syncTableSelection();
    });
    rowById.set(a.id, tr);
    body.appendChild(tr);
  });
  const total = shownAgents().length;
  $('table-count').textContent = rows.length === total ? String(total) : rows.length + ' of ' + total;
  syncTableSelection();
}

export function syncTableSelection() {
  const pin = app.ui.pin;
  rowById.forEach(function (tr, id) { tr.classList.toggle('sel', !!pin && pin.kind === 'agent' && pin.id === id); });
}

export function toggleTable(show) {
  const panel = $('table-panel');
  panel.hidden = show === undefined ? !panel.hidden : !show;
  app.ui.tableOpen = !panel.hidden;
  $('btn-table').setAttribute('aria-pressed', String(!panel.hidden));
  document.body.classList.toggle('table-open', !panel.hidden);
  store('session', 'agents-map.table.v2', !panel.hidden);
  if (!panel.hidden) { closeSearchResults(); renderHead(); renderTable(); }
  else {
    // Hidden rows would retain their original names and parent titles across obfuscation.
    $('tbody').replaceChildren(); rowById.clear(); volatileCells.clear();
  }
}

/* ---------- bar: stats, status, history, snapshot age ---------- */
let lastStatus;
let updateWaits = null;
tellsUpdate(reload => { updateWaits = reload; renderStatus(); });
// Reading the map can take a while. The notice takes the button's place, so it can't be pressed twice.
async function reloadNow() {
  flash('Checking the map…', null, 60_000);
  flash(await updateWaits() ? 'Reloading…' : 'Not reloaded: the map can’t be read');
}
export function renderStatus() {
  renderPresence();
  const s = $('status');
  let text = null, action = null;
  const flashed = app.flash?.sensitive && app.ui.obfuscate ? null : app.flash;
  if (app.unsaved) { text = 'Not saved: ' + app.unsaved.reason; action = ['Retry', retry]; }
  else if (flashed) ({text, action} = flashed);
  else if (updateWaits) { text = 'Update waits for something unsent'; action = ['Reload anyway', reloadNow]; }
  else if (app.tooClose) text = plural(app.tooClose, 'box is', 'boxes are') + ' too close';
  // An action is [label, fn] for a button or {label, href} for a link.
  const link = action && !Array.isArray(action) ? action : null;
  const [actionLabel, actionFn] = link ? [link.label, null] : action || [];
  const actionHref = link?.href;
  const unsaved = !!app.unsaved;
  // Keep the live button in place during refreshes so an in-progress click survives.
  if (lastStatus && lastStatus.text === text && lastStatus.actionLabel === actionLabel &&
      lastStatus.actionFn === actionFn && lastStatus.actionHref === actionHref && lastStatus.unsaved === unsaved) return;
  lastStatus = {text, actionLabel, actionFn, actionHref, unsaved};
  s.textContent = '';
  s.hidden = !text;
  s.classList.toggle('info', !unsaved);   // a plain notice carries no warning mark
  if (!text) return;
  s.appendChild(el('span', '', text));
  if (link) {
    const a = el('a', 'status-link', actionLabel);
    a.id = 'btn-status';
    a.href = actionHref;
    a.draggable = false;
    s.appendChild(a);
  } else if (action) {
    const b = el('button', '', actionLabel);
    b.type = 'button'; b.id = 'btn-status';
    b.addEventListener('click', actionFn);
    s.appendChild(b);
  }
}

// Warnings live outside the clipped toolbar row.
function placeAge(age) {
  const destination = $(age.matches('.stale, .failed') ? 'bar-alerts' : 'bar-items');
  if (age.parentNode !== destination) destination.appendChild(age);
}

export function renderAge() {
  syncBridges?.times();
  const age = $('age'), m = app.model;
  if (!m) {   // Before the first load, show only refresh errors.
    age.textContent = app.ui.refreshError ? 'Refresh failed: ' + app.ui.refreshError : '';
    age.classList.toggle('failed', !!app.ui.refreshError);
    age.classList.remove('stale');
    placeAge(age);
    return;
  }
  const at = new Date(m.generated * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const failed = app.ui.refreshError;
  const stale = !failed && staleSnapshot();
  if (failed || stale) resetChatActivity();
  age.classList.toggle('failed', !!failed);
  age.classList.toggle('stale', stale);
  if (failed) {
    age.textContent = 'Refresh failed: ' + failed + ' · showing ' + at;
  } else if (stale) {
    age.textContent = 'Snapshot ' + at + ' · ' + ago(m.generated);
  } else {
    age.textContent = '';
  }
  age.title = stale ? 'Old snapshot' : '';
  placeAge(age);
}

// The View panel's switches mirror the state they control.
export function renderView() {
  $('opt-obfuscate').checked = app.ui.obfuscate;
  $('opt-links').value = app.ui.links;
  $('opt-recent').checked = app.ui.recent;
  $('opt-autopack').checked = !!app.ui.autopack;
  $('opt-autofit').checked = !!app.ui.autofit;
  $('opt-auto-dock').checked = !!app.ui.autoDock;
  $('opt-live').checked = app.ui.live;
  $('opt-dark').checked = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
}

// The bar's running filter: agents on screen that are at work.
function renderActiveCount(agents) {
  const running = agents.filter(a => a.run === 'running').length;
  const active = $('btn-active');
  active.hidden = !running;
  active.textContent = running ? running + ' running' : '';
}

export function renderPanels() {
  clearObfuscatedAcks();
  $('sample-data').hidden = !app.graph?.demo;
  const watch = app.graph?.watch;   // absent in the demo, which watches no folders
  $('first-run').hidden = !watch || watch.repoprompt || watch.folders > 0 || app.graph.windows.length > 0;   // nothing to draw yet: offer the first folder
  syncSettings();
  renderT3();
  const m = app.model;
  if (!m) { renderAge(); return; }

  renderBarTiers();
  renderStaleRoutes();

  renderCliLegend(m.agents);
  const notes = [];   // only what is wrong now; the counts of hidden agents are in the table's data, not the footer
  // An app that is not there has no entry: its not running says nothing about the other cards.
  const running = app.graph.apps_running || {};
  for (const [host, name] of [['repoprompt', 'RepoPrompt CE'], ['minibrain-agent', 'minibrain Agent']]) {
    if (running[host] === false) notes.push('run states (' + (app.ui.obfuscate ? 'an app' : name) + ' is not running)');
  }
  m.warnings.forEach(function (w) { notes.push(String(w).replace(/\.$/, '')); });
  $('notes').textContent = notes.length ? notes.join('; ') + '.' : '';

  syncLayouts();
  const undo = $('btn-undo'), redo = $('btn-redo');
  const pending = app.unsaved;   // a change the server does not have: Undo takes it back, Redo has to wait
  undo.disabled = !app.undo && !pending;
  undo.title = pending ? 'Undo: ' + (app.ui.obfuscate ? 'change' : pending.label) + ' (not saved)' : app.undo ? 'Undo: ' + (app.ui.obfuscate ? 'change' : app.undo) + '  (Left arrow)' : 'Nothing to undo';
  redo.disabled = !app.redo || !!pending;
  redo.title = app.redo && !pending ? 'Redo: ' + (app.ui.obfuscate ? 'change' : app.redo) + '  (Right arrow)' : 'Nothing to redo';
  const layoutButton = $('btn-layouts');
  layoutButton.textContent = 'View: ' + layoutName(currentLayout()) + ' ▾';
  layoutButton.disabled = !!pending;
  renderView();
  renderStatus();
  renderAge();
  renderIndex();
  renderTable();
}

function renderCliLegend(agents) {
  const rank = a => cliOrder.get(a.cli) ?? cliOrder.size;
  const distinct = new Map();
  for (const a of agents) {
    if (a.brain) continue;
    const key = a.cliName + '\0' + a.abbr + '\0' + a.cliClass;
    const existing = distinct.get(key);
    if (!existing || rank(a) < rank(existing)) distinct.set(key, a);
  }
  const clis = [...distinct.values()].sort((a, b) => rank(a) - rank(b) ||
    a.cliName.localeCompare(b.cliName) || (a.cliName < b.cliName ? -1 : a.cliName > b.cliName ? 1 : 0));
  const host = $('lg-clis'), signature = JSON.stringify(clis.map(a => [a.cliName, a.abbr, a.cliClass]));
  if (host.dataset.signature !== signature) {   // an unchanged list keeps its buttons, and with them the focus
    host.dataset.signature = signature;
    host.replaceChildren(...clis.map(a => {
      const item = el('button', 'item');
      item.type = 'button';
      item.dataset.query = a.cliName.toLowerCase();
      item.append(el('span', 'sw ' + a.cliClass), a.cliName + ' (' + a.abbr + ')');
      item.addEventListener('click', () => {
        search.value = filterQuery() === item.dataset.query ? '' : a.cliName;
        applyFilter();
      });
      return item;
    }));
  }
  syncAppFilters();
  $('lg-clis-sep').hidden = !clis.length;
}

/* ---------- group index ---------- */
function indexItem(cls, name, note, target, onClick, needs = false) {
  const b = el('button', 'i-item ' + cls);
  b.type = 'button';
  b.appendChild(el('span', 'i-name', name));
  if (needs) {
    const mark = el('span', 'i-need', '◆');
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', 'Attention');
    b.appendChild(mark);
  }
  if (note) b.appendChild(el('span', 'i-n', note));
  b.addEventListener('click', onClick);
  if (target) {
    b.addEventListener('pointerenter', function () { setHover(target); });
    b.addEventListener('pointerleave', function () { setHover(null); });
  }
  return b;
}

export function renderIndex() {
  const m = app.model, body = $('index-body'), index = $('index');
  index.classList.toggle('collapsed', app.ui.indexCollapsed);
  $('index-toggle').querySelector('.i-arrow').textContent = app.ui.indexCollapsed ? '▸' : '◂';
  $('index-toggle').setAttribute('aria-expanded', String(!app.ui.indexCollapsed));
  body.textContent = '';
  body.appendChild(indexItem('all', 'Whole map', '', null, () => zoomOutAll()));
  const layout = currentLayout();
  const shown = (kind, id) => visible(layout, id, kind === 'group' ? id : null);
  function box(kind, id, name, note, wins, fitBox) {
    const off = !shown(kind, id), closed = !wins.length;
    const target = off || closed ? null : {kind, id};
    const row = indexItem(kind + (off ? ' i-hidden' : closed ? ' gone' : ''), name, note, target,
      () => off ? setBoxHidden(kind, id, false) : !closed && fitBox(),
      off && wins.some(w => w.agents.some(a => a.needs)));
    if (off) row.appendChild(el('span', 'i-n', 'hidden'));
    row.dataset.id = id;
    body.appendChild(row);
  }
  // A View of one subgroup lists that one alone, under its group's name; there is nothing to show or hide.
  const single = !!layout.subgroup;
  const groups = app.arr.groups.filter(g => !single || shown('group', g.id)).sort((a, b) => app.ui.obfuscate
    ? groupName(a).localeCompare(groupName(b), undefined, { numeric: true }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    : byName(a, b));
  if (groups.length) body.appendChild(el('div', 'i-head', 'Groups'));
  for (const g of groups) {
    const wins = single ? openMembers(g) : g.members.map(id => m.allWinById.get(id)).filter(w => w && !w.emptyT3);
    box('group', g.id, groupName(g), shown('group', g.id) && !wins.length ? 'closed' : '', wins, () => zoomToGroup(g.id));
    if (!shown('group', g.id)) continue;
    for (const sg of g.subgroups || []) {
      if (!openMembers(sg).some(w => !w.closed && app.arr.windows[w.id])) continue;
      const row = indexItem('subgroup', subgroupName(sg), '', {kind: 'subgroup', gid: g.id, id: sg.id},
        () => zoomToSubgroup(g.id, sg.id));
      row.dataset.id = sg.id;
      body.appendChild(row);
    }
  }
  const loose = single ? [] : m.layoutWins.filter(w => !w.emptyT3 && !groupOf(w.id) && (!w.closed || app.arr.windows[w.id])).sort(byName);
  if (loose.length) body.appendChild(el('div', 'i-head', groups.length ? 'Ungrouped' : 'Windows'));
  for (const w of loose) box('window', w.id, w.title, '', [w], () => { zoomOutAll(false); fitWindow(w, true); });
  $('btn-group-prefix').hidden = loose.filter(w => shown('window', w.id)).length < 2;
}

export function groupByName() {
  if (!canEdit()) return;
  const {names, seeds} = groupByPrefix();
  if (!names.length) { flash('Nothing to group'); return; }
  changed('Grouped by name', true, seeds);
}

/* ---------- popover: Focus Stage (Now, Threads, Backlog, FYI), Save, Saves, Layouts and Settings ---------- */
const stage = $('popover'), popover = $('bar-popup');
let stageTurn = 0;
let popoverTurn = 0;   // answers that arrive for an earlier opening are ignored
function ensureBarButton(id, cls, afterEl, kind) {
  let btn = $(id);
  if (btn) return btn;
  btn = el('button', 'bar-pill ' + cls);
  btn.id = id;
  btn.type = 'button';
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', 'popover');
  btn.hidden = true;
  if (afterEl?.parentNode) afterEl.after(btn);
  else $('bar-tiers')?.appendChild(btn);
  btn.addEventListener('click', () => { if (canEdit()) openTierPopover(kind, btn); });
  return btn;
}
const barThreads = ensureBarButton('bar-threads', 'bar-threads', $('bar-now'), 'threads');
const barDecide = ensureBarButton('bar-decide', 'bar-decide', $('bar-replies'), 'decide');
const tierButtons = { now: $('bar-now'), threads: barThreads, backlog: $('bar-backlog'), fyi: $('bar-fyi'), unread: $('bar-replies'), chat: $('bar-replies'), decide: barDecide };   // in visual order
const isTierPopoverKind = kind => !!(tierButtons[kind] || kind === 'activity' || kind === 'threads' || kind === 'unread' || kind === 'session' || kind === 'chat');
let scopeLater = [], scopeAck = [], scopeNow = [], scopeTeam = [], inScope = () => true;

configureFocus({
  hideTip, closeSearchResults, toggleTable, openAgentPill,
  openLightbox,
  refreshTaskImage,
  copyText,
  setCopyState,
  copiedRefs,
  updateCopyControls,
  sendEnabled,
  sentAvailable,
  resolveForSend,
  submitDelivery,
  checkDelivery,
  canCheck,
  deliveryLocked,
  forgetOutcome,
  isStopped,
  stoppedNote,
  stoppedShown,
  syncStopped,
  clearAcceptedSend,
  requestId,
  pendingSends,
  releasePending,
  stageScreenshot,
  composerDrafts,
  cardChoices,
  cardHashes,
  syncCardRevision,
  openSnoozePicker,
  closeSnoozePicker,
  applySnooze,
  snoozeBadge,
  getSnoozePicker: () => snoozePicker,
  prepareFocusStage,
  closePopover: closeStage,
  refreshFocusStage: () => fillTierPopover(),
  getPopoverTurn: () => stageTurn,
  tierButtons,
  tierFocusTarget,
  agentInView: tipAgent,
  openAgentOnMap,
  getScopes: () => ({scopeNow, scopeLater, scopeAck, scopeTeam, inScope}),
  syncRepliesPill,
  syncSeenAcks,
  syncDueCountdown,
  dueChip,
  modelLabel,
  ackSourceLink,
  taskLink,
  openRef,
  replyTime,
  composerKey,
  attachDeliveryView,
  freshTarget,
  resolveDelivery,
  dropMovedScreenshot,
  keepDraftFiles,
  liveAgent,
  targetFits,
});

tip.addEventListener('pointerdown', e => {
  if (e.button === 0 && tipPointerId === null) tipPointerId = e.pointerId;
});
stage.addEventListener('pointerdown', e => {
  if (e.button === 0 && popPointerId === null) popPointerId = e.pointerId;
});
let settingsPointerId = null;
popover.addEventListener('pointerdown', e => {
  if (e.button === 0 && settingsPointerId === null && popover.dataset.kind === 'settings') settingsPointerId = e.pointerId;
});
stage.addEventListener('focusout', e => {
  if (!e.target.matches('.card-note-in, .rc-pin-in, .fs-followup-in, .fs-question-in')) return;
  setTimeout(() => { if (popRefreshDeferred) fillTierPopover(); }, 0);
});
document.addEventListener('selectionchange', () => {
  if (popRefreshDeferred && popPointerId === null && !holdingFocusStage()) fillTierPopover();
});
for (const type of ['pointerup', 'pointercancel', 'blur']) {
  window.addEventListener(type, e => {
    // Let the browser dispatch click on the pressed control before replacing it.
    if (e.type === 'blur' || e.pointerId === tipPointerId) {
      tipPointerId = null;
      if (tipRefreshDeferred) setTimeout(() => {
        if (tipRefreshDeferred && tipPointerId === null) refreshTip();
      }, 0);
    }
    if (e.type === 'blur' || e.pointerId === popPointerId) {
      popPointerId = null;
      if (popRefreshDeferred) setTimeout(() => {
        if (popRefreshDeferred && popPointerId === null) fillTierPopover();
      }, 0);
    }
    if (e.type === 'blur' || e.pointerId === settingsPointerId) {
      settingsPointerId = null;
      if (t3DrawDeferred) setTimeout(() => { if (t3DrawDeferred && settingsPointerId === null) drawT3(); }, 0);
      if (mbDrawDeferred) setTimeout(() => { if (mbDrawDeferred && settingsPointerId === null) drawMinibrain(); }, 0);
    }
  });
}

function tierFocusTarget(kind = stage.dataset.kind) {
  return [tierButtons[kind], ...Object.values(tierButtons)].find(button => button && !button.hidden) || search;
}

function renderTierPill(button, icon, count, label) {
  const value = String(count), name = value + ' ' + label;
  if (button.dataset.count === name) return;
  button.dataset.count = name;
  button.replaceChildren(icon(), el('span', 'pill-n', value));
  button.setAttribute('aria-label', name);
}

function topBarItems(nowItems, laterItems) {
  // Cards nest only within one agent. Unassigned tasks share their own bucket.
  const owners = new Map();
  for (const it of [...nowItems, ...laterItems]) {
    const owner = it.agentId || it.closedAgentId || '';   // a closed box counts its own, as an open one does
    if (!owners.has(owner)) owners.set(owner, {now: [], later: []});
    owners.get(owner)[it.tier].push(it);
  }
  const roots = new Map();
  for (const {now, later} of owners.values()) {
    const {topNow, topLater} = topUserItems(now, later);
    for (const it of [...topNow, ...topLater]) roots.set(ackItemKey(it), it);
  }
  // Keep the global ranking, including ties, while using the nested copies.
  const ranked = items => items.map(it => roots.get(ackItemKey(it))).filter(Boolean);
  return {topNow: ranked(nowItems), topLater: ranked(laterItems)};
}

export function renderBarTiers() {
  const m = app.model;
  if (!m) return;
  const {winIds, focusedGroupId} = viewportScope();
  const agentIds = new Set(), names = new Set();
  for (const id of winIds) {
    const w = m.winById.get(id);
    if (!w) continue;
    for (const source of w.sources || [w]) names.add(source.sourceName.toLowerCase());
    for (const a of w.agents) {
      agentIds.add(a.id);
      names.add(a.sourceName.toLowerCase());
    }
  }
  // Use original lane names for matching only; rendered items still use masked text.
  const scoped = focusedGroupId || currentLayout().id !== 'main';
  const matching = new Map();
  if (scoped && app.ui.obfuscate) {
    for (const collection of app.graph?.collections || []) {
      matching.set(collection.id, new Set((collection.items || [])
        .filter(it => names.has((it.lane || '').toLowerCase())).map(it => it.id)));
    }
  }
  // A box this View draws, open or closed, counts its items while it is on screen. A closed owner without a box and
  // the agent of a window removed from the map count on the whole main map alone, also when a single group is all
  // that is on it. Only items with no known owner go by lane name.
  const wholeMap = currentLayout().id === 'main' && (!focusedGroupId || (!app.ui.zoom && soloView()));
  inScope = it => it.agentId ? agentIds.has(it.agentId) || (wholeMap && m.allById.get(it.agentId)?.win.removed)
    : it.closedAgentId ? (m.byId.has(it.closedAgentId) ? agentIds.has(it.closedAgentId) : wholeMap)
    : !scoped || (app.ui.obfuscate ? matching.get(it.source)?.has(it.id) : names.has((it.lane || '').toLowerCase()));
  renderActiveCount(m.agents.filter(a => agentIds.has(a.id)));
  scopeAck = m.attention.allAck.filter(inScope);
  scopeTeam = m.attention.allTeam.filter(inScope);
  const {topNow, topLater} = topBarItems(m.attention.allNow.filter(inScope), m.attention.allLater.filter(inScope));
  scopeNow = topNow;
  scopeLater = topLater;
  const {fyi, now, threads, backlog, decide} = tierButtons;
  const focusedPill = document.activeElement;
  const issues = pendingIssueAgents();
  const counts = projectInboxCounts(m, { inScope, obscure: app.ui.obfuscate, issueAgents: issues }).counts;
  const activeNow = counts.now;
  renderTierPill(fyi, infoIcon, counts.fyi, 'FYI');
  renderTierPill(now, bellIcon, activeNow, 'now');
  syncThreadsPill(counts.threads);
  syncUnseenBar();
  now.classList.toggle('alert', activeNow > 0);
  fyi.hidden = !counts.fyi;
  now.hidden = !scopeNow.some(it => !isDismissedReply(it)) && !activeNow;
  syncBacklogPill(counts.backlog, counts.backlogCue);
  syncDecidePill(activeNow);
  syncRepliesPill(counts.unread, issues);
  if (isTierPopoverKind(stage.dataset.kind)) fillTierPopover();
  if ([...new Set(Object.values(tierButtons))].includes(focusedPill) && focusedPill.hidden && !stage.contains(document.activeElement)) {
    returnFocus(tierFocusTarget());
  }
}

function syncThreadsPill(count) {
  const {threads} = tierButtons;
  const value = String(count), name = 'Threads ' + value;
  if (threads.dataset.count !== name) {
    threads.dataset.count = name;
    threads.replaceChildren(threadsIcon(), el('span', 'pill-label', 'Threads'), el('span', 'pill-n', value));
    threads.setAttribute('aria-label', count + ' threads');
  }
  threads.hidden = !!app.ui.obfuscate;
}

function syncDecidePill() {
  const {decide} = tierButtons;
  if (decide) decide.hidden = true;
}

// Counts what the Backlog tab lists for this View.
function syncBacklogPill(count, cue) {
  const {backlog} = tierButtons;
  renderTierPill(backlog, backlogIcon, count, 'backlog' + (cue ? ', ' + cue : ''));
  backlog.classList.toggle('prio-high', !!cue);
  backlog.hidden = !scopeLater.some(it => !isDismissedReply(it)) && !count;
}

// Unread state is shown via bold styling on Threads (no separate unread button) + live chip sync.
function syncRepliesPill(projectedUnread = null, issues = null) {
  const {unread: btn, threads} = tierButtons;
  const issueAgents = issues || pendingIssueAgents();
  const count = app.ui.obfuscate ? 0
    : (projectedUnread === null
      ? (app.model ? projectInboxCounts(app.model, { inScope, obscure: false, issueAgents }).counts.unread : unreadTalks(inScope))
      : projectedUnread);
  btn.hidden = true;
  if (threads) threads.classList.toggle('has-unread', count > 0);
  $('bar-tiers').hidden = [...new Set(Object.values(tierButtons))].every(button => button.hidden);
  $('bar-live').hidden = $('btn-active').hidden && $('bar-tiers').hidden;
  syncAgentChips({ issueAgents });
}

function syncUnseenBar() {
  tierButtons.fyi.classList.toggle('unseen', scopeAck.some(it => !it.ackSeen));
}

// The FYIs of these agents were just seen in Focus Stage: calm their map pills and the bar in place.
function syncSeenAcks(agents) {
  for (const a of agents) a.el?.querySelector('.ack-pill')?.classList.remove('unseen');
  syncUnseenBar();
}

export function closeStage(restoreFocus = false) {
  if (!isFocusStageOpen()) return;
  if (stage.contains(lightboxTrigger)) closeLightbox(false);
  clearClosedUnderFocus();
  const trigger = closeFocusStage();
  stageTurn++;
  popPointerId = null;
  popRefreshDeferred = false;
  closeSnoozePicker(false);
  stage.replaceChildren();
  delete stage.dataset.kind;
  stage.removeAttribute('role');
  stage.removeAttribute('aria-labelledby');
  for (const button of new Set(Object.values(tierButtons))) button.setAttribute('aria-expanded', 'false');
  if (restoreFocus) returnFocus(focusReturnTarget(trigger));
}

let previousFocus = null;
// Keep the editor as the return target when a mouse press would focus the bar first.
document.addEventListener('mousedown', e => {
  if (e.button === 0 && e.target.closest('[aria-controls="bar-popup"]') &&
      document.activeElement !== document.body) e.preventDefault();
});

export function closePopover(restoreFocus = false) {
  if (popover.hidden) return;
  settingsPointerId = null;
  t3DrawDeferred = mbDrawDeferred = false;
  const kind = popover.dataset.kind;
  if (kind === 'routes') for (const key of routeReviews.keys()) detachRouteReview(key);
  if (document.activeElement?.matches('#settings-name input')) document.activeElement.blur();
  if (kind === 'settings') {
    hideDisplay(false);
    clearMinibrainAuthUi();
  }
  popoverTurn++;
  popover.hidden = true;
  popover.textContent = '';
  popover.style.maxHeight = '';
  popover.classList.remove('reordering');
  delete popover.dataset.kind;
  popover.removeAttribute('role');
  popover.removeAttribute('aria-labelledby');
  $('btn-layouts').setAttribute('aria-expanded', 'false');
  for (const id of ['btn-stale-routes', 'btn-presence', 'btn-settings', 'btn-minibrain-alert', 'btn-t3-alert', 'btn-add-folder']) $(id).setAttribute('aria-expanded', 'false');
  const target = previousFocus;
  previousFocus = null;
  if (restoreFocus) returnFocus([target, popoverAnchor, kind === 'settings' && $('btn-settings')].find(node => node && rendered(node) && !node.disabled) || search);
}

// Below its button (above Display, at the foot of the map): centred under a pill in the middle of the bar, else left-aligned.
let popoverAnchor = null;
const rendered = node => !!node?.getClientRects().length;
function placePopover(anchor) {
  syncBarHeight();
  popoverAnchor = anchor;
  const rect = anchor.getBoundingClientRect(), width = popover.offsetWidth;
  const want = anchor.closest('#bar-live') ? rect.left + rect.width / 2 - width / 2 : rect.left;
  popover.style.left = clamp(want, 8, window.innerWidth - width - 8) + 'px';
  // The bar paints over the menu, and on a narrow screen it goes on for rows below these buttons.
  const below = Math.max(rect.bottom + 6, ['btn-stale-routes', 'btn-layouts', 'btn-presence', 'btn-settings', 'btn-minibrain-alert', 'btn-t3-alert'].includes(anchor.id) ? $('bar').getBoundingClientRect().bottom + 4 : 0);
  if (anchor.id === 'btn-stale-routes') popover.style.maxHeight = 'min(60vh, ' + (window.innerHeight - below - 8) + 'px)';
  popover.style.top = (anchor.closest('#view') ? Math.max(8, rect.top - 6 - popover.offsetHeight) : below) + 'px';
}

// Text-size and viewport changes can move the open panels.
export function replacePopover() {
  syncBarHeight();
  if (popover.dataset.kind === 'settings') placeSettings();
  else if (!popover.hidden && popoverAnchor?.isConnected && !popoverAnchor.hidden) placePopover(popoverAnchor);
  if (!tip.hidden && tipTarget) placeTip(tipTarget);
  placeSearchResults();
}

function openPopover(anchor) {
  stopMoves();
  closeSearchResults();
  const active = document.activeElement;
  // Another popup's trigger must not take focus from this one's button.
  const target = previousFocus || (active === document.body || popover.contains(active) || active.matches('[aria-controls="bar-popup"]') ? null : active);
  closePopover();
  previousFocus = target;
  popover.hidden = false;
  placePopover(anchor);
}

let presenceBusy = false, presenceError = '';

export function slowLiveAway() { return app.graph?.operator_presence?.state === 'away'; }

function renderPresence() {
  const pill = $('btn-presence'), presence = app.graph?.operator_presence;
  const state = presence?.state || '', open = popover.dataset.kind === 'presence';
  let intervalChanged = false;
  pill.hidden = !presence?.supported;
  if (pill.dataset.state !== state) {
    intervalChanged = pill.dataset.state !== undefined || state === 'away';
    pill.dataset.state = state;
    pill.textContent = state === 'here' ? 'Here ▾' : state === 'away' ? 'Away ▾' : 'Presence ▾';
    if (open) placePopover(pill);
  }
  if (intervalChanged) window.dispatchEvent(new Event('agents-presence-interval'));
  if (!open) return;
  if (pill.hidden) { closePopover(true); return; }
  for (const button of popover.querySelectorAll('.p-modes button')) {
    button.setAttribute('aria-pressed', String(button.dataset.state === state));
    button.disabled = presenceBusy;
  }
  const announce = $('presence-announce');
  announce.disabled = presenceBusy || !state || presence.updated_at == null;
  announce.textContent = state === 'here' ? 'Announce Here' : state === 'away' ? 'Announce Away' : 'Announce to chats';
  const note = popover.querySelector('.p-status'), count = presence.counts?.applied;
  const chats = count ? plural(count, 'participating chat', 'participating chats') : 'No participating chats';
  note.textContent = presenceError || (count == null ? '' : (presence.announced ? 'Announced · ' : '') + chats);
  note.hidden = !note.textContent;
}

async function applyPresence(action) {
  if (presenceBusy) return;
  const stamp = action === 'announce' ? app.graph.operator_presence.updated_at : undefined;
  presenceBusy = true;
  presenceError = '';
  renderPresence();
  try {
    const result = await setOperatorPresence(action, stamp);
    if (result?.ok && result.operator_presence) app.graph.operator_presence = result.operator_presence;
    else presenceError = 'Could not update presence';
  } catch (error) {
    if (error.data?.operator_presence) app.graph.operator_presence = error.data.operator_presence;
    presenceError = error.data?.message || 'Could not update presence';
  }
  finally { presenceBusy = false; renderPresence(); }
}

export function openPresence() {
  const pill = $('btn-presence');
  openPopover(pill);
  previousFocus = pill;
  presenceError = '';
  pill.setAttribute('aria-expanded', 'true');
  popover.dataset.kind = 'presence';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-labelledby', pill.id);
  const modes = el('div', 'p-modes'), note = el('div', 'p-status');
  for (const state of ['Here', 'Away']) {
    const button = el('button', '', state);
    button.type = 'button';
    button.dataset.state = state.toLowerCase();
    button.onclick = () => applyPresence(button.dataset.state);
    modes.append(button);
  }
  const announce = el('button');
  announce.type = 'button';
  announce.id = 'presence-announce';
  announce.onclick = event => {
    if (event.detail < 2) applyPresence('announce');
  };
  announce.onkeydown = event => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  };
  note.setAttribute('role', 'status');
  popover.append(modes, announce, note);
  renderPresence();
  placePopover(pill);
  (modes.querySelector('[aria-pressed=true]:enabled') || modes.querySelector(':enabled') || popover).focus();
}

function fillTierPopover() {
  const revised = dropRevisedScreenshots() || questionCardGone();
  if (!(app.ui.obfuscate && !popObfuscated) && (popPointerId !== null || (!revised && holdingFocusStage())) && isFocusStageOpen()) {
    popRefreshDeferred = true;
    syncFocusRunState();
    return;
  }
  popRefreshDeferred = false;
  closeSnoozePicker(false);   // the card it belongs to is redrawn
  popObfuscated = !!app.ui.obfuscate;
  renderFocusStage(!revised);
}

function prepareFocusStage() {
  if (INBOX_IN_CHAT && app.ui.tableOpen) toggleTable(false);
  closeSearchResults();
  closeLightbox(false);
  hideTip();
  closePopover(false);
  popPointerId = null;
  popRefreshDeferred = false;
  closeSnoozePicker(false);
  popObfuscated = !!app.ui.obfuscate;
}

// The bar pills always mean the whole active Map view: unread jumps directly to the first unread reply,
// Decide next enters rapid triage, and Threads is always reachable.
export function openTierPopover(kind, anchor) {
  syncBarHeight();
  if (kind === 'unread' || kind === 'chat') {
    if (!anchor?.hidden) openFirstUnread(null, anchor);
    return;
  }
  if (kind === 'decide') {
    if (!anchor?.hidden) openDecideNext(anchor);
    return;
  }
  // A counter opens a window. Only the old modal toggles on a second press.
  if (!INBOX_IN_CHAT && kind !== 'threads' && isFocusStageViewWide(kind)) closeStage(true);
  else if (!anchor?.hidden) openFocusStage(kind, {trigger: anchor, section: kind});
}

// The zoom can change under the open Views menu (the wheel, another tab): what it offers to save follows.
let syncViewTools = null;
export function syncLayouts() { if (popover.dataset.kind === 'layouts') syncViewTools?.(); }

export function openLayouts(focusGrip = null) {
  const anchor = $('btn-layouts'), current = currentLayout();
  openPopover(anchor);
  const turn = popoverTurn;
  popover.dataset.kind = 'layouts';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-labelledby', 'layouts-title');
  anchor.setAttribute('aria-expanded', 'true');
  const title = el('div', 'p-title', 'Views');
  title.id = 'layouts-title';
  popover.appendChild(title);

  function button(label, run, cls = '') {
    const b = el('button', cls, label);
    b.type = 'button';
    b.addEventListener('click', run);
    return b;
  }

  async function run(op, fields) {
    await changeLayout(op, fields);
    if (popoverTurn === turn + 1 && document.activeElement === document.body) anchor.focus();
  }

  // `fields` is read on submit.
  function nameForm(op, value, fields) {
    popover.querySelector('form')?.remove();
    const form = el('form'), input = el('input'), submit = el('button', '', op === 'create' ? 'Create' : 'Rename');
    input.type = 'text';
    input.value = value;
    input.maxLength = 80;
    input.required = true;
    input.setAttribute('aria-label', 'View name');
    submit.type = 'submit';
    form.append(input, submit);
    form.addEventListener('submit', e => {
      e.preventDefault();
      const name = cleanName(input.value);
      if (name) run(op, {...fields(), name});
    });
    popover.appendChild(form);
    input.focus();
    input.select();
    return input;
  }

  // Custom Views reorder by their grip (drag, or Alt+Up/Down); Everything stays first.
  const order = () => ['main', ...[...popover.querySelectorAll('.p-row[data-layout]')].map(r => r.dataset.layout)];
  const before = app.layouts.map(l => l.id).join();
  function renumber() {
    popover.querySelectorAll('.p-row.layout-row').forEach((r, i) => {
      const key = r.querySelector('.p-key');
      if (key) key.textContent = i < 9 ? '⌘' + (i + 1) : '';
    });
  }
  async function saveOrder(grip) {
    const ids = order();
    if (ids.join() === before) return;
    const moved = grip?.closest('.p-row').dataset.layout;
    const result = await changeLayout('reorder', {layout_ids: ids});
    if (result !== 'dropped' && popover.hidden) openLayouts(moved);
  }
  // Puts `row` at `index` among the custom rows by moving the others around it: moving the row
  // itself would detach its grip and drop the pointer capture mid-drag.
  function place(row, index) {
    const rows = [...popover.querySelectorAll('.p-row[data-layout]')], others = rows.filter(r => r !== row);
    if (rows.indexOf(row) === index) return;
    for (const r of others.slice(0, index)) row.before(r);
    for (const r of others.slice(index).reverse()) row.after(r);
    renumber();
  }
  function grip(row, layout) {
    const g = el('button', 'p-grip', '⋮⋮');
    g.type = 'button';
    g.setAttribute('aria-label', 'Reorder ' + layoutName(layout));
    g.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      g.setPointerCapture(e.pointerId);
      row.classList.add('dragging');
      popover.classList.add('reordering');
      const move = ev => {
        const rows = [...popover.querySelectorAll('.p-row[data-layout]')].filter(r => r !== row);
        const index = rows.findIndex(r => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
        place(row, index < 0 ? rows.length : index);
      };
      const end = ev => {
        g.removeEventListener('pointermove', move);
        g.removeEventListener('pointerup', end);
        g.removeEventListener('pointercancel', end);
        g.removeEventListener('lostpointercapture', end);
        row.classList.remove('dragging');
        popover.classList.remove('reordering');
        if (ev.type === 'pointerup') saveOrder(g);
      };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', end);
      g.addEventListener('pointercancel', end);
      g.addEventListener('lostpointercapture', end);   // closed or redrawn mid-drag
    });
    g.addEventListener('keydown', e => {
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      e.preventDefault();
      e.stopPropagation();
      const rows = [...popover.querySelectorAll('.p-row[data-layout]')], index = rows.indexOf(row) + (e.key === 'ArrowUp' ? -1 : 1);
      if (index < 0 || index >= rows.length) return;
      place(row, index);
      saveOrder(g);
    });
    return g;
  }

  let selected;
  for (const [index, layout] of app.layouts.entries()) {
    const row = el('div', 'p-row layout-row');
    if (layout.id !== 'main') {
      row.dataset.layout = layout.id;
      row.appendChild(grip(row, layout));
    }
    const select = button(layoutName(layout), () => {
      if (layout.id === current.id) closePopover(true);
      else run('select', {layout_id: layout.id});
    }, 'p-name layout-choice');
    if (layout.id === current.id) {
      select.setAttribute('aria-current', 'true');
      selected = select;
    }
    row.appendChild(select);
    row.appendChild(el('span', 'p-key', index < 9 ? '⌘' + (index + 1) : ''));
    if (layout.id === current.id && layout.id !== 'main') {
      row.appendChild(button('Rename', () => nameForm('rename', app.ui.obfuscate ? '' : layout.name, () => ({layout_id: layout.id}))));
      const del = button('Delete', () => {
        if (del.textContent === 'Delete') {
          del.textContent = 'Really delete?';
          del.classList.add('confirm');
        } else run('delete', {layout_id: layout.id});
      });
      row.appendChild(del);
    }
    popover.appendChild(row);
  }
  const tools = el('div', 'p-row');
  const focusedSubgroup = () => findSubgroup(app.ui.zoom?.subgroupId || current.subgroup);
  function quickSave() {
    const z = app.ui.zoom, focused = focusedSubgroup();
    if (focused) return current.subgroup ? null
      : button('Save "' + subgroupPath(focused) + '" as view', () => createSubgroupView(focused), 'p-quick');
    const zoomed = z && !z.baseSolo && app.arr.groups.find(g => g.id === z.groupId);
    return zoomed ? button('Save "' + groupName(zoomed) + '" as view', () => createBoxView(zoomed.name, zoomed.id), 'p-quick') : null;
  }
  // What New makes a View of, and the name it suggests.
  function newView() {
    const focused = focusedSubgroup();
    if (focused) return {name: app.ui.obfuscate ? '' : subgroupViewName(focused), fields: {source_id: current.id, subgroup: focused.sg.id}};
    const {winIds} = viewportScope();
    const captured = [...new Set([...winIds].map(id => groupOf(id)?.id || id))];
    if (!captured.length) captured.push(...topLevelIds().filter(id => visible(current, id)));
    const group = captured.length === 1 && !app.ui.obfuscate && app.arr.groups.find(g => g.id === captured[0]);
    return {name: group ? group.name : '', fields: {source_id: current.id, include: captured}};
  }
  const zoomKey = () => JSON.stringify([app.ui.zoom?.groupId, focusedSubgroup()?.sg.id, quickSave()?.textContent]);
  let quick = quickSave(), key = zoomKey(), made = null, input = null;
  const create = button('New', () => {
    made = newView();
    input = nameForm('create', made.name, () => made.fields);
  });
  tools.append(...[quick, create].filter(Boolean));
  popover.appendChild(tools);
  syncViewTools = () => {
    if (key === zoomKey()) return;
    key = zoomKey();
    const held = document.activeElement === quick, next = quickSave();
    quick?.remove();
    if (next) create.before(next);
    quick = next;
    if (held) (quick || create).focus();
    if (!input?.isConnected) return;
    const untouched = input.value === made.name;
    made = newView();
    if (untouched) input.value = made.name;   // a name typed by the user stays
  };
  const moved = focusGrip && popover.querySelector('.p-row[data-layout="' + focusGrip + '"] .p-grip');
  (moved || selected)?.focus();
}

function stamp(seconds) {
  return new Date(seconds * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function openSaveForm() {
  openPopover($('btn-save'));
  popover.dataset.kind = 'save';
  popover.appendChild(el('div', 'p-title', 'Save arrangement'));
  const form = el('form'), input = el('input'), ok = el('button', '', 'Save');
  input.type = 'text'; input.maxLength = 80; input.value = stamp(Date.now() / 1000); input.setAttribute('aria-label', 'Name of the save');
  ok.type = 'submit';
  form.appendChild(input); form.appendChild(ok);
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    const name = cleanName(input.value);
    if (!name) { input.focus(); return; }
    addSave(name, savedWorkspace()).then(function () { if (form.isConnected) closePopover(true); flash(app.ui.obfuscate ? 'Saved' : 'Saved "' + name + '"', null, null, {sensitive: !app.ui.obfuscate}); },
      function (err) { flash('Not saved: ' + err.message); });
  });
  popover.appendChild(form);
  input.focus(); input.select();
}

/* ---------- Settings: sources (hosts + auth), bridges, watched folders and the sent history ---------- */
// A menu beside one section at a time. Each section has a box of its own and redraws only that, and one that is
// not on screen stays in the page: the text being typed and the step being confirmed in it are left alone.
const settingSections = {
  sources: {label: 'Sources', shown: () => sourcesAvailable().length > 0 || routedOverrides().length > 0, mount: mountSources, sync: () => syncSources?.()},
  bridges: {label: 'Bridges', shown: bridgesAvailable, mount: mountBridges, sync: () => syncBridges?.(),
    waiting: () => app.graph.bridges.filter(link => link.pending_from).length,
    blocked: () => app.graph.bridges.some(link => bridgeBlocked(link, app.graph.bridge_mode))},
  folders: {label: 'Folders', shown: () => !!app.graph?.watch, mount: mountFolders},
  hidden: {label: 'Hidden', shown: () => !app.ui.obfuscate && !app.graph?.demo && hiddenWindows().length > 0, mount: mountHidden,
    sync: () => syncHidden?.()},
  name: {label: 'Your name', shown: () => !app.ui.obfuscate && !app.graph?.demo, mount: mountName, sync: syncName},
  sent: {label: 'Sent history', shown: sentAvailable, mount: mountSent},
  updates: {label: 'Updates', shown: () => !!app.graph?.updates, mount: mountUpdates, sync: () => syncUpdates?.()},
};
const settingBox = id => popover.querySelector('[data-setting="' + id + '"]');
const settingTab = id => popover.querySelector('[data-setting-tab="' + id + '"]');
let settingOpen = '';     // the section on screen
let settingChosen = '';   // the one last asked for: Settings opens on it again while the map still has it
// The section has the focus, or had it when a redraw removed the focused control.
const settingFocused = id => settingBox(id)?.contains(document.activeElement) ||
  (settingOpen === id && [document.body, $('settings-title')].includes(document.activeElement));

function showSetting(id) {
  settingOpen = id;
  for (const tab of popover.querySelectorAll('[data-setting-tab]')) {
    const on = tab.dataset.settingTab === id;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  for (const box of popover.querySelectorAll('[data-setting]')) box.hidden = box.dataset.setting !== id;
}

function chooseSetting(id) {
  settingChosen = id;
  if (id === settingOpen) return;
  showSetting(id);
  popover.querySelector('.settings-pane').scrollTop = 0;
  placeSettings();
}

function settingTabFor(id) {
  const tab = el('button', 'settings-tab');
  tab.type = 'button';
  tab.id = 'settings-tab-' + id;
  tab.dataset.settingTab = id;
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-controls', 'settings-' + id);
  tab.append(el('span', '', settingSections[id].label));
  tab.addEventListener('click', () => chooseSetting(id));
  return tab;
}

function settingsNav() {
  const nav = el('div', 'settings-nav');
  nav.setAttribute('role', 'tablist');
  nav.setAttribute('aria-labelledby', 'settings-title');
  nav.addEventListener('keydown', e => {
    const step = {ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1}[e.key];
    if (!step) return;
    e.stopPropagation();   // Left and Right undo and redo on the map, also with Shift
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    const tabs = [...nav.children], next = tabs[(tabs.indexOf(settingTab(settingOpen)) + step + tabs.length) % tabs.length];
    chooseSetting(next.dataset.settingTab);
    next.focus({preventScroll: true});
  });
  return nav;
}

// Opened from the bar, or from a button that needs one section: focus names it.
export function openSettings(anchor = $('btn-settings'), {focus = '', choose = false} = {}) {
  const shown = Object.keys(settingSections).filter(id => settingSections[id].shown());
  if (!shown.length) return;
  const focusCard = focus === 't3' ? 't3code' : focus === 'minibrain' ? 'minibrain-agent' : '';
  const targetSection = focusCard ? 'sources' : focus;
  const setAnchor = () => {
    popoverAnchor = anchor;
    for (const button of [$('btn-settings'), $('btn-add-folder'), $('btn-minibrain-alert'), $('btn-t3-alert')]) {
      if (button.getAttribute('aria-controls') === 'bar-popup') {
        button.setAttribute('aria-expanded', String(button.id === 'btn-settings' || button === anchor));
      }
    }
  };
  const focusSetting = (cardHost = '') => {
    const box = settingBox(settingOpen);
    if (cardHost && settingOpen === 'sources') {
      const card = box?.querySelector('[data-source-card="' + cardHost + '"]');
      if (card) {
        const target = card.querySelector('.t3-confirm [data-part="cancel"]:not(:disabled)') ||
          [...card.querySelectorAll('[data-part]:not(:disabled)')].find(rendered) ||
          [...card.querySelectorAll(':is(button, input, textarea):not(:disabled)')].find(rendered) || card;
        if (target === card) card.tabIndex = -1;
        card.scrollIntoView({block: 'nearest'});
        target.scrollIntoView({block: 'nearest'});
        target.focus({preventScroll: true});
        return;
      }
    }
    const toggle = settingOpen === 'sources' && [...box.querySelectorAll('input[data-source]:not(:disabled)')].find(rendered);
    (toggle || [...(box?.querySelectorAll(':is(button, input, textarea, a[data-part]):not(:disabled)') || [])].find(rendered) ||
      $('settings-title')).focus({preventScroll: true});
  };
  if (popover.dataset.kind === 'settings' && targetSection && !choose && settingBox(targetSection)) {   // open already: what is typed there stays
    setAnchor();
    chooseSetting(targetSection);
    placeSettings();
    focusSetting(focusCard);
    return;
  }
  openPopover(anchor);
  hideDisplay(true);
  if (shown.includes(targetSection)) settingChosen = targetSection;
  settingOpen = settingChosen;
  popover.dataset.kind = 'settings';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-labelledby', 'settings-title');
  setAnchor();
  const title = el('div', 'p-title', 'Settings');
  title.id = 'settings-title';
  title.tabIndex = -1;
  const head = el('div', 'settings-head'), close = el('button', 'settings-close', '×'), body = el('div', 'settings-body');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close Settings');
  close.addEventListener('click', () => closePopover(true));
  head.append(title, close);
  body.append(settingsNav(), el('div', 'settings-pane'));
  popover.append(head, body);
  syncSettings({focus: targetSection, choose});
  focusSetting(focusCard);   // from the title, the folder path takes it over once the folders are listed
}

// The sections follow what the map has to set up; without any, Settings goes away. When the one on screen goes, the first takes its place.
export function syncSettings(options = {}) {
  if (!t3State()) {
    Object.assign(t3, t3Reset, {doc: null, turn: t3.turn + 1, busy: '', waiting: false, hadFocus: false});
    t3Note.textContent = '';
    t3DrawDeferred = false;
  }
  syncMinibrainAuth();
  renderMinibrainAlert();
  const shown = Object.keys(settingSections).filter(id => settingSections[id].shown());
  const gear = $('btn-settings');
  gear.hidden = !shown.length;
  const blocked = shown.includes('bridges') && settingSections.bridges.blocked();
  const mark = gear.querySelector('.settings-alert');
  if (blocked !== !!mark) {
    if (blocked) gear.append(el('span', 'settings-alert', '!'));
    else mark.remove();
    gear.setAttribute('aria-label', blocked ? 'Settings, a bridge is blocked' : 'Settings');
  }
  if (popover.dataset.kind !== 'settings') return;
  if (!shown.length) { closePopover(true); return; }
  if (!shown.includes(settingOpen)) settingOpen = shown[0];
  const nav = popover.querySelector('.settings-nav'), pane = popover.querySelector('.settings-pane');
  let at = 0, dropped = false;
  for (const id of Object.keys(settingSections)) {
    let box = settingBox(id), tab = settingTab(id);
    if (!shown.includes(id)) {
      dropped ||= !!box && [box, tab].some(node => node.contains(document.activeElement));
      box?.remove();
      tab?.remove();
      continue;
    }
    if (!box) {
      tab = settingTabFor(id);
      nav.insertBefore(tab, nav.children[at] || null);
      box = el('section', 'p-setting');
      box.id = 'settings-' + id;
      box.dataset.setting = id;
      box.setAttribute('role', 'tabpanel');
      box.setAttribute('aria-labelledby', id + '-title');
      box.hidden = id !== settingOpen;
      pane.insertBefore(box, pane.children[at] || null);
      settingSections[id].mount(box, options);
    } else settingSections[id].sync?.();
    settingBadges(tab, settingSections[id].waiting?.() || 0, id === 'bridges' && blocked);
    at++;
  }
  showSetting(settingOpen);
  if (dropped) settingTab(settingOpen).focus({preventScroll: true});
  placeSettings();
}

function settingBadges(tab, count, blocked) {
  const label = tab.firstChild.textContent + (blocked ? ', blocked' : '') + (count ? ', ' + count + ' waiting for approval' : '');
  if (label === (tab.ariaLabel || tab.firstChild.textContent)) return;
  tab.querySelectorAll('.settings-count, .settings-alert').forEach(node => node.remove());
  if (blocked) tab.append(el('span', 'settings-alert', '!'));
  if (count) tab.append(el('span', 'settings-count', count));
  if (blocked || count) tab.setAttribute('aria-label', label);
  else tab.removeAttribute('aria-label');
}

// The button it was opened from can go away while it is open: reconnected, or the first folder added.
// Opened from the middle of the page it moves up as far as it takes to fit the window.
// It never goes behind the bar, which paints over it, and its section scrolls when the rest of the window is too short.
function placeSettings() {
  const minTop = Math.ceil($('bar').getBoundingClientRect().bottom) + 6;
  popover.style.maxHeight = Math.max(120, window.innerHeight - minTop - 8) + 'px';
  placePopover(rendered(popoverAnchor) ? popoverAnchor : $('btn-settings'));
  popover.style.top = Math.max(minTop, Math.min(parseFloat(popover.style.top), window.innerHeight - popover.offsetHeight - 8)) + 'px';
  // On a narrow page, or with large text, the menu is a row above the section.
  const nav = popover.querySelector('.settings-nav');
  nav.setAttribute('aria-orientation', getComputedStyle(nav).flexDirection === 'row' ? 'horizontal' : 'vertical');
}
// A held Enter must not answer the question its first press asked.
popover.addEventListener('keydown', e => {
  if (e.repeat && e.key === 'Enter' && popover.dataset.kind === 'settings' && e.target.closest('button')) e.preventDefault();
});

function settingTitle(id, text) {
  const title = el('div', 'p-title', text);
  title.id = id + '-title';
  return title;
}

function senderName(value) {
  return value.trim().replace(/ +/g, ' ');
}

function syncName() {
  const box = settingBox('name'), input = box.querySelector('input');
  if (document.activeElement !== input) input.value = input.defaultValue = app.settings.your_name || '';
  box.querySelector('.sender-label').textContent = `[Agents Map: from ${senderName(input.value) || 'user'}]`;
}

function mountName(box) {
  const input = el('input'), sample = el('div', 'sender-sample');
  input.type = 'text';
  input.placeholder = 'user';
  input.setAttribute('aria-labelledby', 'name-title');
  input.autocomplete = 'off';
  input.spellcheck = false;
  sample.append(el('div', 'sender-label'), el('div', '', 'Can you check the opening times?'));
  box.append(settingTitle('name', 'Your name'), input, el('div', 'p-title', 'In your messages'), sample);
  syncName();
  // Count Unicode characters, including letters that take two UTF-16 units.
  function allowed(value) {
    const clean = value.replace(/[^\p{L}\p{M}\p{Nd} .'-]/gu, '').replace(/^(?: *\p{M})+/u, '');
    return [...clean].slice(0, 40).join('');
  }
  function edit() {
    const value = allowed(input.value);
    if (value !== input.value) {
      const caret = allowed(input.value.slice(0, input.selectionStart)).length;
      input.value = value;
      input.setSelectionRange(caret, caret);
    }
    syncName();
  }
  input.addEventListener('input', e => { if (!e.isComposing) edit(); });
  input.addEventListener('compositionend', edit);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); input.blur(); }
  });
  input.addEventListener('blur', () => {
    const name = senderName(allowed(input.value));
    if (name !== input.defaultValue && name !== (app.settings.your_name || '')) {
      app.settings.your_name = name;
      input.defaultValue = name;
      commitSettings({your_name: name}).then(renderStatus);
    }
    syncName();
  });
}

let syncUpdates = null, changingUpdates = false, updateTimer;
function mountUpdates(box) {
  const controls = el('div', 'update-controls'), label = el('label', 'p-check'), toggle = el('input');
  toggle.type = 'checkbox';
  toggle.setAttribute('role', 'switch');
  label.append(toggle, 'Check daily');
  const check = el('button', '', 'Check now'), status = el('div', 'p-status'), list = el('div', 'update-list');
  check.type = 'button';
  status.setAttribute('role', 'status');
  controls.append(label, check);
  box.append(settingTitle('updates', 'Updates'), controls, status, list);
  toggle.addEventListener('change', () => change({enabled: toggle.checked}));
  check.addEventListener('click', () => change({}));
  let problem = '', signature = '';

  async function change(body) {
    changingUpdates = true;
    toggle.disabled = check.disabled = true;
    problem = '';
    status.textContent = '';
    if (body.enabled !== false) check.textContent = 'Checking…';
    try {
      const {enabled, busy, attempted} = await changeUpdates(body);
      // Keep release versions, check time and comparisons together until the graph loads.
      Object.assign(app.graph.updates, {enabled, busy, attempted});
      await refreshAfterChange();
    } catch { problem = 'Not changed'; }
    changingUpdates = false;
    syncUpdates?.();
    if (box.isConnected) placeSettings();
  }

  function row(name, version, state) {
    const line = el('div', 'update-row');
    line.dataset.state = state;
    line.append(el('span', '', name), el('span', '', version || ''),
      el('span', '', {outdated: 'Behind', current: 'Current', unknown: 'Unknown', known: 'Unknown'}[state]));
    return line;
  }

  syncUpdates = () => {
    const {updates: u, appVersion, starterVersion} = app.graph;
    if (!u || !box.isConnected) return;
    toggle.disabled = changingUpdates;
    const delay = (u.attempted + 60) * 1000 - Date.now();
    check.disabled = changingUpdates || delay > 0 || u.busy;
    clearTimeout(updateTimer);
    if (!changingUpdates) {
      toggle.checked = u.enabled;
      check.textContent = u.busy ? 'Checking…' : 'Check now';
      const failed = u.offline && !u.busy;
      const checked = u.checked ? (failed ? 'Last checked ' : 'Checked ') + stamp(u.checked) : '';
      status.textContent = problem || [failed ? 'Could not check' : '', checked].filter(Boolean).join(' · ');
      if (u.busy) updateTimer = setTimeout(() => { if (box.isConnected) refresh(); }, 1000);
      else if (delay > 0) updateTimer = setTimeout(syncUpdates, Math.min(delay, 60000));
    }
    const key = JSON.stringify([app.ui.obfuscate, appVersion, starterVersion, u]);
    if (signature === key) return;
    signature = key;
    const rank = {outdated: 0, unknown: 1, known: 1, current: 2};
    const brains = u.brains.map((b, i) => ({...b, name: app.ui.obfuscate ? 'Brain ' + (i + 1) : b.name}))
      .sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name, undefined, {numeric: true}));
    const behind = brains.filter(b => b.status === 'outdated').length;
    const heading = (name, target) => {
      const head = el('div', 'update-heading');
      head.append(el('strong', '', name), el('span', '', target));
      return head;
    };
    list.replaceChildren(heading('App', u.app ? 'Latest ' + u.app : ''), row('Installed', appVersion, u.appStatus));
    if (brains.length) {
      list.append(heading(behind ? behind + (behind === 1 ? ' brain behind' : ' brains behind') : 'Brains',
        u.starter && u.starter === starterVersion ? 'Latest ' + u.starter : starterVersion ? starterVersion + ' available' : ''));
      for (const b of brains) list.append(row(b.name, b.version, b.status));
    }
  };
  syncUpdates();
}

// Unified Sources: one card per host, combining enable/disable toggles with host auth controls.
const sourceOrder = ['minibrain-agent', 't3code', 'repoprompt'];
const sourceNames = {'minibrain-agent': 'minibrain Agent', t3code: 'T3 Code', repoprompt: 'RepoPrompt CE'};
function sourcesAvailable() {
  if (app.ui.obfuscate || app.graph?.demo) return [];
  const hosts = [];
  if (app.graph?.sources?.['minibrain-agent']?.available === true || minibrainAuthShown()) hosts.push('minibrain-agent');
  if (app.graph?.sources?.t3code?.available === true || !!t3State()) hosts.push('t3code');
  if (app.graph?.sources?.repoprompt?.available === true) hosts.push('repoprompt');
  return hosts;
}
const sourcesBusy = new Map();   // host -> the choice being saved; kept while Settings is closed
let syncSources = null;
function mountSources(box) {
  const cards = new Map(), list = el('div', 'source-cards'), status = el('div', 'p-status');
  status.setAttribute('role', 'status');
  const diagnostics = el('details', 'route-diagnostics');
  let diagnosticSig = '', helperSig = '';
  const maintainer = el('section', 'source-card');
  const chooseMaintainer = helper => {
    if (!sentAvailable() || !maintainer.isConnected) return;
    if (helper && !routeHelpers().some(h => h.address === helper.address && h.tab === helper.tab)) return sync();
    const value = helper?.address || null;
    store('local', maintainerKey, value);
    if (store('local', maintainerKey) !== value) flash('Could not save Map maintainer');
    helperSig = '';
    sync();
  };
  box.append(settingTitle('sources', 'Sources'), list, status, maintainer, diagnostics);

  function createCard(host) {
    const card = el('section', 'source-card');
    card.dataset.sourceCard = host;
    card.dataset.host = host;
    const head = card.appendChild(el('div', 'source-card-head'));
    const label = el('label', 'p-check source-card-toggle');
    const input = el('input');
    input.type = 'checkbox';
    input.dataset.source = host;
    input.addEventListener('change', () => choose(host, input));
    label.append(input, sourceNames[host]);
    const plainTitle = el('div', 'source-card-title', sourceNames[host]);
    const pill = el('span', 't3-pill');
    pill.hidden = true;
    const body = el('div', 'source-card-body');
    body.hidden = true;
    head.append(label, plainTitle, pill);
    card.append(body);
    const entry = {card, head, label, input, plainTitle, pill, body, authMounted: false};
    cards.set(host, entry);
    return entry;
  }

  // Follows the map, except for a choice still being saved.
  function sync() {
    if (!box.isConnected) return;
    const hosts = sourcesAvailable();
    const helpers = routeHelpers(), saved = store('local', maintainerKey);
    const offered = JSON.stringify([sentAvailable(), helpers, saved]);
    if (offered !== helperSig) {
      helperSig = offered;
      maintainer.hidden = !sentAvailable() || (!helpers.length && !saved);
      if (maintainer.hidden) maintainer.replaceChildren();
      else {
        const current = helpers.find(h => h.address === saved);
        const title = current?.label || (saved ? 'Unavailable' : 'None');
        maintainer.replaceChildren(el('div', 'source-card-title', 'Map maintainer'),
          helperPicker(title, helpers, chooseMaintainer, {clear: !!saved}));
      }
    }
    const quiet = routedOverrides(), sig = JSON.stringify(quiet);
    if (sig !== diagnosticSig) {
      diagnosticSig = sig;
      diagnostics.hidden = !quiet.length;
      const count = quiet.reduce((n, group) => n + group.items.length, 0);
      diagnostics.replaceChildren(el('summary', '', `Routed links · ${count}`), ...quiet.map(route => routeBlock(route, [])));
    }
    for (const [host, entry] of cards) {
      if (!hosts.includes(host)) {
        if (host === 'minibrain-agent') mbCard = mbBody = mbPill = null;
        if (host === 't3code') { t3Card = t3Body = t3Pill = null; }
        entry.card.remove();
        cards.delete(host);
      }
    }
    let at = 0;
    for (const host of sourceOrder) {
      if (!hosts.includes(host)) continue;
      const entry = cards.get(host) || createCard(host);
      if (list.children[at] !== entry.card) list.insertBefore(entry.card, list.children[at] || null);
      at++;
      const hasToggle = app.graph?.sources?.[host]?.available === true;
      entry.label.hidden = !hasToggle;
      entry.plainTitle.hidden = hasToggle;
      if (hasToggle) {
        entry.input.disabled = sourcesBusy.has(host);
        entry.input.checked = sourcesBusy.has(host) ? sourcesBusy.get(host) : app.graph.sources[host].enabled;
      }
      if (host === 'minibrain-agent') {
        if (minibrainAuthShown()) {
          if (!entry.authMounted) {
            entry.authMounted = true;
            mountMinibrainAuth(entry.card, entry.body, entry.pill);
          }
        } else {
          entry.authMounted = false;
          entry.pill.hidden = true;
          entry.body.hidden = true;
          entry.body.replaceChildren();
          mbCard = mbBody = mbPill = null;
        }
      } else if (host === 't3code') {
        if (t3State()) {
          if (!entry.authMounted) {
            entry.authMounted = true;
            mountT3(entry.card, entry.body, entry.pill);
          } else {
            syncT3InSources();
          }
        } else {
          entry.authMounted = false;
          entry.pill.hidden = true;
          entry.body.hidden = true;
          entry.body.replaceChildren();
          t3Card = t3Body = t3Pill = null;
        }
      }
    }
  }

  async function choose(host, input) {
    const enabled = input.checked, held = document.activeElement === input;
    status.textContent = '';
    sourcesBusy.set(host, enabled);
    sync();
    const problem = await commitSource(host, enabled);
    if (!problem) {
      if (app.graph?.sources?.[host]) app.graph.sources[host].enabled = enabled;   // also when the reload below fails
      await refreshAfterChange();
    }
    sourcesBusy.delete(host);
    if (!box.isConnected) {   // closed meanwhile, or opened again
      syncSources?.();
      if (problem && !app.ui.obfuscate && !app.graph?.demo) flash('Not changed: ' + problem, null, null, {sensitive: true});
      return;
    }
    if (problem) status.textContent = 'Not changed: ' + problem;
    sync();
    // Disabling it dropped the focus to the page; anywhere else the user has moved on.
    if (held && document.activeElement === document.body) cards.get(host)?.input.focus({preventScroll: true});
  }
  syncSources = sync;
  sync();
}

/* ---------- windows removed from the map ---------- */
let syncHidden = null;
function mountHidden(box) {
  const list = el('div'), all = el('button', 'p-choose', 'Restore all');
  all.type = 'button';
  all.addEventListener('click', () => restore(hiddenWindows().slice()));
  box.append(settingTitle('hidden', 'Hidden'), list, all);
  let drawn = '', names = new Map();

  function restore(ids) {
    if (!canEdit()) return;
    const label = ids.length === 1 ? 'Restored ' + (names.get(ids[0]) || 'closed window') : 'Restored ' + ids.length + ' windows';
    restoreToMap(ids);
    changed(label, true);
  }
  function sync() {
    if (!box.isConnected) return;
    const known = new Map((app.graph?.windows || []).map(w => [w.id, {brain: w.brain === true, host: w.host || 'repoprompt'}]));
    names = new Map((app.graph?.windows || []).map(w => [w.id, String(w.name)]));
    const rows = hiddenWindows().map(id => ({id, name: names.get(id) || 'Closed window', gone: !names.has(id), ...known.get(id)}))
      .sort((a, b) => a.gone - b.gone || byName(a, b));
    const marked = mixedHosts(rows.filter(row => !row.gone));   // an app's copy of a workspace has the same name
    const signature = JSON.stringify([marked, rows]);
    if (signature === drawn) return;
    drawn = signature;
    const at = [...list.children].findIndex(row => row.contains(document.activeElement)), held = at >= 0 || document.activeElement === all;
    list.replaceChildren(...rows.map(win => {
      const {id, name} = win, row = el('div', 'p-row'), button = el('button', '', 'Restore');
      const told = marked && !win.gone && !win.brain, badge = told && hostBadge(win);
      row.dataset.id = id;
      button.type = 'button';
      button.setAttribute('aria-label', 'Restore ' + name + (told ? ', ' + hostName(win) : ''));
      button.addEventListener('click', () => restore([id]));
      row.append(el('span', 'p-name', name), ...(badge ? [badge] : []), button);
      return row;
    }));
    all.hidden = rows.length < 2;
    if (held && rows.length) (at >= 0 || all.hidden ? list.children[Math.min(Math.max(at, 0), rows.length - 1)].querySelector('button') : all).focus({preventScroll: true});
  }
  syncHidden = sync;
  sync();
}

/* ---------- bridges: agents that may write to each other ---------- */
// There once two agents could use one, and as long as there is something to manage.
function bridgesAvailable() {
  const g = app.graph;
  return !app.ui.obfuscate && !!g && !g.demo && 'bridge_mode' in g && (g.bridge_mode !== 'off' || !!g.bridges.length ||
    !!g.bridge_mutes.length || !!g.follow_ids?.length || g.agents.filter(a => a.tab && !a.brain && !a.closed).length > 1);
}
const bridgeModes = {off: 'Off', ask: 'Ask on new pair', open: 'Open'};
// The graph gives endpoint ids, the Settings list also supplies the saved names.
function bridgeBlocked(link, mode) {
  if (mode === 'off' || link.paused) return false;
  for (const end of [link.a, link.b]) {
    const agent = app.model?.allById.get(end.id ?? end);
    if (!agent || agent.closed || agent.win.closed || agent.win.removed) return false;
  }
  if (link.env_mismatch) return true;
  if (link.last_status !== 'refused' || link.refusal_cleared) return false;
  // not_connected comes from T3 Code even when it was the sender.
  return link.last_code !== 'not_connected' || app.graph.t3?.state !== 'connected';
}

const bridgeStates = {active: 'Active', paused: 'Paused', blocked: 'Blocked', changed: 'Environment changed', off: 'Off'};
let syncBridges = null;
function mountBridges(box) {
  const modes = el('div', 'p-modes'), confirmBox = el('div', 'bridge-confirm'), list = el('div'), form = el('form');
  const first = el('select'), second = el('select'), create = el('button', '', 'Create'), status = el('div', 'p-status');
  confirmBox.hidden = true;
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-labelledby', 'bridges-title');
  for (const [mode, label] of Object.entries(bridgeModes)) {
    const button = modes.appendChild(el('button', '', label));
    button.type = 'button';
    button.dataset.part = 'mode-' + mode;
    button.addEventListener('click', () => {
      if (doc?.mode === mode) return;
      if (mode === 'open') {
        if (pendingCount() > 0) {
          confirmOpen = true;
          drawConfirm(true);
          placeSettings();
          return;
        }
        confirmOpen = false;
        drawConfirm();
        run('mode', {mode: 'open', approve_pending: false});
        return;
      }
      confirmOpen = false;
      drawConfirm();
      run('mode', {mode});
    });
  }
  first.setAttribute('aria-label', 'First agent');
  second.setAttribute('aria-label', 'Second agent');
  create.type = 'submit';
  create.dataset.part = 'create';
  status.setAttribute('role', 'status');
  form.append(first, second, create);
  const follows = el('div');
  box.append(settingTitle('bridges', 'Bridges'), modes, confirmBox, list, form, follows, status);
  let doc = null, seen = '', turn = 0, busy = false, drawn = '', ages = [], confirmOpen = false, confirmSig = '';
  const pendingCount = () => (doc?.links || []).filter(link => link.pending_from).length;

  function drawConfirm(focusDefault = false) {
    const n = pendingCount();
    if (!confirmOpen || !doc || doc.mode === 'open' || n === 0) {
      confirmOpen = false;
      confirmSig = '';
      confirmBox.hidden = true;
      confirmBox.textContent = '';
      return;
    }
    const sig = JSON.stringify([n, busy]);
    if (sig === confirmSig) {
      if (focusDefault) confirmBox.querySelector('[data-part="confirm-open-only"]')?.focus({preventScroll: true});
      return;
    }
    const activePart = confirmBox.contains(document.activeElement) ? document.activeElement.dataset.part : null;
    confirmSig = sig;
    const onlyBtn = el('button', '', 'Open for new pairs only');
    onlyBtn.type = 'button';
    onlyBtn.dataset.part = 'confirm-open-only';
    onlyBtn.disabled = busy;
    onlyBtn.addEventListener('click', () => {
      confirmOpen = false;
      drawConfirm();
      run('mode', {mode: 'open', approve_pending: false});
    });
    const approveBtn = el('button', '', 'Open & approve ' + n + ' pending');
    approveBtn.type = 'button';
    approveBtn.dataset.part = 'confirm-open-approve';
    approveBtn.disabled = busy;
    approveBtn.addEventListener('click', () => {
      confirmOpen = false;
      drawConfirm();
      run('mode', {mode: 'open', approve_pending: true});
    });
    const cancelBtn = el('button', '', 'Cancel');
    cancelBtn.type = 'button';
    cancelBtn.dataset.part = 'confirm-open-cancel';
    cancelBtn.disabled = busy;
    cancelBtn.addEventListener('click', () => {
      confirmOpen = false;
      drawConfirm();
      placeSettings();
      modes.querySelector('[data-part="mode-open"]')?.focus({preventScroll: true});
    });
    confirmBox.replaceChildren(onlyBtn, approveBtn, cancelBtn);
    confirmBox.hidden = false;
    if (focusDefault) onlyBtn.focus({preventScroll: true});
    else if (activePart) confirmBox.querySelector('[data-part="' + activePart + '"]')?.focus({preventScroll: true});
  }

  // In another T3 Code environment the thread with this id is another one: its name is not the bridge's or the mute's.
  const nameOf = (end, changed = false) => {
    const live = app.model?.allById.get(end.id);
    return ((changed && end.host === 't3code') || (end.env_id && live?.env !== end.env_id) ? null : live?.label) || end.name;
  };
  function stateOf(link) {
    if (doc.mode === 'off') return 'off';
    if (link.paused) return 'paused';
    if (link.env_mismatch) return 'changed';
    return bridgeBlocked(link, doc.mode) ? 'blocked' : 'active';
  }
  function lastOf(link) {
    if (!link.last_status) return 'No messages yet';
    const outcome = bridgeOutcomes[link.last_status], when = ago(link.last_at);
    const reason = link.last_status === 'refused' && noticeText(bridgeNotice(link.last_code, link.last_to_host), app.ui.obfuscate);
    return reason ? [outcome, reason, when].join(' · ') : outcome + ' ' + when;
  }
  const between = (mute, link) => [mute.by.id, mute.blocked.id].every(id => id === link.a.id || id === link.b.id);

  function rowOf(kind, id, text, ...controls) {
    const line = el('div', 'p-row'), name = el('span', 'p-name', text);
    line.dataset[kind] = id;
    name.title = text;
    line.append(name, ...controls);
    return line;
  }
  function button(part, label, press) {
    const node = el('button', '', label);
    node.type = 'button';
    node.dataset.part = part;
    node.addEventListener('click', () => press(node));
    return node;
  }
  function pill(state, label) {
    const node = el('span', 'bridge-pill', label);
    node.dataset.state = state;
    return node;
  }

  function requestRow(link) {
    const [from, to] = link.pending_from === 'a' ? [link.a, link.b] : [link.b, link.a];
    const allow = button('approve', 'Allow', () => run('approve', {id: link.id}));
    allow.disabled = doc.mode === 'off';
    return [rowOf('bridge', link.id, nameOf(from, link.env_mismatch) + ' → ' + nameOf(to, link.env_mismatch), allow,
      button('deny', 'Deny', () => run('deny', {id: link.id}))), el('div', 'p-found', link.pending_preview)];
  }
  function linkRow(link) {
    const state = stateOf(link), last = el('div', 'p-found', lastOf(link));
    ages.push([last, link]);
    return [rowOf('bridge', link.id, nameOf(link.a, link.env_mismatch) + ' ↔ ' + nameOf(link.b, link.env_mismatch), pill(state, bridgeStates[state]),
      button('pause', link.paused ? 'Resume' : 'Pause', () => run(link.paused ? 'resume' : 'pause', {id: link.id})),
      button('remove', 'Remove', node => {
        if (node.textContent === 'Remove') { node.textContent = 'Really remove?'; return; }
        run('remove', {id: link.id});
      })), last, ...doc.mutes.filter(mute => between(mute, link)).map(muteRow)];
  }
  // The arrow is the way that is shut.
  const muteRow = mute => rowOf('mute', mute.id, nameOf(mute.blocked) + ' → ' + nameOf(mute.by),
    pill('muted', mute.until ? 'Muted until ' + formatSnoozeUntil(mute.until * 1000) : 'Muted'),
    button('unmute', 'Unmute', () => run('unmute', {id: mute.id})));
  function rows(blocked) {
    const linked = doc.links.filter(link => !link.pending_from);
    const rank = link => blocked.has(link) ? 0 : link.pending_from ? 1 : 2;
    const sorted = [...doc.links].sort((a, b) => rank(a) - rank(b));
    return [...sorted.flatMap(link => link.pending_from ? requestRow(link) : linkRow(link)),
      ...doc.mutes.filter(mute => !linked.some(link => between(mute, link))).map(muteRow)];
  }

  function followRow({id, follower, peer, since}) {
    const time = new Date(since * 1000), label = nameOf(follower) + ' waits for ' + nameOf(peer);
    const stamp = el('time', 'p-sub', 'Since ' + time.toLocaleString(undefined, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}));
    stamp.dateTime = time.toISOString();
    const remove = button('unfollow', 'Remove', () => run('unfollow', {id}));
    remove.setAttribute('aria-label', 'Remove follow, ' + label);
    return rowOf('follow', id, label, stamp, remove);
  }

  function options(select, agents) {
    const chosen = select.value, blank = el('option', '', 'Agent');
    const apps = new Set(agents.map(a => a.host)).size > 1;   // the same names can be in two apps
    blank.value = '';
    select.replaceChildren(blank, ...agents.map(a => {
      const option = el('option', '', a.name + ' · ' + a.win.name + (apps ? ' · ' + hostName(a) : ''));
      option.value = a.id;
      return option;
    }));
    select.value = agents.some(a => a.id === chosen) ? chosen : '';
  }

  // On every tick of the clock, also when nothing else is drawn.
  function times() {
    for (const [node, link] of ages) {
      const text = lastOf(link);
      if (node.textContent !== text) node.textContent = text;
    }
  }

  // The control in use, by what it does: a button is another one after each drawing, and a disabled one drops the focus.
  function heldControl() {
    const held = document.activeElement;
    if (!box.contains(held) || !held.dataset.part) return null;
    const row = held.closest('.p-row')?.dataset;
    return {part: held.dataset.part, id: row?.bridge || row?.mute || row?.follow};
  }
  function hold(held) {
    if (!held || document.activeElement !== document.body) return;   // not dropped, or the user has moved on
    const row = held.id ? box.querySelector('[data-bridge="' + held.id + '"], [data-mute="' + held.id + '"], [data-follow="' + held.id + '"]') : box;
    const control = row?.querySelector('[data-part="' + held.part + '"]:not(:disabled)');
    (control || modes.querySelector('[aria-pressed="true"]')).focus({preventScroll: true});
  }

  // Live polls come every second: only a change is drawn, so an open list or a pressed Remove stays.
  let offered = '';
  function draw() {
    if (!box.isConnected) return;
    const open = [...(app.model?.allAgents || [])].filter(a => a.tab && !a.brain && !a.closed && !a.win.closed && !a.subagent_of && !(isT3(a) && a.stale)).sort(byName);
    const offer = JSON.stringify(open.map(a => [a.id, a.name, a.win.name]));
    if (offer !== offered) {
      offered = offer;
      for (const select of [first, second]) options(select, open);
    }
    create.disabled = busy || !doc || !first.value || !second.value || first.value === second.value;
    for (const button of modes.children) {
      button.disabled = busy || !doc;
      button.setAttribute('aria-pressed', String(button.dataset.part === 'mode-' + doc?.mode));
    }
    if (!doc) return;
    drawConfirm();
    const openFollows = doc.follows || [];
    const names = [...doc.links.flatMap(l => [l.a, l.b]), ...doc.mutes.flatMap(m => [m.by, m.blocked]),
      ...openFollows.flatMap(f => [f.follower, f.peer])].map(end => nameOf(end));
    const blocked = doc.links.filter(link => bridgeBlocked(link, doc.mode));
    const now = JSON.stringify([doc, busy, confirmOpen, names, blocked.map(link => link.id)]);
    if (now === drawn) { times(); return; }
    drawn = now;
    const held = heldControl();
    ages = [];
    list.replaceChildren(...rows(new Set(blocked)));
    follows.replaceChildren(...(openFollows.length ? [el('h3', 'follow-heading', 'Open follows'), ...openFollows.map(followRow)] : []));
    if (busy) for (const group of [list, follows]) for (const button of group.querySelectorAll('button')) button.disabled = true;
    if (held?.id && !busy) hold(held);
    placeSettings();
  }

  async function load() {
    const mine = ++turn;
    try {
      const found = await listBridges();
      if (mine !== turn || busy) return;
      doc = found;
      if (status.textContent.startsWith('Could not load')) status.textContent = '';
      draw();
    } catch (error) {
      if (mine !== turn || !box.isConnected) return;
      status.textContent = 'Could not load: ' + error.message;
      seen = '';   // the next tick of the clock tries again
    }
  }

  // Resolves to whether it was done.
  async function run(op, body) {
    if (busy) return false;
    const held = heldControl();   // before it is disabled
    let problem = '';
    busy = true;
    turn++;
    status.textContent = '';
    draw();
    try { doc = await changeBridges(op, body); }
    catch (error) { problem = 'Not changed: ' + error.message; }
    busy = false;
    seen = '';   // what Live brought meanwhile was not loaded
    draw();
    if (box.isConnected) {
      hold(held);
      status.textContent = problem || (op === 'mode' && body?.mode === 'open' && doc?.pending_held > 0 ? doc.pending_held + ' pending held' : '');
    } else if (problem) flash(problem, null, null, {sensitive: true});   // Settings closed meanwhile
    await refreshAfterChange();
    sync();
    return !problem;
  }

  function sync() {
    if (!box.isConnected) return;
    const now = JSON.stringify([app.graph.bridge_mode, app.graph.bridges, app.graph.bridge_mutes, app.graph.follow_ids]);
    if (!busy && now !== seen) { seen = now; void load(); }
    draw();
  }

  for (const select of [first, second]) select.addEventListener('change', draw);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (create.disabled || !await run('create', {a: first.value, b: second.value})) return;
    first.value = second.value = '';
    draw();
  });
  sync.times = () => {
    if (!box.isConnected) return;
    times();
    if (!seen) sync();   // the last load failed, and a poll that finds nothing new draws nothing
  };
  syncBridges = sync;
  sync();
}

let syncFolders = null;   // reloads the list on screen, after a change asked for in an earlier opening
// Each watched folder with the brains found in it, and the controls to add, rescan and remove.
// A change reloads the map: brains appear and disappear with their folders.
function mountFolders(box, {focus = '', choose = false} = {}) {
  const hide = app.ui.obfuscate;
  const list = el('div'), form = el('form'), input = el('input'), add = el('button', '', 'Add');
  const pick = el('button', 'p-choose', 'Choose folder…'), status = el('div', 'p-status');
  status.setAttribute('role', 'status');
  input.type = 'text'; input.maxLength = 1024; input.placeholder = 'Paste a folder path'; input.setAttribute('aria-label', 'Folder path');
  input.spellcheck = false;
  add.type = 'submit';
  form.append(input, add);
  pick.type = 'button';
  form.hidden = pick.hidden = true;   // until the folders are listed
  box.append(settingTitle('folders', 'Folders'), list, form, pick, status);

  function run(op, body, waiting = '') {
    status.textContent = waiting;
    return changeFolders(op, body).then(function (doc) {
      refresh();
      if (!box.isConnected) { syncFolders?.(); return; }
      status.textContent = '';
      if (doc.cancelled) return;
      if (op === 'add' && input.value.trim() === body.path) input.value = '';
      draw(doc);
    }, function (err) {
      const problem = 'Not changed: ' + err.message;
      if (box.isConnected) status.textContent = problem; else syncFolders?.(problem);
    });
  }

  function draw(doc) {
    const held = settingFocused('folders');
    list.replaceChildren();
    if (doc.notes?.length) list.appendChild(el('div', 'p-status', hide ? 'Some watched folders could not be read fully.' : doc.notes.join(' ')));
    if (!doc.folders.length && !doc.notes?.length) list.appendChild(el('div', 'p-empty', document.getElementById('bar-brand')   // a brand profile is active
      ? 'No folders yet. Add the folder where your agents work.' : 'No folders yet. Add one that holds your minibrains.'));
    doc.folders.forEach(function (f, i) {
      const row = el('div', 'p-row'), rescan = el('button', '', 'Rescan'), remove = el('button', '', 'Remove');
      rescan.type = 'button'; remove.type = 'button';
      row.appendChild(el('span', 'p-name', hide ? 'Folder ' + (i + 1) : f.path));
      row.appendChild(rescan); row.appendChild(remove);
      rescan.addEventListener('click', function () { run('rescan', {}, 'Searching…'); });
      remove.addEventListener('click', function () {
        if (remove.textContent === 'Remove') { remove.textContent = 'Really remove?'; return; }
        run('remove', { path: f.path });
      });
      list.appendChild(row);
      const names = f.brains.map(b => b.name + (b.version ? ' ' + b.version : '')).join(', ');
      list.appendChild(el('div', 'p-found', hide ? plural(f.brains.length, 'brain', 'brains')
        : f.note || (f.brains.length ? plural(f.brains.length, 'brain', 'brains') + ': ' + names : 'No brains found yet')));
    });
    form.hidden = hide;
    pick.hidden = !doc.choose;
    placeSettings();
    if (held && !hide) input.focus({ preventScroll: focus !== 'folders' });
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (input.value.trim()) run('add', { path: input.value.trim() });
    else input.focus();
  });
  function startChooser() { run('choose', {}, 'Choose a folder in the window that opened'); }
  pick.addEventListener('click', startChooser);

  function load(problem = '') {
    if (!box.isConnected) return Promise.resolve(null);
    status.textContent = problem;
    return listFolders().then(function (doc) {
      if (box.isConnected) draw(doc);
      return doc;
    }, function (err) {
      list.replaceChildren(el('div', 'p-empty', 'Could not load: ' + err.message));
      return null;
    });
  }
  syncFolders = load;
  load().then(function (doc) { if (choose && doc?.choose && box.isConnected) startChooser(); });
}

// What this browser keeps of the messages sent. Activity has a history and a Clear of its own.
let syncSent = null;
onSentChange(() => syncSent?.());
function mountSent(box) {
  const row = el('div', 'p-row'), clear = el('button', '', 'Clear history'), status = el('div', 'p-status');
  const label = el('span', 'p-name', 'Sent history');
  label.id = 'sent-title';
  status.setAttribute('role', 'status');
  clear.type = 'button';
  clear.disabled = true;   // until there is known to be something to clear
  row.append(label, clear);
  box.append(row, status);
  let turn = 0;
  function reset() { clear.textContent = 'Clear history'; clear.classList.remove('confirm'); }
  async function sync() {
    if (!box.isConnected) return;
    const mine = ++turn, any = await hasSentHistory();
    if (mine !== turn || !box.isConnected) return;
    const held = document.activeElement === clear;
    if (!any) reset();
    clear.disabled = !any;
    if (held && !any) $('settings-title').focus({preventScroll: true});
  }
  clear.addEventListener('click', async () => {
    status.textContent = '';
    if (!clear.classList.contains('confirm')) {
      clear.textContent = 'Really clear?';
      clear.classList.add('confirm');
      return;
    }
    reset();
    if (!await clearSentHistory()) status.textContent = 'Not cleared';
  });
  syncSent = sync;
  void sync();
}

/* ---------- minibrain Agent (inside Sources card) ---------- */
const mbStates = {
  not_installed: 'Not installed', not_running: 'Not running', disconnected: 'Not connected',
  connected: 'Connected', needs_reconnect: 'Needs reconnect', unchecked: "Can't check",
};
const mbProblems = {
  declined: 'Declined in minibrain Agent.', expired: 'Not confirmed in time.',
  busy: 'Minibrain Agent is already asking.', not_saved: 'The connection could not be saved.',
};
const mbReleases = 'https://github.com/make-work/agent/releases/latest';
const mbSettingsPage = 'Agents Map';
const mbAuth = {doc: null, snapshot: null, busy: '', notice: '', draft: '', pairing: false, hadFocus: false, turn: 0};
const mbNote = el('div', 'p-status');
mbNote.setAttribute('role', 'status');
let mbCard = null, mbBody = null, mbPill = null, mbDrawDeferred = false, mbTimer = 0;

function minibrainAuthShown() {
  return !app.ui.obfuscate && !app.graph?.demo && Object.hasOwn(mbStates, app.graph?.minibrain_agent?.state);
}

function renderMinibrainAlert() {
  const doc = mbAuth.doc;
  $('btn-minibrain-alert').hidden = !minibrainAuthShown() || doc?.state !== 'needs_reconnect' || doc.pending;
}

function clearMinibrainAuthUi() {
  const input = mbBody?.querySelector('textarea');
  if (input) input.value = '';
  mbNote.textContent = '';
  Object.assign(mbAuth, {draft: '', notice: '', pairing: false});
}

function acceptMinibrainStatus(doc) {
  if (!Object.hasOwn(mbStates, doc?.state) || JSON.stringify(doc) === JSON.stringify(mbAuth.doc)) return;
  clearMinibrainAuthUi();
  mbAuth.doc = doc;
  renderMinibrainAlert();
  drawMinibrain();
}

function syncMinibrainAuth() {
  if (!minibrainAuthShown()) {
    clearTimeout(mbTimer);
    clearMinibrainAuthUi();
    Object.assign(mbAuth, {doc: null, snapshot: null, turn: mbAuth.turn + 1, busy: '', hadFocus: false});
    return;
  }
  // A redraw of the same graph must not undo a newer answer from Settings.
  const next = app.graph.minibrain_agent;
  if (next === mbAuth.snapshot) return;
  mbAuth.snapshot = next;
  if (!mbAuth.busy || (mbAuth.busy === 'connect' && next.pending)) acceptMinibrainStatus(next);
}

// Wait for the server to own a helper before offering Cancel. Another tab (or a reload)
// may have no POST in flight to tell it when that confirmation ends, even with Live off.
function watchMinibrain() {
  clearTimeout(mbTimer);
  if (!mbBody?.isConnected || !minibrainAuthShown()) return;
  if (mbAuth.busy === 'connect' && !mbAuth.doc.pending) mbTimer = setTimeout(loadMinibrainStatus, 120);
  else if (!mbAuth.busy && mbAuth.doc.pending) mbTimer = setTimeout(loadMinibrainStatus, 1000);
}

async function loadMinibrainStatus() {
  if (!mbBody?.isConnected || !minibrainAuthShown() || (mbAuth.busy && mbAuth.busy !== 'connect')) return;
  const {turn, doc} = mbAuth;
  let next;
  try { next = await minibrainStatus(); } catch { /* keep the last known state */ }
  if (mbAuth.turn !== turn || mbAuth.doc !== doc || !minibrainAuthShown()) return;
  if (next && (!mbAuth.busy || next.pending)) {
    acceptMinibrainStatus(next);
    if (mbAuth.doc !== doc && !mbAuth.busy) refreshAfterChange();
  }
  watchMinibrain();
}

window.addEventListener('focus', loadMinibrainStatus);

function mountMinibrainAuth(card, body, pill) {
  mbCard = card;
  mbBody = body;
  mbPill = pill;
  drawMinibrain();
  void loadMinibrainStatus();
}

function mbButton(part, label, run, primary = false) {
  const button = el('button', primary ? 't3-primary' : '', label);
  button.type = 'button';
  button.dataset.part = 'mb-' + part;
  button.disabled = !!mbAuth.busy && !(part === 'cancel' && mbAuth.busy === 'connect');
  button.addEventListener('click', run);
  return button;
}

function mbLink(part, url, label, primary = true) {
  const link = taskLink(url, label, primary ? 'pill t3-primary' : 't3-link');
  link.dataset.part = 'mb-' + part;
  if (url === mbReleases) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  return link;
}

export function closeConnectionBox() {
  if (!mbAuth.pairing || settingOpen !== 'sources' || !mbBody?.isConnected) return false;
  if (!mbAuth.busy) {
    clearMinibrainAuthUi();
    drawMinibrain();
  }
  return true;
}

function minibrainCode(rows, actions) {
  rows.push(el('div', 'p-empty', 'This version of minibrain Agent connects with a code. Copy it there: Settings → ' +
    mbSettingsPage + ' → Connect ' + mbSettingsPage + ' (MCP Server in older versions).'));
  const input = el('textarea', 'mb-auth-input');
  input.rows = 4;
  input.value = mbAuth.draft;
  input.dataset.part = 'mb-payload';
  input.setAttribute('aria-label', 'Connection JSON');
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.disabled = !!mbAuth.busy;
  const connect = mbButton('connect', 'Connect', () => runMinibrain('paste', () => minibrainConnect(mbAuth.draft)), true);
  connect.disabled ||= !input.value.trim();
  input.addEventListener('input', () => {
    mbAuth.draft = input.value;
    mbNote.textContent = mbAuth.notice = '';
    connect.disabled = !input.value.trim();
  });
  rows.push(input);
  actions.append(connect, mbButton('cancel', 'Cancel', closeConnectionBox),
    mbLink('latest', mbReleases, 'Get the latest version ↗', false));
}

function drawMinibrain() {
  if (!mbBody?.isConnected || !minibrainAuthShown() || !mbAuth.doc) return;
  mbDrawDeferred = settingsPointerId !== null;
  if (mbDrawDeferred) return;
  const {doc, busy} = mbAuth, active = document.activeElement;
  const held = mbBody.contains(active) || (mbAuth.hadFocus && settingOpen === 'sources' && [document.body, $('settings-title')].includes(active));
  const part = mbBody.contains(active) && active.dataset.part;
  if (!busy) mbAuth.hadFocus = false;
  const state = doc.pending ? 'disconnected' : doc.state;
  mbPill.hidden = mbBody.hidden = false;
  mbPill.textContent = mbStates[state];
  mbPill.dataset.state = state;
  const rows = [], actions = el('div', 't3-actions');
  const say = text => rows.push(el('div', 'p-empty', text));
  if (doc.pending) {
    say('Confirm in minibrain Agent.');
    actions.append(mbButton('cancel', 'Cancel', () => runMinibrain('cancel', minibrainCancel)));
  } else if (mbAuth.pairing) {
    minibrainCode(rows, actions);
  } else if (state === 'not_installed') {
    actions.append(mbLink('get', mbReleases, 'Get minibrain Agent ↗'));
  } else if (state === 'disconnected' || state === 'needs_reconnect') {
    const reconnect = state === 'needs_reconnect';
    if (reconnect) say(doc.reconnect_reason === 'ended' ? 'The connection was ended in minibrain Agent.' :
      'The connection was replaced in minibrain Agent.');
    actions.append(mbButton('open-connect', reconnect ? 'Reconnect minibrain Agent' : 'Connect minibrain Agent',
      () => runMinibrain('connect', minibrainConnect), true));
    actions.append(mbButton('older', 'Connect an older minibrain Agent…', () => {
      mbAuth.notice = '';
      mbAuth.pairing = true;
      mbAuth.hadFocus = true;
      drawMinibrain();
    }));
  } else if (state === 'not_running') {
    actions.append(mbLink('open', 'minibrain-agent://open', 'Open minibrain Agent'));
  } else if (state === 'unchecked') {
    say('Minibrain Agent does not share its live status.');
  } else {
    const since = new Date(doc.connected_at);
    say('Since ' + formatCalendarDay(localDate(since)) + ', ' + formatTimeHHMM(since.getTime() / 1000));
  }
  if (doc.connected && !doc.pending && !mbAuth.pairing) {
    actions.append(mbButton('disconnect', 'Disconnect', () => runMinibrain('disconnect', minibrainDisconnect)));
  }
  mbNote.textContent = mbAuth.notice;
  mbBody.replaceChildren(...rows, actions, mbNote);
  placeSettings();
  watchMinibrain();
  if (!held) return;
  // The code field replaces a pending confirmation. Its Cancel is a different action.
  const next = mbBody.querySelector('textarea:not(:disabled)') ||
    (part && mbBody.querySelector('[data-part="' + part + '"]:not(:disabled)')) || mbBody.querySelector('[data-part]:not(:disabled)');
  (next || (!busy && mbCard?.querySelector('input:not(:disabled)')) || $('settings-title')).focus({preventScroll: true});
}

async function runMinibrain(step, call) {
  if (!minibrainAuthShown() || (mbAuth.busy && !(step === 'cancel' && mbAuth.busy === 'connect'))) return;
  const turn = ++mbAuth.turn;
  mbAuth.hadFocus = !!mbBody?.contains(document.activeElement);
  Object.assign(mbAuth, {busy: step, notice: ''});
  drawMinibrain();
  let result;
  try { result = await call(); } catch (error) { result = error.data; }
  if (turn !== mbAuth.turn || !minibrainAuthShown()) return;
  mbAuth.turn++;   // ignore a status read begun while the helper was open
  mbAuth.busy = '';
  if (result?.minibrain_agent) mbAuth.doc = result.minibrain_agent;
  if (result?.ok) clearMinibrainAuthUi();
  else if (step === 'connect' && result?.error === 'invalid_request') mbAuth.pairing = !!mbBody?.isConnected;
  else if (step === 'paste' && ['invalid_payload', 'invalid_bearer_token'].includes(result?.error)) mbAuth.notice = 'This code is not valid.';
  else if (step === 'disconnect') mbAuth.notice = 'Could not disconnect.';
  else mbAuth.notice = mbProblems[result?.error] || 'Could not connect.';
  renderMinibrainAlert();
  if (mbBody?.isConnected) drawMinibrain();
  else if (mbAuth.notice && !app.ui.obfuscate) flash(mbAuth.notice, null, null, {sensitive: true});
  refreshAfterChange();
}

/* ---------- T3 Code (inside Sources card) ---------- */
// Its state, and the map's own sign-in to it: connect, approve in T3 Code when it asks for that, disconnect.
const t3States = {
  not_installed: 'Not installed', not_running: 'Not running', disconnected: 'Not connected',
  connected: 'Connected', needs_reconnect: 'Needs reconnect',
};
const t3Problems = {
  busy: 'Another T3 Code sign-in is in progress.',
  not_running: 'T3 Code is not running.',
  not_installed: 'T3 Code is not installed.',
  protocol_mismatch: 'T3 Code version is not supported.',
  cli_unavailable: 'T3 Code CLI launcher not found.',
  cli_failed: 'The T3 Code CLI launcher reported an error.',
  read_signin_failed: 'T3 Code did not grant read access.',
  insufficient_scope: 'T3 Code did not grant full access.',
  denied: 'Access was denied in T3 Code.',
  not_saved: 'The connection could not be saved.',
  not_deleted: 'The saved connection could not be deleted.',
  signin_expired: 'Approval timed out; try connecting again.',
  code_refused: 'T3 Code rejected the sign-in code.',
  app_closed: 'Open T3 Code to disconnect.',
  app_unresponsive: 'T3 Code is not responding.',
  signin_failed: 'T3 Code sign-in failed.',
};
const t3NotConnected = 'T3 Code could not be connected.';
// T3 Code's own approval page on this computer, or null.
function t3AuthorizeUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  // Read from the text: URL drops a port that is the default one.
  const port = Number(/^http:\/\/[^/?#\\@]+:(\d{1,5})\//.exec(value)?.[1]);
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && port >= 1 && port <= 65535 &&
    url.pathname === '/oauth/mcp/authorize' && [...url.searchParams].some(([key, text]) => key && text) ? url.href : null;
}
const t3Note = el('div', 'p-status');
t3Note.setAttribute('role', 'status');
// Kept while Settings is closed, so a step in progress is still shown when it opens again.
// step: the confirmation on screen; busy: the step now running; fallback: only T3 Code's own page can approve.
const t3 = {doc: null, turn: 0, step: '', busy: '', notice: '', fallback: false, waiting: false, approveUrl: '', hadFocus: false};
const t3Reset = {step: '', notice: '', fallback: false, approveUrl: ''};
const t3Renewal = {on: 'Renews automatically', paused: 'Automatic renewal paused', manual: 'Does not renew automatically'};
let t3DrawDeferred = false;   // a redraw is waiting for the pointer to be released

let t3Card = null, t3Body = null, t3Pill = null;   // its card inside Settings -> Sources
const t3Open = () => !!t3Body?.isConnected;
function t3State() {
  const state = app.ui.obfuscate || app.graph?.demo ? '' : app.graph?.t3?.state;
  return state && Object.hasOwn(t3States, state) ? state : '';
}

function renderT3() {
  const state = t3State(), doc = app.graph?.t3;
  const enabled = app.graph?.sources?.t3code?.enabled !== false;
  $('btn-t3-alert').hidden = !enabled || state !== 'needs_reconnect';
  if (!state) { t3.waiting = false; return; }
  if (t3Open() ? JSON.stringify(doc) !== JSON.stringify(t3.doc) : t3.waiting && doc.pending_fallback === false) void loadT3();
}

function syncT3InSources() {
  if (!t3Open() || t3.busy) return;
  const next = app.graph?.t3;
  if (next && JSON.stringify(next) !== JSON.stringify(t3.doc)) {
    t3.turn++;   // discard a status request begun before this snapshot
    acceptT3Status(next);
  }
}

// Asked again rather than taken from the map: a poll that began before a sign-in step can end after it.
// Never during a step of its own, whose outcome says more than the state halfway through it.
async function loadT3() {
  if (t3.busy) return;
  const turn = ++t3.turn;
  let doc;
  try { doc = await t3Status(); } catch { return; }   // the state from the map stays on screen
  if (!t3State() || t3.busy || turn !== t3.turn || !Object.hasOwn(t3States, doc?.state)) return;
  acceptT3Status(doc);
  if (doc.state !== app.graph?.t3?.state) refresh();
}

function acceptT3Status(doc) {
  const settled = t3.waiting && doc.pending_fallback === false;   // approved, refused or timed out
  const changed = settled || JSON.stringify(doc) !== JSON.stringify(t3.doc);
  // An approval still open outlasts any other news.
  if (settled || (doc.state !== t3.doc?.state && !(t3.waiting && doc.pending_fallback))) Object.assign(t3, t3Reset);
  if (settled) {
    t3.waiting = false;
    if (doc.fallback_error) t3.notice = t3Problems[doc.fallback_error] || t3NotConnected;
  }
  t3.doc = doc;
  if (changed) drawT3();
  if (settled && t3.notice && !t3Open()) flash(t3.notice, null, null, {sensitive: true});
}
// Back from T3 Code's approval page.
window.addEventListener('focus', () => {
  if (app.ui.obfuscate || app.graph?.demo || !app.graph?.t3) return;
  if (t3.waiting || t3Open()) void loadT3();
});

function mountT3(card, body, pill) {
  t3Card = card;
  t3Body = body;
  t3Pill = pill;
  if (!t3.busy) Object.assign(t3, t3.waiting ? {step: ''} : t3Reset);
  t3.doc = app.graph.t3;
  drawT3();
  void loadT3();
}

function t3Button(part, label, run, cls = '') {
  const button = el('button', cls, label);
  button.type = 'button';
  button.dataset.part = part;
  button.disabled = !!t3.busy;
  button.addEventListener('click', run);
  return button;
}

function showT3Step(step) {
  t3.hadFocus = !!t3Body?.contains(document.activeElement);
  Object.assign(t3, {step, notice: t3.waiting ? t3.notice : ''});
  drawT3();
}

function t3Confirm(title, lines, yes) {
  const card = el('div', 't3-confirm'), actions = el('div', 't3-actions');
  card.appendChild(el('p', 't3-confirm-title', title));
  for (const line of lines) card.appendChild(el('p', '', line));
  actions.append(yes, t3Button('cancel', 'Cancel', () => showT3Step('')));
  card.appendChild(actions);
  return card;
}

function drawT3() {
  if (!t3Open() || !t3State() || !t3.doc) return;
  // A button being pressed stays in place until its click has arrived.
  t3DrawDeferred = settingsPointerId !== null && !t3.busy;
  if (t3DrawDeferred) return;
  const {doc, step, busy} = t3, active = document.activeElement;
  const held = t3Body.contains(active) || (t3.hadFocus && settingOpen === 'sources' && [document.body, $('settings-title')].includes(active));
  const part = t3Body.contains(active) && active.dataset.part;
  if (!busy) t3.hadFocus = false;
  t3Pill.hidden = false;
  t3Pill.textContent = t3States[doc.state];
  t3Pill.dataset.state = doc.state;
  t3Body.hidden = false;
  const rows = [], actions = el('div', 't3-actions');
  const say = text => rows.push(el('div', 'p-empty', text));
  const blocked = !doc.installed ? t3Problems.not_installed : !doc.running ? t3Problems.not_running
    : !doc.protocol_ok ? t3Problems.protocol_mismatch
    : !doc.cli_available ? 'T3 Code CLI launcher not found; install the T3 Code desktop app to connect.' : '';
  const connected = doc.state === 'connected';
  if (connected) {
    say('Connected · Full access');
    say(plural(doc.projects, 'project', 'projects') + ' · ' + plural(doc.threads, 'thread', 'threads'));
    const expires = new Date(doc.expires_at || NaN);
    say([t3Renewal[doc.auto_renew], Number.isFinite(expires.getTime()) && 'expires ' + formatCalendarDay(localDate(expires))]
      .filter(Boolean).join(' · '));
  } else if (blocked) say(blocked);
  if (doc.old_access) say('T3 Code did not confirm that earlier access was removed.');
  if (doc.connected && step === 'disconnect') {
    rows.push(t3Confirm('Disconnect T3 Code?', [],
      t3Button('confirm-disconnect', busy ? 'Disconnecting...' : 'Disconnect', disconnectT3, 'confirm')));
  } else if (!blocked && step === 'connect') {
    rows.push(t3Confirm('Connect the map to T3 Code?', [
      'The map will show your T3 Code agents, send them the messages you write and submit your answers to their questions.',
      'T3 Code calls this Full access. It also allows starting and stopping agents, letting them run commands and edit files without asking, and changing T3 Code settings and source control. The map does not use any of that.',
      'The sign-in is saved in a private file on this Mac and renewed automatically. Disconnect removes it here and in T3 Code.',
    ], t3Button('confirm-connect', busy ? 'Connecting...' : 'Confirm & Connect', connectT3, 't3-primary')));
  } else {
    if (!blocked && t3.fallback) {
      actions.appendChild(t3Button('approve', busy === 'approve' ? 'Opening...' : 'Approve in T3 Code ↗', approveT3, 't3-primary'));
      if (t3.approveUrl) {
        const link = taskLink(t3.approveUrl, 'Open approval page ↗', 't3-link');
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        actions.appendChild(link);
      }
    } else if (!blocked && (!connected || doc.auto_renew === 'manual')) {
      actions.appendChild(t3Button('connect', doc.connected ? 'Reconnect T3 Code' : 'Connect T3 Code',
        () => showT3Step('connect'), connected ? '' : 't3-primary'));
    }
    // Whatever else is wrong, an open approval can be cancelled and a saved sign-in removed.
    if (t3.waiting || doc.pending_fallback) {
      actions.appendChild(t3Button('cancel-approval', busy === 'cancel' ? 'Cancelling...' : 'Cancel approval', cancelApproval));
    }
    if (doc.connected) actions.appendChild(t3Button('disconnect', 'Disconnect', () => showT3Step('disconnect')));
  }
  if (actions.childElementCount) rows.push(actions);
  t3Note.textContent = t3.notice;
  t3Body.replaceChildren(...rows, t3Note);
  placeSettings();
  if (!held) return;
  // A new confirmation starts on Cancel: a held Enter must not grant or remove access.
  const next = (part && t3Body.querySelector('[data-part="' + part + '"]:not(:disabled)')) ||
    t3Body.querySelector('[data-part="cancel"]:not(:disabled)') || t3Body.querySelector('button:not(:disabled)');
  (next || t3Card?.querySelector('input:not(:disabled)') || $('settings-title')).focus({preventScroll: true});
}

// Runs one sign-in step. `settle` turns the reply into what to show, or returns null for a problem.
async function runT3(step, call, settle) {
  if (t3.busy || !t3State()) return;
  const turn = ++t3.turn;
  t3.hadFocus = !!t3Body?.contains(document.activeElement);
  Object.assign(t3, {busy: step, notice: ''});
  drawT3();
  let result = null, shown = null, notice = '';
  try {
    result = await call();
    if (turn !== t3.turn || !t3State()) return;
    shown = await settle(result);
  } catch (error) { if (error.status === 0) notice = 'The map server is not running.'; }
  if (turn !== t3.turn || !t3State()) return;
  Object.assign(t3, t3Reset, {busy: ''}, shown || {notice: notice || t3Problems[result?.error] ||
    (step === 'disconnect' ? 'T3 Code could not be disconnected.' : t3NotConnected)});
  if (!shown?.doc && result?.t3) t3.doc = result.t3;
  if (t3Open()) drawT3();
  else if (t3.notice) flash(t3.notice, null, null, {sensitive: true});
  refresh();
}

function connectT3() {
  if (!t3.busy) t3.waiting = false;   // connecting again ends an approval still open
  return runT3('connect', t3Connect, async result => {
    if (result.status === 'fallback_available') return {fallback: true, notice: 'T3 Code asks for your approval.'};
    if (result.status !== 'connected') return null;
    await refresh();   // its first read fills in the counts
    return {doc: await t3Status().catch(() => result.t3)};
  });
}

function approveT3() {
  if (t3.busy) return;
  // Opened within the click: after the wait for the address a browser may block it.
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  t3.waiting = false;   // a new address replaces the last one
  return runT3('approve', t3ConnectFallback, result => {
    const url = result.status === 'authorize' ? t3AuthorizeUrl(result.authorize_url) : null;
    if (!url) return null;
    t3.waiting = true;
    const opened = tab && !tab.closed;
    if (opened) tab.location.replace(url);
    return {fallback: true, notice: 'Waiting for approval in T3 Code.', approveUrl: opened ? '' : url};
  }).finally(() => { if (!t3.waiting) tab?.close(); });
}

// Until the server has forgotten it, the approval can still connect: it stays on screen.
function cancelApproval() {
  const {fallback, approveUrl} = t3;
  return runT3('cancel', () => t3CancelFallback().catch(error => ({offline: error.status === 0})), result => {
    if (result.status !== 'cancelled') {
      return {fallback, approveUrl, notice: result.offline ? 'The map server is not running.'
        : t3Problems[result.error] || 'The approval could not be cancelled.'};
    }
    t3.waiting = false;
    return {notice: result.confirmed === false
      ? 'Sign-in cancelled; T3 Code did not confirm that temporary read access was removed.' : ''};
  });
}

function disconnectT3() {
  // Read now: the saved sign-in goes first, so later answers already say no.
  const hadAccess = !!(t3.doc?.connected || t3.waiting || t3.doc?.pending_fallback);
  const {fallback, approveUrl} = t3;
  return runT3('disconnect', t3Disconnect, result => {
    if (['app_closed', 'app_unresponsive'].includes(result.error)) {   // nothing changed
      return {fallback, approveUrl, notice: t3Problems[result.error]};
    }
    if (result.status !== 'disconnected') return null;
    t3.waiting = false;
    return {notice: result.confirmed || !hadAccess ? 'Disconnected' : 'Disconnected; T3 Code did not confirm that access was removed.'};
  });
}

/* ---------- stale lane-links ---------- */
// Owners whose explicit lane-link names no saved session. Collections are repaired only to a
// session the user picks; record overrides are listed, never written. Hidden while obfuscated.
let routesSig = null, routeHelpSig = null;
const routeReviews = new Map();   // one independent help editor and receipt per group
const routeChoice = new Map();   // group key -> session id picked in this page
let routeRefocus = null;   // {key, part} to focus after a settled Repair redraws the popover

function staleRoutes() {
  return app.ui.obfuscate || app.graph?.demo ? [] : app.graph?.stale_routes || [];
}

function routedOverrides() {
  return app.ui.obfuscate || app.graph?.demo ? [] : app.graph?.routed_overrides || [];
}

function routeSessions() {
  const spaces = new Map((app.graph?.windows || []).map(w => [w.id, w.name]));
  return labelRouteSessions((app.graph?.agents || []).filter(a => app.graph.route_targets?.[a.id])
    .map(a => ({id: a.id, digest: app.graph.route_targets[a.id], host: sourceNames[a.host || 'repoprompt'],
      label: a.name + ' · ' + (spaces.get(a.ws) || 'workspace') + (isT3(a) || isMinibrainAgent(a) ? ' · ' + hostName(a) : '')})));
}

function labelRouteSessions(sessions) {
  const bare = id => id.slice(id.indexOf(':') + 1);   // without the app in front of it
  sessions.sort((a, b) => a.label.localeCompare(b.label) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byLabel = new Map();
  for (const s of sessions) byLabel.set(s.label, [...(byLabel.get(s.label) || []), s]);
  for (const same of byLabel.values()) {
    if (same.length < 2) continue;
    const longest = Math.max(...same.map(s => bare(s.id).length));
    let n = 8;   // more only when the short IDs match too
    while (n < longest && new Set(same.map(s => bare(s.id).slice(0, n))).size < same.length) n++;
    for (const s of same) s.label += ' (' + bare(s.id).slice(0, n) + ')';
  }
  return sessions;
}

// Remember destinations only in this browser. Neither preference grants ownership or permissions.
const maintainerKey = 'agents-map.maintainer.v1';
const lastHelperKey = 'agents-map.last-route-helper.v1';
function routeHelpers() {
  if (!sentAvailable()) return [];
  const owners = new Set((app.graph.collections || []).map(c => c.owner_id).filter(Boolean));
  return labelRouteSessions((app.model?.allAgents || [])
    .filter(a => a.win.minibrain?.length && a.tab && !a.stale && !a.subagent_of && canSendAgent(a))
    .map(a => ({id: a.id, address: destination(a), tab: a.tab, owner: owners.has(a.id),
      name: a.name || 'Agent', project: a.win.name, label: `${a.name || 'Agent'} · ${a.win.name} · ${hostName(a)}`})));
}

function routeCardIds(route) {
  return [...route.items.map(it => `${it.source}/${it.id}`),
    ...route.collections.flatMap(c => c.cards.map(id => `${c.id}/${id}`))];
}

const helpScope = route => JSON.stringify([route.lane, routeCardIds(route).sort()]);

function routeQuestion(route) {
  const owner = route.lane && !/[\/\\\r\n]/.test(route.lane) ? route.lane : 'unknown';
  const ids = routeCardIds(route).filter(pair => /^[\w.-]+\/[\w.-]+$/.test(pair));
  const cards = plural(route.count, 'card', 'cards');
  return `Could you investigate the missing agent links for ${cards} in Map and suggest a fix?\nOwner: ${owner}\n${ids.join('\n')}`;
}

// Keep the directory out of the way. A name that matches no owner can
// still find a colleague in a minibrain workspace.
function helperPicker(title, helpers, choose, {clear = false, reasons = new Map(), query = null} = {}) {
  const box = el('div', 'helper-picker');
  const toggle = box.appendChild(el('button', 'helper-toggle', title));
  toggle.type = 'button';
  toggle.dataset.part = 'ask';
  const panel = box.appendChild(el('div', 'helper-panel'));
  const input = panel.appendChild(el('input'));
  input.type = 'search';
  input.autocomplete = 'off';
  input.placeholder = 'Search agents or projects';
  input.setAttribute('aria-label', input.placeholder);
  input.dataset.part = 'helper-search';
  const heading = panel.appendChild(el('div', 'helper-heading'));
  heading.setAttribute('role', 'status');
  const list = panel.appendChild(el('div', 'helper-results'));
  function draw() {
    const terms = input.value.toLowerCase().trim().split(/\s+/);
    const matches = helpers.filter(h => terms.every(t => (h.name + ' ' + h.project).toLowerCase().includes(t)));
    const suggested = !terms[0] && reasons.size;
    let rows = matches.filter(h => suggested ? reasons.has(h.id) : h.owner);
    let group = suggested ? 'Suggested' : 'Collection owners';
    if (!rows.length && terms[0]) {
      rows = matches;
      group = 'Other minibrain chats';
    }
    heading.textContent = rows.length ? group + ' · ' + rows.length : terms[0] ? 'No matches' : 'No collection owners available';
    list.replaceChildren();
    list.scrollTop = 0;
    for (const h of rows) {
      const btn = list.appendChild(el('button', 'helper-option'));
      btn.type = 'button';
      btn.dataset.part = 'helper-' + h.id;
      btn.appendChild(el('span', 'helper-initial', [...h.name][0]?.toUpperCase()));
      const label = btn.appendChild(el('span', 'helper-text'));
      label.append(el('strong', '', h.name), el('small', '', h.label.slice(h.name.length + 3)));
      if (reasons.has(h.id)) btn.appendChild(el('span', 'helper-reason', reasons.get(h.id)));
      btn.addEventListener('click', () => choose(h));
    }
    if (clear && !terms[0]) {
      const none = list.appendChild(el('button', 'helper-option', 'None'));
      none.type = 'button';
      none.addEventListener('click', () => choose(null));
    }
  }
  function show(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) draw();
  }
  input.value = query || '';
  show(query !== null);
  toggle.addEventListener('click', () => {
    show(panel.hidden);
    if (!panel.hidden) {
      input.focus({preventScroll: true});
      panel.scrollIntoView({block: 'nearest'});
    }
  });
  input.addEventListener('input', draw);
  panel.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey) return;
    if (e.key === 'Enter' && e.target === input && !e.repeat && list.childElementCount === 1 && input.value.trim()) {
      e.preventDefault();
      list.firstChild.click();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? (e.target === input ? list.firstChild : e.target.nextElementSibling)
        : e.target.previousElementSibling || input;
      next?.focus();
    }
  });
  return box;
}

function askRouteAgent(route, helpers, owners, maintainer, last, query) {
  if (!helpers.length) return el('div', 'p-sub', 'No agents available to help');
  const affected = [...route.items.map(it => it.source), ...route.collections.map(c => c.id)];
  const preferred = new Set(affected.map(id => owners.get(id)));
  const reasons = new Map();
  const rank = h => h.address === last ? 0 : h.address === maintainer ? 1 : preferred.has(h.id) ? 2 : 3;
  const sorted = [...helpers].sort((a, b) => rank(a) - rank(b));
  for (const h of sorted) {
    const why = ['Last used', 'Map maintainer', 'Owns collection'][rank(h)];
    if (why) reasons.set(h.id, why);
  }
  const row = helperPicker('Ask agent to help', sorted, choice => {
    if (!popover.contains(row)) return;
    const state = {choice, scope: helpScope(route), words: routeQuestion(route)};
    const review = reviewRouteHelp(route.key, state);
    row.replaceWith(review);
    const editor = review.querySelector('textarea');
    editor.setSelectionRange(0, 0);
    editor.focus({preventScroll: true});
    review.scrollIntoView({block: 'nearest'});
  }, {reasons, query});
  row.querySelector('button').setAttribute('aria-label', 'Ask agent to help · ' + (route.lane || route.old_target));
  return row;
}

// Live may temporarily omit the group. Drop the DOM, but keep any request
// that could still have a receipt, or the user's message if it failed.
function detachRouteReview(routeKey) {
  const state = routeReviews.get(routeKey);
  state.box = state.render = null;
  if (!state.request && !state.busy && !state.failed && !state.stopped) routeReviews.delete(routeKey);
}

holdsReload(() => staleRoutes().some(r => routeReviews.get(r.key)?.uncertain));

// Picking a recipient only opens the review. Send uses the normal chat transport with
// its own delivery key, so a pending message or an attachment in Session stays untouched.
function reviewRouteHelp(routeKey, state) {
  const key = 'route-help:' + routeKey, {choice, scope} = state;
  const box = el('div', 'route-help helper-review');
  box.appendChild(el('strong', '', 'To ' + choice.label));
  const input = box.appendChild(el('textarea'));
  input.setAttribute('aria-label', 'Message to ' + choice.name);
  input.dataset.part = 'help-message';
  input.value = state.words;
  const stopped = box.appendChild(stoppedNote());
  const status = box.appendChild(el('div', 'p-sub'));
  status.setAttribute('role', 'status');
  const actions = box.appendChild(el('div', 'helper-actions'));
  const cancel = actions.appendChild(el('button', '', 'Cancel'));
  const send = actions.appendChild(el('button', 'helper-send', 'Send'));
  cancel.type = send.type = 'button';
  cancel.dataset.part = 'help-cancel';
  send.dataset.part = 'help-send';
  state.box = box;
  routeReviews.set(routeKey, state);

  function current() {
    const route = staleRoutes().find(r => r.key === routeKey);
    if (!route || helpScope(route) !== scope) return null;
    const live = routeHelpers().find(h => h.id === choice.id);
    return live && live.address === choice.address && live.tab === choice.tab && live.label === choice.label
      ? app.model.allById.get(choice.id) : null;
  }
  function draw() {
    const agent = current(), check = canCheck(state);
    const long = agent && messageTooLong(input.value, agent.host);
    const resume = syncStopped(stopped, state, agent);
    input.readOnly = deliveryLocked(state);
    cancel.disabled = !!state.busy;
    cancel.textContent = state.uncertain ? 'Dismiss' : 'Cancel';
    send.textContent = check ? 'Check status' : resume ? 'Send & resume' : 'Send';
    send.hidden = !!state.uncertain && !check;
    send.disabled = !!state.busy || (!check && (!agent || long || !input.value.trim() || !!state.request));
    status.textContent = state.uncertain || state.busy ? state.notice : !agent ? 'Cards or recipient changed'
      : long ? 'Over 8192 bytes' : state.notice || '';
    status.hidden = !status.textContent;
  }
  state.render = draw;
  draw();
  input.addEventListener('input', () => {
    state.words = input.value;
    if (!deliveryLocked(state)) forgetOutcome(key, state);
    draw();
  });
  cancel.addEventListener('click', () => {
    if (state.busy || !popover.contains(box)) return;
    forgetOutcome(key, state);
    routeReviews.delete(routeKey);
    const block = box.closest('.route');
    routeHelpSig = null;
    renderStaleRoutes();
    block.querySelector('.helper-toggle')?.focus({preventScroll: true});
  });
  function accepted(result) {
    const request = clearAcceptedSend(key, state);
    state.busy = false;
    routeReviews.delete(routeKey);
    if (state.box?.isConnected) {
      // A late receipt must not close a different request or an assignment under review.
      if (popover.querySelector('.route-review') || staleRoutes().length > 1) {
        routeHelpSig = null;
        renderStaleRoutes();
      } else closePopover(true);
    }
    if (!request || state.obfuscated || !sentAvailable()) return;
    store('local', lastHelperKey, choice.address);
    void recordSent({id: request.id, name: request.name, target: request.to, text: request.text,
      status: sentStatus(result), context: 'Map'});
    flash(acceptedText(result, request.name, request.host), ['Open chat', () => {
      const agent = app.model?.allById.get(choice.id);
      if (agent && destination(agent) === choice.address && agent.tab === choice.tab &&
          openSession(agent.id, $('btn-stale-routes'))) return;
      flash('Agent unavailable');
    }], null, {sensitive: true});
    for (const pane of controllers('session')) if (pane.key === request.chatKey) pane.watch();
    setTimeout(refresh, 400);
  }
  send.addEventListener('click', async () => {
    if (!popover.contains(box) || state.busy || !sentAvailable()) return;
    const check = canCheck(state), agent = current(), words = input.value;
    if (!check && (!agent || state.request || !words.trim() || messageTooLong(words, agent.host))) return draw();
    state.obfuscated = false;
    pendingSends.set(key, state);
    if (check) {
      await checkDelivery(key, state, accepted, 'Delivery uncertain');
    } else {
      const warned = stoppedShown(stopped);
      Object.assign(state, {busy: true, failed: false, target: null, words});
      const ready = await freshTarget(state, () => agent, to => resolveDelivery(state, to),
        () => !state.obfuscated && !!current(), warned);
      if (ready && !state.obfuscated && current()) {
        state.request = {id: requestId(), epoch: state.target.app_epoch, target: state.target, allowResume: warned,
          name: choice.name, text: words, record: {kind: 'chat', name: choice.name, words},
          to: sentTarget(state.target, agent), host: agent.host, chatKey: composerKey(agent)};
        await submitDelivery(key, state, words, accepted);
      } else state.busy = false;
    }
    // The review owns retries and receipt checks even if its group goes off Map.
    if (pendingSends.get(key) === state) releasePending(key, state);
    if (routeReviews.get(routeKey) !== state) return;   // accepted
    state.render?.();
    if (!state.box?.isConnected && !state.obfuscated && sentAvailable()) {
      flash(state.notice || 'Request not sent', null, null, {sensitive: true});
    }
  });
  return box;
}

export function renderStaleRoutes() {
  const routes = staleRoutes(), button = $('btn-stale-routes');
  button.hidden = !routes.length;
  const count = routes.reduce((sum, route) => sum + route.count, 0);
  button.textContent = plural(count, 'card without an agent', 'cards without an agent');
  for (const key of routeReviews.keys()) if (!routes.some(r => r.key === key)) detachRouteReview(key);
  for (const key of routeChoice.keys()) if (!routes.some(r => r.key === key)) routeChoice.delete(key);
  if (popover.dataset.kind !== 'routes') return;
  if (routes.length) fillRoutesPopover();
  else closePopover(true);
}

export function openRoutes() {
  const anchor = $('btn-stale-routes');
  if (anchor.hidden) return;
  closeLightbox(false);
  hideTip();
  openPopover(anchor);
  popover.dataset.kind = 'routes';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-labelledby', 'routes-title');
  anchor.setAttribute('aria-expanded', 'true');
  routesSig = null;
  routeRefocus = null;
  fillRoutesPopover();
  (popover.querySelector('select:not(:disabled), button:not(:disabled)') || popover).focus({ preventScroll: true });
}

// Redrawn only when the groups or the sessions change, so a Live poll keeps a half-made choice.
function fillRoutesPopover() {
  const routes = staleRoutes(), sessions = routeSessions();
  const helpers = routeHelpers(), owners = new Map((app.graph.collections || []).map(c => [c.id, c.owner_id]));
  const maintainer = store('local', maintainerKey), last = store('local', lastHelperKey);
  const sig = JSON.stringify([routes, sessions]);
  const helpSig = JSON.stringify([helpers, maintainer, last, [...owners]]);
  const redraw = sig !== routesSig;
  if (!redraw && helpSig === routeHelpSig) return;
  const queries = new Map([...popover.querySelectorAll('.route .helper-panel:not([hidden]) input')]
    .map(input => [input.closest('.route').dataset.route, input.value]));
  routesSig = sig;
  routeHelpSig = helpSig;
  const active = popover.contains(document.activeElement) ? document.activeElement : null;
  // A disabled control (Repair in flight) drops focus to the page; the settled Repair says where it was.
  const wanted = active ? {key: active.closest('[data-route]')?.dataset.route, part: active.dataset.part}
    : routeRefocus && document.activeElement === document.body ? routeRefocus : null;
  routeRefocus = null;
  if (redraw) {
    const single = routes.length === 1 && routes[0].count === 1;
    const title = el('div', 'p-title', single ? 'Card without an agent' : 'Cards without an agent');
    title.id = 'routes-title';
    popover.replaceChildren(title, ...routes.map(route => routeBlock(route, sessions)));
  }
  // A helper coming or going must not interrupt a separate Assign confirmation.
  popover.querySelectorAll('.route').forEach((block, i) => {
    const key = routes[i].key, review = routeReviews.get(key);
    review?.render?.();
    const help = review?.box || (review ? reviewRouteHelp(key, review)
      : askRouteAgent(routes[i], helpers, owners, maintainer, last, queries.get(key) ?? null));
    help.classList.add('route-help');
    const old = block.querySelector('.route-help');
    if (old === help) return;
    if (old) old.replaceWith(help);
    else block.insertBefore(help, block.querySelector('.route-items'));
  });
  if (wanted && (redraw || !active?.isConnected)) {
    const same = wanted.key && wanted.part &&
      popover.querySelector('[data-route="' + CSS.escape(wanted.key) + '"] [data-part="' + wanted.part + '"]');
    // A repaired owner leaves; focus moves to the next control instead of the page.
    (same && !same.disabled ? same : popover.querySelector('select:not(:disabled), button:not(:disabled)'))?.focus({ preventScroll: true });
  }
  placePopover($('btn-stale-routes'));
}

function routeBlock(route, sessions) {
  const block = el('section', 'route');
  block.dataset.route = route.key;
  const owner = route.lane || route.old_target;
  const head = el('div', 'route-head');
  head.appendChild(el('strong', 'p-name', owner));
  block.appendChild(head);
  if (route.collections.some(c => c.cards.length)) {
    const tags = el('div', 'route-tags');
    for (const c of route.collections) tags.appendChild(el('span', 'route-tag' + (c.role === 'acknowledgment' ? ' ack' : ''), c.title));
    block.appendChild(tags);
    const row = el('div', 'route-fix'), select = el('select'), repair = el('button', '', 'Assign');
    select.dataset.part = 'session';
    select.setAttribute('aria-label', 'Agent for ' + owner);
    select.add(new Option('Choose agent…', ''));
    for (const s of sessions) select.add(new Option(s.label, s.id));
    const wanted = routeChoice.get(route.key) ?? route.suggested_id ?? '';
    select.value = sessions.some(s => s.id === wanted) ? wanted : '';
    repair.type = 'button';
    repair.dataset.part = 'repair';
    repair.disabled = !select.value;
    select.addEventListener('change', () => {
      routeChoice.set(route.key, select.value);
      repair.disabled = !select.value;
    });
    repair.addEventListener('click', () => {
      const target = sessions.find(s => s.id === select.value);
      if (!target || !route.review_digest) return;
      select.disabled = repair.disabled = true;
      const review = el('div', 'route-review');
      const before = (sourceNames[route.old_host] || sourceNames.repoprompt) + ' · ' + route.old_place;
      const after = target.host === sourceNames.repoprompt ? target.label + ' · ' + target.host : target.label;
      review.append(el('strong', '', plural(route.collections.length, 'collection', 'collections')),
        el('div', 'p-sub', before + ' → ' + after));
      const cancel = el('button', '', 'Cancel'), confirm = el('button', 'confirm', 'Confirm assignment');
      cancel.type = confirm.type = 'button';
      cancel.dataset.part = 'cancel';
      confirm.dataset.part = 'confirm-repair';
      const checks = [];
      for (const c of route.collections) {
        const label = el('label', 'p-check');
        if (route.collections.length > 1) {
          const check = label.appendChild(el('input'));
          check.type = 'checkbox';
          checks.push(check);
          check.addEventListener('change', () => { confirm.disabled = !checks.every(input => input.checked); });
        }
        label.append(c.title + ' · ' + c.id);
        review.appendChild(label);
      }
      confirm.disabled = checks.length > 0;
      cancel.addEventListener('click', () => {
        review.remove();
        select.disabled = repair.disabled = false;
        repair.focus();
      });
      confirm.addEventListener('click', () => {
        if (!review.isConnected || !checks.every(input => input.checked) || app.ui.obfuscate || app.graph?.demo) return;
        review.remove();
        void submitRepair(target);
      });
      review.append(cancel, confirm);
      row.after(review);
      placePopover($('btn-stale-routes'));
      cancel.focus();
    });
    async function submitRepair(target) {
      const turn = popoverTurn;
      repair.textContent = 'Assigning…';
      try {
        await repairRoute(route, target, !!app.ui.recent);
        routeChoice.delete(route.key);
        flash('Agent assigned');
      } catch (err) {
        flash(err.status === 409 ? 'Assignment changed. Choose again.' : 'Could not assign agent. ' + err.message);
        if (turn === popoverTurn) {
          select.disabled = false;
          repair.disabled = !select.value;
          repair.textContent = 'Assign';
        }
      }
      routesSig = null;
      if (turn === popoverTurn) routeRefocus = {key: route.key, part: 'repair'};
      refresh();
    }
    row.append(select, repair);
    block.appendChild(row);
  }
  if (route.items.length) {
    const list = el('ul', 'route-items');
    for (const it of route.items) {
      const li = el('li');
      const routed = it.routed_to && app.model?.allById.get(it.routed_to);
      const detail = it.source_title + ' · ' + it.id + (routed ? ' → ' + routed.name + ' · ' + routed.win.name : '');
      li.append(el('span', 'p-name', it.title), el('span', 'p-sub', detail));
      list.appendChild(li);
    }
    block.appendChild(list);
    if (!route.items.some(it => it.routed_to)) return block;
    const copy = el('button', 'route-copy', 'Copy IDs');
    copy.type = 'button';
    copy.dataset.part = 'copy';
    copy.addEventListener('click', async () => {
      if (app.ui.obfuscate) return;
      flash(await copyText(route.items.map(it => it.source + '/' + it.id).join('\n')) ? 'IDs copied' : 'IDs not copied');
    });
    block.appendChild(copy);
  }
  return block;
}

export function openSaves() {
  const anchor = $('btn-saves');
  openPopover(anchor);
  popover.dataset.kind = 'saves';
  popover.focus({preventScroll: true});
  function fit() {
    popover.style.left = clamp(anchor.getBoundingClientRect().left, 8, window.innerWidth - popover.offsetWidth - 8) + 'px';
  }
  fit();
  popover.appendChild(el('div', 'p-title', 'Saved arrangements'));
  const turn = popoverTurn;
  listSaves().then(function (saves) {
    if (turn !== popoverTurn) return;
    if (!saves.length) popover.appendChild(el('div', 'p-empty', 'No saved arrangements'));
    saves.forEach(function (s, i) {
      const row = el('div', 'p-row'), restore = el('button', '', 'Restore'), del = el('button', '', 'Delete');
      restore.type = 'button'; del.type = 'button';
      const label = app.ui.obfuscate ? 'Save ' + (i + 1) : s.name;
      row.appendChild(el('span', 'p-name', label));
      const date = stamp(s.t), summary = [plural(s.windows, 'window', 'windows')];
      if (label !== date) summary.unshift(date);
      if (!app.ui.obfuscate && s.chats) summary.push(plural(s.chats, 'chat', 'chats'));
      if (!app.ui.obfuscate && s.decorations) summary.push(plural(s.decorations, 'decoration', 'decorations'));
      row.appendChild(el('span', 'p-sub', summary.join(' · ')));
      row.appendChild(restore); row.appendChild(del);
      restore.addEventListener('click', function () {
        if (!canEdit() || app.unsaved) return;
        closePopover();
        restoreNamedSave(s.id, s.name);
      });
      del.addEventListener('click', function () {
        if (del.textContent === 'Delete') { del.textContent = 'Really delete?'; fit(); return; }
        deleteSave(s.id).then(openSaves, function (err) { flash('Not deleted: ' + err.message); });
      });
      popover.appendChild(row);
    });
    fit();
  }, function (err) {
    if (turn !== popoverTurn) return;
    popover.appendChild(el('div', 'p-empty', 'Could not load: ' + err.message));
    fit();
  });
}

// A form or a menu that is open, a step of T3 Code's sign-in, and an agent picked for stale links, which stays when they are closed.
holdsReload(() => !popover.hidden || !!snoozePicker || !!t3.busy || t3.waiting || routeChoice.size > 0);

export function initLegend() {
  $('lg-warn').textContent = WARN + '% or more';
  $('lg-crit').textContent = CRIT + '% or more';
  setInterval(() => {
    renderAge();
    // Unchanged Live polls leave the open panels in place.
    for (const panel of [tip, stage]) {
      if (!panel.hidden) panel.querySelectorAll('.reason-chip [data-due-at]').forEach(syncDueCountdown);
    }
  }, 15000);
}
