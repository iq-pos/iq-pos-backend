/**
 * Shared portal runtime: session storage, API calls, and small UI helpers.
 *
 * The portal is served by the same Express app that serves /api, so every
 * request here is same-origin and paths can stay relative.
 */

(function (global) {
  'use strict';

  var STORAGE_KEY = 'pos_portal_session';

  // ── Session ───────────────────────────────────────────
  // The JWT lives in localStorage because the portal is a set of plain static
  // pages with no server-side session; each page load reads it back and every
  // API call re-attaches it as a Bearer header.

  var Session = {
    save: function (token, user) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ token: token, user: user }));
    },

    read: function () {
      try {
        var raw = localStorage.getItem(STORAGE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (error) {
        return null;
      }
    },

    clear: function () {
      localStorage.removeItem(STORAGE_KEY);
    },

    token: function () {
      var session = Session.read();
      return session && session.token ? session.token : null;
    },

    user: function () {
      var session = Session.read();
      return session && session.user ? session.user : null;
    },

    isTokenExpired: function (token) {
      try {
        var parts = String(token || '').split('.');
        if (parts.length !== 3) return true;
        var base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        var padded = base64 + '==='.slice((base64.length + 3) % 4);
        var payload = JSON.parse(atob(padded));
        if (payload && typeof payload.exp === 'number') {
          return payload.exp * 1000 <= Date.now();
        }
        return false;
      } catch (error) {
        return false;
      }
    },
  };

  // ── Location State ────────────────────────────────────

  var _locCache = [];
  var _locDefaultId = null;
  var _locSingleOnly = false;
  var _locPromise = null;
  var _locLoaded = false;

  function locationStorageKey() {
    var user = Session.user();
    var bizId = (user && user.business_id) ? String(user.business_id).trim() : '';
    if (!bizId) {
      try {
        var sp = new URLSearchParams(window.location.search);
        bizId = sp.get('business_id') || sp.get('businessId') || 'default';
      } catch (_) {
        bizId = 'default';
      }
    }
    return 'pos_portal_location_' + bizId;
  }

  function readStoredLocationRaw() {
    try {
      return localStorage.getItem(locationStorageKey());
    } catch (_) {
      return null;
    }
  }

  function writeStoredLocationRaw(val) {
    try {
      if (val === null || val === undefined || val === '') {
        localStorage.removeItem(locationStorageKey());
      } else {
        localStorage.setItem(locationStorageKey(), String(val));
      }
    } catch (_) {}
  }

  function getEffectiveSelectedValue() {
    var stored = readStoredLocationRaw();
    if (stored === 'all') {
      if (!_locSingleOnly) return 'all';
      return _locDefaultId ? String(_locDefaultId) : (_locCache[0] ? String(_locCache[0].id) : '');
    }
    if (stored && /^\d+$/.test(String(stored))) {
      if (_locLoaded && _locCache.length > 0) {
        var exists = _locCache.some(function (l) { return String(l.id) === String(stored); });
        if (!exists) {
          return _locDefaultId ? String(_locDefaultId) : String(_locCache[0].id);
        }
      }
      return String(stored);
    }
    if (_locDefaultId) return String(_locDefaultId);
    if (_locCache.length > 0) return String(_locCache[0].id);
    return '';
  }

  var Location = {
    setSingleOnly: function (flag) {
      _locSingleOnly = Boolean(flag);
    },

    isSingleOnly: function () {
      return _locSingleOnly;
    },

    list: function () {
      return _locCache.slice();
    },

    activeList: function () {
      return _locCache.filter(function (l) { return l.status === 'Active'; });
    },

    getDefaultLocationId: function () {
      if (_locDefaultId) return _locDefaultId;
      var def = _locCache.find(function (l) { return l.is_default; }) || _locCache[0];
      return def ? Number(def.id) : null;
    },

    getById: function (id) {
      var num = Number(id);
      return _locCache.find(function (l) { return Number(l.id) === num; }) || null;
    },

    getSelected: function () {
      var val = getEffectiveSelectedValue();
      return val || null;
    },

    isAllSelected: function () {
      return getEffectiveSelectedValue() === 'all';
    },

    getHeaderValue: function () {
      var val = getEffectiveSelectedValue();
      return val || null;
    },

    resolveForWrite: function () {
      var val = getEffectiveSelectedValue();
      if (val && val !== 'all' && /^\d+$/.test(String(val))) {
        var chosen = Location.getById(Number(val));
        if (!chosen || chosen.status === 'Active') {
          return Number(val);
        }
      }
      var activeDef = _locCache.find(function (l) { return l.is_default && l.status === 'Active'; });
      if (activeDef) return Number(activeDef.id);
      var firstActive = _locCache.find(function (l) { return l.status === 'Active'; });
      if (firstActive) return Number(firstActive.id);
      return Location.getDefaultLocationId();
    },

    setSelected: function (val, opts) {
      opts = opts || {};
      var normalized = (val === 'all' && !_locSingleOnly) ? 'all' : (val ? String(val).trim() : '');
      if (val === 'all' && _locSingleOnly) {
        normalized = _locDefaultId ? String(_locDefaultId) : (_locCache[0] ? String(_locCache[0].id) : '');
      }
      var prev = getEffectiveSelectedValue();
      writeStoredLocationRaw(normalized || null);

      var selectEl = document.getElementById('portal-location-select');
      if (selectEl && normalized) {
        selectEl.value = normalized;
      }

      if (!opts.silent && normalized !== prev) {
        var detail = {
          value: normalized,
          isAll: normalized === 'all',
          locationId: normalized && normalized !== 'all' ? Number(normalized) : null,
          location: normalized && normalized !== 'all' ? Location.getById(Number(normalized)) : null,
        };
        try {
          window.dispatchEvent(new CustomEvent('portal:location-change', { detail: detail }));
        } catch (_) {}
      }
    },

    load: function (force) {
      if (_locPromise && !force) return _locPromise;
      var beforeVal = getEffectiveSelectedValue();
      _locPromise = request('GET', '/api/locations', undefined, { skipLocationHeader: true })
        .then(function (data) {
          _locCache = Array.isArray(data.locations) ? data.locations : [];
          _locDefaultId = data.default_location_id ? Number(data.default_location_id) : null;
          if (!_locDefaultId && _locCache.length > 0) {
            var def = _locCache.find(function (l) { return l.is_default; }) || _locCache[0];
            _locDefaultId = def ? Number(def.id) : null;
          }
          _locLoaded = true;

          var stored = readStoredLocationRaw();
          if (stored && stored !== 'all') {
            var exists = _locCache.some(function (l) { return String(l.id) === String(stored); });
            if (!exists && _locDefaultId) {
              writeStoredLocationRaw(String(_locDefaultId));
            }
          } else if (!stored && _locDefaultId) {
            writeStoredLocationRaw(String(_locDefaultId));
          }

          var afterVal = getEffectiveSelectedValue();
          try {
            window.dispatchEvent(new CustomEvent('portal:locations-loaded', {
              detail: { locations: _locCache.slice(), selected: afterVal },
            }));
          } catch (_) {}

          if (beforeVal && afterVal && beforeVal !== afterVal) {
            try {
              window.dispatchEvent(new CustomEvent('portal:location-change', {
                detail: {
                  value: afterVal,
                  isAll: afterVal === 'all',
                  locationId: afterVal !== 'all' ? Number(afterVal) : null,
                  location: afterVal !== 'all' ? Location.getById(Number(afterVal)) : null,
                },
              }));
            } catch (_) {}
          }
          return _locCache.slice();
        })
        .catch(function () {
          _locLoaded = true;
          return _locCache.slice();
        });
      return _locPromise;
    },

    refresh: function () {
      return Location.load(true).then(function (locs) {
        try {
          window.dispatchEvent(new CustomEvent('portal:locations-updated', { detail: { locations: locs } }));
        } catch (_) {}
        return locs;
      });
    },

    ready: function () {
      return _locPromise || Location.load(false);
    },
  };

  // ── API ───────────────────────────────────────────────

  /**
   * Thrown for any non-2xx response. Carries the HTTP status so callers can
   * tell "you typed something wrong" (409) from "the server broke" (500).
   */
  function ApiError(message, status) {
    this.name = 'ApiError';
    this.message = message;
    this.status = status;
  }
  ApiError.prototype = Object.create(Error.prototype);

  function buildAuthHeaders(extraHeaders, opts) {
    opts = opts || {};
    var headers = Object.assign({}, extraHeaders || {});
    var token = Session.token();
    if (token) headers.Authorization = 'Bearer ' + token;
    var user = Session.user();
    var bizId = user && user.business_id;
    if (!bizId) {
      try {
        var sp = new URLSearchParams(window.location.search);
        bizId = sp.get('business_id') || sp.get('businessId');
      } catch (_) {}
    }
    if (bizId) headers['X-Business-Id'] = String(bizId);
    if (!opts.skipLocationHeader) {
      var locHeader = (opts.locationId !== undefined && opts.locationId !== null && opts.locationId !== '')
        ? String(opts.locationId)
        : Location.getHeaderValue();
      if (locHeader) headers['X-Location-Id'] = locHeader;
    }
    return headers;
  }

  function request(method, path, body, opts) {
    var options = {
      method: method,
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }, opts),
    };
    if (body !== undefined) options.body = JSON.stringify(body);

    return fetch(path, options).then(function (response) {
      // An expired or tampered token invalidates the whole page, not just this
      // call, so the session is dropped and the user is sent back to sign in
      // rather than being left on a screen that can no longer load anything.
      if (response.status === 401) {
        Session.clear();
        if (!/\/portal\/?(index\.html)?$/.test(location.pathname)) {
          location.replace('index.html');
        }
        throw new ApiError('Your session has expired. Please sign in again.', 401);
      }

      return response
        .json()
        .catch(function () {
          throw new ApiError('The server returned an unreadable response.', response.status);
        })
        .then(function (payload) {
          if (!response.ok || payload.success === false) {
            throw new ApiError(
              payload.message || 'Something went wrong. Please try again.',
              response.status
            );
          }
          return payload;
        });
    }, function () {
      throw new ApiError('Cannot reach the server. Check that it is running.', 0);
    });
  }

  function fetchBlob(path, opts) {
    opts = opts || {};
    var options = {
      method: opts.method || 'GET',
      headers: buildAuthHeaders({}, opts),
    };
    if (opts.body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(opts.body);
    }

    return fetch(path, options).then(function (response) {
      if (response.status === 401) {
        Session.clear();
        if (!/\/portal\/?(index\.html)?$/.test(location.pathname)) {
          location.replace('index.html');
        }
        throw new ApiError('Your session has expired. Please sign in again.', 401);
      }

      if (!response.ok) {
        return response
          .json()
          .catch(function () { return {}; })
          .then(function (errJson) {
            throw new ApiError(
              (errJson && errJson.message) || opts.fallbackError || 'Failed to download file.',
              response.status
            );
          });
      }

      var contentDisp = response.headers.get('Content-Disposition') || '';
      var match = contentDisp.match(/filename\*?=(?:UTF-8''|")?([^";\r\n]+)"?/i);
      var filename = match && match[1] ? decodeURIComponent(match[1]) : 'download.xlsx';
      return response.blob().then(function (blob) {
        return { blob: blob, filename: filename };
      });
    }, function () {
      throw new ApiError('Cannot reach the server. Check that it is running.', 0);
    });
  }

  function uploadFormData(path, formData, opts) {
    var options = {
      method: (opts && opts.method) || 'POST',
      headers: buildAuthHeaders({}, opts),
      body: formData,
    };

    return fetch(path, options).then(function (response) {
      if (response.status === 401) {
        Session.clear();
        if (!/\/portal\/?(index\.html)?$/.test(location.pathname)) {
          location.replace('index.html');
        }
        throw new ApiError('Your session has expired. Please sign in again.', 401);
      }

      return response
        .json()
        .catch(function () {
          throw new ApiError('The server returned an unreadable response.', response.status);
        })
        .then(function (payload) {
          if (!response.ok || payload.success === false) {
            throw new ApiError(
              payload.message || 'Something went wrong. Please try again.',
              response.status
            );
          }
          return payload;
        });
    }, function () {
      throw new ApiError('Cannot reach the server. Check that it is running.', 0);
    });
  }

  var Api = {
    authHeaders: buildAuthHeaders,
    get: function (path, opts) {
      return request('GET', path, undefined, opts);
    },
    post: function (path, body, opts) {
      return request('POST', path, body, opts);
    },
    put: function (path, body, opts) {
      return request('PUT', path, body, opts);
    },
    patch: function (path, body, opts) {
      return request('PATCH', path, body, opts);
    },
    del: function (path, opts) {
      return request('DELETE', path, undefined, opts);
    },
    fetchBlob: fetchBlob,
    uploadFormData: uploadFormData,
  };

  // ── Helpers ───────────────────────────────────────────

  /** Escape anything that goes into innerHTML — names and emails are user input. */
  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDate(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (isNaN(date.getTime())) return '—';
    return date.toLocaleDateString(undefined, {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  }

  function initials(name) {
    var text = String(name || '?').trim();
    return text ? text.charAt(0) : '?';
  }

  /** Transient confirmation / error message in the bottom-right corner. */
  function toast(message, type) {
    var stack = document.querySelector('.toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.className = 'toast-stack';
      document.body.appendChild(stack);
    }

    var node = document.createElement('div');
    node.className = 'toast' + (type === 'error' ? ' error' : '');
    // Worded rather than pictured. The two glyphs this replaces were the only
    // thing separating a confirmation from a failure, at the size an emoji
    // renders, in the corner of the screen.
    node.innerHTML =
      '<span class="toast-tag">' + (type === 'error' ? 'Error' : 'Done') +
      '</span><span>' + escapeHtml(message) + '</span>';
    stack.appendChild(node);

    setTimeout(function () {
      node.remove();
    }, 3600);
  }

  global.Portal = {
    Session: Session,
    Location: Location,
    Api: Api,
    ApiError: ApiError,
    escapeHtml: escapeHtml,
    formatDate: formatDate,
    initials: initials,
    toast: toast,
  };
})(window);
