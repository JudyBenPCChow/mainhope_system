import { describe, expect, it } from "vitest"

import { formatWithdrawAttendanceKeepDescription } from "@/lib/enrollmentAttendanceConfirm"
import type { AttendanceLifecycleHit } from "@/services/attendanceLifecycleQueries"

function hit(status: string): AttendanceLifecycleHit {
 return {
  id: "a1",
  studentId: "stu-1",
  classId: "class-1",
  scheduleId: "sched-1",
  attendanceDate: "2026-11-22",
  status,
  updatedAt: null,
  studentName: "張卓勤",
 }
}

describe("formatWithdrawAttendanceKeepDescription", () => {
 it("寫明預設保留，並標出計入已扣堂數", () => {
  const text = formatWithdrawAttendanceKeepDescription([hit("現場")])
  expect(text).toContain("退讀預設保留")
  expect(text).toContain("2026-11-22 · 現場（計入已扣堂數）")
  expect(text).toContain("已繳堂數不會自動退回")
  expect(text).not.toContain("失去補堂資格")
 })

 it("不扣堂的點名不寫成會計入已扣堂數", () => {
  const text = formatWithdrawAttendanceKeepDescription([hit("事假")])
  expect(text).toContain("2026-11-22 · 事假（不計入已扣堂數）")
 })
})
