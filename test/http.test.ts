import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type { Action, RoomView, SessionResponse } from "../src/shared/types.js";
import { createApplication } from "../src/server/http.js";
import { FileStore } from "../src/server/store.js";

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "wordconn-test-"));
  await writeFile(join(directory, "index.html"), "<!doctype html><title>Test</title>");
  const dataDirectory = join(directory, "rooms");
  let application = createApplication({ store: new FileStore(dataDirectory), staticDirectory: directory });
  await new Promise<void>(done => application.server.listen(0, "127.0.0.1", done));
  function origin() {
    const address = application.server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  }
  const sockets: WebSocket[] = [];
  t.after(async () => {
    sockets.forEach(socket => socket.terminate());
    await application.close();
    await rm(directory, { recursive: true, force: true });
  });
  function client() {
    let cookie = "";
    return {
      get cookie() { return cookie; },
      async request(path: string, input?: unknown, customOrigin = origin()) {
        const response = await fetch(`${origin()}${path}`, {
          method: input === undefined ? "GET" : "POST",
          headers: { Cookie: cookie, Origin: customOrigin, "Content-Type": "application/json" },
          body: input === undefined ? undefined : JSON.stringify(input)
        });
        const setCookie = response.headers.get("set-cookie");
        if (setCookie) cookie = setCookie.split(";")[0];
        const data = await response.json() as SessionResponse & { error?: string };
        return { status: response.status, data, headers: response.headers };
      }
    };
  }
  async function socket(cookie: string, code: string) {
    const ws = new WebSocket(`${origin().replace("http:", "ws:")}/ws?room=${code}`, {
      headers: { Cookie: cookie, Origin: origin() }
    });
    sockets.push(ws);
    const state = await new Promise<RoomView>((resolve, reject) => {
      ws.once("message", data => resolve(JSON.parse(data.toString()).room));
      ws.once("error", reject);
    });
    return { ws, state };
  }
  async function restart() {
    sockets.forEach(socket => socket.terminate());
    await application.close();
    application = createApplication({ store: new FileStore(dataDirectory), staticDirectory: directory });
    await new Promise<void>(done => application.server.listen(0, "127.0.0.1", done));
  }
  return { client, socket, restart, origin, directory: dataDirectory };
}

function stateWhen(ws: WebSocket, predicate: (room: RoomView) => boolean): Promise<RoomView> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off("message", handler); reject(new Error("Timed out waiting for room update.")); }, 3000);
    function handler(data: Buffer) {
      const state = JSON.parse(data.toString()).room as RoomView;
      if (predicate(state)) {
        clearTimeout(timer);
        ws.off("message", handler);
        resolve(state);
      }
    }
    ws.on("message", handler);
  });
}

test("room sessions are private, origin-checked, and can resume on another device", async t => {
  const { client } = await fixture(t);
  const host = client();
  const rejected = await host.request("/api/rooms", { name: "Pat", category: "general" }, "https://untrusted.invalid");
  assert.equal(rejected.status, 403);
  const created = await host.request("/api/rooms", { name: "Pat", category: "tech" });
  assert.equal(created.status, 201);
  assert.match(created.headers.get("set-cookie")!, /HttpOnly; SameSite=Lax/);
  const { room, recoveryCode } = created.data;
  assert.equal(room.category, "tech");
  const stranger = client();
  assert.equal((await stranger.request(`/api/rooms/${room.code}`)).status, 401);
  assert.equal((await stranger.request(`/api/rooms/${room.code}/resume`, { recoveryCode: "wrong" })).status, 401);
  const resumed = await stranger.request(`/api/rooms/${room.code}/resume`, { recoveryCode });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.room.you, room.you);
  assert.equal(resumed.data.room.players.length, 1);
  assert.equal((await host.request(`/api/rooms/${room.code}`)).status, 200);
  assert.ok(!JSON.stringify(resumed.data).includes("recoveryHash"));
  assert.ok(!JSON.stringify(resumed.data).includes("sessionHashes"));
});

test("concurrent actions serialize and stale revisions are rejected", async t => {
  const { client } = await fixture(t);
  const host = client();
  const { data } = await host.request("/api/rooms", { name: "Pat", category: "general" });
  const path = `/api/rooms/${data.room.code}/actions`;
  const results = await Promise.all([
    host.request(path, { revision: 0, action: { type: "category", category: "tech" } }),
    host.request(path, { revision: 0, action: { type: "category", category: "games" } })
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const latest = (await host.request(`/api/rooms/${data.room.code}`)).data.room;
  assert.equal(latest.revision, 1);
  assert.equal((await host.request(path, { revision: 1, action: { type: "category", category: "invalid" } })).status, 400);
});

test("the public catalog endpoint returns counts, not hidden board content", async t => {
  const { client } = await fixture(t);
  const guest = client();
  const result = await guest.request("/api/catalog");
  assert.equal(result.status, 200);
  assert.ok("words" in result.data && typeof result.data.words === "number" && result.data.words >= 50_000);
  assert.ok(!("connections" in result.data && Array.isArray(result.data.connections)));
});

test("resuming a sixth device revokes the oldest HTTP session and live socket", async t => {
  const { client, socket } = await fixture(t);
  const host = client();
  const { data } = await host.request("/api/rooms", { name: "Pat", category: "general" });
  const connected = await socket(host.cookie, data.room.code);
  const closed = new Promise<number>(done => connected.ws.once("close", code => done(code)));
  for (let i = 0; i < 5; i++) {
    const device = client();
    assert.equal((await device.request(`/api/rooms/${data.room.code}/resume`, {
      recoveryCode: data.recoveryCode
    })).status, 200);
  }
  assert.equal(await closed, 4001);
  assert.equal((await host.request(`/api/rooms/${data.room.code}`)).status, 401);
});

test("WebSockets synchronize role-filtered boards, guesses, and reconnects", async t => {
  const { client, socket, restart } = await fixture(t);
  const clients = Array.from({ length: 4 }, client);
  const created = await clients[0].request("/api/rooms", { name: "Red spy", category: "science" });
  let room = created.data.room;
  const code = room.code;
  const ids = [room.you];
  for (let i = 1; i < 4; i++) {
    const joined = await clients[i].request(`/api/rooms/${code}/join`, { name: `Player ${i}` });
    ids.push(joined.data.room.you);
    room = joined.data.room;
  }
  async function action(index: number, value: Action) {
    room = (await clients[index].request(`/api/rooms/${code}`)).data.room;
    const result = await clients[index].request(`/api/rooms/${code}/actions`, { revision: room.revision, action: value });
    assert.equal(result.status, 200, result.data.error);
    room = result.data.room;
  }
  for (let i = 0; i < 4; i++) {
    await action(i, { type: "seat", team: i < 2 ? "red" : "blue", role: i % 2 === 0 ? "spymaster" : "operative" });
  }
  const spySocket = await socket(clients[0].cookie, code);
  const guessSocket = await socket(clients[1].cookie, code);
  const spectator = client();
  const spectating = (await spectator.request(`/api/rooms/${code}/join`, { name: "Viewer" })).data.room;
  const spectatorSocket = await socket(spectator.cookie, code);
  const boardUpdate = stateWhen(guessSocket.ws, state => state.phase === "clue");
  const keyUpdate = stateWhen(spySocket.ws, state => state.phase === "clue");
  const spectatorUpdate = stateWhen(spectatorSocket.ws, state => state.phase === "clue");
  await action(0, { type: "start" });
  const [board, key, spectatorBoard] = await Promise.all([boardUpdate, keyUpdate, spectatorUpdate]);
  assert.equal(board.cards.length, 25);
  assert.ok(board.cards.every(card => card.identity === null));
  assert.ok(spectatorBoard.cards.every(card => card.identity === null));
  assert.ok(key.cards.every(card => card.identity !== null));
  assert.ok(key.players.some(player => player.id === ids[1] && player.online));
  const activeSpy = room.turn === "red" ? 0 : 2;
  const activeGuesser = activeSpy + 1;
  await action(activeSpy, { type: "clue", word: "Zephyr", count: 2 });
  const ownIndices = key.cards.flatMap((card, index) => card.identity === room.turn ? [index] : []);
  const revealUpdate = stateWhen(guessSocket.ws, state => state.cards.some(card => card.revealed));
  const guesses = await Promise.all(ownIndices.slice(0, 2).map(index =>
    clients[activeGuesser].request(`/api/rooms/${code}/actions`, {
      revision: room.revision, action: { type: "guess", index }
    })));
  assert.deepEqual(guesses.map(result => result.status).sort(), [200, 409]);
  room = (await clients[activeGuesser].request(`/api/rooms/${code}`)).data.room;
  const revealed = await revealUpdate;
  const ownIndex = revealed.cards.findIndex(card => card.revealed);
  assert.equal(revealed.cards.filter(card => card.revealed).length, 1);
  assert.equal(revealed.cards[ownIndex].identity, room.turn);
  assert.equal(revealed.cards.filter(card => card.identity !== null).length, 1);
  const spectatorAction = await spectator.request(`/api/rooms/${code}/actions`, {
    revision: room.revision, action: { type: "guess", index: key.cards.findIndex(card => card.identity === "assassin") }
  });
  assert.equal(spectatorAction.status, 403);
  await restart();
  const restored = await clients[1].request(`/api/rooms/${code}`);
  assert.equal(restored.data.room.you, ids[1]);
  assert.equal(restored.data.room.revision, room.revision);
  assert.ok(restored.data.room.cards[ownIndex].revealed);
  const reconnected = await socket(clients[1].cookie, code);
  assert.equal(reconnected.state.you, ids[1]);
  assert.equal(reconnected.state.code, spectating.code);
});

test("duplicate names, unjoined sockets, and unauthorized host controls are rejected", async t => {
  const { client, origin } = await fixture(t);
  const host = client();
  const { data } = await host.request("/api/rooms", { name: "Pat", category: "general" });
  const guest = client();
  assert.equal((await guest.request(`/api/rooms/${data.room.code}/join`, { name: "pat" })).status, 409);
  const joined = await guest.request(`/api/rooms/${data.room.code}/join`, { name: "Alex" });
  assert.equal((await guest.request(`/api/rooms/${data.room.code}/actions`, {
    revision: joined.data.room.revision, action: { type: "host", playerId: joined.data.room.you }
  })).status, 403);
  await new Promise<void>((done, reject) => {
    const ws = new WebSocket(`${origin().replace("http:", "ws:")}/ws?room=${data.room.code}`, {
      headers: { Origin: origin() }
    });
    ws.on("open", () => { ws.terminate(); reject(new Error("Unauthenticated WebSocket accepted.")); });
    ws.on("error", error => { assert.match(error.message, /401/); done(); });
  });
});

test("saved rooms expire and static routes do not expose stored room files", async t => {
  const { client, directory, origin } = await fixture(t);
  const host = client();
  const { data } = await host.request("/api/rooms", { name: "Pat", category: "general" });
  const store = new FileStore(directory);
  const room = await store.get(data.room.code);
  assert.ok(room);
  assert.equal((await fetch(`${origin()}/${room.code}.json`)).status, 404);
  room.expiresAt = Date.now() - 1;
  await store.save(room);
  assert.equal((await host.request(`/api/rooms/${room.code}`)).status, 410);
  await store.prune();
  assert.equal(await store.get(room.code), null);
  const page = await fetch(`${origin()}/room/${room.code}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.equal((await fetch(`${origin()}/missing.js`)).status, 404);
});
