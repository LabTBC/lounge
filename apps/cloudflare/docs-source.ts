// The documentation page source: the canonical guide from docs/README.md,
// loaded into the Worker bundle as text by the wrangler `Text` rule for
// **/*.md in wrangler.jsonc. Keep this module free of other imports so
// unit tests that touch the web graph never have to parse markdown.
import docsGuide from "../../docs/README.md";

export { docsGuide };
