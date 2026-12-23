/**
 * Super Admin Dashboard Logic — Platform Business Directory & Module Configuration
 */

document.addEventListener('DOMContentLoaded', () => {
  // 1. Enforce authentication
  if (!Auth.requireAuth()) return;

  // 2. Set Admin profile in sidebar
  const admin = Auth.getAdmin();
  if (admin && admin.username) {
    const userDisplay = document.getElementById('usernameDisplay');
    const userAvatar = document.getElementById('userAvatar');
    if (userDisplay) userDisplay.textContent = admin.username;
    if (userAvatar) {
      userAvatar.textContent = admin.username.substring(0, 2).toUpperCase();
    }
  }

  // 3. Sidebar Collapsible Group Toggle
  const navGroupBusinessSettings = document.getElementById('navGroupBusinessSettings');
  if (navGroupBusinessSettings) {
    const groupHeader = navGroupBusinessSettings.querySelector('.sa-nav-group-header');
    if (groupHeader) {
      groupHeader.addEventListener('click', () => {
        navGroupBusinessSettings.classList.toggle('open');
      });
    }
  }

  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', () => {
      if (confirm('Are you sure you want to log out of the Super Admin portal?')) {
        Auth.logout();
      }
    });
  }

  // 4. State
  let allBusinesses = [];

  // DOM elements
  const metricTotal = document.getElementById('metricTotal');
  const metricActive = document.getElementById('metricActive');
  const metricInactive = document.getElementById('metricInactive');
  const metricRecent = document.getElementById('metricRecent');
  const tableBody = document.getElementById('businessesTableBody');
  const searchInput = document.getElementById('searchInput');
  const statusFilter = document.getElementById('statusFilter');
  const refreshBtn = document.getElementById('refreshBtn');
  const refreshIcon = document.getElementById('refreshIcon');
  const businessCountBadge = document.getElementById('businessCountBadge');
  const toastContainer = document.getElementById('toastContainer');

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function showToast(message, type = 'success') {
    if (!toastContainer) {
      alert(message);
      return;
    }
    const toast = document.createElement('div');
    toast.className = `sa-toast ${type === 'error' ? 'sa-toast-error' : 'sa-toast-success'}`;
    toast.innerHTML = `
      <i class="fa-solid ${type === 'error' ? 'fa-triangle-exclamation' : 'fa-circle-check'}"></i>
      <span>${escapeHtml(message)}</span>
    `;
    toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.transition = 'opacity 0.3s, transform 0.3s';
      toast.style.opacity = '0';
      toast.style.transform = 'translateX(30px)';
      setTimeout(() => toast.remove(), 300);
    }, 4000);
  }

  // 5. Fetch Overview Metrics
  async function loadOverview() {
    try {
      const response = await Auth.fetchWithAuth('/api/superadmin/overview');
      const data = await response.json();
      if (data.success && data.overview) {
        const { total_businesses, active_businesses, inactive_businesses, recent_businesses } = data.overview;
        if (metricTotal) metricTotal.textContent = Number(total_businesses || 0).toLocaleString();
        if (metricActive) metricActive.textContent = Number(active_businesses || 0).toLocaleString();
        if (metricInactive) metricInactive.textContent = Number(inactive_businesses || 0).toLocaleString();
        if (metricRecent) metricRecent.textContent = Number(recent_businesses || 0).toLocaleString();
      }
    } catch (err) {
      console.error('Failed to load metrics:', err);
    }
  }

  // 6. Fetch Businesses Data
  async function loadBusinesses() {
    try {
      const response = await Auth.fetchWithAuth('/api/superadmin/businesses');
      const data = await response.json();
      if (data.success && Array.isArray(data.businesses)) {
        allBusinesses = data.businesses;
        renderTable();
      } else {
        renderEmptyState('Failed to load businesses from server.');
      }
    } catch (err) {
      console.error('Failed to load businesses:', err);
      renderEmptyState('Could not connect to database server.');
    }
  }

  function renderEmptyState(message = 'No businesses found matching criteria.') {
    tableBody.innerHTML = `
      <tr>
        <td colspan="8" class="empty-state">
          <i class="fa-regular fa-folder-open" style="font-size: 32px; color: #475569; margin-bottom: 10px; display: block;"></i>
          <span>${escapeHtml(message)}</span>
        </td>
      </tr>
    `;
    if (businessCountBadge) businessCountBadge.textContent = '0 businesses';
  }

  // 7. Render Table with Basic Business Details & Actions
  function renderTable() {
    const query = (searchInput.value || '').trim().toLowerCase();
    const filter = (statusFilter.value || 'all');

    const filtered = allBusinesses.filter((b) => {
      const matchStatus = filter === 'all' || (b.status && b.status.toLowerCase() === filter.toLowerCase());
      if (!matchStatus) return false;

      if (!query) return true;

      const name = (b.company_name || '').toLowerCase();
      const bizId = (b.business_id || '').toLowerCase();
      const owner = (b.owner_name || '').toLowerCase();
      const email = (b.email || '').toLowerCase();
      const industry = (b.industry || '').toLowerCase();

      return (
        name.includes(query) ||
        bizId.includes(query) ||
        owner.includes(query) ||
        email.includes(query) ||
        industry.includes(query)
      );
    });

    if (businessCountBadge) {
      businessCountBadge.textContent = `${filtered.length} of ${allBusinesses.length} businesses`;
    }

    if (filtered.length === 0) {
      renderEmptyState();
      return;
    }

    const rowsHtml = filtered.map((b) => {
      const statusClass = (b.status === 'Active') ? 'badge-active' : 'badge-inactive';
      const statusIcon = (b.status === 'Active') ? 'fa-circle-check' : 'fa-circle-xmark';
      const toggleClass = (b.status === 'Active') ? 'btn-action-deactivate' : 'btn-action-activate';
      const toggleLabel = (b.status === 'Active') ? 'Deactivate' : 'Activate';
      const toggleIcon = (b.status === 'Active') ? 'fa-pause' : 'fa-play';
      const nextStatus = (b.status === 'Active') ? 'Inactive' : 'Active';

      return `
        <tr data-row-id="${b.id}" data-business-id="${escapeHtml(b.business_id || '')}">
          <td>
            <span class="biz-id-tag">${escapeHtml(b.business_id || 'N/A')}</span>
          </td>
          <td>
            <div class="biz-name-cell">
              <i class="fa-solid fa-store" style="color: #64748b; font-size: 13px;"></i>
              <span>${escapeHtml(b.company_name || 'Unnamed Business')}</span>
            </div>
          </td>
          <td>
            <span style="font-size: 12.5px; color: #cbd5e1;">${escapeHtml(b.industry || 'General POS')}</span>
          </td>
          <td>
            <div>
              <div style="font-weight: 600; color: #f8fafc;">${escapeHtml(b.owner_name || 'N/A')}</div>
              <div style="font-size: 11.5px; color: #94a3b8; margin-top: 2px;">
                ${escapeHtml(b.email || '')} ${b.phone ? `&bull; ${escapeHtml(b.phone)}` : ''}
              </div>
            </div>
          </td>
          <td style="text-align: center;">
            <span class="stat-pill" style="justify-content: center; font-weight: 700; color: #38bdf8;">
              <i class="fa-solid fa-desktop"></i> ${b.terminal_count || 0}
            </span>
          </td>
          <td style="text-align: center;">
            <span class="stat-pill" style="justify-content: center; font-weight: 700; color: #a78bfa;">
              <i class="fa-solid fa-receipt"></i> ${b.order_count || 0}
            </span>
          </td>
          <td>
            <span class="badge-pill ${statusClass}">
              <i class="fa-solid ${statusIcon}"></i> ${escapeHtml(b.status || 'Unknown')}
            </span>
          </td>

          <!-- Action Buttons Group: View Details & Status Toggle -->
          <td style="text-align: center;">
            <div class="action-buttons-group">
              <button
                class="btn-action btn-view-details"
                data-id="${b.id}"
                data-name="${escapeHtml(b.company_name || b.business_id)}"
                title="View complete business profile and configure modules"
              >
                <i class="fa-solid fa-eye"></i> View Details
              </button>

              <button
                class="btn-action ${toggleClass}"
                data-id="${b.id}"
                data-next="${nextStatus}"
                data-name="${escapeHtml(b.company_name || b.business_id)}"
                title="Change business account status"
              >
                <i class="fa-solid ${toggleIcon}"></i> ${toggleLabel}
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    tableBody.innerHTML = rowsHtml;

        // Attach click events for View Details button
        tableBody.querySelectorAll('.btn-view-details').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-id');
              const biz = allBusinesses.find((item) => String(item.id) === String(id));
              if (biz) {
                openBusinessDetailsModal(biz);
              }
            });
        });

        // Attach click events for status toggling
          tableBody.querySelectorAll('.btn-action[data-next]').forEach((btn) => {
            btn.addEventListener('click', async (e) => {
              const id = btn.getAttribute('data-id');
              const next = btn.getAttribute('data-next');
              const name = btn.getAttribute('data-name');

              if (!confirm(`Are you sure you want to set status of "${name}" to ${next}?`)) {
                return;
              }

              btn.disabled = true;
              btn.innerHTML = `<span class="spinner" style="width: 12px; height: 12px; border-width: 1.5px;"></span> Updating...`;

              try {
                const res = await Auth.fetchWithAuth(`/api/superadmin/businesses/${id}/status`, {
                  method: 'PATCH',
                  body: JSON.stringify({ status: next }),
                });

                const data = await res.json();
                if (res.ok && data.success) {
                  await Promise.all([loadOverview(), loadBusinesses()]);
                  showToast(`Status of "${name}" updated to ${next}.`);
                } else {
                  showToast(data.message || 'Failed to update business status.', 'error');
                  renderTable();
                }
              } catch (err) {
                showToast('Network error while updating status.', 'error');
                renderTable();
              }
            });
          });
        }

  // 8. Business Details Modal Logic
  let currentModalBusiness = null;
  const businessDetailsModal = document.getElementById('businessDetailsModal');
  const closeBizModalBtn = document.getElementById('closeBizModalBtn');
  const cancelBizModalBtn = document.getElementById('cancelBizModalBtn');
  const locationCardsContainer = document.getElementById('locationCardsContainer');

  const POS_MODULES = [
    {
      key: 'module_dine_in',
      title: 'Dine-In Module',
      desc: 'Floor plan, table layout management, and dine-in order handling.',
      icon: 'fa-utensils',
      bg: 'rgba(245, 158, 11, 0.15)',
      color: '#f59e0b',
      border: 'rgba(245, 158, 11, 0.3)',
      locked: false,
    },
    {
      key: 'module_quick_sale',
      title: 'Quick Sale Module',
      desc: 'Core fast cash checkout and direct counter sale operations.',
      icon: 'fa-bolt',
      bg: 'rgba(16, 185, 129, 0.15)',
      color: '#10b981',
      border: 'rgba(16, 185, 129, 0.3)',
      locked: true,
    },
    {
      key: 'module_analytics_dashboard',
      title: 'Analytics Dashboard',
      desc: 'Real-time revenue telemetry, metrics, hourly sales charts, and reporting.',
      icon: 'fa-chart-pie',
      bg: 'rgba(59, 130, 246, 0.15)',
      color: '#3b82f6',
      border: 'rgba(59, 130, 246, 0.3)',
      locked: false,
    },
    {
      key: 'module_printers',
      title: 'Printers Configuration',
      desc: 'Configure thermal receipt printers, kitchen printers, and printer routing.',
      icon: 'fa-print',
      bg: 'rgba(139, 92, 246, 0.15)',
      color: '#8b5cf6',
      border: 'rgba(139, 92, 246, 0.3)',
      locked: false,
    },
    {
      key: 'module_barcode',
      title: 'Barcode Management',
      desc: 'Product barcode scanning, hardware barcode scanner support, and SKU lookup.',
      icon: 'fa-barcode',
      bg: 'rgba(236, 72, 153, 0.15)',
      color: '#ec4899',
      border: 'rgba(236, 72, 153, 0.3)',
      locked: false,
    },
    {
      key: 'module_email_configuration',
      title: 'Email Configuration',
      desc: 'Automated shift end Z-Report emails, OAuth sender settings, and alerts.',
      icon: 'fa-envelope',
      bg: 'rgba(14, 165, 233, 0.15)',
      color: '#0ea5e9',
      border: 'rgba(14, 165, 233, 0.3)',
      locked: false,
    },
    {
      key: 'module_stock_management',
      title: 'Stock Management',
      desc: 'Inventory management, live stock deductions, and low stock warnings.',
      icon: 'fa-boxes-stacked',
      bg: 'rgba(20, 184, 166, 0.15)',
      color: '#14b8a6',
      border: 'rgba(20, 184, 166, 0.3)',
      locked: false,
    },
    {
      key: 'module_smart_ordering',
      title: 'Smart Ordering',
      desc: 'Table QR ordering, customer self-service menu, and real-time smart order dispatching.',
      icon: 'fa-mobile-screen-button',
      bg: 'rgba(16, 185, 129, 0.15)',
      color: '#10b981',
      border: 'rgba(16, 185, 129, 0.3)',
      locked: false,
    },
    {
      key: 'module_sales_commission',
      title: 'Sales Commission Module',
      desc: 'Staff sales commission dashboard, rule groups, and automated order commission tracking.',
      icon: 'fa-percent',
      bg: 'rgba(34, 197, 94, 0.15)',
      color: '#22c55e',
      border: 'rgba(34, 197, 94, 0.3)',
      locked: false,
    },
    {
      key: 'module_product_tax',
      title: 'Product-Based Tax',
      desc: 'Per-product tax override (Custom %, Tax, or Tax Group) alongside Global Tax Group or Overall Tax.',
      icon: 'fa-percent',
      bg: 'rgba(14, 165, 233, 0.15)',
      color: '#0ea5e9',
      border: 'rgba(14, 165, 233, 0.3)',
      locked: false,
    },
    {
      key: 'module_location_map',
      title: 'Location & Maps',
      desc: 'Google Maps pins, POS delivery route & ETA view, customer Add Location, and Delivery Partner navigation.',
      icon: 'fa-map-location-dot',
      bg: 'rgba(37, 99, 235, 0.15)',
      color: '#2563eb',
      border: 'rgba(37, 99, 235, 0.3)',
      locked: false,
    },
    {
      key: 'module_online_mode',
      title: 'Online Mode',
      desc: 'Controls visibility of App Header Refresh, Terminal/User Selection Online Mode pill, and Offline Mode Settings.',
      icon: 'fa-wifi',
      bg: 'rgba(16, 185, 129, 0.15)',
      color: '#10b981',
      border: 'rgba(16, 185, 129, 0.3)',
      locked: false,
      defaultEnabled: true,
    },
    {
      key: 'module_food_delivery',
      title: 'Food Delivery',
      desc: 'Controls visibility of the Delivery option in the IQ POS application sidebar.',
      icon: 'fa-motorcycle',
      bg: 'rgba(249, 115, 22, 0.15)',
      color: '#f97316',
      border: 'rgba(249, 115, 22, 0.3)',
      locked: false,
      defaultEnabled: true,
    },
  ];

  function renewalStatusClass(status) {
    switch (String(status || 'None').toLowerCase()) {
      case 'approved':
        return 'status-approved';
      case 'pending':
        return 'status-pending';
      case 'rejected':
        return 'status-rejected';
      default:
        return 'status-none';
    }
  }

  function updateCachedLocationState(bizInternalId, locationId, patch) {
    const patchList = (list) =>
      Array.isArray(list)
        ? list.map((l) => (Number(l.id) === Number(locationId) ? { ...l, ...patch } : l))
        : list;

    if (currentModalBusiness && String(currentModalBusiness.id) === String(bizInternalId)) {
      currentModalBusiness.locations = patchList(currentModalBusiness.locations);
    }
    const idx = allBusinesses.findIndex((item) => String(item.id) === String(bizInternalId));
    if (idx !== -1 && Array.isArray(allBusinesses[idx].locations)) {
      allBusinesses[idx].locations = patchList(allBusinesses[idx].locations);
    }
  }

  function formatLocationAddress(loc) {
    const parts = [loc.address || loc.addr_line1, loc.city, loc.state, loc.country]
      .map((s) => (s || '').trim())
      .filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : '—';
  }

  function renderLocationCards(biz) {
    if (!locationCardsContainer) return;
    const locations = Array.isArray(biz.locations) ? biz.locations : [];

    if (locations.length === 0) {
      locationCardsContainer.innerHTML = `
        <div class="modal-section-box" style="text-align: center; color: #94a3b8;">
          No locations registered for this business yet.
        </div>
      `;
      return;
    }

    locationCardsContainer.innerHTML = locations
      .map((loc, idx) => {
        const locId = Number(loc.id);
        const isLocActive = String(loc.status || 'Active') === 'Active';
        const renewalStatus = loc.renewal_status || 'None';
        const modulesHtml = POS_MODULES.map((mod) => {
          const rawVal = loc[mod.key];
          const checked = mod.locked
            ? true
            : (rawVal === undefined || rawVal === null ? Boolean(mod.defaultEnabled) : Boolean(rawVal));
          return `
            <div class="module-config-card ${mod.locked ? 'is-locked' : ''}">
              <div class="mod-card-left">
                <div class="mod-icon-box" style="background: ${mod.bg}; color: ${mod.color}; border-color: ${mod.border};">
                  <i class="fa-solid ${mod.icon}"></i>
                </div>
                <div>
                  <div class="mod-title">
                    <span>${escapeHtml(mod.title)}</span>
                    ${
                      mod.locked
                        ? '<span class="badge-locked"><i class="fa-solid fa-lock"></i> Locked &bull; Always Enabled</span>'
                        : ''
                    }
                  </div>
                  <div class="mod-desc">${escapeHtml(mod.desc)}</div>
                </div>
              </div>
              <div class="mod-card-right">
                <label class="sa-toggle-switch" title="${
                  mod.locked ? 'Quick Sale must remain enabled and locked' : `Toggle ${escapeHtml(mod.title)}`
                }">
                  <input type="checkbox"
                         class="loc-mod-toggle"
                         data-location-id="${locId}"
                         data-mod="${mod.key}"
                         ${checked ? 'checked' : ''}
                         ${mod.locked ? 'disabled' : ''}>
                  <span class="sa-slider"></span>
                </label>
              </div>
            </div>
          `;
        }).join('');

        return `
          <div class="location-config-card" data-location-id="${locId}">
            <div class="location-card-header">
              <div class="location-card-title-group">
                <div class="location-card-icon">
                  <i class="fa-solid fa-location-dot"></i>
                </div>
                <div>
                  <div class="location-card-name">
                    ${idx + 1}. ${escapeHtml(loc.name || `Location #${locId}`)}
                    ${loc.is_default ? '<span class="location-default-badge" style="margin-left: 6px;">Default Location</span>' : ''}
                  </div>
                  <div style="font-size: 11.5px; color: #94a3b8;">
                    Code: <span class="biz-id-tag" style="padding: 1px 5px; font-size: 10.5px;">${escapeHtml(loc.location_code || 'N/A')}</span>
                    &bull; Location ID: #${locId}
                  </div>
                </div>
              </div>
              <span class="badge-pill ${isLocActive ? 'badge-active' : 'badge-inactive'}">
                <i class="fa-solid ${isLocActive ? 'fa-circle-check' : 'fa-circle-xmark'}"></i>
                ${escapeHtml(loc.status || 'Active')}
              </span>
            </div>

            <div class="location-card-body">
              <!-- 1. Location Information -->
              <div class="location-subsection">
                <div class="modal-section-title">
                  <i class="fa-solid fa-store" style="color: #38bdf8;"></i>
                  <span>Location Information</span>
                </div>
                <div class="biz-info-grid">
                  <div class="biz-info-item">
                    <span class="biz-info-label">Location Email</span>
                    <span class="biz-info-value">${escapeHtml(loc.email || '—')}</span>
                  </div>
                  <div class="biz-info-item">
                    <span class="biz-info-label">Location Phone</span>
                    <span class="biz-info-value">${escapeHtml(loc.phone || '—')}</span>
                  </div>
                  <div class="biz-info-item">
                    <span class="biz-info-label">Address / Region</span>
                    <span class="biz-info-value">${escapeHtml(formatLocationAddress(loc))}</span>
                  </div>
                  <div class="biz-info-item">
                    <span class="biz-info-label">Timezone &amp; Totals</span>
                    <span class="biz-info-value">
                      ${escapeHtml(loc.timezone || 'UTC')} &bull;
                      <span style="color: #38bdf8;">${loc.terminal_count || 0} Terminals</span> &bull;
                      <span style="color: #a78bfa;">${loc.order_count || 0} Orders</span>
                    </span>
                  </div>
                </div>
              </div>

              <!-- 2. License Configuration -->
              <div class="location-subsection">
                <div class="location-subsection-header">
                  <div class="modal-section-title">
                    <i class="fa-solid fa-key" style="color: #f59e0b;"></i>
                    <span>License Configuration</span>
                  </div>
                  <span class="renewal-status-pill ${renewalStatusClass(renewalStatus)}" data-loc-renewal-pill="${locId}">
                    Renewal: ${escapeHtml(renewalStatus)}
                  </span>
                </div>
                <div class="biz-info-grid">
                  <div class="biz-info-item">
                    <span class="biz-info-label">License Expiration Date</span>
                    <div class="loc-date-controls">
                      <input type="date"
                             class="loc-date-input"
                             data-loc-exp-input="${locId}"
                             value="${escapeHtml(loc.expiration_date || '')}" />
                      <button type="button"
                              class="loc-update-btn"
                              style="background: #f59e0b;"
                              data-action="update-exp"
                              data-location-id="${locId}">
                        <i class="fa-solid fa-calendar-check"></i>
                        <span>Update</span>
                      </button>
                    </div>
                  </div>
                  <div class="biz-info-item">
                    <span class="biz-info-label">License Renewal Date</span>
                    <div class="loc-date-controls">
                      <input type="date"
                             class="loc-date-input"
                             data-loc-renewal-input="${locId}"
                             value="${escapeHtml(loc.renewal_date || '')}" />
                      <button type="button"
                              class="loc-update-btn"
                              style="background: #6366f1;"
                              data-action="update-renewal"
                              data-location-id="${locId}">
                        <i class="fa-solid fa-arrows-rotate"></i>
                        <span>Update</span>
                      </button>
                    </div>
                  </div>
                  <div class="biz-info-item">
                    <span class="biz-info-label">Renewal Status</span>
                    <div class="loc-date-controls">
                      <select class="loc-status-select" data-loc-status-select="${locId}">
                        <option value="None" ${renewalStatus === 'None' ? 'selected' : ''}>None</option>
                        <option value="Pending" ${renewalStatus === 'Pending' ? 'selected' : ''}>Pending</option>
                        <option value="Approved" ${renewalStatus === 'Approved' ? 'selected' : ''}>Approved</option>
                        <option value="Rejected" ${renewalStatus === 'Rejected' ? 'selected' : ''}>Rejected</option>
                      </select>
                      <button type="button"
                              class="loc-update-btn"
                              style="background: #10b981;"
                              data-action="update-renewal-status"
                              data-location-id="${locId}">
                        <i class="fa-solid fa-check"></i>
                        <span>Update</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 3. POS Module Configuration -->
              <div class="location-subsection">
                <div class="location-subsection-header">
                  <div>
                    <div class="modal-section-title">
                      <i class="fa-solid fa-cubes-stacked" style="color: #10b981;"></i>
                      <span>POS Module Configuration</span>
                    </div>
                    <div class="modal-section-desc">
                      Enable or disable modules independently for ${escapeHtml(loc.name || `Location #${locId}`)}.
                    </div>
                  </div>
                  <button type="button"
                          class="btn-save-modules"
                          data-action="save-loc-modules"
                          data-location-id="${locId}"
                          style="padding: 8px 14px;">
                    <i class="fa-solid fa-floppy-disk"></i>
                    <span>Save Modules</span>
                  </button>
                </div>
                <div class="module-config-list">
                  ${modulesHtml}
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    bindLocationCardEvents(biz);
  }

  function bindLocationCardEvents(biz) {
    if (!locationCardsContainer) return;

    const handleRenewalUpdate = async (btn, locId, bodyPayload, successMsg) => {
      const origHtml = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner" style="width: 12px; height: 12px; border-width: 1.5px;"></span>';

      try {
        const res = await Auth.fetchWithAuth(
          `/api/superadmin/businesses/${biz.id}/locations/${locId}/renewal`,
          {
            method: 'PATCH',
            body: JSON.stringify(bodyPayload),
          }
        );
        const data = await res.json();
        if (res.ok && data.success) {
          const expInput = locationCardsContainer.querySelector(`[data-loc-exp-input="${locId}"]`);
          const renewalInput = locationCardsContainer.querySelector(`[data-loc-renewal-input="${locId}"]`);
          const statusSelect = locationCardsContainer.querySelector(`[data-loc-status-select="${locId}"]`);
          const statusPill = locationCardsContainer.querySelector(`[data-loc-renewal-pill="${locId}"]`);

          if (expInput) expInput.value = data.expiration_date || '';
          if (renewalInput) renewalInput.value = data.renewal_date || '';
          if (statusSelect && data.renewal_status) statusSelect.value = data.renewal_status;
          if (statusPill && data.renewal_status) {
            statusPill.className = `renewal-status-pill ${renewalStatusClass(data.renewal_status)}`;
            statusPill.textContent = `Renewal: ${data.renewal_status}`;
          }

          updateCachedLocationState(biz.id, locId, {
            expiration_date: data.expiration_date || null,
            renewal_date: data.renewal_date || null,
            renewal_status: data.renewal_status || 'None',
          });
          showToast(successMsg);
        } else {
          showToast(data.message || 'Failed to update license configuration.', 'error');
        }
      } catch (err) {
        showToast('Network error while updating license configuration.', 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    };

    locationCardsContainer.querySelectorAll('button[data-action="update-exp"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const locId = Number(btn.getAttribute('data-location-id'));
        const input = locationCardsContainer.querySelector(`[data-loc-exp-input="${locId}"]`);
        const val = input ? input.value : '';
        if (!val) {
          showToast('Please select a valid expiration date.', 'error');
          return;
        }
        handleRenewalUpdate(btn, locId, { expiration_date: val }, 'Location expiration date updated successfully!');
      });
    });

    locationCardsContainer.querySelectorAll('button[data-action="update-renewal"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const locId = Number(btn.getAttribute('data-location-id'));
        const input = locationCardsContainer.querySelector(`[data-loc-renewal-input="${locId}"]`);
        const val = input ? input.value : '';
        if (!val) {
          showToast('Please select a valid renewal date.', 'error');
          return;
        }
        handleRenewalUpdate(btn, locId, { renewal_date: val }, 'Location renewal date updated successfully!');
      });
    });

    locationCardsContainer.querySelectorAll('button[data-action="update-renewal-status"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const locId = Number(btn.getAttribute('data-location-id'));
        const select = locationCardsContainer.querySelector(`[data-loc-status-select="${locId}"]`);
        const val = select ? select.value : 'None';
        handleRenewalUpdate(btn, locId, { renewal_status: val }, 'Location renewal status updated successfully!');
      });
    });

    locationCardsContainer.querySelectorAll('button[data-action="save-loc-modules"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const locId = Number(btn.getAttribute('data-location-id'));
        const toggles = locationCardsContainer.querySelectorAll(
          `.loc-mod-toggle[data-location-id="${locId}"]`
        );
        const payload = {};
        toggles.forEach((chk) => {
          const modKey = chk.getAttribute('data-mod');
          if (modKey) {
            payload[modKey] = modKey === 'module_quick_sale' ? true : Boolean(chk.checked);
          }
        });
        payload.module_quick_sale = true;

        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML =
          '<span class="spinner" style="width: 12px; height: 12px; border-width: 1.5px;"></span> Saving...';

        try {
          const res = await Auth.fetchWithAuth(
            `/api/superadmin/businesses/${biz.id}/locations/${locId}/modules`,
            {
              method: 'PATCH',
              body: JSON.stringify(payload),
            }
          );
          const data = await res.json();
          if (res.ok && data.success) {
            updateCachedLocationState(biz.id, locId, payload);
            showToast(data.message || 'Location module configuration saved successfully!');
          } else {
            showToast(data.message || 'Failed to save location module configuration.', 'error');
          }
        } catch (err) {
          showToast('Network error while saving location modules.', 'error');
        } finally {
          btn.disabled = false;
          btn.innerHTML = origHtml;
        }
      });
    });
  }

  function populateBusinessModalFields(biz) {
    const modalBizHeaderTitle = document.getElementById('modalBizHeaderTitle');
    const modalBizName = document.getElementById('modalBizName');
    const modalBizId = document.getElementById('modalBizId');
    const modalBizOwner = document.getElementById('modalBizOwner');
    const modalBizEmail = document.getElementById('modalBizEmail');
    const modalBizPhone = document.getElementById('modalBizPhone');
    const modalBizStatus = document.getElementById('modalBizStatus');
    const modalBizIndustry = document.getElementById('modalBizIndustry');
    const modalBizCounts = document.getElementById('modalBizCounts');

    if (modalBizHeaderTitle) {
      modalBizHeaderTitle.textContent = `${biz.company_name || biz.business_name || biz.business_id || 'Business'} — Details`;
    }
    if (modalBizName) modalBizName.textContent = biz.company_name || biz.business_name || 'N/A';
    if (modalBizId) modalBizId.textContent = biz.business_id || 'N/A';
    if (modalBizOwner) modalBizOwner.textContent = biz.owner_name || biz.username || 'N/A';
    if (modalBizEmail) modalBizEmail.textContent = biz.email || 'N/A';
    if (modalBizPhone) modalBizPhone.textContent = biz.phone || 'N/A';

    if (modalBizStatus) {
      const isActive = biz.status === 'Active';
      modalBizStatus.innerHTML = `
        <span class="badge-pill ${isActive ? 'badge-active' : 'badge-inactive'}">
          <i class="fa-solid ${isActive ? 'fa-circle-check' : 'fa-circle-xmark'}"></i>
          ${escapeHtml(biz.status || 'Unknown')}
        </span>
      `;
    }

    if (modalBizIndustry) modalBizIndustry.textContent = biz.industry || biz.business_type || 'General POS';
    if (modalBizCounts) {
      const locCount = Array.isArray(biz.locations) ? biz.locations.length : (biz.location_count || 0);
      const terminals = biz.terminal_count || biz.total_terminals || 0;
      const orders = biz.order_count || biz.total_orders || 0;
      modalBizCounts.innerHTML = `
        <span style="color: #34d399; font-weight: 700;"><i class="fa-solid fa-location-dot"></i> ${locCount} Locations</span>
        &bull;
        <span style="color: #38bdf8; font-weight: 700;"><i class="fa-solid fa-desktop"></i> ${terminals} Terminals</span>
        &bull;
        <span style="color: #a78bfa; font-weight: 700;"><i class="fa-solid fa-receipt"></i> ${orders} Orders</span>
      `;
    }

    renderLocationCards(biz);
  }

  async function openBusinessDetailsModal(biz) {
    currentModalBusiness = biz;

    if (Array.isArray(biz.locations)) {
      populateBusinessModalFields(biz);
    } else if (locationCardsContainer) {
      populateBusinessModalFields({ ...biz, locations: [] });
      locationCardsContainer.innerHTML = `
        <div class="modal-section-box" style="text-align: center; color: #94a3b8;">
          <span class="spinner"></span>
          <p style="margin-top: 10px;">Loading location configurations...</p>
        </div>
      `;
    }

    if (businessDetailsModal) {
      businessDetailsModal.style.display = 'flex';
    }

    try {
      const res = await Auth.fetchWithAuth(`/api/superadmin/businesses/${biz.id}`);
      const data = await res.json();
      if (res.ok && data.success && data.business) {
        const freshBiz = {
          ...data.business,
          locations: Array.isArray(data.locations)
            ? data.locations
            : data.business.locations || [],
        };
        currentModalBusiness = freshBiz;
        const idx = allBusinesses.findIndex((b) => String(b.id) === String(biz.id));
        if (idx !== -1) {
          allBusinesses[idx] = { ...allBusinesses[idx], ...freshBiz };
        }
        populateBusinessModalFields(freshBiz);
      }
    } catch (err) {
      console.warn('Could not re-fetch latest business details:', err);
    }
  }

  function closeBusinessDetailsModal() {
    if (businessDetailsModal) {
      businessDetailsModal.style.display = 'none';
    }
    currentModalBusiness = null;
  }

  if (closeBizModalBtn) {
    closeBizModalBtn.addEventListener('click', closeBusinessDetailsModal);
  }

  if (cancelBizModalBtn) {
    cancelBizModalBtn.addEventListener('click', closeBusinessDetailsModal);
  }

  if (businessDetailsModal) {
    businessDetailsModal.addEventListener('click', (e) => {
      if (e.target === businessDetailsModal) {
        closeBusinessDetailsModal();
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && businessDetailsModal && businessDetailsModal.style.display !== 'none') {
      closeBusinessDetailsModal();
    }
  });

        // 8. Event Listeners for Filters & Refresh
        if (searchInput) {
          searchInput.addEventListener('input', () => {
            renderTable();
          });
        }

        if (statusFilter) {
          statusFilter.addEventListener('change', () => {
            renderTable();
          });
        }

        if (refreshBtn) {
          refreshBtn.addEventListener('click', async () => {
            if (refreshIcon) refreshIcon.classList.add('fa-spin');
            await Promise.all([loadOverview(), loadBusinesses()]);
            setTimeout(() => {
              if (refreshIcon) refreshIcon.classList.remove('fa-spin');
            }, 500);
          });
        }

        // Initial Data Load
        loadOverview();
        loadBusinesses();
      });
