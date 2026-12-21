import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import { render } from "solid-js/web";
import {
  buildHash, parseHash,
  type ParsedRoute, type RouteName,
} from "../../src/routes.js";
import type {
  ExactCost, ModelCardData, ModelListData, Percent, PercentDelta, PlanData,
  Provenance, QuotaData, RuleDetailData, RuleListData, RulePredicateView,
  Section, SpendDetailData, SpendListData, SpendResponseData, TariffReportView,
  TransferResponseData,
  ViewEnvelope,
} from "../../src/contract.js";
import {
  formatLocalWithZone, isoToWallInput, localOffsetEastMinutes, wallTimeToIso,
} from "../../src/datetime.js";
import "./styles.css";

const NAV: readonly { readonly name: RouteName; readonly label: string; readonly href: string }[] = [
  { name: "quota", label: "Quota", href: "#/quota" },
  { name: "spend", label: "Spend", href: "#/spend" },
  { name: "models", label: "Models", href: "#/models" },
  { name: "modelCard", label: "Model card", href: "#/models" },
  { name: "plan", label: "Plan", href: "#/plan" },
  { name: "rules", label: "Rules", href: "#/rules" },
  { name: "ruleDetail", label: "Rule detail", href: "#/rules" },
  { name: "status", label: "Data status", href: "#/status" },
  { name: "transfer", label: "Transfer", href: "#/transfer" },
];

const TITLES: Record<RouteName, string> = {
  quota: "Quota",
  spend: "Spend",
  models: "Models",
  modelCard: "Model card",
  plan: "Plan",
  rules: "Rules",
  ruleDetail: "Rule detail",
  status: "Data status",
  transfer: "Transfer",
};

// Client-owned localized strings (server sends codes only).
const ERROR_TEXT: Record<string, string> = {
  invalid_selector: "The link or filters are invalid.",
  not_found: "Nothing was found for this link.",
  sidecar_missing: "The sidecar database is missing. Start the server again after closing other programs that use it, or check the launch configuration.",
  source_missing: "The source database is missing.",
  unsupported_layout: "The sidecar database layout is unsupported. It is not migrated automatically.",
  schema_gate_failed: "The source database did not pass its schema check.",
  sidecar_busy: "The sidecar database is busy. Close the other program and restart the server.",
  io_failed: "The data could not be read.",
  artifact_missing: "The selected transfer artifact file is missing.",
  artifact_unreadable: "The selected transfer artifact file could not be read.",
  artifact_invalid: "The selected transfer artifact is not a valid file for this preview.",
  artifact_checksum_missing: "The selected transfer artifact has no payload checksum.",
  artifact_checksum_malformed: "The selected transfer artifact checksum is malformed.",
  artifact_checksum_mismatch: "The selected transfer artifact checksum does not match its contents (file changed or corrupted).",
  artifact_version_unsupported: "The selected transfer artifact uses an unsupported schema version.",
  artifact_unsafe_timestamp: "The selected transfer artifact has an unsafe timestamp.",
  internal_error: "Something went wrong while reading the data.",
};
const NOTICE_TEXT: Record<string, string> = {
  coverage_provisional: "Coverage is provisional: this is not proven account-wide coverage.",
  observation_reset_passed: "The reset time has passed.",
  observation_stale: "The observation is stale.",
  partial_facts_excluded: "Partial facts are excluded from totals.",
  snapshot_archived: "This catalog snapshot is archived (not trusted).",
  catalog_stale: "This catalog snapshot is stale by age.",
  identity_config_invalid: "Some local identity entries were invalid and ignored.",
  payload_evicted: "Some stored payloads were evicted; metadata only is shown.",
  privacy_policy_applied: "An owner privacy policy layer was applied.",
  counterfactual_excluded: "Counterfactual era shares are comparison assumptions and are excluded from quota totals.",
  assumption_used: "A derived/assumed value is used; assumed fields are named.",
  rule_unverified: "This rule is imported and unverified.",
  report_unmatched: "No matching report is recorded.",
};
const UNKNOWN_TEXT: Record<string, string> = {
  not_recorded: "not recorded",
  no_source: "no source",
  insufficient_evidence: "insufficient evidence",
  incomparable_scope: "incomparable scope",
  unsupported: "unsupported",
  invalid_data: "invalid data",
  request_failed: "request failed",
};

function genericCodeText(map: Record<string, string>, code: string): string {
  return map[code] ?? "Unavailable.";
}

interface EnvelopeLike {
  readonly completeness?: string;
  readonly freshness?: string;
  readonly error?: { readonly code?: string };
  readonly notices?: readonly { readonly code?: string }[];
  readonly unknown?: readonly { readonly code?: string; readonly reason?: string }[];
  readonly data?: unknown;
}

function EnvelopeMessages(props: { readonly env: EnvelopeLike }) {
  return (
    <>
      <Show when={props.env.error?.code !== undefined}>
        <div class="state-box" role="alert">
          <p>{genericCodeText(ERROR_TEXT, props.env.error?.code ?? "")}</p>
        </div>
      </Show>
      <Show when={(props.env.notices ?? []).length > 0}>
        <ul>
          {(props.env.notices ?? []).map((n) => (
            <li>{genericCodeText(NOTICE_TEXT, n.code ?? "")}</li>
          ))}
        </ul>
      </Show>
      <Show when={props.env.completeness === "partial" || props.env.completeness === "unknown"}>
        <p>
          <span class="badge">{props.env.completeness}</span>
          {(props.env.unknown ?? []).map((u) => (
            <span class="badge">{`${u.code ?? "view"}: ${genericCodeText(UNKNOWN_TEXT, u.reason ?? "")}`}</span>
          ))}
        </p>
      </Show>
    </>
  );
}

function SectionFields(props: { readonly label: string; readonly section: EnvelopeLike }) {
  const data = () => (props.section.data ?? {}) as Record<string, unknown>;
  const rows = () => Object.entries(data()).filter(([, v]) => v !== undefined);
  return (
    <section aria-label={props.label}>
      <h3>{props.label}</h3>
      <p><span class="badge">{props.section.completeness ?? "unknown"}</span></p>
      <EnvelopeMessages env={props.section} />
      <Show when={rows().length > 0} fallback={<p>No data.</p>}>
        <dl>
          {rows().map(([k, v]) => (
            <>
              <dt>{k}</dt>
              <dd><code>{typeof v === "object" ? JSON.stringify(v) : String(v)}</code></dd>
            </>
          ))}
        </dl>
      </Show>
    </section>
  );
}

function CopyButton(props: { readonly label: string; readonly text: string }) {
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(props.text).catch(() => undefined);
      }}
    >
      {props.label}
    </button>
  );
}

type AnyRecord = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function TimeOrUnknown(props: { readonly ms?: number }) {
  return props.ms !== undefined ? <TimeText ms={props.ms} /> : <span>unknown</span>;
}

function StatusSectionBody(props: { readonly name: string; readonly data: AnyRecord }) {
  const d = () => props.data;
  switch (props.name) {
    case "source":
      return (
        <dl>
          <dt>Source</dt><dd>{d()["sourceLabel"] ?? "unknown"}</dd>
          <dt>Schema gate</dt><dd>{d()["schemaGate"] ?? "unknown"}</dd>
        </dl>
      );
    case "sidecar":
      return (
        <dl>
          <dt>Layout</dt><dd>{d()["layout"] ?? "unknown"}</dd>
          <dt>Size (bytes)</dt><dd>{d()["sizeBytes"] ?? "unknown"}</dd>
          <dt>Device id</dt>
          <dd>{d()["deviceId"] !== undefined ? <code>{d()["deviceId"]}</code> : "unknown"}</dd>
          <dt>Integrity check</dt><dd>{d()["integrityCheck"] ?? "unknown"}</dd>
          <dt>Foreign-key check</dt><dd>{d()["foreignKeyCheck"] ?? "unknown"}</dd>
        </dl>
      );
    case "identity": {
      const inst = d()["installation"] as AnyRecord | undefined;
      return (
        <>
          <p>
            {d()["installationInitialized"] === true
              ? <>
                  {"This installation: "}
                  <code>{inst?.["deviceId"]}</code>
                  {inst?.["localLabel"] !== undefined
                    ? ` (${String(inst["localLabel"])} — local label)`
                    : " (no local label)"}
                </>
              : "Installation not initialized."}
          </p>
          <Show when={(d()["subscriptions"] ?? []).length > 0}>
            <table>
              <caption>Local subscription labels</caption>
              <thead><tr>
                <th scope="col">Provider</th><th scope="col">Tier</th>
                <th scope="col">Plan version</th><th scope="col">Local label</th>
                <th scope="col">Owner label</th>
              </tr></thead>
              <tbody>
                {(d()["subscriptions"] ?? []).map((s: AnyRecord) => (
                  <tr>
                    <td>{s["provider"]}</td><td>{s["tier"]}</td>
                    <td>{s["planVersionId"] !== undefined ? <code>{s["planVersionId"]}</code> : "unknown"}</td>
                    <td>{s["localLabel"] ?? "no local label"}</td>
                    <td>{s["localOwnerLabel"] ?? "no owner label"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
          <Show when={(d()["devices"] ?? []).length > 0} fallback={<p>No devices recorded.</p>}>
            <table>
              <caption>Devices seen in this data</caption>
              <thead><tr>
                <th scope="col">Device fingerprint</th><th scope="col">Origin</th>
                <th scope="col">Local label</th><th scope="col">Revisions</th>
                <th scope="col">Facts</th><th scope="col">Outcomes</th>
                <th scope="col">Launches</th><th scope="col">First activity</th>
                <th scope="col">Last activity</th>
              </tr></thead>
              <tbody>
                {(d()["devices"] ?? []).map((dv: AnyRecord) => (
                  <tr>
                    <td>{dv["deviceId"] !== undefined ? <code>{dv["deviceId"]}</code> : "unattributed"}</td>
                    <td>{dv["origin"]}</td>
                    <td>{dv["localLabel"] ?? "no local label"}</td>
                    <td>{dv["revisions"]}</td><td>{dv["facts"]}</td>
                    <td>{dv["outcomes"]}</td><td>{dv["launches"]}</td>
                    <td><TimeOrUnknown ms={dv["firstActivityMs"]} /></td>
                    <td><TimeOrUnknown ms={dv["lastActivityMs"]} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </>
      );
    }
    case "catalog": {
      const snapshots = (d()["snapshots"] ?? d()["snapshot"] !== undefined
        ? (d()["snapshot"] !== undefined ? [d()["snapshot"]] : d()["snapshots"]) : []) as AnyRecord[];
      return (
        <Show when={snapshots.length > 0} fallback={<p>No catalog snapshots recorded.</p>}>
          <table>
            <caption>Catalog snapshots</caption>
            <thead><tr>
              <th scope="col">Snapshot</th><th scope="col">Source</th>
              <th scope="col">Fetched</th><th scope="col">Last seen</th>
              <th scope="col">Models / rates / multipliers</th>
              <th scope="col">Trust</th><th scope="col">Freshness</th>
            </tr></thead>
            <tbody>
              {snapshots.map((s) => (
                <tr>
                  <td>
                    <a href={buildHash(["status"], { section: "catalog", id: String(s["id"] ?? "") })}>
                      <code>{s["id"]}</code>
                    </a>
                  </td>
                  <td>{s["sourceKind"]}</td>
                  <td><TimeOrUnknown ms={s["fetchedAtMs"]} /></td>
                  <td><TimeOrUnknown ms={s["lastSeenAtMs"]} /></td>
                  <td>{`${s["counts"]?.["models"] ?? "unknown"} / ${s["counts"]?.["rates"] ?? "unknown"} / ${s["counts"]?.["multipliers"] ?? "unknown"}`}</td>
                  <td>
                    {s["trustState"] === "archived"
                      ? <>
                          {"archived "}
                          <code>{`modeltally catalog trust --snapshot ${String(s["id"])} --sidecar <sidecar> --db <db>`}</code>
                          <CopyButton label="Copy trust command" text={`modeltally catalog trust --snapshot ${String(s["id"])} --sidecar <sidecar> --db <db>`} />
                        </>
                      : s["trustState"]}
                  </td>
                  <td>{s["freshness"]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      );
    }
    case "ingest":
      return (
        <dl>
          <dt>Cursor rowid</dt><dd>{d()["cursorRowid"] ?? "unknown"}</dd>
          <dt>Watermark</dt><dd>{d()["watermark"] ?? "unknown"}</dd>
          <dt>Last state update</dt><dd><TimeOrUnknown ms={d()["lastStateUpdateMs"]} /></dd>
          <dt>Last full resync</dt><dd><TimeOrUnknown ms={d()["lastFullResyncMs"]} /></dd>
          <dt>Change flags</dt><dd>not recorded (not stored in the sidecar)</dd>
        </dl>
      );
    case "observations":
      return (
        <>
          <Show when={(d()["catalogObservations"] ?? []).length > 0}>
            <table>
              <caption>Catalog observations</caption>
              <thead><tr>
                <th scope="col">Id</th><th scope="col">Kind</th><th scope="col">Source</th>
                <th scope="col">Status</th><th scope="col">Completeness</th>
                <th scope="col">HTTP</th><th scope="col">Observed</th>
                <th scope="col">Accepted</th><th scope="col">Payload</th>
                <th scope="col">Payload expiry</th>
              </tr></thead>
              <tbody>
                {(d()["catalogObservations"] ?? []).map((o: AnyRecord) => (
                  <tr>
                    <td><code>{o["id"]}</code></td><td>{o["kind"]}</td><td>{o["sourceKind"]}</td>
                    <td>{o["status"]}</td><td>{o["completeness"]}</td>
                    <td>{o["httpStatus"] ?? "unknown"}</td>
                    <td><TimeOrUnknown ms={o["observedAtMs"]} /></td>
                    <td><TimeOrUnknown ms={o["acceptedAtMs"]} /></td>
                    <td>{o["payloadState"]}</td>
                    <td><TimeOrUnknown ms={o["payloadExpiresAtMs"]} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
          <Show when={(d()["interpretations"] ?? []).length > 0}>
            <table>
              <caption>Interpretations</caption>
              <thead><tr>
                <th scope="col">Id</th><th scope="col">Observation</th><th scope="col">Interpreter</th>
                <th scope="col">Interpreted</th><th scope="col">Inventory</th>
                <th scope="col">Prices</th><th scope="col">Attributes</th>
              </tr></thead>
              <tbody>
                {(d()["interpretations"] ?? []).map((i: AnyRecord) => (
                  <tr>
                    <td><code>{i["id"]}</code></td>
                    <td><code>{i["observationId"]}</code></td>
                    <td>{i["interpreter"]}</td>
                    <td><TimeOrUnknown ms={i["interpretedAtMs"]} /></td>
                    <td>{i["inventoryStatus"]}</td><td>{i["pricesStatus"]}</td>
                    <td>{i["attributesStatus"]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
          <Show when={(d()["residualObservations"] ?? []).length > 0}>
            <table>
              <caption>Residual provider observations</caption>
              <thead><tr>
                <th scope="col">Observation</th><th scope="col">Account scope</th>
                <th scope="col">Kind</th><th scope="col">Observed</th>
                <th scope="col">Windows</th><th scope="col">Payload</th>
              </tr></thead>
              <tbody>
                {(d()["residualObservations"] ?? []).map((r: AnyRecord) => (
                  <tr>
                    <td><code>{r["observationId"]}</code></td>
                    <td>{r["accountScope"]}</td><td>{r["kind"]}</td>
                    <td><TimeOrUnknown ms={r["observedAtMs"]} /></td>
                    <td>
                      {(r["windows"] ?? []).map((w: AnyRecord) =>
                        `${String(w["windowKey"])}: ${w["usedPercent"] !== undefined ? `${w["usedPercent"]["value"]} scaled %` : "unknown"}${w["status"] === "unknown" ? " (status unknown)" : ""}`)}
                    </td>
                    <td>{r["payloadState"]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
          <Show when={(d()["catalogObservations"] ?? []).length === 0 &&
            (d()["interpretations"] ?? []).length === 0 &&
            (d()["residualObservations"] ?? []).length === 0}>
            <p>No observations recorded.</p>
          </Show>
        </>
      );
    case "retention":
      return (
        <>
          <dl>
            <dt>Payload max bytes</dt><dd>{d()["payloadMaxBytes"] ?? "not recorded"}</dd>
            <dt>Payload TTL (ms)</dt><dd>{d()["payloadTtlMs"] ?? "not recorded"}</dd>
            <dt>Payload budget bytes</dt><dd>{d()["payloadBudgetBytes"] ?? "not recorded"}</dd>
            <dt>Raw-data days</dt><dd>{d()["rawDataDays"] ?? "not recorded"}</dd>
            <dt>Observer committed-marker cap</dt>
            <dd>{d()["observerCommittedMarkerCap"] ?? "not recorded"}</dd>
          </dl>
          <Show when={(d()["payloadExpiries"] ?? []).length > 0}>
            <table>
              <caption>Payload expiries</caption>
              <thead><tr><th scope="col">Payload</th><th scope="col">Expires</th></tr></thead>
              <tbody>
                {(d()["payloadExpiries"] ?? []).map((e: AnyRecord) => (
                  <tr><td><code>{e["id"]}</code></td><td><TimeOrUnknown ms={e["expiresAtMs"]} /></td></tr>
                ))}
              </tbody>
            </table>
          </Show>
        </>
      );
    case "launches":
      return (
        <Show when={(d()["launches"] ?? []).length > 0} fallback={<p>No launches recorded.</p>}>
          <table>
            <caption>Observer launches</caption>
            <thead><tr>
              <th scope="col">Run</th><th scope="col">Device</th><th scope="col">Anchor</th>
              <th scope="col">Source</th><th scope="col">Launched</th><th scope="col">Heartbeat</th>
              <th scope="col">Closed</th><th scope="col">Refresh</th><th scope="col">Covered</th>
            </tr></thead>
            <tbody>
              {(d()["launches"] ?? []).map((l: AnyRecord) => (
                <tr>
                  <td><code>{l["runId"]}</code></td>
                  <td>{l["deviceId"] !== undefined ? <code>{l["deviceId"]}</code> : "unknown"}</td>
                  <td>{l["anchor"] ?? "unknown"}</td><td>{l["source"] ?? "unknown"}</td>
                  <td><TimeOrUnknown ms={l["launchedAtMs"]} /></td>
                  <td><TimeOrUnknown ms={l["heartbeatAtMs"]} /></td>
                  <td><TimeOrUnknown ms={l["closedAtMs"]} /></td>
                  <td>{l["refreshStatus"] ?? "unknown"}</td>
                  <td>{l["covered"] === null ? "unknown" : l["covered"] ? "covered" : "uncovered"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      );
    case "generations":
      return (
        <dl>
          <dt>Normalization generations (normgen-*)</dt>
          <dd>{(d()["normGenerations"] ?? []).map((g: AnyRecord) => `${String(g["stamp"])}: ${String(g["rows"])} rows`).join("; ") || "none recorded"}</dd>
          <dt>Pricing generations (pricegen-*)</dt>
          <dd>{(d()["priceGenerations"] ?? []).map((g: AnyRecord) => `${String(g["stamp"])}: ${String(g["rows"])} rows`).join("; ") || "none recorded"}</dd>
        </dl>
      );
    case "counts":
      return (
        <>
          <dl>
            <dt>Revisions</dt><dd>{d()["revisions"] ?? "unknown"}</dd>
            <dt>Pricing attempts</dt><dd>{d()["pricingAttempts"] ?? "unknown"}</dd>
          </dl>
          <Show when={(d()["populations"] ?? []).length > 0}>
            <table>
              <caption>Populations (attempts and fact rows are not distinct calls)</caption>
              <thead><tr><th scope="col">Population</th><th scope="col">Count</th></tr></thead>
              <tbody>
                {(d()["populations"] ?? []).map((p: AnyRecord) => (
                  <tr><td>{p["code"]}</td><td>{p["count"]}</td></tr>
                ))}
              </tbody>
            </table>
          </Show>
          <Show when={(d()["pricedByProvider"] ?? []).length > 0}>
            <table>
              <caption>By provider</caption>
              <thead><tr>
                <th scope="col">Provider</th><th scope="col">Full facts</th>
                <th scope="col">Partial facts</th><th scope="col">Unpriced revisions</th>
              </tr></thead>
              <tbody>
                {(d()["pricedByProvider"] ?? []).map((p: AnyRecord) => (
                  <tr>
                    <td>{p["provider"]}</td><td>{p["fullFacts"]}</td>
                    <td>{p["partialFacts"]}</td><td>{p["unpricedRevisions"]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </>
      );
    default:
      return <SectionFields label={props.name} section={{ completeness: "known", data: d() }} />;
  }
}

const STATUS_SECTION_LINKS: readonly { readonly name: string; readonly label: string }[] = [
  { name: "source", label: "Source" },
  { name: "sidecar", label: "Sidecar" },
  { name: "identity", label: "Identity" },
  { name: "catalog", label: "Catalog" },
  { name: "ingest", label: "Ingest" },
  { name: "observations", label: "Observations" },
  { name: "retention", label: "Retention" },
  { name: "launches", label: "Launches" },
  { name: "generations", label: "Generations" },
  { name: "counts", label: "Counts" },
];

function StatusView(props: { readonly env: EnvelopeLike; readonly route: ParsedRoute }) {
  const sections = (): [string, EnvelopeLike][] => {
    const data = (props.env.data ?? {}) as Record<string, unknown>;
    if (data["result"] !== undefined && typeof data["result"] === "object") {
      return [[String(data["section"] ?? "section"), data["result"] as EnvelopeLike]];
    }
    return Object.entries(data).filter(([, v]) => {
      return typeof v === "object" && v !== null && "completeness" in (v as object);
    }) as [string, EnvelopeLike][];
  };
  const isDetail = () => props.route.query["section"] === "catalog" && props.route.query["id"] !== undefined;
  return (
    <>
      <Show when={!isDetail()}>
        <nav aria-label="Status sections">
          <ul>
            {STATUS_SECTION_LINKS.map((s) => (
              <li><a href={buildHash(["status"], { section: s.name })}>{s.label}</a></li>
            ))}
            <li><a href={buildHash(["transfer"])}>Transfer artifacts and reports</a></li>
          </ul>
        </nav>
      </Show>
      <Show when={isDetail()}>
        <Breadcrumbs trail={[
          { label: "Data status", href: buildHash(["status"]) },
          { label: "Catalog snapshot" },
        ]} />
      </Show>
      <EnvelopeMessages env={props.env} />
      {sections().map(([name, section]) => (
        <section aria-label={name}>
          <h2>{name}</h2>
          <p><span class="badge">{section.completeness ?? "unknown"}</span>
            <span class="badge">{section.freshness ?? "unknown"}</span></p>
          <EnvelopeMessages env={section} />
          <Show when={section.data !== undefined} fallback={<p>No data in this section.</p>}>
            <StatusSectionBody name={name} data={(section.data ?? {}) as AnyRecord} />
          </Show>
        </section>
      ))}
    </>
  );
}

function formatFactor(scaled: string): string {
  let value: bigint;
  try { value = BigInt(scaled); } catch { return scaled; }
  const whole = value / 10_000n;
  const frac = (value % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return `×${whole.toString()}${frac === "" ? "" : `.${frac}`}`;
}

function TriStateText(props: { readonly value: boolean | null | undefined }) {
  return <span>{props.value === true ? "yes" : props.value === false ? "no" : "unknown"}</span>;
}

function ModelsView(props: { readonly route: ParsedRoute; readonly env: ViewEnvelope<ModelListData> }) {
  const data = () => props.env.data;
  const [provider, setProvider] = createSignal(props.route.query["provider"] ?? "");
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <p>Current catalog at read time. Host eligibility is unreported in standalone v1.</p>
      <form
        class="filters"
        onSubmit={(ev: SubmitEvent) => {
          ev.preventDefault();
          const params: Record<string, string> = {};
          if (provider().trim() !== "") params["provider"] = provider().trim();
          window.location.hash = buildHash(["models"], params);
        }}
      >
        <label for="models-provider">Provider
          <input id="models-provider" type="text" value={provider()} onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)} />
        </label>
        <button type="submit">Filter</button>
      </form>
      <Show when={data()?.items.data !== undefined} fallback={<EnvelopeMessages env={data()?.items ?? props.env} />}>
        <Show when={(data()?.items.data ?? []).length > 0} fallback={<p>No models in the current catalog.</p>}>
          <table>
            <caption>Models</caption>
            <thead><tr>
              <th scope="col">Provider</th><th scope="col">Model</th>
              <th scope="col">Era</th><th scope="col">Host eligibility</th>
            </tr></thead>
            <tbody>
              {(data()?.items.data ?? []).map((m) => (
                <tr>
                  <td>{m.provider}</td>
                  <td><a href={buildHash(["models", m.provider, m.model])}>{m.model}</a></td>
                  <td>{m.era}</td>
                  <td>{m.hostAllowed === "unreported" ? "unreported" : m.hostAllowed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
        <Show when={data()?.nextPage !== undefined}>
          <p>
            <a href={buildHash(["models"], {
              ...(props.route.query["provider"] !== undefined ? { provider: props.route.query["provider"] as string } : {}),
              page: data()?.nextPage as string,
            })}>Next page</a>
          </p>
        </Show>
      </Show>
    </>
  );
}

function ModelCardView(props: { readonly route: ParsedRoute; readonly env: ViewEnvelope<ModelCardData> }) {
  const data = () => props.env.data;
  const provider = () => props.route.pathParams["provider"] ?? "";
  const model = () => props.route.pathParams["model"] ?? "";
  const [asOf, setAsOf] = createSignal(isoToLocalInput(props.route.query["asOf"]));
  const asOfWall0 = asOf();
  const asOfIso0 = props.route.query["asOf"];
  const [variant, setVariant] = createSignal(props.route.query["variant"] ?? "");
  const [taskClass, setTaskClass] = createSignal(props.route.query["taskClass"] ?? "");
  const [device, setDevice] = createSignal(props.route.query["device"] ?? "");
  const terms = () => data()?.terms;
  const privacy = () => data()?.privacy;
  const spend = () => data()?.spend;
  return (
    <>
      <Breadcrumbs trail={[
        { label: "Models", href: buildHash(["models"]) },
        { label: `${provider()} / ${model()}` },
      ]} />
      <EnvelopeMessages env={props.env} />
      <section aria-label="Host eligibility">
        <h2>Host eligibility</h2>
        <p>
          <span class="badge">{data()?.hostAllowed.data?.status ?? "unreported"}</span>
          {" — No source: host eligibility is unreported in standalone v1 (no host catalog input)."}
        </p>
      </section>
      <form
        class="filters"
        onSubmit={(ev: SubmitEvent) => {
          ev.preventDefault();
          const params: Record<string, string> = {};
          if (asOf() !== "") params["asOf"] = preservedIsoValue(asOfIso0, asOfWall0, asOf());
          if (variant().trim() !== "") params["variant"] = variant().trim();
          if (taskClass().trim() !== "") params["taskClass"] = taskClass().trim();
          if (device().trim() !== "") params["device"] = device().trim();
          window.location.hash = buildHash(["models", provider(), model()], params);
        }}
      >
        <label for="card-asof">As of (catalog/privacy cutoff, local)
          <input id="card-asof" type="datetime-local" step="0.001" value={asOf()} onInput={(ev) => setAsOf((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="card-variant">Variant
          <input id="card-variant" type="text" value={variant()} onInput={(ev) => setVariant((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="card-task">Task class
          <input id="card-task" type="text" value={taskClass()} onInput={(ev) => setTaskClass((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="card-device">Device
          <input id="card-device" type="text" value={device()} onInput={(ev) => setDevice((ev.target as HTMLInputElement).value)} />
        </label>
        <button type="submit">Apply</button>
      </form>
      <section aria-label="Identity">
        <h2>Identity</h2>
        <dl>
          <dt>Provider</dt><dd>{data()?.identity.data?.provider ?? provider()}</dd>
          <dt>Model</dt><dd><code>{data()?.identity.data?.model ?? model()}</code></dd>
        </dl>
        <p>
          <a href={buildHash(["rules"], { provider: provider(), model: model() })}>
            Rules scoped to this model
          </a>
        </p>
        <Show when={(data()?.identity.data?.aliases ?? []).length > 0}>
          <table>
            <caption>Aliases</caption>
            <thead><tr><th scope="col">Alias</th><th scope="col">Canonical model</th><th scope="col">Ambiguous</th></tr></thead>
            <tbody>
              {(data()?.identity.data?.aliases ?? []).map((a) => (
                <tr>
                  <td><code>{a.alias}</code></td>
                  <td>{a.canonicalModelId !== undefined ? <code>{a.canonicalModelId}</code> : "unknown"}</td>
                  <td>{a.ambiguous ? "ambiguous" : "no"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      </section>
      <section aria-label="Catalog terms">
        <h2>Catalog terms (dated)</h2>
        <EnvelopeMessages env={terms() ?? props.env} />
        <Show when={terms()?.data !== undefined} fallback={<p>Price unknown at the selected date.</p>}>
          <p>
            {"Era: "}<strong>{terms()?.data?.era}</strong>
            {" at "}
            <TimeText ms={terms()?.data?.asOfMs ?? 0} />
            {" — provenance: "}
            <ProvenanceSummary provenance={terms()?.provenance} />
            <Show when={(terms()?.provenance.snapshots ?? []).length > 0}>
              {" "}
              <a href={buildHash(["status"], {
                section: "catalog",
                id: terms()?.provenance.snapshots?.[0]?.id ?? "",
              })}>Snapshot detail</a>
            </Show>
          </p>
          <Show when={(terms()?.data?.rates ?? []).length > 0}>
            <table>
              <caption>Rate ladder</caption>
              <thead><tr>
                <th scope="col">Kind</th><th scope="col">Unit (per million)</th>
                <th scope="col">Rate (USD micros)</th><th scope="col">From context (tokens)</th>
              </tr></thead>
              <tbody>
                {(terms()?.data?.rates ?? []).map((r) => (
                  <tr>
                    <td>{r.kind}</td><td>{r.rate.perUnit}</td>
                    <td><code>{r.rate.value}</code></td><td>{r.tierMinContextTokens}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
          <Show when={(terms()?.data?.multipliers ?? []).length > 0}>
            <table>
              <caption>Peak / date multipliers</caption>
              <thead><tr>
                <th scope="col">Rule kind</th><th scope="col">Factor</th><th scope="col">Condition</th>
              </tr></thead>
              <tbody>
                {(terms()?.data?.multipliers ?? []).map((m) => (
                  <tr>
                    <td>{m.ruleKind}</td>
                    <td>{`${formatFactor(m.factorScaled)} (scaled ${m.factorScaled})`}{m.factorScaled === "0" ? " — explicit free" : ""}</td>
                    <td>
                      {m.ruleKind === "date"
                        ? <>from <TimeOrUnknown ms={m.dateFromMs} /></>
                        : `${m.utcDays?.join(", ") ?? ""} ${m.utcWindows?.map((w) => `${w.start}-${w.end}`).join(", ") ?? ""}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </Show>
      </section>
      <section aria-label="Privacy">
        <h2>Privacy</h2>
        <EnvelopeMessages env={privacy() ?? props.env} />
        <Show when={privacy()?.data !== undefined}>
          <dl>
            <dt>Group</dt>
            <dd>{`${privacy()?.data?.group}`}{privacy()?.data?.group === "UNK" ? " (unknown)" : ""}</dd>
            <Show when={privacy()?.data?.classificationReason !== undefined}>
              <dt>Classification reason</dt>
              <dd>{privacy()?.data?.classificationReason}</dd>
            </Show>
            <dt>Missing attributes</dt>
            <dd>{(privacy()?.data?.missingAttributes ?? []).join(", ") || "none"}</dd>
            <dt>Limited regions</dt>
            <dd>{privacy()?.data?.limitedRegions === undefined ? "unknown" : privacy()?.data?.limitedRegions ? "yes" : "no"}</dd>
            <dt>Applied level (today's policy)</dt><dd>{privacy()?.data?.appliedLevel}</dd>
            <dt>Policy source</dt><dd>{privacy()?.data?.policySource}</dd>
            <dt>Provenance</dt><dd><ProvenanceSummary provenance={privacy()?.provenance} /></dd>
          </dl>
        </Show>
      </section>
      <section aria-label="Recommendation">
        <h2>Recommendation evidence (current, read time)</h2>
        <EnvelopeMessages env={data()?.recommendation ?? props.env} />
        <Show when={data()?.recommendation.data !== undefined} fallback={
          data()?.recommendation.unknown?.some((dimension) => dimension.reason === "not_recorded")
            ? <p>No outcomes.</p>
            : <p>Recommendation unknown — see messages above.</p>
        }>
          <p>Ranking evidence only — not actionable advice while host eligibility is unreported.</p>
          <dl>
            <dt>Status</dt><dd>{data()?.recommendation.data?.status}</dd>
            <dt>Demotion reasons (current, at read time)</dt>
            <dd>{(data()?.recommendation.data?.demotionReasons ?? []).join(", ") || "none"}</dd>
            <dt>Success rate</dt>
            <dd><PercentText value={data()?.recommendation.data?.successRate} /></dd>
            <dt>Total (ranked sample)</dt><dd>{data()?.recommendation.data?.total}</dd>
            <dt>Outcomes seen</dt><dd>{data()?.recommendation.data?.outcomesSeen}</dd>
            <dt>Manual</dt><dd>{data()?.recommendation.data?.manual}</dd>
            <dt>Automatic</dt><dd>{data()?.recommendation.data?.automatic}</dd>
            <dt>Untagged failures</dt><dd>{data()?.recommendation.data?.untaggedFailures}</dd>
            <dt>No positive evidence</dt>
            <dd>{data()?.recommendation.data?.noPositiveEvidence === true ? "yes" : "no"}</dd>
          </dl>
        </Show>
        <details>
          <summary>Per-device outcome counts</summary>
          <Show when={(data()?.perDeviceOutcomes.data ?? []).length > 0} fallback={
            data()?.perDeviceOutcomes.completeness === "known"
              ? <p>No per-device outcomes.</p> : <p>Per-device outcomes unknown.</p>
          }>
            <table>
              <caption>Outcomes by device</caption>
              <thead><tr>
                <th scope="col">Device</th><th scope="col">Origin</th>
                <th scope="col">Successes</th><th scope="col">Failures</th><th scope="col">Total</th>
              </tr></thead>
              <tbody>
                {(data()?.perDeviceOutcomes.data ?? []).map((d) => (
                  <tr>
                    <td>{d.deviceId !== undefined ? <code>{d.deviceId}</code> : "unattributed"}</td>
                    <td>{d.origin}</td><td>{d.successes}</td>
                    <td>{d.failures}</td><td>{d.total}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </details>
      </section>
      <section aria-label="Spend">
        <h2>Spend (current)</h2>
        <EnvelopeMessages env={spend() ?? props.env} />
        <Show when={(spend()?.data?.groups ?? []).length > 0} fallback={
          spend()?.completeness === "known" ? <p>No priced usage for this model.</p>
            : <p>No usable spend rows for this model — see messages above.</p>
        }>
          <table>
            <caption>Spend groups for this model</caption>
            <thead><tr>
              <th scope="col">Group</th><th scope="col">Key</th>
              <th scope="col">Amount (exact scaled USD)</th><th scope="col">Facts</th>
              <th scope="col">Completeness</th>
            </tr></thead>
            <tbody>
              {(spend()?.data?.groups ?? []).map((g) => (
                <tr>
                  <td>{g.groupBy}</td><td>{g.key}</td>
                  <td><ExactAmount amount={g.amount} /></td>
                  <td>{g.facts}</td><td>{g.completeness}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      </section>
      <section aria-label="Plan coverage">
        <h2>Plan coverage</h2>
        <EnvelopeMessages env={data()?.planCoverage ?? props.env} />
        <Show when={data()?.planCoverage.data !== undefined} fallback={<p>Unknown — no plan-coverage data (see messages above).</p>}>
          <dl>
            <dt>Provider</dt><dd>{data()?.planCoverage.data?.provider}</dd>
            <dt>Episode (plan version)</dt>
            <dd>{data()?.planCoverage.data?.episodeId !== undefined ? <code>{data()?.planCoverage.data?.episodeId}</code> : "unknown"}</dd>
            <dt>Denominator</dt>
            <dd>{data()?.planCoverage.data?.denominator !== undefined
              ? <><code>{data()?.planCoverage.data?.denominator?.value} go_denominator_USD_micros</code>
                  {data()?.planCoverage.data?.denominatorSource !== undefined
                    ? <span>{` (${data()?.planCoverage.data?.denominatorSource}`}</span> : null}
                  {data()?.planCoverage.data?.episodeFromMs !== undefined
                    ? <span>{", episode from "}<TimeText ms={data()?.planCoverage.data?.episodeFromMs as number} /></span> : null}
                  {data()?.planCoverage.data?.denominatorSource !== undefined ? ")" : null}
                </>
              : data()?.planCoverage.data?.denominatorRecordedUnusable === true
                ? "recorded episode override is unusable (core resolver: missing)"
                : "unknown (does not prove exclusion)"}</dd>
          </dl>
          <p>
            <a href={buildHash(["plan"], {
              provider: provider(),
              ...(props.route.query["asOf"] !== undefined ? { asOf: props.route.query["asOf"] as string } : {}),
            })}>Open plan view</a>
          </p>
        </Show>
      </section>
    </>
  );
}

function PlanView(props: { readonly route: ParsedRoute; readonly env: ViewEnvelope<PlanData> }) {
  const data = () => props.env.data;
  const [asOf, setAsOf] = createSignal(isoToLocalInput(props.route.query["asOf"]));
  const asOfWall0 = asOf();
  const asOfIso0 = props.route.query["asOf"];
  const [provider, setProvider] = createSignal(props.route.query["provider"] ?? "");
  const [tier, setTier] = createSignal(props.route.query["tier"] ?? "");
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <form
        class="filters"
        onSubmit={(ev: SubmitEvent) => {
          ev.preventDefault();
          const params: Record<string, string> = {};
          if (asOf() !== "") params["asOf"] = preservedIsoValue(asOfIso0, asOfWall0, asOf());
          if (provider().trim() !== "") params["provider"] = provider().trim();
          if (tier().trim() !== "") params["tier"] = tier().trim();
          window.location.hash = buildHash(["plan"], params);
        }}
      >
        <label for="plan-asof">As of (local)
          <input id="plan-asof" type="datetime-local" step="0.001" value={asOf()} onInput={(ev) => setAsOf((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="plan-provider">Provider
          <input id="plan-provider" type="text" value={provider()} onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="plan-tier">Tier
          <input id="plan-tier" type="text" value={tier()} onInput={(ev) => setTier((ev.target as HTMLInputElement).value)} />
        </label>
        <button type="submit">Apply</button>
      </form>
      <section aria-label="Episodes">
        <h2>Plan episodes</h2>
        <EnvelopeMessages env={data()?.episodes ?? props.env} />
        <Show when={(data()?.episodes.data ?? []).length > 0} fallback={
          data()?.episodes.data === undefined
            ? <p>Unknown — see messages above.</p>
            : <p>No recorded plan episode.</p>
        }>
          <ol>
            {(data()?.episodes.data ?? []).map((e) => (
              <li>
                {`${e.provider} / ${e.tier} (${e.kind}) from `}
                <TimeText ms={e.fromMs} />
                {e.toMs !== undefined ? <>{" to "}<TimeText ms={e.toMs} /></> : " (open-ended)"}
                {e.price !== undefined ? ` — ${e.price.value} subscription_USD_micros_per_month` : ""}
                {" — plan version "}<code>{e.planVersionId}</code>
                <Show when={e.fromMs <= (props.env.generatedAtMs ?? e.fromMs) &&
                    safeIsoMs(e.fromMs) !== null &&
                    (e.toMs === undefined || safeIsoMs(e.toMs) !== null)}>
                  {" "}
                  <a href={buildHash(["spend"], {
                    provider: e.provider,
                    from: safeIsoMs(e.fromMs) as string,
                    ...(e.toMs !== undefined ? { to: safeIsoMs(e.toMs) as string } : {}),
                  })}>Facts in spend</a>
                </Show>
              </li>
            ))}
          </ol>
        </Show>
        <Show when={(data()?.gaps.data ?? []).length > 0}>
          <h3>Unattributed gaps</h3>
          <ol>
            {(data()?.gaps.data ?? []).map((g) => (
              <li>
                {"gap from "}<TimeText ms={g.fromMs} />{" to "}<TimeText ms={g.toMs} />
                {" (not assigned to any episode)"}
              </li>
            ))}
          </ol>
        </Show>
      </section>
      <section aria-label="Windows">
        <h2>Windows and caps</h2>
        <EnvelopeMessages env={data()?.windows ?? props.env} />
        <Show when={data()?.windows.data !== undefined} fallback={<p>No usable window block.</p>}>
          <table>
            <caption>Subscription windows</caption>
            <thead><tr>
              <th scope="col">Basis</th><th scope="col">Window</th>
              <th scope="col">Share of monthly allowance used</th>
              <th scope="col">Percent of window cap used</th>
              <th scope="col">Reset</th><th scope="col">Exhaustion estimate</th>
            </tr></thead>
            <tbody>
              {(data()?.windows.data ?? []).map((w) => (
                <tr>
                  <Show when={w.basis === "all_history_no_plan"} fallback={
                    <td>
                      {w.basis}
                      {w.basis === "derived_from_provider_resetsAt"
                        ? <>{" — observation "}
                            <a href={buildHash(["status"], { section: "observations" })}>
                              <code>{w.observationId}</code>
                            </a>
                            {" observed "}<TimeText ms={w.observedAtMs} />
                            {`, assumed: ${w.assumedFields.join(", ")}`}</>
                        : <>{" — plan version "}<code>{(w as { planVersionId: string }).planVersionId}</code></>}
                    </td>
                  }>
                    <td>all_history_no_plan — no spec, reset, countdown or pace</td>
                  </Show>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? <>{"all history "}<TimeText ms={w.fromMs} />{" to "}<TimeText ms={w.toMs} /></>
                      : `${w.spec.key} (${w.spec.kind}, cap ${w.spec.capPercent.value} scaled %)`}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? <PercentText value={w.computedShare} />
                      : <PercentText value={w.pace.data?.usedSharePercent} />}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? "no pace"
                      : <PercentText value={w.pace.data?.capUsedPercent} />}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? "no reset"
                      : <TimeOrUnknown ms={w.pace.data?.resetsAtMs} />}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? "none"
                      : w.pace.data?.exhaustionEstimateMs !== undefined
                        ? <><TimeText ms={w.pace.data.exhaustionEstimateMs} /> (estimated)</>
                        : "unknown"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      </section>
      <section aria-label="Denominators">
        <h2>Quota denominators</h2>
        <EnvelopeMessages env={data()?.denominators ?? props.env} />
        <Show when={(data()?.denominators.data ?? []).length > 0} fallback={
          data()?.denominators.completeness === "known" ? <p>No denominator rows.</p>
            : <p>No usable denominator rows — see messages above.</p>
        }>
          <table>
            <caption>Denominators by model</caption>
            <thead><tr>
              <th scope="col">Provider</th><th scope="col">Tier</th><th scope="col">Model</th>
              <th scope="col">Denominator</th><th scope="col">Source</th>
            </tr></thead>
            <tbody>
              {(data()?.denominators.data ?? []).map((r) => (
                <tr>
                  <td>{r.provider}</td><td>{r.tier}{r.assumedTier === true ? " (assumed tier)" : ""}</td>
                  <td><code>{r.model}</code></td>
                  <td>{r.denominator !== undefined ? <code>{r.denominator.value} go_denominator_USD_micros</code> : "unknown"}</td>
                  <td>{r.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      </section>
      <section aria-label="Eras">
        <h2>Era comparison</h2>
        <EnvelopeMessages env={data()?.eras ?? props.env} />
        <Show when={(data()?.eras.data ?? []).length > 0} fallback={
          data()?.eras.data === undefined
            ? <p>Unknown — see messages above.</p>
            : <p>No era comparison available.</p>
        }>
          <table>
            <caption>Eras (counterfactual shares are labelled assumptions, never quota)</caption>
            <thead><tr>
              <th scope="col">Era</th><th scope="col">Kind</th><th scope="col">Own share</th>
              <th scope="col">Counterfactual share</th><th scope="col">List USD equivalent</th>
              <th scope="col">Era price</th><th scope="col">Devices included</th>
            </tr></thead>
            <tbody>
              {(data()?.eras.data ?? []).map((e) => (
                <tr>
                  <td><code>{e.eraId}</code></td><td>{e.kind}</td>
                  <td><PercentText value={e.ownShare} /></td>
                  <td>{e.counterfactualShare !== undefined ? <><PercentText value={e.counterfactualShare} />{" (counterfactual)"}</> : "unknown"}</td>
                  <td><ExactAmount amount={e.listUsdEquivalent} /></td>
                  <td>{e.eraPrice !== undefined ? <code>{e.eraPrice.value}</code> : "unknown"}</td>
                  <td>{e.devicesIncluded.join(", ") || "unknown"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      </section>
    </>
  );
}

function RulesView(props: { readonly route: ParsedRoute; readonly env: ViewEnvelope<RuleListData> }) {
  const data = () => props.env.data;
  const q = props.route.query;
  const [stored, setStored] = createSignal(q["stored"] ?? "");
  const [inEffect, setInEffect] = createSignal(q["inEffect"] ?? "");
  const [superseded, setSuperseded] = createSignal(q["superseded"] ?? "");
  const [conflict, setConflict] = createSignal(q["conflict"] ?? "");
  const [category, setCategory] = createSignal(q["category"] ?? "");
  const [provider, setProvider] = createSignal(q["provider"] ?? "");
  const [model, setModel] = createSignal(q["model"] ?? "");
  const [asOf, setAsOf] = createSignal(isoToLocalInput(q["asOf"]));
  const asOfWall0 = asOf();
  const asOfIso0 = q["asOf"];
  const triSelect = (id: string, label: string, value: () => string, set: (v: string) => void) => (
    <label for={id}>{label}
      <select id={id} value={value()} onChange={(ev) => set((ev.target as HTMLSelectElement).value)}>
        <option value="">Any</option><option value="true">yes</option><option value="false">no</option>
      </select>
    </label>
  );
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <form
        class="filters"
        onSubmit={(ev: SubmitEvent) => {
          ev.preventDefault();
          const params: Record<string, string> = {};
          if (stored() !== "") params["stored"] = stored();
          if (inEffect() !== "") params["inEffect"] = inEffect();
          if (superseded() !== "") params["superseded"] = superseded();
          if (conflict() !== "") params["conflict"] = conflict();
          if (category().trim() !== "") params["category"] = category().trim();
          if (provider().trim() !== "") params["provider"] = provider().trim();
          if (model().trim() !== "") params["model"] = model().trim();
          if (asOf() !== "") params["asOf"] = preservedIsoValue(asOfIso0, asOfWall0, asOf());
          window.location.hash = buildHash(["rules"], params);
        }}
      >
        <label for="rules-stored">Stored status
          <select id="rules-stored" value={stored()} onChange={(ev) => setStored((ev.target as HTMLSelectElement).value)}>
            <option value="">Any</option>
            <option value="active">active</option>
            <option value="imported_unverified">imported_unverified</option>
          </select>
        </label>
        {triSelect("rules-in-effect", "In effect", inEffect, setInEffect)}
        {triSelect("rules-superseded", "Superseded", superseded, setSuperseded)}
        {triSelect("rules-conflict", "Conflict", conflict, setConflict)}
        <label for="rules-category">Category
          <input id="rules-category" type="text" value={category()} onInput={(ev) => setCategory((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="rules-provider">Provider
          <input id="rules-provider" type="text" value={provider()} onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="rules-model">Model
          <input id="rules-model" type="text" value={model()} onInput={(ev) => setModel((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="rules-asof">As of (derived states, local)
          <input id="rules-asof" type="datetime-local" step="0.001" value={asOf()} onInput={(ev) => setAsOf((ev.target as HTMLInputElement).value)} />
        </label>
        <button type="submit">Apply filters</button>
      </form>
      <Show when={data()?.items.data !== undefined} fallback={<EnvelopeMessages env={data()?.items ?? props.env} />}>
        <Show when={(data()?.items.data ?? []).length > 0} fallback={<p>No rules.</p>}>
          <table>
            <caption>Tariff rules</caption>
            <thead><tr>
              <th scope="col">Rule</th><th scope="col">Category</th><th scope="col">Stored status</th>
              <th scope="col">In effect</th><th scope="col">Superseded</th><th scope="col">Conflict</th>
              <th scope="col">Effective</th>
            </tr></thead>
            <tbody>
              {(data()?.items.data ?? []).map((r) => (
                <tr>
                  <td>
                    <a href={buildHash(["rules", r.id], {
                      ...(props.route.query["asOf"] !== undefined
                        ? { asOf: props.route.query["asOf"] as string } : {}),
                    })}><code>{r.id}</code></a>
                  </td>
                  <td>{r.category}</td>
                  <td>{r.storedStatus === "imported_unverified" ? "imported_unverified (unverified)" : r.storedStatus}</td>
                  <td><TriStateText value={r.derived.inEffect} /></td>
                  <td><TriStateText value={r.derived.superseded} /></td>
                  <td><TriStateText value={r.derived.conflict} /></td>
                  <td>
                    <TimeOrUnknown ms={r.effectiveFromMs} />{" to "}<TimeOrUnknown ms={r.effectiveToMs} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
        <Show when={data()?.nextPage !== undefined}>
          <p><a href={buildHash(["rules"], { ...q, page: data()?.nextPage as string })}>Next page</a></p>
        </Show>
      </Show>
    </>
  );
}

function predicateText(p: RulePredicateView): string {
  if (p.op === "eq") return `${p.field} = ${String(p.value)}`;
  if (p.op === "not") return `not(${predicateText(p.arg)})`;
  return `${p.op}(${p.args.map(predicateText).join(", ")})`;
}

function RuleDetailView(props: { readonly route: ParsedRoute; readonly env: ViewEnvelope<RuleDetailData> }) {
  const data = () => props.env.data;
  const ruleLink = (id: string) => buildHash(
    ["rules", id],
    props.route.query["asOf"] !== undefined ? { asOf: props.route.query["asOf"] as string } : {},
  );
  return (
    <>
      <Breadcrumbs trail={[
        { label: "Rules", href: buildHash(["rules"]) },
        { label: "Rule detail" },
      ]} />
      <EnvelopeMessages env={props.env} />
      <Show when={data() !== undefined}>
        <dl>
          <dt>Rule</dt><dd><code>{data()?.id}</code></dd>
          <dt>Category</dt><dd>{data()?.category}</dd>
          <dt>Format</dt><dd>{data()?.format}</dd>
          <dt>Stored status</dt>
          <dd>{data()?.storedStatus === "imported_unverified" ? "imported_unverified (unverified)" : data()?.storedStatus}</dd>
          <dt>Derived at as-of</dt>
          <dd>
            {"in effect "}<TriStateText value={data()?.derived.inEffect} />
            {", superseded "}<TriStateText value={data()?.derived.superseded} />
            {", conflict "}<TriStateText value={data()?.derived.conflict} />
          </dd>
          <dt>Effective from</dt><dd><TimeOrUnknown ms={data()?.effectiveFromMs} /></dd>
          <dt>Effective to</dt><dd><TimeOrUnknown ms={data()?.effectiveToMs} /></dd>
          <dt>Recorded</dt><dd><TimeOrUnknown ms={data()?.recordedAtMs} /></dd>
          <dt>Accepted</dt><dd><TimeOrUnknown ms={data()?.acceptedAtMs} /></dd>
          <Show when={data()?.supersedes !== undefined}>
            <dt>Supersedes</dt>
            <dd><a href={ruleLink(data()?.supersedes ?? "")}><code>{data()?.supersedes}</code></a></dd>
          </Show>
          <Show when={data()?.corrects !== undefined}>
            <dt>Corrects</dt>
            <dd><a href={ruleLink(data()?.corrects ?? "")}><code>{data()?.corrects}</code></a></dd>
          </Show>
        </dl>
        <section aria-label="Scope">
          <h2>Scope</h2>
          <Show when={data()?.scope !== undefined} fallback={<p>Scope unknown for this rule format.</p>}>
            <dl>
              <dt>Provider</dt><dd>{data()?.scope?.providerId ?? "any"}</dd>
              <dt>Model</dt>
              <dd>
                {data()?.scope?.modelId ?? "any"}
                <Show when={data()?.scope?.providerId !== undefined && data()?.scope?.modelId !== undefined}>
                  {" "}
                  <a href={buildHash(["models", data()?.scope?.providerId ?? "", data()?.scope?.modelId ?? ""])}>Open model card</a>
                </Show>
              </dd>
              <dt>Source kind</dt><dd>{data()?.scope?.sourceKind ?? "any"}</dd>
            </dl>
          </Show>
        </section>
        <section aria-label="Value">
          <h2>Value</h2>
          <EnvelopeMessages env={data()?.value ?? props.env} />
          <Show when={data()?.value.data !== undefined} fallback={<p>Value unknown.</p>}>
            <dl>
              <Show when={data()?.value.data?.factorScaled !== undefined}>
                <dt>Factor</dt>
                <dd>{formatFactor(data()?.value.data?.factorScaled ?? "")}{data()?.value.data?.factorScaled === "0" ? " — explicit free rule" : ""}</dd>
              </Show>
              <Show when={data()?.value.data?.when !== undefined}>
                <dt>When</dt><dd><code>{predicateText(data()?.value.data?.when as RulePredicateView)}</code></dd>
              </Show>
            </dl>
            <Show when={(data()?.value.data?.rateOverrides ?? []).length > 0}>
              <table>
                <caption>Rate overrides</caption>
                <thead><tr>
                  <th scope="col">Kind</th><th scope="col">Unit</th>
                  <th scope="col">USD micros per million</th><th scope="col">From context (tokens)</th>
                </tr></thead>
                <tbody>
                  {(data()?.value.data?.rateOverrides ?? []).map((o) => (
                    <tr>
                      <td>{o.kind}</td><td>{o.unit}</td>
                      <td><code>{o.usdMicrosPerMillionTokens}</code></td>
                      <td>{o.tierMinContextTokens}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Show>
          </Show>
        </section>
        <section aria-label="Evidence">
          <h2>Evidence</h2>
          <EnvelopeMessages env={data()?.evidence ?? props.env} />
          <Show when={(data()?.evidence.data ?? []).length > 0} fallback={<p>No evidence references.</p>}>
            <ul>
              {(data()?.evidence.data ?? []).map((e) => (
                <li>
                  {e.kind === "unknown" ? "unknown reference" : <><code>{e.kind}</code>{": "}<code>{(e as { id: string }).id}</code></>}
                </li>
              ))}
            </ul>
          </Show>
        </section>
        <section aria-label="Approval">
          <h2>Approval (CLI only)</h2>
          <Show when={data()?.approvalCommand !== undefined} fallback={
            <p>No approval command is offered for this rule in this form.</p>
          }>
            <p>
              {"Run on the server that owns the sidecar (the form cannot approve): "}
              <code>{data()?.approvalCommand}</code>
              <CopyButton label="Copy approval command" text={data()?.approvalCommand ?? ""} />
            </p>
            <p>
              {"Dry run: "}<code>{data()?.approvalDryRunCommand}</code>
              <CopyButton label="Copy dry-run command" text={data()?.approvalDryRunCommand ?? ""} />
            </p>
            <p>The CLI rechecks the stored status and any existing active approval before writing.</p>
          </Show>
          <p><a href={buildHash(["transfer"])}>Transfer artifacts and import reports</a></p>
        </section>
      </Show>
    </>
  );
}

function apiPathForRoute(route: ParsedRoute): string {
  const qs = new URLSearchParams(route.query).toString();
  const suffix = qs === "" ? "" : `?${qs}`;
  switch (route.name) {
    case "quota": return `/api/v1/quota${suffix}`;
    case "spend": return `/api/v1/spend${suffix}`;
    case "models": return `/api/v1/models${suffix}`;
    case "modelCard":
      return `/api/v1/models/${encodeURIComponent(route.pathParams["provider"] ?? "")}/${encodeURIComponent(route.pathParams["model"] ?? "")}${suffix}`;
    case "plan": return `/api/v1/plan${suffix}`;
    case "rules": return `/api/v1/rules${suffix}`;
    case "ruleDetail": return `/api/v1/rules/${encodeURIComponent(route.pathParams["id"] ?? "")}${suffix}`;
    case "status": return `/api/v1/status${suffix}`;
    case "transfer": return `/api/v1/transfer${suffix}`;
  }
}

type FetchState =
  | { readonly kind: "loading" }
  | { readonly kind: "envelope"; readonly env: ViewEnvelope<unknown> }
  | { readonly kind: "network_error" };

/** Percentage-point formatting for PercentDelta values (never %). */
function formatScaledDelta(scaled: string): string {
  return `${formatScaledPercent(scaled).replace(/%$/, "")} pp`;
}

function formatScaledPercent(scaled: string): string {
  let value: bigint;
  try { value = BigInt(scaled); } catch { return scaled; }
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${whole.toString()}${frac === "" ? "" : `.${frac}`}%`;
}

function ModelCardLink(props: { readonly provider?: string; readonly model?: string }) {
  const { provider, model } = props;
  if (provider === undefined || model === undefined) return null;
  return <a href={buildHash(["models", provider, model])}>Open model card</a>;
}

function TimeText(props: { readonly ms: number }) {
  const asDate = new Date(props.ms);
  const iso = Number.isFinite(asDate.getTime()) ? asDate.toISOString() : String(props.ms);
  // formatLocalWithZone avoids the V8 "Invalid option" throw from
  // combining style+timeZoneName in one Intl call (round-6 blocker).
  const local = formatLocalWithZone(props.ms);
  return <time dateTime={iso} title={iso}>{`${local} (${iso})`}</time>;
}

/** Half-even rounding of exact_scaled_usd (÷10^10) to USD micros,
 * matching the core presentation rounding; the exact string stays
 * copyable alongside the rounded display. */
function roundedUsdMicros(scaled: string): string {
  let value: bigint;
  try { value = BigInt(scaled); } catch { return scaled; }
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const quotient = abs / 10_000_000_000n;
  const remainder = abs % 10_000_000_000n;
  const half = 5_000_000_000n;
  let rounded = quotient;
  if (remainder > half || (remainder === half && quotient % 2n === 1n)) {
    rounded += 1n;
  }
  return `${negative && rounded !== 0n ? "-" : ""}${rounded.toString()}`;
}

function ExactAmount(props: { readonly amount?: ExactCost }) {
  return props.amount !== undefined
    ? <>
        <code>{props.amount.value}</code>
        {` exact scaled USD (≈ ${roundedUsdMicros(props.amount.value)} USD micros, half-even rounded)`}
        <CopyButton label="Copy exact amount" text={props.amount.value} />
      </>
    : <span>unknown</span>;
}

function PercentText(props: { readonly value?: Percent }) {
  return <span>{props.value !== undefined ? formatScaledPercent(props.value.value) : "unknown"}</span>;
}

function Breadcrumbs(props: {
  readonly trail: readonly { readonly label: string; readonly href?: string }[];
}) {
  return (
    <nav aria-label="Breadcrumb">
      <ol>
        {props.trail.map((item, i) => (
          <li>
            {item.href !== undefined && i < props.trail.length - 1
              ? <a href={item.href}>{item.label}</a>
              : <span aria-current="page">{item.label}</span>}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function ProvenanceSummary(props: { readonly provenance?: Provenance }) {
  const p = props.provenance;
  if (p === undefined) return <span>unknown</span>;
  const hasAny = (p.snapshots ?? []).length > 0 || (p.devices ?? []).length > 0 ||
    (p.priceGenerations ?? []).length > 0 || (p.pricingBases ?? []).length > 0;
  if (!hasAny) return <span>sidecar</span>;
  return (
    <span>
      {(p.snapshots ?? []).map((s) => (
        <span>
          {"snapshot "}
          <code>{s.id}</code>
          {` (${s.sourceKind}, fetched `}
          <TimeText ms={s.fetchedAtMs} />
          {") "}
        </span>
      ))}
      {(p.pricingBases ?? []).length > 0 ? <span>{`basis: ${(p.pricingBases ?? []).join(", ")} `}</span> : null}
      {(p.priceGenerations ?? []).length > 0
        ? <span>{`price generations: ${(p.priceGenerations ?? []).join(", ")} `}</span> : null}
      {(p.devices ?? []).map((d) => (
        <span>
          {`device (${d.origin})`}
          {d.deviceId !== undefined ? <>: <code>{d.deviceId}</code></> : ": unattributed"}
          {" "}
        </span>
      ))}
    </span>
  );
}

function FactLinks(props: { readonly factIds?: readonly string[] }) {
  const ids = props.factIds ?? [];
  if (ids.length === 0) return null;
  const link = (id: string) => (
    <a href={buildHash(["spend"], { section: "fact", id })}>{id}</a>
  );
  if (ids.length === 1) {
    return <span> <a href={buildHash(["spend"], { section: "fact", id: ids[0] as string })}>Open fact detail</a></span>;
  }
  return (
    <details>
      <summary>{`${ids.length} fact details`}</summary>
      <ul>{ids.map((id) => <li>{link(id)}</li>)}</ul>
    </details>
  );
}

function CliCommandsHint() {
  return (
    <p>
      {"Data-producing commands (run on the server, not in the browser): "}
      <code>modeltally ingest</code>, <code>modeltally price</code>, <code>modeltally sync</code>
    </p>
  );
}

function QuotaView(props: { readonly env: ViewEnvelope<QuotaData> }) {
  const data = () => props.env.data;
  const windows = () => data()?.windows;
  const reconciliation = () => data()?.reconciliation;
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <section aria-label="Last observation">
        <h2>Last observation</h2>
        <p>
          <a href={buildHash(["status"], { section: "catalog" })}>Catalog status and freshness</a>
          {" — Host limits: No source in standalone v1 (persisted observations only)."}
        </p>
        <Show when={windows()?.data !== undefined} fallback={<EnvelopeMessages env={windows() ?? props.env} />}>
          <Show when={(windows()?.data ?? []).length > 0} fallback={
            <div class="state-box"><p>No provider observation recorded.</p><CliCommandsHint /></div>
          }>
            <table>
              <caption>Last observed provider windows (stored observations, not live quota)</caption>
              <thead>
                <tr>
                  <th scope="col">Account scope</th>
                  <th scope="col">Window</th>
                  <th scope="col">Status</th>
                  <th scope="col">Used (reported)</th>
                  <th scope="col">Reset</th>
                  <th scope="col">Observed at</th>
                </tr>
              </thead>
              <tbody>
                {(windows()?.data ?? []).map((w) => (
                  <tr>
                    <td>{w.accountScope}</td>
                    <td>{w.windowKey}</td>
                    <td>{w.status}{w.resetPassed === true ? " — reset passed" : ""}</td>
                    <td><PercentText value={w.usedPercent} /></td>
                    <td>{w.resetsAtMs !== undefined ? <TimeText ms={w.resetsAtMs} /> : "unknown"}</td>
                    <td>
                      <TimeText ms={w.observedAtMs} />
                      {" "}
                      <a href={buildHash(["status"], { section: "observations" })}>
                        residual observation <code>{w.observationId}</code>
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </Show>
      </section>
      <section aria-label="Reconcile">
        <h2>Reconcile</h2>
        <Show when={reconciliation()?.data !== undefined} fallback={<EnvelopeMessages env={reconciliation() ?? props.env} />}>
          <Show when={(reconciliation()?.data ?? []).length > 0} fallback={
            <div class="state-box"><p>No computed comparison is available.</p></div>
          }>
            <table>
              <caption>Computed vs reported percent (provisional in this version; no verdict)</caption>
              <thead>
                <tr>
                  <th scope="col">Account scope</th>
                  <th scope="col">Window</th>
                  <th scope="col">Status</th>
                  <th scope="col">Computed</th>
                  <th scope="col">Reported</th>
                  <th scope="col">Reported range</th>
                  <th scope="col">Difference (computed − reported, percentage points)</th>
                </tr>
              </thead>
              <tbody>
                {(reconciliation()?.data ?? []).map((r) => (
                  <tr>
                    <td>
                      {r.accountScope}
                      {r.observationId !== undefined
                        ? <>
                            {" "}
                            <a href={buildHash(["status"], { section: "observations" })}>
                              observation <code>{r.observationId}</code>
                            </a>
                          </>
                        : null}
                    </td>
                    <td>{r.windowKey}</td>
                    <td>{r.status}</td>
                    <td><PercentText value={r.computed} /></td>
                    <td><PercentText value={r.reported} /></td>
                    <td>{r.reportedInterval !== undefined
                      ? `[${formatScaledPercent(r.reportedInterval.lower.value)}, ${formatScaledPercent(r.reportedInterval.upperExclusive.value)})`
                      : "unknown"}</td>
                    <td>{r.delta !== undefined ? formatScaledDelta((r.delta as PercentDelta).value) : "unknown"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </Show>
      </section>
    </>
  );
}

function boundaryText(boundary: TariffReportView["boundary"] | undefined): string {
  if (boundary === undefined) return "unknown";
  if (boundary.status === "resolved") {
    return `Resolved: ${boundary.date} (${boundary.provenance}${boundary.precision === "date" ? ", date only" : ""})`;
  }
  return `Unknown: ${boundary.reason}`;
}

function ProjectionText(props: { readonly projection: TariffReportView["projection"] }) {
  const p = props.projection;
  return p.status === "selected"
    ? <span>Selected fact <code>{p.factId}</code> ({p.basis})</span>
    : <span>Unknown: {p.reason}</span>;
}

function TariffReportViewSection(props: {
  readonly route?: ParsedRoute;
  readonly section: Section<TariffReportView>;
}) {
  const data = () => props.section.data;
  const initialAsOfIso = data() !== undefined
    ? new Date(data()?.asOfMs ?? 0).toISOString()
    : props.route?.query["asOf"];
  const [asOf, setAsOf] = createSignal(isoToLocalInput(initialAsOfIso));
  const asOfWall0 = asOf();
  const [clock, setClock] = createSignal(props.route?.query["clock"] ?? data()?.clock ?? "accepted");
  return (
    <section aria-label="Tariff report">
      <h3>Tariff report</h3>
      <EnvelopeMessages env={props.section} />
      <Show when={props.route?.query["section"] !== undefined && props.route?.query["id"] !== undefined}>
        <form
          class="filters"
          onSubmit={(ev: SubmitEvent) => {
            ev.preventDefault();
            const params: Record<string, string> = {
              section: props.route?.query["section"] as string,
              id: props.route?.query["id"] as string,
              clock: clock(),
            };
            if (asOf() !== "") {
              params["asOf"] = preservedIsoValue(initialAsOfIso, asOfWall0, asOf());
            }
            window.location.hash = buildHash(["spend"], params);
          }}
        >
          <label for="tariff-asof">Tariff as of (local)
            <input id="tariff-asof" type="datetime-local" step="0.001" value={asOf()} onInput={(ev) => setAsOf((ev.target as HTMLInputElement).value)} />
          </label>
          <label for="tariff-clock">Clock
            <select id="tariff-clock" value={clock()} onChange={(ev) => setClock((ev.target as HTMLSelectElement).value)}>
              <option value="accepted">accepted</option>
              <option value="recorded">recorded</option>
            </select>
          </label>
          <button type="submit">Apply tariff projection</button>
        </form>
      </Show>
      <Show when={data() !== undefined}>
        <dl>
          <dt>As of</dt>
          <dd><TimeText ms={data()?.asOfMs ?? 0} /></dd>
          <dt>Clock</dt>
          <dd>{data()?.clock}</dd>
          <dt>Boundary</dt>
          <dd>{boundaryText(data()?.boundary)}</dd>
          <dt>Projection</dt>
          <dd>
            <Show when={data()?.projection !== undefined}>
              <ProjectionText projection={data()?.projection as TariffReportView["projection"]} />
            </Show>
          </dd>
        </dl>
      </Show>
    </section>
  );
}

function SpendDetailView(props: { readonly route: ParsedRoute; readonly section: Section<SpendDetailData> }) {
  const data = () => props.section.data;
  const fact = () => {
    const d = data();
    return d?.section === "fact" ? d : undefined;
  };
  return (
    <>
      <EnvelopeMessages env={props.section} />
      <Show when={data() !== undefined}>
        <Show when={data()?.section === "fact"} fallback={
          <section aria-label="Unpriced revision">
            <Breadcrumbs trail={[
              { label: "Spend", href: buildHash(["spend"]) },
              { label: "Unpriced revision" },
            ]} />
            <h2>Unpriced revision</h2>
            <dl>
              <dt>Revision</dt><dd><code>{data()?.revisionId}</code></dd>
              <dt>Provider</dt><dd>{data()?.provider ?? "unknown"}</dd>
              <dt>Model</dt><dd>{data()?.model ?? "unknown"}</dd>
              <dt>Variant</dt><dd>{data()?.variant ?? "unknown"}</dd>
              <dt>State</dt><dd>unpriced (no priced fact)</dd>
            </dl>
            <Show when={data()?.tariffReport} keyed>
              {(t: Section<TariffReportView>) => <TariffReportViewSection route={props.route} section={t} />}
            </Show>
          </section>
        }>
          <section aria-label="Fact detail">
            <Breadcrumbs trail={[
              { label: "Spend", href: buildHash(["spend"]) },
              { label: "Fact detail" },
            ]} />
            <h2>Fact detail</h2>
            <dl>
              <dt>Fact</dt><dd><code>{fact()?.factId}</code></dd>
              <dt>Revision</dt><dd><code>{data()?.revisionId}</code></dd>
              <dt>Provider</dt><dd>{data()?.provider ?? "unknown"}</dd>
              <dt>Model</dt>
              <dd>
                {data()?.model ?? "unknown"}{" "}
                <ModelCardLink provider={data()?.provider} model={data()?.model} />
              </dd>
              <dt>Variant</dt><dd>{data()?.variant ?? "unknown"}</dd>
              <dt>Pricing basis</dt><dd>{fact()?.pricingBasis}</dd>
              <dt>Completeness</dt><dd>{fact()?.completeness}</dd>
              <dt>Provenance</dt>
              <dd><ProvenanceSummary provenance={props.section.provenance} /></dd>
            </dl>
            <Show when={fact()?.knownSubtotal !== undefined}>
              <p>Known subtotal: <ExactAmount amount={fact()?.knownSubtotal} /> exact scaled USD (partial fact; not a total)</p>
            </Show>
            <Show when={(fact()?.unknownDimensions ?? []).length > 0}>
              <p>Unknown dimensions: {(fact()?.unknownDimensions ?? []).join(", ")}</p>
            </Show>
            <table>
              <caption>Priced lines</caption>
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Unit</th>
                  <th scope="col">Count</th>
                  <th scope="col">Rate (USD micros per million)</th>
                  <th scope="col">Amount (exact scaled USD)</th>
                </tr>
              </thead>
              <tbody>
                {(fact()?.lines ?? []).map((l) => (
                  <tr>
                    <td>{l.kind}</td>
                    <td>{l.quantityUnit}</td>
                    <td>{l.count}</td>
                    <td>{l.rate !== undefined ? <code>{`${l.rate.value} per ${l.rate.perUnit}`}</code> : "unknown"}</td>
                    <td><ExactAmount amount={l.amount} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Show when={data()?.tariffReport} keyed>
              {(t: Section<TariffReportView>) => <TariffReportViewSection route={props.route} section={t} />}
            </Show>
            <Show when={fact()?.auditCommand !== undefined}>
              <p>
                {"Audit command: "}
                <code>{fact()?.auditCommand}</code>{" "}
                <button type="button" onClick={() => {
                  void navigator.clipboard?.writeText(String(fact()?.auditCommand)).catch(() => undefined);
                }}>Copy audit command</button>
              </p>
            </Show>
          </section>
        </Show>
      </Show>
    </>
  );
}

/** ISO string for a millisecond value, or null when no valid Date
 * exists for it (never throws like toISOString on invalid dates). */
function safeIsoMs(ms: number): string | null {
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function isoToLocalInput(value: string | undefined): string {
  return value === undefined ? "" : isoToWallInput(value);
}

function localInputToIso(value: string): string {
  try {
    return wallTimeToIso(value, localOffsetEastMinutes(value));
  } catch {
    // Nonexistent DST-gap wall time (or malformed): never submit a
    // silently shifted instant — empty makes the server reject the
    // selector generically instead of filtering by a wrong period.
    return "";
  }
}

/**
 * Re-submit an untouched datetime field as its original ISO string.
 * Re-deriving the offset from the wall time alone is ambiguous in
 * DST overlap/gap windows and would silently shift the instant;
 * an edited field goes through the wall conversion as before.
 */
function preservedIsoValue(
  initialIso: string | undefined,
  initialWall: string,
  currentWall: string,
): string {
  return initialIso !== undefined && currentWall === initialWall
    ? initialIso
    : localInputToIso(currentWall);
}

function SpendFilters(props: { readonly route: ParsedRoute }) {
  const q = props.route.query;
  const [from, setFrom] = createSignal(isoToLocalInput(q["from"]));
  const fromWall0 = from();
  const fromIso0 = q["from"];
  const [to, setTo] = createSignal(isoToLocalInput(q["to"]));
  const toWall0 = to();
  const toIso0 = q["to"];
  const [provider, setProvider] = createSignal(q["provider"] ?? "");
  const [model, setModel] = createSignal(q["model"] ?? "");
  const [device, setDevice] = createSignal(q["device"] ?? "");
  const [basis, setBasis] = createSignal(q["basis"] ?? "");
  return (
    <form
      class="filters"
      onSubmit={(ev: SubmitEvent) => {
        ev.preventDefault();
        const params: Record<string, string> = {};
        if (from() !== "") params["from"] = preservedIsoValue(fromIso0, fromWall0, from());
        if (to() !== "") params["to"] = preservedIsoValue(toIso0, toWall0, to());
        if (provider().trim() !== "") params["provider"] = provider().trim();
        if (model().trim() !== "") params["model"] = model().trim();
        if (device().trim() !== "") params["device"] = device().trim();
        if (basis() !== "") params["basis"] = basis();
        window.location.hash = buildHash(["spend"], params);
      }}
    >
      <label for="spend-from">From (message time, local)
        <input id="spend-from" type="datetime-local" step="0.001" value={from()} onInput={(ev) => setFrom((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-to">To (message time, local)
        <input id="spend-to" type="datetime-local" step="0.001" value={to()} onInput={(ev) => setTo((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-provider">Provider
        <input id="spend-provider" type="text" value={provider()} onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-model">Model
        <input id="spend-model" type="text" value={model()} onInput={(ev) => setModel((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-device">Device
        <input id="spend-device" type="text" value={device()} onInput={(ev) => setDevice((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-basis">Pricing basis
        <select id="spend-basis" value={basis()} onChange={(ev) => setBasis((ev.target as HTMLSelectElement).value)}>
          <option value="">Any</option>
          <option value="at_time">at_time</option>
          <option value="retroactive_estimate">retroactive_estimate</option>
          <option value="fallback_assumption">fallback_assumption</option>
          <option value="no_usage">no_usage</option>
        </select>
      </label>
      <button type="submit">Apply filters</button>
    </form>
  );
}

function SpendView(props: {
  readonly route: ParsedRoute;
  readonly env: ViewEnvelope<SpendResponseData>;
}) {
  const data = () => props.env.data;
  const list = (): Section<SpendListData> | undefined => {
    const d = data();
    return d !== undefined && "list" in d ? d.list : undefined;
  };
  const detail = (): Section<SpendDetailData> | undefined => {
    const d = data();
    return d !== undefined && "detail" in d ? d.detail : undefined;
  };
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <Show when={props.route.query["section"] !== undefined} fallback={
        <>
          <SpendFilters route={props.route} />
          <Show when={list()?.data !== undefined} fallback={<EnvelopeMessages env={list() ?? props.env} />}>
            <EnvelopeMessages env={list() as EnvelopeLike} />
            <p>
              {"Period (message time): "}
              {list()?.data?.period.fromMs !== undefined ? <TimeText ms={list()?.data?.period.fromMs as number} /> : "all history"}
              {" – "}
              <TimeText ms={list()?.data?.period.toMs ?? 0} />
            </p>
            <Show when={list()?.data?.knownSubtotal !== undefined}>
              <p>
                Known at-time subtotal: <ExactAmount amount={list()?.data?.knownSubtotal} />
                {" (known lines only; estimates appear in their own basis rows)"}
                {" — provenance: "}
                <ProvenanceSummary provenance={list()?.provenance} />
              </p>
            </Show>
            <Show when={(list()?.data?.groups ?? []).length > 0} fallback={
              <div class="state-box">
                <p>{list()?.completeness === "known" ? "No priced usage yet."
                  : "No usable priced rows — see messages above."}</p>
                <CliCommandsHint />
              </div>
            }>
              <table>
                <caption>Spend groups</caption>
                <thead>
                  <tr>
                    <th scope="col">Group</th>
                    <th scope="col">Key</th>
                    <th scope="col">Amount (at-time except basis rows)</th>
                    <th scope="col">Facts</th>
                    <th scope="col">Completeness</th>
                    <th scope="col">Provenance</th>
                  </tr>
                </thead>
                <tbody>
                  {(list()?.data?.groups ?? []).map((g) => (
                    <tr>
                      <td>{g.groupBy}</td>
                      <td>{g.key}</td>
                      <td><ExactAmount amount={g.amount} /></td>
                      <td>{g.facts}</td>
                      <td>{g.completeness}</td>
                      <td>
                        <ProvenanceSummary provenance={g.provenance} />
                        <FactLinks factIds={g.provenance.factIds} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Show>
            <Show when={(list()?.data?.models ?? []).length > 0}>
              <table>
                <caption>Spend by model</caption>
                <thead>
                  <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">Model</th>
                    <th scope="col">Amount (exact scaled USD)</th>
                    <th scope="col">Quota share</th>
                  </tr>
                </thead>
                <tbody>
                  {(list()?.data?.models ?? []).map((m) => (
                    <tr>
                      <td>{m.provider}</td>
                      <td>
                        <a href={buildHash(["models", m.provider, m.model])}>{m.model}</a>
                      </td>
                      <td><ExactAmount amount={m.amount} /></td>
                      <td><PercentText value={m.share} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Show>
          </Show>
        </>
      }>
        <Show when={detail()} keyed fallback={<EnvelopeMessages env={props.env} />}>
          {(d: Section<SpendDetailData>) => <SpendDetailView route={props.route} section={d} />}
        </Show>
      </Show>
    </>
  );
}

function ExportPreviewBody(props: { readonly section: Section<TransferResponseData extends never ? never : import("../../src/contract.js").ExportPreviewView> }) {
  const data = () => props.section.data;
  return (
    <>
      <EnvelopeMessages env={props.section} />
      <Show when={data() !== undefined} fallback={<p>No export candidate is available.</p>}>
        <dl>
          <dt>Device</dt>
          <dd>{data()?.deviceId !== undefined ? <code>{data()?.deviceId}</code> : "unknown (not initialized)"}</dd>
          <dt>Cursor</dt><dd>{data()?.cursor ?? "unknown"}</dd>
          <dt>Preview at</dt><dd><TimeOrUnknown ms={data()?.previewAtMs} /></dd>
        </dl>
        <Show when={(data()?.counts ?? []).length > 0} fallback={
          <p>Zero tables in this preview (the export payload is empty).</p>
        }>
          <table>
            <caption>Export candidate counts (per entity)</caption>
            <thead><tr><th scope="col">Entity</th><th scope="col">Count</th></tr></thead>
            <tbody>
              {(data()?.counts ?? []).map((c) => (
                <tr><td>{c.entity}</td><td>{c.count}</td></tr>
              ))}
            </tbody>
          </table>
        </Show>
        <Show when={data()?.payloadChecksum !== undefined}>
          <p>
            {"Candidate checksum (this preview only): "}
            <code>{data()?.payloadChecksum}</code>
            <CopyButton label="Copy candidate checksum" text={data()?.payloadChecksum ?? ""} />
          </p>
        </Show>
        <Show when={data()?.exportCommand !== undefined}>
          <p>
            {"Export on the server: "}
            <code>{data()?.exportCommand}</code>
            <CopyButton label="Copy export command" text={data()?.exportCommand ?? ""} />
          </p>
          <p>A later CLI export may differ in time or data; this candidate checksum belongs only to this preview.</p>
        </Show>
      </Show>
    </>
  );
}

function TransferView(props: { readonly route: ParsedRoute; readonly env: ViewEnvelope<TransferResponseData> }) {
  const rawData = () => props.env.data as unknown as AnyRecord | undefined;
  const sectionKind = () => props.route.query["section"] ?? "";
  const isSummary = () => rawData() !== undefined && "artifacts" in (rawData() as AnyRecord);
  const result = (): EnvelopeLike | undefined => rawData()?.["result"] as EnvelopeLike | undefined;
  const resultData = (): AnyRecord | undefined => (result()?.data ?? undefined) as AnyRecord | undefined;
  return (
    <>
      <Show when={sectionKind() !== ""}>
        <Breadcrumbs trail={[
          { label: "Transfer", href: buildHash(["transfer"]) },
          { label: sectionKind() === "import" ? "Import preview"
            : sectionKind() === "report" ? "Import report" : "Export preview" },
        ]} />
      </Show>
      <EnvelopeMessages env={props.env} />
      <Show when={isSummary()}>
        <section aria-label="Artifacts">
          <h2>Selected artifacts</h2>
          <EnvelopeMessages env={(rawData()?.["artifacts"] as EnvelopeLike | undefined) ?? props.env} />
          <Show when={((rawData()?.["artifacts"] as Section<readonly AnyRecord[]> | undefined)?.data ?? []).length > 0} fallback={
            <p>No transfer artifact selected at launch. Restart the server with --transfer/--report to preview files.</p>
          }>
            <table>
              <caption>Launch-selected artifacts (read once at server startup)</caption>
              <thead><tr><th scope="col">Artifact</th><th scope="col">Kind</th><th scope="col">Label</th></tr></thead>
              <tbody>
                {(rawData()?.["artifacts"] as Section<readonly AnyRecord[]>).data?.map((a) => (
                  <tr>
                    <td>
                      <a href={buildHash(["transfer"], {
                        section: a["kind"] === "envelope" ? "import" : "report", id: String(a["id"] ?? ""),
                      })}><code>{a["id"]}</code></a>
                    </td>
                    <td>{a["kind"]}</td>
                    <td>{a["label"]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </section>
        <section aria-label="Export preview">
          <h2>Export preview</h2>
          <Show when={rawData()?.["exportPreview"] as Section<import("../../src/contract.js").ExportPreviewView> | undefined} keyed>
            {(s: Section<import("../../src/contract.js").ExportPreviewView>) => <ExportPreviewBody section={s} />}
          </Show>
        </section>
        <p><a href={buildHash(["status"])}>Data status and audit</a></p>
      </Show>
      <Show when={!isSummary() && sectionKind() === "export"}>
        <section aria-label="Export preview">
          <h2>Export preview</h2>
          <Show when={result() as Section<import("../../src/contract.js").ExportPreviewView> | undefined} keyed>
            {(s: Section<import("../../src/contract.js").ExportPreviewView>) => <ExportPreviewBody section={s} />}
          </Show>
        </section>
      </Show>
      <Show when={!isSummary() && sectionKind() === "import"}>
        <section aria-label="Import preview">
          <h2>Import preview</h2>
          <EnvelopeMessages env={result() ?? props.env} />
          <Show when={resultData() !== undefined} fallback={
            <p>
              This artifact is not a valid known preview. Generic import command (run on the
              server after your own verification; preview success is not implied and there
              is no CLI dry-run):{" "}
              <code>{"modeltally import --file <file> --sidecar <sidecar> --db <db>"}</code>
            </p>
          }>
            <dl>
              <dt>Schema version</dt><dd>{resultData()?.["schemaVersion"]}</dd>
              <dt>Source device</dt><dd><code>{resultData()?.["sourceDeviceId"]}</code></dd>
              <dt>Cursor</dt><dd>{resultData()?.["cursor"] ?? "unknown"}</dd>
              <dt>Exported at</dt><dd><TimeOrUnknown ms={resultData()?.["exportedAtMs"]} /></dd>
            </dl>
            <Show when={((resultData()?.["counts"] ?? []) as AnyRecord[]).length > 0}>
              <table>
                <caption>Envelope payload counts (per entity)</caption>
                <thead><tr><th scope="col">Entity</th><th scope="col">Count</th></tr></thead>
                <tbody>
                  {((resultData()?.["counts"] ?? []) as AnyRecord[]).map((c) => (
                    <tr><td>{c["entity"]}</td><td>{c["count"]}</td></tr>
                  ))}
                </tbody>
              </table>
            </Show>
            <p>
              {"Import on the server: "}
              <code>{resultData()?.["importCommand"]}</code>
              <CopyButton label="Copy import command" text={String(resultData()?.["importCommand"] ?? "")} />
            </p>
            <p>Newly imported snapshots stay archived until trusted, and newly imported active rules stay unverified until approved.</p>
          </Show>
        </section>
      </Show>
      <Show when={!isSummary() && sectionKind() === "report"}>
        <section aria-label="Import report">
          <h2>Import report</h2>
          <EnvelopeMessages env={result() ?? props.env} />
          <Show when={resultData() !== undefined} fallback={
            <p>{props.env.error?.code !== undefined && props.env.error.code.startsWith("artifact_")
              ? "This import report was supplied but could not be read (see the error above)."
              : props.env.error?.code === "not_found"
                ? "No import report supplied."
                : "Supplied report carries no usable fields."}</p>
          }>
            <dl>
              <dt>Source device</dt>
              <dd>{resultData()?.["sourceDeviceId"] !== undefined ? <code>{resultData()?.["sourceDeviceId"]}</code> : "unknown"}</dd>
              <dt>Cursor</dt><dd>{resultData()?.["cursor"] ?? "unknown"}</dd>
            </dl>
            <Show when={((resultData()?.["imported"] ?? []) as AnyRecord[]).length > 0}>
              <table>
                <caption>Imported counts (as reported by the CLI import)</caption>
                <thead><tr><th scope="col">Table</th><th scope="col">Count</th></tr></thead>
                <tbody>
                  {((resultData()?.["imported"] ?? []) as AnyRecord[]).map((r) => (
                    <tr><td>{r["table"]}</td><td>{r["count"]}</td></tr>
                  ))}
                </tbody>
              </table>
            </Show>
          </Show>
        </section>
      </Show>
    </>
  );
}

function RouteView(props: { readonly route: ParsedRoute }) {
  const [state, setState] = createSignal<FetchState>({ kind: "loading" });
  // Fetch the routed envelope once per route change; late responses
  // for a previous route are discarded via the effect cleanup.
  createEffect(() => {
    const route = props.route;
    setState({ kind: "loading" });
    let cancelled = false;
    fetch(apiPathForRoute(route), { headers: { Accept: "application/json" } })
      .then(async (res) => {
        const body: unknown = await res.json().catch(() => undefined);
        if (cancelled) return;
        if (body !== null && typeof body === "object" && (body as { v?: unknown }).v === 1) {
          setState({ kind: "envelope", env: body as ViewEnvelope<unknown> });
        } else {
          setState({ kind: "network_error" });
        }
      })
      .catch(() => { if (!cancelled) setState({ kind: "network_error" }); });
    onCleanup(() => { cancelled = true; });
  });
  const envelope = createMemo(() =>
    state().kind === "envelope"
      ? (state() as { env: ViewEnvelope<unknown> }).env
      : undefined);
  const renderEnvelope = (rawEnv: ViewEnvelope<unknown>) => {
    const env = rawEnv as unknown as EnvelopeLike;
    // Server rejected the selectors: show only the generic state.
    // Views must not re-render filter fields prefilled from the
    // unapproved hash values in this state.
    if (env.error?.code === "invalid_selector") {
      return (
        <section aria-label="Invalid filters">
          <h2>Invalid link or filters</h2>
          <EnvelopeMessages env={env} />
          <p>Use Back to adjust your filters, or open a view from the navigation.</p>
        </section>
      );
    }
    if (rawEnv.data === undefined && env.error !== undefined &&
        props.route.name !== "status" && props.route.name !== "transfer") {
      return <EnvelopeMessages env={env} />;
    }
    if (props.route.name === "quota") {
      return <QuotaView env={rawEnv as ViewEnvelope<QuotaData>} />;
    }
    if (props.route.name === "spend") {
      return <SpendView route={props.route} env={rawEnv as ViewEnvelope<SpendResponseData>} />;
    }
    if (props.route.name === "status") {
      return <StatusView env={env} route={props.route} />;
    }
    if (props.route.name === "models") {
      return <ModelsView route={props.route} env={rawEnv as ViewEnvelope<ModelListData>} />;
    }
    if (props.route.name === "modelCard") {
      return <ModelCardView route={props.route} env={rawEnv as ViewEnvelope<ModelCardData>} />;
    }
    if (props.route.name === "plan") {
      return <PlanView route={props.route} env={rawEnv as ViewEnvelope<PlanData>} />;
    }
    if (props.route.name === "rules") {
      return <RulesView route={props.route} env={rawEnv as ViewEnvelope<RuleListData>} />;
    }
    if (props.route.name === "ruleDetail") {
      return <RuleDetailView route={props.route} env={rawEnv as ViewEnvelope<RuleDetailData>} />;
    }
    if (props.route.name === "transfer") {
      return <TransferView route={props.route} env={rawEnv as ViewEnvelope<TransferResponseData>} />;
    }
    return (
      <>
        <EnvelopeMessages env={env} />
        <p>This view is not available in this build.</p>
      </>
    );
  };
  // Switch/Match (keyed) invokes renderEnvelope with the arrived
  // envelope value; an eagerly evaluated IIFE child would capture
  // the initial loading state forever (the round-5 Loading bug).
  return (
    <Switch fallback={
      <p role="status">{state().kind === "loading" ? "Loading…" : "The data could not be loaded."}</p>
    }>
      <Match when={envelope()} keyed>
        {(env) => renderEnvelope(env)}
      </Match>
    </Switch>
  );
}

function App() {
  const [hash, setHash] = createSignal(window.location.hash);
  const onHash = () => setHash(window.location.hash);
  window.addEventListener("hashchange", onHash);
  onCleanup(() => window.removeEventListener("hashchange", onHash));

  const parsed = createMemo(() => parseHash(hash()));
  let mainEl: HTMLElement | undefined;
  let firstRoute = true;
  createEffect(() => {
    // Route changes move focus to main (Back/Forward included).
    void parsed();
    if (firstRoute) { firstRoute = false; return; }
    mainEl?.focus({ preventScroll: true });
  });

  const routeName = () => {
    const p = parsed();
    return p.kind === "route" ? p.route.name : undefined;
  };

  const title = () => {
    const p = parsed();
    if (p.kind === "route") return TITLES[p.route.name];
    if (p.kind === "not_found") return "Page not found";
    return "Invalid link";
  };

  return (
    <div class="layout">
      <nav class="primary" aria-label="Primary">
        <ul>
          {NAV.filter((item, idx, arr) => arr.findIndex((x) => x.href === item.href) === idx).map((item) => (
            <li>
              <a
                href={item.href}
                aria-current={routeName() === item.name ? "page" : undefined}
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <main ref={(el: HTMLElement) => { mainEl = el; }} tabindex={-1}>
        <header>
          <h1>{title()}</h1>
        </header>
        <Show when={parsed().kind === "route"} fallback={
          <Show when={parsed().kind === "not_found"} fallback={
            <section class="state-box" aria-label="Invalid link">
              <h2>Invalid link</h2>
              <p>This link or its filters are invalid. Use the navigation to open a view.</p>
              <p><a href={buildHash(["quota"])}>Go to Quota</a></p>
            </section>
          }>
            <section class="state-box" aria-label="Page not found">
              <h2>Page not found</h2>
              <p>This page does not exist.</p>
              <p><a href={buildHash(["quota"])}>Go to Quota</a></p>
            </section>
          </Show>
        }>
          <RouteView route={(parsed() as { route: ParsedRoute }).route} />
        </Show>
      </main>
    </div>
  );
}

const root = document.getElementById("root");
if (root !== null) render(() => <App />, root);
