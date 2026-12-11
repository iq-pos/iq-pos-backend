/**
 * Super Admin Client-Side Authentication Helper
 */

const TOKEN_KEY = 'superadmin_token';
const ADMIN_KEY = 'superadmin_user';

const Auth = {
  getToken() {
    return localStorage.getItem(TOKEN_KEY);
  },

  getAdmin() {
    try {
      const data = localStorage.getItem(ADMIN_KEY);
      return data ? JSON.parse(data) : null;
    } catch (_) {
      return null;
    }
  },

  setSession(token, admin) {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(ADMIN_KEY, JSON.stringify(admin));
  },

  clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ADMIN_KEY);
  },

  isAuthenticated() {
    return !!this.getToken();
  },

  requireAuth() {
    if (!this.isAuthenticated()) {
      window.location.replace('/superadmin/login');
      return false;
    }
    return true;
  },

  redirectIfAuthenticated() {
    if (this.isAuthenticated()) {
      window.location.replace('/superadmin/dashboard');
      return true;
    }
    return false;
  },

  logout() {
    this.clearSession();
    window.location.replace('/superadmin/login');
  },

  async fetchWithAuth(url, options = {}) {
    const token = this.getToken();
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };

    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    try {
      const response = await fetch(url, {
        ...options,
        headers,
      });

      if (response.status === 401 || response.status === 403) {
        this.clearSession();
        window.location.replace('/superadmin/login');
        throw new Error('Session expired or unauthorized. Redirecting to login.');
      }

      return response;
    } catch (err) {
      throw err;
    }
  },
};
