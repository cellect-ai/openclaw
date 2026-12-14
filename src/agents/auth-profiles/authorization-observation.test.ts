import { beforeEach, expect, it, vi } from "vitest";
import { defaultPayload } from "../../infra/gateway-state-owner-record.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { captureMcpAuthProfileAuthorization } from "../mcp-auth-profile-authorization.js";
import { enrollAuthProfileAuthorizationInDatabase as enroll } from "./authorization-enrollment.js";
import { readAuthProfileAuthorizationLifetimes as lifetimes } from "./authorization-lifetime.js";
import { refreshRetainedAuthProfileAuthorizationObservations } from "./authorization.js";
import { setAuthProfileDisplayName } from "./display-name.js";
import {
  removeAuthProfilesAcrossOwnerStores,
  upsertAuthProfileWithLockOrThrow as upsert,
} from "./profiles.js";
import {
  inspectPersistedAuthProfileStoreRaw as inspectStore,
  readPersistedAuthProfileStoreRaw as readStore,
  runAuthProfileWriteTransaction as withTransaction,
  writePersistedAuthProfileStoreRaw as writeStore,
} from "./sqlite.js";
import { createAuthOwnerTestFixtures } from "./store-state-owner.test-support.js";

const { seedRoot, apiKey } = createAuthOwnerTestFixtures();
let root: Awaited<ReturnType<typeof seedRoot>>;
beforeEach(async () => {
  root = await seedRoot("before");
  vi.stubEnv("OPENCLAW_STATE_DIR", root.stateDir);
  vi.stubEnv("OPENCLAW_AGENT_DIR", undefined);
});
function enrollLocal(agentDir: string, expected?: ReturnType<typeof inspectStore>) {
  return withTransaction(agentDir, (database) =>
    enroll(database.db, "agent", {
      profileId: "local",
      expected: expected ?? inspectStore(agentDir, database),
    }),
  );
}
const replaceLocal = (key: string) =>
  upsert({ agentDir: root.agentDir, profileId: "local", credential: apiKey(key) });

it("preserves an enrolled grant across a display-only update but not credential replacement", async () => {
  enrollLocal(root.agentDir);
  const before = lifetimes(readStore(root.agentDir));
  expect(before.local).toEqual(expect.any(String));
  const rename = (displayName: string | null) =>
    setAuthProfileDisplayName({
      agentDir: root.agentDir,
      profileId: "local",
      displayName,
      preserveStateProfileIds: [],
    });
  expect(await rename("Label")).toBe("saved");
  expect(lifetimes(readStore(root.agentDir))).toEqual(before);
  expect(await rename(null)).toBe("saved");
  expect(lifetimes(readStore(root.agentDir))).toEqual(before);
  await replaceLocal("replacement");
  expect(lifetimes(readStore(root.agentDir)).local).not.toBe(before.local);
});

it("refuses stale worker enrollment without changing a newer credential", async () => {
  const expected = inspectStore(root.agentDir);
  await replaceLocal("after");
  const before = readStore(root.agentDir);
  expect(() => enrollLocal(root.agentDir, expected)).toThrow(
    "changed before authorization enrollment",
  );
  expect(readStore(root.agentDir)).toEqual(before);
});

it.each(["commit", "rollback", "unknown", "autocommit"] as const)(
  "settles raw credential writes through their native owner (%s)",
  async (outcome) => {
    // Keep Gateway custody through unknown settlement and database cleanup.
    const ownerLease = acquireGatewayStateOwner({
      databasePath: root.sharedPath,
      payload: { ...defaultPayload(root.sharedPath), role: "gateway" },
    });
    let disposeAuthority: (() => void) | undefined;
    try {
      const authority = await captureMcpAuthProfileAuthorization({
        profileId: "local",
        agentDir: root.agentDir,
        assertCurrent() {},
      });
      disposeAuthority = authority.dispose;
      const before = readStore(root.agentDir);
      const database = withTransaction(root.agentDir, (owner) => owner);
      const payload = { version: 1, profiles: { local: apiKey("replacement") } };
      const failure = new Error("fixture native settlement failed");
      const write = () => writeStore(payload, root.agentDir, database);
      const transaction = () =>
        runSqliteImmediateTransactionSync(
          database.db,
          () => {
            // The supplied handle borrows the outer transaction, even across a savepoint.
            runSqliteImmediateTransactionSync(database.db, write);
            expect(authority.assertCurrent).not.toThrow();
            if (outcome === "rollback") {
              throw failure;
            }
          },
          {
            withCommit(commit) {
              commit();
              if (outcome === "unknown") {
                throw failure;
              }
            },
          },
        );
      if (outcome === "autocommit") {
        write();
      } else if (outcome === "rollback" || outcome === "unknown") {
        expect(transaction).toThrow(failure);
      } else {
        transaction();
      }
      if (outcome === "rollback") {
        expect(readStore(root.agentDir)).toEqual(before);
        expect(authority.assertCurrent).not.toThrow();
        await authority.revalidate();
        return;
      }
      const code =
        outcome === "unknown" ? "MCP_AUTHORIZATION_UNAVAILABLE" : "MCP_AUTHORIZATION_RETIRED";
      expect(authority.assertCurrent).toThrow(expect.objectContaining({ code }));
      expect(readStore(root.agentDir)).toMatchObject(payload);
      if (outcome === "unknown") {
        expect(database.db.isOpen).toBe(false);
        // Committed rows cannot certify a lost settlement acknowledgment.
        await expect(authority.revalidate()).rejects.toMatchObject({ code });
      }
    } finally {
      disposeAuthority?.();
      closeOpenClawAgentDatabasesForTest();
      await closeStateDatabaseForTest();
      ownerLease.release();
    }
  },
);

it("retains enrollment tombstones through canonical removal and ignores replayed metadata", async () => {
  const lifetime = () => lifetimes(readStore(root.agentDir)).local;
  const raw = enrollLocal(root.agentDir).raw;
  const before = lifetime();
  expect(before).toBeTruthy();
  expect(
    await removeAuthProfilesAcrossOwnerStores({
      agentDir: root.agentDir,
      profileIds: ["local"],
    }),
  ).toBe(true);
  const removed = lifetime();
  expect(removed).toBeTruthy();
  expect(removed).not.toBe(before);
  await replaceLocal("before-local");
  const restored = lifetime();
  expect([before, removed]).not.toContain(restored);
  writeStore(raw, root.agentDir);
  expect(lifetime()).toBe(restored);
});

it("preserves authorization lifetime across same-account access-only OAuth broker renewals", async () => {
  const profileId = "google:google-ai-ultra";
  const ownerLease = acquireGatewayStateOwner({
    databasePath: root.sharedPath,
    payload: { ...defaultPayload(root.sharedPath), role: "gateway" },
  });
  let disposeAuthority: (() => void) | undefined;
  try {
    const initial = {
      type: "oauth" as const,
      provider: "google",
      access: "access-token-hour-1",
      expires: Date.now() + 60_000,
      accountId: "115664308146771261787",
      email: "lyashok@gmail.com",
    };
    await upsert({ agentDir: root.agentDir, profileId, credential: initial });
    const authority = await captureMcpAuthProfileAuthorization({
      profileId,
      agentDir: root.agentDir,
      assertCurrent() {},
    });
    disposeAuthority = authority.dispose;
    const before = lifetimes(readStore(root.agentDir))[profileId];
    expect(before).toEqual(expect.any(String));

    // Same-account access-only token refresh preserves authorization lifetime.
    const renewed = {
      ...initial,
      access: "access-token-hour-2",
      expires: Date.now() + 3_600_000,
    };
    await upsert({ agentDir: root.agentDir, profileId, credential: renewed });
    expect(lifetimes(readStore(root.agentDir))[profileId]).toBe(before);
    expect(authority.assertCurrent).not.toThrow();
    await authority.revalidate();

    // Refreshing retained observations syncs canonical expiry/incarnation facts for active handles.
    await refreshRetainedAuthProfileAuthorizationObservations({ agentDir: root.agentDir });
    expect(authority.assertCurrent).not.toThrow();

    // Identical-byte explicit re-upsert still retires authorization.
    await upsert({ agentDir: root.agentDir, profileId, credential: renewed });
    expect(lifetimes(readStore(root.agentDir))[profileId]).not.toBe(before);
    expect(authority.assertCurrent).toThrow(
      expect.objectContaining({ code: "MCP_AUTHORIZATION_RETIRED" }),
    );
  } finally {
    disposeAuthority?.();
    closeOpenClawAgentDatabasesForTest();
    await closeStateDatabaseForTest();
    ownerLease.release();
  }
});

it("retires authorization when access-only OAuth changes account or when a refreshable OAuth grant is re-upserted", async () => {
  const profileId = "google:google-ai-ultra";
  const initial = {
    type: "oauth" as const,
    provider: "google",
    access: "access-token-1",
    expires: Date.now() + 60_000,
    accountId: "acct-a",
    email: "a@example.com",
  };
  await upsert({ agentDir: root.agentDir, profileId, credential: initial });
  withTransaction(root.agentDir, (database) =>
    enroll(database.db, "agent", {
      profileId,
      expected: inspectStore(root.agentDir, database),
    }),
  );
  const first = lifetimes(readStore(root.agentDir))[profileId];
  expect(first).toEqual(expect.any(String));

  // Switching to a different account rotates lifetime.
  await upsert({
    agentDir: root.agentDir,
    profileId,
    credential: {
      ...initial,
      access: "access-token-2",
      expires: Date.now() + 120_000,
      accountId: "acct-b",
      email: "b@example.com",
    },
  });
  const second = lifetimes(readStore(root.agentDir))[profileId];
  expect(second).not.toBe(first);

  // Refresh-bearing OAuth upserts still rotate authorization lifetime even for the same account.
  const refreshableId = "google:interactive";
  const refreshable = {
    type: "oauth" as const,
    provider: "google",
    access: "refreshable-access-1",
    refresh: "refresh-token-1",
    expires: Date.now() + 60_000,
    accountId: "acct-b",
    email: "b@example.com",
  };
  await upsert({ agentDir: root.agentDir, profileId: refreshableId, credential: refreshable });
  withTransaction(root.agentDir, (database) =>
    enroll(database.db, "agent", {
      profileId: refreshableId,
      expected: inspectStore(root.agentDir, database),
    }),
  );
  const refreshBefore = lifetimes(readStore(root.agentDir))[refreshableId];
  expect(refreshBefore).toEqual(expect.any(String));
  await upsert({
    agentDir: root.agentDir,
    profileId: refreshableId,
    credential: {
      ...refreshable,
      access: "refreshable-access-2",
      expires: Date.now() + 180_000,
    },
  });
  expect(lifetimes(readStore(root.agentDir))[refreshableId]).not.toBe(refreshBefore);
});
