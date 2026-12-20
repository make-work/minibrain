// Everything around the map: the bar (stats, status, history, saves), the tooltip,
// the filter, the table, the group index and the legend's notes.

import { app, currentLayout, groupOf, topLevelIds, visible } from './state.js';
import { $, el, ago, appendLinkedText, byName, clamp, cleanName, fmtTokens, formatSnoozeUntil, plural, store, svg, uiScale } from './util.js';
import { groupByPrefix, openMembers } from './layout.js';
import { cliOrder, duration, groupName, layoutName, minibrainVersions, stateText, subgroupName, wakingLanes } from './model.js';
import { addSave, changeFolders, deleteSave, listFolders, listSaves, receiptSend, repairRoute, resolveSend, submitSend } from './server.js';
import { CRIT, WARN, centerOn, fit, fitWindow, frames, subframes, viewportScope, agentLink, chatIcon, zoomWinIds } from './render.js';
import { ackPayload, activeNowCount, backlogIcon, bellIcon, infoIcon, formatCalendarDay, formatRecordDate, formatRecordDay, formatTimeHHMM, hasHighPriorityBacklog, isResolvedReply, itemMeta, markAckSeen, setSnooze, topUserItems } from './attention.js';
import { canEdit, changeAcks, changeLayout, changeReply, changed, createBoxView, flash, isAckPending, rebuild, refresh, restoreNamedSave, retry, revealFolder, setBoxHidden, setHover, setPin, zoomOutAll, zoomToGroup, zoomToSubgroup } from './actions.js';
import { openRoadmapDrawer } from './drawer.js';
import { attachSent, loadSentForAgent, onSentChange, recordSent } from './sent.js';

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
// The one open snooze picker, in #tip or #popover: {panel, trigger, picker}.
let snoozePicker = null, snoozePickerSeq = 0;
const ackButtonKeys = new WeakMap();
const tipExpandedAcks = new Set(), popExpandedAcks = new Set();
const tipFreshUnseen = new Set();
// Task bodies the user expanded, per surface, keyed by item.
const tipExpandedBodies = new Set(), popExpandedBodies = new Set();
const composerDrafts = new Map();
const cardModes = new Map(), cardChoices = new Map(), cardHashes = new Map();
const tipExpandedAnswered = new Set(), popExpandedAnswered = new Set();
const tipExpandedSending = new Set(), popExpandedSending = new Set();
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
  if (restoreFocus) setTimeout(() => {
    if (tipRefreshDeferred) refreshTip();
    if (popRefreshDeferred) fillTierPopover();
  }, 0);
  return true;
}

lightbox.addEventListener('click', e => {
  if (e.target === lightbox || e.target === $('task-lightbox-close')) closeLightbox();
});
lightbox.addEventListener('cancel', e => { e.preventDefault(); closeLightbox(); });

function holdingTaskPanel(panel) {
  const focus = document.activeElement;
  return (focus?.matches('.card-note-in') && panel.contains(focus)) ||
    (lightbox.open && panel.contains(lightboxTrigger)) ||
    (snoozePicker?.panel === panel && snoozePicker.picker.isConnected && !snoozePicker.picker.closest('[hidden]'));
}
// The last accepted direct send, shown as a one-line receipt where it was sent from:
// {panel, agentId, agentName, href, text, itemKey, ackIndex}.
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
  cardChoices.clear();
  cardModes.clear();
  tipExpandedAnswered.clear();
  popExpandedAnswered.clear();
  tipExpandedSending.clear();
  popExpandedSending.clear();
  tipExpandedAcks.clear();
  popExpandedAcks.clear();
  tipExpandedBodies.clear();
  popExpandedBodies.clear();
  composerDrafts.clear();
  for (const [k, s] of pendingSends) {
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

function ackRows(panel) {
  return [...panel.querySelectorAll('.t-item.ack, .p-item.ack')];
}

function captureAckFocus(panel) {
  const control = document.activeElement;
  if (!panel.contains(control) || !control.dataset.ackCtrl) return null;
  return {
    key: control.dataset.ackKey,
    ctrl: control.dataset.ackCtrl,
    rowIndex: ackRows(panel).indexOf(control.closest('.ack')),
  };
}

function restoreAckFocus(panel, focus) {
  if (!focus) return;
  const match = [...panel.querySelectorAll('[data-ack-ctrl]')].find(control =>
    control.dataset.ackKey === focus.key && control.dataset.ackCtrl === focus.ctrl);
  const rows = ackRows(panel);
  const row = rows[Math.min(Math.max(focus.rowIndex, 0), rows.length - 1)];
  const rowControl = row?.querySelector('.ack-toggle, .ack-one');
  const panelControl = !panel.hidden && [...panel.querySelectorAll('a[href], button:not(:disabled)')]
    .find(control => control.getClientRects().length && getComputedStyle(control).visibility === 'visible');
  const outside = panel === tip
    ? (tipTarget?.kind === 'agent' ? app.model?.byId.get(tipTarget.id)?.el : null)
    : panel === popover ? tierFocusTarget() : null;
  const emptyFyi = panel === tip && tipTarget?.mode === 'fyi' && !rows.length;
  (match || rowControl || (emptyFyi ? outside : panelControl || outside))?.focus({ preventScroll: true });
}

function tagAckControl(control, key, ctrl) {
  control.dataset.ackKey = key;
  control.dataset.ackCtrl = ctrl;
  return control;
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
  for (const btn of document.querySelectorAll('#tip .copy-ref, #popover .copy-ref')) {
    if (btn.dataset.ackKey === key || btn.dataset.tierControl === 'copy:' + key) {
      setCopyState(btn, copiedRefs.has(key));
    }
  }
}

function appendCopyControl(controls, it) {
  if (app.ui.obfuscate || !it.id) return;
  const key = ackItemKey(it);
  const btn = el('button', 'copy-ref');
  btn.type = 'button';
  setCopyState(btn, copiedRefs.has(key));
  if (it.role === 'acknowledgment') tagAckControl(btn, key, 'copy');
  else btn.dataset.tierControl = 'copy:' + key;
  btn.addEventListener('click', async () => {
    if (app.ui.obfuscate || !await copyText(String(it.id).trim() + ': ' + String(it.title || '').trim())) return;
    clearTimeout(copiedRefs.get(key));
    copiedRefs.set(key, setTimeout(() => {
      copiedRefs.delete(key);
      updateCopyControls(key);
    }, 1200));
    updateCopyControls(key);
  });
  controls.appendChild(btn);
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
function composerKey(agent, item) { return JSON.stringify([agent.ws, agent.id, item?.source, item?.id]); }

function attachDeliveryView(state, render) {
  state.render = render;
  return () => { if (state.render === render) state.render = null; };
}

function clearAcceptedSend(key, state) {
  const request = state.request;
  pendingSends.delete(key);
  composerDrafts.delete(key);
  Object.assign(state, {request: null, target: null, failed: false, uncertain: false, notice: '', draft: ''});
  return request;
}

function sendEnabled(agent) {
  return !!(app.model && app.graph?.can_send && !app.graph.demo && !app.ui.obfuscate && agent?.id && agent.ws && !agent.brain);
}

export function closeComposer(restoreFocus = true) {
  if (!composer) return false;
  const {form, trigger, panel} = composer;
  composer.detach();
  composer = null;
  form.remove();
  trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) trigger.focus({preventScroll: true});
  if (panel === tip && tipTarget && !tip.hidden) {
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

function sendButton(agent, item, container) {
  if (!sendEnabled(agent)) return null;
  const trigger = el('button', item ? 'reply-ref' : 'message-agent');
  trigger.type = 'button';
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', item ? 'Reply' : 'Message ' + agent.name);
  const icon = svg('svg', {width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true'});
  icon.appendChild(svg('path', {d: 'M2 2h8v6H5l-3 2z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.25, 'stroke-linejoin': 'round'}));
  trigger.appendChild(icon);
  trigger.addEventListener('click', () => {
    const open = composer?.trigger === trigger;
    closeComposer(false);
    if (!open && sendEnabled(agent)) openComposer(agent, item, container, trigger);
  });
  return trigger;
}

// Drop the receipt and its rows. An FYI popover kept open only for the receipt closes.
function clearSentReceipt() {
  if (!sentReceipt) return;
  const {panel} = sentReceipt;
  sentReceipt = null;
  for (const node of panel.querySelectorAll('.sent-receipt')) node.remove();
  if (panel === popover && popover.dataset.kind === 'fyi' && !scopeAck.length) closePopover();
}

function rerenderPanel(panel) {
  if (panel === tip) { if (!tip.hidden) refreshTip(); }
  else if (tierButtons[popover.dataset.kind]) fillTierPopover();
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

function sentReceiptEl(receipt, asListItem = false) {
  const box = el(asListItem ? 'li' : 'div', asListItem ? 't-item sent-receipt sent-fyi' : 'sent-receipt');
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

function shownReceipt(panel) {
  return !app.ui.obfuscate && sentReceipt?.panel === panel ? sentReceipt : null;
}

function failDelivery(state, result) {
  state.notice = sendNotices.get(result?.reason?.code) || sendNotices.get(result?.status) || 'Not sent';
  state.failed = true;
  state.target = null;
}

async function resolveDelivery(state, agent) {
  const lookup = {session_id: agent.id, workspace_id: agent.ws};
  if (agent.tab) lookup.tab_id = agent.tab;
  state.notice = 'Checking...';
  state.failed = false;
  state.render?.();
  try {
    const result = await resolveSend(lookup);
    if (result?.target) { state.target = result.target; state.notice = ''; }
    else failDelivery(state, result);
  } catch (error) {
    failDelivery(state, {status: error?.status === 0 || error?.data?.error === 'direct send unavailable'
      ? 'app_unavailable' : 'refused'});
  }
}

function resetDelivery(key, state, result) {
  if (key.startsWith('task:')) delete state.kind;
  state.uncertain = false;
  state.request = null;
  if (!state.keepFailed || app.ui.obfuscate || state.obfuscated) pendingSends.delete(key);
  failDelivery(state, result);
}

async function submitDelivery(key, state, text, accept, itemKey) {
  pendingSends.set(key, state);
  state.notice = 'Sending...';
  state.render?.();
  let result;
  try { result = await submitSend(state.request.id, state.request.target, text, state.request.task); }
  catch (error) {
    // These HTTP errors occur before the CLI is invoked.
    if (error.status === 409 && error.data?.code === 'task_stale') {
      result = {accepted: false, reason: {code: 'task_stale'}};
      cardChoices.delete(itemKey);
      cardModes.delete(itemKey);
      flash(taskStaleNotice);
      const active = document.activeElement;
      if (active?.matches('.card-note-in') && active.dataset.tierControl === 'note:' + itemKey) {
        active.closest('.tier-item').focus({preventScroll: true});
      }
      refresh();
    } else if ([400, 403, 415].includes(error.status)) {
      result = {accepted: false, reason: {code: error.data?.error === 'direct send unavailable'
        ? 'app_unavailable' : 'refused'}};
    }
  }
  if (result?.accepted === true) { await accept(result); return; }
  state.busy = false;
  if (!result || result.reason?.acceptance_unknown === true) {
    state.uncertain = true;
    state.notice = 'Delivery uncertain';
  } else resetDelivery(key, state, result);
  if (key.startsWith('task:')) clearExpandedSending(itemKey);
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

function openComposer(agent, item, container, trigger) {
  clearSentReceipt();
  const panel = trigger.closest('#tip, #popover');
  const key = composerKey(agent, item);
  const prefix = item ? `Re: ${item.role === 'acknowledgment' ? 'FYI' : 'task'} ${item.id} - ${item.title}\n\n` : '';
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
    if (!state.request && !state.busy) pendingSends.delete(key);
    closeComposer();
  });
  const open = el('a', '', 'Open ' + agent.name);
  const openHref = agentLink(agent);
  if (openHref) open.href = openHref;
  const notice = el('span', 'send-notice');
  notice.setAttribute('role', 'status');
  controls.append(send, check, cancel, open, notice);
  form.append(label, controls);
  const current = {form, trigger, panel, agentId: agent.id, detach: attachDeliveryView(state, render)};
  composer = current;
  trigger.setAttribute('aria-expanded', 'true');
  container.appendChild(form);

  function render({resetDraft = false} = {}) {
    if (resetDraft) input.value = '';
    const tooLong = new TextEncoder().encode(prefix + input.value).length > 8192;
    const busy = !!state.busy;
    input.readOnly = busy || !!state.request;
    send.hidden = !!state.uncertain;
    send.disabled = busy || !!state.request || tooLong || !input.value.trim();
    check.hidden = !state.uncertain;
    check.disabled = busy;
    cancel.disabled = busy;
    open.hidden = !openHref || (!state.failed && !state.uncertain);
    notice.textContent = tooLong ? 'Over 8192 bytes' : state.notice || '';
    if (composer === current && panel === tip && tipTarget) placeTip(tipTarget);
  }

  async function accept(result) {
    const request = clearAcceptedSend(key, state);
    if (request && sentAvailable()) {
      void recordSent({id: request.id, name: request.name, target: request.target, text: request.text,
        status: result.status, context: request.context, subject: request.subject});
    }
    state.busy = false;
    state.render?.({resetDraft: true});
    const panel = state.panel, ack = item?.role === 'acknowledgment';
    const text = (result.status === 'queued' ? 'Queued for ' : 'Sent to ') + agent.name;
    const href = agentLink(agent);
    let receipt = null;
    if (composer?.trigger === state.trigger) {
      closeComposer(!ack);   // an acknowledged FYI row is about to vanish
      if (!app.ui.obfuscate) {
        // Where the FYI row sat, read before the acknowledgment refreshes the lists.
        const acks = panel === popover ? scopeAck : (app.model?.byId.get(agent.id)?.ackItems || []);
        receipt = sentReceipt = {
          panel, agentId: agent.id, agentName: agent.name, href, text,
          itemKey: item ? ackItemKey(item) : null,
          ackIndex: ack ? Math.max(0, acks.findIndex(it => ackItemKey(it) === ackItemKey(item))) : null,
        };
      }
    }
    const {failed} = ack ? await changeAcks(ackPayload([item]), false, {silent: true}) : {};
    // A failed acknowledgment keeps its own notice.
    if (!app.ui.obfuscate && !failed) {
      flash(text, href ? {label: 'Open ' + agent.name + ' ↗', href} : null, 15000, {sensitive: true});
    }
    if (receipt && sentReceipt === receipt && !app.ui.obfuscate && !panel.hidden) {
      rerenderPanel(panel);
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) {
        panel.querySelector('.sent-receipt :is(a, button)')?.focus({preventScroll: true});
      }
    }
    setTimeout(refresh, 400);
  }
  state.trigger = trigger;
  state.panel = panel;

  input.addEventListener('input', () => {
    state.obfuscated = false;
    state.draft = input.value;
    if (input.value) composerDrafts.set(key, input.value);
    else composerDrafts.delete(key);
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
    const words = input.value;
    const text = prefix + words;
    if (!sendEnabled(agent) || state.busy || state.request || !input.value.trim() ||
        new TextEncoder().encode(text).length > 8192) return;
    state.obfuscated = false;
    state.busy = true;
    state.render?.();
    if (!state.target) await (state.resolving || resolveDelivery(state, agent));
    if (composer !== current || !state.target || !sendEnabled(agent)) {
      state.busy = false;
      state.render?.();
      return;
    }
    state.request = {id: requestId(), epoch: state.target.app_epoch, target: state.target,
      name: agent.name, text: words,
      subject: item ? (item.title || item.id || '') : '',
      context: item ? (item.role === 'acknowledgment' ? 'Agents Map · FYI reply' : 'Agents Map · Task reply') : 'Agents Map'};
    state.draft = words;
    pendingSends.set(key, state);
    await submitDelivery(key, state, text, accept);
  });
  check.addEventListener('click', () => {
    if (sendEnabled(agent)) checkDelivery(key, state, accept, 'Delivery uncertain; check RepoPrompt');
  });
  if (!state.request) state.resolving = resolveDelivery(state, agent).finally(() => { state.resolving = null; state.render?.(); });
  render();
  input.focus();
}

function names(list, pick, hiddenCount) {
  const shown = list.slice(0, 6).map(function (l) { return pick(l).name; }).join(', ');
  const more = list.length > 6 ? ', +' + (list.length - 6) + ' more' : '';
  const hid = hiddenCount ? ' (+' + hiddenCount + ' not shown)' : '';
  return list.length ? list.length + ': ' + shown + more + hid : (hiddenCount ? 'none drawn' + hid : 'none');
}

function syncAckButton(button) {
  const keys = ackButtonKeys.get(button);
  if (!keys) return;
  const pending = keys.every(isAckPending);
  if (pending) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
}

export function syncPendingAcks() {
  for (const panel of [tip, popover]) {
    for (const button of panel.querySelectorAll('.ack-one, .ack-all')) syncAckButton(button);
    for (const row of panel.querySelectorAll('.ack[data-item-key]')) {
      row.classList.toggle('acking', isAckPending(row.dataset.itemKey));
    }
  }
}

function appendAckControl(parent, items, bulkLabel = '') {
  const payload = ackPayload(items);
  if (payload.length < (bulkLabel ? 4 : 1) || !canEdit()) return;
  const button = el('button', bulkLabel ? 'ack-all' : 'ack-one', bulkLabel || 'Ack');
  button.type = 'button';
  tagAckControl(button, bulkLabel ? '' : ackItemKey(items[0]), bulkLabel || 'ack');
  ackButtonKeys.set(button, payload.map(ackItemKey));
  syncAckButton(button);
  button.addEventListener('click', () => changeAcks(payload));
  parent.appendChild(button);
}

function itemControls(it, container, {inlineReply = false} = {}) {
  const controls = el('span', 'item-controls');
  const agent = app.model.allById.get(it.agentId);
  const reply = inlineReply ? null : sendButton(agent, it, container);
  if (reply) controls.appendChild(reply);
  const href = agent && agentLink(agent);
  if (href) {
    const key = ackItemKey(it);
    const link = openRef(href, agent.name);
    if (it.role === 'acknowledgment') tagAckControl(link, key, 'open');
    else link.dataset.tierControl = 'lane:' + key;
    controls.appendChild(link);
  }
  appendCopyControl(controls, it);
  if (it.role === 'acknowledgment') {
    appendAckControl(controls, [it]);
    return controls.hasChildNodes() ? controls : null;
  }
  if (it.attention && canEdit()) controls.appendChild(it.snoozedUntil ? snoozeBadge(it) : snoozeButton(it));
  if (it.has_graph && it.source) {
    const rmBtn = el('button', '', 'Roadmap');
    rmBtn.type = 'button';
    rmBtn.dataset.tierControl = 'roadmap:' + ackItemKey(it);
    rmBtn.addEventListener('click', function () {
      closePopover();
      openRoadmapDrawer(it.source, null, it.id);
    });
    controls.appendChild(rmBtn);
  }
  return controls.childNodes.length ? controls : null;
}

function placeIfTip(panel) {
  if (panel === tip && tipTarget && !tip.hidden) placeTip(tipTarget);
}

function snoozeIcon() {
  const icon = svg('svg', {
    width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.25,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  });
  icon.append(svg('circle', {cx: 6, cy: 6, r: 4.75}), svg('path', {d: 'M6 3.5V6l1.75 1.25'}));
  return icon;
}

function snoozeButton(it) {
  const btn = el('button', 'snooze-btn');
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Snooze');
  btn.setAttribute('aria-expanded', 'false');
  btn.dataset.tierControl = 'snooze:' + ackItemKey(it);
  btn.appendChild(snoozeIcon());
  btn.addEventListener('click', () => {
    const open = snoozePicker?.trigger === btn;
    closeSnoozePicker(false);
    if (!open && canEdit()) openSnoozePicker(btn, it);
  });
  return btn;
}

function snoozeBadge(it) {
  const text = 'snoozed until ' + formatSnoozeUntil(it.snoozedUntil);
  const btn = el('button', 'snooze-badge', text);
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Unsnooze, ' + text);
  btn.dataset.tierControl = 'snooze:' + ackItemKey(it);
  btn.addEventListener('click', () => applySnooze(it, null, btn));
  return btn;
}

const localDate = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()]
  .map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-');

// The 1 day / 1 week / Custom choices, inline under the card's title.
function openSnoozePicker(trigger, it) {
  const panel = trigger.closest('#tip, #popover'), header = trigger.closest('.tier-item-header');
  if (!panel || !header) return;
  const picker = el('div', 'snooze-picker');
  picker.id = 'snooze-picker-' + (++snoozePickerSeq);
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-label', 'Snooze');
  const presets = el('div', 'snooze-presets');
  const preset = (value, label) => {
    const b = presets.appendChild(el('button', '', label));
    b.type = 'button';
    b.dataset.snoozePreset = value;
    if (value !== 'custom') b.addEventListener('click', () => applySnooze(it, value, b));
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
    if (notice.textContent !== text) {
      notice.textContent = text;
      placeIfTip(panel);
    }
  };
  for (const field of [date, time]) {
    field.addEventListener('input', sync);
    field.addEventListener('change', sync);
  }
  form.addEventListener('submit', e => {
    e.preventDefault();
    sync();
    if (!apply.disabled && !applySnooze(it, customUntil(), apply)) sync();
  });
  custom.addEventListener('click', () => {
    form.hidden = !form.hidden;
    custom.setAttribute('aria-expanded', String(!form.hidden));
    if (!form.hidden) {
      sync();
      date.focus({preventScroll: true});
    }
    placeIfTip(panel);
  });

  picker.append(presets, form);
  header.after(picker);
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-controls', picker.id);
  snoozePicker = {panel, trigger, picker};
  placeIfTip(panel);
}

// True when an open, visible picker was closed (so Escape stops there).
export function closeSnoozePicker(restoreFocus = true) {
  if (!snoozePicker) return false;
  const {panel, trigger, picker} = snoozePicker;
  const shown = picker.isConnected && !picker.closest('[hidden]');
  snoozePicker = null;
  picker.remove();
  trigger.setAttribute('aria-expanded', 'false');
  trigger.removeAttribute('aria-controls');
  if (restoreFocus && trigger.isConnected) trigger.focus({preventScroll: true});
  placeIfTip(panel);
  // Run the Live refresh held while the picker was open.
  setTimeout(() => {
    if (snoozePicker?.panel === panel) return;
    if (panel === tip && tipRefreshDeferred && !tip.hidden) refreshTip();
    if (panel === popover && popRefreshDeferred && !popover.hidden && tierButtons[popover.dataset.kind]) fillTierPopover();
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

// Each card's top within its own frame (the card it nests in, or the panel), keyed by item.
function itemTops(panel) {
  const tops = new Map();
  for (const li of panel.querySelectorAll('.tier-item[data-item-key]')) {
    if (tops.has(li.dataset.itemKey)) continue;
    const frame = li.parentElement.closest('.tier-item') || panel;
    tops.set(li.dataset.itemKey, {frame: frame === panel ? '' : frame.dataset.itemKey,
      top: li.getBoundingClientRect().top - frame.getBoundingClientRect().top});
  }
  return tops;
}

// FLIP: cards that moved in the redraw glide from where they were. A card that changed parent
// (a child promoted when its parent is snoozed) simply appears in place.
function glideItems(panel, before) {
  if (panel.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const after = itemTops(panel), seen = new Set();
  for (const li of panel.querySelectorAll('.tier-item[data-item-key]')) {
    const key = li.dataset.itemKey, was = before.get(key), now = after.get(key);
    if (seen.has(key) || !was || was.frame !== now.frame) continue;
    seen.add(key);
    const dy = was.top - now.top;
    if (Math.abs(dy) > 2) {
      li.animate([{transform: `translateY(${dy}px)`}, {transform: 'none'}],
        {duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)'});
    }
  }
}

// value as for setSnooze; null unsnoozes. False when the time is no longer in the future.
function applySnooze(it, value, from) {
  const panel = from.closest('#tip, #popover');
  if (!canEdit() || !panel) return false;
  const before = itemTops(panel);
  if (!setSnooze(it, value)) return false;
  // Focus goes back to the card's Snooze control, which the redraw keeps under the same key.
  closeSnoozePicker(!!snoozePicker?.picker.contains(document.activeElement));
  rebuild();
  // The card may have moved out of view; scroll first, so the glide starts where it was seen.
  if (panel.contains(document.activeElement)) document.activeElement.scrollIntoView({block: 'nearest'});
  glideItems(panel, before);
  return true;
}

function ackSourceLink(url) {
  const link = el('a', 'ack-link', url.slice('https://'.length).replace(/\/$/, '') + ' ↗');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function ackDetail(it) {
  const sourceLink = () => tagAckControl(ackSourceLink(it.sourceUrl), ackItemKey(it), 'link');
  const detail = el('div', 'ack-detail');
  if (it.summary) {
    detail.appendChild(appendLinkedText(el('p', 'ack-summary'), it.summary));
    if (it.sourceUrl) detail.appendChild(sourceLink());
  } else {
    if (it.recordSource || it.sourceUrl) {
      const source = el('p', '', 'Source: ');
      if (it.sourceUrl) {
        source.appendChild(sourceLink());
        const trailing = it.recordSource.replace(/^\S+/, '').trim();
        if (trailing) appendLinkedText(source, ' ' + trailing);
      } else appendLinkedText(source, it.recordSource);
      detail.appendChild(source);
    }
    if (it.next) detail.appendChild(appendLinkedText(el('p'), 'Next: ' + it.next));
  }
  detail.querySelectorAll('.inline-link').forEach((link, i) => tagAckControl(link, ackItemKey(it), 'inline:' + i + ':' + link.href));
  return detail;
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

function renderAckRow(body, it, inTip) {
  const titleClass = inTip ? 't-reason' : 'p-name';
  const sameAgent = inTip && tipTarget?.kind === 'agent' && it.agentId === tipTarget.id;
  const meta = el('div', inTip ? 't-meta' : 'p-sub');
  let hasText = false;
  const appendMeta = (cls, text) => {
    if (!text) return;
    meta.appendChild(el('span', cls, (hasText ? ' · ' : '') + text));
    hasText = true;
  };
  if (!sameAgent) {
    const tag = cliTag(it.agentAbbr, it.agentCliClass);
    if (tag) meta.appendChild(tag);
    appendMeta('ack-agent', it.agentName || it.lane || it.sourceTitle);
    appendMeta('ack-model', modelLabel(it.agentModel, it.agentEffort));
  }
  appendMeta('', [formatRecordDate(it), itemMeta(it)].filter(Boolean).join(' · '));
  const key = ackItemKey(it);
  const expandedAcks = inTip ? tipExpandedAcks : popExpandedAcks;
  const hasDetails = it.summary || it.recordSource || it.sourceUrl || it.next;
  const head = el('div', 'ack-head');
  const controls = itemControls(it, body);
  let toggle, detail;
  function updateDetail() {
    const expanded = expandedAcks.has(key);
    toggle.setAttribute('aria-expanded', String(expanded));
    if (expanded) {
      detail = ackDetail(it);
      body.appendChild(detail);
    } else detail?.remove();
  }
  if (hasDetails) {
    toggle = el('button', titleClass + ' ack-toggle');
    toggle.type = 'button';
    tagAckControl(toggle, key, 'toggle');
    const chevron = el('span', 'ack-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    toggle.append(chevron, el('span', '', it.title));
    toggle.addEventListener('click', () => {
      const panel = inTip ? tip : popover;
      const scrollTop = panel.scrollTop;
      if (!expandedAcks.delete(key)) expandedAcks.add(key);
      updateDetail();
      if (inTip && tipTarget) placeTip(tipTarget);
      panel.scrollTop = scrollTop;
    });
    head.appendChild(toggle);
  } else head.appendChild(el('div', titleClass, it.title));
  if (controls) head.appendChild(controls);
  body.appendChild(head);
  if (meta.hasChildNodes()) body.appendChild(meta);
  if (toggle) updateDetail();
}

function tierHeading(label, count, id) {
  const head = el('h2', 't-sec-head', label + ' (' + count + ')');
  if (id) { head.id = id; head.tabIndex = -1; }
  return head;
}

function tierDetails(cls, label, count) {
  const details = el('details', cls);
  const summary = el('summary', 't-sec-head', label + ' (' + count + ')');
  summary.dataset.tierControl = 'summary:' + cls;
  details.appendChild(summary);
  return details;
}

function renderAckSection(parent, items, inTip, hideEmpty) {
  const receipt = shownReceipt(inTip ? tip : popover);
  const ackReceipt = receipt?.ackIndex != null ? receipt : null;
  if (hideEmpty && !items.length && !ackReceipt) return;
  const head = tierHeading('FYI', items.length, inTip ? '' : 'tier-ack');
  head.classList.add('ack-heading');
  parent.appendChild(head);
  if (!items.length && !ackReceipt) return;
  const list = el('ul', 't-items');
  for (const it of items) {
    const li = el('li', 't-item ack');
    const key = ackItemKey(it);
    li.dataset.itemKey = key;
    li.classList.toggle('ack-unseen', !it.ackSeen || (inTip && tipFreshUnseen.has(key)));
    li.classList.toggle('acking', isAckPending(key));
    const mark = el('span', 't-kind');
    mark.appendChild(infoIcon());
    const body = el('div', 't-body');
    renderAckRow(body, it, inTip);
    li.append(mark, body);
    list.appendChild(li);
  }
  // The receipt takes the place of the acknowledged row.
  if (ackReceipt) list.insertBefore(sentReceiptEl(ackReceipt, true), list.children[Math.min(ackReceipt.ackIndex, items.length)] || null);
  parent.appendChild(list);
  const foot = el('div', 'ack-foot');
  appendAckControl(foot, items, 'Ack all');
  if (foot.childNodes.length) parent.appendChild(foot);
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

function tagTierLinks(parent, key) {
  const occurrences = new Map();
  for (const link of parent.querySelectorAll('.inline-link')) {
    const count = (occurrences.get(link.href) || 0) + 1;
    occurrences.set(link.href, count);
    link.dataset.tierControl = key + ':' + count + ':' + link.href;
  }
}

function taskBody(it, panel) {
  const prose = [it.tier === 'now' ? it.nowReason : '', it.summary, it.next];
  const parts = [...new Set(prose.map(part => (part || '').trim()).filter(Boolean))];
  if (!parts.length) return null;
  const key = ackItemKey(it);
  const expandedBodies = panel === tip ? tipExpandedBodies : popExpandedBodies;
  const box = el('div', 'tier-body');
  box.dataset.tierControl = 'body:' + key;
  const text = el('div', 'tier-body-text');
  if (parts.length === 1) appendLinkedText(text, parts[0]);
  else parts.forEach((part, i) => {
    text.appendChild(appendLinkedText(el('span', i === 0 ? 'tier-body-lead' : 'tier-body-sub'), part));
  });
  box.appendChild(text);
  tagTierLinks(box, 'body-link:' + key);
  if (expandedBodies.has(key)) box.classList.add('expanded');
  const toggle = () => {
    const scrollTop = panel.scrollTop;
    if (!expandedBodies.delete(key)) expandedBodies.add(key);
    box.classList.toggle('expanded', expandedBodies.has(key));
    if (panel === tip && tipTarget) placeTip(tipTarget);
    syncBodyExpanders(panel);
    panel.scrollTop = scrollTop;
  };
  box.addEventListener('click', e => {
    if (!box.classList.contains('expandable') || e.target.closest('a') || window.getSelection()?.toString()) return;
    toggle();
  });
  box.addEventListener('keydown', e => {
    if (e.target !== box || !box.classList.contains('expandable') || !['Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    toggle();
  });
  return box;
}

// Only bodies that overflow their clamp (or are expanded) are clickable; needs laid-out panels.
function syncBodyExpanders(panel) {
  if (panel.hidden) return;
  for (const box of panel.querySelectorAll('.tier-body')) {
    const text = box.querySelector('.tier-body-text');
    const expanded = box.classList.contains('expanded');
    const overflows = !expanded && text.scrollHeight > text.clientHeight + 1;
    const interactive = expanded || overflows;
    box.classList.toggle('expandable', interactive);
    if (interactive) {
      box.setAttribute('role', 'button');
      box.tabIndex = 0;
      box.setAttribute('aria-expanded', String(expanded));
    } else {
      box.removeAttribute('role');
      box.removeAttribute('tabindex');
      box.removeAttribute('aria-expanded');
    }
    // A line-clamped URL below the visible text must not receive keyboard focus.
    const bottom = text.getBoundingClientRect().bottom;
    for (const link of text.querySelectorAll('.inline-link')) {
      if (overflows && ![...link.getClientRects()].some(rect => rect.bottom <= bottom + 1)) link.tabIndex = -1;
      else link.removeAttribute('tabindex');
    }
  }
}

// sameAgent: the row is in its own agent's #tip, so the lane badge would only repeat the header.
function taskChips(it, sameAgent) {
  const chips = el('div', 'tier-meta');
  const chip = (cls, text) => chips.appendChild(el('span', 'reason-chip ' + cls, text));
  const lane = it.agentName || it.lane || it.sourceTitle;
  if (lane && !sameAgent) {
    const badge = el('span', 'reason-chip lane-badge');
    const tag = cliTag(it.agentAbbr, it.agentCliClass);
    if (tag) badge.appendChild(tag);
    badge.appendChild(el('span', 'lane-name', lane));
    const model = modelLabel(it.agentModel, it.agentEffort);
    if (model) badge.appendChild(el('span', 'lane-model', ' · ' + model));
    chips.appendChild(badge);
  }
  if (it.tier === 'now' || it.tier === 'later') {
    if (it.priority === 'high') chip('prio-high', 'high priority');
    else if (it.priority === 'low') chip('prio-low', 'low priority');
  }
  if (it.tier === 'coming' || it.waitingOn.length) {
    chip('blocked', 'blocked' + (it.waitingOn.length ? ' · needs ' + it.waitingOn.join(', ') : ''));
  } else if (it.tier === 'now') {
    if (it.overdue) chip('over', 'overdue since ' + formatRecordDay(it.due).replace(/^(Today|Yesterday)$/, s => s.toLowerCase()) + dueTime(it));
    else if (it.due) {
      const due = chip('soon', dueChip(it));
      if (Number.isFinite(it.dueAt)) {
        const countdown = due.appendChild(el('span'));
        countdown.dataset.dueAt = it.dueAt;
        syncDueCountdown(countdown);
      }
    }
  } else if (it.tier === 'later') {
    if (it.due) chip('', 'due ' + formatCalendarDay(it.due) + dueTime(it));
    if (it.entersNow) chip('', 'moves to Now ' + formatCalendarDay(it.entersNow));
    if (it.stale) chip('stale', formatRecordDay(it.recordDate) + ' · stale');
  } else {
    const meta = itemMeta(it);
    if (meta) chip('', meta);
  }
  return chips;
}

function taskImage(image, key) {
  const trigger = el('button', 'task-img-wrap');
  trigger.type = 'button';
  trigger.dataset.tierControl = 'image:' + key;
  const img = el('img');
  img.alt = '';
  img.addEventListener('error', () => {
    trigger.hidden = true;
    refreshTaskImage(image.url);
  });
  img.src = image.url;
  trigger.append(img, el('span', 'img-pill', '⤢ ' + image.name));
  trigger.addEventListener('click', () => openLightbox(image.url, image.name, trigger));
  return trigger;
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

function answeredTask(it, panel, agent, key) {
  const expanded = panel === tip ? tipExpandedAnswered : popExpandedAnswered;
  const row = el('button', 'ans-row');
  row.type = 'button';
  row.dataset.tierControl = 'answered:' + key;
  const icon = el('span', 'ans-ic', '✓');
  icon.setAttribute('aria-hidden', 'true');
  const label = el('span', 'ans-txt');
  const summary = app.ui.obfuscate ? 'Replied' : it.reply.summary;
  label.append(el('strong', '', it.title), ' · ' + summary);
  const time = replyTime(it.reply);
  const chevron = el('span', 'ans-chevron', '⌄');
  chevron.setAttribute('aria-hidden', 'true');
  row.append(icon, label, time, chevron);
  const detail = el('div', 'ans-detail');
  detail.appendChild(el('p', '', summary));
  const controls = el('div', 'item-controls');
  const reopen = el('button', '', 'Reopen');
  reopen.type = 'button';
  reopen.dataset.tierControl = 'reopen:' + key;
  reopen.disabled = !canEdit();
  reopen.addEventListener('click', async () => {
    reopen.disabled = true;
    const {saved} = await changeReply({source: it.source, id: it.id, hash: it.content_hash, undo: true});
    if (saved) expanded.delete(key);
    else reopen.disabled = !canEdit();
  });
  controls.appendChild(reopen);
  const href = !app.ui.obfuscate && agent && agentLink(agent);
  if (href) controls.appendChild(taskLink(href, 'Open ↗'));
  detail.appendChild(controls);
  function sync() {
    detail.hidden = !expanded.has(key);
    row.setAttribute('aria-expanded', String(!detail.hidden));
    if (!panel.hidden && panel === tip && tipTarget) placeTip(tipTarget);
  }
  row.addEventListener('click', () => {
    if (!expanded.delete(key)) expanded.add(key);
    sync();
  });
  detail.hidden = !expanded.has(key);
  row.setAttribute('aria-expanded', String(!detail.hidden));
  return [row, detail];
}

function taskReplyText(mode, choice, note) {
  if (mode === 'choice') return choice ? {
    text: `Choice: ${choice.key} - ${choice.label}` + (note ? `\nNote: ${note}` : ''),
    summary: `Choice ${choice.key}: ${choice.label}` + (note ? ` - ${note}` : ''),
  } : {text: '', summary: ''};
  if (!note) return {text: '', summary: ''};
  if (mode === 'ask') return {text: `Question: ${note}`, summary: `Asked: ${note}`};
  if (mode === 'none') return {text: `Choice: None of these\nNote: ${note}`, summary: `None: ${note}`};
  return {text: note, summary: note};
}

function syncCardRevision(it, key, delivery) {
  if (delivery?.busy || delivery?.request || delivery?.marking) return;
  if (cardHashes.has(key) && cardHashes.get(key) !== it.content_hash) {
    cardChoices.delete(key);
    cardModes.delete(key);
  }
  cardHashes.set(key, it.content_hash);
}

function isMinimizedSending(state) {
  return !!(state && state.kind !== 'ask' && (state.busy || state.marking) && !state.failed && !state.uncertain);
}

function clearExpandedSending(key) {
  tipExpandedSending.delete(key);
  popExpandedSending.delete(key);
}

function renderTaskReply(row, it, panel, agent, key, state, syncSending) {
  if (app.ui.obfuscate) {
    if (it.reply?.kind === 'ask') row.appendChild(askedNote(it, key));
    return;
  }
  const href = agent && agentLink(agent);
  const foot = el('div', 'tier-item-foot');
  if (it.chatOnly) {
    if (href) {
      const link = taskLink(href, 'Open in RepoPrompt ↗', 'card-open-chat');
      foot.appendChild(link);
      row.appendChild(foot);
    }
    return;
  }
  const choices = it.choices || [];
  const editable = sendEnabled(agent);
  const prefix = `Re: task ${it.id} - ${it.title}\n\n`;
  const deliveryKey = 'task:' + key;
  state.panel = panel;
  const grid = el('div', 'choices-flat');
  const choiceButtons = [];
  const actionButtons = [];
  const form = el('form', 'card-foot');
  const input = el('input', 'card-note-in');
  input.type = 'text';
  input.value = composerDrafts.get(key) || '';
  input.dataset.tierControl = 'note:' + key;
  const send = el('button', 'btn-send');
  send.type = 'submit';
  send.dataset.tierControl = 'send:' + key;
  const status = el('div', 'card-send-status');
  const notice = el('span');
  notice.setAttribute('role', 'status');
  const check = el('button', '', 'Check status');
  check.type = 'button';
  check.dataset.tierControl = 'check:' + key;
  const open = href ? taskLink(href, 'Open ' + agent.name + ' ↗') : null;
  const receipt = shownReceipt(panel);

  const mode = () => choices.length ? cardModes.get(key) || 'choice' : 'reply';
  const selected = () => choices.find(c => c.key === cardChoices.get(key)) || choices.find(c => c.recommended);
  function currentMessage() {
    return taskReplyText(mode(), selected(), input.value.trim());
  }
  const tooLong = text => new TextEncoder().encode(prefix + text).length > 8192;
  function render({resetDraft = false} = {}) {
    if (resetDraft) {
      input.value = '';
      // A saved decision stays locked in its current view until the answered row replaces it.
      if (state.marking) return;
    }
    syncCardRevision(it, key, state);
    const active = mode(), choice = selected(), message = currentMessage();
    const locked = !!(state.busy || state.request || state.marking);
    const hideCheck = !state.uncertain || !!state.marking;
    const disableCheck = !!(state.busy || state.marking);
    const disableSend = locked || !it.content_hash || !message.text || tooLong(message.text);
    const focused = document.activeElement;
    if (!isMinimizedSending(state) && ((focused === check && (hideCheck || disableCheck)) ||
        (focused === send && (state.uncertain || disableSend)))) {
      row.closest('.tier-item')?.focus({preventScroll: true});
    }
    check.hidden = hideCheck;
    check.disabled = disableCheck;
    if (open) open.hidden = !state.failed && check.hidden;
    notice.textContent = tooLong(message.text) ? 'Over 8192 bytes' : state.notice || (receipt?.itemKey === key ? receipt.text : '');
    const hidden = !notice.textContent && check.hidden && (!open || open.hidden);
    const statusChanged = status.hidden !== hidden;
    status.hidden = hidden;
    syncSending(check);
    for (const button of choiceButtons) {
      const isSelected = active === 'choice' && button.dataset.choice === choice?.key;
      button.classList.toggle('sel', isSelected);
      button.setAttribute('aria-pressed', String(isSelected));
      button.disabled = locked || !editable;
    }
    for (const button of actionButtons) {
      const isSelected = active === button.dataset.mode;
      button.classList.toggle('sel', isSelected);
      button.setAttribute('aria-pressed', String(isSelected));
      button.disabled = locked;
    }
    input.placeholder = active === 'ask' ? 'Ask a question...' : active === 'choice' ? 'Add a note...' : 'Reply...';
    input.setAttribute('aria-label', active === 'ask' ? 'Question' : active === 'choice' ? 'Note' : 'Reply');
    input.readOnly = locked;
    send.textContent = active === 'choice' && choice ? `Send ${choice.key} ↵` : active === 'ask' ? 'Ask ↵' : 'Send ↵';
    send.hidden = !!state.uncertain;
    send.disabled = disableSend;
    if (statusChanged && status.isConnected && !panel.hidden && panel === tip && tipTarget) placeTip(tipTarget);
  }
  function clearFailed() {
    if (!state.failed || state.request || state.busy) return;
    state.failed = false;
    state.notice = '';
    delete state.kind;
    pendingSends.delete(deliveryKey);
  }
  function switchMode(next) {
    clearFailed();
    cardModes.set(key, next);
    render();
    input.focus();
  }
  for (const choice of choices) {
    const button = el('button', 'ch-flat');
    button.type = 'button';
    button.dataset.choice = choice.key;
    button.dataset.tierControl = 'choice:' + key + ':' + choice.key;
    button.append(el('span', 'ch-k-flat', choice.key), el('span', 'ch-lbl', choice.label));
    if (choice.recommended) button.appendChild(el('span', 'rec-txt', 'Recommended'));
    button.addEventListener('click', () => {
      clearFailed();
      cardChoices.set(key, choice.key);
      cardModes.set(key, 'choice');
      render();
    });
    choiceButtons.push(button);
    grid.appendChild(button);
  }
  if (choices.length && editable) {
    const divider = el('div', 'choices-sep');
    divider.setAttribute('aria-hidden', 'true');
    grid.appendChild(divider);
    for (const [value, symbol, label] of [['none', '−', 'None of these'], ['ask', '?', 'Ask before deciding']]) {
      const button = el('button', 'ch-flat ch-action ch-' + value);
      button.type = 'button';
      button.dataset.mode = value;
      button.dataset.tierControl = value + ':' + key;
      const badge = el('span', 'ch-k-flat', symbol);
      badge.setAttribute('aria-hidden', 'true');
      button.append(badge, el('span', 'ch-lbl', label));
      button.addEventListener('click', () => switchMode(value));
      actionButtons.push(button);
      grid.appendChild(button);
    }
  }
  if (choices.length) row.appendChild(grid);
  if (it.reply?.kind === 'ask') row.appendChild(askedNote(it, key));
  state.render = render;
  if (!editable) return;

  form.append(input, send);
  status.append(notice, check);
  if (open) status.appendChild(open);
  foot.append(form, status);
  row.appendChild(foot);
  function updateDraft() {
    clearFailed();
    if (input.value) composerDrafts.set(key, input.value);
    else composerDrafts.delete(key);
    render();
  }
  input.addEventListener('input', updateDraft);
  input.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape' && input.value && !input.readOnly) {
      e.stopPropagation();
      e.preventDefault();
      input.value = '';
      updateDraft();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!send.disabled) form.requestSubmit(send);
    }
  });

  async function accept(result) {
    const {id, name, target, text, subject, reply, href} = state.request;
    if (sentAvailable()) void recordSent({id, name, target, text, status: result.status,
      context: 'Agents Map · Task reply', subject});
    const message = (result.status === 'queued' ? 'Queued for ' : 'Sent to ') + name;
    state.busy = false;
    state.request = null;
    state.marking = true;
    state.notice = app.ui.obfuscate ? '' : message;
    state.render?.();
    const active = document.activeElement;
    if (active?.matches('.card-note-in') && active.dataset.tierControl === 'note:' + key) {
      active.closest('.tier-item').focus({preventScroll: true});
    }
    const {saved, failed, stale} = await changeReply(reply, {silent: true});
    composerDrafts.delete(key);
    cardModes.delete(key);
    cardChoices.delete(key);
    clearExpandedSending(key);
    delete state.kind;
    state.uncertain = false;
    if (!saved || reply.kind === 'ask') state.marking = false;
    // A Live redraw may have replaced the input while the reply was being recorded.
    state.render?.({resetDraft: true});
    pendingSends.delete(deliveryKey);
    if (!app.ui.obfuscate) {
      flash(stale ? message + '; task updated' : failed ? message + '; could not mark answered' : message,
        href ? {label: 'Open ' + name + ' ↗', href} : null, 15000, {sensitive: true});
      if (!saved) {
        sentReceipt = {panel: state.panel, itemKey: key, text: message};
        rerenderPanel(state.panel);
      }
    }
    setTimeout(refresh, 400);
  }
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const {text, summary} = currentMessage();
    if (state.busy || state.request || state.marking || !it.content_hash || !text || tooLong(text) || !sendEnabled(agent)) return;
    const kind = mode(), choice = kind === 'choice' ? selected()?.key || '' : '';
    clearExpandedSending(key);
    state.kind = kind;
    state.obfuscated = false;
    state.busy = true;
    pendingSends.set(deliveryKey, state);
    await resolveDelivery(state, agent);
    if (!state.target || !sendEnabled(agent)) {
      clearExpandedSending(key);
      delete state.kind;
      state.busy = false;
      if (!state.failed || app.ui.obfuscate || state.obfuscated) pendingSends.delete(deliveryKey);
      state.render();
      return;
    }
    const short = Array.from(summary.replace(/[^\S ]/gu, ' ').replace(/\p{C}/gu, '')).slice(0, 160).join('').trim();
    const task = {source: it.source, id: it.id, hash: it.content_hash};
    state.request = {id: requestId(), epoch: state.target.app_epoch, target: state.target, task,
      name: agent.name, subject: it.title, text, href,
      reply: {...task, kind, choice, summary: short || 'Replied'}};
    await submitDelivery(deliveryKey, state, prefix + text, accept, key);
  });
  check.addEventListener('click', () => {
    if (sendEnabled(agent)) checkDelivery(deliveryKey, state, accept, 'Delivery uncertain');
  });
}

function renderTaskList(parent, items, panel, nested = false) {
  if (!items.length) return;
  const list = el('ul', 't-items' + (nested ? ' nest' : ''));
  const tipAgentId = panel === tip && tipTarget?.kind === 'agent' ? tipTarget.id : null;
  for (const it of items) {
    const sameAgent = Boolean(tipAgentId && it.agentId === tipAgentId);
    const key = ackItemKey(it);
    const agent = app.model.allById.get(it.agentId);
    const li = el('li', 'tier-item');
    li.dataset.itemKey = key;
    li.tabIndex = -1;
    syncCardRevision(it, key, pendingSends.get('task:' + key));
    if (isResolvedReply(it)) {
      li.classList.add('answered');
      li.append(...answeredTask(it, panel, agent, key));
    } else {
      li.classList.toggle('snoozed', !!it.snoozedUntil);
      const imminent = it.now_bucket === 1 && Number.isFinite(it.dueAt);
      const urgent = it.tier === 'now' && !it.snoozedUntil && (it.overdue || it.priority === 'high' || imminent);
      const state = pendingSends.get('task:' + key) || {keepFailed: true};
      const expandedSending = panel === tip ? tipExpandedSending : popExpandedSending;
      const sendingRow = el('button', 'ans-row sending-row');
      sendingRow.type = 'button';
      sendingRow.dataset.tierControl = 'sending:' + key;
      const icon = el('span', 'ans-ic sending-ic', '…');
      icon.setAttribute('aria-hidden', 'true');
      const title = el('span', 'ans-txt');
      title.appendChild(el('strong', '', app.ui.obfuscate ? '•••' : it.title));
      const chevron = el('span', 'ans-chevron', '⌄');
      chevron.setAttribute('aria-hidden', 'true');
      chevron.hidden = app.ui.obfuscate;
      sendingRow.append(icon, title, el('span', 'sending-status', 'Sending…'), chevron);
      const row = el('div', 'tier-item-row');
      li.append(sendingRow, row);
      function syncSending(check) {
        const active = isMinimizedSending(state);
        const open = active && !app.ui.obfuscate && expandedSending.has(key);
        const wasActive = li.classList.contains('sending');
        const wasOpen = li.classList.contains('sending-open');
        const wasHidden = row.hidden;
        li.classList.toggle('sending', active);
        li.classList.toggle('sending-open', open);
        li.classList.toggle('urgent', urgent && !active);
        sendingRow.disabled = app.ui.obfuscate;
        sendingRow.setAttribute('aria-expanded', String(open));
        if (active) sendingRow.hidden = false;
        if (active && !open && row.contains(document.activeElement)) {
          (sendingRow.disabled ? li : sendingRow).focus({preventScroll: true});
        }
        row.hidden = active && !open;
        if (row.hidden && snoozePicker && row.contains(snoozePicker.picker)) closeSnoozePicker(false);
        if (!active && wasActive && document.activeElement === sendingRow) {
          (check?.isConnected && !check.hidden && !check.disabled ? check : li).focus({preventScroll: true});
        }
        sendingRow.hidden = !active;
        if (wasHidden && !row.hidden) syncBodyExpanders(panel);
        if ((active !== wasActive || open !== wasOpen) && li.isConnected && !panel.hidden && panel === tip && tipTarget) {
          placeTip(tipTarget);
        }
      }
      sendingRow.addEventListener('click', () => {
        if (!expandedSending.delete(key)) expandedSending.add(key);
        syncSending();
      });
      // Title first, quiet controls top-right, then the chips under the title.
      const header = el('div', 'tier-item-header'), head = el('div', 'tier-item-head');
      head.appendChild(el('div', 't-reason', it.title));
      const controls = itemControls(it, li, {inlineReply: true});
      if (controls) head.appendChild(controls);
      header.appendChild(head);
      const chips = taskChips(it, sameAgent);
      if (chips.hasChildNodes()) header.appendChild(chips);
      row.appendChild(header);
      const body = taskBody(it, panel);
      if (body) row.appendChild(body);
      if (!app.ui.obfuscate && it.image?.url) row.appendChild(taskImage(it.image, key));
      if (!app.ui.obfuscate && it.impact) {
        const prose = el('span');
        prose.append(el('strong', '', 'Impact: '), appendLinkedText(el('span'), it.impact));
        row.appendChild(el('div', 'impact-stripe')).appendChild(prose);
      }
      state.render = () => syncSending();
      renderTaskReply(row, it, panel, agent, key, state, syncSending);
      state.render();
    }
    if (it.nestedChildren?.length) renderTaskList(li, it.nestedChildren, panel, true);
    list.appendChild(li);
  }
  parent.appendChild(list);
}

function renderTipTier({nowItems, ackItems, laterItems, comingItems, teamItems}, mode) {
  if (mode === 'fyi') {
    renderAckSection(tip, ackItems, true, false);
    return;
  }
  const {topNow, topLater} = topUserItems(nowItems, laterItems);
  const tray = el('div', 't-tray');
  if (mode === 'now') {
    tip.append(tierHeading('Now', activeNowCount(topNow)), tray);
    renderTaskList(tray, topNow, tip);
    return;
  }
  tip.append(tierHeading('Backlog', topLater.length), tray);
  renderTaskList(tray, topLater, tip);
  for (const [items, cls, label] of [[comingItems, 'coming-sec', 'Coming once others deliver'], [teamItems, 'team-sec', 'Team open']]) {
    if (!items?.length) continue;
    const details = tierDetails(cls, label, items.length);
    details.addEventListener('toggle', () => { if (details.open) syncBodyExpanders(tip); });
    renderTaskList(details, items, tip);
    tray.appendChild(details);
  }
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

function hasBacklog(agent, topLater) {
  return topLater.length > 0 || (agent.comingItems?.length || 0) > 0 || (agent.teamItems?.length || 0) > 0;
}

function defaultAgentTipMode(agent) {
  const {topNow, topLater} = topUserItems(agent.nowItems, agent.laterItems);
  if (activeNowCount(topNow) > 0) return 'now';
  if (agent.ackItems?.length) return 'fyi';
  if (hasBacklog(agent, topLater)) return 'later';
  return 'details';
}

function resolveAgentTipMode(agent, mode) {
  if (mode === 'tasks') return topUserItems(agent.nowItems, agent.laterItems).topNow.length ? 'now' : 'later';
  if (mode == null || mode === 'all' || (mode === 'chat' && !sendEnabled(agent)) ||
      (mode === 'subagents' && !agent.subagents.length)) return defaultAgentTipMode(agent);
  return mode;
}

function tipTabs(agentObj, activeMode, current = null) {
  const {topNow, topLater} = topUserItems(agentObj.nowItems, agentObj.laterItems);
  const nowCount = activeNowCount(topNow), fyiCount = agentObj.ackItems?.length || 0;
  const canChat = sendEnabled(agentObj);
  const showBacklog = hasBacklog(agentObj, topLater) || activeMode === 'later';
  const showFyi = fyiCount > 0 || activeMode === 'fyi';
  const showNow = topNow.length > 0 || activeMode === 'now';
  const subs = agentObj.subagents.length;
  if (!canChat && !showBacklog && !showFyi && !showNow && !subs) return null;
  const backlogHigh = hasHighPriorityBacklog(topLater);
  const signature = JSON.stringify([activeMode, canChat, showBacklog, topLater.length, backlogHigh, showFyi, fyiCount, showNow, nowCount, subs]);
  if (current?.dataset.signature === signature) return current;

  const bar = el('div', 'tip-tabs');
  bar.dataset.signature = signature;
  bar.setAttribute('role', 'tablist');
  function addTab(mode, label, icon, count) {
    const btn = el('button', 'tip-tab t-' + mode);
    btn.type = 'button';
    btn.dataset.tipTab = mode;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(activeMode === mode));
    btn.classList.toggle('active', activeMode === mode);
    btn.classList.toggle('t-tier', mode !== 'chat');
    btn.classList.toggle('alert', mode === 'now' && count > 0);
    btn.classList.toggle('prio-high', mode === 'later' && backlogHigh);
    if (icon) btn.appendChild(icon());
    if (count == null) btn.append(label);
    else {
      btn.title = label;
      btn.setAttribute('aria-label', label + ' (' + count + ')' + (mode === 'later' && backlogHigh ? ', high priority' : ''));
      if (mode === 'subagents') btn.append(label + ' ');
      btn.appendChild(el('span', 'tip-tab-n', mode === 'subagents' ? '(' + count + ')' : String(count)));
    }
    btn.addEventListener('click', () => {
      if (activeMode === mode) return;
      const restoreFocus = mode !== 'chat' && document.activeElement === btn;
      keptId = agentObj.id;
      showTip({kind: 'agent', id: agentObj.id, mode});
      if (restoreFocus) tip.querySelector('[data-tip-tab="' + mode + '"]')?.focus({preventScroll: true});
    });
    bar.appendChild(btn);
  }
  if (canChat) {
    addTab('chat', 'Chat', chatIcon);
    const sep = el('span', 'tip-tabs-sep');
    sep.setAttribute('aria-hidden', 'true');
    bar.appendChild(sep);
  }
  // Urgency rises to the right: FYI, Backlog, then Now.
  if (showFyi) addTab('fyi', 'FYI', infoIcon, fyiCount);
  if (showBacklog) addTab('later', 'Backlog', backlogIcon, topLater.length);
  if (showNow) addTab('now', 'Now', bellIcon, nowCount);
  if (subs) addTab('subagents', 'Subagents', null, subs);
  addTab('details', 'Details');
  return bar;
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
  form.append(inputRow, statusRow);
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
      const focusedTab = tabs?.contains(document.activeElement) && document.activeElement.dataset.tipTab;
      if (nextTabs) {
        if (tabs) tabs.replaceWith(nextTabs);
        else subEl.after(nextTabs);
        if (focusedTab) {
          (nextTabs.querySelector('[data-tip-tab="' + focusedTab + '"]') || nextTabs.querySelector('.active'))
            ?.focus({preventScroll: true});
        }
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
    sendBtn.disabled = busy || !!state.request || tooLong || !input.value.trim();
    checkBtn.hidden = !state.uncertain;
    checkBtn.disabled = busy;
    failOpen.hidden = !href || (!state.failed && !state.uncertain);
    notice.textContent = tooLong ? 'Over 8192 bytes' : state.notice || '';
    statusRow.hidden = !notice.textContent && checkBtn.hidden && failOpen.hidden;
    if (wasHidden !== statusRow.hidden) placeIfLive();
  }

  function fail(result) {
    state.notice = sendNotices.get(result?.reason?.code) || sendNotices.get(result?.status) || 'Not sent';
    state.failed = true;
    state.target = null;
  }

  async function resolve(silent = false) {
    if (!silent) {
      state.notice = 'Checking...';
      state.failed = false;
      state.render?.();
    }
    const lookup = { session_id: cur.id, workspace_id: cur.ws };
    if (cur.tab) lookup.tab_id = cur.tab;
    try {
      const result = await resolveSend(lookup);
      if (result?.target) {
        state.target = result.target;
        if (!silent) { state.notice = ''; state.failed = false; }
      } else if (!silent) {
        fail(result);
      }
    } catch (error) {
      if (!silent) {
        if (error?.status === 0 || error?.data?.error === 'direct send unavailable') fail({ status: 'app_unavailable' });
        else fail({ reason: { code: 'refused' } });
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
          at: request.at,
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
      item.type === 'out' ? ['o', item.entry.id, item.entry.at, item.entry.status, item.entry.subject || '']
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
          bubble.appendChild(el('span', 'chat-text', entry.text));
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
      if (!state.request && !state.busy) pendingSends.delete(key);
    }
    autosize();
    renderControls();
  });
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (state.uncertain) return;
    form.requestSubmit();
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const words = input.value;
    if (!sendEnabled(cur) || state.busy || state.request || !words.trim() ||
        new TextEncoder().encode(words).length > 8192) return;
    state.obfuscated = false;
    state.busy = true;
    state.render?.();
    if (!state.target) {
      if (state.resolving) await state.resolving;
      if (!state.target && miniChat === current && sendEnabled(cur)) await resolve(false);
    }
    if (miniChat !== current || !state.target || !sendEnabled(cur)) {
      state.busy = false;
      state.render?.();
      return;
    }
    state.request = {
      id: requestId(), epoch: state.target.app_epoch, target: state.target,
      name: cur.name, text: words, context: 'Agents Map', at: Date.now(),
    };
    state.draft = words;
    pendingSends.set(key, state);
    state.notice = 'Sending...';
    state.render?.();
    let result;
    try { result = await submitSend(state.request.id, state.target, words); }
    catch (error) {
      if ([400, 403, 415].includes(error.status)) {
        result = { accepted: false, reason: { code: error.data?.error === 'direct send unavailable'
          ? 'app_unavailable' : 'refused' } };
      }
    }
    if (result?.accepted === true) { await accept(result); return; }
    state.busy = false;
    if (!result || result.reason?.acceptance_unknown === true) {
      state.uncertain = true;
      state.notice = 'Delivery uncertain';
    } else {
      state.request = null;
      fail(result);
      if (state.render || app.ui.obfuscate || state.obfuscated) pendingSends.delete(key);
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
      fail(result);
      if (state.render || app.ui.obfuscate || state.obfuscated) pendingSends.delete(key);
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
  const receipt = shownReceipt(tip);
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
    const chat = sendButton(a, null, row);
    if (chat) {
      chat.dataset.tierControl = 'message:' + a.id;
      controls.appendChild(chat);
    }
    const href = agentLink(a);
    if (href) {
      const open = openRef(href, a.name);
      open.dataset.tierControl = 'open:' + a.id;
      controls.appendChild(open);
    }
    row.append(dot, cliTag(a.abbr || '–', a.cliClass), identity, percent, controls);
    if (receipt?.agentId === a.id && !receipt.itemKey) row.appendChild(sentReceiptEl(receipt));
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
  const receipt = shownReceipt(tip);
  if (receipt && !receipt.itemKey && receipt.agentId === agentObj?.id) tip.appendChild(sentReceiptEl(receipt));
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
  else if (agentObj && mode !== 'details') renderTipTier(agentObj, mode);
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
    if (['fyi', 'now', 'later', 'subagents'].includes(mode)) {
      tipRows(a.name, a.brain ? '' : agentSubEl(a), null, '', null, agentLink(a), a, mode);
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
    const href = agentLink(a);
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
  if (sameTarget && !(app.ui.obfuscate && !tipObfuscated) && holdingTaskPanel(tip)) {
    tipRefreshDeferred = true;
    return;
  }
  if (target.kind === 'agent' && target.mode === 'chat' && sameTarget && miniChat?.agentId === target.id && tip.contains(miniChat.form)) {
    // Keep the focused Mini Chat textarea intact during live refreshes.
    miniChat.sync(agent);
    placeTip(target);
    return;
  }
  if (composer?.panel === tip) {
    // Do not detach a focused textarea during live refresh.
    if (sameTarget && app.graph?.can_send && !app.ui.obfuscate &&
        (target.mode !== 'subagents' || app.model.allById.get(composer.agentId)?.subagentParent === agent)) {
      if (target.mode === 'subagents') tipRefreshDeferred = true;
      placeTip(target); return;
    }
    closeComposer(false);
  }
  const scrollTop = sameTarget ? tip.scrollTop : 0;
  const snapshot = sameTarget ? captureTierView(tip) : null;
  // Reset only the replacement list. A pending refresh must not move an open editor.
  if (snapshot && target.query !== tipTarget.query) snapshot.subScroll = 0;
  if (!sameTarget) {
    if (tip.contains(lightboxTrigger)) closeLightbox(false);
    tipPointerId = null;
    tipRefreshDeferred = false;
    tipExpandedAcks.clear();
    tipFreshUnseen.clear();
    tipExpandedBodies.clear();
    tipExpandedAnswered.clear();
    tipExpandedSending.clear();
    if (sentReceipt?.panel === tip) sentReceipt = null;
  }
  clearObfuscatedAcks();
  if (snoozePicker?.panel === tip) closeSnoozePicker(false);   // the card it belongs to is redrawn
  tipTarget = target;
  if (target.kind === 'agent' && target.mode === 'fyi' && agent?.unseenAcks) {
    // Preserve the row cues for this visit while the card and bar calm immediately.
    for (const it of agent.ackItems) if (!it.ackSeen) tipFreshUnseen.add(ackItemKey(it));
    markAckSeen(agent);
    agent.el?.querySelector('.ack-pill')?.classList.remove('unseen');
    renderBarTiers();
  }
  fillTip(target); tip.hidden = false; placeTip(target);
  tipObfuscated = !!app.ui.obfuscate;
  syncBodyExpanders(tip);
  tip.scrollTop = scrollTop;
  restoreTierView(tip, snapshot);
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
  if (tip.contains(lightboxTrigger)) closeLightbox(false);
  tipExpandedAnswered.clear();
  tipExpandedSending.clear();
  tipPointerId = null;
  tipRefreshDeferred = false;
  tipVolatile.clear();
  if (composer?.panel === tip) closeComposer(false);
  miniChat?.detach?.();
  miniChat = null;
  tip.classList.remove('mini-chat', 'has-tabs');
  tipExpandedAcks.clear();
  tipFreshUnseen.clear();
  tipExpandedBodies.clear();
  if (sentReceipt?.panel === tip) sentReceipt = null;
  tip.hidden = true;
  if (snoozePicker?.panel === tip) closeSnoozePicker(false);
  tip.textContent = '';
  tipTarget = null;
  keptId = null;
}

/* ---------- tier view state ---------- */
function captureTierView(parent) {
  const active = document.activeElement;
  return {
    ack: captureAckFocus(parent),
    subScroll: parent.querySelector('.subagent-list')?.scrollTop,
    tab: parent.contains(active) && active.dataset.tipTab,
    key: parent.contains(active) && active.dataset.tierControl,
    heading: parent.contains(active) && active.id,
    rowKey: parent.contains(active) && active.closest('.tier-item')?.dataset.itemKey,
    open: [...parent.querySelectorAll('details[open]')].map(node => node.className),
  };
}

function restoreTierView(parent, view) {
  if (!view) return;
  for (const node of parent.querySelectorAll('details')) node.open = view.open.includes(node.className);
  if (view.open.length) syncBodyExpanders(parent);
  const list = parent.querySelector('.subagent-list');
  if (list && view.subScroll) list.scrollTop = view.subScroll;
  if (view.ack) restoreAckFocus(parent, view.ack);
  else if (view.tab) parent.querySelector('[data-tip-tab="' + view.tab + '"]')?.focus({preventScroll: true});
  else if (view.key || view.heading || view.rowKey) {
    let candidate = view.key
      ? [...parent.querySelectorAll('[data-tier-control]')].find(node => node.dataset.tierControl === view.key)
      : view.heading ? $(view.heading) : null;
    // A formerly visible link can move below the body's clamp after a refresh.
    if (candidate?.matches('.inline-link') && candidate.tabIndex < 0) {
      candidate = candidate.closest('.tier-body.expandable');
    }
    if (candidate?.matches('.tier-body') && candidate.tabIndex < 0) candidate = null;
    if (candidate && (candidate.disabled || candidate.hidden || candidate.closest('[hidden]'))) candidate = null;
    const row = view.rowKey && [...parent.querySelectorAll('[data-item-key]')]
      .find(node => node.dataset.itemKey === view.rowKey);
    const fallback = parent === popover ? tierFocusTarget() : app.model.byId.get(tipTarget?.id)?.el;
    (candidate || row || fallback)?.focus({ preventScroll: true });
  }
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
}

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
  if (!panel.hidden) { renderHead(); renderTable(); }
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

/* ---------- popover: Backlog, FYI, Now, Save, Saves and Layouts ---------- */
const popover = $('popover');
let popoverTurn = 0;   // answers that arrive for an earlier opening are ignored
const tierButtons = { fyi: $('bar-fyi'), backlog: $('bar-backlog'), now: $('bar-now') };   // in visual order
let scopeLater = [], scopeAck = [], scopeNow = [], scopeAgents = [], scopeReady = false;

tip.addEventListener('pointerdown', e => {
  if (e.button === 0 && tipPointerId === null) tipPointerId = e.pointerId;
});
popover.addEventListener('pointerdown', e => {
  if (e.button === 0 && popPointerId === null && tierButtons[popover.dataset.kind]) popPointerId = e.pointerId;
});
for (const panel of [tip, popover]) {
  panel.addEventListener('focusout', e => {
    if (!e.target.matches('.card-note-in')) return;
    setTimeout(() => {
      if (panel === tip && tipRefreshDeferred) refreshTip();
      if (panel === popover && popRefreshDeferred) fillTierPopover();
    }, 0);
  });
}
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
  renderTierPill(backlog, backlogIcon, scopeLater.length, backlogHigh ? 'backlog, high priority' : 'backlog');
  renderTierPill(fyi, infoIcon, scopeAck.length, 'FYI');
  renderTierPill(now, bellIcon, activeNow, 'now');
  fyi.classList.toggle('unseen', scopeAck.some(it => !it.ackSeen));
  now.classList.toggle('alert', activeNow > 0);
  backlog.classList.toggle('prio-high', backlogHigh);
  backlog.hidden = !scopeLater.length;
  fyi.hidden = !scopeAck.length;
  now.hidden = !scopeNow.length;
  $('bar-tiers').hidden = backlog.hidden && fyi.hidden && now.hidden;
  $('bar-live').hidden = $('btn-active').hidden && $('bar-tiers').hidden;
  if (tierButtons[popover.dataset.kind]) fillTierPopover();
  if (Object.values(tierButtons).includes(focusedPill) && focusedPill.hidden && !popover.contains(document.activeElement)) {
    tierFocusTarget().focus({preventScroll: true});
  }
}


export function closePopover(restoreFocus = false) {
  if (popover.contains(lightboxTrigger)) closeLightbox(false);
  popExpandedAnswered.clear();
  popExpandedSending.clear();
  popPointerId = null;
  popRefreshDeferred = false;
  if (composer?.panel === popover) closeComposer(false);
  const kind = popover.dataset.kind;
  popExpandedAcks.clear();
  popExpandedBodies.clear();
  if (sentReceipt?.panel === popover) sentReceipt = null;
  popoverTurn++;
  popover.hidden = true;
  if (snoozePicker?.panel === popover) closeSnoozePicker(false);
  popover.textContent = '';
  popover.classList.remove('reordering');
  delete popover.dataset.kind;
  popover.removeAttribute('role');
  popover.removeAttribute('aria-labelledby');
  $('btn-layouts').setAttribute('aria-expanded', 'false');
  $('btn-stale-routes').setAttribute('aria-expanded', 'false');
  for (const button of Object.values(tierButtons)) button.setAttribute('aria-expanded', 'false');
  if (restoreFocus && kind === 'layouts') $('btn-layouts').focus();
  if (restoreFocus && kind === 'routes') ($('btn-stale-routes').hidden ? search : $('btn-stale-routes')).focus({ preventScroll: true });
  if (restoreFocus && tierButtons[kind]) tierFocusTarget(kind).focus({ preventScroll: true });
}

// Below its button: centred under a Live capsule pill (the capsule sits mid-bar), else left-aligned.
let popoverAnchor = null;
function placePopover(anchor) {
  popoverAnchor = anchor;
  const rect = anchor.getBoundingClientRect(), width = popover.offsetWidth;
  const want = anchor.closest('#bar-live') ? rect.left + rect.width / 2 - width / 2 : rect.left;
  popover.style.left = clamp(want, 8, window.innerWidth - width - 8) + 'px';
  popover.style.top = (rect.bottom + 6) + 'px';
}

// Text-size and viewport changes can affect panel position and body clamping.
export function replacePopover() {
  if (!popover.hidden && popoverAnchor?.isConnected && !popoverAnchor.hidden) placePopover(popoverAnchor);
  syncBodyExpanders(popover);
  if (!tip.hidden && tipTarget) {
    placeTip(tipTarget);
    syncBodyExpanders(tip);
  }
}

function openPopover(anchor) {
  closePopover();
  popover.hidden = false;
  placePopover(anchor);
}

function fillTierPopover() {
  if (!(app.ui.obfuscate && !popObfuscated) && (popPointerId !== null || holdingTaskPanel(popover)) && !popover.hidden && tierButtons[popover.dataset.kind]) {
    popRefreshDeferred = true;
    return;
  }
  popRefreshDeferred = false;
  if (snoozePicker?.panel === popover) closeSnoozePicker(false);   // the card it belongs to is redrawn
  if (composer?.panel === popover) {
    if (app.graph?.can_send && !app.ui.obfuscate) return;
    closeComposer(false);
  }
  const kind = popover.dataset.kind, fyi = kind === 'fyi', backlog = kind === 'backlog';
  const items = fyi ? scopeAck : backlog ? scopeLater : scopeNow;
  // The receipt for the last FYI keeps the popover open after its row is acknowledged.
  if (!items.length && !(fyi && shownReceipt(popover)?.ackIndex != null)) {
    closePopover(true);
    return;
  }
  const saved = captureTierView(popover), scrollTop = popover.scrollTop;
  popover.replaceChildren();
  popObfuscated = !!app.ui.obfuscate;
  if (fyi) renderAckSection(popover, items, false, true);
  else {
    const tray = el('div', 't-tray');
    const heading = backlog ? tierHeading('Backlog', items.length, 'tier-backlog')
                            : tierHeading('Now', activeNowCount(items), 'tier-now');
    popover.append(heading, tray);
    renderTaskList(tray, items, popover);
  }
  // A hidden pill has no box; keep the popover where it is.
  if (!tierButtons[kind].hidden) placePopover(tierButtons[kind]);
  syncBodyExpanders(popover);
  restoreTierView(popover, saved);
  popover.scrollTop = scrollTop;
}

export function openTierPopover(kind, anchor) {
  if (popover.dataset.kind === kind) { closePopover(true); return; }
  if (anchor.hidden) return;
  closeLightbox(false);
  hideTip();
  // Switching tiers keeps the dialog open, but starts the new tier at its heading.
  if (tierButtons[popover.dataset.kind]) {
    popPointerId = null;
    popRefreshDeferred = false;
    closeSnoozePicker(false);
    if (composer?.panel === popover) closeComposer(false);
    popExpandedAcks.clear();
    popExpandedBodies.clear();
    popExpandedAnswered.clear();
    popExpandedSending.clear();
    if (sentReceipt?.panel === popover) sentReceipt = null;
    tierButtons[popover.dataset.kind].setAttribute('aria-expanded', 'false');
    popover.replaceChildren();
    popover.scrollTop = 0;
  } else openPopover(anchor);
  popover.dataset.kind = kind;
  const heading = kind === 'fyi' ? 'tier-ack' : 'tier-' + kind;
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-labelledby', heading);
  anchor.setAttribute('aria-expanded', 'true');
  fillTierPopover();
  $(heading)?.focus({ preventScroll: true });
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
  return (app.graph?.agents || []).filter(a => !a.closed && !a.brain && a.ws && a.tab)
    .map(a => ({id: a.id, label: a.name + ' · ' + (spaces.get(a.ws) || 'workspace')}))
    .sort((a, b) => a.label.localeCompare(b.label) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
