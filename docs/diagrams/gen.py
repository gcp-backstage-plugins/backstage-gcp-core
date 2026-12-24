#!/usr/bin/env python3
"""Build the two README diagrams as .excalidraw scenes (light + dark).

Usage: python3 gen.py OUTDIR
Writes functional (how one foundation serves every plugin) and architecture
(what gcp-core is made of), each as NAME.excalidraw and NAME-dark.excalidraw.
Layout as code: fixed coordinates, fixed seeds, so a second run gives the same
files. Next step: render.py, then the stamp (see README.md).
"""

import json
import random
import sys

LIGHT = {"bg": "#ffffff", "ink": "#1e1e1e", "muted": "#6b737c", "claude": "#d97757", "stop": "#c92a2a"}
DARK = {"bg": "#0d1117", "ink": "#d0d7de", "muted": "#8b949e", "claude": "#d97757", "stop": "#ff8787"}
# light fill -> dark fill (same hue, low luminance)
FILLS = {
    "blue": ("#a5d8ff", "#1b3a57"),
    "green": ("#b2f2bb", "#1d4428"),
    "teal": ("#c3fae8", "#143f37"),
    "red": ("#ffc9c9", "#562525"),
    "violet": ("#d0bfff", "#35275c"),
    "yellow": ("#ffec99", "#4a3f12"),
    "claude": ("#f9d9cb", "#5c2f1f"),
    "gray": ("#e9ecef", "#262c33"),
    "none": ("transparent", "transparent"),
}
EXCALIFONT = 5
CHAR_W = 0.5  # average glyph width / font size, enough to size free text


class Scene:
    def __init__(self, dark):
        self.dark = dark
        self.pal = DARK if dark else LIGHT
        self.els = []
        self.n = 0
        self.rnd = random.Random(42)

    def _base(self, kind, x, y, w, h, **kw):
        self.n += 1
        el = {
            "id": f"{kind[:2]}{self.n}",
            "type": kind,
            "x": x,
            "y": y,
            "width": w,
            "height": h,
            "angle": 0,
            "strokeColor": self.pal["ink"],
            "backgroundColor": "transparent",
            "fillStyle": "solid",
            "strokeWidth": 2,
            "strokeStyle": "solid",
            "roughness": 1,
            "opacity": 100,
            "groupIds": [],
            "frameId": None,
            "roundness": None,
            "seed": self.rnd.randint(1, 2**31 - 1),
            "version": 1,
            "versionNonce": self.rnd.randint(1, 2**31 - 1),
            "isDeleted": False,
            "boundElements": [],
            "updated": 1,
            "link": None,
            "locked": False,
        }
        el.update(kw)
        self.els.append(el)
        return el

    def text(self, x, y, s, size=20, align="left", w=None, color=None, container=None, valign="top"):
        lines = s.split("\n")
        h = len(lines) * size * 1.25
        if w is None:
            w = max(len(line) for line in lines) * size * CHAR_W
        return self._base(
            "text",
            x,
            y,
            w,
            h,
            text=s,
            originalText=s,
            fontSize=size,
            fontFamily=EXCALIFONT,
            textAlign=align,
            verticalAlign=valign,
            containerId=container,
            lineHeight=1.25,
            autoResize=True,
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
        )

    def note(self, x, y, s, size=18, color="muted"):
        return self.text(x, y, s, size=size, color=color)

    def box(self, x, y, w, h, label="", fill="gray", size=20, dashed=False, ellipse=False, stroke=None, width=2):
        el = self._base(
            "ellipse" if ellipse else "rectangle",
            x,
            y,
            w,
            h,
            backgroundColor=FILLS[fill][1 if self.dark else 0],
            strokeStyle="dashed" if dashed else "solid",
            strokeWidth=width,
            strokeColor=self.pal.get(stroke, stroke) or self.pal["ink"],
            roundness=None if ellipse else {"type": 3},
        )
        if label:
            th = (label.count("\n") + 1) * size * 1.25
            t = self.text(
                x + 6, y + (h - th) / 2, label, size=size, align="center", w=w - 12, container=el["id"], valign="middle"
            )
            el["boundElements"].append({"type": "text", "id": t["id"]})
        return el

    def frame(self, x, y, w, h, title, size=22, stroke="muted", width=2):
        el = self.box(x, y, w, h, fill="none", stroke=stroke, width=width)
        self.text(x + 14, y + 10, title, size=size, color=stroke)
        return el

    def arrow(self, pts, both=False, dashed=False, start=None, end=None, color=None):
        x0, y0 = pts[0]
        rel = [[px - x0, py - y0] for px, py in pts]
        xs = [p[0] for p in rel]
        ys = [p[1] for p in rel]
        el = self._base(
            "arrow",
            x0,
            y0,
            max(xs) - min(xs),
            max(ys) - min(ys),
            points=rel,
            lastCommittedPoint=None,
            startArrowhead="arrow" if both else None,
            endArrowhead="arrow",
            elbowed=False,
            strokeStyle="dashed" if dashed else "solid",
            strokeColor=self.pal.get(color, color) or self.pal["ink"],
            roundness={"type": 2} if len(pts) == 2 else None,
            startBinding=None,
            endBinding=None,
        )
        for key, tgt in (("startBinding", start), ("endBinding", end)):
            if tgt is not None:
                el[key] = {"elementId": tgt["id"], "focus": 0, "gap": 4}
                tgt["boundElements"].append({"type": "arrow", "id": el["id"]})
        return el

    def doc(self):
        return {
            "type": "excalidraw",
            "version": 2,
            "source": "docs/diagrams/gen.py",
            "elements": self.els,
            "appState": {"viewBackgroundColor": self.pal["bg"], "gridSize": None},
            "files": {},
        }


def functional(dark):
    """The path of one request: who asks, what gcp-core checks, what leaves, what is kept."""
    s = Scene(dark)
    s.text(40, 20, "gcp-core: how one foundation works for every GCP plugin", size=28)
    s.note(40, 62, "solid: gcp-core · dashed: outside this repository")

    user = s.box(350, 104, 270, 84, "Portal user\nasks for a change", fill="blue", ellipse=True, dashed=True, size=18)
    plugin = s.box(350, 244, 270, 90, "Suite plugin\nlicences, budgets, APIs…", fill="violet", dashed=True)
    s.arrow([(485, 188), (485, 244)], start=user, end=plugin)

    core = s.frame(330, 396, 310, 394, "gcp-core", stroke="claude", width=3)
    access = s.box(350, 446, 270, 122, "1. Project access\nIAM, groups, catalog\ninside the scope", fill="claude")
    s.arrow([(485, 334), (485, 446)], start=plugin, end=access)
    s.text(498, 350, "may this person\nact on this project?", size=16)
    write = s.box(350, 660, 270, 106, "2. Write boundary\nshadowWrite()", fill="yellow")
    s.arrow([(485, 568), (485, 660)], start=access, end=write)
    s.text(498, 588, "yes: the plugin\nasks to write", size=16)

    refused = s.box(730, 457, 230, 100, "Project not listed\nthe plugin refuses", fill="red", stroke="stop", dashed=True, size=18)
    s.arrow([(620, 507), (730, 507)], start=access, end=refused, color="stop")
    s.text(658, 480, "no", size=16, color="stop")
    skipped = s.box(730, 660, 230, 106, "Shadow mode: on\n(the default)\nnothing is sent", fill="gray", size=18)
    s.arrow([(620, 713), (730, 713)], start=write, end=skipped)
    s.text(662, 686, "on", size=16)

    done = s.box(
        330, 874, 310, 118, "Outside systems\nGoogle Cloud · tickets\nchange requests · messages",
        fill="green", dashed=True, size=18,
    )
    s.arrow([(485, 766), (485, 874)], start=write, end=done)
    s.text(498, 812, "off: it is sent", size=16)
    audit = s.box(730, 874, 230, 118, "Audit log\nwho, what, target,\nsent or skipped", fill="teal", size=18)
    s.arrow([(640, 933), (730, 933)], start=done, end=audit)
    s.text(652, 904, "result", size=16)
    s.arrow([(845, 766), (845, 874)], start=skipped, end=audit)

    team = s.box(40, 446, 220, 90, "Platform team\nthe adopter", fill="blue", ellipse=True, dashed=True, size=18)
    conf = s.box(40, 596, 220, 170, "gcpCore settings\nmodes, scope,\nshadow mode,\nor its own parts\n(overrides)", fill="gray", dashed=True, size=18)
    s.arrow([(150, 536), (150, 596)], start=team, end=conf)
    s.arrow([(260, 681), (330, 681)], start=conf, end=core)

    s.note(40, 874, "No settings, outside\nproduction: simulated\nparts, no cloud, and\nnothing leaves.", size=18, color="claude")
    return s.doc()


def architecture(dark):
    """Folders of this repository on the left, what they talk to on the right."""
    s = Scene(dark)
    s.text(40, 20, "gcp-core: what it is made of", size=28)
    s.note(40, 62, "solid: in this repository · dashed: outside it · pre-alpha")

    lx, lw, rx, rw = 60, 420, 640, 300
    s.frame(40, 104, 460, 1090, "This repository")
    suite = s.box(lx, 150, lw, 76, "docs/suite/SUITE.md\nthe contract of the whole suite", fill="gray", size=18)
    react = s.box(lx, 256, lw, 76, "plugins/gcp-core-react\nUI kit: project picker, audit table…", fill="blue", size=18)
    back = s.box(lx, 384, lw, 76, "plugins/gcp-core-backend (optional)\nREST: health, my projects", fill="blue", size=18)
    node = s.box(
        lx, 512, lw, 270,
        "plugins/gcp-core-node\nthe service: gcpCoreServiceRef\n\nauth · project access · directory\n"
        "tickets · GitOps · notifications\nGoogle clients, simulated twins\nshadow writes, audit, job locks",
        fill="claude", stroke="claude", width=4, size=18,
    )
    common = s.box(lx, 846, lw, 76, "plugins/gcp-core-common\ntypes, permissions, errors, redaction", fill="yellow", size=18)
    kit = s.box(lx, 952, lw, 100, "HOW_TO_INTEGRATE.md, templates/\nadopter kit: config, wiring,\nTerraform IAM, CI jobs", fill="green", size=18)
    ci = s.box(lx, 1082, lw, 90, ".github/workflows/\nCI: repository checks, build,\ntests on PostgreSQL", fill="gray", size=18)

    s.arrow([(270, 332), (270, 384)], start=react, end=back)
    s.text(284, 346, "REST", size=16)
    s.arrow([(270, 460), (270, 512)], start=back, end=node)
    s.text(284, 474, "injects the service", size=16)
    s.arrow([(270, 782), (270, 846)], start=node, end=common)
    s.text(284, 802, "the three others import it", size=16)

    plugins = s.box(rx, 150, rw, 400, "Suite plugins\ntheir own repositories\n\npackages pinned\nby commit", fill="violet", dashed=True)
    s.arrow([(rx, 188), (480, 188)], start=plugins, end=suite)
    s.text(532, 160, "follow", size=16)
    s.arrow([(rx, 294), (480, 294)], start=plugins, end=react)
    s.text(532, 266, "render", size=16)
    s.arrow([(rx, 532), (480, 532)], start=plugins, end=node)
    s.text(532, 504, "inject", size=16)

    google = s.box(rx, 576, rw, 76, "Google Cloud APIs\nkeyless credentials (ADC)", fill="green", dashed=True, size=18)
    s.arrow([(480, 614), (rx, 614)], start=node, end=google)
    ext = s.box(rx, 678, rw, 100, "Company systems\ntracker, Git forge, webhook,\ndirectory, mail", fill="green", dashed=True, size=18)
    s.arrow([(480, 728), (rx, 728)], start=node, end=ext)
    portal = s.box(
        rx, 846, rw, 206, "The adopter's Backstage\n\napp-config, catalog,\nnotifications,\nPostgreSQL",
        fill="blue", dashed=True, size=18,
    )
    s.arrow([(480, 764), (560, 764), (560, 884), (rx, 884)], start=node, end=portal)
    s.text(510, 812, "uses", size=16)
    s.arrow([(480, 1002), (rx, 1002)], start=kit, end=portal)
    s.text(520, 974, "copied into", size=16)
    bel = s.box(rx, 1082, rw, 90, "Belayline harness\nreusable workflows,\npinned by commit", fill="violet", dashed=True, size=18)
    s.arrow([(480, 1127), (rx, 1127)], start=ci, end=bel)
    s.text(536, 1099, "calls", size=16)
    return s.doc()


def main():
    out = sys.argv[1]
    for name, fn in (("functional", functional), ("architecture", architecture)):
        for dark, suffix in ((False, ""), (True, "-dark")):
            with open(f"{out}/{name}{suffix}.excalidraw", "w") as f:
                json.dump(fn(dark), f, indent=1)
                f.write("\n")


if __name__ == "__main__":
    main()
