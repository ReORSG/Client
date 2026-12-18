use serde_json::{Value, json};

const LIFETIME_MS: f64 = 300_000.0;
pub fn pending(
    saved: &str,
    state: &Value,
    client: &Value,
    api: &Value,
    now: &Value,
) -> Result<Value, &'static str> {
    let saved: Value =
        serde_json::from_str(saved).map_err(|_| "invalid_authentication_callback")?;
    let invalid = "expired_or_mismatched_authentication_state";
    let created = saved["created_at"].as_f64().ok_or(invalid)?;
    let now = now.as_f64().ok_or(invalid)?;
    // Pending authorization age = current wall-clock milliseconds - persisted creation time.
    let age = now - created;
    let verifier = saved["verifier"].as_str().ok_or(invalid)?;
    if !age.is_finite()
        || !(0.0..LIFETIME_MS).contains(&age)
        || saved["state"] != *state
        || saved["client_origin"] != *client
        || saved["public_api_origin"] != *api
        || verifier.len() != 43
        || !verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(invalid);
    }
    Ok(json!(verifier))
}
pub fn dispatch(method: &str, a: &Value) -> Result<Value, &'static str> {
    match method {
        "destination" => {
            if a[0]["origin"] != a[1]
                || a[0]["pathname"] != "/auth/authorize"
                || a[0]["username"] != ""
                || a[0]["password"] != ""
                || a[0]["hash"] != ""
            {
                return Err("invalid_authorization_destination");
            }
            Ok(a[0]["href"].clone())
        }
        "pending" => pending(
            a[0].as_str().ok_or("invalid_authentication_callback")?,
            &a[1],
            &a[2],
            &a[3],
            &a[4],
        ),
        "request" => {
            let code = a[0]
                .as_array()
                .filter(|a| a.len() == 32 && a.iter().all(|v| v.as_u64().is_some_and(|v| v <= 255)))
                .ok_or("invalid_authorization_code")?;
            Ok(
                json!({"authorization_code":code,"redirect_uri":format!("{}/auth/callback/",a[1].as_str().ok_or("invalid_api_origin")?),"code_verifier":a[2]}),
            )
        }
        _ => Err("unknown_authorization_operation"),
    }
}
