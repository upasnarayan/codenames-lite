# WordConn
A multiplayer word-association game.

The deployed website requires a shared password stored in Azure Key Vault.
The app's managed identity resolves it; passwords are never placed in browser
code. Signed HttpOnly access cookies last one year and renew on return visits
when less than three months remain. **Lock site** removes that
browser's access cookie. Rotating the site password invalidates old cookies.
Pages, room APIs, catalog counts, and WebSockets are gated; only the sign-in
assets and the minimal process-health endpoint are public.

Retrieve the shared password privately under **Key Vault > wordconn-vault >
Secrets > website-password > Current version > Show secret value**. Share it
only with intended players. It is separate from the database administrator
password. Direct user Owners of the project resource group inherit a vault
policy to read and rotate this secret. Other authorized administrators may need
to grant themselves a secret access policy.

Dark green is the default theme. The header's **Theme** selector also offers
Blue, Purple, Rose, Amber, and Teal. The choice is saved on that browser. Each
theme has a contrasting pair of team colors; Green uses red and blue. **Team A**
and **Team B** labels stay consistent across devices, even with different themes.
Cards lift on selection and flip after a confirmed, server-approved reveal.
Reduced-motion settings disable these transitions.

## Run locally

Requires Node.js 22.12 or newer; Node.js 24 LTS is recommended.

```bash
npm ci --ignore-scripts
npm run build
npm start
```

Open `http://localhost:3000`. Invite other local browser profiles using that
address. Local files in `.data/` preserve games across restarts. They contain
the secret board and seat credentials; never serve or commit that directory.

For development, run these in separate terminals:

```bash
APP_ORIGIN=http://localhost:5173 npm run dev
npm run dev:client
```

Open `http://localhost:5173`. To access a local server from another device,
set `APP_ORIGIN` to the server's reachable origin (for example
`http://192.168.1.20:3000`) and use that same origin on every device.
Local HTTP is for a trusted development network only; use HTTPS when deployed.

## Play

1. Create a room, choose a category, and copy the invite link.
2. Each team chooses one spymaster and at least one guesser (four players minimum).
3. The host starts the game. Spymasters give a one-word clue and a number.
4. Guessers select and confirm cards. Find all your agents; avoid the assassin.

Use separate browser profiles, devices, or isolated browser contexts for different
players. Tabs in the same profile share a seat. Use a voice call or talk in person;
there is no chat.

The starting team has nine agents; the other has eight. Seven cards are neutral,
and one is the assassin. Guessers must guess once and can then stop. The usual
limit is the clue number plus one; a clue of zero allows unlimited guesses.
Neutral or opposing cards end the turn. Revealing the assassin loses immediately.
Revealing either team's last agent wins for that team.

Roles lock during a game so a player cannot view the key and switch to guessing.
Late arrivals spectate until the next lobby. The host can transfer control.
The host must be connected to start games or rematches; save the host's recovery
code in case the original device is unavailable.

Refreshes restore your seat using a private, HttpOnly cookie. For another device,
save **Your recovery code**, open the room link there, and select **Resume a seat
on another device**. A recovery code grants access to that seat. Do not share it.
Up to five devices can resume a seat; adding a sixth removes the oldest
device's session. Rooms expire 24 hours after the last saved action.

## Categories

**Everything** (default), General Knowledge, History, Geography, Science & Nature, Sports, Literature &
Arts, Food & Drink, Movies & TV, Music, Decades & Eras, Games, and Tech.

The host can change categories in the lobby. A category selects vocabulary, not
trivia questions. Each board draws 3-4 words from each of five connection groups,
fills the remaining slots from the category, and shuffles all 25 distinct words.
Colors and the assassin are assigned independently of the connections.
Everything samples connection groups across categories, rather than letting the
largest category dominate. Decades & Eras includes era-related vocabulary as well
as the original 1980s-2000s seed; it does not offer a separate decade filter.

The content catalog contains **77,130 distinct terms**, **8,537 connection
groups**, and **105,677 word-connection links**, from Princeton WordNet 3.0 and
the app's original vocabulary. Cross-category duplicates are counted once.
The original lists in `src/server/words.ts`, `categories.ts`, and `connections.ts`
are seed material, not the production catalog.

**11,131 terms and 3,193 groups are enabled for play.** The remainder are stored
for review, not automatically served in games. Dictionary-derived terms need
at least two tagged occurrences in WordNet's reference corpus, a maximum of
14 letters, and no flagged sensitive sense. Original seed words remain enabled.
This historical corpus frequency is only a familiarity heuristic, not a modern
popularity score or proof that a word or association has been human-reviewed.
The sensitive-gloss filter is conservative but not comprehensive.

Dictionary groups use synonyms and up to two levels of hyponyms (more specific
terms), with 4-80 related words and a one-word clue. Groups with at least four
enabled terms can be sampled. Categories are automatically inferred from lexical
types and ancestor concepts; some classifications and clues will need editing.
Source, review status, relation type, eligibility, and usage counts are stored
separately. This is a substantial content expansion, not a claim that every term
or connection is familiar, suitable, or manually reviewed.

In production, PostgreSQL stores the catalog in `catalog_words`,
`catalog_categories`, `catalog_word_categories`, `catalog_connections`, and
`catalog_connection_words`. `catalog_sources` records provenance and licensing.
Versioned `catalog_migrations` and checksum-keyed `catalog_imports` make startup
imports transactional and repeatable. A matching import is skipped on restart;
failed imports roll back and stop startup rather than silently reverting to
seed lists. Explicit `reviewed` and `blocked` eligibility decisions survive
subsequent imports.

Board creation samples eligible groups and words with indexed SQL queries.
It does not load the full catalog for every game. Local file-storage mode uses
the same packaged dataset in memory. All groups actually used are copied into
the room, so catalog edits cannot change existing games or post-game reviews.
`GET /api/catalog` reports actual SQL counts in production and packaged counts
locally; it does not expose room secrets.

See [catalog maintenance](docs/catalog.md) for reproduction, SQL queries, and
content review. WordNet's copyright notice and license are included in
`data/WORDNET-LICENSE.txt` and linked from the app footer.

Clues cannot be unrevealed board words. Players judge other clue conventions
(meanings, word parts, proper names) themselves.

## Post-game review

The server saves the connections used to build the board as part of the room's
snapshot. Neither guessers nor spymasters receive this metadata during play.
Once the game ends, **Best win strategy** shows both teams a clue review and the
original connection groups with card identities.

The review finds the fewest one-word clues needed to cover the agents reachable
through saved groups with no conflicting tags. It evaluates the starting board,
not the actual turn sequence. It excludes clues equal to a board word, reports
uncovered agents explicitly, and separately lists multi-word-target clues with
opposing, neutral, or assassin risks.

This is a constrained set-cover calculation over saved associations, not a
claim of an optimal human strategy or a guaranteed win. Untagged associations
can create additional risks, and the review may not produce a complete plan.
Content updates cannot change the groups saved in an existing
game. A rematch clears the old board and connection snapshot.

## Checks

```bash
npm run build
npm test
npm audit
```

Tests cover category boards, game rules, role filtering, authorization,
concurrent actions, WebSockets, recovery, expiry, restart persistence,
connection-aware selection, and post-game review. The PostgreSQL test is skipped
unless `TEST_POSTGRES=1` is set along with `PGHOST`, `PGPORT`, `PGUSER`,
`PGPASSWORD`, and `PGDATABASE`. Run it against a dedicated TLS-enabled test
database, never a production database. For a test certificate authority, set
`NODE_EXTRA_CA_CERTS` rather than disabling certificate validation.

## Hosting

See [Azure setup](docs/azure.md). The app serves its frontend, API, and WebSockets
from one origin. Production requires PostgreSQL and HTTPS.

Run **one Node process on one App Service instance**. Room actions are serialized
within that process; this version does not support multiple workers, PM2 cluster
mode, horizontal scaling, or rolling deployments that accept writes in two
instances. Adding those requires database-level concurrency control and shared
message delivery. Restart deployments briefly disconnect clients; they retry
and fetch the saved state.

There are no player accounts or public room listings. Anyone with the website
password and an invite can join
the lobby and choose an available role, including spymaster. Share links and the
password only with intended players. This is shared-password access, not
per-person authorization or an organization identity portal.

Stored data includes display names, board state, action history, and hashed seat
credentials. The app prunes expired rooms every five minutes and at startup;
database backups may retain them for the configured retention period.
