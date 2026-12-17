# Copyright 2026 Nujtech
# SPDX-License-Identifier: Apache-2.0
#
# Draws the Lamplighter icon: a hand-inked street lamp being lit at dusk, with a row of
# smaller lamps already burning down the path (the loops that ran on schedule) and a thin
# moon overhead (a nod to Halflight). Same paper-cut, ink and grain method as Halflight.
# usage: python3 tools/build_icon.py images
import sys, math, numpy as np
from PIL import Image, ImageDraw, ImageFilter

D = sys.argv[1].rstrip('/') + '/'; S = 4; N = 512 * S
rng = np.random.default_rng(1207)

def hexc(h): return np.array([int(h[i:i+2], 16) for i in (1, 3, 5)], np.float32)
def smooth(cells, amp, seed=None):
    r = rng if seed is None else np.random.default_rng(seed)
    g = r.standard_normal((cells, cells)).astype(np.float32)
    g = (g - g.min()) / (g.max() - g.min()) * 255
    im = Image.fromarray(g.astype(np.uint8)).resize((N, N), Image.BICUBIC)
    return (np.asarray(im, np.float32) / 255 - .5) * 2 * amp

yy, xx = np.mgrid[0:N, 0:N].astype(np.float32) / S
DX = smooth(22, 2.4) + smooth(80, .8); DY = smooth(22, 2.4) + smooth(80, .8)
X, Y = xx + DX, yy + DY   # wobbly coordinates for "cut paper" edges

canvas = np.zeros((N, N, 3), np.float32)
def lay(mask, color, a=1.0):
    m = np.clip(mask, 0, 1)[..., None] * a
    c = hexc(color) if isinstance(color, str) else color
    canvas[:] = canvas * (1 - m) + c * m
def L(): return Image.new('L', (N, N), 0)
def arr(im): return np.asarray(im, np.float32) / 255
def P(x, y): return (x * S, y * S)

def stroke(d, pts, w0, w1=None, jit=.6, taper=True):
    """Variable-width hand stroke through pts (512 units)."""
    w1 = w0 if w1 is None else w1
    pts = np.array(pts, np.float32)
    seg = np.r_[0, np.cumsum(np.hypot(*np.diff(pts, axis=0).T))]
    n = max(8, int(seg[-1] / 2)); t = np.linspace(0, seg[-1], n)
    x = np.interp(t, seg, pts[:, 0]); y = np.interp(t, seg, pts[:, 1])
    ph = rng.uniform(0, 6.28, 3); u = t / seg[-1]
    x += jit * np.sin(u * 7 + ph[0]); y += jit * np.sin(u * 9 + ph[1])
    w = (w0 + (w1 - w0) * u) * (1 + .16 * np.sin(u * 11 + ph[2]))
    if taper: w *= np.clip(np.minimum(u, 1 - u) * 6 + .25, 0, 1)
    tx = np.gradient(x); ty = np.gradient(y); l = np.hypot(tx, ty) + 1e-6
    nx, ny = -ty / l, tx / l
    left = [P(a + b * c / 2, e + f * c / 2) for a, b, e, f, c in zip(x, nx, y, ny, w)]
    right = [P(a - b * c / 2, e - f * c / 2) for a, b, e, f, c in zip(x, nx, y, ny, w)]
    d.polygon(left + right[::-1], fill=255)
def dot(d, x, y, r): d.ellipse([P(x - r, y - r), P(x + r, y + r)], fill=255)
def poly(pts):
    m = L(); ImageDraw.Draw(m).polygon([P(*p) for p in pts], fill=255)
    return np.asarray(m.filter(ImageFilter.GaussianBlur(1.2)), np.float32) / 255

# ---------- dusk sky: deep ink at the top, plum, then a warm band at the horizon
HZ = 404
gy = np.clip(yy / HZ, 0, 1)[..., None]
top, mid, low = hexc('#232745'), hexc('#4b3e66'), hexc('#d08f68')
sky = np.where(gy < .62, top * (1 - gy / .62) + mid * (gy / .62), mid * (1 - (gy - .62) / .38) + low * ((gy - .62) / .38))
canvas[:] = sky

# stars, denser and brighter high up
m = L(); d = ImageDraw.Draw(m)
for _ in range(90):
    x, y = rng.uniform(8, 504), rng.uniform(8, 250) ** 1.0
    if y < rng.uniform(0, 260): dot(d, x, y, rng.choice([.8, 1.1, 1.5, 2.0], p=[.45, .3, .17, .08]))
lay(arr(m), '#cfe0f2', .75)
ms = L(); ds = ImageDraw.Draw(ms)
def sparkle(x, y, s):
    stroke(ds, [(x - s, y), (x, y), (x + s, y)], s * .3, jit=.2)
    stroke(ds, [(x, y - s * 1.3), (x, y), (x, y + s * 1.3)], s * .3, jit=.2)
for x, y, s in [(70, 70, 10), (318, 52, 6), (468, 196, 6), (40, 190, 5)]: sparkle(x, y, s)
lay(arr(ms), '#ecd59a', 1)

# thin moon top-right, inked edge (Halflight's moon, seen from the lamplighter's street)
mcx, mcy, mr = 420, 92, 30
moon = ((X - mcx) ** 2 + (Y - mcy) ** 2 < mr * mr) & ((X - mcx - 13) ** 2 + (Y - mcy + 7) ** 2 > (mr - 2) ** 2)
lay(moon.astype(np.float32), '#f3d6bb', 1)
m = L(); d = ImageDraw.Draw(m)
aa = np.linspace(1.2, 5.2, 60); stroke(d, list(zip(mcx + mr * np.cos(aa), mcy + mr * np.sin(aa))), 1.4, 2.4, jit=.4)
lay(arr(m), '#7a5a64', .6)

# ---------- ground: a hand-cut hill line, ink hatching
ridge = HZ + 6 * np.sin(xx / 60) + 4 * np.sin(xx / 23 + 1.3)
ground = (Y > ridge).astype(np.float32)
gcol = hexc('#30324a') * (1 - np.clip((yy - HZ) / 110, 0, 1))[..., None] + hexc('#1f2133') * np.clip((yy - HZ) / 110, 0, 1)[..., None]
canvas[:] = canvas * (1 - ground[..., None]) + gcol * ground[..., None]
m = L(); d = ImageDraw.Draw(m)
for yv in np.arange(HZ + 16, 520, 10):
    x = rng.uniform(-20, 20)
    while x < 520:
        ln = rng.uniform(18, 70)
        stroke(d, [(x, yv + rng.uniform(-1, 1)), (x + ln / 2, yv + rng.uniform(-1.5, 1.5)), (x + ln, yv + rng.uniform(-1, 1))], rng.uniform(1.2, 2.0))
        x += ln + rng.uniform(10, 34)
lay(arr(m) * ground, '#4a4c68', .5)

# ---------- the path of lamps already lit: a dotted line from the main lamp to the horizon
lamps = [(306, 430, .52), (366, 420, .36), (414, 413, .25), (452, 409, .17), (482, 406, .11)]
m = L(); d = ImageDraw.Draw(m)
pts = [(214, 458)] + [(x, y + 2) for x, y, _ in lamps]
for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
    for t in np.linspace(0, 1, 7)[:-1]:
        dot(d, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, 1.6 * (1 - .5 * t) * (1 if x0 < 300 else .8))
lay(arr(m), '#f2c48a', .75)

def glow(cx, cy, r, color, a):
    g = np.clip(1 - np.hypot(xx - cx, yy - cy) / r, 0, 1) ** 2.2
    lay(g, color, a)

def lamp(cx, base, sc, lit=True, main=False):
    """A cast-iron street lamp; 1.0 scale is about 360 units tall."""
    post_top = base - 270 * sc
    head_b, head_t = post_top - 6 * sc, post_top - 74 * sc
    if lit:
        glow(cx, (head_b + head_t) / 2, 150 * sc + 14, '#ffcf8a', .55 if main else .45)
        glow(cx, (head_b + head_t) / 2, 60 * sc + 6, '#fff1c9', .5)
    ink = '#1b1c30'
    # post: tapered, with a flared foot and a collar
    lay(poly([(cx - 9 * sc, base), (cx - 5 * sc, post_top), (cx + 5 * sc, post_top), (cx + 9 * sc, base)]), ink, 1)
    lay(poly([(cx - 22 * sc, base), (cx - 12 * sc, base - 34 * sc), (cx + 12 * sc, base - 34 * sc), (cx + 22 * sc, base)]), ink, 1)
    lay(poly([(cx - 10 * sc, post_top + 22 * sc), (cx + 10 * sc, post_top + 22 * sc), (cx + 8 * sc, post_top + 14 * sc), (cx - 8 * sc, post_top + 14 * sc)]), ink, 1)
    # lantern: glass panes, frame, cap and finial
    gl = poly([(cx - 26 * sc, head_t), (cx + 26 * sc, head_t), (cx + 17 * sc, head_b), (cx - 17 * sc, head_b)])
    if lit:
        rr = np.clip(np.hypot(xx - cx, yy - (head_b + head_t) / 2) / (40 * sc + 1), 0, 1)[..., None]
        face = hexc('#fff3cf') * (1 - rr) + hexc('#f0a557') * rr
        canvas[:] = canvas * (1 - gl[..., None]) + face * gl[..., None]
    else:
        lay(gl, '#3a3d58', 1)
    m = L(); d = ImageDraw.Draw(m)
    w = max(1.0, 3.2 * sc)
    stroke(d, [(cx - 26 * sc, head_t), (cx - 17 * sc, head_b)], w, jit=.3, taper=False)
    stroke(d, [(cx + 26 * sc, head_t), (cx + 17 * sc, head_b)], w, jit=.3, taper=False)
    stroke(d, [(cx, head_t), (cx, head_b)], w * .6, jit=.2, taper=False)
    stroke(d, [(cx - 20 * sc, head_b), (cx + 20 * sc, head_b)], w * 1.2, jit=.2, taper=False)
    lay(arr(m), ink, 1)
    lay(poly([(cx - 34 * sc, head_t + 2 * sc), (cx, head_t - 30 * sc), (cx + 34 * sc, head_t + 2 * sc)]), ink, 1)
    m = L(); d = ImageDraw.Draw(m); dot(d, cx, head_t - 34 * sc, max(1.2, 5 * sc)); lay(arr(m), ink, 1)
    if main:
        # ladder bar: the cross-arm a lamplighter rests his ladder on
        m = L(); d = ImageDraw.Draw(m)
        stroke(d, [(cx - 36, post_top + 34), (cx + 36, post_top + 34)], 4.2, jit=.4, taper=False)
        dot(d, cx - 36, post_top + 34, 3.4); dot(d, cx + 36, post_top + 34, 3.4)
        lay(arr(m), ink, 1)
        # flame inside the glass
        m = L(); d = ImageDraw.Draw(m)
        fy = (head_b + head_t) / 2 + 6
        stroke(d, [(cx, fy + 12), (cx - 5, fy), (cx, fy - 16)], 9, 2, jit=.6)
        lay(arr(m), '#e9792f', .9)
        # light spilling from the glass as stipple
        m = L(); d = ImageDraw.Draw(m)
        for _ in range(520):
            a = rng.uniform(0, 6.28); r = 42 + abs(rng.standard_normal()) * 34
            dot(d, cx + r * math.cos(a), (head_b + head_t) / 2 + r * math.sin(a) * .9, rng.uniform(.6, 1.4))
        lay(arr(m) * (1 - ground), "#ffe2a8", .42)
        # crosshatch on the shadow side of the post
        m = L(); d = ImageDraw.Draw(m)
        for o in np.arange(post_top + 40, base - 30, 7):
            stroke(d, [(cx + 1, o), (cx + 7, o - 5)], 1.0, jit=.2, taper=False)
        lay(arr(m), '#4b4d6e', .7)

for x, y, s in reversed(lamps): lamp(x, y, s)
lamp(200, 470, 1.0, main=True)

# ---------- the ladder leaning on the cross-arm, inked by hand
m = L(); d = ImageDraw.Draw(m)
p_top_l, p_top_r = (226, 232), (246, 236)
p_bot_l, p_bot_r = (268, 474), (296, 470)
stroke(d, [p_bot_l, p_top_l], 3.6, 2.8, jit=.6, taper=False)
stroke(d, [p_bot_r, p_top_r], 3.6, 2.8, jit=.6, taper=False)
for t in np.linspace(.06, .94, 9):
    a = (p_bot_l[0] + (p_top_l[0] - p_bot_l[0]) * t, p_bot_l[1] + (p_top_l[1] - p_bot_l[1]) * t)
    b = (p_bot_r[0] + (p_top_r[0] - p_bot_r[0]) * t, p_bot_r[1] + (p_top_r[1] - p_bot_r[1]) * t)
    stroke(d, [a, b], 2.4, jit=.3, taper=False)
lay(arr(m), '#2a2236', 1)
m = L(); d = ImageDraw.Draw(m)
stroke(d, [(p_bot_r[0] + 2, p_bot_r[1] - 4), (p_top_r[0] + 2, p_top_r[1] + 4)], 1.1, jit=.4)
lay(arr(m), '#f2b27a', .55)   # warm rim light on the ladder's lamp side

# ---------- halo: dashed hand-drawn rings around the main lamp, as on Halflight
hcx, hcy = 200, 160
m = L(); d = ImageDraw.Draw(m)
for rr, w, gap in [(92, 2.6, .1), (114, 1.4, .5)]:
    a = rng.uniform(0, 6.28); a0 = a
    while a < a0 + 6.28:
        da = rng.uniform(.5, 1.3)
        if rng.uniform() > gap:
            aa = np.linspace(a, a + da, 20); rj = rr + rng.uniform(-2, 2)
            stroke(d, list(zip(hcx + rj * np.cos(aa), hcy + rj * np.sin(aa))), w, jit=.7)
        a += da + rng.uniform(.08, .25)
lay(arr(m) * (1 - ground), '#e9c58c', .7)

# ---------- tile mask, print texture, paper grain
Rr = 112
qx = np.clip(np.abs(xx - 256) - (256 - Rr), 0, None); qy = np.clip(np.abs(yy - 256) - (256 - Rr), 0, None)
alpha = ((qx ** 2 + qy ** 2) <= Rr * Rr).astype(np.float32)
big = Image.fromarray(np.dstack([canvas.clip(0, 255), alpha * 255]).astype(np.uint8), 'RGBA')
icon = big.resize((512, 512), Image.LANCZOS)
a = np.asarray(icon, np.float32)
g = rng.standard_normal((512, 512)).astype(np.float32)
gi = np.asarray(Image.fromarray(np.clip(128 + g * 40, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(.6)), np.float32) / 255
blot = (smooth(12, 1, seed=9)[::S, ::S] * .5 + .5)
a[..., :3] *= (1 + (gi[..., None] - .5) * .28) * (0.97 + 0.06 * blot[..., None])
icon = Image.fromarray(a.clip(0, 255).astype(np.uint8), 'RGBA')
icon.save(D + 'icon.png', optimize=True)

# ---------- README lockups (light and dark) and the 1280x640 social preview
from PIL import ImageFont
def font(names, size):
    for n in names:
        try: return ImageFont.truetype(n, size)
        except OSError: pass
    return ImageFont.load_default()
title = font(['/usr/share/fonts/opentype/inter/InterDisplay-Bold.otf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf', 'DejaVuSans-Bold.ttf'], 120)
sub = font(['/usr/share/fonts/opentype/inter/Inter-Medium.otf', '/System/Library/Fonts/Supplemental/Arial.ttf', 'DejaVuSans.ttf'], 40)
ic = lambda s: icon.resize((s, s), Image.LANCZOS)
for name, bg, fg, mute in [('lamplighter-logo.png', (0, 0, 0, 0), (35, 39, 69, 255), (90, 94, 120, 255)),
                           ('lamplighter-logo-dark.png', (0, 0, 0, 0), (236, 227, 210, 255), (180, 184, 200, 255))]:
    im = Image.new('RGBA', (1200, 380), bg)
    im.alpha_composite(ic(280), (48, 50))
    dr = ImageDraw.Draw(im)
    dr.text((370, 92), 'Lamplighter', font=title, fill=fg)
    dr.text((374, 236), 'Your AI agent loops, lit on schedule', font=sub, fill=mute)
    small = font(['/usr/share/fonts/opentype/inter/Inter-Medium.otf', 'DejaVuSans.ttf'], 26)
    dr.text((376, 302), 'Powered by', font=small, fill=mute)
    logo_file = 'nujtech-logo-white-400w.png' if 'dark' in name else 'nujtech-logo-color-400w.png'
    try:
        nl = Image.open(D + logo_file).convert('RGBA')
        nl = nl.resize((int(nl.width * 38 / nl.height), 38), Image.LANCZOS)
        im.alpha_composite(nl, (int(376 + dr.textlength('Powered by', font=small) + 12), 298))
    except FileNotFoundError:
        pass
    im.save(D + name, optimize=True)
sp = Image.new('RGBA', (1280, 640), (35, 39, 69, 255))
grad = np.linspace(0, 1, 640)[:, None, None]
sp_arr = (hexc('#232745') * (1 - grad) + hexc('#3b3557') * grad) * np.ones((640, 1280, 1))
sp = Image.fromarray(np.dstack([sp_arr, np.full((640, 1280), 255)]).astype(np.uint8), 'RGBA')
sp.alpha_composite(ic(360), (100, 140))
dr = ImageDraw.Draw(sp)
dr.text((520, 200), 'Lamplighter', font=font(['/usr/share/fonts/opentype/inter/InterDisplay-Bold.otf', 'DejaVuSans-Bold.ttf'], 112), fill=(236, 227, 210, 255))
sub2 = font(['/usr/share/fonts/opentype/inter/Inter-Medium.otf', 'DejaVuSans.ttf'], 34)
dr.text((524, 340), 'Schedule, guard and track AI agent loops', font=sub2, fill=(214, 200, 180, 255))
dr.text((524, 392), 'Claude Code · Codex · Copilot · Cursor', font=sub2, fill=(180, 184, 200, 255))
small = font(['/usr/share/fonts/opentype/inter/Inter-Medium.otf', 'DejaVuSans.ttf'], 28)
dr.text((524, 482), 'Free, powered by', font=small, fill=(240, 180, 120, 255))
try:
    nl = Image.open(D + 'nujtech-logo-white-400w.png').convert('RGBA')
    nl = nl.resize((int(nl.width * 44 / nl.height), 44), Image.LANCZOS)
    tw = dr.textlength('Free, powered by', font=small)
    sp.alpha_composite(nl, (int(524 + tw + 14), 478))
except FileNotFoundError:
    dr.text((760, 482), 'Nujtech', font=small, fill=(240, 180, 120, 255))
sp.convert('RGB').save(D + 'social-preview.png', optimize=True)
print('ok')
