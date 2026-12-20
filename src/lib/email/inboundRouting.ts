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
  from: string | string[];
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

/**
 * Pull a bare, lowercased address out of one mailbox, such as `user@host`,
 * `Name <user@host>`, `"Doe, Jane" <user@host>` or `user@host (Name)`. Quoted
 * display names and comments are dropped first, so an address-like display
 * name is never mistaken for the address
 */
const normalizeAddress = (raw: string): string | null => {
  const stripped = raw
    .replace(/"(?:[^"\\]|\\.)*"/g, " ")
    .replace(/\([^()]*\)/g, " ");
  const bracketed = stripped.match(/<([^<>]+)>/);
  const address = (bracketed?.[1] ?? stripped).trim().toLowerCase();
  return /^[^\s@<>"(),]+@[^\s@<>"(),]+$/.test(address) ? address : null;
};

/**
 * Split an address list on the commas that separate mailboxes, leaving commas
 * inside quoted display names, comments and angle brackets alone
 */
const splitAddressList = (list: string): string[] => {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  let angleDepth = 0;

  for (const char of list) {
    if (inQuotes) {
      current += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inQuotes = false;
      continue;
    }

    if (char === "," && commentDepth === 0 && angleDepth === 0) {
      parts.push(current);
      current = "";
      continue;
    }

    if (char === '"') inQuotes = true;
    else if (char === "(") commentDepth++;
    else if (char === ")" && commentDepth > 0) commentDepth--;
    else if (char === "<") angleDepth++;
    else if (char === ">" && angleDepth > 0) angleDepth--;

    current += char;
  }

  parts.push(current);

  return parts;
};

/**
 * Every address in an address header (`From`, `To`), normalized. Accepts one
 * header value, a comma-separated list, or an array of either
 */
export const parseAddresses = (header: string | string[]): string[] => {
  const parts = (Array.isArray(header) ? header : [header]).flatMap((entry) =>
    splitAddressList(String(entry)),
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
 * Whether a `from` filter matches the sender. The pattern is matched against
 * each bare sender address, never the raw header, so `*@example.com` matches
 * `Example <billing@example.com>`. A header with several addresses matches when
 * any of them does, and one with no readable address matches nothing
 */
const senderMatches = (pattern: string, from: string | string[]): boolean =>
  parseAddresses(from).some((address) => globMatches(pattern, address));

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
  const recipients = new Set(parseAddresses(email.to));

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
      if (filters?.from && !senderMatches(filters.from, email.from))
        return false;
      if (filters?.subject && !globMatches(filters.subject, email.subject))
        return false;
      return true;
    })
    .map(({ workflow }) => workflow);

  return { matched, contested };
};
