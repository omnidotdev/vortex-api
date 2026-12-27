import { describe, expect, it } from "bun:test";

import { cronTimeZone, dueOccurrence } from "lib/triggers/cronSchedule";

describe("cronTimeZone", () => {
  it("reads a flat definition's trigger time zone", () => {
    expect(
      cronTimeZone({
        trigger: {
          type: "cron",
          cron: "0 9 * * *",
          timezone: "America/Chicago",
        },
      }),
    ).toBe("America/Chicago");
  });

  it("reads a cron trigger step's config time zone", () => {
    expect(
      cronTimeZone({
        steps: [
          { id: "a", type: "code" },
          {
            id: "trigger",
            type: "trigger",
            trigger: {
              type: "cron",
              config: { expression: "0 9 * * *", timezone: "Europe/Berlin" },
            },
          },
        ],
      }),
    ).toBe("Europe/Berlin");
  });

  it("falls back to server time for none, a non-cron trigger, or an unknown zone", () => {
    expect(cronTimeZone(null)).toBeUndefined();
    expect(cronTimeZone({ trigger: { type: "cron" } })).toBeUndefined();
    expect(
      cronTimeZone({
        steps: [
          {
            type: "trigger",
            trigger: { type: "event", config: { timezone: "Europe/Berlin" } },
          },
        ],
      }),
    ).toBeUndefined();
    expect(
      cronTimeZone({ trigger: { timezone: "Mars/Olympus_Mons" } }),
    ).toBeUndefined();
  });
});

describe("dueOccurrence", () => {
  const minuteBefore = (iso: string) => new Date(Date.parse(iso) - 60_000);

  it("fires 9am in the given zone, across daylight saving time", () => {
    // 9am Chicago is 15:00 UTC in winter (CST) and 14:00 UTC in summer (CDT)
    const winter = "2026-12-14T15:00:00.000Z";
    expect(
      dueOccurrence(
        "0 9 * * *",
        minuteBefore(winter),
        new Date(winter),
        "America/Chicago",
      )?.toISOString(),
    ).toBe(winter);

    const summer = "2026-07-14T14:00:00.000Z";
    expect(
      dueOccurrence(
        "0 9 * * *",
        minuteBefore(summer),
        new Date(summer),
        "America/Chicago",
      )?.toISOString(),
    ).toBe(summer);
  });

  it("without a zone, reads the expression in server time", () => {
    // 9am local, whatever zone the test runs in
    const at = new Date(2026, 11, 14, 9, 0, 0);
    expect(
      dueOccurrence(
        "0 9 * * *",
        new Date(at.getTime() - 60_000),
        at,
      )?.getTime(),
    ).toBe(at.getTime());
  });

  it("is null when nothing is due, and for an unreadable expression", () => {
    const since = new Date("2026-12-14T15:01:00.000Z");
    const now = new Date("2026-12-14T15:02:00.000Z");
    expect(
      dueOccurrence("0 9 * * *", since, now, "America/Chicago"),
    ).toBeNull();
    expect(dueOccurrence("not a cron", since, now)).toBeNull();
  });
});
