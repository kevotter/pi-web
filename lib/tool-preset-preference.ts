import { NEW_SESSION_TOOL_PRESET, isToolPreset, type ToolPreset } from "./tool-presets";
import { getBrowserStorage } from "./browser-storage";
import { readWorkspaceMap } from "./workspace-memory";

/**
 * The tool preset last picked in each project (`workspaceKeyOf`, so the worktrees of one repo
 * share a pick), in localStorage. The one pick for every project this replaces (`pi-tool-preset`)
 * is not read: it hid the `defaultTools` of every other project's settings.json (#2204).
 */
const STORAGE_KEY = "pi-web:tool-preset-by-project";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Only an explicit pick from the tool dropdown is ever stored, so a project with none
 * means "never chose here". First use in a project starts on build (`NEW_SESSION_TOOL_PRESET`);
 * later explicit choices, including historical configured/Chat-only values, round-trip without
 * rewriting storage.
 */
export function getPreferredToolPreset(
  projectKey: string,
  storage: StorageLike | null = getBrowserStorage(),
): ToolPreset {
  if (!storage) return NEW_SESSION_TOOL_PRESET;
  try {
    const map = readWorkspaceMap(storage, STORAGE_KEY);
    const value = Object.hasOwn(map, projectKey) ? map[projectKey] : undefined;
    return isToolPreset(value) ? value : NEW_SESSION_TOOL_PRESET;
  } catch {
    return NEW_SESSION_TOOL_PRESET;
  }
}

export function setPreferredToolPreset(
  projectKey: string,
  preset: ToolPreset,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  if (!storage) return;
  try {
    const map = readWorkspaceMap(storage, STORAGE_KEY);
    map[projectKey] = preset;
    storage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Browser storage is best-effort.
  }
}
