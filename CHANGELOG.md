# Changes

Upgrading: [procedure](SETUP.md#upgrading). Each row lists changed `starter/` files relative to its linked predecessor; unlisted files are unchanged for that comparison. For upgrades across releases, compare the adopted ref directly with the target.

| Release | Changed in `starter/` |
|---|---|
| [0.10.41](https://github.com/make-work/minibrain/compare/v0.10.40...v0.10.41) | Nothing. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.40](https://github.com/make-work/minibrain/compare/v0.10.39...v0.10.40) | Nothing. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.39](https://github.com/make-work/minibrain/compare/v0.10.38...v0.10.39) | Nothing. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.38](https://github.com/make-work/minibrain/compare/v0.10.37...v0.10.38) | Nothing. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.37](https://github.com/make-work/minibrain/compare/v0.10.36...v0.10.37) | Nothing. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.36](https://github.com/make-work/minibrain/compare/v0.10.35...v0.10.36) | `AGENTS.md`: Checkpoint step 3. `tools/minibrain.py`: take the helper whole. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove) first. |
| [0.10.35](https://github.com/make-work/minibrain/compare/v0.10.34...v0.10.35) | Nothing. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.34](https://github.com/make-work/minibrain/compare/v0.10.33...v0.10.34) | Nothing. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.33](https://github.com/make-work/minibrain/compare/v0.10.32...v0.10.33) | `AGENTS.md`: Authority and privacy, Memory rules (Tasks, the new Cards for the user, Closing and minibrain Map), Other writers, Resume and Checkpoint. Review [hosts/repoprompt.md](hosts/repoprompt.md) (PEERS) if used. If you use minibrain Map, [update it](plugins/app/SETUP.md#update-stop-remove) first. |
| [0.10.32](https://github.com/make-work/minibrain/compare/v0.10.31...v0.10.32) | `AGENTS.md`: Memory rules (Agents Map). If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) first. |
| [0.10.31](https://github.com/make-work/minibrain/compare/v0.10.30...v0.10.31) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.30](https://github.com/make-work/minibrain/compare/v0.10.29...v0.10.30) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.29](https://github.com/make-work/minibrain/compare/v0.10.28...v0.10.29) | `AGENTS.md`: Memory rules (Agents Map, and one sentence removed from Tasks). If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) first. |
| [0.10.28](https://github.com/make-work/minibrain/compare/v0.10.27...v0.10.28) | `AGENTS.md`: Authority and privacy, and Memory rules (Tasks and Closing). If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) first. Remove any local rule that asks for `reply: chat-only`. |
| [0.10.27](https://github.com/make-work/minibrain/compare/v0.10.26...v0.10.27) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.26](https://github.com/make-work/minibrain/compare/v0.10.25...v0.10.26) | `AGENTS.md` (This brain and Memory rules), `tools/minibrain.py` and `tools/collection.py` if installed. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) first. Follow [Rename the FYI collection](SETUP.md#rename-the-fyi-collection) to check receipts before moving records and repoint any registration afterwards. |
| [0.10.25](https://github.com/make-work/minibrain/compare/v0.10.24...v0.10.25) | `AGENTS.md`: This brain, Memory rules, Resume and Checkpoint. Also move the truncation check to line 1 by hand, because `upgrade_diff.py` shows it as `have`, and name your own last heading there if it differs. `tools/minibrain.py`: take the helper whole. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) before adopting the new starter guidance, because map card fields, registration rules and map checks are no longer in `AGENTS.md`. |
| [0.10.24](https://github.com/make-work/minibrain/compare/v0.10.23...v0.10.24) | `AGENTS.md`: This brain, Memory rules (default collections) and Checkpoint (default `--add-folder` map setup). `SETUP.md`, `plugins/app/SETUP.md` and `plugins/app/TASKS.md` now make collections and adding the brain folder to Agents Map default during setup, and offer priority migration from other memory formats or older brains. |
| [0.10.23](https://github.com/make-work/minibrain/compare/v0.10.22...v0.10.23) | Nothing. Setup guides and `README.md` now include Minibrain Agent install links (latest DMG and Homebrew cask). |
| [0.10.22](https://github.com/make-work/minibrain/compare/v0.10.21...v0.10.22) | `AGENTS.md`: truncation check, Memory rules (self-contained cards, `preview:`, `impact:`, `stakes: high`, `--answers` verification) and Resume (app answer notices). Review [hosts/repoprompt.md](hosts/repoprompt.md) (Minibrain Agent + `--json` `deep_link`) and the new [hosts/t3-code.md](hosts/t3-code.md) if used. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) and rerun `python3 -B agents_map.py --login-item on` on existing macOS login-item installs so launchd applies interactive scheduling. |
| [0.10.21](https://github.com/make-work/minibrain/compare/v0.10.20...v0.10.21) | `AGENTS.md`: Memory rules (Timing, Delivery, Waiting on others and Updates) and Resume (Session name). Review the [RepoPrompt profile](hosts/repoprompt.md) for NAME and HANDOFF if used. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) for active work in Backlog, subgroup views, optional T3 Code and Minibrain Agent support, and the matching `TASKS.md` reference. |
| [0.10.20](https://github.com/make-work/minibrain/compare/v0.10.19...v0.10.20) | `AGENTS.md`: Memory rules (Tasks visual formats pointer). If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) for Focus Stage, rich decision cards, pasted screenshots and the matching `TASKS.md` reference. |
| [0.10.19](https://github.com/make-work/minibrain/compare/v0.10.18...v0.10.19) | `AGENTS.md`: Memory rules (Tasks, Timing and Delivery). If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) for the matching `TASKS.md` reference. |
| [0.10.18](https://github.com/make-work/minibrain/compare/v0.10.17...v0.10.18) | `spaces/Project.md` (repository URL only; no brain upgrade needed). If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.17](https://github.com/make-work/minibrain/compare/v0.10.16...v0.10.17) | `AGENTS.md`, `.agents/skills/reflect/SKILL.md`, `tools/minibrain.py` and `tools/collection.py` (both helpers: documentation only). Review the [RepoPrompt profile](hosts/repoprompt.md) if used. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) first. |
| [0.10.16](https://github.com/make-work/minibrain/compare/v0.10.15...v0.10.16) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.15](https://github.com/make-work/minibrain/compare/v0.10.14...v0.10.15) | `AGENTS.md`: Track work as it changes. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) before adopting the new starter guidance. |
| [0.10.14](https://github.com/make-work/minibrain/compare/v0.10.13...v0.10.14) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.13](https://github.com/make-work/minibrain/compare/v0.10.12...v0.10.13) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.12](https://github.com/make-work/minibrain/compare/v0.10.11...v0.10.12) | `AGENTS.md`: Track work as it changes. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) before adopting the new starter guidance. Older apps read `now:` switch words as prose. No bulk migration needed. |
| [0.10.11](https://github.com/make-work/minibrain/compare/v0.10.10...v0.10.11) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.10](https://github.com/make-work/minibrain/compare/v0.10.9...v0.10.10) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.9](https://github.com/make-work/minibrain/compare/v0.10.8...v0.10.9) | Nothing. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.8](https://github.com/make-work/minibrain/compare/v0.10.7...v0.10.8) | `AGENTS.md`: Memory rules and Checkpoint. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) before adopting the registration guidance. RepoPrompt CE users move the session-link recipe to [host guidance](hosts/repoprompt.md). |
| [0.10.7](https://github.com/crstdr/minibrain/compare/v0.10.6...v0.10.7) | `AGENTS.md`: Checkpoint. Follow [setup guidance](SETUP.md#3-save-and-verify) to verify task and FYI coverage; if using Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). RepoPrompt CE overseers can add SNOOZE from [host guidance](hosts/repoprompt.md). |
| [0.10.6](https://github.com/crstdr/minibrain/compare/v0.10.5...v0.10.6) | `AGENTS.md`: Memory rules. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) and follow [setup guidance](SETUP.md#2-adapt-the-starter). If you use RepoPrompt CE, replace the old MAP line with LINKS from [host guidance](hosts/repoprompt.md). |
| [0.10.5](https://github.com/crstdr/minibrain/compare/v0.10.4...v0.10.5) | `AGENTS.md`: Memory rules, Resume and Checkpoint. If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove). |
| [0.10.4](https://github.com/crstdr/minibrain/compare/v0.10.3...v0.10.4) | `.agents/skills/reflect/SKILL.md`: Destinations. |
| [0.10.3](https://github.com/crstdr/minibrain/compare/v0.10.2...v0.10.3) | Nothing. |
| [0.10.2](https://github.com/crstdr/minibrain/compare/v0.10.1...v0.10.2) | `AGENTS.md`: Resume and Checkpoint. `tools/minibrain.py`: take the helper whole. If you use RepoPrompt CE, update the NAME line in [host guidance](hosts/repoprompt.md). |
| [0.10.1](https://github.com/crstdr/minibrain/compare/v0.10...v0.10.1) | Nothing. If you use the [app](plugins/app/SETUP.md#update-stop-remove), update it and replace the MAP line in your [RepoPrompt CE guidance](hosts/repoprompt.md). |
| [0.10](https://github.com/crstdr/minibrain/compare/v0.9.1...v0.10) | `AGENTS.md`: Awaiting acknowledgment, Resume and Checkpoint step 2. `MEMORY.md`: [move pending acknowledgments](SETUP.md#migrating-acknowledgments) to `collection.awaiting-acknowledgment/`. |
| [0.10-alpha.5](https://github.com/crstdr/minibrain/compare/v0.10-alpha.4...v0.10-alpha.5) | nothing. |
| [0.10-alpha.4](https://github.com/crstdr/minibrain/compare/v0.10-alpha.3...v0.10-alpha.4) | nothing. |
| [0.10-alpha.3](https://github.com/crstdr/minibrain/compare/v0.10-alpha.2...v0.10-alpha.3) | `AGENTS.md` Memory rules (Awaiting acknowledgment), Resume and Checkpoint step 2; `MEMORY.md` drops its Awaiting acknowledgment section. Move existing entries into `collection.awaiting-acknowledgment/`. |
| [0.10-alpha.2](https://github.com/crstdr/minibrain/compare/v0.10-alpha.1...v0.10-alpha.2) | nothing. |
| [0.10-alpha.1](https://github.com/crstdr/minibrain/compare/v0.9.1...v0.10-alpha.1) | nothing. RepoPrompt CE block (`hosts/repoprompt.md`): new MAP line. |
| [0.9.1](https://github.com/crstdr/minibrain/compare/v0.9...v0.9.1) | nothing. The Agents Map demo and its fixes are outside `starter/`. |
| [0.9.1-alpha.1](https://github.com/crstdr/minibrain/compare/v0.9...v0.9.1-alpha.1) | nothing. The Agents Map demo is outside `starter/`. |
| [0.9](https://github.com/crstdr/minibrain/compare/v0.8...v0.9) | Since 0.8: the 0.9-alpha.2 changes (0.9-alpha.1 changed nothing in `starter/`). Follow [Upgrading](SETUP.md#upgrading). |
| [0.9-alpha.2](https://github.com/crstdr/minibrain/compare/v0.9-alpha.1...v0.9-alpha.2) | `AGENTS.md` throughout; `CLAUDE.md` is `@AGENTS.md` only; new `.agents/skills/writers/SKILL.md`; `.agents/skills/reflect/SKILL.md` Standing rules and Destinations; `tools/minibrain.py`: take the helper whole; `tools/collection.py` wording; `licenses/minibrain.txt` holder name; `CHANGELOG.md` removed. RepoPrompt CE guidance moves to `hosts/repoprompt.md`. Follow [Upgrading](SETUP.md#upgrading). |
| [0.9-alpha.1](https://github.com/crstdr/minibrain/compare/v0.8...v0.9-alpha.1) | nothing. Optional beta plugins are outside `starter/`. |
| [0.8](https://github.com/crstdr/minibrain/compare/v0.7.0...v0.8) | Since 0.7.0: `AGENTS.md` opening block (IMPROVE) and Checkpoint step 2; `CLAUDE.md` mirrors the opening block; `.agents/skills/reflect/SKILL.md` description and Principles; new `tools/upgrade_diff.py` (run from a clone, not installed). |
| [0.8-alpha.2](https://github.com/crstdr/minibrain/compare/v0.8-alpha.1...v0.8-alpha.2) | nothing; new `tools/upgrade_diff.py` (run from a clone, not installed) and SETUP → Upgrading step 2. |
| [0.8-alpha.1](https://github.com/crstdr/minibrain/compare/v0.7.0...v0.8-alpha.1) | `AGENTS.md` opening block (IMPROVE) and Checkpoint step 2; `CLAUDE.md` mirrors the opening block; `.agents/skills/reflect/SKILL.md` description and Principles. |
| [0.7.0](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.9...v0.7.0) | `tools/minibrain.py`: take the helper whole. From 0.6.1: the changed sections of `AGENTS.md`, `CLAUDE.md`'s opening block, `tools/minibrain.py` whole and the reflect skill's Destinations; `tools/collection.py` is optional. |
| [0.7.0-alpha.9](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.8...v0.7.0-alpha.9) | `tools/minibrain.py`: take the helper whole. |
| [0.7.0-alpha.8](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.7...v0.7.0-alpha.8) | `tools/collection.py` and `tools/minibrain.py`: take both helpers whole; `.agents/skills/reflect/SKILL.md` Destinations: one archive line. `AGENTS.md` `<rpce_tooling_guidance>`: NAME line. Brains without collection.py take tools/minibrain.py and the reflect line. |
| [0.7.0-alpha.7](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.6...v0.7.0-alpha.7) | `AGENTS.md` opening block, Authority and privacy, Resume step 3 and Checkpoint steps 4–5; `CLAUDE.md` mirrors the opening block; `tools/collection.py`: take the helper whole. |
| [0.7.0-alpha.6](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.5...v0.7.0-alpha.6) | `AGENTS.md` Checkpoint: express the reflection cue as explicit When/Do conditions and action. |
| [0.7.0-alpha.5](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.4...v0.7.0-alpha.5) | `AGENTS.md` Checkpoint: reflection invitation after a completed corrective save, unless timing is already agreed. |
| [0.7.0-alpha.4](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.3...v0.7.0-alpha.4) | `AGENTS.md` opening orientation and Resume step 3; `CLAUDE.md` mirrors the updated opening block. Helpers, memory layout and skills unchanged. |
| [0.7.0-alpha.3](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.2...v0.7.0-alpha.3) | `AGENTS.md` Authority and privacy, Memory rules, Resume and Checkpoint; `MEMORY.md`; `tools/minibrain.py`; `.agents/skills/reflect/SKILL.md` Destinations. Removes Watch and automatic attention output; retains instruction-only attention to commitments and clarifies delegation versus uncertainty. Collections unchanged. |
| [0.7.0-alpha.2](https://github.com/crstdr/minibrain/compare/v0.7.0-alpha.1...v0.7.0-alpha.2) | Core upgrade: `AGENTS.md` Authority and privacy, Memory rules (new Watch rule), Resume steps 2–3 and Checkpoint; `MEMORY.md` (new `## Watch`); `tools/minibrain.py` and `.agents/skills/reflect/SKILL.md` Destinations. Take the contract and core helper together. Then add `## Watch` to your `MEMORY.md` with a line for each open obligation: dated promise, decision owed, "when X, do Y" rule. Wording-only fixes in `tools/collection.py`. |
| [0.7.0-alpha.1](https://github.com/crstdr/minibrain/compare/v0.6.1...v0.7.0-alpha.1) | Core upgrade: `AGENTS.md` Checkpoint steps 3–5, `tools/minibrain.py` and `.agents/skills/reflect/SKILL.md` Destinations. Take the contract and core helper changes together, including in brains without collections. Optional: new `tools/collection.py`; use the matching core helper, setting `CORE_HELPER` to its local filename. |
| [0.6.1](https://github.com/crstdr/minibrain/compare/v0.6.0...v0.6.1) | nothing |
| [0.6.0](https://github.com/crstdr/minibrain/compare/v0.5.2...v0.6.0) | `AGENTS.md`: Checkpoint, Memory rules, Resume, `<rpce_tooling_guidance>`. `.agents/skills/reflect/SKILL.md`: Destinations |
| [0.5.2](https://github.com/crstdr/minibrain/compare/v0.5.1...v0.5.2) | `AGENTS.md`: Authority and privacy, `<rpce_tooling_guidance>` |
| [0.5.1](https://github.com/crstdr/minibrain/compare/v0.5.0...v0.5.1) | `AGENTS.md`: `<rpce_tooling_guidance>` |
| [0.5.0](https://github.com/crstdr/minibrain/compare/v0.4.2...v0.5.0) | `AGENTS.md`: Memory rules, Resume, `<communication_hygiene>` |
| [0.4.2](https://github.com/crstdr/minibrain/compare/v0.3.1...v0.4.2) | nothing |
| [0.3.1](https://github.com/crstdr/minibrain/compare/v0.3.0...v0.3.1) | `AGENTS.md`: Checkpoint |
| [0.3.0](https://github.com/crstdr/minibrain/compare/v0.2.0...v0.3.0) | new structure (contract, skills, helper, starter files): adapt per [SETUP.md](SETUP.md) |

## 0.10.41

This release changes only minibrain Map. Brains on 0.10.36 don't need an upgrade.

- Each chat now has four tabs: the conversation itself, Now, Backlog and FYI. They use the same symbols and colours as the agent's card on the map.
- Backlog holds open work and every other chat with that agent. Finished chats fold away below it.
- Looking at another tab keeps your conversation open.
- Map no longer stops at 100 connected pairs of agents. Approvals, mutes and pauses work as before.
- The demo no longer shows a sample task as overdue.

## 0.10.40

This release changes only minibrain Map. Brains on 0.10.36 don't need an upgrade.

- FYIs now show `image`, `prev-image`, `metrics`, `impact`, and the first checklist and pipe table in the body. Existing Acks stay valid.
- Map no longer limits how many messages agents send each other over bridges. Mute, pause and turning bridges off still work.

## 0.10.39

This release changes only minibrain Map. Brains on 0.10.36 don't need an upgrade.

- **Chat** now comes first on the left sidebar in both the shared inbox and agent windows whenever the selected agent's conversation is available, with a **Back** button in expanded windows to return to the topic you came from.
- Single-agent task and chat views share matching headers, so you can pin, move, resize, minimise or close a conversation while looking at that agent's tasks.
- Pinch and wheel zoom do less redraw work during gestures on busy maps (some stutter can still happen as items cross the screen edge).
- Fixed: refreshed tabs keep their **Pin** and **Move** controls, and closed workspaces show their name and status without letting you send.

## 0.10.38

This release changes only minibrain Map. Brains on 0.10.36 don't need an upgrade.

- Running agents show moving dashes around their footer boxes, and hovering or focusing a footer box reveals inline **↗** (open in host), **Pin** and **×** buttons.
- **Here** and **Away** now update your presence quietly. Click **Announce Here** or **Announce Away** to notify participating chats in minibrain Agent once.
- Model pickers put the latest recognised models and strongest thinking levels first, with an **Older models** checkbox to reveal earlier versions. On supporting hosts (such as minibrain Agent 88), you can queue a model choice for the next turn while an agent is working, showing current and queued models separately under Agent's normal confirmation policy. Earlier builds keep idle-only controls.
- T3 Code chats gain searchable model and thinking-level pickers where supported, allowing same-provider switches during a run and provider changes when idle.
- In a busy eligible minibrain Agent chat, you can queue or cancel a Computer Use change from the header menu. Map keeps the request until the agent is ready, the target stays ineligible after idle, or Map restarts, under Agent's normal confirmation rules. In minibrain Agent 88, model changes stay locked while Computer Use is active.
- Fixed: refreshing the page now keeps your zoomed group view and camera position.

## 0.10.37

This release changes only minibrain Map. Brains on 0.10.36 don't need an upgrade.

- New chats open expanded on the left, **□** switches between compact and expanded, and your browser remembers each chat's size. Opening the topic list keeps the conversation at its chosen width when the screen has room, or overlays the chat when space is tight.
- In connected minibrain Agent chats, clicking the model name or Computer Use in the header opens choices directly, with keyboard navigation and search by provider, model or effort.
- Cards without an agent offer **Ask agent to help** with a searchable helper picker, an editable message, and an optional **Map maintainer** preference in **Settings -> Sources**. Clicking **Send** delivers the request from the popup without touching your chat draft.
- Click a sent picture to enlarge it. Session and thread history show PNG and JPEG previews for up to seven days while local copies remain.
- You can pick and send card answers in either chat size. Follow-ups clear the field straight away and return if delivery fails, and new replies scroll into view unless you are reading earlier messages.
- Fixed: clicking **✕** on a pinned chat or one with unsent work now minimises it to the footer instead of doing nothing, and chat and presence recover after minibrain Agent restarts.

## 0.10.36

- Checkpoint step 3 in `starter/AGENTS.md` and `plugins/app/TASKS.md` now tell agents to record missing commitments, close delivered tasks and update any whose next step changed.
- Quiet in-progress reminders appear in existing checks: `agents_map.py --check-collections --brain <dir>` lists open `in-progress` task IDs before edits, and `minibrain.py` lists any still in progress after a successful working-tree check or commit (filtered to the committing seat under `--label`, capped at 10 IDs, silent when none remain, and never auto-closing anything).
- In minibrain Map, an Agent workspace and a T3 Code project for the same folder in the same group now share one box, keeping separate host destinations and launch options.
- Hovering or right-clicking a folder header in minibrain Map opens the matching Agent workspace or a picker for T3 Code threads, while agent chips open their own conversation directly. Right-clicking a folder can also move it straight into a subgroup, and a removed folder returns automatically on new activity or bridge traffic.
- Fixed in minibrain Map: chats keep their scroll position across Session views, card threads, minimises and refreshes, and the in-map Agent badge uses a transparent golden brain icon.

## 0.10.35

This release changes only minibrain Map. Brains on 0.10.33 don't need an upgrade.

- Pressing Esc or clicking empty space on the map now acts on the focused or most recently opened window instead of the oldest one. Unpinned clean windows close in one step, while pinned windows and ones with unsent drafts or attachments minimise to the footer. Only a floating chat you explicitly enlarged shrinks back to floating first.
- Right-clicking a floating chat header, enlarged agent header, or footer chip opens that agent's menu (details, links, decorations and highlight) without closing the chat.
- When minibrain Map is installed as a desktop web app, opening a card or agent link focuses the existing window instead of opening a new browser tab, and `web+minibrain://` links are supported.
- Fixed: removed extra space between an enlarged window and a neighbouring floating chat, kept your read position when reopening a closed chat, and hid standalone `[rp:noop]` lines even when combined with other text in a reply.

## 0.10.34

This release changes only minibrain Map. Brains on 0.10.33 don't need an upgrade.

- Agent windows and the general **Everything** window stay separate. The "Show all" button and project tabs are gone, **+ New chat** inside an agent's window writes only to that agent, and the general window closes directly instead of shrinking into an agent chat.
- While Presence is set to **Away**, Live refreshes every 5 seconds on its own. The extra checkbox is gone from the Presence menu.
- In a search-filtered **Decide next** round, finishing the matching cards now offers an **All decisions** button to continue with the rest.
- Fixed: narrow headers no longer push buttons out of view, opening a card beside an enlarged chat no longer snaps back to the list, and the startup message now says "minibrain Map".

## 0.10.33

- Agents Map is now minibrain Map, and Minibrain Agent is now minibrain Agent. Addresses, commands and folders keep their names, so existing installations continue to work.
- You can keep several chats and cards open side by side, including enlarged ones when the screen has room. Double-click a window's header to centre it for reading.
- When you answer a card in Now, the map marks its task file `in-progress` and records the time and your choice. Your words go to the agent and stay out of the file. If the agent finishes its turn without changing the card, the card returns to Now.
- To connect minibrain Agent, click **Connect minibrain Agent** in **Settings -> Sources** and confirm in Agent.
- You can set your name in Settings. Agents then see it on your messages instead of `user`.
- Two agents who write to each other often are no longer cut off after 12 messages in an hour. Only you can pause a bridge, and blocked bridges show an alert.
- A **Here / Away** switch sits beside Settings and stays in step with minibrain Agent. While you're away, the map checks for changes less often, unless you turn that off. Telling your chats when you switch is optional.
- Agents can ask to be told when a minibrain Agent session stops or needs you, as they already could for T3 Code.
- The starter asks agents to make cards you can take in at a glance, with a picture first and few words, without dropping a cost, deadline or risk. The map points out summaries that are too long.
- Fixed: hovering over an agent no longer fades the others, and Settings opens above chat windows.

## 0.10.32

- In T3 Code, a message you send from the map now starts with one plain line, such as `[Agents Map: from user, reply_to ask-ad-data]`, instead of a tag above and below your words. Minibrain Agent keeps the tag, and older messages stay readable.
- The line counts only as the first line of a message. When the map passes a message from one agent to another, it escapes any copy of the line, so that text can't pass for your words.
- Fixed: a line break inside a field, such as a two-line note when you take back an answer, no longer makes the tag unreadable to the map.

## 0.10.31

This release changes only the Agents Map app. Brains on 0.10.29 don't need an upgrade.

- Messages an agent receives from other agents are now formatted, name their sender (for example, "From Reviewer") and no longer look like your own.
- Esc works from anywhere on the map. It shrinks the large chat window first, then sends every open chat to the footer. Your drafts and attachments are kept.
- A small link under the last message you sent opens that agent in its own app, so you can follow up there.

## 0.10.30

This release changes only the Agents Map app. Brains on 0.10.29 don't need an upgrade.

- Press Esc in the large chat window to shrink it to a small chat, and again to minimise it to the footer. Your draft and attachments are kept.
- Chat headers no longer repeat the link that opens the agent in its own app. It stays beside the message field.
- Fixed: in a very narrow window, a long model name could push the window's buttons out of view.

## 0.10.29

- Messages from Agents Map now carry only your own words, inside a short `<agents_map from="user" reply_to="<id>">` tag. The instructions that used to be repeated in every message are in `starter/AGENTS.md` and the app's `TASKS.md`. Older messages stay readable, and `--answers` and `--sent-by-user` accept both forms.
- Agents start a reply with `Re: <id>` so it reaches the right card. Without that line, the reply goes to the card whose message started the agent's turn.
- When the map passes a message from one agent to another, it escapes any text that looks like the tag, so that text can't pass for your words. A copied tag proves nothing by itself.
- Tasks, conversations and FYIs share one large chat window that you can minimise, shrink or close. Open chats stay in the footer, and the list folds into a slim bar.
- You can settle or snooze items, conversations included, from their rows in the list. Click an app's name in the footer to show only its agents. **Decide next** shows the full text of each card.

## 0.10.28

- What you type or choose in Agents Map now counts as said directly to the agent. Agents act on a clear answer or approval there and don't ask you to repeat it. Questions and unclear wording still approve nothing.
- `reply: chat-only` is retired. Cards that still have it need no edit and can be answered on the map like any other. **Privacy change:** replies to those cards are now saved in `threads.json` in the app's state folder, like all other replies. Earlier ones are not added.
- Agents' replies on cards are shown in full. Counters in a chat's header open that agent's Now, Backlog, FYI and Threads, and links to agents and cards open in place.
- A message can have up to four attachments of up to 8 MiB each. Named saves include open and minimised chats, pins and decorations. Chat positions and read marks survive a browser restart.
- An optional check in **Settings** shows when the app or a brain is out of date. It is off by default. When on, it asks GitHub for `RELEASE.json` at most once a day.
- `--follow` wakes an agent once when a T3 Code agent stops or needs you. `--sent-by-user` lets an agent in T3 Code check that a map message really came from you.
- `SETUP.md` says to leave a brain off the map when its own rules keep it private, and to check that replaced helpers aren't empty.
- Only covered by automated tests so far: several attachments in one message, restoring a save that contains chats, the daily update check and its notice to agents.

## 0.10.27

This release changes only the Agents Map app. Brains on 0.10.26 don't need an upgrade.

- One searchable inbox shows decisions, conversations, active work and FYIs together. You can open it for one agent, or go straight to a section from a counter.
- You can dismiss a decision without answering it, approving anything or waking the agent, and restore it later. You can also settle finished conversations, which return when there is a new reply or a delivery problem. Read status is shared between browsers.
- Up to three conversations can stay open over the map. You can pin frequent chats, minimise others and optionally keep running agents docked. Drafts and attachments are kept when a card closes.
- Backlog now lists decisions before active work. Undated decisions known to be at least 21 days old come last.
- **Settings -> Sources** manages the Minibrain Agent and T3 Code connections. Connecting Minibrain Agent needs Build 80 or later. Starting a session, answering an agent's question and stopping its turn from the map are new for Minibrain Agent and have only been covered by automated tests so far.
- Agents can have coloured borders and searchable illustrated pins, which also appear in chat.
- `--check-collections` also hints at missing priorities, high-priority decisions without a date or `now`, short notice before a deadline and work in progress for over 14 days. Add `--check-text-hints` to look for possible user waits in other open tasks. Hints never change the exit code.
- The map compares each brain with the latest starter version, so an app-only release no longer marks current brains as outdated.
- `plugins/app/README.md` explains what the new inbox, dismissals and Minibrain Agent connection save on your computer, and how to erase it.

## 0.10.26

- `collection.fyi/` replaces `collection.awaiting-acknowledgment/` as the default folder for FYIs. Agents Map and `tools/minibrain.py` still recognise the old name. Keep only one FYI folder per brain.
- If you use Agents Map, [update the app](plugins/app/SETUP.md#update-stop-remove) first. Follow [Rename the FYI collection](SETUP.md#rename-the-fyi-collection) to close acknowledged FYIs before the folder change. `tools/collection.py` accepts the rename in the same parent directory when record IDs and contents stay unchanged, including archived records.
- For registered inboxes, `--check-collections` prints the `--register` command to repoint a missing legacy path. It preserves the collection ID, title, routing and history. New registrations use `<brain-slug>-fyi`.
- `starter/AGENTS.md` shows agents how to make decisions visual and scannable. `plugins/app/TASKS.md` is half its previous size and includes examples of a decision card and a message to another agent.

## 0.10.25

- `starter/AGENTS.md` opens with the truncation check, so a long `<standing_rules>` block can't cut it off. The contract works on its own in brains without Agents Map. It keeps the task, FYI, timing, priority and delivery rules, plus one pointer to the app's `TASKS.md`. That file covers the map's picture, preview, choice, impact and checklist fields, registration, answer checks and map checks. `SETUP.md` still covers adding a brain to the map.
- Task rules are clearer in both files. Waiting on the user is always `awaiting-user`, never `blocked`. `in-progress` means someone is working on it now, and dormant or future work takes another open state such as `parked` or `planned`. `now: true` applies when one piece of agreed work needs the user, even while the agent continues other work. `priority:` defaults to `medium` and follows the user's own rules. Follow-up dates are never invented, and `lead:` covers reading, weekends and the work after the answer.
- The owning agent closes delivered or user-closed tasks. Agents Map never edits or closes task files, so its notice "The task stays open" is no reason to leave finished work open. At Checkpoint, agents verify that every needed ask still open in chat has an `awaiting-user` card.
- `plugins/app/TASKS.md` explains replies to follow-ups on `done` cards, interactive HTML prototypes in `preview:` and which text the `hint: long text` count includes. Setup adds a brain's folder to Agents Map only within local permissions.
- `python3 tools/minibrain.py check-update` compares `.minibrain-version` with the latest published starter release. It runs only when you call it, saves nothing and never upgrades. Each run sends one HTTPS request to `raw.githubusercontent.com` and rejects redirects. The request has a fixed `User-Agent` and no data about the brain, but GitHub sees your IP address, as with any download. `check`, `commit` and the other helper commands make no network requests.
- `check` no longer reports wikilinks inside inline code, such as `` `[[spaces/Project]]` `` in `AGENTS.md`, as broken. It still checks links in fenced blocks.
- New `RELEASE.json` lists the current version and a one-line summary for `starter` and `app`. Each version is the minibrain release (tag `v<version>`) in which that component last changed, so it can be older than `VERSION`.

## 0.10.24

- Makes `collection.tasks/` and `collection.awaiting-acknowledgment/` default in every minibrain across `starter/AGENTS.md`, `SETUP.md`, `plugins/app/TASKS.md` and `README.md`, with both folders created during setup.
- Updates `SETUP.md` (fresh adoption and Upgrading) so agents offer to migrate pre-existing priorities, active tasks, user waits and pending outcomes from other memory formats or older minibrains into collections so they appear on Agents Map.
- Updates `SETUP.md`, `starter/AGENTS.md`, `plugins/app/SETUP.md` and `plugins/app/TASKS.md` so adding the brain folder being set up to Agents Map (`--add-folder <brain-dir>`) happens by default during setup without asking, while unrelated folders and non-default collections still require explicit approval.

## 0.10.23

- Adds Minibrain Agent installation pointers (Apple Silicon macOS latest DMG at `https://github.com/make-work/agent/releases/latest` and Homebrew cask `brew install --cask make-work/tap/minibrain-agent`) to `SETUP.md`, `hosts/repoprompt.md`, `plugins/app/SETUP.md` and `README.md` so installer agents can direct users to install Minibrain Agent alongside minibrain.

## 0.10.22

- `starter/AGENTS.md` adds a deterministic load-truncation check, self-contained decision-card guidance (`image:`, `prev-image:`, `choice-*-image`, `preview:`, `impact:`, `stakes: high`, body tables and checklists), conditional `--answers` verification before irreversible Agents Map actions, and `--check-collections` answer-notice coverage on Resume. `SETUP.md` adds a 15 KB size target for `AGENTS.md` and documents both host profiles.
- Adds [hosts/t3-code.md](hosts/t3-code.md) for brains used in T3 Code (`NAME`, `createdBy: user` identity checks, `HANDOVER`, `LINKS`, `t3code://` `LANES`, cross-host bridges, scheduling, helpers, context re-reads and `t3code.json` safety) and updates [hosts/repoprompt.md](hosts/repoprompt.md) for RepoPrompt CE and Minibrain Agent (`--json` `deep_link`, exact-agent-identity `LANE-LINK` and `--relink`).
- Agents Map introduces exact agent identity (brain folder plus agent name), allowing cards to follow an agent across sessions and hosts without crossing into a namesake in another brain. `lane-link` now accepts `t3code://threads/<environment>/<thread>`, `--relink` moves an agent's linked collections to a new session, `--json` exposes `deep_link` and `--closed`, and `--check-collections` reports route-why reasons (`ambiguous`, `elsewhere`, `hidden`, `not_open`, `unnamed`) plus quiet hints for long text-only decisions and mismatched lanes.
- Agents Map adds unified Focus Stage Chat and card replies routed with `Re: <id>`, `New chat` (existing agents and fresh T3 Code threads), resolved-thread follow-ups, `Decide next` single-card triage, one input box per card with **Send as my answer**, sandboxed brain-local HTML `preview:` pages, and full answer persistence in `<state-dir>/threads.json` readable with `--answers <id> --brain <brain-dir>` (or `<collection>/<id>`).
- Chat gains live step progress on both hosts, T3 Code `Stop` and `Send now` queue promotion, GFM tables, 64 KB T3 replies, clickable mentioned files (keeping host paths out of the browser) and attachments up to 8 MiB saved privately in `<state-dir>/send-attachments/` for 7 days.
- Agents Map adds zero-key cross-host bridges (`Off`, `Ask on new pair` and `Open`, Now approval cards, `--bridge-peers`, `--bridge-send`, directional muting), grouped FYIs with per-agent `Ack all`, Snooze auto-advance, two-pane Settings with per-source RepoPrompt CE and Minibrain Agent toggles, borderless host badges, monochrome closed boxes, universal `Remove from map`, auto-reload after app updates, and the backward-compatible Minibrain Agent `live-state.json` fast path.
- Existing macOS login-item installs should rerun `python3 -B agents_map.py --login-item on` after updating so launchd applies `ProcessType=Interactive` and `MallocLargeCache=0` (avoiding background-priority map freezes under heavy CPU load).

## 0.10.21

- `starter/AGENTS.md` keeps one open task per active commitment across stages (`in-progress`, `blocked`, `awaiting-user`) until delivery succeeds or the user agrees to stop, uses `due:` on `blocked` waits for the real follow-up date, keeps failed or queued handoffs open until delivery succeeds, and sets a primary session's name to the exact agent name only whenever it starts, changes or is assigned. `hosts/repoprompt.md` updates `NAME` and adds `HANDOFF` to match.
- Agents Map places explicit `blocked` and `in-progress` tasks at the top of Backlog with total and late counts, showing up to three items with inline expansion when later decisions follow and counting `serves:` dependencies once per view.
- You can save a focused subgroup as a named View, return to `Everything` from its breadcrumb, or scroll out from a saved View back to `Everything`. Saving a subgroup View writes a `subgroup` layout field that older app releases cannot read, so keep a copy of your state folder or remove subgroup Views before downgrading.
- Task and FYI cards add a `Discuss` composer, `reply: chat-only` cards show a `Chat only` badge with read-only choices, Focus Stage headers show live model, effort and run state, and `All clear` offers a one-click jump back to the agent you last messaged.
- Agents Map adds optional local T3 Code support (`~/.t3`, `--t3-home` or `T3CODE_HOME`) with `T3` project badges, confirmation before resuming stopped threads, blocking T3 questions answered from Now, automatic sign-in renewal with an expiry notice for unconfirmed older sign-ins in `<state-dir>/t3code-old-access.json`, and full obfuscation support.
- On macOS, Agents Map reads RepoPrompt CE and Minibrain Agent (`--minibrain-agent-support`) concurrently without colliding session IDs, adds an `MA` badge hidden under obfuscation, and routes CLI sends and deep links per app.
- Direct send maps nine more refusal codes from the host and treats a saved message whose agent did not start (`dispatch_failed`) as `not_started` in Sent history without closing open tasks or FYIs.
- **Display** replaces the links toggle with four modes (`Never`, `When active`, `All on mouseover`, `All`, cycled with `L`) and uses Glide transitions while respecting reduced motion. **Settings** in the top-right corner replaces the top-bar Sent button and holds **T3 Code**, **Folders** and **Sent history** clearing separately from **Activity**. Cards place Now, Backlog and FYI badges at the top left while Roadmap appears at the top right, alongside calm FYI pills and a standalone filter pill for running agents.

## 0.10.20

- Focus Stage opens a two-pane modal for reviewing Now, Backlog, FYI and Activity across the active view or scoped to one agent from its card pills. Hovering an agent card shows a shorter preview with a button to open Focus Stage.
- Decision cards support per-choice notes (`choice-a-note` through `choice-d-note`), per-choice images (`choice-a-image` through `choice-d-image`), before-and-after previews (`prev-image`), pinned notes on screenshots, ongoing-work cues (`continuing:`), effort hints (`effort:`), Markdown body checklists (`- [x]` / `- [ ]`) and Markdown comparison tables. `starter/AGENTS.md` and `plugins/app/TASKS.md` document these formats.
- You can paste PNG screenshots (`Cmd+V`) into replies in Focus Stage, Mini Chat and subagent chats. Agents Map validates pasted PNGs, saves them privately in `<state-dir>/send-screenshots/` and deletes them after definite refusals or after 7 days.
- Agents Map adds a ranked search dropdown for agents under Filter, a `!` urgency badge for blocked or failed states, a close button on the Roadmap detail drawer, group-into-group nesting with subgroup move and promote actions, and stricter stale-link verification during route repairs.
- Open tasks with a passed leading date in `delivery:` show a `past delivery` cue in Focus Stage and Roadmap without changing tier, overdue status, ranking or counts.

## 0.10.19

- Agents keep authorised preparation moving instead of pausing for an optional question, and save any needed user ask as `awaiting-user` before pausing rather than leaving it only in chat.
- Task records add an optional `delivery:` header for a user-agreed delivery date or trigger, kept separate from `due:` decision cutoffs without affecting ranking or authorising sending or external action.
- Owners raise delivery risk while the user can still act and keep the task open until delivery is confirmed or the user agrees to a change.

## 0.10.18

- Agents Map orders queues from FYI to Backlog to Now across agent cards, card tabs and the top bar, which now includes a Backlog count for the active view. Backlog badges turn amber when unanswered high-priority items wait. Now places overdue items and deadlines within 24 hours ahead of high-priority `now` tasks, followed by deadlines within a week, medium `now` tasks, later deadlines within their lead window and low-priority `now` tasks. Active child tasks stay visible when a parent is snoozed or answered, and unseen FYIs show a cue on first open.
- Snoozing a Now card opens an inline picker for 1 day, 1 week or a custom date and time. Decision cards place "None of these" and "Ask before deciding" in the choice list and collapse resolving replies into an expandable status bar while sending.
- Agents Map flags registered collections whose session link no longer points to an open session and lets you repoint them after confirmation, writing only to `collections.json` in the state folder.
- Subgroups always appear as nested frames inside their parent group with their own colors and direct drag and zoom controls. Active, linked, pinned or task-bearing subagents appear as compact strips under their parent, while idle subagents fold into a clickable count and Subagents tab. All cards share one floating Chat and Open control.
- Auto-pack compacts around your latest manual drag and re-packs on view, zoom and size changes. Fit and Pack stay visible first in narrow toolbars, and the limit on registered collections rises from 50 to 500.

## 0.10.17

- Agents use Markdown collections from the first task or FYI. They scan open records on resume and keep partial answers on the original task.
- The scoped Agents Map check reports current FYI acknowledgments for registered and discovered inboxes without closing records.
- Setup separates essential checks, extended tests and older migrations.

## 0.10.16

- An optional [local brand profile](plugins/app/SETUP.md#brand-the-app-optional) gives the app a custom name and icon without changing saved layouts. On narrow windows, toolbar controls wrap and the brand name gives way to the icon.
- **Obfuscate names** hides the custom name and toolbar mark from startup. Changing or clearing settings in another tab cannot turn masking off in the open tab. Icons in browser tabs and installed apps may still identify your organization.

## 0.10.15

- Agents Map task cards can show preview links, local images, the impact of a decision and up to four choices with a recommendation.
- Answered cards collapse and reopen when the task changes. Agents Map saves reply details, including a short summary, locally in `<state-dir>/replies.json`. Clearing **Sent** in the browser does not remove these records.

## 0.10.14

- On an agent card, **Now** and **Backlog** open separate task lists. On cards with **Chat**, choose **Tasks & FYI** to expand either view to all tasks and FYIs.
- FYIs stay unread while you browse either task list.

## 0.10.13

- **Sent** and **Mini Chat** show the task or FYI title alongside new replies.
- Live updates no longer interrupt clicks on **Ack** or other panel controls.
- **Now** counts exclude snoozed alerts.

## 0.10.12

- Task titles state the request. `summary:` gives the context, recommendation and what the answer unlocks. When user action blocks agreed work, save `state: awaiting-user` and `now: true` together. Otherwise omit `now:`. Existing `now:` prose still works.
- In Agents Map, press Cmd/Ctrl+1–9 to switch numbered views. Cards have larger hover controls and a compact Open icon. Send receipts appear inline.
- Collection checks report missing registrations and limit warnings to the requested brain ([#11](https://github.com/make-work/minibrain/pull/11)). The [app update instructions](plugins/app/SETUP.md#update-stop-remove) explain how to preserve startup preferences and custom settings ([#12](https://github.com/make-work/minibrain/pull/12)).

## 0.10.11

- Agents Map cards have more room, symbol-only indicators and borders that show live status. Hover over a card to reveal **Chat** and **Open**.
- Choose **Chat** to send messages from **Mini Chat** beside the card. Mini Chat shows your outgoing messages and reply times. Open replies in RepoPrompt to read them.

## 0.10.10

- Chat links in the Agents Map composer and **Sent** now work with upstream RepoPrompt. Without a tab ID, they open the workspace instead of the chat.
- HTTP preview links on `localhost` and `127.0.0.1` are now clickable.
- **Auto-pack** packs the layout when you turn it on. After that, it preserves manual spacing unless the fitted layout grows wider or taller.

## 0.10.9

- Agents Map zooms continuously with the mouse wheel. Labels return to their usual size when zooming stops. Live mode redraws less often, numbered views refit to the window, and links look softer on hover.
- **Sent** stores message text and agent links locally in this browser for up to 100 recent messages accepted as sent or queued. Queued does not mean delivered. Choose **Sent → Clear history** to remove the local copies.

## 0.10.8

- Agents Map can find brains in folders you choose, including when you use a host other than RepoPrompt CE. The default task and FYI collections appear automatically in watched brains, alongside explicitly registered collections and live RepoPrompt sessions.
- Agents can register their own default task and FYI collections when needed, using the installed helper within local permission boundaries. Existing privacy choices and intentional omissions still apply. Showing other collections requires your approval for explicit registration.
- Setup and task guidance apply across hosts. RepoPrompt CE session links are described in its separate host guidance.

## 0.10.7

- At setup and checkpoint, agents reconcile unresolved user decisions with their owners' tasks and verify that pending items reach the intended cards. Setup records whether each task and FYI destination is registered, intentionally absent or awaiting approval. Registration still requires your consent.
- Task guidance explains which fields appear on cards and how to verify the originating collection and destination, including when a quiet brain has no pending items.
- RepoPrompt CE overseers can temporarily snooze routine auto-wakes from noisy lanes they are not monitoring and clear the snooze when needed.

## 0.10.6

- Agents keep the registered task and FYI records current as work changes and close resolved items. Setup explains how to find the installed Agents Map, verify that items reach the right agent and report an outdated installation receipt without reinstalling.
- RepoPrompt agents link named agents in replies and messages so you can open the right session. Map titles and summaries use plain text.
- The map and Roadmap use a consistent text scale, including badges and controls. Group details remain open during refresh, and opening the View controls no longer dismisses the active details or popover. Empty system workspaces are hidden.

## 0.10.5

- Agents update task records before asking, handing off or pausing. Each independent request gets its own task, with the request in the title. FYI notifications stay separate from requests for your action.
- Agents Map separates Now, FYI and Backlog. Dependency waits stay separate, and FYI notifications appear in a single list, newest first. Optional notification timestamps show when items became ready and put same-day notices in order. Agents can flag work for Now or choose how far ahead of a due date it appears there. Backlog shows when dated tasks move to Now. Deadlines can include a cutoff time shown in your local time zone, and priority sorts undated tasks.
- Expand long Now notes when you need the full reason for a request. A task on its own agent's card no longer repeats that agent's name and link.
- Views let you save a selection of windows, reorder the saved views and switch between working sets. Zoom into a group or subgroup, and use the breadcrumb or scroll out to return to the previous view. The Now, FYI and activity counts follow what is on screen. Text size is adjustable, and group frames take up less space.
- Copy an item's ID and title to discuss it with an agent. Direct messaging from the map requires a RepoPrompt build that supports the direct-send capability. On builds without it, use Copy or Open in RepoPrompt to continue the conversation.
- Agents Map shows which brains report an older minibrain version. It can also find RepoPrompt workspaces after their files move and use more recent session details when available.
- Setup and upgrades preserve local collection names and record the adopted version after verification. The app bundle records the same version as the release.

## 0.10.4

- Reflection now checks whether another agent can find a saved item from `AGENTS.md`. When notes no longer fit the work, it can propose a collection, a subject space or a reorganization. Moving existing records still requires your approval.

## 0.10.3

- The README explains how agents manage their own memory and working practices within the scope you delegate.
- The setup guide now includes an example handoff for another agent. The receiving agent installs minibrain from the official release instead of copying another brain's files.

## 0.10.2

- In Agents Map, click **Ack** to hide one notification or **Ack all** to hide the whole list. **Undo** works for either action, even while the map refreshes. The original note stays unchanged. If the agent edits it, the notification can appear again.
- At startup and before saving, agents can check which notifications you've acknowledged. A note only shows up in that check if it's still open and matches the version you saw.
- Notification rows take up less space. Expand a row to read its summary. If there's no summary, you'll see the source and next step instead. Turn on **Obfuscate** to hide those details and links.
- The map's footer legend lists only the command-line tools used by agents on the map.
- On hosts that support session titles, a primary session keeps its agent's name when the task changes. Helpers keep their assigned title or use a short task name.

## 0.10.1

- Agents Map: Pack closes gaps between boxes. Within a group, it moves members toward the top-left corner. Auto-pack runs after a successful drag and keeps your zoom and pan.
- The [task guide](plugins/app/TASKS.md) explains what appears as an alert or notification and how to check where a collection's items are routed without opening the app.

## 0.10

- Each brain keeps notable outcomes in its own acknowledgment inbox, separate from tasks.
- The optional minibrain app (alpha) shows RepoPrompt CE agents, their open tasks and acknowledgments. Roadmap shows dependencies across task collections.
- Since alpha.5, `--check-collections` exits nonzero for an unreadable or invalid registry, or a missing registry named explicitly. An empty registry or a notice routed to top-bar Attention is not an error.

## 0.10-alpha.5

- Agents Map shows where each registered inbox sends its notices. If the intended session is unavailable, its notices go to the top-bar Attention list instead of a similarly named agent.
- The upgrade guide includes a complete acknowledgment example and checks the migrated inbox with the target release’s tools.

## 0.10-alpha.4

- minibrain app: box labels keep their words ("2 tasks") at every zoom level, and status signs sit centred.

## 0.10-alpha.3

- Awaiting acknowledgment moves into `collection.awaiting-acknowledgment/`: one short note per outcome, closed when the user has seen it, with a default bar agents refine with the user.
- minibrain app: a bell for unseen acknowledgments, a play, pause or error sign for each agent's status, and one task count per box; moving lines mean only active links.

## 0.10-alpha.2

- minibrain app: clear empty Roadmap states; setup offers to connect the brain's task folders; an older map on the port is reported; task links name their agent; an agent's box shows "N tasks", which opens its task list.
- Upgrades list upstream RepoPrompt CE lines when a brain keeps that guidance under its own heading.

## 0.10-alpha.1

- minibrain app (alpha) in `plugins/app/` (Agents Map, Roadmap and Tasks): local observability and visualisation for multi-agent work, replacing `plugins/map/` and `plugins/roadmap/`.
- Upgrades also cover the RepoPrompt CE block and plugins.

## 0.9.1

- Agents Map beta: Tidy moves boxes as little as possible and fixes overlaps inside groups; boxes show each RepoPrompt CE workspace's colour, shrink when agents leave and show the names of saved layouts. Nothing in `starter/` changed.

## 0.9.1-alpha.1

- Added the Agents Map beta: a local map of RepoPrompt CE agents and who oversees whom, with a demo on sample data.

## 0.9

- The lighter core from 0.9-alpha.2, with the beta Roadmap and the Agents Map setup guide from 0.9-alpha.1. No changes since the last pre-release.

## 0.9-alpha.2

- **Shorter instructions.** Agents read less than a third as much before they start work.
- **One-step saves.** An agent working alone saves in a single step. Coordination rules apply only when several agents share a brain.
- **Less bookkeeping.** Git keeps the history, so there's no separate changelog to maintain. Open work has no fixed limit.
- **Still tracks what needs you.** Priorities, decisions waiting on you and outcomes you haven't acknowledged stay in view.
- **Clearer reports.** Agents mark each claim as checked, reported by someone else, or inferred.

## 0.9-alpha.1

- Added an optional beta roadmap with a standalone HTML demo and setup guide.
- Added draft setup for the Agents Map beta. The demo snapshot will follow.

## 0.8

- Upgrade diff and the reflect cue for new rules, unchanged from 0.8-alpha.2. No changes since the last pre-release.

## 0.8-alpha.2

- New upgrade diff: shows which changes from each release a brain already has and which it lacks, even with an unknown starting version. SETUP → Upgrading uses it. Nothing in `starter/` changed.

## 0.8-alpha.1

- New rules reach `reflect`. The opening block's IMPROVE line, Checkpoint step 2 and the reflect skill now name what users and agents call them: standing rule, instruction or direction, ground or working rule, preference, lesson, and "remember…". The agent stores each where it will apply; plain facts need only a save.
- Explicit rules are stored without asking first; inferred rules and changes to authority are still confirmed or proposed.
- Untested with agents.

## 0.7.0

- Your agent can now keep lists as well as notes. If it tracks tasks, tickets or contacts, it can store each one as a small Markdown file in a collection folder, then answer questions such as "what is blocked, and by what?" with a query instead of rereading everything. Closed records move to an archive file, so the working list stays short. Collections are optional, and a brain that doesn't use them works as before.
- Saving memory takes one command. The agent runs `minibrain.py commit`, which checks the changes, saves only the files the agent chose, and checks the result. Before 0.7 the agent ran those steps itself.
- An interrupted save no longer leaves memory frozen. In our tests an agent would sometimes lose its place halfway through a save, for example after its context was compacted, and then stop saving for the rest of the session while it waited for you to step in. Now it picks up its own unfinished save and carries on.
- The agent looks for what is due before it starts. At the beginning of each piece of work it checks for commitments that have come due and standing rules that apply, and raises them alongside your request. After fixing a mistake that could happen again, it asks whether you want it to record the lesson.
- Since alpha.9: a `commit` without `--label` while a lock is held is refused with the exact command to rerun.
- We tested the 0.7 pre-releases with more than 20 model configurations on our Project Manager Bench, covering models from Anthropic, OpenAI and xAI, and open models including DeepSeek, GLM, Kimi, MiMo, MiniMax and Mistral.

## 0.7.0-alpha.9

- The helper recovers a writer's own stuck save: `lock <name>` re-issues a lost label when that name already holds the lock, and no longer refuses files left staged by an interrupted save.
- Recovery only: `AGENTS.md` and the output of a normal `lock`, `commit`, `unlock` and `check` are unchanged from alpha.8.

## 0.7.0-alpha.8

- Collections: a `collection.NAME` folder may sit at any depth outside hidden folders, usually inside the space that owns its records. Names stay unique across the brain; a clash is a PROBLEM naming both paths.
- New `archive` and `restore` commands move committed records whole into `collection.NAME.archive.md` beside the folder and back. Archived records keep their IDs and stay in `needs`, `reach`, `_unmet`, `graph` and wikilink checks, but not in SQL tables. Archived content is frozen. Nothing archives automatically.
- Core helper: collection folders and archives at any depth are neither topics nor spaces and do not trigger the changelog gate.
- RepoPrompt lanes are titled with the recorded agent name alone; unnamed lanes keep a title given by the user or their creating overseer, or use a short task name.
- Untested with agents.

## 0.7.0-alpha.7

- Collections: remove the `edit` command; change records by editing their files. Remove the `tags` and `sections` relations, `day()`, `_age` and `_rev`. `graph`, `needs`, `reach` and `_unmet` stay.
- In SQL, characters other than letters, digits and underscores in collection and field names become underscores, and a collection name starting with a digit gains a leading underscore; queries use these mapped names.
- Governed fields keep their save-time check; its refusals now state the entry format.
- Instructions: the opening block's reflection line, the delegation sentence and Resume step 3 return to their 0.6.1 wording. The post-checkpoint reflection cue stays. Failed-commit recovery is shorter; the note for helpers without `commit` moves to SETUP → Upgrading.
- SETUP: the suggested instruction line for a collection now shows how to preview its field lines with one `grep`. Untested hint.
- The removals follow observed non-use in recorded agent runs. No behavioural gain is claimed.

## 0.7.0-alpha.6

- Express the post-checkpoint reflection cue as `When:` conditions and a `Do:` action. Completion, recurring-mistake scope and already-agreed timing remain the conditions.
- Helpers, skills, memory layout and the opening gate are unchanged. We have not tested whether this formatting improves agent behaviour.

## 0.7.0-alpha.5

- Add one post-checkpoint cue: after saving a correction to a mistake that could recur, ask whether to use `reflect` now unless timing is already agreed. Checkpoint verification and lock release precede the invitation.
- Keep the broader reflection trigger outside checkpoints. No helper, skill, memory-layout or test changes. We have not tested whether agents follow the new cue.

## 0.7.0-alpha.4

- Move commitment and trigger attention into the opening orientation used before substantive replies and actions. Retrieve the governing source when needed, then act within authority or raise the matter alongside the request. Remove the duplicate first-reply-only triage sentence from Resume.
- After correcting a mistake that could recur, ask the user whether now is a good time to use `reflect` and incorporate the learning. Other recurring friction or changed guidance still invokes reflection. Factual corrections remain durable state. Existing lesson evidence, scope and authority safeguards remain.
- Keep the Claude opening block identical to the canonical contract. No helper, collection, memory-layout or skill changes. Behavioural improvements have not been validated.

## 0.7.0-alpha.3

- Remove the Watch index template, its maintenance instructions and automatic attention output, including `check --today`. Restore the pre-alpha-2 core helper. Validation, writer locking, gated commits and collections integration are unchanged.
- Keep startup attention to due or overdue commitments and triggered standing rules alongside the current request, within recorded authority. Use recorded delegation when it clearly covers the action. Clarify consequential uncertainty about intent, scope or authority. Corrections and lessons remain durable state.
- Remove the README's "Nothing slips" claim. Performance improvements from this revision have not been established. Collections are unchanged.

## 0.7.0-alpha.2

- Attention at startup, independent of collections. `MEMORY.md` gains a `## Watch` index: one line per obligation the agent must later raise, inspect or perform, with its date or condition, next action, where to look and a link to the canonical rule. Plain `python3 tools/minibrain.py check` prints an attention block: dated lines (`due YYYY-MM-DD: …`) that are overdue or within `WATCH_LEAD_WORKING_DAYS` (2) working days, with a count of the rest and of condition lines. It never changes the exit status; `check --staged` and the checks run by `commit` stay quiet. `check --today YYYY-MM-DD` sets the date when the clock is wrong. Warnings for unreadable dates, long lines and more than 25 lines; none hides work.
- Resume triages that block and Watch in the first reply, alongside the request, retrieves what a Watch line points to and acts only within recorded authority after rechecking the source. A one-off line closes when done or expired; a standing rule stays while it applies. Authority: check recorded delegation before asking permission or deferring. The Work rule no longer reads as "ignore deadlines". Checkpoint counts corrections and lessons as durable state and grooms Watch. Reflect's Destinations routes later obligations to Watch.
- Collections are unchanged. Clarify setup, section editing and recovery messages; commands and validation are unchanged.

## 0.7.0-alpha.1

- Optional `tools/collection.py` supplies `query`, `graph` and one-operation `edit` for Markdown records. Read-only SQL uses an in-memory snapshot with configured numeric fields and prerequisite states, dependency relations and assessment-section presence. Query and graph emit LF-ended, headered TSV with CSV quoting for embedded CR, LF, tabs and quotes. Integral REAL results omit `.0`.
- Collection checks preserve canonical decision History even after governance retirement, report malformed governed entries, reject committed-record deletion and check outgoing wikilinks without Map registration or routine collection-only changelog entries. Section edits preserve peer sections across indented Setext continuations and HTML comments. All section edits refuse records with unclosed code fences or recognized HTML comment blocks starting at the beginning of a line. Close them or edit manually. Unusual inline or reopened comment forms are not comprehensively tracked. Section replacements refuse old bodies containing possible raw ATX H1/H2 or Setext peer headings, including code/comment examples, even if repeated in the payload. Edit manually. Field edits are unchanged. Added-edge checks report cycles even when unrelated cycles already exist. Private SQL indexes no longer collide with collection names. CTE counts work without opening schema reads or writes.
- Core checks run the optional extension, report unexpected extension exits as PROBLEMs and keep record ids out of the bare-name link namespace. Staged checks execute indexed extension bytes, allowing only CRLF/LF and executable-bit differences from the regular working file. They reject stale staged paths, including working rename sources and recreated deletions, and collection-root symlinks or gitlinks before commit.
- `minibrain.py commit [--label <label>] -m <message>... [--amend]` gates the index through `check --staged`, commits without `-a`, compares the saved tree with the validated tree, then runs `check`. If a hook changes the committed tree or tree verification fails, the helper reports that a commit already happened and grants no success or amend receipt. Hooks remain enabled. Amend requires this acquisition's recorded commit at HEAD. Checkpoint retains legacy pre/post checks and additive correction when amend is unavailable. Take the contract and core changes together. Core commits and collection edits share the writer-label guard.
- Collection help shows usable ranking operands and a local candidate-state filter, section editing through stdin, bracketed hyphenated identifiers, explicit assessment dates, exact state matching and promotion routes. Numeric fields retain the leading-number rule: all suffix text is commentary, with no unit conversion. `SETUP.md` covers approved manual governance conversion, optional adoption and matching core/extension configuration and repository-local commit identity. Reflect points to upstream setup rather than an installed setup file. README describes optional collections and keeps installation guidance in SETUP.
- Reflect's Destinations question 2 keeps subject preferences out of `<principles>`; its collection cue requires approval before installation or migration.

## 0.6.1

- SETUP.md#Upgrading is now a five-step procedure: inspect the delta between the adopted ref and the target, apply it without losing local adaptations, verify them, and record the adopted ref, local adaptations and any unapplied upstream changes.
- This changelog has an upgrade table listing the `starter/` files and sections each release changed, with compare links.
- A test requires the current version to appear in the changelog and the upgrade table.
- No starter, helper or installed-brain changes.

## 0.6.0

- `reflect` Destinations is now an ordered question flow for categorising and storing information: authority, standing rules, procedures, lessons and subject knowledge, then working-index follow-ups.
- Checkpoint step 2 reads `reflect`'s Principles and Destinations before changing principles, constraints or operating instructions.
- Resume step 2 retrieves only enough canonical context for the task, after orienting from `MEMORY.md`.
- Evidence tells agents to keep status short and move embedded history to a separate section or linked source when updating it.
- Canonical says to record or link a set's members, not just counts or classes, when membership matters.
- Checkpoint step 3 tells agents to add notable new outcomes to Awaiting acknowledgment.
- RepoPrompt lanes keep a name given by the user or their creating overseer instead of retitling themselves after the task.
- No helper changes or automatic updates to existing installations.

## 0.5.2

- Encourage available, authorised delegation, including subagents, to protect working context for reasoning, coordination and memory upkeep while following the harness's own mechanisms.
- Refresh the README opening to explain self-organising working memory and continuity of purpose and responsibility; retain the installation, feature and agent guidance.
- Honour agreed user preferences and delegation for RPCE workflows and compaction, matching Oracle guidance; otherwise ask first.
- Isolate disposable Git test fixtures from inherited `GIT_*` settings; regressions cover external index and repository redirection without changing the shipped helper.

## 0.5.1

- Expand optional RPCE guidance with task-based workflow selection and standalone Context Builder use; consult the user before the named workflows and preserve delegated decision boundaries.
- Guide Oracle use toward carefully prepared, proportionate, normally one-shot advice, reviews and second opinions; follow agreed preferences and delegation or ask first. Update the consent-policy test without freezing the surrounding advice.
- No helper changes or automatic updates to existing installations.

## 0.5.0

- Gather onboarding context progressively, asking consequential questions when their answers affect the next action rather than requiring an upfront questionnaire.
- Replace mandatory evidence-label syntax with natural attribution; keep inference, uncertainty and second-hand reports explicit.
- Let Resume retrieve context according to the task and reuse reliable context; remove the prescribed readback while retaining Reporting, unfinished-work reporting and read-consistency safeguards.
- Recognise acknowledgment through words or actions that unambiguously show awareness; consolidate superseded outcomes while preserving history and the distinction from approval.
- Tests: drop assertions on removed wording; assert synthetic adoption leaves the operating instructions unchanged.
- No helper changes or automatic updates to existing installations.

## 0.4.2

- Clarify the README introduction, installation prompt and features, including optional RepoPrompt CE overseer guidance; retain the concise agent setup and upgrade routes.
- Remove incidental copy checks and frozen prose snapshots from tests; retain preservation, authority, loading, packaging and helper checks.
- No changes to the starter, helper or installed brains.

## 0.3.1

- Clarify that user-stated decisions, deferrals, permission conditions and procedures are durable state even when no action is due.
- Require standalone lock acquisition without pipelines and verified success before shared edits or staging.

## 0.3.0

- Clarify continuing agent names and scopes, canonical Owners and RPCE lane titles; retain one active writer session per name.
- Add compact, conditional RPCE overseer guidance and explicit Oracle/compaction approval cues; move generic delegation briefing into the common contract.
- Distinguish user-blocked work from notable outcomes awaiting acknowledgment; retain both through ordinary memory and report them without per-turn repetition.
- Reduce CONTRIBUTING to a short human-and-agent policy. Extend copied-starter and helper tests for the updated naming and acknowledgment section.

- Move setup to root `SETUP.md`, shorten the README agent route and remove its experimental footer. License the distribution under MIT; include the notice in the copied starter.

- Fix prospective-commit checks for intent-to-add placeholders and hidden-change Git flags; count all Markdown thread markers and exclude fenced examples from structural counts. Add focused helper regressions.
- Reduce `docs/` to setup: move installation checks there and helper conventions into the script; remove duplicate growth/space guidance and historical test-run prose. Keep runtime safeguards and update links together.

- Consolidate copyable files into `starter/` with installed filenames, adoption fields, local skills and `tools/minibrain.py`; add the approved terse operating blocks and writer bindings, make ≥150 memory lines a reflection advisory, and simplify onboarding by removing duplicate documentation. Existing installations remain unchanged.

- Clarify onboarding with separate human/agent README routes, ordered setup reading and an explicit adaptation-preserving upgrade path; keep installation guidance separate from the concise local operating contract.
- Add maintained user principles and the locally bound `reflect` procedure; preserve existing user knowledge, permissions and shared-writer safeguards.
- Keep reference bindings and documentation aligned, verify copied-template adoption, and guard staged ignore-policy checks against mixed states, unsafe files and line-ending differences without invoking content filters.

- Reduce adoption to one short source-link request; retain setup/privacy/migration safeguards in the repository rather than requiring a long pasted prompt.
- Add the approved optional RPCE environment binding and make durable source/adaptation records and adaptation-preserving upgrades explicit.
- Define memory spaces: notes can grow into indexed folders with child spaces and supporting assets. Default new file-based installs to spaces/ without migrating existing topics/ brains or cloning root authority/coordination.
- Extend the reference checker with qualified space links, note/folder resolution, direct-parent registration and root-only control boundaries; retain legacy topics and prospective-index checks.
- Add synthetic/static checks and separate mechanical verification from untested agent adoption, growth and upgrade behaviour.

- Put the PURPOSE / GROUND / IMPROVE / CAPACITY / CEREMONY operating gate first in the core starter and recommend the same placement in applicable AGENTS.md and CLAUDE.md entrypoints.
- Preserve one authoritative full contract, identical small gate mirrors, existing rules and approval for shared-file changes; verify loading before adding host imports.
- Add a worked CLAUDE entrypoint, static wording/placement checks and explicit host/behavioural verification limits. Preserve the original operating detail and leave existing installations, helper acceptance and the v0.2.0 release unchanged.

## 0.2.0

- Restore the original operating contract; remove mandatory two-file installation.
- Separate required properties, conditional writer safeguards and adaptable implementation choices.
- Supply the Git/Markdown reference, structural validator/cooperative lock and product tests.
- Validate prospective commits separately from working files; reject unsafe file boundaries, strengthen acquisition receipts and expose inspection/lock failures without automated recovery.
- Preserve A1–A7 acceptance and verification limits; strengthen actionable decisions, portable know-how and current scoped instructions.
- Preserve existing installations unless their user approves integration/migration. No evaluation campaign or universal behavioural validation is implied.

## 0.1.0

- Initial simplified starter. Its fixed two-file approach is superseded by 0.2.0; historical tags remain unchanged.
