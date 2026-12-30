// Pointer input on the map: pan, zoom, dragging boxes and groups, hover, pinning and
// the right-click menu.

import { boxIds, groupName, subgroupName, subgroupPath } from './model.js';
import { app, currentLayout, findSubgroup, groupOf, subgroupOf, LINK_COLORS } from './state.js';
import { $, el, clamp, cleanName } from './util.js';
import { markSeen } from './attention.js';
import { HUES, fillId, groupHue, scheme, theme } from './colors.js';
import { decorationPicker, closeDecorationPicker } from './decorations.js';
import { CW, CH, framePixels, nestedFramePixels, subframePixels } from './grid.js';
import { addGroupToGroup, addToGroup, addToSubgroup, applyPositions, canCreateGroup, canJoin, canNest, canPromote, canSubgroupByFolder, clearSubgroups, createGroup, createSubgroup, groupLanding, landing, moveSubgroupToGroup, openMembers, promoteSubgroup, removeFromGroup, removeFromSubgroup, setCols, setStandalone, subgroupByFolder, subgroupLanding, translateGroup, ungroup, ungroupSubgroup, wrapGroupInNewGroup } from './layout.js';
import { agentLink, folderAgentLink, folderT3Chats, otherHostLink, applyView, cancelCameraAnim, cancelViewTransition, finishWheelZoom, frames, subframes, linksOf, linksSetting, placeFrame, placeLinks, placeWin, reducedMotion, sync, viewFitScale, WHEEL_GAP_MS, zoomAt } from './render.js';
import { canEdit, changed, createBoxView, createSubgroupView, flash, followZoom, layoutChanged, persistViewport, refitChangedMap, removeWindow, selectNumberedView, setBoxHidden, setLinkOverride, setDragging, setHover, setPin, togglePin, zoomStepOut, zoomToGroup, zoomToSubgroup } from './actions.js';
import { applyFilter, hasFilterQuery, closePopover, closeStage, closeSearchResults, dismissTipOutside, openAgentCoordination, openAgentPill, syncTableSelection, toggleTable, toggleTip } from './panels.js';
import { openSession, stepChatsDown } from './chat_workspace.js';
import { isDrawerOpen, openRoadmapDrawer, syncDrawerWithAgent } from './drawer.js';
import { holdsReload } from './reload.js';

const stage = $('stage'), layerFg = $('layer-fg'), layerFrames = $('layer-frames');
const landingEl = $('landing'), dots = $('dots'), menu = $('menu');
const CHROME = '#table-panel, #index, #view, #focus-title, #first-run';
const TABLE_KEEP = '#table-panel, #btn-table, #search, #view, .view-switch, #task-lightbox, #lg-clis';

function groupById(id) { return app.arr.groups.filter(function (g) { return g.id === id; })[0]; }

/* ---------- drag: the background pans; a box or a group moves over the others and
   lands on the nearest free grid spot when released ---------- */
let drag = null, swallowClick = false, frame = 0;

function lift(d, on) {
  d.wins.forEach(function (w) { w.bg.classList.toggle('lifted', on); w.fg.classList.toggle('lifted', on); });
}

function showDots() {
  const view = app.ui.view;
  if (view.k * CW < 12) return;   // too dense to help when zoomed far out
  const x0 = Math.floor(-view.tx / view.k / CW) * CW, y0 = Math.floor(-view.ty / view.k / CH) * CH;
  dots.style.left = x0 + 'px'; dots.style.top = y0 + 'px';
  dots.style.width = (stage.clientWidth / view.k + 2 * CW) + 'px';
  dots.style.height = (stage.clientHeight / view.k + 2 * CH) + 'px';
  dots.hidden = false;
}

// Where the dragged boxes would land if released now: Map id -> cell box.
function target(d) {
  const wanted = new Map();
  if (d.kind === 'win') {
    const w = d.wins[0];
    wanted.set(w.id, { x: Math.round(w.px / CW), y: Math.round(w.py / CH) });
  } else {
    const dcx = Math.round((d.wins[0].px - d.start[0][0]) / CW), dcy = Math.round((d.wins[0].py - d.start[0][1]) / CH);
    d.wins.forEach(function (w) { const e = app.arr.windows[w.id]; wanted.set(w.id, { x: e.x + dcx, y: e.y + dcy }); });
  }
  if (d.kind === 'subgroup') return subgroupLanding(d.group, d.subgroup, d.wins, wanted);
  return d.kind === 'group' ? groupLanding(d.wins, wanted) : landing(d.wins, wanted);
}

// A subgroup frame that can be pointed at: drawn and not dissolved or hidden by a zoom.
const LIVE_SUBFRAME = '.subframe.visible:not(.zoom-hidden, .dissolved)';

// The landing outline matches the frame that will be drawn there: a subgroup's inner frame,
// or a group's frame around its visible subgroups' frames.
function landingRect(d, cells) {
  const boxes = ws => ws.map(w => cells.get(w.id)).filter(Boolean);
  if (d.kind === 'subgroup') return subframePixels(Array.from(cells.values()));
  const subs = subframes.filter(f => f.g === d.group && f.el.classList.contains('visible'));
  if (d.kind !== 'group' || !subs.length) return framePixels(Array.from(cells.values()));
  const inSub = new Set(subs.flatMap(f => f.members.map(w => w.id)));
  return nestedFramePixels(Array.from(cells.values()), subs.map(f => subframePixels(boxes(f.members))),
    boxes(d.wins.filter(w => !inSub.has(w.id))));
}

function showLanding(d) {
  const cells = target(d);
  if (!cells) { landingEl.hidden = true; return; }   // nowhere to land: the drop will be refused
  let r;
  if (d.kind === 'win') {
    const c = cells.get(d.wins[0].id);
    r = { x: c.x * CW, y: c.y * CH, w: d.wins[0].w, h: d.wins[0].h };
  } else r = landingRect(d, cells);
  landingEl.style.transform = 'translate(' + r.x + 'px,' + r.y + 'px)';
  landingEl.style.width = r.w + 'px'; landingEl.style.height = r.h + 'px';
  landingEl.hidden = false;
}

function endDrag(d, apply) {
  cancelAnimationFrame(frame); frame = 0;
  landingEl.hidden = true; dots.hidden = true;
  document.body.classList.remove('dragging');
  if (d.kind === 'pan') {
    if (apply) persistViewport();
    else { Object.assign(app.ui.view, d.view); applyView(false); }
    setDragging(false);
    return;
  }
  lift(d, false);
  const cells = apply && d.moved ? target(d) : null;
  const first = d.wins[0], from = app.arr.windows[first.id], dx = cells ? cells.get(first.id).x - from.x : 0, dy = cells ? cells.get(first.id).y - from.y : 0;
  if (cells && (dx || dy)) {
    if (d.kind === 'group') layoutChanged(translateGroup(d.group, dx, dy), { manualMove: { kind: 'group', groupId: d.group.id } });
    else if (d.kind === 'subgroup') {
      applyPositions(cells);
      changed('Moved subgroup ' + subgroupName(d.subgroup), false, undefined, {
        manualMove: { kind: 'subgroup', groupId: d.group.id, subgroupId: d.subgroup.id },
      });
    } else if (groupOf(first.id)) {
      applyPositions(cells);
      changed('Moved ' + first.sourceName, false, undefined, { manualMove: { kind: 'win', id: first.id } });
    } else layoutChanged(setStandalone(first.id, from.x + dx, from.y + dy), { manualMove: { kind: 'win', id: first.id } });
  } else {
    sync();
    if (hasFilterQuery()) applyFilter();
  }
  if (apply && d.moved && !cells) flash('No free spot there');
  setDragging(false);
  if (cells && (dx || dy)) refitChangedMap();
}

stage.addEventListener('pointerdown', function (e) {
  if (!canEdit() || e.button !== 0 || e.ctrlKey || e.metaKey || e.target.closest(CHROME + ', .folder-actions, .agent-actions, .agent-open, .agent-chat, .rm-chip, .open-chip, .threads-chip, .ack-pill, .sub-pill, .urgency-badge')) return;
  closeMenu(); closePopover();
  const title = e.target.closest('.frame-title'), winEl = e.target.closest('.win');
  const view = app.ui.view;
  if (title && groupById(title.dataset.gid)) {
    const g = groupById(title.dataset.gid);
    const f = title.dataset.sgid
      ? subframes.find(f => f.title === title && f.el.matches(LIVE_SUBFRAME)) : frames.find(f => f.title === title);
    if (!f) return;
    drag = {kind: f.sg ? 'subgroup' : 'group', group: g, subgroup: f.sg, wins: f.members, frame: f};
  } else if (winEl && app.model.winById.get(winEl.dataset.id)) {
    drag = { kind: 'win', wins: [app.model.winById.get(winEl.dataset.id)] };
  } else {
    drag = { kind: 'pan', wins: [], view: {...view} };
    cancelCameraAnim();
  }
  settleUntil = 0; absorbTail = false;
  finishWheelZoom();
  cancelViewTransition();
  drag.sx = e.clientX; drag.sy = e.clientY; drag.moved = false;
  drag.start = drag.wins.map(function (w) { return [w.px, w.py]; });
  drag.links = linksOf(drag.wins);
  setDragging(true);
});

window.addEventListener('pointermove', function (e) {
  if (!drag) return;
  const d = drag, view = app.ui.view;
  const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
  if (!d.moved) {
    if (Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    document.body.classList.add('dragging');
    setHover(null);
    if (d.kind !== 'pan') { lift(d, true); showDots(); }
  }
  if (d.kind === 'pan') { view.tx = d.view.tx + dx; view.ty = d.view.ty + dy; view.auto = false; applyView(false); return; }
  d.wins.forEach(function (w, i) { w.px = d.start[i][0] + dx / view.k; w.py = d.start[i][1] + dy / view.k; placeWin(w); });
  if (d.frame) placeFrame(d.frame, dx / view.k, dy / view.k);
  if (d.kind === 'group') for (const f of subframes) {
    if (f.g === d.group) placeFrame(f, dx / view.k, dy / view.k);
  }
  placeLinks(d.links);
  if (!frame) frame = requestAnimationFrame(function () { frame = 0; if (drag === d) showLanding(d); });
});

window.addEventListener('pointerup', function () {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (!d.moved) { setDragging(false); return; }
  swallowClick = true; setTimeout(function () { swallowClick = false; }, 0);
  endDrag(d, true);
});

// Drops any drag in progress and puts things back. True if something was being moved.
// `held`: the button is still down, so the click its release produces must be ignored.
function abortDrag(held) {
  const d = drag;
  drag = null;
  if (!d) return false;
  if (!d.moved) { setDragging(false); return false; }
  if (held) {
    swallowClick = true;
    window.addEventListener('pointerup', function () { setTimeout(function () { swallowClick = false; }, 0); }, { once: true });
  }
  endDrag(d, false);
  return true;
}

export function cancelDrag() {
  finishWheelZoom();
  return abortDrag(true);
}

window.addEventListener('pointercancel', function () { abortDrag(false); });

stage.addEventListener('dragstart', function (e) { e.preventDefault(); });

// While zoomed in, the first wheel tick out of the zoomed group's fit steps out one level and
// puts back the camera from before zooming in. The rest of that flick (and a trackpad's momentum
// tail) is absorbed so it lands on the restored view; a pause or a stronger new flick goes on.
// Out of a saved View's own fit, the same tick opens Everything.
const WHEEL_SMOOTH_GAP_MS = 68;
let settleUntil = 0, absorbTail = false, lastWheelAt = 0, lastWheelDelta = 0;
const settleTime = () => Date.now() + (reducedMotion() ? 180 : 340);
stage.addEventListener('wheel', function (e) {
  if (drag || e.target.closest('#table-panel, #index')) return;
  if (!canEdit()) {   // the View is still switching: its flick must not reach the browser's own zoom
    if (!absorbTail) return;
    e.preventDefault();
    if (e.deltaY > 0) { lastWheelAt = Date.now(); lastWheelDelta = e.deltaY; }
    return;
  }
  e.preventDefault();
  const now = Date.now(), dy = e.deltaY, gap = now - lastWheelAt;
  if (dy === 0) return;   // horizontal trackpad scroll
  if (dy < 0) { settleUntil = 0; absorbTail = false; }   // zooming back in works at once
  else if (absorbTail) {
    const sameBurst = gap < WHEEL_GAP_MS;
    const freshImpulse = now >= settleUntil && dy > lastWheelDelta * 1.5 + 4;
    if (now < settleUntil || (sameBurst && !freshImpulse)) { lastWheelAt = now; lastWheelDelta = dy; return; }
    absorbTail = false;
  }
  lastWheelAt = now; lastWheelDelta = dy;
  cancelViewTransition();
  closeMenu();
  const box = stage.getBoundingClientRect();
  const factor = Math.exp(-dy * (e.ctrlKey ? 0.011 : 0.0017));
  const nextK = clamp(app.ui.view.k * factor, 0.12, 2.6);
  const z = app.ui.zoom;
  if (z && dy > 0 && (app.ui.view.k <= z.fitK + 1e-4 || nextK < z.fitK)) {
    zoomStepOut(true);
    settleUntil = settleTime();
    absorbTail = true;
    return;
  }
  let fitK;
  if (!z && dy > 0 && currentLayout().id !== 'main' && !app.unsaved) {
    fitK = viewFitScale();
    if (app.ui.view.k <= fitK + 1e-4 || nextK < fitK) {
      absorbTail = true;
      settleUntil = Infinity;   // until the server has answered; then the Glide plays
      Promise.resolve(selectNumberedView(app.layouts[0])).finally(() => { settleUntil = settleTime(); });
      return;
    }
  }
  zoomAt(e.clientX - box.left, e.clientY - box.top, factor, !e.ctrlKey && gap < WHEEL_SMOOTH_GAP_MS, fitK);
}, { passive: false });

/* ---------- click: agent card, chat link, or highlight pin ---------- */
// Resolve the latest viewport scope before the top bar opens a scoped popover.
$('bar-live').addEventListener('click', finishWheelZoom, true);
let tablePressOutside = null, tableReleaseOutside = null, tablePressTimer = 0;
let emptyMapPress = false;
function resetTablePress() {
  clearTimeout(tablePressTimer);
  tablePressTimer = 0;
  tablePressOutside = tableReleaseOutside = null;
}
document.addEventListener('pointerdown', function (e) {
  if (e.button !== 0) return;
  // Suppress only the click from the drag itself. A fresh press can arrive
  // before the timer from the preceding pointerup has run.
  if (e.isPrimary) swallowClick = false;
  resetTablePress();
  tablePressOutside = app.ui.tableOpen && !e.target.closest(TABLE_KEEP);
  // Remember what this press will dismiss before the outside-click handlers run.
  emptyMapPress = stage.contains(e.target) && !e.target.closest(CHROME + ', .agent, .frame-title, .win-title, button, a') &&
    !app.ui.tableOpen && menu.hidden && $('tip').hidden && $('search-results').hidden && $('view-panel').hidden &&
    $('bar-popup').hidden && !document.querySelector('.snooze-picker');
}, true);
document.addEventListener('pointerup', function (e) {
  if (e.button !== 0 || tablePressOutside === null) return;
  tableReleaseOutside = !e.target.closest(TABLE_KEEP);
  tablePressTimer = setTimeout(resetTablePress, 0);
}, true);
window.addEventListener('blur', resetTablePress);
window.addEventListener('pointercancel', resetTablePress, true);
document.addEventListener('click', function (e) {
  const pressOutside = tablePressOutside, releaseOutside = tableReleaseOutside;
  resetTablePress();
  const pointerKeep = e.detail > 0 && (pressOutside === false || releaseOutside === false);
  if (!swallowClick && !e.target.closest('#tip, #view, .view-switch, #task-lightbox')) dismissTipOutside(e.target.closest('.agent'));
  if (!swallowClick && app.ui.tableOpen && !e.target.closest(TABLE_KEEP) && !pointerKeep) toggleTable(false);
}, true);

stage.addEventListener('keydown', function (e) {
  if (e.key !== 'Enter' || !e.target.matches('.agent')) return;
  e.preventDefault();
  if (e.repeat) return;
  if (e.metaKey || e.ctrlKey) e.target.querySelector('.agent-open')?.click();
  else openAgentCoordination(e.target.dataset.id, e.target);
});
stage.addEventListener('click', function (e) {
  if (swallowClick) { e.preventDefault(); e.stopPropagation(); return; }
  if (e.target.closest(CHROME)) return;
  const chip = e.target.closest('.agent'), winEl = e.target.closest('.win');
  const t3Button = e.target.closest('.folder-t3');
  if (t3Button && winEl) {
    const box = t3Button.getBoundingClientRect();
    openMenu('t3Chats', winEl.dataset.id, box.left, box.bottom + 4);
    return;
  }
  const rmChip = e.target.closest('.rm-chip');
  if (rmChip) {
    e.preventDefault(); e.stopPropagation();
    const agent = chip && app.model?.byId.get(chip.dataset.id);
    const first = agent?.roadmaps?.find(r => r.mode === 'owner') || agent?.roadmaps?.[0];
    if (chip) setPin({ kind: 'agent', id: chip.dataset.id });
    openRoadmapDrawer(rmChip.dataset.roadmap || first?.id, rmChip.dataset.lane || first?.lane || null, null);
    syncTableSelection();
    return;
  }
  const pill = e.target.closest('.open-chip, .ack-pill');
  if (pill && chip) {
    e.preventDefault(); e.stopPropagation();
    openAgentPill(chip.dataset.id, pill);
    return;
  }
  const urgency = e.target.closest('.urgency-badge');
  if (chip && urgency) {
    e.preventDefault(); e.stopPropagation();
    if (urgency.classList.contains('delivery-issue')) openAgentCoordination(chip.dataset.id, urgency);
    else toggleTip(chip.dataset.id, 'details');
    return;
  }
  if (chip && e.target.closest('.sub-pill')) {
    e.preventDefault(); e.stopPropagation();
    toggleTip(chip.dataset.id, 'subagents');
    return;
  }
  const agentChat = e.target.closest('.agent-chat');
  if (agentChat && chip) {
    e.preventDefault(); e.stopPropagation();
    openSession(chip.dataset.id, agentChat);
    return;
  }
  if (e.target.closest('.agent-open, .agent-actions')) return;
  if (chip && !e.shiftKey) {
    if (e.metaKey || e.ctrlKey) chip.querySelector('.agent-open')?.click();
    else if (isDrawerOpen() && syncDrawerWithAgent(app.model.byId.get(chip.dataset.id))) {
      setPin({ kind: 'agent', id: chip.dataset.id });
      syncTableSelection();
    } else openAgentCoordination(chip.dataset.id, chip);
    return;
  }
  if (chip) togglePin({ kind: 'agent', id: chip.dataset.id });
  else if (winEl && e.shiftKey) { e.preventDefault(); togglePin({ kind: 'window', id: winEl.dataset.id }); }
  else if (e.target.closest('a.win-title, .folder-open')) return;   // a plain click on a title opens that window
  else if (e.target.closest('.frame-title') && groupById(e.target.closest('.frame-title').dataset.gid)) {
    const title = e.target.closest('.frame-title'), {gid, sgid} = title.dataset;
    if (e.shiftKey) {
      const t = hoverTarget(e.target);
      if (t) togglePin(t);
      if (!app.ui.pin) setHover(null);   // let go at once, though the pointer still rests on the name
    } else if (!sgid) zoomToGroup(gid);
    else if (title.closest(LIVE_SUBFRAME)) zoomToSubgroup(gid, sgid);
  }
  else if (emptyMapPress && e.detail && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (app.ui.pin) setPin(null);
    else if (!stepChatsDown({fromMap: true}) && !$('popover').hidden && !$('popover').inert) closeStage(true);
  }
  syncTableSelection();
}, true);

/* ---------- hover ---------- */
function hoverTarget(node) {
  const chip = node.closest('.agent');
  if (chip) return { kind: 'agent', id: chip.dataset.id };
  const winEl = node.closest('.win');
  if (winEl) return { kind: 'window', id: winEl.dataset.id };
  // In the zoom path only a group's or subgroup's own crumb stands for it, not Everything or the View.
  const crumb = node.closest('#focus-title .crumb[data-gid]');
  if (crumb && groupById(crumb.dataset.gid)) {
    const {gid, sgid} = crumb.dataset;
    return sgid ? {kind: 'subgroup', gid, id: sgid} : {kind: 'group', id: gid};
  }
  const title = node.closest('.frame-title');
  if (title && groupById(title.dataset.gid)) {
    const {gid, sgid} = title.dataset;
    if (sgid) return title.closest(LIVE_SUBFRAME) ? {kind: 'subgroup', gid, id: sgid} : null;
    return {kind: 'group', id: gid};
  }
  return null;
}

let pointer = null;
function rememberPointer(e) { pointer = [e.clientX, e.clientY]; }

function hoverNode(node) {
  if (drag || !menu.hidden) return;
  const t = node && hoverTarget(node);
  // Only a window's title lights the window; its empty area does not.
  const hov = t && t.kind === 'window' && !node.closest('.win-title') ? null : t;
  setHover(hov);
}

export function reconcilePointer() {
  if (pointer) hoverNode(document.elementFromPoint(...pointer));
}

function onOver(e) {
  rememberPointer(e);
  hoverNode(e.target);
}

function onOut(e) {
  if (e.relatedTarget && (layerFg.contains(e.relatedTarget) || layerFrames.contains(e.relatedTarget))) return;
  pointer = null;
  setHover(null);
}

[layerFg, layerFrames].forEach(function (layer) {
  layer.addEventListener('pointerover', onOver);
  layer.addEventListener('pointermove', rememberPointer);
  layer.addEventListener('pointerout', onOut);
});
// A redraw can remove the node under the pointer; leaving it then sends no pointerout through
// the layers, and the next redraw would light up whatever sits at the stale position again.
document.addEventListener('pointerover', function (e) {
  // onOut would bail here: relatedTarget is the node just left, inside the layers.
  if (pointer && !layerFg.contains(e.target) && !layerFrames.contains(e.target)) { pointer = null; setHover(null); }
}, true);

layerFg.addEventListener('focusin', function (e) {
  const chip = e.target.closest('.agent');
  if (!chip || !menu.hidden) return;
  const t = { kind: 'agent', id: chip.dataset.id };
  setHover(t);
});
layerFg.addEventListener('focusout', function (e) {
  if (e.relatedTarget?.closest('.agent') === e.target.closest('.agent')) return;
  if (pointer) reconcilePointer(); else setHover(null);
});

/* ---------- right-click menu ---------- */
let menuState = null;   // { kind: 'agent'|'window'|'group'|'subgroup', id, gid, x, y, sig, obfuscate }
menu.tabIndex = -1;   // takes the focus when a refresh removes the focused button
holdsReload(() => !!drag || !menu.hidden);

// Tracked here because Chromium can leave :hover stuck on a menu that was hidden under the pointer.
let menuHovered = false;
menu.addEventListener('pointerenter', () => { menuHovered = true; });
menu.addEventListener('pointermove', () => { menuHovered = true; });
menu.addEventListener('pointerleave', () => { menuHovered = false; });
document.addEventListener('pointerover', e => { if (menuHovered && !menu.contains(e.target)) menuHovered = false; }, true);

export function closeMenu() {
  closeDecorationPicker();
  menuState = null; menuHovered = false;
  if (menu.hidden) return false;
  menu.hidden = true; menu.textContent = '';
  return true;
}

function resolveMenuTarget(st) {
  if (!st || !app.model) return null;
  if (st.kind === 'agent') return app.model.byId.get(st.id) || app.model.allById.get(st.id) || null;
  if (st.kind === 'window' || st.kind === 't3Chats') return app.model.winById.get(st.id) || null;
  if (st.kind === 'group') return groupById(st.id) || null;
  if (st.kind === 'subgroup') return groupById(st.gid)?.subgroups?.find(sg => sg.id === st.id) || null;
  return null;
}

function menuSig(st, t) {
  // All but an agent's menu list the other groups, as far as they have room.
  const groups = () => app.arr.groups.map(g => [g.id, g.name, g.members.length, g.subgroups?.map(s => [s.id, s.name])]);
  if (st.kind === 'agent') return JSON.stringify([t.label, agentLink(t), otherHostLink(t), !!(t.needs && !t.seen), setting('agents', t.id), app.ui.pin, app.ui.obfuscate]);
  if (st.kind === 't3Chats') return JSON.stringify([t.title, folderT3Chats(t).map(a => [a.label, a.open_url])]);
  if (st.kind === 'window') {
    const w = app.arr.windows[t.id] || {};
    return JSON.stringify([t.title, folderAgentLink(t), folderT3Chats(t).length, t.agents.length > 0, !!t.closed, groupOf(t.id) || null,
      groups(), boxIds(t).map(id => setting('windows', id)), w.cols || null, !!w.fixed, app.ui.pin, app.ui.obfuscate]);
  }
  if (st.kind === 'subgroup') return JSON.stringify([t, subgroupName(t), groupById(st.gid)?.name || '', groups(), app.ui.obfuscate]);
  return JSON.stringify([t, canSubgroupByFolder(t), groups(), app.ui.obfuscate]);
}

// Keeps the menu inside the window. Its width is measured at the left edge, where nothing squeezes it.
function placeMenu() {
  if (!menuState || menu.hidden) return;
  menu.style.left = menu.style.top = '8px';
  const maxLeft = Math.max(8, window.innerWidth - menu.offsetWidth - 8);
  const maxTop = Math.max(8, window.innerHeight - menu.offsetHeight - 8);
  let {x, y} = menuState;
  // Keep the chip or chat header visible for previews, including when a resize refits the map.
  const anchor = menuState.anchor?.isConnected ? menuState.anchor : resolveMenuTarget(menuState)?.el;
  const box = menu.querySelector('.decoration-picker') && anchor?.getBoundingClientRect();
  if (box) {
    x = clamp(x, box.left, box.right);
    y = clamp(y, box.top, box.bottom);
    if (box.bottom + 6 <= maxTop) y = box.bottom + 6;
    else if (box.top - 6 - menu.offsetHeight >= 8) y = box.top - 6 - menu.offsetHeight;
    else if (box.right + 6 <= maxLeft) x = box.right + 6;
    else if (box.left - 6 - menu.offsetWidth >= 8) x = box.left - 6 - menu.offsetWidth;
  }
  menu.style.left = clamp(x, 8, maxLeft) + 'px'; menu.style.top = clamp(y, 8, maxTop) + 'px';
}
window.addEventListener('resize', function () { if (menuState) requestAnimationFrame(placeMenu); });

function populateMenu(st, target) {
  closeDecorationPicker();
  menu.textContent = '';
  if (st.kind === 'agent') agentMenu(target);
  else if (st.kind === 't3Chats') {
    const chats = folderT3Chats(target);
    if (!chats.length) { closeMenu(); return; }
    mHead(target.title + ' · T3');
    for (const chat of chats) {
      const url = agentLink(chat);
      mItem(chat.label, () => { location.href = url; }, null, url);
    }
  } else if (st.kind === 'window') windowMenu(target);
  else if (st.kind === 'subgroup') subgroupMenu(groupById(st.gid), target);
  else groupMenu(target);
  st.sig = menuSig(st, target);
  st.obfuscate = app.ui.obfuscate;
  menu.hidden = false;
  placeMenu();
}

function openMenu(kind, id, x, y, gid, anchor = null) {
  closePopover(); setHover(null);
  menuHovered = false;
  menuState = { kind, id, gid, x, y, anchor, sig: '', obfuscate: app.ui.obfuscate };
  const target = resolveMenuTarget(menuState);
  if (!target) { closeMenu(); return; }
  populateMenu(menuState, target);
  if (!menuState) return;
  menu.querySelector('button')?.focus({ preventScroll: true });
  menu.scrollTop = 0;
}

export function refreshMenu() {
  if (!menuState || menu.hidden) return;
  // Real names must not stay on screen, whatever the pointer or the keyboard is doing here.
  if (app.ui.obfuscate && !menuState.obfuscate) { closeMenu(); return; }
  const target = resolveMenuTarget(menuState);
  if (!target) { closeMenu(); return; }
  // Skip repopulating when nothing in the menu changed, or while hovering/editing/confirming
  // so keyboard position is preserved and no click is lost between pointerdown and pointerup.
  if (menuSig(menuState, target) === menuState.sig) return;
  const active = menu.contains(document.activeElement) ? document.activeElement : null;
  if (menuHovered
      || Array.from(menu.querySelectorAll('input')).some(input => input === active || input.value !== input.defaultValue)
      || menu.querySelector('.decoration-search:not([hidden])')
      || menu.querySelector('button.confirm')) return;
  const scrolled = menu.scrollTop;
  populateMenu(menuState, target);
  if (!menuState) return;
  menu.scrollTop = scrolled;
  if (active) {
    // Only the same action takes the focus back: Enter must never run a neighbour that moved into its place.
    const same = Array.from(menu.querySelectorAll('button')).find(b => b.dataset.menuKey === active.dataset.menuKey);
    (same || menu).focus({ preventScroll: true });
    same?.scrollIntoView({ block: 'nearest' });   // it may have moved past the edge of a tall menu
  }
}

function mHead(text) { menu.appendChild(el('div', 'm-head', text)); }
function mSep() { menu.appendChild(el('div', 'm-sep')); }

// Every button carries a key that names its action and target, so that a refresh finds it again.
function mItem(label, run, confirmLabel, key = label, parent = menu) {
  const b = el('button', 'm-item', label);
  b.dataset.menuKey = key;
  b.type = 'button'; b.setAttribute('role', 'menuitem');
  b.addEventListener('click', function () {
    if (confirmLabel && b.textContent === label) {
      b.textContent = confirmLabel;
      b.classList.add('confirm');
      return;
    }
    closeMenu();
    run();
  });
  parent.appendChild(b);
  return b;
}

// A row of small choices; each option is [label, pressed, run, swatch class or null, tooltip].
function mRow(label, options) {
  const row = el('div', 'm-row');
  row.appendChild(el('span', 'm-label', label));
  options.forEach(function (o) {
    const b = el('button');
    b.dataset.menuKey = label + ':' + o[0];
    b.type = 'button'; b.setAttribute('aria-pressed', String(!!o[1]));
    if (o[3]) { b.appendChild(el('span', 'ln ' + o[3])); b.title = o[0]; b.setAttribute('aria-label', o[0]); }
    else b.textContent = o[0];
    if (o[4]) b.title = o[4];
    b.addEventListener('click', function () { closeMenu(); o[2](); });
    row.appendChild(b);
  });
  menu.appendChild(row);
}

function mForm(placeholder, value, submit, run) {
  const form = el('form'), input = el('input'), ok = el('button', '', submit);
  input.type = 'text'; input.maxLength = 80; input.placeholder = placeholder; input.defaultValue = value; input.value = value; input.setAttribute('aria-label', placeholder);
  ok.type = 'submit'; ok.dataset.menuKey = 'form:' + placeholder;
  form.appendChild(input); form.appendChild(ok);
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    const text = cleanName(input.value);
    if (!text) { input.focus(); return; }   // an empty name is refused
    closeMenu(); run(text);
  });
  menu.appendChild(form);
}

// Link settings (hide, colour) live in the arrangement per agent or per window.
function setting(kind, id) {
  return kind === 'windows' ? app.arr.windows[id] || app.arr.unplacedWindows?.[id] : app.arr.agents[id];
}
function settingIds(kind, id) {
  return kind === 'windows' ? boxIds(app.model.winById.get(id) || {id}) : [id];
}

function setSetting(kind, id, key, value, label) {
  const bag = app.arr[kind], ids = settingIds(kind, id);
  for (const source of ids) {
    const e = kind === 'windows' ? setting(kind, source) : (bag[source] ||= {});
    if (!e) continue;
    if (value == null) delete e[key]; else e[key] = value;
    if (key === 'links') delete e.hide;   // the older form of "hide"
    if (kind === 'agents' && !Object.keys(e).length) delete bag[source];
  }
  if (key === 'links') setLinkOverride(kind, ids, value);
  else changed(label);
}

// Links: Default follows Display > Links; Show and Hide override it, except under Never.
function linksRow(current, set) {
  mRow('Links', [
    ['Default', !current, function () { if (current) set(null, 'default'); }, null],
    ['Show', current === 'show', function () { if (current !== 'show') set('show', 'always shown'); }, null],
    ['Hide', current === 'hide', function () { if (current !== 'hide') set('hide', 'always hidden'); }, null]
  ]);
}

function linkRows(kind, id, name) {
  const records = settingIds(kind, id).map(source => setting(kind, source));
  // Different pre-existing choices stay distinct until the user picks one for both.
  const common = get => {
    const first = get(records[0]);
    return records.every(e => get(e) === first) ? first : 'mixed';
  };
  const color = common(e => e?.color);
  linksRow(common(linksSetting), function (value, what) { setSetting(kind, id, 'links', value, 'Links of ' + name + ': ' + what); });
  mRow('Link colour', [['Default', !color, function () { setSetting(kind, id, 'color', null, 'Default link colour for ' + name); }, 'plain']]
    .concat(LINK_COLORS.map(function (c) {
      return [c[1], color === c[0], function () { setSetting(kind, id, 'color', c[0], 'Coloured links of ' + name); }, c[0]];
    })));
}

// A group's hue: one row of hues, plus None. `current` is the hue id now set; `set(value)` stores
// a hue id, or null for none.
function hueRow(current, set) {
  mRow('Colour', [['None', !current, function () { if (current) set(null); }, null]]);
  const grid = el('div', 'm-grid'), mode = theme();
  grid.setAttribute('role', 'group'); grid.setAttribute('aria-label', 'Colour');
  HUES.forEach(function (h) {
    const s = scheme(fillId(h[0], 3), mode), b = el('button');
    b.dataset.menuKey = 'hue:' + h[0];
    b.type = 'button';
    b.style.background = s.bg; b.style.borderColor = s.border;
    b.title = h[1]; b.setAttribute('aria-label', h[1]);
    b.setAttribute('aria-pressed', String(current === h[0]));
    b.addEventListener('click', function () { closeMenu(); if (current !== h[0]) set(h[0]); });
    grid.appendChild(b);
  });
  menu.appendChild(grid);
}

function pinItem(pin) {
  const now = app.ui.pin, on = now && now.kind === pin.kind && now.id === pin.id;
  mItem(on ? 'Stop highlighting' : 'Keep highlighted', function () { togglePin(pin); syncTableSelection(); }, null, 'pin');
}

function groupLabel(g) { return (app.ui.obfuscate ? '' : 'group ') + groupName(g); }

// The groups that pass `test`, by the names shown: masked names must not come in the order of the real ones.
function sortedGroups(test) {
  return app.arr.groups.filter(test).sort((a, b) => app.ui.obfuscate
    ? groupName(a).localeCompare(groupName(b), undefined, { numeric: true }) : a.name.localeCompare(b.name));
}

function agentMenu(a) {
  const id = a.id, onMap = app.model.byId.has(id);
  mHead(a.label);
  if (!app.ui.obfuscate && ['minibrain-agent', 't3code'].includes(a.host)) {
    const native = agentLink(a), other = otherHostLink(a);
    const t3 = a.host === 't3code';
    for (const [label, url] of [['Open in Agent', t3 ? other : native], ['Open in T3', t3 ? native : other]]) {
      if (url) mItem(label, () => { location.href = url; }, null, url);
    }
  }
  if (onMap) {
    mItem('Details', () => toggleTip(id, 'details'), null, 'details');
    if (a.needs && !a.seen) {
      mItem('Seen', function () {
        const cur = app.model?.byId.get(id);
        if (!cur) return;
        markSeen(cur);
        cur.el?.classList.remove('glow');
      });
    }
    mSep();
  }
  linkRows('agents', id, a.sourceName);
  if (!app.ui.obfuscate) {
    mSep();
    menu.append(decorationPicker(id, closeMenu, placeMenu));
  }
  if (onMap) {
    mSep();
    pinItem({ kind: 'agent', id: id });
  }
}

function windowMenu(w) {
  const id = w.id, g = groupOf(id);
  mHead(w.title);
  const agentFolder = folderAgentLink(w);
  if (agentFolder) mItem('Open in Agent', () => { location.href = agentFolder; }, null, agentFolder);
  if (folderT3Chats(w).length) {
    const {x, y} = menuState;
    mItem('Open in T3…', () => openMenu('t3Chats', id, x, y));
  }
  linkRows('windows', id, w.sourceName);
  if (w.agents.length) {
    const fixed = !!app.arr.windows[id].fixed;
    mRow('Columns', [['Auto', !fixed, function () {
      const cur = app.model?.winById.get(id);
      if (cur && app.arr.windows[id]?.fixed) { setCols(cur, null); changed('Columns of ' + cur.sourceName, true); }
    }, null]].concat([1, 2, 3, 4].map(function (n) {
      return [String(n), fixed && w.cols === n, function () {
        const cur = app.model?.winById.get(id);
        if (cur) { setCols(cur, n); changed('Columns of ' + cur.sourceName, true); }
      }, null];
    })));
  }
  mSep();
  if (g) {
    mItem('Remove from ' + groupLabel(g), function () {
      const cur = app.model?.winById.get(id), curG = groupOf(id);
      if (!cur || !curG) return;
      const seeds = removeFromGroup(cur);
      changed('Removed ' + cur.sourceName + ' from ' + curG.name, true, seeds);
    }, null, 'remove-group:' + g.id);
  }
  sortedGroups(other => other !== g && canJoin(other, w)).forEach(function (other) {
    const otherId = other.id;
    mItem((g ? 'Move to ' : 'Add to ') + groupLabel(other), function () {
      const cur = app.model?.winById.get(id), dest = groupById(otherId);
      if (!cur || !dest || !addToGroup(dest, cur)) return;
      changed('Added ' + cur.sourceName + ' to ' + dest.name, true);
    }, null, (g ? 'move-group:' : 'add-group:') + otherId);
    if (!other.subgroups?.length) return;
    const row = menu.appendChild(el('div', 'm-subgroups'));
    for (const sg of other.subgroups) {
      const button = mItem(subgroupName(sg), () => {
        const cur = app.model?.winById.get(id), dest = groupById(otherId);
        const sub = dest?.subgroups?.find(s => s.id === sg.id);
        if (!cur || !sub || groupOf(id) === dest || !addToGroup(dest, cur)) return;
        const parent = groupOf(cur.id), target = parent?.subgroups?.find(s => s.id === sg.id);
        const joined = target && addToSubgroup(parent, target, cur);
        const name = joined ? subgroupPath({g: parent, sg: target}) : groupName(dest);
        changed('Added ' + cur.sourceName + ' to ' + name, true);
      }, null, 'join-subgroup:' + sg.id, row);
      button.setAttribute('aria-label', (g ? 'Move to ' : 'Add to ') + subgroupPath({g: other, sg}));
    }
  });
  if (canCreateGroup(w)) mForm('New group name', '', 'New group', function (name) {
    const cur = app.model?.winById.get(id), seeds = cur && createGroup(name, cur);
    if (!seeds) return;
    changed('Grouped ' + cur.sourceName + ' as ' + name, true, seeds);
  });
  mSep();
  if (g) {
    const sg = subgroupOf(id, g);
    if (sg) mItem('Remove from ' + (app.ui.obfuscate ? '' : 'subgroup ') + subgroupName(sg), () => {
      const parent = groupOf(id), cur = parent && subgroupOf(id, parent);
      if (!cur) return;
      const name = subgroupName(cur);
      removeFromSubgroup(parent, w);
      changed('Removed window from ' + name);
    }, null, 'remove-subgroup:' + sg.id);
    for (const other of g.subgroups || []) {
      if (other === sg) continue;
      mItem((sg ? 'Move to ' : 'Add to ') + subgroupName(other), () => {
        const parent = groupOf(id), dest = parent?.subgroups?.find(s => s.id === other.id);
        if (dest && addToSubgroup(parent, dest, w)) changed('Added window to ' + subgroupName(dest));
      }, null, 'join-subgroup:' + other.id);
    }
    if ((g.subgroups?.length ?? 0) < 100 || sg?.members.length === boxIds(w).length) {
      mForm('Subgroup name', '', 'New subgroup', name => {
        const parent = groupOf(id), next = parent && createSubgroup(parent, name, w);
        if (next) changed('Created subgroup ' + subgroupName(next));
      });
    }
    mSep();
  }
  if (!g) {
    mItem('Hide window', () => setBoxHidden('window', id, true));
    mItem('New view', () => createBoxView(w.sourceName, id));
  }
  mItem('Remove from map', () => { const cur = app.model?.winById.get(id); if (cur) removeWindow(cur); }, w.sources ? 'Remove both sources?' : 'Really remove?');
  pinItem({ kind: 'window', id: id });
}

// One item per other group with room for `count` more windows as a subgroup.
function nestItems(verb, key, ownId, count, run) {
  sortedGroups(g => g.id !== ownId && canNest(g, count)).forEach(other => mItem(verb + groupLabel(other), () => {
    const dest = groupById(other.id);
    if (dest) run(dest);
  }, null, key + other.id));
}

function groupMenu(g) {
  const id = g.id;
  mHead(app.ui.obfuscate ? groupName(g) : 'Group ' + groupName(g));
  mForm('Group name', app.ui.obfuscate ? '' : groupName(g), 'Rename', function (name) {
    const cur = groupById(id);
    if (cur && name !== cur.name) { cur.name = name; changed('Renamed group to ' + name); }
  });
  linksRow(linksSetting(g), function (value) {
    const cur = groupById(id);
    if (!cur) return;
    if (value) cur.links = value; else delete cur.links;
    delete cur.hide;
    setLinkOverride('groups', [id], value);
  });
  hueRow(groupHue(g), function (value) {
    const cur = groupById(id);
    if (!cur) return;
    if (value) cur.hue = value; else delete cur.hue;
    delete cur.fill;   // the older colour is superseded: its hue was taken, or None was chosen
    changed((value ? 'Coloured group ' : 'Removed the colour of group ') + cur.name);
  });
  if (canSubgroupByFolder(g)) mItem('Subgroup by folder', () => {
    const cur = groupById(id), result = cur && subgroupByFolder(cur);
    if (!result) return;
    changed('Subgrouped ' + cur.name + ' by folder', true);
    flash(result.length + (result.length === 1 ? ' subgroup created' : ' subgroups created'));
  });
  if (g.subgroups?.length) mItem('Clear subgroups', () => {
    const cur = groupById(id);
    if (!cur) return;
    clearSubgroups(cur);
    changed('Cleared subgroups of ' + groupName(cur));
  });
  if (!g.subgroups?.length && g.members.length) {
    mSep();
    // The zoom is read before the redraw drops it: its group is gone by then.
    const zoomHere = () => app.ui.zoom?.groupId === id ? app.ui.zoom : null;
    nestItems('Add to ', 'add-group:', id, g.members.length, dest => {
      const cur = groupById(id), zoom = zoomHere(), res = addGroupToGroup(dest, cur);
      if (!res) return;
      changed('Added ' + cur.name + ' to ' + dest.name, true);
      followZoom(zoom, dest.id, res.subgroup.id);
    });
    mForm('New group name', '', 'New group', name => {
      const cur = groupById(id), zoom = zoomHere(), res = wrapGroupInNewGroup(name, cur);
      if (!res) return;
      changed('Grouped ' + cur.name + ' as ' + res.group.name, true, res.seeds);
      followZoom(zoom, res.group.id);
    });
  }
  mSep();
  if (!currentLayout().subgroup) mItem('Hide group', () => setBoxHidden('group', id, true));
  mItem('New view', () => createBoxView(g.name, id));
  mItem('Zoom to group', () => zoomToGroup(id));
  mItem('Ungroup', function () {
    const cur = groupById(id);
    if (!cur) return;
    const seeds = ungroup(cur);
    changed('Ungrouped ' + cur.name, true, seeds);
  });
}

function subgroupMenu(parent, sg) {
  const resolve = () => groupById(parent.id)?.subgroups?.find(s => s.id === sg.id);
  mHead(subgroupName(sg));
  mForm('Subgroup name', app.ui.obfuscate ? '' : sg.name, 'Rename', name => {
    const cur = resolve();
    if (!cur || cur.name === name) return;
    cur.name = name;
    changed('Renamed subgroup to ' + subgroupName(cur));
  });
  hueRow(sg.hue, hue => {
    const cur = resolve();
    if (!cur) return;
    if (hue) cur.hue = hue; else delete cur.hue;
    changed('Changed colour of ' + subgroupName(cur));
  });
  // The zoom to carry along: on this subgroup, or on its group when it holds all of the group's drawn windows.
  const zoomHere = (curParent, cur) => {
    const z = app.ui.zoom;
    if (!curParent || !cur || z?.groupId !== curParent.id) return null;
    const drawn = openMembers(curParent).filter(w => app.arr.windows[w.id]);
    return (z.subgroupId ? z.subgroupId === cur.id : drawn.every(w => cur.members.includes(w.id))) ? z : null;
  };
  mSep();
  const above = menu.childElementCount;
  if (canPromote(parent, sg)) mItem('Remove from ' + groupLabel(parent), () => {
    const curParent = groupById(parent.id), cur = resolve(), zoom = zoomHere(curParent, cur);
    const res = promoteSubgroup(curParent, cur);
    if (!res) return;
    changed('Removed ' + cur.name + ' from ' + curParent.name, true, res.seeds);
    followZoom(zoom, res.group.id);
  }, null, 'remove-group:' + parent.id);
  nestItems('Move to ', 'move-group:', parent.id, sg.members.length, dest => {
    const curParent = groupById(parent.id), cur = resolve(), zoom = zoomHere(curParent, cur);
    const res = moveSubgroupToGroup(curParent, cur, dest);
    if (!res) return;
    changed('Moved ' + cur.name + ' to ' + dest.name, true);
    followZoom(zoom, dest.id, res.subgroup.id);
  });
  if (menu.childElementCount > above) mSep();
  if (!currentLayout().subgroup) mItem('New view', () => { const found = findSubgroup(sg.id); if (found) createSubgroupView(found); });
  mItem('Zoom to subgroup', () => zoomToSubgroup(parent.id, sg.id));
  mItem('Ungroup', () => {
    const cur = resolve();
    if (!cur) return;
    const name = subgroupName(cur);
    ungroupSubgroup(groupById(parent.id), cur);
    changed('Ungrouped ' + name);
  });
}

stage.addEventListener('contextmenu', function (e) {
  if (!canEdit()) return;
  if (e.target.closest(CHROME) && !e.target.closest('#focus-title')) return;
  if (drag) { e.preventDefault(); return; }   // no menu in the middle of a move
  const t = hoverTarget(e.target);
  if (!t) { closeMenu(); return; }   // background: the browser's own menu
  e.preventDefault();
  openMenu(t.kind, t.id, e.clientX, e.clientY, t.gid);
});

document.addEventListener('contextmenu', function (e) {
  if (e.defaultPrevented || !canEdit() || e.target.closest('input, textarea, a[href]')) return;
  const head = e.target.closest('#chat-slots article[data-agent-id] > .chat-slot-head, #popover[data-agent-id] .fs-window');
  const chip = !head && e.target.closest('#chat-tray .chat-chip[data-agent-id]');
  const anchor = head || chip;
  const host = head ? head.closest('[data-agent-id]') : chip;
  const id = host?.dataset.agentId;
  if (!anchor || !id) return;
  e.preventDefault();
  openMenu('agent', id, e.clientX, e.clientY, null, anchor);
});

function leaveSearch(e) {
  if (!e.target.closest?.('#search, #search-results')) closeSearchResults();
}
document.addEventListener('pointerdown', leaveSearch, true);
document.addEventListener('focusin', leaveSearch, true);
document.addEventListener('pointerdown', function (e) {
  if (e.target.closest('.view-switch')) return;
  if (!menu.hidden && !menu.contains(e.target)) closeMenu();
  if (e.target.id === 'focus-backdrop') closeStage(true);
  const popover = $('bar-popup');
  if (!popover.hidden && !popover.contains(e.target) && !e.target.closest('[aria-controls="bar-popup"], #view, #task-lightbox, #status')) closePopover();
}, true);
