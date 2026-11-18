// Preloaded into grove's node processes for `scripts/perf.sh memory`
// (GROVE_ENV="-e NODE_OPTIONS=--require=/w/scripts/perf/memory.cjs"). Every 25 ms it reads
// process.memoryUsage() and keeps each field's peak. RivetKit runs actors in worker threads, each
// with a V8 heap of its own, and the preload runs in each: every thread answers for its own heap
// (rss is the whole process's). It takes commands from the file $GROVE_MEM_DIR/grove-mem-<pid>.cmd
// (/tmp), `<n> <word>` with n counting up, and each thread appends a JSON line per command to
// grove-mem-<pid>.out there:
//   now     the current numbers
//   peak    each field's peak since the last reset, then a reset
//   gc      a full garbage collection, then the current numbers
//   snapshot  a full garbage collection, then a heap snapshot to grove-mem-<pid>-<thread>.heapsnapshot
//   sample  starts V8's sampling heap profiler; `sampled` stops it and writes what is live by
//           allocation site to grove-mem-<pid>-<thread>.heapprofile
const fs = require("node:fs");
const inspector = require("node:inspector");
const v8 = require("node:v8");
const vm = require("node:vm");
const { threadId } = require("node:worker_threads");

const dir = process.env.GROVE_MEM_DIR || "/tmp";
const cmdFile = `${dir}/grove-mem-${process.pid}.cmd`;
let last = "";
const out = `${dir}/grove-mem-${process.pid}.out`;
const MiB = (n) => Math.round((n / 1048576) * 10) / 10;

v8.setFlagsFromString("--expose-gc");

const gc = vm.runInNewContext("gc");
let peak = {};
let session = null;

const usage = () => {
  const u = process.memoryUsage();

  return { rss: u.rss, heapTotal: u.heapTotal, heapUsed: u.heapUsed, external: u.external, arrayBuffers: u.arrayBuffers };
};

const write = (what, u) => fs.appendFileSync(out, `${JSON.stringify({ n: last.split(" ")[0], thread: threadId, what, t: Date.now(), ...Object.fromEntries(Object.entries(u).map(([k, v]) => [k, MiB(v)])) })}\n`);

const commands = {
  now: () => write("now", usage()),
  peak: () => {
    write("peak", peak);
    peak = {};
  },
  gc: () => {
    gc();
    write("gc", usage());
  },
  snapshot: () => {
    gc();
    v8.writeHeapSnapshot(`${dir}/grove-mem-${process.pid}-${threadId}.heapsnapshot`);
  },
  sample: () => {
    session = new inspector.Session();
    session.connect();
    session.post("HeapProfiler.startSampling", { samplingInterval: 16384 });
  },
  sampled: () => {
    const s = session;

    session = null;
    s?.post("HeapProfiler.stopSampling", (err, res) => {
      if (!err) fs.writeFileSync(`${dir}/grove-mem-${process.pid}-${threadId}.heapprofile`, JSON.stringify(res.profile));
      s.disconnect();
    });
  },
};

setInterval(() => {
  const u = usage();

  for (const [k, v] of Object.entries(u)) if (!(peak[k] >= v)) peak[k] = v;

  let cmd;

  try {
    cmd = fs.readFileSync(cmdFile, "utf8").trim();
  } catch {
    return;
  }

  if (cmd === last) return;

  last = cmd;
  commands[cmd.split(" ")[1]]?.();
}, 25).unref();
