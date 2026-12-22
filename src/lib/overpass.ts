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
// The public instances also shed load in bursts lasting seconds (one answered 502 "at capacity"
// while another timed out, then the same query succeeded moments later), so make two rounds over
// the list with a short pause between attempts instead of giving up after a single pass.
const ENDPOINTS: { url: string; timeoutMs: number }[] = [
  { url: 'https://lz4.overpass-api.de/api/interpreter', timeoutMs: 15_000 },
  { url: 'https://overpass-api.de/api/interpreter', timeoutMs: 12_000 },
  { url: 'https://z.overpass-api.de/api/interpreter', timeoutMs: 10_000 },
  { url: 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', timeoutMs: 15_000 },
  { url: 'https://overpass.openstreetmap.fr/api/interpreter', timeoutMs: 10_000 },
];

const ROUNDS = 2;
const RETRY_PAUSE_MS = 1_500;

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
  let attempts = 0;
  for (let round = 0; round < ROUNDS; round++) {
    for (const { url, timeoutMs } of ENDPOINTS) {
      if (attempts > 0) await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS));
      attempts++;
      try {
        const res = await f(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
          body: `data=${encodeURIComponent(query)}`,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) return await res.json();
        lastStatus = res.status;
        console.warn(`overpass ${new URL(url).host} status ${res.status}`);
      } catch (e) {
        // Keep lastStatus: an HTTP status seen earlier describes the failure better than 'network'.
        console.warn(`overpass ${new URL(url).host} failed: ${e instanceof Error ? `${e.name}: ${e.message}` : 'unknown'}`);
      }
    }
  }
  throw new AppError('upstream', `Place lookup is busy right now (${lastStatus || 'network'}). Try again in a moment.`);
}
