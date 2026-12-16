import {boundary, fail, ok} from "../../shared/io.js";
import {reportError} from "../../shared/error-log.js";
import {acquireQuestLease, expiredRewardAction} from "./quest-storage.js";
import {generation} from "../../data/storage/offline-store.js";

export async function updateQuestReward(runId, acknowledge, confirmedRecovery = null, current = () => true,
  expectedGeneration) {
  if (!current()) return expiredRewardAction();
  const acquired = await acquireQuestLease();
  if (!acquired.ok) return acquired;
  const storage = acquired.value;
  const attempt = await boundary(async () => {
    if (expectedGeneration !== undefined && await generation() !== expectedGeneration)
      return expiredRewardAction();
    if (!current()) return expiredRewardAction();
    return updateWhileLocked(storage, runId, acknowledge, confirmedRecovery, current);
  });
  const result = attempt.ok ? attempt.value : attempt;
  const released = await boundary(() => storage.release());
  if (!released.ok) {
    reportError("QUEST_REWARD_LOCK_RELEASE_FAILED", {
      component:"quest", operation:"release_quest_reward_lock", exception:released.exception,
      detail:{run_id:runId},
    });
    if (current()) {
      return result.ok ? ok({...result.value, questCleanupError:released.error})
        : {...result, exception:result.exception, questCleanupError:released.error};
    }
  }
  return current() ? result : expiredRewardAction();
}

async function updateWhileLocked(storage, runId, acknowledge, confirmedRecovery, current) {
  const recovery = await storage.readPendingReward();
  if (!current()) return expiredRewardAction();
  if (!recovery.ok) return recovery;
  if (recovery.value?.result.quest_run_id !== runId) {
    const applied = await storage.readAppliedReward(runId, acknowledge);
    if (!applied.ok || !acknowledge || recovery.value !== null || !current()) return applied;
    return verifyRewardCleanup(storage, runId, applied);
  }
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
  return verifyRewardCleanup(storage, runId, updated);
}

async function verifyRewardCleanup(storage, runId, updated) {
  const checked = await storage.recoveryState({rewardRunId:runId});
  if (!checked.ok) {
    // The reward transaction already committed, so report the follow-up failure separately.
    reportError(checked.code ?? "QUEST_REWARD_CHECKPOINT_CLEANUP_FAILED", {
      component:"quest", operation:"verify_after_quest_reward", exception:checked.exception,
      occurrence:checked.exception ?? checked,
      detail:{...checked.logContext, diagnostic:checked.diagnostic, path:checked.path,
        quest_id:updated.value.quest_id, run_id:runId},
    });
    return ok({...updated.value, checkpointCleanupError:checked.error, checkpointCleanupReported:true});
  }
  const warning = checked.value?.result;
  return warning?.quest_run_id === runId && warning.checkpointCleanupError
    ? ok({...updated.value, checkpointCleanupError:warning.checkpointCleanupError,
    checkpointCleanupReported:warning.checkpointCleanupReported === true}) : updated;
}
