
### Channel repositories

On `collaborate.html`, the workspace owner uses **Repository** beside **Members** to connect or change a channel’s GitHub repository and context. **Connect GitHub / manage account** is also available in the sidebar. The same repository may be connected to multiple channels; each channel has an independent checkout and membership list. Private repositories use the owner’s existing GitHub authorization flow.

Switching preserves the channel’s native conversation and pending attachments. Each repository keeps a separate checkout, including uncommitted files; switching back reuses and validates it. Previously downloaded repository content remains available to that channel’s members. Switching is not an access-revocation mechanism. Active work prevents switching. A durable operation marker blocks new workspace work and publishing until the move and the channel/runtime transaction complete; interrupted switches resume from Repository settings or Open workspace. Executable OpenCode configuration requires explicit owner trust approval for its current fingerprint.

GitHub publishing includes the checkout’s actual origin repository. The portal compares it with the channel binding under the same channel lock before contacting GitHub, preventing retained checkout A from publishing into newly selected repository B.
