## Goal

Run [ThinkFlowLab/hyperbot](https://github.com/ThinkFlowLab/hyperbot) as the per-user sandbox of [openJiuwen-ai/DigitalMate](https://github.com/openJiuwen-ai/DigitalMate), so the existing HarmonyOS App keeps working without changes.

## Architecture (Option 1: thin in-sandbox adapter)

- This repository ships an **HM-C1 adapter** that runs inside each per-user AgentDX (ADX) sandbox and listens on `0.0.0.0:18092`, the port the current DigitalMate `hive` image serves. It implements the DigitalMate sandbox-facing surface: `/digitalmate/ws` and `/mobile/v1/ws`, `/mobile/v1/*` HTTP, `/health/ingress`, `/health/ready`, two-stage `dm-privacy-v1` activation and HarmonyOS Push egress.
- The adapter talks to a **generic Hyperbot** Node API on `127.0.0.1:8701` over HTTP + SSE. The Python Worker stays on `127.0.0.1:8702`.
- **Zero changes** to the HarmonyOS App, the Rust Cloud Gateway, or the ADX template: swapping the sandbox image is enough.
- Hyperbot itself stays generic. Its side of the work is the generic sandbox contract discussed in [ThinkFlowLab/hyperbot#793](https://github.com/ThinkFlowLab/hyperbot/issues/793); HM-C1, `dm-privacy-v1`, ADX and Push specifics live only here.

Contract baseline: `openJiuwen-ai/DigitalMate@28c712f9` — [`server/mobile_gateway/hm_c1.schema.json`](https://github.com/openJiuwen-ai/DigitalMate/blob/28c712f9/server/mobile_gateway/hm_c1.schema.json), [`client-mobile-gateway-v1.ts`](https://github.com/openJiuwen-ai/DigitalMate/blob/28c712f9/docs/implementations/contracts/client-mobile-gateway-v1.ts), [HM-C1 handoff table](https://github.com/openJiuwen-ai/DigitalMate/blob/28c712f9/docs/implementations/contracts/client-mobile-gateway-handoff-v1.md), [`server/deploy/Dockerfile`](https://github.com/openJiuwen-ai/DigitalMate/blob/28c712f9/server/deploy/Dockerfile) (`hive` target), [ADX two-stage activation](https://github.com/openJiuwen-ai/DigitalMate/blob/28c712f9/docs/implementations/contracts/adx-privacy-activation-and-golden-v1.md).

## Phases

- **Phase 0 — Upstream prerequisites**: generic sandbox contract in Hyperbot.
- **Phase 1 — Minimal loop**: ADX image + activation, HM-C1 transport/session/state, messaging and streaming.
- **Phase 2 — Capability parity**: files/artifacts, interaction cards, Push/connectors/device bridge.
- **Phase 3 — Validation**: storage, pause/resume, schedules, cold start.

## Sub-issues

**Phase 0 — Upstream prerequisites**
- [ ] #2 Align generic sandbox contract prerequisites with ThinkFlowLab/hyperbot#793

**Phase 1 — Minimal loop**
- [ ] #3 Build AgentDX sandbox image with two-stage dm-privacy-v1 activation and health probes
- [ ] #4 Implement HM-C1 WebSocket transport, session.open, operation_id idempotency, and state.sync
- [ ] #5 Bridge HM-C1 messaging, message.delta streaming, and task control to Hyperbot HTTP/SSE

**Phase 2 — Capability parity**
- [ ] #6 Implement HM-C1 HTTP file endpoints, WebSocket chunked transfers, and artifact listing
- [ ] #7 Map Hyperbot ActionRequests to HM-C1 interaction cards and interaction.answer
- [ ] #8 Integrate HarmonyOS Push notifications, connectors, and optional device.request bridge

**Phase 3 — Validation**
- [ ] #9 Validate SQLite WAL on SFS, ADX pause/resume checkpoints, schedules, and <=6s P50 cold start
