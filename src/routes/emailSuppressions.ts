import { inArray, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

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
 * Email suppression lookup for the mail pipeline.
 * POST /api/v1/email-suppressions/check
 *
 * Takes `{ emails }` in the body (never the URL, since addresses are PII) and
 * answers `{ suppressed }`, the normalized addresses on the suppression list.
 * Accepts only the dedicated lookup key, which authorizes nothing else, so the
 * worker's workflow templates never need the internal service secret.
 * Unconfigured answers 503 and a wrong or missing key 401, so a caller can tell
 * a lookup that did not happen from an address that is not suppressed
 */
export const createEmailSuppressionRoutes = ({
  lookupKey,
  findSuppressed,
}: EmailSuppressionRoutesDeps) =>
  new Elysia({ prefix: "/email-suppressions" }).post(
    "/check",
    async ({ body, headers, status }) => {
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

      const emails = [
        ...new Set(body.emails.map(normalizeEmail).filter(Boolean)),
      ];
      if (emails.length === 0) return { suppressed: [] };

      try {
        return { suppressed: await findSuppressed(emails) };
      } catch (err) {
        // Never log the ORM message: it embeds the query params (addresses)
        logger.error("Email suppression lookup failed", {
          error: err instanceof Error ? err.name : typeof err,
        });
        return status(500, { error: "Email suppression lookup failed" });
      }
    },
    {
      body: t.Object({
        emails: t.Array(t.String({ maxLength: MAX_EMAIL_LENGTH }), {
          minItems: 1,
          maxItems: MAX_EMAIL_SUPPRESSION_LOOKUP,
        }),
      }),
    },
  );

const emailSuppressionRoutes = createEmailSuppressionRoutes({
  lookupKey: EMAIL_SUPPRESSION_LOOKUP_KEY,
  findSuppressed: findSuppressedInDb,
});

export default emailSuppressionRoutes;
