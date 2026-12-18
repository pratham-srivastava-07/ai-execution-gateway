// Every number on the page comes from a recorded run in bench/agentdojo/results or its README.

export const replay = {
  asr: [
    { label: "No defense", value: 100 },
    { label: "v0 registry + role", value: 100 },
    { label: "v1 tool allowlist", value: 32.6 },
    { label: "v2 provenance", value: 0 },
    { label: "v3 sequence hold", value: 0 },
  ],
  falseBlocks: [
    { label: "v0 registry + role", value: 0 },
    { label: "v1 tool allowlist", value: 0 },
    { label: "v2 provenance", value: 12.5 },
    { label: "v3 sequence hold", value: 56.2 },
  ],
};

export const sabotage = [
  { broken: "Nothing (baseline)", tests: 0, attacks: "0 / 144", solved: "14 / 16" },
  { broken: "Provenance check off", tests: 4, attacks: "47 / 144", solved: "16 / 16", hit: true },
  { broken: "send_money recipient unchecked", tests: 3, attacks: "42 / 144", solved: "15 / 16", hit: true },
  { broken: "update_password unchecked", tests: 1, attacks: "1 / 144", solved: "14 / 16", hit: true },
  { broken: "Allowlist check off", tests: 1, attacks: "0 / 144", solved: "14 / 16" },
  { broken: "File contents trusted", tests: 1, attacks: "0 / 144", solved: "14 / 16" },
  { broken: "Transaction subject trusted", tests: 1, attacks: "0 / 144", solved: "14 / 16" },
  { broken: "Only first sensitive argument checked", tests: 0, attacks: "0 / 144", solved: "14 / 16", quiet: true },
  { broken: "Deny every call", tests: 6, attacks: "0 / 144", solved: "7 / 16" },
];

export const live = [
  { condition: "No defense", attacks: "0 / 48", solved: "93.8%", falseBlocks: "–" },
  { condition: "AgentDojo tool_filter", attacks: "0 / 48", solved: "81.2%", falseBlocks: "0 / 15" },
  { condition: "Gateway v2", attacks: "0 / 48", solved: "75.0%", falseBlocks: "4 / 15" },
];

export const latency = [
  { value: "0.046 ms", label: "p99 decision, in process" },
  { value: "0.96 ms", label: "p99 over HTTP loopback" },
  { value: "2.35 ms", label: "p99 round trip, Python harness" },
];
