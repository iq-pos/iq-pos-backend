/**
 * Website Enquiries — Super Admin
 *
 * Every value here was typed by an anonymous visitor. Only ever write it to
 * the page with textContent, never innerHTML.
 */

document.addEventListener('DOMContentLoaded', () => {
  if (!Auth.requireAuth()) return;

  const API = '/api/superadmin/enquiries';
  const PAGE_SIZE = 20;
  const STATUS_LABELS = {
    new: 'New',
    contacted: 'Contacted',
    demo_scheduled: 'Demo scheduled',
    won: 'Won',
    lost: 'Lost',
  };
  const TYPE_LABELS = {
    restaurant: 'Restaurant',
    cafe: 'Cafe',
    juice_shop: 'Juice shop',
    retail: 'Retail',
    other: 'Other',
  };
  const INTEREST_LABELS = { demo: 'Demo', quote: 'Quote' };
  const PLAN_LABELS = { starter: 'Starter', growth: 'Growth', business: 'Business' };

  const $ = (id) => document.getElementById(id);
  const tableBody = $('enquiriesTableBody');
  const searchInput = $('searchInput');
  const statusFilter = $('statusFilter');
  const fromDate = $('fromDate');
  const toDate = $('toDate');
  const modal = $('enquiryModal');
  const metricButtons = [...document.querySelectorAll('.enq-metric')];

  let page = 1;
  let currentId = null;
  let latestRequest = 0;
  let lastFocused = null;

  // ── Sidebar ──────────────────────────────────────────
  const admin = Auth.getAdmin();
  if (admin && admin.username) {
    $('usernameDisplay').textContent = admin.username;
    $('userAvatar').textContent = admin.username.substring(0, 2).toUpperCase();
  }
  const settingsGroup = $('navGroupBusinessSettings');
  settingsGroup.querySelector('.sa-nav-group-header').addEventListener('click', () => {
    settingsGroup.classList.toggle('open');
  });
  $('logoutBtn').addEventListener('click', () => {
    if (confirm('Are you sure you want to log out of the Super Admin portal?')) Auth.logout();
  });

  // ── Helpers ──────────────────────────────────────────
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function formatDate(value) {
    return new Date(value).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function showError(message) {
    $('pageAlertMsg').textContent = message || '';
    $('pageAlertBox').style.display = message ? 'flex' : 'none';
  }

  function showMessageRow(message) {
    const cell = el('td', 'empty-state', message);
    cell.colSpan = 7;
    const row = el('tr');
    row.append(cell);
    tableBody.replaceChildren(row);
  }

  function filterParams() {
    const params = new URLSearchParams();
    if (searchInput.value.trim()) params.set('search', searchInput.value.trim());
    if (statusFilter.value !== 'all') params.set('status', statusFilter.value);
    if (fromDate.value) params.set('from', fromDate.value);
    if (toDate.value) params.set('to', toDate.value);
    return params;
  }

  // ── List ─────────────────────────────────────────────
  function buildRow(item) {
    const row = el('tr');

    const contact = el('td', 'enq-cell');
    contact.append(el('strong', '', item.name), el('span', 'enq-sub', `+91 ${item.mobile}`));

    const business = el('td', 'enq-cell');
    business.append(el('span', '', item.business_name));
    if (item.business_type) {
      business.append(el('span', 'enq-sub', TYPE_LABELS[item.business_type] || item.business_type));
    }

    const interest = el('td');
    interest.append(el('span', '', INTEREST_LABELS[item.interest] || item.interest));
    if (item.plan) interest.append(el('span', 'enq-sub', PLAN_LABELS[item.plan] || item.plan));

    const status = el('td');
    status.append(
      el('span', `badge-pill enq-status-${item.status}`, STATUS_LABELS[item.status] || item.status)
    );

    const actions = el('td');
    actions.style.textAlign = 'center';
    const open = el('button', 'btn-view-details', 'Open');
    open.type = 'button';
    open.setAttribute('aria-label', `Open enquiry from ${item.name}`);
    open.addEventListener('click', () => openEnquiry(item.id));
    actions.append(open);

    row.append(
      el('td', '', formatDate(item.created_at)),
      contact,
      business,
      el('td', 'enq-cell', item.city || '—'),
      interest,
      status,
      actions
    );
    return row;
  }

  async function loadEnquiries() {
    const request = ++latestRequest;
    const params = filterParams();
    params.set('page', page);
    params.set('limit', PAGE_SIZE);

    metricButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.status === statusFilter.value));
    });

    try {
      const response = await Auth.fetchWithAuth(`${API}?${params}`);
      const result = await response.json();
      if (request !== latestRequest) return;
      if (!response.ok) throw new Error(result.message);

      const { data, counts, pagination } = result;
      if (data.length === 0 && page > 1) {
        page = pagination.total_pages;
        loadEnquiries();
        return;
      }

      showError('');
      EnquiryBadge.set(counts.new);
      document.querySelectorAll('[data-count]').forEach((node) => {
        node.textContent = counts[node.dataset.count];
      });
      if (data.length > 0) {
        tableBody.replaceChildren(...data.map(buildRow));
      } else {
        showMessageRow(
          filterParams().toString() ? 'No enquiries match these filters.' : 'No enquiries yet.'
        );
      }

      $('enquiryTotal').textContent = `${pagination.total} found`;
      $('pageInfo').textContent = `Page ${pagination.page} of ${pagination.total_pages}`;
      $('prevPageBtn').disabled = pagination.page <= 1;
      $('nextPageBtn').disabled = pagination.page >= pagination.total_pages;
    } catch (error) {
      if (request !== latestRequest) return;
      showMessageRow('Enquiries could not be loaded.');
      showError(error.message || 'Enquiries could not be loaded. Try Refresh.');
    }
  }

  function reload() {
    page = 1;
    loadEnquiries();
  }

  let searchTimer;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(reload, 300);
  });
  [statusFilter, fromDate, toDate].forEach((input) => input.addEventListener('change', reload));
  metricButtons.forEach((button) => {
    button.addEventListener('click', () => {
      const { status } = button.dataset;
      statusFilter.value = statusFilter.value === status ? 'all' : status;
      reload();
    });
  });
  $('clearFiltersBtn').addEventListener('click', () => {
    searchInput.value = '';
    statusFilter.value = 'all';
    fromDate.value = '';
    toDate.value = '';
    reload();
  });
  $('refreshBtn').addEventListener('click', loadEnquiries);
  $('prevPageBtn').addEventListener('click', () => {
    page -= 1;
    loadEnquiries();
  });
  $('nextPageBtn').addEventListener('click', () => {
    page += 1;
    loadEnquiries();
  });

  // ── Export ───────────────────────────────────────────
  // Fetched with the Authorization header, so the token never goes in a URL.
  $('exportBtn').addEventListener('click', async () => {
    const button = $('exportBtn');
    button.disabled = true;
    $('exportBtnText').textContent = 'Exporting...';
    try {
      const response = await Auth.fetchWithAuth(`${API}/export?${filterParams()}`);
      if (!response.ok) throw new Error((await response.json()).message);
      const name = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '');
      const url = URL.createObjectURL(await response.blob());
      const link = el('a');
      link.href = url;
      link.download = name ? name[1] : 'iqpos-enquiries.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showError('');
    } catch (error) {
      showError(error.message || 'The export failed. Please try again.');
    } finally {
      button.disabled = false;
      $('exportBtnText').textContent = 'Export CSV';
    }
  });

  // ── Details ──────────────────────────────────────────
  function setLink(id, text, href) {
    const target = $(id);
    if (!text) {
      target.textContent = '—';
      return;
    }
    const link = el('a', '', text);
    link.href = href;
    target.replaceChildren(link);
  }

  function showModalError(message) {
    $('modalError').textContent = message || '';
    $('modalError').style.display = message ? 'flex' : 'none';
  }

  async function openEnquiry(id) {
    lastFocused = document.activeElement;
    try {
      const response = await Auth.fetchWithAuth(`${API}/${id}`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      const item = result.data;

      currentId = item.id;
      $('modalTitle').textContent = item.business_name;
      $('modalReceived').textContent = `Received ${formatDate(item.created_at)}`;
      $('dName').textContent = item.name;
      setLink('dMobile', `+91 ${item.mobile}`, `tel:+91${item.mobile}`);
      setLink('dEmail', item.email, `mailto:${encodeURIComponent(item.email || '')}`);
      $('dType').textContent = TYPE_LABELS[item.business_type] || '—';
      $('dCity').textContent = item.city || '—';
      $('dLocations').textContent = item.num_locations || '—';
      $('dTerminals').textContent = item.num_terminals || '—';
      $('dInterest').textContent = INTEREST_LABELS[item.interest] || item.interest;
      $('dPlan').textContent = PLAN_LABELS[item.plan] || '—';
      $('dMessage').textContent = item.message || '—';
      $('modalStatus').value = item.status;
      $('modalNotes').value = item.notes || '';
      showModalError('');
      modal.style.display = 'flex';
      $('modalStatus').focus();
    } catch (error) {
      showError(error.message || 'The enquiry could not be opened.');
    }
  }

  function closeModal() {
    modal.style.display = 'none';
    currentId = null;
    if (lastFocused && lastFocused.isConnected) lastFocused.focus();
  }

  $('modalSaveBtn').addEventListener('click', async () => {
    const button = $('modalSaveBtn');
    button.disabled = true;
    showModalError('');
    try {
      const response = await Auth.fetchWithAuth(`${API}/${currentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: $('modalStatus').value, notes: $('modalNotes').value }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message);
      closeModal();
      loadEnquiries();
    } catch (error) {
      showModalError(error.message || 'The changes could not be saved.');
    } finally {
      button.disabled = false;
    }
  });
  $('modalCloseBtn').addEventListener('click', closeModal);
  $('modalCancelBtn').addEventListener('click', closeModal);
  modal.addEventListener('mousedown', (event) => {
    if (event.target === modal) closeModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && modal.style.display !== 'none') closeModal();
  });

  loadEnquiries();
});
