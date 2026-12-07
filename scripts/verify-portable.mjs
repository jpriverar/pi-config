#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const authoredExecutables = new Set([
  "scripts/bootstrap-macos.sh",
  "bin/task-reconciler.mjs",
]);
const approvedRootFiles = new Set([
  ".gitignore",
  ".prettierignore",
  "LICENSE",
  "README.md",
  "THIRD_PARTY_NOTICES.md",
  "package-lock.json",
  "package.json",
  "tsconfig.json",
  "tsconfig.reconciler.json",
]);
const approvedRootDirectories = new Set([
  ".github",
  "bin",
  "docs",
  "extensions",
  "lib",
  "prompts",
  "scripts",
  "skills",
  "tests",
  "themes",
]);
const approvedPluginFiles = new Set([
  "plugins/claude-reviews/.claude-plugin/plugin.json",
  "plugins/claude-reviews/README.md",
  "plugins/claude-tasks/.claude-plugin/plugin.json",
  "plugins/claude-tasks/.mcp.json",
  "plugins/claude-tasks/README.md",
  "plugins/claude-tasks/hooks/hooks.json",
  "plugins/herdr-space-tabs/README.md",
  "plugins/herdr-space-tabs/herdr-plugin.toml",
  "plugins/herdr-space-tabs/sidebar.example.toml",
  "plugins/herdr-space-tabs/sync_tabs.py",
  "plugins/herdr-space-tabs/test_sync_tabs.py",
]);
const allowedUrlHosts = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "registry.npmjs.org",
  "opensource.org",
  "protesilaos.com",
  "www.apple.com",
  // npm records dependency funding links in package-lock.json.
  "opencollective.com",
  // Reserved TLD (RFC 6761) used as a never-resolving test address.
  "example.invalid",
]);
const workManagementHosts = new Set([
  "api.datadoghq.com",
  "app.datadoghq.com",
  "api.datadoghq.eu",
  "app.datadoghq.eu",
  ...["us3", "us5", "ap1", "ap2", "uk1"].flatMap((site) => [
    `api.${site}.datadoghq.com`,
    `${site}.datadoghq.com`,
  ]),
]);
const bootstrapArtifacts = new Set(["README.md", "scripts/bootstrap-macos.sh"]);
const forbiddenWorkMarker = ["data", "dog"].join("");
const approvedMetricKeys = new Set(["totalTokens"]);
const approvedCredentialIdentifiersByPath = new Map([
  ["extensions/shared/shell-command.ts", new Set(["tokens"])],
]);
const approvedPrivateLocationPaths = new Set([
  "extensions/worktree-pool/config.json",
]);
const placeholderValues = new Set([
  "placeholder",
  "redacted",
  "example",
  "changeme",
  "your_token_here",
  "your_api_key_here",
  "your_secret_here",
  "your_password_here",
  "raw-json-must-not-leak",
]);

function repositoryRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Error(`not a Git repository: ${error.message}`);
  }
}

function trackedEntries(root) {
  const output = execFileSync("git", ["ls-files", "-s", "-z"], {
    cwd: root,
    encoding: "buffer",
  });
  return output
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const match = /^(\d{6}) [0-9a-f]+ \d+\t(.+)$/.exec(entry);
      if (!match) throw new Error(`could not parse tracked entry: ${entry}`);
      return { mode: match[1], path: match[2] };
    });
}

function report(errors, path, rule) {
  errors.push(`${path}: ${rule}`);
}

function isApprovedPath(path) {
  if (path.startsWith("plugins/")) return approvedPluginFiles.has(path);
  if (!path.includes("/")) return approvedRootFiles.has(path);
  return approvedRootDirectories.has(path.split("/", 1)[0]);
}

function validateTrackedPath(entry, errors) {
  const { mode, path } = entry;
  if (!isApprovedPath(path)) report(errors, path, "unapproved top-level path");
  if (mode === "120000") report(errors, path, "tracked symlink is forbidden");
  if (mode === "160000") report(errors, path, "Git submodule is forbidden");
  if (mode.endsWith("755")) {
    if (!authoredExecutables.has(path)) {
      report(errors, path, "executable mode is not reviewed");
    }
  } else if (mode !== "100644") {
    report(errors, path, `unsupported tracked mode ${mode}`);
  }

  const pathSegments = path.toLowerCase().split("/");
  const exactRuntimeSegments = new Set([
    "auth",
    "missions",
    "run-history",
    "research",
    "cache",
    "models",
    "mcp",
    ".beads",
    "beads-data",
    "subagent-artifacts",
  ]);
  if (
    pathSegments.some(
      (segment) =>
        exactRuntimeSegments.has(segment) ||
        segment === ".pi" ||
        /^sessions?$/.test(segment),
    )
  ) {
    report(errors, path, "runtime or private-data path is forbidden");
  }
}

function validateBinary(path, content, errors) {
  const first = content.subarray(0, 4);
  const magic = first.toString("hex");
  const isMachO = new Set([
    "feedface",
    "feedfacf",
    "cefaedfe",
    "cffaedfe",
    "cafebabe",
    "bebafeca",
  ]).has(magic);
  const isElf = magic === "7f454c46";
  const isPe =
    content.length >= 2 && content[0] === 0x4d && content[1] === 0x5a;
  if (isMachO) report(errors, path, "Mach-O content is forbidden");
  else if (isElf) report(errors, path, "ELF content is forbidden");
  else if (isPe) report(errors, path, "PE content is forbidden");
  else if (content.includes(0))
    report(errors, path, "NUL-containing content is forbidden");
}

function isPlaceholder(value) {
  const trimmed = value.trim().replace(/;$/, "").trim();
  const unquoted = trimmed.replace(/^(['"])(.*)\1$/, "$2").trim();
  const normalized = unquoted.toLowerCase();
  if (
    placeholderValues.has(normalized) ||
    normalized.startsWith("your_") ||
    /^<[^>]+>$/.test(unquoted) ||
    /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(unquoted) ||
    /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(unquoted) ||
    /^(?:process|import\.meta)\.env(?:\.|\[)/.test(unquoted) ||
    normalized === ""
  ) {
    return true;
  }

  if (["env", "file", "generated-fallback"].includes(normalized)) return true;
  return /^(?:[A-Za-z_$][\w$]*)(?:(?:\.[A-Za-z_$][\w$]*)|(?:\[[^\r\n\]]+\]))*(?:\([^\r\n]*\))?(?:\s*(?:\|\||\?\?)\s*(?:null|undefined))?(?:\s*})*$/.test(
    unquoted,
  );
}

function validateCredentials(path, text, errors) {
  const privateKeyHeader = ["-----BEGIN ", "PRIVATE", " KEY-----"].join("");
  if (text.includes(privateKeyHeader)) {
    report(errors, path, "private-key material is forbidden");
  }

  const authorization = new RegExp(
    ["author", "ization"].join("") +
      String.raw`\s*[:=]\s*['"]?(?!YOUR_|<|\$\{)(?:Bearer\s+|Basic\s+)?[A-Za-z0-9+/_.=-]{8,}`,
    "i",
  );
  if (authorization.test(text)) {
    report(errors, path, "non-placeholder authorization payload is forbidden");
  }

  const assignment =
    /(?:^|[\s{,])["']?([A-Za-z_][\w-]*)["']?\s*[:=]\s*([^\r\n,]+)/gim;
  const sensitiveKey =
    /(?:^|[_-])(?:api[_-]?keys?|tokens?|secrets?|passwords?|credentials?)(?:$|[_-])/i;
  for (const match of text.matchAll(assignment)) {
    if (!sensitiveKey.test(match[1])) continue;
    if (/(?:_PATTERN|Pattern)$/.test(match[1])) continue;
    if (approvedMetricKeys.has(match[1])) continue;
    // This literal is expanded by curl from its injected environment, not a key.
    if (
      path === "lib/work-management/datadog.ts" &&
      match[1] === "DD-API-KEY" &&
      match[2].trim() === '{{DD_API_KEY}}"'
    )
      continue;
    if (approvedCredentialIdentifiersByPath.get(path)?.has(match[1])) continue;
    if (!isPlaceholder(match[2])) {
      report(
        errors,
        path,
        `non-placeholder credential assignment for ${match[1]}`,
      );
      break;
    }
  }
}

function validatePrivateLocations(path, text, errors) {
  if (approvedPrivateLocationPaths.has(path)) return;

  const macHome = ["/", "Users", "/"].join("");
  const linuxHome = ["/", "home", "/"].join("");
  const workTree = ["~", "/", "d", "d", "/"].join("");
  const macPath = new RegExp(`${macHome}[A-Za-z0-9._-]+(?:/|$)`);
  const linuxPath = new RegExp(`${linuxHome}[A-Za-z0-9._-]+(?:/|$)`);
  if (macPath.test(text)) report(errors, path, "absolute macOS home path");
  if (linuxPath.test(text)) report(errors, path, "absolute Linux home path");
  if (text.includes(workTree)) report(errors, path, "private work-tree path");
}

function urlsInText(text) {
  return [...text.matchAll(/https?:\/\/[^\s<>'"`)\]]+/g)].map((match) =>
    match[0].replace(/[.,;:]$/, ""),
  );
}

function validateBootstrapArtifacts(path, text, errors) {
  if (!bootstrapArtifacts.has(path)) return;

  const runtimeStateReferences = [
    new RegExp(
      String.raw`(?:\$HOME|~)\/\.pi\/agent\/(?:auth\.json|models\.json|mcp\.json|sessions?(?:\/|$)|missions(?:\/|$)|run-history(?:\/|$)|research(?:\/|$)|cache(?:\/|$)|subagent-artifacts(?:\/|$))`,
    ),
    new RegExp(
      String.raw`(?:\$HOME|~)\/beads\/\.beads\/(?:issues\.jsonl|remotes(?:\/|$))`,
    ),
  ];
  if (runtimeStateReferences.some((pattern) => pattern.test(text))) {
    report(errors, path, "bootstrap runtime-state reference is forbidden");
  }

  const workIdentifier = new RegExp(
    String.raw`(^|[^A-Za-z0-9])${forbiddenWorkMarker}([^A-Za-z0-9]|$)`,
    "i",
  );
  if (workIdentifier.test(text)) {
    report(errors, path, "bootstrap work-only identifier is forbidden");
  }
}

function validateUrls(path, text, errors) {
  if (path === "package-lock.json") {
    let lock;
    try {
      lock = JSON.parse(text);
    } catch {
      report(errors, path, "package lock is not valid JSON");
      return;
    }
    const visit = (value) => {
      if (typeof value === "string") {
        for (const url of urlsInText(value)) {
          validateUrl(path, url, errors);
        }
      } else if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else if (value && typeof value === "object") {
        for (const item of Object.values(value)) visit(item);
      }
    };
    visit(lock);
    return;
  }

  for (const value of urlsInText(text)) {
    validateUrl(path, value, errors);
  }
}

function validateUrl(path, value, errors) {
  if (/^https?:\/\/host:port(?:\/|$)/.test(value) || value === "http://") {
    return;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    report(errors, path, `invalid URL ${JSON.stringify(value)}`);
    return;
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol === "https:" &&
    (path.startsWith("lib/work-management/") ||
      path === "tests/task-lifecycle-integration.test.ts") &&
    workManagementHosts.has(host)
  )
    return;
  if (
    url.protocol === "https:" &&
    path.startsWith("docs/") &&
    host === "docs.datadoghq.com"
  )
    return;
  if (
    path === "lib/work-management/datadog.test.ts" &&
    url.protocol === "http:" &&
    host === "127.0.0.1"
  )
    return;
  if (!allowedUrlHosts.has(host)) {
    report(errors, path, `URL host is not reviewed: ${url.hostname}`);
  }
}

function validateManifest(root, entries, errors) {
  if (!entries.some((entry) => entry.path === "package.json")) return;
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  } catch {
    report(errors, "package.json", "manifest is not valid JSON");
    return;
  }
  const tracked = new Set(entries.map((entry) => entry.path));
  for (const type of ["extensions", "prompts", "skills", "themes"]) {
    for (const resource of pkg.pi?.[type] ?? []) {
      if (typeof resource !== "string") {
        report(errors, "package.json", `${type} resource is not a string`);
        continue;
      }
      const normalized = resource.replace(/^\.\//, "");
      if (
        normalized === ".." ||
        normalized.startsWith("../") ||
        normalized.includes("/../") ||
        resolve(root, normalized) === dirname(root) ||
        !resolve(root, normalized).startsWith(`${root}${sep}`)
      ) {
        report(
          errors,
          "package.json",
          `${type} resource escapes repository: ${resource}`,
        );
        continue;
      }
      const found =
        tracked.has(normalized) ||
        [...tracked].some((candidate) =>
          candidate.startsWith(`${normalized}/`),
        );
      if (!found) {
        report(
          errors,
          "package.json",
          `missing tracked ${type} resource: ${resource}`,
        );
      }
    }
  }
}

function main() {
  const root = repositoryRoot();
  const entries = trackedEntries(root);
  const errors = [];

  for (const entry of entries) {
    validateTrackedPath(entry, errors);
    if (entry.mode === "120000" || entry.mode === "160000") continue;
    const content = readFileSync(resolve(root, entry.path));
    validateBinary(entry.path, content, errors);
    if (content.includes(0)) continue;
    const text = content.toString("utf8");
    validatePrivateLocations(entry.path, text, errors);
    validateCredentials(entry.path, text, errors);
    validateBootstrapArtifacts(entry.path, text, errors);
    validateUrls(entry.path, text, errors);
  }
  validateManifest(root, entries, errors);

  if (errors.length > 0) {
    console.error(errors.sort().join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log(`Portable package verified (${entries.length} tracked paths)`);
}

try {
  main();
} catch (error) {
  console.error(`portability verification failed: ${error.message}`);
  process.exitCode = 1;
}
