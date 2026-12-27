import type { Hmc1Gateway } from "./transport.js";
import type { Receipt } from "./types.js";
import { Hmc1ProtocolError, isLowercaseUuidV4 } from "./validation.js";

export function documentOperation(gateway:Hmc1Gateway,account:string,method:"report.change"|"plan.complete",
  params:Record<string,unknown>,apply:()=>Record<string,unknown>):Receipt {
  const operation_id=params.operation_id;
  if (!isLowercaseUuidV4(operation_id)) throw new Hmc1ProtocolError("INVALID_ARGUMENT","Invalid operation ID");
  const {store}=gateway;
  return store.transaction(()=>{
    const begin=store.beginOperation(account,operation_id,method,params);
    if (begin.kind==="conflict") throw new Hmc1ProtocolError("CONFLICT","Operation ID reused");
    if (begin.kind==="replay") return begin.receipt;
    let receipt:Receipt;
    try {
      receipt={operation_id,method,status:"accepted",effect:apply()};
    } catch (error) {
      if (!(error instanceof Hmc1ProtocolError)) throw error;
      receipt={operation_id,method,status:"rejected",error:error.fault};
    }
    store.saveOperationReceipt(account,receipt);
    if (receipt.status==="accepted") gateway.emitStateChanged(account);
    return receipt;
  });
}
