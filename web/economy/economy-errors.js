import {storageError} from "../shared/user-error.js";

export function explainChangedDrawQuote(result) {
  return result.code === "GACHA_QUOTE_CHANGED"
    ? {...result, userMessage:"抽選条件が変わりました。抽選を選び直して、最新の条件を確認してください。"}
    : result;
}

export function inventorySyncError(failure, message) {
  const storageFailure = failure.exception?.name === "QuotaExceededError"
    ? {...failure, kind:"storage_full"} : failure;
  return storageError(storageFailure, "GACHA_INVENTORY_SYNC_FAILED", message, failure.error, {
    component:"gacha", operation:"sync_inventory", exception:failure.exception,
    occurrence:failure.exception ?? failure,
    detail:{path:"./settings/gacha/owned_characters.json", diagnostic:failure.reason ?? failure.code},
  });
}

export function receiptReadError(failure, message) {
  return storageError(failure, "GACHA_RECEIPT_READ_FAILED", message, failure.error, {
    component:"gacha", operation:"read_receipt", exception:failure.exception,
    occurrence:failure.exception ?? failure,
    detail:{diagnostic:failure.reason ?? failure.code},
  });
}
