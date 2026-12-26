"""Which agent a record or a command means.

An agent is a name in a place: in a brain folder, which its window shows or which has a collection that is linked to it,
or else in its window alone. A session is only its current address: a link or an ID names one exactly, and while that
session is on the map or active nothing else counts. Otherwise its agent is looked for by name in the place where it
was, in whichever app it runs now. A collection's own agent can be in the collection's brain as well.

Elsewhere a name counts only for a record that itself names somebody else than its collection does, and only when its
own brain never had an agent of that name and the map knows no second one. A record's own link can mean an agent of any
project. So where the map cannot tell the place that it led to, a name in the collection's brain counts only while the
map knows no second one either. In any doubt the answer is nobody, with the reason.

The map knows whom it shows, open or closed, whom the apps remember, and whom the lanes of collections name. A subagent
is found by its link, and by its name only while the map knows nobody else of that name.

RepoPrompt CE and Minibrain Agent can hold copies of one session under the same IDs, so a link into one of them never
leads to a session of the other. A T3 Code thread is never such a copy.
"""
import hashlib
import os
import urllib.parse
from collections import namedtuple
from functools import cached_property

from sources import brain_version

DESKTOP_SCHEMES = ("repoprompt-ce", "minibrain-agent")
T3_SCHEME = "t3code"
ALLOWED_LINK_SCHEMES = (*DESKTOP_SCHEMES, T3_SCHEME)
MINIBRAIN_AGENT_PREFIX = "minibrain-agent:"
ACK_COLLECTION_FOLDER = "collection.fyi"
LEGACY_ACK_COLLECTION_FOLDER = "collection.awaiting-acknowledgment"
ACK_COLLECTION_FOLDERS = frozenset({ACK_COLLECTION_FOLDER, LEGACY_ACK_COLLECTION_FOLDER})
SEPARATORS = frozenset("\u2014\u2013-:(")   # what may follow the short form of a name

# Why nobody has a record.
AMBIGUOUS = "ambiguous"    # the map knows several agents that it may mean
ELSEWHERE = "elsewhere"    # open agents have the name, but in another brain or as the other desktop app's copy
HIDDEN = "hidden"          # its session is open, but not on the map
NOT_OPEN = "not_open"      # no open agent has the name
UNNAMED = "unnamed"        # nothing says whose it is

# agent: the ID of the open agent, or None. why: the reason for None. fits: the IDs of the open agents that AMBIGUOUS
# or ELSEWHERE is about. offer: the ID of the one that it may still be, for the user to confirm. closed: the ID of the
# closed session a link names, for display only.
Route = namedtuple("Route", "agent why fits offer closed", defaults=(None, None, (), None, None))


def is_ack_entry(entry):
    """Whether this collection holds FYIs. They route by whole names only."""
    folder = entry.get("collection", "")
    return (bool(folder) and os.path.basename(os.path.normpath(str(folder))) in ACK_COLLECTION_FOLDERS
            or entry.get("id") in ("fyi", "awaiting-acknowledgment"))


# ---------------------------------------------------------------- names

def _fold(name):
    name = (name or "").strip().lower()
    return "" if name == "untitled" else name   # what the map calls a session without a name


def _fits(name, wanted, whole):
    """Whether a name is one of these folded names or, unless `whole`, starts with one before a separator."""
    name = _fold(name)
    return name in wanted or not whole and any(
        name.startswith(want) and name[len(want):].lstrip()[:1] in SEPARATORS for want in wanted
        if len(name) > len(want))


def _any_fits(names, wanted, whole):
    """The same for any of many folded names."""
    starts = tuple(wanted)
    return any(_fits(name, wanted, whole) for name in names if name.startswith(starts))


def lane_fits(lane, name, exact_only=False):
    """Whether an agent of this name can be found by this lane."""
    return _fits(name, {_fold(lane)} - {""}, exact_only)


def _surest(pools, wanted, exact_only=False):
    """(place of the pool, whether by whole name, agents) for the surest kind of match among these pools of agents.

    A subagent counts only when nobody else fits, and one of T3 Code never does. A whole name comes before the start
    of one, and an earlier pool before a later one."""
    for helpers in (False, True):
        for whole in (True,) if exact_only else (True, False):
            for place, agents in enumerate(pools):
                found = [a for a in agents if bool(a.get("subagent_of")) == helpers and _fits(a.get("name"), wanted, whole)
                         and not (helpers and _app(a) == T3_SCHEME)]
                if found:
                    return place, whole, found
    return None, True, []


# ---------------------------------------------------------------- links

def link_parts(raw_link, allowed_schemes=ALLOWED_LINK_SCHEMES):
    """(scheme, route, session, workspace, tab) from a deep link of one of the three apps, or None. A T3 Code thread
    stands as the session and its environment as the workspace. Those IDs keep their case; all others are lower-cased."""
    text = (raw_link or "").strip()
    if not text:
        return None
    try:
        parsed = urllib.parse.urlsplit(text)
    except ValueError:   # such as an unclosed [ in its host
        return None
    scheme = (parsed.scheme or "").lower()
    if scheme not in ALLOWED_LINK_SCHEMES or scheme not in allowed_schemes:
        return None
    if scheme == T3_SCHEME:   # t3code://threads/<environment>/<thread>, or without the environment
        ids = [urllib.parse.unquote(part) for part in parsed.path.strip("/").split("/")]
        if parsed.netloc.lower() != "threads" or parsed.query or parsed.fragment or len(ids) > 2 or not all(ids):
            return None
        return scheme, ("threads", ""), ids[-1], ids[0] if len(ids) == 2 else "", ""
    route = (parsed.netloc.lower(), parsed.path.rstrip("/"))
    if route not in (("workspace", "/open"), ("agent", "/session")):
        return None
    qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
    for key in ("session_id", "workspace_id", "tab_id"):
        if len(qs.get(key) or ()) > 1:
            return None
    return (scheme, route) + tuple((qs.get(key) or [""])[0].strip().lower()
                                   for key in ("session_id", "workspace_id", "tab_id"))


def link_identity(parts):
    """What a parsed link names, in which app: a session (with the workspace it must sit in, when given),
    else a tab, else a workspace. Tab IDs and parameter order beside a session ID do not count."""
    if not parts:
        return None
    scheme, route, sid, ws, tab = parts
    if sid:
        return (scheme, "session", sid, ws)
    if ws and tab:
        return (scheme, "tab", ws, tab)
    if route == ("workspace", "/open") and ws:
        return (scheme, "workspace", ws)
    return None


def session_of(text):
    """(link scheme, session) that a deep link or an agent's ID names, or None."""
    app, session = (link_parts(text) or (None,) * 3)[:3:2] if "://" in text else address({"id": text})[:2]
    return (app, session) if session else None


def lane_link_digest(raw_link, allowed_schemes=ALLOWED_LINK_SCHEMES):
    """A short digest of the session a deep link names (not its spelling), or None."""
    identity = link_identity(link_parts(raw_link, allowed_schemes))
    return hashlib.sha256("\0".join(identity).encode("utf-8")).hexdigest()[:16] if identity else None


def link_scheme(raw_link):
    """The app a deep link belongs to, by its scheme alone, or None for anything else. A link that is malformed
    beyond its scheme leads nowhere, but still not to another app."""
    scheme = (raw_link or "").strip().partition(":")[0].lower()
    return scheme if scheme in ALLOWED_LINK_SCHEMES else None


def _app(item):
    """The link scheme of the app that an agent, saved tab or window belongs to."""
    host, found = item.get("host"), item.get("ws") or item.get("id") or ""
    if host == T3_SCHEME or found.startswith(T3_SCHEME + ":"):
        return T3_SCHEME
    return "minibrain-agent" if host == "minibrain-agent" or found.lower().startswith(MINIBRAIN_AGENT_PREFIX) else "repoprompt-ce"


def address(item):
    """(scheme, session, workspace, tab) as a deep link names this agent, saved tab or window: see link_parts. The
    desktop apps can hold copies of one session under the same UUIDs, so ids compare only within one scheme."""
    app = _app(item)
    sid, ws, tab = ((item.get(key) or "").strip() for key in ("id", "ws", "tab"))
    if app == T3_SCHEME:
        own = link_parts(item.get("open_url"), (T3_SCHEME,))
        return app, sid.partition(":")[2], own[3] if own else "", ""
    sid, ws = (v[len(MINIBRAIN_AGENT_PREFIX):] if v.startswith(MINIBRAIN_AGENT_PREFIX) else v for v in (sid.lower(), ws.lower()))
    return app, sid, ws, tab.lower()


def moved_link(raw_link, sessions, scheme_aliases):
    """The link to the same session in the app that stands in for its own, or None where that has no such session."""
    scheme = link_scheme(raw_link)
    moved = scheme_aliases[scheme] + raw_link.strip()[len(scheme):] if scheme in scheme_aliases else ""
    parts = link_parts(moved)
    return moved if parts and parts[2] and Roster(sessions).linked(moved) else None


# ---------------------------------------------------------------- brains

def _folder_key(path):
    """What a brain folder is compared by, as one folder can be written in several ways."""
    try:
        info = os.stat(path)
    except OSError:
        return path
    return info.st_dev, info.st_ino


def brain_of(collection):
    """The brain folder a collection lies in, directly or one folder down, or None."""
    parent = os.path.dirname(os.path.realpath(collection))
    return next((folder for folder in (parent, os.path.dirname(parent)) if brain_version(folder)[0]), None)


# ---------------------------------------------------------------- the rule

class Roster:
    """The agents the map knows, open and closed, and which of them a record belongs to.

    agents: those of the graph document. entries: the registry's.
    facts: what the sources know beside that document, never sent to the page: `brains` {folder: [IDs of the windows
    that show it, open or closed]}, `workspaces` [IDs of all desktop windows that were read], `sessions` (every saved
    tab: {id, ws, tab}, `closed` in a closed window, `recent` if active in the last day) and `names` {session ID:
    (window ID, name)}, also of sessions without a tab. The name of a subagent is None there, as the document shows one
    like any agent once its parent is gone.
    aliases: {link scheme of an app that is gone or switched off: that of the app that stands in for it}. A link
    that names nothing in its own app then finds the same session ID there."""

    def __init__(self, agents, entries=(), facts=None, aliases=None):
        facts = facts or {}
        self.entries, self.aliases = [e for e in entries if not e.get("scope")], aliases or {}
        self._tabs, self._names, self._read = facts.get("sessions") or (), facts.get("names") or {}, facts.get("workspaces") or ()
        self._cards = [a for a in agents if a.get("brain") and not a.get("closed")]
        helpers = {sid for sid, (_, name) in self._names.items() if name is None}
        self._agents = [{**a, "subagent_of": True} if a.get("id") in helpers else a for a in agents if not a.get("brain")]
        self.open = [a for a in self._agents if not a.get("closed")]
        self._shown = {}   # window ID -> the brains it shows
        for folder, windows in (facts.get("brains") or {}).items():
            brain = _folder_key(folder)
            for window in windows:
                self._shown.setdefault(window, set()).add(brain)
        self._folders, self._routes = {}, {}   # collection path -> its brain; what was asked before -> its answer

    @cached_property
    def key(self):
        """Everything an answer depends on, for a cache."""
        return (tuple((a.get("id"), a.get("ws"), a.get("tab"), a.get("name"), a.get("closed"), a.get("subagent_of"),
                       a.get("open_url")) for a in (*self._agents, *self._cards)),
                tuple(sorted(self.aliases.items())), frozenset((w, frozenset(b)) for w, b in self._shown.items()),
                tuple(self._brain(entry) for entry in self.entries), frozenset(self._names.items()), frozenset(self._read),
                frozenset(self._hidden.items()))

    @cached_property
    def _by_session(self):
        found = {}
        for agent in self._agents:
            found.setdefault(address(agent)[:2], []).append(agent)
        return found

    @cached_property
    def _windows(self):
        """{a desktop app's window as links name it: its ID} of all windows that the map knows, if only from old sessions."""
        known = {*self._shown, *self._read, *(window for window, _ in self._remembered.values())} - {None}
        return {address({"ws": window})[::2]: window for window in known if _app({"ws": window}) in DESKTOP_SCHEMES}

    @cached_property
    def _remembered(self):
        """{a session as links name it: (window ID, name)} of all sessions that the apps remember; no name of a subagent."""
        return {**{address({"id": sid})[:2]: found for sid, found in self._names.items()},
                **{address(a)[:2]: (a.get("ws"), a.get("name")) for a in self._agents if not a.get("subagent_of")}}

    @cached_property
    def _known(self):
        """[(places, folded names)] of all agents that the map knows, open or closed: by their sessions, and by the lane
        of a collection in its brain."""
        together = {}   # there are far more sessions than windows
        for session, (window, name) in self._remembered.items():
            together.setdefault((window, session if session in self._owned else None), set()).add(_fold(name))
        return [*((self._around(window, session), names) for (window, session), names in together.items()),
                *((self._brain(entry), {_fold(entry["lane"])}) for entry in self.entries)]

    @cached_property
    def _hidden(self):
        """{a session with a tab in an open window that is not on the map, as links name it: whether it is active}. The
        map can leave out active ones too."""
        return {address(tab)[:2]: bool(tab.get("recent")) for tab in self._tabs
                if not tab.get("closed") and address(tab)[:2] not in self._by_session}

    @cached_property
    def _unseen(self):
        """The same sessions as agents of which little more than the window and the name is known."""
        return [dict(zip(("ws", "name"), self._remembered[session]), session=session)
                for session in self._hidden if session in self._remembered]

    def _brain(self, entry):
        """The brain of a collection, as a set of one or none."""
        path = str(entry.get("collection") or "")
        if path not in self._folders:
            folder = brain_of(path) if path else None
            self._folders[path] = frozenset([_folder_key(folder)] if folder else ())
        return self._folders[path]

    @cached_property
    def _owned(self):
        """{a session as links name it: the brains of the collections that are linked to it}, known or not."""
        found = {}
        for entry in self.entries:
            link = entry["lane_link"]
            parts = link_parts(link)   # its session may be in the app that stands in for its own, or it names only a tab
            for session in [(app, parts[2]) for app in self._apps(parts) if parts[2]] or [session_of(self.linked(link) or "")]:
                found.setdefault(session, set()).update(self._brain(entry))
        found.pop(None, None)
        return found

    def _around(self, window, *sessions):
        """The places of a window: itself, which is the same in the other desktop app, and the brains it shows. With
        sessions, as links name them, also the brains of the collections that are linked to one of them."""
        own = (window.removeprefix(MINIBRAIN_AGENT_PREFIX), *self._shown.get(window, ())) if window else ()
        return frozenset(own).union(*(self._owned.get(session, ()) for session in sessions))

    @cached_property
    def _homes(self):
        """{agent ID: the places it works in}."""
        return {a["id"]: self._around(a.get("ws"), address(a)[:2]) for a in self._agents}

    def _home(self, agent):
        return self._homes.get(agent.get("id")) or self._around(agent.get("ws"), agent.get("session"))

    def _had(self, places, wanted, whole):
        """Whether one of these places has or had an agent with one of these names."""
        return any(places & where and _any_fits(names, wanted, whole) for where, names in self._known)

    def _apps(self, parts):
        """The app a parsed link names, and the one that stands in for it."""
        return [app for app in (parts[0], self.aliases.get(parts[0])) if app] if parts else []

    # ---- links

    def linked(self, raw_link):
        """The ID of the one open agent a deep link names, or None. Only the known schemes and routes count, so a
        record can never bring in another URL. A tab or a workspace alone does not carry over to a stand-in app, as
        it may hold any session there."""
        parts = link_parts(raw_link)
        if not link_identity(parts):
            return None
        _, _, sid, ws, tab = parts
        for app in self._apps(parts)[:None if sid else 1]:
            among = self._by_session.get((app, sid), ()) if sid else [a for a in self.open if _app(a) == app]
            found = [a["id"] for a in among if not a.get("closed") and (not ws or address(a)[2] == ws)
                     and (sid or not tab or address(a)[3] == tab)]
            if found:
                return found[0] if len(found) == 1 else None
        return None

    def closed(self, raw_link):
        """The ID of the one closed session a deep link names by session ID, or None. For display, never a destination:
        a tab or a workspace alone does not count, as another session may have taken its place."""
        parts = link_parts(raw_link)
        found = next(filter(None, (self._by_session.get((app, parts[2])) for app in self._apps(parts) if parts[2])), [])
        if len(found) != 1 or not found[0].get("closed") or parts[3] not in ("", address(found[0])[2]):
            return None
        return found[0]["id"]

    def _whose(self, parts):
        """(places, name) of the session that a link names, as far as the map knows them. Of a session that its app forgot,
        the link itself may still name the window. T3 Code names no thread that it does not list."""
        apps = self._apps(parts) if parts and parts[0] in DESKTOP_SCHEMES else []
        for app in apps:
            if (app, parts[2]) in self._remembered:
                window, name = self._remembered[app, parts[2]]
                return self._around(window), name
        for app in apps:
            window = self._windows.get((app, parts[3]))
            if window:   # a stand-in app's copy of it tells the brains, but none of its agents was in the link's window
                return self._around(window) if app == parts[0] else frozenset((parts[0], *self._shown.get(window, ()))), ""
        return frozenset(), ""

    def _near(self, places, scheme, among=None):
        """The open agents (`among`: others) in these places that a session of this app can have become. The other
        desktop app's copy is not one."""
        return [a for a in (self.open if among is None else among) if places & self._home(a) and self._may_follow(scheme, a)]

    def _may_follow(self, scheme, agent):
        app = _app(agent)
        return scheme in (None, T3_SCHEME, app) or app == T3_SCHEME or self.aliases.get(scheme) == app

    # ---- records

    def owner(self, entry):
        """The Route to a collection's own agent."""
        return self.route(entry)

    def route(self, entry, lane="", link=""):
        """The Route of one record of this collection, by its own `lane` and `link` where it has them."""
        asked = (*(str(entry.get(key)) for key in ("id", "collection", "lane", "lane_link", "scope")), _fold(lane), link)
        if asked not in self._routes:
            self._routes[asked] = self._route(entry, lane, link)
        return self._routes[asked]

    def _route(self, entry, lane, link):
        if entry.get("scope"):   # a watched brain's records name its own cards, and links lead to none
            cards = [a for a in self._cards if a.get("ws") == entry["scope"]]
            return self._pick([cards], {_fold(lane or entry["lane"])} - {""}, True)
        own = _fold(lane) in ("", _fold(entry["lane"]))   # it names nobody else than its collection does
        says = link or (entry["lane_link"] if own else "")
        found, parts = self.linked(says), link_parts(says)
        if found:
            return Route(found)
        for session in ((app, parts[2]) for app in self._apps(parts)):
            if session in self._hidden:   # if it is quiet, its agent may have left it open for a newer one on the map
                heirs = () if self._hidden[session] else self._heirs(session)
                if len(heirs) == 1 and not {session, address(heirs[0])[:2]} <= self._owned.keys():
                    return Route(heirs[0]["id"])
                return Route(why=HIDDEN)   # also if each has a collection of its own: those are two agents of one name
        if own and link and self._alike(parts, link_parts(entry["lane_link"])):
            route = self.owner(entry)
        else:
            route = self._search(entry, lane if link else lane or entry["lane"], says, own)
        return route if route.agent else route._replace(closed=self.closed(says))

    def confirmed_override(self, entry, lane, link):
        """An already routed item can be quiet only with independent evidence of its old place and new session."""
        parts, name = link_parts(link), _fold(lane)
        if not entry or entry.get("scope") or not parts or not parts[2] or not name:
            return None
        scheme, _, sid, ws, _ = parts
        old = (scheme, sid)
        if old in self._by_session or old in self._hidden:
            return None
        if old in self._remembered:
            window, previous = self._remembered[old]
            if _fold(previous) != name or (ws and scheme != T3_SCHEME and address({"ws": window})[2] != ws):
                return None
        else:
            window = self._windows.get((scheme, ws))
        # A T3 environment alone does not identify a project. An old collection link can establish its brain.
        places = self._around(window, old)
        if not places:
            return None
        route = self.route(entry, lane, link)
        if not route.agent:
            return None
        matches = [a for a in (*self.open, *self._unseen) if _fold(a.get("name")) == name and places & self._home(a)]
        if len(matches) != 1:
            return None
        agent = matches[0]
        if (agent.get("id") != route.agent or agent.get("subagent_of") or agent.get("stale")
                or not agent.get("ws") or not agent.get("tab")):
            return None
        app, session, env, _ = address(agent)
        if app != scheme or not session or len(self._by_session[app, session]) != 1:
            return None
        if app == T3_SCHEME:
            own = link_parts(agent.get("open_url"), (T3_SCHEME,))
            if not ws or ws != env or not own or own[2] != session:
                return None
        elif not any(not tab.get("closed") and address(tab) == address(agent) for tab in self._tabs):
            return None
        return route.agent

    def _alike(self, one, other):
        """Whether two parsed links name the same session, or else the same tab or workspace."""
        if not (link_identity(one) and link_identity(other)):
            return False
        return link_identity(one) == link_identity(other) or bool(
            one[2] and one[2] == other[2] and set(self._apps(one)) & set(self._apps(other)))

    def _search(self, entry, lane, link, own):
        """The Route by name: that of the lane, and that of the session a link named. `own`: the record names nobody else
        than its collection does."""
        parts, brain = link_parts(link), self._brain(entry)
        (places, name), foreign = self._whose(parts), link not in ("", entry["lane_link"])
        told = len(places) > 1   # more than a window: a brain, so the link says where to look
        if foreign:   # the record's own link, maybe to an agent of another project: then its window alone says so as well
            places |= self._around(None, *((app, parts[2]) for app in self._apps(parts)))
            told = bool(places)
        if not (foreign and told):
            places |= brain
        wanted = {_fold(lane), _fold(name)} - {""}
        if link and not wanted:
            return self._only(places, link)
        # Beside its collection's link another lane may also be in T3 Code, but not be the other desktop app's copy.
        beside, theirs = link_scheme(link), {link_scheme(link)}
        if not link and not own:
            lead = self.linked(entry["lane_link"])
            beside = next((_app(a) for a in self.open if a["id"] == lead), link_scheme(entry["lane_link"]))
            theirs = {beside, T3_SCHEME} if beside != T3_SCHEME else {None}
        exact_only = is_ack_entry(entry)
        # An agent in another place is another agent, whatever its name. Only a record that names it leads there, and
        # not when its own brain ever had one of that name: then that one is meant.
        here = own or told or self._had(brain, wanted, exact_only)

        def pools(among):
            """Those of these agents in its places, and those elsewhere to which a name may lead."""
            return self._near(places, beside, among), [] if told or brain and here or link and exact_only else [
                a for a in among if (None in theirs or beside is None or _app(a) in theirs) and not places & self._home(a)]

        route = self._pick(pools(self.open), wanted, exact_only, sure=told or not foreign)
        if route.why in (NOT_OPEN, ELSEWHERE) and _surest(pools(self._unseen), wanted, exact_only)[2]:
            return Route(why=HIDDEN)
        return route if route.why != ELSEWHERE else route._replace(
            offer=self._offer(route.fits, wanted, places if here else frozenset(), beside))

    def _pick(self, pools, wanted, exact_only, sure=True):
        """The Route to the one agent with one of these names. In the second pool, and in the first one if that isn't
        `sure` to be the right place, it counts only while the map knows no other of that name. So does a subagent anywhere."""
        if not wanted:
            return Route(why=UNNAMED)
        place, whole, found = _surest(pools, wanted, exact_only)
        if len(found) == 1 and (place == 0 and sure and not found[0].get("subagent_of") or self._alone(found[0], wanted, whole)):
            return Route(found[0]["id"])
        why = AMBIGUOUS
        if not found and len(pools) > 1:
            found, why = _surest([self.open], wanted, exact_only)[2], ELSEWHERE
        return Route(why=why if found else NOT_OPEN, fits=tuple(a["id"] for a in found))

    def _offer(self, fits, wanted, places, scheme):
        """The only one of these agents that can be the one looked for in these places, as far as the map knows: not one
        of another brain."""
        found = [a for a in self.open if a["id"] in fits and self._may_follow(scheme, a) and _fits(a.get("name"), wanted, True)
                 and (not places or places & self._home(a) or len(self._home(a)) == 1)]   # 1: its window, so no brain is known
        return found[0]["id"] if len(found) == 1 and self._alone(found[0], wanted, True, places) else None

    def _alone(self, agent, wanted, whole, places=frozenset()):
        """Whether the map knows no other agent of this name, open or closed: one in another place. `places`: more of them
        where it can be the same one. To a subagent any agent of its name is another one."""
        same = frozenset() if agent.get("subagent_of") else self._home(agent) | places
        return not any(where and not where & same and _any_fits(names, wanted, whole)
                       for where, names in self._known)   # nowhere: a collection outside every brain says nothing

    def _only(self, places, link):
        """The Route to the only agent that the map knows in these places, for a record that nothing else says the agent of."""
        found = [a for a in self.open if places & self._home(a) and not a.get("subagent_of")]
        if len(found) == 1 and self._may_follow(link_scheme(link), found[0]) and all(
                lane_fits(name, found[0].get("name")) for where, names in self._known if places & where for name in names if name):
            return Route(found[0]["id"])
        return Route(why=AMBIGUOUS if found else UNNAMED, fits=tuple(a["id"] for a in found))

    def _heirs(self, session, window=None, name=""):
        """The open agents that the agent of a session, as links name it, can be now: those of its name in its places.
        `window` and `name`: what the caller remembers of a session that its app forgot."""
        window, name = self._remembered.get(session, (window, name))
        return [a for a in self._near(self._around(window, session), session[0])
                if _fold(name) and _fold(a.get("name")) == _fold(name) and not a.get("subagent_of")]

    # ---- commands

    def named(self, name, windows):
        """The Route to the agent of this whole name in the one project that these windows show: the same brain, or a
        single window."""
        first, *more = windows or [None]
        if any(not self._shown.get(first) or self._shown.get(window) != self._shown[first] for window in more):
            return Route(why=AMBIGUOUS)
        return self._pick([self._near(self._around(first), None)], {_fold(name)} - {""}, True)

    def meant(self, name, asker):
        """The Route to the agent that another one (its ID) means by this whole name: the one in its own places, or else
        the only one of that name that the map knows."""
        places = self._homes.get(asker, frozenset())
        far = [a for a in self.open if not places & self._home(a)]
        return self._pick([self._near(places, None), far], {_fold(name)} - {""}, True)

    def elsewhere(self, agent_id, session):
        """Whether an open agent works in other brains than that of a session, as links name it, as far as the map knows."""
        home = self._homes[agent_id]
        return len(home) > 1 and not home & self._around(self._remembered.get(session, (None,))[0], session)

    def called(self, session):
        """The name of a session, as links name it, that the map shows or an app remembers."""
        return self._remembered.get(session, (None, ""))[1]

    def successor(self, session_id, window=None, name=""):
        """The open agent that a closed session's agent is now, or None: the only one of its name in its brain, or in its
        window where that shows none. `window` and `name` as in _heirs."""
        app, session = address({"id": session_id})[:2]
        apps = (app,) if ":" in session_id else DESKTOP_SCHEMES   # both desktop apps show bare IDs
        found = {a["id"]: a for app in apps for a in self._heirs((app, session), window, name)}
        return next(iter(found.values())) if len(found) == 1 else None
