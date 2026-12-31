#!/usr/bin/env python3
"""Reproducible quality metrics for the compressed catalog. Exits non-zero on violations.

Usage: audit-catalog.py [catalog.json.gz] [--sample N] [--seed N]
The sample of playable words outside every group is printed for manual review; it is
a spot check, not a measure of correctness.
"""

import argparse
import collections
import gzip
import json
import random
import sys
from pathlib import Path


def audit(path, sample_size, seed):
    data = json.loads(gzip.decompress(Path(path).read_bytes()))
    words = {row["word"]: row for row in data["words"]}
    playable = {word for word, row in words.items() if row["eligible"]}
    groups = [group for group in data["connections"] if group["eligible"]]
    violations = []
    by_category_clue = collections.Counter((group["category"], group["clue"].lower()) for group in groups)
    for group in groups:
        members = group["words"]
        if group["clue"].upper() in members:
            violations.append(f"{group['id']}: clue is also a member")
        if by_category_clue[(group["category"], group["clue"].lower())] > 1:
            violations.append(f"{group['id']}: clue repeats within {group['category']}")
        if len(members) != len(set(members)):
            violations.append(f"{group['id']}: duplicate members")
        if any(word not in playable for word in members):
            violations.append(f"{group['id']}: member is not playable")
        floor = 6 if group["source"] == "app-seed" else 5
        if len(members) < floor:
            violations.append(f"{group['id']}: fewer than {floor} members")
    linked = {word for group in groups for word in group["words"]}
    filler = sorted(playable - linked)
    sizes = [len(group["words"]) for group in groups]
    metrics = {
        "words": len(words), "playableWords": len(playable), "enabledGroups": len(groups),
        "curatedGroups": sum(group["source"] == "app-seed" for group in groups),
        "generatedGroups": sum(group["source"] != "app-seed" for group in groups),
        "groupLinks": sum(sizes), "minGroupSize": min(sizes), "medianGroupSize": sorted(sizes)[len(sizes) // 2],
        "playableWordsInGroups": len(linked & playable), "fillerWords": len(filler),
        "wordsInMultipleGroups": sum(count > 1 for count in collections.Counter(
            word for group in groups for word in group["words"]).values()),
        "violations": len(violations)
    }
    print(json.dumps(metrics, indent=2))
    random.seed(seed)
    print("Filler sample:", " ".join(random.sample(filler, min(sample_size, len(filler)))))
    for violation in violations:
        print("VIOLATION", violation)
    return not violations


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", nargs="?", default="data/catalog.json.gz")
    parser.add_argument("--sample", type=int, default=0)
    parser.add_argument("--seed", type=int, default=1)
    args = parser.parse_args()
    sys.exit(0 if audit(args.catalog, args.sample, args.seed) else 1)
