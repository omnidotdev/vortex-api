import { isDevEnv } from "lib/config/env.config";
import { OutboundRequestBlockedError, vetUrl } from "lib/ssrf";

/**
 * Validate a subscription target URL to prevent SSRF.
 * Requires HTTPS in production and refuses any host that names or resolves to
 * an internal address (the shared outbound guard in `lib/ssrf`: loopback,
 * RFC1918, CGNAT, link-local and cloud metadata, IPv6 loopback/ULA/link-local,
 * IPv4-mapped forms, multicast, and cluster names). This is a create-time
 * check; every delivery is re-vetted and pinned when it is sent
 * @param url - URL to validate
 * @throws If the URL is invalid, uses a blocked scheme, or targets an internal address
 */
const validateTargetUrl = async (url: string): Promise<void> => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid URL");
  }

  // Require HTTPS in production
  if (parsed.protocol !== "https:") {
    if (!(isDevEnv && parsed.protocol === "http:")) {
      throw new Error("Only HTTPS URLs are allowed");
    }
  }

  try {
    await vetUrl(parsed);
  } catch (error) {
    if (
      error instanceof OutboundRequestBlockedError &&
      error.reason === "unresolvable"
    ) {
      throw new Error("Could not resolve hostname");
    }
    throw new Error("Private or reserved address not allowed");
  }
};

export default validateTargetUrl;
