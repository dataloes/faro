"""Build the self-contained Lens page from lenses, seats and an optional graph, given as data."""

import json
from pathlib import Path

UI = Path(__file__).resolve().parent.parent / "lens" / "ui"
TEMPLATE = UI / "page.html"
MARK = UI / "faro-lighthouse.svg"


def build(lenses: list[dict], seats: list[dict], graph: dict | None = None) -> str:
    # "_" fields hold local paths and stay out of the page; only "shipped or not" is kept.
    plain = [{**{k: v for k, v in lens.items() if not k.startswith("_")}, "preset": bool(lens.get("_preset"))}
             for lens in lenses]
    data = json.dumps({"lenses": plain, "seats": seats, "graph": graph}, ensure_ascii=False)
    data = data.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    page = TEMPLATE.read_text("utf-8").replace("<!--MARK-->", MARK.read_text("utf-8").strip(), 1)
    return page.replace("/*DATA*/null", data, 1)
