import { A, P, catalogFixture } from "../lib/work-catalog/test-fixtures.js";
import assert from "node:assert/strict";
import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
} from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { SESSION_PROJECT_ENTRY_TYPE } from "../lib/session-project.js";

const execFileAsync = promisify(execFile);
const scriptRepository = dirname(dirname(fileURLToPath(import.meta.url)));
const publicManifest = {
  extensions: [
    "./extensions/compact-tools/index.ts",
    "./extensions/force-push/index.ts",
    "./extensions/permission-gate/index.ts",
    "./extensions/plan-progress/index.ts",
    "./extensions/styled-editor/index.ts",
    "./extensions/herdr-ask-user-bridge/index.ts",
    "./extensions/herdr-clone/index.ts",
    "./extensions/session-clear/index.ts",
    "./extensions/wakeups/index.ts",
    "./extensions/worktree-pool/index.ts",
    "./extensions/task-lifecycle/index.ts",
    "./extensions/project-status/index.ts",
    "./extensions/tasks-overlay/index.ts",
  ],
  skills: [
    "./skills/grill-me",
    "./skills/thinking-partner",
    "./skills/handoff",
    "./skills/correctness-review",
    "./skills/thermo-nuclear-code-quality-review",
    "./skills/standup",
    "./skills/explaining-technical-work",
    "./skills/development-workflow",
    "./skills/writing-rfcs",
  ],
  prompts: [
    "./prompts/review.md",
    "./prompts/review-quality.md",
    "./prompts/review-self.md",
  ],
  themes: ["./themes/modus-vivendi-tinted.json", "./themes/gold-rush.json"],
};

function packageArgument(argv: string[]): string {
  if (argv.length === 0) return scriptRepository;
  const index = argv.indexOf("--package");
  if (index === -1 || !argv[index + 1] || argv.length !== 2) {
    throw new Error("usage: pi-smoke.ts --package <package-directory>");
  }
  return resolve(argv[index + 1]);
}

// Separate module paths prevent cached policy from crossing writer modes.
export async function createSmokePackage(
  packagePath: string,
  directory: string,
  lifecycleWriteVersion: 1 | 2,
): Promise<string> {
  mkdirSync(directory);
  for (const resource of [
    "package.json",
    "extensions",
    "lib",
    "skills",
    "prompts",
    "themes",
  ]) {
    await cp(join(packagePath, resource), join(directory, resource), {
      recursive: true,
      dereference: true,
    });
  }
  symlinkSync(
    join(scriptRepository, "node_modules"),
    join(directory, "node_modules"),
    "dir",
  );
  const policyPath = join(directory, "extensions/task-lifecycle/config.json");
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  writeFileSync(
    policyPath,
    JSON.stringify({ ...policy, lifecycleWriteVersion }),
  );
  return directory;
}

function guardedCleanup(path: string) {
  const temporaryRoot = resolve(tmpdir());
  const target = resolve(path);
  if (!target.startsWith(`${temporaryRoot}/`)) {
    throw new Error(`refusing unsafe cleanup: ${target}`);
  }
  rmSync(target, { recursive: true, force: true });
}

function createFakeBd(root: string) {
  const bin = join(root, "bin");
  const store = join(root, "beads", ".beads");
  const statePath = join(store, "state.json");
  const logPath = join(root, "bd-argv.jsonl");
  mkdirSync(bin, { recursive: true });
  mkdirSync(store, { recursive: true });
  writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        next: 3,
        ready: ["jp-ready"],
        projectRenames: '{"version":1,"aliases":{}}',
        projectArchives: '{"version":1,"archived":[]}',
        workCatalog: "",
        issues: [
          {
            id: "jp-ready",
            title: "Ready release task",
            status: "open",
            labels: ["workstream:public"],
          },
          {
            id: "jp-waiting",
            title: "Waiting dependency task",
            status: "open",
            labels: ["workstream:public"],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  const executable = join(bin, "bd");
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_BD_LOG, JSON.stringify(args) + "\\n");
const statePath = process.env.FAKE_BD_STATE;
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const clean = [];
for (let index = 0; index < args.length; index++) {
  if (args[index] === "--db") { index++; continue; }
  if (args[index] === "--json") continue;
  clean.push(args[index]);
}
const command = clean[0];
const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\\n");
const output = (value) => process.stdout.write(JSON.stringify(value));
if (command === "list") {
  const statusIndex = clean.indexOf("-s");
  const statuses = statusIndex === -1 ? [] : clean[statusIndex + 1].split(",");
  output(state.issues.filter((issue) => statuses.length === 0 || statuses.includes(issue.status)));
} else if (command === "ready") {
  output(state.issues.filter((issue) => state.ready.includes(issue.id) && issue.status === "open"));
} else if (command === "config") {
  const fields = {
    "custom.pi-project-renames": "projectRenames",
    "custom.pi-project-archives": "projectArchives",
    "custom.pi-work-catalog": "workCatalog",
  };
  const field = fields[clean[2]];
  if (clean[1] === "get" && field) {
    output({ key: clean[2], schema_version: 1, value: state[field] });
  } else if (clean[1] === "set" && field) {
    state[field] = clean[3];
    save();
    output({ key: clean[2], schema_version: 1, value: state[field] });
  } else {
    process.stderr.write("unsupported fake bd config command");
    process.exit(2);
  }
} else if (command === "create") {
  if (clean[1] === "MALFORMED") process.stdout.write("not-json");
  else {
    const labelIndex = clean.indexOf("-l");
    const metadataIndex = clean.indexOf("--metadata");
    const issue = {
      id: "jp-" + state.next++,
      title: clean[1],
      status: "open",
      labels: labelIndex === -1 ? [] : clean[labelIndex + 1].split(","),
      metadata: metadataIndex === -1 ? {} : JSON.parse(clean[metadataIndex + 1]),
    };
    state.issues.push(issue);
    state.ready.push(issue.id);
    save();
    output(issue);
  }
} else if (command === "show") {
  const issue = state.issues.find((candidate) => candidate.id === clean[1]);
  if (!issue) process.exit(2);
  output([issue]);
} else if (command === "update") {
  const issue = state.issues.find((candidate) => candidate.id === clean[1]);
  if (!issue) process.exit(2);
  if (clean.includes("--claim")) issue.status = "in_progress";
  const statusIndex = clean.indexOf("-s");
  if (statusIndex !== -1) issue.status = clean[statusIndex + 1];
  const metadataIndex = clean.indexOf("--metadata");
  if (metadataIndex !== -1) issue.metadata = JSON.parse(clean[metadataIndex + 1]);
  for (let index = 0; index < clean.length; index++) {
    if (clean[index] === "--add-label") issue.labels.push(clean[index + 1]);
    if (clean[index] === "--remove-label") issue.labels = issue.labels.filter((label) => label !== clean[index + 1]);
  }
  save();
  output([issue]);
} else if (command === "comments" && clean[1] === "add") {
  const issue = state.issues.find((candidate) => candidate.id === clean[2]);
  if (!issue) process.exit(2);
  output({ id: "comment-1" });
} else if (command === "close") {
  const issue = state.issues.find((candidate) => candidate.id === clean[1]);
  if (!issue) process.exit(2);
  issue.status = "closed";
  save();
  output([issue]);
} else {
  process.stderr.write("unsupported fake bd command: " + command);
  process.exit(2);
}
`,
  );
  chmodSync(executable, 0o755);
  return { bin, logPath, statePath, store };
}

function createPersistedSession(cwd: string, agentDirectory: string): string {
  const session = SessionManager.create(
    cwd,
    join(agentDirectory, "seed-sessions"),
  );
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Seeded smoke session" }],
    api: "openai-responses",
    provider: "smoke",
    model: "offline",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const sessionFile = session.getSessionFile();
  assert.ok(sessionFile, "seed session should persist to disk");
  return sessionFile;
}

type RpcRow = Record<string, any>;
type UiRequestRow = RpcRow & {
  type: "extension_ui_request";
  id: string;
  method: string;
};

type ProcessExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function waitForProcessGroupExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return true;
      // Darwin can report EPERM for zombie-only groups until they are reaped.
      if (code !== "EPERM") throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  return false;
}

async function boundedExit(
  exited: Promise<ProcessExit>,
  timeoutMs: number,
  description: string,
): Promise<ProcessExit> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      exited,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`${description} did not exit within ${timeoutMs}ms`),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function terminateProcessGroup(
  child: ChildProcess,
  exited: Promise<ProcessExit>,
  graceMs = 500,
  exitTimeoutMs = 2_000,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) {
    await boundedExit(exited, graceMs, "process");
    return;
  }

  if (!(await waitForProcessGroupExit(pid, graceMs))) {
    signalProcessGroup(child, "SIGTERM");
  }
  if (!(await waitForProcessGroupExit(pid, graceMs))) {
    signalProcessGroup(child, "SIGKILL");
  }
  await boundedExit(exited, exitTimeoutMs, `process ${pid}`);
  if (!(await waitForProcessGroupExit(pid, exitTimeoutMs))) {
    throw new Error(`process group ${pid} survived SIGKILL`);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function isProjectEntryForWorkstream(
  entry: RpcRow | undefined,
  workstream: string,
): boolean {
  return (
    entry?.type === "custom" &&
    entry.customType === SESSION_PROJECT_ENTRY_TYPE &&
    entry.data?.version === 1 &&
    entry.data?.workstream === workstream
  );
}

async function waitFor<T>(
  load: () => Promise<T>,
  ready: (value: T) => boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await load();
    if (ready(value)) return value;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function runRpc(
  packagePath: string,
  cwd: string,
  agentDirectory: string,
  fakeBd: ReturnType<typeof createFakeBd>,
  sessionPath?: string,
): Promise<RpcRow> {
  const pi = join(scriptRepository, "node_modules", ".bin", "pi");
  const sessionArguments = sessionPath
    ? ["--session", sessionPath]
    : ["--no-session"];
  const child = spawn(
    pi,
    ["-e", packagePath, "--mode", "rpc", "--offline", ...sessionArguments],
    {
      cwd,
      env: {
        ...process.env,
        BEADS_DIR: fakeBd.store,
        FAKE_BD_LOG: fakeBd.logPath,
        FAKE_BD_STATE: fakeBd.statePath,
        PATH: `${fakeBd.bin}:${process.env.PATH ?? ""}`,
        PI_CODING_AGENT_DIR: agentDirectory,
      },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const exited = new Promise<ProcessExit>((resolveExit) => {
    child.once("close", (code, signal) => resolveExit({ code, signal }));
  });
  const rows: RpcRow[] = [];
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const pending = new Map<
    string,
    { resolve: (row: RpcRow) => void; reject: (error: Error) => void }
  >();
  const uiRequests: UiRequestRow[] = [];
  const uiWaiters: Array<{
    description: string;
    predicate: (row: UiRequestRow) => boolean;
    resolve: (row: UiRequestRow) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  const failPending = (error: Error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    for (const waiter of uiWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  const releaseUiWaiter = (row: UiRequestRow) => {
    const index = uiWaiters.findIndex((waiter) => waiter.predicate(row));
    if (index === -1) {
      uiRequests.push(row);
      return;
    }
    const [waiter] = uiWaiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(row);
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    let row: RpcRow;
    try {
      row = JSON.parse(line);
    } catch {
      failPending(new Error(`Pi emitted non-JSON RPC output: ${line}`));
      return;
    }
    rows.push(row);
    if (
      row.type === "extension_ui_request" &&
      typeof row.id === "string" &&
      typeof row.method === "string"
    ) {
      releaseUiWaiter(row as UiRequestRow);
      return;
    }
    if (row.type === "response" && row.id && pending.has(row.id)) {
      pending.get(row.id)?.resolve(row);
      pending.delete(row.id);
    }
  });

  let nextId = 0;
  const request = (command: Record<string, unknown>) => {
    const id = `smoke-${++nextId}`;
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    return new Promise<RpcRow>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectRequest(
          new Error(`timed out waiting for ${command.type}; stderr: ${stderr}`),
        );
      }, 15_000);
      pending.set(id, {
        resolve(row) {
          clearTimeout(timer);
          resolveRequest(row);
        },
        reject(error) {
          clearTimeout(timer);
          rejectRequest(error);
        },
      });
    });
  };
  const waitForUiRequest = (
    description: string,
    predicate: (row: UiRequestRow) => boolean,
  ) => {
    const bufferedIndex = uiRequests.findIndex(predicate);
    if (bufferedIndex !== -1) {
      return Promise.resolve(uiRequests.splice(bufferedIndex, 1)[0]);
    }
    return new Promise<UiRequestRow>((resolveUi, rejectUi) => {
      const timer = setTimeout(() => {
        const index = uiWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index !== -1) uiWaiters.splice(index, 1);
        rejectUi(
          new Error(`timed out waiting for ${description}; stderr: ${stderr}`),
        );
      }, 15_000);
      uiWaiters.push({
        description,
        predicate,
        resolve: resolveUi,
        reject: rejectUi,
        timer,
      });
    });
  };
  const respondToUiRequest = (
    id: string,
    response: Record<string, unknown>,
  ) => {
    child.stdin.write(
      `${JSON.stringify({ type: "extension_ui_response", id, ...response })}\n`,
    );
  };

  try {
    const state = await request({ type: "get_state" });
    const commands = await request({ type: "get_commands" });
    if (!sessionPath) {
      await delay(100);
      const entries = await request({ type: "get_entries" });
      const invoked: RpcRow[] = [];
      for (const command of [
        "herdr-clone",
        "tasks",
        "plan-view",
        "spec-view",
        "plan-clear",
        "prompt",
      ]) {
        invoked.push(await request({ type: "prompt", message: `/${command}` }));
      }
      return { commands, entries, invoked, rows, state, stderr };
    }

    const projectPrompt = request({ type: "prompt", message: "/project" });
    const projectSelection = await waitForUiRequest(
      "/project selection",
      (row) => row.method === "select" && row.title === "Switch project",
    );
    const selectedProject = projectSelection.options?.find(
      (option: unknown) =>
        typeof option === "string" && option.startsWith("public —"),
    );
    assert.equal(
      typeof selectedProject,
      "string",
      "project selector should offer the fake public workstream",
    );
    respondToUiRequest(projectSelection.id, { value: selectedProject });
    const project = await projectPrompt;
    const scoped = await waitFor(
      async () => {
        const nextState = await request({ type: "get_state" });
        const nextEntries = await request({ type: "get_entries" });
        return { entries: nextEntries, state: nextState };
      },
      ({ entries: nextEntries }) =>
        nextEntries.data.entries.some((entry: RpcRow) =>
          isProjectEntryForWorkstream(entry, "public"),
        ),
      "persisted /project session state",
    );

    const clone = await request({ type: "clone" });
    assert.equal(clone.success, true, clone.error);
    const forked = await waitFor(
      async () => {
        const nextState = await request({ type: "get_state" });
        const nextEntries = await request({ type: "get_entries" });
        return { entries: nextEntries, state: nextState };
      },
      ({ entries: nextEntries, state: nextState }) => {
        return (
          nextState.data.sessionId !== scoped.state.data.sessionId &&
          nextState.data.sessionFile !== scoped.state.data.sessionFile &&
          nextEntries.data.entries.some((entry: RpcRow) =>
            isProjectEntryForWorkstream(entry, "public"),
          )
        );
      },
      "cloned project session state",
    );

    return {
      clone,
      commands,
      forkedEntries: forked.entries,
      forkedState: forked.state,
      project,
      projectSelection,
      rows,
      scopedEntries: scoped.entries,
      scopedState: scoped.state,
      selectedProject,
      state,
      stderr,
    };
  } finally {
    child.stdin.end();
    try {
      await terminateProcessGroup(child, exited);
    } catch (error) {
      throw new Error(
        `Pi RPC process-group shutdown failed; stderr: ${stderr}`,
        { cause: error },
      );
    }
  }
}

function discoverSkillFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return discoverSkillFiles(path);
    return entry.isFile() && entry.name === "SKILL.md" ? [path] : [];
  });
}

function plainTheme() {
  return {
    fg(_color: string, text: string) {
      return text;
    },
    bg(_color: string, text: string) {
      return `\x1b[48;5;17m${text}\x1b[49m`;
    },
    getBgAnsi(_color: string) {
      return "\x1b[48;5;17m";
    },
    bold(text: string) {
      return text;
    },
  };
}

async function createContractHarness(
  packagePath: string,
  cwd: string,
  fakeBd: ReturnType<typeof createFakeBd>,
) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const handlers = new Map<string, Function[]>();
  const eventHandlers = new Map<string, Function[]>();
  const entries: any[] = [];
  const documents: string[] = [];
  const notifications: string[] = [];
  const widgets = new Map<string, any>();
  const statuses = new Map<string, string | undefined>();
  let sessionName: string | undefined;
  let editorFactory: Function | undefined;
  let footerFactory: Function | undefined;
  const execCalls: string[][] = [];
  const theme = plainTheme();
  const duplicate = (kind: string, name: string) => {
    throw new Error(`duplicate ${kind}: ${name}`);
  };
  const pi = {
    registerTool(tool: any) {
      if (tools.has(tool.name)) duplicate("tool", tool.name);
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, command: any) {
      if (commands.has(name)) duplicate("command", name);
      commands.set(name, command);
    },
    registerShortcut(key: string, shortcut: any) {
      if (shortcuts.has(key)) duplicate("shortcut", key);
      shortcuts.set(key, shortcut);
    },
    registerEntryRenderer() {},
    on(name: string, handler: Function) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    events: {
      on(name: string, handler: Function) {
        eventHandlers.set(name, [...(eventHandlers.get(name) ?? []), handler]);
      },
      emit(name: string, payload: unknown) {
        for (const handler of eventHandlers.get(name) ?? []) handler(payload);
      },
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage() {},
    async exec(command: string, args: string[]) {
      execCalls.push([command, ...args]);
      try {
        const result = await execFileAsync(command, args, {
          cwd,
          env: {
            ...process.env,
            BEADS_DIR: fakeBd.store,
            FAKE_BD_LOG: fakeBd.logPath,
            FAKE_BD_STATE: fakeBd.statePath,
            PATH: `${fakeBd.bin}:${process.env.PATH ?? ""}`,
          },
        });
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error: any) {
        return {
          code: error.code ?? 1,
          stdout: error.stdout ?? "",
          stderr: error.stderr ?? "",
        };
      }
    },
    getSessionName() {
      return sessionName;
    },
    setSessionName(name: string) {
      sessionName = name || undefined;
    },
    getThinkingLevel() {
      return "off";
    },
  };
  const context = {
    hasUI: true,
    mode: "tui",
    model: undefined,
    getContextUsage() {
      return undefined;
    },
    sessionManager: {
      getSessionId: () => "smoke-contract-session",
      getEntries: () => entries,
      getBranch: () => [],
      getSessionName: () => pi.getSessionName(),
    },
    ui: {
      theme,
      setWidget(key: string, value: unknown) {
        widgets.set(key, value);
      },
      setStatus(key: string, value: string | undefined) {
        statuses.set(key, value);
      },
      notify(message: string) {
        notifications.push(message);
      },
      async custom(factory: Function, options?: any) {
        options?.onHandle?.({ hide() {} });
        const component = factory(
          { requestRender() {}, terminal: { rows: 24 } },
          theme,
          { matches: () => false },
          () => {},
        );
        documents.push(component.render(100).join("\n"));
      },
      setEditorComponent(factory: Function | undefined) {
        editorFactory = factory;
      },
      setFooter(factory: Function) {
        footerFactory = factory;
      },
    },
  };

  const manifest = JSON.parse(
    readFileSync(join(packagePath, "package.json"), "utf8"),
  );
  assert.deepEqual(manifest.pi, publicManifest);
  const previousBeadsDirectory = process.env.BEADS_DIR;
  process.env.BEADS_DIR = fakeBd.store;
  try {
    for (const extension of manifest.pi.extensions) {
      const entrypoint = resolve(packagePath, extension);
      const module = await import(pathToFileURL(entrypoint).href);
      module.default(pi as any);
    }
  } finally {
    if (previousBeadsDirectory === undefined) delete process.env.BEADS_DIR;
    else process.env.BEADS_DIR = previousBeadsDirectory;
  }
  return {
    commands,
    context,
    documents,
    entries,
    execCalls,
    footer: () => footerFactory,
    handlers,
    notifications,
    pi,
    shortcuts,
    statuses,
    styledEditor: () => editorFactory,
    tools,
    widgets,
  };
}

function render(component: { render(width: number): string[] }): string {
  return component.render(100).join("\n");
}

async function invokeTool(
  harness: Awaited<ReturnType<typeof createContractHarness>>,
  name: string,
  params: unknown,
) {
  const tool = harness.tools.get(name);
  assert.ok(tool, `${name} registered`);
  return tool.execute(
    `smoke-${name}`,
    params,
    new AbortController().signal,
    undefined,
    harness.context,
  );
}

async function verifyContractHarness(
  packagePath: string,
  cwd: string,
  fakeBd: ReturnType<typeof createFakeBd>,
  lifecycleWriteVersion: 1 | 2,
) {
  const harness = await createContractHarness(packagePath, cwd, fakeBd);
  assert.ok(
    harness.tools.has("work_catalog"),
    "catalog tool is registered by the task-domain extension",
  );

  if (lifecycleWriteVersion === 2) {
    await assert.rejects(
      invokeTool(harness, "task_claim", { taskId: "jp-waiting" }),
      /not natively ready/,
    );
    const state = JSON.parse(readFileSync(fakeBd.statePath, "utf8"));
    const waiting = state.issues.find(
      (issue: any) => issue.id === "jp-waiting",
    );
    assert.equal(waiting.status, "open");
    assert.equal(waiting.metadata, undefined);
  }

  const filed = await invokeTool(harness, "task_create", {
    title: "Release fixture",
    why: "Exercise package behavior",
    workstream: "public",
    needs_jp: false,
  });
  const created = filed.details;
  assert.equal(created.status, "open");
  assert.equal(created.lifecycle.version, lifecycleWriteVersion);
  assert.equal(created.lifecycle.phase, "actionable");
  const claimed = await invokeTool(harness, "task_claim", {
    taskId: created.id,
  });
  assert.equal(claimed.details.status, "in_progress");
  const updated = await invokeTool(harness, "task_update", {
    taskId: created.id,
    add_labels: ["verified"],
  });
  assert.ok(updated.details.metadata.piLifecycle);
  const logged = await invokeTool(harness, "task_log", {
    taskId: created.id,
    message: "Package smoke verified the active task.",
  });
  assert.equal(logged.details.lifecycle.phase, "active");
  const closed = await invokeTool(harness, "task_close", {
    taskId: created.id,
    kind: "completed",
    reason: "Smoke verified",
    evidenceArtifactIds: [],
  });
  assert.equal(closed.details.status, "closed");
  if (lifecycleWriteVersion === 2) {
    assert.equal(
      closed.details.lifecycle.owner?.sessionId,
      "smoke-contract-session",
    );
    const released = await invokeTool(harness, "task_release", {
      taskId: created.id,
      reason: "Smoke verified and fixture resources are released",
    });
    assert.equal(released.details.status, "closed");
    assert.equal(released.details.lifecycle.owner, null);
  }
  const commandCount = harness.execCalls.length;
  const previousDaemonConfig = process.env.PI_TASK_RECONCILER_CONFIG;
  process.env.PI_TASK_RECONCILER_CONFIG = join(cwd, "not-installed.json");
  try {
    await assert.rejects(
      invokeTool(harness, "task_reconcile", { taskId: created.id }),
      /Reconciliation failed \(unavailable\)/,
    );
    assert.equal(
      harness.execCalls.length,
      commandCount,
      "no local reconciliation fallback",
    );
  } finally {
    if (previousDaemonConfig === undefined)
      delete process.env.PI_TASK_RECONCILER_CONFIG;
    else process.env.PI_TASK_RECONCILER_CONFIG = previousDaemonConfig;
  }
  for (const call of harness.execCalls) {
    const wrapped = call[0] === "env";
    assert.deepEqual(
      call.slice(0, wrapped ? 3 : 1),
      wrapped ? ["env", "BD_BACKUP_ENABLED=false", "bd"] : ["bd"],
      `unexpected fixture command: ${JSON.stringify(call)}`,
    );
    const args = call.slice(wrapped ? 3 : 1);
    assert.ok(
      args.includes("--json"),
      `missing --json: ${JSON.stringify(call)}`,
    );
    const storeIndex = args.indexOf("--db");
    assert.ok(storeIndex >= 0, `missing --db: ${JSON.stringify(call)}`);
    assert.equal(args[storeIndex + 1], fakeBd.store);
  }
  await assert.rejects(
    invokeTool(harness, "task_create", {
      title: "MALFORMED",
      why: "Exercise contextual decoding error",
      needs_jp: false,
    }),
    (error: Error) => {
      assert.match(error.message, /create task/);
      assert.match(error.message, /bd returned malformed JSON/);
      assert.match(
        error.message,
        new RegExp(fakeBd.store.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );
      return true;
    },
  );

  await invokeTool(harness, "set_plan", {
    steps: ["First smoke step", "Second smoke step"],
    markdown: "Smoke plan\n\nPlan body",
  });
  await invokeTool(harness, "complete_step", { step: 1 });
  await invokeTool(harness, "set_spec", {
    markdown: "Smoke spec\n\nSpec body",
  });
  await harness.commands.get("plan-view").handler("", harness.context);
  await harness.commands.get("spec-view").handler("", harness.context);
  assert.match(harness.documents[0], /Smoke plan/);
  assert.match(harness.documents[1], /Smoke spec/);
  assert.match(harness.widgets.get("plan-progress").join("\n"), /1\/2/);

  const bash = harness.tools.get("bash");
  const result = await bash.execute(
    "compact-smoke",
    { command: "printf compact-smoke" },
    new AbortController().signal,
    undefined,
    { cwd },
  );
  const successRender = render(
    bash.renderResult(result, { expanded: true }, plainTheme(), {
      isError: false,
    }),
  );
  const errorRender = render(
    bash.renderResult(
      { content: [{ type: "text", text: "compact-error" }] },
      { expanded: false },
      plainTheme(),
      { isError: true },
    ),
  );
  assert.match(successRender, /compact-smoke/);
  assert.match(errorRender, /compact-error/);

  for (const handler of harness.handlers.get("session_start") ?? []) {
    await handler({ reason: "startup" }, harness.context);
  }
  assert.ok(harness.statuses.has("scheduled-wakeup"));
  assert.equal(harness.statuses.get("scheduled-wakeup"), undefined);
  const wakeups = await invokeTool(harness, "list_wakeups", {});
  assert.deepEqual(wakeups.details, { status: "ready" });
  await harness.commands.get("tasks").handler("", harness.context);
  assert.match(harness.documents.at(-1) ?? "", /Ready release task/);
  const statusWidget = harness.widgets.get("project-status");
  assert.equal(typeof statusWidget, "function");
  assert.match(render(statusWidget()), /1 ready.*1 waiting/);

  const editorFactory = harness.styledEditor();
  assert.ok(editorFactory);
  const editor = editorFactory(
    { terminal: { rows: 24 }, requestRender() {} },
    {
      borderColor: (text: string) => text,
      selectList: {
        selectedPrefix: (text: string) => text,
        selectedText: (text: string) => text,
        description: (text: string) => text,
        scrollInfo: (text: string) => text,
        noMatch: (text: string) => text,
      },
    },
    { matches: () => false },
  );
  editor.setText("styled smoke");
  editor.handleInput("\u001b[D");
  const editorLines = editor.render(40);
  assert.ok(
    editorLines.some((line: string) =>
      stripTerminalSequences(line).includes("styled smoke"),
    ),
  );
  assert.ok(
    editorLines
      .slice(0, -1)
      .every((line: string) => line.includes("\u001b[48;5;17m")),
  );
  assert.ok(
    editorLines
      .slice(0, -1)
      .every((line: string) => stripTerminalSequences(line).startsWith("█ ")),
  );
  assert.ok(
    editorLines
      .slice(0, -1)
      .every((line: string) => !stripTerminalSequences(line).includes("─")),
  );
  assert.equal(editorLines.at(-1), "");
  assert.deepEqual(harness.footer()?.().render(80), []);

  const catalog = catalogFixture();
  catalog.areas[A].publication = { mode: "local" };
  const state = JSON.parse(readFileSync(fakeBd.statePath, "utf8"));
  state.workCatalog = JSON.stringify(catalog);
  writeFileSync(fakeBd.statePath, JSON.stringify(state));
  writeFileSync(
    join(fakeBd.store, "pi-work-management.json"),
    JSON.stringify({
      version: 2,
      routingMode: "catalog",
      ddAuthPath: "/bin/true",
      curlPath: "/usr/bin/curl",
    }),
  );
  const listed = await invokeTool(harness, "work_catalog", {
    action: "list_projects",
    limit: 1,
  });
  assert.equal(listed.details.items[0].id, P);
  assert.equal(listed.details.items[0].description, "API consistency.");
  assert.ok(!JSON.stringify(listed).includes("ddAuthPath"));
  await invokeTool(harness, "work_catalog", {
    action: "select",
    scope: { kind: "project", projectId: P },
  });
  await assert.rejects(
    invokeTool(harness, "task_create", {
      title: "Missing placement fixture",
      why: "Browsing must not select task placement",
      needs_jp: false,
    }),
    /explicit project/i,
  );
  const scoped = await invokeTool(harness, "task_create", {
    title: "Scoped fixture",
    why: "Verify explicit project placement",
    projectId: P,
    needs_jp: false,
  });
  assert.deepEqual(scoped.details.metadata.piProject, {
    version: 1,
    projectId: P,
  });
  assert.equal(scoped.details.metadata.piWorkManagement, undefined);
}

async function verifySmoke(
  sourcePackage: string,
  lifecycleWriteVersion: 1 | 2,
) {
  const manifest = JSON.parse(
    readFileSync(join(sourcePackage, "package.json"), "utf8"),
  );
  assert.deepEqual(manifest.pi, publicManifest);

  const root = mkdtempSync(join(tmpdir(), "pi-package-smoke-"));
  try {
    const packagePath = await createSmokePackage(
      sourcePackage,
      join(root, "package"),
      lifecycleWriteVersion,
    );
    const workspace = join(root, "workspace");
    const agentDirectory = join(root, "agent");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(agentDirectory, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace });
    const fakeBd = createFakeBd(root);
    const persistedSession = createPersistedSession(workspace, agentDirectory);

    const rpc = await runRpc(packagePath, workspace, agentDirectory, fakeBd);
    const projectRpc = await runRpc(
      packagePath,
      workspace,
      agentDirectory,
      fakeBd,
      persistedSession,
    );
    for (const response of [
      rpc.state,
      rpc.commands,
      rpc.entries,
      ...rpc.invoked,
      projectRpc.project,
      projectRpc.clone,
      projectRpc.scopedState,
      projectRpc.scopedEntries,
      projectRpc.forkedState,
      projectRpc.forkedEntries,
    ]) {
      assert.equal(response.type, "response");
      assert.equal(response.success, true, response.error);
    }
    assert.equal(rpc.state.data.sessionFile, undefined);
    assert.ok(
      projectRpc.state.data.sessionFile,
      "project smoke should use a persisted session",
    );
    assert.ok(!rpc.rows.some((row: RpcRow) => row.type === "extension_error"));
    assert.ok(
      !projectRpc.rows.some((row: RpcRow) => row.type === "extension_error"),
    );
    for (const [label, result] of [
      ["package", rpc],
      ["project", projectRpc],
    ] as const) {
      assert.ok(
        !result.rows.some(
          (row: RpcRow) =>
            row.type === "agent_start" || row.type === "turn_start",
        ),
        `${label} smoke should not start a provider-backed agent turn`,
      );
    }
    const registered = rpc.commands.data.commands;
    const commandNames = registered.map((command: any) => command.name);
    assert.equal(new Set(commandNames).size, commandNames.length);
    for (const command of [
      "herdr-clone",
      "task-reconciler",
      "tasks",
      "project",
      "area",
      "plan-view",
      "spec-view",
      "plan-clear",
      "prompt",
    ]) {
      assert.ok(commandNames.includes(command), `${command} loaded in real Pi`);
    }
    const loadedPackagePaths = new Set<string>(
      registered
        .filter((command: any) => command.sourceInfo?.source === "cli")
        .map((command: any) => resolve(command.sourceInfo.path)),
    );
    const allowedPackagePaths = new Set<string>([
      ...publicManifest.extensions.map((path) => resolve(packagePath, path)),
      ...publicManifest.skills.flatMap((path) =>
        discoverSkillFiles(resolve(packagePath, path)),
      ),
    ]);
    for (const path of loadedPackagePaths) {
      assert.ok(
        allowedPackagePaths.has(path),
        `unexpected loaded resource: ${path}`,
      );
    }
    for (const skill of [...allowedPackagePaths].filter((path) =>
      path.endsWith("SKILL.md"),
    )) {
      assert.ok(
        loadedPackagePaths.has(skill),
        `skill was not loaded: ${skill}`,
      );
    }
    assert.equal(projectRpc.projectSelection.method, "select");
    assert.equal(projectRpc.projectSelection.title, "Switch project");
    assert.equal(projectRpc.projectSelection.options[0], "Global / no project");
    assert.match(
      projectRpc.selectedProject,
      /^public — .*Actionable: 1.*Waiting: 1/,
    );
    assert.equal(
      projectRpc.scopedState.data.sessionName,
      projectRpc.state.data.sessionName,
      "project selection must not rename the session",
    );
    assert.ok(
      projectRpc.scopedEntries.data.entries.some((entry: RpcRow) =>
        isProjectEntryForWorkstream(entry, "public"),
      ),
      "project selection should persist a versioned scope entry",
    );
    assert.notEqual(
      projectRpc.forkedState.data.sessionId,
      projectRpc.scopedState.data.sessionId,
    );
    assert.notEqual(
      projectRpc.forkedState.data.sessionFile,
      projectRpc.scopedState.data.sessionFile,
    );
    assert.equal(
      projectRpc.forkedState.data.sessionName,
      projectRpc.state.data.sessionName,
      "project integration must not replace the native cloned name",
    );
    assert.ok(
      projectRpc.forkedEntries.data.entries.some((entry: RpcRow) =>
        isProjectEntryForWorkstream(entry, "public"),
      ),
      "forked session should keep the persisted scope entry",
    );

    const startup = rpc.entries.data.entries.find(
      (entry: any) => entry.customType === "jp-work-startup",
    );
    assert.ok(startup, "startup task state was appended");
    const readiness = startup.data.state.active.map(
      (issue: any) => issue.readiness,
    );
    assert.deepEqual(readiness.sort(), ["ready", "waiting"]);

    await verifyContractHarness(
      packagePath,
      workspace,
      fakeBd,
      lifecycleWriteVersion,
    );
    console.log(
      `Pi package smoke verified (lifecycle v${lifecycleWriteVersion}, ${publicManifest.extensions.length} extensions, ${publicManifest.skills.length} skill roots, ${publicManifest.themes.length} themes)`,
    );
  } finally {
    guardedCleanup(root);
  }
}

async function main() {
  // The fake TUI must never publish fixture state into the caller's live pane.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("HERDR_")) delete process.env[key];
  }
  const packagePath = packageArgument(process.argv.slice(2));
  for (const lifecycleWriteVersion of [1, 2] as const) {
    await verifySmoke(packagePath, lifecycleWriteVersion);
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
