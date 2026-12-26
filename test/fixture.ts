import { Hmc1Gateway, type Hmc1Session, type MethodHandler } from "../src/hmc1/transport.js";
import { ConversationBridge } from "../src/hmc1/conversation-bridge.js";
import { AdapterStore } from "../src/store/sqlite-store.js";
import { HyperbotClient } from "../src/hyperbot/client.js";

class Gateway extends Hmc1Gateway {
  override registerMethod(name: string, handler: MethodHandler) {
    super.registerMethod(name, handler);
    (this.handlers ??= new Map()).set(name, handler);
  }
  declare handlers: Map<string, MethodHandler>;
}

export function fixture(file = ":memory:", upstream?: typeof fetch) {
  const store = new AdapterStore(file);
  const gateway = new Gateway({store});
  let serial = 0;
  const keys: string[] = [];
  const targets: string[] = [];
  const client = new HyperbotClient({apiUrl: "http://local", fetchImpl: upstream ?? (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/bots") return Response.json([{id:"default",name:"Beebou"},{id:"worker",name:"Research"}]);
    if (url.pathname === "/v1/conversations") {
      const key = new Headers(init?.headers).get("idempotency-key")!;
      keys.push(key);
      return Response.json({id:key,botId:JSON.parse(String(init?.body)).botId});
    }
    if (url.pathname.endsWith("/messages")) {
      targets.push(url.pathname.split("/")[3]!);
      const id = crypto.randomUUID();
      return Response.json({message:{id}, runs:[{id:"r-"+id,state:"running"}]});
    }
    return new Response(null, {status:404});
  })});
  const terminal: Array<() => void> = [];
  client.streamRunEvents = async (id, opts) => {
    terminal.push(() => opts.onReconcileRun?.({id,state:"succeeded",output:"Done"}));
  };
  const bridge = new ConversationBridge(gateway, client);
  const rpc = async (method: string, params: Record<string,unknown>, accountId="a"): Promise<any> =>
    gateway.handlers.get(method)!(params, {accountId} as Hmc1Session);
  const send = (extra = {}) => rpc("message.send",{text:"test " + ++serial, operation_id:crypto.randomUUID(),...extra});
  return {rpc,send,targets,keys,client,store,gateway,bridge,terminal,close(){bridge.close();store.close();}};
}
