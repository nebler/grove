# Roadmap

Each step ends with a test. Nothing is published, posted, filed or sent without Noah's go-ahead.

## Done

| Step | Test that proves it |
|---|---|
| git on actors: push, clone, fetch with negotiation, deltas reused, an Artifacts-shaped API | `scripts/e2e.sh` |
| OpenOrange's `env.ARTIFACTS` binding on Durable Objects (branch `feat/artifacts-binding`) | OpenOrange's `tests/artifacts` against `orange dev` |
| Self-hosted Rivet (`rivetdev/engine`) as the control plane, grove as a node | `SELFHOST=1 BIG=1 scripts/e2e.sh`, a control plane restart included |
| Hardening: whole graphs behind every ref, Cloudflare's limits and codes, crash tests, gc, a fork past Rivet's depth as a clone | the e2e suite's hostile, crash and fork-chain sections |
| Agent demo: N agents on N forks (`examples/agent-demo/run.sh`) | one script end to end |
| The simplification: gc takes the repository alone, a retry starts over on a new incarnation, limits charged where bytes are read, one design document | `pnpm check`, the e2e suite on the main instance ([docs/history/simplify-plan.md](docs/history/simplify-plan.md)) |
| Performance against plain git | `scripts/perf.sh` ([docs/perf.md](docs/perf.md)) |

## Next

| # | Build | Test that proves it |
|---|---|---|
| 1 | The Artifacts layer's read methods: Cloudflare's current binding contract on both hosts ([docs/artifacts-completion-plan.md](docs/artifacts-completion-plan.md), section 2) | the conformance suite against the pinned declarations, on both hosts |
| 2 | `import()` from a public git server: a streaming, quarantined receive (same plan, section 3) | imports driven through both hosts, then cloned with real git and `git fsck --strict` |
| 3 | Merge OpenOrange's binding | OpenOrange's suites on its main branch |
| 4 | Fern on grove: a Fern thread's worktree pushes to a grove repo | `lab/t3-run.sh` with a grove remote |
| 5 | Upstream to Rivet: the BLOB-as-array fix, with its benchmark | their CI, checked against their current source first |
