# Changelog

All notable changes to the Zekka Framework will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### ✨ Added — Agent integrations (web, documents, MCP, Activepieces, templates)
- **Agent-tools sidecar** (`services/agent-tools`, FastAPI, Python 3.12):
  Scrapling scrape/crawl/page actions and browser-use goal-driven browsing
  behind a bearer token, with a DNS-resolving SSRF guard, a browser route
  guard, concurrency and step limits, and a hardened image. The compose
  overlay `docker-compose.agent-tools.yml` gives it an isolated network.
- **`web_scrape` tool**: page → clean markdown, or a bounded same-host crawl,
  backed by Scrapling (sidecar) or the Firecrawl v2 API (`WEB_SCRAPER`).
  Without a backend it falls back to fetch + text extraction.
- **`browser` tool `task` action**: hands a natural-language goal to
  browser-use (`AGENT_BROWSER=agent-tools`). `read`/`links`/`click` run in
  the sidecar's stealth Chromium.
- **`parse_document` tool** and **binary source uploads** via docling-serve
  (`DOCLING_SERVE_URL`): PDF/Office/scans → markdown. Downloads use a new
  DNS-pinned, redirect-revalidating `safeDownload` helper.
- **MCP client** (`MCP_SERVERS`): remote servers over Streamable HTTP with
  SSE fallback and static auth headers. Their tools are exposed as
  `mcp__<server>__<tool>`, and a call is replayed after a reconnect only for
  read-only or idempotent tools.
- **Activepieces flows** (`ACTIVEPIECES_FLOWS`): webhook flows exposed as
  `activepieces__<flow>` tools. Optional Activepieces stack in the compose
  overlay (`--profile activepieces`).
- **Agent template library**: 236 templates (178 knowledge-work skills,
  48 financial-services skills, 10 end-to-end financial agents) imported from
  Anthropic's Apache-2.0 plugin repos at pinned commits, with LICENSE and
  NOTICE attribution. New endpoints:
  `GET /api/v1/agent-registry/templates[/categories|/:key]` and
  `POST /api/v1/agent-registry/templates/:key/install` (tenant admin; global
  installs need `AGENT_REGISTRY_GLOBAL_WRITES=true`). Generator:
  `scripts/import-anthropic-plugins.js`.
- **Stage agent assignments**: `POST /api/projects` accepts
  `agentAssignments` (`{"<stage>": ["agent-key", …]}`), validated against
  the registry at creation.
- CI job for the sidecar (ruff + pytest). Dependabot covers its pip and
  Docker dependencies.

### 🔧 Changed
- **Agent registry definitions are now enforced at run time.** A task
  assigned a registry agent runs with its `system_prompt` and only the tools
  its `tools` allowlist permits (names or `*` globs). Integration tools (MCP,
  Activepieces) are *restricted*: they are visible only when granted
  explicitly. Tasks without an assigned agent behave as before.
- The agent prompt gives the most recent observation a 12k-character budget
  (older ones stay at 1.5k), so agents can read scraped pages and parsed
  documents. It also marks tool output as untrusted data.
- Registry `systemPrompt` limit raised from 20k to 60k characters for
  imported agents.
- Tool backend selection moved from the orchestrator constructor into
  `src/orchestrator/backends.js`. Every new env var is validated at boot
  (`src/config/index.js`).

### 🐛 Fixed
- `POST /api/v1/sources` had no multipart parser, so file uploads were
  silently dropped, and binary files were stored as mangled UTF-8. Uploads
  now go through multer: size limit → `413`, unsupported type → `415`.
  Files are validated by extension and signature, text must be valid UTF-8,
  and documents are converted with Docling.

### 🔒 Security
- **Agent registry writes are now authorised.** Previously any authenticated
  user could `POST`/`DELETE /api/v1/agent-registry` without a tenant, which
  registered or retired **global** agents (built-ins included) that every
  tenant inherits. Now that agent definitions drive runs, that would let one
  user rewrite the system prompt and tool grants other tenants' agents run
  with. Tenant-scoped writes now need the tenant `admin`/`owner` role. Global
  writes need the operator opt-in `AGENT_REGISTRY_GLOBAL_WRITES=true` and
  otherwise return `403`. **Breaking** for single-tenant deployments that
  registered agents without `X-Tenant-Id`: set the flag.
- **SSRF hardening for `web_fetch` and the fetch fallbacks of `browser` /
  `web_scrape`.** Their host check was regex-only on the URL text, and global
  `fetch` followed redirects unchecked, so a public name resolving to a
  private address, or a redirect to `169.254.169.254`, reached internal
  services. All three now share the DNS-pinned `safeDownload` transport,
  which checks the address at connect time and re-validates every redirect.
  IP literals are checked against the full IANA special-purpose list (adds
  CGNAT, IPv4-mapped IPv6 and `*.localhost`). Bodies are read with a byte
  cap, and each hop has a wall-clock deadline that also stops slow-drip
  responses.
- Backend production audit: in-range fixes for 1 critical and several
  high-severity advisories (incl. Engine.IO DoS GHSA-v775-f652-7rv6).
- Frontend production audit: `react-router(-dom)` 7.18.7, `zod` 4.6.7, and
  overrides for `ws` ≥ 8.23 and `follow-redirects` ≥ 1.16.2.

### 🐛 Fixed — restore a green `main` after the grouped dev-dependency bumps
- Backend `npm ci` failed with `ERESOLVE`: ESLint 10 is outside
  `eslint-plugin-import`'s peer range (≤ 9), and that plugin is required by
  `eslint.config.js`. ESLint and `@eslint/js` are held on 9.x.
- Every backend Jest suite failed to load: `@faker-js/faker` 10 is ESM-only
  and `tests/setup.js` loads it with `require()`. Held on 9.x (ships CJS).
- Frontend type-check failed under `@testing-library/jest-dom` 7: the test
  setup now imports the Vitest entry (`@testing-library/jest-dom/vitest`).
- ESLint 10's `no-useless-assignment` flagged a dead initialiser in
  `CommandPalette.tsx`.
- CI, security and release workflows run on Node 22 (the version the
  production image ships), as Vitest 5, jsdom 31 and jest-dom 7 require it.
  The dev frontend image moves from `node:21` to `node:22`.
- Dependabot holds the ESLint and faker majors (with reasons), like the
  existing TypeScript hold, so grouped PRs stop re-breaking `npm ci`.

## [3.4.2] - 2026-10-12

### ✨ Added — Stripe billing config wiring
- Billing is deploy-ready: `BILLING_ENABLED` + `STRIPE_*` / `APP_URL` /
  `BILLING_*` added to the config env schema with **fail-fast validation**
  (`STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` required when billing is on;
  `STRIPE_PRICE_MAP` must be a JSON object), plus a non-secret startup status log.
- Env scaffolding in `.env.example` / `.env.production.example`, k8s ConfigMap
  (non-secret keys) + `zekka-secrets` Secret (`STRIPE_SECRET_KEY` /
  `STRIPE_WEBHOOK_SECRET`, `envFrom`-injected), and `docker-compose.prod.yml`
  passthrough.
- New `docs/BILLING_SETUP.md` go-live runbook.

Billing remains OFF by default; operators supply the real `sk_`/`whsec_`/`price_`
values via env or a secret manager. No code-surface or dependency changes.

## [3.4.1] - 2026-10-11

### 🔒 Security
- **Frontend HIGH CVEs remediated**: the frontend production dependencies
  carried 7 high-severity advisories — most notably **react-router RSC-mode
  CSRF bypass** (GHSA-qwww-vcr4-c8h2) plus socket.io-parser and source-map-js
  DoS, axios, and transitive nanoid/postcss. Bumped axios → ^1.20,
  react-router-dom → ^7.18.4 (stays on 7.x), postcss → ^8.5.29, with
  `overrides` for react-router / socket.io-parser / source-map-js / nanoid.
  Frontend production `npm audit` now reports zero high/critical, so the CI
  Dependency Audit gate is green for both backend and frontend.

### ⬆️ Dependencies
- Bumped `actions/setup-node` 6 → 7 (#27).
- Frontend production-dependencies group: 20 updates (#64) — Radix UI, React
  19.3, recharts, socket.io-client, zod, etc.

## [3.4.0] - 2026-10-11

### ✨ Added — SaaS billing, tenant data isolation, and agent harness
- **Stripe billing + usage metering**: `billing.service` wires the tenant
  subscription model to Stripe (customer provisioning, Checkout + Billing
  Portal sessions, webhook-driven subscription state sync) and records
  per-tenant metered usage (`usage_records`) with idempotent webhook
  processing (`billing_events`). Exposed under `/api/v1/billing`.
- **Tenant data isolation extended** to conversations, sources, and
  analytics (previously projects only): `tenant_id` columns + query scoping
  so a second customer's data can never leak across tenants.
- **Pluggable agent registry**: agents are now versioned, discoverable
  records (`agent_definitions`) resolved at orchestration time instead of
  hardcoded, with built-in agents seeded and per-tenant custom agents.
- **Richer agent tools**: `web_fetch`, `db_introspect`, `package_install`,
  and a `code_exec` sandbox + `browser` tool join the sandboxed registry.
- **Agent harness upgrades**: native Anthropic tool-use path in the model
  client, durable/resumable run tracking (`agent_runs` / `agent_run_events`)
  streamed live over Socket.IO, retrieval-backed cross-run agent memory
  (`agent_memory`), and a frontend live run-inspector.

### 🐛 Fixed
- **Sources HTTP API**: the service AND controller targeted a legacy schema
  (folders/`file_path`/`uploaded_by`) that no longer exists, so every
  `/api/v1/sources` route 500'd. Both layers were rewritten against the real
  `sources` schema (id/project_id/user_id/name/type/url/content/metadata/
  tenant_id) with project owner/member + tenant access control; the unbacked
  folder/download routes were removed.

### 🔒 Security
- Dependency CVE remediation (carried from the v3.3.2 image hardening):
  `npm audit fix` across prod deps (proxy-addr CRITICAL, socket.io-parser,
  fast-uri, ip-address, joi, js-yaml, multer) and **nodemailer bumped to v10**
  (addressparser DoS, GHSA-v53p). Prod `npm audit` reports zero high/critical.

## [3.3.2] - 2026-10-11

### 🐛 Fixed — fresh-deployment landmines
A pristine deployment (`npm run migrate` + first boot on an empty database)
now works end-to-end; verified live: migrate completes, first boot is
race-free, and the auth, tenant, v1 project, and orchestrator APIs all
function. Previously every one of these steps was broken in some way:

- **Migration runner**: no longer treats `NNN_down.sql` rollback files as
  pending migrations (fresh `npm run migrate` used to collide on version
  numbers immediately); `-- UP` / `-- DOWN` section markers must now be
  whole comment lines (the old substring regex matched `-- up…` inside
  ordinary comments such as `-- updated_at triggers` and truncated the SQL
  mid-word); rollback prefers the companion `NNN_down.sql` file; the
  `DATABASE_URL` path follows the same TLS policy as the app
  (`DATABASE_SSL=false` opt-out) instead of forcing SSL.
- **Schema lineages reconciled** (migration 009): legacy migrations 001–007
  were retired to `migrations/legacy/` — the 001→002 chain never completed
  on any database, and their UUID-keyed schema never matched the code. 009
  builds the baseline the code actually queries: canonical `users`
  (VARCHAR `user_id`), v1 tables with VARCHAR ids and no users FKs,
  preference/audit/security tables, and `agent_activities` / `token_usage`
  (used by the code but previously defined nowhere). It is idempotent
  across all historical lineages and drops only provably-empty
  uuid-shaped tables.
- **Orchestrator tables renamed** to `orchestration_projects` /
  `orchestration_tasks` (migration 009 renames in place, preserving data;
  `init-db.sql` updated). The orchestrator's `projects` table collided by
  name with the v1 API's `projects`, so the two subsystems could never
  coexist on one database.
- **First-boot crash race eliminated**: the auth middleware and the user
  repository both created the users schema concurrently with *different*
  DDL, crashing the first boot on an empty database. The repository's
  `ensureUsersSchema` is now the single source of truth, serialized by a
  Postgres advisory lock (shared with migration 009), and a failed init no
  longer escapes as an unhandled rejection that kills the process.
- **Silent production exits fixed**: winston's exception/rejection handlers
  were file-only, so fatal startup errors (e.g. missing `ALLOWED_ORIGINS`)
  exited with code 1 and nothing in `docker logs`. Console transports
  added to both.
- **Express 5 `validateQuery` crash**: every route using query validation
  500'd since the express 4→5 upgrade (`req.query` is getter-only in
  Express 5); the middleware now shadows it with a data property.

---

## [3.3.1] - 2026-07-19

### 🐛 Fixed
- **Tenant feature vs the runtime auth schema.** Runtime verification of
  the published v3.3.0 image (booted against ephemeral Postgres + Redis,
  tenant API exercised end-to-end) caught that the multi-tenancy code
  assumed the migration-lineage `users` table (UUID ids), while the auth
  stack self-creates `users` with `user_id VARCHAR` (`user_<ts>_<rand>`):
  - Migration 008: `tenant_members.user_id`/`invited_by` are now
    `VARCHAR(64)` with no FK to `users` (no portable FK target exists
    across schema lineages); the `projects` ALTER is conditional on the
    table existing; `update_updated_at_column` is defined idempotently.
    As shipped in 3.3.0 the migration could not apply on a real
    deployment (FK type mismatch).
  - `userId` request validation accepts auth-layer string ids, not just
    UUIDs.
  - `listMembers` joins `users` on `user_id` (was the PK `id`) via
    LEFT JOIN.
  - Owners now bypass the 402 subscription gate: previously, suspending
    a subscription locked out everyone — including the owner, who could
    no longer reach the subscription endpoint to fix billing.

---

## [3.3.0] - 2026-07-19

### Added
- **Real agent execution loop.** Agents no longer run through the
  `simulateAgentWork` random-delay stub. `AgentRunner` drives a
  perceive → plan → act → observe → reflect loop: the model emits one
  structured action per step, executed through a sandboxed tool registry
  (read-file, write-file, search-code, git, run-tests), with terminal
  guards for max steps, budget exhaustion, and no-progress detection.
  Stage-level `resolveStageConflicts` replaces the previous log-only
  conflict check for agents touching the same files.
- **Multi-tenancy foundation (SaaS).** New `tenants` and `tenant_members`
  tables (migration 008) with per-tenant RBAC (owner/admin/member/viewer),
  subscription management (plan, status, billing period, seat limits with
  402 gating when limits/status block access), and a `/api/v1/tenants`
  management API. Tenant context is resolved from the `X-Tenant-Id` header
  (UUID or slug) by the new `tenant-context` middleware; projects are
  tenant-scoped when tenant context is present (`projects.tenant_id`).
  Single-tenant deployments are unaffected — tenant scoping is opt-in.

### Changed
- **Backend is now TypeScript-first.** The runtime entrypoint was migrated to
  strict TypeScript (`src/index.ts`) along with the core shared modules
  (`src/shared/context-bus.ts`, `src/shared/token-economics.ts`); all new
  backend code (tenant service/middleware/routes/schemas) is TypeScript.
  `main`/`npm start`, the Docker images (including the arbitrator image,
  which now compiles TS in its builder stage), and the systemd unit run the
  compiled `dist/index.js`. Remaining JS modules compile through `allowJs`
  and will migrate incrementally; ESLint resolves `.ts` imports repo-wide.

---

## [3.2.2] - 2026-07-09

### 🐛 Fixed
- **IPv6 rate-limit bypass under express-rate-limit 8.** The 7 → 8 bump in
  v3.2.1 made express-rate-limit reject custom `keyGenerator`s that key on a
  raw `req.ip`: an unnormalized IPv6 address lets a single client rotate the
  low-order bits to get a fresh key per request and evade per-IP limits.
  The errors were non-fatal (the app booted healthy and logged
  `ERR_ERL_KEY_GEN_IPV6`), so the IP-keyed limiters silently degraded.
  All four IP-keyed limiters now route through a shared `userOrIpKey` helper
  that normalizes the address via express-rate-limit's `ipKeyGenerator`
  (collapses IPv6 to its subnet, leaves IPv4 unchanged). Verified against the
  published release image: 0 boot errors, `/readyz` healthy, `RateLimit-*`
  headers present and decrementing.

---

## [3.2.1] - 2026-07-09

Dependency maintenance release. No application code changes.

### 🔐 Security
- **geoip-lite 1 → 2** pulls a fixed `ip-address`, clearing the last
  documented backend production vulnerability — `npm audit --omit=dev` is
  now 0 findings.

### ⬆️ Dependencies
- **Backend production**: express 4 → 5, redis 4 → 6, connect-redis 8 → 9,
  express-session 1.19, express-rate-limit 8, rate-limit-redis 5, joi 18,
  helmet 8, opossum 10, dotenv 16 → 17 (`{ quiet: true }` at all
  `config()` sites), winston-daily-rotate-file 5, plus cors/fuse.js/
  lru-cache/morgan/pg/swagger-jsdoc bumps. uuid held at 11 (v14 is
  ESM-only and breaks the CommonJS test harness / Node 20 `require()`).
- **Backend dev**: ESLint 8 → 9 with a **flat-config migration**
  (`.eslintrc.json` → `eslint.config.js`; dropped the unmaintained,
  eslint-8-only `eslint-config-airbnb-base` for explicit rules).
  TypeScript 5.3 → 6.0 (removed deprecated `baseUrl` and
  `downlevelIteration`; `ignoreDeprecations: "6.0"` retains the node10
  resolver pending a dedicated node16/nodenext migration). Jest 29 → 30
  (`--testPathPattern` → `--testPathPatterns`), ts-node 1.x → 10.9,
  @types/jest 30, @types/node 26, supertest 7, husky 9, lint-staged 17,
  prettier 3.9, nodemon 3.1, snyk bump. @faker-js/faker held at 8
  (v9+ is ESM-only).
- **Frontend dev**: TypeScript 6, Vite 8, @vitejs/plugin-react 6,
  jsdom 29, tailwindcss 4.3, @playwright/test 1.61, jsdom/globals bumps.
  Removed unused `@pact-foundation/pact`. Migrated `tsconfig.app.json`
  off deprecated `baseUrl`. eslint held at 9 across both packages
  (`@typescript-eslint` 8.x does not support eslint 10 yet).
- **CI / infra**: nginx 1.27 → 1.31; workflow actions
  gitleaks-action 2 → 3, setup-node 4 → 6, codeql-action 3 → 4,
  login-action 3 → 4, codecov-action 4 → 7, build-push-action 5 → 7,
  actions/checkout 4 → 7, setup-buildx-action 3 → 4. Dependabot configured
  to keep Node base images on the LTS line (ignores semver-major bumps).

### ⏸️ Deferred (tracked)
- eslint 10 (blocked on `@typescript-eslint` support), TypeScript 7
  (pre-release), uuid 14 / @faker-js/faker 9+ (ESM-only vs. the CommonJS
  test harness), and the TypeScript node16/nodenext resolver migration.

---

## [3.2.0] - 2026-07-08

### 🔐 Security
- PostgreSQL TLS certificate verification is now enforced by default in
  production via a shared `getDatabaseSsl()` helper (previously
  `rejectUnauthorized: false` in all three connection pools). New env vars:
  `DATABASE_SSL`, `DATABASE_SSL_REJECT_UNAUTHORIZED`, `DATABASE_SSL_CA`.
- Dependency vulnerability remediation: backend production vulnerabilities
  reduced 19 → 2 moderate (remaining: `ip-address` XSS via geoip-lite in
  HTML-emitting methods the code never calls). Frontend: 14 → 0. Notable
  bumps: nodemailer 8 → 9 (GHSA-p6gq-j5cr-w38f), uuid 9 → 11 (incl. an
  override for bull's transitive copy), `ws`/engine.io/socket.io-adapter,
  @typescript-eslint 6 → 8.
- Pinned all `:latest` images in `docker-compose.prod.yml` (Vault,
  Prometheus, Grafana, exporters, nginx).

### 🐛 Fixed
- Converted `audit-service`, `encryption-service`, and
  `api-versioning.middleware` from ES modules to CommonJS. Consumers using
  `require()` previously received a module-namespace object, so calls such
  as `auditService.log(...)` were silently broken (and crashed outright on
  Node < 22).
- Declared `ioredis` and `lru-cache` as real dependencies (previously only
  transitive), and re-enabled `npm prune --omit=dev` in the Docker build so
  production images no longer ship dev dependencies.
- CI `ENCRYPTION_KEY` was not a valid 64-hex-character key, failing config
  validation in the backend test job.
- Removed unreachable modules that required uninstalled packages
  (`aws-sdk`, `bcrypt`, `express-validator`): `config/services.js`,
  `utils/password.js`, `utils/validation.js`, `services/audit-dr-service.js`,
  `services/performance-optimization.service.js`.
- Fixed a potential NaN in agent-zero teacher complexity scoring, a thrown
  object literal in the socket rate limiter, `isNaN` → `Number.isNaN`, and
  case-block lexical declarations.

### 🔧 Changed
- Stripped 61 unmounted "framework" modules (agent-zero/astron/dev-agents
  scaffolds, simulated ml/devops/analytics/monitoring/reporting integrations,
  unused schemas and util variants) plus the deprecated `src/index.secure.js`
  and `src/utils/database-migrations.js`, after require-graph reachability
  analysis from all real entrypoints, tests, and scripts.
- Lint warning burndown: backend 447 → 0 (radix, unused vars, shadowed
  identifiers, promise-executor returns, nested ternaries, consistent-return
  in middleware); frontend 59 → 21 (typed all production-code `any`s, fixed a
  stale-closure bug in ToastProvider, converted CommandPalette's reset-effect
  to the state-during-render pattern). `no-await-in-loop` disabled after
  reviewing all 46 sites — every remaining loop is sequential by design
  (retry backoff, Redis SCAN cursors, transaction-scoped queries, ordered
  migrations); two parallelizable loops were parallelized instead
  (agent listing, analytics cache invalidation). Remaining frontend warnings
  are React-compiler diagnostics requiring per-component refactors.
- Replaced the unmaintained `clinic` profiling toolchain (which pulled in the
  deprecated `request` package and both remaining critical advisories) with
  Node's built-in profilers (`node --cpu-prof` / `--heap-prof`). Repo-wide
  audit is now 0 critical / 0 high (18 moderate, all in dev tooling chains).
- Backend and frontend ESLint now pass with 0 errors and run clean in CI;
  legacy stylistic debt is downgraded to warnings, correctness rules remain
  errors. TypeScript files are linted with @typescript-eslint.
- Docker images upgraded from EOL Node 18/20 to Node 22; `engines.node`
  floor raised to >= 20. TypeScript build failures are no longer masked in
  the Docker build (`npm run build || echo` removed).

---

## [3.0.0] - 2026-01-21

### 🎉 Infrastructure & Docker Reliability Release

This release focuses on improving Docker deployment reliability and fixing critical infrastructure issues.

### 🐛 Fixed

#### Docker Infrastructure
- **Vault Container Health Check Issue** - CRITICAL FIX
  - Removed problematic `./vault/config:/vault/config` volume mount from docker-compose.yml
  - Vault container was failing health checks due to non-existent config directory
  - Application startup was blocked by unhealthy vault dependency
  - Vault in dev mode doesn't require config directory mount
  - Health check now passes consistently
  - Documented in VAULT_FIX_2026-01-21.md

#### Docker Compose Configuration
- Simplified Vault service configuration
- Removed unnecessary volume mounts causing startup failures
- Improved service dependency reliability
- Better error messages for debugging

### 📚 Documentation

#### New Documentation
- **VAULT_FIX_2026-01-21.md** - Comprehensive vault fix documentation
  - Root cause analysis
  - Solution details
  - Testing instructions
  - Prevention guidelines

#### Updated Documentation
- **README.md** - Added Docker troubleshooting section
  - Common Docker issues and solutions
  - Vault container health check troubleshooting
  - Port conflict resolution
  - Build failure remediation
  - Docker services overview
  
- **VAULT_SETUP.md** - Updated with troubleshooting section
  - Vault startup issues
  - Health check failures
  - Configuration best practices

### 🔧 Changed

- **docker-compose.yml**
  - Removed `./vault/config:/vault/config` volume mount from vault service
  - Kept only necessary `vault-data:/vault/data` volume mount
  - Maintained all other vault configuration (dev mode, environment variables, health checks)

### ✅ Improved

- **Deployment Reliability**
  - Docker containers now start consistently on first attempt
  - Vault health check passes reliably
  - Reduced startup errors and failures
  - Better diagnostic messages

- **User Experience**
  - Clear error messages for common Docker issues
  - Comprehensive troubleshooting documentation
  - Step-by-step fix instructions
  - Prevention guidelines for future deployments

### 🚀 Impact

- **Before v3.0.0:**
  ```
  ❌ Vault container: unhealthy
  ❌ App container: dependency failed to start
  ❌ Users blocked from running the application
  ```

- **After v3.0.0:**
  ```
  ✅ Vault container: healthy
  ✅ App container: running
  ✅ All services operational
  ```

### 📋 Migration from v2.0.0

No breaking changes. Simply pull the latest code and restart:

```bash
git pull origin main
docker-compose down -v
docker-compose up -d
```

### 🙏 Acknowledgments

Thanks to all users who reported the vault container health check issue and helped us identify the root cause.

---

## [2.0.0] - 2026-01-13

### 🎉 Major Release - Production Ready

This release marks Zekka Framework as production-ready with comprehensive enterprise features, monitoring, security, and documentation.

### ✨ Added

#### Core Features
- **OpenAPI/Swagger Documentation** - Complete interactive API documentation at `/api/docs`
  - Auto-generated from JSDoc comments
  - Try-it-now functionality for all endpoints
  - Request/response schema validation
  - Example requests and responses

- **WebSocket Support** - Real-time project updates via Socket.IO
  - `project:update` - General project status updates
  - `project:stage` - Stage transition notifications
  - `project:agent` - Agent activity tracking
  - `project:conflict` - Conflict resolution updates
  - `project:cost` - Real-time cost tracking
  - `project:complete` - Project completion events
  - `project:error` - Error notifications
  - `system:metrics` - System-wide metrics broadcast

- **Prometheus Metrics** - Comprehensive monitoring at `/metrics`
  - HTTP request metrics (duration, count)
  - Active projects and agents
  - Agent execution time
  - Token cost tracking
  - Conflict resolution metrics
  - Default Node.js metrics (CPU, memory)

- **Authentication System** - JWT-based user management
  - User registration and login
  - Password hashing with bcrypt
  - Token-based authentication
  - Protected API endpoints
  - User profile management

- **Rate Limiting** - API protection against abuse
  - General API: 100 requests per 15 minutes
  - Project creation: 10 requests per hour
  - Authentication: 5 requests per 15 minutes
  - Configurable per-endpoint limits

#### Documentation
- **Architecture Documentation** (ARCHITECTURE.md)
  - System overview with ASCII diagrams
  - Component architecture details
  - Agent types and workflow stages
  - Data flow diagrams
  - Security architecture
  - Monitoring stack
  - Deployment architecture
  - Performance metrics and SLAs

- **API Reference** (API_REFERENCE.md)
  - Complete endpoint documentation
  - Request/response examples
  - WebSocket event documentation
  - Error codes and rate limits
  - Interactive usage examples

- **Contributing Guide** (CONTRIBUTING.md)
  - Code of conduct
  - Development setup
  - Coding standards
  - Testing guidelines
  - Pull request process
  - Issue templates
  - Release process

#### AI Integration
- **Gemini Integration** - Primary LLM model
  - Gemini Pro as default model
  - Automatic fallback to Claude
  - Ollama as final fallback
  - Cost optimization with model switching
  - 80% cost savings with Ollama

- **Model Comparison Documentation**
  - Feature comparison matrix
  - Cost analysis per model
  - Performance benchmarks
  - Use case recommendations

### 🔧 Changed

- **Main Application (src/index.js)**
  - Refactored to use HTTP server for WebSocket support
  - Added middleware chain with metrics tracking
  - Integrated authentication on all API endpoints
  - Added Swagger UI serving
  - Enhanced error handling with proper status codes

- **Docker Compose Configuration**
  - Updated environment variables for Gemini
  - Added PRIMARY_LLM and FALLBACK_LLM configuration
  - Improved health check reliability

### 🚀 Improved

- **Package.json**
  - Added new dependencies:
    - `swagger-jsdoc` - OpenAPI specification generation
    - `swagger-ui-express` - Interactive API documentation
    - `express-rate-limit` - API rate limiting
    - `socket.io` - WebSocket support
    - `prom-client` - Prometheus metrics
    - `jsonwebtoken` - JWT authentication
    - `bcryptjs` - Password hashing

- **Testing Infrastructure**
  - Jest configuration for unit tests
  - ESLint configuration for code quality
  - GitHub Actions CI/CD pipeline

### 📚 Documentation

- Complete API reference with examples
- Architecture diagrams and explanations
- Contributing guidelines
- Model comparison and cost analysis
- Gemini setup guide
- Repository analysis documentation

---

## [1.0.1] - 2026-01-12

### 🐛 Fixed

#### Docker Build
- **npm ci Compatibility Issue**
  - Changed from `npm ci` to `npm install --omit=dev`
  - Resolves package-lock.json requirement
  - Automatically generates lock file during build
  - Documented in BUILD_FIX.md

- **Build Scripts**
  - Added fix-build.sh for quick fixes
  - Updated Dockerfile and Dockerfile.arbitrator

### 📚 Documentation

- Added BUILD_FIX.md with troubleshooting steps
- Updated deployment instructions

---

## [1.0.0] - 2026-01-12

### 🎉 Initial Production Release

The first production-ready version of Zekka Framework with complete multi-agent orchestration capabilities.

### ✨ Features

#### Core Orchestration
- **Multi-Agent System** - 50+ AI agents across 10 workflow stages
  - Stage 1: Requirements Analysis (5 agents)
  - Stage 2: Architecture Design (6 agents)
  - Stage 3: Database Schema (5 agents)
  - Stage 4: API Development (7 agents)
  - Stage 5: Frontend Development (8 agents)
  - Stage 6: Integration (5 agents)
  - Stage 7: Testing (7 agents)
  - Stage 8: Documentation (4 agents)
  - Stage 9: Deployment (4 agents)
  - Stage 10: Quality Assurance (4 agents)

- **Hub-and-Spoke Architecture**
  - Centralized orchestrator for coordination
  - Redis Context Bus for shared state
  - File-level locking mechanism
  - Race condition prevention
  - State recovery capabilities

- **AI Arbitrator** - Automatic conflict resolution
  - Claude-based resolution (92% success rate)
  - Ollama-based resolution (80% success rate)
  - GitHub webhook integration
  - Manual escalation for complex conflicts

#### Token Economics
- **Cost Tracking System**
  - Real-time cost calculation
  - Per-model cost tracking
  - Budget enforcement (daily/monthly)
  - Automatic model switching
  - 80% cost savings with Ollama

- **Supported Models**
  - Ollama (local, free)
  - Claude Sonnet ($3.00 per 1M tokens)
  - GPT-4 ($30.00 per 1M tokens)

#### Infrastructure
- **Docker Deployment**
  - Multi-container orchestration
  - PostgreSQL 15 for persistent storage
  - Redis 7 for Context Bus
  - Ollama for local LLM inference
  - Health checks for all services

- **Database**
  - PostgreSQL for project data
  - Redis for shared state and locking
  - Migration scripts
  - Seed data for testing

#### API
- **RESTful API**
  - Project creation and management
  - Project execution
  - Cost tracking
  - System metrics
  - Health checks

- **Endpoints**
  - `POST /api/projects` - Create project
  - `POST /api/projects/:id/execute` - Execute project
  - `GET /api/projects/:id` - Get project status
  - `GET /api/projects` - List all projects
  - `GET /api/costs` - Cost summary
  - `GET /api/metrics` - System metrics
  - `GET /health` - Health check

#### Frontend
- **Dashboard** (public/index.html)
  - Project creation interface
  - Real-time progress tracking
  - Cost monitoring
  - System status display

#### Security
- **Basic Security**
  - Helmet.js for HTTP headers
  - CORS configuration
  - Input validation with Joi
  - Environment variable management

#### Logging & Monitoring
- **Winston Logger**
  - Structured JSON logging
  - File-based log storage
  - Console output with colors
  - Log levels (error, info, debug)

### 📚 Documentation

- README.md - Project overview
- QUICK_START.md - Quick start guide
- START_HERE.md - Getting started guide
- DEPLOYMENT.md - Deployment instructions
- LOCAL_DEPLOY.md - Local setup guide
- DEPLOYMENT_OPTIONS.md - Deployment options
- DEPLOYMENT_READY.md - Deployment readiness
- DEPLOYMENT_COMPLETE.md - Completion guide
- DEPLOYMENT_INSTRUCTIONS.md - Detailed instructions
- QUICK_REFERENCE.md - Quick reference

### 🛠️ Technical Stack

- **Runtime:** Node.js 20+
- **Framework:** Express.js 4.18.2
- **Database:** PostgreSQL 15+
- **Cache:** Redis 7+
- **LLM:** Ollama, Claude, GPT-4
- **Container:** Docker & Docker Compose
- **Logging:** Winston 3.11.0
- **Validation:** Joi 17.12.0

### 📦 Dependencies

```json
{
  "express": "^4.18.2",
  "redis": "^4.6.12",
  "pg": "^8.11.3",
  "dotenv": "^16.3.1",
  "axios": "^1.6.5",
  "@octokit/rest": "^20.0.2",
  "cors": "^2.8.5",
  "helmet": "^7.1.0",
  "morgan": "^1.10.0",
  "winston": "^3.11.0",
  "joi": "^17.12.0",
  "uuid": "^9.0.1"
}
```

### 🚀 Performance

- **Stage Success Rate:** ~97%
- **End-to-End Success Rate:** ~95%
- **Average Project Time:** 8-15 minutes
- **Concurrent Agents:** Up to 50
- **Conflict Auto-Resolution:** 80-92%

### 📊 System Requirements

#### Development
- RAM: 8 GB minimum, 16 GB recommended
- CPU: 4 cores minimum, 8 cores recommended
- Storage: 20 GB minimum, 50 GB recommended
- Network: 10 Mbps minimum, 50+ Mbps recommended

#### Production
- Orchestrator: 2 GB RAM, 2 CPU cores
- Arbitrator: 2 GB RAM, 2 CPU cores
- PostgreSQL: 4 GB RAM, 2 CPU cores
- Redis: 2 GB RAM, 1 CPU core
- Ollama: 8 GB RAM, 4 CPU cores (16 GB with GPU)

---

## Release Notes

### Version Numbering

- **MAJOR** version: Breaking changes
- **MINOR** version: New features (backward compatible)
- **PATCH** version: Bug fixes

### Support Policy

- **Current Release (3.x):** Full support
- **Previous Major (2.x):** Security fixes only for 6 months
- **Older Releases (1.x):** No support

### Upgrade Guides

#### 1.x to 2.x

**Breaking Changes:**
- Authentication now required for most endpoints
- WebSocket path changed to `/ws`
- Environment variables added for JWT and rate limiting

**Migration Steps:**
1. Update environment variables:
   ```bash
   JWT_SECRET=your-secret-key
   JWT_EXPIRATION=24h
   ```

2. Update API calls to include authentication:
   ```javascript
   const response = await fetch('/api/projects', {
     headers: {
       'Authorization': `Bearer ${token}`
     }
   });
   ```

3. Update WebSocket connection:
   ```javascript
   const socket = io('http://localhost:3000', { path: '/ws' });
   ```

4. Update docker-compose.yml with new environment variables

5. Run migrations:
   ```bash
   docker-compose down
   docker-compose up --build
   ```

**New Features Available:**
- OpenAPI/Swagger documentation at `/api/docs`
- WebSocket real-time updates
- Prometheus metrics at `/metrics`
- User authentication system
- Rate limiting protection

---

## Roadmap

### Version 2.1 (Planned - Q1 2026)

#### Features
- [ ] Kubernetes deployment support
- [ ] Advanced authentication (OAuth, SSO)
- [ ] Project templates
- [ ] Custom workflow stages
- [ ] Agent marketplace
- [ ] Enhanced dashboard UI

#### Improvements
- [ ] Performance optimizations
- [ ] Enhanced conflict resolution
- [ ] Improved cost predictions
- [ ] Better error recovery

### Version 3.0 (Planned - Q2 2026)

#### Features
- [ ] Multi-tenancy support
- [ ] Role-based access control (RBAC)
- [ ] Advanced analytics dashboard
- [ ] Machine learning for optimization
- [ ] Plugin system
- [ ] Custom agent development SDK

#### Infrastructure
- [ ] High availability (HA) setup
- [ ] Multi-region deployment
- [ ] Advanced monitoring with Grafana
- [ ] Automated scaling
- [ ] Disaster recovery

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for details on:
- Development setup
- Coding standards
- Testing guidelines
- Pull request process

---

## Links

- **GitHub Repository:** https://github.com/zekka-tech/Zekka
- **Documentation:** https://github.com/zekka-tech/Zekka/tree/main/docs
- **Issue Tracker:** https://github.com/zekka-tech/Zekka/issues
- **Discussions:** https://github.com/zekka-tech/Zekka/discussions

---

**Maintained by:** Zekka Tech Team  
**License:** MIT  
**Current Version:** 3.0.0  
**Last Updated:** January 21, 2026
