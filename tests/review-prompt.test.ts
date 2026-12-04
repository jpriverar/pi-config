import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DefaultResourceLoader,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(
  await readFile(join(repository, "package.json"), "utf8"),
);
// Expansion is native Pi behavior, but is not re-exported at the SDK root.
const sdkEntry = fileURLToPath(
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);
const { expandPromptTemplate } = await import(
  pathToFileURL(join(dirname(sdkEntry), "core/prompt-templates.js")).href
);

for (const [command, skillNames, instruction] of [
  [
    "review",
    ["correctness-review"],
    "Apply the `correctness-review` skill inline",
  ],
  [
    "review-quality",
    ["thermo-nuclear-code-quality-review"],
    "Apply the `thermo-nuclear-code-quality-review` skill inline",
  ],
  [
    "review-self",
    ["correctness-review", "thermo-nuclear-code-quality-review"],
    "start two fresh-context reviewers",
  ],
] as const) {
  test(`/${command} loads its canonical skills and forwards the review target`, async (t) => {
    const temporary = await mkdtemp(join(tmpdir(), "pi-review-prompts-"));
    t.after(() => rm(temporary, { recursive: true, force: true }));
    const loader = new DefaultResourceLoader({
      cwd: temporary,
      agentDir: join(temporary, "agent"),
      settingsManager: SettingsManager.inMemory({}),
      noExtensions: true,
      noThemes: true,
      noContextFiles: true,
      additionalSkillPaths: manifest.pi.skills.map((p: string) =>
        resolve(repository, p),
      ),
      additionalPromptTemplatePaths: manifest.pi.prompts.map((p: string) =>
        resolve(repository, p),
      ),
    });
    await loader.reload();
    const { prompts, diagnostics } = loader.getPrompts();
    assert.deepEqual(diagnostics, []);
    const prompt = prompts.find((p) => p.name === command);
    assert.ok(prompt, `/${command} is exposed by the package manifest`);
    assert.equal(prompt.filePath, join(repository, "prompts", `${command}.md`));
    assert.deepEqual(loader.getSkills().diagnostics, []);
    const target = "https://github.com/example/repo/pull/42";
    const expanded = expandPromptTemplate(`/${command} ${target}`, prompts);
    for (const skillName of skillNames) {
      assert.ok(
        loader.getSkills().skills.some((skill) => skill.name === skillName),
        `${skillName} is available to the consuming agent`,
      );
      assert.ok(
        expanded.includes(`\`${skillName}\``),
        `/${command} must select ${skillName}`,
      );
    }
    assert.ok(expanded.includes(instruction), `/${command} keeps its contract`);
    assert.ok(
      expanded.includes(target),
      "the requested target reaches the prompt",
    );
    assert.ok(
      !expanded.includes("$ARGUMENTS"),
      "no unbound target placeholder",
    );
  });
}
