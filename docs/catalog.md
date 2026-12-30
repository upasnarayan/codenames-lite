# Content catalog

## Sources

The original app words and 107 association groups are combined with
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

Requires Python 3 and installed project dependencies. Use a temporary directory:

```bash
WORK=$(mktemp -d)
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
```

The builder rejects an archive that differs from the pinned checksum. Review
source and license changes before updating that pin. It normalizes case,
retains alphabetic dictionary entries of 3-18 letters, deduplicates all parts of
speech, and preserves original seed entries (including the two-letter GO).
Gzip output is deterministic. Review the manifest and run all checks before
committing generated changes. Remove the two downloaded temporary files afterward.

Category assignments, word eligibility, and inferred groups are generated
heuristics. They are not human-review labels. Do not enable all dictionary
entries merely to reach a larger playable count.

## PostgreSQL

Startup performs the versioned schema migration and a batched transactional
import. An advisory transaction lock serializes concurrent import attempts.
Foreign keys, primary keys, and review-state constraints reject broken links.
The import version is recorded only after all batches succeed.

Imports add or update entries and disable automatically imported content absent
from the new artifact; they do not delete records or room snapshots. To retire
content independently of an import, explicitly block it in SQL. Imported metadata does
not override entries whose review state is `reviewed` or `blocked`. Future schema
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
