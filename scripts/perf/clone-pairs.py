import hashlib
import json
from collections import Counter
from pathlib import Path
from statistics import median


ROUNDS = 12
INTERVAL_RANK = 3
TWO_ARENAS = "dirty_decay_ms:500,muzzy_decay_ms:0,narenas:2"


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def server_readings(row):
    if isinstance(row["before"], dict):
        return dict(row, before=row["before"]["anon"], peak=row["after"]["peak"], after=row["after"]["anon"])
    return row


def verified_rows(group):
    rows = group["rows"]
    lines = "".join(json.dumps(row) + "\n" for row in rows)
    if digest(lines) != group["rowsSha256"] or {row["runner"] for row in rows} != {digest(group["script"])}:
        raise ValueError("the rows or the runner changed")

    return rows


def check_order(rounds, modes):
    orders = [tuple(batch) for batch in rounds]
    if len(modes) == 2:
        if any(current != previous[::-1] for previous, current in zip(orders, orders[1:])):
            raise ValueError("the two settings must reverse order each round")
        return

    repeats = ROUNDS // len(modes)
    for position in zip(*orders):
        if Counter(position) != dict.fromkeys(modes, repeats):
            raise ValueError("unbalanced setting positions")
    neighbors = Counter(pair for order in orders for pair in zip(order, order[1:]))
    if any(neighbors[a, b] != repeats for a in modes for b in modes if a != b):
        raise ValueError("unbalanced adjacent settings")


def batches(group):
    rows = verified_rows(group)
    modes = group["modes"]
    if modes not in (["default", "two"], ["default", "two", "four", "eight"]):
        raise ValueError("expected the default first, followed by the arena counts")
    if len(rows) != ROUNDS * len(modes):
        raise ValueError("expected twelve complete rounds")

    result = []
    for i in range(0, len(rows), len(modes)):
        batch = rows[i:i + len(modes)]
        if sorted(row["mode"] for row in batch) != sorted(modes):
            raise ValueError(f"incomplete round at row {i}")
        if any(len(row["clients"]) != 10 for row in batch):
            raise ValueError(f"missing client at row {i}")
        result.append({row["mode"]: server_readings(row) for row in batch})
    check_order(result, modes)
    return result


def check_engine(group, desktop):
    for row in group["rows"]:
        samples = [row["before"], row["after"]] if desktop else [row]
        default = None if desktop else ""
        expected = TWO_ARENAS if row["mode"] == "two" else default
        if any(sample["engineConf"] != expected for sample in samples):
            raise ValueError(f"unexpected engine setting in {row['mode']} run")


def check_startup(data):
    opt_in = "GROVE_LOW_MEMORY=engine"
    expected = [
        ([], None),
        ([opt_in], TWO_ARENAS),
        ([opt_in, "_RJEM_MALLOC_CONF="], ""),
        ([opt_in, "_RJEM_MALLOC_CONF=narenas:4"], "narenas:4"),
        ([opt_in, "GROVE_ENGINE_DEFAULTS=1"], None),
        (["GROVE_LOW_MEMORY=1"], None),
        (["GROVE_LOW_MEMORY=pager"], None),
    ]
    rows = verified_rows(data)
    if [(row["flags"], row["engineConf"]) for row in rows] != expected or any(row["cpus"] != 8 for row in rows):
        raise ValueError("unexpected startup result")


def changes(values, baseline):
    paired = sorted(x - y for x, y in zip(values, baseline, strict=True))
    return f"{median(paired):+.1f} [{paired[INTERVAL_RANK - 1]:+.1f}, {paired[-INTERVAL_RANK]:+.1f}]"


def table(group):
    rounds = batches(group)
    modes = group["modes"]
    print("| Measure | Default median | " + " | ".join(mode.title() + " arenas" for mode in modes[1:]) + " |")
    print("| --- | ---: |" + " ---: |" * (len(modes) - 1))
    for label, measure in [
        ("Before, MiB", lambda r: r["before"] / 2**20),
        ("Peak, MiB", lambda r: r["peak"] / 2**20),
        ("Peak above start, MiB", lambda r: (r["peak"] - r["before"]) / 2**20),
        ("After, MiB", lambda r: r["after"] / 2**20),
        ("Batch, ms", lambda r: r["ten"]),
        ("Server CPU, ms", lambda r: r["cpu"]),
        ("Median client, ms", lambda r: median(r["clients"])),
        ("Slowest client, ms", lambda r: max(r["clients"])),
    ]:
        baseline, *alternatives = [[measure(b[mode]) for b in rounds] for mode in modes]
        print(f"| {label} | {median(baseline):.1f} | " + " | ".join(changes(v, baseline) for v in alternatives) + " |")

    print()
    print("| Setting | Longest batch, ms | Slower rounds | Largest paired change, ms |")
    print("| --- | ---: | ---: | ---: |")
    for mode in modes:
        longest = max(b[mode]["ten"] for b in rounds)
        if mode == "default":
            print(f"| Default | {longest} | — | — |")
            continue
        differences = [b[mode]["ten"] - b["default"]["ten"] for b in rounds]
        slower = sum(change > 0 for change in differences)
        print(f"| {mode.title()} arenas | {longest} | {slower} of {ROUNDS} | {max(differences):+d} |")


if __name__ == "__main__":
    docs = Path(__file__).resolve().parents[2] / "docs"
    check_startup(json.loads((docs / "engine-startup-2026-12-12.json").read_bytes()))
    for filename in ("clone-memory-2026-12-12.json", "engine-choice-2026-12-12.json"):
        data = json.loads((docs / filename).read_bytes())
        for name in ("desktop", "linux"):
            if filename.startswith("engine-choice-"):
                check_engine(data[name], name == "desktop")
            print(filename, name)
            table(data[name])
