/**
 * Portal.VariationBuilder
 * Reusable UI component for enabling product variations, picking attributes/options
 * (e.g. Size: Small/Medium/Large × Colour: Black/Blue/Red), generating Cartesian
 * combination rows, auto-generating unique Code-39 SKUs & barcodes, and editing
 * per-variation price/stock/status.
 */
(function (global) {
  'use strict';

  global.Portal = global.Portal || {};

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function makeVariationKey(options) {
    return (options || [])
      .map(function (o) {
        return Number(o.attribute_id) + ':' + Number(o.option_id);
      })
      .sort()
      .join('|');
  }

  /**
   * Normalizes product variations from API rows (optionally overlaid with a locationId)
   * into an editable state structure.
   */
  function stateFromApi(row, locationId) {
    var hasVars =
      row &&
      (row.has_variations === true ||
        row.has_variations === 1 ||
        row.has_variations === '1' ||
        (Array.isArray(row.variations) && row.variations.length > 0));
    var locNum = locationId ? Number(locationId) : null;

    var rawAttrs = Array.isArray(row && row.variation_attributes) ? row.variation_attributes : [];
    var rawVars = Array.isArray(row && row.variations) ? row.variations : [];

    var selectedOptionsByAttr = {};
    var normalizedVars = rawVars.map(function (v, idx) {
      var opts = Array.isArray(v.options) ? v.options : [];
      opts.forEach(function (o) {
        var aId = Number(o.attribute_id);
        var oId = Number(o.option_id);
        if (!selectedOptionsByAttr[aId]) selectedOptionsByAttr[aId] = [];
        if (selectedOptionsByAttr[aId].indexOf(oId) === -1) {
          selectedOptionsByAttr[aId].push(oId);
        }
      });

      var ov = null;
      if (locNum) {
        if (Array.isArray(v.location_overrides)) {
          ov = v.location_overrides.filter(function (item) {
            return Number(item.location_id) === locNum;
          })[0] || null;
        }
        if (!ov && v.locations && (v.locations[locNum] || v.locations[String(locNum)])) {
          ov = v.locations[locNum] || v.locations[String(locNum)];
        }
      }

      var effPrice = ov && ov.price !== undefined ? ov.price : v.price;
      var effTrack =
        ov && ov.track_stock !== undefined
          ? ov.track_stock
          : v.track_stock;
      var effStock = ov && ov.stock !== undefined ? ov.stock : v.stock;
      var effStockStatus = (ov && ov.stock_status) || v.stock_status || 'InStock';
      var effStatus = (ov && ov.status) || v.status || 'Active';

      return {
        id: v.id ? Number(v.id) : null,
        variation_key: v.variation_key || makeVariationKey(opts),
        combination_label:
          v.combination_label ||
          opts.map(function (o) { return o.option_name || o.name || ''; }).filter(Boolean).join(' - '),
        sku: v.sku || '',
        barcode: v.barcode || '',
        price: effPrice === null || effPrice === undefined ? '' : String(effPrice),
        track_stock: Boolean(effTrack === true || effTrack === 1 || effTrack === '1' || effTrack === 'true'),
        stock: effStock === null || effStock === undefined ? '0' : String(effStock),
        stock_status: effStockStatus === 'OutOfStock' ? 'OutOfStock' : 'InStock',
        status: effStatus === 'Inactive' ? 'Inactive' : 'Active',
        is_default: Boolean(v.is_default === true || v.is_default === 1 || idx === 0),
        options: opts.map(function (o) {
          return {
            attribute_id: Number(o.attribute_id),
            attribute_name: o.attribute_name || '',
            option_id: Number(o.option_id),
            option_name: o.option_name || o.name || '',
            color_hex: o.color_hex || null,
          };
        }),
      };
    });

    var attrOrder = rawAttrs.map(function (a, i) {
      return {
        attribute_id: Number(a.attribute_id || a.id),
        name: a.name || '',
        display_order: a.display_order != null ? Number(a.display_order) : i,
      };
    });

    // Backfill selectedAttributeIds from variations if product_variation_attributes was omitted
    normalizedVars.forEach(function (v) {
      v.options.forEach(function (o) {
        if (!attrOrder.some(function (a) { return a.attribute_id === o.attribute_id; })) {
          attrOrder.push({
            attribute_id: o.attribute_id,
            name: o.attribute_name || ('Attr #' + o.attribute_id),
            display_order: attrOrder.length,
          });
        }
      });
    });

    return {
      has_variations: Boolean(hasVars),
      selected_attr_ids: attrOrder.map(function (a) { return a.attribute_id; }),
      selected_options_by_attr: selectedOptionsByAttr,
      variations: normalizedVars,
    };
  }

  /**
   * Builds the API payload subset from variation builder state.
   */
  function toPayload(state) {
    if (!state || !state.has_variations) {
      return {
        has_variations: false,
        variation_attributes: [],
        variations: [],
      };
    }

    var attrs = (state.selected_attr_ids || []).map(function (aId, idx) {
      return { attribute_id: Number(aId), display_order: idx };
    });

    var hasDefault = (state.variations || []).some(function (v) { return Boolean(v.is_default); });
    var vars = (state.variations || []).map(function (v, idx) {
      var track = Boolean(v.track_stock);
      return {
        id: v.id ? Number(v.id) : undefined,
        variation_key: v.variation_key || makeVariationKey(v.options),
        combination_label: v.combination_label || '',
        sku: String(v.sku || '').trim(),
        barcode: String(v.barcode || '').trim() || null,
        price: v.price === '' || v.price === null || v.price === undefined ? 0 : Number(v.price),
        track_stock: track ? 1 : 0,
        stock: track ? Math.max(0, parseInt(v.stock || '0', 10) || 0) : 0,
        stock_status: v.stock_status === 'OutOfStock' ? 'OutOfStock' : 'InStock',
        status: v.status === 'Inactive' ? 'Inactive' : 'Active',
        is_default: hasDefault ? Boolean(v.is_default) : idx === 0,
        options: (v.options || []).map(function (o) {
          return { attribute_id: Number(o.attribute_id), option_id: Number(o.option_id) };
        }),
      };
    });

    return {
      has_variations: true,
      variation_attributes: attrs,
      variations: vars,
    };
  }

  /**
   * Validates variation builder state; returns array of error messages.
   */
  function validate(state) {
    var errors = [];
    if (!state || !state.has_variations) return errors;

    if (!state.selected_attr_ids || state.selected_attr_ids.length === 0) {
      errors.push('Select at least one variation attribute (e.g. Size or Colour) when Product Variations are enabled.');
      return errors;
    }

    if (!state.variations || state.variations.length === 0) {
      errors.push('Generate at least one variation combination before saving.');
      return errors;
    }

    var seenSku = {};
    var seenBarcode = {};
    state.variations.forEach(function (v, idx) {
      var label = v.combination_label || ('Variation #' + (idx + 1));
      var sku = String(v.sku || '').trim();
      var barcode = String(v.barcode || '').trim();
      var price = Number(v.price);

      if (!sku) {
        errors.push(label + ': SKU is required (click Auto-Generate or enter a SKU).');
      } else {
        var skuKey = sku.toUpperCase();
        if (seenSku[skuKey]) {
          errors.push(label + ': Duplicate variation SKU "' + sku + '".');
        }
        seenSku[skuKey] = true;
      }

      if (barcode) {
        var bcKey = barcode.toUpperCase();
        if (seenBarcode[bcKey]) {
          errors.push(label + ': Duplicate variation barcode "' + barcode + '".');
        }
        seenBarcode[bcKey] = true;
      }

      if (v.price === '' || v.price === null || !isFinite(price) || price < 0) {
        errors.push(label + ': Valid non-negative price is required.');
      }

      if (v.track_stock) {
        var st = parseInt(v.stock, 10);
        if (isNaN(st) || st < 0) {
          errors.push(label + ': Stock must be 0 or greater.');
        }
      }
    });

    return errors;
  }

  /**
   * Generates Cartesian product combinations while preserving existing variation rows by variation_key.
   */
  function buildCombinations(allAttrs, state, defaults) {
    var attrMap = {};
    (allAttrs || []).forEach(function (a) {
      attrMap[Number(a.id)] = a;
    });

    var activeBuckets = [];
    (state.selected_attr_ids || []).forEach(function (aId) {
      var attr = attrMap[Number(aId)];
      if (!attr) return;
      var chosenIds = state.selected_options_by_attr[Number(aId)] || [];
      var chosenOpts = (attr.options || []).filter(function (o) {
        return chosenIds.indexOf(Number(o.id)) !== -1;
      });
      if (chosenOpts.length > 0) {
        activeBuckets.push({ attr: attr, options: chosenOpts });
      }
    });

    if (activeBuckets.length === 0) return [];

    var combos = [[]];
    activeBuckets.forEach(function (bucket) {
      var next = [];
      combos.forEach(function (prefix) {
        bucket.options.forEach(function (opt) {
          next.push(
            prefix.concat([
              {
                attribute_id: Number(bucket.attr.id),
                attribute_name: bucket.attr.name,
                option_id: Number(opt.id),
                option_name: opt.name,
                color_hex: opt.color_hex || null,
              },
            ])
          );
        });
      });
      combos = next;
    });

    var byKey = {};
    (state.variations || []).forEach(function (v) {
      var k = v.variation_key || makeVariationKey(v.options);
      if (k) byKey[k] = v;
    });

    var defPrice = defaults && defaults.price !== undefined && defaults.price !== '' ? String(defaults.price) : '0';
    var defTrack = Boolean(defaults && defaults.track_stock);
    var defStock = defaults && defaults.stock !== undefined && defaults.stock !== '' ? String(defaults.stock) : '0';

    var result = combos.map(function (opts, idx) {
      var key = makeVariationKey(opts);
      var existing = byKey[key];
      var label = opts.map(function (o) { return o.option_name; }).join(' - ');
      if (existing) {
        return Object.assign({}, existing, {
          variation_key: key,
          combination_label: label,
          options: opts,
        });
      }
      return {
        id: null,
        variation_key: key,
        combination_label: label,
        sku: '',
        barcode: '',
        price: defPrice,
        track_stock: defTrack,
        stock: defStock,
        stock_status: 'InStock',
        status: 'Active',
        is_default: idx === 0 && !Object.keys(byKey).length,
        options: opts,
      };
    });

    if (result.length > 0 && !result.some(function (r) { return r.is_default; })) {
      result[0].is_default = true;
    }
    return result;
  }

  /**
   * Mounts an interactive variation builder inside `containerEl`.
   *
   * @param {HTMLElement} containerEl
   * @param {object} opts { productId, state, getDefaults: ()=>({price, track_stock, stock}), lockStructure, onChange }
   */
  function mount(containerEl, opts) {
    if (!containerEl) return null;
    opts = opts || {};
    var state = opts.state || stateFromApi(null);
    var catalogAttrs = [];
    var loadingAttrs = true;
    var attrError = '';
    var busyAction = false;

    function notify() {
      if (typeof opts.onChange === 'function') opts.onChange(state);
    }

    function getDefaults() {
      return typeof opts.getDefaults === 'function' ? opts.getDefaults() || {} : {};
    }

    function loadAttributes() {
      loadingAttrs = true;
      attrError = '';
      render();
      return global.Portal.Api.get('/api/variations/attributes?include_inactive=false')
        .then(function (res) {
          catalogAttrs = (res && res.attributes) || [];
          loadingAttrs = false;
          render();
        })
        .catch(function (err) {
          loadingAttrs = false;
          attrError = err && err.message ? err.message : 'Failed to load variation attributes.';
          render();
        });
    }

    function rebuildCombos() {
      state.variations = buildCombinations(catalogAttrs, state, getDefaults());
      notify();
      render();
    }

    function toggleAttribute(attrId) {
      var idx = state.selected_attr_ids.indexOf(attrId);
      if (idx >= 0) {
        state.selected_attr_ids.splice(idx, 1);
        delete state.selected_options_by_attr[attrId];
      } else {
        state.selected_attr_ids.push(attrId);
        var attrObj = catalogAttrs.filter(function (a) { return Number(a.id) === Number(attrId); })[0];
        var preselectIds = attrObj
          ? (attrObj.options || [])
              .filter(function (o) { return o.status !== 'Inactive'; })
              .map(function (o) { return Number(o.id); })
          : [];
        state.selected_options_by_attr[attrId] = preselectIds;
      }
      rebuildCombos();
    }

    function toggleOption(attrId, optId) {
      var list = state.selected_options_by_attr[attrId] || [];
      var idx = list.indexOf(optId);
      if (idx >= 0) {
        list.splice(idx, 1);
      } else {
        list.push(optId);
      }
      state.selected_options_by_attr[attrId] = list;
      rebuildCombos();
    }

    function handleAutoGenerateCodes() {
      if (!state.variations || state.variations.length === 0 || busyAction) return;
      busyAction = true;
      render();
      global.Portal.Api.post('/api/variations/generate-codes', {
        product_id: opts.productId || null,
        combinations: state.variations.map(function (v) {
          return {
            variation_key: v.variation_key,
            sku: v.sku || null,
            barcode: v.barcode || null,
            options: v.options,
          };
        }),
      })
        .then(function (res) {
          var codes = (res && res.codes) || [];
          var byKey = {};
          codes.forEach(function (c) {
            if (c.variation_key) byKey[c.variation_key] = c;
          });
          state.variations.forEach(function (v, idx) {
            var match = byKey[v.variation_key] || codes[idx];
            if (match) {
              if (!String(v.sku || '').trim() && match.sku) v.sku = match.sku;
              if (!String(v.barcode || '').trim() && match.barcode) v.barcode = match.barcode;
            }
          });
          notify();
          if (global.Portal.toast) global.Portal.toast('Generated unique SKUs & barcodes.');
        })
        .catch(function (err) {
          if (global.Portal.toast) global.Portal.toast(err.message || 'Could not generate codes.', 'error');
        })
        .finally(function () {
          busyAction = false;
          render();
        });
    }

    function handleQuickCreateAttribute() {
      var nameInput = containerEl.querySelector('#vb-new-attr-name');
      var optsInput = containerEl.querySelector('#vb-new-attr-opts');
      var attrName = nameInput ? nameInput.value.trim() : '';
      var rawOpts = optsInput
        ? optsInput.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean)
        : [];
      if (!attrName) {
        if (global.Portal.toast) global.Portal.toast('Enter an attribute name (e.g. Size).', 'error');
        return;
      }
      busyAction = true;
      render();
      global.Portal.Api.post('/api/variations/attributes', {
        name: attrName,
        options: rawOpts.map(function (o, i) { return { name: o, display_order: i }; }),
      })
        .then(function (res) {
          var created = res && res.attribute;
          return loadAttributes().then(function () {
            if (created) {
              if (state.selected_attr_ids.indexOf(created.id) === -1) {
                state.selected_attr_ids.push(created.id);
              }
              state.selected_options_by_attr[created.id] = (created.options || []).map(function (o) { return Number(o.id); });
              rebuildCombos();
            }
            if (global.Portal.toast) global.Portal.toast('Attribute "' + attrName + '" added.');
          });
        })
        .catch(function (err) {
          if (global.Portal.toast) global.Portal.toast(err.message || 'Failed to add attribute.', 'error');
        })
        .finally(function () {
          busyAction = false;
          render();
        });
    }

    function handleQuickAddOption(attrId) {
      var inp = containerEl.querySelector('[data-vb-new-opt="' + attrId + '"]');
      var optName = inp ? inp.value.trim() : '';
      if (!optName) return;
      busyAction = true;
      render();
      global.Portal.Api.post('/api/variations/attributes/' + attrId + '/options', { name: optName })
        .then(function (res) {
          var createdOpt = res && res.option;
          return loadAttributes().then(function () {
            if (createdOpt) {
              if (!state.selected_options_by_attr[attrId]) state.selected_options_by_attr[attrId] = [];
              if (state.selected_options_by_attr[attrId].indexOf(Number(createdOpt.id)) === -1) {
                state.selected_options_by_attr[attrId].push(Number(createdOpt.id));
              }
              rebuildCombos();
            }
          });
        })
        .catch(function (err) {
          if (global.Portal.toast) global.Portal.toast(err.message || 'Failed to add option.', 'error');
        })
        .finally(function () {
          busyAction = false;
          render();
        });
    }

    function render() {
      var showToggle = opts.showToggle !== false;
      var headerHtml =
        '<div class="var-section-head">' +
          (showToggle
            ? '<label class="var-toggle-label">' +
                '<input type="checkbox" id="vb-enable-toggle"' + (state.has_variations ? ' checked' : '') + (opts.lockStructure ? ' disabled' : '') + ' />' +
                '<span>Enable Product Variations (e.g. Size × Colour)</span>' +
              '</label>'
            : '<div class="var-toggle-label">Product Variations Matrix</div>') +
          (state.has_variations
            ? '<span class="badge var-badge-purple">' + (state.variations || []).length + ' combination(s)</span>'
            : '') +
        '</div>';

      if (!state.has_variations) {
        containerEl.innerHTML =
          '<div class="var-section-box">' +
            headerHtml +
            '<div style="font-size:12px;color:#64748b;margin-top:6px;">Turn on to define multiple variation combinations with unique barcodes &amp; SKUs.</div>' +
          '</div>';
        wireBasicEvents();
        return;
      }

      var attrById = {};
      catalogAttrs.forEach(function (a) { attrById[Number(a.id)] = a; });

      var attrChipsHtml = loadingAttrs
        ? '<div style="font-size:12.5px;color:#64748b;margin-top:8px;">Loading variation attributes…</div>'
        : attrError
        ? '<div class="alert alert-error show" style="margin-top:8px;">' + esc(attrError) + '</div>'
        : '<div class="var-attr-chips">' +
            (catalogAttrs.length === 0
              ? '<span style="font-size:12.5px;color:#64748b;">No variation attributes yet. Create one below (e.g. Size or Colour).</span>'
              : catalogAttrs.map(function (a) {
                  var active = state.selected_attr_ids.indexOf(Number(a.id)) !== -1;
                  return (
                    '<button type="button" class="var-chip' + (active ? ' active' : '') + '" data-vb-attr="' + a.id + '"' + (opts.lockStructure ? ' disabled' : '') + '>' +
                      (active ? '✓ ' : '+ ') + esc(a.name) +
                    '</button>'
                  );
                }).join('')) +
          '</div>';

      var quickCreateHtml = opts.lockStructure
        ? ''
        : '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;align-items:center;">' +
            '<input type="text" id="vb-new-attr-name" placeholder="New attribute (e.g. Size)" style="max-width:170px;padding:5px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:12.5px;" />' +
            '<input type="text" id="vb-new-attr-opts" placeholder="Options comma-separated (Small, Medium, Large)" style="flex:1;min-width:210px;padding:5px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:12.5px;" />' +
            '<button type="button" class="btn btn-secondary btn-small" id="vb-create-attr-btn"' + (busyAction ? ' disabled' : '') + '>+ Add Attribute</button>' +
          '</div>';

      var selectedOptionsHtml = state.selected_attr_ids
        .map(function (aId) {
          var attr = attrById[Number(aId)];
          if (!attr) return '';
          var chosen = state.selected_options_by_attr[Number(aId)] || [];
          var pills = (attr.options || []).map(function (o) {
            var isSel = chosen.indexOf(Number(o.id)) !== -1;
            var dot = o.color_hex
              ? '<span class="var-color-dot" style="background:' + esc(o.color_hex) + ';"></span>'
              : '';
            return (
              '<button type="button" class="var-opt-pill' + (isSel ? ' active' : '') + '" data-vb-attr-opt="' + aId + ':' + o.id + '"' + (opts.lockStructure ? ' disabled' : '') + '>' +
                dot + esc(o.name) +
              '</button>'
            );
          }).join('');

          return (
            '<div class="var-opt-card">' +
              '<div class="var-opt-card-head">' +
                '<strong style="font-size:12.5px;">' + esc(attr.name) + '</strong>' +
                '<span style="font-size:11.5px;color:#64748b;">' + chosen.length + ' selected</span>' +
              '</div>' +
              '<div class="var-opt-list">' +
                pills +
                (opts.lockStructure
                  ? ''
                  : '<input type="text" data-vb-new-opt="' + aId + '" placeholder="+ option" style="width:100px;padding:3px 7px;border:1px solid #d1d5db;border-radius:6px;font-size:12px;" />' +
                    '<button type="button" class="btn btn-secondary btn-small" data-vb-add-opt="' + aId + '"' + (busyAction ? ' disabled' : '') + '>Add</button>') +
              '</div>' +
            '</div>'
          );
        })
        .join('');

      var toolbarHtml =
        '<div class="var-toolbar">' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
            '<button type="button" class="btn btn-secondary btn-small" id="vb-regen-btn"' + (opts.lockStructure ? ' disabled' : '') + '>↻ Rebuild Combinations</button>' +
            '<button type="button" class="btn btn-secondary btn-small" id="vb-auto-codes-btn"' + (busyAction || !state.variations.length ? ' disabled' : '') + '>⚡ Auto-Generate SKUs &amp; Barcodes</button>' +
            '<button type="button" class="btn btn-secondary btn-small" id="vb-apply-price-btn"' + (!state.variations.length ? ' disabled' : '') + '>Apply Base Price &amp; Stock to All</button>' +
          '</div>' +
          '<span style="font-size:11.5px;color:#64748b;">Each barcode scans directly to that exact combination in POS.</span>' +
        '</div>';

      var rowsHtml = (state.variations || []).length === 0
        ? '<div style="padding:14px;text-align:center;color:#64748b;font-size:12.5px;">Select attribute options above (e.g. Small, Medium, Large × Black, Blue, Red) to generate combinations.</div>'
        : '<div class="var-matrix-wrap"><table class="var-matrix-table"><thead><tr>' +
            '<th>Variation</th>' +
            '<th>Default</th>' +
            '<th>SKU *</th>' +
            '<th>Barcode</th>' +
            '<th>Price *</th>' +
            '<th>Track</th>' +
            '<th>Stock</th>' +
            '<th>Status</th>' +
            (!opts.lockStructure ? '<th></th>' : '') +
          '</tr></thead><tbody>' +
          state.variations.map(function (v, idx) {
            return (
              '<tr data-vb-row="' + idx + '">' +
                '<td><strong>' + esc(v.combination_label) + '</strong></td>' +
                '<td><input type="radio" name="vb-default-var" data-vb-default="' + idx + '"' + (v.is_default ? ' checked' : '') + ' /></td>' +
                '<td><input type="text" data-vb-field="sku" data-vb-idx="' + idx + '" value="' + esc(v.sku) + '" placeholder="SKU" /></td>' +
                '<td><input type="text" data-vb-field="barcode" data-vb-idx="' + idx + '" value="' + esc(v.barcode) + '" placeholder="Barcode" /></td>' +
                '<td><input type="number" step="0.01" min="0" data-vb-field="price" data-vb-idx="' + idx + '" value="' + esc(v.price) + '" style="min-width:74px;" /></td>' +
                '<td style="text-align:center;"><input type="checkbox" data-vb-field="track_stock" data-vb-idx="' + idx + '"' + (v.track_stock ? ' checked' : '') + ' /></td>' +
                '<td><input type="number" step="1" min="0" data-vb-field="stock" data-vb-idx="' + idx + '" value="' + esc(v.stock) + '"' + (!v.track_stock ? ' disabled' : '') + ' style="min-width:64px;" /></td>' +
                '<td><select data-vb-field="status" data-vb-idx="' + idx + '">' +
                  '<option value="Active"' + (v.status !== 'Inactive' ? ' selected' : '') + '>Active</option>' +
                  '<option value="Inactive"' + (v.status === 'Inactive' ? ' selected' : '') + '>Inactive</option>' +
                '</select></td>' +
                (!opts.lockStructure
                  ? '<td><button type="button" class="btn-link danger" data-vb-remove="' + idx + '">✕</button></td>'
                  : '') +
              '</tr>'
            );
          }).join('') +
          '</tbody></table></div>';

      containerEl.innerHTML =
        '<div class="var-section-box">' +
          headerHtml +
          '<div style="font-size:12px;color:#475569;margin-top:6px;">Select variation attributes:</div>' +
          attrChipsHtml +
          quickCreateHtml +
          selectedOptionsHtml +
          toolbarHtml +
          rowsHtml +
        '</div>';

      wireBasicEvents();
      wireFullEvents();
    }

    function wireBasicEvents() {
      var toggle = containerEl.querySelector('#vb-enable-toggle');
      if (toggle) {
        toggle.addEventListener('change', function () {
          state.has_variations = toggle.checked;
          if (state.has_variations && !loadingAttrs && catalogAttrs.length === 0) {
            loadAttributes();
          }
          notify();
          render();
        });
      }
    }

    function wireFullEvents() {
      containerEl.querySelectorAll('[data-vb-attr]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          toggleAttribute(parseInt(btn.getAttribute('data-vb-attr'), 10));
        });
      });

      containerEl.querySelectorAll('[data-vb-attr-opt]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var parts = btn.getAttribute('data-vb-attr-opt').split(':');
          toggleOption(parseInt(parts[0], 10), parseInt(parts[1], 10));
        });
      });

      var createAttrBtn = containerEl.querySelector('#vb-create-attr-btn');
      if (createAttrBtn) {
        createAttrBtn.addEventListener('click', handleQuickCreateAttribute);
      }
      ['#vb-new-attr-name', '#vb-new-attr-opts'].forEach(function (sel) {
        var inp = containerEl.querySelector(sel);
        if (inp) {
          inp.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleQuickCreateAttribute();
            }
          });
        }
      });

      containerEl.querySelectorAll('[data-vb-add-opt]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          handleQuickAddOption(parseInt(btn.getAttribute('data-vb-add-opt'), 10));
        });
      });
      containerEl.querySelectorAll('[data-vb-new-opt]').forEach(function (inp) {
        inp.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') {
            e.preventDefault();
            handleQuickAddOption(parseInt(inp.getAttribute('data-vb-new-opt'), 10));
          }
        });
      });

      var regenBtn = containerEl.querySelector('#vb-regen-btn');
      if (regenBtn) regenBtn.addEventListener('click', rebuildCombos);

      var autoBtn = containerEl.querySelector('#vb-auto-codes-btn');
      if (autoBtn) autoBtn.addEventListener('click', handleAutoGenerateCodes);

      var applyPriceBtn = containerEl.querySelector('#vb-apply-price-btn');
      if (applyPriceBtn) {
        applyPriceBtn.addEventListener('click', function () {
          var defs = getDefaults();
          state.variations.forEach(function (v) {
            if (defs.price !== undefined && defs.price !== '') v.price = String(defs.price);
            if (defs.track_stock !== undefined) v.track_stock = Boolean(defs.track_stock);
            if (defs.stock !== undefined && defs.stock !== '') v.stock = String(defs.stock);
          });
          notify();
          render();
        });
      }

      containerEl.querySelectorAll('[data-vb-default]').forEach(function (radio) {
        radio.addEventListener('change', function () {
          var dIdx = parseInt(radio.getAttribute('data-vb-default'), 10);
          state.variations.forEach(function (v, i) { v.is_default = i === dIdx; });
          notify();
        });
      });

      containerEl.querySelectorAll('[data-vb-remove]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var rIdx = parseInt(btn.getAttribute('data-vb-remove'), 10);
          state.variations.splice(rIdx, 1);
          if (state.variations.length > 0 && !state.variations.some(function (v) { return v.is_default; })) {
            state.variations[0].is_default = true;
          }
          notify();
          render();
        });
      });

      containerEl.querySelectorAll('[data-vb-field]').forEach(function (el) {
        var evt = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input';
        el.addEventListener(evt, function () {
          var idx = parseInt(el.getAttribute('data-vb-idx'), 10);
          var field = el.getAttribute('data-vb-field');
          var row = state.variations[idx];
          if (!row) return;
          if (field === 'track_stock') {
            row.track_stock = el.checked;
            var stockInput = containerEl.querySelector('[data-vb-field="stock"][data-vb-idx="' + idx + '"]');
            if (stockInput) stockInput.disabled = !el.checked;
          } else {
            row[field] = el.value;
          }
          notify();
        });
      });
    }

    loadAttributes();

    return {
      getState: function () { return state; },
      setState: function (nextState) {
        state = nextState || stateFromApi(null);
        render();
      },
      rerender: render,
      reloadAttributes: loadAttributes,
    };
  }

  global.Portal.VariationBuilder = {
    stateFromApi: stateFromApi,
    toPayload: toPayload,
    validate: validate,
    buildCombinations: buildCombinations,
    mount: mount,
  };
})(window);
