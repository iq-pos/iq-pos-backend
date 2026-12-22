/**
 * Validation & formatting helpers for Google Maps coordinates, Routes API
 * distances, and durations shared across locations, customers, and delivery.
 */

function toFiniteNumber(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number.parseFloat(String(raw).trim());
  return Number.isFinite(n) ? n : NaN;
}

/**
 * Parses an optional coordinate pair from a request body.
 * - Neither key provided -> `{ provided: false }`
 * - Both explicitly null/empty -> `{ provided: true, latitude: null, longitude: null, placeId: null, formattedAddress: null }`
 * - Both valid finite numbers in bounds -> `{ provided: true, latitude, longitude, ... }`
 * - Partial or out-of-range -> `{ provided: true, error: '...' }`
 */
function parseOptionalCoordinates(
  body = {},
  {
    latKey = 'latitude',
    lngKey = 'longitude',
    placeIdKey = 'place_id',
    formattedAddressKey = 'formatted_address',
  } = {}
) {
  const hasLat = Object.prototype.hasOwnProperty.call(body, latKey);
  const hasLng = Object.prototype.hasOwnProperty.call(body, lngKey);
  const hasPlaceId = Object.prototype.hasOwnProperty.call(body, placeIdKey);
  const hasFormatted = Object.prototype.hasOwnProperty.call(body, formattedAddressKey);

  if (!hasLat && !hasLng && !hasPlaceId && !hasFormatted) {
    return { provided: false };
  }

  const rawLat = hasLat ? body[latKey] : undefined;
  const rawLng = hasLng ? body[lngKey] : undefined;
  const clearingLat = hasLat && (rawLat === null || rawLat === '');
  const clearingLng = hasLng && (rawLng === null || rawLng === '');

  if ((hasLat && !hasLng) || (!hasLat && hasLng)) {
    return {
      provided: true,
      error: 'Both latitude and longitude must be provided together.',
    };
  }

  if (clearingLat && clearingLng) {
    return {
      provided: true,
      latitude: null,
      longitude: null,
      placeId: null,
      formattedAddress: null,
    };
  }

  if (hasLat && hasLng) {
    const lat = toFiniteNumber(rawLat);
    const lng = toFiniteNumber(rawLng);
    if (lat === null || lng === null || Number.isNaN(lat) || Number.isNaN(lng)) {
      return { provided: true, error: 'Latitude and longitude must be valid numbers.' };
    }
    if (lat < -90 || lat > 90) {
      return { provided: true, error: 'Latitude must be between -90 and 90.' };
    }
    if (lng < -180 || lng > 180) {
      return { provided: true, error: 'Longitude must be between -180 and 180.' };
    }

    const rawPlaceId = hasPlaceId ? body[placeIdKey] : undefined;
    const rawFormatted = hasFormatted ? body[formattedAddressKey] : undefined;
    const placeId =
      rawPlaceId !== undefined && rawPlaceId !== null && String(rawPlaceId).trim() !== ''
        ? String(rawPlaceId).trim().slice(0, 255)
        : null;
    const formattedAddress =
      rawFormatted !== undefined && rawFormatted !== null && String(rawFormatted).trim() !== ''
        ? String(rawFormatted).trim().slice(0, 1000)
        : null;

    return {
      provided: true,
      latitude: Number(lat.toFixed(7)),
      longitude: Number(lng.toFixed(7)),
      placeId,
      formattedAddress,
    };
  }

  return {
    provided: false,
  };
}

function hasValidCoordinates(lat, lng) {
  if (lat === null || lat === undefined || lat === '') return false;
  if (lng === null || lng === undefined || lng === '') return false;
  const nLat = Number(lat);
  const nLng = Number(lng);
  return (
    Number.isFinite(nLat) &&
    Number.isFinite(nLng) &&
    nLat >= -90 &&
    nLat <= 90 &&
    nLng >= -180 &&
    nLng <= 180
  );
}

function parseCoordOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/** Parses Routes API duration string like `"842s"` into integer seconds. */
function parseGoogleDurationSeconds(durationStr) {
  if (typeof durationStr === 'number' && Number.isFinite(durationStr)) {
    return Math.max(0, Math.round(durationStr));
  }
  const match = String(durationStr || '').trim().match(/^(\d+(?:\.\d+)?)s$/);
  if (!match) return null;
  const sec = Number.parseFloat(match[1]);
  return Number.isFinite(sec) ? Math.max(0, Math.round(sec)) : null;
}

function formatDistanceMeters(meters) {
  if (meters === null || meters === undefined || !Number.isFinite(Number(meters))) {
    return null;
  }
  const m = Number(meters);
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(1)} km`;
}

function formatDurationSeconds(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) {
    return null;
  }
  const totalMins = Math.max(1, Math.round(Number(seconds) / 60));
  if (totalMins < 60) return `${totalMins} ${totalMins === 1 ? 'min' : 'mins'}`;
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (mins === 0) return `${hrs} ${hrs === 1 ? 'hr' : 'hrs'}`;
  return `${hrs} ${hrs === 1 ? 'hr' : 'hrs'} ${mins} ${mins === 1 ? 'min' : 'mins'}`;
}

module.exports = {
  parseOptionalCoordinates,
  hasValidCoordinates,
  parseCoordOrNull,
  parseGoogleDurationSeconds,
  formatDistanceMeters,
  formatDurationSeconds,
};
