/**
 * Sources Routes
 * API routes for project knowledge-source management.
 */

const express = require('express');
const multer = require('multer');

const router = express.Router();
const sourcesController = require('../controllers/sources.controller');
const { asyncHandler } = require('../middleware/error-handler.middleware');
const { authenticate } = require('../middleware/auth');
const { optionalTenantContext } = require('../middleware/tenant-context');
const {
  sourceUploadFileFilter,
  DEFAULT_MAX_UPLOAD_BYTES
} = require('../utils/source-upload');
const { AppError } = require('../utils/errors');

const maxUploadBytes = Number.parseInt(process.env.SOURCE_UPLOAD_MAX_BYTES, 10)
  || DEFAULT_MAX_UPLOAD_BYTES;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxUploadBytes, files: 1, fields: 20 },
  fileFilter: sourceUploadFileFilter
});

/** Single optional `file` part; multer limit errors become 4xx, not 500. */
function uploadSourceFile(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return next(new AppError(
        err.code === 'LIMIT_FILE_SIZE'
          ? `File exceeds the ${maxUploadBytes}-byte upload limit`
          : `Invalid upload: ${err.message}`,
        status
      ));
    }
    return next(err);
  });
}

// Apply authentication to all source routes
router.use(authenticate);
// Resolve optional tenant context (no-op without an X-Tenant-Id header)
router.use(optionalTenantContext);

/**
 * @route   GET /api/v1/sources?projectId=:projectId
 * @desc    List sources for a project
 */
router.get('/', asyncHandler(sourcesController.listSources));

/**
 * @route   POST /api/v1/sources
 * @desc    Create a source: JSON (text/url/github/database/api) or multipart
 *          with a `file` part. Text files are stored as-is; PDF/Office/scans
 *          are converted to markdown via Docling (DOCLING_SERVE_URL).
 */
router.post('/', uploadSourceFile, asyncHandler(sourcesController.uploadSource));

// NOTE: the static /search segment MUST be declared before the parameterised
// /:id route or Express would match it as id="search".

/**
 * @route   GET /api/v1/sources/search?projectId=:projectId&q=:query
 * @desc    Fuzzy-search sources in a project
 */
router.get('/search', asyncHandler(sourcesController.searchSources));

/**
 * @route   GET /api/v1/sources/:projectId/stats
 * @desc    Source statistics for a project
 */
router.get('/:projectId/stats', asyncHandler(sourcesController.getSourceStats));

/**
 * @route   GET /api/v1/sources/:id
 * @desc    Get a specific source
 */
router.get('/:id', asyncHandler(sourcesController.getSource));

/**
 * @route   PUT /api/v1/sources/:id
 * @desc    Update a source
 */
router.put('/:id', asyncHandler(sourcesController.updateSource));

/**
 * @route   DELETE /api/v1/sources/:id
 * @desc    Delete a source (soft delete)
 */
router.delete('/:id', asyncHandler(sourcesController.deleteSource));

module.exports = router;
