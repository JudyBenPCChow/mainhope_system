import type { ConfirmResult } from "@/lib/appConfirm"
import { isBillableAttendanceStatus } from "@/lib/attendanceBilling"
import {
 hitsHaveBillable,
 type AttendanceLifecycleHit,
} from "@/services/attendanceLifecycleQueries"
import type { EnrollmentAttendanceChangeOptions } from "@/services/studentQueries"

/** 退讀第二步：列出已有出席，並寫明預設保留。 */
export function formatWithdrawAttendanceKeepDescription(hits: AttendanceLifecycleHit[]): string {
 const lines = hits.map((h) => {
  const bill = isBillableAttendanceStatus(h.status) ? "計入已扣堂數" : "不計入已扣堂數"
  return `・${h.attendanceDate} · ${h.status}（${bill}）`
 })
 return [
  "這班已有點名。退讀預設保留這些出席，已扣堂數維持不變。",
  lines.join("\n"),
  "只有點名打錯時才刪除。刪除後已扣堂數會減少，已繳堂數不會自動退回。",
 ].join("\n\n")
}

type ConfirmFn = (opts: {
 title: string
 description: string
 confirmText?: string
 cancelText?: string
 alternateText?: string
 tone?: "default" | "warning" | "destructive"
 alternateTone?: "default" | "warning" | "destructive"
 confirmInput?: { label: string; expected: string; placeholder?: string }
}) => Promise<ConfirmResult>

/**
 * 退讀 — 有出席時預設保留。
 * 手誤清除 — 不應有出席；若誤呼叫且有出席則 abort（服務層亦會擋）。
 */
export async function resolveEnrollmentAttendanceOptions(
 confirmDialog: ConfirmFn,
 hits: AttendanceLifecycleHit[],
 mode: "withdraw" | "purge",
 studentName: string
): Promise<EnrollmentAttendanceChangeOptions | "abort" | undefined> {
 if (hits.length === 0) return undefined

 if (mode === "purge") {
  // D1：有出席不算手誤；UI 應改走退讀
  return "abort"
 }

 const billable = hitsHaveBillable(hits)
 const surname = studentName.trim().slice(0, 1)

 const result = await confirmDialog({
  title: "退讀時保留已有出席",
  description: formatWithdrawAttendanceKeepDescription(hits),
  confirmText: "保留出席並退讀",
  alternateText: billable ? "點名打錯，刪除出席後退讀" : "刪除出席後退讀",
  cancelText: "取消退讀",
  tone: "warning",
  alternateTone: "destructive",
 })
 if (result === true) return { attendanceAction: "keep" }
 if (result === "alternate") {
  const second = await confirmDialog({
   title: "確認刪除出席後退讀？",
   description: "將刪除本班這些出席。已扣堂數會減少，已繳堂數不會退回。請確認點名是打錯的。",
   confirmText: billable ? "確認刪除並減少已扣堂數" : "確認刪除出席",
   cancelText: "返回",
   tone: "destructive",
   ...(billable && surname
    ? {
       confirmInput: {
        label: `請輸入學生姓氏「${surname}」以確認`,
        expected: surname,
        placeholder: surname,
       },
      }
    : {}),
  })
  if (second !== true) return "abort"
  return {
   attendanceAction: "delete",
   deleteAttendanceIds: hits.map((h) => h.id),
  }
 }
 return "abort"
}
