/**
 * browser tool - navigate the web and read page content.
 *
 * Two execution modes:
 *   - Real headless browser (preferred): if `ctx.browser.run` is injected, the
 *     full action set (read / links / click, plus "task" on backends that
 *     support goal-driven browsing) is delegated to it. Backends: Playwright
 *     (in-process) or the agent-tools sidecar (Scrapling + browser-use).
 *   - Fetch-based read-only default: without a headless driver, the tool fetches
 *     the URL (SSRF-guarded, through web_fetch's transport) and returns either
 *     extracted visible text ("read") or the outbound links ("links").
 *     Interactive actions like "click" require a real browser and are refused.
 *
 * @module orchestrator/tools/browser.tool
 */

const { assertPublicUrl, fetchPublicText } = require('./web-fetch.tool');

const OUTPUT_CAP = 40 * 1024;
const MAX_HTML_BYTES = 5 * 1024 * 1024; // raw page cap before text extraction
const DEFAULT_TIMEOUT_MS = 20 * 1000;

/** Very small HTML → text/links extractor (no external deps). */
function stripToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractLinks(html, baseUrl) {
  const links = [];
  const re = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match = re.exec(html);
  while (match !== null && links.length < 200) {
    const href = match[1];
    const text = stripToText(match[2]).slice(0, 120);
    try {
      links.push({ href: new URL(href, baseUrl).toString(), text });
    } catch {
      /* skip malformed hrefs */
    }
    match = re.exec(html);
  }
  return links;
}

const browserTool = {
  name: 'browser',
  description:
    'Browse the web. args: { action: "read"|"links"|"click"|"task", url?: string, '
    + 'selector?: string, task?: string, maxSteps?: number, allowedDomains?: string[] }. '
    + '"read" returns visible text, "links" returns outbound links, "click" clicks '
    + '`selector` then returns the page text. "task" hands a natural-language goal '
    + '(e.g. "find the pricing for the Pro plan") to an autonomous browser agent that '
    + 'navigates, clicks and types until done; `url` is the optional start page. '
    + '"click" and "task" need a headless browser backend.',
  schema: {
    action: { type: 'string', required: true },
    url: { type: 'string', required: false },
    selector: { type: 'string', required: false },
    task: { type: 'string', required: false },
    maxSteps: { type: 'number', required: false },
    allowedDomains: { type: 'array', required: false }
  },

  async run(args, ctx = {}) {
    const action = String(args.action || 'read').toLowerCase();

    if (action === 'task' && !args.task) {
      return { ok: false, error: 'the "task" action requires a `task` description' };
    }

    // --- Preferred path: a real headless browser backend ---
    if (ctx.browser && typeof ctx.browser.run === 'function') {
      if (Array.isArray(ctx.browser.actions) && !ctx.browser.actions.includes(action)) {
        return {
          ok: false,
          error: `the configured browser backend does not support "${action}" `
            + `(supported: ${ctx.browser.actions.join(', ')})`
        };
      }
      try {
        const result = await ctx.browser.run({
          action,
          url: args.url,
          selector: args.selector,
          task: args.task,
          maxSteps: args.maxSteps,
          allowedDomains: args.allowedDomains,
          timeoutMs: ctx.browserTimeoutMs || DEFAULT_TIMEOUT_MS
        });
        return { ok: true, output: { headless: true, ...result } };
      } catch (err) {
        return { ok: false, error: `browser action failed: ${err.message}` };
      }
    }

    // --- Fetch-based read-only fallback ---
    if (action === 'click' || action === 'task') {
      return {
        ok: false,
        error: `the "${action}" action requires a headless browser backend (set AGENT_BROWSER)`
      };
    }
    if (action !== 'read' && action !== 'links') {
      return { ok: false, error: `unsupported action "${args.action}"` };
    }

    let url;
    try {
      url = assertPublicUrl(args.url);
    } catch (err) {
      return { ok: false, error: err.message };
    }

    try {
      const res = await fetchPublicText(url, ctx, {
        maxBytes: MAX_HTML_BYTES,
        timeoutMs: ctx.browserTimeoutMs || DEFAULT_TIMEOUT_MS,
        userAgent: 'ZekkaAgent/1.0 (+browser-tool)'
      });

      if (action === 'links') {
        // Resolve relative links against the final URL (after redirects).
        return {
          ok: true,
          output: { headless: false, url: res.url, links: extractLinks(res.text, res.url) }
        };
      }
      const text = stripToText(res.text);
      const truncated = res.truncated || text.length > OUTPUT_CAP;
      return {
        ok: true,
        output: {
          headless: false,
          url: res.url,
          status: res.status,
          truncated,
          text: text.slice(0, OUTPUT_CAP)
        }
      };
    } catch (err) {
      return { ok: false, error: `navigate failed: ${err.message}` };
    }
  }
};

module.exports = { browserTool, stripToText, extractLinks };
