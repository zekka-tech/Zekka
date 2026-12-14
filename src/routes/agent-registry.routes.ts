/**
 * Agent Registry Routes
 * Discover and manage pluggable, versioned agents.
 *
 *   GET    /api/v1/agent-registry/templates  - Browse the agent template catalogue
 *   GET    /api/v1/agent-registry/templates/categories - Template categories + counts
 *   GET    /api/v1/agent-registry/templates/:key       - A template incl. its system prompt
 *   POST   /api/v1/agent-registry/templates/:key/install - Install a template as an agent
 *   GET    /api/v1/agent-registry            - List available agents (scope-aware)
 *   GET    /api/v1/agent-registry/:key       - Latest active version of an agent
 *   GET    /api/v1/agent-registry/:key/versions - All versions of an agent
 *   POST   /api/v1/agent-registry            - Register a new agent/version
 *   DELETE /api/v1/agent-registry/:key/:version - Deactivate a version
 *
 * Reads are tenant-aware (optional X-Tenant-Id). Writes (register,
 * deactivate, template install) apply to the active tenant scope and need a
 * tenant admin. Writes without a tenant change the global agents every tenant
 * inherits — and agent definitions drive runs (system prompt + tool grants) —
 * so they require the operator opt-in AGENT_REGISTRY_GLOBAL_WRITES=true
 * (single-tenant deployments).
 */
import express = require('express');
import type {
  NextFunction, Request, RequestHandler, Response
} from 'express';
import { authenticate } from '../middleware/auth';
import { optionalTenantContext, requireTenantRole } from '../middleware/tenant-context';
import errorHandlerMiddleware = require('../middleware/error-handler.middleware');
import validate = require('../middleware/validate');
import { agentRegistryService } from '../services/agent-registry.service';
import { agentTemplateService } from '../services/agent-template.service';
import agentRegistrySchemas = require('../schemas/agent-registry.schema');

const asyncHandler = errorHandlerMiddleware.asyncHandler as (
  fn: (req: Request, res: Response) => Promise<unknown>
) => RequestHandler;
const validateBody = validate.validateBody as (schema: unknown) => RequestHandler;
const validateQuery = validate.validateQuery as (schema: unknown) => RequestHandler;

/** Tenant admins write to their tenant; global writes need an operator opt-in. */
function requireRegistryWriteScope(req: Request, res: Response, next: NextFunction): void {
  if (req.tenant) {
    requireTenantRole('admin')(req, res, next);
    return;
  }
  if (process.env['AGENT_REGISTRY_GLOBAL_WRITES'] === 'true') {
    next();
    return;
  }
  res.status(403).json({
    success: false,
    error: 'Agent registry writes are tenant-scoped: send X-Tenant-Id as a tenant admin '
      + '(or set AGENT_REGISTRY_GLOBAL_WRITES=true on a single-tenant deployment)'
  });
}

const router = express.Router();
router.use(authenticate);
router.use(optionalTenantContext);

// Template routes are declared before /:key so "templates" is never read as an agent key.
router.get(
  '/templates',
  validateQuery(agentRegistrySchemas.listTemplates),
  asyncHandler(async (req: Request, res: Response) => {
    const { category, kind, q } = req.query as {
      category?: string; kind?: 'skill' | 'agent'; q?: string
    };
    const templates = agentTemplateService.list({ category, kind, q });
    res.json({ success: true, data: templates, count: templates.length });
  })
);

router.get(
  '/templates/categories',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: agentTemplateService.categories() });
  })
);

router.get(
  '/templates/:key',
  asyncHandler(async (req: Request, res: Response) => {
    const template = agentTemplateService.get(req.params['key'] as string);
    if (!template) {
      res.status(404).json({ success: false, error: 'Agent template not found' });
      return;
    }
    res.json({ success: true, data: template });
  })
);

router.post(
  '/templates/:key/install',
  requireRegistryWriteScope,
  validateBody(agentRegistrySchemas.installTemplate),
  asyncHandler(async (req: Request, res: Response) => {
    const agent = await agentTemplateService.install(
      req.params['key'] as string,
      req.tenant?.id ?? null,
      req.body
    );
    res.status(201).json({ success: true, data: agent });
  })
);

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const agents = await agentRegistryService.listAgents(req.tenant?.id ?? null);
    res.json({ success: true, data: agents });
  })
);

router.get(
  '/:key',
  asyncHandler(async (req: Request, res: Response) => {
    const agent = await agentRegistryService.getAgent(
      req.params['key'] as string,
      req.tenant?.id ?? null
    );
    if (!agent) {
      res.status(404).json({ success: false, error: 'Agent not found' });
      return;
    }
    res.json({ success: true, data: agent });
  })
);

router.get(
  '/:key/versions',
  asyncHandler(async (req: Request, res: Response) => {
    const versions = await agentRegistryService.getVersions(
      req.params['key'] as string,
      req.tenant?.id ?? null
    );
    res.json({ success: true, data: versions });
  })
);

router.post(
  '/',
  requireRegistryWriteScope,
  validateBody(agentRegistrySchemas.registerAgent),
  asyncHandler(async (req: Request, res: Response) => {
    const agent = await agentRegistryService.registerAgent(
      req.body,
      req.tenant?.id ?? null
    );
    res.status(201).json({ success: true, data: agent });
  })
);

router.delete(
  '/:key/:version',
  requireRegistryWriteScope,
  asyncHandler(async (req: Request, res: Response) => {
    await agentRegistryService.deactivateAgent(
      req.params['key'] as string,
      parseInt(req.params['version'] as string, 10),
      req.tenant?.id ?? null
    );
    res.status(204).send();
  })
);

export = router;
