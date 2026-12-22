function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getBrowserMapsApiKey() {
  return String(
    process.env.GOOGLE_MAPS_BROWSER_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      ''
  ).trim();
}

function renderMissingKeyPage(title) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtmlAttr(title)}</title>
  <style>
    body { margin: 0; font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; padding: 20px; box-sizing: border-box; }
    .card { max-width: 440px; width: 100%; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 28px; text-align: center; box-shadow: 0 10px 28px rgba(15,23,42,0.06); }
    .icon { width: 56px; height: 56px; border-radius: 999px; background: #fef3c7; color: #b45309; display: inline-flex; align-items: center; justify-content: center; font-size: 26px; margin-bottom: 14px; }
    h2 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0; font-size: 13.5px; color: #475569; line-height: 1.5; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 6px; font-size: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">!</div>
    <h2>Google Maps API Key Required</h2>
    <p>Set <code>GOOGLE_MAPS_BROWSER_API_KEY</code> in the backend environment with <strong>Maps JavaScript API</strong>, <strong>Places API</strong>, and <strong>Geocoding API</strong> enabled to load embedded maps.</p>
  </div>
</body>
</html>`;
}

/**
 * GET /maps/picker?mode=business|customer&lat=...&lng=...&label=...
 * Lightweight backend-hosted Google Maps picker shared by IQ POS Flutter
 * (Android & Windows WebViews). Posts selections back via postMessage bridge.
 */
function renderMapPicker(req, res) {
  const apiKey = getBrowserMapsApiKey();
  if (!apiKey) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(renderMissingKeyPage('Select Location'));
  }

  const mode = String(req.query?.mode || 'business').toLowerCase() === 'customer' ? 'customer' : 'business';
  const rawLat = Number.parseFloat(String(req.query?.lat ?? ''));
  const rawLng = Number.parseFloat(String(req.query?.lng ?? ''));
  const hasInitial = Number.isFinite(rawLat) && Number.isFinite(rawLng) && rawLat >= -90 && rawLat <= 90 && rawLng >= -180 && rawLng <= 180;
  // Default to central India when no initial location is saved yet.
  const initLat = hasInitial ? rawLat : 13.0827;
  const initLng = hasInitial ? rawLng : 80.2707;
  const initZoom = hasInitial ? 16 : 12;
  const searchPlaceholder = mode === 'customer'
    ? 'Search your delivery address...'
    : 'Search your restaurant or branch address...';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
  <title>Select Location</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; height: 100%; width: 100%; font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; background: #f8fafc; overflow: hidden; }
    .app { display: flex; flex-direction: column; height: 100%; width: 100%; }
    .toolbar { padding: 10px 12px; background: #fff; border-bottom: 1px solid #e2e8f0; display: flex; gap: 8px; align-items: center; z-index: 5; }
    .search-input { flex: 1; height: 40px; border: 1.5px solid #cbd5e1; border-radius: 10px; padding: 0 12px; font-size: 13.5px; color: #0f172a; outline: none; background: #f8fafc; }
    .search-input:focus { border-color: #3db83a; background: #fff; }
    .geo-btn { height: 40px; border: 1.5px solid #cbd5e1; background: #fff; color: #0f172a; border-radius: 10px; padding: 0 12px; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
    .geo-btn:hover { background: #f1f5f9; }
    #map { flex: 1; width: 100%; min-height: 200px; }
    .footer { background: #fff; border-top: 1px solid #e2e8f0; padding: 12px 14px; display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
    .meta { flex: 1; min-width: 180px; }
    .addr { font-size: 13px; font-weight: 600; color: #0f172a; margin-bottom: 2px; line-height: 1.35; }
    .coords { font-size: 11.5px; color: #64748b; }
    .actions { display: flex; gap: 8px; }
    .btn { height: 40px; border-radius: 10px; padding: 0 16px; font-size: 13px; font-weight: 700; cursor: pointer; border: none; }
    .btn-cancel { background: #fff; border: 1px solid #cbd5e1; color: #334155; }
    .btn-save { background: #3db83a; color: #fff; }
    .btn-save:disabled { background: #94a3b8; cursor: not-allowed; }
    .hint { position: absolute; top: 68px; left: 50%; transform: translateX(-50%); background: rgba(15,23,42,0.82); color: #fff; font-size: 11.5px; padding: 6px 12px; border-radius: 999px; pointer-events: none; z-index: 4; white-space: nowrap; }
  </style>
</head>
<body>
  <div class="app">
    <div class="toolbar">
      <input id="searchBox" class="search-input" type="text" placeholder="${escapeHtmlAttr(searchPlaceholder)}" />
      <button id="geoBtn" class="geo-btn" type="button">Use GPS</button>
    </div>
    <div class="hint">Search or drag the pin to set the exact location</div>
    <div id="map"></div>
    <div class="footer">
      <div class="meta">
        <div id="addrText" class="addr">${hasInitial ? 'Loading address...' : 'Click or search on the map to pick a location'}</div>
        <div id="coordText" class="coords">${hasInitial ? `${initLat.toFixed(6)}, ${initLng.toFixed(6)}` : 'No coordinates selected yet'}</div>
      </div>
      <div class="actions">
        <button id="cancelBtn" class="btn btn-cancel" type="button">Cancel</button>
        <button id="saveBtn" class="btn btn-save" type="button" ${hasInitial ? '' : 'disabled'}>Save Location</button>
      </div>
    </div>
  </div>
  <script>
    (function() {
      var state = {
        latitude: ${hasInitial ? initLat : 'null'},
        longitude: ${hasInitial ? initLng : 'null'},
        place_id: null,
        formatted_address: ''
      };
      var map, marker, geocoder;
      var hasInitial = ${hasInitial ? 'true' : 'false'};
      var initPos = { lat: ${initLat}, lng: ${initLng} };

      function postToHost(payload) {
        var msg = JSON.stringify(payload);
        try {
          if (window.IQPosMapChannel && typeof window.IQPosMapChannel.postMessage === 'function') {
            window.IQPosMapChannel.postMessage(msg);
          }
        } catch (e) {}
        try {
          if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
            window.chrome.webview.postMessage(msg);
          }
        } catch (e) {}
        try {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage(payload, '*');
          }
        } catch (e) {}
      }

      function updateFooter() {
        var saveBtn = document.getElementById('saveBtn');
        var coordText = document.getElementById('coordText');
        var addrText = document.getElementById('addrText');
        if (state.latitude !== null && state.longitude !== null) {
          saveBtn.disabled = false;
          coordText.textContent = Number(state.latitude).toFixed(6) + ', ' + Number(state.longitude).toFixed(6);
          addrText.textContent = state.formatted_address || 'Pin placed (ready to save)';
        } else {
          saveBtn.disabled = true;
          coordText.textContent = 'No coordinates selected yet';
        }
      }

      function reverseGeocode(lat, lng) {
        if (!geocoder) return;
        geocoder.geocode({ location: { lat: lat, lng: lng } }, function(results, status) {
          if (status === 'OK' && results && results[0]) {
            state.formatted_address = results[0].formatted_address || '';
            state.place_id = results[0].place_id || null;
          }
          updateFooter();
        });
      }

      function setPin(lat, lng, shouldCenter, shouldGeocode) {
        state.latitude = lat;
        state.longitude = lng;
        var pos = { lat: lat, lng: lng };
        if (!marker) {
          marker = new google.maps.Marker({
            position: pos,
            map: map,
            draggable: true,
            title: 'Selected Location'
          });
          marker.addListener('dragend', function(ev) {
            var p = ev.latLng;
            state.place_id = null;
            setPin(p.lat(), p.lng(), false, true);
          });
        } else {
          marker.setPosition(pos);
        }
        if (shouldCenter) {
          map.panTo(pos);
          if (map.getZoom() < 15) map.setZoom(16);
        }
        updateFooter();
        if (shouldGeocode) reverseGeocode(lat, lng);
      }

      window.initIQPosPicker = function() {
        geocoder = new google.maps.Geocoder();
        map = new google.maps.Map(document.getElementById('map'), {
          center: initPos,
          zoom: ${initZoom},
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false
        });

        if (hasInitial) {
          setPin(initPos.lat, initPos.lng, false, true);
        }

        map.addListener('click', function(ev) {
          state.place_id = null;
          setPin(ev.latLng.lat(), ev.latLng.lng(), false, true);
        });

        var input = document.getElementById('searchBox');
        if (google.maps.places && google.maps.places.Autocomplete) {
          var ac = new google.maps.places.Autocomplete(input, {
            fields: ['geometry', 'formatted_address', 'place_id', 'name']
          });
          ac.bindTo('bounds', map);
          ac.addListener('place_changed', function() {
            var place = ac.getPlace();
            if (!place.geometry || !place.geometry.location) return;
            var loc = place.geometry.location;
            state.place_id = place.place_id || null;
            state.formatted_address = place.formatted_address || place.name || '';
            setPin(loc.lat(), loc.lng(), true, false);
          });
        }

        document.getElementById('geoBtn').addEventListener('click', function() {
          if (!navigator.geolocation) return;
          navigator.geolocation.getCurrentPosition(function(pos) {
            state.place_id = null;
            setPin(pos.coords.latitude, pos.coords.longitude, true, true);
          });
        });

        document.getElementById('cancelBtn').addEventListener('click', function() {
          postToHost({ type: 'cancel' });
        });

        document.getElementById('saveBtn').addEventListener('click', function() {
          if (state.latitude === null || state.longitude === null) return;
          postToHost({
            type: 'location_selected',
            latitude: Number(Number(state.latitude).toFixed(7)),
            longitude: Number(Number(state.longitude).toFixed(7)),
            place_id: state.place_id,
            formatted_address: state.formatted_address
          });
        });

        postToHost({ type: 'map_ready' });
      };
    })();
  </script>
  <script async defer src="https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&libraries=places&callback=initIQPosPicker"></script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(html);
}

/**
 * GET /maps/route-viewer
 * Read-only Maps JavaScript API viewer for IQ POS Admin Delivery monitoring.
 * Draws Restaurant marker, Customer marker, and encoded polyline route returned
 * by GET /api/delivery/orders/:id/route.
 */
function renderRouteViewer(req, res) {
  const apiKey = getBrowserMapsApiKey();
  if (!apiKey) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(renderMissingKeyPage('Delivery Route'));
  }

  const initialPayload = {
    originLat: Number.parseFloat(String(req.query?.oLat ?? '')),
    originLng: Number.parseFloat(String(req.query?.oLng ?? '')),
    destLat: Number.parseFloat(String(req.query?.dLat ?? '')),
    destLng: Number.parseFloat(String(req.query?.dLng ?? '')),
    polyline: String(req.query?.polyline || ''),
    restaurantLabel: String(req.query?.restaurantLabel || 'Restaurant'),
    customerLabel: String(req.query?.customerLabel || 'Customer'),
  };

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Delivery Route</title>
  <style>
    html, body, #map { margin: 0; padding: 0; width: 100%; height: 100%; font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; }
    .legend { position: absolute; bottom: 14px; left: 14px; background: rgba(255,255,255,0.96); border: 1px solid #e2e8f0; border-radius: 10px; padding: 8px 12px; display: flex; gap: 14px; font-size: 12px; font-weight: 600; color: #0f172a; box-shadow: 0 4px 14px rgba(15,23,42,0.12); z-index: 5; }
    .dot { display: inline-block; width: 10px; height: 10px; border-radius: 999px; margin-right: 6px; vertical-align: middle; }
  </style>
</head>
<body>
  <div id="map"></div>
  <div class="legend">
    <span><span class="dot" style="background:#16a34a;"></span>Restaurant</span>
    <span><span class="dot" style="background:#2563eb;"></span>Customer</span>
  </div>
  <script>
    (function() {
      var map, originMarker, destMarker, routeLine;
      var pending = ${JSON.stringify(initialPayload).replace(/</g, '\\u003c')};

      function applyRoute(payload) {
        if (!map || !payload) return;
        var oLat = Number(payload.originLat);
        var oLng = Number(payload.originLng);
        var dLat = Number(payload.destLat);
        var dLng = Number(payload.destLng);
        if (!Number.isFinite(oLat) || !Number.isFinite(oLng) || !Number.isFinite(dLat) || !Number.isFinite(dLng)) {
          return;
        }
        var origin = { lat: oLat, lng: oLng };
        var dest = { lat: dLat, lng: dLng };

        if (originMarker) originMarker.setMap(null);
        if (destMarker) destMarker.setMap(null);
        if (routeLine) routeLine.setMap(null);

        originMarker = new google.maps.Marker({
          position: origin,
          map: map,
          title: payload.restaurantLabel || 'Restaurant',
          label: { text: 'R', color: '#ffffff', fontWeight: '700' },
          icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: 13,
            fillColor: '#16a34a',
            fillOpacity: 1,
            strokeColor: '#ffffff',
            strokeWeight: 2.5
          }
        });

        destMarker = new google.maps.Marker({
          position: dest,
          map: map,
          title: payload.customerLabel || 'Customer',
          label: { text: 'C', color: '#ffffff', fontWeight: '700' },
          icon: {
            path: google.maps.SymbolPath.CIRCLE,
            scale: 13,
            fillColor: '#2563eb',
            fillOpacity: 1,
            strokeColor: '#ffffff',
            strokeWeight: 2.5
          }
        });

        var bounds = new google.maps.LatLngBounds();
        bounds.extend(origin);
        bounds.extend(dest);

        var path = [origin, dest];
        if (payload.polyline && google.maps.geometry && google.maps.geometry.encoding) {
          try {
            var decoded = google.maps.geometry.encoding.decodePath(payload.polyline);
            if (decoded && decoded.length > 0) {
              path = decoded;
              decoded.forEach(function(pt) { bounds.extend(pt); });
            }
          } catch (e) {}
        }

        routeLine = new google.maps.Polyline({
          path: path,
          geodesic: true,
          strokeColor: '#2563eb',
          strokeOpacity: 0.9,
          strokeWeight: 5
        });
        routeLine.setMap(map);

        map.fitBounds(bounds, { top: 44, right: 44, bottom: 64, left: 44 });
      }

      window.renderIQPosRoute = function(payload) {
        pending = payload;
        applyRoute(payload);
      };

      window.initIQPosRouteViewer = function() {
        var center = (Number.isFinite(pending.originLat) && Number.isFinite(pending.originLng))
          ? { lat: pending.originLat, lng: pending.originLng }
          : { lat: 13.0827, lng: 80.2707 };
        map = new google.maps.Map(document.getElementById('map'), {
          center: center,
          zoom: 13,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false
        });
        applyRoute(pending);
      };
    })();
  </script>
  <script async defer src="https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&libraries=geometry&callback=initIQPosRouteViewer"></script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(html);
}

module.exports = {
  renderMapPicker,
  renderRouteViewer,
};
