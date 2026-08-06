// Tests for confluence_api.ts helper safety and conversion behavior.
// Run with: bun test

import { test, expect, describe } from "bun:test";
import * as confluence_api from "../confluence_api";

describe("BodyInputSafetyTest", () => {
  test("edit_preserves_leading_markdown_heading", () => {
    const origEditor = process.env.EDITOR;
    process.env.EDITOR = "true";
    try {
      const result = confluence_api._edit_in_editor("# Heading\n\nbody\n");
      expect(result).toBe("# Heading\n\nbody\n");
    } finally {
      if (origEditor === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = origEditor;
    }
  });

  test("empty_inline_data_still_conflicts_with_file_input", () => {
    const args = { data: "", file: "body.md", edit: false };
    expect(() => confluence_api._resolve_body(args)).toThrow(confluence_api.ConfluenceError);
  });
});

describe("MarkdownStorageConversionTest", () => {
  test("markdown_to_storage_escapes_html_but_keeps_supported_markup", () => {
    const storage = confluence_api.markdown_to_storage(
      "# Title\n\nHello **team** <script>alert(1)</script>"
    );
    expect(storage).toContain("<h1>Title</h1>");
    expect(storage).toContain("<strong>team</strong>");
    expect(storage).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("storage_to_markdown_restores_code_macro_cdata", () => {
    const storage =
      '<ac:structured-macro ac:name="code">' +
      '<ac:parameter ac:name="language">python</ac:parameter>' +
      "<ac:plain-text-body><![CDATA[print('hi')]]></ac:plain-text-body>" +
      "</ac:structured-macro>";
    expect(confluence_api.storage_to_markdown(storage)).toBe("```python\nprint('hi')\n```");
  });
});
