const { extractValidLatLngPair } = require('./geoValidator');

function normalizeNominatimItems(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    const coords = extractValidLatLngPair(item?.lat, item?.lon);
    if (coords.latitude === null || coords.longitude === null) continue;
    const label = String(item?.display_name || '').trim();
    if (!label) continue;
    out.push({
      label,
      latitude: coords.latitude,
      longitude: coords.longitude,
    });
  }
  return out;
}

function normalizePhotonFeatures(features) {
  if (!Array.isArray(features)) return [];
  const out = [];
  for (const f of features) {
    const rawCoords = f?.geometry?.coordinates;
    if (!Array.isArray(rawCoords) || rawCoords.length < 2) continue;
    // GeoJSON order is [longitude, latitude]
    const coords = extractValidLatLngPair(rawCoords[1], rawCoords[0]);
    if (coords.latitude === null || coords.longitude === null) continue;
    const p = f?.properties || {};
    const parts = [p.name, p.street, p.city || p.town || p.village, p.state, p.country]
      .filter((v) => v && String(v).trim() !== '')
      .map((v) => String(v).trim());
    const label = parts.join(', ');
    if (!label) continue;
    out.push({
      label,
      latitude: coords.latitude,
      longitude: coords.longitude,
    });
  }
  return out;
}

/**
 * Key-free address geocoding via OpenStreetMap Nominatim with Photon fallback.
 */
async function searchMapAddresses(rawQuery, { fetchImpl = globalThis.fetch } = {}) {
  const query = String(rawQuery || '').trim();
  if (query.length < 2 || typeof fetchImpl !== 'function') {
    return [];
  }

  try {
    const nomUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=5&q=${encodeURIComponent(query)}`;
    const nomRes = await fetchImpl(nomUrl, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'IQ-POS-App/4.1',
      },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(7000) : undefined,
    });
    if (nomRes && nomRes.ok) {
      const data = await nomRes.json();
      const parsed = normalizeNominatimItems(data);
      if (parsed.length > 0) return parsed;
    }
  } catch (_) {
    // Fall through to Photon
  }

  try {
    const photonUrl = `https://photon.komoot.io/api/?limit=5&q=${encodeURIComponent(query)}`;
    const phRes = await fetchImpl(photonUrl, {
      headers: { Accept: 'application/json' },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(7000) : undefined,
    });
    if (phRes && phRes.ok) {
      const data = await phRes.json();
      return normalizePhotonFeatures(data?.features);
    }
  } catch (_) {
    // Return empty cleanly
  }

  return [];
}

module.exports = {
  normalizeNominatimItems,
  normalizePhotonFeatures,
  searchMapAddresses,
};
