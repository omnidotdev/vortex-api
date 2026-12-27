/**
 * Deleting a plugin must only remove a stored binary its own workspace
 * uploaded. A marketplace install, or a row whose URL was edited, points at
 * another workspace's object, which has to stay
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ownedPluginObjectKey,
  pluginStorageBaseUrl,
} from "lib/storage/pluginObjectKey";

const HASH = "a".repeat(64);
const location = { bucket: "vortex-plugins" };
const base = "https://vortex-plugins.s3.amazonaws.com";

describe("ownedPluginObjectKey", () => {
  it("returns the key of the caller's own upload", () => {
    expect(
      ownedPluginObjectKey(
        `${base}/plugins/org-a/${HASH}.wasm`,
        "org-a",
        location,
      ),
    ).toBe(`plugins/org-a/${HASH}.wasm`);
  });

  it("refuses another workspace's upload, as a marketplace install carries", () => {
    expect(
      ownedPluginObjectKey(
        `${base}/plugins/org-b/${HASH}.wasm`,
        "org-a",
        location,
      ),
    ).toBeNull();
  });

  it("refuses URLs outside the plugin bucket", () => {
    expect(
      ownedPluginObjectKey(
        `https://elsewhere.test/plugins/org-a/${HASH}.wasm`,
        "org-a",
        location,
      ),
    ).toBeNull();
    expect(
      ownedPluginObjectKey(
        `${base}.evil.test/plugins/org-a/${HASH}.wasm`,
        "org-a",
        location,
      ),
    ).toBeNull();
  });

  it("refuses keys that only look like the caller's prefix", () => {
    for (const path of [
      `plugins/org-a/../org-b/${HASH}.wasm`,
      `plugins/org-a/nested/${HASH}.wasm`,
      `plugins/org-a/${HASH}.wasm?versionId=1`,
      `plugins/org-ab/${HASH}.wasm`,
      `other/org-a/${HASH}.wasm`,
      "plugins/org-a/not-a-hash.wasm",
    ]) {
      expect(ownedPluginObjectKey(`${base}/${path}`, "org-a", location)).toBe(
        null,
      );
    }
  });

  it("honors a custom base URL, with or without a trailing slash", () => {
    const custom = {
      bucket: "vortex-plugins",
      baseUrl: "https://plugins.example.test/",
    };
    expect(pluginStorageBaseUrl(custom)).toBe("https://plugins.example.test");
    expect(
      ownedPluginObjectKey(
        `https://plugins.example.test/plugins/org-a/${HASH}.wasm`,
        "org-a",
        custom,
      ),
    ).toBe(`plugins/org-a/${HASH}.wasm`);
  });
});

describe("plugin delete route", () => {
  const source = readFileSync(
    join(import.meta.dirname, "..", "routes", "plugins.ts"),
    "utf-8",
  );

  it("no longer derives the storage key from the stored URL's path", () => {
    expect(source).not.toContain("new URL(existing.wasmUrl)");
  });

  it("deletes only an owned key that nothing else references", () => {
    expect(source).toContain("ownedPluginObjectKey(existing.wasmUrl");
    expect(source).toContain("isWasmUrlReferencedElsewhere(existing.wasmUrl");
  });
});
