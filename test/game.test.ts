import assert from "node:assert/strict";
import test from "node:test";
import { CATEGORIES, type CategoryId } from "../src/shared/categories.js";
import { WORD_PACKS } from "../src/server/categories.js";
import { act, addPlayer, cleanName, newPlayer, newRoom, parseAction, remaining, viewFor, type Room } from "../src/server/game.js";

function setup(category: CategoryId = "general", start = true) {
  const players = ["Red spy", "Red guesser", "Blue spy", "Blue guesser"].map((name, i) =>
    newPlayer(name, `session-${i}`, `recovery-${i}`));
  const room = newRoom("ABC234", players[0], category);
  for (const player of players.slice(1)) addPlayer(room, player);
  players.forEach((player, index) => act(room, player.id, {
    type: "seat", team: index < 2 ? "red" : "blue", role: index % 2 === 0 ? "spymaster" : "operative"
  }));
  if (start) act(room, room.hostId, { type: "start" });
  const spy = () => room.players.find(p => p.team === room.turn && p.role === "spymaster")!;
  const guesser = () => room.players.find(p => p.team === room.turn && p.role === "operative")!;
  const clue = (count = 2) => act(room, spy().id, { type: "clue", word: "Zephyr", count });
  return { room, players, spy, guesser, clue };
}

function cardIndex(room: Room, identity: string) {
  return room.cards.findIndex(c => c.identity === identity && !c.revealed);
}

test("every category produces a complete, unique board from its own vocabulary", () => {
  for (const category of CATEGORIES) {
    const pack = WORD_PACKS[category.id];
    assert.ok(pack.length >= 75, `${category.name} needs enough words for replay`);
    assert.equal(new Set(pack).size, pack.length, `${category.name} has duplicate words`);
    const { room } = setup(category.id);
    assert.equal(room.cards.length, 25);
    assert.equal(new Set(room.cards.map(c => c.word)).size, 25);
    assert.ok(room.cards.every(c => pack.includes(c.word)));
    assert.equal(remaining(room)[room.turn], 9);
    assert.equal(room.cards.filter(c => c.identity === "neutral").length, 7);
    assert.equal(room.cards.filter(c => c.identity === "assassin").length, 1);
    assert.equal(room.cards.filter(c => c.identity !== room.turn && c.identity !== "neutral" && c.identity !== "assassin").length, 8);
  }
});

test("views hide keys and credentials from guessers and spectators, not just the UI", () => {
  const { room, spy, guesser } = setup();
  const spectator = newPlayer("Spectator", "secret-session", "secret-recovery");
  addPlayer(room, spectator);
  for (const id of [guesser().id, spectator.id]) {
    const view = viewFor(room, id);
    assert.ok(view.cards.every(c => c.identity === null));
    const serialized = JSON.stringify(view);
    assert.ok(!serialized.includes("secret-session"));
    assert.ok(!serialized.includes("secret-recovery"));
    assert.ok(!serialized.includes("sessionHashes"));
    assert.ok(!serialized.includes("recoveryHash"));
  }
  assert.ok(viewFor(room, spy().id).cards.every(c => c.identity !== null));
  assert.throws(() => viewFor(room, "outsider"), /Join/);
});

test("host controls categories and starts; both teams need the required roles", () => {
  const { room, players } = setup("general", false);
  assert.throws(() => act(room, players[1].id, { type: "category", category: "tech" }), /host/);
  act(room, room.hostId, { type: "category", category: "tech" });
  act(room, players[1].id, { type: "seat", team: null, role: "operative" });
  assert.throws(() => act(room, room.hostId, { type: "start" }), /Each team/);
  act(room, players[1].id, { type: "seat", team: "red", role: "operative" });
  assert.throws(() => act(room, players[1].id, { type: "start" }), /host/);
  act(room, room.hostId, { type: "start" });
  assert.ok(room.cards.every(c => WORD_PACKS.tech.includes(c.word)));
  assert.throws(() => act(room, room.hostId, { type: "category", category: "games" }), /lobby/);
});

test("spymaster seats are exclusive and roles lock before the key is revealed", () => {
  const { room, players } = setup("general", false);
  assert.equal(viewFor(room, players[0].id).cards.length, 0);
  assert.throws(() => act(room, players[1].id, { type: "seat", team: "red", role: "spymaster" }), /already/);
  assert.throws(() => act(room, players[1].id, { type: "seat", team: null, role: "spymaster" }), /Choose a team/);
  act(room, room.hostId, { type: "start" });
  assert.throws(() => act(room, players[0].id, { type: "seat", team: "blue", role: "operative" }), /locked/);
});

test("clues require the current spymaster, one word, and no unrevealed board word", () => {
  const { room, players, spy, guesser } = setup();
  assert.throws(() => act(room, guesser().id, { type: "clue", word: "Zephyr", count: 2 }), /spymaster/);
  const otherSpy = players.find(p => p.role === "spymaster" && p.team !== room.turn)!;
  assert.throws(() => act(room, otherSpy.id, { type: "clue", word: "Zephyr", count: 2 }), /spymaster/);
  assert.throws(() => act(room, spy().id, { type: "clue", word: "two words", count: 2 }), /single word/);
  assert.throws(() => act(room, spy().id, { type: "clue", word: room.cards[0].word.toLowerCase(), count: 2 }), /board/);
});

test("own agents allow number plus one guesses, then the turn changes", () => {
  const { room, guesser, clue } = setup();
  const original = room.turn;
  const id = guesser().id;
  clue(1);
  assert.throws(() => act(room, id, { type: "end-turn" }), /at least one/);
  act(room, id, { type: "guess", index: cardIndex(room, original) });
  assert.equal(room.phase, "guess");
  assert.equal(room.guessesLeft, 1);
  act(room, id, { type: "guess", index: cardIndex(room, original) });
  assert.equal(room.phase, "clue");
  assert.notEqual(room.turn, original);
  assert.equal(room.clue, null);
});

test("guessers can stop after one guess; zero clues permit continued guesses", () => {
  const { room, guesser, clue } = setup();
  const id = guesser().id;
  clue(0);
  const index = cardIndex(room, room.turn);
  act(room, id, { type: "guess", index });
  assert.equal(room.guessesLeft, 24);
  assert.throws(() => act(room, id, { type: "guess", index }), /already/);
  assert.ok(viewFor(room, id).cards[index].identity);
  act(room, id, { type: "end-turn" });
  assert.equal(room.phase, "clue");
});

test("neutral and opposing cards end the turn; only active guessers can reveal", () => {
  for (const type of ["neutral", "opponent"]) {
    const { room, players, spy, guesser, clue } = setup();
    const original = room.turn;
    const opponent = original === "red" ? "blue" : "red";
    const index = cardIndex(room, type === "neutral" ? "neutral" : opponent);
    clue();
    assert.throws(() => act(room, spy().id, { type: "guess", index }), /guessers/);
    const otherGuesser = players.find(p => p.team === opponent && p.role === "operative")!;
    assert.throws(() => act(room, otherGuesser.id, { type: "guess", index }), /guessers/);
    act(room, guesser().id, { type: "guess", index });
    assert.equal(room.phase, "clue");
    assert.equal(room.turn, opponent);
  }
});

test("assassin loses immediately and finished views reveal the board", () => {
  const { room, guesser, clue } = setup();
  const original = room.turn;
  clue();
  act(room, guesser().id, { type: "guess", index: cardIndex(room, "assassin") });
  assert.equal(room.phase, "finished");
  assert.notEqual(room.winner, original);
  assert.ok(viewFor(room, room.players[1].id).cards.every(c => c.identity !== null));
});

test("the last agent wins for its team, even when revealed by an opponent", () => {
  for (const own of [true, false]) {
    const { room, guesser, clue } = setup();
    const target = own ? room.turn : room.turn === "red" ? "blue" : "red";
    const targets = room.cards.filter(c => c.identity === target);
    targets.slice(1).forEach(c => { c.revealed = true; });
    clue();
    act(room, guesser().id, { type: "guess", index: room.cards.indexOf(targets[0]) });
    assert.equal(room.phase, "finished");
    assert.equal(room.winner, target);
  }
});

test("rematch clears the old key and permits a different category", () => {
  const { room, guesser, clue } = setup();
  clue();
  act(room, guesser().id, { type: "guess", index: cardIndex(room, "assassin") });
  act(room, room.hostId, { type: "rematch" });
  assert.equal(room.cards.length, 0);
  assert.equal(room.winner, null);
  assert.equal(room.log.length, 0);
  act(room, room.hostId, { type: "category", category: "music" });
  act(room, room.hostId, { type: "start" });
  assert.ok(room.cards.every(c => WORD_PACKS.music.includes(c.word)));
});

test("invalid inputs do not become game actions or player names", () => {
  for (const value of [
    null, [], {}, { type: "category", category: "unknown" }, { type: "seat", team: "green", role: "operative" },
    { type: "guess", index: 25 }, { type: "guess", index: -1 }, { type: "guess", index: 1.5 },
    { type: "clue", word: "test", count: -1 }, { type: "clue", word: "test", count: 10 }
  ]) assert.throws(() => parseAction(value));
  for (const name of ["", " ", "a".repeat(25), "line\nbreak", null]) assert.throws(() => cleanName(name));
  assert.equal(cleanName("  Pat  "), "Pat");
});
