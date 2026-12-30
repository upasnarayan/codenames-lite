# codenames-lite
A lightweight Codenames-inspired multiplayer word game.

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

General Knowledge, History, Geography, Science & Nature, Sports, Literature &
Arts, Food & Drink, Movies & TV, Music, Decades & Eras, Games, and Tech.

The host can change categories in the lobby. A category selects vocabulary, not
trivia questions. Each board draws 3-4 words from each of five connection groups,
fills the remaining slots from the category, and shuffles all 25 distinct words.
Colors and the assassin are assigned independently of the connections.
Decades & Eras currently mixes the 1980s through 2000s; it does not offer a
separate decade filter.

Vocabulary is maintained in `src/server/words.ts` and
`src/server/categories.ts`. Lists were written for this app, not copied from a
commercial word pack. They are starter lists (90-100 words per themed category)
and can be expanded there. Do not add duplicates or reduce a pack below 75
distinct entries. Category labels are in `src/shared/categories.ts`.

The longer-term vocabulary target is approximately **50,000 distinct words and
terms across categories**, excluding cross-category duplicates. That expansion
is not included in this first version. New batches need checks for category
relevance, familiarity, duplicates, and source licensing; raw list size alone
does not make a useful board.

There are currently **107 prototype connection groups** in
`src/server/connections.ts`. Words can belong to multiple groups. These groups
are sufficient to exercise selection and review, not a finished content catalog.
Vocabulary and connection expansion are tracked as follow-up work. The expanded
catalog will use PostgreSQL tables for words, categories, category membership,
connections, and word-connection links, with provenance and review status.
The source-file lists are initial seed data, not the long-term storage design.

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

This is a constrained set-cover calculation over curated associations, not a
claim of an optimal human strategy or a guaranteed win. Untagged associations
can create additional risks, and the small initial dataset often cannot produce
a complete plan. Content updates cannot change the groups saved in an existing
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

There are no accounts or public room listings. Anyone with an invite can join
the lobby and choose an available role, including spymaster. Share links only
with intended players. This is not an access-controlled organization portal.

Stored data includes display names, board state, action history, and hashed seat
credentials. The app prunes expired rooms every five minutes and at startup;
database backups may retain them for the configured retention period.

Unofficial project. Not affiliated with Czech Games Edition.
