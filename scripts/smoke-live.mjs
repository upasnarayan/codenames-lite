import assert from "node:assert/strict";
import WebSocket from "ws";
import { readFileSync } from "node:fs";

const origin = process.argv[2];
assert.ok(origin && new URL(origin).origin === origin, "Pass the app origin without a trailing slash.");

function player() {
  const cookies = new Map();
  const cookie = () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  function remember(response) {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0];
      const separator = pair.indexOf("=");
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  }
  return {
    get cookie() { return cookie(); },
    async signIn() {
      if (!process.env.WORDCONN_ACCESS_PASSWORD) return;
      const response = await fetch(origin + "/access", {
        method: "POST", redirect: "manual",
        headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password: process.env.WORDCONN_ACCESS_PASSWORD }),
        signal: AbortSignal.timeout(30_000)
      });
      assert.equal(response.status, 303, "Website sign-in failed");
      remember(response);
    },
    async request(path, input) {
      const response = await fetch(origin + path, {
        method: input === undefined ? "GET" : "POST",
        headers: { Cookie: cookie(), Origin: origin, "Content-Type": "application/json" },
        body: input === undefined ? undefined : JSON.stringify(input),
        signal: AbortSignal.timeout(30_000)
      });
      remember(response);
      const result = await response.json();
      assert.ok(response.ok, `Game request failed (${response.status}): ${result.error ?? "unknown error"}`);
      return result.room ?? result;
    }
  };
}

function nextState(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", receive);
      reject(new Error("Timed out waiting for a live game update."));
    }, 30_000);
    function receive(message) {
      const state = JSON.parse(message.toString()).room;
      if (state && predicate(state)) {
        clearTimeout(timer);
        socket.off("message", receive);
        resolve(state);
      }
    }
    socket.on("message", receive);
  });
}

const players = Array.from({ length: 4 }, player);
if (process.env.WORDCONN_ACCESS_PASSWORD) {
  const locked = await fetch(origin, { signal: AbortSignal.timeout(30_000) });
  assert.match(await locked.text(), /Enter the site password/);
  assert.equal((await fetch(origin + "/api/catalog", { signal: AbortSignal.timeout(30_000) })).status, 401);
}
for (const client of players) await client.signIn();
const stats = await players[0].request("/api/catalog");
const expected = JSON.parse(readFileSync("data/manifest.json", "utf8"));
assert.equal(stats.version, expected.version, "Live SQL catalog version differs from this release");
assert.ok(stats.words >= expected.words && stats.connections >= expected.connections);
let room = await players[0].request("/api/rooms", { name: "Deploy check 1", category: "everything" });
const path = `/api/rooms/${room.code}`;
for (let index = 1; index < players.length; index++) {
  room = await players[index].request(path + "/join", { name: `Deploy check ${index + 1}` });
}
async function action(index, value) {
  room = await players[index].request(path);
  room = await players[index].request(path + "/actions", { revision: room.revision, action: value });
}
for (let index = 0; index < players.length; index++) {
  await action(index, {
    type: "seat", team: index < 2 ? "red" : "blue", role: index % 2 === 0 ? "spymaster" : "operative"
  });
}
const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/ws?room=${room.code}`, {
  headers: { Cookie: players[1].cookie, Origin: origin }
});
socket.on("error", error => console.error("Live game WebSocket failed:", error.message));
try {
  await nextState(socket, state => state.phase === "lobby");
  await action(0, { type: "start" });
  assert.equal(room.cards.length, 25);
  const spy = room.turn === "red" ? 0 : 2;
  const guesser = spy + 1;
  const key = await players[spy].request(path);
  const hidden = await players[guesser].request(path);
  assert.ok(hidden.cards.every(card => card.identity === null));
  assert.equal(hidden.connections, null);
  assert.equal(hidden.strategy, null);
  const clue = ["Zephyr", "Quizzical", "Widdershins"].find(word =>
    !key.cards.some(card => card.word.toLowerCase() === word.toLowerCase()));
  assert.ok(clue);
  await action(spy, { type: "clue", word: clue, count: 1 });
  const own = key.cards.findIndex(card => card.identity === room.turn);
  const update = nextState(socket, state => state.cards[own].revealed);
  await action(guesser, { type: "guess", index: own });
  assert.ok((await update).cards[own].revealed);
  const reloaded = await players[guesser].request(path);
  assert.equal(reloaded.cards.filter(card => card.revealed).length, 1);
  await action(guesser, { type: "guess", index: key.cards.findIndex(card => card.identity === "assassin") });
  assert.equal(room.phase, "finished");
  assert.equal(room.connections.length, 5);
  assert.ok(room.strategy);
  assert.ok(room.cards.every(card => card.identity !== null));
  console.log("Live game passed: SQL board, four seats, hidden keys, WebSockets, saved reveal, and post-game connections.");
} finally {
  socket.terminate();
}
