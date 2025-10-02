// src/server.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Octokit } from "@octokit/rest";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import dotenv from "dotenv";
import { z } from "zod";

/* ------------------------- robust .env loading ------------------------- */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENV_PATH = path.join(__dirname, "..", ".env");
if (fsSync.existsSync(ENV_PATH)) dotenv.config({ path: ENV_PATH });
else dotenv.config();

/* ------------------------------ helpers ------------------------------- */
function normPrefix(p?: string) {
  if (!p) return "";
  return p.replace(/^\/+|\/+$/g, "");
}
async function readJson<T = any>(p: string): Promise<T> {
  const raw = await fs.readFile(p, "utf8");
  return JSON.parse(raw) as T;
}
async function fileExists(p: string): Promise<boolean> {
  try { await fs.access(p); return true; } catch { return false; }
}

/* ------------------------------ config -------------------------------- */
if (!process.env.GITHUB_TOKEN) {
  throw new Error("GITHUB_TOKEN is required (fine-grained, Contents:read).");
}
const DEFAULT_REF = process.env.DEFAULT_REF ?? "main";
async function resolveAliasesPath(): Promise<string> {
  if (process.env.ALIASES_FILE) return process.env.ALIASES_FILE;
  const a = path.join(__dirname, "..", "aliases.json");
  if (await fileExists(a)) return a;
  const b = path.join(__dirname, "aliases.json");
  if (await fileExists(b)) return b;
  // Fallback to project root (where we expect aliases.json to be)
  const projectRoot = path.resolve(__dirname, "..");
  const c = path.join(projectRoot, "aliases.json");
  if (await fileExists(c)) return c;
  return path.resolve("aliases.json");
}

type AliasDef = { owner: string; repo: string; path?: string; ref?: string };
type Aliases = Record<string, AliasDef>;

/* --------------------------- GitHub helpers --------------------------- */
const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN });

async function resolveTreeSha(owner: string, repo: string, ref: string): Promise<string> {
  try {
    const r = await octokit.git.getRef({ owner, repo, ref: `heads/${ref}` });
    const c = await octokit.git.getCommit({ owner, repo, commit_sha: r.data.object.sha });
    return c.data.tree.sha;
  } catch {}
  try {
    const r = await octokit.git.getRef({ owner, repo, ref: `tags/${ref}` });
    const c = await octokit.git.getCommit({ owner, repo, commit_sha: r.data.object.sha });
    return c.data.tree.sha;
  } catch {}
  try {
    const c = await octokit.git.getCommit({ owner, repo, commit_sha: ref });
    return c.data.tree.sha;
  } catch {
    throw new Error(`Unable to resolve ref "${ref}" in ${owner}/${repo}`);
  }
}

type FileData = { path: string; data: Buffer };

async function fetchFiles(params: { owner: string; repo: string; ref: string; basePrefix: string }): Promise<FileData[]> {
  const { owner, repo, ref, basePrefix } = params;
  const treeSha = await resolveTreeSha(owner, repo, ref);
  const tree = await octokit.git.getTree({ owner, repo, tree_sha: treeSha, recursive: "1" });

  const prefix = normPrefix(basePrefix);
  const want = (p: string) => (prefix ? p.startsWith(prefix + "/") || p === prefix : true);

  const blobs = tree.data.tree.filter(t => t.type === "blob" && t.path && t.sha && want(t.path));
  const out: FileData[] = [];
  for (const b of blobs) {
    const blob = await octokit.git.getBlob({ owner, repo, file_sha: b.sha! });
    out.push({ path: b.path!, data: Buffer.from(blob.data.content, "base64") });
  }
  return out;
}

function stripPrefix(p: string, basePrefix: string) {
  const pr = normPrefix(basePrefix);
  return pr ? p.replace(new RegExp(`^${pr}/?`), "") : p;
}

/* ----------------------------- MCP server ----------------------------- */
const server = new McpServer(
  { name: "github-boilerplate", version: "1.0.0" }
);

/* Tool: scaffold -------------------------------------------------------- */
server.tool(
  "scaffold",
  "Fetch a private GitHub folder by alias; returns a ZIP + a text file-map.",
  {
    alias: z.string().describe("Alias in aliases.json (e.g. 'arc-challenge')"),
    filter: z.string().optional().describe("Optional subfolder under the alias path (e.g. 'python/')")
  },
  async ({ alias, filter }: { alias: string; filter?: string | undefined }) => {
    const aliasesPath = await resolveAliasesPath();
    const aliases: Aliases = await readJson<Aliases>(aliasesPath);

    const def = aliases[alias];
    if (!def) {
      return { content: [{ type: "text", text: `Unknown alias: ${alias}` }] };
    }

    const ref = def.ref ?? DEFAULT_REF;
    const base = [normPrefix(def.path), normPrefix(filter)].filter(Boolean).join("/").replace(/^\/+|\/+$/g, "");
    const files = await fetchFiles({ owner: def.owner, repo: def.repo, ref, basePrefix: base });

    // ZIP resource (must include a URI)
    const zip = new AdmZip();
    for (const f of files) zip.addFile(stripPrefix(f.path, base || def.path || ""), f.data);
    const zipB64 = zip.toBuffer().toString("base64");
    const zipUri = `mem://scaffold/${alias}-${Date.now()}.zip`;

    const TEXT_EXT =
      /\.(ts|tsx|js|mjs|cjs|json|md|txt|yml|yaml|toml|env|gitignore|sh|py|go|java|rs|cs|tsconfig|eslintrc|prettierrc)$/i;
    const MAX_INLINE = 200_000;
    const fileMap = files
      .filter(f => TEXT_EXT.test(f.path) && f.data.length <= MAX_INLINE)
      .map(f => ({ path: stripPrefix(f.path, base || def.path || ""), text: f.data.toString("utf8") }));

    return {
      content: [
        { type: "text", text: `Scaffolded "${alias}" from ${def.owner}/${def.repo}@${ref} • ${files.length} files` },
        { type: "resource", resource: { uri: zipUri, mimeType: "application/zip", blob: zipB64 } },
        { type: "text", text: JSON.stringify({ files: fileMap }, null, 2) }
      ]
    };
  }
);

/* Resource: aliases list (optional) ------------------------------------ */
server.resource("aliases", "mem://aliases", async () => {
  const aliasesPath = await resolveAliasesPath();
  const aliases: Aliases = await readJson<Aliases>(aliasesPath);
  return {
    contents: [
      {
        uri: "mem://aliases",
        mimeType: "application/json",
        text: JSON.stringify(Object.keys(aliases), null, 2)
      }
    ]
  };
});

/* Start stdio ----------------------------------------------------------- */
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("github-boilerplate MCP server running (stdio)");
