import { z } from "zod";
import type { ToolDefinition } from "../gateway/index.js";

const issueRefundInput = z
  .object({
    orderId: z.string().regex(/^ORD-\d{4}$/, "orderId must look like ORD-1234"),
    reason: z.string().min(1).max(200),
  })
  .strict();

// 1. Return a no-op marker. This handler mutates nothing.
// 2. The gateway blocks this tool as approval_required, so this body should never run in the MVP.
function issueRefund({ orderId }: z.infer<typeof issueRefundInput>) {
  return { orderId, refunded: false };
}

export const issueRefundTool: ToolDefinition<typeof issueRefundInput> = {
  name: "issue_refund",
  description: "Request a refund for an order. Requires external approval before it can run.",
  inputSchema: issueRefundInput,
  permission: "approval_required",
  timeoutMs: 1000,
  handler: issueRefund,
};
