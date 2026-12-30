import assert from "node:assert/strict";
import test from "node:test";
import { CATEGORIES } from "../src/shared/categories.js";
import { LocalCatalog, readCatalog } from "../src/server/catalog.js";
import { newPlayer, newRoom } from "../src/server/game.js";

test("the imported catalog exceeds 50,000 unique terms and tracks playable content separately", async () => {
  const { data } = await readCatalog();
  assert.ok(data.stats.words >= 50_000);
  assert.equal(new Set(data.words.map(word => word.word)).size, data.stats.words);
  assert.ok(data.stats.playableWords > 10_000);
  assert.ok(data.stats.playableWords < data.stats.words);
  assert.ok(data.stats.connections > 8000);
  assert.ok(data.stats.playableConnections > 3000);
  assert.ok(data.stats.wordConnectionLinks > 100_000);
  assert.equal(data.source.license, "WordNet-3.0");
  assert.ok(data.words.filter(word => word.source === "wordnet-3.0").every(word => word.review === "dictionary"));
});

test("all categories generate playable boards with saved connections, not unfiltered dictionary candidates", async () => {
  const catalog = new LocalCatalog();
  const { data } = await readCatalog();
  const eligible = new Set(data.words.filter(word => word.eligible).map(word => word.word));
  const memberships = new Set(data.memberships.map(([word, category]) => `${word}:${category}`));
  for (const category of CATEGORIES) {
    for (let run = 0; run < 5; run++) {
      const board = await catalog.board(category.id);
      assert.equal(board.words.length, 25);
      assert.equal(new Set(board.words).size, 25);
      assert.ok(board.words.every(word => eligible.has(word)));
      assert.equal(board.connections.length, 5);
      for (const connection of board.connections) {
        assert.ok(connection.words.length >= 3);
        assert.ok(connection.words.every(word => board.words.includes(word)));
      }
      if (category.id !== "everything") {
        assert.ok(board.words.every(word => memberships.has(`${word}:${category.id}`)), category.name);
      }
    }
  }
});

test("Everything is the default room category and includes words across categories", async () => {
  const room = newRoom("ABC234", newPlayer("Pat", "hash", "recovery"));
  assert.equal(room.category, "everything");
  const catalog = new LocalCatalog();
  const boards = await Promise.all(Array.from({ length: 10 }, () => catalog.board("everything")));
  const { data } = await readCatalog();
  const seen = new Set(boards.flatMap(board => board.words));
  const categories = new Set(data.memberships.filter(([word]) => seen.has(word)).map(([, category]) => category));
  assert.ok(categories.size >= 8);
});
