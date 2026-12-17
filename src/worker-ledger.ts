import { ResponseSchema } from './provider.js';
import type { TraceStore } from './trace.js';

export function workerUsage(ledger: TraceStore, taskId: string) {
  const total = { tokens: 0, cost: 0 };
  for (const event of ledger.billingEvents(taskId)) {
    const data = JSON.parse(event.payload) as {
      response?: unknown;
      usage?: unknown;
    };
    const usage =
      event.kind === 'llm'
        ? ResponseSchema.parse(data.response).usage
        : data.usage !== undefined
          ? ResponseSchema.shape.usage.parse(data.usage)
          : undefined;
    if (usage) {
      total.tokens += usage.tokens;
      total.cost += usage.cost;
    }
  }
  return total;
}
