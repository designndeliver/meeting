import { AppError, UA } from './errors';
import { haversineKm, type LatLon } from './geo';
import type { Poi } from './overpass';

type Fetch = typeof fetch;

// HeiGIT's POI service (openpoiservice) shares the routing key; since the Nov 2026 move off
// api.openrouteservice.org it lives at api.heigit.org/openpoiservice/v0. It serves the same
// OpenStreetMap data as Overpass but is keyed rather than IP-limited, so it is the fallback
// when the public Overpass mirrors are shedding load. Category ids are openpoiservice's own
// (categories.yml in that project).
const ORS = 'https://api.heigit.org/openpoiservice/v0';

const CATEGORY_IDS: Record<string, number[]> = {
  cafe: [564],
  restaurant: [570],
  fast_food: [566],
  bar: [561, 569, 563],
  gas_station: [596],
  library: [133],
  park: [280],
  mall: [492],
  cinema: [299],
};

const KEY_BY_ID = new Map<number, string>(
  Object.entries(CATEGORY_IDS).flatMap(([key, ids]) => ids.map((id) => [id, key] as [number, string])),
);

interface OrsPoiFeature {
  geometry?: { type?: string; coordinates?: unknown };
  properties?: {
    osm_id?: number | string;
    osm_type?: number | string;
    name?: string;
    category_ids?: { category_id?: number }[];
    osm_tags?: Record<string, string | undefined>;
  };
}

function centroid(geometry: OrsPoiFeature['geometry']): LatLon | null {
  if (!geometry || !Array.isArray(geometry.coordinates)) return null;
  if (geometry.type === 'Point') {
    const [lon, lat] = geometry.coordinates as number[];
    return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
  }
  // Ways and areas come back as lines or polygons: average the outer ring's vertices.
  let ring: unknown = geometry.coordinates;
  while (Array.isArray(ring) && Array.isArray(ring[0]) && Array.isArray((ring[0] as unknown[])[0])) ring = ring[0];
  if (!Array.isArray(ring) || ring.length === 0) return null;
  let lat = 0;
  let lon = 0;
  for (const pair of ring as number[][]) {
    if (!Array.isArray(pair) || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1])) return null;
    lon += pair[0];
    lat += pair[1];
  }
  return { lat: lat / ring.length, lon: lon / ring.length };
}

export function parseOrsPois(json: { features?: OrsPoiFeature[] }, seed: LatLon, limit = 800): Poi[] {
  const pois: Poi[] = [];
  for (const f of json.features ?? []) {
    const p = f.properties ?? {};
    const name = p.osm_tags?.name ?? p.name;
    const at = centroid(f.geometry);
    if (!name || !at) continue;
    const category = (p.category_ids ?? [])
      .map((c) => (typeof c.category_id === 'number' ? KEY_BY_ID.get(c.category_id) : undefined))
      .find((k) => k !== undefined);
    pois.push({
      id: `ors/${p.osm_type ?? 'x'}/${p.osm_id ?? name}`,
      name,
      lat: at.lat,
      lon: at.lon,
      category: category ?? 'place',
    });
  }
  return pois
    .map((p) => ({ p, d: haversineKm(p, seed) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => x.p);
}

export async function fetchOrsPois(
  seed: LatLon,
  radiusM: number,
  categories: readonly string[],
  key: string | undefined,
  f: Fetch = fetch,
): Promise<Poi[]> {
  if (!key) throw new AppError('config', 'Routing is not configured on the server (missing ORS_API_KEY).');
  const ids = [...new Set(categories.flatMap((c) => CATEGORY_IDS[c] ?? []))];
  if (ids.length === 0) return [];
  // The service's request validation has shifted across versions (a buffered-point request with
  // limit and sortby was answered 400 in Dec 2026 while a plain bbox request worked), so try the
  // shapes from richest to plainest; rejections come back in about a second, so this stays cheap.
  const dLat = radiusM / 111_320;
  const dLon = radiusM / (111_320 * Math.cos((seed.lat * Math.PI) / 180));
  const bodies: Record<string, unknown>[] = [
    {
      request: 'pois',
      geometry: { geojson: { type: 'Point', coordinates: [seed.lon, seed.lat] }, buffer: Math.round(radiusM) },
      filters: { category_ids: ids },
      limit: 500,
      sortby: 'distance',
    },
    {
      request: 'pois',
      geometry: { geojson: { type: 'Point', coordinates: [seed.lon, seed.lat] }, buffer: Math.round(radiusM) },
      filters: { category_ids: ids },
      limit: 200,
    },
    {
      request: 'pois',
      geometry: { bbox: [[seed.lon - dLon, seed.lat - dLat], [seed.lon + dLon, seed.lat + dLat]] },
      filters: { category_ids: ids },
      limit: 200,
    },
  ];
  let lastStatus = 0;
  for (const body of bodies) {
    const res = await f(`${ORS}/pois`, {
      method: 'POST',
      headers: { Authorization: key, 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 429 || res.status === 403) {
      throw new AppError('quota', 'The free routing quota is used up for now. Try again later.');
    }
    if (res.ok) return parseOrsPois(await res.json(), seed);
    lastStatus = res.status;
    console.warn(`ors pois status ${res.status}`);
  }
  throw new AppError('upstream', `Place service error (${lastStatus}).`);
}
