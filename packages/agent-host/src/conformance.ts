import type { AgentEvent, TurnItem } from "@harness/protocol";

/**
 * Rules every adapter's event stream must follow, whatever the agent. Run on
 * recorded sessions replayed through an adapter, and on live smoke runs.
 * Returns a list of violations; empty means conformant.
 */
export function checkEventStream(events: ReadonlyArray<AgentEvent>): string[] {
  const violations: string[] = [];
  const openTurns = new Set<string>();
  const endedTurns = new Set<string>();
  const items = new Map<string, TurnItem>();
  const pendingRequests = new Map<string, string>(); // request id -> turn id
  const deltaItems = new Set<string>();

  events.forEach((event, index) => {
    const at = `event ${index} (${event.type})`;
    switch (event.type) {
      case "turn.started":
        if (openTurns.has(event.turnId) || endedTurns.has(event.turnId)) {
          violations.push(`${at}: turn ${event.turnId} started twice`);
        }
        openTurns.add(event.turnId);
        break;
      case "turn.ended":
        if (!openTurns.has(event.turnId)) {
          violations.push(`${at}: turn ${event.turnId} ended without starting`);
        }
        openTurns.delete(event.turnId);
        endedTurns.add(event.turnId);
        if (event.status === "failed" && event.failure === undefined) {
          violations.push(`${at}: failed turn ${event.turnId} has no failure`);
        }
        for (const [requestId, turnId] of pendingRequests) {
          if (turnId === event.turnId) violations.push(`${at}: request ${requestId} still pending at turn end`);
        }
        for (const item of items.values()) {
          if (item.turnId === event.turnId && item.status === "in-progress") {
            violations.push(`${at}: item ${item.id} still in progress at turn end`);
          }
        }
        break;
      case "item.updated": {
        const { item } = event;
        const previous = items.get(item.id);
        if (previous && previous.kind !== item.kind) {
          violations.push(`${at}: item ${item.id} changed kind from ${previous.kind} to ${item.kind}`);
        }
        if (previous && previous.turnId !== item.turnId) {
          violations.push(`${at}: item ${item.id} moved from turn ${previous.turnId} to ${item.turnId}`);
        }
        if (previous && previous.status !== "in-progress" && item.status === "in-progress") {
          violations.push(`${at}: item ${item.id} went back to in-progress`);
        }
        if (!openTurns.has(item.turnId) && item.kind !== "user-message") {
          violations.push(`${at}: item ${item.id} updated outside an open turn ${item.turnId}`);
        }
        items.set(item.id, item);
        break;
      }
      case "output.delta":
        if (!items.has(event.itemId)) {
          violations.push(`${at}: delta for unknown item ${event.itemId}`);
        }
        deltaItems.add(event.itemId);
        break;
      case "request.updated": {
        const { request } = event;
        if (request.kind === "approval" && !request.options.includes("decline")) {
          violations.push(`${at}: approval ${request.id} cannot be declined`);
        }
        if (request.status === "pending") pendingRequests.set(request.id, request.turnId);
        else pendingRequests.delete(request.id);
        break;
      }
      default:
        break;
    }
  });

  for (const turnId of openTurns) violations.push(`turn ${turnId} never ended`);
  for (const itemId of deltaItems) {
    const item = items.get(itemId);
    if (item?.status === "in-progress") violations.push(`item ${itemId} received deltas but never finished`);
  }
  return violations;
}
