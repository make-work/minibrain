"""T3 Code model menus. A page can choose a catalog entry and its effort only."""
import secrets

from . import t3code as t3


def _id(value):
    return t3._raw_id(value) and value == value.strip()


def _selection(doc, tid):
    selection = doc.get('modelSelection')
    if (doc.get('threadId') != tid or not isinstance(selection, dict) or
            not _id(selection.get('instanceId')) or not _id(selection.get('model'))):
        raise t3._NotSent('stale')
    options = selection.get('options', [])
    if not isinstance(options, list):
        raise t3._NotSent('unsupported')
    picks = {}
    for item in options:
        if (not isinstance(item, dict) or not _id(item.get('id')) or item['id'] in picks or
                not (_id(item.get('value')) or type(item.get('value')) is bool)):
            raise t3._NotSent('unsupported')
        picks[item['id']] = item['value']
    return selection['instanceId'], selection['model'], picks


def _catalog(doc):
    providers = doc.get('providers')
    if not isinstance(providers, list):
        raise t3._NotSent('unsupported')
    models = {}
    for provider in providers:
        # T3 also lists disabled, missing and unauthenticated providers with constraints.
        if not isinstance(provider, dict) or provider.get('constraints') or not _id(provider.get('providerInstanceId')):
            continue
        instance = provider['providerInstanceId']
        name = provider.get('displayName')
        for model in provider['models'] if isinstance(provider.get('models'), list) else ():
            if not isinstance(model, dict) or not _id(model.get('id')):
                continue
            key = (instance, model['id'])
            if key in models:
                raise t3._NotSent('unsupported')
            options = model.get('options', [])
            if not isinstance(options, list):
                continue
            effort = next((o for o in options if isinstance(o, dict) and o.get('id') in t3.EFFORT_OPTIONS
                           and isinstance(o.get('values'), list) and o['values'] and all(map(_id, o['values']))), None)
            # Only used server-side to carry compatible picks across a model switch.
            compatible = {o['id']: o['values'] for o in options if isinstance(o, dict)
                          and _id(o.get('id')) and isinstance(o.get('values'), list)}
            models[key] = {'compatible': compatible, 'instance': instance, 'provider': name if _id(name) else instance,
                           'model': model['id'], 'label': model['label'] if _id(model.get('label')) else model['id'],
                           'shortCatalog': bool(provider.get('omittedModels')), 'codex': provider.get('driverKind') == 'codex',
                           'option': effort['id'] if effort else None, 'values': effort['values'] if effort else []}
    return models


def _change(current, model, effort):
    instance, slug, picks = current
    if effort is not None and effort not in model['values']:
        raise t3._NotSent('stale')
    # Keep unrelated picks (including provider modes) on the same instance only.
    options = picks.copy() if instance == model['instance'] else {}
    if slug != model['model']:
        for key, value in picks.items():
            if key in t3.EFFORT_OPTIONS or value not in model['compatible'].get(key, []):
                if key == '_t3/session-mode' and key in options:
                    raise t3._NotSent('unsupported')
                options.pop(key, None)
    if model['option']:
        if effort is None:
            options.pop(model['option'], None)
        else:
            options[model['option']] = effort
    return model['instance'], model['model'], options


def controls(source, data, enabled):
    write = 'revision' in data
    fields = {'agent', 'env', 'ws'} | ({'revision', 'instance', 'model', 'effort'} if write else {'search'})
    if (data.keys() != fields or not t3.is_session_id(data['agent']) or not _id(data['env']) or
            not isinstance(data['ws'], str) or not data['ws'].startswith(t3.WINDOW_PREFIX) or
            not _id(data['ws'][len(t3.WINDOW_PREFIX):])):
        raise ValueError('Invalid T3 target')
    tid = t3.strip_agent_prefix(data['agent'])
    if not _id(tid):
        raise ValueError('Invalid thread')
    if write:
        if not all(_id(data[k]) for k in ('revision', 'instance', 'model')) or not (data['effort'] is None or _id(data['effort'])):
            raise ValueError('Invalid model')
    elif not isinstance(data['search'], str) or not data['search'].isprintable() or len(data['search']) > 200:
        raise ValueError('Invalid search')
    if write:
        with source._lock:
            if source._model_change:
                return {'status': 'pending'}
            source._model_change = True
            source.in_flight_sends += 1
    try:
        return _request(source, data, enabled, tid, write)
    except t3._NotSent as error:
        status = error.code if error.code in ('stale', 'busy', 'unsupported', 'denied', 'uncertain') else 'unavailable'
        return {'status': status}
    finally:
        if write:
            with source._lock:
                source._model_change = False
                source.in_flight_sends -= 1


def _request(source, data, enabled, tid, write):
    env = data['env']
    creds, generation = source._ready_credentials()
    binding = (env, tid, data['ws'], generation, creds['signin_id'])
    if write:
        with source._lock:
            snapshot = source._model_revisions.pop(data['revision'], None)
        if not snapshot or snapshot[0] != binding:
            raise t3._NotSent('stale')
        _, expected, search, offered = snapshot
        key = (data['instance'], data['model'])
        if key not in offered:
            raise t3._NotSent('stale')
    else:
        search = data['search'].strip()
    source._forget_server()
    origin = source._chat_server(env).origin

    def check():
        source._check_signin(creds, generation)
        if not enabled() or source._chat_server(env).origin != origin:
            raise t3._NotSent('stale')

    def before_change():
        # Always recheck the thread and project, including effort-only changes.
        idle_now = eligible_to_switch()
        if key[0] != expected[0] and not idle_now:
            raise t3._NotSent('busy')
        source._forget_server()
        check()

    def call(name, arguments, mutate=False):
        message = source._call_tool(origin, creds, generation, name, {'environmentId': env, **arguments},
                                    before_change if mutate else check, repeat=not mutate)
        kind, doc = t3._tool_result(message)
        if kind == 'refused':
            # A turn can begin after the shell read. T3 maps its busy refusal to invalid_request.
            if mutate and doc == 'invalid_request':
                detail = t3._parse(message['result']['content'][0]['text'])
                if 'has an active turn' in str(detail.get('message')):
                    raise t3._NotSent('busy')
            if doc in ('capability_denied', 'thread_not_sendable', 'runtime_mode_escalation_denied'):
                raise t3._NotSent('denied')
            raise t3._NotSent('unsupported')
        if kind != 'ok' or not isinstance(doc, dict):
            raise t3._NotSent('uncertain' if mutate else 'unavailable')
        return doc

    def configured():
        return _selection(call('t3_thread_configure', {'threadId': tid}), tid)

    models = _catalog(call('orchestrator_capabilities', {'search': search} if search else {}))
    if write and not search and key == expected[:2] and key not in models and len(key[1]) <= 200:
        models = _catalog(call('orchestrator_capabilities', {'search': key[1]}))
    if write and (key not in models or offered[key] != (models[key]['option'], models[key]['values'])):
        raise t3._NotSent('stale')

    def eligible_to_switch():
        _, threads, live_env = source._fresh_view(creds, generation)
        facts = threads.get(tid)
        if (live_env != env or not facts or facts['archived'] or facts['ambiguous'] or facts['subagent_of'] or
                t3.WINDOW_PREFIX + facts['project'] != data['ws']):
            raise t3._NotSent('stale')
        # The native dispatcher also checks for active runs atomically on provider switches.
        settled = t3.TERMINAL_RUN_STATUSES | {'idle'}
        return (facts['status'] in settled and facts['activity'] in settled | {None}
                and facts['observation']['state'] not in ('working', 'waiting') and not facts['ask'])

    idle = eligible_to_switch()
    current = configured()
    instance, slug, picks = current
    check()
    if not write:
        # The configured model can be outside the short catalog. Resolve its effort choices separately.
        if not search and (instance, slug) not in models and len(slug) <= 200:
            found = _catalog(call('orchestrator_capabilities', {'search': slug}))
            if (instance, slug) in found:
                models[instance, slug] = found[instance, slug]
                check()
        offered = {k: (m['option'], m['values']) for k, m in models.items() if idle or k[0] == instance}
        for key in offered:
            del models[key]['compatible']
        revision = secrets.token_hex(16)
        with source._lock:
            source._model_revisions[revision] = binding, current, search, offered
            if len(source._model_revisions) > 128:
                source._model_revisions.popitem(last=False)
        effort = next((picks[k] for k in t3.EFFORT_OPTIONS if isinstance(picks.get(k), str)), None)
        return {'status': 'controls', 'agent': data['agent'], 'env': env, 'ws': data['ws'], 'revision': revision,
                'instance': instance, 'model': slug, 'effort': effort, 'idle': idle,
                'models': [models[k] for k in offered]}

    if current != expected:
        raise t3._NotSent('stale')
    if instance != key[0] and not idle:
        raise t3._NotSent('busy')
    wanted = _change(current, models[key], data['effort'])
    if wanted == current:
        return {'status': 'confirmed'}
    selection = {'instanceId': key[0], 'model': key[1],
                 'options': [{'id': k, 'value': v} for k, v in wanted[2].items()]}
    result = call('t3_thread_configure', {'threadId': tid, 'modelSelection': selection}, mutate=True)
    if type(result.get('sequence')) is not int or result['sequence'] < 0:
        return {'status': 'uncertain'}
    try:
        actual = configured()
        check()
    except t3._NotSent:
        return {'status': 'uncertain'}
    return {'status': 'confirmed' if actual == wanted else 'mismatch'}
