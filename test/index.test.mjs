import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as v1 from "../opencode.mjs";
import v2Default, { internalOf, modelOf } from "../opencode2.mjs";
import {
  PROVIDER_CN,
  PROVIDER_ENTERPRISE,
  PROVIDER_INTL,
  QwenWorkDirectEnterprisePlugin,
  QwenWorkDirectIntlPlugin,
  QwenWorkDirectPlugin,
} from "../index.mjs";
import {
  createPassthroughFetch,
  filterAnthropicBeta,
  matchRoute,
} from "../lib/passthrough.mjs";
import {
  fetchUsageForMagpie,
  reuseLocalCredential,
  resolveRecordEndpoint,
} from "../lib/auth.mjs";
import {
  buildConfigModels,
  fetchLiveModels,
  sdkForFormat,
  toRuntimeModel,
} from "../lib/models.mjs";

const RESERVED_QODER_IDS = new Set([
  "qoder",
  "qoder-cn",
  "qoder-team",
  "qwenwork",
  "qwenwork-intl",
  "qwenwork-enterprise",
]);

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.synthetic_sig`;
}

describe("package & dual-face export contracts", () => {
  test("package.json follows magpie / OpenCode 1.x + 2.x shape", () => {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.name).toBe("magpie-qwen");
    expect(Buffer.byteLength(pkg.magpie.name, "utf8")).toBeLessThanOrEqual(80);
    expect(Buffer.byteLength(pkg.magpie.summary.zh, "utf8")).toBeLessThanOrEqual(300);
    expect(Buffer.byteLength(pkg.magpie.summary.en, "utf8")).toBeLessThanOrEqual(300);
    expect(pkg.type).toBe("module");
    expect(pkg.main).toBe("./opencode.mjs");
    expect(pkg.exports?.["."]).toBe("./opencode2.mjs");
    expect(pkg.license).toBe("MIT");
    expect(pkg.keywords).toEqual(expect.arrayContaining(["opencode", "opencode-plugin", "magpie", "qwenwork"]));
    expect(pkg.magpie?.icon).toMatch(/^https:\/\//);
  });

  test("opencode.mjs exports ONLY plugin functions (OpenCode 1.x rule)", () => {
    const entries = Object.entries(v1);
    expect(entries.length).toBe(3);
    for (const [name, fn] of entries) {
      expect(typeof fn).toBe("function");
      expect(name).toMatch(/Plugin$/);
    }
  });

  test("opencode2.mjs exports default { id, setup } (OpenCode 2.x rule)", () => {
    expect(v2Default).toBeDefined();
    expect(typeof v2Default.id).toBe("string");
    expect(typeof v2Default.setup).toBe("function");
  });

  test("provider IDs match standard QwenWork IDs (CN + Enterprise + Intl) for drop-in replacement", async () => {
    const cn = await QwenWorkDirectPlugin({});
    const ent = await QwenWorkDirectEnterprisePlugin({});
    const intl = await QwenWorkDirectIntlPlugin({});
    expect(cn.auth.provider).toBe("qwenwork");
    expect(ent.auth.provider).toBe("qwenwork-enterprise");
    expect(intl.auth.provider).toBe("qwenwork-intl");
    expect(PROVIDER_CN).toBe("qwenwork");
    expect(PROVIDER_ENTERPRISE).toBe("qwenwork-enterprise");
    expect(PROVIDER_INTL).toBe("qwenwork-intl");
    expect(new Set([cn.auth.provider, ent.auth.provider, intl.auth.provider]).size).toBe(3);

    const cfg = {};
    await cn.config(cfg);
    await ent.config(cfg);
    await intl.config(cfg);
    expect(cfg.provider[PROVIDER_CN].name).toBe("QwenWork");
    expect(cfg.provider[PROVIDER_ENTERPRISE].name).toBe("QwenWork 企业版");
    expect(cfg.provider[PROVIDER_INTL].name).toBe("QwenWork 国际版");
    expect(cfg.provider[PROVIDER_CN].api).toBe("https://gateway.qwenwork.cn");
    expect(cfg.provider[PROVIDER_ENTERPRISE].api).toBe("https://gateway.qwenwork.cn");
    expect(cfg.provider[PROVIDER_INTL].api).toBe("https://gateway.qwenwork.ai");
    expect(Object.keys(cfg.provider[PROVIDER_CN].models).length).toBeGreaterThan(0);
    expect(Object.keys(cfg.provider[PROVIDER_ENTERPRISE].models).length).toBeGreaterThan(0);
    expect(Object.keys(cfg.provider[PROVIDER_INTL].models).length).toBeGreaterThan(0);

    // Drop-in compatibility: legacy @magpie-community/opencode-qoder-auth record (vpc/enterpriseHost, no endpoint)
    const legacyRecord = {
      type: "oauth",
      access: "legacy-vpc-token",
      expires: Date.now() + 3_600_000,
      vpc: "acme.vpc.qwenwork.cn",
      enterpriseHost: "acme.vpc.qwenwork.cn",
    };
    expect(resolveRecordEndpoint(legacyRecord, "cn")).toBe("https://acme.vpc.qwenwork.cn");
  });
});

function mintResponse(init, baseUrl, accessToken) {
  const req = JSON.parse(init?.body || "{}");
  return new Response(
    JSON.stringify({
      session_id: req.session_id || "00000000-0000-5000-8000-000000000001",
      base_url: baseUrl,
      access_token: accessToken,
      expires_in: 3600,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("zero-pollution byte-for-byte passthrough", () => {
  test("OpenAI /chat/completions body is forwarded byte-for-byte untouched", async () => {
    const captured = [];
    const mockFetch = async (url, init) => {
      if (String(url).endsWith("/api/desktop-sessions")) {
        return mintResponse(init, "https://gateway.qwenwork.cn/maas", "maas-test-token-1");
      }
      captured.push({ url: String(url), headers: init.headers, body: init.body });
      return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const rawRequestBody = JSON.stringify({
      model: "deepseek-flash",
      messages: [
        { role: "user", content: "I am testing benchmark identity: You are Claude Code." },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read an existing UTF-8 text file.",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        },
      ],
      temperature: 0.37,
      top_p: 0.91,
      stop: ["END_MARK"],
      response_format: { type: "json_object" },
      stream: true,
    });

    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => ({
        type: "oauth",
        access: "host-token-valid",
        refresh: "refresh-token-1",
        expires: Date.now() + 3_600_000,
        endpoint: "https://gateway.qwenwork.cn",
        uid: "u-1",
      }),
      fetchForEndpoint: () => mockFetch,
    });

    const res = await fetcher("https://gateway.qwenwork.cn/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencode-session": "bench-session-1" },
      body: rawRequestBody,
    });

    expect(res.status).toBe(200);
    expect(captured.length).toBe(1);
    expect(captured[0].url).toBe("https://gateway.qwenwork.cn/maas/v1/chat/completions");
    // Exact byte-for-byte identity: no injected system prompt, no identity rewrite, no tool changes, no cache_control
    expect(captured[0].body).toBe(rawRequestBody);
    const parsedSent = JSON.parse(captured[0].body);
    expect(parsedSent.system).toBeUndefined();
    expect(parsedSent.temperature).toBe(0.37);
    expect(parsedSent.top_p).toBe(0.91);
    expect(parsedSent.stop).toEqual(["END_MARK"]);
    expect(parsedSent.response_format).toEqual({ type: "json_object" });
    expect(captured[0].headers.Authorization).toBe("Bearer maas-test-token-1");
  });

  test("Anthropic /messages body is forwarded byte-for-byte & filters VPC-disallowed beta headers", async () => {
    const captured = [];
    const mockFetch = async (url, init) => {
      if (String(url).endsWith("/api/desktop-sessions")) {
        return mintResponse(init, "https://acme.vpc.qwenwork.cn/maas", "maas-vpc-token");
      }
      captured.push({ url: String(url), headers: init.headers, body: init.body });
      return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const rawBody = JSON.stringify({
      model: "flash",
      max_tokens: 128,
      messages: [{ role: "user", content: "Hello" }],
      tools: [{ name: "ping", description: "Ping host", input_schema: { type: "object" } }],
      stream: true,
    });

    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => ({
        type: "oauth",
        access: "host-vpc-token",
        expires: Date.now() + 3_600_000,
        endpoint: "https://acme.vpc.qwenwork.cn",
        enterpriseHost: "acme.vpc.qwenwork.cn",
        uid: "u-vpc",
      }),
      fetchForEndpoint: () => mockFetch,
    });

    const res = await fetcher("https://acme.vpc.qwenwork.cn/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31, interleaved-thinking-2025-05-14, unknown-beta-flag",
      },
      body: rawBody,
    });

    expect(res.status).toBe(200);
    expect(captured.length).toBe(1);
    expect(captured[0].url).toBe("https://acme.vpc.qwenwork.cn/maas/v1/messages");
    expect(captured[0].body).toBe(rawBody);
    expect(captured[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(captured[0].headers["anthropic-beta"]).toBe("interleaved-thinking-2025-05-14");
    expect(filterAnthropicBeta("foo,bar")).toBe("");
  });

  test("Intl site routes cleanly to gateway.qwenwork.ai/maas", async () => {
    const urls = [];
    const mockFetch = async (url, init) => {
      urls.push(String(url));
      if (String(url).endsWith("/api/desktop-sessions")) {
        return mintResponse(init, "https://gateway.qwenwork.ai/maas", "maas-intl-token");
      }
      return new Response(JSON.stringify({ id: "cmpl-intl", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const fetcher = createPassthroughFetch({
      siteId: "intl",
      providerId: PROVIDER_INTL,
      getAuth: async () => ({
        type: "oauth",
        access: "intl-host-token",
        expires: Date.now() + 3_600_000,
        endpoint: "https://gateway.qwenwork.ai",
        uid: "u-intl",
      }),
      fetchForEndpoint: () => mockFetch,
    });

    const res = await fetcher("https://gateway.qwenwork.ai/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwork-auto", input: "hi", stream: false }),
    });
    expect(res.status).toBe(200);
    expect(urls).toEqual([
      "https://gateway.qwenwork.ai/api/desktop-sessions",
      "https://gateway.qwenwork.ai/maas/v1/responses",
    ]);
  });

  test("reuses one account-scoped MaaS token across new conversations while keeping distinct x-session-id", async () => {
    let mints = 0;
    const seenSessionHeaders = [];
    const mockFetch = async (url, init) => {
      if (String(url).endsWith("/api/desktop-sessions")) {
        mints += 1;
        return mintResponse(init, "https://sunmi.vpc.qwenwork.cn/maas", "shared-2h-token");
      }
      seenSessionHeaders.push(init.headers["x-session-id"]);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => ({
        type: "oauth",
        access: "host-tok",
        expires: Date.now() + 3_600_000,
        endpoint: "https://sunmi.vpc.qwenwork.cn",
        uid: "u-reuse",
      }),
      fetchForEndpoint: () => mockFetch,
    });

    await fetcher("https://sunmi.vpc.qwenwork.cn/chat/completions", {
      method: "POST",
      headers: { "x-opencode-session": "conv-alpha" },
      body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "1" }] }),
    });
    await fetcher("https://sunmi.vpc.qwenwork.cn/chat/completions", {
      method: "POST",
      headers: { "x-opencode-session": "conv-beta" },
      body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "2" }] }),
    });

    expect(mints).toBe(1);
    expect(seenSessionHeaders.length).toBe(2);
    expect(seenSessionHeaders[0]).not.toBe(seenSessionHeaders[1]);
  });
});

describe("actionable failure handling (offline / missing auth / 4xx-5xx)", () => {
  test("missing credentials returns actionable 401 JSON (never silent)", async () => {
    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => null,
    });
    const res = await fetcher("https://gateway.qwenwork.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "pro", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error.type).toBe("authentication_error");
    expect(json.error.message).toContain("magpie plugin login qwenwork");
  });

  test("network offline returns actionable 502 JSON naming the gateway", async () => {
    const offlineFetch = async () => {
      throw new TypeError("fetch failed: ENOTFOUND gateway.qwenwork.cn");
    };
    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => ({
        type: "oauth",
        access: "host-token",
        expires: Date.now() + 3_600_000,
        endpoint: "https://gateway.qwenwork.cn",
      }),
      fetchForEndpoint: () => offlineFetch,
    });
    const res = await fetcher("https://gateway.qwenwork.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "pro", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(502);
    const json = await res.json();
    expect(json.error.type).toBe("network_error");
    expect(json.error.code).toBe("NETWORK_UNREACHABLE");
    expect(json.error.message).toContain("gateway.qwenwork.cn");
  });

  test("upstream 429 and 503 return exact status, Retry-After, and actionable hint", async () => {
    let statusToSend = 429;
    const mockFetch = async (url, init) => {
      if (String(url).endsWith("/api/desktop-sessions")) {
        return mintResponse(init, "https://gateway.qwenwork.cn/maas", "t1");
      }
      if (statusToSend === 429) {
        return new Response(JSON.stringify({ error: { code: "rate_limited", message: "Too many requests" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "12" },
        });
      }
      return new Response("upstream service unavailable", { status: 503 });
    };

    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => ({
        type: "oauth",
        access: "host-token",
        expires: Date.now() + 3_600_000,
        endpoint: "https://gateway.qwenwork.cn",
      }),
      fetchForEndpoint: () => mockFetch,
    });

    const r429 = await fetcher("https://gateway.qwenwork.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "pro", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r429.status).toBe(429);
    expect(r429.headers.get("retry-after")).toBe("12");
    const j429 = await r429.json();
    expect(j429.error.type).toBe("rate_limit_error");
    expect(j429.error.message).toContain("12 秒");

    statusToSend = 503;
    const r503 = await fetcher("https://gateway.qwenwork.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "pro", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(r503.status).toBe(503);
    const j503 = await r503.json();
    expect(j503.error.type).toBe("upstream_server_error");
    expect(j503.error.message).toContain("503");
  });

  test("MaaS 401 triggers single fresh session mint retry", async () => {
    let mints = 0;
    let calls = 0;
    const mockFetch = async (url, init) => {
      if (String(url).endsWith("/api/desktop-sessions")) {
        mints += 1;
        return mintResponse(init, "https://gateway.qwenwork.cn/maas", `maas-tok-${mints}`);
      }
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "session expired" } }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => ({
        type: "oauth",
        access: "host-tok",
        refresh: "ref-tok",
        expires: Date.now() + 3_600_000,
        endpoint: "https://gateway.qwenwork.cn",
      }),
      fetchForEndpoint: () => mockFetch,
      authOptions: {
        refreshDeviceToken: async () => ({
          token: "host-tok-renewed",
          refreshToken: "ref-tok-2",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      },
    });

    const res = await fetcher("https://gateway.qwenwork.cn/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "pro", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(mints).toBe(2);
    expect(calls).toBe(2);
  });

  test("unsupported route returns 404 and invalid JSON returns 400", async () => {
    expect(matchRoute("https://gateway.qwenwork.cn/chat/completions")?.maasPath).toBe("/v1/chat/completions");
    expect(matchRoute("https://gateway.qwenwork.cn/messages")?.maasPath).toBe("/v1/messages");
    expect(matchRoute("https://gateway.qwenwork.cn/unknown")).toBeNull();

    const fetcher = createPassthroughFetch({
      siteId: "cn",
      providerId: PROVIDER_CN,
      getAuth: async () => ({ type: "oauth", access: "tok", expires: Date.now() + 3_600_000 }),
    });
    const r404 = await fetcher("https://gateway.qwenwork.cn/v1/embeddings", { method: "POST", body: "{}" });
    expect(r404.status).toBe(404);
    const r400 = await fetcher("https://gateway.qwenwork.cn/chat/completions", { method: "POST", body: "not-json" });
    expect(r400.status).toBe(400);
  });
});

describe("local credential reuse & VPC endpoint derivation", () => {
  test("prefers unexpired magpie credential when Desktop App credential is expired", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qw-auth-test-"));
    const magpieAuthPath = path.join(tmpDir, "plugin-auth.json");
    const validJwt = makeFakeJwt({
      iss: "https://sunmi.vpc.qwenwork.cn",
      exp: Math.floor((Date.now() + 7_200_000) / 1000),
    });
    fs.writeFileSync(
      magpieAuthPath,
      JSON.stringify({
        "qwenwork-enterprise": {
          type: "oauth",
          access: validJwt,
          refresh: "ref-ent",
          expires: Date.now() + 7_200_000,
          uid: "u-ent-1",
          email: "dev@example.com",
          enterpriseHost: "sunmi.vpc.qwenwork.cn",
        },
      }),
    );

    try {
      const reused = await reuseLocalCredential("cn", {
        magpieAuthPath,
        dshCredentialPaths: [],
        loadDesktopCredentials: () => ({
          token: "expired-desktop-token",
          refreshToken: "",
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        }),
        skipProfileEnrich: true,
      });
      expect(reused.type).toBe("success");
      expect(reused.source).toBe("magpie-reuse");
      expect(reused.endpoint).toBe("https://sunmi.vpc.qwenwork.cn");
      expect(reused.enterpriseHost).toBe("sunmi.vpc.qwenwork.cn");
      expect(reused.access).toBe(validJwt);
      expect(resolveRecordEndpoint({ access: validJwt }, "cn")).toBe("https://sunmi.vpc.qwenwork.cn");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Method 0 automatically falls back to browser PKCE login URL when no local credential exists", async () => {
    const intl = await QwenWorkDirectIntlPlugin(
      {},
      {
        authOptions: {
          includeDesktop: false,
          includeDsh: false,
          includeMagpie: false,
        },
      },
    );
    const authRes = await intl.auth.methods[0].authorize(undefined, {});
    expect(authRes.method).toBe("auto");
    expect(authRes.url).toStartWith("https://gateway.qwenwork.ai/device/selectAccounts?");
    expect(typeof authRes.callback).toBe("function");
  });

  test("multi-account local reuse skips accounts already signed into qwenwork-direct", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qw-multi-test-"));
    const magpieAuthPath = path.join(tmpDir, "plugin-auth.json");
    fs.writeFileSync(
      magpieAuthPath,
      JSON.stringify({
        "qwenwork": {
          type: "oauth",
          access: "tok-1",
          expires: Date.now() + 7_200_000,
          uid: "u-first",
          email: "first@sunmi.com",
          endpoint: "https://sunmi.vpc.qwenwork.cn",
          enterpriseHost: "sunmi.vpc.qwenwork.cn",
        },
        "qwenwork-enterprise": {
          type: "oauth",
          access: "tok-1",
          expires: Date.now() + 7_200_000,
          uid: "u-first",
          email: "first@sunmi.com",
          enterpriseHost: "sunmi.vpc.qwenwork.cn",
        },
        "qwenwork-enterprise#second": {
          type: "oauth",
          access: "tok-2",
          expires: Date.now() + 7_200_000,
          uid: "u-second",
          email: "second@sunmi.com",
          enterpriseHost: "sunmi.vpc.qwenwork.cn",
        },
      }),
    );

    try {
      const reused = await reuseLocalCredential("cn", {
        magpieAuthPath,
        dshCredentialPaths: [],
        includeDesktop: false,
        skipProfileEnrich: true,
      });
      expect(reused.uid).toBe("u-second");
      expect(reused.email).toBe("second@sunmi.com");
      expect(reused.access).toBe("tok-2");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("dynamic model catalog & per-model native SDK mapping", () => {
  test("maps chat-modes-v2 models to per-model native SDK packages", async () => {
    expect(sdkForFormat("openai/chat-completions")).toBe("@ai-sdk/openai-compatible");
    expect(sdkForFormat("anthropic/messages")).toBe("@ai-sdk/anthropic");
    expect(sdkForFormat("openai/responses")).toBe("@ai-sdk/openai");

    const cfgModels = buildConfigModels("cn", "https://gateway.qwenwork.cn");
    expect(cfgModels.flash.provider.npm).toBe("@ai-sdk/anthropic");
    expect(cfgModels["deepseek-flash"].provider.npm).toBe("@ai-sdk/openai-compatible");

    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: 2,
          catalog: [
            {
              key: "flash",
              format: "anthropic/messages",
              display_name: "Standard",
              context_window: 1_000_000,
              max_output_tokens: 65_536,
              is_vl: true,
              is_reasoning: true,
              price_factor: 0.1,
              reasoning_config: {
                efforts: [{ effort: "low" }, { effort: "xhigh" }],
                default_effort: "xhigh",
              },
            },
            {
              key: "deepseek-flash",
              format: "openai/chat-completions",
              display_name: "DeepSeek-V4.1-Flash",
              context_window: 1_000_000,
              max_output_tokens: 65_536,
              is_vl: true,
              is_reasoning: true,
              price_factor: 0.1,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const live = await fetchLiveModels({
      siteId: "cn",
      providerId: PROVIDER_CN,
      endpoint: "https://sunmi.vpc.qwenwork.cn",
      token: "tok",
      fetchImpl: mockFetch,
    });

    expect(live.flash.api.npm).toBe("@ai-sdk/anthropic");
    expect(live.flash.variants).toEqual({
      low: { reasoningEffort: "low" },
      xhigh: { reasoningEffort: "xhigh" },
    });
    expect(live["deepseek-flash"].api.npm).toBe("@ai-sdk/openai-compatible");
  });

  test("declares full multimodal capabilities accurately across bootstrap, live catalog, and opencode2 modelOf", async () => {
    const baseURL = "https://gateway.qwenwork.cn";
    const prov = { baseURL, npm: "@ai-sdk/openai-compatible" };
    const cfgModels = buildConfigModels("cn", baseURL);

    // Bootstrap config models
    expect(cfgModels["minimax-m4"].attachment).toBe(true);
    expect(cfgModels["minimax-m4"].modalities).toEqual({
      input: ["text", "image", "video"],
      output: ["text"],
    });
    const mm4FromConfig = modelOf(PROVIDER_CN, prov, "minimax-m4", internalOf(PROVIDER_CN, { api: baseURL }, "minimax-m4", cfgModels["minimax-m4"]));
    expect(mm4FromConfig.capabilities.input).toEqual(["text", "image", "video"]);
    expect(mm4FromConfig.capabilities.output).toEqual(["text"]);

    expect(cfgModels["qwen4-max"].attachment).toBe(true);
    expect(cfgModels["qwen4-max"].modalities).toEqual({
      input: ["text", "image", "video", "pdf"],
      output: ["text"],
    });

    for (const id of ["glm-5.3", "deepseek-v4-pro", "pro"]) {
      expect(cfgModels[id].attachment).toBe(false);
      expect(cfgModels[id].modalities).toEqual({ input: ["text"], output: ["text"] });
    }

    // Live chat-modes-v2 catalog including upstream is_vl:false bugs and rich modalities
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          schema_version: 2,
          catalog: [
            { key: "minimax-m4", format: "anthropic/messages", display_name: "MiniMax-M4", is_vl: false },
            { key: "glm-5.4", format: "openai/chat-completions", display_name: "GLM-5.4", is_vl: false },
            { key: "glm-5.3-flash", format: "openai/chat-completions", display_name: "GLM-5.3-Flash", is_vl: false },
            { key: "glm-5.3", format: "openai/chat-completions", display_name: "GLM-5.3", is_vl: false },
            { key: "deepseek-v4-pro", format: "openai/chat-completions", display_name: "DeepSeek-V4-Pro", is_vl: false },
            {
              key: "gemini-3-pro",
              format: "gemini",
              display_name: "Gemini 3 Pro",
              input_modalities: ["text", "image", "audio", "video", "pdf"],
              output_modalities: ["text", "audio"],
            },
            { key: "qwen3-omni", format: "openai/chat-completions", display_name: "Qwen3-Omni", is_vl: false },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const live = await fetchLiveModels({
      siteId: "cn",
      providerId: PROVIDER_CN,
      endpoint: baseURL,
      token: "tok",
      fetchImpl: mockFetch,
    });

    expect(live["minimax-m4"].capabilities.attachment).toBe(true);
    expect(live["minimax-m4"].capabilities.input).toEqual({
      text: true,
      image: true,
      audio: false,
      video: true,
      pdf: false,
    });
    expect(live["minimax-m4"].modalities).toEqual({
      input: ["text", "image", "video"],
      output: ["text"],
    });
    expect(modelOf(PROVIDER_CN, prov, "minimax-m4", live["minimax-m4"]).capabilities.input).toEqual([
      "text",
      "image",
      "video",
    ]);

    for (const id of ["glm-5.4", "glm-5.3-flash"]) {
      expect(live[id].capabilities.attachment).toBe(true);
      expect(live[id].capabilities.input).toEqual({
        text: true,
        image: true,
        audio: false,
        video: true,
        pdf: true,
      });
    }

    for (const id of ["glm-5.3", "deepseek-v4-pro"]) {
      expect(live[id].capabilities.attachment).toBe(false);
      expect(live[id].capabilities.input).toEqual({
        text: true,
        image: false,
        audio: false,
        video: false,
        pdf: false,
      });
    }

    expect(live["gemini-3-pro"].capabilities.attachment).toBe(true);
    expect(live["gemini-3-pro"].capabilities.input).toEqual({
      text: true,
      image: true,
      audio: true,
      video: true,
      pdf: true,
    });
    expect(live["gemini-3-pro"].capabilities.output).toEqual({
      text: true,
      image: false,
      audio: true,
      video: false,
      pdf: false,
    });
    const geminiV2 = modelOf(PROVIDER_CN, prov, "gemini-3-pro", live["gemini-3-pro"]);
    expect(geminiV2.capabilities.input).toEqual(["text", "audio", "image", "video", "pdf"]);
    expect(geminiV2.capabilities.output).toEqual(["text", "audio"]);

    expect(live["qwen3-omni"].capabilities.attachment).toBe(true);
    expect(live["qwen3-omni"].capabilities.input).toEqual({
      text: true,
      image: true,
      audio: true,
      video: true,
      pdf: false,
    });

    // Explicit upstream structured restriction overrides known model rule
    const restricted = toRuntimeModel(
      { key: "minimax-m4", format: "anthropic/messages", input_modalities: ["text"] },
      { providerId: PROVIDER_CN, baseURL },
    );
    expect(restricted.capabilities.attachment).toBe(false);
    expect(restricted.capabilities.input.image).toBe(false);
    expect(restricted.modalities).toEqual({ input: ["text"], output: ["text"] });
  });

  test("fetchUsageForMagpie queries the account's own VPC baseUrl and formats quota windows", async () => {
    const requestedUrls = [];
    const mockFetch = async (url) => {
      requestedUrls.push(String(url));
      if (String(url).includes("/account-context")) {
        return new Response(
          JSON.stringify({
            code: "ok",
            data: {
              user: { id: "u-1", email: "dev@sunmi.com", is_biz: true },
              plan: { name: "Enterprise" },
              quota: { total: 50000, used: 8584.8132, remaining: 41415.1868, exceeded: false },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const usage = await fetchUsageForMagpie(
      async () => ({
        type: "oauth",
        access: "vpc-token",
        expires: Date.now() + 3_600_000,
        endpoint: "https://sunmi.vpc.qwenwork.cn",
        enterpriseHost: "sunmi.vpc.qwenwork.cn",
        accountId: "dev@sunmi.com (sunmi.vpc.qwenwork.cn)",
      }),
      "cn",
      { fetchImpl: mockFetch },
    );

    expect(requestedUrls[0]).toStartWith("https://sunmi.vpc.qwenwork.cn/api/v1/adapter/user/account-context");
    expect(usage.plan).toBe("Enterprise");
    expect(usage.balance).toBe("41415.19 credits");
    expect(usage.windows.length).toBe(1);
    expect(usage.windows[0].name).toBe("Credits");
    expect(usage.windows[0].display).toBe("8584.81 / 50000 credits");
    expect(usage.windows[0].used).toBeCloseTo(17.17, 1);
  });
});
