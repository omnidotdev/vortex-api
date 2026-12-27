/**
 * Platform-only plugin save-time tests.
 *
 * `builtin:emailRender` renders official identity emails with the worker's
 * own render secret, so a tenant workflow naming it could send a real-looking
 * password reset from Omni. These tests assert every save path refuses a
 * tenant definition that names a platform-only plugin, at any depth
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  PLATFORM_ONLY_PLUGIN_IDS,
  findPlatformOnlyPlugins,
  platformOnlyPluginError,
  validateWorkflowPlugins,
} from "lib/validation/platformOnlyPlugins";

const PLATFORM_ORG = "33880602-cf32-4d8d-8db3-a4a9994c5d45";
const TENANT = "tenant-org";

const renderAction = {
  id: "render",
  type: "action",
  action: {
    pluginId: "builtin:emailRender",
    operation: "render",
    inputs: { templateId: "reset-password" },
  },
};

const withSteps = (...steps: unknown[]) => ({ version: "1.0", steps });

describe("findPlatformOnlyPlugins", () => {
  it("lists builtin:emailRender", () => {
    expect(PLATFORM_ONLY_PLUGIN_IDS.has("builtin:emailRender")).toBe(true);
  });

  it("finds an action step, a plugin step, nested steps and editor nodes", () => {
    expect(findPlatformOnlyPlugins(withSteps(renderAction))).toEqual([
      "builtin:emailRender",
    ]);
    expect(
      findPlatformOnlyPlugins(
        withSteps({
          type: "plugin",
          plugin: { pluginId: "builtin:emailRender", function: "render" },
        }),
      ),
    ).toEqual(["builtin:emailRender"]);
    expect(
      findPlatformOnlyPlugins(
        withSteps({
          type: "loop",
          loop: { steps: [{ type: "parallel", branches: [[renderAction]] }] },
        }),
      ),
    ).toEqual(["builtin:emailRender"]);
    expect(
      findPlatformOnlyPlugins({
        nodes: [{ data: { pluginId: "builtin:emailRender" } }],
      }),
    ).toEqual(["builtin:emailRender"]);
  });

  it("ignores other plugins and non-object definitions", () => {
    expect(
      findPlatformOnlyPlugins(
        withSteps({ type: "action", action: { pluginId: "builtin:email" } }),
      ),
    ).toEqual([]);
    expect(findPlatformOnlyPlugins(null)).toEqual([]);
    expect(findPlatformOnlyPlugins("builtin:emailRender")).toEqual([]);
  });

  it("walks a deeply nested definition without overflowing the stack", () => {
    let nested: unknown = renderAction;
    for (let i = 0; i < 100_000; i++) nested = { steps: [nested] };
    expect(findPlatformOnlyPlugins(nested)).toEqual(["builtin:emailRender"]);
  });
});

describe("validateWorkflowPlugins", () => {
  it("refuses a tenant definition", () => {
    expect(() =>
      validateWorkflowPlugins(TENANT, withSteps(renderAction), PLATFORM_ORG),
    ).toThrow(/not available to your workspace/);
    expect(
      platformOnlyPluginError(TENANT, withSteps(renderAction), PLATFORM_ORG),
    ).toContain("builtin:emailRender");
  });

  it("allows the platform org", () => {
    expect(() =>
      validateWorkflowPlugins(
        PLATFORM_ORG,
        withSteps(renderAction),
        PLATFORM_ORG,
      ),
    ).not.toThrow();
  });

  it("treats every org as a tenant when no platform org is configured", () => {
    expect(() =>
      validateWorkflowPlugins(PLATFORM_ORG, withSteps(renderAction), undefined),
    ).toThrow();
  });

  it("allows a tenant definition without platform-only plugins", () => {
    expect(
      platformOnlyPluginError(
        TENANT,
        withSteps({ type: "action", action: { pluginId: "builtin:log" } }),
        PLATFORM_ORG,
      ),
    ).toBeNull();
  });
});

describe("every workflow save path checks platform-only plugins", () => {
  const read = (path: string) =>
    readFileSync(join(import.meta.dirname, "..", path), "utf-8");

  it("GraphQL createWorkflow and updateWorkflow", () => {
    const source = read("lib/graphql/plugins/authorization/Workflow.plugin.ts");
    const createBranch = source
      .split('scope === "create"')[1]
      ?.split("} else")[0];
    expect(createBranch).toContain("validateWorkflowPlugins(");

    const updateWrapper = source.split("const validateUpdatePermissions")[1];
    expect(updateWrapper).toContain("validateWorkflowPlugins(");
  });

  it("REST upsert and clone", () => {
    const source = read("api.ts");
    const upsert = source
      .split('"/workflows/:name"')[1]
      ?.split(".insert(workflowTable)")[0];
    expect(upsert).toContain("platformOnlyPluginError(");
    expect(upsert?.indexOf("platformOnlyPluginError(")).toBeLessThan(
      upsert?.indexOf(".update(workflowTable)") ?? -1,
    );

    const clone = source
      .split('"/workflows/:workflowId/clone"')[1]
      ?.split(".insert(workflowTable)")[0];
    expect(clone).toContain("platformOnlyPluginError(");
  });

  it("REST version revert", () => {
    const source = read("routes/versions.ts");
    const revert = source.split(".update(workflowTable)")[0];
    expect(revert).toContain("platformOnlyPluginError(");
  });
});
