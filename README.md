# Provider-agnostic AI gateway

A small Node.js gateway that exposes Anthropic-compatible `POST /v1/messages` and OpenAI-compatible `POST /v1/chat/completions` endpoints while keeping a provider-neutral session history. A session can switch models without resetting its messages, tool calls, or tool results.

## Run

Requires Node.js 22.6 or newer. The only runtime dependency is `codex-as-api`, which runs the optional ChatGPT provider inside the gateway.

```bash
npm start
```

Send `X-Session-Id: <uuid>` on requests to preserve conversation history. When omitted, the gateway creates a UUID and returns it in the `X-Session-Id` response header. Sessions do not control routing.

The client's `User-Agent`, `x-claude-code-agent-id`, `x-claude-code-parent-agent-id`, and `x-claude-code-request-class` headers are forwarded upstream so Meridian-backed providers can pick the right client adapter and resume the client's session instead of replaying a fresh one on every tool round. Credentials and all other client headers are never forwarded.

Routing defaults to `force-model`, where the globally selected proxy model and effort are authoritative for every session. In `force-provider`, the gateway honors a requested model only when it is listed for the selected provider and model family. Otherwise it tries to preserve the requested tier (`Fable↔Astra`, `Opus↔Sol`, `Sonnet↔Terra`, `Haiku↔Luna`) within the selected generation, then falls back to the globally selected model. Frontier Fable↔Astra routing is the explicit cross-generation exception. Raw forwarding requires matching protocols. On a same-family Anthropic Claude fallback, the gateway rewrites just the model ID so native tools and history are preserved.

Change global routing without restarting or clearing any session:

```bash
curl -X PUT http://127.0.0.1:8787/routing \
  -H 'content-type: application/json' \
  -d '{"mode":"force-provider","model":"gpt-6.2-sol","reasoningEffort":"high"}'
```

MTEL remains the default upstream. GPT can also run on your own ChatGPT plan: a provider configured as `"chatgpt": { "embedded": "chatgpt" }` makes the gateway start `codex-as-api` in-process on a random loopback port, so nothing else has to be launched. It reads the same login the Codex app and CLI use (`CODEX_AS_API_AUTH_PATH`, else `$CODEX_HOME/auth.json`, else `~/.codex/auth.json`). Its models are discovered from the ChatGPT catalog and listed with a `codex-` prefix, for example `codex-gpt-5.6-sol`. If you are not signed in, the control panel's ChatGPT section opens the ChatGPT sign-in page; `GET /chatgpt` reports the status and `POST /chatgpt/login` starts a sign-in. Select a ChatGPT model like any other:

```bash
curl -X PUT http://127.0.0.1:8787/routing \
  -H 'content-type: application/json' \
  -d '{"mode":"force-model","model":"codex-gpt-5.6-sol","reasoningEffort":"high"}'
```

For GPT image input, use a vision-capable `codex-` model (for example, `codex-gpt-6.2-sol`) with the built-in ChatGPT connection and **Force model**. MTEL's GPT `/v1/messages` bridge may reject images even when the model itself supports them. The gateway preserves the selected provider: it does not silently send attachments to ChatGPT or switch to Claude.

Switch back to MTEL with the ordinary model ID:

```bash
curl -X PUT http://127.0.0.1:8787/routing \
  -H 'content-type: application/json' \
  -d '{"mode":"force-model","model":"gpt-6.2-sol","reasoningEffort":"high"}'
```

Use `GET /routing` to inspect the active route. `mode` accepts `force-model` or `force-provider`. `reasoningEffort` accepts `none`, `low`, `medium`, `high`, `xhigh`, or `null` to clear the global override. Effort is sent as `output_config.effort` on Anthropic-protocol upstreams and `reasoning_effort` on OpenAI-protocol upstreams when the request is converted or forced to the selected model; numeric `thinking` budgets are never synthesized.

Successful routing updates are saved to `.gateway-state.json` and restored after model discovery on restart. Set `GATEWAY_STATE` to use another path. The file contains only the selected model, mode, and reasoning effort. If the saved model is unavailable, the configured default is used without overwriting the saved state, so a temporarily unavailable discovered model can be restored on a later restart.

Health and status endpoints are `GET /health` and `GET /status`. Other endpoints are `GET /models` and `GET /sessions/:id`. The in-memory session store is deliberately behind an interface so a durable implementation can replace it later.

The bundled MTEL configuration and CLI example list only the supported Claude Fable 5.2, Haiku 5.5, Opus 5.5, Sonnet 5.5, GPT-6 Luna, GPT-6.1 Terra, GPT-6.2 Astra, and GPT-6.2 Sol model IDs. The default is `claude-sonnet-5-5`. MTEL discovery is off in those configs so a catalog refresh cannot reintroduce retired models. The separate embedded ChatGPT provider still discovers its own `codex-` models.

Providers with `"discoverModels": true` refresh `${baseUrl}/models` at startup and whenever `GET /models` is called. Catalog models are replaced in memory, while entries in `gateway.config.json` remain authoritative overrides. Dated snapshot duplicates such as `claude-haiku-4-5-20251001` are hidden when a stable alias exists. If refresh fails, the last good in-memory catalog is retained; startup without a catalog still uses the static models.

Request logging uses `GATEWAY_LOG_LEVEL=info|debug|silent`. `info` is the default compact JSON log, `debug` emits the full routing observation, and `silent` disables request logs.

## Desktop app

The gateway can also run as a macOS menu-bar app so nobody has to install Node or use a terminal. The app starts the gateway on launch, shows a control panel for model, mode, reasoning effort, and connection settings, and stops the gateway on quit.

```bash
npm install
npm run app:dev      # bundle electron/main.ts and launch the app against the working copy
npm run dist         # bump the patch version, then build release/Local-Proxy-<version>-<arch>.dmg (arm64 and x64)
npm run release      # tag v<version>, push it, and publish the DMGs as a GitHub release (needs gh)
npm run ship         # all in one: test, bump, build, commit "Release <version>", and publish
```

The app ships only `electron/gateway.config.json`, which names the MTEL Polycon base URL with no key, plus the embedded ChatGPT provider. Each user pastes their own API key in the Connection section; it is stored with the selected route under the app's user-data folder (`~/Library/Application Support/Local Proxy/`), never inside the bundle, so it survives updates. The key can be changed or removed from the same screen.

If MTEL returns `502 claude worker failed: cli` in Claude Desktop side sessions, enable **Connection → Split linked-session reminders** and click **Save**. This option defaults to off. It separates a leading “Linked sessions now” reminder from the task in outgoing MTEL Claude passthrough requests. Both remain user text. To toggle via the API, send `PUT /settings` with `{"provider":"mtel","splitLinkedSessionReminders":true}` or use `false` to disable it. Changes apply to subsequent requests.

The control panel is plain HTML in `ui/` and only calls the gateway's own endpoints, so it can also be opened in a browser at the gateway address when running `npm start` with `GATEWAY_UI_DIR` unset and `startGateway({ uiDir: "ui" })`, or simply from the app window. `GET /settings` reports each provider's base URL and whether a key is saved (last four characters only); `PUT /settings` with `{ "provider", "apiKey", "baseUrl" }` updates them and refreshes the model catalog. An empty `apiKey` removes the saved key. `GATEWAY_USER_SETTINGS` points the standalone server at a settings file; without it, UI-entered settings last for the current run only.

The Activity log section of the control panel shows the same lines as `GATEWAY_LOG_LEVEL=info npm start` prints to the terminal: one JSON line per handled request plus gateway warnings and routing or settings changes. The gateway keeps the latest 500 lines in memory; `GET /logs?since=<id>` returns them as JSON and `GET /logs/stream` is a Server-Sent Events feed the panel follows while open. Request logs include `toolDefinitions`, the number of entries received in the client's `tools` array (including deferred definitions and zero when absent). It appears on upstream rejections too. It does not log tool names or schemas and is separate from `tools`, the number of tool calls returned by the model. Failed requests also report `errorStatus` (the gateway's normalized status) and, for recognized errors, an `errorReason` label such as `tool_limit` or `tool_reference`. Raw upstream error text is not logged because it can contain request data. Log lines carry only the last four characters of an API key, never the key itself.

The Claude Desktop section sets up Claude Desktop's third-party (3p) provider mode in one click. It writes a credential helper under the app's user-data folder, a "Local Proxy" profile in `~/Library/Application Support/Claude-3p/configLibrary/` that points Claude Desktop at the gateway with model discovery on, marks that profile as applied, and sets `deploymentMode` to `3p`; then it opens Claude Desktop. Claude Desktop is quit first if it is running, because it reads the profile at launch. The gateway injects the real MTEL key itself, so the helper only returns a placeholder. A second button switches Claude Desktop between Claude.ai (1p) and this gateway (3p): Claude Desktop reads `deploymentMode` from `Claude-3p/claude_desktop_config.json` at launch whichever mode it is in, so the switch quits it if needed, rewrites that key, and opens it again; the "Local Proxy" profile is kept, so switching back needs no setup. The same endpoints are `GET /claude-desktop` (status, `deploymentMode`, and issues), `POST /claude-desktop/setup`, `PUT /claude-desktop/mode` with `{ "mode": "1p" | "3p" }`, and `POST /claude-desktop/open`. This profile layout was read from Claude 5.1231.2 and 5.11492.2 and is not a documented interface; the Claude Desktop setup page remains the manual fallback.

Auto mode's safety check always runs as Claude Code's built-in classifier on this gateway. The profile sets `inferenceGatewayAutoModeServerChecks` to `false`, because a GPT route can never return the provider's server-side verdict and Claude Desktop would otherwise stall each GPT session on a "switched to its built-in safety check" card. The classifier’s requests follow the selected route like any other request. A route to GPT may therefore replace the model Claude Desktop requested for the check. The gateway drops Claude Code's `[1m]` context tag from model IDs before routing and carries stop sequences across protocols, so the classifier's verdict ends where it expects. MTEL's Claude endpoint rejects `stop_sequences`, so the gateway omits that field upstream and enforces it locally, including on passthrough routes. The gateway also enforces stops on converted routes such as the ChatGPT transport behind `codex-` models. The reply is cut just before the first stop sequence, the stop reason becomes `stop_sequence`, and a stream closes its upstream connection at that point. Stop-sequence handling does not guarantee a valid safety verdict from a GPT route. Run Claude Desktop setup again to update an older profile. Setup prefers `claude-sonnet-5-5`, then `claude-sonnet-5`, then `claude-sonnet-4-6` if those older models are available in a custom catalog. If none is listed, setup leaves the classifier unpinned and the Claude Desktop status shows a warning. The pin sets the model Claude Desktop requests; it does not override gateway routing. To send the request to that exact Claude model, use `force-provider` with a Claude model on the Anthropic-compatible provider that serves it, or select the pinned model itself in `force-model`.

If port 8787 is taken, for example by a copy started with `npm start`, the app offers to retry and can be launched with `GATEWAY_PORT` set to another port. Rebuilding after a gateway change is `npm run dist` again; users replace the old app and keep their settings. The app updates itself from GitHub Releases. It checks for a newer release at launch and every six hours, and offers "Update Now"; the menu-bar menu also has "Check for Updates…". Updating runs the bundled copy of `scripts/install.sh` in the background: it downloads the new DMG for the Mac's CPU, quits the app, replaces the bundle in the folder it was installed in, and opens the new version, logging to `update.log` in the user-data folder. A folder that needs an administrator password, such as `/Applications` owned by another user, opens the release page instead. Versions before the updater, and any manual reinstall, use the same one-line install as the first time: `curl -fsSL https://raw.githubusercontent.com/PattanaSapphanachai/local-proxy/main/scripts/install.sh | bash`. The installed version shows next to the title in the control panel and at the top of the menu-bar menu, and `GET /status` reports it as `version`. To publish a build, commit the version bump that `npm run dist` made, then run `npm run release`: it refuses to run with uncommitted changes or missing DMGs, tags the commit `v<version>`, pushes the branch and tag, and creates the GitHub release with both DMGs attached, which is what `scripts/install.sh` downloads. `DRY_RUN=1 npm run release` prints the steps without running them. `npm run ship` does the whole release in one step: it requires a committed tree, runs the tests and typecheck, runs `npm run dist`, commits the bump as `Release <version>`, and runs `npm run release`. A failed build undoes the bump; a failed publish leaves the commit, so `npm run release` finishes it. The release is ad-hoc signed, so it runs on the build machine and on Macs where the user allows it in Privacy & Security; distributing widely needs a Developer ID certificate and notarization.

## Routing behavior

- Same client/upstream protocol with complete incoming history: minimally modified passthrough (the selected upstream model is enforced).
- MTEL is the default upstream for both Anthropic- and OpenAI-compatible clients. The embedded ChatGPT provider exposes GPT through its OpenAI-compatible protocol, so selecting a `codex-` model translates Anthropic client requests automatically. Fields the ChatGPT transport rejects (`max_tokens`, `temperature`, `top_p`, `stop`, `stream_options`) are cleared, and stop reasons are translated back to the client's protocol. The gateway applies a cleared `stop` itself by cutting the reply at the first stop sequence. MTEL's GPT models are served over the same Codex OAuth transport and reject the Anthropic `metadata` field: such a rejection is retried once without it, and the field is left out for that model afterwards. Other models keep it, since it carries the client's session identity. In `force-provider` mode, tier matching stays within the selected model's provider.
- The local `gateway.config.json` reuses OpenCode's MTEL base URL, model IDs, and key file. The key itself is not copied into this repository.
- Different protocols, or an incoming request that lacks stored history: canonical reconstruction and translation.
- Streaming responses are translated one SSE event at a time and are never fully buffered.
- Hidden reasoning, provider state IDs, and prompt caches are not transferred.
- Provider-specific options are applied after common setting mapping.

## Test

```bash
npm test
```

Automatic context compaction, durable persistence, and provider-native cache optimization are intentionally follow-up phases. The context manager currently estimates model-specific fit and returns a normalized context-limit error instead of sending a request that is known not to fit.
