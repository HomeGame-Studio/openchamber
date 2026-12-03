import { verifyToken } from '@clerk/backend';

function bearerToken(req) {
  const authorization = req.headers?.authorization || '';
  if (authorization.startsWith('Bearer ')) return authorization.slice(7);
  const cookie = req.headers?.cookie || '';
  return cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('__session='))?.slice('__session='.length) || null;
}

export async function requireAuth(req) {
  const secretKey = process.env.CLERK_SECRET_KEY;
  const hasClerkConfig = Boolean(process.env.CLERK_PUBLISHABLE_KEY || secretKey);
  if (!hasClerkConfig) {
    if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
      return { ok: false, status: 503, error: 'Authentication is not configured for this deployment.' };
    }
    return { ok: true, preview: true, userId: 'local-user' };
  }
  if (!secretKey) return { ok: false, status: 503, error: 'Clerk is configured but CLERK_SECRET_KEY is missing.' };
  const token = bearerToken(req);
  if (!token) return { ok: false, status: 401, error: 'Sign in is required.' };
  try {
    const parties = (process.env.CLERK_AUTHORIZED_PARTIES || '').split(',').map((value) => value.trim()).filter(Boolean);
    const options = { secretKey };
    if (parties.length) options.authorizedParties = parties;
    const claims = await verifyToken(token, options);
    return { ok: true, userId: claims.sub, sessionId: claims.sid, factorVerificationAge: claims.fva };
  } catch {
    return { ok: false, status: 401, error: 'Your session is no longer valid. Please sign in again.' };
  }
}
