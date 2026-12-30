import type { QuotaFetchOptions, QuotaSnapshot } from "../shared/quota-types.ts";
import { fetchClaudeUsage } from "../claude/claude.ts";
import { fetchCodexUsage } from "../codex/codex.ts";
import { fetchCodexUsageFromAppServer } from "../codex/app-server.ts";
import { fetchClineUsage } from "../cline/cline.ts";
import { fetchUmansUsage } from "../umans/umans.ts";
import { fetchCopilotUsage } from "../copilot/copilot.ts";
import { fetchGeminiUsage } from "../gemini/gemini.ts";
import { fetchKimiUsage } from "../kimi/kimi.ts";
import { fetchSyntheticUsage } from "../synthetic/synthetic.ts";
import { fetchZaiUsage } from "../zai/zai.ts";
import { fetchGrokUsage } from "../grok/grok.ts";
import { fetchMistralUsage } from "../mistral/mistral.ts";
import { fetchCursorUsage } from "../cursor/cursor.ts";
import { fetchCommandCodeUsage } from "../commandcode/commandcode.ts";
import { fetchOpenferenceUsage } from "../openference/openference.ts";
import { fetchLiteLlmUsage } from "../litellm/litellm.ts";
import { fetchOpencodeGoUsage } from "../opencode-go/opencode-go.ts";
import { fetchDlUsage } from "../dl/dl.ts";
import { fetchVercelGatewayUsage } from "../vercel/vercel.ts";
import { fetchAntigravityUsage } from "../antigravity/antigravity.ts";
import { fetchFireworksUsage } from "../fireworks/fireworks.ts";
import { fetchOpenDesignUsage } from "../opendesign/opendesign.ts";
import { fetchRouterPlusUsage } from "../routerplus/routerplus.ts";
import { safeError } from "../shared/format.ts";

export const PROVIDER_MAP: Record<string, string> = {
  anthropic: "claude",
  "claude-bridge": "claude",
  claude: "claude",
  "openai-codex": "codex",
  codex: "codex",
  opencode: "opencode-go",
  "opencode-go": "opencode-go",
  "cline-pass": "cline-pass",
  clinepass: "cline-pass",
  umans: "umans",
  "github-copilot": "copilot",
  copilot: "copilot",
  "google-gemini-cli": "gemini",
  gemini: "gemini",
  "kimi-coding": "kimi",
  kimi: "kimi",
  synthetic: "synthetic",
  "synthetic.new": "synthetic",
  zai: "zai",
  "z.ai": "zai",
  "glm-coding-plan": "zai",
  grok: "grok",
  supergrok: "grok",
  "grok-cli": "grok",
  mistral: "mistral",
  "le-chat": "mistral",
  vibe: "mistral",
  "vibe-acp": "mistral",
  cursor: "cursor",
  commandcode: "commandcode",
  "command-code": "commandcode",
  openference: "openference",
  dl: "dl",
  directionallylocal: "dl",
  "vercel-ai-gateway": "vercel-ai-gateway",
  "vercel-gateway": "vercel-ai-gateway",
  vercel: "vercel-ai-gateway",
  antigravity: "antigravity",
  "google-antigravity": "antigravity",
  agy: "antigravity",
  fireworks: "fireworks",
  "fireworks-ai": "fireworks",
  opendesign: "opendesign",
  "open-design": "opendesign",
  routerplus: "routerplus",
  "router-plus": "routerplus",
  litellm: "litellm",
  "lite-llm": "litellm",
};

export function detectProvider(providerId: string): string | null {
  if (!providerId || typeof providerId !== "string") return null;
  const normalized = providerId.trim().toLowerCase();
  return PROVIDER_MAP[normalized] || PROVIDER_MAP[providerId] || null;
}

/** Provider names used in snapshots, matching each fetcher's own success shape. */
const PROVIDER_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  "opencode-go": "opencode-go",
  "cline-pass": "ClinePass",
  umans: "Umans",
  copilot: "Copilot",
  gemini: "Gemini",
  kimi: "Kimi Coding",
  synthetic: "Synthetic",
  zai: "z.ai",
  grok: "Grok",
  mistral: "Mistral",
  cursor: "Cursor",
  commandcode: "CommandCode",
  openference: "Openference",
  dl: "dl",
  "vercel-ai-gateway": "vercel-ai-gateway",
  antigravity: "antigravity",
  fireworks: "fireworks",
  opendesign: "opendesign",
  routerplus: "routerplus",
  litellm: "LiteLLM",
};

export type ProviderFetcher = (options?: QuotaFetchOptions) => Promise<QuotaSnapshot>;

export const PROVIDER_FETCHERS: Record<string, ProviderFetcher> = {
  claude: fetchClaudeUsage,
  codex: fetchCodexUsage,
  "opencode-go": fetchOpencodeGoUsage,
  "cline-pass": (options) => fetchClineUsage(options),
  umans: (options) => fetchUmansUsage(options),
  copilot: fetchCopilotUsage,
  gemini: fetchGeminiUsage,
  kimi: (options) => fetchKimiUsage(options),
  synthetic: fetchSyntheticUsage,
  zai: fetchZaiUsage,
  grok: fetchGrokUsage,
  mistral: (options) => fetchMistralUsage(options),
  cursor: (options) => fetchCursorUsage(options),
  commandcode: (options) => fetchCommandCodeUsage(options),
  openference: (options) => fetchOpenferenceUsage(options?.apiKey, options),
  dl: (options) => fetchDlUsage(options),
  "vercel-ai-gateway": (options) => fetchVercelGatewayUsage(options),
  antigravity: (options) => fetchAntigravityUsage(options),
  fireworks: (options) => fetchFireworksUsage(options),
  opendesign: (options) => fetchOpenDesignUsage(options),
  routerplus: (options) => fetchRouterPlusUsage(options),
  litellm: (options) => fetchLiteLlmUsage(options),
};

export async function fetchProviderUsage(
  providerIdOrAlias: string,
  options: QuotaFetchOptions = {},
): Promise<QuotaSnapshot | null> {
  const canonical = detectProvider(providerIdOrAlias);
  if (!canonical) return null;

  const fetcher = PROVIDER_FETCHERS[canonical];
  if (!fetcher) return null;

  try {
    // The local CLI reports the same windows plus credits and banked resets,
    // using its own login instead of a token scraped from auth.json. It is
    // opt-in because it spawns a process and needs the CLI installed.
    if (canonical === "codex" && options.codexSource === "app-server") {
      return await fetchCodexUsageFromAppServer(options);
    }
    return await fetcher(options);
  } catch (error) {
    return {
      provider: PROVIDER_NAMES[canonical] ?? canonical,
      windows: [],
      error: safeError(error),
      fetchedAt: Date.now(),
    };
  }
}

/** Fetch several providers concurrently; unknown providers are omitted and failures remain isolated. */
export async function fetchAllProviderUsage(
  providerIds: string[],
  options: QuotaFetchOptions = {},
): Promise<QuotaSnapshot[]> {
  const results = await Promise.all(providerIds.map((providerId) => fetchProviderUsage(providerId, options)));
  return results.filter((result): result is QuotaSnapshot => result !== null);
}

export const fetchQuota = fetchProviderUsage;
