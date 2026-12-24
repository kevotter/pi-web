import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script, createContext } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const {
  collapsesProcessDetails,
  countToolCallBlocks,
  getDisplayableAssistantBlocks,
  getTurnAnchors,
  hasAssistantAnswer,
  hasTurnRef,
  isHiddenCustomMessage,
  isHiddenMessage,
  isSubagentNotificationMessage,
  splitFinalAssistantBlocks,
  sumCost,
} = await jiti.import("@/lib/message-display");
const { getFinalAnswerViews, keepWrittenFiles } = await jiti.import("@/lib/turn-views");
const { formatTurnDuration, getTurnDurationMs } = await jiti.import("@/lib/turn-duration");
const { extractTurnWrittenFiles } = await jiti.import("@/lib/turn-written-files");
const { getTranscriptNotices, summarizeCacheMisses } = await jiti.import("@/lib/transcript-notices");
const { getVisibleRenderWindow } = await jiti.import("@/lib/chat-lazy-load");
const { SIDE_BOUNDARY_MESSAGE_TYPE } = await jiti.import("@/lib/session-family");
const { cacheMissSummaryText, TRANSCRIPT_NOTICE_WARNING_COLOR } = await jiti.import("@/components/TranscriptNotices");
const { enLocale } = await jiti.import("@/lib/i18n/messages/en");
const enMessages = enLocale.messages;

const sourceText = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const source = ts.createSourceFile("ChatWindow.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function findFunctionDeclaration(name) {
  let found = null;
  (function visit(node) {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  })(source);
  assert.ok(found, `missing function ${name} in ChatWindow.tsx`);
  return found.getText(source);
}

function findTranscriptIife() {
  let found = null;
  (function visit(node) {
    if (found) return;
    if (ts.isCallExpression(node) && node.getText(source).includes("collapsesProcessDetails(")) {
      const expr = ts.isParenthesizedExpression(node.expression) ? node.expression.expression : node.expression;
      if (ts.isArrowFunction(expr) && expr.parameters.length === 0) {
        found = expr.getText(source);
        return;
      }
    }
    ts.forEachChild(node, visit);
  })(source);
  assert.ok(found, "missing transcript render IIFE in ChatWindow.tsx");
  return found;
}

const compiledTranscript = new Script(ts.transpileModule(
  `(() => {
    ${findFunctionDeclaration("hasFinalAssistantAnswer")}
    ${findFunctionDeclaration("findFinalAssistantIndex")}
    ${findFunctionDeclaration("ProcessDetailsGroup")}
    const renderTranscript = ${findTranscriptIife()};
    return { ProcessDetailsGroup, renderTranscript };
  })()`,
  {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      jsx: ts.JsxEmit.React,
    },
  },
).outputText);

function t(key, params) {
  let text = enMessages[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

function MessageViewStub({ message }) {
  if (message.role === "toolResult") return null;
  if (message.role === "user") {
    return React.createElement("div", { "data-role": "user" }, typeof message.content === "string" ? message.content : "");
  }
  const summary = (message.content ?? []).map((b) => {
    if (b.type === "thinking") return `thinking:${b.thinking}`;
    if (b.type === "toolCall") return `tool:${b.toolName}`;
    if (b.type === "text") return `text:${b.text}`;
    return b.type;
  }).join("|");
  const stop = message.stopReason === "error" ? `error:${message.errorMessage ?? ""}` : message.stopReason ?? "";
  return React.createElement("div", { "data-role": message.role, "data-stop": stop }, summary);
}

function renderChatTranscript({
  messages,
  entryIds = [],
  sessionBusy = false,
  isStreaming = false,
}) {
  const openTail = sessionBusy || isStreaming;
  const turnAnchors = getTurnAnchors(messages, { openTail });
  const messageKeys = messages.map((_, idx) => entryIds[idx] ?? `k-${idx}`);
  const context = createContext({
    React,
    Fragment: React.Fragment,
    useState: React.useState,
    useRef: React.useRef,
    useLayoutEffect: React.useLayoutEffect,
    useFoldInPlace: () => ({ ref: { current: null }, holdPlace: () => {} }),
    messages,
    turnAnchors,
    messageLabels: messages.map(() => []),
    entryIds,
    messageKeys,
    sideHistory: { hasInherited: false, collapsed: false, displayOffset: 0 },
    toggleSideContext: () => {},
    EntryLabelMark: () => null,
    liveUserEntryIds: new Map(),
    sessionBusy,
    isStreaming,
    hasEarlierMessages: false,
    visibleCount: 50,
    setSentinel: () => {},
    attachTranscriptRows: () => {},
    messageRefs: { current: [] },
    lastUserMsgRef: { current: null },
    finalAnswerViewCache: new WeakMap(),
    toolResultsMap: new Map(),
    subagentNotificationsMap: new Map(),
    toolClocks: new Map(),
    modelNames: new Map(),
    messageCwd: "/workspace",
    onOpenFile: undefined,
    onOpenSubagent: undefined,
    pendingSearchScroll: null,
    searchBlock: undefined,
    bashRunning: false,
    isNew: false,
    forkFromMessage: undefined,
    forkingEntryId: null,
    handleEditContent: undefined,
    cancelEdit: undefined,
    editEntryId: null,
    session: { id: "s1" },
    sessionIdRef: { current: "s1" },
    handleCompact: undefined,
    isCompacting: false,
    compactError: null,
    SideChatDivider: () => null,
    SubagentWakeupDivider: () => null,
    TranscriptNoticeLines: () => null,
    MessageView: MessageViewStub,
    SIDE_BOUNDARY_MESSAGE_TYPE,
    TRANSCRIPT_NOTICE_WARNING_COLOR,
    cacheMissSummaryText,
    collapsesProcessDetails,
    countToolCallBlocks,
    extractTurnWrittenFiles,
    formatTurnDuration,
    getDisplayableAssistantBlocks,
    getFinalAnswerViews,
    getTranscriptNotices,
    getTurnDurationMs,
    getVisibleRenderWindow,
    hasAssistantAnswer,
    hasTurnRef,
    isHiddenCustomMessage,
    isHiddenMessage,
    isSubagentNotificationMessage,
    keepWrittenFiles,
    splitFinalAssistantBlocks,
    sumCost,
    summarizeCacheMisses,
    t,
  });

  const { ProcessDetailsGroup, renderTranscript } = compiledTranscript.runInContext(context);
  const tree = renderTranscript();
  const html = renderToStaticMarkup(tree);
  return { tree, html, ProcessDetailsGroup };
}

function collectProcessGroups(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectProcessGroups(child, out);
    return out;
  }
  if (typeof node.type === "function" && node.type.name === "ProcessDetailsGroup") {
    out.push({ key: node.key, props: node.props });
  }
  if (node.props?.children) collectProcessGroups(node.props.children, out);
  return out;
}

function makeToolStep(n, { timestamp, durationMs = 1000, resultTimestamp, cost = 0.0125 }) {
  return [
    {
      role: "assistant",
      timestamp,
      durationMs,
      stopReason: "toolUse",
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } },
      content: [
        { type: "thinking", thinking: `Step ${n} reasoning` },
        { type: "toolCall", toolCallId: `call-${n}`, toolName: n % 2 === 1 ? "bash" : "write", input: { command: `cmd-${n}` } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: `call-${n}`,
      toolName: n % 2 === 1 ? "bash" : "write",
      content: [{ type: "text", text: `ok-${n}` }],
      isError: false,
      timestamp: resultTimestamp,
    },
  ];
}

test("collapses preceding thinking and tool calls into a summary row the moment a user interjection arrives mid-turn", () => {
  const baseTime = 1_700_000_000_000;
  const steps = Array.from({ length: 7 }, (_, i) => makeToolStep(i + 1, {
    timestamp: baseTime + (i * 20_000) + 1_000,
    durationMs: 2_000,
    resultTimestamp: baseTime + (i === 6 ? 152_000 : (i + 1) * 20_000),
    cost: 0.0125,
  })).flat();

  const initialMessages = [
    { role: "user", content: "Refactor the module", timestamp: baseTime },
    ...steps,
  ];
  const entryIds = initialMessages.map((_, idx) => `e-${idx}`);

  // Before the interjection: still live tail, so steps stay visible directly.
  const liveBefore = renderChatTranscript({
    messages: initialMessages,
    entryIds,
    sessionBusy: true,
    isStreaming: true,
  });
  assert.equal(collectProcessGroups(liveBefore.tree).length, 0);
  assert.ok(liveBefore.html.includes("Step 1 reasoning"));
  assert.ok(liveBefore.html.includes("tool:bash"));

  // The moment the user interjection arrives while the agent is still working:
  const interjection = { role: "user", content: "Hold on, check foo.ts instead", timestamp: baseTime + 153_000 };
  const afterInterjection = renderChatTranscript({
    messages: [...initialMessages, interjection],
    entryIds: [...entryIds, undefined],
    sessionBusy: true,
    isStreaming: true,
  });

  const groups = collectProcessGroups(afterInterjection.tree);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "collapsed");
  assert.equal(groups[0].props.defaultExpanded, false);
  assert.equal(groups[0].props.messageCount, 7);
  assert.equal(groups[0].props.toolCallCount, 7);

  // Rendered summary row is collapsed and matches the completed-turn format, with the user interjection below it.
  assert.match(afterInterjection.html, /aria-expanded="false"/);
  assert.ok(afterInterjection.html.includes("7 messages · 7 tool calls · took 2m 32s · $0.0875"));
  assert.ok(!afterInterjection.html.includes("Step 1 reasoning"), "thinking blocks stay hidden while collapsed");
  assert.ok(!afterInterjection.html.includes("tool:bash"), "tool-call blocks stay hidden while collapsed");
  assert.ok(afterInterjection.html.includes("Hold on, check foo.ts instead"));
  assert.ok(
    afterInterjection.html.indexOf("7 messages · 7 tool calls") < afterInterjection.html.indexOf("Hold on, check foo.ts instead"),
    "collapsed summary renders above the user interjection",
  );

  // Expanding the summary row reveals all preceding thinking and tool-call blocks and hides the folded cost aggregate.
  const expandedHtml = renderToStaticMarkup(
    React.createElement(afterInterjection.ProcessDetailsGroup, {
      ...groups[0].props,
      defaultExpanded: true,
    }),
  );
  assert.match(expandedHtml, /aria-expanded="true"/);
  assert.ok(expandedHtml.includes("Step 1 reasoning"));
  assert.ok(expandedHtml.includes("Step 7 reasoning"));
  assert.ok(expandedHtml.includes("tool:bash"));
  assert.ok(expandedHtml.includes("tool:write"));
  assert.ok(!expandedHtml.includes("$0.0875"), "expanded header drops aggregate cost");
});

test("keeps a terminal error turn expanded (#906) until a following user message arrives", () => {
  const baseTime = 1_700_000_000_000;
  const errorTurn = [
    { role: "user", content: "Run check", timestamp: baseTime },
    ...makeToolStep(1, { timestamp: baseTime + 1000, resultTimestamp: baseTime + 5000, cost: 0.01 }),
    { role: "assistant", content: [], stopReason: "error", errorMessage: "terminated", timestamp: baseTime + 6000, durationMs: 500 },
  ];

  // No following user message: stays expanded so earlier blocks remain visible (#906).
  const terminalError = renderChatTranscript({
    messages: errorTurn,
    entryIds: errorTurn.map((_, idx) => `e-${idx}`),
    sessionBusy: false,
    isStreaming: false,
  });
  const terminalGroups = collectProcessGroups(terminalError.tree);
  assert.equal(terminalGroups.length, 1);
  assert.equal(terminalGroups[0].key, "expanded");
  assert.equal(terminalGroups[0].props.defaultExpanded, true);
  assert.match(terminalError.html, /aria-expanded="true"/);
  assert.ok(terminalError.html.includes("Step 1 reasoning"));
  assert.ok(terminalError.html.includes("error:terminated"));

  // Once a user message follows, the key flips to "collapsed" so the prior steps collapse cleanly.
  const afterFollowUp = renderChatTranscript({
    messages: [...errorTurn, { role: "user", content: "Try again", timestamp: baseTime + 10_000 }],
    entryIds: [...errorTurn.map((_, idx) => `e-${idx}`), "e-user2"],
    sessionBusy: true,
    isStreaming: false,
  });
  const followUpGroups = collectProcessGroups(afterFollowUp.tree);
  assert.equal(followUpGroups.length, 1);
  assert.equal(followUpGroups[0].key, "collapsed");
  assert.equal(followUpGroups[0].props.defaultExpanded, false);
  assert.match(afterFollowUp.html, /aria-expanded="false"/);
  assert.ok(!afterFollowUp.html.includes("Step 1 reasoning"));
  assert.ok(afterFollowUp.html.includes("Try again"));
});

test("collapses each earlier segment across multiple mid-turn interjections while keeping the active tail live", () => {
  const baseTime = 1_700_000_000_000;
  const messages = [
    { role: "user", content: "Initial task", timestamp: baseTime },
    ...makeToolStep(1, { timestamp: baseTime + 1_000, resultTimestamp: baseTime + 10_000, cost: 0.01 }),
    ...makeToolStep(2, { timestamp: baseTime + 11_000, resultTimestamp: baseTime + 20_000, cost: 0.02 }),
    { role: "user", content: "First interjection", timestamp: baseTime + 21_000 },
    ...makeToolStep(3, { timestamp: baseTime + 22_000, resultTimestamp: baseTime + 35_000, cost: 0.03 }),
    { role: "user", content: "Second interjection", timestamp: baseTime + 36_000 },
    ...makeToolStep(4, { timestamp: baseTime + 37_000, resultTimestamp: baseTime + 45_000, cost: 0.04 }),
  ];

  const { tree, html } = renderChatTranscript({
    messages,
    entryIds: messages.map((_, idx) => `e-${idx}`),
    sessionBusy: true,
    isStreaming: true,
  });

  const groups = collectProcessGroups(tree);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].key, "collapsed");
  assert.equal(groups[0].props.defaultExpanded, false);
  assert.equal(groups[0].props.messageCount, 2);
  assert.equal(groups[0].props.toolCallCount, 2);

  assert.equal(groups[1].key, "collapsed");
  assert.equal(groups[1].props.defaultExpanded, false);
  assert.equal(groups[1].props.messageCount, 1);
  assert.equal(groups[1].props.toolCallCount, 1);

  assert.ok(html.includes("2 messages · 2 tool calls · took 20s · $0.0300"));
  assert.ok(html.includes("1 message · 1 tool call · took 14s · $0.0300"));
  assert.ok(!html.includes("Step 1 reasoning"));
  assert.ok(!html.includes("Step 3 reasoning"));
  // Active tail after the latest user interjection stays live and expanded.
  assert.ok(html.includes("Step 4 reasoning"));

  const completedMessages = [...messages, {
    role: "assistant",
    timestamp: baseTime + 46_000,
    stopReason: "stop",
    content: [{ type: "text", text: "Finished the task" }],
  }];
  const completed = renderChatTranscript({
    messages: completedMessages,
    entryIds: completedMessages.map((_, idx) => `e-${idx}`),
  });
  assert.deepEqual(collectProcessGroups(completed.tree).map(({ props }) => props.toolCallCount), [2, 1, 1]);
  assert.match(completed.html, /data-role="user">First interjection</);
  assert.match(completed.html, /data-role="user">Second interjection</);
  assert.doesNotMatch(completed.html, /\d+ user interjections?/);
});
