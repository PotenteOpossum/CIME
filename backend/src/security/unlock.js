// Operator unlock for CIME_KEY_PROVIDER=unlock (the production default).
//
// After a (re)start the supervisor holds no key. It answers every HTTP request with
// 503 "locked" and waits on a Unix socket in the data directory (owner-only, 0600 in a
// 0700 directory) for the master passphrase, sent with `npm run unlock`. The passphrase
// is turned into the master key with scrypt, checked against the stored check value and
// then forgotten; only the derived key stays in memory. Nothing is written to disk.
//
// The very first unlock of an installation must be an explicit initialisation
// (`npm run unlock -- --init`, passphrase typed twice), so a typo on a later restart can
// never create a second, different master key.
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import path from "node:path";
import { masterKeyFromPassphrase } from "./keyProvider.js";
import { MasterKeyError } from "./keyService.js";

export const MIN_PASSPHRASE_LENGTH = 16;
export const socketPathFor = (dataDir) => process.env.CIME_UNLOCK_SOCKET || path.join(dataDir, "unlock.sock");

// Replies 503 to everything while locked. /api/health says so explicitly for monitoring.
export function lockedServer() {
  return http.createServer((req, res) => {
    const body = JSON.stringify({ status: "locked", error: "CIME is starting and waits for the operator to unlock it." });
    res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "30" });
    res.end(body);
  });
}

function reply(socket, message) {
  if (!socket.destroyed) socket.end(`${JSON.stringify(message)}\n`);
}

// Waits for a correct passphrase. `start(unlocked)` builds the platform with the derived
// key and must throw MasterKeyError for a wrong key. Resolves with start()'s result.
export function waitForUnlock({ store, dataDir, start, log = console.log }) {
  const socketPath = socketPathFor(dataDir);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  fs.rmSync(socketPath, { force: true });
  let failures = 0;
  let nextAttempt = 0;
  let busy = false;
  return new Promise((resolve, reject) => {
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      let data = "";
      socket.setEncoding("utf8");
      socket.setTimeout(120000, () => socket.destroy());
      socket.on("error", () => {});
      socket.on("data", async (chunk) => {
        data += chunk;
        if (data.length > 4096) return socket.destroy();
        const end = data.indexOf("\n");
        if (end < 0) return;
        let request;
        try {
          request = JSON.parse(data.slice(0, end));
        } catch {
          return reply(socket, { ok: false, error: "Malformed request" });
        }
        data = "";
        if (busy) return reply(socket, { ok: false, error: "Another unlock attempt is in progress" });
        const wait = nextAttempt - Date.now();
        if (wait > 0) return reply(socket, { ok: false, error: `Too many failed attempts: try again in ${Math.ceil(wait / 1000)} s` });
        const passphrase = typeof request.passphrase === "string" ? request.passphrase : "";
        if (passphrase.length < MIN_PASSPHRASE_LENGTH)
          return reply(socket, { ok: false, error: `The passphrase has at least ${MIN_PASSPHRASE_LENGTH} characters` });
        busy = true;
        try {
          const unlocked = await masterKeyFromPassphrase(store, passphrase);
          if (!unlocked.initialized && request.initialize !== true)
            throw new MasterKeyError("Encryption is not initialised yet: run npm run unlock -- --init");
          if (unlocked.initialized && request.initialize === true)
            throw new MasterKeyError("Encryption is already initialised: unlock without --init");
          const result = await start(unlocked);
          unlocked.masterKey = null;
          reply(socket, { ok: true, initialized: !unlocked.initialized });
          server.close();
          fs.rmSync(socketPath, { force: true });
          log(`CIME unlocked${unlocked.initialized ? "" : " (encryption initialised)"}`);
          resolve(result);
        } catch (error) {
          failures++;
          // 1 s after each failure, doubling after the third, at most 5 minutes.
          nextAttempt = Date.now() + Math.min(300000, failures <= 3 ? 1000 : 1000 * 2 ** (failures - 3));
          const message = error instanceof MasterKeyError ? error.message : "Unlock failed";
          log(`CIME unlock failed (${failures} failed attempts)`);
          if (!(error instanceof MasterKeyError)) console.error("Unlock error:", error.message);
          reply(socket, { ok: false, error: message });
        } finally {
          busy = false;
        }
      });
    });
    server.on("error", reject);
    const previous = process.umask(0o177);
    server.listen(socketPath, () => {
      process.umask(previous);
      fs.chmodSync(socketPath, 0o600);
      log(`CIME is locked. Unlock it with: npm run unlock (socket ${socketPath})`);
    });
  });
}

// Client side, used by `npm run unlock`.
export function sendUnlock(socketPath, message) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
    socket.on("data", (chunk) => (data += chunk));
    socket.on("end", () => {
      try {
        resolve(JSON.parse(data.trim()));
      } catch {
        reject(new Error("The platform closed the connection without an answer"));
      }
    });
    socket.on("error", (error) =>
      reject(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? new Error(`No locked CIME platform at ${socketPath}`) : error),
    );
  });
}
