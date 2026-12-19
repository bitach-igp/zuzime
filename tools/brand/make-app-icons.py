#!/usr/bin/env python3
"""Cleans the three app artwork files in apps/mobile/assets (T-1701).

The files were cut from a raster of the logo and carry its artefacts: speckles in the US flag's canton, an off-white halo
along the edge of the letters, and a background that is not pure white (faint rectangle edges). This script rebuilds the
US flag disc from plain geometry (13 stripes, a navy canton with small five-point stars, a thin navy ring), snaps the
letter edges to a clean antialiased mask in one flat navy (or blue) and turns the background into pure white. The Israel
flag disc keeps its own pixels; only its ring and the outside of the disc are redrawn.

    python3 tools/brand/make-app-icons.py --assets <dir with the original cut> --out apps/mobile/assets

It needs Pillow and numpy only. The input is the cut that T-1691 committed (recover it with `git show <commit>:path`);
the same input gives the same bytes. It is not meant to be run again on its own output: the ring is measured from the
input, and a second pass would measure its own redrawn ring. So `--out` is required and must be a different directory
from `--assets` (T-1702): the script exits with a message otherwise, and never writes over its input.
`--check` prints what was measured and writes nothing (it needs no `--out`).
The artwork itself awaits the owner's confirmation (PRV-204): this is a cleanup of the current cut, not a new logo.
"""
import argparse
import math
import pathlib
import sys

import numpy as np
from PIL import Image, ImageDraw

S = 8  # supersampling factor for the shapes drawn here
WHITE = np.array([255.0, 255.0, 255.0])
# Android adaptive icons are masked to a circle of 66 dp inside a 108 dp canvas: the safe zone.
SAFE_RADIUS = 1024 * 66 / 108 / 2


# ----------------------------------------------------------------------------------------------------------------------
# measuring the existing raster
# ----------------------------------------------------------------------------------------------------------------------
def bilinear(img, xs, ys):
    """Samples a float image (h, w) at continuous pixel-index coordinates."""
    h, w = img.shape
    x = np.clip(xs, 0, w - 1.001)
    y = np.clip(ys, 0, h - 1.001)
    x0 = np.floor(x).astype(int)
    y0 = np.floor(y).astype(int)
    fx = x - x0
    fy = y - y0
    return (img[y0, x0] * (1 - fx) * (1 - fy) + img[y0, x0 + 1] * fx * (1 - fy) + img[y0 + 1, x0] * (1 - fx) * fy + img[y0 + 1, x0 + 1] * fx * fy)


def ink_alpha(rgb, color):
    """How much of `color` sits over white at each pixel (0 white, 1 solid), from the white-to-color line."""
    v = WHITE - color
    return np.clip(((WHITE - rgb) @ v) / float(v @ v), 0.0, 1.0)


def fit_circle(x, y):
    """Least squares circle through points (algebraic fit)."""
    m = np.column_stack([x, y, np.ones_like(x)])
    sol, *_ = np.linalg.lstsq(m, -(x * x + y * y), rcond=None)
    cx, cy = -sol[0] / 2, -sol[1] / 2
    return cx, cy, math.sqrt(max(cx * cx + cy * cy - sol[2], 0.0))


def find_disc(navy_cov, box):
    """Finds a flag disc's ring (outer circle, thickness) in the navy coverage, starting from a box (x0, x1, y0, y1).
    Returns centre and outer radius in pixel-index coordinates and the ring thickness."""
    x0, x1, y0, y1 = box
    cx, cy, r = (x0 + x1) / 2, (y0 + y1) / 2, min(x1 - x0, y1 - y0) / 2
    thick = []
    for _ in range(4):
        pts, thick = [], []
        for deg in range(0, 360, 2):
            th = math.radians(deg)
            rs = np.arange(r + 4, r - 12, -0.25)
            cov = bilinear(navy_cov, cx + rs * math.cos(th), cy + rs * math.sin(th))
            hit = np.nonzero(cov > 0.5)[0]
            if not len(hit):
                continue
            i = hit[0]
            outer = rs[i] + (0.25 * (cov[i] - 0.5) / max(cov[i] - cov[i - 1], 1e-6) if i > 0 else 0.0)
            pts.append((cx + outer * math.cos(th), cy + outer * math.sin(th)))
            j = i
            while j < len(cov) and cov[j] > 0.5:
                j += 1
            thick.append((j - i) * 0.25)
        p = np.array(pts)
        cx, cy, r = fit_circle(p[:, 0], p[:, 1])
    return cx, cy, r, float(np.median(thick))


def sample_flag_colors(rgb, cx, cy, rin):
    """Median red stripe, canton blue and Israel-flag blue are taken from the existing pixels, not invented."""
    yy, xx = np.mgrid[0 : rgb.shape[0], 0 : rgb.shape[1]]
    inside = np.hypot(xx - cx, yy - cy) < rin * 0.9
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    red = inside & (r > 150) & (g < 70) & (b < 90)
    canton = inside & (b > r + 40) & (b < 190) & (g < 90) & (xx < cx)
    return np.median(rgb[red], axis=0), np.median(rgb[canton], axis=0)


# ----------------------------------------------------------------------------------------------------------------------
# drawing
# ----------------------------------------------------------------------------------------------------------------------
def star_points(cx, cy, r_out):
    r_in = r_out * 0.381966
    pts = []
    for k in range(10):
        ang = -math.pi / 2 + k * math.pi / 5
        rad = r_out if k % 2 == 0 else r_in
        pts.append((cx + rad * math.cos(ang), cy + rad * math.sin(ang)))
    return pts


def us_flag_layers(cx, cy, r_out, ring, red, canton, ring_color):
    """Draws the US flag disc on a supersampled patch. Returns (origin, disc coverage, ring coverage, rgb of the inside)."""
    ox, oy = int(math.floor(cx + 0.5 - r_out - 3)), int(math.floor(cy + 0.5 - r_out - 3))
    n = int(math.ceil(2 * r_out + 8))
    ys, xs = np.mgrid[0 : n * S, 0 : n * S]
    px = ox + (xs + 0.5) / S  # continuous coordinates, pixel k covers [k, k + 1)
    py = oy + (ys + 0.5) / S
    ccx, ccy = cx + 0.5, cy + 0.5
    dist = np.hypot(px - ccx, py - ccy)
    r_in = r_out - ring
    stripe_h = 2 * r_in / 13
    stripe = np.clip(np.floor((py - (ccy - r_in)) / stripe_h), 0, 12).astype(int)
    inside = np.empty((n * S, n * S, 3))
    inside[:] = 255.0
    inside[stripe % 2 == 0] = red
    # The canton: 7 stripes tall and a little past the middle of the disc, like the original cut.
    canton_right = ccx + 0.03 * 2 * r_in
    canton_bottom = ccy - r_in + 7 * stripe_h
    is_canton = (px < canton_right) & (py < canton_bottom)
    inside[is_canton] = canton
    # The star field: nine rows, six and five stars alternating, laid over the whole canton as a full flag would
    # have it, with the stars the circle would cut off left out (the original cut also shows no clipped stars).
    left, top = ccx - r_in, ccy - r_in
    cw, ch = canton_right - left, canton_bottom - top
    star_r = 0.0235 * 2 * r_in
    layer = Image.new('L', (n * S, n * S), 0)
    draw = ImageDraw.Draw(layer)
    for row in range(9):
        count = 6 if row % 2 == 0 else 5
        for k in range(count):
            fx = (2 * k + 1) / 12 if count == 6 else (2 * k + 2) / 12
            sx = left + cw * (0.04 + 0.92 * fx)
            sy = top + ch * (row + 1) / 10
            if math.hypot(sx - ccx, sy - ccy) + star_r > r_in - 1.5:
                continue
            draw.polygon([((x - ox) * S - 0.5, (y - oy) * S - 0.5) for x, y in star_points(sx, sy, star_r)], fill=255)
    stars = np.asarray(layer) > 127
    inside[stars & is_canton] = 255.0
    disc = (dist <= r_out).astype(float)
    ring_mask = ((dist <= r_out) & (dist > r_in)).astype(float)
    inside[ring_mask > 0] = ring_color

    def down(a):
        return a.reshape(n, S, n, S, *a.shape[2:]).mean(axis=(1, 3))

    cov_disc, cov_ring = down(disc), down(ring_mask)
    # Premultiplied colour of everything inside the disc, ring included.
    prem = down(inside * disc[..., None])
    return (ox, oy), cov_disc, cov_ring, prem


def ring_only_layers(cx, cy, r_out, ring):
    ox, oy = int(math.floor(cx + 0.5 - r_out - 3)), int(math.floor(cy + 0.5 - r_out - 3))
    n = int(math.ceil(2 * r_out + 8))
    ys, xs = np.mgrid[0 : n * S, 0 : n * S]
    dist = np.hypot(ox + (xs + 0.5) / S - (cx + 0.5), oy + (ys + 0.5) / S - (cy + 0.5))

    def down(a):
        return a.reshape(n, S, n, S).mean(axis=(1, 3))

    return (ox, oy), down((dist <= r_out).astype(float)), down(((dist <= r_out) & (dist > r_out - ring)).astype(float))


def smooth_ink(alpha, sigma=0.55, width=0.17, up=4):
    """Snaps a coverage mask to a clean antialiased one: upsample, blur away the raster's jitter, then cut a narrow
    smoothstep around the 50 percent contour, so the halo (coverage near 0) becomes exactly 0 and the fill exactly 1."""
    h, w = alpha.shape
    big = Image.fromarray(alpha.astype(np.float32), mode='F').resize((w * up, h * up), Image.BICUBIC)
    arr = np.asarray(big, dtype=np.float64)
    arr = gaussian(arr, sigma * up)
    t = np.clip((arr - (0.5 - width)) / (2 * width), 0.0, 1.0)
    t = t * t * (3 - 2 * t)
    return t.reshape(h, up, w, up).mean(axis=(1, 3))


def gaussian(a, sigma):
    radius = int(math.ceil(sigma * 3))
    k = np.exp(-0.5 * (np.arange(-radius, radius + 1) / sigma) ** 2)
    k /= k.sum()
    pad = np.pad(a, ((0, 0), (radius, radius)), mode='edge')
    a = sum(k[i] * pad[:, i : i + a.shape[1]] for i in range(len(k)))
    pad = np.pad(a, ((radius, radius), (0, 0)), mode='edge')
    return sum(k[i] * pad[i : i + a.shape[0], :] for i in range(len(k)))


# ----------------------------------------------------------------------------------------------------------------------
# one file
# ----------------------------------------------------------------------------------------------------------------------
class Mark:
    """A premultiplied RGBA float canvas (rgb already multiplied by alpha)."""

    def __init__(self, h, w):
        self.rgb = np.zeros((h, w, 3))
        self.a = np.zeros((h, w))

    def over(self, rgb_prem, a, ox=0, oy=0):
        h, w = a.shape
        ys, xs = slice(oy, oy + h), slice(ox, ox + w)
        self.rgb[ys, xs] = rgb_prem + self.rgb[ys, xs] * (1 - a[..., None])
        self.a[ys, xs] = a + self.a[ys, xs] * (1 - a)


def clean(src, kind, flag_boxes, ink_colors=None, text_split=None):
    """`src` is the existing RGBA image. `kind` is 'opaque' (icon, splash) or 'transparent' (adaptive foreground)."""
    rgba = np.asarray(src.convert('RGBA'), dtype=np.float64)
    on_white = rgba[..., :3] * (rgba[..., 3:] / 255.0) + WHITE * (1 - rgba[..., 3:] / 255.0)
    h, w = on_white.shape[:2]

    # The navy used for the letters and the rings: the median of solid pixels in the left disc's ring and the letters.
    dark = (on_white.max(axis=2) < 120)
    navy = np.median(on_white[dark], axis=0)
    cov_navy = ink_alpha(on_white, navy)

    il_box, us_box = flag_boxes
    il = find_disc(cov_navy, il_box)
    us = find_disc(cov_navy, us_box)
    # The US ring merges with the navy canton, so its measured thickness is too big: the Israel ring's is used for both.
    ring = il[3]
    red, canton = sample_flag_colors(on_white, us[0], us[1], us[2] - ring)

    mark = Mark(h, w)

    # (1) letters: everything that is not inside a disc (plus a small margin), snapped to flat colour.
    yy, xx = np.mgrid[0:h, 0:w]
    near_disc = np.zeros((h, w), dtype=bool)
    for cx, cy, r, _ in (il, us):
        near_disc |= np.hypot(xx - cx, yy - cy) < r + 5
    colors = [navy] if ink_colors is None else [navy] + list(ink_colors)
    residual = []
    alphas = []
    for c in colors:
        v = WHITE - c
        a_c = ink_alpha(on_white, c)
        alphas.append(a_c)
        residual.append(np.linalg.norm((WHITE - on_white) - a_c[..., None] * v, axis=2))
    which = np.argmin(np.stack(residual), axis=0)
    for i, c in enumerate(colors):
        a_c = np.where(which == i, alphas[i], 0.0)
        a_c[near_disc] = 0.0
        snapped = smooth_ink(a_c)
        snapped[near_disc] = 0.0
        mark.over(c[None, None, :] * snapped[..., None], snapped)

    # (2) the Israel flag disc: its own pixels inside, a fresh ring and a clean edge.
    (ox, oy), cov_disc, cov_ring = ring_only_layers(il[0], il[1], il[2], ring)
    n = cov_disc.shape[0]
    patch = on_white[oy : oy + n, ox : ox + n].copy()
    # Near-white inside the flag (its white stripes) becomes pure white too.
    patch[patch.min(axis=2) >= 243] = 255.0
    prem = patch * (cov_disc - cov_ring)[..., None] + navy * cov_ring[..., None]
    mark.over(prem, cov_disc, ox, oy)

    # (3) the US flag disc, rebuilt.
    (ox, oy), cov_disc, cov_ring, prem = us_flag_layers(us[0], us[1], us[2], ring, red, canton, navy)
    mark.over(prem, cov_disc, ox, oy)

    info = {'navy': navy, 'red': red, 'canton': canton, 'il': il, 'us': us, 'ring': ring}
    if kind == 'opaque':
        out = mark.rgb + WHITE * (1 - mark.a[..., None])
        out = np.clip(np.rint(out), 0, 255).astype(np.uint8)
        # Blend arithmetic can leave a 254 where the coverage is 0: outside any ink the pixel is exactly white.
        out[mark.a == 0] = 255
        return Image.fromarray(out, 'RGB'), info
    return mark, info


def to_rgba(mark):
    a = np.clip(mark.a, 0, 1)
    rgb = np.where(a[..., None] > 0, mark.rgb / np.maximum(a[..., None], 1e-9), 0.0)
    out = np.dstack([np.clip(np.rint(rgb), 0, 255), np.rint(a * 255)]).astype(np.uint8)
    out[out[..., 3] == 0] = 0
    return Image.fromarray(out, 'RGBA')


def centre_in_safe_zone(mark):
    """Moves the mark (whole pixels, no resampling) so that the centre of its enclosing circle sits at the canvas centre.
    The circle is an approximation (an iterative minimum-enclosing-circle estimate), not the exact smallest circle; the
    radius measured afterwards from the moved mark is what is checked against the safe zone."""
    ys, xs = np.nonzero(mark.a > 0)
    pts = np.column_stack([xs, ys]).astype(float)
    # Welzl would be exact; iterating towards the farthest point is enough for a convex-ish mark at pixel precision.
    c = pts.mean(axis=0)
    for i in range(1, 4001):
        far = pts[np.argmax(np.hypot(*(pts - c).T))]
        c = c + (far - c) / (i + 1)
    h, w = mark.a.shape
    dx, dy = int(round((w - 1) / 2 - c[0])), int(round((h - 1) / 2 - c[1]))
    shifted = Mark(h, w)
    shifted.a = np.roll(np.roll(mark.a, dy, axis=0), dx, axis=1)
    shifted.rgb = np.roll(np.roll(mark.rgb, dy, axis=0), dx, axis=1)
    ys, xs = np.nonzero(shifted.a > 0)
    radius = float(np.hypot(xs - (w - 1) / 2, ys - (h - 1) / 2).max())
    return shifted, (dx, dy), radius


# ----------------------------------------------------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--assets', default='apps/mobile/assets')
    ap.add_argument('--out', default=None, help='required (unless --check): a directory other than --assets')
    ap.add_argument('--check', action='store_true', help='print the measurements and write nothing')
    args = ap.parse_args()
    src = pathlib.Path(args.assets)
    if not args.check:
        # The input is the original cut: never write over it (the pass is not repeatable on its own output).
        if not args.out:
            sys.exit('make-app-icons: --out is required (a directory other than --assets); the script does not overwrite its input')
        if pathlib.Path(args.out).resolve() == src.resolve():
            sys.exit('make-app-icons: --out is the same directory as --assets; give a different --out so the input is not overwritten')
    dst = pathlib.Path(args.out) if args.out else src
    if not args.check:
        dst.mkdir(parents=True, exist_ok=True)

    jobs = [
        # file, kind, (Israel disc box, US disc box) as (x0, x1, y0, y1) around the rings, extra ink colours
        ('icon.png', 'opaque', ((240, 505, 135, 400), (522, 785, 135, 400)), False),
        ('adaptive-icon-foreground.png', 'transparent', ((297, 508, 216, 428), (517, 726, 216, 428)), False),
        ('splash.png', 'opaque', ((590, 785, 449, 643), (813, 1008, 449, 643)), True),
    ]
    for name, kind, boxes, two_inks in jobs:
        im = Image.open(src / name)
        extra = None
        if two_inks:
            rgb = np.asarray(im.convert('RGB'), dtype=np.float64)
            # The MOVE word is the only area of this blue below the letters (the flag blue is inside the discs, higher up).
            region = rgb[1000:1160]
            m = (region[..., 2] > 200) & (region[..., 1] > 60) & (region[..., 1] < 110) & (region[..., 0] < 40)
            extra = [np.median(region[m], axis=0)] if m.any() else None
        result, info = clean(im, kind, boxes, extra)
        print(name, {k: (np.round(v, 2).tolist() if not isinstance(v, tuple) else tuple(round(float(x), 2) for x in v)) if not isinstance(v, float) else round(v, 2) for k, v in info.items()})
        if kind == 'transparent':
            mark, shift, radius = centre_in_safe_zone(result)
            print('  adaptive: moved by', shift, 'enclosing radius', round(radius, 1), 'safe radius', round(SAFE_RADIUS, 1))
            assert radius <= SAFE_RADIUS - 4, 'the mark does not fit the Android safe zone'
            result = to_rgba(mark)
        if not args.check:
            result.save(dst / name, optimize=True)


if __name__ == '__main__':
    main()
