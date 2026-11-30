/**
 * The email suppression lookup contract, shared by the route that answers it
 * and the seeded workflows that call it.
 *
 * The suppression list (`email_suppression`) is global PII with no
 * organization scoping, so it is kept off the GraphQL surface; the mail
 * pipeline reads it only through this lookup
 */

/** Where the lookup is served, under the REST API prefix */
export const EMAIL_SUPPRESSION_LOOKUP_PATH = "/api/v1/email-suppressions/check";

/** Most addresses one lookup may carry */
export const MAX_EMAIL_SUPPRESSION_LOOKUP = 100;

/** Longest address the lookup accepts (an RFC 5321 path is shorter) */
export const MAX_EMAIL_LENGTH = 320;

/**
 * Normalize an address the way suppressions are matched: trimmed and
 * lowercased, so `Owner@Acme.test ` and `owner@acme.test` are one recipient
 */
export const normalizeEmail = (email: string): string =>
  email.trim().toLowerCase();
