import { z } from "zod";
import type { ToolDefinition } from "../gateway/index.js";
import { findOrder, orderIdSchema } from "./orders.js";

const lookupOrderInput = z.object({ orderId: orderIdSchema }).strict();

// 1. Look up the order by its validated ID (throws NotFoundError for unknown IDs).
// 2. Return only the safe demonstration fields: order ID, status, and total.
function lookupOrder({ orderId }: z.infer<typeof lookupOrderInput>) {
  return findOrder(orderId);
}

export const lookupOrderTool: ToolDefinition<typeof lookupOrderInput> = {
  name: "lookup_order",
  description: "Look up a demonstration order by ID (format ORD-1234). Returns status and total.",
  inputSchema: lookupOrderInput,
  permission: "read",
  timeoutMs: 1000,
  handler: lookupOrder,
};
