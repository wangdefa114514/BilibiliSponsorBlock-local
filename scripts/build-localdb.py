#!/usr/bin/env python3
"""Build the bundled segment database for local mode.

Downloads the archived BilibiliSponsorBlock database (https://bsbsb-archive.pages.dev/),
verifies its SHA-256, and writes:

  public/localdb/<xx>.json      sharded by the first 2 hex chars of sha256(videoID):
                                { "<4-char prefix>": [ {"videoID": ..., "segments": [...]}, ... ] }
                                i.e. exactly what the server's /api/skipSegments/<prefix> returned
  public/ai-eval-samples.json   labeled sponsor segments used by the AI accuracy evaluation

Standard library only.  Usage:
  python3 scripts/build-localdb.py                 # download into tmp/ and build
  python3 scripts/build-localdb.py --zip path/to/database.zip
"""
import argparse
import csv
import hashlib
import io
import json
import os
import random
import sys
import urllib.request
import zipfile
from collections import defaultdict

ARCHIVE = "https://bsbsb-archive.pages.dev/"
PARTS = ["database.zip.part001", "database.zip.part002", "database.zip.part003"]
EXPECTED_SHA256 = "D57D8CF54CA2DF3F60F03F1C66CB34A5E8AA66BFF53EA0FD5AC2E118A079D197"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

csv.field_size_limit(2**31 - 1)


def download(dest: str) -> None:
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    digest = hashlib.sha256()
    with open(dest, "wb") as out:
        for part in PARTS:
            print(f"downloading {part} ...")
            with urllib.request.urlopen(ARCHIVE + part, timeout=300) as resp:
                while chunk := resp.read(1 << 20):
                    out.write(chunk)
                    digest.update(chunk)
    if digest.hexdigest().upper() != EXPECTED_SHA256:
        os.remove(dest)
        sys.exit("SHA-256 mismatch: archive download is corrupt")


def verify(path: str) -> None:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            digest.update(chunk)
    if digest.hexdigest().upper() != EXPECTED_SHA256:
        sys.exit(f"SHA-256 mismatch for {path}")


def read_rows(zip_path: str):
    with zipfile.ZipFile(zip_path) as z, z.open("sponsorTimes.csv") as raw:
        yield from csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8", newline=""))


def rank(s):
    return (s["locked"], s["votes"], s["views"])


def choose(rows):
    """Per (cid, category, actionType): among overlapping segments keep the best one
    (locked first, then votes, then views), like the server's overlap selection."""
    groups = defaultdict(list)
    for s in rows:
        groups[(s["cid"], s["category"], s["actionType"])].append(s)
    chosen = []
    for (_cid, _cat, action), segs in groups.items():
        if action == "full":
            chosen.append(max(segs, key=rank))
            continue
        segs.sort(key=lambda s: s["start"])
        cluster, cluster_end = [], -1.0
        for s in segs:
            if cluster and s["start"] < cluster_end:
                cluster.append(s)
                cluster_end = max(cluster_end, s["end"])
            else:
                if cluster:
                    chosen.append(max(cluster, key=rank))
                cluster, cluster_end = [s], s["end"]
        if cluster:
            chosen.append(max(cluster, key=rank))
    return chosen


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--zip", help="use an already downloaded database.zip")
    parser.add_argument("--eval-samples", type=int, default=60, help="number of AI evaluation samples")
    args = parser.parse_args()

    zip_path = args.zip or os.path.join(ROOT, "tmp", "database.zip")
    if args.zip:
        verify(zip_path)
    elif not os.path.exists(zip_path):
        download(zip_path)
    else:
        verify(zip_path)

    videos = defaultdict(list)
    hashes = {}
    eval_pool = defaultdict(list)
    for r in read_rows(zip_path):
        try:
            votes = int(r["votes"])
            start, end = float(r["startTime"]), float(r["endTime"])
        except ValueError:
            continue
        submitted = int(r["timeSubmitted"]) if r["timeSubmitted"].isdigit() else 0
        vid = r["videoID"]
        if votes <= -2 or r["hidden"] == "1" or r["shadowHidden"] == "1" or not vid.startswith("BV"):
            continue
        hashes[vid] = r["hashedVideoID"] or hashlib.sha256(vid.encode()).hexdigest()
        seg = {
            "start": start, "end": end, "votes": votes,
            "locked": int(r["locked"] or 0), "views": int(r["views"] or 0),
            "UUID": r["UUID"], "category": r["category"], "actionType": r["actionType"],
            "videoDuration": float(r["videoDuration"] or 0), "cid": r["cid"] or "",
        }
        videos[vid].append(seg)
        # evaluation pool: recent, upvoted sponsor skips
        if (r["category"] == "sponsor" and r["actionType"] == "skip" and r["cid"]
                and votes >= 1 and submitted >= 1751328000000 and end - start >= 5):
            eval_pool[(vid, r["cid"])].append((start, end))

    out_dir = os.path.join(ROOT, "public", "localdb")
    os.makedirs(out_dir, exist_ok=True)
    shards = defaultdict(lambda: defaultdict(list))
    n_segments = 0
    for vid, rows in videos.items():
        segs = sorted(choose(rows), key=lambda s: s["start"])
        h = hashes[vid]
        shards[h[:2]][h[:4]].append({
            "videoID": vid,
            "segments": [{
                "segment": [s["start"], s["end"]],
                "cid": s["cid"],
                "UUID": s["UUID"][:20],  # only a local identifier now; the full 65 chars cost ~25 MB
                "locked": s["locked"],
                "votes": s["votes"],
                "category": s["category"],
                "actionType": s["actionType"],
                "videoDuration": s["videoDuration"],
            } for s in segs],
        })
        n_segments += len(segs)

    size = 0
    for shard, data in shards.items():
        path = os.path.join(out_dir, shard + ".json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        size += os.path.getsize(path)

    keys = sorted(eval_pool)
    random.Random(42).shuffle(keys)
    samples = []
    for key in keys[: args.eval_samples]:
        merged = []
        for s, e in sorted(eval_pool[key]):
            if merged and s < merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], e)
            else:
                merged.append([s, e])
        samples.append({"bvid": key[0], "cid": key[1], "sponsor": [[round(a, 1), round(b, 1)] for a, b in merged]})
    with open(os.path.join(ROOT, "public", "ai-eval-samples.json"), "w", encoding="utf-8") as f:
        json.dump(samples, f, ensure_ascii=False)

    mismatch = sum(1 for v, h in hashes.items() if hashlib.sha256(v.encode()).hexdigest() != h)
    print(f"videos={len(videos)} segments={n_segments} shards={len(shards)} "
          f"size={size / 1e6:.1f}MB eval_samples={len(samples)} hash_mismatch={mismatch}")


if __name__ == "__main__":
    main()
