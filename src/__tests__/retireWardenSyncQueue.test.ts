/**
 * The retired Warden sync queue is closed out at boot: every row still
 * pending or retrying is marked superseded, the terminal status the old
 * poller skips. The workspace role tuples those rows meant to write or delete
 * are Gatekeeper's now, so an image from before the retirement, rolled back
 * to, must find nothing to replay over Gatekeeper's later changes
 */

import { describe, expect, it } from "bun:test";

import { PgDialect } from "drizzle-orm/pg-core";

import { retireWardenSyncQueue } from "lib/warden/retireSyncQueue";

import type { SQL } from "drizzle-orm";

const recordingDb = (closed: number) => {
  const dialect = new PgDialect({ casing: "snake_case" });
  const updates: Array<{
    set: Record<string, unknown>;
    sql: string;
    params: unknown[];
  }> = [];

  const db = {
    update: () => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: SQL) => {
          const { sql, params } = dialect.sqlToQuery(where);
          updates.push({ set, sql, params });
          return {
            returning: async () =>
              Array.from({ length: closed }, (_, i) => ({ id: `row-${i}` })),
          };
        },
      }),
    }),
  };

  return { db: db as never, updates };
};

describe("retireWardenSyncQueue", () => {
  it("marks every pending or retrying row superseded, and nothing else", async () => {
    const { db, updates } = recordingDb(3);

    const closed = await retireWardenSyncQueue(db);

    expect(closed).toBe(3);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.set).toMatchObject({ status: "superseded" });
    expect(updates[0]?.set).toHaveProperty("completedAt");
    expect(updates[0]?.sql).toContain('"status" in ($1, $2)');
    expect(updates[0]?.params).toEqual(["pending", "retrying"]);
  });

  it("is a no-op once the queue is closed out", async () => {
    const { db } = recordingDb(0);

    expect(await retireWardenSyncQueue(db)).toBe(0);
  });
});
