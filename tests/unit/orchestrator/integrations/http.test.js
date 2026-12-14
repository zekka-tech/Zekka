const { requestJson, joinUrl, HttpError } = require('../../../../src/orchestrator/integrations/http');

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}

describe('requestJson', () => {
  it('sends JSON and parses a JSON response', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(200, { ok: 1 }));
    const out = await requestJson({
      url: 'https://svc/x', method: 'POST', json: { a: 1 }, headers: { 'X-K': 'v' }, fetchImpl
    });
    expect(out).toEqual({ ok: 1 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://svc/x');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', body: '{"a":1}' });
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json', 'X-K': 'v' });
  });

  it('returns null for an empty body', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(204, ''));
    await expect(requestJson({ url: 'https://svc', fetchImpl })).resolves.toBeNull();
  });

  it('maps non-2xx responses to HttpError with status, message and code', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(response(400, { error: 'bad url', code: 'unsafe_url' }));
    await expect(requestJson({ url: 'https://svc', fetchImpl, service: 'svc' }))
      .rejects.toMatchObject({
        name: 'HttpError', status: 400, code: 'unsafe_url', message: 'svc returned HTTP 400: bad url'
      });
  });

  it('reports timeouts distinctly', async () => {
    const fetchImpl = jest.fn((_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));
    await expect(requestJson({ url: 'https://svc', fetchImpl, timeoutMs: 10, service: 'svc' }))
      .rejects.toMatchObject({ code: 'timeout', message: 'svc timed out after 10ms' });
  });

  it('wraps network failures and non-JSON bodies', async () => {
    await expect(requestJson({
      url: 'https://svc', fetchImpl: jest.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    })).rejects.toMatchObject({ code: 'network' });
    await expect(requestJson({
      url: 'https://svc', fetchImpl: jest.fn().mockResolvedValue(response(200, '<html>'))
    })).rejects.toBeInstanceOf(HttpError);
  });
});

describe('joinUrl', () => {
  it('joins without doubling or dropping slashes', () => {
    expect(joinUrl('http://a:1/', '/v1/x')).toBe('http://a:1/v1/x');
    expect(joinUrl('http://a:1', 'v1/x')).toBe('http://a:1/v1/x');
  });
});
