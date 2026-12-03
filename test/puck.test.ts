import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandLine, desktopCommand, parseDesktopEntry, resolveApp, windowHints } from "../src/apps.ts";
import { pickWorkspace } from "../src/arrange.ts";
import { captureDensity, grimScale } from "../src/capture.ts";
import { chooseTextSource, parsePoint, parseRegion, processStartedAt } from "../src/inspect.ts";
import { extentOf, resolveRef, takeSnapshot } from "../src/layout.ts";
import { parseHistory } from "../src/noctalia.ts";
import { cleanForOcr, digitZeros, type Gray, parsePnm, toInk } from "../src/ocr.ts";
import { NotShowing, clickOps, dragOps, edgeRefusal, helperPath, inputRefusal, layoutBounds, moveOp, onScreen, windowAt, windowPoints } from "../src/pointer.ts";
import { assertOutputs, assertUnrestricted } from "../src/scope.ts";
import { chordOp, keyTarget, overlayKeysRefusal } from "../src/keys.ts";
import { describeDesktop } from "../src/tools/observe.ts";
import { type Layer, type Snapshot, parseOutputs, parseWindows, parseWorkspaces } from "../src/umbriel.ts";

// Real `umbriel … --json` output captured on gaia-arch.
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8")) as unknown;
const snap: Snapshot = {
  windows: parseWindows(fixture("windows")),
  workspaces: parseWorkspaces(fixture("workspaces")),
  outputs: parseOutputs(fixture("outputs")),
  focused: null,
};

describe("umbriel parsing", () => {
  it("reads the live JSON shapes", () => {
    expect(snap.outputs.map((o) => o.name).sort()).toEqual(["DP-2", "HDMI-A-1"]);
    expect(snap.workspaces).toHaveLength(8);
    expect(snap.windows[0]).toMatchObject({ app_id: "Spotify", workspace: "DP-2:6" });
  });

  it("describes the desktop with only the flags that are set", () => {
    const view = describeDesktop(snap, new Set([snap.windows[0]!.id]));
    expect(view.windows[0]).toMatchObject({ launched_by_puck: true, visible: true });
    expect(view.windows[0]).not.toHaveProperty("floating");
  });
});

describe("pickWorkspace", () => {
  const spotify = snap.windows.find((w) => w.app_id === "Spotify")!;

  it("reuses a workspace holding only the leading requested windows", () => {
    expect(pickWorkspace(snap, "DP-2", [spotify.id, "other"]).id).toBe("DP-2:6");
    // Spotify would end up first there, not second.
    expect(pickWorkspace(snap, "DP-2", ["other", spotify.id]).name).toBe("Browsers");
  });

  it("skips a workspace holding the windows in the wrong order", () => {
    const b = { ...spotify, id: "b", x: spotify.x - 500 }; // left of Spotify on the same workspace
    const swapped = { ...snap, windows: [...snap.windows, b] };
    expect(pickWorkspace(swapped, "DP-2", [spotify.id, "b"]).name).toBe("Browsers");
    expect(pickWorkspace(swapped, "DP-2", ["b", spotify.id]).id).toBe("DP-2:6");
  });

  it("otherwise picks the lowest-index empty workspace", () => {
    expect(pickWorkspace(snap, "DP-2", ["other"]).name).toBe("Browsers");
  });

  it("refuses when every workspace has someone else's windows", () => {
    const full = { ...snap, workspaces: snap.workspaces.map((ws) => ({ ...ws, window_count: 1 })) };
    expect(() => pickWorkspace(full, "DP-2", ["other"])).toThrow(/pass `workspace`/);
  });
});

describe("layout snapshots", () => {
  const g = { gap: 10, border: 2 };

  it("inverts Umbriel's column width formula", () => {
    // Measured: a 0.9 column on a 1600 px output is 1417 px; 0.5 on 1280 px is 621 px.
    expect(extentOf(1417, 1600, g)).toBeCloseTo(0.9, 2);
    expect(extentOf(621, 1280, g)).toBeCloseTo(0.5, 3);
  });

  it("scopes to the given outputs", () => {
    const saved = takeSnapshot(snap, g, ["HDMI-A-1"]);
    expect(saved.scope).toEqual(["HDMI-A-1"]);
    expect(saved.windows.every((w) => w.workspace.output === "HDMI-A-1")).toBe(true);
    expect(saved.workspaces.every((ws) => ws.ref.output === "HDMI-A-1")).toBe(true);
  });

  it("records workspace, layout, visibility and width", () => {
    const saved = takeSnapshot(snap, g);
    expect(saved.workspaces.filter((ws) => ws.active).map((ws) => `${ws.ref.output} ${ws.ref.name}`)).toEqual(["DP-2 Dump", "HDMI-A-1 Dump"]);
    expect(saved.windows.find((w) => w.workspace.name === "Dump")?.extent).toBeCloseTo(0.9, 1);
  });

  describe("resolveRef", () => {
    const ws = (id: string, name: string, named = false) => ({
      id, name, named, index: 0, output: "V", layout: "scrolling", active: false, focused: false, window_count: 0,
    });
    const ref = (windows: string[], id = "V:1") => ({ id, output: "V", name: "?", named: false, windows });
    const none = new Set<string>();

    it("finds named workspaces by name", () => {
      expect(resolveRef({ id: "V:2", output: "V", name: "Mail", named: true, windows: [] }, [ws("V:9", "Mail", true)], [], none)?.id).toBe("V:9");
    });

    it("prefers the recorded workspace while it exists", () => {
      // A and B were arranged together onto V:7, leaving their own V:6 with a newer window.
      const now = [ws("V:6", "1"), ws("V:7", "2"), ws("V:8", "3")];
      const wins = [{ id: "A", workspace: "V:7" }, { id: "B", workspace: "V:7" }, { id: "new", workspace: "V:6" }];
      expect(resolveRef(ref(["A", "B"], "V:6"), now, wins, none)?.id).toBe("V:6");
    });

    it("finds a dynamic workspace by the windows it held, after renumbering", () => {
      // A was alone on the first dynamic workspace; arranging moved it next to B, so that workspace vanished.
      const now = [ws("V:4", "1"), ws("V:5", "2")];
      const wins = [{ id: "A", workspace: "V:4" }, { id: "B", workspace: "V:4" }];
      expect(resolveRef(ref(["A"]), now, wins, none)?.id).toBe("V:5"); // V:4 also holds B, so A goes to the empty one
      const after = [{ id: "A", workspace: "V:5" }, { id: "B", workspace: "V:4" }];
      expect(resolveRef(ref(["B"]), now, after, new Set(["A"]))?.id).toBe("V:4");
    });

    it("keeps windows together that were together", () => {
      const now = [ws("V:4", "1"), ws("V:5", "2"), ws("V:6", "3")];
      const wins = [{ id: "A", workspace: "V:5" }, { id: "B", workspace: "V:4" }, { id: "C", workspace: "V:4" }];
      // A was already put back on V:5, so B (recorded with A) follows it there.
      expect(resolveRef(ref(["A", "B"]), now, wins, new Set(["A"]))?.id).toBe("V:5");
    });
  });
});

describe("apps", () => {
  const zed = parseDesktopEntry(
    "dev.zed.Zed",
    "[Desktop Entry]\nType=Application\nName=Zed\nExec=zeditor %U\nStartupWMClass=dev.zed.Zed\n[Desktop Action NewWorkspace]\nName=Open a new workspace\nExec=zeditor --new\n",
  )!;
  const helium = parseDesktopEntry("helium", "[Desktop Entry]\nType=Application\nName=Helium\nExec=helium-browser %U\n")!;
  const footServer = parseDesktopEntry("foot-server", "[Desktop Entry]\nType=Application\nName=Foot Server\nExec=foot --server\n")!;
  const foot = parseDesktopEntry("foot", "[Desktop Entry]\nType=Application\nName=Foot\nExec=foot\n")!;
  const all = [zed, helium, footServer, foot];

  it("reads the main group only and strips field codes", () => {
    expect(zed).toMatchObject({ name: "Zed", wmClass: "dev.zed.Zed" });
    expect(commandLine(zed)).toBe("zeditor");
  });

  it("skips hidden entries", () => {
    expect(parseDesktopEntry("x", "[Desktop Entry]\nType=Application\nName=X\nExec=x\nNoDisplay=true\n")).toBeNull();
  });

  it("hints at a launched window by WM class, id and program", () => {
    const wrapper = parseDesktopEntry("chromium", "[Desktop Entry]\nType=Application\nName=Chromium\nExec=env GDK_SCALE=1 /usr/bin/helium-browser %U\n")!;
    expect(windowHints(wrapper)).toEqual(["chromium", "helium-browser"]);
    expect(windowHints(zed)).toEqual(["dev.zed.zed", "dev.zed.zed", "zeditor"]);
  });

  it("prefers exact matches and reports ambiguity", () => {
    expect(resolveApp("zed", all).id).toBe("dev.zed.Zed");
    expect(resolveApp("foot", all).id).toBe("foot");
    expect(resolveApp("heli", all).id).toBe("helium");
    expect(() => resolveApp("e", all)).toThrow(/several apps/);
  });

  it("runs an app named by exact desktop id or Name when CMD isn't a program", () => {
    const quoted = parseDesktopEntry("q", "[Desktop Entry]\nType=Application\nName=Q\nExec=sh -c \"q --x\"\n")!;
    const none = () => false;
    expect(desktopCommand(["Helium", "http://x"], all, none)).toEqual(["helium-browser", "http://x"]);
    expect(desktopCommand(["helium", "http://x"], all, (p) => p === "helium")).toEqual(["helium", "http://x"]);
    expect(desktopCommand(["heli"], all, none)).toEqual(["heli"]);
    expect(desktopCommand(["q"], [quoted], none)).toEqual(["q"]);
  });
});

describe("capture scale", () => {
  const out = { kind: "output", name: "DP-2", width: 1600, height: 900, scale: 1.6 } as const;

  it("caps inline shots at 1568 px and keeps full-res native", () => {
    expect(captureDensity(out, false) * 1600).toBeCloseTo(1568);
    expect(captureDensity(out, true)).toBe(1.6);
    expect(captureDensity({ ...out, width: 400, height: 300 }, false)).toBe(1.6);
  });

  it("scales window captures relative to their buffer", () => {
    // Measured: grim -T with -s 0.5 on a 1419 px window at 1.6x gives 1135 px, half the buffer.
    const win = { kind: "window", id: "w", width: 1419, height: 843, scale: 1.6 } as const;
    expect(grimScale(win, captureDensity(win, true))).toBe(1);
    expect(1419 * 1.6 * grimScale(win, captureDensity(win, false))).toBeCloseTo(1568);
  });
});

describe("chordOp", () => {
  it("names the key and its modifiers", () => {
    expect(chordOp("ctrl+shift+t")).toEqual({ op: "chord", mods: ["ctrl", "shift"], key: "t" });
    expect(chordOp("enter")).toEqual({ op: "chord", mods: [], key: "Return" });
    expect(chordOp("alt+f5")).toEqual({ op: "chord", mods: ["alt"], key: "F5" });
    expect(() => chordOp("hyper+a")).toThrow(/Unknown modifier/);
  });

  it("refuses super chords, which are desktop shortcuts", () => {
    expect(() => chordOp("super+q")).toThrow(/desktop shortcut/);
    expect(() => chordOp("Super_L")).toThrow(/desktop shortcut/);
  });
});

describe("keyTarget", () => {
  it("takes a window or an overlay, not both", async () => {
    expect(await keyTarget("abc", undefined)).toEqual({ window: "abc" });
    expect(await keyTarget(undefined, "selection")).toEqual({ overlay: "selection" });
    await expect(keyTarget("abc", "selection")).rejects.toThrow(/not both/);
  });
});

describe("notification history", () => {
  it("returns newest first with freedesktop ids", () => {
    const n = (id: number, ms: number, active: boolean) => ({
      active,
      notification: { id, app_name: "app", summary: `s${id}`, body: "", received_wall_ms: ms, urgency: "normal" },
    });
    const list = parseHistory({ change_serial: 1, entries: [n(1, 1000, false), n(2, 2000, true)] });
    expect(list.map((x) => [x.id, x.active])).toEqual([
      [2, true],
      [1, false],
    ]);
  });
});

describe("PUCK_OUTPUTS", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("allows everything when unset", () => {
    expect(() => assertOutputs("DP-2")).not.toThrow();
    expect(() => assertUnrestricted("x")).not.toThrow();
  });

  it("refuses outputs outside the list and global changes", () => {
    vi.stubEnv("PUCK_OUTPUTS", "PUCK-SBX");
    expect(() => assertOutputs("PUCK-SBX")).not.toThrow();
    expect(() => assertOutputs("PUCK-SBX", "DP-2")).toThrow(/refusing to change DP-2/);
    expect(() => assertUnrestricted("Changing shell settings")).toThrow(/PUCK_OUTPUTS/);
  });
});

describe("pointer geometry", () => {
  const spotify = snap.windows.find((w) => w.app_id === "Spotify")!;

  it("finds the visible window under a point, on the output there", () => {
    expect(windowAt(snap, { x: 2000, y: 400 })?.id).toBe(spotify.id); // the hidden T3 window overlaps it
    expect(windowAt(snap, { x: 100, y: 400 })).toBeNull();
    // A scrolled-away column keeps `visible` but lies outside its output.
    const offscreen = { ...spotify, id: "off", output: "HDMI-A-1", x: 1700 };
    expect(windowAt({ ...snap, windows: [offscreen] }, { x: 2000, y: 400 })).toBeNull();
  });

  it("prefers floating windows over the tiled ones beneath", () => {
    const dialog = { ...spotify, id: "dialog", floating: true, x: 1900, y: 300, w: 300, h: 200 };
    expect(windowAt({ ...snap, windows: [spotify, dialog] }, { x: 2000, y: 400 })?.id).toBe("dialog");
  });

  it("maps points onto the bounding box of all outputs", () => {
    expect(layoutBounds(snap.outputs)).toEqual({ x: 0, y: 0, width: 3200, height: 900 });
    expect(moveOp(snap.outputs, { x: 2000.4, y: 450 })).toEqual({ op: "move", x: 2000, y: 450, width: 3200, height: 900 });
    expect(moveOp(snap.outputs, { x: 1599.6, y: 0 })).toMatchObject({ x: 1599 }); // stays on HDMI-A-1
    expect(() => moveOp(snap.outputs, { x: 4000, y: 10 })).toThrow(/no output/);
  });

  it("drags from press to release through intermediate motion", () => {
    const ops = dragOps(snap.outputs, { x: 100, y: 100 }, { x: 300, y: 500 }, "left", 4);
    expect(ops[0]).toEqual({ op: "button", button: "left", state: "press" });
    expect(ops.at(-1)).toEqual({ op: "button", button: "left", state: "release" });
    const moves = ops.filter((o) => o.op === "move");
    expect(moves.map((m) => [m.x, m.y])).toEqual([
      [150, 200],
      [200, 300],
      [250, 400],
      [300, 500],
    ]);
  });

  it("holds each click between press and release", () => {
    const press = { op: "button", button: "left", state: "press" };
    const release = { op: "button", button: "left", state: "release" };
    const hold = { op: "sleep", ms: 50 };
    expect(clickOps("left", 2)).toEqual([press, hold, release, { op: "sleep", ms: 60 }, press, hold, release]);
  });
});

describe("inspect", () => {
  it("parses regions and points", () => {
    expect(parseRegion("10,-20,300x40")).toEqual({ x: 10, y: -20, width: 300, height: 40 });
    expect(parsePoint(" 1600.5,0 ")).toEqual({ x: 1600.5, y: 0 });
    expect(() => parseRegion("10,20,0x40")).toThrow(/empty/);
    expect(() => parseRegion("10,20 300x40")).toThrow(/X,Y,WxH/);
  });

  it("reads process start time from /proc, past a command name with spaces and parens", () => {
    // /proc/<pid>/stat: pid, (comm), then state (field 3) … starttime (field 22) in ticks.
    const fields = Array.from({ length: 50 }, (_, i) => (i === 0 ? "S" : i === 19 ? "12345" : "0"));
    const started = processStartedAt(`4242 (Web Content (x)) ${fields.join(" ")}`, 1_700_000_000);
    expect(started.toISOString()).toBe(new Date((1_700_000_000 + 123.45) * 1000).toISOString());
  });

  it("uses accessibility text when it covers the target, OCR otherwise", () => {
    expect(chooseTextSource("auto", "Pricing", true)).toBe("accessibility");
    expect(chooseTextSource("auto", "  ", true)).toBe("ocr");
    expect(chooseTextSource("auto", "Pricing", false)).toBe("ocr"); // region spills past the window
    expect(chooseTextSource("auto", null, true)).toBe("ocr");
    expect(chooseTextSource("ocr", "Pricing", true)).toBe("ocr");
    expect(chooseTextSource("none", "Pricing", true)).toBe("none");
  });
});

describe("onScreen", () => {
  const spotify = snap.windows.find((w) => w.app_id === "Spotify")!; // DP-2:6, shown on DP-2 (x 1600–3200)
  const t3 = snap.windows.find((w) => w.app_id === "com.t3tools.T3Code")!; // DP-2:8, not shown

  it("clips a shown window to its output", () => {
    expect(onScreen(spotify, snap.outputs)).toEqual({ x: 1692, y: spotify.y, width: 1417, height: spotify.h });
    expect(onScreen({ ...spotify, x: 3123 }, snap.outputs)).toMatchObject({ x: 3123, width: 77 }); // a column's edge
  });

  it("is null for hidden windows, scrolled-away columns and minimized windows", () => {
    expect(onScreen(t3, snap.outputs)).toBeNull();
    expect(onScreen({ ...spotify, x: -1340 }, snap.outputs)).toBeNull();
    expect(onScreen({ ...spotify, x: 3292 }, snap.outputs)).toBeNull(); // past DP-2's right edge
    expect(onScreen({ ...spotify, minimized: true }, snap.outputs)).toBeNull();
  });

  it("counts a point from a window's corner, and refuses one that isn't showing there", () => {
    expect(windowPoints(snap, spotify.id, [{ x: 10, y: 20 }])).toEqual([{ x: spotify.x + 10, y: spotify.y + 20 }]);
    expect(() => windowPoints(snap, spotify.id, [{ x: spotify.w, y: 0 }])).toThrow(/outside window/);
    expect(() => windowPoints(snap, t3.id, [{ x: 10, y: 20 }])).toThrow(NotShowing); // a private desktop focuses it instead
  });

  it("refuses input on a neighbour peeking in at the edge", () => {
    // A private desktop's scrolling layout, as when a click at 18,45 closed Obsidian.
    const outputs = [{ ...snap.outputs[0]!, name: "HEADLESS-1", position: { x: 0, y: 0 }, logical_size: { width: 1280, height: 720 } }];
    const helium = { ...spotify, id: "helium", output: "HEADLESS-1", x: 43, y: 10, w: 1229, h: 701 };
    const obsidian = { ...helium, id: "obsidian", x: -1203, w: 1234 };
    const desk = { windows: [helium, obsidian], outputs, focused: helium };
    expect(edgeRefusal(desk, { x: 18, y: 45 })).toMatch(/31×701 strip of .* window obsidian/);
    expect(edgeRefusal(desk, { x: 600, y: 300 })).toBeNull();
    // A neighbour beside a narrow column shows plenty; so does a focused column wider than the output.
    expect(edgeRefusal({ ...desk, windows: [helium, { ...obsidian, x: -676 }] }, { x: 18, y: 45 })).toBeNull();
    expect(edgeRefusal({ ...desk, windows: [{ ...helium, x: 10, w: 3168 }] }, { x: 640, y: 400 })).toBeNull();
  });

  it("is in the desktop view with whether the workspace is shown", () => {
    const view = describeDesktop(snap, new Set());
    expect(view.windows.find((w) => w.id === t3.id)).toMatchObject({ output: "DP-2", workspace_active: false, on_screen: null });
    expect(view.windows.find((w) => w.id === spotify.id)).toMatchObject({ workspace_active: true, on_screen: { x: 1692 } });
  });
});

describe("input into overlays", () => {
  // slurp open on every output (keyboard on DP-2's surface), captured live with the shell's bars.
  const selection = fixture("layers-selection") as Layer[];
  const panels = fixture("layers") as Layer[];
  const onSbx = { x: 3500, y: 300 };

  it("refuses while a shell surface has the keyboard, unless it's the named overlay", () => {
    expect(inputRefusal(selection, undefined, [onSbx])).toMatch(/selection.*nothing was sent/);
    expect(inputRefusal(selection, "selection", [onSbx, { x: 100, y: 800 }])).toBeNull();
    expect(inputRefusal(selection, "launcher", [onSbx])).toMatch(/selection has the keyboard, not launcher/);
  });

  it("refuses an overlay that isn't open, or points off it", () => {
    expect(inputRefusal(panels, undefined, [onSbx])).toBeNull();
    expect(inputRefusal(panels, "selection", [onSbx])).toMatch(/no selection overlay is waiting/);
    const unfocused = selection.map((l) => ({ ...l, focused: false }));
    expect(inputRefusal(unfocused, "selection", [onSbx])).toMatch(/No shell surface has the keyboard/);
    expect(inputRefusal(selection, "selection", [{ x: 5000, y: 300 }])).toMatch(/5000,300 isn't on the selection overlay/);
  });

  it("sends keys only to the overlay holding the keyboard, on an allowed output", () => {
    expect(overlayKeysRefusal(selection, "selection", null)).toBeNull();
    expect(overlayKeysRefusal(selection, "selection", ["PUCK-SBX"])).toBeNull(); // same client, keyboard on DP-2
    expect(overlayKeysRefusal(selection, "selection", ["NOWHERE"])).toMatch(/isn't on NOWHERE/);
    expect(overlayKeysRefusal(selection, "launcher", null)).toMatch(/not launcher/);
    expect(overlayKeysRefusal(panels, "selection", null)).toMatch(/No shell surface has the keyboard/);
  });
});

describe("OCR preparation", () => {
  // Rows captured from foot (Iosevka, dark theme, 1.6 scale) and a bordered table in Helium.
  const fixture = (name: string) => parsePnm(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
  const image = (name: string) => toInk(fixture(`${name}.pgm`)).ink;
  /** Pixels darker than mid-gray within the rectangle. */
  const inkIn = (img: Gray, x0: number, y0: number, x1: number, y1: number) => {
    let n = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (img.data[y * img.width + x]! < 128) n++;
    return n;
  };

  it("parses grim's PPM as RGB", () => {
    const ppm = Buffer.concat([Buffer.from("P6\n2 1\n255\n"), Buffer.from([255, 255, 255, 0, 0, 255])]);
    expect(parsePnm(ppm)).toEqual({ width: 2, height: 1, channels: 3, data: new Uint8Array([255, 255, 255, 0, 0, 255]) });
  });

  it("inks any colour that differs from the background, on dark or light", () => {
    // foot's background, then its red and white; then black on white.
    const dark = [20, 42, 51, 20, 42, 51, 20, 42, 51, 216, 71, 60, 232, 237, 230];
    const ppm = (px: number[]) => Buffer.concat([Buffer.from(`P6\n${px.length / 3} 1\n255\n`), Buffer.from(px)]);
    expect([...toInk(parsePnm(ppm(dark))).ink.data]).toEqual([255, 255, 255, 0, 0]);
    expect([...toInk(parsePnm(ppm([255, 255, 255, 255, 255, 255, 0, 0, 0]))).ink.data]).toEqual([255, 255, 0]);
  });

  it("inks gcc's red as much as its white", () => {
    // `src/widget.c:4:17: error: implicit` over `4 | int count = frobnicate_widget(42);`, fullscreen,
    // where luma dropped the red words.
    const { ink } = toInk(fixture("ocr-colour.ppm"));
    const white = inkIn(ink, 355, 0, 460, 31); // implicit
    expect(inkIn(ink, 250, 0, 345, 31)).toBeGreaterThan(white * 0.6); // error:
    expect(inkIn(ink, 310, 32, 560, 63)).toBeGreaterThan(white * 2); // frobnicate_widget(42)
  });

  /** Ink in each box is text-like: there, and not a slab. */
  const textLike = (img: Gray, ...boxes: [number, number, number, number][]) =>
    boxes.map(([x0, y0, x1, y1]) => {
      const share = inkIn(img, x0, y0, x1, y1) / ((x1 - x0 + 1) * (y1 - y0 + 1));
      return share > 0.08 && share < 0.4;
    });

  it("reads text inside coloured blocks rather than inking the block", () => {
    // A status bar (NORMAL, main.rs, Ln 142…), a selection, WARNING and PENDING badges.
    const { ink, blocks } = toInk(fixture("ocr-blocks.ppm"));
    expect(blocks).toBe(6);
    expect(textLike(ink, [6, 125, 114, 150])).toEqual([true]); // PENDING
  });

  it("reads text beside and inside a selection that fills most of a region", () => {
    // A selection wrapping over three rows from mid-row to mid-row: the selection is the paper here.
    const { ink } = toInk(fixture("ocr-selection.ppm"));
    const boxes: [number, number, number, number][] = [
      [70, 2, 515, 30], // before it: let frames = self.by_window.get(id)?;
      [525, 2, 760, 30], // in it: let newest = frames
      [505, 66, 700, 94], // after it: newest.clone()
    ];
    expect(textLike(ink, ...boxes)).toEqual([true, true, true]);
  });

  it("keeps a block from spreading to a nearby edge", () => {
    // A 24 px bar 5 px below the top, with a glyph in it, and a row of glyphs further down.
    const width = 128;
    const data = new Uint8Array(width * 100).fill(20);
    data.fill(200, 5 * width, 29 * width);
    for (let y = 11; y < 23; y++) data.fill(20, y * width + 24, y * width + 27);
    for (let y = 45; y < 59; y++) for (const x of [10, 20, 30, 40, 50]) data.fill(255, y * width + x, y * width + x + 3);
    const { ink, blocks } = toInk({ width, height: 100, channels: 1, data });
    expect(blocks).toBe(1);
    expect([ink.data[64], ink.data[4 * width + 64]]).toEqual([255, 255]); // the rows above it stay paper
  });

  it("plains slashed zeros and nothing that looks like one", () => {
    expect(cleanForOcr(image("ocr-zeros"))).toMatchObject({ zeros: 2 }); // error[E0308]
    // BUILD 88B8 OK: 0x0B80 0xBEEF 0x8008 vitest@5.1.1 @types/node: seven zeros, and 8, B, @ kept
    expect(cleanForOcr(image("ocr-lookalikes"))).toEqual({ grid: false, rules: 0, zeros: 7 });
  });

  it("paints out a table's grid", () => {
    const img = image("ocr-table");
    expect(cleanForOcr(img)).toMatchObject({ grid: true, rules: 1 });
    expect(cleanForOcr(img)).toMatchObject({ grid: false, rules: 0 }); // nothing left to find
  });

  it("reads O as zero only where a digit belongs", () => {
    expect(digitZeros("error[EO308] at 0xOB80, OxBEEF; 1O24 bytes")).toBe("error[E0308] at 0x0B80, 0xBEEF; 1024 bytes");
    expect(digitZeros("CO2 OK Ox O2 NOVEMBER ISO8601")).toBe("CO2 OK Ox O2 NOVEMBER ISO8601");
  });
});

describe("accessibility coordinates", () => {
  // helpers/a11y.py's mapping, with extents Helium reported for a table cell on a 1.6-scale output.
  const py = (expr: string) =>
    JSON.parse(execFileSync("python3", ["-c", `import json, sys; sys.path.insert(0, ${JSON.stringify(helperPath(""))}); import a11y; print(json.dumps(${expr}))`], { encoding: "utf8" }));
  const win = '{"x": 3292, "y": 46, "width": 1418, "height": 843}';

  it("maps Chromium's physical page pixels to logical ones", () => {
    expect(py(`a11y.document_scale(2269, 1418, 1.6)`)).toBe(0.625);
    expect(py(`a11y.to_global((308, 405, 210, 78), ${win}, (0, 0), (0.625, 0.625))`)).toEqual([3484.5, 299.125, 131.25, 48.75]);
  });

  it("keeps a document that reports logical pixels (Firefox) as is", () => {
    expect(py(`a11y.document_scale(1418, 1418, 1.6)`)).toBe(1);
    expect(py(`a11y.document_scale(1380, 1418, 1.6)`)).toBe(1);
  });
});

describe("which desktop", () => {
  /** A fresh exec.ts whose `ward` is a script with this body, beside other fake commands. */
  async function withWard(body: string, others: Record<string, string> = {}) {
    const bin = mkdtempSync(join(tmpdir(), "puck-ward-"));
    for (const [name, script] of Object.entries({ ward: body, ...others })) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-live");
    vi.stubEnv("T3CODE_THREAD_ID", "");
    vi.stubEnv("WARD_ID", "");
    // Puck's notes of threads that had a private desktop live in the account's home folder.
    const home = mkdtempSync(join(tmpdir(), "puck-home-"));
    vi.doMock("node:os", async (real: () => Promise<typeof import("node:os")>) => {
      const os = await real();
      return { ...os, userInfo: () => ({ ...os.userInfo(), homedir: home }) };
    });
    vi.resetModules();
    return import("../src/exec.ts");
  }
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("node:os");
  });

  const ward = "printf 'XDG_RUNTIME_DIR=/run/w/desktop\\nWAYLAND_DISPLAY=wayland-0\\nDBUS_SESSION_BUS_ADDRESS=unix:path=/run/w/desktop/bus,guid=1\\nDISPLAY=\\n'";

  it("follows the private desktop only when told to, and takes its whole environment", async () => {
    vi.stubEnv("AT_SPI_BUS_ADDRESS", "unix:path=/run/live/at-spi");
    const exec = await withWard(ward);
    expect(await exec.onDesktop(exec.desktop)).toBe("live");
    expect((await exec.onDesktop(exec.desktopEnv)).WAYLAND_DISPLAY).toBe("wayland-live");
    exec.followPrivateDesktop(true);
    expect(await exec.onDesktop(exec.desktop)).toBe("private");
    expect(await exec.onDesktop(exec.desktopEnv)).toMatchObject({
      XDG_RUNTIME_DIR: "/run/w/desktop",
      WAYLAND_DISPLAY: "wayland-0",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/w/desktop/bus,guid=1",
      DISPLAY: "",
    });
    expect(await exec.onDesktop(exec.desktopEnv)).not.toHaveProperty("AT_SPI_BUS_ADDRESS");
  });

  it("keeps a call on the desktop it started on when another call switches", async () => {
    const exec = await withWard(ward);
    exec.followPrivateDesktop(true);
    let switched = () => {};
    const waiting = new Promise<void>((resolve) => (switched = resolve));
    const call = exec.onDesktop(async () => {
      await waiting;
      return [exec.desktop(), exec.desktopEnv().WAYLAND_DISPLAY];
    });
    exec.followPrivateDesktop(false);
    expect(await exec.onDesktop(exec.desktop)).toBe("live");
    switched();
    expect(await call).toEqual(["private", "wayland-0"]);
  });

  it("is the live session where Ward says there is no private desktop", async () => {
    const exec = await withWard("exit 3");
    exec.followPrivateDesktop(true);
    expect(await exec.onDesktop(exec.desktop)).toBe("live");
    expect((await exec.onDesktop(exec.desktopEnv)).WAYLAND_DISPLAY).toBe("wayland-live");
  });

  it("never puts a thread that had a private desktop back on the live session", async () => {
    vi.stubEnv("PUCK_TEST_GONE", "");
    const exec = await withWard(`[ -n "$PUCK_TEST_GONE" ] && { echo 'ward: this thread has no desktop yet' >&2; exit 3; }; ${ward}`);
    vi.stubEnv("T3CODE_THREAD_ID", "thread-a");
    exec.followPrivateDesktop(true);
    expect(await exec.onDesktop(exec.desktop)).toBe("private");
    vi.stubEnv("PUCK_TEST_GONE", "1"); // Ward forgot the thread
    await expect(exec.onDesktop(exec.desktop)).rejects.toThrow(/had a private desktop.*won't fall back/);
    // Another thread that never had one is still on the live session, and the user's choice still holds.
    vi.stubEnv("T3CODE_THREAD_ID", "thread-b");
    expect(await exec.onDesktop(exec.desktop)).toBe("live");
    vi.stubEnv("T3CODE_THREAD_ID", "thread-a");
    exec.followPrivateDesktop(false);
    expect(await exec.onDesktop(exec.desktop)).toBe("live");
  });

  it("refuses a private desktop whose environment leads to the live session", async () => {
    const exec = await withWard(ward);
    const session = mkdtempSync(join(tmpdir(), "puck-session-"));
    const other = mkdtempSync(join(tmpdir(), "puck-other-"));
    const server = createServer().listen(join(session, "wayland-1"));
    await once(server, "listening");
    try {
      const vars = { XDG_RUNTIME_DIR: other, WAYLAND_DISPLAY: "wayland-0", DBUS_SESSION_BUS_ADDRESS: `unix:path=${other}/bus` };
      expect(exec.namesLiveSession(vars, session)).toBe(false);
      expect(exec.namesLiveSession({ ...vars, XDG_RUNTIME_DIR: session }, session)).toBe(true);
      symlinkSync(join(session, "wayland-1"), join(other, "wayland-0"));
      expect(exec.namesLiveSession(vars, session)).toBe(true);
      rmSync(join(other, "wayland-0"));
      linkSync(join(session, "wayland-1"), join(other, "bus")); // a hard link reaches the same server
      expect(exec.namesLiveSession(vars, session)).toBe(true);
    } finally {
      server.close();
    }
  });

  it("reports a private desktop that didn't start instead of falling back to the live session", async () => {
    const exec = await withWard("echo 'ward: its desktop failed to start' >&2; exit 1");
    exec.followPrivateDesktop(true);
    await expect(exec.onDesktop(exec.desktop)).rejects.toThrow(/didn't start: ward: its desktop failed to start/);
  });

  it("opens nothing where Ward has no private desktop to give, and says why", async () => {
    const exec = await withWard("echo 'ward: no T3 thread is calling' >&2; exit 3");
    expect(await exec.startPrivateDesktop()).toBe("no T3 thread is calling");
    const { open } = await import("../src/open.ts");
    await expect(open(["foot"], 1000)).rejects.toThrow(/No private desktop here \(no T3 thread is calling\)/);
  });

  it("refuses input on the live session without PUCK_INVASIVE, never on a private desktop", async () => {
    vi.stubEnv("PUCK_INVASIVE", "");
    const exec = await withWard(ward, { umbriel: `[ "$1" = focused-window ] && { echo 'no focused window' >&2; exit 1; }; echo '[]'` });
    const { registerInvasive } = await import("../src/tools/invasive.ts");
    const tools = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    registerInvasive({ registerTool: (name: string, _config: unknown, handler: never) => tools.set(name, handler) } as never, { owned: new Set() });
    const click = () => tools.get("click")!({ x: 1, y: 1, window_id: "none", button: "left", count: 1 });
    await expect(exec.onDesktop(click)).rejects.toThrow(/Refused on the user's live session/);
    exec.followPrivateDesktop(true);
    // Past the refusal: it goes on to look for the window, on the private desktop, which has none.
    await expect(exec.onDesktop(click)).rejects.toThrow(/No window with id none/);
  });

  it("refuses a layout snapshot taken on another desktop", async () => {
    const exec = await withWard(ward);
    const { restoreLayout } = await import("../src/layout.ts");
    const saved = { id: "abc", createdAt: "", scope: null, focused: null, workspaces: [], windows: [] };
    exec.followPrivateDesktop(true);
    const refused = /taken on another desktop/;
    await expect(exec.onDesktop(() => restoreLayout({ ...saved, desktop: "/run/other/desktop" }))).rejects.toThrow(refused);
    // One from before snapshots recorded their desktop was taken on the live session.
    await expect(exec.onDesktop(() => restoreLayout(saved))).rejects.toThrow(refused);
  });

  it("ignores PUCK_OUTPUTS on a private desktop, whose output isn't one of the user's", async () => {
    const exec = await withWard(ward);
    vi.stubEnv("PUCK_OUTPUTS", "DP-2");
    const { allowedOutputs } = await import("../src/scope.ts");
    expect(await exec.onDesktop(allowedOutputs)).toEqual(["DP-2"]);
    exec.followPrivateDesktop(true);
    expect(await exec.onDesktop(allowedOutputs)).toBeNull();
  });
});
