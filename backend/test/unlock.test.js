import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import os from "node:os";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const PASSPHRASE = "correct horse battery staple 42";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function startPlatform(env) {
  const child = spawn(process.execPath, ["src/platform/server.js"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const waitFor = async (pattern) => {
    const deadline = Date.now() + 20000;
    while (!pattern.test(output)) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`Platform output did not show ${pattern}:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  };
  return { child, waitFor, stop, output: () => output };
}

async function unlock(env, lines, args = []) {
  const child = spawn(process.execPath, ["src/security/unlockCli.js", ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  child.stdin.end(lines.map((line) => `${line}\n`).join(""));
  const code = await new Promise((resolve) => child.once("exit", resolve));
  return { code, output };
}

test("operator unlock: locked start, explicit initialisation, wrong passphrases, restart", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-unlock-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dataDir = path.join(directory, "data");
  const port = await freePort();
  const env = {
    ...process.env,
    NODE_ENV: "development",
    DATABASE_URL: "",
    CIME_DATA_DIR: dataDir,
    CIME_KEY_PROVIDER: "unlock",
    // As strict as production: nothing may fall back to plain text before the unlock.
    CIME_ENCRYPTION: "required",
    CIME_MASTER_KEY_FILE: "",
    CIME_TEST_DATA_KEY: "",
    PORT: String(port),
  };
  const health = () => fetch(`http://127.0.0.1:${port}/api/health`).then(async (r) => ({ status: r.status, body: await r.json() }));

  let platform = startPlatform(env);
  t.after(() => platform.stop());
  await platform.waitFor(/CIME is locked/);
  const locked = await health();
  assert.equal(locked.status, 503);
  assert.equal(locked.body.status, "locked");
  const socket = path.join(dataDir, "unlock.sock");
  assert.equal((await fs.stat(socket)).mode & 0o777, 0o600, "the unlock socket is owner-only");

  // A new installation needs an explicit --init with the passphrase typed twice.
  assert.match((await unlock(env, [PASSPHRASE])).output, /not initialised/);
  assert.match((await unlock(env, ["too short"], ["--init"])).output, /at least 16/);
  assert.match((await unlock(env, [PASSPHRASE, `${PASSPHRASE}x`], ["--init"])).output, /do not match/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const initialised = await unlock(env, [PASSPHRASE, PASSPHRASE], ["--init"]);
  assert.equal(initialised.code, 0, `${initialised.output}\n${platform.output()}`);
  assert.match(initialised.output, /initialised/);
  await platform.waitFor(/listening on port/);
  assert.equal((await health()).status, 200);
  await assert.rejects(fs.access(socket), "the socket is removed after unlocking");
  assert.equal(platform.output().includes(PASSPHRASE), false, "the passphrase is never logged");
  await platform.stop();

  // After a restart: wrong passphrases are refused and slowed down, the right one works.
  platform = startPlatform(env);
  await platform.waitFor(/CIME is locked/);
  const wrong = await unlock(env, ["a wrong but long passphrase"]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.output, /master key is wrong/);
  assert.match((await unlock(env, [PASSPHRASE])).output, /try again in/);
  assert.match((await unlock(env, [PASSPHRASE, PASSPHRASE], ["--init"])).output, /try again in|already initialised/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.match((await unlock(env, [PASSPHRASE, PASSPHRASE], ["--init"])).output, /already initialised/);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const ok = await unlock(env, [PASSPHRASE]);
  assert.equal(ok.code, 0, ok.output);
  await platform.waitFor(/listening on port/);
  assert.equal((await health()).status, 200);
  assert.equal(platform.output().includes(PASSPHRASE), false);

  // The data directory holds no key material besides wrapped keys.
  const files = await fs.readdir(dataDir);
  assert.equal(files.some((name) => /key/i.test(name)), false, `unexpected key file in ${files}`);
});
