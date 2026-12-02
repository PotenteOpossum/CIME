// npm run unlock            unlock a platform that waits for its master passphrase
// npm run unlock -- --init  first start of a new installation: choose the passphrase
//                           (typed twice; at least 16 characters, use a long random one
//                           and keep it in two separate safe places)
// In the container: podman exec -it <container> npm --prefix /app/backend run unlock
import path from "node:path";
import { promptHidden } from "./cliKeys.js";
import { MIN_PASSPHRASE_LENGTH, sendUnlock, socketPathFor } from "./unlock.js";

const initialize = process.argv.includes("--init");
const socketPath = socketPathFor(path.resolve(process.env.CIME_DATA_DIR || "data"));
try {
  const passphrase = await promptHidden("CIME master passphrase: ");
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) throw new Error(`Use at least ${MIN_PASSPHRASE_LENGTH} characters`);
  if (initialize && (await promptHidden("Repeat the passphrase: ")) !== passphrase)
    throw new Error("The passphrases do not match");
  const answer = await sendUnlock(socketPath, { passphrase, initialize });
  if (!answer.ok) throw new Error(answer.error);
  console.log(answer.initialized ? "Encryption initialised and platform unlocked." : "Platform unlocked.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
