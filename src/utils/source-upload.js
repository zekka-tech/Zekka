/**
 * Classification and validation of files uploaded as project sources.
 *
 * Two classes of upload:
 *   - text      (.txt, .md, code, .json, .csv, .html, …) stored verbatim; must be
 *               valid UTF-8 (rejected otherwise instead of storing mojibake)
 *   - document  (.pdf, .docx, .pptx, .xlsx, scanned images) converted to
 *               markdown by Docling before storage
 *
 * The client-supplied MIME type is not trusted: the extension decides the
 * class and the leading bytes must match the claimed binary format.
 *
 * @module utils/source-upload
 */

const path = require('path');
const { AppError } = require('./errors');

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.rst', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv',
  '.xml', '.html', '.htm', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go',
  '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php', '.sql', '.sh',
  '.css', '.scss', '.vue', '.svelte', '.swift'
]);

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const DOCUMENT_SIGNATURES = {
  '.pdf': [[0x25, 0x50, 0x44, 0x46]],
  '.docx': [ZIP],
  '.pptx': [ZIP],
  '.xlsx': [ZIP],
  '.png': [[0x89, 0x50, 0x4e, 0x47]],
  '.jpg': [[0xff, 0xd8, 0xff]],
  '.jpeg': [[0xff, 0xd8, 0xff]],
  '.tif': [[0x49, 0x49, 0x2a, 0x00], [0x4d, 0x4d, 0x00, 0x2a]],
  '.tiff': [[0x49, 0x49, 0x2a, 0x00], [0x4d, 0x4d, 0x00, 0x2a]],
  '.bmp': [[0x42, 0x4d]],
  '.webp': [[0x52, 0x49, 0x46, 0x46]]
};

const SOURCE_UPLOAD_EXTENSIONS = new Set([
  ...TEXT_EXTENSIONS,
  ...Object.keys(DOCUMENT_SIGNATURES)
]);

const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function startsWith(buffer, bytes) {
  return buffer.length >= bytes.length && bytes.every((b, i) => buffer[i] === b);
}

function extensionOf(file) {
  return path.extname((file && file.originalname) || '').toLowerCase();
}

/**
 * @param {{ originalname: string, buffer: Buffer }} file
 * @returns {{ kind: 'text', text: string } | { kind: 'document', extension: string }}
 * @throws {AppError} 415 for unsupported/mismatched files, 400 for empty ones
 */
function classifySourceUpload(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new AppError('Uploaded file is empty or unreadable', 400);
  }
  const extension = extensionOf(file);

  if (TEXT_EXTENSIONS.has(extension)) {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
    } catch {
      throw new AppError(`${extension} upload is not valid UTF-8 text`, 415);
    }
    if (text.includes('\u0000')) {
      throw new AppError(`${extension} upload contains binary data`, 415);
    }
    return { kind: 'text', text: text.replace(/^\uFEFF/, '') };
  }

  const signatures = DOCUMENT_SIGNATURES[extension];
  if (!signatures) {
    throw new AppError(`File type ${extension || '(none)'} is not supported for sources`, 415);
  }
  if (!signatures.some((sig) => startsWith(file.buffer, sig))) {
    throw new AppError(`File content does not match its ${extension} extension`, 415);
  }
  if (extension === '.webp' && file.buffer.toString('ascii', 8, 12) !== 'WEBP') {
    throw new AppError('File content does not match its .webp extension', 415);
  }
  return { kind: 'document', extension };
}

/** multer fileFilter: reject unsupported extensions with a 415 before buffering. */
function sourceUploadFileFilter(_req, file, cb) {
  if (SOURCE_UPLOAD_EXTENSIONS.has(extensionOf(file))) {
    cb(null, true);
    return;
  }
  cb(new AppError(`File type ${extensionOf(file) || '(none)'} is not supported for sources`, 415));
}

module.exports = {
  classifySourceUpload,
  sourceUploadFileFilter,
  SOURCE_UPLOAD_EXTENSIONS,
  TEXT_EXTENSIONS,
  DEFAULT_MAX_UPLOAD_BYTES
};
