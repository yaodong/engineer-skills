#!/usr/bin/env python3
"""Confluence Cloud REST API helper for wiki page operations.

Auth: env vars (HTTP Basic). Site/email are shared across Atlassian products:
  - ATLASSIAN_BASE_URL    (e.g. https://yourcompany.atlassian.net)
  - ATLASSIAN_EMAIL
  - CONFLUENCE_API_TOKEN  (product-specific scoped token)
  - ATLASSIAN_CLOUD_ID    (optional, auto-discovered)

Page bodies are stored in Confluence "storage" format (XHTML-ish).
This tool accepts Markdown on input and renders storage back to Markdown
on output.
"""

from __future__ import annotations

import argparse
import base64
import html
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
from html.parser import HTMLParser
from typing import Any


DEFAULT_SEARCH_LIMIT = 25
CACHE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".cache.toml")


class ConfluenceError(RuntimeError):
    pass


# ---------- auth & http ----------


def _site_url() -> str:
    url = os.environ.get("ATLASSIAN_BASE_URL")
    if not url:
        raise ConfluenceError(
            "Set ATLASSIAN_BASE_URL (e.g. https://yourcompany.atlassian.net)."
        )
    return url.rstrip("/")


def _discover_cloud_id(site: str) -> str:
    req = urllib.request.Request(site + "/_edge/tenant_info")
    req.add_header("Accept", "application/json")
    try:
        with urllib.request.urlopen(req) as resp:
            data = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise ConfluenceError(
            f"cloudId discovery failed at {site}/_edge/tenant_info -> HTTP {e.code}. "
            f"Verify ATLASSIAN_BASE_URL points to your *.atlassian.net site."
        ) from e
    cloud_id = data.get("cloudId")
    if not cloud_id:
        raise ConfluenceError(f"tenant_info did not return a cloudId: {data!r}")
    return cloud_id


def _get_cloud_id() -> str:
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
    return f"https://api.atlassian.com/ex/confluence/{_get_cloud_id()}"


def _auth_header() -> str:
    email = os.environ.get("ATLASSIAN_EMAIL")
    token = os.environ.get("CONFLUENCE_API_TOKEN")
    if not email or not token:
        raise ConfluenceError(
            "Set ATLASSIAN_EMAIL and CONFLUENCE_API_TOKEN. Create a token at "
            "https://id.atlassian.com/manage-profile/security/api-tokens"
        )
    raw = f"{email}:{token}".encode()
    return "Basic " + base64.b64encode(raw).decode()


def _explain_http_error(method: str, url: str, code: int, detail: str) -> str:
    if code == 401:
        return (
            f"{method} {url} -> 401 Unauthorized. "
            "Check ATLASSIAN_EMAIL and CONFLUENCE_API_TOKEN. If using a legacy "
            "(unscoped) token, switch to a scoped token — this tool routes through "
            "the api.atlassian.com gateway, which only accepts scoped tokens.\n"
            + detail
        )
    if code == 403:
        return (
            f"{method} {url} -> 403 Forbidden. "
            "Token lacks permission on this space, or scoped token missing required scope.\n"
            + detail
        )
    if code == 404:
        return (
            f"{method} {url} -> 404 Not Found. "
            "Page/space doesn't exist, or token can't see it.\n" + detail
        )
    if code == 409:
        return (
            f"{method} {url} -> 409 Conflict. "
            "The page version you sent is stale. Re-fetch the page and retry with "
            "the current version number.\n" + detail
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
        raise ConfluenceError(_explain_http_error(method, url, e.code, detail)) from e
    except urllib.error.URLError as e:
        raise ConfluenceError(f"{method} {url} -> network error: {e.reason}") from e


# ---------- markdown <-> Confluence storage format ----------
#
# "Storage format" is XHTML-ish: standard HTML tags for headings/lists/etc plus
# Confluence-specific <ac:*> macro tags. We convert a useful subset:
#   <p>, <h1>..<h6>, <ul>/<ol>/<li>, <strong>/<b>, <em>/<i>, <code>, <a href>,
#   <ac:structured-macro ac:name="code"> (fenced code blocks), <br/>, <hr/>.
# Anything else round-trips as plain text (best effort).


_MD_INLINE_PATTERN = re.compile(
    r"(`[^`]+`)"               # inline code
    r"|(\*\*[^*]+\*\*)"        # bold
    r"|(\*[^*]+\*)"            # italic
    r"|(\[[^\]]+\]\([^)]+\))"  # link
)


def _esc(text: str) -> str:
    return html.escape(text, quote=True)


def _md_inline_to_storage(text: str) -> str:
    out: list[str] = []
    pos = 0
    for m in _MD_INLINE_PATTERN.finditer(text):
        if m.start() > pos:
            out.append(_esc(text[pos : m.start()]))
        token = m.group(0)
        if token.startswith("`"):
            out.append(f"<code>{_esc(token[1:-1])}</code>")
        elif token.startswith("**"):
            out.append(f"<strong>{_esc(token[2:-2])}</strong>")
        elif token.startswith("*"):
            out.append(f"<em>{_esc(token[1:-1])}</em>")
        elif token.startswith("["):
            link_m = re.match(r"\[([^\]]+)\]\(([^)]+)\)", token)
            if link_m:
                label, href = link_m.group(1), link_m.group(2)
                out.append(f'<a href="{_esc(href)}">{_esc(label)}</a>')
        pos = m.end()
    if pos < len(text):
        out.append(_esc(text[pos:]))
    return "".join(out)


def _starts_block(stripped: str) -> bool:
    return (
        stripped.startswith("#")
        or stripped.startswith("```")
        or bool(re.match(r"^[-*]\s+", stripped))
        or bool(re.match(r"^\d+\.\s+", stripped))
    )


def markdown_to_storage(md: str) -> str:
    """Convert a Markdown string to Confluence storage XHTML."""
    lines = md.splitlines()
    out: list[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        if not stripped:
            i += 1
            continue

        # fenced code block -> Confluence code macro
        if stripped.startswith("```"):
            lang = stripped[3:].strip()
            code_lines: list[str] = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            i += 1  # consume closing fence
            body = "\n".join(code_lines)
            macro = (
                '<ac:structured-macro ac:name="code">'
                + (
                    f'<ac:parameter ac:name="language">{_esc(lang)}</ac:parameter>'
                    if lang
                    else ""
                )
                + f"<ac:plain-text-body><![CDATA[{body}]]></ac:plain-text-body>"
                + "</ac:structured-macro>"
            )
            out.append(macro)
            continue

        # heading
        h_match = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if h_match:
            level = len(h_match.group(1))
            out.append(
                f"<h{level}>{_md_inline_to_storage(h_match.group(2))}</h{level}>"
            )
            i += 1
            continue

        # bullet list
        if re.match(r"^[-*]\s+", stripped):
            items: list[str] = []
            while i < len(lines) and re.match(r"^[-*]\s+", lines[i].strip()):
                item_text = re.sub(r"^[-*]\s+", "", lines[i].strip())
                items.append(f"<li>{_md_inline_to_storage(item_text)}</li>")
                i += 1
            out.append("<ul>" + "".join(items) + "</ul>")
            continue

        # ordered list
        if re.match(r"^\d+\.\s+", stripped):
            items = []
            while i < len(lines) and re.match(r"^\d+\.\s+", lines[i].strip()):
                item_text = re.sub(r"^\d+\.\s+", "", lines[i].strip())
                items.append(f"<li>{_md_inline_to_storage(item_text)}</li>")
                i += 1
            out.append("<ol>" + "".join(items) + "</ol>")
            continue

        # paragraph: consume until blank line or new block
        para_lines = [line]
        i += 1
        while i < len(lines) and lines[i].strip() and not _starts_block(lines[i].strip()):
            para_lines.append(lines[i])
            i += 1
        para_text = " ".join(l.strip() for l in para_lines)
        out.append(f"<p>{_md_inline_to_storage(para_text)}</p>")

    return "".join(out)


class _StorageToMd(HTMLParser):
    """Best-effort XHTML/storage -> Markdown converter."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.list_stack: list[tuple[str, int]] = []  # ("ul"/"ol", index)
        self.in_code_block = False
        self.code_lang = ""
        self.code_buffer: list[str] = []
        self.in_macro: str | None = None
        self.in_macro_param: str | None = None
        self.in_plain_body = False

    # blocks
    _BLOCK_OPEN = {"p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "br", "hr", "ul", "ol"}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = dict(attrs)
        if tag in {"strong", "b"}:
            self.parts.append("**")
        elif tag in {"em", "i"}:
            self.parts.append("*")
        elif tag == "code" and not self.in_code_block:
            self.parts.append("`")
        elif tag == "a":
            self.parts.append("[")
        elif tag.startswith("h") and len(tag) == 2 and tag[1].isdigit():
            self._newline_block()
            self.parts.append("#" * int(tag[1]) + " ")
        elif tag == "p":
            self._newline_block()
        elif tag == "ul":
            self._newline_block()
            self.list_stack.append(("ul", 0))
        elif tag == "ol":
            self._newline_block()
            self.list_stack.append(("ol", 0))
        elif tag == "li":
            self._newline_single()
            if self.list_stack:
                kind, idx = self.list_stack[-1]
                idx += 1
                self.list_stack[-1] = (kind, idx)
                self.parts.append("- " if kind == "ul" else f"{idx}. ")
            else:
                self.parts.append("- ")
        elif tag == "br":
            self.parts.append("\n")
        elif tag == "hr":
            self._newline_block()
            self.parts.append("---")
        elif tag == "ac:structured-macro":
            self.in_macro = a.get("ac:name")
            if self.in_macro == "code":
                self.in_code_block = True
                self.code_lang = ""
                self.code_buffer = []
        elif tag == "ac:parameter":
            self.in_macro_param = a.get("ac:name")
        elif tag == "ac:plain-text-body":
            self.in_plain_body = True
        # other tags: ignore opening (content still flows through handle_data)

    def handle_endtag(self, tag: str) -> None:
        if tag in {"strong", "b"}:
            self.parts.append("**")
        elif tag in {"em", "i"}:
            self.parts.append("*")
        elif tag == "code" and not self.in_code_block:
            self.parts.append("`")
        elif tag == "a":
            href = self._pop_href()
            self.parts.append(f"]({href})")
        elif tag == "li":
            self.parts.append("\n")
        elif tag == "p" or (
            tag.startswith("h") and len(tag) == 2 and tag[1].isdigit()
        ):
            self.parts.append("\n")
        elif tag in {"ul", "ol"}:
            if self.list_stack:
                self.list_stack.pop()
            self.parts.append("\n")
        elif tag == "ac:structured-macro":
            if self.in_macro == "code":
                code = "".join(self.code_buffer)
                self._newline_block()
                self.parts.append(f"```{self.code_lang}\n{code}\n```\n")
                self.in_code_block = False
                self.code_lang = ""
                self.code_buffer = []
            self.in_macro = None
        elif tag == "ac:parameter":
            self.in_macro_param = None
        elif tag == "ac:plain-text-body":
            self.in_plain_body = False

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        # <br/> and <hr/>
        if tag == "br":
            self.parts.append("\n")
        elif tag == "hr":
            self._newline_block()
            self.parts.append("---\n")

    # this catches CDATA inside <ac:plain-text-body>
    def handle_data(self, data: str) -> None:
        if self.in_code_block and self.in_plain_body:
            self.code_buffer.append(data)
            return
        if self.in_macro_param == "language" and self.in_macro == "code":
            self.code_lang = data.strip()
            return
        self.parts.append(data)

    # --- helpers ---

    def _newline_block(self) -> None:
        if not self.parts:
            return
        tail = "".join(self.parts)[-2:]
        if tail.endswith("\n\n"):
            return
        if tail.endswith("\n"):
            self.parts.append("\n")
        else:
            self.parts.append("\n\n")

    def _newline_single(self) -> None:
        """Ensure exactly one trailing newline (for list items)."""
        if not self.parts:
            return
        if not "".join(self.parts).endswith("\n"):
            self.parts.append("\n")

    def _pop_href(self) -> str:
        # We didn't track href in starttag; refetch from last <a> attributes via parts trick.
        # Simpler: stash hrefs as we open <a>; do that here via attribute interception.
        return self._last_href or ""

    # We need to capture href; handle via overriding handle_starttag for <a> specifically.
    _last_href: str = ""


# Patch _StorageToMd.handle_starttag to capture href without rewriting the whole thing.
_orig_start = _StorageToMd.handle_starttag


def _patched_start(self: _StorageToMd, tag: str, attrs: list[tuple[str, str | None]]) -> None:
    if tag == "a":
        self._last_href = dict(attrs).get("href", "") or ""
    _orig_start(self, tag, attrs)


_StorageToMd.handle_starttag = _patched_start  # type: ignore[assignment]


_CDATA_RE = re.compile(r"<!\[CDATA\[(.*?)\]\]>", re.DOTALL)


def storage_to_markdown(storage: str | None) -> str:
    if not storage:
        return ""
    # html.parser doesn't expose CDATA via handle_data. Extract CDATA bodies
    # ahead of parsing, replace each with a placeholder, then splice back in.
    cdata_bodies: list[str] = []

    def _stash(m: re.Match[str]) -> str:
        cdata_bodies.append(m.group(1))
        return f"\x00CDATA{len(cdata_bodies) - 1}\x00"

    prepared = _CDATA_RE.sub(_stash, storage)
    parser = _StorageToMd()
    parser.feed(prepared)
    parser.close()
    text = "".join(parser.parts)

    def _restore(m: re.Match[str]) -> str:
        idx = int(m.group(1))
        return cdata_bodies[idx] if 0 <= idx < len(cdata_bodies) else ""

    text = re.sub(r"\x00CDATA(\d+)\x00", _restore, text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


# ---------- body input plumbing (mirrors jira-tickets) ----------


def _resolve_body(args: argparse.Namespace, prefill: str = "") -> str:
    chosen = [selected for selected in (
        args.data is not None,
        args.file is not None,
        bool(args.edit),
    ) if selected]
    if len(chosen) > 1:
        raise ConfluenceError("Use only one of -d / -F / --edit.")
    if args.data is not None:
        return args.data
    if args.file is not None:
        if args.file == "-":
            return sys.stdin.read()
        with open(args.file, "r", encoding="utf-8") as f:
            return f.read()
    if args.edit:
        return _edit_in_editor(prefill)
    raise ConfluenceError("Provide one of -d / -F / --edit.")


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


# ---------- cache ----------


CACHE_TABLES = ("tenant",)


def _load_cache() -> dict[str, dict[str, str]]:
    if not os.path.exists(CACHE_PATH):
        return {t: {} for t in CACHE_TABLES}
    with open(CACHE_PATH, "rb") as f:
        data = tomllib.load(f)
    for t in CACHE_TABLES:
        data.setdefault(t, {})
    return data


def _save_cache(cache: dict[str, dict[str, str]]) -> None:
    lines = ["# Auto-generated by confluence_api.py. Site-specific cache; do not commit.\n"]
    for table in CACHE_TABLES:
        if not cache.get(table):
            continue
        lines.append(f"\n[{table}]\n")
        for k in sorted(cache[table].keys()):
            v = cache[table][k]
            lines.append(f'"{k}" = "{v}"\n')
    with open(CACHE_PATH, "w", encoding="utf-8") as f:
        f.writelines(lines)


# ---------- formatting helpers ----------


def _print_json(obj: Any) -> None:
    print(json.dumps(obj, indent=2))


def _page_url(page: dict[str, Any]) -> str:
    """Build a user-facing /wiki/spaces/.../pages/... URL when possible."""
    links = page.get("_links", {}) or {}
    webui = links.get("webui")
    if webui:
        # webui is relative to /wiki on the site
        return f"{_site_url()}/wiki{webui}"
    pid = page.get("id", "")
    return f"{_site_url()}/wiki/pages/viewpage.action?pageId={pid}"


# ---------- subcommand handlers ----------


def cmd_view(args: argparse.Namespace) -> None:
    path = (
        f"/wiki/api/v2/pages/{args.id}"
        f"?body-format=storage"
    )
    page = _request("GET", path)
    print(f"ID:        {page.get('id')}")
    print(f"Title:     {page.get('title', '')}")
    print(f"Space:     {page.get('spaceId', '?')}")
    print(f"Status:    {page.get('status', '?')}")
    version = page.get("version") or {}
    print(f"Version:   {version.get('number', '?')}  ({version.get('createdAt', '?')})")
    print(f"URL:       {_page_url(page)}")
    print()
    print("Body:")
    print("-" * 60)
    body = (page.get("body") or {}).get("storage", {}).get("value", "")
    print(storage_to_markdown(body) or "(empty)")


def cmd_save(args: argparse.Namespace) -> None:
    """Read a page and write its body (Markdown) to a file."""
    page = _request("GET", f"/wiki/api/v2/pages/{args.id}?body-format=storage")
    body = (page.get("body") or {}).get("storage", {}).get("value", "")
    md = storage_to_markdown(body)
    title = page.get("title", "")
    out_path = args.output
    if out_path == "-":
        if title:
            print(f"# {title}\n")
        print(md)
    else:
        with open(out_path, "w", encoding="utf-8") as f:
            if title:
                f.write(f"# {title}\n\n")
            f.write(md)
            if not md.endswith("\n"):
                f.write("\n")
        _print_json({"id": args.id, "title": title, "saved_to": out_path})


def cmd_update(args: argparse.Namespace) -> None:
    """Replace a page's body (and optionally its title). Bumps version automatically."""
    current = _request("GET", f"/wiki/api/v2/pages/{args.id}?body-format=storage")
    cur_version = ((current.get("version") or {}).get("number")) or 0
    cur_title = current.get("title", "")
    cur_status = current.get("status", "current")
    cur_body = (current.get("body") or {}).get("storage", {}).get("value", "")

    prefill = storage_to_markdown(cur_body) if args.edit else ""
    md = _resolve_body(args, prefill=prefill)
    storage = markdown_to_storage(md)

    new_title = args.title or cur_title
    body = {
        "id": args.id,
        "status": cur_status,
        "title": new_title,
        "body": {"representation": "storage", "value": storage},
        "version": {"number": cur_version + 1, "message": args.message or ""},
    }
    resp = _request("PUT", f"/wiki/api/v2/pages/{args.id}", body)
    _print_json({
        "id": args.id,
        "title": new_title,
        "version": (resp.get("version") or {}).get("number"),
        "url": _page_url(resp),
    })


def cmd_comments(args: argparse.Namespace) -> None:
    """List footer (and optionally inline) comments on a page."""
    sections: list[tuple[str, list[dict[str, Any]]]] = []

    footer = _request(
        "GET",
        f"/wiki/api/v2/pages/{args.id}/footer-comments?body-format=storage&limit={args.limit}",
    )
    sections.append(("Footer comments", footer.get("results", [])))

    if args.inline:
        inline = _request(
            "GET",
            f"/wiki/api/v2/pages/{args.id}/inline-comments?body-format=storage&limit={args.limit}",
        )
        sections.append(("Inline comments", inline.get("results", [])))

    for label, results in sections:
        print(f"{label}: {len(results)}")
        print("-" * 60)
        if not results:
            print("(none)")
        for c in results:
            cid = c.get("id")
            ver = c.get("version") or {}
            author = ver.get("authorId", "?")
            created = ver.get("createdAt", "")
            body = (c.get("body") or {}).get("storage", {}).get("value", "")
            print(f"\n[id={cid}  author={author}  @ {created}]")
            print(storage_to_markdown(body))
        print()


def cmd_reply(args: argparse.Namespace) -> None:
    """Reply to an existing footer comment (creates a child footer comment)."""
    md = _resolve_body(args)
    storage = markdown_to_storage(md)
    body = {
        "parentCommentId": args.comment_id,
        "body": {"representation": "storage", "value": storage},
    }
    resp = _request("POST", "/wiki/api/v2/footer-comments", body)
    _print_json({
        "id": resp.get("id"),
        "parent": args.comment_id,
        "page_id": resp.get("pageId"),
    })


def cmd_comment(args: argparse.Namespace) -> None:
    """Add a top-level footer comment to a page."""
    md = _resolve_body(args)
    storage = markdown_to_storage(md)
    body = {
        "pageId": args.id,
        "body": {"representation": "storage", "value": storage},
    }
    resp = _request("POST", "/wiki/api/v2/footer-comments", body)
    _print_json({
        "id": resp.get("id"),
        "page_id": args.id,
    })


def cmd_search(args: argparse.Namespace) -> None:
    """CQL search via the v1 search endpoint (no v2 equivalent yet)."""
    cql = args.cql
    if args.mine:
        # combine with anything user passed; default to pages by current user
        clause = "type = page AND creator = currentUser()"
        cql = f"({cql}) AND {clause}" if cql else clause
    if not cql:
        raise ConfluenceError("Provide --cql or --mine.")
    qs = urllib.parse.urlencode({"cql": cql, "limit": args.limit})
    resp = _request("GET", f"/wiki/rest/api/search?{qs}")
    results = resp.get("results", [])
    for r in results:
        content = r.get("content") or {}
        title = r.get("title") or content.get("title") or "(untitled)"
        ctype = content.get("type", "?")
        cid = content.get("id", "?")
        space = (content.get("space") or {}).get("key", "?")
        print(f"  {cid:<10}  [{ctype:<7}]  {space:<8}  {title}")
    if not results:
        print("(no results)")


# ---------- arg parsing ----------


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="confluence_api.py", description="Confluence Cloud helper")
    sub = p.add_subparsers(dest="cmd", required=True)

    pv = sub.add_parser("view", help="show a page (Markdown render of body)")
    pv.add_argument("id", help="page id")
    pv.set_defaults(func=cmd_view)

    psv = sub.add_parser("save", help="save a page body to a Markdown file")
    psv.add_argument("id", help="page id")
    psv.add_argument(
        "-o", "--output", required=True,
        help="output Markdown file (use '-' for stdout)",
    )
    psv.set_defaults(func=cmd_save)

    pu = sub.add_parser(
        "update",
        help="replace page body (Markdown → storage). Optionally retitle.",
    )
    pu.add_argument("id", help="page id")
    pu.add_argument("--title", help="new title (default: keep existing)")
    pu.add_argument("--message", help="version message / changelog note")
    _add_body_args(pu)
    pu.set_defaults(func=cmd_update)

    pc = sub.add_parser("comments", help="list comments on a page")
    pc.add_argument("id", help="page id")
    pc.add_argument("--inline", action="store_true", help="also list inline comments")
    pc.add_argument("--limit", type=int, default=DEFAULT_SEARCH_LIMIT)
    pc.set_defaults(func=cmd_comments)

    pcm = sub.add_parser("comment", help="add a top-level footer comment to a page")
    pcm.add_argument("id", help="page id")
    _add_body_args(pcm)
    pcm.set_defaults(func=cmd_comment)

    pr = sub.add_parser("reply", help="reply to an existing footer comment")
    pr.add_argument("comment_id", help="parent comment id")
    _add_body_args(pr)
    pr.set_defaults(func=cmd_reply)

    ps = sub.add_parser("search", help="search via CQL")
    ps.add_argument("--cql", help='e.g. "space = ENG AND type = page AND title ~ \\"oncall\\""')
    ps.add_argument("--mine", action="store_true", help="restrict to pages you created")
    ps.add_argument("--limit", type=int, default=DEFAULT_SEARCH_LIMIT)
    ps.set_defaults(func=cmd_search)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        args.func(args)
    except ConfluenceError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
