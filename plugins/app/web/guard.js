// No press settles or sends what it was not meant for. After an answer the next card comes up by itself, and a card can change
// while he reads it, which drops what he had picked and moves its buttons. A double click, or a press already on its way, would
// land on a button he has not seen. So the buttons below a card work only once this version of it has been up for a moment, and
// are faint until then. The list, the options, the text and the fields work at once.

import { $ } from './util.js';

const WAIT = 800, WAIT_HIGH = 2000;   // milliseconds; the second for what answers a card with high stakes
const WAITS = '.fs-foot :is(button, .fs-link-btn), .fs-clear-actions button, .fs-settle-btn, [data-tier-control^="talk-answer:"]';
// A follow-up can go at once. Open decisions share the same wait in either size.
const TALKING = '.fs-start-chat, .fs-one-chat, .fs-thread-detail';
const waiting = node => !node.hasAttribute('data-no-guard') &&
  (!node.closest(TALKING) || !node.matches('form:not([data-answers]), [data-tier-control^="message-send:"]'));
const NO_ANSWER = '.fs-foot-left, .fs-snooze-slot, .nx-quiet, .nx-own';   // what only puts the card off, or shows what changed

const since = root => +root.dataset.since || 0;
const waitOf = node => node.closest('[data-stakes="high"]') && !node.closest(NO_ANSWER) ? WAIT_HIGH : WAIT;

// Another card or another version is on show, or this one has other buttons: the wait begins.
export function cameUp(root = $('popover')) {
  root.dataset.since = performance.now();
}

// Shows which buttons do not work yet. To be called after every drawing: a redraw of the same card goes on where it was.
const faint = new WeakMap();   // button -> the wait it shows
export function showWait(root = $('popover')) {
  const at = since(root), age = performance.now() - at;
  for (const node of root.querySelectorAll(WAITS)) {
    if (!waiting(node)) continue;
    const wait = waitOf(node);
    if (age >= wait || faint.get(node) === at) continue;
    faint.set(node, at);
    for (const running of node.getAnimations()) running.cancel();
    node.animate([{opacity: 0.3, offset: 0}, {opacity: 0.3, offset: 0.45}], {duration: wait, delay: -age});
  }
}

// Guard each surface independently. A held key keeps the time of its first press.
export function guard(root) {
  let pointer = 0, key = 0, down = 0, approved = null;
  root.addEventListener('pointerdown', e => { pointer = e.timeStamp; }, true);
  root.addEventListener('keydown', e => { if (e.isTrusted && !e.repeat) key = down = e.timeStamp; }, true);
  root.addEventListener('keyup', () => {
    const began = key;
    down = 0;
    setTimeout(() => { if (key === began) key = 0; }, 0);
  }, true);
  root.addEventListener('focusout', e => { if (!root.contains(e.relatedTarget)) key = down = 0; });
  for (const type of ['click', 'submit']) root.addEventListener(type, e => {
    const node = e.target.closest(type === 'submit' ? '.fs-foot form' : WAITS);
    if (!node || !waiting(node)) return;
    const card = root.classList.contains('chat-expanded') || !!node.closest('.chat-slot .fs-card:not(.fs-thread-detail)');
    if (e.submitter && (!card || e.submitter === approved)) return;
    // Native activation already passed the click gate. A direct requestSubmit
    // must independently pass it, including one dispatched by the Enter handler.
    const began = type === 'submit' ? down || (card ? e.timeStamp : Infinity)
      : !e.isTrusted ? down || Infinity : e.detail ? pointer : key || e.timeStamp;
    if (began >= since(root) + waitOf(node)) {
      if (card && type === 'click' && node.type === 'submit') {
        approved = node;
        queueMicrotask(() => { approved = null; });
      }
      return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

guard($('popover'));
