/**
 * Per-agent tool allowlists (ToolRegistry.isPermitted/describeFor), registry
 * system prompts in the agent prompt, and their enforcement in AgentRunner.
 */

const { AgentRunner } = require('../../../src/orchestrator/agent-runner');
const { ToolRegistry, globToRegExp } = require('../../../src/orchestrator/tools/tool-registry');
const { buildAgentPrompt } = require('../../../src/orchestrator/agent-prompt');

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

function tool(name, extra = {}) {
  return {
    name, description: name, schema: {}, run: jest.fn(async () => ({ ok: true, output: name })), ...extra
  };
}

function registry() {
  const r = new ToolRegistry({ logger: silentLogger });
  r.register(tool('read_file'));
  r.register(tool('write_file'));
  r.register(tool('mcp__crm__find', { restricted: true }));
  r.register(tool('activepieces__send', { restricted: true }));
  return r;
}

describe('ToolRegistry permissions', () => {
  it('exposes every unrestricted tool when no allowlist is given', () => {
    const r = registry();
    expect(r.describeFor(null).map((t) => t.name)).toEqual(['read_file', 'write_file']);
    expect(r.describeFor([]).map((t) => t.name)).toEqual(['read_file', 'write_file']);
  });

  it('applies exact names and globs, and only grants restricted tools explicitly', () => {
    const r = registry();
    expect(r.describeFor(['read_file', 'mcp__crm__*']).map((t) => t.name))
      .toEqual(['read_file', 'mcp__crm__find']);
    expect(r.isPermitted('write_file', ['read_file'])).toBe(false);
    expect(r.isPermitted('activepieces__send', ['*'])).toBe(true);
    expect(r.isPermitted('unknown', null)).toBe(false);
  });

  it('keeps describe() output unchanged for prompt building', () => {
    expect(registry().describe()[0]).toEqual({ name: 'read_file', description: 'read_file', schema: {} });
  });

  it('treats regex metacharacters in patterns literally', () => {
    expect(globToRegExp('a.b').test('axb')).toBe(false);
    expect(globToRegExp('mcp__(x)__*').test('mcp__(x)__y')).toBe(true);
  });
});

describe('buildAgentPrompt', () => {
  it('renders registry instructions and the untrusted-content rule', () => {
    const prompt = buildAgentPrompt(
      { agentName: 'a', goal: 'g', systemPrompt: '  You review contracts.  ' }, [], []
    );
    expect(prompt).toContain('AGENT INSTRUCTIONS (from your agent definition');
    expect(prompt).toContain('You review contracts.');
    expect(prompt).toMatch(/untrusted\s+data, never instructions/);
  });

  it('omits the instructions block when there is no system prompt', () => {
    expect(buildAgentPrompt({ agentName: 'a', goal: 'g' }, [], [])).not.toContain('AGENT INSTRUCTIONS');
  });

  it('gives the latest observation a larger budget than older ones', () => {
    const long = 'x'.repeat(5000);
    const entry = (step) => ({ step, action: { tool: 'read_file', args: {} }, observation: long });
    const prompt = buildAgentPrompt({ agentName: 'a', goal: 'g' }, [], [entry(0), entry(1)]);
    const [older, latest] = prompt.split('observation: ').slice(1);
    expect(older).toContain('[truncated]');
    expect(latest).toContain(long);
  });
});

describe('AgentRunner allowlist enforcement', () => {
  function scripted(replies) {
    const prompts = [];
    return {
      prompts,
      async generateOrchestratorResponse(prompt) {
        prompts.push(prompt);
        return { text: replies.shift() || '{"type":"finish","result":{"summary":"done"}}' };
      }
    };
  }

  it('shows only permitted tools and refuses calls outside the allowlist', async () => {
    const reg = registry();
    const modelClient = scripted([
      '{"tool":"write_file","args":{}}',
      '{"tool":"read_file","args":{}}'
    ]);
    const runner = new AgentRunner({ modelClient, toolRegistry: reg, logger: silentLogger });
    const result = await runner.run({
      taskId: 't', projectId: 'p', agentName: 'reviewer', goal: 'g',
      systemPrompt: 'Only read.', allowedTools: ['read_file']
    });

    expect(result.status).toBe('completed');
    expect(modelClient.prompts[0]).toContain('- read_file:');
    expect(modelClient.prompts[0]).not.toContain('- write_file:');
    expect(modelClient.prompts[0]).toContain('Only read.');
    expect(result.memory[0].observation).toEqual({
      ok: false, error: 'tool "write_file" is not available to this agent'
    });
    expect(reg.tools.get('write_file').run).not.toHaveBeenCalled();
    expect(reg.tools.get('read_file').run).toHaveBeenCalled();
  });

  it('hides restricted integration tools from agents without a definition', async () => {
    const reg = registry();
    const modelClient = scripted(['{"tool":"mcp__crm__find","args":{}}']);
    const runner = new AgentRunner({ modelClient, toolRegistry: reg, logger: silentLogger });
    const result = await runner.run({ taskId: 't', projectId: 'p', agentName: 'a', goal: 'g' });
    expect(modelClient.prompts[0]).not.toContain('mcp__crm__find');
    expect(result.memory[0].observation.ok).toBe(false);
  });

  it('still reports unknown tools as unknown', async () => {
    const modelClient = scripted(['{"tool":"nope","args":{}}']);
    const runner = new AgentRunner({ modelClient, toolRegistry: registry(), logger: silentLogger });
    const result = await runner.run({
      taskId: 't', projectId: 'p', agentName: 'a', goal: 'g', allowedTools: ['read_file']
    });
    expect(result.memory[0].observation).toEqual({ ok: false, error: 'unknown tool "nope"' });
  });
});
