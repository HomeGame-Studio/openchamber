import { storageMode } from '../lib/store.mjs';

export default function handler(_req, res) {
  res.status(200).json({ ok: true, gateway: Boolean(process.env.AI_GATEWAY_API_KEY), auth: Boolean(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY), storage: storageMode() });
}
