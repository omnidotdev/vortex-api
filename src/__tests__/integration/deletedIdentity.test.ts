/**
 * Deleted accounts, against a real database: once `user.deleted` arrives,
 * sign-in never creates the account's user again, whichever side of a race
 * commits first. Gatekeeper's token check is faked; the webhook, the resolver
 * and every write are the real ones.
 *
 * Needs Postgres at `DATABASE_URL` (CI provides one); skipped when none is
 * reachable
 */

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createHmac, randomUUID } from "node:crypto";

import {
  deletedIdentityContractMismatches,
  deletedIdentityHash,
} from "@omnidotdev/providers/deleted-identity";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { createResolveUser } from "lib/graphql/plugins/authentication.plugin";
import { createMembershipStore } from "lib/idp/membershipStore";
import logger from "lib/logger";

import type { dbPool } from "lib/db/db";

const { deletedIdentityTable, userTable } = schema;

// What each delivery persists goes through the server's events client,
// recorded here so the server itself never starts
let onPublish: () => Promise<void> = async () => {};
mock.module("server", () => ({
  eventsClient: { publish: () => onPublish() },
}));
const { createIdpWebhook } = await import("lib/idp/webhooks");

const SECRET = "deleted-identity-test-secret";
const DATABASE_URL = process.env.DATABASE_URL ?? "";

const databaseAvailable = await (async () => {
  const probe = new Pool({
    connectionString: DATABASE_URL,
    connectionTimeoutMillis: 2_000,
  });
  try {
    await probe.query("select 1");
    return true;
  } catch {
    console.warn("DATABASE_URL not reachable, deleted identity tests skipped");
    return false;
  } finally {
    await probe.end();
  }
})();

const pool = new Pool({ connectionString: DATABASE_URL, max: 8 });
const db = drizzle({
  client: pool,
  schema,
  casing: "snake_case",
}) as unknown as typeof dbPool;

const webhook = createIdpWebhook({
  secret: SECRET,
  store: createMembershipStore(db),
});

/** Every identity a test touched, cleaned up at the end */
const identities: string[] = [];

const newIdentity = () => {
  const id = randomUUID();
  identities.push(id);
  return id;
};

const emailOf = (identity: string) => `${identity}@example.test`;

/** The faked token check: a token is `<subject>|<email>`, always valid */
const resolveUser = createResolveUser(async (token) => {
  const [sub, email] = token.split("|");
  return {
    claims: { sub: sub as string, email, name: "Test Person" },
    checkedAt: Date.now(),
  };
}) as unknown as (ctx: unknown) => Promise<{ id: string } | null>;

/** Sign in; the local user id, or null when refused */
const signIn = async (identity: string, email = emailOf(identity)) =>
  (
    await resolveUser({
      db,
      request: new Request("http://vortex.test/graphql", {
        headers: { authorization: `Bearer ${identity}|${email}` },
      }),
    })
  )?.id ?? null;

/** Deliver a signed `user.deleted` */
const deleteAccount = async (userId: unknown) => {
  const body = JSON.stringify({
    eventType: "user.deleted",
    userId,
    timestamp: "2026-12-26T00:00:00.000Z",
  });
  const response = await webhook.handle(
    new Request("http://localhost/idp", {
      method: "POST",
      headers: {
        "x-idp-event": "user.deleted",
        "x-idp-signature": createHmac("sha256", SECRET)
          .update(body)
          .digest("hex"),
      },
      body,
    }),
  );
  return response.status;
};

const usersOf = (identity: string) =>
  db.select().from(userTable).where(eq(userTable.identityProviderId, identity));

const recordsOf = (identity: string) =>
  db
    .select()
    .from(deletedIdentityTable)
    .where(
      eq(deletedIdentityTable.identityHash, deletedIdentityHash(identity)),
    );

/** Wait until a statement is blocked on a lock of this type */
const waitForBlocked = async (locktype: "advisory" | "transactionid") => {
  for (let i = 0; i < 300; i++) {
    const { rows } = await db.execute(
      sql`select 1 from pg_locks where not granted and locktype = ${locktype}`,
    );
    if (rows.length > 0) return;
    await Bun.sleep(10);
  }
  throw new Error(`nothing blocked on a ${locktype} lock`);
};

/** Run `work` in a transaction held open until `commit` is called */
const holdOpen = async (work: (tx: typeof dbPool) => Promise<unknown>) => {
  const release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const done = db.transaction(async (tx) => {
    await work(tx as unknown as typeof dbPool);
    ready.resolve();
    await release.promise;
  });
  await Promise.race([ready.promise, done]);

  return {
    commit: async () => {
      release.resolve();
      await done;
    },
  };
};

test("the table matches the contract the shared guard reads and writes", () => {
  expect(deletedIdentityContractMismatches(deletedIdentityTable)).toEqual([]);
});

describe.skipIf(!databaseAvailable)("deleted accounts", () => {
  beforeAll(async () => {
    await migrate(db as never, { migrationsFolder: "src/generated/drizzle" });
  });

  afterAll(async () => {
    await db
      .delete(userTable)
      .where(inArray(userTable.identityProviderId, identities));
    await db.delete(deletedIdentityTable).where(
      inArray(
        deletedIdentityTable.identityHash,
        identities.map((id) => deletedIdentityHash(id)),
      ),
    );
  });

  test("sign-in after the deletion is refused, and creates no user", async () => {
    const identity = newIdentity();
    expect(await signIn(identity)).not.toBeNull();

    const spies = (["info", "warn", "error"] as const).map((level) =>
      spyOn(logger, level),
    );
    try {
      expect(await deleteAccount(identity)).toBe(200);
      expect(await usersOf(identity)).toHaveLength(0);
      expect(await signIn(identity)).toBeNull();

      const lines = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      expect(lines).toContain("Sign-in refused: the account was deleted");
      expect(lines).not.toContain(identity);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(await usersOf(identity)).toHaveLength(0);
  });

  test("another account still signs in, new or returning", async () => {
    await deleteAccount(newIdentity());

    const identity = newIdentity();
    const first = await signIn(identity);
    expect(first).not.toBeNull();

    // A returning user keeps their row, refreshed, with no identity lock
    const email = `renamed-${identity}@example.test`;
    const transaction = spyOn(db, "transaction");
    try {
      expect(await signIn(identity, email)).toBe(first);
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
    }
    expect((await usersOf(identity)).map((row) => row.email)).toEqual([email]);
  });

  test("an address another account holds is refused, without its details in the log", async () => {
    const holder = newIdentity();
    const identity = newIdentity();
    await signIn(holder);

    const error = spyOn(logger, "error");
    try {
      expect(await signIn(identity, emailOf(holder))).toBeNull();
      expect(error).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(error.mock.calls)).not.toContain(holder);
    } finally {
      error.mockRestore();
    }
    expect(await usersOf(identity)).toHaveLength(0);
  });

  test("a sign-in waits for a deletion in progress, then is refused", async () => {
    const identity = newIdentity();
    const deletion = await holdOpen((tx) =>
      // A savepoint of the held transaction, so nothing is committed yet
      createMembershipStore(tx).deleteAccountData(identity),
    );

    const signingIn = signIn(identity);
    await waitForBlocked("advisory");
    await deletion.commit();

    expect(await signingIn).toBeNull();
    expect(await usersOf(identity)).toHaveLength(0);
  });

  test("a sign-in that got in first is deleted by the deletion that waited", async () => {
    const identity = newIdentity();

    // Holds the email the sign-in inserts, so it stops mid-insert while it
    // holds the identity lock
    const blocker = await holdOpen(async (tx) => {
      await tx.insert(userTable).values({
        identityProviderId: randomUUID(),
        name: "Blocker",
        email: emailOf(identity),
      });
      await tx.delete(userTable).where(eq(userTable.email, emailOf(identity)));
    });
    const signingIn = signIn(identity);
    await waitForBlocked("transactionid");
    const deletion = deleteAccount(identity);
    await waitForBlocked("advisory");
    await blocker.commit();

    await signingIn;
    expect(await deletion).toBe(200);
    expect(await usersOf(identity)).toHaveLength(0);
    expect(await signIn(identity)).toBeNull();
  });

  test("the deletion is recorded before the event store is called", async () => {
    const identity = newIdentity();
    let recordedAtPublish = 0;
    onPublish = async () => {
      recordedAtPublish = (await recordsOf(identity)).length;
    };
    try {
      expect(await deleteAccount(identity)).toBe(200);
    } finally {
      onPublish = async () => {};
    }
    expect(recordedAtPublish).toBe(1);
  });

  test("repeat deliveries, and an account Vortex never saw, are recorded once", async () => {
    const identity = newIdentity();

    expect(await deleteAccount(identity)).toBe(200);
    const recorded = await recordsOf(identity);
    expect(recorded).toHaveLength(1);

    expect(await deleteAccount(identity)).toBe(200);
    expect(await recordsOf(identity)).toEqual(recorded);
    expect(await signIn(identity)).toBeNull();
  });

  test.each([undefined, "", 42, "not-an-id"])(
    "a signed event whose id is %p answers 400",
    async (userId) => {
      expect(await deleteAccount(userId)).toBe(400);
    },
  );
});

afterAll(async () => {
  await pool.end();
});
