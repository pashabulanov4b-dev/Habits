"""Генерує іконки та splash-екрани для iPhone. Запуск: python3 scripts/make-images.py"""
import re
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent / "public"
# Палітра «Ліс і пісок»
BG_TOP = (24, 33, 27)
BG_BOT = (11, 15, 13)
SAND = (217, 199, 163)
SAGE = (140, 169, 140)


def background(w, h, scale=1.0):
    """Стриманий вертикальний градієнт лісового кольору."""
    img = Image.new("RGB", (w, h), BG_BOT)
    d = ImageDraw.Draw(img)
    for y in range(h):
        t = y / max(1, h - 1)
        d.line([(0, y), (w, y)], fill=tuple(int(BG_TOP[i] * (1 - t) + BG_BOT[i] * t) for i in range(3)))
    return img


def _ring(d, cx, cy, r, w, col, fill):
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=fill, outline=col, width=w)


def mark(size, scale=1.0, col=SAND + (255,), dash=SAGE + (255,), fill=BG_TOP + (255,)):
    """Знак застосунку: відрізок справи (точка початку, лінія, точка кінця) і пунктир вільного часу, RGBA."""
    S = size * 4
    L = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(L)
    k = S / 1024 * scale
    cx = S / 2
    r, rw, lw = int(80 * k), int(50 * k), int(52 * k)
    y1, y2 = S / 2 - 250 * k, S / 2 + 90 * k
    d.rounded_rectangle([cx - lw / 2, y1, cx + lw / 2, y2], radius=lw / 2, fill=col)
    for i in range(2):
        y = y2 + r + 40 * k + i * 100 * k
        d.rounded_rectangle([cx - lw / 2, y, cx + lw / 2, y + 66 * k], radius=lw / 2, fill=dash)
    _ring(d, cx, y1, r, rw, col, fill)
    _ring(d, cx, y2, r, rw, col, fill)
    return L.resize((size, size), Image.LANCZOS)


def icon(size, scale=1.0):
    base = background(size, size).convert("RGBA")
    base.alpha_composite(mark(size, scale))
    return base.convert("RGB")


def badge(size=96):
    """Монохромний значок для сповіщень: той самий знак білим, прозоре тло."""
    w = (255, 255, 255, 255)
    return mark(size, 1.35, col=w, dash=w, fill=(0, 0, 0, 0))


# (ширина в pt, висота в pt, масштаб) — усі актуальні iPhone
SPLASH = [
    (440, 956, 3), (402, 874, 3), (420, 912, 3), (430, 932, 3), (393, 852, 3), (428, 926, 3),
    (390, 844, 3), (375, 812, 3), (414, 896, 3), (414, 896, 2), (375, 667, 2), (414, 736, 3), (320, 568, 2)
]


def splash(wpt, hpt, sc):
    w, h = wpt * sc, hpt * sc
    img = background(w, h).convert("RGBA")
    m = mark(int(w * 0.62), 1.0)
    img.alpha_composite(m, ((w - m.width) // 2, int(h * 0.42 - m.height / 2)))
    return img.convert("RGB")


def main():
    (ROOT / "icons").mkdir(parents=True, exist_ok=True)
    (ROOT / "splash").mkdir(parents=True, exist_ok=True)
    big = icon(1024)
    big.resize((512, 512), Image.LANCZOS).save(ROOT / "icons/icon-512.png", optimize=True)
    big.resize((192, 192), Image.LANCZOS).save(ROOT / "icons/icon-192.png", optimize=True)
    big.resize((180, 180), Image.LANCZOS).save(ROOT / "icons/apple-touch-icon.png", optimize=True)
    icon(1024, 0.78).resize((512, 512), Image.LANCZOS).save(ROOT / "icons/icon-maskable-512.png", optimize=True)
    badge().save(ROOT / "icons/badge-96.png", optimize=True)

    links = []
    for wpt, hpt, sc in SPLASH:
        name = f"splash-{wpt*sc}x{hpt*sc}.png"
        splash(wpt, hpt, sc).save(ROOT / "splash" / name, optimize=True)
        links.append(
            f'  <link rel="apple-touch-startup-image" href="/splash/{name}" '
            f'media="(device-width: {wpt}px) and (device-height: {hpt}px) and (-webkit-device-pixel-ratio: {sc}) and (orientation: portrait)">'
        )
    html_path = ROOT / "index.html"
    html = html_path.read_text(encoding="utf-8")
    block = "<!--SPLASH-->\n" + "\n".join(links) + "\n  <!--/SPLASH-->"
    html = re.sub(r"<!--SPLASH-->(.*?<!--/SPLASH-->)?", lambda _: block, html, count=1, flags=re.S)
    html_path.write_text(html, encoding="utf-8")
    print("ok:", len(links), "splash screens")


if __name__ == "__main__":
    main()
