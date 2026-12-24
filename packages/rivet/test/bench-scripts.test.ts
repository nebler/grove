import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT, dir, runs, onPath, run, starting } from "./bench-scripts.js";

describe("benchmark scripts own what they remove and report what failed", () => {
  const fakeDf = (totalMib: number, freeMib: number) => {
    const bin = join(dir, `df-${totalMib}-${freeMib}`);

    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "df"), `#!/bin/sh\nfree=${freeMib * 1024}\ncase "$*" in *tiny-tmp*) free=1024 ;; esac\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "fake ${totalMib * 1024} 0 $free 50% /"\n`);
    chmodSync(join(bin, "df"), 0o755);

    return onPath(bin);
  };

  const removals = (calls: string[]) => calls.filter((c) => /^(rm|rmi|container rm|image rm)\b/.test(c));

  it("perf.sh stops before touching a plain git container it did not create", async () => {
    const { status, stderr, calls } = await run("perf.sh", ["measure"], { PERF_REPO: join(dir, "src"), PERF_OUT: join(dir, "perf-out") });

    assert.equal(status, 2);
    assert.match(stderr, /a container named grove-perf-git exists already; perf\.sh removes only what it creates: remove it, or set GIT_CONTAINER/);
    assert.deepEqual(removals(calls), []);
    assert.deepEqual(calls.filter((c) => /^(run|build|create)\b/.test(c)), []);
  });

  it("bench.sh, failing in any part, removes no container it did not create and writes a summary saying what failed", async () => {
    const out = join(dir, "bench-out");

    const { status, calls } = await run("bench.sh", ["sessions"], {
      EXPRESS_REPO: join(dir, "src"), BENCH_OUT: out, SESSIONS: "1", COMMITS: "1", IDLE: "0",
    });

    assert.equal(status, 1);
    assert.deepEqual(removals(calls), []);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /The run failed; its figures are partial:\n\n- sessions failed \(exit 1\)/);
  });

  it("dev.sh start takes only a volume's name, and the main instance's names are refused, before it runs anything", () => {
    const start = (env: Record<string, string>) => spawnSync("bash", [join(ROOT, "scripts", "dev.sh"), "start"], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(join(dir, "podman-bin")), FAKE_LOG: join(dir, "dev-start-log"), GROVE_HOST: "local", GROVE_CONTAINER: "grove-bench", GROVE_DIR: "/srv/grove-bench", ...env },
    });

    writeFileSync(join(dir, "dev-start-log"), "");

    const outcomes = [{ GROVE_DATA_VOLUME: "/root/grove/data" }, { GROVE_DATA_VOLUME: "../data" }, { GROVE_DATA_VOLUME: "v1", GROVE_CONTAINER: "grove" }, { GROVE_DATA_VOLUME: "v1", GROVE_DIR: "/root//grove/" }, { GROVE_DATA_VOLUME: "v1", GROVE_DIR: "" }].map((env) => start(env).status);

    assert.deepEqual(outcomes, [2, 2, 2, 2, 2]);
    assert.equal(readFileSync(join(dir, "dev-start-log"), "utf8"), "");
  });

  it("dev.sh restart, logs and sh issue main's commands (7b34f40), but for the build and install containers' memory limit, the test limits passed on, the server started directly with its allocator and young heap bounded, and a removal that fails stopping the restart", () => {
    const bin = join(dir, "dev-sh-bin");
    const log = join(dir, "dev-sh-log");
    const main = join(dir, "dev-sh-main", "scripts", "dev.sh");

    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, "dev-sh-main", "scripts"), { recursive: true });
    writeFileSync(main, readFileSync(join(ROOT, "packages", "rivet", "test", "fixtures", "dev.sh-7b34f40")));

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> "$DEV_LOG"\n`);
      chmodSync(join(bin, tool), 0o755);
    }

    const issued = (script: string) => ["restart", "logs", "sh true"].flatMap((cmd) => ["", "GROVE_TEST_MAX_PUSH_BYTES=1 GROVE_LOW_MEMORY=1 SELFHOST=1 GROVE_ENV=-eX=1"].flatMap((set) => {
      writeFileSync(log, "");
      spawnSync("bash", [script, ...cmd.split(" ")], {
        cwd: ROOT, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", DEV_LOG: log, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_PORT: "8793", GROVE_MEMORY: "3g", ...Object.fromEntries(set.split(" ").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)])) },
      });

      return [`== ${cmd} [${set}]`, ...readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => l.replace(/^(ssh u@h echo )\S*( > \/root\/grove-perf\/\.revision)$/, "$1<revision>$2"))];
    }));

    const onMain = issued(main);

    const edited = onMain.map((l) => l
      .replace(" podman run --rm -e RUSTUP_TOOLCHAIN=", " podman run --rm --memory 3g -e RUSTUP_TOOLCHAIN=")
      .replace(" podman run --rm -e COREPACK_ENABLE_DOWNLOAD_PROMPT=", " podman run --rm --memory 3g -e COREPACK_ENABLE_DOWNLOAD_PROMPT=")
      .replace("podman rm -f grove-perf >/dev/null 2>&1;", "podman rm -f --ignore grove-perf >/dev/null &&")
      .replace(/(npx tsx src\/server\.ts >\/dev\/null) &&(\s+)(for i in )/, '$1 ||$2{ echo "grove-perf was not restarted: the install, the removal of the old container or the start failed" >&2; exit 1; };$2$3')
      .replace("-e GROVE_TEST_HOOKS=1 -eX=1 ", "-e GROVE_TEST_HOOKS=1 -e GROVE_TEST_MAX_PUSH_BYTES=1 -eX=1 ")
      .replace("-e MALLOC_ARENA_MAX=2 ", "-e GROVE_REQUEST_MEMORY_MIB=1152 -e MALLOC_ARENA_MAX=2 -e MALLOC_MMAP_THRESHOLD_=65536 ")
      .replace("npx tsx src/server.ts", "node --require tsx/preflight --import tsx --max-semi-space-size=4 src/server.ts"));

    assert.equal(onMain.length, 26);
    assert.equal(onMain.filter((l, k) => l !== edited[k]).length, 4);
    assert.deepEqual(issued(join(ROOT, "scripts", "dev.sh")), edited);
  });

  it("dev.sh leaves room for the engine on both start paths and respects explicit request budgets", () => {
    const bin = join(dir, "dev-caps-bin");
    const log = join(dir, "dev-caps-log");
    const flags = /-e (?:GROVE_ENGINE_DEFAULTS|GROVE_LOW_MEMORY|RIVET__\w+|_RJEM_MALLOC_CONF)=\S+/g;

    mkdirSync(bin, { recursive: true });

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> "$DEV_LOG"\n`);
      chmodSync(join(bin, tool), 0o755);
    }

    const started = (cmd: string, defaults: string, memory: string, request = "") => {
      writeFileSync(log, "");
      spawnSync("bash", [join(ROOT, "scripts", "dev.sh"), cmd], {
        cwd: ROOT, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", DEV_LOG: log, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_DATA_VOLUME: "v1", GROVE_ENGINE_DEFAULTS: defaults, GROVE_LOW_MEMORY: memory, GROVE_REQUEST_MEMORY_MIB: request },
      });

      const commands = readFileSync(log, "utf8").split("\n").filter((l) => /podman (run -d|create) /.test(l));

      assert.deepEqual(commands.map((l) => l.slice(l.search(/podman (run -d|create) /)).match(/--memory \S+|-e GROVE_REQUEST_MEMORY_MIB=\S+/g)), [["--memory 2g", `-e GROVE_REQUEST_MEMORY_MIB=${request || "1152"}`]]);

      return commands.map((l) => l.match(flags) ?? []);
    };

    for (const cmd of ["start", "restart"]) {
      assert.deepEqual(started(cmd, "0", "0"), [[]]);
      assert.deepEqual(started(cmd, "0", "engine"), [["-e GROVE_LOW_MEMORY=engine"]]);
      assert.deepEqual(started(cmd, "1", "engine"), [["-e GROVE_ENGINE_DEFAULTS=1"]]);
      assert.deepEqual(started(cmd, "1", "0", "1200"), [["-e GROVE_ENGINE_DEFAULTS=1"]]);
    }
  });

  it("dev.sh start and restart can independently leave Node and SQLite at their defaults", () => {
    const bin = join(dir, "dev-node-bin");
    const log = join(dir, "dev-node-log");

    mkdirSync(bin, { recursive: true });

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s %s\\n' "${tool}" "$*" >> "$DEV_LOG"\n`);
      chmodSync(join(bin, tool), 0o755);
    }

    const started = (cmd: string, defaults: Record<string, string>) => {
      writeFileSync(log, "");
      spawnSync("bash", [join(ROOT, "scripts", "dev.sh"), cmd], {
        cwd: ROOT, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", DEV_LOG: log, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_DATA_VOLUME: "v1", ...defaults },
      });

      return readFileSync(log, "utf8").split("\n").filter((l) => /podman (run -d|create) /.test(l)).map((l) => ({
        mmap: l.includes(" -e MALLOC_MMAP_THRESHOLD_=65536 "),
        heap: l.includes(" --max-semi-space-size=4 "),
        direct: / node --require tsx\/preflight --import tsx (?:--max-semi-space-size=4)? *src\/server\.ts/.test(l),
        pages: l.includes(" -e RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES=1024 "),
        pager: l.match(/RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=\d+/g) ?? [],
      }));
    };

    for (const cmd of ["restart", "start"]) {
      assert.deepEqual(started(cmd, {}), [{ mmap: true, heap: true, direct: true, pages: true, pager: [] }]);
      assert.deepEqual(started(cmd, { GROVE_NODE_DEFAULTS: "1" }), [{ mmap: false, heap: false, direct: true, pages: true, pager: [] }]);
      assert.deepEqual(started(cmd, { GROVE_LOW_MEMORY: "pager" }), [{ mmap: true, heap: true, direct: true, pages: true, pager: ["RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=49152"] }]);
      assert.deepEqual(started(cmd, { GROVE_LOW_MEMORY: "1" }), [{ mmap: true, heap: true, direct: true, pages: true, pager: ["RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=32768"] }]);
      assert.deepEqual(started(cmd, { GROVE_LOW_MEMORY: "pager", GROVE_SQLITE_DEFAULTS: "1" }), [{ mmap: true, heap: true, direct: true, pages: false, pager: [] }]);
    }
  });

  it("bench-server.sh forwards both engine settings to the server", async () => {
    const fakes = join(dir, "engine-defaults-fakes");
    const host = join(dir, "engine-defaults-host");

    mkdirSync(join(host, "grove-perf"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh
printf '%s\\n' "ssh $*" >> "$FAKE_LOG"
shift
case "$*" in *"bash -s"*) exec sh -c "$*" ;; esac
`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), "#!/bin/sh\necho \"Error: no such container\" >&2\nexit 1\n");

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    writeFileSync(join(host, "meminfo"), "MemTotal: 8000000 kB\nMemAvailable: 5120000 kB\n");

    const { calls } = await run("bench-server.sh", [], {
      PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: join(host, "grove-perf"), GROVE_PORT: "8793",
      HOST_MEMINFO: join(host, "meminfo"), EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master", GROVE_ENGINE_DEFAULTS: "1", GROVE_LOW_MEMORY: "engine",
    });

    const benches = calls.filter((c) => c.includes(" scripts/bench.sh"));

    assert.equal(benches.length, 1, calls.join("\n"));
    assert.match(benches[0] ?? "", /^ssh u@h cd \S+ && GROVE_CONTAINER=grove-perf .* env .* GROVE_ENGINE_DEFAULTS=1 GROVE_LOW_MEMORY=engine .*scripts\/bench\.sh$/);
  });

  it("parts on an instance bench.sh does not own run on it as it stands, and each part's section says what ran before it", async () => {
    const out = join(dir, "shared-out");
    const { calls } = await run("bench.sh", ["sessions", "forks"], { EXPRESS_REPO: join(dir, "src"), BENCH_OUT: out, SESSIONS: "1", COMMITS: "1", FORKS: "1", FORK_WRITES: "0", IDLE: "0" });
    const summary = readFileSync(join(out, "summary.md"), "utf8");
    const memory = "At the start: container anon 100 MiB, grove process RSS 50 MiB, engine process RSS 50 MiB.";

    assert.deepEqual(calls.filter((c) => /^(stop|start) /.test(c)), []);
    assert.match(summary, new RegExp(`## sessions\\n\\nStarted on the instance as it stood before this run, holding 1024 KiB of grove's data\\. ${memory}\\n`));
    assert.match(summary, /^- room estimate: [0-9]+ MiB of disk for work trees, 6 MiB beside grove's data, grove's container allowed 1091 MiB, the machine [0-9]+ MiB more$/m);
    assert.match(summary, new RegExp(`## forks\\n\\nStarted on the instance as it stood, after this run's sessions, holding 1024 KiB of grove's data\\. ${memory}\\n`));
  });

  it("the plan counts grove's disk as the largest part's when each part starts fresh, and as their sum when they share an instance, with a minute for each restart", async () => {
    const shared = await run("bench.sh", ["--plan", "sessions", "forks"], { EXPRESS_REPO: join(dir, "src") });
    const fresh = await starting("plan", { SESSIONS: "400", COMMITS: "15", FORKS: "300", FORK_WRITES: "50", IDLE: "" }, undefined, ["--plan", "sessions", "forks"]);
    const said = (stdout: string) => [/(\d+) MiB beside grove's data/, /about (\d+) minutes/, /^(for each part|the parts run one after another)/m].map((r) => stdout.match(r)?.[1]);

    assert.deepEqual([shared.status, fresh.status], [0, 0]);
    assert.deepEqual(said(shared.stdout), ["189", "9", "the parts run one after another"]);
    assert.deepEqual(said(fresh.stdout), ["146", "11", "for each part"]);
  });

  it("the documented server run passes its room check on an 8 GB server with 5 GB available and 7 GB of disk free, and is refused with too little", async () => {
    mkdirSync(join(dir, "tiny-tmp"), { recursive: true });

    const server = {
      GROVE_CONTAINER: "grove-perf", EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master", FAKE_NO_GIT: "1", FAKE_LIMITS: "1",
      FAKE_MEM_AVAILABLE: "5000", FAKE_MEM_MAX: "3072", FAKE_ANON: "400", FAKE_DISK: "76000 7000", PATH: fakeDf(76000, 7000),
    };

    const fits = await run("bench.sh", ["--plan"], server);

    assert.equal(fits.status, 0, fits.stderr);
    assert.match(fits.stdout, /checks passed; nothing was created/);

    for (const [short, why] of [
      [{ FAKE_MEM_AVAILABLE: "600" }, /MiB of memory needed on grove's machine, 600 available/],
      [{ FAKE_MEM_MAX: "900" }, /MiB of memory needed in grove's container at its peak, its limit is 900/],
      [{ FAKE_DISK: "76000 5", PATH: fakeDf(76000, 5) }, /MiB of disk needed on the one filesystem of the work trees and grove's data, 5 free/],
      [{ FAKE_DISK: "" }, /could not read the free disk beside grove's data/],
      [{ FAKE_MEM_AVAILABLE: "" }, /could not read the memory available on grove's machine/],
      [{ FAKE_LOGS_DOWN: "1" }, /could not read grove's log/],
      [{ TMPDIR: join(dir, "tiny-tmp") }, /MiB of disk needed for work trees in .*tiny-tmp, 1 free/],
    ] as const) {
      const refused = await run("bench.sh", ["--plan"], { ...server, ...short });

      assert.equal(refused.status, 1, `${String(why)}: ${refused.stdout}`);
      assert.match(refused.stderr, why);
    }
  });

  it("a source whose size cannot be measured is refused with the reason, never estimated", async () => {
    const broken = join(dir, "broken-src");

    spawnSync("git", ["clone", "-q", join(dir, "src"), broken]);

    const tree = spawnSync("git", ["-C", broken, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).stdout.trim();

    rmSync(join(broken, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

    const { status, stderr } = await run("bench.sh", ["--plan", "forks"], { EXPRESS_REPO: broken });

    assert.equal(status, 1);
    assert.match(stderr, /could not measure the size of .*broken-src/);
  });

  it("sources bench.sh fetches are measured again once fetched, and a run they do not fit is stopped before its parts", async () => {
    const big = join(dir, "big-src");
    const git = (...args: string[]) => spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

    git("init", "-q", "-b", "master", big);
    writeFileSync(join(big, "blob.bin"), randomBytes(20 << 20));
    git("-C", big, "add", "blob.bin");
    git("-C", big, "commit", "-qm", "big");

    const out = join(dir, "refetch-out");
    const { status, calls } = await run("bench.sh", ["forks"], { EXPRESS_URL: big, BENCH_SOURCES: join(dir, "refetch-sources"), BENCH_OUT: out, FAKE_DISK: "76000 200", PATH: fakeDf(76000, 200) });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /- not enough room once the sources were fetched:/);
    assert.deepEqual(calls.filter((c) => c.includes("many.ts create")), []);
  });

  it("a cleanup that fails is in summary.md, not only on stderr", async () => {
    const out = join(dir, "cleanup-out");
    const { status } = await run("bench.sh", ["sessions"], { EXPRESS_REPO: join(dir, "src"), BENCH_OUT: out, SESSIONS: "1", COMMITS: "1", IDLE: "0", FAKE_REFUSE: "r0" });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /- sessions failed \(exit 1\): .*deleting: 1 failed/);
  });

  it("parallel creates whose command fails fail create-rate.sh, though every name came back", async () => {
    const { status, stdout } = await run("create-rate.sh", [], { ROUNDS: "1:1", NAMESPACES: "2", PER_NAMESPACE: "1", PER_AT_ONCE: "1", FAKE_CREATE_STATUS: "1" });

    assert.equal(status, 1);
    assert.match(stdout, /^failed in all: [1-9]/m);
  });

  it("clones at once count the clone whose checkout fails as failed, though it holds the tip", () => {
    const hooks = join(dir, "failing-template");

    mkdirSync(join(hooks, "hooks"), { recursive: true });
    writeFileSync(join(hooks, "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(hooks, "hooks", "post-checkout"), 0o755);

    const tip = spawnSync("git", ["-C", join(dir, "src"), "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

    const clones = (template: string) => spawnSync("bash", ["-c", `. scripts/bench-lib.sh; W=$(mktemp -d); clones_at_once "$W" "$1" "$2" 2; s=$?; rm -rf "$W"; exit $s`, "x", join(dir, "src"), tip], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), GIT_TEMPLATE_DIR: template },
    });

    assert.equal(clones("").status, 0);
    assert.equal(clones(hooks).status, 1);
    assert.match(clones(hooks).stdout, /^failed 2$/m);
  });

  it("bench-server.sh --plan runs bench.sh's checks over one ssh from this checkout, and syncs, writes and restarts nothing", async () => {
    const fakes = join(dir, "plan-fakes");

    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh\nprintf '%s\\n' "ssh $*" >> "$FAKE_LOG"\ncat > "$FAKE_LOG.stdin"\n`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    chmodSync(join(fakes, "ssh"), 0o755);
    chmodSync(join(fakes, "rsync"), 0o755);

    const { status, calls } = await run("bench-server.sh", ["--plan"], {
      PATH: onPath(fakes), GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_PORT: "8793",
    });

    const sent = readFileSync(`${join(dir, `log-${runs}`)}.stdin`, "utf8");

    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0] ?? "", /^ssh u@h env GROVE_CONTAINER=grove-perf GROVE_PORT=8793 BENCH_PRECHECK=plan GROVE_DIR=\/root\/grove-perf GROVE_MEMORY=3g BENCH_START_INSTANCES=1 bash -s -- --plan$/);
    assert.ok(sent.includes(readFileSync(join(ROOT, "scripts", "bench-lib.sh"), "utf8")));
    assert.ok(!sent.includes('. "$HERE/bench-lib.sh"'));
  });

  it("create-rate.sh counts each round against its own size: every create made, no failure", async () => {
    const { status, stdout } = await run("create-rate.sh", [], { ROUNDS: "3:1", NAMESPACES: "1", PER_NAMESPACE: "1", PER_AT_ONCE: "1" });

    assert.match(stdout, /^failed in all: 0$/m);
    assert.equal(status, 0);
  });

  it("a delete the server refuses fails a run that otherwise succeeded, and names the repository", async () => {
    const { status, stderr, left } = await run("create-rate.sh", [], { ROUNDS: "1:1", NAMESPACES: "1", PER_NAMESPACE: "1", PER_AT_ONCE: "1", FAKE_REFUSE: "r0" });

    assert.equal(status, 1);
    assert.match(stderr, /could not delete 2 repositories this run made: rate-[0-9]+-1-1\/r0 rate-[0-9]+-p1\/r0\n/);
    assert.deepEqual(left, ["r0", "r0"]);
  });

  it("a container whose removal fails fails the run and is named", () => {
    const done = spawnSync("bash", ["-c", '. scripts/bench-lib.sh; CLI=$CONTAINER_CLI; start_work; own_container c1; exit 0'], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: join(dir, "rm-log"), FAKE_RM_FAILS: "1" },
    });

    assert.equal(done.status, 1);
    assert.match(done.stderr, /could not remove container c1/);
  });

  it("bench.sh refuses a source it was given that is not there, before it writes anything", async () => {
    const out = join(dir, "never");
    const { status, stderr } = await run("bench.sh", ["sessions"], { EXPRESS_REPO: join(dir, "absent.git"), BENCH_OUT: out });

    assert.equal(status, 2);
    assert.match(stderr, /EXPRESS_REPO .*absent\.git is not a repository with branch master/);
    assert.equal(existsSync(join(dir, "absent.git")), false);
    assert.equal(existsSync(out), false);
  });

  it("bench.sh writes its summary when a source it fetches cannot be fetched", async () => {
    const out = join(dir, "fetch-out");
    const { status } = await run("bench.sh", ["sessions"], { EXPRESS_URL: join(dir, "absent.git"), BENCH_SOURCES: join(dir, "sources"), BENCH_OUT: out });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "summary.md"), "utf8"), /- express: could not fetch/);
  });

  it("counts with a leading zero, or more workers than many.ts takes, are refused", () => {
    const bench = spawnSync("bash", [join(ROOT, "scripts", "bench.sh"), "--plan"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(), CONTAINER_CLI: join(dir, "cli"), FAKE_LOG: join(dir, "zero-log"), RUNS: "08" } });
    const many = spawnSync(process.execPath, ["--import", "tsx", "scripts/many.ts", "create", "ns", "r", "0", "1", "99999999999999999999"], { cwd: join(ROOT, "packages", "rivet"), encoding: "utf8" });

    assert.equal(bench.status, 2);
    assert.match(bench.stderr, /RUNS must be a whole number, got '08'/);
    assert.equal(many.status, 2);
  });

  it("a sampler that sends samples and then fails gives no peak: the figure is missing and the run fails", async () => {
    const out = join(dir, "sess-sampler");
    const { status } = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "0", SESS_OUT: out, FAKE_SAMPLER_FAILS: "1" });

    assert.equal(status, 1);
    assert.match(readFileSync(join(out, "status.txt"), "utf8"), /^missing: container anon peak \(100 ms samples\)$/m);
  });

  it("a Grove API call that prints a valid answer but fails is a failure: the namespace check refuses, a create is recorded failed and its repository deleted", async () => {
    const refused = await run("sessions.sh", ["churn"], { SESSIONS: "1", COMMITS: "1", IDLE: "0", SESS_OUT: join(dir, "sess-api"), FAKE_EXISTS_STATUS: "1" });

    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /grove's API does not answer/);

    const out = join(dir, "perf-api");
    const made = await run("perf.sh", ["measure"], { SERVERS: "grove", BIG_RUNS: "1", RUNS: "1", CONC: "1", CONC_RUNS: "1", SLEEP_RUNS: "0", PERF_REPO: join(dir, "src"), PERF_OUT: out, FAKE_API_STATUS: "1" });

    assert.equal(made.status, 1);
    assert.match(readFileSync(join(out, "status.txt"), "utf8"), /^failed: grove create failed, run 1$/m);
    assert.ok(made.calls.includes("deleting express-1"));
  });

  it("ref checks fail when git fails, though it printed the expected value", () => {
    const fakes = join(dir, "lying-git");

    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "git"), "#!/bin/sh\nprintf 'abc\\trefs/heads/main\\n'\nexit 1\n");
    chmodSync(join(fakes, "git"), 0o755);

    const check = (fn: string) => spawnSync("bash", ["-c", `. scripts/bench-lib.sh; ${fn}`], { cwd: ROOT, env: { ...process.env, PATH: onPath(fakes) } }).status;

    assert.deepEqual(["tracks . abc", "holds . abc", "serves url abc"].map(check), [1, 1, 1]);
  });

  it("readings of 2^31 and more come out as whole digits, whichever awk the server has", () => {
    const cli = join(dir, "big-readings");

    writeFileSync(cli, `#!/bin/sh
case "$*" in
  *cpu.stat*) echo "usage_usec 3000000000123" ;;
  *memory.stat*) echo "anon 2251799813685248" ;;
  *"du -sb"*) echo "2251799813685248 /root/.rivetkit" ;;
  *meminfo*) echo "MemAvailable: 2251799813685 kB" ;;
esac
`);
    chmodSync(cli, 0o755);

    const read = spawnSync("bash", ["-c", `. scripts/bench-lib.sh; CLI=${cli}; C=c; cpu_ms c; anon_mib c; data_kib; mem_available; df_pair "$(printf 'Filesystem 1024-blocks Used Available\\nfake 4398046511104 0 3298534883328 50%% /\\n')"`], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath() } });

    assert.equal(read.stdout, "3000000000\n2147483648\n2199023255552\n2199023255\n4294967296 3221225472\n");
  });

  it("the benchmark scripts refuse to start on a host without pgrep, which they need to stop what they started", () => {
    const bare = join(dir, "no-pgrep");
    const date = spawnSync("sh", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();

    mkdirSync(bare, { recursive: true });
    writeFileSync(join(bare, "date"), `#!/bin/sh\nexec ${date} "$@"\n`);
    chmodSync(join(bare, "date"), 0o755);

    const loaded = spawnSync("/bin/bash", ["-c", ". scripts/bench-lib.sh; echo loaded"], { cwd: ROOT, encoding: "utf8", env: { PATH: bare } });

    assert.deepEqual([loaded.status, loaded.stdout, loaded.stderr], [1, "", "the benchmark scripts need pgrep (procps) to stop the processes they start\n"]);
  });

  it("a clock that fails is a missing figure, never a time", async () => {
    const fakes = join(dir, "broken-perl");

    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "perl"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(fakes, "perl"), 0o755);

    const timed = spawnSync("bash", ["-c", "unset EPOCHREALTIME; . scripts/bench-lib.sh; t=$(now); echo \"now=$? [$t]\"; m=$(ms_since 5); echo \"since=$? [$m]\""], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: onPath(fakes) },
    });

    assert.equal(timed.stdout, "now=1 []\nsince=1 []\n");
  });

  it("bench-server.sh refuses the main instance spelled another way, by its directory or by its container's id, before it syncs or restarts anything", async () => {
    const fakes = join(dir, "main-fakes");

    mkdirSync(join(dir, "main-host", "grove-perf"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh\nprintf '%s\\n' "ssh $*" >> "$FAKE_LOG"\nshift\ncase "$*" in *"bash -s"*) exec sh -c "$*" ;; esac\n`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), "#!/bin/sh\ncase \"$*\" in \"container exists 0123456789ab\") exit 0 ;; esac\nexit 1\n");

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    const target = { PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: join(dir, "main-host", "grove-perf"), GROVE_PORT: "8793", EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master" };
    const slashed = await run("bench-server.sh", [], { ...target, GROVE_DIR: "/root//grove/" });
    const byId = await run("bench-server.sh", [], { ...target, GROVE_CONTAINER: "0123456789ab" });

    assert.deepEqual([slashed.status, slashed.calls], [2, []]);
    assert.match(slashed.stderr, /are the main instance; a benchmark runs on an instance of its own/);
    assert.deepEqual([byId.status, byId.calls.map((c) => c.split(" ")[0])], [2, ["ssh"]]);
    assert.match(byId.stderr, /^a container named 0123456789ab exists; the run creates 0123456789ab anew for each part and touches no container it did not create: remove it, or name another$/m);
  });

  it("bench-server.sh checks the server's room before it syncs or builds, refuses without it, and limits the build and install containers' memory", async () => {
    const fakes = join(dir, "server-fakes");
    const host = join(dir, "server-host");

    mkdirSync(join(host, "grove-perf"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh
printf '%s\\n' "ssh $*" >> "$FAKE_LOG"
shift
case "$*" in *"bash -s"*) exec sh -c "$*" ;; esac
`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), "#!/bin/sh\necho \"Error: no such container\" >&2\nexit 1\n");

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    const server = (availableMib: number) => {
      writeFileSync(join(host, `meminfo-${availableMib}`), `MemTotal: 8000000 kB\nMemAvailable: ${availableMib * 1024} kB\n`);

      return {
        PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: join(host, "grove-perf"),
        GROVE_PORT: "8793", HOST_MEMINFO: join(host, `meminfo-${availableMib}`), EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master",
      };
    };

    const short = await run("bench-server.sh", [], server(2000));

    assert.equal(short.status, 1);
    assert.match(short.stderr, /not enough room to prepare the server: 3072 MiB of memory needed for the build and install containers' limit, 2000 available/);
    assert.deepEqual(short.calls.map((c) => c.split(" ")[0]), ["ssh"]);

    const room = await run("bench-server.sh", [], server(5000));
    const builds = room.calls.filter((c) => c.includes("podman run --rm"));

    assert.equal(room.calls[0]?.startsWith("ssh u@h env "), true);
    assert.equal(room.calls[1]?.startsWith("rsync "), true);
    assert.equal(builds.length, 2);
    assert.ok(builds.every((c) => c.includes("--memory 3g")), builds.join("\n"));
  });

  it("bench-server.sh --plan before the first run, with no container, directory or image there, says what the run creates and whether it fits, and creates nothing", async () => {
    const fakes = join(dir, "first-plan-fakes");
    const target = join(dir, "first-plan-host", "grove-perf");

    mkdirSync(join(dir, "first-plan-host"), { recursive: true });
    mkdirSync(fakes, { recursive: true });
    writeFileSync(join(fakes, "ssh"), `#!/bin/sh\nprintf '%s\\n' "ssh $*" >> "$FAKE_LOG"\nshift\nexec sh -c "$*"\n`);
    writeFileSync(join(fakes, "rsync"), `#!/bin/sh\nprintf '%s\\n' "rsync $*" >> "$FAKE_LOG"\n`);
    writeFileSync(join(fakes, "podman"), `#!/bin/sh\nprintf '%s\\n' "podman $*" >> "$FAKE_LOG"\necho "Error: no such container" >&2\nexit 1\n`);

    for (const tool of ["ssh", "rsync", "podman"]) chmodSync(join(fakes, tool), 0o755);

    const plan = async (availableMib: number) => {
      writeFileSync(join(dir, `first-plan-meminfo-${availableMib}`), `MemTotal: 8000000 kB\nMemAvailable: ${availableMib * 1024} kB\n`);

      return run("bench-server.sh", ["--plan"], {
        PATH: `${fakes}:${fakeDf(76000, 7000)}`, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: target, GROVE_PORT: "8793",
        HOST_MEMINFO: join(dir, `first-plan-meminfo-${availableMib}`), EXPRESS_REPO: join(dir, "src"), WORKERD_REPO: join(dir, "src"), WORKERD_BRANCH: "master",
      });
    };

    const fits = await plan(5000);
    const short = await plan(2000);

    const restart = [
      "the build (scripts/dev.sh build) creates or replaces, and keeps:",
      `  directory ${target}, this checkout synced into it with --delete, and the cargo registry, target and node_modules inside it: not there, created`,
      "  image docker.io/library/rust:1.99.1-slim-bookworm: not there, pulled",
      "  image docker.io/library/node:22-bookworm-slim: not there, pulled",
      "  and runs two throwaway --rm containers, under 3072 MiB each, that build the addon and install the dependencies",
      "  then bench.sh starts grove, with the test limits and under 3072 MiB, in a container of its own on a volume of its own for each part",
    ].join("\n");

    assert.equal(fits.status, 0, fits.stderr);
    assert.ok(fits.stdout.startsWith(`${restart}\nparts: git sessions forks cloudflare\n`), fits.stdout);
    assert.ok(fits.stdout.includes("\nfor each part, a new volume grove-bench-<id>-<part> and a new container grove-perf on it, created for the part and removed after it: each part's figures are its own\n"), fits.stdout);
    assert.match(fits.stdout, /^ {2}a plain git server: container grove-perf-git, and image localhost\/grove-perf-git if it is not there already \(podman\)$/m);
    assert.match(fits.stdout, /^the server has room to build, install and run: 1534 MiB of disk for the build and install, 3072 MiB of memory for their containers$/m);
    assert.match(fits.stdout, /^checks passed; nothing was created; grove's answer, its limits and its data's disk are checked in each part, on the instance started for it$/m);
    assert.equal(short.status, 1);
    assert.ok(short.stdout.startsWith(restart), short.stdout);
    assert.match(short.stderr, /^not enough room to prepare the server: 3072 MiB of memory needed for the build and install containers' limit, 2000 available/m);

    for (const { calls } of [fits, short]) {
      assert.deepEqual(calls.filter((c) => !/^ssh u@h env GROVE_CONTAINER=grove-perf GROVE_PORT=8793 BENCH_PRECHECK=plan |^podman (image|container) exists /.test(c)), []);
    }

    assert.equal(existsSync(target), false);
  });

  it("dev.sh sh and bench-server.sh refuse a target the caller did not name, and touch nothing", async () => {
    const fakes = join(dir, "remote-fakes");

    mkdirSync(fakes, { recursive: true });

    for (const tool of ["ssh", "rsync"]) {
      writeFileSync(join(fakes, tool), `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> "$FAKE_LOG"\n`);
      chmodSync(join(fakes, tool), 0o755);
    }

    const path = onPath(fakes);
    const named = { PATH: path, GROVE_HOST: "u@h", GROVE_CONTAINER: "grove-perf", GROVE_DIR: "/root/grove-perf", GROVE_PORT: "8793" };
    const unnamed = await run("dev.sh", ["sh", "true"], { PATH: path, GROVE_HOST: "u@h" });
    const partly = await run("bench-server.sh", [], { ...named, GROVE_DIR: "" });
    const main = await run("bench-server.sh", [], { ...named, GROVE_CONTAINER: "grove", GROVE_DIR: "/root/grove" });

    assert.equal(unnamed.status, 2);
    assert.match(unnamed.stderr, /dev\.sh sh syncs with --delete into GROVE_DIR: name it/);
    assert.deepEqual(unnamed.calls, []);
    assert.equal(partly.status, 2);
    assert.deepEqual(partly.calls, []);
    assert.equal(main.status, 2);
    assert.match(main.stderr, /the main instance/);
    assert.deepEqual(main.calls, []);
  });
});
