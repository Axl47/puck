#!/usr/bin/env python3
"""Minimal Wayland client for Puck's input: no dependencies beyond the stdlib (and libxkbcommon).

  wl.py position              where the pointer is: {"output": name, "x": local, "y": local}
  wl.py act '<json ops>'      pointer input through wlr virtual-pointer
  wl.py keys '<json ops>'     keyboard input through a virtual keyboard

`position` maps a transparent overlay on every output for a moment and reads
the wl_pointer.enter the compositor sends to the one under the cursor (it needs
a buffer, so a shared-memory fd, which Node can't pass over a socket).

`act` ops, run in order on one virtual pointer:
  {"op": "move", "x": x, "y": y, "width": w, "height": h}   integers, relative to the
      bounding box of all outputs (w x h), which is how Umbriel maps absolute motion
  {"op": "button", "button": "left"|"right"|"middle", "state": "press"|"release"}
  {"op": "scroll", "dx": steps, "dy": steps}
  {"op": "sleep", "ms": n}

`keys` ops, run in order on one virtual keyboard:
  {"op": "type", "text": "..."}                       each character as the key that types it
  {"op": "chord", "mods": ["ctrl", ...], "key": k}    k: one character or an XKB keysym name

The keyboard has a US layout, so a character goes out on its real key, with
shift when it needs it, as a physical keyboard would send it. Apps that read
the key's code rather than its symbol (Chromium's URL bar treats punctuation
that way) then see the key they expect. Characters the layout lacks go on
spare keys (F13-F24), rebinding them as needed.
"""
import ctypes
import json
import mmap
import os
import select
import socket
import struct
import sys
import time

BUTTONS = {"left": 0x110, "right": 0x111, "middle": 0x112}
AXIS_STEP = 15.0  # wl_pointer axis units per wheel detent, as libinput reports


class Wayland:
    def __init__(self):
        path = os.path.join(os.environ["XDG_RUNTIME_DIR"], os.environ.get("WAYLAND_DISPLAY", "wayland-0"))
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self.next_id = 2
        self.handlers = {}  # object id -> fn(opcode, payload)
        self.buf = b""
        self.globals = {}  # interface -> [(name, version)]
        self.registry = self.new(self.on_registry)
        self.send(1, 1, ("n", self.registry))  # wl_display.get_registry
        self.handlers[1] = self.on_display
        self.roundtrip()

    def new(self, handler=None):
        oid = self.next_id
        self.next_id += 1
        if handler:
            self.handlers[oid] = handler
        return oid

    def send(self, oid, opcode, *args, fd=None):
        body = b""
        for kind, value in args:
            if kind in ("u", "n", "o"):
                body += struct.pack("<I", value)
            elif kind == "i":
                body += struct.pack("<i", value)
            elif kind == "f":
                body += struct.pack("<i", int(round(value * 256)))
            elif kind == "s":
                raw = value.encode() + b"\0"
                body += struct.pack("<I", len(raw)) + raw + b"\0" * (-len(raw) % 4)
        msg = struct.pack("<II", oid, ((8 + len(body)) << 16) | opcode) + body
        if fd is None:
            self.sock.sendall(msg)
        else:
            self.sock.sendmsg([msg], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", fd))])

    def bind(self, interface, version, handler=None):
        found = self.globals.get(interface)
        if not found:
            raise SystemExit(f"compositor lacks {interface}")
        name, have = found[0]
        oid = self.new(handler)
        v = min(version, have)
        self.send(self.registry, 0, ("u", name), ("s", interface), ("u", v), ("n", oid))
        return oid, v

    def dispatch(self, timeout):
        """Reads and handles events for up to `timeout` seconds; False on timeout."""
        r, _, _ = select.select([self.sock], [], [], timeout)
        if not r:
            return False
        data = self.sock.recv(65536)
        if not data:
            raise SystemExit("compositor closed the connection")
        self.buf += data
        while len(self.buf) >= 8:
            oid, word = struct.unpack_from("<II", self.buf)
            size = word >> 16
            if len(self.buf) < size:
                break
            payload, self.buf = self.buf[8:size], self.buf[size:]
            handler = self.handlers.get(oid)
            if handler:
                handler(word & 0xFFFF, payload)
        return True

    def roundtrip(self):
        done = []
        cb = self.new(lambda op, p: done.append(True))
        self.send(1, 0, ("n", cb))  # wl_display.sync
        while not done:
            self.dispatch(5)

    def on_display(self, opcode, payload):
        if opcode == 0:  # error
            oid, code = struct.unpack_from("<II", payload)
            raise SystemExit(f"wayland error on object {oid} (code {code}): {string_at(payload, 8)}")

    def on_registry(self, opcode, payload):
        if opcode == 0:  # global
            name = struct.unpack_from("<I", payload)[0]
            interface = string_at(payload, 4)
            version = struct.unpack_from("<I", payload, 8 + padded(payload, 4))[0]
            self.globals.setdefault(interface, []).append((name, version))

    def outputs(self):
        """Binds every wl_output and returns {name: oid}."""
        named = {}
        for gname, version in self.globals.get("wl_output", []):
            oid = self.new()
            self.handlers[oid] = lambda op, p, oid=oid: named.__setitem__(string_at(p, 0), oid) if op == 4 else None
            self.send(self.registry, 0, ("u", gname), ("s", "wl_output"), ("u", min(version, 4)), ("n", oid))
        self.roundtrip()
        return named


def padded(payload, at):
    """Bytes a string argument at `at` occupies, length word included minus the word itself."""
    n = struct.unpack_from("<I", payload, at)[0]
    return n + (-n % 4)


def string_at(payload, at):
    n = struct.unpack_from("<I", payload, at)[0]
    return payload[at + 4 : at + 4 + n - 1].decode(errors="replace")


def position(wl):
    outputs = wl.outputs()
    compositor, _ = wl.bind("wl_compositor", 4)
    shm, _ = wl.bind("wl_shm", 1)
    layer_shell, _ = wl.bind("zwlr_layer_shell_v1", 1)
    viewporter, _ = wl.bind("wp_viewporter", 1)
    seat, _ = wl.bind("wl_seat", 5)

    # One transparent pixel, stretched over each output by a viewport.
    fd = os.memfd_create("puck-probe")
    os.ftruncate(fd, 4)
    pool = wl.new()
    wl.send(shm, 0, ("n", pool), ("i", 4), fd=fd)  # create_pool
    os.close(fd)

    found = {}
    surfaces = {}
    pointer = wl.new()

    def on_pointer(op, p):
        if op == 0:  # enter(serial, surface, x, y)
            _, surface, x, y = struct.unpack_from("<IIii", p)
            if surface in surfaces:
                found.update(output=surfaces[surface], x=x / 256, y=y / 256)

    wl.handlers[pointer] = on_pointer
    wl.send(seat, 0, ("n", pointer))  # get_pointer

    for name, output in outputs.items():
        surface = wl.new()
        wl.send(compositor, 0, ("n", surface))
        surfaces[surface] = name

        buffer = wl.new()
        wl.send(pool, 0, ("n", buffer), ("i", 0), ("i", 1), ("i", 1), ("i", 4), ("u", 0))  # argb8888
        viewport = wl.new()
        wl.send(viewporter, 1, ("n", viewport), ("o", surface))
        layer = wl.new()  # the server wants new ids in the order they're sent

        def on_layer(op, p, surface=surface, layer=layer, buffer=buffer, viewport=viewport):
            if op == 0:  # configure(serial, width, height); may come more than once
                serial, w, h = struct.unpack_from("<III", p)
                wl.send(layer, 6, ("u", serial))  # ack_configure
                wl.send(viewport, 2, ("i", w), ("i", h))  # set_destination
                wl.send(surface, 1, ("o", buffer), ("i", 0), ("i", 0))  # attach
                wl.send(surface, 6)  # commit

        wl.handlers[layer] = on_layer
        # overlay layer, all four edges anchored, size 0x0 = the whole output
        wl.send(layer_shell, 0, ("n", layer), ("o", surface), ("o", output), ("u", 3), ("s", "puck-pointer-probe"))
        wl.send(layer, 1, ("u", 15))  # set_anchor
        wl.send(layer, 2, ("i", -1))  # exclusive zone: ignore panels
        wl.send(surface, 6)

    deadline = time.monotonic() + 0.5
    while not found and time.monotonic() < deadline:
        wl.dispatch(deadline - time.monotonic())
    if not found:
        raise SystemExit("the compositor didn't report the pointer over any output")
    return found


def act(wl, ops):
    seat, _ = wl.bind("wl_seat", 1)
    manager, _ = wl.bind("zwlr_virtual_pointer_manager_v1", 1)
    vp = wl.new()
    wl.send(manager, 0, ("o", seat), ("n", vp))  # create_virtual_pointer
    now = lambda: int(time.monotonic() * 1000) & 0xFFFFFFFF
    for op in ops:
        kind = op["op"]
        if kind == "sleep":
            time.sleep(op["ms"] / 1000)
            continue
        if kind == "move":
            # Umbriel maps absolute motion over the bounding box of all outputs, whatever output the pointer is bound to.
            wl.send(vp, 1, ("u", now()), ("u", op["x"]), ("u", op["y"]), ("u", op["width"]), ("u", op["height"]))
        elif kind == "button":
            wl.send(vp, 2, ("u", now()), ("u", BUTTONS[op["button"]]), ("u", 1 if op["state"] == "press" else 0))
        elif kind == "scroll":
            # One detent per frame, as a real wheel sends them; apps drop or cap one large step.
            for axis, steps in ((0, op.get("dy", 0)), (1, op.get("dx", 0))):
                for _ in range(abs(steps)):
                    sign = 1 if steps > 0 else -1
                    wl.send(vp, 5, ("u", 0))  # axis_source: wheel
                    wl.send(vp, 7, ("u", now()), ("u", axis), ("f", sign * AXIS_STEP), ("i", sign))
                    wl.send(vp, 4)
                    wl.roundtrip()
                    time.sleep(0.02)
            continue
        wl.send(vp, 4)  # frame
        wl.roundtrip()
    wl.send(vp, 8)  # destroy
    wl.roundtrip()

# Evdev codes of the US layout: each row's keys, unshifted then shifted.
US_ROWS = (
    (2, "1234567890-=", "!@#$%^&*()_+"),
    (16, "qwertyuiop[]", "QWERTYUIOP{}"),
    (30, "asdfghjkl;'`", 'ASDFGHJKL:"~'),
    (43, "\\zxcvbnm,./", "|ZXCVBNM<>?"),
)
US_KEYS = {" ": (57, False)}  # char -> (evdev code, needs shift)
for start, plain, shifted in US_ROWS:
    for i, (lo, hi) in enumerate(zip(plain, shifted)):
        US_KEYS[lo] = (start + i, False)
        US_KEYS[hi] = (start + i, True)

# Keys that type no character, by keysym name.
NAMED_KEYS = {
    "Escape": 1, "BackSpace": 14, "Tab": 15, "Return": 28, "Print": 99, "Home": 102, "Up": 103,
    "Prior": 104, "Left": 105, "Right": 106, "End": 107, "Down": 108, "Next": 109, "Insert": 110,
    "Delete": 111, "Menu": 127, "F11": 87, "F12": 88,
    **{f"F{n}": 58 + n for n in range(1, 11)},
}
TEXT_KEYS = {"\n": "Return", "\t": "Tab"}

# Modifier name -> (evdev code, keysym, real modifier, mask bit).
MODIFIERS = {
    "shift": (42, "Shift_L", "Shift", 0x01),
    "ctrl": (29, "Control_L", "Control", 0x04),
    "alt": (56, "Alt_L", "Mod1", 0x08),
    "altgr": (100, "ISO_Level3_Shift", "Mod5", 0x80),
}

# Spare keys: F13-F24, which a US keyboard lacks. Chromium drops keys on codes
# it has no name for (unassigned ones like 84), and X11 clients can't take
# codes above 247.
SPARE_CODES = tuple(range(183, 195))

xkb = ctypes.CDLL("libxkbcommon.so.0")
xkb.xkb_keysym_from_name.restype = ctypes.c_uint32
xkb.xkb_keysym_from_name.argtypes = (ctypes.c_char_p, ctypes.c_int)
xkb.xkb_keysym_to_utf32.restype = ctypes.c_uint32
xkb.xkb_keysym_to_utf32.argtypes = (ctypes.c_uint32,)
xkb.xkb_utf32_to_keysym.restype = ctypes.c_uint32
xkb.xkb_utf32_to_keysym.argtypes = (ctypes.c_uint32,)


class Keyboard:
    """A virtual keyboard with a US layout, plus spare keys bound to whatever else must be typed."""

    def __init__(self, wl):
        self.wl = wl
        seat, _ = wl.bind("wl_seat", 1)
        manager, _ = wl.bind("zwp_virtual_keyboard_manager_v1", 1)
        self.kb = wl.new()
        wl.send(manager, 0, ("o", seat), ("n", self.kb))  # create_virtual_keyboard
        self.named = {keysym_named(name): code for name, code in NAMED_KEYS.items()}  # Page_Up is Prior
        self.spares = []  # keysyms bound to SPARE_CODES, in order
        self.upload()

    def upload(self):
        codes = sorted({c for c, _ in US_KEYS.values()} | set(NAMED_KEYS.values()) | {m[0] for m in MODIFIERS.values()} | set(SPARE_CODES))
        symbols = {}
        for start, plain, shifted in US_ROWS:
            for i, (lo, hi) in enumerate(zip(plain, shifted)):
                symbols[start + i] = [ord(lo), ord(hi)]
        symbols[57] = [ord(" ")]
        for name, code in NAMED_KEYS.items():
            symbols[code] = [keysym_named(name)]
        for code, sym in zip(SPARE_CODES, self.spares):
            symbols[code] = [sym]
        for code, sym, _, _ in MODIFIERS.values():
            symbols[code] = [keysym_named(sym)]
        lines = [
            "xkb_keymap {",
            'xkb_keycodes "puck" {',
            "minimum = 8;",
            "maximum = 255;",
            *(f"<K{c}> = {c + 8};" for c in codes),
            "};",
            'xkb_types "puck" { include "complete" };',
            'xkb_compatibility "puck" { include "complete" };',
            'xkb_symbols "puck" {',
            *(f"key <K{c}> {{ [ {', '.join(hex(s) for s in syms)} ] }};" for c, syms in symbols.items()),
            *(f"modifier_map {mod} {{ <K{code}> }};" for code, _, mod, _ in MODIFIERS.values()),
            "};",
            "};",
        ]
        data = ("\n".join(lines) + "\n").encode() + b"\0"
        fd = os.memfd_create("puck-keymap")
        os.write(fd, data)
        self.wl.send(self.kb, 0, ("u", 1), ("u", len(data)), fd=fd)  # keymap(xkb_v1, fd, size)
        os.close(fd)
        self.wl.roundtrip()

    def code_for(self, sym):
        """The spare key bound to `sym`, rebinding the spares when it isn't one yet."""
        if sym not in self.spares:
            if len(self.spares) == len(SPARE_CODES):
                self.spares = []
            self.spares.append(sym)
            self.upload()
        return SPARE_CODES[self.spares.index(sym)]

    def resolve(self, key):
        """(evdev code, needs shift) for a character or keysym name."""
        sym = keysym_named(key) if len(key) > 1 else xkb.xkb_utf32_to_keysym(ord(key))
        if not sym:
            raise SystemExit(f"no key types U+{ord(key):04X}")
        if sym in self.named:
            return self.named[sym], False
        # A US key only when it sends this very keysym: KP_1 types "1" but isn't the top-row 1.
        char = chr(xkb.xkb_keysym_to_utf32(sym))
        if char in US_KEYS and xkb.xkb_utf32_to_keysym(ord(char)) == sym:
            return US_KEYS[char]
        return self.code_for(sym), False

    def press(self, code, mods):
        mask = 0
        for m in mods:
            mcode, _, _, bit = MODIFIERS[m]
            self.key(mcode, 1)
            mask |= bit
            self.wl.send(self.kb, 2, ("u", mask), ("u", 0), ("u", 0), ("u", 0))  # modifiers
        self.key(code, 1)
        self.key(code, 0)
        for m in reversed(mods):
            mcode, _, _, bit = MODIFIERS[m]
            self.key(mcode, 0)
            mask &= ~bit
            self.wl.send(self.kb, 2, ("u", mask), ("u", 0), ("u", 0), ("u", 0))
        self.wl.roundtrip()

    def key(self, code, state):
        self.wl.send(self.kb, 1, ("u", int(time.monotonic() * 1000) & 0xFFFFFFFF), ("u", code), ("u", state))

    def destroy(self):
        self.wl.send(self.kb, 3)
        self.wl.roundtrip()


def keysym_named(name):
    sym = xkb.xkb_keysym_from_name(name.encode(), 0)
    if not sym:
        raise SystemExit(f'unknown key "{name}"')
    return sym


def keys(wl, ops):
    kb = Keyboard(wl)
    for op in ops:
        if op["op"] == "type":
            for char in op["text"]:
                code, shift = kb.resolve(TEXT_KEYS.get(char, char))
                kb.press(code, ["shift"] if shift else [])
        elif op["op"] == "chord":
            mods, key = list(op["mods"]), op["key"]
            # With a command modifier a letter means its key, as on a keyboard: ctrl+T is ctrl+t, not ctrl+shift+t.
            if len(key) == 1 and key.isascii() and key.isalpha() and set(mods) - {"shift"}:
                key = key.lower()
            code, shift = kb.resolve(key)
            if shift and "shift" not in mods:
                mods.insert(0, "shift")
            kb.press(code, mods)
    kb.destroy()


def main():
    wl = Wayland()
    if sys.argv[1:2] == ["position"]:
        print(json.dumps(position(wl)))
    elif sys.argv[1:2] == ["act"] and len(sys.argv) == 3:
        act(wl, json.loads(sys.argv[2]))
        print("{}")
    elif sys.argv[1:2] == ["keys"] and len(sys.argv) == 3:
        keys(wl, json.loads(sys.argv[2]))
        print("{}")
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main()
