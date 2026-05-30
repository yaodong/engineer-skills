"""Repository-level checks for Claude plugin packaging and user-facing docs."""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover - exercised only when PyYAML is absent
    yaml = None


ROOT = Path(__file__).resolve().parent.parent

# Skills authored in this repo (the vendored `superpowers` submodule is excluded).
SKILL_FILES = sorted(
    p for p in ROOT.rglob("SKILL.md") if "superpowers" not in p.parts
)

# https://agentskills.io/specification — name field grammar.
NAME_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")


def _frontmatter(skill_md: Path) -> dict:
    text = skill_md.read_text()
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not m:
        raise AssertionError(f"{skill_md} is missing YAML frontmatter")
    return yaml.safe_load(m.group(1))


class PluginIntegrityTest(unittest.TestCase):
    def test_marketplace_plugin_sources_have_claude_plugin_manifest(self):
        marketplace = json.loads((ROOT / ".claude-plugin" / "marketplace.json").read_text())

        for plugin in marketplace["plugins"]:
            source = ROOT / plugin["source"]
            manifest = source / ".claude-plugin" / "plugin.json"
            self.assertTrue(
                manifest.exists(),
                f"{plugin['name']} is missing {manifest.relative_to(ROOT)}",
            )

            plugin_manifest = json.loads(manifest.read_text())
            self.assertEqual(plugin_manifest["name"], plugin["name"])
            self.assertEqual(plugin_manifest["description"], plugin["description"])

    def test_google_docs_metadata_matches_write_capable_skill(self):
        marketplace = json.loads((ROOT / ".claude-plugin" / "marketplace.json").read_text())
        google_entry = next(p for p in marketplace["plugins"] if p["name"] == "google-docs")
        root_readme = (ROOT / "README.md").read_text()

        self.assertIn("create/edit", google_entry["description"].lower())
        self.assertIn("create/edit", root_readme.lower())
        self.assertNotIn("read-only", google_entry["description"].lower())

    def test_confluence_readme_describes_implemented_tool(self):
        readme = (ROOT / "atlassian" / "skills" / "confluence-pages" / "README.md").read_text()

        self.assertNotIn("scaffolding only", readme)
        self.assertNotIn("haven't been written yet", readme)
        self.assertIn("Bundles `confluence_api.py`", readme)


@unittest.skipIf(yaml is None, "PyYAML not installed")
class SkillSpecComplianceTest(unittest.TestCase):
    """Validates SKILL.md frontmatter against the agentskills.io specification."""

    def test_skill_files_discovered(self):
        self.assertTrue(SKILL_FILES, "no SKILL.md files found")

    def test_name_is_valid_and_matches_directory(self):
        for skill in SKILL_FILES:
            fm = _frontmatter(skill)
            name = fm.get("name")
            with self.subTest(skill=str(skill.relative_to(ROOT))):
                self.assertIsInstance(name, str)
                self.assertLessEqual(len(name), 64)
                self.assertRegex(name, NAME_RE)
                self.assertEqual(name, skill.parent.name)

    def test_description_present_and_within_length(self):
        for skill in SKILL_FILES:
            fm = _frontmatter(skill)
            description = fm.get("description")
            with self.subTest(skill=str(skill.relative_to(ROOT))):
                self.assertIsInstance(description, str)
                self.assertTrue(description.strip())
                self.assertLessEqual(len(description), 1024)

    def test_body_stays_within_progressive_disclosure_budget(self):
        for skill in SKILL_FILES:
            body = skill.read_text().split("\n---\n", 1)[-1]
            with self.subTest(skill=str(skill.relative_to(ROOT))):
                self.assertLessEqual(
                    len(body.splitlines()),
                    500,
                    "SKILL.md body exceeds the spec's 500-line guidance; "
                    "move detail into reference files",
                )


if __name__ == "__main__":
    unittest.main()
