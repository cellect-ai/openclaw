import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "./openclaw-state-db.js";
const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => closeOpenClawStateDatabaseForTest());
it("upgrades a v20 state database transactionally and enables foreign keys", () => {
  const options = { env: { OPENCLAW_STATE_DIR: dirs.make("sandbox-v20-") } };
  const path = openOpenClawStateDatabase(options).path;
  closeOpenClawStateDatabaseForTest();
  const old = new DatabaseSync(path);
  old.exec(
    `DROP TABLE sandbox_generation_leases; DROP TABLE sandbox_generations; DROP TABLE sandbox_generation_scopes; PRAGMA user_version=20; UPDATE schema_meta SET schema_version=20; UPDATE config_machine_state SET value_json='20' WHERE state_key='state.schema.contentVersion';`,
  );
  old.close();
  const migrated = openOpenClawStateDatabase(options).db;
  expect(migrated.prepare("PRAGMA user_version").get()).toEqual({
    user_version: OPENCLAW_STATE_SCHEMA_VERSION,
  });
  expect(migrated.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(
    migrated
      .prepare(
        "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('sandbox_generation_scopes','sandbox_generations','sandbox_generation_leases')",
      )
      .get(),
  ).toEqual({ n: 3 });
});
