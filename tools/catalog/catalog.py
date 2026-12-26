"""Load the catalog and refuse claims that don't say how they're known.

    uv run python catalog.py            check every file, and count claims by how they're known
    uv run python catalog.py --links    also fetch every link from GitHub and print the line it names
"""

import argparse
import json
import sys
import tomllib
import urllib.parse
from collections import Counter
from collections.abc import Iterator
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

import jsonschema

import paths

# Weakest last. An answer is only as sure as its weakest step.
KNOWN = ("measured", "published", "derived", "guess")
SAYS = {"published": ["link"], "measured": ["by", "when"], "derived": ["how"], "guess": ["check"]}
CLAIM_KEYS = ("known", "link", "by", "when", "how", "check", "note")


class CatalogError(ValueError):
    """A file breaks the catalog's rules. The message lists every problem found."""


def weakest(*known: str | None) -> str:
    return max((k for k in known if k), key=KNOWN.index, default="guess")


def read(path: Path) -> dict:
    with open(path, "rb") as f:
        return tomllib.load(f)


@dataclass
class Catalog:
    sources: dict
    mounts: dict
    parts: dict

    @cached_property
    def by_offer(self) -> dict[str, list[str]]:
        """Which parts offer each mount type."""
        out: dict[str, list[str]] = {}
        for pid, part in self.parts.items():
            for offer in part.get("offers", []):
                out.setdefault(offer["mount"], []).append(pid)
        return out

    def url(self, link: str) -> str:
        """`a4t:README.md#L50` becomes that line on GitHub at the pinned commit."""
        if link.startswith("https://"):
            return link
        source, _, rest = link.partition(":")
        where, _, line = rest.partition("#")
        s = self.sources[source]
        kind = "blob" if "." in where.rsplit("/", 1)[-1] else "tree"
        plain = "?plain=1" if line and where.endswith(".md") else ""
        return (
            f"https://github.com/{s['repo']}/{kind}/{s['commit']}/{urllib.parse.quote(where)}"
            f"{plain}{'#' + line if line else ''}"
        )

    def claim(self, c: dict) -> dict:
        """The part of a claim that says how it's known, with its link written out."""
        out = {k: c[k] for k in CLAIM_KEYS if k in c}
        if "link" in out:
            out["link"] = self.url(out["link"])
        return out

    def source_of(self, part: dict) -> dict:
        s = self.sources.get(part["source"], {})
        out = {
            "name": s.get("name", ""),
            "url": part.get("url") or (f"https://github.com/{s['repo']}/tree/{s['commit']}" if s else ""),
            "commit": s.get("commit", ""),
            "license": part.get("license") or s.get("license", ""),
        }
        return {k: v for k, v in out.items() if v}


def claims(part: dict) -> Iterator[tuple[str, dict]]:
    """Every claim in a part file, with where it is."""

    def walk(node, where):
        if isinstance(node, dict):
            if "known" in node:
                yield where, node
            for key, value in node.items():
                yield from walk(value, f"{where}.{key}" if where else key)
        elif isinstance(node, list):
            for i, value in enumerate(node):
                yield from walk(value, f"{where}[{i + 1}]")

    yield from walk(part, "")


def check_claim(c: dict, sources: dict) -> list[str]:
    out = [f'known = "{c["known"]}" needs `{k}`' for k in SAYS.get(c["known"], []) if not c.get(k)]
    link = c.get("link", "")
    if link and not link.startswith("https://") and link.partition(":")[0] not in sources:
        out.append(f"link {link!r} names a source that isn't in sources.toml")
    return out


def check_part(part: dict, path: Path, schema: dict, sources: dict, mounts: dict, ids: set) -> list[str]:
    errors = [
        f"{'.'.join(map(str, e.absolute_path)) or 'file'}: {e.message}"
        for e in jsonschema.Draft202012Validator(schema).iter_errors(part)
    ]
    if errors:
        return errors
    if part["id"] != path.stem:
        errors.append(f"id is {part['id']!r} but the file is {path.name}")
    if part["source"] != "none" and part["source"] not in sources:
        errors.append(f"source {part['source']!r} isn't in sources.toml")
    for where, c in claims(part):
        errors += [f"{where}: {e}" for e in check_claim(c, sources)]
    for side in ("mounts_to", "offers"):
        for m in part.get(side, []):
            if m["mount"] not in mounts:
                errors.append(f"{side}: no mount type {m['mount']!r} in mounts.toml")
    for need in part.get("needs", []):
        if need.get("reuse") and need["reuse"] not in ids:
            errors.append(f"needs: no part {need['reuse']!r}")
    return errors


def load(schema_dir: Path = paths.SCHEMA, parts_dir: Path = paths.PARTS) -> Catalog:
    sources = read(schema_dir / "sources.toml")
    mounts = read(schema_dir / "mounts.toml")
    schema = json.loads((schema_dir / "part.schema.json").read_text(encoding="utf-8"))
    files = {p: read(p) for p in sorted(parts_dir.glob("*.toml"))}
    ids = {part.get("id") for part in files.values()}
    errors = [f"mounts.toml {name}: {e}" for name, m in mounts.items() for e in check_claim(m, sources)]
    for path, part in files.items():
        errors += [f"{path.name} {e}" for e in check_part(part, path, schema, sources, mounts, ids)]
    if errors:
        raise CatalogError("\n".join(errors))
    return Catalog(sources, mounts, {part["id"]: part for part in files.values()})


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--links", action="store_true")
    args = ap.parse_args()
    try:
        cat = load()
    except CatalogError as e:
        sys.exit(str(e))
    count = Counter(c["known"] for part in cat.parts.values() for _, c in claims(part))
    print(f"{len(cat.parts)} parts, {len(cat.mounts)} mount types, {sum(count.values())} claims:")
    print(", ".join(f"{count[k]} {k}" for k in KNOWN))
    if args.links:
        import links

        sys.exit(links.check(cat))


if __name__ == "__main__":
    main()
