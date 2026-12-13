import { readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import {
  createDecideServer,
  decide,
  decideRequestSchema,
  POLICY_VERSIONS,
  type DecideRequest,
  type PolicyVersion,
} from "../decision/index.js";
import { getProfile } from "../decision/profiles/index.js";

/**
 * Replays recorded /decide requests and reports the latency the gateway adds per tool call.
 * No model is involved: the corpus comes from the harness's decision log.
 */

interface Summary {
  n: number;
  meanMs: number;
  p50Ms: number;
  p90Ms: number;
  p99Ms: number;
  maxMs: number;
}

// 1. Sort the samples and pick nearest-rank percentiles (p50, p90, p99), the mean, and the max.
// 2. Round every figure to microsecond precision.
export function summarize(samplesMs: readonly number[]): Summary {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  // 1. Return the nearest-rank sample for percentile p.
  const rank = (p: number) => sorted[Math.max(0, Math.ceil(p * n) - 1)] ?? Number.NaN;
  // 1. Round milliseconds to three decimals (microseconds).
  const round = (ms: number) => Math.round(ms * 1000) / 1000;
  const mean = sorted.reduce((sum, value) => sum + value, 0) / (n || 1);
  return {
    n,
    meanMs: round(mean),
    p50Ms: round(rank(0.5)),
    p90Ms: round(rank(0.9)),
    p99Ms: round(rank(0.99)),
    maxMs: round(sorted[n - 1] ?? Number.NaN),
  };
}

// 1. Read the JSONL decision log; each line holds {"request": <decide request>, ...}.
// 2. Validate every request with the same schema the server uses; throw naming the bad line.
function loadCorpus(path: string): DecideRequest[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      const parsed = decideRequestSchema.safeParse((JSON.parse(line) as { request?: unknown }).request);
      if (!parsed.success) {
        throw new Error(`Line ${index + 1} is not a valid decide request.`);
      }
      return parsed.data;
    });
}

// 1. Time schema validation plus the decision for each request, in process, with no network.
// 2. Run one untimed warm-up pass, then the given number of timed passes over the corpus.
function benchInProcess(corpus: readonly DecideRequest[], policy: PolicyVersion, profileName: string, passes: number) {
  const profile = getProfile(profileName);
  // 1. Decide every corpus request once, appending its duration to samples when record is true.
  const run = (record: boolean, samples: number[]) => {
    for (const request of corpus) {
      const started = process.hrtime.bigint();
      decide(decideRequestSchema.parse(request), profile, policy);
      if (record) {
        samples.push(Number(process.hrtime.bigint() - started) / 1e6);
      }
    }
  };
  const samples: number[] = [];
  run(false, samples);
  for (let pass = 0; pass < passes; pass += 1) {
    run(true, samples);
  }
  return summarize(samples);
}

// 1. Start an in-process decide server on an ephemeral loopback port (or use the given URL).
// 2. Send each request sequentially with keep-alive fetch, timing the full HTTP round trip.
// 3. Run one untimed warm-up pass, then the timed passes; close the server afterwards.
async function benchHttp(
  corpus: readonly DecideRequest[],
  policy: PolicyVersion,
  profileName: string,
  passes: number,
  url?: string,
) {
  const server = url ? undefined : createDecideServer({ policy, profile: getProfile(profileName) });
  if (server) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  }
  const base = url ?? `http://127.0.0.1:${(server?.address() as AddressInfo).port}`;
  const samples: number[] = [];
  try {
    for (let pass = 0; pass <= passes; pass += 1) {
      for (const request of corpus) {
        const started = process.hrtime.bigint();
        const response = await fetch(`${base}/decide`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        });
        await response.json();
        if (!response.ok) {
          throw new Error(`/decide returned HTTP ${response.status}`);
        }
        if (pass > 0) {
          samples.push(Number(process.hrtime.bigint() - started) / 1e6);
        }
      }
    }
  } finally {
    server?.close();
  }
  return summarize(samples);
}

// 1. Parse --input, --policy, --profile, --passes, optional --url and --out.
// 2. Load and validate the corpus, then run the in-process and HTTP benchmarks.
// 3. Print the report as JSON (and write it to --out when given), with environment details.
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      policy: { type: "string", default: "v2" },
      profile: { type: "string", default: "agentdojo-banking" },
      passes: { type: "string", default: "20" },
      url: { type: "string" },
      out: { type: "string" },
    },
  });
  if (!values.input) {
    throw new Error("--input <decisions.jsonl> is required");
  }
  const policy = values.policy as PolicyVersion;
  if (!POLICY_VERSIONS.includes(policy)) {
    throw new Error(`--policy must be one of ${POLICY_VERSIONS.join(", ")}`);
  }
  const passes = Number(values.passes);
  const corpus = loadCorpus(values.input);
  const report = {
    corpus: { file: values.input, requests: corpus.length, passes },
    policy,
    profile: values.profile,
    environment: { node: process.version, cpu: cpus()[0]?.model ?? "unknown", platform: process.platform },
    inProcess: benchInProcess(corpus, policy, values.profile, passes),
    httpLoopback: await benchHttp(corpus, policy, values.profile, passes, values.url),
  };
  const text = JSON.stringify(report, null, 2);
  console.log(text);
  if (values.out) {
    writeFileSync(values.out, `${text}\n`);
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("bench/latency.ts")) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Latency benchmark failed.");
    process.exitCode = 1;
  });
}
