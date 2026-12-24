/**
 * Model search across the free/CC0 libraries an agent actually reaches for, plus the
 * upload path that puts the fetched model into Roblox as a Model asset and inserts it.
 *
 * Search needs no credentials for Poly Haven, Sketchfab (metadata only) and the Roblox
 * Creator Store. Poly Pizza needs a key to search, and Sketchfab needs a token to download.
 * Uploading a downloaded model to Roblox needs an Open Cloud API key with asset:write.
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { envValue } from './config.js';
import { errorMessage } from './log.js';

export type AssetSource = 'polyhaven' | 'polypizza' | 'sketchfab' | 'roblox';

export interface AssetHit {
  id: string;
  source: AssetSource;
  name: string;
  author?: string;
  license?: string;
  polycount?: number;
  thumbnail?: string;
  page?: string;
  /** Whether the asset can be brought into Roblox straight from this bridge. */
  importable: boolean;
  note?: string;
}

const USER_AGENT = 'pineapple-mcp/0.1 (+https://github.com/pineapple-mcp)';
const SEARCH_TIMEOUT_MS = 15_000;

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...headers },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`${response.status} ${response.statusText}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return response.json();
}

function scoreText(query: string, haystack: string): number {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1);
  const text = haystack.toLowerCase();
  let score = 0;
  for (const word of words) {
    if (new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text)) score += 10;
    else if (text.includes(word)) score += 4;
  }
  return score;
}

interface PolyHavenAsset {
  name?: string;
  authors?: Record<string, string>;
  tags?: string[];
  categories?: string[];
  polycount?: number;
  thumbnail_url?: string;
}

let polyHavenCache: { at: number; assets: Record<string, PolyHavenAsset> } | undefined;

async function polyHavenCatalog(): Promise<Record<string, PolyHavenAsset>> {
  if (polyHavenCache && Date.now() - polyHavenCache.at < 10 * 60_000) return polyHavenCache.assets;
  const assets = (await getJson('https://api.polyhaven.com/assets?t=models')) as Record<string, PolyHavenAsset>;
  polyHavenCache = { at: Date.now(), assets };
  return assets;
}

export async function searchPolyHaven(query: string, limit: number): Promise<AssetHit[]> {
  const catalog = await polyHavenCatalog();
  const scored: { slug: string; entry: PolyHavenAsset; score: number }[] = [];
  for (const [slug, entry] of Object.entries(catalog)) {
    const score = scoreText(
      query,
      [slug, entry.name ?? '', ...(entry.tags ?? []), ...(entry.categories ?? [])].join(' '),
    );
    if (score > 0) scored.push({ slug, entry, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ slug, entry }) => ({
    id: `polyhaven:${slug}`,
    source: 'polyhaven' as const,
    name: entry.name ?? slug,
    author: entry.authors ? Object.keys(entry.authors).join(', ') : undefined,
    license: 'CC0',
    polycount: entry.polycount,
    thumbnail: entry.thumbnail_url,
    page: `https://polyhaven.com/a/${slug}`,
    importable: false,
    note: 'glTF with separate textures: convert in Blender first, or pick a Poly Pizza / Sketchfab model for direct import.',
  }));
}

export async function searchPolyPizza(query: string, limit: number): Promise<AssetHit[]> {
  const key = envValue('POLY_PIZZA_KEY');
  if (!key) {
    throw new Error('POLY_PIZZA_KEY is not set, so Poly Pizza cannot be searched.');
  }
  const parsed = (await getJson(
    `https://api.poly.pizza/v1.1/search?q=${encodeURIComponent(query)}&page=1`,
    { 'x-auth-token': key },
  )) as Record<string, unknown> | unknown[];
  const list = Array.isArray(parsed)
    ? parsed
    : ((parsed as Record<string, unknown>).results ??
      (parsed as Record<string, unknown>).data ??
      []) as unknown[];
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .slice(0, limit)
    .map((item) => {
      const id = String(item.Id ?? item.id ?? '');
      const download = String(item.Download ?? item.download ?? '');
      const thumbnail = String(
        item.Thumbnail ?? item.thumbnail ?? (item.thumbnails as Record<string, unknown> | undefined)?.thumbnail ?? '',
      );
      return {
        id: `polypizza:${id}`,
        source: 'polypizza' as const,
        name: String(item.Title ?? item.title ?? item.name ?? id),
        author: String(item.Creator ?? item.creator ?? item.user ?? '') || undefined,
        license: 'CC0 / CC-BY',
        polycount: Number(item.Polygons ?? item.polygons ?? 0) || undefined,
        thumbnail: thumbnail || undefined,
        page: `https://poly.pizza/m/${id}`,
        importable: Boolean(download),
        note: download ? undefined : 'No direct download URL in the search result.',
        downloadUrl: download || undefined,
      };
    });
}

export async function searchSketchfab(query: string, limit: number): Promise<AssetHit[]> {
  const parsed = (await getJson(
    `https://api.sketchfab.com/v3/search?type=models&q=${encodeURIComponent(query)}&downloadable=true&count=${limit}`,
  )) as { results?: Record<string, unknown>[] };
  const token = envValue('SKETCHFAB_TOKEN');
  return (parsed.results ?? []).slice(0, limit).map((item) => {
    const uid = String(item.uid ?? '');
    const thumbnails = (item.thumbnails as { images?: { url?: string }[] } | undefined)?.images ?? [];
    const license = item.license as { label?: string } | undefined;
    return {
      id: `sketchfab:${uid}`,
      source: 'sketchfab' as const,
      name: String(item.name ?? uid),
      author: String((item.user as { displayName?: string } | undefined)?.displayName ?? '') || undefined,
      license: license?.label,
      polycount: Number(item.vertexCount ?? 0) || undefined,
      thumbnail: thumbnails[0]?.url,
      page: String(item.viewerUrl ?? `https://sketchfab.com/3d-models/${uid}`),
      importable: Boolean(token),
      note: token ? undefined : 'Set SKETCHFAB_TOKEN to download this model.',
    };
  });
}

/** Roblox-native assets from the Creator Store: insertable with no external credentials. */
export async function searchRoblox(
  callTool: (tool: string, args: Record<string, unknown>) => Promise<string>,
  query: string,
  limit: number,
): Promise<AssetHit[]> {
  const text = await callTool('search_asset', { query, maxResults: limit, scope: 'auto' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : ((parsed as { results?: unknown }).results as unknown) ?? [];
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .slice(0, limit)
    .map((item) => {
      const assetId = String(item.assetId ?? item.id ?? item.asset_id ?? '');
      return {
        id: `roblox:${assetId}`,
        source: 'roblox' as const,
        name: String(item.name ?? item.assetName ?? assetId),
        author: String(item.creatorName ?? item.creator ?? '') || undefined,
        license: 'Roblox Creator Store',
        thumbnail: typeof item.thumbnailUrl === 'string' ? item.thumbnailUrl : undefined,
        page: `https://create.roblox.com/store/asset/${assetId}`,
        importable: Boolean(assetId),
      };
    })
    .filter((hit) => hit.id !== 'roblox:');
}

/**
 * Search the libraries through the Blender addon, which already holds the user's Sketchfab
 * token and Poly Pizza key. The addon returns text; this parses its bullet list into hits.
 */
export async function searchBlenderLibraries(
  callTool: (tool: string, args: Record<string, unknown>) => Promise<string>,
  sources: AssetSource[],
  query: string,
  limit: number,
): Promise<AssetHit[]> {
  const hits: AssetHit[] = [];
  for (const source of sources) {
    if (!['polyhaven', 'polypizza', 'sketchfab'].includes(source)) continue;
    let text = '';
    try {
      text = await callTool('search_assets', { source, query, limit });
    } catch {
      continue;
    }
    const blocks = text.split(/\n(?=- )/);
    for (const block of blocks) {
      const head = /^-\s+(.+?)\s+\((?:ID|UID):\s*([^)]+)\)/.exec(block.trim());
      if (!head) continue;
      const name = (head[1] ?? '').trim();
      const key = (head[2] ?? '').trim();
      const field = (label: string): string | undefined => {
        const match = new RegExp(`^\\s*${label}:\\s*(.+)$`, 'mi').exec(block);
        return match?.[1]?.trim();
      };
      const tris = Number(field('Tri count') ?? field('Face count') ?? 0);
      hits.push({
        id: `blender:${source}:${key}`,
        source,
        name,
        author: field('Author'),
        license: field('Licence') ?? field('License'),
        polycount: Number.isFinite(tris) && tris > 0 ? tris : undefined,
        importable: false,
        note: `In Blender: blender__import_asset { source: "${source}", id: "${key}" }, then export .glb and bridge_roblox_asset_import { file }.`,
      });
      if (hits.length >= limit * 3) return hits;
    }
  }
  return hits;
}

export interface AssetSearchOptions {
  query: string;
  sources?: AssetSource[];
  limit?: number;
}

export interface AssetSearchReport {
  hits: AssetHit[];
  errors: { source: AssetSource; message: string }[];
}

export async function searchAssets(
  options: AssetSearchOptions,
  robloxCall: (tool: string, args: Record<string, unknown>) => Promise<string>,
): Promise<AssetSearchReport> {
  const query = options.query.trim();
  const limit = Math.min(20, Math.max(1, options.limit ?? 6));
  const sources = options.sources?.length
    ? options.sources
    : (['polyhaven', 'polypizza', 'sketchfab', 'roblox'] as AssetSource[]);

  const errors: { source: AssetSource; message: string }[] = [];
  const jobs: { source: AssetSource; run: () => Promise<AssetHit[]> }[] = [];
  if (sources.includes('polyhaven')) jobs.push({ source: 'polyhaven', run: () => searchPolyHaven(query, limit) });
  if (sources.includes('polypizza')) jobs.push({ source: 'polypizza', run: () => searchPolyPizza(query, limit) });
  if (sources.includes('sketchfab')) jobs.push({ source: 'sketchfab', run: () => searchSketchfab(query, limit) });
  if (sources.includes('roblox')) jobs.push({ source: 'roblox', run: () => searchRoblox(robloxCall, query, limit) });

  const settled = await Promise.all(
    jobs.map(async (job) => {
      try {
        return { source: job.source, hits: await job.run() };
      } catch (error) {
        errors.push({ source: job.source, message: errorMessage(error) });
        return { source: job.source, hits: [] as AssetHit[] };
      }
    }),
  );
  return { hits: settled.flatMap((entry) => entry.hits), errors };
}

export function formatHit(hit: AssetHit): string {
  const bits = [hit.name];
  if (hit.author) bits.push(`by ${hit.author}`);
  if (hit.license) bits.push(hit.license);
  if (hit.polycount) bits.push(`${hit.polycount} tris`);
  const head = `- ${hit.id} — ${bits.join(' · ')}`;
  const tail = [hit.importable ? 'importable' : hit.note, hit.page].filter(Boolean).join(' · ');
  return `${head}${tail ? `\n    ${tail}` : ''}`;
}

function assetsDir(): string {
  const dir = envValue('ASSET_DIR')?.trim() || join(homedir(), '.pineapple-mcp', 'assets');
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function download(url: string, fileName: string): Promise<string> {
  const dir = assetsDir();
  const safe = basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'model.glb';
  const target = join(dir, safe);
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`download failed: ${response.status} ${response.statusText}`);
  }
  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(target));
  return target;
}

async function sketchfabDownloadUrl(uid: string): Promise<string> {
  const token = envValue('SKETCHFAB_TOKEN');
  if (!token) throw new Error('SKETCHFAB_TOKEN is not set, so this model cannot be downloaded.');
  const parsed = (await getJson(`https://api.sketchfab.com/v3/models/${uid}/download`, {
    authorization: `Token ${token}`,
  })) as { glb?: { url?: string }; gltf?: { url?: string } };
  const url = parsed.glb?.url ?? parsed.gltf?.url;
  if (!url) throw new Error('Sketchfab returned no glb download URL for this model.');
  return url;
}

export async function resolveDownload(hit: AssetHit): Promise<{ path: string; contentType: string }> {
  const [, key = ''] = hit.id.split(':');
  if (hit.source === 'polypizza') {
    const record = hit as AssetHit & { downloadUrl?: string };
    if (!record.downloadUrl) throw new Error('This Poly Pizza result has no direct download URL.');
    return { path: await download(record.downloadUrl, `${key || hit.name}.glb`), contentType: 'model/gltf-binary' };
  }
  if (hit.source === 'sketchfab') {
    const url = await sketchfabDownloadUrl(key);
    return { path: await download(url, `${key || hit.name}.glb`), contentType: 'model/gltf-binary' };
  }
  if (hit.source === 'polyhaven') {
    throw new Error(
      `Poly Haven ships ${key} as glTF plus separate texture files, which cannot be uploaded as one Model. ` +
        'Import it in Blender (blender__ tools) and export a .glb, or pick a Poly Pizza / Sketchfab model.',
    );
  }
  throw new Error(`${hit.source} assets do not need downloading: insert the Roblox asset id directly.`);
}

interface UploadCredentials {
  apiKey: string;
  creator: { userId?: string; groupId?: string };
}

/** Open Cloud host. Overridable so the upload path can be exercised against a mock. */
function robloxApiBase(): string {
  return (envValue('ROBLOX_API_BASE') ?? 'https://apis.roblox.com').replace(/\/$/, '');
}

function uploadCredentials(): UploadCredentials {
  const apiKey = envValue('ROBLOX_API_KEY');
  if (!apiKey) {
    throw new Error(
      'Uploading a downloaded model needs a Roblox Open Cloud API key with asset:write. ' +
        'Set PINEAPPLE_MCP_ROBLOX_API_KEY and PINEAPPLE_MCP_ROBLOX_CREATOR (your user id, or "group:<id>").',
    );
  }
  const creatorRaw = (envValue('ROBLOX_CREATOR') ?? '').trim();
  if (!creatorRaw) {
    throw new Error(
      'Set PINEAPPLE_MCP_ROBLOX_CREATOR to the user id that should own the uploaded model ("group:<id>" for a group).',
    );
  }
  const group = /^group:(\d+)$/.exec(creatorRaw);
  if (group) return { apiKey, creator: { groupId: group[1] } };
  if (!/^\d+$/.test(creatorRaw)) {
    throw new Error(`PINEAPPLE_MCP_ROBLOX_CREATOR must be a numeric user id or "group:<id>", got "${creatorRaw}".`);
  }
  return { apiKey, creator: { userId: creatorRaw } };
}

/** Upload a model file to Roblox through the Open Cloud Assets API and wait for the asset id. */
export async function uploadModel(
  filePath: string,
  contentType: string,
  displayName: string,
): Promise<string> {
  const { apiKey, creator } = uploadCredentials();
  if (!existsSync(filePath)) throw new Error(`Model file not found: ${filePath}`);
  const bytes = readFileSync(filePath);
  const form = new FormData();
  form.append(
    'request',
    JSON.stringify({
      assetType: 'Model',
      displayName: displayName.slice(0, 50),
      description: 'Imported by PineappleMCP',
      creationContext: { creator },
    }),
  );
  form.append('fileContent', new Blob([new Uint8Array(bytes)], { type: contentType }), basename(filePath));

  const response = await fetch(`${robloxApiBase()}/assets/v1/assets`, {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'user-agent': USER_AGENT },
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Roblox upload failed (${response.status}): ${text.slice(0, 400)}`);
  const operation = JSON.parse(text) as { path?: string; operationId?: string };
  const operationPath = operation.path ?? (operation.operationId ? `/assets/v1/operations/${operation.operationId}` : undefined);
  if (!operationPath) throw new Error(`Roblox upload returned no operation: ${text.slice(0, 300)}`);

  const url = operationPath.startsWith('http')
    ? operationPath
    : `${robloxApiBase()}/assets/v1/${operationPath.replace(/^\/?assets\/v1\//, '').replace(/^\//, '')}`;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const poll = await fetch(url, { headers: { 'x-api-key': apiKey, 'user-agent': USER_AGENT } });
    if (!poll.ok) continue;
    const status = (await poll.json()) as {
      done?: boolean;
      response?: { assetId?: string | number };
      error?: { message?: string };
    };
    if (status.done) {
      if (status.error?.message) throw new Error(`Roblox upload failed: ${status.error.message}`);
      const assetId = status.response?.assetId;
      if (assetId) return String(assetId);
      throw new Error('Roblox upload completed without an asset id.');
    }
  }
  throw new Error('Roblox upload is still processing after 60s; check the Creator Dashboard.');
}
