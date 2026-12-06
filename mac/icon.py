"""Draws the app icon: three stippled clusters joined by a pinched stream on near-black.
Writes mac/icon.icns.  Run:  python3 mac/icon.py
"""
import math
import os
import random
import subprocess
import tempfile
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
SIZE = 1024
SCALE = 2
random.seed(11)


def squircle_mask(size, margin, n=5):
    mask = Image.new('L', (size, size), 0)
    half = (size - 2 * margin) / 2
    points = []
    for i in range(720):
        t = i / 720 * 2 * math.pi
        c, s = math.cos(t), math.sin(t)
        x = half * math.copysign(abs(c) ** (2 / n), c) + size / 2
        y = half * math.copysign(abs(s) ** (2 / n), s) + size / 2
        points.append((x, y))
    ImageDraw.Draw(mask).polygon(points, fill=255)
    return mask


def bezier(p0, p1, p2, t):
    u = 1 - t
    return (u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1])


def main():
    S = SIZE * SCALE
    art = Image.new('RGBA', (S, S), (8, 9, 10, 255))
    draw = ImageDraw.Draw(art, 'RGBA')
    clusters = [
        ((330, 360), 118, (232, 176, 104)),
        ((712, 438), 142, (112, 190, 214)),
        ((452, 730), 96, (222, 150, 138)),
    ]
    # the pinched stream: many hairlines that meet at one point, then fan out
    pinch = (520, 512)
    for (center, spread, color) in clusters:
        for _ in range(26):
            start = (random.gauss(center[0], spread * 0.45), random.gauss(center[1], spread * 0.45))
            for k in range(60):
                a = bezier(start, ((center[0] + pinch[0]) / 2, (center[1] + pinch[1]) / 2), pinch, k / 60)
                b = bezier(start, ((center[0] + pinch[0]) / 2, (center[1] + pinch[1]) / 2), pinch, (k + 1) / 60)
                draw.line([(a[0] * SCALE, a[1] * SCALE), (b[0] * SCALE, b[1] * SCALE)], fill=color + (46,), width=3)
    for (center, spread, color) in clusters:
        for _ in range(2600):
            x = random.gauss(center[0], spread * 0.52)
            y = random.gauss(center[1], spread * 0.52)
            r = random.choice((2.4, 3, 3.8)) * SCALE
            draw.ellipse((x * SCALE - r, y * SCALE - r, x * SCALE + r, y * SCALE + r), fill=color + (190,))
    art = art.resize((SIZE, SIZE), Image.LANCZOS)
    icon = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    icon.paste(art, (0, 0), squircle_mask(SIZE, 100))

    with tempfile.TemporaryDirectory() as tmp:
        iconset = os.path.join(tmp, 'icon.iconset')
        os.mkdir(iconset)
        for base in (16, 32, 128, 256, 512):
            icon.resize((base, base), Image.LANCZOS).save(f'{iconset}/icon_{base}x{base}.png')
            icon.resize((base * 2, base * 2), Image.LANCZOS).save(f'{iconset}/icon_{base}x{base}@2x.png')
        subprocess.run(['iconutil', '-c', 'icns', iconset, '-o', os.path.join(HERE, 'icon.icns')], check=True)
    icon.save(os.path.join(HERE, 'icon-preview.png'))


main()
