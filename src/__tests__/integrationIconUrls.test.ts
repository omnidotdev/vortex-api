/**
 * Integration definition icons.
 *
 * Featured integrations use icons Vortex ships and serves itself, so the
 * dashboard never depends on a third-party icon host. These checks run offline
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { featuredIntegrationDefinitions } from "lib/db/seeds/integrationDefinitions.seed";
import {
  INTEGRATION_ICONS_DIR,
  INTEGRATION_ICONS_PATH,
  createIntegrationIcons,
  integrationIconPath,
} from "lib/integrations/icons";

describe("featured integration icons", () => {
  it("every featured integration uses its own served icon", () => {
    for (const def of featuredIntegrationDefinitions) {
      expect(def.iconUrl).toBe(integrationIconPath(def.id));
    }
  });

  it("every icon file exists and is an SVG without script", () => {
    for (const def of featuredIntegrationDefinitions) {
      const file = join(INTEGRATION_ICONS_DIR, `${def.id}.svg`);
      expect(existsSync(file)).toBe(true);
      const svg = readFileSync(file, "utf8");
      expect(svg).toContain("<svg");
      expect(svg).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
    }
  });

  it("ships no icon for an integration that is not featured", () => {
    const ids = new Set(featuredIntegrationDefinitions.map((d) => d.id));
    for (const file of readdirSync(INTEGRATION_ICONS_DIR)) {
      expect(ids.has(file.replace(/\.svg$/, ""))).toBe(true);
    }
  });
});

describe(`GET ${INTEGRATION_ICONS_PATH}/:file`, () => {
  const app = createIntegrationIcons();
  const get = (path: string) =>
    app.handle(new Request(`http://localhost${path}`));

  it("serves an icon as a locked-down SVG", async () => {
    const res = await get(integrationIconPath("github"));

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(await res.text()).toContain("<svg");
  });

  it("404s unknown and malformed names", async () => {
    for (const path of [
      `${INTEGRATION_ICONS_PATH}/nope.svg`,
      `${INTEGRATION_ICONS_PATH}/..%2Fpackage.json`,
      `${INTEGRATION_ICONS_PATH}/GitHub.svg`,
    ]) {
      expect((await get(path)).status).toBe(404);
    }
  });
});
