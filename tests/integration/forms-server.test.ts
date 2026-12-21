import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";

import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { openFormsReadPort, classifySidecarOpenError } from "../../packages/forms/src/read-facade.js";
import { startFormsServer, type StartedFormsServer } from "../../packages/forms/src/server.js";
import { createSourceDb, insertSession } from "../helpers/sourceDb.js";
import { makeTempDir } from "../helpers/temp.js";

const NOW = Date.UTC(2026, 0, 15, 12);

function tmpRoot(): string {
  // Temp/opencode root with shared makeTempDir cleanup (PR #42).
  mkdirSync(join(tmpdir(), "opencode"), { recursive: true });
  return makeTempDir("forms-");
}

function makeSidecar(path: string): void {
  const opened = openSidecar(path, { create: true });
  opened.database.close();
}

function makeSource(path: string): void {
  const db = createSourceDb(path);
  insertSession(db, "sess-1", NOW - 1000);
  db.close();
}

function fileDigest(path: string): { hash: string; mtimeMs: number; size: number } {
  const buf = readFileSync(path);
  return {
    hash: createHash("sha256").update(buf).digest("hex"),
    mtimeMs: statSync(path).mtimeMs,
    size: buf.length,
  };
}

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function rawRequest(port: number, opts: {
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<RawResponse> {
  return new Promise((resolvePromise, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      method: opts.method ?? "GET",
      path: opts.path,
      headers: opts.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolvePromise({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function startWith(
  sidecarPath: string,
  sourcePath: string | undefined,
  sourceConfigured: boolean,
): Promise<{ started: StartedFormsServer; readPort: ReturnType<typeof openFormsReadPort> }> {
  const readPort = openFormsReadPort({
    sidecarPath,
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    sourceConfigured,
  });
  const started = await startFormsServer({ readPort, port: 0, now: () => NOW });
  return { started, readPort };
}

async function stop(started: StartedFormsServer, readPort: ReturnType<typeof openFormsReadPort>): Promise<void> {
  await started.close();
  readPort.close();
}

describe("raw path grammar before normalization (Sol minor)", () => {
  test("empty/dot segments in the raw path are 404, never normalized away", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      const port = started.port;
      for (const path of [
        "/api/v1//spend",
        "/api/v1/models/../spend",
        "/api/v1/./spend",
        "/api/v1/models/%2e%2e/spend",
        "/api/v1\\spend",
      ]) {
        const res = await rawRequest(port, { path });
        assert.equal(res.status, 404, path);
      }
      const ok = await rawRequest(port, { path: "/api/v1/spend" });
      assert.equal(ok.status, 200);
    } finally {
      await stop(started, readPort);
    }
  });
});

describe("forms server shell and status", () => {
  test("serves shell and status source/sidecar sections; no-store, framing denied, no CORS", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      const shell = await fetch(`${started.origin}/`);
      assert.equal(shell.status, 200);
      assert.match(shell.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(shell.headers.get("access-control-allow-origin"), null);
      assert.equal(shell.headers.get("x-frame-options"), "DENY");
      assert.match(shell.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      const html = await shell.text();
      assert.ok(html.includes('id="root"'));

      const res = await fetch(`${started.origin}/api/v1/status`);
      assert.equal(res.status, 200);
      const env = await res.json() as {
        completeness: string;
        data: {
          source: { completeness: string; data?: { schemaGate?: string; sourceLabel?: string } };
          sidecar: { completeness: string; data?: { layout?: string; integrityCheck?: string } };
        };
      };
      // F5 summary now carries all ten sections: on a fresh empty
      // sidecar, ingest/retention have no recorded data, so the
      // honest outer state is partial (source/sidecar stay known).
      assert.equal(env.completeness, "partial");
      assert.equal(env.data.source.data?.schemaGate, "passed");
      assert.equal(env.data.source.data?.sourceLabel?.includes(root), false);
      assert.equal(env.data.sidecar.data?.layout, "current");
      assert.equal(env.data.sidecar.data?.integrityCheck, "not_checked");

      const one = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const oneEnv = await one.json() as { data: { section: string; result: { completeness: string } } };
      assert.equal(oneEnv.data.section, "sidecar");
      assert.equal(oneEnv.data.result.completeness, "known");

      // Implemented resources answer honestly; unknown routes fail
      // (never fake empty success). Transfer (F6) is served: on an
      // empty sidecar its summary is a known empty artifact list.
      const transferRes = await fetch(`${started.origin}/api/v1/transfer`);
      assert.equal(transferRes.status, 200);
      for (const path of ["/api/v1/nope"]) {
        const r = await fetch(`${started.origin}${path}`);
        assert.equal(r.status, 404, path);
        const e = await r.json() as { completeness: string; error?: { code?: string } };
        assert.equal(e.completeness, "unknown", path);
        assert.equal(e.error?.code, "not_found", path);
      }
      // Empty sidecar: models/plan/rules are known empty selections.
      for (const path of ["/api/v1/models", "/api/v1/plan", "/api/v1/rules"]) {
        const r = await fetch(`${started.origin}${path}`);
        assert.equal(r.status, 200, path);
      }
      // F5 identity section is served (uninitialized on a fresh sidecar).
      const ident = await fetch(`${started.origin}/api/v1/status?section=identity`);
      assert.equal(ident.status, 200);
      const identEnv = await ident.json() as { data: { result: { data?: { installationInitialized?: boolean } } } };
      assert.equal(identEnv.data.result.data?.installationInitialized, false);
    } finally {
      await stop(started, readPort);
    }
  });

  test("only GET is routed: POST/PUT/DELETE/HEAD get 405 with Allow", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      for (const method of ["POST", "PUT", "DELETE", "HEAD", "PATCH", "OPTIONS"]) {
        const r = await rawRequest(started.port, { method, path: "/api/v1/status" });
        assert.equal(r.status, 405, method);
        assert.equal(r.headers["allow"], "GET", method);
      }
      const head = await rawRequest(started.port, { method: "HEAD", path: "/" });
      assert.equal(head.status, 405);
    } finally {
      await stop(started, readPort);
    }
  });

  test("foreign Host and Origin are rejected; no CORS headers; selector errors do not echo values", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      const badHost = await rawRequest(started.port, {
        path: "/api/v1/status",
        headers: { host: "evil.example:1234" },
      });
      assert.equal(badHost.status, 403);
      assert.equal(badHost.headers["access-control-allow-origin"], undefined);
      assert.equal(badHost.body.includes("evil.example"), false);

      const badOrigin = await rawRequest(started.port, {
        path: "/api/v1/status",
        headers: { origin: "https://evil.example" },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.body.includes("evil.example"), false);

      const badSelector = await rawRequest(started.port, {
        path: "/api/v1/status?section=%3Cscript%3E",
      });
      assert.equal(badSelector.status, 400);
      assert.equal(badSelector.body.includes("<script>"), false);
      const env = JSON.parse(badSelector.body) as { error?: { code?: string; params?: { field?: string } } };
      assert.equal(env.error?.code, "invalid_selector");
      assert.equal(env.error?.params?.field, "section");

      const repeated = await rawRequest(started.port, {
        path: "/api/v1/status?section=source&section=sidecar",
      });
      assert.equal(repeated.status, 400);
    } finally {
      await stop(started, readPort);
    }
  });
});

describe("forms diagnostic mode", () => {
  test("missing sidecar: shell+status served, sidecar unknown sidecar_missing, no path, nothing created", async () => {
    const root = tmpRoot();
    const missingDir = join(root, "no-such-dir");
    const sidecarPath = join(missingDir, "sidecar.db");
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      const shell = await fetch(`${started.origin}/`);
      assert.equal(shell.status, 200);
      const res = await fetch(`${started.origin}/api/v1/status`);
      assert.equal(res.status, 200);
      const bodyText = await res.text();
      assert.equal(bodyText.includes(missingDir), false);
      assert.equal(bodyText.includes("sidecar.db"), false);
      const env = JSON.parse(bodyText) as {
        completeness: string;
        data?: { source: { completeness: string }; sidecar: { completeness: string; error?: { code?: string } } };
      };
      // No source configured + sidecar missing: outer unknown without data.
      assert.equal(env.completeness, "unknown");
      const sectionRes = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const sectionEnv = await sectionRes.json() as {
        completeness: string;
        error?: { code?: string };
      };
      assert.equal(sectionEnv.completeness, "unknown");
      assert.equal(sectionEnv.error?.code, "sidecar_missing");
      assert.equal(existsSync(missingDir), false);
    } finally {
      await stop(started, readPort);
    }
  });

  test("unsupported layout: sidecar unknown unsupported_layout, no migration UI text", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const db = new DatabaseSync(sidecarPath);
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO meta(key, value) VALUES ('layout', 'old-layout')").run();
    db.close();
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      const res = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const env = await res.json() as { error?: { code?: string } };
      assert.equal(env.error?.code, "unsupported_layout");
    } finally {
      await stop(started, readPort);
    }
  });

  test("missing source keeps sidecar readable; source section unknown source_missing; file not created", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "absent", "opencode.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      const res = await fetch(`${started.origin}/api/v1/status`);
      const env = await res.json() as {
        completeness: string;
        data: {
          source: { completeness: string; error?: { code?: string } };
          sidecar: { completeness: string };
        };
      };
      assert.equal(env.completeness, "partial");
      assert.equal(env.data.source.completeness, "unknown");
      assert.equal(env.data.source.error?.code, "source_missing");
      assert.equal(env.data.sidecar.completeness, "known");
      assert.equal(existsSync(join(root, "absent")), false);
    } finally {
      await stop(started, readPort);
    }
  });

  test("schema-gate failure: source unknown schema_gate_failed, sidecar readable", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "broken.db");
    makeSidecar(sidecarPath);
    const db = new DatabaseSync(sourcePath);
    db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY)");
    db.close();
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      const res = await fetch(`${started.origin}/api/v1/status?section=source`);
      const env = await res.json() as { error?: { code?: string } };
      assert.equal(env.error?.code, "schema_gate_failed");
    } finally {
      await stop(started, readPort);
    }
  });

  test("busy/locked classification maps to sidecar_busy (unit)", () => {
    assert.equal(classifySidecarOpenError(new Error("database is locked"), true), "sidecar_busy");
    assert.equal(classifySidecarOpenError(new Error("SQLITE_BUSY"), true), "sidecar_busy");
    assert.equal(classifySidecarOpenError(new Error("unable to open"), false), "sidecar_missing");
    assert.equal(classifySidecarOpenError(new Error("sidecar: unsupported layout x"), true), "unsupported_layout");
  });
});

describe("forms no-write guarantee", () => {
  test("reads do not change sidecar/source bytes, mtime or directory entries", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    // Baseline entries are captured after fixture creation, which
    // may itself leave WAL side files next to the databases.
    // Real WAL fixtures (production journal_mode = WAL), never
    // switched to DELETE: a read-only WAL open may create or leave
    // -shm/-wal recovery files at the SQLite layer. That is not a
    // data write — the .db bytes/mtime must not change, -wal must
    // carry no written frames, and no other new files may appear.
    const beforeEntries = readdirSync(root).sort();
    const beforeSidecar = fileDigest(sidecarPath);
    const beforeSource = fileDigest(sourcePath);
    const { started, readPort } = await startWith(sidecarPath, sourcePath, true);
    try {
      // Every route/resource/selector family (Part 3-4 included),
      // valid and invalid combinations, must stay read-only.
      for (const path of [
        "/", "/api/v1/status",
        "/api/v1/status?section=source", "/api/v1/status?section=sidecar",
        "/api/v1/status?section=identity", "/api/v1/status?section=catalog",
        "/api/v1/status?section=ingest", "/api/v1/status?section=observations",
        "/api/v1/status?section=retention", "/api/v1/status?section=launches",
        "/api/v1/status?section=generations", "/api/v1/status?section=counts",
        "/api/v1/status?section=catalog&id=missing-snap-0001",
        "/api/v1/status?section=bogus", "/api/v1/status?section=source&section=source",
        "/api/v1/quota", "/api/v1/spend",
        "/api/v1/models", "/api/v1/models?provider=opencode-go",
        "/api/v1/models?page=garbage123",
        "/api/v1/models/opencode-go/model-a",
        "/api/v1/models/opencode-go/model-a?asOf=2026-01-01T00%3A00%3A00Z&variant=high&taskClass=code&device=missingdevice1",
        "/api/v1/models/opencode-go/model-a?asOf=garbage999",
        "/api/v1/models/opencode-go/model-a?device=bad%20device",
        "/api/v1/plan",
        "/api/v1/plan?asOf=2026-01-01T00%3A00%3A00Z&provider=opencode-go&tier=go",
        "/api/v1/plan?asOf=garbage999", "/api/v1/plan?bogus=1",
        "/api/v1/rules",
        "/api/v1/rules?stored=active&inEffect=true&superseded=false&conflict=false&category=multiplier&provider=opencode-go&model=model-a",
        "/api/v1/rules?stored=bogus999", "/api/v1/rules?inEffect=maybe999",
        "/api/v1/rules?page=garbage123",
        "/api/v1/rules/missing0000000000000001", "/api/v1/rules/bad%20id999",
        "/api/v1/transfer",
        "/api/v1/nope", "/missing-static.txt",
      ]) {
        await (await fetch(`${started.origin}${path}`)).text();
      }
      await rawRequest(started.port, { method: "POST", path: "/api/v1/status" });
    } finally {
      await stop(started, readPort);
    }
    assert.deepEqual(fileDigest(sidecarPath), beforeSidecar);
    assert.deepEqual(fileDigest(sourcePath), beforeSource);
    const afterEntries = readdirSync(root).sort();
    const allowedNew = new Set([
      "sidecar.db-shm", "sidecar.db-wal", "opencode.db-shm", "opencode.db-wal",
    ]);
    for (const entry of afterEntries) {
      if (!beforeEntries.includes(entry)) {
        assert.ok(allowedNew.has(entry), `unexpected new file: ${entry}`);
      }
      assert.equal(entry.endsWith(".journal"), false, `journal file created: ${entry}`);
    }
    for (const wal of [join(root, "sidecar.db-wal"), join(root, "opencode.db-wal")]) {
      if (existsSync(wal)) assert.equal(statSync(wal).size, 0, `${wal} carries written frames`);
    }
  });

  test("missing sidecar parent directory is never created by reads", async () => {
    const root = tmpRoot();
    const dir = join(root, "deep", "deeper");
    const sidecarPath = join(dir, "sidecar.db");
    writeFileSync(join(root, "marker.txt"), "x");
    const { started, readPort } = await startWith(sidecarPath, join(dir, "opencode.db"), true);
    try {
      await (await fetch(`${started.origin}/api/v1/status`)).text();
      await (await fetch(`${started.origin}/`)).text();
    } finally {
      await stop(started, readPort);
    }
    assert.equal(existsSync(dir), false);
  });
});

describe("forms transport details", () => {
  test("bracketed IPv6 Host is parsed; unbracketed multi-colon Host is rejected", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    try {
      const bracketed = await rawRequest(started.port, {
        path: "/api/v1/status",
        headers: { host: `[::1]:${started.port}` },
      });
      assert.equal(bracketed.status, 200);
      const unbracketed = await rawRequest(started.port, {
        path: "/api/v1/status",
        headers: { host: `::1:${started.port}` },
      });
      assert.equal(unbracketed.status, 403);
    } finally {
      await stop(started, readPort);
    }
  });

  test("busy sidecar under an exclusive lock is diagnosed sidecar_busy (no retry after release)", { timeout: 60_000 }, async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    makeSidecar(sidecarPath);
    const locker = new DatabaseSync(sidecarPath);
    locker.exec("PRAGMA locking_mode = EXCLUSIVE");
    locker.exec("BEGIN EXCLUSIVE");
    locker.exec("UPDATE meta SET value = value WHERE key = 'layout'");
    let started: StartedFormsServer | undefined;
    let readPort: ReturnType<typeof openFormsReadPort> | undefined;
    try {
      const opened = await startWith(sidecarPath, undefined, false);
      started = opened.started;
      readPort = opened.readPort;
      const res = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const env = await res.json() as { error?: { code?: string } };
      assert.equal(env.error?.code, "sidecar_busy");
      // Releasing the lock does not heal the running process: there
      // is no automatic retry loop; the operator restarts (§2.2).
      locker.exec("ROLLBACK");
      locker.close();
      const after = await fetch(`${started.origin}/api/v1/status?section=sidecar`);
      const afterEnv = await after.json() as { error?: { code?: string } };
      assert.equal(afterEnv.error?.code, "sidecar_busy");
    } finally {
      try { locker.exec("ROLLBACK"); } catch { /* already rolled back */ }
      try { locker.close(); } catch { /* already closed */ }
      if (started !== undefined && readPort !== undefined) await stop(started, readPort);
    }
  });

  test("no outbound connect/fetch beyond the loopback test client itself", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    makeSidecar(sidecarPath);
    const { started, readPort } = await startWith(sidecarPath, undefined, false);
    const connects: string[] = [];
    const fetchUrls: string[] = [];
    const socketProto = Socket.prototype as unknown as Record<string, unknown>;
    const originalConnect = socketProto["connect"];
    const originalFetch = globalThis.fetch;
    socketProto["connect"] = function (this: Socket, ...args: unknown[]) {
      // undici passes an options object with non-enumerable fields;
      // the established socket's remote address is the observable.
      this.once("connect", () => {
        connects.push(`${this.remoteAddress}:${this.remotePort}`);
      });
      return (originalConnect as (...a: unknown[]) => unknown).apply(this, args);
    };
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const first = args[0] as unknown;
      fetchUrls.push(first instanceof Request ? first.url : String(first));
      return originalFetch(...args);
    }) as typeof fetch;
    const outboundPaths = [
      "/", "/api/v1/status",
      ...["source", "sidecar", "identity", "catalog", "ingest", "observations",
        "retention", "launches", "generations", "counts"]
        .map((s) => `/api/v1/status?section=${s}`),
      "/api/v1/status?section=catalog&id=missing-snap-0001",
      "/api/v1/quota", "/api/v1/spend",
      "/api/v1/spend?section=fact&id=missingfact1",
      "/api/v1/models", "/api/v1/models?provider=opencode-go",
      "/api/v1/models?page=garbage123",
      "/api/v1/models/opencode-go/model-a?asOf=2026-01-01T00%3A00%3A00Z&variant=high&taskClass=code&device=missingdevice1",
      "/api/v1/models/opencode-go/model-a?asOf=garbage999",
      "/api/v1/plan?asOf=2026-01-01T00%3A00%3A00Z&provider=opencode-go&tier=go",
      "/api/v1/plan?asOf=garbage999",
      "/api/v1/rules?stored=active&inEffect=true&page=garbage123",
      "/api/v1/rules?superseded=maybe999",
      "/api/v1/rules/missing0000000000000001",
      "/api/v1/transfer",
      "/api/v1/status?section=nope", "/api/v1/nope", "/missing.txt",
    ];
    try {
      for (const path of outboundPaths) {
        await (await fetch(`${started.origin}${path}`)).text();
      }
      await rawRequest(started.port, { method: "POST", path: "/api/v1/status" });
    } finally {
      socketProto["connect"] = originalConnect;
      globalThis.fetch = originalFetch;
    }
    try {
      // Instrumentation must actually have fired for the test client,
      // once per issued request above (no silent short-circuit).
      assert.ok(connects.length > 0, "socket instrumentation did not fire");
      assert.equal(fetchUrls.length, outboundPaths.length,
        "fetch instrumentation must observe every issued request");
      for (const path of outboundPaths) {
        assert.ok(fetchUrls.some((u) => u === `${started.origin}${path}`),
          `request not observed by instrumentation: ${path}`);
      }
      for (const url of fetchUrls) {
        assert.ok(url.startsWith(started.origin), `fetch escaped the test origin: ${url.slice(0, 60)}`);
      }
      for (const entry of connects) {
        // Every observed outbound TCP target must be this loopback server.
        assert.equal(entry, `127.0.0.1:${started.port}`,
          `unexpected outbound connect target: ${entry.slice(0, 120)}`);
      }
    } finally {
      await stop(started, readPort);
      // The test's own fetch client pooled keep-alive sockets to
      // the (now closed) server; close its dispatcher so the test
      // process can exit. This tears down the client pool only.
      const dispatcher = (globalThis as unknown as Record<symbol, unknown>)[
        Symbol.for("undici.globalDispatcher.1")] as { close(): Promise<void> } | undefined;
      if (dispatcher !== undefined) await dispatcher.close().catch(() => undefined);
    }
  });
});

describe("forms CLI group rejects before opening any database (blocker)", () => {
  const cliPath = join(process.cwd(), "dist", "src", "cli", "main.js");
  const runCli = (args: string[]) => spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8", timeout: 30_000,
  });

  test("missing subcommand creates nothing", () => {
    const root = tmpRoot();
    const missingDir = join(root, "nope", "deeper");
    const r = runCli([
      "forms", "--sidecar", join(missingDir, "sidecar.db"), "--db", join(missingDir, "opencode.db"),
    ]);
    assert.equal(r.status, 1);
    assert.equal(existsSync(missingDir), false);
  });

  test("invalid launch flags are rejected before any server starts", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    const before = fileDigest(sidecarPath);
    for (const extra of [
      ["--port"],
      ["--port=0x0"],
      ["--port", "99999"],
      ["--bogus-flag=1"],
      ["--sidecar"],
    ]) {
      const r = runCli([
        "forms", "serve", "--sidecar", sidecarPath, "--db", sourcePath, ...extra,
      ]);
      assert.equal(r.status, 1, extra.join(" "));
      assert.deepEqual(fileDigest(sidecarPath), before, extra.join(" "));
    }
  });

  test("duplicate singleton flags, out-of-range port first wins, extra positionals rejected (Sol major 1)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    const before = fileDigest(sidecarPath);
    const base = ["forms", "serve", "--sidecar", sidecarPath, "--db", sourcePath];
    // Duplicate singleton (second --port=0 must not rescue the first).
    let r = runCli([...base, "--port=65536", "--port=0"]);
    assert.equal(r.status, 1);
    assert.match(`${r.stdout}${r.stderr}`, /--port/);
    r = runCli([...base, "--port=1", "--port=2"]);
    assert.equal(r.status, 1);
    assert.match(`${r.stdout}${r.stderr}`, /duplicate/);
    // Extra positionals in any order are rejected up front.
    r = runCli(["forms", "serve", "extra", "--sidecar", sidecarPath, "--db", sourcePath]);
    assert.equal(r.status, 1);
    r = runCli(["serve", "forms", "--sidecar", sidecarPath, "--db", sourcePath]);
    assert.equal(r.status, 1);
    // Port range is validated BEFORE config loading: an invalid
    // port with a missing config reports the port, not the config.
    r = runCli([...base, "--config", join(root, "missing.jsonc"), "--port=99999"]);
    assert.equal(r.status, 1);
    assert.match(`${r.stdout}${r.stderr}`, /--port/);
    assert.deepEqual(fileDigest(sidecarPath), before);
  });

  test("empty separate values rejected; artifact selections parsed before config (Sol major 1)", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    const before = fileDigest(sidecarPath);
    // --db "" (separate empty) is rejected just like --db=.
    let r = runCli([
      "forms", "serve", "--sidecar", sidecarPath, "--db", "", "--port=0",
    ]);
    assert.equal(r.status, 1);
    assert.match(`${r.stdout}${r.stderr}`, /requires a value/);
    r = runCli([
      "forms", "serve", "--sidecar", sidecarPath, "--db=", "--port=0",
    ]);
    assert.equal(r.status, 1);
    // Bad --transfer with a missing config: artifact error first.
    r = runCli([
      "forms", "serve", "--sidecar", sidecarPath, "--db", sourcePath,
      "--config", join(root, "missing.jsonc"), "--transfer", "invalid",
    ]);
    assert.equal(r.status, 1);
    assert.match(`${r.stdout}${r.stderr}`, /artifact selection/);
    assert.deepEqual(fileDigest(sidecarPath), before);
  });

  test("typo'd and unknown commands create nothing (Sol major 9)", () => {
    const root = tmpRoot();
    const missingDir = join(root, "nope", "deeper");
    const sidecarPath = join(missingDir, "sidecar.db");
    const sourcePath = join(missingDir, "opencode.db");
    let r = runCli([
      "form", "serve", "--sidecar", sidecarPath, "--db", sourcePath,
    ]);
    assert.equal(r.status, 1);
    assert.equal(existsSync(missingDir), false);
    r = runCli([
      "boguscmd", "--sidecar", sidecarPath, "--db", sourcePath,
    ]);
    assert.equal(r.status, 1);
    assert.equal(existsSync(missingDir), false);
  });

  test("typo subcommand creates nothing and leaves an existing WAL sidecar untouched", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const sourcePath = join(root, "opencode.db");
    makeSidecar(sidecarPath);
    makeSource(sourcePath);
    const before = fileDigest(sidecarPath);
    const beforeSource = fileDigest(sourcePath);
    const r = runCli([
      "forms", "serbe", "--sidecar", sidecarPath, "--db", sourcePath,
    ]);
    assert.equal(r.status, 1);
    assert.deepEqual(fileDigest(sidecarPath), before);
    assert.deepEqual(fileDigest(sourcePath), beforeSource);
  });
});
