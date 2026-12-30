// The model name and Computer Use open their own choices. Only unresolved changes outlive the menu.
import { app } from './state.js';
import { el, isMinibrainAgentId } from './util.js';
import { cliTitle } from './model.js';
import { sameSession } from './sent.js';
import { minibrainControls, changeAgentControl } from './server.js';

const pending = new Map(), buttons = new WeakMap();
const fields = ['session_id', 'workspace_id', 'tab_id', 'window_id', 'app_epoch', 'persistent_binding_generation', 'binding_transition_generation'];
const sameTarget = (a, b) => fields.every(k => a[k] === b[k]);
const notices = {
  unsupported: 'Unavailable', stale: 'Session changed', busy: 'Agent busy', denied: 'Request not approved',
  not_sent: 'Request not sent', mismatch: 'Agent reports a different setting',
  pending: 'Waiting for Agent', uncertain: 'Outcome unknown', error: 'Unavailable',
};

function identity(a) {
  if (!a || !HTMLElement.prototype.showPopover || app.ui.obfuscate || app.graph?.demo || app.graph?.minibrain_agent?.connected !== true ||
      app.graph?.send_hosts?.['minibrain-agent'] !== true || a.host !== 'minibrain-agent' ||
      a.closed || a.win?.closed || a.stale || a.brain || !isMinibrainAgentId(a.id) || !isMinibrainAgentId(a.ws) || !a.tab) return null;
  return JSON.stringify([a.id, a.ws, a.tab]);
}

function verified(reply, agent, request) {
  const {target: t, controls: c} = reply || {};
  return reply?.status === 'controls' && t && Object.keys(t).length === fields.length &&
    sameSession(t.session_id, agent.id) && sameSession(t.workspace_id, agent.ws) && sameSession(t.tab_id, agent.tab) &&
    Number.isSafeInteger(t.window_id) && isMinibrainAgentId(t.app_epoch) && typeof t.persistent_binding_generation === 'string' &&
    typeof t.binding_transition_generation === 'string' && /^\d+$/.test(t.binding_transition_generation) &&
    typeof c?.revision === 'string' && c.revision.trim() && typeof c.computer_use_enabled === 'boolean' && typeof c.can_set_computer_use === 'boolean' &&
    (!request || (sameTarget(request.target, t) && (request.model_id === undefined ? c.computer_use_enabled === request.enabled : c.model_id === request.model_id)));
}

export function syncAgentControls(tag, agent, label, badge = null) {
  const key = identity(agent), old = buttons.get(tag);
  const shape = JSON.stringify([key, agent?.cli, badge?.title]);
  if (old && old.shape === shape) {
    const name = label || (key ? 'Model' : '');
    if (old.model.textContent !== name) old.model.textContent = name;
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
  const computer = agent.cli === 'codexExec' ? el('button', 'chat-control chat-computer-link', 'Computer Use') : null;
  buttons.set(tag, {shape, model});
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
  let snapshot;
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
      const refresh = choice('Refresh', load);
      refresh.tabIndex = 0;
      refresh.focus({preventScroll: true});
    }
    position();
  }
  function submit(update) {
    if (!snapshot || pending.has(key) || !current()) return;
    const {target, controls} = snapshot;
    const request = {target, ...update, request_id: crypto.randomUUID()};
    request.result = changeAgentControl(agent.id, request, controls.revision);
    pending.set(key, request);
    load(request);
  }
  function showChoices(reply) {
    const c = reply.controls;
    const codex = c.model_id ? c.model_id.startsWith('codexExec:') : agent.cli === 'codexExec';
    snapshot = reply;
    menu.replaceChildren();
    if (!modelMenu) {
      if (!codex) return message(notices.stale);
      if (!c.can_set_computer_use) return message((c.computer_use_enabled ? 'On' : 'Off') + ' · Unavailable', true);
      for (const enabled of [true, false]) {
        choice(enabled ? 'On' : 'Off', () => submit({enabled}), enabled === c.computer_use_enabled);
      }
    } else if (c.computer_use_enabled) {
      menu.append(el('div', 'agent-choice-note', 'Model locked while Computer Use is on'));
      if (codex && c.can_set_computer_use) choice('Turn off Computer Use', () => submit({enabled: false}));
      else choice('Refresh', load);
    } else if (!c.can_set_model || !c.model_id || !c.model_ids.some(id => id !== c.model_id)) {
      return message('Model changes unavailable', true);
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
      menu.append(search, results);
      const normalize = text => text.toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
      const ids = [...new Set([c.model_id, ...c.model_ids])];
      const activeProvider = c.model_id.split(':')[0];
      const render = () => {
        const terms = normalize(search.value).split(/\s+/).filter(Boolean);
        const matches = ids.filter(id => {
          const provider = id.split(':')[0];
          const text = normalize(id + ' ' + cliTitle(provider));
          return terms.every(term => text.includes(term));
        });
        matches.sort((a, b) => (b === c.model_id) - (a === c.model_id) ||
          (b.split(':')[0] === activeProvider) - (a.split(':')[0] === activeProvider) ||
          a.localeCompare(b, undefined, {numeric: true}));
        results.replaceChildren();
        const groups = new Map();
        for (const id of matches) {
          const provider = id.split(':')[0];
          if (!groups.has(provider)) groups.set(provider, []);
          groups.get(provider).push(id);
        }
        for (const [provider, models] of groups) {
          results.append(el('div', 'agent-choice-provider', cliTitle(provider)));
          for (const id of models) {
            choice(id.slice(provider.length + 1), () => submit({model_id: id}), id === c.model_id, results);
          }
        }
        if (!matches.length) {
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
      render();
      search.focus({preventScroll: true});
      return;
    }
    position();
    const first = menu.querySelector('[aria-checked=true]') || menu.querySelector('button');
    first.tabIndex = 0;
    first.focus({preventScroll: true});
  }
  async function load(submitted = null) {
    const request = pending.get(key);
    // Reopen joins the original request. A refresh only asks for its receipt.
    if (request && !request.result) {
      // Agent refusals arrive in a successful HTTP response. A failed receipt
      // lookup (including a rejected page token) cannot settle the original request.
      request.result = minibrainControls(agent.id, request).catch(() => ({status: 'uncertain'}));
    }
    message(request ? notices.pending : 'Checking…');
    let reply;
    try { reply = await (request?.result ?? minibrainControls(agent.id)); }
    catch (error) { reply = {status: error.data?.status}; }
    const confirmed = verified(reply, agent, request);
    if (request && pending.get(key) === request) {
      if (confirmed || ['denied', 'stale', 'busy', 'unsupported', 'not_sent', 'mismatch'].includes(reply?.status)) pending.delete(key);
      else request.result = null;
    }
    // A confirmed change still belongs to this header after its menu closes.
    if (computer && confirmed && (current() || (request && live()))) {
      const on = reply.controls.computer_use_enabled;
      computer.classList.toggle('is-on', on);
      computer.setAttribute('aria-label', on ? 'Computer Use, on' : 'Computer Use, off');
    }
    if (!current()) return;
    if (!confirmed) {
      const known = typeof reply?.status === 'string' && Object.hasOwn(notices, reply.status);
      return message(known ? notices[reply.status] : request ? notices.uncertain : notices.error, true);
    }
    const c = reply.controls;
    if (c.model_id != null && (typeof c.model_id !== 'string' || !c.model_id.includes(':') ||
        !Array.isArray(c.model_ids) || !c.model_ids.every(id => typeof id === 'string' && id.includes(':')) ||
        typeof c.can_set_model !== 'boolean')) return message(notices.error);
    // A later menu that joined this request should show its own choices.
    if (submitted && request === submitted && !(modelMenu && request.enabled === false)) {
      menu.hidePopover();
      button.focus({preventScroll: true});
    } else showChoices(reply);
  }
  load();
}
