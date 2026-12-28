# hyperbot-digitalmate-adapter

A thin in-sandbox adapter that lets [ThinkFlowLab/hyperbot](https://github.com/ThinkFlowLab/hyperbot) run as the per-user sandbox inside [openJiuwen-ai/DigitalMate](https://github.com/openJiuwen-ai/DigitalMate), speaking DigitalMate's HM-C1 mobile protocol and the AgentDX (ADX) sandbox contract.

The goal: swap the sandbox image and keep the HarmonyOS App, the Rust Cloud Gateway and the ADX template unchanged.

## Architecture

```mermaid
flowchart LR
  App["HarmonyOS App"] -- "WSS /digitalmate/ws (HM-C1)" --> CG["Rust Cloud Gateway"]
  CG -- "per-user Binding, WS + HTTP to :18092" --> ADX["AgentDX (K8s + runsc)"]
  subgraph Sandbox["Per-user ADX sandbox (this repo's image)"]
    Adapter["HM-C1 adapter<br/>0.0.0.0:18092<br/>/digitalmate/ws, /mobile/v1/*, /health/*"]
    HB["Hyperbot Node API<br/>127.0.0.1:8701 (HTTP/SSE)"]
    Worker["openJiuwen Python Worker<br/>127.0.0.1:8702"]
    Adapter -- "HTTP + SSE" --> HB
    HB --> Worker
    State[("/data/state<br/>SQLite, artifacts, vault, github.key, adapter state")]
    HB --- State
    Adapter --- State
  end
  ADX --> Adapter
  Adapter -. "POST /api/digitalmate/push/v1/send" .-> CG
  Adapter -. "POST /v1/secret/get (config center)" .-> CC["Config center"]
```

## Boundary

| Owner | Responsibility |
| --- | --- |
| [`ThinkFlowLab/hyperbot`](https://github.com/ThinkFlowLab/hyperbot) | Generic single-instance kernel and the **generic sandbox contract** tracked in [ThinkFlowLab/hyperbot#793](https://github.com/ThinkFlowLab/hyperbot/issues/793): official non-root `tini` image with empty `CMD`, configurable API bind host (Worker stays on `127.0.0.1`), unauthenticated live/ready probes, one `DATA_ROOT`, graceful SIGTERM drain + SQLite checkpoint, explicit internal HTTP model gateway, optional generic event egress. No HM-C1, `dm-privacy-v1`, ADX or HarmonyOS Push knowledge. |
| **This repository** | HM-C1 ↔ Hyperbot HTTP/SSE translation, the ADX sandbox image layered on a pinned Hyperbot build (UID `10001` `digitalmate`, `tini`, `CMD []`, port `18092`, `/data/state`), two-stage `dm-privacy-v1` activation, HarmonyOS Push egress, and HM-C1 contract / cold-start tests. |
| [`openJiuwen-ai/DigitalMate`](https://github.com/openJiuwen-ai/DigitalMate) | HarmonyOS App, Cloud Gateway, ADX templates. Source of truth for the HM-C1 contract: [`server/mobile_gateway/hm_c1.schema.json`](https://github.com/openJiuwen-ai/DigitalMate/blob/main/server/mobile_gateway/hm_c1.schema.json), [`client-mobile-gateway-v1.ts`](https://github.com/openJiuwen-ai/DigitalMate/blob/main/docs/implementations/contracts/client-mobile-gateway-v1.ts) and the [handoff table](https://github.com/openJiuwen-ai/DigitalMate/blob/main/docs/implementations/contracts/client-mobile-gateway-handoff-v1.md). Analysis baseline: `28c712f9`. |

## Roadmap

Tracked in #1.

- **Phase 0 — Upstream prerequisites**: align the generic sandbox contract with ThinkFlowLab/hyperbot#793.
- **Phase 1 — Minimal loop**: ADX image with two-stage activation and health probes; HM-C1 WebSocket transport, `session.open`, `operation_id` idempotency and `state.sync`; messaging, `message.delta` streaming and task control bridged to Hyperbot HTTP/SSE.
- **Phase 2 — Capability parity**: files and artifacts, interaction cards, HarmonyOS Push, connectors and the optional `device.request` bridge.
- **Phase 3 — Validation**: SQLite WAL on SFS, ADX pause/resume, schedules, and the P50 ≤ 6 s cold-start target.

## Status

The adapter implements the HM-C1 sandbox surface. Deployment validation is tracked in #9.

## Hyperbot conversations

Home uses an owned Bot. The adapter persists its identity and provisions a Home automatically on first use. Existing SQLite Home bindings take precedence. DIGITALMATE_INITIAL_TOOLS overrides the initial get_utc_time, ask_user and save_text_artifact permissions. An unedited factory profile from the earlier adapter is upgraded in place with a version check. Custom profiles and existing tool grants are preserved.

Other owned Bots are available for private conversations. Each account, target, Bot and generation has an independent conversation binding. Reset keeps history and starts a fresh conversation. Clear also hides previous messages and replies. The HM-C1 author values beebou and bee, and the bee_id field, are wire compatibility aliases. No role-specific extension, assignment socket or custom dispatch tool is required.

### Private Bot collaboration

Use a single-owner sandbox. Home always opens a private conversation with the primary Bot. The managed child defaults to the personal profile with `HYPERBOT_PRIVATE_SPECIALISTS=1`. Set the switch to 0 to opt out. On an external server, enable the same settings for private specialist creation. Deployments without this capability still support direct chat. Existing history remains visible. Old group bindings are never used for new requests.

The primary Bot answers simple requests directly. It can use Hyperbot's `send_bot_message` to consult an owned Bot or define a task-specific role when no suitable peer exists. Hyperbot creates and reuses the recipient and isolates project sessions by originating chat, recipient and project. The primary Bot receives the reply and answers the user. No manual Bot IDs are needed. Device grants and document approvals stay with the initiating Bot.

The SDK run feed attaches verified peer work to the original mobile task. Activity contains the task title and lifecycle only. Private prompts, replies and files are excluded. Opening a Bot directly starts a separate conversation. The existing message.send, state.sync, activity.list and message.list methods remain unchanged.

### SDK

The server loads @hyperbot/sdk 0.0.3 or 0.0.4 from /opt/hyperbot/packages/sdk in the official runtime. For a built source tree set HYPERBOT_SDK_PATH to the absolute packages/sdk directory. This is a trusted executable dependency. An incompatible package fails startup. Standalone installations without the SDK use the v1 HTTP bridge for foreground requests.

When the SDK is available the adapter follows the authorized Run and action feeds with separate SQLite checkpoints. The mobile cursor is independent. Scheduled, webhook and connector results are eligible only in the current bound private conversation for that account and Bot. Only published replies are rendered. Unrelated chat runs, unrelated specialists and groups are ignored. Pending approvals are reconciled for known mobile work. Mobile push delivery still depends on the configured gateway and registrations.

### Cross-repository regression

Build Hyperbot with private specialist support first. From this checkout run

```sh
HYPERBOT_TEST_ROOT=/absolute/path/to/hyperbot pnpm run test:hyperbot
```

The test starts the Hyperbot HTTP API, SQLite store, SDK and the adapter on ephemeral local ports.
It sends HM-C1 messages over WebSocket with scripted model decisions, without a model key.
It checks a direct reply without a peer, specialist reuse, switching projects and resuming one after restart, a second unrelated role,
adapter restart, Home generation reset, mobile activity attribution and isolation of private history.
For the native worker test, use a built Hyperbot checkout containing ThinkFlowLab/hyperbot#969 and its Python worker environment. The default interpreter is .venv/bin/python in that checkout. Set HYPERBOT_TEST_PYTHON to an absolute path to override it.

```sh
HYPERBOT_TEST_ROOT=/absolute/path/to/hyperbot pnpm run test:native
```

This runs the real worker against a local model fixture. It checks A/B/A project switching, operation replay, separation of private Bot messages from user chats and activity, reply retrieval after an adapter restart and isolation after a Home reset. Use a real model on the HarmonyOS emulator separately to check delegation decisions and rendering.

### Enabled skills

`skill.list` reads native skill metadata for the current Home binding. It needs a server with the scoped Bot skills API. Until that chat exists, during reset, or if the upstream cannot prove access, the response is `UNAVAILABLE`. Listing never provisions a Bot, creates a chat or runs a skill. A verified empty catalog returns an empty list. Native packages without DigitalMate display data use their skill name and revision. No prompt, path, tool schema or internal grant is sent to the phone.

### Long answers

After a device result is recorded, the same account can retry the identical result with the original receipt token following a lost acknowledgement or adapter restart. Changed results conflict. The receipt table retains digests and command identity only. A replay never reruns a phone action. Pending reads still require their original live connection.

Calendar reads require an explicit time zone. The adapter converts each boundary to UTC before dispatch and retry matching. Intervals are half-open and may span up to 31 elapsed days. Access still depends on the originating phone and its permissions.

Streaming frames are previews. A successful Home run publishes the output saved by Hyperbot. If the read fails temporarily, the reply remains pending for reconciliation during the next sync.

Home and direct Bot streams skip live drafts over 32,768 UTF-8 bytes. A skipped snapshot advances the observed upstream revision without emitting a blank frame or consuming a mobile sequence number. A later replacement that fits can resume streaming.

`message_detail` supports the proposed Home answer budget. For Bot messages over 32,768 UTF-8 bytes, `state.sync` and `message.list` return the same bounded preview, notice, and full-body SHA-256 `text_ref`. The current mobile account may page the original answer with `message.detail` using the message ID, reference, and returned decimal byte offsets. Clearing the message or replacing its text invalidates the old read. Context reset alone preserves visible history.

### Mobile diagnostics

Set `DIGITALMATE_DIAGNOSTICS=1` only for consenting deployments. The mobile app also controls submission for the signed-in account. Disabled by default. The local SQLite sink keeps the latest 1,000 distinct turn samples per account with numeric measurements, stream flags and deduplication digests. It never forwards samples. Within that window, retries are idempotent and changed samples with the same trace ID reject the entire batch. The trace reader requires a visible task and its exact native run. It returns partial timing spans when available. Model inputs, outputs, tool arguments and unobserved metrics are excluded.

### Versioned mobile reports

The public delivery path accepts explicitly designated Markdown report files from native Bots. Use the approved `save_text_artifact` tool with format `markdown` and an output name ending in `.report.md` for a final report or `.draft.report.md` for a draft. Ordinary replies, user uploads, private coordination and unrelated files stay outside the report catalog. The first heading supplies the title. Reports up to 1 MiB retain the exact delivered source version as file evidence. Detail pages are UTF-8 aligned and limited to 32 KiB. Clearing the source history or associated task withdraws the report from sync and all subsequent reads.

The built-in Markdown report owner accepts a single required title field and optional feedback. Updates preserve immutable versions. Confirmation renders the source with the selected title and appends the feedback as quoted notes. A failed file write can be retried against the failed version. This renderer does not reinterpret feedback through a model. Each operation is bound to the signed-in account and exact payload.

### Mobile plans

A Bot can publish a Markdown file named `<name>.plan.md` through the approved artifact tool. The first level-one heading gives the title, introductory text gives the goal and Markdown checklist items give ordered stages. Limit the file to 32 KiB and 100 stages. The public author determines the Bot identity. Home replies without a Bot origin cannot create a plan. The plan ledger retains the exact product version and checks availability on read. Marking a plan complete records the user's decision and leaves the underlying task and checklist history intact.

### Optional native mobile read tools

On a managed, co-located Hyperbot checkout, set `DIGITALMATE_DEVICE_TOOLS=1` with the application or personal profile. Enable `read_device_city` and `read_device_calendar` through the Bot's existing tool grants or add them to `DIGITALMATE_INITIAL_TOOLS` for newly created Home Bots. Existing Bot grants stay unchanged. The extension also teaches authorized artifact writers the report and plan conventions. It loads the matching core package alongside the SDK.

The managed child uses an ephemeral private Unix socket. The adapter verifies the running Bot, source message, private conversation, live initiating mobile session and declared device capabilities. The device controls permission. No write operation is exposed. Disconnected sessions and missing origins fail closed. Requests expire after 20 seconds. Exact call retries share a result within the 10-minute live binding. Calendar reads are bounded to 31 days and 50 entries. Returned city or event summaries are visible to the requesting model.

### Direct Bot task controls

New, explicitly addressed Bot conversations with a verified run and conversation ID can offer `preempt` and `retry`. Use the actions from the current task projection. Preemption checks the original run and attempt, reserves a successor before cancellation and waits for a terminal execution. Retry checks the revision of a failed or stopped task, reuses its source, quote and uploaded artifact references, and assigns a new execution to the same task. The original reply remains terminal.

Poll `operation.get` for progress. A reservation survives restart. Reconciliation reuses the same dispatch key when an acknowledgement is lost. A revoked or changed target fails closed. Group handoffs, background work, legacy Home and previous context generations cannot use this direct conversation path.

### Mobile search and private learning

With the managed mobile extension, the dedicated `DIGITALMATE_DEEPSEEK_SEARCH_API_KEY` selects Hyperbot's native DeepSeek Search API provider. The key stays in the server environment. A chat credential does not enable search. Include `web_search` in `DIGITALMATE_INITIAL_TOOLS` only with a configured provider. Grant `fetch_webpage` independently to read public pages. Document tools use `generate_docx`, `generate_xlsx`, `generate_pptx` and `generate_pdf`.

On a dedicated deployment with the owner's consent, set `DIGITALMATE_INITIAL_PERSONAL_CAPTURE=1` to opt a newly created Home Bot into private learning. Omission preserves inherited policy. Existing Bots retain their memory settings and grants. Owner exclusions still apply. Use the Hyperbot SDK to manage an existing Bot.

Home uses personal memory. A reset of a chat starts a fresh project scope and preserves authorized personal preferences. Consultations do not enable memory capture on peers.

### Named-place weather

The managed mobile extension exposes the read-only `weather` tool. Grant it explicitly to the intended Bot. To enable it when provisioning a new Home, include `weather` in `DIGITALMATE_INITIAL_TOOLS` alongside the existing grants. The read uses fixed Open-Meteo geocoding and forecast endpoints. The deployment needs HTTPS egress to `geocoding-api.open-meteo.com` and `api.open-meteo.com`. Use this keyless integration only where the [Open-Meteo terms](https://open-meteo.com/en/terms) permit it.

Supply a public city or district name, its optional parent region and two-letter country code, and one to seven days. For multi-day requests supply the local start date in `YYYY-MM-DD` form. The window must fit within today and the next six days at the destination. An omitted date defaults to local today. Future-only forecasts omit current observations. Use the parent city for a district. The tool sends the place name and optional country to geocoding and uses the resulting public locality coordinates for the forecast. Never supply addresses or personal data. Phone city access requires a separate permission. Unresolved or ambiguous places require clarification. Forecasts include local dates, weather conditions, daily temperature extremes and precipitation. Missing precipitation probability remains unknown. Credit Open-Meteo for weather and GeoNames for location data.

### Home display identity

Set `DIGITALMATE_INITIAL_HOME_LABEL` to the trusted, single-line assistant label displayed by the mobile client (up to 64 characters). Only a newly provisioned Home receives the label and an explanation of the boundary between the service workspace and phone storage. Omit the variable to inherit the server's default instructions. The adapter keeps the upstream provisioning name and idempotency key stable. Changing this setting does not rewrite an existing profile, rename a specialist or change permissions.

#### Chinese district lookup

Some administrative divisions have a valid detail record even when name search returns no results. For an indexed district and city, the adapter requests the public GeoNames ID from Open-Meteo and verifies the returned name, city, country and administrative level before using its coordinates. Multiple indexed cities for an unqualified district require clarification. This partial index covers 845 district and city pairs. It contains no coordinates. Other names still use the search endpoint.

The index is derived from [GeoNames CN.zip](https://download.geonames.org/export/dump/CN.zip) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The 2026-12-28 input has SHA-256 `aa4ba63dc64edebc19eba592b034388c89943e19da89a027d6156f4d4ad4b64c`. The conversion joins current ADM3 records to ADM2 parents, selects unambiguous Chinese district and city labels, omits conflicting IDs and keeps only labels and IDs. To refresh, download a new archive, run `python3 scripts/index-districts.py CN.zip > src/hyperbot/districts.json`, review the diff and update the provenance and counts here.

The weather v2 schema asks the caller to declare `place_origin` as `user` for named destinations or `device` for a city obtained through an authorized phone read. This is caller-supplied provenance only. It grants no permissions and provides no evidence of consent. Legacy calls without a declaration are recorded as `unknown`. Returned coordinates are for the public locality. The localized country name is in `location.country` and its ISO code in `location.country_code`. Dates and times use the returned location timezone. Current conditions require a recent local timestamp and Celsius temperature. When `current_status` is unavailable, daily extremes remain forecast values and must never be presented as the current temperature.

### Generic sandbox event delivery

For a managed runtime, install the matching Hyperbot SDK in the sandbox. The adapter subscribes to authenticated Hyperbot server-sent events through `runEvents` (`GET /v1/events`) and `actionEvents` (`GET /v1/actions/events`). This is the generic egress path for the sandbox contract. No public webhook or provider-specific payload is needed in Hyperbot. The adapter keeps the two cursors separate per account, reconciles the action inbox on connection, and reconnects after interruption. The current conversation binding and generation govern whether scheduled results are visible. A replay does not grant access to another account's records.

The feed starts after activation and stops with the adapter. An SDK-free legacy installation cannot consume these feeds. A paused process cannot observe an event until it resumes. External wake-up of a suspended sandbox is a separate deployment check. Run `node --test dist/test/st/background.test.js` after building to exercise cursor resumption, duplicate delivery, account isolation and action reconciliation.

### Repeatable lifecycle checks

Run `HYPERBOT_TEST_ROOT=/absolute/path/to/hyperbot sh scripts/verify-lifecycle.sh` after building both projects. Use the same Node and Python prerequisites as the cross-repository tests. The script runs the actual Hyperbot directory lock in a separate process, verifies WAL recovery, stored receipts, background replay in Home and direct chats, then exercises the upstream schedule and approval lifecycle across restarts with a controlled clock. The lock probe creates a unique disposable directory under `DIGITALMATE_TEST_STORAGE_PARENT` or the system temp directory. Only point it at a designated test mount.

The benchmark makes ten fresh workspaces by default. It records process launch to completed sync, first session frame to the last sync page, and on Linux the time from SIGCONT through reconnect and delta sync at the saved cursor. Only the first-frame metric uses the six-second target. A failed RPC, stalled cursor or lost delta fails the check. The readiness endpoint is a loopback fixture. SIGSTOP is a local process check.

For provider acceptance use a fresh, exclusive test SFS mount and run the lock probe from the mounted runtime. Verify a concurrent contender on another runtime cannot take the same lock. Seed synthetic receipts, push registrations and a scheduled follow-up in both chats. Save cursors, let the configured 600-second idle interval expire and confirm pause in the runtime control plane. Record actual wake traffic and delivery times before opening a phone session. Confirm each due item is delivered once, then reconnect, compare registrations and operation receipts, stop gracefully, inspect the checkpoint and reopen the databases. Collect fresh-activation and resumed measurements separately. Record provider checks as unverified when a sandbox, mount or wake mechanism is absent.

### Verifying two native assignments

Run `pnpm test:hyperbot` using the cross-repository setup. The private peer fixture sends two independent assignments with the same project label, reconnects and reads both histories. The evidence check in `scripts/private-evidence.mjs` uses the following joins within one authorized session.

1. Match the private Home conversation, coordinator Bot and parent run to its source message using the SDK conversation page.
2. Require two different child run receipts and two different authorized recipients. Join each terminal tool result to the corresponding child ID, Bot, parent run and output. Confirm the adapter task has the same source, run and recipient.
3. Match each completed Home message to the original source and the actual parent result. Reject missing, unrelated and reused evidence.
4. Measure the intersection of child execution intervals on a common monotonic clock. Zero means sequential execution. Missing intervals leave timing unknown even with two valid completions. The fixture captures these timestamps inside runtime execution. Message delivery order and sampled state logs cannot establish precise execution times.

Keep native evidence separate from legacy dispatch and terminal checkpoints. This verifier never changes a platform score or generates a substitute event.
