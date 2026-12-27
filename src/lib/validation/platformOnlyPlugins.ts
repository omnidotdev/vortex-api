import { SafeError } from "postgraphile/grafast";

/**
 * Built-in plugins that act with the worker's own platform credentials, so
 * only the platform org may use them. `builtin:emailRender` renders official
 * identity emails (password reset, email verification, ...) with the worker's
 * render secret. The worker refuses them at run time too
 * (`PLATFORM_ONLY_BUILTIN_PLUGINS` in vortex-worker); keep the two lists in
 * sync
 */
export const PLATFORM_ONLY_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "builtin:emailRender",
]);

/**
 * Every platform-only plugin a workflow definition names, at any depth (nested
 * steps, editor node data). Walks iteratively, so a deeply nested definition
 * cannot overflow the stack
 */
export const findPlatformOnlyPlugins = (definition: unknown): string[] => {
  const found = new Set<string>();
  const pending: unknown[] = [definition];

  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;

    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
      continue;
    }

    for (const [key, child] of Object.entries(value)) {
      if (
        key === "pluginId" &&
        typeof child === "string" &&
        PLATFORM_ONLY_PLUGIN_IDS.has(child)
      )
        found.add(child);
      else pending.push(child);
    }
  }

  return [...found];
};

/**
 * Why a workflow definition is refused for `organizationId`, or `null` when it
 * is allowed. A definition that names a platform-only plugin is refused
 * unless it belongs to the platform org; with no platform org configured,
 * every org is treated as a tenant
 */
export const platformOnlyPluginError = (
  organizationId: string | undefined,
  definition: unknown,
  platformOrgId: string | undefined,
): string | null => {
  if (platformOrgId && organizationId === platformOrgId) return null;

  const refused = findPlatformOnlyPlugins(definition);
  if (refused.length === 0) return null;

  return `This workflow uses a plugin that is not available to your workspace: ${refused.join(", ")}`;
};

/** Throw a {@link SafeError} when {@link platformOnlyPluginError} refuses */
export function validateWorkflowPlugins(
  organizationId: string | undefined,
  definition: unknown,
  platformOrgId: string | undefined,
): void {
  const error = platformOnlyPluginError(
    organizationId,
    definition,
    platformOrgId,
  );
  if (error) throw new SafeError(error);
}
