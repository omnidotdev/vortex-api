import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { Elysia } from "elysia";

/**
 * Integration icons Vortex ships and serves itself, so the dashboard never
 * depends on a third-party icon host (which can drop an icon, block traffic,
 * or see who is viewing). Files live in `src/assets/integration-icons`, named
 * after the integration id; the runtime image keeps `src/`
 */
export const INTEGRATION_ICONS_DIR = join(
  process.cwd(),
  "src/assets/integration-icons",
);

/** The URL path an icon is served at, relative to the API's public URL */
export const INTEGRATION_ICONS_PATH = "/integration-icons";

/** Icon file names: an integration id and `.svg`, nothing that can traverse */
const ICON_FILE = /^[a-z0-9-]+\.svg$/;

/** The path a seed stores in `iconUrl` for a featured integration's icon */
export const integrationIconPath = (id: string) =>
  `${INTEGRATION_ICONS_PATH}/${id}.svg`;

/** Read every icon once, keyed by file name */
const loadIcons = (dir: string): Map<string, string> => {
  const icons = new Map<string, string>();
  if (!existsSync(dir)) {
    console.warn(`${dir} not found, integration icons disabled`);
    return icons;
  }
  for (const file of readdirSync(dir)) {
    if (ICON_FILE.test(file)) {
      icons.set(file, readFileSync(join(dir, file), "utf8"));
    }
  }
  return icons;
};

/**
 * `GET /integration-icons/:file`: an integration's SVG icon. SVGs are served
 * with a locked-down CSP and no sniffing, so a file opened directly can never
 * run script. Unknown or malformed names are a 404
 */
export const createIntegrationIcons = (dir = INTEGRATION_ICONS_DIR) => {
  const icons = loadIcons(dir);

  return new Elysia({ name: "integration-icons" }).get(
    `${INTEGRATION_ICONS_PATH}/:file`,
    ({ params, set }) => {
      const svg = ICON_FILE.test(params.file)
        ? icons.get(params.file)
        : undefined;
      if (!svg) {
        set.status = 404;
        return "Not found";
      }

      set.headers["content-type"] = "image/svg+xml";
      set.headers["cache-control"] = "public, max-age=86400";
      set.headers["content-security-policy"] =
        "default-src 'none'; style-src 'unsafe-inline'";
      set.headers["x-content-type-options"] = "nosniff";
      return svg;
    },
  );
};
