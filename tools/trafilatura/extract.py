"""Read HTML on stdin, write {"title": str|null, "text": str} JSON on stdout."""

import json
import sys

import trafilatura
from importlib.metadata import version


def main() -> int:
    if "--version" in sys.argv[1:]:
        print(f"willy-trafilatura (trafilatura {version('trafilatura')})")
        return 0
    html = sys.stdin.buffer.read()
    doc = trafilatura.bare_extraction(html, with_metadata=True)
    title = doc.title if doc else None
    text = (doc.text if doc else None) or ""
    json.dump({"title": title or None, "text": text}, sys.stdout)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
