#!/usr/bin/env python3
"""Build a self-contained Pages artifact from tracked documentation and check its links."""

from collections import defaultdict
from html import escape, unescape
from html.parser import HTMLParser
from pathlib import Path
import os
import re
import shutil
import subprocess
from urllib.parse import quote, unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "target/pages"
GITHUB = "https://github.com/firmansyah-co/mythos"
SOURCE = GITHUB + "/blob/dev/"
LINK = re.compile(r'\b(href|src)="([^"]+)"')
SECTIONS = {
    "docs": "Project status and decisions",
    "docs/guides": "User guides",
    "docs/hig": "Human interface guidelines",
    "docs/roadmap": "Delivery plan",
    "docs/01-architecture": "Architecture",
    "docs/02-data-and-addressing": "Tags and addressing",
    "docs/03-network-and-catalog": "Device catalog",
    "docs/04-hmi-and-ui": "HMI design references",
    "specs": "Requirements and historical plans",
    "specs/adr": "Architecture decisions",
    "specs/adr/ADR-013-evidence": "Logic compiler and VM evidence",
}


def relative(target, origin):
    return quote(os.path.relpath(target, origin.parent), safe="/-._")


def rewrite(match, source, page, documents):
    attribute, raw = match.groups()
    link = unescape(raw)
    repo_link = link.startswith(SOURCE)
    url = urlsplit(link.removeprefix(SOURCE))
    if url.scheme and url.scheme not in {"http", "https", "mailto"}:
        raise ValueError(f"{source}: unsupported link scheme in {link}")
    if url.scheme or url.netloc or not url.path:
        return match.group()
    if repo_link:
        target = ROOT / unquote(url.path)
    elif source.is_relative_to(ROOT / "docs-site"):
        return match.group()
    else:
        target = source.parent / unquote(url.path)
    target = target.resolve()
    if not target.is_relative_to(ROOT) or not target.exists():
        raise ValueError(f"{source.relative_to(ROOT)}: invalid link {link}")
    path = target.relative_to(ROOT)
    if path in documents:
        dest = relative(OUT / path.with_suffix(".html"), page)
    elif path.is_relative_to("docs-site"):
        dest = relative(OUT / path.relative_to("docs-site"), page)
    elif target.is_dir() and path.as_posix() in SECTIONS:
        dest = relative(OUT / path / "index.html", page)
    elif path == Path("docs/04-hmi-and-ui/design-tokens-dtcg.json"):
        dest = relative(OUT / path, page)
    else:
        # Code, contributor entry points and repository directories stay in GitHub.
        kind = "tree" if target.is_dir() else "blob"
        dest = f"{GITHUB}/{kind}/dev/{quote(path.as_posix())}"
    if url.query:
        dest += "?" + url.query
    if url.fragment:
        dest += "#" + url.fragment
    return f'{attribute}="{escape(dest)}"'


def frame(page, title, body):
    home = relative(OUT / "index.html", page)
    library = relative(OUT / "reference.html", page)
    css = relative(OUT / "styles.css", page)
    state = relative(OUT / "docs/PROJECT_STATE.html", page)
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{escape(title)} | MythOS Docs</title><link rel="stylesheet" href="{css}"></head>
<body><a class="skip" href="#content">Skip to content</a>
<header class="topbar"><div class="shell topbar-inner">
<a class="brand" href="{home}"><span class="brand-mark">M</span> MythOS Docs</a>
<nav aria-label="Primary"><a href="{library}">Reference library</a>
<a href="{state}">Project state</a><a href="{home}#guides">Guides</a></nav></div></header>
<main id="content" class="shell reference-doc">{body}</main>
<footer class="footer"><div class="shell"><a href="{library}">Reference library</a> ·
<a href="#content">Back to top</a></div></footer></body></html>
"""


def render(source, documents):
    page = OUT / source.with_suffix(".html")
    page.parent.mkdir(parents=True, exist_ok=True)
    title = re.search(r"^# (.+)$", (ROOT / source).read_text(), re.M)[1].strip()
    # Disable inline HTML from Markdown. The source remains downloadable for agents.
    fragment = subprocess.check_output([
        "pandoc", "--from=gfm-raw_html", "--to=html5", "--wrap=none",
        str(ROOT / source),
    ], text=True)
    fragment = LINK.sub(lambda m: rewrite(m, ROOT / source, page, documents), fragment)
    fragment = re.sub(r"<table(?: [^>]*)?>", r'<div class="table-wrap">\g<0>', fragment)
    fragment = fragment.replace("</table>", "</table></div>")
    section = source.parent.as_posix()
    notice = ""
    if section.startswith("specs") or section.startswith("docs/0"):
        notice = ('<p class="callout warning">Design or historical evidence. Check '
                  f'<a href="{relative(OUT / "docs/PROJECT_STATE.html", page)}">project state</a> '
                  'for current support before relying on this document.</p>')
    body = f"""<p class="doc-links"><a href="index.html">{escape(SECTIONS[section])}</a>
    · <a href="{quote(source.name)}" download>Markdown</a>
    · <a href="{SOURCE}{quote(source.as_posix())}">Source on GitHub</a></p>
    {notice}<article>{fragment}</article>"""
    page.write_text(frame(page, title, body))
    shutil.copyfile(ROOT / source, OUT / source)
    return title


class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()
        self.links = []

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            if key == "id":
                self.ids.add(value)
            if key in {"src", "href"} and value:
                self.links.append(value)


def validate(root):
    pages = {}
    errors = []
    for file in root.rglob("*.html"):
        parser = Links()
        parser.feed(file.read_text())
        pages[file] = parser
    for page, data in pages.items():
        for link in data.links:
            url = urlsplit(link)
            if url.scheme or url.netloc:
                continue
            target = (page.parent / unquote(url.path)).resolve() if url.path else page
            if target.is_dir():
                target /= "index.html"
            if not target.is_relative_to(root) or not target.is_file():
                errors.append(f"{page.relative_to(root)}: missing {link}")
            elif url.fragment and target in pages and unquote(url.fragment) not in pages[target].ids:
                errors.append(f"{page.relative_to(root)}: missing anchor {link}")
    if errors:
        raise ValueError("\n".join(errors))
    print(f"Pages validation passed for {len(pages)} HTML pages and {sum(len(v.links) for v in pages.values())} links and assets")


def main():
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "docs-site", "docs", "specs"],
        cwd=ROOT, text=True,
    ).rstrip("\0").split("\0")
    sources = [Path(path) for path in tracked]
    documents = {p for p in sources if p.parts[0] in {"docs", "specs"} and p.suffix == ".md"}
    if OUT.exists():
        if not (OUT / ".mythos-pages-output").is_file():
            raise ValueError(f"Existing {OUT} is not a generated documentation directory")
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    (OUT / ".mythos-pages-output").touch()
    groups = defaultdict(list)
    for path in sources:
        if (ROOT / path).is_symlink():
            raise ValueError(f"Refusing symlink in site sources: {path}")
        if path in documents:
            title = render(path, documents)
            groups[path.parent.as_posix()].append((path, title))
        elif path.parts[0] == "docs-site" and path.name != "README.md":
            dest = OUT / path.relative_to("docs-site")
            dest.parent.mkdir(parents=True, exist_ok=True)
            if path.suffix == ".html":
                dest.write_text(LINK.sub(lambda m: rewrite(m, ROOT / path, dest, documents),
                                         (ROOT / path).read_text()))
            else:
                shutil.copyfile(ROOT / path, dest)
    tokens = Path("docs/04-hmi-and-ui/design-tokens-dtcg.json")
    shutil.copyfile(ROOT / tokens, OUT / tokens)
    cards = []
    for section, label in SECTIONS.items():
        index = OUT / section / "index.html"
        def links(prefix):
            return "".join(f'<li><a href="{prefix}{quote(p.stem)}.html">{escape(title)}</a></li>'
                           for p, title in groups[section])
        index.write_text(frame(index, label, f"<h1>{label}</h1><ul>{links('')}</ul>"))
        cards.append(f'<details><summary>{label} ({len(groups[section])})</summary>'
                     f'<ul>{links(section + "/")}</ul></details>')
    library = OUT / "reference.html"
    template = library.read_text()
    if template.count("<!-- DOCUMENTS -->") != 1:
        raise ValueError("Reference library needs exactly one document index")
    library.write_text(template.replace("<!-- DOCUMENTS -->", "\n".join(cards)))
    # Existing raw Markdown URLs, retained for bookmarks and automated readers.
    for doc in documents:
        if doc.parent.as_posix() in {"docs/guides", "docs/hig"} and doc.name != "README.md":
            shutil.copyfile(ROOT / doc, OUT / "docs" / doc.name)
    (OUT / "roadmap").mkdir(exist_ok=True)
    shutil.copyfile(OUT / "docs/roadmap/product-complete-plan.md", OUT / "roadmap/product-complete-plan.md")
    print(f"Rendered {len(documents)} Markdown documents with source downloads")
    validate(OUT)


if __name__ == "__main__":
    main()
