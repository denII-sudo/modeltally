import { createEffect, createMemo, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import { render } from "solid-js/web";
import { AUTO_REFRESH_MS, shouldRefreshOnTick } from "./refresh.js";
import {
  buildHash, parseHash,
  type ParsedRoute, type RouteName,
} from "../../src/routes.js";
import type {
  ExactCost, ModelCardData, ModelListData, OverviewBucket, OverviewData,
  OverviewModelView, OverviewWindowView, Percent, PercentDelta, PlanData,
  Provenance, RuleDetailData, RuleListData, RulePredicateView,
  Section, SpendDetailData, SpendListData, SpendResponseData, TariffReportView, TokenKind,
  TransferResponseData,
  ViewEnvelope,
} from "../../src/contract.js";
import {
  isoToWallInput, localOffsetEastMinutes, wallTimeToIso,
} from "../../src/datetime.js";
import { validTokenValue } from "../../src/selector-rules.js";
import {
  formatCountHuman, formatFactor, formatMoneyHuman, formatPercentHuman,
  formatTokensHuman, formatUsdMicrosHuman, pluralRu,
} from "./format.js";
import "./styles.css";

const NAV: readonly { readonly name: RouteName; readonly label: string; readonly href: string }[] = [
  { name: "quota", label: "Квота", href: "#/quota" },
  { name: "spend", label: "Расходы", href: "#/spend" },
  { name: "models", label: "Модели", href: "#/models" },
];
const AUDIT_NAV: readonly { readonly name: RouteName; readonly label: string; readonly href: string }[] = [
  { name: "plan", label: "План", href: "#/plan" },
  { name: "rules", label: "Правила", href: "#/rules" },
  { name: "status", label: "Проверка данных", href: "#/status" },
  { name: "transfer", label: "Перенос", href: "#/transfer" },
];
/** Nav entry that owns a detail route (aria-current). */
function navNameFor(route: RouteName): RouteName {
  if (route === "modelCard") return "models";
  if (route === "ruleDetail") return "rules";
  return route;
}

const TITLES: Record<RouteName, string> = {
  quota: "Квота",
  spend: "Расходы",
  models: "Модели",
  modelCard: "Карточка модели",
  plan: "План",
  rules: "Правила",
  ruleDetail: "Правило",
  status: "Проверка данных",
  transfer: "Перенос",
};

// Client-owned localized strings (server sends codes only).
const ERROR_TEXT: Record<string, string> = {
  invalid_selector: "Ссылка или фильтры указаны неверно.",
  not_found: "По этой ссылке ничего не найдено.",
  sidecar_missing: "База ModelTally не найдена. Закройте другие программы, которые её используют, и запустите сервер снова, или проверьте параметры запуска.",
  source_missing: "Исходная база OpenCode не найдена.",
  unsupported_layout: "Раскладка базы ModelTally не поддерживается. Автоматической миграции нет.",
  schema_gate_failed: "Исходная база не прошла проверку схемы.",
  sidecar_busy: "База ModelTally занята. Закройте другую программу и перезапустите сервер.",
  io_failed: "Данные не удалось прочитать.",
  artifact_missing: "Выбранный файл переноса не найден.",
  artifact_unreadable: "Выбранный файл переноса не удалось прочитать.",
  artifact_invalid: "Выбранный файл переноса не подходит для предпросмотра.",
  artifact_checksum_missing: "У выбранного файла переноса нет контрольной суммы.",
  artifact_checksum_malformed: "Контрольная сумма выбранного файла переноса указана неверно.",
  artifact_checksum_mismatch: "Контрольная сумма выбранного файла не совпадает с содержимым (файл изменён или повреждён).",
  artifact_version_unsupported: "Выбранный файл переноса использует неподдерживаемую версию схемы.",
  artifact_unsafe_timestamp: "У выбранного файла переноса ненадёжное время.",
  internal_error: "Что-то пошло не так при чтении данных.",
};
const NOTICE_TEXT: Record<string, string> = {
  coverage_provisional: "Покрытие предварительное: это не доказанное покрытие всего аккаунта.",
  observation_reset_passed: "Время сброса уже прошло.",
  observation_stale: "Наблюдение устарело.",
  partial_facts_excluded: "Частичные факты исключены из итогов.",
  snapshot_archived: "Этот снимок каталога в архиве (не доверенный).",
  catalog_stale: "Этот снимок каталога устарел по возрасту.",
  identity_config_invalid: "Некоторые локальные записи о себе были неверны и пропущены.",
  payload_evicted: "Часть сохранённых данных вытеснена; показаны только метаданные.",
  privacy_policy_applied: "Применена ваша политика приватности.",
  counterfactual_excluded: "Контрфактические доли эпох — допущения для сравнения, в итоги квоты не входят.",
  assumption_used: "Использовано производное/допущенное значение; допущенные поля названы.",
  rule_unverified: "Это правило импортировано и не проверено.",
  report_unmatched: "Совпадающий отчёт не записан.",
};
const UNKNOWN_TEXT: Record<string, string> = {
  not_recorded: "не записано",
  no_source: "нет источника",
  insufficient_evidence: "недостаточно данных",
  incomparable_scope: "несопоставимый охват",
  unsupported: "не поддерживается",
  invalid_data: "некорректные данные",
  request_failed: "не удалось получить",
};
const DIMENSION_RU: Record<string, string> = {
  view: "вид", source: "источник", sidecar: "база", facts: "факты",
  tokens: "токены", rate: "цена", denominator: "знаменатель", share: "доля квоты",
  coverage: "покрытие", provider_window: "окна провайдера",
  reconciliation: "сверка", spend: "расходы", host_catalog: "каталог хоста",
  privacy: "приватность", outcomes: "исходы", plan: "план", catalog: "каталог",
  rules: "правила", observations: "наблюдения", ingest: "загрузка",
  retention: "хранение", launches: "запуски", generations: "поколения",
  counts: "счётчики", artifact: "файл переноса", report: "отчёт",
  tariff_report: "тарифный отчёт", identity: "установка",
};
function completenessWord(completeness: string | undefined): string {
  return completeness === "known" ? "полные"
    : completeness === "partial" ? "частичные" : "неизвестно";
}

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
          <span class="badge">{completenessWord(props.env.completeness)}</span>
          {(props.env.unknown ?? []).map((u) => (
            <span class="badge">{`${DIMENSION_RU[u.code ?? ""] ?? "данные"}: ${genericCodeText(UNKNOWN_TEXT, u.reason ?? "")}`}</span>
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
      <p><span class="badge">{completenessWord(props.section.completeness)}</span></p>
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
                        `${String(w["windowKey"])}: ${w["usedPercent"] !== undefined ? formatPercentHuman(w["usedPercent"]["value"]) : "неизвестно"}${w["status"] === "unknown" ? " (статус неизвестен)" : ""}`)}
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

function TriStateText(props: { readonly value: boolean | null | undefined }) {
  return <span>{props.value === true ? "да" : props.value === false ? "нет" : "неизвестно"}</span>;
}

const ERA_RU: Record<string, string> = {
  free: "бесплатная",
  paid: "платная",
  unknown: "неизвестно",
};

function priceLineRu(prices: readonly { readonly kind: TokenKind; readonly rate: { readonly value: string; readonly perUnit: string } }[] | undefined): string {
  if (prices === undefined || prices.length === 0) return "цена неизвестна";
  const label: Partial<Record<TokenKind, string>> = {
    input: "вход", cache_read: "чтение кэша", cache_write: "запись кэша",
    output: "выход", reasoning: "рассуждения",
  };
  return prices.map((p) =>
    `${label[p.kind] ?? p.kind} ${formatUsdMicrosHuman(p.rate.value)}${p.rate.perUnit === "tokens" ? "" : `/${p.rate.perUnit}`}`,
  ).join(" · ") + " за 1M";
}

function ModelsView(props: { readonly route: ParsedRoute; readonly env: ViewEnvelope<ModelListData> }) {
  const data = () => props.env.data;
  const items = () => data()?.items.data ?? [];
  const [provider, setProvider] = createSignal(props.route.query["provider"] ?? "");
  // Provider choices come from the list data itself (plus the active
  // filter, so it stays selected on a filtered page). The input stays
  // free text, but only a bounded token is ever sent to the server.
  const providerOptions = () => {
    const seen = new Set<string>();
    for (const m of items()) if (validTokenValue(m.provider)) seen.add(m.provider);
    const current = props.route.query["provider"];
    if (current !== undefined && validTokenValue(current)) seen.add(current);
    return [...seen].sort((a, b) => a.localeCompare(b));
  };
  const providerTrimmed = () => provider().trim();
  const providerInvalid = () => providerTrimmed() !== "" && !validTokenValue(providerTrimmed());
  // Host eligibility is unreported in standalone v2: the column only
  // appears when a restriction is actually reported, never as a
  // first-class audit block.
  const anyHostReported = () => items().some((m) => m.hostAllowed !== "unreported");
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <p>Текущий каталог на момент чтения. Доступность моделей у хоста в standalone-режиме не сообщается.</p>
      <form
        class="filters"
        onSubmit={(ev: SubmitEvent) => {
          ev.preventDefault();
          if (providerInvalid()) return;
          const params: Record<string, string> = {};
          if (providerTrimmed() !== "") params["provider"] = providerTrimmed();
          window.location.hash = buildHash(["models"], params);
        }}
      >
        <label for="models-provider">Провайдер
          <input
            id="models-provider"
            type="text"
            list="models-provider-options"
            value={provider()}
            onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)}
          />
          <datalist id="models-provider-options">
            {providerOptions().map((p) => <option value={p} />)}
          </datalist>
        </label>
        <Show when={providerInvalid()}>
          <span class="badge badge-danger">Недопустимое имя провайдера</span>
        </Show>
        <button type="submit">Фильтровать</button>
      </form>
      <Show when={data()?.items.data !== undefined} fallback={<EnvelopeMessages env={data()?.items ?? props.env} />}>
        <Show when={items().length > 0} fallback={<p>В текущем каталоге нет моделей.</p>}>
          <table>
            <caption>Модели</caption>
            <thead><tr>
              <th scope="col">Провайдер</th><th scope="col">Модель</th>
              <th scope="col">Тип</th><th scope="col">Цена за 1M</th>
              <th scope="col">Расход</th><th scope="col">Доля квоты</th>
              <th scope="col">Запросы</th>
              <Show when={anyHostReported()}><th scope="col">Хост</th></Show>
            </tr></thead>
            <tbody>
              {items().map((m) => (
                <tr>
                  <td>{m.provider}</td>
                  <td><a href={buildHash(["models", m.provider, m.model])}>{m.model}</a></td>
                  <td>{ERA_RU[m.era] ?? m.era}</td>
                  <td>{priceLineRu(m.prices)}</td>
                  <td>{m.amount !== undefined
                    ? <span title={m.amount.value}>{formatMoneyHuman(m.amount.value)}</span>
                    : "неизвестно"}</td>
                  <td>{m.share !== undefined ? formatPercentHuman(m.share.value) : "неизвестно"}</td>
                  <td>{formatCountHuman(m.facts)}</td>
                  <Show when={anyHostReported()}>
                    <td>{m.hostAllowed === "allowed" ? "разрешена"
                      : m.hostAllowed === "denied" ? "не разрешена" : "не сообщается"}</td>
                  </Show>
                </tr>
              ))}
            </tbody>
          </table>
          <details>
            <summary>Точные значения</summary>
            <table>
              <caption>Сырые значения строк списка</caption>
              <thead><tr>
                <th scope="col">Модель</th><th scope="col">Доля квоты (scaled)</th>
                <th scope="col">Расход (exact scaled USD)</th><th scope="col">Знаменатель (USD micros)</th>
              </tr></thead>
              <tbody>
                {items().filter((m) =>
                  m.share !== undefined || m.amount !== undefined || m.denominator !== undefined,
                ).map((m) => (
                  <tr>
                    <td><code>{m.model}</code></td>
                    <td>{m.share !== undefined ? <code>{m.share.value}</code> : "—"}</td>
                    <td>{m.amount !== undefined ? <code>{m.amount.value}</code> : "—"}</td>
                    <td>{m.denominator !== undefined ? <code>{m.denominator.value}</code> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </Show>
        <Show when={data()?.nextPage !== undefined}>
          <p>
            <a href={buildHash(["models"], {
              ...(props.route.query["provider"] !== undefined ? { provider: props.route.query["provider"] as string } : {}),
              page: data()?.nextPage as string,
            })}>Следующая страница</a>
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
      <details class="filters">
        <summary>Фильтры карточки</summary>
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
          <label for="card-asof">На дату (каталог и приватность, локально)
            <input id="card-asof" type="datetime-local" step="0.001" value={asOf()} onInput={(ev) => setAsOf((ev.target as HTMLInputElement).value)} />
          </label>
          <label for="card-variant">Вариант
            <input id="card-variant" type="text" value={variant()} onInput={(ev) => setVariant((ev.target as HTMLInputElement).value)} />
          </label>
          <label for="card-task">Класс задачи
            <input id="card-task" type="text" value={taskClass()} onInput={(ev) => setTaskClass((ev.target as HTMLInputElement).value)} />
          </label>
          <label for="card-device">Устройство
            <input id="card-device" type="text" value={device()} onInput={(ev) => setDevice((ev.target as HTMLInputElement).value)} />
          </label>
          <button type="submit">Применить</button>
        </form>
      </details>
      <section aria-label="Spend">
        <h2>Расход</h2>
        <Show
          when={data()?.planCoverage.data?.share}
          fallback={<p>Доля квоты этой модели: неизвестно</p>}
        >
          {(share) => <p>Доля квоты этой модели: {formatPercentHuman(share().value)}</p>}
        </Show>
        <EnvelopeMessages env={spend() ?? props.env} />
        <Show when={(spend()?.data?.groups ?? []).length > 0} fallback={
          spend()?.completeness === "known" ? <p>Для этой модели нет оценённого использования.</p>
            : <p>Нет пригодных строк расхода по этой модели — см. сообщения выше.</p>
        }>
          <table>
            <caption>Группы расхода этой модели</caption>
            <thead><tr>
              <th scope="col">Группа</th><th scope="col">Ключ</th>
              <th scope="col">Сумма</th><th scope="col">Факты</th>
              <th scope="col">Полнота</th>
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
      <section aria-label="Identity">
        <h2>Что это за модель</h2>
        <dl>
          <dt>Провайдер</dt><dd>{data()?.identity.data?.provider ?? provider()}</dd>
          <dt>Модель</dt><dd><code>{data()?.identity.data?.model ?? model()}</code></dd>
        </dl>
        <p>
          <a href={buildHash(["rules"], { provider: provider(), model: model() })}>
            Правила по этой модели
          </a>
        </p>
        <Show when={(data()?.identity.data?.aliases ?? []).length > 0}>
          <table>
            <caption>Псевдонимы</caption>
            <thead><tr><th scope="col">Псевдоним</th><th scope="col">Основная модель</th><th scope="col">Неоднозначен</th></tr></thead>
            <tbody>
              {(data()?.identity.data?.aliases ?? []).map((a) => (
                <tr>
                  <td><code>{a.alias}</code></td>
                  <td>{a.canonicalModelId !== undefined ? <code>{a.canonicalModelId}</code> : "неизвестно"}</td>
                  <td>{a.ambiguous ? "да" : "нет"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Show>
      </section>
      <section aria-label="Catalog terms">
        <h2>Цены каталога (на дату)</h2>
        <EnvelopeMessages env={terms() ?? props.env} />
        <Show when={terms()?.data !== undefined} fallback={<p>Цена на выбранную дату неизвестна.</p>}>
          <p>
            {"Тип: "}<strong>{terms()?.data?.era}</strong>
            {" на "}
            <TimeText ms={terms()?.data?.asOfMs ?? 0} />
            {" · "}
            <ProvenanceSummary provenance={terms()?.provenance} />
            <Show when={(terms()?.provenance.snapshots ?? []).length > 0}>
              {" "}
              <a href={buildHash(["status"], {
                section: "catalog",
                id: terms()?.provenance.snapshots?.[0]?.id ?? "",
              })}>Снимок каталога</a>
            </Show>
          </p>
          <Show when={(terms()?.data?.rates ?? []).length > 0}>
            <table>
              <caption>Rate ladder</caption>
              <thead><tr>
                <th scope="col">Вид</th><th scope="col">Единица (за миллион)</th>
                <th scope="col">Цена</th><th scope="col">С контекста (токенов)</th>
              </tr></thead>
              <tbody>
                {(terms()?.data?.rates ?? []).map((r) => (
                  <tr>
                    <td>{r.kind}</td><td>{r.rate.perUnit}</td>
                    <td><span title={r.rate.value}>{formatUsdMicrosHuman(r.rate.value)}</span></td>
                    <td>{r.tierMinContextTokens}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
          <Show when={(terms()?.data?.multipliers ?? []).length > 0}>
            <table>
              <caption>Peak / date multipliers</caption>
              <thead><tr>
                <th scope="col">Тип правила</th><th scope="col">Множитель</th><th scope="col">Условие</th>
              </tr></thead>
              <tbody>
                {(terms()?.data?.multipliers ?? []).map((m) => (
                  <tr>
                    <td>{m.ruleKind}</td>
                    <td><span title={m.factorScaled}>{formatFactor(m.factorScaled)}</span>{m.factorScaled === "0" ? " — явно бесплатно" : ""}</td>
                    <td>
                      {m.ruleKind === "date"
                        ? <>с <TimeOrUnknown ms={m.dateFromMs} /></>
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
        <h2>Приватность и доступность</h2>
        <p class="ov-card-note">
          Доступность модели у хоста в standalone-режиме не сообщается: ModelTally её не угадывает.
        </p>
        <EnvelopeMessages env={privacy() ?? props.env} />
        <Show when={privacy()?.data !== undefined}>
          <dl>
            <dt>Группа</dt>
            <dd>{`${privacy()?.data?.group}`}{privacy()?.data?.group === "UNK" ? " (неизвестно)" : ""}</dd>
            <Show when={privacy()?.data?.classificationReason !== undefined}>
              <dt>Причина классификации</dt>
              <dd>{privacy()?.data?.classificationReason}</dd>
            </Show>
            <dt>Недостающие признаки</dt>
            <dd>{(privacy()?.data?.missingAttributes ?? []).join(", ") || "нет"}</dd>
            <dt>Ограниченные регионы</dt>
            <dd>{privacy()?.data?.limitedRegions === undefined ? "неизвестно" : privacy()?.data?.limitedRegions ? "да" : "нет"}</dd>
            <dt>Применённый уровень (сегодняшняя политика)</dt><dd>{privacy()?.data?.appliedLevel}</dd>
            <dt>Источник политики</dt><dd>{privacy()?.data?.policySource}</dd>
            <dt>Происхождение</dt><dd><ProvenanceSummary provenance={privacy()?.provenance} /></dd>
          </dl>
        </Show>
      </section>
      <section aria-label="Recommendation">
        <h2>Свидетельства рекомендации (на момент чтения)</h2>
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
      <section aria-label="Plan coverage">
        <h2>Plan coverage</h2>
        <EnvelopeMessages env={data()?.planCoverage ?? props.env} />
        <Show when={data()?.planCoverage.data !== undefined} fallback={<p>Unknown — no plan-coverage data (see messages above).</p>}>
          <dl>
            <dt>Provider</dt><dd>{data()?.planCoverage.data?.provider}</dd>
            <dt>Episode (plan version)</dt>
            <dd>{data()?.planCoverage.data?.episodeId !== undefined ? <code>{data()?.planCoverage.data?.episodeId}</code> : "unknown"}</dd>
            <dt>Знаменатель</dt>
            <dd>{data()?.planCoverage.data?.denominator !== undefined
              ? <><span title={data()?.planCoverage.data?.denominator?.value}>{formatUsdMicrosHuman(data()?.planCoverage.data?.denominator?.value ?? "")}</span>
                  {data()?.planCoverage.data?.denominatorSource !== undefined
                    ? <span>{` (${data()?.planCoverage.data?.denominatorSource}`}</span> : null}
                  {data()?.planCoverage.data?.episodeFromMs !== undefined
                    ? <span>{", выпуск с "}<TimeText ms={data()?.planCoverage.data?.episodeFromMs as number} /></span> : null}
                  {data()?.planCoverage.data?.denominatorSource !== undefined ? ")" : null}
                </>
              : data()?.planCoverage.data?.denominatorRecordedUnusable === true
                ? "записанное переопределение выпуска непригодно (в ядре отсутствует)"
                : "неизвестно (это не доказывает исключение)"}</dd>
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
        <label for="plan-asof">На дату (локально)
          <input id="plan-asof" type="datetime-local" step="0.001" value={asOf()} onInput={(ev) => setAsOf((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="plan-provider">Провайдер
          <input id="plan-provider" type="text" value={provider()} onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)} />
        </label>
        <label for="plan-tier">Тариф
          <input id="plan-tier" type="text" value={tier()} onInput={(ev) => setTier((ev.target as HTMLInputElement).value)} />
        </label>
        <button type="submit">Применить</button>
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
                {e.toMs !== undefined ? <>{" по "}<TimeText ms={e.toMs} /></> : " (без конца)"}
                {e.price !== undefined ? ` — ${formatUsdMicrosHuman(e.price.value)} в месяц` : ""}
                {" — версия плана "}<code>{e.planVersionId}</code>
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
              <th scope="col">Основа</th><th scope="col">Окно</th>
              <th scope="col">Доля месяца израсходована</th>
              <th scope="col">Процент потолка окна</th>
              <th scope="col">Сброс</th><th scope="col">Оценка исчерпания</th>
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
                      ? <>{"вся история "}<TimeText ms={w.fromMs} />{" по "}<TimeText ms={w.toMs} /></>
                      : <>{`${WINDOW_LABEL_RU[w.spec.key] ?? w.spec.key} (${w.spec.kind}, потолок ${formatPercentHuman(w.spec.capPercent.value)} месяца)`}</>}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? <PercentText value={w.computedShare} />
                      : <PercentText value={w.pace.data?.usedSharePercent} />}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? "нет темпа"
                      : <PercentText value={w.pace.data?.capUsedPercent} />}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? "нет сброса"
                      : <TimeOrUnknown ms={w.pace.data?.resetsAtMs} />}
                  </td>
                  <td>
                    {w.basis === "all_history_no_plan"
                      ? "нет"
                      : w.pace.data?.exhaustionEstimateMs !== undefined
                        ? <><TimeText ms={w.pace.data.exhaustionEstimateMs} /> (оценка)</>
                        : "неизвестно"}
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
              <th scope="col">Провайдер</th><th scope="col">Тариф</th><th scope="col">Модель</th>
              <th scope="col">Знаменатель</th><th scope="col">Источник</th>
            </tr></thead>
            <tbody>
              {(data()?.denominators.data ?? []).map((r) => (
                <tr>
                  <td>{r.provider}</td><td>{r.tier}{r.assumedTier === true ? " (тариф предположен)" : ""}</td>
                  <td><code>{r.model}</code></td>
                  <td>{r.denominator !== undefined
                    ? <span title={r.denominator.value}>{formatUsdMicrosHuman(r.denominator.value)}</span>
                    : "неизвестно"}</td>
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
                <caption>Переопределения цен</caption>
                <thead><tr>
                  <th scope="col">Вид</th><th scope="col">Единица</th>
                  <th scope="col">Цена</th><th scope="col">С контекста (токенов)</th>
                </tr></thead>
                <tbody>
                  {(data()?.value.data?.rateOverrides ?? []).map((o) => (
                    <tr>
                      <td>{o.kind}</td><td>{o.unit}</td>
                      <td><span title={o.usdMicrosPerMillionTokens}>{formatUsdMicrosHuman(o.usdMicrosPerMillionTokens)}</span></td>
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
    case "quota": return `/api/v1/overview${suffix}`;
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

/** Short local time: `14:32` today, `05.01 14:32` otherwise. */
function formatTimeShort(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  const pad = (v: number) => String(v).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm}`;
}

function formatCountdown(targetMs: number, nowMs: number): string {
  const diff = targetMs - nowMs;
  if (diff <= 0) return "сброс прошёл";
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `через ${minutes} мин`;
  const hours = Math.round(diff / 3_600_000);
  if (hours < 48) return `через ${hours} ${pluralRu(hours, ["час", "часа", "часов"])}`;
  const days = Math.round(diff / 86_400_000);
  return `через ${days} ${pluralRu(days, ["день", "дня", "дней"])}`;
}

function formatAgeAgo(fromMs: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - fromMs);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes} мин назад`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours < 48) return `${hours} ${pluralRu(hours, ["час", "часа", "часов"])} назад`;
  const days = Math.floor(diff / 86_400_000);
  return `${days} ${pluralRu(days, ["день", "дня", "дней"])} назад`;
}

function ModelCardLink(props: { readonly provider?: string; readonly model?: string }) {
  const { provider, model } = props;
  if (provider === undefined || model === undefined) return null;
  return <a href={buildHash(["models", provider, model])}>Open model card</a>;
}

function TimeText(props: { readonly ms: number }) {
  const asDate = new Date(props.ms);
  const iso = Number.isFinite(asDate.getTime()) ? asDate.toISOString() : String(props.ms);
  // Short visible form (HH:MM today); the full ISO stays in title
  // for drill-down instead of printing both everywhere.
  return <time dateTime={iso} title={iso}>{formatTimeShort(props.ms)}</time>;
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
  if (props.amount === undefined) return <span>неизвестно</span>;
  return (
    <>
      <span title={props.amount.value}>{formatMoneyHuman(props.amount.value)}</span>
      <details class="raw-value">
        <summary>Точное значение</summary>
        <p>
          <code>{props.amount.value}</code>
          {` exact scaled USD (≈ ${roundedUsdMicros(props.amount.value)} USD micros, half-even)`}
        </p>
        <CopyButton label="Копировать точную сумму" text={props.amount.value} />
      </details>
    </>
  );
}

function PercentText(props: { readonly value?: Percent }) {
  return props.value !== undefined
    ? <span title={props.value.value}>{formatPercentHuman(props.value.value)}</span>
    : <span>неизвестно</span>;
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

const WINDOW_LABEL_RU: Record<string, string> = {
  rolling: "5 часов",
  weekly: "Неделя",
  monthly: "Месяц",
};
const BUCKET_LABEL_RU: Record<OverviewBucket, string> = {
  input: "Вход",
  cache_read: "Чтение кэша",
  cache_write: "Запись кэша",
  output: "Выход (с рассуждениями)",
  other: "Прочее",
};
const BAR_COLORS: readonly string[] = [
  "#0b7a5c", "#1d4ed8", "#b45309", "#b42318",
  "#6d28d9", "#0e7490", "#be185d", "#4d7c0f",
];
const RECON_STATUS_RU: Record<string, string> = {
  provisional: "предварительно",
  incomparable: "несопоставимо",
  computed_only: "только расчёт",
};

function providerLabelRu(provider: string): string {
  return provider === "opencode-go" ? "OpenCode Go" : provider;
}
function tierLabelRu(tier: string): string {
  return tier === "go" ? "Go" : tier === "plus" ? "Go Plus" : tier;
}
function scaledPercentToWidth(scaled: string): number {
  try {
    const bp = (BigInt(scaled) * 10_000n) / 100_000_000n;
    return Math.min(100, Number(bp) / 100);
  } catch {
    return 0;
  }
}
function bigIntOf(scaled: string | undefined): bigint {
  if (scaled === undefined) return 0n;
  try { return BigInt(scaled); } catch { return 0n; }
}

function OverviewModelCard(props: { readonly card: OverviewModelView }) {
  const card = () => props.card;
  const totalAmount = () => (card().components ?? []).reduce(
    (acc, c) => acc + bigIntOf(c.amount?.value), 0n);
  const totalTokens = () => (card().components ?? []).reduce(
    (acc, c) => acc + bigIntOf(c.tokens), 0n);
  const bucketWidth = (amount?: string, tokens?: string): number => {
    const totalA = totalAmount();
    if (totalA > 0n && amount !== undefined) {
      return Number((bigIntOf(amount) * 10_000n) / totalA) / 100;
    }
    const totalT = totalTokens();
    if (totalT > 0n && tokens !== undefined) {
      return Number((bigIntOf(tokens) * 10_000n) / totalT) / 100;
    }
    return 0;
  };
  const priceParts = () => {
    const byKind = new Map((card().prices ?? []).map((p) => [p.kind, p.rate]));
    const pick = (kind: TokenKind) => byKind.get(kind);
    const out: string[] = [];
    const rows: readonly (readonly [string, TokenKind])[] = [
      ["Вход", "input"],
      ["Чтение кэша", "cache_read"],
      ["Запись кэша", "cache_write"],
      ["Выход", "output"],
    ];
    for (const [label, kind] of rows) {
      const rate = pick(kind) ?? (kind === "output" ? pick("reasoning") : undefined);
      if (rate !== undefined) {
        out.push(`${label} ${formatUsdMicrosHuman(rate.value)}${rate.perUnit === "tokens" ? "" : `/${rate.perUnit}`}`);
      }
    }
    return out;
  };
  const factsCount = () => {
    try { return Number(BigInt(card().facts)); } catch { return 0; }
  };
  const factsText = () =>
    `${formatCountHuman(card().facts)} ${pluralRu(factsCount(), ["запрос", "запроса", "запросов"])}`;
  const otherAmountsShown = () => card().otherAmounts ?? [];
  const basisLabel = (basis: string): string =>
    basis === "retroactive_estimate" ? "тариф на момент чтения"
      : basis === "fallback_assumption" ? "тариф другого источника"
        : "оценка";
  return (
    <article class="ov-card">
      <Show when={card().hostAllowed === "denied"}>
        <p><span class="badge badge-danger">Хостом не разрешена</span></p>
      </Show>
      <h3>
        <a href={buildHash(["models", card().provider, card().model])}>{card().model}</a>
      </h3>
      <p class="ov-card-provider">{providerLabelRu(card().provider)}</p>
      <p class="ov-card-share">
        {card().share !== undefined
          ? <>{formatPercentHuman(card().share?.value ?? "")}{" квоты"}</>
          : card().amount !== undefined
            ? <span title={card().amount?.value}>{formatMoneyHuman(card().amount?.value ?? "")}</span>
            : factsText()}
      </p>
      <p class="ov-card-sub">
        {card().share !== undefined
          ? <>
              {card().shareAmount !== undefined
                ? <span title={card().shareAmount?.value}>{formatMoneyHuman(card().shareAmount?.value ?? "")}</span>
                : null}
              {card().shareAmountIncludesEstimates === true
                ? <span title="Сумма по тем же фактам, что и доля; включает ретроактивные оценки">
                    {" (оценка)"}
                  </span>
                : null}
              {" · "}{factsText()}
            </>
          : card().amount !== undefined
            ? <>{factsText()}</>
            : (card().otherAmounts ?? []).length > 0
              ? <>итог неизвестен · {factsText()}</>
              : <>расход не оценён</>}
      </p>
      {(otherAmountsShown()).map((o) => (
        <p class="ov-card-note">
          {o.kind === "known_subtotal"
            ? <>не менее <span title={o.amount.value}>{formatMoneyHuman(o.amount.value)}</span>{" · известная часть"}</>
            : o.kind === "partial_estimate"
              ? <>≈ <span title={o.amount.value}>{formatMoneyHuman(o.amount.value)}</span>{` · частичная оценка (${basisLabel(o.basis)})`}</>
              : <>≈ <span title={o.amount.value}>{formatMoneyHuman(o.amount.value)}</span>{` · ${basisLabel(o.basis)}`}</>}
          {` · ${formatCountHuman(o.facts)} ${pluralRu(Number(bigIntOf(o.facts)), ["факт", "факта", "фактов"])}`}
        </p>
      ))}
      <Show when={(card().components ?? []).length > 0} fallback={
        <p class="ov-card-note">Состав счёта по видам токенов неизвестен.</p>
      }>
        <div class="ov-tokenbar" role="img" aria-label={`Состав счёта: ${(card().components ?? []).map((c) => BUCKET_LABEL_RU[c.bucket]).join(", ")}`}>
          {(card().components ?? []).map((c) => (
            <span
              class={`ov-tokenbar-seg ov-bucket-${c.bucket}`}
              style={{ width: `${bucketWidth(c.amount?.value, c.tokens)}%` }}
            />
          ))}
        </div>
        <ul class="ov-legend">
          {(card().components ?? []).map((c) => (
            <li>
              <span class={`ov-swatch ov-bucket-${c.bucket}`} aria-hidden="true" />
              {BUCKET_LABEL_RU[c.bucket]}
              {c.tokens !== undefined
                ? <>{" · "}<span title={`${formatCountHuman(c.tokens)} токенов`}>{formatTokensHuman(c.tokens)}</span></>
                : null}
              {c.amount !== undefined
                ? <>{" · "}<span title={c.amount.value}>{formatMoneyHuman(c.amount.value)}</span></>
                : null}
            </li>
          ))}
        </ul>
      </Show>
      <p class="ov-card-note">
        <Show when={priceParts().length > 0} fallback={<>Цена каталога неизвестна.</>}>
          {`${priceParts().join(" · ")} за 1M`}
        </Show>
      </p>
      <Show when={card().denominator !== undefined}>
        <p class="ov-card-note">
          {`100% квоты на этой модели = ${formatUsdMicrosHuman(card().denominator?.value ?? "")}`}
        </p>
      </Show>
    </article>
  );
}

function OverviewView(props: { readonly env: ViewEnvelope<OverviewData> }) {
  const data = () => props.env.data;
  const nowMs = () => props.env.generatedAtMs;
  const windows = () => data()?.windows.data ?? [];
  const sortedWindows = createMemo(() => [...windows()].sort((a, b) => {
    const rank = (w: OverviewWindowView) =>
      w.resetPassed === true ? 2 : w.remainingUpperBoundPercent !== undefined ? 0 : 1;
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const ra = bigIntOf(a.remainingUpperBoundPercent?.value);
    const rb = bigIntOf(b.remainingUpperBoundPercent?.value);
    if (ra !== rb) return ra < rb ? -1 : 1;
    const order = (k: string) => k === "rolling" ? 0 : k === "weekly" ? 1 : k === "monthly" ? 2 : 3;
    return order(a.windowKey) - order(b.windowKey);
  }));
  const hint = () => data()?.hint.data;
  const observedMs = () => hint()?.observedAtMs ?? sortedWindows()[0]?.observedAtMs;
  const completeness = () => data()?.hint.completeness ?? data()?.windows.completeness;
  const bar = () => data()?.windowBar;
  const barData = () => bar()?.data;
  const models = () => data()?.models.data ?? [];
  const freeCards = () => models().filter((m) => m.era === "free");
  const paidCards = () => models().filter((m) => m.era !== "free");
  const freeFacts = () => freeCards().reduce((acc, m) => acc + bigIntOf(m.facts), 0n);
  const pointsOfMonth = (pctOfCapScaled: bigint, capScaled: bigint): string =>
    formatPercentHuman(((pctOfCapScaled * capScaled) / 100_000_000n).toString());

  const hintText = () => {
    const h = hint();
    if (h === undefined) return null;
    const win = h.windowKey !== undefined
      ? `в окне «${WINDOW_LABEL_RU[h.windowKey] ?? h.windowKey}»` : "";
    switch (h.kind) {
      case "no_data":
        return <>Сохранённого наблюдения провайдера нет. Ниже — только расчёт ModelTally по сохранённым фактам; остаток не показываем.</>;
      case "stale":
        return <>Наблюдение провайдера устарело: сброс уже прошёл. Живого остатка нет — цифры относятся к моменту наблюдения.</>;
      case "observation_old":
        return <>Наблюдение провайдера не обновлялось{h.observedAtMs !== undefined ? <>: {formatAgeAgo(h.observedAtMs, nowMs())}</> : null} — совет не даю. Запусти <code>modeltally reconcile</code> для свежих данных.</>;
      case "partial":
        return <>Часть окон неизвестна — совет не даю. Смотрите плитки окон и состав квоты ниже.</>;
      case "reset_soon":
        return <>Сброс окна {win} скоро{h.resetsAtMs !== undefined ? <> ({formatCountdown(h.resetsAtMs, nowMs())})</> : null} — проще подождать.</>;
      case "tight":
        return <>Запас на исходе: {win} осталось не более {h.remainingUpperBoundPercent !== undefined ? formatPercentHuman(h.remainingUpperBoundPercent.value) : "неизвестно"}{h.resetsAtMs !== undefined ? <> до сброса</> : null}. Экономьте платную квоту; это верхняя граница по наблюдению, а не живой остаток.</>;
      case "ok":
        return <>По наблюдению{h.observedAtMs !== undefined ? <> от {formatTimeShort(h.observedAtMs)}</> : null} запас {win} — не более {h.remainingUpperBoundPercent !== undefined ? formatPercentHuman(h.remainingUpperBoundPercent.value) : "неизвестно"}.</>;
      default:
        return null;
    }
  };

  return (
    <>
      <Show when={data() !== undefined} fallback={<EnvelopeMessages env={props.env} />}>
        <p class="ov-header">
          <strong>
            {data()?.planProvider !== undefined
              ? `${providerLabelRu(data()?.planProvider as string)}${data()?.planTier !== undefined ? ` · ${tierLabelRu(data()?.planTier as string)}` : ""}`
              : "ModelTally"}
          </strong>
          {" · "}
          {observedMs() !== undefined
            ? <>Данные на {formatTimeShort(observedMs() as number)} ({formatAgeAgo(observedMs() as number, nowMs())})</>
            : "Сохранённые данные"}
          {" · "}
          <span class="badge">{completenessWord(completeness())}</span>
          {data()?.windows.freshness === "stale"
            ? <span class="badge badge-danger">устарело</span>
            : data()?.windows.freshness === "may_be_stale"
              ? <span class="badge">может быть устарело</span>
              : hint()?.kind === "stale" ? <span class="badge">устарело</span> : null}
        </p>
        <Show when={hintText() !== null}>
          <p class="ov-hint" role="status">{hintText()}</p>
        </Show>

        <section aria-label="Окна квоты">
          <h2 class="sr-only">Окна квоты</h2>
          <Show when={sortedWindows().length > 0} fallback={
            <div class="state-box">
              <p>Нет сохранённого наблюдения провайдера.</p>
              <p>Остаток не показываем: ниже может быть только расчёт ModelTally по сохранённым фактам.</p>
            </div>
          }>
            <div class="ov-tiles">
              {sortedWindows().map((w) => (
                <article class="ov-tile">
                  <h3>{WINDOW_LABEL_RU[w.windowKey] ?? w.windowKey}</h3>
                  <Show when={w.resetPassed === true} fallback={
                    <Show when={w.remainingUpperBoundPercent !== undefined} fallback={
                      <p class="ov-tile-big">остаток неизвестен</p>
                    }>
                      <p class="ov-tile-big">
                        Осталось не более {formatPercentHuman(w.remainingUpperBoundPercent?.value ?? "")}
                      </p>
                    </Show>
                  }>
                    <p class="ov-tile-big">
                      Израсходовано {w.usedPercent !== undefined ? formatPercentHuman(w.usedPercent.value) : "неизвестно"}
                    </p>
                    <p><span class="badge">устарело · сброс прошёл</span></p>
                  </Show>
                  <p class="ov-tile-sub">
                    {w.usedPercent !== undefined && w.resetPassed !== true
                      ? <>израсходовано {formatPercentHuman(w.usedPercent.value)}{" · "}</>
                      : null}
                    {w.resetsAtMs !== undefined
                      ? (w.resetPassed === true
                        ? <>сброс был в {formatTimeShort(w.resetsAtMs)}</>
                        : <>сброс в {formatTimeShort(w.resetsAtMs)} ({formatCountdown(w.resetsAtMs, nowMs())})</>)
                      : "время сброса неизвестно"}
                  </p>
                  <p class="ov-tile-note">
                    Наблюдение провайдера · {formatTimeShort(w.observedAtMs)}
                    {" · "}
                    <a href={buildHash(["status"], { section: "observations" })}>источник</a>
                  </p>
                </article>
              ))}
            </div>
          </Show>
        </section>

        <section aria-label="Из чего состоит окно">
          <h2>Кто съел квоту в окне</h2>
          <Show when={barData() !== undefined} fallback={
            <p class="ov-card-note">Состав окна неизвестен: нет сохранённых данных для расчёта.</p>
          }>
            <figure class="ov-figure">
              <div
                class="ov-track"
                role="img"
                aria-label={(barData()?.segments ?? []).map((s) =>
                  s.kind === "model" ? `${s.model}: ${formatPercentHuman(s.shareOfCapPercent.value)} потолка окна`
                  : s.kind === "unknown" ? `неизвестно: ${formatPercentHuman(s.shareOfCapPercent.value)}`
                  : `осталось: ${formatPercentHuman(s.shareOfCapPercent.value)}`).join("; ")}
              >
                {(barData()?.segments ?? []).map((s, i) => (
                  <span
                    class={s.kind === "model" ? "ov-seg" : s.kind === "unknown" ? "ov-seg ov-seg-unknown" : "ov-seg ov-seg-remainder"}
                    style={s.kind === "model"
                      ? { width: `${scaledPercentToWidth(s.shareOfCapPercent.value)}%`, background: BAR_COLORS[i % BAR_COLORS.length] }
                      : { width: `${scaledPercentToWidth(s.shareOfCapPercent.value)}%` }}
                  />
                ))}
              </div>
              <figcaption>
                {`Потолок окна «${WINDOW_LABEL_RU[barData()?.windowKey ?? ""] ?? barData()?.windowKey}» — ${formatPercentHuman(barData()?.capPercent.value ?? "")} месяца; `}
                {barData()?.observedUsedPercent !== undefined
                  ? `израсходовано ${pointsOfMonth(bigIntOf(barData()?.observedUsedPercent?.value), bigIntOf(barData()?.capPercent?.value))} из ${formatPercentHuman(barData()?.capPercent.value ?? "")} пунктов`
                  : barData()?.computedUsedPercentOfCap !== undefined
                    ? `расчёт ModelTally: израсходовано ${pointsOfMonth(bigIntOf(barData()?.computedUsedPercentOfCap?.value), bigIntOf(barData()?.capPercent?.value))} из ${formatPercentHuman(barData()?.capPercent.value ?? "")} пунктов`
                    : "расчёт ModelTally"}
              </figcaption>
              <ul class="ov-legend ov-legend-wide">
                {(barData()?.segments ?? []).map((s, i) => (
                  <li>
                    <span
                      class={s.kind === "model" ? "ov-swatch" : s.kind === "unknown" ? "ov-swatch ov-seg-unknown" : "ov-swatch ov-seg-remainder"}
                      style={s.kind === "model" ? { background: BAR_COLORS[i % BAR_COLORS.length] } : undefined}
                      aria-hidden="true"
                    />
                    <Show when={s.kind === "model"} fallback={
                      <span>{s.kind === "unknown"
                        ? "Неизвестно"
                        : barData()?.observedUsedPercent !== undefined
                          ? "Осталось"
                          : "Не более (расчёт ModelTally)"}</span>
                    }>
                      <a href={s.kind === "model" ? buildHash(["spend"], { provider: s.provider, model: s.model }) : "#/spend"}>
                        {s.kind === "model" ? s.model : ""}
                      </a>
                    </Show>
                    {" · "}
                    {formatPercentHuman(s.shareOfCapPercent.value)}
                    {s.kind === "model"
                      ? <>{" · "}{s.amount !== undefined
                        ? <>
                            <span title={s.amount.value}>{formatMoneyHuman(s.amount.value)}</span>
                            {s.amountIncludesEstimates === true
                              ? <span title="Сумма по тем же фактам, что и доля; включает ретроактивные оценки">{" (оценка)"}</span>
                              : null}
                          </>
                        : "сумма неизвестна"}
                        {" · "}{s.kind === "model" ? `${formatCountHuman(s.facts)} ${pluralRu(Number(bigIntOf(s.facts)), ["запрос", "запроса", "запросов"])}` : ""}</>
                      : null}
                  </li>
                ))}
              </ul>
              <Show when={barData()?.incomplete === true}>
                <p class="ov-card-note">Часть расходов не оценена — итог неполный (серая штриховка «Неизвестно»).</p>
              </Show>
              <table class="sr-only">
                <caption>Состав окна по моделям</caption>
                <thead><tr><th scope="col">Сегмент</th><th scope="col">Доля потолка окна</th></tr></thead>
                <tbody>
                  {(barData()?.segments ?? []).map((s) => (
                    <tr>
                      <td>{s.kind === "model" ? s.model : s.kind === "unknown" ? "Неизвестно"
                        : barData()?.observedUsedPercent !== undefined ? "Осталось"
                          : "Не более (расчёт ModelTally)"}</td>
                      <td>{formatPercentHuman(s.shareOfCapPercent.value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </figure>
          </Show>
        </section>

        <section aria-label="Модели">
          <h2>Модели по доле квоты</h2>
          <p class="ov-card-note">
            Квота одна на все модели; лимит модели — курс пересчёта доллара в проценты квоты, поэтому доли складываются в один потолок.
            Доли ниже — по всем сохранённым фактам до момента чтения.
          </p>
          <Show when={models().length > 0} fallback={
            <div class="state-box"><p>Пока нет оценённых расходов.</p></div>
          }>
            <div class="ov-cards">
              {paidCards().map((m) => <OverviewModelCard card={m} />)}
            </div>
            <Show when={freeCards().length > 0}>
              <p class="ov-free-row">
                {`Бесплатные · 0% квоты · ${formatCountHuman(freeFacts().toString())} ${pluralRu(Number(freeFacts()), ["запрос", "запроса", "запросов"])}`}
              </p>
            </Show>
          </Show>
        </section>

        <nav aria-label="Подробнее" class="ov-footer-links">
          <ul>
            <li><a href={buildHash(["spend"])}>Расходы по фактам</a></li>
            <li><a href={buildHash(["models"])}>Все модели и цены</a></li>
            <li><a href={buildHash(["plan"])}>Как считается</a></li>
            <li><a href={buildHash(["status"])}>Проверить данные</a></li>
          </ul>
        </nav>

        <details class="ov-details">
          <summary>Сверка с наблюдением провайдера</summary>
          <Show when={data()?.reconciliation.data !== undefined} fallback={
            <p>Сравнение с наблюдением недоступно.</p>
          }>
            <Show when={(data()?.reconciliation.data ?? []).length > 0} fallback={
              <p>Сравнение с наблюдением недоступно.</p>
            }>
              <table>
                <caption>Расчёт ModelTally против сообщения провайдера (предварительно, без вердикта)</caption>
                <thead>
                  <tr>
                    <th scope="col">Окно</th>
                    <th scope="col">Статус</th>
                    <th scope="col">Расчёт</th>
                    <th scope="col">Сообщение провайдера</th>
                    <th scope="col">Разница</th>
                  </tr>
                </thead>
                <tbody>
                  {(data()?.reconciliation.data ?? []).map((r) => (
                    <tr>
                      <td>{WINDOW_LABEL_RU[r.windowKey] ?? r.windowKey}</td>
                      <td>{RECON_STATUS_RU[r.status] ?? r.status}</td>
                      <td>{r.computed !== undefined ? formatPercentHuman(r.computed.value) : "неизвестно"}</td>
                      <td>{r.reported !== undefined ? formatPercentHuman(r.reported.value) : "неизвестно"}</td>
                      <td>{r.delta !== undefined
                        ? `${formatPercentHuman((r.delta as PercentDelta).value).replace(/%$/, "")} п.п.`
                        : "неизвестно"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Show>
          </Show>
        </details>
      </Show>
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
              <p>Известная часть: <ExactAmount amount={fact()?.knownSubtotal} /> (частичный факт; это не итог)</p>
            </Show>
            <Show when={(fact()?.unknownDimensions ?? []).length > 0}>
              <p>Неизвестные измерения: {(fact()?.unknownDimensions ?? []).join(", ")}</p>
            </Show>
            <table>
              <caption>Оценённые строки</caption>
              <thead>
                <tr>
                  <th scope="col">Вид</th>
                  <th scope="col">Единица</th>
                  <th scope="col">Количество</th>
                  <th scope="col">Цена</th>
                  <th scope="col">Сумма</th>
                </tr>
              </thead>
              <tbody>
                {(fact()?.lines ?? []).map((l) => (
                  <tr>
                    <td>{l.kind}</td>
                    <td>{l.quantityUnit}</td>
                    <td>{formatCountHuman(l.count)}</td>
                    <td>{l.rate !== undefined
                      ? <span title={l.rate.value}>{formatUsdMicrosHuman(l.rate.value)}{` за ${l.rate.perUnit === "tokens" ? "1M токенов" : l.rate.perUnit}`}</span>
                      : "неизвестно"}</td>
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
      <div class="presets" role="group" aria-label="Быстрый период">
        <button type="button" onClick={() => {
          const now = Date.now();
          setFrom(isoToWallInput(new Date(now - 5 * 3_600_000).toISOString()));
          setTo(isoToWallInput(new Date(now).toISOString()));
        }}>5 часов</button>
        <button type="button" onClick={() => {
          const now = Date.now();
          setFrom(isoToWallInput(new Date(now - 7 * 86_400_000).toISOString()));
          setTo(isoToWallInput(new Date(now).toISOString()));
        }}>Неделя</button>
        <button type="button" onClick={() => {
          const now = Date.now();
          setFrom(isoToWallInput(new Date(now - 30 * 86_400_000).toISOString()));
          setTo(isoToWallInput(new Date(now).toISOString()));
        }}>Месяц</button>
      </div>
      <label for="spend-from">С (время сообщения, локально)
        <input id="spend-from" type="datetime-local" step="0.001" value={from()} onInput={(ev) => setFrom((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-to">По (время сообщения, локально)
        <input id="spend-to" type="datetime-local" step="0.001" value={to()} onInput={(ev) => setTo((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-provider">Провайдер
        <input id="spend-provider" type="text" value={provider()} onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-model">Модель
        <input id="spend-model" type="text" value={model()} onInput={(ev) => setModel((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-device">Устройство
        <input id="spend-device" type="text" value={device()} onInput={(ev) => setDevice((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-basis">Основа цены
        <select id="spend-basis" value={basis()} onChange={(ev) => setBasis((ev.target as HTMLSelectElement).value)}>
          <option value="">Любая</option>
          <option value="at_time">at_time</option>
          <option value="retroactive_estimate">retroactive_estimate</option>
          <option value="fallback_assumption">fallback_assumption</option>
          <option value="no_usage">no_usage</option>
        </select>
      </label>
      <button type="submit">Применить фильтры</button>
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
                        <details>
                          <summary>Показать происхождение</summary>
                          <ProvenanceSummary provenance={g.provenance} />
                          <FactLinks factIds={g.provenance.factIds} />
                        </details>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Show>
            <Show when={(list()?.data?.models ?? []).length > 0}>
              <table>
                <caption>Расходы по моделям</caption>
                <thead>
                  <tr>
                    <th scope="col">Провайдер</th>
                    <th scope="col">Модель</th>
                    <th scope="col">Сумма (полные факты на момент цены)</th>
                    <th scope="col">Доля квоты (все отобранные факты)</th>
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
  // Re-read the sidecar on every route change, on demand and when the
  // tab becomes visible again. The server is the only reader; nothing
  // here leaves loopback or touches the internet.
  const [refreshTick, setRefreshTick] = createSignal(0);
  let lastPath: string | undefined;
  createEffect(() => {
    const route = props.route;
    refreshTick();
    const path = apiPathForRoute(route);
    // Only a route change blanks the view; a refresh keeps the last
    // known envelope until the new read from the sidecar arrives.
    if (path !== lastPath) {
      lastPath = path;
      setState({ kind: "loading" });
    }
    let cancelled = false;
    fetch(path, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    })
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
  createEffect(() => {
    // Automatic re-read while the page is visible: the local sidecar is
    // the only source, so this is a loopback read, never the internet.
    const bump = () => {
      if (shouldRefreshOnTick(document.visibilityState)) setRefreshTick((n) => n + 1);
    };
    const timer = setInterval(bump, AUTO_REFRESH_MS);
    window.addEventListener("focus", bump);
    document.addEventListener("visibilitychange", bump);
    onCleanup(() => {
      clearInterval(timer);
      window.removeEventListener("focus", bump);
      document.removeEventListener("visibilitychange", bump);
    });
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
      return <OverviewView env={rawEnv as ViewEnvelope<OverviewData>} />;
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
    <>
      <p class="refresh-row">
        <button type="button" onClick={() => setRefreshTick((n) => n + 1)}>
          Обновить из базы
        </button>
      </p>
      <Switch fallback={
        <p role="status">{state().kind === "loading" ? "Loading…" : "The data could not be loaded."}</p>
      }>
        <Match when={envelope()} keyed>
          {(env) => renderEnvelope(env)}
        </Match>
      </Switch>
    </>
  );
}

function App() {
  const [hash, setHash] = createSignal(window.location.hash);
  const onHash = () => setHash(window.location.hash);
  window.addEventListener("hashchange", onHash);
  onCleanup(() => window.removeEventListener("hashchange", onHash));

  const parsed = createMemo(() => parseHash(hash()));
  let headingEl: HTMLElement | undefined;
  let firstRoute = true;
  createEffect(() => {
    // Route changes move focus to the heading (Back/Forward included).
    void parsed();
    if (firstRoute) { firstRoute = false; return; }
    headingEl?.focus({ preventScroll: true });
  });

  const routeName = () => {
    const p = parsed();
    return p.kind === "route" ? navNameFor(p.route.name) : undefined;
  };

  const title = () => {
    const p = parsed();
    if (p.kind === "route") return TITLES[p.route.name];
    if (p.kind === "not_found") return "Страница не найдена";
    return "Недействительная ссылка";
  };

  return (
    <div class="layout">
      <nav class="primary" aria-label="Основная">
        <ul>
          {NAV.map((item) => (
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
        <details class="ov-audit-nav">
          <summary>Аудит</summary>
          <ul>
            {AUDIT_NAV.map((item) => (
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
        </details>
      </nav>
      <main tabindex={-1}>
        <header>
          <h1 ref={(el: HTMLElement) => { headingEl = el; }} tabindex={-1}>{title()}</h1>
        </header>
        <Show when={parsed().kind === "route"} fallback={
          <Show when={parsed().kind === "not_found"} fallback={
            <section class="state-box" aria-label="Invalid link">
              <h2>Недействительная ссылка</h2>
              <p>Эта ссылка или фильтры указаны неверно. Вернитесь назад или выберите вид в навигации.</p>
              <p><a href={buildHash(["quota"])}>Перейти к квоте</a></p>
            </section>
          }>
            <section class="state-box" aria-label="Page not found">
              <h2>Страница не найдена</h2>
              <p>Такой страницы нет.</p>
              <p><a href={buildHash(["quota"])}>Перейти к квоте</a></p>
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
