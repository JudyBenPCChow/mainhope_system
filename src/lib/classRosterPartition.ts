export type ClassRosterPartitionRow = {
 status: string
 fullName: string
 enrollDate?: string | null
 withdrawEffectiveDate?: string | null
}

/** 已退讀不佔現況名單；休學、退選仍留在現況。 */
export function isFormerClassEnrollment(status: string): boolean {
 return status === "已退讀"
}

function compareFormerStudents(a: ClassRosterPartitionRow, b: ClassRosterPartitionRow): number {
 const byWithdraw = (b.withdrawEffectiveDate ?? "").localeCompare(a.withdrawEffectiveDate ?? "")
 if (byWithdraw !== 0) return byWithdraw
 const byEnroll = (b.enrollDate ?? "").localeCompare(a.enrollDate ?? "")
 if (byEnroll !== 0) return byEnroll
 return a.fullName.localeCompare(b.fullName, "zh-Hant")
}

/** 現況名單與曾報讀（已退讀）。曾報讀依退讀日、報讀日由新到舊。 */
export function partitionClassRoster<T extends ClassRosterPartitionRow>(
 rows: readonly T[]
): { current: T[]; former: T[] } {
 const current: T[] = []
 const former: T[] = []
 for (const row of rows) {
  if (isFormerClassEnrollment(row.status)) former.push(row)
  else current.push(row)
 }
 former.sort(compareFormerStudents)
 return { current, former }
}
