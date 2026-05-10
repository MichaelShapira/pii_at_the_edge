#!/usr/bin/env python3
"""
Inject HTML-wrapped training templates into the AWS-credentials
dataset generator so the fine-tuned model learns to flag credentials
that appear inside structural HTML contexts:

    * `<code>CRED</code>`
    * `<ul><li><code>CRED</code></li></ul>` bullet lists
    * `<pre>` INI blocks (`[default]`, `[profile dev]`)
    * `<pre>` multi-line `export` shell blocks
    * prose paragraphs with `<p>` tags around credentials

The demo page (Section 7) in `privacy/infra/lib/demo-fn/demo.html`
uses exactly these shapes; the previous training set didn't cover
them, so the model was under-predicting on them and the extension
redaction engine saw short fragment-spans instead of whole tokens.

This patcher is idempotent: it looks for a sentinel at the top of the
generator and only runs when the sentinel is absent.

Usage:
    python _patch_aws_dataset_html.py \
        /Users/michshap/Documents/Code/privacy-filter/examples/scripts/generate_aws_credentials_dataset.py
"""

import re
import sys
from pathlib import Path


SENTINEL = "# PATCH: HTML-wrapped AWS credential templates"


# ---------------------------------------------------------------------------
# Extra templates — single-entity. Each uses the same `{cred}` placeholder
# the existing _build_from_template call substitutes.
# ---------------------------------------------------------------------------

ACCESS_KEY_HTML_EXTRA = [
    # bullet-list shapes (very common in docs / wiki / internal portal)
    '<li><code>{cred}</code></li>',
    '<ul><li><code>{cred}</code></li></ul>',
    '<ul><li>IAM user key: <code>{cred}</code></li></ul>',
    '<ul><li>STS session key: <code>{cred}</code></li></ul>',
    # inline code in prose (Markdown renders this shape, GitHub issues too)
    '<p>Our production access key is <code>{cred}</code> — please rotate.</p>',
    '<p>Use <code>{cred}</code> for read-only automation; revoke on offboarding.</p>',
    # pre blocks
    '<pre>export AWS_ACCESS_KEY_ID={cred}</pre>',
    '<pre>[default]\naws_access_key_id = {cred}</pre>',
    '<pre>[profile dev]\naws_access_key_id = {cred}\nregion = us-east-1</pre>',
    # blockquote (some chat UIs render forwarded credential leaks this way)
    '<blockquote>FYI — leaked access key: {cred}</blockquote>',
    # table cell
    '<td>Access Key</td><td><code>{cred}</code></td>',
]

SECRET_KEY_HTML_EXTRA = [
    '<li><code>{cred}</code></li>',
    '<ul><li><code>{cred}</code></li></ul>',
    '<p>Paired secret: <code>{cred}</code> (40 chars).</p>',
    '<pre>export AWS_SECRET_ACCESS_KEY={cred}</pre>',
    '<pre>[default]\naws_secret_access_key = {cred}</pre>',
    '<pre>[profile staging]\naws_secret_access_key = {cred}</pre>',
    (
        '<pre>[default]\n'
        'aws_access_key_id     = AKIAIOSFODNN7EXAMPLE\n'
        'aws_secret_access_key = {cred}</pre>'
    ),
    '<blockquote>Leaked secret: {cred} — rotating now.</blockquote>',
    '<td>Secret Access Key</td><td><code>{cred}</code></td>',
    '<p>The secret access key is <code>{cred}</code> — do not paste into tickets.</p>',
]

SECURITY_TOKEN_HTML_EXTRA = [
    '<li><code>{cred}</code></li>',
    '<ul><li><code>{cred}</code></li></ul>',
    '<p>STS session token: <code>{cred}</code></p>',
    '<pre>export AWS_SESSION_TOKEN={cred}</pre>',
    '<pre>[sts-session]\naws_session_token = {cred}</pre>',
    '<pre>aws_session_token     = {cred}</pre>',
    # Common JSON shape from AssumeRole responses, shown in <pre>
    '<pre>{{"SessionToken": "{cred}", "Expiration": "2026-05-01T00:00:00Z"}}</pre>',
    '<blockquote>From the on-call runbook: SessionToken={cred}.</blockquote>',
    '<td>Session Token</td><td><code>{cred}</code></td>',
    # Full 4-line export block (matches the Section 7 demo fixture shape)
    (
        '<pre>export AWS_ACCESS_KEY_ID=AKIA_EXAMPLE_ID\n'
        'export AWS_SECRET_ACCESS_KEY=EXAMPLE_SECRET_VALUE\n'
        'export AWS_SESSION_TOKEN={cred}\n'
        'export AWS_DEFAULT_REGION=us-east-1</pre>'
    ),
]


# ---------------------------------------------------------------------------
# Extra multi-entity templates — each must be a MultiEntityTemplate(...) call
# inserted verbatim into the _multi_entity_templates tuple.
# ---------------------------------------------------------------------------

MULTI_HTML_EXTRA_SRC = """
        # HTML-wrapped multi-entity shapes (bullet list / table row +
        # a base-category identifier). Covers the "docs page / wiki"
        # context where a credential appears alongside a username or
        # contact email in structural markup.
        MultiEntityTemplate(
            "<li>{person} owns <code>{cred}</code></li>",
            (
                MultiEntitySlot("person", "private_person", _gen_person),
                _aws_kind_slot("cred", rng),
            ),
        ),
        MultiEntityTemplate(
            "<p>Contact {email} before rotating <code>{cred}</code>.</p>",
            (
                MultiEntitySlot("email", "private_email", _gen_email),
                _aws_kind_slot("cred", rng),
            ),
        ),
        MultiEntityTemplate(
            "<tr><td>{person}</td><td><code>{cred}</code></td></tr>",
            (
                MultiEntitySlot("person", "private_person", _gen_person),
                _aws_kind_slot("cred", rng),
            ),
        ),
        MultiEntityTemplate(
            "<ul><li>Owner: {person}</li><li>Key: <code>{cred}</code></li></ul>",
            (
                MultiEntitySlot("person", "private_person", _gen_person),
                _aws_kind_slot("cred", rng),
            ),
        ),
"""


# ---------------------------------------------------------------------------
# Patcher logic
# ---------------------------------------------------------------------------


def _format_tuple_entries(entries: list[str]) -> str:
    out = []
    for e in entries:
        # Safe Python string literal: escape backslashes and double quotes,
        # AND encode literal newlines as `\n` (two chars) so the resulting
        # Python source stays on one line. The existing generator's
        # templates already use this convention — see
        # `"[default]\\naws_access_key_id = {cred}"` in the original file.
        escaped = (
            e.replace("\\", "\\\\")
            .replace('"', '\\"')
            .replace("\n", "\\n")
        )
        out.append(f'    "{escaped}",')
    return "\n".join(out) + "\n"


def _inject_before_closing_paren(
    source: str, tuple_var: str, new_entries_block: str
) -> str:
    """Append `new_entries_block` just before the closing `)` of the named
    tuple literal. Matches the pattern `<VAR>: ... = (\n ... \n)` and
    inserts the block just before the final `)`.
    """
    # Find the tuple's opening.
    start_pat = re.compile(
        rf'^{re.escape(tuple_var)}\s*:\s*tuple\[str,\s*\.\.\.\]\s*=\s*\(\s*$',
        re.MULTILINE,
    )
    m = start_pat.search(source)
    if m is None:
        raise RuntimeError(f"Tuple {tuple_var!r} not found in source.")
    # Walk forward tracking parenthesis depth until we find the matching close.
    i = m.end()
    depth = 1
    while i < len(source) and depth > 0:
        ch = source[i]
        if ch == '(':
            depth += 1
        elif ch == ')':
            depth -= 1
            if depth == 0:
                break
        i += 1
    if depth != 0:
        raise RuntimeError(f"Unbalanced parens in {tuple_var!r}.")
    # `i` now points at the closing `)`. Insert block on its own line above.
    # Find the beginning of the line `)` sits on so we can indent cleanly.
    line_start = source.rfind("\n", 0, i) + 1
    prefix = source[:line_start]
    suffix = source[line_start:]
    return prefix + new_entries_block + suffix


def _inject_multi_entity_templates(source: str) -> str:
    """Insert MULTI_HTML_EXTRA_SRC inside the return tuple of
    `_multi_entity_templates(rng)`. The existing definition returns a
    tuple literal; we insert just before the final `)` of the return.
    """
    # Locate function signature.
    m = re.search(
        r"^def _multi_entity_templates\(rng: random\.Random\).*?return \(\s*$",
        source,
        re.MULTILINE | re.DOTALL,
    )
    if m is None:
        raise RuntimeError("Could not find _multi_entity_templates's return tuple.")
    # Walk forward counting parens.
    i = m.end()
    depth = 1
    while i < len(source) and depth > 0:
        ch = source[i]
        if ch == '(':
            depth += 1
        elif ch == ')':
            depth -= 1
            if depth == 0:
                break
        i += 1
    if depth != 0:
        raise RuntimeError("Unbalanced parens in _multi_entity_templates.")
    line_start = source.rfind("\n", 0, i) + 1
    return source[:line_start] + MULTI_HTML_EXTRA_SRC + "\n" + source[line_start:]


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: _patch_aws_dataset_html.py <generator.py>", file=sys.stderr)
        return 2

    path = Path(sys.argv[1])
    source = path.read_text(encoding="utf-8")

    if SENTINEL in source:
        print(
            f"Sentinel already present in {path}; skipping to stay idempotent."
        )
        return 0

    source = _inject_before_closing_paren(
        source, "_ACCESS_KEY_TEMPLATES", _format_tuple_entries(ACCESS_KEY_HTML_EXTRA)
    )
    source = _inject_before_closing_paren(
        source, "_SECRET_KEY_TEMPLATES", _format_tuple_entries(SECRET_KEY_HTML_EXTRA)
    )
    source = _inject_before_closing_paren(
        source,
        "_SECURITY_TOKEN_TEMPLATES",
        _format_tuple_entries(SECURITY_TOKEN_HTML_EXTRA),
    )
    source = _inject_multi_entity_templates(source)

    # Drop a sentinel at the top so we can tell the file was patched.
    # Put it right after the module docstring's closing `"""`.
    docstring_close = source.find('"""', source.find('"""') + 3) + 3
    source = source[:docstring_close] + f"\n\n{SENTINEL}\n" + source[docstring_close:]

    path.write_text(source, encoding="utf-8")
    print(f"Patched {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
