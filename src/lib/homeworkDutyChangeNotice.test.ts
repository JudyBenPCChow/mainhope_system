import { describe, expect, it } from "vitest"

import {
  buildHomeworkDutyChangeEmails,
  type HomeworkDutySlot,
} from "@/lib/homeworkDutyChangeNotice"

const NOW = new Date("2026-12-20T06:00:00+08:00")

function slot(partial: Partial<HomeworkDutySlot> & Pick<HomeworkDutySlot, "teacherId" | "dutyDate" | "start" | "end">): HomeworkDutySlot {
  return {
    division: "中學部",
    ...partial,
  }
}

describe("buildHomeworkDutyChangeEmails", () => {
  it("marks a same-day time change and keeps unchanged days", () => {
    const before = [
      slot({ teacherId: "rain", dutyDate: "2026-12-05", start: "15:30", end: "20:00" }),
      slot({ teacherId: "rain", dutyDate: "2026-12-22", start: "18:00", end: "20:00" }),
    ]
    const after = [
      slot({ teacherId: "rain", dutyDate: "2026-12-05", start: "15:30", end: "20:00" }),
      slot({ teacherId: "rain", dutyDate: "2026-12-22", start: "17:45", end: "20:00" }),
    ]
    const emails = buildHomeworkDutyChangeEmails({
      yearMonth: "2026-12",
      before,
      after,
      now: NOW,
      teachers: [{ teacherId: "rain", displayName: "Rain Kwok", honorific: "Ms.", email: "rain@mainhope.edu.hk" }],
    })
    expect(emails).toHaveLength(1)
    expect(emails[0].subject).toBe("【更新】十二月功輔班當值更表更新（Ms.Rain Kwok).")
    expect(emails[0].to).toEqual(["rain@mainhope.edu.hk"])
    expect(emails[0].cc).toEqual([
      "526956762@qq.com",
      "markyu@mainhope.edu.hk",
      "cfan@mainhope.edu.hk",
    ])
    expect(emails[0].text).toContain("12月5日 15:30\u201320:00\u3000中學部（已完成）")
    expect(emails[0].text).toContain("12月22日 17:45\u201320:00\u3000中學部 *修改︰由18:00-20:00 修改至 17:45-20:00")
    expect(emails[0].text).not.toContain("*新增")
  })

  it("does not mail a room-only or unchanged roster", () => {
    const rows = [slot({ teacherId: "liam", dutyDate: "2026-12-22", start: "15:30", end: "20:00", division: "小學部" })]
    expect(buildHomeworkDutyChangeEmails({
      yearMonth: "2026-12",
      before: rows,
      after: rows,
      now: NOW,
      teachers: [],
    })).toEqual([])
  })

  it("sends a cancellation to the three admin addresses when the teacher has no email", () => {
    const emails = buildHomeworkDutyChangeEmails({
      yearMonth: "2026-12",
      before: [slot({ teacherId: "liam", dutyDate: "2026-12-22", start: "15:30", end: "20:00" })],
      after: [],
      now: NOW,
      teachers: [{ teacherId: "liam", displayName: "Liam Lai", honorific: "Mr.", email: null }],
    })
    expect(emails[0].missingEmail).toBe(true)
    expect(emails[0].to).toEqual([
      "526956762@qq.com",
      "markyu@mainhope.edu.hk",
      "cfan@mainhope.edu.hk",
    ])
    expect(emails[0].cc).toEqual([])
    expect(emails[0].text).toContain("12月22日 15:30\u201320:00\u3000中學部 *取消")
  })
})
