/**
 * The product and category rules, defined once for the whole portal.
 *
 * Everything that adds a product goes through here: the single Add Product
 * dialog and every row of the bulk grid. Neither knows the field list, the
 * validation, or the payload shape — they render what this exposes and hand
 * back what it asks for. A field added here appears in both, which is the only
 * way two entry paths for the same record stay honest about it.
 *
 * The rules mirror the POS exactly, because both write the same tables through
 * the same endpoints:
 *
 *   POST /api/products    name required, price required and numeric, and
 *                         product_type decides whether modifiers or combo
 *                         items are read at all
 *   POST /api/categories  name required, duplicate name rejected with 409
 *
 * The POS forms are Flutter widgets and cannot be loaded in a browser, so what
 * is shared with them is the contract rather than the code: the same field
 * names, the same required set, the same enum values, and the same two
 * type-specific rules the POS enforces before it will save (a modifier product
 * needs at least one named modifier; a combo needs at least one product).
 */

(function (global) {
  'use strict';

  // ── Vocabulary ────────────────────────────────────────
  // Enum values as the API stores them. Labels are for people; values are the
  // contract, and nothing in the portal should ever type them out inline.

  var PRODUCT_TYPES = [
    {
      value: 'normal',
      label: 'Product',
      hint: 'A single item with one price.',
    },
    {
      value: 'combo',
      label: 'Combo Product',
      hint: 'A bundle sold at its own price.',
    },
  ];

  var STATUSES = [
    { value: 'Active', label: 'Active' },
    { value: 'Inactive', label: 'Inactive' },
  ];

  var STOCK_STATUSES = [
    { value: 'InStock', label: 'In Stock' },
    { value: 'OutOfStock', label: 'Out of Stock' },
  ];

  var TRACK_STOCK_OPTIONS = [
    { value: 'false', label: 'Disabled (Unlimited Stock)' },
    { value: 'true', label: 'Enabled (Track Stock Quantity)' },
  ];

  var LABEL_PRINTER_OPTIONS = [
    { value: 'false', label: 'Disabled (0)' },
    { value: 'true', label: 'Enabled (1)' },
  ];

  var PRODUCT_TAX_TYPES = [
    { value: 'custom', label: 'Custom Tax Percentage' },
    { value: 'tax', label: 'Existing Tax Rate' },
    { value: 'tax_group', label: 'Existing Tax Group' },
  ];

  var WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  var WEEKDAY_ALIASES = {
    mon: 'Mon', monday: 'Mon', '1': 'Mon',
    tue: 'Tue', tues: 'Tue', tuesday: 'Tue', '2': 'Tue',
    wed: 'Wed', weds: 'Wed', wednesday: 'Wed', '3': 'Wed',
    thu: 'Thu', thur: 'Thu', thurs: 'Thu', thursday: 'Thu', '4': 'Thu',
    fri: 'Fri', friday: 'Fri', '5': 'Fri',
    sat: 'Sat', saturday: 'Sat', '6': 'Sat',
    sun: 'Sun', sunday: 'Sun', '7': 'Sun', '0': 'Sun',
  };

  function normalizeDaysList(raw) {
    if (!raw) return [];
    var tokens = Array.isArray(raw) ? raw : String(raw).split(/[,;|]+/);
    var seen = {};
    tokens.forEach(function (t) {
      var mapped = WEEKDAY_ALIASES[String(t || '').trim().toLowerCase()];
      if (mapped) seen[mapped] = true;
    });
    return WEEKDAYS.filter(function (d) { return seen[d]; });
  }

  function normalizeDaysCsv(raw) {
    var list = normalizeDaysList(raw);
    return list.length ? list.join(',') : null;
  }

  function toYmdValue(raw) {
    if (!raw) return '';
    var s = String(raw).trim();
    var m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  }

  function toTimeInputValue(raw) {
    if (!raw) return '';
    var s = String(raw).trim();
    var m = s.match(/^(\d{1,2}):(\d{2})/);
    if (!m) return '';
    var hh = m[1].length < 2 ? '0' + m[1] : m[1];
    return hh + ':' + m[2];
  }

  /**
   * Every column the product form writes, in the order it is presented.
   *
   * `key` is the API field name, so a payload is built by walking this list
   * rather than by naming fields one at a time in each caller.
   */
  var FIELDS = [
    { key: 'name', label: 'Product name', type: 'text', required: true, maxlength: 150, placeholder: 'Chicken Biryani' },
    { key: 'price', label: 'Price', type: 'number', required: true, step: '0.01', min: '0', placeholder: '0.00' },
    { key: 'category_id', label: 'Category', type: 'category' },
    { key: 'subtitle', label: 'Subtitle', type: 'text', maxlength: 255, placeholder: 'Serves one' },
    { key: 'sku', label: 'SKU', type: 'text', maxlength: 100, placeholder: 'SKU-001' },
    { key: 'brand', label: 'Brand', type: 'text', maxlength: 100, placeholder: 'House' },
    { key: 'track_stock', label: 'Track Stock', type: 'select', options: TRACK_STOCK_OPTIONS, def: 'false' },
    { key: 'label_printer_enabled', label: 'Label Printer', type: 'select', options: LABEL_PRINTER_OPTIONS, def: 'false' },
    { key: 'stock', label: 'Stock Quantity', type: 'number', step: '1', min: '0', placeholder: '0' },
    { key: 'status', label: 'Status', type: 'select', options: STATUSES, def: 'Active' },
    { key: 'stock_status', label: 'Availability', type: 'select', options: STOCK_STATUSES, def: 'InStock' },
    { key: 'image_url', label: 'Image', type: 'image' },
  ];

  /** Blank values for one product, used by both a fresh dialog and a new row. */
  function emptyProduct(productType) {
    return {
      name: '',
      price: '',
      category_id: '',
      subtitle: '',
      sku: '',
      brand: '',
      track_stock: 'false',
      label_printer_enabled: 'false',
      stock: '',
      status: 'Active',
      stock_status: 'InStock',
      image_url: '',
      product_type: productType || 'normal',
      modifiers: [],
      combo_item_ids: [],
      serving_start_date: '',
      serving_end_date: '',
      serving_start_time: '',
      serving_end_time: '',
      serving_days: '',
      serving_sequence: '',
      product_tax_enabled: 'false',
      product_tax_type: 'custom',
      product_tax_id: '',
      product_tax_group_id: '',
      product_tax_name: '',
      product_tax_percentage: '',
      _variationState: global.Portal.VariationBuilder
        ? global.Portal.VariationBuilder.stateFromApi(null)
        : { has_variations: false, selected_attr_ids: [], selected_options_by_attr: {}, variations: [] },
      // Tracks how many image uploads are currently in flight for this draft.
      // The submit handler blocks until this reaches 0, preventing a race where
      // the user clicks Save before the upload XHR has come back.
      _uploading: 0,
    };
  }

  /** Normalises image URLs to clean relative paths so they resolve consistently in the portal. */
  function normalizeImageUrl(url) {
    if (!url) return '';
    var str = String(url).trim();
    if (!str) return '';
    var match = str.match(/\/uploads\/[^?#\s]+/);
    if (match) {
      return match[0];
    }
    return str;
  }

  /** Reads an API product row back into the shape the form edits. */
  function fromApi(row, locationId) {
    var normalizedType = row.product_type === 'combo' ? 'combo' : 'normal';
    var draft = emptyProduct(normalizedType);
    draft.name = row.name || '';
    draft.price = row.price === null || row.price === undefined ? '' : String(row.price);
    draft.category_id = row.category_id === null || row.category_id === undefined ? '' : String(row.category_id);
    draft.subtitle = row.subtitle || '';
    draft.sku = row.sku || '';
    draft.brand = row.brand || '';
    var isTracked = row.track_stock === true || row.track_stock === 1 || row.track_stock === '1' || row.track_stock === 'true';
    draft.track_stock = isTracked ? 'true' : 'false';
    var isLabelEnabled =
      row.label_printer_enabled === true ||
      row.label_printer_enabled === 1 ||
      row.label_printer_enabled === '1' ||
      row.label_printer_enabled === 'true';
    draft.label_printer_enabled = isLabelEnabled ? 'true' : 'false';
    draft.stock = isTracked && row.stock !== null && row.stock !== undefined ? String(row.stock) : '';
    draft.status = row.status === 'Inactive' ? 'Inactive' : 'Active';
    draft.stock_status = row.stock_status === 'OutOfStock' ? 'OutOfStock' : 'InStock';
    draft.image_url = normalizeImageUrl(row.image_url || '');
    draft.modifiers = (row.modifiers || []).map(function (m) {
      return { name: m.name || '', price: m.price === null || m.price === undefined ? '' : String(m.price) };
    });
    draft.combo_item_ids = (row.combo_items || []).map(function (c) {
      return c.id;
    });
    draft.serving_start_date = toYmdValue(row.serving_start_date);
    draft.serving_end_date = toYmdValue(row.serving_end_date);
    draft.serving_start_time = toTimeInputValue(row.serving_start_time);
    draft.serving_end_time = toTimeInputValue(row.serving_end_time);
    draft.serving_days = normalizeDaysList(row.serving_days).join(',');
    draft.serving_sequence = row.serving_sequence === null || row.serving_sequence === undefined ? '' : String(row.serving_sequence);
    var isProdTaxEnabled =
      row.product_tax_enabled === true ||
      row.product_tax_enabled === 1 ||
      row.product_tax_enabled === '1' ||
      row.product_tax_enabled === 'true';
    draft.product_tax_enabled = isProdTaxEnabled ? 'true' : 'false';
    draft.product_tax_type = row.product_tax_type ||
      (row.product_tax_group_id ? 'tax_group' : (row.product_tax_id ? 'tax' : 'custom'));
    draft.product_tax_id = row.product_tax_id !== null && row.product_tax_id !== undefined && Number(row.product_tax_id) > 0
      ? String(row.product_tax_id)
      : '';
    draft.product_tax_group_id = row.product_tax_group_id !== null && row.product_tax_group_id !== undefined && Number(row.product_tax_group_id) > 0
      ? String(row.product_tax_group_id)
      : '';
    draft.product_tax_name = row.product_tax_name || '';
    draft.product_tax_percentage = row.product_tax_percentage !== null && row.product_tax_percentage !== undefined
      ? String(row.product_tax_percentage)
      : '';
    draft._variationState = global.Portal.VariationBuilder
      ? global.Portal.VariationBuilder.stateFromApi(row, locationId)
      : { has_variations: Boolean(row.has_variations), selected_attr_ids: [], selected_options_by_attr: {}, variations: row.variations || [] };
    return draft;
  }

  // ── Field rendering ───────────────────────────────────

  /**
   * Renders one form control for a field definition and draft value.
   *
   * The image field gets a preview box below it. When editing an existing
   * product the existing image_url is shown immediately. When the user picks a
   * new file, products.js shows a local FileReader preview instantly and then
   * replaces it with the server URL once the upload completes.
   */
  function fieldControl(field, draft, compact) {
    var value = draft[field.key];
    var attrs = 'data-field="' + field.key + '"';

    if (field.type === 'category') {
      // category options are injected by products.js — this placeholder is
      // replaced before the DOM is painted.
      return '<select ' + attrs + '></select>';
    }

    if (field.type === 'select') {
      var opts = (field.options || []).map(function (o) {
        return '<option value="' + o.value + '"' +
          (o.value === (value || field.def) ? ' selected' : '') +
          '>' + escHtml(o.label) + '</option>';
      }).join('');
      return '<select ' + attrs + '>' + opts + '</select>';
    }

    if (field.type === 'image') {
      var previewSrc = normalizeImageUrl(value);
      return (
        '<div class="image-field">' +
          '<input type="file" accept="image/*" ' + attrs + ' data-role="image-file" />' +
          '<span class="image-state" data-role="image-state">' +
            (previewSrc ? 'Uploaded' : (compact ? 'None' : 'No image selected')) +
          '</span>' +
          '<small style="color:#6b7280;font-size:11px;display:block;margin-top:2px;">Max 1 MB</small>' +
        '</div>' +
        // Preview box is hidden by default (CSS display:none) and shown once a
        // URL is set. Always rendered so products.js can find it by selector.
        '<div class="image-preview-wrap' + (previewSrc ? ' show' : '') + '" data-role="image-preview-wrap">' +
          '<img class="image-preview-thumb" data-role="image-preview"' +
            (previewSrc ? ' src="' + escHtml(previewSrc) + '"' : '') +
            ' alt="Product image preview"' +
            ' onerror="this.onerror=null; var w = this.closest(\'.image-preview-wrap\'); if (w) w.classList.remove(\'show\');"' +
            ' />' +
        '</div>'
      );
    }

    return '<input type="' + (field.type === 'number' ? 'number' : 'text') + '" ' + attrs +
      (field.step ? ' step="' + field.step + '"' : '') +
      (field.min  ? ' min="'  + field.min  + '"' : '') +
      (field.maxlength ? ' maxlength="' + field.maxlength + '"' : '') +
      (field.placeholder ? ' placeholder="' + escHtml(field.placeholder) + '"' : '') +
      ' value="' + escHtml(value === null || value === undefined ? '' : value) + '" />';
  }

  /** Minimal HTML escaper — enough for attribute values and text nodes. */
  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── Validation ────────────────────────────────────────

  /**
   * Checks one product against the same rules the POS applies before saving.
   *
   * Returns an array of messages, empty when the draft is good. Every message
   * is returned rather than only the first, because the bulk grid reports a row
   * at a time and a person fixing 500 rows should not have to resubmit to
   * discover the second problem with the same one.
   */
  function validate(draft, opts) {
    var errors = [];

    if (!String(draft.name || '').trim()) {
      errors.push('Product name is required.');
    }

    var priceText = String(draft.price === null || draft.price === undefined ? '' : draft.price).trim();
    if (priceText === '' || isNaN(parseFloat(priceText))) {
      errors.push('Valid price is required.');
    } else if (parseFloat(priceText) < 0) {
      errors.push('Price cannot be negative.');
    }

    var isTracked = draft.track_stock === true || draft.track_stock === 'true' || draft.track_stock === 1 || draft.track_stock === '1';
    var stockText = String(draft.stock === null || draft.stock === undefined ? '' : draft.stock).trim();
    if (isTracked) {
      if (stockText === '') {
        errors.push('Stock quantity is required when stock tracking is enabled.');
      } else if (isNaN(parseInt(stockText, 10)) || parseInt(stockText, 10) < 0) {
        errors.push('Stock must be a whole number of zero or more.');
      }
    }

    if (draft._uploading > 0) {
      errors.push('Image is still uploading — please wait a moment before saving.');
    }

    if (draft.product_type === 'combo' && (draft.combo_item_ids || []).length === 0) {
      errors.push('Select at least one product for the combo.');
    }

    var startDate = String(draft.serving_start_date || '').trim();
    var endDate = String(draft.serving_end_date || '').trim();
    if (startDate && endDate && startDate > endDate) {
      errors.push('Serving end date cannot be earlier than serving start date.');
    }

    var seqText = String(draft.serving_sequence === null || draft.serving_sequence === undefined ? '' : draft.serving_sequence).trim();
    if (seqText !== '' && (!/^-?\d+$/.test(seqText) || parseInt(seqText, 10) < 0)) {
      errors.push('Serving sequence must be a whole number of zero or more.');
    }

    var allowProdTax = !opts || opts.productBasedTaxAllowed !== false;
    var prodTaxEnabled =
      draft.product_tax_enabled === true ||
      draft.product_tax_enabled === 'true' ||
      draft.product_tax_enabled === 1 ||
      draft.product_tax_enabled === '1';
    if (allowProdTax && prodTaxEnabled) {
      var taxType = String(draft.product_tax_type || 'custom').trim();
      if (taxType === 'tax') {
        if (!draft.product_tax_id || !(parseInt(draft.product_tax_id, 10) > 0)) {
          errors.push('Select an existing tax rate for Product-Based Tax.');
        }
      } else if (taxType === 'tax_group') {
        if (!draft.product_tax_group_id || !(parseInt(draft.product_tax_group_id, 10) > 0)) {
          errors.push('Select a tax group for Product-Based Tax.');
        }
      } else {
        var pctText = String(draft.product_tax_percentage === null || draft.product_tax_percentage === undefined ? '' : draft.product_tax_percentage).trim();
        var pctNum = pctText === '' ? NaN : Number(pctText);
        if (pctText === '' || !isFinite(pctNum) || pctNum < 0 || pctNum > 100) {
          errors.push('Product-Based Tax percentage must be a number between 0 and 100.');
        }
      }
    }

    if (draft.product_type !== 'combo' && draft._variationState && global.Portal.VariationBuilder) {
      var varErrors = global.Portal.VariationBuilder.validate(draft._variationState);
      if (varErrors.length > 0) {
        errors = errors.concat(varErrors);
      }
    }

    return errors;
  }

  /**
   * Builds the POST /api/products body.
   *
   * Modifiers and combo items are sent only for the type that owns them — the
   * API ignores the other, and sending both would make a draft that was
   * switched between types carry the leftovers of the one before it.
   */
  function toPayload(draft, opts) {
    var isTracked = draft.track_stock === true || draft.track_stock === 'true' || draft.track_stock === 1 || draft.track_stock === '1';
    var isLabelEnabled =
      draft.label_printer_enabled === true ||
      draft.label_printer_enabled === 'true' ||
      draft.label_printer_enabled === 1 ||
      draft.label_printer_enabled === '1';
    var body = {
      name: String(draft.name || '').trim(),
      subtitle: String(draft.subtitle || '').trim() || null,
      category_id: draft.category_id === '' || draft.category_id === null || draft.category_id === undefined
        ? null
        : parseInt(draft.category_id, 10),
      sku: String(draft.sku || '').trim() || null,
      brand: String(draft.brand || '').trim() || null,
      price: parseFloat(draft.price),
      track_stock: isTracked,
      label_printer_enabled: isLabelEnabled ? 1 : 0,
      stock: isTracked ? (String(draft.stock || '').trim() === '' ? 0 : Math.max(0, parseInt(draft.stock, 10) || 0)) : 0,
      status: draft.status === 'Inactive' ? 'Inactive' : 'Active',
      stock_status: draft.stock_status === 'OutOfStock' ? 'OutOfStock' : 'InStock',
      image_url: String(draft.image_url || '').trim() || null,
      product_type: draft.product_type === 'combo' ? 'combo' : 'normal',
      serving_start_date: String(draft.serving_start_date || '').trim() || null,
      serving_end_date: String(draft.serving_end_date || '').trim() || null,
      serving_start_time: String(draft.serving_start_time || '').trim() || null,
      serving_end_time: String(draft.serving_end_time || '').trim() || null,
      serving_days: normalizeDaysCsv(draft.serving_days),
      serving_sequence: String(draft.serving_sequence === null || draft.serving_sequence === undefined ? '' : draft.serving_sequence).trim() === ''
        ? null
        : parseInt(draft.serving_sequence, 10),
    };

    if (body.product_type === 'combo') {
      body.combo_item_ids = (draft.combo_item_ids || []).map(function (id) {
        return parseInt(id, 10);
      }).filter(function (id) {
        return !isNaN(id);
      });
      body.has_variations = false;
    } else if (draft._variationState && global.Portal.VariationBuilder) {
      var varPayload = global.Portal.VariationBuilder.toPayload(draft._variationState);
      body.has_variations = Boolean(varPayload.has_variations);
      if (varPayload.has_variations) {
        body.variation_attributes = varPayload.variation_attributes;
        body.variations = varPayload.variations;
      }
    }

    if (opts && opts.includeProductTax) {
      var prodTaxEnabled =
        draft.product_tax_enabled === true ||
        draft.product_tax_enabled === 'true' ||
        draft.product_tax_enabled === 1 ||
        draft.product_tax_enabled === '1';
      if (prodTaxEnabled) {
        var taxType = String(draft.product_tax_type || 'custom').trim();
        body.product_tax_enabled = true;
        body.product_tax_type = taxType === 'tax_group' ? 'tax_group' : (taxType === 'tax' ? 'tax' : 'custom');
        body.product_tax_id = body.product_tax_type === 'tax' && draft.product_tax_id ? parseInt(draft.product_tax_id, 10) : null;
        body.product_tax_group_id = body.product_tax_type === 'tax_group' && draft.product_tax_group_id ? parseInt(draft.product_tax_group_id, 10) : null;
        body.product_tax_name = String(draft.product_tax_name || '').trim() || null;
        var pctVal = draft.product_tax_percentage !== null && draft.product_tax_percentage !== undefined && String(draft.product_tax_percentage).trim() !== ''
          ? Number(draft.product_tax_percentage)
          : 0;
        body.product_tax_percentage = isFinite(pctVal) ? pctVal : 0;
      } else {
        body.product_tax_enabled = false;
        body.product_tax_type = null;
        body.product_tax_id = null;
        body.product_tax_group_id = null;
        body.product_tax_name = null;
        body.product_tax_percentage = null;
      }
    }

    return body;
  }

  // ── Category ──────────────────────────────────────────

  function emptyCategory() {
    return { name: '', description: '', status: 'Active', display_order: 0 };
  }

  function validateCategory(draft) {
    var errors = [];
    if (!String(draft.name || '').trim()) errors.push('Category name is required.');
    return errors;
  }

  function categoryToPayload(draft) {
    return {
      name: String(draft.name || '').trim(),
      description: String(draft.description || '').trim() || null,
      status: draft.status === 'Inactive' ? 'Inactive' : 'Active',
      display_order: Math.max(0, parseInt(draft.display_order, 10) || 0),
    };
  }

  // ── Image upload ──────────────────────────────────────

  /**
   * Puts a file through the same POST /api/upload the POS uses and resolves to
   * the served URL, which is what `image_url` holds on a product row.
   *
   * Not routed through Portal.Api: that helper sends JSON, and this is
   * multipart. The session header is attached the same way.
   */
  var MAX_IMAGE_BYTES = 1 * 1024 * 1024; // 1 MB limit

  function uploadImage(file) {
    if (file && file.size > MAX_IMAGE_BYTES) {
      return Promise.reject(new Error('Image must be 1 MB or smaller. Please select a smaller file.'));
    }
    var data = new FormData();
    data.append('image', file);

    return global.Portal.Api.uploadFormData('/api/upload', data)
      .then(function (payload) {
        return payload.path || normalizeImageUrl(payload.imageUrl) || '';
      });
  }


  global.Portal.ProductForm = {
    PRODUCT_TYPES: PRODUCT_TYPES,
    PRODUCT_TAX_TYPES: PRODUCT_TAX_TYPES,
    STATUSES: STATUSES,
    STOCK_STATUSES: STOCK_STATUSES,
    TRACK_STOCK_OPTIONS: TRACK_STOCK_OPTIONS,
    FIELDS: FIELDS,
    WEEKDAYS: WEEKDAYS,
    normalizeDaysList: normalizeDaysList,
    emptyProduct: emptyProduct,
    fromApi: fromApi,
    fieldControl: fieldControl,
    validate: validate,
    toPayload: toPayload,
    emptyCategory: emptyCategory,
    validateCategory: validateCategory,
    categoryToPayload: categoryToPayload,
    MAX_IMAGE_BYTES: MAX_IMAGE_BYTES,
    uploadImage: uploadImage,
    normalizeImageUrl: normalizeImageUrl,
  };
})(window);
