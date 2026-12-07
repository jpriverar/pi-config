import { build } from "esbuild";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const exec = promisify(execFile);

/** @param {{outdir?: string}} [options] */
export async function buildClaudeTasks({
  outdir = join(packageRoot, ".claude-task-build/marketplace"),
} = {}) {
  const marketplaceRoot = resolve(outdir);
  const pluginRoot = join(marketplaceRoot, "plugins/task-lifecycle");
  await mkdir(join(marketplaceRoot, ".claude-plugin"), { recursive: true });
  await cp(join(packageRoot, "plugins/claude-tasks"), pluginRoot, {
    recursive: true,
  });
  await mkdir(join(pluginRoot, "skills"), { recursive: true });
  for (const skill of [
    "development-workflow",
    "correctness-review",
    "explaining-technical-work",
  ]) {
    await cp(
      join(packageRoot, "skills", skill),
      join(pluginRoot, "skills", skill),
      { recursive: true },
    );
  }
  await cp(join(packageRoot, "LICENSE"), join(pluginRoot, "LICENSE"));
  await cp(
    join(packageRoot, "THIRD_PARTY_NOTICES.md"),
    join(pluginRoot, "THIRD_PARTY_NOTICES.md"),
  );
  await build({
    entryPoints: [join(packageRoot, "lib/claude-tasks/cli.ts")],
    outfile: join(pluginRoot, "runtime.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
    legalComments: "eof",
    logLevel: "silent",
  });
  let sourceRevision = "unknown";
  let sourceDirty = true;
  try {
    sourceRevision = (
      await exec("git", ["rev-parse", "HEAD"], { cwd: packageRoot })
    ).stdout.trim();
    sourceDirty =
      (
        await exec("git", ["status", "--porcelain"], { cwd: packageRoot })
      ).stdout.trim().length > 0;
  } catch {
    /* Source archives need not include Git metadata. */
  }
  const bundleSha256 = createHash("sha256")
    .update(await readFile(join(pluginRoot, "runtime.mjs")))
    .digest("hex");
  await writeFile(
    join(pluginRoot, "build.json"),
    JSON.stringify({ sourceRevision, sourceDirty, bundleSha256 }, null, 2) +
      "\n",
  );
  await writeFile(
    join(marketplaceRoot, ".claude-plugin/marketplace.json"),
    JSON.stringify(
      {
        name: "jp-task-lifecycle",
        owner: { name: "JP Rivera Ruiz" },
        plugins: [
          {
            name: "task-lifecycle",
            source: "./plugins/task-lifecycle",
            version: "0.1.2",
            description: "Shared Beads task lifecycle and Herdr integration.",
          },
        ],
      },
      null,
      2,
    ) + "\n",
  );
  return {
    marketplaceRoot,
    pluginRoot,
    sourceRevision,
    sourceDirty,
    bundleSha256,
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const outdir = process.argv[2];
  buildClaudeTasks({ outdir })
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error) => {
      console.error(String(error));
      process.exitCode = 1;
    });
}
