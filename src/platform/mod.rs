mod api;
mod data;
mod media;
mod scene;

fn response(result: Result<serde_json::Value, String>) -> String {
    match result {
        Ok(value) => serde_json::json!({"ok":true,"value":value}),
        Err(error) => serde_json::json!({"ok":false,"error":error}),
    }
    .to_string()
}
