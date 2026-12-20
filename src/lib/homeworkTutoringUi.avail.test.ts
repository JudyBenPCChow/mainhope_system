import { describe, expect, it } from "vitest"

import {
  afternoonAvailEntry,
  countReportedAvailDays,
  formatAvailCellLabel,
  formatAvailConfirmLabel,
  formatAvailClock,
  listReportedAvailLines,
  listRosterMonthDays,
  morningAvailEntry,
  patchTeacherAvail,
  type AllTeacherAvailability,
} from "@/lib/homeworkTutoringUi"

describe("功輔報更時段", () => {
  it("全節、上節、下節帶鐘面", () => {
    expect(formatAvailClock({ kind: "full" })).toBe("15:30–20:00")
    expect(formatAvailConfirmLabel({ kind: "full" })).toBe("全節 15:30–20:00")
    expect(formatAvailConfirmLabel(morningAvailEntry())).toBe("上節 15:30–17:00")
    expect(formatAvailConfirmLabel(afternoonAvailEntry())).toBe("下節 17:00–20:00")
    expect(formatAvailConfirmLabel({ kind: "custom", start: "16:00", end: "18:00" })).toBe("16:00–18:00")
    expect(formatAvailCellLabel({ kind: "full" })).toEqual({ short: "全節", clock: "15:30–20:00" })
  })

  it("寫入後再改另一日，不會蓋掉前一日", () => {
    const first = patchTeacherAvail({}, "t", { "1/5": { kind: "full" } })
    const second = patchTeacherAvail(first, "t", { "1/6": morningAvailEntry() })
    expect(second.t["1/5"]).toEqual({ kind: "full" })
    expect(second.t["1/6"]).toEqual(morningAvailEntry())
    const cleared = patchTeacherAvail(second, "t", { "1/5": null })
    expect(cleared.t["1/5"]).toBeUndefined()
    expect(countReportedAvailDays(cleared, "t", ["1/5", "1/6"])).toBe(1)
  })

  it("確認清單只列出已有時段的日子", () => {
    const days = listRosterMonthDays("2026-01", [{ date: "2026-01-01", label: "元旦" }])
    const avail: AllTeacherAvailability = {
      t: {
        "1/2": { kind: "full" },
        "1/5": afternoonAvailEntry(),
      },
    }
    expect(listReportedAvailLines(avail, "t", days).map((line) => `${line.day}${line.weekdayChar} ${line.label}`)).toEqual([
      "2五 全節 15:30–20:00",
      "5一 下節 17:00–20:00",
    ])
  })
})
