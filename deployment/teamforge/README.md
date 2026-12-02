
### Channel repositories

On `collaborate.html`, the workspace owner uses **Repository** beside **Members** to connect or change a channel’s GitHub repository and context. **Connect GitHub / manage account** is also available in the sidebar. The same repository may be connected to multiple channels; each channel has an independent checkout and membership list. Private repositories use the owner’s existing GitHub authorization flow.

Switching preserves the channel’s native conversation and pending attachments. Each repository keeps a separate checkout, including uncommitted files; switching back reuses and validates it. Previously downloaded repository content remains available to that channel’s members. Switching is not an access-revocation mechanism. Active work prevents switching. A durable operation marker blocks new workspace work and publishing until the move and the channel/runtime transaction complete; interrupted switches resume from Repository settings or Open workspace. Executable OpenCode configuration requires explicit owner trust approval for its current fingerprint.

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
