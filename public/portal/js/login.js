/**
 * Portal sign-in.
 *
 * Uses the existing POST /api/auth/login — there is no portal-specific
 * credential store, so an owner signs in here with exactly the account they
 * created during POS registration.
 */

(function () {
  'use strict';

  var Session = Portal.Session;
  var Api = Portal.Api;

  var form = document.getElementById('login-form');
  var alertBox = document.getElementById('alert');
  var submitBtn = document.getElementById('submit-btn');

  function showError(message) {
    alertBox.textContent = message;
    alertBox.className = 'alert alert-error show';
  }

  function showNotice(message) {
    alertBox.textContent = message;
    alertBox.className = 'alert alert-info show';
  }

  function clearAlert() {
    alertBox.className = 'alert';
  }

  // A Staff account that reached a portal page is bounced back here with a
  // marker, so it gets an explanation instead of a silent redirect loop.
  if (/[?&]denied=1/.test(location.search)) {
    showNotice('That account cannot open the Admin Panel. Sign in as an administrator.');
  }

  // Already signed in with a non-expired Admin token — skip the form.
  var existing = Session.read();
  if (existing && existing.token && existing.user && existing.user.role === 'Admin') {
    if (typeof Session.isTokenExpired === 'function' && Session.isTokenExpired(existing.token)) {
      Session.clear();
    } else {
      location.replace('dashboard.html');
    }
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    clearAlert();

    var identifier = document.getElementById('identifier').value.trim();
    var password = document.getElementById('password').value;

    if (!identifier || !password) {
      showError('Enter both your email or username and your password.');
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in…';

    Api.post('/api/auth/login', {
      email_or_username: identifier,
      password: password,
    })
      .then(function (payload) {
        // The portal manages terminals and staff accounts, so only the business
        // owner belongs here. Staff credentials are valid for the POS clients
        // but are turned away at this door.
        if (!payload.user || payload.user.role !== 'Admin') {
          showError('The Admin Panel is for administrators only.');
          return;
        }

        Session.save(payload.token, payload.user);
        location.replace('dashboard.html');
      })
      .catch(function (error) {
        showError(error.message);
      })
      .finally(function () {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign in';
      });
  });
})();
