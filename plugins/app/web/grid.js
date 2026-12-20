// Grid geometry. Pure: no DOM, no state.
//
// A box is a rectangle in grid cells {id, x, y, w, h, g}: top-left corner, size
// including the free gap kept right of and below it, and its group id (or null).
// Sizes and gaps are whole cells, so "is this spot free" is integer arithmetic.

export const CHIP_W = 232, CHIP_H = 54, GAP = 8, GAP_Y = 16, PAD = 12, PAD_Y = 16;
export const SUB_INDENT = 12, SUB_W = CHIP_W - SUB_INDENT, SUB_H = 28, SUB_GAP_Y = 7, SUB_LABEL_H = 20;
// One cell is a quarter of a chip column (240 px) and half a chip row (70 px).
export const CW = 60, CH = 35;
// Free space kept between boxes, chosen so that box plus gap is whole cells:
// width 240c + 16 + 44 = 60(4c + 1), height 70r + 16 + 89 = 35(2r + 3). The 89 px
// below a box hold the title of whatever sits under it.
export const GAPX = 44, GAPY = 89;
// Padding of a drawn frame around its members: FRAME_PAD_X left and right, FRAME_PAD_TOP
// above them (room for their own titles), FRAME_PAD_BOTTOM below. Right and bottom padding
// fit inside the members' own gap, so the frame stays within frameRect.
export const FRAME_PAD_X = 20, FRAME_PAD_TOP = 56, FRAME_PAD_BOTTOM = 16;
// A subgroup's frame inside its group is tighter at the sides: SUBFRAME_PAD_TOP still clears
// the members' own titles (about 48 px at 145% text, zoomed out to 0.3). A group with subgroups
// wraps each subgroup frame by NEST_PAD_X left and right,
// NEST_PAD_TOP above (room for the subgroup's title) and NEST_PAD_BOTTOM below, so its
// right and bottom edges stay inside the members' own gap (28 of GAPX 44, 24 of GAPY 89).
export const SUBFRAME_PAD_X = 14, SUBFRAME_PAD_TOP = 50, SUBFRAME_PAD_BOTTOM = 12;
export const NEST_PAD_X = 14, NEST_PAD_TOP = 36, NEST_PAD_BOTTOM = 12;
// A subgroup title's line box (12.5 px at line height 1.2, map.css) and the room always kept
// between its top and its group frame's top edge.
export const SUBFRAME_TITLE_H = 15, SUBFRAME_TITLE_CLEAR = 4;

export function colsFor(n) { return n <= 4 ? 1 : n <= 13 ? 2 : n <= 27 ? 3 : 4; }

// Each primary row takes two cells and each subagent row takes one. Round the
// combined height just once, since group labels can occupy fractional cells.
export function boxSize(n, cols, emptyCells, bandHeight = 0) {
  const wc = n ? 4 * cols + 1 : emptyCells;
  const contentH = (n ? Math.ceil(n / cols) * (CHIP_H + GAP_Y) : 0) + bandHeight;
  const hc = Math.max(4, Math.ceil((contentH + PAD_Y + GAPY) / CH));
  return { w: wc * CW - GAPX, h: hc * CH - GAPY, wc, hc, cols: n ? cols : 1 };
}

export function hit(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function overlap(a, b) {   // shared area in cells
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export function bounds(list) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of list) {
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return list.length ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 0, y1: 0 };
}

// The space a group claims: its members' bounding rectangle plus one cell left for the
// frame and two cells above it for the frame and the group's title. The members' own gap
// already covers the frame on the right and below. No outside box or other group may touch it.
export function frameRect(members) {
  const b = bounds(members);
  return { x: b.x0 - 1, y: b.y0 - 2, w: b.x1 - b.x0 + 1, h: b.y1 - b.y0 + 2 };
}

// The frame as drawn, in pixels: FRAME_PAD_X outside the members left and right,
// FRAME_PAD_TOP above them (their own titles sit there), FRAME_PAD_BOTTOM below.
export function framePixels(members) {
  const b = bounds(members);
  const x = b.x0 * CW - FRAME_PAD_X, y = b.y0 * CH - FRAME_PAD_TOP;
  return { x: x, y: y, w: b.x1 * CW - GAPX + FRAME_PAD_X - x, h: b.y1 * CH - GAPY + FRAME_PAD_BOTTOM - y };
}

// A subgroup's frame as drawn inside its group, in pixels.
export function subframePixels(members) {
  const b = bounds(members);
  const x = b.x0 * CW - SUBFRAME_PAD_X, y = b.y0 * CH - SUBFRAME_PAD_TOP;
  return { x: x, y: y, w: b.x1 * CW - GAPX + SUBFRAME_PAD_X - x, h: b.y1 * CH - GAPY + SUBFRAME_PAD_BOTTOM - y };
}

// A group's frame as drawn around its drawn subgroup frames (pixel rects) and its members
// outside any subgroup. Without subgroup frames it is exactly framePixels(members).
export function nestedFramePixels(members, subgroupRects, looseMembers) {
  if (!subgroupRects.length) return framePixels(members);
  const parts = subgroupRects.map(r => ({ x: r.x - NEST_PAD_X, y: r.y - NEST_PAD_TOP,
    w: r.w + 2 * NEST_PAD_X, h: r.h + NEST_PAD_TOP + NEST_PAD_BOTTOM }));
  if (looseMembers.length) parts.push(framePixels(looseMembers));
  const b = bounds(parts);
  return { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 };
}

// The gap below a subgroup's title and its scale at zoom k, given the scale group titles use:
// never larger than that, and capped so gap plus scaled title fit the NEST_PAD_TOP band.
export function subframeTitleFit(k, titleScale) {
  const gap = Math.min(6, Math.max(4, 2.5 / k));
  return { gap, scale: Math.min(titleScale, (NEST_PAD_TOP - SUBFRAME_TITLE_CLEAR - gap) / SUBFRAME_TITLE_H) };
}

// What the moving boxes (one box, or boxes of one group) must not touch.
function obstacles(boxes, moving) {
  const ids = new Set(moving.map(function (b) { return b.id; }));
  const g = moving[0].g || null;
  const siblings = [], groups = new Map();
  let others = [], direct = [];
  boxes.forEach(function (b) {
    if (ids.has(b.id)) return;
    if (b.g && b.g === g) siblings.push(b);
    else if (b.g) { if (!groups.has(b.g)) groups.set(b.g, []); groups.get(b.g).push(b); }
    else others.push(b);
  });
  groups.forEach(function (members) { others.push(frameRect(members)); });
  if (g && siblings.length) {
    // What the rest of the group already touches cannot be cured by moving these boxes:
    // they must stay off it themselves and must not pull the frame further over it.
    const rest = frameRect(siblings);
    direct = others.filter(function (o) { return hit(rest, o); }).map(function (o) { return { o: o, base: overlap(rest, o) }; });
    others = others.filter(function (o) { return !hit(rest, o); });
  }
  return { siblings: siblings, others: others, direct: direct, grouped: !!g };
}

function clear(ob, moved) {
  let outer = moved[0];
  if (ob.grouped) {
    for (const m of moved) {
      for (const s of ob.siblings) if (hit(m, s)) return false;
      for (const d of ob.direct) if (hit(m, d.o)) return false;
    }
    outer = frameRect(moved.concat(ob.siblings));
    for (const d of ob.direct) if (overlap(outer, d.o) > d.base) return false;
  }
  for (const o of ob.others) if (hit(outer, o)) return false;
  return true;
}

export function isFree(boxes, moving) { return clear(obstacles(boxes, moving), moving); }

// Prepare collision checks for repeated candidate positions of the same boxes.
export function placementCheck(boxes, moving) {
  const ob = obstacles(boxes, moving);
  return moved => clear(ob, moved);
}

// Smallest shift {dx, dy} in cells that puts the moving boxes on a free spot, by
// distance on screen. `boxes` is a Map of every placed box; entries with the moving
// ids are ignored. Optional bounds and pixel distance limit constrain the search.
//
// The search stops at the distance that carries the moving boxes past everything else.
// A whole box or a whole group is always free there. A single member of a group may
// have no free spot at all (its frame would stretch over other boxes whichever way it
// goes): then the result is {dx: 0, dy: 0, stuck: true}.
export function nearestFree(boxes, moving, within = null, limit = Infinity, accept = null) {
  const ob = obstacles(boxes, moving);
  const every = bounds(Array.from(boxes.values()).concat(moving)), own = bounds(moving);
  const reach = Math.max(every.x1 - every.x0 + own.x1 - own.x0 + 4, Math.ceil((every.y1 - every.y0 + own.y1 - own.y0 + 8) / 2));
  function test(dx, dy) {
    if (within && (own.x0 + dx < within.x0 || own.x1 + dx > within.x1 ||
                   own.y0 + dy < within.y0 || own.y1 + dy > within.y1)) return false;
    const moved = moving.map(m => ({x: m.x + dx, y: m.y + dy, w: m.w, h: m.h}));
    return clear(ob, moved) && (!accept || accept(moved));
  }
  if (test(0, 0)) return { dx: 0, dy: 0 };
  let best = null, bestD = Infinity;
  for (let r = 1; r <= reach; r++) {
    const ry = 2 * r;   // a cell is about twice as wide as it is high
    if (Math.min(r * CW, (ry - 1) * CH) > Math.min(bestD, limit)) break;   // nothing nearer further out
    for (let dy = -ry; dy <= ry; dy++) {
      const step = Math.abs(dy) > ry - 2 ? 1 : 2 * r;   // full rows at the ring's top and bottom, else its two sides
      for (let dx = -r; dx <= r; dx += step) {
        const d = Math.hypot(dx * CW, dy * CH);
        if (d <= limit && d < bestD && test(dx, dy)) { best = { dx: dx, dy: dy }; bestD = d; }
      }
    }
  }
  return best || { dx: 0, dy: 0, stuck: true };
}

// Places entities one after another, each on the free spot nearest to where it wants
// to be. An entity is an array of boxes (one box, or the members of one group, already
// arranged relative to each other). Returns Map id -> box.
export function settle(entities) {
  const placed = new Map();
  for (const moving of entities) {
    const off = nearestFree(placed, moving);
    for (const b of moving) placed.set(b.id, Object.assign({}, b, { x: b.x + off.dx, y: b.y + off.dy }));
  }
  return placed;
}

function entitiesOf(boxes) {
  const groups = new Map(), list = [];
  boxes.forEach(function (b) {
    if (!b.g) { list.push([b]); return; }
    if (!groups.has(b.g)) { groups.set(b.g, []); list.push(groups.get(b.g)); }
    groups.get(b.g).push(b);
  });
  return list;
}

// Ids of boxes and groups that are closer than the gap to something else.
export function conflicts(boxes) {
  const internal = new Set(), external = new Set();
  const out = { boxes: new Set(), groups: new Set(), internal, external };
  const list = entitiesOf(boxes);
  const outer = list.map(function (e) { return e[0].g ? frameRect(e) : e[0]; });
  function mark(e) { external.add(e[0].g || e[0].id); if (e[0].g) out.groups.add(e[0].g); else out.boxes.add(e[0].id); }
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e[0].g) {
      for (let a = 0; a < e.length; a++) for (let b = a + 1; b < e.length; b++) {
        if (hit(e[a], e[b])) { internal.add(e[a].id); internal.add(e[b].id); out.boxes.add(e[a].id); out.boxes.add(e[b].id); }
      }
    }
    for (let j = i + 1; j < list.length; j++) if (hit(outer[i], outer[j])) { mark(e); mark(list[j]); }
  }
  return out;
}

// Move only overlapping entities, treating all other positions as fixed. For the
// inside-group pass the siblings are supplied as standalone boxes.
export function tidy(boxes, keepFrame = false) {
  const list = entitiesOf(boxes).map(e => ({
    boxes: e,
    area: e.reduce((sum, b) => sum + b.w * b.h, 0),
  }));
  const work = new Map(boxes), moved = new Map();
  const distance = ({dx, dy}) => Math.hypot(dx * CW, dy * CH);
  const better = (a, b) => a && (!b || a.d < b.d || (a.d === b.d && a.entity.area < b.entity.area));
  // Each move lands clear of all other entities; it cannot create a new conflict
  // in this pass. No entity needs to move twice.
  for (let remaining = list.length; remaining > 0; remaining--) {
    const outer = list.map(({boxes: e}) => e[0].g ? frameRect(e) : e[0]);
    const frame = keepFrame ? bounds([...work.values()]) : null;
    const candidates = new Map(), contained = new Map();
    function candidate(entity, limit = Infinity) {
      const cache = limit === Infinity ? candidates : contained;
      // A miss at a smaller distance may succeed for a different opponent.
      if (!cache.has(entity) || cache.get(entity).limit < limit) {
        const off = nearestFree(work, entity.boxes, limit === Infinity ? null : frame, limit);
        cache.set(entity, {limit, move: off.stuck || (!off.dx && !off.dy) ? null : {entity, off, d: distance(off)}});
      }
      const {move} = cache.get(entity);
      return move && move.d <= limit ? move : null;
    }
    let best = null;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (!hit(outer[i], outer[j])) continue;
        const a = candidate(list[i]), b = candidate(list[j]);
        let move = better(a, b) ? a : b;
        if (frame && move) {
          const limit = 2 * move.d;
          const insideA = candidate(list[i], limit), insideB = candidate(list[j], limit);
          move = (better(insideA, insideB) ? insideA : insideB) || move;
        }
        if (better(move, best)) best = move;
      }
    }
    if (!best) break;
    const {entity, off} = best;
    entity.boxes = entity.boxes.map(b => {
      const p = {x: b.x + off.dx, y: b.y + off.dy};
      moved.set(b.id, p);
      const shifted = {...b, ...p};
      work.set(b.id, shifted);
      return shifted;
    });
  }
  return moved;
}

// Compacts toward the pixel centroid or the original top-left corner without
// introducing overlaps. `fixed` contains immutable obstacle rects {x, y, w, h}.
// `pinned` is an optional Set of entity ids (group id or standalone box id) that
// stay in place while remaining entities compact around them.
//
// Compactness is the container's bounding box. A pack that shrinks neither its width
// nor its height moves nothing. When it does shrink, every entity whose original x, y
// or both still fit inside the smaller box goes back there, so only the entities that
// make the box smaller move. Packing its own result again moves nothing.
// Returns Map id -> {x, y} for boxes that moved.
export function pack(boxes, { fixed = [], anchor = 'center', pinned = null } = {}) {
  const list = entitiesOf(boxes).map(e => {
    const cloned = e.map(b => ({ ...b }));
    const outer = cloned[0].g ? frameRect(cloned) : { x: cloned[0].x, y: cloned[0].y, w: cloned[0].w, h: cloned[0].h };
    const id = cloned[0].g || cloned[0].id;
    return { id, pinned: !!pinned?.has(id), boxes: cloned, outer, area: outer.w * CW * outer.h * CH };
  });
  if (list.length <= 1) return new Map();

  const free = (i, rect) => list.every((e, j) => j === i || !hit(rect, e.outer)) && fixed.every(o => !hit(rect, o));
  const shift = (ent, rect) => {
    const dx = rect.x - ent.outer.x, dy = rect.y - ent.outer.y;
    ent.outer = rect;
    for (const b of ent.boxes) { b.x += dx; b.y += dy; }
  };
  const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const indices = list.map((_, i) => i).sort((a, b) => byId(list[a], list[b]));
  const snapshot = () => list.map(e => e.outer);
  const restore = rects => rects.forEach((rect, i) => shift(list[i], rect));

  // Top-left packs a group's interior: its frame wraps the member boxes, so a subgroup
  // counts by its members, not by the frame and title room around them. Centre packs
  // the map, which spans every entity's claimed space.
  const drawn = (ent, r) => anchor === 'top-left' && ent.boxes[0].g
    ? { x: r.x + 1, y: r.y + 2, w: r.w - 1, h: r.h - 2 } : r;
  function extent(override = -1, rect = null) {
    const b = bounds(list.map((e, j) => drawn(e, j === override ? rect : e.outer)));
    return { w: b.x1 - b.x0, h: b.y1 - b.y0 };
  }
  const smaller = (a, b) => a.w <= b.w && a.h <= b.h && (a.w < b.w || a.h < b.h);

  // Width plus height drops on every round, so the loop ends. It stops at a layout
  // that compaction cannot shrink, which is why packing that layout again moves nothing.
  // The round cap only bounds absurd coordinates; it then keeps the original scene.
  const original = snapshot();
  for (let round = 0; ; round++) {
    if (round === 400) { restore(original); break; }
    const target = compact();
    if (!target) break;
    revert(target);
  }

  // One compaction from the current layout. Top-left tries sliding up first and left
  // first: either order alone can trap an outlier beside a row, and keeps whichever
  // shrinks the container more. Returns the new container size, or null (and the
  // layout unchanged) when no order shrinks it.
  function compact() {
    const start = snapshot(), before = extent();
    let best = null;
    for (const axes of anchor === 'top-left' ? [['y', 'x'], ['x', 'y']] : [null]) {
      restore(start);
      if (!(axes ? packTopLeft(axes) : packCenter())) continue;
      const size = extent();
      if (!smaller(size, before)) continue;
      if (!best || size.w * size.h < best.size.w * best.size.h
        || (size.w * size.h === best.size.w * best.size.h && size.w + size.h < best.size.w + best.size.h)) {
        best = { size, rects: snapshot() };
      }
    }
    restore(best ? best.rects : start);
    return best && best.size;
  }

  // Puts entities back on their original x and y, or on one of them, wherever that is
  // free and keeps the container within `target`. A coordinate once restored stays.
  function revert(target) {
    const fits = (i, rect) => {
      if (!free(i, rect)) return false;
      const size = extent(i, rect);
      return size.w <= target.w && size.h <= target.h;
    };
    for (let changed = true; changed;) {
      changed = false;
      for (const i of indices) {
        const ent = list[i], r = ent.outer, o = original[i];
        if (ent.pinned || (r.x === o.x && r.y === o.y)) continue;
        const cands = [{ ...r, x: o.x, y: o.y }];
        if (r.x !== o.x && r.y !== o.y) cands.push({ ...r, x: o.x }, { ...r, y: o.y });
        const cand = cands.find(c => fits(i, c));
        if (cand) { shift(ent, cand); changed = true; }
      }
    }
  }

  // Slides entities along `axes` in turn (up then left, or left then up) toward the
  // container's top-left corner. Returns false when a safety cap interrupted it.
  function packTopLeft(axes) {
    const { x0: ax, y0: ay } = bounds(list.map(e => e.outer));
    const hasGroups = list.some(e => e.boxes[0].g);
    const minBoxX = hasGroups ? Math.min(...list.flatMap(e => e.boxes.map(b => b.x))) : ax;
    const minBoxY = hasGroups ? Math.min(...list.flatMap(e => e.boxes.map(b => b.y))) : ay;
    const minFor = (ent, coord) => {
      if (!hasGroups || ent.boxes[0].g) return coord === 'y' ? ay : ax;
      return coord === 'y' ? Math.max(ay, minBoxY) : Math.max(ax, minBoxX);
    };
    const [first, second] = axes;
    for (let pass = 0; pass < 12; pass++) {
      const order = indices.slice().sort((a, b) => list[a].outer[first] - list[b].outer[first]
        || list[a].outer[second] - list[b].outer[second] || byId(list[a], list[b]));
      let movedAny = false;
      for (const i of order) {
        const ent = list[i];
        if (ent.pinned) continue;
        let steps = 0;
        while (steps < 500) {
          const before = steps;
          for (const coord of axes) {
            const min = minFor(ent, coord);
            while (steps < 500 && ent.outer[coord] > min) {
              const cand = { ...ent.outer, [coord]: ent.outer[coord] - 1 };
              if (!free(i, cand)) break;
              shift(ent, cand);
              steps++;
            }
          }
          if (steps === before) break;
        }
        if (steps) movedAny = true;
      }
      if (!movedAny) break;
    }
    // Do not publish a partial result if a safety cap interrupted compaction.
    return !list.some((ent, i) => !ent.pinned && ((ent.outer.y > minFor(ent, 'y') && free(i, { ...ent.outer, y: ent.outer.y - 1 }))
      || (ent.outer.x > minFor(ent, 'x') && free(i, { ...ent.outer, x: ent.outer.x - 1 }))));
  }

  function centroid() {
    let sx = 0, sy = 0, sa = 0;
    for (const i of indices) {   // a fixed order keeps the floating-point sum independent of input order
      const e = list[i], r = e.outer;
      sx += (r.x + r.w / 2) * CW * e.area;
      sy += (r.y + r.h / 2) * CH * e.area;
      sa += e.area;
    }
    return sa ? [sx / sa, sy / sa] : null;
  }

  // Pulls entities toward the area-weighted centroid, one cell at a time. Every entity
  // stays within the current bounding box, so neither its width nor its height can grow.
  function packCenter() {
    const box = bounds(list.map(e => e.outer));
    const inside = r => r.x >= box.x0 && r.y >= box.y0 && r.x + r.w <= box.x1 && r.y + r.h <= box.y1;
    const stepBudget = Math.max(CW, 2 * CH), minCost = Math.min(CW, CH);
    for (let round = 0; round < 400; round++) {
      const c = centroid();
      if (!c) break;
      const [cx, cy] = c;
      const dist2 = r => {
        const dx = (r.x + r.w / 2) * CW - cx, dy = (r.y + r.h / 2) * CH - cy;
        return dx * dx + dy * dy;
      };
      const order = indices.slice().sort((a, b) =>
        dist2(list[a].outer) - dist2(list[b].outer)
        || list[b].area - list[a].area
        || byId(list[a], list[b]));
      let movedAny = false;
      for (const i of order) {
        const ent = list[i];
        if (ent.pinned) continue;
        let budget = stepBudget;
        while (budget >= minCost) {
          const r = ent.outer, curD = dist2(r);
          const sx = Math.sign(cx - (r.x + r.w / 2) * CW);
          const sy = Math.sign(cy - (r.y + r.h / 2) * CH);
          const cands = [];
          if (sx && budget >= CW) {
            const shifted = { x: r.x + sx, y: r.y, w: r.w, h: r.h };
            const d = dist2(shifted);
            if (d < curD) cands.push({ shifted, gain: (curD - d) / CW, cost: CW });
          }
          if (sy && budget >= CH) {
            const shifted = { x: r.x, y: r.y + sy, w: r.w, h: r.h };
            const d = dist2(shifted);
            if (d < curD) cands.push({ shifted, gain: (curD - d) / CH, cost: CH });
          }
          if (!cands.length) break;
          if (cands.length === 2 && cands[1].gain > cands[0].gain) cands.reverse();
          let picked = null;
          for (const cand of cands) {
            if (inside(cand.shifted) && free(i, cand.shifted)) { picked = cand; break; }
          }
          if (!picked) break;
          shift(ent, picked.shifted);
          budget -= picked.cost;
          movedAny = true;
        }
      }
      if (!movedAny) break;
    }
    return true;
  }

  const moved = new Map();
  for (const e of list) {
    for (const b of e.boxes) {
      const orig = boxes.get(b.id);
      if (b.x !== orig.x || b.y !== orig.y) moved.set(b.id, { x: b.x, y: b.y });
    }
  }
  return moved;
}

// Packs boxes into rows, in the order given, in a block about 1.6 times as wide as
// high. Returns Map id -> {x, y} relative to the block's top-left corner.
export function gather(members) {
  let total = 0;
  for (const m of members) total += m.w * CW * m.h * CH;
  const limit = Math.max(Math.sqrt(total * 1.6) / CW, Math.max.apply(null, members.map(function (m) { return m.w; })));
  const out = new Map();
  let x = 0, y = 0, rowH = 0;
  for (const m of members) {
    if (x > 0 && x + m.w > limit) { x = 0; y += rowH; rowH = 0; }
    out.set(m.id, { x: x, y: y });
    x += m.w; rowH = Math.max(rowH, m.h);
  }
  return out;
}
