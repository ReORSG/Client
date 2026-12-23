use reorsg_client::quest::data::SkillMapping;
use std::collections::BTreeSet;

#[test]
fn standalone_uf_keeps_its_slot_and_uses_common_eligibility() {
    let mapping: SkillMapping = serde_json::from_str(r#"{"skill1_id":0,"skill2_id":7}"#).unwrap();
    mapping.validate(&BTreeSet::from([7])).unwrap();
    assert_eq!(mapping.gauge_limit(), 100);
    assert_eq!(mapping.select(99, |_| true), None);
    assert_eq!(mapping.select(100, |id| id == 7), Some(7));
    assert_eq!(mapping.select(100, |_| false), None);
    assert!(
        serde_json::from_str::<SkillMapping>(
            r#"{"skill1_id":0,"skill2_id":7,"skill2_condition_id":3}"#
        )
        .is_err()
    );
}

#[test]
fn dual_skills_prioritize_uf_only_at_full_gauge_and_fall_back_when_ineligible() {
    let mapping = SkillMapping {
        skill1_id: Some(4),
        skill2_id: Some(7),
    };
    assert_eq!(mapping.gauge_limit(), 200);
    assert_eq!(mapping.select(100, |_| true), Some(4));
    assert_eq!(mapping.select(200, |_| true), Some(7));
    assert_eq!(mapping.select(200, |id| id == 4), Some(4));
    assert_eq!(mapping.select(200, |_| false), None);
    assert!(
        SkillMapping {
            skill1_id: Some(4),
            skill2_id: Some(4)
        }
        .validate(&BTreeSet::from([4]))
        .is_err()
    );
}
