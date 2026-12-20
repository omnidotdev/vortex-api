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
 * Longest address header (`From`, `To`, all entries together) that is parsed.
 * Real headers are far shorter; a longer one yields no addresses at all, since
 * a truncated list could end in a cut-off, wrong address
 */
export const MAX_ADDRESS_HEADER_LENGTH = 8 * 1024;

/** A bare address: no whitespace and none of the characters that delimit one */
const BARE_ADDRESS = /^[^\s@<>"(),:;\\]+@[^\s@<>"(),:;\\]+$/;

/** Lowercase a candidate address, or drop it when it is not a bare address */
const toAddress = (candidate: string): string | null => {
  const address = candidate.trim().toLowerCase();
  return BARE_ADDRESS.test(address) ? address : null;
};

/**
 * Read the mailboxes of one address list in a single pass, with no
 * backtracking. Handles `user@host`, `Name <user@host>`, `"Doe, Jane"
 * <user@host>`, `user@host (Name (nested))` and group syntax (`Team: a@x,
 * b@x;`). Quoted display names and comments never count as the address.
 *
 * With `lenient`, quotes and comments are ordinary characters. That pass is
 * used for the rest of a list after an unclosed `"` or `(`, so one bad mailbox
 * cannot swallow the mailboxes after it. An unclosed `<` ends at the next `,`
 * or `;`, and its mailbox is dropped
 */
const scanAddressList = (
  list: string,
  lenient: boolean,
): { addresses: string[]; resumeAt: number | null } => {
  const addresses: string[] = [];

  // Text of the current mailbox outside quotes, comments and angle brackets
  let bare = "";
  // Content of the current mailbox's angle brackets, once closed
  let angle: string | null = null;
  let angleCount = 0;
  let angleBuffer = "";
  let inAngle = false;
  let inQuotes = false;
  let commentDepth = 0;
  let escaped = false;
  // Where the current mailbox began, to resume from after an unclosed `"`/`(`
  let mailboxStart = 0;

  const endMailbox = (next: number) => {
    // An unclosed `<` or more than one angle-addr is malformed
    const candidate = inAngle || angleCount > 1 ? null : (angle ?? bare);
    const address = candidate === null ? null : toAddress(candidate);
    if (address) addresses.push(address);

    bare = "";
    angle = null;
    angleCount = 0;
    angleBuffer = "";
    inAngle = false;
    mailboxStart = next;
  };

  for (let i = 0; i < list.length; i++) {
    const char = list.charAt(i);

    if (escaped) {
      escaped = false;
      continue;
    }

    if (inQuotes) {
      if (char === "\\") escaped = true;
      else if (char === '"') inQuotes = false;
      continue;
    }

    if (commentDepth > 0) {
      if (char === "\\") escaped = true;
      else if (char === "(") commentDepth++;
      else if (char === ")") commentDepth--;
      continue;
    }

    if (char === "," || char === ";") {
      endMailbox(i + 1);
      continue;
    }

    if (inAngle) {
      if (char === ">") {
        inAngle = false;
        angle = angleBuffer;
      } else {
        angleBuffer += char;
      }
      continue;
    }

    if (!lenient && char === '"') {
      inQuotes = true;
      bare += " ";
    } else if (!lenient && char === "(") {
      commentDepth = 1;
      bare += " ";
    } else if (char === "<") {
      inAngle = true;
      angleCount++;
      angleBuffer = "";
    } else if (char === ":") {
      // Group syntax: what came before the colon is the group's name
      bare = "";
    } else {
      bare += char;
    }
  }

  if (inQuotes || commentDepth > 0)
    return { addresses, resumeAt: mailboxStart };

  endMailbox(list.length);

  return { addresses, resumeAt: null };
};

/** Every address in one address list, recovering from an unclosed `"`/`(` */
const parseAddressList = (list: string): string[] => {
  const strict = scanAddressList(list, false);
  if (strict.resumeAt === null) return strict.addresses;

  // At most two passes, so parsing stays linear in the header length
  return [
    ...strict.addresses,
    ...scanAddressList(list.slice(strict.resumeAt), true).addresses,
  ];
};

/**
 * Every address in an address header (`From`, `To`), normalized. Accepts one
 * header value, a comma-separated list, or an array of either. A header longer
 * than {@link MAX_ADDRESS_HEADER_LENGTH} yields no addresses
 */
export const parseAddresses = (header: string | string[]): string[] => {
  const entries = (Array.isArray(header) ? header : [header]).map(String);
  const length = entries.reduce((total, entry) => total + entry.length, 0);
  if (length > MAX_ADDRESS_HEADER_LENGTH) return [];

  return [...new Set(entries.flatMap(parseAddressList))];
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
  // A trigger names exactly one address; anything else never matches
  const parsed =
    typeof rawAddress === "string" ? parseAddresses(rawAddress) : [];
  const address = parsed.length === 1 ? (parsed[0] ?? null) : null;

  return {
    address,
    filters: trigger.config?.filters as EmailTrigger["filters"],
  };
};

/** Longest `from`/`subject` filter pattern that can match anything */
export const MAX_FILTER_PATTERN_LENGTH = 256;

/** Longest value (a subject or an address) a filter is matched against */
export const MAX_FILTER_VALUE_LENGTH = 4 * 1024;

/**
 * Case-insensitive glob match where `*` matches any run of characters. Runs in
 * O(pattern x value) time with no regex, and both lengths are capped, so
 * neither a tenant's pattern nor a sender's header can make it backtrack. An
 * over-long pattern or value matches nothing
 */
const globMatches = (rawPattern: string, rawValue: string): boolean => {
  if (
    rawPattern.length > MAX_FILTER_PATTERN_LENGTH ||
    rawValue.length > MAX_FILTER_VALUE_LENGTH
  )
    return false;

  const pattern = rawPattern.toLowerCase();
  const value = rawValue.toLowerCase();

  let p = 0;
  let v = 0;
  // Last `*` seen in the pattern, and the value position it was tried from
  let star = -1;
  let starValue = 0;

  while (v < value.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p++;
      starValue = v;
    } else if (p < pattern.length && pattern[p] === value[v]) {
      p++;
      v++;
    } else if (star !== -1) {
      p = star + 1;
      v = ++starValue;
    } else {
      return false;
    }
  }

  while (p < pattern.length && pattern[p] === "*") p++;

  return p === pattern.length;
};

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
      // Filters come from stored JSON, so a non-string filter matches nothing
      const from: unknown = filters?.from;
      const subject: unknown = filters?.subject;
      if (
        from &&
        (typeof from !== "string" || !senderMatches(from, email.from))
      )
        return false;
      if (
        subject &&
        (typeof subject !== "string" ||
          !globMatches(subject, String(email.subject)))
      )
        return false;
      return true;
    })
    .map(({ workflow }) => workflow);

  return { matched, contested };
};
