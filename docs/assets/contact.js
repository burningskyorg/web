{
  const form = document.querySelector('.form-panel form');
  const status = document.getElementById('security-status');

  // Keep the message in the browser while verification is pending or blocked.
  // Formspree independently verifies the token; this is only a UX guard.
  form.addEventListener('submit', (event) => {
    if (!form.elements.namedItem('cf-turnstile-response')?.value) {
      event.preventDefault();
      status.textContent = 'The security check is not complete. Complete it and try again. If it does not load, check whether your browser is blocking it.';
    } else {
      status.textContent = '';
    }
  });

  form.querySelector('button[type="submit"]').disabled = false;
}