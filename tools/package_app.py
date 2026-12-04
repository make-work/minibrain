#!/usr/bin/env python3
"""Stamp the app bundle from the distribution VERSION and refresh its manifest."""

import argparse
import hashlib
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'plugins' / 'app'


def package(check=False):
    if APP.resolve() != APP or not APP.is_dir():
        raise ValueError('expected a regular plugins/app directory')
    version = (ROOT / 'VERSION').read_bytes()
    payload = {'VERSION': version}
    for path in sorted(APP.rglob('*')):
        name = path.relative_to(APP).as_posix()
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError(f'not an ordinary app bundle entry: {name}')
        if path.is_file() and name not in {'MANIFEST.sha256', 'VERSION'}:
            payload[name] = path.read_bytes()
    manifest = ''.join(f'{hashlib.sha256(payload[name]).hexdigest()}  {name}\n'
                       for name in sorted(payload)).encode('utf-8')
    for name, expected in {'VERSION': version, 'MANIFEST.sha256': manifest}.items():
        path = APP / name
        if check:
            if not path.is_file() or path.read_bytes() != expected:
                raise ValueError(f'plugins/app/{name} is stale; run python3 tools/package_app.py')
        else:
            path.write_bytes(expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='verify without writing')
    try:
        package(parser.parse_args().check)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
