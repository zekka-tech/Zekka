const { promisify } = require('util');
const childProcess = require('child_process');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const ModelClient = require('../services/model-client');
const { runTrackerService } = require('../services/run-tracker.service');
const { agentMemoryService } = require('../services/agent-memory.service');
const { getDatabaseSsl } = require('../config/database-ssl');
const { createDefaultRegistry } = require('./tools');
const { createToolBackends } = require('./backends');
const { AgentRunner } = require('./agent-runner');
const { extractJsonObject } = require('./parse-action');

/**
 * Zekka Orchestrator - Central Coordination for Multi-Agent Workflows
 *
 * The Orchestrator is the brain of the Zekka Framework, responsible for:
 * - Creating and managing software development projects
 * - Coordinating multiple AI agents working on tasks
 * - Managing workflow stages from research to deployment
 * - Tracking costs and budget through Token Economics
 * - Monitoring project progress and metrics
 *
 * @module orchestrator/orchestrator
 * @requires pg - PostgreSQL client for project/task persistence
 * @requires uuid - Unique identifier generation
 * @requires axios - HTTP client for external API calls (Ollama, etc.)
 *
 * @description
 * The Orchestrator implements a staged workflow for software development:
 * 1. Authentication - Verify user and project access
 * 2. Security Setup - Configure security policies
 * 3. Research - AI agents research requirements (3 agents)
 * 4. Documentation - Generate technical documentation
 * 5. Development - Code implementation (6 agents)
 * 6. Testing - Automated testing (2 agents)
 * 7. Validation - Code review and validation
 * 8. Deployment - Deploy to target environment
 *
 * @example
 * // Initialize orchestrator
 * const orchestrator = new ZekkaOrchestrator({
 *   contextBus,
 *   tokenEconomics,
 *   logger,
 *   config: { githubToken, anthropicKey, ollamaHost }
 * });
 * await orchestrator.initialize();
 *
 * @example
 * // Create and execute a project
 * const project = await orchestrator.createProject({
 *   name: 'My App',
 *   requirements: ['User authentication', 'Dashboard'],
 *   storyPoints: 13,
 *   budget: { daily: 50, monthly: 1000 }
 * });
 * await orchestrator.executeProject(project.projectId);
 *
 * @author Zekka Technologies
 * @version 2.0.0
 * @since 1.0.0
 */
class ZekkaOrchestrator {
  /**
   * Create a new Orchestrator instance.
   *
   * @param {Object} options - Configuration options
   * @param {Object} options.contextBus - Context Bus instance for state management
   * @param {Object} options.tokenEconomics - Token Economics instance for cost tracking
   * @param {Object} [options.logger=console] - Logger instance
   * @param {Object} [options.config={}] - Additional configuration
   * @param {string} [options.config.githubToken] - GitHub API token
   * @param {string} [options.config.anthropicKey] - Anthropic API key
   * @param {string} [options.config.openaiKey] - OpenAI API key
   * @param {string} [options.config.ollamaHost] - Ollama server URL
   * @param {number} [options.config.maxConcurrentAgents=10] - Max parallel agents
   * @param {string} [options.config.defaultModel='ollama'] - Default LLM model
   *
   * @throws {Error} If DATABASE_URL environment variable is not set
   */
  constructor(options = {}) {
    this.contextBus = options.contextBus;
    this.tokenEconomics = options.tokenEconomics;
    this.logger = options.logger || console;
    this.config = options.config || {};

    // Initialize the unified Model Client for AI interactions
    // The Orchestrator uses Gemini Pro by default with automatic fallback to Ollama
    this.modelClient = new ModelClient({
      logger: this.logger,
      tokenEconomics: this.tokenEconomics,
      contextBus: this.contextBus
    });

    // Agent tooling + loop. Agents operate inside a sandboxed workspace; the
    // write tools are gated behind stage-level conflict detection (checkForConflicts).
    this.workspaceRoot = this.config.workspaceRoot || process.cwd();
    // Tool backends (sandbox, browser, scraper, Docling, MCP, Activepieces) are
    // selected from env in ./backends; explicit config instances win.
    this.backends = createToolBackends({
      logger: this.logger,
      overrides: {
        sandbox: this.config.sandbox,
        browser: this.config.browser,
        scraper: this.config.scraper,
        documentConverter: this.config.documentConverter,
        mcpManager: this.config.mcpManager
      }
    });
    // Agent definitions (system prompt + tool allowlist) come from the registry;
    // resolved lazily so constructing an orchestrator never touches the DB.
    this._agentRegistry = options.agentRegistry || null;
    this.toolRegistry = options.toolRegistry
      || createDefaultRegistry({
        logger: this.logger,
        includeWrite: true,
        includeExtended: true,
        extraTools: this.backends.extraTools
      });
    this.agentRunner = options.agentRunner
      || new AgentRunner({
        modelClient: this.modelClient,
        toolRegistry: this.toolRegistry,
        tokenEconomics: this.tokenEconomics,
        contextBus: this.contextBus,
        logger: this.logger,
        maxSteps: this.config.agentMaxSteps,
        toolContext: {
          workspaceRoot: this.workspaceRoot,
          testCommand: this.config.testCommand,
          exec: promisify(childProcess.exec),
          execFile: promisify(childProcess.execFile),
          // Read-only schema introspection for db_introspect. Lazily uses the
          // orchestrator's pool (assigned later in the constructor; this arrow
          // only runs at agent runtime) so agents can discover — never mutate —
          // the schema.
          dbQuery: (sql, params) => this.db.query(sql, params),
          // code_exec runs through an isolated sandbox when one is wired
          // (AGENT_SANDBOX=docker). Absent any sandbox, local execution stays
          // OFF unless explicitly opted in (trusted/dev only).
          sandbox: this.backends.sandbox,
          allowUnsafeLocalExec: process.env.AGENT_ALLOW_LOCAL_EXEC === 'true',
          // Headless browser for `browser` (AGENT_BROWSER); without one the
          // tool uses its fetch-based read-only fallback.
          browser: this.backends.browser,
          // web_scrape backend (WEB_SCRAPER) and Docling for parse_document.
          scraper: this.backends.scraper,
          documentConverter: this.backends.documentConverter
        },
        // Cross-run memory for agents (recall at start, remember at finish).
        memoryStore: agentMemoryService
      });

    // Validate required environment variables
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL environment variable is required');
    }

    // Initialize database connection pool
    // Uses connection pooling for efficient resource management
    this.db = new Pool({
      connectionString: process.env.DATABASE_URL,
      // TLS on by default (Supabase and similar cloud providers require it).
      // Certificate verification is enforced unless explicitly disabled via
      // DATABASE_SSL_REJECT_UNAUTHORIZED=false; custom CAs via DATABASE_SSL_CA.
      ssl: getDatabaseSsl({ defaultEnabled: true }),
      min: 2, // Minimum pool size
      max: 10, // Maximum pool size
      idleTimeoutMillis: 30000, // Close idle connections after 30s
      connectionTimeoutMillis: 5000 // Timeout for new connections
    });

    // Handle pool errors gracefully
    this.db.on('error', (err) => {
      this.logger.error('Unexpected database pool error:', err.message);
    });

    this.ready = false;
  }

  async initialize() {
    this.logger.info('🔧 Initializing Orchestrator...');

    // Test database connection
    try {
      await this.db.query('SELECT NOW()');
      this.logger.info('✅ Database connected');
    } catch (error) {
      this.logger.error('❌ Database connection failed:', error.message);
      throw error;
    }

    // Test Ollama connection
    try {
      // Use config host or default to localhost
      const host = this.config.ollamaHost || 'http://localhost:11434';
      await axios.get(`${host}/api/tags`);
      this.logger.info('✅ Ollama connected');
    } catch (error) {
      this.logger.warn('⚠️  Ollama not available:', error.message);
    }

    // Remote MCP servers: connect and expose their tools. A server that is down
    // is logged and skipped; it never blocks startup.
    const { mcpManager } = this.backends;
    if (mcpManager && typeof this.toolRegistry.register === 'function') {
      await mcpManager.connectAll();
      const names = mcpManager.registerTools(this.toolRegistry);
      if (names.length) this.logger.info(`✅ MCP tools registered: ${names.length}`);
    }

    this.ready = true;
    this.logger.info('✅ Orchestrator ready');
  }

  isReady() {
    return this.ready;
  }

  // ========================================
  // Project Management
  // ========================================

  async createProject(data) {
    const projectId = `proj-${uuidv4().substring(0, 8)}`;

    const {
      name, requirements, storyPoints, budget, agentAssignments, tenantId = null
    } = data;
    if (agentAssignments) await this.assertAgentsExist(agentAssignments, tenantId);

    // Insert into database
    await this.db.query(
      `INSERT INTO orchestration_projects (project_id, name, description, story_points, budget_daily, budget_monthly, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        projectId,
        name,
        JSON.stringify(requirements),
        storyPoints || 8,
        budget?.daily || this.tokenEconomics?.dailyBudget || 1000,
        budget?.monthly || this.tokenEconomics?.monthlyBudget || 30000,
        'created'
      ]
    );

    // Set project context
    await this.contextBus.setProjectContext(projectId, {
      projectId,
      name,
      requirements,
      storyPoints,
      budget,
      ...(agentAssignments ? { agentAssignments } : {}),
      ...(tenantId ? { tenantId } : {}),
      status: 'created',
      createdAt: new Date().toISOString()
    });

    this.logger.info(`✅ Project created: ${projectId}`);

    return { projectId, name, status: 'created' };
  }

  async getProject(projectId) {
    const result = await this.db.query(
      'SELECT * FROM orchestration_projects WHERE project_id = $1',
      [projectId]
    );

    if (result.rows.length === 0) return null;

    const project = result.rows[0];
    const tasks = await this.getProjectTasks(projectId);
    const context = await this.contextBus.getProjectContext(projectId);

    return {
      ...project,
      description:
        typeof project.description === 'string'
          ? JSON.parse(project.description)
          : project.description,
      tasks,
      context
    };
  }

  async listProjects() {
    const result = await this.db.query(
      'SELECT * FROM orchestration_projects ORDER BY created_at DESC LIMIT 50'
    );

    return result.rows.map((p) => ({
      ...p,
      description:
        typeof p.description === 'string'
          ? JSON.parse(p.description)
          : p.description
    }));
  }

  async getProjectTasks(projectId) {
    const result = await this.db.query(
      'SELECT * FROM orchestration_tasks WHERE project_id = $1 ORDER BY stage, created_at',
      [projectId]
    );

    return result.rows;
  }

  // ========================================
  // Workflow Execution
  // ========================================

  async executeProject(projectId) {
    this.logger.info(`🚀 Starting execution for project: ${projectId}`);

    try {
      // Update project status
      await this.db.query(
        'UPDATE orchestration_projects SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE project_id = $2',
        ['running', projectId]
      );

      // Execute stages sequentially
      const stages = [
        { number: 1, name: 'Authentication', complexity: 'low' },
        { number: 2, name: 'Security Setup', complexity: 'low' },
        {
          number: 3,
          name: 'Research',
          complexity: 'high',
          agents: 3
        },
        { number: 4, name: 'Documentation', complexity: 'medium' },
        {
          number: 7,
          name: 'Development',
          complexity: 'high',
          agents: 6
        },
        {
          number: 8,
          name: 'Testing',
          complexity: 'medium',
          agents: 2
        },
        { number: 9, name: 'Validation', complexity: 'low' },
        { number: 10, name: 'Deployment', complexity: 'medium' }
      ];

      for (const stage of stages) {
        await this.executeStage(projectId, stage);
      }

      // Mark as completed
      await this.db.query(
        'UPDATE orchestration_projects SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE project_id = $2',
        ['completed', projectId]
      );

      this.logger.info(`✅ Project completed: ${projectId}`);

      return { projectId, status: 'completed' };
    } catch (error) {
      this.logger.error(`❌ Project failed: ${projectId}`, error);

      await this.db.query(
        'UPDATE orchestration_projects SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE project_id = $2',
        ['failed', projectId]
      );

      throw error;
    }
  }

  async executeStage(projectId, stageInfo) {
    const {
      number, name, complexity, agents: defaultAgentCount = 1
    } = stageInfo;
    // A project may assign registry agents to a stage ({ "<stage>": ["key", ...] });
    // then one task runs per assigned agent instead of the default count.
    const { agentKeys: assigned, tenantId } = await this._stagePlan(projectId, number);
    const agentCount = assigned.length || defaultAgentCount;

    this.logger.info(`📍 Stage ${number}: ${name} (${agentCount} agents)`);

    // Select appropriate model based on complexity and budget
    // The Orchestrator uses Gemini Pro by default for workflow coordination
    // Falls back to Ollama if Gemini is unavailable or budget is exceeded
    const model = this.tokenEconomics
      ? await this.tokenEconomics.selectModel(complexity, projectId)
      : 'gemini-pro';

    // Create tasks for each agent
    const tasks = [];
    for (let i = 0; i < agentCount; i++) {
      const taskId = `task-${uuidv4().substring(0, 8)}`;
      const agentName = `agent-${number}-${i + 1}`;

      const task = await this.createTask({
        taskId,
        projectId,
        stage: number,
        agentName,
        agentKey: assigned[i] || null,
        model
      });

      tasks.push(task);
    }

    // Run each agent's loop.
    for (const task of tasks) {
      await this.executeTask(task.task_id, projectId, { complexity, stageName: name, tenantId });
    }

    // Detect + resolve conflicts between agents that touched the same files.
    await this.resolveStageConflicts(projectId, number);

    this.logger.info(`✅ Stage ${number} completed`);
  }

  /** Registry agents a project assigned to a stage, plus the project's tenant. */
  async _stagePlan(projectId, stageNumber) {
    try {
      const ctx = await this.contextBus.getProjectContext(projectId);
      const keys = ctx && ctx.agentAssignments && ctx.agentAssignments[String(stageNumber)];
      return {
        agentKeys: Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k) : [],
        tenantId: (ctx && ctx.tenantId) || null
      };
    } catch {
      return { agentKeys: [], tenantId: null };
    }
  }

  async createTask(data) {
    const {
      taskId, projectId, stage, agentName, agentKey = null, model
    } = data;

    await this.db.query(
      `INSERT INTO orchestration_tasks (task_id, project_id, stage, agent_name, status, input_data)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        taskId,
        projectId,
        stage,
        agentName,
        'pending',
        JSON.stringify(agentKey ? { model, agentKey } : { model })
      ]
    );

    // Set agent state in Context Bus
    await this.contextBus.setAgentState(taskId, agentName, {
      status: 'idle',
      model
    });

    return { task_id: taskId, agent_name: agentName, status: 'pending' };
  }

  /**
   * Run a single agent's loop for a task, driven by AgentRunner.
   *
   * @param {string} taskId
   * @param {string} projectId
   * @param {Object} [opts] - { complexity, stageName }
   * @returns {Promise<Object>} AgentRunner result summary.
   */
  async executeTask(taskId, projectId, opts = {}) {
    const startTime = Date.now();

    await this.db.query(
      'UPDATE orchestration_tasks SET status = $1, started_at = CURRENT_TIMESTAMP WHERE task_id = $2',
      ['running', taskId]
    );

    try {
      const taskResult = await this.db.query(
        'SELECT * FROM orchestration_tasks WHERE task_id = $1',
        [taskId]
      );
      const task = taskResult.rows[0];
      const goal = await this.buildTaskGoal(task, projectId, opts.stageName);
      const agentKey = opts.agentKey || this._taskAgentKey(task);
      const definition = agentKey
        ? await this.resolveAgentDefinition(agentKey, opts.tenantId || null)
        : null;

      // Open a durable, streamable run record. Agents in a stage run
      // sequentially, so binding onEvent on the shared runner per task is safe.
      const runId = await runTrackerService.startRun({
        taskId,
        projectId,
        tenantId: opts.tenantId || null,
        agentKey: agentKey || task.agent_name,
        agentName: task.agent_name,
        goal
      });
      this.agentRunner.onEvent = (evt) => runTrackerService.recordEvent(runId, {
        step: evt.step,
        type: evt.type,
        tool: evt.tool || null,
        payload: evt.payload || {},
        projectId
      });

      let result;
      try {
        // Drive the perceive → plan → act → observe loop.
        result = await this.agentRunner.run({
          taskId,
          projectId,
          tenantId: opts.tenantId || null,
          agentKey: agentKey || task.agent_name,
          agentName: definition ? `${task.agent_name} (${definition.name})` : task.agent_name,
          stage: task.stage,
          complexity: opts.complexity,
          goal,
          systemPrompt: definition ? definition.system_prompt : null,
          allowedTools: definition ? definition.tools : null
        });
      } finally {
        this.agentRunner.onEvent = null;
      }

      await runTrackerService.completeRun(runId, {
        status: result.status,
        reason: result.reason,
        steps: result.steps,
        filesWritten: result.filesWritten,
        result: result.result,
        projectId
      });

      // Persist the agent's file footprint so stage-level conflict detection can
      // compare it against sibling agents.
      await this.contextBus.setAgentState(taskId, task.agent_name, {
        status: result.status,
        stage: task.stage,
        filesWritten: result.filesWritten
      });

      const dbStatus = result.status === 'completed' ? 'completed' : 'failed';
      await this.db.query(
        `UPDATE orchestration_tasks SET status = $1, completed_at = CURRENT_TIMESTAMP, output_data = $2
         WHERE task_id = $3`,
        [
          dbStatus,
          JSON.stringify({
            status: result.status,
            reason: result.reason,
            steps: result.steps,
            result: result.result,
            filesWritten: result.filesWritten
          }),
          taskId
        ]
      );

      const duration = Date.now() - startTime;
      this.logger.info(
        `✅ Task ${taskId} ${result.status} in ${duration}ms (${result.steps} steps)`
      );

      return result;
    } catch (error) {
      await this.db.query(
        'UPDATE orchestration_tasks SET status = $1, error_message = $2 WHERE task_id = $3',
        ['failed', error.message, taskId]
      );

      throw error;
    }
  }

  /** The registry agent a task was assigned (stored in input_data by createTask). */
  _taskAgentKey(task) {
    let input = task.input_data;
    if (typeof input === 'string') {
      try {
        input = JSON.parse(input);
      } catch {
        input = null;
      }
    }
    return (input && input.agentKey) || null;
  }

  get agentRegistry() {
    if (!this._agentRegistry) {
      this._agentRegistry = require('../services/agent-registry.service').agentRegistryService;
    }
    return this._agentRegistry;
  }

  /**
   * Reject a project whose stage assignments name unknown agents, so the
   * mistake surfaces at creation instead of mid-run.
   * @param {Object<string, string[]>} agentAssignments
   * @param {string|null} tenantId
   */
  async assertAgentsExist(agentAssignments, tenantId) {
    const keys = [...new Set(Object.values(agentAssignments).flat())];
    const found = await Promise.all(keys.map((key) => this.agentRegistry.getAgent(key, tenantId)));
    const missing = keys.filter((_, i) => !found[i]);
    if (missing.length) {
      const err = new Error(`unknown or inactive agent(s): ${missing.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }
  }

  /**
   * Resolve a registry agent (tenant-scoped first, then global). An explicitly
   * assigned key that does not exist fails the task rather than silently
   * running an unconfigured agent.
   * @returns {Promise<Object>} agent definition row
   */
  async resolveAgentDefinition(agentKey, tenantId) {
    const definition = await this.agentRegistry.getAgent(agentKey, tenantId);
    if (!definition) {
      throw new Error(`agent "${agentKey}" is not registered or not active`);
    }
    return definition;
  }

  /**
   * Compose the agent's goal from the project requirements and the current stage.
   * @returns {Promise<string>}
   */
  async buildTaskGoal(task, projectId, stageName) {
    let requirements = [];
    try {
      const ctx = await this.contextBus.getProjectContext(projectId);
      if (ctx && Array.isArray(ctx.requirements)) requirements = ctx.requirements;
    } catch {
      // Context is best-effort; fall back to a stage-only goal.
    }

    const stageLabel = stageName || `stage ${task.stage}`;
    const reqLine = requirements.length
      ? `\nProject requirements:\n- ${requirements.join('\n- ')}`
      : '';
    return `As agent "${task.agent_name}", carry out the "${stageLabel}" work for `
      + `project ${projectId}.${reqLine}`;
  }

  // ========================================
  // Conflict Detection & Arbitration
  // ========================================

  /**
   * Detect conflicts within a stage: files written by more than one agent.
   *
   * Reads each stage task's file footprint from the Context Bus (populated by
   * executeTask) and groups by path. Any path touched by 2+ agents is a conflict.
   *
   * @param {string} projectId
   * @param {number} stage
   * @returns {Promise<Array<{ file: string, agents: Array<{taskId, agentName}> }>>}
   */
  async checkForConflicts(projectId, stage) {
    const { rows } = await this.db.query(
      'SELECT task_id, agent_name FROM orchestration_tasks WHERE project_id = $1 AND stage = $2',
      [projectId, stage]
    );

    const byFile = new Map();
    for (const row of rows) {
      let state;
      try {
        state = await this.contextBus.getAgentState(row.task_id, row.agent_name);
      } catch {
        state = null;
      }
      const files = state && Array.isArray(state.filesWritten) ? state.filesWritten : [];
      for (const file of files) {
        if (!byFile.has(file)) byFile.set(file, []);
        byFile.get(file).push({ taskId: row.task_id, agentName: row.agent_name });
      }
    }

    const conflicts = [];
    for (const [file, agents] of byFile.entries()) {
      if (agents.length > 1) conflicts.push({ file, agents });
    }
    return conflicts;
  }

  /**
   * Detect and resolve stage conflicts. For each conflicted file the Arbitrator
   * model picks a winning agent; the losing agents' tasks are re-queued (reset to
   * pending) so they can redo their work against the winner's version.
   *
   * @param {string} projectId
   * @param {number} stage
   * @returns {Promise<{ conflicts: number, requeued: string[] }>}
   */
  async resolveStageConflicts(projectId, stage) {
    const conflicts = await this.checkForConflicts(projectId, stage);
    if (conflicts.length === 0) return { conflicts: 0, requeued: [] };

    this.logger.warn(
      `⚠️  ${conflicts.length} conflict(s) detected in stage ${stage}`
    );

    const requeued = new Set();
    for (const conflict of conflicts) {
      const winner = await this.arbitrateConflict(projectId, stage, conflict);
      for (const agent of conflict.agents) {
        if (agent.taskId !== winner) {
          await this.requeueTask(agent.taskId, conflict.file, winner);
          requeued.add(agent.taskId);
        }
      }
    }

    return { conflicts: conflicts.length, requeued: [...requeued] };
  }

  /**
   * Ask the Arbitrator model to pick the winning task for a conflicted file.
   * Falls back to the first agent if the ruling can't be parsed.
   *
   * @returns {Promise<string>} winning taskId
   */
  async arbitrateConflict(projectId, stage, conflict) {
    const candidates = conflict.agents
      .map((a) => `- taskId "${a.taskId}" (agent ${a.agentName})`)
      .join('\n');
    const prompt = `You are the Zekka Arbitrator resolving a file-write conflict.

Project: ${projectId}, stage ${stage}.
File "${conflict.file}" was written by multiple agents:
${candidates}

Choose exactly one task to keep. Reply with a single JSON object:
{"winner": "<taskId>", "reason": "<brief>"}`;

    let winner = null;
    try {
      const response = await this.modelClient.generateArbitratorResponse(prompt, {
        projectId
      });
      const ruling = extractJsonObject(response && response.text ? response.text : '');
      if (ruling) {
        const parsed = JSON.parse(ruling);
        if (typeof parsed.winner === 'string') winner = parsed.winner;
      }
    } catch (err) {
      this.logger.warn(`arbitration failed, defaulting winner: ${err.message}`);
    }

    // Guard: winner must be one of the candidates; otherwise keep the first.
    const valid = conflict.agents.some((a) => a.taskId === winner);
    return valid ? winner : conflict.agents[0].taskId;
  }

  /**
   * Re-queue a losing task: reset it to pending and record why, so a subsequent
   * execution pass redoes the work against the winner's changes.
   */
  async requeueTask(taskId, file, winnerTaskId) {
    await this.db.query(
      `UPDATE orchestration_tasks
       SET status = 'pending', completed_at = NULL, error_message = $2
       WHERE task_id = $1`,
      [taskId, `re-queued: lost conflict on ${file} to ${winnerTaskId}`]
    );
    this.logger.info(`↩️  Re-queued task ${taskId} (lost "${file}" to ${winnerTaskId})`);
  }

  // ========================================
  // Metrics & Monitoring
  // ========================================

  async getMetrics() {
    const totalProjects = await this.db.query(
      'SELECT COUNT(*) as count FROM orchestration_projects'
    );
    const runningTasks = await this.db.query(
      'SELECT COUNT(*) as count FROM orchestration_tasks WHERE status = \'running\''
    );
    const completedTasks = await this.db.query(
      'SELECT COUNT(*) as count FROM orchestration_tasks WHERE status = \'completed\''
    );

    const budgetStatus = this.tokenEconomics
      ? await this.tokenEconomics.getBudgetStatus()
      : {};
    const contextMetrics = await this.contextBus.getMetrics();

    return {
      projects: {
        total: parseInt(totalProjects.rows[0].count, 10)
      },
      tasks: {
        running: parseInt(runningTasks.rows[0].count, 10),
        completed: parseInt(completedTasks.rows[0].count, 10)
      },
      budget: budgetStatus,
      context: contextMetrics
    };
  }

  // ========================================
  // Shutdown
  // ========================================

  async shutdown() {
    this.logger.info('🛑 Shutting down orchestrator...');

    // Close model client connections
    if (this.modelClient) {
      await this.modelClient.close();
    }

    // Release tool backends (shared browser, MCP sessions).
    await this.backends.close();

    await this.db.end();
    this.ready = false;
  }
}

module.exports = ZekkaOrchestrator;
