# Agent demo: fork, try, keep the best

One script, `run.sh`, shows what grove's forks are for:

1. **Seed.** A grove repo with a small Python module and 13 failing tests (`seed/`), pushed with real git.
2. **Fork** it N times (default 3). Each fork is a Rivet actor fork: ~35 ms, copy-on-write.
3. **Try.** N Claude Code agents (`claude -p`, Haiku by default) work at once, each in a clone of its own fork,
   with a different brief (smallest change / every edge case / idiomatic), then push to their fork.
4. **Score** every fork from a fresh clone: tests passed, then fewest changed lines, then time.
5. **Keep** the winner: the seed's `main` fast-forwards to its commit. The other forks are deleted.
6. **Check:** a fresh clone of the seed passes the tests and `git fsck --strict`.

grove runs on the server; the agents run on this machine with its existing Claude Code login (no API keys).
Git and the API reach grove through an SSH tunnel.

```sh
ssh -f -N -L 18787:127.0.0.1:8787 root@<server>
examples/agent-demo/run.sh 3          # AGENT_MODEL=haiku AGENT_SECONDS=300 by default
```

A real run (2026-11-16, 46 s end to end; `sample-run.txt` has a later one, after the package split):

```
agent  fork                         tests   changed     time   commit
1      demo/seed-1116-182526-try1   13/13   +21 lines   22s    22c66887
2      demo/seed-1116-182526-try2   13/13   +26 lines   28s    707a506a
3      demo/seed-1116-182526-try3   13/13   +25 lines   18s    044b22cd
winner: agent 1
```
