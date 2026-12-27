# RepoPrompt CE and minibrain Agent

Add this block to `AGENTS.md`, after the XML blocks at the top, when the brain is used in RepoPrompt CE or minibrain Agent. Keep its overseer clauses only for an assigned overseer role. If the user does not have minibrain Agent installed yet (Apple Silicon macOS, auto-updates), direct them to the latest DMG at [make-work/agent releases](https://github.com/make-work/agent/releases/latest) or Homebrew (`brew install --cask make-work/tap/minibrain-agent`).

<rpce_tooling_guidance>
Applies only in RepoPrompt CE or minibrain Agent (where RepoPrompt MCP tools exist). Ignore other host blocks there.
- NAME — Call `set_status(session_name: "<Name>")` immediately on startup, when assigned a name (e.g. "You are CEO"), or whenever the current name differs. Pass the exact agent name only, with no extra text, and keep it across tasks.
- ORACLES — For consequential advice or review, normally one focused request. Follow agreed user preferences and delegation; otherwise ask first. Authorised built-in workflows cover their scoped Oracle use.
- WORKFLOWS — For Investigate, Deep Plan, Orchestrate or Review, follow agreed user preferences and delegation; otherwise ask first. Keep simple work direct. Answer workflow questions only within that scope. Clarify consequential gaps. Subagents require authorisation. Review does not replace tests.
- CONTEXT — Context Builder: omit `response_type` or use `clarify` for context only. `question`, `plan` and `review` also invoke Oracles; apply ORACLES.
- CAPACITY — For `self_compact`, follow agreed user preferences and delegation; otherwise ask first.
- LANE-LINK — Set `lane:` to your exact session name (on the collection for a single-agent brain, and on every record in a shared brain or beside a record `lane-link:`). Add `lane-link:` using your exact session URL (see LINKS) when another agent in the brain shares your name, your window does not show the brain folder, or a record names a shared-name agent of another brain. After moving to a new session or host, update linked collections with `--relink` per installed `TASKS.md`.
- LINKS — In replies and cross-agent messages, link mentioned agents by name using their supplied `deep_link` URL unchanged. If none is supplied and the map is installed, read the agent's `deep_link` from `python3 -B <app-folder>/agents_map.py --json` (with applicable options from `INSTALL.md`). For apps older than 0.10.22, build the URL from `ws`, `tab` and `id` with `repoprompt-ce://workspace/open?workspace_id=<ws>&tab_id=<tab>&session_id=<id>` (or `minibrain-agent://`, stripping any `minibrain-agent:` prefix). Ask if the match is ambiguous; don't invent links.
- HANDOFF — A queued or rejected cross-session send (`accepted: false`, `message_pending` or an unconfirmed peer `message`) leaves the handoff undelivered. Keep the task open until delivery succeeds.
- PEERS — `agent_session_link` reaches only agents in this app. Reach agents in T3 Code or another app through the installed map's bridge (`--bridge-send`, per its `TASKS.md`).

Overseer role only:
- HOME — Keep coordination memory separate from lanes' working files. Oversight links grant no file-edit authority.
- ACCESS — Use granted links. If unlinked and eligible, use `become_overseer` when available; otherwise request access. Never bypass missing links or tools.
- CREATE — Create authorised lanes with `create_lane`; specify the target `workspace` when different from yours.
- TRACK — In existing memory: lane/task, last verified state/date, next action/owner and decisions. No duplicate ledger.
- FLOW — For linked lanes, wait when the result is needed now; otherwise rely on enabled Auto-wake. Idle ≠ complete: verify the outcome.
- SNOOZE — For noisy linked lanes you aren't actively monitoring, use `snooze_auto_wake`. Exact attention requests can bypass it. Clear the snooze when dispatching work or needing updates; renew after expiry only if the lane is still noisy.
</rpce_tooling_guidance>
