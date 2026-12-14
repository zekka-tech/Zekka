/**
 * web_fetch tool - fetch a public HTTP(S) URL and return its text body.
 *
 * Model-supplied URLs are untrusted, so this tool:
 *   - allows only http/https and rejects localhost / non-public IP literals
 *   - connects through a DNS-pinned lookup that refuses non-public addresses
 *     at connect time, and re-validates every redirect hop (safeDownload)
 *   - caps the response size and time
 *
 * `fetchPublicText` is shared with the fetch-based fallbacks of the browser
 * and web_scrape tools. An injected `ctx.fetchImpl` (tests, custom transports)
 * replaces the guarded transport; production code does not inject one.
 *
 * @module orchestrator/tools/web-fetch.tool
 */

const { safeDownload, assertPublicUrl } = require('../integrations/safe-download');

const OUTPUT_CAP = 40 * 1024; // keep observations context-window friendly
const DEFAULT_TIMEOUT_MS = 15 * 1000;

/**
 * GET a public URL as text, reading at most `maxBytes` of the body.
 * @param {URL} url - already checked with assertPublicUrl
 * @returns {Promise<{ url: string, status: number, contentType: string|null,
 *   text: string, truncated: boolean }>} url is the final URL after redirects
 */
async function fetchPublicText(url, ctx, { maxBytes, timeoutMs, userAgent }) {
  const headers = { 'User-Agent': userAgent };
  if (typeof ctx.fetchImpl !== 'function') {
    const res = await safeDownload(url.toString(), {
      maxBytes,
      timeoutMs,
      truncate: true,
      allowHttpErrors: true,
      lookupImpl: ctx.dnsLookup,
      headers
    });
    return {
      url: res.url,
      status: res.status,
      contentType: res.contentType,
      text: res.buffer.toString('utf8'),
      truncated: res.truncated
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await ctx.fetchImpl(url.toString(), {
      signal: controller.signal, redirect: 'follow', headers
    });
    const text = await res.text();
    return {
      url: res.url || url.toString(),
      status: res.status,
      contentType: res.headers?.get?.('content-type') || null,
      text: text.length > maxBytes ? text.slice(0, maxBytes) : text,
      truncated: text.length > maxBytes
    };
  } finally {
    clearTimeout(timer);
  }
}

const webFetchTool = {
  name: 'web_fetch',
  description:
    'Fetch a public http(s) URL and return its text body. args: { url: string, '
    + 'maxBytes?: number }. Private/loopback hosts are blocked. Response is truncated.',
  schema: {
    url: { type: 'string', required: true },
    maxBytes: { type: 'number', required: false }
  },

  async run(args, ctx = {}) {
    let url;
    try {
      url = assertPublicUrl(args.url);
    } catch (err) {
      return { ok: false, error: err.message };
    }

    const cap = Number.isFinite(args.maxBytes) && args.maxBytes > 0
      ? Math.min(Math.floor(args.maxBytes), OUTPUT_CAP)
      : OUTPUT_CAP;

    try {
      // UTF-8 is at most 4 bytes per character, so 4×cap bytes always covers cap characters.
      const res = await fetchPublicText(url, ctx, {
        maxBytes: cap * 4,
        timeoutMs: ctx.fetchTimeoutMs || DEFAULT_TIMEOUT_MS,
        userAgent: 'ZekkaAgent/1.0'
      });
      const truncated = res.truncated || res.text.length > cap;
      return {
        ok: true,
        output: {
          url: res.url,
          status: res.status,
          contentType: res.contentType,
          truncated,
          body: res.text.slice(0, cap)
        }
      };
    } catch (err) {
      return { ok: false, error: `fetch failed: ${err.message}` };
    }
  }
};

module.exports = { webFetchTool, assertPublicUrl, fetchPublicText };
