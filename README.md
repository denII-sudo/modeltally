# ModelTally

Model usage accounting and quota-aware model selection for OpenCode.

ModelTally records how local coding sessions actually spend model
allowances and money across providers (OpenCode Go subscription,
Console/Zen balance, BYOK API keys, other subscriptions, free and
local models), prices that usage from versioned catalog snapshots,
and turns the owner's own practice into per-task-class recommendations
for which model and variant to use next.

Status: phase-0 vertical slice implemented — domain money/token/
identity/plan types, storage port, OpenCode V2 schema-gated reader,
append-only ingest, catalog snapshots (Go/Zen/models.dev), pricing,
reconcile, plan windows/residual, entitlement eras (free period vs
paid subscription comparison via `compare`), versioned export
envelope and a CLI
(`doctor|ingest|catalog|price|plan|reconcile|report|compare|signals|sync|export|import|backup|delete-all|journal|outcome|recommend`).
Pill diagnostics: `npm run diagnose:pill` executes the Psychoscript GUI
window half against a fake host and reports whether the composer pill
registers, stays hidden until a source answers, and which label/rows it
would show (no sidecar or network access).
Live `/usage` reconciliation needs a Go API key from an
environment variable — `MODELTALLY_GO_API_KEY` by default, or the
name configured as `apiKeyEnv` in config (config supplies the
variable name, never the secret; a configured name replaces the
default — one exception: the legacy double-T spelling
`MODELTTALLY_GO_API_KEY`, if configured, is normalised to the
canonical name and never read as-is). If that variable is unset or empty, the OpenCode
credential store is tried, but only for the default endpoint and
when a source database path is available. An OpenCode plugin (quota gate) is in
`packages/opencode-plugin/` — see the Plugin section below. A desktop
GUI quota pill is included; a TUI surface is not yet implemented.

## Principles

- OpenCode's own database is a read-only source. ModelTally keeps a
  separate SQLite sidecar built from it. Derived data can be rebuilt
  from the source; historical snapshots, manual outcomes and residual
  observations are backed up and exported instead of being assumed
  disposable.
- Money is not one thing. Subscription price per month, Go allowance
  units, list prices per token and balance dollars are stored
  separately and never silently converted into each other.
- Prices are historical facts: every computed cost references the
  catalog snapshot, pricing generation (`pricegen-*`) and plan
  version in effect at message time. Recomputation appends new
  rows, never rewrites them. (The storage layout itself has exactly
  one current form — no schema versions or migrations.)
- Missing data stays visibly missing: unknown models, unknown prices
  and estimated (non-observed) subscription remainders are labelled
  as such instead of becoming zeroes.
- Recommendations are read-only by default. ModelTally does not write
  to the user's OpenCode configuration; applying a recommendation is
  an explicit owner action (the plugin does not apply them either).
- Quality profiles start small: external benchmarks are only priors;
  the owner's verified outcomes per task class are the main signal.
  Learning starts at 2 verified outcomes per key (shadow/advise
  first), with recency decay and a capped effective sample.

## Planned shape

- Core library (no OpenCode Plugin API imports): catalog snapshots,
  pricing engine, plan/window/residual model, decision journal.
- Adapters: OpenCode database reader, catalog fetchers, CLI, and
  the OpenCode plugin in `packages/opencode-plugin/` (depends on
  the core, never the reverse).
- Fixed layout, pipeline and invariants: [docs/architecture.md](docs/architecture.md).

## Language and compatibility

- TypeScript for all product code: one language for the core, CLI
  and the OpenCode plugin, so the plugin can import the core
  in-process instead of calling an external interpreter.
- Node 26 is pinned for development and CI (`engines`, `.nvmrc`).
  `node:sqlite` options (read-only, timeouts) are verified on
  Windows and Linux before coding against them.
- SQLite access sits behind a storage port; the domain never
  depends on a specific driver.
- Only OpenCode V2 APIs and schemas are supported; the reader
  fails explicitly on unknown schemas instead of returning zeroes.
- Python is welcome for ad-hoc analysis outside the product, but
  is not part of the shipped runtime.

## Known limitations (phase 0)

- A message with an unpriceable token kind (e.g. TTL-banded
  cache-write with no single rate) prices partially: known kinds
  are priced exactly, unknown kinds are listed explicitly, and the
  known sum never enters quota or totals as a message price (see
  `docs/research/partial-pricing.md`). Cache TTL split, batch flags,
  service tier and grounding charges are not recorded in the source
  database; interactive local messages are assumed non-batch /
  standard tier.
- Deleted source usage rows are revoked on every non-dry-run ingest;
  an empty-source guard prevents accidental mass revocation. Staged
  session reverts mask their inactive tail from signal attribution
  without setting `revoked_at`; if commit deletes those source rows,
  the next ingest revokes them. Revoked usage stays in quota facts
  because the provider already billed it.
- Custom provider endpoints whose ID differs from the catalog key
  price as unknown until an explicit alias is configured
  (`providerAliases` in the config file).
- Automatic signals are failure-only in v1 (repeat request,
  rework marker, majority tool errors; auto_steps deferred pending
  calibration) and carry no task class yet; untagged automatic
  outcomes are surfaced separately (`untaggedFailures` in
  `recommend` output, counting failures, successes and total)
  instead of being silently dropped by a `--task-class` filter,
  and by themselves they do not create per-class `advise` groups
  (the aggregate is diagnostic). Compaction and revoked assistants
  are excluded from attribution, while old automatic outcomes on
  them are retracted; every user row remains a turn boundary, with
  empty/malformed text represented by empty features and counted as
  an anomaly. Per-class blocking by automatic signals is not claimed
  until they carry a real task class (owner decision).
- Recommendations apply privacy eligibility on top of the host's
  own model restrictions (workspace/app settings, policies —
  never duplicated here): each used model is classified from its
  newest catalog snapshot into `ZDR+`/`ZDR<n>`/`ZDR-`/`TRN`/`UNK`
  (retention × training); per-group levels are configurable via
  the `privacy` config section (CLI) or plugin option, denied
  groups are returned separately as `deniedGroups`. See
  `docs/architecture.md`.
- Entitlement eras (free period vs paid): record episodes with
  `plan set --kind free_period --effective-from/--effective-to ...`;
  the pricing-time stamp wins, and reports resolve still-
  unattributed facts by timestamp+provider, so backdated episodes
  cover already-priced history. Facts priced before the first
  snapshot or outside every episode stay `unknown`.
- `raw_data` retention is unbounded (no rotation yet); back up the
  sidecar with `modeltally backup --out <file>` before experiments.

## Plugin (quota gate)

`packages/opencode-plugin/` is an OpenCode **server plugin** that
watches Go quota before primary model calls and, by mode, warns,
blocks, or only observes. Design and spike:
[docs/research/plugin-enforce.md](docs/research/plugin-enforce.md).

Install: build the repo (`npm.cmd run verify`), then add one entry
to your global OpenCode config (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "plugins": [{
    "package": "C:/path/to/modeltally/packages/opencode-plugin",
    "options": { "mode": "observe" }
  }]
}
```

Verify with `opencode plugin list` (shows `modeltally`); disable by
removing the entry or adding `"-modeltally"`. Host baseline:
OpenCode **2.6.1** (`SUPPORTED_HOST_VERSION`); newer 2.x hosts
are accepted (the owner's Desktop **2.6.4** was smoke-checked for the pill
and RPC, not for every lifecycle path), older or incompatible versions load
the plugin inert (status tool reports the drift, calls are unaffected).

Product surface: observation. `observe` is the default (no session
actions; journal, composer pill and read-only status only). `warn` (keyed
session entry + model-facing note + one synthetic notice per distinct
warning state) and `block` (aborts before dispatch at the block threshold)
are **experimental enforcement**: they are accepted only with
`experimentalEnforcement: true`; otherwise the plugin runs in `observe`
and status reports `forcedObserve`. `off` disables gate hooks. Every mode
journals evaluations, and unknown quota data always fails open. Observer
collection (`observationEnabled`) and recommend/outcome learning are also
experimental and off by default.

**Activation stop-point:** start in `observe`. Enable `warn` or
`block` only after the client checks in [§4.4](docs/research/plugin-enforce.md#44-pre-activation-verification-prerequisites-gate-high-3med)
pass or the owner accepts the limits in writing. An observe smoke
does not satisfy §4.4. Plugin state lives in the XDG state dir
(`~/.local/state/modeltally/`): `usage-cache.json` and the
`gate-evaluations.jsonl` journal — deletable, never sidecar data.
By default the plugin writes nothing to the sidecar. With
`observationEnabled: true` it writes only through the narrow observer
port (launches, heartbeats, structural events); it never writes prices,
plans or gate decisions. Its `modeltally_status` tool reports the
cache-only `wouldDecision`, the mode's `decision`, the last recorded
hypothetical decision in observe mode, the journal summary and recommend
groups read-only.

On OpenCode Desktop the plugin also shows a quota pill above the
composer (5h and weekly remaining bounds as digits; register the
plugin in your **global** config — the desktop host only discovers
GUI parts from there, and a server restart is needed after adding
the gui export to an already-running plugin). Display options:
`indicatorStyle` (`"digits"` default, `"off"` hides the pill),
`indicatorPollSeconds` (10–600, default 30), and
`indicatorHostFallback` (opt-in host-limits fallback, default
false). The pill never fetches quota itself; it renders the
server's cache-first indicator state: a fresh cached snapshot
serves with no fetch, and only when no usable snapshot is cached
(missing or hard-stale) the server runs one bounded recovery
fetch, at most once per 60 seconds.

## Web forms (read-only)

A local, read-only web UI for quota/spend, model cards, plans, rules,
data status and transfer previews:

```powershell
modeltally forms serve --sidecar <sidecar-db> --db <opencode-db> [--port N]
```

- `--sidecar` is always the ModelTally sidecar database; `--db` is the
  OpenCode source database (never the sidecar). The server binds
  `127.0.0.1` only, prints its origin URL, and stops with Ctrl+C
  (on Windows the console Ctrl+C is captured as SIGINT/SIGTERM).
- `--port` defaults to `0` (OS-assigned free port). The browser cannot
  choose paths or another server; all writes (approval, trust, import,
  export, backup) stay explicit CLI operations.
- Accessibility: hash deep links restore validated views on
  Back/Forward, every route is keyboard reachable with visible focus,
  status is always conveyed in text (never color alone), and there
  are no modal-only paths to data.
- Optional transfer previews: repeatable
  `--transfer <id>=<path>` (a v2/v3 export envelope `.json`) and
  `--report <id>=<path>` (a CLI import success report `.json`). Ids are
  unique across both flags and match `^[a-z][a-z0-9_-]{0,31}$`. Files
  must be existing regular readable `.json` files up to 64 MiB and
  are read once at startup (restart the server to pick up changed
  files); the UI never uploads, downloads or writes files.

## License

MIT. See [LICENSE](LICENSE). Third-party components, if copied in
the future, keep their own notices; components without a license and
copyleft components are treated as specifications to reimplement,
not as code to copy.
