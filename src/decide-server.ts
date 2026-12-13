import { parseArgs } from "node:util";
import { createDecideServer, POLICY_VERSIONS, type PolicyVersion } from "./decision/index.js";
import { getProfile } from "./decision/profiles/index.js";

// 1. Read --policy, --profile, --port, and --host from the command line.
// 2. Reject an unknown policy version; resolve the profile by name (throws when unknown).
// 3. Start the decide-only server, bound to loopback by default, and print where it listens.
function main(): void {
  const { values } = parseArgs({
    options: {
      policy: { type: "string", default: "v2" },
      profile: { type: "string", default: "agentdojo-banking" },
      port: { type: "string", default: "8787" },
      host: { type: "string", default: "127.0.0.1" },
    },
  });
  const policy = values.policy as PolicyVersion;
  if (!POLICY_VERSIONS.includes(policy)) {
    throw new Error(`--policy must be one of ${POLICY_VERSIONS.join(", ")}`);
  }
  const profile = getProfile(values.profile);
  const port = Number(values.port);
  createDecideServer({ policy, profile }).listen(port, values.host, () => {
    console.log(`decide server: policy=${policy} profile=${profile.name} http://${values.host}:${port}`);
  });
}

main();
