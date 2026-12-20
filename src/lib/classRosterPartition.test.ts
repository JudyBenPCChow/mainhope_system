import { describe, expect, it } from "vitest"

import { partitionClassRoster } from "./classRosterPartition"

describe("partitionClassRoster", () => {
 it("keeps active, leave and dropped-subject rows on the current roster", () => {
  const rows = [
   { status: "就讀中", fullName: "甲" },
   { status: "休學", fullName: "乙" },
   { status: "退選", fullName: "丙" },
   { status: "已退讀", fullName: "丁", withdrawEffectiveDate: "2026-09-01" },
  ]
  const { current, former } = partitionClassRoster(rows)
  expect(current.map((row) => row.fullName)).toEqual(["甲", "乙", "丙"])
  expect(former.map((row) => row.fullName)).toEqual(["丁"])
 })

 it("sorts former students by withdraw date, then enroll date, newest first", () => {
  const rows = [
   {
    status: "已退讀",
    fullName: "早退",
    enrollDate: "2026-09-01",
    withdrawEffectiveDate: "2026-10-01",
   },
   {
    status: "已退讀",
    fullName: "近退",
    enrollDate: "2026-09-01",
    withdrawEffectiveDate: "2026-11-01",
   },
   {
    status: "已退讀",
    fullName: "同日較早報讀",
    enrollDate: "2026-08-01",
    withdrawEffectiveDate: "2026-11-01",
   },
   { status: "已退讀", fullName: "無退讀日", enrollDate: "2026-12-01", withdrawEffectiveDate: null },
  ]
  expect(partitionClassRoster(rows).former.map((row) => row.fullName)).toEqual([
   "近退",
   "同日較早報讀",
   "早退",
   "無退讀日",
  ])
 })
})