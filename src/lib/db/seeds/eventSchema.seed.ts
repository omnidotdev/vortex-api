import { sql } from "drizzle-orm";

import { eventSchemaTable } from "lib/db/schema/eventSchema.table";

import type { InsertEventSchema } from "lib/db/schema/eventSchema.table";

/** JSON Schema shorthand helpers */
const str = (description: string) => ({ type: "string", description }) as const;
const num = (description: string) => ({ type: "number", description }) as const;
const bool = (description: string) =>
  ({ type: "boolean", description }) as const;
const iso = (description: string) =>
  ({ type: "string", format: "date-time", description }) as const;

/** Build a JSON Schema object for an event's `data` payload */
const schema = (
  properties: Record<string, object>,
  required: string[] = [],
) => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

/**
 * Payload of `<product>.billing.orphan_subscriptions_found`, raised by each
 * product's daily orphan subscription reconciler. Processor ids, amounts, and
 * statuses only: no customer email or name
 */
const orphanSubscriptionsFoundSchema = () => {
  const nullable = (type: "string" | "number", description: string) => ({
    type: [type, "null"],
    description,
  });
  return schema(
    {
      mode: {
        type: "string",
        enum: ["dry-run", "enforce"],
        description: "Reconciler mode (dry-run reports only, enforce cancels)",
      },
      checkedAt: iso("When the reconciler ran"),
      checked: num("Chargeable subscriptions checked"),
      orphans: num("Subscriptions whose account or workspace was deleted"),
      unmapped: num("Subscriptions whose customer maps to nothing known"),
      canceled: num("Orphans canceled by this run (enforce mode only)"),
      errors: num("Subscriptions skipped because a lookup failed"),
      breakerTripped: bool(
        "Enforce mode found too many orphans at once and canceled nothing",
      ),
      subscriptions: {
        type: "array",
        maxItems: 50,
        description: "The flagged subscriptions, at most 50",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            subscriptionId: str("Processor subscription ID"),
            customerId: nullable("string", "Processor customer ID"),
            connectedAccountId: nullable(
              "string",
              "Connected account the subscription lives on, if any",
            ),
            status: str("Processor subscription status"),
            amount: nullable(
              "number",
              "Amount per period in the smallest currency unit",
            ),
            currency: nullable("string", "ISO 4217 currency code"),
            interval: nullable(
              "string",
              "Billing interval (day, week, month, year)",
            ),
            classification: {
              type: "string",
              enum: ["orphan", "unmapped"],
              description: "Why the subscription was flagged",
            },
            reason: str("Why it was flagged"),
            action: {
              type: "string",
              enum: ["reported", "canceled", "cancel_failed"],
              description: "What the reconciler did",
            },
          },
          required: ["subscriptionId", "classification", "action"],
        },
      },
      failures: {
        type: "array",
        maxItems: 50,
        description: "Lookups that failed (for example a connected account)",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            connectedAccountId: nullable(
              "string",
              "Connected account the lookup ran on, if any",
            ),
            reason: str("Why the lookup failed"),
          },
          required: ["reason"],
        },
      },
    },
    ["mode", "checkedAt", "orphans", "unmapped", "canceled", "errors"],
  );
};

/** Platform events visible to all orgs */
const publicEvents: Omit<InsertEventSchema, "organizationId" | "visibility">[] =
  [
    {
      name: "vortex.workflow.started",
      source: "omni.vortex",
      description: "Workflow execution dispatched",
      payloadSchema: schema(
        {
          workflowId: str("Workflow record ID"),
          runId: str("Workflow run record ID"),
          executor: str("Execution backend (hatchet, temporal, or BYOK slug)"),
        },
        ["workflowId", "runId", "executor"],
      ),
    },
    {
      name: "vortex.workflow.completed",
      source: "omni.vortex",
      description: "Workflow execution completed successfully",
      payloadSchema: schema(
        {
          workflowId: str("Engine workflow ID"),
          runId: str("Hatchet/Temporal run ID"),
          dbRunId: str("Database workflow run record ID"),
          completedSteps: num("Number of steps that executed successfully"),
        },
        ["workflowId", "runId", "dbRunId", "completedSteps"],
      ),
    },
    {
      name: "vortex.workflow.failed",
      source: "omni.vortex",
      description: "Workflow execution failed",
      payloadSchema: schema(
        {
          workflowId: str("Engine workflow ID"),
          runId: str("Hatchet/Temporal run ID"),
          dbRunId: str("Database workflow run record ID"),
          error: str("Error message describing the failure"),
        },
        ["workflowId", "runId", "dbRunId", "error"],
      ),
    },
  ];

/** Omni-internal events visible only to the platform org */
const privateEvents: Omit<
  InsertEventSchema,
  "organizationId" | "visibility"
>[] = [
  // Synapse (AI router)
  {
    name: "synapse.provider.error",
    source: "omni.synapse",
    description: "Inference provider returned an error",
    payloadSchema: schema(
      {
        providerId: str("Provider identifier"),
        model: str("Model that was requested"),
        errorCode: str("Provider error code"),
        errorMessage: str("Human-readable error description"),
        requestId: str("Originating request ID"),
      },
      ["providerId", "errorMessage"],
    ),
  },
  {
    name: "synapse.provider.health_changed",
    source: "omni.synapse",
    description: "Provider availability status changed",
    payloadSchema: schema(
      {
        providerId: str("Provider identifier"),
        previousStatus: str("Previous health status"),
        currentStatus: str("New health status"),
        reason: str("Reason for the status change"),
        checkedAt: iso("Timestamp of the health check"),
      },
      ["providerId", "previousStatus", "currentStatus"],
    ),
  },
  {
    name: "synapse.usage.threshold",
    source: "omni.synapse",
    description: "Usage crossed a budget or rate threshold",
    payloadSchema: schema(
      {
        thresholdType: str("Type of threshold (budget, rate, tokens)"),
        currentValue: num("Current usage value"),
        thresholdValue: num("Configured threshold value"),
        percentage: num("Percentage of threshold consumed"),
        period: str("Billing or rate-limit period"),
      },
      ["thresholdType", "currentValue", "thresholdValue"],
    ),
  },
  // Facet (AI-assisted CAD generation)
  {
    name: "facet.generation.completed",
    source: "omni.facet",
    description:
      "A text-to-CAD generation finished (usage metadata only, never the prompt or code)",
    payloadSchema: schema(
      {
        byok: bool("Whether the caller used their own Synapse key"),
        userId: {
          type: ["string", "null"],
          description: "Omni user id for a managed generation, null for BYOK",
        },
        model: str("Model id used (provider-prefixed)"),
        inputTokens: num("Input tokens consumed"),
        outputTokens: num("Output tokens produced"),
        costCents: num("Spend for this call in US cents"),
        credits: num("Credits charged (ceil of cost; 0-cost for BYOK)"),
        repaired: bool("Whether this was a repair attempt"),
      },
      [
        "byok",
        "model",
        "inputTokens",
        "outputTokens",
        "costCents",
        "credits",
        "repaired",
      ],
    ),
  },
  // Beacon (voice/messaging gateway)
  {
    name: "beacon.conversation.started",
    source: "omni.beacon",
    description: "A conversation session began",
    payloadSchema: schema(
      {
        conversationId: str("Unique conversation session ID"),
        channel: str("Communication channel (voice, sms, web)"),
        participantId: str("Initiating participant ID"),
        startedAt: iso("Session start timestamp"),
      },
      ["conversationId", "channel"],
    ),
  },
  {
    name: "beacon.conversation.ended",
    source: "omni.beacon",
    description: "A conversation session ended",
    payloadSchema: schema(
      {
        conversationId: str("Unique conversation session ID"),
        channel: str("Communication channel (voice, sms, web)"),
        durationMs: num("Session duration in milliseconds"),
        messageCount: num("Total messages exchanged"),
        endedAt: iso("Session end timestamp"),
        reason: str("Reason the session ended (hangup, timeout, error)"),
      },
      ["conversationId", "channel"],
    ),
  },
  {
    name: "beacon.tool.executed",
    source: "omni.beacon",
    description: "A tool was invoked during a conversation",
    payloadSchema: schema(
      {
        conversationId: str("Parent conversation session ID"),
        toolName: str("Name of the invoked tool"),
        toolId: str("Tool definition ID"),
        durationMs: num("Tool execution duration in milliseconds"),
        success: bool("Whether the tool executed successfully"),
        error: str("Error message if the tool failed"),
      },
      ["conversationId", "toolName", "success"],
    ),
  },
  {
    name: "beacon.message.received",
    source: "omni.beacon",
    description: "A message was received on any channel",
    payloadSchema: schema(
      {
        messageId: str("Unique message ID"),
        conversationId: str("Parent conversation session ID"),
        channel: str("Communication channel (voice, sms, web)"),
        senderId: str("Sender participant ID"),
        contentType: str("Message content type (text, audio, image)"),
        receivedAt: iso("Message receipt timestamp"),
      },
      ["messageId", "conversationId", "channel"],
    ),
  },
  {
    name: "beacon.message.processed",
    source: "omni.beacon",
    description: "A message was processed and a response was sent",
    payloadSchema: schema(
      {
        messageId: str("Originating message ID"),
        conversationId: str("Parent conversation session ID"),
        channel: str("Communication channel"),
        responseId: str("Generated response ID"),
        processingMs: num("Processing time in milliseconds"),
        model: str("AI model used for generation"),
      },
      ["messageId", "conversationId", "channel"],
    ),
  },
  {
    name: "beacon.wake_word.detected",
    source: "omni.beacon",
    description: "Wake word was detected",
    payloadSchema: schema(
      {
        deviceId: str("Device that detected the wake word"),
        wakeWord: str("Detected wake word phrase"),
        confidence: num("Detection confidence score (0-1)"),
        detectedAt: iso("Detection timestamp"),
      },
      ["deviceId", "wakeWord"],
    ),
  },
  // Gatekeeper (IDP)
  {
    name: "gatekeeper.user.created",
    source: "omni.gatekeeper",
    description: "New user account created",
    // Mirrors what Gatekeeper's emitUserCreated sends
    payloadSchema: schema(
      {
        userId: str("Newly created user ID"),
        email: str("User email address"),
        organizationId: str("The user's personal organization ID"),
        signupClientId: {
          type: ["string", "null"],
          description: "OAuth client the user signed up through, if known",
        },
        signupInvited: bool(
          "Whether a pending workspace invitation existed at sign-up",
        ),
        signupCountry: {
          type: ["string", "null"],
          description: "Two-letter sign-up country code, if known",
        },
        marketingConsentAccepted: bool(
          "Whether the user opted in to product marketing email at sign-up",
        ),
      },
      ["userId"],
    ),
  },
  {
    name: "gatekeeper.user.referred",
    source: "omni.gatekeeper",
    description:
      "New user account created through a partner referral code (once per account)",
    // Mirrors what Gatekeeper's referral outbox sends; the email arrives
    // hashed so a consumer can refuse a self-referral without receiving it.
    // `codes` and `emailCanonicalSha256` are optional so events staged before
    // Gatekeeper sent them still validate
    payloadSchema: schema(
      {
        userId: str("Referred user ID"),
        code: str("Newest normalized referral code"),
        codes: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: { type: "string" },
          description:
            "Every recent normalized referral code, newest first (at most 3)",
        },
        emailSha256: str(
          "Hex SHA-256 of the user's trimmed, lowercased email address",
        ),
        emailCanonicalSha256: str(
          "Hex SHA-256 of the user's canonical email address (plus tag dropped, and dots for Gmail)",
        ),
        referredAt: iso("When the referral was recorded"),
      },
      ["userId", "code", "emailSha256", "referredAt"],
    ),
  },
  {
    name: "gatekeeper.user.updated",
    source: "omni.gatekeeper",
    description:
      "User account changed (email, name, or username); consumers re-read the account and compare it to their own snapshot",
    // Mirrors what Gatekeeper's emitUserUpdated sends
    payloadSchema: schema(
      {
        userId: str("Updated user ID"),
      },
      ["userId"],
    ),
  },
  {
    name: "gatekeeper.user.deleted",
    source: "omni.gatekeeper",
    description: "User account deleted",
    payloadSchema: schema(
      {
        userId: str("Deleted user ID"),
        deletedAt: iso("Account deletion timestamp"),
        reason: str("Deletion reason (self, admin, policy)"),
      },
      ["userId"],
    ),
  },
  {
    name: "gatekeeper.organization.created",
    source: "omni.gatekeeper",
    description: "New organization created",
    payloadSchema: schema(
      {
        organizationId: str("Newly created organization ID"),
        organizationType: str("Organization type (personal or team)"),
      },
      ["organizationId"],
    ),
  },
  {
    name: "gatekeeper.organization.updated",
    source: "omni.gatekeeper",
    description:
      "Organization display identity (name, slug, logo, banner, description, public links) or type changed",
    // Mirrors what Gatekeeper's emitOrganizationUpdated sends
    payloadSchema: schema(
      {
        organizationId: str("Organization ID"),
        name: str("New organization display name"),
        slug: str("New organization URL slug"),
        logo: {
          type: ["string", "null"],
          description: "New organization logo URL, or null when removed",
        },
        banner: {
          type: ["string", "null"],
          description: "New organization banner URL, or null when removed",
        },
        description: {
          type: ["string", "null"],
          description:
            "The workspace's public description (its bio), or null when removed",
        },
        links: {
          type: "array",
          description:
            "The workspace's public links (website, socials), in order. Members-only links are never sent",
          items: {
            type: "object",
            properties: {
              url: str("Link URL"),
              title: {
                type: ["string", "null"],
                description: "Link title, or null for none",
              },
            },
            required: ["url"],
            additionalProperties: false,
          },
        },
        organizationType: {
          type: "string",
          enum: ["personal", "team"],
          description: "Organization type, sent when known",
        },
      },
      ["organizationId", "name", "slug"],
    ),
  },
  {
    name: "gatekeeper.organization.deleted",
    source: "omni.gatekeeper",
    description: "Organization deleted",
    payloadSchema: schema(
      {
        organizationId: str("Deleted organization ID"),
      },
      ["organizationId"],
    ),
  },
  {
    name: "gatekeeper.member.removed",
    source: "omni.gatekeeper",
    description: "Member removed from an organization",
    // Mirrors what Gatekeeper's emitMemberRemoved sends
    payloadSchema: schema(
      {
        organizationId: str("Organization the member left"),
        userId: str("Removed member's user ID"),
      },
      ["organizationId", "userId"],
    ),
  },
  {
    name: "gatekeeper.member.role_changed",
    source: "omni.gatekeeper",
    description: "Member's role in an organization changed",
    // Mirrors what Gatekeeper's emitMemberRoleChanged sends
    payloadSchema: schema(
      {
        organizationId: str("Organization the member belongs to"),
        userId: str("Member's user ID"),
        oldRole: str("Role before the change"),
        newRole: str("Role after the change"),
      },
      ["organizationId", "userId"],
    ),
  },
  // Gatekeeper account-security events (audit/fan-out; the user-facing alert is
  // sent directly by Gatekeeper, so these are NOT routed to the email workflow)
  {
    name: "gatekeeper.account.password_changed",
    source: "omni.gatekeeper",
    description: "Account password changed (self-service or after a reset)",
    payloadSchema: schema(
      {
        userId: str("User whose password changed"),
        changedAt: iso("Change timestamp"),
      },
      ["userId"],
    ),
  },
  {
    name: "gatekeeper.account.two_factor_enabled",
    source: "omni.gatekeeper",
    description: "Two-factor authentication enabled on an account",
    payloadSchema: schema(
      {
        userId: str("User who enabled two-factor authentication"),
        enabledAt: iso("Enablement timestamp"),
      },
      ["userId"],
    ),
  },
  {
    name: "gatekeeper.account.two_factor_disabled",
    source: "omni.gatekeeper",
    description: "Two-factor authentication disabled on an account",
    payloadSchema: schema(
      {
        userId: str("User who disabled two-factor authentication"),
        disabledAt: iso("Disablement timestamp"),
      },
      ["userId"],
    ),
  },
  // Gatekeeper email events (routed to email-send workflow)
  {
    name: "gatekeeper.email.verify_email_requested",
    source: "omni.gatekeeper",
    description: "Email verification requested for a new account",
    payloadSchema: schema(
      {
        to: str("Recipient email address"),
        templateId: str("Email template identifier"),
        templateData: {
          type: "object",
          description: "Data for template rendering",
          additionalProperties: true,
        },
        senderAddress: str("From address"),
      },
      ["to", "templateId", "senderAddress"],
    ),
  },
  {
    name: "gatekeeper.email.reset_password_requested",
    source: "omni.gatekeeper",
    description: "Password reset email requested",
    payloadSchema: schema(
      {
        to: str("Recipient email address"),
        templateId: str("Email template identifier"),
        templateData: {
          type: "object",
          description: "Data for template rendering",
          additionalProperties: true,
        },
        senderAddress: str("From address"),
      },
      ["to", "templateId", "senderAddress"],
    ),
  },
  {
    name: "gatekeeper.email.change_email_requested",
    source: "omni.gatekeeper",
    description: "Email change verification requested",
    payloadSchema: schema(
      {
        to: str("Recipient email address"),
        templateId: str("Email template identifier"),
        templateData: {
          type: "object",
          description: "Data for template rendering",
          additionalProperties: true,
        },
        senderAddress: str("From address"),
      },
      ["to", "templateId", "senderAddress"],
    ),
  },
  {
    name: "gatekeeper.email.otp_requested",
    source: "omni.gatekeeper",
    description: "One-time password email requested",
    payloadSchema: schema(
      {
        to: str("Recipient email address"),
        templateId: str("Email template identifier"),
        templateData: {
          type: "object",
          description: "Data for template rendering",
          additionalProperties: true,
        },
        senderAddress: str("From address"),
      },
      ["to", "templateId", "senderAddress"],
    ),
  },
  {
    name: "gatekeeper.email.invite_user_requested",
    source: "omni.gatekeeper",
    description: "Organization invitation email requested",
    payloadSchema: schema(
      {
        to: str("Recipient email address"),
        templateId: str("Email template identifier"),
        templateData: {
          type: "object",
          description: "Data for template rendering",
          additionalProperties: true,
        },
        senderAddress: str("From address"),
      },
      ["to", "templateId", "senderAddress"],
    ),
  },
  // Fractal service lifecycle events (routed to fractal-email-send workflow)
  {
    name: "fractal.build.failed",
    source: "omni.fractal",
    description: "Service build failed",
    payloadSchema: schema(
      {
        service: str("Service name"),
        project: str("Project name"),
        namespace: str("Kubernetes namespace"),
        owner: str("Workspace owner slug"),
        phase: str("Service phase"),
        image: str("Container image"),
        commit: str("Git commit SHA"),
      },
      ["service", "project", "namespace", "owner", "phase"],
    ),
  },
  {
    name: "fractal.deploy.succeeded",
    source: "omni.fractal",
    description: "Service deployed successfully",
    payloadSchema: schema(
      {
        service: str("Service name"),
        project: str("Project name"),
        namespace: str("Kubernetes namespace"),
        owner: str("Workspace owner slug"),
        phase: str("Service phase"),
        image: str("Container image"),
        commit: str("Git commit SHA"),
      },
      ["service", "project", "namespace", "owner", "phase"],
    ),
  },
  {
    name: "fractal.service.crashed",
    source: "omni.fractal",
    description: "Service entered CrashLoopBackOff",
    payloadSchema: schema(
      {
        service: str("Service name"),
        project: str("Project name"),
        namespace: str("Kubernetes namespace"),
        owner: str("Workspace owner slug"),
        phase: str("Service phase"),
        image: str("Container image"),
        commit: str("Git commit SHA"),
      },
      ["service", "project", "namespace", "owner", "phase"],
    ),
  },
  {
    name: "fractal.service.resource_warning",
    source: "omni.fractal",
    description: "Service memory usage approaching limit",
    payloadSchema: schema(
      {
        service: str("Service name"),
        project: str("Project name"),
        namespace: str("Kubernetes namespace"),
        owner: str("Workspace owner slug"),
        phase: str("Service phase"),
        memory_limit: str("Memory limit (e.g. 512Mi)"),
        memory_usage: str("Current memory usage (e.g. 450Mi)"),
        reason: str("Warning reason"),
        recommendation: str("Recommended action"),
      },
      ["service", "project", "namespace", "owner", "phase"],
    ),
  },
  {
    name: "fractal.domain.verification_failing",
    source: "omni.fractal",
    description:
      "A verified custom domain's ownership TXT record went missing or changed",
    payloadSchema: schema(
      {
        service: str("Service name"),
        project: str("Project name"),
        namespace: str("Kubernetes namespace"),
        owner: str("Workspace owner slug"),
        phase: str("Failing streak identifier (one warning per streak)"),
        domain: str("Custom domain"),
        deadline: str("RFC 3339 time the record must be restored by"),
      },
      ["service", "project", "namespace", "owner", "phase", "domain"],
    ),
  },
  {
    name: "fractal.domain.released",
    source: "omni.fractal",
    description:
      "A custom domain was released after its ownership TXT record stayed missing for a week",
    payloadSchema: schema(
      {
        service: str("Service name"),
        project: str("Project name"),
        namespace: str("Kubernetes namespace"),
        owner: str("Workspace owner slug"),
        phase: str("Release identifier"),
        domain: str("Custom domain"),
      },
      ["service", "project", "namespace", "owner", "phase", "domain"],
    ),
  },
  // Fractal staff alerts (routed to fractal-staff-alert-send, emailed to Omni
  // staff only). None carries `owner`, which routes a fractal event to the
  // workspace's own notification emails
  {
    name: "fractal.project.deletion_held",
    source: "omni.fractal",
    description:
      "A project's deletion is held because its final backups have not completed",
    payloadSchema: schema(
      {
        resourceType: str("Always project"),
        resourceId: str("Project resource name"),
        namespace: str("Project namespace"),
        workspace: str("Workspace handle"),
        project: str("Project dashboard slug, or its resource name"),
        displayName: str("Project display name"),
        deletionRequest: str("Deletion request the hold belongs to"),
        reason: str(
          "Why the deletion is held (BackupBlocked, BackupFailed, BackupInProgress)",
        ),
        message: str("What holds the deletion, as the dashboard reports it"),
        heldSince: {
          type: ["string", "null"],
          description: "RFC 3339 time the hold started, or null when unknown",
        },
      },
      [
        "resourceType",
        "resourceId",
        "namespace",
        "workspace",
        "project",
        "displayName",
        "deletionRequest",
        "reason",
        "message",
      ],
    ),
  },
  {
    name: "fractal.backup.failed",
    source: "omni.fractal",
    description: "A backup failed",
    payloadSchema: schema(
      {
        resourceType: str("Always backup"),
        resourceId: str("Backup resource name"),
        namespace: str("Namespace the backup ran in"),
        service: str(
          "Service the backup copies, empty when no service owns it",
        ),
        source: str(
          "Backup source kind (Postgres, PostgresCluster, Volume, VolumeClaim)",
        ),
        trigger: str(
          "How the backup started (scheduled, manual, predeletion, presleep)",
        ),
        destination: str("Object the backup was written to"),
        workspace: str(
          "Workspace handle, when the namespace belongs to a project",
        ),
        project: str(
          "Project dashboard slug, when the namespace belongs to a project",
        ),
        displayName: str(
          "Project display name, when the namespace belongs to a project",
        ),
        message: str(
          "Why the backup failed, as the dashboard shows it (no internal names)",
        ),
      },
      [
        "resourceType",
        "resourceId",
        "namespace",
        "service",
        "source",
        "trigger",
        "destination",
      ],
    ),
  },
  {
    name: "fractal.backup.stale",
    source: "omni.fractal",
    description:
      "A backup policy missed two scheduled backups since its last successful one",
    payloadSchema: schema(
      {
        policy: str("Backup policy resource name"),
        namespace: str("Namespace the policy is in"),
        lastSuccess: str("RFC 3339 time the last successful backup finished"),
        schedule: str("The policy's cron schedule"),
        service: str("Service the policy backs up"),
        source: str(
          "Backup source kind (Postgres, PostgresCluster, Volume, VolumeClaim)",
        ),
        workspace: str(
          "Workspace handle, when the namespace belongs to a project",
        ),
        project: str(
          "Project dashboard slug, when the namespace belongs to a project",
        ),
        displayName: str(
          "Project display name, when the namespace belongs to a project",
        ),
      },
      ["policy", "namespace", "lastSuccess", "schedule"],
    ),
  },
  {
    name: "fractal.capacity.low",
    source: "omni.fractal",
    description:
      "A Fractal node pool is low on room for databases, volumes, and game servers, or full (new ones wait)",
    payloadSchema: schema(
      {
        pool: str("Node pool: app or database"),
        level: {
          type: "string",
          enum: ["low", "full"],
          description: "low: act soon; full: new volume-backed workloads wait",
        },
        reasons: {
          type: "array",
          items: { type: "string" },
          description: "Which thresholds the level comes from",
        },
        nodes: num("Nodes in the pool that can take new pods"),
        volumeLimit: num("Volume attach slots across the pool's nodes"),
        volumesUsed: num("Volume attach slots in use"),
        freeSlots: num(
          "Free volume slots after holding room for pending pods and game server wakes",
        ),
        placeableSmall: num(
          "More small (256 MiB) volume-backed workloads that fit after the reserve",
        ),
        memoryRequestedPercent: num("Share of allocatable memory requested"),
        memoryUsedPercent: {
          type: ["number", "null"],
          description:
            "Share of allocatable memory in use, null when pod metrics were unreadable",
        },
        memoryAllocatableGib: num("Allocatable memory across the pool, GiB"),
        asleepGameServers: num("Game servers asleep until a player joins"),
        wakeReserve: num("Game server wakes the pool keeps room for"),
        pendingVolumePods: num("Volume-backed pods waiting for a node"),
        acceptingNewVolumes: bool("Whether new volumes may be created"),
        acceptingNewDatabases: bool("Whether new databases may be created"),
        measuredAt: iso("When the operator measured the pool"),
      },
      ["pool", "level", "reasons", "freeSlots"],
    ),
  },
  // Vortex email pipeline (raised by the fractal-email-send workflow's event step)
  {
    name: "vortex.email_suppression.key_rejected",
    source: "vortex.workflow",
    description:
      "vortex-api refused the Fractal notifications' email suppression lookup key",
    payloadSchema: schema(
      {
        status: num("Status the lookup was refused with (401 or 403)"),
      },
      ["status"],
    ),
  },
  // Warden (AuthZ PDP)
  {
    name: "warden.role.assigned",
    source: "omni.warden",
    description: "Role assigned to a user",
    payloadSchema: schema(
      {
        userId: str("User receiving the role"),
        role: str("Role identifier"),
        resourceType: str("Resource type the role applies to"),
        resourceId: str("Resource ID the role applies to"),
        assignedBy: str("User ID of the assigner"),
      },
      ["userId", "role"],
    ),
  },
  {
    name: "warden.policy.changed",
    source: "omni.warden",
    description: "Authorization policy updated",
    payloadSchema: schema(
      {
        policyId: str("Updated policy identifier"),
        action: str("Change action (created, updated, deleted)"),
        modelId: str("Authorization model ID"),
        changedBy: str("User ID of the author"),
        changedAt: iso("Policy change timestamp"),
      },
      ["policyId", "action"],
    ),
  },
  // Aether (billing/entitlements)
  {
    name: "aether.subscription.changed",
    source: "omni.aether",
    description: "Subscription tier changed",
    payloadSchema: schema(
      {
        subscriptionId: str("Subscription record ID"),
        previousTier: str("Previous subscription tier"),
        newTier: str("New subscription tier"),
        effectiveAt: iso("When the change takes effect"),
        reason: str("Change reason (upgrade, downgrade, cancellation)"),
      },
      ["subscriptionId", "newTier"],
    ),
  },
  {
    name: "aether.credits.exhausted",
    source: "omni.aether",
    description: "Organization credits exhausted",
    payloadSchema: schema(
      {
        creditPoolId: str("Credit pool identifier"),
        productId: str("Product the credits apply to"),
        exhaustedAt: iso("Timestamp credits reached zero"),
        lastChargeAmount: num("Amount of the final charge"),
      },
      ["creditPoolId"],
    ),
  },
  {
    name: "aether.entitlement.updated",
    source: "omni.aether",
    description: "Entitlement limits updated",
    payloadSchema: schema(
      {
        entitlementId: str("Entitlement record ID"),
        feature: str("Feature key (e.g. workflows, seats)"),
        previousLimit: num("Previous limit value"),
        newLimit: num("New limit value"),
        reason: str("Reason for the update"),
      },
      ["entitlementId", "feature", "newLimit"],
    ),
  },
  {
    name: "aether.billing.orphan_subscriptions_found",
    source: "omni.aether",
    description:
      "Orphan subscription reconciler found subscriptions still charging with no live account or workspace",
    payloadSchema: orphanSubscriptionsFoundSchema(),
  },
  {
    name: "crystal.billing.orphan_subscriptions_found",
    source: "omni.crystal",
    description:
      "Orphan subscription reconciler found sponsorships still charging with no live creator or sponsor",
    payloadSchema: orphanSubscriptionsFoundSchema(),
  },
  {
    name: "halo.billing.orphan_subscriptions_found",
    source: "omni.halo",
    description:
      "Orphan subscription reconciler found buyer subscriptions still charging with no live store or buyer",
    payloadSchema: orphanSubscriptionsFoundSchema(),
  },
  {
    name: "aether.billing.metering_gap_detected",
    source: "omni.aether",
    description:
      "A billed period has whole hours with no usage recorded between hours that have some (a metering or usage intake outage)",
    payloadSchema: schema(
      {
        billingAccountId: str("Aether billing account ID"),
        entityType: str(
          "What the billing account belongs to (user, organization)",
        ),
        entityId: str("ID of the user or workspace the account belongs to"),
        appId: str("Product the period bills (e.g. fractal)"),
        invoiceId: {
          type: ["string", "null"],
          description: "Processor invoice that billed the period",
        },
        subscriptionId: {
          type: ["string", "null"],
          description: "Processor subscription the period belongs to",
        },
        periodStart: iso("Start of the billed period"),
        periodEnd: iso("End of the billed period"),
        missingHours: num("Unmetered hours across every gap"),
        gaps: {
          type: "array",
          maxItems: 20,
          description: "The gaps, oldest first, at most 20",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              from: iso("Start of the first unmetered hour"),
              until: iso("End of the last unmetered hour"),
              hours: num("Unmetered hours in the gap"),
            },
            required: ["from", "until", "hours"],
          },
        },
        unlistedGaps: num("Gaps found beyond the ones listed"),
      },
      [
        "billingAccountId",
        "appId",
        "periodStart",
        "periodEnd",
        "missingHours",
        "gaps",
      ],
    ),
  },
  {
    name: "aether.billing.courtesy_credit_checked",
    source: "omni.aether",
    description:
      "A listed subscription reached one of its courtesy credit invoices: the credit taken off it, or why none was",
    payloadSchema: schema(
      {
        workspace: str("Workspace slug the courtesy credit is listed for"),
        subscriptionId: str("Processor subscription the invoice belongs to"),
        billingAccountId: str("Aether billing account ID"),
        invoiceId: str("Processor invoice, still a draft"),
        invoiceNumber: {
          type: ["string", "null"],
          description: "Invoice number, assigned when the invoice finalizes",
        },
        ordinal: num("Which of the courtesy invoices this is, from 1"),
        of: num("How many invoices the courtesy credit reaches"),
        applied: bool("Whether a courtesy credit line was added"),
        reason: {
          type: ["string", "null"],
          description: "Why no credit was applied, or null when one was",
        },
        amountCents: num("Listed courtesy amount: the most off one invoice"),
        creditCents: num("What this invoice's courtesy credit line takes off"),
        computeOverageCents: {
          type: ["number", "null"],
          description: "The invoice's compute overage, when known",
        },
        overageLineCents: {
          type: ["number", "null"],
          description: "What the invoice's overage line charges, if any",
        },
        invoiceTotalCents: {
          type: ["number", "null"],
          description: "Invoice total after the courtesy credit, when known",
        },
        currency: str("Invoice currency"),
        periodStart: {
          type: ["string", "null"],
          description: "Start of the period the invoice bills",
        },
        periodEnd: {
          type: ["string", "null"],
          description: "End of the period the invoice bills",
        },
      },
      [
        "workspace",
        "subscriptionId",
        "billingAccountId",
        "invoiceId",
        "ordinal",
        "of",
        "applied",
        "amountCents",
        "creditCents",
      ],
    ),
  },
  // Arbor (git host)
  {
    name: "arbor.repository.created",
    source: "omni.arbor",
    description: "New repository created",
    payloadSchema: schema(
      {
        repositoryId: str("Repository record ID"),
        name: str("Repository name"),
        owner: str("Owning user or organization slug"),
        visibility: str("Repository visibility (public, private)"),
        createdAt: iso("Repository creation timestamp"),
      },
      ["repositoryId", "name", "owner"],
    ),
  },
  {
    name: "arbor.ref.created",
    source: "omni.arbor",
    description: "Git ref (branch or tag) created",
    payloadSchema: schema(
      {
        repositoryId: str("Parent repository ID"),
        ref: str("Full ref path (refs/heads/main, refs/tags/v1.0)"),
        refType: str("Ref type (branch, tag)"),
        sha: str("Commit SHA the ref points to"),
        createdBy: str("User ID who created the ref"),
      },
      ["repositoryId", "ref", "refType", "sha"],
    ),
  },
  {
    name: "arbor.ref.deleted",
    source: "omni.arbor",
    description: "Git ref (branch or tag) deleted",
    payloadSchema: schema(
      {
        repositoryId: str("Parent repository ID"),
        ref: str("Full ref path that was deleted"),
        refType: str("Ref type (branch, tag)"),
        previousSha: str("Last commit SHA before deletion"),
        deletedBy: str("User ID who deleted the ref"),
      },
      ["repositoryId", "ref", "refType"],
    ),
  },
  {
    name: "arbor.pull_request.merged",
    source: "omni.arbor",
    description: "Pull request merged",
    payloadSchema: schema(
      {
        repositoryId: str("Parent repository ID"),
        pullRequestId: str("Pull request record ID"),
        number: num("Pull request number"),
        title: str("Pull request title"),
        sourceBranch: str("Source branch name"),
        targetBranch: str("Target branch name"),
        mergeCommitSha: str("Merge commit SHA"),
        mergedBy: str("User ID who merged"),
      },
      ["repositoryId", "pullRequestId", "number", "targetBranch"],
    ),
  },
  {
    name: "arbor.product_grant.created",
    source: "omni.arbor",
    description:
      "A repository admin granted a first-party product access to a repository",
    payloadSchema: schema(
      {
        grantId: str("Product repository grant ID"),
        repositoryId: str("Granted repository ID"),
        organizationId: str(
          "Organization (workspace) that owns the repository",
        ),
        serviceUserId: str("The product's service user ID"),
        grantedById: str("User ID of the repository admin who granted access"),
        refPatterns: {
          type: "array",
          items: { type: "string" },
          description: "Refs the product may write, e.g. refs/heads/halcyon/**",
        },
        landWhenChecksPass: bool(
          "Whether the product may land its changes once required checks pass",
        ),
        createdAt: iso("When the grant was created"),
      },
      ["grantId", "repositoryId", "organizationId", "serviceUserId"],
    ),
  },
  {
    name: "arbor.product_grant.revoked",
    source: "omni.arbor",
    description:
      "A first-party product's access to a repository was revoked, by the product itself or a repository admin",
    payloadSchema: schema(
      {
        grantId: str("Product repository grant ID"),
        repositoryId: str("Repository the grant covered"),
        organizationId: str(
          "Organization (workspace) that owns the repository",
        ),
        serviceUserId: str("The product's service user ID"),
        revokedById: {
          type: ["string", "null"],
          description:
            "User ID of the repository admin who revoked access, null when the product revoked its own grant",
        },
        revokedAt: iso("When the grant was revoked"),
      },
      ["grantId", "repositoryId", "organizationId", "serviceUserId"],
    ),
  },
  {
    name: "arbor.verification_check.reported",
    source: "omni.arbor",
    description: "A verification check result was reported on a change",
    payloadSchema: schema(
      {
        changeId: str("Change the check runs on"),
        repositoryId: str("Repository the change belongs to"),
        pullRequestId: {
          type: ["string", "null"],
          description: "Pull request the change is linked to, if any",
        },
        name: str("Check name, e.g. unit-tests, lint"),
        status: {
          type: "string",
          enum: [
            "pending",
            "running",
            "passed",
            "failed",
            "errored",
            "skipped",
          ],
          description: "Check status",
        },
        required: bool("Whether the check blocks merge"),
      },
      ["changeId", "repositoryId", "name", "status", "required"],
    ),
  },
  // Trellis (knowledge garden)
  {
    name: "trellis.vault.synced",
    source: "omni.trellis",
    description: "Vault synced with new commits",
    payloadSchema: schema(
      {
        vaultId: str("Vault record ID"),
        commitCount: num("Number of new commits synced"),
        headSha: str("New HEAD commit SHA after sync"),
        previousSha: str("Previous HEAD commit SHA before sync"),
        syncedAt: iso("Sync completion timestamp"),
      },
      ["vaultId", "headSha"],
    ),
  },
  {
    name: "trellis.vault.cloned",
    source: "omni.trellis",
    description: "Vault cloned from a remote",
    payloadSchema: schema(
      {
        vaultId: str("Newly created vault record ID"),
        remoteUrl: str("Source remote URL"),
        headSha: str("HEAD commit SHA after clone"),
        clonedAt: iso("Clone completion timestamp"),
      },
      ["vaultId", "remoteUrl"],
    ),
  },

  // Crystal (zero-fee funding)
  {
    name: "crystal.donation.received",
    source: "omni.crystal",
    description: "Donation payment completed via Stripe checkout",
    payloadSchema: schema(
      {
        donationId: str("Donation record ID"),
        donorId: str("Donor user ID"),
        amount: num("Donation amount in smallest currency unit"),
        currency: str("ISO 4217 currency code"),
      },
      ["donationId", "amount", "currency"],
    ),
  },
  {
    name: "crystal.sponsorship.created",
    source: "omni.crystal",
    description: "New sponsorship subscription started",
    payloadSchema: schema(
      {
        sponsorshipId: str("Sponsorship record ID"),
        sponsorId: str("Sponsor user ID"),
        tierId: str("Sponsorship tier ID"),
        amount: num("Sponsorship amount in smallest currency unit"),
        currency: str("ISO 4217 currency code"),
        frequency: str("Billing frequency (monthly, yearly)"),
      },
      ["sponsorshipId", "sponsorId", "amount", "currency"],
    ),
  },
  {
    name: "crystal.sponsorship.renewed",
    source: "omni.crystal",
    description: "Recurring sponsorship payment processed",
    payloadSchema: schema(
      {
        sponsorshipId: str("Sponsorship record ID"),
        sponsorId: str("Sponsor user ID"),
        amount: num("Renewal amount in smallest currency unit"),
        currency: str("ISO 4217 currency code"),
      },
      ["sponsorshipId", "amount", "currency"],
    ),
  },
  {
    name: "crystal.sponsorship.cancelled",
    source: "omni.crystal",
    description: "Sponsorship subscription cancelled",
    payloadSchema: schema(
      {
        sponsorshipId: str("Sponsorship record ID"),
        sponsorId: str("Sponsor user ID"),
        reason: str("Cancellation reason if provided"),
      },
      ["sponsorshipId", "sponsorId"],
    ),
  },
  {
    name: "crystal.payout.completed",
    source: "omni.crystal",
    description: "Payout to connected account completed",
    payloadSchema: schema(
      {
        payoutId: str("Stripe payout ID"),
        organizationId: str("Receiving organization ID"),
        amount: num("Payout amount in smallest currency unit"),
        currency: str("ISO 4217 currency code"),
      },
      ["payoutId", "organizationId", "amount", "currency"],
    ),
  },
];

/**
 * Seed known event schema catalog entries.
 * @param db - Drizzle database instance.
 * @param organizationId - Platform organization ID (owns all seeded schemas).
 */
// biome-ignore lint/suspicious/noExplicitAny: drizzle db instance type varies by driver
export async function seedEventSchemas(db: any, organizationId: string) {
  const allEvents = [
    ...publicEvents.map((e) => ({
      ...e,
      organizationId,
      visibility: "public" as const,
    })),
    ...privateEvents.map((e) => ({
      ...e,
      organizationId,
      visibility: "private" as const,
    })),
  ];

  await db
    .insert(eventSchemaTable)
    .values(allEvents)
    .onConflictDoUpdate({
      target: [
        eventSchemaTable.name,
        eventSchemaTable.version,
        eventSchemaTable.organizationId,
      ],
      set: {
        description: sql`excluded.description`,
        payloadSchema: sql`excluded.payload_schema`,
        source: sql`excluded.source`,
        visibility: sql`excluded.visibility`,
      },
    });
  // biome-ignore lint/suspicious/noConsole: Seed script logging
  console.log(`Seeded ${allEvents.length} event schema entries`);
}
