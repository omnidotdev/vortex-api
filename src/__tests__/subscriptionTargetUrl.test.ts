import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { planTargetBackfill } from "lib/subscriptions/sealStoredTargets";
import {
  isSealedTargetUrl,
  openTargetUrl,
  sealTargetUrl,
  targetColumns,
  targetHint,
} from "lib/subscriptions/targetUrl";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");
const SLACK_URL =
  "https://hooks.slack.com/services/T0000/B0000/abcdefghijklmnopqrstWXYZ";

let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env.ENCRYPTION_KEY;
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = savedKey;
});

describe("sealTargetUrl / openTargetUrl", () => {
  it("seals a target so the stored value never contains the URL", () => {
    process.env.ENCRYPTION_KEY = KEY;

    const sealed = sealTargetUrl(SLACK_URL);

    expect(isSealedTargetUrl(sealed)).toBe(true);
    expect(sealed).not.toContain("hooks.slack.com");
    expect(sealed).not.toContain("WXYZ");
    expect(openTargetUrl(sealed)).toBe(SLACK_URL);
  });

  it("uses a fresh IV per seal", () => {
    process.env.ENCRYPTION_KEY = KEY;

    expect(sealTargetUrl(SLACK_URL)).not.toBe(sealTargetUrl(SLACK_URL));
  });

  it("does not seal an already sealed value twice", () => {
    process.env.ENCRYPTION_KEY = KEY;

    const sealed = sealTargetUrl(SLACK_URL);
    expect(sealTargetUrl(sealed)).toBe(sealed);
  });

  it("stores the URL as given only when no key is configured", () => {
    delete process.env.ENCRYPTION_KEY;

    expect(sealTargetUrl(SLACK_URL)).toBe(SLACK_URL);
  });

  it("fails the write instead of storing plaintext when the key is invalid", () => {
    process.env.ENCRYPTION_KEY = "too-short";

    expect(() => sealTargetUrl(SLACK_URL)).toThrow();
  });

  it("opens a legacy plaintext target unchanged", () => {
    expect(openTargetUrl(SLACK_URL)).toBe(SLACK_URL);
  });

  it("refuses to open a target sealed under another key", () => {
    process.env.ENCRYPTION_KEY = KEY;
    const sealed = sealTargetUrl(SLACK_URL);

    process.env.ENCRYPTION_KEY = OTHER_KEY;
    expect(() => openTargetUrl(sealed)).toThrow();
  });
});

describe("targetHint", () => {
  it("shows the host and the last four characters only", () => {
    expect(targetHint(SLACK_URL)).toBe("hooks.slack.com/...WXYZ");
  });

  it("shows only the host for a short path", () => {
    expect(targetHint("https://api.example.com/hook")).toBe("api.example.com");
  });

  it("has no scheme, so it cannot be written back as a target", () => {
    expect(() => new URL(targetHint(SLACK_URL))).toThrow();
  });

  it("does not echo an unparseable value", () => {
    expect(targetHint("not a url with a secret")).toBe("invalid");
  });
});

describe("targetColumns", () => {
  it("writes the sealed URL and its hint together", () => {
    process.env.ENCRYPTION_KEY = KEY;

    const columns = targetColumns(SLACK_URL);

    expect(isSealedTargetUrl(columns.targetUrl)).toBe(true);
    expect(columns.targetHint).toBe("hooks.slack.com/...WXYZ");
  });
});

describe("planTargetBackfill", () => {
  it("seals plaintext rows and fills their hints", () => {
    process.env.ENCRYPTION_KEY = KEY;

    const { updates, unreadable } = planTargetBackfill(
      [{ id: "a", targetUrl: SLACK_URL, targetHint: null }],
      true,
    );

    expect(unreadable).toEqual([]);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.previous).toBe(SLACK_URL);
    expect(updates[0]?.targetHint).toBe("hooks.slack.com/...WXYZ");
    expect(openTargetUrl(updates[0]?.targetUrl ?? "")).toBe(SLACK_URL);
    expect(updates[0]?.targetUrl).not.toContain("hooks.slack.com");
  });

  it("is a no-op for rows already sealed with a hint", () => {
    process.env.ENCRYPTION_KEY = KEY;
    const columns = targetColumns(SLACK_URL);

    const { updates } = planTargetBackfill([{ id: "a", ...columns }], true);

    expect(updates).toEqual([]);
  });

  it("fills a missing hint on a sealed row without re-sealing it", () => {
    process.env.ENCRYPTION_KEY = KEY;
    const sealed = sealTargetUrl(SLACK_URL);

    const { updates } = planTargetBackfill(
      [{ id: "a", targetUrl: sealed, targetHint: null }],
      true,
    );

    expect(updates[0]?.targetUrl).toBe(sealed);
    expect(updates[0]?.targetHint).toBe("hooks.slack.com/...WXYZ");
  });

  it("only fills hints when no key is configured", () => {
    delete process.env.ENCRYPTION_KEY;

    const { updates } = planTargetBackfill(
      [
        { id: "a", targetUrl: SLACK_URL, targetHint: null },
        {
          id: "b",
          targetUrl: SLACK_URL,
          targetHint: "hooks.slack.com/...WXYZ",
        },
      ],
      false,
    );

    expect(updates).toEqual([
      {
        id: "a",
        previous: SLACK_URL,
        targetUrl: SLACK_URL,
        targetHint: "hooks.slack.com/...WXYZ",
      },
    ]);
  });

  it("reports a sealed row it cannot open instead of rewriting it", () => {
    process.env.ENCRYPTION_KEY = KEY;
    const sealed = sealTargetUrl(SLACK_URL);
    process.env.ENCRYPTION_KEY = OTHER_KEY;

    const { updates, unreadable } = planTargetBackfill(
      [{ id: "a", targetUrl: sealed, targetHint: null }],
      true,
    );

    expect(updates).toEqual([]);
    expect(unreadable).toEqual(["a"]);
  });
});
