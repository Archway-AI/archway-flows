use std::cmp::Ordering;

use flows_data::*;
use flows_kernel::canonical::{CANONICAL_MAX_BYTES, MAX_SAFE_INTEGER};
use proptest::prelude::*;
use serde_json::{Value, json};

#[test]
fn transform_projects_and_merges_then_renames_simultaneously() {
    let input = json!({"a": "first", "b": "second", "ignored": false, "omit": true});
    let ctx = json!({
        "trigger": {"name": "Ann", "extra": {"merged": "first", "active": true}},
        "steps": {"lookup": {"output": {"id": 123}}},
        "vars": {"suffix": "!"}
    });
    let spec = serde_json::from_value(json!({
        "pick": ["b", "a", "omit"],
        "omit": ["omit"],
        "merge": [
            {"$expr": "trigger.extra"},
            {"merged": {"$expr": "upper(trigger.name)"}, "active": false}
        ],
        "fields": {
            "active": true,
            "labels": [{"label": {"$expr": "concat(trigger.name, vars.suffix)"}}, {"$expr": "steps.lookup.output.id"}],
            "missing": {"$expr": "trigger.absent"}
        },
        "rename": {"a": "b", "b": "a", "merged": "name"}
    })).unwrap();
    let expected = json!({
        "a": "second", "b": "first", "name": "ANN", "active": true,
        "labels": [{"label": "Ann!"}, 123], "missing": null
    });
    assert_eq!(transform(&input, &ctx, &spec).unwrap(), expected);
    assert_eq!(
        transform_canonical(&input, &ctx, &spec).unwrap(),
        r#"{"a":"second","active":true,"b":"first","labels":[{"label":"Ann!"},123],"missing":null,"name":"ANN"}"#
    );
}

#[test]
fn transform_rejects_unsafe_keys_malformed_expressions_and_deep_nesting() {
    let ctx = json!({"trigger":{"constructor": 1}});
    for invalid in [
        json!({"merge": [{"$expr": "trigger"}]}),
        json!({"fields": {"list": [{"__proto__": "bad"}]}}),
        json!({"fields": {"a": {"$expr": "trigger", "extra": true}}}),
        json!({"fields": {"a": {"$expr": 123}}}),
        json!({"fields": {"a": {"$expr": "secret()"}}}),
        json!({"pick": ["constructor"]}),
        json!({"omit": ["__proto__"]}),
        json!({"rename": {"x": "prototype"}}),
        json!({"merge": [[]]}),
    ] {
        let spec = serde_json::from_value(invalid).unwrap();
        assert!(transform(&json!({}), &ctx, &spec).is_err());
    }
    assert!(matches!(
        transform(
            &json!({"x": {"prototype": true}}),
            &ctx,
            &TransformSpec::default()
        ),
        Err(DataError::InvalidPath)
    ));
    let mut nested = Value::Null;
    for _ in 0..65 {
        nested = Value::Array(vec![nested]);
    }
    let mut spec = TransformSpec::default();
    spec.fields.insert("x".to_owned(), nested);
    assert!(matches!(
        transform(&json!({}), &ctx, &spec),
        Err(DataError::DepthLimitExceeded)
    ));
}

#[test]
fn transform_treats_json_keys_literally_and_limits_their_utf8_size() {
    let input = json!({"": 0, "a.": 1, "x..y": 2, "a.b": 3});
    let spec = serde_json::from_value(json!({
        "pick": ["", "a.", "x..y", "a.b"],
        "omit": ["x..y"],
        "rename": {"a.": "x..y"},
        "fields": {"z.": [{"": 4}]},
        "merge": [{"q..r": 5}]
    }))
    .unwrap();
    assert_eq!(
        transform(&input, &Value::Null, &spec).unwrap(),
        json!({"": 0, "x..y": 1, "a.b": 3, "z.": [{"": 4}], "q..r": 5})
    );
    let boundary = "é".repeat(512);
    let mut input = json!({(boundary.clone()): 1});
    assert!(transform(&input, &Value::Null, &TransformSpec::default()).is_ok());
    input[format!("{boundary}x")] = Value::Null;
    assert!(matches!(
        transform(&input, &Value::Null, &TransformSpec::default()),
        Err(DataError::InvalidPath)
    ));
}

#[test]
fn split_out_resolves_parent_paths_and_preserves_item_values() {
    let input = json!({
        "trigger": {"id": "parent", "properties": {
            "line_items": [{"sku": "item", "units": 3}, 2, null], "store": "S"
        }}
    });
    let spec: SplitOutSpec = serde_json::from_value(json!({
        "path": "trigger.properties.line_items",
        "includeParentFields": ["trigger.id", "trigger.properties.store"],
        "maxItems": 3
    }))
    .unwrap();
    assert_eq!(
        split_out(&input, &spec).unwrap(),
        [
            json!({"id": "parent", "sku": "item", "store": "S", "units": 3}),
            json!({"id": "parent", "store": "S", "item": 2}),
            json!({"id": "parent", "store": "S", "item": null})
        ]
    );
    for path in ["trigger.id", "trigger.missing", "trigger.__proto__.items"] {
        assert!(
            split_out(
                &input,
                &SplitOutSpec {
                    path: path.to_owned(),
                    ..spec.clone()
                }
            )
            .is_err()
        );
    }
}

#[test]
fn split_out_rejects_parent_collisions_even_for_wrapped_items() {
    let spec = SplitOutSpec {
        path: "items".into(),
        include_parent_fields: vec!["meta.item".into()],
        ..Default::default()
    };
    for item in [json!({"item": 1}), json!(1), Value::Null, json!([])] {
        let input = json!({"meta": {"item": 1}, "items": [item]});
        assert!(matches!(
            split_out(&input, &spec),
            Err(DataError::DuplicateKey)
        ));
    }
}

#[test]
fn split_out_validates_nested_items_and_projected_parents() {
    for key in ["__proto__", "constructor", "prototype"] {
        let mut spec = SplitOutSpec {
            path: "items".into(),
            ..Default::default()
        };
        let mut input = json!({"meta": {}, "items": [{"a.b": [{key: true}]}]});
        assert!(matches!(
            split_out(&input, &spec),
            Err(DataError::InvalidPath)
        ));
        spec.include_parent_fields.push("meta".into());
        assert!(matches!(
            split_out(&input, &spec),
            Err(DataError::InvalidPath)
        ));
        input["items"] = json!([{"": [{"x..y": false}]}]);
        assert!(split_out(&input, &spec).is_ok());
        input["meta"] = json!([{key: true}]);
        assert!(matches!(
            split_out(&input, &spec),
            Err(DataError::InvalidPath)
        ));
    }
}

#[test]
fn split_out_bounds_parent_amplification_and_combined_output() {
    let spec = SplitOutSpec {
        path: "items".into(),
        include_parent_fields: vec!["meta".into()],
        ..Default::default()
    };
    let count = 1024;
    let per_item = CANONICAL_MAX_BYTES / count;
    let mut input = json!({"meta": "x".repeat(per_item), "items": vec![0; count]});
    input["items"][0] = json!({"meta": false});
    assert!(matches!(
        split_out(&input, &spec),
        Err(DataError::ByteLimitExceeded)
    ));
    input["items"][0] = json!(0);
    input["meta"] = json!("x".repeat(per_item - 14));
    assert!(matches!(
        split_out(&input, &spec),
        Err(DataError::ByteLimitExceeded)
    ));
    input["items"] = json!(vec![json!({}); count]);
    assert!(split_out(&input, &spec).is_ok());
}

#[test]
fn split_out_counts_escaping_commas_and_array_brackets_without_parents() {
    let spec = SplitOutSpec {
        path: "items".into(),
        ..Default::default()
    };
    let escaped = "\n".repeat((CANONICAL_MAX_BYTES - 8) / 4);
    let mut input = json!({"items": [escaped, format!("{escaped}x")]});
    assert!(split_out(&input, &spec).is_ok());
    input["items"][1] = json!(format!("{escaped}xx"));
    assert!(matches!(
        split_out(&input, &spec),
        Err(DataError::ByteLimitExceeded)
    ));
}

#[test]
fn split_out_checks_configured_and_absolute_caps() {
    assert_eq!(MAX_ITEMS, 10_000);
    let mut spec = SplitOutSpec {
        path: "items".to_owned(),
        ..Default::default()
    };
    let mut input = json!({"items": vec![false; MAX_ITEMS]});
    assert_eq!(split_out(&input, &spec).unwrap().len(), MAX_ITEMS);
    input["items"].as_array_mut().unwrap().push(Value::Null);
    assert!(matches!(
        split_out(&input, &spec),
        Err(DataError::ItemLimitExceeded)
    ));
    spec.max_items = Some(MAX_ITEMS + 1);
    assert!(matches!(
        split_out(&json!({"items": []}), &spec),
        Err(DataError::ItemLimitExceeded)
    ));
    spec.max_items = Some(1);
    assert!(matches!(
        split_out(&json!({"items": [1,2]}), &spec),
        Err(DataError::ItemLimitExceeded)
    ));
}

#[test]
fn integer_sums_stay_exact_and_serialization_rejects_out_of_range_totals() {
    let large = 9_007_199_254_740_993u64;
    assert_eq!(
        sum(&[json!(large), json!(0.0)], None).unwrap(),
        SumResult::Integer(i128::from(large))
    );
    let total = sum(
        &[json!(large), json!(u64::MAX), json!(i64::MIN), Value::Null],
        None,
    )
    .unwrap();
    let expected = i128::from(large) + i128::from(u64::MAX) + i128::from(i64::MIN);
    assert_eq!(total, SumResult::Integer(expected));
    assert!(matches!(total.to_json(), Err(DataError::NumericOverflow)));
    let too_large = sum(&[json!(u64::MAX), json!(1)], None).unwrap();
    assert_eq!(too_large, SumResult::Integer(1i128 << 64));
    assert!(matches!(
        too_large.to_json(),
        Err(DataError::NumericOverflow)
    ));
    assert_eq!(
        sum(&[json!(1), json!(2.25), Value::Null], None).unwrap(),
        SumResult::Float(3.25)
    );
    assert!(matches!(
        sum(&[json!(f64::MAX), json!(f64::MAX)], None),
        Err(DataError::NonFiniteNumber)
    ));
    assert!(SumResult::Float(f64::NAN).to_json().is_err());
    assert_eq!(sum(&[json!("2")], None).unwrap(), SumResult::Integer(2));
    assert!(matches!(
        sum(&[json!("abc")], None),
        Err(DataError::NotANumber)
    ));
}

#[test]
fn sum_serialization_respects_both_safe_integer_boundaries() {
    for n in [MAX_SAFE_INTEGER, -MAX_SAFE_INTEGER] {
        assert_eq!(SumResult::Integer(n.into()).to_json().unwrap(), json!(n));
        let unsafe_sum = aggregate(
            &[json!(n), json!(n.signum())],
            &AggregateSpec::Sum { field: None },
        );
        assert!(matches!(unsafe_sum, Err(DataError::NumericOverflow)));
    }
    assert!(matches!(
        SumResult::Integer(i128::MIN).to_json(),
        Err(DataError::NumericOverflow)
    ));
    assert!(matches!(
        SumResult::Float((MAX_SAFE_INTEGER + 1) as f64).to_json(),
        Err(DataError::NumericOverflow)
    ));
}

#[test]
fn shaping_operations_reject_oversized_inputs_before_processing_rows() {
    let rows = vec![Value::Null; MAX_ITEMS + 1];
    let spec = AggregateSpec::Count { field: None };
    for result in [
        sort_items(&rows, &[]).map(drop),
        limit_items(&rows, 0, Some(1)).map(drop),
        dedupe_items(&rows, "loop.item", None).map(drop),
        compare_datasets(&rows, &[], "id").map(drop),
        compare_datasets(&[], &rows, "id").map(drop),
        aggregate(&rows, &spec).map(drop),
        group_by(&rows, "id").map(drop),
    ] {
        assert!(matches!(result, Err(DataError::ItemLimitExceeded)));
    }
    assert_eq!(
        aggregate(&rows[..MAX_ITEMS], &spec).unwrap(),
        json!(MAX_ITEMS)
    );
}

#[test]
fn group_by_allows_four_levels_and_rejects_a_fifth_even_without_rows() {
    let group = |child| AggregateSpec::GroupBy {
        field: "k".into(),
        aggregations: [("n".into(), child)].into(),
    };
    let spec = (0..4).fold(AggregateSpec::Count { field: None }, |child, _| {
        group(child)
    });
    let rows = [json!({"k": "a"})];
    assert!(aggregate(&rows, &spec).is_ok());
    let too_deep = group(spec);
    for input in [rows.as_slice(), &[]] {
        assert!(matches!(
            aggregate(input, &too_deep),
            Err(DataError::NestingTooDeep)
        ));
    }
}

#[test]
fn aggregates_distinguish_counting_rows_from_counting_present_fields() {
    let rows = [
        json!({"price": {"units": 12}}),
        json!({}),
        json!({"price": {"units": null}}),
        Value::Null,
    ];
    let field = Some("price.units");
    assert_eq!(count(&rows, None).unwrap(), 4);
    assert_eq!(count(&rows, field).unwrap(), 1);
    assert_eq!(collect(&rows, field, true).unwrap(), [json!(12)]);
    assert_eq!(
        collect(&rows, field, false).unwrap(),
        [json!(12), Value::Null, Value::Null, Value::Null]
    );
    assert!(matches!(
        collect(&vec![Value::Null; MAX_ITEMS + 1], None, false),
        Err(DataError::ItemLimitExceeded)
    ));
    assert_eq!(min(&rows[1..], field).unwrap(), None);
    assert_eq!(max(&[], field).unwrap(), None);
    assert!(count(&[], Some("price..units")).is_err());
    assert!(matches!(
        group_by(&[json!({"id":1}), json!({"id":"1"})], "id"),
        Err(DataError::DuplicateKey)
    ));
    let dotted = group_by(
        &[json!({"k":"a..b"}), json!({"k":""}), json!({"k":"done."})],
        "k",
    )
    .unwrap();
    assert_eq!(dotted.len(), 3);
    assert!(matches!(
        group_by(&[json!({"k":"__proto__"})], "k"),
        Err(DataError::InvalidPath)
    ));
}

#[test]
fn grouped_aggregations_apply_each_named_operation() {
    let rows = [
        json!({"k":"z", "qty":1}),
        json!({"k":"a", "qty":4}),
        json!({"k":"z", "qty":2}),
    ];
    let spec = serde_json::from_value(json!({
        "op": "group_by", "field": "k", "aggregations": {
            "n": {"op":"count"}, "total": {"op":"sum", "field":"qty"},
            "lo": {"op":"min", "field":"qty"}, "hi": {"op":"max", "field":"qty"},
            "values": {"op":"collect", "field":"qty", "skipNulls":true}
        }
    }))
    .unwrap();
    assert_eq!(
        aggregate(&rows, &spec).unwrap(),
        json!({
            "a": {"n":1, "total":4, "lo":4, "hi":4, "values":[4]},
            "z": {"n":2, "total":3, "lo":1, "hi":2, "values":[1,2]}
        })
    );
}

#[test]
fn total_order_compares_large_integers_and_floats_without_rounding() {
    let boundary = 1u64 << 53;
    let values = [
        json!(f64::MIN),
        json!(i64::MIN),
        json!(-1.0000000000000002),
        json!(-1),
        json!(-0.5),
        json!(0),
        json!(f64::from_bits(1)),
        json!(1),
        json!(1.0000000000000002),
        json!(boundary),
        json!(boundary + 1),
        json!(9_007_199_254_740_994.0),
        json!(i64::MAX),
        json!(9_223_372_036_854_775_808.0),
        json!(u64::MAX),
        json!(18_446_744_073_709_551_616.0),
        json!(f64::MAX),
    ];
    for (i, a) in values.iter().enumerate() {
        for (j, b) in values.iter().enumerate() {
            assert_eq!(compare_json_values(a, b), i.cmp(&j));
        }
    }
    assert_eq!(
        compare_json_values(&json!(boundary), &json!(9_007_199_254_740_992.0)),
        Ordering::Equal
    );
    assert_eq!(
        compare_json_values(&json!(-0.0), &json!(0)),
        Ordering::Equal
    );
    let mixed = [
        json!(boundary + 1),
        Value::Null,
        json!(9_007_199_254_740_992.0),
    ];
    assert_eq!(min(&mixed, None).unwrap(), Some(mixed[2].clone()));
    assert_eq!(max(&mixed, None).unwrap(), Some(mixed[0].clone()));
}

#[test]
fn sort_uses_type_rank_secondary_keys_and_nulls_last_in_both_directions() {
    let values = [
        json!(false),
        json!(true),
        json!(-1),
        json!("A"),
        json!("b"),
        json!([]),
        json!([1]),
        json!({"x": 1}),
        json!({"x": 2}),
        Value::Null,
    ];
    let mut reversed = values.clone();
    reversed.reverse();
    assert_eq!(sort_items(&reversed, &[]).unwrap(), values);
    reversed.rotate_left(1);
    let desc = SortKey {
        field: None,
        direction: SortDirection::Desc,
    };
    assert_eq!(sort_items(&values, &[desc]).unwrap(), reversed);
    let rows = [
        json!({"a":1,"b":2}),
        json!({"a":1,"b":3}),
        json!({}),
        json!({"a":null}),
    ];
    let keys: Vec<SortKey> =
        serde_json::from_value(json!([{"field":"a"}, {"field":"b","direction":"desc"}])).unwrap();
    let sorted = sort_items(&rows, &keys).unwrap();
    assert_eq!(
        sorted,
        [
            rows[1].clone(),
            rows[0].clone(),
            rows[2].clone(),
            rows[3].clone()
        ]
    );
    assert_eq!(limit_items(&sorted, 1, Some(2)).unwrap(), sorted[1..3]);
    assert_eq!(
        limit_items(&sorted, 2, Some(usize::MAX)).unwrap(),
        sorted[2..]
    );
    assert!(limit_items(&sorted, usize::MAX, None).unwrap().is_empty());
}

#[test]
fn compare_uses_canonical_equality_and_rejects_missing_or_duplicate_keys() {
    let a = [
        json!({"id":2}),
        json!({"id":10}),
        json!({"id":"s", "n": 5}),
        json!({"id":4, "n":2}),
    ];
    let b = [
        json!({"id":4, "n":3}),
        json!({"id":"s", "n":5.0}),
        json!({"id":3}),
    ];
    let diff = compare_datasets(&a, &b, "id").unwrap();
    let diff_json = serde_json::to_value(&diff).unwrap();
    assert!(diff_json.get("only_in_a").is_some());
    assert!(diff_json.get("only_in_b").is_some());
    assert!(diff_json.get("same").is_some());
    assert!(diff_json.get("changed").is_some());
    assert_eq!(diff.only_in_a, [json!({"id":10}), json!({"id":2})]);
    assert_eq!(diff.only_in_b, [json!({"id":3})]);
    assert_eq!(diff.same, [a[2].clone()]);
    assert_eq!(
        diff.changed,
        [ChangedRecord {
            key: json!(4),
            before: a[3].clone(),
            after: b[0].clone()
        }]
    );
    for row in [json!({}), json!({"id":null})] {
        assert!(matches!(
            compare_datasets(&[row], &b, "id"),
            Err(DataError::MissingPath)
        ));
    }
    let duplicates = [json!({"id":1}), json!({"id":1.0})];
    assert!(matches!(
        compare_datasets(&duplicates, &b, "id"),
        Err(DataError::DuplicateKey)
    ));
    assert!(matches!(
        compare_datasets(&a, &duplicates, "id"),
        Err(DataError::DuplicateKey)
    ));
}

proptest! {
    #[test]
    fn fractional_sums_use_the_same_rounding_in_each_permutation(
        entries in prop::collection::vec(any::<i32>(), 0..64)
    ) {
        let mut values: Vec<_> = entries.iter()
            .map(|n| json!(f64::from(*n) / 10.0)).collect();
        let expected = sum(&values, None)?;
        values.reverse();
        prop_assert_eq!(sum(&values, None)?, expected);
    }

    #[test]
    fn grouped_totals_and_sort_are_invariant_to_permutation(
        entries in prop::collection::vec((any::<u16>(), 0u8..6, any::<i16>()), 0..64)
    ) {
        let rows: Vec<_> = entries.iter().enumerate().map(|(id, (_, k, qty))|
            json!({"id":id, "k":k, "qty":qty})
        ).collect();
        let mut permutation: Vec<_> = (0..rows.len()).collect();
        permutation.sort_by_key(|i| entries[*i].0);
        let shuffled: Vec<_> = permutation.into_iter().map(|i| rows[i].clone()).collect();
        let keys = [SortKey { field: Some("id".into()), direction: SortDirection::Asc }];
        prop_assert_eq!(sort_items(&shuffled, &keys).unwrap(), rows.clone());
        let spec = serde_json::from_value(json!({
            "op":"group_by", "field":"k",
            "aggregations": {"total":{"op":"sum","field":"qty"},"n":{"op":"count"}}
        })).unwrap();
        prop_assert_eq!(aggregate(&rows, &spec).unwrap(), aggregate(&shuffled, &spec).unwrap());
    }

    #[test]
    fn compare_is_invariant_to_either_input_order(
        ids in prop::collection::btree_set(any::<u16>(), 0..64)
    ) {
        let mut a: Vec<_> = ids.iter().filter(|id| *id % 4 != 0).map(|id| json!({"id":id, "n":1})).collect();
        let mut b: Vec<_> = ids.iter().filter(|id| *id % 4 != 1).map(|id| json!({"id":id, "n":if id % 4 == 2 {2} else {1}})).collect();
        let expected = compare_datasets(&a, &b, "id").unwrap();
        a.reverse();
        prop_assert_eq!(compare_datasets(&a, &b, "id").unwrap(), expected.clone());
        b.reverse();
        prop_assert_eq!(compare_datasets(&a, &b, "id").unwrap(), expected);
    }

    #[test]
    fn exact_sum_and_order_match_widened_integer_arithmetic(a in any::<i64>(), b in any::<u64>()) {
        let pair = [json!(a), json!(b)];
        prop_assert_eq!(sum(&pair, None).unwrap(), SumResult::Integer(i128::from(a) + i128::from(b)));
        prop_assert_eq!(compare_json_values(&pair[0], &pair[1]), i128::from(a).cmp(&i128::from(b)));
    }
}

#[test]
fn split_out_supports_ignore_missing_and_parent_prefix() {
    let order = json!({
        "id": "order-1",
        "currency": "USD",
        "line_items": [
            {"id": "li-1", "sku": "HAT", "price": "19.99"},
            {"id": "li-2", "sku": "TEE", "price": "25.00"}
        ]
    });
    let spec: SplitOutSpec = serde_json::from_value(json!({
        "path": "line_items",
        "includeParentFields": ["id", "currency"],
        "parentPrefix": "order_"
    }))
    .unwrap();
    assert_eq!(
        split_out(&order, &spec).unwrap(),
        [
            json!({"order_id": "order-1", "order_currency": "USD", "id": "li-1", "sku": "HAT", "price": "19.99"}),
            json!({"order_id": "order-1", "order_currency": "USD", "id": "li-2", "sku": "TEE", "price": "25.00"})
        ]
    );

    let missing_spec: SplitOutSpec = serde_json::from_value(json!({
        "path": "trigger.line_items",
        "includeParentFields": ["trigger.id"],
        "parentPrefix": "order_",
        "ignoreMissing": true
    }))
    .unwrap();
    assert_eq!(
        split_out(&json!({"trigger": {"id": "o1"}}), &missing_spec).unwrap(),
        Vec::<Value>::new()
    );
    assert_eq!(
        split_out(
            &json!({"trigger": {"id": "o1", "line_items": null}}),
            &missing_spec
        )
        .unwrap(),
        Vec::<Value>::new()
    );
    assert!(matches!(
        split_out(
            &json!({"trigger": {"id": "o1", "line_items": "bad"}}),
            &missing_spec
        ),
        Err(DataError::NotAnArray)
    ));
}

#[test]
fn aggregate_handles_numeric_strings_exact_decimals_and_new_ops() {
    let items = [
        json!({"sku": "A", "price": "19.99", "tag": "vip"}),
        json!({"sku": "B", "price": "0.01", "tag": "vip"}),
        json!({"sku": "C", "price": "100.00", "tag": "std"}),
        json!({"sku": "D", "price": null, "tag": null}),
    ];
    assert_eq!(
        aggregate(
            &items,
            &AggregateSpec::Sum {
                field: Some("price".into())
            }
        )
        .unwrap(),
        json!(120)
    );
    assert_eq!(
        aggregate(
            &[json!(0.1), json!(0.2)],
            &AggregateSpec::Sum { field: None }
        )
        .unwrap(),
        json!(0.3)
    );
    assert_eq!(
        aggregate(
            &items,
            &AggregateSpec::Min {
                field: Some("price".into())
            }
        )
        .unwrap(),
        json!("0.01")
    );
    assert_eq!(
        aggregate(
            &items,
            &AggregateSpec::Max {
                field: Some("price".into())
            }
        )
        .unwrap(),
        json!("100.00")
    );
    assert_eq!(
        aggregate(
            &items,
            &AggregateSpec::Avg {
                field: Some("price".into())
            }
        )
        .unwrap(),
        json!(40)
    );
    assert_eq!(
        aggregate(&[json!(1), json!(2)], &AggregateSpec::Avg { field: None }).unwrap(),
        json!(1.5)
    );
    assert_eq!(
        aggregate(&[Value::Null], &AggregateSpec::Avg { field: None }).unwrap(),
        Value::Null
    );
    assert_eq!(
        aggregate(
            &items,
            &AggregateSpec::First {
                field: Some("sku".into())
            }
        )
        .unwrap(),
        json!("A")
    );
    assert_eq!(
        aggregate(
            &items,
            &AggregateSpec::Last {
                field: Some("tag".into())
            }
        )
        .unwrap(),
        json!("std")
    );
    assert_eq!(
        aggregate(
            &items,
            &AggregateSpec::CountDistinct {
                field: Some("tag".into())
            }
        )
        .unwrap(),
        json!(2)
    );
    assert_eq!(
        aggregate_legacy(
            &[json!(0.1), json!(0.2)],
            &AggregateSpec::Sum { field: None }
        )
        .unwrap(),
        json!(0.1_f64 + 0.2_f64)
    );
    assert!(matches!(
        aggregate_legacy(
            &items,
            &AggregateSpec::Sum {
                field: Some("price".into())
            }
        ),
        Err(DataError::NotANumber)
    ));
}
