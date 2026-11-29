import crypto from "crypto";

const mockExecute = jest.fn();
const mockWithTransaction = jest.fn();
const mockWriteAudit = jest.fn().mockResolvedValue(undefined);
const mockRequireUser = jest.fn();

jest.mock("@/lib/db", () => ({
  getDb: () => ({ execute: mockExecute }),
  setupDatabase: jest.fn().mockResolvedValue(undefined),
  withTransaction: (fn: (tx: { execute: jest.Mock }) => Promise<unknown>) =>
    mockWithTransaction(fn),
  getDbDialect: () => "mysql",
}));

jest.mock("@/lib/audit", () => ({
  writeAudit: (...args: unknown[]) => mockWriteAudit(...args),
}));

jest.mock("@/lib/require-user", () => ({
  requireUser: (...args: unknown[]) => mockRequireUser(...args),
}));

import {
  registerOAuthClient,
  validateClientAndRedirect,
  mintAuthorizationCode,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  authenticateMcpRequest,
} from "@/lib/mcp/oauth";
import { executeMcpTool, MCP_TOOLS } from "@/lib/mcp/tools";
import { POST as mcpPost } from "@/app/api/mcp/route";
import { GET as prGet } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as asGet } from "@/app/.well-known/oauth-authorization-server/route";

describe("Pixxel MCP & OAuth 2.1 Server", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = "pixxel-test-super-secret-jwt-key-32chars!";
    mockWithTransaction.mockImplementation(async (fn) => fn({ execute: mockExecute }));
  });

  it("exposes OAuth 2.1 discovery metadata and 401 WWW-Authenticate on /api/mcp", async () => {
    const req = new Request("https://pixxel.example.com/.well-known/oauth-protected-resource", {
      headers: { "x-forwarded-proto": "https", "x-forwarded-host": "pixxel.example.com" },
    });
    const pr = await (await prGet(req)).json();
    expect(pr.resource).toBe("https://pixxel.example.com/api/mcp");

    const asMeta = await (await asGet(req)).json();
    expect(asMeta.authorization_endpoint).toBe("https://pixxel.example.com/oauth/authorize");
    expect(asMeta.registration_endpoint).toBe("https://pixxel.example.com/api/oauth/register");

    const unauth = await mcpPost(
      new Request("https://pixxel.example.com/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "pixxel.example.com",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      })
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });

  it("completes DCR + PKCE + refresh token flow and authenticates MCP requests", async () => {
    const reg = registerOAuthClient({
      client_name: "ChatGPT",
      redirect_uris: ["https://chatgpt.com/cb"],
    });
    expect(validateClientAndRedirect(reg.client_id, "https://chatgpt.com/cb")).toEqual({
      valid: true,
      clientName: "ChatGPT",
    });

    const verifier = "pixxel-pkce-verifier-1234567890";
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const code = mintAuthorizationCode({
      userId: "u1",
      name: "Terence",
      email: "terence@example.com",
      role: "Admin",
      clientId: reg.client_id,
      redirectUri: "https://chatgpt.com/cb",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      scope: "mcp:tools",
    });

    mockExecute.mockResolvedValue([
      [{ id: "u1", name: "Terence", email: "terence@example.com", role: "Admin" }],
    ]);

    const tokens = await exchangeAuthorizationCode({
      code,
      codeVerifier: verifier,
      redirectUri: "https://chatgpt.com/cb",
      clientId: reg.client_id,
      issuer: "https://pixxel.example.com",
    });
    expect(tokens.access_token).toBeTruthy();

    const caller = await authenticateMcpRequest(
      new Request("https://pixxel.example.com/api/mcp", {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
    );
    expect(caller?.email).toBe("terence@example.com");

    const refreshed = await exchangeRefreshToken({
      refreshToken: tokens.refresh_token,
      clientId: reg.client_id,
      issuer: "https://pixxel.example.com",
    });
    expect(refreshed.access_token).toBeTruthy();

    const listRes = await mcpPost(
      new Request("https://pixxel.example.com/api/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })
    );
    const listJson = await listRes.json();
    expect(listJson.result.tools.length).toBe(MCP_TOOLS.length);
  });

  it("creates and lists assets via MCP tools and enforces write roles", async () => {
    const adminCtx = { userId: "u1", name: "Terence", email: "terence@example.com", role: "Admin" };
    const viewerCtx = { userId: "u2", name: "Viewer", email: "viewer@example.com", role: "Viewer" };

    await expect(executeMcpTool("create_asset", { name: "TennisX Clubs" }, viewerCtx)).rejects.toThrow(
      "Permission denied"
    );

    // default department lookup + domain/vendor/tier skipped + INSERT asset + INSERT asset_departments
    mockExecute
      .mockResolvedValueOnce([[{ id: "dept_1" }]]) // default department
      .mockResolvedValueOnce([{}]) // INSERT assets
      .mockResolvedValueOnce([{}]); // INSERT asset_departments

    const created = await executeMcpTool(
      "create_asset",
      {
        name: "TennisX Clubs",
        description: "Sporting clubs SaaS portal",
        app_url: "https://clubs.tennisx.com.au",
      },
      adminCtx
    );
    expect(created).toContain("TennisX Clubs");
    expect(created).toContain("https://clubs.tennisx.com.au");
    expect(mockWriteAudit).toHaveBeenCalledWith(
      expect.objectContaining({ tableName: "assets", action: "CREATE" })
    );

    mockExecute.mockResolvedValueOnce([
      [
        {
          id: "asset_1",
          name: "TennisX Clubs",
          short_code: "TXC",
          category: "Application",
          type: "Cloud",
          lifecycle_status: "Production",
          app_url: "https://clubs.tennisx.com.au",
          description: "Sporting clubs SaaS portal",
        },
      ],
    ]);
    const listOut = await executeMcpTool("list_assets", { search: "tennisx" }, adminCtx);
    expect(listOut).toContain("TennisX Clubs");
  });
});
