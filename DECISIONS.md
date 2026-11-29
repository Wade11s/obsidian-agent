# Decisions

Every fork hit while working in this repository, resolved without asking the
owner. Experiments outrank decisions: a fork an experiment can settle is settled
by the experiment and only recorded here. Otherwise the options and criteria are
declared first (below, as sent), Jev is asked, and the answer is recorded with
its probabilities so the reasoning stays auditable — including the cases where
the answer turned out to be wrong.

Model: `typesafe/jev-latest` via `codemode` → `models.classify()`. A `stopReason`
other than `"stop"` is a failed call, not an answer; the conservative option
applies instead.

---

## 2026-11-29 — What the baseline commit contains

Two repo-hygiene forks at initialisation time. The repository had zero commits;
`skills-lock.json` already pinned 57 third-party skills by source repo, commit,
path and per-skill sha256, and exactly one skill (`verify-connection-lifecycle`)
was authored here and absent from the lock.

**State sent to Jev:** the layout and sizes (`packages/` 428K, `test/` 80K,
`docs/` 28K, `.agents/skills` 505 files / 4.8 MB from `Wade11s/skills`), the
lockfile's pinning, the absence of secrets in the tree, and `.pi/pstack-models.json`
as a 4 KB per-machine model-role file.

**Q1 — where the third-party skills live.** Criteria as declared:
`vendor_third_party_skills_in_repo` = a fresh clone needs no external installer;
`lockfile_only_third_party_skills` = history carries only product code and
repo-authored skills.

| option | probability |
|---|---|
| lockfile_only_third_party_skills | **0.88** ← chosen |
| vendor_third_party_skills_in_repo | 0.12 |

**Q2 — commit `.pi/pstack-models.json`.** Criteria:
`commit_project_pstack_config` = collaborators inherit the delegation setup;
`keep_pstack_config_local` = ids depend on whoever runs the agent.

| option | probability |
|---|---|
| keep_pstack_config_local | **0.87** ← chosen |
| commit_project_pstack_config | 0.13 |

**Applied:** `.agents/skills/*` gitignored with a negation for
`verify-connection-lifecycle/**`; `.pi/pstack-models.json` gitignored.
**Conservative default if Jev had failed:** commit both (loses nothing, clone
always works).
**Would overturn it:** a collaborator without the skills installer, or a machine
whose credential set differs so much that the pinned roles are wrong.

---

## 2026-11-29 — MVP product forks (ten at once, one Jev call)

After capturing pi's real transcripts, ten forks remained that the code or the
docs could not settle: they are product calls about how much of ACP to build.
Each was declared as a `choice` question with a criterion per option, all sent
in one call because they share the same state.

**State sent (paraphrased from the script):** the project shape (Obsidian ACP
client + pi adapter fronting one `pi --mode rpc --no-session` child per
session); the milestone rules (depth, no new stubs, deferring is in scope); five
captured ground-truth facts (edit's `details.patch`, write's missing diff, the
dialog's `select`/`Allow`/`Block` shape and blocking, `abort` answering after
`agent_settled`); four ACP v2 facts (`Diff` shape, `patch` optional,
`session/close` and `session/resume` exist, no persistence exists today); and
that the owner pays for model calls and dogfoods in real Obsidian.

`stopReason: "stop"` for all ten, `usage {input:1770, output:386}`.

| # | fork | options (criteria as declared) | probabilities | chosen |
|---|---|---|---|---|
| 1 | patch format label on pi's edit patch | `git_patch_label` = ACP's standard format, generic clients render it / `custom_unified_label` = label it "unified", literally what pi produced | 0.98 / 0.02 | **git_patch** |
| 2 | write tool, whose result has no diff | `synthesize_patch` = pre-read the file, report a whole-file patch / `changes_only` = `changes[]` with no patch text | 0.26 / 0.74 | **changes_only** |
| 3 | ACP `session/resume` in the MVP | `defer_resume` = session dies with the adapter / `implement_resume` = persist and map resume | 1.00 / 0.00 | **defer** |
| 4 | permission UX | `inline_approve_deny` = buttons on the tool card / `modal_dialog` = blocking modal / `auto_approve_with_log` = auto-approve, log it | 0.33 / 0.67 / 0.00 | **modal** |
| 5 | tool rendering depth | `diff_only` = diffs, one-line status for the rest / `diff_and_terminal` = diffs plus streamed bash text | 0.95 / 0.05 | **diff only** |
| 6 | surfaces this milestone | `sidebar_only` = chat view, delete the inline stub / `sidebar_plus_inline` = plus editor-selection command | 0.89 / 0.11 | **sidebar only** |
| 7 | community-plugin packaging now | `defer_packaging` = copy the bundle into a vault / `ship_packaging` = versioned release artifact | 0.98 / 0.02 | **defer** |
| 8 | scratch vault for the Obsidian proof | `tmp_scratch_vault` = recreated under the OS temp dir / `documents_scratch_vault` = named vault under Documents | 0.82 / 0.18 | **tmp scratch** |
| 9 | model inside the vault | `cheap_flash_model` = pin `magpie/mistral/deepseek-v4-1-flash-1017`, thinking off / `pi_default_model` = pi's configured default | 0.69 / 0.31 | **cheap flash** |
| 10 | Settings surface | `settings_command_only` = keep command/args/name/active; cwd+env stay unexposed / `settings_full` = add cwd, env, per-vault agents | 1.00 / 0.00 | **command only** |

**Where a choice cost something, recorded honestly:**
- #1 makes the adapter label a plain unified diff `git_patch`. That is ACP's
  only standardised format and `git apply` accepts the text, but it is not a
  byte-for-byte git-generated patch (no `a/`/`b/` prefixes, no `index` line).
  The authoritative path data lives in `changes[]`, which clients must handle.
- #2 means a `write` renders as an affected file with **no diff body**. The
  slice's rendered-diff proof therefore uses an `edit` (which carries
  `details.patch`), and the README says so rather than implying every write
  shows a hunk. This was the closest call (0.74) and the one most likely to be
  wrong once the UI is in front of a human.
- #9 at 0.69 is a weak preference, not a conviction. It pins the model that
  produced the fixtures, which keeps dogfooding cheap and comparable.
- #4 (modal) constrains the acceptance run: the Obsidian proof must click a
  modal, so the harness for it cannot be a headless ACP script.

**Conservative default if Jev had failed:** `git_patch` for #1 (interop), defer
resume (#3), defer packaging (#7), inline approve/deny (#4 — no modal blocking
the transcript), diff-only (#5), sidebar-only (#6), tmp vault (#8), and the
pinned cheap model (#9) — i.e. the smaller, more observable option in each case.

**Would overturn these:** a generic ACP client failing to render the labelled
`git_patch`; a user asking "where did my file content go" after a `write` (#2);
a real resume request from the owner (#3); the modal losing the tool context it
is asking about (#4).
