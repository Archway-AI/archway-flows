use flows_kernel::expr::{eval_expr, parse_expr};
use proptest::prelude::*;
use serde_json::json;

proptest! {
    #[test]
    fn arbitrary_source_is_safe_and_repeatable(source in any::<String>()) {
        let result = parse_expr(&source);
        prop_assert_eq!(&result, &parse_expr(&source));
        if let Ok(expr) = result {
            let context = json!({"trigger":{"value": 5}});
            prop_assert_eq!(eval_expr(&expr, &context), eval_expr(&expr, &context));
        }
    }

    #[test]
    fn valid_nested_calls_are_deterministic(
        value in any::<String>(),
        flag in any::<bool>(),
        index in 0u32..10_000
    ) {
        let source = format!("concat(lower(trigger.value), int({flag}), ':', coalesce(vars.id, {index}))");
        let expr = parse_expr(&source).unwrap();
        let context = json!({"trigger":{"value":value}});
        let result = eval_expr(&expr, &context);
        prop_assert_eq!(&result, &eval_expr(&expr, &context));
        let expected = format!("{}{}:{index}", value.to_lowercase(), u8::from(flag));
        prop_assert_eq!(result, Ok(json!(expected)));
    }
}
