/**
 * Agent-tools sidecar client, RemoteBrowser, ScraplingScraper, FirecrawlScraper
 * and DoclingClient — all exercised against a fake fetch.
 */

const { AgentToolsClient } = require('../../../../src/orchestrator/integrations/agent-tools-client');
const { RemoteBrowser } = require('../../../../src/orchestrator/browser/remote-browser');
const { ScraplingScraper } = require('../../../../src/orchestrator/scrapers/scrapling-scraper');
const { FirecrawlScraper } = require('../../../../src/orchestrator/scrapers/firecrawl-scraper');
const { DoclingClient, createDocumentConverter } = require('../../../../src/orchestrator/integrations/docling-client');

function jsonResponse(body, status = 200) {
  return { ok: status < 300, status, text: async () => JSON.stringify(body) };
}

/** fetch fake that routes by "<METHOD> <url>" and records calls. */
function routedFetch(routes) {
  const calls = [];
  const impl = jest.fn(async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    calls.push({ key, init });
    const handler = routes[key];
    if (!handler) throw new Error(`unexpected request ${key}`);
    const body = typeof handler === 'function' ? handler(init, calls) : handler;
    return jsonResponse(body);
  });
  impl.calls = calls;
  return impl;
}

describe('AgentToolsClient', () => {
  it('posts to /v1 routes with the bearer token', async () => {
    const fetchImpl = routedFetch({ 'POST http://tools:8088/v1/scrape': { markdown: 'x' } });
    const client = new AgentToolsClient({ baseUrl: 'http://tools:8088/', token: 's3cret', fetchImpl });
    await expect(client.scrape({ url: 'https://example.com' })).resolves.toEqual({ markdown: 'x' });
    expect(fetchImpl.calls[0].init.headers.Authorization).toBe('Bearer s3cret');
    expect(JSON.parse(fetchImpl.calls[0].init.body)).toEqual({ url: 'https://example.com' });
  });

  it('requires a base URL', () => {
    expect(() => new AgentToolsClient({})).toThrow(/baseUrl/);
  });
});

describe('RemoteBrowser', () => {
  const client = {
    page: jest.fn().mockResolvedValue({ url: 'https://e.com/', text: 'hi', truncated: false }),
    browse: jest.fn().mockResolvedValue({
      engine: 'browser-use', status: 'completed', success: true, result: 'done',
      truncated: false, steps: 3, duration_s: 4.2, cost_usd: 0.01, error: null
    })
  };
  const browser = new RemoteBrowser({ client, taskMaxSteps: 10, taskTimeoutS: 60 });

  beforeEach(() => jest.clearAllMocks());

  it('advertises the task action', () => {
    expect(browser.actions).toContain('task');
  });

  it('routes read/links/click to /v1/page', async () => {
    const out = await browser.run({ action: 'read', url: 'https://e.com/', timeoutMs: 5000 });
    expect(client.page).toHaveBeenCalledWith({
      action: 'read', url: 'https://e.com/', selector: undefined, timeout_ms: 5000
    });
    expect(out).toEqual({ url: 'https://e.com/', text: 'hi', truncated: false });
  });

  it('routes task to /v1/browse, clamping steps to the configured ceiling', async () => {
    const out = await browser.run({
      action: 'task', task: 'find pricing', url: 'https://e.com', maxSteps: 99, allowedDomains: ['e.com']
    });
    expect(client.browse).toHaveBeenCalledWith({
      task: 'find pricing', start_url: 'https://e.com', allowed_domains: ['e.com'], max_steps: 10, timeout_s: 60
    });
    expect(out).toMatchObject({ success: true, result: 'done', steps: 3, durationS: 4.2 });
  });

  it('validates required arguments', async () => {
    await expect(browser.run({ action: 'task' })).rejects.toThrow(/task is required/);
    await expect(browser.run({ action: 'read' })).rejects.toThrow(/url is required/);
  });
});

describe('ScraplingScraper', () => {
  it('normalises scrape and crawl responses', async () => {
    const client = {
      scrape: jest.fn().mockResolvedValue({
        url: 'u', final_url: 'f', status: 200, title: 't', markdown: 'm', truncated: false, engine: 'scrapling:http'
      }),
      crawl: jest.fn().mockResolvedValue({ start_url: 's', pages: [{ url: 'p' }], errors: [], engine: 'scrapling:http' })
    };
    const scraper = new ScraplingScraper({ client });
    await expect(scraper.scrape({ url: 'u', mode: 'browser', selector: 'main' })).resolves.toEqual({
      url: 'u', finalUrl: 'f', status: 200, title: 't', markdown: 'm', truncated: false, engine: 'scrapling:http'
    });
    expect(client.scrape).toHaveBeenCalledWith(expect.objectContaining({ mode: 'browser', css_selector: 'main' }));
    await expect(scraper.crawl({ url: 's', limit: 3 })).resolves.toMatchObject({ startUrl: 's', pages: [{ url: 'p' }] });
  });
});

describe('FirecrawlScraper', () => {
  const api = 'https://api.firecrawl.test';

  it('scrapes via /v2/scrape with the API key', async () => {
    const fetchImpl = routedFetch({
      [`POST ${api}/v2/scrape`]: {
        success: true,
        data: { markdown: '# Hi', links: ['https://e.com/a'], metadata: { title: 'Hi', statusCode: 200, url: 'https://e.com/' } }
      }
    });
    const scraper = new FirecrawlScraper({ apiKey: 'fc-key', apiUrl: api, fetchImpl });
    const out = await scraper.scrape({ url: 'https://e.com', includeLinks: true });
    expect(out).toMatchObject({
      title: 'Hi', status: 200, markdown: '# Hi', links: [{ href: 'https://e.com/a', text: '' }], engine: 'firecrawl'
    });
    expect(fetchImpl.calls[0].init.headers.Authorization).toBe('Bearer fc-key');
    expect(JSON.parse(fetchImpl.calls[0].init.body).formats).toEqual(['markdown', 'links']);
  });

  it('polls a crawl to completion and follows same-origin pagination only', async () => {
    let polls = 0;
    const fetchImpl = routedFetch({
      [`POST ${api}/v2/crawl`]: { success: true, id: 'job1' },
      [`GET ${api}/v2/crawl/job1`]: () => {
        polls += 1;
        return polls === 1
          ? { status: 'scraping' }
          : { status: 'completed', data: [{ markdown: 'a', metadata: { url: 'https://e.com/a', title: 'A' } }], next: `${api}/v2/crawl/job1?skip=1` };
      },
      [`GET ${api}/v2/crawl/job1?skip=1`]: {
        status: 'completed', data: [{ markdown: 'b', metadata: { url: 'https://e.com/b' } }], next: 'https://evil.test/steal'
      }
    });
    const scraper = new FirecrawlScraper({ apiKey: 'k', apiUrl: api, fetchImpl, pollIntervalMs: 0 });
    const out = await scraper.crawl({ url: 'https://e.com', limit: 5 });
    expect(out.pages.map((p) => p.url)).toEqual(['https://e.com/a', 'https://e.com/b']);
    expect(fetchImpl.calls.some((c) => c.key.includes('evil.test'))).toBe(false);
  });

  it('cancels a crawl that exceeds its deadline', async () => {
    const fetchImpl = routedFetch({
      [`POST ${api}/v2/crawl`]: { success: true, id: 'slow' },
      [`GET ${api}/v2/crawl/slow`]: { status: 'scraping' },
      [`DELETE ${api}/v2/crawl/slow`]: { success: true }
    });
    const scraper = new FirecrawlScraper({
      apiKey: 'k', apiUrl: api, fetchImpl, pollIntervalMs: 1, crawlDeadlineMs: 5
    });
    await expect(scraper.crawl({ url: 'https://e.com' })).rejects.toThrow(/cancelled/);
    expect(fetchImpl.calls.some((c) => c.key === `DELETE ${api}/v2/crawl/slow`)).toBe(true);
  });

  it('surfaces failed crawls', async () => {
    const fetchImpl = routedFetch({
      [`POST ${api}/v2/crawl`]: { success: true, id: 'bad' },
      [`GET ${api}/v2/crawl/bad`]: { status: 'failed' }
    });
    const scraper = new FirecrawlScraper({ apiKey: 'k', apiUrl: api, fetchImpl, pollIntervalMs: 0 });
    await expect(scraper.crawl({ url: 'https://e.com' })).rejects.toThrow(/crawl failed/);
  });
});

describe('DoclingClient', () => {
  it('uploads multipart with markdown options and the API key', async () => {
    const fetchImpl = routedFetch({
      'POST http://docling:5001/v1/convert/file': {
        document: { md_content: '# Report' }, status: 'success', errors: [], processing_time: 1.5
      }
    });
    const client = new DoclingClient({ baseUrl: 'http://docling:5001', apiKey: 'dk', fetchImpl });
    const out = await client.convert({
      buffer: Buffer.from('%PDF-1.7'), filename: 'r.pdf', contentType: 'application/pdf'
    });
    expect(out).toEqual({
      markdown: '# Report', status: 'success', errors: [], processingTimeS: 1.5, engine: 'docling'
    });
    const { init } = fetchImpl.calls[0];
    expect(init.headers['X-Api-Key']).toBe('dk');
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.body.get('to_formats')).toBe('md');
    expect(init.body.get('image_export_mode')).toBe('placeholder');
    expect(init.body.get('files').name).toBe('r.pdf');
  });

  it('rejects failed conversions and empty documents', async () => {
    const fetchImpl = routedFetch({
      'POST http://docling:5001/v1/convert/file': { status: 'failure', errors: [{ msg: 'corrupt' }] }
    });
    const client = new DoclingClient({ baseUrl: 'http://docling:5001', fetchImpl });
    await expect(client.convert({ buffer: Buffer.from('x'), filename: 'a.pdf' }))
      .rejects.toThrow(/docling conversion failure.*corrupt/);
    await expect(client.convert({ buffer: Buffer.alloc(0), filename: 'a.pdf' }))
      .rejects.toThrow(/empty/);
  });

  it('is created from env only when DOCLING_SERVE_URL is set', () => {
    expect(createDocumentConverter({})).toBeNull();
    const client = createDocumentConverter({ DOCLING_SERVE_URL: 'http://d', DOCLING_TIMEOUT_MS: '5000' });
    expect(client).toBeInstanceOf(DoclingClient);
    expect(client.timeoutMs).toBe(5000);
  });
});
