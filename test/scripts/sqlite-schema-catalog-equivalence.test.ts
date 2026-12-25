import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import { buildMemoryStorageSchema } from "../../packages/memory-host-sdk/src/host/memory-schema-base.js";
import { readSqliteSchemaCatalog as readNativeCatalog } from "../../scripts/lib/sqlite-schema-catalog.mts";
import { listSqliteSchemaInputs } from "../../scripts/lib/sqlite-schema-inputs.mts";
import { DAEMON_RUNTIME_PIN_SCHEMA_SQL } from "../../src/daemon/runtime-pin-schema.js";
import {
  collectSqliteSchemaIssues,
  createSqliteTableContractReader,
} from "../../src/infra/sqlite-schema-contract.js";
import { fingerprintSqliteSchemaCatalog } from "../../src/infra/sqlite-schema-fingerprint.js";
import { extractSqliteTableSchema } from "../../src/infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../src/state/openclaw-agent-db-contract.js";
import {
  AGENT_SCHEMA_BEFORE_COLD_CLEANUP_MARKS,
  AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX,
  getOpenClawAgentMigrationSchema,
} from "../../src/state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../src/state/openclaw-agent-schema.js";
import { withLegacyWorkspaceBootstrapDeferred } from "../../src/state/openclaw-state-db-schema-v40-lazy-additions.js";
import { withLegacyWorkerProvisionSource } from "../../src/state/openclaw-state-db-schema-v40-worker-provision-source.js";
import {
  getOpenClawStateRuntimeSchema,
  getOpenClawStatePredecessorSchema,
} from "../../src/state/openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../src/state/openclaw-state-schema.js";
import {
  readSqliteAgentCatalog,
  readSqliteAgentFingerprint,
} from "../../src/state/postgres-schema.generated/sqlite-agent-catalogs.js";
import {
  readGeneratedSqliteCatalog,
  readGeneratedSqliteFingerprint,
} from "../../src/state/postgres-schema.generated/sqlite-catalogs.js";
import {
  readSqliteStateCatalog,
  readSqliteStateFingerprint,
} from "../../src/state/postgres-schema.generated/sqlite-state-catalogs.js";

const inputs = listSqliteSchemaInputs();
const distinctInputs = [...new Map(inputs.map((input) => [input.sql, input])).values()];
function createDatabase(allowExtension = false) {
  const database = new DatabaseSync(":memory:", { allowExtension });
  onTestFinished(() => database.close());
  return database;
}

function expectHistoricalStateCatalog(hash: string, sql: string): void {
  const current = readGeneratedSqliteFingerprint(sql);
  expect(current).toBeDefined();
  expect(readSqliteStateFingerprint(hash)?.fingerprint).toBe(current?.fingerprint);
  expect(readSqliteStateCatalog(hash)).toEqual(readGeneratedSqliteCatalog(sql));
}

describe("generated SQLite schema catalogs", () => {
  it.each(distinctInputs)(
    "matches native catalog facts and admission for $id",
    async ({ sql, prepare }) => {
      const database = createDatabase(true);
      await prepare?.(database);
      database.exec(sql);
      const generated = readGeneratedSqliteCatalog(sql);
      const fingerprint = readGeneratedSqliteFingerprint(sql);
      const nativeCatalog = readNativeCatalog(database);
      expect(generated).toEqual(nativeCatalog);
      expect(
        createSqliteTableContractReader(database).readCatalog(
          nativeCatalog.views.map((view) => view.name),
          nativeCatalog.tables.map((table) => table.name),
        ),
      ).toEqual(generated);
      expect(fingerprintSqliteSchemaCatalog(nativeCatalog)).toBe(fingerprint?.fingerprint);
      expect(collectSqliteSchemaIssues(database, sql)).toEqual([]);
    },
  );

  it("covers expected definitions for fresh stores and every supported upgrade start", () => {
    const registeredSql = new Set(inputs.map(({ sql }) => sql));
    const expected = [
      OPENCLAW_STATE_SCHEMA_SQL,
      OPENCLAW_AGENT_SCHEMA_SQL,
      DAEMON_RUNTIME_PIN_SCHEMA_SQL,
    ];
    for (let version = 1; version <= OPENCLAW_AGENT_SCHEMA_VERSION; version += 1) {
      expected.push(getOpenClawAgentMigrationSchema(version));
    }
    for (const includeVersionLazyAdditiveTables of [false, true]) {
      for (const includeAgentDeletionJournal of [false, true]) {
        expected.push(
          getOpenClawStateRuntimeSchema({
            includeVersionLazyAdditiveTables,
            includeAgentDeletionJournal,
          }),
        );
      }
    }

    for (const sql of expected) {
      expect(registeredSql.has(sql)).toBe(true);
      expect(readGeneratedSqliteFingerprint(sql)).toBeDefined();
    }
  });

  it.each([
    ["full", "63a2442969406aeb40268f41c0245577b5c5c8dbc23ea7c96ada153468b3b656"],
    ["runtime 0/0", "0cb3db13eaef319aac5088c4bd95aa56e9a6906c8b0947517efc6bbb0837cf9e"],
    ["runtime 0/1", "d38fb10945e629b09ef311ab5574841ad6c90637ca30a002c74c7d7503bd201f"],
    ["runtime 1/0", "f2588d757cc61f369c769bb92eb3b5ae8e52ed2c75c1093ad4a3514f0d28bacd"],
    ["runtime 1/1", "78fe8daede9856f5248ca0f8cf14643e3eedec636922d59bee81ca99e7b63ddc"],
  ])("serves the pre-Workshop-activity %s catalog after a build swap", (_layout, hash) => {
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    expect(readSqliteStateCatalog(hash)).toBeDefined();
  });

  it.each([
    ["full", "03e244ef911e18bdccb4a837e8c325e46dc4e5deb41ff56f312948f6d1ea8bf7"],
    ["runtime 0/0", "55b8152dcb4a085bae4792d63ddb6917f89d3cef582bc58ac0a189b846207582"],
    ["runtime 0/1", "792c9e9ec411a83bf2359185d3fd536c4529070f3be370971ce9144f3db4840c"],
    ["runtime 1/0", "39c4da3092b0c60ff0bc15587d39019d78de1c9798455c61a5ce900c31fbc1b7"],
    ["runtime 1/1", "1cb4b00316820ac0f0c33e67b83b0151dab36f5da6c25972891661700b9e3c59"],
  ])("serves the pre-session-inbox %s catalog after a build swap", (_layout, hash) => {
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    expect(readSqliteStateCatalog(hash)).toBeDefined();
  });

  it("keeps the pre-cleanup-marks agent catalog readable after a build swap", () => {
    const hash = "17c181664b539d35b50016dc2b1ffd8ec42a163ca32de3e58728dc7b5f6ca6ff";
    const preMarks = readGeneratedSqliteFingerprint(AGENT_SCHEMA_BEFORE_COLD_CLEANUP_MARKS);
    expect(preMarks).toBeDefined();
    expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preMarks?.fingerprint);
    expect(readSqliteAgentCatalog(hash)).toEqual(
      readGeneratedSqliteCatalog(AGENT_SCHEMA_BEFORE_COLD_CLEANUP_MARKS),
    );
  });

  it("keeps the pre-cleanup agent catalog readable after a build swap", () => {
    const hash = "c4271ef24258ea0af60ecb090554a6f2c58b3ac00ae648e0a7273f9ba080341e";
    const preIndex = readGeneratedSqliteFingerprint(AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX);
    expect(preIndex).toBeDefined();
    expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preIndex?.fingerprint);
    expect(readSqliteAgentCatalog(hash)).toEqual(
      readGeneratedSqliteCatalog(AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX),
    );
  });

  it("keeps predecessor schemas free of objects introduced after their version", () => {
    const predecessor41 = getOpenClawStatePredecessorSchema(41);
    expect(readGeneratedSqliteCatalog(predecessor41)).toBeDefined();
    const predecessor40 = getOpenClawStatePredecessorSchema(40);
    expect(predecessor40).not.toContain("requested_by_profile_id");
    expectHistoricalStateCatalog(
      "56ec74c1b320e093fe996f9f5e25db3b8cb7d997693a47ba46808d92e1c22644",
      predecessor40,
    );
    const predecessor39 = getOpenClawStatePredecessorSchema(39);
    expect(predecessor39).not.toContain(
      "CREATE TABLE IF NOT EXISTS device_pairing_browser_requests",
    );
    expect(predecessor39).not.toContain("bootstrap_deferred");
    expect(readGeneratedSqliteFingerprint(predecessor39)).toBeDefined();
    expect(readGeneratedSqliteCatalog(predecessor39)).toBeDefined();
  });

  it.each([
    [false, false, "9da09e83023fd99a6ea5973c433dcf2b280b7e72d5746ec5cdf44b9ce705ebff"],
    [false, true, "60d8bee9034b04a23ef1b80c5eea6a2ace88596f4d7e23bd21ad1e66640d25fa"],
    [true, false, "44a5be691584c494557e281a15cc078d2b74b1b3396a49d54bf1cd44c6d30265"],
    [true, true, "638ad08d8c3b89127db35d081df72c99d707bfc0a7b60202cae2a61874fe04c6"],
  ] as const)("retains the pre-browser-request runtime projection %s/%s", (lazy, journal, hash) => {
    const options = {
      includeVersionLazyAdditiveTables: lazy,
      includeAgentDeletionJournal: journal,
    };
    const current = getOpenClawStateRuntimeSchema(options);
    const historical = getOpenClawStateRuntimeSchema(
      options,
      getOpenClawStatePredecessorSchema(39),
    );
    expectHistoricalStateCatalog(hash, historical);
    expect(getOpenClawStateRuntimeSchema(options)).toBe(current);
  });

  it.each([
    [undefined, "9d272d49ad2b5fa51a653e20839ee2987b4559e394a35c4fb3f9c5594e5e4159"],
    [[false, false], "dc8a138e4185e5bcd44d910296cb1a2c980378d9f76bb1bde37e9275527c0665"],
    [[false, true], "7ae5645c48beea1f9c168fb686d02ddb2107b81185e1072a2c4b58c5b7c0299c"],
    [[true, false], "d58a373eb8101b3ffed39046655741fe4be57a4210647663a41879fc5b8ded0b"],
    [[true, true], "69341e1a9b5e2fe9f93970b6d5b54f74ad8d96c50a0cf63d34fab02af8e08a60"],
  ] as const)(
    "keeps the pre-provision-source catalog readable after a build swap (%s)",
    (flags, hash) => {
      const predecessor = withLegacyWorkerProvisionSource(getOpenClawStatePredecessorSchema(40));
      const historical = flags
        ? getOpenClawStateRuntimeSchema(
            { includeVersionLazyAdditiveTables: flags[0], includeAgentDeletionJournal: flags[1] },
            predecessor,
          )
        : predecessor;
      expectHistoricalStateCatalog(hash, historical);
    },
  );

  it("retains the runtime between browser pairing and deferred bootstrap", () => {
    const options = { includeVersionLazyAdditiveTables: true, includeAgentDeletionJournal: true };
    const current = getOpenClawStateRuntimeSchema(options);
    const historical = getOpenClawStateRuntimeSchema(
      options,
      withLegacyWorkspaceBootstrapDeferred(
        withLegacyWorkerProvisionSource(getOpenClawStatePredecessorSchema(40)),
      ),
    );
    expect(historical).toContain("CREATE TABLE IF NOT EXISTS device_pairing_browser_requests");
    expectHistoricalStateCatalog(
      "f7d2ce5000aa1e1ac42ca2eb04853a3ab2dd1aad1b560b9bf3abd637cb7e4b0d",
      historical,
    );
    expect(getOpenClawStateRuntimeSchema(options)).toBe(current);
  });

  it.each([
    ["DEFAULT", "DEFAULT 'memory'", "DEFAULT 'sessions'", "column-definition-drift"],
    ["CHECK", "BETWEEN 1 AND 10", "BETWEEN 1 AND 9", "column-definition-drift"],
    ["unique key", "id TEXT NOT NULL UNIQUE", "id TEXT NOT NULL", "column-definition-drift"],
    ["index terms", "(path, source)", "(source, path)", "missing-or-drifted-index"],
  ])("rejects memory %s drift using the generated fragment", (_name, from, to, code) => {
    const schemaSql = buildMemoryStorageSchema({
      table: "memory_index_chunks",
      chunks: true,
      legacy: false,
      strict: true,
      inlineRecallColumns: ["importance"],
    });
    const database = createDatabase();
    database.exec(schemaSql.replace(from, to));
    expect(collectSqliteSchemaIssues(database, schemaSql)).toContainEqual(
      expect.objectContaining({ code }),
    );
  });

  it("keeps unrelated objects out of fragment fingerprints without hiding foreign uniqueness", () => {
    const sql = extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "schema_meta");
    const fingerprint = readGeneratedSqliteFingerprint(sql);
    const database = createDatabase();
    database.exec(sql);
    database.exec(`
        CREATE TABLE unrelated (id INTEGER PRIMARY KEY);
        CREATE VIEW unrelated_view AS SELECT id FROM unrelated;
        CREATE INDEX unrelated_lookup ON unrelated(id);
        CREATE INDEX metadata_lookup ON schema_meta(role);
      `);
    expect(fingerprintSqliteSchemaCatalog(readNativeCatalog(database), fingerprint)).toBe(
      fingerprint?.fingerprint,
    );
    expect(collectSqliteSchemaIssues(database, sql)).toEqual([]);

    database.exec("CREATE UNIQUE INDEX foreign_uniqueness ON schema_meta(role)");
    expect(fingerprintSqliteSchemaCatalog(readNativeCatalog(database), fingerprint)).not.toBe(
      fingerprint?.fingerprint,
    );
    expect(collectSqliteSchemaIssues(database, sql)).toContainEqual(
      expect.objectContaining({
        code: "unexpected-unique-index",
        objectName: "foreign_uniqueness",
      }),
    );
  });

  it.each`
    name                         | from                                               | to                                                 | code                            | objectName
    ${"DEFAULT value"}           | ${"snapshot_revision INTEGER NOT NULL DEFAULT 0"}  | ${"snapshot_revision INTEGER NOT NULL DEFAULT 1"}  | ${"column-definition-drift"}    | ${"session_nodes.snapshot_revision"}
    ${"CHECK expression"}        | ${"CHECK (entry_valid IN (-1, 0, 1))"}             | ${"CHECK (entry_valid IN (0, 1))"}                 | ${"column-definition-drift"}    | ${"session_nodes.entry_valid"}
    ${"partial-index predicate"} | ${"WHERE label IS NOT NULL;"}                      | ${"WHERE label IS NULL;"}                          | ${"missing-or-drifted-index"}   | ${"idx_agent_session_nodes_label"}
    ${"trigger body"}            | ${"SET snapshot_revision = snapshot_revision + 1"} | ${"SET snapshot_revision = snapshot_revision + 2"} | ${"missing-or-drifted-trigger"} | ${"session_entry_snapshots_after_insert"}
  `(
    "rejects $name drift through generated admission",
    ({
      from,
      to,
      code,
      objectName,
    }: {
      from: string;
      to: string;
      code: string;
      objectName: string;
    }) => {
      const database = createDatabase();
      const driftedSql = OPENCLAW_AGENT_SCHEMA_SQL.replace(from, to);
      expect(driftedSql).not.toBe(OPENCLAW_AGENT_SCHEMA_SQL);
      database.exec(driftedSql);
      expect(fingerprintSqliteSchemaCatalog(readNativeCatalog(database))).not.toBe(
        readGeneratedSqliteFingerprint(OPENCLAW_AGENT_SCHEMA_SQL)?.fingerprint,
      );
      expect(collectSqliteSchemaIssues(database, OPENCLAW_AGENT_SCHEMA_SQL)).toContainEqual(
        expect.objectContaining({ code, objectName }),
      );
    },
  );
});
