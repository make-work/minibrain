// Agents Map Variant B split-drawer controller: mounts the shared roadmap_view.js beside #stage.

import { app } from './state.js';
import { $, clamp, store, uiScale } from './util.js';
import { centerOn } from './render.js';
import { rebuild, setPin } from './actions.js';
import { closeSearchResults, hideTip, syncTableSelection } from './panels.js';
import { keepsPlace, placeOf } from './reload.js';

const WIDTH_KEY = 'agents-map.drawer-width.v1';
const PRESETS = [25, 50, 90];
const drawer = $('roadmap-drawer');
const resizer = $('split-resizer');
const tabBtn = $('roadmap-tab');
let controller = null;
let mountModule = null;
let collapsed = false;
let activePreset = null;
let customWidth = null;
let requestLayout, widthPending = false, lastSize = '';
let dragging = null;

function loadWidthPref() {
  const saved = store('local', WIDTH_KEY);
  if (saved && typeof saved === 'object' && PRESETS.includes(saved.preset)) {
    activePreset = saved.preset;
    customWidth = null;
  } else if (typeof saved === 'number' && Number.isFinite(saved)) {
    activePreset = null;
    customWidth = saved;
  } else {
    activePreset = 50;
    customWidth = null;
  }
}
loadWidthPref();

function clampWidth(px, ws) {
  const minW = Math.min(260, Math.max(200, Math.floor(ws * 0.25)));
  return clamp(px, minW, Math.max(minW, Math.floor(ws * 0.92)));
}

function applySavedWidth() {
  const ws = $('workspace').clientWidth || window.innerWidth;
  const width = clampWidth(activePreset ? Math.round(ws * activePreset / 100) : customWidth, ws);
  drawer.style.width = width + 'px';
  widthPending = false;
  return width;
}

// Set the width before positioning chat overlays. Fit the Roadmap only if its own size changed.
export function resizeDrawer() {
  if (widthPending && isDrawerOpen()) applySavedWidth();
}

export function fitDrawer() {
  if (!controller || !isDrawerOpen() || !drawer.clientWidth || !drawer.clientHeight) return;
  const size = [drawer.clientWidth, drawer.clientHeight, uiScale()].join();
  if (size === lastSize) return;
  // Bar and scale changes must leave a hand-positioned Roadmap alone.
  if (!lastSize || controller.autoFit) controller.fit();
  lastSize = size;
}

function requestWidth() {
  widthPending = true;
  requestLayout();
}

function updateTabLabel() {
  if (!tabBtn) return;
  const label = tabBtn.querySelector('.rm-tab-label');
  if (!label) return;
  const cur = controller?.current();
  const title = !app.ui.obfuscate && cur?.title ? cur.title : 'Roadmap';
  label.textContent = title;
  tabBtn.title = title;
}

export function isDrawerOpen() {
  return !!(drawer && !drawer.hidden && !collapsed);
}

export function setDrawerPreset(pct) {
  if (!PRESETS.includes(pct) || !drawer) return;
  activePreset = pct;
  customWidth = null;
  store('local', WIDTH_KEY, { preset: pct });
  if (collapsed) expandRoadmapDrawer();
  if (controller) {
    controller.setActivePreset(pct);
    controller.setAsideCollapsed(pct <= 25, true);
  }
  lastSize = '';
  requestWidth();
}

export function collapseRoadmapDrawer() {
  if (!drawer || drawer.hidden || !controller) return false;
  collapsed = true;
  drawer.hidden = true;
  if (resizer) resizer.hidden = true;
  updateTabLabel();
  if (tabBtn) tabBtn.hidden = false;
  requestLayout();
  return true;
}

export function expandRoadmapDrawer() {
  if (!drawer || !controller || !collapsed) return false;
  closeSearchResults();
  collapsed = false;
  if (tabBtn) tabBtn.hidden = true;
  drawer.hidden = false;
  if (resizer) resizer.hidden = false;
  controller.refresh(app.model?.roadmaps || []);
  lastSize = '';
  requestWidth();
  return true;
}

export async function openRoadmapDrawer(roadmapId, lane = null, nodeId = null) {
  if (!drawer) return;
  closeSearchResults();
  hideTip();
  if (!mountModule) mountModule = await import('./roadmap_view.js');
  const roadmaps = app.model?.roadmaps || [];
  const targetId = roadmapId || roadmaps[0]?.id;
  if (!targetId) return;
  const wasHidden = drawer.hidden;
  collapsed = false;
  if (tabBtn) tabBtn.hidden = true;
  drawer.hidden = false;
  if (resizer) resizer.hidden = false;
  const width = applySavedWidth();
  const narrow = activePreset ? activePreset <= 25 : (width < 520);
  if (!controller) {
    controller = mountModule.mountRoadmap(drawer, {
      roadmaps,
      roadmapId: targetId,
      lane,
      nodeId,
      obfuscate: app.ui.obfuscate,
      standalone: false,
      apiBase: '/api/roadmap',
      sizePresets: PRESETS,
      activePreset,
      asideCollapsed: narrow,
      onSizePreset: setDrawerPreset,
      onCollapse: collapseRoadmapDrawer,
      onClose: closeRoadmapDrawer,
      onSelectNode(node, doc) {
        if (!node || !app.model) return;
        const targetLane = node.lane || doc.lane;
        // A null entry of its own means that nobody has the node.
        const sid = doc.node_agents && Object.prototype.hasOwnProperty.call(doc.node_agents, node.id) ? doc.node_agents[node.id]
          : doc.lanes && targetLane ? doc.lanes[targetLane] : null;
        if (sid && app.model.byId.has(sid)) {
          setPin({ kind: 'agent', id: sid });
          syncTableSelection();
        }
      },
      onShowAgent(sid) {
        if (!app.model || !app.model.byId.has(sid)) return;
        const a = app.model.byId.get(sid);
        setPin({ kind: 'agent', id: sid });
        syncTableSelection();
        centerOn(a);
      },
      onSeenChange() {
        if (app.model) rebuild();
      },
    });
  } else {
    controller.load(targetId, lane, nodeId, roadmaps);
  }
  if (wasHidden) lastSize = '';
  requestLayout();
}

keepsPlace('roadmap', () => {
  const {roadmapId, lane, sel} = controller?.current() || {};
  return roadmapId ? {roadmapId, lane, sel, collapsed} : null;
});
export async function restoreDrawer() {
  const place = placeOf('roadmap');
  if (!app.model?.roadmaps?.some(roadmap => roadmap.id === place?.roadmapId)) return;
  await openRoadmapDrawer(place.roadmapId, place.lane, place.sel);
  if (place.collapsed) collapseRoadmapDrawer();
}

export function closeRoadmapDrawer() {
  if (!drawer || (drawer.hidden && !collapsed)) return false;
  collapsed = false;
  drawer.hidden = true;
  if (resizer) resizer.hidden = true;
  if (tabBtn) tabBtn.hidden = true;
  if (controller) { controller.destroy(); controller = null; }
  requestLayout();
  return true;
}

export function syncDrawerWithAgent(agent) {
  if (!isDrawerOpen() || !agent || !agent.roadmaps || !agent.roadmaps.length) return false;
  const curId = controller?.current()?.roadmapId;
  const match = agent.roadmaps.find(r => r.id === curId) || agent.roadmaps[0];
  openRoadmapDrawer(match.id, match.mode === 'owner' ? null : match.lane, null);
  return true;
}

export function refreshDrawer() {
  if (!controller) return;
  const roadmaps = app.model?.roadmaps || [];
  if (!roadmaps.length) { closeRoadmapDrawer(); return; }
  if (isDrawerOpen()) controller.refresh(roadmaps);
  else if (collapsed) updateTabLabel();
}

export function syncDrawerObfuscate() {
  if (controller) controller.setObfuscate(app.ui.obfuscate);
  if (collapsed) updateTabLabel();
}

window.addEventListener('agents-map-rebuilt', refreshDrawer);
if (tabBtn) tabBtn.addEventListener('click', expandRoadmapDrawer);

export function initDrawer(schedule) {
  requestLayout = schedule;
  window.addEventListener('resize', requestWidth);
  if (!resizer) return;
  resizer.addEventListener('pointerdown', e => {
    if (e.button !== 0 || drawer.hidden || dragging) return;
    e.preventDefault();   // Keep the current field focused while moving the divider.
    dragging = {id: e.pointerId, startX: e.clientX, startW: drawer.offsetWidth, ws: $('workspace').clientWidth};
    resizer.setPointerCapture(e.pointerId);
    resizer.classList.add('dragging');
  });
  resizer.addEventListener('pointermove', e => {
    if (dragging?.id !== e.pointerId) return;
    if (activePreset) controller?.setActivePreset(null);
    if (!dragging.moved) lastSize = '';
    activePreset = null;
    dragging.moved = true;
    customWidth = clampWidth(dragging.startW + dragging.startX - e.clientX, dragging.ws);
    requestWidth();
  });
  const end = e => {
    if (dragging?.id !== e.pointerId) return;
    if (dragging.moved) store('local', WIDTH_KEY, customWidth);
    dragging = null;
    resizer.classList.remove('dragging');
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) resizer.addEventListener(type, end);
}
