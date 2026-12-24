import argparse
import concurrent.futures as futures
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


RUNNER = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()


def run(*args, env=None):
    return subprocess.check_output(args, text=True, env=env, timeout=150).strip()


def pod(*args):
    return run("podman", *args)


def counter(group, file, key):
    for line in (group / file).read_text().splitlines():
        if line.split(maxsplit=1)[0] == key:
            return int(line.split()[1])
    raise RuntimeError(f"missing {key} in {file}")


def anon(group):
    return round(counter(group, "memory.stat", "anon") / 1048576, 2)


def measure(group, operation):
    before = peak = anon(group)
    cpu = counter(group, "cpu.stat", "usage_usec")
    with futures.ThreadPoolExecutor(1) as pool:
        start = time.monotonic()
        job = pool.submit(operation)
        while not job.done():
            peak = max(peak, anon(group))
            futures.wait([job], timeout=0.025)
        job.result()
        ms = round((time.monotonic() - start) * 1000)
        return [ms, round((counter(group, "cpu.stat", "usage_usec") - cpu) / 1000), before, max(peak, anon(group))]


def trace_source(store, output):
    source = (store / "receive.ts").read_text()
    begin = "  const writer = new PackWriter(d);"
    end = "bases: read.peakBaseBytes, ms: Math.round(performance.now() - t)"
    if source.count(begin) != 1 or source.count(end) != 1:
        raise RuntimeError("expected one pack writer and one store timing")
    probe = r"""
import { Gate } from "./sql.js";
import { addon } from "./format/addon.js";

function timeStorage() {
  const values = { stream: 0, streamCalls: 0, tx: 0, txCalls: 0, callback: 0, chunks: 0, located: 0, readBack: 0 };
  const restore = [];
  function wrap(target, name, wrapCall) {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    const call = wrapCall(target[name]);
    Object.defineProperty(target, name, { value: call, configurable: true });
    restore.push(() => descriptor ? Object.defineProperty(target, name, descriptor) : delete target[name]);
  }
  for (const name of ["feed", "read", "giveBase", "noBase", "finish"]) {
    wrap(addon.PackStream.prototype, name, original => function (...args) {
      const start = performance.now();
      const result = original.apply(this, args);
      values.stream += performance.now() - start;
      values.streamCalls++;
      return result;
    });
  }
  wrap(Gate.prototype, "transaction", original => async function (fn) {
    const start = performance.now();
    const result = await original.call(this, async gate => {
      const enter = performance.now();
      const value = await fn(gate);
      values.callback += performance.now() - enter;
      return value;
    });
    values.tx += performance.now() - start;
    values.txCalls++;
    return result;
  });
  for (const name of ["write", "charged"]) {
    wrap(Gate.prototype, name, original => async function (...args) {
      const op = name === "write" ? args[0] : args[1];
      const start = performance.now();
      const result = await original.apply(this, args);
      const ms = performance.now() - start;
      if (op === "putLocated") values.located += ms;
      if (op === "writeChunks") values.chunks += ms;
      if (op === "readBackChunks") values.readBack += ms;
      return result;
    });
  }
  return () => {
    for (const undo of restore) undo();
    console.log("pack-timing " + JSON.stringify(values));
    return {};
  };
}
"""
    output.write_text(probe + source.replace(begin, "  const report = timeStorage();\n" + begin)
                      .replace(end, end + ", ...report()"))


def profile_source(source, output):
    start = source.read_text()
    hook = "    await registry.startAndWait();"
    if start.count(hook) != 1:
        raise RuntimeError("expected one registry startup")
    output.write_text(start.replace(hook, hook + r"""
    const { getHeapStatistics } = await import("node:v8");
    let collect = process.env.GROVE_PROFILE_GC === "1";
    process.on("SIGUSR2", async () => {
      const { heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
      const { total_physical_size: heapPhysical } = getHeapStatistics();
      const metrics = await (await registry.routes.prometheusMetrics()).text();
      const pager = /^rivet_rivetkit_sqlite_pager_cache_bytes (\S+)$/m.exec(metrics);
      const engine = await (await fetch("http://127.0.0.1:6430/metrics")).text();
      const committed = /^rivet_process_allocator_bytes\{kind="committed"\} (\S+)$/m.exec(engine);
      const block = /^rivet_depot_cold_store_cache_bytes\{cache="block"\} (\S+)$/m.exec(engine);
      if (collect) {
        collect = false;
        await global.gc({ type: "major", execution: "async" });
      }
      console.log("post-push " + JSON.stringify({
        pager: Number(pager?.[1]), committed: Number(committed?.[1]), block: Number(block?.[1]),
        heapTotal, heapUsed, heapPhysical, external, arrayBuffers,
      }));
    });"""))


def usage(container, index):
    pod("kill", "--signal", "USR2", container)
    for _ in range(20):
        reports = [s for s in pod("logs", container).splitlines() if s.startswith("post-push ")]
        if len(reports) > index:
            values = json.loads(reports[index].removeprefix("post-push "))
            for name in ("pager", "committed", "block"):
                if values.get(name) is None:
                    raise RuntimeError(f"missing gauge: {name}")
            return {k: round(v / 1048576, 2) for k, v in values.items()}
        time.sleep(0.05)
    raise RuntimeError("missing post-push sample")


def mappings(proc):
    sizes = dict(heap=0, unnamed=0, named=0, file=0)
    kind = None
    with (proc / "smaps").open(errors="replace") as stream:
        for line in stream:
            if re.match(r"^[0-9a-f]+-[0-9a-f]+ ", line):
                fields = line.split(maxsplit=5)
                name = fields[5].strip() if len(fields) == 6 else ""
                if name == "[heap]":
                    kind = "heap"
                elif not name:
                    kind = "unnamed"
                elif name.startswith("["):
                    kind = "named"
                else:
                    kind = "file"
            elif line.startswith("Anonymous:"):
                if kind is None:
                    raise RuntimeError("anonymous pages without a mapping")
                sizes[kind] += int(line.split()[1])
    sizes["rollup"] = counter(proc, "smaps_rollup", "Anonymous:")
    if not sum(sizes[k] for k in sizes if k != "rollup"):
        raise RuntimeError("no anonymous pages in smaps")
    return {k: round(v / 1024, 2) for k, v in sizes.items()}


def resident(group, server_pid):
    result = {"anon": anon(group)}
    for pid in (group / "cgroup.procs").read_text().split():
        proc = Path("/proc", pid)
        try:
            if pid == server_pid:
                role = "server"
                result["mappings"] = mappings(proc)
            elif "rivet-engine" in (proc / "cmdline").read_bytes().decode():
                role = "engine"
            else:
                continue
            result[role] = round(counter(proc, "status", "RssAnon:") / 1024, 2)
        except FileNotFoundError:
            continue
    return result


def create_repo(container, plain):
    if plain:
        pod("exec", container, "git", "init", "-q", "--bare", "-b", "main", "/srv/git/repo.git")
        return "http://127.0.0.1:39781/git/repo.git", dict(os.environ, GIT_TERMINAL_PROMPT="0")
    response = pod("exec", container, "node", "--import", "tsx", "scripts/api.ts", "test", "create", "repo")
    token = json.loads("\n".join(s for s in response.splitlines() if not s.startswith("level=")))["token"]
    env = dict(os.environ, GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="http.extraHeader",
               GIT_CONFIG_VALUE_0="Authorization: Bearer " + token, GIT_TERMINAL_PROMPT="0")
    return "http://127.0.0.1:39781/test/repo.git", env


def trial(args, mode, container):
    plain = mode == "git"
    if not plain:
        for _ in range(60):
            if "grove: git on" in pod("logs", container):
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("no server start line")

    pid = pod("inspect", "--format", "{{.State.Pid}}", container)
    path = Path("/proc", pid, "cgroup").read_text().split("::")[-1].strip()
    group = Path("/sys/fs/cgroup") / path.lstrip("/")
    time.sleep(2)
    result = dict(test=args.test, mode=mode, idle=anon(group))
    branch = "master" if args.test == "express" else "main"
    tip = run("git", "-C", args.repo, "rev-parse", branch)
    result["tip"] = tip
    result["runner"] = RUNNER
    result["image"] = pod("inspect", "--format", "{{.Image}}", container)
    result["client"] = run("git", "--version")
    result["server"] = pod("exec", container, "git" if plain else "node", "--version")
    url, env = create_repo(container, plain)
    time.sleep(1)
    result["push"] = measure(group, lambda: run("git", "-C", args.repo, "push", "-q", url, branch + ":refs/heads/main", env=env))
    if run("git", "ls-remote", url, "refs/heads/main", env=env).split()[0] != tip:
        raise RuntimeError("wrong remote tip")
    if args.profile:
        start = time.monotonic()
        cpu = counter(group, "cpu.stat", "usage_usec")
        result["retained"] = {}
        for index, sec in enumerate((0, 4, 8, 12)):
            time.sleep(max(0, start + sec - time.monotonic()))
            sample = resident(group, pid)
            if not plain:
                sample.update(usage(container, index))
            result["retained"][str(sec)] = sample
        result["profileCpuMs"] = round((counter(group, "cpu.stat", "usage_usec") - cpu) / 1000)
    if not plain:
        logs = pod("logs", container).splitlines()
        for what in ("stored", "checked"):
            lines = [s for s in logs if f'msg="push {what}"' in s]
            elapsed = re.search(r" ms=(\d+)", lines[-1]) if lines else None
            if not elapsed:
                raise RuntimeError(f"missing push {what} timing")
            result[what] = int(elapsed[1])
            if what == "stored":
                result["ingest"] = {key: int(value) for key, value in re.findall(r" (objects|transactions|rereads|bases)=(\d+)", lines[-1])}
                if len(result["ingest"]) != 4:
                    raise RuntimeError("missing ingest counters")
        if args.trace_store:
            trace, = [json.loads(s.removeprefix("pack-timing ")) for s in logs if s.startswith("pack-timing ")]
            if min(trace[k] for k in ("streamCalls", "txCalls", "chunks", "located")) <= 0:
                raise RuntimeError("incomplete pack timing")
            result["timing"] = trace

    with tempfile.TemporaryDirectory() as tmp:
        def clone(i):
            run("git", "clone", "-q", url, Path(tmp, str(i)), env=env)

        result["warm"] = measure(group, lambda: clone(0))
        count = 10 if args.test == "express" else 0
        if count:
            time.sleep(1)
            with futures.ThreadPoolExecutor(count) as pool:
                result["ten"] = measure(group, lambda: list(pool.map(clone, range(1, count + 1))))
        for i in range(count + 1):
            path = Path(tmp, str(i))
            if run("git", "-C", path, "rev-parse", "HEAD") != tip:
                raise RuntimeError(f"wrong tip in clone {i}")
            run("git", "-C", path, "fsck", "--full", "--strict")
    print(json.dumps(result), flush=True)


def main(profile):
    parser = argparse.ArgumentParser()
    parser.add_argument("test", choices=["express", "workerd"])
    parser.add_argument("repo", type=Path)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("modes", nargs="+", choices=["launcher", "direct", "sql", "release", "pager", "engine", "engine48", "collect", "mmap16", "git"])
    parser.add_argument("--node-image", default="docker.io/library/node:22-bookworm-slim")
    parser.add_argument("--git-image", default="localhost/grove-perf-git")
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--trace-store", action="store_true")
    args = parser.parse_args()
    if args.profile and "launcher" in args.modes:
        parser.error("profiling needs a direct server process")
    if "collect" in args.modes and not args.profile:
        parser.error("collect requires --profile")
    if args.trace_store and any(mode not in ("engine", "engine48") for mode in args.modes):
        parser.error("--trace-store needs engine or engine48 mode")
    root = Path(__file__).resolve().parents[2]
    store = root / "packages/store/src"
    env = [
        "GROVE_LISTEN=0.0.0.0", "GROVE_PUBLIC_URL=http://127.0.0.1:39781",
        "MALLOC_ARENA_MAX=2", "RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES=1024",
        "GROVE_TEST_HOOKS=1", "GROVE_TEST_MAX_PUSH_BYTES=134217728", "GROVE_TEST_MAX_OBJECTS=250000",
        "GROVE_TEST_MAX_INFLATED_BYTES=8589934592",
    ]
    for mode in args.modes:
        if mode == "git":
            server = ["-p", "127.0.0.1:39781:8080", args.git_image]
        else:
            current = mode in ("engine", "engine48", "collect", "mmap16")
            mount = ["-v", f"{store}:/w/packages/store/src:ro"] if current or mode in ("sql", "release", "pager") else []
            start = (root if current else args.baseline) / "packages/rivet/src/start.ts"
            if args.profile:
                profile_source(start, profile)
            if args.profile or current:
                mount += ["-v", f"{profile if args.profile else start}:/w/packages/rivet/src/start.ts:ro"]
            if args.trace_store:
                trace = profile.with_name("receive.ts")
                trace_source(store, trace)
                mount += ["-v", f"{trace}:/w/packages/store/src/receive.ts:ro"]
            threshold = 16384 if mode == "mmap16" else 65536
            flags = [*env, f"MALLOC_MMAP_THRESHOLD_={threshold}"]
            if mode == "release":
                flags.append("RIVETKIT_SQLITE_OPT_IDLE_RELEASE_MS=5000")
            if mode in ("pager", "engine48"):
                flags.append("RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=49152")
            cmd = ["npx", "tsx"] if mode == "launcher" else ["node", "--require", "tsx/preflight", "--import", "tsx"]
            if "collect" in args.modes:
                cmd.append("--expose-gc")
                flags.append("GROVE_PROFILE_GC=" + ("1" if mode == "collect" else "0"))
            server = ["-p", "127.0.0.1:39781:8787", *[part for value in flags for part in ["-e", value]],
                      "-v", f"{args.baseline.resolve()}:/w", *mount, "-w", "/w/packages/rivet",
                      args.node_image, *cmd, "--max-semi-space-size=4", "src/server.ts"]
        container = pod("run", "-d", "--memory", "3g", *server)
        try:
            trial(args, mode, container)
        finally:
            pod("rm", "-ft", "5", container)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as work:
        main(Path(work, "start.ts"))
