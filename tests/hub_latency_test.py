#!/usr/bin/env python3
"""Synthetic gateway histories only. No running hub, credentials or network."""

from datetime import datetime, timezone
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parent.parent / "scripts/hub-latency.py"
SPEC = importlib.util.spec_from_file_location("hub_latency", SCRIPT)
CLI = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLI)
END = datetime(2023, 6, 10, 12, 0, tzinfo=timezone.utc)
END_ARG = "2023-06-10T12:00Z"
MIB = 1024 * 1024


def bucket(n=10, size=100, hist=None, active=3, provider="claude", errors=0):
    hist = [n - errors] if hist is None else hist
    samples = sum(hist)
    band = "1" if active == 1 else "3-4"
    model_row = [n, errors, errors, n * size, n * 12, samples, 0, samples, 0,
                 active, active * n, n, 0, hist, hist]
    band_row = [n, errors, errors, samples, 0, samples, 0, hist, hist]
    return {"m": {provider + "|private-name": model_row}, "c": {provider + "|" + band: band_row},
            "u": {"private-name": {}}, "a": ["private-actor"]}


def snapshot(rows):
    fine = {str(int(END.timestamp() * 1000) - i * CLI.STEP_MS): b for i, b in rows.items()}
    return {"version": 1, "fine": fine, "coarse": fine}


def report(rows):
    return CLI.summarize(io.BytesIO(json.dumps(snapshot(rows)).encode()), END, 1)


def run(*args, data=b""):
    return subprocess.run([sys.executable, "-IB", str(SCRIPT), *args], input=data,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=6)


class HubLatencyTests(unittest.TestCase):
    def test_pooled_success_histograms_bands_and_exclusive_end(self):
        result = report({0: bucket(999), 1: bucket(10, 20, active=1),
                         12: bucket(32, 10, hist=[0, 30], errors=2), 13: bucket(999)})
        self.assertEqual((result["buckets_present"], result["buckets_expected"]), (2, 12))
        provider = result["providers"]["claude"]
        totals = provider["total"]
        self.assertEqual((totals["calls"], totals["errors"], totals["rate_limits"]), (42, 2, 2))
        self.assertEqual(totals["request_bytes"], 520)
        self.assertEqual(totals["first_event"], {"samples": 40, "p50_ms": 133, "p95_ms": 193})
        self.assertEqual(totals["duration"], totals["first_event"])
        self.assertEqual((totals["peak_active"], totals["mean_active"]), (3, 2.52))
        self.assertEqual(provider["by_active_at_start"]["1"]["first_event"]["p50_ms"], 50)
        self.assertEqual(provider["by_active_at_start"]["3-4"]["first_event"]["p50_ms"], 150)

    def test_size_limits_classify_provider_means_across_models(self):
        mixed = bucket(5, 0)
        mixed["m"]["claude|second"] = next(iter(bucket(5, 16 * MIB)["m"].values()))
        mixed["c"] = bucket(10)["c"]
        result = report({1: mixed, 2: bucket(15, 16 * MIB), 3: bucket(20, 8 * MIB - 1),
                         4: bucket(2), 5: bucket(8, provider="codex")})
        provider = result["providers"]["claude"]
        self.assertEqual(provider["total"]["calls"], 47)
        sizes = provider["by_5m_mean_request_bytes"]
        self.assertEqual(sizes["under_8_MiB"]["calls"], 20)
        self.assertEqual(sizes["8_to_under_16_MiB"]["calls"], 10)
        self.assertEqual(sizes["16_MiB_or_more"]["calls"], 15)
        self.assertEqual(sizes["16_MiB_or_more"]["buckets"], 1)
        self.assertEqual(result["providers"]["codex"]["total"]["calls"], 8)

    def test_small_groups_and_sparse_latency_are_suppressed(self):
        result = report({1: bucket(4, provider="codex"), 2: bucket(10, errors=8)})
        self.assertNotIn("codex", result["providers"])
        self.assertEqual(result["providers"]["claude"]["total"]["first_event"], {"samples": 2})
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(report({})["providers"], {})

    def test_bad_metrics_fail_closed(self):
        for i, value in [(0, True), (0, -1), (1, 2), (3, 1.1), (5, 12), (9, 0),
                         (10, 900), (13, [-1, 11]),
                         (13, [10] + [0] * 23), (13, "no"), (14, [1])]:
            b = bucket()
            next(iter(b["m"].values()))[i] = value
            with self.subTest(i=i, value=value), self.assertRaises(ValueError):
                report({1: b})

    def test_missing_or_inconsistent_overlap_fails_closed(self):
        b = bucket()
        b["c"] = bucket(20)["c"]
        with self.assertRaises(ValueError):
            report({1: b})

    def test_unknown_labels_are_not_echoed(self):
        b = bucket()
        b["c"] = {"codex|private-actor": next(iter(b["c"].values()))}
        for invalid in (b, bucket(provider="private-name")):
            proc = run("-", "--end", END_ARG, data=json.dumps(snapshot({1: invalid})).encode())
            self.assertEqual(proc.returncode, 2)
            self.assertEqual(proc.stdout, b"")
            self.assertNotIn(b"private", proc.stderr)
            self.assertNotIn(b"Traceback", proc.stderr)

    def test_bounded_read_bad_document_and_duplicate_keys(self):
        with patch.object(CLI, "MAX_BYTES", 128):
            stream = io.BytesIO(b" " * 500)
            with self.assertRaises(ValueError):
                CLI.summarize(stream, END, 1)
            self.assertEqual(stream.tell(), 129)
        for data in (b'{"version":1,"fine":{},"fine":{}}', b'{"version":7,"fine":{}}',
                     b'{"version":1,"fine":{"15":{}}}', b"null", b"[", b"\xff"):
            with self.subTest(data=data), self.assertRaises(ValueError):
                CLI.summarize(io.BytesIO(data), END, 1)

    def test_args_and_files_are_read_only(self):
        data = json.dumps(snapshot({1: bucket()})).encode()
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "metrics-history.json"
            path.write_bytes(data)
            args = ("--hours", "1", "--end", END_ARG)
            a, b = run(str(path), *args), run("-", *args, data=data)
            self.assertEqual((a.returncode, b.returncode), (0, 0), a.stderr + b.stderr)
            self.assertEqual(a.stdout, b.stdout)
            self.assertEqual(json.loads(a.stdout), report({1: bucket()}))
            self.assertEqual(path.read_bytes(), data)
            self.assertEqual(list(path.parent.iterdir()), [path])
            for bad in [("--hours", "49"), ("--hours", "0"), ("--end", "2023-06-10T11:59Z"),
                        ("--end", "9999-01-01T00:00Z"), ("--end", "x")]:
                self.assertEqual(run(str(path), *bad).returncode, 2)

    def test_open_ended_bin_and_no_samples(self):
        self.assertIsNone(CLI.percentile([], 50))
        self.assertEqual(CLI.percentile([0] * 22 + [10], 50), 750000)


if __name__ == "__main__":
    unittest.main()
