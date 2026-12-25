// No press settles or sends what it was not meant for. After an answer the next card comes up by itself, and a card can change
// while he reads it, which drops what he had picked and moves its buttons. A double click, or a press already on its way, would
// land on a button he has not seen. So the buttons below a card work only once this version of it has been up for a moment, and
// are faint until then. The list, the options, the text and the fields work at once.

import { $ } from './util.js';

const WAIT = 800, WAIT_HIGH = 2000;   // milliseconds; the second for what answers a card with high stakes
const WAITS = '.fs-foot :is(button, .fs-link-btn), .fs-clear-actions button, [data-tier-control^="talk-answer:"]';
const TALKING = '.fs-start-chat, .fs-one-chat';   // sending there is only talk, to whom he picked: it goes at once
const waiting = node => !node.closest(TALKING) || !node.matches('form, [data-tier-control^="message-send:"]');
const NO_ANSWER = '.fs-foot-left, .fs-snooze-slot, .nx-quiet, .nx-own';   // what only puts the card off, or shows what changed

const since = () => +$('popover').dataset.since || 0;
const waitOf = node => node.closest('[data-stakes="high"]') && !node.closest(NO_ANSWER) ? WAIT_HIGH : WAIT;

// Another card or another version is on show, or this one has other buttons: the wait begins.
export function cameUp() {
  $('popover').dataset.since = performance.now();
}

// Shows which buttons do not work yet. To be called after every drawing: a redraw of the same card goes on where it was.
const faint = new WeakMap();   // button -> the wait it shows
export function showWait() {
  const at = since(), age = performance.now() - at;
  for (const node of $('popover').querySelectorAll(WAITS)) {
    if (!waiting(node)) continue;
    const wait = waitOf(node);
    if (age >= wait || faint.get(node) === at) continue;
    faint.set(node, at);
    for (const running of node.getAnimations()) running.cancel();
    node.animate([{opacity: 0.3, offset: 0}, {opacity: 0.3, offset: 0.45}], {duration: wait, delay: -age});
  }
}

// When the last press began. A key that is held down makes many clicks, all as old as the first.
let pointer = 0, key = 0, down = 0;   // down: the key, until it is let go
window.addEventListener('pointerdown', e => { pointer = e.timeStamp; }, true);
window.addEventListener('keydown', e => { if (e.isTrusted && !e.repeat) key = down = e.timeStamp; }, true);
window.addEventListener('keyup', () => {
  const began = key;
  down = 0;
  setTimeout(() => { if (key === began) key = 0; }, 0);   // after the click that letting go of Space makes
}, true);

// Sees a press before the button or the form does. What a script presses belongs to the key that is down, as Enter in a field
// does, or else to nobody. A form sent by its own button was seen at the click on that.
for (const type of ['click', 'submit']) $('popover').addEventListener(type, e => {
  const node = e.target.closest(type === 'submit' ? '.fs-foot form' : WAITS);
  if (!node || !waiting(node) || e.submitter) return;
  const began = type === 'submit' || !e.isTrusted ? down || Infinity : e.detail ? pointer : key || e.timeStamp;
  if (began >= since() + waitOf(node)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);
