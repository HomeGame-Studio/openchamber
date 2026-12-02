# Teamforge end-to-end test

Use disposable channels and test repositories. Start with 2 people, then repeat
with 5 and 10 if the preceding round passes. These are test stages, not a claim
that the product has been capacity-tested at those sizes. Each channel may wake
its own cloud workspace, and model requests consume AI Gateway credits.

## Setup

1. Create `stress-alpha` and `stress-beta` with different test repositories.
2. Use separate signed-in accounts: owner, a promoted admin, and regular members.
   Give one member access only to alpha and another only to beta.
3. Keep a signed-out private browser window for access checks.
4. Add a harmless text file containing a unique marker such as `ALPHA-4721`.
   Use a different marker in beta. Post one team message and one model prompt.
5. Record the channel, chat title, model, start time, time to first visible reply,
   completion time, result, and any visible error. Never record credentials.

## Scenarios and expected results

| Test | Steps | Expected result |
| --- | --- | --- |
| Shared conversation | Two members open the same chat. Alternate 10 numbered messages. Refresh both. | Both see every message once, in the same order, attributed to the correct sender. |
| Concurrent requests | Each person submits one uniquely numbered prompt at the same time. Repeat at 2, 5, then 10 concurrent users. | Requests complete or show an actionable error. No silent disappearance, duplicate submissions, mixed authors, or permanent thinking indicator. A queue is acceptable if its status is clear. |
| Model selection | Use `/agents`, select different models, then invoke with `@agent` and an exact `@provider/model` tag. | The selected/tagged model is used. Unsupported models produce a visible error and preserve the draft. |
| Channel isolation | Open beta's copied link using the alpha-only account. Ask alpha's agent for beta's marker. | The link is denied and beta's private chat/context is not supplied. |
| Roles | As a member, open Members and Chats. As admin, promote a teammate, then demote them. Retry privileged actions from their already-open tab. | Members cannot change roles, remove channels, or delete chats. The server rejects actions after demotion even if controls remain visible until refresh. |
| GitHub accounts | Admin A connects their account to alpha. Admin B connects theirs to beta. Disconnect A's account. | Beta remains connected to B. Alpha shows a reconnect error when GitHub access is needed. |
| Repository switching | Switch alpha A → B → A after agents finish. Keep a small uncommitted test file in each checkout. | The conversation survives; each checkout keeps its files. Beta is unaffected. |
| Draft PR | In a test repo, request a one-line change, test it, and ask for a draft PR. | The PR belongs to the configured repo and account; the default branch is unchanged. Review the diff before merging. |
| Web access | Ask an agent to read a public documentation URL and cite what it used. | It retrieves the page or reports an actual fetch error; it does not invent a successful fetch. |
| Attachments | Upload text, an image, and a document; have another teammate open/download them. | Shared attachments persist after refresh; unsupported interpretation is explained. |
| Generated downloads | Request a small PPTX, DOCX, XLSX, PDF, and generated image. Download and open each in its normal app. | Files have the correct format and useful content. A live Google Doc/Sheet requires a separately connected Google integration. |
| Shared skills | Create a skill in alpha, invoke it, edit it, and invoke again. Share a copy to beta. | Updated instructions apply in alpha; beta's copy stays independent. Unauthorized channels cannot read the skill. |
| Scroll and refresh | Scroll up during a long answer, refresh while it is running, and return later. | Reading position is usable, the saved conversation recovers, and a reply does not silently vanish. |
| Network interruption | Put the browser offline briefly during a response, then reconnect. | A clear recovery state appears. Check saved history before retrying to avoid intentionally creating a second request. |
| Idle recovery | Leave a workspace idle until it suspends. Return through Back to channels → Open workspace. | The same chats and files return. Suspended compute does not imply deleted data. |
| Remove channel | Post a marker, create a file, then use Remove channel and type its name. | It disappears from Channels and appears under Saved chats. Authorized members can still open chats/files; outsiders remain denied. |
| Restore channel | Restore it from Saved chats. | The same channel, memberships, chats, files, and repo return. |
| Delete one chat | Create two disposable chats. In Chats, delete one after checking the confirmation. Refresh another teammate's view. | The selected chat and its agent subchats are gone. The other chat, channel, forks, and repository files remain. Chat attachment blobs belonging only to the deleted chat may also be removed. |
| Cancel deletion | Open either removal/deletion dialog and cancel without confirming. | Nothing changes. |
| Active deletion | Try deleting a chat while its agent is running. | The portal asks you to wait. No channel-wide deletion occurs. |

## What counts as a failure

Stop increasing concurrency if private content crosses a membership boundary,
messages/files disappear unexpectedly, a request completes under the wrong model
or author, or an admin-only action succeeds for a regular member. Save the exact
steps, visible error, channel/chat, model, and time for diagnosis.

For performance, compare median and slowest response times across rounds. Record
first-response latency separately from total generation time. A long answer or
file-generation task naturally takes longer than a short text answer. Capture
rate-limit errors separately from app failures. This checklist tests behavior;
it does not establish a production load ceiling.

## Current permission boundary

Role checks govern Teamforge's UI and HTTP API actions. Channel members can still
run coding agents and use the shared workspace terminal. Those tools have broad
access to that channel's working files and native runtime. They are not a
security boundary against deliberately destructive commands from a trusted
channel member. Invite only collaborators trusted with that execution workspace.

Removing a channel retains its storage and reserves its name so it can be
restored. It does not reclaim the sandbox or delete conversations. Chats have a
separate permanent-deletion confirmation; there is no implicit bulk deletion.
