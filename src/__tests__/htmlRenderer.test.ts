import { describe, expect, it } from "bun:test";

import { eventWorkflows } from "lib/db/seeds/eventWorkflows.seed";
import { HTML_RENDERER_SOURCE, withHtmlRenderer } from "lib/email/htmlRenderer";

/** Run a snippet with the renderer in scope, as a seeded code step does */
const run = (body: string, input: unknown = {}) =>
  new Function("input", `${HTML_RENDERER_SOURCE}\n${body}`)(input);

describe("email HTML renderer", () => {
  it("escapes every interpolated value by default", () => {
    expect(
      run("return String(html`<p title='${input.v}'>${input.v}</p>`);", {
        v: `<img src=x onerror=alert(1)>"'&\``,
      }),
    ).toBe(
      "<p title='&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&#96;'>&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&#96;</p>",
    );
  });

  it("inserts nested fragments and arrays of them as built", () => {
    expect(
      run(
        "return String(html`<ul>${input.items.map((i) => html`<li>${i}</li>`)}</ul>`);",
        { items: ["a", "<b>"] },
      ),
    ).toBe("<ul><li>a</li><li>&lt;b&gt;</li></ul>");
  });

  it("renders null, undefined, and false as nothing, and numbers as text", () => {
    expect(
      run("return String(html`${null}${undefined}${false}${0}${2}`);"),
    ).toBe("02");
  });

  it("trusts only raw() or html fragments, never data shaped like one", () => {
    const forged = { markup: "<img src=x>", toString: "<img src=x>" };
    const out = run(
      "return String(html`${input.forged}${input.arr}${raw('<hr>')}`);",
      { forged, arr: [forged] },
    ) as string;
    expect(out).not.toContain("<img");
    expect(out.endsWith("<hr>")).toBe(true);
  });

  it("keeps only http and https URLs", () => {
    expect(
      run(
        "return ['https://a.test/x', ' http://a.test ', 'javascript:alert(1)', 'JAVASCRIPT:x', 'data:text/html,x', 'mailto:a@b.test', 'https://a.test/\\nx', 7, null].map(url);",
      ),
    ).toEqual([
      "https://a.test/x",
      "http://a.test",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
  });

  it("flattens header-bound text to one line", () => {
    expect(
      run("return line(input.v);", { v: " Shop\r\nBcc: x@evil.test \t!" }),
    ).toBe("Shop Bcc: x@evil.test !");
    expect(run("return line(undefined);")).toBe("");
  });

  it("prefixes only the named code steps and refuses a missing one", () => {
    const def = {
      steps: [
        { id: "build-emails", code: { source: "return 1;" } },
        { id: "other", code: { source: "return 2;" } },
      ],
    };
    const out = withHtmlRenderer(def);
    expect(out.steps[0]?.code?.source).toBe(
      `${HTML_RENDERER_SOURCE}\nreturn 1;`,
    );
    expect(out.steps[1]?.code?.source).toBe("return 2;");
    expect(def.steps[0]?.code.source).toBe("return 1;");
    expect(() => withHtmlRenderer(def, ["missing"])).toThrow();
  });
});

describe("seeded HTML emails", () => {
  type Email = { body: string; contentType?: string; trustedHtml?: boolean };
  type Step = { id: string; type: string; email?: Email };

  type CodeStep = Step & { code?: { source: string; sandbox?: string } };

  const buildStep = (name: string) => {
    const wf = eventWorkflows.find((w) => w.name === name);
    if (!wf) throw new Error(`no seeded workflow ${name}`);
    return (wf.definition as { steps: CodeStep[] }).steps.find(
      (s) => s.id === "build-emails",
    );
  };

  const htmlEmailSteps = eventWorkflows.flatMap((wf) =>
    ((wf.definition as { steps: Step[] }).steps ?? [])
      .filter((s) => s.type === "email" && s.email?.contentType === "html")
      .map((s) => ({ workflow: wf.name, step: s.id, email: s.email as Email })),
  );

  it("mark a pre-built HTML body as trusted, and only a single whole value", () => {
    expect(htmlEmailSteps.length).toBeGreaterThan(0);
    for (const { email } of htmlEmailSteps) {
      // The worker escapes template values in an HTML body unless the step
      // opts in; a pre-built body is a whole step output built by a renderer
      // that escaped its own values
      expect(email.trustedHtml).toBe(true);
      expect(email.body).toMatch(/^\{\{[^{}]+\}\}$/);
    }
  });

  it("build every Halo email with the renderer", () => {
    for (const name of [
      "halo-fulfillment-submission-failed",
      "halo-order-confirmed",
      "halo-order-shipped",
      "halo-subscription-canceled",
      "halo-subscription-payment-failed",
    ]) {
      const build = buildStep(name);
      expect(build?.code?.source.startsWith(HTML_RENDERER_SOURCE)).toBe(true);
      // The worker's WASM isolate cannot start under Bun (no WASI), so the
      // platform-authored builders run in-process like the other platform
      // email workflows
      expect(build?.code?.sandbox).toBe("native");
    }
  });

  it("run as the worker's native sandbox runs them (strict, async)", async () => {
    const build = buildStep("halo-order-confirmed");
    const AsyncFunction = Object.getPrototypeOf(async () => {})
      .constructor as new (
      ...args: string[]
    ) => (input: unknown) => Promise<Record<string, unknown>>;
    const fn = new AsyncFunction(
      "input",
      `"use strict";\n${build?.code?.source}`,
    );
    const out = await fn({
      d: {
        storeName: "<b>Shop</b>",
        orderNumber: "#1",
        buyerEmail: "b@x.test",
      },
    });
    expect(out.buyerHtml).toContain("&lt;b&gt;Shop&lt;/b&gt;");
  });
});
