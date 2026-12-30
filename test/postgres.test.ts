import assert from "node:assert/strict";
import test from "node:test";
import { randomInt } from "node:crypto";
import { newPlayer, newRoom } from "../src/server/game.js";
import { PostgresStore } from "../src/server/store.js";
import { CATEGORIES } from "../src/shared/categories.js";
import { readCatalog } from "../src/server/catalog.js";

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
