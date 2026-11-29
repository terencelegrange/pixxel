import { randomUUID } from "crypto";
import mysql from "mysql2/promise";
import { getDb, setupDatabase, withTransaction, getDbDialect } from "@/lib/db";
import { insertIgnoreSql } from "@/lib/sql-compat";
import { writeAudit } from "@/lib/audit";
import type { McpCallerContext } from "./oauth";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const VALID_ASSET_TYPES = ["SaaS", "On-Premise", "Hybrid", "Cloud", "Open Source", "Other"] as const;
const VALID_LIFECYCLE_STATUSES = [
  "Proposed",
  "Approved",
  "In Development",
  "Production",
  "Sunset",
  "Retired",
] as const;

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_assets",
    description:
      "List assets/services registered in Pixxel, optionally filtered by search term, category, or lifecycle status.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Optional name/short-code/description substring filter." },
        category: { type: "string", description: "Optional category filter (e.g. 'Application', 'Infrastructure')." },
        lifecycle_status: {
          type: "string",
          enum: [...VALID_LIFECYCLE_STATUSES],
          description: "Optional lifecycle status filter.",
        },
        limit: { type: "number", description: "Maximum number of assets to return (default 25, max 100)." },
      },
    },
  },
  {
    name: "get_asset",
    description: "Get detailed information about a specific Pixxel asset/service by ID or name.",
    inputSchema: {
      type: "object",
      properties: {
        asset: { type: "string", description: "Asset ID, short code, or name." },
      },
      required: ["asset"],
    },
  },
  {
    name: "list_reference_data",
    description:
      "List available departments, domains, vendors, tiers, and asset strategies in Pixxel so you can reference them when creating or updating assets.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "create_asset",
    description:
      "Create a new asset / service in Pixxel (e.g. 'TennisX Clubs'). Defaults type to 'Cloud', category to 'Application', lifecycle_status to 'Production', and attaches to the specified department (or the first available department if omitted).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Asset/service name (e.g. 'TennisX Clubs')." },
        description: { type: "string", description: "Short description of the service or asset." },
        short_code: { type: "string", description: "Optional short code (e.g. 'TXCLUBS')." },
        type: {
          type: "string",
          enum: [...VALID_ASSET_TYPES],
          description: "Hosting/delivery type (default 'Cloud').",
        },
        category: { type: "string", description: "Asset category (default 'Application')." },
        lifecycle_status: {
          type: "string",
          enum: [...VALID_LIFECYCLE_STATUSES],
          description: "Lifecycle status (default 'Production').",
        },
        app_url: { type: "string", description: "Live application URL (e.g. 'https://clubs.tennisx.com.au')." },
        doc_url: { type: "string", description: "Optional documentation URL." },
        business_owner: { type: "string", description: "Optional business owner name." },
        technical_owner: { type: "string", description: "Optional technical owner name." },
        department: { type: "string", description: "Optional department ID or name." },
        domain: { type: "string", description: "Optional domain ID or name." },
        vendor: { type: "string", description: "Optional vendor ID or name." },
        tier: { type: "string", description: "Optional tier ID or name." },
        notes: { type: "string", description: "Optional additional notes." },
      },
      required: ["name"],
    },
  },
  {
    name: "update_asset",
    description:
      "Update an existing asset/service in Pixxel (found by ID, short code, or name). Only supplied fields are changed.",
    inputSchema: {
      type: "object",
      properties: {
        asset: { type: "string", description: "Asset ID, short code, or name to update." },
        name: { type: "string", description: "New name." },
        description: { type: "string", description: "Updated description." },
        app_url: { type: "string", description: "Updated application URL." },
        doc_url: { type: "string", description: "Updated documentation URL." },
        type: { type: "string", enum: [...VALID_ASSET_TYPES] },
        category: { type: "string" },
        lifecycle_status: { type: "string", enum: [...VALID_LIFECYCLE_STATUSES] },
        business_owner: { type: "string" },
        technical_owner: { type: "string" },
        notes: { type: "string" },
      },
      required: ["asset"],
    },
  },
];

function assertCanWrite(ctx: McpCallerContext): void {
  if (ctx.role !== "Admin" && ctx.role !== "Member") {
    throw new Error(`Permission denied: role '${ctx.role}' is read-only. Admin or Member role required.`);
  }
}

async function resolveLookupId(
  table: "departments" | "domains" | "vendors" | "tiers",
  identifier?: string
): Promise<string | null> {
  if (!identifier || !identifier.trim()) return null;
  const db = getDb();
  const needle = identifier.trim().toLowerCase();
  const [rows] = await db.execute<mysql.RowDataPacket[]>(`SELECT id, name FROM ${table}`);
  const match =
    rows.find((r) => String(r.id).toLowerCase() === needle) ||
    rows.find((r) => String(r.name).toLowerCase() === needle) ||
    rows.find((r) => String(r.name).toLowerCase().includes(needle));
  return match ? String(match.id) : null;
}

async function findAssetByIdentifier(identifier: string): Promise<mysql.RowDataPacket | null> {
  const db = getDb();
  const needle = identifier.trim().toLowerCase();
  const [rows] = await db.execute<mysql.RowDataPacket[]>(
    `SELECT a.*, v.name AS vendor_name, dom.name AS domain_name, t.name AS tier_name
     FROM assets a
     LEFT JOIN vendors v ON v.id = a.vendor_id
     LEFT JOIN domains dom ON dom.id = a.domain_id
     LEFT JOIN tiers t ON t.id = a.tier_id`
  );
  return (
    rows.find((r) => String(r.id).toLowerCase() === needle) ||
    rows.find((r) => r.short_code && String(r.short_code).toLowerCase() === needle) ||
    rows.find((r) => String(r.name).toLowerCase() === needle) ||
    rows.find((r) => String(r.name).toLowerCase().includes(needle)) ||
    null
  );
}

export async function executeMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: McpCallerContext
): Promise<string> {
  await setupDatabase();
  const db = getDb();

  switch (toolName) {
    case "list_assets": {
      const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
      const category = typeof args.category === "string" ? args.category.trim().toLowerCase() : "";
      const status = typeof args.lifecycle_status === "string" ? args.lifecycle_status.trim().toLowerCase() : "";
      const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);

      const [rows] = await db.execute<mysql.RowDataPacket[]>(
        `SELECT a.id, a.name, a.short_code, a.category, a.type, a.lifecycle_status, a.app_url, a.description,
                v.name AS vendor_name, dom.name AS domain_name
         FROM assets a
         LEFT JOIN vendors v ON v.id = a.vendor_id
         LEFT JOIN domains dom ON dom.id = a.domain_id
         ORDER BY a.name ASC`
      );

      const filtered = rows
        .filter((r) => {
          if (search) {
            const hay = `${r.name || ""} ${r.short_code || ""} ${r.description || ""} ${r.app_url || ""}`.toLowerCase();
            if (!hay.includes(search)) return false;
          }
          if (category && String(r.category || "").toLowerCase() !== category) return false;
          if (status && String(r.lifecycle_status || "").toLowerCase() !== status) return false;
          return true;
        })
        .slice(0, limit);

      if (filtered.length === 0) {
        return "No matching assets found in Pixxel.";
      }

      const lines = [
        `## Pixxel Assets (${filtered.length})`,
        `| Name | Short Code | Category | Type | Status | URL | ID |`,
        `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |`,
        ...filtered.map(
          (r) =>
            `| ${r.name} | ${r.short_code || "—"} | ${r.category || "Application"} | ${r.type || "—"} | ${r.lifecycle_status || "—"} | ${r.app_url || "—"} | \`${r.id}\` |`
        ),
      ];
      return lines.join("\n");
    }

    case "get_asset": {
      const ident = String(args.asset || "").trim();
      if (!ident) throw new Error("asset identifier is required");
      const asset = await findAssetByIdentifier(ident);
      if (!asset) return `Asset '${ident}' was not found in Pixxel.`;

      return [
        `# ${asset.name}`,
        `- **ID**: \`${asset.id}\``,
        `- **Short Code**: ${asset.short_code || "—"}`,
        `- **Category**: ${asset.category || "Application"}`,
        `- **Type**: ${asset.type || "—"}`,
        `- **Lifecycle Status**: ${asset.lifecycle_status || "—"}`,
        `- **App URL**: ${asset.app_url || "—"}`,
        `- **Doc URL**: ${asset.doc_url || "—"}`,
        `- **Domain**: ${asset.domain_name || "—"}`,
        `- **Vendor**: ${asset.vendor_name || "—"}`,
        `- **Tier**: ${asset.tier_name || "—"}`,
        `- **Business Owner**: ${asset.business_owner || "—"}`,
        `- **Technical Owner**: ${asset.technical_owner || "—"}`,
        asset.description ? `\n**Description:**\n${asset.description}` : null,
      ]
        .filter(Boolean)
        .join("\n");
    }

    case "list_reference_data": {
      const [[depts], [domains], [vendors], [tiers]] = await Promise.all([
        db.execute<mysql.RowDataPacket[]>("SELECT id, name FROM departments ORDER BY name ASC"),
        db.execute<mysql.RowDataPacket[]>("SELECT id, name FROM domains ORDER BY name ASC"),
        db.execute<mysql.RowDataPacket[]>("SELECT id, name FROM vendors ORDER BY name ASC"),
        db.execute<mysql.RowDataPacket[]>("SELECT id, name FROM tiers ORDER BY name ASC"),
      ]);

      const fmt = (rows: mysql.RowDataPacket[]) =>
        rows.length ? rows.map((r) => `${r.name} (\`${r.id}\`)`).join(", ") : "_None_";

      return [
        `## Pixxel Reference Data`,
        `- **Departments**: ${fmt(depts)}`,
        `- **Domains**: ${fmt(domains)}`,
        `- **Vendors**: ${fmt(vendors)}`,
        `- **Tiers**: ${fmt(tiers)}`,
      ].join("\n");
    }

    case "create_asset": {
      assertCanWrite(ctx);
      const name = String(args.name || "").trim();
      if (!name) throw new Error("name is required");

      const typeRaw = typeof args.type === "string" && args.type.trim() ? args.type.trim() : "Cloud";
      if (!(VALID_ASSET_TYPES as readonly string[]).includes(typeRaw)) {
        throw new Error(`Invalid type '${typeRaw}'. Valid types: ${VALID_ASSET_TYPES.join(", ")}`);
      }

      const statusRaw =
        typeof args.lifecycle_status === "string" && args.lifecycle_status.trim()
          ? args.lifecycle_status.trim()
          : "Production";
      if (!(VALID_LIFECYCLE_STATUSES as readonly string[]).includes(statusRaw)) {
        throw new Error(
          `Invalid lifecycle_status '${statusRaw}'. Valid statuses: ${VALID_LIFECYCLE_STATUSES.join(", ")}`
        );
      }

      const category =
        typeof args.category === "string" && args.category.trim() ? args.category.trim() : "Application";
      const shortCode = typeof args.short_code === "string" ? args.short_code.trim() || null : null;
      const description = typeof args.description === "string" ? args.description.trim() || null : null;
      const appUrl = typeof args.app_url === "string" ? args.app_url.trim() || null : null;
      const docUrl = typeof args.doc_url === "string" ? args.doc_url.trim() || null : null;
      const businessOwner = typeof args.business_owner === "string" ? args.business_owner.trim() || null : null;
      const technicalOwner = typeof args.technical_owner === "string" ? args.technical_owner.trim() || null : null;
      const notes = typeof args.notes === "string" ? args.notes.trim() || null : null;

      let deptId = await resolveLookupId(
        "departments",
        typeof args.department === "string" ? args.department : undefined
      );
      if (!deptId) {
        const [deptRows] = await db.execute<mysql.RowDataPacket[]>(
          "SELECT id FROM departments ORDER BY name ASC LIMIT 1"
        );
        if (deptRows[0]) deptId = String(deptRows[0].id);
      }

      const [domainId, vendorId, tierId] = await Promise.all([
        resolveLookupId("domains", typeof args.domain === "string" ? args.domain : undefined),
        resolveLookupId("vendors", typeof args.vendor === "string" ? args.vendor : undefined),
        resolveLookupId("tiers", typeof args.tier === "string" ? args.tier : undefined),
      ]);

      const id = randomUUID();
      await withTransaction(async (tx) => {
        const dialect = getDbDialect();
        await tx.execute(
          `INSERT INTO assets
             (id, name, short_code, description, type, category, icon, hero_diagram_id, tier_id, strategy_id, complexity_id, domain_id, vendor_id, lifecycle_status,
              business_owner, technical_owner, sla_availability, sla_rto, sla_rpo,
              go_live_date, retirement_date, app_url, doc_url, notes, created_by_id, created_by_name)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            id,
            name,
            shortCode,
            description,
            typeRaw,
            category,
            "Server",
            null,
            tierId,
            null,
            null,
            domainId,
            vendorId,
            statusRaw,
            businessOwner,
            technicalOwner,
            null,
            null,
            null,
            null,
            null,
            appUrl,
            docUrl,
            notes,
            ctx.userId,
            ctx.name,
          ]
        );

        if (deptId) {
          await tx.execute(
            insertIgnoreSql("asset_departments", ["asset_id", "department_id"], dialect),
            [id, deptId]
          );
        }
      });

      await writeAudit({
        tableName: "assets",
        recordId: id,
        action: "CREATE",
        performedById: ctx.userId,
        performedByName: ctx.name,
        oldValues: null,
        newValues: {
          name,
          shortCode,
          description,
          type: typeRaw,
          category,
          lifecycleStatus: statusRaw,
          appUrl,
          docUrl,
          departmentIds: deptId ? [deptId] : [],
          via: "mcp",
        },
      });

      return [
        `Created Pixxel asset **${name}**`,
        `- **Asset ID**: \`${id}\``,
        `- **Type**: ${typeRaw} | **Category**: ${category} | **Status**: ${statusRaw}`,
        appUrl ? `- **App URL**: ${appUrl}` : null,
        `- **Created By**: ${ctx.name} (${ctx.email})`,
        `\n_Tip: Run \`sync_pixxel_assets\` in Pixxel247 to pull this new asset into Pixxel247 for monitoring._`,
      ]
        .filter(Boolean)
        .join("\n");
    }

    case "update_asset": {
      assertCanWrite(ctx);
      const ident = String(args.asset || "").trim();
      if (!ident) throw new Error("asset identifier is required");
      const existing = await findAssetByIdentifier(ident);
      if (!existing) throw new Error(`Asset '${ident}' was not found in Pixxel.`);

      const updates: string[] = [];
      const params: unknown[] = [];
      const newValues: Record<string, unknown> = {};

      const setField = (col: string, val: unknown) => {
        updates.push(`${col} = ?`);
        params.push(val);
        newValues[col] = val;
      };

      if (typeof args.name === "string" && args.name.trim()) setField("name", args.name.trim());
      if (typeof args.description === "string") setField("description", args.description.trim() || null);
      if (typeof args.app_url === "string") setField("app_url", args.app_url.trim() || null);
      if (typeof args.doc_url === "string") setField("doc_url", args.doc_url.trim() || null);
      if (typeof args.category === "string" && args.category.trim()) setField("category", args.category.trim());
      if (typeof args.business_owner === "string") setField("business_owner", args.business_owner.trim() || null);
      if (typeof args.technical_owner === "string") setField("technical_owner", args.technical_owner.trim() || null);
      if (typeof args.notes === "string") setField("notes", args.notes.trim() || null);

      if (typeof args.type === "string" && args.type.trim()) {
        if (!(VALID_ASSET_TYPES as readonly string[]).includes(args.type.trim())) {
          throw new Error(`Invalid type '${args.type}'.`);
        }
        setField("type", args.type.trim());
      }
      if (typeof args.lifecycle_status === "string" && args.lifecycle_status.trim()) {
        if (!(VALID_LIFECYCLE_STATUSES as readonly string[]).includes(args.lifecycle_status.trim())) {
          throw new Error(`Invalid lifecycle_status '${args.lifecycle_status}'.`);
        }
        setField("lifecycle_status", args.lifecycle_status.trim());
      }

      if (updates.length === 0) {
        return `No fields provided to update for **${existing.name}**.`;
      }

      params.push(existing.id);
      await db.execute(`UPDATE assets SET ${updates.join(", ")} WHERE id = ?`, params);

      await writeAudit({
        tableName: "assets",
        recordId: String(existing.id),
        action: "UPDATE",
        performedById: ctx.userId,
        performedByName: ctx.name,
        oldValues: { name: existing.name, app_url: existing.app_url, lifecycle_status: existing.lifecycle_status },
        newValues: { ...newValues, via: "mcp" },
      });

      return `Updated Pixxel asset **${String(newValues.name || existing.name)}** (\`${existing.id}\`).`;
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
}
