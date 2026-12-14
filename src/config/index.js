/**
 * Configuration Management
 * Centralized configuration with validation
 *
 * SECURITY FIX: Phase 1 - Environment variable validation
 */

const joi = require('joi');
require('dotenv').config({ quiet: true });
const logger = require('../utils/logger');
const { parseMcpServers } = require('../orchestrator/integrations/mcp-client-manager');
const { parseActivepiecesFlows } = require('../orchestrator/integrations/activepieces-flows');

function parseAllowedOrigins(value) {
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function validateProductionOrigins(origins, nodeEnv) {
  if (nodeEnv !== 'production') {
    return origins;
  }

  if (origins.length === 0) {
    throw new Error('ALLOWED_ORIGINS must be defined in production');
  }

  const invalidOrigins = origins.filter((origin) => !origin.startsWith('https://'));
  if (invalidOrigins.length > 0) {
    throw new Error(
      `ALLOWED_ORIGINS must use HTTPS in production. Invalid origins: ${invalidOrigins.join(', ')}`
    );
  }

  return origins;
}

// Define validation schema
const envSchema = joi
  .object({
    // Environment
    NODE_ENV: joi
      .string()
      .valid('development', 'production', 'test')
      .default('development'),

    PORT: joi.number().default(3000),

    // Database (REQUIRED)
    DATABASE_URL: joi
      .string()
      .required()
      .description('PostgreSQL connection string'),

    DATABASE_POOL_MIN: joi.number().default(2),

    DATABASE_POOL_MAX: joi.number().default(20),

    // Redis (REQUIRED)
    REDIS_HOST: joi.string().default('localhost'),

    REDIS_PORT: joi.number().default(6379),

    REDIS_PASSWORD: joi.string().allow('').default(''),

    // JWT (REQUIRED - NO DEFAULT)
    JWT_SECRET: joi
      .string()
      .min(32)
      .required()
      .description('JWT secret key (minimum 32 characters)'),

    JWT_EXPIRATION: joi.string().default('24h'),

    // Encryption (REQUIRED - NO DEFAULT)
    ENCRYPTION_KEY: joi
      .string()
      .length(64)
      .required()
      .description('Encryption key (64 hex characters = 32 bytes)'),

    // Session (REQUIRED - NO DEFAULT)
    SESSION_SECRET: joi
      .string()
      .min(32)
      .required()
      .description('Session secret key (minimum 32 characters)'),

    // Password Requirements
    PASSWORD_MIN_LENGTH: joi.number().min(12).default(12),

    PASSWORD_REQUIRE_UPPERCASE: joi.boolean().default(true),

    PASSWORD_REQUIRE_NUMBERS: joi.boolean().default(true),

    PASSWORD_REQUIRE_SPECIAL: joi.boolean().default(true),

    // Rate Limiting
    RATE_LIMIT_WINDOW_MS: joi.number().default(900000), // 15 minutes

    RATE_LIMIT_MAX_REQUESTS: joi.number().default(100),

    AUTH_RATE_LIMIT_MAX: joi.number().default(5),

    PROJECT_RATE_LIMIT_MAX: joi.number().default(10),

    // Request Size Limits
    MAX_JSON_SIZE: joi.string().default('1mb'),

    MAX_URL_ENCODED_SIZE: joi.string().default('1mb'),

    // Logging
    LOG_LEVEL: joi
      .string()
      .valid('error', 'warn', 'info', 'debug')
      .default('info'),

    // External APIs (Optional)
    GITHUB_TOKEN: joi.string().allow('').default(''),

    ANTHROPIC_API_KEY: joi.string().allow('').default(''),

    OPENAI_API_KEY: joi.string().allow('').default(''),

    // CORS
    ALLOWED_ORIGINS: joi.string().default('http://localhost:3000'),

    // Security
    TRUST_PROXY: joi.boolean().default(false),

    // MFA
    MFA_ENABLED: joi.boolean().default(true),

    // Session
    SESSION_TIMEOUT: joi.number().default(3600000), // 1 hour

    // Postgres Password (if not in DATABASE_URL)
    POSTGRES_PASSWORD: joi.string().allow('').default(''),

    // Monitoring
    SENTRY_DSN: joi.string().allow('').default(''),

    // Budget
    DAILY_BUDGET: joi.number().default(50),

    MONTHLY_BUDGET: joi.number().default(1000),

    // Billing (Stripe) — keys are required only when billing is enabled, so
    // single-tenant / self-host deployments boot fine without them.
    BILLING_ENABLED: joi.boolean().truthy('true').falsy('false').default(false),

    STRIPE_SECRET_KEY: joi.string().allow('').default('')
      .when('BILLING_ENABLED', {
        is: true,
        then: joi.string().required().messages({
          'any.required': 'STRIPE_SECRET_KEY is required when BILLING_ENABLED=true'
        })
      }),

    STRIPE_WEBHOOK_SECRET: joi.string().allow('').default('')
      .when('BILLING_ENABLED', {
        is: true,
        then: joi.string().required().messages({
          'any.required': 'STRIPE_WEBHOOK_SECRET is required when BILLING_ENABLED=true'
        })
      }),

    // JSON object mapping internal plan keys → Stripe Price IDs, e.g.
    // {"pro":"price_123","business":"price_456"}. Validated as parseable JSON.
    STRIPE_PRICE_MAP: joi.string().allow('').default('')
      .custom((value, helpers) => {
        if (!value) return value;
        try {
          const parsed = JSON.parse(value);
          if (typeof parsed !== 'object' || Array.isArray(parsed) || parsed === null) {
            return helpers.error('any.invalid');
          }
          return value;
        } catch {
          return helpers.error('any.invalid');
        }
      })
      .messages({ 'any.invalid': 'STRIPE_PRICE_MAP must be a JSON object of plan→priceId' }),

    STRIPE_METERED_USAGE_PRICE_ID: joi.string().allow('').default(''),

    STRIPE_METER_EVENT_NAME: joi.string().allow('').default(''),

    STRIPE_USAGE_REPORT_INTERVAL_MS: joi.number().allow('').default(3600000),

    BILLING_PORTAL_RETURN_URL: joi.string().allow('').default(''),

    BILLING_CHECKOUT_SUCCESS_URL: joi.string().allow('').default(''),

    BILLING_CHECKOUT_CANCEL_URL: joi.string().allow('').default(''),

    APP_URL: joi.string().allow('').default(''),

    // TwinGate & Wazuh
    TWINGATE_API_URL: joi.string().allow('').default(''),

    TWINGATE_API_KEY: joi.string().allow('').default(''),

    WAZUH_API_URL: joi.string().allow('').default(''),

    WAZUH_USERNAME: joi.string().allow('').default(''),

    WAZUH_PASSWORD: joi.string().allow('').default(''),

    // Ollama
    OLLAMA_HOST: joi.string().default('http://localhost:11434'),

    OLLAMA_MODEL: joi.string().default('llama3.1:8b'),

    DEFAULT_MODEL: joi.string().default('ollama'),

    MAX_CONCURRENT_AGENTS: joi.number().default(10),

    // Agent tool integrations (selected in src/orchestrator/backends.js)
    AGENT_SANDBOX: joi.string().valid('', 'docker').default(''),

    AGENT_BROWSER: joi.string().lowercase()
      .valid('', 'none', 'playwright', 'agent-tools', 'browser-use').default(''),

    AGENT_TOOLS_URL: joi.string().uri({ scheme: ['http', 'https'] }).allow('').default('')
      .when('AGENT_BROWSER', {
        is: joi.valid('agent-tools', 'browser-use'),
        then: joi.required().disallow(''),
        otherwise: joi.optional()
      })
      .messages({ 'any.invalid': 'AGENT_TOOLS_URL is required when AGENT_BROWSER=agent-tools' }),

    AGENT_TOOLS_TOKEN: joi.string().allow('').default(''),

    AGENT_TOOLS_TIMEOUT_MS: joi.number().integer().min(1000).allow('').default(60000),

    WEB_SCRAPER: joi.string().lowercase()
      .valid('auto', 'scrapling', 'firecrawl', 'none').default('auto'),

    FIRECRAWL_API_KEY: joi.string().allow('').default('')
      .when('WEB_SCRAPER', {
        is: 'firecrawl',
        then: joi.required().disallow(''),
        otherwise: joi.optional()
      }),

    FIRECRAWL_API_URL: joi.string().uri({ scheme: ['http', 'https'] }).allow('').default(''),

    DOCLING_SERVE_URL: joi.string().uri({ scheme: ['http', 'https'] }).allow('').default(''),

    DOCLING_API_KEY: joi.string().allow('').default(''),

    DOCLING_TIMEOUT_MS: joi.number().integer().min(1000).allow('').default(120000),

    SOURCE_UPLOAD_MAX_BYTES: joi.number().integer().min(1024).allow('').default(26214400),

    // JSON arrays; parsed with the same validators the runtime uses so a typo
    // fails at boot with a precise message.
    MCP_SERVERS: joi.string().allow('').default('')
      .custom((value) => {
        parseMcpServers(value); // throws → reported as any.custom with the parser's message
        return value;
      }),

    ACTIVEPIECES_FLOWS: joi.string().allow('').default('')
      .custom((value) => {
        parseActivepiecesFlows(value); // throws → reported as any.custom with the parser's message
        return value;
      }),

    AGENT_REGISTRY_GLOBAL_WRITES: joi.boolean().default(false),

    // Model Configuration
    ARBITRATOR_MODEL: joi.string().default('claude-sonnet-4-5'),

    ORCHESTRATOR_MODEL: joi.string().default('gemini-pro'),

    FALLBACK_MODEL: joi.string().default('llama3.1:8b'),

    // Gemini API Configuration
    GEMINI_API_KEY: joi.string().allow('').default(''),

    GEMINI_MODEL: joi.string().default('gemini-pro'),

    GEMINI_TEMPERATURE: joi.number().min(0).max(1).default(0.7),

    GEMINI_MAX_OUTPUT_TOKENS: joi.number().default(8192),

    GEMINI_TOP_P: joi.number().min(0).max(1).default(0.95),

    GEMINI_TOP_K: joi.number().default(40),

    GEMINI_SAFETY_HARASSMENT: joi.string().default('BLOCK_MEDIUM_AND_ABOVE'),

    GEMINI_SAFETY_HATE_SPEECH: joi.string().default('BLOCK_MEDIUM_AND_ABOVE'),

    GEMINI_SAFETY_SEXUALLY_EXPLICIT: joi
      .string()
      .default('BLOCK_MEDIUM_AND_ABOVE'),

    GEMINI_SAFETY_DANGEROUS: joi.string().default('BLOCK_MEDIUM_AND_ABOVE')
  })
  .unknown(true); // Allow unknown env vars

// Validate environment variables
const { error, value: env } = envSchema.validate(process.env, {
  abortEarly: false
});

if (error) {
  const missingVars = error.details
    .map((detail) => detail.message)
    .join('\n  - ');
  logger.error('❌ Configuration validation failed:');
  logger.error(`  - ${missingVars}`);
  logger.error('\n🔧 Required environment variables:');
  logger.error('  - DATABASE_URL: PostgreSQL connection string');
  logger.error('  - JWT_SECRET: Minimum 32 characters');
  logger.error('  - ENCRYPTION_KEY: 64 hex characters (32 bytes)');
  logger.error('  - SESSION_SECRET: Minimum 32 characters');
  logger.error(
    '\n📝 Create a .env file with these variables or set them in your environment.'
  );
  logger.error('   See .env.example for reference.\n');

  throw new Error('Configuration validation failed');
}

// Export validated configuration
const config = {
  // Environment
  env: env.NODE_ENV,
  port: env.PORT,
  isDevelopment: env.NODE_ENV === 'development',
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',

  // Database
  database: {
    url: env.DATABASE_URL,
    poolMin: env.DATABASE_POOL_MIN,
    poolMax: env.DATABASE_POOL_MAX,
    password: env.POSTGRES_PASSWORD
  },

  // Redis
  redis: {
    host: env.REDIS_HOST,
    port: env.REDIS_PORT,
    password: env.REDIS_PASSWORD
  },

  // JWT
  jwt: {
    secret: env.JWT_SECRET,
    expiration: env.JWT_EXPIRATION
  },

  // Encryption
  encryption: {
    key: Buffer.from(env.ENCRYPTION_KEY, 'hex')
  },

  // Session
  session: {
    secret: env.SESSION_SECRET,
    timeout: env.SESSION_TIMEOUT
  },

  // Password Policy
  password: {
    minLength: env.PASSWORD_MIN_LENGTH,
    requireUppercase: env.PASSWORD_REQUIRE_UPPERCASE,
    requireNumbers: env.PASSWORD_REQUIRE_NUMBERS,
    requireSpecial: env.PASSWORD_REQUIRE_SPECIAL
  },

  // Rate Limiting
  rateLimit: {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX_REQUESTS,
    auth: {
      max: env.AUTH_RATE_LIMIT_MAX
    },
    project: {
      max: env.PROJECT_RATE_LIMIT_MAX
    }
  },

  // Request Limits
  limits: {
    json: env.MAX_JSON_SIZE,
    urlEncoded: env.MAX_URL_ENCODED_SIZE
  },

  // Logging
  logging: {
    level: env.LOG_LEVEL
  },

  // External APIs
  external: {
    github: env.GITHUB_TOKEN,
    anthropic: env.ANTHROPIC_API_KEY,
    openai: env.OPENAI_API_KEY,
    ollamaHost: env.OLLAMA_HOST
  },

  // CORS
  cors: {
    origins: validateProductionOrigins(
      parseAllowedOrigins(env.ALLOWED_ORIGINS),
      env.NODE_ENV
    )
  },

  // Security
  security: {
    trustProxy: env.TRUST_PROXY,
    mfaEnabled: env.MFA_ENABLED
  },

  // Budget
  budget: {
    daily: env.DAILY_BUDGET,
    monthly: env.MONTHLY_BUDGET
  },

  // Billing (Stripe)
  billing: {
    enabled: String(env.BILLING_ENABLED || 'false').toLowerCase() === 'true',
    stripeSecretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    // Public base URL the Checkout/Portal flows redirect back to
    portalReturnUrl:
      env.BILLING_PORTAL_RETURN_URL || `${env.APP_URL || ''}/settings/billing`,
    checkoutSuccessUrl:
      env.BILLING_CHECKOUT_SUCCESS_URL
      || `${env.APP_URL || ''}/settings/billing?checkout=success`,
    checkoutCancelUrl:
      env.BILLING_CHECKOUT_CANCEL_URL
      || `${env.APP_URL || ''}/settings/billing?checkout=cancel`,
    // Maps internal plan keys → Stripe Price IDs. JSON string in env.
    // e.g. {"pro":"price_123","business":"price_456"}
    priceMap: (() => {
      try {
        return env.STRIPE_PRICE_MAP ? JSON.parse(env.STRIPE_PRICE_MAP) : {};
      } catch {
        return {};
      }
    })(),
    // Stripe Price ID used for metered usage (per-1k-token) billing, optional
    meteredUsagePriceId: env.STRIPE_METERED_USAGE_PRICE_ID || null,
    // Stripe Billing Meter event name the usage reporter emits to, optional
    meterEventName: env.STRIPE_METER_EVENT_NAME || null,
    // How often the background usage reporter pushes to Stripe (ms)
    meterReportIntervalMs:
      parseInt(env.STRIPE_USAGE_REPORT_INTERVAL_MS, 10) || 60 * 60 * 1000
  },

  // Agent Config
  agents: {
    defaultModel: env.DEFAULT_MODEL,
    maxConcurrent: env.MAX_CONCURRENT_AGENTS
  },

  // Model Configuration (NEW)
  models: {
    // Component-specific model assignments
    arbitrator: {
      primary: env.ARBITRATOR_MODEL || 'claude-sonnet-4-5',
      fallback: env.FALLBACK_MODEL || 'llama3.1:8b',
      description: 'AI-powered conflict resolution'
    },
    orchestrator: {
      primary: env.ORCHESTRATOR_MODEL || 'gemini-pro',
      fallback: env.FALLBACK_MODEL || 'llama3.1:8b',
      description: 'Workflow coordination and planning'
    },
    // Gemini configuration
    gemini: {
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_MODEL || 'gemini-pro',
      temperature: parseFloat(env.GEMINI_TEMPERATURE) || 0.7,
      maxOutputTokens: parseInt(env.GEMINI_MAX_OUTPUT_TOKENS, 10) || 8192,
      topP: parseFloat(env.GEMINI_TOP_P) || 0.95,
      topK: parseInt(env.GEMINI_TOP_K, 10) || 40,
      safetySettings: {
        harassment: env.GEMINI_SAFETY_HARASSMENT || 'BLOCK_MEDIUM_AND_ABOVE',
        hateSpeech: env.GEMINI_SAFETY_HATE_SPEECH || 'BLOCK_MEDIUM_AND_ABOVE',
        sexuallyExplicit:
          env.GEMINI_SAFETY_SEXUALLY_EXPLICIT || 'BLOCK_MEDIUM_AND_ABOVE',
        dangerous: env.GEMINI_SAFETY_DANGEROUS || 'BLOCK_MEDIUM_AND_ABOVE'
      }
    },
    // Ollama configuration
    ollama: {
      host: env.OLLAMA_HOST || 'http://localhost:11434',
      model: env.OLLAMA_MODEL || 'llama3.1:8b'
    }
  },

  // Monitoring
  monitoring: {
    sentryDsn: env.SENTRY_DSN
  },

  // TwinGate
  twingate: {
    apiUrl: env.TWINGATE_API_URL,
    apiKey: env.TWINGATE_API_KEY
  },

  // Wazuh
  wazuh: {
    apiUrl: env.WAZUH_API_URL,
    username: env.WAZUH_USERNAME,
    password: env.WAZUH_PASSWORD
  }
};

// Log configuration (without secrets)
logger.info('✅ Configuration loaded successfully');
logger.info(`   Environment: ${config.env}`);
logger.info(`   Port: ${config.port}`);
logger.info('   Database: Connected');
logger.info(`   Redis: ${config.redis.host}:${config.redis.port}`);
logger.info(`   JWT: Configured (${config.jwt.expiration})`);
logger.info(`   Password Min Length: ${config.password.minLength}`);
logger.info(
  `   Rate Limit: ${config.rateLimit.max} req/${config.rateLimit.windowMs}ms`
);
logger.info(`   MFA: ${config.security.mfaEnabled ? 'Enabled' : 'Disabled'}`);
if (config.billing.enabled) {
  const plans = Object.keys(config.billing.priceMap);
  logger.info(
    `   Billing: Enabled (Stripe; ${plans.length} plan price(s)${plans.length ? `: ${plans.join(', ')}` : ''})`
  );
} else {
  logger.info('   Billing: Disabled');
}

module.exports = config;
