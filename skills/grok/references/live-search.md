# Real-Time Web & X Research via Grok Build

Use the standard dispatch, wait, and continue flow in `SKILL.md` to leverage Grok Build's built-in live search tools.

- **Built-in web tools**: `web_search`, `web_fetch`, `open_page`, and `open_page_with_find`.
- **Built-in live X tools**: `x_keyword_search`, `x_semantic_search`, `x_user_search`, and `x_thread_fetch`.
- **Recommended flags**: Keep `readonly` enabled (`--readonly` / `readonly: true`); omit `model` (`inherit`) or pass `fast` verbatim; use `effort` `low` for quick lookups or `high` for deeper synthesis; follow up in the same thread via `continue`.
- **Auth & network boundary**: Requires a signed-in `grok` CLI (`grok login`) with network access. Never run interactive `grok login` from an agent turn.
- **Citation discipline**: Ask for exact URLs, post/thread links, dates/timestamps, and verbatim quotes; separate verified external facts from local `file:line` observations; report offline, missing, or blocked lookups explicitly without guessing.
