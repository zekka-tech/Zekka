/**
 * Agent registry routes: template browse/fetch/install, and write-scope
 * enforcement on every registry write (tenant admin, or explicit global opt-in).
 */

jest.mock('../../../src/middleware/auth', () => ({
  authenticate: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { userId: 'user-1' };
    next();
  }
}));

// Tenant context driven by test headers; role check mirrors the real ordering.
jest.mock('../../../src/middleware/tenant-context', () => {
  const ranks = ['owner', 'admin', 'member', 'viewer'];
  return {
    optionalTenantContext: (
      req: { headers: Record<string, string>; tenant?: unknown },
      _res: unknown,
      next: () => void
    ) => {
      if (req.headers['x-test-role']) req.tenant = { id: 'ten-1', role: req.headers['x-test-role'] };
      next();
    },
    requireTenantRole: (minimum: string) => (
      req: { tenant: { role: string } },
      res: { status: (n: number) => { json: (b: unknown) => void } },
      next: () => void
    ) => {
      if (ranks.indexOf(req.tenant.role) > ranks.indexOf(minimum)) {
        res.status(403).json({ error: 'Insufficient tenant role' });
        return;
      }
      next();
    }
  };
});

jest.mock('../../../src/services/agent-registry.service', () => ({
  agentRegistryService: {
    registerAgent: jest.fn(async (input: { agentKey: string }) => ({ agent_key: input.agentKey, version: 2 })),
    deactivateAgent: jest.fn(async () => undefined)
  }
}));
jest.mock('../../../src/services/agent-template.service', () => ({
  agentTemplateService: {
    list: jest.fn(() => [{ key: 'kwp-legal-review-contract', promptChars: 10 }]),
    categories: jest.fn(() => [{ category: 'legal', count: 1 }]),
    get: jest.fn((key: string) => (key === 'kwp-legal-review-contract' ? { key, systemPrompt: 'p' } : null)),
    install: jest.fn(async (key: string) => ({ agent_key: key, version: 1 }))
  }
}));

import express = require('express');
import request = require('supertest');
import { agentTemplateService } from '../../../src/services/agent-template.service';
import { agentRegistryService } from '../../../src/services/agent-registry.service';
import router = require('../../../src/routes/agent-registry.routes');

const service = agentTemplateService as unknown as Record<string, jest.Mock>;
const registry = agentRegistryService as unknown as Record<string, jest.Mock>;

const app = express();
app.use(express.json());
app.use('/api/v1/agent-registry', router);

describe('agent template routes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env['AGENT_REGISTRY_GLOBAL_WRITES'];
  });

  it('lists templates with validated filters', async () => {
    const res = await request(app).get('/api/v1/agent-registry/templates?kind=agent&q=pitch');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, count: 1 });
    expect(service['list']).toHaveBeenCalledWith({ category: undefined, kind: 'agent', q: 'pitch' });

    const bad = await request(app).get('/api/v1/agent-registry/templates?kind=plugin');
    expect(bad.status).toBe(400);
  });

  it('serves categories and single templates (404 when unknown)', async () => {
    expect((await request(app).get('/api/v1/agent-registry/templates/categories')).body.data)
      .toEqual([{ category: 'legal', count: 1 }]);
    const one = await request(app).get('/api/v1/agent-registry/templates/kwp-legal-review-contract');
    expect(one.body.data.systemPrompt).toBe('p');
    expect((await request(app).get('/api/v1/agent-registry/templates/nope')).status).toBe(404);
  });

  it('installs into the tenant scope for tenant admins', async () => {
    const res = await request(app)
      .post('/api/v1/agent-registry/templates/kwp-legal-review-contract/install')
      .set('x-test-role', 'admin')
      .send({ agentKey: 'my-reviewer' });
    expect(res.status).toBe(201);
    expect(service['install']).toHaveBeenCalledWith('kwp-legal-review-contract', 'ten-1', { agentKey: 'my-reviewer' });
  });

  it('forbids installs by tenant members and global installs without the opt-in', async () => {
    const member = await request(app)
      .post('/api/v1/agent-registry/templates/kwp-legal-review-contract/install')
      .set('x-test-role', 'member')
      .send({});
    expect(member.status).toBe(403);

    const global = await request(app)
      .post('/api/v1/agent-registry/templates/kwp-legal-review-contract/install')
      .send({});
    expect(global.status).toBe(403);
    expect(global.body.error).toMatch(/AGENT_REGISTRY_GLOBAL_WRITES/);
    expect(service['install']).not.toHaveBeenCalled();
  });

  it('allows global installs when the operator opts in, validating the body', async () => {
    process.env['AGENT_REGISTRY_GLOBAL_WRITES'] = 'true';
    const ok = await request(app)
      .post('/api/v1/agent-registry/templates/kwp-legal-review-contract/install')
      .send({});
    expect(ok.status).toBe(201);
    expect(service['install']).toHaveBeenCalledWith('kwp-legal-review-contract', null, {});

    const bad = await request(app)
      .post('/api/v1/agent-registry/templates/kwp-legal-review-contract/install')
      .send({ agentKey: 'Not Valid!' });
    expect(bad.status).toBe(400);
  });
});

describe('agent registry writes', () => {
  const agent = { agentKey: 'planner', name: 'Planner', systemPrompt: 'Plan.' };

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env['AGENT_REGISTRY_GLOBAL_WRITES'];
  });

  it('refuses global registrations and deactivations without the opt-in', async () => {
    const post = await request(app).post('/api/v1/agent-registry').send(agent);
    expect(post.status).toBe(403);
    const del = await request(app).delete('/api/v1/agent-registry/planner/1');
    expect(del.status).toBe(403);
    expect(registry['registerAgent']).not.toHaveBeenCalled();
    expect(registry['deactivateAgent']).not.toHaveBeenCalled();
  });

  it('requires a tenant admin for tenant-scoped writes', async () => {
    const member = await request(app).post('/api/v1/agent-registry').set('x-test-role', 'member').send(agent);
    expect(member.status).toBe(403);

    const admin = await request(app).post('/api/v1/agent-registry').set('x-test-role', 'admin').send(agent);
    expect(admin.status).toBe(201);
    expect(registry['registerAgent']).toHaveBeenCalledWith(agent, 'ten-1');

    const del = await request(app).delete('/api/v1/agent-registry/planner/1').set('x-test-role', 'owner');
    expect(del.status).toBe(204);
    expect(registry['deactivateAgent']).toHaveBeenCalledWith('planner', 1, 'ten-1');
  });

  it('allows global writes when the operator opts in', async () => {
    process.env['AGENT_REGISTRY_GLOBAL_WRITES'] = 'true';
    expect((await request(app).post('/api/v1/agent-registry').send(agent)).status).toBe(201);
    expect(registry['registerAgent']).toHaveBeenCalledWith(agent, null);
  });
});
