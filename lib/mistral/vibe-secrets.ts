import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Where the Vibe CLI stores its Mistral key: macOS Keychain, Linux Secret Service, or $VIBE_HOME/.env. */
const VIBE_KEYCHAIN_SERVICES = ["ai.mistral.vibe", "vibe"] as const;
export const VIBE_API_KEY_NAME = "MISTRAL_API_KEY";
const VIBE_KEYCHAIN_TIMEOUT_MS = 2000;
const MAX_VIBE_ENV_BYTES = 1_000_000;

export function vibeHomePath(): string {
  const configured = process.env.VIBE_HOME?.trim();
  if (!configured) return join(homedir(), ".vibe");
  return resolve(configured.replace(/^~(?=\/|$)/, homedir()));
}

function runSecretCommand(file: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { encoding: "utf-8", timeout: VIBE_KEYCHAIN_TIMEOUT_MS, maxBuffer: 16_384 },
      (error, stdout) => {
        if (error) {
          resolvePromise(undefined);
          return;
        }
        const value = stdout.trim();
        resolvePromise(value || undefined);
      },
    );
  });
}

function readMacKeychainPassword(
  service: string,
  account: string,
): Promise<string | undefined> {
  return runSecretCommand(
    "/usr/bin/security",
    ["find-generic-password", "-s", service, "-a", account, "-w"],
  );
}

function readLinuxSecretServicePassword(
  service: string,
  account: string,
): Promise<string | undefined> {
  // secret-tool (libsecret) reads the same service/username attributes Python
  // keyring's SecretService backend writes.
  return runSecretCommand(
    "secret-tool",
    ["lookup", "service", service, "username", account],
  );
}

/**
 * A secret Vibe stored in the OS keyring: the macOS Keychain on macOS and
 * Secret Service (through `secret-tool`) on Linux. The value only goes into an
 * Authorization header or a token parser, never into a snapshot or an error.
 * The platform parameter is for tests.
 */
export async function readVibeKeyringSecret(
  service: string,
  account: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (platform !== "darwin" && platform !== "linux") return undefined;
  return platform === "darwin"
    ? readMacKeychainPassword(service, account)
    : readLinuxSecretServicePassword(service, account);
}

/**
 * The Mistral API key the Vibe CLI keeps in the OS keyring.
 *
 * Vibe stores the key it signs in with under the `ai.mistral.vibe` service
 * (older installs used `vibe`), username `MISTRAL_API_KEY`. Reading the CLI's
 * own credential lets the `vibe` provider's usage row follow the account Vibe
 * actually bills when pi's `auth.json` holds an older key.
 */
export async function readVibeKeyringApiKey(
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  for (const service of VIBE_KEYCHAIN_SERVICES) {
    const key = await readVibeKeyringSecret(service, VIBE_API_KEY_NAME, platform);
    if (key) return key;
  }
  return undefined;
}

function dotenvValue(text: string, key: string): string | undefined {
  let found: string | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match || match[1] !== key) continue;
    const raw = match[2]!.trim();
    if (raw.startsWith('"')) {
      let parsed = "";
      let escaped = false;
      let closed = false;
      for (let index = 1; index < raw.length; index += 1) {
        const char = raw[index]!;
        if (escaped) {
          parsed += char === "n" ? "\n" : char === "r" ? "\r" : char === "t" ? "\t" : char;
          escaped = false;
        } else if (char === "\\") escaped = true;
        else if (char === '"') {
          closed = true;
          break;
        } else parsed += char;
      }
      found = closed ? parsed : raw;
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      found = end > 0 ? raw.slice(1, end) : raw;
    } else {
      found = raw.replace(/\s+#.*$/, "").trim();
    }
  }
  return found?.trim() || undefined;
}

/**
 * The plaintext fallback Vibe writes to `$VIBE_HOME/.env` (default
 * `~/.vibe/.env`) when no OS keyring backend is available, as on headless
 * Linux, containers and SSH sessions. The file is owner-only; unreadable,
 * oversized or FIFO paths are ignored.
 */
export function readVibeEnvFileApiKey(): string | undefined {
  try {
    const path = join(vibeHomePath(), ".env");
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > MAX_VIBE_ENV_BYTES) return undefined;
    return dotenvValue(readFileSync(path, "utf-8"), VIBE_API_KEY_NAME);
  } catch {
    return undefined;
  }
}
