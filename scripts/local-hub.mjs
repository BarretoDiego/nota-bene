import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function startHub(dataDir, webDistDir) {
  const binary = join(dataDir, "nota-bene");
  await run("go", ["build", "-o", binary, "./cmd/caderno"], {
    cwd: fileURLToPath(new URL("../server-go/", import.meta.url)),
  });
  const child = spawn(binary, [], {
    env: { ...process.env, CADERNO_DATA_DIR: dataDir, CADERNO_PORT: "0",
      CADERNO_WEB_DIST_DIR: webDistDir, OLLAMA_ENABLED: "false", CADERNO_PUBLIC_URLS: "https://fixture.example:8530" },
  });
  let stopped;
  const exited = new Promise((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({code, signal}));
    child.once("error", reject);
  });
  async function close() {
    if (!stopped) {
      child.kill("SIGTERM");
      stopped = exited;
    }
    await stopped;
  }
  try {
    const [line] = await Promise.race([
      once(child.stderr, "data"),
      exited.then((status) => { throw new Error(`Hub failed to start: ${JSON.stringify(status)}`); }),
    ]);
    const address = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(address, String(line));
    return { address, close };
  } catch (err) {
    await close();
    throw err;
  }
}
