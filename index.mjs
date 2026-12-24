/**
 * magpie-qwen — Zero-pollution passthrough plugin for magpie and OpenCode (1.x & 2.x).
 *
 * Covers both QwenWork sites:
 *   - qwenwork-direct      (CN public cloud gateway.qwenwork.cn + Enterprise VPC)
 *   - qwenwork-direct-intl (International gateway.qwenwork.ai + Enterprise dedicated domain)
 *
 * Provider IDs intentionally avoid `qwenwork`, `qwenwork-intl`, and `qwenwork-enterprise`
 * (reserved by @magpie-community/opencode-qoder-auth).
 */

import fs from "node:fs";

import {
  SITE_CN,
  SITE_INTL,
  normalizeGatewayOrigin,
  siteOf,
} from "@xiao-hans/dsh-qwen-connect/sites";
import { relaxTlsForVpc } from "@xiao-hans/dsh-qwen-connect/endpoint";

import {
  REFRESH_LEAD_MS,
  ensureFreshAuth,
  fetchUsageForMagpie,
  refreshAuthRecord,
  resolveRecordEndpoint,
  reuseLocalCredential,
  startDeviceLogin,
} from "./lib/auth.mjs";
import { DEFAULT_SDK, buildConfigModels, fetchLiveModels } from "./lib/models.mjs";
import { createPassthroughFetch } from "./lib/passthrough.mjs";

export const PROVIDER_CN = "qwenwork-direct";
export const PROVIDER_ENTERPRISE = "qwenwork-direct-enterprise";
export const PROVIDER_INTL = "qwenwork-direct-intl";

const SESSION_HEADER = "x-qwenwork-session";

function loadInlineIconDataUri() {
  try {
    const svg = fs.readFileSync(new URL("./icon.svg", import.meta.url), "utf8").trim();
    return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
  } catch {
    return "https://raw.githubusercontent.com/xiao-hans/magpie-qwenwork/main/icon.svg";
  }
}

const ICON_DATA_URI = loadInlineIconDataUri();

function validateEnterpriseDomain(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "请输入企业专属域名（例如 your-company.vpc.qwenwork.cn）";
  try {
    const origin = normalizeGatewayOrigin(trimmed);
    return origin ? undefined : "域名格式不合法，请输入 host 或 https:// 地址";
  } catch (err) {
    return err?.message || "域名格式不合法，请输入 host 或 https:// 地址";
  }
}

function namedSession(input) {
  const candidates = [
    input?.sessionID,
    input?.sessionId,
    input?.session?.id,
    input?.headers?.["x-opencode-session"],
    input?.headers?.["x-deepseek-harness-session-id"],
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 128);
  }
  return "";
}

/**
 * Factory for a zero-pollution QwenWork provider plugin (CN, Enterprise VPC, or Intl).
 */
export function makeQwenWorkPlugin({ siteId, providerId, displayName, enterpriseOnly = false }) {
  const site = siteOf(siteId);

  return async function qwenworkPlugin(_ctx, options = {}) {
    const resolveFetch =
      typeof options.fetchForEndpoint === "function"
        ? options.fetchForEndpoint
        : (endpoint) => relaxTlsForVpc(endpoint);

    const cachedCatalogs = new Map();

    return {
      async "chat.headers"(input, output) {
        if (input?.model?.providerID !== providerId && input?.provider?.info?.id !== providerId) {
          return;
        }
        const session = namedSession(input);
        if (session) output.headers[SESSION_HEADER] = session;
      },

      auth: {
        provider: providerId,
        icon: ICON_DATA_URI,
        refreshLead: REFRESH_LEAD_MS,
        rotating: true,

        async refresh(auth) {
          return refreshAuthRecord(auth, site.id, options.authOptions);
        },

        async loader(getAuth) {
          const auth = await getAuth();
          if (auth?.type !== "oauth") return {};
          const endpoint = resolveRecordEndpoint(auth, site.id);
          return {
            baseURL: endpoint,
            apiKey: "qwenwork-direct",
            fetch: createPassthroughFetch({
              siteId: site.id,
              providerId,
              getAuth,
              fetchForEndpoint: resolveFetch,
              sessionBroker: options.sessionBroker,
              authOptions: options.authOptions,
              onUpstreamRequest: options.onUpstreamRequest,
            }),
          };
        },

        methods: enterpriseOnly
          ? [
              {
                type: "oauth",
                label: `Reuse local ${displayName} login (Desktop App / DSH / magpie)`,
                labels: {
                  zh: `一键复用本机 ${displayName} 登录态（桌面 App / DSH / magpie）`,
                },
                async authorize(_inputs, ctx) {
                  try {
                    const reused = await reuseLocalCredential(site.id, {
                      ...options.authOptions,
                      targetProvider: providerId,
                      enterpriseOnly: true,
                      signal: ctx?.signal,
                    });
                    return {
                      url: "",
                      instructions: `已读取本机 ${displayName} 登录态（${reused.accountId}）`,
                      method: "auto",
                      async callback() {
                        return reused;
                      },
                    };
                  } catch (err) {
                    const preset = String(process.env.QWENWORK_ENT_DOMAIN ?? "").trim();
                    if (preset && !validateEnterpriseDomain(preset)) {
                      const device = startDeviceLogin(site.id, {
                        ...options.authOptions,
                        enterpriseDomain: preset,
                        signal: ctx?.signal,
                      });
                      return {
                        ...device,
                        instructions: `未检测到本机 ${displayName} 登录态，已使用 ${preset} 打开浏览器登录`,
                      };
                    }
                    return {
                      url: "",
                      instructions: `${err?.message || "未检测到本机企业版登录态"}；请改选「输入企业专属域名登录」完成网页登录。`,
                      method: "auto",
                      async callback() {
                        return { type: "failed", error: err?.message || "未检测到本机企业版登录态" };
                      },
                    };
                  }
                },
              },
              {
                type: "oauth",
                label: `Sign in with ${displayName} (VPC / Dedicated Domain)`,
                labels: {
                  zh: `输入企业专属域名登录 ${displayName}（VPC / 私有部署）`,
                },
                prompts: [
                  {
                    type: "text",
                    key: "domain",
                    message: `你企业的千问办公专属域名（默认读取 QWENWORK_ENT_DOMAIN）`,
                    placeholder: "your-company.vpc.qwenwork.cn",
                    validate: (v) =>
                      validateEnterpriseDomain(String(v ?? "").trim() || process.env.QWENWORK_ENT_DOMAIN),
                  },
                ],
                authorize(inputs, ctx) {
                  const rawDomain =
                    String(inputs?.domain ?? "").trim() || String(process.env.QWENWORK_ENT_DOMAIN ?? "").trim();
                  const err = validateEnterpriseDomain(rawDomain);
                  if (err) return { type: "failed", error: err };
                  return startDeviceLogin(site.id, {
                    ...options.authOptions,
                    enterpriseDomain: rawDomain,
                    signal: ctx?.signal,
                  });
                },
              },
            ]
          : [
              {
                type: "oauth",
                label: `Reuse local ${displayName} login (Desktop App / DSH / magpie; falls back to browser)`,
                labels: {
                  zh: `一键登录 ${displayName}（优先复用本机登录态，无凭据自动弹浏览器）`,
                },
                async authorize(_inputs, ctx) {
                  try {
                    const reused = await reuseLocalCredential(site.id, {
                      ...options.authOptions,
                      targetProvider: providerId,
                      signal: ctx?.signal,
                    });
                    return {
                      url: "",
                      instructions: `已读取本机 ${displayName} 登录态（${reused.accountId}）`,
                      method: "auto",
                      async callback() {
                        return reused;
                      },
                    };
                  } catch {
                    // No valid local credential found — automatically fall back to browser PKCE login popup
                    const device = startDeviceLogin(site.id, {
                      ...options.authOptions,
                      signal: ctx?.signal,
                    });
                    return {
                      ...device,
                      instructions: `未检测到本机有效 ${displayName} 登录态，请在弹出的浏览器窗口中完成登录`,
                    };
                  }
                },
              },
              {
                type: "oauth",
                label: `Sign in with ${displayName} (Browser Device Flow)`,
                labels: {
                  zh: `使用浏览器登录 ${displayName}（跨平台设备授权）`,
                },
                authorize(_inputs, ctx) {
                  return startDeviceLogin(site.id, {
                    ...options.authOptions,
                    signal: ctx?.signal,
                  });
                },
              },
              {
                type: "oauth",
                label: `Sign in with ${displayName} Enterprise (VPC / Dedicated Domain)`,
                labels: {
                  zh: `使用企业专属域名登录 ${displayName}（VPC / 私有部署）`,
                },
                prompts: [
                  {
                    type: "text",
                    key: "domain",
                    message: `企业专属网关域名（默认读取环境变量 QWENWORK_ENT_DOMAIN）`,
                    placeholder:
                      site.id === SITE_INTL
                        ? "your-company.vpc.qwenwork.ai"
                        : "your-company.vpc.qwenwork.cn",
                    validate: (v) =>
                      validateEnterpriseDomain(String(v ?? "").trim() || process.env.QWENWORK_ENT_DOMAIN),
                  },
                ],
                authorize(inputs, ctx) {
                  const rawDomain =
                    String(inputs?.domain ?? "").trim() || String(process.env.QWENWORK_ENT_DOMAIN ?? "").trim();
                  const err = validateEnterpriseDomain(rawDomain);
                  if (err) return { type: "failed", error: err };
                  return startDeviceLogin(site.id, {
                    ...options.authOptions,
                    enterpriseDomain: rawDomain,
                    signal: ctx?.signal,
                  });
                },
              },
            ],

        async usage(getAuth) {
          return fetchUsageForMagpie(getAuth, site.id, options.authOptions);
        },
      },

      async config(cfg) {
        cfg.provider ??= {};
        const existing = cfg.provider[providerId] ?? {};
        cfg.provider[providerId] = {
          name: displayName,
          npm: DEFAULT_SDK,
          api: site.gateway,
          website: site.billing,
          ...existing,
          models: {
            ...buildConfigModels(site.id, site.gateway),
            ...(existing.models ?? {}),
          },
        };
      },

      provider: {
        id: providerId,
        async models(provider, { auth, signal } = {}) {
          if (auth?.type !== "oauth") return provider.models;
          let freshAuth;
          try {
            freshAuth = await ensureFreshAuth(async () => auth, site.id, {
              ...options.authOptions,
              signal,
            });
          } catch (err) {
            if (err?.signIn === "expired") throw err;
            return provider.models;
          }

          const endpoint = resolveRecordEndpoint(freshAuth, site.id);
          const cacheKey = `${freshAuth.uid || freshAuth.accountId || "default"}@${endpoint}`;
          try {
            const live = await fetchLiveModels({
              siteId: site.id,
              providerId,
              endpoint,
              token: freshAuth.access,
              fetchImpl: resolveFetch(endpoint),
              signal,
            });
            if (Object.keys(live).length > 0) {
              cachedCatalogs.set(cacheKey, live);
              return live;
            }
          } catch {
            /* fall back to last known catalog or static bootstrap */
          }

          const cached = cachedCatalogs.get(cacheKey);
          if (cached) {
            const fallback = { ...cached };
            fallback[Symbol.for("magpie.fellBack")] = true;
            return fallback;
          }
          const staticFallback = { ...(provider?.models ?? {}) };
          staticFallback[Symbol.for("magpie.fellBack")] = true;
          return staticFallback;
        },
      },
    };
  };
}

export const QwenWorkDirectPlugin = makeQwenWorkPlugin({
  siteId: SITE_CN,
  providerId: PROVIDER_CN,
  displayName: "QwenWork",
});

export const QwenWorkDirectEnterprisePlugin = makeQwenWorkPlugin({
  siteId: SITE_CN,
  providerId: PROVIDER_ENTERPRISE,
  displayName: "QwenWork 企业版",
  enterpriseOnly: true,
});

export const QwenWorkDirectIntlPlugin = makeQwenWorkPlugin({
  siteId: SITE_INTL,
  providerId: PROVIDER_INTL,
  displayName: "QwenWork 国际版",
});
