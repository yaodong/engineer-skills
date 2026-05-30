"""Tests for confluence_api.py helper safety and conversion behavior.

Run with: python3 -m unittest test_confluence_api
"""

from __future__ import annotations

import os
import unittest
from unittest import mock

import confluence_api


class BodyInputSafetyTest(unittest.TestCase):
    def test_edit_preserves_leading_markdown_heading(self):
        with mock.patch.dict(os.environ, {"EDITOR": "true"}):
            result = confluence_api._edit_in_editor("# Heading\n\nbody\n")
        self.assertEqual(result, "# Heading\n\nbody\n")

    def test_empty_inline_data_still_conflicts_with_file_input(self):
        args = mock.Mock(data="", file="body.md", edit=False)
        with self.assertRaises(confluence_api.ConfluenceError):
            confluence_api._resolve_body(args)


class MarkdownStorageConversionTest(unittest.TestCase):
    def test_markdown_to_storage_escapes_html_but_keeps_supported_markup(self):
        storage = confluence_api.markdown_to_storage(
            "# Title\n\nHello **team** <script>alert(1)</script>"
        )
        self.assertIn("<h1>Title</h1>", storage)
        self.assertIn("<strong>team</strong>", storage)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", storage)

    def test_storage_to_markdown_restores_code_macro_cdata(self):
        storage = (
            '<ac:structured-macro ac:name="code">'
            '<ac:parameter ac:name="language">python</ac:parameter>'
            "<ac:plain-text-body><![CDATA[print('hi')]]></ac:plain-text-body>"
            "</ac:structured-macro>"
        )
        self.assertEqual(
            confluence_api.storage_to_markdown(storage),
            "```python\nprint('hi')\n```",
        )


if __name__ == "__main__":
    unittest.main()
