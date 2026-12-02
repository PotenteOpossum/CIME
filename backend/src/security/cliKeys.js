// Master key access for command-line tools that run while the platform is stopped
// (legacy import, key administration, backups).
import { keyProviderName, masterKeyFromPassphrase, obtainMasterKey } from "./keyProvider.js";

// Non-interactive input (a pipe) is read line by line through one shared buffer, so
// several prompts in a row each get their own line.
const piped = { buffer: "", ended: false, waiting: [], attached: false };
function nextPipedLine(input) {
  if (!piped.attached) {
    piped.attached = true;
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      piped.buffer += chunk;
      flush();
      if (!piped.waiting.length) input.pause();
    });
    input.on("end", () => {
      piped.ended = true;
      flush();
    });
  }
  return new Promise((resolve) => {
    piped.waiting.push(resolve);
    input.resume();
    flush();
    // Stop reading once nobody waits, so an open pipe does not keep the tool running.
    if (!piped.waiting.length) input.pause();
  });
}
function flush() {
  while (piped.waiting.length) {
    const end = piped.buffer.indexOf("\n");
    if (end >= 0) {
      const line = piped.buffer.slice(0, end).replace(/\r$/, "");
      piped.buffer = piped.buffer.slice(end + 1);
      piped.waiting.shift()(line);
    } else if (piped.ended) {
      const line = piped.buffer;
      piped.buffer = "";
      piped.waiting.shift()(line);
    } else return;
  }
}

export function promptHidden(question, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve, reject) => {
    output.write(question);
    if (!input.isTTY) {
      nextPipedLine(input).then((line) => {
        output.write("\n");
        resolve(line);
      }, reject);
      return;
    }
    let value = "";
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === "\u0003") {
          input.setRawMode(false);
          output.write("\n");
          process.exit(130);
        } else if (char === "\r" || char === "\n") {
          input.setRawMode(false);
          input.pause();
          input.off("data", onData);
          output.write("\n");
          resolve(value);
          return;
        } else if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    input.on("data", onData);
  });
}

export async function masterKeyForCli(store) {
  if (keyProviderName() !== "unlock") return obtainMasterKey(store);
  const passphrase = await promptHidden("CIME master passphrase: ");
  const unlocked = await masterKeyFromPassphrase(store, passphrase);
  if (!unlocked.initialized)
    throw new Error("Encryption is not initialised yet: start the platform and unlock it once first");
  return unlocked;
}
