export function mountPortalAuth(clerk, element) {
  const current = new URL(location.href);
  const invitation = Boolean(current.searchParams.get('__clerk_ticket'));
  const signIn = current.searchParams.get('__clerk_status') === 'sign_in';
  const destination = new URL(current);
  destination.searchParams.delete('__clerk_ticket');
  destination.searchParams.delete('__clerk_status');
  destination.hash = '';
  if (clerk.isSignedIn) {
    if (current.searchParams.has('__clerk_ticket') || current.searchParams.has('__clerk_status')) {
      history.replaceState(history.state, '', destination.href);
    }
    return false;
  }
  // Keep the invitation in the current URL until Clerk consumes it.
  element.textContent = '';
  const options = { routing: 'hash', forceRedirectUrl: destination.href };
  if (invitation && !signIn) clerk.mountSignUp(element, { ...options, signInForceRedirectUrl: destination.href });
  else clerk.mountSignIn(element, { ...options, signUpForceRedirectUrl: destination.href });
  return true;
}
