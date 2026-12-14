// dotenv must load before any module that reads process.env at require time,
// so this stays a bare require ahead of the import declarations below.
require('dotenv').config({ quiet: true });

// ── Sentry / OpenTelemetry (optional) ─────────────────────────────────────────
// Must be initialised before any other require so instrumentation patches work.
if (process.env['SENTRY_DSN']) {
  try {
    // Optional peer: only loaded when SENTRY_DSN is set; absence is handled below
    const Sentry = require('@sentry/node');
    Sentry.init({
      dsn: process.env['SENTRY_DSN'],
      environment: process.env['NODE_ENV'] || 'production',
      tracesSampleRate: parseFloat(
        process.env['SENTRY_TRACES_SAMPLE_RATE'] || '0.1'
      ),
      // Attach request context to every event
      integrations: [
        new Sentry.Integrations.Http({ tracing: true }),
        new Sentry.Integrations.Express({ app: undefined }) // wired below
      ]
    });
    // Expose on global so route error handlers can call Sentry.captureException
    global.Sentry = Sentry;
  } catch (sentryErr) {
    // @sentry/node not installed — continue without error reporting
    console.warn(
      '[Sentry] Package not installed, skipping init:',
      (sentryErr as Error).message
    );
  }
}
// ─────────────────────────────────────────────────────────────────────────────

import crypto = require('crypto');
import fs = require('fs');
import http = require('http');
import path = require('path');
import express = require('express');
import compression = require('compression');
import cors = require('cors');
import session = require('express-session');
import { RedisStore } from 'connect-redis';
import helmet from 'helmet';
import morgan = require('morgan');
import { createLogger, format, transports } from 'winston';
import swaggerUi = require('swagger-ui-express');
import swaggerSpec = require('./swagger');
import redisClient = require('./config/redis');
import config = require('./config');

import {
  healthCheck as databaseHealthCheck,
  getDetailedPoolStats
} from './config/database';
import { healthCheck as redisHealthCheck, closeRedis } from './config/redis';
import { initVault, shutdownVault } from './config/vault';

import ContextBus = require('./shared/context-bus');
import TokenEconomics = require('./shared/token-economics');
import ZekkaOrchestrator = require('./orchestrator/orchestrator');

// Middleware
import { apiLimiter, createProjectLimiter } from './middleware/rateLimit';
import { optionalAuth } from './middleware/auth';
import { optionalTenantContext } from './middleware/tenant-context';
import {
  metricsMiddleware,
  getMetrics,
  trackProject
} from './middleware/metrics';

import websocket = require('./middleware/websocket');
import { csrfTokenGenerator, csrfTokenValidator } from './middleware/csrf';
import { createCsrfRouteGuard } from './middleware/csrf-route-guard';
import { idempotency } from './middleware/idempotency';
import projectSchemas = require('./schemas/projects.schema');

// API Routes
import projectsRoutes = require('./routes/projects.routes');
import conversationsRoutes = require('./routes/conversations.routes');
import analyticsRoutes = require('./routes/analytics.routes');
import agentsRoutes = require('./routes/agents.routes');
import sourcesRoutes = require('./routes/sources.routes');
import preferencesRoutes = require('./routes/preferences.routes');
import authRoutes = require('./routes/auth.routes');
import usersRoutes = require('./routes/users.routes');
import tenantsRoutes = require('./routes/tenants.routes');
import billingRoutes = require('./routes/billing.routes');
import { stripeWebhookHandler } from './routes/billing.webhook';
import agentRegistryRoutes = require('./routes/agent-registry.routes');
import { agentRegistryService } from './services/agent-registry.service';
import { startMeteredUsageReporter } from './services/billing.service';
import runsRoutes = require('./routes/runs.routes');

// Logger setup
const logger = createLogger({
  level: process.env['LOG_LEVEL'] || 'info',
  format: format.combine(format.timestamp(), format.json()),
  transports: [
    new transports.File({ filename: 'logs/error.log', level: 'error' }),
    new transports.File({ filename: 'logs/combined.log' }),
    new transports.Console({
      format: format.combine(format.colorize(), format.simple())
    })
  ]
});

// Initialize app and HTTP server
const app = express();
const server = http.createServer(app);
const PORT = parseInt(process.env['PORT'] || '', 10) || 3000;
const sessionSecret = process.env['SESSION_SECRET'];

if (!sessionSecret) {
  throw new Error('SESSION_SECRET is required for CSRF session protection');
}

const sessionStore = new RedisStore({
  client: redisClient,
  prefix: 'zekka:session:'
});

// Middleware
app.set('trust proxy', 1);

// ── Response compression (H14) ────────────────────────────────────────────────
// Compress all JSON/text responses. Must come before static-file middleware.
app.use(compression());

// ── Active-request counter for graceful drain (H7) ───────────────────────────
// Use a single flag per response to prevent double-decrement when both the
// 'finish' and 'close' events fire for the same response (e.g. on abrupt close).
let activeRequests = 0;
app.use((_req, res, next) => {
  activeRequests++;
  let counted = true;
  const decrement = () => {
    if (counted) {
      counted = false;
      activeRequests--;
    }
  };
  res.on('finish', decrement);
  res.on('close', decrement);
  next();
});

// ── Request ID middleware (H1) ─────────────────────────────────────────────────
// Generate a unique ID for every request, propagate as X-Request-ID, and
// attach to res.locals so downstream middleware / error handlers can log it.
app.use((req, res, next) => {
  const headerId = req.headers['x-request-id'];
  const id = (Array.isArray(headerId) ? headerId[0] : headerId) || crypto.randomUUID();
  req.requestId = id;
  res.setHeader('X-Request-ID', id);
  next();
});

// ── W3C Trace Context propagation (M16) ──────────────────────────────────────
// Accept and forward traceparent / tracestate headers for distributed tracing.
// If no traceparent is supplied, generate a minimal W3C-compatible one.
app.use((req, res, next) => {
  const traceparentHeader = req.headers['traceparent'];
  const tracestateHeader = req.headers['tracestate'];
  const traceparent = (Array.isArray(traceparentHeader) ? traceparentHeader[0] : traceparentHeader)
    || `00-${crypto.randomUUID().replace(/-/g, '')}-${req.requestId.replace(/-/g, '').slice(0, 16)}-01`;
  const tracestate = (Array.isArray(tracestateHeader) ? tracestateHeader[0] : tracestateHeader) || '';
  req.traceparent = traceparent;
  req.tracestate = tracestate;
  // Echo downstream so callers can correlate
  res.setHeader('traceparent', traceparent);
  if (tracestate) res.setHeader('tracestate', tracestate);
  next();
});

// ── Per-request child logger (C6) ─────────────────────────────────────────────
// Attach a child logger with requestId / traceId so all service log calls
// automatically include the request context without manual prop-drilling.
app.use((req, _res, next) => {
  req.logger = logger.child({
    requestId: req.requestId,
    traceId: (req.traceparent || '').split('-')[1] || req.requestId
  });
  next();
});

// Sentry request handler must come before any other middleware
if (global.Sentry) {
  app.use(global.Sentry.Handlers.requestHandler());
  app.use(global.Sentry.Handlers.tracingHandler());
}

app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }

      if (config.cors.origins.includes(origin)) {
        return callback(null, true);
      }

      return callback(new Error('Origin not allowed by CORS'));
    },
    credentials: true
  })
);
app.use(
  session({
    store: sessionStore,
    name: 'zekka.sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    proxy: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env['NODE_ENV'] === 'production',
      maxAge: parseInt(process.env['SESSION_TIMEOUT'] || '', 10) || 60 * 60 * 1000,
      path: '/api'
    }
  })
);
// Stripe webhook must receive the raw body for signature verification, so it
// is mounted before the JSON parser. It sits outside /api so CSRF does not apply.
app.post(
  '/webhooks/stripe',
  express.raw({ type: 'application/json' }),
  stripeWebhookHandler
);

app.use(express.json({ limit: config.limits.json }));
app.use(express.urlencoded({ extended: true, limit: config.limits.urlEncoded }));
app.use(
  morgan('combined', { stream: { write: (msg: string) => logger.info(msg.trim()) } })
);
app.use(metricsMiddleware);

// CSRF Protection
app.use('/api', csrfTokenGenerator); // Generate CSRF tokens for API requests
app.use('/api', createCsrfRouteGuard(csrfTokenValidator));

// Initialize core services
let contextBus: ContextBus | undefined;
let tokenEconomics: TokenEconomics | undefined;
let orchestrator: InstanceType<typeof ZekkaOrchestrator> | undefined;
let vault: unknown;
let isShuttingDown = false;

async function initializeServices(): Promise<void> {
  try {
    logger.info('🚀 Initializing Zekka Framework services...');

    // Initialize WebSocket
    websocket.initializeWebSocket(server, logger);

    // Initialize Vault (if enabled)
    try {
      vault = await initVault(logger);
      if (vault) {
        logger.info('✅ Vault service ready');
      }
    } catch (vaultError) {
      if (
        process.env['NODE_ENV'] === 'production'
        && process.env['VAULT_ENABLED'] === 'true'
      ) {
        throw vaultError;
      }

      logger.warn(
        '⚠️  Vault initialization failed, using environment variables:',
        (vaultError as Error).message
      );
    }

    // Initialize Context Bus (Redis) with password authentication
    contextBus = new ContextBus({
      host: process.env['REDIS_HOST'] || 'localhost',
      port: parseInt(process.env['REDIS_PORT'] || '', 10) || 6379,
      password: process.env['REDIS_PASSWORD'] || ''
    });
    await contextBus.connect();
    logger.info('✅ Context Bus connected');

    // Initialize Token Economics
    tokenEconomics = new TokenEconomics({
      dailyBudget: parseFloat(process.env['DAILY_BUDGET'] || '') || 50,
      monthlyBudget: parseFloat(process.env['MONTHLY_BUDGET'] || '') || 1000,
      contextBus
    });
    logger.info('✅ Token Economics initialized');

    // Initialize Orchestrator
    orchestrator = new ZekkaOrchestrator({
      contextBus,
      tokenEconomics,
      logger,
      config: {
        githubToken: process.env['GITHUB_TOKEN'],
        anthropicKey: process.env['ANTHROPIC_API_KEY'],
        openaiKey: process.env['OPENAI_API_KEY'],
        ollamaHost: process.env['OLLAMA_HOST'] || 'http://localhost:11434',
        maxConcurrentAgents:
          parseInt(process.env['MAX_CONCURRENT_AGENTS'] || '', 10) || 10,
        defaultModel: process.env['DEFAULT_MODEL'] || 'ollama'
      }
    });
    await orchestrator.initialize();
    logger.info('✅ Orchestrator initialized');

    // Seed built-in agents into the pluggable registry (idempotent). Failure
    // here must not block boot — the registry is additive to the orchestrator.
    try {
      await agentRegistryService.seedBuiltins();
    } catch (seedError) {
      logger.warn(
        `agent-registry: built-in seed skipped: ${(seedError as Error).message}`
      );
    }

    // Start the Stripe metered-usage reporter (no-op unless billing + a meter
    // event name are configured).
    startMeteredUsageReporter();

    logger.info('🎉 All services initialized successfully!');
  } catch (error) {
    logger.error('❌ Failed to initialize services:', error);
    process.exit(1);
  }
}

// Swagger API Documentation
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.get('/api/docs.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(swaggerSpec);
});

app.get('/api/csrf-token', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ csrfToken: res.locals['csrfToken'] });
});

// Prometheus Metrics
app.get('/metrics', async (_req, res) => {
  try {
    const metrics = await getMetrics();
    res.set('Content-Type', 'text/plain');
    res.send(metrics);
  } catch (error) {
    logger.error('Error fetching Prometheus metrics:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

type ServiceCheck = boolean | { healthy: boolean; [key: string]: unknown };
type HealthChecks = Record<string, ServiceCheck>;

function buildHealthPayload(checks: HealthChecks) {
  // Each value is either a boolean or an object with a `healthy` boolean property
  const allHealthy = Object.values(checks).every(
    (service) => service === true
      || (typeof service === 'object'
        && service !== null
        && service.healthy === true)
  );

  return {
    status: allHealthy ? 'healthy' : 'unhealthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    services: checks
  };
}

async function respondWithHealth(
  res: express.Response,
  checksPromise: Promise<HealthChecks>
): Promise<express.Response> {
  if (isShuttingDown) {
    return res.status(503).json({
      status: 'shutting_down',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      services: {
        shutdown: false
      }
    });
  }

  const checks = await checksPromise;
  const health = buildHealthPayload(checks);
  return res.status(health.status === 'healthy' ? 200 : 503).json(health);
}

// Health check endpoint
/**
 * @swagger
 * /health:
 *   get:
 *     summary: System health check
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: System is healthy
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HealthStatus'
 *       503:
 *         description: System is unhealthy
 */
app.get('/livez', (_req, res) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

app.get('/readyz', async (_req, res) => {
  await respondWithHealth(
    res,
    Promise.all([databaseHealthCheck(), redisHealthCheck()]).then(
      ([database, redis]) => {
        // Pool exhaustion check (H6): fail readiness if ≥80% of connections are waiting
        const poolStats = getDetailedPoolStats();
        const poolHealthy = poolStats.waiting < poolStats.max * 0.8;

        return {
          database,
          redis,
          pool: {
            healthy: poolHealthy,
            total: poolStats.total,
            idle: poolStats.idle,
            waiting: poolStats.waiting,
            max: poolStats.max
          },
          contextBus: contextBus?.isConnected() || false,
          orchestrator: orchestrator?.isReady() || false
        };
      }
    )
  );
});

app.get('/health', async (_req, res) => {
  await respondWithHealth(
    res,
    Promise.resolve({
      contextBus: contextBus?.isConnected() || false,
      orchestrator: orchestrator?.isReady() || false
    })
  );
});

app.get('/api/health', async (_req, res) => {
  await respondWithHealth(
    res,
    Promise.resolve({
      contextBus: contextBus?.isConnected() || false,
      orchestrator: orchestrator?.isReady() || false
    })
  );
});

// API Routes

app.use('/api/auth', authRoutes);
app.use('/api/v1/auth', authRoutes);
app.use('/api/users', usersRoutes);

// Create new project
/**
 * @swagger
 * /api/projects:
 *   post:
 *     summary: Create new project
 *     tags: [Projects]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - requirements
 *             properties:
 *               name:
 *                 type: string
 *               requirements:
 *                 type: array
 *                 items:
 *                   type: string
 *               storyPoints:
 *                 type: integer
 *               budget:
 *                 type: object
 *     responses:
 *       201:
 *         description: Project created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Project'
 */
app.post(
  '/api/projects',
  apiLimiter,
  createProjectLimiter,
  optionalAuth,
  optionalTenantContext as express.RequestHandler,
  idempotency() as express.RequestHandler,
  async (req: express.Request, res: express.Response) => {
    try {
      const {
        name, requirements, storyPoints, budget, agentAssignments
      } = req.body;

      if (!name || !requirements || !Array.isArray(requirements)) {
        return res.status(400).json({
          error: 'Missing required fields: name, requirements (array)'
        });
      }
      if (agentAssignments !== undefined) {
        const { error: assignmentError } = projectSchemas.agentAssignments.validate(agentAssignments);
        if (assignmentError) {
          return res.status(400).json({ error: `agentAssignments: ${assignmentError.message}` });
        }
      }

      if (!orchestrator) {
        return res.status(503).json({ error: 'Service is still initializing' });
      }

      const project = await orchestrator.createProject({
        name,
        requirements,
        storyPoints: storyPoints || 8,
        budget: budget || {
          daily: parseFloat(process.env['DAILY_BUDGET'] || '') || 50,
          monthly: parseFloat(process.env['MONTHLY_BUDGET'] || '') || 1000
        },
        agentAssignments,
        tenantId: req.tenant?.id ?? null,
        userId: req.user?.userId
      });

      trackProject('started', 'pending');
      websocket.broadcastProjectUpdate(project.projectId, {
        status: 'created',
        name: project.name
      });

      logger.info(`📋 Project created: ${project.projectId}`);
      return res.status(201).json(project);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status && status >= 400 && status < 500) {
        return res.status(status).json({ error: (error as Error).message });
      }
      logger.error('Error creating project:', error);
      return res.status(500).json({ error: (error as Error).message });
    }
  }
);

// Execute project workflow
/**
 * @swagger
 * /api/projects/{projectId}/execute:
 *   post:
 *     summary: Execute project workflow
 *     tags: [Projects]
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Execution started
 */
app.post(
  '/api/projects/:projectId/execute',
  apiLimiter,
  optionalAuth,
  async (req: express.Request, res: express.Response) => {
    try {
      const { projectId } = req.params;

      logger.info(`🚀 Starting execution for project: ${projectId}`);

      if (!orchestrator) {
        res.status(503).json({ error: 'Service is still initializing' });
        return;
      }

      // Start execution asynchronously
      orchestrator
        .executeProject(projectId)
        .then((result: unknown) => {
          logger.info(`✅ Project completed: ${projectId}`, result);
        })
        .catch((error: Error) => {
          logger.error(`❌ Project failed: ${projectId}`, error);
        });

      res.json({
        message: 'Execution started',
        projectId,
        status: 'running'
      });
    } catch (error) {
      logger.error('Error starting execution:', error);
      res.status(500).json({ error: (error as Error).message });
    }
  }
);

// Get project status
/**
 * @swagger
 * /api/projects/{projectId}:
 *   get:
 *     summary: Get project status
 *     tags: [Projects]
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Project details
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Project'
 */
app.get(
  '/api/projects/:projectId',
  apiLimiter,
  optionalAuth,
  async (req: express.Request, res: express.Response) => {
    try {
      const { projectId } = req.params;

      if (!orchestrator) {
        return res.status(503).json({ error: 'Service is still initializing' });
      }

      const project = await orchestrator.getProject(projectId);

      if (!project) {
        return res.status(404).json({ error: 'Project not found' });
      }

      return res.json(project);
    } catch (error) {
      logger.error('Error fetching project:', error);
      return res.status(500).json({ error: (error as Error).message });
    }
  }
);

// List all projects
/**
 * @swagger
 * /api/projects:
 *   get:
 *     summary: List all projects
 *     tags: [Projects]
 *     responses:
 *       200:
 *         description: List of projects
 */
app.get('/api/projects', apiLimiter, optionalAuth, async (_req, res) => {
  try {
    if (!orchestrator) {
      res.status(503).json({ error: 'Service is still initializing' });
      return;
    }
    const projects = await orchestrator.listProjects();
    res.json(projects);
  } catch (error) {
    logger.error('Error listing projects:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Get cost summary
/**
 * @swagger
 * /api/costs:
 *   get:
 *     summary: Get cost summary
 *     tags: [Costs]
 *     parameters:
 *       - in: query
 *         name: projectId
 *         schema:
 *           type: string
 *       - in: query
 *         name: period
 *         schema:
 *           type: string
 *           enum: [daily, weekly, monthly]
 *     responses:
 *       200:
 *         description: Cost summary
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/CostSummary'
 */
app.get('/api/costs', apiLimiter, optionalAuth, async (req, res) => {
  try {
    const projectIdParam = req.query['projectId'];
    const periodParam = req.query['period'];
    const projectId = typeof projectIdParam === 'string' ? projectIdParam : null;
    const period = typeof periodParam === 'string' ? periodParam : undefined;

    if (!tokenEconomics) {
      res.status(503).json({ error: 'Service is still initializing' });
      return;
    }

    const costs = await tokenEconomics.getCostSummary(projectId, period);
    res.json(costs);
  } catch (error) {
    logger.error('Error fetching costs:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Get system metrics
/**
 * @swagger
 * /api/metrics:
 *   get:
 *     summary: Get system metrics
 *     tags: [Metrics]
 *     responses:
 *       200:
 *         description: System metrics
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Metrics'
 */
app.get('/api/metrics', apiLimiter, optionalAuth, async (_req, res) => {
  try {
    if (!orchestrator) {
      res.status(503).json({ error: 'Service is still initializing' });
      return;
    }
    const metrics = await orchestrator.getMetrics();
    res.json(metrics);
  } catch (error) {
    logger.error('Error fetching metrics:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Register API v1 routes (Team 3 - Core Services)
app.use('/api/v1/projects', projectsRoutes);
app.use('/api/v1/conversations', conversationsRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/agents', agentsRoutes);
app.use('/api/v1/sources', sourcesRoutes);
app.use('/api/v1/preferences', preferencesRoutes);
app.use('/api/v1/tenants', tenantsRoutes);
app.use('/api/v1/billing', billingRoutes);
app.use('/api/v1/agent-registry', agentRegistryRoutes);
app.use('/api/v1/runs', runsRoutes);

const frontendBuildDir = path.join(__dirname, '../frontend/dist');
const legacyPublicDir = path.join(__dirname, '../public');
const primaryWebDir = fs.existsSync(path.join(frontendBuildDir, 'index.html'))
  ? frontendBuildDir
  : legacyPublicDir;

app.use(express.static(primaryWebDir));

app.get('/', (_req, res) => {
  res.sendFile(path.join(primaryWebDir, 'index.html'));
});

app.get(/^\/(?!api|metrics).*/, (_req, res, next) => {
  const indexFile = path.join(primaryWebDir, 'index.html');
  if (!fs.existsSync(indexFile)) {
    return next();
  }

  return res.sendFile(indexFile);
});

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Sentry error handler must come before the generic error handler
if (global.Sentry) {
  app.use(global.Sentry.Handlers.errorHandler());
}

// Error handler
app.use((
  err: Error,
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction
) => {
  logger.error('Unhandled error:', err);
  res.status(500).json({
    error: 'Internal server error',
    message: process.env['NODE_ENV'] === 'development' ? err.message : undefined
  });
});

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;
  logger.info(`${signal} received, shutting down gracefully...`);

  const timeoutMs = parseInt(process.env['SHUTDOWN_TIMEOUT_MS'] || '10000', 10);
  const forceExit = setTimeout(() => {
    logger.error(`Graceful shutdown timed out after ${timeoutMs}ms`);
    process.exit(1);
  }, timeoutMs);

  try {
    // Stop accepting new connections
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });

    // H7: Drain in-flight requests before proceeding
    if (activeRequests > 0) {
      logger.info(
        `Waiting for ${activeRequests} in-flight request(s) to finish...`
      );
      await new Promise<void>((resolve) => {
        const drainCheck = setInterval(() => {
          if (activeRequests <= 0) {
            clearInterval(drainCheck);
            resolve();
          }
        }, 100);
      });
    }

    if (vault) {
      await shutdownVault();
    }
    if (contextBus) await contextBus.disconnect();
    if (orchestrator) await orchestrator.shutdown();
    await closeRedis();

    clearTimeout(forceExit);
    process.exit(0);
  } catch (error) {
    clearTimeout(forceExit);
    logger.error('Graceful shutdown failed:', error);
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  shutdown('SIGINT');
});

// ── Process-level error handlers (C1) ─────────────────────────────────────────
// Node 15+ turns unhandledRejection into a fatal exit but without useful
// context. Capture and log before that happens.
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled promise rejection', {
    promise: String(promise),
    reason:
      reason instanceof Error
        ? { message: reason.message, stack: reason.stack }
        : reason
  });
  if (global.Sentry) global.Sentry.captureException(reason);
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception — process will exit', {
    message: error.message,
    stack: error.stack
  });
  if (global.Sentry) global.Sentry.captureException(error);
  process.exit(1);
});

// Start server
async function start(): Promise<void> {
  await initializeServices();

  server.listen(PORT, '0.0.0.0', () => {
    logger.info(`🌐 Zekka Framework listening on http://0.0.0.0:${PORT}`);
    logger.info(`📊 Health check: http://localhost:${PORT}/health`);
    logger.info(
      `📊 Compatibility health check: http://localhost:${PORT}/api/health`
    );
    logger.info(`📚 API docs: http://localhost:${PORT}/api/docs`);
    logger.info(`📚 Compatibility API docs: http://localhost:${PORT}/api-docs`);
    logger.info(`📈 Prometheus metrics: http://localhost:${PORT}/metrics`);
    logger.info(`🔌 WebSocket endpoint: ws://localhost:${PORT}/ws`);
  });
}

start().catch((error) => {
  logger.error('Failed to start server:', error);
  process.exit(1);
});
