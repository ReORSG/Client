use crate::serialization::json::is_canonical_unsigned_decimal;
use serde_json::{Value, json};

pub fn result(value: Result<Value, &'static str>) -> Value {
    match value {
        Ok(value) => json!({"ok": true, "value": value}),
        Err(kind) => json!({"ok": false, "error": kind, "kind": kind,
            "sent": false, "status": null, "detail": null}),
    }
}

pub fn uint64(value: &Value, player: bool, nonzero: bool) -> Result<String, &'static str> {
    let text = value.as_str().ok_or("invalid_decimal_id")?;
    if !is_canonical_unsigned_decimal(text) {
        return Err("invalid_decimal_id");
    }
    let number: u64 = text.parse().map_err(|_| "id_out_of_range")?;
    if ((player || nonzero) && number == 0) || (player && number == u64::MAX) {
        return Err("id_out_of_range");
    }
    Ok(text.to_owned())
}

#[derive(Default)]
struct Identity {
    player: Option<String>,
    token: Option<String>,
}

pub struct Session {
    kind: &'static str,
    identity: Identity,
    epoch: u64,
    pending: Option<(&'static str, Identity)>,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            kind: "guest",
            identity: Identity::default(),
            epoch: 0,
            pending: None,
        }
    }
}

impl Session {
    pub fn state(&self) -> Value {
        json!({"kind": self.kind, "player_id": self.identity.player, "principal_epoch": self.epoch})
    }
    pub fn connected(&self) -> bool {
        self.kind == "player"
    }
    fn replace(&mut self, kind: &'static str, identity: Identity) {
        // Invalidate identity before JS abort callbacks observe the new epoch.
        self.epoch += 1;
        self.kind = "guest";
        self.identity = Identity::default();
        self.pending = Some((kind, identity));
    }
    pub fn begin_authentication(&mut self) {
        self.replace("authenticating", Identity::default());
    }
    pub fn complete_authentication(
        &mut self,
        epoch: f64,
        response: &Value,
    ) -> Result<(), &'static str> {
        if epoch != self.epoch as f64 || self.kind != "authenticating" {
            return Err("stale_authentication");
        }
        let player = uint64(&response["player_id"], true, false)?;
        let token = response["access_token"]
            .as_str()
            .ok_or("invalid_authentication_response")?;
        if token.is_empty() || token.contains(['\r', '\n']) {
            return Err("invalid_authentication_response");
        }
        self.replace(
            "player",
            Identity {
                player: Some(player),
                token: Some(token.to_owned()),
            },
        );
        Ok(())
    }
    pub fn disconnect(&mut self) {
        self.replace("guest", Identity::default());
    }
    pub fn finish_transition(&mut self) -> f64 {
        if let Some((kind, identity)) = self.pending.take() {
            self.kind = kind;
            self.identity = identity;
        }
        self.epoch as f64
    }
    pub fn capture(&self) -> Result<Value, &'static str> {
        if !self.connected() {
            return Err("server_connection_required");
        }
        let mut snapshot = self.state();
        snapshot["access_token"] = json!(self.identity.token);
        Ok(snapshot)
    }
    pub fn is_current(&self, snapshot: &Value) -> bool {
        if snapshot["principal_epoch"].as_u64() != Some(self.epoch) {
            return false;
        }
        match (self.identity.player.as_deref(), snapshot.get("player_id")) {
            (None, Some(Value::Null)) => true,
            (Some(player), Some(Value::String(candidate))) => candidate.as_str() == player,
            _ => false,
        }
    }
}
