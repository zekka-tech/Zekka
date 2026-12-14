/**
 * Plugin importer: frontmatter parsing, tool mapping, first-party filtering
 * and template composition, run against a small on-disk fixture.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  mapTools, collect, KEY_RE, MAX_PROMPT_CHARS
} = require('../../../scripts/import-anthropic-plugins');

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

function skill(name, extra = '') {
  return `---\nname: ${name}\ndescription: Does ${name}.\n${extra}---\n\n# /${name}\n\nInstructions for ${name}.\n`;
}

function fixture() {
  const kwp = fs.mkdtempSync(path.join(os.tmpdir(), 'kwp-'));
  const fsi = fs.mkdtempSync(path.join(os.tmpdir(), 'fsi-'));
  write(kwp, 'legal/.claude-plugin/plugin.json', { name: 'legal', author: { name: 'Anthropic' } });
  write(kwp, 'legal/skills/review-contract/SKILL.md', skill('review-contract', 'allowed-tools: Read, Grep, WebFetch\n'));
  write(kwp, 'partner-built/slack/.claude-plugin/plugin.json', { name: 'slack', author: { name: 'Slack' } });
  write(kwp, 'partner-built/slack/skills/post/SKILL.md', skill('post'));
  write(kwp, 'community/.claude-plugin/plugin.json', { name: 'community', author: { name: 'Someone' } });
  write(kwp, 'community/skills/x/SKILL.md', skill('x'));

  const vertical = 'plugins/vertical-plugins/investment-banking';
  write(fsi, `${vertical}/.claude-plugin/plugin.json`, { name: 'investment-banking', author: { name: 'Anthropic FSI' } });
  write(fsi, `${vertical}/skills/pitch-deck/SKILL.md`, skill('pitch-deck'));
  write(fsi, `${vertical}/skills/skill-creator/SKILL.md`, skill('skill-creator'));
  const agent = 'plugins/agent-plugins/pitch-agent';
  write(fsi, `${agent}/.claude-plugin/plugin.json`, { name: 'pitch-agent', author: { name: 'Anthropic FSI' } });
  write(fsi, `${agent}/agents/pitch-agent.md`, '---\nname: pitch-agent\ndescription: Builds pitches.\ntools: Read, Write, mcp__capiq__*\n---\n\nYou are the Pitch Agent.\n');
  write(fsi, `${agent}/skills/pitch-deck/SKILL.md`, skill('pitch-deck'));
  return { kwp, fsi };
}

describe('mapTools', () => {
  it('maps Claude Code tools to Zekka tools and keeps MCP grants', () => {
    expect(mapTools('Read, Grep, Glob')).toEqual(['parse_document', 'read_file', 'search_code']);
    expect(mapTools(['Bash', 'mcp__capiq__*', 'TodoWrite'])).toEqual(['code_exec', 'mcp__capiq__*']);
  });

  it('falls back to the research tool set when nothing maps', () => {
    expect(mapTools(undefined)).toContain('web_scrape');
    expect(mapTools('ToolSearch')).toContain('read_file');
  });
});

describe('collect', () => {
  const { kwp, fsi } = fixture();
  const groups = collect(kwp, fsi);
  const templates = groups.flatMap((g) => g.templates);
  const byKey = Object.fromEntries(templates.map((t) => [t.key, t]));

  it('imports only first-party plugins and skips excluded skills', () => {
    expect(Object.keys(byKey).sort()).toEqual([
      'fsi-agent-pitch-agent',
      'fsi-investment-banking-pitch-deck',
      'kwp-legal-review-contract'
    ]);
  });

  it('builds registry-ready skill templates with attribution', () => {
    const t = byKey['kwp-legal-review-contract'];
    expect(t).toMatchObject({
      kind: 'skill',
      name: 'Review Contract',
      category: 'legal',
      description: 'Does review-contract.',
      tools: ['parse_document', 'read_file', 'search_code', 'web_fetch', 'web_scrape'],
      source: { repo: 'anthropics/knowledge-work-plugins', path: 'legal/skills/review-contract/SKILL.md', license: 'Apache-2.0' }
    });
    expect(t.systemPrompt).toMatch(/^You are a Zekka agent adapted from the "Review Contract" skill/);
    expect(t.systemPrompt).toContain('Instructions for review-contract.');
    expect(t.systemPrompt).not.toContain('allowed-tools');
  });

  it('builds agent templates that embed their bundled skills', () => {
    const t = byKey['fsi-agent-pitch-agent'];
    expect(t.kind).toBe('agent');
    expect(t.tools).toEqual(['mcp__capiq__*', 'parse_document', 'read_file', 'write_file']);
    expect(t.systemPrompt).toContain('You are the Pitch Agent.');
    expect(t.systemPrompt).toContain('## Skill: pitch-deck');
  });

  it('produces keys and prompt sizes the registry accepts', () => {
    for (const t of templates) {
      expect(t.key).toMatch(KEY_RE);
      expect(t.systemPrompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    }
  });
});
