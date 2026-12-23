#!/usr/bin/env python3
"""minibrain app: Agents Map and Roadmap served locally on 127.0.0.1.

Starts a local server on 127.0.0.1 and opens Agents Map in the browser. The page asks
the server for fresh data (Refresh) and stores manual arrangements: positions, groups,
link settings, View settings, undo history and named saves.

Agent state comes from source modules: sources/repoprompt.py reads the saved state of RepoPrompt CE
and of Minibrain Agent, each when it is present, and sources/folders.py finds the brains under the
watched folders listed in folders.json. All are read-only and merged into one map. sources/t3code.py adds the
projects and threads of a local T3 Code app once the user connects it. Collections registered
in collections.json, and those found in watched brains, provide open items, derived
Attention/Blocked/Overdue states, and Roadmap dependency graphs. The graph never includes
transcripts or host filesystem paths; only the Watched folders panel shows the folders the
user added and the brains found in them.

State, folders.json and the default collections.json registry live in
~/Library/Application Support/minibrain (--state-dir), never in a source or brain folder.

Usage:
  python3 agents_map.py              start the server and open the map
  python3 agents_map.py --no-open    start the server only
  python3 agents_map.py --demo       show sample data without RepoPrompt CE
  python3 agents_map.py --json       print one snapshot and exit
  python3 agents_map.py --register DIR --brain DIR --lane NAME
  python3 agents_map.py --check-collections --brain DIR
  python3 agents_map.py --add-folder PATH    watch a folder for brains (also --remove-folder, --list-folders)
  python3 agents_map.py --version    print the bundled version
  python3 agents_map.py --brand-status   print the brand profile the app applies at its next start
"""
import argparse
import datetime
import glob
import hashlib
import hmac
import json
import os
import plistlib
import re
import secrets
import shlex
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from contextlib import nullcontext
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from weakref import WeakValueDictionary

import branding
import tasks
from sources import demo, folders, parse_version, read_version_file, repoprompt, send_screenshots, t3code
from sources.state_io import locked_path, replace_json

STATE_DIR = os.path.expanduser("~/Library/Application Support/minibrain")
LAUNCH_AGENTS_DIR = os.path.expanduser("~/Library/LaunchAgents")
LOGIN_ITEM_LABEL = "io.github.crstdr.minibrain"
HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(HERE, "web")
DEFAULT_PORT = 47613  # fixed, so the page keeps one origin (browser settings stick to it)
SERVER_VERSION = "7"
GRID = [60, 31]  # cell size in page pixels; an arrangement stores positions in cells
HISTORY_LIMIT = 50
MAX_BODY = 1 << 20


# ---------------------------------------------------------------- arrangement store

def load_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


# The RepoPrompt collector upper-cases every id, and prefixes those of Minibrain Agent; T3 Code ids
# keep their own text after a prefix.
ID_RE = re.compile(r"^(?:(?:minibrain-agent:)?[0-9A-Z][0-9A-Z-]{0,79}|t3code:[^\x00-\x1f\x7f-\x9f\ud800-\udfff]{1,258})\Z")
GROUP_ID_RE = re.compile(r"^g[0-9a-z]{4,12}$")
SUBGROUP_ID_RE = re.compile(r"s[0-9a-f]{12}")
SAVE_ID_RE = re.compile(r"^s[0-9a-f]{8,20}$")
SLOT_RE = re.compile(r"^[a-z][a-z0-9]{0,7}$")
FILL_RE = re.compile(r"^[a-z]{3,8}-[1-9]$")  # background colour: hue-intensity, e.g. "blue-3"
HUE_IDS = (
    "red", "orange", "yellow", "lime", "green", "teal", "aqua",
    "blue", "indigo", "violet", "magenta", "pink", "brown", "grey",
)  # as web/colors.js HUES
VIEW_SWITCHES = ("links", "recent", "live")  # the View panel's switches in version 1 arrangements


class Invalid(ValueError):
    """An arrangement or request field that fails validation; the text names the field."""


class RouteRefused(Exception):
    """A link repair stopped before writing: the reply's status and a fixed, path-free text."""
    def __init__(self, status, text):
        super().__init__(text)
        self.status = status


class StaleTask(Exception):
    pass


class Conflict(Exception):
    """The caller's base revision is not the current one."""


def _integer(value, low, high, field):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise Invalid(field)
    return value


def _fill(raw, item, field):
    fill = raw.get("fill")
    if fill is not None:
        if not isinstance(fill, str) or not FILL_RE.match(fill):
            raise Invalid(field + ".fill")
        item["fill"] = fill


def _links(raw, item, field):
    """"show" or "hide": the item's links regardless of the page's Links button. Absent: follow it.
    The older "hide": true means "hide"."""
    links = raw.get("links")
    if links is None and raw.get("hide") is True:
        links = "hide"
    if links is not None:
        if links not in ("show", "hide"):
            raise Invalid(field + ".links")
        item["links"] = links


def _link_settings(raw, item, field):
    """Per-item settings: links shown or hidden, link colour, background colour."""
    _links(raw, item, field)
    color = raw.get("color")
    if color is not None:
        if not isinstance(color, str) or not SLOT_RE.match(color):
            raise Invalid(field + ".color")
        item["color"] = color
    _fill(raw, item, field)


def _text(value, limit, field):
    if not isinstance(value, str):
        raise Invalid(field)
    value = "".join(ch for ch in value if ch.isprintable()).strip()
    if not 1 <= len(value) <= limit:
        raise Invalid(field)
    return value


def clean_arrangement(raw):
    """Validated copy of an arrangement; raises Invalid naming the first bad field."""
    if not isinstance(raw, dict):
        raise Invalid("arrangement")
    if raw.get("grid") != GRID:
        raise Invalid("grid")
    windows, agents, groups = raw.get("windows", {}), raw.get("agents", {}), raw.get("groups", [])
    if not isinstance(windows, dict) or not isinstance(agents, dict) or len(windows) + len(agents) > 5000:
        raise Invalid("windows")
    if not isinstance(groups, list) or len(groups) > 200:
        raise Invalid("groups")
    out = {"grid": list(GRID), "windows": {}, "agents": {}, "groups": []}
    for wid, value in windows.items():
        if not ID_RE.match(wid) or not isinstance(value, dict):
            raise Invalid("windows")
        item = {}
        if "x" in value or "y" in value:
            item = {coord: _integer(value.get(coord), -100000, 100000, "windows." + coord) for coord in ("x", "y")}
        if value.get("cols") is not None:
            item["cols"] = _integer(value["cols"], 1, 6, "windows.cols")
            if value.get("fixed") is True:  # columns chosen by the user, not by agent count
                item["fixed"] = True
        _link_settings(value, item, "windows")
        out["windows"][wid] = item
    for sid, value in agents.items():
        if not ID_RE.match(sid) or not isinstance(value, dict):
            raise Invalid("agents")
        item = {}
        _link_settings(value, item, "agents")
        if item:
            out["agents"][sid] = item
    taken, group_ids, subgroup_ids = set(), set(), set()
    for value in groups:
        if not isinstance(value, dict):
            raise Invalid("groups")
        gid, members = value.get("id"), value.get("members")
        if not isinstance(gid, str) or not GROUP_ID_RE.match(gid) or gid in group_ids:
            raise Invalid("groups.id")
        if not isinstance(members, list) or len(members) > 1000:
            raise Invalid("groups.members")
        for wid in members:
            if not isinstance(wid, str) or not ID_RE.match(wid) or wid in taken:
                raise Invalid("groups.members")
            taken.add(wid)
        group_ids.add(gid)
        group = {"id": gid, "name": _text(value.get("name"), 80, "groups.name"), "members": list(members)}
        _links(value, group, "groups")
        _fill(value, group, "groups")   # the older way to colour a group: kept; the page reads its hue until the group is given one
        if value.get("hue") is not None:
            if value["hue"] not in HUE_IDS:
                raise Invalid("groups.hue")
            group["hue"] = value["hue"]
        _attach_subgroups(value, group, subgroup_ids)
        out["groups"].append(group)
    view = raw.get("view")
    if view is not None:   # the View panel's settings; absent ones take the page's defaults
        if not isinstance(view, dict):
            raise Invalid("view")
        out["view"] = {}
        for key in VIEW_SWITCHES:
            if key in view:
                if not isinstance(view[key], bool):
                    raise Invalid("view." + key)
                out["view"][key] = view[key]
        if view.get("theme") is not None:
            if view["theme"] not in ("light", "dark"):
                raise Invalid("view.theme")
            out["view"]["theme"] = view["theme"]
    return out


def write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


LAYOUT_ID_RE = re.compile(r"main|l[0-9a-f]{12}")
CELL_LIMIT = 1_000_000
LINK_MODES = ("never", "active", "hover", "always")   # each draws what the one before it does, and more
SWITCH_DEFAULTS = {"links": "always", "recent": True, "autopack": False, "autofit": False}
REQUIRED_SWITCHES = ("links", "recent")
SETTINGS_DEFAULTS = {"current": "main", "live": True, "theme": None}
RETIRED_SWITCHES, RETIRED_SETTINGS = ("counts", "wake"), ("transition",)   # dropped when stored state has them
REQUIRED_SETTINGS = ("current", "live", "theme")
LINK_KINDS = {"agents": ID_RE, "windows": ID_RE, "groups": GROUP_ID_RE}


def _fields(raw, allowed, field, required=()):
    if not isinstance(raw, dict) or raw.keys() - set(allowed) or set(required) - raw.keys():
        raise Invalid(field)
    return raw


def _without(raw, retired):
    return {key: value for key, value in raw.items() if key not in retired} if isinstance(raw, dict) else raw


def _link_mode(value):
    """Older state stored the Links switch as a boolean."""
    return ("always" if value else "hover") if isinstance(value, bool) else value


def _switches(raw, stored):
    raw = _fields(_without(raw, RETIRED_SWITCHES) if stored else raw, SWITCH_DEFAULTS, "switches",
                  REQUIRED_SWITCHES if stored else ())
    out = dict(SWITCH_DEFAULTS) if stored else {}
    for key, value in raw.items():
        if key == "links":
            out[key] = _choice(_link_mode(value) if stored else value, LINK_MODES, "switches.links")
        else:
            out[key] = _bool(value, "switches." + key)
    return out


def _id(value, pattern, field):
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise Invalid(field)
    return value


def _bool(value, field):
    if not isinstance(value, bool):
        raise Invalid(field)
    return value


def _choice(value, choices, field):
    if value not in choices:
        raise Invalid(field)
    return value


def _pair(raw, keys, limit, field):
    _fields(raw, keys, field, keys)
    return {key: _integer(raw[key], -limit, limit, field + "." + key) for key in keys}


def _options(raw, patterns, field):
    return {key: _id(raw[key], pattern, field + "." + key)
            for key, pattern in patterns.items() if key in raw}


def _attach_subgroups(raw, parent, ids):
    field = "groups.subgroups"
    subgroups = raw.get("subgroups", [])
    if not isinstance(subgroups, list) or len(subgroups) > 100:
        raise Invalid(field)
    remaining, cleaned = set(parent["members"]), []
    for sg in subgroups:
        required = ("id", "name", "members")
        _fields(sg, (*required, "hue"), field, required)
        sid = _id(sg["id"], SUBGROUP_ID_RE, field + ".id")
        if sid in ids:
            raise Invalid(field + ".id")
        ids.add(sid)
        members = sg["members"]
        if not isinstance(members, list) or not members or len(members) > len(remaining):
            raise Invalid(field + ".members")
        for wid in members:
            _id(wid, ID_RE, field + ".members")
            if wid not in remaining:
                raise Invalid(field + ".members")
            remaining.remove(wid)
        item = {"id": sid, "name": _text(sg["name"], 80, field + ".name"), "members": list(members)}
        if "hue" in sg:
            item["hue"] = _choice(sg["hue"], HUE_IDS, field + ".hue")
        cleaned.append(item)
    if cleaned:
        parent["subgroups"] = cleaned


def clean_save(raw):
    """Shared structure only; layout-owned fields are errors."""
    _fields(raw, ("grid", "windows", "agents", "groups"), "save", ("grid",))
    if raw["grid"] != GRID:
        raise Invalid("grid")
    windows, agents, groups = raw.get("windows", {}), raw.get("agents", {}), raw.get("groups", [])
    if not isinstance(windows, dict) or not isinstance(agents, dict) or len(windows) + len(agents) > 5000:
        raise Invalid("windows/agents")
    if not isinstance(groups, list) or len(groups) > 200:
        raise Invalid("groups")
    taken, group_ids, subgroup_ids, clean_groups = set(), set(), set(), []
    for group in groups:
        _fields(group, ("id", "name", "members", "hue", "fill", "subgroups"), "groups", ("id", "name", "members"))
        gid = _id(group["id"], GROUP_ID_RE, "groups.id")
        members = group["members"]
        if gid in group_ids or not isinstance(members, list) or len(members) > 1000:
            raise Invalid("groups")
        group_ids.add(gid)
        for member in members:
            _id(member, ID_RE, "groups.members")
            if member in taken:
                raise Invalid("groups.members")
            taken.add(member)
        item = dict(_options(group, {"fill": FILL_RE}, "groups"),
                    id=gid, name=_text(group["name"], 80, "groups.name"), members=list(members))
        if "hue" in group:
            item["hue"] = _choice(group["hue"], HUE_IDS, "groups.hue")
        _attach_subgroups(group, item, subgroup_ids)
        clean_groups.append(item)

    options = {"color": SLOT_RE, "fill": FILL_RE}
    clean_windows, clean_agents = {}, {}
    for wid, raw_item in windows.items():
        _id(wid, ID_RE, "windows")
        _fields(raw_item, ("dx", "dy", "cols", "fixed", *options), "windows")
        item = _options(raw_item, options, "windows")
        if "cols" in raw_item:
            item["cols"] = _integer(raw_item["cols"], 1, 6, "windows.cols")
        if "fixed" in raw_item:
            if "cols" not in item:
                raise Invalid("windows.fixed")
            item["fixed"] = _bool(raw_item["fixed"], "windows.fixed")
        offsets = {key: raw_item[key] for key in ("dx", "dy") if key in raw_item}
        if offsets:
            if wid not in taken:
                raise Invalid("windows offsets")
            item.update(_pair(offsets, ("dx", "dy"), 2 * CELL_LIMIT, "windows"))
        clean_windows[wid] = item
    for aid, item in agents.items():
        _id(aid, ID_RE, "agents")
        _fields(item, options, "agents")
        clean_item = _options(item, options, "agents")
        if clean_item:
            clean_agents[aid] = clean_item
    return {"grid": list(GRID), "windows": clean_windows, "agents": clean_agents, "groups": clean_groups}


def _positions(raw, pattern, field):
    if not isinstance(raw, dict):
        raise Invalid(field)
    return {_id(key, pattern, field): _pair(value, ("x", "y"), CELL_LIMIT, field)
            for key, value in raw.items()}


def _viewport(raw):
    keys = ("k", "tx", "ty", "auto")
    _fields(raw, keys, "viewport", keys)
    for key, low, high in (("k", .12, 2.6), ("tx", -1e9, 1e9), ("ty", -1e9, 1e9)):
        value = raw[key]
        if type(value) not in (int, float) or not low <= value <= high:
            raise Invalid("viewport." + key)
    _bool(raw["auto"], "viewport.auto")
    return dict(raw)


INCLUDE_LIMIT = 5000


def _include(raw):
    if not isinstance(raw, list) or len(raw) > INCLUDE_LIMIT:
        raise Invalid("include")
    if any(not isinstance(key, str) or not (ID_RE.fullmatch(key) or GROUP_ID_RE.fullmatch(key)) for key in raw):
        raise Invalid("include")
    return list(dict.fromkeys(raw))


def _top_level(save, windows):
    save = save or {"windows": {}, "groups": []}
    members = _membership(save)
    return list(dict.fromkeys([g["id"] for g in save["groups"]] +
                              [wid for wid in (*save["windows"], *windows) if wid not in members]))


def _layout_patch(raw, stored=False):
    keys = ("groups", "windows", "hidden", "viewport", "switches", "links")
    _fields(raw, (*keys, "include"), "patch", keys if stored else ())
    out = {}
    if "include" in raw:
        out["include"] = None if stored and raw["include"] is None else _include(raw["include"])
    for kind in ("groups", "windows"):
        if kind in raw:
            out[kind] = _positions(raw[kind], LINK_KINDS[kind], kind)
    if "hidden" in raw:
        out["hidden"] = {}
        if not isinstance(raw["hidden"], dict):
            raise Invalid("hidden")
        for key, value in raw["hidden"].items():
            if not (ID_RE.fullmatch(key) or GROUP_ID_RE.fullmatch(key)):
                raise Invalid("hidden")
            out["hidden"][key] = _bool(value, "hidden")
    if "viewport" in raw:
        # Null is the initial value and can also appear in a full Retry snapshot.
        out["viewport"] = None if raw["viewport"] is None else _viewport(raw["viewport"])
    if "switches" in raw:
        out["switches"] = _switches(raw["switches"], stored)
    if "links" in raw:
        links = _fields(raw["links"], LINK_KINDS, "links", LINK_KINDS if stored else ())
        choices = ("show", "hide") if stored else ("show", "hide", None)
        out["links"] = {}
        for kind, values in links.items():
            if not isinstance(values, dict):
                raise Invalid("links." + kind)
            out["links"][kind] = {_id(key, LINK_KINDS[kind], "links"): _choice(value, choices, "links")
                                  for key, value in values.items()}
    return out


def _settings_patch(raw):
    _fields(raw, ("live", "theme"), "settings")
    if "live" in raw:
        _bool(raw["live"], "live")
    if "theme" in raw:
        _choice(raw["theme"], (None, "light", "dark"), "theme")
    return dict(raw)


def _main_layout():
    return {"id": "main", "name": "Everything", "groups": {}, "windows": {}, "hidden": {}, "include": None,
            "viewport": None, "switches": dict(SWITCH_DEFAULTS), "links": {kind: {} for kind in LINK_KINDS}}


def _legacy_parts(raw):
    arrangement = clean_arrangement(raw)
    main = _main_layout()
    view = arrangement.get("view", {})
    main["switches"].update({key: _link_mode(view[key]) if key == "links" else view[key]
                             for key in SWITCH_DEFAULTS if key in view})
    settings = dict(SETTINGS_DEFAULTS)
    settings.update(_settings_patch({key: view[key] for key in ("live", "theme") if key in view}))

    windows, agents, groups = arrangement["windows"], arrangement["agents"], arrangement["groups"]
    for kind, items in (("windows", windows.items()), ("agents", agents.items()),
                        ("groups", ((group["id"], group) for group in groups))):
        for key, item in items:
            if "links" in item:
                main["links"][kind][key] = item.pop("links")
    for wid, item in windows.items():
        if "x" in item:
            main["windows"][wid] = {coord: item.pop(coord) for coord in ("x", "y")}
    for group in groups:
        positioned = [wid for wid in group["members"] if wid in main["windows"]]
        if positioned:
            origin = {coord: min(main["windows"][wid][coord] for wid in positioned) for coord in ("x", "y")}
            main["groups"][group["id"]] = origin
            for wid in positioned:
                windows[wid].update({"d" + coord: main["windows"][wid][coord] - origin[coord] for coord in origin})
    return clean_save({"grid": GRID, "windows": windows, "agents": agents, "groups": groups}), main, settings


def _revision(raw):
    if type(raw) is not int or raw < 0:
        raise Invalid("base_rev/rev")
    return raw


def _history_parts(raw, version):
    if not isinstance(raw, dict) or type(raw.get("version")) is not int or raw["version"] != version:
        raise Invalid("version")
    entries = raw.get("entries")
    if not isinstance(entries, list) or len(entries) > HISTORY_LIMIT:
        raise Invalid("entries")
    cursor = _integer(raw.get("cursor"), 0 if entries else -1, len(entries) - 1, "cursor")
    return _revision(raw.get("rev")), cursor, entries


def _entry_meta(entry):
    if not isinstance(entry, dict) or type(entry.get("t")) is not int:
        raise Invalid("entry timestamp")
    _text(entry.get("label"), 120, "label")
    return {"t": entry["t"], "label": entry["label"]}


def _migrate(raw):
    rev, cursor, entries = _history_parts(raw, 1)
    converted, main, settings = [], _main_layout(), dict(SETTINGS_DEFAULTS)
    for index, entry in enumerate(entries):
        meta = _entry_meta(entry)
        save, layout, prefs = _legacy_parts(entry["arrangement"])
        converted.append(dict(meta, save=save))
        if index == cursor:
            main, settings = layout, prefs
    return {"version": 2, "rev": rev, "cursor": cursor, "entries": converted,
            "layouts": [main], "settings": settings}


def _entry_layout(raw):
    _fields(raw, ("id", "before", "after"), "entry.layout", ("id", "before", "after"))
    lid = _id(raw["id"], LAYOUT_ID_RE, "entry.layout.id")
    out = {"id": lid}
    for side in ("before", "after"):
        snap = _fields(raw[side], ("groups", "windows"), "entry.layout." + side, ("groups", "windows"))
        out[side] = {
            "groups": _positions(snap["groups"], GROUP_ID_RE, "entry.layout." + side + ".groups"),
            "windows": _positions(snap["windows"], ID_RE, "entry.layout." + side + ".windows"),
        }
    return out


def _entry_includes(raw):
    """What a step did to custom Views: for the ids it regrouped, which each View listed before and after."""
    field = "entry.includes"
    _fields(raw, ("ids", "layouts"), field, ("ids", "layouts"))
    if not isinstance(raw["layouts"], dict) or len(raw["layouts"]) > 20:
        raise Invalid(field + ".layouts")
    ids, layouts = _include(raw["ids"]), {}
    known = set(ids)
    for lid, snap in raw["layouts"].items():
        _id(lid, LAYOUT_ID_RE, field + ".layouts")
        _fields(snap, ("before", "after"), field + ".layouts", ("before", "after"))
        layouts[lid] = {side: _include(snap[side]) for side in ("before", "after")}
        if not known.issuperset(layouts[lid]["before"] + layouts[lid]["after"]):
            raise Invalid(field)
    return {"ids": ids, "layouts": layouts}


def _load_v2(raw):
    rev, cursor, entries = _history_parts(raw, 2)
    _fields(raw, ("version", "rev", "cursor", "entries", "layouts", "settings"), "state")
    history = []
    for entry in entries:
        _fields(entry, ("t", "label", "save", "layout", "includes"), "entry", ("t", "label", "save"))
        item = dict(_entry_meta(entry), save=clean_save(entry.get("save")))
        if "layout" in entry:
            item["layout"] = _entry_layout(entry["layout"])
        if "includes" in entry:
            item["includes"] = _entry_includes(entry["includes"])
        history.append(item)
    layouts, ids = [], set()
    if not isinstance(raw.get("layouts"), list) or not 1 <= len(raw["layouts"]) <= 20:
        raise Invalid("layouts")
    for record in raw["layouts"]:
        if not isinstance(record, dict):
            raise Invalid("layouts")
        lid = _id(record.get("id"), LAYOUT_ID_RE, "layouts.id")
        if lid in ids or (not layouts and lid != "main"):
            raise Invalid("layouts.id")
        ids.add(lid)
        fields = {key: val for key, val in record.items() if key not in ("id", "name")}
        extra = {}
        if lid == "main":
            fields.pop("include", None)
        elif "subgroup" in fields:   # a View of one subgroup, wherever that is now; its include stays empty
            extra["subgroup"] = _id(fields.pop("subgroup"), SUBGROUP_ID_RE, "layouts.subgroup")
        patch = _layout_patch(fields, stored=True)
        if lid == "main":
            name, include = "Everything", None
        else:
            name = _text(record.get("name"), 80, "name")
            if "include" in patch:
                include = _include(patch["include"])
            else:
                save = history[cursor]["save"] if cursor >= 0 else None
                include = [key for key in _top_level(save, patch["windows"])
                           if patch["hidden"].get(key) is not True][:INCLUDE_LIMIT]
        layouts.append(dict(patch, id=lid, name=name, include=include, hidden={}, **extra))
    prefs = _fields(_without(raw.get("settings"), RETIRED_SETTINGS), SETTINGS_DEFAULTS, "settings", REQUIRED_SETTINGS)
    current = _id(prefs["current"], LAYOUT_ID_RE, "settings.current")
    if current not in ids:
        raise Invalid("settings.current")
    patch = _settings_patch({key: value for key, value in prefs.items() if key != "current"})
    return {"version": 2, "rev": rev, "cursor": cursor, "entries": history, "layouts": layouts,
            "settings": dict(SETTINGS_DEFAULTS, **patch, current=current)}


def _membership(save):
    return {wid: group["id"] for group in save["groups"] for wid in group["members"]}


def _membership_affected(before, after):
    """Ids whose top-level presence in a View can change between two saves: groups added or
    removed, and windows that became standalone or stopped being standalone."""
    before = before or {"groups": []}
    old, new = _membership(before), _membership(after)
    groups = {g["id"] for g in before["groups"]} ^ {g["id"] for g in after["groups"]}
    return sorted(groups | (old.keys() ^ new.keys()))


def _custom_includes(layouts):
    return {item["id"]: list(item["include"]) for item in layouts if item["include"] is not None}


def _include_delta(previous, save, live, layouts, amended=None):
    """The record _entry_includes reads back for the step from `previous` to `save`, or None when it
    changes no custom View. `live` holds the Views' lists from before reconcile. `amended` is the entry
    this save replaces: what it recorded stays, for the ids it knew, unless this save changes it."""
    affected = _membership_affected(previous, save)
    if not live or not affected or len(affected) > INCLUDE_LIMIT:   # a longer record could not be reloaded
        return None
    old = (amended or {}).get("includes") or {"ids": [], "layouts": {}}
    regrouped = amended is not None and bool(_membership_affected(previous, amended["save"]))
    known, after, views = set(old["ids"]), _custom_includes(layouts), {}
    for lid, include in live.items():
        snap = old["layouts"].get(lid)
        if snap is None and regrouped:
            continue   # a View made after the step: what it would have listed before is not known
        was, now = set(include), set(after[lid])
        old_before, old_after = (set(snap[side]) if snap else set() for side in ("before", "after"))
        view = views[lid] = {"before": [], "after": []}
        for key in affected:
            recorded = snap is not None and key in known
            if key in (old_before if recorded else was):
                view["before"].append(key)
            # A recorded key this save leaves alone may differ now only by hand: not the step's doing.
            if key in (old_after if recorded and (key in was) == (key in now) else now):
                view["after"].append(key)
    return {"ids": affected, "layouts": views} if views else None


def _step_includes(delta, offset, before, layouts, save):
    """Gives custom Views back what the step being undone or redone changed in them. `before` holds their
    lists from before reconcile; what was shown or hidden by hand since the step stays that way.
    Returns the record for the step's next crossing: the side left behind as it really was."""
    sides = ("before", "after") if offset == -1 else ("after", "before")
    ids, members, groups = set(delta["ids"]), _membership(save), {g["id"] for g in save["groups"]}
    views = dict(delta["layouts"])
    for item in layouts:
        snap = delta["layouts"].get(item["id"])
        if snap is None or item["include"] is None:
            continue
        want, prev = (dict.fromkeys(snap[side]) for side in sides)
        by_hand = set(before[item["id"]]) - prev.keys()
        include = dict.fromkeys(key for key in item["include"] if key not in ids or key in want or key in by_hand)
        include.update(dict.fromkeys(key for key in want if key not in prev and key not in members
                                     and (key in groups or not GROUP_ID_RE.fullmatch(key))))
        item["include"] = list(include)[:INCLUDE_LIMIT]
        views[item["id"]] = dict(snap, **{sides[1]: [key for key in before[item["id"]] if key in ids]})
    return {"ids": delta["ids"], "layouts": views}


def _effective(save, membership, layout, wid):
    gid = membership.get(wid)
    if gid is None:
        return layout["windows"].get(wid)
    anchor, window = layout["groups"].get(gid), save["windows"].get(wid, {})
    if anchor is not None and "dx" in window:
        return {coord: anchor[coord] + window["d" + coord] for coord in ("x", "y")}
    return None


def _derived_slot(point):
    # A composed position can exceed the stored slot limits. Keep the candidate reloadable.
    return {key: max(-CELL_LIMIT, min(CELL_LIMIT, value)) for key, value in point.items()}


def reconcile(before, after, layouts, initiating_id, mode, seeds, *, history_step=False):
    before = before or {"windows": {}, "groups": []}
    old_members, new_members = _membership(before), _membership(after)
    old_groups = {g["id"]: g["members"] for g in before["groups"]}
    detached = old_members.keys() - new_members.keys()
    main = layouts[0]
    initiating = next(layout for layout in layouts if layout["id"] == initiating_id)
    group_seeds, window_seeds, discovery = (seeds.get(key, {}) for key in ("groups", "windows", "main_windows"))
    remaining_groups = {g["id"] for g in after["groups"]}
    removed_groups = old_groups.keys() - remaining_groups
    changed_groups = {g["id"] for g in after["groups"] if old_groups.get(g["id"]) != g["members"]}
    standalone = after["windows"].keys() - new_members.keys()
    known = after["windows"].keys() | new_members.keys()
    if (group_seeds.keys() - changed_groups
            or group_seeds.keys() & old_groups.keys() & initiating["groups"].keys()
            or window_seeds.keys() - (detached | (standalone - initiating["windows"].keys()))
            or discovery.keys() - (known - main["windows"].keys())):
        raise Invalid("seeds")

    ordered = [initiating] + [layout for layout in layouts if layout is not initiating]
    for layout in ordered:
        primary = layout is initiating
        # Read former geometry and visibility before making any changes in this layout.
        positions = {wid: _effective(before, old_members, layout, wid) for wid in known | detached}
        layout["hidden"] = {}
        if layout is main:
            layout["include"] = None
        include = layout.get("include")
        included = (dict.fromkeys(key for key in include if key not in new_members and key not in removed_groups)
                    if isinstance(include, list) and "subgroup" not in layout else None)
        original = set(include or ())
        active_edit = primary and mode == "edit"
        for group in after["groups"]:
            gid, members = group["id"], group["members"]
            if primary and gid in group_seeds:
                layout["groups"][gid] = group_seeds[gid]
            if gid not in layout["groups"]:
                anchor = next(({coord: positions[wid][coord] - after["windows"][wid]["d" + coord]
                                for coord in ("x", "y")}
                               for wid in members if positions[wid] is not None
                               and "dx" in after["windows"].get(wid, {})), None)
                layout["groups"][gid] = _derived_slot(
                    anchor if anchor is not None else initiating["groups"].get(gid, {"x": 0, "y": 0}))
            if included is not None and gid not in old_groups:
                contributors = [old_members.get(wid, wid) for wid in members
                                if wid in old_members or wid in before["windows"]
                                or positions[wid] is not None or wid in original]
                if active_edit or (contributors and all(key in original for key in contributors)):
                    included[gid] = None

        for wid in sorted(detached):
            gid = old_members[wid]
            if included is not None and ((gid not in remaining_groups and gid in original)
                                         or (gid in remaining_groups and active_edit)):
                included[wid] = None
            if history_step and wid not in known and wid not in layout["windows"]:
                continue
            if mode == "edit":
                if positions[wid] is not None:
                    layout["windows"][wid] = _derived_slot(positions[wid])
            else:
                if positions[wid] is not None:
                    layout["windows"].setdefault(wid, _derived_slot(positions[wid]))
        if included is not None:
            layout["include"] = list(included)[:INCLUDE_LIMIT]
        for wid, point in discovery.items():
            layout["windows"].setdefault(wid, point)
        if primary:
            layout["windows"].update(window_seeds)


def _check_state_dir(state_dir, forbidden=()):
    resolved = os.path.realpath(os.path.expanduser(state_dir))
    for parent in forbidden:
        parent = os.path.realpath(parent)
        if resolved == parent or resolved.startswith(parent + os.sep):
            raise SystemExit("state folder must not be inside " + parent)
    return resolved


class Store:
    """Atomic shared history, layout catalogue and settings; named saves stay separate."""

    def __init__(self, state_dir, forbidden=()):
        self.dir = _check_state_dir(state_dir, forbidden=forbidden)
        self.saves_dir = os.path.join(self.dir, "saves")
        self.path = os.path.join(self.dir, "state.v2.json")
        self.lock = threading.Lock()
        os.makedirs(self.saves_dir, exist_ok=True)
        if os.path.lexists(self.path):
            self.history = self._read_state(self.path, _load_v2)
        else:
            legacy = os.path.join(self.dir, "history.json")
            empty = {"version": 1, "rev": 0, "cursor": -1, "entries": []}
            candidate = self._read_state(legacy, _migrate) if os.path.lexists(legacy) else _migrate(empty)
            self._publish(candidate)

    @staticmethod
    def _read_state(path, convert):
        try:
            return convert(load_json(path))
        except (OSError, ValueError, KeyError, TypeError, RecursionError) as error:
            raise SystemExit("%s unreadable or invalid: %s" % (os.path.basename(path), error)) from None

    @staticmethod
    def _save(doc):
        cursor = doc["cursor"]
        return doc["entries"][cursor]["save"] if cursor >= 0 else None

    def _state(self, full=True):
        hist = self.history
        entries, cursor = hist["entries"], hist["cursor"]
        state = {
            "rev": hist["rev"],
            "undo": entries[cursor]["label"] if cursor > 0 else None,
            "redo": entries[cursor + 1]["label"] if cursor + 1 < len(entries) else None,
        }
        if full:
            state.update(version=2, save=self._save(hist), layouts=hist["layouts"], settings=hist["settings"])
        return state

    def _expect(self, base_rev):
        if base_rev != self.history["rev"]:
            raise Conflict()

    def _publish(self, candidate):
        write_json(self.path, candidate)
        self.history = candidate

    def current(self):
        with self.lock:
            return self._state()

    def known_windows(self):
        state = self.current()
        save = state["save"] or {}
        ids = set(save.get("windows", {}))
        for group in save.get("groups", ()):
            ids.update(group["members"])
        for layout in state["layouts"]:
            ids.update(layout["windows"])
        return ids

    def put(self, data):
        op = data.get("op")
        base_rev = None
        layout_patch = None
        if op == "save":
            _fields(data, ("op", "base_rev", "layout_id", "save", "label", "amend", "mode", "seeds", "layout_patch"), "save request")
            save = clean_save(data.get("save"))
            label = _text(data.get("label"), 120, "label")
            mode = _choice(data.get("mode"), ("edit", "restore"), "mode")
            amend = _bool(data.get("amend", False), "amend")
            if mode == "restore" and data.get("amend") is not False:
                raise Invalid("restore requires amend:false")
            base_rev = _revision(data.get("base_rev"))
            raw_seeds = _fields(data.get("seeds", {}), ("groups", "windows", "main_windows"), "seeds")
            seeds = {key: _positions(val, GROUP_ID_RE if key == "groups" else ID_RE, "seeds." + key)
                     for key, val in raw_seeds.items()}
            if (mode == "restore" and any(seeds.values())) or (seeds.get("main_windows") and not amend):
                raise Invalid("seeds")
            raw_lp = data.get("layout_patch")
            if raw_lp is not None:
                if mode != "edit" or amend:
                    raise Invalid("layout_patch")
                _fields(raw_lp, ("groups", "windows"), "layout_patch")
                lp = {}
                if "groups" in raw_lp:
                    lp["groups"] = _positions(raw_lp["groups"], GROUP_ID_RE, "layout_patch.groups")
                if "windows" in raw_lp:
                    lp["windows"] = _positions(raw_lp["windows"], ID_RE, "layout_patch.windows")
                if lp.get("groups") or lp.get("windows"):
                    layout_patch = lp
        elif op == "forget":
            _fields(data, ("op", "base_rev", "window_id", "label"), "forget request")
            wid = _id(data.get("window_id"), ID_RE, "window id")
            label = _text(data.get("label"), 120, "label")
            base_rev = _revision(data.get("base_rev"))
            amend = False
        elif op == "layout":
            _fields(data, ("op", "layout_id", "patch", "base_rev"), "layout request")
            patch = _layout_patch(data.get("patch"))
            if patch.keys() & {"groups", "windows", "hidden", "include"}:
                base_rev = _revision(data.get("base_rev"))
        elif op == "settings":
            _fields(data, ("op", "patch"), "settings request")
            patch = _settings_patch(data.get("patch"))
        elif op in ("create", "rename"):
            keys = ("op", "source_id", "name", "include", "subgroup") if op == "create" else ("op", "layout_id", "name")
            _fields(data, keys, op)
            name = _text(data.get("name"), 80, "name")
            include = _include(data["include"]) if "include" in data else None
            subgroup = _id(data["subgroup"], SUBGROUP_ID_RE, "subgroup") if "subgroup" in data else None
            if include is not None and subgroup is not None:
                raise Invalid("include/subgroup")
        elif op in ("delete", "select"):
            _fields(data, ("op", "layout_id"), op)
        elif op == "reorder":
            _fields(data, ("op", "layout_ids"), op, ("layout_ids",))
            order = data["layout_ids"]
            if (not isinstance(order, list) or not order or len(order) > 20 or order[0] != "main"
                    or not all(isinstance(i, str) and LAYOUT_ID_RE.fullmatch(i) for i in order)
                    or len(set(order)) != len(order)):
                raise Invalid("layout_ids")
        else:
            raise Invalid("op")

        lid = None if op in ("settings", "forget", "reorder") else _id(data.get("source_id" if op == "create" else "layout_id"),
                                                LAYOUT_ID_RE, "layout id")
        with self.lock:
            if base_rev is not None:
                self._expect(base_rev)
            # Entries are immutable after publication; only the catalogue needs a deep copy.
            doc = dict(self.history, layouts=deepcopy(self.history["layouts"]), settings=dict(self.history["settings"]))
            layouts, settings = doc["layouts"], doc["settings"]
            layout = next((item for item in layouts if item["id"] == lid), None)
            ack = {"ok": True}
            if layout is None and lid is not None:
                if op == "delete":
                    return ack
                raise Conflict()

            if lid == "main" and op in ("rename", "delete"):
                raise Invalid("Everything cannot be renamed or deleted")
            if op == "layout" and (patch.get("hidden") or (lid == "main" and "include" in patch)):
                raise Invalid("View membership must use include on a custom View")

            layout_delta = include_delta = None
            if op == "save":
                live_includes, previous, amended = _custom_includes(layouts), self._save(doc), None
                reconcile(previous, save, layouts, lid, mode, seeds)
                if amend and doc["cursor"] >= 0:
                    # The step now leads here from the entry before the amended one.
                    amended = doc["entries"][doc["cursor"]]
                    previous = doc["entries"][doc["cursor"] - 1]["save"] if doc["cursor"] else None
                include_delta = _include_delta(previous, save, live_includes, layouts, amended)
                if layout_patch:
                    before_snap = {"groups": deepcopy(layout["groups"]), "windows": deepcopy(layout["windows"])}
                    if "groups" in layout_patch:
                        layout["groups"].update(layout_patch["groups"])
                    if "windows" in layout_patch:
                        layout["windows"].update(layout_patch["windows"])
                    after_snap = {"groups": deepcopy(layout["groups"]), "windows": deepcopy(layout["windows"])}
                    layout_delta = {"id": lid, "before": before_snap, "after": after_snap}
            elif op == "forget":
                save = deepcopy(self._save(doc)) or clean_save({"grid": GRID})
                save["windows"].pop(wid, None)
                emptied = set()
                for group in save["groups"]:
                    if wid in group["members"]:
                        group["members"].remove(wid)
                        if not group["members"]:
                            emptied.add(group["id"])
                        if "subgroups" in group:
                            subgroups = group.pop("subgroups")
                            for sg in subgroups:
                                if wid in sg["members"]:
                                    sg["members"].remove(wid)
                            if any(sg["members"] for sg in subgroups):
                                group["subgroups"] = [sg for sg in subgroups if sg["members"]]
                for item in layouts:
                    item["windows"].pop(wid, None)
                    if item["include"] is not None:
                        item["include"] = [key for key in item["include"] if key != wid and key not in emptied]
                    item["links"]["windows"].pop(wid, None)

            if op in ("save", "forget"):
                entries, cursor = doc["entries"], doc["cursor"]
                if amend and cursor >= 0:
                    entries = list(entries)
                    entries[cursor] = dict(entries[cursor], save=save)
                    entries[cursor].pop("includes", None)
                    if include_delta is not None:   # only a save makes one; an amend is always a save
                        entries[cursor]["includes"] = include_delta
                else:
                    new_entry = {"t": int(time.time()), "label": label, "save": save}
                    if layout_delta is not None:
                        new_entry["layout"] = layout_delta
                    if include_delta is not None:
                        new_entry["includes"] = include_delta
                    entries = (entries[:cursor + 1] + [new_entry])[-HISTORY_LIMIT:]
                    cursor = len(entries) - 1
                doc.update(entries=entries, cursor=cursor, rev=doc["rev"] + 1)
            elif op == "layout":
                if "include" in patch:
                    layout["include"] = patch["include"]
                for key in ("groups", "windows", "switches"):
                    if key in patch:
                        layout[key].update(patch[key])
                if "viewport" in patch:
                    layout["viewport"] = patch["viewport"]
                for kind, values in patch.get("links", {}).items():
                    for key, value in values.items():
                        if value is None:
                            layout["links"][kind].pop(key, None)
                        else:
                            layout["links"][kind][key] = value
            elif op == "settings":
                settings.update(patch)
            elif op == "create":
                if len(layouts) >= 20:
                    raise Invalid("layout count")
                ids = {item["id"] for item in layouts}
                new_id = "l" + os.urandom(6).hex()
                while new_id in ids:
                    new_id = "l" + os.urandom(6).hex()
                item = deepcopy(layout)   # a plain copy of a subgroup View shows that subgroup too
                if subgroup is not None:
                    save = self._save(doc) or {"groups": []}
                    if not any(sg["id"] == subgroup for group in save["groups"] for sg in group.get("subgroups", ())):
                        raise Conflict()   # another tab removed it
                    include, item["subgroup"] = [], subgroup
                elif include is not None:
                    item.pop("subgroup", None)
                else:
                    include = layout["include"]
                    if include is None:
                        include = _top_level(self._save(doc), layout["windows"])[:INCLUDE_LIMIT]
                layouts.append(dict(item, id=new_id, name=name, include=list(include), hidden={}, viewport=None))
                settings["current"] = ack["id"] = new_id
            elif op == "rename":
                layout["name"] = name
            elif op == "delete":
                layouts.remove(layout)
                if settings["current"] == lid:
                    settings["current"] = "main"
            elif op == "select":
                settings["current"] = lid
            elif op == "reorder":
                by_id = {item["id"]: item for item in layouts}
                if set(order) != by_id.keys():
                    raise Conflict()   # another tab created or deleted a View
                doc["layouts"] = [by_id[i] for i in order]

            self._publish(doc)
            return self._state(full=False) if op in ("save", "forget") else ack

    def step(self, base_rev, offset):
        _revision(base_rev)
        with self.lock:
            self._expect(base_rev)
            hist = self.history
            target = hist["cursor"] + offset
            if hist["cursor"] >= 0 and 0 <= target < len(hist["entries"]):
                doc = dict(hist, cursor=target, rev=hist["rev"] + 1, layouts=deepcopy(hist["layouts"]))
                live_includes = _custom_includes(doc["layouts"])
                reconcile(self._save(hist), self._save(doc), doc["layouts"], doc["settings"]["current"], "restore", {}, history_step=True)
                index = hist["cursor"] if offset == -1 else target
                entry = hist["entries"][index]
                if offset in (-1, 1) and "includes" in entry:
                    crossed = _step_includes(entry["includes"], offset, live_includes, doc["layouts"], self._save(doc))
                    doc["entries"] = list(hist["entries"])   # published entries are immutable
                    doc["entries"][index] = dict(entry, includes=crossed)
                delta = entry.get("layout") if offset in (-1, 1) else None
                if delta:
                    target_layout = next((item for item in doc["layouts"] if item["id"] == delta["id"]), None)
                    if target_layout is not None:
                        snap = delta["before"] if offset == -1 else delta["after"]
                        for kind in ("groups", "windows"):
                            for key, pos in snap[kind].items():
                                if key in target_layout[kind]:
                                    target_layout[kind][key] = deepcopy(pos)
                self._publish(doc)
            return self._state()

    def _save_path(self, save_id):
        if not isinstance(save_id, str) or not SAVE_ID_RE.fullmatch(save_id):
            raise KeyError(save_id)
        return os.path.join(self.saves_dir, save_id + ".json")

    @staticmethod
    def _read_save(path, save_id):
        raw = load_json(path)
        version = raw["version"]
        if version == 2:
            save = clean_save(raw["save"])
        elif version == 1:
            save, _, _ = _legacy_parts(raw["arrangement"])
        else:
            raise Invalid("save version")
        return {"version": 2, "id": save_id, "name": _text(raw["name"], 80, "name"),
                "t": int(raw["t"]), "save": save}

    def saves(self):
        found = []
        with self.lock:
            for path in glob.glob(os.path.join(self.saves_dir, "s*.json")):
                try:
                    save = self._read_save(path, os.path.basename(path)[:-5])
                    found.append({"id": save["id"], "name": save["name"], "t": save["t"],
                                  "windows": len(save["save"]["windows"])})
                except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError):
                    print("unreadable save skipped: " + os.path.basename(path), file=sys.stderr)
        return sorted(found, key=lambda s: -s["t"])

    def add_save(self, name, save):
        name = _text(name, 80, "name")
        save = clean_save(save)
        with self.lock:
            save_id = "s%x%s" % (int(time.time()), os.urandom(3).hex())
            write_json(self._save_path(save_id), {"version": 2, "id": save_id, "name": name,
                                                  "t": int(time.time()), "save": save})
            return {"id": save_id}

    def get_save(self, save_id):
        with self.lock:
            try:
                return self._read_save(self._save_path(save_id), save_id)
            except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError):
                raise KeyError(save_id)

    def delete_save(self, save_id):
        with self.lock:
            try:
                os.remove(self._save_path(save_id))
            except OSError:
                raise KeyError(save_id)


# ---------------------------------------------------------------- server

def _demo_roadmap_dir():
    """Bundled synthetic roadmap sample (exported plugin copy first, else workshop path)."""
    for candidate in (
        os.path.join(HERE, "sample", "collection.roadmap"),
        os.path.join(HERE, "tools", "export", "roadmap_sample", "collection.roadmap"),
    ):
        if os.path.isdir(candidate):
            return candidate
    return None


def _cap_graph_warnings(warnings):
    """Keep the discovery-limit warning visible even when other sources flood the cap."""
    if folders.SCAN_LIMIT_WARNING in warnings:
        warnings = [folders.SCAN_LIMIT_WARNING] + [w for w in warnings if w != folders.SCAN_LIMIT_WARNING]
    return warnings[:20]


class Sources:
    """RepoPrompt CE and Minibrain Agent, each when its data is present, merged with a connected
    T3 Code app and the brains found in watched folders."""

    def __init__(self, app_support, folders_file, collections_file=None, t3_source=None, minibrain_agent_support=None):
        self.t3 = t3_source
        self.app_support = app_support
        self.minibrain_agent_support = minibrain_agent_support
        self.folders_file = folders_file
        self.collections_file = collections_file

    def _scan(self, listed):
        entries = tasks.read_registry(self.collections_file)[0] if self.collections_file else []
        return folders.scan(listed, (tasks._canonical_path(e["collection"]) for e in entries))

    def __call__(self, recent=False, known=()):
        return self.snapshot(recent=recent, known=known)[0]

    def has_minibrain_agent(self):
        return bool(self.minibrain_agent_support) and repoprompt.available(self.minibrain_agent_support)

    def _collect_products(self, recent, known, shown, saved_tabs):
        """One document of RepoPrompt CE and Minibrain Agent. One that cannot be read leaves only a
        warning beside the other; with nothing else to show, its error is raised."""
        present = [(product, base) for product, base, here in (
            (repoprompt.REPOPROMPT_CE, self.app_support, repoprompt.available(self.app_support)),
            (repoprompt.MINIBRAIN_AGENT, self.minibrain_agent_support, self.has_minibrain_agent())) if here]
        data = {"schema": 2, "generated": int(time.time()), "windows": [], "agents": [], "links": [],
                "hidden": {"archived": 0, "no_window": 0, "no_tab": 0, "missing": 0, "links": 0},
                "warnings": []}
        saved = {"sessions": [], "workspaces": [], "running": [], "complete": False}
        running, problem = {}, None
        for product, base in present:
            roots, tabs = {}, None if saved_tabs is None else {}
            try:
                doc = repoprompt.collect(base, recent=recent, known=known, brain_roots=roots, saved_tabs=tabs, product=product,
                                         other_bases=[b for b in (self.app_support, self.minibrain_agent_support) if b and b != base])
            except Exception as error:
                problem = error
                if len(present) > 1:
                    print("%s collection failed: %r" % (product.name, error), file=sys.stderr)
                    data["warnings"].append(product.name + " data is unreadable.")
                continue
            for key in ("windows", "agents", "links", "warnings"):
                data[key] += doc[key]
            for key, count in doc["hidden"].items():
                data["hidden"][key] += count
            running[product.host] = doc["app_running"]
            for root, window in roots.items():
                shown.setdefault(root, window)
            if tabs and tabs["complete"]:   # the links of an app whose tabs are not all known are not judged
                saved["complete"] = True
                for key in ("sessions", "workspaces", "running"):
                    saved[key] += tabs[key]
        if problem is not None and not running:
            raise problem
        if running:
            data.update(app_running=any(running.values()), apps_running=running)
            if saved_tabs is not None:
                saved_tabs.update(saved)
        return data, bool(present)

    def snapshot(self, recent=False, known=(), saved_tabs=None):
        """(graph document, [(brain, has its own cards), ...]). The second part holds paths
        and stays in the server."""
        shown = {}   # real brain path -> id of the window that shows it
        data, has_repoprompt = self._collect_products(recent, known, shown, saved_tabs)
        if self.t3 is not None:
            try:
                extra = self.t3.collect(brain_roots=shown)
                data["t3"] = self.t3.status()
            except Exception as error:   # one source must not take the others down; no detail that could hold a reply
                print("T3 Code collection failed: %s" % type(error).__name__, file=sys.stderr)
                extra = {"windows": [], "agents": [], "warnings": [t3code.UNREADABLE_WARNING]}
            for key in ("windows", "agents", "warnings"):
                data[key] = [*data[key], *extra[key]]
        listed, notes = folders.read_folders(self.folders_file)
        found = self._scan(listed)
        def identity(path):
            try:
                info = os.stat(path)
                return info.st_dev, info.st_ino
            except OSError:
                return path

        shown_ids = {identity(path) for path in shown}
        brains = []
        for brain in found.brains:
            own = brain.path not in shown and identity(brain.path) not in shown_ids   # a brain another source already shows is not drawn twice
            if own:
                window, agents = folders.cards(brain)
                data["windows"].append(window)
                data["agents"].extend(agents)
            brains.append((brain, own))
        data["warnings"] = _cap_graph_warnings(notes + found.notes + data["warnings"])
        data["watch"] = {"folders": len(listed), "choose": folders.can_choose(), "reveal": folders.can_reveal(),
                         "repoprompt": has_repoprompt}
        return data, brains

    def brains(self):
        """Discovery alone, for operations that only need collection IDs and paths."""
        return self._scan(folders.read_folders(self.folders_file)[0]).brains

    def watched(self):
        """The Watched folders panel's document: each folder with the brains found in it."""
        listed, notes = folders.read_folders(self.folders_file)
        found = self._scan(listed)
        by_path = {brain.path: brain for brain in found.brains}
        return {
            "folders": [{"path": path, "note": note,
                         "brains": [{"id": folders.window_id(by_path[b]), "name": by_path[b].name,
                                     "path": b, "version": by_path[b].version} for b in inside]}
                        for path, note, inside in found.folders],
            "notes": notes + found.notes, "choose": folders.can_choose(), "reveal": folders.can_reveal(),
        }

    def brain_path(self, window_id):
        """The folder of a discovered brain, by its window id; None for anything else."""
        found = self._scan(folders.read_folders(self.folders_file)[0])
        return next((brain.path for brain in found.brains if folders.window_id(brain) == window_id), None)


def _snapshot(collect, recent, known=(), saved_tabs=None):
    """(graph document, discovered brains) from any source; a plain source discovers none.
    Only a source with a snapshot method can fill `saved_tabs` (see repoprompt.collect)."""
    snapshot = getattr(collect, "snapshot", None)
    if snapshot is not None:
        if saved_tabs is not None:
            return snapshot(recent=recent, known=known, saved_tabs=saved_tabs)
        return snapshot(recent=recent, known=known)
    return collect(recent=recent, known=known), []


def all_entries(registered, brains):
    """Registered collections followed by those found in watched brains. A folder that is both
    is shown once, as registered."""
    if not brains:
        return registered
    # Registered identity and title win, but in the absence of host cards a watched
    # brain routes its records locally instead of to unrelated host sessions.
    owners = folders.collection_owners(brains)
    enriched = []
    for entry in registered:
        owner = owners.get(tasks._canonical_path(entry["collection"]))
        if owner:
            brain, own = owner
            entry = dict(entry, brain_path=brain.path)
            if own:
                entry.update(scope=folders.window_id(brain), lane=brain.name if brain.own else "", lane_link="")
        enriched.append(entry)
    registered = enriched
    return registered + folders.entries(
        brains, taken_ids={entry["id"] for entry in registered},
        taken_paths={tasks._canonical_path(entry["collection"]) for entry in registered})


def _workspace_open_link(agent):
    if not agent or not agent.get("ws") or agent.get("brain"):   # a folder card has no chat to open
        return None
    if agent.get("host") == t3code.HOST:
        link = agent.get("open_url")
        return link if isinstance(link, str) and t3code.THREAD_LINK.fullmatch(link) else None
    product = repoprompt.MINIBRAIN_AGENT if repoprompt.is_minibrain_agent_id(agent["ws"]) else repoprompt.REPOPROMPT_CE
    params = {"workspace_id": repoprompt.strip_product_prefix(agent["ws"], product)}
    if agent.get("tab"):
        params.update(tab_id=agent["tab"], session_id=repoprompt.strip_product_prefix(agent["id"], product))
    return product.scheme + "://workspace/open?" + urllib.parse.urlencode(params)


def _open_agents(agents):
    return [a for a in agents if not a.get("closed")]


def _roadmap_entry_summary(block):
    return {
        "id": block["id"],
        "title": block["title"],
        "lane": block["lane"],
        "owner_id": block["owner_id"],
        "open": block["open"],
        "attention": block["attention"],
        "lanes": block["lanes"],
    }


def roadmap_document(collections_file, collection_id, collect, known=()):
    """Full graph document for one registered or discovered collection id, enriched with live lane links."""
    try:
        graph_data, brains = _snapshot(collect, False, known)
    except Exception:
        graph_data, brains = {"agents": []}, []
    entries = all_entries(tasks.read_registry(collections_file)[0], brains)
    entry = next((e for e in entries if e["id"] == collection_id), None)
    if not entry:
        raise KeyError(collection_id)
    doc, node_routing = tasks.document_from_registry(entries, collection_id)
    agents = graph_data.get("agents", [])
    scope = entry.get("scope")

    def pool(within):   # a watched brain's lanes name its own cards only
        return [a for a in _open_agents(agents) if (a.get("ws") == within if within else not a.get("brain"))]

    open_agents = pool(scope)
    closed_agents = [a for a in agents if a.get("closed")]
    names = {n["lane"] for n in doc["nodes"] if n.get("lane")}
    for lane_val, _, owner_lane, _, _ in node_routing.values():
        if lane_val:
            names.add(lane_val)
        if owner_lane:
            names.add(owner_lane)
    if doc["lane"]:
        names.add(doc["lane"])
    own_link = "" if scope else entry["lane_link"]
    lanes = tasks.collection_lanes(names, doc["lane"], own_link, open_agents, exact_only=bool(scope))
    owner_sid = (
        tasks.resolve_lane_link(entry["lane_link"], open_agents)
        or (lanes.get(doc["lane"]) if doc["lane"] else None)
    )
    if doc["lane"] and owner_sid:
        lanes[doc["lane"]] = owner_sid
    # Resolve per-node lane-link overrides for both local and cross-collection nodes (never leaking raw URLs).
    def lane_sid(lane, link, n_agents, exact_only):   # `link` is the lane's own
        return tasks.resolve_lanes([lane], tasks.lane_pool(link, n_agents), exact_only).get(lane)

    by_id = {a["id"]: a for a in agents}
    away = tasks.collection_lanes([l for l, sid in lanes.items() if not sid], doc["lane"], own_link, closed_agents)
    node_agents, nobody = {}, {}
    for n in doc["nodes"]:
        n_lane, n_link, o_lane, o_link, n_scope = node_routing.get(
            n["id"], (n.get("lane", ""), "", doc["lane"], entry["lane_link"], scope))
        if n_scope:   # links name no card in a watched brain
            n_link = o_link = ""
        n_agents, exact = open_agents if n_scope == scope else pool(n_scope), bool(n_scope)
        n_owner_sid = tasks.resolve_lane_link(o_link, n_agents) or lane_sid(o_lane, o_link, n_agents, exact)
        if n_link:
            named = lane_sid(n_lane, n_link, n_agents, exact)
        elif not n.get("external"):
            named = lanes.get(n_lane)
        else:
            named = tasks.collection_lanes([n_lane], o_lane, o_link, n_agents, exact).get(n_lane)
        sid = (
            tasks.resolve_lane_link(n_link, n_agents)
            or named
            or (tasks.lane_owner(n_link, n_owner_sid, n_agents) if not n_scope or not n_lane else None)
        )
        if sid:
            node_agents[n["id"]] = sid
            continue
        # The page goes by the lane's name for a node without an entry. Where that would open another app
        # than the node's link names, the entry says that nobody has it.
        lane = n.get("lane") or ("" if n.get("external") else doc["lane"])
        beside = by_id.get(lanes.get(lane) or away.get(lane))
        if beside and not (tasks.lane_pool(n_link, [beside]) if n_link else
                           tasks.collection_lanes([lane], o_lane, o_link, [beside]).get(lane)):
            nobody[n["id"]] = None
    doc["lanes"] = lanes
    doc["node_agents"] = {**node_agents, **nobody}
    if graph_data.get("demo"):
        doc["open"] = {}
        doc["node_open"] = {}
    else:
        links = {}
        for lane, sid in lanes.items():
            agent = by_id.get(sid or away.get(lane))
            href = _workspace_open_link(agent)
            if href:
                links[lane] = {"href": href, "open": bool(sid)}
        node_open = {}
        for nid, sid in node_agents.items():
            agent = by_id.get(sid)
            href = _workspace_open_link(agent)
            if href:
                node_open[nid] = {"href": href, "open": not agent.get("closed"), "name": agent.get("name", "")}
        doc["open"] = links
        doc["node_open"] = {**node_open, **nobody}
    return doc


def _journeys_enabled(state_dir):
    """Whether the optional Journeys module is configured in state_dir and importable."""
    if not state_dir:
        return False
    base = os.path.realpath(os.path.expanduser(state_dir))
    if not os.path.isfile(os.path.join(base, "journeys.json")):
        return False
    try:
        import journeys
    except ImportError:
        return False
    return callable(getattr(journeys, "mount", None))


def _stale_routes(data, entries, link_refs, saved):
    """The page's stale-route groups, or [] whenever the apps' saved tabs cannot be trusted. Links of an
    app that is not running are not judged.

    Links are checked against every saved tab (not only the agents shown, which Recent and
    quiet tabs thin out), so a hidden but open session is never called stale."""
    if (data.get("demo") or not data.get("app_running") or not saved
            or not saved.get("complete") or not saved.get("sessions")):
        return []
    # Lane links name RepoPrompt CE and Minibrain Agent sessions, so a T3 Code thread is never offered as the replacement.
    sessions = [a for a in data.get("agents", []) if not a.get("brain") and a.get("host") != t3code.HOST]
    known = [*saved["sessions"], *({"id": a["id"], "ws": a.get("ws"), "tab": a.get("tab")} for a in sessions),
             *({"id": "", "ws": ws, "tab": ""} for ws in saved.get("workspaces", ()))]
    open_sessions = [a for a in sessions if not a.get("closed") and a.get("ws") and a.get("tab")]
    return tasks.stale_lane_links(entries, link_refs, known, open_sessions,
                                  allowed_schemes=saved.get("running", tasks.ALLOWED_LINK_SCHEMES))


def _mark_closed_owners(data, entries, link_refs):
    """Adds `closed_agent` to items no open agent has, where a lane-link names one closed session.

    The page shows those items on that session's faded box. `agent` stays None, so nothing can be
    sent there. As in routing, an item's own link or lane comes before its collection's; a lane
    name alone never picks a closed session."""
    sessions = [a for a in data.get("agents", []) if not a.get("brain") and a.get("host") != t3code.HOST]
    if not any(a.get("closed") for a in sessions):
        return
    own_links = {(ref["source"], ref["id"]): ref["lane_link"] for ref in link_refs}
    by_id = {entry["id"]: entry for entry in entries}
    for block in data.get("collections", []):
        entry = by_id.get(block["id"])
        if not entry or entry.get("scope"):
            continue
        default = tasks.closed_lane_session(entry["lane_link"], sessions)
        items = []
        for item in block["items"]:   # cached: copied, never changed
            owner = None
            if not item["agent"]:
                link = own_links.get((block["id"], item["id"]))
                if link:
                    owner = tasks.closed_lane_session(link, sessions)
                elif item["lane"].lower() == block["lane"].lower():   # no lane of its own, or the same one
                    owner = default
            items.append({**item, "closed_agent": owner} if owner else item)
        block["items"] = items


def _prune_route_items(data):
    """Acknowledged FYIs leave the map, and with them their stale-route listings."""
    routes = data.get("stale_routes")
    if not routes:
        return
    shown = {(block["id"], it["id"]) for block in data.get("collections", []) for it in block["items"]}
    kept = []
    for route in routes:
        items = [it for it in route["items"] if (it["source"], it["id"]) in shown]
        if items or route["collections"]:
            kept.append({**route, "items": items})
    if kept:
        data["stale_routes"] = kept
    else:
        del data["stale_routes"]


def graph_document(collect, recent, known=(), collections_file=None, *, registry=None, entries_out=None,
                   include_journey=False, warning_scope=None, stale_routes=False):
    """The source's graph document plus registered and discovered collections and warnings.
    With stale_routes (the page), also lane-links that name no saved tab (`stale_routes`)
    and the closed sessions that unassigned items name (`closed_agent`)."""
    saved = {} if stale_routes else None
    data, brains = _snapshot(collect, recent, known, saved_tabs=saved)
    app_version = data.get("appVersion") if data.get("demo") else read_version_file(os.path.join(HERE, "VERSION"))
    if app_version:
        data["appVersion"] = app_version
    target = parse_version(app_version) if app_version else None
    for window in data["windows"]:
        for brain in window.get("minibrain", []):
            version = brain["version"]
            if version is None:
                brain["status"] = "unknown"
            elif target is None:
                brain["status"] = "known"
            else:
                brain["status"] = "outdated" if parse_version(version) < target else "current"
    col_notes, entries = [], []
    if registry is not None or collections_file:
        try:
            entries, reg_notes = registry if registry is not None else tasks.read_registry(collections_file)
        except Exception as error:
            print("collections registry failed: %r" % error, file=sys.stderr)
            entries, reg_notes = [], ["Collections registry is unreadable."]
        col_notes.extend(reg_notes)
    entries = all_entries(entries, brains)
    if entries_out is not None:
        entries_out.extend(entries)
    if entries:
        link_refs = [] if stale_routes else None
        blocks, load_notes = tasks.load_collections(entries, _open_agents(data.get("agents", [])),
                                                    include_journey=include_journey,
                                                    warning_ids=warning_scope(entries) if warning_scope else None,
                                                    link_refs=link_refs)
        col_notes.extend(load_notes)
        if blocks:
            data["collections"] = blocks
        routes = _stale_routes(data, entries, link_refs, saved) if stale_routes else []
        if routes:
            data["stale_routes"] = routes
        if stale_routes:
            _mark_closed_owners(data, entries, link_refs)
    data["warnings"] = _cap_graph_warnings(col_notes + data["warnings"])
    return data


def _saved_recent_setting(state_dir):
    """Read-only lookup of the current layout's recent switch; returns (bool, from_state)."""
    if not state_dir:
        return SWITCH_DEFAULTS["recent"], False
    v2 = os.path.join(state_dir, "state.v2.json")
    if os.path.isfile(v2):
        try:
            doc = _load_v2(load_json(v2))
            cur = doc["settings"].get("current", "main")
            lay = next((x for x in doc["layouts"] if x["id"] == cur), doc["layouts"][0])
            return bool(lay["switches"].get("recent", SWITCH_DEFAULTS["recent"])), True
        except Exception:
            return SWITCH_DEFAULTS["recent"], False
    legacy = os.path.join(state_dir, "history.json")
    if os.path.isfile(legacy):
        try:
            doc = _migrate(load_json(legacy))
            return bool(doc["layouts"][0]["switches"].get("recent", SWITCH_DEFAULTS["recent"])), True
        except Exception:
            return SWITCH_DEFAULTS["recent"], False
    return SWITCH_DEFAULTS["recent"], False


def format_collection_routes(data, alt_data=None, active_recent=True, from_state=False):
    """Plain-text routing summary per registered or discovered collection (no paths or transcripts)."""
    cols = data.get("collections") or []
    warnings = list(data.get("warnings") or [])
    if alt_data:
        for w in alt_data.get("warnings") or []:
            if w not in warnings:
                warnings.append(w)
    by_id = {a["id"]: (a.get("name") or a["id"]) for a in data.get("agents", []) if a.get("id")}
    alt_by_id = {a["id"]: (a.get("name") or a["id"]) for a in (alt_data or {}).get("agents", []) if a.get("id")}
    alt_cols = {c["id"]: c for c in ((alt_data or {}).get("collections") or []) if c.get("id")}
    brain_names = {w["id"]: w.get("name") or w["id"] for w in data.get("windows", []) if w.get("brain")}
    card_brains = {a["id"]: brain_names.get(a.get("ws")) for a in data.get("agents", []) if a.get("brain")}

    def dest_label(key, names):
        if key == "__top__":
            return "top-bar Attention"
        if key == "__unattached__":
            return "unattached"
        if card_brains.get(key):   # a folder card has no session id worth printing
            return "%s (brain %s)" % (names.get(key, key), card_brains[key])
        return "%s (%s)" % (names.get(key, key), key)

    def summarize(col, names):
        is_ack = col.get("role") == "acknowledgment"
        items = col.get("items") or []
        if not items:
            default_key = col.get("owner_id") or ("__top__" if is_ack else "__unattached__")
            return ("empty", default_key), "empty; default target -> %s" % dest_label(default_key, names)
        counts = {}
        for it in items:
            sid = it.get("agent")
            key = sid if sid else ("__top__" if is_ack or it.get("tier") in ("now", "later", "coming") else "__unattached__")
            counts[key] = counts.get(key, 0) + 1
        ordered = sorted(
            counts.items(),
            key=lambda kv: (-kv[1], kv[0] in ("__top__", "__unattached__"), dest_label(kv[0], names).lower()),
        )
        sig = tuple((k, n) for k, n in ordered)
        text = ", ".join("%d -> %s" % (n, dest_label(k, names)) for k, n in ordered)
        return sig, text

    cur_tag = ("recent shown" if active_recent else "recent hidden") + (", current" if from_state else ", default")
    alt_tag = "recent hidden" if active_recent else "recent shown"

    lines = []
    if not cols and not warnings:
        lines.append("No collections registered or found in watched folders.")
    for col in cols:
        is_ack = col.get("role") == "acknowledgment"
        kind = "acknowledgment" if is_ack else ("roadmap" if col.get("has_graph") else "tasks")
        unit = "pending" if is_ack else "open"
        items = col.get("items") or []
        header = "%s (%s, %d %s" % (col["id"], kind, len(items), unit)
        if items and not is_ack:
            labels = {"now": "Now", "later": "Backlog", "coming": "Coming"}
            counts = dict.fromkeys([*labels.values(), "Team"], 0)
            for item in items:
                counts[labels.get(item.get("tier"), "Team")] += 1
            header += ": " + ", ".join("%d %s" % (count, label) for label, count in counts.items() if count)
        header += "): "
        cur_sig, cur_text = summarize(col, by_id)
        alt_col = alt_cols.get(col.get("id")) if alt_data is not None else None
        if alt_col is not None:
            alt_sig, alt_text = summarize(alt_col, alt_by_id)
            if cur_sig != alt_sig:
                lines.append(
                    header + "[%s] %s | [%s] %s" % (cur_tag, cur_text, alt_tag, alt_text)
                )
                continue
        lines.append(header + cur_text)
    if cols:
        lines.append("Note: routes show target assignment (cards can still be hidden by a layout or filter).")
    for w in warnings:
        lines.append("warning: %s" % w)
    return "\n".join(lines)


def stock_names(web_dir=WEB_DIR):
    """(name, short_name) of the stock installable app, from its manifest."""
    try:
        manifest = load_json(os.path.join(web_dir, "app.webmanifest"))
        return manifest["name"], manifest["short_name"]
    except (OSError, ValueError, KeyError, TypeError):
        return "minibrain", "minibrain"


CONTENT_TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
                 ".js": "text/javascript; charset=utf-8", ".webmanifest": "application/manifest+json",
                 ".png": "image/png", ".svg": "image/svg+xml"}
STATIC_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]*\.(?:html|css|js|webmanifest|png|svg)$")
RESPONSE_HEADERS = (
    ("Cache-Control", "no-store"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "no-referrer"),
    ("X-Agents-Map", SERVER_VERSION),
    ("Content-Security-Policy",
     "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; "
     "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
)


ACK_HASH = re.compile(r"[0-9a-f]{64}")
ROUTE_DIGEST = re.compile(r"^[0-9a-f]{16}$")
IMAGE_HASH = re.compile(r"^[0-9a-f]{12}$")
QUESTION_REF = re.compile(r"[0-9a-f]{64}")
TASK_IMAGE_SLOTS = frozenset({"prev", "a", "b", "c", "d"})


def task_entry(entries, source):
    return next((entry for entry in entries if entry["id"] == source and not tasks._is_ack_entry(entry)), None)


def require_current_task(entries, task):
    entry = task_entry(entries, task["source"])
    if entry is None or tasks.current_task_hash(
            entry["collection"], task["id"], entry_id=entry["id"]) != task["hash"]:
        raise StaleTask("task changed")


def ack_items(data):
    items, undo = data.get("items"), data.get("undo", False)
    if not isinstance(items, list) or not 1 <= len(items) <= 500 or not isinstance(undo, bool):
        raise Invalid("ack request")
    changes = {}
    for item in items:
        if not isinstance(item, dict):
            raise Invalid("ack item")
        source, item_id, digest = (item.get(k) for k in ("source", "id", "hash"))
        if not all(isinstance(s, str) and s.strip() and "/" not in s for s in (source, item_id)):
            raise Invalid("ack item key")
        changes[source + "/" + item_id] = _id(digest, ACK_HASH, "ack hash")
    return changes, undo


class AckStore:
    def __init__(self, state_dir, memory_only):
        self.dir = state_dir
        self.path = None if memory_only else os.path.join(state_dir, "acks.json")
        self.lock = threading.Lock()
        self.memory = {}

    def snapshot(self, *, strict_version=False):
        if self.path is None:
            return self.memory
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return {}
        with os.fdopen(fd, encoding="utf-8") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                raise OSError("not a regular acknowledgment store")
            try:
                doc = json.load(handle)
            except (ValueError, RecursionError) as error:
                raise OSError("invalid acknowledgment store") from error
        if (not isinstance(doc, dict) or doc.get("version") != 1 or not isinstance(doc.get("acks"), dict)
                or (strict_version and type(doc["version"]) is not int)):
            raise OSError("invalid acknowledgment store")
        return doc["acks"]

    def update(self, changes, undo, entries):
        """`entries` returns the registered and discovered collection entries, read only when needed."""
        with self.lock:
            acks = dict(self.snapshot())
            now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            for key, digest in changes.items():
                if not undo:
                    acks[key] = {"hash": digest, "acked_at": now}
                elif ack_hash(acks, key) == digest:
                    del acks[key]
            if acks:
                sources = {key.partition("/")[0] for key in acks}
                entries = [e for e in entries() if e["id"] in sources and tasks._is_ack_entry(e)]
                blocks, _ = tasks.load_collections(entries, [])
                open_ids = {b["id"]: {it["id"] for it in b["items"]} for b in blocks
                            if b.get("role") == "acknowledgment" and not b.get("incomplete")}
                for key in list(acks):
                    source, _, item_id = key.partition("/")
                    if source in open_ids and item_id not in open_ids[source]:
                        del acks[key]
            if self.path is None:
                self.memory = acks
                return
            fd, tmp = tempfile.mkstemp(prefix=".acks-", dir=self.dir)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump({"version": 1, "acks": acks}, handle, separators=(",", ":"))
                os.replace(tmp, self.path)
            finally:
                try:
                    os.unlink(tmp)
                except FileNotFoundError:
                    pass


def ack_hash(acks, key):
    entry = acks.get(key)
    return entry.get("hash") if isinstance(entry, dict) else None


def filter_acks(data, acks):
    """Drop acknowledged items. Blocks may be shared with the collections cache: replace, never change them."""
    cols = data.get("collections", [])
    for i, block in enumerate(cols):
        if block.get("role") != "acknowledgment":
            continue
        items = [it for it in block["items"] if not it.get("content_hash") or
                 it["content_hash"] != ack_hash(acks, block["id"] + "/" + it["id"])]
        lanes = {}
        for it in items:
            if it["agent"]:
                slot = lanes.setdefault(it["agent"], {"lane": it["lane"], "open": 0, "attention": 0,
                                                       "now": 0, "later": 0, "coming": 0})
                slot["open"] += 1
                slot["attention"] += bool(it["attention"])
                if it.get("tier") in ("now", "later", "coming"):
                    slot[it["tier"]] += 1
        counts = {tier: sum(it.get("tier") == tier for it in items) for tier in ("now", "later", "coming")}
        cols[i] = {**block, "items": items, "open": len(items), "lanes": lanes, **counts,
                   "attention": sum(bool(it["attention"]) for it in items)}


MAX_REPLIES_BYTES = 256 * 1024
REPLY_FIELDS = ("kind", "choice", "summary")
REPLIED_AT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")


def reply_change(data):
    _fields(data, ("source", "id", "hash", "undo", "if_kind", *REPLY_FIELDS), "reply request")
    source = _id(data.get("source"), tasks.SLUG, "reply source")
    item_id = _id(data.get("id"), tasks.SLUG, "reply item")
    digest = _id(data.get("hash"), ACK_HASH, "reply hash")
    undo = _bool(data.get("undo", False), "reply undo")
    if undo and any(field in data for field in REPLY_FIELDS):
        raise Invalid("reply undo")
    change = {"source": source, "id": item_id, "hash": digest, "undo": undo}
    if "if_kind" in data:
        if not undo or data["if_kind"] != "ask":
            raise Invalid("reply undo")
        change["if_kind"] = "ask"
    if not undo:
        kind = _choice(data.get("kind"), ("choice", "ask", "none", "reply"), "reply kind")
        choices = ("A", "B", "C", "D") if kind == "choice" else ("",)
        choice = _choice(data.get("choice", ""), choices, "reply choice")
        summary = data.get("summary")
        if not isinstance(summary, str) or not 1 <= len(summary) <= 160 or not summary.isprintable():
            raise Invalid("reply summary")
        summary = tasks._clean_text(tasks._redact_host_paths(summary), 160)
        if not summary:
            raise Invalid("reply summary")
        change.update(kind=kind, choice=choice, summary=summary)
    return change


class ReplyStore:
    def __init__(self, state_dir, memory_only):
        self.dir = state_dir
        self.path = None if memory_only else os.path.join(state_dir, "replies.json")
        self.lock = threading.Lock()
        self.memory = {}

    def snapshot(self):
        if self.path is None:
            return self.memory
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return {}
        with os.fdopen(fd, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise OSError("not a regular reply store")
            if info.st_size > MAX_REPLIES_BYTES:
                raise OSError("reply store too large")
            raw = handle.read(MAX_REPLIES_BYTES + 1)
            if len(raw) > MAX_REPLIES_BYTES:
                raise OSError("reply store too large")
            try:
                doc = json.loads(raw.decode("utf-8"))
                if (not isinstance(doc, dict) or type(doc.get("version")) is not int or doc["version"] != 1
                        or not isinstance(doc.get("replies"), dict)):
                    raise ValueError
                replies = {}
                for key, entry in doc["replies"].items():
                    source, _, item_id = key.partition("/")
                    _fields(entry, ("hash", "replied_at", *REPLY_FIELDS), "stored reply",
                            required=("hash", "replied_at", *REPLY_FIELDS))
                    stamp = _id(entry["replied_at"], REPLIED_AT, "reply time")
                    change = reply_change({"source": source, "id": item_id,
                                           **{field: entry[field] for field in ("hash", *REPLY_FIELDS)}})
                    replies[key] = {"replied_at": stamp, **{field: change[field] for field in ("hash", *REPLY_FIELDS)}}
                return replies
            except (ValueError, RecursionError) as error:
                raise OSError("invalid reply store") from error

    def update(self, change, entries):
        """Record or undo a reply and prune closed items in readable collections."""
        with self.lock:
            if not change["undo"] and self.path is not None:
                require_current_task(entries(), change)
            replies = dict(self.snapshot())
            key = change["source"] + "/" + change["id"]
            previous = replies.get(key, {})
            same_revision = previous.get("hash") == change["hash"]
            if not change["undo"]:
                if same_revision and change["kind"] == "ask" and previous["kind"] != "ask":
                    raise StaleTask("task changed")
                now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                replies[key] = {"replied_at": now, **{field: change[field] for field in ("hash", *REPLY_FIELDS)}}
            elif same_revision and change.get("if_kind", previous.get("kind")) == previous.get("kind"):
                del replies[key]
            if replies:
                sources = {key.partition("/")[0] for key in replies}
                known = [entry for entry in entries() if entry["id"] in sources]
                ack_sources = {entry["id"] for entry in known if tasks._is_ack_entry(entry)}
                blocks, _ = tasks.load_collections([entry for entry in known if entry["id"] not in ack_sources], [])
                open_ids = {block["id"]: {item["id"] for item in block["items"]} for block in blocks
                            if not block.get("incomplete")}
                for key in list(replies):
                    source, _, item_id = key.partition("/")
                    if source in ack_sources or (source in open_ids and item_id not in open_ids[source]):
                        del replies[key]
            payload = json.dumps({"version": 1, "replies": replies}, separators=(",", ":")).encode("ascii")
            if len(payload) > MAX_REPLIES_BYTES:
                raise OSError("reply store too large")
            if self.path is None:
                self.memory = replies
                return
            fd, tmp = tempfile.mkstemp(prefix=".replies-", dir=self.dir)
            try:
                with os.fdopen(fd, "wb") as handle:
                    os.fchmod(handle.fileno(), 0o600)
                    handle.write(payload)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp, self.path)
            finally:
                try:
                    os.unlink(tmp)
                except FileNotFoundError:
                    pass


def attach_replies(data, replies):
    """Attach matching replies without modifying cached blocks or items."""
    if not replies or "collections" not in data:
        return
    cols = list(data["collections"])
    for index, block in enumerate(cols):
        if block.get("role") == "acknowledgment":
            continue
        items = list(block["items"])
        changed = False
        for offset, item in enumerate(items):
            reply = replies.get(block["id"] + "/" + item["id"])
            if reply and reply["hash"] == item.get("content_hash"):
                items[offset] = {**item, "reply": {field: reply[field] for field in ("replied_at", *REPLY_FIELDS)}}
                changed = True
        if changed:
            cols[index] = {**block, "items": items}
    data["collections"] = cols


def etag_matches(header, etag):
    """Whether an If-None-Match header names this entity tag (weak tags compare equal)."""
    for tag in (header or "").split(","):
        tag = tag.strip()
        if tag == "*" or (tag[2:] if tag.startswith("W/") else tag) == etag:
            return True
    return False


class MapServer(ThreadingHTTPServer):
    daemon_threads = True
    # A page load asks for all its files at once. The default backlog of 5 dropped one
    # request in about 25 loads, which left the page blank.
    request_queue_size = 128

    def __init__(self, port, collect, store, web_dir=WEB_DIR, collections_file=None, *,
                 demo_mode=False, direct_send=None):
        self.collect = collect
        self.store = store
        self.send_token = secrets.token_hex(24)
        self.custom_send = direct_send is not None
        self.demo_mode = demo_mode or collect is demo.collect
        self.direct_send = None if self.demo_mode else (
            direct_send if self.custom_send else repoprompt.direct_send)
        self.screenshot_key = secrets.token_bytes(32)
        self.screenshot_locks = WeakValueDictionary()
        self.screenshot_locks_guard = threading.Lock()
        self.screenshot_sweep_at = 0
        self.acks = AckStore(store.dir, self.demo_mode)
        self.replies = ReplyStore(store.dir, self.demo_mode)
        self.collections_file = collections_file if collections_file is not None else os.path.join(store.dir, "collections.json")
        self.sources = collect if isinstance(collect, Sources) and not self.demo_mode else None   # watched folders
        self.t3 = self.sources.t3 if self.sources else None
        # the only files ever served: names found in the page folder at start
        self.static = {name: os.path.join(web_dir, name) for name in os.listdir(web_dir) if STATIC_NAME_RE.match(name)}
        if "index.html" not in self.static:
            raise SystemExit("page files not found in " + web_dir)
        # an optional brand profile, read once: restart the app to apply a change
        self.brand = branding.load(store.dir)
        self.brand_status = self.brand.describe(*stock_names(web_dir))
        self.journeys = None
        if os.path.isfile(os.path.join(store.dir, "journeys.json")):
            try:
                import journeys
            except ImportError:
                pass  # optional module
            else:
                mount = getattr(journeys, "mount", None)
                if callable(mount):
                    self.journeys = mount(self)
        super().__init__(("127.0.0.1", port), Handler)  # loopback only


    def screenshot_lock(self, name):
        with self.screenshot_locks_guard:
            return self.screenshot_locks.setdefault(name, threading.Lock())

    def service_actions(self):
        # serve_forever calls this even when idle.
        now = time.monotonic()
        if now >= self.screenshot_sweep_at:
            self.screenshot_sweep_at = now + 60
            try:
                send_screenshots.expire(self.store.dir, self.screenshot_lock)
            except OSError:
                pass  # never log screenshot filesystem paths
        if self.t3 is not None:
            self.t3.maintain(self.server_address[1])

    def rpce_can_send(self):
        return self.direct_send is not None and (
            self.custom_send or repoprompt.find_direct_send_cli() is not None)

    def minibrain_agent_can_send(self):
        return (self.direct_send is not None and (self.sources is None or self.sources.has_minibrain_agent())
                and (self.custom_send or repoprompt.find_direct_send_cli(repoprompt.MINIBRAIN_AGENT) is not None))

    def t3_can_send(self):
        return self.t3 is not None and self.t3.can_send()

    def can_send(self):
        return self.rpce_can_send() or self.minibrain_agent_can_send() or self.t3_can_send()

    def is_t3_send(self, payload):
        """Whether a send request is for a T3 Code thread, or asks about a send made to one."""
        if self.t3 is None:
            return False
        if payload["op"] == "receipt":
            return self.t3.owns_epoch(payload.get("app_epoch"))
        target = payload.get("target")
        return isinstance(target, dict) and t3code.is_session_id(target.get("session_id"))

    def entries(self):
        """Registered and discovered collection entries, for work that needs no agents."""
        try:
            brains = [(brain, False) for brain in self.sources.brains()] if self.sources else []
        except Exception:
            brains = []
        return all_entries(tasks.read_registry(self.collections_file)[0], brains)


class Handler(BaseHTTPRequestHandler):
    server_version = "agents-map/" + SERVER_VERSION
    protocol_version = "HTTP/1.1"  # the browser reuses a few connections instead of opening one per file
    timeout = 30  # browsers open spare connections and leave them idle; do not keep a thread for each

    def log_message(self, format, *args):  # quiet: only problems are printed
        pass

    def reply(self, code, body=b"", content_type="application/json; charset=utf-8", headers=()):
        self.send_response(code)
        for name, value in {**dict(RESPONSE_HEADERS), **dict(headers)}.items():
            self.send_header(name, value)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if code >= 400:  # the request's body may be unread: do not reuse the connection
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def reply_json(self, code, data):
        self.reply(code, json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))

    def refused(self, api, mutating):
        """HTTP status for a request this server must not answer, or 0. Only this page,
        on this machine, may use the server: checks the address asked for (DNS rebinding)
        and where the request comes from (other pages)."""
        port = self.server.server_address[1]
        hosts = ("127.0.0.1:%d" % port, "localhost:%d" % port)
        if self.headers.get("Host") not in hosts:
            return 403
        origin = self.headers.get("Origin")
        if origin is not None and origin not in tuple("http://" + host for host in hosts):
            return 403
        if api and self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none"):
            return 403
        if mutating:
            if origin is None:
                return 403
            if (self.headers.get("Content-Type") or "").split(";")[0].strip().lower() != "application/json":
                return 415
        return 0

    def body(self, *, strict=False, screenshot_submit=False):
        try:
            length = int(self.headers.get("Content-Length") or "")
        except ValueError:
            raise Invalid("length")
        if length < 0:
            raise Invalid("length")
        if length > MAX_BODY + (send_screenshots.BASE64_LIMIT if screenshot_submit else 0):
            self.close_connection = True  # unread bytes must not become a new request
            if screenshot_submit:
                raise send_screenshots.InvalidScreenshot('Send request is too large (screenshots: at most 8 MiB).')
            raise OverflowError()
        def unique_fields(pairs):
            result = dict(pairs)
            if len(result) != len(pairs):
                raise ValueError("duplicate fields")
            return result

        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"),
                              object_pairs_hook=unique_fields if strict else None)
        except (ValueError, RecursionError):
            raise Invalid("json")
        if not isinstance(data, dict):
            raise Invalid("body")
        return data

    def route(self):
        url = urllib.parse.urlsplit(self.path)
        path, method = url.path, "GET" if self.command == "HEAD" else self.command
        api = path.startswith("/api/") or path.startswith(branding.ICON_ROUTE)
        status = self.refused(api, method != "GET")
        if status:
            if method == "POST" and path in ("/api/send", "/api/journeys/send"):
                self.close_connection = True  # the guarded body was not read
            return self.reply_json(status, {"error": "refused"})
        store = self.server.store
        try:
            if self.server.journeys and self.server.journeys.handles(path):
                return self.server.journeys.route(self, method, url)
            send_ops = {"/api/send/resolve": "resolve", "/api/send": "submit", "/api/send/receipt": "receipt"}
            if method == "POST" and path in send_ops:
                return self.send_message(send_ops[path])
            if method == "POST" and path.startswith("/api/folders/"):
                return self.folders_change(path[len("/api/folders/"):])
            if path == "/t3" or path.startswith("/api/t3/"):
                return self.t3_route(method, path, url.query)
            if method == "POST" and path == "/api/routes/repair":
                return self.repair_route()
            if method == "POST" and path == "/api/replies":
                change = reply_change(self.body(strict=True))
                try:
                    self.server.replies.update(change, self.server.entries)
                except OSError as error:
                    print("reply write failed: %r" % error, file=sys.stderr)
                    return self.reply_json(500, {"error": "could not save replies"})
                return self.reply_json(200, {"ok": True})
            data = None if method == "GET" else self.body()  # always read: the connection is reused
            if method == "GET" and path == "/":
                if self.server.journeys:
                    return self.server.journeys.shell(self)
                return self.static_file("index.html", inject_send_token=True)
            if method == "GET" and (path in ("/roadmap", "/roadmap/") or path.startswith("/roadmap/")):
                return self.static_file("roadmap.html")
            if method == "GET" and path.startswith(branding.ICON_ROUTE):
                return self.brand_icon(path[len(branding.ICON_ROUTE):])
            if method == "GET" and path.startswith("/static/"):
                return self.static_file(path[len("/static/"):])
            if method == "GET" and path == "/api/brand":
                return self.reply_json(200, self.server.brand_status)
            if method == "GET" and path.startswith("/api/task-image/"):
                return self.task_image(path[len("/api/task-image/"):], url.query)
            if method == "GET" and path == "/api/graph":
                return self.graph(urllib.parse.parse_qs(url.query).get("recent") == ["1"])
            if method == "GET" and path == "/api/folders" and self.server.sources:
                if not self.page_token(require_origin=False):
                    return self.reply_json(403, {"error": "refused"})
                return self.reply_json(200, self.server.sources.watched())
            if method == "GET" and path == "/api/roadmaps":
                return self.roadmaps_list()
            if method == "GET" and path.startswith("/api/roadmap/"):
                return self.roadmap_one(urllib.parse.unquote(path[len("/api/roadmap/"):]))
            if method == "GET" and path == "/api/arrangement":
                return self.reply_json(200, store.current())
            if method == "PUT" and path == "/api/arrangement":
                return self.reply_json(200, store.put(data))
            if method == "POST" and path == "/api/ack":
                changes, undo = ack_items(data)
                try:
                    self.server.acks.update(changes, undo, self.server.entries)
                except OSError as error:
                    print("acknowledgment write failed: %r" % error, file=sys.stderr)
                    return self.reply_json(500, {"error": "could not save acknowledgments"})
                return self.reply_json(200, {"ok": True, "count": len(changes)})
            if method == "POST" and path in ("/api/undo", "/api/redo"):
                return self.reply_json(200, store.step(data.get("base_rev"), -1 if path == "/api/undo" else 1))
            if method == "GET" and path == "/api/saves":
                return self.reply_json(200, store.saves())
            if method == "POST" and path == "/api/saves":
                return self.reply_json(200, store.add_save(data.get("name"), data.get("save")))
            if path.startswith("/api/saves/"):
                save_id = path[len("/api/saves/"):]
                if method == "GET":
                    return self.reply_json(200, store.get_save(save_id))
                if method == "DELETE":
                    store.delete_save(save_id)
                    return self.reply_json(200, {})
            return self.reply_json(404, {"error": "not found"})
        except StaleTask:
            return self.reply_json(409, {"error": "task changed", "code": "task_stale"})
        except Conflict:
            return self.reply_json(409, store.current())
        except Invalid as error:
            return self.reply_json(400, {"error": "invalid: %s" % error})
        except send_screenshots.InvalidScreenshot as error:
            return self.reply_json(400, {"error": str(error)})
        except OverflowError:
            return self.reply_json(413, {"error": "too large"})
        except KeyError:
            return self.reply_json(404, {"error": "not found"})
        except ConnectionError:
            return None  # the browser went away mid-reply
        except OSError as error:  # the text holds a path: terminal only
            print("disk error: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"error": "could not read or write the layout files"})

    def page_token(self, require_origin=True):
        """Whether the request carries this page's token: for actions beyond the layout files."""
        tokens = self.headers.get_all("X-Agents-Map-Token", [])
        origins = self.headers.get_all("Origin", [])
        return ((origins == ["http://" + self.headers["Host"]] or (not require_origin and not origins))
                and len(tokens) == 1
                and hmac.compare_digest(tokens[0].encode("latin-1"), self.server.send_token.encode("ascii")))

    def folders_change(self, op):
        """Change the watched folders, or reveal a discovered brain. Replies with the panel's document."""
        sources = self.server.sources
        if not self.page_token():
            return self.reply_json(403, {"error": "refused"})
        if sources is None or op not in ("add", "remove", "rescan", "choose", "reveal"):
            return self.reply_json(404, {"error": "not found"})
        data = self.body(strict=True)
        wanted = {"add": ("path",), "remove": ("path",), "reveal": ("id",)}.get(op, ())
        _fields(data, wanted, op + " request", wanted)
        window_id = _id(data["id"], ID_RE, "id") if op == "reveal" else None
        try:
            if op == "add":
                folders.add_folder(sources.folders_file, data["path"])
            elif op == "remove":
                folders.remove_folder(sources.folders_file, data["path"])
            elif op == "rescan":
                folders.forget()
            elif op == "choose":
                picked = folders.choose_folder()
                if picked is None:
                    return self.reply_json(200, {"cancelled": True})
                folders.add_folder(sources.folders_file, picked)
            else:
                brain = sources.brain_path(window_id)
                if brain is None:   # only a brain found under a watched folder can be revealed
                    return self.reply_json(404, {"error": "not found"})
                folders.reveal(brain)
                return self.reply_json(200, {"ok": True})
        except ValueError as error:   # the reasons are fixed texts without paths
            return self.reply_json(400, {"error": str(error)})
        return self.reply_json(200, sources.watched())

    def t3_route(self, method, path, query):
        """Connect, disconnect and status of the T3 Code source. Replies hold fixed words and
        flags; only the approval address carries anything of a sign-in in progress."""
        t3 = self.server.t3
        if t3 is None:
            if method != "GET":
                self.close_connection = True   # the body was not read
            return self.reply_json(404, {"error": "not found"})
        if method == "GET" and path == "/api/t3/status":
            return self.reply_json(200, t3.status())
        if path == "/t3" and self.command == "GET":   # a HEAD must not use up the one-time code
            try:
                fields = urllib.parse.parse_qs(query, keep_blank_values=True, max_num_fields=20)
            except ValueError:
                fields = {}
            t3.finish_fallback_callback(fields)
            # The page shows the outcome from its status. A redirect keeps the code out of the history.
            return self.reply(303, b'<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/">'
                                   b'<title>T3 Code</title><p><a href="/">Back to the map</a></p>',
                              "text/html; charset=utf-8", headers=(("Location", "/"),))
        if method == "POST" and path in ("/api/t3/question/read", "/api/t3/question/respond"):
            return self.t3_question(path.rsplit("/", 1)[1])
        port = self.server.server_address[1]
        actions = {"/api/t3/connect": lambda: t3.connect(port),
                   "/api/t3/connect/fallback": lambda: t3.start_fallback_connect(port),
                   "/api/t3/connect/cancel": t3.cancel_fallback_connect,
                   "/api/t3/disconnect": t3.disconnect}
        if method != "POST" or path not in actions:
            if method != "GET":
                self.close_connection = True
            return self.reply_json(404, {"error": "not found"})
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        _fields(self.body(strict=True), (), "T3 Code request")
        return self.reply_json(200, {**actions[path](), "t3": t3.status()})

    def t3_question(self, op):
        """Read or answer one question of a T3 Code thread. Its text goes only to the page that opened it."""
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        data = self.body(strict=True)
        fields = ("ref",) if op == "read" else ("ref", "revision", "answers")
        _fields(data, fields, "question request", fields)
        for field in fields[:2]:
            _id(data[field], QUESTION_REF, field)
        try:
            result = (self.server.t3.read_question(data["ref"]) if op == "read" else
                      self.server.t3.respond_question(data["ref"], data["revision"], data["answers"]))
        except Exception as error:   # its text could hold a question or an answer
            print("T3 Code question failed: %s" % type(error).__name__, file=sys.stderr)
            result = {"status": "error", "error": "unavailable" if op == "read" else "uncertain"}
        return self.reply_json(200, result)

    def repair_route(self):
        """Point the chosen registered collections' lane-link at one open session the user picked.

        The link is built here from the live session, never taken from the page. Every
        collection must still carry the link the page saw, and that link must still be
        stale, or nothing changes (409)."""
        if not self.page_token():
            return self.reply_json(403, {"error": "refused"})
        if self.server.demo_mode or not self.server.collections_file:
            return self.reply_json(400, {"error": "repair unavailable"})
        data = self.body(strict=True)
        fields = ("collections", "expected_digest", "target_agent_id")
        _fields(data, fields, "repair request", fields)
        ids = data["collections"]
        if (not isinstance(ids, list) or not 0 < len(ids) <= tasks.MAX_COLLECTIONS
                or len(set(map(str, ids))) != len(ids)):
            raise Invalid("collections")
        for cid in ids:
            _id(cid, tasks.SLUG, "collection")
        digest = _id(data["expected_digest"], ROUTE_DIGEST, "expected_digest")
        target = _id(data["target_agent_id"], ID_RE, "target_agent_id")

        def live_link(registered):   # runs under the registry lock, so waiting for it cannot age the answer
            saved = {}
            # As in graph(): errors can disclose file paths; log them only to the terminal.
            try:
                snapshot, brains = _snapshot(self.server.collect, True, self.server.store.known_windows(), saved_tabs=saved)
            except ValueError as error:
                print("collection failed: %r" % error, file=sys.stderr)
                raise RouteRefused(503, "app data is being written; try again") from None
            except Exception as error:
                print("collection failed: %r" % error, file=sys.stderr)
                raise RouteRefused(503, "app data unreadable") from None
            if snapshot.get("demo"):
                raise RouteRefused(400, "repair unavailable")
            sessions = [a for a in _open_agents(snapshot.get("agents", [])) if not a.get("brain")]
            agent = next((a for a in sessions if a["id"] == target), None)
            link = _workspace_open_link(agent) if agent and agent.get("tab") else None
            if not link or tasks.resolve_lane_link(link, sessions) != target:
                raise RouteRefused(400, "session not open")
            # Nothing is stale in a watched brain, or while any saved tabs are unreadable.
            routes = _stale_routes(snapshot, all_entries(registered, brains), [], saved)
            stale = {c["id"] for route in routes for c in route["collections"]}
            return link if stale.issuperset(ids) else None

        try:
            updated = _repair_registry(self.server.collections_file, ids, digest, live_link)
        except RouteRefused as refused:
            return self.reply_json(refused.status, {"error": str(refused)})
        except ValueError as error:   # fixed texts without paths
            return self.reply_json(400, {"error": str(error)})
        if updated is None:
            return self.reply_json(409, {"error": "link changed", "code": "route_stale"})
        return self.reply_json(200, {"updated": updated, "target_id": target})

    def send_message(self, op):
        if not self.page_token():
            self.close_connection = True
            return self.reply_json(403, {"error": "refused"})
        ready = {repoprompt.REPOPROMPT_CE.host: self.server.rpce_can_send(),
                 repoprompt.MINIBRAIN_AGENT.host: self.server.minibrain_agent_can_send()}
        if self.server.demo_mode or not (any(ready.values()) or self.server.t3):
            self.close_connection = True
            return self.reply_json(400, {"error": "direct send unavailable"})
        data = self.body(strict=True, screenshot_submit=(op == "submit"))
        if data.keys() & {"version", "op"}:
            raise Invalid("send fields")
        if not self.server.is_t3_send({**data, "op": op}) and not ready[self.send_product({**data, "op": op}).host]:
            # T3 Code answers for its own targets
            return self.reply_json(400, {"error": "direct send unavailable"})
        if "allow_resume" in data:
            if op != "submit" or type(data["allow_resume"]) is not bool:
                raise Invalid("send fields")
            if not self.server.is_t3_send({**data, "op": op}):   # RepoPrompt has no stopped threads
                del data["allow_resume"]
        # Decode and check everything before the PNG is saved or the CLI is called.
        png = self.read_screenshot(data) if op == "submit" else None
        if "task" in data:
            if op != "submit":
                raise Invalid("send fields")
            task = data.pop("task")
            fields = ("source", "id", "hash")
            _fields(task, fields, "task", required=fields)
            for field, pattern in (("source", tasks.SLUG), ("id", tasks.SLUG), ("hash", ACK_HASH)):
                _id(task[field], pattern, "task " + field)
            require_current_task(self.server.entries(), task)
        if png is not None:
            return self.reply_json(200, self.deliver_screenshot(data, png))
        if op == "receipt":
            self.check_send_payload({**data, "version": 1, "op": op})
            name = self.screenshot_name(data["app_epoch"], data["request_id"])
            with self.server.screenshot_lock(name):
                result = self.deliver_message(op, data)
                # A failed lookup is not a refusal of the original submit.
                if (self.definitive_refusal(result) and result.get("reason", {}).get("code") not in
                        {"app_unavailable", "receipt_unavailable", "epoch_mismatch", "in_progress"}):
                    self.remove_screenshot(name)
        else:
            result = self.deliver_message(op, data)
        return self.reply_json(200, result)

    @staticmethod
    def read_screenshot(data):
        return send_screenshots.decode(data.pop("screenshot")) if "screenshot" in data else None

    @staticmethod
    def definitive_refusal(result):
        return (result.get("accepted") is False and not result.get("persisted") and not result.get("dispatched")
                and result.get("reason", {}).get("acceptance_unknown") is False)

    def screenshot_name(self, epoch, request_id):
        # Unpredictable to the client, stable for a submit replay / receipt on this server.
        key = self.server.screenshot_key
        identity = (epoch.lower() + ":" + request_id.lower()).encode("utf-8")
        return hmac.digest(key, identity, "sha256").hex()[:32] + ".png"

    def remove_screenshot(self, name):
        try:
            with send_screenshots.directory(self.server.store.dir) as fd:
                send_screenshots.remove(fd, name)
        except OSError:
            pass  # periodic expiry remains a fallback

    def screenshot_message(self, text, name="0" * 32 + ".png"):
        # The placeholder has the same byte length as a real name for preflight.
        if not isinstance(text, str):
            raise Invalid("send text")
        path = os.path.join(self.server.store.dir, send_screenshots.DIRECTORY, name)
        message = (text + "\n\nPasted screenshot (local PNG, expires in 7 days). "
                   "If permitted, view just this file read-only with your image viewer. "
                   "If you can't open it, say so:\n" + path)
        try:
            if len(message.encode("utf-8")) <= 8192:
                return message
        except UnicodeError:
            pass
        raise send_screenshots.InvalidScreenshot('Invalid or too long message (8192 bytes including context and screenshot reference).')

    def deliver_screenshot(self, data, png):
        target, request_id = data.get("target"), data.get("request_id")
        epoch = target.get("app_epoch") if isinstance(target, dict) else None
        text = data.get("text", "")
        # Validate the shape before deriving a name. The real text is validated again below.
        self.check_send_payload({**data, "text": "screenshot", "version": 1, "op": "submit"})
        name = self.screenshot_name(epoch, request_id)
        state = self.server.store.dir
        data = {**data, "text": self.screenshot_message(text, name)}
        self.check_send_payload({**data, "version": 1, "op": "submit"})
        with self.server.screenshot_lock(name):
            try:
                with send_screenshots.directory(state, create=True) as fd:
                    created = send_screenshots.save(fd, name, png)
            except OSError:
                raise send_screenshots.InvalidScreenshot('Could not save the pasted screenshot.') from None
            result = self.deliver_message("submit", data)
            # A refused replay need not describe the original delivery. Cleanup
            # is best effort, and must not change the result after handoff.
            if created and self.definitive_refusal(result):
                self.remove_screenshot(name)
            return result

    @staticmethod
    def send_product(payload):
        try:
            return repoprompt.send_product(payload)
        except ValueError:
            raise Invalid("send payload") from None

    def check_send_payload(self, payload):
        try:
            if self.server.is_t3_send(payload):
                t3code.check_direct_send(payload)
            else:
                repoprompt.encode_direct_send(repoprompt.strip_send(payload, repoprompt.send_product(payload)))
        except ValueError:
            raise Invalid("send payload") from None

    def deliver_message(self, op, data):
        payload = {**data, "version": 1, "op": op}
        self.check_send_payload(payload)
        if self.server.is_t3_send(payload):
            try:
                response = self.server.t3.direct_send(payload)
            except Exception as error:   # its text could hold a reply
                print("T3 Code direct send failed: %s" % type(error).__name__, file=sys.stderr)
                response = t3code.direct_send_error(payload)
            return t3code.sanitize_direct_send(payload, response)
        product = self.send_product(payload)   # its own CLI gets its own ids, and never the other product's
        payload = repoprompt.strip_send(payload, product)
        try:
            response = self.server.direct_send(payload, **({"product": product} if product.id_prefix else {}))
        except Exception:
            print("%s direct send failed" % product.name, file=sys.stderr)
            response = repoprompt.direct_send_error(payload)
        return repoprompt.prefix_send(repoprompt.sanitize_direct_send(payload, response), product)

    def static_file(self, name, *, inject_send_token=False, transform=None, headers=()):
        path = self.server.static.get(name)
        if not path:
            return self.reply_json(404, {"error": "not found"})
        with open(path, "rb") as handle:
            body = self.server.brand.render(name, handle.read())
        if inject_send_token:
            meta = '<meta name="agents-map-token" content="%s">' % self.server.send_token
            body = body.replace(b"</head>", meta.encode("ascii") + b"</head>", 1)
        if transform:
            body = transform(body)
        self.reply(200, body, CONTENT_TYPES[os.path.splitext(name)[1]], headers)

    def brand_icon(self, name):
        """The active brand profile's icon, from the snapshot taken at start."""
        body = self.server.brand.icons.get(name)
        if not body:
            return self.reply_json(404, {"error": "not found"})
        return self.reply(200, body, "image/png", headers=(
            ("Cross-Origin-Resource-Policy", "same-origin"),
            ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox"),
        ))

    def page_policy(self, *, frame_directive):
        policy = dict(RESPONSE_HEADERS)["Content-Security-Policy"]
        return (("Content-Security-Policy", policy.replace("frame-ancestors 'none'", frame_directive)),)

    def task_image(self, route, query):
        parts = [urllib.parse.unquote(part) for part in route.split("/")]
        params = urllib.parse.parse_qs(query, keep_blank_values=True)
        versions = params.get("v", [])
        status = 404
        slot = "main" if len(parts) == 2 else (parts[2] if len(parts) == 3 and parts[2] in TASK_IMAGE_SLOTS else None)
        if (not self.server.demo_mode and slot is not None
                and all(tasks.SLUG.fullmatch(part) for part in parts[:2])
                and set(params) == {"v"} and len(versions) == 1 and IMAGE_HASH.fullmatch(versions[0])):
            source, item_id = parts[:2]
            entry = task_entry(self.server.entries(), source)
            image = tasks.task_image_result(entry["collection"], item_id, slot=slot) if entry else None
            if image:
                payload, mime, digest = image
                if digest == versions[0]:
                    return self.reply(200, payload, mime, headers=(
                        ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox"),
                        ("Cache-Control", "private, max-age=60"),
                    ))
                status = 409
        return self.reply(status, content_type="text/plain; charset=utf-8",
                          headers=(("Cache-Control", "no-store"),))

    def graph(self, recent):
        # Errors can disclose file paths; log them only to the terminal.
        try:
            data = graph_document(self.server.collect, recent,
                                  known=self.server.store.known_windows(),
                                  collections_file=self.server.collections_file,
                                  include_journey=bool(self.server.journeys),
                                  stale_routes=not self.server.demo_mode)
        except ValueError as error:
            print("collection failed: %r" % error, file=sys.stderr)
            return self.reply_json(503, {"error": "app data is being written; try again"})
        except Exception as error:  # the server must outlive any unreadable app state
            print("collection failed: %r" % error, file=sys.stderr)
            return self.reply_json(503, {"error": "app data unreadable"})
        try:
            filter_acks(data, self.server.acks.snapshot())
        except OSError as error:
            print("acknowledgment read failed: %r" % error, file=sys.stderr)
            data["warnings"] = _cap_graph_warnings(["Acknowledgments are unreadable."] + data["warnings"])
        _prune_route_items(data)
        try:
            attach_replies(data, self.server.replies.snapshot())
        except OSError as error:
            print("reply read failed: %r" % error, file=sys.stderr)
            data["warnings"] = _cap_graph_warnings(["Replies are unreadable."] + data["warnings"])
        live = not self.server.demo_mode and not data.get("demo")
        data["send_hosts"] = {"repoprompt": bool(live and self.server.rpce_can_send()),
                              "minibrain-agent": bool(live and self.server.minibrain_agent_can_send()),
                              "t3code": bool(live and self.server.t3_can_send())}
        data["can_send"] = any(data["send_hosts"].values())
        if self.server.journeys:
            data["journeys"] = True
        # The tag covers everything but the snapshot time, so Live polls of an unchanged
        # map get an empty 304 (with the new time in X-Generated).
        generated = data.pop("generated", None)
        body = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        etag = '"%s"' % hashlib.blake2b(body, digest_size=16).hexdigest()
        stamp = json.dumps(generated).encode("ascii")
        headers = (("ETag", etag), ("X-Generated", stamp.decode("ascii")))
        if etag_matches(self.headers.get("If-None-Match"), etag):
            self.send_response(304)
            for name, value in (*RESPONSE_HEADERS, *headers):
                self.send_header(name, value)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return None
        body = b'{"generated":' + stamp + (b"}" if body == b"{}" else b"," + body[1:])
        return self.reply(200, body, headers=headers)

    def roadmaps_list(self):
        if not self.server.collections_file:
            return self.reply_json(200, {"roadmaps": [], "collections": 0, "warnings": []})
        try:
            entries, warnings = tasks.read_registry(self.server.collections_file)
        except Exception as error:
            print("collections registry failed: %r" % error, file=sys.stderr)
            entries, warnings = [], ["Collections registry is unreadable."]
        try:
            data, brains = _snapshot(self.server.collect, False, self.server.store.known_windows())
        except Exception:
            data, brains = {}, []
        agents = data.get("agents", [])
        entries = all_entries(entries, brains)
        if not entries:
            return self.reply_json(200, {"roadmaps": [], "collections": 0, "warnings": warnings[:20]})
        blocks, notes = tasks.load_collections(entries, _open_agents(agents))
        summaries = [_roadmap_entry_summary(b) for b in blocks if b["has_graph"]]
        return self.reply_json(200, {"roadmaps": summaries, "collections": len(entries), "warnings": (warnings + notes)[:20]})

    def roadmap_one(self, roadmap_id):
        if not self.server.collections_file or not tasks.SLUG.match(roadmap_id):
            return self.reply_json(404, {"error": "not found"})
        try:
            doc = roadmap_document(self.server.collections_file, roadmap_id, self.server.collect,
                                   known=self.server.store.known_windows())
        except KeyError:
            return self.reply_json(404, {"error": "not found"})
        except Exception as error:
            print("roadmap failed: %r" % error, file=sys.stderr)
            return self.reply_json(500, {"error": "roadmap unavailable"})
        return self.reply_json(200, doc)

    do_GET = do_HEAD = do_PUT = do_POST = do_DELETE = route


def map_server_version(port):
    """Return the X-Agents-Map header value from 127.0.0.1:<port>, or None."""
    request = urllib.request.Request("http://127.0.0.1:%d/" % port, method="HEAD")
    try:
        with urllib.request.urlopen(request, timeout=2) as response:
            return response.headers.get("X-Agents-Map")
    except OSError:
        return None


def map_server_running(port):
    """True when the port is already held by a current-version map server."""
    return map_server_version(port) == SERVER_VERSION


def _launchctl_not_loaded(result):
    text = ((result.stderr or "") + " " + (result.stdout or "")).lower()
    return result.returncode in (3, 113) or any(
        hint in text for hint in ("could not find service", "no such process", "not loaded")
    )


def _run_launchctl(argv):
    return subprocess.run(argv, capture_output=True, text=True, check=False)


def _app_folders(app_support, minibrain_agent_support, must_exist=False):
    """The data folders of RepoPrompt CE and Minibrain Agent: those the user named, else the apps' own.
    Either app can be missing; with `must_exist`, only a folder the user named is an error then."""
    found = []
    for name, named, default in (("RepoPrompt CE", app_support, repoprompt.APP_SUPPORT),
                                 ("Minibrain Agent", minibrain_agent_support, repoprompt.MINIBRAIN_AGENT.app_support)):
        folder = os.path.abspath(os.path.expanduser(named or default))
        if must_exist and named and not os.path.isdir(folder):
            raise SystemExit("%s data folder not found: %s" % (name, folder))
        found.append(folder)
    return tuple(found)


def login_item_plist(
    port=DEFAULT_PORT,
    state_dir=None,
    app_support=None,
    collections_file=None,
    script_path=None,
    python_path=None,
    label=LOGIN_ITEM_LABEL,
    t3_home=None,
    minibrain_agent_support=None,
):
    """Build the launchd plist dict for starting minibrain app at login."""
    py = sys.executable if python_path is None else python_path
    if not py or not os.path.isabs(py):
        raise SystemExit("cannot determine absolute Python path")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise SystemExit("--port must be between 1 and 65535")
    script = os.path.abspath(os.path.expanduser(script_path or __file__))
    effective_state = os.path.abspath(os.path.expanduser(state_dir or STATE_DIR))
    log_path = os.path.join(effective_state, "server.log")
    argv = [py, "-B", script, "--no-open"]
    if port != DEFAULT_PORT:
        argv += ["--port", str(port)]
    if state_dir:
        argv += ["--state-dir", effective_state]
    if app_support:
        argv += ["--app-support", os.path.abspath(os.path.expanduser(app_support))]
    if minibrain_agent_support:
        argv += ["--minibrain-agent-support", os.path.abspath(os.path.expanduser(minibrain_agent_support))]
    if collections_file:
        argv += ["--collections", os.path.abspath(os.path.expanduser(collections_file))]
    if t3_home:
        argv += ["--t3-home", os.path.abspath(os.path.expanduser(t3_home))]
    return {
        "Label": label,
        "ProgramArguments": argv,
        "RunAtLoad": True,
        "KeepAlive": False,
        "StandardOutPath": log_path,
        "StandardErrorPath": log_path,
    }


def _login_item_cleanup_commands(domain_target, plist_path):
    return (
        "launchctl bootout " + domain_target,
        "rm -f " + shlex.quote(plist_path),
    )


def _write_plist(plist_path, payload):
    data = plistlib.dumps(payload, fmt=plistlib.FMT_XML)
    parent = os.path.dirname(plist_path)
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".minibrain-plist-", dir=parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp, plist_path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def login_item_on(
    port=DEFAULT_PORT,
    state_dir=None,
    app_support=None,
    collections_file=None,
    launch_agents_dir=None,
    label=LOGIN_ITEM_LABEL,
    runner=None,
    running_check=None,
    wait_seconds=10.0,
    poll_interval=0.2,
    uid=None,
    script_path=None,
    python_path=None,
    platform=None,
    t3_home=None,
    minibrain_agent_support=None,
):
    """Install (or replace) the macOS login item and wait for it to answer."""
    if (platform or sys.platform) != "darwin":
        raise SystemExit("--login-item is only supported on macOS")
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise SystemExit("--port must be between 1 and 65535")
    launch_agents_dir = LAUNCH_AGENTS_DIR if launch_agents_dir is None else launch_agents_dir
    runner = _run_launchctl if runner is None else runner
    use_default_check = running_check is None
    running_check = map_server_running if use_default_check else running_check
    effective_state = _check_state_dir(state_dir or STATE_DIR, forbidden=(
        *_app_folders(app_support, minibrain_agent_support, must_exist=True), HERE))
    payload = login_item_plist(
        port=port,
        state_dir=state_dir,
        app_support=app_support,
        collections_file=collections_file,
        script_path=script_path,
        python_path=python_path,
        label=label,
        t3_home=t3_home,
        minibrain_agent_support=minibrain_agent_support,
    )
    uid = os.getuid() if uid is None else uid
    domain = "gui/%d" % uid
    domain_target = "%s/%s" % (domain, label)
    plist_path = os.path.join(os.path.abspath(os.path.expanduser(launch_agents_dir)), label + ".plist")
    url = "http://127.0.0.1:%d/" % port

    def _fail_if_port_busy():
        if use_default_check:
            ver = map_server_version(port)
            if ver is not None and ver != SERVER_VERSION:
                raise SystemExit(
                    "An older Agents Map (version %s) is running at %s. Stop it first, then rerun --login-item on."
                    % (ver, url)
                )
            if ver == SERVER_VERSION:
                raise SystemExit(
                    "A map is already running at %s. Stop it first (--login-item off or Ctrl-C), then rerun --login-item on."
                    % url
                )
        elif running_check(port):
            raise SystemExit(
                "A map is already running at %s. Stop it first (--login-item off or Ctrl-C), then rerun --login-item on."
                % url
            )

    if not os.path.lexists(plist_path):
        _fail_if_port_busy()
    bootout = runner(["launchctl", "bootout", domain_target])
    if bootout.returncode != 0 and not _launchctl_not_loaded(bootout):
        detail = (bootout.stderr or bootout.stdout or "").strip() or ("exit %d" % bootout.returncode)
        raise SystemExit("Could not stop existing login item: " + detail)
    if bootout.returncode == 0:
        deadline = time.monotonic() + min(2.0, wait_seconds)
        still_up = (lambda: map_server_version(port) is not None) if use_default_check else (lambda: running_check(port))
        while still_up() and time.monotonic() < deadline:
            time.sleep(poll_interval)
    _fail_if_port_busy()

    os.makedirs(effective_state, exist_ok=True)
    _write_plist(plist_path, payload)
    boot = runner(["launchctl", "bootstrap", domain, plist_path])
    if boot.returncode != 0:
        try:
            os.unlink(plist_path)
        except OSError:
            pass
        detail = (boot.stderr or boot.stdout or "").strip() or ("exit %d" % boot.returncode)
        raise SystemExit("Could not load login item: " + detail)

    deadline = time.monotonic() + wait_seconds
    answered = running_check(port)
    while not answered and time.monotonic() < deadline:
        time.sleep(poll_interval)
        answered = running_check(port)
    if not answered:
        runner(["launchctl", "bootout", domain_target])
        try:
            os.unlink(plist_path)
        except OSError:
            pass
        raise SystemExit(
            "minibrain app did not answer at %s within %ds; login item removed. Log: %s"
            % (url, int(round(wait_seconds)), payload["StandardOutPath"])
        )

    cmd_bootout, cmd_rm = _login_item_cleanup_commands(domain_target, plist_path)
    print("minibrain app starts at login: %s" % url)
    print("Plist: %s" % plist_path)
    print("Log: %s" % payload["StandardOutPath"])
    print("Cleanup if the app folder is deleted:")
    print("  %s" % cmd_bootout)
    print("  %s" % cmd_rm)
    return plist_path


def login_item_off(
    launch_agents_dir=None,
    label=LOGIN_ITEM_LABEL,
    runner=None,
    uid=None,
    platform=None,
):
    """Stop and remove the macOS login item; succeeds if nothing was installed."""
    if (platform or sys.platform) != "darwin":
        raise SystemExit("--login-item is only supported on macOS")
    launch_agents_dir = LAUNCH_AGENTS_DIR if launch_agents_dir is None else launch_agents_dir
    runner = _run_launchctl if runner is None else runner
    uid = os.getuid() if uid is None else uid
    domain_target = "gui/%d/%s" % (uid, label)
    plist_path = os.path.join(os.path.abspath(os.path.expanduser(launch_agents_dir)), label + ".plist")

    bootout = runner(["launchctl", "bootout", domain_target])
    unloaded = bootout.returncode == 0
    if bootout.returncode != 0 and not _launchctl_not_loaded(bootout):
        detail = (bootout.stderr or bootout.stdout or "").strip() or ("exit %d" % bootout.returncode)
        raise SystemExit("Could not stop login item: " + detail)

    removed = False
    if os.path.lexists(plist_path):
        try:
            os.unlink(plist_path)
            removed = True
        except OSError as error:
            raise SystemExit("Could not remove plist %s: %s" % (plist_path, error)) from None

    if unloaded or removed:
        print("Login item stopped and removed (plist: %s)." % plist_path)
    else:
        print("No login item installed (%s)." % plist_path)
    return unloaded or removed


def _brain_directory(path):
    brain = os.path.realpath(os.path.expanduser(path))
    if not os.path.isdir(brain):
        raise SystemExit("--brain must be an existing directory")
    return brain


def _registration_slug(value):
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")


def _registry_destination(entry, agents):
    if entry["lane_link"]:
        return tasks.resolve_lane_link(entry["lane_link"], agents)
    return tasks.resolve_lanes([entry["lane"]], agents, exact_only=tasks._is_ack_entry(entry)).get(entry["lane"])


def _replace_registry(path, raw):
    replace_json(path, raw, tasks.MAX_REGISTRY_BYTES, prefix=".collections-",
                 too_large="Collections registry would be too large.")


def _repair_registry(path, ids, digest, live_link):
    """Set `lane-link` on exactly these registry entries, all or none, under the registry lock.

    `live_link(entries)` returns the new link, or None when any of these entries is not stale now.
    Returns the updated ids, or None when that happens, or when any entry is gone or no longer
    carries the link whose digest the page saw. Raises ValueError (fixed texts) for an unusable
    registry, and whatever `live_link` raises."""
    registry_path = os.path.abspath(os.path.expanduser(path))
    with locked_path(registry_path) as real:
        try:
            with open(real, "rb") as handle:
                payload = handle.read(tasks.MAX_REGISTRY_BYTES + 1)
        except FileNotFoundError:
            return None
        if len(payload) > tasks.MAX_REGISTRY_BYTES:
            raise ValueError("Collections registry is too large.")
        try:
            raw = json.loads(payload.decode("utf-8"))
        except (ValueError, RecursionError):
            raise ValueError("Collections registry is unreadable.") from None
        entries, warnings = tasks.read_registry_result(registry_path, missing_ok=False, raw=raw)
        raw_entries = raw if isinstance(raw, list) else raw.get("collections") if isinstance(raw, dict) else None
        if entries is None or warnings or not isinstance(raw_entries, list) or len(raw_entries) != len(entries):
            raise ValueError("Collections registry contains invalid entries.")
        index = {entry["id"]: i for i, entry in enumerate(entries)}
        if any(cid not in index or tasks.lane_link_digest(entries[index[cid]]["lane_link"]) != digest for cid in ids):
            return None
        link = live_link(entries)
        if link is None:
            return None
        for cid in ids:
            raw_entries[index[cid]]["lane-link"] = link
        _replace_registry(real, raw)
    return list(ids)


def _merge_registration(path, collection, cid, title, lane, link, target_sid, agents, *, explicit_id, explicit_title, local=False):
    """Merge only an exact match or a new entry, under a stable sidecar lock."""
    # Keep the caller's registry pathname for relative collection paths; use the
    # physical file for the lock and atomic replacement, even through an alias.
    registry_path = os.path.abspath(os.path.expanduser(path))
    with locked_path(registry_path) as path:
        try:
            with open(path, "rb") as handle:
                payload = handle.read(tasks.MAX_REGISTRY_BYTES + 1)
            if len(payload) > tasks.MAX_REGISTRY_BYTES:
                raise Invalid("Collections registry is too large.")
            raw = json.loads(payload.decode("utf-8"))
        except FileNotFoundError:
            raw = {"version": 1, "collections": []}
        entries, warnings = tasks.read_registry_result(registry_path, missing_ok=True, raw=raw)
        if entries is None or warnings:
            raise Invalid("; ".join(warnings))
        if isinstance(raw, list):
            raw_entries = raw
        elif (isinstance(raw, dict) and type(raw.get("version")) is int
              and raw["version"] == 1 and isinstance(raw.get("collections"), list)):
            raw_entries = raw["collections"]
        else:
            raise Invalid("Collections registry ignored: bad header.")
        if len(raw_entries) != len(entries):
            raise Invalid("Collections registry contains invalid entries.")
        match = next((i for i, e in enumerate(entries)
                      if os.path.realpath(e["collection"]) == collection), None)
        if match is not None:
            existing = entries[match]
            if os.path.islink(existing["collection"]):
                raise Invalid("Existing collection registration points to a symlink; refusing to modify it.")
            if explicit_id and existing["id"] != cid:
                raise Invalid("Collection path already registered under a different id.")
            cid = existing["id"]
            if ((lane is not None and lane != existing["lane"])
                    or (explicit_title and title != existing["title"])
                    or (link is not None and existing["lane_link"] and link != existing["lane_link"])):
                raise Invalid("Existing collection registration conflicts with requested fields.")
            if not local and _registry_destination(existing, agents) != target_sid:
                raise Invalid("Existing collection destination is different or unresolved; refusing to retarget.")
            if link is not None and not existing["lane_link"]:
                raw_entries[match]["lane-link"] = link
                _replace_registry(path, raw)
                existing = dict(existing, lane_link=link)
                entries[match] = existing
                return "updated", existing, entries
            return "already registered", existing, entries
        if not tasks.SLUG.fullmatch(cid) or cid in tasks.RESERVED_IDS:
            raise Invalid("Invalid collection id; pass --id with a unique slug.")
        if any(e["id"] == cid for e in entries):
            raise Invalid("Collection id already registered for a different path.")
        if len(entries) >= tasks.MAX_COLLECTIONS:
            raise Invalid("Collections registry is full.")
        entry = {"id": cid, "collection": collection, "title": title}
        if lane is not None:
            entry["lane"] = lane
        if link is not None:
            entry["lane-link"] = link
        raw_entries.append(entry)
        _replace_registry(path, raw)
        normalized = dict(id=cid, collection=collection, title=title, lane=lane or "", lane_link=link or "")
        return "registered", normalized, entries + [normalized]


def register_collection(args, collect):
    brain = _brain_directory(args.brain)
    collection = os.path.abspath(os.path.expanduser(args.register))
    if os.path.islink(collection) or not os.path.isdir(collection):
        raise SystemExit("--register must be an existing non-symlink directory")
    collection = os.path.realpath(collection)
    name = os.path.basename(collection)
    owned, _, cut = folders.inspect_collections(brain, all_collections=True)
    if cut:
        raise SystemExit("Could not inspect all collections in --brain; registration not changed.")
    if collection not in owned:
        raise SystemExit("--register must be a collection.<name> directory inside --brain or a non-brain folder directly inside it")
    suffix = name[len("collection."):]
    brain_name = os.path.basename(brain)
    is_ack = name == tasks.ACK_COLLECTION_FOLDER
    cid = args.id if args.id is not None else "%s-%s" % (
        _registration_slug(brain_name), "acknowledgments" if is_ack else _registration_slug(suffix))
    if args.id is not None and (not tasks.SLUG.fullmatch(cid) or cid in tasks.RESERVED_IDS):
        raise SystemExit("Invalid --id; use a unique slug other than default.")
    title = tasks._clean_text(args.title if args.title is not None else
                             "%s %s" % (brain_name.replace("-", " ").replace("_", " ").title(),
                                        "FYIs" if is_ack else suffix), 80)
    if not title:
        raise SystemExit("--title must not be empty")
    lane = args.lane.strip() if args.lane is not None else None
    link = args.lane_link.strip() if args.lane_link is not None else None
    if (lane is not None and tasks._clean_text(lane, 80) != lane
            or link is not None and tasks._clean_text(link, 512) != link):
        raise SystemExit("Invalid or overlong --lane or --lane-link.")
    if (lane is not None and not lane) or (link is not None and not link):
        raise SystemExit("Provide a non-empty --lane or --lane-link.")
    exact_only = tasks._is_ack_entry({"id": cid, "collection": collection})

    def resolve(agents):
        if link is not None:
            return tasks.resolve_lane_link(link, agents)
        return tasks.resolve_lanes([lane], agents, exact_only=exact_only).get(lane)

    try:
        active_recent, _ = _saved_recent_setting(args.state_dir)
        snapshot, brains = _snapshot(collect, active_recent)
        if any(found.path == brain and own for found, own in brains):
            if name in folders.AUTO_COLLECTIONS:
                raise Invalid("This collection is discovered in a watched folder and routes to folder cards; no registration is needed. Use --check-collections --brain to verify its route.")
            if lane is not None or link is not None:
                raise Invalid("This watched brain routes by each record's lane. Omit --lane and --lane-link when registering its collection.")
            status, entry, _ = _merge_registration(
                args.collections, collection, cid, title, None, None, None, [],
                explicit_id=args.id is not None, explicit_title=args.title is not None, local=True)
            data = graph_document(collect, active_recent, collections_file=args.collections)
            data["collections"] = [block for block in data["collections"] if block["id"] == entry["id"]]
            print("%s: %s" % (status, entry["id"]))
            print(format_collection_routes(data))
            return
        if not (lane or link):
            raise Invalid("Provide a non-empty --lane or --lane-link.")
        agents = [a for a in _open_agents(snapshot.get("agents", [])) if not a.get("brain")]
        target_sid = resolve(agents)
        if target_sid is None:
            if not active_recent:
                alternate_sid = resolve([a for a in _open_agents(collect(recent=True).get("agents", [])) if not a.get("brain")])
                if alternate_sid and not any(a["id"] == alternate_sid for a in agents):
                    raise Invalid('Target session is hidden under the map\'s current "recent hidden" setting.')
            if link is not None:
                raise Invalid("--lane-link must resolve to a unique open session.")
            raise Invalid("--lane is unmatched or ambiguous; pass --lane-link to identify an open session.")
        target = next(a for a in agents if a["id"] == target_sid)
        if link is not None:
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(link).query, keep_blank_values=True)
            if "tab_id" in query and (len(query["tab_id"]) != 1 or not query["tab_id"][0].strip()
                    or query["tab_id"][0].strip().lower() != (target.get("tab") or "").strip().lower()):
                raise Invalid("--lane-link tab_id does not match the target session.")
            if lane is not None and tasks.resolve_lanes([lane], [target], exact_only=exact_only).get(lane) != target_sid:
                raise Invalid("--lane does not match the --lane-link session.")
        status, entry, entries = _merge_registration(
            args.collections, collection, cid, title, lane, link, target_sid, agents,
            explicit_id=args.id is not None, explicit_title=args.title is not None)
    except (OSError, ValueError, RecursionError) as error:
        raise SystemExit(str(error)) from None
    blocks, warnings = tasks.load_collections(entries, agents)
    matching = [b for b in blocks if b["id"] == entry["id"]]
    routes = format_collection_routes({"collections": matching, "agents": agents, "warnings": warnings})
    if not matching or matching[0].get("owner_id") != target_sid:
        print(routes)
        raise SystemExit("Collection registration destination could not be verified; inspect the route before recording an FYI.")
    print("%s: %s -> %s (%s)" % (status, entry["id"], target.get("name") or target_sid, target_sid))
    print(routes)


def _brain_paths(brain, entries, owned):
    owned = set(owned)
    paths = {}
    for entry in entries:
        path = tasks._canonical_path(entry["collection"])
        owner = entry.get("brain_path")
        if owner == brain or (owner is None and (path in owned or os.path.dirname(path) == brain)):
            paths[path] = entry["id"]
    return paths


def report_scoped_acks(blocks, paths, state_dir):
    # A registry ID alone can give a non-inbox collection the acknowledgment role.
    inboxes = {cid for path, cid in paths.items()
               if os.path.basename(path) == tasks.ACK_COLLECTION_FOLDER and tasks.SLUG.fullmatch(cid)}
    if not inboxes:
        return
    try:
        acks = AckStore(os.path.expanduser(state_dir), memory_only=False).snapshot(strict_version=True)
    except OSError:
        print('warning: could not read app acknowledgments')
        return
    for block in blocks:
        if block['id'] not in inboxes or block.get('role') != 'acknowledgment':
            continue
        for item in block['items']:  # Current open records only; leave route counts intact.
            if not tasks.SLUG.fullmatch(item['id']):
                continue
            ref = block['id'] + '/' + item['id']
            ack = acks.get(ref)
            if not isinstance(ack, dict) or not item.get('content_hash') or ack.get('hash') != item['content_hash']:
                continue
            stamp = ack.get('acked_at')
            if isinstance(stamp, str) and stamp.strip():
                print(f'notice: app acknowledgment for {ref}; review the open record for closure')


def check_brain_collections(brain, entries, inspection, cur_data, alt_data, active_recent, from_state,
                            *, state_dir=None):
    owned, invalid, cut = inspection
    paths = _brain_paths(brain, entries, owned)
    missing = list(invalid)
    for path in sorted(invalid):
        print("INVALID: %s (symlink)" % os.path.relpath(path, brain))
    for path in sorted(set(owned) - paths.keys()):
        missing.append(path)
        print("UNREGISTERED: " + os.path.relpath(path, brain))
    if cut:
        print("Could not inspect all collections in brain.")
    if not paths and not missing and not cut:
        print("No collections found in brain.")
        return
    ids = set(paths.values())
    for data in (cur_data, alt_data):
        data["collections"] = [b for b in data.get("collections", []) if b["id"] in ids]
    if paths:
        print(format_collection_routes(cur_data, alt_data=alt_data, active_recent=active_recent, from_state=from_state))
    blocks = cur_data["collections"]
    if state_dir is not None:
        report_scoped_acks(blocks, paths, state_dir)
    discovered = {e["id"] for e in entries if e.get("auto_discovered")}
    failed = cut or missing or ids - {b["id"] for b in blocks} or any(
        any(not item.get("agent") for item in b["items"]) if b["items"] else b["id"] not in discovered and not b.get("owner_id")
        for b in blocks)
    if failed:
        raise SystemExit(1)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--port", type=int, help="port on 127.0.0.1 (default: 47613, demo: 47614)")
    parser.add_argument("--demo", action="store_true", help="show sample data without RepoPrompt CE")
    parser.add_argument("--no-open", action="store_true", help="do not open the map in the browser")
    parser.add_argument("--app-support", default=None, help="RepoPrompt CE data folder")
    parser.add_argument("--minibrain-agent-support", metavar="DIR", help="Minibrain Agent data folder")
    parser.add_argument("--t3-home", metavar="DIR", help="T3 Code data folder (default: $T3CODE_HOME, else ~/.t3; never used in demo mode)")
    parser.add_argument("--state-dir", help="where layouts and collections.json live (temporary in demo mode)")
    parser.add_argument("--collections", metavar="FILE", help="JSON registry of collections (default: <state-dir>/collections.json)")
    parser.add_argument("--json", action="store_true", help="print one snapshot and exit")
    parser.add_argument("--check-collections", action="store_true", help="print where each registered or discovered collection routes and exit")
    parser.add_argument("--login-item", choices=("on", "off"), help="start at login (on) or stop and remove that (off)")
    parser.add_argument("--register", metavar="DIR", help="safely register a collection inside --brain")
    parser.add_argument("--brain", metavar="DIR", help="brain directory for registration or scoped collection checks")
    parser.add_argument("--id", metavar="SLUG", help="collection id (registration only)")
    parser.add_argument("--title", metavar="TEXT", help="collection title (registration only)")
    parser.add_argument("--lane", metavar="NAME", help="owning agent name (registration only)")
    parser.add_argument("--lane-link", metavar="URL", help="owning agent deep link (registration only)")
    parser.add_argument("--add-folder", metavar="PATH", action="append", default=[],
                        help="watch a folder for minibrain brains and exit (repeatable; the running app sees it at its next refresh)")
    parser.add_argument("--remove-folder", metavar="PATH", action="append", default=[], help="stop watching a folder and exit")
    parser.add_argument("--list-folders", action="store_true", help="print the watched folders and the brains found in them, and exit")
    parser.add_argument("--version", action="store_true", help="print the app's version and exit")
    parser.add_argument("--brand-status", action="store_true",
                        help="print, as JSON, the brand profile in <state-dir>/branding that the app applies at its next start, and exit")
    args = parser.parse_args(argv)
    if args.register is not None:
        if args.login_item or args.json or args.check_collections or args.demo or args.version or args.add_folder or args.remove_folder or args.list_folders or args.brand_status:
            raise SystemExit("--register cannot be combined with other modes")
        if args.brain is None:
            raise SystemExit("--register requires --brain")
    elif any(value is not None for value in (args.id, args.title, args.lane, args.lane_link)):
        raise SystemExit("--id, --title, --lane and --lane-link require --register")
    if args.brain is not None and (args.login_item or args.json or not (args.register is not None or args.check_collections)):
        raise SystemExit("--brain requires --register or --check-collections, not --login-item or --json")
    explicit_registry = args.collections is not None
    args.collections = os.path.expanduser(args.collections) if args.collections else None

    if args.version:
        if args.add_folder or args.remove_folder or args.list_folders or args.demo or args.json or args.check_collections or args.login_item or args.brand_status:
            raise SystemExit("--version cannot be combined with other modes")
        print(read_version_file(os.path.join(HERE, "VERSION")) or "unknown")
        return
    if args.brand_status:
        if args.add_folder or args.remove_folder or args.list_folders or args.demo or args.json or args.check_collections or args.login_item:
            raise SystemExit("--brand-status cannot be combined with other modes")
        state_dir = _check_state_dir(args.state_dir or STATE_DIR, forbidden=(
            *_app_folders(args.app_support, args.minibrain_agent_support), HERE))
        status = branding.load(state_dir).describe(*stock_names(WEB_DIR))
        print(json.dumps(status, ensure_ascii=False, indent=1))
        return
    if args.add_folder or args.remove_folder or args.list_folders:
        if args.demo or args.json or args.check_collections or args.login_item:
            raise SystemExit("--add-folder, --remove-folder and --list-folders cannot be used with other modes")
        manage_folders(args)
        return

    if args.login_item:
        if args.demo or args.json or args.check_collections:
            raise SystemExit("--login-item cannot be used with --demo, --json, or --check-collections")
        if args.login_item == "off":
            login_item_off()
            return
        port = DEFAULT_PORT if args.port is None else args.port
        login_item_on(
            port=port,
            state_dir=args.state_dir,
            app_support=args.app_support,
            collections_file=args.collections,
            t3_home=args.t3_home,
            minibrain_agent_support=args.minibrain_agent_support,
        )
        return

    if args.port is None:
        args.port = 47614 if args.demo else DEFAULT_PORT

    # Without either app the map runs on watched folders alone.
    app_folders = _app_folders(args.app_support, args.minibrain_agent_support, must_exist=not args.demo)
    args.app_support, args.minibrain_agent_support = app_folders
    collect = demo.collect
    forbidden = (*app_folders, HERE)
    with tempfile.TemporaryDirectory(prefix="agents-map-demo-") if args.demo else nullcontext() as temporary:
        if args.demo:
            args.state_dir = args.state_dir or temporary
            forbidden += (STATE_DIR, *_app_folders(None, None))
            if args.collections is None:
                sample_dir = _demo_roadmap_dir()
                if sample_dir:
                    args.collections = os.path.join(temporary, "collections.json")
                    write_json(args.collections, {"version": 1, "collections": [{
                        "id": "studio-roadmap",
                        "title": "Studio roadmap",
                        "collection": sample_dir,
                        "lane": "Studio lead",
                    }]})
        else:
            if args.state_dir is None:
                args.state_dir = STATE_DIR
            if args.collections is None:
                args.collections = os.path.join(args.state_dir, "collections.json")
            collect = Sources(args.app_support, os.path.join(os.path.realpath(os.path.expanduser(args.state_dir)), folders.FILE_NAME),
                              args.collections, t3code.T3Source(args.t3_home or os.environ.get("T3CODE_HOME") or "~/.t3", args.state_dir),
                              args.minibrain_agent_support)
        if args.json:
            doc = graph_document(collect, False, collections_file=args.collections,
                                 include_journey=_journeys_enabled(args.state_dir))
            for agent in doc["agents"]:
                agent.pop("t3_questions", None)   # these references work only in the server that made them
            json.dump(doc, sys.stdout, ensure_ascii=False, indent=1)
            print()
            return
        if args.register is not None:
            register_collection(args, collect)
            return
        if args.check_collections:
            brain = _brain_directory(args.brain) if args.brain is not None else None
            active_recent, from_state = (SWITCH_DEFAULTS["recent"], False) if args.demo else _saved_recent_setting(args.state_dir)
            registry = tasks.read_registry_result(args.collections, missing_ok=brain is not None or not explicit_registry)
            if registry[0] is None:
                raise SystemExit("\n".join(registry[1]))
            warning_scope = None
            if brain is not None:
                registered = {tasks._canonical_path(e["collection"]) for e in registry[0]}
                inspection = folders.inspect_collections(brain, registered)

                def warning_scope(entries):
                    return set(_brain_paths(brain, entries, inspection[0]).values())

            entries = []
            cur_data = graph_document(collect, active_recent, registry=registry, entries_out=entries,
                                      warning_scope=warning_scope)
            alt_data = graph_document(collect, not active_recent, registry=registry, warning_scope=warning_scope)
            if brain is not None:
                check_brain_collections(brain, entries, inspection, cur_data, alt_data, active_recent, from_state,
                                        state_dir=None if args.demo else args.state_dir)
            else:
                print(format_collection_routes(cur_data, alt_data=alt_data, active_recent=active_recent, from_state=from_state))
            return
        if args.demo:
            previous = signal.signal(signal.SIGTERM, stop_demo)
            try:
                serve(args, collect, forbidden)
            finally:
                signal.signal(signal.SIGTERM, previous)
        else:
            serve(args, collect, forbidden)


def manage_folders(args):
    """--add-folder, --remove-folder and --list-folders: edit or print folders.json, with or without a running app.
    Adding a folder already watched, or removing one that is not, changes nothing and is not an error."""
    state_dir = _check_state_dir(args.state_dir or STATE_DIR, forbidden=(
        *_app_folders(args.app_support, args.minibrain_agent_support), HERE))
    path = os.path.join(state_dir, folders.FILE_NAME)
    for raw, add in [(raw, True) for raw in args.add_folder] + [(raw, False) for raw in args.remove_folder]:
        given = os.path.abspath(os.path.expanduser(raw))
        try:
            if add:
                real, added = folders.add_folder(path, given)
                print(("Watching %s" if added else "Already watching %s") % real)
            else:
                print(("No longer watching %s" if folders.remove_folder(path, given) else "Not watched: %s") % given)
        except ValueError as error:
            raise SystemExit("%s: %s" % (given, error)) from None
    if args.list_folders:
        listed, warnings = folders.read_folders(path)
        if warnings:
            raise SystemExit("\n".join(warnings))
        found = folders.scan(listed)
        names = {brain.path: brain for brain in found.brains}
        if not listed:
            print("No watched folders.")
        for folder, note, inside in found.folders:
            print(folder)
            if note:
                print("  note: %s" % note)
            for brain in inside:
                print("  %s (minibrain %s): %s" % (names[brain].name, names[brain].version or "unmarked",
                                                    os.path.relpath(brain, folder)))
            if not inside and not note:
                print("  no brains found")


def stop_demo(signum, frame):
    raise SystemExit(0)  # unwind the temporary state directory on termination too


def serve(args, collect, forbidden):
    url = "http://127.0.0.1:%d/" % args.port
    store = Store(args.state_dir, forbidden=forbidden)
    try:
        server = MapServer(args.port, collect, store, collections_file=args.collections, demo_mode=args.demo)
    except OSError:
        if args.demo:
            raise SystemExit("port %d is in use; pass --port" % args.port)
        ver = map_server_version(args.port)
        if ver == SERVER_VERSION:
            print("the map is already running at " + url)
            if not args.no_open:
                webbrowser.open(url)
            return
        if ver is not None:
            raise SystemExit("an older Agents Map (version %s) is already running at %s; stop it first" % (ver, url))
        raise SystemExit("port %d is in use; pass --port" % args.port)
    if server.brand.status == "invalid":
        print("brand profile not applied: %s" % server.brand.reason, file=sys.stderr)
    actual_url = "http://127.0.0.1:%d/" % server.server_address[1]
    print("minibrain app at %s  (Ctrl-C stops it)" % actual_url, flush=True)
    if not args.no_open:
        webbrowser.open(actual_url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
