(() => {
  const form = document.querySelector('.form-panel form');
  if (!form) return;

  const status = document.getElementById('security-status');
  const widget = form.querySelector('.cf-turnstile');
  const submitButton = form.querySelector('button[type="submit"]');
  const config = {
    'https://burningskyorg.github.io': {
      endpoint: 'https://burning-sky-contact.burningsky.workers.dev/contact',
      sitekey: '0x4AAAAAAG3Ifu6IrqiWVPH5',
    },
    'https://burningsky.org': {
      endpoint: 'https://burning-sky-contact-production.burningsky.workers.dev/contact',
      sitekey: '0x4AAAAAAG4Fz1HDYcP_lC69',
    },
  }[window.location.origin];
  let widgetId = null;

  const controls = [
    form.elements.namedItem('name'),
    form.elements.namedItem('email'),
    form.elements.namedItem('faq_acknowledged'),
    form.elements.namedItem('message'),
  ];
  let pending = false;

  function setPending(value) {
    pending = value;
    for (const control of controls) control.disabled = value;
    submitButton.disabled = value;
  }

  function resetChallenge() {
    try {
      if (widgetId && typeof window.turnstile?.reset === 'function') window.turnstile.reset(widgetId);
    } catch {
      // Clear any stale response even if the vendor widget is unavailable.
    }
    const token = form.elements.namedItem('cf-turnstile-response');
    if (token) token.value = '';
  }

  const serverMessages = {
    invalid_input: 'Please check your name, email address, FAQ acknowledgment, and message, then try again.',
    verification_failed: 'The security check could not be verified. Complete it again and resend your message.',
    forbidden_origin: 'This request was not accepted from this page. Reload and try again.',
    rate_limited: 'Too many messages were sent recently. Please wait before trying again.',
    unavailable: 'The contact service is temporarily unavailable. We couldn’t confirm whether it received your message. Your details are still here; retrying could duplicate your message.',
  };
  const expectedErrorsByStatus = {
    400: ['invalid_input'],
    403: ['verification_failed', 'forbidden_origin'],
    429: ['rate_limited'],
    503: ['unavailable'],
  };
  const uncertainResponse = 'We couldn’t confirm whether the contact service received your message. Your details are still here; retrying could duplicate your message.';

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!config || !widgetId || pending || !form.reportValidity()) return;

    const tokenControl = form.elements.namedItem('cf-turnstile-response');
    const token = tokenControl?.value.trim();
    if (!token) {
      status.textContent = 'The security check is not complete. Complete it and try again. If it does not load, check whether your browser is blocking it.';
      return;
    }

    const faqAcknowledged = form.elements.namedItem('faq_acknowledged');
    const payload = {
      name: form.elements.namedItem('name').value,
      email: form.elements.namedItem('email').value,
      faq_acknowledged: faqAcknowledged.checked ? faqAcknowledged.value : '',
      message: form.elements.namedItem('message').value,
      'cf-turnstile-response': token,
    };

    setPending(true);
    status.textContent = 'Sending your message…';

    try {
      const response = await fetch(config.endpoint, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      const result = await response.json().catch(() => null);
      if (response.status === 202 && result?.ok === true) {
        form.reset();
        status.textContent = 'Your message was sent. Thank you.';
        return;
      }
      const expectedErrors = expectedErrorsByStatus[response.status] || [];
      status.textContent = expectedErrors.includes(result?.error)
        ? serverMessages[result.error]
        : uncertainResponse;
    } catch (error) {
      status.textContent = error?.name === 'TimeoutError'
        ? 'Sending timed out. We couldn’t confirm whether the contact service received your message. Your details are still here; retrying could duplicate a request that reached the service.'
        : 'Could not connect to the contact service. We couldn’t confirm whether it received your message. Your details are still here; check your connection before retrying. Retrying could duplicate a request that reached the service.';
    } finally {
      resetChallenge();
      setPending(false);
    }
  });

  if (!config) {
    status.textContent = 'Sending messages is unavailable on this site. Please use the Contact Us page on burningsky.org.';
    return;
  }

  function securityLoadFailed() {
    status.textContent = 'The security check could not be loaded. Reload the page and try again.';
  }

  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.addEventListener('error', securityLoadFailed);
  script.addEventListener('load', () => {
    try {
      widgetId = window.turnstile.render(widget, {
        sitekey: config.sitekey,
        action: widget.dataset.action,
        size: widget.dataset.size,
      });
      if (!widgetId) return securityLoadFailed();
      submitButton.disabled = false;
    } catch {
      securityLoadFailed();
    }
  });
  document.head.append(script);
})();
