#!/usr/bin/env python3
"""JIRA Cloud REST API helper for ticket operations.

Auth: env vars (HTTP Basic). Site/email are shared across Atlassian products:
  - ATLASSIAN_BASE_URL  (e.g. https://yourcompany.atlassian.net)
  - ATLASSIAN_EMAIL
  - JIRA_API_TOKEN      (product-specific scoped token)
  - ATLASSIAN_CLOUD_ID  (optional, auto-discovered)

JIRA Cloud descriptions/comments are stored as ADF (Atlassian Document Format).
This tool accepts Markdown on input and renders ADF back to Markdown on output.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from typing import Any


DEFAULT_SEARCH_LIMIT = 25
CACHE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".cache.toml")


class JiraError(RuntimeError):
    pass


# ---------- auth & http ----------


def _site_url() -> str:
    url = os.environ.get("ATLASSIAN_BASE_URL")
    if not url:
        raise JiraError(
            "Set ATLASSIAN_BASE_URL (e.g. https://yourcompany.atlassian.net)."
        )
    return url.rstrip("/")


def _discover_cloud_id(site: str) -> str:
    """Fetch cloudId from the unauthenticated tenant_info endpoint."""
    req = urllib.request.Request(site + "/_edge/tenant_info")
    req.add_header("Accept", "application/json")
    try:
        with urllib.request.urlopen(req) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise JiraError(
            f"cloudId discovery failed at {site}/_edge/tenant_info -> HTTP {e.code}. "
            f"Verify ATLASSIAN_BASE_URL points to your *.atlassian.net site."
        ) from e
    cloud_id = data.get("cloudId")
    if not cloud_id:
        raise JiraError(f"tenant_info did not return a cloudId: {data!r}")
    return cloud_id


def _get_cloud_id() -> str:
    """Resolve cloudId, with override > cache > discovery, keyed by site URL."""
    override = os.environ.get("ATLASSIAN_CLOUD_ID")
    if override:
        return override
    site = _site_url()
    cache = _load_cache()
    tenant = cache.setdefault("tenant", {})
    if tenant.get("site") == site and tenant.get("cloud_id"):
        return tenant["cloud_id"]
    cloud_id = _discover_cloud_id(site)
    tenant["site"] = site
    tenant["cloud_id"] = cloud_id
    _save_cache(cache)
    return cloud_id


def _api_base() -> str:
    return f"https://api.atlassian.com/ex/jira/{_get_cloud_id()}"


def _auth_header() -> str:
    email = os.environ.get("ATLASSIAN_EMAIL")
    token = os.environ.get("JIRA_API_TOKEN")
    if not email or not token:
        raise JiraError(
            "Set ATLASSIAN_EMAIL and JIRA_API_TOKEN. Create a token at "
            "https://id.atlassian.com/manage-profile/security/api-tokens"
        )
    raw = f"{email}:{token}".encode()
    return "Basic " + base64.b64encode(raw).decode()


def _explain_http_error(method: str, url: str, code: int, detail: str) -> str:
    if code == 401:
        return (
            f"{method} {url} -> 401 Unauthorized. "
            "Check ATLASSIAN_EMAIL and JIRA_API_TOKEN. If using a legacy (unscoped) token, "
            "switch to a scoped token — this tool routes through the api.atlassian.com "
            "gateway, which only accepts scoped tokens.\n" + detail
        )
    if code == 403:
        return (
            f"{method} {url} -> 403 Forbidden. "
            "Token lacks permission on this project, or scoped token missing required scope.\n"
            + detail
        )
    if code == 404:
        return (
            f"{method} {url} -> 404 Not Found. "
            "Issue/project doesn't exist, or token can't see it.\n" + detail
        )
    return f"{method} {url} -> HTTP {code}\n{detail}"


def _request(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    url = path if path.startswith("http") else f"{_api_base()}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", _auth_header())
    req.add_header("Accept", "application/json")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req) as resp:
            payload = resp.read().decode()
            return json.loads(payload) if payload else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")
        raise JiraError(_explain_http_error(method, url, e.code, detail)) from e
    except urllib.error.URLError as e:
        raise JiraError(f"{method} {url} -> network error: {e.reason}") from e


# ---------- markdown <-> ADF ----------
#
# Minimal converters. Supported: paragraphs, headings (# .. ######),
# bullet/ordered lists (single-level), fenced code blocks, inline code,
# bold (**x**), italic (*x*), links [text](url), hard line breaks.
# Anything fancier round-trips as plain text.


_INLINE_PATTERN = re.compile(
    r"(`[^`]+`)"                   # inline code
    r"|(\*\*[^*]+\*\*)"            # bold
    r"|(\*[^*]+\*)"                # italic
    r"|(@\[[^\]]+\]\([^)]+\))"     # mention: @[Display Name](email-or-accountId)
    r"|(\[[^\]]+\]\([^)]+\))"      # link
)


MentionResolver = "Any"  # Callable[[str], str] — kept loose to avoid typing import


def _md_inline_to_adf(
    text: str, resolve_mention: Any = None
) -> list[dict[str, Any]]:
    """Convert a single line of Markdown inline content to ADF nodes.

    `resolve_mention(identifier) -> accountId` is called for each mention token;
    if not provided, the raw identifier is used as-is (useful for tests / for
    contexts where the caller has already resolved ids)."""
    nodes: list[dict[str, Any]] = []
    pos = 0
    for m in _INLINE_PATTERN.finditer(text):
        if m.start() > pos:
            nodes.append({"type": "text", "text": text[pos : m.start()]})
        token = m.group(0)
        if token.startswith("`"):
            nodes.append({
                "type": "text",
                "text": token[1:-1],
                "marks": [{"type": "code"}],
            })
        elif token.startswith("**"):
            nodes.append({
                "type": "text",
                "text": token[2:-2],
                "marks": [{"type": "strong"}],
            })
        elif token.startswith("*"):
            nodes.append({
                "type": "text",
                "text": token[1:-1],
                "marks": [{"type": "em"}],
            })
        elif token.startswith("@["):
            mention_m = re.match(r"@\[([^\]]+)\]\(([^)]+)\)", token)
            if mention_m:
                display, ident = mention_m.group(1), mention_m.group(2)
                account_id = resolve_mention(ident) if resolve_mention else ident
                nodes.append({
                    "type": "mention",
                    "attrs": {"id": account_id, "text": f"@{display}"},
                })
        elif token.startswith("["):
            link_m = re.match(r"\[([^\]]+)\]\(([^)]+)\)", token)
            if link_m:
                nodes.append({
                    "type": "text",
                    "text": link_m.group(1),
                    "marks": [{"type": "link", "attrs": {"href": link_m.group(2)}}],
                })
        pos = m.end()
    if pos < len(text):
        nodes.append({"type": "text", "text": text[pos:]})
    return nodes or [{"type": "text", "text": text}] if text else []


def markdown_to_adf(md: str, resolve_mention: Any = None) -> dict[str, Any]:
    """Convert a Markdown string to a JIRA ADF document.

    `resolve_mention` (optional): callable mapping a mention identifier
    (email or accountId) to an accountId. When omitted, mention identifiers
    are passed through verbatim — fine for tests, but real JIRA mentions
    require a resolved accountId to render and notify."""
    lines = md.splitlines()
    content: list[dict[str, Any]] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        # blank line
        if not stripped:
            i += 1
            continue

        # fenced code block
        if stripped.startswith("```"):
            lang = stripped[3:].strip() or None
            code_lines: list[str] = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            i += 1  # consume closing fence
            block: dict[str, Any] = {
                "type": "codeBlock",
                "content": [{"type": "text", "text": "\n".join(code_lines)}] if code_lines else [],
            }
            if lang:
                block["attrs"] = {"language": lang}
            content.append(block)
            continue

        # heading
        h_match = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if h_match:
            level = len(h_match.group(1))
            content.append({
                "type": "heading",
                "attrs": {"level": level},
                "content": _md_inline_to_adf(h_match.group(2), resolve_mention),
            })
            i += 1
            continue

        # bullet list
        if re.match(r"^[-*]\s+", stripped):
            items: list[dict[str, Any]] = []
            while i < len(lines) and re.match(r"^[-*]\s+", lines[i].strip()):
                item_text = re.sub(r"^[-*]\s+", "", lines[i].strip())
                items.append({
                    "type": "listItem",
                    "content": [{
                        "type": "paragraph",
                        "content": _md_inline_to_adf(item_text, resolve_mention),
                    }],
                })
                i += 1
            content.append({"type": "bulletList", "content": items})
            continue

        # ordered list
        if re.match(r"^\d+\.\s+", stripped):
            items = []
            while i < len(lines) and re.match(r"^\d+\.\s+", lines[i].strip()):
                item_text = re.sub(r"^\d+\.\s+", "", lines[i].strip())
                items.append({
                    "type": "listItem",
                    "content": [{
                        "type": "paragraph",
                        "content": _md_inline_to_adf(item_text, resolve_mention),
                    }],
                })
                i += 1
            content.append({"type": "orderedList", "content": items})
            continue

        # paragraph: consume until blank line
        para_lines = [line]
        i += 1
        while i < len(lines) and lines[i].strip() and not _starts_block(lines[i].strip()):
            para_lines.append(lines[i])
            i += 1
        para_text = " ".join(l.strip() for l in para_lines)
        content.append({
            "type": "paragraph",
            "content": _md_inline_to_adf(para_text, resolve_mention),
        })

    return {"type": "doc", "version": 1, "content": content}


def _starts_block(stripped: str) -> bool:
    return (
        stripped.startswith("#")
        or stripped.startswith("```")
        or bool(re.match(r"^[-*]\s+", stripped))
        or bool(re.match(r"^\d+\.\s+", stripped))
    )


def _adf_inline_to_md(nodes: list[dict[str, Any]]) -> str:
    out: list[str] = []
    for n in nodes:
        t = n.get("type")
        if t == "text":
            text = n.get("text", "")
            for mark in n.get("marks", []):
                mt = mark.get("type")
                if mt == "code":
                    text = f"`{text}`"
                elif mt == "strong":
                    text = f"**{text}**"
                elif mt == "em":
                    text = f"*{text}*"
                elif mt == "link":
                    href = mark.get("attrs", {}).get("href", "")
                    text = f"[{text}]({href})"
            out.append(text)
        elif t == "hardBreak":
            out.append("\n")
        elif t == "mention":
            attrs = n.get("attrs", {}) or {}
            account_id = attrs.get("id", "")
            display = attrs.get("text", "") or "@user"
            # ADF mention `text` already includes the leading "@"; strip it for [Name]
            display = display.lstrip("@") or "user"
            out.append(f"@[{display}]({account_id})")
        else:
            # unknown inline — render children if present
            if n.get("content"):
                out.append(_adf_inline_to_md(n["content"]))
    return "".join(out)


def adf_to_markdown(adf: dict[str, Any] | None) -> str:
    if not adf or not isinstance(adf, dict):
        return ""
    content = adf.get("content", [])
    blocks: list[str] = []
    for node in content:
        t = node.get("type")
        children = node.get("content", [])
        if t == "paragraph":
            blocks.append(_adf_inline_to_md(children))
        elif t == "heading":
            level = node.get("attrs", {}).get("level", 1)
            blocks.append("#" * level + " " + _adf_inline_to_md(children))
        elif t == "bulletList":
            lines = []
            for item in children:
                inner = adf_to_markdown({"content": item.get("content", [])})
                lines.append("- " + inner.replace("\n", "\n  "))
            blocks.append("\n".join(lines))
        elif t == "orderedList":
            lines = []
            for idx, item in enumerate(children, 1):
                inner = adf_to_markdown({"content": item.get("content", [])})
                lines.append(f"{idx}. " + inner.replace("\n", "\n   "))
            blocks.append("\n".join(lines))
        elif t == "codeBlock":
            lang = node.get("attrs", {}).get("language", "")
            code = "".join(c.get("text", "") for c in children)
            blocks.append(f"```{lang}\n{code}\n```")
        elif t == "rule":
            blocks.append("---")
        elif t == "blockquote":
            inner = adf_to_markdown({"content": children})
            blocks.append("\n".join("> " + l for l in inner.splitlines()))
        else:
            # fallback: best-effort inline render
            blocks.append(_adf_inline_to_md(children))
    return "\n\n".join(b for b in blocks if b)


# ---------- body input plumbing ----------


def _resolve_body(args: argparse.Namespace, prefill: str = "") -> str:
    """Resolve --data / --file / --edit into a single string. Mutually exclusive."""
    chosen = [selected for selected in (
        args.data is not None,
        args.file is not None,
        bool(args.edit),
    ) if selected]
    if len(chosen) > 1:
        raise JiraError("Use only one of -d / -F / --edit.")
    if args.data is not None:
        return args.data
    if args.file is not None:
        if args.file == "-":
            return sys.stdin.read()
        with open(args.file, "r", encoding="utf-8") as f:
            return f.read()
    if args.edit:
        return _edit_in_editor(prefill)
    raise JiraError("Provide one of -d / -F / --edit.")


def _edit_in_editor(prefill: str) -> str:
    editor = os.environ.get("EDITOR", "vi")
    with tempfile.NamedTemporaryFile(
        mode="w", suffix=".md", delete=False, encoding="utf-8"
    ) as tf:
        tf.write(prefill)
        path = tf.name
    try:
        subprocess.run([editor, path], check=True)
        with open(path, "r", encoding="utf-8") as f:
            content = f.read()
    finally:
        os.unlink(path)
    return content.strip() + "\n"


def _add_body_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("-d", "--data", help="inline content")
    p.add_argument("-F", "--file", help="read from file (use '-' for stdin)")
    p.add_argument("--edit", action="store_true", help="open $EDITOR to compose")


# ---------- formatting helpers ----------


def _print_json(obj: Any) -> None:
    print(json.dumps(obj, indent=2))


def _issue_url(key: str) -> str:
    return f"{_site_url()}/browse/{key}"


def _summary_line(issue: dict[str, Any]) -> str:
    f = issue.get("fields", {})
    return (
        f"{issue.get('key')}  [{f.get('status', {}).get('name', '?')}]"
        f"  {f.get('summary', '')}"
    )


# ---------- subcommand handlers ----------


def _format_user(user: Any, empty: str = "?") -> str:
    """One-line 'Display Name (accountId)' for view output — the accountId is
    what you paste into an @[Name](id) mention."""
    if not isinstance(user, dict) or not user.get("accountId"):
        return empty
    name = user.get("displayName", "?")
    return f"{name} ({user['accountId']})"


def cmd_view(args: argparse.Namespace) -> None:
    issue = _request("GET", f"/rest/api/3/issue/{args.key}")
    f = issue.get("fields", {})

    cache = _load_cache()
    users_seen = [f.get("assignee"), f.get("reporter"), f.get("creator")]
    for c in (f.get("comment") or {}).get("comments", []):
        users_seen.append(c.get("author"))
    for u in users_seen:
        _cache_user(cache, u)
    _save_cache(cache)

    print(f"Key:       {issue.get('key')}")
    print(f"URL:       {_issue_url(issue.get('key', ''))}")
    print(f"Summary:   {f.get('summary', '')}")
    print(f"Type:      {(f.get('issuetype') or {}).get('name', '?')}")
    print(f"Status:    {(f.get('status') or {}).get('name', '?')}")
    print(f"Assignee:  {_format_user(f.get('assignee'), 'Unassigned')}")
    print(f"Reporter:  {_format_user(f.get('reporter'))}")
    print(f"Priority:  {(f.get('priority') or {}).get('name', '?')}")
    print()
    print("Description:")
    print("-" * 60)
    print(adf_to_markdown(f.get("description")) or "(empty)")
    if args.comments:
        print()
        print("Comments:")
        print("-" * 60)
        for c in (f.get("comment") or {}).get("comments", []):
            author = (c.get("author") or {}).get("displayName", "?")
            created = c.get("created", "")
            print(f"\n[{author} @ {created}]")
            print(adf_to_markdown(c.get("body")))


def cmd_update_description(args: argparse.Namespace) -> None:
    prefill = ""
    if args.edit:
        existing = _request("GET", f"/rest/api/3/issue/{args.key}?fields=description")
        prefill = adf_to_markdown(existing.get("fields", {}).get("description"))
    md = _resolve_body(args, prefill=prefill)
    adf = markdown_to_adf(md, resolve_mention=_resolve_account_id)
    _request(
        "PUT",
        f"/rest/api/3/issue/{args.key}",
        {"fields": {"description": adf}},
    )
    _print_json({"key": args.key, "url": _issue_url(args.key)})


CACHE_TABLES = ("tenant", "field_ids", "field_types", "filter_aliases", "filter_names", "filter_jql", "account_ids", "user_names")


def _load_cache() -> dict[str, dict[str, str]]:
    if not os.path.exists(CACHE_PATH):
        return {t: {} for t in CACHE_TABLES}
    with open(CACHE_PATH, "rb") as f:
        data = tomllib.load(f)
    for t in CACHE_TABLES:
        data.setdefault(t, {})
    return data


def _save_cache(cache: dict[str, dict[str, str]]) -> None:
    lines = ["# Auto-generated by jira_api.py. Site-specific cache; do not commit.\n"]
    for table in CACHE_TABLES:
        if not cache.get(table):
            continue
        lines.append(f"\n[{table}]\n")
        for k in sorted(cache[table].keys()):
            # json.dumps gives us a TOML-compatible quoted string for any content
            lines.append(f"{json.dumps(k)} = {json.dumps(cache[table][k])}\n")
    with open(CACHE_PATH, "w", encoding="utf-8") as f:
        f.writelines(lines)


def _normalize_alias(s: str) -> str:
    return re.sub(r"[\s_]+", "-", s.strip().lower())


def _discover_field(alias_or_id: str, cache: dict[str, dict[str, str]]) -> tuple[str, str | None]:
    """Return (field_id, schema_type). Updates cache on hit. Raises JiraError on miss."""
    field_ids = cache["field_ids"]
    field_types = cache["field_types"]

    # raw customfield id passes through
    if alias_or_id.startswith("customfield_") or alias_or_id == "priority":
        return alias_or_id, field_types.get(alias_or_id)

    norm = _normalize_alias(alias_or_id)
    if norm in field_ids:
        fid = field_ids[norm]
        return fid, field_types.get(fid)

    # cache miss: ask JIRA
    fields = _request("GET", "/rest/api/3/field")
    if not isinstance(fields, list):
        raise JiraError("Unexpected response from /rest/api/3/field")
    matches = [
        f for f in fields
        if _normalize_alias(f.get("name", "")) == norm
    ]
    if not matches:
        raise JiraError(
            f"No field matches alias {alias_or_id!r}. "
            f"Run `python3 jira_api.py fields --grep {alias_or_id}` to search, "
            f"or pass the raw customfield_NNNNN id."
        )
    if len(matches) > 1:
        ids = ", ".join(f"{f.get('id')} ({f.get('name')})" for f in matches)
        raise JiraError(
            f"Alias {alias_or_id!r} is ambiguous on this site. Candidates: {ids}. "
            f"Pass the raw customfield_NNNNN id."
        )
    f = matches[0]
    fid = f.get("id", "")
    ftype = (f.get("schema") or {}).get("type")
    field_ids[norm] = fid
    if ftype:
        field_types[fid] = ftype
    _save_cache(cache)
    return fid, ftype


def _looks_like_account_id(s: str) -> bool:
    """JIRA accountIds never contain '@'. Emails always do.

    That single check is enough to disambiguate the two inputs we care about
    here — we don't try to validate accountId shape further (it varies:
    `557058:uuid`, `qm:uuid`, legacy 24-hex)."""
    return "@" not in s


def _cache_user(cache: dict[str, dict[str, str]], user: Any) -> None:
    """Record a JIRA user object into the cache, keyed by accountId.

    Stores two flat tables: `user_names` (accountId → displayName) and, when an
    email is present, `account_ids` (email → accountId). accountId is the only
    unique+stable key — emails can be hidden (GDPR) and display names collide,
    so we never key on name. Safe to call with partial objects or None; only
    the fields actually present are recorded. Does NOT save — caller persists."""
    if not isinstance(user, dict):
        return
    account_id = user.get("accountId")
    if not account_id:
        return
    name = user.get("displayName")
    if name:
        cache["user_names"][account_id] = name
    email = user.get("emailAddress")
    if email:
        cache["account_ids"][email] = account_id


def _resolve_account_id(identifier: str) -> str:
    """Resolve an email or accountId to an accountId for ADF mention/assignee use.

    - If the input has no '@', it's treated as an accountId and returned as-is.
    - Otherwise it's treated as an email and resolved via /rest/api/3/user/search.
    - Email→accountId and accountId→name mappings are cached in .cache.toml.
    - Raises JiraError on zero or multiple matches."""
    if _looks_like_account_id(identifier):
        return identifier

    cache = _load_cache()
    cached = cache["account_ids"].get(identifier)
    if cached:
        return cached

    users = _request(
        "GET",
        "/rest/api/3/user/search?query=" + urllib.parse.quote(identifier),
    )
    if not isinstance(users, list) or not users:
        raise JiraError(
            f"No JIRA user found for {identifier!r}. "
            f"Check the email, or pass the accountId directly."
        )
    if len(users) > 1:
        candidates = ", ".join(
            f"{u.get('displayName', '?')} ({u.get('accountId', '?')})"
            for u in users
        )
        raise JiraError(
            f"Multiple users match {identifier!r}: {candidates}. "
            f"Pass the accountId directly to disambiguate."
        )
    account_id = users[0].get("accountId")
    if not account_id:
        raise JiraError(
            f"User search for {identifier!r} returned no accountId: {users[0]!r}"
        )
    _cache_user(cache, users[0])
    # Key the lookup on the identifier the caller actually passed, in case the
    # site's emailAddress differs in case/alias from the query string.
    cache["account_ids"][identifier] = account_id
    _save_cache(cache)
    return account_id


def _coerce_field_value(field_type: str | None, raw: str) -> Any:
    if field_type == "number":
        try:
            v = float(raw)
        except ValueError as e:
            raise JiraError(f"field requires a number, got {raw!r}") from e
        return int(v) if v.is_integer() else v
    return raw


def cmd_update_field(args: argparse.Namespace) -> None:
    cache = _load_cache()
    field_id, field_type = _discover_field(args.field, cache)
    value = _coerce_field_value(field_type, args.value)
    _request(
        "PUT",
        f"/rest/api/3/issue/{args.key}",
        {"fields": {field_id: value}},
    )
    _print_json({
        "key": args.key,
        "field": field_id,
        "value": value,
        "url": _issue_url(args.key),
    })


def cmd_fields(args: argparse.Namespace) -> None:
    """List/search fields on this site. Useful for finding customfield_NNNNN ids."""
    fields = _request("GET", "/rest/api/3/field")
    if not isinstance(fields, list):
        raise JiraError("Unexpected response from /rest/api/3/field")
    needle = (args.grep or "").lower()
    rows = [
        f for f in fields
        if not needle or needle in (f.get("name") or "").lower() or needle in (f.get("id") or "").lower()
    ]
    for f in rows:
        ftype = (f.get("schema") or {}).get("type", "?")
        print(f"  {f.get('id'):<25} {ftype:<10} {f.get('name')}")
    if not rows:
        print(f"(no fields match {args.grep!r})")


def cmd_update_priority(args: argparse.Namespace) -> None:
    _request(
        "PUT",
        f"/rest/api/3/issue/{args.key}",
        {"fields": {"priority": {"name": args.priority}}},
    )
    _print_json({
        "key": args.key,
        "priority": args.priority,
        "url": _issue_url(args.key),
    })


def cmd_create(args: argparse.Namespace) -> None:
    md = ""
    if args.data is not None or args.file is not None or args.edit:
        md = _resolve_body(args)
    fields: dict[str, Any] = {
        "project": {"key": args.project},
        "summary": args.summary,
        "issuetype": {"name": args.type},
    }
    if md.strip():
        fields["description"] = markdown_to_adf(md, resolve_mention=_resolve_account_id)
    if args.assignee:
        fields["assignee"] = {"accountId": _resolve_account_id(args.assignee)}
    if args.priority:
        fields["priority"] = {"name": args.priority}
    if args.labels:
        fields["labels"] = args.labels
    resp = _request("POST", "/rest/api/3/issue", {"fields": fields})
    key = resp.get("key", "")
    _print_json({"key": key, "url": _issue_url(key)})


def cmd_transitions(args: argparse.Namespace) -> None:
    resp = _request("GET", f"/rest/api/3/issue/{args.key}/transitions")
    rows = []
    for t in resp.get("transitions", []):
        rows.append({
            "id": t.get("id"),
            "name": t.get("name"),
            "to": (t.get("to") or {}).get("name"),
        })
    for r in rows:
        print(f"  {r['id']:>4}  {r['name']:<25}  → {r['to']}")
    if not rows:
        print("(no transitions available — check workflow permissions)")


def cmd_transition(args: argparse.Namespace) -> None:
    resp = _request("GET", f"/rest/api/3/issue/{args.key}/transitions")
    transitions = resp.get("transitions", [])
    target = None
    if args.id:
        target = next((t for t in transitions if t.get("id") == args.id), None)
    elif args.to:
        # match by transition name OR target status name, case-insensitive
        needle = args.to.lower()
        target = next(
            (
                t for t in transitions
                if t.get("name", "").lower() == needle
                or (t.get("to") or {}).get("name", "").lower() == needle
            ),
            None,
        )
    if not target:
        avail = ", ".join(f"{t.get('name')} → {(t.get('to') or {}).get('name')}" for t in transitions)
        raise JiraError(
            f"No matching transition for {args.key}. Available: {avail or '(none)'}"
        )
    _request(
        "POST",
        f"/rest/api/3/issue/{args.key}/transitions",
        {"transition": {"id": target["id"]}},
    )
    _print_json({
        "key": args.key,
        "transitioned_to": (target.get("to") or {}).get("name"),
        "url": _issue_url(args.key),
    })


def cmd_comment(args: argparse.Namespace) -> None:
    md = _resolve_body(args)
    adf = markdown_to_adf(md, resolve_mention=_resolve_account_id)
    resp = _request(
        "POST",
        f"/rest/api/3/issue/{args.key}/comment",
        {"body": adf},
    )
    _print_json({
        "id": resp.get("id"),
        "issue": args.key,
        "url": _issue_url(args.key),
    })


def _resolve_filter(alias_or_id: str, cache: dict[str, dict[str, str]]) -> str:
    """Return a numeric filter id given a number or a saved alias."""
    if alias_or_id.isdigit():
        return alias_or_id
    aliases = cache.get("filter_aliases", {})
    norm = _normalize_alias(alias_or_id)
    if norm not in aliases:
        known = ", ".join(sorted(aliases.keys())) or "(none)"
        raise JiraError(
            f"Unknown filter alias {alias_or_id!r}. Known aliases: {known}. "
            f"Save with: jira_api.py filter-save <alias> <id>"
        )
    return aliases[norm]


def _clean_jql(jql: str) -> str:
    """Undo shell-quoting damage: zsh/bash bang-history can insert a backslash
    before `!` even inside single quotes. JQL has no legitimate `\\!` escape,
    so stripping it is safe."""
    return jql.replace("\\!", "!")


def cmd_search(args: argparse.Namespace) -> None:
    if not args.jql and not args.filter:
        raise JiraError("Provide --jql, --filter, or both.")

    jql_parts: list[str] = []
    if args.filter:
        cache = _load_cache()
        filter_id = _resolve_filter(args.filter, cache)
        jql_parts.append(f"filter = {filter_id}")
    if args.jql:
        jql_parts.append(_clean_jql(args.jql))
    jql = " AND ".join(jql_parts)

    body: dict[str, Any] = {
        "jql": jql,
        "fields": ["summary", "status", "assignee", "issuetype"],
        "maxResults": args.limit,
    }
    if args.next_page_token:
        body["nextPageToken"] = args.next_page_token
    resp = _request("POST", "/rest/api/3/search/jql", body)
    issues = resp.get("issues", [])
    for i in issues:
        print(_summary_line(i))
    if not resp.get("isLast", True):
        token = resp.get("nextPageToken", "")
        print(
            f"\n(more results — re-run with --next-page-token {token})",
            file=sys.stderr,
        )


def _fetch_filter(filter_id: str) -> dict[str, Any]:
    info = _request("GET", f"/rest/api/3/filter/{filter_id}")
    if not isinstance(info, dict) or "id" not in info:
        raise JiraError(f"Filter {filter_id} not found or not visible to this token.")
    return info


def _store_filter(cache: dict[str, dict[str, str]], info: dict[str, Any]) -> None:
    fid = str(info.get("id"))
    cache["filter_names"][fid] = info.get("name", "")
    cache["filter_jql"][fid] = info.get("jql", "")


def cmd_filter_save(args: argparse.Namespace) -> None:
    if not args.id.isdigit():
        raise JiraError(f"Filter id must be numeric, got {args.id!r}.")
    info = _fetch_filter(args.id)
    cache = _load_cache()
    norm = _normalize_alias(args.alias)
    cache["filter_aliases"][norm] = args.id
    _store_filter(cache, info)
    _save_cache(cache)
    _print_json({
        "alias": norm,
        "filter_id": args.id,
        "filter_name": info.get("name", ""),
        "owner": (info.get("owner") or {}).get("displayName", "?"),
        "jql": info.get("jql", ""),
    })


def cmd_filters(args: argparse.Namespace) -> None:
    cache = _load_cache()
    aliases = cache.get("filter_aliases", {})
    names = cache.get("filter_names", {})
    if not aliases:
        print("(no saved filters — use `filter-save <alias> <id>`)")
        return
    for alias in sorted(aliases.keys()):
        fid = aliases[alias]
        name = names.get(fid, "")
        print(f"  {alias:<20} {fid:>8}  {name}")


def cmd_filter_show(args: argparse.Namespace) -> None:
    cache = _load_cache()
    if args.target.isdigit():
        fid = args.target
    else:
        fid = _resolve_filter(args.target, cache)

    if args.refresh or fid not in cache.get("filter_jql", {}):
        info = _fetch_filter(fid)
        _store_filter(cache, info)
        _save_cache(cache)
        name = info.get("name", "")
        jql = info.get("jql", "")
        owner = (info.get("owner") or {}).get("displayName", "?")
        source = "fresh"
    else:
        name = cache["filter_names"].get(fid, "")
        jql = cache["filter_jql"].get(fid, "")
        owner = "(cached — use --refresh for current owner)"
        source = "cached"

    print(f"Filter:  {fid}  ({source})")
    print(f"Name:    {name}")
    print(f"Owner:   {owner}")
    print("JQL:")
    for line in (jql or "(empty)").splitlines() or ["(empty)"]:
        print(f"  {line}")


def cmd_filter_forget(args: argparse.Namespace) -> None:
    cache = _load_cache()
    norm = _normalize_alias(args.alias)
    aliases = cache.get("filter_aliases", {})
    if norm not in aliases:
        raise JiraError(f"No alias named {args.alias!r}.")
    fid = aliases.pop(norm)
    # if no other alias points at this id, drop its cached metadata too
    if fid not in aliases.values():
        cache.get("filter_names", {}).pop(fid, None)
        cache.get("filter_jql", {}).pop(fid, None)
    _save_cache(cache)
    _print_json({"removed": norm, "was_filter_id": fid})


# ---------- arg parsing ----------


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="jira_api.py", description="JIRA Cloud helper")
    sub = p.add_subparsers(dest="cmd", required=True)

    pv = sub.add_parser("view", help="show issue details")
    pv.add_argument("key")
    pv.add_argument("--comments", action="store_true", help="include comments")
    pv.set_defaults(func=cmd_view)

    pu = sub.add_parser(
        "update-description",
        help="replace description (Markdown → ADF)",
    )
    pu.add_argument("key")
    _add_body_args(pu)
    pu.set_defaults(func=cmd_update_description)

    pp = sub.add_parser("update-priority", help="set issue priority")
    pp.add_argument("key")
    pp.add_argument(
        "--priority",
        required=True,
        help='priority name, e.g. "Highest", "High", "Medium", "Low", "Lowest"',
    )
    pp.set_defaults(func=cmd_update_priority)

    pf = sub.add_parser(
        "update-field",
        help="set a single simple field (number/string). Aliases auto-resolve via the JIRA fields API and cache to .cache.toml.",
    )
    pf.add_argument("key")
    pf.add_argument(
        "--field",
        required=True,
        help="field name (e.g. 'Story Points') or raw customfield id",
    )
    pf.add_argument("--value", required=True, help="new value")
    pf.set_defaults(func=cmd_update_field)

    pfl = sub.add_parser("fields", help="list or search fields on this site")
    pfl.add_argument("--grep", help="substring filter on field name or id")
    pfl.set_defaults(func=cmd_fields)

    pc = sub.add_parser("create", help="create a new issue")
    pc.add_argument("--project", required=True, help="project key (e.g. ABC)")
    pc.add_argument("--type", required=True, help="issue type name (e.g. Story, Task, Bug)")
    pc.add_argument("--summary", required=True)
    pc.add_argument("--assignee", help="accountId or email")
    pc.add_argument("--priority")
    pc.add_argument("--labels", nargs="*")
    _add_body_args(pc)
    pc.set_defaults(func=cmd_create)

    pt = sub.add_parser("transitions", help="list available transitions for an issue")
    pt.add_argument("key")
    pt.set_defaults(func=cmd_transitions)

    px = sub.add_parser("transition", help="apply a transition")
    px.add_argument("key")
    g = px.add_mutually_exclusive_group(required=True)
    g.add_argument("--to", help="transition or target status name (case-insensitive)")
    g.add_argument("--id", help="transition id (from `transitions`)")
    px.set_defaults(func=cmd_transition)

    pcm = sub.add_parser("comment", help="add a comment")
    pcm.add_argument("key")
    _add_body_args(pcm)
    pcm.set_defaults(func=cmd_comment)

    ps = sub.add_parser("search", help="search by JQL and/or saved filter")
    ps.add_argument(
        "--jql",
        help='e.g. "project = ABC AND status = Open". Combined with --filter via AND if both given.',
    )
    ps.add_argument(
        "--filter",
        help="saved filter id (numeric) or alias (see `filters`, `filter-save`)",
    )
    ps.add_argument("--limit", type=int, default=DEFAULT_SEARCH_LIMIT)
    ps.add_argument(
        "--next-page-token",
        help="cursor from a previous page (printed to stderr when more results exist)",
    )
    ps.set_defaults(func=cmd_search)

    pfs = sub.add_parser(
        "filter-save",
        help="register an alias for a JIRA saved filter (validated against the API)",
    )
    pfs.add_argument("alias", help="short name to use later, e.g. 'mine'")
    pfs.add_argument("id", help="numeric filter id (from the URL ?filter=NNNN)")
    pfs.set_defaults(func=cmd_filter_save)

    pfsl = sub.add_parser("filters", help="list saved filter aliases")
    pfsl.set_defaults(func=cmd_filters)

    pfsh = sub.add_parser(
        "filter-show",
        help="print a filter's name + JQL (cached; use --refresh to re-fetch)",
    )
    pfsh.add_argument("target", help="alias or numeric filter id")
    pfsh.add_argument("--refresh", action="store_true", help="bypass cache and re-fetch")
    pfsh.set_defaults(func=cmd_filter_show)

    pff = sub.add_parser("filter-forget", help="remove a saved alias")
    pff.add_argument("alias")
    pff.set_defaults(func=cmd_filter_forget)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        args.func(args)
    except JiraError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
