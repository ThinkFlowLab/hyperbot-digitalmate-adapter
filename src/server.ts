import { DeviceTools } from "./hmc1/device-tools.js";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { AdapterConfig } from "./config.js";
import {
  ActivationAuthError,
  ActivationManager,
  ActivationTransientError,
} from "./activation.js";
import { HyperbotUpstream } from "./hyperbot-process.js";
import { AdapterStore } from "./store/sqlite-store.js";
import { Hmc1Gateway } from "./hmc1/transport.js";
import { registerDiagnostics } from "./hmc1/diagnostics.js";
import { HyperbotClient } from "./hyperbot/client.js";
import { BackgroundFeed } from "./hmc1/background.js";
import { ConversationBridge } from "./hmc1/conversation-bridge.js";
import { FileService } from "./files/file-service.js";
import { InteractionBridge } from "./hmc1/interaction-bridge.js";
import { PushService } from "./push/push-service.js";
import { ConnectorBridge } from "./connectors/connector-bridge.js";
import { DeviceBridge } from "./hmc1/device-bridge.js";

const WS_PATHS = new Set(["/digitalmate/ws", "/mobile/v1/ws"]);
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB

export interface AdapterServerOptions {
  config: AdapterConfig;
  upstream?: HyperbotUpstream;
  activation?: ActivationManager;
  store?: AdapterStore;
  gateway?: Hmc1Gateway;
  hyperbotClient?: HyperbotClient;
  onWebSocketConnection?: (ws: WebSocket, req: IncomingMessage, ctx: { accountId: string }) => void;
}

export interface RunningAdapterServer {
  server: http.Server;
  wss: WebSocketServer;
  upstream: HyperbotUpstream;
  activation: ActivationManager;
  store: AdapterStore;
  gateway: Hmc1Gateway;
  hyperbotClient: HyperbotClient;
  bridge: ConversationBridge;
  fileService: FileService;
  interactionBridge: InteractionBridge;
  pushService: PushService;
  connectorBridge: ConnectorBridge;
  deviceBridge: DeviceBridge;
  port: number;
  host: string;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  const statusText =
    statusCode === 401
      ? "Unauthorized"
      : statusCode === 404
        ? "Not Found"
        : statusCode === 503
          ? "Service Unavailable"
          : "Bad Request";
  const body = JSON.stringify({ error: reason });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "Connection: close\r\n\r\n" +
      body,
  );
  socket.destroy();
}

export function createAdapterServer(options: AdapterServerOptions): {
  server: http.Server;
  wss: WebSocketServer;
  upstream: HyperbotUpstream;
  activation: ActivationManager;
  store: AdapterStore;
  gateway: Hmc1Gateway;
  hyperbotClient: HyperbotClient;
  bridge: ConversationBridge;
  fileService: FileService;
  interactionBridge: InteractionBridge;
  pushService: PushService;
  connectorBridge: ConnectorBridge;
  deviceBridge: DeviceBridge;
  start: () => Promise<RunningAdapterServer>;
} {
  const { config } = options;
  const upstream =
    options.upstream ??
    new HyperbotUpstream({
      apiUrl: config.hyperbot.apiUrl,
      healthPath: config.hyperbot.healthPath,
      workspaceDir: config.workspaceDir,
      startCommand: config.hyperbot.startCommand,
      readyTimeoutMs: config.hyperbot.readyTimeoutMs,
      readyPollIntervalMs: config.hyperbot.readyPollIntervalMs,
    });

  const activation =
    options.activation ??
    new ActivationManager({
      config,
      upstream,
      onRenewalError: (err) => {
        background.stop();
        const account = activation.getSnapshot().accountId;
        if (account && err instanceof ActivationAuthError) gateway.revokeAccount(account);
        else gateway.closeAll(1013, "credential_unavailable");
      },
    });

  const store =
    options.store ??
    new AdapterStore(
      config.adapterStateDir === ":memory:"
        ? ":memory:"
        : path.join(config.adapterStateDir, "adapter.sqlite"),
    );

  const gateway = options.gateway ?? new Hmc1Gateway({ store });
  const hyperbotClient =
    options.hyperbotClient ??
    new HyperbotClient({
      apiUrl: config.hyperbot.apiUrl,
      apiToken: config.hyperbot.apiToken,
      initialPersonalCapture: config.hyperbot.initialPersonalCapture,
      initialHomeLabel: config.hyperbot.initialHomeLabel,
      initialTools: config.hyperbot.initialTools,
      homeBinding: store,
    });
  if (config.diagnostics) registerDiagnostics(gateway,hyperbotClient);
  const bridge = new ConversationBridge(gateway, hyperbotClient);
  const pushService = new PushService({
    workspaceDir: config.workspaceDir,
    workspaceId: config.workspaceId,
    pushOrigin: config.pushOrigin,
    allowInsecureLocalhost: config.allowInsecurePushLocalhost,
    gateway,
    getWorkloadToken: () => activation.getActiveWorkloadToken(),
  });
  const interactionBridge = new InteractionBridge({
    gateway,
    hyperbot: hyperbotClient,
    onActionOpened: (accountId, card) => {
      void pushService.sendPush(accountId, {
        dedupKey: `interaction_open:${card.interaction_id}`,
        kind: "interaction_needed",
        title: "Action required",
        body: card.text.slice(0, 120),
        target: { kind: "interaction", id: card.interaction_id },
      });
    },
  });
  bridge.setInteractionBridge(interactionBridge);
  const completed: Parameters<ConversationBridge["setOnRunCompleted"]>[0] = (accountId, info) => {
    if (info.outcome === "completed") {
      void pushService.sendPush(accountId, {
        dedupKey: `run_completed:${info.runId}`,
        kind: "run_completed",
        title: "Reply ready",
        body: "Your assistant finished replying.",
        target: info.taskId ? { kind: "task", id: info.taskId } : {kind:"home"},
      });
    }
  };
  bridge.setOnRunCompleted(completed);
  const background = new BackgroundFeed(gateway,hyperbotClient,interactionBridge,bridge.directory,
    (account_id,run_id)=>bridge.collectOutputs({account_id,run_id}),
    (account,runId,messageId)=>completed(account,{runId,messageId,taskId:"task-"+runId,outcome:"completed"}),
    account=>bridge.dispatchingHome(account));
  const connectorBridge = new ConnectorBridge({
    gateway,
    enabledProviders: config.enabledConnectorProviders,
    oauthCallbackUrl: config.oauthCallbackUrl,
  });
  const deviceBridge = new DeviceBridge(gateway);
  if(config.deviceSocket) bridge.deviceTools=new DeviceTools(hyperbotClient,deviceBridge);
  const fileService = new FileService({
    workspaceDir: config.workspaceDir,
    store,
    gateway,
  });
  bridge.setFileResolver(fileService);

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    if (req.method === "GET" && pathname === "/health/ingress") {
      const snap = activation.getSnapshot();
      sendJson(res, 200, {
        status: "ok",
        stage: snap.stage,
        mode: snap.mode,
      });
      return;
    }

    if (req.method === "GET" && pathname === "/health/ready") {
      const snap = activation.getSnapshot();
      if (!activation.isReady) {
        sendJson(res, 503, {
          status: "not_ready",
          stage: snap.stage,
          mode: snap.mode,
        });
        return;
      }
      const upstreamOk = await upstream.checkReady();
      if (!upstreamOk) {
        sendJson(res, 503, {
          status: "not_ready",
          reason: "hyperbot_upstream_unavailable",
          stage: snap.stage,
        });
        return;
      }
      sendJson(res, 200, {
        status: "ready",
        mode: snap.mode,
        account_id: snap.accountId,
        model_revision: snap.modelRevision,
      });
      return;
    }

    if (!activation.isReady) {
      sendJson(res, 503, { error: "sandbox_not_ready" });
      return;
    }

    let accountId: string;
    try {
      accountId = await activation.authorizeHttp(req.headers.authorization);
    } catch (error) {
      sendJson(res, error instanceof ActivationAuthError ? 401 : 503, {error:"authorization_failed"});
      return;
    }
    if (await fileService.handleHttpRequest(req, res, pathname, accountId)) {
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (!WS_PATHS.has(pathname)) {
      rejectUpgrade(socket, 404, "unknown_websocket_path");
      return;
    }

    void activation
      .authorizeUpgrade(req.headers.authorization)
      .then((ctx) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
          gateway.attachSocket(ws, ctx.accountId);
          background.start(ctx.accountId);
          void bridge.reconcilePendingReplies(ctx.accountId).catch(() => {});
          options.onWebSocketConnection?.(ws, req, ctx);
        });
      })
      .catch((err: unknown) => {
        if (err instanceof ActivationAuthError) {
          rejectUpgrade(socket, 401, err.message);
        } else if (err instanceof ActivationTransientError) {
          rejectUpgrade(socket, 503, err.message);
        } else {
          rejectUpgrade(socket, 503, "activation_failed");
        }
      });
  });

  const start = async (): Promise<RunningAdapterServer> => {
    await hyperbotClient.loadSdk(config.hyperbot.sdkPath);
    const closeTools=config.deviceSocket ? await bridge.deviceTools?.listen(config.deviceSocket) : undefined;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    if (!config.twoStageActivation) {
      await activation.activateStatic();
      background.start("local-dev");
      void bridge.reconcilePendingReplies().catch(() => {});
    }

    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : config.port;

    let draining: Promise<void> | undefined;
    const close = (): Promise<void> => draining ??= (async () => {
      background.stop();
      interactionBridge.close();
      bridge.close();
      activation.close();
      gateway.closeAll(1012, "service_restart");
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeTools?.();
      deviceBridge.close();
      pushService.close();
      fileService.close();
      store.close();
      await upstream.stop();
    })();

    return {
      server,
      wss,
      upstream,
      activation,
      store,
      gateway,
      hyperbotClient,
      bridge,
      fileService,
      interactionBridge,
      pushService,
      connectorBridge,
      deviceBridge,
      port: actualPort,
      host: config.host,
      close,
    };
  };

  return { server, wss, upstream, activation, store, gateway, hyperbotClient, bridge, fileService, interactionBridge, pushService, connectorBridge, deviceBridge, start };
}
