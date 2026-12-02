import type {
  AgentSectionId,
  AgentToolDefinition,
  SectionAdapter,
} from "./types";

const sectionAdapters = new Map<string, SectionAdapter>();
const standaloneTools = new Map<string, AgentToolDefinition>();

let defaultAdaptersLoader: (() => void) | null = null;
let defaultAdaptersLoaded = false;

/**
 * Registers a lazy initializer invoked by ensureDefaultAdaptersRegistered()
 * to attach built-in section adapters without creating circular module edges.
 */
export function setDefaultAdaptersLoader(loader: () => void): void {
  defaultAdaptersLoader = loader;
}

/**
 * Ensures built-in section adapters have been registered once per runtime.
 */
export function ensureDefaultAdaptersRegistered(): void {
  if (defaultAdaptersLoaded) return;
  if (defaultAdaptersLoader) {
    defaultAdaptersLoaded = true;
    try {
      defaultAdaptersLoader();
    } catch (err) {
      defaultAdaptersLoaded = false;
      throw err;
    }
  }
}

/**
 * Registers or replaces a section adapter by its unique id.
 * Returns an unregister callback for cleanup in tests or dynamic plugins.
 */
export function registerSectionAdapter(adapter: SectionAdapter): () => void {
  sectionAdapters.set(adapter.id, adapter);
  return () => {
    if (sectionAdapters.get(adapter.id) === adapter) {
      sectionAdapters.delete(adapter.id);
    }
  };
}

/**
 * Returns all currently registered section adapters.
 */
export function getRegisteredAdapters(): SectionAdapter[] {
  ensureDefaultAdaptersRegistered();
  return Array.from(sectionAdapters.values());
}

/**
 * Looks up a registered section adapter by section id.
 */
export function getSectionAdapter(
  id: AgentSectionId,
): SectionAdapter | undefined {
  ensureDefaultAdaptersRegistered();
  return sectionAdapters.get(id);
}

/**
 * Registers or replaces a standalone agent tool by its unique name.
 */
export function registerAgentTool(tool: AgentToolDefinition): () => void {
  standaloneTools.set(tool.name, tool);
  return () => {
    if (standaloneTools.get(tool.name) === tool) {
      standaloneTools.delete(tool.name);
    }
  };
}

/**
 * Returns all agent tools collected from registered adapters plus standalone tools.
 * Standalone tools override adapter tools of the same name if both exist.
 */
export function getAllAgentTools(options?: {
  readOnlyOnly?: boolean;
  section?: AgentSectionId;
}): AgentToolDefinition[] {
  ensureDefaultAdaptersRegistered();
  const byName = new Map<string, AgentToolDefinition>();

  for (const adapter of sectionAdapters.values()) {
    for (const tool of adapter.getTools()) {
      byName.set(tool.name, tool);
    }
  }

  for (const tool of standaloneTools.values()) {
    byName.set(tool.name, tool);
  }

  return Array.from(byName.values()).filter((tool) => {
    if (options?.readOnlyOnly && tool.readOnly === false) {
      return false;
    }
    if (options?.section && tool.section !== options.section) {
      return false;
    }
    return true;
  });
}

/**
 * Finds a single tool by exact name.
 */
export function getAgentTool(name: string): AgentToolDefinition | undefined {
  return getAllAgentTools().find((t) => t.name === name);
}

/**
 * Clears all registered adapters and tools (primarily for test isolation).
 */
export function clearAgentRegistry(): void {
  sectionAdapters.clear();
  standaloneTools.clear();
  defaultAdaptersLoaded = false;
}
