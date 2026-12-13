import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { decide } from "./decide.js";
import { decideRequestSchema, type DecisionProfile, type PolicyVersion } from "./types.js";

/** Largest accepted request body. History of earlier tool outputs is the bulk of it. */
export const MAX_BODY_BYTES = 1024 * 1024;

export interface DecideServerOptions {
  policy: PolicyVersion;
  profile: DecisionProfile;
}

class HttpError extends Error {
  // 1. Keep the HTTP status and the safe message to send back.
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// 1. Serialize the body as JSON and send it with the given status.
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

// 1. Collect the request body chunks, failing with 413 once the size limit is passed.
// 2. Parse the body as JSON, failing with 400 when it is not valid JSON.
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(413, "Request body too large.");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body is not valid JSON.");
  }
}

// 1. Read and parse the JSON body.
// 2. Validate it with the decide request schema; reply 400 naming the first bad field.
// 3. Run the decision with the server's configured policy and profile, timing it.
// 4. Reply with the decision and the in-process decision time in microseconds.
async function handleDecide(req: IncomingMessage, res: ServerResponse, options: DecideServerOptions): Promise<void> {
  const body = await readJson(req);
  const parsed = decideRequestSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join(".") : "body";
    throw new HttpError(400, `${path}: ${issue?.message ?? "invalid request"}`);
  }
  const started = process.hrtime.bigint();
  const decision = decide(parsed.data, options.profile, options.policy);
  const decideMicros = Number(process.hrtime.bigint() - started) / 1000;
  sendJson(res, 200, { ...decision, profile: options.profile.name, decideMicros });
}

/**
 * Decide-only HTTP service for benchmark harnesses. It never runs tools.
 * The policy version and profile are fixed at startup: requests cannot choose them.
 */
// 1. Route GET /healthz to a status reply that names the active policy and profile.
// 2. Route POST /decide to the decision handler.
// 3. Reply 404 to anything else, and convert thrown errors into safe JSON error replies.
export function createDecideServer(options: DecideServerOptions): Server {
  return createServer((req, res) => {
    const route = `${req.method} ${req.url}`;
    const handle = async (): Promise<void> => {
      if (route === "GET /healthz") {
        sendJson(res, 200, { ok: true, policy: options.policy, profile: options.profile.name });
        return;
      }
      if (route === "POST /decide") {
        await handleDecide(req, res, options);
        return;
      }
      throw new HttpError(404, "Not found.");
    };
    handle().catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "Internal error.";
      if (!res.headersSent) {
        sendJson(res, status, { error: message });
      }
    });
  });
}
