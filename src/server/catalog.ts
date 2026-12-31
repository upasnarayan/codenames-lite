import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import type pg from "pg";
import { CATEGORIES, isCategory, type CategoryId } from "../shared/categories.js";
import { assembleBoard, shuffled } from "./board.js";
import type { ConnectionGroup } from "./connections.js";

interface CatalogWord {
  word: string;
  source: string;
  review: string;
  eligible: boolean;
  usage: number;
}

interface CatalogConnection extends ConnectionGroup {
  id: string;
  category: CategoryId;
  source: string;
  review: string;
  relation: string;
  eligible: boolean;
}

export interface CatalogStats {
  words: number;
  playableWords: number;
  connections: number;
  playableConnections: number;
  wordConnectionLinks: number;
}

interface CatalogData {
  source: { id: string; url: string; archiveUrl: string; archiveSha256: string; license: string };
  words: CatalogWord[];
  memberships: [string, CategoryId][];
  connections: CatalogConnection[];
  stats: CatalogStats;
}

export type Board = ReturnType<typeof assembleBoard>;

export interface BoardCatalog {
  board(category: CategoryId): Promise<Board>;
  catalogStats(): Promise<CatalogStats>;
  catalogVersion(): Promise<string>;
}

let loaded: Promise<{ data: CatalogData; version: string }> | undefined;

export function readCatalog() {
  loaded ??= (async () => {
    const [compressed, manifestText] = await Promise.all([
      readFile("data/catalog.json.gz"), readFile("data/manifest.json", "utf8")
    ]);
    const manifest: CatalogStats & { version: string } = JSON.parse(manifestText);
    const version = createHash("sha256").update(compressed).digest("hex");
    if (version !== manifest.version) throw new Error("Catalog checksum does not match its manifest.");
    const data: CatalogData = JSON.parse(gunzipSync(compressed).toString("utf8"));
    const words = new Map(data.words.map(word => [word.word, word]));
    if (words.size !== data.words.length || words.size < 50_000 || words.size !== manifest.words) {
      throw new Error("Catalog must contain at least 50,000 distinct words and match its manifest.");
    }
    for (const word of data.words) {
      if (!/^[A-Z]{2,18}$/.test(word.word) || !["app-seed", "wordnet-3.0"].includes(word.source) ||
          !["model-edited", "dictionary"].includes(word.review) || typeof word.eligible !== "boolean" ||
          !Number.isSafeInteger(word.usage) || word.usage < 0) {
        throw new Error("Invalid vocabulary record in catalog.");
      }
    }
    const memberships = new Set<string>();
    for (const [word, category] of data.memberships) {
      const key = `${word}:${category}`;
      if (!words.has(word) || !isCategory(category) || category === "everything" || memberships.has(key)) {
        throw new Error("Invalid or duplicate category membership in catalog.");
      }
      memberships.add(key);
    }
    const connectionIds = new Set<string>();
    for (const connection of data.connections) {
      if (connectionIds.has(connection.id) || !isCategory(connection.category) ||
          connection.category === "everything" || !/^[a-zA-Z]{1,32}$/.test(connection.clue) ||
          new Set(connection.words).size !== connection.words.length ||
          connection.words.some(word => !words.has(word))) {
        throw new Error("Invalid connection in catalog.");
      }
      connectionIds.add(connection.id);
    }
    const stats = {
      words: words.size,
      playableWords: data.words.filter(word => word.eligible).length,
      connections: connectionIds.size,
      playableConnections: data.connections.filter(connection => connection.eligible).length,
      wordConnectionLinks: data.connections.reduce((sum, connection) => sum + connection.words.length, 0)
    };
    for (const key of Object.keys(stats) as (keyof CatalogStats)[]) {
      if (stats[key] !== manifest[key] || stats[key] !== data.stats[key]) throw new Error(`Catalog ${key} count mismatch.`);
    }
    return { data, version };
  })();
  return loaded;
}

export class LocalCatalog implements BoardCatalog {
  async catalogVersion(): Promise<string> {
    return (await readCatalog()).version;
  }

  async catalogStats(): Promise<CatalogStats> {
    return (await readCatalog()).data.stats;
  }

  async board(category: CategoryId): Promise<Board> {
    const { data } = await readCatalog();
    const allowed = new Set(data.words.filter(word => word.eligible).map(word => word.word));
    const memberships = new Set(data.memberships.filter(([, entry]) => category === "everything" || entry === category)
      .map(([word]) => word));
    let candidates = data.connections.filter(connection => connection.eligible &&
      (category === "everything" || connection.category === category))
      .map(connection => ({ ...connection, words: connection.words.filter(word => allowed.has(word)) }));
    if (category === "everything") {
      candidates = CATEGORIES.filter(item => item.id !== "everything").flatMap(item =>
        shuffled(candidates.filter(connection => connection.category === item.id)).slice(0, 12));
    }
    return assembleBoard(category === "everything" ? candidates : shuffled(candidates).slice(0, 100),
      data.words.filter(word => allowed.has(word.word) && memberships.has(word.word)).map(word => word.word));
  }
}

export class PostgresCatalog implements BoardCatalog {
  constructor(private pool: pg.Pool) {}

  async catalogVersion(): Promise<string> {
    const result = await this.pool.query<{ version: string }>(
      "SELECT version FROM catalog_imports ORDER BY imported_at DESC LIMIT 1"
    );
    if (!result.rows[0]) throw new Error("No catalog import is recorded.");
    return result.rows[0].version;
  }

  async catalogStats(): Promise<CatalogStats> {
    const result = await this.pool.query<CatalogStats>(`
      SELECT
        (SELECT count(*)::integer FROM catalog_words) AS words,
        (SELECT count(*)::integer FROM catalog_words WHERE eligible) AS "playableWords",
        (SELECT count(*)::integer FROM catalog_connections) AS connections,
        (SELECT count(*)::integer FROM catalog_connections WHERE eligible) AS "playableConnections",
        (SELECT count(*)::integer FROM catalog_connection_words) AS "wordConnectionLinks"
    `);
    return result.rows[0];
  }

  async board(category: CategoryId): Promise<Board> {
    // Sample within categories first so Everything isn't dominated by the
    // dictionary's much larger General Knowledge pool.
    const connections = await this.pool.query<ConnectionGroup>(`
      WITH sampled AS (
        SELECT id, label, clue,
          row_number() OVER (PARTITION BY category ORDER BY random()) AS position
        FROM catalog_connections
        WHERE eligible AND ($1 = 'everything' OR category = $1)
      )
      SELECT sampled.label, sampled.clue, array_agg(link.word ORDER BY link.word) AS words
      FROM sampled
      JOIN catalog_connection_words link ON link.connection_id = sampled.id
      JOIN catalog_words word ON word.word = link.word AND word.eligible
      WHERE sampled.position <= CASE WHEN $1 = 'everything' THEN 12 ELSE 100 END
      GROUP BY sampled.id, sampled.label, sampled.clue
      HAVING count(*) >= 3
    `, [category]);
    const vocabulary = await this.pool.query<{ word: string }>(`
      SELECT word.word FROM catalog_words word
      WHERE word.eligible AND ($1 = 'everything' OR EXISTS (
        SELECT 1 FROM catalog_word_categories member
        WHERE member.word = word.word AND member.category = $1
      ))
      ORDER BY random() LIMIT 100
    `, [category]);
    return assembleBoard(connections.rows, vocabulary.rows.map(row => row.word));
  }
}

export async function initializeCatalog(pool: pg.Pool): Promise<CatalogStats> {
  const { data, version } = await readCatalog();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(38175024)");
    await client.query(`CREATE TABLE IF NOT EXISTS catalog_migrations (
      version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const migration = await client.query("SELECT version FROM catalog_migrations WHERE version = 1");
    if (!migration.rowCount) {
      await client.query(`
        CREATE TABLE catalog_sources (id text PRIMARY KEY, metadata jsonb NOT NULL);
        CREATE TABLE catalog_categories (id text PRIMARY KEY, name text NOT NULL);
        CREATE TABLE catalog_words (
          word text PRIMARY KEY, source text NOT NULL REFERENCES catalog_sources(id),
          review text NOT NULL CHECK (review IN ('curated', 'dictionary', 'reviewed', 'blocked')),
          eligible boolean NOT NULL, usage integer NOT NULL CHECK (usage >= 0)
        );
        CREATE TABLE catalog_word_categories (
          word text NOT NULL REFERENCES catalog_words(word),
          category text NOT NULL REFERENCES catalog_categories(id), PRIMARY KEY (word, category)
        );
        CREATE TABLE catalog_connections (
          id text PRIMARY KEY, category text NOT NULL REFERENCES catalog_categories(id),
          label text NOT NULL, clue text NOT NULL,
          source text NOT NULL REFERENCES catalog_sources(id),
          review text NOT NULL CHECK (review IN ('curated', 'dictionary', 'reviewed', 'blocked')),
          relation text NOT NULL, eligible boolean NOT NULL
        );
        CREATE TABLE catalog_connection_words (
          connection_id text NOT NULL REFERENCES catalog_connections(id),
          word text NOT NULL REFERENCES catalog_words(word), PRIMARY KEY (connection_id, word)
        );
        CREATE TABLE catalog_imports (
          version text PRIMARY KEY, stats jsonb NOT NULL, imported_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX catalog_words_eligible ON catalog_words(word) WHERE eligible;
        CREATE INDEX catalog_categories_words ON catalog_word_categories(category, word);
        CREATE INDEX catalog_connections_category ON catalog_connections(category, id) WHERE eligible;
        CREATE INDEX catalog_word_connections ON catalog_connection_words(word, connection_id);
        INSERT INTO catalog_migrations(version) VALUES (1);
      `);
    }
    const upgrade = await client.query("SELECT version FROM catalog_migrations WHERE version = 2");
    if (!upgrade.rowCount) {
      await client.query(`
        ALTER TABLE catalog_words DROP CONSTRAINT IF EXISTS catalog_words_review_check;
        ALTER TABLE catalog_words ADD CONSTRAINT catalog_words_review_check
          CHECK (review IN ('curated', 'model-edited', 'dictionary', 'reviewed', 'blocked'));
        ALTER TABLE catalog_connections DROP CONSTRAINT IF EXISTS catalog_connections_review_check;
        ALTER TABLE catalog_connections ADD CONSTRAINT catalog_connections_review_check
          CHECK (review IN ('curated', 'model-edited', 'dictionary', 'reviewed', 'blocked'));
        INSERT INTO catalog_migrations(version) VALUES (2);
      `);
    }
    const existing = await client.query<{ stats: CatalogStats }>("SELECT stats FROM catalog_imports WHERE version = $1", [version]);
    if (existing.rowCount) {
      await client.query("COMMIT");
      return existing.rows[0].stats;
    }
    await client.query("INSERT INTO catalog_sources VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET metadata = excluded.metadata",
      [data.source.id, data.source]);
    await client.query("INSERT INTO catalog_sources VALUES ('app-seed', $1) ON CONFLICT DO NOTHING",
      [{ description: "Original app vocabulary and associations", license: "Project seed data" }]);
    for (const category of CATEGORIES) {
      await client.query("INSERT INTO catalog_categories VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = excluded.name",
        [category.id, category.name]);
    }
    await client.query(`
      UPDATE catalog_words SET eligible = false
      WHERE source IN ('app-seed', 'wordnet-3.0') AND review NOT IN ('reviewed', 'blocked');
      UPDATE catalog_connections SET eligible = false
      WHERE source IN ('app-seed', 'wordnet-3.0') AND review NOT IN ('reviewed', 'blocked');
    `);
    async function chunks<T>(rows: readonly T[], insert: string): Promise<void> {
      for (let index = 0; index < rows.length; index += 2000) {
        await client.query(insert, [JSON.stringify(rows.slice(index, index + 2000))]);
      }
    }
    await chunks(data.words, `
      INSERT INTO catalog_words SELECT * FROM jsonb_to_recordset($1)
      AS entry(word text, source text, review text, eligible boolean, usage integer)
      ON CONFLICT (word) DO UPDATE SET source = excluded.source, usage = excluded.usage,
      review = CASE WHEN catalog_words.review IN ('reviewed','blocked') THEN catalog_words.review ELSE excluded.review END,
      eligible = CASE WHEN catalog_words.review IN ('reviewed','blocked') THEN catalog_words.eligible ELSE excluded.eligible END
    `);
    await chunks(data.memberships.map(([word, category]) => ({ word, category })), `
      INSERT INTO catalog_word_categories SELECT * FROM jsonb_to_recordset($1)
      AS entry(word text, category text) ON CONFLICT DO NOTHING
    `);
    await chunks(data.connections.map(({ words: _, ...connection }) => connection), `
      INSERT INTO catalog_connections SELECT * FROM jsonb_to_recordset($1)
      AS entry(id text, category text, label text, clue text, source text, review text, relation text, eligible boolean)
      ON CONFLICT (id) DO UPDATE SET label = excluded.label, clue = excluded.clue,
      review = CASE WHEN catalog_connections.review IN ('reviewed','blocked') THEN catalog_connections.review ELSE excluded.review END,
      eligible = CASE WHEN catalog_connections.review IN ('reviewed','blocked') THEN catalog_connections.eligible ELSE excluded.eligible END
    `);
    await chunks(data.connections.flatMap(connection => connection.words.map(word => ({
      connection_id: connection.id, word
    }))), `
      INSERT INTO catalog_connection_words SELECT * FROM jsonb_to_recordset($1)
      AS entry(connection_id text, word text) ON CONFLICT DO NOTHING
    `);
    await client.query("INSERT INTO catalog_imports(version, stats) VALUES ($1, $2)", [version, data.stats]);
    await client.query("COMMIT");
    console.log("Catalog imported into PostgreSQL:", JSON.stringify(data.stats));
    return data.stats;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
