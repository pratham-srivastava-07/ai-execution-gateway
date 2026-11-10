import { ToolRegistry, type ToolDefinition } from "../gateway/index.js";
import { calculateTool } from "./calculate.js";
import { issueRefundTool } from "./issue-refund.js";
import { lookupOrderTool } from "./lookup-order.js";

export const mvpTools: readonly ToolDefinition[] = [calculateTool, lookupOrderTool, issueRefundTool];

// 1. Build a registry from the fixed MVP tool list (duplicate names throw).
export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry(mvpTools);
}
