(function () {
  'use strict';

  var user = Portal.initPage('delivery-partners');
  if (!user) return;

  var partners = [];
  var editingId = null;
  var viewingId = null;
  var verifyTargetId = null;
  var resetTargetId = null;
  var revealed = { partnerId: null, password: '', visible: true };

  var searchInput = document.getElementById('partner-search');
  var statusFilter = document.getElementById('partner-status-filter');
  var tableWrap = document.getElementById('partners-table-wrap');

  var modalBg = document.getElementById('partner-modal-bg');
  var modalTitle = document.getElementById('modal-title');
  var form = document.getElementById('partner-form');
  var formError = document.getElementById('partner-form-error');
  var nameInput = document.getElementById('partner-name');
  var phoneInput = document.getElementById('partner-phone');
  var createPwField = document.getElementById('create-password-field');
  var createPwInput = document.getElementById('partner-password');
  var statusInput = document.getElementById('partner-status');
  var editPwPanel = document.getElementById('edit-password-panel');
  var saveBtn = document.getElementById('btn-save-partner');

  var viewModalBg = document.getElementById('view-modal-bg');
  var viewModalSub = document.getElementById('view-modal-sub');
  var viewInfoEl = document.getElementById('view-partner-info');
  var viewPwPanel = document.getElementById('view-password-panel');

  var verifyModalBg = document.getElementById('verify-modal-bg');
  var verifyModalSub = document.getElementById('verify-modal-sub');
  var verifyForm = document.getElementById('verify-form');
  var verifyError = document.getElementById('verify-error');
  var verifyAdminInput = document.getElementById('verify-admin-password');
  var verifySubmitBtn = document.getElementById('btn-submit-verify');

  var resetModalBg = document.getElementById('reset-modal-bg');
  var resetModalSub = document.getElementById('reset-modal-sub');
  var resetForm = document.getElementById('reset-form');
  var resetError = document.getElementById('reset-error');
  var resetNewInput = document.getElementById('reset-new-password');
  var resetConfirmInput = document.getElementById('reset-confirm-password');
  var resetAdminInput = document.getElementById('reset-admin-password');
  var resetSubmitBtn = document.getElementById('btn-submit-reset');

  function getWriteLocation() {
    return Portal.Location.resolveForWrite();
  }

  function findPartner(id) {
    return partners.find(function (x) { return Number(x.id) === Number(id); }) || null;
  }

  function setError(el, msg) {
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.classList.add('open');
    } else {
      el.textContent = '';
      el.classList.remove('open');
    }
  }

  function resetPasswordVisibility(inputId) {
    var input = document.getElementById(inputId);
    if (input) input.type = 'password';
    var btn = document.querySelector('[data-toggle-target="' + inputId + '"]');
    if (btn) btn.textContent = 'Show';
  }

  function clearRevealed() {
    revealed = { partnerId: null, password: '', visible: true };
  }

  function formatDateTime(val) {
    if (!val) return 'Never logged in';
    var d = new Date(val);
    if (isNaN(d.getTime())) return String(val);
    return d.toLocaleString();
  }

  function buildPasswordPanelHtml(p) {
    if (!p) return '';
    var hasPw = Boolean(p.has_password);
    var canView = Boolean(p.can_view_password);
    var isRevealed = Number(revealed.partnerId) === Number(p.id) && revealed.password !== '';
    var masked = revealed.password.replace(/./g, '\u2022');
    var shownPw = revealed.visible ? revealed.password : (masked.length >= 6 ? masked : '\u2022\u2022\u2022\u2022\u2022\u2022');

    var desc = hasPw
      ? 'Password is configured. Admin password verification is required to view or reset it.'
      : 'No password set yet. Click Reset Password to enable Partner App login.';

    var html =
      '<div class="fd-pw-panel">' +
        '<div class="fd-pw-panel-head">' +
          '<div>' +
            '<div class="fd-pw-panel-title">Partner Login Password</div>' +
            '<div class="fd-pw-panel-desc">' + Portal.escapeHtml(desc) + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="fd-pw-btns">';

    if (hasPw) {
      html += '<button type="button" class="btn btn-secondary fd-btn-sm" data-pw-act="view" data-id="' + p.id + '">View Password</button>';
    }
    html += '<button type="button" class="btn btn-primary fd-btn-sm" data-pw-act="reset" data-id="' + p.id + '">Reset Password</button>';
    html += '</div>';

    if (hasPw && !canView) {
      html +=
        '<div class="fd-pw-warn">' +
          'This password was stored as a legacy one-way hash. Click <strong>Reset Password</strong> to set a new viewable password.' +
        '</div>';
    }

    if (isRevealed) {
      html +=
        '<div class="fd-pw-revealed">' +
          '<div style="min-width:0;">' +
            '<div class="fd-pw-revealed-lbl">Verified Partner Password</div>' +
            '<div class="fd-pw-revealed-val">' + Portal.escapeHtml(shownPw) + '</div>' +
          '</div>' +
          '<div style="display:flex; gap:6px; flex-wrap:wrap;">' +
            '<button type="button" class="btn btn-secondary fd-btn-sm" data-pw-act="toggle-vis">' + (revealed.visible ? 'Hide' : 'Show') + '</button>' +
            '<button type="button" class="btn btn-secondary fd-btn-sm" data-pw-act="copy">Copy</button>' +
            '<button type="button" class="btn btn-secondary fd-btn-sm" data-pw-act="lock">Lock</button>' +
          '</div>' +
        '</div>';
    }

    html += '</div>';
    return html;
  }

  function renderViewModal() {
    if (!viewingId) return;
    var p = findPartner(viewingId);
    if (!p) {
      closeViewModal();
      return;
    }
    var activeCls = p.status === 'Active' ? 'active' : 'inactive';
    var pwCls = p.has_password ? 'active' : 'inactive';
    viewModalSub.textContent = p.name + ' \u2022 Location #' + p.location_id;
    viewInfoEl.innerHTML =
      '<div><div class="fd-info-lbl">Partner Name</div><div class="fd-info-val">' + Portal.escapeHtml(p.name) + '</div></div>' +
      '<div><div class="fd-info-lbl">Phone Number</div><div class="fd-info-val">' + Portal.escapeHtml(p.phone) + '</div></div>' +
      '<div><div class="fd-info-lbl">Status</div><div style="margin-top:4px;"><span class="fd-badge ' + activeCls + '">' + Portal.escapeHtml(p.status) + '</span></div></div>' +
      '<div><div class="fd-info-lbl">Password Status</div><div style="margin-top:4px;"><span class="fd-badge ' + pwCls + '">' + (p.has_password ? 'Set' : 'Not Set') + '</span></div></div>' +
      '<div style="grid-column:1 / -1;"><div class="fd-info-lbl">Last Login</div><div style="font-size:13px; color:#334155; margin-top:3px;">' + Portal.escapeHtml(formatDateTime(p.last_login_at)) + '</div></div>';
    viewPwPanel.innerHTML = buildPasswordPanelHtml(p);
  }

  function renderEditPasswordPanel() {
    if (!editingId) {
      editPwPanel.innerHTML = '';
      return;
    }
    editPwPanel.innerHTML = buildPasswordPanelHtml(findPartner(editingId));
  }

  function render() {
    var total = partners.length;
    var active = partners.filter(function (p) { return p.status === 'Active'; }).length;
    document.getElementById('stat-total').textContent = String(total);
    document.getElementById('stat-active').textContent = String(active);
    document.getElementById('stat-inactive').textContent = String(total - active);

    var q = (searchInput.value || '').trim().toLowerCase();
    var st = statusFilter.value || 'All';
    var filtered = partners.filter(function (p) {
      if (st !== 'All' && p.status !== st) return false;
      if (!q) return true;
      return String(p.name || '').toLowerCase().indexOf(q) !== -1 ||
        String(p.phone || '').toLowerCase().indexOf(q) !== -1;
    });

    if (filtered.length === 0) {
      tableWrap.innerHTML = '<p style="text-align:center;color:#64748b;padding:28px;">No delivery partners found for this location.</p>';
      return;
    }

    var rows = filtered.map(function (p) {
      var activeCls = p.status === 'Active' ? 'active' : 'inactive';
      var pwCls = p.has_password ? 'active' : 'inactive';
      return (
        '<tr>' +
          '<td><strong>' + Portal.escapeHtml(p.name) + '</strong></td>' +
          '<td>' + Portal.escapeHtml(p.phone) + '</td>' +
          '<td><span class="fd-badge ' + pwCls + '">' + (p.has_password ? 'Set' : 'Not Set') + '</span></td>' +
          '<td><span class="fd-badge ' + activeCls + '">' + Portal.escapeHtml(p.status) + '</span></td>' +
          '<td style="text-align:right;">' +
            '<div class="fd-actions">' +
              '<button type="button" class="btn btn-secondary fd-btn-sm" data-act="view" data-id="' + p.id + '">View</button>' +
              '<button type="button" class="btn btn-secondary fd-btn-sm" data-act="toggle" data-id="' + p.id + '">' +
                (p.status === 'Active' ? 'Disable' : 'Enable') +
              '</button>' +
              '<button type="button" class="btn btn-secondary fd-btn-sm" data-act="edit" data-id="' + p.id + '">Edit</button>' +
              '<button type="button" class="btn btn-danger fd-btn-sm" data-act="delete" data-id="' + p.id + '">Delete</button>' +
            '</div>' +
          '</td>' +
        '</tr>'
      );
    }).join('');

    tableWrap.innerHTML =
      '<table class="fd-table"><thead><tr><th>Name</th><th>Phone</th><th>Password</th><th>Status</th><th style="text-align:right;">Actions</th></tr></thead><tbody>' +
      rows +
      '</tbody></table>';
  }

  function loadPartners() {
    var locId = getWriteLocation();
    if (!locId) {
      tableWrap.innerHTML = '<p style="text-align:center;color:#64748b;padding:24px;">Select a branch location first.</p>';
      return;
    }
    Portal.Api.get('/api/delivery/partners?location_id=' + encodeURIComponent(locId), { locationId: locId })
      .then(function (res) {
        partners = (res && Array.isArray(res.partners)) ? res.partners : [];
        render();
        if (viewingId) renderViewModal();
        if (editingId) renderEditPasswordPanel();
      })
      .catch(function (err) {
        Portal.toast(err.message || 'Failed to load partners.', 'error');
      });
  }

  function openPartnerModal(partner) {
    clearRevealed();
    editingId = partner ? Number(partner.id) : null;
    modalTitle.textContent = partner ? 'Edit Delivery Partner' : 'Add Delivery Partner';
    saveBtn.textContent = partner ? 'Update Partner' : 'Save Partner';
    nameInput.value = partner ? (partner.name || '') : '';
    phoneInput.value = partner ? (partner.phone || '') : '';
    statusInput.value = partner && partner.status === 'Inactive' ? 'Inactive' : 'Active';
    createPwInput.value = '';
    resetPasswordVisibility('partner-password');
    createPwField.style.display = partner ? 'none' : '';
    setError(formError, '');
    renderEditPasswordPanel();
    modalBg.classList.add('open');
  }

  function closePartnerModal() {
    modalBg.classList.remove('open');
    editingId = null;
    clearRevealed();
  }

  function openViewModal(partner) {
    clearRevealed();
    viewingId = Number(partner.id);
    renderViewModal();
    viewModalBg.classList.add('open');
  }

  function closeViewModal() {
    viewModalBg.classList.remove('open');
    viewingId = null;
    clearRevealed();
    viewPwPanel.innerHTML = '';
  }

  function openVerifyModal(partner) {
    verifyTargetId = Number(partner.id);
    verifyModalSub.textContent = 'Enter your logged-in admin password to view ' + partner.name + '\'s password.';
    verifyAdminInput.value = '';
    resetPasswordVisibility('verify-admin-password');
    setError(verifyError, '');
    verifyModalBg.classList.add('open');
    setTimeout(function () { verifyAdminInput.focus(); }, 30);
  }

  function closeVerifyModal() {
    verifyModalBg.classList.remove('open');
    verifyTargetId = null;
    verifyAdminInput.value = '';
    setError(verifyError, '');
  }

  function openResetModal(partner) {
    resetTargetId = Number(partner.id);
    resetModalSub.textContent = 'Set a new password for ' + partner.name + ' (admin password verification required).';
    resetNewInput.value = '';
    resetConfirmInput.value = '';
    resetAdminInput.value = '';
    resetPasswordVisibility('reset-new-password');
    resetPasswordVisibility('reset-confirm-password');
    resetPasswordVisibility('reset-admin-password');
    setError(resetError, '');
    resetModalBg.classList.add('open');
    setTimeout(function () { resetNewInput.focus(); }, 30);
  }

  function closeResetModal() {
    resetModalBg.classList.remove('open');
    resetTargetId = null;
    resetNewInput.value = '';
    resetConfirmInput.value = '';
    resetAdminInput.value = '';
    setError(resetError, '');
  }

  function handlePasswordPanelClick(e) {
    var btn = e.target.closest('[data-pw-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-pw-act');
    var id = Number(btn.getAttribute('data-id'));

    if (act === 'view') {
      var vp = findPartner(id);
      if (vp) openVerifyModal(vp);
    } else if (act === 'reset') {
      var rp = findPartner(id);
      if (rp) openResetModal(rp);
    } else if (act === 'toggle-vis') {
      revealed.visible = !revealed.visible;
      if (viewingId) renderViewModal();
      if (editingId) renderEditPasswordPanel();
    } else if (act === 'copy') {
      if (revealed.password && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(revealed.password).catch(function () {});
      }
      Portal.toast('Partner password copied to clipboard.', 'success');
    } else if (act === 'lock') {
      clearRevealed();
      if (viewingId) renderViewModal();
      if (editingId) renderEditPasswordPanel();
    }
  }

  document.addEventListener('click', function (e) {
    var toggleBtn = e.target.closest('[data-toggle-target]');
    if (!toggleBtn) return;
    var targetId = toggleBtn.getAttribute('data-toggle-target');
    var input = document.getElementById(targetId);
    if (!input) return;
    var show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggleBtn.textContent = show ? 'Hide' : 'Show';
  });

  document.getElementById('btn-add-partner').addEventListener('click', function () { openPartnerModal(null); });
  document.getElementById('btn-cancel-modal').addEventListener('click', closePartnerModal);
  document.getElementById('btn-close-view').addEventListener('click', closeViewModal);
  document.getElementById('btn-view-to-edit').addEventListener('click', function () {
    var p = findPartner(viewingId);
    closeViewModal();
    if (p) openPartnerModal(p);
  });
  document.getElementById('btn-cancel-verify').addEventListener('click', closeVerifyModal);
  document.getElementById('btn-cancel-reset').addEventListener('click', closeResetModal);
  document.getElementById('btn-refresh').addEventListener('click', loadPartners);
  searchInput.addEventListener('input', render);
  statusFilter.addEventListener('change', render);
  viewPwPanel.addEventListener('click', handlePasswordPanelClick);
  editPwPanel.addEventListener('click', handlePasswordPanelClick);

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    setError(formError, '');
    var locId = getWriteLocation();
    var name = nameInput.value.trim();
    var phone = phoneInput.value.trim();
    if (!name) return setError(formError, 'Partner name is required.');
    if (!phone) return setError(formError, 'Phone number is required.');

    var payload = {
      business_id: user.business_id,
      location_id: locId,
      name: name,
      phone: phone,
      status: statusInput.value,
    };

    if (!editingId) {
      var trimmedPw = createPwInput.value.trim();
      if (trimmedPw && trimmedPw.length < 4) {
        return setError(formError, 'Password must be at least 4 characters.');
      }
      if (trimmedPw && trimmedPw.length > 100) {
        return setError(formError, 'Password must be 100 characters or fewer.');
      }
      if (trimmedPw) payload.password = trimmedPw;
    }

    saveBtn.disabled = true;
    var req = editingId
      ? Portal.Api.put('/api/delivery/partners/' + editingId, payload, { locationId: locId })
      : Portal.Api.post('/api/delivery/partners', payload, { locationId: locId });

    req.then(function () {
      Portal.toast(editingId ? 'Delivery partner updated.' : 'Delivery partner added.', 'success');
      closePartnerModal();
      loadPartners();
    }).catch(function (err) {
      setError(formError, err.message || 'Failed to save delivery partner.');
    }).finally(function () {
      saveBtn.disabled = false;
    });
  });

  verifyForm.addEventListener('submit', function (e) {
    e.preventDefault();
    setError(verifyError, '');
    if (!verifyTargetId) return;
    var adminPassword = verifyAdminInput.value;
    if (!adminPassword) {
      return setError(verifyError, 'Please enter your admin password.');
    }
    var targetId = verifyTargetId;
    var locId = getWriteLocation();
    verifySubmitBtn.disabled = true;
    Portal.Api.post(
      '/api/delivery/partners/' + targetId + '/view-password',
      {
        business_id: user.business_id,
        location_id: locId,
        admin_password: adminPassword,
      },
      { locationId: locId }
    ).then(function (res) {
      closeVerifyModal();
      revealed = {
        partnerId: targetId,
        password: String(res.password !== undefined ? res.password : ''),
        visible: true,
      };
      if (editingId === targetId) {
        renderEditPasswordPanel();
      } else {
        viewingId = targetId;
        renderViewModal();
        viewModalBg.classList.add('open');
      }
    }).catch(function (err) {
      setError(verifyError, err.message || 'Incorrect admin password. Please try again.');
    }).finally(function () {
      verifySubmitBtn.disabled = false;
    });
  });

  resetForm.addEventListener('submit', function (e) {
    e.preventDefault();
    setError(resetError, '');
    if (!resetTargetId) return;

    var newPassword = resetNewInput.value.trim();
    var confirmPassword = resetConfirmInput.value.trim();
    var adminPassword = resetAdminInput.value;

    if (!newPassword) return setError(resetError, 'New password is required.');
    if (newPassword.length < 4) return setError(resetError, 'New password must be at least 4 characters.');
    if (newPassword.length > 100) return setError(resetError, 'New password must be 100 characters or fewer.');
    if (!confirmPassword) return setError(resetError, 'Please confirm the new password.');
    if (newPassword !== confirmPassword) return setError(resetError, 'New password and confirm password do not match.');
    if (!adminPassword) return setError(resetError, 'Please enter your admin password to verify this reset.');

    var targetId = resetTargetId;
    var locId = getWriteLocation();
    resetSubmitBtn.disabled = true;
    Portal.Api.post(
      '/api/delivery/partners/' + targetId + '/reset-password',
      {
        business_id: user.business_id,
        location_id: locId,
        new_password: newPassword,
        confirm_password: confirmPassword,
        admin_password: adminPassword,
      },
      { locationId: locId }
    ).then(function (res) {
      if (Number(revealed.partnerId) === targetId) clearRevealed();
      if (res && res.partner) {
        partners = partners.map(function (p) { return Number(p.id) === Number(res.partner.id) ? res.partner : p; });
        render();
        if (viewingId === targetId) renderViewModal();
        if (editingId === targetId) renderEditPasswordPanel();
      } else {
        loadPartners();
      }
      closeResetModal();
      Portal.toast('Delivery partner password reset successfully.', 'success');
    }).catch(function (err) {
      setError(resetError, err.message || 'Failed to reset partner password.');
    }).finally(function () {
      resetSubmitBtn.disabled = false;
    });
  });

  tableWrap.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var id = Number(btn.getAttribute('data-id'));
    var p = findPartner(id);
    if (!p) return;
    var locId = getWriteLocation();

    if (act === 'view') {
      openViewModal(p);
    } else if (act === 'edit') {
      openPartnerModal(p);
    } else if (act === 'toggle') {
      var nextStatus = p.status === 'Active' ? 'Inactive' : 'Active';
      Portal.Api.patch('/api/delivery/partners/' + id + '/status', { status: nextStatus, location_id: locId }, { locationId: locId })
        .then(function () {
          Portal.toast('Partner status updated.', 'success');
          loadPartners();
        })
        .catch(function (err) { Portal.toast(err.message || 'Failed to update status.', 'error'); });
    } else if (act === 'delete') {
      if (!window.confirm('Delete delivery partner "' + p.name + '"?')) return;
      Portal.Api.del('/api/delivery/partners/' + id + '?location_id=' + encodeURIComponent(locId), { locationId: locId })
        .then(function () {
          if (viewingId === id) closeViewModal();
          Portal.toast('Partner deleted.', 'success');
          loadPartners();
        })
        .catch(function (err) { Portal.toast(err.message || 'Failed to delete partner.', 'error'); });
    }
  });

  window.addEventListener('portal:location-change', loadPartners);
  loadPartners();
})();
