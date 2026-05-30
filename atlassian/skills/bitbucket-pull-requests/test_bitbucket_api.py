"""Tests for bitbucket_api.py helper behavior.

Run with: python3 -m unittest test_bitbucket_api
"""

from __future__ import annotations

import argparse
import io
import unittest
from contextlib import redirect_stdout
from unittest import mock

import bitbucket_api


class RemoteParsingTest(unittest.TestCase):
    def test_parses_https_remote(self):
        self.assertEqual(
            bitbucket_api._parse_workspace_repo("https://bitbucket.org/acme/widgets.git"),
            ("acme", "widgets"),
        )

    def test_parses_ssh_remote(self):
        self.assertEqual(
            bitbucket_api._parse_workspace_repo("git@bitbucket.org:acme/widgets.git"),
            ("acme", "widgets"),
        )


class BodyInputTest(unittest.TestCase):
    def test_required_body_rejects_empty_editor_result(self):
        args = argparse.Namespace(
            edit=True,
            description=None,
            description_file=None,
        )
        with mock.patch.object(bitbucket_api, "_edit_in_editor", return_value=""):
            with self.assertRaises(bitbucket_api.BitbucketError):
                bitbucket_api._resolve_body(args)

    def test_create_allows_empty_body_when_not_required(self):
        args = argparse.Namespace(
            edit=False,
            description=None,
            description_file=None,
        )
        self.assertEqual(bitbucket_api._resolve_body(args, require=False), "")


class ListPullRequestsTest(unittest.TestCase):
    def test_reviewer_me_filter_uses_authenticated_user_uuid(self):
        calls: list[tuple[str, str]] = []

        def fake_request(method: str, path: str, body=None):
            calls.append((method, path))
            if path == "/user":
                return {"uuid": "{user-uuid}"}
            self.assertIn("reviewers.uuid%3D%22%7Buser-uuid%7D%22", path)
            return {"size": 0, "values": []}

        args = argparse.Namespace(
            workspace="acme",
            repo="widgets",
            state="OPEN",
            branch=None,
            reviewer="me",
            limit=25,
        )
        with mock.patch.object(bitbucket_api, "_request", side_effect=fake_request):
            with redirect_stdout(io.StringIO()):
                bitbucket_api.cmd_list(args)

        self.assertEqual(calls[0], ("GET", "/user"))
        self.assertEqual(calls[1][0], "GET")


if __name__ == "__main__":
    unittest.main()
