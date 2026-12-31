# Content catalog

## Sources

The original app words and model-edited association groups are combined with
**Princeton WordNet 3.0**. No commercial word pack is imported.
WordNet's permissive license permits redistribution and modification with its
copyright notice and disclaimer. Both the data directory and web app include
the notice. Do not remove them.

`data/manifest.json` records the archive URL, pinned SHA-256, generated catalog
checksum, and counts. `data/catalog.json.gz` is the generated server-side import
artifact. It is not bundled into the browser.

The archive is distributed through NLTK's data repository. Generation is local;
no room information or player data is sent to WordNet or NLTK.

## Rebuild

Requires Python 3 and installed project dependencies. Use a scratch directory
inside the project and delete it afterward:

```bash
WORK=.work
mkdir -p "$WORK"
curl --fail --location \
  https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/corpora/wordnet.zip \
  -o "$WORK/wordnet.zip"

npm exec -- tsx -e '
import {writeFileSync} from "node:fs";
import {WORD_PACKS} from "./src/server/categories.ts";
import {CONNECTIONS} from "./src/server/connections.ts";
writeFileSync(process.argv[1], JSON.stringify({words: WORD_PACKS, connections: CONNECTIONS}));
' "$WORK/seed.json"

python3 scripts/build-catalog.py "$WORK/wordnet.zip" "$WORK/seed.json"
rm -r "$WORK"
```

The builder rejects an archive that differs from the pinned checksum. Review
source and license changes before updating that pin. Gzip output is deterministic.

Rules (all deterministic, in `scripts/build-catalog.py`):

- **Raw vs enabled.** Every 3-18 letter WordNet lemma is stored. A word is enabled
  only if it has at least two tagged noun/verb/adjective occurrences (four for a
  single-sense word; single-sense substance, body-part, and pertainym words are
  skipped unless they are chemical elements), is at most
  14 letters, is not an irregular inflection or capitalized person name, is not in
  `scripts/catalog-denylist.txt`, and has no sense flagged by the sensitive-gloss
  patterns. Seed words skip the gloss patterns but not the denylist.
- **Categories.** Roots are explicit noun synset IDs (checked against their lemma
  at build time). A noun is tagged only from its primary sense; lexical files
  `noun.animal`, `noun.plant`, and `noun.food` also map to categories.
- **Generated groups.** Kinds-of relations up to three levels beneath a concrete
  noun, a familiar one-word clue (primary sense, mostly-noun usage), at least five
  enabled members whose primary noun sense is the relation, and at most 40
  members kept by usage. Overly broad or abstract parents are skipped, and
  `dropped_clues` / `excluded_members` in the build script record reviewed removals.
- **Curated groups.** `src/server/connections.ts`. IDs are `seed:category:label`.
  Review status is `model-edited`, never `reviewed`; only an SQL decision makes
  an entry `reviewed` or `blocked`. A curated group needs six allowed words, and
  its clue must not be one of its own members.
- **Boards.** A board never repeats a clue and never shows a clue as a word.

Category assignments, eligibility, and groups remain heuristics. Do not enable
dictionary entries merely to reach a larger playable count.

## PostgreSQL

Startup performs the versioned schema migration and a batched transactional
import. An advisory transaction lock serializes concurrent import attempts.
Foreign keys, primary keys, and review-state constraints reject broken links.
The import version is recorded only after all batches succeed.

Imports add or update entries and disable automatically imported content absent
from the new artifact; they do not delete records or room snapshots. To retire
content independently of an import, explicitly block it in SQL. Imported metadata does
not override entries whose review state is `reviewed` or `blocked`. Migration 2
adds the `model-edited` review state; `curated` rows from earlier imports are
updated to it on import. Future schema
changes must add a migration version, not alter an already-applied migration.

Use an authorized SQL client for maintenance, and do not widen the firewall to
all internet addresses. The app login needs permission to create the catalog
tables on the first startup. Consider a separate migration identity and a more
restricted runtime role before broader deployment.

Count stored and playable content:

```sql
SELECT count(*) AS stored,
       count(*) FILTER (WHERE eligible) AS playable
FROM catalog_words;

SELECT count(*) AS groups,
       count(*) FILTER (WHERE eligible) AS playable
FROM catalog_connections;

SELECT count(*) AS links FROM catalog_connection_words;

SELECT member.category, count(*) AS playable_words
FROM catalog_word_categories member
JOIN catalog_words word ON word.word = member.word
WHERE word.eligible
GROUP BY member.category ORDER BY member.category;
```

Review a candidate and its connections:

```sql
SELECT word, source, review, eligible, usage
FROM catalog_words WHERE word = 'TELESCOPE';

SELECT connection.label, connection.clue, connection.relation,
       connection.source, connection.review
FROM catalog_connections connection
JOIN catalog_connection_words link ON link.connection_id = connection.id
WHERE link.word = 'TELESCOPE';
```

Record a review decision (examples, not an instruction to run):

```sql
UPDATE catalog_words SET review = 'reviewed', eligible = true
WHERE word = 'TELESCOPE';

UPDATE catalog_connections SET review = 'blocked', eligible = false
WHERE id = 'connection-id-to-retire';
```

Blocking a word removes it from board queries, even if a connection is enabled.
If a group falls below three enabled words, it is excluded by the selection
query. Disabling too many groups in a category causes an explicit board-creation
error, not an unannounced fallback to another category.

Current snapshots use only the words and groups chosen for that game. The
post-game review cannot infer every real-world association or guarantee a win.

## Quality audit

`python3 scripts/audit-catalog.py [--sample N --seed N]` prints reproducible metrics
for the packaged artifact and exits non-zero on violations: a clue that is its own
member, a clue repeated within a category, duplicate or unplayable members, and
undersized groups. `--sample` prints playable words outside every group for manual
review. Semantic quality is subjective and has no global optimum, so these checks
bound known defects; they do not prove suitability. Review passes continue only
while a full enabled-group read, a filler sample, and sampled boards still produce
significant actionable findings; stop after two consecutive passes without any.

## Checks

```bash
npm run build
npm test
```

For the full PostgreSQL import and restart test, use a dedicated TLS-enabled
database and set `TEST_POSTGRES=1` plus the standard PG environment variables.
Tests assert stored counts, unique vocabulary, category membership, playable
selection, connection snapshots, SQL sampling for every category, and idempotent
restart. Never run these tests against the live database.

Deployment separately runs `scripts/smoke-live.mjs` against the deployed URL.
It creates an isolated four-seat test room, starts an Everything game, checks
hidden identities and WebSocket updates, reloads a saved reveal, and finishes
the game to verify the connection review. That room expires normally after
24 hours; it never joins or modifies a player's existing room.
