/**
 * parse_document tool - convert a document at a public URL (PDF, Word,
 * PowerPoint, Excel, HTML, scanned image) into markdown with Docling.
 *
 * The orchestrator downloads the file itself through `safeDownload` (DNS-pinned
 * SSRF guard, redirect re-validation, byte cap) and uploads the bytes to
 * docling-serve, so the converter never fetches model-supplied URLs.
 *
 * Requires `ctx.documentConverter` (DOCLING_SERVE_URL). `ctx.download` can be
 * injected for tests.
 *
 * @module orchestrator/tools/parse-document.tool
 */

const path = require('path');
const { safeDownload } = require('../integrations/safe-download');

const OUTPUT_CAP = 40 * 1024;
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;

const MIME_EXTENSIONS = {
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/html': '.html',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/tiff': '.tiff'
};

/** Docling detects format by extension; derive one from Content-Type when the URL has none. */
function ensureExtension(filename, contentType) {
  if (path.extname(filename)) return filename;
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  return `${filename}${MIME_EXTENSIONS[mime] || ''}`;
}

const parseDocumentTool = {
  name: 'parse_document',
  description:
    'Convert a document at a public URL (PDF, DOCX, PPTX, XLSX, HTML, or a scanned image) '
    + 'into markdown, including tables and OCR text. args: { url: string, ocr?: boolean '
    + '(default true), maxChars?: number }.',
  schema: {
    url: { type: 'string', required: true },
    ocr: { type: 'boolean', required: false },
    maxChars: { type: 'number', required: false }
  },

  async run(args, ctx = {}) {
    const converter = ctx.documentConverter;
    if (!converter || typeof converter.convert !== 'function') {
      return {
        ok: false,
        error: 'document parsing is not configured (set DOCLING_SERVE_URL)'
      };
    }

    const download = ctx.download || safeDownload;
    let file;
    try {
      file = await download(args.url, {
        maxBytes: ctx.documentMaxBytes || DEFAULT_MAX_BYTES,
        allowPrivate: ctx.allowPrivateDocumentUrls === true
      });
    } catch (err) {
      return { ok: false, error: `download failed: ${err.message}` };
    }

    try {
      const result = await converter.convert({
        buffer: file.buffer,
        filename: ensureExtension(file.filename, file.contentType),
        contentType: file.contentType,
        ocr: args.ocr !== false
      });
      const cap = Number.isFinite(args.maxChars) && args.maxChars > 0
        ? Math.min(Math.floor(args.maxChars), OUTPUT_CAP)
        : OUTPUT_CAP;
      const truncated = result.markdown.length > cap;
      return {
        ok: true,
        output: {
          url: file.url,
          filename: file.filename,
          bytes: file.buffer.length,
          status: result.status,
          markdown: truncated ? result.markdown.slice(0, cap) : result.markdown,
          truncated,
          engine: result.engine
        }
      };
    } catch (err) {
      return { ok: false, error: `conversion failed: ${err.message}` };
    }
  }
};

module.exports = { parseDocumentTool, ensureExtension };
