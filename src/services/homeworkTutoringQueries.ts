import {
  HOMEWORK_DUTY_COURSE_CODES,
  homeworkDutyDivisionLabel,
  homeworkDutyHm,
  type HomeworkDutyNoticeResult,
  type HomeworkDutySlot,
} from "@/lib/homeworkDutyChangeNotice"
import { supabase } from "@/lib/supabaseClient"
import {
  formatYearMonthLabel,
  homeworkDivisionFromCourseCode,
  homeworkMonthlyFeeHkd,
  homeworkPaymentCoversMonth,
  isHomeworkMonthlyFeeDescription,
  isHomeworkDayPlan,
  monthFirstDay,
  type HomeworkDayPlan,
  type HomeworkDivision,
  type HomeworkWeekday,
} from "@/lib/homeworkTutoringFees"
import {
  HOMEWORK_SCHEDULE_REMARKS,
  homeworkOccupancyScheduleInserts,
  homeworkScheduleSlotsFromDutyDays,
  mdKeyToIso,
  monthDateRange,
  toDutyMdKey,
} from "@/lib/homeworkTutoringSchedules"
import {
  applyHomeworkOccupancyClassroomMoveToDuty,
  mapHomeworkEnrollStatus,
  type AvailEntry,
  type HomeworkDutyAssignment,
  type HomeworkDutyDay,
} from "@/lib/homeworkTutoringUi"
import { fetchClassrooms } from "@/services/classroomQueries"
import { logMgmtAuditAction } from "@/services/mgmtGodViewQueries"

export type HomeworkClassRef = {
  id: string
  subject: string
  academicYearId: string
  academicYearLabel: string
  classroomId: string | null
  classroomName: string | null
  courseCodeFull: string | null
  division: "secondary" | "primary"
  timeSlot: string | null
}

export type HomeworkEnrollmentRow = {
  enrollmentId: string
  studentId: string
  studentName: string
  studentCode: string
  grade: string
  plan: HomeworkDayPlan | null
  weekdays: HomeworkWeekday[]
  enrollDate: string
  status: "在籍" | "暫停" | "結束"
  effectiveMonth: string
}

export type HomeworkHoliday = {
  id: string
  date: string
  label: string
  notes: string | null
}

export type HomeworkFeeRow = {
  id: string
  studentId: string
  enrollmentId: string
  studentName: string
  studentCode: string
  grade: string
  plan: HomeworkDayPlan | null
  billingMonth: string
  amountHkd: number | null
  amountLabel: string
  status: "未收款" | "已收款" | "作廢"
  isQuarterRate: boolean
}

export type HomeworkAvailRow = {
  teacherId: string
  targetMonth: string
  status: "未交" | "草稿" | "已提交"
  entries: Record<string, AvailEntry>
}

export type HomeworkDutyDayRow = {
  id: string
  date: string
  weekday: string
  holiday?: string
  start: string
  end: string
  secondaryRoom: string | null
  primaryRoom: string | null
  secondaryTeacherId?: string
  primaryTeacherId?: string
  assignments: HomeworkDutyAssignment[]
}

export type HomeworkRosterMonth = {
  id: string
  yearMonth: string
  status: "未編更" | "已編更"
  days: HomeworkDutyDayRow[]
}

const WEEKDAY_CHARS = ["日", "一", "二", "三", "四", "五", "六"] as const

function mapEnrollStatus(raw: string): "在籍" | "暫停" | "結束" {
  return mapHomeworkEnrollStatus(raw)
}

function asDayPlan(raw: unknown): HomeworkDayPlan | null {
  return isHomeworkDayPlan(raw) ? raw : null
}

function asWeekdays(raw: unknown): HomeworkWeekday[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((d): d is HomeworkWeekday =>
    d === "一" || d === "二" || d === "三" || d === "四" || d === "五"
  )
}

function timeToHm(raw: string | null | undefined, fallback = "15:30"): string {
  const s = String(raw ?? "").slice(0, 5)
  return /^\d{2}:\d{2}$/.test(s) ? s : fallback
}

function mapAssignmentRows(raw: unknown): HomeworkDutyAssignment[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      if (!item || typeof item !== "object") return null
      const r = item as Record<string, unknown>
      const teacherId = r.teacher_id != null ? String(r.teacher_id) : ""
      if (!teacherId) return null
      return {
        teacherId,
        start: timeToHm(r.session_start != null ? String(r.session_start) : null, "15:30"),
        end: timeToHm(r.session_end != null ? String(r.session_end) : null, "19:30"),
        room: String(r.room ?? "").trim() || "17D",
      } satisfies HomeworkDutyAssignment
    })
    .filter((a): a is HomeworkDutyAssignment => a != null)
}

function parseAvailEntries(raw: unknown): Record<string, AvailEntry> {
  if (!raw || typeof raw !== "object") return {}
  const out: Record<string, AvailEntry> = {}
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== "object") continue
    const v = val as Record<string, unknown>
    const md = toDutyMdKey(key) ?? key
    if (v.kind === "full") out[md] = { kind: "full" }
    else if (v.kind === "custom" && typeof v.start === "string" && typeof v.end === "string") {
      out[md] = { kind: "custom", start: v.start, end: v.end }
    }
  }
  return out
}

function mapHomeworkClassRow(
  row: Record<string, unknown>,
  academicYearLabel: string
): HomeworkClassRef {
  const room = row.classrooms as { id?: string; name?: string } | null
  const courseCodeFull =
    row.course_code_full != null ? String(row.course_code_full) : null
  return {
    id: String(row.id),
    subject: String(row.subject ?? "功課輔導"),
    academicYearId: String(row.academic_year_id),
    academicYearLabel: String(row.academic_year_label ?? academicYearLabel),
    classroomId: row.classroom_id != null ? String(row.classroom_id) : null,
    classroomName: room?.name ?? null,
    courseCodeFull,
    division: homeworkDivisionFromCourseCode(courseCodeFull),
    timeSlot: row.time_slot != null ? String(row.time_slot) : null,
  }
}

/** 取指定學年全部進行中功輔班（中學／小學） */
export async function fetchHomeworkClasses(
  academicYearLabel = "2627"
): Promise<HomeworkClassRef[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from("classes")
    .select(
      "id, subject, academic_year_id, academic_year_label, classroom_id, course_code_full, time_slot, classrooms ( id, name )"
    )
    .eq("class_kind", "homework")
    .eq("academic_year_label", academicYearLabel)
    .eq("status", "進行中")
    .order("created_at", { ascending: true })
  if (error) throw error
  return (data ?? []).map((raw) =>
    mapHomeworkClassRow(raw as Record<string, unknown>, academicYearLabel)
  )
}

/** 取 2627（或指定學年）功輔班；優先中學部，無則第一班；無則 null */
export async function fetchHomeworkClass(
  academicYearLabel = "2627",
  division?: HomeworkDivision
): Promise<HomeworkClassRef | null> {
  const list = await fetchHomeworkClasses(academicYearLabel)
  if (list.length === 0) return null
  if (division) return list.find((c) => c.division === division) ?? null
  return list.find((c) => c.division === "secondary") ?? list[0] ?? null
}

export async function fetchHomeworkEnrollments(
  classId: string
): Promise<HomeworkEnrollmentRow[]> {
  if (!supabase) return []
  // 走 security definer RPC：功輔導師不一定是該班 classes.teacher_id，
  // 直查 enrollments＋students embed 會被 RLS 擋或極慢。
  const { data, error } = await supabase.rpc("list_homework_tutoring_enrollments", {
    p_class_id: classId,
  })
  if (error) throw error
  return (data ?? []).map((raw: unknown) => {
    const r = raw as Record<string, unknown>
    const enrollDate = String(r.enroll_date ?? "").slice(0, 10)
    return {
      enrollmentId: String(r.enrollment_id),
      studentId: String(r.student_id),
      studentName: r.student_name != null ? String(r.student_name) : "—",
      studentCode: r.student_code != null ? String(r.student_code) : "—",
      grade: r.grade != null ? String(r.grade) : "—",
      plan: asDayPlan(r.homework_day_plan),
      weekdays: asWeekdays(r.homework_weekdays),
      enrollDate,
      status: mapEnrollStatus(String(r.status ?? "")),
      effectiveMonth: enrollDate.slice(0, 7) || "—",
    }
  })
}

export async function fetchHomeworkClosures(
  academicYearId: string
): Promise<HomeworkHoliday[]> {
  if (!supabase) return []
  const { data, error } = await supabase
    .from("homework_tutoring_calendar_closures")
    .select("id, closure_date, name, notes")
    .eq("academic_year_id", academicYearId)
    .order("closure_date", { ascending: true })
  if (error) throw error
  return (data ?? []).map((raw) => {
    const r = raw as Record<string, unknown>
    return {
      id: String(r.id),
      date: String(r.closure_date ?? "").slice(0, 10),
      label: String(r.name ?? ""),
      notes: r.notes != null ? String(r.notes) : null,
    }
  })
}

/** 開頁寫入應收列。月費頁已改讀繳費紀錄，唔再呼叫；8 月暑期實收列保留勿改。 */
export async function ensureHomeworkMonthlyCharges(opts: {
  academicYearId: string
  classId: string
  billingMonth: string
  enrollments: HomeworkEnrollmentRow[]
}): Promise<HomeworkFeeRow[]> {
  if (!supabase) return []
  const billingMonth = monthFirstDay(opts.billingMonth)
  const active = opts.enrollments.filter((e) => e.status === "在籍")
  for (const e of active) {
    if (!e.plan) continue
    const amount = homeworkMonthlyFeeHkd(e.plan, e.grade, billingMonth)
    if (amount == null) continue
    const { error } = await supabase.from("homework_tutoring_monthly_charges").upsert(
      {
        academic_year_id: opts.academicYearId,
        class_id: opts.classId,
        enrollment_id: e.enrollmentId,
        student_id: e.studentId,
        billing_month: billingMonth,
        day_plan: e.plan,
        grade_label: e.grade,
        amount_hkd: amount,
        is_quarter_rate: billingMonth.endsWith("-12-01") || billingMonth.endsWith("-02-01"),
        status: "未收款",
        updated_at: new Date().toISOString(),
      },
      { onConflict: "enrollment_id,billing_month", ignoreDuplicates: true }
    )
    if (error) throw error
  }
  return fetchHomeworkMonthlyCharges(opts.classId, billingMonth)
}

/** 該月功輔班已繳：繳費紀錄覆蓋該曆月（已收款、未作廢、明細掛本班）。唔改既有單據。 */
export async function fetchHomeworkPaidByStudentFromPayments(
  classId: string,
  billingMonth: string
): Promise<Map<string, { receiptNumber: string; paymentId: string }>> {
  const out = new Map<string, { receiptNumber: string; paymentId: string }>()
  if (!supabase) return out
  const ym = billingMonth.slice(0, 7)
  const { data, error } = await supabase
    .from("payment_details")
    .select(
      "payment_id, lesson_count, coverage_start_month, description, payments ( id, student_id, receipt_number, status, voided_at, payment_date )"
    )
    .eq("class_id", classId)
  if (error) throw error
  for (const raw of data ?? []) {
    const row = raw as Record<string, unknown>
    const pay = row.payments as Record<string, unknown> | null
    if (!pay) continue
    if (String(pay.status ?? "") !== "已收款") continue
    if (pay.voided_at != null) continue
    const studentId = pay.student_id != null ? String(pay.student_id) : ""
    if (!studentId || out.has(studentId)) continue
    const paymentDate = String(pay.payment_date ?? "").slice(0, 10)
    const coverageStart =
      row.coverage_start_month != null
        ? String(row.coverage_start_month).slice(0, 7)
        : isHomeworkMonthlyFeeDescription(
            row.description != null ? String(row.description) : null
          )
          ? paymentDate.slice(0, 7)
          : ""
    const monthCount = Number(row.lesson_count ?? 1)
    if (
      !homeworkPaymentCoversMonth({
        coverageStartMonth: coverageStart,
        monthCount: Number.isFinite(monthCount) && monthCount > 0 ? monthCount : 1,
        billingMonth: ym,
      })
    ) {
      continue
    }
    out.set(studentId, {
      receiptNumber: pay.receipt_number != null ? String(pay.receipt_number) : "",
      paymentId: String(pay.id ?? row.payment_id ?? ""),
    })
  }
  return out
}

export async function fetchHomeworkMonthlyCharges(
  classId: string,
  billingMonth: string
): Promise<HomeworkFeeRow[]> {
  if (!supabase) return []
  const month = monthFirstDay(billingMonth)
  const { data, error } = await supabase
    .from("homework_tutoring_monthly_charges")
    .select(
      "id, student_id, enrollment_id, billing_month, day_plan, grade_label, amount_hkd, status, is_quarter_rate, students ( full_name, student_code )"
    )
    .eq("class_id", classId)
    .eq("billing_month", month)
    .neq("status", "作廢")
    .order("created_at", { ascending: true })
  if (error) throw error
  return (data ?? []).map((raw) => {
    const r = raw as Record<string, unknown>
    const st = r.students as Record<string, unknown> | null
    const amount =
      r.amount_hkd != null && Number.isFinite(Number(r.amount_hkd)) ? Number(r.amount_hkd) : null
    const statusRaw = String(r.status ?? "未收款")
    const status: HomeworkFeeRow["status"] =
      statusRaw === "已收款" ? "已收款" : statusRaw === "作廢" ? "作廢" : "未收款"
    return {
      id: String(r.id),
      studentId: String(r.student_id),
      enrollmentId: String(r.enrollment_id),
      studentName: st?.full_name != null ? String(st.full_name) : "—",
      studentCode: st?.student_code != null ? String(st.student_code) : "—",
      grade: String(r.grade_label ?? "—"),
      plan: asDayPlan(r.day_plan),
      billingMonth: String(r.billing_month ?? "").slice(0, 7),
      amountHkd: amount,
      amountLabel: amount != null ? `$${amount.toLocaleString("en-HK")}` : "—",
      status,
      isQuarterRate: Boolean(r.is_quarter_rate),
    }
  })
}

export async function fetchHomeworkAvailabilityForMonth(
  targetMonth: string
): Promise<HomeworkAvailRow[]> {
  if (!supabase) return []
  const month = monthFirstDay(targetMonth)
  const { data, error } = await supabase
    .from("homework_tutoring_availability")
    .select("teacher_id, target_month, status, entries")
    .eq("target_month", month)
  if (error) throw error
  return (data ?? []).map((raw) => {
    const r = raw as Record<string, unknown>
    const statusRaw = String(r.status ?? "未交")
    const status: HomeworkAvailRow["status"] =
      statusRaw === "已提交" ? "已提交" : statusRaw === "草稿" ? "草稿" : "未交"
    return {
      teacherId: String(r.teacher_id),
      targetMonth: String(r.target_month ?? "").slice(0, 7),
      status,
      entries: parseAvailEntries(r.entries),
    }
  })
}

export async function upsertHomeworkAvailability(input: {
  teacherId: string
  targetMonth: string
  status: "草稿" | "已提交"
  entries: Record<string, AvailEntry>
}): Promise<void> {
  if (!supabase) throw new Error("Supabase 未設定")
  const month = monthFirstDay(input.targetMonth)
  const { error } = await supabase.from("homework_tutoring_availability").upsert(
    {
      teacher_id: input.teacherId,
      target_month: month,
      status: input.status,
      entries: input.entries,
      submitted_at: input.status === "已提交" ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "teacher_id,target_month" }
  )
  if (error) throw error
}

export async function upsertHomeworkAvailabilityBatch(input: {
  targetMonth: string
  rows: Array<{
    teacherId: string
    status: "草稿" | "已提交"
    entries: Record<string, AvailEntry>
  }>
}): Promise<void> {
  if (!supabase) throw new Error("Supabase 未設定")
  if (input.rows.length === 0) return
  const month = monthFirstDay(input.targetMonth)
  const now = new Date().toISOString()
  const { error } = await supabase.from("homework_tutoring_availability").upsert(
    input.rows.map((row) => ({
      teacher_id: row.teacherId,
      target_month: month,
      status: row.status,
      entries: row.entries,
      submitted_at: row.status === "已提交" ? now : null,
      updated_at: now,
    })),
    { onConflict: "teacher_id,target_month" }
  )
  if (error) throw error
}

function emptyHomeworkRosterMonth(yearMonth: string): HomeworkRosterMonth {
  return { id: "", yearMonth: yearMonth.slice(0, 7), status: "未編更", days: [] }
}

export async function fetchHomeworkRosterMonth(opts: {
  classId: string
  academicYearId: string
  yearMonth: string
}): Promise<HomeworkRosterMonth> {
  if (!supabase) return emptyHomeworkRosterMonth(opts.yearMonth)
  const month = monthFirstDay(opts.yearMonth)
  const existing = await supabase
    .from("homework_tutoring_roster_months")
    .select("id, roster_month, status")
    .eq("class_id", opts.classId)
    .eq("roster_month", month)
    .maybeSingle()
  if (existing.error) throw existing.error
  const roster = existing.data
  if (!roster) return emptyHomeworkRosterMonth(opts.yearMonth)
  const rosterId = String((roster as { id: string }).id)
  const statusRaw = String((roster as { status?: string }).status ?? "未編更")
  const { data: days, error: daysErr } = await supabase
    .from("homework_tutoring_duty_days")
    .select(
      "id, duty_date, session_start, session_end, holiday_label, secondary_room, primary_room, secondary_teacher_id, primary_teacher_id, homework_tutoring_duty_assignments ( teacher_id, session_start, session_end, room, sort_order )"
    )
    .eq("roster_month_id", rosterId)
    .order("duty_date", { ascending: true })
  if (daysErr) throw daysErr
  return {
    id: rosterId,
    yearMonth: opts.yearMonth.slice(0, 7),
    status: statusRaw === "已編更" ? "已編更" : "未編更",
    days: (days ?? []).map((raw) => {
      const r = raw as Record<string, unknown>
      const date = String(r.duty_date ?? "").slice(0, 10)
      const d = new Date(`${date}T12:00:00`)
      const weekday = WEEKDAY_CHARS[d.getDay()] ?? ""
      const start = timeToHm(r.session_start != null ? String(r.session_start) : null)
      const end = timeToHm(r.session_end != null ? String(r.session_end) : null, "19:30")
      const secondaryTeacherId =
        r.secondary_teacher_id != null ? String(r.secondary_teacher_id) : undefined
      const primaryTeacherId =
        r.primary_teacher_id != null ? String(r.primary_teacher_id) : undefined
      const nested = mapAssignmentRows(r.homework_tutoring_duty_assignments)
      const secondaryRoom = r.secondary_room != null ? String(r.secondary_room) : null
      const primaryRoom = r.primary_room != null ? String(r.primary_room) : null
      const assignments =
        nested.length > 0
          ? nested
          : [
              ...(secondaryTeacherId
                ? [
                    {
                      teacherId: secondaryTeacherId,
                      start,
                      end,
                      room: secondaryRoom?.trim() || "17D",
                    } satisfies HomeworkDutyAssignment,
                  ]
                : []),
              ...(primaryTeacherId
                ? [
                    {
                      teacherId: primaryTeacherId,
                      start,
                      end,
                      room: primaryRoom?.trim() || "17E",
                    } satisfies HomeworkDutyAssignment,
                  ]
                : []),
            ]
      return {
        id: String(r.id),
        date,
        weekday,
        holiday: r.holiday_label != null ? String(r.holiday_label) : undefined,
        start,
        end,
        secondaryRoom,
        primaryRoom,
        secondaryTeacherId,
        primaryTeacherId,
        assignments,
      }
    }),
  }
}

/** 發布／儲存編更時才建立月工作表列；開頁載入不可 insert。 */
export async function ensureHomeworkRosterMonth(opts: {
  classId: string
  academicYearId: string
  yearMonth: string
}): Promise<HomeworkRosterMonth> {
  const existing = await fetchHomeworkRosterMonth(opts)
  if (existing.id) return existing
  if (!supabase) throw new Error("Supabase 未設定")
  const month = monthFirstDay(opts.yearMonth)
  const inserted = await supabase
    .from("homework_tutoring_roster_months")
    .insert({
      academic_year_id: opts.academicYearId,
      class_id: opts.classId,
      roster_month: month,
      status: "未編更",
    })
    .select("id, roster_month, status")
    .single()
  if (inserted.error) throw inserted.error
  const roster = inserted.data as { id: string }
  return {
    id: String(roster.id),
    yearMonth: opts.yearMonth.slice(0, 7),
    status: "未編更",
    days: [],
  }
}

export async function setHomeworkRosterMonthStatus(
  rosterMonthId: string,
  status: "未編更" | "已編更"
): Promise<void> {
  if (!supabase) throw new Error("Supabase 未設定")
  const { error } = await supabase
    .from("homework_tutoring_roster_months")
    .update({
      status,
      published_at: status === "已編更" ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", rosterMonthId)
  if (error) throw error
}

export async function upsertHomeworkDutyDay(input: {
  rosterMonthId: string
  date: string
  start: string
  end: string
  holidayLabel?: string | null
  secondaryRoom?: string | null
  primaryRoom?: string | null
  secondaryTeacherId?: string | null
  primaryTeacherId?: string | null
}): Promise<string> {
  if (!supabase) throw new Error("Supabase 未設定")
  const { data, error } = await supabase
    .from("homework_tutoring_duty_days")
    .upsert(
      {
        roster_month_id: input.rosterMonthId,
        duty_date: input.date.slice(0, 10),
        session_start: input.start,
        session_end: input.end,
        holiday_label: input.holidayLabel?.trim() || null,
        secondary_room: input.secondaryRoom ?? null,
        primary_room: input.primaryRoom ?? null,
        secondary_teacher_id: input.secondaryTeacherId || null,
        primary_teacher_id: input.primaryTeacherId || null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "roster_month_id,duty_date" }
    )
    .select("id")
    .single()
  if (error) throw error
  return String((data as { id: string }).id)
}

export async function replaceHomeworkDutyAssignments(
  dutyDayId: string,
  assignments: HomeworkDutyAssignment[]
): Promise<void> {
  if (!supabase) throw new Error("Supabase 未設定")
  const { error: delErr } = await supabase
    .from("homework_tutoring_duty_assignments")
    .delete()
    .eq("duty_day_id", dutyDayId)
  if (delErr) throw delErr
  if (assignments.length === 0) return
  const { error } = await supabase.from("homework_tutoring_duty_assignments").insert(
    assignments.map((a, index) => ({
      duty_day_id: dutyDayId,
      teacher_id: a.teacherId,
      session_start: a.start,
      session_end: a.end,
      room: a.room,
      sort_order: index,
      updated_at: new Date().toISOString(),
    }))
  )
  if (error) throw error
}

export type PublishHomeworkDutyDayInput = {
  date: string
  weekday: string
  holiday?: string
  start: string
  end: string
  secondaryRoom: string | null
  primaryRoom: string | null
  secondaryTeacherId?: string
  primaryTeacherId?: string
  assignments: HomeworkDutyAssignment[]
}

/** 清除該月功輔佔室 schedules（remarks 標記） */
export async function clearHomeworkOccupancySchedules(
  classId: string,
  yearMonth: string
): Promise<void> {
  if (!supabase) throw new Error("Supabase 未設定")
  const range = monthDateRange(yearMonth)
  if (!range) throw new Error("月份格式不正確")
  const { error } = await supabase
    .from("schedules")
    .delete()
    .eq("class_id", classId)
    .eq("remarks", HOMEWORK_SCHEDULE_REMARKS)
    .gte("scheduled_date", range.from)
    .lte("scheduled_date", range.to)
  if (error) throw error
}

/** 依當值日寫入 schedules 佔室（15:15 起；只寫已開嘅房） */
export async function syncHomeworkOccupancySchedules(opts: {
  classId: string
  yearMonth: string
  dutyDays: PublishHomeworkDutyDayInput[]
}): Promise<number> {
  if (!supabase) throw new Error("Supabase 未設定")
  const rooms = await fetchClassrooms()
  const roomIdByName = new Map(rooms.map((r) => [r.name.trim(), r.id]))
  const slots = homeworkScheduleSlotsFromDutyDays(opts.dutyDays, opts.yearMonth, roomIdByName)

  await clearHomeworkOccupancySchedules(opts.classId, opts.yearMonth)
  if (slots.length === 0) return 0

  const rows = homeworkOccupancyScheduleInserts(opts.classId, slots)
  const { error } = await supabase.from("schedules").insert(rows)
  if (error) throw error
  const dates = slots.map((slot) => slot.scheduled_date).sort()
  void logMgmtAuditAction({
    action: "新增排程",
    detail: `功輔佔室 batch; count=${rows.length}; class_id=${opts.classId}; from=${dates[0]}; to=${dates[dates.length - 1]}`,
  })
  return rows.length
}

/** 整月當值日與指派各一次寫入，避免逐日來回。同一日以後者為準。 */
async function replaceHomeworkRosterDutyDays(
  rosterMonthId: string,
  yearMonth: string,
  dutyDays: PublishHomeworkDutyDayInput[]
): Promise<void> {
  if (!supabase) throw new Error("Supabase 未設定")
  const byDate = new Map<string, PublishHomeworkDutyDayInput>()
  for (const day of dutyDays) {
    const iso = mdKeyToIso(yearMonth, day.date)
    if (!iso) continue
    byDate.set(iso, day)
  }
  const dated = [...byDate.entries()]
  if (dated.length === 0) return

  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from("homework_tutoring_duty_days")
    .upsert(
      dated.map(([iso, day]) => ({
        roster_month_id: rosterMonthId,
        duty_date: iso,
        session_start: day.start,
        session_end: day.end,
        holiday_label: day.holiday?.trim() || null,
        secondary_room: day.secondaryRoom ?? null,
        primary_room: day.primaryRoom ?? null,
        secondary_teacher_id: day.secondaryTeacherId || null,
        primary_teacher_id: day.primaryTeacherId || null,
        updated_at: now,
      })),
      { onConflict: "roster_month_id,duty_date" }
    )
    .select("id, duty_date")
  if (error) throw error

  const idByDate = new Map<string, string>()
  for (const raw of data ?? []) {
    const row = raw as { id: string; duty_date: string }
    idByDate.set(String(row.duty_date).slice(0, 10), String(row.id))
  }
  if (idByDate.size !== dated.length) throw new Error("儲存當值日未完成")

  const dutyDayIds = [...idByDate.values()]
  const { error: delErr } = await supabase
    .from("homework_tutoring_duty_assignments")
    .delete()
    .in("duty_day_id", dutyDayIds)
  if (delErr) throw delErr

  const assignmentRows = dated.flatMap(([iso, day]) => {
    if (day.holiday) return []
    const dutyDayId = idByDate.get(iso)
    if (!dutyDayId) return []
    return day.assignments.map((assignment, index) => ({
      duty_day_id: dutyDayId,
      teacher_id: assignment.teacherId,
      session_start: assignment.start,
      session_end: assignment.end,
      room: assignment.room,
      sort_order: index,
      updated_at: now,
    }))
  })
  if (assignmentRows.length === 0) return
  const { error: insErr } = await supabase
    .from("homework_tutoring_duty_assignments")
    .insert(assignmentRows)
  if (insErr) throw insErr
}

/**
 * 排程管理改功輔佔室課室後，寫返該日編更房號。找不到當值日則只當排程已改。
 */
export async function applyHomeworkOccupancyClassroomMove(opts: {
  classId: string
  scheduledDate: string
  fromClassroomId: string | null
  toClassroomId: string | null
}): Promise<void> {
  if (!supabase) throw new Error("Supabase 未設定")
  if (!opts.toClassroomId) throw new Error("功輔佔室必須指定課室")
  if (opts.fromClassroomId === opts.toClassroomId) return

  const rooms = await fetchClassrooms()
  const nameById = new Map(rooms.map((r) => [r.id, r.name.trim()]))
  const fromName = opts.fromClassroomId ? nameById.get(opts.fromClassroomId) ?? "" : ""
  const toName = nameById.get(opts.toClassroomId)
  if (!toName) throw new Error("找不到目標課室")

  const month = monthFirstDay(opts.scheduledDate.slice(0, 7))
  const { data: roster, error: rosterErr } = await supabase
    .from("homework_tutoring_roster_months")
    .select("id")
    .eq("class_id", opts.classId)
    .eq("roster_month", month)
    .maybeSingle()
  if (rosterErr) throw rosterErr
  if (!roster) return

  const rosterId = String((roster as { id: string }).id)
  const { data: rawDay, error: dayErr } = await supabase
    .from("homework_tutoring_duty_days")
    .select(
      "id, duty_date, session_start, session_end, holiday_label, secondary_room, primary_room, secondary_teacher_id, primary_teacher_id, homework_tutoring_duty_assignments ( teacher_id, session_start, session_end, room, sort_order )"
    )
    .eq("roster_month_id", rosterId)
    .eq("duty_date", opts.scheduledDate.slice(0, 10))
    .maybeSingle()
  if (dayErr) throw dayErr
  if (!rawDay) return

  const r = rawDay as Record<string, unknown>
  const date = String(r.duty_date ?? "").slice(0, 10)
  const parsed = new Date(`${date}T12:00:00`)
  const weekday = WEEKDAY_CHARS[parsed.getDay()] ?? ""
  const start = timeToHm(r.session_start != null ? String(r.session_start) : null)
  const end = timeToHm(r.session_end != null ? String(r.session_end) : null, "19:30")
  const mm = Number(date.slice(5, 7))
  const dd = Number(date.slice(8, 10))
  const uiDay: HomeworkDutyDay = {
    date: `${mm}/${dd}`,
    weekday,
    holiday: r.holiday_label != null ? String(r.holiday_label) : undefined,
    start,
    end,
    secondaryRoom: r.secondary_room != null ? String(r.secondary_room) : null,
    primaryRoom: r.primary_room != null ? String(r.primary_room) : null,
    secondaryTeacherId:
      r.secondary_teacher_id != null ? String(r.secondary_teacher_id) : undefined,
    primaryTeacherId: r.primary_teacher_id != null ? String(r.primary_teacher_id) : undefined,
    assignments: mapAssignmentRows(r.homework_tutoring_duty_assignments),
  }
  const patched = applyHomeworkOccupancyClassroomMoveToDuty(
    uiDay,
    fromName || uiDay.secondaryRoom?.trim() || "17D",
    toName
  )
  const dutyDayId = String(r.id)
  const { error: updErr } = await supabase
    .from("homework_tutoring_duty_days")
    .update({
      secondary_room: patched.secondaryRoom,
      primary_room: patched.primaryRoom,
      secondary_teacher_id: patched.secondaryTeacherId || null,
      primary_teacher_id: patched.primaryTeacherId || null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", dutyDayId)
  if (updErr) throw updErr
  await replaceHomeworkDutyAssignments(dutyDayId, patched.holiday ? [] : patched.assignments)
}

const DUTY_NOTICE_UNCHANGED: HomeworkDutyNoticeResult = {
  sent: 0,
  missingEmail: 0,
  unchanged: true,
  error: null,
}

/** 儲存前的兩學部當值，供改動通知比對。放假日不計。 */
export async function fetchHomeworkDutyNotifySlots(yearMonth: string): Promise<HomeworkDutySlot[]> {
  if (!supabase) throw new Error("Supabase 未設定")
  const month = monthFirstDay(yearMonth)
  const { data: classes, error: classError } = await supabase
    .from("classes")
    .select("id, course_code_full")
    .in("course_code_full", [...HOMEWORK_DUTY_COURSE_CODES])
  if (classError) throw classError
  const classRows = (classes ?? []) as Array<{ id: string; course_code_full: string | null }>
  if (classRows.length === 0) return []
  const divisionByClass = new Map(
    classRows.map((row) => [row.id, homeworkDutyDivisionLabel(row.course_code_full)]),
  )
  const { data: months, error: monthError } = await supabase
    .from("homework_tutoring_roster_months")
    .select("id, class_id")
    .eq("roster_month", month)
    .in("class_id", classRows.map((row) => row.id))
  if (monthError) throw monthError
  const monthRows = (months ?? []) as Array<{ id: string; class_id: string }>
  if (monthRows.length === 0) return []
  const divisionByMonth = new Map(
    monthRows.map((row) => [row.id, divisionByClass.get(row.class_id) ?? "中學部"]),
  )
  const { data: days, error: dayError } = await supabase
    .from("homework_tutoring_duty_days")
    .select("id, roster_month_id, duty_date, holiday_label")
    .in("roster_month_id", monthRows.map((row) => row.id))
  if (dayError) throw dayError
  const dayRows = (days ?? []) as Array<{
    id: string
    roster_month_id: string
    duty_date: string
    holiday_label: string | null
  }>
  const openDays = dayRows.filter((day) => !String(day.holiday_label ?? "").trim())
  if (openDays.length === 0) return []
  const { data: assignments, error: assignmentError } = await supabase
    .from("homework_tutoring_duty_assignments")
    .select("teacher_id, duty_day_id, session_start, session_end")
    .in("duty_day_id", openDays.map((day) => day.id))
  if (assignmentError) throw assignmentError
  const dayById = new Map(openDays.map((day) => [day.id, day]))
  return ((assignments ?? []) as Array<{
    teacher_id: string
    duty_day_id: string
    session_start: string
    session_end: string
  }>).flatMap((row) => {
    const day = dayById.get(row.duty_day_id)
    if (!day) return []
    return [{
      teacherId: String(row.teacher_id),
      division: divisionByMonth.get(day.roster_month_id) ?? "中學部",
      dutyDate: String(day.duty_date ?? "").slice(0, 10),
      start: homeworkDutyHm(row.session_start),
      end: homeworkDutyHm(row.session_end),
    }]
  })
}

async function notifyHomeworkDutyChange(
  yearMonth: string,
  before: HomeworkDutySlot[],
): Promise<HomeworkDutyNoticeResult> {
  if (!supabase) {
    return { sent: 0, missingEmail: 0, unchanged: false, error: "Supabase 未設定，未寄出當值通知。" }
  }
  const { data, error } = await supabase.functions.invoke("homework-duty-change-notify", {
    body: { yearMonth, before },
  })
  if (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { sent: 0, missingEmail: 0, unchanged: false, error: message || "當值通知未能寄出。" }
  }
  const payload = (data ?? {}) as {
    sent?: number
    missingEmail?: number
    unchanged?: boolean
    error?: string | null
  }
  return {
    sent: Number(payload.sent ?? 0),
    missingEmail: Number(payload.missingEmail ?? 0),
    unchanged: payload.unchanged === true,
    error: payload.error ? String(payload.error) : null,
  }
}

/**
 * 確定本月編更：持久化當值日 → 標記已編更 → 寫入 schedules 佔室。
 * 相對儲存前有變動時，即時通知相關老師，以及 Sophie、Mark、Christine。
 */
export async function publishHomeworkRosterMonth(opts: {
  classId: string
  academicYearId: string
  yearMonth: string
  dutyDays: PublishHomeworkDutyDayInput[]
}): Promise<{ scheduleCount: number; notice: HomeworkDutyNoticeResult }> {
  let before: HomeworkDutySlot[] | null = null
  let beforeError: string | null = null
  try {
    before = await fetchHomeworkDutyNotifySlots(opts.yearMonth)
  } catch (err) {
    beforeError = err instanceof Error ? err.message : String(err)
  }

  const roster = await ensureHomeworkRosterMonth({
    classId: opts.classId,
    academicYearId: opts.academicYearId,
    yearMonth: opts.yearMonth,
  })

  await replaceHomeworkRosterDutyDays(roster.id, opts.yearMonth, opts.dutyDays)

  await setHomeworkRosterMonthStatus(roster.id, "已編更")
  const scheduleCount = await syncHomeworkOccupancySchedules({
    classId: opts.classId,
    yearMonth: opts.yearMonth,
    dutyDays: opts.dutyDays,
  })

  if (beforeError || before === null) {
    return {
      scheduleCount,
      notice: {
        sent: 0,
        missingEmail: 0,
        unchanged: false,
        error: beforeError || "未能讀取儲存前的當值，未寄出通知。",
      },
    }
  }
  try {
    const notice = await notifyHomeworkDutyChange(opts.yearMonth, before)
    return { scheduleCount, notice }
  } catch (err) {
    return {
      scheduleCount,
      notice: {
        ...DUTY_NOTICE_UNCHANGED,
        unchanged: false,
        error: err instanceof Error ? err.message : "當值通知未能寄出。",
      },
    }
  }
}

export { formatYearMonthLabel }
