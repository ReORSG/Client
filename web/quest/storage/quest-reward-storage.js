import {fail, ok} from "../../shared/io.js";
import {acquireQuestLease, expiredRewardAction} from "./quest-storage.js";
import {generation} from "../../data/storage/offline-store.js";

export async function updateQuestReward(runId, acknowledge, confirmedRecovery = null, current = () => true,
  expectedGeneration) {
  if (!current()) return expiredRewardAction();
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  let result;
  try {
    if (expectedGeneration !== undefined && await generation() !== expectedGeneration)
      return expiredRewardAction();
    if (!current()) return expiredRewardAction();
    result = await updateWhileLocked(storage, runId, acknowledge, confirmedRecovery, current);
  } finally {
    await storage.release();
  }
  return current() ? result : expiredRewardAction();
}

async function updateWhileLocked(storage, runId, acknowledge, confirmedRecovery, current) {
  const recovery = await storage.recoveryState();
  if (!current()) return expiredRewardAction();
  if (!recovery.ok) return recovery;
  if (recovery.value.kind !== "reward" || recovery.value.result.quest_run_id !== runId)
    return storage.readAppliedReward(runId, acknowledge);
  if (!acknowledge && recovery.value.result.reward_applied !== true && confirmedRecovery === null) {
    const plan = await storage.rewardRecoveryPlan(runId);
    if (!current()) return expiredRewardAction();
    if (!plan.ok) return plan;
    if (plan.value?.read_only) return {
      ...fail(plan.value.reason), kind:"read_only_recovery",
    };
    if (plan.value !== null) return {
      ...fail("報酬を受け取るための空き容量が不足しています。"),
      kind: "capacity",
      plan: plan.value,
    };
  }
  const updated = await (acknowledge ? storage.acknowledge(runId, current)
    : confirmedRecovery === null || recovery.value.result.reward_applied === true
      ? storage.receive(runId, current)
      : storage.receiveRecovered(runId, confirmedRecovery, current));
  if (!updated.ok) return updated;
  const checked = await storage.recoveryState();
  const checkpointCleanupError = checked.ok ? checked.value?.result?.checkpointCleanupError : checked.error;
  return checkpointCleanupError ? ok({...updated.value, checkpointCleanupError,
    checkpointCleanupReported:checked.ok && checked.value?.result?.checkpointCleanupReported === true}) : updated;
}
