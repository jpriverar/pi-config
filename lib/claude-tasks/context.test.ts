import assert from "node:assert/strict";
import test from "node:test";
import { catalogViewFixture, P } from "../work-catalog/test-fixtures.js";
import { state, NOW } from "../task-lifecycle/v2-test-fixtures.js";
import { buildTaskContext } from "./context.js";

function data() {
  const f = catalogViewFixture();
  const issue = f.issues[0];
  issue.status = "in_progress";
  issue.lifecycle = state({
    phase: "active",
    owner: { sessionId: "claude:owner", claimedAt: NOW, lastActivityAt: NOW },
  });
  issue.description = "Deliver the approved outcome";
  issue.nextStep = "Verify the behavior";
  return f;
}

test("Claude context and Herdr assignment come from the owned task, not browsing", () => {
  const f = data();
  const result = buildTaskContext(f.issues, f.catalog, "claude:owner");
  assert.match(result.text, /Deliver the approved outcome/);
  assert.match(result.text, /Verify the behavior/);
  assert.deepEqual(result.assignment, {
    state: "assigned",
    label: "Selected task",
    taskId: "zz-api",
    phase: "active",
    project: "API",
    area: "Product",
  });
  assert.equal(f.catalog.projects[P].name, "API");
});

test("browse selection filters the overview without hiding an out-of-view owned mission", () => {
  const f = data();
  const other = Object.values(f.catalog.projects).find(
    (project) => project.id !== P,
  )!;
  const result = buildTaskContext(f.issues, f.catalog, "claude:owner", [
    {
      type: "custom",
      customType: "jp-project-scope",
      data: { version: 2, scope: { kind: "project", projectId: other.id } },
    },
  ]);
  assert.match(result.text, /Deliver the approved outcome/);
  assert.match(result.text, /outside the selected view/);
  const overview = result.text.split("Browse-only task metadata")[1];
  assert.match(overview, /zz-other/);
  assert.doesNotMatch(overview, /zz-api/);
});

test("another conversation remains unassigned and does not receive the owned mission", () => {
  const f = data();
  const result = buildTaskContext(f.issues, f.catalog, "claude:another");
  assert.equal(result.assignment.state, "unassigned");
  assert.doesNotMatch(result.text, /Deliver the approved outcome/);
});

test("oversized missions are omitted rather than truncated into apparent authority", () => {
  const f = data();
  f.issues[0].description = "x".repeat(9000);
  const result = buildTaskContext(f.issues, f.catalog, "claude:owner");
  assert.match(result.text, /omitted/);
  assert.ok(result.text.length < 12_000);
});

test("unavailable and ambiguous ownership never display as unassigned", () => {
  const f = data();
  assert.equal(
    buildTaskContext(undefined, f.catalog, "claude:owner").assignment.state,
    "unavailable",
  );
  f.issues.push({ ...f.issues[0], id: "zz-duplicate" });
  assert.equal(
    buildTaskContext(f.issues, f.catalog, "claude:owner").assignment.state,
    "unavailable",
  );
});

test("prompt context replaces the browse listing with a count", () => {
  const f = data();
  const result = buildTaskContext(
    f.issues,
    f.catalog,
    "claude:owner",
    [],
    false,
  );
  assert.match(result.text, /Deliver the approved outcome/);
  assert.doesNotMatch(result.text, /Browse-only task metadata/);
  assert.match(result.text, /\d+ open task\(s\) in view; use task_list/);
});
