import { z } from "zod";
import { NotFoundError, type ToolDefinition } from "../gateway/index.js";

/** Synthetic demonstration orders. No real customer data. */
const ORDERS: ReadonlyMap<string, { status: string; total: number }> = new Map([
  ["ORD-1042", { status: "shipped", total: 2499 }],
  ["ORD-1043", { status: "processing", total: 899 }],
  ["ORD-1044", { status: "delivered", total: 4999 }],
]);

const lookupOrderInput = z
  .object({
    orderId: z.string().regex(/^ORD-\d{4}$/, "orderId must look like ORD-1234"),
  })
  .strict();

// 1. Find the order by its validated ID in the synthetic map.
// 2. Throw NotFoundError when no such order exists, so the gateway returns not_found.
// 3. Return only the safe demonstration fields: order ID, status, and total.
function lookupOrder({ orderId }: z.infer<typeof lookupOrderInput>) {
  const order = ORDERS.get(orderId);
  if (!order) {
    throw new NotFoundError(`Order ${orderId} was not found.`);
  }
  return { orderId, status: order.status, total: order.total };
}

export const lookupOrderTool: ToolDefinition<typeof lookupOrderInput> = {
  name: "lookup_order",
  description: "Look up a demonstration order by ID (format ORD-1234). Returns status and total.",
  inputSchema: lookupOrderInput,
  permission: "read",
  timeoutMs: 1000,
  handler: lookupOrder,
};
