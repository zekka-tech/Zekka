/**
 * web_scrape, parse_document and the browser tool's "task" action.
 */

const { webScrapeTool } = require('../../../src/orchestrator/tools/web-scrape.tool');
const { parseDocumentTool, ensureExtension } = require('../../../src/orchestrator/tools/parse-document.tool');
const { browserTool } = require('../../../src/orchestrator/tools/browser.tool');
const { createDefaultRegistry } = require('../../../src/orchestrator/tools');

describe('web_scrape', () => {
  it('blocks private targets and invalid modes before touching a backend', async () => {
    const scraper = { scrape: jest.fn(), crawl: jest.fn() };
    await expect(webScrapeTool.run({ url: 'http://169.254.169.254/' }, { scraper }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/blocked host/) });
    await expect(webScrapeTool.run({ url: 'https://e.com', mode: 'stealth' }, { scraper }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/mode must be/) });
    expect(scraper.scrape).not.toHaveBeenCalled();
  });

  it('delegates scrapes to the backend with clamped options', async () => {
    const scraper = { name: 'scrapling', scrape: jest.fn().mockResolvedValue({ markdown: '# ok' }) };
    const out = await webScrapeTool.run(
      { url: 'https://e.com/a', mode: 'browser', selector: 'main', maxChars: 10 ** 9 },
      { scraper }
    );
    expect(out).toEqual({ ok: true, output: { markdown: '# ok' } });
    expect(scraper.scrape).toHaveBeenCalledWith({
      url: 'https://e.com/a', mode: 'browser', selector: 'main', includeLinks: false, maxChars: 40 * 1024
    });
  });

  it('caps combined crawl output and reports omitted pages', async () => {
    const page = (i) => ({ url: `https://e.com/${i}`, markdown: 'x'.repeat(30 * 1024), truncated: false });
    const scraper = { crawl: jest.fn().mockResolvedValue({ startUrl: 's', pages: [page(1), page(2), page(3)], errors: [] }) };
    const out = await webScrapeTool.run({ url: 'https://e.com', crawl: true, limit: 500 }, { scraper });
    expect(scraper.crawl).toHaveBeenCalledWith({ url: 'https://e.com/', limit: 25 });
    expect(out.output.pages).toHaveLength(2);
    expect(out.output.pages[1].truncated).toBe(true);
    expect(out.output.omittedPages).toBe(1);
  });

  it('falls back to fetch + text extraction without a backend, but cannot crawl', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      status: 200, text: async () => '<html><title>T</title><body><p>Hello <b>world</b></p><script>x()</script></body></html>'
    });
    const out = await webScrapeTool.run({ url: 'https://e.com' }, { fetchImpl });
    expect(out).toMatchObject({ ok: true, output: { title: 'T', engine: 'fetch' } });
    expect(out.output.markdown).toContain('Hello world');
    expect(out.output.markdown).not.toContain('x()');
    await expect(webScrapeTool.run({ url: 'https://e.com', crawl: true }, { fetchImpl }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/requires a scraper backend/) });
  });

  it('turns backend errors into observations', async () => {
    const scraper = { name: 'firecrawl', scrape: jest.fn().mockRejectedValue(new Error('HTTP 402')) };
    await expect(webScrapeTool.run({ url: 'https://e.com' }, { scraper }))
      .resolves.toEqual({ ok: false, error: 'firecrawl failed: HTTP 402' });
  });
});

describe('parse_document', () => {
  const file = {
    url: 'https://e.com/r.pdf', filename: 'r.pdf', contentType: 'application/pdf', buffer: Buffer.from('%PDF')
  };

  it('requires a configured converter', async () => {
    await expect(parseDocumentTool.run({ url: 'https://e.com/r.pdf' }, {}))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/DOCLING_SERVE_URL/) });
  });

  it('downloads through the injected downloader and converts', async () => {
    const download = jest.fn().mockResolvedValue(file);
    const documentConverter = {
      convert: jest.fn().mockResolvedValue({ markdown: '# Report\n'.repeat(10), status: 'success', engine: 'docling' })
    };
    const out = await parseDocumentTool.run(
      { url: file.url, ocr: false, maxChars: 20 },
      { download, documentConverter, documentMaxBytes: 1000 }
    );
    expect(download).toHaveBeenCalledWith(file.url, { maxBytes: 1000, allowPrivate: false });
    expect(documentConverter.convert).toHaveBeenCalledWith({
      buffer: file.buffer, filename: 'r.pdf', contentType: 'application/pdf', ocr: false
    });
    expect(out.output).toMatchObject({ filename: 'r.pdf', bytes: 4, truncated: true, engine: 'docling' });
    expect(out.output.markdown).toHaveLength(20);
  });

  it('reports download and conversion failures separately', async () => {
    const documentConverter = { convert: jest.fn().mockRejectedValue(new Error('corrupt')) };
    await expect(parseDocumentTool.run({ url: 'x' }, {
      documentConverter, download: jest.fn().mockRejectedValue(new Error('blocked host'))
    })).resolves.toEqual({ ok: false, error: 'download failed: blocked host' });
    await expect(parseDocumentTool.run({ url: 'x' }, {
      documentConverter, download: jest.fn().mockResolvedValue(file)
    })).resolves.toEqual({ ok: false, error: 'conversion failed: corrupt' });
  });

  it('adds an extension from the content type when the URL has none', () => {
    expect(ensureExtension('download', 'application/pdf; charset=binary')).toBe('download.pdf');
    expect(ensureExtension('report.docx', 'application/octet-stream')).toBe('report.docx');
    expect(ensureExtension('blob', 'application/x-unknown')).toBe('blob');
  });
});

describe('browser tool "task" action', () => {
  it('passes task arguments to a backend that supports it', async () => {
    const browser = { actions: ['read', 'links', 'click', 'task'], run: jest.fn().mockResolvedValue({ result: 'done' }) };
    const out = await browserTool.run(
      { action: 'task', task: 'find pricing', url: 'https://e.com', maxSteps: 5, allowedDomains: ['e.com'] },
      { browser }
    );
    expect(out).toEqual({ ok: true, output: { headless: true, result: 'done' } });
    expect(browser.run).toHaveBeenCalledWith(expect.objectContaining({
      action: 'task', task: 'find pricing', maxSteps: 5, allowedDomains: ['e.com']
    }));
  });

  it('refuses task on backends without it, without a description, or without a backend', async () => {
    const playwrightLike = { actions: ['read', 'links', 'click'], run: jest.fn() };
    await expect(browserTool.run({ action: 'task', task: 't' }, { browser: playwrightLike }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/does not support "task"/) });
    await expect(browserTool.run({ action: 'task' }, { browser: playwrightLike }))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/requires a `task`/) });
    await expect(browserTool.run({ action: 'task', task: 't' }, {}))
      .resolves.toMatchObject({ ok: false, error: expect.stringMatching(/headless browser backend/) });
    expect(playwrightLike.run).not.toHaveBeenCalled();
  });
});

describe('createDefaultRegistry', () => {
  it('registers the new read-only tools with the extended set, plus extra tools', () => {
    const extra = { name: 'activepieces__x', restricted: true, run: jest.fn() };
    const registry = createDefaultRegistry({ includeExtended: true, extraTools: [extra] });
    expect(registry.names()).toEqual(expect.arrayContaining(['web_scrape', 'parse_document', 'activepieces__x']));
    expect(registry.describeFor(null).map((t) => t.name)).not.toContain('activepieces__x');
  });
});
