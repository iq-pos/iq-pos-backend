/**
 * Business Email Settings — Dedicated Page Logic
 */

document.addEventListener('DOMContentLoaded', () => {
  // 1. Enforce Authentication
  if (!Auth.requireAuth()) return;

  // 2. Set Admin Profile in Navbar
  const admin = Auth.getAdmin();
  if (admin && admin.username) {
    const userDisplay = document.getElementById('usernameDisplay');
    const userAvatar = document.getElementById('userAvatar');
    if (userDisplay) userDisplay.textContent = admin.username;
    if (userAvatar) {
      userAvatar.textContent = admin.username.substring(0, 2).toUpperCase();
    }
  }

  // 3. Setup Logout
  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', () => {
      if (confirm('Are you sure you want to log out of the Super Admin portal?')) {
        Auth.logout();
      }
    });
  }

  // 4. DOM Elements
  const listView = document.getElementById('listView');
  const editView = document.getElementById('editView');

  const pageAlertBox = document.getElementById('pageAlertBox');
  const pageAlertMsg = document.getElementById('pageAlertMsg');

  const breadcrumbEditSep = document.getElementById('breadcrumbEditSep');
  const breadcrumbEditLabel = document.getElementById('breadcrumbEditLabel');
  const breadcrumbEmailLink = document.getElementById('breadcrumbEmailLink');

  // Metrics
  const metricTotal = document.getElementById('metricTotal');
  const metricConnected = document.getElementById('metricConnected');
  const metricPending = document.getElementById('metricPending');
  const metricUnconfigured = document.getElementById('metricUnconfigured');
  const businessCountBadge = document.getElementById('businessCountBadge');

  // Table & Filters
  const tableBody = document.getElementById('emailSettingsTableBody');
  const searchInput = document.getElementById('searchInput');
  const statusFilter = document.getElementById('statusFilter');
  const refreshBtn = document.getElementById('refreshBtn');
  const refreshIcon = document.getElementById('refreshIcon');

  // Edit Form
  const emailSettingsForm = document.getElementById('emailSettingsForm');
  const editFormTitle = document.getElementById('editFormTitle');
  const editFormSubtitle = document.getElementById('editFormSubtitle');
  const backToListBtn = document.getElementById('backToListBtn');
  const cancelEditBtn = document.getElementById('cancelEditBtn');

  const editBusinessSelect = document.getElementById('editBusinessSelect');
  const selectedBizDetails = document.getElementById('selectedBizDetails');
  const oauthStatusBadge = document.getElementById('oauthStatusBadge');
  const oauthLastTested = document.getElementById('oauthLastTested');
  const senderEmailInput = document.getElementById('senderEmailInput');
  const clientIdInput = document.getElementById('clientIdInput');
  const clientSecretInput = document.getElementById('clientSecretInput');
  const secretStatusHint = document.getElementById('secretStatusHint');
  const redirectUriDisplay = document.getElementById('redirectUriDisplay');
  const copyRedirectUriBtn = document.getElementById('copyRedirectUriBtn');
  const copyBtnText = document.getElementById('copyBtnText');
  const connectGmailBtn = document.getElementById('connectGmailBtn');
  const testEmailBtn = document.getElementById('testEmailBtn');
  const saveEmailConfigBtn = document.getElementById('saveEmailConfigBtn');

  // Dropdown toggle support
  const businessSettingsBtn = document.getElementById('businessSettingsBtn');
  const businessSettingsDropdown = document.getElementById('businessSettingsDropdown');
  if (businessSettingsBtn && businessSettingsDropdown) {
    businessSettingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      businessSettingsDropdown.classList.toggle('active');
    });
    document.addEventListener('click', (e) => {
      if (!businessSettingsDropdown.contains(e.target)) {
        businessSettingsDropdown.classList.remove('active');
      }
    });
  }

  // Set accurate current host for Redirect URI
  if (redirectUriDisplay) {
    redirectUriDisplay.value = `${window.location.origin}/api/superadmin/email-settings/oauth/callback`;
  }

  // 5. State
  let allSettings = [];
  let currentBusinessId = null;

  // 6. Utility Functions
  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function showPageAlert(msg, isError = false) {
    if (!pageAlertBox || !pageAlertMsg) return;
    pageAlertBox.className = `alert ${isError ? 'alert-danger' : 'alert-success'}`;
    pageAlertMsg.innerHTML = isError
      ? `<i class="fa-solid fa-triangle-exclamation"></i> ${escapeHtml(msg)}`
      : `<i class="fa-solid fa-circle-check"></i> ${escapeHtml(msg)}`;
    pageAlertBox.style.display = 'flex';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function hidePageAlert() {
    if (pageAlertBox) pageAlertBox.style.display = 'none';
  }

  // Copy Redirect URI handler
  if (copyRedirectUriBtn && redirectUriDisplay) {
    copyRedirectUriBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(redirectUriDisplay.value);
        if (copyBtnText) copyBtnText.textContent = 'Copied!';
        setTimeout(() => {
          if (copyBtnText) copyBtnText.textContent = 'Copy';
        }, 2000);
      } catch (_) {
        redirectUriDisplay.select();
        document.execCommand('copy');
        if (copyBtnText) copyBtnText.textContent = 'Copied!';
        setTimeout(() => {
          if (copyBtnText) copyBtnText.textContent = 'Copy';
        }, 2000);
      }
    });
  }

  // 7. Data Fetching
  async function loadAllSettings(silent = false) {
    if (!silent && refreshIcon) {
      refreshIcon.classList.add('fa-spin');
    }

    try {
      const res = await Auth.fetchWithAuth('/api/superadmin/email-settings');
      const data = await res.json();

      if (res.ok && data.success) {
        allSettings = data.settings || [];
        updateMetrics();
        populateBusinessDropdown();
        filterAndRenderTable();
      } else {
        showPageAlert(data.message || 'Failed to load business email settings.', true);
      }
    } catch (err) {
      console.error('Failed to fetch email settings:', err);
      showPageAlert('Network error while loading business email settings.', true);
      if (tableBody) {
        tableBody.innerHTML = `
          <tr>
            <td colspan="8" class="empty-state" style="color: #f87171;">
              <i class="fa-solid fa-triangle-exclamation" style="font-size: 24px; margin-bottom: 8px;"></i>
              <p>Failed to connect to backend service. Please check your connection and retry.</p>
            </td>
          </tr>
        `;
      }
    } finally {
      if (refreshIcon) {
        setTimeout(() => refreshIcon.classList.remove('fa-spin'), 350);
      }
    }
  }

  function updateMetrics() {
    const total = allSettings.length;
    const connected = allSettings.filter((s) => s.is_connected).length;
    const pending = allSettings.filter((s) => !s.is_connected && s.client_id_configured).length;
    const unconfigured = allSettings.filter((s) => !s.client_id_configured).length;

    if (metricTotal) metricTotal.textContent = total;
    if (metricConnected) metricConnected.textContent = connected;
    if (metricPending) metricPending.textContent = pending;
    if (metricUnconfigured) metricUnconfigured.textContent = unconfigured;
    if (businessCountBadge) businessCountBadge.textContent = `${total} Businesses`;
  }

  function populateBusinessDropdown() {
    if (!editBusinessSelect) return;
    const currentVal = editBusinessSelect.value;
    editBusinessSelect.innerHTML = '<option value="">-- Select a business --</option>' +
      allSettings.map((b) => {
        const label = `${b.business_name} (ID: ${b.business_id})`;
        return `<option value="${escapeHtml(b.business_id)}">${escapeHtml(label)}</option>`;
      }).join('');

    if (currentVal && allSettings.some((b) => b.business_id === currentVal)) {
      editBusinessSelect.value = currentVal;
    }
  }

  function filterAndRenderTable() {
    if (!tableBody) return;

    const query = (searchInput ? searchInput.value.trim().toLowerCase() : '');
    const filter = (statusFilter ? statusFilter.value : 'all');

    let filtered = allSettings.filter((item) => {
      // Status Filter
      if (filter !== 'all' && item.status !== filter) {
        return false;
      }

      // Search Query
      if (query) {
        const matchesName = (item.business_name || '').toLowerCase().includes(query);
        const matchesId = (item.business_id || '').toLowerCase().includes(query);
        const matchesSender = (item.sender_email || '').toLowerCase().includes(query);
        const matchesOwner = (item.owner_name || '').toLowerCase().includes(query);
        return matchesName || matchesId || matchesSender || matchesOwner;
      }

      return true;
    });

    if (filtered.length === 0) {
      tableBody.innerHTML = `
        <tr>
          <td colspan="8" class="empty-state">
            <i class="fa-regular fa-folder-open" style="font-size: 26px; color: #64748b; margin-bottom: 8px;"></i>
            <p style="color: #94a3b8;">No matching business email configurations found.</p>
          </td>
        </tr>
      `;
      return;
    }

    tableBody.innerHTML = filtered.map((item) => {
      // Status Badge
      let statusBadge = '';
      if (item.is_connected) {
        statusBadge = `
          <span class="badge-pill badge-active" title="Connected and authorized via Google OAuth">
            <i class="fa-solid fa-circle-check"></i> Connected
          </span>
        `;
      } else if (item.client_id_configured) {
        statusBadge = `
          <span class="badge-pill badge-inactive" style="background: rgba(245, 158, 11, 0.12); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.3);" title="Client ID saved; OAuth authorization pending">
            <i class="fa-solid fa-triangle-exclamation"></i> Pending OAuth
          </span>
        `;
      } else {
        statusBadge = `
          <span class="badge-pill badge-inactive" title="No Gmail or OAuth credentials configured yet">
            <i class="fa-solid fa-circle-xmark"></i> Unconfigured
          </span>
        `;
      }

      // Secret Status
      const secretBadge = item.client_secret_configured
        ? `<span style="color: #34d399; font-size: 11.5px; font-weight: 600;"><i class="fa-solid fa-lock"></i> Encrypted</span>`
        : `<span style="color: #94a3b8; font-size: 11.5px;">Not set</span>`;

      // Formatted Last Verified
      let lastVerifiedStr = 'Never';
      if (item.last_tested_at) {
        const d = new Date(item.last_tested_at);
        lastVerifiedStr = d.toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });
      }

      // Display Client ID truncated
      let clientIdDisplay = '<span style="color: #64748b;">--</span>';
      if (item.client_id) {
        const short = item.client_id.length > 22
          ? `${item.client_id.substring(0, 18)}...`
          : item.client_id;
        clientIdDisplay = `<span style="font-family: var(--font-mono); font-size: 11px; color: #cbd5e1;" title="${escapeHtml(item.client_id)}">${escapeHtml(short)}</span>`;
      }

      const senderEmailDisplay = item.sender_email
        ? `<span style="color: #f8fafc; font-weight: 500;"><i class="fa-regular fa-envelope" style="margin-right: 6px; color: #818cf8;"></i>${escapeHtml(item.sender_email)}</span>`
        : `<span style="color: #64748b; font-style: italic;">Not configured</span>`;

      return `
        <tr>
          <td>
            <span class="stat-pill" style="font-weight: 700; color: #f8fafc;">
              ${escapeHtml(item.business_id)}
            </span>
          </td>
          <td>
            <div style="display: flex; flex-direction: column;">
              <span style="font-weight: 600; color: var(--text-main); font-size: 13.5px;">
                ${escapeHtml(item.business_name)}
              </span>
              <span style="font-size: 11.5px; color: var(--text-muted);">
                Owner: ${escapeHtml(item.owner_name || 'Admin')}
              </span>
            </div>
          </td>
          <td>${senderEmailDisplay}</td>
          <td>${clientIdDisplay}</td>
          <td>${secretBadge}</td>
          <td style="text-align: center;">${statusBadge}</td>
          <td>
            <span style="font-size: 12px; color: var(--text-muted);">
              ${escapeHtml(lastVerifiedStr)}
            </span>
          </td>
          <td style="text-align: center;">
            <button class="btn-edit-action edit-btn" data-biz="${escapeHtml(item.business_id)}">
              <i class="fa-solid fa-pen-to-square"></i>
              <span>Edit</span>
            </button>
          </td>
        </tr>
      `;
    }).join('');

    // Attach Edit button click listeners
    const editBtns = tableBody.querySelectorAll('.edit-btn');
    editBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const bizId = btn.getAttribute('data-biz');
        if (bizId) {
          openEditView(bizId);
        }
      });
    });
  }

  // 8. Navigation & View Switching
  function openListView() {
    hidePageAlert();
    if (listView) listView.style.display = 'block';
    if (editView) editView.style.display = 'none';

    if (breadcrumbEditSep) breadcrumbEditSep.style.display = 'none';
    if (breadcrumbEditLabel) breadcrumbEditLabel.style.display = 'none';

    currentBusinessId = null;
    window.location.hash = 'list';
  }

  async function openEditView(businessId) {
    hidePageAlert();
    if (!businessId) return;

    currentBusinessId = businessId;

    if (listView) listView.style.display = 'none';
    if (editView) editView.style.display = 'block';

    const bizObj = allSettings.find((b) => b.business_id === businessId);
    const bizName = bizObj ? bizObj.business_name : `Business ${businessId}`;

    if (breadcrumbEditSep) breadcrumbEditSep.style.display = 'inline';
    if (breadcrumbEditLabel) {
      breadcrumbEditLabel.style.display = 'inline';
      breadcrumbEditLabel.textContent = `Edit: ${bizName}`;
    }

    if (editFormTitle) {
      editFormTitle.textContent = `Edit Email Settings — ${bizName}`;
    }
    if (editFormSubtitle) {
      editFormSubtitle.textContent = `Configure Google OAuth 2.0 to deliver PDF reports for Business ID ${businessId}`;
    }

    if (editBusinessSelect) {
      editBusinessSelect.value = businessId;
    }

    window.location.hash = `edit?id=${encodeURIComponent(businessId)}`;
    window.scrollTo({ top: 0, behavior: 'smooth' });

    // Load business specific configuration
    await loadSingleBusinessConfig(businessId);
  }

  async function loadSingleBusinessConfig(businessId) {
    try {
      const res = await Auth.fetchWithAuth(`/api/superadmin/email-settings/${encodeURIComponent(businessId)}`);
      const data = await res.json();

      if (res.ok && data.success && data.settings) {
        const s = data.settings;

        if (senderEmailInput) senderEmailInput.value = s.sender_email || '';
        if (clientIdInput) clientIdInput.value = s.client_id || '';
        if (clientSecretInput) {
          clientSecretInput.value = '';
          clientSecretInput.placeholder = s.client_secret_configured
            ? '•••••••••••••••• (Encrypted on server)'
            : 'Enter Google Client Secret';
        }

        if (secretStatusHint) {
          if (s.client_secret_configured) {
            secretStatusHint.innerHTML = '<span style="color: #34d399;"><i class="fa-solid fa-lock"></i> Client Secret is configured and encrypted.</span> Leave blank to keep existing.';
          } else {
            secretStatusHint.textContent = 'Encrypted with AES-256-GCM. Never exposed in API responses.';
          }
        }

        if (oauthStatusBadge) {
          if (s.is_connected) {
            oauthStatusBadge.className = 'badge-pill badge-active';
            oauthStatusBadge.innerHTML = '<i class="fa-solid fa-circle-check"></i> Connected — Ready to Send';
            if (testEmailBtn) testEmailBtn.disabled = false;
          } else {
            oauthStatusBadge.className = 'badge-pill badge-inactive';
            oauthStatusBadge.innerHTML = '<i class="fa-solid fa-circle-xmark"></i> Not Connected';
            if (testEmailBtn) testEmailBtn.disabled = true;
          }
        }

        if (oauthLastTested) {
          if (s.last_tested_at) {
            const d = new Date(s.last_tested_at);
            oauthLastTested.textContent = `Last verified: ${d.toLocaleString()}`;
          } else {
            oauthLastTested.textContent = 'Last verified: Never';
          }
        }

        const biz = allSettings.find((b) => b.business_id === businessId);
        if (selectedBizDetails && biz) {
          selectedBizDetails.style.display = 'block';
          selectedBizDetails.textContent = `Owner: ${biz.owner_name || 'Admin'} • Contact: ${biz.business_contact_email || 'N/A'}`;
        }
      }
    } catch (err) {
      console.error('Failed to load business email settings:', err);
      showPageAlert('Failed to load configuration details for selected business.', true);
    }
  }

  // 9. Event Listeners
  if (backToListBtn) backToListBtn.addEventListener('click', openListView);
  if (cancelEditBtn) cancelEditBtn.addEventListener('click', openListView);
  if (breadcrumbEmailLink) {
    breadcrumbEmailLink.addEventListener('click', (e) => {
      e.preventDefault();
      openListView();
    });
  }

  if (editBusinessSelect) {
    editBusinessSelect.addEventListener('change', (e) => {
      const selectedId = e.target.value;
      if (selectedId) {
        openEditView(selectedId);
      }
    });
  }

  if (searchInput) searchInput.addEventListener('input', filterAndRenderTable);
  if (statusFilter) statusFilter.addEventListener('change', filterAndRenderTable);
  if (refreshBtn) refreshBtn.addEventListener('click', () => loadAllSettings());

  // 10. Save Credentials Form Submission
  if (emailSettingsForm) {
    emailSettingsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      hidePageAlert();

      const business_id = editBusinessSelect ? editBusinessSelect.value : currentBusinessId;
      const sender_email = senderEmailInput ? senderEmailInput.value.trim() : '';
      const client_id = clientIdInput ? clientIdInput.value.trim() : '';
      const client_secret = clientSecretInput ? clientSecretInput.value.trim() : '';

      if (!business_id) {
        showPageAlert('Please select a target business.', true);
        return;
      }

      if (saveEmailConfigBtn) {
        saveEmailConfigBtn.disabled = true;
        saveEmailConfigBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Saving...</span>';
      }

      try {
        const payload = {
          business_id,
          sender_email,
          client_id,
        };
        if (client_secret) {
          payload.client_secret = client_secret;
        }

        const res = await Auth.fetchWithAuth('/api/superadmin/email-settings', {
          method: 'POST',
          body: JSON.stringify(payload),
        });

        const data = await res.json();

        if (res.ok && data.success) {
          showPageAlert(data.message || 'Credentials saved successfully!');
          await loadAllSettings(true);
          await loadSingleBusinessConfig(business_id);
        } else {
          showPageAlert(data.message || 'Failed to save configuration.', true);
        }
      } catch (err) {
        console.error('Failed to save email config:', err);
        showPageAlert('Network error while saving email credentials.', true);
      } finally {
        if (saveEmailConfigBtn) {
          saveEmailConfigBtn.disabled = false;
          saveEmailConfigBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> <span>Save Credentials</span>';
        }
      }
    });
  }

  // 11. Connect Gmail via Google OAuth
  if (connectGmailBtn) {
    connectGmailBtn.addEventListener('click', () => {
      const businessId = editBusinessSelect ? editBusinessSelect.value : currentBusinessId;
      if (!businessId) {
        showPageAlert('Please select a business first.', true);
        return;
      }

      if (!clientIdInput || !clientIdInput.value.trim()) {
        showPageAlert('Please enter and save a valid Google Client ID before connecting.', true);
        return;
      }

      const url = `/api/superadmin/email-settings/oauth/connect?business_id=${encodeURIComponent(businessId)}`;
      const w = 600;
      const h = 700;
      const left = window.screen.width / 2 - w / 2;
      const top = window.screen.height / 2 - h / 2;

      window.open(
        url,
        'google_oauth_popup',
        `width=${w},height=${h},top=${top},left=${left},scrollbars=yes,status=yes`
      );
    });
  }

  // Handle OAuth postMessage from callback window
  window.addEventListener('message', async (e) => {
    if (e.data && e.data.type === 'GMAIL_CONNECTED') {
      const bizId = e.data.business_id;
      showPageAlert(`Gmail OAuth 2.0 authorized successfully for Business ${bizId}!`);
      await loadAllSettings(true);
      if (currentBusinessId === bizId) {
        await loadSingleBusinessConfig(bizId);
      }
    }
  });

  // 12. Send Test Email
  if (testEmailBtn) {
    testEmailBtn.addEventListener('click', async () => {
      const businessId = editBusinessSelect ? editBusinessSelect.value : currentBusinessId;
      if (!businessId) {
        showPageAlert('Please select a business.', true);
        return;
      }

      const defaultRecipient = senderEmailInput ? senderEmailInput.value : '';
      const testRecipient = prompt('Enter recipient email address for test verification:', defaultRecipient);
      if (!testRecipient || !testRecipient.trim()) return;

      hidePageAlert();
      testEmailBtn.disabled = true;
      testEmailBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Sending...</span>';

      try {
        const res = await Auth.fetchWithAuth('/api/superadmin/email-settings/test', {
          method: 'POST',
          body: JSON.stringify({
            business_id: businessId,
            test_recipient: testRecipient.trim(),
          }),
        });

        const data = await res.json();

        if (res.ok && data.success) {
          showPageAlert(data.message || `Test email dispatched successfully to ${testRecipient}!`);
          await loadAllSettings(true);
          await loadSingleBusinessConfig(businessId);
        } else {
          showPageAlert(data.message || 'Test email failed. Please re-check OAuth authorization.', true);
        }
      } catch (err) {
        showPageAlert('Network error while attempting test email dispatch.', true);
      } finally {
        testEmailBtn.disabled = false;
        testEmailBtn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> <span>Test Email</span>';
      }
    });
  }

  // 13. URL Hash Routing Handler
  function handleHashRouting() {
    const hash = window.location.hash;
    if (hash.startsWith('#edit')) {
      const params = new URLSearchParams(hash.replace('#edit?', ''));
      const id = params.get('id');
      if (id) {
        openEditView(id);
        if (params.get('connected') === '1') {
          showPageAlert(`Gmail OAuth 2.0 authorized successfully for Business ${id}!`);
        }
        return;
      }
    }
    openListView();
  }

  window.addEventListener('hashchange', handleHashRouting);

  // Initial Data Load
  loadAllSettings().then(() => {
    handleHashRouting();
  });
});
