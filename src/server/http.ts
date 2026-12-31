import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { isCategory } from "../shared/categories.js";
import { act, addPlayer, GameError, newPlayer, newRoom, parseAction, ROOM_LIFETIME, viewFor, type Room } from "./game.js";
import type { RoomStore } from "./store.js";
import { WebsiteAccess } from "./access.js";

const COOKIE = "wordconn_session";
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const secret = (): string => randomBytes(32).toString("base64url");
const codePattern = /^[A-Z2-9]{6}$/;

interface Options {
  store: RoomStore;
  publicOrigin?: string;
  staticDirectory?: string;
  accessPassword?: string;
}

interface Connection {
  ws: WebSocket;
  code: string;
  playerId: string;
  sessionHash: string;
  alive: boolean;
  accessExpiresAt: number;
  accessId: string;
}

function session(req: IncomingMessage): string | null {
  const token = req.headers.cookie?.split(";").map(v => v.trim())
    .find(v => v.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  return token && /^[\w-]{43}$/.test(token) ? token : null;
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > 8192) {
        req.off("data", onData);
        req.resume();
        reject(new GameError("Request is too large.", 413));
      } else {
        chunks.push(chunk);
      }
    };
    req.on("data", onData);
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    throw new GameError("Send JSON with Content-Type: application/json.", 415);
  }
  const text = await readBody(req);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new GameError("Invalid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GameError("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

export function createApplication(options: Options) {
  const { store } = options;
  const access = new WebsiteAccess(options.accessPassword);
  const directory = resolve(options.staticDirectory ?? "dist/client");
  const queues = new Map<string, Promise<void>>();
  const connections = new Set<Connection>();
  const limits = new Map<string, { count: number; reset: number }>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });

  function serial<T>(code: string, operation: () => Promise<T>): Promise<T> {
    const result = (queues.get(code) ?? Promise.resolve()).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    queues.set(code, tail);
    void tail.then(() => {
      if (queues.get(code) === tail) queues.delete(code);
    });
    return result;
  }

  function origin(): string {
    if (options.publicOrigin) return options.publicOrigin;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Server has no TCP address.");
    return `http://127.0.0.1:${address.port}`;
  }

  function rateLimit(key: string, maximum: number): void {
    const now = Date.now();
    let bucket = limits.get(key);
    if (!bucket || bucket.reset <= now) {
      if (limits.size > 10_000) throw new GameError("Server is busy. Please try again shortly.", 503);
      bucket = { count: 0, reset: now + 60_000 };
      limits.set(key, bucket);
    }
    if (++bucket.count > maximum) throw new GameError("Too many requests. Wait a minute and try again.", 429);
  }

  function checkOrigin(req: IncomingMessage): void {
    if (req.headers.origin !== origin()) throw new GameError("This request must come from the game website.", 403);
  }

  function credentials(req: IncomingMessage, res: ServerResponse): string {
    const token = session(req) ?? secret();
    const secure = origin().startsWith("https:") ? "; Secure" : "";
    res.setHeader("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`);
    return hash(token);
  }

  function online(code: string): Set<string> {
    return new Set([...connections].filter(c => c.code === code && c.ws.readyState === WebSocket.OPEN)
      .map(c => c.playerId));
  }

  function broadcast(room: Room): void {
    const present = online(room.code);
    for (const connection of connections) {
      if (connection.code !== room.code || connection.ws.readyState !== WebSocket.OPEN) continue;
      if (!room.players.some(player => player.id === connection.playerId && player.sessionHashes.includes(connection.sessionHash))) {
        connection.ws.close(4001, "This device's seat session was replaced.");
        continue;
      }
      if (connection.ws.bufferedAmount > 1_000_000) {
        connection.ws.terminate();
        continue;
      }
      connection.ws.send(JSON.stringify({
        type: "state", room: viewFor(room, connection.playerId, present)
      }));
    }
  }

  async function load(code: string): Promise<Room> {
    const room = await store.get(code);
    if (!room) throw new GameError("Room not found. Check the code or create a new room.", 404);
    if (room.expiresAt <= Date.now()) throw new GameError("This room expired. Create a new room.", 410);
    return room;
  }

  function identify(room: Room, req: IncomingMessage) {
    const token = session(req);
    const fingerprint = token ? hash(token) : "";
    const player = room.players.find(p => p.sessionHashes.includes(fingerprint));
    if (!player) throw new GameError("Join the room or use your recovery code to resume your seat.", 401);
    return player;
  }

  async function save(room: Room): Promise<void> {
    room.revision++;
    room.expiresAt = Date.now() + ROOM_LIFETIME;
    await store.save(room);
    broadcast(room);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ${origin().replace(/^http/, "ws")}; ` +
      "img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/api/health") {
      json(res, 200, { status: "ok" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/access/status") {
      json(res, 200, { required: Boolean(options.accessPassword), authorized: Boolean(access.expiresAt(req)) });
      return;
    }
    if (req.method === "POST") {
      checkOrigin(req);
      rateLimit(`ip:${req.socket.remoteAddress}`, 240);
    }
    if (req.method === "POST" && url.pathname === "/access") {
      rateLimit(`access:${req.socket.remoteAddress}`, 10);
      if (!req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) {
        throw new GameError("Use the website sign-in form.", 415);
      }
      const password = new URLSearchParams(await readBody(req)).get("password");
      if (access.accepts(password)) {
        access.authorize(res, origin().startsWith("https:"));
        const next = url.searchParams.get("next") ?? "/";
        const safe = /^\/room\/[A-Z2-9]{6}$/.test(next) ? next : "/";
        res.writeHead(303, { Location: safe });
        res.end();
      } else {
        await loginPage(res, url.searchParams.get("next") ?? "/", "That password is incorrect.", 401);
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/access/logout") {
      access.lock(res, origin().startsWith("https:"));
      const accessId = hash(access.identifier(req));
      for (const connection of connections) {
        if (connection.accessId === accessId) connection.ws.close(4001, "Website locked.");
      }
      json(res, 200, { locked: true });
      return;
    }
    const loginAsset = ["/access.css", "/favicon.svg"].includes(url.pathname);
    if (!access.expiresAt(req) && !loginAsset) {
      if (url.pathname.startsWith("/api/")) {
        json(res, 401, { error: "Enter the website password to continue.", accessRequired: true });
      } else if (req.method === "GET" || req.method === "HEAD") {
        await loginPage(res, url.pathname, "");
      } else {
        throw new GameError("Enter the website password to continue.", 401);
      }
      return;
    }
    if (req.method === "GET" && !url.pathname.startsWith("/api/") && !loginAsset) {
      access.refresh(req, res, origin().startsWith("https:"));
    }
    if (req.method === "GET" && url.pathname === "/api/catalog") {
      rateLimit(`catalog:${req.socket.remoteAddress}`, 30);
      json(res, 200, { ...await store.catalogStats(), version: await store.catalogVersion() });
      return;
    }
    if (req.method === "POST") {
      const token = session(req);
      if (token) rateLimit(`session:${hash(token)}`, 120);
    }
    if (req.method === "POST" && url.pathname === "/api/rooms") {
      rateLimit(`create:${req.socket.remoteAddress}`, 12);
      const input = await body(req);
      if (!isCategory(input.category)) throw new GameError("Choose a valid category.");
      const fingerprint = credentials(req, res);
      const recoveryCode = secret();
      const player = newPlayer(input.name, fingerprint, hash(recoveryCode));
      for (let attempt = 0; attempt < 8; attempt++) {
        const code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
        const room = newRoom(code, player, input.category);
        if (await store.insert(room)) {
          json(res, 201, { room: viewFor(room, player.id), recoveryCode });
          return;
        }
      }
      throw new GameError("Could not allocate a room. Please try again.", 503);
    }
    const match = /^\/api\/rooms\/([A-Z2-9]{6})(?:\/(join|resume|actions))?$/.exec(url.pathname);
    if (match) {
      const [, code, operation] = match;
      if (req.method === "GET" && !operation) {
        await serial(code, async () => {
          const room = await load(code);
          const player = identify(room, req);
          json(res, 200, { room: viewFor(room, player.id, online(code)) });
        });
        return;
      }
      if (req.method === "POST" && operation) {
        const input = await body(req);
        await serial(code, async () => {
          const room = await load(code);
          if (operation === "join") {
            const fingerprint = credentials(req, res);
            let player = room.players.find(p => p.sessionHashes.includes(fingerprint));
            let recoveryCode: string | undefined;
            if (!player) {
              recoveryCode = secret();
              player = newPlayer(input.name, fingerprint, hash(recoveryCode));
              addPlayer(room, player);
              await save(room);
            }
            json(res, 200, { room: viewFor(room, player.id, online(code)), recoveryCode });
          } else if (operation === "resume") {
            rateLimit(`resume:${req.socket.remoteAddress}`, 12);
            if (typeof input.recoveryCode !== "string" || !/^[\w-]{43}$/.test(input.recoveryCode.trim())) {
              throw new GameError("Enter your private recovery code.", 401);
            }
            const recoveryHash = hash(input.recoveryCode.trim());
            const player = room.players.find(p => p.recoveryHash === recoveryHash);
            if (!player) throw new GameError("That recovery code is not valid for this room.", 401);
            const fingerprint = credentials(req, res);
            player.sessionHashes = [...new Set([...player.sessionHashes, fingerprint])].slice(-5);
            await save(room);
            json(res, 200, { room: viewFor(room, player.id, online(code)) });
          } else {
            const player = identify(room, req);
            if (!Number.isSafeInteger(input.revision) || input.revision !== room.revision) {
              throw new GameError("The room changed. Your board is refreshing; please try again.", 409);
            }
            const action = parseAction(input.action);
            const board = action.type === "start" && room.hostId === player.id && room.phase === "lobby"
              ? await store.board(room.category) : undefined;
            act(room, player.id, action, board);
            await save(room);
            json(res, 200, { room: viewFor(room, player.id, online(code)) });
          }
        });
        return;
      }
    }
    if (url.pathname.startsWith("/api/") || url.pathname === "/ws") {
      throw new GameError("Endpoint not found.", 404);
    }
    if (req.method !== "GET" && req.method !== "HEAD") throw new GameError("Method not allowed.", 405);
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new GameError("Invalid URL.");
    }
    const requested = resolve(directory, `.${pathname}`);
    if (requested !== directory && !requested.startsWith(directory + sep)) {
      throw new GameError("File not found.", 404);
    }
    const file = extname(pathname) ? requested : resolve(directory, "index.html");
    const types: Record<string, string> = {
      ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon",
      ".png": "image/png", ".woff2": "font/woff2"
    };
    let content: Buffer;
    try {
      content = await readFile(file);
    } catch (error) {
      if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "EISDIR")) {
        throw new GameError("Page not found. Build the client with npm run build first.", 404);
      }
      throw error;
    }
    if (file.includes(`${sep}assets${sep}`)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" });
    res.end(req.method === "HEAD" ? undefined : content);
  }

  async function loginPage(res: ServerResponse, next: string, error: string, status = 200): Promise<void> {
    const page = await readFile(resolve(directory, "access.html"), "utf8");
    const action = `/access?next=${encodeURIComponent(next)}`;
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page.replace("{{ACTION}}", action).replace("{{ERROR}}", error));
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      if (!(error instanceof GameError)) console.error("Request failed:", error);
      if (!res.headersSent) {
        json(res, error instanceof GameError ? error.status : 500, {
          error: error instanceof GameError ? error.message : "The server could not save your request. Please try again."
        });
      } else {
        res.destroy();
      }
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      checkOrigin(req);
      const accessExpiresAt = access.expiresAt(req);
      if (!accessExpiresAt) throw new GameError("Website password required.", 401);
      rateLimit(`socket:${req.socket.remoteAddress}`, 120);
      const url = new URL(req.url ?? "/", "http://localhost");
      const code = url.searchParams.get("room") ?? "";
      if (url.pathname !== "/ws" || !codePattern.test(code)) throw new GameError("Invalid room.", 400);
      if (connections.size >= 256) throw new GameError("Server connection limit reached.", 503);
      await serial(code, async () => {
        const room = await load(code);
        const player = identify(room, req);
        if ([...connections].filter(c => c.code === code && c.playerId === player.id).length >= 5) {
          throw new GameError("Too many tabs open for this seat.", 429);
        }
        wss.handleUpgrade(req, socket, head, ws => {
          const connection: Connection = {
            ws, code, playerId: player.id, sessionHash: hash(session(req)!), alive: true, accessExpiresAt,
            accessId: hash(access.identifier(req))
          };
          connections.add(connection);
          ws.on("pong", () => { connection.alive = true; });
          ws.on("error", error => console.error("WebSocket connection error:", error.message));
          ws.on("message", () => ws.close(1008, "Use the game API for actions."));
          ws.on("close", () => {
            connections.delete(connection);
            void serial(code, async () => broadcast(await load(code))).catch(error => {
              if (!(error instanceof GameError)) console.error("Presence update failed:", error);
            });
          });
          broadcast(room);
        });
      });
    })().catch(error => {
      if (!(error instanceof GameError)) console.error("WebSocket upgrade failed:", error);
      if (!socket.destroyed) {
        const status = error instanceof GameError ? error.status : 500;
        socket.end(`HTTP/1.1 ${status} Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const connection of connections) {
      if (connection.accessExpiresAt <= Date.now()) {
        connection.ws.close(4001, "Website access expired.");
      } else if (!connection.alive) {
        connection.ws.terminate();
      } else {
        connection.alive = false;
        connection.ws.ping();
      }
    }
    for (const [key, bucket] of limits) if (bucket.reset < Date.now()) limits.delete(key);
  }, 30_000);
  heartbeat.unref();
  const cleanup = setInterval(() => {
    void store.prune().catch(error => console.error("Expired-room cleanup failed:", error));
    for (const code of new Set([...connections].map(c => c.code))) {
      void serial(code, async () => { await load(code); }).catch(error => {
        if (error instanceof GameError && (error.status === 404 || error.status === 410)) {
          for (const connection of connections) if (connection.code === code) connection.ws.close(4004, "Room expired.");
        } else {
          console.error("Room expiry check failed:", error);
        }
      });
    }
  }, 300_000);
  cleanup.unref();

  return {
    server,
    async close(): Promise<void> {
      clearInterval(heartbeat);
      clearInterval(cleanup);
      for (const connection of connections) connection.ws.terminate();
      await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
      await Promise.all([...queues.values()]);
      await new Promise<void>(done => wss.close(() => done()));
      await store.close();
    }
  };
}
