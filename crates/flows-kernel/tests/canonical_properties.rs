use flows_kernel::canonical::{MAX_SAFE_INTEGER, canonicalize_json};
use proptest::prelude::*;
use serde_json::{Value, json};

fn tree() -> impl Strategy<Value = Value> {
    let leaf = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        any::<String>().prop_map(Value::String),
        (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).prop_map(Value::from),
        any::<f64>()
            .prop_filter("representable", |n| n.abs() <= MAX_SAFE_INTEGER as f64
                && n.to_bits() != (-0f64).to_bits())
            .prop_map(|f| json!(f))
    ];
    leaf.prop_recursive(5, 80, 6, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..5).prop_map(Value::Array),
            prop::collection::btree_map(any::<String>(), inner, 0..5)
                .prop_map(|m| Value::Object(m.into_iter().collect())),
        ]
    })
}

// Use collected UTF-16 keys as the oracle, independently of the streaming comparator.
fn ordered(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort_by_key(|k| k.encode_utf16().collect::<Vec<_>>());
            let pairs: Vec<_> = keys
                .iter()
                .map(|k| format!("{}:{}", json!(k), ordered(&map[*k])))
                .collect();
            format!("{{{}}}", pairs.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(ordered).collect::<Vec<_>>().join(",")
        ),
        _ => canonicalize_json(value).unwrap(),
    }
}

proptest! {
    #[test]
    fn deterministic_and_idempotent(value in tree()) {
        let bytes = canonicalize_json(&value).unwrap();
        let reparsed = serde_json::from_str(&bytes).unwrap();
        prop_assert_eq!(&bytes,&canonicalize_json(&value).unwrap());
        prop_assert_eq!(&bytes,&canonicalize_json(&reparsed).unwrap());
        prop_assert_eq!(bytes,ordered(&value));
    }
}
