// Ports the core depends on. Adapters implement these; the domain
// knows none of them. The source reader is read-only and runs each
// ingest inside one read snapshot (one transaction).

import type { DeviceId } from "../domain/identity.js";
import type { EntityId } from "../domain/identity.js";
import type { CatalogSnapshot } from "./catalog.js";
import type { Plan } from "../domain/plans.js";
import type { StorageTransaction } from "../storage/port.js";
import type { UnknownPriceReason } from "../domain/money.js";
import type { UnknownTokenLine } from "./pricing.js";
import type { RuleAssertionInput } from "./observations.js";

export interface SourceFingerprint {
  readonly schemaHash: string;
  readonly userVersion: number;
  readonly dataVersion: number;
  readonly fileSize: number;
  readonly fileInode: number;
  readonly headerChangeCounter: number;
  readonly headerSchemaCookie: number;
  /** WAL sidecar size + content hash (main-file header lags until checkpoint). */
  readonly walSize: number;
  readonly walHash: string;
}

/** One usage-bearing source row (assistant/compaction message). */
export interface SourceMessageRow {
  readonly rowid: number;
  readonly id: string;
  readonly sessionId: string;
  readonly type: string;
  readonly seq: number;
  readonly timeCreatedMs: number;
  readonly timeUpdatedMs: number;
  readonly dataJson: string;
}

export interface SourceSessionRow {
  readonly id: string;
  readonly projectId: string;
  readonly parentId?: string;
  readonly forkSessionId?: string;
  readonly forkBoundary?: string;
  readonly title?: string;
  readonly directory?: string;
  readonly agent?: string;
  readonly modelJson?: string;
  readonly timeCreatedMs: number;
  readonly timeUpdatedMs: number;
}

/** Read view inside one source snapshot transaction. */
export interface SourceSnapshotReader {
  fingerprint(): SourceFingerprint;
  readMessages(afterRowid: number, limit: number): SourceMessageRow[];
  /** Last `limit` usage-bearing rows in rowid order (tail recheck). */
  readLastMessages(limit: number): SourceMessageRow[];
  /** Usage rows after (afterUpdatedMs, afterRowid) in (time_updated,rowid) order (update tail). */
  readMessagesUpdatedSince(
    afterUpdatedMs: number,
    afterRowid: number,
    limit: number,
  ): SourceMessageRow[];
  /** One rowid page of (message_id, rowid) usage keys for reconciliation. */
  readUsageKeys(
    afterRowid: number,
    limit: number,
  ): ReadonlyArray<{ readonly messageId: string; readonly srcRowid: number }>;
  /** Active-content cutoff for staged session reverts in this snapshot. */
  readRevertBoundaries(): ReadonlyArray<{
    readonly sessionId: string;
    readonly boundarySeq: number;
  }>;
  readSession(id: string): SourceSessionRow | undefined;
  maxRowid(): number;
  /** User-typed rows after a rowid cursor (auto-signals source facts). */
  readUserMessages(afterRowid: number, limit: number): SourceMessageRow[];
  /**
   * Final-state tool-call counts per assistant message from
   * session_part: running parts excluded, completed/error counted.
   */
  readToolPartStats(): ReadonlyArray<{
    readonly messageId: string;
    readonly completed: number;
    readonly errors: number;
  }>;
}

export interface SourceReaderPort {
  withSnapshot<T>(work: (reader: SourceSnapshotReader) => T): T;
}

/** Raw revision to append (identity/hash computed by the store layer). */
export interface MessageRevisionInput {
  readonly deviceId: DeviceId;
  readonly messageId: string;
  readonly srcRowid: number;
  readonly sessionId: string;
  readonly sourceType: string;
  readonly seq: number;
  readonly timeCreatedMs: number;
  readonly timeUpdatedMs: number;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
  readonly storedCostText?: string;
  readonly rawDataJson: string;
  readonly rawHash: string;
  readonly normVersion: string;
  readonly normStatus: "ok" | "error";
  readonly tokenCounts: ReadonlyArray<{
    readonly kind: string;
    readonly unit: string;
    readonly count: bigint;
  }>;
}

export interface IngestState {
  readonly cursorRowid: number;
  readonly updatedWatermarkMs: number;
  readonly lastFullResyncAt?: number | null;
  /** Identity-only JSON (schemaHash/userVersion/schemaCookie/fileInode). */
  readonly identityJson: string;
  /** Change-signal JSON (WAL hash/size/counters) — diagnostics only. */
  readonly changeJson: string;
}

export interface IngestStorePort {
  getIngestState(tx: StorageTransaction, deviceId: DeviceId): IngestState | undefined;
  /** Returns true when a new revision row was inserted. */
  insertRevision(tx: StorageTransaction, revision: MessageRevisionInput): boolean;
  latestRawHash(
    tx: StorageTransaction,
    deviceId: DeviceId,
    messageId: string,
  ): string | undefined;
  setIngestState(
    tx: StorageTransaction,
    deviceId: DeviceId,
    state: IngestState,
  ): void;
  upsertSession(tx: StorageTransaction, deviceId: DeviceId, session: SourceSessionRow): void;
  countRevisions(tx: StorageTransaction): number;
  countRevokedRevisions(tx: StorageTransaction): number;
  countActiveRevisions(tx: StorageTransaction, deviceId: DeviceId): number;
  /**
   * Mark THIS device's revisions whose source rows no longer exist
   * (ingest reconciliation). Revisions of other devices (e.g. imported history)
   * are never revoked by another device's reconciliation.
   */
  revokeMissingRevisions(
    tx: StorageTransaction,
    deviceId: DeviceId,
    keys: readonly { readonly messageId: string; readonly srcRowid: number }[],
    revokedAtMs: number,
  ): number;
  /** Stored revisions lacking a norm row at the given version, with
   * their raw data — input for renorm-from-stored-raw passes (revoked
   * revisions whose source rows are gone still carry raw_data). */
  /** Attach a norm row (and its token counts) to an EXISTING revision
   * by id — renorm-from-stored-raw must never create a new revision. */
  insertNormForRevision(
    tx: StorageTransaction,
    revisionId: string,
    normVersion: string,
    normStatus: "ok" | "error",
    tokenCounts: ReadonlyArray<{ readonly kind: string; readonly unit: string; readonly count: bigint }>,
  ): boolean;
  listRevisionsMissingNorm(
    tx: StorageTransaction,
    deviceId: DeviceId,
    normVersion: string,
    afterRevisionId: string,
    limit: number,
  ): Array<{
    readonly revisionId: string;
    readonly messageId: string;
    readonly srcRowid: number;
    readonly sessionId: string;
    readonly sourceType: string;
    readonly seq: number;
    readonly timeCreatedMs: number;
    readonly timeUpdatedMs: number;
    readonly rawDataJson: string;
  }>;
  /**
   * Owner retention: drop stored raw message JSON older than the cutoff,
   * but only for revisions already normalized at the current generation
   * (their facts are derived and stored). Rows still missing a current
   * norm keep raw_data so renorm-from-stored-raw can still work.
   */
  evictRawData(tx: StorageTransaction, cutoffMs: number): number;
}

export interface CostRowInput {
  readonly revisionId: EntityId;
  readonly normVersion: string;
  readonly algoVersion: string;
  readonly snapshotId?: EntityId;
  /** Provenance only (not part of cost identity). */
  readonly planVersionId?: EntityId;
  readonly exactScaledUsd: bigint;
  readonly linesJson?: string;
  /** at_time | retroactive_estimate | fallback_assumption. */
  readonly pricingBasis?: string;
  /** Immutable fact identity; derived by the store when omitted. */
  readonly factId?: string;
  /** Calculation idempotency key; derived with the fact when omitted. */
  readonly idempotencyKey?: string;
  /** Prior fact this row supersedes (retroactive recalculation). */
  readonly supersedesFactId?: string;
  /** Local acceptance time; recordedAt (priced_at) is stored separately. */
  readonly acceptedAtMs?: number;
  /** Local record time (priced_at); defaults to now. */
  readonly recordedAtMs?: number;
  /** Correction operation that produced this fact, when any. */
  readonly correctionOpId?: string;
}

export interface PricingAttemptInput {
  readonly revisionId: EntityId;
  readonly normVersion: string;
  readonly algoVersion: string;
  readonly snapshotId?: EntityId;
  readonly pricingBasis?: string;
  readonly reason: UnknownPriceReason;
  /** Collection/pricing attempt identity, independent of fact identity. */
  readonly attemptId?: string;
  /** Active fact retracted by an attempt that established unknown. */
  readonly supersedesFactId?: string;
}

export interface StoredRevision {
  readonly revisionId: EntityId;
  readonly deviceId: DeviceId;
  readonly messageId: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly timeCreatedMs: number;
  readonly normStatus: "ok" | "error";
  readonly tokenCounts: ReadonlyArray<{
    readonly kind: string;
    readonly unit: string;
    readonly count: bigint;
  }>;
}

export interface PricingStorePort {
  listRevisionsForPricing(
    tx: StorageTransaction,
    afterRevisionId: string,
    limit: number,
  ): StoredRevision[];
  insertCostRow(tx: StorageTransaction, row: CostRowInput): boolean;
  insertPricingAttempt(tx: StorageTransaction, attempt: PricingAttemptInput): boolean;
  /** Fact id last retracted by an unknown-result attempt for this revision/basis.
   * `algoVersion` scopes the answer to one calculation generation. */
  retractedFactId(
    tx: StorageTransaction,
    revisionId: string,
    pricingBasis: string,
    algoVersion?: string,
  ): string | undefined;
  /** "priced" = FULL current-generation rows; "partial" = partial
   * current-generation rows; "unknown" = pricing_attempt rows. */
  countCostRows(tx: StorageTransaction, status?: "priced" | "partial" | "unknown"): number;
  /** Revisions with no FULL current-generation cost row (partial-only
   * revisions are included: they are unpriced as totals). */
  countUnpricedRevisions(tx: StorageTransaction): number;
  /**
   * Active (not superseded) fact of a revision for one basis, if any.
   * Used by recalculation to supersede instead of double-counting.
   */
  activeFact(
    tx: StorageTransaction,
    revisionId: string,
    pricingBasis: string,
    /** When given, only a head of that calculation generation counts. */
    algoVersion?: string,
  ):
    | {
        readonly factId: string;
        readonly exactScaledUsd: bigint;
        readonly linesJson?: string;
        readonly snapshotId?: string;
        readonly planVersionId?: string;
      }
    | undefined;
  /** Subset of countUnpricedRevisions: partial current-gen row and no
   * full current-gen row (all-revisions scope). */
  countPartialRevisions(tx: StorageTransaction): number;
  /** True-unknown latest-revisions (neither full nor partial
   * current-gen row) broken down by provider and latest attempt reason. */
  countUnpricedByProvider(tx: StorageTransaction): UnpricedByProviderRow[];
  /** Partial-only latest-revisions by provider (precedence:
   * full > partial > attempt), with unknown-token totals and any
   * pricing_attempt reasons retained as a sub-field. */
  countPartialByProvider(tx: StorageTransaction): PartialByProviderRow[];
}

export interface UnpricedByProviderRow {
  readonly providerId: string;
  readonly reason: string;
  readonly count: number;
}

export interface PartialByProviderRow {
  readonly providerId: string;
  /** Latest revisions in the partial bucket (counted once each). */
  readonly count: number;
  readonly unknownTokens: ReadonlyArray<{
    readonly kind: string;
    readonly unit: string;
    readonly reason: string;
    readonly count: bigint;
  }>;
  readonly attemptReasons: ReadonlyArray<{ readonly reason: string; readonly count: number }>;
}

export interface CatalogStorePort {
  saveSnapshot(tx: StorageTransaction, snapshot: CatalogSnapshot): boolean;
  listSnapshots(tx: StorageTransaction): CatalogSnapshot[];
  /** Newest snapshot per source kind (by last seen, then fetched). */
  listLatestSnapshots(tx: StorageTransaction): CatalogSnapshot[];
  countSnapshots(tx: StorageTransaction): number;
}

export interface PlanStorePort {
  /** Returns true when at least one new plan version was inserted. */
  savePlan(tx: StorageTransaction, plan: Plan): boolean;
  listPlans(tx: StorageTransaction): Plan[];
}

export interface ResidualObservationInput {
  readonly id: EntityId;
  readonly accountScope: string;
  readonly kind: "observed" | "estimated";
  readonly observedAtMs: number;
  readonly payloadJson: string;
}

export interface SidecarStorePort
  extends IngestStorePort, PricingStorePort, CatalogStorePort, PlanStorePort {
  deviceId(tx: StorageTransaction): DeviceId | undefined;
  setDeviceId(tx: StorageTransaction, deviceId: DeviceId): void;
  saveResidualObservation(tx: StorageTransaction, row: ResidualObservationInput): boolean;
  integrityReport(tx: StorageTransaction): {
    readonly integrityOk: boolean;
    readonly foreignKeyViolations: number;
  };
  countStaleSnapshots(tx: StorageTransaction, cutoffMs: number): number;
  /** Deletes all user data rows (keeps meta); returns per-table counts. */
  deleteAllData(tx: StorageTransaction): Record<string, number>;
  /** SQLite VACUUM INTO snapshot at path (outside any transaction). */
  backupTo(path: string): void;
  /** Reclaim space after bulk deletes (outside any transaction). */
  vacuum(): void;
  /**
   * Revision ids already FULLY priced under (norm, algo), optionally
   * only for the given pricing bases — partial rows do not skip
   * repricing (they are retryable). Lets a strict run supersede a
   * retroactive estimate without double-counting (facts view picks
   * the best basis per revision).
   */
  pricedRevisionKeys(
    tx: StorageTransaction,
    normVersion: string,
    algoVersion: string,
    bases?: readonly string[],
  ): Set<string>;
  /** All priced cost rows joined with revision facts, for reports/reconcile. */
  listPricedFacts(
    tx: StorageTransaction,
    generation?: { readonly algoVersion?: string; readonly normVersion?: string },
  ): PricedFact[];
  /** Generic meta key/value (device-local secrets and cursors live here). */
  getMetaValue(tx: StorageTransaction, key: string): string | undefined;
  setMetaValue(tx: StorageTransaction, key: string, value: string): void;
  /**
   * Full reconciliation of signal features for one device: upsert
   * the given rows, delete stored facts whose message is no longer
   * present in the active source (including staged-revert tails).
   */
  reconcileUserMessages(
    tx: StorageTransaction,
    deviceId: DeviceId,
    rows: readonly UserMessageFactInput[],
  ): { readonly upserted: number; readonly deleted: number };
  /**
   * Delete automatic outcomes for the given messages (recompute
   * retraction: signals are derived facts, regenerated each run).
   */
  deleteAutomaticOutcomes(
    tx: StorageTransaction,
    deviceId: DeviceId,
    messageIds: readonly string[],
  ): number;
  listUserMessages(tx: StorageTransaction, deviceId: DeviceId): UserMessageFact[];
  /** Latest assistant/compaction revision per message, for attribution and retraction scope. */
  listAssistantMessagesForSignals(
    tx: StorageTransaction,
    deviceId: DeviceId,
  ): AssistantSignalFact[];
  /**
   * Canonical token counts for the given revisions (current norm
   * version). Caller passes revision ids from listPricedFacts, so
   * fork/latest-revision/basis guards there apply to the totals too.
   */
  listTokenCountsByRevision(
    tx: StorageTransaction,
    revisionIds: readonly string[],
  ): Array<{
    readonly revisionId: string;
    readonly normVersion: string;
    readonly kind: string;
    readonly unit: string;
    readonly count: bigint;
  }>;
  /** Stored generation breakdown of msg_cost (algo/norm stamps with
   * row/revision counts and priced_at range), for doctor/compare. */
  generationBreakdown(
    tx: StorageTransaction,
  ): Array<{
    readonly algoVersion: string;
    readonly normVersion: string;
    readonly rows: number;
    readonly revisions: number;
    readonly firstPricedAtMs: number;
    readonly lastPricedAtMs: number;
    /** Rows classified full (legacy rows without completeness count full). */
    readonly fullRows: number;
    readonly partialRows: number;
    readonly partialRevisions: number;
  }>;
  /**
   * Inputs for the dated-tariff report of one revision: its immutable
   * fact chain (as-of metadata), recorded boundary evidence and the
   * latest launch. `acceptedAtMs` is the separate local acceptance time
   * (`msg_cost.accepted_at`); legacy rows without a fact id fall back to
   * `pricedAtMs`.
   */
  tariffReportInputs(tx: StorageTransaction, revisionId: string): {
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
  };
  /**
   * Observer lease/fencing primitives (Phase iv). The core owns the
   * contract; the store only persists the lease in meta atomically.
   */
  observerLease(
    tx: StorageTransaction,
    input: { readonly owner: string; readonly nowMs: number; readonly ttlMs: number },
  ): { readonly fence: number } | undefined;
  observerCommitAttempt(
    tx: StorageTransaction,
    input: {
      readonly attemptId: string;
      readonly fence: number;
      readonly nowMs: number;
      readonly state: string;
    },
  ): void;
  observerInterruptedAttempts(
    tx: StorageTransaction,
    olderThanMs: number,
  ): readonly string[];
  insertDecisionEvent(tx: StorageTransaction, event: DecisionEventInput): boolean;
  listDecisionEvents(tx: StorageTransaction, limit: number): StoredDecisionEvent[];
  recordOutcome(tx: StorageTransaction, outcome: OutcomeInput): boolean;
  listOutcomes(tx: StorageTransaction, limit: number): StoredOutcome[];
  /** Retained rule assertions for bounded dated-rule resolution in pricing. */
  listRuleAssertions(tx: StorageTransaction): readonly RuleAssertionInput[];
  exportTables(tx: StorageTransaction): Record<string, unknown[]>;
  /** Insert counts per table plus `<table>_dropped_existing_snapshot` counts
   * for imported snapshot children deliberately not merged into existing rows. */
  importTables(
    tx: StorageTransaction,
    payload: Record<string, unknown[]>,
  ): Record<string, number>;
}

interface PricedFactBase {
  readonly revisionId: EntityId;
  /** Immutable fact id of the selected row, when the store has one. */
  readonly factId?: string;
  readonly deviceId: DeviceId;
  readonly messageId: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly timestampMs: number;
  readonly snapshotId?: EntityId;
  readonly pricingBasis: string;
  /** Generation stamps of the row this fact displays under. */
  readonly algoVersion?: string;
  readonly normVersion?: string;
  /** Plan version attributed at pricing time (provenance for tier selection). */
  readonly planVersionId?: EntityId;
}

/** A fully priced fact: `exactScaledUsd` is the message total. */
export type FullPricedFact = PricedFactBase & {
  readonly completeness: "full";
  readonly exactScaledUsd: bigint;
  readonly unknownLines: readonly [];
};

/** A partial fact: `knownExactScaledUsd` is the known-lines sum only,
 * never a message total and never quota-bearing. */
export type PartialPricedFact = PricedFactBase & {
  readonly completeness: "partial";
  readonly knownExactScaledUsd: bigint;
  readonly unknownLines: readonly UnknownTokenLine[];
};

export type PricedFact = FullPricedFact | PartialPricedFact;

/** Exact total of a full fact; undefined for partial facts. */
export function fullExactScaledUsd(fact: PricedFact): bigint | undefined {
  return fact.completeness === "full" ? fact.exactScaledUsd : undefined;
}

/** Signal features of one user message (no raw text is ever stored). */
export interface UserMessageFactInput {
  readonly deviceId: DeviceId;
  readonly messageId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly timeCreatedMs: number;
  readonly timeUpdatedMs: number;
  /** HMAC-SHA256 (device secret) of the normalized text, hex. */
  readonly textHash: string;
  readonly wordCount: number;
  readonly charLen: number;
  readonly reworkMarker: boolean;
  readonly stopContinuation: boolean;
}

export interface UserMessageFact extends UserMessageFactInput {
  /** Inside a forked session before its creation: a copied-history row. */
  readonly preForkCopy: boolean;
}

export interface AssistantSignalFact {
  readonly messageId: string;
  readonly sessionId: string;
  readonly sourceType: string;
  readonly revoked: boolean;
  readonly seq: number;
  readonly timeCreatedMs: number;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
  readonly preForkCopy: boolean;
}

export interface OutcomeInput {
  readonly id: EntityId;
  readonly recordedAtMs: number;
  readonly deviceId?: DeviceId;
  readonly messageId?: string;
  readonly sessionId?: string;
  /** decision_journal event this outcome belongs to (loose ref, no FK). */
  readonly decisionId?: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly taskClass?: string;
  readonly verdict: "success" | "failure";
  readonly source: "manual" | "automatic";
  readonly signal?: string;
  readonly reason?: string;
}

export type StoredOutcome = OutcomeInput;

export type StoredDecisionEvent = DecisionEventInput;

export interface DecisionEventInput {
  readonly id: EntityId;
  readonly shownAtMs: number;
  /** Loose composite outcome linkage (no FK: decisions precede messages). */
  readonly deviceId?: DeviceId;
  readonly messageId?: string;
  readonly sessionId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
  readonly taskClass?: string;
  readonly recommendationJson: string;
  readonly reaction?: string;
  readonly source: "manual" | "automatic";
  readonly reason?: string;
}
