#!/usr/bin/env python3
"""Build the lexical catalog from the pinned WordNet archive and app seed data."""

import argparse
import collections
import gzip
import hashlib
import json
import re
import zipfile
from pathlib import Path


def build(archive, seed_file, destination):
    digest = hashlib.sha256(Path(archive).read_bytes()).hexdigest()
    if digest != "cbda5ea6eef7f36a97a43d4a75f85e07fccbb4f23657d27b4ccbc93e2646ab59":
        raise ValueError("Unexpected WordNet archive. Review the source before updating the pinned checksum.")
    source = zipfile.ZipFile(archive)
    seed = json.loads(Path(seed_file).read_text())
    lexnames = {int(row.split()[0]): row.split()[1] for row in source.read("wordnet/lexnames").decode().splitlines()}
    usage = collections.Counter()
    for row in source.read("wordnet/cntlist.rev").decode().splitlines():
        fields = row.split()
        usage[fields[0].split("%")[0].upper()] += int(fields[-1])

    sensitive = re.compile(
        r"\b(offensive|vulgar|derogatory|slur|obscene|sexual|genital|pornography|"
        r"intercourse|excrement|prostitution)\b", re.I
    )
    valid = re.compile(r"[A-Z]{3,18}$")
    senses = {}
    blocked = set()
    for part in ("noun", "verb", "adj", "adv"):
        for row in source.read("wordnet/data." + part).decode().splitlines():
            if not row or row[0].isspace():
                continue
            definition, gloss = row.split("|", 1)
            fields = definition.split()
            offset, lex, pos = fields[:3]
            count = int(fields[3], 16)
            raw_words = [fields[4 + i * 2].split("(")[0].upper() for i in range(count)]
            words = sorted({word for word in raw_words if valid.fullmatch(word)})
            index = 4 + count * 2
            pointer_count = int(fields[index])
            index += 1
            parents = []
            for pointer in range(pointer_count):
                symbol, target, target_pos, _ = fields[index + pointer * 4:index + pointer * 4 + 4]
                if symbol in ("@", "@i"):
                    parents.append(("a" if target_pos == "s" else target_pos) + target)
            key = ("a" if pos == "s" else pos) + offset
            senses[key] = {"words": words, "lex": lexnames[int(lex)], "parents": parents}
            if sensitive.search(gloss):
                blocked.update(words)

    children = collections.defaultdict(list)
    for key, sense in senses.items():
        for parent in sense["parents"]:
            children[parent].append(key)

    category_roots = {
        "history": {"HISTORY", "WAR", "CIVILIZATION", "MONARCHY", "REVOLUTION", "EMPIRE"},
        "geography": {"GEOGRAPHY", "COUNTRY", "CONTINENT", "LANDFORM", "RIVER", "MOUNTAIN", "CITY"},
        "science": {"SCIENCE", "ANIMAL", "PLANT", "WEATHER", "CHEMISTRY", "BIOLOGY", "ASTRONOMY", "PHYSICS"},
        "sports": {"SPORT", "ATHLETICS", "ATHLETE", "STADIUM"},
        "arts": {"ART", "LITERATURE", "MYTHOLOGY", "THEATER", "PAINTING", "SCULPTURE"},
        "food": {"FOOD", "DRINK", "BEVERAGE", "COOKING", "INGREDIENT"},
        "screen": {"MOVIE", "FILM", "TELEVISION", "CINEMA", "ANIMATION"},
        "music": {"MUSIC", "MUSICIAN", "MELODY", "RHYTHM"},
        "eras": {"DECADE", "ERA", "ANTIQUITY"},
        "games": {"GAME", "GAMING", "CHESS", "PUZZLE", "GAMBLING"},
        "tech": {"TECHNOLOGY", "COMPUTER", "COMPUTING", "SOFTWARE", "ELECTRONICS", "TELECOMMUNICATION"}
    }
    lexical_categories = {
        "noun.animal": "science", "noun.plant": "science", "noun.phenomenon": "science",
        "noun.food": "food", "noun.location": "geography"
    }
    root_categories = collections.defaultdict(set)
    for key, sense in senses.items():
        for category, roots in category_roots.items():
            if roots.intersection(sense["words"]):
                root_categories[key].add(category)

    def categories_for(key):
        found = set()
        queue = [(key, 0)]
        seen = set()
        while queue:
            current, depth = queue.pop()
            if current in seen or current not in senses:
                continue
            seen.add(current)
            found.update(root_categories[current])
            lex_category = lexical_categories.get(senses[current]["lex"])
            if lex_category:
                found.add(lex_category)
            if depth < 8:
                queue.extend((parent, depth + 1) for parent in senses[current]["parents"])
        return found or {"general"}

    vocabulary = {}
    memberships = collections.defaultdict(set)
    for key, sense in senses.items():
        categories = categories_for(key)
        for word in sense["words"]:
            eligible = usage[word] >= 2 and word not in blocked and len(word) <= 14
            vocabulary[word] = {
                "word": word, "source": "wordnet-3.0", "review": "dictionary",
                "eligible": eligible, "usage": usage[word]
            }
            memberships[word].update(categories)
    for category, words in seed["words"].items():
        if category == "everything":
            continue
        for word in words:
            vocabulary[word] = {"word": word, "source": "app-seed", "review": "curated", "eligible": True, "usage": usage[word]}
            memberships[word].add(category)

    connections = []
    for category, groups in seed["connections"].items():
        if category == "everything":
            continue
        for index, group in enumerate(groups):
            connections.append({
                "id": f"seed:{category}:{index}", "category": category,
                "label": group["label"], "clue": group["clue"], "source": "app-seed",
                "review": "curated", "relation": "association", "eligible": True,
                "words": sorted(set(group["words"]))
            })

    generic = {"ENTITY", "OBJECT", "THING", "WHOLE", "UNIT", "ABSTRACTION", "ATTRIBUTE", "STATE", "ACT", "EVENT"}
    for key, sense in senses.items():
        if not sense["words"]:
            continue
        clues = [word for word in sense["words"] if word not in blocked and word not in generic]
        if not clues:
            continue
        clue = max(clues, key=lambda word: (usage[word], -len(word), word))
        related = set(sense["words"])
        frontier = children[key]
        for _ in range(2):
            next_frontier = []
            for child in frontier:
                related.update(senses[child]["words"])
                next_frontier.extend(children[child])
            frontier = next_frontier
            if len(related) > 80:
                break
        related.discard(clue)
        related.difference_update(blocked)
        if not 4 <= len(related) <= 80:
            continue
        categories = categories_for(key)
        active = sum(vocabulary[word]["eligible"] for word in related)
        for category in sorted(categories):
            for word in related:
                memberships[word].add(category)
            connections.append({
                "id": f"wn:{key}:{category}", "category": category,
                "label": clue.lower(), "clue": clue.title(), "source": "wordnet-3.0",
                "review": "dictionary", "relation": "synonym-or-hyponym",
                "eligible": active >= 4, "words": sorted(related)
            })

    words = sorted(vocabulary.values(), key=lambda row: row["word"])
    links = [[word, category] for word in sorted(memberships) for category in sorted(memberships[word])]
    payload = {
        "source": {
            "id": "wordnet-3.0",
            "url": "https://wordnet.princeton.edu/",
            "archiveUrl": "https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/corpora/wordnet.zip",
            "archiveSha256": digest,
            "license": "WordNet-3.0"
        },
        "words": words, "memberships": links, "connections": connections,
        "stats": {
            "words": len(words), "playableWords": sum(row["eligible"] for row in words),
            "connections": len(connections),
            "playableConnections": sum(row["eligible"] for row in connections),
            "wordConnectionLinks": sum(len(row["words"]) for row in connections)
        }
    }
    if len(words) < 50000:
        raise ValueError(f"Expected at least 50,000 distinct words; found {len(words)}.")
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode()
    compressed = gzip.compress(raw, mtime=0)
    (destination / "catalog.json.gz").write_bytes(compressed)
    manifest = {
        "version": hashlib.sha256(compressed).hexdigest(),
        "source": payload["source"], **payload["stats"]
    }
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    (destination / "WORDNET-LICENSE.txt").write_bytes(source.read("wordnet/LICENSE"))
    public = Path("public")
    public.mkdir(exist_ok=True)
    (public / "wordnet-license.txt").write_bytes(source.read("wordnet/LICENSE"))
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    parser.add_argument("seed")
    parser.add_argument("--out", default="data")
    args = parser.parse_args()
    build(args.archive, args.seed, args.out)
