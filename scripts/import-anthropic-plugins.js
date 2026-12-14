#!/usr/bin/env node
/**
 * Import Anthropic's Apache-2.0 plugin collections as Zekka agent templates.
 *
 *   anthropics/knowledge-work-plugins  → kwp-<plugin>-<skill>   (one template per skill)
 *   anthropics/financial-services      → fsi-<plugin>-<skill>   (vertical-plugin skills)
 *                                        fsi-agent-<agent>      (end-to-end agents)
 *
 * Only first-party, Anthropic-authored plugins are imported: partner-built
 * plugins (third-party authors/licences) and Cowork-only tooling are skipped.
 * Sources are pinned to exact commits so output is reproducible and
 * reviewable; bump the SHAs below deliberately and re-run.
 *
 * Usage:
 *   node scripts/import-anthropic-plugins.js                 # download pinned sources
 *   node scripts/import-anthropic-plugins.js --kwp <dir> --fs <dir>   # use local checkouts
 *   node scripts/import-anthropic-plugins.js --out <dir>     # default: agent-templates/
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// Dev-time generator; yaml is a devDependency on purpose (not needed at runtime).
// eslint-disable-next-line import/no-extraneous-dependencies
const YAML = require('yaml');

const SOURCES = {
  kwp: {
    repo: 'anthropics/knowledge-work-plugins',
    sha: 'ac1fedc80c3113d3e2dee55b7c5a17ff887d0c25',
    title: 'Knowledge Work Plugins'
  },
  fsi: {
    repo: 'anthropics/financial-services',
    sha: '18162e3e891fc005e5e44523e392e73a1a202da8',
    title: 'Financial Services Plugins'
  }
};

// Third-party or Cowork-desktop-only content: not ours to relicense / not usable headless.
const KWP_EXCLUDED_PLUGINS = new Set(['partner-built', 'cowork-plugin-management', 'pdf-viewer']);
const EXCLUDED_SKILLS = new Set(['skill-creator']);
const FIRST_PARTY_AUTHORS = new Set(['Anthropic', 'Anthropic FSI']);

const KEY_RE = /^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$/;
const MAX_PROMPT_CHARS = 60000;

// Claude Code / Cowork tool names → Zekka tool names.
const TOOL_MAP = {
  Read: ['read_file', 'parse_document'],
  Grep: ['search_code'],
  Glob: ['search_code'],
  Write: ['write_file'],
  Edit: ['write_file'],
  MultiEdit: ['write_file'],
  NotebookEdit: ['write_file'],
  WebFetch: ['web_fetch', 'web_scrape', 'parse_document'],
  WebSearch: ['web_scrape', 'browser'],
  Bash: ['code_exec']
};
const DEFAULT_TOOLS = ['read_file', 'search_code', 'web_fetch', 'web_scrape', 'parse_document', 'browser'];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      args[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

async function downloadSource({ repo, sha }, workDir) {
  const url = `https://codeload.github.com/${repo}/tar.gz/${sha}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${url} failed: HTTP ${res.status}`);
  const archive = path.join(workDir, `${sha}.tgz`);
  fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  const dest = path.join(workDir, sha);
  fs.mkdirSync(dest);
  execFileSync('tar', ['-xzf', archive, '-C', dest, '--strip-components=1']);
  return dest;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function parseMarkdown(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) throw new Error(`${file}: missing YAML frontmatter`);
  return { meta: YAML.parse(match[1]) || {}, body: text.slice(match[0].length).trim() };
}

function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function titleCase(value) {
  return String(value).split(/[-_\s]+/).filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

function mapTools(declared) {
  if (!declared) return [...DEFAULT_TOOLS];
  const names = Array.isArray(declared) ? declared : String(declared).split(/[\s,]+/);
  const out = new Set();
  for (const raw of names.map((n) => String(n).trim()).filter(Boolean)) {
    if (raw.startsWith('mcp__')) out.add(raw);
    else (TOOL_MAP[raw] || []).forEach((t) => out.add(t));
  }
  return out.size ? [...out].sort() : [...DEFAULT_TOOLS];
}

function sourceUrl(source, relPath) {
  return `https://github.com/${source.repo}/blob/${source.sha}/${relPath}`;
}

function preamble(name, kind, source) {
  return [
    `You are a Zekka agent adapted from the "${name}" ${kind} in Anthropic's `
      + `${source.title} (Apache-2.0, ${source.repo}@${source.sha.slice(0, 7)}).`,
    '',
    'How to apply these instructions in Zekka:',
    '- They were written for Claude Cowork / Claude Code. Slash commands, `~~category` '
      + 'connector placeholders, bundled reference files, scripts and other skills they '
      + 'mention may not exist here. Use the tools in your catalogue instead; connectors '
      + 'appear as mcp__<server>__* or activepieces__* tools when an operator configured them.',
    '- If a step needs a tool, connector or file you do not have, skip it and say exactly '
      + 'what was skipped and why in your final result. Never invent data you could not retrieve.',
    '- Files such as Excel workbooks or slide decks can only be produced when a suitable '
      + 'tool is available; otherwise deliver the content as structured markdown.'
  ].join('\n');
}

function compose(name, kind, source, body) {
  const prompt = `${preamble(name, kind, source)}\n\n---\n\n${body}`;
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`${name}: system prompt is ${prompt.length} chars (max ${MAX_PROMPT_CHARS})`);
  }
  return prompt;
}

function assertKey(key, seen) {
  if (!KEY_RE.test(key)) throw new Error(`invalid template key "${key}"`);
  if (seen.has(key)) throw new Error(`duplicate template key "${key}"`);
  seen.add(key);
}

function listDirs(dir) {
  return fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    : [];
}

function pluginInfo(pluginDir) {
  const manifest = readJson(path.join(pluginDir, '.claude-plugin', 'plugin.json'));
  const author = manifest.author && manifest.author.name;
  return { manifest, firstParty: FIRST_PARTY_AUTHORS.has(author) };
}

/** One template per SKILL.md of a plugin. */
function skillTemplates({
  sourceId, source, root, pluginRel, category, seen
}) {
  const templates = [];
  for (const skill of listDirs(path.join(root, pluginRel, 'skills'))) {
    if (EXCLUDED_SKILLS.has(skill)) continue;
    const rel = `${pluginRel}/skills/${skill}/SKILL.md`;
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const { meta, body } = parseMarkdown(file);
    const name = titleCase(meta.name || skill);
    const key = `${sourceId}-${slug(category)}-${slug(meta.name || skill)}`.slice(0, 100).replace(/-+$/, '');
    assertKey(key, seen);
    templates.push({
      key,
      kind: 'skill',
      name,
      category,
      description: String(meta.description || '').trim().slice(0, 2000),
      tier: 3,
      capabilities: [slug(category), slug(meta.name || skill)],
      tools: mapTools(meta['allowed-tools']),
      systemPrompt: compose(name, 'skill', source, body),
      source: {
        repo: source.repo, sha: source.sha, path: rel, url: sourceUrl(source, rel), license: 'Apache-2.0'
      }
    });
  }
  return templates;
}

/** End-to-end FSI agents: the agent's instructions plus its bundled skills, within budget. */
function agentTemplates({
  source, root, pluginRel, category, seen
}) {
  const templates = [];
  const agentsDir = path.join(root, pluginRel, 'agents');
  const files = fs.existsSync(agentsDir)
    ? fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).sort()
    : [];
  for (const fileName of files) {
    const rel = `${pluginRel}/agents/${fileName}`;
    const { meta, body } = parseMarkdown(path.join(root, rel));
    const agentName = meta.name || path.basename(fileName, '.md');
    const name = titleCase(agentName);
    const key = `fsi-agent-${slug(agentName)}`;
    assertKey(key, seen);

    const skills = listDirs(path.join(root, pluginRel, 'skills'))
      .filter((s) => fs.existsSync(path.join(root, pluginRel, 'skills', s, 'SKILL.md')))
      .map((s) => ({ dir: s, ...parseMarkdown(path.join(root, pluginRel, 'skills', s, 'SKILL.md')) }));
    let prompt = compose(name, 'agent', source, body);
    const summarised = [];
    for (const skill of skills) {
      const section = `\n\n## Skill: ${skill.meta.name || skill.dir}\n\n${skill.body}`;
      if (prompt.length + section.length <= MAX_PROMPT_CHARS - 2000) {
        prompt += section;
      } else {
        summarised.push(`- ${skill.meta.name || skill.dir}: ${String(skill.meta.description || '').trim()}`);
      }
    }
    if (summarised.length) {
      prompt += `\n\n## Other skills this agent references (instructions not included)\n\n${
        summarised.join('\n').slice(0, 1900)}`;
    }

    templates.push({
      key,
      kind: 'agent',
      name,
      category,
      description: String(meta.description || '').trim().slice(0, 2000),
      tier: 2,
      capabilities: [slug(category), slug(agentName), ...skills.map((s) => slug(s.meta.name || s.dir))],
      tools: mapTools(meta.tools),
      systemPrompt: prompt,
      source: {
        repo: source.repo, sha: source.sha, path: rel, url: sourceUrl(source, rel), license: 'Apache-2.0'
      }
    });
  }
  return templates;
}

function collect(kwpRoot, fsiRoot) {
  const seen = new Set();
  const groups = [];

  for (const plugin of listDirs(kwpRoot)) {
    if (KWP_EXCLUDED_PLUGINS.has(plugin)) continue;
    const pluginDir = path.join(kwpRoot, plugin);
    if (!fs.existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'))) continue;
    const { manifest, firstParty } = pluginInfo(pluginDir);
    if (!firstParty) continue;
    const templates = skillTemplates({
      sourceId: 'kwp', source: SOURCES.kwp, root: kwpRoot, pluginRel: plugin, category: plugin, seen
    });
    if (templates.length) groups.push({ sourceId: 'kwp', plugin: manifest, templates });
  }

  for (const plugin of listDirs(path.join(fsiRoot, 'plugins', 'vertical-plugins'))) {
    const pluginRel = `plugins/vertical-plugins/${plugin}`;
    const { manifest, firstParty } = pluginInfo(path.join(fsiRoot, pluginRel));
    if (!firstParty) continue;
    const templates = skillTemplates({
      sourceId: 'fsi', source: SOURCES.fsi, root: fsiRoot, pluginRel, category: plugin, seen
    });
    if (templates.length) groups.push({ sourceId: 'fsi', plugin: manifest, templates });
  }

  // Agent plugins bundle copies of vertical skills; import only their agents.
  const agents = [];
  let agentPluginMeta = null;
  for (const plugin of listDirs(path.join(fsiRoot, 'plugins', 'agent-plugins'))) {
    const pluginRel = `plugins/agent-plugins/${plugin}`;
    const { manifest, firstParty } = pluginInfo(path.join(fsiRoot, pluginRel));
    if (!firstParty) continue;
    agentPluginMeta = agentPluginMeta || manifest;
    agents.push(...agentTemplates({
      source: SOURCES.fsi, root: fsiRoot, pluginRel, category: 'financial-agents', seen
    }));
  }
  if (agents.length) {
    groups.push({
      sourceId: 'fsi',
      plugin: {
        name: 'financial-agents',
        description: 'End-to-end financial services agents (pitch, KYC, GL reconciliation, '
          + 'month-end close, model building, earnings and valuation review, and more).',
        author: agentPluginMeta && agentPluginMeta.author
      },
      templates: agents
    });
  }
  return groups;
}

function writeOutput(outDir, groups, licenseText) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const index = [];
  for (const group of groups) {
    const dir = path.join(outDir, group.sourceId);
    fs.mkdirSync(dir, { recursive: true });
    const fileRel = `${group.sourceId}/${slug(group.plugin.name)}.json`;
    fs.writeFileSync(path.join(outDir, fileRel), `${JSON.stringify({
      plugin: {
        name: group.plugin.name,
        description: group.plugin.description || '',
        version: group.plugin.version || null,
        author: (group.plugin.author && group.plugin.author.name) || 'Anthropic'
      },
      templates: group.templates
    }, null, 2)}\n`);
    for (const t of group.templates) {
      index.push({
        key: t.key, kind: t.kind, name: t.name, category: t.category, file: fileRel
      });
    }
  }
  const manifest = {
    schemaVersion: 1,
    sources: Object.entries(SOURCES).map(([id, s]) => ({
      id, repo: s.repo, sha: s.sha, title: s.title, license: 'Apache-2.0'
    })),
    counts: {
      total: index.length,
      skills: index.filter((t) => t.kind === 'skill').length,
      agents: index.filter((t) => t.kind === 'agent').length
    },
    templates: index
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, 'LICENSE'), licenseText);
  fs.writeFileSync(path.join(outDir, 'NOTICE'), [
    'Zekka agent templates',
    '',
    'The agent templates in this directory are derived from the following works by',
    'Anthropic, PBC, licensed under the Apache License, Version 2.0 (see LICENSE):',
    '',
    ...Object.values(SOURCES).map((s) => `  - ${s.title}: https://github.com/${s.repo} (commit ${s.sha})`),
    '',
    'Modifications made by Zekka: each SKILL.md / agent definition was converted to',
    'JSON, its YAML frontmatter mapped to Zekka registry fields, Claude Code tool',
    'names mapped to Zekka tool names, a Zekka adapter preamble prepended to the',
    'instructions and, for end-to-end agents, bundled skill instructions appended.',
    'Partner-built plugins and Cowork-only tooling were not imported.',
    '',
    'Generated by scripts/import-anthropic-plugins.js; do not edit by hand.',
    ''
  ].join('\n'));
  return manifest;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(args.out || path.join(__dirname, '..', 'agent-templates'));
  let workDir = null;
  let kwpRoot = args.kwp && path.resolve(args.kwp);
  let fsiRoot = args.fs && path.resolve(args.fs);
  try {
    if (!kwpRoot || !fsiRoot) {
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zekka-plugins-'));
      kwpRoot = kwpRoot || await downloadSource(SOURCES.kwp, workDir);
      fsiRoot = fsiRoot || await downloadSource(SOURCES.fsi, workDir);
    }
    const groups = collect(kwpRoot, fsiRoot);
    const manifest = writeOutput(outDir, groups, fs.readFileSync(path.join(kwpRoot, 'LICENSE'), 'utf8'));
    console.log(
      `Wrote ${manifest.counts.total} templates (${manifest.counts.skills} skills, `
      + `${manifest.counts.agents} agents) across ${groups.length} plugins to ${outDir}`
    );
  } finally {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { mapTools, parseMarkdown, collect, KEY_RE, MAX_PROMPT_CHARS };
