# OpenChamber collaboration on Vercel

The new workspace is available at `/collaborate.html`. The original Teamforge at `/` and its history remain intact.

## Using it

1. Sign in with your existing Teamforge account. The owner can create a channel with an optional GitHub repository and instructions.
2. Click **Open workspace**. The first launch installs OpenChamber; subsequent launches reuse the channel's cloud workspace.
3. Use the OpenChamber composer for agent tasks, attachments, model selection, and reviewing code changes. Start a prompt with `@claude`, `@gpt`, `@gemini`, or `@provider/model` to select a Gateway model.
4. Use **Team chat** for messages between people. Everyone invited to the channel shares its files and agent sessions.
5. Invite teammates by email using **Invite**. Invitations expire after 24 hours and work once, for the specified verified email. **Members** lets the owner revoke access.

Private repositories reuse the owner's encrypted GitHub connection from the original Teamforge. If it is missing, the channel dialog links to the existing GitHub connection flow. Organization OAuth/SSO restrictions still apply. Repository and initial instructions are chosen when creating the channel.

## Deployment and isolation

- Existing Home Game Vercel project: `teamforge`, scope `home-game-314f6bcc`.
- Existing Clerk identity, Redis REST storage, and AI Gateway key; no Railway or local Docker required.
- OpenChamber `@openchamber/web@2.8.2` runs in a separate Vercel Sandbox per channel. Its bundled OpenCode executes as `builder`, without sudo.
- Only port 1024 is exposed. The gateway runs as root and raises the unprivileged port threshold to 1025. OpenChamber listens privately on loopback port 3000.
- Launch uses a single-use, 60-second ticket. The gateway checks channel membership on every request and rechecks long-lived streams every 15 seconds. Opaque session cookies are HttpOnly, Secure, and partitioned by the portal origin; they expire after eight hours.
- The root-owned gateway configuration has only its channel callback credential. Clerk, Redis, Vercel, GitHub, and model credentials are not placed in the agent environment. Vercel's network policy injects the model credential only on requests to `ai-gateway.vercel.sh`.
- Agent egress is restricted to AI Gateway, npm, models.dev, models.opencode.ai, and the Teamforge portal. Arbitrary web browsing, external integrations, and GitHub push/pull inside the workspace are not enabled by this initial policy.
- Private clones are moved into the channel workspace without overwriting existing files. Clone credential helpers and authentication headers are removed from the local Git configuration, and origin is reset to a credential-free URL before the agent starts.
- The owner can access every channel. Invitations grant a teammate access only to their specified channel. All channel members can edit its repository and use its tools; this is a trusted collaboration boundary, not isolation between members of the same channel.
- Separate channels have separate microVM filesystems. Native OpenChamber sessions and queues are shared within a channel. Separate sessions can edit the same files; use native worktrees when doing parallel changes.

## Persistence and operations

Human chat and permissions use the `teamforge:v2:` Redis namespace. Agent conversations, repositories, and uploaded files stay in the channel's persistent sandbox snapshot. The sandbox initially runs for one hour; reopening resumes it and extends its running time. Snapshots have no automatic expiration configured, so storage continues to incur costs until explicitly retired. No local Docker images or repository clones are required on teammates' machines.

If a launch fails, reopening retries setup against the existing workspace. Gateway changes restart the gateway when its code or configuration hash changes. Existing active connections then reconnect. Do not delete a sandbox to recover setup: it contains channel data.

Runtime requests and sessions are not a replacement for application backups. Channel deletion, scheduled backups, edit-in-place repository/context management, and migration of legacy conversations are not included in this first release.

## Verification

- `node --test test/*.test.mjs`: application regressions, real HTTP gateway authorization/header isolation, model mention routing, and private draft isolation.
- `node --test checks/collaboration-store.live.mjs`: run explicitly with a disposable local Redis. Verifies concurrent message deduplication, private-channel denial, email-bound single-use invitations, launch tickets, and revocation. It does not connect to production Redis.
- Cloud scratch verification: OpenChamber health ready; real Sonnet Gateway task creates and executes a file; native terminal creation; file upload; protected root configuration present and unreadable by builder; builder denied sudo.

Live owner verification also passed: signed-in launch rendered the embedded OpenChamber UI; team chat persisted across browser windows; the private design-system repository connected and cloned; Claude read its README and agent instructions and returned an overview without modifying repository files. Reopening reuses the existing agent server. The invitation/signup journey with a second real Clerk user has not been exercised; membership and revocation were verified against disposable Redis with separate identities.

Rollback: retain `/` as the original application, or promote the prior Vercel deployment. This feature uses separate storage keys, so a rollback does not rewrite legacy messages. Stop only the new channel sandboxes if rolling back; preserve their snapshots.

OpenChamber is an MIT-licensed upstream dependency: https://github.com/openchamber/openchamber. Its distribution and license remain intact; this repository supplies the collaboration portal and authentication gateway.
