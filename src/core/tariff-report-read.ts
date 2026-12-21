// Pure read assembly for the dated-tariff report of one revision:
// stored fact chain + boundary evidence + launch -> buildTariffReport.
// Extracted from the CLI handler so the CLI and the forms server
// share one assembly; no I/O, printing or clock reads here beyond
// the caller-supplied asOf instant.

import { buildTariffReport, type TariffReport } from "./tariff-report.js";

export interface TariffReportReadInputs {
  readonly facts: ReadonlyArray<{
    readonly factId: string;
    readonly revisionId: string;
    readonly basis: string;
    readonly recordedAtMs: number;
    readonly acceptedAtMs: number;
    readonly retractedAtMs?: number;
    readonly supersedesId?: string;
    readonly completeness: "full" | "partial";
  }>;
  readonly boundary: ReadonlyArray<{
    readonly category: string;
    readonly observedBeforeMs?: number;
    readonly observedAfterMs?: number;
    readonly claimedEffectiveAtMs?: number;
    readonly claimedEffectiveDate?: string;
    readonly clockQualities: readonly string[];
    readonly estimatedEffectiveAtMs?: number;
    readonly method: string;
  }>;
  readonly launch?: {
    readonly atMs: number;
    readonly covered: boolean;
    readonly refreshConfirmed: boolean;
  };
}

export function buildTariffReportFromInputs(input: {
  readonly revisionId: string;
  readonly asOfMs: number;
  readonly clock: "accepted" | "recorded";
  readonly inputs: TariffReportReadInputs;
  readonly callTimeMs?: number;
}): TariffReport {
  const { inputs, revisionId, asOfMs, clock } = input;
  const visibleFacts = inputs.facts.filter((fact) =>
    (clock === "accepted" ? fact.acceptedAtMs : fact.recordedAtMs) <= asOfMs);
  const usage =
    visibleFacts.some((f) => f.basis !== "no_usage")
      ? ("positive" as const)
      : visibleFacts.length > 0
        ? ("none" as const)
        : ("unknown" as const);
  const nums = <T,>(values: readonly (T | undefined)[]): T[] =>
    values.filter((v): v is T => v !== undefined);
  const before = nums(inputs.boundary.map((b) => b.observedBeforeMs));
  const after = nums(inputs.boundary.map((b) => b.observedAfterMs));
  const official = nums(inputs.boundary.filter((b) => b.method === "official")
    .map((b) => b.claimedEffectiveAtMs));
  const officialDates = nums(inputs.boundary.filter((b) => b.method === "official")
    .map((b) => b.claimedEffectiveDate));
  const clockQualities = inputs.boundary.flatMap((b) => b.clockQualities);
  return buildTariffReport({
    revisionId,
    asOfMs,
    clock,
    facts: inputs.facts.map((f) => ({ ...f, id: f.factId })),
    boundary: {
      ...(before.length > 0 ? { observedBeforeMs: Math.max(...before) } : {}),
      ...(after.length > 0 ? { observedAfterMs: Math.min(...after) } : {}),
      ...(official.length > 0 ? { officialExactMs: official } : {}),
      ...(officialDates.length > 0 ? { officialDates } : {}),
      ...(inputs.launch !== undefined ? { launch: inputs.launch } : {}),
      modelUsedInInterval: usage === "positive",
      // A confirmed client refresh supplies a scoped launch fallback.
      // Without it or an official date, local brackets alone are insufficient.
      hiddenChangesPossible: official.length === 0 && officialDates.length === 0 &&
        !(inputs.launch?.covered && inputs.launch.refreshConfirmed),
      clockReliable: clockQualities.every((quality) => quality === "reliable"),
      allowMidpoint: false,
    },
    usage,
    ...(input.callTimeMs !== undefined ? { callTimeMs: input.callTimeMs } : {}),
  });
}
