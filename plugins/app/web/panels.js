// Everything around the map: the bar (stats, status, history, saves), the tooltip,
// the filter, the table, the group index and the legend's notes.

import { app, currentLayout, groupOf, topLevelIds, visible } from './state.js';
import { $, el, ago, byName, clamp, cleanName, fmtTokens, formatSnoozeUntil, plural, store, svg, uiScale } from './util.js';
import { groupByPrefix, openMembers } from './layout.js';
import { cliOrder, duration, groupName, layoutName, minibrainVersions, stateText, subgroupName, wakingLanes } from './model.js';
import { addSave, changeFolders, deleteSave, listFolders, listSaves, receiptSend, repairRoute, resolveSend, submitSend } from './server.js';
import { CRIT, WARN, centerOn, fit, fitWindow, frames, subframes, viewportScope, agentLink, chatIcon, zoomWinIds } from './render.js';
import { activeBacklogCount, activeNowCount, backlogIcon, bellIcon, infoIcon, formatCalendarDay, formatRecordDay, formatTimeHHMM, hasHighPriorityBacklog, setSnooze, topUserItems } from './attention.js';
import { canEdit, changeLayout, changeReply, changed, createBoxView, flash, rebuild, refresh, restoreNamedSave, retry, revealFolder, setBoxHidden, setHover, setPin, zoomOutAll, zoomToGroup, zoomToSubgroup } from './actions.js';
import { openRoadmapDrawer } from './drawer.js';
import { attachSent, loadSentForAgent, onSentChange, recordSent, screenshotMark } from './sent.js';
import { clearScreenshot, keepScreenshotFor, screenshotControl, screenshotScope } from './screenshot.js';
import {
  clearAllFocusEphemeral, closeFocusStage, configureFocus, dropRevisedScreenshots, focusReturnTarget, holdingFocusStage,
  isFocusStageOpen, isFocusStageViewWide, openFocusStage, renderFocusStage, syncBarHeight,
} from './focus.js';

const sentAvailable = () => !!app.graph && !app.graph.demo && !app.ui.obfuscate;
export const refreshSentAvailability = attachSent($('btn-sent'), sentAvailable);

const STALE_MINUTES = 15;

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
const composerDrafts = new Map();
const cardModes = new Map(), cardChoices = new Map(), cardHashes = new Map();
const lightbox = $('task-lightbox');
let lightboxTrigger = null;
const staleImageUrls = new Set();

function refreshTaskImage(url) {
  if (staleImageUrls.has(url)) return false;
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

function openLightbox(url, name, trigger) {
  if (app.ui.obfuscate || lightbox.open) return;
  lightboxTrigger = trigger;
  $('task-lightbox-name').textContent = name;
  $('task-lightbox-image').src = url;
  lightbox.hidden = false;
  lightbox.showModal();
}

export function closeLightbox(restoreFocus = true) {
  if (!lightbox.open) return false;
  const trigger = lightboxTrigger;
  lightboxTrigger = null;
  lightbox.close();
  lightbox.hidden = true;
  $('task-lightbox-image').removeAttribute('src');
  $('task-lightbox-name').textContent = '';
  if (restoreFocus && trigger?.isConnected) trigger.focus({preventScroll: true});
  if (!restoreFocus && document.activeElement === trigger) trigger.blur();
  if (restoreFocus) setTimeout(() => { if (popRefreshDeferred) fillTierPopover(); }, 0);
  return true;
}

lightbox.addEventListener('click', e => {
  if (e.target === lightbox || e.target === $('task-lightbox-close')) closeLightbox();
});
lightbox.addEventListener('cancel', e => { e.preventDefault(); closeLightbox(); });

// The last message sent from the Subagents list, shown as a one-line receipt in its row:
// {agentId, agentName, href, text}.
let sentReceipt = null;
let miniChat = null;
onSentChange(sessionId => {
  if (miniChat && !tip.hidden && (!sessionId || sessionId.toLowerCase() === miniChat.agentId.toLowerCase())) {
    miniChat.refreshThread(true);
  }
});

function clearObfuscatedAcks() {
  if (!app.ui.obfuscate) return;
  closeLightbox(false);
  clearAllFocusEphemeral();
  cardChoices.clear();
  cardModes.clear();
  composerDrafts.clear();
  for (const [k, s] of pendingSends) {
    clearScreenshot(s);
    if (s.marking) s.notice = '';
    if (s.request || s.busy) {
      // Keep delivery tracking, but never restore this draft after names are shown again.
      s.draft = '';
      s.obfuscated = true;
    } else if (!s.marking) pendingSends.delete(k);
  }
  clearSentReceipt();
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
  for (const btn of document.querySelectorAll('#popover .copy-ref')) {
    if (btn.dataset.ackKey === key || btn.dataset.tierControl === 'copy:' + key) {
      setCopyState(btn, copiedRefs.has(key));
    }
  }
}

const taskStaleNotice = 'Task changed; review before sending';
const sendNotices = new Map([
  [taskStaleNotice, ['task_stale']],
  ['Waiting for approval in RepoPrompt', ['protected_prompt', 'provider_review', 'needs_approval']],
  ['Session changed', ['target_changed']],
  ['Session not open in RepoPrompt', ['closed_or_missing', 'target_unavailable', 'target_not_resident',
    'workspace_not_active', 'ambiguous_target', 'epoch_mismatch']],
  ['Window tools disabled in RepoPrompt', ['window_tools_disabled']],
  ['Session busy', ['busy', 'not_sendable', 'ledger_full']],
  ['RepoPrompt unavailable', ['app_unavailable', 'connection_denied', 'unauthorized']],
].flatMap(([notice, codes]) => codes.map(code => [code, notice])));
const pendingSends = new Map();
let composer = null;

// A direct message can move between the Subagents list and Mini Chat while the
// request is in flight. Only the currently mounted editor renders its result.
function composerKey(agent) { return JSON.stringify([agent.ws, agent.id]); }

function attachDeliveryView(state, render) {
  state.render = render;
  return () => { if (state.render === render) state.render = null; };
}

function clearAcceptedSend(key, state) {
  const request = state.request;
  pendingSends.delete(key);
  composerDrafts.delete(key);
  Object.assign(state, {request: null, target: null, failed: false, uncertain: false, notice: '', draft: ''});
  clearScreenshot(state);
  return request;
}

// Text drafts live in composerDrafts, but a staged screenshot lives only in its state: keep that state.
function releasePending(key, state) {
  if (!state.screenshot && !state.screenshotPending) pendingSends.delete(key);
}

// An open composer can hold an older snapshot of its agent than the graph does.
function liveAgent(agent) { return app.model?.allById.get(agent.id) || agent; }

// A cached target serves only the workspace, session and tab it was resolved for.
function targetFits(state, agent) {
  const target = state.target;
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  return !!target && state.targetScope === screenshotScope(agent) && same(target.session_id, agent.id) &&
    same(target.workspace_id, agent.ws) && (!agent.tab || same(target.tab_id, agent.tab));
}

// Before a submit: reuse a target that still fits, else resolve once more for where the agent is now.
async function freshTarget(state, agent, resolve, active) {
  if (targetFits(state, agent())) return true;
  state.target = null;
  if (state.resolving) await state.resolving;
  if (targetFits(state, agent())) return true;
  state.target = null;
  if (!active()) return false;
  await resolve(agent());
  if (targetFits(state, agent())) return true;
  if (state.target && active()) failDelivery(state, {reason: {code: 'target_changed'}});
  state.target = null;
  return false;
}

// The agent can move to another tab while a send is in flight; its image stays behind.
function dropMovedScreenshot(state, agentId) {
  const live = app.model?.allById.get(agentId);
  if (live && !state.request) keepScreenshotFor(state, screenshotScope(live));
}

// Staging an image is an edit: it clears an error notice and keeps the draft's state.
function stageScreenshot(key, state, scope) {
  if (state.failed && !state.busy && !state.request) {
    state.failed = false;
    state.notice = '';
  }
  state.screenshotScope = scope;
  pendingSends.set(key, state);
}

function sendEnabled(agent) {
  return !!(app.model && app.graph?.can_send && !app.graph.demo && !app.ui.obfuscate && agent?.id && agent.ws && !agent.brain);
}

// agentLink returns a URL, with its ids, even while names are masked.
function unmaskedLink(a) { return app.ui.obfuscate ? null : agentLink(a); }

export function closeComposer(restoreFocus = true) {
  if (!composer) return false;
  const {form, trigger} = composer;
  composer.detach();
  composer = null;
  form.remove();
  trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) trigger.focus({preventScroll: true});
  if (tipTarget && !tip.hidden) {
    placeTip(tipTarget);
    if (tipRefreshDeferred) setTimeout(() => { if (!composer && tipRefreshDeferred) refreshTip(); }, 0);
  }
  return true;
}

function requestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

function sendButton(agent, container) {
  if (!sendEnabled(agent)) return null;
  const trigger = el('button', 'message-agent');
  trigger.type = 'button';
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', 'Message ' + agent.name);
  const icon = svg('svg', {width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true'});
  icon.appendChild(svg('path', {d: 'M2 2h8v6H5l-3 2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.25, 'stroke-linejoin': 'round'}));
  trigger.appendChild(icon);
  trigger.addEventListener('click', () => {
    const open = composer?.trigger === trigger;
    closeComposer(false);
    if (!open && sendEnabled(agent)) openComposer(agent, container, trigger);
  });
  return trigger;
}

function clearSentReceipt() {
  if (!sentReceipt) return;
  sentReceipt = null;
  tip.querySelector('.sent-receipt')?.remove();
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

function sentReceiptEl(receipt) {
  const box = el('div', 'sent-receipt');
  box.appendChild(el('span', 'sent-receipt-text', receipt.text));
  box.setAttribute('role', 'status');
  if (receipt.href) {
    const controls = el('span', 'item-controls');
    const open = openRef(receipt.href, receipt.agentName);
    open.classList.add('sent-receipt-open');
    open.dataset.tierControl = 'receipt-open';
    controls.appendChild(open);
    box.appendChild(controls);
  }
  return box;
}

function failDelivery(state, result) {
  state.notice = sendNotices.get(result?.reason?.code) || sendNotices.get(result?.status) ||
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

async function resolveDelivery(state, agent) {
  const lookup = {session_id: agent.id, workspace_id: agent.ws};
  if (agent.tab) lookup.tab_id = agent.tab;
  state.notice = 'Checking...';
  state.failed = false;
  state.render?.();
  try {
    const result = await resolveSend(lookup);
    if (result?.target) {
      state.target = result.target;
      state.targetScope = screenshotScope(agent);
      state.notice = '';
    }
    else failDelivery(state, result);
  } catch (error) {
    failDelivery(state, {status: error?.status === 0 || error?.data?.error === 'direct send unavailable'
      ? 'app_unavailable' : 'refused'});
  }
}

function resetDelivery(key, state, result) {
  state.uncertain = false;
  state.request = null;
  if (!state.keepFailed || app.ui.obfuscate || state.obfuscated) releasePending(key, state);
  failDelivery(state, result);
}

async function submitDelivery(key, state, text, accept, itemKey, screenshot = null) {
  pendingSends.set(key, state);
  state.notice = 'Sending...';
  state.render?.();
  let result;
  try { result = await submitSend(state.request.id, state.request.target, text, state.request.task, screenshot); }
  catch (error) {
    if (error.status === 409 && error.data?.code === 'task_stale') {
      result = {accepted: false, reason: {code: 'task_stale'}};
      cardChoices.delete(itemKey);
      flash(taskStaleNotice);
      const active = document.activeElement;
      if (active?.matches('.card-note-in') && active.dataset.tierControl === 'note:' + itemKey) {
        active.closest('.fs-card')?.focus({preventScroll: true});
      }
      refresh();
    } else result = refusedSubmit(error, screenshot);
  }
  if (result?.accepted === true) { await accept(result); return; }
  state.busy = false;
  if (!result || result.reason?.acceptance_unknown === true) {
    state.uncertain = true;
    state.notice = 'Delivery uncertain';
  } else resetDelivery(key, state, result);
  state.render?.();
}

async function checkDelivery(key, state, accept, uncertainNotice) {
  if (state.busy || !state.uncertain || !state.request) return;
  state.busy = true;
  state.notice = 'Checking...';
  state.render?.();
  let result;
  try { result = await receiptSend(state.request.id, state.request.epoch); }
  catch { /* A failed lookup does not settle delivery. */ }
  if (result?.accepted === true) { await accept(result); return; }
  state.busy = false;
  if (result?.accepted === false && result.reason?.acceptance_unknown === false) {
    resetDelivery(key, state, result);
  } else if (result?.reason?.code === 'in_progress') state.notice = 'Still delivering...';
  else state.notice = !result || ['epoch_mismatch', 'receipt_unavailable'].includes(result.reason?.code)
    ? uncertainNotice : 'Delivery uncertain';
  state.render?.();
}

function openComposer(agent, container, trigger) {
  clearSentReceipt();
  const key = composerKey(agent);
  const state = pendingSends.get(key) || {draft: composerDrafts.get(key) || ''};
  const form = el('form', 'send-composer');
  const label = el('label', 'send-label', 'To ' + agent.name);
  const input = el('textarea');
  input.rows = 2;
  input.value = state.draft;
  label.appendChild(input);
  const controls = el('div', 'item-controls send-actions');
  const send = el('button', '', 'Send');
  const check = el('button', '', 'Check status');
  check.type = 'button';
  const cancel = el('button', 'send-cancel', 'Cancel');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    composerDrafts.delete(key);
    if (!state.request && !state.busy) {
      clearScreenshot(state);
      pendingSends.delete(key);
    }
    closeComposer();
  });
  const open = el('a', '', 'Open ' + agent.name);
  const openHref = agentLink(agent);
  if (openHref) open.href = openHref;
  const notice = el('span', 'send-notice');
  notice.setAttribute('role', 'status');
  controls.append(send, check, cancel, open, notice);
  if (!state.busy && !state.request) keepScreenshotFor(state, screenshotScope(agent));
  const attachment = screenshotControl(input, state, {
    enabled: () => sendEnabled(agent), locked: () => !!(state.busy || state.request),
    change: () => { if (sendEnabled(agent)) render(); },
    onPaste: () => stageScreenshot(key, state, screenshotScope(liveAgent(agent))),
  });
  form.append(label, attachment.box, controls);
  const current = {form, trigger, agentId: agent.id, detach: attachDeliveryView(state, render)};
  composer = current;
  trigger.setAttribute('aria-expanded', 'true');
  container.appendChild(form);

  function render({resetDraft = false} = {}) {
    if (resetDraft) input.value = '';
    const tooLong = new TextEncoder().encode(input.value).length > 8192;
    const busy = !!state.busy;
    input.readOnly = busy || !!state.request;
    send.hidden = !!state.uncertain;
    send.disabled = busy || !!state.request || tooLong || !!state.screenshotPending ||
      (!input.value.trim() && !state.screenshot);
    attachment.draw();
    check.hidden = !state.uncertain;
    check.disabled = busy;
    cancel.disabled = busy;
    open.hidden = !openHref || (!state.failed && !state.uncertain);
    notice.textContent = tooLong ? 'Over 8192 bytes' : state.notice || '';
    if (composer === current && tipTarget) placeTip(tipTarget);
  }

  async function accept(result) {
    const request = clearAcceptedSend(key, state);
    if (request && sentAvailable()) {
      void recordSent({id: request.id, name: request.name, target: request.target, text: request.text,
        status: result.status, context: request.context, subject: request.subject, attached: request.attached});
    }
    state.busy = false;
    state.render?.({resetDraft: true});
    const text = (result.status === 'queued' ? 'Queued for ' : 'Sent to ') + agent.name;
    const href = agentLink(agent);
    let receipt = null;
    if (composer?.trigger === state.trigger) {
      closeComposer();
      if (!app.ui.obfuscate) receipt = sentReceipt = {agentId: agent.id, agentName: agent.name, href, text};
    }
    if (!app.ui.obfuscate) {
      flash(text, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    }
    if (receipt && !tip.hidden) {
      refreshTip();
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) {
        tip.querySelector('.sent-receipt a')?.focus({preventScroll: true});
      }
    }
    setTimeout(refresh, 400);
  }
  state.trigger = trigger;

  input.addEventListener('input', () => {
    state.obfuscated = false;
    state.draft = input.value;
    if (input.value) composerDrafts.set(key, input.value);
    else composerDrafts.delete(key);
    if (state.failed && !state.busy && !state.request) {
      state.failed = false;
      state.notice = '';
      releasePending(key, state);
    }
    render();
  });
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (state.uncertain) return;
    form.requestSubmit();
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const text = input.value, image = state.screenshot;
    if (!sendEnabled(agent) || state.busy || state.request || state.screenshotPending || (!text.trim() && !image) ||
        new TextEncoder().encode(text).length > 8192) return;
    state.obfuscated = false;
    state.busy = true;
    state.draft = text;
    pendingSends.set(key, state);
    state.render?.();
    const ready = await freshTarget(state, () => liveAgent(agent), a => resolveDelivery(state, a),
      () => sendEnabled(agent) && !state.obfuscated);
    dropMovedScreenshot(state, agent.id);
    if (!ready || state.obfuscated || !sendEnabled(agent) || state.screenshot !== image) {
      state.busy = false;
      if (!state.failed && !state.obfuscated && sendEnabled(agent)) {
        state.failed = true;
        if (!state.notice) state.notice = 'Could not send';
      }
      if (!state.failed || app.ui.obfuscate || state.obfuscated) releasePending(key, state);
      state.render?.();
      return;
    }
    state.request = {id: requestId(), epoch: state.target.app_epoch, target: state.target,
      name: agent.name, text, subject: '', context: 'Agents Map', attached: !!image};
    await submitDelivery(key, state, text, accept, undefined, image?.base64);
    dropMovedScreenshot(state, agent.id);
  });
  check.addEventListener('click', () => {
    if (sendEnabled(agent)) checkDelivery(key, state, accept, 'Delivery uncertain; check RepoPrompt')
      .then(() => dropMovedScreenshot(state, agent.id));
  });
  if (!state.request && !state.busy && !state.resolving && !state.failed) {
    state.resolving = resolveDelivery(state, agent).finally(() => { state.resolving = null; state.render?.(); });
  }
  render();
  input.focus();
}

function names(list, pick, hiddenCount) {
  const shown = list.slice(0, 6).map(function (l) { return pick(l).name; }).join(', ');
  const more = list.length > 6 ? ', +' + (list.length - 6) + ' more' : '';
  const hid = hiddenCount ? ' (+' + hiddenCount + ' not shown)' : '';
  return list.length ? list.length + ': ' + shown + more + hid : (hiddenCount ? 'none drawn' + hid : 'none');
}

function snoozeBadge(it) {
  const text = 'snoozed until ' + formatSnoozeUntil(it.snoozedUntil);
  const btn = el('button', 'snooze-badge', text);
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Unsnooze, ' + text);
  btn.dataset.tierControl = 'snooze:' + ackItemKey(it);
  btn.addEventListener('click', () => applySnooze(it, null));
  return btn;
}

const localDate = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()]
  .map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-');

// The 1 day / 1 week / Custom choices, inline in the card's slot.
function openSnoozePicker(trigger, it, slot) {
  const picker = el('div', 'snooze-picker');
  picker.id = 'snooze-picker-' + (++snoozePickerSeq);
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', 'Snooze');
  const presets = el('div', 'snooze-presets');
  const preset = (value, label) => {
    const b = presets.appendChild(el('button', '', label));
    b.type = 'button';
    b.dataset.snoozePreset = value;
    if (value !== 'custom') b.addEventListener('click', () => applySnooze(it, value));
    return b;
  };
  preset('day', '1 day');
  preset('week', '1 week');
  const custom = preset('custom', 'Custom');
  custom.setAttribute('aria-expanded', 'false');

  const form = el('form', 'snooze-custom');
  form.hidden = true;
  form.noValidate = true;
  const now = new Date(), tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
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
    if (!apply.disabled && !applySnooze(it, customUntil())) sync();
  });
  custom.addEventListener('click', () => {
    form.hidden = !form.hidden;
    custom.setAttribute('aria-expanded', String(!form.hidden));
    if (!form.hidden) {
      sync();
      date.focus({preventScroll: true});
    }
  });

  picker.append(presets, form);
  slot.replaceChildren(picker);
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-controls', picker.id);
  snoozePicker = {trigger, picker};
}

// True when an open, visible picker was closed (so Escape stops there).
export function closeSnoozePicker(restoreFocus = true) {
  if (!snoozePicker) return false;
  const {trigger, picker} = snoozePicker;
  const shown = picker.isConnected && !picker.closest('[hidden]');
  snoozePicker = null;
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

// A click anywhere but a picker or a Snooze button closes the open picker. Click, not pointerdown:
// a scroll gesture leaves it open, and nothing moves under the pointer before the click lands.
document.addEventListener('click', e => {
  if (snoozePicker && !(e.target instanceof Element && e.target.closest('.snooze-picker, .snooze-btn'))) {
    closeSnoozePicker(false);
  }
}, true);

// value as for setSnooze; null unsnoozes. False when the time is no longer in the future.
function applySnooze(it, value) {
  if (!canEdit() || !setSnooze(it, value)) return false;
  // Focus goes back to the card's Snooze control, which the redraw keeps under the same key.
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

function askedNote(it, key) {
  const note = el('div', 'asked-note');
  const summary = it.reply.summary.replace(/^Asked: /, '');
  note.appendChild(el('span', '', app.ui.obfuscate ? 'Asked' : 'Asked · ' + summary));
  if (!app.ui.obfuscate) note.appendChild(replyTime(it.reply));
  const dismiss = el('button', '', '×');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', 'Dismiss question');
  dismiss.dataset.tierControl = 'dismiss-question:' + key;
  dismiss.disabled = !canEdit();
  dismiss.addEventListener('click', async () => {
    dismiss.disabled = true;
    const {failed} = await changeReply({source: it.source, id: it.id, hash: it.content_hash, undo: true, if_kind: 'ask'}, {silent: true});
    if (failed) flash('Could not dismiss question');
    dismiss.disabled = !canEdit();
  });
  note.appendChild(dismiss);
  return note;
}

function syncCardRevision(it, key, delivery) {
  if (delivery?.busy || delivery?.request || delivery?.marking) return;
  if (cardHashes.has(key) && cardHashes.get(key) !== it.content_hash) {
    cardChoices.delete(key);
    const saved = cardModes.get(key);
    if (saved === 'none' && (it.actions?.length > 0)) {
      cardModes.set(key, 'ask');
    } else {
      const keepMode = saved === 'ask' ||
        (saved === 'none' && (it.choices?.length > 0) && !(it.actions?.length > 0));
      if (!keepMode) cardModes.delete(key);
    }
  }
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
  if (mode === 'chat' && sendEnabled(agent)) return 'chat';
  if (mode === 'subagents' && agent.subagents.length) return 'subagents';
  return 'details';
}

// Chat, Subagents and Details switch what the card shows. The tier buttons beside them carry the
// map pills' counts and leave the card for Focus Stage, scoped to this agent.
function tipTabs(agentObj, activeMode, current = null) {
  const {topNow, topLater} = topUserItems(agentObj.nowItems, agentObj.laterItems);
  const canChat = sendEnabled(agentObj), subs = agentObj.subagents.length, jumps = [];
  // Urgency rises to the right: FYI, Backlog, then Now.
  if (agentObj.ackItems.length) jumps.push({tier: 'fyi', label: 'FYI', count: agentObj.ackItems.length});
  const backlog = activeBacklogCount(topNow, topLater);
  if (backlog || topLater.length || agentObj.comingItems.length || agentObj.teamItems.length) {
    jumps.push({tier: 'backlog', label: 'Backlog', count: backlog, high: hasHighPriorityBacklog(topLater)});
  }
  if (topNow.length) jumps.push({tier: 'now', label: 'Now', count: activeNowCount(topNow)});
  if (!canChat && !subs && !jumps.length) return null;
  const signature = JSON.stringify([activeMode, canChat, subs, jumps]);
  if (current?.dataset.signature === signature) return current;

  const bar = el('div', 'tip-tabs');
  bar.dataset.signature = signature;
  const tabs = bar.appendChild(el('div', 'tip-tab-list'));
  tabs.setAttribute('role', 'tablist');
  function addTab(mode, label, {icon = null, count = null} = {}) {
    const btn = el('button', 'tip-tab t-' + mode);
    btn.type = 'button';
    btn.dataset.tipTab = mode;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(activeMode === mode));
    btn.classList.toggle('active', activeMode === mode);
    if (icon) btn.appendChild(icon());
    btn.append(label);
    if (count != null) {
      btn.setAttribute('aria-label', label + ' (' + count + ')');
      btn.append(' ', el('span', 'tip-tab-n', '(' + count + ')'));
    }
    btn.addEventListener('click', () => {
      if (activeMode === mode) return;
      const restoreFocus = mode !== 'chat' && document.activeElement === btn;
      keptId = agentObj.id;
      showTip({kind: 'agent', id: agentObj.id, mode});
      if (restoreFocus) tip.querySelector('[data-tip-tab="' + mode + '"]')?.focus({preventScroll: true});
    });
    tabs.appendChild(btn);
  }
  if (canChat) addTab('chat', 'Chat', {icon: chatIcon});
  if (subs) addTab('subagents', 'Subagents', {count: subs});
  addTab('details', 'Details');

  if (jumps.length) {
    const sep = bar.appendChild(el('span', 'tip-tabs-sep'));
    sep.setAttribute('aria-hidden', 'true');
    const icons = {fyi: infoIcon, backlog: backlogIcon, now: bellIcon};
    for (const {tier, label, count, high} of jumps) {
      const btn = el('button', 'tip-tab t-tier t-' + tier + (tier === 'now' && count > 0 ? ' alert' : '') + (high ? ' prio-high' : ''));
      btn.type = 'button';
      btn.dataset.tipJump = tier;
      btn.title = label;
      btn.setAttribute('aria-haspopup', 'dialog');
      btn.setAttribute('aria-label', label + ' (' + count + ')' + (high ? ', high priority' : ''));
      btn.append(icons[tier](), el('span', 'tip-tab-n', String(count)));
      btn.addEventListener('click', () => openFocusStage(tier, {agentId: agentObj.id}));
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

function formatChatTime(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const hhmm = formatTimeHHMM(ms / 1000);
  const pad2 = n => String(n).padStart(2, '0');
  const iso = `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const day = formatRecordDay(iso);
  return day === 'Today' ? hhmm : day + ' · ' + hhmm;
}

function buildChatTimeline(sentEntries, replyTimestamps, runState) {
  const replies = Array.isArray(replyTimestamps) ? replyTimestamps : [];
  const items = [];
  if (sentEntries.length) {
    let lastUsed = -Infinity;
    for (let i = 0; i < sentEntries.length; i++) {
      const entry = sentEntries[i];
      items.push({ type: 'out', entry });
      const sentSec = Math.floor(entry.at / 1000);
      const nextSec = i + 1 < sentEntries.length ? Math.floor(sentEntries[i + 1].at / 1000) : Infinity;
      let latest = null;
      for (const r of replies) {
        if (r > lastUsed && r >= sentSec && r < nextSec) latest = r;
      }
      if (latest != null) {
        lastUsed = latest;
        items.push({ type: 'in', at: latest * 1000 });
      }
    }
  } else if (replies.length) {
    items.push({ type: 'in', at: replies[replies.length - 1] * 1000 });
  }
  if (runState === 'running') items.push({ type: 'typing' });
  return items;
}

function renderMiniChat(agent) {
  tipVolatile.clear();
  miniChat?.detach?.();
  tip.textContent = '';
  tip.classList.add('mini-chat');
  let cur = agent;
  const key = composerKey(agent);
  const state = pendingSends.get(key) || { draft: composerDrafts.get(key) || '' };

  const head = el('div', 't-head');
  const nameWrap = el('div', 't-name mini-chat-title');
  nameWrap.id = 'tip-name';
  const stateDot = el('span', 'chat-state-dot');
  stateDot.setAttribute('aria-hidden', 'true');
  const nameSpan = el('span', '', agent.name);
  nameWrap.append(stateDot, nameSpan);
  head.appendChild(nameWrap);
  const openBtn = el('a', 't-open', 'Open ↗');
  openBtn.draggable = false;
  head.appendChild(openBtn);
  tip.appendChild(head);

  let subEl = agentSubEl(agent);
  tip.appendChild(subEl);

  let tabs = null;

  const waitBanner = el('div', 'mini-chat-wait');
  const waitText = el('span', 'mini-chat-wait-text');
  const waitOpen = el('a', 'mini-chat-wait-open', 'Open ↗');
  waitOpen.draggable = false;
  waitBanner.append(waitText, waitOpen);
  waitBanner.hidden = true;
  tip.appendChild(waitBanner);

  const body = el('div', 'mini-chat-body');
  body.setAttribute('role', 'log');
  body.setAttribute('aria-live', 'polite');
  body.setAttribute('aria-label', 'Sent messages');
  tip.appendChild(body);

  const form = el('form', 'mini-chat-foot');
  const inputRow = el('div', 'mini-chat-input-row');
  const input = el('textarea');
  input.rows = 1;
  input.value = state.draft || '';
  const sendBtn = el('button', 'mini-chat-send', 'Send');
  sendBtn.type = 'submit';
  inputRow.append(input, sendBtn);

  const statusRow = el('div', 'mini-chat-status');
  const notice = el('span', 'send-notice');
  notice.setAttribute('role', 'status');
  const checkBtn = el('button', 'mini-chat-check', 'Check status');
  checkBtn.type = 'button';
  const failOpen = el('a', 'mini-chat-open');
  failOpen.draggable = false;
  statusRow.append(notice, checkBtn, failOpen);
  const attachment = screenshotControl(input, state, {
    enabled: () => sendEnabled(cur), locked: () => !!(state.busy || state.request),
    change: () => {
      if (!sendEnabled(cur)) return;
      renderControls();
      placeIfLive();
    },
    onPaste: () => stageScreenshot(key, state, screenshotScope(liveAgent(cur))),
  });
  form.append(attachment.box, inputRow, statusRow);
  tip.appendChild(form);

  let generation = 0, lastSignature = '';
  function syncView({resetDraft = false} = {}) {
    if (miniChat !== current || tip.hidden) return;
    if (resetDraft) { input.value = ''; autosize(); }
    renderControls();
    if (resetDraft) {
      void refreshThread(true);
      input.focus({ preventScroll: true });
    }
  }
  const current = { agentId: agent.id, form, input, sync, refreshThread, detach: attachDeliveryView(state, syncView) };
  miniChat = current;

  function placeIfLive() {
    if (miniChat === current && !tip.hidden && tipTarget) placeTip(tipTarget);
  }

  function autosize() {
    const before = input.style.height;
    input.style.height = 'auto';
    const next = Math.min(input.scrollHeight, 96) + 'px';
    input.style.height = next;
    if (before && before !== next) placeIfLive();
  }

  function applyAgentHeader(a) {
    cur = a;
    if (!state.request) keepScreenshotFor(state, screenshotScope(a));
    if (!state.request && !state.busy && !targetFits(state, a)) state.target = null;
    nameSpan.textContent = a.name;
    stateDot.className = 'chat-state-dot ' + (a.run || 'idle');
    const href = agentLink(a);
    openBtn.hidden = !href;
    if (href) openBtn.href = href;
    const nextSub = agentSubEl(a);
    subEl.replaceWith(nextSub);
    subEl = nextSub;
    const nextTabs = tipTabs(a, 'chat', tabs);
    if (nextTabs !== tabs && tipPointerId !== null && !(app.ui.obfuscate && !tipObfuscated)) {
      tipRefreshDeferred = true;
    } else if (nextTabs !== tabs) {
      const focusedTab = focusedTipTab();
      if (nextTabs) {
        if (tabs) tabs.replaceWith(nextTabs);
        else subEl.after(nextTabs);
        if (focusedTab) focusTipTab(focusedTab);
      } else tabs?.remove();
      tabs = nextTabs;
    }
    tip.classList.toggle('has-tabs', !!tabs);
    const waiting = a.run === 'waiting';
    waitBanner.hidden = !waiting;
    if (waiting) {
      const msg = stateText(a);
      waitText.textContent = msg ? msg[0].toUpperCase() + msg.slice(1) : 'Waiting in RepoPrompt';
      waitOpen.hidden = !href;
      if (href) waitOpen.href = href;
    }
    input.placeholder = 'Message ' + a.name + '…';
    input.setAttribute('aria-label', 'Message ' + a.name);
    failOpen.textContent = 'Open ' + a.name + ' ↗';
    if (href) failOpen.href = href;
  }

  function renderControls() {
    const tooLong = new TextEncoder().encode(input.value).length > 8192;
    const busy = !!state.busy;
    const href = agentLink(cur);
    const wasHidden = statusRow.hidden;
    input.readOnly = busy || !!state.request;
    sendBtn.hidden = !!state.uncertain;
    sendBtn.disabled = busy || !!state.request || tooLong || !!state.screenshotPending ||
      (!input.value.trim() && !state.screenshot);
    attachment.draw();
    checkBtn.hidden = !state.uncertain;
    checkBtn.disabled = busy;
    failOpen.hidden = !href || (!state.failed && !state.uncertain);
    notice.textContent = tooLong ? 'Over 8192 bytes' : state.notice || '';
    statusRow.hidden = !notice.textContent && checkBtn.hidden && failOpen.hidden;
    if (wasHidden !== statusRow.hidden) placeIfLive();
  }

  async function resolve(silent = false, agent = cur) {
    if (!silent) {
      state.notice = 'Checking...';
      state.failed = false;
      state.render?.();
    }
    const lookup = { session_id: agent.id, workspace_id: agent.ws };
    if (agent.tab) lookup.tab_id = agent.tab;
    try {
      const result = await resolveSend(lookup);
      if (result?.target) {
        state.target = result.target;
        state.targetScope = screenshotScope(agent);
        if (!silent) { state.notice = ''; state.failed = false; }
      } else if (!silent) {
        failDelivery(state, result);
      }
    } catch (error) {
      if (!silent) {
        if (error?.status === 0 || error?.data?.error === 'direct send unavailable') failDelivery(state, { status: 'app_unavailable' });
        else failDelivery(state, { reason: { code: 'refused' } });
      }
    }
  }

  async function accept(result) {
    // Clear pending state synchronously before awaiting storage so concurrent clicks cannot re-enter.
    const request = clearAcceptedSend(key, state);
    try {
      if (request && sentAvailable()) {
        await recordSent({
          id: request.id, name: request.name, target: request.target,
          text: request.text, status: result.status, context: request.context,
          at: request.at, attached: request.attached,
        });
      }
    } finally {
      state.busy = false;
    }
    state.render?.({resetDraft: true});
    setTimeout(refresh, 400);
  }

  async function refreshThread(scrollToBottom = false) {
    const turn = ++generation;
    const entries = await loadSentForAgent(cur.id);
    if (turn !== generation || miniChat !== current || tip.hidden || !sendEnabled(cur)) return;
    const timeline = buildChatTimeline(entries, cur.replies, cur.run);
    const href = agentLink(cur);
    const sig = JSON.stringify([href, cur.run, timeline.map(item =>
      item.type === 'out' ? ['o', item.entry.id, item.entry.at, item.entry.status, item.entry.subject || '', item.entry.attached === true]
        : item.type === 'in' ? ['i', item.at] : ['t'])]);
    if (sig === lastSignature) {
      if (scrollToBottom) body.scrollTop = body.scrollHeight;
      return;
    }
    const nearBottom = scrollToBottom || !lastSignature || (body.scrollHeight - body.scrollTop - body.clientHeight < 28);
    lastSignature = sig;
    body.textContent = '';
    if (!timeline.length) {
      body.appendChild(el('p', 'chat-empty', 'Nothing sent yet.'));
    } else {
      for (const item of timeline) {
        const group = el('div', 'chat-msg ' + (item.type === 'out' ? 'out' : 'in'));
        if (item.type === 'out') {
          const entry = item.entry;
          const bubble = el(href ? 'a' : 'div', 'chat-bubble out');
          if (href) { bubble.href = href; bubble.draggable = false; }
          const ctx = entry.context && entry.context !== 'Agents Map'
            ? entry.context.replace(/^Agents Map\s*·\s*/, '') : '';
          const label = entry.subject ? 'Re: ' + entry.subject : ctx;
          if (label) bubble.appendChild(el('span', 'chat-ctx', label));
          const text = el('span', 'chat-text', entry.text);
          if (entry.attached === true) {
            text.prepend(screenshotMark(), ' ');
            if (!entry.text) text.append('Screenshot');
          }
          bubble.appendChild(text);
          group.appendChild(bubble);
          const meta = [formatChatTime(entry.at), entry.status === 'queued' ? 'Queued' : 'Sent'].filter(Boolean).join(' · ');
          group.appendChild(el('div', 'chat-meta', meta));
        } else {
          const typing = item.type === 'typing';
          const bubble = el(href ? 'a' : 'div', 'chat-bubble in-redacted' + (typing ? ' typing' : ''));
          if (href) {
            bubble.href = href;
            bubble.draggable = false;
            bubble.setAttribute('aria-label', typing ? 'Running in RepoPrompt' : 'Open reply in RepoPrompt');
          }
          const dots = el('span', 'chat-dots');
          dots.setAttribute('aria-hidden', 'true');
          dots.append(el('i'), el('i'), el('i'));
          bubble.append(dots, el('span', 'chat-jump', '↗'));
          group.appendChild(bubble);
          group.appendChild(el('div', 'chat-meta', typing ? 'Running' : formatChatTime(item.at)));
        }
        body.appendChild(group);
      }
    }
    placeIfLive();
    if (nearBottom) body.scrollTop = body.scrollHeight;
  }

  function sync(nextAgent) {
    applyAgentHeader(nextAgent);
    autosize();
    renderControls();
    void refreshThread(false);
  }

  input.addEventListener('input', () => {
    state.obfuscated = false;
    state.draft = input.value;
    if (input.value) composerDrafts.set(key, input.value);
    else composerDrafts.delete(key);
    if (state.failed) {
      state.failed = false;
      state.notice = '';
      if (!state.request && !state.busy) releasePending(key, state);
    }
    autosize();
    renderControls();
  });
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    // A held Enter that opened this chat from the search results must not send its saved draft.
    if (e.repeat || state.uncertain) return;
    form.requestSubmit();
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const words = input.value, image = state.screenshot;
    if (!sendEnabled(cur) || state.busy || state.request || state.screenshotPending || (!words.trim() && !image) ||
        new TextEncoder().encode(words).length > 8192) return;
    state.obfuscated = false;
    state.busy = true;
    state.render?.();
    const ready = await freshTarget(state, () => liveAgent(cur), a => resolve(false, a),
      () => miniChat === current && sendEnabled(cur));
    dropMovedScreenshot(state, cur.id);
    if (miniChat !== current || !ready || !sendEnabled(cur) || state.screenshot !== image) {
      state.busy = false;
      state.render?.();
      return;
    }
    state.request = {
      id: requestId(), epoch: state.target.app_epoch, target: state.target,
      name: cur.name, text: words, context: 'Agents Map', at: Date.now(), attached: !!image,
    };
    state.draft = words;
    pendingSends.set(key, state);
    state.notice = 'Sending...';
    state.render?.();
    let result;
    try { result = await submitSend(state.request.id, state.request.target, words, null, image?.base64); }
    catch (error) { result = refusedSubmit(error, image); }
    if (result?.accepted === true) { await accept(result); return; }
    state.busy = false;
    if (!result || result.reason?.acceptance_unknown === true) {
      state.uncertain = true;
      state.notice = 'Delivery uncertain';
    } else {
      state.request = null;
      failDelivery(state, result);
      dropMovedScreenshot(state, cur.id);
      if (state.render || app.ui.obfuscate || state.obfuscated) releasePending(key, state);
    }
    state.render?.();
  });
  checkBtn.addEventListener('click', async () => {
    if (state.busy || !state.uncertain || !state.request || !sendEnabled(cur)) return;
    state.busy = true;
    state.notice = 'Checking...';
    state.render?.();
    let result;
    try { result = await receiptSend(state.request.id, state.request.epoch); }
    catch { /* A failed lookup does not settle delivery. */ }
    if (result?.accepted === true) { await accept(result); return; }
    state.busy = false;
    if (result?.accepted === false && result.reason?.acceptance_unknown === false) {
      state.uncertain = false;
      state.request = null;
      failDelivery(state, result);
      dropMovedScreenshot(state, cur.id);
      if (state.render || app.ui.obfuscate || state.obfuscated) releasePending(key, state);
    } else if (result?.reason?.code === 'in_progress') {
      state.notice = 'Still delivering...';
    } else {
      state.notice = !result || ['epoch_mismatch', 'receipt_unavailable'].includes(result.reason?.code)
        ? 'Delivery uncertain; check RepoPrompt' : 'Delivery uncertain';
    }
    state.render?.();
  });

  applyAgentHeader(agent);
  renderControls();
  if (!state.request && !state.target) state.resolving = resolve(true).finally(() => { state.resolving = null; });
  void refreshThread(true);
  requestAnimationFrame(() => {
    if (miniChat !== current || tip.hidden) return;
    autosize();
    input.focus({ preventScroll: true });
  });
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
    const chat = sendButton(a, row);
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
    if (!app.ui.obfuscate && sentReceipt?.agentId === a.id) row.appendChild(sentReceiptEl(sentReceipt));
    list.appendChild(row);
  }
  tip.appendChild(list);
}

function tipRows(title, sub, rows, cls, roadmaps = null, laneHref = null, agentObj = null, mode = 'details') {
  tipVolatile.clear();
  miniChat?.detach?.();
  miniChat = null;
  tip.classList.remove('mini-chat');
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
  if (tipTarget.mode === 'chat') {
    if (miniChat?.agentId === a.id && tip.contains(miniChat.form)) miniChat.sync(a);
    return;
  }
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
    if (mode === 'chat') {
      renderMiniChat(a);
      return;
    }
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
    if (a.linked) {
      rows.push(['Oversees', names(a.out, function (l) { return l.dst; }, a.out_hidden)]);
      rows.push(['Overseen by', names(a.inn, function (l) { return l.src; }, a.in_hidden)]);
    } else rows.push(['Links', 'no oversight links']);
    const creator = a.lane_of && tipAgent(a.lane_of);
    if (creator) rows.push(['Created by', creator.name]);
    if (a.subagentParent) rows.push(['Subagent of', a.subagentParent.name]);
    if (a.pinned) rows.push(['Pinned', 'yes, in the sidebar']);
    if (a.wakeText) {
      const w = a.wake, chosen = wakingLanes(a);
      rows.push(['Wakes on', w.all ? 'updates from every lane'
        : chosen.length ? 'updates from ' + chosen.map(function (l) { return l.dst.name; }).join(', ') : 'no lane updates (auto-wake off)']);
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
  tipRows(title, sub, [
    ['Agents', linked + ' linked' + (unlinked ? ', ' + unlinked + ' without links' : '')],
    ['Links out', String(out)], ['Links in', String(inn)], ['Links inside', String(within)]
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
    return a && a.win && a.win.fg ? a.win.fg.getBoundingClientRect() : null;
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

  // When a large window leaves no full-size side, keep the chat or list usable beside its anchor chip.
  if (target.kind === 'agent' && (target.mode === 'chat' || target.mode === 'subagents')) {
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
  if (target.kind === 'agent' && target.mode === 'chat' && sameTarget && miniChat?.agentId === target.id && tip.contains(miniChat.form)) {
    // Keep the focused Mini Chat textarea intact during live refreshes.
    miniChat.sync(agent);
    placeTip(target);
    return;
  }
  if (composer) {
    // Do not detach a focused textarea during live refresh.
    if (sameTarget && app.graph?.can_send && !app.ui.obfuscate &&
        (target.mode !== 'subagents' || app.model.allById.get(composer.agentId)?.subagentParent === agent)) {
      if (target.mode === 'subagents') tipRefreshDeferred = true;
      placeTip(target); return;
    }
    closeComposer(false);
  }
  const scrollTop = sameTarget ? tip.scrollTop : 0;
  const snapshot = sameTarget ? captureTipView() : null;
  // Reset only the replacement list. A pending refresh must not move an open editor.
  if (snapshot && target.query !== tipTarget.query) snapshot.subScroll = 0;
  if (!sameTarget) {
    closeSearchResults();
    tipPointerId = null;
    tipRefreshDeferred = false;
    sentReceipt = null;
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
  closeComposer(false);
  miniChat?.detach?.();
  miniChat = null;
  tip.classList.remove('mini-chat', 'has-tabs');
  sentReceipt = null;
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

// What the bar count filters to: every agent it counts. "N attention · M running" -> 'active' (both kinds),
// "N attention" -> 'attention', "M running" -> 'running'. It reads the same on-screen agents the count shows (renderBarTiers).
export function activeQuery() {
  const agents = scopeReady ? scopeAgents : app.model?.agents || [];   // before the first count, the whole map
  const needs = agents.some(a => a.needs), running = agents.some(a => a.run === 'running');
  return needs && running ? 'active' : needs ? 'attention' : 'running';
}

// The button's own filters: a click sets one or clears whichever is on, and it counts as pressed while one is.
export function isActiveQuery(q) { return q === 'attention' || q === 'running' || q === 'active'; }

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
  const matches = a => terms.every(t => a.hay.includes(t) || a.win.hay.includes(t));
  let hits = 0, winHits = 0;
  m.agents.forEach(function (a) {
    // All terms must match the same session (or its window), never two different children.
    for (const child of a.compactedSubagents) child.match = !active || matches(child);
    a.match = !active || matches(a) || a.compactedSubagents.some(child => child.match);
    a.el.classList.toggle('nomatch', !a.match);
    if (a.match && shown.has(a)) hits++;
  });
  for (const w of m.wins) {
    w.titleMatch = active && terms.every(t => w.hay.includes(t));
    w.match = !active || w.titleMatch || w.agents.some(a => a.match);
    for (const node of [w.bg, w.fg]) {
      node.classList.toggle('nomatch', active && !w.match);
      node.classList.toggle('filter-hit', w.titleMatch);
    }
    if (w.titleMatch && (!only || only.has(w.id))) winHits++;
  }
  const labelHit = f => active && terms.every(t => (f.sg ? subgroupName(f.sg) : groupName(f.g)).toLowerCase().includes(t));
  // A group whose subgroup matches keeps full strength around it, like a group whose window matches.
  const subHit = new Set(subframes.filter(labelHit).map(f => f.g.id));
  for (const f of [...frames, ...subframes]) {
    const hit = labelHit(f);
    f.el.classList.toggle('nomatch', active && !(hit || f.members.some(w => w.match) || (!f.sg && subHit.has(f.g.id))));
    f.el.classList.toggle('filter-hit', hit);
  }
  m.links.forEach(function (l) { l.path.classList.toggle('nomatch', !(l.src.match && l.dst.match)); });
  $('world').classList.toggle('filtering', terms.length > 0);
  $('btn-active').setAttribute('aria-pressed', String(isActiveQuery(q)));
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

function resultRow(a, index) {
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
    chat.setAttribute('aria-label', 'Chat with ' + a.name);
    chat.append(chatIcon(), 'Chat');
    actions.appendChild(chat);
  }
  if (href) {
    const open = el('a', 'sr-open', 'Open ↗');
    open.href = href;
    open.draggable = false;
    open.setAttribute('aria-label', 'Open ' + a.name + ' in RepoPrompt');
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
  const signature = JSON.stringify(found.map(a => [a.id, a.name, a.win.name, a.abbr, a.cliClass, a.run, a.state, a.closed,
    a.subagentCompacted && a.subagentParent.name, sendEnabled(a), unmaskedLink(a)]));
  searchResults.hidden = false;
  search.setAttribute('aria-expanded', 'true');
  const redrawn = signature !== resultSignature;
  if (redrawn) {
    resultSignature = signature;
    const top = searchResults.scrollTop;
    searchResults.replaceChildren(...found.map(resultRow));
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

function openResult(id, mode) {
  closeSearchResults();
  const a = tipAgent(id);
  if (!a) return;
  keptId = id;
  showTip({kind: 'agent', id, mode});
  if (mode === 'chat') miniChat?.input.focus({preventScroll: true});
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
    if (a) openResult(a.id, sendEnabled(a) ? 'chat' : 'details');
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
  openResult(row.dataset.id, e.target.closest('.sr-chat') ? 'chat' : 'details');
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
  const m = app.model, rows = tableRows();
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
    tr.appendChild(el('td', '', a.brain ? '' : a.model + (a.effort ? ' · ' + a.effort : '')));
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
  if (app.model && app.ui.autofit) fit(false, false);
}

/* ---------- bar: stats, status, history, snapshot age ---------- */
let lastStatus;
export function renderStatus() {
  refreshSentAvailability();
  const s = $('status');
  let text = null, action = null;
  const flashed = app.flash?.sensitive && app.ui.obfuscate ? null : app.flash;
  if (app.unsaved) { text = 'Not saved: ' + app.unsaved.reason; action = ['Retry', retry]; }
  else if (flashed) ({text, action} = flashed);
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
  const age = $('age'), m = app.model;
  if (!m) {   // Before the first load, show only refresh errors.
    age.textContent = app.ui.refreshError ? 'Refresh failed: ' + app.ui.refreshError : '';
    age.classList.toggle('failed', !!app.ui.refreshError);
    age.classList.remove('stale');
    placeAge(age);
    return;
  }
  const mins = (Date.now() / 1000 - m.generated) / 60;
  const at = new Date(m.generated * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const failed = app.ui.refreshError;
  const stale = !failed && mins > STALE_MINUTES;
  age.classList.toggle('failed', !!failed);
  age.classList.toggle('stale', stale);
  if (failed) {
    age.textContent = 'Refresh failed: ' + failed + ' · showing ' + at;
  } else if (stale) {
    age.textContent = 'Snapshot ' + at + ' · ' + ago(m.generated);
  } else {
    age.textContent = '';
  }
  age.title = !failed && mins > STALE_MINUTES ? 'Old snapshot' : '';
  placeAge(age);
}

// The View panel's switches mirror the state they control.
export function renderView() {
  $('opt-obfuscate').checked = app.ui.obfuscate;
  $('opt-links').checked = app.ui.links;
  $('opt-counts').checked = app.ui.counts;
  $('opt-wake').checked = app.ui.wake;
  $('opt-recent').checked = app.ui.recent;
  $('opt-autopack').checked = !!app.ui.autopack;
  $('opt-autofit').checked = !!app.ui.autofit;
  $('opt-live').checked = app.ui.live;
  $('opt-transition').value = app.ui.transition || 'none';
  $('opt-dark').checked = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
}

// The Live capsule's first pill: agents on screen needing Attention, and those at work.
function renderActiveCount(agents) {
  const running = agents.filter(a => a.run === 'running').length;
  const needing = agents.filter(a => a.needs).length;
  const active = $('btn-active');
  active.hidden = !running && !needing;
  active.textContent = [needing ? needing + ' attention' : '', running ? running + ' running' : ''].filter(Boolean).join(' · ');
  active.classList.toggle('waiting', needing > 0);
}

export function renderPanels() {
  clearObfuscatedAcks();
  $('sample-data').hidden = !app.graph?.demo;
  const watch = app.graph?.watch;   // absent in the demo, which watches no folders
  $('btn-folders').hidden = !watch;
  $('first-run').hidden = !watch || watch.repoprompt || watch.folders > 0 || app.graph.windows.length > 0;   // nothing to draw yet: offer the first folder
  const m = app.model;
  if (!m) { renderAge(); return; }

  renderBarTiers();
  renderStaleRoutes();

  renderCliLegend(m.agents);
  const notes = [];   // only what is wrong now; the counts of hidden agents are in the table's data, not the footer
  if (!m.appRunning) notes.push('run states (RepoPrompt CE is not running)');
  m.warnings.forEach(function (w) { notes.push(String(w).replace(/\.$/, '')); });
  $('notes').textContent = notes.length ? notes.join('; ') + '.' : '';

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
  $('lg-clis').replaceChildren(...clis.map(a => {
    const item = el('span', 'item');
    item.append(el('span', 'sw ' + a.cliClass), a.cliName + ' (' + a.abbr + ')');
    return item;
  }));
  $('lg-clis-sep').hidden = !clis.length;
}

/* ---------- group index ---------- */
function indexItem(cls, name, count, target, onClick, needs = false) {
  const b = el('button', 'i-item ' + cls);
  b.type = 'button';
  b.appendChild(el('span', 'i-name', name));
  if (needs) {
    const mark = el('span', 'i-need', '◆');
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', 'Attention');
    b.appendChild(mark);
  }
  if (count != null) b.appendChild(el('span', typeof count === 'number' ? 'i-n count' : 'i-n', String(count)));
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
  body.appendChild(indexItem('all', 'Whole map', m.wins.length, null, () => zoomOutAll()));
  const layout = currentLayout();
  const shown = (kind, id) => visible(layout, id, kind === 'group' ? id : null);
  function box(kind, id, name, count, wins, fitBox) {
    const off = !shown(kind, id), closed = !wins.length;
    const target = off || closed ? null : {kind, id};
    const row = indexItem(kind + (off ? ' i-hidden' : closed ? ' gone' : ''), name, count, target,
      () => off ? setBoxHidden(kind, id, false) : !closed && fitBox(),
      off && wins.some(w => w.agents.some(a => a.needs)));
    if (off) row.appendChild(el('span', 'i-n', 'hidden'));
    row.dataset.id = id;
    body.appendChild(row);
  }
  const groups = app.arr.groups.slice().sort(byName);
  if (groups.length) body.appendChild(el('div', 'i-head', 'Groups'));
  for (const g of groups) {
    const wins = g.members.map(id => m.allWinById.get(id)).filter(Boolean);
    box('group', g.id, groupName(g), wins.length || (shown('group', g.id) ? 'closed' : null), wins, () => zoomToGroup(g.id));
    if (!shown('group', g.id)) continue;
    for (const sg of g.subgroups || []) {
      const count = openMembers(sg).filter(w => !w.closed && app.arr.windows[w.id]).length;
      if (!count) continue;
      const row = indexItem('subgroup', subgroupName(sg), count, {kind: 'subgroup', gid: g.id, id: sg.id},
        () => zoomToSubgroup(g.id, sg.id));
      row.dataset.id = sg.id;
      body.appendChild(row);
    }
  }
  const loose = m.allWins.filter(w => !groupOf(w.id) && (!w.closed || app.arr.windows[w.id])).sort(byName);
  if (loose.length) body.appendChild(el('div', 'i-head', groups.length ? 'Ungrouped' : 'Windows'));
  for (const w of loose) box('window', w.id, w.title, w.agents.length, [w], () => { zoomOutAll(false); fitWindow(w, true); });
  $('btn-group-prefix').hidden = loose.filter(w => shown('window', w.id)).length < 2;
}

export function groupByName() {
  if (!canEdit()) return;
  const {names, seeds} = groupByPrefix();
  if (!names.length) { flash('Nothing to group'); return; }
  changed('Grouped by name', true, seeds);
}

/* ---------- popover: Focus Stage (Backlog, FYI, Now, Activity), Save, Saves and Layouts ---------- */
const popover = $('popover');
let popoverTurn = 0;   // answers that arrive for an earlier opening are ignored
const tierButtons = { fyi: $('bar-fyi'), backlog: $('bar-backlog'), now: $('bar-now') };   // in visual order
const isTierPopoverKind = kind => !!(tierButtons[kind] || kind === 'activity');
let scopeLater = [], scopeAck = [], scopeNow = [], scopeAgents = [], scopeReady = false;

configureFocus({
  openLightbox,
  refreshTaskImage,
  copyText,
  setCopyState,
  copiedRefs,
  updateCopyControls,
  sendEnabled,
  sentAvailable,
  resolveDelivery,
  submitDelivery,
  checkDelivery,
  clearAcceptedSend,
  requestId,
  pendingSends,
  releasePending,
  stageScreenshot,
  composerDrafts,
  cardChoices,
  cardModes,
  cardHashes,
  syncCardRevision,
  openSnoozePicker,
  closeSnoozePicker,
  snoozeBadge,
  getSnoozePicker: () => snoozePicker,
  prepareFocusStage,
  closePopover,
  refreshFocusStage: () => fillTierPopover(),
  getPopoverTurn: () => popoverTurn,
  tierButtons,
  tierFocusTarget,
  agentInView: tipAgent,
  getScopes: () => ({scopeNow, scopeLater, scopeAck}),
  syncSeenAcks,
  syncDueCountdown,
  dueChip,
  ackSourceLink,
  taskLink,
  openRef,
  replyTime,
  askedNote,
});

tip.addEventListener('pointerdown', e => {
  if (e.button === 0 && tipPointerId === null) tipPointerId = e.pointerId;
});
popover.addEventListener('pointerdown', e => {
  if (e.button === 0 && popPointerId === null && isTierPopoverKind(popover.dataset.kind)) popPointerId = e.pointerId;
});
popover.addEventListener('focusout', e => {
  if (!e.target.matches('.card-note-in, .rc-pin-in, .fs-followup-in')) return;
  setTimeout(() => { if (popRefreshDeferred) fillTierPopover(); }, 0);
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
  });
}

function tierFocusTarget(kind = popover.dataset.kind) {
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
    const owner = it.agentId || '';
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
    names.add(w.sourceName.toLowerCase());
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
  const inScope = it => it.agentId ? agentIds.has(it.agentId) : !scoped ||
    (app.ui.obfuscate ? matching.get(it.source)?.has(it.id) : names.has((it.lane || '').toLowerCase()));
  scopeAgents = m.agents.filter(a => agentIds.has(a.id));
  scopeReady = true;
  renderActiveCount(scopeAgents);
  scopeAck = m.attention.allAck.filter(inScope);
  const {topNow, topLater} = topBarItems(m.attention.allNow.filter(inScope), m.attention.allLater.filter(inScope));
  scopeNow = topNow;
  scopeLater = topLater;
  const {backlog, fyi, now} = tierButtons;
  const focusedPill = document.activeElement;
  const activeNow = activeNowCount(scopeNow), backlogHigh = hasHighPriorityBacklog(scopeLater);
  const activeBacklog = activeBacklogCount(scopeNow, scopeLater);
  renderTierPill(backlog, backlogIcon, activeBacklog, backlogHigh ? 'backlog, high priority' : 'backlog');
  renderTierPill(fyi, infoIcon, scopeAck.length, 'FYI');
  renderTierPill(now, bellIcon, activeNow, 'now');
  syncUnseenBar();
  now.classList.toggle('alert', activeNow > 0);
  backlog.classList.toggle('prio-high', backlogHigh);
  backlog.hidden = !scopeLater.length && !activeBacklog;
  fyi.hidden = !scopeAck.length;
  now.hidden = !scopeNow.length;
  $('bar-tiers').hidden = backlog.hidden && fyi.hidden && now.hidden;
  $('bar-live').hidden = $('btn-active').hidden && $('bar-tiers').hidden;
  if (isTierPopoverKind(popover.dataset.kind)) fillTierPopover();
  if (Object.values(tierButtons).includes(focusedPill) && focusedPill.hidden && !popover.contains(document.activeElement)) {
    returnFocus(tierFocusTarget());
  }
}


function syncUnseenBar() {
  tierButtons.fyi.classList.toggle('unseen', scopeAck.some(it => !it.ackSeen));
}

// The FYIs of these agents were just seen in Focus Stage: calm their map pills and the bar in place.
function syncSeenAcks(agents) {
  for (const a of agents) a.el?.querySelector('.ack-pill')?.classList.remove('unseen');
  syncUnseenBar();
  renderActiveCount(scopeAgents);
}

export function closePopover(restoreFocus = false) {
  if (popover.contains(lightboxTrigger)) closeLightbox(false);
  const returnTo = restoreFocus && isFocusStageOpen() ? focusReturnTarget() : null;
  closeFocusStage();
  popPointerId = null;
  popRefreshDeferred = false;
  const kind = popover.dataset.kind;
  popoverTurn++;
  popover.hidden = true;
  closeSnoozePicker(false);
  popover.textContent = '';
  popover.classList.remove('reordering');
  delete popover.dataset.kind;
  popover.removeAttribute('role');
  popover.removeAttribute('aria-labelledby');
  $('btn-layouts').setAttribute('aria-expanded', 'false');
  $('btn-stale-routes').setAttribute('aria-expanded', 'false');
  for (const button of Object.values(tierButtons)) button.setAttribute('aria-expanded', 'false');
  if (restoreFocus && kind === 'layouts') $('btn-layouts').focus();
  if (restoreFocus && kind === 'routes') returnFocus($('btn-stale-routes').hidden ? search : $('btn-stale-routes'));
  returnFocus(returnTo);
}

// Below its button: centred under a Live capsule pill (the capsule sits mid-bar), else left-aligned.
let popoverAnchor = null;
function placePopover(anchor) {
  syncBarHeight();
  popoverAnchor = anchor;
  const rect = anchor.getBoundingClientRect(), width = popover.offsetWidth;
  const want = anchor.closest('#bar-live') ? rect.left + rect.width / 2 - width / 2 : rect.left;
  popover.style.left = clamp(want, 8, window.innerWidth - width - 8) + 'px';
  popover.style.top = (rect.bottom + 6) + 'px';
}

// Text-size and viewport changes can move the open panels.
export function replacePopover() {
  syncBarHeight();
  if (!popover.hidden && !isFocusStageOpen() && popoverAnchor?.isConnected && !popoverAnchor.hidden) placePopover(popoverAnchor);
  if (!tip.hidden && tipTarget) placeTip(tipTarget);
  placeSearchResults();
}

function openPopover(anchor) {
  closeSearchResults();
  closePopover();
  popover.hidden = false;
  placePopover(anchor);
}

function fillTierPopover() {
  const revised = dropRevisedScreenshots();
  if (!(app.ui.obfuscate && !popObfuscated) && (popPointerId !== null || (!revised && holdingFocusStage())) && isFocusStageOpen()) {
    popRefreshDeferred = true;
    return;
  }
  popRefreshDeferred = false;
  closeSnoozePicker(false);   // the card it belongs to is redrawn
  popObfuscated = !!app.ui.obfuscate;
  renderFocusStage();
}

// Leaves nothing else open behind Focus Stage, which reuses the popover.
function prepareFocusStage() {
  closeSearchResults();
  closeLightbox(false);
  hideTip();
  if (!isFocusStageOpen()) closePopover(false);
  popPointerId = null;
  popRefreshDeferred = false;
  closeSnoozePicker(false);
  popObfuscated = !!app.ui.obfuscate;
}

// The bar pills always mean the whole active Map view: pressing the one on screen closes it,
// and pressing one over an agent's own list widens it.
export function openTierPopover(kind, anchor) {
  syncBarHeight();
  if (isFocusStageViewWide(kind)) closePopover(true);
  else if (!anchor?.hidden) openFocusStage(kind);
}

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
      if (name) run(op, {...fields, name});
    });
    popover.appendChild(form);
    input.focus();
    input.select();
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
      row.appendChild(button('Rename', () => nameForm('rename', app.ui.obfuscate ? '' : layout.name, {layout_id: layout.id})));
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
  const zoomed = app.ui.zoom && !app.ui.zoom.baseSolo && app.arr.groups.find(g => g.id === app.ui.zoom.groupId);
  if (zoomed) tools.appendChild(button('Save "' + groupName(zoomed) + '" as view', () => createBoxView(zoomed.name, zoomed.id), 'p-quick'));
  tools.appendChild(button('New', () => {
    const {winIds} = viewportScope();
    const captured = [...new Set([...winIds].map(id => groupOf(id)?.id || id))];
    if (!captured.length) captured.push(...topLevelIds().filter(id => visible(current, id)));
    const group = captured.length === 1 && !app.ui.obfuscate && app.arr.groups.find(g => g.id === captured[0]);
    nameForm('create', group ? group.name : '', {source_id: current.id, include: captured});
  }));
  popover.appendChild(tools);
  const moved = focusGrip && popover.querySelector('.p-row[data-layout="' + focusGrip + '"] .p-grip');
  (moved || selected)?.focus();
}

function stamp(seconds) {
  return new Date(seconds * 1000).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function openSaveForm() {
  openPopover($('btn-save'));
  popover.appendChild(el('div', 'p-title', 'Save arrangement'));
  const form = el('form'), input = el('input'), ok = el('button', '', 'Save');
  input.type = 'text'; input.maxLength = 80; input.value = stamp(Date.now() / 1000); input.setAttribute('aria-label', 'Name of the save');
  ok.type = 'submit';
  form.appendChild(input); form.appendChild(ok);
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    const name = cleanName(input.value);
    if (!name) { input.focus(); return; }
    addSave(name).then(function () { closePopover(); flash('Saved "' + name + '"'); },
      function (err) { flash('Not saved: ' + err.message); });
  });
  popover.appendChild(form);
  input.focus(); input.select();
}

/* ---------- watched folders ---------- */
// Each watched folder with the brains found in it, and the controls to add, rescan and remove.
// A change reloads the map: brains appear and disappear with their folders.
export function openFolders(anchor = $('btn-folders'), { choose = false } = {}) {
  openPopover(anchor);
  popover.dataset.kind = 'folders';
  const turn = popoverTurn, hide = app.ui.obfuscate;
  const status = el('div', 'p-status');
  status.setAttribute('role', 'status');

  function run(op, body, waiting = '') {
    status.textContent = waiting;
    return changeFolders(op, body).then(function (doc) {
      refresh();
      if (turn !== popoverTurn) return;
      status.textContent = '';
      if (!doc.cancelled) draw(doc);
    }, function (err) { if (turn === popoverTurn) status.textContent = 'Not changed: ' + err.message; });
  }

  function draw(doc) {
    if (turn !== popoverTurn) return;
    popover.replaceChildren(el('div', 'p-title', 'Watched folders'));
    if (doc.notes?.length) popover.appendChild(el('div', 'p-status', hide ? 'Some watched folders could not be read fully.' : doc.notes.join(' ')));
    if (!doc.folders.length && !doc.notes?.length) popover.appendChild(el('div', 'p-empty', document.getElementById('bar-brand')   // a brand profile is active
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
      popover.appendChild(row);
      const names = f.brains.map(b => b.name + (b.version ? ' ' + b.version : '')).join(', ');
      popover.appendChild(el('div', 'p-found', hide ? plural(f.brains.length, 'brain', 'brains')
        : f.note || (f.brains.length ? plural(f.brains.length, 'brain', 'brains') + ': ' + names : 'No brains found yet')));
    });
    const form = el('form'), input = el('input'), add = el('button', '', 'Add');
    input.type = 'text'; input.maxLength = 1024; input.placeholder = 'Paste a folder path'; input.setAttribute('aria-label', 'Folder path');
    input.spellcheck = false;
    add.type = 'submit';
    form.appendChild(input); form.appendChild(add);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (input.value.trim()) run('add', { path: input.value.trim() });
      else input.focus();
    });
    if (!hide) popover.appendChild(form);
    if (doc.choose) {
      const pick = el('button', 'p-choose', 'Choose folder…');
      pick.type = 'button';
      pick.addEventListener('click', startChooser);
      popover.appendChild(pick);
    }
    popover.appendChild(status);
    placePopover(anchor);
    if (!hide) input.focus({ preventScroll: true });
  }

  function startChooser() { run('choose', {}, 'Choose a folder in the window that opened'); }

  listFolders().then(function (doc) {
    draw(doc);
    if (choose && doc.choose && turn === popoverTurn) startChooser();
  }, function (err) {
    if (turn !== popoverTurn) return;
    popover.replaceChildren(el('div', 'p-title', 'Watched folders'), el('div', 'p-empty', 'Could not load: ' + err.message));
  });
}

/* ---------- stale lane-links ---------- */
// Owners whose explicit lane-link names no saved session. Collections are repaired only to a
// session the user picks; record overrides are listed, never written. Hidden while obfuscated.
let routesSig = null;
const routeChoice = new Map();   // group key -> session id picked in this page
let routeRefocus = null;   // {key, part} to focus after a settled Repair redraws the popover

function staleRoutes() {
  return app.ui.obfuscate || app.graph?.demo ? [] : app.graph?.stale_routes || [];
}

function routeSessions() {
  const spaces = new Map((app.graph?.windows || []).map(w => [w.id, w.name]));
  const sessions = (app.graph?.agents || []).filter(a => !a.closed && !a.brain && a.ws && a.tab)
    .map(a => ({id: a.id, label: a.name + ' · ' + (spaces.get(a.ws) || 'workspace')}))
    .sort((a, b) => a.label.localeCompare(b.label) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const byLabel = new Map();
  for (const s of sessions) byLabel.set(s.label, [...(byLabel.get(s.label) || []), s]);
  for (const same of byLabel.values()) {
    if (same.length < 2) continue;
    const longest = Math.max(...same.map(s => s.id.length));
    let n = 8;   // more only when the short IDs match too
    while (n < longest && new Set(same.map(s => s.id.slice(0, n))).size < same.length) n++;
    for (const s of same) s.label += ' (' + s.id.slice(0, n) + ')';
  }
  return sessions;
}

export function renderStaleRoutes() {
  const routes = staleRoutes(), button = $('btn-stale-routes');
  button.hidden = !routes.length;
  button.textContent = plural(routes.length, 'stale link', 'stale links');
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
  popover.querySelector('select:not(:disabled), button:not(:disabled)')?.focus({ preventScroll: true });
}

// Redrawn only when the groups or the sessions change, so a Live poll keeps a half-made choice.
function fillRoutesPopover() {
  const routes = staleRoutes(), sessions = routeSessions();
  const sig = JSON.stringify([routes, sessions]);
  if (sig === routesSig) return;
  routesSig = sig;
  const active = popover.contains(document.activeElement) ? document.activeElement : null;
  // A disabled control (Repair in flight) drops focus to the page; the settled Repair says where it was.
  const wanted = active ? {key: active.closest('[data-route]')?.dataset.route, part: active.dataset.part}
    : routeRefocus && document.activeElement === document.body ? routeRefocus : null;
  routeRefocus = null;
  const title = el('div', 'p-title', 'Stale links');
  title.id = 'routes-title';
  popover.replaceChildren(title, ...routes.map(route => routeBlock(route, sessions)));
  if (wanted) {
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
  if (route.lane) head.appendChild(el('span', 'p-sub route-old', route.old_target));
  block.appendChild(head);
  if (route.collections.length) {
    const tags = el('div', 'route-tags');
    for (const c of route.collections) tags.appendChild(el('span', 'route-tag' + (c.role === 'acknowledgment' ? ' ack' : ''), c.title));
    block.appendChild(tags);
    const row = el('div', 'route-fix'), select = el('select'), repair = el('button', '', 'Repair');
    select.dataset.part = 'session';
    select.setAttribute('aria-label', 'Session for ' + owner);
    select.add(new Option('Choose session…', ''));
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
    repair.addEventListener('click', async () => {
      if (!select.value) return;
      const turn = popoverTurn;
      select.disabled = repair.disabled = true;
      repair.textContent = 'Repairing…';
      try {
        await repairRoute(route.collections.map(c => c.id), route.old_link_digest, select.value);
        routeChoice.delete(route.key);
        flash('Link repaired');
      } catch (err) {
        flash(err.status === 409 ? 'Link changed; not repaired' : 'Not repaired: ' + err.message);
        if (turn === popoverTurn) {
          select.disabled = false;
          repair.disabled = !select.value;
          repair.textContent = 'Repair';
        }
      }
      routesSig = null;
      if (turn === popoverTurn) routeRefocus = {key: route.key, part: 'repair'};
      refresh();
    });
    row.append(select, repair);
    block.appendChild(row);
  }
  if (route.items.length) {
    const list = el('ul', 'route-items');
    for (const it of route.items) {
      const li = el('li');
      li.append(el('span', 'p-name', it.title), el('span', 'p-sub', it.source_title + ' · ' + it.id));
      list.appendChild(li);
    }
    const copy = el('button', 'route-copy', 'Copy IDs');
    copy.type = 'button';
    copy.dataset.part = 'copy';
    copy.addEventListener('click', async () => {
      if (app.ui.obfuscate) return;
      flash(await copyText(route.items.map(it => it.source + '/' + it.id).join('\n')) ? 'IDs copied' : 'IDs not copied');
    });
    block.append(list, copy);
  }
  return block;
}

export function openSaves() {
  const anchor = $('btn-saves');
  openPopover(anchor);
  popover.dataset.kind = 'saves';
  function fit() {
    popover.style.left = clamp(anchor.getBoundingClientRect().left, 8, window.innerWidth - popover.offsetWidth - 8) + 'px';
  }
  fit();
  popover.appendChild(el('div', 'p-title', 'Saved arrangements'));
  const turn = popoverTurn;
  listSaves().then(function (saves) {
    if (turn !== popoverTurn) return;
    if (!saves.length) popover.appendChild(el('div', 'p-empty', 'No saved arrangements'));
    saves.forEach(function (s) {
      const row = el('div', 'p-row'), restore = el('button', '', 'Restore'), del = el('button', '', 'Delete');
      restore.type = 'button'; del.type = 'button';
      row.appendChild(el('span', 'p-name', s.name));
      const date = stamp(s.t), count = plural(s.windows, 'window', 'windows');
      row.appendChild(el('span', 'p-sub', s.name === date ? count : date + ' · ' + count));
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

export function initLegend() {
  $('lg-warn').textContent = WARN + '% or more';
  $('lg-crit').textContent = CRIT + '% or more';
  setInterval(() => {
    renderAge();
    // Unchanged Live polls leave the open panels in place.
    for (const panel of [tip, popover]) {
      if (!panel.hidden) panel.querySelectorAll('.reason-chip [data-due-at]').forEach(syncDueCountdown);
    }
  }, 15000);
}
