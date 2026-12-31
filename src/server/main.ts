import { resolve } from "node:path";
import { createApplication } from "./http.js";
import { FileStore, PostgresStore } from "./store.js";

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
const publicOrigin = process.env.APP_ORIGIN ??
  (process.env.WEBSITE_HOSTNAME ? `https://${process.env.WEBSITE_HOSTNAME}` : `http://localhost:${port}`);
if (new URL(publicOrigin).origin !== publicOrigin) throw new Error("APP_ORIGIN must be an origin without a trailing slash.");
if (process.env.NODE_ENV === "production" && (!process.env.PGHOST || !publicOrigin.startsWith("https://"))) {
  throw new Error("Production requires PostgreSQL (PGHOST) and an HTTPS APP_ORIGIN.");
}
const passwordRequired = process.env.WORDCONN_REQUIRE_PASSWORD === "true";
if (passwordRequired && !process.env.WORDCONN_ACCESS_PASSWORD) {
  throw new Error("WORDCONN_ACCESS_PASSWORD is required when website password protection is enabled.");
}
const store = process.env.PGHOST
  ? await PostgresStore.connect()
  : new FileStore(resolve(process.env.DATA_DIRECTORY ?? ".data"));
await store.prune();
const application = createApplication({
  store, publicOrigin,
  accessPassword: passwordRequired ? process.env.WORDCONN_ACCESS_PASSWORD : undefined
});
application.server.listen(port, "0.0.0.0", () => {
  console.log(`WordConn listening at ${publicOrigin}; storage: ${process.env.PGHOST ? "PostgreSQL" : "local files"}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const timeout = setTimeout(() => process.exit(1), 10_000);
    timeout.unref();
    void application.close().then(() => process.exit(0)).catch(error => {
      console.error("Shutdown failed:", error);
      process.exit(1);
    });
  });
}
