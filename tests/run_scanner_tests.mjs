/**
 * Serves this tree's docs/ folder and runs the headless Chrome scanner test against it.
 * Usage: node tests/run_scanner_tests.mjs
 * SCANNER_TEST_TIMEOUT_MS overrides the overall time limit.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const DOCS_ROOT = path.join(PROJECT_ROOT, "docs");
const TEST_FILE = path.join(import.meta.dirname, "test_static_browser.mjs");
const CHROME_DEBUG_PORT = 9234; // Fixed in test_static_browser.mjs.
const TIMEOUT_MS = Number(process.env.SCANNER_TEST_TIMEOUT_MS) || 5 * 60 * 1000;

// test_static_browser.mjs silently skips these when they are missing, so require them here.
const REQUIRED_SAMPLES = [
  "23303_gauss_1.png",
  "23304_arrakis_1.png",
  "23305_arrakis.png",
  "23309_storage_station.png",
  "23311_storage_scrolled.png",
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (inUse) => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(5000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function serveDocs(req, res) {
  const reply = (status, headers = {}, body = "") => {
    res.writeHead(status, { "Cache-Control": "no-store", ...headers });
    res.end(req.method === "HEAD" ? undefined : body);
  };
  if (req.method !== "GET" && req.method !== "HEAD") return reply(405);
  try {
    let urlPath = decodeURIComponent(req.url.split("?")[0]);
    if (urlPath.endsWith("/")) urlPath += "index.html";
    const file = path.resolve(DOCS_ROOT, "." + urlPath);
    if (!file.startsWith(DOCS_ROOT + path.sep)) return reply(403);
    const type = MIME_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream";
    reply(200, { "Content-Type": type }, fs.readFileSync(file));
  } catch (err) {
    reply(err instanceof URIError ? 400 : 404);
  }
}

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Killing only the test process would leave its Chrome running and holding the debug port.
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }
}

function runTest(baseUrl, tempDir) {
  return new Promise((resolve, reject) => {
    // Detached so Ctrl+C reaches only this process, which can then stop the test and its Chrome.
    const child = spawn(process.execPath, [TEST_FILE, baseUrl], {
      cwd: os.tmpdir(),
      detached: true,
      env: { ...process.env, TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);

    let stopCode = null;
    const stop = (code, message) => {
      if (stopCode !== null) return;
      stopCode = code;
      console.error(message);
      killTree(child);
    };
    const timer = setTimeout(
      () => stop(1, `Scanner tests did not finish within ${TIMEOUT_MS / 1000} seconds. Stopping.`),
      TIMEOUT_MS
    );
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => stop(130, "Scanner tests interrupted."));
    }

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(stopCode ?? code ?? 1);
    });
  });
}

async function main() {
  const missing = REQUIRED_SAMPLES.filter(
    (name) => !fs.existsSync(path.join(PROJECT_ROOT, "samples", name))
  );
  if (missing.length) {
    throw new Error(`Missing required screenshots in samples/: ${missing.join(", ")}`);
  }
  if (await portInUse(CHROME_DEBUG_PORT)) {
    throw new Error(
      `Port ${CHROME_DEBUG_PORT} is already in use, probably by another scanner test run. ` +
        "Wait for it to finish, or close the leftover headless Chrome, then try again."
    );
  }

  const server = http.createServer(serveDocs);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hs-scanner-tests-"));
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}/`;
    console.log(`Testing ${DOCS_ROOT} at ${baseUrl}`);
    return await runTest(baseUrl, tempDir);
  } finally {
    server.close();
    server.closeAllConnections();
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (err) {
      console.warn(`Could not remove ${tempDir}: ${err.message}`);
    }
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(`Scanner tests could not run: ${err.message}`);
  process.exitCode = 1;
}
