import assert from "node:assert/strict";
import test from "node:test";
import { CATEGORIES } from "../src/shared/categories.js";
import { LocalCatalog, readCatalog } from "../src/server/catalog.js";
import { newPlayer, newRoom } from "../src/server/game.js";

test("the imported catalog exceeds 50,000 unique terms and tracks playable content separately", async () => {
  const { data } = await readCatalog();
  assert.ok(data.stats.words >= 50_000);
  assert.equal(new Set(data.words.map(word => word.word)).size, data.stats.words);
  assert.ok(data.stats.playableWords > 5000);
  assert.ok(data.stats.playableWords < data.stats.words / 4);
  assert.ok(data.stats.playableConnections >= 150);
  assert.ok(data.stats.playableConnections <= data.stats.connections);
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

test("reviewed denylist keeps outdated, atrocity, and self-harm terms out of play", async () => {
  const { data } = await readCatalog();
  const words = new Map(data.words.map(word => [word.word, word]));
  const blocked = ["NEGRO", "CRIPPLE", "MOLEST", "HITLER", "SUICIDE", "HOLOCAUST", "RETARDED", "GENOCIDE"];
  for (const word of blocked) assert.notEqual(words.get(word)?.eligible, true, word);
  const playable = new Set(data.words.filter(word => word.eligible).map(word => word.word));
  for (const connection of data.connections.filter(item => item.eligible)) {
    assert.ok(!connection.words.some(word => blocked.includes(word) && playable.has(word)), connection.id);
  }
  for (const adverb of ["QUICKLY", "ALWAYS"]) assert.notEqual(words.get(adverb)?.eligible, true, adverb);
  for (const inflection of ["CHILDREN", "FEET"]) assert.notEqual(words.get(inflection)?.eligible, true, inflection);
});

test("generated groups avoid the polysemous associations that were reviewed as weak", async () => {
  const { data } = await readCatalog();
  const generated = data.connections.filter(item => item.source === "wordnet-3.0");
  assert.ok(generated.length >= 10);
  const weak: Record<string, string[]> = {
    Hurt: ["KNIFE", "WRENCH", "ERUPT"], Subject: ["RUN", "PUT", "AIR"],
    Ngo: ["COMMITTEE", "CORE", "MISSION"], Stand: ["ANGLE", "SLANT", "LANDSCAPE"]
  };
  for (const connection of generated) {
    assert.ok(weak[connection.clue] === undefined, connection.id);
    assert.equal(connection.relation, "hyponyms");
    assert.ok(connection.review === "dictionary");
    assert.ok(connection.words.filter(word => data.words.some(entry => entry.word === word && entry.eligible)).length >= 5);
    assert.ok(!connection.words.includes(connection.clue.toUpperCase()));
  }
  const byClue = new Map(generated.map(item => [item.clue, item]));
  const has = (clue: string, ...members: string[]) => {
    const group = byClue.get(clue);
    assert.ok(group, clue);
    for (const member of members) assert.ok(group.words.includes(member), `${clue}:${member}`);
  };
  has("Clothing", "HAT", "SHIRT", "COAT");
  has("Metal", "COPPER", "IRON", "ZINC");
  has("City", "BOSTON", "MOSCOW");
  // Reviewed exclusions: off-sense or unfamiliar members and groups dropped as weak.
  for (const dropped of ["Machine", "Road", "Decoration", "Parent", "Defender", "Muscle", "Building", "Barrier"]) {
    assert.ok(!byClue.has(dropped), dropped);
  }
  const absent: Record<string, string[]> = {
    Room: ["CAB", "BAR", "LOCKER", "STALL"], Organ: ["MUSCLE", "WING", "NUCLEUS"], Weapon: ["BULLET", "ICBM"],
    Clothing: ["MASK", "COSTUME", "CLOTHES"], Vehicle: ["TANK", "MISSILE"], Metal: ["CHROME"]
  };
  for (const [clue, members] of Object.entries(absent)) {
    for (const member of members) assert.ok(!byClue.get(clue)?.words.includes(member), `${clue}:${member}`);
  }
});

test("category roots use specific senses instead of lemma matches", async () => {
  const { data } = await readCatalog();
  const categories = (word: string) => data.memberships.filter(([entry]) => entry === word).map(([, category]) => category);
  assert.ok(categories("REVOLUTION").includes("history"));
  assert.ok(categories("EMPIRE").includes("history"));
  assert.ok(categories("ALPS").includes("geography"));
  assert.ok(categories("CARTOON").includes("screen"));
  for (const word of ["ROTATION", "LIVELINESS", "VITALITY"]) {
    const found = categories(word);
    assert.ok(!found.includes("history") && !found.includes("screen") && !found.includes("geography"), word);
  }
});

test("curated groups are model-edited, familiar, and give every category depth", async () => {
  const { data } = await readCatalog();
  const words = new Map(data.words.map(word => [word.word, word]));
  const seeded = data.connections.filter(item => item.source === "app-seed");
  assert.ok(seeded.every(item => item.review === "model-edited" && item.eligible));
  assert.ok(data.words.filter(word => word.source === "app-seed").every(word => word.review === "model-edited"));
  for (const category of CATEGORIES.filter(item => item.id !== "everything")) {
    const groups = data.connections.filter(item => item.category === category.id && item.eligible);
    assert.ok(groups.length >= 10, category.name);
    assert.ok(seeded.filter(item => item.category === category.id).length >= 14, category.name);
  }
  for (const connection of seeded) {
    assert.ok(connection.words.length >= 6, connection.id);
    assert.ok(connection.words.every(word => words.get(word)?.eligible), connection.id);
  }
  const labels = (category: string) => seeded.filter(item => item.category === category).map(item => item.label);
  assert.ok(labels("history").includes("ancient egypt"));
  const overlap = seeded.filter(item => item.words.includes("KNIGHT")).map(item => item.category);
  assert.ok(overlap.includes("history") && overlap.includes("games"));
});

test("every category repeatedly produces viable independent boards from reviewed-eligible words", async () => {
  const catalog = new LocalCatalog();
  for (const category of CATEGORIES) {
    const labels = new Set<string>();
    for (let run = 0; run < 15; run++) {
      const board = await catalog.board(category.id);
      assert.equal(new Set(board.words).size, 25);
      assert.equal(board.connections.length, 5);
      for (const connection of board.connections) {
        assert.ok(connection.words.length >= 3);
        labels.add(connection.label);
      }
    }
    assert.ok(labels.size >= 5, category.name);
  }
});

test("enabled groups satisfy reproducible quality invariants", async () => {
  const { data } = await readCatalog();
  const words = new Map(data.words.map(word => [word.word, word]));
  const enabled = data.connections.filter(item => item.eligible);
  const perCategoryClues = new Set<string>();
  for (const group of enabled) {
    const key = `${group.category}:${group.clue.toLowerCase()}`;
    assert.ok(!perCategoryClues.has(key), `repeated clue ${key}`);
    perCategoryClues.add(key);
    assert.ok(!group.words.includes(group.clue.toUpperCase()), `${group.id} lists its own clue`);
    assert.ok(group.words.length >= (group.source === "app-seed" ? 6 : 5), group.id);
    assert.ok(group.words.every(word => words.get(word)?.eligible), group.id);
  }
});

test("playable filler is limited to familiar words, not single-sense technical terms", async () => {
  const { data } = await readCatalog();
  const words = new Map(data.words.map(word => [word.word, word]));
  for (const rare of ["HANDSPIKE", "GLOMERULAR", "FLUORESCEIN", "THYROGLOBULIN", "CONCRETISTIC", "EPIPHYSEAL"]) {
    assert.ok(words.has(rare), `${rare} stays stored`);
    assert.notEqual(words.get(rare)?.eligible, true, rare);
  }
  for (const familiar of ["ALUMINUM", "ARGON", "JOURNEY", "KITCHEN"]) assert.equal(words.get(familiar)?.eligible, true, familiar);
});

test("sampled boards never repeat a clue or show a clue as a word", async () => {
  const catalog = new LocalCatalog();
  for (const category of CATEGORIES) {
    for (let run = 0; run < 40; run++) {
      const board = await catalog.board(category.id);
      const clues = board.connections.map(connection => connection.clue.toUpperCase());
      assert.equal(new Set(clues).size, 5, `${category.id} repeated a clue`);
      assert.ok(clues.every(clue => !board.words.includes(clue)), `${category.id} shows a clue as a word`);
    }
  }
});
