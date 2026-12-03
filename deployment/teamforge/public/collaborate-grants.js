const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function pendingChannelGrants({ container, grants, clerk, api, onAccepted }) {
  container.innerHTML = grants.length ? grants.map(grant => `<article class="pending-grant" data-grant="${escape(grant.id)}"><h3 dir="auto">#${escape(grant.channel.name)}</h3><p>An admin invited you to this private channel. Confirm your email to join.</p><button type="button" data-send>Send email code</button><form hidden><label>Email code<input name="code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required></label><button class="primary">Verify code and join channel</button></form><p role="status"></p></article>`).join('') : '<p>No pending channel invitations. Ask an admin to add your email to a private channel.</p>';
  for (const row of container.querySelectorAll('[data-grant]')) {
    const grant = grants.find(value => value.id === row.dataset.grant);
    const send = row.querySelector('[data-send]');
    const form = row.querySelector('form');
    const status = row.querySelector('[role="status"]');
    let challenge;
    let sessionId;
    let verified = false;
    const session = () => {
      if (!row.isConnected || !clerk.session || clerk.session.id !== sessionId) throw new Error('Your sign-in changed. Reload your channel invitations.');
      return clerk.session;
    };
    send.onclick = async () => {
      send.disabled = true; form.hidden = true; challenge = undefined; verified = false;
      status.textContent = 'Sending email code…';
      try {
        sessionId = clerk.session?.id;
        const active = session();
        const primary = clerk.user?.primaryEmailAddress;
        if (!primary || primary.verification?.status !== 'verified') throw new Error('Verify your primary email in your account before joining.');
        const pending = await api('begin-grant', { grant: grant.id });
        session();
        await active.startVerification({ level: 'first_factor' });
        session();
        await active.prepareFirstFactorVerification({ strategy: 'email_code', emailAddressId: primary.id });
        session();
        challenge = pending.challenge;
        form.reset(); form.hidden = false; form.querySelector('button').textContent = 'Verify code and join channel';
        status.textContent = `Enter the code sent to ${primary.emailAddress}. It expires in 5 minutes.`;
        form.elements.code.focus();
      } catch (error) { status.textContent = error.message || 'Could not send the email code. Try again.'; }
      finally { send.disabled = false; }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector('button'); button.disabled = true; send.disabled = true;
      status.textContent = 'Checking your code…';
      try {
        const active = session();
        if (!challenge) throw new Error('Send an email code before accepting this invitation.');
        if (!verified) {
          const result = await active.attemptFirstFactorVerification({ strategy: 'email_code', code: form.elements.code.value.trim() });
          if (result.status !== 'complete') throw new Error('Email verification is incomplete. Send a new code and try again.');
          verified = true;
        }
        session();
        // Force a newly signed token so the API sees the updated factor verification age.
        await active.getToken({ skipCache: true });
        session();
        const result = await api('accept-grant', { grant: grant.id, challenge });
        session();
        if (row.isConnected) await onAccepted(result.channel, grant.id);
      } catch (error) {
        status.textContent = error.message || 'Could not join the channel. Try again.';
        if (verified) button.textContent = 'Retry joining channel';
      } finally { button.disabled = false; send.disabled = false; }
    };
  }
}
