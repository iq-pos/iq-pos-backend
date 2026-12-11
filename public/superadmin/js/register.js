document.addEventListener('DOMContentLoaded', () => {
  // If already authenticated, redirect to dashboard
  Auth.redirectIfAuthenticated();

  const form = document.getElementById('registerForm');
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

    const secretKey = document.getElementById('secretKey').value.trim();
    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;
    const confirmPassword = document.getElementById('confirmPassword').value;

    if (!secretKey) {
      showAlert('Please enter the Secret Registration Key.');
      return;
    }

    if (!username || username.length < 3) {
      showAlert('Username must be at least 3 characters long.');
      return;
    }

    if (!password || password.length < 6) {
      showAlert('Password must be at least 6 characters long.');
      return;
    }

    if (password !== confirmPassword) {
      showAlert('Passwords do not match. Please re-check.');
      return;
    }

    submitBtn.disabled = true;
    btnText.textContent = 'Verifying & Registering...';
    btnSpinner.style.display = 'inline-block';

    try {
      const response = await fetch('/api/superadmin/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          secret_key: secretKey,
          username,
          password,
        }),
      });

      const data = await response.json();

      if (response.ok && data.success) {
        showAlert('Super Admin account created successfully! Redirecting to login...', false);
        form.reset();
        setTimeout(() => {
          window.location.replace('/superadmin/login');
        }, 1200);
      } else {
        showAlert(data.message || 'Registration failed. Please try again.');
        submitBtn.disabled = false;
        btnText.textContent = 'Verify Key & Register';
        btnSpinner.style.display = 'none';
      }
    } catch (err) {
      showAlert('Connection error. Please ensure the backend server is running.');
      submitBtn.disabled = false;
      btnText.textContent = 'Verify Key & Register';
      btnSpinner.style.display = 'none';
    }
  });
});
