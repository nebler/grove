import hashlib
import json
from pathlib import Path
from statistics import median


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def readings(row):
    if isinstance(row["before"], dict):
        return dict(row, before=row["before"]["anon"], peak=row["after"]["peak"], after=row["after"]["anon"])
    return row


def batches(group):
    rows = group["rows"]
    lines = "".join(json.dumps(row) + "\n" for row in rows)
    if digest(lines) != group["rowsSha256"] or {row["runner"] for row in rows} != {digest(group["script"])}:
        raise ValueError("the rows or the runner changed")

    modes = group["modes"]
    if len(rows) != 12 * len(modes):
        raise ValueError("expected twelve complete rounds")

    result = []
    for i in range(0, len(rows), len(modes)):
        batch = rows[i:i + len(modes)]
        if sorted(row["mode"] for row in batch) != sorted(modes):
            raise ValueError(f"incomplete round at row {i}")
        if any(len(row["clients"]) != 10 for row in batch):
            raise ValueError(f"missing client at row {i}")
        result.append({row["mode"]: readings(row) for row in batch})
    return result


def changes(values, baseline):
    paired = sorted(x - y for x, y in zip(values, baseline, strict=True))
    return f"{median(paired):+.1f} [{paired[2]:+.1f}, {paired[9]:+.1f}]"


def table(group):
    rounds = batches(group)
    modes = group["modes"]
    print("| Measure | Default median | " + " | ".join(modes[1:]) + " |")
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


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[2] / "docs" / "clone-memory-2026-12-12.json"
    data = json.loads(path.read_bytes())
    for name in ("desktop", "linux"):
        print(name)
        table(data[name])
