"""Read-only Markdown snapshots and content-keyed note closures."""
import hashlib
import json
import math
import os
import stat
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import NamedTuple

from sources.state_io import locked_path, replace_json
from tasks import SLUG, _parse_record

WIDTHS = ('390', '768', '1366')
STATES = ('dead-end', 'fail', 'blocked', 'differs', 'pass')
FACTS = ('built', 'reach-dev', 'reach-prod')
IMAGE_TYPES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'}
IMAGE_LIMIT = 20 * 1024 * 1024
STORY_LIMIT = 1024 * 1024
STORY_NODES = STORY_ROUTES = 12
WORK_LINKS = 512


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def signature(st):
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def open_regular(path):
    """Open a canonical absolute path without following a swapped symlink in any component."""
    fd = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        item = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)
    if not stat.S_ISREG(os.fstat(item).st_mode):
        os.close(item)
        raise ValueError('not a regular file')
    return os.fdopen(item, 'rb')


class Image(NamedTuple):
    path: Path
    mime: str
    stamp: tuple


def image_ref(folder_roots, record, raw):
    if not raw or Path(raw).is_absolute():
        return None
    try:
        path = (record.parent / raw).resolve(strict=True)
        mime = IMAGE_TYPES.get(path.suffix.lower())
        if not mime or not any(root in path.parents for root in folder_roots):
            return None
        st = path.stat()
        if stat.S_ISREG(st.st_mode) and st.st_size <= IMAGE_LIMIT:
            return Image(path, mime, signature(st))
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def read_record(path, group):
    with open_regular(path) as file:
        raw = file.read()
    title, _, fields, body, _, errors = _parse_record(raw.decode('utf-8'))
    if not title or any(error != 'duplicate header field image' or group != 'notes' for error in errors):
        raise ValueError
    row = dict(id=path.stem, title=title, body=body)

    def fields_into(*keys, required=True):
        for key in keys:
            value = fields.get(key, '')
            if required and not value:
                raise ValueError
            row[key] = value

    def number(key, default=None):
        n = float(fields[key]) if key in fields else default
        if n is None or not math.isfinite(n):
            raise ValueError
        row[key] = n

    if group == 'steps':
        fields_into('kind')
        number('order')
        if row['kind'] == 'journey':
            fields_into('audience')
            number('audience-order', 1e100)
        elif row['kind'] in ('step', 'dead-end'):
            fields_into('journey', 'actor', 'address', *FACTS)
            if any(row[key] not in ('yes', 'no', 'unknown') for key in FACTS):
                raise ValueError
        else:
            raise ValueError
    else:
        fields_into('date')
        date = datetime.fromisoformat(row['date'].replace('Z', '+00:00'))
        if date.tzinfo is None:
            date = date.replace(tzinfo=timezone.utc)
        row['_time'] = date.timestamp()
        if group == 'walks' and fields.get('kind') == 'polish':
            fields_into('kind', 'walk', 'width', 'by', 'result')
            if row['width'] not in WIDTHS or row['result'] not in ('polished', 'needs-work'):
                raise ValueError
        elif group == 'walks':
            fields_into('step', 'result', 'env')
            fields_into('width', 'blocked-by', 'by', required=False)
            if fields.get('summary'):
                fields_into('summary')
            if row['result'] not in (*STATES, 'not-applicable', 'checked') or row['width'] not in ('', *WIDTHS):
                raise ValueError
            row['_images'] = {width: fields.get('shot-' + width) for width in WIDTHS}
        else:
            fields_into('kind', 'by')
            fields_into('step', 'journey', 'shot', required=False)
            if bool(row['step']) == bool(row['journey']) or row['kind'] not in ('idea', 'issue', 'question'):
                raise ValueError
            if row['shot'] and (not row['shot'].rpartition('@')[0] or row['shot'].rpartition('@')[2] not in WIDTHS):
                raise ValueError
            # The shared parser retains the first occurrence. Collect all image headers.
            lines = raw.decode('utf-8').splitlines()[1:]
            if lines and not lines[0].strip():
                lines = lines[1:]
            row['_images'] = {}
            for line in lines:
                if not line.strip():
                    break
                key, _, value = line.partition(':')
                if key.lower() == '- image':
                    row['_images'][str(len(row['_images']))] = value.strip()
            row['hash'] = digest(raw)
    return row


def state(step, walks):
    if step['kind'] == 'dead-end':
        return 'dead-end'
    latest = {}
    for walk in walks:
        for width in (walk['width'],) if walk['width'] else WIDTHS:
            latest.setdefault(width, walk['result'])
    if latest:
        return next((result for result in STATES if result in latest.values()), 'walked')
    return {'yes': 'built, not walked', 'no': 'not built', 'unknown': 'not known'}[step['built']]


def story_route(route, steps):
    def checked_text(value, limit):
        if not isinstance(value, str) or not value.strip() or len(value) > limit:
            raise ValueError('invalid story text')
        value.encode('utf-8')

    def checked_ref(value):
        if not isinstance(value, str) or value not in steps:
            raise ValueError('unknown story step')

    def fraction(value):
        return type(value) in (int, float) and 0 <= value <= 1

    if not isinstance(route, dict) or route.keys() != {'label', 'path'}:
        raise ValueError('invalid route')
    checked_text(route['label'], 100)
    path = route['path']
    if not isinstance(path, list) or not 1 <= len(path) <= 2 * STORY_NODES - 1 or len(path) % 2 != 1:
        raise ValueError('invalid path')
    for i, node in enumerate(path):
        if i % 2:
            checked_text(node, 140)
            continue
        if (not isinstance(node, dict) or not {'title', 'ref'} <= node.keys()
                or node.keys() - {'title', 'ref', 'shotRef', 'previewY', 'detail', 'walks'}):
            raise ValueError('invalid node')
        checked_text(node['title'], 150)
        checked_ref(node['ref'])
        if 'walks' not in node and node.get('shotRef') is not None:
            checked_ref(node['shotRef'])
        if 'detail' in node:
            checked_text(node['detail'], 1000)
        if 'previewY' in node:
            y = node['previewY']
            if not (fraction(y) or (isinstance(y, dict) and y and set(y) <= set(WIDTHS)
                                    and all(fraction(v) for v in y.values()))):
                raise ValueError('invalid previewY')
    return route


class StoryObject(dict):
    def __init__(self, pairs):
        super().__init__(pairs)
        self.duplicate_keys = {key for key, count in Counter(key for key, _ in pairs).items() if count > 1}


class Store:
    def __init__(self, directory):
        self.closed_path = Path(directory) / 'journeys-closed.json'
        self.stories_path = Path(directory).absolute() / 'journeys-stories.json'
        self.stories_paths = {}
        self.maps = {}
        self.cache = {}
        self.lock = RLock()
        self.images = {}
        self.config_warning = []
        try:
            config = json.loads((Path(directory) / 'journeys.json').read_text(encoding='utf-8'))
            if config['version'] != 1 or not isinstance(config['maps'], list):
                raise ValueError
            for item in config['maps']:
                roots = {'steps': [item['steps']], 'walks': item['walks'], 'notes': item['notes']}
                for values in roots.values():
                    if not isinstance(values, list) or not all(Path(v).is_absolute() for v in values):
                        raise ValueError
                if not all(isinstance(item[key], str) and item[key] for key in ('id', 'title')):
                    raise ValueError
                people = [{key: p[key] for key in ('name', 'role', 'workspace')} for p in item['people']]
                if not all(isinstance(v, str) for p in people for v in p.values()):
                    raise ValueError
                if len({p['name'] for p in people}) != len(people) or item['id'] in self.maps:
                    raise ValueError
                if 'stories' in item:
                    path = item['stories']
                    if not isinstance(path, str) or not path or not Path(path).is_absolute():
                        raise ValueError
                    self.stories_paths[item['id']] = Path(path)
                self.maps[item['id']] = (item['title'], roots, people)
        except (OSError, KeyError, TypeError, ValueError):
            self.maps.clear()
            self.stories_paths.clear()
            self.config_warning = ['Invalid Journeys configuration.']

    def attach_stories(self, map_id, journeys, steps, duplicate_ids, walks, ambiguous_walks, warnings):
        warning = 'Ignored story entries'
        for journey in journeys.values():
            journey['routes'] = []
        configured = map_id in self.stories_paths
        stories_path = self.stories_paths.get(map_id, self.stories_path)
        try:
            with open_regular(stories_path) as file:
                raw = file.read(STORY_LIMIT + 1)
            if len(raw) > STORY_LIMIT:
                raise ValueError('story file too large')
            doc = json.loads(raw.decode('utf-8'), object_pairs_hook=StoryObject)
            if (not isinstance(doc, dict) or type(doc.get('version')) is not int
                    or doc['version'] != 1 or not isinstance(doc.get('maps'), dict)):
                raise ValueError('invalid story document')
            if ('maps' in doc.duplicate_keys or map_id in doc['maps'].duplicate_keys
                    or (configured and map_id not in doc['maps'])):
                raise ValueError('missing or ambiguous story map')
        except FileNotFoundError:
            if configured:
                warnings['Unreadable Journeys stories'] += 1
            return {}
        except (OSError, ValueError, RecursionError):
            warnings['Unreadable Journeys stories'] += 1
            return {}
        raw_entries = doc['maps'].get(map_id, {})
        if not isinstance(raw_entries, dict):
            warnings['Unreadable Journeys stories'] += 1
            raw_entries = {}

        # Count before filtering: discarded branches can still own historical walks.
        ref_counts = Counter()
        duplicate_journeys = getattr(raw_entries, 'duplicate_keys', ())
        fail_closed = bool(duplicate_journeys)
        for entries in raw_entries.values():
            if not isinstance(entries, list):
                fail_closed = True
                continue
            for candidate in entries:
                path = candidate.get('path') if isinstance(candidate, dict) else None
                if not isinstance(path, list):
                    fail_closed = True
                    continue
                if (len(path) % 2 != 1 or any(not isinstance(action, str) for action in path[1::2])
                        or (isinstance(candidate, StoryObject) and 'path' in candidate.duplicate_keys)):
                    fail_closed = True
                for node in path[::2]:
                    if not isinstance(node, dict) or not isinstance(node.get('ref'), str):
                        fail_closed = True
                        continue
                    if isinstance(node, StoryObject) and 'ref' in node.duplicate_keys:
                        fail_closed = True
                    ref_counts[node['ref']] += 1

        for key, entries in raw_entries.items():
            if key in duplicate_journeys or key not in journeys or not isinstance(entries, list):
                warnings[warning] += 1
                continue
            valid = []
            for candidate in entries:
                try:
                    route = story_route(candidate, steps)
                    for node in route['path'][::2]:
                        if 'walks' not in node:
                            if fail_closed or ref_counts[node['ref']] > 1:
                                node['walks'] = {}
                                node.pop('shotRef', None)
                            continue
                        mapping = node['walks']
                        # Presence opts in even if the map is empty or malformed.
                        node['walks'] = {}
                        if (not isinstance(mapping, StoryObject) or node['ref'] in duplicate_ids
                                or node.duplicate_keys & {'walks', 'ref'}):
                            continue
                        for width in WIDTHS:
                            if width in mapping.duplicate_keys:
                                continue
                            ref = mapping.get(width)
                            if not isinstance(ref, str) or not ref or ref in ambiguous_walks:
                                continue
                            walk = walks.get(ref)
                            if walk and walk['step'] == node['ref'] and walk['width'] in ('', width):
                                node['walks'][width] = ref
                    valid.append(route)
                except ValueError:
                    warnings[warning] += 1
            counts = Counter(route['label'] for route in valid)
            unique = [route for route in valid if counts[route['label']] == 1][:STORY_ROUTES]
            journeys[key]['routes'] = unique
            if len(unique) != len(valid):
                warnings[warning] += len(valid) - len(unique)

        work = doc.get('work', {})
        warning = 'Ignored Journeys work links'
        if ('work' in doc.duplicate_keys or not isinstance(work, dict)
                or (isinstance(work, StoryObject) and map_id in work.duplicate_keys)):
            warnings[warning] += 1
            return {}
        entries = work.get(map_id, {})
        if not isinstance(entries, dict) or (map_id in work and not SLUG.fullmatch(map_id)):
            warnings[warning] += 1
            return {}
        links = {}
        duplicate_links = getattr(entries, 'duplicate_keys', ())
        for key, ref in entries.items():
            if (key in duplicate_links or len(links) >= WORK_LINKS or key.count('/') != 1
                    or not all(SLUG.fullmatch(part) for part in key.split('/'))
                    or not isinstance(ref, str) or not SLUG.fullmatch(ref)
                    or ref in duplicate_ids or not (ref in steps or ref in journeys)):
                warnings[warning] += 1
                continue
            links[key] = ref
        return links

    def read_closed(self):
        try:
            value = json.loads(self.closed_path.read_text(encoding='utf-8'))
            if not isinstance(value, dict) or any(
                    not isinstance(notes, dict) or any(not isinstance(hashes, list) for hashes in notes.values())
                    for notes in value.values()):
                raise ValueError('Invalid note closures')
            return value
        except FileNotFoundError:
            return {}

    def close(self, map_id, note, expected, note_path):
        if note['hash'] != expected:
            return False
        with locked_path(self.closed_path) as path:
            try:
                with open_regular(note_path) as file:
                    if digest(file.read()) != expected:
                        return False
            except FileNotFoundError:
                return False
            saved = self.read_closed()
            hashes = saved.setdefault(map_id, {}).setdefault(note['id'], [])
            if expected not in hashes:
                hashes.append(expected)
                replace_json(path, saved, 4 * 1024 * 1024, prefix='.journeys-', too_large='Too many closed notes')
        return True

    def snapshot(self, map_id):
        with self.lock:
            return self._snapshot(map_id)

    def _snapshot(self, map_id):
        if map_id is None:
            map_id = next(iter(self.maps), None)
        if map_id not in self.maps:
            return dict(id=None, title='Journeys', audiences=[], work={}, ambiguous=[], warnings=self.config_warning), [], {}, {}, {}, {}, ({}, {})
        title, folders, people = self.maps[map_id]
        roots = {}
        warnings = Counter()
        for group, values in folders.items():
            roots[group] = []
            for raw in values:
                try:
                    root = Path(raw).resolve(strict=True)
                    if not root.is_dir():
                        raise ValueError
                    roots[group].append(root)
                except (OSError, ValueError, RuntimeError):
                    warnings['Unavailable folders'] += 1
        image_roots = {root for group in roots.values() for root in group}
        old = self.cache.get(map_id, {})
        new, images, records, paths = {}, {}, {'polish': {}}, {}
        duplicate_ids = set()
        walk_ids = Counter()
        for group, values in roots.items():
            records[group] = {}
            for root in dict.fromkeys(values):
                def scan_error(_):
                    warnings['Unreadable folders'] += 1

                for folder, dirs, files in os.walk(root, onerror=scan_error):
                    dirs.sort()
                    for name in sorted(files):
                        path = Path(folder) / name
                        if path.suffix.lower() != '.md':
                            continue
                        key = (group, path)
                        if key in new:
                            continue
                        try:
                            st = path.lstat()
                            if not stat.S_ISREG(st.st_mode):
                                raise ValueError
                            stamp = signature(st)
                            hit = old.get(key)
                            if hit and hit[0] == stamp:
                                parsed = hit[1]
                            else:
                                try:
                                    parsed = read_record(path, group)
                                except (OSError, ValueError, OverflowError):
                                    parsed = None
                            new[key] = (stamp, parsed)
                            if group == 'walks' and (parsed is None or parsed.get('kind') != 'polish'):
                                walk_ids[path.stem] += 1
                            if parsed is None:
                                raise ValueError
                            record_type = 'polish' if group == 'walks' and parsed.get('kind') == 'polish' else group
                            found = records[record_type]
                            if path.stem in found:
                                if group == 'steps':
                                    duplicate_ids.add(path.stem)
                                raise ValueError
                        except (OSError, ValueError):
                            warnings['Ignored ' + group + ' records'] += 1
                            continue
                        row = {k: v for k, v in parsed.items() if k != '_images'}
                        found[row['id']] = row
                        if record_type == 'polish':
                            continue
                        paths[group, row['id']] = path
                        if '_images' in parsed:
                            refs = {}
                            for slot, raw in parsed['_images'].items():
                                if raw:
                                    ref = image_ref(image_roots, path, raw)
                                    if ref:
                                        image_id = digest(repr((map_id, ref)).encode('utf-8', 'surrogateescape'))
                                        images[image_id] = ref
                                        refs[slot] = image_id
                                    else:
                                        warnings['Ignored image references'] += 1
                            row['images'] = refs if group == 'walks' else list(refs.values())
        self.cache[map_id] = new
        self.images[map_id] = images
        journeys, steps = {}, {}
        for row in records['steps'].values():
            if row['kind'] == 'journey':
                journeys[row['id']] = row
        for row in records['steps'].values():
            if row['kind'] != 'journey':
                if row['journey'] in journeys:
                    steps[row['id']] = row
                else:
                    warnings['Steps without a journey'] += 1
        walks, grouped_walks, latest_walks = {}, defaultdict(list), {}
        newest = lambda r: (r['_time'], r['id'])
        for row in sorted(records['walks'].values(), key=newest, reverse=True):
            if row['step'] not in steps:
                warnings['Walks without a step'] += 1
                continue
            walks[row['id']] = row
            grouped_walks[row['step']].append(row)
            for width in (row['width'],) if row['width'] else WIDTHS:
                latest_walks.setdefault((row['step'], width), row['id'])
        work = self.attach_stories(map_id, journeys, steps, duplicate_ids, walks,
                                   {ref for ref, count in walk_ids.items() if count > 1}, warnings)
        scoped_ids = {ref for journey in journeys.values() for route in journey['routes']
                      for node in route['path'][::2] for ref in node.get('walks', {}).values()}
        polish = defaultdict(dict)
        # At equal timestamps prefer the adverse finding over an approval.
        review_order = lambda r: (r['_time'], r['result'] == 'needs-work', r['id'])
        for review in sorted(records['polish'].values(), key=review_order, reverse=True):
            walk = walks.get(review['walk'])
            width = review['width']
            if (not walk or walk['result'] != 'pass' or not walk['by']
                    or walk['by'].casefold() == review['by'].casefold()
                    or review['_time'] < walk['_time']
                    or walk['width'] not in ('', width)):
                continue
            info = {key: review[key] for key in ('result', 'title', 'by', 'date', 'walk', 'width')}
            if walk['id'] in scoped_ids:
                walk.setdefault('polish', {}).setdefault(width, info)
            if latest_walks.get((walk['step'], width)) == walk['id']:
                polish[walk['step']].setdefault(width, info)
        for walk in walks.values():
            del walk['_time']
        try:
            closed = self.read_closed().get(map_id, {})
        except (OSError, ValueError):
            closed = {}
            warnings['Unreadable note closures'] += 1
        notes, grouped_notes = {}, defaultdict(list)
        for row in sorted(records['notes'].values(), key=newest, reverse=True):
            del row['_time']
            group, parent = ('step', row['step']) if row['step'] else ('journey', row['journey'])
            if parent not in (steps if group == 'step' else journeys):
                warnings['Notes without a parent'] += 1
                continue
            if row['hash'] not in closed.get(row['id'], []):
                notes[row['id']] = row
                grouped_notes[group, parent].append(row)
        ordered = lambda r: (r['order'], r['id'])
        grouped_steps = defaultdict(list)
        for step in sorted(steps.values(), key=ordered):
            key = step['id']
            step['walks'] = grouped_walks[key]
            step['polish'] = polish[key]
            step['notes'] = grouped_notes['step', key]
            step['state'] = state(step, step['walks'])
            grouped_steps[step['journey']].append(step)
        audiences, ranks = defaultdict(list), {}
        for journey in sorted(journeys.values(), key=ordered):
            key, audience = journey['id'], journey['audience']
            journey['steps'] = grouped_steps[key]
            journey['notes'] = grouped_notes['journey', key]
            addresses = [step['address'].partition('·')[0].strip() for step in journey['steps']]
            journey['address'] = addresses[0] if addresses and all(a == addresses[0] for a in addresses) else ''
            audiences[audience].append(journey)
            ranks[audience] = min(ranks.get(audience, math.inf), journey['audience-order'])
        document = dict(id=map_id, title=title, work=work,
                        ambiguous=sorted(ref for ref in duplicate_ids if SLUG.fullmatch(ref)),
                        audiences=[dict(name=name, journeys=audiences[name])
                                   for name in sorted(audiences, key=lambda name: (ranks[name], name))],
                        warnings=[f'{label}: {count}' for label, count in sorted(warnings.items())])
        return document, people, journeys, steps, walks, notes, (paths, images)

    def image(self, image_id):
        with self.lock:
            return next((images[image_id] for images in self.images.values() if image_id in images), None)
