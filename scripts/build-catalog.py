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
    denylist = {
        line.split("#")[0].strip().upper()
        for line in (Path(__file__).parent / "catalog-denylist.txt").read_text().splitlines()
        if line.split("#")[0].strip()
    }
    sensitive = re.compile(
        r"\b(offensive|vulgar|derogatory|slur|obscene|sexual|genital|pornograph\w*|intercourse|excrement|"
        r"prostitut\w*|disparaging|contemptuous|pejorative|taboo|dated|outdated|old-fashioned|"
        r"suicide|genocide|holocaust|massacre|torture|rape|raped|molest\w*|lynch\w*|"
        r"mentally (?:retarded|deficient|ill|disturbed)|crippl\w*|mental defective)\b", re.I
    )
    valid = re.compile(r"[A-Z]{3,18}$")
    senses = {}
    blocked = set(denylist)
    capitalized_people = set()
    sense_rank = {}
    word_lexes = set()
    for row in source.read("wordnet/index.noun").decode().splitlines():
        if row[0].isspace():
            continue
        fields = row.split()
        for rank, offset in enumerate(fields[-int(fields[2]):], 1):
            sense_rank[("n" + offset, fields[0].upper())] = rank
    for part in ("noun", "verb", "adj", "adv"):
        for row in source.read("wordnet/data." + part).decode().splitlines():
            if not row or row[0].isspace():
                continue
            definition, gloss = row.split("|", 1)
            fields = definition.split()
            offset, lex, pos = fields[:3]
            count = int(fields[3], 16)
            lemmas = [fields[4 + i * 2].split("(")[0] for i in range(count)]
            words = sorted({lemma.upper() for lemma in lemmas if valid.fullmatch(lemma.upper())})
            index = 4 + count * 2
            pointer_count = int(fields[index])
            index += 1
            parents = []
            for pointer in range(pointer_count):
                symbol, target, target_pos, _ = fields[index + pointer * 4:index + pointer * 4 + 4]
                if symbol in ("@", "@i"):
                    parents.append(("a" if target_pos == "s" else target_pos) + target)
            key = ("a" if pos == "s" else pos) + offset
            lex_name = lexnames[int(lex)]
            senses[key] = {"words": words, "lex": lex_name, "parents": parents, "pos": key[0],
                          "lemmas": {lemma.lower() for lemma in lemmas}}
            word_lexes.update((word, lex_name) for word in words)
            if sensitive.search(gloss):
                blocked.update(words)
            if lex_name == "noun.person":
                capitalized_people.update(lemma.upper() for lemma in lemmas if lemma[:1].isupper())

    children = collections.defaultdict(list)
    for key, sense in senses.items():
        for parent in sense["parents"]:
            children[parent].append(key)

    # Roots are noun synset IDs (verified by member lemma), so unrelated senses of a
    # word such as "revolution" (rotation) or "animation" (liveliness) are not used.
    category_roots = {
        "history": {"n00973077": "war", "n08111783": "civilization", "n08363812": "monarchy",
                    "n08557482": "empire", "n08052413": "empire", "n08405723": "empire",
                    "n00962722": "revolution", "n15253139": "antiquity", "n06155567": "history"},
        "geography": {"n08168978": "country", "n08544813": "country", "n09254614": "continent",
                      "n09411430": "river", "n09359803": "mountain", "n08524735": "city",
                      "n09225146": "body_of_water", "n09366317": "natural_elevation",
                      "n09316454": "island", "n08505573": "desert", "n09287968": "geological_formation"},
        "science": {"n00015388": "animal", "n00017222": "plant", "n06084469": "chemistry",
                    "n06037666": "biology", "n06095022": "astronomy", "n06090869": "physics",
                    "n11524662": "weather", "n14622893": "chemical_element", "n09239740": "celestial_body"},
        "sports": {"n00523513": "sport", "n09820263": "athlete", "n04295881": "stadium",
                   "n07456638": "athletic_contest"},
        "arts": {"n02743547": "art", "n06364641": "literature", "n07978423": "mythology",
                 "n03876519": "painting", "n04157320": "sculpture"},
        "food": {"n00021265": "food", "n07555863": "food", "n07881800": "beverage",
                 "n07885223": "drink", "n07809096": "ingredient", "n07557434": "dish"},
        "screen": {"n06613686": "movie", "n06262567": "film", "n04404412": "television",
                   "n00908405": "animation", "n03032252": "cinema"},
        "music": {"n07020895": "music", "n10340312": "musician", "n10339966": "musician",
                  "n07028373": "melody", "n07086518": "rhythm"},
        "eras": {"n15204983": "decade", "n15248564": "era", "n15253139": "antiquity"},
        "games": {"n00455599": "game", "n00430606": "game", "n00503237": "chess",
                  "n04028315": "puzzle", "n00430140": "gambling"},
        "tech": {"n00949619": "technology", "n03082979": "computer", "n06566077": "software",
                 "n06099269": "electronics", "n06271778": "telecommunication", "n06128307": "telecommunication"}
    }
    lexical_categories = {"noun.animal": "science", "noun.plant": "science", "noun.food": "food"}
    root_categories = collections.defaultdict(set)
    for category, roots in category_roots.items():
        for key, lemma in roots.items():
            if lemma not in senses[key]["lemmas"]:
                raise ValueError(f"Category root {key} does not match {lemma}.")
            root_categories[key].add(category)

    def categories_for(key):
        if senses[key]["pos"] != "n":
            return {"general"}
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
                queue.extend((parent, depth + 1) for parent in senses[current]["parents"] if parent[0] == "n")
        return found or {"general"}

    # Familiarity uses tagged noun, verb, and adjective frequency; adverbs and
    # irregular inflections (children, feet, ...) are stored but not enabled. A word
    # with a single WordNet sense needs more tagged use (4) than a polysemous word (2),
    # which removes rare technical terms (HANDSPIKE, GLOMERULAR, FLUORESCEIN). Single-sense
    # substance, body-part, and pertainym words (THYROGLOBULIN, PLEURAL) are also skipped;
    # curated seed groups can still enable such a word.
    usage = collections.Counter()
    noun_usage = collections.Counter()
    for row in source.read("wordnet/cntlist.rev").decode().splitlines():
        fields = row.split()
        lemma, sense_type = fields[0].split("%")[0], fields[0].split("%")[1][:1]
        if sense_type in "1235":
            usage[lemma.upper()] += int(fields[-1])
        if sense_type == "1":
            noun_usage[lemma.upper()] += int(fields[-1])
    inflections = set()
    for exception in ("noun.exc", "verb.exc", "adj.exc"):
        for row in source.read("wordnet/" + exception).decode().splitlines():
            inflections.add(row.split()[0].upper())
    sense_count = collections.Counter()
    for part in ("noun", "verb", "adj"):
        for row in source.read("wordnet/index." + part).decode().splitlines():
            if not row[0].isspace():
                fields = row.split()
                sense_count[fields[0].upper()] += int(fields[2])
    content_words = {word for sense in senses.values() if sense["pos"] != "r" for word in sense["words"]}
    noun_primary = {}
    for (key, word), rank in sense_rank.items():
        noun_primary.setdefault(word, {})[key] = rank

    # Chemical elements are familiar even though their words are single-sense substances.
    element_words = set()
    pending = ["n14622893"]
    while pending:
        current = pending.pop()
        element_words.update(word for word in senses[current]["words"] if sense_rank.get((current, word)) == 1)
        pending.extend(child for child in children[current] if senses[child]["pos"] == "n")
    technical = collections.defaultdict(set)
    for word, lex_name in word_lexes:
        technical[word].add(lex_name)

    def playable_word(word):
        familiar_element = word in element_words and usage[word] >= 2
        if sense_count[word] == 1 and technical[word] <= {"noun.substance", "noun.body", "adj.pert"} and not familiar_element:
            return False
        return (word in content_words and usage[word] >= (2 if sense_count[word] > 1 or familiar_element else 4) and
                word not in blocked and len(word) <= 14 and
                word not in capitalized_people and word not in inflections)

    vocabulary = {}
    memberships = collections.defaultdict(set)
    for key, sense in senses.items():
        categories = categories_for(key)
        for word in sense["words"]:
            vocabulary[word] = {
                "word": word, "source": "wordnet-3.0", "review": "dictionary",
                "eligible": playable_word(word), "usage": usage[word]
            }
            if sense["pos"] != "n" or sense_rank.get((key, word), 99) == 1:
                memberships[word].update(categories)
    removed_seed = set()
    for category, words in seed["words"].items():
        if category == "everything":
            continue
        for word in words:
            if word in denylist:
                removed_seed.add(word)
                continue
            vocabulary[word] = {"word": word, "source": "app-seed", "review": "model-edited", "eligible": True, "usage": usage[word]}
            memberships[word].add(category)

    connections = []
    for category, groups in seed["connections"].items():
        if category == "everything":
            continue
        for group in groups:
            members = sorted(set(group["words"]))
            removed_seed.update(word for word in members if word in denylist)
            members = [word for word in members if word not in denylist]
            if len(members) < 6:
                raise ValueError(f"Curated group {category}:{group['label']} needs at least six allowed words.")
            for word in members:
                if word not in vocabulary:
                    vocabulary[word] = {"word": word, "source": "app-seed", "review": "model-edited", "eligible": True, "usage": usage[word]}
                memberships[word].add(category)
            slug = re.sub(r"[^a-z0-9]+", "-", group["label"].lower()).strip("-")
            connections.append({
                "id": f"seed:{category}:{slug}", "category": category,
                "label": group["label"], "clue": group["clue"], "source": "app-seed",
                "review": "model-edited", "relation": "association", "eligible": True,
                "words": members
            })
    if len({row["id"] for row in connections}) != len(connections):
        raise ValueError("Duplicate curated connection id.")

    # Generated groups: kinds-of (hyponym) relations beneath one concrete noun synset,
    # up to three levels down, labelled by a familiar word whose primary noun sense is
    # that synset. Members must use this sense as their primary noun sense, which keeps
    # polysemous words (knife, run, put) out of unrelated groups. Abstract, very broad
    # and very narrow parents are skipped. Overlaps between groups are intentional.
    concrete = {"noun.animal", "noun.plant", "noun.food", "noun.artifact", "noun.object", "noun.substance",
                "noun.body", "noun.location", "noun.person"}
    generic = {"ENTITY", "OBJECT", "THING", "WHOLE", "UNIT", "ABSTRACTION", "ATTRIBUTE", "STATE", "ACT", "EVENT",
               "PHYSICAL", "MATTER", "CAUSAL", "AGENT", "PERSON", "INDIVIDUAL", "GROUP", "GROUPING", "COLLECTION",
               "ARTIFACT", "SUBSTANCE", "MEASURE", "QUANTITY", "RELATION", "PROCESS", "PHENOMENON", "SOMEONE",
               "SOMETHING", "CONTAINER", "DEVICE", "INSTRUMENT", "STRUCTURE", "ORGANISM", "BEING", "FORM",
               "CONDITION", "MATERIAL", "WORK", "ACTIVITY", "CONTENT", "COMMUNICATION", "LOCATION", "REGION",
               "AREA", "PLACE", "PART", "PIECE", "STUFF", "MEMBER", "WORKER", "ADULT", "LEADER", "EXPERT",
               "MAN", "WOMAN", "TRACT", "SOLID", "MIXTURE", "SOLUTION", "BOUNDARY", "ASSISTANT", "SUPERIOR",
               "DRUG", "CROOK", "COMMODITY", "GROWNUP", "TRAVELER", "GUARDIAN", "ENCLOSURE", "OBSTRUCTION",
               "HOUSING", "HORMONE", "PROTEIN", "TISSUE", "BONE", "TERRITORY", "PROVINCE", "ARMS", "SURFACE", "TUBE", "OFFICIAL",
               "CRIMINAL", "THIEF", "FLUID", "DWELLING", "DISTRICT", "IMPLEMENT", "MOLECULE", "EMPLOYEE", "PROFESSIONAL", "CREATION", "EQUIPMENT", "FACILITY", "COVERING", "SUPPORT", "PRODUCT", "OBJECTIVE", "ORGANISM"}

    # Reviewed generated-group controls. Dropped clues are groups whose members were
    # mostly obscure or off-sense; excluded members are in a kept group but did not fit
    # the clue as a familiar example. Both are model review, not human review.
    dropped_clues = {"Machine", "Road", "Decoration", "Gun", "Parent", "Educator", "Scholar", "Defender", "Muscle",
                     "Garment", "Furniture", "Building", "Art", "Cloth", "Barrier"}
    excluded_members = {
        "Insect": {"ANDRENA", "DRONE"}, "Mammal": {"LIVESTOCK"}, "Room": {"CAB", "LOCKER", "STALL", "BAR"},
        "Organ": {"MUSCLE", "NUCLEUS", "WING"}, "Athlete": {"SOUTHPAW", "LIFTER"}, "Artist": {"MASTER"},
        "Officer": {"AIDE"}, "Clergyman": {"SHEPHERD"}, "Clothing": {"MASK", "CLOTHES", "GARMENT", "COSTUME"},
        "Vehicle": {"MISSILE", "TANK", "SULKY"}, "Scientist": {"EXPERIMENTER", "INVESTIGATOR"}, "Weapon": {"BULLET", "ICBM"}, "Metal": {"CHROME", "CALCIUM", "POTASSIUM"},
        "City": {"VIENTIANE", "NEWPORT"}, "Port": {"HARBOR", "NEWPORT"}, "Author": {"JOURNALIST"}
    }

    def descendants(key, levels):
        found = []
        frontier = [key]
        for _ in range(levels):
            frontier = [child for item in frontier for child in children[item] if senses[child]["pos"] == "n"]
            found.extend(frontier)
        return found

    for key, sense in senses.items():
        if sense["pos"] != "n" or sense["lex"] not in concrete or not sense["words"]:
            continue
        clues = [word for word in sense["words"]
                 if playable_word(word) and word not in generic and sense_rank.get((key, word)) == 1 and usage[word] >= 3
                 and noun_usage[word] * 2 >= usage[word]]
        if not clues:
            continue
        below = descendants(key, 3)
        if len(below) > 1500:
            continue
        clue = max(clues, key=lambda word: (usage[word], -len(word), word))
        if clue.title() in dropped_clues:
            continue
        related = {
            word for child in below for word in senses[child]["words"]
            if word != clue and word not in blocked and sense_rank.get((child, word)) == 1
            and noun_usage[word] * 2 >= usage[word]
        }
        related -= set(sense["words"]) | excluded_members.get(clue.title(), set())
        ranked = sorted((word for word in related if playable_word(word) and usage[word] >= 3), key=lambda word: (-usage[word], word))
        if len(ranked) < 5:
            continue
        related = set(ranked[:40])
        for category in sorted(categories_for(key)):
            connections.append({
                "id": f"wn:{key}:{category}", "category": category,
                "label": clue.lower(), "clue": clue.title(), "source": "wordnet-3.0",
                "review": "dictionary", "relation": "hyponyms",
                "eligible": True, "words": sorted(related)
            })
            for word in related:
                memberships[word].add(category)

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
    print("Denylisted seed words removed:", sorted(removed_seed))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    parser.add_argument("seed")
    parser.add_argument("--out", default="data")
    args = parser.parse_args()
    build(args.archive, args.seed, args.out)
