import assert from "node:assert/strict";
import test from "node:test";
import { CATEGORIES } from "../src/shared/categories.js";
import { chooseBoard } from "../src/server/board.js";
import { WORD_PACKS } from "../src/server/categories.js";
import { CONNECTIONS } from "../src/server/connections.js";
import { act, newPlayer, newRoom, viewFor } from "../src/server/game.js";
import { strategyFor } from "../src/server/strategy.js";

test("connection data references category words and produces five groups on every board", () => {
  for (const category of CATEGORIES) {
    for (const connection of CONNECTIONS[category.id]) {
      assert.match(connection.clue, /^\p{L}{1,32}$/u, `${category.name}: ${connection.clue}`);
      assert.equal(new Set(connection.words).size, connection.words.length);
      for (const word of connection.words) {
        assert.ok(WORD_PACKS[category.id].includes(word), `${category.name}: unknown connection word ${word}`);
      }
    }
    for (let run = 0; run < 100; run++) {
      const board = chooseBoard(category.id);
      assert.equal(board.words.length, 25);
      assert.equal(new Set(board.words).size, 25);
      assert.equal(board.connections.length, 5);
      for (const connection of board.connections) {
        assert.ok(connection.words.length >= 3);
        assert.ok(connection.words.every(word => board.words.includes(word)));
      }
    }
  }
});

function reviewRoom() {
  const player = newPlayer("Pat", "hash", "recovery");
  const room = newRoom("ABC234", player, "tech");
  room.cards = [
    { word: "ROUTER", identity: "red", revealed: false },
    { word: "SWITCH", identity: "red", revealed: false },
    { word: "PORT", identity: "red", revealed: false },
    { word: "CABLE", identity: "red", revealed: false },
    { word: "BROWSER", identity: "blue", revealed: false },
    { word: "CIRCUIT", identity: "neutral", revealed: false },
    { word: "PASSWORD", identity: "assassin", revealed: false }
  ];
  room.connections = [
    { label: "pair", clue: "Routing", words: ["ROUTER", "SWITCH"] },
    { label: "overlap", clue: "Wired", words: ["SWITCH", "PORT"] },
    { label: "larger", clue: "Networking", words: ["ROUTER", "SWITCH", "PORT"] },
    { label: "fourth", clue: "Connector", words: ["CABLE"] },
    { label: "risky", clue: "Access", words: ["ROUTER", "SWITCH", "PASSWORD"] }
  ];
  return room;
}

test("review finds a minimum-clue cover within saved, non-conflicting groups", () => {
  const room = reviewRoom();
  const strategy = strategyFor(room, "red");
  assert.equal(strategy.plan.length, 2);
  assert.equal(strategy.uncovered.length, 0);
  assert.equal(strategy.targetCount, 4);
  assert.equal(strategy.plan[0].clue, "Networking");
  assert.equal(strategy.plan[0].count, 3);
  assert.equal(strategy.plan[1].clue, "Connector");
  assert.ok(strategy.plan.every(suggestion => !suggestion.risks.length));
  assert.deepEqual(strategy.alternatives[0].risks, [{ word: "PASSWORD", identity: "assassin" }]);
});

test("reviews exclude illegal board-word clues and explicitly report incomplete coverage", () => {
  const room = reviewRoom();
  room.connections = [
    { label: "illegal", clue: "ROUTER", words: ["ROUTER", "SWITCH"] },
    { label: "one", clue: "Connector", words: ["CABLE"] },
    { label: "danger", clue: "Wired", words: ["PORT", "SWITCH", "CIRCUIT"] }
  ];
  const strategy = strategyFor(room, "red");
  assert.deepEqual(strategy.plan.map(suggestion => suggestion.clue), ["Connector"]);
  assert.deepEqual(strategy.uncovered, ["ROUTER", "SWITCH", "PORT"]);
  assert.equal(strategy.alternatives[0].risks[0].identity, "neutral");
});

test("saved connections and review stay hidden from everyone until game end, then reset", () => {
  const room = reviewRoom();
  const player = room.players[0];
  player.role = "spymaster";
  player.team = "red";
  room.phase = "clue";
  assert.equal(viewFor(room, player.id).strategy, null);
  assert.equal(viewFor(room, player.id).connections, null);
  assert.ok(!JSON.stringify(viewFor(room, player.id)).includes("Networking"));
  room.phase = "finished";
  const view = viewFor(room, player.id);
  assert.deepEqual(view.connections, room.connections);
  assert.ok(view.strategy?.red.plan.length);
  act(room, player.id, { type: "rematch" });
  assert.deepEqual(room.connections, []);
  assert.equal(viewFor(room, player.id).strategy, null);
  assert.equal(viewFor(room, player.id).connections, null);
});
