"""Turn a build file into parts with places, and say which ones don't connect and why."""

import json
from dataclasses import dataclass, field
from pathlib import Path

import jsonschema

import paths
from catalog import KNOWN, Catalog, CatalogError, check_claim, read, weakest


@dataclass
class Piece:
    """One part in a build."""

    id: str
    part: dict
    on: str | None
    entry: dict
    mount: str | None = None  # the mount type that joins it to what it's on
    at: tuple[float, float, float] | None = None  # None: not worked out
    placed_by: str = "derived"  # the weakest claim its place rests on
    joined_by: str = "guess"  # how the connection itself is known
    check: list[str] = field(default_factory=list)
    config: list[str] = field(default_factory=list)


@dataclass
class Build:
    path: Path
    name: str
    printer: str
    entry: dict  # the real build's settings: size, travel, config
    pieces: dict[str, Piece]
    problems: list[dict]
    base: "Build | None" = None
    swap: list[dict] = field(default_factory=list)  # what the page's Parts panel lists it as

    def children(self, pid: str) -> list[Piece]:
        return [p for p in self.pieces.values() if p.on == pid]

    def under(self, pid: str) -> list[Piece]:
        """A piece and everything that hangs on it."""
        out = [self.pieces[pid]]
        for child in self.children(pid):
            out += self.under(child.id)
        return out

    def toolhead(self) -> list[Piece]:
        """Everything that rides on the X rail's block."""
        for p in self.pieces.values():
            if p.mount == "mgn12h":
                return self.under(p.id)
        return []

    def tagged(self, tag: str) -> list[Piece]:
        return [p for p in self.pieces.values() if tag in (p.part["id"], *p.part.get("tags", []))]

    def nozzle(self) -> tuple[list[float], str] | None:
        for p in self.toolhead():
            point = p.part.get("points", {}).get("nozzle")
            if point and p.at:
                return [a + b for a, b in zip(p.at, point["at"], strict=True)], weakest(p.placed_by, point["known"])
        return None


def _validate(data: dict, path: Path, cat: Catalog) -> None:
    schema = json.loads((paths.SCHEMA / "build.schema.json").read_text(encoding="utf-8"))
    errors = [
        f"{path.name} {'.'.join(map(str, e.absolute_path))}: {e.message}"
        for e in jsonschema.Draft202012Validator(schema).iter_errors(data)
    ]
    seen = set()
    for entry in data.get("part", []):
        if entry.get("part") not in cat.parts:
            errors.append(f"{path.name} {entry.get('id')}: no part {entry.get('part')!r} in the catalog")
        if entry.get("id") in seen:
            errors.append(f"{path.name}: two pieces are called {entry['id']!r}")
        seen.add(entry.get("id"))
        if "known" in entry:
            errors += [f"{path.name} {entry['id']}: {e}" for e in check_claim(entry, cat.sources)]
    for row in data.get("swap", []):
        if "model" in row and not (paths.ROOT / "catalog" / row["model"] / "structure.json").is_file():
            errors.append(f"{path.name}: catalog/{row['model']} has no structure.json, so the page can't draw it")
    if errors:
        raise CatalogError("\n".join(errors))


def load(path: Path, cat: Catalog) -> Build:
    data = read(path)
    _validate(data, path, cat)
    base = None
    if "base" in data:
        base = load((path.parent / data["base"]).resolve(), cat)
        gone = set(data.get("remove", []))
        missing = gone - base.pieces.keys()
        if missing:
            raise CatalogError(f"{path.name}: can't remove {', '.join(sorted(missing))}: not in the base build")
        entries = [p.entry for p in base.pieces.values() if p.id not in gone]
        twice = {e["id"] for e in entries} & {e["id"] for e in data["part"]}
        if twice:
            raise CatalogError(f"{path.name}: {', '.join(sorted(twice))} is in the base too: remove it first")
        entries += data["part"]
        entry, printer = base.entry, base.printer
    else:
        entries, entry, printer = data["part"], data, data["printer"]
    build = assemble(path, data["name"], printer, entry, entries, cat, base)
    build.swap = data.get("swap", [])
    return build


def _inherit(entry: dict, part: dict, base: Build | None, kept: set[str]) -> list[str]:
    """A trial build's part takes over the config sections of the part it replaces."""
    if "config" in entry or not base:
        return list(entry.get("config", []))
    gone = [p for p in base.pieces.values() if p.id not in kept]
    same = [p for p in gone if p.part["kind"] == part["kind"] and p.part.get("role") == part.get("role")]
    if part["kind"] == "sensor":
        same = [p for p in same if p.part["id"] == part["id"]]
    return list(dict.fromkeys(s for p in same for s in p.config))


def assemble(path, name, printer, entry, entries, cat, base=None) -> Build:
    build = Build(path, name, printer, entry, {}, [], base)
    kept = {p.id for p in base.pieces.values() if any(p.entry is e for e in entries)} if base else set()
    for e in entries:
        part = cat.parts[e["part"]]
        build.pieces[e["id"]] = Piece(e["id"], part, e.get("on"), e, config=_inherit(e, part, base, kept))
    used: dict[tuple[str, str], int] = {}
    waiting = list(build.pieces.values())
    done: set[str] = set()
    while waiting:
        ready = [p for p in waiting if p.on is None or p.on in done or p.on not in build.pieces]
        if not ready:
            raise CatalogError(f"{path.name}: {', '.join(p.id for p in waiting)} hang on each other in a circle")
        for p in ready:
            _join(p, build, cat, used)
            done.add(p.id)
            waiting.remove(p)
    return build


def _join(p: Piece, build: Build, cat: Catalog, used: dict) -> None:
    if p.on is None:
        p.at, p.joined_by = (0.0, 0.0, 0.0), "derived"
        return
    host = build.pieces.get(p.on)
    if host is None:
        build.problems.append(
            {
                "level": "stop",
                "code": "no-host",
                "title": f"{p.part['name']} has nothing to go on",
                "why": f"It's set to plug into “{p.on}”, which isn't in this build.",
                "known": "derived",
                "parts": [p.id],
            }
        )
        return
    offers = {o["mount"]: o for o in host.part.get("offers", [])}
    wants = {m["mount"]: m for m in p.part.get("mounts_to", [])}
    both = [m for m in wants if m in offers and p.entry.get("mount", m) == m]
    if not both:
        build.problems.append(explain(p, host, build, cat))
        return
    free = [m for m in both if _taken(host, offers[m], used) < offers[m].get("max", 1)]
    if not free:
        m = both[0]
        build.problems.append(
            {
                "level": "stop",
                "code": "mount-full",
                "title": f"No room for {p.part['name']} on {host.part['name']}",
                "why": f"The {cat.mounts[m]['name']} is already in use.",
                "known": offers[m]["known"],
                "parts": [p.id, host.id],
            }
        )
        return
    p.mount = min(free, key=lambda m: KNOWN.index(weakest(wants[m]["known"], offers[m]["known"])))
    want, offer = wants[p.mount], offers[p.mount]
    used[host.id, _place(offer)] = used.get((host.id, _place(offer)), 0) + 1
    # That someone has seen the part there settles whether it fits, whatever the catalog guesses.
    seen = p.entry.get("known") == "measured" and host.entry.get("known") == "measured"
    p.joined_by = "measured" if seen else weakest(want["known"], offer["known"])
    p.check = list(dict.fromkeys(c["check"] for c in (want, offer) if c.get("check") and not seen))
    if host.at and "at" in offer:
        grow = build.entry["size"]["bed"] - (host.part.get("cad", {}).get("size") or build.entry["size"]["bed"])
        shift = [grow if axis in offer.get("grows", []) else 0 for axis in "xyz"]
        p.at = tuple(round(a + b + c, 3) for a, b, c in zip(host.at, offer["at"], shift, strict=True))
        p.placed_by = weakest(host.placed_by, offer["known"])


def _place(offer: dict) -> str:
    return offer.get("shares", offer["mount"])


def _taken(host: Piece, offer: dict, used: dict) -> int:
    return used.get((host.id, _place(offer)), 0)


def explain(p: Piece, host: Piece, build: Build, cat: Catalog) -> dict:
    """Why two parts don't connect, and what in the catalog would join them."""
    wants = [m["mount"] for m in p.part.get("mounts_to", [])]
    offers = [o["mount"] for o in host.part.get("offers", [])]
    peers = [q for q in cat.parts.values() if q["kind"] == p.part["kind"]]

    def plugs_into(part: dict, mounts) -> bool:
        return any(m["mount"] in mounts for m in part.get("mounts_to", []))

    def names(mounts):
        return " or ".join(f"“{cat.mounts[m]['name']}”" for m in mounts)

    # Only the places where a part of this kind could go: a fan pocket says nothing about an extruder.
    places = [o for o in offers if any(plugs_into(q, [o]) for q in peers)]
    job = p.part["kind"].replace("-", " ")
    out = {
        "level": "stop",
        "code": "no-connection",
        "title": f"{p.part['name']} doesn't fit on {host.part['name']}",
        "why": f"It plugs into {names(wants) or 'nothing'}. "
        + (f"The place there is {names(places)}." if places else f"There's no place for {_a(job)} there."),
        "known": weakest(*(m["known"] for m in p.part.get("mounts_to", []))),
        "parts": [p.id, host.id],
    }
    if build.children(p.id) or p.part.get("offers"):
        # A replacement has to carry what this part carries.
        carries = [m["mount"] for c in build.children(p.id) for m in c.part.get("mounts_to", [])]
        peers = [q for q in peers if not carries or any(o["mount"] in carries for o in q.get("offers", []))]
    bridges = [b for w in wants for b in cat.by_offer.get(w, []) if plugs_into(cat.parts[b], offers)]
    fits = [q["id"] for q in peers if plugs_into(q, offers)]
    holders = [b for w in wants for b in cat.by_offer.get(w, [])]
    if bridges:
        out["fix"] = f"Put one of these between them: {_list(bridges, cat)}."
    elif fits:
        out["fix"] = f"These fit there instead: {_list(fits, cat)}."
    else:
        carried = [c.part["name"] for c in build.children(p.id)]
        out["fix"] = "Nothing in the catalog plugs in there" + (f" and holds {' and '.join(carried)}." if carried else ".")
        if holders:
            hosts = {m["mount"] for b in holders for m in cat.parts[b].get("mounts_to", [])}
            out["fix"] += f" It would fit on {_list(holders, cat)}, made for {names(sorted(hosts))}."
    out["fits"] = list(dict.fromkeys(bridges or fits))
    return out


def _a(noun: str) -> str:
    return f"an {noun}" if noun[0] in "aeiou" else f"a {noun}"


def _list(ids, cat: Catalog, most: int = 4) -> str:
    names = [cat.parts[i]["name"] for i in dict.fromkeys(ids)]
    return ", ".join(names[:most]) + (f" and {len(names) - most} more" if len(names) > most else "")
