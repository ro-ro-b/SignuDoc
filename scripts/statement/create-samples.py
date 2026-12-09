"""Generate the two fictional statement PDFs before issuing the original.

Use reportlab (tested with 4.5.1) from the repository root:
python3 scripts/statement/create-samples.py
"""

from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas

ROOT = Path(__file__).resolve().parents[2]
SAMPLES = ROOT / "public" / "verify" / "statement" / "samples"
REFERENCE = "WCD-6EC6840492CA7742B149"
ISSUER = "Wattle Creek Demo Bank"

INK = HexColor("#152D25")
SECONDARY = HexColor("#435951")
MOSS = HexColor("#234E3E")
TINT = HexColor("#ECF4EE")
RULE = HexColor("#DAE3DE")
WHITE = HexColor("#FFFFFF")


def draw_statement(path, closing_balance):
    page = canvas.Canvas(str(path), pagesize=A4, invariant=True, pageCompression=0)
    page.setTitle(f"Fictional sample | {REFERENCE}")
    page.setAuthor(ISSUER)
    page.setSubject(REFERENCE)
    width, height = A4
    left, right = 49, width - 49

    def label(value, x, top, size=10, *, bold=False, colour=INK, align="left"):
        page.setFont("Helvetica-Bold" if bold else "Helvetica", size)
        page.setFillColor(colour)
        draw = page.drawRightString if align == "right" else page.drawString
        draw(x, height - top, value)

    def rectangle(x, top, w, h, fill, radius=0):
        page.setFillColor(fill)
        if radius:
            page.roundRect(x, height - top - h, w, h, radius, fill=1, stroke=0)
        else:
            page.rect(x, height - top - h, w, h, fill=1, stroke=0)

    def line(top):
        page.setStrokeColor(RULE)
        page.setLineWidth(0.65)
        page.line(left, height - top, right, height - top)

    rectangle(0, 0, width, 6, MOSS)
    rectangle(left, 44, 34, 34, MOSS, 7)
    label("W", left + 8, 68, 19, bold=True, colour=WHITE)
    label(ISSUER, left + 44, 65, 15, bold=True)
    rectangle(right - 105, 48, 105, 23, TINT, 5)
    label("Fictional sample", right - 93, 63, 10, bold=True, colour=MOSS)
    line(92)

    label("Account statement", left, 143, 32, bold=True)
    label("1 to 30 November 2026", left, 169, 12, colour=SECONDARY)
    label("Account holder", left, 219, 9, bold=True, colour=SECONDARY)
    label("Casey Sample", left, 238, 12, bold=True)
    label("Document reference", left + 241, 219, 9, bold=True, colour=SECONDARY)
    label(REFERENCE, left + 241, 238, 12, bold=True)

    rectangle(left, 266, right - left, 88, MOSS, 8)
    label("Closing balance", left + 19, 299, 11, colour=WHITE)
    label(closing_balance, right - 20, 324, 31, bold=True, colour=WHITE, align="right")

    label("Account activity", left, 407, 17, bold=True)
    rectangle(left, 425, right - left, 33, TINT, 4)
    label("Date", left + 12, 446, 9, bold=True, colour=MOSS)
    label("Description", left + 114, 446, 9, bold=True, colour=MOSS)
    label("Amount", right - 12, 446, 9, bold=True, colour=MOSS, align="right")

    rows = [
        ("01 Nov 2026", "Opening balance", "A$5,900.00"),
        ("12 Nov 2026", "Sample credit", "A$3,000.00"),
        ("21 Nov 2026", "Sample purchase", "-A$700.00"),
    ]
    for index, (date, description, amount) in enumerate(rows):
        top = 482 + index * 36
        label(date, left + 12, top, 10, colour=SECONDARY)
        label(description, left + 114, top, 10)
        label(amount, right - 12, top, 10, align="right")
        line(top + 14)

    line(733)
    label("Fictional sample for a SignuDoc verification demonstration.", left, 759, 10, bold=True)
    label("Contains invented details. No real bank or account is involved.", left, 777, 9, colour=SECONDARY)
    label("Page 1 of 1", right, 777, 9, colour=SECONDARY, align="right")
    page.save()


if __name__ == "__main__":
    SAMPLES.mkdir(parents=True, exist_ok=True)
    draw_statement(SAMPLES / "original.pdf", "A$8,200.00")
    draw_statement(SAMPLES / "changed.pdf", "A$82,000.00")
