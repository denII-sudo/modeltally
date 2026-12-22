/* eslint-disable @typescript-eslint/no-explicit-any -- JSON envelope navigation in tests */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { describe, test } from "node:test";

import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import { validateViewEnvelope } from "../../packages/forms/src/envelope.js";
import { ERROR_CODES } from "../../packages/forms/src/contract.js";
import { openFormsReadPort } from "../../packages/forms/src/read-facade.js";
import { startFormsServer } from "../../packages/forms/src/server.js";
import { loadArtifacts } from "../../packages/forms/src/transfer.js";
import { writeFileSync } from "node:fs";
import {
  DEVICE, NOW, T0, getJson, seedMain, startForms, tmpRoot,
} from "../helpers/formsSeed.js";

const HOSTILE_FORBIDDEN = [
  "SECRET_RAW",
  "SECRET_SOURCE_URL",
  "SECRET_REASON",
  "SECRET_STATUS",
  "SECRET_SCOPE",
  "SECRET_VALUE",
  "SECRET_EVIDENCE_ID",
  "SECRET_ALIAS_TOKEN",
  "SECRET_ENTITY",
  "EVIL TABLE",
  "SECRET_CURSOR",
  "SECRET\\model-path",
  "sess-secret",
  "rawhash-secret",
  "evil-kind-SECRET",
];

function seedHostileSnapshot(sidecarPath: string): void {
  const snapshot: CatalogSnapshot = {
    id: "snap-hostile-001" as never,
    sourceKind: "zen",
    sourceUrl: "https://example.invalid/zen?token=SECRET_SOURCE_URL_HOSTILE",
    fetchedAtMs: NOW - 1000,
    lastSeenAtMs: NOW - 1000,
    contentHash: "hostile-hash",
    models: [
      {
        providerId: "opencode",
        modelId: "zen-model",
        // Path-like hostile alias: display filtering must drop it.
        aliases: ["/home/user/SECRET_ALIAS_TOKEN/file"],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: 0n as never, tierMinContextTokens: 0,
        }],
        timeMultipliers: [],
        privacy: { training: false, zdr: true },
      },
      {
        providerId: "opencode",
        modelId: "C:\\SECRET\\model-path",
        aliases: [],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: 0n as never, tierMinContextTokens: 0,
        }],
        timeMultipliers: [],
      },
    ],
  };
  const opened = openSidecar(sidecarPath, { create: true });
  try {
    opened.database.transaction((tx) => {
      opened.store.saveSnapshot(tx, snapshot);
    });
  } finally {
    opened.database.close();
  }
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

const SWEEP_PATHS = [
  "/api/v1/quota",
  "/api/v1/spend",
  "/api/v1/spend?section=fact&id=fact-a-paid0001",
  "/api/v1/spend?section=fact&id=missingfact1",
  "/api/v1/models",
  "/api/v1/models/opencode-go/model-a",
  "/api/v1/models/opencode/zen-model",
  "/api/v1/models/opencode/C%3A%5CSECRET%5Cmodel-path",
  "/api/v1/plan",
  "/api/v1/rules",
  "/api/v1/rules/rule-imported-0001",
  "/api/v1/rules/rule-unsupported1",
  "/api/v1/status",
  "/api/v1/status?section=observations",
  "/api/v1/status?section=catalog&id=missing-snap-0001",
  "/api/v1/transfer",
  "/api/v1/transfer?section=export",
  "/api/v1/transfer?section=import&id=notpicked1",
  "/api/v1/transfer?section=import&id=host-env",
  "/api/v1/transfer?section=report&id=host-rep",
  "/api/v1/models?page=garbage999",
  "/api/v1/rules?stored=bogus999&inEffect=maybe999",
];

describe("hardening: hostile redaction and envelope invariants", () => {
  test("no forbidden values or paths on any route; every envelope valid", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    seedHostileSnapshot(sidecarPath);
    // Hostile launch artifacts: secret-shaped entity/table/cursor values
    // must never be echoed into transfer DTOs.
    const sha256 = (text: string): string =>
      createHash("sha256").update(text).digest("hex");
    const hostilePayload = { SECRET_ENTITY: [{ x: 1 }] };
    const hostileEnv = {
      schemaVersion: 3, deviceId: DEVICE, cursor: "42", exportedAtMs: T0,
      payload: hostilePayload,
      payloadChecksum: sha256(JSON.stringify({
        schemaVersion: 3, deviceId: DEVICE, cursor: "42",
        exportedAtMs: T0, payload: hostilePayload,
      })),
    };
    const envPath = join(root, "hostile-env.json");
    writeFileSync(envPath, JSON.stringify(hostileEnv), "utf8");
    const repPath = join(root, "hostile-rep.json");
    writeFileSync(repPath, JSON.stringify({
      imported: { "EVIL TABLE SECRET": 3, msg_cost: 2 },
      sourceDeviceId: DEVICE,
      cursor: "/home/user/SECRET_CURSOR",
    }), "utf8");
    const artifacts = loadArtifacts([
      { id: "host-env", kind: "envelope", path: envPath },
      { id: "host-rep", kind: "report", path: repPath },
    ]);
    const readPort = openFormsReadPort({ sidecarPath, sourceConfigured: false });
    const started = await startFormsServer({
      readPort, port: 0, now: () => NOW, artifacts,
    });
    try {
      for (const path of SWEEP_PATHS) {
        const r = await getJson(started.origin, path);
        for (const forbidden of HOSTILE_FORBIDDEN) {
          assert.equal(r.body.includes(forbidden), false,
            `${path} leaked ${forbidden}`);
        }
        assert.equal(r.body.includes(root), false, `${path} leaked a filesystem path`);
        assert.equal(validateViewEnvelope(r.env), true, `${path} envelope invalid`);
      }
      // Hostile catalog entries are dropped, never listed.
      const list = await getJson(started.origin, "/api/v1/models");
      const models = list.env.data.items.data.map((m: any) => m.model);
      // Usage view: used models are listed, hostile and unused
      // catalog-only entries are not.
      assert.equal(models.includes("model-a"), true);
      assert.equal(models.includes("zen-model"), false);
      assert.ok(models.every((m: string) => !m.includes("SECRET")));

      // Copied commands use placeholders only (spend audit command).
      const fact = await getJson(started.origin, "/api/v1/spend?section=fact&id=fact-a-paid0001");
      const audit = fact.env.data.detail.data.auditCommand as string;
      assert.ok(audit.includes("--sidecar <sidecar>"));
      assert.equal(audit.includes(root), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("GET-only on every resource family; HEAD included in 405 with Allow: GET", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const resources = [
        "/api/v1/quota", "/api/v1/spend", "/api/v1/models",
        "/api/v1/models/opencode-go/model-a", "/api/v1/plan",
        "/api/v1/rules", "/api/v1/rules/rule-imported-0001",
        "/api/v1/status", "/api/v1/status?section=counts",
        "/api/v1/transfer", "/api/v1/transfer?section=import&id=x1",
        "/",
      ];
      for (const path of resources) {
        for (const method of ["POST", "PUT", "DELETE", "HEAD", "PATCH"]) {
          const r = await rawRequest(started.port, { method, path });
          assert.equal(r.status, 405, `${method} ${path}`);
          assert.equal(r.headers["allow"], "GET", `${method} ${path}`);
        }
      }
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("transport: foreign Host/Origin rejected, no CORS, no-store, framing denied", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      for (const path of ["/api/v1/transfer", "/api/v1/models", "/api/v1/status"]) {
        const res = await fetch(`${started.origin}${path}`, {
          headers: { Origin: "http://evil.example" },
        });
        assert.equal(res.status, 403, path);
        await res.text();
      }
      const foreignHost = await rawRequest(started.port, {
        path: "/api/v1/transfer",
        headers: { host: "evil.example:1234" },
      });
      assert.equal(foreignHost.status, 403);

      const ok = await fetch(`${started.origin}/api/v1/transfer`);
      assert.equal(ok.status, 200);
      assert.match(ok.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(ok.headers.get("x-frame-options"), "DENY");
      assert.equal(ok.headers.get("access-control-allow-origin"), null);
      await ok.text();
    } finally {
      await started.close();
      readPort.close();
    }
  });
});

describe("hardening: client static accessibility surface", () => {
  const clientSource = readFileSync(
    join(process.cwd(), "packages/forms/client/src/main.tsx"), "utf8",
  );

  test("one h1, landmarks, breadcrumb nav, focus management, no modal traps", () => {
    assert.equal((clientSource.match(/<h1[\s>]/g) ?? []).length, 1);
    assert.ok(clientSource.includes('aria-label="Основная"'));
    assert.ok(clientSource.includes("<main"));
    assert.ok(clientSource.includes('aria-label="Breadcrumb"'));
    // forms v2: focus moves to the h1 on route change.
    assert.ok(clientSource.includes("headingEl?.focus"));
    assert.equal(clientSource.includes('role="dialog"'), false);
    assert.equal(clientSource.includes("innerHTML"), false);
  });

  test("ERROR_TEXT covers every contract ERROR_CODE; generic fallback remains", () => {
    const block = /const ERROR_TEXT[^}]*\};/s.exec(clientSource)?.[0] ?? "";
    assert.ok(block !== "", "ERROR_TEXT block not found");
    const keys = [...block.matchAll(/^\s{2}([a-z_]+):/gm)].map((m) => m[1]);
    for (const code of ERROR_CODES) {
      assert.ok(keys.includes(code), `ERROR_TEXT missing ${code}`);
    }
    // Artifact codes must stay distinguishable (mismatch != missing).
    assert.ok(block.includes("artifact_checksum_mismatch"));
    assert.notEqual(
      /artifact_checksum_mismatch: "([^"]+)"/.exec(block)?.[1],
      /artifact_missing: "([^"]+)"/.exec(block)?.[1],
    );
    assert.ok(clientSource.includes('?? "Unavailable."'));
  });

  test("server invalid_selector renders only the generic invalid-filter state", () => {
    // RouteView short-circuits invalid_selector envelopes before any
    // route view (and its hash-prefilled filter forms) can render
    // the unapproved values.
    assert.ok(clientSource.includes('env.error?.code === "invalid_selector"'));
    assert.ok(clientSource.includes("Invalid link or filters"));
  });

  test("plan episode links carry provider and skip future episodes; report fallback distinguishes empty", () => {
    assert.ok(clientSource.includes("provider: e.provider"));
    assert.ok(clientSource.includes("e.fromMs <= (props.env.generatedAtMs ?? e.fromMs)"));
    assert.ok(clientSource.includes("Supplied report carries no usable fields."));
    assert.ok(clientSource.includes('props.env.error.code.startsWith("artifact_")'));
  });

  // Regression (live-browser blocker): RouteView must not evaluate
  // its envelope content eagerly (IIFE child captured the loading
  // state forever). Content must go through keyed Match/Switch,
  // and TimeText formatting must avoid the V8 Invalid-option throw.
  test("RouteView uses keyed Match (no eager IIFE child); TimeText avoids combined Intl styles", () => {
    assert.equal(clientSource.includes("{(() => {"), false);
    assert.ok(clientSource.includes("<Match when={envelope()} keyed>"));
    // TimeText now renders the short form directly (no combined-style
    // Intl call at all); the full ISO stays in the title attribute.
    assert.ok(clientSource.includes("formatTimeShort"));
    assert.equal(clientSource.includes('timeZoneName: "short",\n  });'), false);
  });

  test("status conveyed as text badges; unknown codes fall back to a generic message", () => {
    assert.ok(clientSource.includes('class="badge"'));
    assert.ok(clientSource.includes("completeness"));
    assert.ok(clientSource.includes('?? "Unavailable."'));
    // Cross-form links go through buildHash with fixed params.
    for (const target of [
      'buildHash(["status"], { section: "observations" })',
      // forms v2 primary screen links to status itself; the catalog
      // section is reached from the status page, not the quota tiles.
      'buildHash(["status"])',
      'buildHash(["transfer"])',
      'buildHash(["transfer"], {',
    ]) {
      assert.ok(clientSource.includes(target), `missing validated link builder: ${target}`);
    }
  });

  test("forms v2: quota is the overview, human-first, no raw scaled formatter", () => {
    // The default route renders the overview (tiles, bar, cards).
    assert.ok(clientSource.includes('props.route.name === "quota"'));
    assert.ok(clientSource.includes("<OverviewView env="));
    // One formatter module; no six-decimal scaled percent display.
    assert.ok(clientSource.includes('from "./format.js"'));
    assert.equal(clientSource.includes("function formatScaledPercent"), false);
    // Remaining is always an upper bound of an observation.
    assert.ok(clientSource.includes("Осталось не более"));
    // Partial data gets a distinct hatch and a notice, never a total.
    assert.ok(clientSource.includes("ov-seg-unknown"));
    assert.ok(clientSource.includes("Часть расходов не оценена"));
    // Raw values live in drill-down details.
    assert.ok(clientSource.includes('<summary>Точное значение</summary>'));
    assert.ok(clientSource.includes("Показать происхождение"));
    // Window presets on the spend filters.
    for (const preset of ["5 часов", "Неделя", "Месяц"]) {
      assert.ok(clientSource.includes(`>${preset}</button>`), `missing preset ${preset}`);
    }
    // Russian chrome for the navigation and headings.
    assert.ok(clientSource.includes('label: "Квота"'));
    assert.ok(clientSource.includes('label: "Расходы"'));
  });
});
