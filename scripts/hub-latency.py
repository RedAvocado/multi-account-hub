#!/usr/bin/env python3
"""Summarize completed five-minute gateway buckets as aggregate JSON.

    python3 -IB scripts/hub-latency.py ~/.local/share/cliproxy-hub/metrics-history.json
    python3 -IB scripts/hub-latency.py - --hours 6 --end 2026-12-28T22:25Z < metrics-history.json

Only read the gateway's version 1 history (16 MiB maximum). Output omits model
names, actor data, raw events and groups with fewer than five calls. The
window ends at a UTC boundary, exclusive. Missing buckets may indicate idle
time, retention or gaps. Calls are assigned to their completion bucket.

Percentiles interpolate pooled success histograms, as in metrics-service.cjs.
HTTP times include upload and stop at the first body chunk or headers.
WebSocket times start after response.create and stop at the first event
other than created/in_progress. Oversized compressed messages can escape
observation. Neither measures the first visible token or isolates queue time.

Overlap groups count active inferences when a call starts. Payload groups
classify five-minute provider averages with at least five calls, not individual
requests. Bytes are observed at the gateway, not necessarily wire bytes.
Differences between groups may reflect model or workload mix.
"""

import argparse
from collections import defaultdict
from datetime import datetime, timezone
import json
import os
import re
import stat
import sys

MAX_BYTES = 16 * 1024 * 1024
STEP_MS = 300_000
MIN_CALLS = 5
PROVIDERS = ("codex", "claude", "antigravity", "xai", "other")
OVERLAP = ("1", "2", "3-4", "5+")
# Last bound matches the portal's interpolation for the open-ended >600s bin.
EDGES = (0, 100, 200, 350, 500, 750, 1000, 1500, 2000, 3000, 5000, 7500,
         10000, 15000, 20000, 30000, 45000, 60000, 90000, 120000, 180000,
         300000, 600000, 900000)


def percentile(hist, percent):
    remaining = sum(hist) * percent
    if not remaining:
        return None
    for low, high, count in zip(EDGES, EDGES[1:], hist):
        mass = count * 100
        if remaining <= mass:
            return low + ((high - low) * remaining + mass // 2) // mass
        remaining -= mass


def counter(value):
    return type(value) is int and 0 <= value <= 10**15


class Totals:
    def __init__(self):
        self.calls = self.errors = self.limits = 0
        self.request = self.response = self.peak = self.active = 0
        self.first = [0] * (len(EDGES) - 1)
        self.duration = [0] * (len(EDGES) - 1)

    def add(self, row, *, model):
        # encodeModelStat and encodeBandStat in portal/metrics-service.cjs.
        if (not isinstance(row, list) or len(row) != (15 if model else 9)
                or not all(map(counter, row[:-2]))):
            raise ValueError
        calls, errors, limits = row[:3]
        if not calls or max(errors, limits) > calls:
            raise ValueError
        self.calls += calls
        self.errors += errors
        self.limits += limits
        if model:
            if not 1 <= row[9] <= 100000 or not calls <= row[10] <= calls * row[9]:
                raise ValueError
            self.request += row[3]
            self.response += row[4]
            self.peak = max(self.peak, row[9])
            self.active += row[10]
        for dst, hist, count in ((self.first, row[-2], row[5 if model else 3]),
                                 (self.duration, row[-1], row[7 if model else 5])):
            if (not isinstance(hist, list) or len(hist) > len(dst)
                    or not all(map(counter, hist)) or sum(hist) != count or count > calls - errors):
                raise ValueError
            for i, n in enumerate(hist):
                dst[i] += n

    def report(self, *, model=True):
        row = {"calls": self.calls, "errors": self.errors, "rate_limits": self.limits}
        for label, hist in (("first_event", self.first), ("duration", self.duration)):
            row[label] = {"samples": sum(hist)}
            if sum(hist) >= MIN_CALLS:
                row[label].update(p50_ms=percentile(hist, 50), p95_ms=percentile(hist, 95))
        if model:
            row.update(request_bytes=self.request, response_bytes=self.response,
                       mean_request_bytes=round(self.request / self.calls, 1),
                       mean_active=round(self.active / self.calls, 2), peak_active=self.peak)
        return row


def payload_band(size, calls):
    if size < 8 * 2**20 * calls:
        return "under_8_MiB"
    if size < 16 * 2**20 * calls:
        return "8_to_under_16_MiB"
    return "16_MiB_or_more"


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def summarize(stream, end, hours):
    data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError
    history = json.loads(data, object_pairs_hook=unique_object)
    if (not isinstance(history, dict) or type(history.get("version")) is not int
            or history["version"] != 1 or not isinstance(history.get("fine"), dict)):
        raise ValueError
    end_ms = int(end.timestamp()) * 1000
    start_ms = end_ms - hours * 3_600_000
    seen = 0
    totals = defaultdict(Totals)
    overlap = defaultdict(lambda: defaultdict(Totals))
    payload = defaultdict(lambda: defaultdict(Totals))
    windows = defaultdict(int)
    for stamp, bucket in history["fine"].items():
        if not stamp.isascii() or not stamp.isdecimal() or len(stamp) > 15 or stamp.startswith("0"):
            raise ValueError
        at = int(stamp)
        if at % STEP_MS:
            raise ValueError
        if not start_ms <= at < end_ms:
            continue
        if (not isinstance(bucket, dict) or not isinstance(bucket.get("m"), dict)
                or not isinstance(bucket.get("c"), dict)):
            raise ValueError
        seen += 1
        # Never output input keys, model names, user bands or actor tags.
        rows = defaultdict(list)
        for key, row in bucket["m"].items():
            provider, _, model = key.partition("|")
            if provider not in PROVIDERS or not re.fullmatch(r"[A-Za-z0-9._:/-]{1,120}", model):
                raise ValueError
            totals[provider].add(row, model=True)
            rows[provider].append(row)
        for provider, records in rows.items():
            calls = sum(record[0] for record in records)
            if calls >= MIN_CALLS:
                band = payload_band(sum(record[3] for record in records), calls)
                windows[provider, band] += 1
                for record in records:
                    payload[provider][band].add(record, model=True)
        for key, row in bucket["c"].items():
            provider, _, band = key.partition("|")
            if provider not in PROVIDERS or band not in OVERLAP:
                raise ValueError
            overlap[provider][band].add(row, model=False)

    providers = {}
    for provider in PROVIDERS:
        if sum(row.calls for row in overlap[provider].values()) != totals[provider].calls:
            raise ValueError
        if totals[provider].calls < MIN_CALLS:
            continue
        providers[provider] = {
            "total": totals[provider].report(),
            "by_active_at_start": {
                k: v.report(model=False) for k, v in overlap[provider].items() if v.calls >= MIN_CALLS
            },
            "by_5m_mean_request_bytes": {
                k: dict(v.report(), buckets=windows[provider, k]) for k, v in payload[provider].items()
            },
        }
    return {"end_utc_exclusive": end.strftime("%Y-%m-%dT%H:%MZ"), "hours": hours,
            "buckets_present": seen, "buckets_expected": hours * 12, "providers": providers}


def open_history(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    stream = os.fdopen(fd, "rb")
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        stream.close()
        raise ValueError
    return stream


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("history", help="metrics-history.json path or - for stdin")
    parser.add_argument("--hours", type=int, default=6, help="1 through 48 (default 6)")
    parser.add_argument("--end", help="exclusive UTC boundary YYYY-MM-DDTHH:MMZ (default latest)")
    args = parser.parse_args()
    if not 1 <= args.hours <= 48:
        parser.error("hours must be between 1 and 48")
    now = datetime.now(timezone.utc)
    end = now.replace(minute=now.minute // 5 * 5, second=0, microsecond=0)
    if args.end is not None:
        try:
            requested = datetime.strptime(args.end, "%Y-%m-%dT%H:%MZ").replace(tzinfo=timezone.utc)
        except ValueError:
            parser.error("expected a UTC timestamp YYYY-MM-DDTHH:MMZ")
        if requested.minute % 5 or requested > end:
            parser.error("end must be a completed five-minute boundary")
        end = requested
    try:
        if args.history == "-":
            result = summarize(sys.stdin.buffer, end, args.hours)
        else:
            with open_history(args.history) as stream:
                result = summarize(stream, end, args.hours)
    except (ValueError, OSError, RecursionError, OverflowError):
        parser.error("cannot read a valid bounded v1 metrics history")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
