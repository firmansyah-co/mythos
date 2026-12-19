#!/usr/bin/env python3
"""Contract tests for reference rendering and the Pages validation gate."""

import runpy
import tempfile
import unittest
from pathlib import Path

pages = runpy.run_path(str(Path(__file__).with_name("build-pages.py")))
root, out = pages["ROOT"], pages["OUT"]


class PagesTest(unittest.TestCase):
    def rewrite(self, link):
        source = Path("docs/guides/ai-agents.md")
        return pages["rewrite"](
            pages["LINK"].fullmatch(f'href="{link}"'),
            root / source, out / source.with_suffix(".html"), {Path("docs/PROJECT_STATE.md")},
        )

    def test_local_source_downloads_and_repo_code(self):
        self.assertEqual(self.rewrite("../PROJECT_STATE.md"), 'href="../PROJECT_STATE.html"')
        self.assertEqual(self.rewrite("../../specs/adr/"), 'href="../../specs/adr/index.html"')
        self.assertEqual(self.rewrite("../../docs-site/history.html"), 'href="../../history.html"')
        self.assertIn("/tree/dev/crates/mythos-core", self.rewrite("../../crates/mythos-core"))
        self.assertIn("/blob/dev/AGENTS.md", self.rewrite("../../AGENTS.md"))

    def test_bad_targets_are_errors(self):
        for link in ["javascript:alert(1)", "../../../outside", "../missing.md"]:
            with self.subTest(link=link), self.assertRaises(ValueError):
                self.rewrite(link)

    def test_nested_links_and_fragments(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory).resolve()
            (site / "nested").mkdir()
            page = site / "nested/start.html"
            (site / "index.html").write_text('<h1 id="start">Start</h1>')
            page.write_text('<a href="../index.html#start">Home</a>')
            pages["validate"](site)
            for link in ["../index.html#gone", "../../index.html", "missing.png"]:
                page.write_text(f'<a href="{link}">Broken</a>')
                with self.subTest(link=link), self.assertRaises(ValueError):
                    pages["validate"](site)


if __name__ == "__main__":
    unittest.main()
