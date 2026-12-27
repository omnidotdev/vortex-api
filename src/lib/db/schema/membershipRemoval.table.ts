import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { organizationRlsPolicy } from "lib/db/util/rls.util";

/**
 * When a user's membership in a workspace last ended, as
 * `gatekeeper.member.removed` reported it. Claims checked before that moment
 * still list the workspace (GraphQL serves them from a cache), so writing them
 * back would bring the removed membership back: the membership copy skips a
 * workspace whose removal is newer than the claims (lib/auth/membershipMirror.ts).
 * A record outlives any cached claims by far, so older ones are pruned as new
 * ones are written. Never exposed through GraphQL
 */
export const membershipRemovalTable = pgTable(
  "membership_removal",
  {
    /** Local user ID */
    userId: uuid().notNull(),
    /** IDP organization ID */
    organizationId: text().notNull(),
    /** When the membership ended (the event's `removedAt`) */
    removedAt: timestamp({
      precision: 6,
      mode: "string",
      withTimezone: true,
    }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.organizationId] }),
    index().on(table.removedAt),
    organizationRlsPolicy(),
  ],
);
