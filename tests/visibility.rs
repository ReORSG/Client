use reorsg_client::ui::visibility::evaluate;
use serde_json::json;

#[test]
fn active_toggles_control_groups_and_overrides_break_dependencies() {
    let mut input = json!({"models":{
        "toggle":{"kind":"toggle button","on":false,"data":{"events":[{"type":"show_scroll_group","group":"items"}]}},
        "item":{"kind":"image","group":"items","data":{}}
    },"groups":["items"],"overrides":{}});
    assert_eq!(
        evaluate(&input).unwrap()["groupVisibility"],
        json!([["items", false]])
    );
    input["models"]["toggle"]["on"] = json!(true);
    assert_eq!(
        evaluate(&input).unwrap()["visible"][0],
        json!(["item", true])
    );
    input["models"]["toggle"]["group"] = json!("items");
    assert_eq!(
        evaluate(&input).unwrap()["groupVisibility"],
        json!([["items", false]])
    );
    input["overrides"]["items"] = json!(true);
    assert_eq!(
        evaluate(&input).unwrap()["visible"][0],
        json!(["item", true])
    );

    input["models"]["toggle"]["data"]["events"] = json!([
        {"type":"show_scroll_group","group":"items"},
        {"type":"show_existing","target":"item"}
    ]);
    input["models"]["other"] = json!({"kind":"toggle button","on":true,"data":{"events":[
        {"type":"show_existing","target":"item"}
    ]}});
    input["models"]["toggle"]["on"] = json!(false);
    assert_eq!(
        evaluate(&input).unwrap()["visible"][0],
        json!(["item", true])
    );
    input["models"]["other"]["data"]["events"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"hide","target":"item"}));
    assert_eq!(
        evaluate(&input).unwrap()["visible"][0],
        json!(["item", false])
    );
    input["models"]["toggle"]["data"]["events"][1]["target"] = json!("other");
    input["models"]["other"]["data"]["events"][0]["target"] = json!("toggle");
    input["models"]["toggle"]["on"] = json!(true);
    assert_eq!(
        evaluate(&input).unwrap()["visible"],
        json!([["item", true], ["other", false], ["toggle", false]])
    );
}
