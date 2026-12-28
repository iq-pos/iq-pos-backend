/**
 * Shows the number of new website enquiries in the sidebar.
 */
const EnquiryBadge = {
  set(count) {
    const badge = document.getElementById('navEnquiryCount');
    if (!badge) return;
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.setAttribute('aria-label', `${count} new`);
    badge.hidden = count === 0;
  },

  async refresh() {
    if (!Auth.isAuthenticated()) return;
    try {
      const response = await Auth.fetchWithAuth('/api/superadmin/enquiries?limit=1');
      const result = await response.json();
      if (result.success) this.set(result.counts.new);
    } catch (_) {
      // The count is a hint. The page itself must keep working without it.
    }
  },
};

document.addEventListener('DOMContentLoaded', () => {
  // The Enquiries page sets the count from its own list request.
  if (!document.getElementById('enquiriesTableBody')) EnquiryBadge.refresh();
});
