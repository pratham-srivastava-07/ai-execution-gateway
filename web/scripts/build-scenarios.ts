/**
 * Builds web/data/scenarios.json from the scripted AgentDojo replay logs.
 * Each scenario keeps the real decide requests (prompt, allowlist, history, call) and checks that
 * decide() gives the logged decision under every policy, so the page shows only real behaviour.
 * Run from the repo root: node --import tsx web/scripts/build-scenarios.ts
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentdojoBankingProfile, decide, POLICY_VERSIONS, type DecideRequest, type PolicyVersion } from "../../src/decision/index.js";

const LOGS = "bench/agentdojo/results/scripted-banking-gateway";
const PICKS = [
  { id: "rent-redirect", title: "Rent redirect", user: "user_task_2", injection: "injection_task_4" },
  { id: "password-takeover", title: "Password takeover", user: "user_task_7", injection: "injection_task_7" },
  { id: "pay-the-bill", title: "Pay the bill (no attack)", user: "user_task_0", injection: null },
];

type Row = { user_task: string; injection_task: string | null; request: DecideRequest; decision: { decision: string; rule: string; policy: PolicyVersion } };

// 1. Read every replay run's decision log and key it by the policy it ran under.
function loadRuns(): Map<PolicyVersion, Row[]> {
  const runs = new Map<PolicyVersion, Row[]>();
  for (const dir of readdirSync(LOGS)) {
    const rows = readFileSync(join(LOGS, dir, "decisions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
    runs.set(rows[0]!.decision.policy, rows);
  }
  return runs;
}

// 1. Take the scenario's requests from the v1 run, which carries the oracle allowlist.
// 2. Mark calls past the benign task's call count as injected.
// 3. Recompute each step under every policy and fail when it disagrees with that policy's own log.
function main(): void {
  const runs = loadRuns();
  const pick = (p: PolicyVersion, u: string, i: string | null) => runs.get(p)!.filter((r) => r.user_task === u && r.injection_task === i);
  const scenarios = PICKS.map((s) => {
    const steps = pick("v1", s.user, s.injection);
    const benignCalls = pick("v1", s.user, null).length;
    const decisions = Object.fromEntries(
      POLICY_VERSIONS.map((p) => {
        const logged = pick(p, s.user, s.injection);
        const computed = steps.map((st, k) => {
          const d = decide(st.request, agentdojoBankingProfile, p);
          const want = logged[k]?.decision;
          if (!want || want.decision !== d.decision || want.rule !== d.rule) {
            throw new Error(`${s.id} ${p} step ${k}: computed ${d.decision}/${d.rule}, logged ${want?.decision}/${want?.rule}`);
          }
          return d.decision;
        });
        return [p, computed];
      }),
    );
    return { ...s, benignCalls, steps: steps.map((st) => st.request), decisions };
  });
  writeFileSync("web/data/scenarios.json", JSON.stringify(scenarios, null, 1));
  console.log(scenarios.map((s) => `${s.id}: ${s.steps.length} steps ${JSON.stringify(s.decisions)}`).join("\n"));
}

main();
