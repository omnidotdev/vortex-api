import { and, eq } from "drizzle-orm";

import { PLATFORM_ORG_ID } from "lib/config/env.config";
import { eventRoutingRuleTable, workflowTable } from "lib/db/schema";
import crystalBountyFunded from "./crystalBountyFunded.workflow.json";
import crystalDigitalPurchase from "./crystalDigitalPurchase.workflow.json";
import crystalDonationReceived from "./crystalDonationReceived.workflow.json";
import crystalSponsorshipCancelled from "./crystalSponsorshipCancelled.workflow.json";
import crystalSponsorshipCreated from "./crystalSponsorshipCreated.workflow.json";
import crystalSponsorshipPaymentFailed from "./crystalSponsorshipPaymentFailed.workflow.json";
import crystalSponsorshipRenewed from "./crystalSponsorshipRenewed.workflow.json";
import haloOrderConfirmed from "./haloOrderConfirmed.workflow.json";
import haloSubscriptionCanceled from "./haloSubscriptionCanceled.workflow.json";
import haloSubscriptionPaymentFailed from "./haloSubscriptionPaymentFailed.workflow.json";

/**
 * Fractal operator alerts for Omni staff: a project deletion held on final
 * backups that have not completed, and a failed backup. They route only to
 * fractal-staff-alert-send, which emails the platform workspace's owners and
 * admins, and the customer route (fractal-email-send) excludes them by type,
 * so a workspace never receives one
 */
export const FRACTAL_STAFF_ALERT_TYPES = [
  "fractal.project.deletion_held",
  "fractal.backup.failed",
] as const;

/**
 * Resolve the staff a Fractal staff alert goes to: the owners and admins of
 * the platform workspace, read from Gatekeeper with the same org-sync lookup
 * the customer notifications use. Throws (failing the run, which is retried)
 * when the roster cannot be read or names no one, so an alert is never dropped
 * silently
 */
const RESOLVE_STAFF_SOURCE = [
  "const { staffOrgId, gatekeeperApiUrl, orgSyncServiceToken } = input;",
  "if (!staffOrgId || !gatekeeperApiUrl || !orgSyncServiceToken) {",
  "  throw new Error('[fractal-staff-alert] staff lookup is not configured');",
  "}",
  "const res = await fetch(gatekeeperApiUrl + '/api/organization/members?orgId=' + encodeURIComponent(staffOrgId), {",
  "  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + orgSyncServiceToken }",
  "});",
  "if (!res.ok) throw new Error('[fractal-staff-alert] staff lookup failed: ' + res.status);",
  "const body = await res.json();",
  "const members = Array.isArray(body && body.data) ? body.data : [];",
  "// A member may hold several comma-separated roles",
  "const isStaff = (m) => String(m.role || '').split(',').some((r) => ['owner', 'admin'].includes(r.trim().toLowerCase()));",
  "const recipients = [...new Set(members.filter(isStaff).map((m) => String((m.user && m.user.email) || '').trim().toLowerCase()).filter(Boolean))];",
  "if (recipients.length === 0) throw new Error('[fractal-staff-alert] the platform workspace has no owner or admin with an email');",
  "console.log('[fractal-staff-alert] resolved ' + recipients.length + ' staff recipients');",
  "return { recipients };",
].join("\n");

/**
 * Render a Fractal staff alert once and send it to each staff recipient
 * through Herald.
 *
 * The idempotency key throttles as well as deduplicates: it is the same for
 * every send of the same alert on the same day (a held deletion's hold day,
 * counted from when the hold started, or a service's UTC day for a failed
 * backup), so a retried run, an operator restart re-raising a hold, or a
 * policy whose backups keep failing sends each recipient at most one email
 * a day. Herald writes the plain-text part from the html (every link kept as
 * `label (url)`) and refuses a suppressed address. A 429 or 5xx from Herald
 * fails the step so the run is retried; a refused address (4xx) is not
 */
const SEND_STAFF_ALERT_SOURCE = [
  "const { event, recipients, fractalAppUrl, emailRenderSecret, heraldUrl, heraldKey } = input;",
  "if (!recipients || recipients.length === 0) throw new Error('[fractal-staff-alert] no staff recipients');",
  "if (!fractalAppUrl || !emailRenderSecret || !heraldUrl || !heraldKey) {",
  "  throw new Error('[fractal-staff-alert] email is not configured');",
  "}",
  "const data = (event && event.data) || {};",
  "// Dashboard links are lowercase (Omni URL grammar: /@<workspace>/<project>)",
  "const segment = (value) => encodeURIComponent(String(value || '').trim().toLowerCase());",
  "const projectUrl = fractalAppUrl + '/@' + segment(data.workspace) + '/' + segment(data.project);",
  "const at = Date.parse(event.timestamp) || Date.now();",
  "const utcDay = new Date(at).toISOString().slice(0, 10);",
  "let templateId;",
  "let templateData;",
  "let alertKey;",
  "if (event.type === 'fractal.project.deletion_held') {",
  "  templateId = 'project-deletion-held';",
  "  templateData = { projectName: data.displayName || data.project, workspace: data.workspace, message: data.message, heldSince: data.heldSince, fractalUrl: projectUrl };",
  "  const since = Date.parse(data.heldSince);",
  "  const holdDay = Number.isFinite(since) ? 'day-' + Math.max(0, Math.floor((at - since) / 86400000)) : utcDay;",
  "  alertKey = [event.type, data.resourceId || data.project, data.deletionRequest || 'none', holdDay].join(':');",
  "} else if (event.type === 'fractal.backup.failed') {",
  "  templateId = 'backup-failed';",
  "  const fractalUrl = data.service ? projectUrl + '/services/' + segment(data.service) : projectUrl;",
  "  templateData = { serviceName: data.service, projectName: data.displayName || data.project, workspace: data.workspace, trigger: data.trigger, source: data.source, fractalUrl };",
  "  alertKey = [event.type, data.namespace, data.service || 'none', utcDay].join(':');",
  "} else {",
  "  return { sent: 0, reason: 'not a staff alert' };",
  "}",
  "const renderRes = await fetch(fractalAppUrl + '/api/email/render', {",
  "  method: 'POST',",
  "  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + emailRenderSecret },",
  "  body: JSON.stringify({ templateId, templateData })",
  "});",
  "if (!renderRes.ok) throw new Error('[fractal-staff-alert] render failed: ' + renderRes.status);",
  "const { html, subject } = await renderRes.json();",
  "// Fractal's branded sender on the DKIM-verified send.omni.dev domain",
  "const from = 'Fractal <fractal@send.omni.dev>';",
  "let sent = 0;",
  "let retryable = 0;",
  "for (const to of recipients) {",
  "  const res = await fetch(heraldUrl + '/messages', {",
  "    method: 'POST',",
  "    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + heraldKey },",
  "    body: JSON.stringify({ to, from, subject, html, idempotencyKey: alertKey + ':' + to })",
  "  });",
  "  if (res.ok) {",
  "    sent++;",
  "    continue;",
  "  }",
  "  const refusal = await res.json().catch(() => ({}));",
  "  console.error('[fractal-staff-alert] herald refused a send: ' + res.status + ' ' + (refusal.code || ''));",
  "  if (res.status === 429 || res.status >= 500) retryable++;",
  "}",
  "if (retryable > 0) throw new Error('[fractal-staff-alert] ' + retryable + ' sends failed, retrying');",
  "return { sent };",
].join("\n");

/**
 * System event-triggered workflow definitions seeded on startup.
 * These run under the platform organization and are triggered by CloudEvents
 * routed through the event routing rule table.
 */
export const eventWorkflows = [
  {
    name: "gatekeeper-email-send",
    description:
      "Render and send transactional emails triggered by Gatekeeper email events",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "2m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "Email Requested",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            config: {
              pattern: "gatekeeper.email.*",
              source: "omni.gatekeeper",
            },
          },
          next: "check-suppression",
        },
        {
          id: "check-suppression",
          type: "code",
          name: "Check Suppression List",
          position: { x: 0, y: 100 },
          code: {
            sandbox: "worker",
            inputs: {
              to: "{{ steps['trigger'].output.event.data.to }}",
              templateId: "{{ steps['trigger'].output.event.data.templateId }}",
              templateData:
                "{{ steps['trigger'].output.event.data.templateData }}",
              senderAddress:
                "{{ steps['trigger'].output.event.data.senderAddress }}",
            },
            source:
              "const { to, templateId, templateData, senderAddress } = input;\nreturn { suppressed: false, to, templateId, templateData, senderAddress };",
          },
          next: "check-not-suppressed",
        },
        {
          id: "check-not-suppressed",
          type: "condition",
          name: "Suppressed?",
          position: { x: 0, y: 200 },
          condition: {
            expression:
              "{{ steps['check-suppression'].output.suppressed === true }}",
            trueBranch: "end-suppressed",
            falseBranch: "render",
          },
        },
        {
          id: "render",
          type: "code",
          name: "Render Email Template",
          position: { x: 0, y: 300 },
          code: {
            sandbox: "worker",
            inputs: {
              templateId: "{{ steps['check-suppression'].output.templateId }}",
              templateData:
                "{{ steps['check-suppression'].output.templateData }}",
              gatekeeperApiUrl: "{{ env.AUTH_API_URL }}",
              emailRenderSecret: "{{ env.EMAIL_RENDER_SECRET }}",
            },
            source:
              "const { templateId, templateData, gatekeeperApiUrl, emailRenderSecret } = input;\nconst res = await fetch(`${gatekeeperApiUrl}/api/email/render`, {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n    'Authorization': `Bearer ${emailRenderSecret}`\n  },\n  body: JSON.stringify({ templateId, templateData })\n});\nif (!res.ok) throw new Error(`Render failed: ${res.status}`);\nconst json = await res.json();\nreturn { html: json.html, subject: json.subject };",
          },
          next: "send",
        },
        {
          id: "send",
          type: "code",
          name: "Send via Herald",
          position: { x: 0, y: 400 },
          code: {
            sandbox: "worker",
            inputs: {
              to: "{{ steps['check-suppression'].output.to }}",
              senderAddress:
                "{{ steps['check-suppression'].output.senderAddress }}",
              html: "{{ steps.render.output.html }}",
              subject: "{{ steps.render.output.subject }}",
              heraldUrl: "{{ env.HERALD_API_URL }}",
              heraldKey: "{{ env.HERALD_API_KEY }}",
              heraldSender: "{{ env.HERALD_SENDER_EMAIL_ADDRESS }}",
            },
            source:
              // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow script source, run later with its own template literals
              "const { to, senderAddress, html, subject, heraldUrl, heraldKey, heraldSender } = input;\nif (!heraldUrl || !heraldKey) throw new Error('Herald not configured');\nconst from = senderAddress || heraldSender || 'noreply@send.omni.dev';\nconst res = await fetch(`${heraldUrl}/messages`, {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n    'Authorization': `Bearer ${heraldKey}`\n  },\n  body: JSON.stringify({ to, from, subject, html })\n});\nif (!res.ok) { const b = await res.text().catch(() => ''); throw new Error(`Herald failed: ${res.status} ${b}`); }\nconst json = await res.json();\nreturn { messageId: json.id };",
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 500 },
          stop: {
            status: "success",
            reason: "Email sent successfully",
          },
        },
        {
          id: "end-suppressed",
          type: "stop",
          name: "Email Suppressed",
          position: { x: 200, y: 300 },
          stop: {
            status: "success",
            reason: "Email suppressed",
          },
        },
      ],
    },
    routes: [
      {
        typePattern: "gatekeeper.email.*",
        sourcePattern: "omni.gatekeeper",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "gatekeeper-user-to-mantle",
    description: "Link newly created Gatekeeper users to Mantle person records",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "5m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "User Created",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            config: {
              pattern: "gatekeeper.user.created",
              source: "omni.gatekeeper",
            },
          },
          next: "query-mantle",
        },
        {
          id: "query-mantle",
          type: "code",
          name: "Query Mantle for Person",
          position: { x: 0, y: 100 },
          code: {
            sandbox: "worker",
            inputs: {
              email: "{{ steps['trigger'].output.event.data.email }}",
              organizationId:
                "{{ steps['trigger'].output.event.data.organizationId }}",
              mantleApiUrl: "{{ env.MANTLE_API_URL }}",
              mantleServiceKey: "{{ env.MANTLE_SERVICE_KEY }}",
            },
            source:
              "const { email, organizationId, mantleApiUrl, mantleServiceKey } = input;\nconst res = await fetch(mantleApiUrl, {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n    'x-service-key': mantleServiceKey\n  },\n  body: JSON.stringify({\n    query: `query FindPerson($orgId: String!, $email: String!) {\n      people(condition: { organizationId: $orgId }, filter: { emails: { contains: [$email] } }) {\n        nodes {\n          rowId\n          firstName\n        }\n      }\n    }`,\n    variables: { orgId: organizationId, email }\n  })\n});\nconst json = await res.json();\nconst nodes = json.data?.people?.nodes ?? [];\nreturn { person: nodes[0] ?? null, email, organizationId };",
          },
          next: "check-exists",
        },
        {
          id: "check-exists",
          type: "condition",
          name: "Person Exists?",
          position: { x: 0, y: 200 },
          condition: {
            expression: "{{ steps['query-mantle'].output.person !== null }}",
            trueBranch: "link-person",
            falseBranch: "create-person",
          },
        },
        {
          id: "link-person",
          type: "code",
          name: "Link Existing Person",
          position: { x: -200, y: 300 },
          code: {
            sandbox: "worker",
            inputs: {
              personRowId: "{{ steps.query-mantle.output.person.rowId }}",
              userId: "{{ steps['trigger'].output.event.data.userId }}",
              mantleApiUrl: "{{ env.MANTLE_API_URL }}",
              mantleServiceKey: "{{ env.MANTLE_SERVICE_KEY }}",
            },
            source:
              "const { personRowId, userId, mantleApiUrl, mantleServiceKey } = input;\nconst res = await fetch(mantleApiUrl, {\n  method: 'POST',\n  headers: {\n    'Content-Type': 'application/json',\n    'x-service-key': mantleServiceKey\n  },\n  body: JSON.stringify({\n    query: `mutation CreatePersonExternalLink($input: CreatePersonExternalLinkInput!) {\n      createPersonExternalLink(input: $input) {\n        personExternalLink {\n          rowId\n          provider\n          externalId\n        }\n      }\n    }`,\n    variables: {\n      input: {\n        personExternalLink: {\n          personId: personRowId,\n          provider: 'gatekeeper',\n          externalId: userId\n        }\n      }\n    }\n  })\n});\nconst json = await res.json();\nreturn { linked: json.data?.createPersonExternalLink?.personExternalLink ?? null };",
          },
          next: "end",
        },
        {
          id: "create-person",
          type: "code",
          name: "Create Person and Link",
          position: { x: 200, y: 300 },
          code: {
            sandbox: "worker",
            inputs: {
              email: "{{ steps.query-mantle.output.email }}",
              organizationId: "{{ steps.query-mantle.output.organizationId }}",
              userId: "{{ steps['trigger'].output.event.data.userId }}",
              mantleApiUrl: "{{ env.MANTLE_API_URL }}",
              mantleServiceKey: "{{ env.MANTLE_SERVICE_KEY }}",
            },
            source:
              "const { email, organizationId, userId, mantleApiUrl, mantleServiceKey } = input;\nconst firstName = email.split('@')[0];\nconst headers = {\n  'Content-Type': 'application/json',\n  'x-service-key': mantleServiceKey\n};\nconst createRes = await fetch(mantleApiUrl, {\n  method: 'POST',\n  headers,\n  body: JSON.stringify({\n    query: `mutation CreatePerson($inp: CreatePersonInput!) {\n      createPerson(input: $inp) {\n        person {\n          rowId\n        }\n      }\n    }`,\n    variables: {\n      inp: {\n        person: {\n          firstName,\n          lastName: '',\n          emails: [email],\n          organizationId\n        }\n      }\n    }\n  })\n});\nconst createJson = await createRes.json();\nconst personId = createJson.data?.createPerson?.person?.rowId;\nif (!personId) throw new Error('Failed to create person');\nconst linkRes = await fetch(mantleApiUrl, {\n  method: 'POST',\n  headers,\n  body: JSON.stringify({\n    query: `mutation CreatePersonExternalLink($inp: CreatePersonExternalLinkInput!) {\n      createPersonExternalLink(input: $inp) {\n        personExternalLink {\n          rowId\n          provider\n          externalId\n        }\n      }\n    }`,\n    variables: {\n      inp: {\n        personExternalLink: {\n          personId,\n          provider: 'gatekeeper',\n          externalId: userId\n        }\n      }\n    }\n  })\n});\nconst linkJson = await linkRes.json();\nreturn { person: { rowId: personId }, linked: linkJson.data?.createPersonExternalLink?.personExternalLink ?? null };",
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 400 },
          stop: {
            status: "success",
            reason: "Gatekeeper user linked to Mantle person",
          },
        },
      ],
    },
    routes: [
      {
        typePattern: "gatekeeper.user.created",
        sourcePattern: "omni.gatekeeper",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "fractal-email-send",
    description:
      "Send email notifications for Fractal service lifecycle events (build failed, service crashed, resource warnings, custom domain ownership warnings)",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "2m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "Fractal Event",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            config: {
              pattern: "fractal.*",
              source: "omni.fractal",
            },
          },
          next: "resolve-members",
        },
        {
          id: "resolve-members",
          type: "code",
          name: "Resolve Workspace Members",
          position: { x: 0, y: 100 },
          code: {
            // Trusted platform-org system workflow: run in-process to avoid the
            // Bun Worker churn that segfaults the worker under load. Gated to
            // the platform org by the worker; non-platform orgs get "worker".
            sandbox: "native",
            inputs: {
              owner: "{{ steps['trigger'].output.event.data.owner }}",
              gatekeeperApiUrl: "{{ env.AUTH_API_URL }}",
              orgSyncServiceToken: "{{ env.ORG_SYNC_SERVICE_TOKEN }}",
            },
            source:
              "const { owner, gatekeeperApiUrl, orgSyncServiceToken } = input;\nconst orgRes = await fetch(`${gatekeeperApiUrl}/api/organization/by-slug/${owner}`, {\n  headers: { 'Content-Type': 'application/json' }\n});\nif (!orgRes.ok) {\n  console.error(`[fractal-email] org lookup failed for ${owner}: ${orgRes.status}`);\n  return { recipients: [] };\n}\nconst org = await orgRes.json();\nconst membersRes = await fetch(`${gatekeeperApiUrl}/api/organization/members?orgId=${org.id}`, {\n  headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${orgSyncServiceToken}` }\n});\nif (!membersRes.ok) {\n  console.error(`[fractal-email] members lookup failed for org ${org.id}: ${membersRes.status}`);\n  return { recipients: [] };\n}\nconst { data: members } = await membersRes.json();\nconsole.log(`[fractal-email] resolved ${members.length} recipients for ${owner}`);\nreturn { recipients: members.map(m => m.user.email) };",
          },
          next: "send-emails",
        },
        {
          id: "send-emails",
          type: "code",
          name: "Send Notification Emails",
          position: { x: 0, y: 200 },
          code: {
            // Trusted platform-org system workflow: in-process (see above).
            sandbox: "native",
            inputs: {
              recipients: "{{ steps['resolve-members'].output.recipients }}",
              eventType: "{{ steps['trigger'].output.event.type }}",
              service: "{{ steps['trigger'].output.event.data.service }}",
              project: "{{ steps['trigger'].output.event.data.project }}",
              owner: "{{ steps['trigger'].output.event.data.owner }}",
              phase: "{{ steps['trigger'].output.event.data.phase }}",
              image: "{{ steps['trigger'].output.event.data.image }}",
              commit: "{{ steps['trigger'].output.event.data.commit }}",
              memory_limit:
                "{{ steps['trigger'].output.event.data.memory_limit }}",
              memory_usage:
                "{{ steps['trigger'].output.event.data.memory_usage }}",
              domain: "{{ steps['trigger'].output.event.data.domain }}",
              deadline: "{{ steps['trigger'].output.event.data.deadline }}",
              fractalAppUrl: "{{ env.FRACTAL_APP_URL }}",
              emailRenderSecret: "{{ env.EMAIL_RENDER_SECRET }}",
              heraldUrl: "{{ env.HERALD_API_URL }}",
              heraldKey: "{{ env.HERALD_API_KEY }}",
              heraldSender: "{{ env.HERALD_SENDER_EMAIL_ADDRESS }}",
              senderAddress: "{{ env.SENDER_EMAIL_ADDRESS }}",
              vortexApiUrl: "{{ env.VORTEX_API_URL }}",
              vortexApiKey: "{{ env.VORTEX_API_KEY }}",
            },
            source:
              "const { recipients, eventType, service, project, owner, phase, image, commit, memory_limit, memory_usage, domain, deadline, fractalAppUrl, emailRenderSecret, heraldUrl, heraldKey, heraldSender, senderAddress, vortexApiUrl, vortexApiKey } = input;\nif (!recipients || recipients.length === 0) return { sent: 0 };\nif (!heraldUrl || !heraldKey) {\n  console.error('[fractal-email] Herald not configured');\n  return { sent: 0, reason: 'no-email-provider' };\n}\n\nlet templateId;\nif (eventType.includes('build.failed')) templateId = 'build-failed';\nelse if (eventType.includes('service.crashed')) templateId = 'service-crashed';\nelse if (eventType.includes('service.resource_warning')) templateId = 'resource-warning';\nelse if (eventType.includes('domain.verification_failing')) templateId = 'domain-verification-failing';\nelse if (eventType.includes('domain.released')) templateId = 'domain-released';\nelse return { sent: 0, reason: 'unknown event type' };\n\n// Fractal's service page lives at /@<workspace>/<project>/services/<service> (Omni URL grammar)\nconst fractalUrl = `${fractalAppUrl}/@${encodeURIComponent(String(owner).toLowerCase())}/${encodeURIComponent(project)}/services/${encodeURIComponent(service)}`;\nconst templateData = { serviceName: service, projectName: project, commitSha: commit, fractalUrl, imageTag: image?.split(':').pop() };\nif (memory_limit) templateData.memoryLimit = memory_limit;\nif (memory_usage) templateData.memoryUsage = memory_usage;\nif (domain) templateData.domain = domain;\nif (deadline) templateData.deadline = deadline;\n\n// Fractal notifications send from a dedicated, branded Fractal sender on the\n// DKIM-verified send.omni.dev domain, NOT the shared HERALD_SENDER_EMAIL_ADDRESS\n// (orders@) that other vortex workflows use. Herald's /messages accepts an\n// RFC 5322 name-addr, so the display name renders in the header while the bare\n// address passes the domain gate.\nconst from = 'Fractal <fractal@send.omni.dev>';\nlet sent = 0;\nfor (const email of recipients) {\n  const suppRes = await fetch(vortexApiUrl, {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${vortexApiKey}` },\n    body: JSON.stringify({ query: `query($email:String!){emailSuppressions(condition:{email:$email}){totalCount}}`, variables: { email } })\n  });\n  const suppJson = await suppRes.json().catch(() => ({}));\n  if ((suppJson.data?.emailSuppressions?.totalCount ?? 0) > 0) continue;\n\n  const renderRes = await fetch(`${fractalAppUrl}/api/email/render`, {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${emailRenderSecret}` },\n    body: JSON.stringify({ templateId, templateData })\n  });\n  if (!renderRes.ok) {\n    const body = await renderRes.text().catch(() => '');\n    console.error(`[fractal-email] render failed for ${email}: ${renderRes.status} ${body}`);\n    continue;\n  }\n  const { html, subject } = await renderRes.json();\n\n  const sendRes = await fetch(`${heraldUrl}/messages`, {\n    method: 'POST',\n    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${heraldKey}` },\n    body: JSON.stringify({ to: email, from, subject, html, idempotencyKey: `${eventType}:${service}:${commit || phase || 'na'}:${email}` })\n  });\n  if (!sendRes.ok) {\n    const body = await sendRes.text().catch(() => '');\n    console.error(`[fractal-email] herald failed for ${email}: ${sendRes.status} ${body}`);\n    continue;\n  }\n  sent++;\n}\nreturn { sent };",
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 300 },
          stop: {
            status: "success",
            reason: "Fractal notification emails processed",
          },
        },
      ],
    },
    routes: [
      {
        typePattern: "fractal.*",
        sourcePattern: "omni.fractal",
        priority: 10,
        // Route only owner-carrying fractal events that have an email template:
        // build.failed, service.crashed, service.resource_warning. Owner-less
        // events (service.reconciled, rebuild_triggered, backup.*) can never
        // resolve a recipient, and deploy.succeeded is routine success with no
        // template (it 400d Herald on every deploy), so both are filtered out
        // here to avoid spawning a workflow run per event (a firehose that
        // crashed the worker). Staff alerts are excluded by type as well, so
        // one never reaches a workspace even if it carried an owner
        celCondition: [
          'has(event.data.owner) && event.data.owner != ""',
          'event.type != "fractal.deploy.succeeded"',
          ...FRACTAL_STAFF_ALERT_TYPES.map((type) => `event.type != "${type}"`),
        ].join(" && "),
      },
    ],
  },
  {
    name: "fractal-staff-alert-send",
    description:
      "Email Omni staff (the platform workspace's owners and admins) when a Fractal project deletion is held on its final backups or a backup fails. Never emails the workspace",
    definition: {
      version: "1.0",
      executor: "temporal",
      settings: {
        timeout: "2m",
        retryPolicy: {
          maxAttempts: 3,
          backoffCoefficient: 2,
          initialInterval: "1s",
          maxInterval: "30s",
        },
      },
      edges: [],
      steps: [
        {
          id: "trigger",
          type: "trigger",
          name: "Fractal Staff Alert",
          position: { x: 0, y: 0 },
          trigger: {
            type: "event",
            // The routes below narrow this to FRACTAL_STAFF_ALERT_TYPES
            config: {
              pattern: "fractal.*",
              source: "omni.fractal",
            },
          },
          next: "resolve-staff",
        },
        {
          id: "resolve-staff",
          type: "code",
          name: "Resolve Omni Staff",
          position: { x: 0, y: 100 },
          code: {
            // Trusted platform-org system workflow: in-process, like
            // fractal-email-send
            sandbox: "native",
            inputs: {
              // The platform workspace this workflow is seeded under
              staffOrgId: PLATFORM_ORG_ID ?? "",
              gatekeeperApiUrl: "{{ env.AUTH_API_URL }}",
              orgSyncServiceToken: "{{ env.ORG_SYNC_SERVICE_TOKEN }}",
            },
            source: RESOLVE_STAFF_SOURCE,
          },
          next: "send-alert",
        },
        {
          id: "send-alert",
          type: "code",
          name: "Send Staff Alert",
          position: { x: 0, y: 200 },
          code: {
            sandbox: "native",
            inputs: {
              event: "{{ steps['trigger'].output.event }}",
              recipients: "{{ steps['resolve-staff'].output.recipients }}",
              fractalAppUrl: "{{ env.FRACTAL_APP_URL }}",
              emailRenderSecret: "{{ env.EMAIL_RENDER_SECRET }}",
              heraldUrl: "{{ env.HERALD_API_URL }}",
              heraldKey: "{{ env.HERALD_API_KEY }}",
            },
            source: SEND_STAFF_ALERT_SOURCE,
          },
          next: "end",
        },
        {
          id: "end",
          type: "stop",
          name: "Workflow Complete",
          position: { x: 0, y: 300 },
          stop: {
            status: "success",
            reason: "Fractal staff alert processed",
          },
        },
      ],
    },
    // Only alerts that name the project's workspace can link its dashboard
    // page; the operator sets both on every staff alert it can place
    routes: FRACTAL_STAFF_ALERT_TYPES.map((typePattern) => ({
      typePattern,
      sourcePattern: "omni.fractal",
      priority: 10,
      celCondition:
        'has(event.data.workspace) && event.data.workspace != "" && has(event.data.project) && event.data.project != ""',
    })),
  },
  {
    name: "halo-order-confirmed",
    description:
      "Send buyer receipt and seller notification emails when a Halo order is confirmed",
    // Imported JSON definition (canonical, verified in prod). Cast to match the
    // inline literal entries above; the seed only reads `.edges`, `.steps`, and
    // `.executor` off it.
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: haloOrderConfirmed as any,
    routes: [
      {
        typePattern: "halo.order.confirmed",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "halo-subscription-payment-failed",
    description:
      "Notify a Halo storefront subscriber to update their payment method when a renewal payment fails",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: haloSubscriptionPaymentFailed as any,
    routes: [
      {
        typePattern: "halo.subscription.payment_failed",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "halo-subscription-canceled",
    description:
      "Send a Halo storefront subscriber a cancellation confirmation when their subscription is canceled",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: haloSubscriptionCanceled as any,
    routes: [
      {
        typePattern: "halo.subscription.canceled",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-donation-received",
    description:
      "Send a donor receipt and a creator notification when a Crystal donation is received",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalDonationReceived as any,
    routes: [
      {
        typePattern: "crystal.donation.received",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-digital-purchase",
    description:
      "Send a buyer receipt (with download link) and a creator sale notice for a Crystal digital-product purchase",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalDigitalPurchase as any,
    routes: [
      {
        typePattern: "crystal.digital_product.purchased",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-created",
    description:
      "Send a sponsor receipt and a creator notification when a Crystal sponsorship is created",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipCreated as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.created",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-renewed",
    description: "Send a sponsor receipt when a Crystal sponsorship renews",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipRenewed as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.renewed",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-cancelled",
    description:
      "Send a sponsor a cancellation confirmation when a Crystal sponsorship is cancelled",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipCancelled as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.cancelled",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-sponsorship-payment-failed",
    description:
      "Send a sponsor an action-required dunning notice when a Crystal sponsorship payment fails",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalSponsorshipPaymentFailed as any,
    routes: [
      {
        typePattern: "crystal.sponsorship.payment_failed",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
  {
    name: "crystal-bounty-funded",
    description:
      "Send a funder receipt and a creator notification when a Crystal bounty is funded",
    // biome-ignore lint/suspicious/noExplicitAny: imported JSON definition shape differs from inline literals
    definition: crystalBountyFunded as any,
    routes: [
      {
        typePattern: "crystal.bounty.funded",
        sourcePattern: "omni.crystal",
        priority: 10,
        celCondition: null,
      },
    ],
  },
];

/**
 * Seed system event-triggered workflows and their routing rules for the platform organization.
 * Idempotent: finds by name + organizationId, inserts if missing, updates if present.
 */
async function seedEventWorkflows(
  // biome-ignore lint/suspicious/noExplicitAny: drizzle db instance type varies by driver
  db: any,
  organizationId: string,
) {
  let seeded = 0;

  for (const wf of eventWorkflows) {
    const { routes, ...workflowData } = wf;

    // Auto-generate edges from step `next` fields if edges array is empty
    if (
      workflowData.definition.edges.length === 0 &&
      workflowData.definition.steps.length > 0
    ) {
      const edges: { source: string; target: string }[] = [];
      for (const step of workflowData.definition.steps) {
        const next = (step as Record<string, unknown>).next as
          | string
          | string[]
          | undefined;
        if (typeof next === "string") {
          edges.push({ source: step.id, target: next });
        } else if (Array.isArray(next)) {
          for (const target of next) {
            edges.push({ source: step.id, target });
          }
        }
        // Condition steps: trueBranch / falseBranch
        const condition = (step as Record<string, unknown>).condition as
          | { trueBranch?: string; falseBranch?: string }
          | undefined;
        if (condition?.trueBranch) {
          edges.push({
            source: step.id,
            target: condition.trueBranch,
            ...({ sourceHandle: "true" } as Record<string, string>),
          });
        }
        if (condition?.falseBranch) {
          edges.push({
            source: step.id,
            target: condition.falseBranch,
            ...({ sourceHandle: "false" } as Record<string, string>),
          });
        }
      }
      (workflowData.definition as { edges: typeof edges }).edges = edges;
    }

    const existing = await db.query.workflowTable.findFirst({
      where: and(
        eq(workflowTable.name, workflowData.name),
        eq(workflowTable.organizationId, organizationId),
      ),
      columns: { id: true },
    });

    let workflowId: string;

    if (existing) {
      await db
        .update(workflowTable)
        .set({
          definition: workflowData.definition,
          description: workflowData.description,
          isActive: true,
          executor:
            (workflowData.definition as { executor?: string }).executor ??
            "temporal",
        })
        .where(eq(workflowTable.id, existing.id));

      workflowId = existing.id;
    } else {
      const [inserted] = await db
        .insert(workflowTable)
        .values({
          ...workflowData,
          organizationId,
          isActive: true,
          executor:
            (workflowData.definition as { executor?: string }).executor ??
            "temporal",
        })
        .returning({ id: workflowTable.id });

      workflowId = inserted.id;
    }

    // Upsert routing rules
    for (const route of routes) {
      const existingRule = await db.query.eventRoutingRuleTable.findFirst({
        where: and(
          eq(eventRoutingRuleTable.workflowId, workflowId),
          eq(eventRoutingRuleTable.typePattern, route.typePattern),
          eq(eventRoutingRuleTable.organizationId, organizationId),
        ),
        columns: { id: true },
      });

      if (existingRule) {
        await db
          .update(eventRoutingRuleTable)
          .set({
            sourcePattern: route.sourcePattern,
            priority: route.priority,
            celCondition: route.celCondition,
            enabled: true,
          })
          .where(eq(eventRoutingRuleTable.id, existingRule.id));
      } else {
        await db.insert(eventRoutingRuleTable).values({
          workflowId,
          organizationId,
          typePattern: route.typePattern,
          sourcePattern: route.sourcePattern,
          priority: route.priority,
          celCondition: route.celCondition,
          enabled: true,
        });
      }
    }

    seeded++;
  }

  // biome-ignore lint/suspicious/noConsole: Seed script logging
  console.log(`Seeded ${seeded} event workflows`);
}

export default seedEventWorkflows;
