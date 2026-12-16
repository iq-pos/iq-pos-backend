/**
 * Shared geolocation coordinate validation & formatting helpers.
 * Ensures invalid, out-of-range, or default (0, 0) coordinates are never persisted or displayed.
 */

function parseCoordinate(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) return null;
  return num;
}

function isValidCoordinatePair(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90) return false;
  if (lng < -180 || lng > 180) return false;
  if (lat === 0 && lng === 0) return false;
  return true;
}

function extractValidLatLngPair(rawLat, rawLng) {
  const lat = parseCoordinate(rawLat);
  const lng = parseCoordinate(rawLng);
  if (lat === null || lng === null || !isValidCoordinatePair(lat, lng)) {
    return { latitude: null, longitude: null };
  }
  return {
    latitude: Number(lat.toFixed(7)),
    longitude: Number(lng.toFixed(7)),
  };
}

function validateCoordinatePairInput(rawLat, rawLng) {
  const lat = parseCoordinate(rawLat);
  const lng = parseCoordinate(rawLng);

  if (lat === null || lng === null) {
    return {
      valid: false,
      latitude: null,
      longitude: null,
      message: 'Both latitude and longitude are required and must be valid numbers.',
    };
  }
  if (lat < -90 || lat > 90) {
    return {
      valid: false,
      latitude: null,
      longitude: null,
      message: 'Latitude must be between -90 and 90 degrees.',
    };
  }
  if (lng < -180 || lng > 180) {
    return {
      valid: false,
      latitude: null,
      longitude: null,
      message: 'Longitude must be between -180 and 180 degrees.',
    };
  }
  if (lat === 0 && lng === 0) {
    return {
      valid: false,
      latitude: null,
      longitude: null,
      message: 'Please select an actual location on the map (0, 0 is not allowed).',
    };
  }

  return {
    valid: true,
    latitude: Number(lat.toFixed(7)),
    longitude: Number(lng.toFixed(7)),
    message: null,
  };
}

function normalizePhoneForMatch(phone) {
  const raw = String(phone || '').trim();
  const digits = raw.replace(/\D+/g, '');
  return { raw, digits };
}

function phonesMatch(storedPhone, inputPhone) {
  const a = normalizePhoneForMatch(storedPhone);
  const b = normalizePhoneForMatch(inputPhone);
  if (!a.raw || !b.raw) return false;
  if (a.raw.toLowerCase() === b.raw.toLowerCase()) return true;
  if (a.digits.length >= 7 && b.digits.length >= 7) {
    if (a.digits === b.digits) return true;
    // Allow matching with vs without leading country code when last 10 digits match identically
    if (a.digits.length >= 10 && b.digits.length >= 10 && a.digits.slice(-10) === b.digits.slice(-10)) {
      return true;
    }
  }
  return false;
}

module.exports = {
  parseCoordinate,
  isValidCoordinatePair,
  extractValidLatLngPair,
  validateCoordinatePairInput,
  phonesMatch,
};
