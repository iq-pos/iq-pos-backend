/**
 * Terminal Management — Super Admin HTML Portal Logic
 */

document.addEventListener('DOMContentLoaded', () => {
  if (!Auth.requireAuth()) return;

  // Admin profile header
  const admin = Auth.getAdmin();
  if (admin && admin.username) {
    const userDisplay = document.getElementById('usernameDisplay');
    const userAvatar = document.getElementById('userAvatar');
    if (userDisplay) userDisplay.textContent = admin.username;
    if (userAvatar) userAvatar.textContent = admin.username.substring(0, 2).toUpperCase();
  }

  // Collapsible Business Settings group
  const groupEl = document.getElementById('navGroupBusinessSettings');
  const groupHeader = document.getElementById('navGroupBusinessSettingsHeader');
  if (groupEl && groupHeader) {
    groupHeader.addEventListener('click', () => {
      groupEl.classList.toggle('open');
    });
  }

  // DOM references
  const listView = document.getElementById('listView');
  const detailView = document.getElementById('detailView');
  const pageAlertBox = document.getElementById('pageAlertBox');
  const pageAlertMsg = document.getElementById('pageAlertMsg');
  const breadcrumbTerminalLink = document.getElementById('breadcrumbTerminalLink');
  const breadcrumbDetailSep = document.getElementById('breadcrumbDetailSep');
  const breadcrumbDetailLabel = document.getElementById('breadcrumbDetailLabel');

  const kpiBusinesses = document.getElementById('kpiBusinesses');
  const kpiTotalTerminals = document.getElementById('kpiTotalTerminals');
  const kpiApprovedTerminals = document.getElementById('kpiApprovedTerminals');
  const kpiPendingTerminals = document.getElementById('kpiPendingTerminals');
  const businessCountBadge = document.getElementById('businessCountBadge');
  const businessesTableBody = document.getElementById('businessesTableBody');
  const searchInput = document.getElementById('searchInput');
  const refreshListBtn = document.getElementById('refreshListBtn');
  const refreshListIcon = document.getElementById('refreshListIcon');

  const backToListBtn = document.getElementById('backToListBtn');
  const detailBizName = document.getElementById('detailBizName');
  const detailBizIdBadge = document.getElementById('detailBizIdBadge');
  const refreshDetailBtn = document.getElementById('refreshDetailBtn');
  const refreshDetailIcon = document.getElementById('refreshDetailIcon');
  const statusFilterBar = document.getElementById('statusFilterBar');
  const countAll = document.getElementById('countAll');
  const countApproved = document.getElementById('countApproved');
  const countPending = document.getElementById('countPending');
  const countRejected = document.getElementById('countRejected');
  const locationsContainer = document.getElementById('locationsContainer');

  // Confirmation modal
  const confirmModalOverlay = document.getElementById('confirmModalOverlay');
  const confirmModalTitle = document.getElementById('confirmModalTitle');
  const confirmModalMessage = document.getElementById('confirmModalMessage');
  const confirmModalOk = document.getElementById('confirmModalOk');
  const confirmModalCancel = document.getElementById('confirmModalCancel');
  const confirmModalClose = document.getElementById('confirmModalClose');
  const confirmModalIcon = document.getElementById('confirmModalIcon');
  const toastContainer = document.getElementById('toastContainer');

  let businesses = [];
  let selectedBusinessId = null;
  let currentFilter = 'All';
  let actingTerminalId = null;
  let confirmResolver = null;

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function formatDateTime(value) {
    if (!value) return '—';
    const dt = new Date(value);
    if (Number.isNaN(dt.getTime())) return String(value);
    return dt.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function showAlert(msg, isError = false) {
    if (!pageAlertBox || !pageAlertMsg) return;
    pageAlertBox.className = `alert ${isError ? 'alert-danger' : 'alert-success'}`;
    pageAlertMsg.innerHTML = isError
      ? `<i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(msg)}`
      : `<i class="fa-solid fa-circle-check"></i> ${escapeHtml(msg)}`;
    pageAlertBox.style.display = 'flex';
  }

  function clearAlert() {
    if (pageAlertBox) pageAlertBox.style.display = 'none';
  }

  function showToast(msg, type = 'success') {
    if (!toastContainer) return;
    const el = document.createElement('div');
    el.className = `tm-toast ${type}`;
    const icon = type === 'error'
      ? '<i class="fa-solid fa-triangle-exclamation" style="color:#f87171;"></i>'
      : '<i class="fa-solid fa-circle-check" style="color:#34d399;"></i>';
    el.innerHTML = `${icon}<span>${escapeHtml(msg)}</span>`;
    toastContainer.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function confirmAction({ title, message, confirmLabel = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
      confirmResolver = resolve;
      confirmModalTitle.textContent = title || 'Confirm Action';
      confirmModalMessage.textContent = message || 'Are you sure?';
      confirmModalOk.textContent = confirmLabel;
      confirmModalOk.className = danger
        ? 'btn-action btn-action-deactivate'
        : 'btn-action btn-action-activate';
      confirmModalIcon.style.color = danger ? '#f87171' : '#34d399';
      confirmModalOverlay.style.display = 'flex';
    });
  }

  function settleConfirm(result) {
    confirmModalOverlay.style.display = 'none';
    if (confirmResolver) {
      const fn = confirmResolver;
      confirmResolver = null;
      fn(result);
    }
  }

  confirmModalOk?.addEventListener('click', () => settleConfirm(true));
  confirmModalCancel?.addEventListener('click', () => settleConfirm(false));
  confirmModalClose?.addEventListener('click', () => settleConfirm(false));
  confirmModalOverlay?.addEventListener('click', (e) => {
    if (e.target === confirmModalOverlay) settleConfirm(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && confirmModalOverlay.style.display === 'flex') {
      settleConfirm(false);
    }
  });

  // Logout
  document.getElementById('logoutBtn')?.addEventListener('click', async () => {
    const ok = await confirmAction({
      title: 'Log Out?',
      message: 'Are you sure you want to log out of the Super Admin portal?',
      confirmLabel: 'Logout',
      danger: true,
    });
    if (ok) Auth.logout();
  });

  function renderBusinessRows() {
    const q = (searchInput?.value || '').trim().toLowerCase();
    const filtered = !q
      ? businesses
      : businesses.filter(
          (b) =>
            String(b.business_name || '').toLowerCase().includes(q) ||
            String(b.business_id || '').toLowerCase().includes(q) ||
            String(b.owner_name || '').toLowerCase().includes(q)
        );

    let totalTerminals = 0;
    let approvedTerminals = 0;
    let pendingTerminals = 0;
    for (const b of businesses) {
      totalTerminals += Number(b.total_terminals || 0);
      approvedTerminals += Number(b.approved_terminals || 0);
      pendingTerminals += Number(b.pending_terminals || 0);
    }
    kpiBusinesses.textContent = businesses.length;
    kpiTotalTerminals.textContent = totalTerminals;
    kpiApprovedTerminals.textContent = approvedTerminals;
    kpiPendingTerminals.textContent = pendingTerminals;
    businessCountBadge.textContent = `${filtered.length} ${filtered.length === 1 ? 'Business' : 'Businesses'}`;

    if (filtered.length === 0) {
      businessesTableBody.innerHTML = `
        <tr>
          <td colspan="8" class="empty-state">
            <i class="fa-solid fa-desktop" style="font-size: 28px; opacity: 0.45;"></i>
            <p style="margin-top: 10px;">No matching businesses found.</p>
          </td>
        </tr>`;
      return;
    }

    businessesTableBody.innerHTML = filtered
      .map((biz) => {
        const pendingBadge =
          Number(biz.pending_terminals || 0) > 0
            ? `<span class="badge-pill badge-pending">${Number(biz.pending_terminals)}</span>`
            : '<span style="color: #64748b;">0</span>';
        const ownerSuffix = biz.owner_name ? ` &bull; ${escapeHtml(biz.owner_name)}` : '';
        return `
          <tr>
            <td>
              <div style="font-weight: 600; color: #f8fafc;">${escapeHtml(biz.business_name)}</div>
              <div style="font-size: 11.5px; color: #94a3b8; margin-top: 2px;">
                ID: <span class="tm-mono">${escapeHtml(biz.business_id)}</span>${ownerSuffix}
              </div>
            </td>
            <td>${Number(biz.location_count || 0)}</td>
            <td style="font-weight: 700;">${Number(biz.total_terminals || 0)}</td>
            <td><span class="badge-pill badge-active">${Number(biz.approved_terminals || 0)}</span></td>
            <td>${pendingBadge}</td>
            <td>${escapeHtml(biz.approved_by_name || '—')}</td>
            <td style="font-size: 12.5px; color: #94a3b8;">${escapeHtml(formatDateTime(biz.approved_at))}</td>
            <td style="text-align: right;">
              <button type="button" class="btn-view-details" data-open-biz="${escapeHtml(biz.business_id)}">
                <i class="fa-solid fa-eye"></i>
                <span>Manage Terminals</span>
              </button>
            </td>
          </tr>`;
      })
      .join('');

    businessesTableBody.querySelectorAll('[data-open-biz]').forEach((btn) => {
      btn.addEventListener('click', () => {
        openBusinessDetail(btn.getAttribute('data-open-biz'));
      });
    });
  }

  async function loadBusinesses({ spin = false } = {}) {
    clearAlert();
    if (spin && refreshListIcon) refreshListIcon.classList.add('tm-spin');
    try {
      const response = await Auth.fetchWithAuth('/api/super-admin/terminals/businesses');
      const data = await response.json();
      if (!response.ok || data.success === false) {
        throw new Error(data.message || 'Failed to load business terminal summaries.');
      }
      businesses = Array.isArray(data.businesses) ? data.businesses : [];
      renderBusinessRows();
    } catch (err) {
      showAlert(err.message || 'Failed to load business terminal summaries.', true);
      businessesTableBody.innerHTML = `
        <tr>
          <td colspan="8" class="empty-state" style="color: #fca5a5;">
            Failed to load business terminal directory.
          </td>
        </tr>`;
    } finally {
      if (refreshListIcon) refreshListIcon.classList.remove('tm-spin');
    }
  }

  function updateFilterPillUI() {
    statusFilterBar?.querySelectorAll('.tm-filter-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-filter') === currentFilter);
    });
  }

  function approvalBadgeHtml(status) {
    if (status === 'Approved') return '<span class="badge-pill badge-active">Approved</span>';
    if (status === 'Rejected') return '<span class="badge-pill badge-inactive">Rejected</span>';
    return '<span class="badge-pill badge-pending">Pending</span>';
  }

  function renderBusinessLocations(data) {
    const biz = data.business || {};
    const counts = data.counts || { total: 0, approved: 0, pending: 0, rejected: 0 };
    const locations = Array.isArray(data.locations) ? data.locations : [];

    detailBizName.textContent = biz.business_name || `Business ${selectedBusinessId}`;
    detailBizIdBadge.textContent = `ID: ${biz.business_id || selectedBusinessId}`;
    breadcrumbDetailLabel.textContent = biz.business_name || `Business ${selectedBusinessId}`;

    countAll.textContent = Number(counts.total || 0);
    countApproved.textContent = Number(counts.approved || 0);
    countPending.textContent = Number(counts.pending || 0);
    countRejected.textContent = Number(counts.rejected || 0);

    if (locations.length === 0) {
      locationsContainer.innerHTML = `
        <div class="table-card empty-state" style="padding: 40px;">
          <i class="fa-solid fa-location-dot" style="font-size: 28px; opacity: 0.45;"></i>
          <p style="margin-top: 10px;">No locations found for this business.</p>
        </div>`;
      return;
    }

    locationsContainer.innerHTML = locations
      .map((loc) => {
        const terminals = Array.isArray(loc.terminals) ? loc.terminals : [];
        const codePill = loc.location_code
          ? `<span class="stat-pill tm-mono">${escapeHtml(loc.location_code)}</span>`
          : '';
        const defaultPill = loc.is_default
          ? '<span class="badge-pill badge-active" style="font-size: 10.5px;">Default</span>'
          : '';
        const bodyHtml =
          terminals.length === 0
            ? `<div style="padding: 24px 20px; color: #94a3b8; font-size: 13px;">
                 No ${currentFilter === 'All' ? '' : `${escapeHtml(currentFilter.toLowerCase())} `}terminals registered in this location.
               </div>`
            : `<div class="table-responsive">
                <table>
                  <thead>
                    <tr>
                      <th>Terminal Name</th>
                      <th>Device Name</th>
                      <th>Device ID</th>
                      <th>Pairing Status</th>
                      <th>Approval Status</th>
                      <th>Approved By / At</th>
                      <th style="text-align: right;">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${terminals
                      .map((term) => {
                        const status = term.approval_status || 'Approved';
                        const isPending = status === 'Pending';
                        const isRejected = status === 'Rejected';
                        const isBusy = actingTerminalId === term.id;
                        const pairingStatus = term.pairing_status || 'Unpaired';
                        const pairingClass = pairingStatus === 'Paired' ? 'badge-paired' : 'badge-unpaired';
                        const inactiveTag = term.status !== 'Active'
                          ? ` &bull; <span style="color:#f87171;">${escapeHtml(term.status)}</span>`
                          : '';
                        const approvedByLabel =
                          term.approved_by_name || (status === 'Approved' ? 'Auto-Approved' : '—');

                        const approveBtn =
                          isPending || isRejected
                            ? `<button type="button" class="btn-action btn-action-activate" data-action="approve" data-term-id="${term.id}" ${isBusy ? 'disabled' : ''}>
                                 <i class="fa-solid fa-check"></i>
                                 <span>${isBusy ? 'Saving...' : 'Approve'}</span>
                               </button>`
                            : '';
                        const rejectBtn =
                          isPending || status === 'Approved'
                            ? `<button type="button" class="btn-action btn-action-deactivate" data-action="reject" data-term-id="${term.id}" ${isBusy ? 'disabled' : ''}>
                                 <i class="fa-solid fa-xmark"></i>
                                 <span>Reject</span>
                               </button>`
                            : '';

                        return `
                          <tr>
                            <td>
                              <div style="font-weight: 600; color: #f8fafc;">${escapeHtml(term.terminal_name)}</div>
                              <div style="font-size: 11.5px; color: #94a3b8; margin-top: 2px;">
                                <span class="tm-mono">${escapeHtml(term.terminal_code)}</span> &bull; ${escapeHtml(term.terminal_type)}${inactiveTag}
                              </div>
                            </td>
                            <td>
                              ${
                                term.device_name
                                  ? `<i class="fa-solid fa-mobile-screen-button" style="color: #818cf8; margin-right: 6px;"></i>${escapeHtml(term.device_name)}`
                                  : '<span style="color: #64748b;">Not Paired</span>'
                              }
                            </td>
                            <td>
                              ${
                                term.device_id
                                  ? `<span class="tm-mono" style="font-size: 11.5px; color: #cbd5e1; word-break: break-all;">${escapeHtml(term.device_id)}</span>`
                                  : '<span style="color: #64748b;">—</span>'
                              }
                            </td>
                            <td>
                              <span class="${pairingClass}">${escapeHtml(pairingStatus)}</span>
                              ${
                                term.paired_at
                                  ? `<div style="font-size: 11px; color: #64748b; margin-top: 4px;">${escapeHtml(formatDateTime(term.paired_at))}</div>`
                                  : ''
                              }
                            </td>
                            <td>${approvalBadgeHtml(status)}</td>
                            <td>
                              <div style="font-size: 12.5px; color: #f8fafc;">${escapeHtml(approvedByLabel)}</div>
                              <div style="font-size: 11px; color: #94a3b8; margin-top: 2px;">${escapeHtml(formatDateTime(term.approved_at))}</div>
                            </td>
                            <td style="text-align: right; white-space: nowrap;">
                              <div style="display: inline-flex; gap: 8px;">${approveBtn}${rejectBtn}</div>
                            </td>
                          </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>`;

        return `
          <div class="table-card" style="margin-bottom: 18px;">
            <div class="table-toolbar" style="flex-wrap: wrap; gap: 10px;">
              <div class="table-heading" style="display: flex; align-items: center; gap: 10px;">
                <i class="fa-solid fa-location-dot" style="color: #10b981;"></i>
                <span>${escapeHtml(loc.location_name)}</span>
                ${codePill}
                ${defaultPill}
              </div>
              <span class="stat-pill">${terminals.length} ${terminals.length === 1 ? 'Terminal' : 'Terminals'}</span>
            </div>
            ${bodyHtml}
          </div>`;
      })
      .join('');

    // Attach approve/reject handlers
    const flatById = new Map();
    for (const loc of locations) {
      for (const term of loc.terminals || []) {
        flatById.set(Number(term.id), term);
      }
    }

    locationsContainer.querySelectorAll('[data-action][data-term-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.getAttribute('data-term-id'));
        const action = btn.getAttribute('data-action');
        const term = flatById.get(id);
        if (term) handleApprovalAction(term, action);
      });
    });
  }

  async function loadBusinessDetail(businessId, filter = 'All', { spin = false } = {}) {
    clearAlert();
    if (spin && refreshDetailIcon) refreshDetailIcon.classList.add('tm-spin');
    locationsContainer.innerHTML = `
      <div class="table-card empty-state" style="padding: 40px;">
        <span class="spinner"></span>
        <p style="margin-top: 12px;">Loading terminals grouped by location...</p>
      </div>`;
    try {
      const response = await Auth.fetchWithAuth(
        `/api/super-admin/terminals/${encodeURIComponent(businessId)}?status=${encodeURIComponent(filter)}`
      );
      const data = await response.json();
      if (!response.ok || data.success === false) {
        throw new Error(data.message || 'Failed to load terminals for this business.');
      }
      renderBusinessLocations(data);
    } catch (err) {
      showAlert(err.message || 'Failed to load terminals for this business.', true);
      locationsContainer.innerHTML = `
        <div class="table-card empty-state" style="padding: 40px; color: #fca5a5;">
          ${escapeHtml(err.message || 'Failed to load terminals.')}
        </div>`;
    } finally {
      if (refreshDetailIcon) refreshDetailIcon.classList.remove('tm-spin');
    }
  }

  async function handleApprovalAction(terminal, action) {
    const isApprove = action === 'approve';
    const confirmed = await confirmAction({
      title: isApprove ? 'Approve Terminal?' : 'Reject Terminal?',
      message: isApprove
        ? `Approve "${terminal.terminal_name}" (${terminal.terminal_code}) so POS devices can log in using this terminal?`
        : `Reject "${terminal.terminal_name}" (${terminal.terminal_code})? Devices assigned to this terminal will be blocked from logging in, including Offline Mode.`,
      confirmLabel: isApprove ? 'Approve Terminal' : 'Reject Terminal',
      danger: !isApprove,
    });
    if (!confirmed) return;

    actingTerminalId = Number(terminal.id);
    try {
      const response = await Auth.fetchWithAuth(
        `/api/super-admin/terminals/${encodeURIComponent(terminal.id)}/${action}`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      const data = await response.json();
      if (!response.ok || data.success === false) {
        throw new Error(data.message || `Failed to ${action} terminal.`);
      }
      showToast(
        data.message || `Terminal ${isApprove ? 'approved' : 'rejected'} successfully.`,
        'success'
      );
      actingTerminalId = null;
      await loadBusinessDetail(selectedBusinessId, currentFilter);
    } catch (err) {
      actingTerminalId = null;
      showToast(err.message || `Failed to ${action} terminal.`, 'error');
    }
  }

  function openBusinessDetail(businessId) {
    if (!businessId) return;
    selectedBusinessId = businessId;
    currentFilter = 'All';
    updateFilterPillUI();
    listView.style.display = 'none';
    detailView.style.display = 'block';
    breadcrumbDetailSep.style.display = 'inline';
    breadcrumbDetailLabel.style.display = 'inline';
    try {
      window.location.hash = `business=${encodeURIComponent(businessId)}`;
    } catch (_) {}
    loadBusinessDetail(businessId, 'All');
  }

  function backToList() {
    selectedBusinessId = null;
    detailView.style.display = 'none';
    listView.style.display = 'block';
    breadcrumbDetailSep.style.display = 'none';
    breadcrumbDetailLabel.style.display = 'none';
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch (_) {}
    loadBusinesses();
  }

  // Event listeners
  searchInput?.addEventListener('input', renderBusinessRows);
  refreshListBtn?.addEventListener('click', () => loadBusinesses({ spin: true }));
  refreshDetailBtn?.addEventListener('click', () => {
    if (selectedBusinessId) loadBusinessDetail(selectedBusinessId, currentFilter, { spin: true });
  });
  backToListBtn?.addEventListener('click', backToList);
  breadcrumbTerminalLink?.addEventListener('click', (e) => {
    if (selectedBusinessId) {
      e.preventDefault();
      backToList();
    }
  });

  statusFilterBar?.querySelectorAll('.tm-filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-filter') || 'All';
      currentFilter = next;
      updateFilterPillUI();
      if (selectedBusinessId) loadBusinessDetail(selectedBusinessId, currentFilter);
    });
  });

  // Initial load (supports #business=<id> deep-link)
  const hashMatch = (window.location.hash || '').match(/business=([^&]+)/);
  if (hashMatch && hashMatch[1]) {
    openBusinessDetail(decodeURIComponent(hashMatch[1]));
  } else {
    loadBusinesses();
  }
});
