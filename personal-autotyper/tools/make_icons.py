#!/usr/bin/env python3
"""Draws the extension icons (16/32/48/128 px) with Pillow.

    python3 tools/make_icons.py
"""
import os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'extension', 'icons')
SS = 8  # supersampling factor


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def gradient(size, c1, c2):
    img = Image.new('RGB', (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            px[x, y] = lerp(c1, c2, t)
    return img


def draw_icon(px):
    S = px * SS
    u = S / 128.0  # design grid is 128 units
    bg = gradient(S, (139, 110, 255), (64, 150, 255))
    mask = Image.new('L', (S, S), 0)
    radius = (30 if px >= 48 else 34 if px >= 32 else 36) * u
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=radius, fill=255)
    icon = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    icon.paste(bg, (0, 0), mask)

    glyph = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(glyph)
    white = (255, 255, 255, 255)
    soft = (255, 255, 255, 170)
    if px >= 32:
        lw = 11 * u
        lines = [(28, 44, 100, soft), (28, 66, 90, soft), (28, 88, 64, white)]
        cursor_x, top, bottom, serif = 82, 72, 104, 7
        cw = 8 * u
    else:  # 16 px: fewer, bolder strokes
        lw = 16 * u
        lines = [(26, 46, 102, soft), (26, 84, 62, white)]
        cursor_x, top, bottom, serif = 84, 64, 108, 0
        cw = 14 * u
    for x1, y, x2, color in lines:
        d.rounded_rectangle([x1 * u, y * u - lw / 2, x2 * u, y * u + lw / 2], radius=lw / 2, fill=color)
    # text cursor (I-beam) after the last line
    d.rounded_rectangle([cursor_x * u - cw / 2, top * u, cursor_x * u + cw / 2, bottom * u], radius=cw / 2, fill=white)
    if serif:
        sw = 6 * u
        for y in (top, bottom):
            d.rounded_rectangle(
                [(cursor_x - serif - 2) * u, y * u - sw / 2, (cursor_x + serif + 2) * u, y * u + sw / 2], radius=sw / 2, fill=white
            )
    icon = Image.alpha_composite(icon, glyph)
    return icon.resize((px, px), Image.LANCZOS)


def main():
    os.makedirs(OUT, exist_ok=True)
    for px in (16, 32, 48, 128):
        draw_icon(px).save(os.path.join(OUT, f'icon{px}.png'), optimize=True)
        print('wrote', f'icon{px}.png')


if __name__ == '__main__':
    main()
