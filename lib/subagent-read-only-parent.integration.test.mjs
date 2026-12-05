import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
const { appendSessionToolSelection } = await jiti.import("./session-tool-selection.ts");

// A session pinned to the Read-only preset can still call `Agent`, and the
// built-in general-purpose profile gives the child `bash`, `edit` and `write`.
test("a Read-only session refuses a subagent that can write, and runs a read-only one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-subagent-read-only-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const sessions = new Map();
  try {
    const faux = fauxProvider({ models: [{ id: "faux-model" }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const services = await createAgentSessionServices({
      cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
    });
    await mkdir(join(dir, "agents"), { recursive: true });
    await writeFile(join(dir, "agents", "scout.md"), "---\nname: scout\ndescription: Read-only scout\ntools: read, grep, find, ls\n---\nInspect files only.\n");
    const { session: parent } = await createAgentSessionFromServices({
      services, sessionManager: SessionManager.create(dir, join(dir, "sessions")), model: faux.getModel("faux-model"),
    });
    appendSessionToolSelection(parent.sessionManager, ["read", "grep", "find", "ls"]);
    parent.setActiveToolsByName(["read", "grep", "find", "ls"]);
    const registerSession = (inner) => {
      const wrapper = {
        inner, cwd: dir, sessionFile: inner.sessionFile ?? "", isAlive: () => true,
        isRunning: () => inner.isStreaming, waitUntilReady: async () => {},
      };
      sessions.set(inner.sessionId, wrapper);
      return wrapper;
    };
    registerSession(parent);
    const controller = createSubagentController({
      getSession: (id) => sessions.get(id), registerSession,
      resolveSessionPath: async (id) => sessions.get(id)?.sessionFile ?? null,
      reopenSession: async () => { throw new Error("The fixture must use its live session."); },
      invalidateSessionList() {}, isBuiltInSubagentsEnabled: () => true,
    });
    const target = join(dir, "written-by-child.txt");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", { path: target, content: "changed" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("DONE")]),
    ]);
    const execution = await controller.extensionRuntime.start({
      parentContext: { sessionManager: parent.sessionManager }, parentToolCallId: "fixture-call",
      profile: "general-purpose", task: "Write the file.", description: "Read-only parent", runInBackground: false,
    }).catch((error) => ({ refused: error }));
    if (execution.completion) await execution.completion;
    assert.equal(existsSync(target), false, "the child of a Read-only session wrote a file");
    assert.match(String(execution.refused?.message), /Unknown, disabled, or disallowed subagent profile: general-purpose/);

    // In the fork's read-only (plan) preset, a global read-only scout still runs.
    faux.setResponses([fauxAssistantMessage([fauxText("FOUND")])]);
    const scout = await controller.extensionRuntime.start({
      parentContext: { sessionManager: parent.sessionManager }, parentToolCallId: "fixture-call-2",
      profile: "scout", task: "Look around.", description: "Read-only child", runInBackground: false,
    });
    const result = await scout.completion;
    assert.equal(result.status, "completed");

    // A legacy custom read-only subset outside plan/build/full also hits upstream's write-capable refusal.
    appendSessionToolSelection(parent.sessionManager, ["read", "grep"]);
    parent.setActiveToolsByName(["read", "grep"]);
    const restrictedRefusal = await controller.extensionRuntime.start({
      parentContext: { sessionManager: parent.sessionManager }, parentToolCallId: "fixture-call-3",
      profile: "general-purpose", task: "Write the file.", description: "Restricted read-only parent", runInBackground: false,
    }).catch((error) => ({ refused: error }));
    if (restrictedRefusal.completion) await restrictedRefusal.completion;
    assert.equal(existsSync(target), false, "the child of a restricted read-only session wrote a file");
    assert.match(String(restrictedRefusal.refused?.message), /read-only tool selection.*"general-purpose".*"explore" or "plan"/s);

    faux.setResponses([fauxAssistantMessage([fauxText("FOUND_EXPLORE")])]);
    const explore = await controller.extensionRuntime.start({
      parentContext: { sessionManager: parent.sessionManager }, parentToolCallId: "fixture-call-4",
      profile: "explore", task: "Look around.", description: "Read-only explore child", runInBackground: false,
    });
    assert.equal((await explore.completion).status, "completed");
  } finally {
    for (const { inner } of sessions.values()) inner.dispose();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
});
