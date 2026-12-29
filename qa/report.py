"""Create an offline overview and screenshot gallery from Playwright and pytest artifacts."""
import base64
import html
import json
import re
import shutil
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

root = Path("qa-report")
mode = sys.argv[1]
root.mkdir(exist_ok=True)
visual = mode == "visual"
results_file = Path("test-results/visual/qa-results.json" if visual else "test-results/qa-results.json")
browser_report = "playwright-visual-report" if visual else "playwright-report"


def load(path, fallback):
    return json.loads(path.read_text()) if path.exists() else fallback


def output(filename, title, markup):
    (root / filename).write_text(f"""<!doctype html><html lang="en"><meta charset="utf-8">
<title>{title}</title><style>
body{{font:16px system-ui;background:#f4f6fa;color:#40222e;margin:2rem auto;padding:0 1rem;max-width:86rem}}
a{{color:#40222e}}article,figure{{background:white;border:1px solid #dce1e8;padding:1rem;margin:0 0 1rem}}
img{{width:100%;height:auto}}.grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1rem}}
pre{{white-space:pre-wrap}}figcaption{{overflow-wrap:anywhere}}
</style><h1>{title}</h1>{markup}</html>""", encoding="utf-8")


def walk(suites):
    for suite in suites:
        yield from suite.get("specs", [])
        yield from walk(suite.get("suites", []))


data = load(results_file, {})
totals = {"passed": 0, "known": 0, "failed": 0, "skipped": 0}
gallery = []
a11y = []
details = []
gallery_dir = root / ("visual-candidates" if visual else "full-candidates")
gallery_dir.mkdir(exist_ok=True)
for spec in walk(data.get("suites", [])):
    title = html.escape(spec["title"])
    for case in spec["tests"]:
        status = case["status"]
        if status == "expected":
            totals["known" if case["expectedStatus"] == "failed" else "passed"] += 1
        elif status == "skipped":
            totals["skipped"] += 1
        else:
            totals["failed"] += 1
        for result in case["results"]:
            for item in result.get("errors", []):
                details.append(f"<article><strong>{title}</strong><pre>{html.escape(item.get('message', ''))}</pre></article>")
            for item in result.get("attachments", []):
                if item["name"] == "axe" and "body" in item:
                    violations = json.loads(base64.b64decode(item["body"]))
                    summary = ", ".join(f"{value['id']} ({value['impact']})" for value in violations) or "No violations"
                    a11y.append(f"<li>{title}: {html.escape(summary)}</li>")
                if item.get("contentType") != "image/png":
                    continue
                slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", item["name"])
                target = gallery_dir / f"{len(gallery):03}-{slug}.png"
                if "body" in item:
                    target.write_bytes(base64.b64decode(item["body"]))
                elif Path(item.get("path", "")).is_file():
                    shutil.copyfile(item["path"], target)
                else:
                    continue
                path = html.escape(target.relative_to(root).as_posix())
                gallery.append(f'<figure><a href="{path}"><img src="{path}" loading="lazy" alt="{title}"></a>'
                               f'<figcaption>{title} · {html.escape(item["name"])}</figcaption></figure>')

gallery_name = "visual-gallery.html" if visual else "gallery.html"
output(gallery_name, "Screenshot review gallery",
       '<p><a href="index.html">QA summary</a></p><p>Review candidates before accepting them as baselines.</p>'
       f'<div class="grid">{"".join(gallery)}</div>')

backend = []
if (root / "backend.xml").is_file():
    for item in ET.parse(root / "backend.xml").iter("testcase"):
        for child in item.findall("skipped") + item.findall("failure") + item.findall("error"):
            backend.append(f'<li>{html.escape(item.get("name", ""))}: {html.escape(child.get("message", child.tag))}</li>')
commands = []
for group in ("quick", "full", "visual"):
    for result in load(root / f"{group}.json", []):
        commands.append(f'<li>{group} · <a href="{result["log"]}">{result["label"]}</a> · exit {result["code"]}</li>')
output("index.html", "InternRadar QA",
       f'<p><a href="../{browser_report}/index.html">Playwright report and traces</a> · '
       f'<a href="{gallery_name}">Screenshot gallery</a></p>'
       f'<h2>Command results</h2><ul>{"".join(commands)}</ul>'
       f'<h2>Browser outcomes</h2><p>{totals["passed"]} passed · {totals["known"]} known failures · '
       f'{totals["failed"]} unexpected · {totals["skipped"]} skipped</p>'
       f'<h2>Browser assertions</h2>{"".join(details) or "<p>No recorded failures.</p>"}'
       f'<h2>Accessibility</h2><ul>{"".join(a11y)}</ul>'
       f'<h2>Backend failures and skipped cases</h2><ul>{"".join(backend)}</ul>')
