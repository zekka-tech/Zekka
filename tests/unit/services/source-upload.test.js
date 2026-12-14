/**
 * Source uploads: file classification, Docling extraction in SourceService,
 * and the multipart route (multer limits / filters → 4xx, not 500).
 */

jest.mock('../../../src/config/database', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../../../src/middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.user = { userId: 'user-1' };
    next();
  }
}));
jest.mock('../../../src/middleware/tenant-context', () => ({
  optionalTenantContext: (_req, _res, next) => next()
}));

const express = require('express');
const request = require('supertest');
const { pool } = require('../../../src/config/database');
const { classifySourceUpload } = require('../../../src/utils/source-upload');
const { SourceService } = require('../../../src/services/source.service');

const PDF = Buffer.from('%PDF-1.7\n...');
const DOCX = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

describe('classifySourceUpload', () => {
  it('accepts UTF-8 text formats (stripping a BOM)', () => {
    expect(classifySourceUpload({ originalname: 'a.md', buffer: Buffer.from('\uFEFF# Hi') }))
      .toEqual({ kind: 'text', text: '# Hi' });
    expect(classifySourceUpload({ originalname: 'q.SQL', buffer: Buffer.from('select 1') }).kind).toBe('text');
  });

  it('rejects invalid UTF-8 and binary payloads disguised as text', () => {
    expect(() => classifySourceUpload({ originalname: 'a.txt', buffer: Buffer.from([0xff, 0xfe, 0xfd]) }))
      .toThrow(expect.objectContaining({ statusCode: 415 }));
    expect(() => classifySourceUpload({ originalname: 'a.txt', buffer: Buffer.from('a\u0000b') }))
      .toThrow(/binary data/);
  });

  it('classifies documents only when their signature matches', () => {
    expect(classifySourceUpload({ originalname: 'r.pdf', buffer: PDF })).toEqual({ kind: 'document', extension: '.pdf' });
    expect(classifySourceUpload({ originalname: 'r.docx', buffer: DOCX }).kind).toBe('document');
    expect(() => classifySourceUpload({ originalname: 'r.pdf', buffer: Buffer.from('MZ...') }))
      .toThrow(/does not match its .pdf extension/);
  });

  it('rejects unsupported and empty files', () => {
    expect(() => classifySourceUpload({ originalname: 'x.exe', buffer: Buffer.from('MZ') }))
      .toThrow(expect.objectContaining({ statusCode: 415 }));
    expect(() => classifySourceUpload({ originalname: 'x.txt', buffer: Buffer.alloc(0) }))
      .toThrow(expect.objectContaining({ statusCode: 400 }));
  });
});

describe('SourceService file extraction', () => {
  const PROJECT = 'proj-1';

  beforeEach(() => {
    pool.query.mockReset();
    pool.query
      .mockResolvedValueOnce({ rows: [{ id: PROJECT }] })
      .mockResolvedValueOnce({ rows: [{ id: 's1' }] });
  });

  it('converts documents with Docling and records extraction metadata', async () => {
    const documentConverter = {
      convert: jest.fn().mockResolvedValue({
        markdown: '# Annual report', status: 'success', processingTimeS: 2.5, engine: 'docling'
      })
    };
    const svc = new SourceService({ documentConverter });
    await svc.createSource('user-1', {
      projectId: PROJECT,
      file: { originalname: 'report.pdf', mimetype: 'application/pdf', size: PDF.length, buffer: PDF }
    });
    expect(documentConverter.convert).toHaveBeenCalledWith({
      buffer: PDF, filename: 'report.pdf', contentType: 'application/pdf'
    });
    const params = pool.query.mock.calls[1][1];
    expect(params[6]).toBe('# Annual report');
    expect(JSON.parse(params[7]).extraction).toEqual({
      engine: 'docling', status: 'success', format: 'markdown', truncated: false, processingTimeS: 2.5
    });
  });

  it('returns 415 for documents when no converter is configured', async () => {
    const svc = new SourceService();
    await expect(svc.createSource('user-1', {
      projectId: PROJECT,
      file: { originalname: 'r.pdf', mimetype: 'application/pdf', size: 4, buffer: PDF }
    })).rejects.toMatchObject({ statusCode: 415, message: expect.stringMatching(/DOCLING_SERVE_URL/) });
  });

  it('returns 422 when conversion fails', async () => {
    const svc = new SourceService({
      documentConverter: { convert: jest.fn().mockRejectedValue(new Error('corrupt file')) }
    });
    await expect(svc.createSource('user-1', {
      projectId: PROJECT,
      file: { originalname: 'r.pdf', mimetype: 'application/pdf', size: 4, buffer: PDF }
    })).rejects.toMatchObject({ statusCode: 422, message: expect.stringMatching(/corrupt file/) });
  });
});

describe('POST /api/v1/sources (multipart)', () => {
  let app;

  beforeAll(() => {
    jest.isolateModules(() => {
      process.env.SOURCE_UPLOAD_MAX_BYTES = '2048';
      const router = require('../../../src/routes/sources.routes');
      const { errorHandler } = require('../../../src/middleware/error-handler.middleware');
      app = express();
      app.use(express.json());
      app.use('/api/v1/sources', router);
      app.use(errorHandler);
    });
  });

  afterAll(() => {
    delete process.env.SOURCE_UPLOAD_MAX_BYTES;
  });

  beforeEach(() => {
    pool.query.mockReset();
  });

  it('stores an uploaded text file and parses JSON metadata', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ id: 'proj-1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 's1', name: 'notes.md' }] });
    const res = await request(app)
      .post('/api/v1/sources')
      .field('projectId', 'proj-1')
      .field('metadata', '{"team":"legal"}')
      .attach('file', Buffer.from('# Notes'), 'notes.md');
    expect(res.status).toBe(201);
    const params = pool.query.mock.calls[1][1];
    expect(params[4]).toBe('file');
    expect(params[6]).toBe('# Notes');
    expect(JSON.parse(params[7])).toMatchObject({ team: 'legal', originalName: 'notes.md' });
  });

  it('rejects oversize files with 413 and unsupported types with 415', async () => {
    const big = await request(app)
      .post('/api/v1/sources')
      .field('projectId', 'proj-1')
      .attach('file', Buffer.alloc(4096, 'a'), 'big.txt');
    expect(big.status).toBe(413);

    const exe = await request(app)
      .post('/api/v1/sources')
      .field('projectId', 'proj-1')
      .attach('file', Buffer.from('MZ'), 'tool.exe');
    expect(exe.status).toBe(415);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('rejects malformed metadata JSON with 400', async () => {
    const res = await request(app)
      .post('/api/v1/sources')
      .field('projectId', 'proj-1')
      .field('metadata', '{oops')
      .attach('file', Buffer.from('x'), 'a.txt');
    expect(res.status).toBe(400);
  });
});
