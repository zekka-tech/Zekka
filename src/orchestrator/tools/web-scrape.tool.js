/**
 * web_scrape tool - turn a public web page (or a small site) into clean markdown.
 *
 * Backends (selected in orchestrator/backends.js, injected as `ctx.scraper`):
 *   - Scrapling via the agent-tools sidecar (WEB_SCRAPER=scrapling)
 *   - Firecrawl v2 API                      (WEB_SCRAPER=firecrawl)
 * Without a backend the tool degrades to a single fetch + HTML-to-text pass
 * (through web_fetch's SSRF-guarded transport); crawling and JS rendering need
 * a backend.
 *
 * @module orchestrator/tools/web-scrape.tool
 */

const { assertPublicUrl, fetchPublicText } = require('./web-fetch.tool');
const { stripToText } = require('./browser.tool');

const OUTPUT_CAP = 40 * 1024;
const MAX_HTML_BYTES = 5 * 1024 * 1024; // raw page cap before text extraction
const MAX_CRAWL_PAGES = 25;
const DEFAULT_TIMEOUT_MS = 20 * 1000;

function positiveInt(value, max) {
  return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), max) : undefined;
}

/** Keep the combined crawl observation inside the output cap. */
function capCrawl(result) {
  let budget = OUTPUT_CAP;
  const pages = [];
  for (const page of result.pages || []) {
    if (budget <= 0) break;
    const markdown = (page.markdown || '').slice(0, budget);
    budget -= markdown.length;
    pages.push({ ...page, markdown, truncated: page.truncated || markdown.length < (page.markdown || '').length });
  }
  return {
    ...result,
    pages,
    omittedPages: Math.max(0, (result.pages || []).length - pages.length)
  };
}

async function fallbackScrape(url, args, ctx) {
  try {
    const res = await fetchPublicText(url, ctx, {
      maxBytes: MAX_HTML_BYTES,
      timeoutMs: ctx.fetchTimeoutMs || DEFAULT_TIMEOUT_MS,
      userAgent: 'ZekkaAgent/1.0 (+web-scrape)'
    });
    const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(res.text) || [])[1] || '';
    const cap = positiveInt(args.maxChars, OUTPUT_CAP) || OUTPUT_CAP;
    const text = stripToText(res.text);
    return {
      ok: true,
      output: {
        url: res.url,
        status: res.status,
        title: stripToText(title),
        markdown: text.slice(0, cap),
        truncated: res.truncated || text.length > cap,
        engine: 'fetch'
      }
    };
  } catch (err) {
    return { ok: false, error: `scrape failed: ${err.message}` };
  }
}

const webScrapeTool = {
  name: 'web_scrape',
  description:
    'Scrape a public web page into clean markdown (main content, no boilerplate), or crawl '
    + 'pages on the same site. args: { url: string, crawl?: boolean, limit?: number (crawl '
    + 'page cap, max 25), mode?: "http"|"browser" ("browser" renders JavaScript), selector?: '
    + 'string (CSS selector to extract), includeLinks?: boolean, maxChars?: number }.',
  schema: {
    url: { type: 'string', required: true },
    crawl: { type: 'boolean', required: false },
    limit: { type: 'number', required: false },
    mode: { type: 'string', required: false },
    selector: { type: 'string', required: false },
    includeLinks: { type: 'boolean', required: false },
    maxChars: { type: 'number', required: false }
  },

  async run(args, ctx = {}) {
    let url;
    try {
      url = assertPublicUrl(args.url);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    if (args.mode !== undefined && args.mode !== 'http' && args.mode !== 'browser') {
      return { ok: false, error: 'mode must be "http" or "browser"' };
    }

    const { scraper } = ctx;
    if (!scraper) {
      if (args.crawl) {
        return { ok: false, error: 'crawling requires a scraper backend (set WEB_SCRAPER)' };
      }
      return fallbackScrape(url, args, ctx);
    }

    try {
      if (args.crawl) {
        const result = await scraper.crawl({
          url: url.toString(),
          limit: positiveInt(args.limit, MAX_CRAWL_PAGES) || 10
        });
        return { ok: true, output: capCrawl(result) };
      }
      const result = await scraper.scrape({
        url: url.toString(),
        mode: args.mode || 'http',
        selector: args.selector,
        includeLinks: Boolean(args.includeLinks),
        maxChars: positiveInt(args.maxChars, OUTPUT_CAP)
      });
      return { ok: true, output: result };
    } catch (err) {
      return { ok: false, error: `${scraper.name || 'scraper'} failed: ${err.message}` };
    }
  }
};

module.exports = { webScrapeTool };
