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

## Beebou and Bees

The adapter binds one owner Beebou per sandbox. Use HYPERBOT_DEFAULT_BOT_ID to pin an existing Bot. Fresh homes start with get_utc_time, ask_user and save_text_artifact. DIGITALMATE_INITIAL_TOOLS overrides that comma-separated list on creation only. Existing tool settings are preserved.

Other owned Bots appear as persistent Bees in state.sync. A directed message uses bee_id and an independent conversation. Private Hyperbot specialists stay private. Shared Bots are excluded until their mobile access policy is configured. Each timeline has its own generation. Reset keeps its history, while clear retires its visible messages and replies. Both select a new upstream conversation. Earlier installations without a persisted binding begin a fresh conversation on first use.

For a **managed** Hyperbot server, set DIGITALMATE_BEE_DISPATCH=1 to load the scoped delegation extension. Use the Hyperbot image entrypoint or launch the server from its compiled workspace root. The adapter adds the extension to the existing profile and creates a private Unix socket. Beebou can call list_bees and request dispatch_bee with an assignment. The normal Hyperbot write approval displays the target and task. The Bee receives the approved assignment in its own timeline. Its result also appears on Home. Stopping the Home reply leaves independently dispatched work under task.control.

The extension requires both processes to run as the same owner and share a filesystem. An externally managed API still supports directed chat without this extension. A returned dispatch receipt acknowledges the assignment. The separate Bee Run determines completion.
