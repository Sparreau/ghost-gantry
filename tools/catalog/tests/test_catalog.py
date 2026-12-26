import copy
import json

import pytest

import catalog
import paths


def test_every_file_loads(cat):
    assert len(cat.parts) >= 70


def test_parts_named_in_the_brief_are_there(cat):
    for pid in """stealthburner-cover galileo2-g2e bambu-style-hotend voron-tap-r8 ebb-sb2209-v10 voron-24-gantry
        voron-24-front-idler-left voron-24-front-idler-right a4t-cowling-bambu-o2-tap a4t-cowling-bambu-o2-xol
        a4tv2-body-bambu-o2-tap a4tv2-body-bambu-o2-xol a4tv2-ducts-4010 wristwatch-g2 wristwatch-bmg orbiter-2
        sherpa-mini xol-carriage-v1 xol-carriage-v2 crossbow ebb36-v12 bfi-24-front-idler-left
        ramalama-24-front-idler-left fan-2510-delta-5v fan-4010-gdstime-12k-24v emu-changer boxturtle""".split():
        assert pid in cat.parts


@pytest.mark.parametrize("known,missing", [("published", "link"), ("measured", "by"), ("derived", "how"), ("guess", "check")])
def test_a_claim_must_say_how_its_known(known, missing):
    assert any(missing in e for e in catalog.check_claim({"known": known}, {}))


def bad(cat, change):
    schema = json.loads((paths.SCHEMA / "part.schema.json").read_text(encoding="utf-8"))
    part = copy.deepcopy(cat.parts["voron-tap-r8"])
    change(part)
    return catalog.check_part(part, paths.PARTS / "voron-tap-r8.toml", schema, cat.sources, cat.mounts, set(cat.parts))


def test_mistakes_are_refused(cat):
    assert bad(cat, lambda p: None) == []
    assert bad(cat, lambda p: p.update(id="other"))
    assert bad(cat, lambda p: p.update(source="nowhere"))
    assert bad(cat, lambda p: p.update(colour="red"))
    assert bad(cat, lambda p: p["mounts_to"][0].update(mount="made-up"))
    assert bad(cat, lambda p: p["mounts_to"][0].pop("known"))
    assert bad(cat, lambda p: p["mounts_to"][0].pop("link"))
    assert bad(cat, lambda p: p["mass"].update(g=-1))


def test_links_name_a_line_at_a_pinned_commit(cat):
    url = cat.url("a4t:README.md#L51")
    assert url.startswith("https://github.com/Armchair-Heavy-Industries/A4T/blob/d675d35") and url.endswith("#L51")
    assert "%20" in cat.url("a4t:STL/WW-BMG for A4T/README.md#L4")
    assert all(len(s["commit"]) == 40 for s in cat.sources.values())


def test_an_answer_is_as_sure_as_its_weakest_step():
    assert catalog.weakest("measured", "published") == "published"
    assert catalog.weakest("published", "guess", "derived") == "guess"


def test_physics_values_say_how_theyre_known(cat):
    rows = [(k, c) for k, p in cat.parts.items() for c in p.get("physics", [])]
    assert rows and all(c["value"] > 0 and c["known"] in ("published", "measured", "derived", "guess") for _, c in rows)
