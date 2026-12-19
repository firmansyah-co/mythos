# MythOS agent entrypoint

Every agent must read this file before editing the repository.

## Required reading

1. [`CLAUDE.md`](CLAUDE.md) for branch, worktree, verification and safety rules.
2. [`CONTRIBUTING.md`](CONTRIBUTING.md) for contribution process and merge queue behavior.
3. [`docs/PROJECT_STATE.md`](docs/PROJECT_STATE.md) for the current implementation matrix and verified gates.
4. [`docs/DECISIONS.md`](docs/DECISIONS.md) for decisions that remain binding across sessions.
5. The relevant ADR and feature reference entry for the subsystem being changed.

## Source-of-truth order

Use compiled code, tests and route definitions first. Use `PROJECT_STATE.md` and
`DECISIONS.md` next. Treat feature-reference entries as behavior documentation. Treat ADRs,
specifications and old design documents as historical or future design unless their status says
they are implemented.

## Before editing

```bash
git fetch origin
git rev-parse --abbrev-ref HEAD
git rev-list --count HEAD..origin/dev
git status --short --branch
```

Work from a feature branch based on `origin/dev`, in one worktree. Never push directly to `dev`.
Open a pull request with base `dev`, enable auto-merge, and let the merge queue perform the merge.

## Before claiming completion

- Update `PROJECT_STATE.md` when behavior or support status changes.
- Update `DECISIONS.md` when a cross-cutting decision changes.
- Add or update tests for the changed contract and failure behavior.
- Run the narrowest useful test first, then `./scripts/check.sh` before reporting a green result.
- Include exact gate output, remaining gaps and relevant milestone or PR links.
- Do not invent values, states, routes, capabilities or hardware support. Use `UNKNOWN`, `STALE`,
  `NOT MEASURED` or an explicit unsupported state.

The pre-existing `.openrig/` directory is local tooling state. Do not add it to commits.
