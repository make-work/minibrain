# RepoPrompt CE

Add this block to `AGENTS.md`, after the XML blocks at the top, when the brain is used in RepoPrompt CE. Keep its overseer clauses only for an assigned overseer role.

<rpce_tooling_guidance>
- NAME — Call `set_status(session_name: "<Name>")` immediately on startup, when assigned a name (e.g. "You are CEO"), or whenever the current name differs. Pass the exact agent name only, with no extra text, and keep it across tasks.
- ORACLES — For consequential advice or review, normally one focused request. Follow agreed user preferences and delegation; otherwise ask first. Authorised built-in workflows cover their scoped Oracle use.
- WORKFLOWS — For Investigate, Deep Plan, Orchestrate or Review, follow agreed user preferences and delegation; otherwise ask first. Keep simple work direct. Answer workflow questions only within that scope. Clarify consequential gaps. Subagents require authorisation. Review does not replace tests.
- CONTEXT — Context Builder: omit `response_type` or use `clarify` for context only. `question`, `plan` and `review` also invoke Oracles; apply ORACLES.
- CAPACITY — For `self_compact`, follow agreed user preferences and delegation; otherwise ask first.
- LANE-LINK — Use your exact session URL (see LINKS) in `lane-link:` on your tasks, FYIs and registry entries, including when names overlap.
- LINKS — In replies and cross-agent messages, link mentioned agents by name using their supplied `deep_link` URL unchanged. If none is supplied and the map is installed, use its read-only `python3 -B <app-folder>/agents_map.py --json` (with applicable options from `INSTALL.md`) to find the agent's `ws`, `tab` and `id`. For an exact match with all three, URL-encode the values in `repoprompt-ce://workspace/open?workspace_id=<ws>&tab_id=<tab>&session_id=<id>`. Ask if the match is ambiguous; don't invent links.
- HANDOFF — A queued or rejected cross-session send (`accepted: false`, `message_pending` or an unconfirmed peer `message`) leaves the handoff undelivered. Keep the task open until delivery succeeds.

Overseer role only:
- HOME — Keep coordination memory separate from lanes' working files. Oversight links grant no file-edit authority.
- ACCESS — Use granted links. If unlinked and eligible, use `become_overseer` when available; otherwise request access. Never bypass missing links or tools.
- CREATE — Create authorised lanes with `create_lane`; specify the target `workspace` when different from yours.
- TRACK — In existing memory: lane/task, last verified state/date, next action/owner and decisions. No duplicate ledger.
- FLOW — For linked lanes, wait when the result is needed now; otherwise rely on enabled Auto-wake. Idle ≠ complete: verify the outcome.
- SNOOZE — For noisy linked lanes you aren't actively monitoring, use `snooze_auto_wake`. Exact attention requests can bypass it. Clear the snooze when dispatching work or needing updates; renew after expiry only if the lane is still noisy.
</rpce_tooling_guidance>
