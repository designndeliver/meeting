import { AppError, UA } from './errors';
import { CATEGORIES, DEFAULT_CATEGORIES, categoryOf } from './categories';
import { haversineKm, type LatLon } from './geo';

type Fetch = typeof fetch;

export interface Poi extends LatLon {
  id: string;
  name: string;
  category: string;
  /** street address, when OpenStreetMap has it or a reverse lookup found it */
  address?: string;
}

// Public Overpass can be slow or unreachable from some networks (overpass-api.de itself returned 521
// to Cloudflare Workers), so try several healthy servers in order, each with its own timeout.
// The public instances also shed load in bursts: they queue per source IP, and a Worker's shared
// egress IP is often already at its limit, so one attempt stalls while the next, seconds later,
// gets through. Keep cycling the list with a short pause between attempts until one answers or
// the overall budget below runs out, instead of giving up after a single pass.
const ENDPOINTS: { url: string; timeoutMs: number }[] = [
  { url: 'https://lz4.overpass-api.de/api/interpreter', timeoutMs: 12_000 },
  { url: 'https://overpass-api.de/api/interpreter', timeoutMs: 12_000 },
  { url: 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', timeoutMs: 12_000 },
  { url: 'https://z.overpass-api.de/api/interpreter', timeoutMs: 8_000 },
  { url: 'https://overpass.openstreetmap.fr/api/interpreter', timeoutMs: 8_000 },
];

const BUDGET_MS = 75_000;
const RETRY_PAUSE_MS = 800;

export function buildQuery(seed: LatLon, radiusM: number, categories: readonly string[] = DEFAULT_CATEGORIES): string {
  const around = `(around:${Math.round(radiusM)},${seed.lat.toFixed(5)},${seed.lon.toFixed(5)})`;
  // Group the chosen categories by OSM tag so one clause covers e.g. bar|pub|biergarten.
  const byTag = new Map<string, string[]>();
  for (const c of CATEGORIES) {
    if (!categories.includes(c.key)) continue;
    byTag.set(c.tag, [...(byTag.get(c.tag) ?? []), ...c.values]);
  }
  const parts = [...byTag].map(([tag, values]) => `nw["${tag}"~"^(${values.join('|')})$"]["name"]${around};`);
  return `[out:json][timeout:25];(${parts.join('')});out center 800;`;
}

function addressFromTags(tags: Record<string, string | undefined> | undefined): string | undefined {
  const street = [tags?.['addr:housenumber'], tags?.['addr:street']].filter(Boolean).join(' ');
  if (!street) return undefined;
  return [street, tags?.['addr:city']].filter(Boolean).join(', ');
}

interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string | undefined>;
}

export function parseOverpass(json: { elements?: OverpassElement[] }, seed: LatLon, limit = 800): Poi[] {
  const pois: Poi[] = [];
  for (const el of json.elements ?? []) {
    const name = el.tags?.name;
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (!name || lat == null || lon == null) continue;
    pois.push({
      id: `${el.type}/${el.id}`,
      name,
      lat,
      lon,
      category: categoryOf(el.tags),
      address: addressFromTags(el.tags),
    });
  }
  return pois
    .map((p) => ({ p, d: haversineKm(p, seed) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => x.p);
}

export async function fetchOverpass(query: string, f: Fetch = fetch): Promise<{ elements?: OverpassElement[] }> {
  let lastStatus = 0;
  const deadline = Date.now() + BUDGET_MS;
  for (let i = 0; ; i++) {
    const remaining = deadline - Date.now();
    if (i > 0 && remaining <= 0) break;
    if (i > 0) await new Promise((r) => setTimeout(r, Math.min(RETRY_PAUSE_MS, Math.max(0, deadline - Date.now()))));
    const { url, timeoutMs } = ENDPOINTS[i % ENDPOINTS.length];
    try {
      const res = await f(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadline - Date.now()))),
      });
      if (res.ok) return await res.json();
      lastStatus = res.status;
      console.warn(`overpass ${new URL(url).host} status ${res.status}`);
    } catch (e) {
      // Keep lastStatus: an HTTP status seen earlier describes the failure better than 'network'.
      console.warn(`overpass ${new URL(url).host} failed: ${e instanceof Error ? `${e.name}: ${e.message}` : 'unknown'}`);
    }
  }
  throw new AppError('upstream', `Place lookup is busy right now (${lastStatus || 'network'}). Try again in a moment.`);
}
