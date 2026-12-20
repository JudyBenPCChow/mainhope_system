#!/usr/bin/env python3
"""Generate classroom day-view (A3) and per-room usage list (A4) PDFs.

  python3 scripts/generate_classroom_day_view_pdf.py \\
    --data docs/generated/print/2026-10-25_classroom_day.json
"""

from __future__ import annotations

import argparse
import json
import re
from html import escape
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FONT_FILE = ROOT / "scripts" / ".fonts" / "PMingLiU.ttf"
DEFAULT_DATA = ROOT / "docs" / "generated" / "print" / "2026-10-25_classroom_day.json"

ROOM_COLORS = {
    "17D": "#e8f5e9",
    "17E": "#e3f2fd",
    "山案座": "#e8f5e9",
    "矩尺座": "#e3f2fd",
    "英仙座": "#fff3e0",
}

# 科目目錄（長的優先），用以從私人課程班名剝離學生姓名
_PRIVATE_SUBJECT_TOKENS = sorted(
    {
        "數學延伸部分（單元一 M1）",
        "數學延伸部分（單元二 M2）",
        "資訊及通訊科技 (ICT)",
        "企業、會計與財務概論",
        "健康管理與社會關懷",
        "數學（必修部份）",
        "設計與應用科技",
        "旅遊與款待",
        "中國語文",
        "英國語文",
        "綜合科學",
        "中國歷史",
        "中國文學",
        "視覺藝術",
        "功課輔導",
        "物理",
        "音樂",
        "體育",
        "經濟",
        "地理",
        "歷史",
        "生物",
        "化學",
        "數學",
        "中文",
        "英文",
        "科學",
        "中史",
        "文學",
        "視藝",
        "功輔",
        "企會財",
        "健管",
        "旅款",
        "設計",
        "ICT",
        "CRE",
        "M1",
        "M2",
    },
    key=len,
    reverse=True,
)


def grade_label(raw: str | None) -> str:
    if not raw:
        return ""
    # "{中六}" or "{中四,中五,中六}"
    inner = raw.strip().strip("{}")
    parts = [p.strip() for p in inner.split(",") if p.strip()]
    if not parts:
        return ""
    if len(parts) == 1:
        return parts[0]
    return "、".join(parts)


def private_subject_display(subject: str) -> str:
    """班名「學生名＋科目＋一對一／二」→ 只保留「科目一對一／二」。"""
    s = (subject or "").strip()
    m = re.search(r"(一對一|一對二|單對單)$", s)
    if not m:
        return s
    suffix = m.group(1)
    body = s[: m.start()]
    for token in _PRIVATE_SUBJECT_TOKENS:
        if body.endswith(token):
            return f"{token}{suffix}"
    # 後備：只剝 2–3 字中文名（避免吃掉科目首字）
    body2 = re.sub(
        r"^[\u4e00-\u9fff]{2,3}(?:＋[\u4e00-\u9fff]{2,3})*",
        "",
        body,
    ).strip()
    return f"{body2}{suffix}" if body2 else suffix


def cell_label(row: dict) -> tuple[str, str]:
    """Return (main, sub) lines for a schedule cell."""
    kind = row.get("class_kind") or ""
    subject = (row.get("subject") or "").strip()
    teacher = (row.get("teacher") or "").strip()
    code = (row.get("course_code_full") or "").strip()
    section = (row.get("section_code") or "").strip()
    grade = grade_label(row.get("grade"))
    status = (row.get("status") or "").strip()
    extra = bool(row.get("is_extra_lesson"))
    remarks = row.get("remarks") or ""

    tags: list[str] = []
    if status and status not in ("正常",):
        tags.append(status)
    if extra:
        tags.append("補回")
    if "makeup_of=" in remarks:
        m = re.search(r"補回\s*(\d{4}-\d{2}-\d{2})", remarks)
        if m:
            tags.append(f"補回 {m.group(1)[5:].replace('-', '/')}")

    tag_s = f"（{'／'.join(tags)}）" if tags else ""

    if kind == "private":
        main = f"{private_subject_display(subject)}{tag_s}"
        sub = teacher
        return main, sub

    # group
    sec = f"（{section}）" if section else ""
    if grade:
        main = f"{grade}{subject}{sec}{tag_s}"
    else:
        main = f"{subject}{sec}{tag_s}"
    sub_bits = [teacher]
    if code:
        # shorten 2627-XXXX-A → XXXX-A for grid
        short = code.replace("2627-", "")
        sub_bits.append(short)
    return main, " · ".join(b for b in sub_bits if b)


def occupancy_map(data: dict) -> dict[str, dict[str, list[dict]]]:
    """room -> start_time -> list of active schedules starting at that slot."""
    out: dict[str, dict[str, list[dict]]] = {r: {} for r in data["rooms"]}
    for row in data["schedules"]:
        if (row.get("status") or "") == "取消":
            continue
        room = row["room_name"]
        st = left5(row["start_time"])
        out.setdefault(room, {}).setdefault(st, []).append(row)
    return out


def left5(t: str) -> str:
    return (t or "")[:5]


def build_day_view_a3(data: dict, output: Path, font_path: Path) -> None:
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_CENTER, TA_LEFT
    from reportlab.lib.pagesizes import A3
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import mm
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    pdfmetrics.registerFont(TTFont("PMingLiU", str(font_path)))
    font = "PMingLiU"
    page = A3  # 直式

    styles = getSampleStyleSheet()
    title = ParagraphStyle(
        "T",
        parent=styles["Normal"],
        fontName=font,
        fontSize=16,
        leading=20,
        alignment=TA_CENTER,
        spaceAfter=2,
    )
    sub = ParagraphStyle(
        "S",
        parent=styles["Normal"],
        fontName=font,
        fontSize=9,
        leading=12,
        alignment=TA_CENTER,
        textColor=colors.HexColor("#555555"),
        spaceAfter=8,
    )
    head = ParagraphStyle(
        "H",
        parent=styles["Normal"],
        fontName=font,
        fontSize=9.5,
        leading=12,
        alignment=TA_CENTER,
        textColor=colors.black,
    )
    time_st = ParagraphStyle(
        "TM",
        parent=styles["Normal"],
        fontName=font,
        fontSize=8,
        leading=10,
        alignment=TA_CENTER,
    )
    cell_main = ParagraphStyle(
        "CM",
        parent=styles["Normal"],
        fontName=font,
        fontSize=7.5,
        leading=9.5,
        alignment=TA_LEFT,
    )
    empty_st = ParagraphStyle(
        "E",
        parent=styles["Normal"],
        fontName=font,
        fontSize=7.5,
        leading=9,
        alignment=TA_CENTER,
        textColor=colors.HexColor("#bbbbbb"),
    )

    rooms: list[str] = data["rooms"]
    slots: list[list[str]] = data["slots"]
    occ = occupancy_map(data)

    # Drop trailing empty evening slots (all rooms empty for that start)
    visible_slots = []
    for a, b in slots:
        if any(occ.get(r, {}).get(a) for r in rooms) or a < "19:00":
            visible_slots.append((a, b))

    header = [Paragraph("時段", head)] + [Paragraph(escape(r), head) for r in rooms]
    table_data = [header]

    for a, b in visible_slots:
        row_cells = [Paragraph(f"{a}<br/>{b}", time_st)]
        for room in rooms:
            items = occ.get(room, {}).get(a, [])
            if not items:
                row_cells.append(Paragraph("—", empty_st))
                continue
            parts = []
            for it in items:
                main, sub_line = cell_label(it)
                parts.append(
                    f"<b>{escape(main)}</b><br/>"
                    f"<font size='6.5' color='#444444'>{escape(sub_line)}</font>"
                )
            row_cells.append(Paragraph("<br/>".join(parts), cell_main))
        table_data.append(row_cells)

    page_w, _page_h = page
    margin = 10 * mm
    usable_w = page_w - 2 * margin
    time_w = 18 * mm
    room_w = (usable_w - time_w) / len(rooms)
    col_widths = [time_w] + [room_w] * len(rooms)

    tbl = Table(table_data, colWidths=col_widths, repeatRows=1)
    style_cmds = [
        ("FONTNAME", (0, 0), (-1, -1), font),
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e8ecf1")),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.black),
        ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#9aa8b8")),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 3),
        ("RIGHTPADDING", (0, 0), (-1, -1), 3),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
        ("BACKGROUND", (0, 1), (0, -1), colors.HexColor("#f0f3f7")),
        ("ROWBACKGROUNDS", (1, 1), (-1, -1), [colors.white, colors.HexColor("#fafbfc")]),
    ]
    # 各課室欄表頭淺色底＋黑字，避免深色底看不清名稱
    for i, room in enumerate(rooms, start=1):
        tint = ROOM_COLORS.get(room, "#e8ecf1")
        style_cmds.append(("BACKGROUND", (i, 0), (i, 0), colors.HexColor(tint)))
        style_cmds.append(("TEXTCOLOR", (i, 0), (i, 0), colors.black))
    tbl.setStyle(TableStyle(style_cmds))

    output.parent.mkdir(parents=True, exist_ok=True)
    doc = SimpleDocTemplate(
        str(output),
        pagesize=page,
        leftMargin=margin,
        rightMargin=margin,
        topMargin=10 * mm,
        bottomMargin=10 * mm,
        title=f"課室日視圖 {data['date']}",
        author="明學教育",
    )
    story = [
        Paragraph("明學教育｜課室日視圖（A3 直式）", title),
        Paragraph(
            f"{data['date']}（{data.get('weekday', '')}）　｜　"
            f"課室：{'、'.join(rooms)}　｜　已排除取消堂　｜　production",
            sub,
        ),
        tbl,
    ]
    note = str(data.get("note") or "").strip()
    if note:
        story.append(Spacer(1, 6))
        story.append(
            Paragraph(
                escape(note),
                ParagraphStyle(
                    "N",
                    parent=styles["Normal"],
                    fontName=font,
                    fontSize=8,
                    leading=11,
                    textColor=colors.HexColor("#555555"),
                ),
            )
        )
    doc.build(story)


def build_room_list_a4(data: dict, output: Path, font_path: Path) -> None:
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_CENTER, TA_LEFT
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import mm
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Table, TableStyle

    pdfmetrics.registerFont(TTFont("PMingLiU", str(font_path)))
    font = "PMingLiU"

    styles = getSampleStyleSheet()
    title = ParagraphStyle(
        "T",
        parent=styles["Normal"],
        fontName=font,
        fontSize=16,
        leading=20,
        alignment=TA_CENTER,
        spaceAfter=2,
    )
    sub = ParagraphStyle(
        "S",
        parent=styles["Normal"],
        fontName=font,
        fontSize=9.5,
        leading=12,
        alignment=TA_CENTER,
        textColor=colors.HexColor("#555555"),
        spaceAfter=6,
    )
    room_h = ParagraphStyle(
        "RH",
        parent=styles["Normal"],
        fontName=font,
        fontSize=18,
        leading=24,
        alignment=TA_CENTER,
        spaceBefore=4,
        spaceAfter=10,
        textColor=colors.HexColor("#1f3a5f"),
    )
    cell = ParagraphStyle(
        "C",
        parent=styles["Normal"],
        fontName=font,
        fontSize=10,
        leading=14,
        alignment=TA_LEFT,
    )
    cell_c = ParagraphStyle(
        "CC",
        parent=cell,
        alignment=TA_CENTER,
    )
    empty_note = ParagraphStyle(
        "EN",
        parent=styles["Normal"],
        fontName=font,
        fontSize=11,
        leading=15,
        alignment=TA_CENTER,
        textColor=colors.HexColor("#777777"),
        spaceAfter=4,
    )

    rooms: list[str] = data["rooms"]
    by_room: dict[str, list[dict]] = {r: [] for r in rooms}
    for row in data["schedules"]:
        if (row.get("status") or "") == "取消":
            continue
        by_room.setdefault(row["room_name"], []).append(row)

    output.parent.mkdir(parents=True, exist_ok=True)
    doc = SimpleDocTemplate(
        str(output),
        pagesize=A4,
        leftMargin=14 * mm,
        rightMargin=14 * mm,
        topMargin=14 * mm,
        bottomMargin=14 * mm,
        title=f"課室用房列表 {data['date']}",
        author="明學教育",
    )

    page_w = A4[0]
    usable = page_w - 28 * mm
    col_w = [30 * mm, 80 * mm, 34 * mm, usable - 30 * mm - 80 * mm - 34 * mm]

    story: list = []
    for idx, room in enumerate(rooms):
        if idx > 0:
            story.append(PageBreak())

        story.append(Paragraph("明學教育｜課室用房列表（A4）", title))
        story.append(
            Paragraph(
                f"{data['date']}（{data.get('weekday', '')}）　｜　已排除取消堂　｜　production",
                sub,
            )
        )
        story.append(Paragraph(escape(room), room_h))

        rows = by_room.get(room, [])
        if not rows:
            story.append(Paragraph("本日無排程", empty_note))
            continue

        table_rows = [
            [
                Paragraph("<b>時段</b>", cell_c),
                Paragraph("<b>班別／課堂</b>", cell_c),
                Paragraph("<b>老師</b>", cell_c),
                Paragraph("<b>備註</b>", cell_c),
            ]
        ]
        for r in rows:
            st, et = left5(r["start_time"]), left5(r["end_time"])
            main, _sub = cell_label(r)
            code = (r.get("course_code_full") or "").strip()
            class_line = escape(main)
            if code:
                class_line += f"<br/><font size='8.5' color='#666666'>{escape(code)}</font>"
            notes = []
            if (r.get("status") or "") not in ("", "正常"):
                notes.append(r["status"])
            if r.get("is_extra_lesson"):
                rem = r.get("remarks") or ""
                m = re.search(r"補回\s*(\d{4}-\d{2}-\d{2})", rem)
                notes.append(f"補回 {m.group(1)}" if m else "補回")
            if r.get("class_kind") == "private":
                notes.append("私人課程")
            table_rows.append(
                [
                    Paragraph(f"{st}–{et}", cell_c),
                    Paragraph(class_line, cell),
                    Paragraph(escape(r.get("teacher") or "—"), cell_c),
                    Paragraph(escape("；".join(notes) if notes else "—"), cell_c),
                ]
            )

        t = Table(table_rows, colWidths=col_w, repeatRows=1)
        t.setStyle(
            TableStyle(
                [
                    ("FONTNAME", (0, 0), (-1, -1), font),
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e8ecf1")),
                    ("TEXTCOLOR", (0, 0), (-1, 0), colors.black),
                    ("ROWBACKGROUNDS", (0, 1), (-1, -1), [
                        colors.HexColor(ROOM_COLORS.get(room, "#f7f9fc")),
                        colors.white,
                    ]),
                    ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#c5ced9")),
                    ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                    ("LEFTPADDING", (0, 0), (-1, -1), 5),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 5),
                    ("TOPPADDING", (0, 0), (-1, -1), 5),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
                ]
            )
        )
        story.append(t)

    doc.build(story)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=DEFAULT_DATA)
    ap.add_argument(
        "--out-dir",
        type=Path,
        default=ROOT / "docs" / "generated" / "print",
    )
    ap.add_argument("--open", action="store_true", help="macOS open PDFs after build")
    args = ap.parse_args()

    if not FONT_FILE.exists():
        raise SystemExit(f"缺少中文字型：{FONT_FILE}")

    data = json.loads(args.data.read_text(encoding="utf-8"))
    date = data["date"]
    out_dir: Path = args.out_dir
    a3 = out_dir / f"{date}_classroom_day_view_A3.pdf"
    a4 = out_dir / f"{date}_classroom_usage_A4.pdf"

    build_day_view_a3(data, a3, FONT_FILE)
    build_room_list_a4(data, a4, FONT_FILE)
    print(a3)
    print(a4)

    if args.open:
        import subprocess

        subprocess.run(["open", str(a3), str(a4)], check=False)


if __name__ == "__main__":
    main()
