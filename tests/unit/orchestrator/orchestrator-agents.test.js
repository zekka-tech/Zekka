/**
 * Orchestrator ↔ agent registry and tool backends: registry definitions drive
 * runs (system prompt + tool allowlist), projects can assign registry agents to
 * stages, MCP tools are registered on initialize, backends close on shutdown.
 */

jest.mock('../../../src/services/run-tracker.service', () => ({
  runTrackerService: {
    startRun: jest.fn().mockResolvedValue('run-1'),
    recordEvent: jest.fn().mockResolvedValue(),
    completeRun: jest.fn().mockResolvedValue()
  }
}));

const ZekkaOrchestrator = require('../../../src/orchestrator/orchestrator');

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

const DEFINITION = {
  agent_key: 'kwp-legal-review-contract',
  name: 'Review Contract',
  system_prompt: 'You review contracts.',
  tools: ['read_file', 'parse_document']
};

function makeOrchestrator({ agentRegistry, projectContext = {}, config = {} } = {}) {
  process.env.DATABASE_URL = 'postgres://test';
  const contextBus = {
    setAgentState: jest.fn().mockResolvedValue(),
    getAgentState: jest.fn().mockResolvedValue(null),
    getProjectContext: jest.fn().mockResolvedValue({ requirements: [], ...projectContext }),
    setProjectContext: jest.fn().mockResolvedValue()
  };
  const agentRunner = {
    run: jest.fn().mockResolvedValue({
      status: 'completed', reason: 'done', steps: 1, result: {}, filesWritten: []
    })
  };
  const orch = new ZekkaOrchestrator({
    contextBus,
    logger: silentLogger,
    agentRunner,
    agentRegistry: agentRegistry || { getAgent: jest.fn().mockResolvedValue(DEFINITION) },
    config
  });
  orch.db = { query: jest.fn().mockResolvedValue({ rows: [] }), end: jest.fn().mockResolvedValue() };
  orch.modelClient = { close: jest.fn().mockResolvedValue() };
  return orch;
}

function taskRow(inputData) {
  return {
    task_id: 't1', agent_name: 'agent-4-1', stage: 4, input_data: inputData
  };
}

describe('executeTask with registry agents', () => {
  it('runs the assigned agent with its system prompt and tool allowlist', async () => {
    const orch = makeOrchestrator();
    orch.db.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [taskRow({ model: 'm', agentKey: DEFINITION.agent_key })] });

    await orch.executeTask('t1', 'p1', { tenantId: 'ten-1' });

    expect(orch.agentRegistry.getAgent).toHaveBeenCalledWith(DEFINITION.agent_key, 'ten-1');
    expect(orch.agentRunner.run).toHaveBeenCalledWith(expect.objectContaining({
      agentKey: DEFINITION.agent_key,
      agentName: 'agent-4-1 (Review Contract)',
      systemPrompt: 'You review contracts.',
      allowedTools: ['read_file', 'parse_document']
    }));
  });

  it('keeps legacy behaviour for tasks without an assigned agent', async () => {
    const orch = makeOrchestrator();
    orch.db.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [taskRow('{"model":"m"}')] });

    await orch.executeTask('t1', 'p1');

    expect(orch.agentRegistry.getAgent).not.toHaveBeenCalled();
    expect(orch.agentRunner.run).toHaveBeenCalledWith(expect.objectContaining({
      agentKey: 'agent-4-1', systemPrompt: null, allowedTools: null
    }));
  });

  it('fails the task when the assigned agent no longer exists', async () => {
    const orch = makeOrchestrator({ agentRegistry: { getAgent: jest.fn().mockResolvedValue(null) } });
    orch.db.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [taskRow({ agentKey: 'gone' })] })
      .mockResolvedValue({ rows: [] });

    await expect(orch.executeTask('t1', 'p1')).rejects.toThrow(/agent "gone" is not registered/);
    expect(orch.agentRunner.run).not.toHaveBeenCalled();
    const failed = orch.db.query.mock.calls.find((c) => c[0].includes('error_message'));
    expect(failed[1][0]).toBe('failed');
  });
});

describe('stage agent assignments', () => {
  it('creates one task per assigned agent and passes the project tenant', async () => {
    const orch = makeOrchestrator({
      projectContext: { agentAssignments: { 4: ['legal-a', 'legal-b'] }, tenantId: 'ten-9' }
    });
    orch.executeTask = jest.fn().mockResolvedValue({});
    orch.resolveStageConflicts = jest.fn().mockResolvedValue();

    await orch.executeStage('p1', { number: 4, name: 'Documentation', complexity: 'medium' });

    const inserts = orch.db.query.mock.calls.filter((c) => c[0].includes('INSERT INTO orchestration_tasks'));
    expect(inserts.map((c) => JSON.parse(c[1][5]).agentKey)).toEqual(['legal-a', 'legal-b']);
    expect(orch.executeTask).toHaveBeenCalledTimes(2);
    expect(orch.executeTask.mock.calls[0][2]).toMatchObject({ tenantId: 'ten-9' });
  });

  it('uses the default agent count when the stage has no assignment', async () => {
    const orch = makeOrchestrator();
    orch.executeTask = jest.fn().mockResolvedValue({});
    orch.resolveStageConflicts = jest.fn().mockResolvedValue();
    await orch.executeStage('p1', {
      number: 3, name: 'Research', complexity: 'high', agents: 3
    });
    expect(orch.executeTask).toHaveBeenCalledTimes(3);
  });

  it('rejects projects that assign unknown agents', async () => {
    const getAgent = jest.fn(async (key) => (key === 'known' ? DEFINITION : null));
    const orch = makeOrchestrator({ agentRegistry: { getAgent } });
    await expect(orch.createProject({
      name: 'x', requirements: [], agentAssignments: { 3: ['known', 'missing'] }, tenantId: 't'
    })).rejects.toMatchObject({ statusCode: 400, message: 'unknown or inactive agent(s): missing' });
    expect(getAgent).toHaveBeenCalledWith('missing', 't');
  });

  it('stores assignments and tenant in the project context', async () => {
    const orch = makeOrchestrator();
    await orch.createProject({
      name: 'x', requirements: ['r'], agentAssignments: { 3: ['known'] }, tenantId: 'ten-1'
    });
    expect(orch.contextBus.setProjectContext).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ agentAssignments: { 3: ['known'] }, tenantId: 'ten-1' })
    );
  });
});

describe('tool backend lifecycle', () => {
  it('registers MCP tools on initialize and closes backends on shutdown', async () => {
    const mcpManager = {
      connectAll: jest.fn().mockResolvedValue([{ name: 'crm', ok: true, tools: 1 }]),
      registerTools: jest.fn().mockReturnValue(['mcp__crm__find']),
      close: jest.fn().mockResolvedValue()
    };
    const browser = { run: jest.fn(), close: jest.fn().mockResolvedValue() };
    const orch = makeOrchestrator({ config: { mcpManager, browser, ollamaHost: 'http://127.0.0.1:9' } });

    await orch.initialize();
    expect(mcpManager.connectAll).toHaveBeenCalled();
    expect(mcpManager.registerTools).toHaveBeenCalledWith(orch.toolRegistry);
    expect(orch.agentRunner).toBeDefined();

    await orch.shutdown();
    expect(mcpManager.close).toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalled();
  });
});
