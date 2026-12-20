use flows_kernel::filter::{
    FilterError, FilterNode, MAX_FILTER_DEPTH, MAX_FILTER_NODES, evaluate_filter, parse_filter,
    validate_filter, validate_filter_raw,
};
use proptest::prelude::*;
use serde::Deserialize;
use serde_json::{Value, json};

fn quantified(op: &str, predicate: &Value) -> Value {
    json!({"op":op, "path":"items", "where":predicate})
}

proptest! {
    #[test]
    fn quantifier_duality(xs in prop::collection::vec(any::<i8>(), 1..96), cutoff in any::<i8>()) {
        let ctx = json!({"items":xs.iter().map(|x| json!({"score":x})).collect::<Vec<_>>()});
        let predicate = json!({"op":"gte","path":"score","value":cutoff});
        let negated = json!({"op":"not","child":predicate});
        let test = |op, p: &Value| evaluate_filter(&parse_filter(&quantified(op,p)).unwrap(), &ctx).unwrap();
        prop_assert_eq!(test("any", &predicate), !test("none", &predicate));
        prop_assert_eq!(test("all", &predicate), !test("any", &negated));
        prop_assert_eq!(test("any", &predicate), xs.iter().any(|x| *x >= cutoff));
    }

    #[test]
    fn quantifiers_count_toward_depth(ops in prop::collection::vec(0..3usize, 0..24)) {
        let mut node = json!({"op":"exists","path":"x","value":true});
        for &i in &ops {
            node = quantified(["any","all","none"][i], &node);
        }
        let expected = if ops.len() < MAX_FILTER_DEPTH { Ok(()) } else { Err(FilterError::Depth) };
        prop_assert_eq!(validate_filter_raw(&node), expected.clone());
        let typed = FilterNode::deserialize(&node).unwrap();
        prop_assert_eq!(validate_filter(&typed), expected);
    }

    #[test]
    fn quantifiers_count_toward_node_budget(width in 1..=32usize) {
        let leaf = json!({"op":"eq","path":"x","value":1});
        let branch = quantified("all", &leaf);
        // One conjunction, one negation, and one quantifier plus leaf per branch.
        let mut children = vec![branch; width];
        children[0] = json!({"op":"not","child":children[0]});
        let node = json!({"op":"and","children":children});
        let expected = if 2 + 2*width <= MAX_FILTER_NODES { Ok(()) } else { Err(FilterError::Nodes) };
        prop_assert_eq!(validate_filter_raw(&node), expected.clone());
        let typed = FilterNode::deserialize(&node).unwrap();
        prop_assert_eq!(validate_filter(&typed), expected);
    }
}
