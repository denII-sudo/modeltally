// Loopback-only, GET-only HTTP shell (design §2.2/§4.5): node:http,
// no framework, no CORS, Host/Origin validated against the actual
// bound port, framing denied, no-store on everything. The browser
// receives only DTO JSON plus the built static client from the same
// exact origin.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STATUS_SECTION_NAMES,
  type DimensionCode, type Section, type SidecarStatusData, type SourceStatusData,
  type StatusResponseData, type StatusSummaryData, type ViewEnvelope,
} from "./contract.js";
import {
  aggregateEnvelope, knownSection, makeError, makeUnknown, partialSection,
  unknownSection, validateViewEnvelope, wholeFailure,
} from "./envelope.js";
import type { ResourceCode } from "./messages.js";
import type { FormsReadPort } from "./read-facade.js";
import {
  isBoundedToken, parseModelCardSelectors, parseModelListSelectors, parsePlanSelectors,
  parseQuotaSelectors, parseRawQuery, parseRuleDetailSelectors, parseRulesListSelectors,
  parseSpendSelectors, parseStatusSelectors, parseTransferSelectors,
} from "./selectors.js";
import {
  artifactErrorSection, buildExportPreviewSection,
  type LoadedArtifact,
} from "./transfer.js";
import {
  buildFactDetail, buildQuota, buildRevisionDetail, buildSpendList,
  buildTariffSection, wrapDetail,
} from "./f1.js";
import { buildCatalogDetailSection, buildStatusSection } from "./f5.js";
import type { StatusReadInputs } from "./read-facade.js";
import type { StatusSectionName } from "./contract.js";
import { buildModelCard, buildModelList, modelCardExists } from "./f2.js";
import { buildPlan } from "./f4.js";
import { buildOverview } from "./overview.js";
import { buildRuleDetail, buildRulesList } from "./f3.js";

export interface FormsServerOptions {
  readonly readPort: FormsReadPort;
  readonly port?: number;
  readonly staticDir?: string;
  readonly now?: () => number;
  /** Launch-selected transfer artifacts, loaded once at startup. */
  readonly artifacts?: readonly LoadedArtifact[];
}

export interface StartedFormsServer {
  readonly server: Server;
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

/** Built client dir relative to this module (installed package, not cwd). */
export function resolveStaticDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Compiled: <pkg>/dist/packages/forms/src -> <pkg>/packages/forms/dist
    join(here, "..", "..", "..", "..", "packages", "forms", "dist"),
    // Source run: <pkg>/packages/forms/src -> <pkg>/packages/forms/dist
    join(here, "..", "..", "..", "packages", "forms", "dist"),
    // Inside the forms package itself.
    join(here, "..", "dist"),
    join(here, "..", "..", "dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "index.html"))) return resolve(candidate);
  }
  return undefined;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
}

function sendJson(res: ServerResponse, status: number, env: ViewEnvelope<unknown>): void {
  const body = JSON.stringify(env);
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body));
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.statusCode = status;
  setSecurityHeaders(res);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(text));
  res.end(text);
}

function hostAllowed(req: IncomingMessage, actualPort: number): boolean {
  const host = req.headers.host;
  if (typeof host !== "string" || host === "") return false;
  let hostname: string;
  let portPart: string | undefined;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end < 0) return false;
    hostname = host.slice(1, end);
    portPart = host[end + 1] === ":" ? host.slice(end + 2) : undefined;
  } else {
    // IPv6 literals must be bracketed in Host; an unbracketed
    // multi-colon value is malformed, never a host:port split.
    if ((host.match(/:/g) ?? []).length > 1) return false;
    const colon = host.lastIndexOf(":");
    if (colon >= 0) {
      hostname = host.slice(0, colon);
      portPart = host.slice(colon + 1);
    } else {
      hostname = host;
    }
  }
  const nameOk = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
  // Browsers send the explicit port for a non-default origin port.
  const portOk = portPart !== undefined && Number(portPart) === actualPort;
  return nameOk && portOk;
}

function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== "string") return false;
  // Same-origin browser requests echo scheme://Host exactly.
  return origin === `http://${req.headers.host ?? ""}`;
}

interface HandlerContext {
  readonly options: FormsServerOptions;
  readonly staticDir: string | undefined;
  readonly nowMs: () => number;
}

function failureEnvelope(
  ctx: HandlerContext,
  field: "host" | "origin" | "method" | "selector" | "section" | "id" | "from" | "to" | "asOf" | "clock" | "basis" | "provider" | "model" | "device" | "page" | "variant" | "taskClass" | "stored" | "inEffect" | "superseded" | "conflict" | "category" | "tier",
  code: "invalid_selector",
  nowMs: number,
): ViewEnvelope<unknown> {
  return wholeFailure(
    [makeUnknown("view", "request_failed")],
    makeError(code, { field }),
    { asOfMs: nowMs, generatedAtMs: nowMs, provenance: { sourceKinds: ["sidecar"] } },
  );
}

function notFoundEnvelope(ctx: HandlerContext, resource: ResourceCode, nowMs: number): ViewEnvelope<unknown> {
  void ctx;
  return wholeFailure(
    [makeUnknown("view", "request_failed")],
    makeError("not_found", { resource }),
    { asOfMs: nowMs, generatedAtMs: nowMs, provenance: { sourceKinds: ["sidecar"] } },
  );
}

function handleStatus(ctx: HandlerContext, rawSearch: string): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const opts = {
    asOfMs: nowMs, generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar", "local_config"] as const },
  };
  const parsed = parseRawQuery(rawSearch);
  if (!parsed.ok) {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: parsed.field }),
      opts,
    ) };
  }
  const selectors = parseStatusSelectors(parsed.params);
  if (selectors.kind === "invalid") {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: selectors.field }),
      opts,
    ) };
  }
  const readPort = ctx.options.readPort;
  // Lazy, isolated: a source/sidecar read failure must never take
  // down an unrelated requested section (only the requested data
  // is read at all).
  const lazySection = <T,>(dimension: DimensionCode, build: () => Section<T>): Section<T> => {
    try {
      return build();
    } catch {
      return unknownSection([makeUnknown(dimension, "request_failed")], {
        ...opts,
        error: makeError("internal_error"),
      });
    }
  };
  let sourceCache: Section<SourceStatusData> | undefined;
  let sidecarCache: Section<SidecarStatusData> | undefined;
  const source = (): Section<SourceStatusData> =>
    (sourceCache ??= lazySection("source", () => readPort.sourceSection(nowMs)));
  const sidecar = (): Section<SidecarStatusData> =>
    (sidecarCache ??= lazySection("sidecar", () => readPort.sidecarSection(nowMs)));
  const diagnosticSection = <T,>(dimension: DimensionCode): Section<T> =>
    unknownSection([makeUnknown(dimension, "request_failed")], {
      ...opts,
      error: makeError(readPort.sidecarError ?? "io_failed"),
    });
  // Sections are built lazily and independently: a corrupt fact
  // table must never take down source/sidecar/catalog (or a single
  // requested section) with a whole-response 500. statusInputs is
  // read at most once per request and only when a section that
  // needs it is actually requested.
  const SECTION_DIMENSIONS: Record<string, DimensionCode> = {
    identity: "identity", catalog: "catalog", ingest: "ingest",
    observations: "observations", retention: "retention", launches: "launches",
    generations: "generations", counts: "counts",
  };
  let inputsCache: { inputs: StatusReadInputs } | { failed: true } | undefined;
  const statusInputsSafe = (): { inputs: StatusReadInputs } | { failed: true } => {
    if (inputsCache === undefined) {
      try {
        inputsCache = { inputs: readPort.statusInputs() };
      } catch {
        inputsCache = { failed: true };
      }
    }
    return inputsCache;
  };
  const sectionFor = (name: StatusSectionName): Section<unknown> => {
    if (name === "source") return source();
    if (name === "sidecar") return sidecar();
    if (readPort.sidecarError !== undefined) {
      return diagnosticSection(SECTION_DIMENSIONS[name] ?? "view");
    }
    const safe = statusInputsSafe();
    if ("failed" in safe) {
      return unknownSection([makeUnknown(SECTION_DIMENSIONS[name] ?? "view", "request_failed")], {
        ...opts,
        error: makeError("internal_error"),
      });
    }
    return buildStatusSection(name, nowMs, safe.inputs, source(), sidecar());
  };
  const allSections = (): StatusSummaryData => {
    const built = {} as Record<string, Section<unknown>>;
    for (const name of STATUS_SECTION_NAMES) built[name] = sectionFor(name);
    return built as unknown as StatusSummaryData;
  };
  // G13: the summary aggregates device-scoped rows, so the outer
  // envelope carries coverage + provenance.devices from the
  // identity section (the per-device aggregate of this sidecar).
  const withDeviceCoverage = (
    base: typeof opts,
    coverage: Section<unknown>["coverage"],
    devices: NonNullable<import("./contract.js").Provenance["devices"]> | undefined,
  ) => ({
    ...base,
    provenance: {
      ...base.provenance,
      ...(devices !== undefined ? { devices } : {}),
    },
    ...(coverage !== undefined ? { coverage } : {}),
  });
  if (selectors.kind === "summary") {
    const data = allSections();
    const sections = STATUS_SECTION_NAMES.map((n) => data[n]) as Section<unknown>[];
    const identityDevices = data.identity.data?.devices.map((d) => ({
      ...(d.deviceId !== undefined ? { deviceId: d.deviceId } : {}),
      origin: d.origin,
      ...(d.sourceDeviceId !== undefined ? { sourceDeviceId: d.sourceDeviceId } : {}),
    }));
    return {
      status: 200,
      env: aggregateEnvelope(data, sections, withDeviceCoverage(
        opts, data.identity.coverage, identityDevices,
      )),
    };
  }
  if (selectors.kind === "section") {
    const result = sectionFor(selectors.section);
    const data = { section: selectors.section, result };
    return {
      status: 200,
      env: aggregateEnvelope(data, [result], withDeviceCoverage(
        opts, result.coverage, result.provenance.devices,
      )),
    };
  }
  if (readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  const safeInputs = statusInputsSafe();
  if ("failed" in safeInputs || safeInputs.inputs.failedSections.includes("catalog")) {
    const result = unknownSection<import("./contract.js").CatalogSnapshotDetailData>(
      [makeUnknown("catalog", "request_failed")],
      {
        ...opts,
        error: makeError("internal_error"),
      },
    );
    const failedData: StatusResponseData = {
      section: "catalog",
      id: selectors.id,
      result,
    };
    return { status: 200, env: aggregateEnvelope(failedData, [result], opts) };
  }
  const detail = buildCatalogDetailSection(nowMs, safeInputs.inputs, selectors.id);
  if (detail === undefined) {
    return { status: 404, env: notFoundEnvelope(ctx, "catalog_snapshot", nowMs) };
  }
  const data: StatusResponseData = {
    section: "catalog",
    id: selectors.id,
    result: detail,
  };
  return { status: 200, env: aggregateEnvelope(data, [detail], opts) };
}

function decodePathSegment(raw: string): string | undefined {
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function isSafePathToken(value: string): boolean {
  return isBoundedToken(value) && !value.includes("\\");
}

function invalidSelector(
  ctx: HandlerContext,
  field: Parameters<typeof failureEnvelope>[1],
  nowMs: number,
): { status: number; env: ViewEnvelope<unknown> } {
  return { status: 400, env: failureEnvelope(ctx, field, "invalid_selector", nowMs) };
}

function queryOrInvalid(
  ctx: HandlerContext,
  rawSearch: string,
  nowMs: number,
): { ok: true; params: ReadonlyMap<string, string> } | { ok: false; handled: { status: number; env: ViewEnvelope<unknown> } } {
  const parsed = parseRawQuery(rawSearch);
  if (!parsed.ok) {
    return { ok: false, handled: { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: parsed.field }),
      { asOfMs: nowMs, generatedAtMs: nowMs, provenance: { sourceKinds: ["sidecar"] } },
    ) } };
  }
  return { ok: true, params: parsed.params };
}

function handleModelsList(
  ctx: HandlerContext,
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const parsed = queryOrInvalid(ctx, rawSearch, nowMs);
  if (!parsed.ok) return parsed.handled;
  const selectors = parseModelListSelectors(parsed.params);
  if (selectors.kind === "invalid") return invalidSelector(ctx, selectors.field, nowMs);
  if (ctx.options.readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  return { status: 200, env: buildModelList(nowMs, ctx.options.readPort.modelInputs(), selectors) };
}

function handleModelCard(
  ctx: HandlerContext,
  rawSegments: readonly string[],
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const provider = decodePathSegment(rawSegments[3] ?? "");
  const model = decodePathSegment(rawSegments[4] ?? "");
  if (provider === undefined || !isSafePathToken(provider)) {
    return invalidSelector(ctx, "provider", nowMs);
  }
  if (model === undefined || !isSafePathToken(model)) {
    return invalidSelector(ctx, "model", nowMs);
  }
  const parsed = queryOrInvalid(ctx, rawSearch, nowMs);
  if (!parsed.ok) return parsed.handled;
  const selectors = parseModelCardSelectors(parsed.params, nowMs);
  if (selectors.kind === "invalid") return invalidSelector(ctx, selectors.field, nowMs);
  if (ctx.options.readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  const inputs = ctx.options.readPort.modelInputs();
  if (!modelCardExists(inputs, provider, model)) {
    return { status: 404, env: notFoundEnvelope(ctx, "model", nowMs) };
  }
  return { status: 200, env: buildModelCard(nowMs, inputs, provider, model, selectors) };
}

function handlePlan(
  ctx: HandlerContext,
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const parsed = queryOrInvalid(ctx, rawSearch, nowMs);
  if (!parsed.ok) return parsed.handled;
  const selectors = parsePlanSelectors(parsed.params, nowMs);
  if (selectors.kind === "invalid") return invalidSelector(ctx, selectors.field, nowMs);
  if (ctx.options.readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  return {
    status: 200,
    env: buildPlan(nowMs, ctx.options.readPort.planInputs(selectors.asOfMs, selectors.provider), selectors),
  };
}

function handleRulesList(
  ctx: HandlerContext,
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const parsed = queryOrInvalid(ctx, rawSearch, nowMs);
  if (!parsed.ok) return parsed.handled;
  const selectors = parseRulesListSelectors(parsed.params, nowMs);
  if (selectors.kind === "invalid") return invalidSelector(ctx, selectors.field, nowMs);
  if (ctx.options.readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  return { status: 200, env: buildRulesList(nowMs, ctx.options.readPort.ruleInputs().rules, selectors) };
}

function handleRuleDetail(
  ctx: HandlerContext,
  rawSegments: readonly string[],
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const id = decodePathSegment(rawSegments[3] ?? "");
  if (id === undefined || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    return invalidSelector(ctx, "id", nowMs);
  }
  const parsed = queryOrInvalid(ctx, rawSearch, nowMs);
  if (!parsed.ok) return parsed.handled;
  const selectors = parseRuleDetailSelectors(parsed.params, nowMs);
  if (selectors.kind === "invalid") return invalidSelector(ctx, selectors.field, nowMs);
  if (ctx.options.readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  const { rules } = ctx.options.readPort.ruleInputs();
  const target = rules.find((r) => r.id === id);
  if (target === undefined) {
    return { status: 404, env: notFoundEnvelope(ctx, "rule", nowMs) };
  }
  return {
    status: 200,
    env: buildRuleDetail(nowMs, rules, target, selectors.asOfMs),
  };
}

function diagnosticEnvelope(ctx: HandlerContext, nowMs: number): ViewEnvelope<unknown> {
  const code = ctx.options.readPort.sidecarError ?? "io_failed";
  return wholeFailure(
    [makeUnknown("sidecar", "request_failed")],
    makeError(code),
    { asOfMs: nowMs, generatedAtMs: nowMs, provenance: { sourceKinds: ["sidecar"] } },
  );
}

function handleQuota(
  ctx: HandlerContext,
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const opts = {
    asOfMs: nowMs, generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] } as const,
  };
  const parsed = parseRawQuery(rawSearch);
  if (!parsed.ok) {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: parsed.field }),
      opts,
    ) };
  }
  const selectors = parseQuotaSelectors(parsed.params);
  if (selectors.kind === "invalid") {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: selectors.field }),
      opts,
    ) };
  }
  if (ctx.options.readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  return { status: 200, env: buildQuota(nowMs, ctx.options.readPort.reportInputs()) };
}

function handleOverview(
  ctx: HandlerContext,
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const opts = {
    asOfMs: nowMs, generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] } as const,
  };
  const parsed = parseRawQuery(rawSearch);
  if (!parsed.ok) {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: parsed.field }),
      opts,
    ) };
  }
  const selectors = parseQuotaSelectors(parsed.params);
  if (selectors.kind === "invalid") {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: selectors.field }),
      opts,
    ) };
  }
  if (ctx.options.readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  return { status: 200, env: buildOverview(nowMs, ctx.options.readPort.overviewInputs()) };
}

function handleSpend(
  ctx: HandlerContext,
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const opts = {
    asOfMs: nowMs, generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] } as const,
  };
  const parsed = parseRawQuery(rawSearch);
  if (!parsed.ok) {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: parsed.field }),
      opts,
    ) };
  }
  const selectors = parseSpendSelectors(parsed.params, nowMs);
  if (selectors.kind === "invalid") {
    return { status: 400, env: wholeFailure(
      [makeUnknown("view", "request_failed")],
      makeError("invalid_selector", { field: selectors.field }),
      opts,
    ) };
  }
  const readPort = ctx.options.readPort;
  if (readPort.sidecarError !== undefined) {
    return { status: 200, env: diagnosticEnvelope(ctx, nowMs) };
  }
  if (selectors.kind === "list") {
    return { status: 200, env: buildSpendList(nowMs, readPort.reportInputs(), selectors) };
  }
  const asOfMs = selectors.asOfMs ?? nowMs;
  if (selectors.section === "fact") {
    const row = readPort.factDetail(selectors.id);
    if (row === undefined) {
      return { status: 404, env: notFoundEnvelope(ctx, "spend_fact", nowMs) };
    }
    const inputs = readPort.reportInputs();
    const tariff = buildTariffSection(
      nowMs, readPort.tariffInputs(row.revisionId, asOfMs),
      row.revisionId, asOfMs, selectors.clock,
    );
    return {
      status: 200,
      env: wrapDetail(nowMs, buildFactDetail(nowMs, row, tariff, inputs.snapshots, inputs.deviceId)),
    };
  }
  const revision = readPort.revisionDetail(selectors.id);
  if (revision === undefined) {
    return { status: 404, env: notFoundEnvelope(ctx, "revision", nowMs) };
  }
  const inputs = readPort.reportInputs();
  const tariff = buildTariffSection(
    nowMs, readPort.tariffInputs(revision.revisionId, asOfMs),
    revision.revisionId, asOfMs, selectors.clock,
  );
  return {
    status: 200,
    env: wrapDetail(nowMs, buildRevisionDetail(nowMs, revision, tariff, inputs.deviceId)),
  };
}

function handleTransfer(
  ctx: HandlerContext,
  rawSearch: string,
): { status: number; env: ViewEnvelope<unknown> } {
  const nowMs = ctx.nowMs();
  const opts = {
    asOfMs: nowMs, generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] } as const,
  };
  const parsed = queryOrInvalid(ctx, rawSearch, nowMs);
  if (!parsed.ok) return parsed.handled;
  const selectors = parseTransferSelectors(parsed.params);
  if (selectors.kind === "invalid") return invalidSelector(ctx, selectors.field, nowMs);
  const readPort = ctx.options.readPort;
  const artifacts = ctx.options.artifacts ?? [];
  const exportPreview = (): Section<import("./contract.js").ExportPreviewView> => {
    if (readPort.sidecarError !== undefined) {
      return unknownSection([makeUnknown("artifact", "request_failed")], {
        ...opts,
        error: makeError(readPort.sidecarError),
      });
    }
    // Export preview reads are isolated: a candidate-inputs failure
    // fails only this section — the artifact list stays available.
    try {
      return buildExportPreviewSection(nowMs, readPort.transferCandidateInputs());
    } catch {
      return unknownSection([makeUnknown("artifact", "request_failed")], {
        ...opts,
        error: makeError("internal_error"),
      });
    }
  };
  const artifactOpts = {
    ...opts,
    provenance: { sourceKinds: ["transfer_artifact"] as const },
  };
  // Outer transfer envelopes carry the section's coverage/devices
  // (export preview aggregates device-scoped payload rows, G13)
  // and preserve the transfer source kinds of the sections inside
  // (never collapsed to plain "sidecar").
  const withCoverage = (result: Section<unknown>, sections: readonly Section<unknown>[] = [result]) => ({
    ...opts,
    provenance: {
      sourceKinds: [...new Set(sections.flatMap((section) => section.provenance.sourceKinds ?? []))],
      ...(result.provenance.devices !== undefined
        ? { devices: result.provenance.devices } : {}),
    },
    ...(result.coverage !== undefined ? { coverage: result.coverage } : {}),
  });
  if (selectors.kind === "summary") {
    const artifactsSection = knownSection(
      [...artifacts]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((a) => ({ id: a.id, kind: a.kind, label: a.label })),
      artifactOpts,
    );
    const preview = exportPreview();
    const data = { artifacts: artifactsSection, exportPreview: preview };
    const sections = [artifactsSection, preview];
    return { status: 200, env: aggregateEnvelope(data, sections, withCoverage(preview, sections)) };
  }
  if (selectors.kind === "export") {
    const result = exportPreview();
    const data = { section: "export" as const, result };
    return { status: 200, env: aggregateEnvelope(data, [result], withCoverage(result)) };
  }
  const kind = selectors.kind === "import" ? "envelope" : "report";
  const artifact = artifacts.find((a) => a.id === selectors.id && a.kind === kind);
  if (artifact === undefined) {
    return {
      status: 404,
      env: notFoundEnvelope(ctx, kind === "envelope" ? "transfer_artifact" : "report_artifact", nowMs),
    };
  }
  if (artifact.errorCode !== undefined) {
    const result = artifactErrorSection(nowMs, selectors.id, artifact.errorCode);
    const data = { section: selectors.kind, id: selectors.id, result };
    return { status: 200, env: aggregateEnvelope(data, [result], withCoverage(result)) };
  }
  if (kind === "envelope") {
    const result = artifact.preview !== undefined
      ? knownSection(artifact.preview, artifactOpts)
      : artifactErrorSection(nowMs, selectors.id, "artifact_invalid");
    const data = { section: "import" as const, id: selectors.id, result };
    return { status: 200, env: aggregateEnvelope(data, [result], withCoverage(result)) };
  }
  const dropped = artifact.reportDroppedFields ?? 0;
  const report = artifact.report;
  const result = report === undefined
    ? artifactErrorSection(nowMs, selectors.id, "artifact_invalid")
    : Object.keys(report).length === 0
      ? unknownSection(
          [makeUnknown("report", dropped > 0 ? "invalid_data" : "not_recorded")],
          artifactOpts,
        )
      : dropped > 0
        ? partialSection(report, [makeUnknown("report", "invalid_data")], artifactOpts)
        : knownSection(report, artifactOpts);
  const data = { section: "report" as const, id: selectors.id, result };
  return { status: 200, env: aggregateEnvelope(data, [result], withCoverage(result)) };
}

async function handleStatic(
  ctx: HandlerContext,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  const staticDir = ctx.staticDir;
  if (staticDir === undefined) {
    sendText(res, 404, "Not found\n");
    return;
  }
  let fileName: string | undefined;
  if (pathname === "/" || pathname === "/index.html") {
    fileName = "index.html";
  } else if (pathname.startsWith("/assets/")) {
    const rest = pathname.slice("/assets/".length);
    if (rest === "" || rest.includes("/") || rest.includes("\\") || rest.includes("..")) {
      sendText(res, 404, "Not found\n");
      return;
    }
    fileName = join("assets", rest);
  } else if (pathname === "/favicon.ico") {
    fileName = "favicon.ico";
  }
  if (fileName === undefined) {
    sendText(res, 404, "Not found\n");
    return;
  }
  const ext = extname(fileName);
  const mime = MIME[ext];
  if (mime === undefined) {
    sendText(res, 404, "Not found\n");
    return;
  }
  const fullPath = resolve(join(staticDir, fileName));
  const root = resolve(staticDir);
  if (fullPath !== root && !fullPath.startsWith(`${root}\\`) && !fullPath.startsWith(`${root}/`)) {
    sendText(res, 404, "Not found\n");
    return;
  }
  try {
    const body = await readFile(fullPath);
    res.statusCode = 200;
    setSecurityHeaders(res);
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Length", body.length);
    res.end(body);
  } catch {
    sendText(res, 404, "Not found\n");
  }
}

export function createFormsServer(options: FormsServerOptions): Server {
  const staticDir = options.staticDir ?? resolveStaticDir();
  const nowMs = options.now ?? (() => Date.now());
  const ctx: HandlerContext = { options, staticDir, nowMs };
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const address = server.address();
        const actualPort = typeof address === "object" && address !== null ? address.port : (options.port ?? 0);
        if (!hostAllowed(req, actualPort)) {
          if (req.method === "HEAD") { res.statusCode = 403; setSecurityHeaders(res); res.end(); return; }
          sendJson(res, 403, failureEnvelope(ctx, "host", "invalid_selector", nowMs()));
          return;
        }
        if (!originAllowed(req)) {
          if (req.method === "HEAD") { res.statusCode = 403; setSecurityHeaders(res); res.end(); return; }
          sendJson(res, 403, failureEnvelope(ctx, "origin", "invalid_selector", nowMs()));
          return;
        }
        if (req.method !== "GET") {
          res.setHeader("Allow", "GET");
          if (req.method === "HEAD") {
            res.statusCode = 405;
            setSecurityHeaders(res);
            res.setHeader("Content-Length", "0");
            res.end();
            return;
          }
          sendJson(res, 405, failureEnvelope(ctx, "method", "invalid_selector", nowMs()));
          return;
        }
        // Grammar BEFORE URL normalization: the WHATWG parser
        // resolves '.'/'..' segments and we must not silently
        // strip empty ones — such paths are rejected outright
        // (shared grammar with the client hash parser).
        const rawPath = (req.url ?? "/").split("?")[0]?.split("#")[0] ?? "/";
        if (!rawPath.startsWith("/") || rawPath.includes("\\")) {
          sendText(res, 404, "Not found\n");
          return;
        }
        if (rawPath !== "/") {
          const badSegment = rawPath.split("/").slice(1).some((seg) => {
            if (seg === "" || seg === "." || seg === "..") return true;
            try {
              const decoded = decodeURIComponent(seg);
              // Encoded slashes may legitimately carry slash model
              // ids (vendor/model); dot/empty segments may not.
              return decoded.split("/").some(
                (part) => part === "" || part === "." || part === "..",
              );
            } catch {
              return true;
            }
          });
          if (badSegment) {
            sendText(res, 404, "Not found\n");
            return;
          }
        }
        let url: URL;
        try {
          url = new URL(req.url ?? "/", "http://127.0.0.1");
        } catch {
          sendText(res, 404, "Not found\n");
          return;
        }
        const pathname = url.pathname;
        if (pathname === "/api/v1" || pathname.startsWith("/api/v1/")) {
          const segments = pathname.split("/").filter((s) => s !== "");
          // /api/v1/<resource>/...
          const resource = segments[2];
          const sendHandled = (handled: { status: number; env: ViewEnvelope<unknown> }) => {
            if (!validateViewEnvelope(handled.env)) {
              sendJson(res, 500, wholeFailure(
                [makeUnknown("view", "request_failed")],
                makeError("internal_error"),
                { asOfMs: nowMs(), generatedAtMs: nowMs(), provenance: { sourceKinds: ["sidecar"] } },
              ));
              return;
            }
            sendJson(res, handled.status, handled.env);
          };
          if (resource === "status" && segments.length === 3) {
            sendHandled(handleStatus(ctx, url.search));
            return;
          }
          if (resource === "quota" && segments.length === 3) {
            sendHandled(handleQuota(ctx, url.search));
            return;
          }
          if (resource === "overview" && segments.length === 3) {
            sendHandled(handleOverview(ctx, url.search));
            return;
          }
          if (resource === "spend" && segments.length === 3) {
            sendHandled(handleSpend(ctx, url.search));
            return;
          }
          if (resource === "models" && segments.length === 3) {
            sendHandled(handleModelsList(ctx, url.search));
            return;
          }
          if (resource === "models" && segments.length === 5) {
            sendHandled(handleModelCard(ctx, segments, url.search));
            return;
          }
          if (resource === "plan" && segments.length === 3) {
            sendHandled(handlePlan(ctx, url.search));
            return;
          }
          if (resource === "rules" && segments.length === 3) {
            sendHandled(handleRulesList(ctx, url.search));
            return;
          }
          if (resource === "rules" && segments.length === 4) {
            sendHandled(handleRuleDetail(ctx, segments, url.search));
            return;
          }
          if (resource === "transfer" && segments.length === 3) {
            sendHandled(handleTransfer(ctx, url.search));
            return;
          }
          sendJson(res, 404, notFoundEnvelope(ctx, "view", nowMs()));
          return;
        }
        await handleStatic(ctx, res, pathname);
      } catch {
        try {
          if (!res.headersSent) {
            sendJson(res, 500, wholeFailure(
              [makeUnknown("view", "request_failed")],
              makeError("internal_error"),
              { asOfMs: nowMs(), generatedAtMs: nowMs(), provenance: { sourceKinds: ["sidecar"] } },
            ));
          } else {
            res.end();
          }
        } catch { /* connection already gone */ }
      }
    })();
  });
  return server;
}

export async function startFormsServer(options: FormsServerOptions): Promise<StartedFormsServer> {
  const server = createFormsServer(options);
  const port = options.port ?? 0;
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  return {
    server,
    port: actualPort,
    origin: `http://127.0.0.1:${actualPort}`,
    close: () => new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise());
      // Idle keep-alive sockets (e.g. a fetch client's pool) must
      // not hold shutdown open; active requests still finish
      // because only idle connections are closed here.
      server.closeIdleConnections();
    }),
  };
}
