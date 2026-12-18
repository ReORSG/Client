use reorsg_client::{assets::plist, presentation::atlas};
use serde_json::json;

fn binary(object: &[u8]) -> Vec<u8> {
    binary_objects(&[object])
}

fn binary_objects(objects: &[&[u8]]) -> Vec<u8> {
    let mut bytes = b"bplist00".to_vec();
    let offsets: Vec<_> = objects
        .iter()
        .map(|object| {
            let offset = u8::try_from(bytes.len()).unwrap();
            bytes.extend_from_slice(object);
            offset
        })
        .collect();
    let table = bytes.len();
    bytes.extend(offsets);
    let trailer = bytes.len();
    bytes.resize(trailer + 32, 0);
    bytes[trailer + 6] = 1;
    bytes[trailer + 7] = 1;
    bytes[trailer + 15] = u8::try_from(objects.len()).unwrap();
    bytes[trailer + 24..].copy_from_slice(&(table as u64).to_be_bytes());
    bytes
}
#[test]
fn binary_scalars_and_cycles_are_checked() {
    assert_eq!(plist::binary(&binary(b"\x51a")).unwrap(), json!("a"));
    assert_eq!(
        plist::binary(&binary(&[0x13, 255, 255, 255, 255, 255, 255, 255, 255])).unwrap(),
        json!(-1)
    );
    assert_eq!(
        plist::binary(&binary(&[0x61, 0x30, 0x42])).unwrap(),
        json!("あ")
    );
    assert!(plist::binary(&binary(&[0xa1, 0])).is_err());
    assert!(plist::binary(&binary(&[0x5f, 0x1f])).is_err());
    assert_eq!(
        plist::binary(&binary_objects(&[&[0xa2, 1, 1], &[0x42, 1, 255]])).unwrap(),
        json!([[1, 255], [1, 255]])
    );
}
#[test]
fn xml_dictionary_and_base64_preserve_binary_data() {
    let key = json!({"tag":"key","text":"image","children":[]});
    let value = json!({"tag":"data","text":" AAEC /w== ","children":[]});
    let tree = json!({"tag":"dict","children":[key,value]});
    assert_eq!(
        plist::xml_tree(&tree).unwrap(),
        json!({"image":[0,1,2,255]})
    );
    assert!(plist::xml_tree(&json!({"tag":"dict","children":[key,value,key,value]})).is_err());
    let number = json!({"tag":"integer","text":"0x10","children":[]});
    let flag = json!({"tag":"true","children":[]});
    assert_eq!(
        plist::xml_tree(&json!({"tag":"array","children":[number,flag]})).unwrap(),
        json!([16.0, true])
    );
    assert!(plist::xml_tree(&json!({"tag":"string","text":"value","children":[flag]})).is_err());
    for invalid in ["A", "AA=", "====", "AA!A"] {
        assert!(plist::base64(invalid).is_err());
    }
}
#[test]
fn rotated_atlas_trim_preserves_source_and_restored_dimensions() {
    let frames=atlas::frames(&json!({"hero":{"frameRect":"{{10,20},{8,4}}","rotated":true,"sourceSize":"{10,12}","offset":"{1,-2}"}})).unwrap();
    let g = &frames[0][1];
    assert_eq!(g["sw"], json!(8.0));
    assert_eq!(g["sh"], json!(4.0));
    assert_eq!(g["tw"], json!(4.0));
    assert_eq!(g["th"], json!(8.0));
    assert_eq!(g["ox"], json!(4.0));
    assert_eq!(g["oy"], json!(4.0));
    assert!(atlas::frames(&json!({"hero":{"frame":"{0,0,10,10}","sourceSize":"{5,5}"}})).is_err());
}
