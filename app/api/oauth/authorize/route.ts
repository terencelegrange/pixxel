import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/require-user";
import { writeAudit } from "@/lib/audit";
import {
  mintAuthorizationCode,
  validateClientAndRedirect,
} from "@/lib/mcp/oauth";

export async function GET(req: NextRequest) {
  const clientId = req.nextUrl.searchParams.get("client_id") || "";
  const redirectUri = req.nextUrl.searchParams.get("redirect_uri") || "";

  const clientCheck = validateClientAndRedirect(clientId, redirectUri);
  if (!clientCheck.valid) {
    return NextResponse.json({ error: clientCheck.error }, { status: 400 });
  }

  const auth = await requireUser(req);
  if (!auth.ok) {
    return NextResponse.json(
      { authenticated: false, clientName: clientCheck.clientName },
      { status: 401 }
    );
  }

  return NextResponse.json({
    authenticated: true,
    clientName: clientCheck.clientName,
    user: {
      name: auth.user.name,
      email: auth.user.email,
      role: auth.user.role,
    },
  });
}

export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json()) as {
    client_id?: string;
    redirect_uri?: string;
    state?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    scope?: string;
    decision?: "approve" | "deny";
  };

  const clientId = body.client_id || "";
  const redirectUri = body.redirect_uri || "";
  const clientCheck = validateClientAndRedirect(clientId, redirectUri);
  if (!clientCheck.valid) {
    return NextResponse.json({ error: clientCheck.error }, { status: 400 });
  }

  const target = new URL(redirectUri);

  if (body.decision === "deny") {
    target.searchParams.set("error", "access_denied");
    target.searchParams.set("error_description", "The user denied the authorization request");
    if (body.state) target.searchParams.set("state", body.state);
    return NextResponse.json({ redirectUrl: target.toString() });
  }

  if (!body.code_challenge) {
    return NextResponse.json({ error: "PKCE code_challenge is required" }, { status: 400 });
  }

  const code = mintAuthorizationCode({
    userId: auth.user.id,
    name: auth.user.name,
    email: auth.user.email,
    role: auth.user.role,
    clientId,
    redirectUri,
    codeChallenge: body.code_challenge,
    codeChallengeMethod: body.code_challenge_method || "S256",
    scope: body.scope || "mcp:tools",
  });

  await writeAudit({
    tableName: "users",
    recordId: auth.user.id,
    action: "UPDATE",
    performedById: auth.user.id,
    performedByName: auth.user.name,
    oldValues: null,
    newValues: { event: "mcp_oauth_authorized", clientName: clientCheck.clientName },
  }).catch(() => {});

  target.searchParams.set("code", code);
  if (body.state) target.searchParams.set("state", body.state);

  return NextResponse.json({ redirectUrl: target.toString() });
}
