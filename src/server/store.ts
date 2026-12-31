import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Room } from "./game.js";
import { initializeCatalog, LocalCatalog, PostgresCatalog, type Board, type BoardCatalog, type CatalogStats } from "./catalog.js";
import type { CategoryId } from "../shared/categories.js";

export interface RoomStore extends BoardCatalog {
  get(code: string): Promise<Room | null>;
  insert(room: Room): Promise<boolean>;
  save(room: Room): Promise<void>;
  prune(): Promise<void>;
  close(): Promise<void>;
}

export class FileStore implements RoomStore {
  private catalog = new LocalCatalog();
  constructor(private directory: string) {}

  board(category: CategoryId): Promise<Board> {
    return this.catalog.board(category);
  }

  catalogStats(): Promise<CatalogStats> {
    return this.catalog.catalogStats();
  }

  catalogVersion(): Promise<string> {
    return this.catalog.catalogVersion();
  }

  private file(code: string): string {
    if (!/^[A-Z2-9]{6}$/.test(code)) throw new Error("Invalid room code for storage.");
    return join(this.directory, `${code}.json`);
  }

  async get(code: string): Promise<Room | null> {
    try {
      return JSON.parse(await readFile(this.file(code), "utf8")) as Room;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }

  async insert(room: Room): Promise<boolean> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(this.file(room.code), JSON.stringify(room), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
      throw error;
    }
  }

  async save(room: Room): Promise<void> {
    const destination = this.file(room.code);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(room), { mode: 0o600 });
    try {
      await rename(temporary, destination);
    } finally {
      await unlink(temporary).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }

  async prune(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.directory)) {
      if (!/^[A-Z2-9]{6}\.json$/.test(name)) continue;
      const room = await this.get(name.slice(0, 6));
      if (room && room.expiresAt < Date.now()) await unlink(this.file(room.code));
    }
  }

  async close(): Promise<void> {}
}

export class PostgresStore implements RoomStore {
  private catalog: PostgresCatalog;
  private constructor(private pool: pg.Pool) {
    this.catalog = new PostgresCatalog(pool);
  }

  board(category: CategoryId): Promise<Board> {
    return this.catalog.board(category);
  }

  catalogStats(): Promise<CatalogStats> {
    return this.catalog.catalogStats();
  }

  catalogVersion(): Promise<string> {
    return this.catalog.catalogVersion();
  }

  static async connect(): Promise<PostgresStore> {
    const pool = new pg.Pool({
      ssl: { rejectUnauthorized: true },
      max: 5,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
      query_timeout: 10_000
    });
    pool.on("error", error => console.error("PostgreSQL connection error:", error.message));
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS rooms (
        code text PRIMARY KEY,
        payload jsonb NOT NULL,
        expires_at timestamptz NOT NULL
      )`);
      await initializeCatalog(pool);
      return new PostgresStore(pool);
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  async get(code: string): Promise<Room | null> {
    const result = await this.pool.query<{ payload: Room }>("SELECT payload FROM rooms WHERE code = $1", [code]);
    return result.rows[0]?.payload ?? null;
  }

  async insert(room: Room): Promise<boolean> {
    const result = await this.pool.query(
      "INSERT INTO rooms (code, payload, expires_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [room.code, room, new Date(room.expiresAt)]
    );
    return result.rowCount === 1;
  }

  async save(room: Room): Promise<void> {
    const result = await this.pool.query(
      "UPDATE rooms SET payload = $2, expires_at = $3 WHERE code = $1",
      [room.code, room, new Date(room.expiresAt)]
    );
    if (result.rowCount !== 1) throw new Error("Room disappeared while saving.");
  }

  async prune(): Promise<void> {
    await this.pool.query("DELETE FROM rooms WHERE expires_at < now()");
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
