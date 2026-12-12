import hashlib
import json
from pathlib import Path
import runpy
import unittest


HERE = Path(__file__).resolve().parent
BATCHES = runpy.run_path(str(HERE / "clone-pairs.py"))["batches"]
MEASUREMENTS = json.loads((HERE.parents[1] / "docs" / "clone-memory-2026-12-12.json").read_bytes())


def reordered(host, order):
    data = MEASUREMENTS[host]
    rows = [data["rows"][i] for i in order]
    lines = "".join(json.dumps(row) + "\n" for row in rows)
    return dict(data, rows=rows, rowsSha256=hashlib.sha256(lines.encode()).hexdigest())


class ClonePairs(unittest.TestCase):
    def test_both_recorded_schedules_pass(self):
        for host in ("linux", "desktop"):
            self.assertEqual(len(BATCHES(MEASUREMENTS[host])), 12)

    def test_equal_counts_do_not_replace_reversing_each_pair(self):
        order = list(range(24))
        order[:4] = [1, 0, 3, 2]
        with self.assertRaisesRegex(ValueError, "reverse"):
            BATCHES(reordered("linux", order))

    def test_every_setting_must_occupy_every_position_equally(self):
        order = list(range(48))
        order[0], order[1] = order[1], order[0]
        with self.assertRaisesRegex(ValueError, "position"):
            BATCHES(reordered("desktop", order))

    def test_rotating_positions_alone_does_not_balance_neighbors(self):
        data = MEASUREMENTS["desktop"]
        order = []
        for i in range(12):
            start = 4 * i
            positions = {row["mode"]: j for j, row in enumerate(data["rows"][start:start + 4], start)}
            order.extend(positions[data["modes"][(i + j) % 4]] for j in range(4))
        with self.assertRaisesRegex(ValueError, "adjacent"):
            BATCHES(reordered("desktop", order))
