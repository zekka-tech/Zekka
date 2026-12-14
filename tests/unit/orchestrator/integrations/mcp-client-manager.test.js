const http = require('http');
const {
  McpClientManager, parseMcpServers, toRegistrySchema, renderContent
} = require('../../../../src/orchestrator/integrations/mcp-client-manager');
const { ToolRegistry } = require('../../../../src/orchestrator/tools/tool-registry');

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

describe('parseMcpServers', () => {
  it('returns [] for empty config and normalises valid entries', () => {
    expect(parseMcpServers('')).toEqual([]);
    expect(parseMcpServers(undefined)).toEqual([]);
    const [server] = parseMcpServers('[{"name":"gh","url":"https://mcp.example.com/mcp"}]');
    expect(server).toEqual({
      name: 'gh', url: 'https://mcp.example.com/mcp', transport: 'auto', headers: {}, tools: null, timeoutMs: 60000
    });
  });

  it.each([
    ['not json', /not valid JSON/],
    ['{}', /must be a JSON array/],
    ['[{"name":"Bad Name","url":"https://x"}]', /name must match/],
    ['[{"name":"a","url":"ftp://x"}]', /must be http\(s\)/],
    ['[{"name":"a","url":"https://x","transport":"ws"}]', /transport must be/],
    ['[{"name":"a","url":"https://x","headers":{"k":1}}]', /headers must be an object of strings/],
    ['[{"name":"a","url":"https://x","tools":"x"}]', /tools must be an array/],
    ['[{"name":"a","url":"https://x"},{"name":"a","url":"https://y"}]', /duplicated/]
  ])('rejects %s', (raw, message) => {
    expect(() => parseMcpServers(raw)).toThrow(message);
  });
});

describe('toRegistrySchema / renderContent', () => {
  it('maps JSON Schema properties onto the flat registry schema', () => {
    expect(toRegistrySchema({
      type: 'object',
      properties: {
        q: { type: 'string', description: 'query' },
        n: { type: 'integer' },
        tags: { type: ['array', 'null'] },
        mode: { enum: ['a', 'b'] }
      },
      required: ['q']
    })).toEqual({
      q: { type: 'string', required: true, description: 'query' },
      n: { type: 'number', required: false },
      tags: { type: 'array', required: false },
      mode: { required: false, enum: ['a', 'b'] }
    });
    expect(toRegistrySchema(undefined)).toEqual({});
  });

  it('flattens content blocks to text', () => {
    expect(renderContent([
      { type: 'text', text: 'hello' },
      { type: 'image', data: 'x', mimeType: 'image/png' },
      { type: 'resource', resource: { uri: 'file://a', text: 'body' } },
      { type: 'resource_link', uri: 'file://b' }
    ])).toBe('hello\n[image content omitted]\nbody\n[resource file://b]');
  });
});

/** Fake SDK whose Client behaviour is scripted per transport class. */
function fakeSdk({ streamableFails = false, tools = [], callTool } = {}) {
  const created = [];
  class StreamableHTTPClientTransport {
    constructor(url, opts) { this.kind = 'streamable'; this.url = url; this.opts = opts; }
  }
  class SSEClientTransport {
    constructor(url, opts) { this.kind = 'sse'; this.url = url; this.opts = opts; }
  }
  class Client {
    constructor(info) { this.info = info; created.push(this); }

    async connect(transport) {
      this.transport = transport;
      if (transport.kind === 'streamable' && streamableFails) throw new Error('405');
    }

    async listTools() { return { tools }; }

    async callTool(params) { return callTool(params, this); }

    async close() { this.closed = true; }
  }
  return {
    sdk: { Client, StreamableHTTPClientTransport, SSEClientTransport }, created
  };
}

describe('McpClientManager (fake SDK)', () => {
  const server = {
    name: 'crm', url: 'https://crm.test/mcp', transport: 'auto', headers: { Authorization: 'Bearer k' }, tools: null, timeoutMs: 1000
  };

  it('falls back to SSE in auto mode and passes static headers', async () => {
    const { sdk, created } = fakeSdk({ streamableFails: true, tools: [{ name: 'find' }] });
    const mgr = new McpClientManager({ servers: [server], sdk, logger: silentLogger });
    await expect(mgr.connectAll()).resolves.toEqual([{ name: 'crm', ok: true, tools: 1 }]);
    const active = created[created.length - 1];
    expect(active.transport.kind).toBe('sse');
    expect(active.transport.opts.requestInit.headers).toEqual({ Authorization: 'Bearer k' });
  });

  it('applies the per-server tool allowlist and registers tools as restricted', async () => {
    const { sdk } = fakeSdk({ tools: [{ name: 'get.contact', description: 'Get' }, { name: 'delete_all' }] });
    const mgr = new McpClientManager({ servers: [{ ...server, tools: ['get*'] }], sdk, logger: silentLogger });
    await mgr.connectAll();
    const registry = new ToolRegistry({ logger: silentLogger });
    expect(mgr.registerTools(registry)).toEqual(['mcp__crm__get_contact']);
    expect(registry.isPermitted('mcp__crm__get_contact', null)).toBe(false);
    expect(registry.isPermitted('mcp__crm__get_contact', ['mcp__crm__*'])).toBe(true);
  });

  it('logs and skips a server that cannot connect', async () => {
    const { sdk } = fakeSdk({ streamableFails: true });
    const broken = { ...server, transport: 'streamable-http' };
    const mgr = new McpClientManager({ servers: [broken], sdk, logger: silentLogger });
    const [result] = await mgr.connectAll();
    expect(result).toMatchObject({ name: 'crm', ok: false, tools: 0 });
    expect(mgr.toolDefinitions()).toEqual([]);
  });

  it('replays read-only tools after a transport failure but never side-effecting ones', async () => {
    let calls = 0;
    const { sdk } = fakeSdk({
      tools: [
        { name: 'lookup', annotations: { readOnlyHint: true } },
        { name: 'send_email' }
      ],
      callTool: async (params) => {
        calls += 1;
        if (calls % 2 === 1) throw new Error('socket hang up');
        return { content: [{ type: 'text', text: `ok:${params.name}` }] };
      }
    });
    const mgr = new McpClientManager({ servers: [server], sdk, logger: silentLogger });
    await mgr.connectAll();
    const [lookup, send] = mgr.toolDefinitions();

    await expect(lookup.run({})).resolves.toMatchObject({ ok: true, output: { content: 'ok:lookup' } });
    await expect(send.run({})).rejects.toThrow(/may or may not have run/);
  });

  it('does not reconnect on protocol errors and maps isError results', async () => {
    const protocolError = Object.assign(new Error('MCP error -32602: bad params'), { name: 'McpError', code: -32602 });
    const { sdk, created } = fakeSdk({
      tools: [{ name: 'a' }, { name: 'b' }],
      callTool: async (params) => {
        if (params.name === 'a') throw protocolError;
        return { isError: true, content: [{ type: 'text', text: 'denied' }] };
      }
    });
    const mgr = new McpClientManager({ servers: [server], sdk, logger: silentLogger });
    await mgr.connectAll();
    const before = created.length;
    const [a, b] = mgr.toolDefinitions();
    await expect(a.run({})).rejects.toThrow(/bad params/);
    expect(created).toHaveLength(before);
    await expect(b.run({})).resolves.toEqual({ ok: false, error: 'denied' });
  });
});

describe('McpClientManager against a real MCP server (SDK, Streamable HTTP)', () => {
  /* eslint-disable import/extensions */
  const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
  const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
  /* eslint-enable import/extensions */

  let httpServer;
  let url;
  let lastAuth;

  function buildServer() {
    const mcp = new Server({ name: 'calc', version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{
        name: 'add',
        description: 'Add two numbers',
        inputSchema: {
          type: 'object',
          properties: { a: { type: 'number', description: 'first' }, b: { type: 'number' } },
          required: ['a', 'b']
        }
      }]
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { a, b } = request.params.arguments;
      return { content: [{ type: 'text', text: String(a + b) }] };
    });
    return mcp;
  }

  beforeAll(async () => {
    httpServer = http.createServer(async (req, res) => {
      lastAuth = req.headers.authorization;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
      const mcp = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close(); mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise((resolve) => { httpServer.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${httpServer.address().port}/mcp`;
  });

  afterAll(() => new Promise((resolve) => { httpServer.close(resolve); }));

  it('connects, maps the schema and calls the tool with static auth', async () => {
    const mgr = new McpClientManager({
      servers: parseMcpServers(JSON.stringify([{ name: 'calc', url, headers: { Authorization: 'Bearer t0k' } }])),
      logger: silentLogger
    });
    try {
      await expect(mgr.connectAll()).resolves.toEqual([{ name: 'calc', ok: true, tools: 1 }]);
      const registry = new ToolRegistry({ logger: silentLogger });
      mgr.registerTools(registry);
      expect(registry.describe()[0].schema).toEqual({
        a: { type: 'number', required: true, description: 'first' },
        b: { type: 'number', required: true }
      });
      const result = await registry.invoke('mcp__calc__add', { a: 2, b: 40 });
      expect(result).toEqual({
        ok: true, output: { server: 'calc', tool: 'add', content: '42', truncated: false }
      });
      expect(lastAuth).toBe('Bearer t0k');
    } finally {
      await mgr.close();
    }
  });
});
