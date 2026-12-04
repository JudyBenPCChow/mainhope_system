export type MakeupScheduleBinding = {
 studentId: string
 makeupScheduleId: string
}

export type RollCallRosterSource = "enrollment" | "trial" | "makeup"

/** 同一學生在這張連堂卡上的調堂排程，依卡片節次順序，去掉重複。 */
export function makeupScheduleIdsOnCard(
 bindings: readonly MakeupScheduleBinding[],
 studentId: string,
 cardScheduleIds: readonly string[]
): string[] {
 const bound = new Set(
  bindings
   .filter((row) => row.studentId === studentId && row.makeupScheduleId)
   .map((row) => row.makeupScheduleId)
 )
 return cardScheduleIds.filter((id) => bound.has(id))
}

/**
 * 把多筆調堂收成一人一列。
 * makeupScheduleIds 跟卡片節次；makeupScheduleId 留第一節，供只看一堂的呼叫端。
 */
export function groupMakeupRowsByStudent<T extends MakeupScheduleBinding>(
 rows: readonly T[],
 cardScheduleIds: readonly string[]
): (T & { makeupScheduleIds: string[] })[] {
 const order: string[] = []
 const firstRow = new Map<string, T>()
 for (const row of rows) {
  if (!row.studentId || !row.makeupScheduleId) continue
  if (!firstRow.has(row.studentId)) {
   order.push(row.studentId)
   firstRow.set(row.studentId, row)
  }
 }
 return order.map((studentId) => {
  const row = firstRow.get(studentId)!
  const makeupScheduleIds = makeupScheduleIdsOnCard(rows, studentId, cardScheduleIds)
  return {
   ...row,
   makeupScheduleId: makeupScheduleIds[0] ?? row.makeupScheduleId,
   makeupScheduleIds,
  }
 })
}

/**
 * 確定時要寫入的排程。
 * 原班與試堂寫整張連堂卡。
 * 調堂生只寫這張卡上實際綁定的節；只綁一節就只寫那一節。
 * 沒有對得上的綁定時，維持舊行為，寫整張卡。
 */
export function writeScheduleIdsForRollCallRow(input: {
 source: RollCallRosterSource
 cardScheduleIds: readonly string[]
 makeupScheduleIds?: readonly string[] | null
}): string[] {
 const card = input.cardScheduleIds.filter(Boolean)
 if (input.source !== "makeup") return [...card]
 const bound = new Set((input.makeupScheduleIds ?? []).filter(Boolean))
 const onCard = card.filter((id) => bound.has(id))
 return onCard.length > 0 ? onCard : [...card]
}

/** 連堂卡上只綁其中一節的調堂生。 */
export function isSingleSlotMakeupOnCard(
 cardScheduleIds: readonly string[],
 makeupScheduleIds: readonly string[]
): boolean {
 const writeIds = writeScheduleIdsForRollCallRow({
  source: "makeup",
  cardScheduleIds,
  makeupScheduleIds,
 })
 return cardScheduleIds.filter(Boolean).length > 1 && writeIds.length === 1
}
