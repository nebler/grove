const fs = require("node:fs");
const inspector = require("node:inspector");

let session = null;

process.on("SIGUSR2", () => {
  if (!session) {
    session = new inspector.Session();
    session.connect();
    session.post("Profiler.enable", () =>
      session.post("Profiler.setSamplingInterval", { interval: 500 }, () => session.post("Profiler.start")));

    return;
  }

  const s = session;

  session = null;
  s.post("Profiler.stop", (err, res) => {
    if (!err) fs.writeFileSync(`${process.env.GROVE_PROF_DIR || "/tmp"}/grove-${process.pid}-${Date.now()}.cpuprofile`, JSON.stringify(res.profile));
    s.disconnect();
  });
});
