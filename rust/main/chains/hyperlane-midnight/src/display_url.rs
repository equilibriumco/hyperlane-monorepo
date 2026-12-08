//! An endpoint URL can carry a credential: Blockfrost's endpoints take the
//! project token as `?project_id=<token>`. Every URL this crate puts in an
//! error or a log goes through here, with its query and any user name and
//! password hidden.

use url::Url;

const HIDDEN: &str = "***";

const SCHEMES: [&str; 4] = ["https://", "http://", "wss://", "ws://"];

/// `url` with its query and any user name and password shown as `***`.
pub(crate) fn display_url(url: &Url) -> String {
    let mut shown = url.clone();
    if shown.query().is_some() {
        shown.set_query(Some(HIDDEN));
    }
    if !shown.username().is_empty() {
        let _ = shown.set_username(HIDDEN);
    }
    if shown.password().is_some() {
        let _ = shown.set_password(Some(HIDDEN));
    }
    shown.to_string()
}

/// `text` with every URL in it shown as [`display_url`] shows it, for text
/// from elsewhere, such as the sidecar's output, that can quote an endpoint.
/// A URL ends before a space, a quote or a bracket, and punctuation at its end
/// belongs to the text around it.
pub(crate) fn hide_urls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = next_url(rest) {
        out.push_str(&rest[..start]);
        let found = &rest[start..];
        let end = found
            .find(|c: char| c.is_whitespace() || "\"'<>()".contains(c))
            .unwrap_or(found.len());
        let raw = found[..end].trim_end_matches(|c: char| ".,;:!?".contains(c));
        match Url::parse(raw) {
            Ok(url) => out.push_str(&display_url(&url)),
            Err(_) => out.push_str("<unparsable URL>"),
        }
        rest = &found[raw.len()..];
    }
    out.push_str(rest);
    out
}

/// Where the next URL in `text` starts: a scheme at the start of a word.
fn next_url(text: &str) -> Option<usize> {
    text.char_indices().map(|(i, _)| i).find(|&i| {
        let word_start = text[..i]
            .chars()
            .next_back()
            .is_none_or(|c| !(c.is_alphanumeric() || c == '_'));
        word_start && SCHEMES.iter().any(|scheme| text[i..].starts_with(scheme))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "preprodAbC123xyz";

    #[test]
    fn display_url_hides_the_query_and_credentials() {
        let url = Url::parse(&format!(
            "https://midnight-preprod.blockfrost.io/api/v0?project_id={TOKEN}&a=1"
        ))
        .unwrap();
        assert_eq!(
            display_url(&url),
            "https://midnight-preprod.blockfrost.io/api/v0?***"
        );
        let url = Url::parse("https://user:secret@node.test/rpc").unwrap();
        assert_eq!(display_url(&url), "https://***:***@node.test/rpc");
    }

    #[test]
    fn display_url_leaves_a_url_with_nothing_to_hide() {
        let url = Url::parse("https://indexer.preview.midnight.network/api/v4/graphql").unwrap();
        assert_eq!(
            display_url(&url),
            "https://indexer.preview.midnight.network/api/v4/graphql"
        );
    }

    #[test]
    fn hide_urls_hides_every_url_in_a_text_and_keeps_the_rest() {
        let text = format!(
            "disconnected from wss://rpc.midnight-preprod.blockfrost.io?project_id={TOKEN}: 1006:: \
             Abnormal Closure; indexer \"https://midnight-preprod.blockfrost.io/api/v0?project_id={TOKEN}\"."
        );
        let hidden = hide_urls(&text);
        assert!(!hidden.contains(TOKEN));
        assert_eq!(
            hidden,
            "disconnected from wss://rpc.midnight-preprod.blockfrost.io/?***: 1006:: \
             Abnormal Closure; indexer \"https://midnight-preprod.blockfrost.io/api/v0?***\"."
        );
    }

    #[test]
    fn hide_urls_leaves_text_without_urls_alone() {
        for text in [
            "fetch failed",
            "no scheme: xhttp://a.test?k=v",
            "s3://bucket/key?k=v",
            "",
        ] {
            assert_eq!(hide_urls(text), text);
        }
    }
}
