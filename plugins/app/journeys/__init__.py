"""Optional Journeys HTTP routes. Browser requests never carry target or file paths."""
import hashlib
import hmac
import json
import os
import uuid
from pathlib import Path
from urllib.parse import parse_qs

from routing import T3_SCHEME, Roster
from tasks import SLUG

from .store import IMAGE_LIMIT, STORY_NODES, WIDTHS, Store, open_regular, signature

SHELL = {'/journeys', '/journeys/'}
EMBED = '/journeys/embedded'
WEB = {EMBED: 'journeys.html', '/journeys/switcher.js': 'switcher.js',
       '/journeys/journeys.js': 'journeys.js', '/journeys/journeys.css': 'journeys.css'}
API = '/api/journeys'
UNAVAILABLE = {'status': 'unavailable', 'error': 'direct send unavailable'}
STORY_FIELDS = {'storyJourney', 'story', 'position'}


def mount(server):
    for name in set(WEB.values()):
        server.static[name] = str(Path(__file__).parent / 'web' / name)
    return Routes(Store(server.store.dir))


def agents_for(server, people, gone=lambda: False):
    if not people or server.demo_mode:
        return {}
    try:
        def collect():
            known, saved = server.store.known_windows(), {}
            snapshot = getattr(server.collect, 'snapshot', None)
            return (snapshot(recent=False, known=known, saved_tabs=saved)[0] if snapshot else
                    server.collect(recent=False, known=known)), saved
        graph, saved = server.collecting.run(collect, 'journeys', gone)
    except ConnectionAbortedError:
        raise
    except Exception:
        return {}
    # A copy of a workspace in an app that takes no messages, or that is not running while the other one is,
    # does not make its name ambiguous.
    up = graph.get('apps_running') or {}
    sends = {host: can() and (up.get(host or 'repoprompt', True) or not any(up.values()))
             for host, can in ((None, server.rpce_can_send), ('minibrain-agent', server.minibrain_agent_can_send),
                               (T3_SCHEME, server.t3_can_send))}
    titled, ids = {}, set()
    for w in graph['windows']:
        if not w.get('closed'):
            windows = titled.setdefault((w['name'], w.get('host') == T3_SCHEME), [])
            if sends.get(w.get('host')):
                windows.append(w['id'])
                ids.add(w['id'])
    roster = Roster([a for a in graph['agents'] if a['ws'] in ids and a.get('tab')
                     and not (a.get('host') == T3_SCHEME and a.get('stale'))], facts=saved)
    by_id, found = {a['id']: a for a in roster.open}, {}
    for p in people:
        # The team list names a workspace. A T3 Code project of that title counts by itself only where no workspace has
        # it, not even one that takes no messages now.
        windows = titled.get((p['workspace'], False), titled.get((p['workspace'], True)))
        agent = by_id.get(roster.named(p['name'], windows).agent)
        if agent:
            found[p['name'], p['workspace']] = agent
    return found


def session_token(server, agent):
    """Names one open session to the page without revealing its ids. Changes when the app restarts."""
    identity = json.dumps(['journeys-session', agent['ws'], agent['id'], agent['tab']])
    return hmac.digest(server.screenshot_key, identity.encode('utf-8'), 'sha256').hex()


def image_open(ref):
    file = open_regular(ref.path)
    if image_open_stamp(file) != ref.stamp:
        file.close()
        raise ValueError('image changed')
    return file


class Routes:
    def __init__(self, store):
        self.store = store

    def handles(self, path):
        return path in SHELL or path in WEB or path == API or path.startswith(API + '/')

    def shell(self, handler):
        def with_switcher(body):
            return (body.replace(b'src="/static/main.js"', b'src="/journeys/switcher.js"', 1)
                    .replace(b'<script src="/static/check.js" defer></script>', b'', 1))

        return handler.static_file('index.html', inject_send_token=True, transform=with_switcher,
                                   headers=handler.page_policy(frame_directive="frame-ancestors 'none'; frame-src 'self'"))

    def route(self, handler, method, url):
        path = url.path
        if method == 'GET':
            if path in SHELL:
                return self.shell(handler)
            if path == EMBED:
                return handler.static_file(WEB[path], inject_send_token=True,
                                           headers=handler.page_policy(frame_directive="frame-ancestors 'self'"))
            if path in WEB:
                return handler.static_file(WEB[path])
            if path.startswith(API + '/img/'):
                return self.image(handler, path.rsplit('/', 1)[-1]) if path.count('/') == 4 else self.missing(handler)
            if path == API:
                map_id = parse_qs(url.query).get('map', [None])[0]
                doc, people, *_ = self.store.snapshot(map_id)
                if map_id is not None and doc['id'] is None:
                    return self.missing(handler)
                doc['demo'] = bool(handler.server.demo_mode)
                agents = agents_for(handler.server, people, handler.client_gone) if handler.server.can_send() else {}
                doc['people'] = []
                for p in people:
                    agent = agents.get((p['name'], p['workspace']))
                    doc['people'].append(dict(name=p['name'], role=p['role'], open=agent is not None,
                                              **({'session': session_token(handler.server, agent)} if agent else {}),
                                              **({'host': agent['host']} if agent and agent.get('host') else {})))
                body = json.dumps(doc, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
                etag = '"%s"' % hashlib.blake2b(body, digest_size=16).hexdigest()
                headers = (('ETag', etag),)
                tags = handler.headers.get('If-None-Match', '').split(',')
                if any(tag.strip() in ('*', etag, 'W/' + etag) for tag in tags):
                    return handler.reply(304, headers=headers)
                return handler.reply(200, body, headers=headers)
        if method == 'POST' and path in (API + '/send', API + '/close'):
            submit = path == API + '/send'
            if not handler.page_token():
                if submit:
                    handler.close_connection = True
                return handler.reply_json(403, {'error': 'refused'})
            data = handler.body(strict=True, screenshot_submit=submit)
            pasted = handler.read_screenshot(data) if submit else None
            keys = {'map', 'note', 'hash'} if path.endswith('/close') else {
                'map', 'to', 'text', 'step', 'journey', 'walk', 'width', 'note', 'close', 'hash', 'session', *STORY_FIELDS}
            if (data.keys() - keys or not isinstance(data.get('map'), str)
                    or any(type(v) is not (bool if k == 'close' else str) for k, v in data.items())):
                return handler.reply_json(400, {'error': 'invalid fields'})
            doc, people, journeys, steps, walks, notes, files = self.store.snapshot(data['map'])
            if doc['id'] is None:
                return self.missing(handler)
            note = notes.get(data.get('note'))
            if path.endswith('/close'):
                if not note:
                    return self.missing(handler)
                return self.close(handler, doc['id'], note, data.get('hash'), files[0]['notes', note['id']])
            return self.send(handler, data, people, journeys, steps, walks, notes, files, pasted=pasted)
        return self.missing(handler)

    @staticmethod
    def missing(handler):
        return handler.reply_json(404, {'error': 'not found'})

    def close(self, handler, map_id, note, expected, note_path):
        try:
            if not self.store.close(map_id, note, expected, note_path):
                return handler.reply_json(409, {'error': 'note changed'})
        except (OSError, ValueError):
            return handler.reply_json(500, {'error': 'could not close note'})
        return handler.reply_json(200, {'ok': True})

    def image(self, handler, image_id):
        ref = self.store.image(image_id)
        if ref:
            try:
                with image_open(ref) as file:
                    raw = file.read(IMAGE_LIMIT + 1)
                    if len(raw) > IMAGE_LIMIT or image_open_stamp(file) != ref.stamp:
                        return self.missing(handler)
            except (OSError, ValueError):
                return self.missing(handler)
            headers = (('ETag', f'"{image_id}"'), ('Cache-Control', 'private, max-age=0, must-revalidate'))
            if handler.headers.get('If-None-Match') == headers[0][1]:
                return handler.reply(304, headers=headers)
            return handler.reply(200, raw, ref.mime, headers)
        return self.missing(handler)

    def send(self, handler, data, people, journeys, steps, walks, notes, files, *, pasted=None):
        text = data.get('text', '')
        if pasted is None and not text.strip():
            return handler.reply_json(400, {'error': 'message required'})
        person = next((p for p in people if p['name'] == data.get('to')), None)
        if person is None:
            return self.missing(handler)
        paths, images = files
        step = steps.get(data.get('step'))
        if 'step' in data and step is None:
            return self.missing(handler)
        journey = journeys[step['journey']] if step else journeys.get(data.get('journey'))
        if not journey or ('journey' in data and data['journey'] != journey['id']):
            return self.missing(handler)
        lines = [f'Re: journey step {step["id"]} "{step["title"]}" ({step["address"]}, {journey["title"]})'
                 if step else f'Re: journey {journey["id"]} "{journey["title"]}"']
        work_ref = step['id'] if step else journey['id']
        scoped_walks = None
        if STORY_FIELDS & data.keys():
            if not STORY_FIELDS <= data.keys():
                return handler.reply_json(400, {'error': 'incomplete story context'})
            position = data['position']
            index = position.lstrip('0') or '0'
            if (not position.isascii() or not position.isdecimal()
                    or len(index) > len(str(STORY_NODES - 1))):
                return handler.reply_json(400, {'error': 'invalid story position'})
            displayed = journeys.get(data['storyJourney'])
            routes = [route for route in displayed['routes'] if route['label'] == data['story']] if displayed else []
            i = 2 * int(index)
            if len(routes) != 1 or i >= len(routes[0]['path']) or not step:
                return self.missing(handler)
            node = routes[0]['path'][i]
            scoped_walks = node.get('walks')
            if step['id'] != node['ref'] and not (
                    scoped_walks is None and 'walk' in data and 'width' in data and step['id'] == node.get('shotRef')):
                return self.missing(handler)
            work_ref = node['ref']
            lines.append(f'Story on journey {displayed["id"]} "{displayed["title"]}": '
                         f'{routes[0]["label"]} / {node["title"]} (step {node["ref"]})')
        if 'walk' in data or 'width' in data:
            walk, width = walks.get(data.get('walk')), data.get('width')
            if not walk or not step or walk['step'] != step['id']:
                return self.missing(handler)
            if scoped_walks is not None and (walk['id'] not in scoped_walks.values() if width is None
                                             else scoped_walks.get(width) != walk['id']):
                return self.missing(handler)
            if width is None:
                recorded = f', {walk["width"]} wide' if walk['width'] else ''
                lines.append(f'QA walk {walk["id"]}: {walk["result"]} '
                             f'({walk["env"]}, walked {walk["date"]}{recorded})')
            else:
                ref = images.get(walk['images'].get(width)) if width in WIDTHS else None
                if not ref:
                    return self.missing(handler)
                try:
                    with image_open(ref):
                        pass
                except (OSError, ValueError):
                    return self.missing(handler)
                lines.append(f'Screenshot: {ref.path} ({width} wide, {walk["env"]}, walked {walk["date"]})')
        note = notes.get(data.get('note'))
        if 'note' in data and note is None:
            return self.missing(handler)
        if note:
            if (step and note['step'] != step['id']) or (not step and note['journey'] != journey['id']):
                return self.missing(handler)
            path = paths['notes', note['id']]
            try:
                with open_regular(path):
                    pass
            except (OSError, ValueError):
                return self.missing(handler)
            lines.append(f'Note: {note["id"]} "{note["title"]}" by {note["by"]} ({path})')
        if data.get('close'):
            if not note:
                return handler.reply_json(400, {'error': 'note required'})
            if data.get('hash') != note['hash']:
                return handler.reply_json(409, {'error': 'note changed'})
            lines.append('The user requested closing this note on the board after delivery.')
        if SLUG.fullmatch(data['map']) and SLUG.fullmatch(work_ref):
            lines.append(f'journey: {data["map"]}/{work_ref}')
        message = '\n'.join(lines) + '\n\n' + text
        if pasted is not None:
            handler.screenshot_message(message)  # preflight before resolving the recipient
        else:
            try:
                valid = len(message.encode('utf-8')) <= 8192
            except UnicodeError:
                valid = False
            if not valid:
                return handler.reply_json(400, {'error': 'invalid or too long message (8192 bytes including context)'})
        server = handler.server
        agent = (agents_for(server, people).get((person['name'], person['workspace']))
                 if server.can_send() else None)
        if not agent:
            return handler.reply_json(400, UNAVAILABLE)
        # A name can pass to another session; a pasted image must not follow it there.
        if ((pasted is not None or 'session' in data)
                and data.get('session') != session_token(server, agent)):
            return handler.reply_json(400, {'error': 'Session changed'})
        lookup = dict(session_id=agent['id'], workspace_id=agent['ws'], tab_id=agent['tab'])
        result = handler.deliver_message('resolve', {'target': lookup}, attach_bearer=True)
        target = result.get('target')
        reason = result.get('reason')
        code = isinstance(reason, dict) and reason.get('code') or result.get('status')
        if not target and code and code != 'app_unavailable':   # the page names the reason
            return handler.reply_json(200, {'status': code, 'accepted': False,
                                            'reason': {'code': code, 'acceptance_unknown': False}})
        if not target or any(str(target.get(k, '')).lower() != str(v).lower() for k, v in lookup.items()):
            return handler.reply_json(400, UNAVAILABLE)
        payload = dict(target=target, request_id=str(uuid.uuid4()), text=message)
        result = handler.deliver_recorded({'kind': 'chat', 'name': person['name'], 'words': text}, payload, [(None, pasted)] if pasted else [])
        # Saved, but its agent did not start on it: then the note is not settled either.
        idle = result.get('persisted') is True and result.get('dispatched') is False and result.get('status') != 'queued'
        if result.get('accepted') is True and not idle and data.get('close'):
            try:
                if not self.store.close(data['map'], note, data['hash'], path):
                    result['close_failed'] = True
            except (OSError, ValueError):
                result['close_failed'] = True
        # Expose only the verified identity, never the CLI target object.
        response = {k: v for k, v in result.items() if k not in ('target', 'recipient')}
        if result.get('accepted') is True:
            response['recipient'] = lookup
        return handler.reply_json(200, response)


def image_open_stamp(file):
    return signature(os.fstat(file.fileno()))
