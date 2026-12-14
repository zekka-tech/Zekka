/**
 * Tool backend selection for the agent loop, driven by environment variables.
 *
 *   AGENT_SANDBOX=docker                → code_exec runs in a Docker isolate
 *   AGENT_BROWSER=playwright            → in-process Playwright (optional dep)
 *   AGENT_BROWSER=agent-tools           → sidecar: Scrapling pages + browser-use tasks
 *                                         ("browser-use" is accepted as an alias)
 *   WEB_SCRAPER=auto|scrapling|firecrawl|none
 *                                       → web_scrape backend (auto: sidecar if
 *                                         AGENT_TOOLS_URL, else Firecrawl if keyed)
 *   DOCLING_SERVE_URL                   → parse_document + binary source uploads
 *   MCP_SERVERS                         → remote MCP servers (JSON, see mcp-client-manager)
 *   ACTIVEPIECES_FLOWS                  → Activepieces webhook flows (JSON)
 *   AGENT_TOOLS_URL / AGENT_TOOLS_TOKEN / AGENT_TOOLS_TIMEOUT_MS → sidecar client
 *
 * Misconfiguration (e.g. AGENT_BROWSER=agent-tools without AGENT_TOOLS_URL,
 * malformed MCP_SERVERS) throws, so it surfaces at startup, not mid-run.
 *
 * @module orchestrator/backends
 */

const { DockerSandbox } = require('./sandbox/docker-sandbox');
const { PlaywrightBrowser } = require('./browser/playwright-browser');
const { RemoteBrowser } = require('./browser/remote-browser');
const { ScraplingScraper } = require('./scrapers/scrapling-scraper');
const { FirecrawlScraper } = require('./scrapers/firecrawl-scraper');
const { AgentToolsClient } = require('./integrations/agent-tools-client');
const { createDocumentConverter } = require('./integrations/docling-client');
const { McpClientManager, parseMcpServers } = require('./integrations/mcp-client-manager');
const {
  parseActivepiecesFlows,
  createActivepiecesFlowTools
} = require('./integrations/activepieces-flows');

function positiveInt(raw) {
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function createAgentToolsClient(env) {
  if (!env.AGENT_TOOLS_URL) return null;
  return new AgentToolsClient({
    baseUrl: env.AGENT_TOOLS_URL,
    token: env.AGENT_TOOLS_TOKEN,
    timeoutMs: positiveInt(env.AGENT_TOOLS_TIMEOUT_MS)
  });
}

function createBrowser(env, client, logger) {
  const kind = (env.AGENT_BROWSER || '').toLowerCase();
  if (!kind || kind === 'none') return null;
  if (kind === 'playwright') return new PlaywrightBrowser({ logger });
  if (kind === 'agent-tools' || kind === 'browser-use') {
    if (!client) throw new Error(`AGENT_BROWSER=${kind} requires AGENT_TOOLS_URL`);
    return new RemoteBrowser({ client });
  }
  throw new Error(`unknown AGENT_BROWSER "${env.AGENT_BROWSER}" (playwright | agent-tools)`);
}

function createScraper(env, client) {
  const kind = (env.WEB_SCRAPER || 'auto').toLowerCase();
  const firecrawl = () => new FirecrawlScraper({
    apiKey: env.FIRECRAWL_API_KEY,
    apiUrl: env.FIRECRAWL_API_URL || undefined
  });
  switch (kind) {
  case 'none':
    return null;
  case 'scrapling':
    if (!client) throw new Error('WEB_SCRAPER=scrapling requires AGENT_TOOLS_URL');
    return new ScraplingScraper({ client });
  case 'firecrawl':
    if (!env.FIRECRAWL_API_KEY) throw new Error('WEB_SCRAPER=firecrawl requires FIRECRAWL_API_KEY');
    return firecrawl();
  case 'auto':
    if (client) return new ScraplingScraper({ client });
    if (env.FIRECRAWL_API_KEY) return firecrawl();
    return null;
  default:
    throw new Error(`unknown WEB_SCRAPER "${env.WEB_SCRAPER}" (auto | scrapling | firecrawl | none)`);
  }
}

/**
 * @param {Object} [options]
 * @param {Object} [options.env=process.env]
 * @param {Object} [options.logger]
 * @param {Object} [options.overrides] - explicit instances win over env
 *   ({ sandbox, browser, scraper, documentConverter, mcpManager })
 * @returns {{ sandbox: Object|null, browser: Object|null, scraper: Object|null,
 *   documentConverter: Object|null, mcpManager: McpClientManager|null,
 *   extraTools: Array<Object>, close: () => Promise<void> }}
 */
function createToolBackends(options = {}) {
  const env = options.env || process.env;
  const logger = options.logger || console;
  const overrides = options.overrides || {};
  const client = createAgentToolsClient(env);

  const mcpServers = parseMcpServers(env.MCP_SERVERS);
  const flows = parseActivepiecesFlows(env.ACTIVEPIECES_FLOWS);

  const backends = {
    sandbox: overrides.sandbox
      || (env.AGENT_SANDBOX === 'docker' ? new DockerSandbox({ logger }) : null),
    browser: overrides.browser || createBrowser(env, client, logger),
    scraper: overrides.scraper || createScraper(env, client),
    documentConverter: overrides.documentConverter || createDocumentConverter(env),
    mcpManager: overrides.mcpManager
      || (mcpServers.length ? new McpClientManager({ servers: mcpServers, logger }) : null),
    extraTools: createActivepiecesFlowTools(flows)
  };

  backends.close = async () => {
    await Promise.all([
      backends.browser && typeof backends.browser.close === 'function'
        ? backends.browser.close().catch(() => {})
        : null,
      backends.mcpManager ? backends.mcpManager.close().catch(() => {}) : null
    ]);
  };

  const enabled = [
    backends.sandbox && 'sandbox',
    backends.browser && `browser:${(env.AGENT_BROWSER || 'custom').toLowerCase()}`,
    backends.scraper && `scraper:${backends.scraper.name || 'custom'}`,
    backends.documentConverter && 'docling',
    mcpServers.length && `mcp:${mcpServers.map((s) => s.name).join(',')}`,
    flows.length && `activepieces:${flows.length}`
  ].filter(Boolean);
  if (enabled.length) logger.info(`agent tool backends: ${enabled.join(' ')}`);

  return backends;
}

module.exports = { createToolBackends, createDocumentConverter };
