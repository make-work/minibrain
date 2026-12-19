---
name: reflect
description: Record standing instructions, ground rules, preferences, corrections, lessons and anything the user asks to remember. Review recurring friction, changed guidance or requests for reflection.
---

# Reflect

Read local instructions and relevant memory. Make the smallest useful authorized change or none. Add process only for safety or to correct an observed failure. Propose anything outside your authority.

## Standing rules

Keep one `<standing_rules>` block in `AGENTS.md`. Add a rule there only if it applies across unrelated tasks and an agent could act incorrectly before reaching it elsewhere. One rule per bullet, with scope and conditions, no examples. An empty block doesn't revoke existing rules.

Record explicit directions and preferences. Keep subject-specific preferences with the subject or procedure. Reconcile conflicts and confirm inferred generalisations before adoption.

Keep evidence, rationale and supersession in canonical memory. Routine capture need not wait for reflection. Permission and procedure changes retain normal approval and writer safeguards. Communicate changed constraints before affected writers resume dependent work.

## Destinations

If the user asks to remember something or a future agent needs it, save it now. Otherwise stop. Use the applicable home below or create a note if none fits. Link rather than duplicate. Identify what a changed decision replaces.

- Authority and permissions: **Authority and privacy** in `AGENTS.md`. Writer assignments: **Owners** in `MEMORY.md`.
- Next actions and waits: Open threads, with source links. Update your task or forward the answer to its owner. Update Focus when priorities change.
- Tasks and notable unacknowledged outcomes: use the task and FYI collections from the first real item per `AGENTS.md`, regardless of size or helper installation.
- Approved steps and task-specific preferences: local procedure or skill. Include the trigger, evidence and limits of a learned remedy or link to the lesson.
- Facts, decisions and reasons: subject note or existing collection record.

## Navigation and structure

For new, moved or hard-to-find material, check the route from `AGENTS.md`. Fix missing or stale pointers in the nearest reachable index or note. State when to follow them. Add a root pointer only if no reachable index fits. Recheck only changed routes.

For duplicated or scattered information, propose the smallest change that addresses the problem. Include examples, affected records and the new lookup path. Preserve records and incoming links. Restructure or migrate only with approval.

- Several related notes needing an entry point: propose a space under `spaces/` or its local equivalent.
- Other items needing individual status or filtering: propose a collection. If filtering, dependencies or multi-agent updates strain plain notes, propose the optional `tools/collection.py` helper. Installation requires approval.
- Crowded collection: if installed and authorized, archive closed records with `tools/collection.py archive`; restore reopened work.

Save durable changes through local Checkpoint. Skip it if nothing durable changed. No reflection diary.
