# HomeGame OpenChamber fork

This is a fork of https://github.com/openchamber/openchamber, based on revision
7528a3881b068587a957a60c363c827e1a4f393c (2.8.2). HomeGame changes live on
`codex/homegame-collaboration` in https://github.com/HomeGame-Studio/openchamber.

## Application

The channel list and teammate composer are inside OpenChamber's shared UI.
Teammates and agents use the same OpenCode conversation and event stream. Plain
team messages do not start an agent. Leading @claude, @gpt, @gemini, and exact
@provider/model mentions invoke Gateway models. The Agent & files tab retains
OpenChamber's composer, attachments, permissions, tools, terminal and diffs.

`packages/ui/src/lib/teamforge/DOCUMENTATION.md` describes the UI contracts.
`deployment/teamforge` contains the existing Teamforge Vercel control plane,
including Clerk membership, per-channel invitations, GitHub login, and Redis
storage. Its earlier chat remains accessible while the fork is verified. Earlier
portal notes are read-only; new conversations happen inside OpenChamber.
The earlier SQLite prototype in `packages/web/teamforge` is not deployed.

## Hosting and isolation

The portal runs on the existing Home Game Vercel Pro project. Each channel has
its own Vercel Sandbox, repository and persisted OpenCode history. This requires
no Docker installation or running server on a teammate's Mac. Browser access is
checked against current channel membership, including live connections.

Vercel builds this fork and packages `packages/web`. The runtime verifies its
SHA-256 before installing; it does not install the upstream published web UI.
Upgrades preserve repository files and conversation data and refuse while an
agent is active. The upstream application remains available to other runtimes;
HomeGame collaboration is enabled only behind the authenticated web gateway.

GitHub clone credentials are removed before the builder account can read the
repository. Model credentials are injected by the sandbox network policy; the
agent sees a placeholder. The gateway runs as root, with its credential protected
from the builder account. Do not export production environment files, copy host
CLI credentials into a workspace, or log SDK exceptions containing credentials.

## Verification

Use Bun 1.4.5 and Node 24.14 or newer. Build the SDK before server type checks.
Run `bun run check:changed`, the Teamforge control-plane tests under Node, and
focused UI tests under Bun. Full web builds run in Vercel because this Mac has
limited free storage. A successful build alone is not end-to-end proof: validate
channel access, shared chat, model invocation and attachments in the live runtime
before calling a rollout complete.
