/**
 * Agent template catalogue: loading/validation, filtering, install into the
 * registry, and integrity checks over the vendored agent-templates/ directory.
 */

jest.mock('../../../src/config/database', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import fs = require('fs');
import os = require('os');
import path = require('path');
import { AgentTemplateService, AgentTemplate } from '../../../src/services/agent-template.service';

const KEY_RE = /^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$/;
const BUILTIN_TOOLS = new Set([
  'read_file', 'search_code', 'run_tests', 'write_file', 'git', 'web_fetch', 'web_scrape',
  'parse_document', 'db_introspect', 'browser', 'package_install', 'code_exec'
]);

function template(overrides: Partial<AgentTemplate> = {}): AgentTemplate {
  return {
    key: 'kwp-legal-review-contract',
    kind: 'skill',
    name: 'Review Contract',
    category: 'legal',
    description: 'Review a contract against a playbook',
    tier: 3,
    capabilities: ['legal'],
    tools: ['read_file'],
    systemPrompt: 'You review contracts.',
    source: {
      repo: 'anthropics/knowledge-work-plugins', sha: 'abc', path: 'legal/skills/x/SKILL.md', url: 'u', license: 'Apache-2.0'
    },
    ...overrides
  };
}

function catalogue(templates: AgentTemplate[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zekka-templates-'));
  fs.mkdirSync(path.join(dir, 'kwp'));
  fs.writeFileSync(path.join(dir, 'kwp', 'legal.json'), JSON.stringify({ plugin: { name: 'legal' }, templates }));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    templates: templates.map((t) => ({ key: t.key, file: 'kwp/legal.json' }))
  }));
  return dir;
}

describe('AgentTemplateService', () => {
  const registry = { registerAgent: jest.fn() };

  beforeEach(() => registry.registerAgent.mockReset());

  it('lists summaries without system prompts and filters them', () => {
    const svc = new AgentTemplateService(catalogue([
      template(),
      template({ key: 'fsi-agent-pitch-agent', kind: 'agent', name: 'Pitch Agent', category: 'financial-agents', description: 'Draft a pitch' })
    ]), registry);

    const all = svc.list();
    expect(all).toHaveLength(2);
    expect(all[0]).not.toHaveProperty('systemPrompt');
    expect(all[0].promptChars).toBe('You review contracts.'.length);
    expect(svc.list({ kind: 'agent' }).map((t) => t.key)).toEqual(['fsi-agent-pitch-agent']);
    expect(svc.list({ category: 'legal' }).map((t) => t.key)).toEqual(['kwp-legal-review-contract']);
    expect(svc.list({ q: 'PITCH' }).map((t) => t.key)).toEqual(['fsi-agent-pitch-agent']);
    expect(svc.categories()).toEqual([
      { category: 'financial-agents', count: 1 }, { category: 'legal', count: 1 }
    ]);
  });

  it('installs a template as a registry agent in the caller scope, with overrides', async () => {
    registry.registerAgent.mockResolvedValue({ agent_key: 'my-reviewer', version: 1 });
    const svc = new AgentTemplateService(catalogue([template()]), registry);

    await svc.install('kwp-legal-review-contract', 'tenant-1', { agentKey: 'my-reviewer', model: 'm' });

    expect(registry.registerAgent).toHaveBeenCalledWith({
      agentKey: 'my-reviewer',
      name: 'Review Contract',
      tier: 3,
      description: 'Review a contract against a playbook',
      capabilities: ['legal'],
      systemPrompt: 'You review contracts.',
      tools: ['read_file'],
      model: 'm'
    }, 'tenant-1');
  });

  it('404s unknown templates and treats a missing catalogue as empty', async () => {
    const svc = new AgentTemplateService(path.join(os.tmpdir(), 'does-not-exist-zekka'), registry);
    expect(svc.list()).toEqual([]);
    await expect(svc.install('nope', null)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('rejects malformed templates and manifest paths that escape the catalogue', () => {
    const bad = catalogue([template({ kind: 'plugin' as never })]);
    expect(() => new AgentTemplateService(bad, registry).list()).toThrow(/malformed template/);

    const escaping = catalogue([template()]);
    fs.writeFileSync(path.join(escaping, 'manifest.json'), JSON.stringify({ templates: [{ file: '../etc/passwd' }] }));
    expect(() => new AgentTemplateService(escaping, registry).list()).toThrow(/escapes the catalogue/);
  });
});

describe('vendored agent-templates catalogue', () => {
  const svc = new AgentTemplateService(undefined, { registerAgent: jest.fn() });
  const templates = svc.list().map((t) => svc.get(t.key) as AgentTemplate);

  it('contains the imported Anthropic plugin templates', () => {
    expect(templates.length).toBeGreaterThan(200);
    expect(templates.some((t) => t.kind === 'agent')).toBe(true);
    expect(svc.get('fsi-agent-pitch-agent')).not.toBeNull();
  });

  it('only contains registry-valid, Apache-2.0, first-party definitions', () => {
    for (const t of templates) {
      expect(t.key).toMatch(KEY_RE);
      expect(t.systemPrompt.length).toBeLessThanOrEqual(60000);
      expect(t.description.length).toBeLessThanOrEqual(2000);
      expect(t.source.license).toBe('Apache-2.0');
      expect(['anthropics/knowledge-work-plugins', 'anthropics/financial-services']).toContain(t.source.repo);
      expect(t.source.path).not.toMatch(/partner-built/);
      for (const tool of t.tools) {
        expect(BUILTIN_TOOLS.has(tool) || tool.startsWith('mcp__')).toBe(true);
      }
    }
  });

  it('ships the Apache-2.0 licence and attribution notice', () => {
    const dir = path.resolve(__dirname, '..', '..', '..', 'agent-templates');
    expect(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8')).toMatch(/Apache License\s+Version 2\.0/);
    expect(fs.readFileSync(path.join(dir, 'NOTICE'), 'utf8')).toMatch(/Modifications made by Zekka/);
  });
});
