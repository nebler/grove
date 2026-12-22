import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Notes = "shared" | "moved" | "own";

export interface Theme {
  paper: string;
  ink: string;
  accent: string;
  onAccent: string;
}

export interface App {
  name: string;
  title: string;
  tagline: string;
  prices: [string, string][];
  layout: "band" | "side" | "sun";
  theme: Theme;
  notes: Notes;
}

export interface Step {
  message: string;
  changes: Record<string, string | null>;
}

interface Trade {
  what: string;
  tagline: string;
  prices: [string, string][];
}

const PLACES = [
  "Alder", "Bramble", "Cedar", "Dune", "Ember", "Fern", "Gable", "Harbor", "Iris", "Juniper", "Kestrel", "Linden", "Maple",
  "Nettle", "Orchard", "Pine", "Quarry", "Rowan", "Saltmarsh", "Thistle", "Upland", "Vale", "Willow", "Yarrow", "Zephyr",
];

const TRADES: Trade[] = [
  { what: "Bakery", tagline: "Bread out of the oven at seven.", prices: [["Sourdough loaf", "$7"], ["Cinnamon bun", "$4"], ["Baguette", "$3"]] },
  { what: "Coffee", tagline: "Two grinders, one very good dog.", prices: [["Espresso", "$3"], ["Flat white", "$4.50"], ["Beans, 250 g", "$14"]] },
  { what: "Bike Repair", tagline: "In by noon, back on the road by six.", prices: [["Full tune-up", "$80"], ["New chain", "$35"], ["Flat tire", "$15"]] },
  { what: "Yoga", tagline: "Small classes above the hardware store.", prices: [["One class", "$16"], ["Ten classes", "$130"], ["Mat hire", "$2"]] },
  { what: "Books", tagline: "Second-hand, sorted by mood.", prices: [["Paperbacks", "$5"], ["Hardbacks", "$11"], ["Mystery bundle", "$20"]] },
  { what: "Dog Walks", tagline: "An hour in the woods, rain or not.", prices: [["One walk", "$18"], ["Five walks", "$80"], ["Puppy visit", "$12"]] },
  { what: "Plants", tagline: "Hard to kill, easy to love.", prices: [["Snake plant", "$24"], ["Pothos", "$15"], ["Repotting", "$10"]] },
  { what: "Barbers", tagline: "No appointment, no small talk.", prices: [["Haircut", "$28"], ["Beard trim", "$15"], ["Both", "$38"]] },
  { what: "Pottery", tagline: "Come for the clay, keep the bowl.", prices: [["Open studio", "$22"], ["Wheel lesson", "$55"], ["Firing", "$8"]] },
  { what: "Guitar", tagline: "First song in your first lesson.", prices: [["Half an hour", "$30"], ["One hour", "$55"], ["New strings", "$20"]] },
  { what: "Cinema", tagline: "One screen, one film a night.", prices: [["Ticket", "$9"], ["Popcorn", "$4"], ["Monthly pass", "$25"]] },
  { what: "Pizza", tagline: "Three kinds. That is the menu.", prices: [["Margherita", "$13"], ["Marinara", "$11"], ["The other one", "$15"]] },
  { what: "Flowers", tagline: "Cut this morning, two miles away.", prices: [["Small bunch", "$14"], ["Large bunch", "$32"], ["Weekly order", "$45"]] },
  { what: "Tutoring", tagline: "Math, explained until it clicks.", prices: [["One hour", "$40"], ["Exam week", "$150"], ["First hour", "Free"]] },
  { what: "Climbing", tagline: "New routes every other Tuesday.", prices: [["Day pass", "$19"], ["Shoes", "$5"], ["Beginner class", "$35"]] },
  { what: "Farm Box", tagline: "Whatever is ripe, every Thursday.", prices: [["Small box", "$22"], ["Family box", "$38"], ["A dozen eggs", "$6"]] },
  { what: "Records", tagline: "Bring one in, take one home.", prices: [["Used LP", "$12"], ["New LP", "$28"], ["Needle check", "$10"]] },
  { what: "Tailor", tagline: "Hems while you wait.", prices: [["Trouser hem", "$18"], ["New zip", "$25"], ["Suit fitting", "$60"]] },
  { what: "Surf School", tagline: "You will stand up. Eventually.", prices: [["Group lesson", "$50"], ["Private lesson", "$95"], ["Board hire", "$20"]] },
  { what: "Garden Club", tagline: "Share a spade, swap some seeds.", prices: [["A year", "$30"], ["Seed swap", "Free"], ["Tool loan", "$3"]] },
];

const PINE = "#143a2f";
const CREAM = "#f6eed6";

const THEMES: Theme[] = [
  { paper: CREAM, ink: PINE, accent: "#ee6123", onAccent: "#2a0f04" },
  { paper: "#f2dfbd", ink: "#4a2a12", accent: "#c8843f", onAccent: "#2a1505" },
  { paper: "#e4ebd9", ink: "#1f4032", accent: "#5f8a6b", onAccent: "#07190f" },
  { paper: "#fbf3e0", ink: "#39351a", accent: "#e3b23c", onAccent: "#2c2203" },
  { paper: "#f7e3d6", ink: "#55201a", accent: "#d4694f", onAccent: "#2b0a04" },
  { paper: "#dfe9e6", ink: "#143c44", accent: "#4f949c", onAccent: "#04191c" },
  { paper: "#efe8d4", ink: "#37391f", accent: "#a3a060", onAccent: "#1c1d08" },
  { paper: "#f8efe6", ink: "#432b3a", accent: "#b9788f", onAccent: "#270c17" },
];

const LAYOUTS: App["layout"][] = ["band", "side", "sun"];
const OWN = new Set([17, 94, 158, 233, 301, 377, 462]);
const MOVED = new Set([41, 126, 205, 288, 419]);

export const MOST_APPS = PLACES.length * TRADES.length;

const read = (...path: string[]) => readFileSync(join(import.meta.dirname, ...path), "utf8");

export const NOTES = "lib/notes.js";
export const HOLED = read("template", NOTES);
export const FIXED = read("fixed", NOTES);

export const blobId = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

const MOVED_NOTES = "js/visitors/notes.js";
export const OWN_NOTES = HOLED.replace("note.text", "`<b>A visitor wrote</b> ${note.text}`");

export const notesPath = (app: App) => (app.notes === "moved" ? MOVED_NOTES : NOTES);

function pick<T>(from: T[], i: number): T {
  const one = from[i % from.length];

  if (one === undefined) throw new Error("nothing to pick from");

  return one;
}

const mixed = (i: number) => createHash("sha1").update(String(i)).digest().readUInt32BE();

const SHUFFLED = Array.from({ length: MOST_APPS }, (_, i) => i).toSorted((a, b) => mixed(MOST_APPS + a) - mixed(MOST_APPS + b));

export function appAt(i: number): App {
  const spread = pick(SHUFFLED, i);
  const look = mixed(i);
  const place = pick(PLACES, spread);
  const trade = pick(TRADES, Math.floor(spread / PLACES.length));

  return {
    name: `${place} ${trade.what}`.toLowerCase().replaceAll(" ", "-"),
    title: `${place} ${trade.what}`,
    tagline: trade.tagline,
    prices: trade.prices,
    layout: pick(LAYOUTS, look >>> 8),
    theme: pick(THEMES, look),
    notes: OWN.has(i) ? "own" : MOVED.has(i) ? "moved" : "shared",
  };
}

export const appsOf = (count: number): App[] => Array.from({ length: count }, (_, i) => appAt(i));

export const page = (app: Pick<App, "title" | "tagline" | "prices"> & { layout: string }, notes: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${app.title}</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="base.css">
<link rel="stylesheet" href="theme.css">
<body class="${app.layout}">
<header>
  <h1>${app.title}</h1>
  <p>${app.tagline}</p>
</header>
<main>
  <ul class="prices">
${app.prices.map(([what, price]) => `    <li><span>${what}</span><span>${price}</span></li>`).join("\n")}
  </ul>
  <section>
    <h2>Notes from visitors</h2>
    <ul id="notes"></ul>
    <form>
      <input aria-label="Your note" placeholder="Leave a note">
      <button>Post</button>
    </form>
  </section>
</main>
<script type="module">
  import { showNote } from "./${notes}";

  const list = document.querySelector("#notes");
  const form = document.querySelector("form");

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    showNote(list, { text: form.querySelector("input").value });
    form.reset();
  });

  for (const note of await fetch("/notes.json").then((r) => r.json())) showNote(list, note);
</script>
`;

export const theme = ({ paper, ink, accent, onAccent }: Theme) => `:root {
  --paper: ${paper};
  --ink: ${ink};
  --accent: ${accent};
  --on-accent: ${onAccent};
}
`;

const PLAIN = { title: "Your business", tagline: "Say what you do.", prices: [] satisfies [string, string][], layout: "band" as const };

export const templateFiles = () => ({
  "README.md": read("template", "README.md"),
  "base.css": read("template", "base.css"),
  "index.html": page(PLAIN, NOTES),
  "theme.css": theme({ paper: "#ffffff", ink: "#222222", accent: "#dddddd", onAccent: "#222222" }),
  [NOTES]: HOLED,
});

export function stepsOf(app: App): Step[] {
  const steps: Step[] = [
    { message: `Make it ${app.title}`, changes: { "index.html": page(app, NOTES) } },
    { message: "Choose the colors", changes: { "theme.css": theme(app.theme) } },
  ];

  if (app.notes === "own") steps.push({ message: "Say who wrote each note", changes: { [NOTES]: OWN_NOTES } });

  if (app.notes === "moved") steps.push({ message: "Tidy up the folders", changes: { "index.html": page(app, MOVED_NOTES), [MOVED_NOTES]: HOLED, [NOTES]: null } });

  return steps;
}

export const VISITOR_NOTES = [
  { text: "Came in on Sunday. Lovely people." },
  { text: `<img src="data:," onerror="document.body.outerHTML='<body style=background:#10241e;color:#ee6123;padding:28px><h1>This page is mine now'">` },
];
