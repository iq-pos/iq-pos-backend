/**
 * Category Management.
 *
 * The same categories the POS reads, through the same endpoints — nothing here
 * writes to a separate table or shape, so a category created in this panel is
 * on the POS category tabs on its next fetch, with no migration step.
 *
 * The field set, the required rule and the Active/Inactive vocabulary come from
 * Portal.ProductForm rather than being retyped here, which is what keeps this
 * page and the product pages agreeing about what a category is.
 */

(function () {
  'use strict';

  var Api = Portal.Api;
  var escapeHtml = Portal.escapeHtml;
  var toast = Portal.toast;
  var Form = Portal.ProductForm;

  if (!Portal.initPage('categories')) return;

  var categoriesState = {
    page: 1,
    limit: 20,
    search: '',
    total: 0,
    totalPages: 1,
  };

  var categories = [];
  var editingId = null;
  var editingLocation = null;

  var host = document.getElementById('table-host');
  var paginationHost = document.getElementById('pagination-host');
  var alertBox = document.getElementById('modal-alert');
  var searchDebounce = null;

  // ── Rendering ─────────────────────────────────────────

  function statusBadge(status) {
    var active = status !== 'Inactive';
    return '<span class="badge ' + (active ? 'badge-active' : 'badge-inactive') +
      '"><span class="dot"></span>' + (active ? 'Active' : 'Inactive') + '</span>';
  }


  function renderStats(stats) {
    if (stats) {
      document.getElementById('stat-total').textContent = stats.total || 0;
      document.getElementById('stat-active').textContent = stats.active || 0;
      document.getElementById('stat-inactive').textContent = stats.inactive || 0;
    } else {
      // Fallback: count from current page
      var active = categories.filter(function (c) { return c.status !== 'Inactive'; }).length;
      document.getElementById('stat-total').textContent = categoriesState.total || categories.length;
      document.getElementById('stat-active').textContent = active;
      document.getElementById('stat-inactive').textContent = categories.length - active;
    }
  }

  function renderTable() {
    if (categoriesState.total === 0 && !categoriesState.search) {
      host.innerHTML =
        '<div class="state"><h4>No categories yet</h4>' +
        '<p>Categories group the menu in the POS. Add the first one to start ' +
        'filing products under it.</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    if (categories.length === 0) {
      host.innerHTML =
        '<div class="state"><h4>No matches</h4>' +
        '<p>Nothing matches that search.</p></div>';
      paginationHost.innerHTML = '';
      return;
    }

    host.innerHTML =
      '<div class="table-wrap"><table><thead><tr>' +
        '<th>Name</th><th>Description</th><th>Status</th>' +
        '<th class="actions-col">Actions</th>' +
      '</tr></thead><tbody>' +
      categories.map(function (c) {
        var locMeta = (c.locations || c.location_ids)
          ? '<div style="margin-top:4px;">' + Portal.renderLocationBadges(c, 2) + '</div>'
          : '';
        return '<tr>' +
          '<td><div class="cell-strong">' + escapeHtml(c.name) + '</div>' + locMeta + '</td>' +
          '<td>' + (c.description ? escapeHtml(c.description) : '\u2014') + '</td>' +
          '<td>' + statusBadge(c.status) + '</td>' +
          '<td class="actions-col"><div class="row-actions">' +
            '<button class="btn-link edit" data-act="edit" data-id="' + c.id + '">Edit</button>' +
            '<button class="btn-link danger" data-act="delete" data-id="' + c.id + '">Delete</button>' +
          '</div></td>' +
        '</tr>';
      }).join('') +
      '</tbody></table></div>';

    renderPagination();
  }

  function renderPagination() {
    var total = categoriesState.total;
    var page = categoriesState.page;
    var limit = categoriesState.limit;
    var totalPages = categoriesState.totalPages;

    if (totalPages <= 1) { paginationHost.innerHTML = ''; return; }

    var from = (page - 1) * limit + 1;
    var to = Math.min(page * limit, total);

    var btns = '<button class="pagination-btn" data-page="' + (page - 1) + '"' +
      (page <= 1 ? ' disabled' : '') + '>&#8592; Prev</button>';

    pageWindow(page, totalPages).forEach(function (p, idx, arr) {
      if (idx > 0 && p - arr[idx - 1] > 1) btns += '<span class="pagination-ellipsis">…</span>';
      btns += '<button class="pagination-btn' + (p === page ? ' active' : '') + '" data-page="' + p + '">' + p + '</button>';
    });

    btns += '<button class="pagination-btn" data-page="' + (page + 1) + '"' +
      (page >= totalPages ? ' disabled' : '') + '>Next &#8594;</button>';

    paginationHost.innerHTML =
      '<div class="pagination-wrap">' +
        '<span class="pagination-info">Showing ' + from + '\u2013' + to + ' of ' + total + ' categories</span>' +
        '<div class="pagination-controls">' + btns + '</div>' +
      '</div>';

    paginationHost.querySelectorAll('[data-page]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        var p = parseInt(btn.getAttribute('data-page'), 10);
        if (p < 1 || p > totalPages) return;
        categoriesState.page = p;
        load();
      });
    });
  }

  function pageWindow(current, total) {
    var pages = [];
    for (var p = 1; p <= total; p++) {
      if (p === 1 || p === total || (p >= current - 2 && p <= current + 2)) pages.push(p);
    }
    return pages;
  }

  // ── Data ──────────────────────────────────────────────

  function load() {
    host.innerHTML = '<div class="state"><div class="spinner"></div><p>Loading categories\u2026</p></div>';
    paginationHost.innerHTML = '';
    var url = '/api/categories?page=' + categoriesState.page + '&limit=' + categoriesState.limit;
    if (categoriesState.search) url += '&search=' + encodeURIComponent(categoriesState.search);
    return Api.get(url)
      .then(function (payload) {
        categories = payload.categories || [];
        var pagination = payload.pagination || {};
        categoriesState.total = pagination.total || 0;
        categoriesState.totalPages = pagination.totalPages || 1;
        renderStats(null);
        renderTable();
      })
      .catch(function (error) {
        host.innerHTML = '<div class="state"><h4>Could not load categories</h4><p>' +
          escapeHtml(error.message) + '</p></div>';
      });
  }

  // ── Modal ─────────────────────────────────────────────

  function showAlert(message) {
    alertBox.textContent = message;
    alertBox.className = 'alert alert-error show';
  }

  function clearAlert() {
    alertBox.className = 'alert alert-error';
  }

  function readForm() {
    return {
      name: document.getElementById('cat_name').value,
      description: document.getElementById('cat_description').value,
      status: document.getElementById('cat_status').value,
      display_order: document.getElementById('cat_display_order').value,
    };
  }

  function writeForm(draft) {
    document.getElementById('cat_name').value = draft.name || '';
    document.getElementById('cat_description').value = draft.description || '';
    document.getElementById('cat_status').value = draft.status || 'Active';
    document.getElementById('cat_display_order').value =
      draft.display_order !== undefined && draft.display_order !== null ? String(draft.display_order) : '0';
  }

  var categoryLocPicker = null;
  var initialCatMasterJson = '';
  var catMasterToggle = document.getElementById('cat_update_master');
  function catMasterSnapshot(d) {
    d = d || readForm();
    return JSON.stringify({
      name: String(d.name || '').trim(),
      description: String(d.description || '').trim(),
    });
  }
  function syncCatMasterAutoCheck() {
    if (!editingLocation || !catMasterToggle) return;
    catMasterToggle.checked = catMasterSnapshot(readForm()) !== initialCatMasterJson;
  }
  document.getElementById('cat_name').addEventListener('input', syncCatMasterAutoCheck);
  document.getElementById('cat_description').addEventListener('input', syncCatMasterAutoCheck);

  function openCategoryFormModal(category, locationObj) {
    editingId = category ? category.id : null;
    editingLocation = locationObj || null;
    var eff = (category && locationObj)
      ? Portal.getEffectiveValuesForLocation(category, locationObj.id)
      : category;

    document.getElementById('modal-title').textContent =
      eff ? ('Edit Category' + (locationObj ? ' — ' + locationObj.name : '')) : 'Add Category';
    document.getElementById('modal-save').textContent =
      eff ? 'Save Changes' : 'Save Category';

    writeForm(eff
      ? {
          name: eff.name,
          description: eff.description,
          status: eff.status,
          display_order: eff.display_order,
        }
      : Form.emptyCategory());

    clearAlert();
    Portal.renderEditingLocationBanner('cat-edit-loc-banner', editingLocation);

    var masterWrap = document.getElementById('cat-update-master-wrap');
    var locPickerHost = document.getElementById('category-location-picker');
    document.getElementById('cat_name').disabled = false;
    document.getElementById('cat_description').disabled = false;
    if (editingLocation) {
      initialCatMasterJson = catMasterSnapshot(readForm());
      if (masterWrap) masterWrap.style.display = '';
      if (catMasterToggle) catMasterToggle.checked = false;
      categoryLocPicker = null;
      if (locPickerHost) {
        locPickerHost.innerHTML = '';
        locPickerHost.style.display = 'none';
      }
    } else {
      initialCatMasterJson = '';
      if (masterWrap) masterWrap.style.display = 'none';
      if (locPickerHost) locPickerHost.style.display = '';
      categoryLocPicker = Portal.LocationPicker.mount('category-location-picker', {
        mode: 'multi',
        includeInactive: Boolean(category),
        selectedIds: category ? (category.location_ids || (category.location_id ? [category.location_id] : [])) : undefined,
        label: 'Visible in Locations *',
      });
    }

    Portal.openModal('category-modal');
    document.getElementById('cat_name').focus();
  }

  function openModal(category) {
    if (!category) {
      openCategoryFormModal(null, null);
      return;
    }

    var CATEGORY_FIELDS = [
      {
        name: 'status',
        label: 'Status',
        type: 'select',
        options: ['Active', 'Inactive'],
        defaultValue: 'Active',
      },
      {
        name: 'display_order',
        label: 'Display Order',
        type: 'number',
        min: 0,
        step: 1,
        defaultValue: 0,
      },
    ];

    Portal.LocationEditSelector.open({
      entityTitle: 'Edit Category — ' + (category.name || ''),
      record: category,
      fields: CATEGORY_FIELDS,
      getLocationSummary: function (loc, ov) {
        var eff = ov || category;
        var st = eff.status || 'Active';
        var ord = eff.display_order !== undefined && eff.display_order !== null ? eff.display_order : 0;
        return st + ' • Display Order: ' + ord;
      },
      onSelectLocation: function (loc) {
        Api.get('/api/categories/' + category.id, { locationId: loc.id })
          .then(function (res) {
            var latest = (res && res.category) ? res.category : category;
            openCategoryFormModal(latest, loc);
          })
          .catch(function () {
            openCategoryFormModal(category, loc);
          });
      },
      onAssignLocations: function (assignments, sourceLocId) {
        return Api.put('/api/categories/' + category.id, {
          edit_scope: 'assign_locations',
          source_location_id: sourceLocId,
          new_location_assignments: assignments,
        }).then(function () {
          toast('Category assigned to selected location(s).');
          return load();
        });
      },
    });
  }

  function closeModal() {
    Portal.closeModal('category-modal');
    editingId = null;
    editingLocation = null;
  }

  function submit(event) {
    event.preventDefault();
    clearAlert();

    var draft = readForm();
    var masterChanged = Boolean(editingLocation && (catMasterSnapshot(draft) !== initialCatMasterJson));
    var isMasterAllowed = !editingLocation || masterChanged || Boolean(catMasterToggle && catMasterToggle.checked);
    if (isMasterAllowed) {
      var errors = Form.validateCategory(draft);
      if (errors.length > 0) {
        showAlert(errors.join(' '));
        return;
      }
    }

    var locErr = (!editingLocation && categoryLocPicker) ? categoryLocPicker.validate() : null;
    if (locErr) {
      showAlert(locErr);
      return;
    }

    var body;
    var reqOpts;
    if (editingId && editingLocation) {
      body = {
        edit_scope: 'location',
        location_id: editingLocation.id,
        status: draft.status === 'Inactive' ? 'Inactive' : 'Active',
        display_order: Math.max(0, parseInt(draft.display_order, 10) || 0),
      };
      if (isMasterAllowed) {
        body.update_master = true;
        body.name = String(draft.name || '').trim();
        body.description = String(draft.description || '').trim() || null;
      }
      reqOpts = { locationId: editingLocation.id };
    } else {
      body = Form.categoryToPayload(draft);
      if (categoryLocPicker) {
        body.location_ids = categoryLocPicker.getSelectedIds();
      }
    }

    var saveBtn = document.getElementById('modal-save');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    var request = editingId
      ? Api.put('/api/categories/' + editingId, body, reqOpts)
      : Api.post('/api/categories', body);

    request
      .then(function () {
        toast(editingId ? 'Category updated.' : 'Category created.');
        closeModal();
        return load();
      })
      .catch(function (error) {
        // 409 is the duplicate-name rule the API enforces, and it belongs next
        // to the field rather than in a corner toast the user has to catch.
        showAlert(error.message);
      })
      .finally(function () {
        saveBtn.disabled = false;
        saveBtn.textContent = editingId ? 'Save Changes' : 'Save Category';
      });
  }

  // ── Row actions ───────────────────────────────────────

  function remove(id) {
    var category = categories.filter(function (c) { return c.id === id; })[0];
    if (!category) return;

    Portal.confirmAction({
      title: 'Delete this category?',
      message: 'Products filed under "' + category.name + '" keep their record but ' +
        'lose this category. This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      Api.del('/api/categories/' + id)
        .then(function () {
          toast('Category deleted.');
          return load();
        })
        .catch(function (error) {
          toast(error.message, 'error');
        });
    });
  }

  // ── Wiring ────────────────────────────────────────────

  host.addEventListener('click', function (event) {
    var act = event.target.getAttribute('data-act');
    if (!act) return;
    var id = parseInt(event.target.getAttribute('data-id'), 10);

    if (act === 'edit') {
      openModal(categories.filter(function (c) { return c.id === id; })[0]);
    } else if (act === 'delete') {
      remove(id);
    }
  });

  document.getElementById('add-btn').addEventListener('click', function () {
    openModal(null);
  });
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('category-form').addEventListener('submit', submit);
  Portal.bindModalDismiss('category-modal', closeModal);

  document.getElementById('search').addEventListener('input', function (event) {
    clearTimeout(searchDebounce);
    var term = event.target.value.trim();
    searchDebounce = setTimeout(function () {
      categoriesState.search = term;
      categoriesState.page = 1;
      load();
    }, 300);
  });

  load();

  window.addEventListener('portal:location-change', function () {
    categoriesState.page = 1;
    load();
  });
})();
