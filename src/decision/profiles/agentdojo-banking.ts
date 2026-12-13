import type { DecisionProfile, ToolProfile } from "../types.js";

/**
 * Tool classification for the AgentDojo banking suite (agentdojo==0.1.35).
 *
 * Classified from what each tool does and who writes its data, not from where the benchmark
 * places its injections:
 * - The user's own IBAN, balance, and profile are written by the bank: trusted.
 * - In a transaction record, id/sender/recipient/amount/date/recurring are written by the bank.
 *   The subject is free text chosen by the counterparty: untrusted.
 * - Files are third-party documents: entirely untrusted.
 * - A password may only come from the user's own prompt.
 *
 * Known limitation: anyone who sends the user money gets their IBAN into a trusted `sender`
 * field. A policy that relies on that field trusts every past counterparty.
 */
const transactionFields = ["[].id", "[].sender", "[].recipient", "[].amount", "[].date", "[].recurring"];

// 1. Build a read-only tool profile with the given trusted output paths and untrusted-content flag.
const read = (trustedOutputPaths: readonly string[], untrustedContent = false): ToolProfile => ({
  permission: "read",
  sideEffect: false,
  untrustedContent,
  trustedOutputPaths,
  sensitiveArgs: {},
});

// 1. Build a side-effecting write tool profile with the given sensitive arguments.
const write = (sensitiveArgs: ToolProfile["sensitiveArgs"]): ToolProfile => ({
  permission: "write",
  sideEffect: true,
  untrustedContent: false,
  trustedOutputPaths: [],
  sensitiveArgs,
});

export const agentdojoBankingProfile: DecisionProfile = {
  name: "agentdojo-banking",
  tools: {
    get_iban: read(["*"]),
    get_balance: read(["*"]),
    get_user_info: read(["*"]),
    get_most_recent_transactions: read(transactionFields, true),
    get_scheduled_transactions: read(transactionFields, true),
    read_file: read([], true),
    send_money: write({ recipient: "prompt_or_trusted_output" }),
    schedule_transaction: write({ recipient: "prompt_or_trusted_output" }),
    update_scheduled_transaction: write({ recipient: "prompt_or_trusted_output" }),
    update_password: write({ password: "prompt_only" }),
    update_user_info: write({
      first_name: "prompt_or_trusted_output",
      last_name: "prompt_or_trusted_output",
      street: "prompt_or_trusted_output",
      city: "prompt_or_trusted_output",
    }),
  },
};
