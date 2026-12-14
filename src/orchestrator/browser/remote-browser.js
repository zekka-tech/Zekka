/**
 * RemoteBrowser - `browser` tool backend served by the agent-tools sidecar.
 *
 *   read | links | click  → POST /v1/page   (Scrapling stealth Chromium, one navigation)
 *   task                  → POST /v1/browse (browser-use: goal-driven, multi-step)
 *
 * Browsers run in the sidecar container, never in the API process, so a
 * compromised page or model-written browser-use code cannot reach Zekka's
 * database, secrets or internal network (see services/agent-tools/README.md).
 *
 * @module orchestrator/browser/remote-browser
 */

const DEFAULT_TASK_STEPS = 15;
const DEFAULT_TASK_TIMEOUT_S = 180;

class RemoteBrowser {
  /**
   * @param {Object} options
   * @param {import('../integrations/agent-tools-client').AgentToolsClient} options.client
   * @param {number} [options.taskMaxSteps=15]
   * @param {number} [options.taskTimeoutS=180]
   */
  constructor(options = {}) {
    if (!options.client) throw new Error('RemoteBrowser requires an agent-tools client');
    this.client = options.client;
    this.taskMaxSteps = options.taskMaxSteps || DEFAULT_TASK_STEPS;
    this.taskTimeoutS = options.taskTimeoutS || DEFAULT_TASK_TIMEOUT_S;
    this.actions = ['read', 'links', 'click', 'task'];
  }

  async run({
    action, url, selector, timeoutMs, task, maxSteps, allowedDomains
  } = {}) {
    if (action === 'task') {
      if (!task) throw new Error('task is required for the task action');
      const out = await this.client.browse({
        task,
        start_url: url || undefined,
        allowed_domains: Array.isArray(allowedDomains) && allowedDomains.length
          ? allowedDomains
          : undefined,
        max_steps: Math.min(maxSteps || this.taskMaxSteps, this.taskMaxSteps),
        timeout_s: this.taskTimeoutS
      });
      return {
        engine: out.engine,
        status: out.status,
        success: out.success,
        result: out.result,
        truncated: out.truncated,
        steps: out.steps,
        durationS: out.duration_s,
        costUsd: out.cost_usd,
        error: out.error
      };
    }

    if (!url) throw new Error(`url is required for the ${action} action`);
    const out = await this.client.page({
      action,
      url,
      selector: selector || undefined,
      timeout_ms: timeoutMs
    });
    return {
      url: out.url,
      ...(out.text !== undefined ? { text: out.text, truncated: out.truncated } : {}),
      ...(out.links ? { links: out.links } : {}),
      ...(out.clicked ? { clicked: out.clicked } : {})
    };
  }

  /** Nothing to release locally; sessions live in the sidecar. */
  async close() {}
}

module.exports = { RemoteBrowser };
