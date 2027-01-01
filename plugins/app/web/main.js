// Start-up and the controls in the bar and on the keyboard.

import { app, INBOX_IN_CHAT, staleSnapshot } from './state.js';
import { $, TEXT_SIZE_KEY, applyTextSize, el, linkDestination, store, t3Env, textSize, uiScale } from './util.js';
import { applyView, fit, fitWindow, keepMoving, onViewportScopeChange } from './render.js';
import { boot, canEdit, changeLayout, changed, doFit, doPack, expireSnoozes, flushViewport, history, onLiveChange, rebuild, redraw, refresh, refreshFromServer, restoreMap, syncArrangement, selectNumberedView, setAutofit, setAutopack, setDark, setHover, setLinks, setLive, setPin, setRecent, syncThemeColor, zoomOutAll, zoomStepOut, zoomToGroup, zoomToSubgroup } from './actions.js';
import { endWhenStuck, idle } from './server.js';
import { activeQuery, applyFilter, closeConnectionBox, closeLightbox, closePopover, closeSearchResults, closeSnoozePicker, closeStage, groupByName, isActiveQuery, hideTip, initLegend, openDecideNext, openMapDetails, openTierPopover, renderBarTiers, openLayouts, openMapChat, openPresence, openRoutes, openSaveForm, openSaves, openSearchResults, openSettings, queryKey, refreshTip, renderIndex, renderView, replacePopover, slowLiveAway, syncSettings, syncTableSelection, toggleTable } from './panels.js';
import { clearAllFocusEphemeral, focusOwnsKeys, handleFocusKeydown, heldTopics, linkNotice, openLinkedCard, restoreFocusStage } from './focus.js';
import { registerInboxProjector } from './attention.js';
import { bootChatSettled, cancelChatDrag, handleChatKeydown, initChatWorkspace, onAutoDockChange, openSession, resetChatActivity, resizeChats, restoreChats, reviewOwnsEscape } from './chat_workspace.js';
import { projectInbox } from './inbox.js';
import { cancelDrag, closeMenu } from './interact.js';
import { closeDecorationSearch } from './decorations.js';
import { closeRoadmapDrawer, collapseRoadmapDrawer, expandRoadmapDrawer, fitDrawer, initDrawer, openRoadmapDrawer, resizeDrawer, restoreDrawer, setDrawerPreset, syncDrawerObfuscate } from './drawer.js';

// The map's counts know which chats hold a draft or a send, as the sidebar's do.
registerInboxProjector((model, opts) => projectInbox(model, {held: heldTopics(), ...opts}));

// Drawer width first, then floating chat overlays, then both cameras. Observers can report
// unchanged areas again, so only repaint a camera when its own area really changed.
let layoutFrame = 0, mapSize = '', reposition = false;
function requestLayout() {
  if (layoutFrame) return;
  layoutFrame = requestAnimationFrame(() => {
    layoutFrame = 0;
    resizeDrawer();
    resizeChats();
    fitDrawer();
    const stage = $('stage'), index = $('index');
    if (!app.model || !stage.clientWidth) return;
    const size = [stage.clientWidth, stage.clientHeight, index.classList.contains('collapsed') ? 0 : index.offsetWidth,
      $('table-panel').offsetWidth, uiScale()].join();
    if (size !== mapSize) {
      mapSize = size;
      if (app.ui.autofit || app.ui.view.auto) fit(false, false);
      else applyView(false);
    }
    if (reposition) { reposition = false; replacePopover(); }
  });
}
initDrawer(requestLayout);
initChatWorkspace(requestLayout);
const measure = new ResizeObserver(requestLayout);
for (const id of ['workspace', 'stage', 'index', 'table-panel', 'roadmap-drawer', 'roadmap-tab', 'split-resizer']) measure.observe($(id));
const changes = new MutationObserver(requestLayout);
changes.observe(document.documentElement, {attributes: true, attributeFilter: ['style', 'class']});
changes.observe($('table-panel'), {attributes: true, attributeFilter: ['hidden']});
changes.observe($('index'), {attributes: true, attributeFilter: ['class']});

const search = $('search');
const obfuscationKey = 'agents-map.obfuscate.v1';
const autoDockKey = 'agents-map.auto-dock.v1';
const brandName = document.querySelector('meta[name=agents-map-brand]')?.content || '';
const hasSwitcher = !!document.querySelector('#bar-left .view-switch');
function applyObfuscation(obfuscate) {
  const wasObfuscated = app.ui.obfuscate;
  app.ui.obfuscate = obfuscate;
  document.documentElement.toggleAttribute('data-obfuscate', obfuscate);
  for (const id of ['bar-brand', 'first-run-brand']) {
    const mark = $(id);
    if (mark) mark.hidden = obfuscate;
  }
  if (!hasSwitcher) document.title = !obfuscate && brandName ? 'minibrain Map · ' + brandName : 'minibrain Map';
  if (obfuscate || wasObfuscated) window.dispatchEvent(new Event('agents-obfuscate-change'));
}
applyObfuscation(document.documentElement.hasAttribute('data-obfuscate') || store('local', obfuscationKey) === true);

/* ---------- remembered preferences ---------- */
// Only the theme and the text size are cached here for first paint.
const savedTheme = store('local', 'agents-map.theme.v1');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
syncThemeColor();
let textSizeNow = textSize();
applyTextSize(textSizeNow);
app.ui.indexCollapsed = store('local', 'agents-map.index.v2') === true;
app.ui.legendOpen = store('local', 'agents-map.legend.v1') === true;
app.ui.autoDock = store('local', autoDockKey) === true;
app.ui.sort = store('session', 'agents-map.sort.v2') || app.ui.sort;
app.ui.pin = store('session', 'agents-map.pin.v2');
search.value = store('session', queryKey()) || '';

/* ---------- bar ---------- */
// Most controls need a drawn map; until the first load succeeds only Refresh and Theme act.
function ready(run) { return function () { if (canEdit()) run(); }; }

const bar = $('bar'), barToggle = $('bar-toggle'), barItems = $('bar-items');
const barKey = 'agents-map.bar.v1';
function renderBar(open) {
  bar.classList.toggle('collapsed', !open);
  barToggle.textContent = open ? '▴' : '▾';
  barToggle.setAttribute('aria-expanded', String(open));
}
renderBar(store('local', barKey) === true);
function setBarOpen(open) {
  closePopover();
  store('local', barKey, open);
  renderBar(open);
  requestLayout();
}
barToggle.addEventListener('click', () => setBarOpen(bar.classList.contains('collapsed')));
barItems.addEventListener('focusin', function (e) {
  if (bar.classList.contains('collapsed') &&
      e.target.getBoundingClientRect().bottom > barItems.getBoundingClientRect().bottom + 1) setBarOpen(true);
});

/* ---------- View panel ---------- */
function toggleView(open) {
  const panel = $('view-panel');
  panel.hidden = open === undefined ? !panel.hidden : !open;
  $('btn-view').setAttribute('aria-expanded', String(!panel.hidden));
}
$('btn-view').addEventListener('click', function () { renderView(); toggleView(); });
document.addEventListener('pointerdown', function (e) { if (!e.target.closest('#view')) toggleView(false); }, true);
renderView();
function setObfuscation(obfuscate) {
  if (app.ui.obfuscate === obfuscate) return;
  closeSearchResults();
  closeMenu();   // its labels, and a name being typed in it, may be private
  if (!obfuscate) closeStage();   // while names are still masked: closing the inbox would drop the images kept
  applyObfuscation(obfuscate);
  if (obfuscate) clearAllFocusEphemeral();
  closeSnoozePicker(false);
  // A query written for the normal view may itself contain a private name.
  search.value = store('session', queryKey()) || '';
  closeStage();
  closePopover();
  syncSettings();
  if (app.model) rebuild();
  else renderView();
  syncDrawerObfuscate();
}
$('opt-obfuscate').addEventListener('change', function () {
  const obfuscate = $('opt-obfuscate').checked;
  store('local', obfuscationKey, obfuscate);
  setObfuscation(obfuscate);
});
function setAutoDock(on, persist = true) {
  const next = !!on;
  if (persist) store('local', autoDockKey, next);
  if (app.ui.autoDock === next) { renderView(); return; }
  app.ui.autoDock = next;
  renderView();
  onAutoDockChange(next);
}
$('opt-auto-dock').addEventListener('change', function () {
  setAutoDock($('opt-auto-dock').checked);
});
window.addEventListener('storage', e => {
  if ((e.key === obfuscationKey || e.key === null) && store('local', obfuscationKey) === true) setObfuscation(true);
  if (e.key === autoDockKey || e.key === null) setAutoDock(store('local', autoDockKey) === true, false);
});
$('opt-links').addEventListener('change', function () { setLinks($('opt-links').value); });
$('opt-recent').addEventListener('change', function () { setRecent($('opt-recent').checked); });
$('opt-autopack').addEventListener('change', ready(function () { setAutopack($('opt-autopack').checked); }));
$('opt-autofit').addEventListener('change', ready(function () { setAutofit($('opt-autofit').checked); }));
$('opt-live').addEventListener('change', function () { setLive($('opt-live').checked); });

/* ---------- Live: poll while the page is visible ---------- */
// One poll at a time, each scheduled when the last one ends. An unchanged map costs an
// empty 304; errors back off (2, 4, 8, 10 s) until the first success. After a slow answer the
// next poll waits three times as long as it took, up to 10 s: a busy Mac is not made busier.
const LIVE_MS = 1000, AWAY_LIVE_MS = 5000, MAX_BACKOFF_MS = 10000;
function liveInterval() { return slowLiveAway() ? AWAY_LIVE_MS : LIVE_MS; }
let liveTimer = 0, liveErrors = 0, liveCtrl = null;
function agentsVisible() { return !document.hidden && !document.documentElement.classList.contains('show-journeys'); }
function liveWanted() { return !!app.ui.live && agentsVisible(); }
function scheduleLive(delay) {
  clearTimeout(liveTimer);
  liveTimer = liveWanted() ? setTimeout(liveTick, delay) : 0;
}
async function liveTick() {
  liveTimer = 0;
  if (!liveWanted() || liveCtrl) return;   // a poll still running schedules the next one
  if (!app.model) { scheduleLive(LIVE_MS); return; }   // the first load is not done yet
  if (staleSnapshot()) resetChatActivity();
  // A stuck server aborts with its own reason, so refresh() reports it; Live off or a hidden page aborts plainly.
  const ctrl = liveCtrl = new AbortController(), unwatch = endWhenStuck(ctrl);
  // Deliberately waiting for a zoom to finish is not a slow server.
  let began = performance.now(), ok = false;
  try { ok = await refresh({ live: true, signal: ctrl.signal, onDeferred: ms => { began += ms; } }); }
  catch (e) { ok = false; }
  finally { unwatch(); liveCtrl = null; }
  const timedOut = ctrl.signal.reason?.name === 'TimeoutError';
  if (ctrl.signal.aborted && !timedOut) { if (!liveTimer) scheduleLive(0); return; }   // stopped (or restarted) by the switch
  liveErrors = ok && !timedOut ? 0 : liveErrors + 1;
  const baseInterval = liveInterval();
  if (!liveTimer) scheduleLive(Math.min(Math.max(MAX_BACKOFF_MS, baseInterval),
    Math.max(baseInterval * 2 ** liveErrors, 3 * (performance.now() - began))));
}
// Follows the switch, however it changed, and the page's visibility.
function syncLive(delay = 0) {
  if (!liveWanted()) liveCtrl?.abort();
  if (!liveWanted()) { clearTimeout(liveTimer); liveTimer = 0; return; }
  liveErrors = 0;
  if (!liveCtrl) scheduleLive(delay);
}
onLiveChange(() => { resetChatActivity(); syncLive(); });
window.addEventListener('agents-presence-interval', () => syncLive(slowLiveAway() ? AWAY_LIVE_MS : 0));
window.setInterval(function () { if (agentsVisible() && !app.ui.live) expireSnoozes(); }, 60000);
$('btn-active').addEventListener('click', ready(function () {
  search.value = isActiveQuery(search.value.trim().toLowerCase()) ? '' : activeQuery();
  applyFilter();
}));
$('opt-dark').addEventListener('change', function () { setDark($('opt-dark').checked); });

/* ---------- Text size: panels and map labels, kept per browser ---------- */
const textSizeButtons = [...document.querySelectorAll('#view-panel .text-sizes button')];
function renderTextSize() {
  for (const b of textSizeButtons) b.setAttribute('aria-pressed', String(b.dataset.size === textSizeNow));
}
renderTextSize();
// persist: false when another tab already saved it (the storage event below).
function setTextSize(size, persist = true) {
  if (size === textSizeNow) return;
  textSizeNow = size;
  if (persist) store('local', TEXT_SIZE_KEY, size);
  applyTextSize(size);
  renderTextSize();
  if (!app.model) return;
  if (!$('tip').hidden) refreshTip();
  reposition = true;
  requestLayout();
}
for (const b of textSizeButtons) b.addEventListener('click', () => setTextSize(b.dataset.size));
window.addEventListener('storage', e => { if (e.key === TEXT_SIZE_KEY || e.key === null) setTextSize(textSize(), false); });
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { syncThemeColor(); if (app.model) redraw(); });
// The zoom path: Everything leaves a custom View, the View steps out of zoom, a group or subgroup
// zooms (or re-fits) there.
$('focus-title').addEventListener('click', function (e) {
  const crumb = e.target.closest('button.crumb');
  if (!crumb || !canEdit()) return;
  const {act, gid, sgid} = crumb.dataset;
  if (act === 'everything') selectNumberedView(app.layouts[0]);
  else if (act === 'view') zoomOutAll();
  else if (act === 'subgroup') zoomToSubgroup(gid, sgid);
  else zoomToGroup(gid);
});
$('btn-fit').addEventListener('click', ready(function () { doFit(); }));
$('btn-pack').addEventListener('click', ready(function () { doPack(); }));
$('btn-table').addEventListener('click', ready(function () { toggleTable(); }));
onViewportScopeChange(renderBarTiers);
for (const [kind, id] of [['now', 'bar-now'], ['backlog', 'bar-backlog'], ['fyi', 'bar-fyi'], ['unread', 'bar-replies']]) {
  const anchor = $(id);
  anchor.addEventListener('click', ready(() => openTierPopover(kind, anchor)));
}
$('btn-layouts').addEventListener('click', ready(() => {
  if ($('bar-popup').dataset.kind === 'layouts') closePopover(true);
  else openLayouts();
}));
$('btn-refresh').addEventListener('click', refreshFromServer);
$('btn-undo').addEventListener('click', function () { history('undo'); });
$('btn-redo').addEventListener('click', function () { history('redo'); });
$('btn-save').addEventListener('click', ready(() => {
  if ($('bar-popup').dataset.kind === 'save') closePopover(true); else openSaveForm();
}));
$('btn-saves').addEventListener('click', ready(() => {
  if ($('bar-popup').dataset.kind === 'saves') closePopover(true); else openSaves();
}));
// Settings work before any map is drawn: the first folder is added from an empty page.
$('btn-presence').addEventListener('click', function () {
  if ($('bar-popup').dataset.kind === 'presence') closePopover(true); else openPresence();
});
$('btn-settings').addEventListener('click', function () {
  if ($('bar-popup').dataset.kind === 'settings') closePopover(true); else openSettings();
});
$('btn-add-folder').addEventListener('click', function () { openSettings($('btn-add-folder'), { focus: 'folders', choose: true }); });
for (const focus of ['minibrain', 't3']) {
  const button = $('btn-' + focus + '-alert');
  button.addEventListener('click', () => {
    if (button.getAttribute('aria-expanded') === 'true') closePopover(true); else openSettings(button, {focus});
  });
}
$('btn-stale-routes').addEventListener('click', ready(function () {
  if ($('bar-popup').dataset.kind === 'routes') closePopover(true); else openRoutes();
}));
$('index-toggle').addEventListener('click', ready(function () {
  app.ui.indexCollapsed = !app.ui.indexCollapsed;
  store('local', 'agents-map.index.v2', app.ui.indexCollapsed);
  renderIndex();
  requestLayout();
}));
function renderLegend() {
  $('legend').classList.toggle('collapsed', !app.ui.legendOpen);
  $('legend-toggle').textContent = app.ui.legendOpen ? '▴' : '▾';
  $('legend-toggle').setAttribute('aria-expanded', String(app.ui.legendOpen));
}
renderLegend();
$('legend-toggle').addEventListener('click', function () {
  app.ui.legendOpen = !app.ui.legendOpen;
  store('local', 'agents-map.legend.v1', app.ui.legendOpen);
  renderLegend();
  requestLayout();
});
$('btn-group-prefix').addEventListener('click', ready(groupByName));
search.addEventListener('input', function () { applyFilter(); openSearchResults({typed: true}); });

function clearFilter() {
  if (search.value) { search.value = ''; applyFilter(); }
  if (document.activeElement === search) search.blur();
  if (app.model) { setPin(null); setHover(null); syncTableSelection(); }
}

/* ---------- keyboard ---------- */
const nextLinks = {never: 'active', active: 'hover', hover: 'always', always: 'never'};
const viewDigit = e => !e.altKey && !e.shiftKey && !e.isComposing && /^[1-9]$/.test(e.key);
const modifiedViewDigit = e => (e.metaKey || e.ctrlKey) && viewDigit(e);
const showingJourneys = () => document.documentElement.classList.contains('show-journeys');

function selectView(index) {
  const layout = app.layouts[index];
  if (!layout) return;
  closePopover(false);
  closeSearchResults();
  return selectNumberedView(layout);
}

export function hasViewIndex(index) {
  return app.model ? Boolean(app.layouts[index]) : null;
}

let viewRequest = 0;
export async function selectViewIndex(index) {
  const request = ++viewRequest;
  if (initialBoot) await initialBoot;
  if (request === viewRequest && !showingJourneys()) return selectView(index);
}

// The editor underneath may handle Escape before the map's bubbling shortcuts.
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || $('bar-popup').hidden ||
      showingJourneys() || $('task-lightbox').open) return;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat && !closeConnectionBox()) closePopover(true);
}, true);

document.addEventListener('keydown', function (e) {
  if (INBOX_IN_CHAT && (e.isComposing || e.keyCode === 229 || e.defaultPrevented)) return;
  if (e.key === 'Escape' && (cancelChatDrag() || closeLightbox())) { e.preventDefault(); return; }
  if (showingJourneys() || $('task-lightbox').open) return;
  const popupOpen = !$('bar-popup').hidden;
  if (!popupOpen && e.key !== 'Escape' && handleChatKeydown(e)) { e.preventDefault(); return; }
  if (modifiedViewDigit(e)) {
    if (e.defaultPrevented) return;
    e.preventDefault();
    if (!e.repeat) selectViewIndex(+e.key - 1);
    return;
  }
  const typing = (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') || e.target instanceof HTMLTextAreaElement ||
    e.target instanceof HTMLSelectElement || e.target.isContentEditable;
  if (e.key === 'Escape') {
    if (closeSearchResults()) { hideTip(); clearFilter(); return; }
    if (closeSnoozePicker()) { e.preventDefault(); return; }
    if (!$('view-panel').hidden) { toggleView(false); return; }
    const tipOpen = !$('tip').hidden, inTip = $('tip').contains(document.activeElement);
    hideTip();
    if (cancelDrag() || closeDecorationSearch() || closeMenu()) return;
    const controls = document.querySelector('.chat-control[aria-expanded=true]');
    if (controls) {
      e.preventDefault();
      controls.popoverTargetElement?.hidePopover();
      controls.focus({preventScroll: true});
      return;
    }
    // A preview, a filter or the Roadmap gets Escape before the window row.
    const chats = !inTip && !(e.target === search && search.value) && !e.target.closest?.('#roadmap-drawer');
    if (chats && !$('chat-slots').hidden) {
      if (e.repeat) return;
      const selection = window.getSelection();
      if (typing && e.target.selectionStart !== e.target.selectionEnd) {
        e.target.selectionStart = e.target.selectionEnd;
        e.preventDefault();
        return;
      }
      if (selection && !selection.isCollapsed) {
        selection.removeAllRanges();
        e.preventDefault();
        return;
      }
    }
    if (chats && INBOX_IN_CHAT && !reviewOwnsEscape() && handleChatKeydown(e)) { e.preventDefault(); return; }
    if (!$('popover').hidden && !$('popover').inert && (chats || !INBOX_IN_CHAT || focusOwnsKeys(e))) {
      if (!handleFocusKeydown(e, true)) closeStage(true);
      if (INBOX_IN_CHAT) e.preventDefault();
      return;
    }
    if (chats && handleChatKeydown(e)) { e.preventDefault(); return; }
    if (closeRoadmapDrawer()) return;
    // With nothing else to close, Escape steps out of a zoom one level: subgroup, group, View.
    if (!tipOpen && !search.value && e.target !== search && !app.ui.pin && app.ui.zoom && zoomStepOut(true)) return;
    // Escape clears the filter from anywhere, not only while the box has focus.
    clearFilter();
    return;
  }
  if (!popupOpen && e.key === 'Tab' && handleFocusKeydown(e)) return;
  if (typing) return;
  if (!popupOpen && handleFocusKeydown(e)) return;
  // Undo only when there is a step to take back (or an unsaved change), redo only when one waits.
  const canUndo = app.undo || app.unsaved, canRedo = app.redo && !app.unsaved;
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
    e.preventDefault();
    if (e.shiftKey ? canRedo : canUndo) history(e.shiftKey ? 'redo' : 'undo');
    return;
  }
  if (!e.metaKey && !e.ctrlKey && viewDigit(e)) {
    e.preventDefault();
    if (e.repeat) return;
    const layout = app.layouts[+e.key - 1];
    if (layout) selectNumberedView(layout);
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'r' || e.key === 'R') { refreshFromServer(); return; }
  if (!app.model) return;
  const inTable = e.target instanceof Element && e.target.closest('#table-panel');
  if (e.key === 'ArrowLeft' && !inTable) { e.preventDefault(); if (canUndo) history('undo'); }
  else if (e.key === 'ArrowRight' && !inTable) { e.preventDefault(); if (canRedo) history('redo'); }
  else if (e.key === '/') { e.preventDefault(); search.focus(); search.select(); }
  else if ((e.key === 'f' || e.key === 'F') && canEdit()) doFit();
  else if ((e.key === 'p' || e.key === 'P') && canEdit()) doPack();
  else if (e.key === 'd' || e.key === 'D') { if (openDecideNext()) e.preventDefault(); }
  else if (e.key === 'i' || e.key === 'I') { if (openMapDetails()) e.preventDefault(); }
  else if (e.key === 'c' || e.key === 'C') { if (openMapChat()) e.preventDefault(); }
  else if (e.key === 't' || e.key === 'T') toggleTable();
  else if (e.key === 'l' || e.key === 'L') setLinks(nextLinks[app.ui.links]);
});

window.addEventListener('resize', () => { reposition = true; requestLayout(); });

async function syncOnFocus() {
  if (!agentsVisible() || !app.model) return;
  flushViewport();
  await idle();
  return syncArrangement();
}
window.addEventListener('focus', syncOnFocus);
function syncAgentsVisibility() {
  if (agentsVisible()) {
    keepMoving();
    syncOnFocus();
    if (!app.ui.live) expireSnoozes();
  } else flushViewport();
  syncLive();   // paused while hidden; on return, poll at once
}
document.addEventListener('visibilitychange', syncAgentsVisibility);
window.addEventListener('agents-view-change', function () {
  closeSearchResults();
  syncAgentsVisibility();
});

// Keep the native address for copying, modified clicks and agents outside the map.
let navigation = 0;
function followLink(target, trigger = null) {
  if (!target?.card && !target?.agentId) return false;
  const request = ++navigation;
  if (!app.model || (app.ui.obfuscate && (trigger || target.card))) return true;
  if (target.card) {
    openLinkedCard(target.card, trigger, () => request === navigation);
    return true;
  }
  const id = target.agentId, agent = app.model.allById.get(id);
  if (target.env && t3Env(agent) !== target.env) return false;
  if (trigger && app.model.winById.has(agent?.ws) && openSession(id, trigger)) return true;
  if (!target.map) return false;
  if (trigger && agent) linkNotice('Chat unavailable');
  else if (app.model.byId.has(id)) {
    setPin({kind: 'agent', id});
    syncTableSelection();
  } else linkNotice('Agent not found');
  return true;
}

document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const link = event.target.closest('a.inline-link');
  if (link && followLink(linkDestination(link.href), link)) event.preventDefault();
});

/* ---------- go ---------- */
const entryURL = new URL(location.href);
// The address only navigates. Only a click in the card may ask Agent for a connection.
function showAgentSettings() {
  if (location.pathname !== '/' || location.hash !== '#connect-minibrain-agent') return false;
  window.history.replaceState(window.history.state, '', location.pathname + location.search);
  window.dispatchEvent(new Event('agents-url-change'));
  if (!app.ui.obfuscate && !app.graph?.demo && app.graph?.minibrain_agent) {
    openSettings($('btn-settings'), {focus: 'minibrain'});
  }
  return true;
}
function entryTarget(url) {
  const open = url.searchParams.get('open');
  if (open) return /^web\+minibrain:\/\//i.test(open) ? linkDestination(open) : null;
  const agentId = url.searchParams.get('agent');
  if (agentId && app.model?.byId.has(agentId)) return {agentId, map: true};
  return linkDestination(url.href);
}
let pendingLaunch = null, launchSeq = 0;
async function openLaunchUrl(href) {
  let url;
  try { url = new URL(href, location.origin); } catch { return; }
  if (url.origin !== location.origin || url.pathname !== '/') return;
  if (url.hash === '#connect-minibrain-agent') {
    if (showingJourneys()) $('journeys-frame')?.dispatchEvent(new Event('show-agents'));
    if (!app.ui.obfuscate && !app.graph?.demo && app.graph?.minibrain_agent) {
      openSettings($('btn-settings'), {focus: 'minibrain'});
    }
    return;
  }
  const seq = ++launchSeq;
  const initialTarget = entryTarget(url);
  if (!initialTarget) return;
  if (showingJourneys()) $('journeys-frame')?.dispatchEvent(new Event('show-agents'));
  if (!app.graph?.demo) {
    try { await refresh(); } catch { /* fall back to the current map model */ }
  }
  if (seq !== launchSeq) return;
  followLink(entryTarget(url) || initialTarget);
}
if (typeof window !== 'undefined' && window.launchQueue?.setConsumer) {
  window.launchQueue.setConsumer(params => {
    const href = params?.targetURL;
    if (!href) return;
    if (initialBoot) {
      if (href !== entryURL.href) pendingLaunch = href;
      return;
    }
    void openLaunchUrl(href);
  });
}
window.addEventListener('hashchange', () => { if (!initialBoot) showAgentSettings(); });
initLegend();
// Back to where the page was before it loaded itself again. What has gone meanwhile is left out.
async function restorePlace() {
  for (const restore of [restoreMap, restoreDrawer, restoreChats, restoreFocusStage]) {
    try { await restore(); } catch (error) { console.error(error); }   // the rest can still come back
  }
}
let initialBoot = boot().then(async function () {
  syncLive(liveInterval());   // the initial graph is already fresh
  if (store('session', 'agents-map.table.v2')) toggleTable(true);
  await restorePlace();
  if (showAgentSettings()) return;
  // Existing bookmarks can pin any map agent, including watched folders.
  const target = entryTarget(entryURL);
  if (location.href === entryURL.href && followLink(target)) {
    for (const key of ['card', 'agent', 'open']) entryURL.searchParams.delete(key);
    window.history.replaceState(null, '', entryURL);
    window.dispatchEvent(new Event('agents-url-change'));
  }
}, function (error) {
  const note = el('div', '', app.ui.obfuscate ? 'The map could not load' : 'The map could not load: ' + error.message);
  note.id = 'empty';
  $('stage').appendChild(note);
}).finally(() => {
  initialBoot = null;
  bootChatSettled();
  if (pendingLaunch) {
    const href = pendingLaunch;
    pendingLaunch = null;
    void openLaunchUrl(href);
  }
});

window.agents_map = { app: app, rebuild: rebuild, refresh, idle: idle, history: history, changed: changed, changeLayout, fitWindow: fitWindow, openRoadmapDrawer, closeRoadmapDrawer, collapseRoadmapDrawer, expandRoadmapDrawer, setDrawerPreset };   // for the page checks and the console
