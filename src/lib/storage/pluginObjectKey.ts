/**
 * Map a plugin's `wasmUrl` back to a storage key the organization owns.
 *
 * Uploads store each WASM binary at `plugins/<organizationId>/<sha256>.wasm`
 * in the plugin bucket. A plugin row's `wasmUrl` is not proof of ownership on
 * its own: marketplace installs copy the publisher's URL, and the URL can be
 * written through GraphQL. So a key is only returned when the URL points into
 * the plugin bucket under the caller's own prefix, and only that key may be
 * deleted on the caller's behalf
 */

interface PluginStorageLocation {
  bucket: string;
  /** Public base URL objects are served from, if not the default S3 host */
  baseUrl?: string;
}

/** The base URL uploads build `wasmUrl` from */
export const pluginStorageBaseUrl = ({
  bucket,
  baseUrl,
}: PluginStorageLocation): string =>
  (baseUrl ?? `https://${bucket}.s3.amazonaws.com`).replace(/\/+$/, "");

/**
 * The storage key behind `wasmUrl` if `organizationId` owns it, else null
 */
export const ownedPluginObjectKey = (
  wasmUrl: string,
  organizationId: string,
  location: PluginStorageLocation,
): string | null => {
  const prefix = `${pluginStorageBaseUrl(location)}/`;
  if (!wasmUrl.startsWith(prefix)) return null;

  const key = wasmUrl.slice(prefix.length);
  const segments = key.split("/");
  if (segments.length !== 3) return null;

  const [root, owner, file] = segments;
  if (root !== "plugins" || owner !== organizationId) return null;
  if (!/^[0-9a-f]{64}\.wasm$/.test(file)) return null;

  return key;
};
