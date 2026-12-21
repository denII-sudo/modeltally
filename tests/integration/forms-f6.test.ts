/* eslint-disable @typescript-eslint/no-explicit-any -- JSON envelope navigation in tests */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { openFormsReadPort } from "../../packages/forms/src/read-facade.js";
import { startFormsServer, type StartedFormsServer } from "../../packages/forms/src/server.js";
import {
  collectArtifactSelections, loadArtifacts, parseArtifactFlagValue,
  validateArtifactSelections, validateReportText,
  type LoadedArtifact,
} from "../../packages/forms/src/transfer.js";
import { buildExportEnvelope } from "../../src/core/export.js";
import {
  DEVICE, NOW, T0, getJson, seedMain, startForms, tmpRoot, assertNoSecrets,
} from "../helpers/formsSeed.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

function envelopeObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    schemaVersion: 3,
    deviceId: DEVICE,
    cursor: "42",
    exportedAtMs: T0,
    payload: { msg_cost: [{ a: 1 }, { b: 2 }], plan: [] },
  };
  const merged: Record<string, unknown> = { ...base, ...overrides };
  const checksum = (merged["payloadChecksum"] as string | undefined) ??
    sha256(JSON.stringify({
      schemaVersion: merged["schemaVersion"],
      deviceId: merged["deviceId"],
      cursor: merged["cursor"],
      exportedAtMs: merged["exportedAtMs"],
      payload: merged["payload"],
    }));
  return { ...merged, payloadChecksum: checksum };
}

async function startWithArtifacts(
  sidecarPath: string,
  artifacts: readonly LoadedArtifact[],
): Promise<{ started: StartedFormsServer; readPort: ReturnType<typeof openFormsReadPort> }> {
  const readPort = openFormsReadPort({ sidecarPath, sourceConfigured: false });
  const started = await startFormsServer({
    readPort, port: 0, now: () => NOW, artifacts,
  });
  return { started, readPort };
}

function writeArtifact(root: string, name: string, body: string): string {
  const path = join(root, name);
  writeFileSync(path, body, "utf8");
  return path;
}

describe("F6 transfer preview and report", () => {
  test("valid v3 and v2 envelopes preview known with counts and a generic import command", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const v3Path = writeArtifact(root, "secret-name-v3.json", JSON.stringify(envelopeObject()));
    const v2 = envelopeObject({ schemaVersion: 2 });
    const v2Path = writeArtifact(root, "secret-name-v2.json", JSON.stringify(v2));
    const artifacts = loadArtifacts([
      { id: "env-v3", kind: "envelope", path: v3Path },
      { id: "env-v2", kind: "envelope", path: v2Path },
    ]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const preview = await getJson(started.origin, "/api/v1/transfer?section=import&id=env-v3");
      assert.equal(preview.status, 200);
      assertNoSecrets(preview.body);
      assert.equal(preview.body.includes("secret-name-v3"), false);
      assert.equal(preview.body.includes(root), false);
      const view = preview.env.data.result.data;
      assert.equal(view.schemaVersion, 3);
      assert.equal(view.exportedAtMs, T0);
      assert.equal(view.sourceDeviceId, DEVICE);
      assert.equal(view.cursor, "42");
      assert.deepEqual(view.counts, [
        { entity: "msg_cost", count: "2" },
        { entity: "plan", count: "0" },
      ]);
      assert.ok(view.importCommand.includes("--file <file>"));
      assert.ok(view.importCommand.includes("--sidecar <sidecar>"));
      assert.equal(view.importCommand.includes("secret-name"), false);

      const preview2 = await getJson(started.origin, "/api/v1/transfer?section=import&id=env-v2");
      assert.equal(preview2.env.data.result.data.schemaVersion, 2);

      const summary = await getJson(started.origin, "/api/v1/transfer");
      assert.equal(summary.status, 200);
      const listed = summary.env.data.artifacts.data;
      assert.equal(listed.length, 2);
      assert.equal(listed[0].label, "Transfer artifact");
      assert.equal(summary.body.includes("secret-name"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("fixed validation order: unsupported version first, then shape/timestamp, then checksum states", async () => {
    const root = tmpRoot();
    const cases: { name: string; body: string; code: string }[] = [
      {
        name: "version wins over bad checksum",
        body: JSON.stringify(envelopeObject({ schemaVersion: 9, payloadChecksum: "junk" })),
        code: "artifact_version_unsupported",
      },
      {
        name: "unsafe timestamp wins over checksum",
        body: JSON.stringify(envelopeObject({ exportedAtMs: -5, payloadChecksum: "junk" })),
        code: "artifact_unsafe_timestamp",
      },
      {
        name: "missing checksum",
        body: JSON.stringify({ ...envelopeObject(), payloadChecksum: undefined }),
        code: "artifact_checksum_missing",
      },
      {
        name: "malformed checksum",
        body: JSON.stringify(envelopeObject({ payloadChecksum: "XYZ-not-hex" })),
        code: "artifact_checksum_malformed",
      },
      {
        name: "checksum mismatch after payload tamper",
        body: JSON.stringify(envelopeObject({
          payload: { msg_cost: [{ tampered: true }] },
          payloadChecksum: sha256(JSON.stringify({
            schemaVersion: 3, deviceId: DEVICE, cursor: "42",
            exportedAtMs: T0, payload: { msg_cost: [{ a: 1 }] },
          })),
        })),
        code: "artifact_checksum_mismatch",
      },
      {
        name: "not JSON",
        body: "{not json SECRET_RAW",
        code: "artifact_invalid",
      },
      {
        name: "non-integer version",
        body: JSON.stringify(envelopeObject({ schemaVersion: "3" })),
        code: "artifact_invalid",
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const sidecarPath = join(root, `sidecar-${index}.db`);
      seedMain(sidecarPath);
      const id = `case-${index}`;
      const path = writeArtifact(root, `case-${index}.json`, testCase.body);
      const artifacts = loadArtifacts([{ id, kind: "envelope", path }]);
      assert.equal(artifacts[0]?.errorCode, testCase.code, testCase.name);
      const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
      try {
        const r = await getJson(started.origin, `/api/v1/transfer?section=import&id=${id}`);
        assert.equal(r.status, 200, testCase.name);
        assert.equal(r.env.completeness, "unknown", testCase.name);
        assert.equal(r.env.error.code, testCase.code, testCase.name);
        assert.equal(r.env.error.params.artifactId, id);
        assert.equal(r.env.data, undefined, testCase.name);
        assert.equal(r.body.includes("importCommand"), false, testCase.name);
        assert.equal(r.body.includes("SECRET_RAW"), false, testCase.name);
      } finally {
        await started.close();
        readPort.close();
      }
    }
  });

  test("launch file checks: missing, non-regular, non-.json, oversized become per-artifact sections", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const notJsonPath = writeArtifact(root, "envelope.txt", JSON.stringify(envelopeObject()));
    const oversizedPath = join(root, "big.json");
    writeFileSync(oversizedPath, Buffer.alloc(64 * 1024 * 1024 + 1, 32));
    const artifacts = loadArtifacts([
      { id: "missing1", kind: "envelope", path: join(root, "does-not-exist.json") },
      { id: "dirpath1", kind: "envelope", path: root },
      { id: "notjson1", kind: "envelope", path: notJsonPath },
      { id: "oversize1", kind: "envelope", path: oversizedPath },
    ]);
    const byId = new Map(artifacts.map((a) => [a.id, a.errorCode]));
    assert.equal(byId.get("missing1"), "artifact_missing");
    assert.equal(byId.get("dirpath1"), "artifact_unreadable");
    assert.equal(byId.get("notjson1"), "artifact_invalid");
    assert.equal(byId.get("oversize1"), "artifact_invalid");

    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const r = await getJson(started.origin, "/api/v1/transfer?section=import&id=missing1");
      assert.equal(r.status, 200);
      assert.equal(r.env.error.code, "artifact_missing");
      assert.equal(r.body.includes("does-not-exist"), false);
      assert.equal(r.body.includes(root), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("selection validation: duplicate and malformed ids rejected at launch", () => {
    assert.throws(() => validateArtifactSelections([
      { id: "dup-one", kind: "envelope", path: "/tmp/a.json" },
      { id: "dup-one", kind: "report", path: "/tmp/b.json" },
    ]));
    assert.throws(() => validateArtifactSelections([
      { id: "Bad_Id", kind: "envelope", path: "/tmp/a.json" },
    ]));
    assert.throws(() => validateArtifactSelections([
      { id: "way-too-long-artifact-id-xxxxxxxxxxxx", kind: "envelope", path: "/tmp/a.json" },
    ]));
    assert.equal(validateArtifactSelections([
      { id: "ok-1", kind: "envelope", path: "/tmp/a.json" },
      { id: "ok-2", kind: "report", path: "/tmp/b.json" },
    ]).length, 2);
  });

  test("artifacts are read once at startup: later file changes stay invisible", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const path = writeArtifact(root, "once.json", JSON.stringify(envelopeObject()));
    const artifacts = loadArtifacts([{ id: "once1", kind: "envelope", path }]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const before = await getJson(started.origin, "/api/v1/transfer?section=import&id=once1");
      assert.equal(before.env.data.result.data.sourceDeviceId, DEVICE);
      // Tamper with the file after startup: the preview must not change.
      writeFileSync(path, JSON.stringify(envelopeObject({ cursor: "tampered" })), "utf8");
      const after = await getJson(started.origin, "/api/v1/transfer?section=import&id=once1");
      assert.equal(after.env.data.result.data.cursor, "42");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("report artifact is independent: counts shown, no matchedPreview claim", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const reportPath = writeArtifact(root, "cli-report.json", JSON.stringify({
      imported: { msg_cost: 3, price_rate_dropped_existing_snapshot: 1 },
      sourceDeviceId: DEVICE,
      cursor: "42",
    }));
    const artifacts = loadArtifacts([{ id: "rep-1", kind: "report", path: reportPath }]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const r = await getJson(started.origin, "/api/v1/transfer?section=report&id=rep-1");
      assert.equal(r.status, 200);
      const view = r.env.data.result.data;
      assert.equal(view.sourceDeviceId, DEVICE);
      assert.equal(view.cursor, "42");
      assert.deepEqual(view.imported, [
        { table: "msg_cost", count: "3" },
        { table: "price_rate_dropped_existing_snapshot", count: "1" },
      ]);
      assert.equal("matchedPreview" in view, false);
      assert.equal(r.body.includes("matchedPreview"), false);
      assert.equal(r.body.includes("cli-report.json"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("selectors: unselected id is not_found, malformed combos are invalid_selector without echo", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startWithArtifacts(sidecarPath, []);
    try {
      const unselected = await getJson(started.origin, "/api/v1/transfer?section=import&id=notpicked1");
      assert.equal(unselected.status, 404);
      assert.equal(unselected.env.error.code, "not_found");
      assert.equal(unselected.env.error.params.resource, "transfer_artifact");

      const badId = await getJson(started.origin, "/api/v1/transfer?section=import&id=Bad_Id999");
      assert.equal(badId.status, 400);
      assert.equal(badId.env.error.params.field, "id");
      assert.equal(badId.body.includes("Bad_Id999"), false);

      const noId = await getJson(started.origin, "/api/v1/transfer?section=import");
      assert.equal(noId.status, 400);
      const exportWithId = await getJson(started.origin, "/api/v1/transfer?section=export&id=x1");
      assert.equal(exportWithId.status, 400);
      const summaryWithId = await getJson(started.origin, "/api/v1/transfer?id=x1");
      assert.equal(summaryWithId.status, 400);
      const unknownKey = await getJson(started.origin, "/api/v1/transfer?bogus999=1");
      assert.equal(unknownKey.status, 400);
      assert.equal(unknownKey.body.includes("bogus999"), false);

      const summary = await getJson(started.origin, "/api/v1/transfer");
      assert.equal(summary.status, 200);
      assert.deepEqual(summary.env.data.artifacts.data, []);
      assert.equal(summary.env.data.artifacts.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("export preview builds an in-memory v3 candidate; no file is written", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const artifacts = loadArtifacts([]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const beforeEntries = readdirSync(root).sort();
      const r = await getJson(started.origin, "/api/v1/transfer?section=export");
      assert.equal(r.status, 200);
      const view = r.env.data.result.data;
      assert.equal(view.deviceId, DEVICE);
      assert.ok(typeof view.payloadChecksum === "string" && /^[0-9a-f]{64}$/.test(view.payloadChecksum));
      assert.ok(view.counts.some((c: any) => c.entity === "msg_cost" && Number(c.count) >= 1));
      assert.ok(view.exportCommand.includes("modeltally export --out <file>"));
      assert.ok(r.env.data.result.coverage.devicesIncluded.includes(DEVICE));
      assert.equal(view.exportCommand.includes(root), false);
      const afterEntries = readdirSync(root).sort();
      assert.deepEqual(afterEntries, beforeEntries);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("export preview without device id: counts known, candidate unavailable (partial)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    opened.database.close();
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/transfer?section=export");
      assert.equal(r.status, 200);
      const result = r.env.data.result;
      assert.equal(result.completeness, "partial");
      assert.ok(result.data.counts !== undefined);
      assert.equal("payloadChecksum" in result.data, false);
      assert.equal("deviceId" in result.data, false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("provenance: artifact sections are transfer_artifact, export preview is sidecar+transfer_preview", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const envPath = writeArtifact(root, "prov-env.json", JSON.stringify(envelopeObject()));
    const repPath = writeArtifact(root, "prov-rep.json", JSON.stringify({
      imported: { msg_cost: 1 }, sourceDeviceId: DEVICE, cursor: "42",
    }));
    const artifacts = loadArtifacts([
      { id: "prov-env", kind: "envelope", path: envPath },
      { id: "prov-rep", kind: "report", path: repPath },
    ]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const imp = await getJson(started.origin, "/api/v1/transfer?section=import&id=prov-env");
      assert.deepEqual(imp.env.data.result.provenance.sourceKinds, ["transfer_artifact"]);
      const rep = await getJson(started.origin, "/api/v1/transfer?section=report&id=prov-rep");
      assert.deepEqual(rep.env.data.result.provenance.sourceKinds, ["transfer_artifact"]);
      const exp = await getJson(started.origin, "/api/v1/transfer?section=export");
      assert.deepEqual(exp.env.data.result.provenance.sourceKinds,
        ["sidecar", "transfer_preview"]);
      const summary = await getJson(started.origin, "/api/v1/transfer");
      assert.deepEqual(summary.env.data.artifacts.provenance.sourceKinds,
        ["transfer_artifact"]);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("hostile entity names, table names and path-like cursors are never echoed", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const hostileEnv = writeArtifact(root, "hostile-env.json", JSON.stringify(
      envelopeObject({ payload: { SECRET_ENTITY: [{ x: 1 }] } }),
    ));
    const hostileCursor = writeArtifact(root, "hostile-cursor.json", JSON.stringify(
      envelopeObject({ cursor: "C:\\SECRET\\cursor-path" }),
    ));
    const hostileRep = writeArtifact(root, "hostile-rep.json", JSON.stringify({
      imported: { "EVIL TABLE SECRET": 3, msg_cost: 2 },
      sourceDeviceId: DEVICE,
      cursor: "/home/user/SECRET_CURSOR",
    }));
    const artifacts = loadArtifacts([
      { id: "host-env", kind: "envelope", path: hostileEnv },
      { id: "host-cur", kind: "envelope", path: hostileCursor },
      { id: "host-rep", kind: "report", path: hostileRep },
    ]);
    assert.equal(artifacts.find((a) => a.id === "host-env")?.errorCode, "artifact_invalid");
    assert.equal(artifacts.find((a) => a.id === "host-cur")?.errorCode, "artifact_invalid");
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      for (const [path, id] of [
        ["/api/v1/transfer?section=import&id=host-env", "host-env"],
        ["/api/v1/transfer?section=import&id=host-cur", "host-cur"],
      ] as const) {
        const r = await getJson(started.origin, path);
        assert.equal(r.env.error.code, "artifact_invalid", id);
        assert.equal(r.body.includes("SECRET_ENTITY"), false, id);
        assert.equal(r.body.includes("SECRET\\cursor-path"), false, id);
        assert.equal(r.body.includes(root), false, id);
      }
      const rep = await getJson(started.origin, "/api/v1/transfer?section=report&id=host-rep");
      assert.equal(rep.env.data.result.completeness, "partial");
      assert.deepEqual(rep.env.data.result.data.imported, [{ table: "msg_cost", count: "2" }]);
      assert.equal("cursor" in rep.env.data.result.data, false);
      assert.equal(rep.body.includes("SECRET_CURSOR"), false);
      assert.equal(rep.body.includes("EVIL TABLE"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("report honesty: dropped fields make partial, empty report is unknown without error", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const partialPath = writeArtifact(root, "partial-rep.json", JSON.stringify({
      imported: { msg_cost: 2, "bad table!": 3 },
      sourceDeviceId: "not an opaque id!",
    }));
    const emptyPath = writeArtifact(root, "empty-rep.json", "{}");
    const artifacts = loadArtifacts([
      { id: "rep-part", kind: "report", path: partialPath },
      { id: "rep-empty", kind: "report", path: emptyPath },
    ]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const partial = await getJson(started.origin, "/api/v1/transfer?section=report&id=rep-part");
      assert.equal(partial.env.data.result.completeness, "partial");
      assert.ok(partial.env.data.result.unknown.some((u: any) =>
        u.code === "report" && u.reason === "invalid_data"));
      assert.deepEqual(partial.env.data.result.data.imported, [{ table: "msg_cost", count: "2" }]);
      assert.equal(partial.body.includes("bad table"), false);

      const empty = await getJson(started.origin, "/api/v1/transfer?section=report&id=rep-empty");
      assert.equal(empty.env.completeness, "unknown");
      assert.equal(empty.env.error, undefined);
      assert.ok(empty.env.unknown.some((u: any) =>
        u.code === "report" && u.reason === "invalid_data"));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("report table allowlist: secret-shaped names are dropped, real tables survive", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const repPath = writeArtifact(root, "allowlist-rep.json", JSON.stringify({
      imported: {
        secret_password_abc: 1,
        msg_cost: 2,
        price_rate_dropped_existing_snapshot: 3,
        // Not a real dropped counter (only the five snapshot-child
        // tables produce one): dropped, never echoed.
        price_snapshot_dropped_existing_snapshot: 4,
      },
      sourceDeviceId: DEVICE,
      cursor: "42",
    }));
    const artifacts = loadArtifacts([{ id: "rep-allow", kind: "report", path: repPath }]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const r = await getJson(started.origin, "/api/v1/transfer?section=report&id=rep-allow");
      assert.equal(r.env.data.result.completeness, "partial");
      assert.deepEqual(r.env.data.result.data.imported, [
        { table: "msg_cost", count: "2" },
        { table: "price_rate_dropped_existing_snapshot", count: "3" },
      ]);
      assert.equal(r.body.includes("secret_password_abc"), false);
      assert.equal(r.body.includes("price_snapshot_dropped_existing_snapshot"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("collectArtifactSelections parses argv forms without echoing paths", () => {
    const selections = collectArtifactSelections([
      "forms", "serve",
      "--transfer", "env-one=/tmp/SECRET_PATH_A.json",
      "--report=rep-one=/tmp/with=equals.json",
      "--transfer", "env-two=/tmp/b.json",
    ]);
    assert.deepEqual(selections.map((s) => [s.id, s.kind]), [
      ["env-one", "envelope"],
      ["rep-one", "report"],
      ["env-two", "envelope"],
    ]);
    assert.equal(selections[1]?.path, "/tmp/with=equals.json");
    assert.equal(parseArtifactFlagValue("envelope", "x1=/tmp/a=b.json").path, "/tmp/a=b.json");

    const throwsWithoutEcho = (argv: string[], secret: string) => {
      try {
        collectArtifactSelections(argv);
        assert.fail("expected throw");
      } catch (err) {
        assert.equal(err instanceof Error ? err.message.includes(secret) : true, false);
      }
    };
    throwsWithoutEcho(["--transfer", "dup1=/tmp/SECRET_PATH_B.json", "--report", "dup1=/tmp/other.json"], "SECRET_PATH_B");
    throwsWithoutEcho(["--transfer", "Bad_Id=/tmp/SECRET_PATH_C.json"], "SECRET_PATH_C");
    throwsWithoutEcho(["--transfer=onlyid"], "onlyid");
    throwsWithoutEcho(["--transfer", "empty-path="], "empty-path");
    assert.throws(
      () => collectArtifactSelections(["--transfer"]),
      /--transfer requires <id>=<path>/,
    );
    // Sections of argv that are not artifact flags are ignored.
    assert.equal(collectArtifactSelections(["--sidecar", "/tmp/s.db", "--port", "0"]).length, 0);
  });

  test("summary without launch artifacts: known empty list, no synthetic not_recorded", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startWithArtifacts(sidecarPath, []);
    try {
      const summary = await getJson(started.origin, "/api/v1/transfer");
      assert.equal(summary.status, 200);
      assert.equal(summary.env.data.artifacts.completeness, "known");
      assert.deepEqual(summary.env.data.artifacts.data, []);
      assert.equal(summary.env.error, undefined);
      assert.equal(summary.env.data.exportPreview.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("one bad artifact beside a good one: good preview still works", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const badPath = writeArtifact(root, "broken.json", "{broken json");
    const goodPath = writeArtifact(root, "good.json", JSON.stringify(envelopeObject()));
    const artifacts = loadArtifacts([
      { id: "bad-one", kind: "envelope", path: badPath },
      { id: "good-one", kind: "envelope", path: goodPath },
    ]);
    assert.equal(artifacts.find((a) => a.id === "bad-one")?.errorCode, "artifact_invalid");
    assert.equal(artifacts.find((a) => a.id === "good-one")?.errorCode, undefined);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const good = await getJson(started.origin, "/api/v1/transfer?section=import&id=good-one");
      assert.equal(good.env.data.result.data.sourceDeviceId, DEVICE);
      const bad = await getJson(started.origin, "/api/v1/transfer?section=import&id=bad-one");
      assert.equal(bad.env.error.code, "artifact_invalid");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("report with only one expected field is partial, not known", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const repPath = writeArtifact(root, "one-field.json", JSON.stringify({ cursor: "42" }));
    const artifacts = loadArtifacts([{ id: "rep-one", kind: "report", path: repPath }]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const r = await getJson(started.origin, "/api/v1/transfer?section=report&id=rep-one");
      assert.equal(r.env.data.result.completeness, "partial");
      assert.equal(r.env.data.result.data.cursor, "42");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("buildExportEnvelope round-trip stays previewable (core builder agreement)", () => {
    const envelope = buildExportEnvelope({
      deviceId: DEVICE,
      cursor: "7",
      exportedAtMs: T0,
      payload: { plan: [{ id: "p1" }] },
      hash: sha256,
    });
    const artifactsText = JSON.stringify(envelope);
    const path = writeArtifact(tmpRoot(), "built.json", artifactsText);
    const loaded = loadArtifacts([{ id: "built1", kind: "envelope", path }]);
    assert.equal(loaded[0]?.errorCode, undefined);
    assert.equal(loaded[0]?.preview?.cursor, "7");
    assert.equal(existsSync(path), true);
  });

  // Sol minor: a FIFO must not hang startup. The load runs in a
  // CHILD process with a timeout, so a blocking open fails this
  // test instead of hanging the suite. POSIX-only (Windows has no
  // FIFOs; there the non-blocking open is verified statically and
  // non-regular files classify via fstat as unreadable — below).
  test("FIFO artifact does not hang and classifies unreadable (POSIX, subprocess)", { skip: process.platform === "win32" }, () => {
    const root = tmpRoot();
    const fifoPath = join(root, "pipe.json");
    try {
      execFileSync("mkfifo", [fifoPath], { timeout: 10_000 });
    } catch {
      return; // mkfifo unavailable in this environment: covered on POSIX CI.
    }
    const transferUrl = new URL(
      "../../packages/forms/src/transfer.js",
      import.meta.url,
    ).href;
    const script = `
      (async () => {
        const { loadArtifacts } = await import(process.env["TFR_URL"]);
        const loaded = loadArtifacts([{ id: "fifo1", kind: "envelope", path: process.env["FIFO_PATH"] }]);
        console.log(JSON.stringify(loaded[0]?.errorCode ?? null));
      })();
    `;
    const child = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, TFR_URL: transferUrl, FIFO_PATH: fifoPath },
      },
    );
    assert.equal(child.error, undefined, "child must finish within the timeout (no blocking open)");
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /artifact_unreadable/);
  });

  // Open/fstat/read failures on an already-opened descriptor are
  // I/O errors (unreadable); content failures are invalid. A
  // directory exercises the fstat branch deterministically.
  test("non-object payload rows are invalid even with a valid checksum (Sol major 10)", () => {
    const root = tmpRoot();
    const path = writeArtifact(root, "nullrows.json", JSON.stringify(
      envelopeObject({ payload: { msg_cost: [null] } }),
    ));
    const loaded = loadArtifacts([{ id: "nullrows1", kind: "envelope", path }]);
    assert.equal(loaded[0]?.errorCode, "artifact_invalid");
    const strPath = writeArtifact(root, "strrows.json", JSON.stringify(
      envelopeObject({ payload: { msg_cost: ["x"] } }),
    ));
    assert.equal(
      loadArtifacts([{ id: "strrows1", kind: "envelope", path: strPath }])[0]?.errorCode,
      "artifact_invalid",
    );
  });

  test("report allowlist mirrors real import counters: meta is dropped (Sol major 10)", () => {
    const result = validateReportText(JSON.stringify({
      sourceDeviceId: DEVICE, cursor: "42",
      imported: { meta: 3, msg_cost: 2, price_rate_dropped_existing_snapshot: 1 },
    }));
    assert.equal(result.ok, true);
    if (result.ok) {
      const tables = (result.view.imported ?? []).map((r) => r.table);
      assert.equal(tables.includes("meta"), false);
      assert.ok(tables.includes("msg_cost"));
      assert.ok(tables.includes("price_rate_dropped_existing_snapshot"));
      assert.ok(result.droppedFields >= 1);
    }
  });

  test("outer transfer envelope preserves transfer source kinds (Sol major 10)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const path = writeArtifact(root, "prov.json", JSON.stringify(envelopeObject()));
    const artifacts = loadArtifacts([{ id: "prov1", kind: "envelope", path }]);
    const { started, readPort } = await startWithArtifacts(sidecarPath, artifacts);
    try {
      const summary = await getJson(started.origin, "/api/v1/transfer");
      assert.ok(summary.env.provenance.sourceKinds.includes("transfer_artifact"));
      assert.ok(summary.env.provenance.sourceKinds.includes("transfer_preview"));
      const preview = await getJson(started.origin,
        "/api/v1/transfer?section=import&id=prov1");
      assert.ok(preview.env.provenance.sourceKinds.includes("transfer_artifact"));
      const exportRes = await getJson(started.origin, "/api/v1/transfer?section=export");
      assert.ok(exportRes.env.provenance.sourceKinds.includes("transfer_preview"));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("invalid stored device IDs do not erase export preview counts or enter provenance", async () => {
    const sidecarPath = join(tmpRoot(), "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute("UPDATE launch SET device_id = '/private/device' WHERE run_id = 'run-2'", []);
      });
    } finally { opened.database.close(); }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const preview = await getJson(started.origin, "/api/v1/transfer?section=export");
      assert.equal(preview.status, 200);
      assert.ok(preview.env.data.result.data.counts.length > 0);
      assert.equal(preview.env.coverage.unattributed, true);
      assert.equal(preview.env.coverage.complete, false);
      assert.equal(preview.body.includes("/private/device"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("directory artifact is unreadable, garbage JSON is invalid", () => {
    const root = tmpRoot();
    const dirLoaded = loadArtifacts([{ id: "dir1", kind: "envelope", path: root }]);
    assert.equal(dirLoaded[0]?.errorCode, "artifact_unreadable");
    const garbagePath = writeArtifact(root, "garbage.json", "not json at all");
    const garbageLoaded = loadArtifacts([{ id: "garbage1", kind: "envelope", path: garbagePath }]);
    assert.equal(garbageLoaded[0]?.errorCode, "artifact_invalid");
  });
});
