#!/usr/bin/env node
// ModelTally CLI (phase 0). JSON output on stdout; errors on stderr.
// Raw message content, titles with secrets and tokens are never printed.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createUlid, asDeviceId, type DeviceId } from "../domain/identity.js";
import type { Plan } from "../domain/plans.js";
import { parseSubscriptionPriceUsd } from "../domain/money.js";
import { resolvePaths } from "../adapters/fs/path.js";
import { OpencodeDbReader } from "../adapters/opencode-db/reader.js";
import { openSidecar, type OpenedSidecar } from "../adapters/sidecar/sidecar.js";
import { fetchCatalogSnapshot } from "../adapters/catalog/fetch.js";
import { fetchGoUsage } from "../adapters/usage/go-usage.js";
import { resolveGoUsageApiKey } from "../adapters/usage/key.js";
import { computeHostRecommendations } from "../core/privacy.js";
import { runIngest } from "../core/ingest.js";
import { runPricing } from "../core/pricing-run.js";
import { summarizeUnknownLines } from "../core/pricing.js";
import { diffSnapshots, isSnapshotStale } from "../core/catalog.js";
import { buildTariffReportFromInputs } from "../core/tariff-report-read.js";
import {
  buildReportWindowSpecs,
  mondayAnchorMs,
  resolveReportTier,
} from "../core/report-read.js";
import { validateImportedTariffRule } from "../core/tariff-rules.js";
import {
  policyForProvider,
  catalogProviderAliasesApplied,
  setCatalogProviderAliases,
} from "../core/policy.js";
import { loadConfig, type ModeltallyConfig } from "./config.js";
import {
  compareModelEras,
  comparePlanEras,
  computedModelShares,
  countExcludedFromQuota,
  exactScaledToUsdMicrosRounded,
  factQuotaShareScaled,
  reconcileWindows,
  totalComputedShare,
  windowPercentFromMonthlyShare,
  type Coverage,
  type ProviderUsageSnapshot,
} from "../core/reconcile.js";
import {
  residualEstimated,
  residualFromProvider,
  tightestWindow,
  windowPace,
} from "../core/plan.js";
import { windowInterval } from "../domain/plans.js";
import {
  buildExportEnvelope,
  verifyExportEnvelope,
  type ExportEnvelope,
} from "../core/export.js";
import {
  computeAutoSignals,
  hmacUserText,
  userTextFeatures,
} from "../core/signals.js";
import type {
  SourceMessageRow,
  SourceSnapshotReader,
  SourceSessionRow,
  UserMessageFact,
  UserMessageFactInput,
} from "../core/ports.js";
import { serveFormsCommand } from "../../packages/forms/src/serve.js";
import {
  parseArtifactFlagValue, validateArtifactSelections,
  type ArtifactSelection,
} from "../../packages/forms/src/transfer.js";

interface Args {
  readonly positionals: string[];
  readonly flags: Map<string, string | true>;
  readonly flagOccurrences: readonly (readonly [string, string | true])[];
}

function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  const flagOccurrences: [string, string | true][] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        flagOccurrences.push([arg.slice(2, eq), arg.slice(eq + 1)]);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flagOccurrences.push([arg.slice(2), next]);
          i++;
        } else {
          flagOccurrences.push([arg.slice(2), true]);
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags: new Map(flagOccurrences), flagOccurrences };
}

function flag(args: Args, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

function hasFlag(args: Args, name: string): boolean {
  return args.flags.has(name);
}

/** Explicit generation view for report/compare (--algo-version/--norm-version). */
function generationFilter(
  args: Args,
): { algoVersion?: string; normVersion?: string } | undefined {
  const algoVersion = flag(args, "algo-version");
  const normVersion = flag(args, "norm-version");
  if (algoVersion === undefined && normVersion === undefined) return undefined;
  return {
    ...(algoVersion !== undefined ? { algoVersion } : {}),
    ...(normVersion !== undefined ? { normVersion } : {}),
  };
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${JSON.stringify({ error: message })}\n`);
  process.exit(1);
}

function tryOpencodeDbPath(): string | undefined {
  try {
    const out = execFileSync("opencode", ["db", "path"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = out.trim();
    return trimmed === "" ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

function ensureDevice(opened: OpenedSidecar): DeviceId {
  return opened.database.transaction((tx) => {
    const existing = opened.store.deviceId(tx);
    if (existing !== undefined) return existing;
    const created = asDeviceId(createUlid(Date.now(), randomBytes(10)));
    opened.store.setDeviceId(tx, created);
    return created;
  });
}

function openCli(args: Args): {
  opened: OpenedSidecar;
  deviceId: DeviceId;
  sourceDbPath?: string;
  sidecarDbPath: string;
  candidates: string[];
  config: ModeltallyConfig;
  staleMs: number;
} {
  const config = loadConfig(
    flag(args, "config") || process.env["MODELTALLY_CONFIG"],
  );
  if (config.providerAliases !== undefined) {
    setCatalogProviderAliases(config.providerAliases);
  }
  const configDb = config.paths?.opencodeDb ?? undefined;
  const cliDbPath =
    flag(args, "db") !== undefined || configDb !== undefined
      ? undefined
      : tryOpencodeDbPath();
  const resolved = resolvePaths({
    ...(flag(args, "db") !== undefined
      ? { explicitDbPath: flag(args, "db") }
      : configDb !== undefined
        ? { explicitDbPath: configDb }
        : {}),
    ...(flag(args, "sidecar") !== undefined
      ? { explicitSidecarPath: flag(args, "sidecar") }
      : config.paths?.sidecarDb != null
        ? { explicitSidecarPath: config.paths.sidecarDb }
        : {}),
    ...(cliDbPath !== undefined ? { opencodeCliDbPath: cliDbPath } : {}),
    env: process.env,
    homeDir: homedir(),
    cwd: process.cwd(),
    exists: existsSync,
  });
  // Dry-run previews (ingest / signals compute) and the read-only
  // recommend query open the sidecar read-only: no file creation,
  // no migration, no device creation — a preview/query must truly
  // write nothing.
  const commandName = args.positionals[0] ?? "";
  const subName = args.positionals[1] ?? "";
  const isRecommend = commandName === "recommend";
  const isApproveDryRun = commandName === "tariff" && subName === "approve" && hasFlag(args, "dry-run");
  const dryRunReadOnly =
    hasFlag(args, "dry-run") &&
    (commandName === "ingest" || commandName === "sync" ||
      (commandName === "signals" && subName === "compute") || isApproveDryRun);
  const retention = config.retention === undefined
    ? undefined
    : {
        ...(config.retention.payloadMaxBytes !== undefined
          ? { maxBlobBytes: config.retention.payloadMaxBytes } : {}),
        ...(config.retention.payloadTtlDays !== undefined
          ? { ttlMs: config.retention.payloadTtlDays * 86_400_000 } : {}),
        ...(config.retention.payloadBudgetBytes !== undefined
          ? { budgetBytes: config.retention.payloadBudgetBytes } : {}),
      };
  let opened: OpenedSidecar;
  let deviceId: DeviceId;
  if (isRecommend || dryRunReadOnly) {
    if (!existsSync(resolved.sidecarDbPath)) {
      throw new Error(
        `${isRecommend ? "recommend" : "dry-run"}: sidecar does not exist: ${resolved.sidecarDbPath} (nothing written; run ingest first)`,
      );
    }
    opened = openSidecar(resolved.sidecarDbPath, {
      create: false, readOnly: true, ...(retention !== undefined ? { retention } : {}),
    });
    const existing = opened.database.transaction((tx) => opened.store.deviceId(tx));
    // recommend and a dry-run approval do not need a device identity.
    if (existing === undefined && !isRecommend && !isApproveDryRun) {
      opened.database.close();
      throw new Error(
        "dry-run: sidecar has no device identity (nothing written; run a normal command first)",
      );
    }
    // recommend never uses deviceId; a placeholder avoids writing
    // a device row just to satisfy the return type.
    deviceId = existing ?? ("" as DeviceId);
  } else {
    opened = openSidecar(resolved.sidecarDbPath, {
      create: true, ...(retention !== undefined ? { retention } : {}),
    });
    deviceId = ensureDevice(opened);
  }
  const staleHours = config.catalogs?.maxAgeHours ?? 24;
  return {
    opened,
    deviceId,
    ...(resolved.sourceDbPath !== undefined ? { sourceDbPath: resolved.sourceDbPath } : {}),
    sidecarDbPath: resolved.sidecarDbPath,
    candidates: resolved.sourceDbCandidates,
    config,
    staleMs: staleHours * 3600_000,
  };
}

const SIGNAL_SECRET_META_KEY = "signal_hmac_secret";
const SIGNAL_COMPUTED_META_KEY = "auto_signals_computed_at";
const USER_CURSOR_META_KEY = "user_cursor_rowid";
const USER_CURSOR_SOURCE_META_KEY = "user_cursor_source";

type RevertBoundary = { readonly sessionId: string; readonly boundarySeq: number };

function isMaskedByRevert(
  row: { readonly sessionId: string; readonly seq: number },
  boundaries: readonly RevertBoundary[],
): boolean {
  return boundaries.some(
    (boundary) =>
      boundary.sessionId === row.sessionId && row.seq >= boundary.boundarySeq,
  );
}

function userTextFromJson(dataJson: string): { readonly text: string; readonly anomalous: boolean } {
  try {
    const data: unknown = JSON.parse(dataJson);
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return { text: "", anomalous: true };
    }
    const text = (data as Record<string, unknown>)["text"];
    if (typeof text !== "string" || text.trim() === "") {
      return { text: "", anomalous: true };
    }
    return { text, anomalous: false };
  } catch {
    return { text: "", anomalous: true };
  }
}

function readAllUserRows(snap: SourceSnapshotReader): SourceMessageRow[] {
  const rows: SourceMessageRow[] = [];
  let after = 0;
  for (;;) {
    const batch = snap.readUserMessages(after, 500);
    if (batch.length === 0) break;
    rows.push(...batch);
    after = batch[batch.length - 1]?.rowid ?? after;
    if (batch.length < 500) break;
  }
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

/**
 * Ingest user-message signal features (HMAC hash + length/marker
 * flags only — raw user text never enters the sidecar) as a FULL
 * reconciliation against active source rows: every user row remains
 * a turn boundary, with empty features for malformed or missing text.
 * Revert-masked rows are excluded; absent source rows are retracted.
 */
function ingestUserMessages(
  opened: OpenedSidecar,
  snap: SourceSnapshotReader,
  deviceId: DeviceId,
  boundaries: readonly RevertBoundary[],
): { ingested: number; deleted: number; userTextAnomalies: number; warning?: string } {
  const secret = opened.database.transaction((tx) => {
    const existing = opened.store.getMetaValue(tx, SIGNAL_SECRET_META_KEY);
    if (existing !== undefined) return existing;
    const created = randomBytes(32).toString("hex");
    opened.store.setMetaValue(tx, SIGNAL_SECRET_META_KEY, created);
    return created;
  });
  let ingested = 0;
  let deleted = 0;
  let userTextAnomalies = 0;
  let warning: string | undefined;
  const fp = snap.fingerprint();
  const identity = `${fp.schemaHash}|${fp.fileInode}`;
  const rows = readAllUserRows(snap);
  const inputs: UserMessageFactInput[] = [];
  for (const row of rows) {
    const parsedText = userTextFromJson(row.dataJson);
    if (parsedText.anomalous) userTextAnomalies++;
    if (isMaskedByRevert(row, boundaries)) continue;
    const f = userTextFeatures(parsedText.text);
    inputs.push({
      deviceId,
      messageId: row.id,
      sessionId: row.sessionId,
      seq: row.seq,
      timeCreatedMs: row.timeCreatedMs,
      timeUpdatedMs: row.timeUpdatedMs,
      textHash: hmacUserText(secret, parsedText.text),
      wordCount: f.wordCount,
      charLen: f.charLen,
      reworkMarker: f.reworkMarker,
      stopContinuation: f.stopContinuation,
    });
  }
  const after = rows.at(-1)?.rowid ?? 0;
  opened.database.transaction((tx) => {
    const existingCount = opened.store.listUserMessages(tx, deviceId).length;
    if (rows.length === 0 && existingCount > 0) {
      warning =
        `source returned no user messages but ${existingCount} stored user facts exist; skipping deletion reconciliation (wrong --db?)`;
      opened.store.setMetaValue(tx, USER_CURSOR_META_KEY, String(after));
      opened.store.setMetaValue(tx, USER_CURSOR_SOURCE_META_KEY, identity);
      return;
    }
    const res = opened.store.reconcileUserMessages(tx, deviceId, inputs);
    ingested = res.upserted;
    deleted = res.deleted;
    opened.store.setMetaValue(tx, USER_CURSOR_META_KEY, String(after));
    opened.store.setMetaValue(tx, USER_CURSOR_SOURCE_META_KEY, identity);
  });
  return {
    ingested,
    deleted,
    userTextAnomalies,
    ...(warning !== undefined ? { warning } : {}),
  };
}

/**
 * Dry-run preview facts: user features computed in memory from the
 * source (nothing stored). The HMAC secret is read from meta when
 * present; equality within one preview run does not need the real
 * secret, so an ephemeral one is fine before the first real run.
 */
function collectUserFactsDryRun(
  opened: OpenedSidecar,
  snap: SourceSnapshotReader,
  deviceId: DeviceId,
  boundaries: readonly RevertBoundary[],
): { readonly facts: UserMessageFact[]; readonly userTextAnomalies: number } {
  const secret =
    opened.database.transaction((tx) =>
      opened.store.getMetaValue(tx, SIGNAL_SECRET_META_KEY),
    ) ?? randomBytes(32).toString("hex");
  const sessionCache = new Map<string, SourceSessionRow | undefined>();
  const facts: UserMessageFact[] = [];
  let userTextAnomalies = 0;
  for (const row of readAllUserRows(snap)) {
    const parsedText = userTextFromJson(row.dataJson);
    if (parsedText.anomalous) userTextAnomalies++;
    if (isMaskedByRevert(row, boundaries)) continue;
    if (!sessionCache.has(row.sessionId)) {
      sessionCache.set(row.sessionId, snap.readSession(row.sessionId));
    }
    const session = sessionCache.get(row.sessionId);
    const f = userTextFeatures(parsedText.text);
    facts.push({
      deviceId,
      messageId: row.id,
      sessionId: row.sessionId,
      seq: row.seq,
      timeCreatedMs: row.timeCreatedMs,
      timeUpdatedMs: row.timeUpdatedMs,
      textHash: hmacUserText(secret, parsedText.text),
      wordCount: f.wordCount,
      charLen: f.charLen,
      reworkMarker: f.reworkMarker,
      stopContinuation: f.stopContinuation,
      preForkCopy:
        session?.forkSessionId !== undefined &&
        row.timeCreatedMs < session.timeCreatedMs,
    });
  }
  return { facts, userTextAnomalies };
}

function runSignalsCompute(
  opened: OpenedSidecar,
  sourceDbPath: string,
  deviceId: DeviceId,
  options?: { readonly dryRun?: boolean },
): {
  userMessages: number;
  userTextAnomalies: number;
  drafts: number;
  inserted: number;
  bySignal: Record<string, number>;
  turnsScanned: number;
  preview?: ReadonlyArray<{
    messageId: string;
    sessionId: string;
    providerId: string;
    modelId: string;
    signal: string;
    eventAtMs: number;
  }>;
  warning?: string;
} {
  const dryRun = options?.dryRun === true;
  const reader = new OpencodeDbReader(sourceDbPath);
  const storedAssistants = opened.database.transaction((tx) =>
    opened.store.listAssistantMessagesForSignals(tx, deviceId),
  );
  return reader.withSnapshot((snap) => {
    const statsMap = new Map(
      snap.readToolPartStats().map((s) => [
        s.messageId,
        { completed: s.completed, errors: s.errors },
      ]),
    );
    const boundaries = snap.readRevertBoundaries();
    let users: UserMessageFact[];
    let ingested = 0;
    let userTextAnomalies = 0;
    let userFactsDeleted = 0;
    let userWarning: string | undefined;
    if (dryRun) {
      const result = collectUserFactsDryRun(opened, snap, deviceId, boundaries);
      users = result.facts;
      userTextAnomalies = result.userTextAnomalies;
      ingested = users.length;
    } else {
      const result = ingestUserMessages(opened, snap, deviceId, boundaries);
      ingested = result.ingested;
      userTextAnomalies = result.userTextAnomalies;
      userFactsDeleted = result.deleted;
      userWarning = result.warning;
      users = opened.database.transaction((tx) =>
        opened.store.listUserMessages(tx, deviceId),
      );
    }
    const activeAssistants = storedAssistants.filter(
      (assistant) => !isMaskedByRevert(assistant, boundaries),
    );
    const { drafts, turnStepTotals } = computeAutoSignals({
      deviceId,
      userMessages: users,
      assistantMessages: activeAssistants,
      toolStatsByMessage: statsMap,
    });
    if (storedAssistants.length === 0) {
      // Nothing to attribute to (ingest has not run yet): never wipe
      // previously computed signals, and say so instead of a silent 0.
      return {
        userMessages: ingested,
        userTextAnomalies,
        drafts: drafts.length,
        inserted: 0,
        bySignal: {},
        turnsScanned: turnStepTotals.length,
        warning: [
          userWarning,
          "no assistant revisions ingested yet; run ingest (or sync) first — signals need assistant messages to attribute to",
        ]
          .filter((w): w is string => w !== undefined)
          .join("; "),
      };
    }
    let inserted = 0;
    const bySignal: Record<string, number> = {};
    if (dryRun) {
      return {
        userMessages: ingested,
        userTextAnomalies,
        drafts: drafts.length,
        inserted: 0,
        bySignal: Object.fromEntries(
          drafts.map((d) => [d.signal, drafts.filter((x) => x.signal === d.signal).length]),
        ),
        turnsScanned: turnStepTotals.length,
        preview: drafts.map((d) => ({
          messageId: d.messageId,
          sessionId: d.sessionId,
          providerId: d.providerId,
          modelId: d.modelId,
          signal: d.signal,
          eventAtMs: d.eventAtMs,
        })),
      };
    }
    opened.database.transaction((tx) => {
      // Retraction scope deliberately uses every latest assistant and
      // compaction id, including revoked and revert-masked facts.
      opened.store.deleteAutomaticOutcomes(
        tx,
        deviceId,
        storedAssistants.map((a) => a.messageId),
      );
      for (const d of drafts) {
        const ok = opened.store.recordOutcome(tx, {
          id: createUlid(Date.now(), randomBytes(10)),
          recordedAtMs: d.eventAtMs,
          deviceId,
          messageId: d.messageId,
          sessionId: d.sessionId,
          providerId: d.providerId,
          modelId: d.modelId,
          ...(d.variant !== undefined ? { variant: d.variant } : {}),
          verdict: d.verdict,
          source: "automatic",
          signal: d.signal,
        });
        if (ok) {
          inserted++;
          bySignal[d.signal] = (bySignal[d.signal] ?? 0) + 1;
        }
      }
      opened.store.setMetaValue(tx, SIGNAL_COMPUTED_META_KEY, String(Date.now()));
    });
    return {
      userMessages: ingested,
      userTextAnomalies,
      drafts: drafts.length,
      inserted,
      bySignal,
      turnsScanned: turnStepTotals.length,
      ...(userFactsDeleted > 0 ? { userFactsDeleted } : {}),
      ...(userWarning !== undefined ? { warning: userWarning } : {}),
    };
  });
}

const USAGE = `modeltally — usage accounting for OpenCode (phase 0)

Commands:
  doctor [--db PATH] [--sidecar PATH] [--verbose]
  sync [--dry-run] [--full-audit] [--usage-file F]
  ingest [--dry-run] [--full-audit] [--chunk N] [--tail N]
  catalog fetch --source go|zen|modelsdev | catalog list
  price [--retroactive] [--fallback] [--reprice]
  tariff report --revision ID [--as-of ISO] [--clock accepted|recorded] [--call-time ISO]
  tariff approve --rule ID [--as-of ISO] [--dry-run]  (locally approve an imported_unverified rule)
  plan set --tier go --monthly-price-usd N --anchor <monthly resetsAt ISO>
             [--provider P] [--kind subscription|free_period]
             [--effective-from <ISO>] [--effective-to <ISO>]
             [--denominators model=USD[,model=USD]]
             [--rolling-cap N --weekly-cap N --monthly-cap N]
             [--rolling-hours H --weekly-days D]
  reconcile|report [--tier T] [--usage-file F] [--coverage-complete] [--verbose]
                     [--algo-version G] [--norm-version G]
  compare [--provider P]   (free-period vs paid eras per model)
                     [--algo-version G] [--norm-version G]
  journal record --provider P --model M [--variant V] [--task-class C] [--reaction R] [--reason X] [--message-id ID] [--session-id ID]
  journal list [--limit N]
  outcome mark --provider P --model M --verdict success|failure [--variant V] [--task-class C] [--reason X]
  recommend [--task-class C] [--manual-only] [--host-models provider/model,...]
  signals compute [--dry-run]  (automatic outcome signals; dry-run previews without writing)
  export --out F | import --file F
  forms serve --sidecar PATH --db PATH [--port N] [--transfer ID=PATH]... [--report ID=PATH]...  (read-only local web forms; --db is the OpenCode source DB; port 0 = OS-assigned; stop with Ctrl+C)
  backup --out F.db
  delete-all --confirm
  version

Key resolution for /usage: MODELTALLY_GO_API_KEY env (or config
usage.apiKeyEnv), else the local OpenCode credential store.
Config: --config <file> or MODELTALLY_CONFIG env (see
config/modeltally.example.jsonc).`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const command = args.positionals[0] ?? "doctor";
  if (hasFlag(args, "help") || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (command === "--version" || command === "version" || hasFlag(args, "version")) {
    try {
      const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
      process.stdout.write(`${pkg.version ?? "0.0.0"}\n`);
    } catch {
      process.stdout.write("0.0.0\n");
    }
    return;
  }
  const sub = args.positionals[1];

  if (command === "doctor") {
    const { opened, deviceId, sourceDbPath, sidecarDbPath, candidates, staleMs } = openCli(args);
    try {
      let fingerprint: unknown;
      if (sourceDbPath === undefined) {
        fingerprint = { error: "source database not found", candidates };
      } else {
        const full = new OpencodeDbReader(sourceDbPath).withSnapshot((r) => r.fingerprint());
        fingerprint = hasFlag(args, "verbose")
          ? full
          : {
              schemaHash: `${full.schemaHash.slice(0, 12)}…`,
              dataVersion: full.dataVersion,
              walSize: full.walSize,
            };
      }
      const counts = opened.database.transaction((tx) => ({
        revisions: opened.store.countRevisions(tx),
        snapshots: opened.store.countSnapshots(tx),
        staleSnapshots: opened.store.countStaleSnapshots(tx, Date.now() - staleMs),
        pricedRevisions: opened.store.countRevisions(tx) - opened.store.countUnpricedRevisions(tx),
        unpricedRevisions: opened.store.countUnpricedRevisions(tx),
        partialRevisions: opened.store.countPartialRevisions(tx),
        unknownRevisions:
          opened.store.countUnpricedRevisions(tx) - opened.store.countPartialRevisions(tx),
        revokedRevisions: opened.store.countRevokedRevisions(tx),
        lastFullResyncAt: opened.store.getIngestState(tx, deviceId)?.lastFullResyncAt ?? null,
        generations: opened.store.generationBreakdown(tx),
        integrity: opened.store.integrityReport(tx),
      }));
      print({
        sourceDbPath: sourceDbPath ?? null,
        fingerprint,
        sidecarDbPath,
        deviceId,
        counts,
      });
    } finally {
      opened.database.close();
    }
    return;
  }

  // The whole `forms` group is handled (and rejected) before
  // openCli: a typo'd subcommand must never create/open a sidecar.
  if (command === "forms" && sub !== "serve") {
    fail("forms: expected subcommand `serve` (forms serve --sidecar PATH --db PATH)");
  }

  if (command === "forms" && sub === "serve") {
    // Validate the single argv parse before reading config or opening a DB.
    if (args.positionals.length !== 2) fail("forms serve: unexpected argument");
    const singletons = new Set(["config", "sidecar", "db", "port"]);
    const seen = new Set<string>();
    const artifactSelections: ArtifactSelection[] = [];
    let port = 0;
    for (const [name, value] of args.flagOccurrences) {
      const artifact = name === "transfer" || name === "report";
      if (!artifact && !singletons.has(name)) fail("forms serve: unknown flag");
      if (value === true || value === "") fail(`forms serve: --${name} requires a value`);
      if (!artifact) {
        if (seen.has(name)) fail("forms serve: duplicate flag");
        seen.add(name);
      }
      if (name === "port") {
        port = Number(value);
        if (!/^\d+$/.test(value) || port > 65535) {
          fail("forms serve: --port must be a decimal integer in [0, 65535]");
        }
      }
      if (artifact) {
        try {
          artifactSelections.push(parseArtifactFlagValue(name === "transfer" ? "envelope" : "report", value));
        } catch (err) {
          fail(err instanceof Error ? err.message : "forms serve: invalid artifact selection");
        }
      }
    }
    try {
      validateArtifactSelections(artifactSelections);
    } catch (err) {
      fail(err instanceof Error ? err.message : "forms serve: invalid artifact selection");
    }
    // Config errors on this launch path stay generic: inner
    // messages can embed config values and must not reach logs.
    let formsConfig: ReturnType<typeof loadConfig>;
    try {
      formsConfig = loadConfig(
        flag(args, "config") || process.env["MODELTALLY_CONFIG"],
      );
    } catch {
      fail("forms serve: invalid config");
    }
    const explicitDb = flag(args, "db") ?? formsConfig.paths?.opencodeDb ?? undefined;
    const resolvedForms = resolvePaths({
      ...(explicitDb !== undefined ? { explicitDbPath: explicitDb } : {}),
      ...(flag(args, "sidecar") !== undefined
        ? { explicitSidecarPath: flag(args, "sidecar") }
        : formsConfig.paths?.sidecarDb != null
          ? { explicitSidecarPath: formsConfig.paths.sidecarDb }
          : {}),
      env: process.env,
      homeDir: homedir(),
      cwd: process.cwd(),
      exists: existsSync,
    });
    const sourcePath = explicitDb ?? resolvedForms.sourceDbPath;
    // (artifactSelections parsed above, before config I/O; paths
    // stay in launch configuration only — never in DTOs/logs.)
    await serveFormsCommand({
      sidecarPath: resolvedForms.sidecarDbPath,
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      sourceConfigured: sourcePath !== undefined,
      port,
      ...(formsConfig.identity !== undefined ? { identityRaw: formsConfig.identity } : {}),
      ...(formsConfig.retention !== undefined ? { retention: formsConfig.retention } : {}),
      ...(formsConfig.privacy !== undefined ? { privacy: formsConfig.privacy } : {}),
      ...(artifactSelections.length > 0 ? { artifactSelections } : {}),
    });
    return;
  }

  // Unknown commands are rejected BEFORE openCli: a typo must
  // never create/open a sidecar as a side effect of failing.
  const KNOWN_COMMANDS = new Set([
    "doctor", "ingest", "catalog", "price", "tariff", "plan", "sync",
    "reconcile", "report", "compare", "signals", "journal", "outcome",
    "recommend", "backup", "delete-all", "import", "export",
  ]);
  if (!KNOWN_COMMANDS.has(command)) {
    fail("unknown command");
  }

  const { opened, deviceId, sourceDbPath, config, staleMs } = openCli(args);
  try {
    if (command === "ingest") {
      if (sourceDbPath === undefined) fail("ingest: source database not found (see doctor)");
      const report = runIngest({
        reader: new OpencodeDbReader(sourceDbPath as string),
        database: opened.database,
        store: opened.store,
        deviceId,
        options: {
          dryRun: hasFlag(args, "dry-run"),
          fullResync: hasFlag(args, "full-audit"),
          chunkSize: Number(flag(args, "chunk") ?? config.ingest?.chunkSize ?? 500),
          tailRecheck: Number(flag(args, "tail") ?? config.ingest?.tailRecheck ?? 300),
          ...(config.retention?.rawDataDays !== undefined
            ? { rawDataRetentionDays: config.retention.rawDataDays } : {}),
        },
      });
      print(report);
      return;
    }

    if (command === "catalog") {
      if (sub === "fetch") {
        const sourceKind = (flag(args, "source") ?? "go") as "go" | "zen" | "modelsdev";
        if (!["go", "zen", "modelsdev"].includes(sourceKind)) fail(`catalog: unknown source ${sourceKind}`);
        const now = Date.now();
        const snapshot = await fetchCatalogSnapshot({
          sourceKind,
          ...(flag(args, "url") !== undefined
            ? { url: flag(args, "url") }
            : config.catalogs?.[sourceKind] !== undefined
              ? { url: config.catalogs[sourceKind] }
              : {}),
          fetchedAtMs: now,
        });
        const diff = opened.database.transaction((tx) => {
          const existing = opened.store.listSnapshots(tx).filter((s) => s.sourceKind === sourceKind);
          const prev = existing[existing.length - 1];
          const inserted = opened.store.saveSnapshot(tx, snapshot);
          // On content dedupe the stored snapshot keeps its original
          // id (fetched_at refreshed): report the stored id.
          const storedId = inserted
            ? snapshot.id
            : existing.find((s) => s.contentHash === snapshot.contentHash)?.id ??
              snapshot.id;
          return {
            inserted,
            snapshotId: storedId,
            diff: prev !== undefined ? diffSnapshots(prev, snapshot) : null,
          };
        });
        print({
          sourceKind,
          models: snapshot.models.length,
          contentHash: snapshot.contentHash,
          stale: isSnapshotStale(snapshot, now, staleMs),
          ...diff,
        });
        return;
      }
      if (sub === "list" || sub === undefined) {
        const snapshots = opened.database.transaction((tx) => ({
          active: opened.store.listSnapshots(tx), archived: opened.store.listArchivedSnapshots(tx),
        }));
        print([...snapshots.active.map((s) => ({ s, trust: "active" })), ...snapshots.archived.map((s) => ({ s, trust: "archived" }))].map(({ s, trust }) => ({
          id: s.id, sourceKind: s.sourceKind, fetchedAtMs: s.fetchedAtMs,
          models: s.models.length, stale: isSnapshotStale(s, Date.now(), staleMs), trust,
        })));
        return;
      }
      if (sub === "trust") {
        const id = flag(args, "snapshot");
        if (id === undefined) fail("catalog trust: --snapshot <id> is required");
        const snapshot = opened.database.transaction((tx) => opened.store.trustSnapshot(tx, id));
        print({ activated: { id: snapshot.id, sourceKind: snapshot.sourceKind, fetchedAtMs: snapshot.fetchedAtMs, models: snapshot.models.length } });
        return;
      }
      fail(`catalog: unknown subcommand ${sub ?? ""}`);
    }

    if (command === "price") {
      const data = opened.database.transaction((tx) => ({
        snapshots: opened.store.listSnapshots(tx),
        plans: opened.store.listPlans(tx),
      }));
      print(runPricing({
        database: opened.database, store: opened.store,
        snapshots: data.snapshots, plans: data.plans,
        retroactive: hasFlag(args, "retroactive"),
        fallback: hasFlag(args, "fallback"),
        reprice: hasFlag(args, "reprice"),
      }));
      return;
    }

    if (command === "tariff" && sub === "report") {
      const revisionId = flag(args, "revision");
      if (revisionId === undefined) fail("tariff report: --revision is required");
      const asOfRaw = flag(args, "as-of");
      const asOfMs = asOfRaw !== undefined ? Date.parse(asOfRaw) : Date.now();
      if (!Number.isFinite(asOfMs)) fail("tariff report: --as-of must be an ISO timestamp");
      const clock = flag(args, "clock") === "recorded" ? "recorded" : "accepted";
      const callTimeRaw = flag(args, "call-time");
      const callTimeMs = callTimeRaw !== undefined ? Date.parse(callTimeRaw) : undefined;
      if (callTimeRaw !== undefined && !Number.isFinite(callTimeMs)) {
        fail("tariff report: --call-time must be an ISO timestamp");
      }
      const data = opened.database.transaction((tx) =>
        opened.store.tariffReportInputs(tx, revisionId as string, asOfMs),
      );
      const report = buildTariffReportFromInputs({
        revisionId: revisionId as string,
        asOfMs,
        clock,
        inputs: data,
        ...(callTimeMs !== undefined ? { callTimeMs } : {}),
      });
      print(report);
      return;
    }

    if (command === "tariff" && sub === "approve") {
      const ruleId = flag(args, "rule");
      if (ruleId === undefined) fail("tariff approve: --rule is required");
      const asOfRaw = flag(args, "as-of");
      const acceptedAtMs = asOfRaw !== undefined ? Date.parse(asOfRaw) : Date.now();
      // Date.parse accepts pre-epoch dates: the acceptance clock must
      // stay a non-negative safe integer like every stored fact time.
      if (!Number.isSafeInteger(acceptedAtMs) || acceptedAtMs < 0) {
        fail("tariff approve: --as-of must be a non-negative ISO timestamp");
      }
      const now = Date.now();
      const dryRun = hasFlag(args, "dry-run");
      const result = opened.database.transaction((tx) => {
        const rules = opened.store.listRuleAssertions(tx);
        const target = rules.find((r) => r.id === ruleId);
        if (target === undefined) fail(`tariff approve: rule ${ruleId} not found`);
        if (target.status !== "imported_unverified") {
          fail(`tariff approve: rule ${ruleId} is ${target.status ?? "active"}, not imported_unverified`);
        }
        validateImportedTariffRule(target);
        const already = rules.find((r) => r.supersedes === target.id && r.status === "active");
        if (already !== undefined) fail(`tariff approve: rule ${ruleId} is already approved by ${already.id}`);
        // Rule rows are immutable: approval is a NEW active assertion
        // that supersedes the imported one, keeping the history.
        const id = createUlid(now, randomBytes(10));
        const assertion = {
          id,
          category: target.category,
          ...(target.scopeJson !== undefined ? { scopeJson: target.scopeJson } : {}),
          ...(target.valueJson !== undefined ? { valueJson: target.valueJson } : {}),
          ...(target.effectiveFromMs !== undefined ? { effectiveFromMs: target.effectiveFromMs } : {}),
          ...(target.effectiveToMs !== undefined ? { effectiveToMs: target.effectiveToMs } : {}),
          recordedAtMs: now,
          acceptedAtMs,
          supersedes: target.id,
          ruleFormat: target.ruleFormat,
          interpreterStamp: target.interpreterStamp,
          evidenceJson: JSON.stringify([{
            kind: "local_approval", approvedRuleId: target.id, approvedAtMs: acceptedAtMs,
          }]),
          status: "active",
        };
        // Validate the row this command actually creates, not only the
        // imported source row.
        validateImportedTariffRule(assertion);
        if (!dryRun) opened.store.insertRuleAssertion(tx, assertion);
        return {
          approvedRuleId: target.id,
          assertionId: id,
          dryRun,
          category: target.category,
          effectiveFromMs: target.effectiveFromMs ?? null,
          effectiveToMs: target.effectiveToMs ?? null,
        };
      });
      print(result);
      return;
    }

    if (command === "plan" && sub === "set") {
      const tier = flag(args, "tier") ?? "go";
      const provider = flag(args, "provider")?.trim() ?? "opencode-go";
      if (provider === "") fail("plan set: --provider must not be empty");
      const kindRaw = flag(args, "kind") ?? "subscription";
      if (kindRaw !== "subscription" && kindRaw !== "free_period") {
        fail("plan set: --kind must be subscription|free_period");
      }
      // A free period costs 0/month by definition; $20 is only the
      // paid-subscription default when no price is given explicitly.
      const priceUsd =
        flag(args, "monthly-price-usd") ?? (kindRaw === "free_period" ? "0" : "20");
      const anchorRaw = flag(args, "anchor");
      const now = Date.now();
      const effectiveFromRaw = flag(args, "effective-from");
      const effectiveFromMs =
        effectiveFromRaw !== undefined ? Date.parse(effectiveFromRaw) : now;
      if (!Number.isFinite(effectiveFromMs)) {
        fail("plan set: --effective-from must be an ISO timestamp");
      }
      const effectiveToRaw = flag(args, "effective-to");
      const effectiveToMs =
        effectiveToRaw !== undefined ? Date.parse(effectiveToRaw) : undefined;
      if (effectiveToMs !== undefined && !Number.isFinite(effectiveToMs)) {
        fail("plan set: --effective-to must be an ISO timestamp");
      }
      if (
        effectiveToMs !== undefined &&
        (effectiveToMs as number) <= (effectiveFromMs as number)
      ) {
        fail("plan set: --effective-to must be after --effective-from");
      }
      let denominatorsByModelUsdMicros: Record<string, bigint> | undefined;
      const denominatorsRaw = flag(args, "denominators");
      if (denominatorsRaw !== undefined) {
        denominatorsByModelUsdMicros = {};
        for (const pair of denominatorsRaw.split(",")) {
          const eq = pair.indexOf("=");
          const modelId = eq > 0 ? pair.slice(0, eq).trim() : "";
          const usd = eq > 0 ? pair.slice(eq + 1).trim() : "";
          if (modelId === "" || usd === "") {
            fail(`plan set: --denominators entry ${JSON.stringify(pair)} must be model=USD`);
          }
          if (denominatorsByModelUsdMicros[modelId] !== undefined) {
            fail(`plan set: duplicate denominator for model ${modelId}`);
          }
          try {
            denominatorsByModelUsdMicros[modelId] = BigInt(
              parseSubscriptionPriceUsd(usd),
            );
          } catch {
            fail(`plan set: denominator for ${modelId} must be a decimal dollar amount (max 6 fractional digits)`);
          }
        }
      }
      if (anchorRaw === undefined) {
        fail("plan set: --anchor <provider monthly resetsAt ISO> is required (no silent default window)");
      }
      const anchorMs = Date.parse(anchorRaw as string);
      if (!Number.isFinite(anchorMs)) fail("plan set: --anchor must be an ISO timestamp from the provider resetsAt");
      const rollingAnchorRaw = flag(args, "rolling-anchor");
      const rollingAnchorMs =
        rollingAnchorRaw !== undefined ? Date.parse(rollingAnchorRaw) : anchorMs;
      if (!Number.isFinite(rollingAnchorMs)) {
        fail("plan set: --rolling-anchor must be an ISO timestamp (provider rolling resetsAt)");
      }
      const capFlag = (name: string, fallback: number): number => {
        const raw = flag(args, name);
        if (raw === undefined) return fallback;
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0 || value > 100) {
          fail(`plan set: --${name} must be a percent in (0, 100]`);
        }
        return value;
      };
      const lengthFlag = (name: string, fallback: number): number => {
        const raw = flag(args, name);
        if (raw === undefined) return fallback;
        const value = Number(raw);
        if (!Number.isFinite(value) || value <= 0) {
          fail(`plan set: --${name} must be a positive number`);
        }
        return value;
      };
      const rollingCap = capFlag("rolling-cap", 20);
      const weeklyCap = capFlag("weekly-cap", 50);
      const monthlyCap = capFlag("monthly-cap", 100);
      const rollingLengthMs = Math.round(lengthFlag("rolling-hours", 5) * 3600_000);
      const weeklyLengthMs = Math.round(lengthFlag("weekly-days", 7) * 86400_000);
      let monthlyPriceUsdMicros: ReturnType<typeof parseSubscriptionPriceUsd>;
      try {
        monthlyPriceUsdMicros = parseSubscriptionPriceUsd(priceUsd);
      } catch {
        fail("plan set: --monthly-price-usd must be a decimal dollar amount (max 6 fractional digits)");
      }
      if (kindRaw === "free_period" && monthlyPriceUsdMicros !== 0n) {
        fail("plan set: --kind free_period requires a zero monthly price (omit --monthly-price-usd or pass 0)");
      }
      // Upsert: one plan per provider/tier; each set appends a version.
      const existing = opened.database
        .transaction((tx) => opened.store.listPlans(tx))
        .find((p) => p.providerId === provider && p.tierKey === tier);
      const planId = existing?.id ?? createUlid(now, randomBytes(10));
      const nextVersion =
        existing !== undefined && existing.versions.length > 0
          ? Math.max(...existing.versions.map((v) => v.version)) + 1
          : 1;
      const versionId = createUlid(now, randomBytes(10));
      const plan: Plan = {
        id: planId,
        providerId: provider,
        tierKey: tier,
        versions: [{
          id: versionId,
          version: nextVersion,
          monthlyPriceUsdMicros: monthlyPriceUsdMicros as Plan["versions"][number]["monthlyPriceUsdMicros"],
          effectiveFromMs: effectiveFromMs as number,
          ...(effectiveToMs !== undefined ? { effectiveToMs: effectiveToMs as number } : {}),
          kind: kindRaw,
          tierKey: tier,
          ...(denominatorsByModelUsdMicros !== undefined
            ? { denominatorsByModelUsdMicros }
            : {}),
          windows: [
            { key: "rolling", kind: "fixed", lengthMs: rollingLengthMs, anchorMs: rollingAnchorMs as number, capPercent: rollingCap },
            { key: "weekly", kind: "fixed", lengthMs: weeklyLengthMs, anchorMs: mondayAnchorMs(effectiveFromMs as number), capPercent: weeklyCap },
            { key: "monthly", kind: "calendarMonthly", anchorMs: anchorMs as number, capPercent: monthlyCap },
          ],
        }],
      };
      const saved = opened.database.transaction((tx) => opened.store.savePlan(tx, plan));
      if (!saved) {
        fail(`plan set: version ${nextVersion} already exists for ${tier} (not saved)`);
      }
      print({
        planId, planVersionId: versionId, version: nextVersion, tier, provider,
        kind: kindRaw, effectiveFromMs, effectiveToMs: effectiveToMs ?? null,
      });
      return;
    }

    const syncCatalogFailed: string[] = [];

    if (command === "sync") {
      if (sourceDbPath === undefined) fail("sync: source database not found (see doctor)");
      const progress = (msg: string) => process.stderr.write(`${JSON.stringify({ sync: msg })}\n`);
      progress("ingest");
      const ingestReport = runIngest({
        reader: new OpencodeDbReader(sourceDbPath as string),
        database: opened.database, store: opened.store, deviceId,
        options: {
          dryRun: hasFlag(args, "dry-run"),
          fullResync: hasFlag(args, "full-audit"),
          ...(config.retention?.rawDataDays !== undefined
            ? { rawDataRetentionDays: config.retention.rawDataDays } : {}),
        },
      });
      if (ingestReport.revocationWarning !== undefined) {
        progress(`ingest warning: ${ingestReport.revocationWarning}`);
      }
      progress("catalog");
      if (hasFlag(args, "dry-run")) {
        progress("dry-run: catalog fetch and pricing skipped");
      } else {
      // Refresh every source that is missing or stale (Go + Zen +
      // models.dev for BYOK), best-effort per source.
      const snapshotsBefore = opened.database.transaction((tx) =>
        opened.store.listSnapshots(tx),
      );
      for (const sourceKind of ["go", "zen", "modelsdev"] as const) {
        const latest = snapshotsBefore
          .filter((s) => s.sourceKind === sourceKind)
          .at(-1);
        if (latest !== undefined && !isSnapshotStale(latest, Date.now(), staleMs)) {
          continue;
        }
        try {
          const snapshot = await fetchCatalogSnapshot({
            sourceKind, fetchedAtMs: Date.now(),
          });
          opened.database.transaction((tx) => opened.store.saveSnapshot(tx, snapshot));
          progress(`catalog ${sourceKind} fetched (${snapshot.models.length} models)`);
        } catch (err) {
          syncCatalogFailed.push(sourceKind);
          progress(`catalog ${sourceKind} fetch failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const snapsAfter = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      const staleAfter = snapsAfter
        .filter((s) => isSnapshotStale(s, Date.now(), staleMs))
        .map((s) => s.sourceKind);
      const missingAfter = (["go", "zen", "modelsdev"] as const).filter(
        (k) => !snapsAfter.some((s) => s.sourceKind === k),
      );
      if (staleAfter.length > 0 || missingAfter.length > 0) {
        progress(
          `catalog stale/missing after refresh: stale=[${[...new Set(staleAfter)].join(",")}] missing=[${missingAfter.join(",")}]`,
        );
      }
      progress("price");
      const snapshotsAll = opened.database.transaction((tx) => opened.store.listSnapshots(tx));
      const plansAll = opened.database.transaction((tx) => opened.store.listPlans(tx));
      const pricedBefore = opened.database.transaction((tx) =>
        opened.store.countCostRows(tx, "priced"),
      );
      runPricing({
        database: opened.database, store: opened.store,
        snapshots: snapshotsAll, plans: plansAll,
        retroactive: pricedBefore === 0,
      });
      progress("signals");
      if (hasFlag(args, "no-signals")) {
        progress("signals skipped (--no-signals)");
      } else if (sourceDbPath !== undefined) {
        try {
          const report = runSignalsCompute(opened, sourceDbPath, deviceId);
          progress(
            `signals computed (inserted ${report.inserted}; user text anomalies ${report.userTextAnomalies})`,
          );
        } catch (err) {
          progress(`signals compute failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      }
      progress("reconcile");
      // Fall through into the reconcile block below.
    }

    if (command === "reconcile" || command === "report" || command === "sync") {
      const now = Date.now();
      const data = opened.database.transaction((tx) => ({
        facts: opened.store.listPricedFacts(tx, generationFilter(args)),
        snapshots: opened.store.listSnapshots(tx),
        plans: opened.store.listPlans(tx),
        pricedRows: opened.store.countCostRows(tx, "priced"),
        partialRows: opened.store.countCostRows(tx, "partial"),
        unpricedRevisions: opened.store.countUnpricedRevisions(tx),
        partialRevisions: opened.store.countPartialRevisions(tx),
        unpricedByProvider: opened.store.countUnpricedByProvider(tx),
        partialByProvider: opened.store.countPartialByProvider(tx),
      }));
      // Latest plan version effective now for the Go provider:
      // report denominators/reconcile are Go-scoped, so another
      // provider's more recent plan must never supply the tier.
      const { tier, tierAssumed, version } = resolveReportTier(
        data.plans, flag(args, "tier"), now,
      );
      const coverage: Coverage = {
        devicesIncluded: [...new Set(data.facts.map((fact) => fact.deviceId))].sort(),
        complete: hasFlag(args, "coverage-complete"),
      };
      let provider: ProviderUsageSnapshot | undefined;
      const usageFile = flag(args, "usage-file");
      if (usageFile !== undefined) {
        provider = JSON.parse(readFileSync(usageFile, "utf8")) as ProviderUsageSnapshot;
      } else {
        // Key resolution (shared with the plugin): explicit env
        // first, then the owner's local OpenCode credential store,
        // scoped to the default official endpoint. The token is
        // never printed; only presence is used here.
        const resolvedKey = resolveGoUsageApiKey({
          config: {
            ...(config.usage?.goUrl !== undefined ? { goUrl: config.usage.goUrl } : {}),
            ...(config.usage?.apiKeyEnv !== undefined ? { apiKeyEnv: config.usage.apiKeyEnv } : {}),
          },
          env: process.env,
          ...(sourceDbPath !== undefined ? { sourceDbPath } : {}),
        });
        const apiKey = resolvedKey.apiKey;
        if (apiKey !== undefined && apiKey !== "") {
          provider = await fetchGoUsage({
            apiKey,
            capturedAtMs: now,
            ...(config.usage?.goUrl !== undefined ? { url: config.usage.goUrl } : {}),
          });
        }
      }

      // Window specs: stored plan wins; otherwise derive grids from
      // provider resetsAt (labelled); otherwise all-history (labelled).
      const resetsByKey: Record<string, number | undefined> = {};
      for (const w of provider?.windows ?? []) resetsByKey[w.key] = w.resetsAtMs;
      const { specs, basis } = buildReportWindowSpecs({
        version, resetsByKey,
        hasProviderSnapshot: provider !== undefined,
        nowMs: now,
      });

      const computedByWindow: Record<string, bigint> = {};
      const windowRows: Array<Record<string, unknown>> = [];
      const paces: ReturnType<typeof windowPace>[] = [];
      let monthlyShares: ReturnType<typeof computedModelShares> = [];
      let monthlyTotal = 0n;
      let monthlyInterval = { startMs: 0, endMs: Number.MAX_SAFE_INTEGER };
      const monthlyBasisCounts: Record<string, number> = {};
      let monthlyExcludedFromQuota = 0;
      let monthlyFullFacts = 0;
      let monthlyPartialFacts = 0;
      let monthlyShareContributors = 0;
      let monthlyPartialKnownExact = 0n;
      let monthlyUnknownTokens: ReturnType<typeof summarizeUnknownLines> = [];
      for (const spec of specs) {
        const interval =
          basis === "all_history_no_plan"
            ? { startMs: 0, endMs: Number.MAX_SAFE_INTEGER }
            : windowInterval(spec, now);
        const windowFacts = data.facts.filter(
          (f) => f.timestampMs >= interval.startMs && f.timestampMs < interval.endMs,
        );
        const shares = computedModelShares({ facts: windowFacts, snapshots: data.snapshots, tierKey: tier, plans: data.plans });
        const monthlyShareTotal = totalComputedShare(shares);
        const windowPercent = windowPercentFromMonthlyShare(monthlyShareTotal, spec.capPercent);
        computedByWindow[spec.key] = windowPercent;
        const points = windowFacts.flatMap((f) => {
          const share = factQuotaShareScaled(f, data.snapshots, tier, data.plans);
          return share === undefined
            ? []
            : [{ timestampMs: f.timestampMs, sharePercentScaled: share }];
        });
        const pace = windowPace({
          spec, atMs: now, usage: points,
          ...(basis === "all_history_no_plan" ? { intervalOverride: interval } : {}),
        });
        paces.push(pace);
        if (spec.key === "monthly") {
          monthlyShares = shares;
          monthlyTotal = monthlyShareTotal;
          monthlyInterval = interval;
          monthlyExcludedFromQuota = countExcludedFromQuota(windowFacts, data.snapshots, tier, data.plans);
          for (const f of windowFacts) {
            monthlyBasisCounts[f.pricingBasis] = (monthlyBasisCounts[f.pricingBasis] ?? 0) + 1;
            if (f.completeness === "partial") {
              monthlyPartialFacts++;
              monthlyPartialKnownExact += f.knownExactScaledUsd;
            } else {
              monthlyFullFacts++;
            }
          }
          monthlyUnknownTokens = summarizeUnknownLines(windowFacts);
          monthlyShareContributors = points.length;
        }
        windowRows.push({
          key: spec.key,
          interval,
          capPercent: spec.capPercent,
          computedPercentScaled: windowPercent,
          monthlySharePercentScaled: monthlyShareTotal,
          pace: {
            capUsedPercentScaled: pace.capUsedPercentScaled,
            minutesToReset: pace.minutesToReset,
            ...(pace.minutesToExhaustionAtPace !== undefined
              ? { minutesToExhaustionAtPace: pace.minutesToExhaustionAtPace }
              : {}),
          },
        });
      }
      const tightest = tightestWindow(paces);

      // No priced facts (or zero computed quota share) while unpriced
      // revisions exist is NOT zero consumption: suppress the
      // estimated residual (it would read as ~full remaining
      // allowance) and warn prominently instead.
      // Suppress estimated residual whenever nothing actually
      // contributed quota share while coverage is incomplete:
      // unpriced revisions exist, OR the selected facts are partial,
      // OR no selected fact contributes any share at all (e.g. only
      // fallback estimates, or an at-time partial selected over a
      // full retroactive row — unpricedRevisions may be 0 there).
      const noPricedFactsAvailable =
        monthlyTotal === 0n &&
        (data.unpricedRevisions > 0 ||
          monthlyPartialFacts > 0 ||
          (monthlyFullFacts + monthlyPartialFacts > 0 && monthlyShareContributors === 0));
      const estimatedResidual = noPricedFactsAvailable
        ? []
        : [residualEstimated({ computedUsedPercentScaled: monthlyTotal, coverage, atMs: now })];
      const residual = provider !== undefined
        ? [
            residualFromProvider({ provider, windowKey: "monthly", coverage }),
            ...estimatedResidual,
          ]
        : estimatedResidual;
      if (provider !== undefined && !hasFlag(args, "dry-run")) {
        opened.database.transaction((tx) =>
          opened.store.saveResidualObservation(tx, {
            id: createUlid(now, randomBytes(10)),
            accountScope: "opencode-go",
            kind: "observed",
            observedAtMs: now,
            payloadJson: JSON.stringify(provider),
          }),
        );
      }
      const windowReconcile =
        provider !== undefined
          ? reconcileWindows({ computedByWindow, provider, coverage })
          : [];
      for (const row of windowRows) {
        const match = windowReconcile.find((r) => r.windowKey === row["key"]);
        if (match !== undefined) {
          if (match.providerPercentScaled !== undefined) row["providerPercentScaled"] = match.providerPercentScaled;
          if (match.providerPercentLowerScaled !== undefined) {
            row["providerPercentLowerScaled"] = match.providerPercentLowerScaled;
            row["providerPercentUpperExclusiveScaled"] = match.providerPercentUpperExclusiveScaled;
          }
          if (match.diffPercentScaled !== undefined) row["diffPercentScaled"] = match.diffPercentScaled;
          if (match.withinTolerance !== undefined) row["withinTolerance"] = match.withinTolerance;
          // Provisional labelling is summarized once at top level
          // (reconcileSummary) instead of repeated on every row.
        }
      }
      const topShares = monthlyShares.slice(0, 5);
      const topTotal = totalComputedShare(topShares);
      const provisionalWindows = windowReconcile.filter((r) => r.provisional === true).length;
      const toleranceVerdict = !coverage.complete
        ? "provisional"
        : windowReconcile.some((r) => r.withinTolerance === false)
          ? "breach"
          : windowReconcile.some((r) => r.withinTolerance === true)
            ? "within"
            : "none";
      // List-USD spend by provider (all priced facts in the monthly
      // window): Go quota shares above are derived from the same
      // native costs; Zen/BYOK spend is visible here in balance USD.
      const listByProvider = new Map<
        string,
        {
          scaled: bigint;
          facts: number;
          freeFacts: number;
          partialFacts: number;
          partialKnownScaled: bigint;
          partialFactList: Array<(typeof data.facts)[number]>;
        }
      >();
      for (const f of data.facts) {
        if (f.timestampMs < monthlyInterval.startMs || f.timestampMs >= monthlyInterval.endMs) continue;
        if (f.providerId === undefined) continue; // zero-usage rows: no spend to show
        const entry =
          listByProvider.get(f.providerId) ??
          { scaled: 0n, facts: 0, freeFacts: 0, partialFacts: 0, partialKnownScaled: 0n, partialFactList: [] };
        if (f.completeness === "partial") {
          entry.partialFacts++;
          entry.partialKnownScaled += f.knownExactScaledUsd;
          entry.partialFactList.push(f);
        } else {
          entry.scaled += f.exactScaledUsd;
          entry.facts++;
          if (f.exactScaledUsd === 0n) entry.freeFacts++;
        }
        listByProvider.set(f.providerId, entry);
      }
      const listUsdByProvider = [...listByProvider.entries()]
        .sort((a, b) => (a[1].scaled === b[1].scaled ? 0 : a[1].scaled > b[1].scaled ? -1 : 1))
        .map(([providerId, v]) => ({
          providerId,
          pricedFacts: v.facts,
          freePricedFacts: v.freeFacts,
          reasoningPolicyStatus: policyForProvider(providerId).reasoningStatus,
          usdMicrosRounded: exactScaledToUsdMicrosRounded(v.scaled).toString(),
          ...(v.partialFacts > 0
            ? {
                partialPricedFacts: v.partialFacts,
                partialKnownUsdMicrosRounded: exactScaledToUsdMicrosRounded(v.partialKnownScaled).toString(),
                unknownTokens: summarizeUnknownLines(v.partialFactList),
              }
            : {}),
        }));
      print({
        tier,
        ...(tierAssumed ? { tierAssumed: true } : {}),
        reconcileSummary: {
          coverageComplete: coverage.complete,
          provisionalWindows,
          toleranceVerdict,
        },
        catalogStatus: {
          stale: [
            ...new Set(
              data.snapshots
                .filter((s) => isSnapshotStale(s, now, staleMs))
                .map((s) => s.sourceKind),
            ),
          ],
          missing: (["go", "zen", "modelsdev"] as const).filter(
            (k) => !data.snapshots.some((s) => s.sourceKind === k),
          ),
          failed: syncCatalogFailed,
        },
        ...(Object.keys(catalogProviderAliasesApplied()).length > 0
          ? { providerAliasesApplied: { ...catalogProviderAliasesApplied() } }
          : {}),
        basis,
        coverage,
        tightestWindowKey: tightest?.spec.key ?? null,
        windows: windowRows,
        ...(noPricedFactsAvailable
          ? { warning: `computed quota consumption unavailable: no priced facts contribute share for this window while coverage is incomplete (partialRevisions=${data.partialRevisions}, unknownRevisions=${data.unpricedRevisions - data.partialRevisions}, monthlyPartialFacts=${monthlyPartialFacts}, monthlyShareContributors=${monthlyShareContributors}); estimated residual suppressed` }
          : {}),
        computedMonthlyPercentScaled: monthlyTotal,
        topModelShares: topShares,
        listUsdByProvider,
        otherModelsPercentScaled: monthlyTotal - topTotal,
        modelCount: monthlyShares.length,
        ...(hasFlag(args, "verbose") ? { modelShares: monthlyShares } : {}),
        pricingSummary: {
          pricedRows: data.pricedRows,
          partialRows: data.partialRows,
          unpricedRevisions: data.unpricedRevisions,
          partialRevisions: data.partialRevisions,
          unknownRevisions: data.unpricedRevisions - data.partialRevisions,
          unpricedByProvider: data.unpricedByProvider,
          partialByProvider: data.partialByProvider,
          catalogStale: data.snapshots.some((s) => isSnapshotStale(s, now, staleMs)),
          monthlyBasisCounts,
          monthlyCompletenessCounts: { full: monthlyFullFacts, partial: monthlyPartialFacts },
          ...(monthlyPartialFacts > 0
            ? {
                monthlyPartialFacts,
                monthlyPartialKnownUsdMicrosRounded:
                  exactScaledToUsdMicrosRounded(monthlyPartialKnownExact).toString(),
                monthlyUnknownTokens: monthlyUnknownTokens,
                partialNote:
                  "partial facts in the monthly window are excluded from computed shares, pace and list totals; their known sums are shown separately and never presented as message totals",
              }
            : {}),
          excludedFromQuotaFacts: monthlyExcludedFromQuota,
          ...(data.unpricedRevisions > 0
            ? { note: "unpriced and partial revisions are excluded from computed shares; strict-mode history needs price --retroactive" }
            : {}),
          ...((monthlyBasisCounts["retroactive_estimate"] ?? 0) > 0 ||
          (monthlyBasisCounts["fallback_assumption"] ?? 0) > 0
            ? {
                seriesNote:
                  "monthly shares include retroactive/fallback estimates — treat the comparison as an estimate, not proven drift",
              }
            : {}),
        },
        ...(provider !== undefined ? {} : { provider: null }),
        residual,
      });
      return;
    }

    if (command === "compare") {
      const providerFilter = flag(args, "provider")?.trim();
      if (providerFilter === "") fail("compare: --provider must not be empty");
      const data = opened.database.transaction((tx) => ({
        facts: opened.store.listPricedFacts(tx, generationFilter(args)),
        snapshots: opened.store.listSnapshots(tx),
        plans: opened.store.listPlans(tx),
      }));
      const tokensByRevision = opened.database.transaction((tx) =>
        opened.store.listTokenCountsByRevision(
          tx,
          data.facts.map((f) => f.revisionId),
        ),
      );
      const tokensOf = new Map<string, Array<{ kind: string; unit: string; count: bigint }>>();
      for (const row of tokensByRevision) {
        const key = `${row.revisionId}|${row.normVersion}`;
        const list = tokensOf.get(key) ?? [];
        list.push({ kind: row.kind, unit: row.unit, count: row.count });
        tokensOf.set(key, list);
      }
      const eras = comparePlanEras({
        facts: data.facts,
        snapshots: data.snapshots,
        tierKey: flag(args, "tier") ?? "go",
        plans: data.plans,
        ...(providerFilter !== undefined ? { providerId: providerFilter } : {}),
      });
      const modelEras = compareModelEras({
        facts: data.facts.map((f) => ({
          ...f,
          // Exact-norm tokens only: absence under the fact's own norm
          // is a confirmed zero for that generation, never a reason to
          // borrow another generation's token counts.
          tokens:
            f.normVersion !== undefined
              ? (tokensOf.get(`${f.revisionId}|${f.normVersion}`) ?? [])
              : [],
        })),
        snapshots: data.snapshots,
        ...(providerFilter !== undefined ? { providerId: providerFilter } : {}),
      });
      const attributedFacts = eras
        .filter((e) => e.kind !== "unknown")
        .reduce((sum, e) => sum + e.facts, 0);
      const unattributedFacts = eras
        .filter((e) => e.kind === "unknown")
        .reduce((sum, e) => sum + e.facts, 0);
      print({
        summary: {
          planAttributedFacts: attributedFacts,
          planUnattributedFacts: unattributedFacts,
          note: "unattributed facts were priced before any covering plan episode was recorded (or belong to providers without subscription plans); record episodes before pricing their history",
        },
        eras,
        modelEras,
        note: "eras: owner's entitlement episodes (free trial vs paid subscription) with own-denominator quota shares and labelled counterfactual shares; modelEras: the model's own free launch era vs paid era by catalog snapshot, token totals are the consumption metric and counterfactualUsdMicrosRounded prices free-era tokens at the latest paid snapshot's base rates (estimate, never stored spend); estimatedListUsdMicrosRounded portions are retroactive/fallback estimates, never actual spend; partialFacts/partialKnown* buckets are known-lines sums of partially priced facts (unknown token kinds listed in unknownTokens), never included in totals, quota or actual spend; list-USD figures are list-price equivalents, not subscription price",
      });
      return;
    }

    if (command === "signals" && sub === "compute") {
      if (sourceDbPath === undefined) fail("signals compute: source database not found (see doctor)");
      const report = runSignalsCompute(opened, sourceDbPath as string, deviceId, {
        dryRun: hasFlag(args, "dry-run"),
      });
      print({ signals: report });
      return;
    }

    if (command === "journal" && sub === "record") {
      const providerId = flag(args, "provider")?.trim();
      const modelId = flag(args, "model")?.trim();
      if (!providerId || !modelId) {
        fail("journal record: --provider and --model are required");
      }
      const id = createUlid(Date.now(), randomBytes(10));
      const variant = flag(args, "variant");
      const taskClass = flag(args, "task-class");
      const inserted = opened.database.transaction((tx) =>
        opened.store.insertDecisionEvent(tx, {
          id,
          shownAtMs: Date.now(),
          deviceId,
          ...(flag(args, "message-id") !== undefined ? { messageId: flag(args, "message-id") } : {}),
          ...(flag(args, "session-id") !== undefined ? { sessionId: flag(args, "session-id") } : {}),
          providerId: providerId as string,
          modelId: modelId as string,
          ...(variant !== undefined ? { variant } : {}),
          ...(taskClass !== undefined ? { taskClass } : {}),
          recommendationJson: JSON.stringify({
            providerId, modelId, variant: variant ?? null, taskClass: taskClass ?? null,
          }),
          ...(flag(args, "reaction") !== undefined ? { reaction: flag(args, "reaction") } : {}),
          source: flag(args, "source") === "automatic" ? "automatic" : "manual",
          ...(flag(args, "reason") !== undefined ? { reason: flag(args, "reason") } : {}),
        }),
      );
      print({ recorded: inserted, id });
      return;
    }

    if (command === "journal" && (sub === "list" || sub === undefined)) {
      const limit = Number(flag(args, "limit") ?? 20);
      const events = opened.database.transaction((tx) => opened.store.listDecisionEvents(tx, limit));
      print({ events });
      return;
    }

    if (command === "outcome" && sub === "mark") {
      const providerId = flag(args, "provider")?.trim();
      const modelId = flag(args, "model")?.trim();
      const verdictRaw = flag(args, "verdict");
      if (!providerId || !modelId) {
        fail("outcome mark: --provider and --model are required");
      }
      if (verdictRaw !== "success" && verdictRaw !== "failure") {
        fail("outcome mark: --verdict success|failure is required");
      }
      const id = createUlid(Date.now(), randomBytes(10));
      const inserted = opened.database.transaction((tx) =>
        opened.store.recordOutcome(tx, {
          id,
          recordedAtMs: Date.now(),
          deviceId,
          ...(flag(args, "message-id") !== undefined ? { messageId: flag(args, "message-id") } : {}),
          ...(flag(args, "session-id") !== undefined ? { sessionId: flag(args, "session-id") } : {}),
          ...(flag(args, "decision-id") !== undefined ? { decisionId: flag(args, "decision-id") } : {}),
          providerId: providerId as string,
          modelId: modelId as string,
          ...(flag(args, "variant") !== undefined ? { variant: flag(args, "variant") } : {}),
          ...(flag(args, "task-class") !== undefined ? { taskClass: flag(args, "task-class") } : {}),
          verdict: verdictRaw,
          source: "manual",
          signal: "manual_mark",
          ...(flag(args, "reason") !== undefined ? { reason: flag(args, "reason") } : {}),
        }),
      );
      print({ recorded: inserted, id });
      return;
    }

    if (command === "recommend") {
      const { outcomes, snapshots } = opened.database.transaction((tx) => ({
        outcomes: opened.store.listOutcomes(tx, 100_001),
        snapshots: opened.store.listLatestSnapshots(tx),
      }));
      const outcomesTruncated = outcomes.length > 100_000;
      const taskFilter = flag(args, "task-class");
      const hostModelsRaw = flag(args, "host-models");
      const hostAllowedModels = hostModelsRaw === undefined
        ? undefined
        : hostModelsRaw.split(",").map((pair) => {
            const slash = pair.indexOf("/");
            const providerId = slash > 0 ? pair.slice(0, slash).trim() : "";
            const modelId = slash > 0 ? pair.slice(slash + 1).trim() : "";
            if (providerId === "" || modelId === "") {
              fail("recommend: --host-models entries must be provider/model");
            }
            return { providerId, modelId };
          });
      const { groups, deniedGroups, untaggedFailures } = computeHostRecommendations(outcomes, Date.now(), {
        snapshots,
        ...(config.privacy !== undefined ? { privacyLayers: [config.privacy] } : {}),
        ...(taskFilter !== undefined ? { taskClass: taskFilter } : {}),
        ...(hasFlag(args, "manual-only") ? { manualOnly: true } : {}),
        ...(hostAllowedModels !== undefined ? { hostAllowedModels } : {}),
      });
      const signalsComputedAt = opened.database.transaction((tx) =>
        opened.store.getMetaValue(tx, SIGNAL_COMPUTED_META_KEY),
      );
      print({
        autoSignals:
          signalsComputedAt !== undefined ? "collected" : "not_collected_yet",
        outcomesTruncated,
        groups,
        deniedGroups,
        untaggedFailures,
      });
      return;
    }

    if (command === "backup") {
      const out = flag(args, "out");
      if (out === undefined) fail("backup: --out <path.db> is required");
      if (existsSync(out as string)) {
        fail(`backup: refusing to overwrite existing file: ${out}`);
      }
      opened.store.backupTo(out as string);
      print({ backup: out });
      return;
    }

    if (command === "delete-all") {
      if (!hasFlag(args, "confirm")) {
        fail("delete-all: --confirm is required (this deletes all sidecar data; the source DB is untouched)");
      }
      const counts = opened.database.transaction((tx) => opened.store.deleteAllData(tx));
      opened.store.vacuum();
      print({ deleted: counts, vacuumed: true });
      return;
    }

    if (command === "import") {
      const file = flag(args, "file");
      if (file === undefined) fail("import: --file <envelope.json> is required");
      let envelope: ReturnType<typeof buildExportEnvelope>;
      try {
        envelope = JSON.parse(readFileSync(file as string, "utf8")) as typeof envelope;
      } catch {
        fail(`import: cannot read envelope ${file}`);
      }
      const typed = envelope as unknown as ExportEnvelope;
      const ok = verifyExportEnvelope(
        typed,
        (text) => createHash("sha256").update(text).digest("hex"),
      );
      if (!ok) fail("import: envelope checksum mismatch (tampered or wrong schema version)");
      const payload = typed.payload as Record<string, unknown[]>;
      const counts = opened.database.transaction((tx) =>
        opened.store.importTables(tx, payload),
      );
      print({ imported: counts, sourceDeviceId: typed.deviceId, cursor: typed.cursor });
      return;
    }

    if (command === "export") {
      const out = flag(args, "out") ?? "modeltally-export.json";
      const payload = opened.database.transaction((tx) => opened.store.exportTables(tx));
      const state = opened.database.transaction((tx) =>
        opened.store.getIngestState(tx, deviceId),
      );
      const envelope = buildExportEnvelope({
        deviceId,
        cursor: String(state?.cursorRowid ?? 0),
        exportedAtMs: Date.now(),
        payload,
        hash: (text) => createHash("sha256").update(text).digest("hex"),
      });
      writeFileSync(out, JSON.stringify(envelope), "utf8");
      print({ out, payloadChecksum: envelope.payloadChecksum, schemaVersion: envelope.schemaVersion });
      return;
    }

    fail(`unknown command: ${command} (doctor|ingest|catalog|price|plan|reconcile|report|sync|compare|signals|export|import|backup|delete-all|journal|outcome|recommend|forms)`);
  } finally {
    opened.database.close();
  }
}

main().catch((err: unknown) => {
  fail(err instanceof Error ? err.message : String(err));
});
