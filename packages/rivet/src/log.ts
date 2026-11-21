import type { Log } from "grove-store";

type Fields = Record<string, string | number | boolean>;

const quiet = process.env.GROVE_LOG_LEVEL === "warn";

const value = (v: string | number | boolean) => {
  const s = String(v);

  return /^[\w./:@-]+$/.test(s) ? s : JSON.stringify(s);
};

function line(level: "info" | "warn", key: string[], msg: string, fields: Fields) {
  const parts = [`level=${level}`, `repo=${value(key.join("/"))}`, `msg=${value(msg)}`, ...Object.entries(fields).map(([k, v]) => `${k}=${value(v)}`)];

  process.stdout.write(`${parts.join(" ")}\n`);
}

export function actorLog(key: string[]): Log {
  return {
    info: (msg, fields = {}) => {
      if (!quiet) line("info", key, msg, fields);
    },
    warn: (msg, fields = {}) => line("warn", key, msg, fields),
  };
}
