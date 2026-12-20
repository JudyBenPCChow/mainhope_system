import { describe, expect, it } from "vitest"

import {
 groupMakeupRowsByStudent,
 isSingleSlotMakeupOnCard,
 makeupScheduleIdsOnCard,
 writeScheduleIdsForRollCallRow,
} from "@/lib/rollCallMakeupSlots"

const first = "slot-1"
const second = "slot-2"
const card = [first, second]

describe("rollCallMakeupSlots", () => {
 it("同一人兩節都有調堂時，依卡片順序兩節都留", () => {
  const rows = [
   { studentId: "lee", makeupScheduleId: second, fullName: "李柚君" },
   { studentId: "lee", makeupScheduleId: first, fullName: "李柚君" },
   { studentId: "poon", makeupScheduleId: first, fullName: "潘子翹" },
  ]
  expect(makeupScheduleIdsOnCard(rows, "lee", card)).toEqual([first, second])
  const grouped = groupMakeupRowsByStudent(rows, card)
  expect(grouped).toHaveLength(2)
  expect(grouped[0]).toMatchObject({
   studentId: "lee",
   makeupScheduleId: first,
   makeupScheduleIds: [first, second],
  })
  expect(grouped[1]?.makeupScheduleIds).toEqual([first])
 })

 it("只綁一節時只寫那一節，並清掉另一節的寫入範圍", () => {
  expect(
   writeScheduleIdsForRollCallRow({
    source: "makeup",
    cardScheduleIds: card,
    makeupScheduleIds: [second],
   })
  ).toEqual([second])
  expect(isSingleSlotMakeupOnCard(card, [second])).toBe(true)
 })

 it("兩節都綁定時兩節都寫，不當成只綁一節", () => {
  expect(
   writeScheduleIdsForRollCallRow({
    source: "makeup",
    cardScheduleIds: card,
    makeupScheduleIds: [second, first],
   })
  ).toEqual([first, second])
  expect(isSingleSlotMakeupOnCard(card, [first, second])).toBe(false)
 })

 it("原班與試堂寫整張連堂卡", () => {
  expect(
   writeScheduleIdsForRollCallRow({
    source: "enrollment",
    cardScheduleIds: card,
    makeupScheduleIds: [first],
   })
  ).toEqual(card)
  expect(
   writeScheduleIdsForRollCallRow({
    source: "trial",
    cardScheduleIds: card,
   })
  ).toEqual(card)
 })

 it("同一節重複綁定只寫一次", () => {
  const rows = [
   { studentId: "lee", makeupScheduleId: first },
   { studentId: "lee", makeupScheduleId: first },
  ]
  expect(groupMakeupRowsByStudent(rows, card)[0]?.makeupScheduleIds).toEqual([first])
 })
})
