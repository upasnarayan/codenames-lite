import assert from "node:assert/strict";
import test from "node:test";
import { randomInt } from "node:crypto";
import { newPlayer, newRoom } from "../src/server/game.js";
import { PostgresStore } from "../src/server/store.js";

test("PostgreSQL persists, isolates, and prunes rooms over verified TLS", {
  skip: !process.env.TEST_POSTGRES
}, async () => {
  const store = await PostgresStore.connect();
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join("");
  const room = newRoom(code, newPlayer("Database test", "test-session-hash", "test-recovery-hash"), "tech");
  try {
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
});
