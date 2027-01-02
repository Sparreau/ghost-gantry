"""Read a Klipper config with its includes, and write a proposed change to it as a patch.

Nothing here changes a printer's config: a patch is text, saved in local/.
"""

import difflib
import re
from dataclasses import dataclass, field
from pathlib import Path

SAVED = "#*#"
PIN = re.compile(r"(?P<mcu>[A-Za-z_][\w]*)\s*:\s*(?P<pin>P[A-K]\d{1,2})\b")


@dataclass
class Option:
    value: str
    file: str
    line: int  # 1 is the first line
    end: int  # the last line of a value that runs over several lines
    saved: bool = False  # from the SAVE_CONFIG block, which is never edited


@dataclass
class Section:
    name: str
    file: str
    line: int
    end: int
    options: dict[str, Option] = field(default_factory=dict)


@dataclass
class Config:
    files: dict[str, list[str]]
    sections: dict[str, Section]

    def get(self, section: str, option: str) -> Option | None:
        s = self.sections.get(section)
        return s.options.get(option) if s else None

    def pins(self, mcu: str) -> list[tuple[str, str, Option, str]]:
        """Every option that uses a pin on this board: section, option, its place, the pin."""
        return [
            (s.name, name, o, m["pin"])
            for s in self.sections.values()
            for name, o in s.options.items()
            for m in PIN.finditer(o.value)
            if m["mcu"] == mcu
        ]


def _strip(line: str) -> str:
    return re.split(r"[#;]", line, maxsplit=1)[0].rstrip()


def _parse(name: str, folder: Path, cfg: Config, parents: tuple[str, ...] = ()) -> None:
    if name in parents:
        raise ValueError(f"Recursive Klipper include: {' -> '.join((*parents, name))}")
    lines = (folder / name).read_text(encoding="utf-8").splitlines()
    cfg.files[name] = lines
    section: Section | None = None
    option: Option | None = None
    for n, raw in enumerate(lines, 1):
        saved = raw.startswith(SAVED)
        line = raw[len(SAVED) :].strip("\n") if saved else raw
        line = line[1:] if saved and line.startswith(" ") else line
        text = _strip(line)
        header = re.match(r"\[([^\]]+)\]", text)
        if header:
            title = " ".join(header[1].split())
            option = None
            if title.startswith("include "):
                section = None
                pattern = title[8:].strip()
                if Path(pattern).is_absolute():
                    raise ValueError(f"Include outside the config folder: {pattern}")
                matches = sorted((folder / name).parent.glob(pattern))
                for path in matches:
                    relative = path.resolve().relative_to(folder.resolve()).as_posix()
                    _parse(relative, folder, cfg, (*parents, name))
                continue
            section = cfg.sections.setdefault(title, Section(title, name, n, n))
            continue
        if section is None or not text.strip():
            continue
        found = re.match(r"([A-Za-z_][\w]*)\s*[:=]\s*(.*)$", text)
        if found and not text[0].isspace():
            option = Option(found[2].strip(), name, n, n, saved)
            section.options[found[1].lower()] = option  # the saved block comes last, so it wins
        elif option and text[0].isspace():
            option.value = f"{option.value}\n{text.strip()}".strip()
            option.end = n
        if not saved and section.file == name:
            section.end = n


def load(path: Path) -> Config:
    cfg = Config({}, {})
    _parse(path.name, path.parent, cfg)
    return cfg


@dataclass
class Edit:
    file: str
    line: int
    end: int
    new: list[str]


def replace_value(cfg: Config, o: Option, old: str, new: str) -> Edit:
    """Change one value and keep the line's spacing and comment."""
    line = cfg.files[o.file][o.line - 1]
    at = line.index(old, re.search(r"[:=]", line).end())
    return Edit(o.file, o.line, o.line, [line[:at] + new + line[at + len(old) :]])


def comment_out(cfg: Config, file: str, line: int, end: int, why: str = "") -> Edit:
    """Turn lines into comments. The reason is plain ASCII, as old Klipper versions expect."""
    body = [f"#{t}" if t.strip() and not t.lstrip().startswith("#") else t for t in cfg.files[file][line - 1 : end]]
    why = why.replace("“", '"').replace("”", '"')
    return Edit(file, line, end, [f"# {why}", *body] if why else body)


def apply(cfg: Config, edits: list[Edit]) -> dict[str, list[str]]:
    """Every file with the edits made, in memory only."""
    out = {name: list(lines) for name, lines in cfg.files.items()}
    for e in sorted(edits, key=lambda e: e.line, reverse=True):
        out[e.file][e.line - 1 : e.end] = e.new
    return out


def patch(cfg: Config, edits: list[Edit], prefix: str) -> str:
    """A git-style patch. `prefix` is the config folder's path in this repo."""
    out = []
    for file, after in apply(cfg, edits).items():
        before = cfg.files[file]
        out += difflib.unified_diff(before, after, f"a/{prefix}/{file}", f"b/{prefix}/{file}", lineterm="", n=2)
    return "\n".join(out) + "\n" if out else ""
