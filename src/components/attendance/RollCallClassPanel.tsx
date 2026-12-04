import { useEffect, useMemo, useRef, useState } from "react"
import { CheckCircle2, ChevronDown, Download, ListChecks, NotebookPen, Sparkles } from "lucide-react"

import { invalidateAttendanceRecordsDataCache } from "@/components/attendance/attendanceRecordsState"
import { invalidateTrialSessionsDataCache } from "@/components/trials/trialSessionsState"
import { AttendanceStatusPicker } from "@/components/attendance/attendanceStatusUi"
import { StudentWhatsAppReminderButton } from "@/components/reminders/StudentWhatsAppReminderButton"
import { TeachingNotesEditor } from "@/components/schedule/TeachingNotesEditor"
import { TrialTeacherCommentForm, type TrialTeacherCommentTarget } from "@/components/trials/TrialTeacherCommentForm"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { StaggerItem, StaggerList } from "@/components/ui/stagger-list"
import { Tag } from "@/components/ui/tag"
import { useAppBanner } from "@/lib/appBanner"
import { useAppConfirm } from "@/lib/appConfirm"
import { confirmNonCurrentAcademicYearWrite } from "@/lib/academicYearSoftGuard"
import { ATTENDANCE_BILLING_HELP_SHORT } from "@/lib/attendanceBilling"
import {
 formatConsecutiveSessionLabel,
 formatConsecutiveSlotOnlyLabel,
 rollCallSlotDetailForSchedule,
 trimTimeHm,
 type RollCallScheduleEntry,
} from "@/lib/consecutiveLesson"
import { isActualPresentStatus } from "@/lib/attendancePresence"
import {
 isSingleSlotMakeupOnCard,
 writeScheduleIdsForRollCallRow,
} from "@/lib/rollCallMakeupSlots"
import { reportUserFacingError } from "@/lib/mgmtErrorReporting"
import {
 isTeacherCommentNudgeInScope,
 isWrittenTrialComment,
 newPendingTrialCommentIds,
} from "@/lib/trialTeacherComment"
import {
 canTeacherEditScheduleRollCall,
 formatScheduleSubstituteTag,
} from "@/lib/scheduleSubstitute"
import { statusToTagTone } from "@/lib/statusTag"
import { cn } from "@/lib/utils"
import {
 AttendanceSideEffectError,
 buildPrefillStatusMap,
 fetchExistingAttendanceMap,
 fetchLeavePrefillForLesson,
 fetchMakeupStudentsForSchedules,
 fetchRosterForRollCall,
 fetchTrialStudentsForSchedules,
 saveAttendanceStatusForStudentScheduleScope,
 writableStudentIdsFromRosterContext,
 type RollCallStudentRow,
} from "@/services/attendanceQueries"
import { logMgmtAuditAction } from "@/services/mgmtGodViewQueries"
import {
 fetchTrialCommentFieldsForSchedules,
 fetchUnwrittenTrialCommentsForPresentStudents,
 saveTrialTeacherComment,
 type PendingTrialCommentRow,
} from "@/services/trialQueries"
import {
 fetchScheduleRosterContext,
 singleSessionNotOnSchedule,
 type ScheduleRosterContext,
} from "@/services/scheduleRosterQueries"
import type { ScheduleManageRow } from "@/services/scheduleQueries"

type DisplayStudent = RollCallStudentRow & {
 source: "enrollment" | "trial" | "makeup"
 /** 補堂所綁 schedule id（連堂多節時為卡片上的第一節） */
 makeupScheduleId?: string | null
 /** 這張連堂卡上實際綁定的節次；只綁一節時長度為 1 */
 makeupScheduleIds?: string[]
 makeupSlotLabel?: string | null
 reminderStartTime?: string | null
 reminderEndTime?: string | null
 reminderIsConsecutive?: boolean
 trialSessionId?: string | null
 trialDate?: string | null
 teacherCommentAt?: string | null
}

function pendingTrialCommentIdsFromSheet(
 students: DisplayStudent[],
 statuses: Map<string, string>
): string[] {
 return students.flatMap((row) => {
  if (row.source !== "trial" || !row.trialSessionId || !row.trialDate) return []
  if (!isTeacherCommentNudgeInScope(row.trialDate)) return []
  if (isWrittenTrialComment(row.teacherCommentAt)) return []
  if (!isActualPresentStatus(statuses.get(row.studentId))) return []
  return [row.trialSessionId]
 })
}

function toCommentFormTargets(rows: PendingTrialCommentRow[]): TrialTeacherCommentTarget[] {
 return rows.map((r) => ({
  trialId: r.trialId,
  studentName: r.studentName,
  studentGrade: r.studentGrade,
  classLabel: r.classLabel,
  trialDate: r.trialDate,
  timeLabel: r.timeLabel,
 }))
}

export type RollCallPanelStats = {
 key: string
 loaded: boolean
 savedFilled: number
 studentCount: number
 rollCallSaved: boolean
 isDirty: boolean
}

type Props = {
 entry: RollCallScheduleEntry
 scheduleMeta: ScheduleManageRow | null
 open: boolean
 onOpenChange: (open: boolean) => void
 dateEditable: boolean
 teacherTid: string | null
 isMobile: boolean
 onStats: (stats: RollCallPanelStats) => void
 /** accordion＝獨立點名頁；sheet＝排程滑出點名紙 */
 presentation?: "accordion" | "sheet"
 /** 尚無已存點名時，載入後自動依請假預填（老師仍可改） */
 autoPrefillWhenEmpty?: boolean
 /** 成功寫入資料庫後回呼（排程點名紙用來刷新列表） */
 onConfirmed?: () => void
 /** 評語步驟進行中：點名紙不要用 Esc 關閉整張紙 */
 onCommentStepChange?: (open: boolean) => void
}

export function RollCallClassPanel({
 entry,
 scheduleMeta,
 open,
 onOpenChange,
 dateEditable,
 teacherTid,
 isMobile,
 onStats,
 presentation = "accordion",
 autoPrefillWhenEmpty = false,
 onConfirmed,
 onCommentStepChange,
}: Props) {
 const isSheet = presentation === "sheet"
 const { pushBanner } = useAppBanner()
 const { confirmDialog } = useAppConfirm()
 const canEditRollCall =
  dateEditable &&
  canTeacherEditScheduleRollCall({ teacher_id: scheduleMeta?.teacher_id ?? null }, teacherTid)
 const substituteTag = scheduleMeta
  ? formatScheduleSubstituteTag(scheduleMeta, teacherTid)
  : null
 const reminderTimes = useMemo(
  () => ({
   startTime: trimTimeHm(entry.start_time),
   endTime: trimTimeHm(entry.end_time),
   isConsecutive: entry.isConsecutive,
  }),
  [entry]
 )

 const [students, setStudents] = useState<DisplayStudent[]>([])
 const [notEnrolledNames, setNotEnrolledNames] = useState<string[]>([])
 const [leaveStudentIds, setLeaveStudentIds] = useState<Set<string>>(() => new Set())
 const [statusMap, setStatusMap] = useState<Map<string, string>>(new Map())
 const [savedMap, setSavedMap] = useState<Map<string, string>>(new Map())
 const [sheetLoading, setSheetLoading] = useState(true)
 const [bulkAction, setBulkAction] = useState<null | "prefill" | "allPresent">(null)
 const [confirmSaving, setConfirmSaving] = useState(false)
 const [sheetErr, setSheetErr] = useState<string | null>(null)
 const [rosterContext, setRosterContext] = useState<ScheduleRosterContext | null>(null)
 const [notesSavedLocal, setNotesSavedLocal] = useState<string | null | undefined>(undefined)
 const [commentTargets, setCommentTargets] = useState<TrialTeacherCommentTarget[]>([])
 const [commentSaving, setCommentSaving] = useState(false)
 const [commentErr, setCommentErr] = useState<string | null>(null)
 const didAutoPrefillRef = useRef(false)

 const closeCommentStep = () => {
  setCommentTargets([])
  setCommentErr(null)
  setCommentSaving(false)
  onCommentStepChange?.(false)
 }

 useEffect(() => {
  didAutoPrefillRef.current = false
  setNotesSavedLocal(undefined)
 }, [entry.key])

 useEffect(() => {
  if (!entry.class_id) {
   setSheetErr("此排程未綁定班別，無法開啟點名表。")
   setStudents([])
   setStatusMap(new Map())
   setSavedMap(new Map())
   setSheetLoading(false)
   return
  }

  const classId = entry.class_id
  const scheduleIds = entry.scheduleIds
  const lessonDate = entry.scheduled_date

  let cancelled = false
  setSheetLoading(true)
  setSheetErr(null)

  void (async () => {
   try {
    const primaryScheduleId = scheduleIds[0] ?? ""
    const rosterContext = await fetchScheduleRosterContext(scheduleIds)
    setRosterContext(rosterContext)
    const [roster, trials, makeups, leaveByStudent, trialCommentFields] = await Promise.all([
     fetchRosterForRollCall(classId, lessonDate, scheduleIds, rosterContext),
     fetchTrialStudentsForSchedules(scheduleIds, rosterContext),
     scheduleIds.length > 0
      ? fetchMakeupStudentsForSchedules(scheduleIds, rosterContext)
      : Promise.resolve([]),
     fetchLeavePrefillForLesson(scheduleIds, classId, lessonDate, rosterContext),
     fetchTrialCommentFieldsForSchedules(scheduleIds),
    ])

    const enrolledIdSet = new Set(roster.map((row) => row.studentId))
    const completeWhenHas = new Map<string, string[]>()
    for (const m of makeups) {
     if (enrolledIdSet.has(m.studentId)) continue
     const bound = writeScheduleIdsForRollCallRow({
      source: "makeup",
      cardScheduleIds: scheduleIds,
      makeupScheduleIds: m.makeupScheduleIds,
     })
     if (bound.length > 0) completeWhenHas.set(m.studentId, bound)
    }
    const existing = await fetchExistingAttendanceMap(classId, lessonDate, scheduleIds, {
     completeWhenHas,
    })

    const notOnSchedule = primaryScheduleId
     ? singleSessionNotOnSchedule(rosterContext, primaryScheduleId)
     : []
    if (cancelled) return

    setLeaveStudentIds(new Set(leaveByStudent.keys()))
    const enrolledIds = roster.map((r) => r.studentId)
    const display: DisplayStudent[] = roster.map((r) => ({ ...r, source: "enrollment" as const }))
    for (const t of trials) {
     if (enrolledIds.includes(t.studentId)) continue
     display.push({
      enrollmentId: `trial-${t.studentId}`,
      studentId: t.studentId,
      fullName: t.fullName,
      englishName: t.englishName,
      grade: t.grade,
      school: null,
      enrollDate: null,
      status: "試堂",
      source: "trial",
      contactPhone: t.contactPhone,
      messagingTarget: t.messagingTarget,
      isSingleSession: false,
      trialSessionId: trialCommentFields.get(t.studentId)?.trialId ?? null,
      trialDate: trialCommentFields.get(t.studentId)?.trialDate ?? null,
      teacherCommentAt: trialCommentFields.get(t.studentId)?.teacherCommentAt ?? null,
     })
    }
    const onSheetIds = new Set(display.map((d) => d.studentId))
    for (const m of makeups) {
     if (onSheetIds.has(m.studentId)) continue
     onSheetIds.add(m.studentId)
     const boundIds = m.makeupScheduleIds.length > 0 ? m.makeupScheduleIds : [m.makeupScheduleId]
     const onlyOneSlot = entry.isConsecutive && isSingleSlotMakeupOnCard(scheduleIds, boundIds)
     const slot = rollCallSlotDetailForSchedule(entry, boundIds[0] ?? m.makeupScheduleId)
     display.push({
      enrollmentId: `makeup-${m.studentId}`,
      studentId: m.studentId,
      fullName: m.fullName,
      englishName: m.englishName,
      grade: m.grade,
      school: null,
      enrollDate: null,
      status: "補堂",
      source: "makeup",
      contactPhone: m.contactPhone,
      messagingTarget: m.messagingTarget,
      isSingleSession: false,
      makeupScheduleId: boundIds[0] ?? m.makeupScheduleId,
      makeupScheduleIds: boundIds,
      makeupSlotLabel: onlyOneSlot
       ? formatConsecutiveSlotOnlyLabel(slot?.consecutive_slot_index)
       : null,
      reminderStartTime: onlyOneSlot ? trimTimeHm(slot?.start_time) : undefined,
      reminderEndTime: onlyOneSlot ? trimTimeHm(slot?.end_time) : undefined,
      reminderIsConsecutive: onlyOneSlot ? false : undefined,
     })
    }

    display.sort((a, b) => a.fullName.localeCompare(b.fullName, "zh-Hant"))

    const saved = new Map<string, string>()
    for (const row of display) {
     const ex = existing.get(row.studentId)
     saved.set(row.studentId, ex?.status ?? "")
    }

    let draft = new Map(saved)
    const noneSaved = display.every((row) => !(saved.get(row.studentId) ?? "").trim())
    if (autoPrefillWhenEmpty && noneSaved && display.length > 0 && !didAutoPrefillRef.current) {
     didAutoPrefillRef.current = true
     const rosterIds = display.filter((s) => s.source === "enrollment").map((s) => s.studentId)
     const trialIds = new Set(display.filter((s) => s.source === "trial").map((s) => s.studentId))
     const makeupIds = new Set(display.filter((s) => s.source === "makeup").map((s) => s.studentId))
     const pre = buildPrefillStatusMap({
      rosterIds,
      leaveByStudent,
      makeupIds,
      trialIds,
     })
     draft = new Map()
     for (const row of display) {
      draft.set(row.studentId, pre.get(row.studentId) ?? "現場")
     }
    }

    setStudents(display)
    setNotEnrolledNames(notOnSchedule.map((r) => r.fullName))
    setStatusMap(draft)
    setSavedMap(saved)
   } catch (e) {
    if (!cancelled) {
     reportUserFacingError(e, { source: "RollCallClassPanel.loadSheet", setErr: setSheetErr })
     setStudents([])
     setNotEnrolledNames([])
     setStatusMap(new Map())
     setSavedMap(new Map())
    }
   } finally {
    if (!cancelled) setSheetLoading(false)
   }
  })()

  return () => {
   cancelled = true
  }
 }, [entry, autoPrefillWhenEmpty])

 const draftFilledCount = useMemo(() => {
  let n = 0
  for (const row of students) {
   const s = statusMap.get(row.studentId)
   if (s && s.trim().length > 0) n++
  }
  return n
 }, [students, statusMap])

 const savedFilledCount = useMemo(() => {
  let n = 0
  for (const row of students) {
   const s = savedMap.get(row.studentId)
   if (s && s.trim().length > 0) n++
  }
  return n
 }, [students, savedMap])

 const isDirty = useMemo(() => {
  for (const row of students) {
   const a = statusMap.get(row.studentId) ?? ""
   const b = savedMap.get(row.studentId) ?? ""
   if (a !== b) return true
  }
  return false
 }, [students, statusMap, savedMap])

 const sideEffectFailed =
  !!sheetErr && (sheetErr.includes("扣堂未能完成") || sheetErr.includes("返還未能完成"))

 const rollCallSaved = useMemo(
  () => students.length > 0 && savedFilledCount === students.length,
  [students.length, savedFilledCount]
 )

 useEffect(() => {
  onStats({
   key: entry.key,
   loaded: !sheetLoading,
   savedFilled: savedFilledCount,
   studentCount: students.length,
   rollCallSaved,
   isDirty,
  })
 }, [
  entry.key,
  sheetLoading,
  savedFilledCount,
  students.length,
  rollCallSaved,
  isDirty,
  onStats,
 ])

 const setStatus = (studentId: string, status: string) => {
  if (!canEditRollCall) return
  if (!entry.class_id) return
  setStatusMap((prev) => new Map(prev).set(studentId, status))
  setSheetErr(null)
 }

 const applyPrefill = () => {
  if (!canEditRollCall) {
   setSheetErr("此堂已指派代堂，僅代堂老師可修改點名。")
   return
  }
  if (!entry.class_id) {
   setSheetErr("無法預填：此排程未綁定班別。")
   return
  }
  if (students.length === 0) return
  const classId = entry.class_id
  const scheduleIds = entry.scheduleIds
  const lessonDate = entry.scheduled_date
  setBulkAction("prefill")
  setSheetErr(null)
  void (async () => {
   try {
    const leaveByStudent = await fetchLeavePrefillForLesson(
     scheduleIds,
     classId,
     lessonDate,
     rosterContext ?? undefined
    )
    setLeaveStudentIds(new Set(leaveByStudent.keys()))
    const rosterIds = students.filter((s) => s.source === "enrollment").map((s) => s.studentId)
    const trialIds = new Set(students.filter((s) => s.source === "trial").map((s) => s.studentId))
    const makeupIds = new Set(students.filter((s) => s.source === "makeup").map((s) => s.studentId))
    const pre = buildPrefillStatusMap({ rosterIds, leaveByStudent, makeupIds, trialIds })
    const next = new Map(statusMap)
    for (const row of students) {
     const s = pre.get(row.studentId) ?? "現場"
     next.set(row.studentId, s)
    }
    setStatusMap(next)
   } catch (e) {
    reportUserFacingError(e, { source: "RollCallClassPanel.prefill", setErr: setSheetErr })
   } finally {
    setBulkAction(null)
   }
  })()
 }

 const applyAllPresent = () => {
  if (!canEditRollCall) {
   setSheetErr("此堂已指派代堂，僅代堂老師可修改點名。")
   return
  }
  if (!entry.class_id) {
   setSheetErr("無法套用：此排程未綁定班別。")
   return
  }
  if (students.length === 0) return
  setBulkAction("allPresent")
  setSheetErr(null)
  try {
   const next = new Map(statusMap)
   for (const row of students) {
    if (leaveStudentIds.has(row.studentId)) continue
    next.set(row.studentId, "現場")
   }
   setStatusMap(next)
  } finally {
   setBulkAction(null)
  }
 }

 const confirmRollCall = async () => {
  if (!entry.class_id) return
  if (students.length === 0) return
  if (!canEditRollCall) {
   pushBanner({
    tone: "warning",
    title: "無法儲存點名",
    message: "此堂已指派代堂，僅代堂老師可完成點名；您可閱覽現有紀錄。",
   })
   return
  }
  if (
   !(await confirmNonCurrentAcademicYearWrite(confirmDialog, {
    dateYmd: entry.scheduled_date,
    source: "RollCallClassPanel.confirmRollCall",
   }))
  ) {
   return
  }
  setConfirmSaving(true)
  setSheetErr(null)
  try {
   const classId = entry.class_id
   const lessonDate = entry.scheduled_date
   const scheduleIds = entry.scheduleIds
   // A2 O1-rollcall：存檔前重拉名冊，名冊外不寫
   const freshRoster = await fetchScheduleRosterContext(scheduleIds)
   const writableIds = writableStudentIdsFromRosterContext(freshRoster, scheduleIds)
   const skipped = students.filter((row) => !writableIds.has(row.studentId))
   const toSave = students.filter((row) => writableIds.has(row.studentId))
   if (toSave.length === 0) {
    throw new Error("目前名冊已無學生可點名（可能已取消補堂／試堂），請關閉後重開點名紙")
   }
   for (const row of toSave) {
    const s = (statusMap.get(row.studentId) ?? "").trim()
    if (!s) {
     setSheetErr("請為每位仍在名冊的學生選擇出席狀態後，再按「確定」完成點名。")
     return
    }
   }
   const sideEffectFailures: string[] = []
   let singleSlotMakeupCount = 0
   for (const row of toSave) {
    const st = statusMap.get(row.studentId) ?? ""
    const writeIds = writeScheduleIdsForRollCallRow({
     source: row.source,
     cardScheduleIds: scheduleIds,
     makeupScheduleIds: row.makeupScheduleIds ?? (row.makeupScheduleId ? [row.makeupScheduleId] : []),
    })
    if (writeIds.length === 1 && scheduleIds.length > 1) singleSlotMakeupCount += 1
    try {
     await saveAttendanceStatusForStudentScheduleScope({
      studentId: row.studentId,
      classId,
      attendanceDate: lessonDate,
      writeScheduleIds: writeIds,
      peerScheduleIds: scheduleIds,
      status: st,
     })
    } catch (e) {
     if (e instanceof AttendanceSideEffectError) {
      sideEffectFailures.push(`${row.fullName}：${e.message}`)
      continue
     }
     throw e
    }
   }
   if (sideEffectFailures.length > 0) {
    throw new AttendanceSideEffectError(sideEffectFailures.join("；"))
   }
   invalidateAttendanceRecordsDataCache()
   void logMgmtAuditAction({
    action: "完成點名",
    detail: `schedule_ids=${scheduleIds.join(",")}; class_id=${classId}; date=${lessonDate}; students=${toSave.length}; skipped=${skipped.length}; single_slot_makeup=${singleSlotMakeupCount}`,
   })
   setSavedMap(new Map(statusMap))
   const sessionLabel = formatConsecutiveSessionLabel(entry.sessionNumbers)
   const makeupNote =
    singleSlotMakeupCount > 0
     ? `；其中 ${singleSlotMakeupCount} 位補堂生只計所綁那一節`
     : ""
   const skipNote =
    skipped.length > 0
     ? `；已略過 ${skipped.length} 位已不在名冊的學生（${skipped.map((s) => s.fullName).join("、")}）`
     : ""
   const beforeIds = pendingTrialCommentIdsFromSheet(toSave, savedMap)
   const afterIds = pendingTrialCommentIdsFromSheet(toSave, statusMap)
   const newIds = newPendingTrialCommentIds(beforeIds, afterIds)
   let openedComment = false
   if (newIds.length > 0) {
    try {
     const pending = await fetchUnwrittenTrialCommentsForPresentStudents({
      scheduleIds,
      studentIds: toSave.filter((row) => newIds.includes(row.trialSessionId ?? "")).map((row) => row.studentId),
     })
     const targets = toCommentFormTargets(pending.filter((row) => newIds.includes(row.trialId)))
     if (targets.length > 0) {
      setCommentErr(null)
      setCommentTargets(targets)
      onCommentStepChange?.(true)
      openedComment = true
     }
    } catch (e) {
     reportUserFacingError(e, { source: "RollCallClassPanel.trialCommentAfterSave" })
    }
   }
   if (!openedComment) {
    pushBanner({
     tone: "success",
     title: "點名已儲存",
     message: `${entry.classLabel} · ${sessionLabel} · ${lessonDate}：已記錄 ${toSave.length} 位學生${entry.isConsecutive ? "（連堂原班計 2 節）" : ""}${makeupNote}${skipNote}。`,
    })
   }
   onConfirmed?.()
  } catch (e) {
   reportUserFacingError(e, { source: "RollCallClassPanel.saveAll", setErr: setSheetErr })
   if (e instanceof AttendanceSideEffectError) {
    invalidateAttendanceRecordsDataCache()
    const text = e.message
    const consumeFailed = text.includes("扣堂未能完成")
    const reinstateFailed = text.includes("返還未能完成")
    const title =
     consumeFailed && reinstateFailed
      ? "點名已記錄，但扣堂或返還未能完成"
      : reinstateFailed
        ? "點名已刪除，但返還未能完成"
        : "點名已記錄，但扣堂未能完成"
    pushBanner({ tone: "error", title, message: text })
   }
  } finally {
   setConfirmSaving(false)
  }
 }

 const saveComments = async (entries: { trialId: string; comment: string }[]) => {
  setCommentSaving(true)
  setCommentErr(null)
  try {
   for (const entry of entries) {
    await saveTrialTeacherComment(entry.trialId, entry.comment)
   }
   invalidateTrialSessionsDataCache()
   const written = new Set(entries.map((e) => e.trialId))
   setStudents((prev) =>
    prev.map((row) =>
     row.trialSessionId && written.has(row.trialSessionId)
      ? { ...row, teacherCommentAt: new Date().toISOString() }
      : row
    )
   )
   closeCommentStep()
  } catch (e) {
   reportUserFacingError(e, { source: "RollCallClassPanel.saveTrialComment", setErr: setCommentErr })
  } finally {
   setCommentSaving(false)
  }
 }

 const commentForm =
  commentTargets.length > 0 ? (
   <TrialTeacherCommentForm
    targets={commentTargets}
    saving={commentSaving}
    error={commentErr}
    headingNote="點名已儲存，請為試堂生寫評語。"
    onSave={saveComments}
    onLater={closeCommentStep}
   />
  ) : null

 const exportCsv = () => {
  if (!entry.class_id) return
  const lines = [
   ["學生", "英文名", "年級", "狀態"].join(","),
   ...students.map((row) =>
    [
     `"${row.fullName.replace(/"/g, '""')}"`,
     `"${(row.englishName ?? "").replace(/"/g, '""')}"`,
     row.grade ?? "",
     statusMap.get(row.studentId) ?? "",
    ].join(",")
   ),
  ]
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" })
  const a = document.createElement("a")
  a.href = URL.createObjectURL(blob)
  a.download = `rollcall-${entry.scheduled_date}-${entry.class_id.slice(0, 8)}.csv`
  a.click()
  URL.revokeObjectURL(a.href)
 }

 const sessionLabel = formatConsecutiveSessionLabel(entry.sessionNumbers)
 const timeLabel =
  entry.start_time && entry.end_time ? `${entry.start_time}–${entry.end_time}` : null

 const titleMeta = (
  <>
   <div className="flex flex-wrap items-center gap-2">
    <span className="font-semibold text-foreground">
     {entry.classLabel}
     {entry.course_code_full ? (
      <span className="ml-1 font-normal text-muted-foreground">({entry.course_code_full})</span>
     ) : null}
    </span>
    <Tag tone="default" size="sm">
     {sessionLabel}
    </Tag>
    {sheetLoading ? (
     <Tag tone="default" size="sm">
      載入中…
     </Tag>
    ) : sideEffectFailed ? (
     <Tag tone="warning" size="sm">
      {sheetErr?.includes("扣堂未能完成") && sheetErr.includes("返還未能完成")
       ? "扣堂或返還未完成"
       : sheetErr?.includes("返還未能完成")
         ? "返還未完成"
         : "扣堂未完成"}
     </Tag>
    ) : rollCallSaved ? (
     <Tag tone={statusToTagTone("已點名")} size="sm">
      已點名
     </Tag>
    ) : (
     <Tag tone={statusToTagTone("未點名")} size="sm">
      未點名
     </Tag>
    )}
    {isDirty && !sideEffectFailed ? (
     <Tag tone="warning" size="sm">
      未儲存變更
     </Tag>
    ) : null}
    {substituteTag ? (
     <Tag tone="info" size="sm">
      {substituteTag}
     </Tag>
    ) : null}
    {entry.isConsecutive ? (
     <Tag tone="info" size="sm">
      連堂
     </Tag>
    ) : null}
   </div>
   <p className="mt-0.5 text-xs text-muted-foreground">
    {[
     timeLabel,
     entry.teacher_name ?? null,
     scheduleMeta?.classroom_name ?? null,
     !sheetLoading ? `${draftFilledCount}/${students.length} 已選` : null,
    ]
     .filter(Boolean)
     .join(" · ")}
   </p>
  </>
 )

 const body = (
   <div
    className={cn(
     "space-y-3",
     isSheet ? "px-1 pb-2 pt-1" : "border-t border-border px-4 pb-4 pt-3",
     isMobile && students.length > 0 && "pb-4"
    )}
   >
    {isMobile && commentForm ? (
     <div className="space-y-3">
      <h3 className="text-base font-semibold text-foreground">試堂評語</h3>
      {commentForm}
     </div>
    ) : null}
    {isMobile && commentForm ? null : (
    <>
    <div className="flex flex-wrap items-start justify-between gap-2">
     <div className="min-w-0">
      <p className="text-xs text-muted-foreground">
       共 {students.length} 位學生（班內報讀 + 試堂）
       {entry.isConsecutive ? " · 連堂原班一次點名計 2 堂；只綁一節的補堂生只計 1 堂" : ""}
       <span className="mt-1 block text-muted-foreground/90">{ATTENDANCE_BILLING_HELP_SHORT}</span>
       <span className="mt-1 block text-amber-900/90">
        {!canEditRollCall && dateEditable
         ? "此堂已指派代堂，僅代堂老師可修改點名；您可閱覽現有紀錄。"
         : sideEffectFailed
           ? "出席已寫入或已刪除，但扣堂或返還未完成。"
           : rollCallSaved
           ? "本堂已完成點名；若要修改狀態，變更後再按「確定」儲存。"
           : autoPrefillWhenEmpty
             ? "已依請假／預設帶入狀態，可直接改選後按「確定」寫入。有請假單者按「全部現場」不會覆蓋。"
             : "請先點選狀態，再於下方按「確定」寫入資料庫。有請假單者按「全部現場」不會覆蓋。"}
       </span>
      </p>
      {notEnrolledNames.length > 0 ? (
       <p className="mt-2 rounded-md border border-info/30 bg-info/5 px-3 py-2 text-sm text-foreground">
        {notEnrolledNames.map((name) => `${name}沒有報讀此堂`).join("；")}
        <span className="ml-1 text-muted-foreground">（單堂報讀，非請假）</span>
       </p>
      ) : null}
     </div>
     <div className="flex flex-wrap gap-2">
      {!autoPrefillWhenEmpty ? (
       <Button
        type="button"
        size="sm"
        variant="secondary"
        className="gap-1 bg-info text-info-foreground hover:bg-info"
        disabled={sheetLoading || bulkAction !== null || students.length === 0 || !canEditRollCall}
        onClick={() => applyPrefill()}
       >
        <Sparkles className="h-4 w-4" />
        {bulkAction === "prefill" ? "預填中…" : "預填狀態"}
       </Button>
      ) : null}
      <Button
       type="button"
       size="sm"
       className="gap-1 bg-success text-white hover:bg-success"
       disabled={sheetLoading || bulkAction !== null || students.length === 0 || !canEditRollCall}
       onClick={() => applyAllPresent()}
      >
       <ListChecks className="h-4 w-4" />
       {bulkAction === "allPresent" ? "套用中…" : "全部現場"}
      </Button>
      <Button type="button" size="sm" variant="outline" className="gap-1" onClick={exportCsv}>
       <Download className="h-4 w-4" />
       匯出
      </Button>
     </div>
    </div>

    {sheetErr ? (
     <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {sheetErr}
     </div>
    ) : null}

    {sheetLoading ? (
     <p className="text-sm text-muted-foreground">載入名單…</p>
    ) : isMobile ? (
     <StaggerList as="div" className="space-y-3">
      {students.map((row, idx) => (
       <StaggerItem key={row.studentId} as="article" className="rounded-xl border border-border bg-background p-4 shadow-sm">
        <div className="flex items-start justify-between gap-3">
         <div className="min-w-0">
          <p className="text-xs text-muted-foreground">#{idx + 1}</p>
          <div className="font-medium">
           {row.fullName}
           {row.source === "trial" ? (
            <Tag tone="info" size="sm" className="ml-2 align-middle">
             試堂
            </Tag>
           ) : null}
           {row.source === "makeup" ? (
            <Tag tone={statusToTagTone("補堂")} size="sm" className="ml-2 align-middle">
             補堂{row.makeupSlotLabel ? `·${row.makeupSlotLabel}` : ""}
            </Tag>
           ) : null}
           {row.source === "enrollment" && row.isSingleSession ? (
            <Tag tone={statusToTagTone("單堂報讀")} size="sm" className="ml-2 align-middle">
             單堂報讀
            </Tag>
           ) : null}
          </div>
          {row.englishName ? (
           <div className="text-xs text-muted-foreground">({row.englishName})</div>
          ) : null}
          <p className="mt-1 text-sm text-muted-foreground">年級：{row.grade ?? "—"}</p>
         </div>
         {scheduleMeta ? (
          <StudentWhatsAppReminderButton
           compact
           messagingTarget={row.messagingTarget}
           contactPhone={row.contactPhone}
           payload={{
            studentName: row.fullName,
            subject: scheduleMeta.subject,
            courseCode: scheduleMeta.course_code_full,
            dateYmd: entry.scheduled_date,
            startTime: row.reminderStartTime ?? reminderTimes.startTime,
            endTime: row.reminderEndTime ?? reminderTimes.endTime,
            isConsecutive: row.reminderIsConsecutive ?? reminderTimes.isConsecutive,
            classroomName: scheduleMeta.classroom_name,
            attendanceStatus: statusMap.get(row.studentId) || null,
            isTrial: row.source === "trial",
           }}
          />
         ) : null}
        </div>
        <div className="mt-3">
         <AttendanceStatusPicker
          value={statusMap.get(row.studentId)}
          disabled={!canEditRollCall}
          onSelect={(opt) => setStatus(row.studentId, opt)}
         />
        </div>
       </StaggerItem>
      ))}
     </StaggerList>
    ) : (
     <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] table-fixed border-collapse text-sm">
       <thead>
        <tr className="border-b border-border bg-muted/40 text-left text-muted-foreground">
         <th className="w-[6%] px-2 py-2 font-medium">#</th>
         <th className="w-[30%] px-2 py-2 font-medium">學生</th>
         <th className="w-[12%] px-2 py-2 font-medium">年級</th>
         <th className="w-[32%] px-2 py-2 font-medium">狀態</th>
         <th className="w-[20%] px-2 py-2 font-medium">通知</th>
        </tr>
       </thead>
       <StaggerList as="tbody">
        {students.map((row, idx) => (
         <StaggerItem key={row.studentId} as="tr" className="border-b border-border last:border-0">
          <td className="px-2 py-2 tabular-nums text-muted-foreground">{idx + 1}</td>
          <td className="px-2 py-2">
           <div className="font-medium">
            {row.fullName}
            {row.source === "trial" ? (
             <span className="ml-2 rounded bg-info px-1.5 py-0.5 text-[10px] font-medium text-info-foreground">
              試堂
             </span>
            ) : null}
            {row.source === "makeup" ? (
             <Tag tone={statusToTagTone("補堂")} size="sm" className="ml-2 align-middle">
              補堂{row.makeupSlotLabel ? `·${row.makeupSlotLabel}` : ""}
             </Tag>
            ) : null}
            {row.source === "enrollment" && row.isSingleSession ? (
             <Tag tone={statusToTagTone("單堂報讀")} size="sm" className="ml-2 align-middle">
              單堂報讀
             </Tag>
            ) : null}
           </div>
           {row.englishName ? (
            <div className="text-xs text-muted-foreground">({row.englishName})</div>
           ) : null}
          </td>
          <td className="px-2 py-2 text-muted-foreground">{row.grade ?? "—"}</td>
          <td className="px-2 py-2">
           <AttendanceStatusPicker
            compact
            value={statusMap.get(row.studentId)}
            disabled={!canEditRollCall}
            onSelect={(opt) => setStatus(row.studentId, opt)}
           />
          </td>
          <td className="px-2 py-2">
           {scheduleMeta ? (
            <StudentWhatsAppReminderButton
             compact
             messagingTarget={row.messagingTarget}
             contactPhone={row.contactPhone}
             payload={{
              studentName: row.fullName,
              subject: scheduleMeta.subject,
              courseCode: scheduleMeta.course_code_full,
              dateYmd: entry.scheduled_date,
              startTime: row.reminderStartTime ?? reminderTimes.startTime,
              endTime: row.reminderEndTime ?? reminderTimes.endTime,
              isConsecutive: row.reminderIsConsecutive ?? reminderTimes.isConsecutive,
              classroomName: scheduleMeta.classroom_name,
              attendanceStatus: statusMap.get(row.studentId) || null,
              isTrial: row.source === "trial",
             }}
            />
           ) : null}
          </td>
         </StaggerItem>
        ))}
       </StaggerList>
      </table>
     </div>
    )}

    {!sheetLoading && students.length > 0 ? (
     <div className="mt-2 flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-sm text-muted-foreground">
       {sideEffectFailed ? (
        <span className="font-medium text-destructive">
         出席已寫入或已刪除，但扣堂或返還未完成。
        </span>
       ) : isDirty ? (
        <span className="font-medium text-amber-800">目前變更尚未儲存，請確認無誤後按「確定」。</span>
       ) : (
        <span>與上次儲存內容一致；若要修改請變更狀態後再按「確定」。</span>
       )}
       <span className="ml-1">已選 {draftFilledCount} / {students.length}</span>
      </p>
      <Button
       type="button"
       size="lg"
       className="shrink-0 gap-2 bg-success text-white hover:bg-success disabled:opacity-60"
       disabled={
        confirmSaving ||
        sheetLoading ||
        bulkAction !== null ||
        students.length === 0 ||
        !isDirty ||
        !canEditRollCall
       }
       onClick={() => void confirmRollCall()}
      >
       <CheckCircle2 className="h-5 w-5" aria-hidden />
       {confirmSaving ? "儲存中…" : "確定"}
      </Button>
     </div>
    ) : null}

    {canEditRollCall && scheduleMeta && !(isMobile && commentForm) ? (
     <div className="mt-4 space-y-2 border-t border-border pt-4">
      <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
       <NotebookPen className="h-4 w-4 text-info" aria-hidden />
       本堂教學紀錄
       {(notesSavedLocal !== undefined
        ? Boolean(notesSavedLocal?.trim())
        : Boolean(scheduleMeta.teaching_notes?.trim())) ? (
        <Tag tone="info" size="sm">
         已有紀錄
        </Tag>
       ) : null}
      </div>
      <p className="text-xs text-muted-foreground">選填；與出席狀態分開儲存。</p>
      <TeachingNotesEditor
       scheduleId={scheduleMeta.id}
       initialNotes={
        notesSavedLocal !== undefined ? notesSavedLocal : scheduleMeta.teaching_notes
       }
       classId={scheduleMeta.class_id}
       scheduledDate={scheduleMeta.scheduled_date}
       startTime={scheduleMeta.start_time}
       compact
       errorSource="RollCallClassPanel"
       onSaved={(notes) => setNotesSavedLocal(notes)}
      />
     </div>
    ) : null}
    </>
    )}
   </div>
 )

 const commentDialog =
  !isMobile && commentForm ? (
   <Dialog
    open
    onOpenChange={(next) => {
     if (!next) closeCommentStep()
    }}
   >
    <DialogContent
     className="max-w-2xl"
     onPointerDownOutside={(e) => e.preventDefault()}
     onInteractOutside={(e) => e.preventDefault()}
    >
     <DialogHeader>
      <DialogTitle>試堂評語</DialogTitle>
     </DialogHeader>
     {commentForm}
    </DialogContent>
   </Dialog>
  ) : null

 if (isSheet) {
  return (
   <>
    <div className="space-y-3">
     <div className="min-w-0 px-1">{titleMeta}</div>
     {body}
    </div>
    {commentDialog}
   </>
  )
 }

 return (
  <>
   <details
    className="group rounded-xl border border-border bg-card shadow-sm open:shadow-md"
    open={open}
    onToggle={(e) => {
     const next = (e.currentTarget as HTMLDetailsElement).open
     if (next !== open) onOpenChange(next)
    }}
   >
    <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden">
     <ChevronDown
      className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
      aria-hidden
     />
     <div className="min-w-0 flex-1">{titleMeta}</div>
    </summary>
    {body}
   </details>
   {commentDialog}
  </>
 )
}
