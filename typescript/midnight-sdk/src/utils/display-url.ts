// An endpoint URL can carry a credential: Blockfrost's endpoints take the
// project token as `?project_id=<token>`. Every URL the SDK prints or saves
// goes through `displayUrl`, which hides the whole query and any user name
// and password in the URL.

const HIDDEN = '***';

export function displayUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return '<unparsable URL>';
  }
  if (url.search === '' && url.username === '' && url.password === '')
    return raw;
  if (url.search) url.search = HIDDEN;
  if (url.username) url.username = HIDDEN;
  if (url.password) url.password = HIDDEN;
  return url.toString();
}

// A URL ends before a space, a quote or a bracket, and punctuation at its end
// belongs to the text around it.
const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s"'<>()]*[^\s"'<>().,;:!?]/g;

// Text from a library, such as an error message, can hold a whole endpoint
// URL. This shows every URL in it the way `displayUrl` does.
export function scrubUrls(text: string): string {
  return text.replace(URL_IN_TEXT, (url) => displayUrl(url));
}
