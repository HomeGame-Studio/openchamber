# Teamforge collaboration

## Ownership

This module reads the HomeGame channel gateway's authenticated workspace context.
OpenCode owns shared conversation storage, inbox ordering, agent execution and
events. The collaboration UI uses the existing transcript and native agent
composer. The Vercel control plane owns identity, invitations and channel access.

## Invariants

- Browser collaboration exists only behind the HomeGame gateway. A stock server's
  404 disables it. Electron, VS Code and Capacitor retain their existing flows.
- Channel changes navigate to a separate runtime origin. A runtime switch clears
  channel state and rejects pending results from the previous runtime.
- Human messages are synthetic inbox records with `resume: false`. They appear
  immediately, remain in shared history, and become context on the next agent turn.
- The gateway stamps authors from verified membership. Browser author fields are
  never authoritative. Model and GitHub credentials remain outside agent access.
- Agent activity continues to come from OpenCode's execution events. Human chat
  cannot create a thinking indicator.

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
