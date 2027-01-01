"""Checks the README and docs/ against the files and the page they describe."""

import pathlib
import re
import unittest

REPO = pathlib.Path(__file__).resolve().parents[2]
DOCS = [REPO / "README.md", *sorted((REPO / "docs").glob("*.md"))]


def _text(path: pathlib.Path) -> str:
    return path.read_text(encoding="utf-8")


def _anchors(path: pathlib.Path) -> set[str]:
    """The ids GitHub gives the headings of a Markdown file."""
    prose = re.sub(r"```.*?```", "", _text(path), flags=re.DOTALL)
    headings = re.findall(r"^#+ (.+)$", prose, re.MULTILINE)
    return {
        re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-")
        for heading in headings
    }


class DocsTest(unittest.TestCase):
    def test_links_lead_somewhere(self):
        for doc in DOCS:
            for link in re.findall(r"\]\(([^)]+)\)", _text(doc)):
                if link.startswith("https://"):
                    continue
                path, _, anchor = link.partition("#")
                with self.subTest(doc=doc.name, link=link):
                    # GitHub takes a leading slash as the repository's root.
                    base = REPO if path.startswith("/") else doc.parent
                    target = base / path.lstrip("/") if path else doc
                    self.assertTrue(target.exists())
                    if anchor:
                        self.assertIn(anchor, _anchors(target))

    def test_every_server_option_is_documented(self):
        options = re.findall(
            r'flags\.DEFINE_\w+\(\s*"(\w+)"', _text(REPO / "backend/main.py")
        )
        self.assertIn("project_id", options)
        documented = re.findall(
            r"^\| `--(\w+)` \|", _text(REPO / "docs/server.md"), re.MULTILINE
        )
        self.assertCountEqual(documented, options)

    def test_controls_in_the_user_guide_are_on_the_page(self):
        page = _text(REPO / "frontend/index.html") + _text(REPO / "frontend/script.js")
        controls = set(re.findall(r"\*\*(.+?)\*\*", _text(REPO / "docs/user-guide.md")))
        self.assertIn("Connect", controls)
        for control in sorted(controls):
            with self.subTest(control=control):
                self.assertTrue(control in page)  # assertIn would print the page.


if __name__ == "__main__":
    unittest.main()
