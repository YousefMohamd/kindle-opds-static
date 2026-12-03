#!/usr/bin/env python3
"""Generate the 4 KOReader help images for RliBook (site-final/images/koreader/).

Clean, legible instructional diagrams, Arabic-first labels, site palette:
Sky Pale #DFF1F4 background, ink #1C2826, accent #44667b, white cards.
800x500 PNG each. Uses Pillow with libraqm (shapes Arabic correctly) and
Noto Sans Arabic (system font). My own script - no repo code involved.
"""
from PIL import Image, ImageDraw, ImageFont

INK = (0x1C, 0x28, 0x26)
BG = (0xDF, 0xF1, 0xF4)
ACCENT = (0x44, 0x66, 0x7B)
ACCENT_LT = (0x93, 0xD4, 0xEF)
WHITE = (255, 255, 255)
CARD_EDGE = (0xC4, 0xE0, 0xEB)
MUTED = (0x44, 0x40, 0x2F)
GOLD = (0x8A, 0x3B, 0x00)

AR = "/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf"
AR_B = "/usr/share/fonts/truetype/noto/NotoSansArabic-Bold.ttf"
LAT = "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf"
LAT_B = "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"

W, H = 800, 500


def f(path, size):
    return ImageFont.truetype(path, size)


def _is_ar(ch):
    c = ord(ch)
    return (0x0600 <= c <= 0x06FF or 0x0750 <= c <= 0x077F
            or 0x08A0 <= c <= 0x08FF or 0xFB50 <= c <= 0xFDFF
            or 0xFE70 <= c <= 0xFEFF)


def _runs(s):
    """Split mixed text into (is_arabic, chunk) runs, spaces ride along."""
    runs, cur, cur_ar = [], "", None
    for ch in s:
        ar = _is_ar(ch) or ch == " "
        if cur_ar is None:
            cur, cur_ar = ch, ar
        elif ar == cur_ar:
            cur += ch
        else:
            runs.append((cur_ar, cur))
            cur, cur_ar = ch, ar
    if cur:
        runs.append((cur_ar, cur))
    return runs


def text_mixed(d, cx, y, s, size, bold=False, fill=INK):
    """Centred Arabic-first line; Latin/digit runs use the Latin font
    (the Arabic font has no Latin glyphs — drawing them with it gives
    tofu boxes). Runs are laid out right-to-left in logical order."""
    fa = f(AR_B if bold else AR, size)
    fl = f(LAT_B if bold else LAT, size)
    runs = _runs(s)
    widths = []
    for ar, chunk in runs:
        font = fa if ar else fl
        widths.append(font.getlength(chunk))
    x = cx + sum(widths) / 2
    for (ar, chunk), w in zip(runs, widths):
        font = fa if ar else fl
        d.text((x, y), chunk, font=font, fill=fill, anchor="ra",
               direction="rtl" if ar else "ltr",
               language="ar" if ar else "en")
        x -= w


def text_rtl(d, xy, s, font, fill=INK, anchor="ma"):
    # Pure-Arabic text (no Latin inside) — libraqm shapes it.
    d.text(xy, s, font=font, fill=fill, anchor=anchor,
           direction="rtl", language="ar")


def text_ltr(d, xy, s, font, fill=INK, anchor="ma"):
    d.text(xy, s, font=font, fill=fill, anchor=anchor)


def frame(step, title):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    # header band
    d.rectangle([0, 0, W, 64], fill=ACCENT)
    text_rtl(d, (W - 24, 10), "RliBook", f(LAT_B, 26), fill=WHITE, anchor="ra")
    text_ltr(d, (24, 14), "KOReader", f(LAT_B, 24), fill=WHITE, anchor="la")
    # step badge
    d.ellipse([W // 2 - 130, 84, W // 2 - 90, 124], fill=ACCENT)
    text_ltr(d, (W // 2 - 110, 88), str(step), f(LAT_B, 24), fill=WHITE, anchor="ma")
    text_rtl(d, (W // 2 - 78, 86), "من 4", f(AR, 24), fill=INK, anchor="la")
    # title (mixed Arabic/Latin-safe)
    text_mixed(d, W // 2, 140, title, 30, bold=True)
    return img, d


def caption(d, s):
    text_mixed(d, W // 2, 448, s, 22, fill=MUTED)


def device(d, x0=250, y0=190, w=300, h=240):
    """Simple e-reader outline; returns the inner screen box."""
    d.rounded_rectangle([x0, y0, x0 + w, y0 + h], radius=18, fill=WHITE,
                        outline=INK, width=3)
    d.rounded_rectangle([x0 + 14, y0 + 14, x0 + w - 14, y0 + h - 34],
                        radius=8, outline=CARD_EDGE, width=2)
    d.ellipse([x0 + w // 2 - 8, y0 + h - 26, x0 + w // 2 + 8, y0 + h - 10],
              outline=INK, width=2)
    return (x0 + 14, y0 + 14, x0 + w - 14, y0 + h - 34)


def book_icon(d, cx, cy, s=1.0):
    """Open-book glyph centred at (cx, cy), scaled by s."""
    w, h = int(120 * s), int(80 * s)
    x0, y0 = cx - w // 2, cy - h // 2
    d.polygon([(x0, y0), (cx, y0 + 14 * s), (x0 + w, y0), (x0 + w, y0 + h),
               (cx, y0 + h + 14 * s), (x0, y0 + h)], fill=ACCENT_LT,
              outline=INK, width=2)
    d.line([(cx, y0 + 14 * s), (cx, y0 + h + 14 * s)], fill=INK, width=2)
    for yy in (y0 + 22 * s, y0 + 38 * s, y0 + 54 * s):
        d.line([(x0 + 10 * s, yy), (cx - 8 * s, yy)], fill=ACCENT, width=2)
        d.line([(cx + 8 * s, yy), (x0 + w - 10 * s, yy)], fill=ACCENT, width=2)


def step1():
    img, d = frame(1, "افتح تطبيق KOReader")
    sx0, sy0, sx1, sy1 = device(d)
    book_icon(d, 400, 285, 1.15)
    text_rtl(d, (400, 350), "KOReader", f(LAT_B, 26), fill=ACCENT, anchor="ma")
    caption(d, "افتح KOReader على جهازك — من الشاشة الرئيسية أو من قائمة التطبيقات")
    return img


def step2():
    img, d = frame(2, "أضف كتالوج OPDS والصق الرابط")
    sx0, sy0, sx1, sy1 = device(d)
    # a catalog row with a + button, and a link field below
    d.rounded_rectangle([sx0 + 16, sy0 + 18, sx1 - 16, sy0 + 66], radius=8,
                        fill=BG, outline=CARD_EDGE, width=2)
    text_rtl(d, (sx1 - 30, sy0 + 26), "أضف كتالوجًا", f(AR_B, 20), anchor="ra")
    d.ellipse([sx0 + 26, sy0 + 28, sx0 + 54, sy0 + 56], fill=ACCENT)
    text_ltr(d, (sx0 + 40, sy0 + 26), "+", f(LAT_B, 26), fill=WHITE, anchor="ma")
    d.rounded_rectangle([sx0 + 16, sy0 + 82, sx1 - 16, sy0 + 130], radius=8,
                        fill=WHITE, outline=INK, width=2)
    text_ltr(d, (sx0 + 140, sy0 + 94), "rlibook.tech/k/…", f(LAT, 22),
             fill=INK, anchor="ma")
    text_rtl(d, (400, sy0 + 146), "الصق الرابط القصير هنا", f(AR, 20),
             fill=MUTED, anchor="ma")
    caption(d, "من KOReader: أضف كتالوج OPDS جديدًا والصق رابطك القصير")
    return img


def step3():
    img, d = frame(3, "افتح فهرس تيليجرام")
    sx0, sy0, sx1, sy1 = device(d, y0=200)
    # feed rows: newest first
    for i, (t, meta) in enumerate([
            ("كتب جديدة اليوم", "الأحدث أولًا"),
            ("رواية عربية", "EPUB"),
            ("كتاب في التاريخ", "PDF")]):
        y = sy0 + 16 + i * 52
        d.rounded_rectangle([sx0 + 16, y, sx1 - 16, y + 44], radius=8,
                            fill=BG if i == 0 else WHITE,
                            outline=CARD_EDGE, width=2)
        text_rtl(d, (sx1 - 28, y + 8), t, f(AR_B, 19), anchor="ra")
        if any(_is_ar(c) for c in meta):
            text_rtl(d, (sx0 + 28, y + 12), meta, f(AR, 16), fill=MUTED, anchor="la")
        else:
            text_ltr(d, (sx0 + 28, y + 12), meta, f(LAT, 16), fill=MUTED, anchor="la")
    caption(d, "افتح فهرس تيليجرام داخل KOReader وتصفّح الكتب")
    return img


def step4():
    img, d = frame(4, "نزّل الكتاب")
    sx0, sy0, sx1, sy1 = device(d)
    # book cover + download arrow
    d.rounded_rectangle([sx0 + 30, sy0 + 20, sx0 + 120, sy0 + 150], radius=6,
                        fill=ACCENT, outline=INK, width=2)
    text_rtl(d, (sx0 + 75, sy0 + 34), "غلاف", f(AR_B, 20), fill=WHITE, anchor="ma")
    text_rtl(d, (sx0 + 75, sy0 + 66), "الكتاب", f(AR_B, 20), fill=WHITE, anchor="ma")
    d.line([(sx0 + 46, sy0 + 108), (sx0 + 104, sy0 + 108)], fill=WHITE, width=3)
    d.line([(sx0 + 46, sy0 + 122), (sx0 + 104, sy0 + 122)], fill=WHITE, width=3)
    # big down arrow into a tray
    ax = sx0 + 205
    d.polygon([(ax - 14, sy0 + 30), (ax + 14, sy0 + 30), (ax + 14, sy0 + 88),
               (ax + 30, sy0 + 88), (ax, sy0 + 122), (ax - 30, sy0 + 88),
               (ax - 14, sy0 + 88)], fill=GOLD, outline=INK, width=2)
    d.line([(ax - 34, sy0 + 138), (ax + 34, sy0 + 138)], fill=INK, width=4)
    caption(d, "اضغط تنزيل على الكتاب الذي اخترته — ويصل إلى مكتبتك")
    return img


if __name__ == "__main__":
    import os
    outdir = "/home/hatch/workspace/tmp-fox/site-final/images/koreader"
    os.makedirs(outdir, exist_ok=True)
    for i, fn in enumerate((step1, step2, step3, step4), 1):
        img = fn()
        p = os.path.join(outdir, "step-%d.png" % i)
        img.save(p, optimize=True)
        print(p, img.size, os.path.getsize(p), "bytes")
