/**
 * ScraplingScraper - `web_scrape` backend served by the agent-tools sidecar.
 *
 * Normalised contract shared with FirecrawlScraper:
 *   scrape({ url, mode, selector, includeLinks, maxChars, mainContentOnly })
 *     → { url, finalUrl, status, title, markdown, truncated, links?, engine }
 *   crawl({ url, limit, maxCharsPerPage, mainContentOnly })
 *     → { startUrl, pages: [{ url, title, markdown, truncated }], errors, engine }
 *
 * @module orchestrator/scrapers/scrapling-scraper
 */

class ScraplingScraper {
  /**
   * @param {Object} options
   * @param {import('../integrations/agent-tools-client').AgentToolsClient} options.client
   */
  constructor(options = {}) {
    if (!options.client) throw new Error('ScraplingScraper requires an agent-tools client');
    this.client = options.client;
    this.name = 'scrapling';
  }

  async scrape({
    url, mode = 'http', selector, includeLinks = false, maxChars, mainContentOnly = true
  }) {
    const out = await this.client.scrape({
      url,
      mode: mode === 'browser' ? 'browser' : 'http',
      css_selector: selector || undefined,
      include_links: Boolean(includeLinks),
      max_chars: maxChars || undefined,
      main_content_only: mainContentOnly
    });
    return {
      url: out.url,
      finalUrl: out.final_url,
      status: out.status,
      title: out.title,
      markdown: out.markdown,
      truncated: out.truncated,
      ...(out.links ? { links: out.links } : {}),
      engine: out.engine
    };
  }

  async crawl({
    url, limit = 10, maxCharsPerPage, mainContentOnly = true
  }) {
    const out = await this.client.crawl({
      url,
      limit,
      max_chars_per_page: maxCharsPerPage || undefined,
      main_content_only: mainContentOnly
    });
    return {
      startUrl: out.start_url,
      pages: out.pages,
      errors: out.errors,
      engine: out.engine
    };
  }
}

module.exports = { ScraplingScraper };
