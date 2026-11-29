/**
 * Vortex feature keys for entitlements.
 */
export const FEATURE_KEYS = {
  TIER: "tier",
  MAX_WORKFLOWS: "max_workflows",
  MAX_EXECUTIONS_PER_MONTH: "max_executions_per_month",
  MAX_INTEGRATIONS: "max_integrations",
  MAX_PLUGINS: "max_plugins",
  MAX_USERS: "max_users",
  MAX_FUNCTIONS: "max_functions",
  MAX_SUBSCRIPTIONS: "max_subscriptions",
  MAX_MCP_SERVERS: "max_mcp_servers",
  MAX_ROUTING_RULES: "max_routing_rules",
  MAX_EVENT_SCHEMAS: "max_event_schemas",
  SSO_ENABLED: "sso_enabled",
  AUDIT_LOGS: "audit_logs",
  CUSTOM_PLUGINS: "custom_plugins",
  MAX_FUNCTION_MEMORY_MB: "max_function_memory_mb",
  MAX_FUNCTION_TIMEOUT_MS: "max_function_timeout_ms",
  MAX_FUNCTION_OUTPUT_BYTES: "max_function_output_bytes",
} as const;
