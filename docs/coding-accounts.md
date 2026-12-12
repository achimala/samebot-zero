# Personal Claude coding accounts

Ask Samebot to connect Claude in the server, click **Coding account**, or use `/coding`. Only the person clicking gets the setup link. Sign into Discord with the same account, then enter a dedicated Claude Console developer API key on the HTTPS page. Keep the key out of chat. Return to the same page to replace it, update limits or disconnect.

Ask for a specific public code change in a channel that supports threads. Review the task and the maximum requested spend, then click **Run with my Claude credits**. Anyone in the channel can see the proposal and per-run budget. Only the requester can authorize the run. Samebot starts a thread, posts before and after MP4s, and opens a public GitHub PR. Describe revisions in that thread and confirm each new spend. The owner controls merges and reverts. Owner jobs use the existing OpenAI project unless the owner links Claude. Owner interventions on someone else's PR use the owner's existing OpenAI route. Ordinary chat and research are unchanged.

## Deployment

Deploy the same revision in two processes. The accounts service serves HTTPS behind a trusted proxy and never opens a Discord gateway connection. The worker continues to use the existing startup command. Both use the same Postgres schema. Both run the idempotent schema setup at startup. Start them sequentially on first installation.

1. Create a Node web service from this repository. Build with `pnpm install --frozen-lockfile && pnpm build`, start with `node dist/index.js` and use `/health` for liveness. Set `SAMEBOT_ACCOUNTS_WEB=1` on this service only. The host supplies `PORT`.
2. In the existing Discord application, register the exact OAuth2 redirect URI `https://YOUR-HOST/callback`. Configure `DISCORD_CLIENT_SECRET` on the web service only. The page uses the [authorization code flow](https://docs.discord.com/developers/topics/oauth2) with only the identify scope.
3. Configure both processes with the same `DISCORD_APP_ID`, `SUPABASE_DB_CONNECTION_URI`, `CODING_ORIGIN` (the HTTPS origin without a trailing slash) and `CODING_ENCRYPTION_KEY` (32 random bytes encoded as standard Base64, generated once with `openssl rand -base64 32`). Use a secret manager. Keep a secure backup of the encryption key. Changing it requires re-encryption or relinking.
4. Keep the bot token, GitHub, OpenAI, Render and storage credentials off the web service. Disable request body logging and redact query strings, cookies and headers at the proxy. Keep the samebot schema private. Use a dedicated Claude workspace and a provider spending limit. Neither process needs a global Anthropic key.
5. Test a mismatched Discord login, then connect the correct account. Confirm a small job, check the session in Claude Console, inspect both videos and the GitHub diff, then disconnect. Revoke test credentials in Console.

## Billing and security

Claude subscription sign-in tokens are unsupported. Use a key from the Console organization that received any [monthly API credits](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans). Console balances are shared and other usage may draw from them. Samebot cannot tell how many promotional credits remain. Purchased credits and auto-reload may apply.

Defaults are $5 per session and $90 per UTC calendar month. The worker locks the account row and reserves the full cap when a proposal is approved. The session carries a [Claude budget](https://platform.claude.com/docs/en/managed-agents/sessions). A final request may overshoot. Samebot replaces the reservation with the reported list cost when known. A failed or interrupted run with uncertain cost keeps its reservation through month end. Limit changes apply to future approvals. A replacement key invalidates pending approvals. Disconnecting removes the encrypted key but keeps accounting history. Jobs already sent to Anthropic can finish and incur charges. Removal or replacement can prevent further polling and artifact pickup. Never retry a paid start blindly.

Invitation, OAuth state and form tokens are single-use. Browser cookies bind both callbacks to the initiating browser. The worker verifies the Discord actor again for approval and revision. Keys use AES-256-GCM with a random nonce and the provider and Discord ID as authenticated data. Both processes are trusted with decryption. Logs, GitHub credentials, database credentials and chat history are excluded from the Claude sandbox. The approved task and a public source snapshot are sent to the linked organization. Review the task for private details before confirming. The agent has package installation access. Review generated changes as untrusted code before merging.

Provider identity and credential version are stored per run. Claude uses its own API client, session and output adapter. A future OAuth provider needs its own consent flow, refresh lifecycle and execution adapter. Keep the same authorization, reservation and publication checks.

## Verification

`cargo build --locked && pnpm exec vitest run src/fakecord/accounts.test.ts` runs real Rust HTTP handlers against temporary Postgres and simulated Discord, Claude and GitHub endpoints. Tests use synthetic keys. The optional paid smoke test uses an existing `ANTHROPIC_API_KEY`, a fixed public source revision and a $5 session budget. Run `cargo test --locked live_claude_artifacts -- --ignored --nocapture` in a checkout with the baseline commit. Inspect the files in `fakecord-out/claude-probe/`. This test never publishes the sample patch.
