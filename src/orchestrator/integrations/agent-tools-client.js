/**
 * Client for the Python agent-tools sidecar (services/agent-tools):
 * Scrapling scrape/crawl/page and browser-use browse, behind a bearer token.
 *
 * @module orchestrator/integrations/agent-tools-client
 */

const { requestJson, joinUrl } = require('./http');

const DEFAULT_TIMEOUT_MS = 60 * 1000;
// Browse runs are multi-step agent sessions; give them their own ceiling.
const BROWSE_TIMEOUT_PADDING_MS = 30 * 1000;

class AgentToolsClient {
  /**
   * @param {Object} options
   * @param {string} options.baseUrl - e.g. http://agent-tools:8088
   * @param {string} [options.token] - AGENT_TOOLS_TOKEN
   * @param {number} [options.timeoutMs=60s]
   * @param {Function} [options.fetchImpl]
   */
  constructor(options = {}) {
    if (!options.baseUrl) throw new Error('AgentToolsClient requires a baseUrl');
    this.baseUrl = options.baseUrl;
    this.token = options.token || '';
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl;
  }

  _post(path, json, timeoutMs = this.timeoutMs) {
    return requestJson({
      url: joinUrl(this.baseUrl, path),
      method: 'POST',
      headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
      json,
      timeoutMs,
      fetchImpl: this.fetchImpl,
      service: 'agent-tools'
    });
  }

  health() {
    return requestJson({
      url: joinUrl(this.baseUrl, '/health'),
      timeoutMs: 5000,
      fetchImpl: this.fetchImpl,
      service: 'agent-tools'
    });
  }

  scrape(body) {
    return this._post('/v1/scrape', body);
  }

  crawl(body) {
    const deadlineMs = (body.deadline_s || 120) * 1000;
    return this._post('/v1/crawl', body, Math.max(this.timeoutMs, deadlineMs + 15000));
  }

  page(body) {
    return this._post('/v1/page', body);
  }

  browse(body) {
    const runMs = (body.timeout_s || 180) * 1000;
    return this._post('/v1/browse', body, runMs + BROWSE_TIMEOUT_PADDING_MS);
  }
}

module.exports = { AgentToolsClient };
