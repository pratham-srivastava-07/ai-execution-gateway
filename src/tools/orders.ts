import { z } from "zod";
import { NotFoundError } from "../gateway/index.js";

export interface DemoOrder {
  orderId: string;
  status: string;
  total: number;
}

/** Synthetic demonstration orders. No real customer data. Never mutated. */
const ORDERS: ReadonlyMap<string, Omit<DemoOrder, "orderId">> = new Map([
  ["ORD-1042", { status: "shipped", total: 2499 }],
  ["ORD-1043", { status: "processing", total: 899 }],
  ["ORD-1044", { status: "delivered", total: 4999 }],
]);

/** Shared order ID schema for every tool that takes an order. */
export const orderIdSchema = z.string().regex(/^ORD-\d{4}$/, "orderId must look like ORD-1234");

// 1. Find the order by its validated ID in the synthetic map.
// 2. Throw NotFoundError when no such order exists, so the gateway returns not_found.
// 3. Return a fresh copy with only the safe demonstration fields: order ID, status, and total.
export function findOrder(orderId: string): DemoOrder {
  const order = ORDERS.get(orderId);
  if (!order) {
    throw new NotFoundError(`Order ${orderId} was not found.`);
  }
  return { orderId, status: order.status, total: order.total };
}
