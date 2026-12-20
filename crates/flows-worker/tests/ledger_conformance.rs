use flows_kernel::canonical::{canonical_digest, canonicalize_json};
use flows_worker::ledger::{
    ReceiptRecord, WarrantClaims, derive_subject_pepper, sign_warrant, subject_ref,
    verify_receipt_chain, verify_warrant_token,
};
use serde_json::Value;

fn vectors() -> Value {
    flows_worker::init_crypto_provider();
    serde_json::from_str(include_str!(
        "../../../tests/conformance/action-ledger-vectors.json"
    ))
    .unwrap()
}

fn string<'a>(object: &'a Value, key: &str) -> &'a str {
    object[key]
        .as_str()
        .unwrap_or_else(|| panic!("missing string {key}"))
}

#[test]
fn canonical_digests() {
    let vectors = vectors();
    let cases = vectors["canonicalDigests"].as_array().unwrap();
    assert_eq!(cases.len(), 3);
    for case in cases {
        let input = &case["input"];
        assert_eq!(canonicalize_json(input).unwrap(), case["expectedCanonical"]);
        assert_eq!(
            canonical_digest(string(case, "domain"), input).unwrap(),
            case["expectedSha256"]
        );
    }
}

#[test]
fn subject_references() {
    let data = &vectors()["subjectRefs"];
    let secret = string(data, "masterSecret");
    assert_eq!(
        derive_subject_pepper(secret).unwrap(),
        data["expectedPepper"]
    );
    let cases = data["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 2);
    for case in cases {
        assert_eq!(
            subject_ref(secret, string(case, "orgId"), string(case, "rawSubject")).unwrap(),
            case["expectedSubjectRef"]
        );
    }
}

#[test]
fn signed_warrants() {
    let data = &vectors()["warrants"];
    let secret = string(data, "secret");
    let valid = &data["valid"];
    let claims: WarrantClaims = serde_json::from_value(valid["claims"].clone()).unwrap();
    let token = sign_warrant(&claims, secret).unwrap();
    assert_eq!(token, valid["expectedToken"]);
    assert_eq!(
        verify_warrant_token(
            &token,
            secret,
            string(valid, "verifyNow"),
            Some(&claims.org_id),
            Some(&claims.agent_id),
            Some(&claims.payload_sha256)
        )
        .unwrap(),
        claims
    );

    let cases = data["invalidCases"].as_array().unwrap();
    assert_eq!(cases.len(), 5);
    for case in cases {
        let error = verify_warrant_token(
            string(case, "token"),
            secret,
            string(case, "now"),
            case["expectedOrgId"].as_str(),
            case["expectedAgentId"].as_str(),
            case["expectedPayloadSha256"].as_str(),
        )
        .unwrap_err();
        assert_eq!(error.reason, case["expectedReason"], "{}", case["name"]);
    }
}

#[test]
fn receipt_chains() {
    let data = &vectors()["receiptChains"];
    let valid = &data["valid"];
    let org = string(valid, "orgId");
    let records = |case: &Value| {
        serde_json::from_value::<Vec<ReceiptRecord>>(case["receipts"].clone()).unwrap()
    };
    let summary = verify_receipt_chain(org, &records(valid)).unwrap();
    assert_eq!(summary.head_seq, 3);
    assert_eq!(summary.head_seq, valid["expectedHeadSeq"]);
    assert_eq!(summary.head_hash, valid["expectedHeadHash"]);
    let cases = data["invalidCases"].as_array().unwrap();
    assert_eq!(cases.len(), 5);
    for case in cases {
        let err = verify_receipt_chain(org, &records(case)).unwrap_err();
        assert_eq!(err.reason, case["expectedReason"], "{}", case["name"]);
    }
}
