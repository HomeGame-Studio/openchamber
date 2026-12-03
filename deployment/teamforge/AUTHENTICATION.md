# Company-owned Clerk authentication

Teamforge uses the Home Game company Clerk application's Development instance.
Clerk controls admission and verifies email ownership; Teamforge stores workspace
roles and channel membership in PostgreSQL. A Clerk dashboard administrator is
not automatically a Teamforge administrator. Teamforge roles are managed in
Members by the owner or another workspace admin.

The Clerk application must use Invite-only access and email verification codes.
An approved, verified Clerk account can enter the welcome channel. Other channel
memberships remain explicit, email-bound grants. Public registration must not be
enabled when every authenticated account receives welcome access.

## Stable identities across Clerk instances

The application's internal member ID is independent of the current Clerk user
ID for migrated users. The migration copies the old user ID into `external_id`
and server-only `private_metadata.teamforgeUserId`, and writes the old instance
ID into `private_metadata.teamforgeSourceInstance`.

`TEAMFORGE_CLERK_LEGACY_INSTANCE_ID` enables only mappings with that exact source
instance and matching external/private IDs. User-editable metadata and matching
email addresses do not grant another member's identity. New users without a
migration mapping use their Clerk user ID normally.

Both new Clerk subjects and existing channel connector IDs resolve to the same
Teamforge member. Roles, memberships, message authors, repository bindings and
encrypted GitHub connection records retain their existing IDs. Runtime session
validation checks the current Clerk subject; an old instance's session cannot
authenticate the mapped member. Identity caches are scoped to the configured
Clerk publishable key so the cutover cannot reuse an earlier instance's result.
Deleted, banned, locked and unverified accounts remain blocked.

### Why preserve member IDs

GitHub credentials use the member ID as authenticated encryption context, and
native conversations contain historical author IDs. Mapping a new Clerk subject
to the existing member preserves both without rewriting chat databases or
decrypting and resealing every credential.

## Cutover and recovery

1. Create the replacement app in the company workspace; keep it Invite-only.
2. Copy verified accounts and their migration metadata. Keep banned or locked
   source accounts disabled. Password hashes and active sessions are not copied;
   existing teammates sign in again using their email code.
3. Validate real signed sessions, stable identity resolution, preserved roles
   and repository access against the new instance before promotion.
4. Configure `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`,
   `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` and `TEAMFORGE_CLERK_LEGACY_INSTANCE_ID`
   only on the Teamforge Vercel project. Secrets never enter source or sandboxes.
5. Deploy `HomeGame-Studio/openchamber` branch `multiplayer-ai`; verify onboarding,
   channel isolation, model replies and concurrent workspace opening.

Keep the old Clerk instance and previous deployment until the new flow is
verified. Vercel Standard Protection gates generated and retired deployment URLs
while leaving the production alias to Clerk. Restoring a previous deployment
therefore requires an explicit production rollback, not a public alternate URL.
A rollback must restore the matching Clerk key pair and migration setting with
the code revision. The user data and GitHub ciphertext need no reverse migration.
