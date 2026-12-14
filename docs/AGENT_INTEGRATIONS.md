# Agent integrations

Zekka agents run a perceive → plan → act loop over a tool registry. This guide
covers the integrations that extend that toolset and how to turn them on. All
of them are optional: with none configured, agents keep the built-in,
fetch-based tools.

| Capability | Tool(s) | Backend | Licence | Enable with |
|---|---|---|---|---|
| Clean page → markdown, site crawl | `web_scrape` | [Scrapling](https://github.com/D4Vinci/Scrapling) in the agent-tools sidecar, or [Firecrawl](https://github.com/firecrawl/firecrawl) | BSD-3 / AGPL-3.0 (self-host) or SaaS | `AGENT_TOOLS_URL` or `FIRECRAWL_API_KEY` |
| JS-rendered pages, clicks | `browser` (`read`/`links`/`click`) | Scrapling stealth Chromium (sidecar) or in-process Playwright | BSD-3 / Apache-2.0 | `AGENT_BROWSER=agent-tools` or `playwright` |
| Goal-driven browsing | `browser` (`task`) | [browser-use](https://github.com/browser-use/browser-use) (sidecar) | MIT | `AGENT_BROWSER=agent-tools` + `ANTHROPIC_API_KEY` on the sidecar |
| PDF / Office / scans → markdown | `parse_document`, source uploads | [docling-serve](https://github.com/docling-project/docling-serve) | MIT | `DOCLING_SERVE_URL` |
| Any remote MCP server | `mcp__<server>__<tool>` | MCP TypeScript SDK client | — | `MCP_SERVERS` |
| SaaS actions (280+ apps) | `activepieces__<flow>` | [Activepieces](https://github.com/activepieces/activepieces) webhook flows | MIT (community) | `ACTIVEPIECES_FLOWS` |
| Ready-made agents | agent registry templates | Anthropic knowledge-work + financial-services plugins | Apache-2.0 | `POST /api/v1/agent-registry/templates/:key/install` |

## Quick start (Docker Compose)

```bash
# 1. Secrets in .env.production
echo "AGENT_TOOLS_TOKEN=$(openssl rand -hex 32)" >> .env.production
echo "DOCLING_API_KEY=$(openssl rand -hex 32)"   >> .env.production
# ANTHROPIC_API_KEY must already be set to use browser "task" browsing.

# 2. Start Zekka with the sidecar and Docling
docker compose -f docker-compose.yml -f docker-compose.agent-tools.yml up -d
```

The overlay sets `AGENT_TOOLS_URL`, `AGENT_BROWSER=agent-tools`,
`WEB_SCRAPER=scrapling` and `DOCLING_SERVE_URL` on the app. Compose reads
`AGENT_TOOLS_TOKEN` / `DOCLING_API_KEY` for the sidecar containers from the
shell or a `.env` file next to the compose files; the app reads the same values
from `.env.production`. Keep them identical.

Add `--profile activepieces` to also run Activepieces (see below).

## Security model

Everything an agent fetches is model-chosen, so treat it as untrusted:

- **SSRF.** URLs are checked before any request. The sidecar resolves the
  host and refuses non-global addresses (loopback, RFC 1918, link-local and
  cloud metadata, CGNAT, IPv4-mapped IPv6). Its browser sessions also abort
  any sub-request to such hosts. In the orchestrator, `parse_document`,
  `web_fetch`, and the fetch fallbacks of `browser` and `web_scrape` connect
  through a DNS-pinned lookup, so the address is checked at connect time and
  DNS rebinding cannot swap it afterwards. Each redirect hop is re-validated,
  and responses are capped by size and wall-clock time.
- **Isolation.** browser-use 1.0 executes model-written Python. The sidecar
  container is the sandbox: it runs as non-root with a read-only root
  filesystem, all capabilities dropped, `no-new-privileges`, and pid and
  memory limits. It sits on its own network with internet egress but no route
  to Postgres or Redis. Docling's network has no egress at all.
- **Auth.** The sidecar requires `Authorization: Bearer $AGENT_TOOLS_TOKEN`,
  checked in constant time, and refuses to start without one.
  docling-serve requires `X-Api-Key` when `DOCLING_SERVE_API_KEY` is set (the
  overlay always sets it).
- **Least privilege for integrations.** MCP and Activepieces tools can cause
  side effects in other systems, so they are registered as *restricted*: an
  agent only sees them when its registry definition grants them explicitly,
  e.g. `"tools": ["read_file", "mcp__github__*"]`. Agents with no definition
  never see them.
- **Prompt injection.** The agent prompt instructs the model to treat
  observations as data, never instructions. Pair this with tool allowlists:
  an agent that only reads cannot be talked into writing.
- **MCP retries.** After a dropped connection the client reconnects, but it
  replays a call only when the server marks the tool `readOnlyHint` or
  `idempotentHint`. Other calls fail with a "may or may not have run" error,
  so no side effect runs twice.

## Configuration reference

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_TOOLS_URL` | — | Sidecar base URL, e.g. `http://agent-tools:8088` |
| `AGENT_TOOLS_TOKEN` | — | Shared bearer secret (app + sidecar) |
| `AGENT_TOOLS_TIMEOUT_MS` | `60000` | Per-request timeout. Crawl and browse calls extend it to their own deadlines |
| `AGENT_BROWSER` | — | `playwright` \| `agent-tools` (alias `browser-use`) |
| `WEB_SCRAPER` | `auto` | `auto` \| `scrapling` \| `firecrawl` \| `none` |
| `FIRECRAWL_API_KEY` / `FIRECRAWL_API_URL` | — / `https://api.firecrawl.dev` | Firecrawl v2 |
| `DOCLING_SERVE_URL` / `DOCLING_API_KEY` | — | docling-serve |
| `DOCLING_TIMEOUT_MS` | `120000` | Per-document conversion timeout |
| `SOURCE_UPLOAD_MAX_BYTES` | `26214400` | Max source upload size |
| `MCP_SERVERS` | — | JSON array, see below |
| `ACTIVEPIECES_FLOWS` | — | JSON array, see below |
| `AGENT_REGISTRY_GLOBAL_WRITES` | `false` | Allow tenant-less (global) agent registry writes and template installs |

Sidecar-only variables: `ANTHROPIC_API_KEY` and `BROWSER_USE_MODEL` (default
`claude-opus-5-5`). Concurrency and limits:
`AGENT_TOOLS_MAX_BROWSER_SESSIONS`, `AGENT_TOOLS_MAX_BROWSE_AGENTS`,
`AGENT_TOOLS_MAX_CRAWL_PAGES`, `AGENT_TOOLS_BROWSE_MAX_STEPS` and
`AGENT_TOOLS_BROWSE_TIMEOUT_S`. See `services/agent-tools/README.md`.

All values are validated at boot, so a malformed `MCP_SERVERS` or a missing
dependency (e.g. `AGENT_BROWSER=agent-tools` without `AGENT_TOOLS_URL`) stops
startup with a precise message.

## Web scraping (`web_scrape`)

```json
{"tool": "web_scrape", "args": {"url": "https://example.com/pricing"}}
{"tool": "web_scrape", "args": {"url": "https://docs.example.com", "crawl": true, "limit": 10}}
{"tool": "web_scrape", "args": {"url": "https://app.example.com", "mode": "browser", "selector": "main"}}
```

- **Scrapling** (default when the sidecar is configured). `http` mode uses a
  TLS-fingerprinted HTTP client, and `browser` mode renders with a stealth
  Chromium. A crawl stays on the start host, runs breadth-first, and is capped
  at 25 pages and a time deadline.
- **Firecrawl.** Use the hosted API or a self-hosted instance. Self-hosting
  Firecrawl puts you under AGPL-3.0 obligations if you modify and expose it.
  The client follows paginated results only on the configured API origin and
  cancels crawls that overrun.

## Browsing (`browser`)

`read`, `links` and `click` load one page in the sidecar's Chromium. `task`
hands a goal to browser-use, which navigates, clicks and types on its own:

```json
{"tool": "browser", "args": {
  "action": "task",
  "task": "Find the monthly price of the Pro plan",
  "url": "https://example.com",
  "allowedDomains": ["example.com", "*.example.com"],
  "maxSteps": 10
}}
```

browser-use always runs a **local** headless Chromium (its default is a paid
cloud browser). It blocks navigation to raw IP addresses, honours
`allowedDomains`, and has telemetry and update checks turned off. Steps and
wall-clock time are capped server-side.

## Documents (`parse_document` and source uploads)

- Agents call
  `{"tool": "parse_document", "args": {"url": "https://example.com/10-K.pdf"}}`.
- Users upload files to `POST /api/v1/sources` as multipart with a `file`
  part.
- Text and code are stored as UTF-8. PDFs, Office files and scans are
  converted to markdown, with tables and OCR, before storage.
- Without Docling, document uploads return `415` with a clear message instead
  of storing garbled bytes.

## MCP servers

```bash
MCP_SERVERS='[
  {"name": "github", "url": "https://api.githubcopilot.com/mcp/",
   "headers": {"Authorization": "Bearer ghp_..."}, "tools": ["get_*", "search_*"]},
  {"name": "internal", "url": "http://mcp.internal:8080/mcp", "transport": "streamable-http"}
]'
```

- `name`: lowercase, up to 32 characters. Tools are exposed as
  `mcp__<name>__<tool>`.
- `transport`: `auto` (the default) tries Streamable HTTP and falls back to
  legacy SSE.
- `headers`: static credentials (API key or bearer). Servers that only
  support interactive OAuth need a token minted out of band.
- `tools`: optional allowlist of tool names or globs.

Connections are made in `initialize()`. A server that is down is logged and
skipped, and never blocks startup.

## Activepieces

Activepieces' own MCP server requires interactive OAuth, so a headless
orchestrator integrates through **webhook flows**:

1. Start it with `--profile activepieces`. Set `AP_ENCRYPTION_KEY`
   (`openssl rand -hex 16`), `AP_JWT_SECRET` and `AP_POSTGRES_PASSWORD`.
   It is served on port 8080 with its own Postgres and Redis.
2. Build a flow with a **Webhook** trigger. If the agent needs a result, end
   the flow with **Return Response** and call it on its `/sync` URL.
   Optionally protect the trigger with header auth.
3. Expose it to agents:

```bash
ACTIVEPIECES_FLOWS='[{
  "name": "create_crm_lead",
  "description": "Create a lead in the CRM. Returns the lead id.",
  "url": "http://activepieces/api/v1/webhooks/<flowId>/sync",
  "schema": {"email": {"type": "string", "required": true}, "company": {"type": "string"}},
  "headers": {"x-zekka-secret": "..."}
}]'
```

Then grant the flow in an agent definition: `"tools": ["activepieces__create_crm_lead"]`.

## Agent templates

`agent-templates/` vendors 236 templates generated from Anthropic's
Apache-2.0 plugin collections, pinned to exact commits:

- `kwp-<plugin>-<skill>`: knowledge-work skills (engineering, legal, sales,
  finance, data, design, HR, marketing, operations, product, support,
  bio-research, small business, …).
- `fsi-<plugin>-<skill>`: financial-services skills (equity research,
  financial analysis, fund admin, investment banking, private equity,
  operations).
- `fsi-agent-<name>`: end-to-end financial agents (pitch, KYC screening, GL
  reconciliation, month-end close, model building, earnings, valuation and
  statement review, market research, meeting prep).

Each template's system prompt is the original instructions plus a short Zekka
adapter preamble. The preamble tells the agent to substitute available tools
for Cowork-only features and to report anything it could not do. Claude Code
tool names are mapped to Zekka tools, and MCP grants such as `mcp__capiq__*`
are kept. Configure an MCP server with that name (e.g. `capiq`) to supply the
data. Partner-built plugins (third-party authors) and Cowork-only tooling are
not imported.

To use a template:

```bash
# Browse
curl -H "Authorization: Bearer $JWT" -H "X-Tenant-Id: $TENANT" \
  "$API/api/v1/agent-registry/templates?category=legal"

# Install into your tenant (tenant admin)
curl -X POST -H "Authorization: Bearer $JWT" -H "X-Tenant-Id: $TENANT" \
  "$API/api/v1/agent-registry/templates/kwp-legal-review-contract/install"

# Assign it to a stage when creating a project
curl -X POST -H "Authorization: Bearer $JWT" -H "X-Tenant-Id: $TENANT" \
  -H "Content-Type: application/json" "$API/api/projects" -d '{
    "name": "Vendor contract review",
    "requirements": ["Review the MSA in sources against our playbook"],
    "agentAssignments": {"4": ["kwp-legal-review-contract"]}
  }'
```

Agent definitions are now enforced at run time. A task assigned a registry
agent runs with that agent's system prompt and only the tools its `tools` list
allows (exact names or `*` globs). An empty list means every unrestricted
tool.

**Regenerating templates.** Bump the SHAs in
`scripts/import-anthropic-plugins.js`, then run
`node scripts/import-anthropic-plugins.js`. Review the diff and commit. The
output is deterministic, and `agent-templates/NOTICE` records the sources and
modifications as Apache-2.0 §4 requires.
