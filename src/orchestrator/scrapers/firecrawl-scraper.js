/**
 * FirecrawlScraper - `web_scrape` backend using the Firecrawl v2 API
 * (hosted at api.firecrawl.dev or self-hosted; AGPL-3.0 if you self-host it).
 *
 * Same normalised contract as ScraplingScraper. Crawls are asynchronous in
 * Firecrawl, so `crawl` starts a job, polls it to completion (following the
 * paginated `next` link only on the configured API origin, so a tampered
 * response cannot redirect our API key elsewhere) and cancels the job if the
 * deadline passes.
 *
 * @module orchestrator/scrapers/firecrawl-scraper
 */

const { requestJson, joinUrl } = require('../integrations/http');

const DEFAULT_API_URL = 'https://api.firecrawl.dev';
const OUTPUT_CAP = 40 * 1024;
const DEFAULT_PAGE_CAP = 8000;
const MAX_CRAWL_PAGES = 25;
const POLL_INTERVAL_MS = 2000;
const DEFAULT_CRAWL_DEADLINE_MS = 120 * 1000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function clip(text, cap) {
  const str = text || '';
  return str.length > cap
    ? { text: str.slice(0, cap), truncated: true }
    : { text: str, truncated: false };
}

class FirecrawlScraper {
  /**
   * @param {Object} options
   * @param {string} options.apiKey
   * @param {string} [options.apiUrl=https://api.firecrawl.dev]
   * @param {number} [options.timeoutMs=60s]
   * @param {number} [options.crawlDeadlineMs=120s]
   * @param {number} [options.pollIntervalMs=2s]
   * @param {Function} [options.fetchImpl]
   */
  constructor(options = {}) {
    if (!options.apiKey) throw new Error('FirecrawlScraper requires an apiKey');
    this.apiKey = options.apiKey;
    this.apiUrl = options.apiUrl || DEFAULT_API_URL;
    this.apiOrigin = new URL(this.apiUrl).origin;
    this.timeoutMs = options.timeoutMs || 60 * 1000;
    this.crawlDeadlineMs = options.crawlDeadlineMs || DEFAULT_CRAWL_DEADLINE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.fetchImpl = options.fetchImpl;
    this.name = 'firecrawl';
  }

  _request(url, { method = 'GET', json } = {}) {
    return requestJson({
      url,
      method,
      json,
      headers: { Authorization: `Bearer ${this.apiKey}` },
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      service: 'firecrawl'
    });
  }

  async scrape({
    url, mode, selector, includeLinks = false, maxChars, mainContentOnly = true
  }) {
    const body = {
      url,
      formats: includeLinks ? ['markdown', 'links'] : ['markdown'],
      onlyMainContent: mainContentOnly,
      ...(selector ? { includeTags: [selector] } : {}),
      // Firecrawl always renders JS; "http" mode just skips the extra wait.
      ...(mode === 'browser' ? { waitFor: 1000 } : {})
    };
    const res = await this._request(joinUrl(this.apiUrl, '/v2/scrape'), { method: 'POST', json: body });
    if (!res || res.success === false || !res.data) {
      throw new Error(`firecrawl scrape failed: ${(res && res.error) || 'empty response'}`);
    }
    const meta = res.data.metadata || {};
    const { text, truncated } = clip(res.data.markdown, Math.min(maxChars || OUTPUT_CAP, OUTPUT_CAP));
    return {
      url,
      finalUrl: meta.url || meta.sourceURL || url,
      status: meta.statusCode ?? null,
      title: meta.title || '',
      markdown: text,
      truncated,
      ...(includeLinks
        ? { links: (res.data.links || []).slice(0, 200).map((href) => ({ href, text: '' })) }
        : {}),
      engine: 'firecrawl'
    };
  }

  async crawl({
    url, limit = 10, maxCharsPerPage, mainContentOnly = true
  }) {
    const pageCap = Math.min(maxCharsPerPage || DEFAULT_PAGE_CAP, OUTPUT_CAP);
    const started = await this._request(joinUrl(this.apiUrl, '/v2/crawl'), {
      method: 'POST',
      json: {
        url,
        limit: Math.max(1, Math.min(limit, MAX_CRAWL_PAGES)),
        allowExternalLinks: false,
        scrapeOptions: { formats: ['markdown'], onlyMainContent: mainContentOnly }
      }
    });
    if (!started || !started.id) {
      throw new Error(`firecrawl crawl did not start: ${(started && started.error) || 'no job id'}`);
    }

    const statusUrl = joinUrl(this.apiUrl, `/v2/crawl/${encodeURIComponent(started.id)}`);
    const deadline = Date.now() + this.crawlDeadlineMs;
    let job = await this._request(statusUrl);
    while (job && job.status === 'scraping') {
      if (Date.now() > deadline) {
        await this._request(statusUrl, { method: 'DELETE' }).catch(() => {});
        throw new Error(`firecrawl crawl exceeded ${this.crawlDeadlineMs}ms and was cancelled`);
      }
      await sleep(this.pollIntervalMs);
      job = await this._request(statusUrl);
    }
    if (!job || job.status !== 'completed') {
      throw new Error(`firecrawl crawl ${(job && job.status) || 'failed'}`);
    }

    const items = [...(job.data || [])];
    let { next } = job;
    while (next && items.length < limit) {
      if (new URL(next, this.apiUrl).origin !== this.apiOrigin) break;
      const more = await this._request(new URL(next, this.apiUrl).toString());
      items.push(...((more && more.data) || []));
      next = more && more.next;
    }

    return {
      startUrl: url,
      pages: items.slice(0, limit).map((item) => {
        const meta = item.metadata || {};
        const { text, truncated } = clip(item.markdown, pageCap);
        return {
          url: meta.url || meta.sourceURL || '',
          title: meta.title || '',
          markdown: text,
          truncated
        };
      }),
      errors: [],
      engine: 'firecrawl'
    };
  }
}

module.exports = { FirecrawlScraper };
