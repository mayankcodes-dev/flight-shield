use serde::Deserialize;
use url::{form_urlencoded, Url};

#[derive(Deserialize)]
struct Case {
    id: String,
    method: String,
    url: String,
    expected: String,
}

fn http_key(method: &str, raw: &str) -> String {
    let absolute = raw.split_once("://").is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
    });
    let trimmed = raw.trim_start();
    let path = trimmed.trim_start_matches(['/', '\\']);
    let prefix = &trimmed[..trimmed.len() - path.len()];
    // A leading // belongs to the request path here, not a new authority.
    let base = Url::parse("http://localhost/").unwrap();
    let url = if !absolute && prefix.len() > 1 {
        base.join(&format!("/{path}"))
    } else {
        base.join(raw)
    };
    let method = method.to_uppercase();
    let Ok(url) = url else {
        return format!("{method}:{raw}");
    };
    let mut key = if absolute {
        format!(
            "{method}:{}{}",
            url.origin().ascii_serialization(),
            url.path()
        )
    } else if prefix.len() > 1 {
        format!("{method}:{prefix}{}", &url.path()[1..])
    } else {
        format!("{method}:{}", url.path())
    };
    let mut pairs: Vec<_> = url.query_pairs().collect();
    pairs.sort_by(|(a, x), (b, y)| {
        a.encode_utf16()
            .cmp(b.encode_utf16())
            .then_with(|| x.encode_utf16().cmp(y.encode_utf16()))
    });
    if !pairs.is_empty() {
        key.push('?');
        key.push_str(
            &form_urlencoded::Serializer::new(String::new())
                .extend_pairs(pairs)
                .finish(),
        );
    }
    key
}

#[test]
fn http_query_order_and_paths() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("../../../../spec/conformance/http-key.json")).unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        assert_eq!(
            http_key(&case.method, &case.url),
            case.expected,
            "{}",
            case.id
        );
    }
}
