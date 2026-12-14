/**
 * Client for docling-serve (https://github.com/docling-project/docling-serve):
 * converts PDF / DOCX / PPTX / XLSX / HTML / images (with OCR) into markdown.
 *
 * Used by the `parse_document` agent tool and by source uploads, so binary
 * documents become searchable text instead of mangled UTF-8.
 *
 * @module orchestrator/integrations/docling-client
 */

const { requestJson, joinUrl } = require('./http');

const DEFAULT_TIMEOUT_MS = 120 * 1000;
const OK_STATUSES = new Set(['success', 'partial_success']);

class DoclingClient {
  /**
   * @param {Object} options
   * @param {string} options.baseUrl - e.g. http://docling:5001
   * @param {string} [options.apiKey] - matches DOCLING_SERVE_API_KEY on the server
   * @param {number} [options.timeoutMs=120s]
   * @param {Function} [options.fetchImpl]
   */
  constructor(options = {}) {
    if (!options.baseUrl) throw new Error('DoclingClient requires a baseUrl');
    this.baseUrl = options.baseUrl;
    this.apiKey = options.apiKey || '';
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl;
    this.name = 'docling';
  }

  /**
   * Convert one document to markdown.
   *
   * @param {Object} input
   * @param {Buffer} input.buffer
   * @param {string} input.filename - extension drives format detection
   * @param {string} [input.contentType]
   * @param {boolean} [input.ocr=true]
   * @returns {Promise<{ markdown: string, status: string, errors: Array,
   *   processingTimeS: number|null, engine: 'docling' }>}
   */
  async convert({
    buffer, filename, contentType, ocr = true
  }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('document is empty');
    }
    const form = new FormData();
    form.append(
      'files',
      new Blob([buffer], { type: contentType || 'application/octet-stream' }),
      filename || 'document'
    );
    form.append('to_formats', 'md');
    form.append('image_export_mode', 'placeholder');
    form.append('include_images', 'false');
    form.append('do_ocr', ocr ? 'true' : 'false');
    form.append('abort_on_error', 'false');
    form.append('document_timeout', String(Math.floor(this.timeoutMs / 1000)));

    const res = await requestJson({
      url: joinUrl(this.baseUrl, '/v1/convert/file'),
      method: 'POST',
      headers: this.apiKey ? { 'X-Api-Key': this.apiKey } : {},
      body: form,
      // Allow the server its own document_timeout plus transfer headroom.
      timeoutMs: this.timeoutMs + 15000,
      fetchImpl: this.fetchImpl,
      service: 'docling'
    });

    const status = res && res.status;
    if (!OK_STATUSES.has(status)) {
      const detail = Array.isArray(res && res.errors) && res.errors.length
        ? `: ${JSON.stringify(res.errors).slice(0, 300)}`
        : '';
      throw new Error(`docling conversion ${status || 'failed'}${detail}`);
    }
    return {
      markdown: (res.document && res.document.md_content) || '',
      status,
      errors: res.errors || [],
      processingTimeS: typeof res.processing_time === 'number' ? res.processing_time : null,
      engine: 'docling'
    };
  }
}

/** Docling client from env (DOCLING_SERVE_URL / DOCLING_API_KEY / DOCLING_TIMEOUT_MS), or null. */
function createDocumentConverter(env = process.env) {
  if (!env.DOCLING_SERVE_URL) return null;
  const timeoutMs = Number.parseInt(env.DOCLING_TIMEOUT_MS, 10);
  return new DoclingClient({
    baseUrl: env.DOCLING_SERVE_URL,
    apiKey: env.DOCLING_API_KEY,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined
  });
}

module.exports = { DoclingClient, createDocumentConverter };
