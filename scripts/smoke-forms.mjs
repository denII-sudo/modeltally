// Packaged-install smoke check for the forms app: builds are done by
// `npm run build` first. Phase 1 spawns the compiled CLI `forms serve`
// from this checkout; phase 2 packs the npm tarball, installs it into
// a throwaway directory, and repeats the serve check from the
// installed package (shell + JS/CSS assets with MIME + one API route
// + 405). Run via `npm run verify:forms` (part of `npm run verify`).
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmpBase = join(tmpdir(), "opencode");
mkdirSync(tmpBase, { recursive: true });
// Invoke npm through its JS entry with the current Node (spawning
// npm.cmd directly fails with EINVAL on Windows since CVE-2024-27980).
const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
function runNpm(args, opts) {
  if (existsSync(npmCli)) {
    return execFileSync(process.execPath, [npmCli, ...args], opts);
  }
  return execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, { ...opts, shell: true });
}

function createSource(sourcePath) {
  const db = new DatabaseSync(sourcePath);
  db.exec(`
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
      seq INTEGER NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
      fork_session_id TEXT, fork_boundary TEXT, title TEXT, directory TEXT,
      agent TEXT, model TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      revert TEXT
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      type TEXT NOT NULL, data TEXT NOT NULL
    );
  `);
  db.close();
}

async function assertServes(cli, sidecarPath, sourcePath, label) {
  execFileSync(process.execPath, [cli, "doctor", "--sidecar", sidecarPath, "--db", sourcePath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const child = spawn(process.execPath, [
    cli, "forms", "serve", "--sidecar", sidecarPath, "--db", sourcePath, "--port", "0",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const origin = await new Promise((resolvePromise, reject) => {
      child.stdout.setEncoding("utf8");
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`${label}: forms serve did not print origin`)), 15_000);
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        const line = buf.split("\n").find((l) => l.trim() !== "");
        if (line !== undefined) {
          clearTimeout(timer);
          resolvePromise(line.trim());
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`${label}: forms serve exited early (${code})`));
      });
      child.once("error", reject);
    });
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/, label);

    const shell = await fetch(`${origin}/`);
    assert.equal(shell.status, 200, label);
    assert.match(shell.headers.get("content-type") ?? "", /text\/html/, label);
    assert.match(shell.headers.get("cache-control") ?? "", /no-store/, label);
    const html = await shell.text();
    assert.ok(html.includes('id="root"'), `${label}: shell html missing root`);

    // Static assets from the same origin with correct MIME types.
    const assetPaths = [
      ...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g),
    ].map((m) => m[1]);
    assert.ok(assetPaths.length >= 2, `${label}: shell references no assets`);
    for (const assetPath of assetPaths) {
      const res = await fetch(`${origin}${assetPath}`);
      assert.equal(res.status, 200, `${label}: asset ${assetPath}`);
      const mime = res.headers.get("content-type") ?? "";
      const body = await res.text();
      assert.ok(body.length > 100, `${label}: asset ${assetPath} too small`);
      if (assetPath.endsWith(".js")) {
        assert.match(mime, /javascript/, `${label}: js MIME for ${assetPath}`);
      } else if (assetPath.endsWith(".css")) {
        assert.match(mime, /text\/css/, `${label}: css MIME for ${assetPath}`);
      }
    }

    const statusRes = await fetch(`${origin}/api/v1/status`);
    assert.equal(statusRes.status, 200, label);
    const status = await statusRes.json();
    assert.equal(status.v, 1, label);
    assert.equal(status.data?.sidecar?.completeness, "known", label);
    assert.equal(status.data?.sidecar?.data?.layout, "current", label);
    assert.equal(status.data?.source?.data?.schemaGate, "passed", label);

    const postRes = await fetch(`${origin}/api/v1/status`, { method: "POST" });
    assert.equal(postRes.status, 405, label);
    assert.equal(postRes.headers.get("allow"), "GET", label);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolvePromise) => {
      child.once("exit", resolvePromise);
      setTimeout(resolvePromise, 5_000);
    });
  }
}

// Phase 1: checkout build.
{
  const work = mkdtempSync(join(tmpBase, "forms-smoke-"));
  try {
    const sidecarPath = join(work, "sidecar.db");
    const sourcePath = join(work, "opencode.db");
    createSource(sourcePath);
    const cli = join(root, "dist", "src", "cli", "main.js");
    assert.ok(existsSync(cli), "compiled CLI missing; run npm run build first");
    assert.ok(
      existsSync(join(root, "packages", "forms", "dist", "index.html")),
      "built forms client missing; run npm run build first",
    );
    await assertServes(cli, sidecarPath, sourcePath, "checkout");
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// Phase 2: installed tarball (the packaged-install smoke).
{
  const work = mkdtempSync(join(tmpBase, "forms-smoke-pkg-"));
  try {
    const packOut = runNpm(["pack", "--pack-destination", work], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    const tarballName = packOut.trim().split("\n").filter((l) => l.trim().endsWith(".tgz")).at(-1);
    assert.ok(tarballName !== undefined, "npm pack produced no tarball name");
    const tarball = join(work, tarballName.trim());
    const installDir = join(work, "install");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "package.json"), '{"private":true}\n', "utf8");
    runNpm([
      "install", "--ignore-scripts", "--omit=dev", "--no-audit", "--offline", tarball,
    ], { cwd: installDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const installedCli = join(installDir, "node_modules", "modeltally", "dist", "src", "cli", "main.js");
    assert.ok(existsSync(installedCli), "installed CLI entry missing from tarball");
    const files = readdirSync(join(installDir, "node_modules", "modeltally", "packages", "forms", "dist"));
    assert.ok(files.includes("index.html"), "installed package missing forms client");
    const sidecarPath = join(work, "sidecar.db");
    const sourcePath = join(work, "opencode.db");
    createSource(sourcePath);
    await assertServes(installedCli, sidecarPath, sourcePath, "tarball");
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

console.log("verify:forms ok (packaged CLI serve smoke)");
