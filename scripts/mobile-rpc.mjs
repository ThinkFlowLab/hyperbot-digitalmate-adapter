import { randomUUID } from "node:crypto";

export function mobileRpc(ws, method, params = {}) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(Error(method + " timed out"));
    }, 5000);
    const onMessage = bytes => {
      const frame = JSON.parse(bytes.toString());
      if (frame.id !== id || frame.type !== "response") return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      if (frame.error) reject(Error(method + " " + JSON.stringify(frame.error)));
      else resolve(frame.result);
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({type:"request", id, method, params}));
  });
}
