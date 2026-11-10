import { z } from "zod";
import type { ToolDefinition } from "../gateway/index.js";

const calculateInput = z
  .object({
    operation: z.enum(["add", "subtract", "multiply", "divide"]),
    a: z.number().finite(),
    b: z.number().finite(),
  })
  .strict()
  .refine((input) => !(input.operation === "divide" && input.b === 0), {
    message: "b must not be 0 when operation is divide",
    path: ["b"],
  });

type CalculateInput = z.infer<typeof calculateInput>;

// 1. Pick the arithmetic operation named in the validated input.
// 2. Apply it to a and b (division by zero is already rejected by the schema).
// 3. Return the operation, operands, and result as a JSON-compatible object.
function calculate({ operation, a, b }: CalculateInput) {
  const results: Record<CalculateInput["operation"], number> = {
    add: a + b,
    subtract: a - b,
    multiply: a * b,
    divide: a / b,
  };
  return { operation, a, b, result: results[operation] };
}

export const calculateTool: ToolDefinition<typeof calculateInput> = {
  name: "calculate",
  description:
    "Deterministic arithmetic on two numbers. operation is one of add, subtract, multiply, divide.",
  inputSchema: calculateInput,
  permission: "read",
  timeoutMs: 1000,
  handler: calculate,
};
