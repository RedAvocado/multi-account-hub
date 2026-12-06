'use strict';

// Email sign-in on the signed-out page. A one-time password is answered with
// "choose your own password", and both are sent together to finish.
const form = document.querySelector('#password-form');
if (form) {
  const email = document.querySelector('#login-email');
  const password = document.querySelector('#login-password');
  const extra = document.querySelector('#new-password-fields');
  const next = document.querySelector('#login-new-password');
  const confirm = document.querySelector('#login-confirm-password');
  const submit = document.querySelector('#password-submit');
  const status = document.querySelector('#password-status');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    status.textContent = '';
    if (!email.value.trim() || !password.value) { status.textContent = 'Enter your email and password.'; return; }
    const body = {email: email.value.trim(), password: password.value};
    if (!extra.hidden) {
      if (next.value.length < 12) { status.textContent = 'Use at least 12 characters for your new password.'; next.focus(); return; }
      if (next.value !== confirm.value) { status.textContent = 'The new passwords do not match.'; confirm.focus(); return; }
      body.newPassword = next.value;
    }
    submit.disabled = true;
    try {
      const response = await fetch('/portal/password-login', {method: 'POST', credentials: 'same-origin',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
      const data = await response.json().catch(() => ({}));
      if (response.ok) { location.replace('/'); return; }
      if (response.status === 409 && data.needsNewPassword) {
        extra.hidden = false; next.required = true; confirm.required = true;
        email.readOnly = true; password.readOnly = true;
        submit.textContent = 'Set password and sign in';
        status.textContent = data.error;
        next.focus();
      } else {
        status.textContent = data.error || 'Sign-in failed. Please try again.';
      }
    } catch (_) {
      status.textContent = 'Sign-in failed. Check your connection and try again.';
    }
    submit.disabled = false;
  });
}
