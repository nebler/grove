import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type App, FIXED, HOLED, NOTES, OWN_NOTES, VISITOR_NOTES, page, templateFiles, theme } from "./apps.js";
import type { History, Replaced, State } from "./wall.js";

interface View {
  apps: App[];
  states: State[];
  own: number[];
  bytes: number;
  last: Replaced | null;
}

interface Event {
  name: string;
  data: string;
  at: number;
}

const [address = "http://127.0.0.1:8791", out = "replay.html"] = process.argv.slice(2);
const SAME_MOMENT_MS = 16;
const HISTORIES_AT_ONCE = 16;

async function* eventsOf(url: string): AsyncGenerator<Event> {
  const { body } = await fetch(url);
  let text = "";

  if (!body) return;

  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    text += chunk;

    for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
      const [, name = "", data = ""] = /^event: (.*)\ndata: (.*)$/.exec(text.slice(0, end)) ?? [];

      text = text.slice(end + 2);
      yield { name, data, at: performance.now() };
    }
  }
}

async function recorded() {
  const events: [number, number[]][] = [];
  let start = 0;

  for await (const { name, data, at } of eventsOf(`${address}/api/watch`)) {
    if (name === "view") void fetch(`${address}/api/fix`, { method: "POST" });

    if (name === "started") start = at;

    if (name === "landed") {
      const ms = Math.round(at - start);
      const latest = events.at(-1);

      if (latest && ms - latest[0] < SAME_MOMENT_MS) latest[1].push(Number(data));
      else events.push([ms, [Number(data)]]);
    }

    if (name === "done") {
      // SAFETY: the demo server sends its view as JSON.
      const view = JSON.parse(data) as View;

      return { events, view };
    }
  }

  throw new Error("the server stopped before the fix was done");
}

const { events, view } = await recorded();
const { apps, own, bytes: size, last } = view;
const histories: [string, string][][] = [];
const left = apps.entries();

await Promise.all(Array.from({ length: HISTORIES_AT_ONCE }, async () => {
  for (const [i, app] of left) {
    const answer = await fetch(`${address}/api/history?app=${app.name}`);

    // SAFETY: the demo server answers with a History as JSON.
    const { commits } = await answer.json() as History;

    histories[i] = commits.map(({ oid, message }) => [oid.slice(0, 7), message]);
  }
}));

const numbered = [0, 1, 2].map((i): [string, string] => [`%what${i}%`, `%price${i}%`]);

const html = page({ title: "%title%", tagline: "%tagline%", prices: numbered, layout: "%layout%" }, NOTES)
  .replace('<link rel="stylesheet" href="base.css">', () => `<style>${templateFiles()["base.css"]}</style>`)
  .replace('<link rel="stylesheet" href="theme.css">', () => `<style>${theme({ paper: "%paper%", ink: "%ink%", accent: "%accent%", onAccent: "%onAccent%" })}</style>`);

const recording = { apps, own, size, last, events, histories, files: { page: html, open: HOLED, fixed: FIXED, own: OWN_NOTES }, notes: VISITOR_NOTES };
const json = JSON.stringify(recording).replaceAll("<", "\\u003c");
const live = readFileSync(join(import.meta.dirname, "page.html"), "utf8");

writeFileSync(out, live.replace("</main>\n", () => `</main>\n<script id="recording" type="application/json">${json}</script>\n`));

console.log(`${out}: ${events.length} moments, ${last?.ms.toFixed(0)} ms`);
