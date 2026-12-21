// F5 data-status projections (design §3 F5, §4.6): ten typed
// sections, each its own envelope. Pure over one read snapshot
// (StatusReadInputs); payload contents, raw JSON, paths and SQLite
// output never enter a section. Integrity/foreign-key summaries
// stay pass/fail/not_checked in the sidecar section (owned by the
// read facade); nothing here runs a diagnostic query.

import {
  countOf, isOpaqueId, percent,
  type CatalogObservationView, type CatalogSnapshotView, type CountsStatusData,
  type DeviceSeenView, type GenerationsStatusData, type IngestStatusData,
  type InterpretationView, type LaunchesStatusData, type ObservationsStatusData,
  type ProviderCountView, type ResidualObservationView, type RetentionStatusData,
  type Section, type SidecarStatusData, type SourceStatusData, type StatusSectionMap,
  type SubscriptionLabelView,
} from "./contract.js";
import {
  knownSection, makeError, makeNotice, makeUnknown, partialSection, unknownSection,
  type EnvelopeOptions,
} from "./envelope.js";
import { validateIdentityConfig } from "./identity.js";
import type { StatusReadInputs } from "./read-facade.js";
import { isSnapshotStale, type CatalogSnapshot } from "../../../src/core/catalog.js";
import { FULL_PERCENT_SCALED } from "./contract.js";
import type { CatalogSnapshotDetailData, IdentityStatusData } from "./contract.js";

const CATALOG_MAX_AGE_MS = 24 * 3_600_000;
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FULL_SCALED = BigInt(FULL_PERCENT_SCALED);

function safeToken(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_TOKEN_RE.test(value) ? value : undefined;
}
function safeMs(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}
function stampOk(value: string, prefix: string): boolean {
  return new RegExp(`^${prefix}-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).test(value);
}

/** Isolated per-section read failure: unknown + internal_error. */
function sectionFailure(
  nowMs: number,
  inputs: StatusReadInputs,
  name: string,
  dimension: import("./contract.js").DimensionCode,
): Section<never> | undefined {
  if (!inputs.failedSections.includes(name)) return undefined;
  return unknownSection<never>([makeUnknown(dimension, "request_failed")], {
    ...opts(nowMs),
    error: makeError("internal_error"),
  });
}

function opts(nowMs: number, extra: Partial<EnvelopeOptions> = {}): EnvelopeOptions {
  return {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    freshness: "not_applicable",
    ...extra,
  };
}

const CATALOG_SOURCE_KINDS: ReadonlySet<string> = new Set(["go", "zen", "modelsdev"]);

function snapshotView(
  snap: CatalogSnapshot,
  trustState: CatalogSnapshotView["trustState"],
  nowMs: number,
): CatalogSnapshotView | undefined {
  // Closed catalog-source enum: an arbitrary stored source_kind is
  // skipped (counted as skipped/invalid by callers), never projected
  // as if it were a known source (blocker G4). The sidecar store
  // casts the raw DB string into the enum type, so validate here.
  if (!CATALOG_SOURCE_KINDS.has(snap.sourceKind)) return undefined;
  let rates = 0;
  let multipliers = 0;
  for (const m of snap.models) {
    rates += m.rates.length;
    multipliers += m.timeMultipliers.length + (m.dateMultipliers?.length ?? 0);
  }
  const stale = isSnapshotStale(snap, nowMs, CATALOG_MAX_AGE_MS);
  return {
    id: snap.id,
    sourceKind: snap.sourceKind,
    fetchedAtMs: snap.fetchedAtMs,
    ...(snap.lastSeenAtMs !== undefined ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
    counts: {
      models: countOf(snap.models.length),
      rates: countOf(rates),
      multipliers: countOf(multipliers),
    },
    trustState,
    freshness: stale ? "stale" : "fresh",
  };
}

function buildCatalogSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<StatusSectionMap["catalog"]> {
  const failed = sectionFailure(nowMs, inputs, "catalog", "catalog");
  if (failed !== undefined) return failed;
  const notices = [];
  const views: CatalogSnapshotView[] = [];
  const all: { snap: CatalogSnapshot; trust: CatalogSnapshotView["trustState"] }[] = [
    ...inputs.trustedSnapshots.map((snap) => ({ snap, trust: "trusted" as const })),
    ...inputs.archivedSnapshots.map((snap) => ({ snap, trust: "archived" as const })),
  ];
  all.sort((a, b) =>
    a.snap.fetchedAtMs - b.snap.fetchedAtMs || a.snap.id.localeCompare(b.snap.id));
  let anyStale = false;
  for (const { snap, trust } of all) {
    if (!isOpaqueId(snap.id)) continue;
    const view = snapshotView(snap, trust, nowMs);
    if (view === undefined) continue;
    views.push(view);
    if (view.freshness === "stale") {
      anyStale = true;
      notices.push(makeNotice("catalog_stale", "warning", { snapshotId: snap.id }));
    }
    if (trust === "archived") {
      notices.push(makeNotice("snapshot_archived", "warning", { snapshotId: snap.id }));
    }
  }
  const skipped = all.length - views.length;
  const sectionOpts = opts(nowMs, {
    freshness: anyStale ? "stale" : "fresh",
    notices,
    provenance: {
      sourceKinds: ["sidecar", "go", "zen", "modelsdev"],
      snapshots: views.map((v) => ({
        id: v.id,
        sourceKind: v.sourceKind,
        fetchedAtMs: v.fetchedAtMs,
        ...(v.lastSeenAtMs !== undefined ? { lastSeenAtMs: v.lastSeenAtMs } : {}),
      })),
    },
  });
  return skipped > 0
    ? partialSection({ snapshots: views }, [makeUnknown("catalog", "invalid_data")], sectionOpts)
    : knownSection({ snapshots: views }, sectionOpts);
}

export function buildCatalogDetailSection(
  nowMs: number,
  inputs: StatusReadInputs,
  id: string,
): Section<CatalogSnapshotDetailData> | undefined {
  const trusted = inputs.trustedSnapshots.find((s) => s.id === id);
  const archived = trusted === undefined
    ? inputs.archivedSnapshots.find((s) => s.id === id) : undefined;
  const snap = trusted ?? archived;
  if (snap === undefined) return undefined;
  const view = snapshotView(snap, trusted !== undefined ? "trusted" : "archived", nowMs);
  if (view === undefined) {
    return unknownSection([makeUnknown("catalog", "invalid_data")], opts(nowMs));
  }
  const notices = [
    ...(view.trustState === "archived"
      ? [makeNotice("snapshot_archived", "warning", { snapshotId: id })] : []),
    ...(view.freshness === "stale"
      ? [makeNotice("catalog_stale", "warning", { snapshotId: id })] : []),
  ];
  return knownSection<CatalogSnapshotDetailData>(
    { snapshot: view },
    opts(nowMs, {
      freshness: view.freshness,
      notices,
      provenance: {
        sourceKinds: ["sidecar", snap.sourceKind],
        snapshots: [{
          id: snap.id,
          sourceKind: snap.sourceKind,
          fetchedAtMs: snap.fetchedAtMs,
          ...(snap.lastSeenAtMs !== undefined ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
        }],
      },
    }),
  );
}

function buildIdentitySection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<IdentityStatusData> {
  const failed = sectionFailure(nowMs, inputs, "identity", "identity");
  if (failed !== undefined) return failed;
  const identity = validateIdentityConfig(inputs.identityRaw, inputs.plans);
  const labels = identity.installationLabels;
  const devices: DeviceSeenView[] = [];
  for (const d of inputs.devices) {
    if (d.deviceId !== undefined && !isOpaqueId(d.deviceId)) continue;
    const isLocal = d.deviceId !== undefined && d.deviceId === inputs.deviceId;
    devices.push({
      ...(d.deviceId !== undefined ? { deviceId: d.deviceId } : {}),
      // The unattributed aggregate row (no device id) keeps its real
      // counts from the facade; zero counts are never fabricated here.
      origin: d.deviceId === undefined ? "unknown" : isLocal ? "local" : "imported",
      ...(d.deviceId !== undefined && !isLocal ? { sourceDeviceId: d.deviceId } : {}),
      ...(d.deviceId !== undefined && labels[d.deviceId] !== undefined
        ? { localLabel: labels[d.deviceId] } : {}),
      revisions: countOf(d.revisions),
      facts: countOf(d.facts),
      outcomes: countOf(d.outcomes),
      launches: countOf(d.launches),
      ...(safeMs(d.firstActivityMs) ? { firstActivityMs: d.firstActivityMs } : {}),
      ...(safeMs(d.lastActivityMs) ? { lastActivityMs: d.lastActivityMs } : {}),
    });
  }
  // This installation first, imported devices by id, and the
  // unattributed aggregate always last (never sorted as "").
  const deviceRank = (d: DeviceSeenView): number =>
    d.deviceId === undefined ? 2 : d.deviceId === inputs.deviceId ? 0 : 1;
  devices.sort((a, b) =>
    deviceRank(a) - deviceRank(b) ||
    String(a.deviceId ?? "").localeCompare(String(b.deviceId ?? "")));
  const subscriptions: SubscriptionLabelView[] = identity.subscriptions.map((s) => ({
    provider: s.provider,
    tier: s.tier,
    planVersionId: s.planVersionId,
    localLabel: s.label,
    ...(s.ownerLabel !== undefined ? { localOwnerLabel: s.ownerLabel } : {}),
  }));
  const initialized = inputs.deviceId !== undefined && isOpaqueId(inputs.deviceId);
  const data: IdentityStatusData = {
    installationInitialized: initialized,
    ...(initialized && inputs.deviceId !== undefined
      ? {
          installation: {
            deviceId: inputs.deviceId,
            ...(labels[inputs.deviceId] !== undefined
              ? { localLabel: labels[inputs.deviceId] } : {}),
          },
        }
      : {}),
    subscriptions,
    devices,
  };
  return knownSection(data, opts(nowMs, {
    provenance: {
      sourceKinds: ["local_config", "sidecar"],
      devices: devices.map((d) => ({
        ...(d.deviceId !== undefined ? { deviceId: d.deviceId } : {}),
        origin: d.origin,
        ...(d.sourceDeviceId !== undefined ? { sourceDeviceId: d.sourceDeviceId } : {}),
      })),
    },
    coverage: {
      scope: "selection",
      devicesIncluded: devices.flatMap((d) => (d.deviceId !== undefined ? [d.deviceId] : [])),
      unattributed: inputs.unattributedActivity,
      complete: !inputs.unattributedActivity && initialized,
    },
    notices: identity.invalidCount > 0
      ? [makeNotice("identity_config_invalid", "warning", { count: String(identity.invalidCount) })]
      : [],
  }));
}

function buildIngestSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<IngestStatusData> {
  const failed = sectionFailure(nowMs, inputs, "ingest", "ingest");
  if (failed !== undefined) return failed;
  if (inputs.ingest === undefined) {
    return unknownSection([makeUnknown("ingest", "not_recorded")], opts(nowMs));
  }
  // Change flags are not stored (change_json is a source fingerprint
  // and stays server-side): never projected, never faked.
  const ing = inputs.ingest;
  const data: IngestStatusData = {
    ...(ing.cursorRowid !== undefined ? { cursorRowid: countOf(ing.cursorRowid) } : {}),
    ...(ing.watermarkMs !== undefined ? { watermark: String(ing.watermarkMs) } : {}),
    ...(safeMs(ing.updatedAtMs) ? { lastStateUpdateMs: ing.updatedAtMs } : {}),
    ...(safeMs(ing.lastFullResyncMs) ? { lastFullResyncMs: ing.lastFullResyncMs } : {}),
  };
  return knownSection(data, opts(nowMs));
}

const OBS_STATUSES = ["success", "failed", "partial", "unavailable"] as const;
const COMPLETENESS_VALUES = ["complete", "partial", "unknown"] as const;
// Closed code sets for free-form stored strings: anything outside
// the evidenced writer values collapses to "unknown"/omitted and
// is never echoed (a token-shaped secret must not pass as a code).
const OBSERVATION_KINDS = new Set(["catalog"]);
const SOURCE_KINDS = new Set(["go", "zen", "modelsdev"]);
const INTERPRETER_STAMPS = new Set(["go-catalog-v1", "test-v1", "interp-v1", "vendor-v9"]);
const RESIDUAL_KINDS = new Set(["observed", "estimated", "unknown"]);
const LAUNCH_ANCHORS = new Set(["window", "launcher", "server"]);
const LAUNCH_SOURCES = new Set(["client", "server"]);
const REFRESH_STATUSES = new Set([
  "unknown", "started", "confirmed", "completed", "uncovered", "interrupted",
]);

function buildObservationsSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<ObservationsStatusData> {
  const failed = sectionFailure(nowMs, inputs, "observations", "observations");
  if (failed !== undefined) return failed;
  const blobById = new Map(inputs.payloadBlobs.map((b) => [b.id, b]));
  let skipped = 0;
  const catalogObservations: CatalogObservationView[] = [];
  for (const o of inputs.catalogObservations) {
    if (!isOpaqueId(o.id) || !(OBS_STATUSES as readonly string[]).includes(o.status)) {
      skipped++;
      continue;
    }
    if (!OBSERVATION_KINDS.has(o.kind) || !SOURCE_KINDS.has(o.sourceKind) ||
        (o.completeness !== undefined &&
          !(COMPLETENESS_VALUES as readonly string[]).includes(o.completeness))) skipped++;
    const blob = o.payloadBlobId !== undefined ? blobById.get(o.payloadBlobId) : undefined;
    // Availability comes from the SQL JOIN row, not the bounded
    // recent-blobs list: a stored body beyond that list is present,
    // and a missing row is simply missing (eviction nulls the link,
    // so its cause is never guessed here).
    const payloadState: CatalogObservationView["payloadState"] =
      o.payloadBlobId === undefined ? "missing"
      : o.payloadExists === false ? "missing"
      : o.payloadPresent === true ? "present"
      : o.payloadExists === true ? "missing"
      : blob?.present === true ? "present" : "missing";
    catalogObservations.push({
      id: o.id,
      kind: OBSERVATION_KINDS.has(o.kind) ? o.kind : "unknown",
      sourceKind: SOURCE_KINDS.has(o.sourceKind) ? o.sourceKind : "unknown",
      status: o.status as CatalogObservationView["status"],
      completeness: o.completeness !== undefined &&
        (COMPLETENESS_VALUES as readonly string[]).includes(o.completeness)
        ? o.completeness as CatalogObservationView["completeness"] : "unknown",
      ...(o.httpStatus !== undefined && o.httpStatus >= 100 && o.httpStatus <= 599
        ? { httpStatus: o.httpStatus } : {}),
      ...(safeMs(o.observedAtMs) ? { observedAtMs: o.observedAtMs } : {}),
      ...(safeMs(o.acceptedAtMs) ? { acceptedAtMs: o.acceptedAtMs } : {}),
      payloadState,
      ...((o.payloadExpiresAtMs ?? blob?.expiresAtMs) !== undefined
        ? { payloadExpiresAtMs: o.payloadExpiresAtMs ?? blob?.expiresAtMs } : {}),
    });
  }
  const interpretations: InterpretationView[] = [];
  for (const i of inputs.interpretations) {
    if (!isOpaqueId(i.id) || !isOpaqueId(i.observationId)) { skipped++; continue; }
    const statusOf = (v: string | undefined): InterpretationView["inventoryStatus"] => {
      if (v !== undefined && (COMPLETENESS_VALUES as readonly string[]).includes(v)) {
        return v as InterpretationView["inventoryStatus"];
      }
      if (v !== undefined) skipped++;
      return "unknown";
    };
    if (!INTERPRETER_STAMPS.has(i.interpreter)) skipped++;
    interpretations.push({
      id: i.id,
      observationId: i.observationId,
      interpreter: INTERPRETER_STAMPS.has(i.interpreter) ? i.interpreter : "unknown",
      ...(safeMs(i.interpretedAtMs) ? { interpretedAtMs: i.interpretedAtMs } : {}),
      inventoryStatus: statusOf(i.inventoryStatus),
      pricesStatus: statusOf(i.pricesStatus),
      attributesStatus: statusOf(i.attributesStatus),
    });
  }
  const residualObservations: ResidualObservationView[] = [];
  for (const r of inputs.residualObservations) {
    if (!isOpaqueId(r.id)) { skipped++; continue; }
    const scope = safeToken(r.accountScope);
    if (scope === undefined || !RESIDUAL_KINDS.has(r.kind)) skipped++;
    residualObservations.push({
      observationId: r.id,
      accountScope: scope ?? "unknown-scope",
      kind: RESIDUAL_KINDS.has(r.kind) ? r.kind : "unknown",
      observedAtMs: r.observedAtMs,
      windows: r.windows.flatMap((w) => {
        const key = safeToken(w.windowKey);
        if (key === undefined) { skipped++; return []; }
        const used = w.percentScaled !== undefined && w.percentScaled >= 0n && w.percentScaled <= FULL_SCALED
          ? percent(w.percentScaled) : undefined;
        if (w.status !== "ok" || (w.percentScaled !== undefined && used === undefined)) skipped++;
        return [{
          accountScope: scope ?? "unknown-scope",
          windowKey: key,
          observationId: r.id,
          observedAtMs: r.observedAtMs,
          status: w.status === "ok" ? "ok" as const : "unknown" as const,
          ...(used !== undefined ? { usedPercent: used } : {}),
          ...(w.resetsAtMs !== undefined && safeMs(w.resetsAtMs) ? { resetsAtMs: w.resetsAtMs } : {}),
          ...(w.resetsAtMs !== undefined && safeMs(w.resetsAtMs)
            ? { resetPassed: w.resetsAtMs <= nowMs } : {}),
        }];
      }),
      payloadState: r.hasPayload ? "present" : "missing",
    });
  }
  const data: ObservationsStatusData = { catalogObservations, interpretations, residualObservations };
  // Blobs without bytes (data IS NULL, e.g. imported metadata)
  // prove unavailability, not eviction: claim no eviction here.
  const sectionOpts = opts(nowMs, { notices: [] });
  const unknowns = [
    ...(skipped > 0 || inputs.residualPercentInvalid
      ? [makeUnknown("observations", "invalid_data")] : []),
    // Bounded lists: an over-limit population is disclosed as
    // partial, never presented as a complete known list.
    ...(inputs.truncated.catalogObservations || inputs.truncated.interpretations ||
        inputs.truncated.residualObservations
      ? [makeUnknown("observations", "insufficient_evidence")] : []),
  ];
  return unknowns.length > 0
    ? partialSection(data, unknowns, sectionOpts)
    : knownSection(data, sectionOpts);
}

function buildRetentionSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<RetentionStatusData> {
  const failed = sectionFailure(nowMs, inputs, "retention", "retention");
  if (failed !== undefined) return failed;
  const s = inputs.retentionSettings;
  const expiries = inputs.payloadBlobs
    .filter((b) => isOpaqueId(b.id))
    .map((b) => ({
      id: b.id,
      ...(b.expiresAtMs !== undefined ? { expiresAtMs: b.expiresAtMs } : {}),
    }));
  const data: RetentionStatusData = {
    ...(s.payloadMaxBytes !== undefined ? { payloadMaxBytes: countOf(s.payloadMaxBytes) } : {}),
    ...(s.payloadTtlMs !== undefined ? { payloadTtlMs: countOf(s.payloadTtlMs) } : {}),
    ...(s.payloadBudgetBytes !== undefined ? { payloadBudgetBytes: countOf(s.payloadBudgetBytes) } : {}),
    ...(s.rawDataDays !== undefined ? { rawDataDays: countOf(s.rawDataDays) } : {}),
    // Core observer bookkeeping cap (newest 256 committed markers).
    observerCommittedMarkerCap: countOf(256),
    ...(expiries.length > 0 ? { payloadExpiries: expiries } : {}),
  };
  const hasSettings = s.payloadMaxBytes !== undefined || s.payloadTtlMs !== undefined ||
    s.payloadBudgetBytes !== undefined || s.rawDataDays !== undefined;
  if (!hasSettings && expiries.length === 0) {
    return unknownSection([makeUnknown("retention", "not_recorded")], opts(nowMs));
  }
  // Blobs without bytes (data IS NULL, e.g. imported metadata)
  // prove unavailability, not eviction: claim no eviction here.
  const sectionOpts = opts(nowMs, { notices: [] });
  // Missing settings stay omitted (never zero) and are named unknown.
  // A truncated payload-expiry list is likewise partial, named here.
  const unknowns = [
    ...(hasSettings ? [] : [makeUnknown("retention", "not_recorded")]),
    ...(inputs.truncated.payloadBlobs
      ? [makeUnknown("retention", "insufficient_evidence")] : []),
  ];
  return unknowns.length > 0
    ? partialSection(data, unknowns, sectionOpts)
    : knownSection(data, sectionOpts);
}

function buildLaunchesSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<LaunchesStatusData> {
  const failed = sectionFailure(nowMs, inputs, "launches", "launches");
  if (failed !== undefined) return failed;
  let skipped = 0;
  const launches = inputs.launches.flatMap((l) => {
    if (!isOpaqueId(l.runId)) { skipped++; return []; }
    const deviceId = isOpaqueId(l.deviceId) ? l.deviceId : undefined;
    const anchor = l.anchor !== undefined && LAUNCH_ANCHORS.has(l.anchor) ? l.anchor : undefined;
    const source = l.source !== undefined && LAUNCH_SOURCES.has(l.source) ? l.source : undefined;
    const refreshStatus = l.refreshStatus !== undefined && REFRESH_STATUSES.has(l.refreshStatus)
      ? l.refreshStatus : undefined;
    if (l.deviceId !== deviceId || l.anchor !== anchor || l.source !== source ||
        l.refreshStatus !== refreshStatus) skipped++;
    return [{
      runId: l.runId,
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(safeMs(l.launchedAtMs) ? { launchedAtMs: l.launchedAtMs } : {}),
      ...(safeMs(l.heartbeatAtMs) ? { heartbeatAtMs: l.heartbeatAtMs } : {}),
      ...(safeMs(l.closedAtMs) ? { closedAtMs: l.closedAtMs } : {}),
      ...(refreshStatus !== undefined ? { refreshStatus } : {}),
      covered: source === undefined ? null : source === "client",
    }];
  });
  const unknowns = [
    ...(skipped > 0 ? [makeUnknown("launches", "invalid_data")] : []),
    ...(inputs.truncated.launches
      ? [makeUnknown("launches", "insufficient_evidence")] : []),
  ];
  const launchDevices = [...new Set(
    launches.flatMap((l) => (l.deviceId !== undefined ? [l.deviceId] : [])),
  )].sort();
  const launchUnattributed = launches.some((l) => l.deviceId === undefined);
  const launchOpts = opts(nowMs, {
    coverage: {
      scope: "selection",
      devicesIncluded: launchDevices,
      unattributed: launchUnattributed,
      complete: !launchUnattributed && skipped === 0 && !inputs.truncated.launches,
    },
    provenance: {
      sourceKinds: ["sidecar"],
      devices: [
        ...launchDevices.map((id) => ({
          deviceId: id,
          origin: (id === inputs.deviceId ? "local" : "imported") as "local" | "imported",
          ...(id !== inputs.deviceId ? { sourceDeviceId: id } : {}),
        })),
        ...(launchUnattributed ? [{ origin: "unknown" as const }] : []),
      ],
    },
  });
  return unknowns.length > 0
    ? partialSection({ launches }, unknowns, launchOpts)
    : knownSection({ launches }, launchOpts);
}

function buildGenerationsSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<GenerationsStatusData> {
  const failed = sectionFailure(nowMs, inputs, "generations", "generations");
  if (failed !== undefined) return failed;
  let skipped = 0;
  const map = (
    rows: StatusReadInputs["normGenerations"], prefix: string,
  ): GenerationsStatusData["normGenerations"] =>
    rows.flatMap((r) => {
      if (!stampOk(r.stamp, prefix)) { skipped++; return []; }
      return [{ stamp: r.stamp, rows: countOf(r.rows) }];
    });
  const data: GenerationsStatusData = {
    normGenerations: map(inputs.normGenerations, "normgen"),
    priceGenerations: map(inputs.priceGenerations, "pricegen"),
  };
  return skipped > 0
    ? partialSection(data, [makeUnknown("generations", "invalid_data")], opts(nowMs))
    : knownSection(data, opts(nowMs));
}

function buildCountsSection(
  nowMs: number,
  inputs: StatusReadInputs,
): Section<CountsStatusData> {
  if (inputs.factsFailed || inputs.failedSections.includes("counts")) {
    return unknownSection([makeUnknown("counts", "request_failed")], {
      ...opts(nowMs),
      error: makeError("internal_error"),
    });
  }
  const byProvider = new Map<string, ProviderCountView & {
    full: number; partial: number; unpriced: number;
  }>();
  const agg = (provider: string) => {
    const cur = byProvider.get(provider) ?? {
      provider, full: 0, partial: 0, unpriced: 0,
      fullFacts: countOf(0), partialFacts: countOf(0), unpricedRevisions: countOf(0),
    };
    byProvider.set(provider, cur);
    return cur;
  };
  for (const f of inputs.facts) {
    const provider = safeToken(f.providerId) ?? "unknown";
    const cur = agg(provider);
    if (f.completeness === "partial") cur.partial++; else cur.full++;
  }
  for (const u of inputs.unpricedByProvider) {
    agg(safeToken(u.providerId) ?? "unknown").unpriced += u.count;
  }
  const pricedByProvider: ProviderCountView[] = [...byProvider.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((c) => ({
      provider: c.provider,
      fullFacts: countOf(c.full),
      partialFacts: countOf(c.partial),
      unpricedRevisions: countOf(c.unpriced),
    }));
  const fullTotal = pricedByProvider.reduce((n, p) => n + Number(p.fullFacts), 0);
  const partialTotal = pricedByProvider.reduce((n, p) => n + Number(p.partialFacts), 0);
  const unpricedTotal = pricedByProvider.reduce((n, p) => n + Number(p.unpricedRevisions), 0);
  const data: CountsStatusData = {
    revisions: countOf(inputs.revisionsCount),
    pricedByProvider,
    pricingAttempts: countOf(inputs.pricingAttempts),
    populations: [
      { code: "revisions", count: countOf(inputs.revisionsCount) },
      { code: "full_facts", count: countOf(fullTotal) },
      { code: "partial_facts", count: countOf(partialTotal) },
      { code: "unpriced_revisions", count: countOf(unpricedTotal) },
      { code: "pricing_attempts", count: countOf(inputs.pricingAttempts) },
    ],
  };
  // Counts aggregate every device-scoped population (revisions,
  // facts, outcomes, launches — including devices that only appear
  // in unpriced revisions or launches): carry coverage + device
  // provenance from the facade's per-device aggregates (G13).
  const devicesIncluded = inputs.devices
    .flatMap((d) => (d.deviceId !== undefined && isOpaqueId(d.deviceId) ? [d.deviceId] : []))
    .sort();
  const unattributed = inputs.unattributedActivity;
  const deviceEntries: Array<NonNullable<import("./contract.js").Provenance["devices"]>[number]> = [];
  for (const d of inputs.devices) {
    if (d.deviceId === undefined) {
      deviceEntries.push({ origin: "unknown" });
    } else if (isOpaqueId(d.deviceId)) {
      const isLocal = d.deviceId === inputs.deviceId;
      deviceEntries.push({
        deviceId: d.deviceId,
        origin: isLocal ? "local" : "imported",
        ...(!isLocal ? { sourceDeviceId: d.deviceId } : {}),
      });
    }
  }
  return knownSection(data, opts(nowMs, {
    coverage: {
      scope: "selection",
      devicesIncluded,
      unattributed,
      complete: !unattributed,
    },
    provenance: {
      sourceKinds: ["sidecar"],
      devices: deviceEntries,
    },
  }));
}

/** One F5 section; the server builds only the requested section. */
export function buildStatusSection(
  name: import("./contract.js").StatusSectionName,
  nowMs: number,
  inputs: StatusReadInputs,
  source: Section<SourceStatusData>,
  sidecar: Section<SidecarStatusData>,
): Section<unknown> {
  switch (name) {
    case "source": return source;
    case "sidecar": return sidecar;
    case "identity": return buildIdentitySection(nowMs, inputs);
    case "catalog": return buildCatalogSection(nowMs, inputs);
    case "ingest": return buildIngestSection(nowMs, inputs);
    case "observations": return buildObservationsSection(nowMs, inputs);
    case "retention": return buildRetentionSection(nowMs, inputs);
    case "launches": return buildLaunchesSection(nowMs, inputs);
    case "generations": return buildGenerationsSection(nowMs, inputs);
    case "counts": return buildCountsSection(nowMs, inputs);
  }
}

/** All ten F5 sections; source/sidecar are owned by the facade. */
export function buildStatusSections(
  nowMs: number,
  inputs: StatusReadInputs,
  source: Section<SourceStatusData>,
  sidecar: Section<SidecarStatusData>,
): import("./contract.js").StatusSummaryData {
  return {
    source,
    sidecar,
    identity: buildIdentitySection(nowMs, inputs),
    catalog: buildCatalogSection(nowMs, inputs),
    ingest: buildIngestSection(nowMs, inputs),
    observations: buildObservationsSection(nowMs, inputs),
    retention: buildRetentionSection(nowMs, inputs),
    launches: buildLaunchesSection(nowMs, inputs),
    generations: buildGenerationsSection(nowMs, inputs),
    counts: buildCountsSection(nowMs, inputs),
  };
}
