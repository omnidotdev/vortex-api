/**
 * Narrow a workflow query to workflows that can have an email trigger, so
 * inbound email does not load every workflow definition of every workspace.
 *
 * This is a superset of what `selectEmailWorkflows` acts on: that reads the
 * first trigger step of a definition, and any definition whose first trigger
 * step is an email trigger contains a trigger step of type `email`. The
 * address and ownership checks stay in `selectEmailWorkflows`
 */

import { sql } from "drizzle-orm";

import { workflowTable } from "lib/db/schema";

/** The shape every definition with an email trigger contains */
const EMAIL_TRIGGER_SHAPE = {
  steps: [{ type: "trigger", trigger: { type: "email" } }],
};

/** Matches workflows whose definition has a trigger step of type `email` */
export const hasEmailTrigger = sql`${workflowTable.definition} @> ${JSON.stringify(EMAIL_TRIGGER_SHAPE)}::jsonb`;
