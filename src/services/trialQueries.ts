import { supabase } from "@/lib/supabaseClient"
import { WrittenSideEffectError } from "@/lib/writtenSideEffectError"
import { formatClassLabel } from "@/lib/courseLabel"
import { whatsappGroupUrlFromTeacherEmbed } from "@/lib/whatsappGroupUrl"
import {
 classLabelPatchFromClassRow,
 fetchClassLabelPatchesByIds,
 type ClassLabelPatch,
} from "@/services/classLabelLookup"
import { isSoftArchiveQueriesEnabled } from "@/lib/softArchiveFlag"
import { DEFAULT_ID_CHUNK, forEachIdChunk } from "@/lib/supabaseInChunks"
import {
 LESSON_SLOT_DURATION_MIN,
 intervalsOverlapMinutes,
 parseHm,
} from "@/lib/lessonSlots"
import { resolveClassKind, type ClassKind } from "@/lib/privateClassKind"
import {
 normalizeTrialOutcome,
 trialOutcomeClosed,
 type TrialOutcome,
} from "@/lib/trialOutcome"
import {
 trialIsAwaitingReschedule,
 trialIsCancelled,
 trialStatusAfterReschedule,
} from "@/lib/trialFollowupAction"
import {
 formatEnrollmentFormLabel,
 type CourseMode,
 type EnrollmentFormValue,
} from "@/lib/enrollmentPeriod"
import { resolveCurrentAcademicYearLabel } from "@/lib/softArchiveWindow"
import { resolveSemesterDateRange, type TeacherHomeSemesterRange } from "@/lib/teacherHomeScope"
import { filterTeacherTrialsBySemester } from "@/lib/teacherTrialList"
import { localYmd } from "@/services/scheduleQueries"
import { fetchAcademicYearPeriods } from "@/services/enrollmentPeriodQueries"
import { fetchAcademicYearsWithDates } from "@/services/teacherAvailabilityQueries"
import { fetchConsecutiveScheduleIds } from "@/services/classQueries"
import { recordInboxEvent } from "@/services/inboxEventWrite"
import { fetchScheduleIdsThatHaveAttendance } from "@/services/attendanceQueries"
import { isActualPresentStatus } from "@/lib/attendancePresence"
import { TRIAL_TEACHER_COMMENT_LIVE_DATE } from "@/lib/trialTeacherComment"
import { hiddenOlderCountFromParts } from "@/lib/softArchiveListScope"
import { fetchOpsAcademicYearWindow, headCountOrNull } from "@/services/softArchiveQueries"
import {
 deleteAttendanceHitsWithAuditOrThrow,
 scanDeletableAttendanceForTrialSchedule,
 type AttendanceLifecycleHit,
} from "@/services/attendanceLifecycleQueries"

export type TrialAttendanceChangeOptions = {
 /** 有可刪出席時必填 delete（試堂無保留路） */
 attendanceAction?: "delete"
 deleteAttendanceIds?: string[]
}

function formatTrialOrphanGateError(hits: AttendanceLifecycleHit[], trialId: string): string {
 const names = [...new Set(hits.map((h) => h.studentName).filter(Boolean))]
 const namePart = names.length > 0 ? names.join("、") : "學生"
 return (
  `此試堂變更會使 ${hits.length} 筆出席失去資格（${namePart}）。` +
  `請確認一併刪除出席後再操作。試堂 id=${trialId}`
 )
}

async function applyTrialAttendanceDeletes(
 trialId: string,
 hits: AttendanceLifecycleHit[],
 options: TrialAttendanceChangeOptions | undefined,
 reason: string
): Promise<void> {
 if (hits.length === 0) return
 if (options?.attendanceAction !== "delete") {
  throw new Error(formatTrialOrphanGateError(hits, trialId))
 }
 const allow = new Set((options.deleteAttendanceIds ?? []).filter(Boolean))
 const toDelete = hits.filter((h) => allow.has(h.id))
 if (toDelete.length === 0) {
  throw new Error(formatTrialOrphanGateError(hits, trialId))
 }
 await deleteAttendanceHitsWithAuditOrThrow(toDelete, reason)
}

/** A2 O1t：取消／刪／改期前掃描舊堂＋peers 可刪出席 */
export async function previewTrialAttendanceImpact(trialId: string): Promise<AttendanceLifecycleHit[]> {
 if (!supabase) return []
 const { data: trial, error } = await supabase
  .from("trial_sessions")
  .select("id, student_id, schedule_id")
  .eq("id", trialId)
  .maybeSingle()
 if (error) throw error
 if (!trial) return []
 const t = trial as { id: string; student_id: string; schedule_id: string }
 return scanDeletableAttendanceForTrialSchedule({
  studentId: String(t.student_id),
  scheduleId: String(t.schedule_id),
  excludeTrialId: String(t.id),
 })
}

export type TrialManageRow = {
 id: string
 student_id: string
 class_id: string
 schedule_id: string
 trial_date: string
 trial_type: string
 status: string
 remarks: string | null
 payment_id: string | null
 receipt_number: string | null
 /** payments.status；無單為 null */
 payment_status: string | null
 student_name: string | null
 student_grade: string | null
 student_whatsapp: string | null
 student_phone: string | null
 parent_phone: string | null
 student_registration: "已註冊" | "非注冊"
 class_subject: string | null
 course_code_full: string | null
 class_kind: ClassKind
 teacher_id: string | null
 teacher_name: string | null
 /** 班別任教老師的 WhatsApp 群組邀請連結；未設定為 null */
 teacher_whatsapp_group_url: string | null
 sched_date: string | null
 sched_start: string | null
 sched_end: string | null
 outcome: TrialOutcome
 outcome_reason: string | null
 outcome_note: string | null
 outcome_at: string | null
 converted_enrollment_id: string | null
 converted_payment_id: string | null
 course_mode: CourseMode
 price_per_lesson: number | null
 /** 該試堂排程是否已有點名列 */
 roll_call_done: boolean
 /** 建立時手選；列表用小標。無資料則 null */
 counts_toward_headcount: boolean | null
 teacher_comment: string | null
 teacher_comment_at: string | null
 teacher_comment_by: string | null
 teacher_comment_by_name: string | null
 teacher_comment_edited_at: string | null
 teacher_comment_edited_by: string | null
 /** 該生該堂 attendance_details.status；未點名為 null */
 attendance_status: string | null
}

function mapRow(r: Record<string, unknown>, rollCallDone: boolean): TrialManageRow {
 const st = r.students as Record<string, unknown> | null
 const cls = r.classes as Record<string, unknown> | null
 const tch = cls?.teachers as Record<string, unknown> | null
 const sc = r.schedules as Record<string, unknown> | null
 const pay = r.payments as Record<string, unknown> | null
 const commentAuthorRaw = r.comment_author
 const commentAuthor = (
  Array.isArray(commentAuthorRaw) ? commentAuthorRaw[0] : commentAuthorRaw
 ) as Record<string, unknown> | null
 const sub = cls?.subject != null ? String(cls.subject) : "—"
 const course = cls?.courses as Record<string, unknown> | null
 const courseName = course?.course_name != null ? String(course.course_name) : null
 const code = cls?.course_code_full != null ? String(cls.course_code_full) : null
 const coursePrice =
  course?.price_per_lesson != null && Number.isFinite(Number(course.price_per_lesson))
   ? Number(course.price_per_lesson)
   : null
 const classPrice =
  cls?.price_per_lesson != null && Number.isFinite(Number(cls.price_per_lesson))
   ? Number(cls.price_per_lesson)
   : null
 return {
  id: String(r.id),
  student_id: String(r.student_id),
  class_id: String(r.class_id),
  schedule_id: String(r.schedule_id),
  trial_date: String(r.trial_date ?? ""),
  trial_type: String(r.trial_type ?? ""),
  status: String(r.status ?? ""),
  remarks: r.remarks != null ? String(r.remarks) : null,
  payment_id: r.payment_id != null ? String(r.payment_id) : null,
  receipt_number: pay?.receipt_number != null ? String(pay.receipt_number) : null,
  payment_status: pay?.status != null ? String(pay.status) : null,
  student_name: st?.full_name != null ? String(st.full_name) : null,
  student_grade: st?.grade != null ? String(st.grade) : null,
  student_whatsapp: st?.whatsapp != null ? String(st.whatsapp) : null,
  student_phone: st?.student_phone != null ? String(st.student_phone) : null,
  parent_phone: st?.parent_phone != null ? String(st.parent_phone) : null,
  student_registration:
   String(st?.registration_status ?? "").includes("非注冊") ? "非注冊" : "已註冊",
  class_subject: formatClassLabel({ subject: sub, courseCode: code, courseName }),
  course_code_full: code,
  class_kind: resolveClassKind(
   cls?.class_kind != null ? String(cls.class_kind) : null,
   sub === "—" ? null : sub
  ),
  teacher_id: cls?.teacher_id != null ? String(cls.teacher_id) : null,
  teacher_name: tch?.full_name != null ? String(tch.full_name) : null,
  teacher_whatsapp_group_url: whatsappGroupUrlFromTeacherEmbed(tch),
  sched_date: sc?.scheduled_date != null ? String(sc.scheduled_date) : null,
  sched_start: sc?.start_time != null ? String(sc.start_time) : null,
  sched_end: sc?.end_time != null ? String(sc.end_time) : null,
  outcome: normalizeTrialOutcome(r.outcome != null ? String(r.outcome) : "open"),
  outcome_reason: r.outcome_reason != null ? String(r.outcome_reason) : null,
  outcome_note: r.outcome_note != null ? String(r.outcome_note) : null,
  outcome_at: r.outcome_at != null ? String(r.outcome_at) : null,
  converted_enrollment_id:
   r.converted_enrollment_id != null ? String(r.converted_enrollment_id) : null,
  converted_payment_id: r.converted_payment_id != null ? String(r.converted_payment_id) : null,
  course_mode: course?.course_mode === "summer_two_period" ? "summer_two_period" : "regular",
  price_per_lesson: classPrice != null && classPrice > 0 ? classPrice : coursePrice,
  roll_call_done: rollCallDone,
  counts_toward_headcount:
   r.counts_toward_headcount === true ? true : r.counts_toward_headcount === false ? false : null,
  teacher_comment: r.teacher_comment != null ? String(r.teacher_comment) : null,
  teacher_comment_at: r.teacher_comment_at != null ? String(r.teacher_comment_at) : null,
  teacher_comment_by: r.teacher_comment_by != null ? String(r.teacher_comment_by) : null,
  teacher_comment_by_name: commentAuthor?.full_name != null ? String(commentAuthor.full_name) : null,
  teacher_comment_edited_at:
   r.teacher_comment_edited_at != null ? String(r.teacher_comment_edited_at) : null,
  teacher_comment_edited_by:
   r.teacher_comment_edited_by != null ? String(r.teacher_comment_edited_by) : null,
  attendance_status: null,
 }
}

export type UpcomingTrialBrief = {
 id: string
 studentName: string
 classLabel: string
 scheduleId: string
 trialDate: string
 status: string
}

/**
 * 老師首頁即將試堂。禁止改用 fetchTrialsWithRelations（含 payments embed，老師 JWT 下會常紅）。
 */
export async function fetchUpcomingTrialsForClassIds(
 classIds: string[],
 fromYmd: string
): Promise<UpcomingTrialBrief[]> {
 if (!supabase || classIds.length === 0) return []
 const chunks = await forEachIdChunk(classIds, DEFAULT_ID_CHUNK, async (slice) => {
  const { data, error } = await supabase!
   .from("trial_sessions")
   .select(
    "id, trial_date, status, schedule_id, class_id, students ( full_name ), classes ( subject, course_code_full, courses ( course_name ) )"
   )
   .in("class_id", slice)
   .gte("trial_date", fromYmd)
   .order("trial_date", { ascending: true })
  if (error) throw error
  return data ?? []
 })
 return chunks.flat().map((row) => {
  const r = row as Record<string, unknown>
  const st = r.students as Record<string, unknown> | null
  const cls = r.classes as Record<string, unknown> | null
  const sub = cls?.subject != null ? String(cls.subject) : "—"
  const code = cls?.course_code_full != null ? String(cls.course_code_full) : ""
  const course = cls?.courses as Record<string, unknown> | null
  const courseName = course?.course_name != null ? String(course.course_name) : null
  return {
   id: String(r.id),
   studentName: st?.full_name != null ? String(st.full_name) : "—",
   classLabel: formatClassLabel({ subject: sub, courseCode: code, courseName }),
   scheduleId: String(r.schedule_id ?? ""),
   trialDate: String(r.trial_date ?? ""),
   status: String(r.status ?? ""),
  } satisfies UpcomingTrialBrief
 })
}

const TRIAL_COMMENT_COLUMNS =
 "teacher_comment, teacher_comment_at, teacher_comment_by, teacher_comment_edited_at, teacher_comment_edited_by, comment_author:teachers!trial_sessions_teacher_comment_by_fkey ( full_name )"

const TRIAL_LIST_COLUMNS =
 `id, student_id, class_id, schedule_id, trial_date, trial_type, status, remarks, payment_id, outcome, outcome_reason, outcome_note, outcome_at, converted_enrollment_id, converted_payment_id, counts_toward_headcount, ${TRIAL_COMMENT_COLUMNS}, students ( full_name, grade, registration_status, whatsapp, student_phone, parent_phone ), classes ( subject, class_kind, course_code_full, academic_year_id, price_per_lesson, courses ( course_name, course_mode, price_per_lesson ), teacher_id, teachers ( full_name, teachers_private ( whatsapp_group_url ) ) ), schedules ( scheduled_date, start_time, end_time ), payments!payment_id ( receipt_number, status )`

const TRIAL_LIST_COLUMNS_INNER_CLASS =
 `id, student_id, class_id, schedule_id, trial_date, trial_type, status, remarks, payment_id, outcome, outcome_reason, outcome_note, outcome_at, converted_enrollment_id, converted_payment_id, counts_toward_headcount, ${TRIAL_COMMENT_COLUMNS}, students ( full_name, grade, registration_status, whatsapp, student_phone, parent_phone ), classes!inner ( subject, class_kind, course_code_full, academic_year_id, price_per_lesson, courses ( course_name, course_mode, price_per_lesson ), teacher_id, teachers ( full_name, teachers_private ( whatsapp_group_url ) ) ), schedules ( scheduled_date, start_time, end_time ), payments!payment_id ( receipt_number, status )`

const TRIAL_CLOSED_STATUS_OR = "status.ilike.%取消%,status.ilike.%完成%"

export type TrialOpsListResult = {
 rows: TrialManageRow[]
 hiddenOlderCount: number
}

function trialRowHasClassLabel(row: TrialManageRow): boolean {
 const label = (row.class_subject ?? "").trim()
 return label !== "" && label !== "—"
}

function mergeTrialRows(parts: TrialManageRow[][]): TrialManageRow[] {
 const byId = new Map<string, TrialManageRow>()
 for (const part of parts) {
  for (const row of part) {
   const prev = byId.get(row.id)
   if (prev && trialRowHasClassLabel(prev) && !trialRowHasClassLabel(row)) continue
   byId.set(row.id, row)
  }
 }
 return [...byId.values()].sort((a, b) => {
  if (a.trial_date !== b.trial_date) return b.trial_date.localeCompare(a.trial_date)
  return b.id.localeCompare(a.id)
 })
}

export type TrialClassLabelPatch = ClassLabelPatch
export { classLabelPatchFromClassRow }

/** 試堂列的班名以 class_id 為準（已完成／已轉化同樣寫明）。 */
export function applyClassLabelsToTrialRows(
 rows: TrialManageRow[],
 byClassId: Map<string, ClassLabelPatch>
): TrialManageRow[] {
 if (byClassId.size === 0) return rows
 return rows.map((row) => {
  const hit = byClassId.get(row.class_id)
  if (!hit) return row
  return { ...row, ...hit }
 })
}

async function fillTrialClassLabels(rows: TrialManageRow[]): Promise<TrialManageRow[]> {
 if (rows.length === 0) return rows
 const byClassId = await fetchClassLabelPatchesByIds(rows.map((r) => r.class_id))
 return applyClassLabelsToTrialRows(rows, byClassId)
}

async function mapTrialListResult(
 result: { data: unknown; error: unknown },
 attended: Set<string>
): Promise<TrialManageRow[]> {
 if (result.error) throw result.error
 const raw = (result.data as Record<string, unknown>[] | null) ?? []
 return raw.map((row) => {
  const sid = String(row.schedule_id ?? "")
  return mapRow(row, attended.has(sid))
 })
}

async function mapTrialListResultOptional(
 result: { data: unknown; error: unknown },
 attended: Set<string>,
 label: string
): Promise<TrialManageRow[]> {
 if (result.error) {
  console.warn(`[fetchTrialsWithRelations] ${label}`, result.error)
  return []
 }
 const raw = (result.data as Record<string, unknown>[] | null) ?? []
 return raw.map((row) => {
  const sid = String(row.schedule_id ?? "")
  return mapRow(row, attended.has(sid))
 })
}

async function attachAttendance(rows: TrialManageRow[]): Promise<TrialManageRow[]> {
 const scheduleIds = [...new Set(rows.map((r) => r.schedule_id).filter(Boolean))]
 const attended = await fetchScheduleIdsThatHaveAttendance(scheduleIds)
 const statusByPair = await fetchAttendanceStatusByStudentSchedule(rows)
 return rows.map((r) => ({
  ...r,
  roll_call_done: attended.has(r.schedule_id),
  attendance_status: statusByPair.get(`${r.schedule_id}\t${r.student_id}`) ?? null,
 }))
}

async function fetchAttendanceStatusByStudentSchedule(
 rows: { schedule_id: string; student_id: string }[]
): Promise<Map<string, string>> {
 const out = new Map<string, string>()
 if (!supabase || rows.length === 0) return out
 const scheduleIds = [...new Set(rows.map((r) => r.schedule_id).filter(Boolean))]
 const studentIds = [...new Set(rows.map((r) => r.student_id).filter(Boolean))]
 if (scheduleIds.length === 0 || studentIds.length === 0) return out
 const chunks = await forEachIdChunk(scheduleIds, DEFAULT_ID_CHUNK, async (slice) => {
  const { data, error } = await supabase!
   .from("attendance_details")
   .select("schedule_id, student_id, status")
   .in("schedule_id", slice)
   .in("student_id", studentIds)
  if (error) throw error
  return data ?? []
 })
 for (const row of chunks.flat()) {
  const r = row as { schedule_id?: string; student_id?: string; status?: string | null }
  const key = `${String(r.schedule_id ?? "")}\t${String(r.student_id ?? "")}`
  const status = String(r.status ?? "").trim()
  if (!key.trim() || !status) continue
  const prev = out.get(key)
  if (!prev || (isActualPresentStatus(status) && !isActualPresentStatus(prev))) {
   out.set(key, status)
  }
 }
 return out
}

/**
 * 試堂管理列表。試堂列是歷史紀錄：已完成／已轉化仍回傳，並寫明原試堂班別。
 * 預設：未完成不限年；已完成／取消跟日常營運窗（更舊學年另載入，不是刪除）。
 */
export async function fetchTrialsWithRelations(opts?: {
 includeOlderYears?: boolean
}): Promise<TrialOpsListResult> {
 if (!supabase) return { rows: [], hiddenOlderCount: 0 }
 const includeOlder = Boolean(opts?.includeOlderYears) || !isSoftArchiveQueriesEnabled()

 const runFull = async () => {
  const { data, error } = await supabase!
   .from("trial_sessions")
   .select(TRIAL_LIST_COLUMNS)
   .order("trial_date", { ascending: false })
   .order("created_at", { ascending: false })
  if (error) throw error
  const raw = data ?? []
  const scheduleIds = [
   ...new Set(raw.map((x) => String((x as { schedule_id?: string }).schedule_id ?? "")).filter(Boolean)),
  ]
  const attended = await fetchScheduleIdsThatHaveAttendance(scheduleIds)
  const mapped = raw.map((x) => {
   const row = x as Record<string, unknown>
   return mapRow(row, attended.has(String(row.schedule_id ?? "")))
  })
  return {
   rows: await attachAttendance(await fillTrialClassLabels(mapped)),
   hiddenOlderCount: 0,
  }
 }

 if (includeOlder) return runFull()

 const window = await fetchOpsAcademicYearWindow()
 if (!window || window.ids.length === 0) return runFull()

 const openQ = supabase
  .from("trial_sessions")
  .select(TRIAL_LIST_COLUMNS)
  .not("status", "ilike", "%取消%")
  .not("status", "ilike", "%完成%")
 const closedInWindowQ = supabase
  .from("trial_sessions")
  .select(TRIAL_LIST_COLUMNS_INNER_CLASS)
  .or(TRIAL_CLOSED_STATUS_OR)
  .in("classes.academic_year_id", window.ids)
 const closedNoClassQ = supabase
  .from("trial_sessions")
  .select(TRIAL_LIST_COLUMNS)
  .or(TRIAL_CLOSED_STATUS_OR)
  .is("class_id", null)
 // 學年空白必須 classes!inner：否則 PostgREST 只過濾 embed、父列仍全回。
 // 已完成列仍回傳；班名另以 class_id 補上。
 const closedNullYearQ = supabase
  .from("trial_sessions")
  .select(TRIAL_LIST_COLUMNS_INNER_CLASS)
  .or(TRIAL_CLOSED_STATUS_OR)
  .not("class_id", "is", null)
  .is("classes.academic_year_id", null)
 const allClosedCountQ = supabase
  .from("trial_sessions")
  .select("id", { count: "exact", head: true })
  .or(TRIAL_CLOSED_STATUS_OR)
 const inWindowCountQ = supabase
  .from("trial_sessions")
  .select("id, classes!inner(academic_year_id)", { count: "exact", head: true })
  .or(TRIAL_CLOSED_STATUS_OR)
  .in("classes.academic_year_id", window.ids)
 const noClassCountQ = supabase
  .from("trial_sessions")
  .select("id", { count: "exact", head: true })
  .or(TRIAL_CLOSED_STATUS_OR)
  .is("class_id", null)
 const nullYearCountQ = supabase
  .from("trial_sessions")
  .select("id, classes!inner(academic_year_id)", { count: "exact", head: true })
  .or(TRIAL_CLOSED_STATUS_OR)
  .not("class_id", "is", null)
  .is("classes.academic_year_id", null)

 const [
  openRes,
  closedInWindowRes,
  closedNoClassRes,
  closedNullYearRes,
  allClosed,
  inWindowCount,
  noClassCount,
  nullYearCount,
 ] = await Promise.all([
  openQ,
  closedInWindowQ,
  closedNoClassQ,
  closedNullYearQ,
  headCountOrNull(allClosedCountQ),
  headCountOrNull(inWindowCountQ),
  headCountOrNull(noClassCountQ),
  headCountOrNull(nullYearCountQ),
 ])
 if (openRes.error) throw openRes.error
 if (closedInWindowRes.error) throw closedInWindowRes.error

 const keptWithoutYear =
  noClassCount != null && nullYearCount != null ? noClassCount + nullYearCount : null

 const merged = mergeTrialRows([
  ...(await Promise.all([
   mapTrialListResult({ data: openRes.data, error: null }, new Set()),
   mapTrialListResult({ data: closedInWindowRes.data, error: null }, new Set()),
   mapTrialListResultOptional({ data: closedNoClassRes.data, error: closedNoClassRes.error }, new Set(), "closedNoClass"),
   mapTrialListResultOptional({ data: closedNullYearRes.data, error: closedNullYearRes.error }, new Set(), "closedNullYear"),
  ])),
 ])

 return {
  rows: await attachAttendance(await fillTrialClassLabels(merged)),
  hiddenOlderCount: hiddenOlderCountFromParts(allClosed, inWindowCount, keptWithoutYear),
 }
}

export type TeacherTrialRow = {
 id: string
 student_id: string
 class_id: string
 schedule_id: string
 trial_date: string
 trial_type: string
 status: string
 remarks: string | null
 student_name: string | null
 student_grade: string | null
 student_registration: "已註冊" | "非注冊" | null
 class_label: string
 course_code_full: string | null
 academic_year_id: string | null
 schedule_teacher_id: string | null
 schedule_teacher_name: string | null
 sched_date: string | null
 sched_start: string | null
 sched_end: string | null
 outcome: TrialOutcome
 outcome_reason: string | null
 outcome_note: string | null
 outcome_at: string | null
 roll_call_done: boolean
 attendance_status: string | null
 teacher_comment: string | null
 teacher_comment_at: string | null
 teacher_comment_by_name: string | null
 teacher_comment_edited_at: string | null
}

const TEACHER_TRIAL_LIST_COLUMNS =
 `id, student_id, class_id, schedule_id, trial_date, trial_type, status, remarks, outcome, outcome_reason, outcome_note, outcome_at, ${TRIAL_COMMENT_COLUMNS}, students ( full_name, grade, registration_status ), classes!inner ( subject, class_kind, course_code_full, academic_year_id, teacher_id, courses ( course_name ) ), schedules ( scheduled_date, start_time, end_time, teacher_id, teachers!schedules_teacher_id_fkey ( full_name ) )`

function embedRecord(raw: unknown): Record<string, unknown> | null {
 if (raw == null) return null
 if (Array.isArray(raw)) {
  const first = raw[0]
  return first != null && typeof first === "object" ? (first as Record<string, unknown>) : null
 }
 return typeof raw === "object" ? (raw as Record<string, unknown>) : null
}

function mapTeacherTrialRow(row: Record<string, unknown>): TeacherTrialRow {
 const st = embedRecord(row.students)
 const cls = embedRecord(row.classes)
 const sc = embedRecord(row.schedules)
 const scheduleTeacher = embedRecord(sc?.teachers)
 const commentAuthor = embedRecord(row.comment_author)
 const sub = cls?.subject != null ? String(cls.subject) : "—"
 const code = cls?.course_code_full != null ? String(cls.course_code_full) : null
 const course = embedRecord(cls?.courses)
 const courseName = course?.course_name != null ? String(course.course_name) : null
 const registrationRaw = st?.registration_status != null ? String(st.registration_status) : ""
 return {
  id: String(row.id),
  student_id: String(row.student_id ?? ""),
  class_id: String(row.class_id ?? ""),
  schedule_id: String(row.schedule_id ?? ""),
  trial_date: String(row.trial_date ?? "").slice(0, 10),
  trial_type: String(row.trial_type ?? ""),
  status: String(row.status ?? ""),
  remarks: row.remarks != null ? String(row.remarks) : null,
  student_name: st?.full_name != null ? String(st.full_name) : null,
  student_grade: st?.grade != null ? String(st.grade) : null,
  student_registration: st
   ? registrationRaw.includes("非注冊")
    ? "非注冊"
    : "已註冊"
   : null,
  class_label: formatClassLabel({ subject: sub, courseCode: code, courseName }),
  course_code_full: code,
  academic_year_id: cls?.academic_year_id != null ? String(cls.academic_year_id) : null,
  schedule_teacher_id: sc?.teacher_id != null ? String(sc.teacher_id) : null,
  schedule_teacher_name: scheduleTeacher?.full_name != null ? String(scheduleTeacher.full_name) : null,
  sched_date: sc?.scheduled_date != null ? String(sc.scheduled_date).slice(0, 10) : null,
  sched_start: sc?.start_time != null ? String(sc.start_time) : null,
  sched_end: sc?.end_time != null ? String(sc.end_time) : null,
  outcome: normalizeTrialOutcome(row.outcome != null ? String(row.outcome) : "open"),
  outcome_reason: row.outcome_reason != null ? String(row.outcome_reason) : null,
  outcome_note: row.outcome_note != null ? String(row.outcome_note) : null,
  outcome_at: row.outcome_at != null ? String(row.outcome_at) : null,
  roll_call_done: false,
  attendance_status: null,
  teacher_comment: row.teacher_comment != null ? String(row.teacher_comment) : null,
  teacher_comment_at: row.teacher_comment_at != null ? String(row.teacher_comment_at) : null,
  teacher_comment_by_name:
   commentAuthor?.full_name != null ? String(commentAuthor.full_name) : null,
  teacher_comment_edited_at:
   row.teacher_comment_edited_at != null ? String(row.teacher_comment_edited_at) : null,
 }
}

async function attachTeacherTrialAttendance(rows: TeacherTrialRow[]): Promise<TeacherTrialRow[]> {
 if (rows.length === 0) return rows
 const scheduleIds = [...new Set(rows.map((r) => r.schedule_id).filter(Boolean))]
 let attended = new Set<string>()
 let statusByPair = new Map<string, string>()
 try {
  attended = await fetchScheduleIdsThatHaveAttendance(scheduleIds)
  statusByPair = await fetchAttendanceStatusByStudentSchedule(rows)
 } catch (error) {
  console.warn("[fetchTrialsForTeacher] attendance", error)
 }
 return rows.map((r) => ({
  ...r,
  roll_call_done: attended.has(r.schedule_id),
  attendance_status: statusByPair.get(`${r.schedule_id}\t${r.student_id}`) ?? null,
 }))
}

export type TeacherTrialSemester = TeacherHomeSemesterRange & {
 /** 含今天的期數名稱，例如上學期。對不上期數時為 null。 */
 label: string | null
}

async function resolveTeacherTrialSemester(asOfYmd: string): Promise<TeacherTrialSemester | null> {
 const years = await fetchAcademicYearsWithDates()
 const yearLabel = resolveCurrentAcademicYearLabel(years, asOfYmd)
 const currentYear = years.find((year) => year.label.trim() === (yearLabel ?? ""))
 const periods = currentYear ? await fetchAcademicYearPeriods(currentYear.id) : []
 const range = resolveSemesterDateRange({ asOfYmd, years, periods })
 if (!range) return null
 const period = periods.find((item) => asOfYmd >= item.startDate && asOfYmd <= item.endDate)
 return { ...range, label: period?.label?.trim() || null }
}

/**
 * 老師試堂學生。只查班別任教老師為本人、且試堂日在當下學期的列。不嵌收款。
 */
export async function fetchTrialsForTeacher(
 teacherId: string
): Promise<{ rows: TeacherTrialRow[]; semester: TeacherTrialSemester | null }> {
 if (!supabase || !teacherId) return { rows: [], semester: null }
 const asOfYmd = localYmd()
 const semester = await resolveTeacherTrialSemester(asOfYmd)
 if (!semester) return { rows: [], semester: null }
 const { data, error } = await supabase
  .from("trial_sessions")
  .select(TEACHER_TRIAL_LIST_COLUMNS)
  .eq("classes.teacher_id", teacherId)
  .gte("trial_date", semester.startYmd)
  .lte("trial_date", semester.endYmd)
  .order("trial_date", { ascending: false })
  .order("created_at", { ascending: false })
 if (error) throw error
 const mapped = await attachTeacherTrialAttendance(
  ((data ?? []) as Record<string, unknown>[]).map(mapTeacherTrialRow)
 )
 return {
  rows: filterTeacherTrialsBySemester(mapped, semester),
  semester,
 }
}

function trialClockLabel(start: string | null | undefined, end: string | null | undefined): string | null {
 const a = start ? String(start).slice(0, 5) : ""
 const b = end ? String(end).slice(0, 5) : ""
 if (!a || !b) return null
 return `${a}–${b}`
}

function isTrialStatusEligibleForComment(status: string): boolean {
 return !trialIsCancelled(status) && !trialIsAwaitingReschedule(status)
}

export type PendingTrialCommentRow = {
 trialId: string
 scheduleId: string
 studentId: string
 classId: string
 studentName: string
 studentGrade: string | null
 classLabel: string
 trialDate: string
 timeLabel: string | null
}

type PendingTrialCommentQueryOpts = {
 teacherId?: string
 scheduleIds?: string[]
 studentIds?: string[]
 /** 首頁待辦：不含未來試堂日 */
 throughYmd?: string | null
}

async function fetchPendingTrialCommentCandidates(
 opts: PendingTrialCommentQueryOpts
): Promise<PendingTrialCommentRow[]> {
 if (!supabase) return []
 let q = supabase
  .from("trial_sessions")
  .select(
   "id, student_id, class_id, schedule_id, trial_date, status, outcome, teacher_comment, students ( full_name, grade ), classes ( subject, course_code_full, courses ( course_name ) ), schedules!inner ( scheduled_date, start_time, end_time, teacher_id )"
  )
  .eq("outcome", "open")
  .is("teacher_comment", null)
  .gt("trial_date", TRIAL_TEACHER_COMMENT_LIVE_DATE)
 if (opts.throughYmd) q = q.lte("trial_date", opts.throughYmd)
 if (opts.teacherId) q = q.eq("schedules.teacher_id", opts.teacherId)
 if (opts.scheduleIds && opts.scheduleIds.length > 0) q = q.in("schedule_id", opts.scheduleIds)
 if (opts.studentIds && opts.studentIds.length > 0) q = q.in("student_id", opts.studentIds)
 const { data, error } = await q
 if (error) throw error
 const mapped: PendingTrialCommentRow[] = []
 for (const row of data ?? []) {
  const r = row as Record<string, unknown>
  const status = String(r.status ?? "")
  if (!isTrialStatusEligibleForComment(status)) continue
  const st = r.students as Record<string, unknown> | null
  const cls = r.classes as Record<string, unknown> | null
  const sc = r.schedules as Record<string, unknown> | null
  const sub = cls?.subject != null ? String(cls.subject) : "—"
  const code = cls?.course_code_full != null ? String(cls.course_code_full) : ""
  const course = cls?.courses as Record<string, unknown> | null
  const courseName = course?.course_name != null ? String(course.course_name) : null
  mapped.push({
   trialId: String(r.id),
   scheduleId: String(r.schedule_id ?? ""),
   studentId: String(r.student_id ?? ""),
   classId: String(r.class_id ?? ""),
   studentName: st?.full_name != null ? String(st.full_name) : "—",
   studentGrade: st?.grade != null ? String(st.grade) : null,
   classLabel: formatClassLabel({ subject: sub, courseCode: code, courseName }),
   trialDate: String(r.trial_date ?? ""),
   timeLabel: trialClockLabel(
    sc?.start_time != null ? String(sc.start_time) : null,
    sc?.end_time != null ? String(sc.end_time) : null
   ),
  })
 }
 return mapped
}

async function keepActuallyPresentUnenrolled(
 rows: PendingTrialCommentRow[]
): Promise<PendingTrialCommentRow[]> {
 if (!supabase || rows.length === 0) return []
 const statusByPair = await fetchAttendanceStatusByStudentSchedule(
  rows.map((r) => ({ schedule_id: r.scheduleId, student_id: r.studentId }))
 )
 const present = rows.filter((r) =>
  isActualPresentStatus(statusByPair.get(`${r.scheduleId}\t${r.studentId}`))
 )
 if (present.length === 0) return []
 const studentIds = [...new Set(present.map((r) => r.studentId))]
 const { data, error } = await supabase
  .from("student_class_enrollments")
  .select("student_id, class_id")
  .eq("status", "就讀中")
  .in("student_id", studentIds)
 if (error) throw error
 const enrolled = new Set(
  (data ?? []).map((row) => {
   const r = row as { student_id?: string; class_id?: string }
   return `${String(r.class_id ?? "")}\t${String(r.student_id ?? "")}`
  })
 )
 return present.filter((r) => !enrolled.has(`${r.classId}\t${r.studentId}`))
}

export async function fetchPendingTrialCommentsForTeacher(
 teacherId: string,
 todayYmd: string
): Promise<PendingTrialCommentRow[]> {
 if (!teacherId) return []
 const rows = await fetchPendingTrialCommentCandidates({
  teacherId,
  throughYmd: todayYmd,
 })
 return keepActuallyPresentUnenrolled(rows)
}

export async function fetchUnwrittenTrialCommentsForPresentStudents(opts: {
 scheduleIds: string[]
 studentIds: string[]
}): Promise<PendingTrialCommentRow[]> {
 if (opts.scheduleIds.length === 0 || opts.studentIds.length === 0) return []
 const rows = await fetchPendingTrialCommentCandidates({
  scheduleIds: opts.scheduleIds,
  studentIds: opts.studentIds,
 })
 return keepActuallyPresentUnenrolled(rows)
}

export async function fetchTrialCommentFieldsForSchedules(
 scheduleIds: string[]
): Promise<Map<string, { trialId: string; trialDate: string; teacherCommentAt: string | null }>> {
 const out = new Map<string, { trialId: string; trialDate: string; teacherCommentAt: string | null }>()
 if (!supabase || scheduleIds.length === 0) return out
 const chunks = await forEachIdChunk(scheduleIds, DEFAULT_ID_CHUNK, async (slice) => {
  const { data, error } = await supabase!
   .from("trial_sessions")
   .select("id, student_id, trial_date, teacher_comment_at")
   .in("schedule_id", slice)
  if (error) throw error
  return data ?? []
 })
 for (const row of chunks.flat()) {
  const r = row as {
   id?: string
   student_id?: string
   trial_date?: string
   teacher_comment_at?: string | null
  }
  const studentId = String(r.student_id ?? "")
  if (!studentId || out.has(studentId)) continue
  out.set(studentId, {
   trialId: String(r.id ?? ""),
   trialDate: String(r.trial_date ?? ""),
   teacherCommentAt: r.teacher_comment_at != null ? String(r.teacher_comment_at) : null,
  })
 }
 return out
}

export async function saveTrialTeacherComment(trialId: string, comment: string): Promise<void> {
 if (!supabase) throw new Error("Supabase 未設定")
 const { error } = await supabase.rpc("save_trial_teacher_comment", {
  p_trial_id: trialId,
  p_comment: comment,
 })
 if (error) throw error
}

export async function updateTrialSession(
 id: string,
 patch: { status?: string; remarks?: string | null },
 options?: TrialAttendanceChangeOptions
): Promise<void> {
 if (!supabase) throw new Error("Supabase 未設定")
 const nextStatus = patch.status != null ? String(patch.status) : ""
 const cancelling = nextStatus.includes("取消")
 const releasingSchedule = trialIsAwaitingReschedule(nextStatus)
 if (releasingSchedule) {
  await assertTrialReleaseKeepsAttendance(id)
 } else if (cancelling) {
  const hits = await previewTrialAttendanceImpact(id)
  await applyTrialAttendanceDeletes(id, hits, options, "trial_cancel")
 }
 const { error } = await supabase
  .from("trial_sessions")
  .update({ ...patch, updated_at: new Date().toISOString() })
  .eq("id", id)
 if (error) {
  if (cancelling && options?.attendanceAction === "delete") {
   throw new Error(
    `出席已刪、試堂狀態未更新，請重試。原錯誤：${error.message}`
   )
  }
  throw error
 }
}

export async function deleteTrialSession(
 id: string,
 options?: TrialAttendanceChangeOptions
): Promise<void> {
 if (!supabase) throw new Error("Supabase 未設定")
 const { data: row, error: loadErr } = await supabase
  .from("trial_sessions")
  .select("id, student_id, class_id, schedule_id, payment_id, status")
  .eq("id", id)
  .maybeSingle()
 if (loadErr) throw loadErr
 if (!row) throw new Error("找不到試堂紀錄")
 const hits = await previewTrialAttendanceImpact(id)
 await applyTrialAttendanceDeletes(id, hits, options, "trial_delete")
 const { logMgmtAuditActionOrThrow } = await import("@/services/mgmtGodViewQueries")
 await logMgmtAuditActionOrThrow({
  action: "trial_delete",
  detail: JSON.stringify({
   trialId: id,
   student_id: (row as { student_id?: string }).student_id ?? null,
   class_id: (row as { class_id?: string }).class_id ?? null,
   schedule_id: (row as { schedule_id?: string }).schedule_id ?? null,
   payment_id: (row as { payment_id?: string | null }).payment_id ?? null,
   status: (row as { status?: string }).status ?? null,
  }),
 })
 const { error } = await supabase.from("trial_sessions").delete().eq("id", id)
 if (error) {
  if (hits.length > 0 && options?.attendanceAction === "delete") {
   throw new Error(`出席已刪、試堂列未刪，請重試。原錯誤：${error.message}`)
  }
  throw error
 }
}

function isTrialStatusOpen(status: string | null | undefined): boolean {
 const s = String(status ?? "")
 return !s.includes("完成") && !s.includes("取消")
}

/** 同班多筆未掛收據時，掛最近試堂日那一組（連堂同日會一併掛）。 */
export function pickOpenTrialIdsForPaymentLink(
 open: Array<{ id: string; trialDate: string }>
): { trialIds: string[]; leftoverCount: number } {
 if (open.length === 0) return { trialIds: [], leftoverCount: 0 }
 const latest = open.reduce((max, row) => {
  const d = String(row.trialDate ?? "").slice(0, 10)
  return d > max ? d : max
 }, "")
 const trialIds = open
  .filter((row) => String(row.trialDate ?? "").slice(0, 10) === latest)
  .map((row) => row.id)
 return { trialIds, leftoverCount: open.length - trialIds.length }
}

export type TrialPaymentLinkPlan =
 | { action: "link"; trialIds: string[]; leftoverCount: number }
 | { action: "already-linked"; trialIds: string[]; leftoverCount: number }
 | { action: "skip" }

/**
 * 收款頁會呼叫兩次（insertPaymentRecord → markPaymentReceived，再 linkTrialsAfterPayment）。
 * 第二次若把「已掛此單」當成沒有開著試堂，會誤報「部分試堂未自動關聯」。
 */
export function resolveTrialPaymentLinkPlan(params: {
 unlinkedOpen: Array<{ id: string; trialDate: string }>
 alreadyOnThisPaymentIds: string[]
}): TrialPaymentLinkPlan {
 const already = [
  ...new Set(params.alreadyOnThisPaymentIds.map((id) => id.trim()).filter(Boolean)),
 ]
 if (already.length > 0) {
  return {
   action: "already-linked",
   trialIds: already,
   leftoverCount: params.unlinkedOpen.length,
  }
 }
 const picked = pickOpenTrialIdsForPaymentLink(params.unlinkedOpen)
 if (picked.trialIds.length === 0) return { action: "skip" }
 return { action: "link", trialIds: picked.trialIds, leftoverCount: picked.leftoverCount }
}

function parseTrialHm(raw: string | null | undefined): number | null {
 if (!raw) return null
 return parseHm(String(raw).slice(0, 5))
}

function trialSlotBounds(
 startRaw: string | null | undefined,
 endRaw: string | null | undefined
): { a: number; b: number } | null {
 const a = parseTrialHm(startRaw)
 if (a == null) return null
 const end = parseTrialHm(endRaw)
 const b = end == null || end <= a ? a + LESSON_SLOT_DURATION_MIN : end
 return { a, b }
}

export async function insertTrialSession(row: {
 student_id: string
 schedule_id: string
 class_id: string
 trial_date: string
 trial_type: string
 status?: string
 remarks?: string | null
 payment_id?: string | null
 /** 計人頭：true／false；免費須手選，不可省略 */
 counts_toward_headcount: boolean
}): Promise<string> {
 if (!supabase) throw new Error("Supabase 未設定")

 const today = localYmd()
 const trialDate = String(row.trial_date ?? "").slice(0, 10)
 if (trialDate && trialDate < today) {
  throw new Error("不可新增過去日期的試堂")
 }

 const { data: enrRows, error: enrErr } = await supabase
  .from("student_class_enrollments")
  .select("id")
  .eq("student_id", row.student_id)
  .eq("class_id", row.class_id)
  .eq("status", "就讀中")
  .limit(1)
 if (enrErr) throw enrErr
 if ((enrRows ?? []).length > 0) {
  throw new Error("此學生已報讀該班別，請直接點名／跟進，無需再新增試堂")
 }

 const scheduleIds = await fetchConsecutiveScheduleIds(row.schedule_id)

 const { data: schedRows, error: schedErr } = await supabase
  .from("schedules")
  .select("id, class_id, scheduled_date, start_time, end_time, status")
  .in("id", scheduleIds)
 if (schedErr) throw schedErr
 const byId = new Map(
  (schedRows ?? []).map((r) => {
   const s = r as {
    id: string
    class_id: string
    scheduled_date: string
    start_time: string | null
    end_time: string | null
    status: string
   }
   return [String(s.id), s] as const
  })
 )
 for (const sid of scheduleIds) {
  const s = byId.get(sid)
  if (!s) throw new Error("試堂排程不存在或已失效")
  if (String(s.class_id) !== row.class_id) {
   throw new Error("試堂排程必須屬於所選班別")
  }
  if (String(s.status ?? "").includes("取消")) {
   throw new Error("不可對已取消的排程新增試堂")
  }
  const d = String(s.scheduled_date ?? "").slice(0, 10)
  if (d && d < today) throw new Error("不可新增過去日期的試堂")
 }

 const { data: existingDup, error: dupErr } = await supabase
  .from("trial_sessions")
  .select("id, status, schedule_id")
  .eq("student_id", row.student_id)
  .in("schedule_id", scheduleIds)
 if (dupErr) throw dupErr
 const openDup = (existingDup ?? []).filter((r) =>
  isTrialStatusOpen((r as { status?: string }).status)
 )
 if (openDup.length > 0) {
  throw new Error("此學生對該排程已有未結案試堂，不可重複新增")
 }

 const { data: otherTrials, error: otherErr } = await supabase
  .from("trial_sessions")
  .select("id, status, schedule_id, schedules ( scheduled_date, start_time, end_time, status )")
  .eq("student_id", row.student_id)
 if (otherErr) throw otherErr
 for (const sid of scheduleIds) {
  const neu = byId.get(sid)!
  const nb = trialSlotBounds(neu.start_time, neu.end_time)
  if (!nb) continue
  const neuDate = String(neu.scheduled_date ?? "").slice(0, 10)
  for (const raw of otherTrials ?? []) {
   const ot = raw as {
    status?: string
    schedule_id?: string
    schedules?: {
     scheduled_date?: string
     start_time?: string | null
     end_time?: string | null
     status?: string
    } | null
   }
   if (!isTrialStatusOpen(ot.status)) continue
   if (scheduleIds.includes(String(ot.schedule_id ?? ""))) continue
   const sc = ot.schedules
   if (!sc) continue
   if (String(sc.status ?? "").includes("取消")) continue
   if (String(sc.scheduled_date ?? "").slice(0, 10) !== neuDate) continue
   const eb = trialSlotBounds(sc.start_time ?? null, sc.end_time ?? null)
   if (!eb) continue
   if (intervalsOverlapMinutes(nb.a, nb.b, eb.a, eb.b)) {
    throw new Error(
     `試堂時段與該生另一未結案試堂衝突（${neuDate} ${String(neu.start_time ?? "").slice(0, 5)}）`
    )
   }
  }
 }

 const { findStudentConflictsWithScheduleSlot } = await import("@/services/studentQueries")
 for (const sid of scheduleIds) {
  const neu = byId.get(sid)!
  const conflicts = await findStudentConflictsWithScheduleSlot({
   studentId: row.student_id,
   scheduleId: sid,
   scheduledDate: String(neu.scheduled_date ?? "").slice(0, 10),
   startTime: neu.start_time,
   endTime: neu.end_time,
   classLabel: "試堂排程",
  })
  if (conflicts.length > 0) {
   const c = conflicts[0]!
   throw new Error(
    `試堂時段與學生已報讀班別衝突：${c.date} ${c.newTime} 與「${c.existingClassLabel}」${c.existingTime}`
   )
  }
 }

 const createdIds = new Map<string, string>()
 for (const scheduleId of scheduleIds) {
  const { data, error } = await supabase
   .from("trial_sessions")
   .insert({
    student_id: row.student_id,
    schedule_id: scheduleId,
    class_id: row.class_id,
    trial_date: row.trial_date,
    trial_type: row.trial_type,
    status: row.status ?? "已預約",
    remarks: row.remarks ?? null,
    payment_id: row.payment_id ?? null,
    counts_toward_headcount: row.counts_toward_headcount,
   })
   .select("id")
   .maybeSingle()
  if (error) {
   const code = (error as { code?: string }).code
   if (code === "23505") {
    throw new Error("此學生對該排程已有未結案試堂，不可重複新增")
   }
   throw error
  }
  const id = data?.id != null ? String(data.id) : ""
  if (id) createdIds.set(scheduleId, id)
 }
 return createdIds.get(row.schedule_id) ?? [...createdIds.values()][0] ?? ""
}

/** 依每堂收費金額推斷試堂類型（列表篩選／標籤用） */
export function trialTypeFromUnitPrice(
 unitPrice: number,
 classPricePerLesson?: number | null
): string {
 const unit = Math.round(Number(unitPrice) * 100) / 100
 if (!(unit > 0)) return "免費試堂"
 const base =
  classPricePerLesson != null && Number(classPricePerLesson) > 0
   ? Math.round(Number(classPricePerLesson) * 100) / 100
   : null
 if (base != null) {
  const half = Math.round(base * 0.5 * 100) / 100
  if (Math.abs(unit - half) < 0.005) return "半價試堂"
  if (Math.abs(unit - base) < 0.005) return "原價試堂"
 }
 return "原價試堂"
}

/** @deprecated 試堂頁唔再內嵌收費；請 insertTrialSession 後去 /Payments，再 linkOpenTrialsToPayment。 */
export async function insertPaidTrialSession(params: {
 studentId: string
 classId: string
 scheduleId: string
 trialDate: string
 trialType: string
 remarks?: string | null
 paymentMethod: string
 /** 每堂單價（連堂會按節數加總） */
 unitPrice: number
}): Promise<{ paymentId: string; receiptNumber: string | null }> {
 if (trialTypeCategory(params.trialType) === "free") {
  throw new Error("免費試堂無需先收費，請直接建立試堂")
 }
 const scheduleIds = await fetchConsecutiveScheduleIds(params.scheduleId)
 const lessons = Math.max(1, scheduleIds.length)
 const unit = Math.max(0, Number(params.unitPrice))
 const amount = Math.round(unit * lessons * 100) / 100
 if (amount <= 0) throw new Error("試堂金額須大於 0")

 const { insertPaymentRecord, PAYMENT_STATUS } = await import("@/services/paymentQueries")
 const paymentId = await insertPaymentRecord({
  studentId: params.studentId,
  paymentDate: localYmd(),
  totalAmount: amount,
  subtotalAmount: amount,
  paymentMethod: params.paymentMethod,
  status: PAYMENT_STATUS.received,
  remarks: `試堂（${params.trialType}）`,
  receiptKind: "RC",
  details: [
   {
    classId: params.classId,
    lessonCount: lessons,
    amount,
    description: `試堂 ${params.trialType}`,
   },
  ],
 })

 await insertTrialSession({
  student_id: params.studentId,
  class_id: params.classId,
  schedule_id: params.scheduleId,
  trial_date: params.trialDate,
  trial_type: params.trialType,
  status: "已預約",
  remarks: params.remarks ?? null,
  payment_id: paymentId,
  counts_toward_headcount: true,
 })

 if (!supabase) throw new Error("Supabase 未設定")
 const { data: pay, error } = await supabase
  .from("payments")
  .select("receipt_number")
  .eq("id", paymentId)
  .maybeSingle()
 if (error) throw error
 return {
  paymentId,
  receiptNumber: pay?.receipt_number != null ? String(pay.receipt_number) : null,
 }
}


/** 明細描述是否試堂收費 */
export function isTrialPaymentDetailDescription(description: string | null | undefined): boolean {
 return String(description ?? "").includes("試堂")
}

export type LinkOpenTrialsToPaymentResult = {
 linkedTrialIds: string[]
 skippedMessages: string[]
}

/**
 * 已收款單據回寫開著試堂的 payment_id，並通知老師（上點名紙條件）。
 * 同生＋班：掛最近試堂日那一組（連堂同日多筆一併掛）；較早的未掛列會提示。
 * 已掛此單的重試視為成功（不出「未自動關聯」），且不重發老師通知。
 * 待收款／未收款單據不可呼叫（應在確認收款後才掛）。
 */
export async function linkOpenTrialsToPayment(params: {
 paymentId: string
 studentId: string
 details: Array<{ classId: string | null; description?: string | null }>
}): Promise<LinkOpenTrialsToPaymentResult> {
 if (!supabase) throw new Error("Supabase 未設定")
 const linkedTrialIds: string[] = []
 const newlyLinkedIds: string[] = []
 const skippedMessages: string[] = []
 const { data: payRow, error: payErr } = await supabase
  .from("payments")
  .select("id, status")
  .eq("id", params.paymentId)
  .maybeSingle()
 if (payErr) throw payErr
 if (!payRow) throw new Error("找不到繳費紀錄")
 if (!String((payRow as { status?: string }).status ?? "").includes("已收款")) {
  throw new Error("僅已收款單據可掛試堂；請先確認收款")
 }
 const classIds = [
  ...new Set(
   params.details
    .filter((d) => isTrialPaymentDetailDescription(d.description) && d.classId)
    .map((d) => String(d.classId))
  ),
 ]
 if (classIds.length === 0) return { linkedTrialIds, skippedMessages }

 for (const classId of classIds) {
  const { data: unlinkedRows, error: unlinkedErr } = await supabase
   .from("trial_sessions")
   .select("id, status, trial_date, payment_id")
   .eq("student_id", params.studentId)
   .eq("class_id", classId)
   .is("payment_id", null)
   .order("trial_date", { ascending: false })
  if (unlinkedErr) throw unlinkedErr
  const { data: alreadyRows, error: alreadyErr } = await supabase
   .from("trial_sessions")
   .select("id")
   .eq("student_id", params.studentId)
   .eq("class_id", classId)
   .eq("payment_id", params.paymentId)
  if (alreadyErr) throw alreadyErr
  const alreadyOnThisPaymentIds = (alreadyRows ?? []).map((row) =>
   String((row as { id: string }).id)
  )
  const unlinkedOpen = (unlinkedRows ?? [])
   .filter((row) => isTrialStatusOpen((row as { status?: string }).status))
   .map((row) => ({
    id: String((row as { id: string }).id),
    trialDate: String((row as { trial_date?: string }).trial_date ?? ""),
   }))
  const plan = resolveTrialPaymentLinkPlan({
   unlinkedOpen,
   alreadyOnThisPaymentIds,
  })
  if (plan.action === "already-linked") {
   linkedTrialIds.push(...plan.trialIds)
   if (plan.leftoverCount > 0) {
    skippedMessages.push(`同班另有 ${plan.leftoverCount} 筆較早的開著試堂未掛此單`)
   }
   continue
  }
  if (plan.action === "skip") {
   skippedMessages.push(`該班無未關聯收據的開著試堂`)
   continue
  }
  const { error: upErr } = await supabase
   .from("trial_sessions")
   .update({ payment_id: params.paymentId, updated_at: new Date().toISOString() })
   .in("id", plan.trialIds)
   .is("payment_id", null)
  if (upErr) throw upErr
  linkedTrialIds.push(...plan.trialIds)
  newlyLinkedIds.push(...plan.trialIds)
  if (plan.leftoverCount > 0) {
   skippedMessages.push(`同班另有 ${plan.leftoverCount} 筆較早的開著試堂未掛此單`)
  }
 }
 if (newlyLinkedIds.length > 0) {
  void notifyTeachersOfConfirmedTrials(newlyLinkedIds)
 }
 return { linkedTrialIds, skippedMessages }
}

/**
 * 免費／體驗試堂出 $0 已收款單並掛上指定試堂，令學生出現在點名紙。
 */
export async function issueZeroReceiptForTrialSessions(params: {
 studentId: string
 trialIds: string[]
 trialType: string
}): Promise<{ paymentId: string; linkedTrialIds: string[] }> {
 if (!supabase) throw new Error("Supabase 未設定")
 const ids = [...new Set(params.trialIds.map((id) => id.trim()).filter(Boolean))]
 if (ids.length === 0) throw new Error("沒有可出單的試堂")

 const { data, error } = await supabase
  .from("trial_sessions")
  .select(
   "id, student_id, class_id, status, payment_id, classes ( subject, course_code_full, courses ( course_name ) )"
  )
  .in("id", ids)
 if (error) throw error

 const open = (data ?? []).filter((raw) => {
  const row = raw as {
   student_id?: string
   status?: string
   payment_id?: string | null
  }
  return (
   String(row.student_id ?? "") === params.studentId &&
   isTrialStatusOpen(row.status) &&
   row.payment_id == null
  )
 })
 if (open.length === 0) throw new Error("找不到未掛收據的開著試堂")

 const byClass = new Map<
  string,
  { lessonCount: number; subject: string; courseCode: string; courseName: string | null }
 >()
 const linkedTrialIds: string[] = []
 for (const raw of open) {
  const row = raw as Record<string, unknown>
  const classId = String(row.class_id ?? "")
  if (!classId) continue
  const cls = row.classes as Record<string, unknown> | null
  const course = cls?.courses as Record<string, unknown> | null
  const prev = byClass.get(classId)
  if (prev) {
   prev.lessonCount += 1
  } else {
   byClass.set(classId, {
    lessonCount: 1,
    subject: cls?.subject != null ? String(cls.subject) : "—",
    courseCode: cls?.course_code_full != null ? String(cls.course_code_full) : "",
    courseName: course?.course_name != null ? String(course.course_name) : null,
   })
  }
  linkedTrialIds.push(String(row.id))
 }
 if (byClass.size === 0 || linkedTrialIds.length === 0) {
  throw new Error("找不到可出單的試堂班別")
 }

 const { insertPaymentRecord, PAYMENT_STATUS } = await import("@/services/paymentQueries")
 const details = [...byClass.entries()].map(([classId, info]) => {
  const classLabel = formatClassLabel({
   subject: info.subject,
   courseCode: info.courseCode,
   courseName: info.courseName,
  })
  return {
   classId,
   lessonCount: info.lessonCount,
   amount: 0,
   description: `試堂（${params.trialType}）· ${classLabel}`,
  }
 })
 const paymentId = await insertPaymentRecord({
  studentId: params.studentId,
  paymentDate: localYmd(),
  totalAmount: 0,
  subtotalAmount: 0,
  paymentMethod: "其他",
  status: PAYMENT_STATUS.received,
  remarks: `試堂邀請核准（${params.trialType}）`,
  receiptKind: "RC",
  details,
 })

 const { error: upErr } = await supabase
  .from("trial_sessions")
  .update({ payment_id: paymentId, updated_at: new Date().toISOString() })
  .in("id", linkedTrialIds)
  .is("payment_id", null)
 if (upErr) throw upErr

 void notifyTeachersOfConfirmedTrials(linkedTrialIds)
 return { paymentId, linkedTrialIds }
}

export function trialConfirmedInboxCopy(input: {
 studentName: string
 classLabel: string
 trialDate: string
 startTime?: string | null
 countsTowardHeadcount: boolean | null
}): { title: string; body: string } {
 const time = input.startTime ? String(input.startTime).slice(0, 5) : ""
 const head =
  input.countsTowardHeadcount === true
   ? "計人頭"
   : input.countsTowardHeadcount === false
    ? "唔計人頭"
    : "人頭未選"
 return {
  title: `${input.studentName} 試堂（${input.classLabel}）`,
  body: `${input.trialDate}${time ? ` ${time}` : ""} · ${head}。已確認收款並上點名紙。`,
 }
}

async function notifyTeachersOfConfirmedTrials(trialIds: string[]): Promise<void> {
 if (!supabase || trialIds.length === 0) return
 const { data, error } = await supabase
  .from("trial_sessions")
  .select(
   "id, trial_date, counts_toward_headcount, student_id, class_id, schedule_id, students ( full_name ), classes ( subject, course_code_full, teacher_id, courses ( course_name ) ), schedules ( teacher_id, original_teacher_id, start_time )"
  )
  .in("id", trialIds)
 if (error) {
  console.warn("[notifyTeachersOfConfirmedTrials]", error.message)
  return
 }
 for (const raw of data ?? []) {
  const row = raw as Record<string, unknown>
  const st = row.students as Record<string, unknown> | null
  const cls = row.classes as Record<string, unknown> | null
  const course = cls?.courses as Record<string, unknown> | null
  const sch = row.schedules as Record<string, unknown> | null
  const classId = row.class_id != null ? String(row.class_id) : null
  const scheduleId = row.schedule_id != null ? String(row.schedule_id) : null
  const copy = trialConfirmedInboxCopy({
   studentName: st?.full_name != null ? String(st.full_name) : "學生",
   classLabel: formatClassLabel({
    subject: cls?.subject != null ? String(cls.subject) : "—",
    courseCode: cls?.course_code_full != null ? String(cls.course_code_full) : "",
    courseName: course?.course_name != null ? String(course.course_name) : null,
   }),
   trialDate: String(row.trial_date ?? ""),
   startTime: sch?.start_time != null ? String(sch.start_time) : null,
   countsTowardHeadcount:
    row.counts_toward_headcount === true
     ? true
     : row.counts_toward_headcount === false
      ? false
      : null,
  })
  void recordInboxEvent({
   eventType: "trial_confirmed",
   title: copy.title,
   body: copy.body,
   actionPath: scheduleId ? `/Schedule/${scheduleId}` : "/Inbox",
   classId,
   scheduleId,
   studentId: row.student_id != null ? String(row.student_id) : null,
   audienceTeacherIds: [
    sch?.teacher_id != null ? String(sch.teacher_id) : null,
    sch?.original_teacher_id != null ? String(sch.original_teacher_id) : null,
    cls?.teacher_id != null ? String(cls.teacher_id) : null,
   ],
   payload: { trialId: String(row.id) },
  })
 }
}

/** 依開著試堂排程建議連堂節數 */
export async function fetchOpenTrialLessonCountHint(params: {
 studentId: string
 classId: string
}): Promise<number | null> {
 if (!supabase) return null
 const { data, error } = await supabase
  .from("trial_sessions")
  .select("id, schedule_id, status, trial_date, payment_id")
  .eq("student_id", params.studentId)
  .eq("class_id", params.classId)
  .order("trial_date", { ascending: false })
 if (error) throw error
 const open = (data ?? []).filter((row) => isTrialStatusOpen((row as { status?: string }).status))
 if (open.length === 0) return null
 const preferred =
  open.find((r) => (r as { payment_id?: string | null }).payment_id == null) ?? open[0]
 const scheduleId = String((preferred as { schedule_id: string }).schedule_id ?? "")
 if (!scheduleId) return null
 const ids = await fetchConsecutiveScheduleIds(scheduleId)
 return Math.max(1, ids.length)
}

export async function studentHasOpenTrialForClass(params: {
 studentId: string
 classId: string
}): Promise<boolean> {
 if (!supabase) return false
 const { data, error } = await supabase
  .from("trial_sessions")
  .select("id, status")
  .eq("student_id", params.studentId)
  .eq("class_id", params.classId)
 if (error) throw error
 return (data ?? []).some((row) => isTrialStatusOpen((row as { status?: string }).status))
}

export type StudentTrialSummary = {
 id: string
 classId: string
 scheduleId: string
 trialDate: string
 trialType: string
 status: string
 remarks: string | null
 classLabel: string
 scheduleLabel: string
}

/** 學生未結案試堂（前台精靈／學生詳情用） */
export async function fetchOpenTrialsForStudent(studentId: string): Promise<StudentTrialSummary[]> {
 if (!supabase) return []
 const { data, error } = await supabase
  .from("trial_sessions")
  .select(
   "id, class_id, schedule_id, trial_date, trial_type, status, remarks, classes ( subject, course_code_full, courses ( course_name ) ), schedules ( scheduled_date, start_time, end_time )"
  )
  .eq("student_id", studentId)
  .order("trial_date", { ascending: true })
  .order("created_at", { ascending: true })
 if (error) throw error
 return (data ?? [])
  .map((raw) => {
   const r = raw as Record<string, unknown>
   const status = String(r.status ?? "")
   if (!isTrialStatusOpen(status)) return null
   const cls = r.classes as Record<string, unknown> | null
   const course = cls?.courses as Record<string, unknown> | null
   const sub = cls?.subject != null ? String(cls.subject) : "—"
   const code = cls?.course_code_full != null ? String(cls.course_code_full) : null
   const courseName = course?.course_name != null ? String(course.course_name) : null
   const sc = r.schedules as Record<string, unknown> | null
   const date = sc?.scheduled_date != null ? String(sc.scheduled_date) : String(r.trial_date ?? "")
   const start = sc?.start_time != null ? String(sc.start_time).slice(0, 5) : "—"
   const end = sc?.end_time != null ? String(sc.end_time).slice(0, 5) : "—"
   return {
    id: String(r.id),
    classId: String(r.class_id),
    scheduleId: String(r.schedule_id),
    trialDate: String(r.trial_date ?? "").slice(0, 10),
    trialType: String(r.trial_type ?? ""),
    status,
    remarks: r.remarks != null ? String(r.remarks) : null,
    classLabel: formatClassLabel({ subject: sub, courseCode: code, courseName }),
    scheduleLabel: `${date} ${start}–${end}`,
   } satisfies StudentTrialSummary
  })
  .filter((x): x is StudentTrialSummary => x != null)
}

export function trialStatusCategory(status: string): "booked" | "done" | "cancel" {
 const s = status.trim()
 if (s.includes("取消")) return "cancel"
 if (s.includes("完成")) return "done"
 return "booked"
}

export function trialTypeCategory(trialType: string): "free" | "half" | "full" | "other" {
 const t = trialType.trim()
 if (t.includes("免費") || t.includes("體驗")) return "free"
 if (t.includes("半價")) return "half"
 if (t.includes("原價")) return "full"
 return "other"
}

export function trialCanConvert(row: Pick<TrialManageRow, "outcome" | "status">): boolean {
 if (trialOutcomeClosed(row.outcome)) return false
 if (String(row.status).includes("取消")) return false
 return true
}

export function trialConvertBlockedReason(
 row: Pick<TrialManageRow, "outcome" | "status">
): string | null {
 if (row.outcome === "converted") return "已正式報讀"
 if (row.outcome === "lost") return "已流失"
 if (row.outcome === "other") return "已有其他結果"
 if (String(row.status).includes("取消")) return "已取消，不可正式報讀"
 return null
}

const TRIAL_RELEASE_BLOCKED_MESSAGE =
 "此試堂生已有出席，不可取消這次排程。請改用正式報讀或標流失。"

/** 取消這次排程只可在此生沒有出席列時進行，避免刪掉已點名出席。 */
async function assertTrialReleaseKeepsAttendance(trialId: string): Promise<void> {
 if (!supabase) throw new Error("Supabase 未設定")
 const { data: trial, error } = await supabase
  .from("trial_sessions")
  .select("id, student_id, schedule_id")
  .eq("id", trialId)
  .maybeSingle()
 if (error) throw error
 if (!trial) throw new Error("找不到試堂紀錄")
 const t = trial as { student_id: string; schedule_id: string }
 const { data: own, error: ownErr } = await supabase
  .from("attendance_details")
  .select("id")
  .eq("student_id", t.student_id)
  .eq("schedule_id", t.schedule_id)
  .limit(1)
 if (ownErr) throw ownErr
 if ((own ?? []).length > 0) throw new Error(TRIAL_RELEASE_BLOCKED_MESSAGE)
 const hits = await previewTrialAttendanceImpact(trialId)
 if (hits.length > 0) throw new Error(TRIAL_RELEASE_BLOCKED_MESSAGE)
}

/** 此試堂生自己沒有出席列。整堂已有其他人的點名列仍算未點名。 */
export function trialStudentRollCallMissing(
 row: Pick<TrialManageRow, "attendance_status" | "status">
): boolean {
 if (String(row.status).includes("取消")) return false
 return !String(row.attendance_status ?? "").trim()
}

/** 未點名仍可正式報讀，但 UI 必須先警告。以試堂生自己的出席為準。 */
export function trialConvertRollCallWarning(
 row: Pick<TrialManageRow, "attendance_status" | "status">
): string | null {
 if (!trialStudentRollCallMissing(row)) return null
 return "試堂排程未點名。確認後仍可正式報讀。若已收學費但未點名，堂數與出席會對不上。"
}

/** 未取消、非待改期，且此生沒有出席列，才可取消這次排程。 */
export function trialCanReleaseSchedule(
 row: Pick<TrialManageRow, "status" | "attendance_status">
): boolean {
 if (trialIsCancelled(row.status) || trialIsAwaitingReschedule(row.status)) return false
 return !String(row.attendance_status ?? "").trim()
}

export function trialCanRecordLost(
 row: Pick<TrialManageRow, "outcome" | "status">
): boolean {
 if (trialOutcomeClosed(row.outcome)) return false
 return true
}

export function trialLostBlockedReason(
 row: Pick<TrialManageRow, "outcome" | "status">
): string | null {
 if (row.outcome === "converted") return "已正式報讀"
 if (row.outcome === "lost") return "已流失"
 if (row.outcome === "other") return "已有其他結果"
 return null
}


export function trialCanRecordOutcome(
 row: Pick<TrialManageRow, "outcome" | "status" | "roll_call_done">
): boolean {
 if (trialOutcomeClosed(row.outcome)) return false
 if (String(row.status).includes("取消")) return true
 return Boolean(row.roll_call_done)
}

export async function recordTrialOutcome(params: {
 trialId: string
 outcome: "lost" | "other"
 reason: string
 note?: string | null
}): Promise<void> {
 if (!supabase) throw new Error("Supabase 未設定")
 const reason = params.reason.trim()
 if (!reason) throw new Error("請選擇原因／結果")
 if (params.outcome === "other" && !params.note?.trim()) {
  throw new Error("其他結果須填補充備註（此結果會離開待跟進）")
 }
 const { data: row, error: loadErr } = await supabase
  .from("trial_sessions")
  .select("id, status, outcome")
  .eq("id", params.trialId)
  .maybeSingle()
 if (loadErr) throw loadErr
 if (!row) throw new Error("找不到試堂紀錄")
 const outcome = normalizeTrialOutcome((row as { outcome?: string }).outcome)
 if (trialOutcomeClosed(outcome)) throw new Error("此試堂已有結果，不可重複登記")
 const status = String((row as { status?: string }).status ?? "")
 const now = new Date().toISOString()
 const { error } = await supabase
  .from("trial_sessions")
  .update({
   outcome: params.outcome,
   outcome_reason: reason,
   outcome_note: params.note?.trim() || null,
   outcome_at: now,
   // 流失只結跟進，不取消已上試堂、不刪出席。已取消的維持取消。
   status: status.includes("取消") ? status : "已完成",
   updated_at: now,
  })
  .eq("id", params.trialId)
 if (error) throw error
}

/** 試堂轉正式報讀；學費請到 /Payments。未點名可轉，回傳 rollCallPending 供 UI 事前警告。 */
export async function convertTrialToEnrollment(params: {
 trialId: string
 /** 報讀班；省略＝試堂班（可跨班） */
 targetClassId?: string
 enrollmentPeriod: EnrollmentFormValue | null
 scheduleIds?: string[]
 pending?: { owedCount: number; reason?: string; remarks?: string | null } | null
 /** 轉化備註，寫入 outcome_note（與未點名提示一併顯示） */
 note?: string | null
 /** 報讀開始日。省略則由 insertEnrollment 用今天 */
 enrollDate?: string | null
 /** 功輔：每週日數檔。慣常到校星期容後補選 */
 homeworkDayPlan?: "三日" | "四日" | "五日" | "七日" | null
}): Promise<{
 enrollmentId: string
 rollCallPending: boolean
 trialClassId: string
 targetClassId: string
}> {
 if (!supabase) throw new Error("Supabase 未設定")
 const { data: trial, error: trialErr } = await supabase
  .from("trial_sessions")
  .select("id, student_id, class_id, schedule_id, status, outcome")
  .eq("id", params.trialId)
  .maybeSingle()
 if (trialErr) throw trialErr
 if (!trial) throw new Error("找不到試堂紀錄")
 const t = trial as {
  id: string
  student_id: string
  class_id: string
  schedule_id: string
  status: string
  outcome: string | null
 }
 const outcome = normalizeTrialOutcome(t.outcome)
 if (trialOutcomeClosed(outcome)) throw new Error("此試堂已有結果，不可再正式報讀")
 if (String(t.status).includes("取消")) throw new Error("已取消試堂不可正式報讀")

 const targetClassId = (params.targetClassId ?? t.class_id).trim()
 if (!targetClassId) throw new Error("請選擇報讀班別")

 const { data: ownAttendance, error: ownAttErr } = await supabase
  .from("attendance_details")
  .select("id")
  .eq("student_id", t.student_id)
  .eq("schedule_id", t.schedule_id)
  .limit(1)
 if (ownAttErr) throw ownAttErr
 const rollCallPending = (ownAttendance ?? []).length === 0

 const { data: enr, error: enrErr } = await supabase
  .from("student_class_enrollments")
  .select("id")
  .eq("student_id", t.student_id)
  .eq("class_id", targetClassId)
  .eq("status", "就讀中")
  .limit(1)
 if (enrErr) throw enrErr
 const existingEnrollmentId =
  (enr ?? []).length > 0 ? String((enr![0] as { id: string }).id) : null

 const { insertEnrollment } = await import("@/services/studentQueries")
 let enrollmentId: string
 let sideEffect: WrittenSideEffectError | null = null
 if (existingEnrollmentId) {
  // 報讀已存在（例如宣告失敗後重試）：只補結試堂結果，不再 insertEnrollment
  enrollmentId = existingEnrollmentId
 } else {
  try {
   const enrollDateRaw = (params.enrollDate ?? "").slice(0, 10)
   const enrollDate = /^\d{4}-\d{2}-\d{2}$/.test(enrollDateRaw) ? enrollDateRaw : null
   const homeworkDayPlan = params.homeworkDayPlan ?? null
   enrollmentId = await insertEnrollment(
    t.student_id,
    targetClassId,
    params.enrollmentPeriod,
    params.scheduleIds,
    params.pending ?? null,
    homeworkDayPlan || enrollDate
     ? {
        ...(enrollDate ? { enrollDate } : {}),
        ...(homeworkDayPlan
         ? { homeworkDayPlan, homeworkWeekdays: [] }
         : {}),
       }
     : null
   )
  } catch (err) {
   if (err instanceof WrittenSideEffectError && err.enrollmentId) {
    enrollmentId = err.enrollmentId
    sideEffect = err
   } else {
    throw err
   }
  }
 }

 const periodLabel = existingEnrollmentId
  ? "連結現有報讀"
  : params.homeworkDayPlan
    ? `功課輔導班（每週${params.homeworkDayPlan}）`
    : formatEnrollmentFormLabel(params.enrollmentPeriod)
 const staffNote = params.note?.trim() ?? ""
 const enrollDateRaw = (params.enrollDate ?? "").slice(0, 10)
 const startNote =
  /^\d{4}-\d{2}-\d{2}$/.test(enrollDateRaw) && enrollDateRaw !== localYmd()
   ? `由 ${enrollDateRaw} 起報讀`
   : ""
 const hwWeekdayNote = params.homeworkDayPlan ? "慣常到校星期待補選" : ""
 const outcomeNote = [
  staffNote,
  startNote,
  hwWeekdayNote,
  rollCallPending ? "正式報讀時試堂排程未點名" : "",
 ]
  .filter(Boolean)
  .join("；")
 const now = new Date().toISOString()
 const crossNote =
  targetClassId !== t.class_id ? "跨班轉化：歸因至新報讀" : null

 // 原試堂班未結案試堂一律標 converted；同班時 insertEnrollment 可能已結案，仍補上 enrollment 連結
 const { data: classTrials, error: openErr } = await supabase
  .from("trial_sessions")
  .select("id, status, outcome, remarks")
  .eq("student_id", t.student_id)
  .eq("class_id", t.class_id)
 if (openErr) throw openErr

 const rows = (classTrials ?? []) as Array<{
  id: string
  status: string
  outcome: string | null
  remarks: string | null
 }>
 const targets = rows.filter((row) => {
  if (row.id === t.id) return true
  const s = String(row.status ?? "")
  const o = normalizeTrialOutcome(row.outcome)
  if (s.includes("取消")) return false
  if (trialOutcomeClosed(o)) return false
  return true
 })

 for (const row of targets) {
  const prevRemarks = (row.remarks ?? "").trim()
  let remarks: string | null = prevRemarks || null
  if (crossNote && !prevRemarks.includes("跨班轉化")) {
   remarks = prevRemarks ? `${prevRemarks}；${crossNote}` : crossNote
  }
  const { error: upErr } = await supabase
   .from("trial_sessions")
   .update({
    outcome: "converted",
    outcome_reason: periodLabel,
    outcome_note: outcomeNote || null,
    outcome_at: now,
    converted_enrollment_id: enrollmentId,
    status: String(row.status).includes("取消") ? row.status : "已完成",
    remarks,
    updated_at: now,
   })
   .eq("id", row.id)
  if (upErr) throw upErr
 }

 const { data: stu, error: stuErr } = await supabase
  .from("students")
  .select("id, registration_status")
  .eq("id", t.student_id)
  .maybeSingle()
 if (stuErr) throw stuErr
 const reg = String((stu as { registration_status?: string } | null)?.registration_status ?? "")
 if (reg.includes("非注冊") || reg.includes("試堂") || reg.includes("查詢")) {
  const { error: regErr } = await supabase
   .from("students")
   .update({ registration_status: "已註冊", updated_at: now })
   .eq("id", t.student_id)
  if (regErr) console.warn("[convertTrialToEnrollment] registration_status", regErr)
 }

 if (sideEffect?.headline.includes("之後的堂未排好")) {
  throw new WrittenSideEffectError(sideEffect.headline, {
   cause: sideEffect,
   detail: sideEffect.detailNote,
   enrollmentId,
  })
 }

 return {
  enrollmentId,
  rollCallPending,
  trialClassId: t.class_id,
  targetClassId,
 }
}

/** 改期：換 schedule_id／trial_date。待改期回復已預約；其餘狀態不變。舊堂名單自然消失。 */
export async function rescheduleTrialSession(params: {
 trialId: string
 newScheduleId: string
} & TrialAttendanceChangeOptions): Promise<void> {
 if (!supabase) throw new Error("Supabase 未設定")
 const { data: trial, error: trialErr } = await supabase
  .from("trial_sessions")
  .select("id, student_id, class_id, schedule_id, status, outcome")
  .eq("id", params.trialId)
  .maybeSingle()
 if (trialErr) throw trialErr
 if (!trial) throw new Error("找不到試堂紀錄")
 const t = trial as {
  id: string
  student_id: string
  class_id: string
  schedule_id: string
  status: string
  outcome: string | null
 }
 if (trialOutcomeClosed(normalizeTrialOutcome(t.outcome))) {
  throw new Error("已有結果的試堂不可改期")
 }
 if (String(t.status).includes("取消")) throw new Error("已取消試堂不可改期")
 if (params.newScheduleId === t.schedule_id) throw new Error("請選擇不同排程")

 const { data: sch, error: schErr } = await supabase
  .from("schedules")
  .select("id, class_id, scheduled_date, status")
  .eq("id", params.newScheduleId)
  .maybeSingle()
 if (schErr) throw schErr
 if (!sch) throw new Error("找不到新排程")
 const s = sch as { id: string; class_id: string; scheduled_date: string; status: string | null }
 if (s.class_id !== t.class_id) throw new Error("改期僅可選同一班別的其他排程")
 if (String(s.status ?? "").includes("取消")) throw new Error("不可改期至已取消排程")

 const today = localYmd()
 const newDate = String(s.scheduled_date).slice(0, 10)
 if (newDate < today) throw new Error("不可改期至過去日期")

 const { data: clash, error: clashErr } = await supabase
  .from("trial_sessions")
  .select("id, status")
  .eq("student_id", t.student_id)
  .eq("schedule_id", params.newScheduleId)
 if (clashErr) throw clashErr
 const openClash = (clash ?? []).some((row) => {
  if (String((row as { id: string }).id) === t.id) return false
  return isTrialStatusOpen((row as { status?: string }).status)
 })
 if (openClash) throw new Error("該生在此排程已有未結案試堂")

 const hits = await scanDeletableAttendanceForTrialSchedule({
  studentId: t.student_id,
  scheduleId: t.schedule_id,
  excludeTrialId: t.id,
 })
 await applyTrialAttendanceDeletes(t.id, hits, params, "trial_reschedule")

 const { error: upErr } = await supabase
  .from("trial_sessions")
  .update({
   schedule_id: params.newScheduleId,
   trial_date: newDate,
   status: trialStatusAfterReschedule(t.status),
   updated_at: new Date().toISOString(),
  })
  .eq("id", t.id)
 if (upErr) {
  if (hits.length > 0 && params.attendanceAction === "delete") {
   throw new Error(`出席已刪、試堂未改期，請重試。原錯誤：${upErr.message}`)
  }
  throw upErr
 }
}
