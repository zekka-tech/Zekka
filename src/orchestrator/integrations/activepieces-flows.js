/**
 * Activepieces flows as agent tools.
 *
 * Activepieces (MIT core, 280+ integrations) is Zekka's integration layer for
 * SaaS actions: build a flow with a Webhook trigger (ideally ending in "Return
 * Response" and called on its `/sync` URL), then expose it here. Each flow
 * becomes a `restricted` tool `activepieces__<name>` that POSTs the agent's
 * args as JSON to the webhook and returns the flow's response.
 *
 * Configured by the operator via ACTIVEPIECES_FLOWS (JSON array):
 *   [{ "name": "create_crm_lead",
 *      "description": "Create a lead in the CRM",
 *      "url": "https://ap.example.com/api/v1/webhooks/<flowId>/sync",
 *      "schema": { "email": { "type": "string", "required": true } },
 *      "headers": { "x-zekka-secret": "..." },     // matches the trigger's auth
 *      "timeoutMs": 30000 }]
 *
 * Activepieces' own MCP server needs interactive OAuth, so it cannot be used by
 * a headless orchestrator; webhook flows are the supported server-side path.
 *
 * @module orchestrator/integrations/activepieces-flows
 */

const { requestJson } = require('./http');

const FLOW_NAME_RE = /^[a-z0-9][a-z0-9_]{0,47}$/;
const REGISTRY_TYPES = new Set(['string', 'number', 'boolean', 'array', 'object']);
const OUTPUT_CAP = 40 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 1000;

function validateSchema(schema, where) {
  if (schema === undefined) return {};
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error(`${where}.schema must be an object`);
  }
  for (const [arg, spec] of Object.entries(schema)) {
    if (!spec || typeof spec !== 'object' || (spec.type && !REGISTRY_TYPES.has(spec.type))) {
      throw new Error(`${where}.schema.${arg} must be { type?: string|number|boolean|array|object, required?: boolean }`);
    }
  }
  return schema;
}

/**
 * Parse and validate ACTIVEPIECES_FLOWS.
 * @param {string|Array|undefined} raw
 * @returns {Array<Object>}
 */
function parseActivepiecesFlows(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch (err) {
      throw new Error(`ACTIVEPIECES_FLOWS is not valid JSON: ${err.message}`);
    }
  }
  if (!Array.isArray(list)) throw new Error('ACTIVEPIECES_FLOWS must be a JSON array');
  const seen = new Set();
  return list.map((flow, i) => {
    const where = `ACTIVEPIECES_FLOWS[${i}]`;
    if (!flow || typeof flow !== 'object') throw new Error(`${where} must be an object`);
    if (!FLOW_NAME_RE.test(flow.name || '')) throw new Error(`${where}.name must match ${FLOW_NAME_RE}`);
    if (seen.has(flow.name)) throw new Error(`${where}.name "${flow.name}" is duplicated`);
    seen.add(flow.name);
    if (!flow.description || typeof flow.description !== 'string') {
      throw new Error(`${where}.description is required (agents choose tools by it)`);
    }
    let url;
    try {
      url = new URL(flow.url);
    } catch {
      throw new Error(`${where}.url is not a valid URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${where}.url must be http(s)`);
    const headers = flow.headers || {};
    if (typeof headers !== 'object' || Array.isArray(headers)
      || Object.values(headers).some((v) => typeof v !== 'string')) {
      throw new Error(`${where}.headers must be an object of strings`);
    }
    return {
      name: flow.name,
      description: flow.description.slice(0, 600),
      url: url.toString(),
      schema: validateSchema(flow.schema, where),
      headers,
      timeoutMs: Number.isFinite(flow.timeoutMs) && flow.timeoutMs > 0 ? flow.timeoutMs : DEFAULT_TIMEOUT_MS
    };
  });
}

/**
 * Build ToolRegistry tools for the configured flows.
 * @param {Array<Object>} flows - output of parseActivepiecesFlows()
 * @param {Object} [options]
 * @param {Function} [options.fetchImpl]
 * @returns {Array<Object>}
 */
function createActivepiecesFlowTools(flows, options = {}) {
  return flows.map((flow) => ({
    name: `activepieces__${flow.name}`,
    restricted: true,
    description: `[Activepieces flow] ${flow.description}`,
    schema: flow.schema,
    async run(args) {
      try {
        const response = await requestJson({
          url: flow.url,
          method: 'POST',
          headers: flow.headers,
          json: args || {},
          timeoutMs: flow.timeoutMs,
          fetchImpl: options.fetchImpl,
          service: `activepieces flow ${flow.name}`
        });
        const text = JSON.stringify(response ?? null);
        if (text.length > OUTPUT_CAP) {
          return { ok: true, output: { flow: flow.name, truncated: true, response: text.slice(0, OUTPUT_CAP) } };
        }
        return { ok: true, output: { flow: flow.name, truncated: false, response } };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }
  }));
}

module.exports = { parseActivepiecesFlows, createActivepiecesFlowTools };
