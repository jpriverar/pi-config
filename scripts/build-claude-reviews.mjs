import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const marketplaceRoot = resolve(
  process.argv[2] ?? join(source, ".claude-reviews-build/marketplace"),
);
const pluginRoot = join(marketplaceRoot, "plugins/review");
await mkdir(join(marketplaceRoot, ".claude-plugin"), { recursive: true });
await cp(join(source, "plugins/claude-reviews"), pluginRoot, {
  recursive: true,
});
for (const skill of [
  "correctness-review",
  "thermo-nuclear-code-quality-review",
  "explaining-technical-work",
])
  await cp(
    join(source, "skills", skill),
    join(pluginRoot, "resources", "skills", skill),
    {
      recursive: true,
    },
  );
// Preserve relative links; only the review directories are registered in the manifest.
await cp(
  join(source, "skills/development-workflow"),
  join(pluginRoot, "resources/skills/development-workflow"),
  { recursive: true },
);
await mkdir(join(pluginRoot, "commands"), { recursive: true });
for (const [command, prompt, skills] of [
  ["correctness", "review", ["correctness-review"]],
  ["quality", "review-quality", ["thermo-nuclear-code-quality-review"]],
  [
    "self",
    "review-self",
    ["correctness-review", "thermo-nuclear-code-quality-review"],
  ],
]) {
  let qualified = await readFile(
    join(source, "prompts", prompt + ".md"),
    "utf8",
  );
  for (const skill of skills) {
    const next = qualified.replaceAll(
      "`" + skill + "`",
      "`review:" + skill + "`",
    );
    if (next === qualified)
      throw new Error(`Review prompt ${prompt} no longer names ${skill}`);
    qualified = next;
  }
  await writeFile(join(pluginRoot, "commands", command + ".md"), qualified);
}
for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"])
  await cp(join(source, file), join(pluginRoot, file));
let sourceRevision = "unknown";
let sourceDirty = true;
try {
  sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: source,
    encoding: "utf8",
  }).trim();
  sourceDirty = Boolean(
    execFileSync("git", ["status", "--porcelain"], {
      cwd: source,
      encoding: "utf8",
    }).trim(),
  );
} catch {
  /* Source archives need not include Git metadata. */
}
const hash = createHash("sha256");
const entries = await readdir(pluginRoot, {
  recursive: true,
  withFileTypes: true,
});
const files = entries
  .filter((file) => file.isFile())
  .map((file) => relative(pluginRoot, join(file.parentPath, file.name)))
  .filter((file) => file !== "build.json")
  .sort();
for (const file of files)
  hash
    .update(file + "\0")
    .update(await readFile(join(pluginRoot, file)))
    .update("\0");
const build = {
  sourceRevision,
  sourceDirty,
  contentSha256: hash.digest("hex"),
};
await writeFile(
  join(pluginRoot, "build.json"),
  JSON.stringify(build, null, 2) + "\n",
);
const manifest = JSON.parse(
  await readFile(join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"),
);
await writeFile(
  join(marketplaceRoot, ".claude-plugin/marketplace.json"),
  JSON.stringify(
    {
      name: "jp-reviews",
      owner: { name: "JP Rivera Ruiz" },
      plugins: [
        {
          name: manifest.name,
          source: "./plugins/review",
          version: manifest.version,
          description: manifest.description,
        },
      ],
    },
    null,
    2,
  ) + "\n",
);
console.log(JSON.stringify({ marketplaceRoot, pluginRoot, ...build }, null, 2));
