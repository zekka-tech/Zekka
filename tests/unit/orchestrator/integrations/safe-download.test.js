const http = require('http');
const {
  safeDownload, assertPublicUrl, isPublicAddress, guardedLookup, UnsafeTargetError
} = require('../../../../src/orchestrator/integrations/safe-download');
const { webFetchTool } = require('../../../../src/orchestrator/tools/web-fetch.tool');
const { browserTool } = require('../../../../src/orchestrator/tools/browser.tool');
const { webScrapeTool } = require('../../../../src/orchestrator/tools/web-scrape.tool');

describe('isPublicAddress', () => {
  it.each([
    ['93.184.215.14', true],
    ['2606:4700::6810:84e5', true],
    ['10.1.2.3', false],
    ['172.20.0.1', false],
    ['192.168.1.1', false],
    ['127.0.0.1', false],
    ['169.254.169.254', false],
    ['100.64.0.1', false],
    ['0.0.0.0', false],
    ['224.0.0.1', false],
    ['::1', false],
    ['fe80::1', false],
    ['fd00::1', false],
    ['::ffff:127.0.0.1', false],
    ['::ffff:8.8.8.8', true],
    ['not-an-ip', false]
  ])('%s → %s', (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected);
  });
});

describe('assertPublicUrl', () => {
  it.each([
    'http://localhost/',
    'http://api.localhost/',
    'http://127.0.0.1/',
    'http://0x7f000001/', // normalised to 127.0.0.1 by the URL parser
    'http://[::ffff:127.0.0.1]/',
    'http://[::1]:8080/',
    'http://100.64.0.1/', // CGNAT
    'http://169.254.169.254/latest/meta-data'
  ])('blocks %s', (url) => {
    expect(() => assertPublicUrl(url)).toThrow(UnsafeTargetError);
  });

  it('accepts public names and addresses, rejects other schemes', () => {
    expect(assertPublicUrl('https://example.com/a').hostname).toBe('example.com');
    expect(assertPublicUrl('http://93.184.215.14/').hostname).toBe('93.184.215.14');
    expect(() => assertPublicUrl('file:///etc/passwd')).toThrow(/unsupported protocol/);
    expect(() => assertPublicUrl('not a url')).toThrow(/invalid URL/);
  });
});

describe('guardedLookup', () => {
  const lookupReturning = (addresses) => (_host, _opts, cb) => cb(null, addresses);
  // Resolves with the callback's (err, ...results) so assertions run outside it.
  const call = (lookup, host, opts) => new Promise((resolve) => {
    lookup(host, opts, (...args) => resolve(args));
  });

  it('passes public results through in both callback shapes', async () => {
    const lookup = guardedLookup(lookupReturning([{ address: '93.184.215.14', family: 4 }]));
    expect(await call(lookup, 'example.com', {})).toEqual([null, '93.184.215.14', 4]);
    const [err, list] = await call(lookup, 'example.com', { all: true });
    expect(err).toBeNull();
    expect(list).toEqual([{ address: '93.184.215.14', family: 4 }]);
  });

  it('rejects a name if ANY resolved address is private', async () => {
    const lookup = guardedLookup(lookupReturning([
      { address: '93.184.215.14', family: 4 }, { address: '10.0.0.5', family: 4 }
    ]));
    const [err] = await call(lookup, 'mixed.example', {});
    expect(err).toBeInstanceOf(UnsafeTargetError);
  });
});

describe('safeDownload', () => {
  let server;
  let base;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/doc.pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end('%PDF-1.7 hello');
      } else if (req.url === '/big') {
        res.writeHead(200);
        res.end(Buffer.alloc(5000));
      } else if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/doc.pdf' });
        res.end();
      } else if (req.url === '/drip') {
        // A byte every 50ms: never idle long enough to trip a socket timeout.
        res.writeHead(200);
        const timer = setInterval(() => res.write('x'), 50);
        res.on('close', () => clearInterval(timer));
      } else if (req.url === '/loop') {
        res.writeHead(302, { Location: '/loop' });
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(() => new Promise((resolve) => { server.close(resolve); }));

  it('refuses private IP literals by default', async () => {
    await expect(safeDownload(`${base}/doc.pdf`)).rejects.toThrow(/blocked host/);
  });

  it('refuses hostnames that resolve to private addresses at connect time', async () => {
    const lookupImpl = (_h, _o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
    const { port } = server.address();
    await expect(safeDownload(`http://files.example.test:${port}/doc.pdf`, { lookupImpl }))
      .rejects.toBeInstanceOf(UnsafeTargetError);
  });

  it('downloads, follows redirects and derives the filename (trusted mode)', async () => {
    const out = await safeDownload(`${base}/redirect`, { allowPrivate: true });
    expect(out.buffer.toString()).toBe('%PDF-1.7 hello');
    expect(out.contentType).toBe('application/pdf');
    expect(out.filename).toBe('doc.pdf');
    expect(out.url).toBe(`${base}/doc.pdf`);
  });

  it('enforces the byte cap, HTTP errors and the redirect limit', async () => {
    await expect(safeDownload(`${base}/big`, { allowPrivate: true, maxBytes: 100 }))
      .rejects.toThrow(/exceeds the 100-byte limit/);
    await expect(safeDownload(`${base}/missing`, { allowPrivate: true }))
      .rejects.toThrow(/HTTP 404/);
    await expect(safeDownload(`${base}/loop`, { allowPrivate: true }))
      .rejects.toThrow(/too many redirects/);
  });

  it('can truncate oversize bodies and return HTTP errors instead of failing', async () => {
    const big = await safeDownload(`${base}/big`, { allowPrivate: true, maxBytes: 100, truncate: true });
    expect(big.buffer).toHaveLength(100);
    expect(big.truncated).toBe(true);
    expect((await safeDownload(`${base}/doc.pdf`, { allowPrivate: true })).truncated).toBe(false);

    const missing = await safeDownload(`${base}/missing`, { allowPrivate: true, allowHttpErrors: true });
    expect(missing.status).toBe(404);
  });

  it('enforces a wall-clock deadline against slow-drip responses', async () => {
    await expect(safeDownload(`${base}/drip`, { allowPrivate: true, timeoutMs: 300 }))
      .rejects.toThrow(/timed out after 300ms/);
  });
});

describe('fetch-based tools use the guarded transport by default', () => {
  // A public-looking name that resolves to a private address (DNS rebinding).
  const dnsLookup = (_h, _o, cb) => cb(null, [{ address: '10.0.0.5', family: 4 }]);

  it.each([
    ['web_fetch', () => webFetchTool.run({ url: 'http://rebind.example.test/' }, { dnsLookup })],
    ['browser', () => browserTool.run({ action: 'read', url: 'http://rebind.example.test/' }, { dnsLookup })],
    ['web_scrape', () => webScrapeTool.run({ url: 'http://rebind.example.test/' }, { dnsLookup })]
  ])('%s refuses hosts that resolve to private addresses', async (_name, run) => {
    const out = await run();
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/resolves to a non-public address/);
  });
});
