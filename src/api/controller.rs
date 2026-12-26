use super::session::result;
use crate::serialization::value::MAX_SAFE_INTEGER;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Controller {
    serial: u64,
    cache: BTreeMap<String, Value>,
    reads: BTreeMap<String, Value>,
    operations: BTreeMap<String, Value>,
    history: BTreeMap<u64, Value>,
}

fn target(operation: &Value, method: &str, input: &Value) -> Result<(), &'static str> {
    let original = &operation["input"];
    let allowed: &[&str] = if original.get("guild_battle_id").is_some() {
        if input.get("guild_battle_id") != original.get("guild_battle_id") {
            return Err("battle_target_mismatch");
        }
        &["GetGuildBattleStatus", "GetGuildBattleResult"]
    } else {
        match operation["method"].as_str().unwrap_or_default() {
            "UpdateArenaParty" => &["GetArenaParty"],
            "UpdateGuildBattleParty" => &["GetGuildBattleParty"],
            "SendFriendRequest" | "RespondFriendRequest" | "RemoveFriend" => {
                &["ListFriends", "ListNotifications"]
            }
            _ if original.get("guild_id").is_some() => {
                if input.get("guild_id") != original.get("guild_id") {
                    return Err("guild_target_mismatch");
                }
                &["GetGuildDetail"]
            }
            "CreateGuild" => &["GetInitialGuildStatus"],
            _ => &[],
        }
    };
    if allowed.contains(&method) {
        Ok(())
    } else {
        Err("result_query_contract_pending")
    }
}

fn stale(response: &Value) -> Value {
    let mut failure = result(Err("stale_response"));
    failure["sent"] = response
        .get("sent")
        .filter(|v| !v.is_null())
        .unwrap_or(&response["ok"])
        .clone();
    failure
}

impl Controller {
    pub fn cached(&self, key: &str) -> Value {
        self.cache.get(key).cloned().unwrap_or(Value::Null)
    }
    pub fn operation(&self, key: &str) -> Value {
        self.operations.get(key).cloned().unwrap_or(Value::Null)
    }
    pub fn history(&self) -> Value {
        json!(self.history.values().collect::<Vec<_>>())
    }
    pub fn invalidate(&mut self) {
        self.cache.clear();
        self.reads.clear();
        self.operations.clear();
        self.history.clear();
    }
    fn next(&mut self) -> Result<u64, &'static str> {
        self.serial = self
            .serial
            .checked_add(1)
            .filter(|n| *n <= MAX_SAFE_INTEGER)
            .ok_or("request_epoch_exhausted")?;
        Ok(self.serial)
    }
    pub fn begin_read(
        &mut self,
        key: &str,
        method: &str,
        input: Value,
        principal: &Value,
    ) -> Result<u64, &'static str> {
        let epoch = self.next()?;
        self.reads.insert(key.to_owned(),json!({"principal_epoch":principal["principal_epoch"],"player_id":principal["player_id"],"request_epoch":epoch,"method":method,"input":input}));
        Ok(epoch)
    }
    pub fn finish_read(&mut self, key: &str, epoch: u64, response: Value, current: bool) -> Value {
        let Some(request) = self.reads.get(key).filter(|r| r["request_epoch"] == epoch) else {
            return stale(&response);
        };
        if !current {
            return stale(&response);
        }
        if response["ok"] == true {
            let mut snapshot = request.clone();
            snapshot["value"] = response["value"].clone();
            self.cache.insert(key.to_owned(), snapshot);
        }
        response
    }
    pub fn end_read(&mut self, key: &str, epoch: u64) {
        if self
            .reads
            .get(key)
            .is_some_and(|r| r["request_epoch"] == epoch)
        {
            self.reads.remove(key);
        }
    }
    pub fn can_change(&self, key: &str) -> Result<(), &'static str> {
        if self.operations.get(key).is_some_and(|o| {
            matches!(
                o["outcome"].as_str(),
                Some("pending" | "unknown_outcome" | "resynchronizing")
            ) && o["screen_resynchronized"] != true
        }) {
            Err("operation_blocked")
        } else {
            Ok(())
        }
    }
    pub fn begin_change(
        &mut self,
        key: &str,
        method: &str,
        input: Value,
        principal: &Value,
    ) -> Result<u64, &'static str> {
        self.can_change(key)?;
        let epoch = self.next()?;
        let operation = json!({"method":method,"input":input,"principal_epoch":principal["principal_epoch"],"player_id":principal["player_id"],"request_epoch":epoch,"request_sequence":input["request_sequence"],"snapshot_epoch":self.cached(key)["request_epoch"],"outcome":"pending","screen_resynchronized":false});
        if let Some(prior) = self.operations.insert(key.to_owned(), operation)
            && let Some(prior_epoch) = prior["request_epoch"].as_u64()
        {
            self.history.insert(prior_epoch, prior);
        }
        Ok(epoch)
    }
    pub fn finish_change(
        &mut self,
        key: &str,
        epoch: u64,
        response: Value,
        current: bool,
    ) -> Value {
        let Some(operation) = self
            .operations
            .get_mut(key)
            .filter(|o| o["request_epoch"] == epoch)
        else {
            return stale(&response);
        };
        if !current {
            return stale(&response);
        }
        if response["ok"] == true {
            operation["outcome"] = json!("confirmed_success");
            operation["value"] = response["value"].clone();
        } else if response["sent"] != true {
            self.operations.remove(key);
        } else {
            // Network, 5xx, and malformed responses can follow a committed mutation.
            let rejected = response["kind"] == "http_error"
                && response["status"]
                    .as_u64()
                    .is_some_and(|s| (400..500).contains(&s));
            operation["outcome"] = json!(if rejected {
                "confirmed_rejected"
            } else {
                "unknown_outcome"
            });
            operation["error"] = json!({"kind":response["kind"],"status":response["status"],"detail":response["detail"]});
        }
        response
    }
    pub fn begin_sync(
        &mut self,
        key: &str,
        method: &str,
        input: &Value,
    ) -> Result<Value, &'static str> {
        let operation = self
            .operations
            .get_mut(key)
            .filter(|o| o["outcome"] == "unknown_outcome")
            .ok_or("no_uncertain_operation")?;
        target(operation, method, input)?;
        operation["outcome"] = json!("resynchronizing");
        Ok(operation["request_epoch"].clone())
    }
    pub fn finish_sync(&mut self, key: &str, epoch: u64, response: Value) -> Value {
        let Some(operation) = self
            .operations
            .get_mut(key)
            .filter(|o| o["request_epoch"] == epoch)
        else {
            return result(Err("stale_response"));
        };
        // A current snapshot restores the screen without proving mutation success.
        operation["outcome"] = json!("unknown_outcome");
        operation["screen_resynchronized"] = response["ok"].clone();
        response
    }
}
