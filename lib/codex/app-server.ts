import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

import { formatResetTime, safeError } from "../shared/format.ts";
import { finiteNumber } from "../shared/parse.ts";
import type { QuotaFetchOptions, QuotaSnapshot, QuotaWindow } from "../shared/quota-types.ts";
import { kindForWindowMinutes, labelForWindowMinutes } from "../shared/windows.ts";

/**
 * Codex usage through the local CLI's app-server.
 *
 * The HTTP path (`/backend-api/wham/usage`) reports windows only, and needs a
 * token scraped out of `auth.json`. `codex app-server` speaks line-delimited
 * JSON-RPC over stdio and answers `account/rateLimits/read` with the same
 * windows *plus* the credit balance and the banked reset credits, using the
 * CLI's own login — nothing here reads or forwards a credential.
 *
 * Idea ported from `pi-codex-usage` (MIT), re-expressed against this package's
 * snapshot type.
 */

const DEFAULT_TIMEOUT_MS = 10_000;

const CLIENT_INFO = { name: "pi-provider-usage-fetcher", title: "Provider usage fetcher", version: "1" };

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface AppServerRateLimit {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}

interface AppServerRateLimits {
  primary?: AppServerRateLimit | null;
  secondary?: AppServerRateLimit | null;
  planType?: unknown;
  credits?: { balance?: unknown; unlimited?: unknown; hasCredits?: unknown } | null;
}

interface AppServerRateLimitsRead {
  rateLimits?: AppServerRateLimits | null;
  rateLimitResetCredits?: {
    availableCount?: unknown;
    credits?: Array<{ status?: unknown; expiresAt?: unknown }> | null;
  } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One window as the app-server reports it, or nothing when it is absent. */
export function parseAppServerWindow(limit: unknown, fallbackLabel: string): QuotaWindow | undefined {
  if (!isRecord(limit)) return undefined;
  const usedPercent = finiteNumber(limit.usedPercent);
  if (usedPercent === undefined) return undefined;

  const windowMinutes = finiteNumber(limit.windowDurationMins);
  const label = labelForWindowMinutes(windowMinutes, fallbackLabel);
  const window: QuotaWindow = { label, usedPercent: Math.max(0, Math.min(100, usedPercent)) };
  if (windowMinutes !== undefined && windowMinutes > 0) window.windowMinutes = windowMinutes;
  const kind = kindForWindowMinutes(windowMinutes);
  if (kind) window.kind = kind;

  const resetsAtSeconds = finiteNumber(limit.resetsAt);
  if (resetsAtSeconds !== undefined && resetsAtSeconds > 0) {
    const resetAt = new Date(resetsAtSeconds * 1000);
    if (Number.isFinite(resetAt.getTime())) {
      window.resetsAt = resetAt.toISOString();
      window.resetsIn = formatResetTime(resetAt);
    }
  }
  return window;
}

/** Parse an `account/rateLimits/read` result into a snapshot. Pure. */
export function parseAppServerRateLimits(input: unknown, fetchedAt: number = Date.now()): QuotaSnapshot {
  const data: AppServerRateLimitsRead = isRecord(input) ? input : {};
  const limits = isRecord(data.rateLimits) ? data.rateLimits : {};

  const windows: QuotaWindow[] = [];
  const primary = parseAppServerWindow(limits.primary, "Primary");
  if (primary) windows.push(primary);
  const secondary = parseAppServerWindow(limits.secondary, "Secondary");
  if (secondary) windows.push(secondary);

  const snapshot: QuotaSnapshot = { provider: "Codex", windows, fetchedAt };

  if (typeof limits.planType === "string" && limits.planType.trim()) {
    snapshot.plan = limits.planType.trim();
  }

  const credits = isRecord(limits.credits) ? limits.credits : undefined;
  if (credits) {
    const balance = typeof credits.balance === "string" ? credits.balance : finiteNumber(credits.balance)?.toString();
    snapshot.credits = {
      ...(balance !== undefined ? { balance } : {}),
      ...(typeof credits.unlimited === "boolean" ? { unlimited: credits.unlimited } : {}),
      ...(typeof credits.hasCredits === "boolean" ? { hasCredits: credits.hasCredits } : {}),
    };
  }

  const resetCredits = isRecord(data.rateLimitResetCredits) ? data.rateLimitResetCredits : undefined;
  if (resetCredits) {
    const available = finiteNumber(resetCredits.availableCount) ?? 0;
    const expiries = Array.isArray(resetCredits.credits)
      ? resetCredits.credits
          .filter((credit): credit is { expiresAt?: unknown; status?: unknown } => isRecord(credit))
          .filter((credit) => credit.status === undefined || credit.status === "available")
          .map((credit) => finiteNumber(credit.expiresAt))
          .filter((seconds): seconds is number => seconds !== undefined && seconds > 0)
      : [];
    const soonest = expiries.length > 0 ? Math.min(...expiries) : undefined;
    snapshot.resetCredits = {
      available: Math.max(0, Math.trunc(available)),
      ...(soonest !== undefined ? { nextExpiresAt: new Date(soonest * 1000).toISOString() } : {}),
    };
  }

  if (windows.length === 0) snapshot.error = "invalid-response";
  return snapshot;
}

/** A live `codex app-server` conversation, closed by `stop()`. */
export class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | undefined;
  private output: Interface | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private stderr = "";
  private readonly binary: string;
  private readonly timeoutMs: number;

  constructor(binary: string, timeoutMs: number) {
    this.binary = binary;
    this.timeoutMs = timeoutMs;
  }

  async readRateLimits(): Promise<unknown> {
    this.start();
    await this.request("initialize", { clientInfo: CLIENT_INFO, capabilities: {} });
    this.send({ method: "initialized", params: {} });
    return this.request("account/rateLimits/read", {});
  }

  stop(): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("app-server closed"));
      this.pending.delete(id);
    }
    this.output?.close();
    this.output = undefined;
    this.child?.stdin.destroy();
    this.child?.kill();
    this.child = undefined;
  }

  private start(): void {
    if (this.child) return;
    const child = spawn(this.binary, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, RUST_LOG: process.env.RUST_LOG ?? "error" },
    });
    this.child = child;
    this.output = createInterface({ input: child.stdout });
    this.output.on("line", (line) => this.handleLine(line));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4_000);
    });
    child.on("error", (error) => this.fail(error));
    child.on("exit", (code, signal) => {
      this.fail(new Error(`codex app-server exited (${signal ?? `code ${code}`})`));
    });
  }

  private send(message: Record<string, unknown>): void {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return; // The protocol is line-delimited JSON; anything else is noise.
    }
    // JSON `null`, arrays, strings and numbers parse successfully but are not
    // protocol messages; reading `.id` off them would throw out of the readline
    // listener and crash the host process.
    if (!isRecord(message)) return;
    const id = finiteNumber(message.id);
    if (id === undefined) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = isRecord(message.error) && typeof message.error.message === "string"
        ? message.error.message
        : "app-server request failed";
      pending.reject(new Error(error));
      return;
    }
    pending.resolve(message.result);
  }

  private fail(error: Error): void {
    const detail = this.stderr.trim();
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(detail ? new Error(`${error.message}: ${detail}`) : error);
      this.pending.delete(id);
    }
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error("codex app-server is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
}

/**
 * Codex usage from the local CLI. Resolves to a snapshot with `error` set when
 * the CLI is missing, refuses to run, or answers with nothing usable, so a
 * caller can fall back to the HTTP source without distinguishing the cases.
 */
export async function fetchCodexUsageFromAppServer(
  options: QuotaFetchOptions = {},
): Promise<QuotaSnapshot> {
  const binary = options.codexBinary?.trim() || process.env.PI_CODEX_BIN?.trim() || "codex";
  const client = new CodexAppServer(binary, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const result = await client.readRateLimits();
    return parseAppServerRateLimits(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as NodeJS.ErrnoException)?.code;
    const reason = code === "ENOENT" || /spawn .*ENOENT/i.test(message) || /ENOENT/.test(message)
      ? "codex-cli-not-found"
      : /^timeout waiting for /.test(message)
        ? "timeout"
        : safeError(error);
    return { provider: "Codex", windows: [], error: reason, fetchedAt: Date.now() };
  } finally {
    client.stop();
  }
}
