"""Compare a real firmware's data dictionary with a virtual board's. Used by check_dict.sh."""

import json
import sys

# These say how it was built, or are numbered in file order. The host never compares them.
IGNORE = {"build_versions", "app"}
UNORDERED = {"static_string_id"}


def flat(d: dict) -> dict:
    out = {}
    for name, value in d.items():
        if name in IGNORE:
            continue
        if name in ("commands", "responses", "output"):
            out[name] = set(value)  # message numbers differ; the host looks them up by text
        elif name == "enumerations":
            for enum, values in value.items():
                keys = set(values) if enum in UNORDERED else {
                    (k, tuple(v) if isinstance(v, list) else v) for k, v in values.items()}
                out[f"enumeration {enum}"] = keys
        elif name == "config":
            out[name] = {(k, v) for k, v in value.items()}
        else:
            out[name] = {str(value)}
    return out


real, ours = (flat(json.load(open(p))) for p in sys.argv[1:3])
bad = 0
for name in sorted(real.keys() | ours.keys()):
    missing = real.get(name, set()) - ours.get(name, set())
    extra = ours.get(name, set()) - real.get(name, set())
    if missing or extra:
        # Our own shutdown messages are allowed
        harmless = name == "enumeration static_string_id"
        bad += not harmless
        print(f"{'note' if harmless else 'DIFFERENT'} {name}: missing {sorted(map(str, missing))}"
              f" extra {sorted(map(str, extra))}")
    else:
        print(f"same {name} ({len(real[name])})")
print("PASS" if not bad else "FAIL")
sys.exit(bool(bad))
