const {
  parseActivepiecesFlows, createActivepiecesFlowTools
} = require('../../../../src/orchestrator/integrations/activepieces-flows');
const { createToolBackends } = require('../../../../src/orchestrator/backends');
const { RemoteBrowser } = require('../../../../src/orchestrator/browser/remote-browser');
const { PlaywrightBrowser } = require('../../../../src/orchestrator/browser/playwright-browser');
const { ScraplingScraper } = require('../../../../src/orchestrator/scrapers/scrapling-scraper');
const { FirecrawlScraper } = require('../../../../src/orchestrator/scrapers/firecrawl-scraper');
const { DockerSandbox } = require('../../../../src/orchestrator/sandbox/docker-sandbox');
const { McpClientManager } = require('../../../../src/orchestrator/integrations/mcp-client-manager');

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const FLOW = {
  name: 'create_lead',
  description: 'Create a CRM lead',
  url: 'https://ap.test/api/v1/webhooks/abc/sync',
  schema: { email: { type: 'string', required: true } },
  headers: { 'x-secret': 's' }
};

describe('parseActivepiecesFlows', () => {
  it('normalises valid flows', () => {
    expect(parseActivepiecesFlows(JSON.stringify([FLOW]))).toEqual([{ ...FLOW, timeoutMs: 30000 }]);
    expect(parseActivepiecesFlows('')).toEqual([]);
  });

  it.each([
    [[{ ...FLOW, name: 'Bad-Name' }], /name must match/],
    [[{ ...FLOW, description: '' }], /description is required/],
    [[{ ...FLOW, url: 'file:///etc/passwd' }], /must be http\(s\)/],
    [[{ ...FLOW, schema: { email: { type: 'date' } } }], /schema.email/],
    [[FLOW, FLOW], /duplicated/]
  ])('rejects invalid config %#', (flows, message) => {
    expect(() => parseActivepiecesFlows(JSON.stringify(flows))).toThrow(message);
  });
});

describe('createActivepiecesFlowTools', () => {
  it('builds restricted tools that POST args to the webhook', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true, status: 200, text: async () => '{"leadId":"L1"}'
    });
    const [tool] = createActivepiecesFlowTools(parseActivepiecesFlows([FLOW]), { fetchImpl });
    expect(tool).toMatchObject({ name: 'activepieces__create_lead', restricted: true, schema: FLOW.schema });

    const out = await tool.run({ email: 'a@b.c' });
    expect(out).toEqual({ ok: true, output: { flow: 'create_lead', truncated: false, response: { leadId: 'L1' } } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(FLOW.url);
    expect(init.method).toBe('POST');
    expect(init.headers['x-secret']).toBe('s');
    expect(JSON.parse(init.body)).toEqual({ email: 'a@b.c' });
  });

  it('returns a structured error when the flow fails', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' });
    const [tool] = createActivepiecesFlowTools(parseActivepiecesFlows([FLOW]), { fetchImpl });
    await expect(tool.run({ email: 'x' })).resolves.toEqual({
      ok: false, error: 'activepieces flow create_lead returned HTTP 500: boom'
    });
  });
});

describe('createToolBackends', () => {
  const make = (env, overrides) => createToolBackends({ env, logger: silentLogger, overrides });

  it('returns no backends for an empty environment', () => {
    const b = make({});
    expect(b).toMatchObject({
      sandbox: null, browser: null, scraper: null, documentConverter: null, mcpManager: null, extraTools: []
    });
  });

  it('wires the sidecar for browser and scraping (auto)', () => {
    const b = make({ AGENT_TOOLS_URL: 'http://tools:8088', AGENT_BROWSER: 'agent-tools' });
    expect(b.browser).toBeInstanceOf(RemoteBrowser);
    expect(b.scraper).toBeInstanceOf(ScraplingScraper);
    expect(make({ AGENT_TOOLS_URL: 'http://t', AGENT_BROWSER: 'browser-use' }).browser).toBeInstanceOf(RemoteBrowser);
  });

  it('selects Firecrawl when keyed and no sidecar is configured', () => {
    expect(make({ FIRECRAWL_API_KEY: 'fc' }).scraper).toBeInstanceOf(FirecrawlScraper);
    expect(make({ FIRECRAWL_API_KEY: 'fc', WEB_SCRAPER: 'none' }).scraper).toBeNull();
  });

  it('keeps the existing sandbox / playwright selection', () => {
    const b = make({ AGENT_SANDBOX: 'docker', AGENT_BROWSER: 'playwright' });
    expect(b.sandbox).toBeInstanceOf(DockerSandbox);
    expect(b.browser).toBeInstanceOf(PlaywrightBrowser);
  });

  it('builds MCP and Activepieces integrations from JSON config', () => {
    const b = make({
      MCP_SERVERS: '[{"name":"gh","url":"https://mcp.test/mcp"}]',
      ACTIVEPIECES_FLOWS: JSON.stringify([FLOW])
    });
    expect(b.mcpManager).toBeInstanceOf(McpClientManager);
    expect(b.extraTools.map((t) => t.name)).toEqual(['activepieces__create_lead']);
  });

  it('prefers explicit overrides', () => {
    const browser = { run: jest.fn() };
    expect(make({ AGENT_BROWSER: 'playwright' }, { browser }).browser).toBe(browser);
  });

  it.each([
    [{ AGENT_BROWSER: 'agent-tools' }, /requires AGENT_TOOLS_URL/],
    [{ AGENT_BROWSER: 'selenium' }, /unknown AGENT_BROWSER/],
    [{ WEB_SCRAPER: 'scrapling' }, /requires AGENT_TOOLS_URL/],
    [{ WEB_SCRAPER: 'firecrawl' }, /requires FIRECRAWL_API_KEY/],
    [{ WEB_SCRAPER: 'wget' }, /unknown WEB_SCRAPER/],
    [{ MCP_SERVERS: '{' }, /MCP_SERVERS is not valid JSON/]
  ])('fails fast on misconfiguration %#', (env, message) => {
    expect(() => make(env)).toThrow(message);
  });

  it('closes the browser and MCP sessions', async () => {
    const browser = { run: jest.fn(), close: jest.fn().mockResolvedValue() };
    const mcpManager = { close: jest.fn().mockResolvedValue() };
    const b = make({}, { browser, mcpManager });
    await b.close();
    expect(browser.close).toHaveBeenCalled();
    expect(mcpManager.close).toHaveBeenCalled();
  });
});
