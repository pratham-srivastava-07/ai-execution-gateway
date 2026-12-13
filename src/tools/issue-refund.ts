import { z } from "zod";
import type { ToolDefinition } from "../gateway/index.js";
import { findOrder, orderIdSchema } from "./orders.js";

const issueRefundInput = z
  .object({
    orderId: orderIdSchema,
    reason: z.string().min(1).max(200),
  })
  .strict();

// 1. Runs only after an approver approves the parked request through the gateway.
// 2. Confirm the order exists (throws NotFoundError otherwise).
// 3. Return a simulated refund record for the order total. Nothing is mutated and no money moves.
function issueRefund({ orderId, reason }: z.infer<typeof issueRefundInput>) {
  const order = findOrder(orderId);
  return { orderId, amount: order.total, reason, refunded: true, simulated: true };
}

export const issueRefundTool: ToolDefinition<typeof issueRefundInput> = {
  name: "issue_refund",
  description:
    "Request a refund for an order. The request is queued for human approval and does not run immediately.",
  inputSchema: issueRefundInput,
  permission: "approval_required",
  timeoutMs: 1000,
  handler: issueRefund,
};
