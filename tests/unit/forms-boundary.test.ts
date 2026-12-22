import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";

import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { openFormsReadPort } from "../../packages/forms/src/read-facade.js";
import { makeTempDir } from "../helpers/temp.js";

/**
 * Reachable import graph from the forms package entry points,
 * following relative imports (.js specifiers map to .ts sources).
 * The read-only boundary is asserted on the graph itself, not
 * only via the eslint rule.
 */
function reachableFiles(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  const specRe = /(?:from\s+|import\s+)["'](\.[^"']+)["']/g;
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(specRe)) {
      const spec = m[1] as string;
      const base = resolve(join(dirname(file), spec));
      const candidates = [
        base,
        base.replace(/\.js$/, ".ts"),
        base.replace(/\.js$/, ".tsx"),
      ];
      for (const cand of candidates) {
        if (existsSync(cand)) { queue.push(cand); break; }
      }
    }
  }
  return [...seen];
}

describe("forms read-only boundary", () => {
  test("reachable import graph contains no CLI dispatch or recovery RPC", () => {
    const root = process.cwd();
    const formsSrc = join(root, "packages", "forms", "src");
    const entries = ["index.ts", "server.ts", "read-facade.ts", "f1.ts", "serve.ts"]
      .map((f) => join(formsSrc, f));
    const all = new Set<string>();
    for (const entry of entries) {
      for (const f of reachableFiles(entry)) all.add(f);
    }
    assert.ok(all.size > 5, "import graph traversal found too little");
    for (const file of all) {
      const normalized = file.split("\\").join("/");
      assert.equal(/\/src\/cli\//.test(normalized), false, `CLI import reachable: ${normalized}`);
      assert.equal(/observer-rpc|rpc-contract|credential-worker|quota-indicator/.test(normalized), false,
        `recovery RPC reachable: ${normalized}`);
      assert.equal(normalized.includes("packages/opencode-plugin"), false,
        `plugin package reachable: ${normalized}`);
    }
    const serverFiles = readdirSync(formsSrc).filter((f) => f.endsWith(".ts"));
    for (const f of serverFiles) {
      const text = readFileSync(join(formsSrc, f), "utf8");
      assert.equal(/from\s+["']node:https["']/.test(text), false, `${f} imports https`);
      assert.equal(/\bfetch\s*\(/.test(text), false, `${f} calls fetch`);
    }
  });

  test("facade runtime surface is read-only methods only", () => {
    // Temp/opencode root with shared makeTempDir cleanup (PR #42).
    mkdirSync(join(tmpdir(), "opencode"), { recursive: true });
    const root = makeTempDir("forms-boundary-");
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    opened.database.close();
    const port = openFormsReadPort({ sidecarPath, sourceConfigured: false });
    try {
      const keys = Object.keys(port).sort();
      assert.deepEqual(keys, [
        "close", "factDetail", "modelInputs", "overviewInputs", "planInputs",
        "reportInputs", "revisionDetail", "ruleInputs", "sidecarError",
        "sidecarSection", "sourceSection", "statusInputs", "tariffInputs",
        "transferCandidateInputs",
      ]);
      for (const key of keys) {
        assert.equal(/insert|save|delete|update|write|approve|trust|import|export|set[A-Z]/.test(key), false,
          `write-looking method on facade: ${key}`);
      }
      assert.equal("store" in port, false);
      assert.equal("database" in port, false);
      assert.equal("opened" in port, false);
    } finally {
      port.close();
    }
  });
});
