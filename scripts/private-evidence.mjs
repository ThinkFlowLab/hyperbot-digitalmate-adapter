// Verification only. Inputs come from one owner's authorized SDK and mobile
// session plus the runtime's monotonic clock. Never synthesize legacy events.
export function privatePair({home, conversation, authorized, records}) {
  const unknown={confirmed:false,overlapMs:null};
  if (!home || !conversation || records.length!==2) return unknown;
  const bots=new Set(),children=new Set(),sources=new Set(),parents=new Set();
  for (const {parent,source,child,receipt,task,reply} of records) {
    if (!parent?.id || !source || !child?.id || !child.botId || !reply?.message_id ||
        parent.groupId || parent.parentRunId || child.groupId || !child.conversationId ||
        parent.conversationId!==conversation || parent.botId!==home || child.botId===home ||
        !authorized.has(child.botId) || child.parentRunId!==parent.id ||
        receipt?.receipt!==child.id || receipt.bot_id!==child.botId ||
        receipt.state!=="succeeded" || child.state!=="succeeded" || !child.output || receipt.reply!==child.output ||
        task?.run_id!==child.id || task.bee_id!==child.botId || task.source_message_id!==source ||
        task.status!=="succeeded" || parent.state!=="succeeded" ||
        reply.author!=="beebou" || reply.reply_to!==source || !parent.output || reply.text!==parent.output) return unknown;
    bots.add(child.botId);
    children.add(child.id);
    sources.add(source);
    parents.add(parent.id);
  }
  if ([bots,children,sources,parents].some(set=>set.size!==2)) return unknown;
  const spans=records.map(r=>r.interval);
  if (!spans.every((s,i)=>s?.id===records[i].child.id && Number.isFinite(s.start) &&
    Number.isFinite(s.end) && s.start<s.end)) return {confirmed:true,overlapMs:null};
  return {confirmed:true,overlapMs:Math.max(0,
    Math.min(...spans.map(s=>s.end))-Math.max(...spans.map(s=>s.start)))};
}
