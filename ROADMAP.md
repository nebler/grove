# Roadmap

Each step ends with a test. A step starts only when the one before passes. Nothing is published,
posted, filed or sent without Noah's go-ahead.

| # | Build | Test that proves it | Unlocks |
|---|---|---|---|
| 0 | Prototype: git on actors, Artifacts-shaped API, fast fetches | `scripts/e2e.sh`: 52 checks | done 2026-11-16 |
| 1 | OpenOrange binding: `env.ARTIFACTS` in a Worker | under `orange dev`: a Worker creates a repo, real git clones and pushes through it | done 2026-11-16: branch `feat/artifacts-binding` in ~/code/ai/open-orange (fb8dc4a), `tests/artifacts` 6/6, their unit tests and bindings e2e still pass |
| 2 | Self-hosted Rivet: `rivetdev/engine` 3.1.1 as its own control plane on the VPS, grove as a node | `scripts/e2e.sh` against it, plus a control plane restart | done 2026-11-16: 57/57 (`scripts/selfhost.sh`, `SELFHOST=1 scripts/dev.sh`) |
| 3 | ~~Compatibility with Cloudflare Artifacts~~ | dropped 2026-11-16 | — |
| 4 | Upstream: BLOB-as-array fix (PR, with benchmark), `onFork` timeout loop and 128 MiB error (issues) | their CI passes; checked against their current source first | prepared 2026-11-16, nothing filed: drafts, untested patch and repros in the research folder's `upstream/`. The gateway-Authorization point was ours, not Rivet's. Next: build and test the BLOB patch |
| 5 | Agent demo: fork N times, N real agents (subscription CLIs, no API keys), compare, keep the best | one script end to end, a short video | done 2026-11-16: `examples/agent-demo/run.sh`, 3 Haiku agents on the Mac's login, grove on the VPS through a tunnel, ~50 s; no video yet |
| 6 | Fern on grove: a Fern thread's worktree pushes to a grove repo | `lab/t3-run.sh` with a grove remote | Fern for compute, Rivet for storage |
| 7 | Hardening: deltas in sent packs, GC of unreferenced objects, copy past fork depth 16, Cloudflare's limits and error codes, memory with many repos awake | one new e2e check each; crash tests still pass | done 2026-11-16: 71/71 with `BIG=1 MANY=1` on an isolated instance (`grove-hard`), then 74/74 on the self-hosted main instance; express's clone pack 53.4 -> 9.5 MiB, a fork chain 18 deep, 30 awake repos ~900 -> ~660 MB. Left: deltas grove computes itself, the 1 MiB ref-update and 100,000-entries limits |
| 7b | Independent review (2026-11-16): 8 blockers, 9 should-fix (`docs/review-2026-11-16.md`) | each finding has an e2e check, or a unit test where only a forced interleaving shows it; [docs/guarantees.md](docs/guarantees.md) names them | done 2026-11-17: all 17 fixed; e2e 95/95 with `SELFHOST=1 BIG=1`, `pnpm check` 66, OpenOrange's `tests/artifacts` 12/12 and a packed install with no grove checkout |
| 7c | Independent reviews (2026-11-17b): Sol 2 blockers, 3 should-fix; Opus 2 blockers, 9 should-fix, 8 nits (`docs/review-2026-11-17b-*.md`) | each finding fixed with an e2e check, or a unit test where only a forced interleaving shows it | done 2026-11-17: all fixed (the duplicates merged); e2e 118/118 with `SELFHOST=1 BIG=1`, `pnpm check` 78, OpenOrange `tests/artifacts` 16/16 and its unit and conformance suites |
| 8 | Release: README, docs, compat table, demo | — | public repo, post, application |
