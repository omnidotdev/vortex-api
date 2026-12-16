import { describe, expect, it } from "bun:test";

import { eventWorkflows } from "lib/db/seeds/eventWorkflows.seed";
import { HTML_RENDERER_SOURCE } from "lib/email/htmlRenderer";
import submissionFailed from "../lib/db/seeds/haloFulfillmentSubmissionFailed.workflow.json";

type Wf = {
  executor: string;
  edges: Array<{ source: string; target: string; sourceHandle?: string }>;
  steps: Array<Record<string, unknown>>;
};

const wf = submissionFailed as Wf;

const stepById = (id: string) =>
  wf.steps.find((s) => s.id === id) as Record<string, unknown>;

const runBuild = (data: Record<string, unknown>) => {
  const step = stepById("build-emails") as { code: { source: string } };
  return new Function("input", `${HTML_RENDERER_SOURCE}\n${step.code.source}`)({
    d: data,
  }) as {
    ownerEmail: string;
    ownerSubject: string;
    ownerHtml: string;
    shouldSend: boolean;
  };
};

/** A failed supplier submission as halo-api emits it from the payment path */
const failed = {
  orderId: "o1",
  orderNumber: "#1001",
  storeId: "s1",
  storeName: "Aerial Biotechnics",
  provider: "supliful",
  reason: "error",
  held: false,
  message:
    "The supplier did not take the order. Check its SKUs and shipping address, then send it again.",
  trigger: "payment",
  recipientEmail: "owner@aerial.test",
  detail: null,
};

describe("halo fulfillment submission failed workflow", () => {
  it("triggers on halo.fulfillment.submission_failed from omni.halo, on hatchet", () => {
    const trigger = stepById("trigger") as {
      trigger: { config: { pattern: string; source: string } };
    };
    expect(trigger.trigger.config.pattern).toBe(
      "halo.fulfillment.submission_failed",
    );
    expect(trigger.trigger.config.source).toBe("omni.halo");
    expect(wf.executor).toBe("hatchet");
  });

  it("is seeded with the HTML renderer, in the native sandbox", () => {
    const seeded = eventWorkflows.find(
      (w) => w.name === "halo-fulfillment-submission-failed",
    );
    if (!seeded) throw new Error("workflow not seeded");
    const build = (
      seeded.definition as {
        steps: Array<{
          id: string;
          code?: { source: string; sandbox: string };
        }>;
      }
    ).steps.find((s) => s.id === "build-emails");
    expect(build?.code?.source.startsWith(HTML_RENDERER_SOURCE)).toBe(true);
    expect(build?.code?.sandbox).toBe("native");
  });

  it("flattens the subject to one line", () => {
    const out = runBuild({ ...failed, orderNumber: "#1\r\nBcc: x@evil.test" });
    expect(out.ownerSubject).toBe(
      "Action needed: order #1 Bcc: x@evil.test was not sent to your supplier",
    );
  });

  it("is seeded with a route for the event", () => {
    const seeded = eventWorkflows.find(
      (w) => w.name === "halo-fulfillment-submission-failed",
    );
    expect(seeded).toBeDefined();
    expect(seeded?.routes).toEqual([
      {
        typePattern: "halo.fulfillment.submission_failed",
        sourcePattern: "omni.halo",
        priority: 10,
        celCondition: null,
      },
    ]);
  });

  it("gates the send with the comparison outside the braces", () => {
    const cond = stepById("check-owner") as {
      condition: {
        expression: string;
        trueBranch: string;
        falseBranch: string;
      };
    };
    // The DSL executor reads everything between {{ }} as one path, so a
    // comparison inside the braces would always be false
    expect(cond.condition.expression).toBe(
      "{{steps['build-emails'].output.shouldSend}} === true",
    );
    expect(cond.condition.trueBranch).toBe("send-owner");
    expect(cond.condition.falseBranch).toBe("end");
    expect(wf.edges).toContainEqual({
      source: "check-owner",
      target: "send-owner",
      sourceHandle: "true",
    });
    expect(wf.edges).toContainEqual({
      source: "check-owner",
      target: "end",
      sourceHandle: "false",
    });
  });

  it("sends the built email to the built recipient, as trusted HTML", () => {
    const send = stepById("send-owner") as {
      email: {
        to: string;
        subject: string;
        body: string;
        contentType: string;
        trustedHtml?: boolean;
      };
    };
    expect(send.email.trustedHtml).toBe(true);
    expect(send.email.to).toBe("{{steps['build-emails'].output.ownerEmail}}");
    expect(send.email.subject).toBe(
      "{{steps['build-emails'].output.ownerSubject}}",
    );
    expect(send.email.body).toBe("{{steps['build-emails'].output.ownerHtml}}");
    expect(send.email.contentType).toBe("html");
  });

  it("tells the owner the order was not sent, with the guidance", () => {
    const out = runBuild(failed);
    expect(out.shouldSend).toBe(true);
    expect(out.ownerEmail).toBe("owner@aerial.test");
    expect(out.ownerSubject).toBe(
      "Action needed: order #1001 was not sent to your supplier",
    );
    expect(out.ownerHtml).toContain("Aerial Biotechnics");
    expect(out.ownerHtml).toContain("<strong>#1001</strong>");
    expect(out.ownerHtml).toContain(
      "The supplier did not take the order. Check its SKUs and shipping address, then send it again.",
    );
    expect(out.ownerHtml).toContain("Halo admin");
    expect(out.ownerHtml).toContain("send it to the supplier again");
    expect(out.ownerHtml).not.toContain("undefined");
    expect(out.ownerHtml).not.toContain("null");
  });

  it("says the order is on hold when Halo held it", () => {
    const out = runBuild({
      ...failed,
      reason: "destination_not_allowed",
      held: true,
      message:
        "This store does not ship to the order's address. Correct the address or refund the order.",
    });
    expect(out.ownerSubject).toBe("Action needed: order #1001 is on hold");
    expect(out.ownerHtml).toContain("on hold");
    expect(out.ownerHtml).toContain(
      "This store does not ship to the order&#39;s address.",
    );
  });

  it("escapes every interpolated value", () => {
    const out = runBuild({
      ...failed,
      orderNumber: "<img src=x onerror=1>",
      storeName: "<b>Store</b>",
      message: "<script>alert(1)</script>",
    });
    expect(out.ownerHtml).not.toContain("<script>");
    expect(out.ownerHtml).not.toContain("<b>Store</b>");
    expect(out.ownerHtml).not.toContain("<img");
    expect(out.ownerHtml).toContain("&lt;script&gt;");
    expect(out.ownerHtml).toContain("&lt;b&gt;Store&lt;/b&gt;");
  });

  it("shows Halo's detail under the message when present", () => {
    const out = runBuild({
      ...failed,
      detail:
        "SKU JTP7ADWC matches no Supliful product; map the variant to its Supliful product",
    });
    expect(out.ownerHtml).toContain(
      "Details: SKU JTP7ADWC matches no Supliful product; map the variant to its Supliful product",
    );
    expect(
      out.ownerHtml.indexOf("The supplier did not take the order"),
    ).toBeLessThan(out.ownerHtml.indexOf("Details:"));
    expect(runBuild({ ...failed, detail: null }).ownerHtml).not.toContain(
      "Details:",
    );
    expect(
      runBuild({ ...failed, detail: "<script>x</script>" }).ownerHtml,
    ).toContain("Details: &lt;script&gt;x&lt;/script&gt;");
  });

  it("skips a resend, whose result the admin already sees", () => {
    const out = runBuild({ ...failed, trigger: "resend" });
    expect(out.shouldSend).toBe(false);
  });

  it("skips when the store has no recipient", () => {
    expect(runBuild({ ...failed, recipientEmail: null }).shouldSend).toBe(
      false,
    );
    expect(runBuild({ ...failed, recipientEmail: "" }).shouldSend).toBe(false);
  });

  it("skips a recipient that is not one plain email", () => {
    for (const recipientEmail of [
      "a@b.test, c@d.test",
      "owner@aerial.test'><script>x</script>",
      "not-an-email",
    ]) {
      const out = runBuild({ ...failed, recipientEmail });
      expect(out.shouldSend).toBe(false);
      expect(out.ownerEmail).toBe("");
    }
  });

  it("reads cleanly without the optional details", () => {
    const out = runBuild({
      orderId: "o1",
      storeId: "s1",
      held: false,
      trigger: "payment",
      recipientEmail: "owner@aerial.test",
    });
    expect(out.shouldSend).toBe(true);
    expect(out.ownerSubject).toBe(
      "Action needed: an order was not sent to your supplier",
    );
    expect(out.ownerHtml).not.toContain("undefined");
    expect(out.ownerHtml).not.toContain("null");
  });
});
