import { object, ORDER_ID } from "./order-auth.js";
import type { OrderStore } from "./order-oss.js";

export const reconciliationPrefix = "reconciliation-v1";
export const reconciliationQueue = `${reconciliationPrefix}/queue/`;
export type ReconciliationJob = { analysisId: string; owner: string; due: number; attempt: number };
const delays = [5, 15, 60, 240, 720].map(minutes => minutes * 60000);
export const retryDelay = (attempt: number) => delays[attempt];
export function reconciliationJobPath(job: ReconciliationJob) {
  return `${reconciliationQueue}${job.due}-${job.analysisId}-${job.attempt}.json`;
}
export function readReconciliationJob(value: unknown): ReconciliationJob | undefined {
  if (!object(value) || typeof value.analysisId !== "string" || !ORDER_ID.test(value.analysisId) ||
    typeof value.owner !== "string" || !/^[a-f0-9]{64}$/.test(value.owner) ||
    typeof value.due !== "number" || !Number.isSafeInteger(value.due) || !/^\d{13}$/.test(String(value.due)) ||
    typeof value.attempt !== "number" || !Number.isInteger(value.attempt) || value.attempt < 0 || value.attempt > delays.length) return;
  return { analysisId: value.analysisId, owner: value.owner, due: value.due, attempt: value.attempt };
}
export async function enqueueTradeReconciliation(store: Pick<OrderStore, "create">, trade: { analysisId: string; owner: string }, at: number) {
  const job: ReconciliationJob = { analysisId: trade.analysisId, owner: trade.owner, due: Math.floor(at / 60000) * 60000 + 120000, attempt: 0 };
  return store.create(reconciliationJobPath(job), job);
}
