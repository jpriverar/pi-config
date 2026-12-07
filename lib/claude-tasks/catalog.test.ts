import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCatalogService } from "../work-catalog/service.js";
import { catalogFixture, P } from "../work-catalog/test-fixtures.js";
import { executeCatalogOperation } from "./catalog.js";

const owner = {
  sessionId: "claude:owner",
  pid: process.pid,
  host: "test",
  started: 0,
};

test("catalog reads and revision-checked changes use the existing catalog service", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let catalog = catalogFixture();
  const service = createCatalogService({
    storePath: root,
    client: { listIssues: async () => ({ ok: true, value: [] }) },
    store: {
      read: async () => structuredClone(catalog),
      write: async (value) => {
        catalog = value;
      },
    },
  });
  const deps = {
    service,
    issues: async () => [],
    select: async () => undefined,
  };
  const listed = (await executeCatalogOperation(
    { action: "list_projects", limit: 1 },
    deps,
    owner,
  )) as { items: unknown[]; revision: number };
  assert.equal(listed.items.length, 1);
  assert.equal(listed.revision, 0);
  await executeCatalogOperation(
    {
      action: "describe",
      entity: "project",
      id: P,
      description: "Reviewed scope",
      expectedRevision: 0,
    },
    deps,
    owner,
  );
  assert.equal(catalog.projects[P].description, "Reviewed scope");
  assert.equal(catalog.revision, 1);
  await assert.rejects(
    executeCatalogOperation(
      {
        action: "describe",
        entity: "project",
        id: P,
        description: "Stale",
        expectedRevision: 0,
      },
      deps,
      owner,
    ),
    /changed/,
  );
  assert.equal(catalog.projects[P].description, "Reviewed scope");
});

test("a catalog reread failure preserves the applied revision and entity instead of inviting a retry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let catalog = catalogFixture();
  let writes = 0;
  const service = createCatalogService({
    storePath: root,
    client: { listIssues: async () => ({ ok: true, value: [] }) },
    store: {
      read: async () => {
        if (writes) throw new Error("presentation read unavailable");
        return structuredClone(catalog);
      },
      write: async (value) => {
        catalog = value;
        writes += 1;
      },
    },
  });
  const result = (await executeCatalogOperation(
    {
      action: "describe",
      entity: "project",
      id: P,
      description: "Committed description",
      expectedRevision: 0,
    },
    { service, issues: async () => [], select: async () => undefined },
    owner,
  )) as any;
  assert.equal(result.appliedRevision, 1);
  assert.equal(result.entityId, P);
  assert.match(
    JSON.stringify(result.warnings),
    /presentation read unavailable/,
  );
  assert.equal(catalog.projects[P].description, "Committed description");
  assert.equal(writes, 1);
});
