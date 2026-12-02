import { channelConfig } from '../lib/channel-access.mjs';
import { storageMode } from '../lib/store.mjs';

export default function handler(_req, res) {
  res.status(200).json({
    clerkPublishableKey: process.env.CLERK_PUBLISHABLE_KEY || '',
    channels: channelConfig(),
    storage: storageMode(),
    models: ['anthropic/claude-sonnet-4.6', 'openai/gpt-5.4', 'google/gemini-2.5-pro', 'meta/llama-4-maverick'],
  });
}
