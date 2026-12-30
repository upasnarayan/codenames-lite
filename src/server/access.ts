import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

const COOKIE = "wordconn_access";
const LIFETIME = 365 * 24 * 60 * 60;

export class WebsiteAccess {
  constructor(private password?: string) {
    if (password && (password.length < 16 || password.startsWith("@Microsoft.KeyVault("))) {
      throw new Error("The website access password must be resolved and at least 16 characters long.");
    }
  }

  private signature(payload: string): string {
    return createHmac("sha256", this.password!).update(payload).digest("base64url");
  }

  private cookie(req: IncomingMessage): string {
    return req.headers.cookie?.split(";").map(value => value.trim())
      .find(value => value.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? "";
  }

  identifier(req: IncomingMessage): string {
    return this.cookie(req).split(".")[1] ?? "";
  }

  expiresAt(req: IncomingMessage): number {
    if (!this.password) return Number.MAX_SAFE_INTEGER;
    const cookie = this.cookie(req);
    if (!cookie || cookie.length > 200) return 0;
    const [expiry, nonce, signature, extra] = cookie.split(".");
    if (extra || !/^\d{13}$/.test(expiry) || !/^[\w-]{22}$/.test(nonce ?? "") ||
        !/^[\w-]{43}$/.test(signature ?? "")) return 0;
    const expected = this.signature(`${expiry}.${nonce}`);
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return 0;
    const expires = Number(expiry);
    return expires > Date.now() ? expires : 0;
  }

  accepts(password: unknown): boolean {
    if (!this.password || typeof password !== "string" || password.length > 1024) return false;
    const digest = (value: string): Buffer => createHash("sha256").update(value).digest();
    return timingSafeEqual(digest(password), digest(this.password));
  }

  authorize(res: ServerResponse, secure: boolean, nonce = randomBytes(16).toString("base64url")): void {
    const payload = `${Date.now() + LIFETIME * 1000}.${nonce}`;
    res.setHeader("Set-Cookie",
      `${COOKIE}=${payload}.${this.signature(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${LIFETIME}${secure ? "; Secure" : ""}`);
  }

  refresh(req: IncomingMessage, res: ServerResponse, secure: boolean): void {
    const expires = this.expiresAt(req);
    if (expires > Date.now() && expires - Date.now() < LIFETIME * 1000 / 4) {
      this.authorize(res, secure, this.identifier(req));
    }
  }

  lock(res: ServerResponse, secure: boolean): void {
    res.setHeader("Set-Cookie",
      `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`);
  }
}
