/**
 * Agent Registry Validation Schemas
 */
import Joi = require('joi');

const agentKey = Joi.string()
  .pattern(/^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$/)
  .messages({
    'string.pattern.base':
      'agentKey must be lowercase alphanumeric with hyphens'
  });

const agentRegistrySchemas = {
  registerAgent: Joi.object({
    agentKey: agentKey.required(),
    name: Joi.string().min(1).max(255).required(),
    tier: Joi.number().integer().min(1).max(5)
      .optional(),
    description: Joi.string().max(2000).optional(),
    capabilities: Joi.array().items(Joi.string().max(100)).optional(),
    // Imported templates (agents with bundled skills) run up to ~60k chars.
    systemPrompt: Joi.string().max(60000).optional(),
    tools: Joi.array().items(Joi.string().max(100)).optional(),
    model: Joi.string().max(100).optional().allow(null)
  }),

  listTemplates: Joi.object({
    category: Joi.string().max(100).optional(),
    kind: Joi.string().valid('skill', 'agent').optional(),
    q: Joi.string().max(200).optional()
  }),

  installTemplate: Joi.object({
    agentKey: agentKey.optional(),
    name: Joi.string().min(1).max(255).optional(),
    model: Joi.string().max(100).optional().allow(null)
  })
};

export = agentRegistrySchemas;
