import { config as loadDotenv } from "dotenv";
import { z } from "zod";

export interface AppConfig {
  geminiApiKey: string | undefined;
  geminiModel: string;
  maxToolCalls: number;
}

const envSchema = z.object({
  GEMINI_API_KEY: z.string().trim().min(1).optional(),
  GEMINI_MODEL: z.string().trim().min(1).default("gemini-3.8-flash"),
  MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(20).default(3),
});

// 1. Load .env into process.env without printing anything.
// 2. Treat empty strings as unset, then validate the relevant variables with Zod.
// 3. On failure, throw a message naming only the bad variable names, never their values.
// 4. Return the typed configuration.
export function loadConfig(): AppConfig {
  loadDotenv({ quiet: true });

  const raw = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY || undefined,
    GEMINI_MODEL: process.env.GEMINI_MODEL || undefined,
    MAX_TOOL_CALLS: process.env.MAX_TOOL_CALLS || undefined,
  };

  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(", ");
    throw new Error(`Invalid environment configuration for: ${names}`);
  }

  return {
    geminiApiKey: parsed.data.GEMINI_API_KEY,
    geminiModel: parsed.data.GEMINI_MODEL,
    maxToolCalls: parsed.data.MAX_TOOL_CALLS,
  };
}
