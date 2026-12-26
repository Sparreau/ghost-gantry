"""What a build means: does it connect, what's missing, what clashes, what it weighs, and which
lines of printer.cfg change. Every finding says how it's known and what to check by hand.

Levels: stop (can't be built, or would break something), warn (likely trouble), check (a person
has to look), info.
"""

import re
import tomllib
from collections import Counter
from dataclasses import dataclass

import klippercfg
import paths
from build import Build, Piece, _a, _list
from catalog import Catalog, weakest

LEVELS = ("stop", "warn", "check", "info")
VOLTS = {"5V": "5 V", "12V": "12 V", "VIN": "24 V"}
STEPS = {
    "input_shaper": "Run SHAPER_CALIBRATE.",
    "control": "Run PID_CALIBRATE.",
    "z_offset": "Run PROBE_CALIBRATE.",
    "rotation_distance": "Measure 100 mm of filament.",
    "pressure_advance": "Print a pressure advance test.",
}


def finding(cat: Catalog, level: str, code: str, title: str, why: str, claim: dict, parts=(), **more) -> dict:
    return {"level": level, "code": code, "title": title, "why": why, **cat.claim(claim), "parts": list(parts), **more}


def review(build: Build, cat: Catalog, cfg: klippercfg.Config) -> list[dict]:
    out = [dict(p) for p in build.problems]
    out += fits_to_check(build, cat)
    out += missing(build, cat)
    out += conflicts(build, cat)
    out += electrics(build, cat, cfg)
    out += lost(build, cat)
    out += unknowns(build, cat)
    return sorted(out, key=lambda f: LEVELS.index(f["level"]))


def fits_to_check(build: Build, cat: Catalog) -> list[dict]:
    """Connections that rest on a guess."""
    out = []
    for p in build.pieces.values():
        host = build.pieces.get(p.on)
        there = host and "known" in p.entry and "known" in host.entry  # both are on the real printer already
        if p.mount and p.joined_by == "guess" and not there:
            title = f"{p.part['name']} on {host.part['name']}: not confirmed"
            why = f"Both use “{cat.mounts[p.mount]['name']}”, but that this pair fits is a guess."
            claim = {"known": "guess", "check": " ".join(p.check)}
            out.append(finding(cat, "check", "unsure-fit", title, why, claim, [p.id, host.id]))
    return out


def missing(build: Build, cat: Catalog) -> list[dict]:
    out = []
    taken = Counter((p.on, p.mount) for p in build.pieces.values() if p.mount)
    for p in build.pieces.values():
        for offer in p.part.get("offers", []):
            short = offer.get("max", 1) - taken[p.id, offer["mount"]]
            if not offer.get("required") or short <= 0:
                continue
            fits = [q["id"] for q in cat.parts.values() if any(m["mount"] == offer["mount"] for m in q.get("mounts_to", []))]
            title = f"{p.part['name']} is missing {short if short > 1 else 'its'} {cat.mounts[offer['mount']].get('short', 'part')}"
            why = f"“{cat.mounts[offer['mount']]['name']}” has to be filled. In the catalog: {_list(fits, cat) or 'nothing yet'}."
            out.append(finding(cat, "warn", "missing-part", title, why, offer, [p.id], fits=fits))
        for need in p.part.get("needs", []):
            out += _need(p, need, build, cat)
    return out


def _need(p: Piece, need: dict, build: Build, cat: Catalog) -> list[dict]:
    if "tag" in need:
        others = [q for q in build.tagged(need["tag"]) if q.id != p.id]
        if others:
            return []
        gone = [q for q in build.base.pieces.values() if q.part["id"] == need.get("reuse")] if build.base else []
        if gone:
            title = f"{p.part['name']} reuses parts of the {gone[0].part['name']}"
            why = f"{need['what']}: taken from the one being removed."
            return [finding(cat, "info", "reuse", title, why, need, [p.id], reuse=gone[0].part["id"])]
        if need.get("reuse"):
            title, level = f"{p.part['name']} needs a donor kit", "warn"
        else:
            title, level = f"{p.part['name']} needs something else", "check" if need.get("soft") else "warn"
        return [finding(cat, level, "missing-part", title, f"{need['what']}.", need, [p.id])]
    boards = [q for q in build.toolhead() if "board" in q.part]
    if need["supply"] == "CAN" or any(need["supply"] in b.part["board"]["supplies"] for b in boards):
        return []
    title = f"{p.part['name']} needs {VOLTS[need['supply']]} at the toolhead"
    return [finding(cat, "warn", "missing-supply", title, f"{need['what']}.", need, [p.id])]


def conflicts(build: Build, cat: Catalog) -> list[dict]:
    out = []
    level = {"blocks": "stop", "collides": "warn", "warns": "check"}
    for p in build.pieces.values():
        for c in p.part.get("conflicts", []):
            hit = [q for tag in c["with"] for q in build.tagged(tag)]
            if not hit:
                continue
            verb = "doesn't work with" if c["level"] == "blocks" else "can hit"
            title = f"{p.part['name']} {verb} {' and '.join(dict.fromkeys(q.part['name'] for q in hit))}"
            guessed = [q.entry["check"] for q in hit if q.entry.get("known") == "guess"]
            claim = {**c, "check": " ".join([c.get("check", ""), *dict.fromkeys(guessed)]).strip()}
            claim = {k: v for k, v in claim.items() if v}
            fits = _instead(hit, c["with"], cat)
            more = {"fix": f"These clear more room: {_list(fits, cat)}.", "fits": fits} if fits else {}
            out.append(finding(cat, level[c["level"]], "conflict", title, c["why"], claim, [p.id, *(q.id for q in hit)], **more))
    return out


def _instead(hit: list[Piece], tags: list[str], cat: Catalog) -> list[str]:
    mounts = {q.mount for q in hit}
    return [
        q["id"]
        for q in cat.parts.values()
        if any(m["mount"] in mounts for m in q.get("mounts_to", [])) and not set(tags) & {q["id"], *q.get("tags", [])}
    ]


def lost(build: Build, cat: Catalog) -> list[dict]:
    """Sensors the real printer has and the trial build has no place for."""
    if not build.base:
        return []
    kept = {s for p in build.pieces.values() for s in p.config}
    gone = [p for p in build.base.pieces.values() if p.part["kind"] == "sensor" and not set(p.config) & kept]
    if not gone:
        return []
    mounts = {m["mount"] for p in gone for m in p.part["mounts_to"]}
    fits = [i for m in mounts for i in cat.by_offer.get(m, []) if i not in {p.part["id"] for p in build.base.pieces.values()}]
    names = " and ".join(p.part["name"][0].lower() + p.part["name"][1:] for p in gone)
    here = [p for p in build.pieces.values() if any(o["mount"] in mounts for o in p.part.get("offers", []))]
    why = "This build has a place for them but doesn't use it." if here else "No part of this build has a place for them."
    more = {"fix": f"With places for them: {_list(fits, cat)}.", "fits": fits} if fits and not here else {}
    claim = {"known": "derived", "how": "None of the new parts' files describes a sensor spot."}
    return [finding(cat, "warn", "lost-sensor", f"Lost: {names}", why, claim, [p.id for p in gone], **more)]


def unknowns(build: Build, cat: Catalog) -> list[dict]:
    """Parts drawn in place of something nobody has identified."""
    out = []
    for p in build.toolhead():
        if p.part.get("stand_in"):
            title = f"{p.part['name']} is a stand-in"
            claim = {"known": "guess", "check": p.part["stand_in"]}
            out.append(finding(cat, "check", "stand-in", title, p.part["about"], claim, [p.id]))
    return out


# --------------------------------------------------------------------------- the toolhead board


@dataclass
class Move:
    """One use of a toolhead board's pin, and where it goes on the new board."""

    section: str
    option: str
    at: klippercfg.Option
    old: str
    job: str | None  # what the old board calls that pin
    new: str | None  # None: the new board has no such output


def toolboard(build: Build) -> Piece | None:
    return next((p for p in build.toolhead() if "board" in p.part), None)


def mcu_of(p: Piece) -> str | None:
    return next((s.split(" ", 1)[1] for s in p.config if s.startswith("mcu ")), None)


def moves(build: Build, cfg: klippercfg.Config) -> list[Move]:
    """Where every pin of the old toolhead board goes when the board changes."""
    if not build.base:
        return []
    old, new = toolboard(build.base), toolboard(build)
    if not old or not new or old.part["id"] == new.part["id"]:
        return []
    jobs = {pin: job for job, pin in old.part["board"]["pins"].items()}
    pins = new.part["board"]["pins"]
    uses = cfg.pins(mcu_of(old) or "")
    # Fans pick first: the part fan and hotend fan can't be left out, anything else can.
    claimed = {s: p.part.get("role") for p in build.pieces.values() for s in p.config}
    fans = [u for u in uses if u[1] == "pin" and jobs.get(u[3]) in old.part["board"]["fans"]]
    fans.sort(key=lambda u: claimed.get(u[0]) not in ("fan", "hotend_fan"))
    free = [pins[f] for f in new.part["board"]["fans"]]
    where: dict[str, str | None] = {}
    for keep in (True, False):  # those that can stay on their pin do
        for section, _, _, pin in fans:
            wanted = claimed.get(section) in ("fan", "hotend_fan")
            if section not in where and keep and wanted and pin in free and _job_kept(jobs[pin], pin, pins):
                where[section] = pin
                free.remove(pin)
            elif section not in where and not keep:
                where[section] = free.pop(0) if free else None
    out = []
    for section, option, at, pin in uses:
        job = jobs.get(pin)
        target = where[section] if section in where and option == "pin" else pins.get(job or "")
        out.append(Move(section, option, at, pin, job, target))
    return out


def _job_kept(job: str, pin: str, pins: dict) -> bool:
    return pins.get(job) == pin


def electrics(build: Build, cat: Catalog, cfg: klippercfg.Config) -> list[dict]:
    out = []
    board = toolboard(build)
    fans = [p for p in build.toolhead() if p.part["kind"] == "fan"]
    if not board:
        return [finding(cat, "warn", "missing-part", "No toolhead board in this build", "Nothing drives the heater, fans and extruder.",
                        {"known": "derived", "how": "No part of the toolhead is a board."})]  # fmt: skip
    b = board.part["board"]
    for fan in {f.part["id"]: f for f in fans}.values():
        volts = fan.part.get("volts")
        if volts and volts not in b["fan_volts"]:
            title = f"{fan.part['name']} would get the wrong voltage"
            why = (
                f"It's a {VOLTS[volts]} fan. {board.part['name']} gives its fan plugs "
                f"{' or '.join(VOLTS[v] for v in b['fan_volts'])} only, which would burn it out."
            )
            same = [
                q["id"] for q in cat.parts.values()
                if q["kind"] == "fan" and q.get("volts") in b["fan_volts"] and q.get("role") == fan.part.get("role")
                and any(m["mount"] == fan.mount for m in q.get("mounts_to", []))
            ]  # fmt: skip
            fix = f"Use {_list(same, cat)}, or" if same else "Use"
            out.append(finding(cat, "stop", "fan-voltage", title, why, b, [fan.id, board.id], fits=same,
                               fix=f"{fix} a small {VOLTS['VIN']} to {VOLTS[volts]} converter."))  # fmt: skip
        elif volts and len(b["fan_volts"]) > 1 and "known" not in fan.entry:
            title = f"The fan jumper should be on {VOLTS[volts]} for {fan.part['name']}"
            why = f"{board.part['name']} has a voltage jumper for each fan plug."
            out.append(finding(cat, "check", "fan-jumper", title, why, b, [fan.id, board.id]))
    for role in dict.fromkeys(f.part.get("role") for f in fans):
        group = [f for f in fans if f.part.get("role") == role]
        amps = sum(f.part.get("amps", 0) for f in group)
        if len(group) > 1:
            title = f"Wire {len(group)} × {group[0].part['name']} to one plug"
            why = f"Together they draw about {amps:.1f} A; the plug gives {b['max_fan_amps']:.0f} A."
            level = "info" if amps <= b["max_fan_amps"] else "stop"
            out.append(finding(cat, level, "fan-shared", title, why, {"known": "derived", "how": "Sum of the fans' rated currents."}, [f.id for f in group]))
    for m in moves(build, cfg):
        if m.new is None and m.option in ("pin", "switch_pin", "sensor_pin"):
            title = f"[{m.section}] has nowhere to plug in"
            why = f"It uses {m.old} on the old board ({(m.job or 'no known job').replace('_', ' ')}). {board.part['name']} has no such output left."
            owner = [p.id for p in build.base.pieces.values() if m.section in p.config]
            check = {} if owner else {"check": f"Nobody has recorded what [{m.section}] drives. Follow the wire on the printer."}
            claim = {"known": "derived", "how": "Pin maps of both boards against printer.cfg.", **check}
            out.append(finding(cat, "check", "lost-output", title, why, claim, [board.id]))
    return out


# --------------------------------------------------------------------------- mass


def mass(build: Build) -> dict:
    """What rides on the X rail. Screws and wires aren't counted."""
    known, unknown, rows = [], [], []
    for p in build.toolhead():
        m = p.part["mass"]
        (known if "g" in m else unknown).append(p)
        rows.append({"id": p.id, "name": p.part["name"], "g": m.get("g"), "known": m["known"], "check": m.get("check", "")})
    guessed = sum(p.part["mass"]["g"] for p in known if p.part["mass"]["known"] == "guess")
    return {
        "g": round(sum(p.part["mass"]["g"] for p in known), 1),
        "known": weakest(*(p.part["mass"]["known"] for p in known)) if known else "guess",
        "guessed_g": round(guessed, 1),
        "without": [p.part["name"] for p in unknown],
        "note": "Screws, wires and umbilical aren't counted.",
        "parts": rows,
    }


# --------------------------------------------------------------------------- shopping


def shopping(build: Build, cat: Catalog) -> dict:
    """What to print, buy and reuse: for a trial build, only what the real one doesn't have."""
    have = Counter(p.part["id"] for p in build.base.pieces.values()) if build.base else Counter()
    new = []
    for p in build.pieces.values():
        if have[p.part["id"]] > 0:
            have[p.part["id"]] -= 1
        else:
            new.append(p)
    out = {"print": [], "buy": [], "reuse": [], "screws": []}
    if not build.base:
        new = []
    counts = Counter(p.part["id"] for p in new)
    for pid, qty in counts.items():
        part = cat.parts[pid]
        row = {"part": pid, "name": part["name"], "qty": qty, "source": cat.source_of(part)}
        if part["made"] == "bought":
            out["buy"].append(row)
        else:
            files = [{"file": x["file"], "qty": x["qty"] * qty, **cat.claim(x)} for x in part.get("prints", [])]
            out["print"].append({**row, "g": part["mass"].get("g"), "also": files})
        for x in part.get("buys", []):
            out["buy"].append({"name": x["item"], "qty": x["qty"] * qty, "for": part["name"], **cat.claim(x)})
        for need in part.get("needs", []):
            if need.get("reuse") and build.base and any(q.part["id"] == need["reuse"] for q in build.base.pieces.values()):
                out["reuse"].append({"name": need["what"], "for": part["name"], **cat.claim(need)})
    if build.base:
        kept = Counter(p.part["id"] for p in build.pieces.values())
        for p in build.base.pieces.values():
            same = p.part["id"] in kept and p.id not in {q.id for q in build.pieces.values() if q.entry is p.entry}
            if same and kept[p.part["id"]] > 0:
                out["reuse"].append({"name": p.part["name"], "for": "moves over from the old toolhead", "known": "derived", "how": "In both builds."})
    screws: dict[str, dict] = {}
    for p in new:
        for x in p.part.get("hardware", []):
            row = screws.setdefault(x["item"], {"item": x["item"], "qty": 0, "for": [], **cat.claim(x)})
            row["qty"] += x["qty"]
            row["for"] = list(dict.fromkeys([*row["for"], p.part["name"]]))
            if x.get("from"):
                row["reuse"] = f"From the {x['from'].replace('-', ' ')}."
    out["screws"] = sorted(screws.values(), key=lambda r: r["item"])
    return out


# --------------------------------------------------------------------------- config


def config_changes(build: Build, cat: Catalog, cfg: klippercfg.Config) -> tuple[list[dict], list[klippercfg.Edit]]:
    """The lines of printer.cfg this build changes. `edits` are only the ones known well enough to write."""
    rows, edits = [], []
    old_ids = {id(p.entry) for p in build.base.pieces.values()} if build.base else set()
    new = [p for p in build.pieces.values() if id(p.entry) not in old_ids]
    gone = [p for p in build.base.pieces.values() if id(p.entry) not in {id(q.entry) for q in build.pieces.values()}] if build.base else []

    def row(section, option, action, now, to, why, claim, part, at=None, **more):
        for r in rows:  # two parts asking for the same thing make one row
            if (r["section"], r["option"], r["action"], r["to"]) == (section, option, action, to):
                if why not in r["why"]:
                    r["why"] += f" {why}"
                return
        rows.append({
            "section": section, "option": option, "action": action, "from": now, "to": to, "why": why,
            "file": at.file if at else None, "line": at.line if at else None,
            "part": part.part["name"], **cat.claim(claim), **more,
        })  # fmt: skip

    def drop(section, why, claim, part):
        s = cfg.sections.get(section)
        if s and not any(r["section"] == section and r["action"] == "remove" for r in rows):
            row(section, None, "remove", None, None, why, claim, part, s)
            edits.append(klippercfg.comment_out(cfg, s.file, s.line, s.end, why))

    # 1. Parts that go and whose job nobody takes over.
    kept = {s for p in build.pieces.values() for s in p.config}
    for p in gone:
        for s in p.config:
            if s not in kept:
                drop(s, f"{p.part['name']} is gone, and nothing in this build replaces it.", {"known": "derived", "how": "No part claims this section."}, p)

    # 2. A new toolhead board: every pin, by what it does.
    board = toolboard(build)
    dropped = {r["section"] for r in rows}
    if board and board in new and moves(build, cfg):
        b = board.part["board"]
        mcu = mcu_of(board)
        uuid = cfg.get(f"mcu {mcu}", "canbus_uuid")
        if uuid:
            why = "Every board has its own number. Until it's changed, Klipper can't find the new one."
            row(f"mcu {mcu}", "canbus_uuid", "set", uuid.value, "?", why,
                {"known": "derived", "how": "The board is another one.", "check": "Flash the new board, then read its number with canbus_query.py."}, board, uuid)  # fmt: skip
        for m in moves(build, cfg):
            if m.section in dropped or m.old == m.new:
                continue
            why = f"{m.old} is “{(m.job or 'unknown').replace('_', ' ')}” on the old board."
            if m.new:
                row(m.section, m.option, "set", f"{mcu}:{m.old}", f"{mcu}:{m.new}", f"{why} {m.new} drives it on the new one.", b, board, m.at)
                edits.append(klippercfg.replace_value(cfg, m.at, m.old, m.new))
            elif m.option in ("pin", "switch_pin", "sensor_pin"):
                more = " Its chip can report its own temperature: sensor_type temperature_mcu, sensor_mcu " + f"{mcu}." if m.job == "board_ntc" else ""
                drop(m.section, f"{why} The new one has no such output left.{more}", b, board)
            else:
                row(m.section, m.option, "remove", f"{mcu}:{m.old}", None, f"{why} The new one has no such input.", b, board, m.at)
                edits.append(klippercfg.comment_out(cfg, m.at.file, m.at.line, m.at.end, f"{board.part['name']} has no fan speed input"))
                for extra in ("tachometer_ppr", "tachometer_poll_interval"):
                    o = cfg.get(m.section, extra) if m.option == "tachometer_pin" else None
                    if o:
                        edits.append(klippercfg.comment_out(cfg, o.file, o.line, o.end))
        accel = b.get("accel")
        now = cfg.get(accel["chip"], "axes_map") if accel else None
        if now and now.value.replace(" ", "") != accel["axes_map"]:
            row(accel["chip"], "axes_map", "set", now.value, accel["axes_map"], "The accelerometer is on the board, and the new board faces another way.", accel, board, now)
            edits.append(klippercfg.replace_value(cfg, now, now.value, accel["axes_map"]))

    # 3. What each new part asks for.
    before = {(c["section"], c.get("option")): c.get("value") for p in gone for c in p.part.get("config", []) if c["action"] == "set"}
    for p in new if build.base else build.pieces.values():
        for c in p.part.get("config", []):
            if c["action"] in ("set-from-board", "keep"):
                continue
            for section in _sections(c["section"], p, build, cfg):
                option = c.get("option")
                o = cfg.get(section, option) if option else None
                now, to = o.value if o else None, c.get("value")
                same = now is not None and to is not None and _equal(now, to)
                if c["action"] == "set" and same:
                    continue
                if c["action"] == "remove" and o is None or c["action"] != "add" and section not in cfg.sections:
                    continue
                step = STEPS.get(option or section, "")
                if c["action"] == "set" and before.get((section, option)) == to and o:
                    why = f"{c['why']} Yours was calibrated from the same starting value, so keep it and check."
                    row(section, option, "check", now, now, why, c, p, o, step=step)
                elif c["action"] == "set" and not build.base:
                    row(section, option, "check", now, now, f"{c['why']} The usual starting value is {to}; yours has been calibrated.", c, p, o)
                elif c["action"] == "set":
                    row(section, option, "set", now, str(to), c["why"], c, p, o or cfg.sections[section], step=step)
                    edits.append(_set(cfg, section, option, o, str(to)))
                elif c["action"] == "remove":
                    row(section, option, "remove", now, None, c["why"], c, p, o)
                    edits.append(klippercfg.comment_out(cfg, o.file, o.line, o.end, f"Not used with {p.part['name']}"))
                elif build.base:
                    row(section, option, c["action"], now, str(to) if to is not None else None, c["why"], c, p, o or cfg.sections.get(section), step=step)
    # 4. Macros that still mention something that's gone.
    for name in [r["section"] for r in rows if r["action"] == "remove" and not r["option"] and " " in r["section"]]:
        for place in _mentions(cfg, name, {r["section"] for r in rows if r["action"] == "remove" and not r["option"]}):
            row(place.name, None, "check", None, None, f"It uses {name.split(' ', 1)[1]}, which is gone.",
                {"known": "derived", "how": "Found by name in the config."}, build.toolhead()[0], place)  # fmt: skip
    order = {"set": 0, "add": 1, "remove": 2, "recalibrate": 3, "check": 4}
    rows.sort(key=lambda r: order[r["action"]])
    return rows, edits


def _mentions(cfg: klippercfg.Config, section: str, gone: set[str]) -> list[klippercfg.Section]:
    word = re.compile(rf"(?<![\w]){re.escape(section.split(' ', 1)[1])}(?![\w])")
    if section.split(" ")[0] in ("temperature_sensor", "controller_fan", "fan_generic"):
        word = re.compile(re.escape(section))  # their short names are too common to look for
    return [
        s for s in cfg.sections.values()
        if s.name not in gone and any(word.search(o.value) for k, o in s.options.items() if not k.endswith("pin"))
    ]  # fmt: skip


def _sections(name: str, p: Piece, build: Build, cfg: klippercfg.Config) -> list[str]:
    """`neopixel` in a part file means the neopixel section this printer drives the part with."""
    if name in cfg.sections:
        return [name]
    mine = [s for q in [p, *build.under(p.id)] for s in q.config if s.split(" ")[0] == name]
    return list(dict.fromkeys(mine)) or [name]


def _equal(now: str, to) -> bool:
    try:
        return abs(float(now) - float(to)) < 1e-9
    except ValueError:
        return now.replace(" ", "") == str(to).replace(" ", "")


def _set(cfg, section, option, o, to) -> klippercfg.Edit:
    if o:
        return klippercfg.replace_value(cfg, o, o.value, to)
    s = cfg.sections[section]
    return klippercfg.Edit(s.file, s.line, s.line, [cfg.files[s.file][s.line - 1], f"{option}: {to}"])
