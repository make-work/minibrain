// One cutover for every inbox entrance. Read once when loading the page.
export const INBOX_IN_CHAT = true;

export const GRID = [60, 31];

export function emptyArrangement() { return { grid: GRID.slice(), windows: {}, agents: {}, groups: [] }; }

export const app = {
  graph: null,          // last graph document from the server
  model: null,          // graph turned into linked objects (model.js)
  arr: emptyArrangement(),
  shared: emptyArrangement(),
  layouts: [],
  settings: { current: "main", live: true, theme: null },
  rev: 0,               // server revision of the arrangement
  undo: null,           // label of the step Undo would take back, or null
  redo: null,
  unsaved: null,        // {label, amend} of a change the server did not accept yet
  ui: {
    view: { k: 1, tx: 0, ty: 0, auto: true },   // auto: keep fitting on resize until the user pans or zooms
    links: 'always',    // which links are drawn: 'never', 'active' (those in use), 'hover' (and those pointed at) or 'always'
    recent: true,       // also show recent agents without links
    autofit: false,
    autopack: false,    // keep the map compact while holding the latest manual move fixed
    autoDock: false,    // keep running minibrain sessions minimized in the dock
    live: true,         // refresh on a timer
    obfuscate: false,
    multiHost: false,   // the windows shown come from more than one app, so its mark stands beside each model (render.js)
    pin: null,          // {kind: 'agent'|'window', id} kept highlighted
    hover: null,        // {kind: 'agent'|'window'|'group', id} under the pointer
    indexCollapsed: false,
    tableOpen: false,
    sort: { key: 'win', dir: 1 },
    refreshError: null
  }
};

export const staleSnapshot = () => Date.now() / 1000 - app.model?.generated > 15 * 60;

export function groupOf(wid) {
  for (const g of app.arr.groups) if (g.members.indexOf(wid) >= 0) return g;
  return null;
}

// The windows removed from the map, which are in no group. Settings lists them.
export function hiddenWindows() { return app.arr.hidden_windows || []; }

export function subgroupOf(wid, g = groupOf(wid)) {
  return g?.subgroups?.find(sg => sg.members.includes(wid)) || null;
}

// Link colours a user can assign: the three validated categorical slots (see map.css).
export const LINK_COLORS = [['c1', 'Blue'], ['c2', 'Orange'], ['c3', 'Aqua']];

export function currentLayout() { return app.layouts.find(l => l.id === app.settings.current); }

export function membership(groups) {
  return new Map(groups.flatMap(g => g.members.map(id => [id, g.id])));
}

// The subgroup with this id and the group it is in now, or null when there is none.
export function findSubgroup(id, groups = app.arr.groups) {
  if (id) for (const g of groups) {
    const sg = g.subgroups?.find(s => s.id === id);
    if (sg) return {g, sg};
  }
  return null;
}

// Whether the layout gives this box a place. A View of one subgroup draws only that (model.js), but
// lays out its whole group: positions in a group are shared, so its hidden windows keep their room.
export function visible(layout, id, gid) {
  if (layout.subgroup) return findSubgroup(layout.subgroup)?.g.id === (gid || id);
  return layout.id === 'main' || layout.include == null || layout.include.includes(gid || id);
}

export function topLevelIds() {
  const members = membership(app.arr.groups);
  return [...new Set([
    ...app.arr.groups.map(g => g.id),
    ...app.model.allWins.filter(w => !members.has(w.id) && (!w.closed || app.arr.windows[w.id])).map(w => w.id)
  ])];
}

export function reconcileViewMembership(before, after, layout, primary) {
  if (!Array.isArray(layout.include) || layout.subgroup) return;
  const oldMembers = membership(before.groups), members = membership(after.groups);
  const oldGroups = new Set(before.groups.map(g => g.id)), groups = new Set(after.groups.map(g => g.id));
  const original = new Set(layout.include);
  const included = new Set(layout.include.filter(id => !members.has(id) && (!oldGroups.has(id) || groups.has(id))));
  for (const g of after.groups) {
    if (oldGroups.has(g.id)) continue;
    const contributors = g.members.filter(id => oldMembers.has(id) || Object.hasOwn(before.windows, id) ||
      Object.hasOwn(layout.windows, id) || original.has(id));
    if (primary || (contributors.length && contributors.every(id => original.has(oldMembers.get(id) || id)))) included.add(g.id);
  }
  for (const id of [...oldMembers.keys()].sort()) {
    const gid = oldMembers.get(id);
    if (!members.has(id) && (groups.has(gid) ? primary : original.has(gid))) included.add(id);
  }
  layout.include = [...included].slice(0, 5000);
}

export function effectivePosition(shared, layout, wid, members = membership(shared.groups)) {
  const gid = members.get(wid);
  if (!gid) return layout.windows[wid] || null;
  const p = layout.groups[gid], w = shared.windows[wid];
  return p && Number.isInteger(w?.dx) && Number.isInteger(w.dy) ? { x: p.x + w.dx, y: p.y + w.dy } : null;
}

function pick(source, keys) {
  return Object.fromEntries(keys.filter(k => source[k] !== undefined).map(k => [k, source[k]]));
}

function subgroupFields(g) {
  const members = new Set(g.members);
  const subgroups = (g.subgroups || []).map(sg => ({
    id: sg.id, name: sg.name, members: sg.members.filter(id => members.has(id)), ...(sg.hue ? {hue: sg.hue} : {})
  })).filter(sg => sg.members.length);
  return subgroups.length ? {subgroups} : {};
}

const windowKeys = ['cols', 'fixed', 'color', 'fill'];
// A source can own settings without occupying any cells in this View.
export function windowOptions(shared, layout, id) {
  const options = pick(shared.windows[id] || {}, windowKeys);
  if (layout.links.windows[id]) options.links = layout.links.windows[id];
  return options;
}

export function compose(shared, layout) {
  const arr = emptyArrangement(), members = membership(shared.groups);
  for (const id of new Set([...Object.keys(shared.windows), ...Object.keys(layout.windows)])) {
    const p = effectivePosition(shared, layout, id, members);
    const options = windowOptions(shared, layout, id);
    if (p) arr.windows[id] = {...options, ...p};
    else (arr.unplacedWindows ||= {})[id] = options;
  }
  if (shared.hidden_windows?.length) arr.hidden_windows = shared.hidden_windows.slice();
  arr.agents = structuredClone(shared.agents);
  for (const [id, links] of Object.entries(layout.links.agents)) {
    if (links) (arr.agents[id] ||= {}).links = links;
  }
  arr.groups = shared.groups.map(g => {
    const item = { ...pick(g, ['id', 'name', 'hue', 'fill']), members: g.members.slice(), ...subgroupFields(g) };
    if (layout.links.groups[g.id]) item.links = layout.links.groups[g.id];
    return item;
  });
  return arr;
}

export function decompose(arr, previousShared, layout) {
  const save = emptyArrangement(), members = membership(arr.groups);
  const previous = membership(previousShared.groups);
  save.groups = arr.groups.map(g => ({ ...pick(g, ['id', 'name', 'hue', 'fill']), members: g.members.slice(), ...subgroupFields(g) }));
  const unplaced = arr.unplacedWindows || {};
  for (const id of new Set([...Object.keys(previousShared.windows), ...Object.keys(arr.windows), ...Object.keys(unplaced)])) {
    const w = arr.windows[id], gid = members.get(id), anchor = layout.groups[gid];
    const old = previousShared.windows[id] || {};
    const item = save.windows[id] = pick(w || unplaced[id] || old, windowKeys);
    if (gid && anchor && w) Object.assign(item, { dx: w.x - anchor.x, dy: w.y - anchor.y });
    else if (!w && gid && gid === previous.get(id)) Object.assign(item, pick(old, ['dx', 'dy']));
  }
  for (const [id, a] of Object.entries(arr.agents)) {
    const item = pick(a, ['color', 'fill']);
    if (Object.keys(item).length) save.agents[id] = item;
  }
  if (arr.hidden_windows?.length) save.hidden_windows = arr.hidden_windows.slice().sort();
  return save;
}
