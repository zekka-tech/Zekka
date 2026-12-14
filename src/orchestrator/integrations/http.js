/**
 * Small JSON-over-HTTP helper shared by the integration clients (agent-tools
 * sidecar, Firecrawl, Docling, Activepieces). Adds a hard timeout, consistent
 * error objects, and never leaks credentials into error messages.
 *
 * @module orchestrator/integrations/http
 */

const DEFAULT_TIMEOUT_MS = 30 * 1000;
const ERROR_BODY_CAP = 500;

class HttpError extends Error {
  /**
   * @param {string} message
   * @param {Object} [details]
   * @param {number} [details.status] HTTP status (0 for network/timeout errors)
   * @param {string} [details.code] machine-readable code from the remote body
   */
  constructor(message, { status = 0, code = null } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function resolveFetch(fetchImpl) {
  const impl = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (typeof impl !== 'function') throw new HttpError('no fetch implementation available');
  return impl;
}

/** Pull a human-readable message out of a JSON or text error body. */
function describeErrorBody(text) {
  if (!text) return '';
  try {
    const body = JSON.parse(text);
    const msg = body.error || body.message || body.detail;
    if (typeof msg === 'string') return msg.slice(0, ERROR_BODY_CAP);
    if (msg) return JSON.stringify(msg).slice(0, ERROR_BODY_CAP);
  } catch {
    /* not JSON */
  }
  return text.slice(0, ERROR_BODY_CAP);
}

function errorCode(text) {
  try {
    const { code } = JSON.parse(text);
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

/**
 * Perform an HTTP request and parse a JSON response.
 *
 * @param {Object} options
 * @param {string} options.url
 * @param {string} [options.method='GET']
 * @param {Object} [options.headers]
 * @param {*} [options.json] - serialised as the JSON request body
 * @param {*} [options.body] - raw body (e.g. FormData); ignored when `json` is set
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 * @param {string} [options.service] - label used in error messages
 * @returns {Promise<*>} parsed JSON (or null for an empty body)
 */
async function requestJson({
  url,
  method = 'GET',
  headers = {},
  json,
  body,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl,
  service = 'remote service'
}) {
  const doFetch = resolveFetch(fetchImpl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const init = {
    method,
    headers: { Accept: 'application/json', ...headers },
    signal: controller.signal,
    redirect: 'error'
  };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  } else if (body !== undefined) {
    init.body = body;
  }

  let res;
  let text;
  try {
    res = await doFetch(url, init);
    text = await res.text();
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new HttpError(`${service} timed out after ${timeoutMs}ms`, { code: 'timeout' });
    }
    throw new HttpError(`${service} request failed: ${err.message}`, { code: 'network' });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const detail = describeErrorBody(text);
    throw new HttpError(
      `${service} returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`,
      { status: res.status, code: errorCode(text) }
    );
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(`${service} returned a non-JSON response`, { status: res.status });
  }
}

/** Join a base URL and a path without doubling or dropping slashes. */
function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}/${String(path).replace(/^\/+/, '')}`;
}

module.exports = { requestJson, joinUrl, HttpError, DEFAULT_TIMEOUT_MS };
