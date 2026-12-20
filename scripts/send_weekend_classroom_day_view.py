#!/usr/bin/env python3
"""逢星期五 14:13 寄出緊接星期六、日的課室日視圖（A3 直式）。

  python3 scripts/send_weekend_classroom_day_view.py --dry-run --send-day 2026-12-18
  python3 scripts/send_weekend_classroom_day_view.py --scheduled
"""

from __future__ import annotations

import argparse
import base64
import importlib.util
import json
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

TO = ["526956762@qq.com", "cfan@mainhope.edu.hk"]
DEFAULT_FROM = "明學教育 <noreply@mainhope.edu.hk>"
JOB = "weekend-classroom-day-view"
WEEKDAY = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"]
SHORT_WEEKDAY = ["一", "二", "三", "四", "五", "六", "日"]
ROOMS = ["17D", "17E", "山案座", "矩尺座", "英仙座"]
SLOTS = [
    ["09:00", "10:15"],
    ["10:15", "11:30"],
    ["11:30", "12:45"],
    ["12:45", "14:00"],
    ["14:00", "15:15"],
    ["15:15", "16:30"],
    ["16:30", "17:45"],
    ["17:45", "19:00"],
    ["19:00", "20:15"],
    ["20:15", "21:30"],
]


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"無法載入 {path.name}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def hk_now() -> datetime:
    return datetime.now(ZoneInfo("Asia/Hong_Kong"))


def zh_day(value: date) -> str:
    return f"{value.month}月{value.day}日（{WEEKDAY[value.weekday()]}）"


def next_friday(sent_on: date) -> date:
    for add in range(1, 8):
        candidate = sent_on + timedelta(days=add)
        if candidate.weekday() == 4:
            return candidate
    return sent_on + timedelta(days=7)


def weekend_dates(friday: date) -> tuple[date, date]:
    return friday + timedelta(days=1), friday + timedelta(days=2)


def within_window(now: datetime) -> bool:
    minutes = now.hour * 60 + now.minute
    return 14 * 60 + 13 <= minutes <= 15 * 60 + 13


def day_sql(start: date, end: date) -> str:
    if start.isoformat() != str(start) or end.isoformat() != str(end):
        raise SystemExit("日期格式不正確")
    return f"""
select
  s.scheduled_date::text as scheduled_date,
  coalesce(c.class_kind, '') as class_kind,
  coalesce(c.course_code_full, '') as course_code_full,
  left(s.end_time::text, 5) as end_time,
  coalesce(c.grade::text, '') as grade,
  coalesce(s.is_extra_lesson, false) as is_extra_lesson,
  coalesce(s.remarks, '') as remarks,
  coalesce(cr.name, '') as room_name,
  coalesce(c.section_code, '') as section_code,
  left(s.start_time::text, 5) as start_time,
  coalesce(s.status, '') as status,
  coalesce(c.subject, '') as subject,
  coalesce(nullif(btrim(t.english_name), ''), nullif(btrim(t.full_name), ''), '') as teacher
from public.schedules s
join public.classes c on c.id = s.class_id
left join public.classrooms cr on cr.id = s.classroom_id
left join public.teachers t on t.id = s.teacher_id
where s.scheduled_date between date '{start.isoformat()}' and date '{end.isoformat()}'
  and coalesce(cr.name, '') <> ''
  and coalesce(t.full_name, '') not ilike '%test%'
  and coalesce(t.english_name, '') not ilike '%test%'
  and coalesce(c.course_code_full, '') not ilike '%test%'
  and coalesce(c.subject, '') not ilike '%test%'
order by s.scheduled_date, s.start_time, cr.name
"""


def as_bool(value: object) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"true", "t", "1"}


def payload_for(day: date, rows: list[dict]) -> dict:
    rooms = list(ROOMS)
    seen = set(rooms)
    schedules = []
    for row in rows:
        if str(row.get("scheduled_date") or "")[:10] != day.isoformat():
            continue
        room = str(row.get("room_name") or "").strip()
        if room and room not in seen:
            rooms.append(room)
            seen.add(room)
        schedules.append({
            "class_kind": row.get("class_kind") or "",
            "course_code_full": row.get("course_code_full") or "",
            "end_time": str(row.get("end_time") or "")[:5],
            "grade": row.get("grade") or "",
            "is_extra_lesson": as_bool(row.get("is_extra_lesson")),
            "remarks": row.get("remarks") or "",
            "room_name": room,
            "section_code": row.get("section_code") or "",
            "start_time": str(row.get("start_time") or "")[:5],
            "status": row.get("status") or "",
            "subject": row.get("subject") or "",
            "teacher": row.get("teacher") or "",
        })
    return {
        "date": day.isoformat(),
        "weekday": SHORT_WEEKDAY[day.weekday()],
        "note": "",
        "rooms": rooms,
        "slots": SLOTS,
        "schedules": schedules,
    }


def email_text(saturday: date, sunday: date, sent_on: date) -> str:
    nxt = next_friday(sent_on)
    return "\n".join([
        "前台／行政同事︰",
        "",
        f"附件為{zh_day(saturday)}及{zh_day(sunday)}的課室日視圖（A3 直式）。資料以寄出當下的排程為準。已排除取消堂。",
        "",
        f"下次發送日期：{nxt.year}年{nxt.month}月{nxt.day}日（星期五）下午2:13",
        "本電郵自動於逢星期五下午2:13產生，涵蓋緊接的星期六及星期日。",
        "",
        "(以上乃系統發出之提醒，切勿回覆本電郵）",
    ])


def read_mail_key() -> tuple[str, str]:
    export = load_module(
        "export_monthly_new_enrollment_report",
        SCRIPTS / "export_monthly_new_enrollment_report.py",
    )
    # 沿用既有讀法：環境變數優先，否則 .env.mail。不要把金鑰印出。
    api_key = os.environ.get("RESEND_API_KEY", "").strip()
    from_addr = os.environ.get("RESEND_FROM", "").strip() or DEFAULT_FROM
    env_file = ROOT / ".env.mail"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            text = line.strip()
            if not text or text.startswith("#") or "=" not in text:
                continue
            key, value = text.split("=", 1)
            value = value.strip().strip('"').strip("'")
            if key.strip() == "RESEND_API_KEY" and not api_key:
                api_key = value
            if key.strip() == "RESEND_FROM" and os.environ.get("RESEND_FROM", "").strip() == "":
                from_addr = value or from_addr
    del export
    return api_key, from_addr


def sql_literal(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_@.+-]{1,200}", value):
        raise SystemExit(f"拒絕寫入寄出紀錄：{value}")
    return "'" + value.replace("'", "''") + "'"


def claim_send(run_sql, day: str, recipient: str) -> str:
    rows = run_sql(
        "select public.claim_scheduled_email_send("
        f"{sql_literal(JOB)}, {sql_literal(day)}::date, {sql_literal(recipient)}) as action"
    )
    if not rows:
        raise SystemExit("寄出紀錄沒有回應")
    action = str(rows[0].get("action") or "")
    if action not in ("send", "skip"):
        raise SystemExit(f"寄出紀錄回應無法辨識：{action}")
    return action


def finish_send(run_sql, day: str, recipient: str, ok: bool, resend_id: str, error: str) -> None:
    flag = "true" if ok else "false"
    resend_sql = "null" if not resend_id else sql_literal(resend_id)
    error_sql = "null" if not error else "$mh$" + error.replace("$mh$", "")[:500] + "$mh$"
    run_sql(
        "select public.finish_scheduled_email_send("
        f"{sql_literal(JOB)}, {sql_literal(day)}::date, {sql_literal(recipient)}, {flag}, "
        f"{resend_sql}, {error_sql})"
    )


def send_email(*, api_key: str, from_addr: str, subject: str, text: str, pdfs: list[Path]) -> str:
    body = {
        "from": from_addr,
        "to": TO,
        "subject": subject,
        "text": text,
        "attachments": [
            {"filename": pdf.name, "content": base64.b64encode(pdf.read_bytes()).decode("ascii")}
            for pdf in pdfs
        ],
    }
    request = urllib.request.Request(
        "https://api.resend.com/emails",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "mainhope-weekend-classroom-day-view",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        raise SystemExit(f"寄信失敗（{exc.code}）：{detail[:300]}") from exc
    return str(payload.get("id") or "")


def main() -> None:
    parser = argparse.ArgumentParser(description="寄出星期六及星期日課室日視圖")
    parser.add_argument("--send-day", default=None, help="香港星期五 YYYY-MM-DD")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--scheduled", action="store_true")
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--workdir", type=Path, default=None)
    args = parser.parse_args()

    now = hk_now()
    send_day = date.fromisoformat(args.send_day) if args.send_day else now.date()
    if args.send_day and not args.force and not args.dry_run and send_day != now.date():
        print(f"已過香港當日（發送日 {send_day.isoformat()}，今日 {now.date().isoformat()}），不寄出")
        return
    if not args.force and send_day.weekday() != 4:
        print("不是星期五，不寄出")
        return
    if args.scheduled and not args.force and not within_window(now):
        print("不在香港 14:13–15:13，不寄出")
        return

    saturday, sunday = weekend_dates(send_day)
    export = load_module(
        "export_monthly_new_enrollment_report",
        SCRIPTS / "export_monthly_new_enrollment_report.py",
    )
    rows = export.run_sql(day_sql(saturday, sunday))
    pdf_mod = load_module("generate_classroom_day_view_pdf", SCRIPTS / "generate_classroom_day_view_pdf.py")
    font = load_module("cjk_pdf_font", SCRIPTS / "cjk_pdf_font.py").ensure_cjk_font()
    work = args.workdir or (ROOT / "docs" / "generated" / "print")
    work.mkdir(parents=True, exist_ok=True)
    pdfs: list[Path] = []
    for day in (saturday, sunday):
        data = payload_for(day, rows)
        json_path = work / f"{day.isoformat()}_classroom_day.json"
        pdf_path = work / f"{day.isoformat()}_classroom_day_view_A3.pdf"
        json_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        pdf_mod.build_day_view_a3(data, pdf_path, font)
        pdfs.append(pdf_path)
        print(f"{day.isoformat()} 堂數 {len(data['schedules'])} PDF {pdf_path}")

    subject = f"【系統報告】週末課室日視圖（{saturday.month}月{saturday.day}日、{sunday.month}月{sunday.day}日）"
    body = email_text(saturday, sunday, send_day)
    print(subject)
    print(body)
    if args.dry_run:
        print("dry_run：未寄出")
        return

    api_key, from_addr = read_mail_key()
    if not api_key:
        raise SystemExit("未設定 RESEND_API_KEY，無法寄出。")
    day = send_day.isoformat()
    if not args.force:
        actions = [claim_send(export.run_sql, day, recipient) for recipient in TO]
        if all(action == "skip" for action in actions):
            print("已寄出，跳過")
            return
    try:
        resend_id = send_email(
            api_key=api_key,
            from_addr=from_addr,
            subject=subject,
            text=body,
            pdfs=pdfs,
        )
    except SystemExit as exc:
        if not args.force:
            for recipient in TO:
                finish_send(export.run_sql, day, recipient, False, "", str(exc)[:500])
        raise
    if not args.force:
        for recipient in TO:
            finish_send(export.run_sql, day, recipient, True, resend_id, "")
    print(f"已寄出 {JOB} {resend_id}")
    print(f"收件 {', '.join(TO)}")


if __name__ == "__main__":
    main()
