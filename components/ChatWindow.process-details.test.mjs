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
  getCompactUserPreview,
  getDisplayableAssistantBlocks,
  getTurnAnchors,
  groupDisplayTasks,
  hasAssistantAnswer,
  hasTurnRef,
  isAssistantAborted,
  isHiddenCustomMessage,
  isSubagentNotificationMessage,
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
    if (ts.isCallExpression(node) && node.getText(source).includes("groupDisplayTasks(")) {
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

function MessageViewStub({ message, entryId, onFork, onEditContent, writtenFiles }) {
  if (message.role === "toolResult") return null;
  if (message.role === "user") {
    const actions = [onEditContent ? "edit" : "", onFork ? "fork" : ""].filter(Boolean).join(",");
    return React.createElement(
      "div",
      { "data-role": "user", "data-entry": entryId ?? "", "data-actions": actions },
      typeof message.content === "string" ? message.content : "",
    );
  }
  const summary = (message.content ?? []).map((b) => {
    if (b.type === "thinking") return `thinking:${b.thinking}`;
    if (b.type === "toolCall") return `tool:${b.toolName}:${b.toolCallId}`;
    if (b.type === "text") return `text:${b.text}`;
    return b.type;
  }).join("|");
  const stop = message.stopReason === "error"
    ? `error:${message.errorMessage ?? ""}`
    : message.stopReason === "aborted"
      ? "Stopped"
      : (message.stopReason ?? "");
  const files = (writtenFiles ?? []).map((f) => f.filePath).join(",");
  return React.createElement(
    "div",
    { "data-role": message.role, "data-stop": stop, "data-files": files },
    [summary, stop === "Stopped" ? "Stopped" : ""].filter(Boolean).join("|"),
  );
}

function renderChatTranscript({
  messages,
  entryIds = [],
  sessionBusy = false,
  isStreaming = false,
  pendingSearchScroll = null,
  editEntryId = null,
}) {
  const openTail = sessionBusy || isStreaming;
  const turnAnchors = getTurnAnchors(messages, { openTail });
  const messageKeys = messages.map((_, idx) => entryIds[idx] ?? `k-${idx}`);
  const context = createContext({
    React,
    Fragment: React.Fragment,
    useState: React.useState,
    useLayoutEffect: React.useLayoutEffect,
    messages,
    turnAnchors,
    entryIds,
    messageKeys,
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
    pendingSearchScroll,
    searchBlock: undefined,
    bashRunning: false,
    isNew: false,
    forkFromMessage: () => {},
    forkingEntryId: null,
    handleEditContent: () => {},
    cancelEdit: () => {},
    editEntryId,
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
    getCompactUserPreview,
    getDisplayableAssistantBlocks,
    getFinalAnswerViews,
    getTranscriptNotices,
    getTurnDurationMs,
    getVisibleRenderWindow,
    groupDisplayTasks,
    hasAssistantAnswer,
    hasTurnRef,
    isAssistantAborted,
    isHiddenCustomMessage,
    isSubagentNotificationMessage,
    keepWrittenFiles,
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

function makeToolStep(n, { timestamp, durationMs = 1000, resultTimestamp, cost = 0.0125, stopReason = "toolUse" }) {
  const step = [
    {
      role: "assistant",
      timestamp,
      durationMs,
      stopReason,
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } },
      content: [
        { type: "thinking", thinking: `Step ${n} reasoning` },
        { type: "toolCall", toolCallId: `call-${n}`, toolName: n % 2 === 1 ? "bash" : "write", input: { command: `cmd-${n}` } },
      ],
    },
  ];
  if (stopReason === "toolUse") {
    step.push({
      role: "toolResult",
      toolCallId: `call-${n}`,
      toolName: n % 2 === 1 ? "bash" : "write",
      content: [{ type: "text", text: `ok-${n}` }],
      isError: false,
      timestamp: resultTimestamp,
    });
  }
  return step;
}

test("merges Stopped -> User interjection -> completed answer into one task with compact bubble and chronological expanded order", () => {
  const baseTime = 1_700_000_000_000;
  // Segment 0: 15s active, ends Stopped after 2 tool calls; then a 10-minute idle pause.
  // Segment 1: 25s active, 4 tool calls + final assistant answer.
  const messages = [
    { role: "user", content: "Sync the local checkout to the actual state of the fork.", timestamp: baseTime },
    ...makeToolStep(1, { timestamp: baseTime + 1_000, durationMs: 2_000, resultTimestamp: baseTime + 7_000, cost: 0.01 }),
    ...makeToolStep(2, { timestamp: baseTime + 8_000, durationMs: 7_000, resultTimestamp: baseTime + 15_000, cost: 0.01, stopReason: "aborted" }),
    { role: "user", content: "1", timestamp: baseTime + 615_000 },
    ...makeToolStep(3, { timestamp: baseTime + 616_000, durationMs: 2_000, resultTimestamp: baseTime + 620_000, cost: 0.01 }),
    ...makeToolStep(4, { timestamp: baseTime + 621_000, durationMs: 2_000, resultTimestamp: baseTime + 626_000, cost: 0.01 }),
    ...makeToolStep(5, { timestamp: baseTime + 627_000, durationMs: 2_000, resultTimestamp: baseTime + 632_000, cost: 0.01 }),
    ...makeToolStep(6, { timestamp: baseTime + 633_000, durationMs: 2_000, resultTimestamp: baseTime + 638_000, cost: 0.01 }),
    {
      role: "assistant",
      timestamp: baseTime + 639_000,
      durationMs: 1_000,
      stopReason: "stop",
      content: [{ type: "text", text: "The checkout is now synced." }],
    },
  ];
  const entryIds = messages.map((_, idx) => `e-${idx}`);

  const { tree, html, ProcessDetailsGroup } = renderChatTranscript({ messages, entryIds });

  const groups = collectProcessGroups(tree);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, "collapsed");
  assert.equal(groups[0].props.defaultExpanded, false);
  assert.equal(groups[0].props.messageCount, 6);
  assert.equal(groups[0].props.toolCallCount, 6);
  assert.equal(groups[0].props.interjections?.length, 1);
  assert.equal(groups[0].props.interjections?.[0].text, "1");

  // Collapsed view: first user bubble -> compact interjection bubble [1] -> combined summary (15s + 25s = 40s, no 10m idle gap) -> final answer outside fold.
  assert.match(html, /aria-expanded="false"/);
  assert.equal((html.match(/data-interjection-bubble="true"/g) ?? []).length, 1);
  assert.ok(html.includes("6 messages · 6 tool calls · 1 user interjection · took 40s · $0.0600"));
  assert.ok(!html.includes("Step 1 reasoning"));
  assert.ok(!html.includes("call-3"));
  assert.ok(html.includes("text:The checkout is now synced."));

  const idxFirstUser = html.indexOf("Sync the local checkout to the actual state of the fork.");
  const idxCompactBubble = html.indexOf('data-interjection-bubble="true"');
  const idxSummary = html.indexOf("6 messages · 6 tool calls · 1 user interjection");
  const idxFinalAnswer = html.indexOf("text:The checkout is now synced.");
  assert.ok(idxFirstUser < idxCompactBubble && idxCompactBubble < idxSummary && idxSummary < idxFinalAnswer);

  // Expanded view: compact bubble disappears; original chronological order restored with full user actions intact.
  const expandedHtml = renderToStaticMarkup(
    React.createElement(ProcessDetailsGroup, {
      ...groups[0].props,
      defaultExpanded: true,
    }),
  );
  assert.match(expandedHtml, /aria-expanded="true"/);
  assert.equal((expandedHtml.match(/data-interjection-bubble="true"/g) ?? []).length, 0, "compact bubble hides while expanded");
  assert.equal((expandedHtml.match(/data-role="user"/g) ?? []).length, 1, "interjection appears once, never duplicated");
  assert.ok(expandedHtml.includes('data-actions="edit,fork"'), "full user message actions stay intact");

  const idxTool1 = expandedHtml.indexOf("tool:bash:call-1");
  const idxTool2Stopped = expandedHtml.indexOf("tool:write:call-2|Stopped");
  const idxUser1 = expandedHtml.indexOf('data-role="user"');
  const idxTool3 = expandedHtml.indexOf("tool:bash:call-3");
  const idxTool6 = expandedHtml.indexOf("tool:write:call-6");
  assert.ok(idxTool1 !== -1 && idxTool2Stopped > idxTool1 && idxUser1 > idxTool2Stopped && idxTool3 > idxUser1 && idxTool6 > idxTool3);
});

test("collapses preceding steps live on mid-run steer, then merges into one task once completed", () => {
  const baseTime = 1_700_000_000_000;
  const stepsBefore = Array.from({ length: 7 }, (_, i) => makeToolStep(i + 1, {
    timestamp: baseTime + (i * 20_000) + 1_000,
    durationMs: 2_000,
    resultTimestamp: baseTime + (i === 6 ? 152_000 : (i + 1) * 20_000),
    cost: 0.0125,
  })).flat();

  const initialMessages = [
    { role: "user", content: "Refactor the module", timestamp: baseTime },
    ...stepsBefore,
  ];
  const entryIds = initialMessages.map((_, idx) => `e-${idx}`);

  // Before interjection: live tail stays unfolded.
  const liveBefore = renderChatTranscript({
    messages: initialMessages,
    entryIds,
    sessionBusy: true,
    isStreaming: true,
  });
  assert.equal(collectProcessGroups(liveBefore.tree).length, 0);
  assert.ok(liveBefore.html.includes("Step 1 reasoning"));

  // Mid-run steer arrives while agent is still working: prior 7 steps collapse immediately above the live user message.
  const interjection = { role: "user", content: "Hold on, check foo.ts instead", timestamp: baseTime + 153_000 };
  const liveAfterSteer = renderChatTranscript({
    messages: [...initialMessages, interjection],
    entryIds: [...entryIds, undefined],
    sessionBusy: true,
    isStreaming: true,
  });
  const liveGroups = collectProcessGroups(liveAfterSteer.tree);
  assert.equal(liveGroups.length, 1);
  assert.equal(liveGroups[0].key, "collapsed");
  assert.ok(liveAfterSteer.html.includes("7 messages · 7 tool calls · took 2m 32s · $0.0875"));
  assert.ok(liveAfterSteer.html.indexOf("7 messages · 7 tool calls") < liveAfterSteer.html.indexOf("Hold on, check foo.ts instead"));

  // Once the steered continuation completes with a final answer, both segments merge into a single task summary.
  const completedMessages = [
    ...initialMessages,
    interjection,
    ...makeToolStep(8, { timestamp: baseTime + 154_000, durationMs: 2_000, resultTimestamp: baseTime + 160_000, cost: 0.0125 }),
    { role: "assistant", timestamp: baseTime + 161_000, durationMs: 1_000, stopReason: "stop", content: [{ type: "text", text: "Checked foo.ts and finished." }] },
  ];
  const completed = renderChatTranscript({
    messages: completedMessages,
    entryIds: completedMessages.map((_, idx) => `e-${idx}`),
    sessionBusy: false,
    isStreaming: false,
  });
  const completedGroups = collectProcessGroups(completed.tree);
  assert.equal(completedGroups.length, 1);
  assert.equal(completedGroups[0].props.messageCount, 8);
  assert.equal(completedGroups[0].props.toolCallCount, 8);
  assert.equal(completedGroups[0].props.interjections?.length, 1);
  assert.ok(completed.html.includes("8 messages · 8 tool calls · 1 user interjection"));
  assert.ok(completed.html.includes("text:Checked foo.ts and finished."));
});

test("merges earlier steered segments while keeping the newest active tail live, and merges all 3 when finished", () => {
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

  // While running after the second interjection: segments 0 + 1 merge into one collapsed group above "Second interjection", while segment 2 stays live.
  const live = renderChatTranscript({
    messages,
    entryIds: messages.map((_, idx) => `e-${idx}`),
    sessionBusy: true,
    isStreaming: true,
  });
  const liveGroups = collectProcessGroups(live.tree);
  assert.equal(liveGroups.length, 1);
  assert.equal(liveGroups[0].props.messageCount, 3);
  assert.equal(liveGroups[0].props.toolCallCount, 3);
  assert.equal(liveGroups[0].props.interjections?.length, 1);
  assert.ok(live.html.includes("3 messages · 3 tool calls · 1 user interjection · took 34s · $0.0600"));
  assert.ok(live.html.includes("Second interjection"));
  assert.ok(live.html.includes("Step 4 reasoning"));

  // Once finished with a final answer, all 3 segments merge into 1 summary with 2 user interjections.
  const finishedMessages = [
    ...messages,
    { role: "assistant", timestamp: baseTime + 46_000, durationMs: 1_000, stopReason: "stop", content: [{ type: "text", text: "All done." }] },
  ];
  const finished = renderChatTranscript({
    messages: finishedMessages,
    entryIds: finishedMessages.map((_, idx) => `e-${idx}`),
  });
  const finishedGroups = collectProcessGroups(finished.tree);
  assert.equal(finishedGroups.length, 1);
  assert.equal(finishedGroups[0].props.messageCount, 4);
  assert.equal(finishedGroups[0].props.toolCallCount, 4);
  assert.equal(finishedGroups[0].props.interjections?.length, 2);
  assert.equal((finished.html.match(/data-interjection-bubble="true"/g) ?? []).length, 2);
  assert.ok(finished.html.includes("4 messages · 4 tool calls · 2 user interjections · took 45s · $0.1000"));
  assert.ok(finished.html.includes("text:All done."));
});

test("does not merge across a completed assistant answer or a partial visible aborted answer", () => {
  const baseTime = 1_700_000_000_000;
  const completedTurns = [
    { role: "user", content: "Question 1", timestamp: baseTime },
    ...makeToolStep(1, { timestamp: baseTime + 1_000, resultTimestamp: baseTime + 5_000, cost: 0.01 }),
    { role: "assistant", timestamp: baseTime + 6_000, durationMs: 1_000, stopReason: "stop", content: [{ type: "text", text: "Answer 1" }] },
    { role: "user", content: "Follow-up 2", timestamp: baseTime + 10_000 },
    ...makeToolStep(2, { timestamp: baseTime + 11_000, resultTimestamp: baseTime + 15_000, cost: 0.01 }),
    { role: "assistant", timestamp: baseTime + 16_000, durationMs: 1_000, stopReason: "stop", content: [{ type: "text", text: "Answer 2" }] },
  ];
  const rendered = renderChatTranscript({ messages: completedTurns, entryIds: completedTurns.map((_, i) => `e-${i}`) });
  const groups = collectProcessGroups(rendered.tree);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].props.interjections, undefined);
  assert.equal(groups[1].props.interjections, undefined);
  assert.ok(rendered.html.includes("text:Answer 1"));
  assert.ok(rendered.html.includes("text:Answer 2"));

  // Aborted turn that already streamed visible text stays separate too.
  const partialAborted = [
    { role: "user", content: "Explain X", timestamp: baseTime },
    { role: "assistant", timestamp: baseTime + 1_000, durationMs: 1_000, stopReason: "aborted", content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "Half an answer" }] },
    { role: "user", content: "Continue", timestamp: baseTime + 5_000 },
    { role: "assistant", timestamp: baseTime + 6_000, durationMs: 1_000, stopReason: "stop", content: [{ type: "text", text: "Rest of answer" }] },
  ];
  const renderedPartial = renderChatTranscript({ messages: partialAborted, entryIds: partialAborted.map((_, i) => `e-${i}`) });
  assert.equal((renderedPartial.html.match(/data-interjection-bubble="true"/g) ?? []).length, 0);
  assert.ok(renderedPartial.html.includes("text:Half an answer"));
  assert.ok(renderedPartial.html.includes("text:Rest of answer"));
});

test("search reveal targeting a grouped user interjection expands the fold and hides the compact bubble", () => {
  const baseTime = 1_700_000_000_000;
  const messages = [
    { role: "user", content: "Initial", timestamp: baseTime },
    ...makeToolStep(1, { timestamp: baseTime + 1_000, resultTimestamp: baseTime + 5_000, cost: 0.01, stopReason: "aborted" }),
    { role: "user", content: "needle-interjection", timestamp: baseTime + 10_000 },
    ...makeToolStep(2, { timestamp: baseTime + 11_000, resultTimestamp: baseTime + 15_000, cost: 0.01 }),
    { role: "assistant", timestamp: baseTime + 16_000, durationMs: 1_000, stopReason: "stop", content: [{ type: "text", text: "Done" }] },
  ];
  const entryIds = messages.map((_, i) => `e-${i}`);
  const { html } = renderChatTranscript({
    messages,
    entryIds,
    pendingSearchScroll: { sessionId: "s1", entryId: "e-2" },
  });
  assert.match(html, /aria-expanded="true"/);
  assert.equal((html.match(/data-interjection-bubble="true"/g) ?? []).length, 0);
  assert.ok(html.includes('data-entry-id="e-2"'));
  assert.ok(html.includes("needle-interjection"));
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

  // Once a user message follows, the error turn stays separate (not merged) and collapses cleanly.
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
