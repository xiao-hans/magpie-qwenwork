/**
 * Zero-pollution passthrough fetch handler for QwenWork MaaS endpoints.
 *
 * Guarantees:
 *   - NEVER injects system prompts.
 *   - NEVER rewrites messages, identities, tools, or tool descriptions.
 *   - NEVER drops sampling parameters (temperature, top_p, stop, response_format, etc.).
 *   - NEVER adds cache_control markers.
 *   - Forwards the caller's exact UTF-8 request body BYTE-FOR-BYTE to QwenWork MaaS.
 *   - Translates network failures, missing/expired credentials, and upstream 4xx/5xx into
 *     explicit, actionable JSON error responses (never silently swallowed).
 */

import { SITE_CN, normalizeSiteId, siteOf } from "@xiao-hans/dsh-qwen-connect/sites";
import {
  buildGatewayClientHeaders,
  buildMaasRequestHeaders,
} from "@xiao-hans/dsh-qwen-connect/site-headers";
import {
  MaasSessionBroker,
  normalizeDesktopSessionUuid,
} from "@xiao-hans/dsh-qwen-connect/maas-session";
import { deriveIdentityScopeKey } from "@xiao-hans/dsh-qwen-connect/credential-store";
import { relaxTlsForVpc } from "@xiao-hans/dsh-qwen-connect/endpoint";
import {
  ErrorCode,
  QwenAuthError,
  formatErrorChain,
  readBoundedResponseText,
  redactSecrets,
} from "@xiao-hans/dsh-qwen-connect/errors";

import { ensureFreshAuth } from "./auth.mjs";

export const ROUTE_TABLE = Object.freeze([
  { pattern: /\/chat\/completions$/i, protocol: "openai/chat-completions", maasPath: "/v1/chat/completions" },
  { pattern: /\/messages$/i, protocol: "anthropic/messages", maasPath: "/v1/messages" },
  { pattern: /\/responses$/i, protocol: "openai/responses", maasPath: "/v1/responses" },
  { pattern: /\/contents$/i, protocol: "gemini", maasPath: "/v1/contents" },
]);

export const ANTHROPIC_DEFAULT_VERSION = "2023-06-01";
// Enterprise VPC gateways strictly whitelist anthropic-beta tokens (documented in dsh-qwen-connect).
export const VPC_ALLOWED_ANTHROPIC_BETAS = new Set(["interleaved-thinking-2025-05-14"]);

const SESSION_HEADERS = [
  "x-qwenwork-session",
  "x-opencode-session",
  "x-opencode-session-id",
  "x-deepseek-harness-session-id",
  "x-session-id",
  "x-session-affinity",
  "conversation-id",
];

export function matchRoute(urlString) {
  let pathname = "";
  try {
    pathname = new URL(urlString).pathname;
  } catch {
    return null;
  }
  for (const route of ROUTE_TABLE) {
    if (route.pattern.test(pathname)) return route;
  }
  return null;
}

export function filterAnthropicBeta(rawBeta) {
  if (typeof rawBeta !== "string" || !rawBeta.trim()) return "";
  const kept = rawBeta
    .split(",")
    .map((s) => s.trim())
    .filter((token) => token && VPC_ALLOWED_ANTHROPIC_BETAS.has(token));
  return [...new Set(kept)].join(",");
}

export function errorResponse(status, { type = "api_error", code = "UPSTREAM_ERROR", message, retryAfter } = {}) {
  const safeMessage = redactSecrets(String(message || "Unknown QwenWork error"));
  const headers = { "content-type": "application/json; charset=utf-8" };
  if (retryAfter) headers["retry-after"] = String(retryAfter);
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type, code, message: safeMessage },
    }),
    { status, headers },
  );
}

async function readRawBody(input, init) {
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array || init?.body instanceof ArrayBuffer) {
    return new TextDecoder("utf-8").decode(init.body);
  }
  if (init?.body !== undefined && init?.body !== null) {
    return await new Response(init.body).text();
  }
  if (input instanceof Request) {
    return await input.clone().text();
  }
  return "";
}

function collectIncomingHeaders(input, init) {
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  }
  return headers;
}

function resolveSessionId(headers, parsedBody) {
  for (const key of SESSION_HEADERS) {
    const val = headers.get(key)?.trim();
    if (val) return val.slice(0, 128);
  }
  if (typeof parsedBody?.metadata?.session_id === "string" && parsedBody.metadata.session_id.trim()) {
    return parsedBody.metadata.session_id.trim().slice(0, 128);
  }
  return "default";
}

function isTimeoutError(err) {
  const name = err?.name || "";
  const code = err?.code || "";
  const msg = String(err?.message || "");
  return (
    name === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    /timed?\s*out/i.test(msg)
  );
}

function mapAuthError(err, providerId) {
  const code = err?.code || "AUTH_ERROR";
  const detail = redactSecrets(err?.message || formatErrorChain(err));
  const hint = `请运行 \`magpie plugin login ${providerId}\` 重新登录（或先在千问办公桌面 App 中重新登录）。`;
  return errorResponse(401, {
    type: "authentication_error",
    code,
    message: `${detail} ${hint}`,
  });
}

function mapNetworkError(err, endpoint) {
  let host = endpoint;
  try {
    host = new URL(endpoint).host;
  } catch {
    /* keep raw */
  }
  const timedOut = isTimeoutError(err);
  const detail = redactSecrets(err?.message || formatErrorChain(err));
  return errorResponse(timedOut ? 504 : 502, {
    type: "network_error",
    code: timedOut ? "UPSTREAM_TIMEOUT" : "NETWORK_UNREACHABLE",
    message: `无法连接千问办公网关 (${host})：${detail}。请检查本机网络、代理配置或企业 VPN 连接后重试。`,
  });
}

async function mapUpstreamHttpError(res, providerId, endpoint) {
  let rawText = "";
  try {
    rawText = await readBoundedResponseText(res, { maxBytes: 64 * 1024 });
  } catch {
    rawText = "";
  }
  const safeText = redactSecrets(rawText.trim());
  let upstreamMsg = safeText;
  let upstreamCode = `HTTP_${res.status}`;
  try {
    const parsed = JSON.parse(safeText);
    const inner = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
    upstreamMsg = redactSecrets(
      String(inner?.message ?? parsed?.errorMessage ?? parsed?.message ?? safeText),
    );
    if (inner?.code || inner?.type || parsed?.errorCode) {
      upstreamCode = String(inner?.code ?? inner?.type ?? parsed?.errorCode);
    }
  } catch {
    /* plain text error body */
  }

  let hint = "";
  if (res.status === 401) {
    hint = ` 凭据已失效或被上游拒绝，请运行 \`magpie plugin login ${providerId}\` 重新登录。`;
  } else if (res.status === 403) {
    hint = " 当前账号无权访问该模型或网关，请检查账号订阅或企业租户权限。";
  } else if (res.status === 404) {
    hint = " 上游未找到该模型或协议路径，请刷新模型列表后重试。";
  } else if (res.status === 429) {
    const ra = res.headers.get("retry-after");
    hint = ra ? ` 请求触发上游限流，请在 ${ra} 秒后重试。` : " 请求触发上游限流或额度耗尽，请稍后重试。";
  } else if (res.status >= 500) {
    hint = ` 千问办公上游网关 (${endpoint}) 暂时异常（HTTP ${res.status}），请稍后重试。`;
  }

  const type =
    res.status === 401
      ? "authentication_error"
      : res.status === 403
        ? "permission_error"
        : res.status === 429
          ? "rate_limit_error"
          : res.status >= 500
            ? "upstream_server_error"
            : "invalid_request_error";

  return errorResponse(res.status, {
    type,
    code: upstreamCode,
    message: `QwenWork 上游返回 HTTP ${res.status}${upstreamMsg ? `: ${upstreamMsg.slice(0, 600)}` : ""}。${hint}`,
    retryAfter: res.headers.get("retry-after") || undefined,
  });
}

/**
 * Create a zero-pollution passthrough `fetch` function bound to a site and `getAuth` callback.
 */
export function createPassthroughFetch({
  siteId = SITE_CN,
  providerId,
  getAuth,
  fetchForEndpoint,
  sessionBroker,
  authOptions,
  onUpstreamRequest,
}) {
  const site = siteOf(normalizeSiteId(siteId));
  const resolveFetch =
    typeof fetchForEndpoint === "function"
      ? fetchForEndpoint
      : (endpoint) => relaxTlsForVpc(endpoint);

  let currentAuthForBroker = null;

  const broker =
    sessionBroker ??
    new MaasSessionBroker({
      siteId: site.id,
      getHostToken: async () => {
        if (!currentAuthForBroker) {
          throw new QwenAuthError(ErrorCode.CREDENTIALS_MISSING, "Missing host auth for MaaS session");
        }
        const endpoint = currentAuthForBroker.endpoint || site.gateway;
        const identityScopeKey = deriveIdentityScopeKey(
          { token: currentAuthForBroker.access, user: { uid: currentAuthForBroker.uid } },
          endpoint,
        );
        return {
          token: currentAuthForBroker.access,
          endpoint,
          identityScopeKey,
        };
      },
      buildHeaders: ({ token }) => buildGatewayClientHeaders(site, { token }),
      fetchForEndpoint: resolveFetch,
    });

  return async function passthroughFetch(input, init = {}) {
    const urlString =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input?.url ?? "";

    const route = matchRoute(urlString);
    if (!route) {
      return errorResponse(404, {
        type: "not_found_error",
        code: "UNSUPPORTED_ENDPOINT",
        message: `opencode-qwenwork 仅支持 /chat/completions、/messages、/responses、/contents 推理路径，收到未知路径：${urlString}`,
      });
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : "POST")).toUpperCase();
    if (method !== "POST") {
      return errorResponse(405, {
        type: "invalid_request_error",
        code: "METHOD_NOT_ALLOWED",
        message: `推理端点仅支持 POST 请求（收到 ${method}）。`,
      });
    }

    // Read raw UTF-8 body ONCE — we forward this exact string byte-for-byte without mutating it.
    const rawBody = await readRawBody(input, init);
    let parsedBody;
    try {
      parsedBody = JSON.parse(rawBody);
      if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        throw new Error("Body must be a JSON object");
      }
    } catch {
      return errorResponse(400, {
        type: "invalid_request_error",
        code: "INVALID_JSON",
        message: "请求体不是合法的 JSON 对象，请检查客户端发送的 payload。",
      });
    }

    const incomingHeaders = collectIncomingHeaders(input, init);
    const sessionId = resolveSessionId(incomingHeaders, parsedBody);
    const sessionUuid = normalizeDesktopSessionUuid(sessionId) ?? sessionId;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    let auth;
    try {
      auth = await ensureFreshAuth(getAuth, site.id, { ...authOptions, signal });
    } catch (err) {
      return mapAuthError(err, providerId);
    }

    const attemptRequest = async (currentAuth, rejectedCredentialId) => {
      const endpoint = currentAuth.endpoint || site.gateway;
      currentAuthForBroker = currentAuth;
      // Reuse one 2-hour account-scoped MaaS token across conversations to avoid
      // 1-7s cold `/api/desktop-sessions` backend stalls on every new session, while
      // still sending each conversation's own `x-session-id` for KV-cache affinity.
      const accountSessionUuid = normalizeDesktopSessionUuid(
        `account:${site.id}:${currentAuth.uid || currentAuth.accountId || "default"}@${endpoint}`,
      );

      let maasSession;
      try {
        if (typeof broker.acquire === "function" && !sessionBroker) {
          maasSession = await broker.acquire({
            sessionId: accountSessionUuid,
            rejectedCredentialId,
            signal,
          });
        } else {
          if (rejectedCredentialId) broker.invalidate(accountSessionUuid, rejectedCredentialId);
          const identityScopeKey = deriveIdentityScopeKey(
            { token: currentAuth.access, user: { uid: currentAuth.uid } },
            endpoint,
          );
          maasSession = await broker.mint({
            endpoint,
            hostToken: currentAuth.access,
            sessionId: accountSessionUuid,
            identityScopeKey,
            signal,
          });
        }
      } catch (err) {
        if (err?.code === ErrorCode.CREDENTIALS_MISSING || err?.code === ErrorCode.API_UNAUTHORIZED) {
          return { kind: "auth_error", error: err };
        }
        return { kind: "network_error", error: err, endpoint };
      }

      const extraHeaders = {};
      if (route.protocol === "anthropic/messages") {
        extraHeaders["anthropic-version"] =
          incomingHeaders.get("anthropic-version")?.trim() || ANTHROPIC_DEFAULT_VERSION;
        const filteredBeta = filterAnthropicBeta(incomingHeaders.get("anthropic-beta"));
        if (filteredBeta) extraHeaders["anthropic-beta"] = filteredBeta;
      }

      const accept =
        incomingHeaders.get("accept")?.trim() ||
        (parsedBody.stream === false ? "application/json" : "text/event-stream");

      const upstreamHeaders = buildMaasRequestHeaders({
        token: maasSession.accessToken,
        sessionId: sessionUuid,
        accept,
        extraHeaders,
      });

      const upstreamUrl = `${maasSession.baseUrl.replace(/\/+$/, "")}${route.maasPath}`;
      const fetchImpl = resolveFetch(upstreamUrl);

      if (typeof onUpstreamRequest === "function") {
        onUpstreamRequest({
          url: upstreamUrl,
          protocol: route.protocol,
          headers: { ...upstreamHeaders },
          rawBody,
        });
      }

      try {
        const res = await fetchImpl(upstreamUrl, {
          method: "POST",
          headers: upstreamHeaders,
          body: rawBody,
          signal,
        });
        return { kind: "response", res, endpoint: maasSession.baseUrl, credentialId: maasSession.credentialId };
      } catch (err) {
        return { kind: "network_error", error: err, endpoint: maasSession.baseUrl };
      }
    };

    let outcome = await attemptRequest(auth, undefined);

    // On 401 from MaaS or mint, try refreshing host token + re-minting MaaS session ONCE.
    if (
      (outcome.kind === "response" && outcome.res.status === 401) ||
      outcome.kind === "auth_error"
    ) {
      if (outcome.kind === "response") {
        try {
          await outcome.res.body?.cancel();
        } catch {
          /* ignore */
        }
      }
      let refreshedAuth = auth;
      try {
        refreshedAuth = await ensureFreshAuth(getAuth, site.id, {
          ...authOptions,
          forceRefresh: true,
          signal,
        });
      } catch (refreshErr) {
        // If host refresh failed and we only had a MaaS session expiry (not host 401), still try one fresh mint
        if (outcome.kind === "auth_error") {
          return mapAuthError(refreshErr, providerId);
        }
      }
      outcome = await attemptRequest(refreshedAuth, outcome.credentialId || "__force_remint__");
    }

    if (outcome.kind === "auth_error") {
      return mapAuthError(outcome.error, providerId);
    }
    if (outcome.kind === "network_error") {
      return mapNetworkError(outcome.error, outcome.endpoint);
    }

    if (!outcome.res.ok) {
      return mapUpstreamHttpError(outcome.res, providerId, outcome.endpoint);
    }

    // Stream / JSON response returned verbatim without touching model output.
    return outcome.res;
  };
}
