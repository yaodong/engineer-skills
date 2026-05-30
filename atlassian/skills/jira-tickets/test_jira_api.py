"""Tests for jira_api.py mention support.

Run with: python3 -m unittest test_jira_api
"""

from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

import jira_api


class MarkdownMentionToAdfTest(unittest.TestCase):
    def test_mention_alone_in_paragraph(self):
        adf = jira_api.markdown_to_adf("@[Alice](alice@example.com)")
        para = adf["content"][0]
        self.assertEqual(para["type"], "paragraph")
        self.assertEqual(
            para["content"],
            [
                {
                    "type": "mention",
                    "attrs": {"id": "alice@example.com", "text": "@Alice"},
                }
            ],
        )

    def test_mention_inline_with_text(self):
        adf = jira_api.markdown_to_adf(
            "Hey @[Alice](alice@example.com), can you take a look?"
        )
        para = adf["content"][0]
        self.assertEqual(para["type"], "paragraph")
        self.assertEqual(
            [n.get("type") for n in para["content"]],
            ["text", "mention", "text"],
        )
        self.assertEqual(para["content"][0]["text"], "Hey ")
        self.assertEqual(
            para["content"][1],
            {
                "type": "mention",
                "attrs": {"id": "alice@example.com", "text": "@Alice"},
            },
        )
        self.assertEqual(para["content"][2]["text"], ", can you take a look?")

    def test_mention_with_resolver_substitutes_account_id(self):
        def resolver(identifier):
            self.assertEqual(identifier, "alice@example.com")
            return "557058:abc-123"

        adf = jira_api.markdown_to_adf(
            "@[Alice](alice@example.com)", resolve_mention=resolver
        )
        para = adf["content"][0]
        self.assertEqual(
            para["content"][0],
            {
                "type": "mention",
                "attrs": {"id": "557058:abc-123", "text": "@Alice"},
            },
        )

    def test_mention_with_account_id_passes_through(self):
        adf = jira_api.markdown_to_adf("@[Alice](557058:abc-123)")
        para = adf["content"][0]
        self.assertEqual(
            para["content"][0]["attrs"]["id"], "557058:abc-123"
        )

    def test_link_still_works(self):
        adf = jira_api.markdown_to_adf("see [docs](https://x.example)")
        para = adf["content"][0]
        # the [text](url) syntax should still produce a link, not a mention
        link_node = para["content"][1]
        self.assertEqual(link_node["type"], "text")
        self.assertEqual(link_node["text"], "docs")
        self.assertEqual(
            link_node["marks"],
            [{"type": "link", "attrs": {"href": "https://x.example"}}],
        )


class AdfMentionToMarkdownTest(unittest.TestCase):
    def test_mention_round_trip(self):
        adf = {
            "type": "doc",
            "version": 1,
            "content": [
                {
                    "type": "paragraph",
                    "content": [
                        {"type": "text", "text": "Hi "},
                        {
                            "type": "mention",
                            "attrs": {
                                "id": "557058:abc-123",
                                "text": "@Alice",
                            },
                        },
                        {"type": "text", "text": "!"},
                    ],
                }
            ],
        }
        md = jira_api.adf_to_markdown(adf)
        self.assertEqual(md, "Hi @[Alice](557058:abc-123)!")

    def test_mention_round_trip_through_markdown_to_adf(self):
        original_md = "ping @[Bob](557058:xyz-9) please"
        adf = jira_api.markdown_to_adf(original_md)
        self.assertEqual(jira_api.adf_to_markdown(adf), original_md)


class ResolveAccountIdTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.cache_path = os.path.join(self.tmpdir.name, "cache.toml")
        self._patch = mock.patch.object(jira_api, "CACHE_PATH", self.cache_path)
        self._patch.start()
        self.addCleanup(self._patch.stop)

    def test_passes_through_account_id(self):
        with mock.patch.object(jira_api, "_request") as req:
            result = jira_api._resolve_account_id("557058:abc-123")
            self.assertEqual(result, "557058:abc-123")
            req.assert_not_called()

    def test_resolves_email_via_user_search(self):
        with mock.patch.object(jira_api, "_request") as req:
            req.return_value = [
                {
                    "accountId": "557058:abc-123",
                    "displayName": "Alice",
                    "emailAddress": "alice@example.com",
                }
            ]
            result = jira_api._resolve_account_id("alice@example.com")
            self.assertEqual(result, "557058:abc-123")
            req.assert_called_once()
            method, path = req.call_args.args[:2]
            self.assertEqual(method, "GET")
            self.assertIn("/rest/api/3/user/search", path)
            self.assertIn("alice%40example.com", path)

    def test_caches_email_to_account_id(self):
        with mock.patch.object(jira_api, "_request") as req:
            req.return_value = [
                {"accountId": "557058:abc-123", "displayName": "Alice"}
            ]
            jira_api._resolve_account_id("alice@example.com")
            self.assertEqual(req.call_count, 1)
            # second call should not hit the API
            jira_api._resolve_account_id("alice@example.com")
            self.assertEqual(req.call_count, 1)

        # cache file persisted
        cache = jira_api._load_cache()
        self.assertEqual(
            cache["account_ids"]["alice@example.com"], "557058:abc-123"
        )

    def test_zero_matches_raises(self):
        with mock.patch.object(jira_api, "_request") as req:
            req.return_value = []
            with self.assertRaises(jira_api.JiraError) as ctx:
                jira_api._resolve_account_id("nobody@example.com")
            self.assertIn("nobody@example.com", str(ctx.exception))

    def test_multiple_matches_raises(self):
        with mock.patch.object(jira_api, "_request") as req:
            req.return_value = [
                {"accountId": "id-1", "displayName": "Alice One"},
                {"accountId": "id-2", "displayName": "Alice Two"},
            ]
            with self.assertRaises(jira_api.JiraError) as ctx:
                jira_api._resolve_account_id("alice@example.com")
            self.assertIn("Alice One", str(ctx.exception))
            self.assertIn("Alice Two", str(ctx.exception))

    def test_resolve_also_caches_display_name(self):
        with mock.patch.object(jira_api, "_request") as req:
            req.return_value = [
                {
                    "accountId": "557058:abc-123",
                    "displayName": "Alice",
                    "emailAddress": "alice@example.com",
                }
            ]
            jira_api._resolve_account_id("alice@example.com")
        cache = jira_api._load_cache()
        self.assertEqual(cache["user_names"]["557058:abc-123"], "Alice")


class CacheUserTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.cache_path = os.path.join(self.tmpdir.name, "cache.toml")
        self._patch = mock.patch.object(jira_api, "CACHE_PATH", self.cache_path)
        self._patch.start()
        self.addCleanup(self._patch.stop)

    def test_records_id_name_and_email(self):
        cache = jira_api._load_cache()
        jira_api._cache_user(cache, {
            "accountId": "557058:abc-123",
            "displayName": "Alice",
            "emailAddress": "alice@example.com",
        })
        self.assertEqual(cache["user_names"]["557058:abc-123"], "Alice")
        self.assertEqual(cache["account_ids"]["alice@example.com"], "557058:abc-123")

    def test_email_hidden_still_records_name(self):
        # GDPR-hidden email: reporter/creator objects often omit emailAddress.
        cache = jira_api._load_cache()
        jira_api._cache_user(cache, {
            "accountId": "557058:111-222",
            "displayName": "Sam Rivers",
        })
        self.assertEqual(
            cache["user_names"]["557058:111-222"], "Sam Rivers"
        )
        # no email key was added
        self.assertNotIn("", cache["account_ids"])
        self.assertEqual(list(cache["account_ids"].values()), [])

    def test_ignores_object_without_account_id(self):
        cache = jira_api._load_cache()
        jira_api._cache_user(cache, {"displayName": "Nobody"})
        self.assertEqual(cache["user_names"], {})
        self.assertEqual(cache["account_ids"], {})

    def test_ignores_none(self):
        cache = jira_api._load_cache()
        jira_api._cache_user(cache, None)
        self.assertEqual(cache["user_names"], {})


class ViewCachesUsersTest(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.cache_path = os.path.join(self.tmpdir.name, "cache.toml")
        for attr, val in (("CACHE_PATH", self.cache_path),):
            p = mock.patch.object(jira_api, attr, val)
            p.start()
            self.addCleanup(p.stop)

    def test_view_caches_reporter_assignee_and_comment_authors(self):
        issue = {
            "key": "ABC-1",
            "fields": {
                "summary": "x",
                "assignee": {"accountId": "id-assignee", "displayName": "Assignee Person",
                             "emailAddress": "assignee@co.com"},
                "reporter": {"accountId": "id-reporter", "displayName": "Reporter Person"},
                "creator": {"accountId": "id-creator", "displayName": "Creator Person"},
                "comment": {"comments": [
                    {"author": {"accountId": "id-author", "displayName": "Comment Author"},
                     "created": "2024", "body": {"type": "doc", "content": []}},
                ]},
            },
        }
        args = mock.Mock(key="ABC-1", comments=True)
        with mock.patch.object(jira_api, "_request", return_value=issue), \
             mock.patch.object(jira_api, "_site_url", return_value="https://x.atlassian.net"):
            jira_api.cmd_view(args)
        cache = jira_api._load_cache()
        self.assertEqual(cache["user_names"]["id-reporter"], "Reporter Person")
        self.assertEqual(cache["user_names"]["id-creator"], "Creator Person")
        self.assertEqual(cache["user_names"]["id-author"], "Comment Author")
        # email present only on assignee
        self.assertEqual(cache["account_ids"]["assignee@co.com"], "id-assignee")


class BodyInputSafetyTest(unittest.TestCase):
    def test_edit_preserves_leading_markdown_heading(self):
        with mock.patch.dict(os.environ, {"EDITOR": "true"}):
            result = jira_api._edit_in_editor("# Heading\n\nbody\n")
        self.assertEqual(result, "# Heading\n\nbody\n")

    def test_empty_inline_data_still_conflicts_with_file_input(self):
        args = mock.Mock(data="", file="body.md", edit=False)
        with self.assertRaises(jira_api.JiraError):
            jira_api._resolve_body(args)


if __name__ == "__main__":
    unittest.main()
