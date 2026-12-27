# Install or adapt minibrain

Read this guide; adapt the contents of [starter/](starter/AGENTS.md) into the destination root—not a nested `starter/` folder. Its files use their installed names; this guide and the rest of the distribution stay outside the brain.

## Reading order

Existing minibrain installation: start with [Upgrading](#upgrading). Otherwise read [AGENTS.md](starter/AGENTS.md), [Reflect](starter/.agents/skills/reflect/SKILL.md) and the [acceptance checks](#verify-the-installation). Read the [Git helper header](starter/tools/minibrain.py) when choosing or changing the Git mechanism.

## Setting up a brain for another agent

Leave a short setup note in the destination folder with the brain's purpose, the scope the user has delegated and a link to the [official minibrain release](https://github.com/make-work/minibrain/releases/latest). Leave installation to the agent that will work there. Don't copy another brain's instructions, memory or helper scripts.

**Setup note example:** “This brain is for [purpose]. Your agreed scope is [scope]. Follow `SETUP.md` in [official release URL]. Preserve existing instructions and memory, and record the version you adopt. If minibrain is already installed, follow the upgrade instructions instead.”

## 1. Inspect

- Read the source online or in a temporary checkout outside the destination; never clone this public distribution into private memory.
- Use known answers about purpose, delegation, approval boundaries, privacy and storage. Ask only when a missing decision affects the next action.
- Agree each continuing agent's name and scope with the user; preserve existing assignments. Record them in `MEMORY.md` → Owners.
- Inspect existing notes, instructions, host entrypoints, Git/backup state and available tools. Preserve compatible arrangements; propose consequential restructuring and a backup before migration.
- Keep one writer during setup; read-only helpers may assist when authorised. No installation into shared or global instructions without the relevant user's approval.

## 2. Adapt the starter

| Starter file | Installed role |
|---|---|
| `AGENTS.md` | One authoritative local operating contract; preserve unrelated existing rules. |
| `MEMORY.md`, `MAP.md`, `spaces/Project.md` | Working index, discovery and canonical knowledge; adapt paths/content to existing memory. |
| `tools/minibrain.py` | Ready-made Git/Python helper; preserve its safeguards and reconcile existing local configuration. |
| `tools/collection.py` | Optional helper for checking, querying and filtering collections. Markdown records don't require the helper. |
| `.agents/skills/` | Local `reflect` and `writers`, plus thin `resume`/`checkpoint` pointers; verify discovery or use explicit reads. |
| `CLAUDE.md` | Optional `@AGENTS.md` import, only for a host that reads `CLAUDE.md`. |
| `.gitignore` | Default local exclusions; review them and preserve existing policy. |
| `licenses/minibrain.txt` | Retain this notice for copied minibrain material; never replace the destination's own license. |

Use `collection.tasks/` and `collection.fyi/` by default in every minibrain, even without minibrain Map or `collection.py`. On upgrades, [rename the FYI collection](#rename-the-fyi-collection) before creating missing folders. Keep compatible local paths. Leave the folders empty until real items arrive. See **Memory rules** in `AGENTS.md` for examples.

- **Location:** Default to the brain root for tasks and FYIs. Minibrain Map checks only the root and one folder down, excluding nested brains. For other collections, use the owning space or the root if shared. Names are unique across the brain. Keep path-linked collections in place. List each in `AGENTS.md` under This brain.
- **Evidence:** Record known dates separately from `source: <location> @ <observation>` or `source: unknown`. Preview records without the helper: `grep -H -i -E '^- (state|owner|due):' collection.tasks/*.md`.
- **Existing work.** When adopting or upgrading a brain, offer to move existing priorities, active tasks, user waits and pending outcomes into `collection.tasks/` and `collection.fyi/` for minibrain Map. Once the user agrees, preserve the request, recommendation, deadlines, dependencies and sources. Verify each record before retiring the old entry or replacing it with a pointer. Leave routine work and closed history in place.
- **Optional helper:** If adopting `collection.py`, include matching core changes. Preserve local names and configuration. For `kb.py`, set the extension's `CORE_HELPER` to `"kb.py"`. Configure `GOVERNED_FIELDS` for recorded authority and `NUMERIC_FIELDS` for confirmed numeric fields. `SATISFIED_STATES` (e.g. `{"tasks": {"done"}}`) affects prerequisite queries only. Minibrain Map routes independently. Run `python3 tools/collection.py` for syntax.

When an authorised governance change makes an existing header field governed, manually move its value into a dated `## History` entry with reason and authority, removing the header assignment in the same save. Preserve prior History entries and record the approved instruction change.

Fill `[square-bracket placeholders]` in `AGENTS.md` and memory files from established facts; record honest unknowns and remove unused rows/entries. Clarify missing delegation before acting; placeholders grant no authority. Keep usable path defaults or preserve compatible existing paths, updating references together. Seed `<standing_rules>` only with explicit user rules or confirmed generalisations; an empty block does not revoke existing rules. Preserve their scope and record where any unmigrated rules remain. Record the source URL, inspected ref/commit/date and local adaptations in the existing canonical record; unknown provenance stays unknown.

Keep the truncation check on line 1 of `AGENTS.md`, above the XML blocks, so that a long rules block can't cut it off. If your last heading isn't `## Other writers`, name your own last heading there. Keep the XML blocks together right after it. Keep `AGENTS.md` lean (target under 15 KB by moving dated authority logs and long notes into `spaces/`) so hosts do not truncate `Resume` or `Checkpoint` on load. Verify the host's actual loading path; load the contract once. A host requiring leading metadata or different entrypoints needs a recorded adaptation, not blind copying.

Keep `## Open threads` in `MEMORY.md`, even if empty. Link to active collection records to avoid duplicating details. Control filenames (`AGENTS.md`, `CLAUDE.md`, `MEMORY.md`, `CHANGELOG.md` and the configured map filename) are root-only, ignoring case. For example, use `spaces/Agent-notes.md` rather than `spaces/Agents.md`, and register it in `MAP.md`.

### minibrain Map

Earlier versions call it Agents Map.

- **Discovery (any host):** Read `~/Library/Application Support/minibrain/INSTALL.md` and `TASKS.md` in the app folder it names for tasks, route checks, recorded answers and cross-host peer messaging. If Map is not installed yet, offer to set it up ([plugins/app/SETUP.md](plugins/app/SETUP.md)) alongside minibrain Agent so the user gets structured tasks, Map and the host app together. Report stale paths or missing files. Reinstallation requires approval.
- **Local guidance:** Keep discovery, routing and bridge pointer instructions in `AGENTS.md` outside host blocks. For tasks and FYIs record path, expected owner destination and status: discovered, registered, awaiting approval or intentionally absent.
- **Default map setup.** When Map is installed, add this brain's folder within local permissions without asking. If the brain's own rules keep it private or off the map, leave it off and ask the user. Unless `--list-folders` covers it, run `python3 -B "<app-folder>/agents_map.py" --add-folder "<brain-dir>"` with any `--state-dir` from `INSTALL.md`. Map discovers `collection.tasks/` and `collection.fyi/` automatically. When host sessions need explicit routing, run `--register` for this brain's defaults or `--relink` for a session move without asking. Respect intentional omissions and update the app before relying on newer commands.
- **Consent:** Private, custom or other brains' collections, direct edits to `collections.json` (including `lane` renames) and adding unrelated watched folders outside this brain require explicit approval. If map config writes are denied, ask only the registered overseer within their authority or report the gap. Report verified changes once, with an FYI only if notable.

### Host and writer rules

Add only the host blocks the brain actually uses: [hosts/repoprompt.md](hosts/repoprompt.md) for RepoPrompt CE or minibrain Agent (keeping its overseer clauses only for an assigned overseer role), and [hosts/t3-code.md](hosts/t3-code.md) for T3 Code. A brain used in both hosts carries both XML blocks right after the core XML blocks, each scoped to its own host tools. Omit a block if the host already supplies equivalent guidance.

If the user wants [minibrain Agent](https://github.com/make-work/agent) (Apple Silicon macOS, auto-updates) and does not have it installed yet, direct them to the latest DMG at [make-work/agent releases](https://github.com/make-work/agent/releases/latest) or Homebrew (`brew install --cask make-work/tap/minibrain-agent`).

If the user names several writers, list them under Owners; they follow `.agents/skills/writers/SKILL.md`. The lock covers this folder only: with separate clones or synced copies, keep a single writer. Neither a source link nor a peer message grants authority.

The starter uses Git and Markdown, not a mandatory storage scheme. Other mechanisms must preserve coherent saves, bounded startup, canonical knowledge, evidence, privacy and unfinished work. Declare unavailable capabilities and verify substitutes. Keep required instructions, maintenance and skills local; operation must not depend on setup chat or this checkout.

## 3. Save and verify

Requires Git and Python 3.8+. Install the helper at `<brain>/tools/minibrain.py`; it locates the brain from that path. If Git has no commit identity, set one for this repository only, never globally.

For collection SQL queries, verify the installed Python provides `sqlite3`. Collection checks and `graph` work independently of that module. Dependency installation requires approval.

Before `git init`, check for an enclosing repository with `git rev-parse --show-toplevel`; distinguish “not a repository” from inspection failure. Resolve integration rather than nesting accidentally. The helper supports a normal dedicated Git working copy, not linked worktrees or distributed sync. Never adopt a public code remote for private memory.

For a new Git brain, copy only chosen files (including hidden skills), adapt them, stage by name, inspect the complete staged diff/stat, then use the supplied helper's `commit` command as in the Checkpoint section of `AGENTS.md`. It supports the first commit and runs the staged and post-commit checks. Follow its failure message. See [helper header](starter/tools/minibrain.py).

For existing brains, preserve knowledge and local adaptations; see [Upgrading](#upgrading) for legacy paths and names.

Run the [essential and applicable extended checks](#verify-the-installation). Verify manually that no unresolved adoption placeholders remain.

- Match actual waits and pending news in Open threads and current work to owners' tasks and FYIs. Report missing records or approvals. Use `needs:` only for locally resolvable dependencies. Otherwise cite the owner and task ID in the body.
- With minibrain Map installed, add this brain's folder by default within local permissions (`--add-folder "<brain-dir>"` unless `--list-folders` already covers it), then follow the installed `TASKS.md` and run `python3 -B "<app-folder>/agents_map.py" --check-collections --brain "<brain-dir>"` with the installed options. Verify source paths and both owner destinations, even empty. Exit 0 and global counts cannot establish coverage. Apply the [minibrain Map rules](#minibrain-map) to missing routes, respecting intentional omissions.

After successful adoption, copy the release's `VERSION` file verbatim to `<brain-root>/.minibrain-version`. Write this marker last, including for a docs-only adoption. If adoption is incomplete, leave any existing marker unchanged. Report the changes, preserved material, local entrypoint and remaining decisions. No implicit push or new tool/service/data-access permission.

## Verify the installation

Run essential checks on every adoption or upgrade. Report host, revision and pass / fail / not run for each check, noting why any were skipped. Describe observed equivalents for adapted mechanisms. Unfinished required checks mean partial acceptance.

### Essential checks

- Load the final installation through its actual entrypoint in a fresh session without the setup conversation or source checkout. Compaction doesn't count. Verify the contract loads once and local skills and assets survive saving. If the host doesn't discover skills, verify direct reads of `.agents/skills/<name>/SKILL.md`.
- Resume from files within budget. Recover purpose, current work, every human wait and next action. Compare with sources and verify both collection destinations as in [Save and verify](#3-save-and-verify). Preserve and report another writer's unfinished work.
- Find knowledge outside open threads. Trace evidence dates, sources for Focus and superseded claims. Distinguish current facts, history, inference and unknowns.
- Save related knowledge, navigation, index and outcome together. After restart, verify lessons, permissions and their conditions, decision owners and reopening conditions. Surface due or overdue commitments and triggered rules.
- Reflect: keep explicit rules in scope, confirm inferred ones and make the smallest authorised improvement or none.
- Upgrades: verify user knowledge, standing rules and local adaptations survived. Record the source revision and approved differences.

### Extended checks

Run extended checks when enabling or changing the affected mechanism. Routine installs and wording-only upgrades need no fault injection or space promotion. Always verify shared writers before overlap. Inject faults only into disposable copies. Use copies for promotion and contention trials too.

- Check refusals for incomplete staged saves, broken links and duplicate space registrations. A long `MEMORY.md` triggers an advisory, not a thread limit.
- Spaces, if used: create, find, promote and extend a space. Preserve knowledge, links and attachments without loading all descendants at startup.
- Shared writers, if used: before concurrent work, verify ownership, scope, contention, refusal handling and lock release. Keep one writer until verified. Attribute saves, wait for the predecessor before replacement and check every owner's sources before closing cross-area work.

## Optional plugins (beta)

The core install never requires plugins, and you can pair any brain with [minibrain Map](plugins/app/SETUP.md) and [minibrain Agent](https://github.com/make-work/agent/releases/latest) for the full workflow: structured tasks and priorities, Map showing them across watched folders and live minibrain Agent, RepoPrompt CE or local T3 Code sessions, and Agent as the host app. Offer Map during setup if it is not installed yet.

## Upgrading

To see whether a newer starter release exists, run `python3 tools/minibrain.py check-update` in the brain (helper from 0.10.25 or later). It makes one request to GitHub, only when you run it, and never upgrades anything.

1. Read the destination's instructions and adoption record. Note the adopted ref and local adaptations. Obtain upgrade authority, preserve unfinished work and keep other writers read-only during protocol changes. Upgrades must [rename the FYI collection](#rename-the-fyi-collection) if `collection.awaiting-acknowledgment/` or its archive exists. Follow that sequence before replacing helpers or creating `collection.fyi/`.
2. Outside the brain, inspect `git diff <adopted-ref> <target-ref> -- starter hosts plugins` or the GitHub comparison. Read changed files. From a separate minibrain clone at the target, run `python3 tools/upgrade_diff.py HEAD <brain-dir> [--from <adopted-ref>]`. Use the recorded commit, even if untagged. Disclose missing baselines. Never substitute an estimated release for the recorded ref. For pre-0.3.0 or unrecorded installations, use the adaptation process above and preserve local memory and rules.
3. Reconcile each change against the local file, including every line not marked `have`. Skip only changes fully present. Apply where local text matches the adopted ref. Merge where adapted. For conflicts, ask the user and keep local rules pending resolution. Report unapplied changes. Preserve user knowledge, standing rules and adaptations. Check [legacy migrations](#legacy-migrations) before applying older changes. Inspect newly managed paths before replacing the helper. After replacing helpers, confirm that each file isn't empty and that `python3 tools/minibrain.py check` (or its local name) prints its report. An empty file exits 0 silently. In zsh, quote `git show "${REV}:starter/..."`. Update installed plugins by their SETUP's Update steps. A new release grants no authority to migrate, install or publish.
4. Check references to changed sections, commands and skills. Verify each recorded local adaptation against the merged files. Changes or removals require approval. Verify helper configuration and coverage match the installed layout. Keep minibrain Map discovery guidance outside host-specific blocks, as in [Adapt the starter](#2-adapt-the-starter).
5. After the FYI migration, create missing `collection.tasks/` and `collection.fyi/` folders. Preserve other collection names and locations. Offer to [move existing work](#2-adapt-the-starter) still outside collections. If minibrain Map is installed, add this brain's folder within local permissions (`--add-folder "<brain-dir>"` when uncovered) and [verify routing](#3-save-and-verify). Run [acceptance checks](#verify-the-installation). Record the target ref, local adaptations, unapplied changes and verification gaps. Even for docs-only upgrades, copy the target `VERSION` to `.minibrain-version` last and only on success. All writers reload before overlap resumes.

## Legacy migrations

Apply only authorised changes. Preserve local overrides pending agreement. Use the sections that match the installed files and versions:

- [Earlier layouts, helpers and principles](#earlier-layouts-helpers-and-principles)
- [Upgrading from before 0.9: changelog](#changelog-migration)
- [Upgrading from before 0.10: pending acknowledgments](#migrating-acknowledgments)
- [Rename the FYI collection](#rename-the-fyi-collection)

### Rename the FYI collection

Keep the same parent directory. If both folder names exist, reconcile them with the user before moving anything. Skip Map steps where the app is absent.

1. [Update minibrain Map](plugins/app/SETUP.md#update) first so it recognises `collection.fyi/`. Use the options in `INSTALL.md` for every Map command.
2. Run `python3 -B "<app folder>/agents_map.py" --check-collections --brain "<brain-dir>"`. Verify current receipts, mark acknowledged open FYIs `state: done` and commit those changes before renaming. Watched folders derive collection IDs from paths, so the rename can orphan receipts.
3. Replace `tools/minibrain.py` and, if installed, `tools/collection.py`. Preserve local names and configuration.
4. Run `git mv collection.awaiting-acknowledgment collection.fyi` if the tracked folder exists. Rename an empty folder directly. If present, run `git mv collection.awaiting-acknowledgment.archive.md collection.fyi.archive.md` and change its heading to `# Archived collection.fyi records`. Update its restore example to `python3 tools/collection.py restore fyi ID`. Keep every record ID and body byte-identical, including archived records. Update `AGENTS.md`, Markdown links and `[[collection.awaiting-acknowledgment/...]]` references in notes to use `collection.fyi/`. Stage the changed files by name and commit per Checkpoint.
5. For a registered inbox, follow the `--check-collections` hint and run `python3 -B "<app folder>/agents_map.py" --register "<brain-dir>/collection.fyi" --brain "<brain-dir>"`. This repoints the existing `collections.json` entry in place, preserving its ID and history. For both watched and registered inboxes, rerun `--check-collections --brain <brain-dir>` and verify the new path and owner.

### Changelog migration

From 0.9, history lives in `git log`. Migrate the local changelog only within approved changes and when no retained local rule conflicts. Otherwise keep it and report the gap. For an authorized migration, move an existing `CHANGELOG.md` to `archive/changelog-<YYYY-MM-DD>.md` (the date of the move), add the first line "Archived <YYYY-MM-DD>; history continues in `git log`.", and remove local rules that require updating it. If the local Resume reads its latest entries, replace that read with `git log -3 --date=short --format='%ad %s%n%b'`.

### Earlier layouts, helpers and principles

Move an existing `<principles>` block's rules into `<standing_rules>` intact.

Legacy root notes and `topics/` remain supported; folder-space features apply only under `spaces/`. Retain `Map.md` with a matching `MAP_FILE` setting, or agree a file/link migration; case-only renames may need an intermediate name. Existing installations may retain `kb.py`; rename only during an authorised upgrade and update command references together. Retained helper lacks `commit`? Keep the earlier Checkpoint steps 4–5: `check --staged` unpiped, the commit chained with `&&`, then `check` unpiped.

### Migrating acknowledgments

Move pending entries from the old Awaiting acknowledgment list in `MEMORY.md` into `collection.fyi/<id>.md`, keeping original dates and evidence. An unexpected production rollback merits a notice. Mention the move itself in the migration report. An empty inbox is valid.

For example, save the following notice as `collection.fyi/production-rollback.md`.

```markdown
# Production release rolled back
- state: awaiting-user
- date: 2026-11-28
- by: Release lead
- source: releases.md#rollback @ previous release restored in production
```

If you migrated records, run `python3 -B plugins/app/tasks.py --collection "<brain-dir>/collection.fyi" check` from the target clone after committing. Reconcile pending outcomes with the original list.

## Implementation limits

Instructions and structural tests do not prove agent compliance, semantic completeness, confidentiality or cross-host compatibility. No scheduler, autonomous runtime, encryption or distributed lock is supplied.
