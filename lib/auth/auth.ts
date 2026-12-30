import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type JsonObject = Record<string, unknown>;

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

export function loadAuthJson(): JsonObject {
  const authPath = join(getAgentDir(), "auth.json");
  try {
    if (existsSync(authPath)) {
      return JSON.parse(readFileSync(authPath, "utf-8"));
    }
  } catch {
    // Missing or malformed auth should render as unavailable, not break pi.
  }
  return {};
}

/**
 * Extract a provider block from auth.json as a plain object, when present.
 * The raw auth entry narrows to `object` after a typeof check, which has no
 * index signature, so this casts once to keep callers typed.
 */
export function authProviderBlock(
  auth: JsonObject,
  key: string,
): JsonObject | undefined {
  const entry = auth[key];
  return entry && typeof entry === "object" ? (entry as JsonObject) : undefined;
}

export function resolveAuthValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("!")) return undefined;
  if (/^[A-Z][A-Z0-9_]*$/.test(trimmed)) return process.env[trimmed] || undefined;
  if (trimmed.startsWith("$$")) return trimmed.slice(1);
  if (trimmed.startsWith("$!")) return trimmed.slice(1);
  if (trimmed.startsWith("$")) {
    const name = trimmed.slice(1).replace(/^\{(.*)\}$/, "$1");
    return process.env[name] || undefined;
  }
  return trimmed;
}

export function authCredential(...keys: string[]): string | undefined {
  const auth = loadAuthJson();
  for (const key of keys) {
    const entry = auth[key];
    if (typeof entry === "string") {
      const value = resolveAuthValue(entry);
      if (value) return value;
      continue;
    }
    if (entry && typeof entry === "object") {
      // Only fields that can be sent as a bearer/API credential. `refresh` and
      // `cookie` are long-lived or wrong-scheme values; returning them here
      // would put a refresh token on the wire as `Authorization: Bearer`.
      for (const field of ["access", "key", "token"]) {
        const value = resolveAuthValue((entry as JsonObject)[field]);
        if (value) return value;
      }
    }
  }
  return undefined;
}
