# Teamforge collaboration

## Ownership

This module reads the HomeGame channel gateway's authenticated workspace context.
OpenCode owns shared conversation storage, inbox ordering, agent execution and
events. The collaboration UI uses the existing transcript and native agent
composer for both human chat and agent prompts, including its attachment intake,
model selection, drafts and recovery. The Vercel control plane owns identity, invitations and channel access.

## Invariants

- Browser collaboration exists only behind the HomeGame gateway. A stock server's
  404 disables it. Electron, VS Code and Capacitor retain their existing flows.
- Channel changes navigate to a separate runtime origin. A runtime switch clears
  channel state and rejects pending results from the previous runtime.
- The main titlebar keeps a labeled return link to the authenticated portal,
  independent of sidebar visibility. It opens the channel landing page without
  auto-launch parameters and exits any containing frame in the same tab.
- Human messages use the native prompt inbox with `resume: false` and
  `metadata.teamforgeHuman`. Older synthetic human records remain readable. They appear
  immediately, remain in shared history, and become context on the next agent turn.
- The gateway stamps authors from verified membership. Browser author fields are
  never authoritative. Model and GitHub credentials remain outside agent access.
- Agent activity continues to come from OpenCode's execution events. Human chat
  cannot create a thinking indicator.
- The composer’s Skills link opens the selected channel’s library in the portal.
  Shared `team-*` skills use OpenCode’s existing `$` picker and skill loader.
  The portal stores definitions in PostgreSQL; sandbox copies are read-only to
  agents and refresh before skill discovery and prompt submission.

### Why sharing creates a copy

Channel membership is the visibility boundary. Sharing requires access to both
channels and copies a specific revision; later private edits do not propagate
to another channel. Edits and deletion require the revision the editor loaded,
so a teammate’s changes cannot be silently overwritten.

## Decisions

### Why channel startup belongs to the main layout

Channel discovery and selection run outside the session sidebar's error boundary.
A session-list rendering failure must not unmount channel initialization or the
channel controls. Opening a workspace reveals the sidebar and selects its shared
conversation; members can collapse the sidebar again afterwards.

### Why human chat uses the existing inbox

OpenCode already persists and broadcasts non-generating context records. Using
them keeps teammates and agents in one conversation without a second message
database or polling transcript that can diverge from the agent's context.

### One composer, selected model on send

Plain text and attachments use native agent execution with the composer's selected
model. `/agents` and `@agents` still open the model picker. Existing human-only
history remains readable, but the composer no longer creates human-only posts.
Leading `@agent` uses the selection. Model tags resolve from the live provider
catalog: qualified provider/model first, exact ID or name next, then a family
prefix such as `@glm`. Within that match set the selected model wins; otherwise
there must be exactly one match. Unknown or ambiguous model aliases show an error
before consuming the draft. No alias pins a provider or model version.

Direct and queued submissions capture the resolved model, remove its tag before
file-mention intake and delivery, and clear effort when the tag changes models.
Queued editable content retains the original alias while delivery text is stripped.
Direct prompts mark `metadata.teamforgeModelResolved`; queued requests carry
`sendConfig`. The gateway preserves both choices and does not resolve remaining
tags again.
Native agent mentions and shell commands keep their existing behavior. Model
resolution is disabled without matching Teamforge runtime context.

### Why removing a channel preserves its workspace

Channel removal marks the PostgreSQL channel record as removed and hides it from
the active navigation. Saved chats keeps the same membership boundary, runtime,
repository files, and skills. Restoring reverses that marker. Names stay reserved.
Native chat deletion is a separate admin-authorized operation and confirmation;
it deletes the selected chat and its agent subchats, not the channel or forks.
The portal deletes leaves before parents so failures leave a retryable parent.
Opening a saved chat carries its ID through the launch URL; the gateway checks
that it exists in the authorized runtime and returns its actual directory.
The default chat cache is revalidated after deletion.

Gateway protocol 2 enforces current admin roles for native chat-delete routes.
Older gateways must be upgraded or reopened before authorization succeeds.
These changes apply to HomeGame web and its mobile web layout. Stock desktop,
VS Code, and Capacitor behavior stays unchanged.
