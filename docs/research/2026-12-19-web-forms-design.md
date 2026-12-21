# ModelTally user forms: design and task statement

> **Status on 2026-12-21.** Implemented (foundation through F6 and the
> hardening pass, slices 1–6 of §5.1) on `feat/forms-v1`; this document
> remains the normative contract. Current status and queue:
> [audit-improvements-log.md](audit-improvements-log.md).

Scope: the user-facing forms ModelTally needs beyond the composer pill, what
data each form may actually show today, and the DTO contract every surface
must obey. The composer pill and its advisory hint stay as they are; this
document designs the screens around them.

Constraints carried from the owner's instructions and the project rules:

- The v1 GUI is read-only. Rule approval, snapshot trust, plan changes,
  import, export, backup and deletion are explicit CLI operations by the
  authorized operator on the server that owns the sidecar.
- No raw texts or secrets anywhere in a form: no prompts, session titles,
  filesystem paths, API keys, tokens, cookies, source URL query strings, HMAC
  secrets or provider payload bodies.
- Host-allowed is primary: OpenCode's own restrictions come first and
  ModelTally never duplicates or overrides them.
- One current storage layout. No migration UI, no legacy-layout support, no
  "upgrade database" button.

---

## 1. Ground truth: what data exists today

This is the inventory of existing inputs. The server projects these into
DTOs (§4); a column's presence does not make it safe to expose or prove that
it is populated. The application, its read API and its form projections
below are new work.

### 1.1 Sidecar tables (current layout, `SIDECAR_LAYOUT = "current"`)

From `src/adapters/sidecar/sidecar.ts`:

| Table | Server-side inputs to projections | Honesty notes |
|---|---|---|
| `meta` | specific keys: layout, `device_id`, snapshot archive markers | No generic key/value endpoint; never read the HMAC secret for a form. |
| `ingest_state` | device, cursor rowid, watermark, last full resync, updated_at; derived flags from identity/change JSON | Internal cursor and state, not an ingest run log. No raw JSON or source identity strings. |
| `src_session` | device/session keys for joins and fork guards | No session row, title or directory is exposed. |
| `src_message_revision` | revision id, device, message/session join keys, type, seq, times, provider/model/variant, stored cost text, revoked_at | `raw_data` can contain message content and stays server-side. `stored_cost_text` comes from OpenCode's stored cost, not a balance or invoice; show only if parsed and labelled. |
| `revision_norm` | norm version, status | Generation stamp, not a layout version. |
| `token_count` | kind, unit, count | Keep exact units, including non-token units; never combine unlike units. |
| `price_snapshot` | id, source kind (`go`/`zen`/`modelsdev`), fetched_at, last_seen_at, content hash | Normalized snapshot, no body column; the observer may separately retain payload bytes. Archive markers live in `meta` and are not exported. |
| `price_rate` | provider, model, kind, unit, USD micros per million of that unit, tier min context | Exact integer; never a float or a per-token label for a non-token rate. |
| `model_alias` | provider, owner model, alias, canonical model | Alias may be ambiguous; keep the ambiguity visible. |
| `go_monthly_usage` | provider, model, plan tier, USD micros | A denominator for quota share, not spend. |
| `peak_multiplier` | `factor_scaled` (integer scale 10 000, ≥ 0; 10 000 = ×1), UTC days/windows, rule kind (`time`/`date`), `date_from` | An explicit ×0 is a published free rule and is preserved. Only a positive factor that rounds to 0 scaled units is rejected as unrepresentable. ×0 is not the absence of a rule. |
| `model_privacy` | training, zdr, limited_regions (nullable) | NULL is unknown, never permission. |
| `plan`, `plan_version` | provider, tier, version, monthly price (string micros), effective from/to, windows JSON, denominators JSON, kind (`subscription`/`free_period`) | Episodes are intervals; gaps are unattributed. |
| `msg_cost` | exact scaled USD (string), lines JSON, pricing basis, snapshot id, plan version id, priced_at, accepted_at, fact id, idempotency key, supersedes, correction op | Immutable facts. `lines_json` may mark partial completeness with unknown dimensions. |
| `pricing_attempt` | revision, generations, snapshot, basis, reason, attempted_at, attempt id, supersedes | One immutable row per attempt. |
| `residual_observation`, `residual_window` | account scope, kind, observed_at, window key, percent scaled, resets_at, status | Provider-observed percents; `payload_json` is raw provider audit and is not shown. |
| `decision_journal` | shown_at, provider/model/variant, task class, device (nullable), recommendation JSON snapshot | Historical tool observation, not current eligibility; no free-text reaction or reason in a form. |
| `model_outcome` | recorded_at, provider/model/variant, task class, verdict, source (`manual`/`automatic`), signal, reason | `reason` is free text and is redacted on export; forms show counts, not text. |
| `src_user_message` | text hash (HMAC), word count, char length, rework marker, stop-continuation | This table holds derived features, not text; no row-level features or hashes in v1 forms. |
| `payload_blob` | content hash, byte size, media type, redacted flag, retention expiry | Blob bytes are not a form surface. |
| `observation` | kind, source kind, projected scope/provenance, observed/accepted and request times, HTTP status, status, completeness | Status is `success`/`failed`/`partial`/`unavailable`. No URL or JSON passthrough. |
| `interpretation` | interpreter, interpreted_at, inventory/prices/attributes status, result JSON (allowlisted) | Several interpretations per observation are legitimate. |
| `rule_assertion` | category, scope JSON, value JSON, effective from/to, recorded/accepted, corrects/supersedes, rule format, interpreter stamp, evidence JSON, status | Immutable rows; approval creates a new active row that supersedes the imported one. |
| `boundary_evidence` | category, scope, observed before/after, claimed/estimated effective, method, evidence JSON, recorded_at | Interval evidence; one user-facing date plus a provenance label. |
| `launch` | nullable device, run id, anchor, source, launched_at, refresh status, heartbeat, closed_at, projected provenance | Launch authority belongs to the client part. Coverage is a derived judgment, not a stored boolean. |

### 1.2 Quota indicator (pill wire contract)

`packages/pill/src/contract.ts` (`QuotaIndicatorState` v1):

- `source`: `gate` or `host-limits`; `mode`: `warn`/`block`/`observe`/`off`;
  `decision`: `allow`/`warn`/`block`; `action`: adds `observe`; `reason` is a
  short token; optional `inert`; `partialBlind`; `windows[]` with
  `state` (`usable`/`fresh_no_reset`/`blind`/`absent`), `remainingBoundScaled`
  (percent scaled by 1e6 as a string, at most 100_000_000), `resetsAtMs`;
  `tightestWindow`; thresholds; `observedAtMs`; `staleAgeMs`; `ttlMs`;
  `hardStaleMs`; `publishedAtMs`.

The pill's `getIndicator` RPC is cache-first but may resolve credentials and
start a bounded provider recovery fetch. It is not a passive read API.
`host-limits` is a display-only approximation for the host's workspace
account, which can differ from the gate's account. Its `observedAtMs` is
the answer time supplied by the adapter, not provider observation time.
The synthetic `allow`/`observe` fields are not a gate judgment. It never
merges with gate state and keeps `source: "host-limits"` and
`host_limits_unjudged` end to end.

`remainingBoundScaled` is an upper bound on what remains (`100% − floored
percent`), not an exact remainder. Thresholds (`warnRemainingPercent`,
`blockRemainingPercent`) are small configuration numbers on the wire; a DTO
projection renders them as `Percent` strings like every other percentage.
This contract describes the existing pill. The standalone v1 forms consume
neither `QuotaIndicatorState` nor `host-limits`; a future forms adapter may
project them only from a passive, same-server input.

### 1.3 Recommendations

`src/core/recommend.ts` produces groups per `(provider, model, variant,
taskClass)` with successes, failures, total, outcomes seen, decayed effective
strings, a scaled success rate, `status: advise | shadow`, manual/automatic
source counts, an optional `noPositiveEvidence` flag, and an untagged-failure
aggregate. `src/core/privacy.ts` wraps groups with privacy classification
(`ZDR+`, `ZDR-`, `TRN`, `UNK`; `ZDR<n>` is reserved, with no retention-days
attribute today; missing attributes are listed,
training true yields `TRN` even without a retention value, other unknown
axes yield `UNK`), the
applied level (advise/shadow/deny), the policy source, the
snapshot used, `limitedRegions`, and `hostAllowed` when a host catalog was
supplied. Models outside the host catalog move to `deniedGroups` with
`status: "denied"` and `hostRestriction: "not_in_host_catalog"`. This is a
ranking over outcomes stored in this sidecar, not a model catalog.
`total` is the ranked sample (after selection and cap), distinct from
`outcomesSeen`; untagged automatic failures remain visible under a
task-class filter, except in manual-only mode. The agent tool is not a forms
feed; the forms reuse `computeHostRecommendations` on read-only inputs.

### 1.4 Tariff report

`src/core/tariff-report.ts` composes boundary resolution, projection
selection and **one** user-facing date with a short provenance label
(`official`, `event`, `launch`, `estimate`) when the boundary resolves. The
projection uses the requested `accepted` (default) or `recorded` clock.
An unresolved boundary has no date; a date-only claim can leave
applicability unknown for a supplied call time. Evidence intervals stay
internal; keep date-only precision rather than fabricating midnight.

### 1.5 Retention, export, import

- Retention: payload max size, TTL and budget are configuration; blob
  metadata can survive unavailable bytes. Ingest evicts old raw revision
  JSON when `rawDataDays` is set and a current normalization exists.
  Observer bookkeeping keeps up to 256 committed attempt markers;
  this cap is not pricing-attempt or observation history retention.
- `src/core/export.ts` writes envelope v3: `schemaVersion`, `deviceId`,
  `cursor`, `exportedAtMs`, `payloadChecksum` and `payload`. Both v2
  (full-only facts) and v3 require the same `payloadChecksum` field and
  verification of the serialized header and payload. The CLI uses SHA-256;
  verification is not proof of sender or trust. Other versions are refused.
  Exchange-file compatibility is independent of the sidecar layout.
- `exportTables` omits revision raw data, titles, directories, payload
  bytes, user-message features and most `meta` keys; it projects selected
  JSON and reasons. It still carries structured references, plan/version
  terms and residual scopes. The export projection is not a GUI allowlist.
- `importTables` uses insert-or-ignore plus table-specific checks, without
  overwriting existing facts. It remaps snapshot, plan and revision
  references to matched local ids. Identical checked rows are no-ops;
  checked conflicts (e.g. differing `msg_cost` under the same key) abort
  the import. Rows outside those checks may be skipped by insert-or-ignore.
  Snapshot children targeting an existing snapshot are dropped rather than
  merged, even if identical; owned aliases still get conflict checks before
  the drop filter, and aliases missing the owner field are omitted. The CLI reports
  `imported` counts (including applicable `<table>_dropped_existing_snapshot`
  counts), `sourceDeviceId` and `cursor`; there is no general dedup or
  omission count and no saved report unless the operator captures it.
  Newly inserted snapshots are archived until
  `catalog trust --snapshot <id>`; an existing trusted match stays trusted.
  Imported active rules become `imported_unverified` unless the same
  assertion is already active locally. Carry the stored record and
  acceptance timestamps separately; where import preserves them, neither
  stamp is proof of when the file arrived on this installation.

### 1.6 What is *not* available

Go `/usage` observes account windows, not per-model provider usage; per-model
Go shares are computed locally. There are no equivalent quota denominators
for Zen/BYOK, no Zen/BYOK balance source, no task-class classifier, no
residual history before collection ran, no region-specific or task-class
privacy eligibility, no full plan/window rule DSL, and no pill burn-rate
history. Forms show the corresponding values as absent or unknown.

---

## 2. Where forms render

### 2.1 OpenCode 2.6.x GUI slots

The only owner-visible ModelTally GUI surface today is the composer pill and
its menu (`packages/pill/gui/init.js`, rendered with `renderMenu` +
`ui.text`/`ui.row`/`ui.col`/`ui.icon`/`ui.spacer` on the 2.6.4 SDK). That
menu is a short list of text rows with one severity icon: it has no inputs,
no navigation, no tables and no scrolling form. The `modeltally_status` tool
is a read-only JSON tool for the agent, not a user form. Neither can host the
forms below.

The pill stays the at-a-glance surface: remaining bounds, reset times, tone
and one advisory hint. The host SDK also documents
[panels, commands and settings pages](https://opencode.ai/docs/build/plugins/gui);
no ModelTally form is implemented in those slots. Hosting any of the forms
there is a separate design and compatibility check.

According to the [OpenCode 2.6.6 release notes](https://opencode.ai/changelog/v2.6.6),
experimental GUI plugins also work in OpenCode Web and with remote servers in
Desktop, isolated per server while the host server's plugins stay loaded.
A form instance binds to exactly one server and one sidecar: it shows that
installation's device fingerprint, with device filters only over records
already in that sidecar. A future host adapter must reset view state on
server switch, discard late responses from the previous server, and never
use browser-local loopback as a substitute for a remote server's sidecar.
This isolation rule does not add a remote adapter in v1.

### 2.2 Standalone web application (primary)

The forms are one local, read-only web application served by a ModelTally
process bound to `127.0.0.1` on a random or configured port. The operator
selects one sidecar and source at launch; the browser cannot pass paths or
select a different server. At startup the process makes one attempt to open
at most one existing sidecar with `create: false` and `readOnly: true`, and
one read-only open of the source database when a source is configured. Both
`create: false` opens never create a missing file or its parent directories;
a source schema check also uses a read-only open.
GET must not initialize a database, ingest, evict payloads, refresh quotas,
resolve credentials, call a CLI command or contact another server. Reuse
pure/read-side helpers, not the CLI's dispatch or plugin status/RPC handler.
Database files themselves are read-only (bytes and mtime unchanged, no
`.journal` and no new database file). One SQLite layer fact is accepted
honestly: a read-only open of an existing WAL database may create or leave
`-shm`/`-wal` recovery files; that is not a data write and is the only
directory change a read may cause.
Standalone v1 scope (confirmed in issue #39): there is no live or passive
quota indicator or `host-limits` input in standalone v1; F1 reads persisted
residual observations only for observed usage. A future adapter must not use
the recovery-capable RPC.

**Startup and diagnostic mode.**

- If the sidecar cannot be opened (missing, unreadable, unsupported layout,
  busy, or another open failure), the process still binds loopback and
  serves the shell and `GET /api/v1/status` in diagnostic mode. The sidecar
  status section is `unknown` with its safe `error.code`; routes and
  sections that depend on the sidecar return `unknown` with that same error
  (never an empty list or fake success). The shell and diagnostics do not
  echo paths. There is no automatic retry loop; a busy sidecar is reported
  as `sidecar_busy` and the operator restarts after closing the other
  user.
- If the source is missing or fails its schema gate, only the source status
  section is `unknown` with `source_missing` or `schema_gate_failed`;
  sidecar-backed sections stay readable. Source-dependent operations are
  marked unknown separately. A missing source is not created.
- A malformed or unreadable sidecar while the file exists likewise yields a
  diagnostic-mode error, not a partial database. Diagnostic mode is the v1
  behavior chosen for this design; it keeps F5's failure states reachable.

**Architecture (approved v1 direction in issue #39).**

- A new workspace package `packages/forms` owns the HTTP shell, the DTO
  contract/projections and the built static client. It is exposed as the
  CLI subcommand `modeltally forms serve --sidecar <path> --db <path>
  [--port <n>]` (ordinary CLI dispatch added to `src/cli/main.ts`), not as
  a plugin-hosted server or a separate daemon. `--db` is the OpenCode
  source database, never the sidecar; the sidecar path is always
  `--sidecar`. `--port` defaults to `0`: the OS assigns a free port on
  `127.0.0.1` and the process prints its origin URL. One process, one
  sidecar, one port; the server owns the port and there is no port file,
  auto-open or port probing loop.
- The server uses `node:http` with no new runtime dependency and no web
  framework. The contract module stays dependency-free TypeScript ESM like
  `packages/pill/src/contract.ts`. The browser client uses Solid + Vite,
  already carried by the repo for `packages/pill/gui`, builds into
  `packages/forms/dist` and is served by the same process from the same
  exact origin; no CDN, third-party inline script or remote asset. The
  browser receives only DTO JSON. The workspace wiring (root workspaces or
  explicit scripts) is settled before coding; root build/publication must
  include the built static client (e.g. `packages/forms/dist` in `files`),
  `npm run verify` must build the client and cover forms
  lint/typecheck/tests, and the client assets are resolved relative to the
  installed package (not the current working directory). A
  packaged-install smoke test starts the CLI and fetches the shell and one
  API route.
- Report assembly that currently lives inside CLI handlers (`report`/
  `reconcile`, `compare`, `recommend`, `tariff report`, and `export`/
  `import` envelope handling in `src/cli/main.ts`) is extracted into pure
  core/read modules before the server reuses it: selection and projection
  with no console formatting, file I/O, config writes, credential
  resolution or network calls. CLI handlers become thin adapters over the
  same functions. `packages/forms` never imports `src/cli/main.ts`.
- The forms server depends only on a narrow read boundary (a read-only
  sidecar facade/port exposing read methods only; it does not use CLI
  dispatch or write-capable helpers). Importing a module that happens to
  contain both read and write functions is not by itself a write path; the
  testable rule is that the forms package's reachable dependencies and the
  HTTP surface expose no write operation, no side-effecting RPC and no
  outbound call.

The v1 deployment assumes one trusted local OS user. A loopback socket
does not authenticate the browser or isolate users on a shared machine.
Serve page and API from one exact origin, validate the expected `Host` and
reject foreign origins, enable no CORS, disallow framing, and mark private
read responses `no-store`. No wildcard bind, reverse proxy, forwarding,
shared-machine or remote deployment is supported in v1. Filesystem paths
stay in the operator's launch configuration; forms use generic labels or
placeholders, including in diagnostics, notices and copied commands.

Standalone v1 scope (confirmed in issue #39): there is no host connection in
standalone v1, so host-allowed is reported as `unreported`; v1 adds no
`--host-models` flag. Only a future host adapter or a DTO test fixture may
supply a host catalog (§4.4, G6).

Alternative surfaces, ranked: (1) standalone web app; (2) terminal output
(`modeltally report` and friends) for machine-readable dumps, run explicitly
by the operator (report may fetch and persist usage); (3) the
pill menu for compact summaries. The forms are designed for (1).

### 2.3 Navigation model

One shell with left navigation and nine hash routes. The grammar is
`#` + one route from the list below + optional `?key=value[&key=value…]`.
The hash query is part of the client route, not the document URL's HTTP
query. An empty fragment opens `#/quota`; an unrecognized route shows
the standard not-found view.

```
#/quota                     F1 last observed windows, reconciliation, staleness
#/spend                     F1 history: by window/model/provider/basis
#/models                    F2 list
#/models/:provider/:model   F2 model card
#/plan                      F4 plan, episodes, windows, denominators, eras
#/rules                     F3 list
#/rules/:id                 F3 rule detail and approval panel
#/status                    F5 source, sidecar, identity, catalog, ingest,
                            observations, retention, launches, generations,
                            counts
#/transfer                  F6 export/import preview and reports
```

Split the path into segments before decoding, so a model id containing
`/` is encoded as one segment (`%2F`). Encode filter keys and values as UTF-8
form-query pairs (`URLSearchParams`: spaces as `+`, literal `+` as `%2B`).
Decode once; pass the validated field names and values to the separately
built API request, re-encoding each dynamic path segment and query value.
Use only the route-specific keys listed in the §4.6 selector table (e.g.
spend `from`/`to` message-time bounds and detail `section`/`id`; `asOf` for
the dated models/plan/rules/tariff projections; `stored`, `inEffect`,
`superseded`, `conflict`, `category`, `provider`, `model` for `#/rules`;
`section` and typed `id` for `#/status` and `#/transfer`). The server
validates selectors, bounds, identifiers, clocks and combinations
independently and remains the authority. Client and server share
one dependency-free rule module (`selector-rules.ts`) for value
shapes (timestamps, page cursors, spend bounds incl. the default
`to` = read time, tokens); the client's clock only approximates
that default for far-future bounds. Malformed encodings,
unknown/repeated keys and invalid values get a generic
invalid-filter state, and a view must not re-render filter fields
prefilled from values the server rejected. Never reflect raw hash
text into the DOM, links, messages or commands; render filters
from known controls or validated values only.

Open links directly and use the same route parser on initial load and
`hashchange`, including Back/Forward. User navigation or an applied filter
adds a history entry; history traversal restores the route and filters
without adding one. Discard responses for a previous route. Loading,
invalid selectors and missing entities are distinct from an empty list.

Show the installation and separate freshness/completeness badges. Offer
dated selectors only on dated projections: spend `from`/`to` filter fact
message time; models `asOf` cuts over catalog terms/privacy snapshots; plan
`asOf` resolves episodes/eras; rules `asOf` evaluates derived states; and a
fact detail's `asOf`+`clock` governs its tariff-report projection. Label
current-only sections (latest saved quota observation, host eligibility,
recommendations, per-device outcomes, transfer status) with their read time
separately. A retrospective event-time filter uses facts known at read
time; only a labelled tariff projection with a clock answers "what was
known then." Show period bounds and clocks on these views. Device
filters apply to device-scoped contributions only, never provider account
windows. Section/detail links use parameters inside the same hash, e.g.
`#/status?section=catalog&id=…`, `#/spend?section=fact&id=…`. Detail pages
have breadcrumbs.
No modal may be the only way to reach data; a modal is always escapable
with Escape and focus returns to its trigger.

---

## 3. Forms

Each form is described by: purpose, data and source, states, permissions,
where, navigation, accessibility. The DTO rules in §4 apply to all of them.

### F1. Quota and spend report

**Purpose.** Show quota at the time it was observed, and explain the cost
and coverage of recorded usage through a chosen date.

**Data and source.**

- Standalone v1 reads persisted `residual_observation` + `residual_window`
  (scope, used percent, reset, source status, observed time): show the latest
  `observed` record per scope at its stored timestamp. Estimates do not
  replace observations or feed quota reconciliation; F5 shows recorded
  kinds in the diagnostic timeline. Any
  remaining bound is for that observation. `residual_window.status` is a
  free-form source string (`ok` in current data); the DTO maps only a
  recognized safe code and treats missing/unknown text as unknown status,
  never coercing it into `success`/`partial`. There is no live quota, gate
  decision, strategy advice or host-limits fallback. These rows do not
  establish host workspace identity.
- Computed share and reconciliation: selected facts and their own Go
  snapshots plus denominators as resolved in F4. Exclude partial and
  `fallback_assumption` facts from share; expose missing contributors instead
  of treating them as zero. Compare like account/window scope only. Core's
  ±2 pp comparison is against the reported percent, not distance to the
  floor interval. A verdict requires independent proof of full account
  coverage and complete share inputs for the same account and window.
  Standalone v1 is always `provisional` without independent coverage
  evidence, with no verdict. If account/window linkage is unverified,
  show the separately scoped values and reason, without calculating drift.
  Without an observation, show only the computed side.
- Spend: reuse `listPricedFacts` selection (revision, fork, supersession
  and generation guards); do not sum raw `msg_cost` rows. Break down by
  interval, model, provider and pricing basis (`at_time`,
  `retroactive_estimate`, `fallback_assumption`, `no_usage`); keep estimates
  separate from at-time modelled costs. Neither is an invoice. Separate full,
  partial and unpriced coverage (`no_usage` is a recorded zero-usage basis,
  not missing data); show known subtotal and missing dimensions where
  applicable.
- Fact detail: select one priced or partial fact by opaque `factId`
  (`#/spend?section=fact&id=…`) or one unpriced record by its opaque
  revision id (`#/spend?section=revision&id=…`; an unpriced record has no
  `factId`). Show typed lines (kind, unit, count, rate, amount), pricing
  basis, full/partial/unpriced state, unknown dimensions, provenance, and
  the tariff-report section. The operator's audit command uses the
  validated revision id (`--revision`), not a fact id.
- Per-revision tariff context: show the DTO projection of `buildTariffReport`
  in the fact detail: boundary status, projection status and unknown reason,
  clock, `asOfMs`, selected basis and allowed fact id, plus one date and
  provenance label when the boundary resolves. Internal evidence intervals
  stay server-side. Give the CLI command as text for the operator's audit.

**Sections.** "Last observation" (windows, reset, age), "Reconcile" (computed
vs reported percent, with range and verdict only when supported),
"Spend" (period selector, basis split, full/partial split, unknown lines),
"Per model" (share contributors), "Coverage" (device fingerprints with
local/imported origin, complete or not; an incomplete sum is provisional).

**States.**

- *Empty*: valid sidecar with no facts → "No priced usage yet"; no stored
  residual → "No provider observation recorded". Live quota/host limits
  have no source. Show data-producing CLI commands (`ingest`, `price`,
  `sync`) as text.
- *Partial*: mark any block with usable facts and missing dimensions or
  windows `partial`; spend shows `known subtotal` and unknown dimensions.
- *Stale*: show observation age and passed resets; apply a source TTL only
  when known. History may still show the observed numbers at their time.
- *Error*: sidecar missing/unreadable or unsupported layout → distinct
  actionable diagnostics. The app does not fetch usage, so provider 401/403
  is only an audit notice if a stored source reports it.

**Permissions.** Read-only.

**Where.** Standalone web app (`#/quota`, `#/spend`). The pill keeps only the
compact version.

**Navigation.** From `#/quota` window rows to the matching residual
observation and to `#/status?section=catalog`; from spend rows to fact
details (provenance, lines, unknown dimensions); from model rows to the
model card.

**Accessibility.** Windows as a real table with a caption; remaining values
as text, with the bound's nature ("upper bound") in the accessible name;
status conveyed by text and icon, not color alone; reset times as absolute
UTC + local with the timezone named and an ISO timestamp in `title`.

### F2. Model card

**Purpose.** Inspect a model's dated catalog terms and plan coverage
alongside clearly marked current host status and recommendation evidence.

**Data and source.**

- Identity: provider and model; variant and task class select recommendation
  and outcome rows. `model_alias` may be ambiguous: expose an explicit
  ambiguous flag/list instead of silently choosing a canonical model, and
  don't change the host model id on the basis of an alias.
- Rates: `price_rate` for the eligible source-specific snapshot in effect
  at the as-of date, with provenance (`source_kind`, `fetched_at`,
  `last_seen_at`), tier
  ladder (`tier_min_context`), exact units, and multipliers from
  `peak_multiplier` (time rules with UTC days/windows and date rules with
  `date_from`, separately; `factor_scaled` is an integer at scale 10 000,
  where 10 000 = ×1 and explicit 0 = free).
- Era: free / paid / unknown at the as-of date from the snapshot in effect
  (nonempty resolved all-zero rate card = free, any positive rate = paid;
  a missing/unresolvable rate card is unknown). Select the source snapshot
  before looking up the model; a removal is not a reason to reuse an older
  snapshot containing it. These are catalog terms; they are separate from
  subscription promos and the host composer's live free/paid flag. Fetch
  times locate the observed snapshot eras, not the exact switch instant.
- Privacy: reuse `privacyAttributesConsensus` and its classifier; for a
  dated card, select the eligible snapshot in effect per source before
  passing the set to consensus (the core's current view ranks by
  `last_seen_at`, not an as-of cutoff). Show group, missing attributes,
  limited-region flag, provenance, the applied level (`advise`/`shadow`/
  `deny`) and its policy source (demotion reasons live only on the
current recommendation, never in this dated section). Any applied level
  uses today's policy, labelled as such; built-in `UNK` is `deny`, though
  owner policy may differ. Explicit and default owner layers both
  surface as `policySource: "owner"`; a `most_numerous` inference is
  not an owner declaration for the model and surfaces as `"unknown"`.
  Missing attributes never imply permission.
- Host-allowed: true / false (`not_in_host_catalog`) / unreported. Show
  it first, independently of price or outcome rows, only from the same
  server's actual host catalog for the applicable context. Standalone v1
  has no host catalog input and reports unreported; a future adapter must
  not apply today's host data to a historical state.
- Recommendation: the current core status (`advise`, `shadow`, `denied`),
  success rate, sample counts, manual/automatic split, untagged failures and
  `noPositiveEvidence`. This current-only block uses the read time, not the
  historical `asOf` date. If host eligibility is unreported, show the ranking
  as evidence, without actionable advice.
- Outcomes: counts only; never the free-text reason. Per-device counts
  appear only in an expandable detail, labelled by installation fingerprint
  and attributed through the row's device/origin.
- Spend for this model: full/partial facts with basis split.
- Plan coverage: point to F4 for the provider's recorded episode and any
  applicable denominator; a missing denominator does not prove exclusion.

**States.** *Empty*: no applicable snapshot → price unknown and privacy
`UNK` with `no_snapshot` when that is the classifier's reason; no ranked
sample → "No outcomes", without a zero success rate. Host status remains
independent. *Partial*: a snapshot omits the model, attributes are missing,
or an alias is ambiguous; mark affected fields, preserving independent
data. *Stale*: mark the current catalog's age (`last_seen_at`, falling back
to `fetched_at`) against its freshness policy. A historical snapshot is
labelled with its date; its age today alone does not make the era unknown.
*Error*: unreadable sidecar or invalid snapshot data.

**Permissions.** Read-only.

**Where.** Standalone web app; deep link from F1 and F3.

**Navigation.** `#/models/:provider/:model?asOf=…`; links to snapshot detail
in `#/status`, to rules scoped to this model, and to the matching recommend
group.

**Accessibility.** Rate ladder as a table with kind/unit/tier columns;
privacy group as words plus a symbol; host status as text; no tooltip-only
meaning; long model ids wrap rather than truncate.

### F3. Rules and approval

**Purpose.** Make dated tariff rules inspectable and their approval
explicit, without letting the GUI write.

**Data and source.** `rule_assertion` (category, typed scope/value,
effective interval, recorded/accepted, `corrects`/`supersedes`, rule format,
interpreter stamp, evidence references, stored `status` text). SQLite stores
`status` as free text: expose `storedStatus` only for recognized
`active`/`imported_unverified`, otherwise a safe `unknown`/`unsupported`
label without echoing the raw string. Compute independent tri-state derived
fields (`superseded`, `inEffect`, `conflict`) at the selected `asOf` and
display clock; derive outside-interval from the validated effective bounds
rather than storing a parallel flag. For supported
`modeltally.tariff-rule.v1`, project typed scope `{providerId?, modelId?,
sourceKind?}` and value `{factorScaled?, when?, rateOverrides?}` with typed
predicate and `TokenKind`/`TokenUnit` (explicit ×0 is a valid free rule; at
least a factor or non-empty overrides). Unknown formats show safe metadata
and an `unknown` value, never raw JSON. Use `boundary_evidence` and the
tariff report label for an affected revision; do not show internal interval
evidence verbatim. Equal-authority conflicting values make the resolved
value `unknown`. A replacement must be active, accepted by `asOf` and
effective then; omitted bounds are open. Where scope or a predicate
makes supersession depend on pricing context, show `unknown`.

**Sections.** Filterable list; rule detail rendered as labelled fields
(scope as a definition list, value as typed rows); supersession/correction
chain; evidence references (ids and kinds, not raw payloads); approval panel.

**Approval panel.** Shows the validated rule id and explicit command, e.g.
`modeltally tariff approve --rule <ULID> --sidecar <path> --db <path>`.
`--dry-run` is supported; optional `--as-of <ISO>` sets the acceptance
time, not the rule's effective date or the view's filter. With no override,
the CLI uses now. The form offers this template only when the rule id is
valid, `storedStatus` is `imported_unverified`, the supported rule format
validates, and no active assertion has `supersedes = target.id`. The CLI
rechecks the stored status and existing active approval and appends a new
active assertion. (The current CLI itself accepts any valid JSON and does
not require the form's supported-format check or block on derived
`conflict`/historical non-effect; refusing those in the form is an
intentional stricter form rule.) The GUI has no Run button.

**States.** *Empty*: no rules. *Partial*: unknown predicate, conflicting
rules, missing evidence → labelled. *Stale*: flag stale evidence sources
using their own freshness policy; supersession and effective dates are
separate, and an older evidence timestamp alone does not invalidate a rule.
*Error*: malformed supported rule data → invalid and no approval command;
an unsupported format yields only safe metadata and an unknown value.

**Permissions.** Read; approval is a separate server command.

**Where.** Standalone web app. The pill cannot show it.

**Navigation.** `#/rules?stored=imported_unverified`, `#/rules/:id`; link to
the affected model card and to a fact's tariff report when a revision is known
(`#/spend?section=revision&id=…` or the fact detail's tariff section).

**Accessibility.** Use a definition list with stable ordering and a table
with a textual diff summary. Copy controls name the command template.

### F4. Plan, windows and limits

**Purpose.** Explain the subscription, its episodes, the windows and caps,
the denominators behind quota share, and era comparisons.

**Data and source.** `plan`, `plan_version` (price per month in its native
money kind, kind `subscription`/`free_period`, effective interval, tier,
windows JSON, denominators JSON), `residual_window`, `go_monthly_usage`,
and the `compare` era view (own share, labelled counterfactual share, list
USD equivalent, era price, devices included).

**Sections.** Plan card and episodes (`[from, to)`); use the fact's stamped
episode first, then resolve at message time if unstamped. Show unattributed
gaps; never assign them to an expired episode. Windows table is a
discriminated union of three bases: `plan` (validated `WindowSpec` linked to
a `planVersionId`), `derived_from_provider_resetsAt` (labelled derived spec
with the observation id/time and explicit assumptions for each derived
anchor/length/cap), and `all_history_no_plan` (only aggregation bounds and
known computed sums; no spec, reset, countdown or pace). For `plan` and
derived grids `WindowSpec` has `key`, `kind: "fixed" | "calendarMonthly"`,
`anchorMs`, `capPercent` in `(0, 100]`; `fixed` requires positive
`lengthMs`, while `calendarMonthly` uses the anchor's UTC day/time and has
no `lengthMs`. Keep "share of the monthly allowance" (`capPercent`) separate
from "percent of this window's cap used" (`capUsedPercentScaled`). Use
`windowPace` for those two measures and reset countdown on a real or
explicitly labelled derived grid. Show its constant-pace exhaustion
estimate only for a bounded window with sufficient attributable usage and
complete coverage; not a historical trend or an account-wide prediction.
(Not showing pace/countdown for `all_history_no_plan` is a deliberate form
restriction, stricter than the current CLI, which can call `windowPace` with
an interval override.) Denominators follow the core: episode override, then
the fact's Go catalog snapshot for the selected tier (label an assumed tier
in the absence of an episode); each denominator row names provider, tier
and the resolving snapshot/plan version. Era comparison labels every
counterfactual and excludes it from quota totals. No balance source today. The
subscription card names provider, tier and episode; account scope is an
  opaque source scope, never an account name, and an owner label appears
  only for a locally declared association.

**States.** *Empty*: no recorded plan → use `derived_from_provider_resetsAt`
only with a stored usable reset — an observation available at the
selected `asOf` (`observedAtMs <= asOf`) whose reset is still ahead of
`asOf` (`resetsAtMs > asOf`); an expired reset is historical evidence
at most, never a live countdown — labeling any assumed grid inputs;
otherwise show `all_history_no_plan` for computed aggregation, with no
reset or pace. Each derived row references the observation that
supplied its reset.
*Partial*: missing denominator means unknown share for that model; no
provider observation means no observed usage, even when computed usage is
available. *Stale*: show residual observation age and omit expired live
countdowns; plan effectiveness follows its interval. *Error*: invalid
windows JSON marks the affected window block invalid; do not turn it into
an empty plan or silently substitute an assumed grid.

**Permissions.** Read; `plan set` is a server command with authority.

**Where.** Standalone web app; the pill menu shows the compact windows.

**Navigation.** `#/plan`; links to each episode's facts in `#/spend`, to
`#/status` for residual observations.

**Accessibility.** Timeline as an ordered list with dates in text; tables
with captions; "estimated" always a word, not a color.

### F5. Data status and audit

**Purpose.** Decide whether the numbers can be trusted and what is missing.

**Data and source.**

- Source: OpenCode DB presence and schema-gate result, with a generic
  source label; refer to the launch configuration for path details.
- Sidecar: layout marker (current), file size, `integrity_check`
  and `foreign_key_check` summaries, device id (opaque). Diagnostics are
  read-only and bounded; show "not checked" if unavailable or not run,
  never a fabricated pass or raw SQLite output.
- Installations and subscriptions: this installation's device fingerprint
  (short form, full id copyable), its local label or "no local label",
  subscriptions with provider/tier and opaque account scope, and a table of
  devices seen in the data (fingerprint, local label, origin where
  attributable, counts of revisions/facts/outcomes/launches, first and
  last recorded activity). Owner labels are local declarations. Do not
  associate observations to subscriptions merely by `account_scope`.
- Catalog: snapshots with source kind, fetched/last seen, stored counts,
  trusted/archived (trust marker from `meta`, not exported), stale flags.
  An existing snapshot with an unsupported stored source kind is omitted
  from the partial list; requesting its detail gives `unknown` with
  `invalid_data`. HTTP 404 means the selected snapshot does not exist.
- Ingest: last state update, last full resync, cursor, watermark.
  Change flags are not stored (`change_json` is a source fingerprint,
  not a flag set) and are never projected: the field is omitted,
  not faked. There is no complete run history.
- Observations/interpretations: timeline with kind, status, completeness,
  HTTP status, inventory/prices/attributes completeness; payload availability
  and retention expiry, never contents.
- Retention: payload max size, TTL/budget/expiry, raw-data days,
  committed observer marker cap. Distinguish missing, evicted and never
  retained bytes only where the stored state can support the distinction.
  Current storage does not record an eviction marker: retention removes
  the blob and clears its link, and imports can contain only metadata.
  Both cases show `missing`; an expiry timestamp alone does not prove eviction.
- Launches: run id, anchor/source, refresh status, heartbeat, closed or not,
  covered/uncovered. `covered` is true on client launches and false on
  server launches; it is `null` when the launch source is unavailable
  or invalid.
- Generations: `normgen-*` and `pricegen-*` stamps with row counts. They are
  provenance, not "updates".
- Counts: revisions, selected priced/partial/unpriced records by provider,
  and pricing attempts separately. Describe the populations; attempts and
  immutable fact rows are not counts of distinct calls.

**States.** *Empty*: fresh sidecar → tables exist, zero rows, with hints;
missing `device_id` → "Installation not initialized", without creating one.
*Partial*: an observation `partial`/`unavailable`, a missing payload, an
interpretation incomplete. *Stale*: catalog stale by age; archived/trusted
is a separate status. *Error*: missing sidecar, unsupported layout, schema
gate failure, integrity or foreign-key failure, source missing. A missing
or incompatible source can leave the sidecar's stored data readable.

**Permissions.** Read-only. `backup --out <file>` and `delete-all --confirm`
are CLI commands; the latter requires the existing explicit flag. No
backup file or delete action is available in the GUI.

**Where.** Standalone web app.

**Navigation.** `#/status?section=…` for source, sidecar, identity, catalog,
ingest, observations (including residuals), retention, launches, generations
and counts. Each section is its own typed DTO/envelope (§4.6); without
`section` the summary returns all sections. Archived snapshot cards name
`catalog trust --snapshot <id>` as a separate CLI action.

**Accessibility.** Status table with text in every cell; long ids in
`<code>` that wraps; copy buttons; no auto-refresh that moves focus.

### F6. Export and import

**Purpose.** Show exactly what a transfer envelope contains, preview an
export, and read an import report, while keeping the actual operation in the
CLI.

**Data and source.** Existing export projection and envelope builder;
optionally an envelope and saved CLI success report. This is the approved
v1 mechanism (option A in issue #39): the operator selects artifacts at
server launch via repeatable `--transfer <id>=<path>` and
`--report <id>=<path>` flags from argv only. IDs are unique across both
flags and match `^[a-z][a-z0-9_-]{0,31}$`. Each path must name an existing
regular readable file with an allowlisted `.json` extension and within the
documented 64 MiB size cap; paths exist only in launch configuration and
never in DTOs, logs, pages or commands. Selected files are read once at
startup into process memory and never re-read per request; restarting the
server selects updated artifacts. A selected artifact failing these checks
still marks only its own section `unknown` with the corresponding safe
`error.code` (others keep working), without stopping the server or exposing
the path. No directory-browsing mode is included in v1; if one is added
later it needs its own decision on canonical paths, symlinks and
check/open races. These read-only inputs are new forms plumbing. The
browser cannot select a file, send a path or upload bytes; it sees only
validated artifact IDs and fixed generic display labels (e.g. "Transfer
artifact") plus the parsed summary, never raw filenames, paths, envelope
bytes or stdout/stderr. With no launch artifacts selected, the summary
is a known empty `artifacts` list (no synthetic `not_recorded`); a
request naming an unselected ID is `not_found`. `not_recorded` without
error is used only where an input is genuinely absent (for example an
export preview on an uninitialized installation). Link to archive and
verification status in F5/F3; the CLI
counts are not a per-item trust report.

**Sections.** Export preview: build a candidate v3 envelope in memory from
one read snapshot. Show its device fingerprint, per-entity counts, cursor,
preview time and checksum. The checksum is for that candidate only; a
later CLI export can differ in time or data. The command template is
`modeltally export --out <file>` with the server's `--sidecar`/`--db`
placeholders. No download or file write.

Import preview: each selected preview/report is a section with its own
envelope; a distinct section `error.code` is the only validation taxonomy
(there is no parallel `verification` enum). Fixed check order:
1. selected file exists, is a regular readable file (`artifact_missing` /
   `artifact_unreadable`);
2. JSON parses to an object with an integer `schemaVersion`, and an
   unsupported version is refused first (`artifact_invalid` /
   `artifact_version_unsupported`);
3. supported v2/v3 header and payload shape is validated, including safe
   integer header timestamps (`artifact_invalid` / `artifact_unsafe_timestamp`);
4. both v2 and v3 require `payloadChecksum` as 64 lowercase hex digits
   (`artifact_checksum_missing` / `artifact_checksum_malformed`);
5. a correctly shaped checksum verifies via `verifyExportEnvelope` over the
   serialized header and payload (`artifact_checksum_mismatch`);
6. only then does the section become `known` and show the allowlisted
   header and counts.

This check does not import, validate conflicts against the sidecar or
predict the result. `importCommand` is present only in a `known` valid
preview; an invalid/unknown preview never shows a command tied to that
artifact. A separate static help text may show the generic CLI template
`modeltally import --file <file>` with a note that preview success is not
implied and there is no CLI dry-run. For a supplied CLI success report, show
source device, cursor, inserted counts and any
`_dropped_existing_snapshot` counts; do not infer missing deduplication
counts or tie the report to a preview solely by cursor or device (the report
section has no `matchedPreview` claim). Without a report, say "No import
report supplied". Explain the default archive and rule approval treatment
(§1.5).

**States.** *Empty*: no transferable usage or facts → show actual counts
(an initialized sidecar still exports metadata); no supplied envelope or
report → name the missing input. *Partial*: report shows only the fields
actually known; list intentional redactions separately from incompleteness.
Without an initialized device id, counts can still be known but no
export candidate or checksum is available.
*Stale*: selected artifacts are point-in-time launch snapshots (read once at
startup; restart to select updated files); the export preview candidate is
built from the current read snapshot on each request. Label artifact times
or show them unknown, never imply that the candidate matches a later CLI
export. *Error*: the section `error.code` distinguishes missing, unreadable,
invalid, missing/malformed checksum, checksum mismatch, unsupported version
and unsafe header timestamp; no artifact selected at launch is a known
empty `artifacts` list (not a synthetic `not_recorded`); `not_recorded`
without error marks only genuinely absent inputs. FK, row timestamp and
content conflict failures
from the actual import belong to the CLI; the preview does not claim those
checks passed.

**Permissions.** The GUI performs no file write and no import. Export and
import are server commands; import additionally has the trust warnings
above.

**Where.** Standalone web app.

**Navigation.** `#/transfer`; links from `#/status` and `#/rules`.

**Accessibility.** Counts use a captioned table and a summary; checksum or
validation states have text, IDs wrap, and copy controls state what they copy.

---

## 4. Shared DTO contract

All endpoints and all view models use the same envelope and value rules.
The contract is versioned and dependency-free, in the spirit of
`packages/pill/src/contract.ts`.

### 4.1 Envelope

```ts
type Completeness = "known" | "partial" | "unknown";
type Freshness = "fresh" | "may_be_stale" | "stale" | "unknown" | "not_applicable";
type MessageParams = Readonly<Record<string, string>>; // closed shape per code

interface ErrorInfo {
  readonly code: ErrorCode;
  readonly messageKey: `error.${ErrorCode}`;
  readonly params?: MessageParams;
}

interface UnknownDimension {
  readonly code: DimensionCode;
  readonly reason: UnknownReasonCode;
  readonly messageKey: `unknown.${UnknownReasonCode}`;
  readonly params?: MessageParams; // empty in the v1 table
}

interface Notice {
  readonly code: NoticeCode;
  readonly severity: "info" | "warning" | "danger";
  readonly messageKey: `notice.${NoticeCode}`;
  readonly params?: MessageParams;
}

interface ViewEnvelope<T> {
  readonly v: 1;
  readonly completeness: Completeness;
  readonly freshness: Freshness;
  readonly asOfMs: number;
  readonly generatedAtMs: number;
  readonly observedAtMs?: number;   // observation used by this summary, when uniform
  readonly staleAgeMs?: number;
  readonly ttlMs?: number;
  readonly hardStaleMs?: number;
  // Required on every view that aggregates device-scoped rows
  // (facts, outcomes, launches); configuration-only views omit it.
  readonly coverage?: {
    readonly scope: "selection" | "account";
    readonly devicesIncluded: readonly string[];
    readonly unattributed: boolean;
    readonly complete: boolean;
  };
  readonly notices: readonly Notice[];  // codes + severity + message key/params
  readonly provenance: Provenance;
  readonly data?: T;                    // required for known/partial; forbidden for unknown
  readonly unknown?: readonly UnknownDimension[]; // nonempty for partial/unknown
  // Present only for a failed request, read or validation at this scope.
  readonly error?: ErrorInfo;
}
```

Rules:

- **Sections and outer envelope.** `ViewEnvelope<T>` is the unit for one
  independently readable block ("section"); a valid route response is an
  outer `ViewEnvelope<T>` whose `data` contains named `Section<B> = ViewEnvelope<B>`
  fields (the exact required sections per response are listed in §4.6).
  Only required sections for that response count; an unrequested section
  is not unknown. The outer envelope aggregates: `known` iff every required
  section is `known`; `partial` iff at least one required section has usable
  data and at least one is `partial` or `unknown` (outer `data` is present,
  outer `unknown[]` is the deduplicated union of section `unknown` entries,
  and no top-level `error` is added); `unknown` iff no required section has
  usable data (outer `data` is absent). The outer `error` is present only
  when the request, read or validation failed for the whole response; an
  all-unknown response without a failure (e.g. no source configured) has no
  outer `error`. An isolated section failure stays in its section envelope.
- `known` carries `data` and omits `unknown` and `error`; a `known` empty
  list requires a successful scoped read and is a useful result, not
  unknown. `partial` carries usable `data` and nonempty `unknown`;
  `unknown` carries nonempty `unknown` and omits `data`. Each `unknown`
  entry gives the affected dimension and a reason. Missing values are
  omitted, never encoded as zero, `false` or empty strings.
- At section scope, use `error` only when that section's read or validation
  failed: return `unknown` with `unknown[]` naming the affected dimension
  and reason `request_failed`, plus the specific `error.code`. Missing
  evidence, absent inputs (e.g. no live quota source), or incomparable
  observations use `unknown[]` without `error`. Staleness changes
  `freshness`; it does not erase a historical observation. If a future live
  projection loses a usable input to expiry, its live measure is unknown
  without an I/O error.
- `DimensionCode`, `UnknownReasonCode`, `NoticeCode` and `ErrorCode` are
  closed v1 sets shared by every resource:

  ```ts
  type DimensionCode = "view" | "source" | "sidecar" | "facts" | "tokens" |
    "rate" | "denominator" | "share" | "coverage" | "provider_window" |
    "reconciliation" | "spend" | "host_catalog" | "privacy" | "outcomes" |
    "plan" | "catalog" | "rules" | "observations" | "ingest" | "retention" |
    "launches" | "generations" | "counts" | "artifact" | "report" |
    "tariff_report" | "identity";
  type UnknownReasonCode = "not_recorded" | "no_source" |
    "insufficient_evidence" | "incomparable_scope" | "unsupported" |
    "invalid_data" | "request_failed";
  type NoticeCode = "coverage_provisional" | "snapshot_archived" |
    "rule_unverified" | "observation_stale" | "observation_reset_passed" |
    "catalog_stale" | "identity_config_invalid" | "payload_evicted" |
    "partial_facts_excluded" | "report_unmatched" |
    "privacy_policy_applied" | "counterfactual_excluded" | "assumption_used";
  type ErrorCode = "invalid_selector" | "not_found" | "sidecar_missing" |
    "source_missing" | "unsupported_layout" | "schema_gate_failed" |
    "sidecar_busy" | "io_failed" | "artifact_missing" | "artifact_unreadable" |
    "artifact_invalid" | "artifact_checksum_missing" |
    "artifact_checksum_malformed" | "artifact_checksum_mismatch" |
    "artifact_version_unsupported" | "artifact_unsafe_timestamp" |
    "internal_error";
  ```

  `host_limits_unjudged` is not a v1 notice code: it belongs to the
  existing `QuotaIndicatorState` wire contract and is preserved only by a
  future passive `host-limits` projection (§4.4), outside this v1 set.
- **One localization mechanism.** The server sends only a code, a message
  key and optional parameters, never prose. `messageKey` is deterministic
  from the code group: `error.<ErrorCode>`, `notice.<NoticeCode>`,
  `unknown.<UnknownReasonCode>`. A single table in the DTO contract
  (`packages/forms/src/messages.ts`) fixes per code the allowlisted
  parameter names, value kinds and emitting conditions; clients own the
  localized strings and the server validates both the key/code match and
  params against that table. The v1 table is:

  | Code group | Codes with params | Params (string values) | Emitted when |
  |---|---|---|---|
  | `error` | `invalid_selector` | `field` = closed selector-name code | Request selector is malformed/unknown/repeated/out-of-range (never the raw value) |

  The closed `field` codes are the selector names `section`, `id`, `from`,
  `to`, `asOf`, `clock`, `basis`, `provider`, `model`, `device`, `page`,
  `variant`, `taskClass`, `stored`, `inEffect`, `superseded`, `conflict`,
  `category`, `tier`, plus the registered transport codes `host`, `origin`
  and `method` (request-level rejections that are not selectors) and the
  generic `selector` code for unknown, repeated or malformed selector keys
  whose own name must not be echoed. No other `field` values exist; the
  contract tests pin this set.

  The closed `resource` codes are `view`, `route`, `status`,
  `catalog_snapshot`, `quota`, `spend`, `spend_fact`, `revision`,
  `model`, `plan`, `rules`, `rule`, `transfer_artifact`
  and `report_artifact` (`RESOURCE_CODES` in
  `packages/forms/src/messages.ts`). No other `resource` values exist;
  the contract tests pin this set.
  | `error` | `not_found` | `resource` = closed resource-name code | Syntactically valid selector/ID names no entity or allowed artifact |
  | `error` | `artifact_missing`, `artifact_unreadable`, `artifact_invalid`, `artifact_checksum_missing`, `artifact_checksum_malformed`, `artifact_checksum_mismatch`, `artifact_version_unsupported`, `artifact_unsafe_timestamp` | `artifactId` = validated launch ID | The corresponding F6 check failed |
  | `error` | all other `ErrorCode` values | none | Request/read/validation failure or diagnostic-mode cause |
  | `notice` | `snapshot_archived` | `snapshotId` = opaque id | Snapshot card is archived |
  | `notice` | `rule_unverified` | `ruleId` = opaque id | Rule is stored `imported_unverified` |
  | `notice` | `observation_stale`, `observation_reset_passed` | `observedAtMs` / `resetsAtMs` = decimal safe integer | Observation age/reset state is shown |
  | `notice` | `catalog_stale` | `snapshotId` | Catalog snapshot is stale by policy |
  | `notice` | `identity_config_invalid` | `count` = decimal integer | Invalid identity section/entries were ignored |
  | `notice` | `payload_evicted` | `count` = decimal integer | Evicted payload metadata is summarized |
  | `notice` | `partial_facts_excluded` | `count` = decimal integer | Partial facts are excluded from a share/subtotal |
  | `notice` | `coverage_provisional`, `report_unmatched`, `privacy_policy_applied`, `counterfactual_excluded`, `assumption_used` | none | Corresponding disclosed state applies |
  | `unknown` | all `UnknownReasonCode` values | none | The section's dimension cannot be known |

  Clients handle unknown codes/keys with a generic local message, without
  reflecting inputs or server text. A new code, parameter or key/code pair
  requires a contract change and test, not an ad-hoc string.
  Reserved in v1 with no emitter (registered so future use needs no new
  code): notices `observation_stale`, `payload_evicted` and `report_unmatched`, and the
  tariff-report field `newTariffApplies` (boundary + projection carry
  the state; the field stays unset).
- Timestamps are safe integer UTC milliseconds. `asOfMs` is the view's
  reference time (`generatedAtMs` for current-only blocks, where `asOfMs`
  equals the read reference time); `generatedAtMs` is when it was read.
  Label separate event/observed and record/accept times where applicable.
  Compute freshness from the relevant observation and source policy; never
  apply the newest timestamp to a mixed aggregate. Missing timestamp or
  policy gives `unknown`; immutable artifact metadata can be
  `not_applicable`. Stale data may still be a known historical observation,
  never known live quota.
- `coverage.complete` is relative to the named measurement scope.
  Account coverage is not proven by a device list, a plan episode, a
  matching `account_scope` string or the absence of an ingest error.
  Without independent full-coverage evidence for the account/window
  comparison, standalone v1 sets account coverage incomplete, marks the
  comparison `provisional` and omits the verdict.

### 4.2 Values

```ts
type ScaledInt = string; // /^(0|[1-9][0-9]*)$/ — never a JS number
type SignedScaledInt = string; // ScaledInt or /^-[1-9][0-9]*$/
type Count = ScaledInt; // non-negative integer count

interface SubscriptionMonthlyPrice {
  readonly unit: "subscription_USD_micros_per_month";
  readonly value: ScaledInt;
}
interface BalanceAmount {
  readonly unit: "balance_USD_micros"; // reserved; no v1 balance source
  readonly value: ScaledInt;
}
interface QuotaDenominator {
  readonly unit: "go_denominator_USD_micros"; // quota-share equivalent, never spend
  readonly value: ScaledInt;
}
interface ExactCost {
  readonly unit: "exact_scaled_usd"; // exact cost, divides by 10^10 to USD micros
  readonly value: ScaledInt;
}
interface ListRate {
  readonly unit: "list_USD_micros_per_million";
  readonly perUnit: TokenUnit;
  readonly value: ScaledInt;
}
type AllowanceAmount =
  | { readonly unit: "allowance_units"; readonly value: ScaledInt;
      readonly planVersionId: string; readonly quantityUnit: TokenUnit;
      readonly kind: TokenKind }
  | { readonly unit: "allowance_units"; readonly value: ScaledInt;
      readonly planVersionId: string; readonly quantityUnit: "plan_points" };

// Union only for shared helpers; DTO fields name the exact member they use.
type Amount = SubscriptionMonthlyPrice | BalanceAmount | QuotaDenominator |
  ExactCost | ListRate | AllowanceAmount;

interface Percent {
  readonly unit: "percent_scaled";
  readonly value: ScaledInt; // scale 1e6, 100% = "100000000"
}

interface PercentDelta {
  readonly unit: "percentage_points_scaled";
  readonly value: SignedScaledInt; // computed minus observed; same scale
}
```

Rules:

- Money and percentages are integer strings with an explicit unit. A form
  never receives a float for either. Counts are non-negative integer strings
  when they may exceed safe JS integers.
- Each DTO field names the exact member it uses: `ExactCost` for spend/fact
  amounts, `ListRate` for catalog rates, `SubscriptionMonthlyPrice` for
  episode prices, `QuotaDenominator` for quota denominators, and
  `AllowanceAmount` for allowances. Runtime validation rejects a wrong
  unit/`perUnit`, a mismatched enclosing `kind`/`perUnit`, negative counts,
  non-integer tier bounds, and missing required allowance metadata.
- The native money kinds have distinct units. The Go denominator is a
  USD-micros equivalent for quota share, never spend or balance.
  `exact_scaled_usd` divides by 10^10 to give USD micros; display that
  conversion with the core's half-even rounding and keep the exact string
  copyable. List rates and any usage-denominated allowances carry the
  exact `TokenUnit` from `src/domain/tokens.ts` (e.g. `tokens`, `seconds`,
  `items`, `character`); allowances also distinguish `TokenKind` for
  usage dimensions. `plan_points` means points explicitly defined by that
  plan version. Require the same quantity unit, kind where applicable and
  plan version before adding allowances; never conflate `second` with
  `seconds` or infer points from Go's percent caps or USD denominators.
  If the unit is not known, omit the amount. Derived quota share and
  list-USD equivalents keep their basis, never becoming stored spend.
- The server converts source percentage numbers (thresholds, caps,
  observations) to scaled strings using the respective core/source
  convention. Scope and meaning stay with the measure: used, remaining
  upper bound, cap, success rate or signed difference. Physical remaining
  bounds and thresholds are capped at 100%; computed use of a cap can
  exceed 100%. The browser only formats the projected values.

### 4.3 Provenance

```ts
interface Provenance {
  readonly sourceKinds?: readonly ("go" | "zen" | "modelsdev" | "host" |
    "gate" | "provider_usage" | "sidecar" | "local_config" |
    "transfer_preview" | "transfer_artifact")[];
  readonly snapshots?: readonly {
    readonly id: string;
    readonly sourceKind: "go" | "zen" | "modelsdev";
    readonly fetchedAtMs: number;
    readonly lastSeenAtMs?: number;
  }[];
  readonly planVersionIds?: readonly string[];
  readonly pricingBases?: readonly ("at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage")[];
  readonly priceGenerations?: readonly string[]; // pricegen-*
  readonly normGenerations?: readonly string[];  // normgen-*
  readonly ruleAssertionIds?: readonly string[];
  readonly factIds?: readonly string[];
  readonly devices?: readonly {
    readonly deviceId?: string; // absent when attribution is unknown
    readonly origin: "local" | "imported" | "mixed" | "unknown";
    readonly sourceDeviceId?: string; // when imported and known
  }[];
  readonly recordedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly label?: { readonly date: string; readonly provenance: "official" | "event" | "launch" | "estimate"; readonly precision?: "date" };
}
```

Every displayed measure (including counts, rates, bounds and their dates)
has provenance. A measure may inherit its section's provenance only if it
applies in full; otherwise attach a measure-level `provenance` or a typed
reference to it. Aggregates carry the set of actual input stamps or link
to allowlisted input details, not a representative snapshot masquerading
as the only input. In mixed-time aggregates put observation/record/accept
times on the inputs rather than one arbitrary time on the total. Label
observed, computed and estimated values; keep core basis codes for
estimates and assumptions.

A view aggregating device-scoped rows sets both `coverage` and
`provenance.devices`, one entry per attributable installation, plus an
`unknown` entry without an id for unattributed contributions. Attribute a
fact through its revision and use explicit device columns where available.
A row with a different device from this sidecar is foreign/imported in
this view; preserve its original device id as `sourceDeviceId`. Do not
assign missing attribution or import lineage from the current device,
the transfer envelope's sender or an account label. A matching device id
establishes this installation, not that the individual row was never
re-imported. Use `mixed` only if evidence actually distinguishes both
origins for that device; otherwise do not infer a transport history.

### 4.4 Never known by accident

1. Absence is not zero. A missing rate, denominator, attribute or window is
   `unknown`, never a 0 or "free".
2. A partial sum is `knownSubtotal`, never `total`; the unknown dimensions
   are listed next to it.
3. Use `[lower, upper)` for Go observations known to be integer-floor
   readings, constrained to the physical `[0%, 100%]` range. Otherwise
   show the reported value at stored precision without inventing a floor
   interval. A stored scaled integer alone may not establish floor
   semantics. The indicator remaining value is an **upper bound**; the UI
   says "upper bound", not "exactly".
4. A future passive `host-limits` projection preserves `source` and
   `reason`, labels the values as a display-only approximation, and treats
   the adapter's answer time as distinct from provider observation time.
   The v1 app emits neither a `host-limits` block nor a gate decision.
5. A model outside the host catalog is shown as host-restricted before any
   ModelTally privacy or ranking information.
6. A snapshot that is untrusted/archived, or a rule that is
   `imported_unverified`, is never styled as active.
7. Fetch times locate snapshot eras. For a dated tariff boundary, let the
   resolver's evidence determine the date and provenance. Do not equate
   first observed with first effective or silently use a midpoint.
8. An unattributed plan gap is a gap. It is never assigned to the expired
   episode.
9. Counterfactuals are assumptions for comparison and never feed quota.
10. Generation stamps are shown as provenance, never as "migration
    available".
11. Display labels for an installation, subscription or owner are local
    declarations from config, separate from stored ids, provider/tier
    and plan episode data. An owner is never inferred from those fields.
12. Imported data is marked imported and keeps its source device id when
    present; missing attribution stays explicitly unknown. A restored backup
    is the same installation, not a second owner.

### 4.5 Redaction and permissions

- Project each response type from a field and value allowlist before
  serialization. Allow only the relevant provider/model/variant, validated
  structural task class, typed opaque ids, window/category/status/source
  codes, dates, typed measures and counts, transfer checksum/metadata,
  and explicitly configured short display labels marked local. Rules,
  priced lines, evidence and notice params have per-shape allowlists.
  Drop unexpected fields, invalid identifiers or unrecognized JSON shapes;
  include safe diagnostics instead of copying strings from exceptions.
- Never send prompt or response text, source session identifiers or
  titles, filesystem paths, raw JSON or payload bodies, reasons/reactions
  written as free text, credentials, cookies, HMAC data, auth headers or
  source URL query strings. This applies to DTOs, rendered pages, copied
  commands, links, diagnostics and notice params. Render labels as plain
  text; command strings come from fixed templates with validated ids and
  generic placeholders. Path details are available to the operator in
  launch configuration only. F6 artifact labels follow §3 F6.
- The v1 read API uses the `/api/v1` prefix with GET-only resources `quota`,
  `spend`, `models`, `models/:provider/:model`, `plan`, `rules`,
  `rules/:id`, `status`, and `transfer`. Only the GET method is routed
  (other methods, including HEAD, get 405). Lists can be queried by
  supported filter and bounded opaque page cursor; `spend` detail and
  `status`/`transfer` sections use typed section/id selectors. The exact
  accepted selectors per route are the table in §4.6. Validate names,
  presence, bounds, syntax and allowed values on the server even for
  directly constructed requests; reject unknown, repeated or malformed
  selectors without echoing them. Syntactically invalid IDs/selectors are
  `invalid_selector`; a valid selector naming no entity is `not_found`
  (distinct from an empty collection). Mismatched DTO major versions fail
  closed. No endpoint accepts a filesystem path, SQL, command/flags or
  arbitrary export/import bytes.
- The API cannot run writes. Command templates direct the local operator
  to the CLI on the owning server, with explicit `--sidecar` and `--db`
  placeholders and existing command-specific checks.

### 4.6 Endpoints, selectors and payload shapes

A valid route response is an outer `ViewEnvelope<T>`. Its `data` contains
the required named section fields for that response, each typed as
`Section<B>` (`type Section<T> = ViewEnvelope<T>` below). Sections are
independently `known`/`partial`/`unknown` and follow §4.1; the outer
envelope aggregates the required sections exactly as §4.1 defines (known
when all are known; partial with union `unknown[]` when some have usable
data and some are partial/unknown; unknown without `data` only when no
required section has usable data; outer `error` only for a failed whole
request/read/validation). A section not required for that response (for
example, another `status` section when one `section` was requested, or
list filters when a detail selector was used) is not "unknown". A
successful empty list is `known` with `data: []`.

Selectors are validated on the server independently of the browser.
`OpaqueId` is `^[A-Za-z0-9_-]{1,128}$` (ULIDs are 26 uppercase characters);
`provider`, `model`, `variant`, `taskClass`, `category` and `tier` are
non-empty bounded decoded path/query tokens validated by their resource
parser. Decode each path segment once and reject malformed encodings.
Unknown, repeated or malformed selector keys/values and invalid
combinations return top-level `unknown` with `error.code = "invalid_selector"`
(parameter `field` is the closed selector-name code, never the raw value).
A syntactically valid ID/selector naming no entity or allowed artifact is
`not_found`; an empty filter result is a known empty collection. No
endpoint accepts filesystem paths, SQL, flags or upload bytes.
Read bounds (facade defaults, disclosed via partial/truncated flags
when they cut): outcomes 100_000 rows for ranking/per-device counts
(distinct outcome model pairs for existence are unbounded by that
limit), unpriced revisions 100_000 candidates, and status lists of up
to 200 rows per section (50 residual observations). Plan reads select
at most one usable reset per supported window key for the requested
scope and `asOf`, before applying any injected read bound. The indexed lookup
can scan older observations when usable resets are rare or absent; a
fixed history cutoff could hide a usable reset. Model/provider/
tier tokens reject empty, `.` and `..` slash segments, drive prefixes
and URL schemes on both the client hash parser and the server.

`asOf` is an ISO 8601 timestamp with an explicit offset (`Z` or `±HH:MM`),
converted to a safe UTC millisecond integer; default is the read time;
invalid/unsafe values are `invalid_selector`. `from`/`to` are the same
timestamp form and select fact message time `timestampMs` in
`[fromMs, toMs)`, with `to` defaulting to read time and `from` omitted
meaning all history; `from >= to` is `invalid_selector`. `clock` is
`accepted` or `recorded` only for the tariff-report projection (default
`accepted`). `basis` is `at_time`, `retroactive_estimate`,
`fallback_assumption` or `no_usage`. `device` is an opaque device ID in
`provenance.devices`; it filters device-scoped contributions only, never
provider account windows. `page` is an opaque server cursor; page size is
fixed server-side and ordering is deterministic, and an invalid cursor is
`invalid_selector`.

| API resource (GET only) | Hash route | Accepted selectors | Scope and clocks |
|---|---|---|---|
| `/api/v1/quota` | `#/quota` | none | Latest stored residual observations and reconciliation; no `asOf`; observation time is on each row. |
| `/api/v1/spend` | `#/spend` | list: `from`, `to`, `provider`, `model`, `device`, `basis`; detail (exclusive): `section=fact&id=<factId>` or `section=revision&id=<revisionId>`, optional `asOf`, `clock` | List filters by fact message time; detail `asOf`/`clock` govern only the tariff-report projection. |
| `/api/v1/models` | `#/models` | `provider`, `page` | Current catalog list at read time; stable base order provider, model. |
| `/api/v1/models/:provider/:model` | `#/models/:provider/:model` | `asOf`, `variant`, `taskClass`, `device` | `asOf` cuts over catalog terms/privacy snapshots; recommendation, host eligibility, per-device outcomes and the model spend block are current/read-time and labelled so. |
| `/api/v1/plan` | `#/plan` | `asOf`, `provider`, `tier` | Episodes, windows, denominators and era comparison at `asOf` (default read time); assumed tier is labelled. |
| `/api/v1/rules` | `#/rules` | `stored` (`active`/`imported_unverified`), `inEffect`, `superseded`, `conflict` (`true`/`false`, exact tri-state match; unknown excluded), `category`, `provider`, `model`, `page`, `asOf` | `asOf` is the reference time for derived states (default read time); unrecognized stored status text matches no `stored` filter. |
| `/api/v1/rules/:id` | `#/rules/:id` | `asOf` | Rule detail and approval panel; invalid id syntax is `invalid_selector`, missing valid id is `not_found`. |
| `/api/v1/status` | `#/status` | `section` (one of the ten names below), `id` only with `section=catalog` | No `section` returns the all-sections summary; `id` on another section or without `section` is `invalid_selector`. |
| `/api/v1/transfer` | `#/transfer` | summary (no selectors); `section=export`; `section=import&id=<artifactId>`; `section=report&id=<artifactId>` | `id` is required for import/report and forbidden for export/summary; IDs not selected at launch are `not_found`. |

```ts
type Section<T> = ViewEnvelope<T>;
type OpaqueId = string; // validated ^[A-Za-z0-9_-]{1,128}$
type PricingBasis = "at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage";
type FundedClock = "accepted" | "recorded";
type PercentInterval = { readonly lower: Percent; readonly upperExclusive: Percent };

// GET quota — F1
interface ResidualWindowView {
  readonly accountScope: string;      // opaque source scope, never an account name
  readonly windowKey: string;
  readonly observationId: OpaqueId;
  readonly observedAtMs: number;
  readonly status: "ok" | "unknown";  // recognized safe code; raw source text is never echoed
  readonly usedPercent?: Percent;
  readonly resetsAtMs?: number;
  readonly resetPassed?: boolean;     // absent when resetsAtMs is unknown
}
interface ReconciliationRowView {
  readonly accountScope: string;
  readonly windowKey: string;
  readonly observationId?: OpaqueId;
  readonly status: "provisional" | "incomparable" | "computed_only";
  readonly computed?: Percent;
  readonly reported?: Percent;
  readonly reportedInterval?: PercentInterval; // only with floor evidence
  readonly delta?: PercentDelta;               // comparable scopes only
  readonly verdict?: "within_2pp" | "outside_2pp"; // unreachable in standalone v1
}
interface QuotaData {
  readonly windows: Section<readonly ResidualWindowView[]>;
  readonly reconciliation: Section<readonly ReconciliationRowView[]>;
}

// GET spend — F1 list and detail
interface SpendPeriodView {
  readonly clock: "message_time";
  readonly fromMs?: number;
  readonly toMs: number;
}
interface SpendGroupView {
  readonly groupBy: "window" | "model" | "provider" | "basis";
  readonly key: string;
  readonly amount?: ExactCost;
  readonly facts: Count;
  readonly completeness: "full" | "partial";
  readonly provenance: Provenance;
}
interface SpendModelShareView {
  readonly provider: string;
  readonly model: string;
  readonly amount?: ExactCost;
  readonly share?: Percent;
}
interface SpendListData {
  readonly period: SpendPeriodView;
  readonly knownSubtotal?: ExactCost; // never named total; full/partial split is in groups
  readonly groups: readonly SpendGroupView[];
  readonly models: readonly SpendModelShareView[];
}
interface FactLineView {
  readonly kind: TokenKind;
  readonly quantityUnit: TokenUnit;
  readonly count: Count;
  readonly rate?: ListRate;
  readonly amount?: ExactCost;
}
type BoundaryReasonCode = "invalid_time" | "clock_or_interval" |
  "hidden_changes" | "conflicting_evidence" | "evidence_outside_interval" |
  "insufficient_evidence" | "unknown";
interface TariffReportView {
  readonly asOfMs: number;
  readonly clock: FundedClock;
  readonly boundary:
    | { readonly status: "resolved"; readonly date: string;
        readonly provenance: "official" | "event" | "launch" | "estimate";
        readonly precision?: "date" }
    | { readonly status: "unknown"; readonly reason: BoundaryReasonCode };
  readonly projection:
    | { readonly status: "selected"; readonly basis: PricingBasis;
        readonly factId: OpaqueId }
    | { readonly status: "unknown";
        readonly reason: "no_fact" | "invalid_graph" | "conflict" | "invalid_basis" };
  readonly label?: { readonly date: string;
    readonly provenance: "official" | "event" | "launch" | "estimate";
    readonly precision?: "date" };
  readonly newTariffApplies?: boolean;
}
interface SpendFactDetailData {
  readonly section: "fact";
  readonly factId: OpaqueId;
  readonly revisionId: OpaqueId;
  readonly provider?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly pricingBasis: PricingBasis;
  readonly completeness: "full" | "partial";
  readonly knownSubtotal?: ExactCost; // partial facts never expose a total
  readonly unknownDimensions: readonly DimensionCode[];
  readonly lines: readonly FactLineView[];
  readonly tariffReport: Section<TariffReportView>;
  readonly auditCommand?: string;      // uses --revision <validated revisionId>, not --fact
}
interface SpendUnpricedDetailData {
  readonly section: "revision";
  readonly revisionId: OpaqueId;
  readonly provider?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly state: "unpriced";
  readonly tariffReport: Section<TariffReportView>;
}
type SpendResponseData =
  | { readonly list: Section<SpendListData> }
  | { readonly detail: Section<SpendFactDetailData | SpendUnpricedDetailData> };

// GET models — F2
interface ModelListItemView {
  readonly provider: string;
  readonly model: string;
  readonly era: "free" | "paid" | "unknown";
  readonly hostAllowed: "allowed" | "denied" | "unreported";
  readonly hostRestriction?: "not_in_host_catalog";
}
interface ModelListData {
  readonly items: Section<readonly ModelListItemView[]>;
  readonly nextPage?: string;
}
interface ModelAliasView {
  readonly alias: string;
  readonly canonicalModelId?: string;
  readonly ambiguous: boolean;
}
interface ModelIdentityView {
  readonly provider: string;
  readonly model: string;
  readonly aliases?: readonly ModelAliasView[];
}
interface PeakMultiplierView {
  readonly ruleKind: "time" | "date";
  readonly factorScaled: ScaledInt; // integer scale 10 000: 10 000 = x1, 0 = explicit free
  readonly utcDays?: readonly string[];
  readonly utcWindows?: readonly { readonly start: string; readonly end: string }[];
  readonly dateFromMs?: number;
}
interface ModelRateView {
  readonly kind: TokenKind;
  readonly rate: ListRate; // rate.perUnit is the same exact unit as the enclosing rate
  readonly tierMinContextTokens: ScaledInt;
}
interface ModelTermsView {
  readonly asOfMs: number;
  readonly era: "free" | "paid" | "unknown";
  readonly rates: readonly ModelRateView[];
  readonly multipliers: readonly PeakMultiplierView[];
  readonly provenance: Provenance;
}
interface ModelPrivacyView {
  readonly group: "ZDR+" | "ZDR<n>" | "ZDR-" | "TRN" | "UNK";
  readonly classificationReason?: "no_snapshot" | "model_absent" |
    "alias_ambiguous" | "host_allowed_unavailable";
  readonly missingAttributes: readonly string[];
  readonly limitedRegions?: boolean;
  readonly appliedLevel: "advise" | "shadow" | "deny";
  readonly policySource: "builtin" | "owner" | "unknown";
  readonly provenance: Provenance;
}
interface ModelRecommendationView {
  readonly status: "advise" | "shadow" | "denied";
  // Current-policy demotions from the read-time recommendation only;
  // the dated privacy section never carries them.
  readonly demotionReasons: readonly string[];
  readonly successRate?: Percent;
  readonly total: Count;
  readonly outcomesSeen: Count;
  readonly manual: Count;
  readonly automatic: Count;
  readonly untaggedFailures: Count;
  readonly noPositiveEvidence?: boolean;
}
interface DeviceOutcomeCountView {
  readonly deviceId?: OpaqueId;
  readonly origin: "local" | "imported" | "mixed" | "unknown";
  readonly sourceDeviceId?: OpaqueId;
  readonly successes: Count;
  readonly failures: Count;
  readonly total: Count;
}
interface PlanCoverageView {
  readonly provider: string;
  readonly episodeId?: OpaqueId;
  readonly episodeFromMs?: number;
  readonly denominator?: QuotaDenominator;
  readonly denominatorSource?: "episode_override" | "catalog_snapshot";
  readonly denominatorRecordedUnusable?: boolean;
}
interface ModelCardData {
  readonly identity: Section<ModelIdentityView>;
  readonly terms: Section<ModelTermsView>;
  readonly privacy: Section<ModelPrivacyView>;
  readonly hostAllowed: Section<{
    readonly status: "allowed" | "denied" | "unreported";
    readonly reason?: "not_in_host_catalog";
  }>;
  readonly recommendation: Section<ModelRecommendationView>;
  readonly perDeviceOutcomes: Section<readonly DeviceOutcomeCountView[]>;
  readonly spend: Section<SpendListData>;
  readonly planCoverage: Section<PlanCoverageView>;
}

// GET plan — F4
type WindowSpecView =
  | { readonly key: string; readonly kind: "fixed"; readonly lengthMs: number;
      readonly anchorMs: number; readonly capPercent: Percent }
  | { readonly key: string; readonly kind: "calendarMonthly";
      readonly anchorMs: number; readonly capPercent: Percent };
interface WindowPaceView {
  readonly interval: { readonly startMs: number; readonly endMs: number };
  readonly usedSharePercent: Percent; // percent of monthly allowance used
  readonly capUsedPercent: Percent;   // percent of this window's cap used
  readonly resetsAtMs?: number;
  readonly exhaustionEstimateMs?: number; // only bounded window + sufficient complete data
}
type PlanWindowView =
  | { readonly basis: "plan"; readonly planVersionId?: OpaqueId;
      readonly spec: WindowSpecView; readonly pace: Section<WindowPaceView> }
  | { readonly basis: "derived_from_provider_resetsAt";
      readonly observationId: OpaqueId; readonly observedAtMs: number;
      readonly spec: WindowSpecView;
      readonly assumedFields: readonly ("anchorMs" | "lengthMs" | "capPercent")[];
      readonly pace: Section<WindowPaceView> }
  | { readonly basis: "all_history_no_plan"; readonly fromMs: number;
      readonly toMs: number; readonly computedShare?: Percent };
  // all_history_no_plan has no spec, reset, countdown or pace
interface PlanEpisodeView {
  readonly id: OpaqueId;
  readonly planVersionId: OpaqueId;
  readonly provider: string;
  readonly tier: string;
  readonly kind: "subscription" | "free_period";
  readonly price?: SubscriptionMonthlyPrice;
  readonly fromMs: number;
  readonly toMs?: number;
}
interface PlanGapView { readonly fromMs: number; readonly toMs: number; }
interface DenominatorRowView {
  readonly provider: string;
  readonly tier: string;
  readonly model: string;
  readonly denominator?: QuotaDenominator;
  readonly source: "episode_override" | "catalog_snapshot" | "missing";
  readonly planVersionId?: OpaqueId;
  readonly snapshotId?: OpaqueId;
  readonly assumedTier?: boolean;
}
interface EraRowView {
  readonly eraId: string;
  readonly kind: "subscription" | "free_period" | "unknown";
  readonly ownShare?: Percent;
  readonly counterfactualShare?: Percent;
  readonly listUsdEquivalent?: ExactCost;
  readonly eraPrice?: SubscriptionMonthlyPrice;
  readonly devicesIncluded: readonly OpaqueId[];
}
interface PlanData {
  readonly episodes: Section<readonly PlanEpisodeView[]>;
  readonly gaps: Section<readonly PlanGapView[]>;
  readonly windows: Section<readonly PlanWindowView[]>;
  readonly denominators: Section<readonly DenominatorRowView[]>;
  readonly eras: Section<readonly EraRowView[]>;
}

// GET rules — F3 list and detail
type RuleStoredStatus = "active" | "imported_unverified" | "unknown";
interface RuleDerivedStates {
  readonly asOfMs: number;
  readonly superseded: boolean | null; // null = unknown
  readonly inEffect: boolean | null;
  readonly conflict: boolean | null;
}
interface RuleListItemView {
  readonly id: OpaqueId;
  readonly category: string;
  readonly storedStatus: RuleStoredStatus;
  readonly derived: RuleDerivedStates;
  readonly effectiveFromMs?: number;
  readonly effectiveToMs?: number;
}
interface RuleListData {
  readonly items: Section<readonly RuleListItemView[]>;
  readonly nextPage?: string;
}
interface RuleScopeView {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly sourceKind?: string;
}
type RulePredicateView =
  | { readonly op: "all" | "any"; readonly args: readonly RulePredicateView[] }
  | { readonly op: "not"; readonly arg: RulePredicateView }
  | { readonly op: "eq"; readonly field: string;
      readonly value: string | number | boolean };
interface RuleRateOverrideView {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  readonly usdMicrosPerMillionTokens: string; // validated canonical decimal
  readonly tierMinContextTokens: ScaledInt;
}
interface RuleValueView {
  readonly factorScaled?: ScaledInt; // 0 is an explicit free rule
  readonly when?: RulePredicateView;
  readonly rateOverrides?: readonly RuleRateOverrideView[];
}
type RuleEvidenceRef =
  | { readonly kind: "observation" | "boundary_evidence" | "interpretation";
      readonly id: OpaqueId }
  | { readonly kind: "unknown" }; // unrecognized kinds collapse, never passthrough
interface RuleDetailData {
  readonly id: OpaqueId;
  readonly category: string;
  readonly format: "modeltally.tariff-rule.v1" | "unsupported" | "invalid";
  readonly storedStatus: RuleStoredStatus;
  readonly derived: RuleDerivedStates;
  readonly scope?: RuleScopeView;
  readonly effectiveFromMs?: number;
  readonly effectiveToMs?: number;
  readonly recordedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly supersedes?: OpaqueId;
  readonly corrects?: OpaqueId;
  readonly value: Section<RuleValueView>;
  readonly evidence: Section<readonly RuleEvidenceRef[]>;
  readonly approvalCommand?: string;
  readonly approvalDryRunCommand?: string;
}

// GET status — F5; every section is its own typed envelope
type StatusSectionName = "source" | "sidecar" | "identity" | "catalog" |
  "ingest" | "observations" | "retention" | "launches" | "generations" |
  "counts";
interface SourceStatusData {
  readonly sourceLabel: string;
  readonly schemaGate: "passed" | "not_checked";
}
interface SidecarStatusData {
  readonly layout: "current";
  readonly sizeBytes?: ScaledInt;
  readonly deviceId?: OpaqueId;
  readonly integrityCheck: "pass" | "fail" | "not_checked";
  readonly foreignKeyCheck: "pass" | "fail" | "not_checked";
}
interface DeviceSeenView {
  readonly deviceId?: OpaqueId;
  readonly origin: "local" | "imported" | "mixed" | "unknown";
  readonly sourceDeviceId?: OpaqueId;
  readonly localLabel?: string;
  readonly revisions: Count;
  readonly facts: Count;
  readonly outcomes: Count;
  readonly launches: Count;
  readonly firstActivityMs?: number;
  readonly lastActivityMs?: number;
}
interface SubscriptionLabelView {
  readonly provider: string;
  readonly tier: string;
  readonly planVersionId?: OpaqueId;
  readonly localLabel?: string; // local declaration, never stored/exported
  readonly localOwnerLabel?: string;
}
interface IdentityStatusData {
  readonly installationInitialized: boolean;
  readonly installation?: { readonly deviceId: OpaqueId;
    readonly localLabel?: string };
  readonly subscriptions: readonly SubscriptionLabelView[];
  readonly devices: readonly DeviceSeenView[];
}
interface CatalogSnapshotView {
  readonly id: OpaqueId;
  readonly sourceKind: "go" | "zen" | "modelsdev";
  readonly fetchedAtMs: number;
  readonly lastSeenAtMs?: number;
  readonly counts: { readonly models: Count; readonly rates: Count;
    readonly multipliers: Count };
  readonly trustState: "trusted" | "archived" | "unknown";
  readonly freshness: Freshness;
}
interface CatalogStatusData {
  readonly snapshots: readonly CatalogSnapshotView[];
}
interface CatalogSnapshotDetailData {
  readonly snapshot: CatalogSnapshotView;
}
interface IngestStatusData {
  readonly cursorRowid?: ScaledInt;
  readonly watermark?: string;
  readonly lastStateUpdateMs?: number;
  readonly lastFullResyncMs?: number;
  // No changeFlags: change flags are not stored and not projected.
}
interface CatalogObservationView {
  readonly id: OpaqueId;
  readonly kind: string;
  readonly sourceKind: string;
  readonly status: "success" | "failed" | "partial" | "unavailable";
  readonly completeness: "complete" | "partial" | "unknown";
  readonly httpStatus?: number;
  readonly observedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly payloadState: "present" | "evicted" | "missing" | "unknown";
  readonly payloadExpiresAtMs?: number;
}
interface InterpretationView {
  readonly id: OpaqueId;
  readonly observationId: OpaqueId;
  readonly interpreter: string;
  readonly interpretedAtMs?: number;
  readonly inventoryStatus: "complete" | "partial" | "unknown";
  readonly pricesStatus: "complete" | "partial" | "unknown";
  readonly attributesStatus: "complete" | "partial" | "unknown";
}
interface ResidualObservationView {
  readonly observationId: OpaqueId;
  readonly accountScope: string;
  readonly kind: string;
  readonly observedAtMs: number;
  readonly windows: readonly ResidualWindowView[];
  readonly payloadState: "present" | "evicted" | "missing" | "unknown";
  readonly payloadExpiresAtMs?: number;
}
interface ObservationsStatusData {
  readonly catalogObservations: readonly CatalogObservationView[];
  readonly interpretations: readonly InterpretationView[];
  readonly residualObservations: readonly ResidualObservationView[];
}
interface RetentionStatusData {
  readonly payloadMaxBytes?: ScaledInt;
  readonly payloadTtlMs?: ScaledInt;
  readonly payloadBudgetBytes?: ScaledInt;
  readonly rawDataDays?: ScaledInt;
  readonly observerCommittedMarkerCap?: ScaledInt;
  readonly payloadExpiries?: readonly { readonly id: OpaqueId;
    readonly expiresAtMs?: number }[];
  // absent settings/expiries are omitted, never zero
}
interface LaunchView {
  readonly runId: OpaqueId;
  readonly deviceId?: OpaqueId;
  readonly anchor?: string;       // validated launch-anchor code
  readonly source?: string;       // validated launch-source code
  readonly launchedAtMs?: number;
  readonly heartbeatAtMs?: number;
  readonly closedAtMs?: number;
  readonly refreshStatus?: string; // validated launch refresh-status code
  readonly covered: boolean | null;
}
interface LaunchesStatusData { readonly launches: readonly LaunchView[]; }
interface GenerationCountView {
  readonly stamp: string; // validated normgen-* or pricegen-* stamp
  readonly rows: Count;
}
interface GenerationsStatusData {
  readonly normGenerations: readonly GenerationCountView[];
  readonly priceGenerations: readonly GenerationCountView[];
}
interface ProviderCountView {
  readonly provider: string;
  readonly fullFacts: Count;
  readonly partialFacts: Count;
  readonly unpricedRevisions: Count;
}
interface CountsStatusData {
  readonly revisions: Count;
  readonly pricedByProvider: readonly ProviderCountView[];
  readonly pricingAttempts: Count;
  readonly populations: readonly {
    readonly code: "revisions" | "full_facts" | "partial_facts" |
      "unpriced_revisions" | "pricing_attempts";
    readonly count: Count;
  }[];
}
interface StatusSectionMap {
  source: SourceStatusData;
  sidecar: SidecarStatusData;
  identity: IdentityStatusData;
  catalog: CatalogStatusData;
  ingest: IngestStatusData;
  observations: ObservationsStatusData;
  retention: RetentionStatusData;
  launches: LaunchesStatusData;
  generations: GenerationsStatusData;
  counts: CountsStatusData;
}
type StatusSummaryData = {
  readonly [K in StatusSectionName]: Section<StatusSectionMap[K]>
};
type StatusSectionResult = {
  [K in StatusSectionName]: { readonly section: K;
    readonly result: Section<StatusSectionMap[K]> }
}[StatusSectionName];
type StatusDetailResult = { readonly section: "catalog";
  readonly id: OpaqueId; readonly result: Section<CatalogSnapshotDetailData> };
type StatusResponseData = StatusSummaryData | StatusSectionResult |
  StatusDetailResult;

// GET transfer — F6
interface ArtifactSummaryView {
  readonly id: OpaqueId;
  readonly kind: "envelope" | "report";
  readonly label: string; // generic/allowlisted label, never a path or filename
}
interface ExportPreviewView {
  readonly deviceId?: OpaqueId;
  readonly counts: readonly { readonly entity: string; readonly count: Count }[];
  readonly cursor?: string;
  readonly previewAtMs: number;
  readonly payloadChecksum?: string;
  readonly exportCommand?: string;
}
interface ImportPreviewView {
  readonly schemaVersion: 2 | 3;
  readonly sourceDeviceId: OpaqueId;
  readonly cursor?: string;
  readonly exportedAtMs?: number;
  readonly counts: readonly { readonly entity: string; readonly count: Count }[];
  readonly importCommand: string;
}
interface ImportReportView {
  readonly sourceDeviceId?: OpaqueId;
  readonly cursor?: string;
  readonly imported?: readonly { readonly table: string; readonly count: Count }[];
}
interface TransferSummaryData {
  readonly artifacts: Section<readonly ArtifactSummaryView[]>;
  readonly exportPreview: Section<ExportPreviewView>;
}
type TransferResponseData =
  | TransferSummaryData
  | { readonly section: "export"; readonly result: Section<ExportPreviewView> }
  | { readonly section: "import"; readonly id: OpaqueId;
      readonly result: Section<ImportPreviewView> }
  | { readonly section: "report"; readonly id: OpaqueId;
      readonly result: Section<ImportReportView> };
```

Section rules for these shapes:

- Unknown or not-applicable fields inside a section's `data` are omitted and
  explained by that section's nonempty `unknown[]` (or by a top-level
  `unknown[]` when the section itself is `unknown`); they are never encoded
  as zero, `false`, empty arrays or invented strings. A `partial` section
  has usable `data`; a section with no usable data is `unknown` and omits
  `data`.
- For status, no `section` requires all ten summary sections; `section=<name>`
  requires only that named section; `section=catalog&id=<snapshotId>`
  requires the catalog detail result. Diagnostics are read-only and bounded:
  integrity/foreign-key summaries are only `pass`/`fail`/`not_checked`, never
  raw SQLite output; an uninitialized installation sets
  `installationInitialized: false` without creating a device id.
- For transfer, summary requires `artifacts` and `exportPreview`;
  `section=import|report` require the selected artifact's preview/report
  section. A selected artifact's validation failure is that section's
  `unknown` with the specific `error.code` from F6; no `data`, `counts` or
  `importCommand` is shown for an invalid/unknown artifact. An unselected
  artifact request is `not_found`; with no launch artifacts at all the
  summary is a known empty `artifacts` list with no synthetic
  `not_recorded` (that reason, without error, marks only genuinely
  absent inputs such as an export preview without a device id).
- Transfer artifact IDs (`artifactId`) use the stricter F6 launch-ID
  pattern `^[a-z][a-z0-9_-]{0,31}$` and are unique across `--transfer` and
  `--report`. `label` is a fixed generic display label derived from the
  validated ID/kind, never a filename or path. Selected files are read once
  at startup (`.json`, existing regular file, size cap) and never re-read
  per request; only the parsed summary enters the DTO.
- Payload entity and report table names are allowlisted to the real
  export/import table names (plus `<table>_dropped_existing_snapshot`
  counter keys in reports): an unknown entity name in an envelope is
  `artifact_invalid`, an unknown table name in a report is dropped and
  makes the section `partial`. `cursor` must match
  `^[A-Za-z0-9_-]{1,128}$`; an envelope with a checksum-valid but
  inadmissible cursor is rejected whole (`artifact_invalid`), and an
  inadmissible report cursor is a dropped field. Arbitrary payload
  keys are never echoed into counts/links.
- Commands in DTOs are assembled by the server from fixed templates with
  validated IDs and generic `--sidecar`/`--db`/`<file>` placeholders. If a
  dynamic value fails validation, the command is omitted; no command echoes
  a path or raw input.

---

## 5. Task statement

Deliver a read-only forms application with the DTO contract above:

1. Serve the nine routes in §2.3 for one sidecar, using read-only database
   access and the loopback transport in §2.2.
2. Reuse `computeHostRecommendations`, `buildTariffReport`,
   `reconcileWindows`, `windowPace`, `comparePlanEras`, the priced-facts
   and snapshot readers, and the export/verification helpers. Project them
   on the server without a side-effecting RPC or command. No forms request
   fetches provider data, resolves keys, re-evaluates the gate or reprices
   stored facts. F1 uses persisted quota observations; passive
   `QuotaIndicatorState` projections are for a future adapter only.
   Report assembly currently embedded in CLI handlers (facts/windows/
   denominators selection for `report`/`reconcile`, era comparison for
   `compare`, host-input parsing for `recommend`, tariff report assembly
   and export/import envelope handling) moves into pure core/read modules
   that both the CLI and the forms server call; the CLI keeps argument
   parsing and printing, and the forms package does not import CLI code.
3. Render every value through the §4 rules: strings for money/percent,
   explicit provenance, partial/unknown never known, no raw text/secrets.
4. Keep writes in the CLI: `tariff approve`, `catalog trust`, `plan set`,
   `import`, `export`, `backup`, `delete-all`. The GUI only displays
   command templates and preconditions.
5. Fail honestly: unsupported layout, missing sidecar or source, incomplete
   catalog and blind windows each produce their own state, not a generic
   spinner.

Non-goals: implementation in this issue; network-exposed or remote forms
in v1; migrations and legacy layouts; a second writer; enforcement
controls, model switching, editing OpenCode config, a task-class
classifier, a new burn-rate predictor, or charts that need uncollected
history. F4 only projects the existing labelled window pace estimate.

### 5.1 Suggested delivery slices (guidance)

§5.1 is guidance: a suggested delivery order, not a second contract. G1–G13
and the per-form criteria in §6 remain normative. Each slice is
independently testable and leaves `npm.cmd run verify` green; no slice
starts the next form's UI before the shell and DTO exist.

1. Shell: read-only loopback server, `GET /api/v1/status` source/sidecar
   sections, DTO envelope/sections, value types and message table, no-write
   and origin tests.
2. F1: persisted windows, reconciliation, spend and fact detail on existing
   core reads.
3. F5 data status and F2 model card.
4. F4 plan/windows/limits and F3 rules (read-only; commands as text).
5. F6 export/import preview and report, with launch-selected allowlisted
   artifacts.
6. Separate hardening pass: redaction hostile fixtures, no-write
   verification, accessibility/keyboard pass and unsupported-layout paths.

A human reviews the DTO contract, redaction code and the read-only boundary
before merge; model choice or effort level does not replace that review.

---

## 6. Acceptance criteria

Global:

- G1. Every DTO value of money or percent is a string with a unit; a test
  rejects numeric values and allowance amounts missing their quantity unit,
  plan version or applicable kind.
- G2. At every envelope (outer response or section): `known` carries `data`
  (a successful empty list included) and omits `unknown`/`error`; `partial`
  carries usable `data` and nonempty `unknown`; `unknown` carries nonempty
  `unknown[]` with a reason for each dimension and omits `data`. Only failed
  requests, reads and validations have `error`, alongside reason
  `request_failed`; absent sources/evidence/incomparable scope use
  `unknown[]` without `error`. The outer envelope aggregates only the
  required sections (§4.1); unrequested sections are not unknown. No
  incomplete measure is named `total`.
- G3. Each measure has explicit or applicable inherited provenance.
  Removing a required pricing snapshot makes a rate/share unknown, not
  zero; a stored exact cost can remain known with unavailable snapshot
  detail called out. Mixed aggregates do not claim one input's stamps.
- G4. DTOs, rendered pages and copied commands obey §4.5. A hostile
  fixture covers raw text, paths, credentials, source URL queries, nested
  JSON and unexpected identifiers/notice params, including error paths.
- G5. Standalone v1 reports "No source" for host limits and does not
  synthesize `host-limits`. With a future passive input or a DTO fixture,
  the projection preserves `source: "host-limits"` and
  `reason: "host_limits_unjudged"`, and the renderer labels it as an
  approximation.
- G6. Standalone v1 shows host eligibility as unreported. When a future
  adapter or fixture supplies the relevant host catalog, a model outside it
  appears host-restricted even on an empty model card; ModelTally privacy
  never upgrades it.
- G7. Untrusted snapshots and unverified rules are never styled as active;
  an archived snapshot card says "archived".
- G8. Standalone v1 never shows live remaining quota or strategy advice;
  it shows only timestamped quota observations, with passed resets and
  staleness indicated. For a future passive indicator projection or
  fixture, `indicatorView` governs hard-stale, reset and no-reset TTL
  handling; advice, if rendered, follows
  [pill-advisory-hint.md](pill-advisory-hint.md) without inventing composer
  context.
- G9. The app binds to loopback only, rejects foreign Host/Origin and
  cannot trigger an outbound call, including through a recovery handler.
  A server switch in a future host adapter cannot show late data from the old
  sidecar.
- G10. Unsupported database layout produces a clear error and no migration
  UI.
- G11. All routes are keyboard reachable, have one `h1`, landmark regions,
  visible focus, and pass WCAG 2.2 AA contrast; status is never color-only.
  Deep links and Back/Forward restore valid selectors; invalid ones are
  rejected without rendering their raw values.
- G12. Read endpoints are GET only (other methods, including HEAD, return
  405). Assert no write route exists and that reads cannot create/update a
  database, invoke commands, write files or contact the network; a missing
  sidecar/source file or parent directory is never created. Only the §4.6
  resource/selector combinations are accepted; direct API requests with
  malformed/repeated selectors fail safely without echo, syntactically
  invalid selectors are `invalid_selector`, missing valid entities are
  `not_found`.
- G13. Every view that aggregates device-scoped rows carries `coverage` and
  `provenance.devices` with one entry per known contributing installation
  (unknown attribution is explicit); an attributable imported row keeps its
  original device id; account coverage is never inferred from a device
  list and local labels are marked separately from stored data.

Per form:

- F1: a partial fact shows `knownSubtotal` plus unknown dimensions and
  contributes no quota share. The reconciliation row shows a range only
  with floor evidence. A ±2 pp verdict requires independently proven full
  coverage, comparable account/window scope and complete share inputs.
  Without independent proof, a v1 comparison is always `provisional`
  and contains no verdict, even if the device list looks complete; without
  comparable scope it shows separate values and no drift. Stored residuals
  are always labelled with their observation time; `residual_window.status`
  is projected only as a recognized safe code (`ok`) or `unknown`, never raw
  text or a coerced category. Fact detail is addressed by `factId` for
  priced/partial facts or `revisionId` for unpriced records; its tariff
  report exposes boundary/projection status, clock, `asOfMs` and resolved
  label without internal evidence intervals, and the audit command uses
  `--revision`.
- F2: free/paid/unknown is evaluated at the as-of date from the snapshot in
  effect; missing privacy attributes are listed and the classifier's group
  (including the reserved `ZDR<n>`) is rendered with the applied level
  (`UNK` denied by default) and policy source (demotion reasons are
shown only with the current recommendation); an ambiguous
  alias is shown ambiguous. Multipliers expose `factor_scaled` at scale
  10 000 (0 = explicit free) with their UTC days/windows or `date_from`
  condition; per-device outcome counts stay in expansion and use origin and
  fingerprints.
- F3: only an eligible rule (valid supported format, `storedStatus`
  `imported_unverified`, no active assertion superseding it) shows the
  approval command; approval appends one active assertion, and repeat
  approval is rejected. Stored free-form status text is never echoed raw;
  recognized stored status and independent tri-state derived states
  (`superseded`, `inEffect`, `conflict`) are distinct fields evaluated at
  `asOf`. Equal-authority conflicts show `unknown`; unresolved or date-only
  boundaries preserve missing dates or date-only precision.
- F4: an unattributed gap stays a gap; a counterfactual share is labelled and
  excluded from quota totals; a missing denominator makes that model's share
  unknown. `fixed` windows require positive `lengthMs`, `calendarMonthly`
  uses the UTC anchor without `lengthMs`; the cap share of monthly allowance
  and the percent of cap used are distinct measures. An all-history fallback
  has no spec, pace, reset or countdown.
- F5: every observation row shows completeness; payload contents are never
  rendered; retention expiry is shown as a date when recorded; integrity and
  foreign-key checks show only `pass`/`fail`/`not_checked`, never raw SQLite
  output. Each of the ten status sections is a typed envelope; a requested
  single section does not claim unrequested sections are unknown. The
  identity panel separates this installation from imported devices and
  marks local labels; an uninitialized installation does not create a
  device id. Diagnostic mode still serves the shell and status when the
  sidecar or source cannot be opened, with the corresponding safe error and
  no path.
- F6: export preview shows device fingerprint, counts, capture time and
  candidate checksum. Artifacts are selected only at launch via argv
  `--transfer <id>=<path>`/`--report <id>=<path>` with unique
  `^[a-z][a-z0-9_-]{0,31}$` IDs, existing regular `.json` files within
  64 MiB, read once at startup and never re-read per request; DTOs, pages
  and logs expose only generic labels and parsed summaries, never paths or
  raw filenames. A single section error-code taxonomy distinguishes
  missing, unreadable, invalid, checksum missing/malformed/mismatch,
  unsupported version and unsafe timestamp; valid v2 and v3 with verified
  checksums are accepted; unsupported version is refused before checksum
  checks; an invalid/unknown preview has no `importCommand`. An unselected
  artifact is `not_found`; no selected input at all is a known empty
  `artifacts` list, with `not_recorded` reserved for genuinely absent
  inputs (for example an export preview without a device id).
  A supplied report names the source device and reported counts, with no
  inferred preview match; invoked separately, CLI import leaves new
  snapshots archived and newly imported active rules unverified.

### 6.1 Test plan and fixtures

Tests use `node:test` and temporary files only under `Temp/opencode/`
(never a live sidecar or source DB); every created temporary directory
is removed after its test file finishes (`makeTempDir` after-hook in
`tests/helpers/temp.ts`), so a verify run leaves no `forms-*`
directories behind. Required fixtures and assertions beyond the G-list:

- Fixture sidecars: fresh empty current-layout; populated multi-device with
  local and imported rows; partial facts with unknown dimensions; stale
  catalog/observation with passed reset; explicit peak multiplier ×0;
  residual window with unrecognized status text; unpriced revision without
  a fact id; missing `device_id`; unsupported layout marker; missing
  sidecar and missing source; busy sidecar.
- DTO unit tests: every projector returns the §4.6 section envelopes for
  its resource, outer aggregation follows §4.1, the selector table rejects
  undocumented/unknown/repeated combinations, money/percent are strings
  with unit-specific narrow types (wrong unit/perUnit rejected),
  `known`/`partial`/`unknown` invariants hold at outer and section level,
  and every emitted code/key/param combination is registered in the
  message table (including no parameters for unknown dimensions). Factual
  regressions: explicit ×0 multiplier is a free rule; unrecognized
  `residual_window.status` maps to unknown; no floor evidence means no
  interval/range; unpriced detail never invents a `factId`; reserved
  `ZDR<n>` privacy group survives.
- Redaction: a hostile fixture puts prompts, titles, filesystem paths,
  API-key-like tokens, cookies, query strings, nested JSON, free-text
  reasons and unexpected ids/notice params into every source field that
  could reach a form, including error paths; assert serialized DTOs, HTML
  and copied commands contain none of those forbidden values/source-only
  keys, and that unknown codes/params collapse to generic messages.
- No-write: open a writable copy of a fixture sidecar and source in
  read-only mode, on real WAL fixtures (`journal_mode = WAL`, the
  production mode — fixtures are never switched to DELETE to hide
  recovery files); after every route and selector (valid and invalid)
  assert the database files' bytes/mtime are unchanged, no `.journal`
  or new database appears, and SQLite reports no changes. The only
  permitted new directory entries are SQLite `-shm`/`-wal` recovery
  files for WAL databases (§2.2), with `-wal` carrying no written
  frames (size 0 when present); assert only GET
  routes exist (all other methods including HEAD return 405), no outbound
  HTTP/socket call occurs (stub `http`, `https`, `net`, `fetch`), and a
  reachable-dependency/static check proves the forms package exposes only
  the read-only facade and imports neither CLI dispatch nor the
  recovery-capable RPC. A missing sidecar/source and its parent directory
  are not created.
- Startup/diagnostic: missing, unreadable, unsupported-layout and busy
  sidecar still serve the shell and status with the matching safe error
  codes and no paths, never an empty success; missing source or failed
  schema gate keeps readable sidecar sections available; no automatic
  retry loop.
- Transport: `Host`/`Origin` rejection, no CORS headers, `no-store`,
  framing denied, loopback bind only; direct API calls with malformed or
  repeated selectors fail without echo.
- F6: launch argv validation (duplicate/invalid IDs, non-`.json`, missing,
  non-regular, oversized or outside files rejected or confined to that
  artifact's safe error), files read once at startup (later file change
  invisible until restart), valid v2 and v3 envelopes, missing/malformed
  checksum, checksum mismatch, unsupported version, unsafe timestamp, and
  no path/filename in DTOs, HTML or logs; invalid preview has no
  `importCommand`; report has no inferred preview match.
- Identity config: valid `identity` section with version 1 and a required
  existing `planVersionId` matching provider/tier; invalid version/shape
  or unknown keys ignore the section; invalid or duplicate entries are
  ignored without order dependence; `identity_config_invalid` carries only
  a safe count; no interval fields accepted; labels never enter the
  sidecar or export.
- Accessibility checks for each route: one `h1`, landmarks, tab order,
  focus return after modal/Escape, status not color-only, contrast tokens;
  deep links and Back/Forward restore validated selectors and invalid raw
  values are never rendered.

---

## 7. Identity and deferred multi-installation exchange

Exchange between installations is deferred, but the identity model and the
few hooks that are expensive to add later are fixed now.

### 7.1 Three identity levels, never collapsed

1. **Installation** = one ModelTally identity (`meta.device_id`, an opaque
   ULID created with a timestamp and randomness). It is
   never derived from machine name, user name, MAC address or API key, and a
   backup restores it. A label such as "laptop" belongs to this level only.
2. **Subscription** = locally described by provider + tier + plan episode.
   That tuple describes terms and dates; it is not a globally unique
   subscription key or proof that two installations share an account.
   `residual_observation.account_scope` is an opaque source scope (today
   `opencode-go` on the CLI usage path), not an account identity. An owner
   can declare a subscription label locally without binding credentials.
3. **Owner** = a person or profile that owns one or more subscriptions. It is
   not a machine and not an account.

What exists today: level 1 explicitly, fragments of level 2 in `plan` /
`plan_version` / `account_scope`. An owner is absent from the data and is
never inferred from a device, a key or a catalog.

### 7.2 Lay in now

1. Keep `device_id` as the installation identity and `account_scope` as an
   opaque source scope. No owner or account table is added to the sidecar.
2. Validate a local-only `identity` config section now (approved direction
   in issue #39):

   ```ts
   interface IdentityConfigV1 {          // config key "identity"
     readonly version: 1;
     readonly installationLabels?: Readonly<Record<string, string>>; // key: device_id
     readonly subscriptions?: readonly { readonly provider: string;
       readonly tier: string; readonly planVersionId: string;
       readonly label: string; readonly ownerLabel?: string }[];
   }
   ```

   Parsed and validated in the config loader (`src/cli/config.ts`) before
   any DTO is built: `version` must be `1`; the section has closed keys only
   (unknown keys make the whole section invalid); labels are trimmed 1–64
   printable characters without control characters or newlines. A
   subscription entry requires `provider`, `tier` and a required
   `planVersionId` that exists locally and matches that provider/tier;
   interval fields are deliberately absent because the plan version owns
   the episode interval. An invalid section is ignored as a whole (notice
   `identity_config_invalid` with a safe count); an invalid entry or an
   entry whose plan version is missing/mismatched is ignored individually
   without contributing a label, and all duplicate entries for the same
   provider/tier/plan version are ignored together so the result never
   depends on order. Unknown device ids/plan versions stay inert rather
   than causing another assignment or interval guess. The notice never
   includes the invalid value; the UI shows "no local label"/"no owner
   label". An unmapped device or episode is unlabelled; this section lives
   in config, never in the sidecar or an export.
3. Require these DTO fields on every view that aggregates device-scoped
   rows: `provenance.devices` (per-device `origin` and, for imported data,
   `sourceDeviceId` when known) and `coverage`. Identifiers stay opaque
   strings; only the UI shortens them.
4. Labels never travel. Export carries the device id of the exporting
   sidecar in its envelope and may carry several original devices in
   rows. It already carries plan/version data and residual scopes, but
   no owner declarations or verified account identity.
5. Decide that any future exchange reuses the versioned envelope and the
   idempotent import, and never applies last-write-wins to immutable facts.

### 7.3 Deferred

Non-loopback listeners, authentication, TLS and sync; owner/account tables; a
global account registry; machine fingerprints; automatic trust of imported
data; a `device rotate` command; any new write command. A cloned sidecar
carries the same `device_id`, so a backup is restored rather than merged; the
rotate decision is the owner's.

These hooks avoid a storage change for the forms: `device_id` already
exists on revisions, sessions, user messages, outcomes and launches; facts
carry it through their revision and nullable rows can remain unattributed.
`account_scope` and `plan_version_id` keep scope and episode separate.
Version the local config, DTO and transfer envelope independently. Same-major
DTO consumers can ignore unknown optional fields for display without
passing them through; this does not relax the server's allowlist or change
the pill's stricter wire validator. Future sync or verified account identity
may require a separate design. The single-layout storage policy still
applies: no general migration or legacy-layout support.

Where it shows: F5 gets an "Installations and subscriptions" panel (device
fingerprint, local label or "no local label", this installation vs imported);
F1 shows coverage chips; F6 shows the envelope device fingerprint and the
import's `sourceDeviceId`. The HMAC secret and any API key are never shown.
