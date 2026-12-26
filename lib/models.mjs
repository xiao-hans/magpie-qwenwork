/**
 * Dynamic chat-modes-v2 model catalog & per-model native protocol mapping for magpie / OpenCode.
 *
 * Maps each QwenWork MaaS model's upstream `format` to its native AI SDK package:
 *   - openai/chat-completions -> @ai-sdk/openai-compatible  (/chat/completions)
 *   - anthropic/messages      -> @ai-sdk/anthropic          (/messages)
 *   - openai/responses        -> @ai-sdk/openai             (/responses)
 *   - gemini                  -> @ai-sdk/openai-compatible  (fallback)
 *
 * Keeping each model on its own native protocol avoids unnecessary format translation and
 * guarantees zero prompt pollution.
 */

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  SITE_CN,
  SITE_INTL,
  normalizeSiteId,
  siteOf,
} from "@xiao-hans/dsh-qwen-connect/sites";
import { buildGatewayClientHeaders } from "@xiao-hans/dsh-qwen-connect/site-headers";
import {
  fetchChatModesV2,
  formatModelDisplayName,
  resolveModelContextWindow,
  resolveModelModalities,
  resolveModelReasoningOptions,
} from "@xiao-hans/dsh-qwen-connect/maas-catalog";
import { relaxTlsForVpc } from "@xiao-hans/dsh-qwen-connect/endpoint";

export const SDK_BY_PROTOCOL = Object.freeze({
  "openai/chat-completions": "@ai-sdk/openai-compatible",
  "anthropic/messages": "@ai-sdk/anthropic",
  "openai/responses": "@ai-sdk/openai",
  gemini: "@ai-sdk/openai-compatible",
});

export const DEFAULT_SDK = "@ai-sdk/openai-compatible";

export function sdkForFormat(format) {
  return SDK_BY_PROTOCOL[format] ?? DEFAULT_SDK;
}

/**
 * Offline bootstrap models shown before the first live chat-modes-v2 fetch completes.
 * Replaced dynamically by `provider.models` once signed in.
 */
export const BOOTSTRAP_MODELS = Object.freeze({
  [SITE_CN]: Object.freeze([
    {
      id: "flash",
      name: "Standard (Flash)",
      format: "anthropic/messages",
      context: 1_000_000,
      output: 65_536,
      images: true,
      inputModalities: ["text", "image"],
      reasoning: true,
      efforts: ["low", "medium", "xhigh"],
      rate: 0.1,
    },
    {
      id: "pro",
      name: "Pro",
      format: "openai/chat-completions",
      context: 1_000_000,
      output: 65_536,
      images: false,
      inputModalities: ["text"],
      reasoning: true,
      efforts: ["high", "max"],
      rate: 1,
    },
    {
      id: "qwen4-max",
      name: "Qwen4-Max",
      format: "anthropic/messages",
      context: 1_000_000,
      output: 262_144,
      images: true,
      inputModalities: ["text", "image", "video", "pdf"],
      reasoning: true,
      efforts: ["low", "high", "xhigh"],
      rate: 1.6,
    },
    {
      id: "deepseek-flash",
      name: "DeepSeek-V4.1-Flash",
      format: "openai/chat-completions",
      context: 1_000_000,
      output: 65_536,
      images: true,
      inputModalities: ["text", "image"],
      reasoning: true,
      efforts: ["low", "high", "max"],
      rate: 0.1,
    },
    {
      id: "deepseek-v4-pro",
      name: "DeepSeek-V4-Pro",
      format: "openai/chat-completions",
      context: 1_000_000,
      output: 65_536,
      images: false,
      inputModalities: ["text"],
      reasoning: true,
      efforts: ["high", "max"],
      rate: 0.2,
    },
    {
      id: "minimax-m4",
      name: "MiniMax-M4",
      format: "anthropic/messages",
      context: 400_000,
      output: 65_536,
      images: true,
      inputModalities: ["text", "image", "video"],
      reasoning: true,
      efforts: ["low", "high"],
      rate: 0.64,
    },
    {
      id: "glm-5.3",
      name: "GLM-5.3",
      format: "openai/chat-completions",
      context: 1_000_000,
      output: 65_536,
      images: false,
      inputModalities: ["text"],
      reasoning: true,
      efforts: ["low", "high", "max"],
      rate: 1.2,
    },
  ]),
  [SITE_INTL]: Object.freeze([
    {
      id: "qwork-auto",
      name: "Standard (qwork-auto)",
      format: "openai/chat-completions",
      context: 1_000_000,
      output: 65_536,
      images: true,
      inputModalities: ["text", "image"],
      reasoning: true,
      efforts: ["low", "medium", "high"],
    },
    {
      id: "qwork-advanced",
      name: "Pro (qwork-advanced)",
      format: "openai/chat-completions",
      context: 1_000_000,
      output: 65_536,
      images: true,
      inputModalities: ["text", "image"],
      reasoning: true,
      efforts: ["medium", "high"],
    },
    {
      id: "qwork-ultimate",
      name: "Flagship (qwork-ultimate)",
      format: "openai/chat-completions",
      context: 1_000_000,
      output: 65_536,
      images: true,
      inputModalities: ["text", "image"],
      reasoning: true,
      efforts: ["high", "max"],
    },
  ]),
});

function buildVariants(efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return {};
  return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]));
}

function normalizeModelModalities(entry) {
  const resolved = resolveModelModalities(entry);
  const inputList =
    Array.isArray(resolved?.input) && resolved.input.length > 0 ? [...resolved.input] : ["text"];
  const outputList =
    Array.isArray(resolved?.output) && resolved.output.length > 0 ? [...resolved.output] : ["text"];
  const inputSet = new Set(inputList);
  const outputSet = new Set(outputList);
  const inputCapabilities = {
    text: inputSet.has("text"),
    image: inputSet.has("image"),
    audio: inputSet.has("audio"),
    video: inputSet.has("video"),
    pdf: inputSet.has("pdf"),
  };
  const outputCapabilities = {
    text: outputSet.has("text"),
    image: outputSet.has("image"),
    audio: outputSet.has("audio"),
    video: outputSet.has("video"),
    pdf: outputSet.has("pdf"),
  };
  const attachment =
    inputCapabilities.image ||
    inputCapabilities.audio ||
    inputCapabilities.video ||
    inputCapabilities.pdf;
  return {
    inputCapabilities,
    outputCapabilities,
    attachment,
    modalities: { input: inputList, output: outputList },
  };
}

/**
 * Shape for `config(cfg)` hook (OpenCode config.provider[id].models).
 */
export function buildConfigModels(siteId, baseURL) {
  const site = siteOf(normalizeSiteId(siteId));
  const list = BOOTSTRAP_MODELS[site.id] ?? [];
  const out = {};
  for (const m of list) {
    const { attachment, modalities } = normalizeModelModalities(m);
    out[m.id] = {
      id: m.id,
      name: m.name,
      provider: { api: baseURL, npm: sdkForFormat(m.format) },
      limit: { context: m.context, output: m.output },
      reasoning: Boolean(m.reasoning),
      attachment,
      tool_call: true,
      temperature: true,
      modalities,
      variants: buildVariants(m.efforts),
      ...(typeof m.rate === "number" ? { rate: m.rate } : {}),
    };
  }
  return out;
}

/**
 * Convert a single normalized chat-modes-v2 model entry to magpie / OpenCode runtime model shape.
 */
export function toRuntimeModel(entry, { providerId, baseURL }) {
  const id = String(entry.id ?? entry.key ?? "").trim();
  const format = entry.format || "openai/chat-completions";
  const npm = sdkForFormat(format);
  const context = resolveModelContextWindow(entry) ?? entry.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const output = entry.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const reasoningMeta = resolveModelReasoningOptions(entry);
  const efforts = Array.isArray(reasoningMeta?.efforts)
    ? reasoningMeta.efforts.map((e) => (typeof e === "string" ? e : e?.effort)).filter(Boolean)
    : [];
  const reasoning = Boolean(entry.isReasoning || efforts.length > 0);
  const { inputCapabilities, outputCapabilities, attachment, modalities } = normalizeModelModalities(entry);
  const name = formatModelDisplayName(entry) || entry.displayName || id;
  const rate = typeof entry.billingRate === "number" && entry.billingRate > 0 ? entry.billingRate : undefined;

  return {
    id,
    providerID: providerId,
    name,
    api: { id, url: baseURL, npm },
    limit: { context, output },
    capabilities: {
      temperature: true,
      reasoning,
      attachment,
      toolcall: true,
      input: inputCapabilities,
      output: outputCapabilities,
      interleaved: false,
    },
    modalities,
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    variants: buildVariants(efforts),
    options: {},
    headers: {},
    status: "active",
    release_date: "",
    ...(rate !== undefined ? { rate } : {}),
  };
}

/**
 * Fetch live dynamic model catalog from `<endpoint>/api/desktop/chat-modes` (schema v2).
 */
export async function fetchLiveModels({
  siteId,
  providerId,
  endpoint,
  token,
  fetchImpl,
  timeoutMs = 15_000,
  signal,
}) {
  const site = siteOf(normalizeSiteId(siteId));
  const resolvedFetch = fetchImpl ?? relaxTlsForVpc(endpoint);
  const catalog = await fetchChatModesV2({
    endpoint,
    token,
    headers: buildGatewayClientHeaders(site, { token }),
    fetchImpl: resolvedFetch,
    timeoutMs,
    signal,
  });

  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const out = {};
  for (const entry of models) {
    const id = String(entry?.id ?? entry?.key ?? "").trim();
    if (!id || id === "__proto__") continue;
    out[id] = toRuntimeModel(entry, { providerId, baseURL: endpoint });
  }
  return out;
}
