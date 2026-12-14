/**
 * McpClientManager - connects to remote MCP servers and exposes their tools to
 * the agent loop as ordinary ToolRegistry tools named `mcp__<server>__<tool>`.
 *
 * Configured by the operator via MCP_SERVERS (JSON array):
 *   [{ "name": "github", "url": "https://mcp.example.com/mcp",
 *      "headers": { "Authorization": "Bearer ..." },
 *      "transport": "auto" | "streamable-http" | "sse",
 *      "tools": ["search_issues", "get_*"],      // optional allowlist (globs)
 *      "timeoutMs": 60000 }]
 *
 * Remote servers are reached over Streamable HTTP, falling back to legacy SSE
 * when `transport` is "auto". Static headers cover API-key / bearer auth;
 * interactive OAuth servers need a token minted out of band.
 *
 * Every MCP tool is registered as `restricted`: agents only see it when their
 * registry definition grants it explicitly (e.g. "mcp__github__*"), because
 * MCP tools can have side effects in external systems.
 *
 * @module orchestrator/integrations/mcp-client-manager
 */

const { globToRegExp } = require('../tools/tool-registry');

const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const OUTPUT_CAP = 40 * 1024;
const DESCRIPTION_CAP = 600;
const ARG_DESCRIPTION_CAP = 200;
const DEFAULT_TIMEOUT_MS = 60 * 1000;
const MAX_TOOLS_PER_SERVER = 200;
const REGISTRY_TYPES = new Set(['string', 'number', 'boolean', 'array', 'object']);

/** Registry tool names are `[a-zA-Z0-9_-]`; MCP allows a wider set. */
function sanitizeName(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * Parse and validate MCP_SERVERS. Throws with a precise message on bad config
 * so misconfiguration fails at startup, not mid-run.
 * @param {string|Array|undefined} raw
 * @returns {Array<Object>}
 */
function parseMcpServers(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch (err) {
      throw new Error(`MCP_SERVERS is not valid JSON: ${err.message}`);
    }
  }
  if (!Array.isArray(list)) throw new Error('MCP_SERVERS must be a JSON array');
  const seen = new Set();
  return list.map((entry, i) => {
    const where = `MCP_SERVERS[${i}]`;
    if (!entry || typeof entry !== 'object') throw new Error(`${where} must be an object`);
    if (!SERVER_NAME_RE.test(entry.name || '')) {
      throw new Error(`${where}.name must match ${SERVER_NAME_RE}`);
    }
    if (seen.has(entry.name)) throw new Error(`${where}.name "${entry.name}" is duplicated`);
    seen.add(entry.name);
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      throw new Error(`${where}.url is not a valid URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`${where}.url must be http(s)`);
    }
    const transport = entry.transport || 'auto';
    if (!['auto', 'streamable-http', 'sse'].includes(transport)) {
      throw new Error(`${where}.transport must be auto, streamable-http or sse`);
    }
    const headers = entry.headers || {};
    if (typeof headers !== 'object' || Array.isArray(headers)
      || Object.values(headers).some((v) => typeof v !== 'string')) {
      throw new Error(`${where}.headers must be an object of strings`);
    }
    if (entry.tools !== undefined
      && (!Array.isArray(entry.tools) || entry.tools.some((t) => typeof t !== 'string'))) {
      throw new Error(`${where}.tools must be an array of tool names/globs`);
    }
    return {
      name: entry.name,
      url: url.toString(),
      transport,
      headers,
      tools: entry.tools || null,
      timeoutMs: Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0
        ? entry.timeoutMs
        : DEFAULT_TIMEOUT_MS
    };
  });
}

/** Map an MCP JSON Schema inputSchema onto the ToolRegistry's flat schema. */
function toRegistrySchema(inputSchema) {
  const properties = (inputSchema && inputSchema.properties) || {};
  const required = new Set((inputSchema && inputSchema.required) || []);
  const schema = {};
  for (const [key, spec] of Object.entries(properties)) {
    let type = spec && (Array.isArray(spec.type)
      ? spec.type.find((t) => t !== 'null')
      : spec.type);
    if (type === 'integer') type = 'number';
    schema[key] = {
      ...(REGISTRY_TYPES.has(type) ? { type } : {}),
      required: required.has(key),
      ...(spec && spec.description
        ? { description: String(spec.description).slice(0, ARG_DESCRIPTION_CAP) }
        : {}),
      ...(spec && Array.isArray(spec.enum) ? { enum: spec.enum.slice(0, 20) } : {})
    };
  }
  return schema;
}

/** Flatten an MCP CallToolResult into a text observation. */
function renderContent(content) {
  return (Array.isArray(content) ? content : [])
    .map((block) => {
      if (!block) return '';
      if (block.type === 'text') return block.text;
      if (block.type === 'resource' && block.resource) {
        return block.resource.text ?? `[resource ${block.resource.uri}]`;
      }
      if (block.type === 'resource_link') return `[resource ${block.uri}]`;
      return `[${block.type} content omitted]`;
    })
    .filter(Boolean)
    .join('\n');
}

// The SDK's exports map only resolves explicit `.js` subpaths.
/* eslint-disable import/extensions */
function defaultSdk() {
  return {
    Client: require('@modelcontextprotocol/sdk/client/index.js').Client,
    StreamableHTTPClientTransport:
      require('@modelcontextprotocol/sdk/client/streamableHttp.js').StreamableHTTPClientTransport,
    SSEClientTransport: require('@modelcontextprotocol/sdk/client/sse.js').SSEClientTransport
  };
}
/* eslint-enable import/extensions */

class McpClientManager {
  /**
   * @param {Object} options
   * @param {Array<Object>} options.servers - output of parseMcpServers()
   * @param {Object} [options.logger]
   * @param {Object} [options.sdk] - { Client, StreamableHTTPClientTransport, SSEClientTransport } (tests)
   * @param {{name: string, version: string}} [options.clientInfo]
   */
  constructor(options = {}) {
    this.servers = options.servers || [];
    this.logger = options.logger || console;
    this._sdk = options.sdk || null;
    this.clientInfo = options.clientInfo || { name: 'zekka-orchestrator', version: '1.0.0' };
    this.connections = new Map(); // server name -> { client, tools: [] }
  }

  get sdk() {
    if (!this._sdk) this._sdk = defaultSdk();
    return this._sdk;
  }

  async _open(server) {
    const { Client, StreamableHTTPClientTransport, SSEClientTransport } = this.sdk;
    const requestInit = { headers: server.headers };
    const attempt = async (Transport) => {
      const client = new Client(this.clientInfo);
      const transport = new Transport(new URL(server.url), { requestInit });
      await client.connect(transport, { timeout: server.timeoutMs });
      return client;
    };
    if (server.transport === 'sse') return attempt(SSEClientTransport);
    try {
      return await attempt(StreamableHTTPClientTransport);
    } catch (err) {
      if (server.transport !== 'auto') throw err;
      this.logger.info(`mcp: ${server.name} has no Streamable HTTP endpoint, trying SSE`);
      return attempt(SSEClientTransport);
    }
  }

  async _listTools(client, server) {
    const allow = server.tools ? server.tools.map(globToRegExp) : null;
    const tools = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: server.timeoutMs });
      for (const tool of page.tools || []) {
        if (!allow || allow.some((re) => re.test(tool.name))) tools.push(tool);
      }
      cursor = page.nextCursor;
    } while (cursor && tools.length < MAX_TOOLS_PER_SERVER);
    return tools.slice(0, MAX_TOOLS_PER_SERVER);
  }

  /**
   * Connect to every configured server. A server that fails is logged and
   * skipped; it never blocks the others or orchestrator startup.
   * @returns {Promise<Array<{ name: string, ok: boolean, tools: number, error?: string }>>}
   */
  async connectAll() {
    return Promise.all(this.servers.map(async (server) => {
      try {
        const client = await this._open(server);
        const tools = await this._listTools(client, server);
        this.connections.set(server.name, { client, tools, server });
        this.logger.info(`mcp: connected to ${server.name} (${tools.length} tools)`);
        return { name: server.name, ok: true, tools: tools.length };
      } catch (err) {
        this.logger.warn(`mcp: could not connect to ${server.name}: ${err.message}`);
        return {
          name: server.name, ok: false, tools: 0, error: err.message
        };
      }
    }));
  }

  /** Reconnect a server once after a transport failure. */
  async _reconnect(serverName) {
    const conn = this.connections.get(serverName);
    if (!conn) throw new Error(`mcp server "${serverName}" is not connected`);
    await conn.client.close().catch(() => {});
    conn.client = await this._open(conn.server);
    return conn.client;
  }

  async _call(serverName, tool, args) {
    const conn = this.connections.get(serverName);
    if (!conn) throw new Error(`mcp server "${serverName}" is not connected`);
    const params = { name: tool.name, arguments: args || {} };
    const opts = { timeout: conn.server.timeoutMs };
    try {
      return await conn.client.callTool(params, undefined, opts);
    } catch (err) {
      // Protocol-level errors (McpError: invalid params, timeouts) are the
      // tool's answer. Transport failures (dropped connection, expired session)
      // get a reconnect; the call is replayed only when the server marks the
      // tool read-only or idempotent, so a side effect never runs twice.
      if (err && err.name === 'McpError') throw err;
      const client = await this._reconnect(serverName);
      const hints = tool.annotations || {};
      if (hints.readOnlyHint === true || hints.idempotentHint === true) {
        return client.callTool(params, undefined, opts);
      }
      throw new Error(
        `connection to ${serverName} was reset (${err.message}); the call may or may not `
        + 'have run, verify before retrying'
      );
    }
  }

  /** ToolRegistry-compatible definitions for every connected MCP tool. */
  toolDefinitions() {
    const defs = [];
    for (const [serverName, { tools }] of this.connections) {
      for (const tool of tools) {
        const name = `mcp__${serverName}__${sanitizeName(tool.name)}`;
        defs.push({
          name,
          restricted: true,
          description: `[MCP ${serverName}] ${String(tool.description || tool.title || tool.name)
            .slice(0, DESCRIPTION_CAP)}`,
          schema: toRegistrySchema(tool.inputSchema),
          run: async (args) => {
            const result = await this._call(serverName, tool, args);
            const text = renderContent(result.content);
            if (result.isError) {
              return { ok: false, error: text.slice(0, OUTPUT_CAP) || 'MCP tool reported an error' };
            }
            const truncated = text.length > OUTPUT_CAP;
            return {
              ok: true,
              output: {
                server: serverName,
                tool: tool.name,
                content: truncated ? text.slice(0, OUTPUT_CAP) : text,
                truncated,
                ...(result.structuredContent && !text
                  ? { structured: result.structuredContent }
                  : {})
              }
            };
          }
        });
      }
    }
    return defs;
  }

  /**
   * Register MCP tools into a ToolRegistry, skipping any name already taken.
   * @returns {string[]} registered tool names
   */
  registerTools(registry) {
    const registered = [];
    for (const def of this.toolDefinitions()) {
      if (registry.has(def.name)) {
        this.logger.warn(`mcp: tool name ${def.name} already registered, skipping`);
        continue;
      }
      registry.register(def);
      registered.push(def.name);
    }
    return registered;
  }

  async close() {
    await Promise.all([...this.connections.values()].map(
      ({ client }) => client.close().catch(() => {})
    ));
    this.connections.clear();
  }
}

module.exports = {
  McpClientManager,
  parseMcpServers,
  toRegistrySchema,
  renderContent
};
