import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const source = fileURLToPath(new URL("../", import.meta.url));

test("standalone reviews bundle keeps shared sources and inline command contracts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-reviews-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const built = spawnSync(
    process.execPath,
    [join(source, "scripts/build-claude-reviews.mjs"), root],
    { cwd: source, encoding: "utf8" },
  );
  assert.equal(built.status, 0, built.stderr);
  const info = JSON.parse(built.stdout);
  const plugin = info.pluginRoot;
  const manifest = JSON.parse(
    await readFile(join(plugin, ".claude-plugin/plugin.json"), "utf8"),
  );
  assert.equal(manifest.name, "review");
  const marketplace = JSON.parse(
    await readFile(join(root, ".claude-plugin/marketplace.json"), "utf8"),
  );
  assert.deepEqual(
    marketplace.plugins.map((entry: { name: string; source: string }) => [
      entry.name,
      entry.source,
    ]),
    [["review", "./plugins/review"]],
  );
  assert.deepEqual(manifest.skills, [
    "./resources/skills/correctness-review",
    "./resources/skills/thermo-nuclear-code-quality-review",
    "./resources/skills/explaining-technical-work",
  ]);
  for (const file of [
    ".mcp.json",
    "hooks",
    "skills/development-workflow/SKILL.md",
  ])
    await assert.rejects(access(join(plugin, file)));
  for (const skill of [
    "correctness-review",
    "thermo-nuclear-code-quality-review",
    "explaining-technical-work",
  ]) {
    assert.equal(
      await readFile(
        join(plugin, "resources", "skills", skill, "SKILL.md"),
        "utf8",
      ),
      await readFile(join(source, "skills", skill, "SKILL.md"), "utf8"),
    );
  }
  for (const [command, prompt, skills, inline] of [
    ["correctness", "review", ["correctness-review"], true],
    ["quality", "review-quality", ["thermo-nuclear-code-quality-review"], true],
    [
      "self",
      "review-self",
      ["correctness-review", "thermo-nuclear-code-quality-review"],
      false,
    ],
  ] as const) {
    const original = await readFile(
      join(source, "prompts", prompt + ".md"),
      "utf8",
    );
    const contents = await readFile(
      join(plugin, "commands", command + ".md"),
      "utf8",
    );
    assert.equal(
      contents,
      skills.reduce(
        (text, skill) =>
          text.replaceAll("`" + skill + "`", "`review:" + skill + "`"),
        original,
      ),
    );
    for (const skill of skills)
      assert.ok(contents.includes("`review:" + skill + "`"));
    assert.ok(contents.includes("$ARGUMENTS"));
    // Self-review exists to escape the author's context, so only it delegates.
    assert.equal(contents.includes("Do not spawn a subagent"), inline);
  }
  const files = await readdir(join(plugin, "resources/skills"), {
    recursive: true,
    withFileTypes: true,
  });
  for (const file of files) {
    assert.equal(file.isSymbolicLink(), false);
    if (!file.isFile() || !file.name.endsWith(".md")) continue;
    const path = join(file.parentPath, file.name);
    const content = await readFile(path, "utf8");
    for (const match of content.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const link = match[1].split("#")[0];
      if (!link || /^(https?:|mailto:)/.test(link)) continue;
      await access(new URL(link, pathToFileURL(path)));
    }
    const fromSource = join(source, relative(join(plugin, "resources"), path));
    assert.equal(content, await readFile(fromSource, "utf8"));
  }
  const validation = spawnSync("claude", ["plugin", "validate", plugin], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(validation.status, 0, validation.stdout + validation.stderr);
  assert.deepEqual((await readdir(join(plugin, "commands"))).sort(), [
    "correctness.md",
    "quality.md",
    "self.md",
  ]);
  for (const command of ["correctness", "quality", "self"])
    assert.ok(
      (validation.stdout + validation.stderr).includes("review:" + command),
    );
  assert.ok(
    !(validation.stdout + validation.stderr).includes(
      "review:development-workflow",
    ),
  );
  if (process.env.CLAUDE_REVIEWS_NATIVE_TEST === "1") {
    for (const [command, skill] of [
      ["correctness", "correctness-review"],
      ["quality", "thermo-nuclear-code-quality-review"],
    ]) {
      const result = await runNativeReview(root, plugin, command, skill);
      t.diagnostic(
        JSON.stringify(
          { command, contentSha256: info.contentSha256, ...result },
          null,
          2,
        ),
      );
    }
  }
});

async function runNativeReview(
  root: string,
  plugin: string,
  command: string,
  skill: string,
) {
  const profile = join(root, command + "-profile");
  await mkdir(profile);
  const target = join(root, command + ".ts");
  const code =
    command === "correctness"
      ? "export function total(price: number, quantity: number) { return price + quantity; }\n"
      : "class Value { constructor(readonly value: number) {} }\nclass Factory { wrap(value: number) { return new Value(value); } }\nexport function total(price: number, quantity: number) { const f = new Factory(); return f.wrap(price).value * f.wrap(quantity).value; }\n";
  await writeFile(target, code);
  const contract =
    command === "correctness"
      ? "The contract is unit price multiplied by quantity."
      : "This change replaced the direct expression price * quantity with the classes and wrappers in this file. Evaluate that structural change.";
  const run = spawnSync(
    "claude",
    [
      "--print",
      "--verbose",
      "--output-format",
      "stream-json",
      "--model",
      "sonnet",
      "--setting-sources",
      "",
      "--plugin-dir",
      plugin,
      "--permission-mode",
      "default",
      "--tools",
      "Read,Skill,Agent",
      "--allowedTools",
      "Read",
      "Skill",
      "--max-turns",
      "8",
      "--",
      `/review:${command} ${target}\n${contract}\nThis is a bounded read-only review of the provided fixture. Do not edit files, post externally, or delegate.`,
    ],
    {
      cwd: root,
      input: "",
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        CLAUDE_CONFIG_DIR: profile,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
      },
    },
  );
  assert.equal(run.status, 0, run.stderr || String(run.error));
  const events = run.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const calls = events
    .filter((e) => e.type === "assistant")
    .flatMap((e) => e.message?.content ?? [])
    .filter((b) => b.type === "tool_use");
  const result = events.filter((e) => e.type === "result").pop();
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  assert.equal(result?.is_error, false, JSON.stringify(result));
  assert.deepEqual(result.permission_denials ?? [], []);
  assert.ok(
    calls.some(
      (c) => c.name === "Skill" && c.input.skill === "review:" + skill,
    ),
    JSON.stringify(calls),
  );
  assert.ok(
    calls.every((c) => ["Read", "Skill"].includes(c.name)),
    "review must stay inline and read-only",
  );
  assert.equal(await readFile(target, "utf8"), code);
  for (const name of [
    "correctness-review",
    "thermo-nuclear-code-quality-review",
    "explaining-technical-work",
  ])
    assert.ok(init.skills.includes("review:" + name));
  assert.ok(!init.skills.includes("review:development-workflow"));
  assert.match(
    result.result,
    command === "correctness"
      ? /multipl|\*/i
      : /wrapper|indirection|abstraction|simpl/i,
  );
  return {
    calls: calls.map((c) => ({ name: c.name, input: c.input })),
    result: result.result,
    duration_ms: result.duration_ms,
    modelUsage: result.modelUsage,
  };
}
