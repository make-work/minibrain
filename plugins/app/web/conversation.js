// Focus and the map can take turns showing one destination. Only its controller owns
// the transcript, scroll position, pending read and editor. A dock chip owns none of them.
import { app } from './state.js';
import { $, hostOfId, t3Env } from './util.js';
import { holdsReload, holdsWritten } from './reload.js';

// Window identity stays the same while the agent's subjects take turns inside it.
export function destination(agent) {
  return JSON.stringify(['session', agent.host || hostOfId(agent.id), agent.ws, agent.id, t3Env(agent)]);
}

// Revalidate the captured address on both sides of an async lookup. A new tab or a
// namesake in another environment must never inherit a press or a staged file.
export function sameTarget(agent, live = app.model?.allById.get(agent.id)) {
  return !!live && !live.closed && !live.win?.closed && !live.brain &&
    destination(live) === destination(agent) && live.tab === agent.tab;
}

const mounted = new Map();
export function createMount() {
  let held = null, claimed = false;
  function release() {
    if (!held) return;
    if (--held.users === 0) {
      mounted.delete(held.id);
      held.view.dispose();
    }
    held = null;
  }
  return {
    get current() { return held?.view; },
    use(id, create) {
      if (held?.id !== id) {
        release();
        held = mounted.get(id) || {id, users: 0, view: create()};
        mounted.set(id, held);
        held.users++;
      }
      claimed = true;
      return held.view;
    },
    start() { claimed = false; held?.view.hold(); },
    settle() { if (!claimed) release(); else held?.view.shown(); },
    release,
  };
}

export const focusSession = createMount(), focusThread = createMount();
export function* controllers(kind) {
  for (const {view} of mounted.values()) if (view.kind === kind) yield view;
}

const owners = new Map();
export const ownsDelivery = key => owners.has(key);
export function deliveryChanged(key) { owners.get(key)?.changed(); }

export function ownConversation(ref, key, drafts, pending, changed) {
  const owner = {
    ref, key, changed, mount: createMount(), seen: 0, latest: 0,
    get state() { return pending.get(key); },
    get words() { return this.state?.draft ?? drafts.get(key) ?? ''; },
    get media() { return !!(this.state?.attachments || this.state?.screenshotPending); },
    get unkept() { return !!this.words && !drafts.keeps(key, this.words); },
    get pending() {
      const s = this.state;
      return !!(s?.busy || s?.request || s?.uncertain || s?.marking || this.mount.current?.pending?.());
    },
    get locked() { return this.media || this.pending || this.unkept; },
    dispose() { this.mount.release(); owners.delete(key); },
  };
  owners.set(key, owner);
  return owner;
}

holdsWritten(() => [...owners.values()].some(o => o.media || o.unkept));
holdsReload(() => [...owners.values()].some(o => o.pending || o.state?.failed || o.mount.current?.holdsReload?.()));

// Only a compact Session uses this private cursor. It cannot acknowledge any inbox topic.
export function sessionReply(key, at, read = false) {
  const owner = owners.get(key);
  if (!owner || !at) return;
  const field = read ? 'seen' : 'latest';
  if (at < owner[field] || (at === owner[field] && (!read || owner.hasCursor))) return;
  owner[field] = at;
  if (read) owner.hasCursor = true;
  // A host may report the starting timestamp only with the first transcript.
  // Share it as a read mark only once the user has seen the reply.
  if (owner.needsBaseline) {
    owner.needsBaseline = false;
    owner.seen = at;
  }
  owner.changed(read);
}

const readers = new Set();
export function syncReaders() { for (const reader of readers) reader.sync(); }
const overlays = ['popover', 'task-lightbox', 'search-results', 'tip', 'menu', 'view-panel'].map($).filter(Boolean);
const covers = (rect, node) => {
  const box = node.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top;
};
function surface(node) {
  if (!node.isConnected || document.hidden || app.ui.obfuscate || app.graph?.demo || document.documentElement.classList.contains('show-journeys')) return null;
  const root = node.closest('.chat-slot, .focus-stage');
  if (!root || root.closest('[hidden], [inert]') || !root.getClientRects().length || root.classList.contains('review-list')) return null;
  for (const overlay of overlays) {
    if (overlay === root || overlay.hidden) continue;
    if (overlay.open || (overlay.id === 'popover' && !overlay.classList.contains('chat-expanded')) || covers(root.getBoundingClientRect(), overlay)) return null;
  }
  return root;
}

const selected = root => root?.id === 'popover' ? !root.classList.contains('chat-expanded') || root.hasAttribute('data-review-active')
  : root?.classList.contains('active');

// At short heights the body and the editor scroll together. The reply,
// the read timer and the return from Session must use the same viewport.
export function cardScroller(area) {
  return area?.parentElement?.matches('.chat-expanded .fs-detail') && getComputedStyle(area).overflowY === 'visible'
    ? area.parentElement : area;
}

// The top of a scrollable card is a deliberate reading position, even when a
// short reply puts the bottom just a few lines away. A conversation that fits
// completely can follow the next reply without hiding anything being read.
export function nearConversationEnd(scroll) {
  const gap = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  // After Earlier, only an actual return to the bottom resumes following.
  return gap <= 1 || (scroll.scrollTop > 0 && gap < 80 && !scroll.querySelector('.fs-talk.reading-earlier'));
}

function visibleReply(reply, root) {
  if (!reply || !root.contains(reply)) return false;
  const log = cardScroller(reply.closest('.chat-log, .fs-scroll, .nx-answer > .fs-talk')) || root;
  const rect = reply.getBoundingClientRect(), clip = log.getBoundingClientRect(), box = root.getBoundingClientRect();
  const top = Math.max(0, rect.top, clip.top, box.top), bottom = Math.min(innerHeight, rect.bottom, clip.bottom, box.bottom);
  const left = Math.max(0, rect.left, clip.left, box.left), right = Math.min(innerWidth, rect.right, clip.right, box.right);
  if (!rect.height || left >= right || bottom - top < Math.min(60, rect.height / 2)) return false;
  return reply.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
}

// A single active reader gets the fast cadence. Switching surface also cancels the
// old dwell, even if the same bubble was moved intact between the two containers.
export function readActivity(node, {load, pause, poll, candidate, seen}) {
  let root = null, active = false, timer = 0, dwell = 0, looking = null, disposed = false;
  const visible = () => !disposed && !!root && surface(node) === root;
  function cancelDwell() {
    clearTimeout(dwell);
    dwell = 0;
    looking = null;
  }
  function look() {
    const reply = active && document.hasFocus() && visible() && selected(root) && candidate();
    if (!reply?.at || !visibleReply(reply.node, root)) { cancelDwell(); return; }
    if (looking?.node === reply.node && looking.at === reply.at) return;
    cancelDwell();
    looking = reply;
    const here = root;
    dwell = setTimeout(() => {
      const now = candidate();
      if (here !== root || !document.hasFocus() || !selected(here) || !visible() || now?.node !== reply.node ||
          now.at !== reply.at || !visibleReply(now.node, here)) { cancelDwell(); return; }
      seen(now, here.classList.contains('focus-stage'));
    }, 1000);
  }
  function stop() { clearTimeout(timer); timer = 0; }
  function schedule() {
    stop();
    if (!visible() || !poll()) return;
    timer = setTimeout(() => {
      timer = 0;
      if (visible() && poll()) load();
    }, active ? 2500 : 5000);
  }
  function sync() {
    const next = surface(node), hot = !!selected(next);
    if (next !== root) {
      const previous = root;
      cancelDwell();
      root = next;
      active = hot;
      if (!root) { stop(); pause(); }
      else if (!previous) load();
      else if (timer) schedule();   // A direct transfer keeps the current request.
    } else if (hot !== active) {
      active = hot;
      if (timer) schedule();
    }
    if (root) look();
  }
  const reader = {
    sync, look, visible, schedule, stop, get scheduled() { return !!timer; },
    get full() { return !!root?.classList.contains('focus-stage') && visible(); },
    dispose() {
      disposed = true;
      readers.delete(reader);
      cancelDwell();
      stop();
      pause();
    },
  };
  readers.add(reader);
  return reader;
}

export function watchReaders() {
  const coverObserver = new MutationObserver(syncReaders);
  // Recheck visibility of the reply under the bar popup without pausing the conversation.
  for (const node of [...overlays, $('bar-popup')]) coverObserver.observe(node, {attributes: true, attributeFilter: ['hidden', 'open', 'style']});
  for (const type of ['focus', 'blur', 'agents-view-change', 'agents-obfuscate-change']) window.addEventListener(type, syncReaders);
  document.addEventListener('visibilitychange', syncReaders);
}
