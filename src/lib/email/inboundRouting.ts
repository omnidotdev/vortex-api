/**
 * Decide which workflows receive an inbound email.
 *
 * Inbound mail reaches Vortex through one platform-wide endpoint, guarded by
 * one platform-wide secret (`EMAIL_WEBHOOK_SECRET`). The secret proves the
 * request came from the mail forwarder, not which workspace the mail is for.
 * The only thing that ties a message to a workspace is its recipient address,
 * matched against the `address` an email trigger names. So:
 *
 * - a trigger with no address never matches (it would otherwise receive every
 *   workspace's mail)
 * - a trigger only matches mail sent to its exact address (case-insensitive)
 * - an address named by triggers in more than one workspace belongs to none of
 *   them, so its mail is delivered nowhere rather than to every claimant
 * - a paused workflow still claims its address, so pausing it never hands the
 *   address to another workspace; only active workflows receive mail
 */

/** The fields of a workflow this module reads */
interface EmailRoutableWorkflow {
  organizationId: string;
  definition: unknown;
  isActive: boolean;
}

/** The fields of an inbound email this module reads */
interface InboundEmailEnvelope {
  from: string;
  to: string | string[];
  subject: string;
}

/** Result of {@link selectEmailWorkflows} */
interface EmailRoutingResult<W> {
  /** Workflows that receive this email */
  matched: W[];
  /** Recipient addresses claimed by more than one workspace, delivered nowhere */
  contested: string[];
}

interface EmailTrigger {
  address: string | null;
  filters?: { from?: string; subject?: string };
}

/** Pull a bare, lowercased address out of `Name <user@host>` or `user@host` */
const normalizeAddress = (raw: string): string | null => {
  const bracketed = raw.match(/<([^<>]+)>/);
  const address = (bracketed ? bracketed[1] : raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(address) ? address : null;
};

/** Every recipient address of an email, normalized */
export const parseRecipients = (to: string | string[]): string[] => {
  const parts = (Array.isArray(to) ? to : [to]).flatMap((entry) =>
    String(entry).split(","),
  );
  const addresses = parts
    .map(normalizeAddress)
    .filter((address): address is string => address !== null);
  return [...new Set(addresses)];
};

/**
 * Read the email trigger of a workflow definition, if it has one. The address
 * is read from `trigger.config.address` and, as the docs also show it, from
 * `trigger.address`
 */
const readEmailTrigger = (definition: unknown): EmailTrigger | null => {
  const steps = (definition as { steps?: unknown })?.steps;
  if (!Array.isArray(steps)) return null;

  const triggerStep = steps.find(
    (step) => (step as { type?: unknown })?.type === "trigger",
  ) as
    | {
        trigger?: {
          type?: unknown;
          address?: unknown;
          config?: Record<string, unknown>;
        };
      }
    | undefined;
  const trigger = triggerStep?.trigger;
  if (trigger?.type !== "email") return null;

  const rawAddress = trigger.config?.address ?? trigger.address;
  const address =
    typeof rawAddress === "string" ? normalizeAddress(rawAddress) : null;

  return {
    address,
    filters: trigger.config?.filters as EmailTrigger["filters"],
  };
};

/** Case-insensitive glob match where `*` matches any run of characters */
const globMatches = (pattern: string, value: string): boolean =>
  new RegExp(
    `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
    "i",
  ).test(value);

/**
 * Pick the workflows an inbound email is delivered to.
 *
 * `workflows` are the workflows of every workspace, active or paused.
 * Ownership of an address is decided across all of them, and before any
 * sender or subject filter runs, so neither pausing a workflow nor a filter
 * changes which workspace an address belongs to
 */
export const selectEmailWorkflows = <W extends EmailRoutableWorkflow>(
  workflows: W[],
  email: InboundEmailEnvelope,
): EmailRoutingResult<W> => {
  const recipients = new Set(parseRecipients(email.to));

  const candidates: { workflow: W; trigger: EmailTrigger }[] = [];
  const claimants = new Map<string, Set<string>>();

  for (const workflow of workflows) {
    const trigger = readEmailTrigger(workflow.definition);
    if (!trigger?.address) continue;

    const orgs = claimants.get(trigger.address) ?? new Set<string>();
    orgs.add(workflow.organizationId);
    claimants.set(trigger.address, orgs);

    if (workflow.isActive && recipients.has(trigger.address))
      candidates.push({ workflow, trigger });
  }

  const contested = [...recipients].filter(
    (address) => (claimants.get(address)?.size ?? 0) > 1,
  );

  const matched = candidates
    .filter(({ trigger }) => !contested.includes(trigger.address as string))
    .filter(({ trigger }) => {
      const { filters } = trigger;
      if (filters?.from && !globMatches(filters.from, email.from)) return false;
      if (filters?.subject && !globMatches(filters.subject, email.subject))
        return false;
      return true;
    })
    .map(({ workflow }) => workflow);

  return { matched, contested };
};
