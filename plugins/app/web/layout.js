// Operations on the arrangement: where boxes sit and which group they belong to.
// They update absolute positions and the current layout without drawing or writing.
// Automatic placement never shifts an established box.

import { app, compose, currentLayout, groupOf, hiddenWindows, membership, subgroupOf, visible, windowOptions } from './state.js';
import { CW, CH, FRAME_PAD_X, FRAME_PAD_TOP, GAPX, GAPY, bounds, conflicts, framePixels, frameRect, gather, hit, nearestFree, pack, placementCheck, settle, tidy } from './grid.js';
import { discoveryPoint, forgetPoint } from './server.js';
import { forceLayout } from './forces.js';
import { HUES, groupHue } from './colors.js';
import { boxIds, folderBoxes, sizeBox } from './model.js';
import { byName, cleanName } from './util.js';

function entry(wid) { return app.arr.windows[wid]; }

// Both source ids find the same box. Only its anchor occupies grid cells.
function layoutWindow(id) {
  const w = app.model.winById.get(id) || app.model.allWinById.get(id);
  return w?.id === id ? w : null;
}

function setPos(wid, x, y) {
  const e = app.arr.windows[wid];
  if (e) { e.x = x; e.y = y; } else app.arr.windows[wid] = { x: x, y: y };
}

export function boxOf(w) {
  const e = entry(w.id), g = groupOf(w.id);
  return { id: w.id, x: e.x, y: e.y, w: w.wc, h: w.hc, g: g ? g.id : null };
}

function placementFor(layout) {
  if (layout === currentLayout()) return {arr: app.arr, layoutWins: app.model.layoutWins, winById: app.model.winById};
  const arr = compose(app.shared, layout);
  // Include pending Main positions before choosing which source anchors a folder.
  if (layout.id === 'main') {
    const members = membership(arr.groups);
    for (const w of app.model.allWins) {
      const p = discoveryPoint(w.id);
      if (p && !arr.windows[w.id] && !members.has(w.id)) arr.windows[w.id] = {...app.shared.windows[w.id], ...p};
    }
  }
  return {arr, ...folderBoxes(app.model, arr, layout, app.shared)};
}

export function scene(layoutId = currentLayout().id) {
  const layout = app.layouts.find(l => l.id === layoutId);
  return boxesFor(placementFor(layout), layout);
}

export function sceneConflicts(boxes = scene()) {
  const c = conflicts(boxes), subgroups = new Set();
  for (const g of app.arr.groups) {
    if (!g.subgroups?.length) continue;
    const local = conflicts(subgroupBoxes(g, boxes));
    for (const id of local.boxes) c.boxes.add(id);
    for (const id of local.groups) subgroups.add(id);
  }
  return {...c, subgroups, total: c.boxes.size + c.groups.size + subgroups.size};
}

function boxesFor({arr, layoutWins}, layout) {
  const boxes = new Map(), members = membership(arr.groups);
  for (const w of layoutWins) {
    if (w.emptyT3) continue;
    const p = arr.windows[w.id], g = members.get(w.id);
    if (p && visible(layout, w.id, g)) boxes.set(w.id, {id: w.id, x: p.x, y: p.y, w: w.wc, h: w.hc, g});
  }
  return boxes;
}

export function translateGroup(g, dx, dy) {
  const anchor = currentLayout().groups[g.id];
  const point = {x: anchor.x + dx, y: anchor.y + dy};
  currentLayout().groups[g.id] = point;
  for (const id of g.members) {
    const w = entry(id);
    if (w) setPos(id, w.x + dx, w.y + dy);
  }
  return {groups: {[g.id]: point}};
}

export function setStandalone(id, x, y) {
  setPos(id, x, y);
  const point = currentLayout().windows[id] = {x, y};
  return {windows: {[id]: point}};
}

export function openMembers(g) {
  return g.members.map(id => app.model.winById.get(id)).filter((w, i) => w?.id === g.members[i]);
}

// The placed windows of a group that take up room: those drawn, and in a View of one subgroup the
// hidden rest too. Asked of the group, not of the View: an edit may just have emptied its subgroup.
function laidOutMembers(g) {
  const wins = currentLayout().subgroup ? g.members.map(layoutWindow).filter(Boolean) : openMembers(g);
  return wins.filter(w => !w.emptyT3 && entry(w.id));
}

function readingOrder(a, b) {
  const ea = entry(a.id), eb = entry(b.id);
  if (!ea || !eb) return byName(a, b);
  return ea.y - eb.y || ea.x - eb.x || byName(a, b);
}

// Moves these windows (one box, or members of one group) together to the nearest free spot.
// `ids` shift with them: windows not on the map now keep their place among the others.
function ensureClear(wins, ids = wins.map(w => w.id)) {
  const moving = wins.filter(function (w) { return entry(w.id); }).map(boxOf);
  if (!moving.length) return;
  const off = nearestFree(scene(), moving);   // if a member has no free spot it stays and is marked too close
  if (off.dx || off.dy) shift(ids, off.dx, off.dy);
}

function ensureClearGroup(g) { ensureClear(laidOutMembers(g), g.members); }

function shift(ids, dx, dy) {
  for (const id of ids) {
    const p = entry(id);
    if (p) setPos(id, p.x + dx, p.y + dy);
  }
}

// Find a missing position near its siblings, linked neighbours, or below the map.
function place(w, g, boxes, fallback) {
  const peers = [...w.peers.keys()].map(peer => boxes.get(peer.id)).filter(Boolean);
  const bb = bounds([...boxes.values()]);
  const siblings = g ? [...boxes.values()].filter(b => b.g === g) : [];
  const gb = bounds(siblings);
  const mean = coord => Math.round(peers.reduce((sum, p) => sum + p[coord], 0) / peers.length);
  const at = siblings.length ? {x: gb.x1, y: gb.y0}
    : fallback || (peers.length ? {x: mean('x'), y: mean('y')} : {x: bb.x0, y: bb.y1});
  const b = {id: w.id, ...at, w: w.wc, h: w.hc, g};
  const {dx, dy} = nearestFree(boxes, [b]);
  return {x: b.x + dx, y: b.y + dy};
}

export function placeMissing(viewW, viewH) {
  const current = currentLayout(), main = app.layouts[0], arr = app.arr;
  const target = placementFor(main);
  const boxes = boxesFor(target, main), localBoxes = current === main ? boxes : scene();
  const members = membership(arr.groups), seeds = {main_windows: {}}, patch = {windows: {}};
  let saveChanged = false;
  // A closed window is given no place, except one just restored from Hidden: arr.returning names those until here.
  const ordered = list => list.filter(w => !w.emptyT3 && (!w.closed || (arr.returning?.has(w.id) && !entry(w.id))))
    .sort((a, b) => b.peers.size - a.peers.size || byName(a, b));
  const wins = ordered(app.model.layoutWins);
  const first = !boxes.size && wins.length
    ? forcePositions(ordered(target.layoutWins).filter(w => !members.has(w.id) && visible(main, w.id)), boxes, viewW, viewH)
    : new Map();
  for (const w of wins) {
    const id = w.id, gid = members.get(id);
    const options = app.shared.windows[id] || {};
    const mainAnchor = gid && (main.groups[gid] || current.groups[gid] || {x: 0, y: 0});
    // A filtered View may show just one source. Reserve and seed its Main box once.
    const mainWin = target.winById.get(id) || w, mainId = mainWin.id;
    const priorPoint = discoveryPoint(mainId), seeded = seeds.main_windows[mainId];
    const discovered = !main.windows[mainId] && !priorPoint && !seeded;
    let mainPoint = target.arr.windows[mainId] || seeded || (!gid && priorPoint);
    if (!mainPoint || discovered) {
      const p = mainPoint || first.get(mainId) || place(mainWin, gid, boxes, mainAnchor);
      if (!mainPoint) {
        mainPoint = {x: p.x, y: p.y};
        if (visible(main, mainId, gid)) boxes.set(mainId, {id: mainId, ...mainPoint, w: mainWin.wc, h: mainWin.hc, g: gid});
      }
      if (discovered) {
        const point = {x: p.x, y: p.y};
        seeds.main_windows[mainId] = point;
        // Discovery persists only mainId. A View showing the other source needs its own layout patch.
        if (id === mainId && (!mainWin.sources || w.inView)) current.windows[id] ??= point;
        saveChanged = true;
      }
    }
    if (mainWin.sources && !w.inView) continue;
    if (!entry(id)) {
      if (gid) {
        // A migrated group can have no positioned members and no anchor.
        // With no prior effective member position, reconciliation uses the origin.
        const anchor = current.groups[gid] ??= {x: 0, y: 0};
        const dx = options.dx ?? mainPoint.x - mainAnchor.x;
        const dy = options.dy ?? mainPoint.y - mainAnchor.y;
        const point = {x: anchor.x + dx, y: anchor.y + dy};
        arr.windows[id] = {...options, ...point};
        delete arr.windows[id].dx; delete arr.windows[id].dy;
        if (!('dx' in options)) saveChanged = true;
      } else {
        const p = current.windows[id] || (current === main ? mainPoint : place(w, null, localBoxes));
        if (!current.windows[id]) {
          current.windows[id] = patch.windows[id] = {x: p.x, y: p.y};
        }
        arr.windows[id] = {...options, x: p.x, y: p.y};
      }
      delete arr.unplacedWindows?.[id];
      if (current.links.windows[id]) entry(id).links = current.links.windows[id];
      if (visible(current, id, gid)) localBoxes.set(id, boxOf(w));
    }
    if (w.colsKeep && entry(id).cols !== w.colsKeep) { entry(id).cols = w.colsKeep; saveChanged = true; }
  }
  // Discovery seeds only the Main anchor. Saves must still know both sources,
  // even in a View that excludes the entire box or when only the peer is new.
  for (const w of target.layoutWins) {
    if (!w.sources) continue;
    for (const {id} of w.sources) {
      if (!app.shared.windows[id]) saveChanged = true;
      if (!entry(id)) (arr.unplacedWindows ||= {})[id] ??= windowOptions(app.shared, current, id);
    }
  }
  delete arr.returning;
  return {saveChanged, seeds, patch};
}

// Temporarily normalise each rigid block for the force solver.
function forcePositions(wins, boxes, viewW, viewH) {
  const nodes = [], nodeOf = new Map(), empties = [], groups = new Map();
  for (const w of wins) {
    const b = boxes.get(w.id);
    if (!b?.g) continue;
    if (!groups.has(b.g)) groups.set(b.g, []);
    groups.get(b.g).push(w);
  }
  for (const [gid, members] of groups) {
    const cells = members.map(w => boxes.get(w.id)), bb = bounds(cells);
    const block = cells.map(b => ({...b, x: b.x - bb.x0, y: b.y - bb.y0}));
    const frame = framePixels(block);
    const g = app.arr.groups.find(g => g.id === gid);
    const node = {id: 'group:' + gid, name: g.name, w: frame.w, h: frame.h + CH, peers: new Map(), weight: 0, block, group: true};
    members.forEach(w => { node.weight += w.agents.length; nodeOf.set(w, node); });
    nodes.push(node);
  }
  wins.forEach(function (w) {
    if (nodeOf.has(w)) return;
    if (!w.agents.length) { empties.push(w); return; }
    const node = { id: w.id, name: w.sourceName, w: w.w, h: w.h, peers: new Map(), weight: w.agents.length,
      block: [{ id: w.id, x: 0, y: 0, w: w.wc, h: w.hc, g: null }] };
    nodeOf.set(w, node);
    nodes.push(node);
  });
  wins.forEach(function (w) {
    const a = nodeOf.get(w);
    if (a) w.peers.forEach(function (count, peer) {
      const b = nodeOf.get(peer);
      if (b && b !== a) a.peers.set(b, (a.peers.get(b) || 0) + count);
    });
  });
  forceLayout(nodes, Math.max(300, viewW || 1400), Math.max(300, viewH || 800), GAPX + 16, GAPY);
  // nearest to the middle first, so rounding pushes boxes outwards, not into each other
  nodes.sort(function (a, b) { return Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y) || byName(a, b); });
  const placed = settle(nodes.map(function (node) {
    let x0, y0;
    if (node.group) {   // the node is the frame plus its title; the block starts FRAME_PAD_X in and FRAME_PAD_TOP down
      x0 = Math.round((node.x - node.w / 2 + FRAME_PAD_X) / CW);
      y0 = Math.round((node.y - node.h / 2 + CH + FRAME_PAD_TOP) / CH);
    } else {
      x0 = Math.round((node.x - node.w / 2) / CW);
      y0 = Math.round((node.y - node.h / 2) / CH);
    }
    return node.block.map(function (b) { return Object.assign({}, b, { x: b.x + x0, y: b.y + y0 }); });
  }));
  // windows with no agents: a tidy row under the map
  const bb = bounds(Array.from(placed.values()));
  let cx = bb.x0, cy = bb.y1 + 1;
  empties.sort(byName).forEach(function (w) {
    if (cx > bb.x0 && cx + w.wc > Math.max(bb.x1, bb.x0 + 24)) { cx = bb.x0; cy += w.hc; }
    const b = { id: w.id, x: cx, y: cy, w: w.wc, h: w.hc, g: null };
    const off = nearestFree(placed, [b]);
    b.x += off.dx; b.y += off.dy;
    placed.set(w.id, b);
    cx = b.x + b.w; cy = b.y;
  });
  return placed;
}

function moveBlocks(positions) {
  const patch = {groups: {}, windows: {}};
  for (const [id, p] of positions) {
    const before = entry(id), g = groupOf(id);
    if (g && g.id in patch.groups) continue;
    const dx = p.x - before.x, dy = p.y - before.y;
    if (!dx && !dy) continue;
    if (g) Object.assign(patch.groups, translateGroup(g, dx, dy).groups);
    else Object.assign(patch.windows, setStandalone(id, p.x, p.y).windows);
  }
  return patch;
}

export function subgroupBoxes(parent, boxes = scene()) {
  const members = membership(parent.subgroups || []);
  return new Map(parent.members.flatMap(id => boxes.has(id) ? [[id, {...boxes.get(id), g: members.get(id) || null}]] : []));
}

function tidyGroupSubgroups(parent) {
  // Without its subgroup a View of it has an empty scene(), but the group still has to be tidied.
  const boxes = currentLayout().subgroup ? new Map(laidOutMembers(parent).map(w => [w.id, boxOf(w)])) : scene();
  return applyPositions(tidy(subgroupBoxes(parent, boxes), true));
}

function resolvePinned(pinned, boxes) {
  if (!pinned) return null;
  if (pinned.kind === 'win') {
    if (!boxes.has(pinned.id)) return null;
    const g = groupOf(pinned.id);
    const sg = g ? subgroupOf(pinned.id, g) : null;
    return { kind: 'win', id: pinned.id, groupId: g?.id || null, subgroupId: sg?.id || null };
  }
  if (pinned.kind === 'subgroup') {
    const g = app.arr.groups.find(x => x.id === pinned.groupId);
    const sg = g?.subgroups?.find(s => s.id === pinned.subgroupId);
    if (!sg || !sg.members.some(id => boxes.has(id))) return null;
    return { kind: 'subgroup', groupId: g.id, subgroupId: sg.id };
  }
  if (pinned.kind === 'group') {
    const g = app.arr.groups.find(x => x.id === pinned.groupId);
    if (!g || !g.members.some(id => boxes.has(id))) return null;
    return { kind: 'group', groupId: g.id };
  }
  return null;
}

function arrangeSubgroups(parent, arrange, inner = () => true, outer = true, pinned = null) {
  let changed = false;
  const boxes = subgroupBoxes(parent);
  const pinSg = pinned?.groupId === parent.id ? pinned.subgroupId : null;
  const pinWin = pinned?.kind === 'win' && pinned.groupId === parent.id ? pinned.id : null;
  for (const sg of parent.subgroups) {
    if (!inner(sg.id)) continue;
    const members = new Map(sg.members.flatMap(id => boxes.has(id) ? [[id, {...boxes.get(id), g: null}]] : []));
    const innerPinned = pinWin && members.has(pinWin) ? new Set([pinWin]) : null;
    if (members.size > 1 && applyPositions(arrange(members, innerPinned))) changed = true;
  }
  const outerPinned = pinSg ? new Set([pinSg]) : (pinWin && boxes.has(pinWin) ? new Set([pinWin]) : null);
  return (outer && applyPositions(arrange(subgroupBoxes(parent), outerPinned))) || changed;
}

export function tidyMembers(only = null) {
  const groups = new Map();
  for (const b of scene().values()) {
    if (!b.g) continue;
    if (!groups.has(b.g)) groups.set(b.g, new Map());
    // Treat siblings as standalone boxes so only their own rectangles constrain placement.
    groups.get(b.g).set(b.id, {...b, g: null});
  }
  let changed = false;
  for (const g of app.arr.groups) {
    if (only && g.id !== only) continue;
    if (!groups.has(g.id)) continue;
    if (g.subgroups?.length ? arrangeSubgroups(g, boxes => tidy(boxes, true))
      : applyPositions(tidy(groups.get(g.id), true))) changed = true;
  }
  return changed;
}

export function tidyAll() { return moveBlocks(tidy(scene())); }

// Explicit packing tightens all interiors in scope. Automatic packing can limit
// scope or hold the latest manually moved entity fixed while compacting around it.
export function packMembers(only = null, {group = () => true, subgroup = () => true} = {}, pinned = null) {
  const boxes = scene();
  const pin = resolvePinned(pinned, boxes);
  let changed = false;
  for (const g of app.arr.groups) {
    if (only && g.id !== only) continue;
    if (g.subgroups?.length) {
      if (arrangeSubgroups(g, (members, p) => pack(members, {anchor: 'top-left', pinned: p}), subgroup, group(g.id), pin)) changed = true;
      continue;
    }
    if (!group(g.id)) continue;
    const members = new Map(), fixed = [];
    for (const id of g.members) {
      const b = boxes.get(id);
      if (b) {
        members.set(id, { ...b, g: null });
      } else {
        const p = entry(id), w = layoutWindow(id);
        if (p && w && !w.emptyT3) fixed.push({ x: p.x, y: p.y, w: w.wc, h: w.hc });
      }
    }
    if (members.size < 2) continue;
    const innerPinned = pin?.kind === 'win' && pin.groupId === g.id && members.has(pin.id) ? new Set([pin.id]) : null;
    if (applyPositions(pack(members, { fixed, anchor: 'top-left', pinned: innerPinned }))) changed = true;
  }
  return changed;
}

export function packAll(pinned = null) {
  const boxes = scene();
  const pin = resolvePinned(pinned, boxes);
  const topId = pin ? (pin.groupId || (pin.kind === 'win' ? pin.id : null)) : null;
  return moveBlocks(pack(boxes, { pinned: topId ? new Set([topId]) : null }));
}

// Drops one box, or the open members of one group shifted together, at the free spot
// nearest to the wanted cells. `wanted` maps window id -> {x, y}. Returns the final
// cells per id (same shape), without changing the arrangement; null when a group
// member has no free spot (its group's frame would cover other boxes wherever it went).
export function subgroupLanding(parent, sg, wins, wanted) {
  const boxes = scene(), local = subgroupBoxes(parent, boxes);
  const moving = wins.map(w => ({...boxOf(w), ...wanted.get(w.id), g: sg?.id || null}));
  const clearLocal = placementCheck(local, moving);
  const off = nearestFree(boxes, moving.map(b => ({...b, g: parent.id})), null, Infinity, clearLocal);
  if (off.stuck) return null;
  return new Map(moving.map(b => [b.id, {...b, x: b.x + off.dx, y: b.y + off.dy}]));
}

export function landing(wins, wanted) {
  const parent = wins.length === 1 && groupOf(wins[0].id);
  if (parent?.subgroups?.length) return subgroupLanding(parent, subgroupOf(wins[0].id, parent), wins, wanted);
  return groupLanding(wins, wanted);
}

export function groupLanding(wins, wanted) {
  const moving = wins.map(function (w) {
    const g = groupOf(w.id), p = wanted.get(w.id);
    return { id: w.id, x: p.x, y: p.y, w: w.wc, h: w.hc, g: g ? g.id : null };
  });
  const off = nearestFree(scene(), moving), out = new Map();
  if (off.stuck) return null;
  moving.forEach(function (b) { out.set(b.id, { x: b.x + off.dx, y: b.y + off.dy, w: b.w, h: b.h, g: b.g }); });
  return out;
}

export function applyPositions(cells) {
  let changed = false;
  cells.forEach(function (p, id) {
    const e = entry(id);
    if (!e || e.x !== p.x || e.y !== p.y) { setPos(id, p.x, p.y); changed = true; }
  });
  return changed;
}

// cols: a number the user fixes, or null for automatic (by agent count).
export function setCols(w, cols) {
  const e = entry(w.id);
  if (cols) { e.cols = cols; e.fixed = true; } else { delete e.cols; delete e.fixed; }
  sizeBox(w, app.arr);
  if (w.colsKeep) e.cols = w.colsKeep;
}

// ---- groups: membership is stored; the frame is always derived from the members ----

function leaveGroups(wid) {
  for (const g of app.arr.groups) {
    g.members = g.members.filter(id => id !== wid);
    removeFromSubgroup(g, {id: wid});
  }
  app.arr.groups = app.arr.groups.filter(function (g) { return g.members.length; });
}

export function newSubgroupId(parent) {
  const ids = new Set([...app.arr.groups, parent].flatMap(g => (g.subgroups || []).map(sg => sg.id)));
  let id;
  do { id = 's' + Array.from(crypto.getRandomValues(new Uint8Array(6)), n => n.toString(16).padStart(2, '0')).join(''); }
  while (ids.has(id));
  return id;
}

export function clearSubgroups(parent) { delete parent.subgroups; }

export function ungroupSubgroup(parent, sg) {
  parent.subgroups = (parent.subgroups || []).filter(s => s.id !== sg.id);
  if (!parent.subgroups.length) clearSubgroups(parent);
}

export function removeFromSubgroup(parent, w) {
  const sg = subgroupOf(w.id, parent);
  if (!sg) return;
  const ids = boxIds(w);
  sg.members = sg.members.filter(id => !ids.includes(id));
  if (!sg.members.length) ungroupSubgroup(parent, sg);
}

function parentEnvelope(parent) {
  return frameRect(laidOutMembers(parent).map(boxOf));
}

// `force` clears the group even when its frame did not grow: it was not drawn before.
function tidyAndClear(parent, before, force = false) {
  tidyGroupSubgroups(parent);
  const after = parentEnvelope(parent);
  if (force || after.x < before.x || after.y < before.y || after.x + after.w > before.x + before.w
      || after.y + after.h > before.y + before.h) ensureClearGroup(parent);
}

export function createSubgroup(parent, name, w) {
  const previous = subgroupOf(w.id, parent);
  if (!parent.members.includes(w.id) || ((parent.subgroups?.length ?? 0) >= 100 && previous?.members.length !== boxIds(w).length)) return null;
  const before = parentEnvelope(parent);
  removeFromSubgroup(parent, w);
  const sg = {id: newSubgroupId(parent), name: cleanName(name) || 'subgroup', members: boxIds(w)};
  (parent.subgroups ||= []).push(sg);
  tidyAndClear(parent, before);
  return sg;
}

export function addToSubgroup(parent, sg, w) {
  if (!parent.members.includes(w.id) || !parent.subgroups?.includes(sg) || sg.members.includes(w.id)) return false;
  const before = parentEnvelope(parent);
  removeFromSubgroup(parent, w);
  sg.members.push(...boxIds(w));
  tidyAndClear(parent, before);
  return true;
}

function folderBuckets(parent) {
  const buckets = new Map(), layout = currentLayout();
  // This command edits the whole group, including siblings outside a subgroup View.
  const {winById} = layout.subgroup ? folderBoxes(app.model, app.arr, layout, app.shared) : app.model;
  for (const id of parent.members) {
    const w = winById.get(id) || app.model.allWinById.get(id);
    if (w?.id !== id || w.emptyT3 || !entry(id)) continue;
    const folder = w.folder || w.sources?.find(source => source.folder)?.folder;
    if (!folder) continue;
    const key = folder.toLowerCase();
    if (!buckets.has(key)) buckets.set(key, {name: folder, boxes: []});
    buckets.get(key).boxes.push(w);
  }
  // A shared box counts once for eligibility and ordering, then contributes both IDs.
  const plans = [...buckets.values()].filter(sg => sg.boxes.length >= 2)
    .sort((a, b) => b.boxes.length - a.boxes.length).slice(0, 100)
    .map(({name, boxes}) => ({name, members: boxes.flatMap(boxIds)}));
  if (plans.length === 1 && plans[0].members.length === parent.members.length) return [];
  return plans;
}

export function canSubgroupByFolder(parent) { return folderBuckets(parent).length > 0; }

function sharedArea(a, b) {
  return Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
}

function nudgeFolderMembers(parent) {
  const boxes = subgroupBoxes(parent);
  const blocks = parent.subgroups.map(sg => sg.members.map(id => boxes.get(id)).filter(Boolean)).filter(b => b.length);
  for (const b of boxes.values()) {
    if (b.g || !blocks.some(block => hit(b, frameRect(block)))) continue;
    const off = nearestFree(boxes, [b]);
    b.x += off.dx; b.y += off.dy;
  }
  for (const block of blocks) {
    if (block.length < 2) continue;
    const siblings = blocks.filter(other => other !== block);
    for (const b of block) {
      const outer = frameRect(block), others = siblings.map(frameRect);
      if (!siblings.some((other, i) => other.length > 1 && hit(b, others[i]))) continue;
      const rest = block.filter(o => o !== b), inner = frameRect(rest);
      if (others.every(o => sharedArea(inner, o) === sharedArea(outer, o))) continue;
      const center = bounds(rest);
      const wanted = {...b, x: Math.round((center.x0 + center.x1 - b.w) / 2),
        y: Math.round((center.y0 + center.y1 - b.h) / 2)};
      const obstacles = new Map([...boxes].map(([id, box]) => [id, box.g === b.g ? {...box, g: null} : box]));
      const improves = ([moved]) => {
        const next = frameRect([...rest, moved]);
        const deltas = others.map(o => sharedArea(next, o) - sharedArea(outer, o));
        return deltas.every(d => d <= 0) && deltas.some(d => d < 0);
      };
      // Only search around the remaining members, not across the map.
      const off = nearestFree(obstacles, [{...wanted, g: null}], null, Math.max(b.w * CW, b.h * CH) * 2, improves);
      if (!off.stuck) Object.assign(b, {x: wanted.x + off.dx, y: wanted.y + off.dy});
    }
  }
  applyPositions(boxes);
}

export function subgroupByFolder(parent) {
  const plans = folderBuckets(parent);
  if (!plans.length) return null;
  const before = parentEnvelope(parent);
  const parentHue = groupHue(parent);
  const hues = ['blue', 'green', 'orange', 'violet', 'teal', 'red', 'yellow',
    'magenta', 'aqua', 'lime', 'pink', 'indigo', 'brown', 'grey']
    .filter(id => id !== parentHue && HUES.some(([hue]) => hue === id));
  parent.subgroups = [];
  for (const [i, plan] of plans.entries()) {
    parent.subgroups.push({...plan, name: cleanName(plan.name) || 'subgroup', id: newSubgroupId(parent), hue: hues[i % hues.length]});
  }
  nudgeFolderMembers(parent);
  tidyAndClear(parent, before);
  return parent.subgroups;
}

function newGroupId() {
  let id;
  do { id = 'g' + Array.from(crypto.getRandomValues(new Uint8Array(6)), n => n.toString(16).padStart(2, '0')).join(''); }
  while (app.arr.groups.some(g => g.id === id) || app.layouts.some(l => id in l.groups || l.include?.includes(id) || id in l.links.groups));
  return id;
}

function newGroup(name, wins) {
  const id = newGroupId();
  const members = wins.flatMap(boxIds);
  members.forEach(leaveGroups);
  const g = { id: id, name: cleanName(name) || 'group', members };
  app.arr.groups.push(g);
  return g;
}

// The limits here and under nesting match the server's (agents_map.py, clean_save): change both together.
export function canJoin(g, w) { return g.members.length + boxIds(w).length <= 1000; }

// Whether a window can start a group: the group it empties makes room for the new one.
export function canCreateGroup(w) { return app.arr.groups.length < 200 || groupOf(w.id)?.members.length === boxIds(w).length; }

export function createGroup(name, w) {
  if (!canCreateGroup(w)) return null;
  const g = newGroup(name, [w]);
  ensureClear([w]);   // the frame claims more room than the bare box did
  return seedGroup(g);
}

function seedGroup(g) {
  const bb = bounds(g.members.filter(entry).map(entry).map(p => ({...p, w: 0, h: 0})));
  const point = currentLayout().groups[g.id] = {x: bb.x0, y: bb.y0};
  return {groups: {[g.id]: point}};
}

export function addToGroup(g, w) {
  if (!canJoin(g, w)) return false;
  const others = g.members.map(layoutWindow).filter(o => o && !o.emptyT3 && o !== w && entry(o.id));
  const ids = boxIds(w);
  ids.forEach(leaveGroups);
  g = app.arr.groups.filter(function (x) { return x.id === g.id; })[0] || g;
  g.members.push(...ids);
  if (app.arr.groups.indexOf(g) < 0) app.arr.groups.push(g);
  if (others.length) {   // drop it beside the group's other members
    const bb = bounds(others.map(boxOf));
    setPos(w.id, bb.x1, bb.y0);
  }
  if (visible(currentLayout(), w.id, g.id)) ensureClear([w]);
  return true;
}

export function removeFromGroup(w) {
  const ids = boxIds(w);
  ids.forEach(leaveGroups);
  ensureClear([w]);   // it may sit inside its former group's frame
  return detach(ids);
}

// Takes a window off the map. One of a group's leaves no position behind; one of its own keeps its own for a restore.
export function removeFromMap(w) {
  const ids = boxIds(w);
  for (const id of ids) {
    if (!groupOf(id)) continue;
    leaveGroups(id);
    delete app.arr.windows[id];
    for (const layout of app.layouts) delete layout.windows[id];
    forgetPoint(id);
  }
  app.arr.hidden_windows = [...new Set([...hiddenWindows(), ...ids])].sort();
}

export function restoreToMap(ids) {
  app.arr.hidden_windows = hiddenWindows().filter(id => !ids.includes(id));
  app.arr.returning = new Set(ids);
}

export function ungroup(g) {
  app.arr.groups = app.arr.groups.filter(function (x) { return x.id !== g.id; });
  return detach(g.members);
}

// ---- nesting: groups hold subgroups, and subgroups hold only windows ----

// Whether `dest` has room for one more subgroup of `count` windows from outside it.
export function canNest(dest, count) {
  return (dest.subgroups?.length ?? 0) < 100 && dest.members.length + count <= 1000;
}

// Whether a subgroup can become a group: a parent it empties makes room for it.
export function canPromote(parent, sg) {
  return app.arr.groups.length < 200 || sg.members.length === parent.members.length;
}

function dropGroup(g) { app.arr.groups = app.arr.groups.filter(x => x.id !== g.id); }

// Takes a subgroup and its windows out of its group; a group left empty goes too.
function takeSubgroup(parent, sg) {
  const leaving = new Set(sg.members);
  ungroupSubgroup(parent, sg);
  parent.members = parent.members.filter(id => !leaving.has(id));
  if (!parent.members.length) dropGroup(parent);
}

// Shifts these windows as one rigid block to just right of the group's own windows.
function moveBeside(g, ids) {
  const boxes = list => list.map(layoutWindow).filter(w => w && !w.emptyT3 && entry(w.id)).map(boxOf);
  const settled = boxes(g.members), moving = boxes(ids);
  if (!settled.length || !moving.length) return;
  const to = bounds(settled), from = bounds(moving);
  shift(ids, to.x1 + 1 - from.x0, to.y0 - from.y0);
}

// Adds `sg`, whose windows are in no other group by now, to `dest` beside its windows.
function nestSubgroup(dest, sg) {
  const hadOpen = openMembers(dest).length > 0, before = parentEnvelope(dest);
  moveBeside(dest, sg.members);
  dest.members.push(...sg.members.filter(id => !dest.members.includes(id)));
  (dest.subgroups ||= []).push(sg);
  // In a View without `dest` there is nothing to clear: its windows are not drawn.
  if (visible(currentLayout(), dest.id) && openMembers(dest).length) tidyAndClear(dest, before, !hadOpen);
  return {group: dest, subgroup: sg};
}

// A flat group as a subgroup of `parent`, keeping its name, hue and windows.
function asSubgroup(parent, g) {
  const hue = groupHue(g);
  return {id: newSubgroupId(parent), name: g.name, members: g.members.slice(), ...(hue ? {hue} : {})};
}

export function addGroupToGroup(dest, src) {
  if (!dest || !src || dest.id === src.id || src.subgroups?.length || !src.members.length
      || !canNest(dest, src.members.length)) return null;
  const sg = asSubgroup(dest, src);
  dropGroup(src);
  return nestSubgroup(dest, sg);
}

export function wrapGroupInNewGroup(name, src) {
  if (!src || src.subgroups?.length || !src.members.length) return null;
  const next = {id: newGroupId(), name: cleanName(name) || 'group', members: src.members.slice()};
  next.subgroups = [asSubgroup(next, src)];
  dropGroup(src);
  app.arr.groups.push(next);
  tidyGroupSubgroups(next);
  ensureClearGroup(next);
  return {group: next, subgroup: next.subgroups[0], seeds: seedGroup(next)};
}

export function promoteSubgroup(parent, sg) {
  if (!parent || !sg || !parent.subgroups?.includes(sg) || !sg.members.length || !canPromote(parent, sg)) return null;
  const next = {id: newGroupId(), name: sg.name, members: sg.members.slice(), ...(sg.hue ? {hue: sg.hue} : {})};
  takeSubgroup(parent, sg);
  app.arr.groups.push(next);
  ensureClearGroup(next);
  return {group: next, seeds: seedGroup(next)};
}

export function moveSubgroupToGroup(parent, sg, dest) {
  if (!parent || !sg || !dest || parent.id === dest.id || !parent.subgroups?.includes(sg) || !sg.members.length
      || !canNest(dest, sg.members.length)) return null;
  const moved = {id: sg.id, name: sg.name, members: sg.members.slice(), ...(sg.hue ? {hue: sg.hue} : {})};
  takeSubgroup(parent, sg);
  return nestSubgroup(dest, moved);
}

function detach(ids) {
  const windows = {};
  for (const id of ids) {
    const p = entry(id);
    if (p) Object.assign(windows, setStandalone(id, p.x, p.y).windows);
  }
  return {windows};
}

function tokens(name) { return name.split(/[-_.\s]+/).filter(Boolean); }

// Packs a group's open members into one block near where they were.
function gatherGroup(g) {
  const members = openMembers(g).filter(function (w) { return entry(w.id); }).sort(readingOrder);
  if (!members.length) return;
  const rel = gather(members.map(function (w) { return { id: w.id, w: w.wc, h: w.hc }; }));
  const bb = bounds(members.map(boxOf));
  let wide = 0, high = 0;
  members.forEach(function (w) { wide = Math.max(wide, rel.get(w.id).x + w.wc); high = Math.max(high, rel.get(w.id).y + w.hc); });
  const x0 = Math.round((bb.x0 + bb.x1 - wide) / 2), y0 = Math.round((bb.y0 + bb.y1 - high) / 2);
  const wanted = new Map();
  members.forEach(function (w) { wanted.set(w.id, { x: x0 + rel.get(w.id).x, y: y0 + rel.get(w.id).y }); });
  applyPositions(landing(members, wanted) || wanted);
}

// Proposes groups for ungrouped windows from their names: windows sharing their first
// two name parts ("studio-print-…") form a group; what is left of those sharing the
// first part ("gallery-…") forms another. Existing groups are not touched.
// Returns the names of the groups created.
export function groupByPrefix() {
  const buckets = new Map();
  app.model.wins.forEach(function (w) {
    if (groupOf(w.id)) return;
    const t = tokens(w.sourceName.toLowerCase());
    if (!t.length) return;
    if (!buckets.has(t[0])) buckets.set(t[0], []);
    buckets.get(t[0]).push(w);
  });
  const plans = [];
  function make(wins) {
    const parts = wins.map(function (w) { return tokens(w.sourceName); });
    let n = 0;
    while (parts.every(function (p) { return p.length > n && p[n].toLowerCase() === parts[0][n].toLowerCase(); })) n++;
    plans.push({ name: parts[0].slice(0, Math.max(1, n)).join('-'), wins: wins.slice().sort(byName) });
  }
  buckets.forEach(function (wins) {
    if (wins.length < 2) return;
    const subs = new Map(), rest = [];
    wins.forEach(function (w) {
      const key = tokens(w.sourceName.toLowerCase())[1] || '';
      if (!subs.has(key)) subs.set(key, []);
      subs.get(key).push(w);
    });
    subs.forEach(function (sub, key) {
      if (key && sub.length >= 2 && sub.length < wins.length) make(sub); else rest.push.apply(rest, sub);
    });
    if (rest.length >= 2) make(rest);
  });
  // One group at a time, largest first: a group that exists but is not packed yet has a
  // frame spanning wherever its windows happen to be, and would push the others away.
  plans.sort(function (a, b) { return b.wins.length - a.wins.length || a.name.localeCompare(b.name); });
  const seeds = {groups: {}};
  const names = plans.map(function (plan) {
    const g = newGroup(plan.name, plan.wins);
    gatherGroup(g);
    Object.assign(seeds.groups, seedGroup(g).groups);
    return g.name;
  });
  return {names, seeds};
}
