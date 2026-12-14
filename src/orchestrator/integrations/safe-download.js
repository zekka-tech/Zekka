/**
 * SSRF-safe fetching of model-supplied URLs.
 *
 * `assertPublicUrl` is the cheap pre-flight check (scheme, localhost names, IP
 * literals). It cannot see where a hostname resolves or redirects, so a public
 * name that resolves to 10.0.0.5, or a redirect to 169.254.169.254, gets past
 * it. `safeDownload` closes both gaps:
 *   - every connection goes through a DNS `lookup` hook that rejects any
 *     non-globally-routable address AT CONNECT TIME (no resolve-then-fetch
 *     race, so DNS rebinding cannot swap the address afterwards);
 *   - redirects are followed manually (max 5) and each hop is re-validated;
 *   - the body is streamed with a hard byte cap and an overall timeout.
 *
 * @module orchestrator/integrations/safe-download
 */

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 1000;
const MAX_REDIRECTS = 5;

// Everything that is not globally routable unicast (IANA special-purpose registries).
const BLOCKED = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
].forEach(([addr, prefix]) => BLOCKED.addSubnet(addr, prefix, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10],
  ['ff00::', 8]
].forEach(([addr, prefix]) => BLOCKED.addSubnet(addr, prefix, 'ipv6'));

class UnsafeTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafeTargetError';
    this.code = 'unsafe_url';
  }
}

/** True when `address` is a globally routable unicast IP. */
function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 0) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return !BLOCKED.check(mapped[1], 'ipv4');
    return !BLOCKED.check(address, 'ipv6');
  }
  return !BLOCKED.check(address, 'ipv4');
}

/**
 * Parse `rawUrl` and reject anything that is obviously not a public http(s)
 * target: other schemes, localhost names and non-public IP literals (any
 * notation the WHATWG URL parser normalises, e.g. 0x7f.1 → 127.0.0.1).
 * Hostnames still need `safeDownload`'s connect-time check.
 * @returns {URL}
 */
function assertPublicUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported protocol: ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/(^|\.)localhost\.?$/i.test(host) || (net.isIP(host) && !isPublicAddress(host))) {
    throw new UnsafeTargetError(`blocked host (private/loopback): ${url.hostname}`);
  }
  return url;
}

/** dns.lookup wrapper that refuses non-public results (used as the socket lookup). */
function guardedLookup(lookupImpl = dns.lookup) {
  return (hostname, options, callback) => {
    lookupImpl(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family }];
      const bad = list.find((a) => !isPublicAddress(a.address));
      if (!list.length || bad) {
        return callback(new UnsafeTargetError(
          `blocked host (resolves to a non-public address): ${hostname}`
        ));
      }
      if (options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

function filenameFromUrl(url) {
  const last = url.pathname.split('/').filter(Boolean).pop() || '';
  try {
    return decodeURIComponent(last) || 'document';
  } catch {
    return last || 'document';
  }
}

function requestOnce(url, {
  lookup, timeoutMs, maxBytes, truncate, headers
}) {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    // `timeout` below only fires on socket inactivity; the abort also bounds a slow drip.
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), timeoutMs);
    const succeed = (value) => {
      clearTimeout(deadline);
      resolve(value);
    };
    const fail = (err) => {
      clearTimeout(deadline);
      reject(controller.signal.aborted ? new Error(`request timed out after ${timeoutMs}ms`) : err);
    };

    const req = client.request(url, {
      method: 'GET',
      lookup,
      timeout: timeoutMs,
      signal: controller.signal,
      headers: { 'User-Agent': 'ZekkaAgent/1.0 (+document-fetch)', ...headers }
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        succeed({ redirect: res.headers.location, status });
        return;
      }
      const declared = Number(res.headers['content-length']);
      if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
        res.destroy();
        fail(new Error(`response exceeds the ${maxBytes}-byte limit`));
        return;
      }
      const chunks = [];
      let received = 0;
      const finish = (truncated) => succeed({
        status,
        headers: res.headers,
        buffer: Buffer.concat(chunks),
        truncated
      });
      res.on('data', (chunk) => {
        const room = maxBytes - received;
        received += chunk.length;
        if (received <= maxBytes) {
          chunks.push(chunk);
          return;
        }
        if (!truncate) {
          res.destroy(new Error(`response exceeds the ${maxBytes}-byte limit`));
          return;
        }
        // Keep what fits, stop reading, and report the cut.
        chunks.push(chunk.subarray(0, room));
        res.removeAllListeners('data');
        res.removeAllListeners('end');
        res.destroy();
        finish(true);
      });
      res.on('error', fail);
      res.on('end', () => finish(false));
    });
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    req.on('error', fail);
    req.end();
  });
}

/**
 * Download `rawUrl` into memory with SSRF protection.
 *
 * @param {string} rawUrl
 * @param {Object} [options]
 * @param {number} [options.maxBytes=25MB]
 * @param {number} [options.timeoutMs=30s] - wall-clock limit per hop
 * @param {boolean} [options.allowPrivate=false] - trusted/dev only
 * @param {boolean} [options.truncate=false] - keep the first maxBytes instead
 *   of failing on larger bodies (result.truncated tells you it happened)
 * @param {boolean} [options.allowHttpErrors=false] - return 4xx/5xx responses
 *   instead of throwing
 * @param {Function} [options.lookupImpl] - dns.lookup replacement (tests)
 * @returns {Promise<{ url: string, status: number, contentType: string|null,
 *   filename: string, buffer: Buffer, truncated: boolean }>}
 */
async function safeDownload(rawUrl, options = {}) {
  const maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const lookup = options.allowPrivate
    ? (options.lookupImpl || dns.lookup)
    : guardedLookup(options.lookupImpl);

  let url = options.allowPrivate ? new URL(rawUrl) : assertPublicUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await requestOnce(url, {
      lookup, timeoutMs, maxBytes, truncate: options.truncate === true, headers: options.headers
    });
    if (res.redirect) {
      const next = new URL(res.redirect, url);
      url = options.allowPrivate ? next : assertPublicUrl(next.toString());
      continue;
    }
    if (res.status >= 400 && !options.allowHttpErrors) {
      throw new Error(`${url.hostname} returned HTTP ${res.status}`);
    }
    return {
      url: url.toString(),
      status: res.status,
      contentType: res.headers['content-type'] || null,
      filename: filenameFromUrl(url),
      buffer: res.buffer,
      truncated: res.truncated
    };
  }
  throw new Error(`too many redirects (>${MAX_REDIRECTS})`);
}

module.exports = {
  safeDownload,
  assertPublicUrl,
  isPublicAddress,
  guardedLookup,
  UnsafeTargetError,
  DEFAULT_MAX_BYTES
};
