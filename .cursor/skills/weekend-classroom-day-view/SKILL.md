---
name: weekend-classroom-day-view
description: >-
  逢星期五香港 14:13 自動寄出緊接星期六、日的課室日視圖（A3 直式）給 Sophie Yu 與 Christine Fan。
  Use when the user asks 週末日視圖、星期五日視圖寄出了沒有、重出週末課室日視圖。
---

# 週末課室日視圖（自動電郵）

逢星期五香港時間 **14:13** 寄出一封。附件是緊接的星期六、星期日各一份 A3 直式課室日視圖。14:23、14:43 只補寄；同一星期五已寄出則跳過。

收件 To：`526956762@qq.com`（Sophie Yu）、`cfan@mainhope.edu.hk`（Christine Fan）。不要寄 `sophie@mainhope.edu.hk`（曾穎）。發件人 `noreply@mainhope.edu.hk`。

排程：`pg_cron` → Edge `weekend-classroom-day-view` → GitHub Actions `.github/workflows/weekend-classroom-day-view.yml` → `scripts/send_weekend_classroom_day_view.py`。

問寄出了沒有：查 `scheduled_email_sends`，`job_key = weekend-classroom-day-view`，`target_date` 為該星期五。不要為了回答而重寄。

使用者明講重出或補寄時才跑：

```bash
python3 scripts/send_weekend_classroom_day_view.py --send-day YYYY-MM-DD --force
```

未說寄出就加 `--dry-run`。不是星期五要加 `--force`。
