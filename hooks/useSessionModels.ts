import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { agentStatusUrl, sendAgentCommand } from "@/lib/agent-client";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import { clampSupportedThinkingLevel, modelThinkingDefault } from "@/lib/model-thinking-defaults";
import { clampThinkingLevel } from "@/lib/thinking-levels";
import type { NoticeType } from "@/lib/notice-queue";

// The model and reasoning level of a chat, as its selectors show and change them: the
// folder's model list (with pi's `enabledModels` scope and the "all" list behind it), a
// fresh composer's picks and the defaults it starts from, an open session's live model,
// a switch in flight, and the saved defaults the selectors' star writes. useAgentSession
// owns the session; it tells this hook what a session read or start found
// (`syncLiveModel`, `applySessionRead`, `applyNewSessionStartState`), and reads the
// composer's picks (`newSessionModelOverrideRef`, `thinkingLevelOverrideRef`) to start one.

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ConcreteThinkingLevel = Exclude<ThinkingLevelOption, "auto">;

/**
 * What a fresh composer was told to use instead of the automatic choice. The
 * bar above it moves the composer to another folder by remounting it; these
 * go along with the draft. (The tool preset needs no carrying: a pick is the
 * browser's preference, which every fresh composer starts from.)
 */
export interface NewSessionChoices {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: ConcreteThinkingLevel | null;
}

function asConcreteThinkingLevel(value?: string | null): ConcreteThinkingLevel | null {
  if (!value || value === "auto") return null;
  return value as ConcreteThinkingLevel;
}

/** Preferred concrete level when pi has no explicit default: pick a middle level the model supports. */
export function defaultThinkingLevelFor(supported?: string[] | null): ConcreteThinkingLevel | null {
  if (!supported || supported.length === 0) return null;
  for (const want of ["medium", "high", "low", "minimal", "off"] as const) {
    if (supported.includes(want)) return want;
  }
  return supported[supported.length - 1] as ConcreteThinkingLevel;
}

export type SelectedModel = { provider: string; modelId: string };
export type ModelEntry = { id: string; name: string; provider: string; providerName: string; thinkingToggle?: boolean };
export type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  defaultThinkingLevel?: string | null;
  savedDefaultThinkingLevel?: string | null;
  modelThinkingDefaults?: Record<string, string>;
  fallbackThinkingLevel?: string | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  modelError?: string;
  modelScopeWarnings?: string[];
  isScoped?: boolean;
  /** The asked folder is gone and the list came from the repo its worktree branched from (#1891). */
  missingCwd?: string;
};

// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** What a session's live state says of its model. */
interface LiveModelState {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}

export interface SessionModelsOptions {
  isNew: boolean;
  session: { id: string; cwd: string } | null | undefined;
  newSessionCwd: string | null | undefined;
  /** The session as last read: its model, reasoning level, and whether it has messages yet. */
  context: { model?: SelectedModel | null; thinkingLevel?: string; messageCount: number } | undefined;
  initialChoices: NewSessionChoices | null;
  modelsRefreshKey: number | undefined;
  onNewSessionChoicesChange: ((choices: NewSessionChoices) => void) | undefined;
  addNotice: (notice: { id?: string; message: string; type?: NoticeType }) => void;
  // The session's own state, which a switch reads and waits on.
  sessionIdRef: MutableRefObject<string | null>;
  ensuringNewSessionRef: MutableRefObject<Promise<string | null> | null>;
  agentRunningRef: MutableRefObject<boolean>;
  bashRunningRef: MutableRefObject<boolean>;
  sessionHookMountedRef: MutableRefObject<boolean>;
  sessionMountGenerationRef?: MutableRefObject<number>;
  sessionReadIdRef?: MutableRefObject<number>;
  sessionReadAppliedIdRef?: MutableRefObject<number>;
  sessionSettingsReadFloorRef?: MutableRefObject<number>;
  /** useAgentSession's loadSession, defined after this hook runs. */
  loadSessionRef: MutableRefObject<(sid: string, showLoading?: boolean, includeState?: boolean, options?: { force?: boolean; fresh?: boolean }) => Promise<unknown>>;
}

export function useSessionModels(options: SessionModelsOptions) {
  const {
    isNew, session, newSessionCwd, context, initialChoices, modelsRefreshKey, onNewSessionChoicesChange, addNotice,
    sessionIdRef, ensuringNewSessionRef, agentRunningRef, bashRunningRef, sessionHookMountedRef, loadSessionRef,
  } = options;
  const fallbackGenerationRef = useRef(0);
  const fallbackReadIdRef = useRef(0);
  const fallbackReadAppliedIdRef = useRef(0);
  const fallbackSettingsReadFloorRef = useRef(0);
  const sessionMountGenerationRef = options.sessionMountGenerationRef ?? fallbackGenerationRef;
  const sessionReadIdRef = options.sessionReadIdRef ?? fallbackReadIdRef;
  const sessionReadAppliedIdRef = options.sessionReadAppliedIdRef ?? fallbackReadAppliedIdRef;
  const sessionSettingsReadFloorRef = options.sessionSettingsReadFloorRef ?? fallbackSettingsReadFloorRef;
  const loadSession = useCallback(
    (sid: string, showLoading?: boolean, includeState?: boolean, readOptions?: { force?: boolean; fresh?: boolean }) =>
      loadSessionRef.current(sid, showLoading, includeState, readOptions),
    [loadSessionRef],
  );

  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  // Whether a load has answered, so an empty list before it is not read as "no models".
  const [modelsListed, setModelsListed] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  // The session's or composer's folder, once a route said it no longer exists (#1422).
  // Kept apart by source: a model list read from a removed worktree's main repo
  // succeeds, and must not clear what a refused prompt reported.
  const [modelsMissingCwd, setModelsMissingCwd] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  const [isModelScopeActive, setIsModelScopeActive] = useState(false);
  // Every available model, fetched only when the selector switches to "all" or the
  // shown model is outside the scope; null until then and after each loadModels.
  const [allModelList, setAllModelList] = useState<ModelEntry[] | null>(null);
  const allModelsLoadRef = useRef<object | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(() => initialChoices?.model ?? null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [newSessionThinkingLevel, setNewSessionThinkingLevel] = useState<ConcreteThinkingLevel | null>(() => initialChoices?.thinkingLevel ?? null);
  const [newSessionDefaultThinkingLevel, setNewSessionDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  // The same, for a switch back to automatic to send once a pending start has answered.
  const newSessionDefaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const setDefaultThinkingLevel = useCallback((level: ConcreteThinkingLevel | null) => {
    newSessionDefaultThinkingLevelRef.current = level;
    setNewSessionDefaultThinkingLevel(level);
  }, []);
  const [modelThinkingDefaults, setModelThinkingDefaults] = useState<Record<string, string>>({});
  const [currentThinkingOverride, setCurrentThinkingOverride] = useState<ConcreteThinkingLevel | null>(null);
  const [liveThinkingLevel, setLiveThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [liveModel, setLiveModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(initialChoices?.model ?? null);
  const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel | null>(initialChoices?.thinkingLevel ?? null);
  const thinkingLevelChangeIdRef = useRef(0);
  // Invalidate old effort work at selection start, before any model RPC ACK.
  // Separate from effort picks and confirmed writes; A → B → A is still new.
  const modelSelectionEpochRef = useRef(0);
  const thinkingLevelPinsRef = useRef<Record<string, string>>({});
  const modelThinkingDefaultsRef = useRef<Record<string, string>>({});
  const modelThinkingLevelsRef = useRef<Record<string, string[]>>({});
  const displayModelRef = useRef<SelectedModel | null>(null);
  const defaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const modelSwitchPendingRef = useRef(false);
  const modelSwitchFlightRef = useRef<Promise<boolean> | null>(null);
  // Counts a model or level pick made here as it starts and as it lands: a state read started
  // before either must not put the earlier model or level back (`syncLiveModel(state, picks)`).
  const modelPicksRef = useRef(0);

  useEffect(() => {
    if (isNew) onNewSessionChoicesChange?.({ model: newSessionModel, thinkingLevel: newSessionThinkingLevel });
  }, [isNew, newSessionModel, newSessionThinkingLevel, onNewSessionChoicesChange]);

  const currentModel = currentModelOverride ?? liveModel ?? context?.model ?? pendingModel ?? null;
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : currentModel ?? (context?.messageCount === 0 ? newSessionDefaultModel : null);
  displayModelRef.current = displayModel;
  const savedDefaultThinkingLevel = displayModel
    ? asConcreteThinkingLevel(modelThinkingDefaults[`${displayModel.provider}/${displayModel.modelId}`])
    : null;
  const contextThinkingLevel = asConcreteThinkingLevel(
    context?.thinkingLevel && context.thinkingLevel !== "off"
      ? context.thinkingLevel
      : null,
  );
  const currentThinkingLevel = currentThinkingOverride ?? liveThinkingLevel ?? contextThinkingLevel;
  // A level the session has yet to start with shows as pi will run it on the shown
  // model: a level the model does not offer (a `null` in its thinkingLevelMap) moves to
  // the nearest it does (#1986). A live session's level is already pi's.
  const displayModelLevels = displayModel
    ? modelThinkingLevels[`${displayModel.provider}:${displayModel.modelId}`]
    : undefined;
  const startingThinkingLevel = (level: ConcreteThinkingLevel | null) =>
    level && displayModelLevels?.length ? clampThinkingLevel(level, displayModelLevels) : level;
  const displayThinkingLevel = isNew
    ? startingThinkingLevel(newSessionThinkingLevel ?? newSessionDefaultThinkingLevel)
    : currentThinkingLevel ?? (context?.messageCount === 0 ? startingThinkingLevel(newSessionDefaultThinkingLevel) : null);

  const syncLiveModel = useCallback((state?: LiveModelState, picks?: number) => {
    if (picks !== undefined && picks !== modelPicksRef.current) return;
    setLiveModel(state?.model
      ? { provider: state.model.provider, modelId: state.model.id }
      : null);
    if (state?.thinkingLevel !== undefined) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
    }
  }, []);

  /**
   * A session read was applied: a switch still in flight keeps its model, the reasoning
   * level override goes, and without the live state the read's own level shows.
   */
  const applySessionRead = useCallback((readThinkingLevel: string | null | undefined) => {
    // Check now, not inside a queued React updater: the pending ref can
    // change before a batched render processes it. A reload during a switch
    // must preserve both the target model and a newer explicit effort pick.
    if (!modelSwitchPendingRef.current) {
      setCurrentModelOverride(null);
      setCurrentThinkingOverride(null);
    }
    if (readThinkingLevel && readThinkingLevel !== "off") {
      setLiveThinkingLevel(asConcreteThinkingLevel(readThinkingLevel));
    }
  }, []);

  // The model and reasoning level a fresh composer's session started with, unless the user
  // picked others since `selectedModel` / `selectedThinkingLevel` were read.
  const applyNewSessionStartState = useCallback((
    state: { model?: SelectedModel | null; thinkingLevel?: string },
    selectedModel: SelectedModel | null,
    selectedThinkingLevel: ConcreteThinkingLevel | null,
  ) => {
    if (state.model && newSessionModelOverrideRef.current === selectedModel) {
      setPendingModel(state.model);
      if (!selectedModel) setNewSessionDefaultModel(state.model);
    }
    if (state.thinkingLevel && newSessionModelOverrideRef.current === selectedModel
      && thinkingLevelOverrideRef.current === selectedThinkingLevel) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      if (!selectedThinkingLevel) {
        setDefaultThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      }
    }
  }, [setDefaultThinkingLevel]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (modelSwitchPendingRef.current) return;
    const selectionEpoch = ++modelSelectionEpochRef.current;
    const generation = sessionMountGenerationRef.current;
    const midRun = agentRunningRef.current || bashRunningRef.current;
    // Never replace the run's messages to confirm a switch/reselect. Keep the
    // local write/read fences and effort epoch even on this live-state path.
    const readCanonicalModel = async (sid: string, includeState: boolean): Promise<{ state?: LiveModelState } | null> => {
      if (!midRun && !agentRunningRef.current && !bashRunningRef.current) {
        const loaded = await loadSession(sid, false, includeState, { fresh: true }) as
          | { status: "loaded"; agentState: { state?: LiveModelState } | null }
          | { status: "missing" | "stale" | "error" }
          | { state?: LiveModelState }
          | null
          | "error";
        if (!loaded || loaded === "error") return null;
        if ("status" in loaded) return loaded.status === "loaded" ? (loaded.agentState ?? null) : null;
        return loaded;
      }
      const settingsReadId = ++sessionReadIdRef.current;
      try {
        const res = await fetch(agentStatusUrl(sid));
        if (!res.ok) return null;
        const canonical = await res.json() as { state?: LiveModelState };
        if (!sessionHookMountedRef.current || sessionIdRef.current !== sid
          || sessionMountGenerationRef.current !== generation
          || modelSelectionEpochRef.current !== selectionEpoch
          || settingsReadId <= sessionSettingsReadFloorRef.current
          || settingsReadId < sessionReadAppliedIdRef.current) return null;
        sessionReadAppliedIdRef.current = settingsReadId;
        if (canonical.state) syncLiveModel(canonical.state);
        return canonical;
      } catch {
        return null;
      }
    };
    const target = { provider, modelId };
    if (displayModelRef.current?.provider === provider && displayModelRef.current?.modelId === modelId) {
      // Reselect rebinds saved definitions, not this model's default effort.
      // A fresh, uninitialized draft must stay a draft (no ensure_session).
      const sid = sessionIdRef.current;
      if (!sid) return;
      const effortChangeId = thinkingLevelChangeIdRef.current;
      const previousDraftEffort = thinkingLevelOverrideRef.current;
      const isCurrent = () => sessionHookMountedRef.current && sessionIdRef.current === sid
        && sessionMountGenerationRef.current === generation;
      modelSwitchPendingRef.current = true;
      modelPicksRef.current += 1;
      setModelSwitching(true);
      const flight = (async () => {
        let succeeded = true;
        try {
          await sendAgentCommand(sid, { type: "set_model", provider, modelId });
          sessionSettingsReadFloorRef.current = sessionReadIdRef.current;
        } catch (e) {
          succeeded = false;
          if (isCurrent()) addNotice({ type: "error", message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}` });
        }
        // Even a lost write reply may have changed capabilities. Read fresh
        // canonical state, including native off, without evicting the wrapper.
        const canonical = await readCanonicalModel(sid, true);
        if (isCurrent() && (thinkingLevelChangeIdRef.current === effortChangeId || !succeeded)) {
          // A failed flight cancels its waiting effort RPC too: discard that
          // optimistic choice and reconcile instead of leaving a fictional level.
          if (isNew) {
            const actual = canonical ? asConcreteThinkingLevel(canonical.state?.thinkingLevel) : null;
            if (actual !== null) {
              if (thinkingLevelOverrideRef.current !== null) {
                thinkingLevelOverrideRef.current = actual;
                setNewSessionThinkingLevel(actual);
              }
              setDefaultThinkingLevel(actual);
            } else if (!succeeded) {
              thinkingLevelOverrideRef.current = previousDraftEffort;
              setNewSessionThinkingLevel(previousDraftEffort);
            }
          }
          setCurrentThinkingOverride(null);
        }
        return succeeded;
      })();
      modelSwitchFlightRef.current = flight;
      try {
        await flight;
      } finally {
        if (modelSwitchFlightRef.current === flight) {
          modelSwitchFlightRef.current = null;
          modelSwitchPendingRef.current = false;
          if (sessionHookMountedRef.current) setModelSwitching(false);
        }
      }
      return;
    }
    const supported = modelThinkingLevelsRef.current[`${provider}:${modelId}`];
    const preferred = modelThinkingDefault(target, thinkingLevelPinsRef.current,
      modelThinkingDefaultsRef.current, defaultThinkingLevelRef.current, supported)
      ?? clampSupportedThinkingLevel("medium", supported);
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      displayModelRef.current = selectedModel;
      // A one-off effort belongs to the previous model, not the next pick.
      thinkingLevelOverrideRef.current = null;
      setNewSessionThinkingLevel(null);
      setDefaultThinkingLevel(preferred);
      modelSwitchPendingRef.current = true;
      modelPicksRef.current += 1;
      setModelSwitching(true);
      const flight = (async () => {
        const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        if (!sid) return true;
        try {
          await sendAgentCommand(sid, { type: "set_model", provider, modelId });
          sessionSettingsReadFloorRef.current = sessionReadIdRef.current;
          await sendAgentCommand(sid, { type: "set_thinking_level", level: preferred });
          sessionSettingsReadFloorRef.current = sessionReadIdRef.current;
          if (sessionHookMountedRef.current && sessionIdRef.current === sid) {
            setLiveModel(target);
            setLiveThinkingLevel(preferred);
            setDefaultThinkingLevel(preferred);
          }
          return true;
        } catch (e) {
          console.error("Failed to set model:", e);
          addNotice({ type: "error", message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}` });
          // A dropped response may follow a successful server write. Restore
          // the actual model/effort rather than leave a fictional selection.
          try {
            const state = await sendAgentCommand<LiveModelState>(sid, { type: "get_state" });
            if (sessionHookMountedRef.current && sessionIdRef.current === sid && state.model) {
              const actual = { provider: state.model.provider, modelId: state.model.id };
              newSessionModelOverrideRef.current = actual;
              displayModelRef.current = actual;
              setNewSessionModel(actual);
              setPendingModel(actual);
              syncLiveModel(state);
              setDefaultThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
            }
          } catch { /* The error notice stays visible if reconciliation also fails. */ }
          return false;
        }
      })();
      modelSwitchFlightRef.current = flight;
      try {
        await flight;
      } finally {
        if (modelSwitchFlightRef.current === flight) modelSwitchFlightRef.current = null;
        modelSwitchPendingRef.current = false;
        setModelSwitching(false);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid) return;
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    modelPicksRef.current += 1;
    setCurrentModelOverride(target);
    displayModelRef.current = target;
    // Publish the target model and its resolved effort in the same render,
    // never briefly inheriting the previous model's level or medium fallback.
    setCurrentThinkingOverride(preferred);
    setModelSwitching(true);
    const flight = (async () => {
      try {
        const selected = await sendAgentCommand<{ provider: string; id: string }>(sid, { type: "set_model", provider, modelId });
        sessionSettingsReadFloorRef.current = sessionReadIdRef.current;
        setLiveModel({ provider: selected.provider, modelId: selected.id });
        // A running wrapper can still hold settings from before a star save.
        // This RPC returns null, not the level; preferred is already SDK-clamped.
        await sendAgentCommand(sid, { type: "set_thinking_level", level: preferred });
        sessionSettingsReadFloorRef.current = sessionReadIdRef.current;
        setLiveThinkingLevel(preferred);
        // Later explicit effort picks wait for the default and its canonical
        // confirmation. During a run only read state, never replace history.
        await readCanonicalModel(sid, false);
        setCurrentModelOverride(null);
        // An explicit effort selected during the flight owns its optimistic
        // value until its own RPC completes; do not flash the default again.
        setCurrentThinkingOverride((current) => current === preferred ? null : current);
        return true;
      } catch (e) {
        console.error("Failed to set model:", e);
        setCurrentModelOverride(previousOverride);
        setCurrentThinkingOverride(null);
        addNotice({
          type: "error",
          message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
        });
        // A failed response may follow a server write; reconcile actual state
        // without joining a pre-write read or disturbing streamed messages.
        await readCanonicalModel(sid, true);
        return false;
      }
    })();
    modelSwitchFlightRef.current = flight;
    try {
      await flight;
    } finally {
      if (modelSwitchFlightRef.current === flight) modelSwitchFlightRef.current = null;
      modelSwitchPendingRef.current = false;
      modelPicksRef.current += 1;
      setModelSwitching(false);
    }
  }, [addNotice, currentModelOverride, isNew, loadSession, setNewSessionModel, syncLiveModel, agentRunningRef, bashRunningRef, ensuringNewSessionRef, sessionHookMountedRef, sessionIdRef, sessionMountGenerationRef, sessionReadAppliedIdRef, sessionReadIdRef, sessionSettingsReadFloorRef, setDefaultThinkingLevel]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
    let d: ModelsResponse;
    let cwdGone: string | null = null;
    try {
      const res = await fetch(modelsUrl, signal ? { signal } : undefined);
      if (!res.ok) {
        let detail = "";
        try {
          const body: unknown = await res.json();
          if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
            detail = body.error;
          }
          cwdGone = missingCwdFromBody(body);
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") throw e;
          // Non-JSON error responses fall back to the HTTP status.
        }
        throw new Error(detail || `Failed to load models (HTTP ${res.status})`);
      }
      d = await res.json() as ModelsResponse;
      signal?.throwIfAborted();
    } catch (e) {
      if (!signal?.aborted && !(e instanceof DOMException && e.name === "AbortError")) {
        // A moved or deleted project folder is not a model problem (#1422).
        setModelsMissingCwd(cwdGone);
        setModelError(cwdGone ? null : e instanceof Error ? e.message : String(e));
      }
      throw e;
    }
    setModelsMissingCwd(typeof d.missingCwd === "string" && d.missingCwd ? d.missingCwd : null);
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setIsModelScopeActive(Boolean(d.isScoped));
    // The maps below replace the ones loadAllModels merged into: load that list again.
    setAllModelList(null);
    allModelsLoadRef.current = null;
    modelThinkingLevelsRef.current = d.thinkingLevels ?? {};
    setModelThinkingLevels(modelThinkingLevelsRef.current);
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    setModelsListed(true);
    const displayDefaultModel = d.defaultModel
      ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
      : undefined;
    setNewSessionDefaultModel(displayDefaultModel
      ? { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id }
      : null);
    thinkingLevelPinsRef.current = d.thinkingLevelPins ?? {};
    modelThinkingDefaultsRef.current = d.modelThinkingDefaults ?? {};
    setModelThinkingDefaults(modelThinkingDefaultsRef.current);
    // The resolved startup default belongs to the default model, not every model.
    defaultThinkingLevelRef.current = asConcreteThinkingLevel(d.fallbackThinkingLevel !== undefined
      ? d.fallbackThinkingLevel
      : d.savedDefaultThinkingLevel ?? (d.modelThinkingDefaults === undefined ? d.defaultThinkingLevel : null));
    if (isNew && !sessionIdRef.current) {
      // A picked model this folder does not offer (one carried over from the
      // composer this one replaced, or since scoped out) goes back to automatic.
      // An empty list offers nothing to compare with (a failed load answers
      // with one): the pick stays. An active scope does not wipe out an
      // intentionally selected unscoped model.
      const picked = newSessionModelOverrideRef.current;
      const kept = picked && (nextModelList.length === 0
        || Boolean(d.isScoped)
        || nextModelList.some((m) => m.provider === picked.provider && m.id === picked.modelId));
      if (picked && !kept) {
        newSessionModelOverrideRef.current = null;
        setNewSessionModel(null);
        thinkingLevelOverrideRef.current = null;
        setNewSessionThinkingLevel(null);
      }
      // The first listed model is not necessarily the runtime's automatic choice.
      // An `enabledModels` pattern may pin a thinking level (`anthropic/*:high`).
      // Like pi, apply it to the model a new session starts with.
      const startModel = kept ? picked : displayDefaultModel && { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id };
      if (thinkingLevelOverrideRef.current === null) {
        const supported = startModel ? d.thinkingLevels?.[`${startModel.provider}:${startModel.modelId}`] : undefined;
        setDefaultThinkingLevel(startModel
          ? modelThinkingDefault(startModel, thinkingLevelPinsRef.current, modelThinkingDefaultsRef.current,
            defaultThinkingLevelRef.current, supported) ?? clampSupportedThinkingLevel("medium", supported)
          : null);
      }
    }
  }, [isNew, newSessionCwd, session?.cwd, sessionIdRef, setDefaultThinkingLevel]);

  // pi's /model "all" scope: names and reasoning levels of models outside
  // `enabledModels` join the maps, so a picked unscoped model shows them too.
  const loadAllModels = useCallback(() => {
    if (allModelsLoadRef.current) return;
    const load = {};
    allModelsLoadRef.current = load;
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    fetch(`/api/models?scope=all${modelCwd ? `&cwd=${encodeURIComponent(modelCwd)}` : ""}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to load models (HTTP ${res.status})`);
        const d = await res.json() as ModelsResponse;
        if (allModelsLoadRef.current !== load) return;
        setModelNames((prev) => ({ ...d.models, ...prev }));
        modelThinkingLevelsRef.current = { ...d.thinkingLevels, ...modelThinkingLevelsRef.current };
        setModelThinkingLevels(modelThinkingLevelsRef.current);
        setModelThinkingLevelMaps((prev) => ({ ...d.thinkingLevelMaps, ...prev }));
        setAllModelList(d.modelList ?? []);
      })
      .catch((e) => {
        if (allModelsLoadRef.current !== load) return;
        allModelsLoadRef.current = null;
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      });
  }, [addNotice, newSessionCwd, session?.cwd]);

  useEffect(() => {
    if (!isModelScopeActive || !displayModel || allModelList) return;
    if (modelList.some((m) => m.provider === displayModel.provider && m.id === displayModel.modelId)) return;
    loadAllModels();
  }, [allModelList, displayModel, isModelScopeActive, loadAllModels, modelList]);

  // Picking a model or reasoning level is session-scoped, as in the TUI. The
  // selectors' star is the explicit Ctrl+S equivalent: it saves the global
  // model for new chats or this model's reasoning level, and selects it here.
  const saveDefaultPreferences = useCallback(async (
    edit: { provider: string; modelId: string } | { modelThinkingLevel: SelectedModel & { level: ConcreteThinkingLevel } },
  ) => {
    const cwd = newSessionCwd ?? session?.cwd;
    const res = await fetch("/api/models/default", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(cwd ? { cwd } : {}), ...edit }),
    });
    if (res.ok) return;
    let detail = "";
    try {
      const body: unknown = await res.json();
      if (body && typeof body === "object" && "error" in body && typeof body.error === "string") detail = body.error;
    } catch {
      // Non-JSON error responses fall back to the HTTP status.
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }, [newSessionCwd, session?.cwd]);

  const reloadModelsQuietly = useCallback(() => {
    // The star already updated the marker; a failed refresh keeps the old list.
    loadModels().catch(() => {});
  }, [loadModels]);

  const handleSetDefaultModel = useCallback(async (provider: string, modelId: string) => {
    try {
      await saveDefaultPreferences({ provider, modelId });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default model: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default model: ${provider}/${modelId}` });
    setNewSessionDefaultModel({ provider, modelId });
    if (displayModel?.provider !== provider || displayModel?.modelId !== modelId) {
      await handleModelChange(provider, modelId);
    }
    reloadModelsQuietly();
  }, [addNotice, displayModel, handleModelChange, reloadModelsQuietly, saveDefaultPreferences]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    const changeId = ++thinkingLevelChangeIdRef.current;
    const selectionEpoch = modelSelectionEpochRef.current;
    const generation = sessionMountGenerationRef.current;
    const initialSid = sessionIdRef.current;
    const isCurrent = () => sessionHookMountedRef.current
      && sessionMountGenerationRef.current === generation && thinkingLevelChangeIdRef.current === changeId
      && modelSelectionEpochRef.current === selectionEpoch;
    if (level === "auto") {
      thinkingLevelOverrideRef.current = null;
      setNewSessionThinkingLevel(null);
      setCurrentThinkingOverride(null);
      if (!isNew) return;
      // A session already started behind the composer still runs the earlier pick: it gets the
      // automatic level the composer now shows, as a start without a pick would (#1986).
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      const automatic = newSessionDefaultThinkingLevelRef.current;
      if (!sid || !automatic || !sessionHookMountedRef.current || sessionIdRef.current !== sid
        || thinkingLevelOverrideRef.current !== null) return;
      await sendAgentCommand(sid, { type: "set_thinking_level", level: automatic })
        .then(() => {
          if (!sessionHookMountedRef.current || sessionIdRef.current !== sid) return;
          sessionSettingsReadFloorRef.current = sessionReadIdRef.current;
          setLiveThinkingLevel(automatic);
        })
        .catch((e) => console.error("Failed to set thinking level:", e));
      return;
    }
    if (isNew) {
      thinkingLevelOverrideRef.current = level;
      setNewSessionThinkingLevel(level);
    } else {
      setCurrentThinkingOverride(level);
      modelPicksRef.current += 1;
    }
    const flight = modelSwitchFlightRef.current;
    if (await flight === false || !isCurrent()) return;
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid || !isCurrent() || (initialSid !== null && initialSid !== sid)) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      modelPicksRef.current += 1;
      if (!sessionHookMountedRef.current || sessionMountGenerationRef.current !== generation
        || sessionIdRef.current !== sid) return;
      sessionSettingsReadFloorRef.current = sessionReadIdRef.current;
      if (!isCurrent()) return;
      let actual: ConcreteThinkingLevel | null = level;
      if (flight) {
        // Reselect may have changed capabilities since the menu was loaded.
        // The effort RPC returns null, so confirm the SDK clamp, not our pick.
        // Do not use loadSession: its history update can clear a newer override.
        const settingsReadId = ++sessionReadIdRef.current;
        const res = await fetch(agentStatusUrl(sid));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as { state?: LiveModelState };
        if (!isCurrent() || sessionIdRef.current !== sid
          || settingsReadId <= sessionSettingsReadFloorRef.current
          || settingsReadId < sessionReadAppliedIdRef.current) return;
        actual = asConcreteThinkingLevel(data.state?.thinkingLevel);
        if (actual === null) return;
        sessionReadAppliedIdRef.current = settingsReadId;
        syncLiveModel(data.state);
        if (isNew) {
          thinkingLevelOverrideRef.current = actual;
          setNewSessionThinkingLevel(actual);
        }
      }
      setLiveThinkingLevel(actual);
      setCurrentThinkingOverride(null);
    } catch (e) {
      console.error("Failed to set thinking level:", e);
      if (isCurrent() && sessionIdRef.current === sid) setCurrentThinkingOverride(null);
    }
  }, [isNew, ensuringNewSessionRef, sessionHookMountedRef, sessionIdRef, sessionMountGenerationRef, sessionReadAppliedIdRef, sessionReadIdRef, sessionSettingsReadFloorRef, syncLiveModel]);

  const handleSetDefaultThinkingLevel = useCallback(async (level: ConcreteThinkingLevel) => {
    const target = displayModelRef.current;
    if (!target) return;
    try {
      await saveDefaultPreferences({ modelThinkingLevel: { ...target, level } });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default reasoning level: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default reasoning for ${target.provider}/${target.modelId}: ${level}` });
    modelThinkingDefaultsRef.current = { ...modelThinkingDefaultsRef.current, [`${target.provider}/${target.modelId}`]: level };
    setModelThinkingDefaults(modelThinkingDefaultsRef.current);
    // Saving A while switching to B must never apply A's effort to B.
    if (sessionHookMountedRef.current && displayModelRef.current?.provider === target.provider && displayModelRef.current?.modelId === target.modelId
      && displayThinkingLevel !== level) await handleThinkingLevelChange(level);
    reloadModelsQuietly();
  }, [addNotice, displayThinkingLevel, handleThinkingLevelChange, reloadModelsQuietly, saveDefaultPreferences, sessionHookMountedRef]);

  // Load the model list with bounded retries; loadModels exposes each failure.
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await loadModels(controller.signal);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (attempt >= MODELS_RETRY_DELAYS_MS.length) return;
          await delay(MODELS_RETRY_DELAYS_MS[attempt]);
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  return {
    modelNames, modelList, modelsListed, modelError, modelsMissingCwd, modelScopeWarnings, isModelScopeActive, allModelList,
    modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, newSessionThinkingLevel,
    newSessionDefaultModel, savedDefaultThinkingLevel, currentModel, displayModel, displayThinkingLevel, modelSwitching,
    newSessionModelOverrideRef, thinkingLevelOverrideRef, modelSwitchFlightRef, modelPicksRef,
    setPendingModel, syncLiveModel, applySessionRead, applyNewSessionStartState,
    loadModels, loadAllModels, handleModelChange, handleSetDefaultModel, handleThinkingLevelChange, handleSetDefaultThinkingLevel,
  };
}
