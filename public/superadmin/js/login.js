document.addEventListener('DOMContentLoaded', () => {
  // If already authenticated, go directly to dashboard
  Auth.redirectIfAuthenticated();

  const form = document.getElementById('loginForm');
  const alertBox = document.getElementById('alertBox');
  const alertMessage = document.getElementById('alertMessage');
  const submitBtn = document.getElementById('submitBtn');
  const btnText = document.getElementById('btnText');
  const btnSpinner = document.getElementById('btnSpinner');

  function showAlert(message, isError = true) {
    alertBox.className = `alert ${isError ? 'alert-danger' : 'alert-success'}`;
    alertBox.style.display = 'flex';
    alertMessage.textContent = message;
  }

  function hideAlert() {
    alertBox.style.display = 'none';
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideAlert();

    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;

    if (!username || !password) {
      showAlert('Please enter both username and password.');
      return;
    }

    submitBtn.disabled = true;
    btnText.textContent = 'Authenticating...';
    btnSpinner.style.display = 'inline-block';

    try {
      const response = await fetch('/api/superadmin/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ username, password }),
      });

      const data = await response.json();

      if (response.ok && data.success && data.token) {
        Auth.setSession(data.token, data.admin);
        showAlert('Authentication successful! Redirecting...', false);
        setTimeout(() => {
          window.location.replace('/superadmin/dashboard');
        }, 600);
      } else {
        showAlert(data.message || 'Invalid username or password.');
        submitBtn.disabled = false;
        btnText.textContent = 'Sign In to Dashboard';
        btnSpinner.style.display = 'none';
      }
    } catch (err) {
      showAlert('Connection error. Please ensure the backend server is running.');
      submitBtn.disabled = false;
      btnText.textContent = 'Sign In to Dashboard';
      btnSpinner.style.display = 'none';
    }
  });
});
