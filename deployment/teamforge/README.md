
### Channel repositories

On `collaborate.html`, workspace owners and admins use **Repository** beside **Members** to connect or change a channel’s GitHub repository and context. **Connect GitHub / manage account** is also available in the sidebar. The same repository may be connected to multiple channels; each channel has an independent checkout and membership list. Private repositories use the configuring admin’s own GitHub authorization. Saving a channel replaces its connection owner with the signed-in admin; other channels retain their bindings.

Switching preserves the channel’s native conversation and pending attachments. Each repository keeps a separate checkout, including uncommitted files; switching back reuses and validates it. Previously downloaded repository content remains available to that channel’s members. Switching is not an access-revocation mechanism. Active work prevents switching. A durable operation marker blocks new workspace work and publishing until the move and the channel/runtime transaction complete; interrupted switches resume from Repository settings or Open workspace. Executable OpenCode configuration requires explicit admin trust approval for its current fingerprint.

GitHub publishing includes the checkout’s actual origin repository. The portal compares it with the channel binding under the same channel lock before contacting GitHub, preventing retained checkout A from publishing into newly selected repository B.

# Shared agent skills

On the channel page, **Skills** opens the channel library. Any current member
can create, edit, delete, or download a skill as `SKILL.md`. **Share copy** copies
the saved revision to another channel the member can access; an existing name
is never overwritten. Use `@agent $team-review-pr your task` in the workspace,
or type `$` to select a skill. The composer links back to the library.

Definitions are Markdown instructions, not a new tool or permission grant.
They can describe workflows using the agent’s existing coding, web, GitHub,
and file tools. This library does not upload executable skill bundles.

`tf_skills` in PostgreSQL is authoritative. Apply `collaboration-schema.sql`
before deploying this feature; Redis-only installations return a clear 503.
Membership is rechecked under the channel row lock for every read and write.
Edits and deletes use revisions; sharing locks both channels in ID order.

The authenticated channel gateway fetches only that channel’s skills before
native discovery or prompt submission, serializes refreshes, and materializes
them beneath root-owned `/opt/teamforge/shared-skills`. The builder can read
but cannot edit these copies. Native `skills.paths` discovers them across repo
switches. A failed refresh preserves disk state and refuses the affected
request rather than silently using an incomplete list. Forwarding waits for the
selected native directory’s catalog to match saved skill bodies and deletions,
with a four-second refresh deadline. A new sandbox rebuilds
the files from PostgreSQL. Stock desktop, VS Code, and Capacitor flows are
unchanged; this feature is for the authenticated HomeGame web workspace,
including its mobile layout.


# Workspace permissions

**Members** shows each teammate’s workspace role. Owners and admins can promote
or demote other members and remove their access to the selected channel. The
owner cannot be demoted or removed; users cannot change their own role.
Invitations initially grant Member access to one channel. Admin is a workspace
role, but it does not expose other private channels. Admins may create channels
(the creator automatically joins), invite members, and configure repositories
only in channels they can access. Owners retain access to every channel.

Roles are stored in `tf_members.role`. Apply the additive SQL schema before
releasing this version. Server authorization reads current roles and serializes
role changes with privileged database writes. Client flags do not grant rights.
GitHub credentials remain encrypted per user; cloning and publishing check the
bound connector’s current admin role and channel membership. Removing or demoting
a connector disables future privileged use of their connection; another admin
can save the repository with their own account. Existing checked-out files are
still shared with channel members. Any user can disconnect their own GitHub
credential, including after demotion. Only admins can start a new connection.

For an interrupted repository switch whose initiator lost access, a current
admin can submit the same destination and context in Repository settings to
finish it using their own freshly validated connection. Normal automatic recovery
never grants the previous initiator an owner bypass.

# Removing channels and deleting chats

Admins use **Remove channel** and type its name to remove it from Channels.
**Saved chats** retains its chats, files, skills, memberships and runtime. Admins
can restore the channel there. Removal is reversible and keeps its name reserved.
It never deletes the cloud workspace or cascades PostgreSQL child records.

**Chats** lists active and archived native conversations. Any current member can
open one; only admins can delete one. The separate confirmation covers that chat
and its agent subchats for everyone. Independent forks and repository files stay.
Apply `collaboration-schema.sql` for the additive `removed_at` column before
deployment. Upgrade existing gateways before enforcing protocol 2 in production;
stale gateways are rejected until reopened from the portal. Native deletion in
the workspace also checks the current role. These UI/API controls do not isolate
coding agents or terminals from their own channel's native runtime/files.

The [end-to-end test guide](STRESS-TEST.md) includes concurrent use, permissions,
GitHub, files, skills, idle recovery, removal, restoration and chat deletion.

Workspace cookies are bound to the Clerk session that opened them. Account and originating sign-in checks are shared across gateways for at most
10 seconds to stay within identity-provider rate limits. Current channel
membership and admin roles are checked on every request.
Banned, locked, deleted, signed-out or revoked accounts lose access; existing
streams recheck authorization periodically, so revocation reaches an existing
stream within the next authorization interval after that short cache expires. Workspaces opened before session
binding was added must reopen once from Back to channels. Chats and files remain.


# Welcome and private channel access

Approved accounts enter the welcome channel. Private channels appear after an
admin adds the teammate's verified primary email and they accept the pending
invitation from welcome using **Send email code**. Invitations expire after
24 hours; verification challenges expire after 5 minutes. No new invitation
links are generated. Existing private memberships remain unchanged.

Apply `lib/collaboration-schema.sql` before the portal release. It adds a unique,
immutable welcome marker and the grant/challenge tables. An existing private
channel named `welcome` stays private; onboarding receives a separate marked
channel. Welcome cannot be removed, bound to a repository or revoked from a member.
The Clerk application must use restricted invite-only access and email-code sign-in.

The original application and its chat, message, access, repository, run and
attachment APIs are retired with HTTP 410. Their stored data is preserved.
The root opens collaboration, and public config contains only the Clerk
publishable key. Shared GitHub, collaboration, config and health routes remain.
