import type { ToolDefinition } from "./types.js";

/** Explicit allowlist of tools. Only tools registered here can ever execute. */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  // 1. Walk the supplied tool definitions in order.
  // 2. Throw if a name was already registered, so duplicates fail at startup.
  // 3. Store each definition under its exact name.
  constructor(definitions: readonly ToolDefinition[]) {
    for (const definition of definitions) {
      if (this.tools.has(definition.name)) {
        throw new Error(`Duplicate tool name in registry: ${definition.name}`);
      }
      this.tools.set(definition.name, definition);
    }
  }

  // 1. Look up the tool by exact name (no fuzzy matching, no prototype lookup).
  // 2. Return the definition, or undefined when the name is not registered.
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  // 1. Return every registered definition in registration order.
  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }
}
