import { inArray, sql } from "drizzle-orm";
import { Elysia } from "elysia";

import { EMAIL_SUPPRESSION_LOOKUP_KEY } from "lib/config/env.config";
import secretsMatch from "lib/crypto/secretsMatch";
import { dbPool as db } from "lib/db/db";
import { emailSuppressionTable } from "lib/db/schema";
import {
  EMAIL_SUPPRESSION_LOOKUP_PATH,
  MAX_EMAIL_LENGTH,
  MAX_EMAIL_SUPPRESSION_LOOKUP,
  normalizeEmail,
} from "lib/email/suppression";
import logger from "lib/logger";
import describeError from "lib/logging/describeError";

type EmailSuppressionRoutesDeps = {
  /** The only credential the lookup accepts; unset disables the lookup */
  lookupKey: string | undefined;
  /** Which of these normalized addresses are suppressed, normalized */
  findSuppressed: (emails: string[]) => Promise<string[]>;
};

/** Read the suppressed addresses among `emails` from the suppression list */
const findSuppressedInDb = async (emails: string[]): Promise<string[]> => {
  const normalized = sql<string>`lower(trim(${emailSuppressionTable.email}))`;

  const rows = await db
    .select({ email: normalized })
    .from(emailSuppressionTable)
    .where(inArray(normalized, emails));

  return [...new Set(rows.map((row) => row.email))];
};

/**
 * Whether a request is a suppression lookup carrying the lookup key. The global
 * rate limiter skips these: the worker calls the API in-cluster, where requests
 * carry no client IP header and would all share one bucket, and a lookup
 * refused for the rate limit withholds the email it guards
 */
export const isSuppressionLookupRequest = (
  pathname: string,
  authorization: string | null | undefined,
  lookupKey: string | undefined,
): boolean => {
  if (pathname !== EMAIL_SUPPRESSION_LOOKUP_PATH) return false;
  if (!lookupKey || !authorization?.startsWith("Bearer ")) return false;

  return secretsMatch(authorization.slice(7), lookupKey);
};

/**
 * Read a lookup body into the addresses to check, normalized and unique.
 * Returns `null` for anything but `{ emails }` holding 1 to
 * MAX_EMAIL_SUPPRESSION_LOOKUP strings of at most MAX_EMAIL_LENGTH characters
 */
export const parseLookupEmails = (body: unknown): string[] | null => {
  if (typeof body !== "object" || body === null) return null;

  const { emails } = body as { emails?: unknown };
  if (
    !Array.isArray(emails) ||
    emails.length === 0 ||
    emails.length > MAX_EMAIL_SUPPRESSION_LOOKUP ||
    !emails.every(
      (email) => typeof email === "string" && email.length <= MAX_EMAIL_LENGTH,
    )
  ) {
    return null;
  }

  return [...new Set((emails as string[]).map(normalizeEmail).filter(Boolean))];
};

/**
 * Email suppression lookup for the mail pipeline.
 * POST /api/v1/email-suppressions/check
 *
 * Takes `{ emails }` in the body (never the URL, since addresses are PII) and
 * answers `{ suppressed }`, the normalized addresses on the suppression list.
 * Accepts only the dedicated lookup key, which authorizes nothing else, so the
 * worker's workflow templates never need the internal service secret.
 * Unconfigured answers 503 and a wrong or missing key 401, so a caller can tell
 * a lookup that did not happen from an address that is not suppressed.
 *
 * The key is checked before the body is read: Elysia does not parse it
 * (`parse: "none"`), so a stranger's payload is never parsed, validated,
 * echoed, or logged, and gets a plain 401
 */
export const createEmailSuppressionRoutes = ({
  lookupKey,
  findSuppressed,
}: EmailSuppressionRoutesDeps) =>
  new Elysia({ prefix: "/email-suppressions" }).post(
    "/check",
    async ({ request, headers, status }) => {
      if (!lookupKey) {
        logger.warn("Email suppression lookup refused: no lookup key set");
        return status(503, { error: "Email suppression lookup unavailable" });
      }

      const authorization = headers.authorization;
      if (
        !authorization?.startsWith("Bearer ") ||
        !secretsMatch(authorization.slice(7), lookupKey)
      ) {
        return status(401, { error: "Unauthorized" });
      }

      const emails = parseLookupEmails(
        await request.json().catch(() => undefined),
      );
      if (!emails) return status(400, { error: "Invalid lookup" });
      if (emails.length === 0) return { suppressed: [] };

      try {
        return { suppressed: await findSuppressed(emails) };
      } catch (err) {
        // Never log the ORM message: it embeds the query params (addresses)
        logger.error("Email suppression lookup failed", {
          error: describeError(err),
        });
        return status(500, { error: "Email suppression lookup failed" });
      }
    },
    { parse: "none" },
  );

const emailSuppressionRoutes = createEmailSuppressionRoutes({
  lookupKey: EMAIL_SUPPRESSION_LOOKUP_KEY,
  findSuppressed: findSuppressedInDb,
});

export default emailSuppressionRoutes;
