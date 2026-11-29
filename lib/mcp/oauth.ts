import crypto from "crypto";
import mysql from "mysql2/promise";
import { getDb, setupDatabase } from "@/lib/db";
import { hashApiKey, looksLikeApiKey } from "@/lib/api-keys";

const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
const AUTH_CODE_TTL_SECONDS = 300;
const CLIENT_ID_TTL_SECONDS = 60 * 60 * 24 * 365;

const usedCodeJtis = new Map<string, number>();

function pruneUsedCodes(): void {
  const now = Date.now();
  for (const [jti, expiresAt] of usedCodeJtis.entries()) {
    if (expiresAt <= now) usedCodeJtis.delete(jti);
  }
}

function getSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("JWT_SECRET must be configured for MCP OAuth");
  return secret;
}

const JWT_HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

function signOAuthJwt(payload: Record<string, unknown>, ttlSeconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: now,
    exp: now + ttlSeconds,
    jti: crypto.randomUUID(),
  };
  const claims = Buffer.from(JSON.stringify(fullPayload)).toString("base64url");
  const data = `${JWT_HEADER}.${claims}`;
  const sig = crypto.createHmac("sha256", getSecret()).update(data).digest().toString("base64url");
  return `${data}.${sig}`;
}

function verifyOAuthJwt(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, claims, sig] = parts;
  const data = `${header}.${claims}`;
  const expected = crypto.createHmac("sha256", getSecret()).update(data).digest().toString("base64url");
  try {
    const a = Buffer.from(sig, "base64url");
    const b = Buffer.from(expected, "base64url");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(claims, "base64url").toString()) as Record<string, unknown>;
    if (typeof payload.exp !== "number" || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function getIssuer(req: Request): string {
  const forwardedProto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (forwardedProto && forwardedHost) {
    return `${forwardedProto}://${forwardedHost}`;
  }
  const host = req.headers.get("host")?.trim();
  if (host) {
    const isLocal = host.startsWith("localhost") || host.startsWith("127.0.0.1");
    const proto = forwardedProto || (isLocal ? "http" : "https");
    return `${proto}://${host}`;
  }
  return new URL(req.url).origin;
}

export function mcpCorsHeaders(methods = "GET, POST, DELETE, OPTIONS"): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": methods,
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Cache-Control": "no-store",
  };
}

export function isValidRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const TRUSTED_UNREGISTERED_REDIRECT_HOSTS = new Set([
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "claude.ai",
  "localhost",
  "127.0.0.1",
]);

export function registerOAuthClient(input: {
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
}) {
  const clientName = (input.client_name || "AI Assistant").slice(0, 120);
  const redirectUris = input.redirect_uris.filter(isValidRedirectUri);
  if (redirectUris.length === 0) {
    throw new Error("At least one valid https:// or localhost redirect_uri is required");
  }
  const authMethod = input.token_endpoint_auth_method || "none";
  const clientId = signOAuthJwt(
    {
      typ: "mcp_client",
      client_name: clientName,
      redirect_uris: redirectUris,
      auth_method: authMethod,
    },
    CLIENT_ID_TTL_SECONDS
  );
  return {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
  };
}

export function validateClientAndRedirect(
  clientId: string,
  redirectUri: string
): { valid: true; clientName: string } | { valid: false; error: string } {
  if (!clientId || !redirectUri || !isValidRedirectUri(redirectUri)) {
    return { valid: false, error: "Invalid client_id or redirect_uri" };
  }

  const payload = verifyOAuthJwt(clientId);
  if (payload && payload.typ === "mcp_client") {
    const uris = Array.isArray(payload.redirect_uris) ? (payload.redirect_uris as string[]) : [];
    if (!uris.includes(redirectUri)) {
      return { valid: false, error: "redirect_uri does not match registered client" };
    }
    return {
      valid: true,
      clientName: typeof payload.client_name === "string" ? payload.client_name : "AI Assistant",
    };
  }

  try {
    const parsed = new URL(redirectUri);
    if (TRUSTED_UNREGISTERED_REDIRECT_HOSTS.has(parsed.hostname)) {
      const label =
        parsed.hostname.includes("chatgpt") || parsed.hostname.includes("openai")
          ? "ChatGPT"
          : parsed.hostname.includes("claude")
            ? "Claude"
            : parsed.hostname;
      return { valid: true, clientName: label };
    }
  } catch {
    // ignore
  }
  return { valid: false, error: "Unrecognized client_id or untrusted redirect_uri" };
}

export function mintAuthorizationCode(params: {
  userId: string;
  name: string;
  email: string;
  role: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
}): string {
  return signOAuthJwt(
    {
      typ: "mcp_auth_code",
      sub: params.userId,
      name: params.name,
      email: params.email,
      role: params.role,
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
      code_challenge_method: params.codeChallengeMethod || "S256",
      scope: params.scope || "mcp:tools",
    },
    AUTH_CODE_TTL_SECONDS
  );
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge) return false;
  const computed = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const a = Buffer.from(computed);
  const b = Buffer.from(codeChallenge);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function issueTokenPair(params: {
  userId: string;
  name: string;
  email: string;
  role: string;
  clientId: string;
  scope: string;
  issuer: string;
}): TokenResponse {
  const accessToken = signOAuthJwt(
    {
      typ: "mcp_access",
      sub: params.userId,
      name: params.name,
      email: params.email,
      role: params.role,
      scope: params.scope,
      client_id: params.clientId,
      iss: params.issuer,
      aud: `${params.issuer}/api/mcp`,
    },
    ACCESS_TOKEN_TTL_SECONDS
  );

  const refreshToken = signOAuthJwt(
    {
      typ: "mcp_refresh",
      sub: params.userId,
      client_id: params.clientId,
      scope: params.scope,
      iss: params.issuer,
    },
    REFRESH_TOKEN_TTL_SECONDS
  );

  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: params.scope,
  };
}

async function loadActiveUser(userId: string): Promise<McpCallerContext | null> {
  await setupDatabase();
  const db = getDb();
  const [rows] = await db.execute<mysql.RowDataPacket[]>(
    "SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1",
    [userId]
  );
  if (!rows[0]) return null;
  return {
    userId: String(rows[0].id),
    name: String(rows[0].name),
    email: String(rows[0].email),
    role: String(rows[0].role),
  };
}

export async function exchangeAuthorizationCode(input: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  issuer: string;
}): Promise<TokenResponse> {
  pruneUsedCodes();
  const payload = verifyOAuthJwt(input.code);
  if (!payload || payload.typ !== "mcp_auth_code" || typeof payload.sub !== "string" || typeof payload.jti !== "string") {
    throw new Error("Invalid authorization code");
  }
  if (usedCodeJtis.has(payload.jti)) {
    throw new Error("Authorization code has already been used");
  }
  if (payload.client_id !== input.clientId) throw new Error("client_id mismatch");
  if (payload.redirect_uri !== input.redirectUri) throw new Error("redirect_uri mismatch");
  if (String(payload.code_challenge_method || "S256") !== "S256") {
    throw new Error("Unsupported code_challenge_method");
  }
  if (!verifyPkceS256(input.codeVerifier, String(payload.code_challenge || ""))) {
    throw new Error("PKCE code_verifier verification failed");
  }

  usedCodeJtis.set(payload.jti, Date.now() + 10 * 60 * 1000);

  const user = await loadActiveUser(payload.sub);
  if (!user) throw new Error("User account not found");

  return issueTokenPair({
    ...user,
    clientId: input.clientId,
    scope: typeof payload.scope === "string" ? payload.scope : "mcp:tools",
    issuer: input.issuer,
  });
}

export async function exchangeRefreshToken(input: {
  refreshToken: string;
  clientId?: string;
  issuer: string;
}): Promise<TokenResponse> {
  const payload = verifyOAuthJwt(input.refreshToken);
  if (!payload || payload.typ !== "mcp_refresh" || typeof payload.sub !== "string") {
    throw new Error("Invalid refresh token");
  }
  if (input.clientId && payload.client_id && payload.client_id !== input.clientId) {
    throw new Error("client_id mismatch");
  }
  const user = await loadActiveUser(payload.sub);
  if (!user) throw new Error("User account not found");

  return issueTokenPair({
    ...user,
    clientId: String(payload.client_id || input.clientId || ""),
    scope: typeof payload.scope === "string" ? payload.scope : "mcp:tools",
    issuer: input.issuer,
  });
}

export interface McpCallerContext {
  userId: string;
  name: string;
  email: string;
  role: string;
}

export async function authenticateMcpRequest(req: Request): Promise<McpCallerContext | null> {
  const authHeader = req.headers.get("authorization");
  if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  // Support Pixxel API keys directly if provided
  if (looksLikeApiKey(token)) {
    try {
      await setupDatabase();
      const db = getDb();
      const keyHash = hashApiKey(token);
      const [rows] = await db.execute<mysql.RowDataPacket[]>(
        `SELECT u.id, u.name, u.email, u.role, k.id AS key_id, k.expires_at, k.revoked_at
         FROM api_keys k
         JOIN users u ON u.id = k.created_by_id
         WHERE k.key_hash = ? LIMIT 1`,
        [keyHash]
      );
      const row = rows[0];
      if (!row || row.revoked_at) return null;
      if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
      return {
        userId: String(row.id),
        name: String(row.name),
        email: String(row.email),
        role: String(row.role),
      };
    } catch {
      return null;
    }
  }

  // OAuth 2.1 Bearer JWT
  const payload = verifyOAuthJwt(token);
  if (!payload || payload.typ !== "mcp_access" || typeof payload.sub !== "string") {
    return null;
  }
  return loadActiveUser(payload.sub);
}
