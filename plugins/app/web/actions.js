// What the map can do, as functions the input handlers call: refresh, record a
// change, undo, tidy, pin. Each keeps the drawing, the panels and the server in step.

import { app, currentLayout, findSubgroup, hiddenWindows, membership, topLevelIds, visible } from './state.js';
import { el, store } from './util.js';
import { snoozeExpired } from './attention.js';
import { boxIds, bridgeActivity, buildModel, compareSubagents, folderBoxesChanged, heatOf, layoutName, linkActivity, pctOf, refreshSearchNames, subgroupViewName } from './model.js';
import { conflicts } from './grid.js';
import { openMembers, packAll, packMembers, placeMissing, removeFromMap, restoreToMap, scene, sceneConflicts, tidyAll, tidyMembers } from './layout.js';
import { ackItems, catalogue, changeFolders, commit, commitLayout, commitSettings, discover, dismissTaskRequest, fetchGraph, forgetWindow, getSave, idle, loadArrangement, restoreSave, retryUnsaved, undoReply, step } from './server.js';
import { applyView as applyCamera, cancelViewTransition, captureViewTransition, playViewTransition, fit, fitChangedBounds, fitGroup, fitWindow, pendingWheelZoom, refreshHighlight, refreshZoom, renderAll, restoreView, soloView, sync, targetAgents, updateChipContext, viewportScope, visibleArea, WARN, CRIT, zoomFitScale, reducedMotion } from './render.js';
import { applyFilter, hasFilterQuery, renderAge, renderPanels, renderStatus, renderView, refreshTip, closePopover, closeSearchResults, syncLayouts, updateTableVolatile, updateTipVolatile } from './panels.js';
import { isFocusStageOpen, syncFocusPendingAcks, syncFocusRunState } from './focus.js';
import { savedChats, restoreSavedChats } from './chat_workspace.js';
import { savedDecorations, restoreDecorations } from './decorations.js';
import { cancelDrag, closeMenu, reconcilePointer, refreshMenu } from './interact.js';
import { holdsReload, keepsPlace, noteClosedUnderFocus, placeOf, pruneClosedUnderFocus } from './reload.js';

let transition = false, recovering = false, historyPending = 0, dragTurn = 0, layoutTurn = 0;
export function canEdit() { return !!app.model && !transition && !recovering && !historyPending; }
let busy = false, refreshWanted = false, again = false, graphKey = '';
export let dragging = false;
export function setDragging(on) {
  dragging = on;
  if (on) dragTurn++;
  if (!on && refreshWanted) { refreshWanted = false; refresh(); }
}

let flashTimer = 0;
// action: [label, fn] for a button, or {label, href} for a link. A sensitive notice
// names private things and is not shown while obfuscated.
export function flash(text, action = null, duration = null, {sensitive = false} = {}) {
  app.flash = {text, action, sensitive};
  clearTimeout(flashTimer);
  flashTimer = setTimeout(function () { app.flash = null; renderStatus(); }, duration ?? (action === null ? 5000 : 15000));
  renderStatus();
}

// A card from a watched folder has no chat to open: the server shows its folder instead.
export async function revealFolder(windowId) {
  try { await changeFolders('reveal', {id: windowId}); }
  catch (e) { flash('Folder not revealed: ' + e.message); }
}

let ackQueue = Promise.resolve(), ackQueued = 0, ackNeedsRefresh = false;
let ackTurn = 0, appliedAckTurn = 0;
const pendingAckTurns = new Map();
const ackKey = ({source, id}) => source + '/' + id;


export function isAckPending(key) { return pendingAckTurns.has(key); }

function clearAppliedAcks(turn) {
  let changed = false;
  for (const [key, pendingTurn] of pendingAckTurns) {
    if (Number.isFinite(pendingTurn) && pendingTurn <= turn) {
      pendingAckTurns.delete(key);
      changed = true;
    }
  }
  if (changed) syncFocusPendingAcks();
  return changed;
}
// Resolves {saved, failed}: whether any item was saved, and whether saving failed (and said so).
// Both are false when the change was skipped. Silent skips the success notice (errors still show).
export async function changeAcks(items, undo = false, {silent = false} = {}) {
  if (!canEdit() || !items.length) return {saved: false, failed: false, savedKeys: []};
  if (!undo) {
    items = items.filter(item => {
      const key = ackKey(item);
      if (isAckPending(key)) return false;
      pendingAckTurns.set(key, Infinity);
      return true;
    });
    if (!items.length) return {saved: false, failed: false, savedKeys: []};
    syncFocusPendingAcks();
  }
  ackQueued++;
  const result = ackQueue.then(() => saveAcks(items, undo, silent));
  ackQueue = result.then(() => {}, () => {});
  return result;
}

// An answer or a question was sent and is on record: the map is read again, and what was read before that does not count.
export function replyRecorded() {
  ackTurn++;
  refresh();
}

export async function takeBackReply(payload) {
  if (!canEdit()) return {saved: false, failed: false};
  try {
    await undoReply(payload);
    replyRecorded();
    flash('Task reopened');
    return {saved: true, failed: false};
  } catch {
    flash('Could not reopen task');
    return {saved: false, failed: true};
  }
}

export async function dismissTaskMark(payload, undo = false) {
  if (!canEdit()) return {saved: false, failed: false, stale: false, code: ''};
  try {
    await dismissTaskRequest(payload, undo);
    replyRecorded();
    return {saved: true, failed: false, stale: false, code: ''};
  } catch (err) {
    const code = err?.data?.code || '';
    const stale = err?.status === 409 && code === 'task_stale';
    return {saved: false, failed: true, stale, code};
  }
}

function finishAck() {
  syncFocusPendingAcks();
  if (--ackQueued === 0 && ackNeedsRefresh) {
    ackNeedsRefresh = false;
    refresh();
  }
}

async function saveAcks(items, undo, silent) {
  if (!canEdit()) {
    if (!undo) for (const item of items) pendingAckTurns.delete(ackKey(item));
    finishAck();
    return {saved: false, failed: false, savedKeys: []};
  }
  clearTimeout(flashTimer);
  const saved = [];
  let failed = false;
  try {
    for (let i = 0; i < items.length; i += 500) {
      const batch = items.slice(i, i + 500);
      await ackItems(batch, undo);
      saved.push(...batch);
    }
  } catch (e) {
    failed = true;
  } finally {
    if (saved.length) {
      ackTurn++;
      ackNeedsRefresh = true;
      for (const item of saved) {
        const key = ackKey(item);
        if (!undo) pendingAckTurns.set(key, ackTurn);
        // An in-flight marker here belongs to an Ack queued after this Undo.
        else if (pendingAckTurns.get(key) !== Infinity) pendingAckTurns.delete(key);
      }
    }
    if (failed && !undo) {
      for (const item of items.slice(saved.length)) pendingAckTurns.delete(ackKey(item));
    }
    finishAck();
  }
  const undoItems = undo ? items.slice(saved.length) : saved;
  const action = undoItems.length ? [undo ? 'Retry' : 'Undo', () => changeAcks(undoItems, true)] : null;
  if (failed) flash(undo ? 'Could not undo acknowledgment' : 'Could not acknowledge', action);
  else if (undo) flash('Acknowledgment undone');
  else if (!silent) flash(saved.length === 1 ? 'Acknowledged' : 'Acknowledged ' + saved.length + ' items', action);
  return {saved: saved.length > 0, failed, savedKeys: saved.map(ackKey)};
}

let subgroupHome = null;   // {layout, group}: where the subgroup a View shows was at the last redraw
// Moved to another group, it is somewhere else on the map: the camera goes along.
function followSubgroup(layout) {
  const group = findSubgroup(layout.subgroup)?.g.id, was = subgroupHome;
  subgroupHome = group ? {layout: layout.id, group} : null;
  if (group && was?.layout === layout.id && was.group !== group) fit(false, canEdit());
}

function openItemKeys(model) {
  const keys = new Set();
  if (!model?.attention) return keys;
  for (const list of [model.attention.allNow, model.attention.allLater, model.attention.allAck, model.attention.allTeam]) {
    for (const it of list || []) keys.add(it.source + '/' + it.id);
  }
  return keys;
}

// The graph or the whole arrangement was replaced: build the model, give new windows
// a place, redraw everything. The one drawing path, used at start and by Refresh.
export function rebuild(focused, {adopted = false, autoPack = false, resetBaseline = false, resetPin = false,
                                  allowTransition = false, workspace = null} = {}) {
  const prevKeys = isFocusStageOpen() && app.model ? openItemKeys(app.model) : null;
  if (app.model) cancelDrag();   // drag holds objects of the model being replaced
  document.getElementById('empty')?.remove();   // left by a start that could not load, or by a View whose subgroup was gone
  if (applyView()) refresh();   // undo, a restore or another tab changed which agents to fetch (busy: fetched again afterwards)
  const layout = currentLayout();
  app.model = buildModel(app.graph, app.arr, layout, app.shared);
  // Resolve chats and Auto-dock against the restored windows, before drawing their decorations.
  if (workspace) restoreWorkspace(workspace);
  if (prevKeys) {
    const liveKeys = openItemKeys(app.model);
    pruneClosedUnderFocus(liveKeys);
    const closed = [];
    for (const k of prevKeys) if (!liveKeys.has(k)) closed.push(k);
    if (closed.length) noteClosedUnderFocus(closed);
  }
  // Measured now: once nodes are replaced, reading a size lays out the whole map before it is finished.
  const area = visibleArea(), {clientWidth, clientHeight} = document.getElementById('stage');
  const {saveChanged, seeds, patch} = placeMissing(area.w, area.h);
  let membersTidied = false;
  if (canEdit() && !app.unsaved) {
    if (sceneConflicts().total) {
      membersTidied = tidyMembers();
      const tidyPatch = tidyAll();
      Object.assign(patch.windows, tidyPatch.windows);
      if (Object.keys(tidyPatch.groups).length) {
        patch.groups = Object.assign(patch.groups || {}, tidyPatch.groups);
      }
    }
  }
  const writes = [];
  if (saveChanged) writes.push(discover(seeds));
  if (membersTidied) writes.push(commit('Tidy', false));
  if (Object.keys(patch.windows).length || (patch.groups && Object.keys(patch.groups).length)) writes.push(commitLayout(patch));
  const pin = app.ui.pin;
  if (pin && !targetAgents(pin).length && !(pin.kind === 'window' && app.model.winById.get(pin.id))) {
    app.ui.pin = null;   // not setPin: the new model is not drawn yet
    store('session', 'agents-map.pin.v2', null);
    flash('The pinned ' + pin.kind + ' is no longer shown');
  }
  // Draw the final state in one go: transitions would fade new nodes and filter classes in.
  const world = document.getElementById('world');
  world.classList.add('rebuilding');
  try {
    renderAll(focused, clientWidth, clientHeight);
    if (adopted || resetPin || autoPack) pinnedMove = null;
    if (adopted || resetBaseline) { lastGeometry = undefined; pendingGeometryPack = false; }
    const packed = packAuto({ force: autoPack, allowTransition: allowTransition || autoPack });
    if (packed) writes.push(packed);
    applyFilter();
    refitChangedMap();
    followSubgroup(layout);
    reconcilePointer();
    refreshTip();
    cardMultiHost = app.ui.multiHost;
    refreshMenu();
    void world.offsetWidth;   // commit final styles before re-enabling transitions
  } finally {
    world.classList.remove('rebuilding');
  }
  if (layout.subgroup && !findSubgroup(layout.subgroup)) {
    const note = el('div', '', 'Subgroup no longer exists');
    note.id = 'empty';
    document.getElementById('stage').appendChild(note);
  }
  renderPanels();
  window.dispatchEvent(new Event('agents-map-rebuilt'));
  for (const done of writes) showResult(done);
}

export function expireSnoozes() {
  if (!canEdit() || dragging) return false;
  const now = Date.now();
  if (!app.model.attention.allNow.some(it => it.snoozedUntil && it.snoozedUntil <= now) && !snoozeExpired(now)) return false;
  rebuild();
  return true;
}

// The arrangement changed in place (a move, a group, a link setting): redraw cheaply.
let tidying = false, lastGeometry, pendingGeometryPack = false, pinnedMove = null;

function packingGeometry() {
  const wins = app.model.wins
    .map(w => [w.id, w.wc, w.hc])
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const groups = app.arr.groups
    .map(g => [
      g.id,
      g.members.filter(id => app.model.winById.has(id)).sort(),
      (g.subgroups || [])
        .map(sg => [sg.id, sg.members.filter(id => app.model.winById.has(id)).sort()])
        .filter(([, members]) => members.length)
        .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
    ])
    .filter(([, members]) => members.length)
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return { layout: currentLayout().id, key: JSON.stringify([wins, groups]) };
}

// What packing keeps to: the zoom, or else the one subgroup this View shows; null for the whole View.
function packZoom(zoom = app.ui.zoom) {
  if (zoom) return zoom;
  const own = findSubgroup(currentLayout().subgroup);
  return own && {groupId: own.g.id, subgroupId: own.sg.id};
}

function packSelection(zoom) {
  if (!zoom?.subgroupId) return undefined;
  return { group: () => false, subgroup: id => id === zoom.subgroupId };
}

function packAuto({ force = false, manualMove = null, allowTransition = false, respectZoom = false } = {}) {
  if (manualMove) pinnedMove = manualMove;
  const before = lastGeometry, next = packingGeometry();
  const editable = canEdit() || (allowTransition && !!app.model && !recovering && !historyPending);
  // Boot, history, or an unreadable state sets a fresh baseline without packing.
  if (!app.ui.autopack || !editable) {
    lastGeometry = next;
    pendingGeometryPack = false;
    return null;
  }
  const sameLayout = before?.layout === next.layout;
  const geometryChanged = sameLayout && before.key !== next.key;
  if (app.unsaved) {
    if (force || manualMove || geometryChanged) pendingGeometryPack = true;
    return null;
  }
  lastGeometry = next;
  const shouldPack = force || !!manualMove || pendingGeometryPack || geometryChanged;
  const packMap = !respectZoom && (force || pendingGeometryPack || geometryChanged);
  pendingGeometryPack = false;
  if (!shouldPack) return null;
  const zoom = packZoom(packMap ? null : app.ui.zoom);
  return packPlacement(true, packSelection(zoom), zoom?.groupId || null, pinnedMove);
}
export function refitChangedMap() {
  if (app.ui.autofit && !dragging && !transition) fitChangedBounds();
}
// A View of one subgroup holds just its windows: when those change, the model has to follow.
function subgroupViewStale() {
  const id = currentLayout().subgroup;
  if (!id) return false;
  const members = new Set(findSubgroup(id)?.sg.members);
  return app.model.allWins.some(w => members.has(w.id) !== w.inView);
}

export function redraw({ manualMove = null } = {}) {
  if (expireSnoozes()) return;
  if (subgroupViewStale() || folderBoxesChanged(app.model, app.arr)) { rebuild(); return; }
  sync();
  refreshSearchNames(app.model, app.arr);
  let handled = false;
  if (app.tooClose && canEdit() && !app.unsaved && !tidying) {
    handled = doTidy();
  }
  const packed = packAuto({ manualMove });
  if (packed) showResult(packed);
  if (hasFilterQuery()) applyFilter();
  refitChangedMap();
  if (!handled || packed) renderPanels();
  syncCardHosts();
}

async function showResult(done) {
  const result = await done;
  if (result === 'conflict') {
    resetViewportTimer();
    rebuild(undefined, {adopted: true});
    restoreView();
    flash('Layout changed in another tab; reloaded');
  }
  renderPanels();
  return result;
}

export async function retry() {
  const result = await showResult(retryUnsaved());
  if (result === 'ok') redraw();
  return result;
}

export function changed(label, full, seeds, opts) {
  const done = showResult(commit(label, false, {seeds}));
  if (full) rebuild(); else redraw(opts);
  return done;
}

export function layoutChanged(patch, opts) {
  const done = showResult(commitLayout(patch));
  redraw(opts);
  return done;
}

function uniqueViewName(base) {
  const names = new Set(app.layouts.map(l => l.name));
  let name = base.slice(0, 80);
  for (let n = 2; names.has(name); n++) {
    const suffix = ' ' + n;
    name = base.slice(0, 80 - suffix.length) + suffix;
  }
  return name;
}

/* ---------- zoom: one group or subgroup alone, for this tab only ---------- */
function zoomChanged(moveCamera, glide) {
  cancelViewTransition();
  refreshZoom(moveCamera, glide);   // the camera moves in the same frame as the zoom change
  applyFilter();   // the filter's count and the table cover only what is shown
  syncLayouts();
  syncCardHosts();
}

// The open card and Focus Stage mark an agent's app only while the map shows more than one. A rebuild draws both anew anyway.
let cardMultiHost = false;
function syncCardHosts() {
  if (cardMultiHost === app.ui.multiHost) return;
  cardMultiHost = app.ui.multiHost;
  refreshTip();
  syncFocusRunState();
}

// Zoom fits glide the camera; reduced motion snaps it.
const fitZoom = (persist = !app.ui.zoom) => fit(!reducedMotion(), persist);

// The camera saved when the first zoom level was entered from the whole View.
function rootPrevView(z) {
  while (z?.prev) z = z.prev;
  return z?.prevView || null;
}

// Puts back the camera saved before zooming in, or fits when there is none or it was fitting.
function restoreZoomCamera(saved) {
  const animate = !reducedMotion();
  if (!saved || saved.auto) { fit(animate, !app.ui.zoom); return; }
  Object.assign(app.ui.view, {k: saved.k, tx: saved.tx, ty: saved.ty, auto: false});
  applyCamera(animate);
  if (app.ui.zoom) app.ui.zoom.fitK = zoomFitScale();
  else persistViewport();
}

function autoPackScope(zoom = app.ui.zoom) {
  pinnedMove = null;
  if (!app.ui.autopack || !canEdit() || app.unsaved) return false;
  zoom = packZoom(zoom);
  const packed = packPlacement(true, packSelection(zoom), zoom?.groupId || null, null);
  if (!packed) return false;
  if (hasFilterQuery()) applyFilter();
  showResult(packed);
  renderPanels();
  return true;
}

// Shows one group (or one of its subgroups) alone and fits it. In a View that is that one
// group already, only a subgroup zooms; the group itself just fits. Each zoom remembers the
// zoom and camera it came from, so zooming out goes back to exactly that.
export function zoomTo(groupId, subgroupId = null) {
  if (!canEdit() || !app.arr.groups.some(g => g.id === groupId)) return;
  if (currentLayout().subgroup) { setHover(null); zoomOutAll(); return; }   // one subgroup is the whole View: fit it
  const cur = app.ui.zoom, baseSolo = cur ? cur.baseSolo : soloView();
  setHover(null);
  if (baseSolo && !subgroupId) {
    const saved = cur ? rootPrevView(cur) : null;
    const packed = autoPackScope(null);
    app.ui.zoom = null;
    zoomChanged(() => (packed ? fitZoom(true) : restoreZoomCamera(saved)));
    return;
  }
  if (cur && cur.groupId === groupId && cur.subgroupId && !subgroupId) {
    // Up from a subgroup to its group.
    if (cur.prev && cur.prev.groupId === groupId && !cur.prev.subgroupId) {
      const saved = cur.prevView;
      const packed = autoPackScope(cur.prev);
      app.ui.zoom = cur.prev;
      zoomChanged(() => (packed ? fitZoom(false) : restoreZoomCamera(saved)));
    } else {
      const next = {groupId, subgroupId: null, fitK: app.ui.view.k, baseSolo, prev: null, prevView: cur.prevView};
      autoPackScope(next);
      app.ui.zoom = next;
      zoomChanged(() => fitZoom(false));
    }
    return;
  }
  let prev, prevView;
  if (!cur) { prev = null; prevView = {...app.ui.view}; }
  else if (cur.groupId === groupId && !cur.subgroupId && subgroupId) { prev = cur; prevView = {...app.ui.view}; }
  else if (cur.groupId === groupId && (cur.subgroupId === subgroupId || (cur.subgroupId && subgroupId))) {
    prev = cur.prev; prevView = cur.prevView;
  } else { prev = null; prevView = rootPrevView(cur); }
  const next = {groupId, subgroupId, fitK: app.ui.view.k, baseSolo, prev, prevView};
  autoPackScope(next);
  app.ui.zoom = next;
  zoomChanged(() => fitZoom(false));
}
export function zoomToGroup(groupId) { zoomTo(groupId); }
export function zoomToSubgroup(groupId, subgroupId) { zoomTo(groupId, subgroupId); }

// What a zoom showed went into another group, or out of one, and the map was redrawn. Shows it
// alone where it is now; zooming out gives back the camera from before `prior`, the zoom at the
// time of the change. Where this View does not show it, that camera comes back at once.
export function followZoom(prior, groupId, subgroupId = null) {
  if (!prior || !canEdit()) return;
  const saved = rootPrevView(prior), g = app.arr.groups.find(g => g.id === groupId);
  const target = subgroupId ? g?.subgroups?.find(sg => sg.id === subgroupId) : g;
  app.ui.zoom = null;   // the redraw may have stepped it up to the group left behind
  if (target && !currentLayout().subgroup && openMembers(target).length && (subgroupId || !soloView())) {
    zoomTo(groupId, subgroupId);
    app.ui.zoom.prevView = saved;
  } else zoomChanged(() => restoreZoomCamera(saved));
}

// Back to the whole View and the camera from before zooming in, unless `fitting` is false.
export function zoomOutAll(fitting = true) {
  if (!canEdit()) return;
  if (app.ui.zoom) {
    const saved = rootPrevView(app.ui.zoom);
    app.ui.zoom = null;
    zoomChanged(() => { if (fitting) restoreZoomCamera(saved); });
  } else if (fitting) fitZoom(true);
}

// One level back, to the zoom and camera from before the last zoom in. Without `fitting` the
// camera stays where the user zoomed out to and the neighbours fade back in around it.
export function zoomStepOut(fitting = true) {
  const z = app.ui.zoom;
  if (!z || !canEdit()) return false;
  const saved = z.prevView;
  app.ui.zoom = z.prev || null;
  zoomChanged(() => {
    if (fitting) restoreZoomCamera(saved);
    else if (app.ui.zoom) app.ui.zoom.fitK = zoomFitScale();
  });
  return true;
}

export function createBoxView(name, id) {
  const include = boxIds(app.model.winById.get(id) || {id});
  return changeLayout('create', {source_id: currentLayout().id, name: uniqueViewName(name), include});
}

// A View of one subgroup, kept by its id: it follows the subgroup through renames and moves.
export function createSubgroupView(found) {
  return changeLayout('create', {source_id: currentLayout().id, name: uniqueViewName(subgroupViewName(found)), subgroup: found.sg.id});
}

export async function setBoxHidden(kind, id, hidden) {
  if (!canEdit() || app.unsaved) return;
  const layout = currentLayout();
  if (layout.subgroup) return;   // it shows its subgroup and nothing else
  if (visible(layout, id) !== hidden) return;
  const ids = boxIds(app.model.winById.get(id) || {id});
  if (layout.id === 'main') {
    const include = topLevelIds().filter(key => !ids.includes(key));
    const result = await changeLayout('create', {source_id: 'main', name: uniqueViewName('Custom'), include}, {fit: false});
    if (result === 'ok') flash('Created view "' + layoutName(currentLayout()) + '"', null, null, {sensitive: true});
    return;
  }
  const include = layout.include = hidden ? layout.include.filter(key => !ids.includes(key)) : [...layout.include, id];
  showResult(commitLayout({include}));
  rebuild();
  if (hidden) return;
  if (kind === 'group') {
    const group = app.arr.groups.find(g => g.id === id);
    if (group) fitGroup(group, true);
  } else {
    const win = app.model.winById.get(id);
    if (win) fitWindow(win, true);
  }
}

export function setLinkOverride(kind, ids, value) {
  const patch = Object.fromEntries(ids.map(id => [id, value]));
  Object.assign(currentLayout().links[kind], patch);
  return layoutChanged({links: {[kind]: patch}});
}

let viewTimer = 0, sendViewport = null;
function resetViewportTimer() {
  clearTimeout(viewTimer);
  viewTimer = 0;
  sendViewport = null;
}
export function persistViewport(debounce = false) {
  if (app.ui.zoom) return;   // a zoom is for this tab only; the View keeps its own camera
  resetViewportTimer();
  const layout = currentLayout();
  if (!layout) return;
  const viewport = layout.viewport = {...app.ui.view};
  sendViewport = () => {
    resetViewportTimer();
    if (currentLayout() === layout) showResult(commitLayout({viewport}));
  };
  if (debounce) viewTimer = setTimeout(sendViewport, 500);
  else sendViewport();
}
export function flushViewport() {
  if (sendViewport) sendViewport();
}

// A camera still to be saved is saved now. A reload waits for that, and for a notice in the bar to go by itself.
holdsReload(() => {
  const moved = !!viewTimer;
  flushViewport();
  return moved || dragging || (!!app.model && !canEdit()) || !!app.flash;
});
// The View and its camera are on the server. A zoom is this page's own, and so is a camera moved with Auto-fit on.
keepsPlace('map', () => app.model && {layout: currentLayout().id, zoom: app.ui.zoom, view: app.ui.view});
export function restoreMap() {
  const place = placeOf('map');
  if (!place || place.layout !== currentLayout().id) return;
  app.ui.zoom = place.zoom;
  zoomChanged(() => {
    if (place.view.auto) fit(false, false);
    else {
      Object.assign(app.ui.view, place.view);
      applyCamera(false);
    }
  }, false);
}

export async function syncArrangement() {
  if (transition || dragging || historyPending || viewTimer || app.unsaved) return;
  const made = dragTurn, outgoing = currentLayout()?.id;
  try {
    const changed = await loadArrangement(() => !transition && !dragging && !historyPending && !viewTimer && made === dragTurn);
    if (changed && app.graph) {
      if (outgoing !== currentLayout().id) { layoutTurn++; closePopover(); app.ui.zoom = null; }
      rebuild(undefined, {adopted: true});
      restoreView();
    }
    const recovered = recovering;
    recovering = false;
    if (recovered && appliedAckTurn !== ackTurn) refresh();
    if (changed || app.ui.refreshError) {
      app.ui.refreshError = null;
      if (app.model) renderPanels();
    }
  } catch (e) {
    app.ui.refreshError = e.message;
    if (app.model) renderPanels();
  }
}

export async function refreshFromServer() {
  flushViewport();
  await idle();
  await syncArrangement();
  if (!recovering && currentLayout()) { applyView(); return refresh(); }
}

export function selectNumberedView(layout) {
  if (layout.id !== app.settings.current) return changeLayout('select', {layout_id: layout.id});
  if (!canEdit() || app.unsaved) return;
  cancelViewTransition();
  cancelDrag();
  autoPackScope(null);
  if (app.ui.zoom) {
    app.ui.zoom = null;
    zoomChanged(() => fitZoom(true));
  } else fitZoom(true);
}

export async function changeLayout(op, fields = {}, {fit: fitOnCreate = true} = {}) {
  if (!canEdit() || app.unsaved) return 'dropped';
  cancelViewTransition();
  transition = true;
  cancelDrag();
  closeMenu();
  closePopover();
  closeSearchResults();
  flushViewport();
  layoutTurn++;
  const result = await catalogue({op, ...fields});
  const loaded = result === 'ok' || result === 'conflict';
  const fitting = result === 'ok' && (op === 'select' || (op === 'create' && fitOnCreate));
  const switching = op !== 'rename' && op !== 'reorder';
  if (loaded && switching) app.ui.zoom = null;
  const snapshot = fitting ? captureViewTransition() : null;
  if (loaded) rebuild(snapshot?.focused, {
    autoPack: result === 'ok' && op === 'select',
    resetBaseline: !(result === 'ok' && op === 'select'),
    resetPin: switching,
  });
  recovering = result === 'failed';
  transition = false;
  if (fitting) {
    fit(false);
    playViewTransition(snapshot);
  } else if (result === 'ok' && op === 'create' && !app.ui.autofit) {
    app.ui.view.auto = false;
    applyCamera(false);
    persistViewport();
  } else if (loaded) restoreView();
  renderPanels();
  if (app.ui.recent !== lastRecent || appliedAckTurn !== ackTurn) refresh();
  return result;
}

const HIDDEN_LIMIT = 500;   // as the server's
const tooManyHidden = () => flash('Too many removed windows: restore some in Settings, Hidden');

// A removal emptied the zoomed group or subgroup, and the redraw stepped out of it: the camera steps out too.
function followRemoval(prior) {
  const now = app.ui.zoom;
  if (!prior || now === prior) return;
  const saved = !now ? rootPrevView(prior) : now === prior.prev ? prior.prevView : null;   // null fits
  zoomChanged(() => restoreZoomCamera(saved));
  if (!viewportScope().winIds.size) fitZoom();   // that camera showed only what is gone
}

// A closed window is forgotten. An open one would come back with the next refresh, so it is kept off the map by its ID.
export async function removeWindow(w) {
  const cur = app.model?.winById.get(w.id), zoom = app.ui.zoom;
  if (!canEdit() || !cur) return;
  if (!cur.closed) {
    if (hiddenWindows().length + boxIds(cur).length > HIDDEN_LIMIT) { tooManyHidden(); return; }
    removeFromMap(cur);
    const done = changed('Removed ' + cur.sourceName, true);
    followRemoval(zoom);
    await done;
    return;
  }
  if (app.unsaved) return;
  transition = true;
  layoutTurn++;
  flushViewport();
  let result;
  try {
    result = await showResult(forgetWindow(w.id, 'Removed ' + w.sourceName));
    if (result === 'ok') rebuild(undefined, { allowTransition: true });
    if (result === 'failed') flash('Could not remove window');
  } finally {
    transition = false;
    if (result === 'ok') followRemoval(zoom);
    refitChangedMap();
    refresh();
  }
}

export function savedWorkspace({forUndo = false} = {}) {
  return {chats: savedChats(forUndo), decorations: savedDecorations()};
}

const captureWorkspace = () => savedWorkspace({forUndo: true});

function restoreWorkspace({chats, decorations}) {
  restoreDecorations(decorations);
  restoreSavedChats(chats);
}

export async function restoreNamedSave(id, name) {
  if (!canEdit() || app.unsaved) return;
  transition = true;
  cancelDrag();
  flushViewport();
  try {
    await idle();
    if (app.unsaved) return;
    const {save, workspace} = await getSave(id);
    const members = membership(save.groups), previous = membership(app.shared.groups);
    for (const w of app.model.allWins) {
      const old = app.shared.windows[w.id];
      if (!old || save.windows[w.id]) continue;
      const item = save.windows[w.id] = {...old};
      if (!members.has(w.id) || members.get(w.id) !== previous.get(w.id)) {
        delete item.dx; delete item.dy;
      }
    }
    // A removed window the save does not know stays off the map.
    const hidden = hiddenWindows(), off = hidden.filter(id => !save.windows[id] && !members.has(id));
    if (off.length) save.hidden_windows = [...new Set([...(save.hidden_windows || []), ...off])];
    if (save.hidden_windows?.length > HIDDEN_LIMIT) { tooManyHidden(); return; }
    const result = await showResult(restoreSave(save, 'Restored "' + name + '"', workspace ? captureWorkspace : null));
    // The write can succeed even if loading the new boxes has to wait for recovery.
    if (result === 'ok') {
      app.arr.returning = new Set(hidden);   // those the save shows; rebuild leaves out the rest
      app.ui.zoom = null;
      rebuild(undefined, { resetBaseline: true, resetPin: true, workspace });
      restoreView();
    } else if (result === 'failed' && !app.unsaved) {
      recovering = true;
      if (workspace) restoreWorkspace(workspace);
    }
  } catch (e) { flash('Not restored: ' + e.message); }
  finally { transition = false; renderPanels(); if (app.ui.recent !== lastRecent || appliedAckTurn !== ackTurn) refresh(); }
}

// What a redraw depends on. Timestamps and token counts move on every Live poll; they count
// only where they change the drawing's structure or tiers: context ring presence and colour,
// heat, whether or which way a link moves, and a waiting or failed agent's attention mark.
function computeGraphKey(graph) {
  const generated = graph.generated, heat = new Map();
  const agents = graph.agents.map(function (raw) {
    const { last, state_at, step_key, used, replies, ...agent } = raw;
    const pct = pctOf(raw), h = heatOf(raw, generated);
    const marked = raw.stale !== true && (String(raw.state).indexOf('waitingFor') === 0 || raw.state === 'failed' || raw.state === 'error');
    heat.set(raw.id, h);
    return Object.assign(agent, { _hasPct: pct != null, _pctTier: pct == null ? 0 : pct >= CRIT ? 2 : pct >= WARN ? 1 : 0,
      _heat: h, _mark: marked ? state_at ?? null : null });
  });
  const links = graph.links.map(({ wake, watch, attn, msg, ...link }) =>
    Object.assign(link, { activity: linkActivity({ wake, watch, attn, msg, talk: link.talk }, { heat: heat.get(link.t) }, generated) }));
  const bridges = graph.bridges?.map(raw => {
    const { a_to_b, b_to_a, ...bridge } = raw;
    return Object.assign(bridge, { activity: bridgeActivity(raw, { heat: heat.get(raw.b) }, graph) });
  });
  return JSON.stringify(Object.assign({}, graph, { generated: 0, agents, links, bridges, threads: undefined, inbox: undefined, operator_presence: undefined }));   // updated in place
}

// Whether moving the snapshot time alone changes an agent's heat or a link's activity.
function thresholdsMoved(graph, before, after) {
  const heat = new Map();
  for (const raw of graph.agents) {
    const h = heatOf(raw, after);
    if (h !== heatOf(raw, before)) return true;
    heat.set(raw.id, h);
  }
  return graph.links.some(raw => linkActivity(raw, { heat: heat.get(raw.t) }, after) !== linkActivity(raw, { heat: heat.get(raw.t) }, before)) ||
    !!graph.bridges?.some(raw => bridgeActivity(raw, { heat: heat.get(raw.b) }, graph, after) !== bridgeActivity(raw, { heat: heat.get(raw.b) }, graph, before));
}

// Only times and counts changed: update the drawn model and the text that shows them, in place.
function showVolatile(graph) {
  const m = app.model;
  if (graph) {
    m.inbox = graph.inbox ?? null;
    const resort = new Set();
    for (const raw of graph.agents) {
      const a = m.allById.get(raw.id);
      if (!a) continue;
      const before = a.pct;
      if (a.subagentParent && a.last !== raw.last) resort.add(a.subagentParent);
      a.last = raw.last; a.state_at = raw.state_at;
      a.step_key = !app.ui.obfuscate && !graph.demo && raw.step_key ? raw.step_key : null;
      a.used = raw.used; a.pct = pctOf(raw);
      a.replies = !app.ui.obfuscate && Array.isArray(raw.replies) ? raw.replies.filter(n => typeof n === 'number' && Number.isFinite(n)) : [];
      updateChipContext(a, before);
    }
    // Keep the browser in recency order without replacing chips on each Live tick.
    for (const parent of resort) parent.subagents.sort(compareSubagents);
  }
  m.generated = app.graph.generated;
  updateTipVolatile();
  updateTableVolatile();
  if (graph) window.dispatchEvent(new Event('agents-map-volatile'));
  renderAge();
  renderStatus();
}

// After a change to what the server collects: a load that began before it must not be drawn.
export function refreshAfterChange() {
  refreshSeq++;
  return refresh();
}

let lastRecent, lastPresence, lastEtag = null, refreshSeq = 0, againManual = false;
let loading = null;   // the load under way, which ends after the one that follows it
let resumeLive = null;

// A Live redraw can replace thousands of nodes. Wait for a short gesture to
// finish, but never block a manual refresh or starve Live during a long pinch.
async function deferLive(zoom, signal, onDeferred) {
  const began = performance.now();
  let timer;
  const interrupted = new Promise(resolve => {
    resumeLive = resolve;
    timer = setTimeout(resolve, 1000);
    signal?.addEventListener('abort', resolve);
  });
  await Promise.race([zoom, interrupted]);
  signal?.removeEventListener('abort', resumeLive);
  clearTimeout(timer);
  resumeLive = null;
  onDeferred?.(performance.now() - began);
}

// Resolves false when the server could not be reached or answered with an error, else true
// (also for a skipped or aborted load). Live polls pass live: no busy blink, conditional GET.
export async function refresh({ live = false, signal = null, onDeferred } = {}) {
  if (transition || recovering || !currentLayout()) return true;
  if (dragging) { refreshWanted = true; return true; }
  if (busy) {   // asked again while loading: load once more afterwards (a Live poll needs no second load)
    if (live) return true;
    again = againManual = true;
    resumeLive?.();
    document.getElementById('btn-refresh').classList.add('busy');
    return loading;
  }
  return loading = load(live, signal, onDeferred);
}

// Restore removed folders on new activity, without widening the user's chosen view.
// An existing run on first load, or one the user just hid, is not a new start.
const filteredTurns = new Map();
function newlyActiveFolders(next, recent) {
  const before = app.graph;
  if (!hiddenWindows().length || !before || next.demo) { filteredTurns.clear(); return []; }
  if (!canEdit() || app.unsaved) return [];
  const hidden = new Set(hiddenWindows()), restore = new Set();
  const active = a => a && (a.state === 'running' || String(a.state).startsWith('waitingFor'));
  const previous = new Map((before.bridges || []).map(b => [b.id, b.last_at]));
  const priorAgents = new Map(before.agents.filter(a => hidden.has(a.ws)).map(a => [a.id, a]));
  // Keep just the run identity when Recent filters out an active tab. A new
  // chat first seen when Recent comes back on still counts as new activity.
  if (!recent) {
    for (const a of priorAgents.values()) {
      if (active(a) && !a.stale && a.host !== 't3code') filteredTurns.set(a.id, a.active_turn_id);
      else filteredTurns.delete(a.id);
    }
  }
  const delivered = new Set();
  for (const b of next.bridges || []) {
    if (b.last_status === 'delivered' && !b.env_mismatch && !b.pending_from &&
        b.last_at >= before.generated && b.last_at > (previous.get(b.id) || 0)) {
      delivered.add(b.a);
      delivered.add(b.b);
    }
  }
  for (const a of next.agents) {
    if (!hidden.has(a.ws) || a.closed || a.stale || a.brain || a.subagent_of) continue;
    const prior = priorAgents.get(a.id);
    // Back-to-back turns can start between two polls without an intervening idle state.
    const wasActive = prior ? active(prior) : filteredTurns.has(a.id);
    const turn = prior ? prior.active_turn_id : filteredTurns.get(a.id);
    const newTurn = turn && a.active_turn_id && turn !== a.active_turn_id;
    if (wasActive && active(a) && !newTurn) continue;
    if (delivered.has(a.id) || (active(a) && (!prior?.stale || newTurn))) restore.add(a.ws);
  }
  if (recent) filteredTurns.clear();
  return [...restore];
}

async function load(live, signal, onDeferred) {
  busy = true;
  const button = document.getElementById('btn-refresh');
  if (!live) button.classList.add('busy');
  const recent = app.ui.recent, first = !app.model, layoutId = currentLayout().id, turn = layoutTurn;
  const ackVersion = ackTurn, seq = ++refreshSeq;
  // Only a Live poll of the very document drawn now may be answered "unchanged".
  const presence = app.graph?.operator_presence;
  const etag = live && !first && app.graph && recent === lastRecent && appliedAckTurn === ackVersion && presence === lastPresence ? lastEtag : null;
  let ok = true, settled = false;
  try {
    const res = await fetchGraph(recent, { etag, signal });
    const zoom = live && !againManual && !signal?.aborted && pendingWheelZoom();
    if (zoom) await deferLive(zoom, signal, onDeferred);
    signal?.throwIfAborted();
    if (seq !== refreshSeq) { /* a newer load answers */ }
    // A presence write replaces the object. A poll already in flight may still carry the old state.
    else if (ackVersion !== ackTurn || presence !== app.graph?.operator_presence) again = true;
    else if (transition || recovering || turn !== layoutTurn || layoutId !== currentLayout().id || recent !== app.ui.recent) {
      if (lastRecent !== app.ui.recent) again = true;
    }
    else if (dragging) refreshWanted = true;
    else if (res.status === 304) {
      app.ui.refreshError = null;
      const before = app.graph.generated, generated = res.generated || Math.floor(Date.now() / 1000);
      app.graph.generated = generated;
      if (thresholdsMoved(app.graph, before, generated)) {
        graphKey = computeGraphKey(app.graph);
        rebuild();
      } else showVolatile(null);
    } else {
      const graph = res.data;
      lastRecent = recent;
      appliedAckTurn = ackVersion;
      lastEtag = res.etag || null;
      lastPresence = graph.operator_presence;
      app.ui.refreshError = null;
      const key = computeGraphKey(graph), talked = JSON.stringify(graph.threads) !== JSON.stringify(app.graph?.threads);
      const inboxChanged = JSON.stringify(graph.inbox ?? null) !== JSON.stringify(app.graph?.inbox ?? null);
      const returning = newlyActiveFolders(graph, recent);
      app.graph = graph;
      if (first || key !== graphKey || returning.length) {
        graphKey = key;
        if (returning.length) {
          restoreToMap(returning);
          changed('Restored active ' + (returning.length === 1 ? 'folder' : 'folders'), true);
        } else rebuild();
        if (first) restoreView();
      } else {
        showVolatile(graph);
        settled = talked || inboxChanged;   // something new in a conversation or inbox: panels and chip counters update in place
      }
      settled = clearAppliedAcks(appliedAckTurn) || settled;
    }
  } catch (e) {
    lastEtag = null;
    // A Live poll that timed out is an error (shown, and Live backs off); one cancelled
    // because Live was turned off or the page hidden is not.
    const timedOut = !!signal?.aborted && signal.reason?.name === 'TimeoutError';
    if (timedOut || (e.name !== 'AbortError' && !signal?.aborted)) {
      ok = false;
      clearAppliedAcks(ackVersion);
      if (!transition && !recovering && turn === layoutTurn && layoutId === currentLayout().id) {
        app.ui.refreshError = timedOut ? 'request timed out' : e.message;
      }
    }
  }
  busy = false;
  expireSnoozes();
  button.classList.remove('busy');   // also set by a request to load again, which sets it anew
  // After a Live poll the panels are up to date: a redraw drew them. Refresh, and an FYI settled since, draw them again.
  if (settled || !live || !app.model) renderPanels();
  else { renderAge(); renderStatus(); }
  if (again) {
    const manual = againManual;
    again = againManual = false;
    return refresh(manual ? {} : { live: true, signal, onDeferred });
  }
  return ok;
}

export async function boot() {
  await loadArrangement();
  applyView();   // before the first fetch, so it already asks for the arrangement's set of agents
  await refresh();
  if (!app.model) throw new Error(app.ui.refreshError || 'no data');
}

export async function history(kind) {
  if (!app.model || transition || recovering || app.unsaved && kind !== 'undo') return;
  flushViewport();
  historyPending++;
  cancelDrag();
  try {
    const {result, workspace} = await step(kind, captureWorkspace);
    if (result === 'failed') { flash('Could not load the server state'); return; }
    if (result === 'dropped') return;
    pinnedMove = null;
    rebuild(undefined, { resetBaseline: true, workspace });
    restoreView();
    if (result === 'discarded') flash('The change that was not saved was taken back');
    if (result === 'conflict') flash('Layout changed in another tab; reloaded');
    if (result === 'ok') refresh();
  } finally { historyPending--; }
}

export function doTidy(only = null) {
  if (!canEdit() || !app.tooClose || tidying) return false;
  tidying = true;
  try {
    // Capture shared offsets before moving any layout anchors. Both writes use the
    // same queue; Retry sees the complete optimistic arrangement if either fails.
    const membersTidied = tidyMembers(only);
    const saved = membersTidied ? commit('Tidy', false) : null;
    const patch = !only || (membersTidied && conflicts(scene()).external.size) ? tidyAll() : {groups: {}, windows: {}};
    const hasMoves = Object.keys(patch.groups).length || Object.keys(patch.windows).length;
    if (!membersTidied && !hasMoves) return false;
    const moved = hasMoves ? commitLayout(patch) : null;
    sync();
    if (hasFilterQuery()) applyFilter();
    renderPanels();
    if (saved) showResult(saved);
    if (moved) showResult(moved);
    return true;
  } finally {
    tidying = false;
  }
}

export function doFit() {
  if (app.tooClose && canEdit() && !app.unsaved && doTidy(app.ui.zoom?.groupId || null)) {
    const packed = packAuto({ force: true, respectZoom: true });
    if (packed) {
      if (hasFilterQuery()) applyFilter();
      showResult(packed);
    }
  }
  fit(true);
}

export function doPack(auto = false) {
  if (!canEdit() || (auto && app.unsaved)) return false;
  if (!auto) pinnedMove = null;
  const zoom = packZoom();
  const saved = packPlacement(auto, packSelection(zoom), zoom?.groupId || null, auto ? pinnedMove : null);
  if (saved && hasFilterQuery()) applyFilter();
  if (!auto) fit(true);
  else if (saved) refitChangedMap();
  if (!saved) return false;
  renderPanels();
  showResult(saved);
  return true;
}

function packPlacement(auto, selection, zoomed = app.ui.zoom?.groupId, pinned = auto ? pinnedMove : null) {
  const patch = { groups: {}, windows: {} };
  const merge = p => {
    Object.assign(patch.groups, p.groups);
    Object.assign(patch.windows, p.windows);
  };
  let membersMoved = false;
  // Zoomed in: pack only within the group shown; tidy neighbours only for collisions.
  if (app.tooClose) {
    if (tidyMembers(zoomed)) membersMoved = true;
    if (!zoomed || (membersMoved && conflicts(scene()).external.size)) merge(tidyAll());
  }
  if (packMembers(zoomed, selection, pinned)) {
    membersMoved = true;
    if (conflicts(scene()).external.size) merge(tidyAll());
  }
  if (!zoomed) merge(packAll(pinned));
  const hasLayoutMoves = !!(Object.keys(patch.groups).length || Object.keys(patch.windows).length);
  if (!membersMoved && !hasLayoutMoves) return null;
  const saved = commit(auto ? 'Auto-pack' : 'Pack', false, { layoutPatch: hasLayoutMoves ? patch : null });
  sync();
  lastGeometry = packingGeometry();
  return saved;
}

export function setPin(pin) {
  app.ui.pin = pin;
  store('session', 'agents-map.pin.v2', pin);
  if (app.model) refreshHighlight();
}

export function togglePin(pin) {
  const now = app.ui.pin;
  setPin(now && now.kind === pin.kind && now.id === pin.id ? null : pin);
}

export function setHover(hover) {
  const now = app.ui.hover;
  if (dragging && hover) return false;   // nothing lights up while a box is being moved
  if ((now && now.kind) === (hover && hover.kind) && (now && now.id) === (hover && hover.id)) return false;
  app.ui.hover = hover;
  refreshHighlight();
  return true;
}

/* ---------- View ---------- */
export function syncThemeColor() {
  document.getElementById('theme-color').content = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();
}

export function currentView() { return {...currentLayout().switches}; }

// Live polling (main.js) follows app.ui.live however it changes: the switch, undo, another tab.
let liveListener = null;
export function onLiveChange(fn) { liveListener = fn; }

export function applyView() {
  const recent = app.ui.recent, wasLive = app.ui.live, {live, theme} = app.settings;
  Object.assign(app.ui, currentView(), {live});
  if (app.ui.live !== wasLive && liveListener) liveListener(app.ui.live);
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  store('local', 'agents-map.theme.v1', theme);
  syncThemeColor();
  return app.ui.recent !== recent;
}

function setView(key, value) {
  if (!canEdit()) { renderView(); return; }
  const patch = {[key]: value};
  const global = key === 'live' || key === 'theme';
  Object.assign(global ? app.settings : currentLayout().switches, patch);
  const refetch = applyView();
  if (global) { showResult(commitSettings(patch)); redraw(); }
  else layoutChanged({switches: patch});
  if (refetch) refresh();   // turning Live on polls at once (onLiveChange)
}

export function setLinks(mode) { setView('links', mode); }
export function setLive(on) { setView('live', on); }
export function setRecent(on) { setView('recent', on); }
export function setAutopack(on) {
  if (!canEdit()) { renderView(); return; }
  pinnedMove = null;
  if (!on) { setView('autopack', false); return; }
  setView('autopack', true);
  doPack(true);
}
export function setAutofit(on) {
  if (!canEdit()) { renderView(); return; }
  const switches = {autofit: on};
  Object.assign(currentLayout().switches, switches);
  applyView();
  showResult(commitLayout({switches}));
  if (on) doFit();
  renderView();
}
export function setDark(on) { setView('theme', on ? 'dark' : 'light'); }
