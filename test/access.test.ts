import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { WebSocket } from "ws";
import { createApplication } from "../src/server/http.js";
import { FileStore } from "../src/server/store.js";
import { WebsiteAccess } from "../src/server/access.js";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

test("remembered access renews without changing the browser identity and expires after rotation", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const socket = new Socket();
  t.after(() => socket.destroy());
  const request = new IncomingMessage(socket);
  const response = new ServerResponse(request);
  const access = new WebsiteAccess("test-only-persistent-site-password");
  access.authorize(response, true);
  const initialCookie = response.getHeader("set-cookie");
  assert.equal(typeof initialCookie, "string");
  assert.match(String(initialCookie), /; Secure$/);
  request.headers.cookie = String(initialCookie).split(";")[0];
  const initialExpiry = access.expiresAt(request);
  const identity = access.identifier(request);
  now += 300 * 24 * 60 * 60 * 1000;
  assert.ok(access.expiresAt(request) > now);
  const renewed = new ServerResponse(request);
  access.refresh(request, renewed, true);
  assert.ok(renewed.getHeader("set-cookie"));
  request.headers.cookie = String(renewed.getHeader("set-cookie")).split(";")[0];
  assert.equal(access.identifier(request), identity);
  assert.ok(access.expiresAt(request) > initialExpiry);
  assert.equal(new WebsiteAccess("test-only-rotated-site-password").expiresAt(request), 0);
  now = access.expiresAt(request) + 1;
  assert.equal(access.expiresAt(request), 0);
});

test("the site password gates pages, room APIs, catalog data, and WebSockets", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wordconn-access-test-"));
  const client = join(directory, "client");
  await mkdir(client);
  for (const name of ["access.html", "access.css", "favicon.svg"]) await copyFile(`public/${name}`, join(client, name));
  const password = "test-only-random-site-password";
  const app = createApplication({
    store: new FileStore(join(directory, "rooms")), staticDirectory: client, accessPassword: password
  });
  await new Promise<void>(done => app.server.listen(0, "127.0.0.1", done));
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Enter the site password/);
  assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal((await fetch(origin + "/api/health")).status, 200);
  assert.deepEqual(await (await fetch(origin + "/api/access/status")).json(), { required: true, authorized: false });
  assert.equal((await fetch(origin + "/api/catalog")).status, 401);
  assert.equal((await fetch(origin + "/assets/missing.js")).headers.get("content-type"), "text/html; charset=utf-8");
  const unauthenticated = await fetch(origin + "/api/rooms", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Pat", category: "everything" })
  });
  assert.equal(unauthenticated.status, 401);

  async function login(value: string, next = "/") {
    return fetch(origin + `/access?next=${encodeURIComponent(next)}`, {
      method: "POST", redirect: "manual",
      headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: value })
    });
  }
  assert.equal((await login("wrong")).status, 401);
  const signedIn = await login(password, "//untrusted.invalid");
  assert.equal(signedIn.status, 303);
  assert.equal(signedIn.headers.get("location"), "/");
  const header = signedIn.headers.get("set-cookie");
  assert.ok(header);
  assert.match(header, /HttpOnly; SameSite=Lax; Max-Age=31536000/);
  const accessCookie = header.split(";")[0];
  assert.equal((await fetch(origin + "/api/catalog", { headers: { Cookie: accessCookie } })).status, 200);
  const altered = accessCookie.slice(0, -1) + (accessCookie.endsWith("a") ? "b" : "a");
  assert.equal((await fetch(origin + "/api/catalog", { headers: { Cookie: altered } })).status, 401);

  const created = await fetch(origin + "/api/rooms", {
    method: "POST", headers: { Origin: origin, Cookie: accessCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Pat", category: "everything" })
  });
  assert.equal(created.status, 201);
  const sessionCookie = created.headers.get("set-cookie")!.split(";")[0];
  const { room } = await created.json();
  await new Promise<void>((done, reject) => {
    const ws = new WebSocket(`${origin.replace("http:", "ws:")}/ws?room=${room.code}`, {
      headers: { Origin: origin, Cookie: sessionCookie }
    });
    ws.on("open", () => { ws.terminate(); reject(new Error("Website gate was bypassed.")); });
    ws.on("error", error => { assert.match(error.message, /401/); done(); });
  });
  const allowedSocket = new WebSocket(`${origin.replace("http:", "ws:")}/ws?room=${room.code}`, {
    headers: { Origin: origin, Cookie: `${accessCookie}; ${sessionCookie}` }
  });
  await new Promise<void>((done, reject) => {
    allowedSocket.once("message", () => done());
    allowedSocket.once("error", reject);
  });
  const closed = new Promise<number>(done => allowedSocket.once("close", code => done(code)));
  const locked = await fetch(origin + "/api/access/logout", {
    method: "POST", headers: { Origin: origin, Cookie: accessCookie }
  });
  assert.match(locked.headers.get("set-cookie")!, /Max-Age=0/);
  assert.equal(await closed, 4001);
});

test("production password configuration rejects unresolved Key Vault references", () => {
  assert.throws(() => createApplication({
    store: new FileStore(".data"), accessPassword: "@Microsoft.KeyVault(SecretUri=https://example.vault.azure.net/secrets/password/)"
  }), /resolved/);
  assert.throws(() => createApplication({ store: new FileStore(".data"), accessPassword: "short" }), /16 characters/);
});
