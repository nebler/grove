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
let timeline = null;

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
  record: () => {
    clearInterval(timeline);
    timeline = setInterval(() => write("t", usage()), 100).unref();
  },
  stop: () => {
    clearInterval(timeline);
    timeline = null;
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
