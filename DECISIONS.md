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
