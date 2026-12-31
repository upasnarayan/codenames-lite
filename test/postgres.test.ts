import assert from "node:assert/strict";
import test from "node:test";
import { randomInt } from "node:crypto";
import { newPlayer, newRoom } from "../src/server/game.js";
import { PostgresStore } from "../src/server/store.js";
import { CATEGORIES } from "../src/shared/categories.js";
import { readCatalog } from "../src/server/catalog.js";
import { initializeCatalog } from "../src/server/catalog.js";
import pg from "pg";

test("PostgreSQL persists, isolates, and prunes rooms over verified TLS", {
  skip: !process.env.TEST_POSTGRES
}, async () => {
  const store = await PostgresStore.connect();
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
  const room = newRoom(code, newPlayer("Database test", "test-session-hash", "test-recovery-hash"), "tech");
  try {
    const stats = await store.catalogStats();
    assert.ok(stats.words >= 50_000);
    assert.deepEqual(stats, (await readCatalog()).data.stats);
    assert.equal(await store.catalogVersion(), (await readCatalog()).version);
    for (const category of CATEGORIES) {
      const board = await store.board(category.id);
      assert.equal(new Set(board.words).size, 25, category.name);
      assert.equal(board.connections.length, 5);
      assert.ok(board.connections.every(connection => connection.words.length >= 3));
    }
    assert.equal(await store.insert(room), true);
    assert.equal(await store.insert(room), false);
    const restored = await store.get(code);
    assert.deepEqual(restored, room);
    room.revision++;
    room.category = "games";
    await store.save(room);
    assert.deepEqual(await store.get(code), room);
  } finally {
    room.expiresAt = Date.now() - 1;
    await store.save(room);
    await store.prune();
    assert.equal(await store.get(code), null);
    await store.close();
  }
  const reopened = await PostgresStore.connect();
  try {
    assert.deepEqual(await reopened.catalogStats(), (await readCatalog()).data.stats);
  } finally {
    await reopened.close();
  }
});

test("catalog upgrade disables obsolete groups and preserves explicit review decisions and saved rooms", {
  skip: !process.env.TEST_POSTGRES
}, async () => {
  const pool = new pg.Pool({ ssl: { rejectUnauthorized: true } });
  try {
    await initializeCatalog(pool);
    const snapshot = { code: "UPGRAD", connections: [{ clue: "Old clue", words: ["TREE", "LEAF"] }] };
    await pool.query("INSERT INTO rooms VALUES ('UPGRAD', $1, now() + interval '1 day')", [snapshot]);
    await pool.query("INSERT INTO catalog_connections VALUES ('obsolete-test', 'general', 'old', 'Old', 'wordnet-3.0', 'dictionary', 'association', true)");
    await pool.query("UPDATE catalog_words SET review='blocked', eligible=false WHERE word='TELESCOPE'");
    await pool.query("DELETE FROM catalog_imports");
    await pool.query("DELETE FROM catalog_migrations WHERE version=2");
    await pool.query("UPDATE catalog_words SET review='curated' WHERE review='model-edited'");
    await pool.query("UPDATE catalog_connections SET review='curated' WHERE review='model-edited'");
    for (const table of ["catalog_words", "catalog_connections"]) {
      await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_review_check`);
      await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_review_check CHECK (review IN ('curated','dictionary','reviewed','blocked'))`);
    }
    await initializeCatalog(pool);
    assert.deepEqual((await pool.query("SELECT review,eligible FROM catalog_words WHERE word='TELESCOPE'")).rows[0],
      { review: "blocked", eligible: false });
    assert.equal((await pool.query("SELECT eligible FROM catalog_connections WHERE id='obsolete-test'")).rows[0].eligible, false);
    assert.ok((await pool.query("SELECT word FROM catalog_words WHERE review='model-edited' LIMIT 1")).rowCount);
    assert.deepEqual((await pool.query("SELECT payload FROM rooms WHERE code='UPGRAD'")).rows[0].payload, snapshot);
  } finally {
    await pool.query("DELETE FROM rooms WHERE code='UPGRAD'");
    await pool.query("DELETE FROM catalog_connections WHERE id='obsolete-test'");
    await pool.query("UPDATE catalog_words SET review='dictionary', eligible=true WHERE word='TELESCOPE'");
    await pool.end();
  }
});
