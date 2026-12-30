// The model name and Computer Use open their own choices. Only unresolved changes outlive the menu.
import { app } from './state.js';
import { el, isMinibrainAgentId } from './util.js';
import { t3Identity, openT3Models } from './t3_models.js';
import { cliTitle } from './model.js';
import { modelChoices, olderModels } from './model_picker.js';
import { sameSession } from './sent.js';
import { minibrainControls, minibrainComputerUse, changeAgentControl, queueComputerUse, cancelComputerUse } from './server.js';

const pending = new Map(), buttons = new WeakMap();
const fields = ['session_id', 'workspace_id', 'tab_id', 'window_id', 'app_epoch', 'persistent_binding_generation', 'binding_transition_generation'];
const sameTarget = (a, b) => fields.every(k => a[k] === b[k]);
const notices = {
  unsupported: 'Unavailable', stale: 'Session changed', busy: 'Agent busy', denied: 'Request not approved',
  not_sent: 'Request not sent', mismatch: 'Agent reports a different setting',
  pending: 'Waiting for Agent', uncertain: 'Outcome unknown', error: 'Unavailable',
};

function identity(a) {
  if (!a || !HTMLElement.prototype.showPopover || app.ui.obfuscate || app.graph?.demo) return null;
  if (a.host === 't3code') return t3Identity(a);
  if (app.graph?.minibrain_agent?.connected !== true ||
      app.graph?.send_hosts?.['minibrain-agent'] !== true || a.host !== 'minibrain-agent' ||
      a.closed || a.win?.closed || a.stale || a.brain || !isMinibrainAgentId(a.id) || !isMinibrainAgentId(a.ws) || !a.tab) return null;
  return JSON.stringify([a.id, a.ws, a.tab]);
}

function matchesChange(reply, request) {
  const c = reply.controls;
  if (!sameTarget(request.target, reply.target) || reply.controls_version !== request.controls_version) return false;
  if (request.enabled !== undefined) return c.computer_use_enabled === request.enabled;
  if (!request.turn_id) return c.model_id === request.model_id;
  if (reply.outcome === 'turn_changed') return c.turn_id !== request.turn_id;
  return c.turn_id === request.turn_id && (reply.outcome === 'mismatch' ||
    (c.next_model_id ?? c.model_id) === request.model_id);
}

function verifiedTarget(t, agent) {
  return t && Object.keys(t).length === fields.length &&
    sameSession(t.session_id, agent.id) && sameSession(t.workspace_id, agent.ws) && sameSession(t.tab_id, agent.tab) &&
    Number.isSafeInteger(t.window_id) && isMinibrainAgentId(t.app_epoch) && typeof t.persistent_binding_generation === 'string' &&
    typeof t.binding_transition_generation === 'string' && /^\d+$/.test(t.binding_transition_generation);
}

function verified(reply, agent, request) {
  const c = reply?.controls;
  return reply?.status === 'controls' && verifiedTarget(reply.target, agent) &&
    typeof c?.revision === 'string' && c.revision.trim() && typeof c.computer_use_enabled === 'boolean' && typeof c.can_set_computer_use === 'boolean' &&
    typeof c.model_id === 'string' && c.model_id.includes(':') &&
    (reply.controls_version === undefined || (reply.controls_version === 2 &&
      ['required', 'routine_allowed'].includes(c.model_change_confirmation) && typeof c.can_set_next_model === 'boolean' &&
      Array.isArray(c.next_model_ids) && c.next_model_ids.every(id => typeof id === 'string' && id.includes(':')))) &&
    (!request || matchesChange(reply, request));
}

function queueLabel(button, state) {
  if (!button) return;
  const header = buttons.get(button.parentElement);
  if (header?.computer === button) header.queue = state;
  const suffix = state === 'queued' ? ' · Queued' : state === 'sending' ? ' · Sending' : '';
  button.textContent = 'Computer Use' + suffix;
  button.setAttribute('aria-label', button.textContent);
}

export function syncAgentControls(tag, agent, label, badge = null) {
  const key = identity(agent), old = buttons.get(tag);
  const shape = JSON.stringify([key, agent?.cli, badge?.title]);
  const turn = agent?.active_turn_id || agent?.state;
  const queue = app.graph?.computer_use?.[agent?.id];
  if (old && old.shape === shape) {
    const name = label || (key ? 'Model' : '');
    if (old.model.textContent !== name) old.model.textContent = name;
    if (old.queue !== queue) {
      const wasQueued = ['queued', 'sending'].includes(old.queue);
      old.queue = queue;
      if (wasQueued || ['queued', 'sending'].includes(queue)) queueLabel(old.computer, queue);
      if (wasQueued && old.computer && ['applied_on', 'applied_off'].includes(queue)) {
        const on = queue === 'applied_on';
        old.computer.classList.toggle('is-on', on);
        old.computer.setAttribute('aria-label', on ? 'Computer Use, on' : 'Computer Use, off');
      }
      old.computer?.popoverTargetElement?.dispatchEvent(new Event('queuechange'));
    }
    if (old.turn !== turn) {
      old.turn = turn;
      old.model.popoverTargetElement?.dispatchEvent(new Event('turnchange'));
      old.computer?.popoverTargetElement?.dispatchEvent(new Event('turnchange'));
    }
    tag.hidden = !name;
    return;
  }
  tag.querySelector('.chat-control[aria-expanded=true]')?.popoverTargetElement?.hidePopover();
  tag.replaceChildren(...(badge ? [badge] : []));
  tag.hidden = !label && !key;
  tag.classList.toggle('has-chat-controls', !!key);
  if (!key) {
    const model = tag.appendChild(document.createTextNode(label || ''));
    buttons.set(tag, {shape, model});
    return;
  }

  const {id} = agent;
  const model = el('button', 'chat-control chat-model-link', label || 'Model');
  const computer = agent.host === 'minibrain-agent' && agent.cli === 'codexExec' ? el('button', 'chat-control chat-computer-link', 'Computer Use') : null;
  queueLabel(computer, queue);
  buttons.set(tag, {shape, model, turn, queue, computer});
  for (const button of [model, computer].filter(Boolean)) {
    tag.append(button);
    button.type = 'button';
    button.setAttribute('aria-haspopup', button === model ? 'dialog' : 'menu');
    button.setAttribute('aria-expanded', 'false');
    const live = () => button.isConnected && !button.closest('[hidden], [inert]') && button.getClientRects().length &&
      identity(app.model?.allById.get(id)) === key;
    button.addEventListener('focusout', event => {
      const menu = button.popoverTargetElement;
      if (menu && event.relatedTarget && !menu.contains(event.relatedTarget)) menu.hidePopover();
    });
    button.addEventListener('click', event => {
      event.preventDefault();
      if (!event.isTrusted || !live()) return;
      if (button.popoverTargetElement) button.popoverTargetElement.hidePopover();
      else openMenu(button, computer, app.model.allById.get(id), key, live);
    });
  }
}

function openMenu(button, computer, agent, key, live) {
  const modelMenu = button !== computer;
  const menu = el('div', 'agent-choices');
  menu.popover = 'auto';
  menu.tabIndex = -1;
  menu.setAttribute('role', modelMenu ? 'dialog' : 'menu');
  menu.setAttribute('aria-label', (modelMenu ? 'Model' : 'Computer Use') + ' · ' + agent.name);
  button.closest('.chat-slot-head, .fs-window').append(menu);
  button.popoverTargetElement = menu;
  button.setAttribute('aria-expanded', 'true');
  const current = () => live() && menu.matches(':popover-open');
  menu.addEventListener('beforetoggle', event => {
    if (event.newState !== 'closed') return;
    button.setAttribute('aria-expanded', 'false');
    button.popoverTargetElement = null;
    queueMicrotask(() => menu.remove());
  });
  menu.addEventListener('dblclick', event => event.stopPropagation());
  menu.addEventListener('focusout', event => {
    if (event.relatedTarget && event.relatedTarget !== button && !menu.contains(event.relatedTarget)) menu.hidePopover();
  });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') return;  // main.js restores focus before the chat can close
    event.stopPropagation();
    if (event.target.tagName !== 'INPUT' && event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
    const items = [...menu.querySelectorAll('button:enabled')];
    const search = menu.querySelector('input[type=search]');
    if (event.target === search && !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const i = items.indexOf(document.activeElement);
    if (search && event.key === 'ArrowUp' && i === 0) { search.focus(); return; }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
      event.key === 'ArrowDown' ? (i + 1) % items.length : (i < 1 ? items.length : i) - 1;
    for (const item of items) item.tabIndex = -1;
    items[next].tabIndex = 0;
    items[next].focus();
  });
  menu.showPopover({source: button});
  let snapshot, changes = 0;
  const older = modelMenu ? olderModels() : null;
  // A read or a write may be in flight with no snapshot on screen. In that
  // case re-read after it settles, without repeating a submitted change.
  function changed() {
    if (agent.host === 't3code' || !current()) return;
    changes++;
    if (snapshot && !pending.has(key)) load();
  }
  menu.addEventListener('turnchange', changed);
  menu.addEventListener('queuechange', changed);
  function position() {
    const r = button.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(r.bottom + 5, innerHeight - menu.offsetHeight - 8)) + 'px';
  }
  function choice(label, action, selected, parent = menu) {
    const item = el('button', 'agent-choice', label);
    item.type = 'button';
    item.tabIndex = -1;
    item.setAttribute('role', selected === undefined ? 'menuitem' : 'menuitemradio');
    if (selected !== undefined) item.setAttribute('aria-checked', String(selected));
    item.addEventListener('click', event => {
      if (!event.isTrusted || event.detail > 1 || !current() || !menu.contains(item)) return;
      if (selected) { menu.hidePopover(); button.focus({preventScroll: true}); }
      else action();
    });
    return parent.appendChild(item);
  }
  function message(text, retry = false) {
    snapshot = null;
    menu.focus({preventScroll: true});
    const notice = el('div', 'agent-choice-note', text);
    notice.setAttribute('role', 'status');
    menu.replaceChildren(notice);
    menu.scrollTop = 0;
    if (retry) {
      const refresh = choice('Refresh', typeof retry === 'function' ? retry : load);
      refresh.tabIndex = 0;
      refresh.focus({preventScroll: true});
    }
    position();
  }
  function showQueue(reply) {
    if (!verifiedTarget(reply.target, agent) || typeof reply.enabled !== 'boolean' || !reply.request_id)
      return message(notices.stale, true);
    const queued = reply.status === 'queued';
    queueLabel(computer, reply.status);
    message((reply.enabled ? 'On' : 'Off') + (queued ? ' · Queued' : ' · Waiting for Agent'));
    snapshot = reply;
    const first = queued ? choice('Cancel', () => updateQueue(cancelComputerUse(agent.id, reply))) : null;
    const refresh = choice('Refresh', load);
    (first || refresh).tabIndex = 0;
    (first || refresh).focus({preventScroll: true});
    position();
  }
  async function updateQueue(result) {
    const started = changes;
    message('Checking…');
    let reply;
    try { reply = await result; } catch { /* Refresh reads the server's choice without resubmitting. */ }
    if (!current()) return;
    if (started !== changes) return load();
    if (['queued', 'sending'].includes(reply?.status)) return showQueue(reply);
    if (['cancelled', 'applied'].includes(reply?.status)) {
      queueLabel(computer);
      return load();
    }
    message(notices[reply?.status] || notices.uncertain, true);
  }
  async function turnOffComputerUse() {
    if (!snapshot || pending.has(key) || !current()) return;
    // A model revision cannot authorize Computer Use. Resolve v1 on this explicit click.
    const {target} = snapshot, started = changes;
    message('Checking…');
    let fresh;
    try { fresh = await minibrainComputerUse(agent.id); }
    catch { fresh = null; }
    if (!current()) return;
    if (started !== changes) return load(null, notices.stale);
    if (!verified(fresh, agent) || fresh.controls_version !== undefined) return message(notices.error, true);
    if (!sameTarget(target, fresh.target)) return message(notices.stale, true);
    if (!fresh.controls.computer_use_enabled) return load();
    if (!fresh.controls.can_set_computer_use) return message(notices.error, true);
    submit({enabled: false}, fresh);
  }
  function submit(update, source = snapshot) {
    if (!source || pending.has(key) || !current()) return;
    const {target, controls, controls_version} = source;
    if (update.enabled !== undefined && controls_version !== undefined) return message(notices.stale, true);
    const request = {target, controls_version, ...update, request_id: crypto.randomUUID()};
    if (update.model_id && controls.turn_id) {
      request.turn_id = controls.turn_id;
      request.active = controls.model_id;
    }
    request.result = changeAgentControl(agent.id, request, controls.revision);
    pending.set(key, request);
    load(request);
  }
  function showChoices(reply, notice) {
    const c = reply.controls;
    const running = !!c.turn_id;
    const selected = c.next_model_id ?? c.model_id;
    const modelName = id => id.slice(id.indexOf(':') + 1);
    const choices = running ? c.next_model_ids : c.model_ids;
    const allowed = running ? c.can_set_next_model : c.can_set_model;
    const codex = c.model_id ? c.model_id.startsWith('codexExec:') : agent.cli === 'codexExec';
    snapshot = reply;
    menu.replaceChildren();
    if (notice) {
      const status = el('div', 'agent-choice-note', notice);
      status.setAttribute('role', 'status');
      menu.append(status);
    }
    if (modelMenu && c.model_id) {
      const summary = el('div', 'agent-model-summary');
      summary.append(el('div', '', 'Current · ' + modelName(c.model_id)));
      if (c.next_model_id) summary.append(el('div', '', 'Next turn · ' + modelName(c.next_model_id)));
      menu.append(summary);
    }
    if (!modelMenu) {
      const prefix = notice ? notice + ' · ' : '';
      if (!codex) return message(prefix + notices.stale);
      if (reply.queue_revision) {
        const enabled = !c.computer_use_enabled;
        menu.append(el('div', 'agent-choice-note', (enabled ? 'Off' : 'On') + ' · Agent busy'));
        choice(enabled ? 'Queue On' : 'Queue Off', () => updateQueue(queueComputerUse(agent.id, reply, enabled)));
        choice('Refresh', load);
      } else {
        if (!c.can_set_computer_use) return message(prefix + (c.computer_use_enabled ? 'On' : 'Off') + ' · Unavailable', true);
        for (const enabled of [true, false]) {
          choice(enabled ? 'On' : 'Off', () => submit({enabled}), enabled === c.computer_use_enabled);
        }
      }
    } else if (c.computer_use_enabled && !(reply.controls_version === 2 && codex && allowed &&
        choices.some(id => id !== selected) && choices.every(id => id.startsWith('codexExec:')))) {
      menu.append(el('div', 'agent-choice-note', 'Model locked while Computer Use is on'));
      if (codex && c.can_set_computer_use) choice('Turn off Computer Use', turnOffComputerUse);
      else choice('Refresh', load);
    } else if (!allowed || !c.model_id || !choices.some(id => id !== selected)) {
      menu.append(el('div', 'agent-choice-note', running ? 'Next-turn changes unavailable' : 'Model changes unavailable'));
      choice('Refresh', load);
    } else {
      const search = el('input', 'agent-model-search');
      search.type = 'search';
      search.placeholder = 'Search models…';
      search.setAttribute('aria-label', 'Search models, providers and effort');
      search.autocomplete = 'off';
      search.spellcheck = false;
      const results = el('div', 'agent-model-results');
      results.setAttribute('role', 'menu');
      results.setAttribute('aria-label', 'Models');
      menu.append(search, older.label, results);
      const normalize = text => text.toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
      const activeProvider = c.model_id.split(':')[0];
      const ids = [...new Set(choices)].map(id => ({
        id, instance: id.split(':')[0], model: modelName(id),
      }));
      const render = () => {
        const terms = normalize(search.value).split(/\s+/).filter(Boolean);
        // The summary keeps both IDs visible. Only an offered clear action needs an old row.
        const keep = m => !!c.next_model_id && m.id === c.model_id;
        results.replaceChildren();
        const groups = new Map();
        for (const {id, instance: provider} of modelChoices(ids, keep, older.checkbox.checked)) {
          const text = normalize(id + ' ' + cliTitle(provider));
          if (!terms.every(term => text.includes(term))) continue;
          if (!groups.has(provider)) groups.set(provider, []);
          groups.get(provider).push(id);
        }
        const providers = [...groups.keys()].sort((a, b) => (b === activeProvider) - (a === activeProvider) ||
          a.localeCompare(b));
        for (const provider of providers) {
          results.append(el('div', 'agent-choice-provider', cliTitle(provider)));
          for (const id of groups.get(provider)) {
            const suffix = c.next_model_id && id === c.model_id ? ' · Clear next choice' : '';
            choice(modelName(id) + suffix, () => submit({model_id: id}), id === selected, results);
          }
        }
        if (!groups.size) {
          const empty = el('div', 'agent-choice-note', 'No matching models');
          empty.setAttribute('role', 'status');
          results.append(empty);
        }
        const first = results.querySelector('button');
        if (first) first.tabIndex = 0;
        results.scrollTop = 0;
        position();
      };
      search.addEventListener('input', render);
      older.checkbox.onchange = render;
      render();
      search.focus({preventScroll: true});
      return;
    }
    position();
    const first = menu.querySelector('[aria-checked=true]') || menu.querySelector('button');
    first.tabIndex = 0;
    first.focus({preventScroll: true});
  }
  async function load(submitted = null, notice = '', previous = null) {
    const started = changes;
    const request = previous ? null : pending.get(key);
    // Reopen joins the original request. A refresh only asks for its receipt.
    if (request && !request.result) {
      // Agent refusals arrive in a successful HTTP response. A failed receipt
      // lookup (including a rejected page token) cannot settle the original request.
      request.result = minibrainControls(agent.id, request).catch(() => ({status: 'uncertain'}));
    }
    message(request ? notices.pending : 'Checking…');
    let reply;
    const read = modelMenu ? minibrainControls : minibrainComputerUse;
    try { reply = await (request?.result ?? read(agent.id)); }
    catch (error) { reply = {status: error.data?.status}; }
    if (!request && current() && started !== changes) return load(null, notice, previous);
    if (!modelMenu && !request && current() && ['queued', 'sending'].includes(reply?.status)) return showQueue(reply);
    const confirmed = verified(reply, agent, request);
    if (previous) {
      // A failed fresh read must leave the original receipt available for another check.
      if (!current() || pending.get(key) !== previous || previous.result) return;
      if (!confirmed) return message(notice, true);
      pending.delete(key);
    }
    if (request && pending.get(key) === request) {
      if (confirmed || ['denied', 'stale', 'busy', 'unsupported', 'not_sent', 'mismatch'].includes(reply?.status)) pending.delete(key);
      else request.result = null;
    }
    // A confirmed change still belongs to this header after its menu closes.
    if (computer && confirmed && (current() || (request && live()))) {
      if (!modelMenu) {
        queueLabel(computer);
        if (reply.previous && !['cancelled', 'applied'].includes(reply.previous))
          notice = 'Queued change · ' + (notices[reply.previous] || notices.uncertain);
      }
      const on = reply.controls.computer_use_enabled;
      computer.classList.toggle('is-on', on);
      if (!modelMenu || !['queued', 'sending'].includes(app.graph?.computer_use?.[agent.id]))
        computer.setAttribute('aria-label', on ? 'Computer Use, on' : 'Computer Use, off');
    }
    if (!current()) return;
    if (!confirmed) {
      if (request?.controls_version === 2 && reply?.status === 'stale') return load(null, notices.stale);
      const known = typeof reply?.status === 'string' && Object.hasOwn(notices, reply.status);
      message(known ? notices[reply.status] : request ? notices.uncertain : notices.error, true);
      if (request && pending.get(key) === request && reply?.status !== 'pending') {
        choice('Stop tracking and check current settings', () => {
          if (pending.get(key) !== request || request.result) return;
          load(null, 'Previous request outcome unknown', request);
        });
        position();
      }
      return;
    }
    const c = reply.controls;
    if (c.model_id != null && (typeof c.model_id !== 'string' || !c.model_id.includes(':') ||
        !Array.isArray(c.model_ids) || !c.model_ids.every(id => typeof id === 'string' && id.includes(':')) ||
        typeof c.can_set_model !== 'boolean')) return message(notices.error);
    // Show the fresh snapshot even if the turn finished before the receipt arrived.
    if (reply.outcome === 'turn_changed') notice = 'Turn changed · Showing current settings';
    // On a delayed receipt only the menu still knows which model was active before submission.
    if (reply.outcome === 'mismatch' || (request?.turn_id && c.turn_id === request.turn_id &&
        (c.model_id !== request.active || c.next_model_id === c.model_id))) notice = notices.mismatch;
    // After unlocking, or when joining the other menu's request, get this menu's own revision.
    if (request && (started !== changes || modelMenu !== (request.model_id !== undefined))) return load(null, notice);
    if (submitted && request === submitted && !request.turn_id) {
      menu.hidePopover();
      button.focus({preventScroll: true});
    } else showChoices(reply, notice);
  }
  if (agent.host === 't3code') return openT3Models({agent, key, button, menu, current, choice, message, position});
  load();
}
