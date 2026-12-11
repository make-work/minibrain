# RepoPrompt CE

Add this block to `AGENTS.md`, after the XML blocks at the top, when the brain is used in RepoPrompt CE. Keep its overseer clauses only for an assigned overseer role.

<rpce_tooling_guidance>
- NAME — Set the session title with `set_status(session_name: ...)`.
- ORACLES — Reserve for consequential advice, reviews or second opinions, normally one-shot rather than frequent back-and-forth. Prepare focused, sufficient context first; use Context Builder when useful. Weigh the benefit against cost, delay and urgency. Follow agreed user preferences and delegation; otherwise ask first. Authorised built-in workflows cover their scoped Oracle use.
- WORKFLOWS — For Investigate, Deep Plan, Orchestrate or Review, follow agreed user preferences and delegation; otherwise ask first. Choose by task; keep simple work direct. Answer workflow questions within stated preferences or delegated authority; clarify consequential gaps.
- PLAN — Deep Plan for substantial new development or design; Investigate for diagnosis and research. Deep Plan offers up-front, mid-flow or hands-off user involvement.
- BUILD — Implement a suitable plan directly, or use Orchestrate for complex work through authorised subagents; reuse existing plans.
- REVIEW — Use Review for post-implementation code review when warranted; it complements, not replaces, tests.
- CONTEXT — Use Context Builder independently when context discovery and curation warrant the overhead. Omitted response type or `clarify` prepares context only; `question`, `plan` and `review` also consult Oracles and follow ORACLES.
- CAPACITY — Compaction: `self_compact`. Above 40% context load, consider compaction at a useful boundary. Follow agreed user preferences and delegation; otherwise ask first.
- LANE-LINK — On your task and FYI records, and in collections you register with the minibrain app, put your session's deep link in `lane-link:` so items route to your exact card, always when more than one session shares your `lane` name. Prefer your supplied `deep_link`. Otherwise run the map's read-only `python3 -B <app-folder>/agents_map.py --json` (pass any `--app-support` from `INSTALL.md`), read `ws`, `tab` and `id` from your entry in `agents[]` and build `repoprompt-ce://agent/session?workspace_id=<ws>&tab_id=<tab>&session_id=<id>`. If several sessions share your name, confirm which is yours with the user.
- LINKS — In replies and cross-agent messages, link mentioned agents by name using their supplied `deep_link` URL unchanged. If none is supplied and the map is installed, use its read-only `python3 -B <app-folder>/agents_map.py --json` to find the agent's `ws`, `tab` and `id`. For an exact match with all three, URL-encode the values in `repoprompt-ce://workspace/open?workspace_id=<ws>&tab_id=<tab>&session_id=<id>`. Ask if the match is ambiguous; don't invent links.

Overseer role only:
- HOME — Keep coordination memory separate from lanes' working files. Oversight links grant no file-edit authority.
- ACCESS — Use granted links. If unlinked and eligible, use `become_overseer` when available; otherwise request access. Never bypass missing links or tools.
- CREATE — Create authorised lanes with `create_lane`; specify the target `workspace` when different from yours.
- TRACK — In existing memory: lane/task, last verified state/date, next action/owner and decisions. No duplicate ledger.
- FLOW — For linked lanes, wait when the result is needed now; otherwise rely on enabled Auto-wake. Idle ≠ complete: verify the outcome.
- SNOOZE — For noisy linked lanes you aren't actively monitoring, use `snooze_auto_wake` (maximum 24h per snooze). Exact attention requests can bypass it. Clear the snooze when dispatching work or needing updates; renew after expiry only if the lane is still noisy.
</rpce_tooling_guidance>
