#!/usr/bin/env python3
# Regenerate from any directory: python path/to/generate-fixtures.py
# Requires ReportLab and Pillow. Original synthetic samples, licensed under MIT.
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.pagesizes import letter
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.pdfdoc import PDFPageLabel
from reportlab.pdfgen import canvas


ROOT = Path(__file__).resolve().parent


def pdf(name, title):
    document = canvas.Canvas(str(ROOT / name), pagesize=letter, invariant=1, pageCompression=1)
    document.setTitle(title)
    document.setAuthor("AI4S Literature Workbench synthetic fixtures")
    return document


def single_column():
    document = pdf("en-single-column.pdf", "Synthetic frost chamber measurements")
    document.addPageLabel(0, style=PDFPageLabel.ARABIC, start=1187)
    pages = [
        [
            [
                "The chamber recorded a brief “silver plateau” during refreezing.",
                "The film thickness was measured by interfero-",
                "metry at the midpoint of each cooling cycle.",
            ],
            ["A 3–7 minute delay separated the two thermal pulses."],
        ],
        [
            ["The control tiles were held at a constant surface temperature.", "Every tile was weighed twice."],
            ["Offset correction reduced drift in the empty chamber by twelve percent."],
        ],
        [
            ["Porous tiles retained a thin frost band after the fan stopped."],
            ["The final calibration used a dry glass coupon as the reference."],
        ],
    ]
    for label, paragraphs in enumerate(pages, 1187):
        document.setFont("Helvetica", 11)
        for index, lines in enumerate(paragraphs):
            for row, line in enumerate(lines):
                document.drawString(72, 724 - index * 64 - row * 14, line)
        document.setFont("Helvetica", 9)
        document.drawCentredString(306, 42, str(label))
        document.showPage()
    document.save()


def two_columns():
    document = pdf("en-two-column.pdf", "Synthetic salt migration in model gels")
    document.addPageLabel(0, style=PDFPageLabel.ARABIC, start=4, prefix="S")
    pages = [
        [
            ("Gel disks were cast in shallow wells.", "at the rim after two hours of drying."),
            ("Each batch used a single salt stock.", "Images were collected in reflected light."),
            ("", ""),
            ("A narrow band of crystals appeared", "The final rim measurement was blinded."),
        ],
        [
            ("Humidity varied by one unit per step.", "Median pore spacing remained constant"),
            ("The probe sat above the gel surface.", "when the salt gradient was reversed."),
            ("", ""),
            ("The lid limited thermal excursions.", "Airflow was held constant overnight."),
        ],
        [
            ("The second run used a thinner gel.", "Salt-free disks showed no bright rim"),
            ("All wells had matching diameters.", "in the final set of microscope images."),
            ("", ""),
            ("Each sample had its own blank well.", "The figure uses a common length scale."),
        ],
    ]
    for rows in pages:
        document.setFont("Helvetica", 11)
        # Draw in row order. A reader must recover the left column before the right.
        for row, (left, right) in enumerate(rows):
            y = 724 - row * 14
            if left:
                document.drawString(60, y, left)
            if right:
                document.drawString(330, y, right)
        document.showPage()
    document.save()


def chinese_cid():
    # The predefined UniGB-UCS2-H CMap and STSong-Light font are not embedded.
    pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
    document = pdf("zh-cid.pdf", "Synthetic Chinese journal pages")
    document.addPageLabel(0, style=PDFPageLabel.ARABIC, start=35)
    pages = [
        [
            ["本研究采用纸质模型记录心 力 衰 竭随访表的填写过程。", "所有数据均为虚构。"],
            ["在模拟随访中，研究人员先校对填", "写时间，再核对记录编号。"],
        ],
        [
            ["方法部分使用两组虚拟记录，分别标记为甲组和乙组。"],
            ["甲组的重复记录在第二轮核查时合并。"],
        ],
        [
            ["结果显示，统一表头后两组的缺项计数均下降。"],
            ["这一观察只用于检验文本定位流程。"],
        ],
    ]
    for paragraphs in pages:
        document.setFont("STSong-Light", 12)
        for index, lines in enumerate(paragraphs):
            for row, line in enumerate(lines):
                document.drawString(72, 724 - index * 66 - row * 16, line)
        document.showPage()
    document.save()


def scanned():
    document = pdf("scanned-image-only.pdf", "Synthetic raster-only pages")
    for page in range(1, 4):
        image = Image.new("RGB", (612, 792), "white")
        draw = ImageDraw.Draw(image)
        draw.text((72, 70), f"MODEL SEDIMENT LOG  /  {page}", fill="black", font=ImageFont.load_default(size=18))
        draw.multiline_text(
            (72, 118),
            "The settling vessel had a shallow blue reference line.\n"
            "Three photographs were taken before the lamp was moved.\n"
            "The log records the lamp position beside each image.",
            fill="black",
            font=ImageFont.load_default(size=14),
            spacing=8,
        )
        document.drawImage(ImageReader(image), 0, 0, width=612, height=792)
        document.showPage()
    document.save()


if __name__ == "__main__":
    single_column()
    two_columns()
    chinese_cid()
    scanned()
