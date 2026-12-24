/**
 * Multi-channel authentication for magpie-qwen (CN public + Enterprise VPC + Intl).
 *
 * Reuses @xiao-hans/dsh-qwen-connect's credential, device-auth, endpoint, and REST modules:
 *   1. Zero-config local reuse (Desktop App DPAPI/JSON -> DSH managed file -> magpie plugin-auth.json)
 *   2. Cross-platform Browser OAuth2 PKCE Device Flow (public cloud & Enterprise VPC domain)
 *   3. Automatic token refresh + usage/wallet overview
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SITE_CN,
  SITE_INTL,
  normalizeGatewayOrigin,
  normalizeSiteId,
  siteOf,
} from "@xiao-hans/dsh-qwen-connect/sites";
import { buildGatewayClientHeaders } from "@xiao-hans/dsh-qwen-connect/site-headers";
import { loadCredentials, isTokenExpired } from "@xiao-hans/dsh-qwen-connect/credentials";
import {
  decodeJwtPayload,
  resolveSiteCredentialPath,
} from "@xiao-hans/dsh-qwen-connect/credential-store";
import {
  createDeviceLoginSession,
  refreshManagedDeviceToken,
  resolveTokenExpiries,
} from "@xiao-hans/dsh-qwen-connect/device-auth";
import {
  relaxTlsForVpc,
  resolveGatewayEndpoint,
} from "@xiao-hans/dsh-qwen-connect/endpoint";
import { fetchAccountOverview } from "@xiao-hans/dsh-qwen-connect/rest";
import {
  ErrorCode,
  QwenAuthError,
  formatErrorChain,
  redactSecrets,
} from "@xiao-hans/dsh-qwen-connect/errors";

export const REFRESH_LEAD_MS = 10 * 60 * 1000;
export const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function jwtExpiryMs(token) {
  if (typeof token !== "string" || !token) return null;
  try {
    const payload = decodeJwtPayload(token);
    const exp = Number(payload?.exp);
    if (Number.isFinite(exp) && exp > 0) {
      return exp < 1e12 ? exp * 1000 : exp;
    }
  } catch {
    /* not a JWT */
  }
  return null;
}

export function resolveExpiryMs(record, now = Date.now()) {
  const explicit = Number(record?.expires ?? record?.expiresAtMs);
  if (Number.isFinite(explicit) && explicit > 0) {
    return explicit < 1e12 ? explicit * 1000 : explicit;
  }
  if (typeof record?.expiresAt === "string" && record.expiresAt.trim()) {
    const parsed = Date.parse(record.expiresAt.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const fromJwt = jwtExpiryMs(record?.access ?? record?.token);
  if (fromJwt) return fromJwt;
  return now + DEFAULT_TOKEN_TTL_MS;
}

export function resolveRecordEndpoint(record, siteId = SITE_CN) {
  const site = siteOf(normalizeSiteId(siteId));
  const explicit = record?.endpoint || record?.gatewayOrigin || record?.enterpriseHost || record?.vpc;
  if (typeof explicit === "string" && explicit.trim()) {
    try {
      const normalized = normalizeGatewayOrigin(explicit.trim());
      if (normalized) return normalized;
    } catch {
      /* fall through to JWT derivation */
    }
  }
  const token = record?.access ?? record?.token;
  if (typeof token === "string" && token) {
    try {
      const resolved = resolveGatewayEndpoint({ token }, site.id);
      if (typeof resolved === "string" && resolved) return resolved;
      if (typeof resolved?.endpoint === "string" && resolved.endpoint) return resolved.endpoint;
    } catch {
      /* fall through */
    }
  }
  return site.gateway;
}

export function extractEnterpriseHost(endpoint, siteId = SITE_CN) {
  const site = siteOf(normalizeSiteId(siteId));
  if (!endpoint) return "";
  try {
    const u = new URL(endpoint);
    const def = new URL(site.gateway);
    return u.origin === def.origin ? "" : u.host;
  } catch {
    return "";
  }
}

export function defaultMagpieAuthPath(env = process.env, home = os.homedir()) {
  const explicit = env.MAGPIE_PLUGIN_AUTH_FILE?.trim();
  if (explicit) return explicit;
  const configDir = env.MAGPIE_CONFIG_DIR?.trim() || path.join(home, ".config", "magpie");
  return path.join(configDir, "plugin-auth.json");
}

function candidateDshCredentialPaths(siteId, env = process.env, home = os.homedir()) {
  const site = siteOf(normalizeSiteId(siteId));
  const paths = new Set();
  const envPath = env[site.envCredentialFile]?.trim();
  if (envPath) paths.add(envPath);
  try {
    const resolved = resolveSiteCredentialPath(site.id, undefined, env);
    if (resolved) paths.add(resolved);
  } catch {
    /* ignore */
  }
  paths.add(path.join(home, ".dsh", ".dsh-qwen-connect", site.credentialFile));
  paths.add(path.join(home, ".dsh", "profiles", "desktop", ".dsh-qwen-connect", site.credentialFile));
  return [...paths];
}

function collectLocalCandidates(siteId, opts = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const now = typeof opts.now === "function" ? opts.now() : Date.now();
  const candidates = [];
  const diagnostics = [];

  // 1. Desktop App credentials (Windows DPAPI or plaintext JSON via dsh-qwen-connect/credentials)
  if (site.id === SITE_CN && opts.includeDesktop !== false) {
    try {
      const loader = opts.loadDesktopCredentials ?? loadCredentials;
      const desktop = loader({ env });
      if (desktop && typeof desktop.token === "string" && desktop.token.trim()) {
        const endpoint = resolveRecordEndpoint(desktop, site.id);
        const expires = resolveExpiryMs(desktop, now);
        candidates.push({
          source: "desktop",
          label: "QwenWork Desktop App",
          access: desktop.token.trim(),
          refresh: typeof desktop.refreshToken === "string" ? desktop.refreshToken.trim() : "",
          expires,
          endpoint,
          enterpriseHost: extractEnterpriseHost(endpoint, site.id),
          uid: String(desktop.user?.uid ?? desktop.user?.id ?? ""),
          name: String(desktop.user?.name ?? ""),
          email: String(desktop.user?.email ?? ""),
          machineId: String(desktop.loginDeviceId ?? ""),
          identity: desktop.user?.identity ?? "",
          teamId: desktop.user?.teamId ?? "",
          expired: isTokenExpired(desktop, 60_000, now) || expires <= now + 60_000,
        });
      }
    } catch (err) {
      diagnostics.push(`Desktop App: ${redactSecrets(err?.message ?? String(err))}`);
    }
  }

  // 2. DSH managed credential files (cross-platform JSON)
  if (opts.includeDsh !== false) {
    const dshPaths = opts.dshCredentialPaths ?? candidateDshCredentialPaths(site.id, env, home);
    for (const filePath of dshPaths) {
      const raw = readJsonSafe(filePath);
      const token = typeof raw?.token === "string" ? raw.token.trim() : "";
      if (!token) continue;
      const endpoint = resolveRecordEndpoint(raw, site.id);
      const expires = resolveExpiryMs(raw, now);
      candidates.push({
        source: "dsh",
        sourcePath: filePath,
        label: `DSH (${path.basename(filePath)})`,
        access: token,
        refresh: typeof raw.refreshToken === "string" ? raw.refreshToken.trim() : "",
        expires,
        endpoint,
        enterpriseHost: extractEnterpriseHost(endpoint, site.id),
        uid: String(raw.user?.uid ?? raw.user?.id ?? raw.uid ?? ""),
        name: String(raw.user?.name ?? raw.name ?? ""),
        email: String(raw.user?.email ?? raw.email ?? ""),
        machineId: String(raw.loginDeviceId ?? raw.machineId ?? ""),
        identity: String(raw.user?.identity ?? raw.identity ?? ""),
        teamId: String(raw.user?.teamId ?? raw.teamId ?? ""),
        expired: expires <= now + 60_000,
      });
    }
  }

  // 3. Existing magpie plugin-auth.json (read-only reuse, never modifies original entries)
  if (opts.includeMagpie !== false) {
    const authFile = opts.magpieAuthPath ?? defaultMagpieAuthPath(env, home);
    const data = readJsonSafe(authFile);
    if (data) {
      const prefixes = site.id === SITE_INTL
        ? ["qwenwork-intl", "qwenwork-direct-intl"]
        : ["qwenwork", "qwenwork-enterprise", "qwenwork-direct", "qwenwork-direct-enterprise"];
      const matchedKeys = [];
      for (const prefix of prefixes) {
        if (Object.prototype.hasOwnProperty.call(data, prefix)) matchedKeys.push(prefix);
        for (const key of Object.keys(data)) {
          if (key.startsWith(`${prefix}#`)) matchedKeys.push(key);
        }
      }
      for (const key of matchedKeys) {
        const rec = data[key];
        const token = typeof rec?.access === "string" ? rec.access.trim() : "";
        if (!token) continue;
        const endpoint = resolveRecordEndpoint(rec, site.id);
        const expires = resolveExpiryMs(rec, now);
        candidates.push({
          source: "magpie-reuse",
          magpieKey: key,
          label: `magpie (${key})`,
          access: token,
          refresh: typeof rec.refresh === "string" ? rec.refresh.trim() : "",
          expires,
          endpoint,
          enterpriseHost: extractEnterpriseHost(endpoint, site.id),
          uid: String(rec.uid ?? ""),
          name: String(rec.name ?? ""),
          email: String(rec.email ?? ""),
          accountId: String(rec.accountId ?? ""),
          machineId: String(rec.machineId ?? ""),
          identity: String(rec.identity ?? ""),
          teamId: String(rec.teamId ?? ""),
          expired: expires <= now + 60_000,
        });
      }
    } else {
      diagnostics.push(`magpie auth store not found at ${authFile}`);
    }
  }

  return { candidates, diagnostics };
}

function buildAccountLabel(rec) {
  const base = rec.accountId || rec.email || rec.name || rec.uid || "QwenWork";
  if (rec.enterpriseHost && !base.includes(rec.enterpriseHost)) {
    return `${base} (${rec.enterpriseHost})`;
  }
  return base;
}

export async function enrichUserProfile(record, siteId, opts = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const endpoint = resolveRecordEndpoint(record, site.id);
  const fetchImpl = opts.fetchImpl ?? relaxTlsForVpc(endpoint);
  try {
    const overview = await fetchAccountOverview(record.access, {
      baseUrl: endpoint,
      siteId: site.id,
      fetchImpl,
      headers: buildGatewayClientHeaders(site, { token: record.access }),
      timeoutMs: opts.timeoutMs ?? 10_000,
      signal: opts.signal,
    });
    const user = overview?.user ?? {};
    const uid = String(user.uid ?? user.id ?? record.uid ?? "");
    const name = String(user.name ?? record.name ?? "");
    const email = String(user.email ?? record.email ?? "");
    const enterpriseHost = extractEnterpriseHost(endpoint, site.id);
    return {
      ...record,
      uid,
      name,
      email,
      endpoint,
      enterpriseHost,
      accountId: buildAccountLabel({ ...record, uid, name, email, enterpriseHost }),
    };
  } catch {
    const enterpriseHost = extractEnterpriseHost(endpoint, site.id);
    return {
      ...record,
      endpoint,
      enterpriseHost,
      accountId: buildAccountLabel({ ...record, enterpriseHost }),
    };
  }
}

function toMagpieSuccessRecord(rec, siteId) {
  const site = siteOf(normalizeSiteId(siteId));
  const endpoint = resolveRecordEndpoint(rec, site.id);
  const enterpriseHost = extractEnterpriseHost(endpoint, site.id);
  const accountId = buildAccountLabel({ ...rec, enterpriseHost });
  return {
    type: "success",
    access: rec.access,
    refresh: rec.refresh ?? "",
    expires: rec.expires,
    siteId: site.id,
    source: rec.source ?? "device",
    ...(rec.magpieKey ? { magpieKey: rec.magpieKey } : {}),
    endpoint,
    ...(enterpriseHost ? { enterpriseHost } : {}),
    ...(rec.uid ? { uid: rec.uid } : {}),
    ...(rec.name ? { name: rec.name } : {}),
    ...(rec.email ? { email: rec.email } : {}),
    ...(rec.machineId ? { machineId: rec.machineId } : {}),
    ...(rec.identity ? { identity: rec.identity } : {}),
    ...(rec.teamId ? { teamId: rec.teamId } : {}),
    accountId,
    cardName: accountId,
  };
}

function candidateIdentityKey(c) {
  const id = (c.uid || c.email || c.accountId || "").trim().toLowerCase();
  const ep = (c.endpoint || "").trim().toLowerCase();
  return id ? `${id}@${ep}` : "";
}

function collectExistingTargetAccounts(siteId, opts = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const targetPrefix =
    opts.targetProvider || (site.id === SITE_INTL ? "qwenwork-intl" : "qwenwork");
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const authFile = opts.magpieAuthPath ?? defaultMagpieAuthPath(env, home);
  const data = readJsonSafe(authFile);
  const existing = new Set();
  if (!data) return existing;
  for (const [key, rec] of Object.entries(data)) {
    if (key !== targetPrefix && !key.startsWith(`${targetPrefix}#`)) continue;
    if (!rec || typeof rec !== "object") continue;
    const ep = resolveRecordEndpoint(rec, site.id);
    const idKey = candidateIdentityKey({ ...rec, endpoint: ep });
    if (idKey) existing.add(idKey);
  }
  return existing;
}

/**
 * Zero-config local credential reuse (Desktop App -> DSH -> magpie plugin-auth.json).
 * Prefers accounts NOT yet imported into our provider (supporting multi-account reuse),
 * and within each tier prefers unexpired credentials before attempting refresh.
 */
export async function reuseLocalCredential(siteId = SITE_CN, opts = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const now = typeof opts.now === "function" ? opts.now() : Date.now();
  const { candidates: allCandidates, diagnostics } = collectLocalCandidates(site.id, opts);
  const candidates = opts.enterpriseOnly
    ? allCandidates.filter((c) => Boolean(c.enterpriseHost))
    : allCandidates;

  if (candidates.length === 0) {
    const detail = diagnostics.length ? ` (${diagnostics.join("; ")})` : "";
    const kindLabel = opts.enterpriseOnly ? `${site.label} 企业版` : site.label;
    throw new QwenAuthError(
      ErrorCode.CREDENTIALS_MISSING,
      `未找到可用的本机 ${kindLabel} 登录态${detail}。请先登录千问办公桌面 App，或改用网页设备登录。`,
    );
  }

  const existing = opts.skipExistingCheck ? new Set() : collectExistingTargetAccounts(site.id, opts);
  const isNewAccount = (c) => {
    const key = candidateIdentityKey(c);
    return !key || !existing.has(key);
  };

  // Pass 1: unexpired credential for an account NOT yet imported
  const freshNew = candidates.find((c) => !c.expired && isNewAccount(c));
  if (freshNew) {
    const enriched = opts.skipProfileEnrich ? freshNew : await enrichUserProfile(freshNew, site.id, opts);
    return toMagpieSuccessRecord(enriched, site.id);
  }

  // Pass 2: expired-but-refreshable credential for an account NOT yet imported
  const refreshFn = opts.refreshDeviceToken ?? refreshManagedDeviceToken;
  const failures = [...diagnostics];
  const tryRefreshList = async (list) => {
    for (const cand of list) {
      if (!cand.refresh) {
        failures.push(`${cand.label}: token expired and no refresh token`);
        continue;
      }
      try {
        const fetchImpl = opts.fetchImpl ?? relaxTlsForVpc(cand.endpoint);
        const renewed = await refreshFn({
          siteId: site.id,
          endpoint: cand.endpoint,
          credential: {
            token: cand.access,
            refreshToken: cand.refresh,
            siteId: site.id,
            gatewayOrigin: cand.enterpriseHost ? cand.endpoint : undefined,
          },
          fetchImpl,
          signal: opts.signal,
          now,
        });
        const merged = {
          ...cand,
          access: renewed.token,
          refresh: renewed.refreshToken || cand.refresh,
          expires: resolveExpiryMs({ expiresAt: renewed.expiresAt, access: renewed.token }, now),
        };
        const enriched = opts.skipProfileEnrich ? merged : await enrichUserProfile(merged, site.id, opts);
        return toMagpieSuccessRecord(enriched, site.id);
      } catch (err) {
        failures.push(`${cand.label}: ${redactSecrets(err?.message ?? String(err))}`);
      }
    }
    return null;
  };

  const refreshedNew = await tryRefreshList(candidates.filter((c) => c.expired && isNewAccount(c)));
  if (refreshedNew) return refreshedNew;

  // Pass 3: fall back to already-imported unexpired credential (e.g. re-authenticating same account)
  const freshExisting = candidates.find((c) => !c.expired);
  if (freshExisting) {
    const enriched = opts.skipProfileEnrich ? freshExisting : await enrichUserProfile(freshExisting, site.id, opts);
    return toMagpieSuccessRecord(enriched, site.id);
  }

  // Pass 4: try refreshing already-imported expired credentials
  const refreshedExisting = await tryRefreshList(candidates.filter((c) => c.expired && !isNewAccount(c)));
  if (refreshedExisting) return refreshedExisting;

  throw new QwenAuthError(
    ErrorCode.REFRESH_REJECTED,
    `本机找到的 ${site.label} 凭据均已过期且续期失败（${failures.join("；")}）。请重新登录千问办公桌面 App，或改用「Browser Device Flow」网页登录。`,
  );
}

/**
 * Start a browser PKCE Device Flow session (public cloud or Enterprise VPC domain).
 */
export function startDeviceLogin(siteId = SITE_CN, opts = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const enterpriseOrigin = opts.enterpriseDomain
    ? normalizeGatewayOrigin(opts.enterpriseDomain)
    : undefined;
  const endpoint = enterpriseOrigin ?? site.gateway;
  const fetchImpl = opts.fetchImpl ?? relaxTlsForVpc(endpoint);

  const session = (opts.createSession ?? createDeviceLoginSession)({
    siteId: site.id,
    gatewayOrigin: enterpriseOrigin,
    fetchImpl,
    timeoutMs: opts.timeoutMs ?? 300_000,
    intervalMs: opts.intervalMs ?? 2_000,
    signal: opts.signal,
  });

  const label = enterpriseOrigin ? `${site.label} (${new URL(enterpriseOrigin).host})` : site.label;
  return {
    url: session.authUrl,
    instructions: `在浏览器中完成 ${label} 授权登录（支持 Windows / macOS / Linux）`,
    method: "auto",
    async callback(_code, ctx) {
      const cred = await session.waitForCredential(ctx?.signal);
      const now = typeof opts.now === "function" ? opts.now() : Date.now();
      const baseRecord = {
        source: "device",
        access: cred.token,
        refresh: cred.refreshToken ?? "",
        expires: resolveExpiryMs({ expiresAt: cred.expiresAt, access: cred.token }, now),
        endpoint: cred.gatewayOrigin || endpoint,
        uid: String(cred.user?.uid ?? cred.user?.id ?? ""),
        name: String(cred.user?.name ?? ""),
        email: String(cred.user?.email ?? ""),
        machineId: String(cred.loginDeviceId ?? session.machineId ?? ""),
      };
      const enriched = opts.skipProfileEnrich
        ? baseRecord
        : await enrichUserProfile(baseRecord, site.id, { fetchImpl, signal: ctx?.signal });
      return toMagpieSuccessRecord(enriched, site.id);
    },
  };
}

/**
 * Refresh an existing magpie OAuth auth record.
 * Returns only changed fields (magpie auth.refresh contract), or throws with { signIn: "expired" }.
 */
export async function refreshAuthRecord(auth, siteId = SITE_CN, opts = {}) {
  if (!auth || auth.type !== "oauth" || !auth.access) return undefined;
  const site = siteOf(normalizeSiteId(auth.siteId ?? siteId));
  const now = typeof opts.now === "function" ? opts.now() : Date.now();
  const endpoint = resolveRecordEndpoint(auth, site.id);

  // If this account came from local reuse, check whether the local source already has a fresher token
  if (auth.source === "desktop" || auth.source === "magpie-reuse" || auth.source === "dsh") {
    try {
      const { candidates } = collectLocalCandidates(site.id, opts);
      const matching = candidates.find((c) => {
        if (c.expired) return false;
        if (auth.magpieKey && c.magpieKey === auth.magpieKey) return true;
        if (auth.source === "desktop" && c.source === "desktop") return true;
        if (auth.uid && c.uid && c.uid === auth.uid && c.endpoint === endpoint) return true;
        return false;
      });
      if (matching && (matching.access !== auth.access || matching.expires > (auth.expires ?? 0))) {
        return {
          access: matching.access,
          refresh: matching.refresh || auth.refresh || "",
          expires: matching.expires,
          endpoint: matching.endpoint,
        };
      }
    } catch {
      /* fall back to network refresh */
    }
  }

  const refreshToken = typeof auth.refresh === "string" ? auth.refresh.trim() : "";
  if (!refreshToken) {
    throw Object.assign(
      new Error(`${site.label} 登录态已过期且无 refresh token，请重新登录（magpie plugin login）。`),
      { signIn: "expired" },
    );
  }

  const refreshFn = opts.refreshDeviceToken ?? refreshManagedDeviceToken;
  const fetchImpl = opts.fetchImpl ?? relaxTlsForVpc(endpoint);
  try {
    const renewed = await refreshFn({
      siteId: site.id,
      endpoint,
      credential: {
        token: auth.access,
        refreshToken,
        siteId: site.id,
        gatewayOrigin: auth.enterpriseHost ? endpoint : undefined,
      },
      fetchImpl,
      signal: opts.signal,
      now,
    });
    const expires = resolveExpiryMs(
      { expiresAt: renewed.expiresAt, access: renewed.token },
      now,
    );
    return {
      access: renewed.token,
      refresh: renewed.refreshToken || refreshToken,
      expires,
      endpoint,
    };
  } catch (err) {
    const code = err?.code;
    const message = redactSecrets(err?.message ?? formatErrorChain(err));
    if (code === ErrorCode.REFRESH_REJECTED) {
      throw Object.assign(
        new Error(`${site.label} 凭据续期被拒绝，请重新登录：${message}`),
        { signIn: "expired" },
      );
    }
    throw new Error(`${site.label} 凭据续期失败：${message}`);
  }
}

/**
 * Resolve a fresh credential for an in-flight request (checks expiry and refreshes if needed).
 */
export async function ensureFreshAuth(getAuth, siteId = SITE_CN, opts = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const now = typeof opts.now === "function" ? opts.now() : Date.now();
  const stored = typeof getAuth === "function" ? await getAuth() : getAuth;

  if (!stored || stored.type !== "oauth" || !stored.access) {
    throw new QwenAuthError(
      ErrorCode.CREDENTIALS_MISSING,
      `未登录 ${site.label}。请运行 magpie plugin login 或在插件页完成登录（支持一键复用本机桌面 App 登录态或网页设备登录）。`,
    );
  }

  const endpoint = resolveRecordEndpoint(stored, site.id);
  const expires = resolveExpiryMs(stored, now);
  if (!opts.forceRefresh && expires - now > REFRESH_LEAD_MS) {
    return { ...stored, endpoint, expires, siteId: site.id };
  }

  const patch = await refreshAuthRecord(stored, site.id, opts);
  const updated = { ...stored, ...(patch ?? {}), endpoint: patch?.endpoint ?? endpoint, siteId: site.id };
  if (patch && typeof opts.saveAuth === "function") {
    try {
      await opts.saveAuth(updated);
    } catch {
      /* best-effort persistence */
    }
  }
  return updated;
}

function formatCredits(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return String(Math.round(n * 100) / 100);
}

/**
 * Build magpie usage card summary from dsh-qwen-connect's fetchAccountOverview.
 * Supports both Enterprise/subscribed accounts (used/total progress bar + reset time)
 * and Personal Free accounts (remaining balance + wallet pools + next expiry).
 */
export async function fetchUsageForMagpie(getAuth, siteId = SITE_CN, opts = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const auth = await ensureFreshAuth(getAuth, site.id, opts);
  const endpoint = resolveRecordEndpoint(auth, site.id);
  const fetchImpl = opts.fetchImpl ?? relaxTlsForVpc(endpoint);

  const overview = await fetchAccountOverview(auth.access, {
    baseUrl: endpoint,
    siteId: site.id,
    fetchImpl,
    headers: buildGatewayClientHeaders(site, { token: auth.access }),
    timeoutMs: opts.timeoutMs ?? 15_000,
    signal: opts.signal,
  });

  const plan = overview?.plan?.name || (auth.enterpriseHost ? `${site.label} Enterprise` : site.label);
  const user = auth.accountId || overview?.user?.email || overview?.user?.name || auth.uid || "";
  const quota = overview?.quota;
  const wallets = overview?.wallets;
  const resetsAt = wallets?.nextResetAt || overview?.plan?.nextDueDate || undefined;
  const windows = [];
  let balance;

  const total = typeof quota?.total === "number" && Number.isFinite(quota.total) ? quota.total : null;
  const remaining =
    typeof quota?.remaining === "number" && Number.isFinite(quota.remaining) ? quota.remaining : null;
  const usedCount =
    typeof quota?.used === "number" && Number.isFinite(quota.used)
      ? quota.used
      : total !== null && remaining !== null
        ? Math.max(0, total - remaining)
        : null;

  if (total !== null && total > 0 && usedCount !== null) {
    const usedPct = Math.min(100, Math.max(0, (usedCount / total) * 100));
    windows.push({
      name: "Credits",
      used: Math.round(usedPct * 100) / 100,
      display: `${formatCredits(usedCount)} / ${formatCredits(total)} credits`,
      amount: Math.round(usedCount * 100) / 100,
      limit: total,
      unit: "credits",
      ...(resetsAt ? { resetsAt } : {}),
    });
    if (remaining !== null) {
      balance = `${formatCredits(remaining)} credits`;
    }
  } else if (remaining !== null) {
    const poolParts = Array.isArray(wallets?.pools)
      ? wallets.pools
          .filter((p) => p && typeof p.balance === "number" && p.balance > 0)
          .map((p) => `${p.label || p.name} ${formatCredits(p.balance)}`)
      : [];
    balance = `${formatCredits(remaining)} credits${poolParts.length ? ` (${poolParts.join(" · ")})` : ""}`;
    const win = {
      name: "Balance",
      ...(remaining <= 0 ? { used: 100 } : {}),
      display: balance,
      amount: Math.round(remaining * 100) / 100,
      unit: "credits",
    };
    const runsOutAt = wallets?.runsOutAt || wallets?.nextExpiryAt;
    const runsOut = wallets?.runsOut ?? wallets?.nextExpiryAmount;
    if (runsOutAt) {
      win.runsOutAt = runsOutAt;
      if (typeof runsOut === "number" && Number.isFinite(runsOut)) {
        win.runsOut = Math.round(runsOut * 100) / 100;
      }
    }
    windows.push(win);
  }

  return {
    plan,
    user,
    ...(resetsAt ? { until: resetsAt } : {}),
    ...(balance ? { balance } : {}),
    windows,
  };
}

export { resolveTokenExpiries };
