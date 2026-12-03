# Teamforge collaboration storage

## Ownership

The Vercel portal owns Clerk authentication, channel membership, invitations,
channel metadata and cloud-workspace routing. Neon Postgres stores these durable
records in relational tables. OpenCode owns its conversation and execution
history in each channel's shared cloud sandbox SQLite database. All channel
members connect to that same server; SQLite is not stored on their laptops.

Redis retains short-lived workspace sessions, one-use launch tickets and startup
locks. The older Teamforge chat application's history and encrypted GitHub
connections still use their existing Redis namespaces; this migration does not
rewrite or delete those records. The new native composer stores team and agent
messages together in OpenCode, not in the portal's compatibility message table.

## Invariants

- Postgres credentials exist only in server environment variables. Queries are
  parameterized and database connections verify TLS certificates. No database
  endpoint or credential is returned to browsers or installed in agent sandboxes.
- Access is enforced by the portal on every workspace authorization request.
  Owners can manage all channels; other users need an explicit membership. A
  verified email alone does not grant access. Invitation email, expiration and
  single use are checked in one transaction with membership creation.
- Runtime credentials remain encrypted with the existing connection secret.
  Migration preserves ciphertext, channel IDs, sandbox names and session tokens.
- A channel lock serializes membership revocation and message mutation. A
  repeated message request returns the original result for 24 hours; a changed
  body with the same identifier is rejected. Compatibility message retention
  remains 500 per channel, with 200 returned per read.
- Redis's `teamforge:v2:storage-mode` is the cutover authority. Before cutover,
  complete API requests register expiring leases atomically with admission. A
  previously admitted launch retains its original store until it finishes.
  Migration freezes admission, drains leases and launches, copies records in a SQL transaction,
  checks counts, then changes authority. There is no fallback to stale Redis if
  Postgres fails after cutover.
- A failed initial import rolls back and reopens Redis. A retry that inherits an
  existing fence keeps it on failure, since an earlier worker may still commit.
  A committed import with an
  interrupted cutover stays fenced, including an uncertain COMMIT result. A SQL
  advisory lock makes retry wait for that transaction's definitive outcome;
  rerunning completes cutover from the journal without reimporting. After Postgres has accepted writes, restoring
  Redis requires a reverse migration, not changing the mode flag.
- Original Redis records are retained, and the import transaction stores a
  recovery snapshot in `tf_migrations`. Neither is logged or exported to disk.
  This snapshot covers portal metadata, not OpenCode conversations or files.

## Deployment and migration

The Home Game Vercel project `teamforge` deploys
`HomeGame-Studio/openchamber`, branch `multiplayer-ai`. The connected Neon
resource is `teamforge-collaboration`. `DATABASE_URL` is server-only and is
currently connected only to production; previews must use an isolated database.

Deploy the migration-aware API first. With `DATABASE_URL`, `KV_REST_API_URL`
and `KV_REST_API_TOKEN` supplied securely in the environment, run:

```sh
node deployment/teamforge/scripts/migrate-collaboration.mjs
```

The script requires the production health endpoint to advertise migration
support and outputs only record counts. A successful `/api/health` response
reports `storage: "postgres"` and verifies the channel table is reachable.

Focused live tests use `TEAMFORGE_TEST_DATABASE_URL`, create isolated schemas
and Redis namespaces, and delete only those test resources afterward:

```sh
node --test deployment/teamforge/test/postgres-collaboration.test.mjs
node --test deployment/teamforge/test/collaboration-migration.test.mjs
```

### Why Postgres for portal metadata

Channels, memberships and invitations need relational constraints and atomic
updates as collaboration grows. Redis remains useful for short-lived runtime
coordination. Keeping OpenCode's supported SQLite storage avoids rewriting the
agent engine as part of a portal migration.

### Why admission fencing instead of copying a live Redis database

An unfenced copy can lose a message or resurrect revoked access. The admission
fence gives the import a stable source and preserves a safe retry path. Existing
channel IDs and encrypted runtime records allow open workspaces to keep using
the same portal after cutover.

## Affected surfaces

- Web and hosted mobile: same portal and workspace APIs, backed by Postgres.
- Electron, VS Code and Capacitor: no local storage changes; an authenticated
  client connected to a Teamforge workspace uses its existing server APIs.
- Agent sandbox: existing SQLite history, shared files and model routing stay
  intact. This migration grants no additional database or channel access.

## Agent web access and GitHub publishing

Vercel's subnet API accepts IPv4 CIDRs. The runtime disables IPv6 before
opening public HTTPS access so unsupported IPv6 rules cannot leave private
ranges reachable. IPv6-only websites are unavailable in these workspaces.

HomeGame has enabled public HTTPS browsing in channel workspaces. OpenCode's
existing `webfetch` and `websearch` tools use that connection. The Vercel firewall
still denies private, loopback, link-local, metadata and multicast destination
ranges. Model headers are injected only for AI Gateway; keys never enter the
agent environment. This is public web access, not automatic access to private
SaaS accounts. OpenCode tool policies remain authoritative for agent execution.

`teamforge-github publish` publishes committed work to a `teamforge/<slug>` branch
and creates or updates a draft PR. `push` publishes only the branch. The agent
receives the tool instructions in channel context and uses it after a user asks
to publish. Uncommitted files, symlinks, submodules, credential paths, detected
secret contents and changes over 100 files or 1 MiB are refused.

The CLI runs as builder and holds no credential. It sends a bounded request to a
root-owned broker on cloud loopback port 1023, which is not exposed as a Sandbox
port. The broker authenticates to the portal with the existing runtime credential.
The portal derives the repository and GitHub account from the channel record,
checks that its owner remains authorized, and serializes publication with the
channel lock. Invited channel members can ask the shared agent to publish in
that repository using its owner's GitHub connection. No client-supplied repository,
API URL or account changes that grant.

GitHub tokens remain encrypted in server storage and are used only by the portal.
All GitHub calls stay under the bound repository's REST API prefix, without
redirects. Publication refuses the default branch, protected branches, stale
updates to existing branches, force updates, merges and deletions of branches.
New branches may start from a verified ancestor of the default branch. Existing draft
PRs are reused. A partial success returns the published branch and commit so the
CLI can save its anchor and retry the PR without losing the successful push.

This is a Teamforge channel deployment feature. Stock OpenChamber, desktop,
VS Code, mobile installations and their enterprise policy are unchanged. A
client connected to this channel uses these same cloud tools. User-authorized
GitHub publication is a connected-service action; it is not a provider login
or a new public listener.

## Gateway maintenance and disconnected requests

The gateway permits framing by the channel's own origin and the portal. It
replaces only upstream `frame-ancestors` directives, preserving all other CSP
policies, including the opaque-origin sandbox on generated HTML previews.
Preview requests still require channel authorization; embedding never grants
access to another channel or removes the native preview grant boundary.

The channel gateway owns admission and draining of proxied HTTP writes. Root
maintenance pauses new writes and returns 409 while admitted writes remain.
The runtime also checks OpenChamber's active sessions before replacing its
installation. Read connections do not keep the write drain busy.

A client disconnected during authorization or prompt preparation cannot start
a later prompt. A WebSocket closed during authorization cannot start an upstream
handshake or acquire connection tracking and authorization timers afterward.
An in-progress model change stays counted until that operation
settles. Once a complete write has been forwarded, disconnecting its client
leaves the upstream request running and drains its response; maintenance keeps
returning 409 until upstream completion or failure. Upstream response truncation
closes the client response and releases the request exactly once. Incomplete
uploads are canceled when the client disconnects.

There is no timer that clears active writes. An upstream write that remains
pending continues to block maintenance. This recovery changes only gateway
connection tracking; it does not restart OpenCode, reset its history, or rotate
the runtime credential. Real HTTP tests exercise authorization and model-change
disconnects, disconnects before and during upstream responses, truncated
responses, and maintenance admission while a write is pending.

## Downloadable artifacts and AI images

Channel startup provisions a versioned, root-owned Python environment under
`/opt/teamforge/artifact-tools`, exposed as `/opt/teamforge/artifact-tools/teamforge-python`. The installer
uses pinned wheel hashes from `lib/artifact-tools.lock`, accepts no repository
requirements or installation scripts, and verifies imports as builder before
atomically activating a release. Existing releases survive failed installations.
Agents execute generation code as builder; project Python and dependency files
are unchanged. The lockfile must be included in the collaboration function bundle.

The toolkit supplies python-pptx (PPTX), python-docx (DOCX), openpyxl (XLSX),
ReportLab (PDF), and Pillow (raster images). Python also supplies CSV, JSON,
text, HTML, SVG/XML and ZIP writing. The agent saves requested artifacts under
`/vercel/sandbox/outputs`, validates them and returns absolute Markdown file links.
Native file views offer Download through the existing channel-authenticated raw
file route. A format extension alone is never evidence of successful generation.
Live Google Sheets or Docs creation requires a separate authorized Google
integration; the current output is an importable XLSX/CSV or DOCX file.

After the native server is ready, startup enables OpenChamber's existing
`openchamber_image` tool and selects the catalog-verified Gateway image model
`vercel/bfl/flux-2-klein-4b` when none is selected. This uses the existing Gateway
credential injection; no image API key is written into the workspace. A successful
first configuration is recorded on the runtime. Later opens preserve an explicitly
disabled image tool and any model selection. Only the two image settings are
updated through OpenChamber's settings API. Native image results render in chat
and use its existing generated-image download handling; Pillow supports requested
format conversions after generation completes.
