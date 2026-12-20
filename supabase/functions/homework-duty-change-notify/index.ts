import "jsr:@supabase/functions-js/edge-runtime.d.ts"

import { corsHeaders, jsonResponse } from "../_shared/cors.ts"
import { createServiceRoleClient, resolveCallerFromRequest } from "../_shared/mgmtUserAuth.ts"
import {
  HOMEWORK_DUTY_COURSE_CODES,
  buildHomeworkDutyChangeEmails,
  homeworkDutyDivisionLabel,
  homeworkDutyHm,
  normalizeHomeworkDutySlots,
  type HomeworkDutySlot,
  type HomeworkDutyTeacherMail,
} from "../../../src/lib/homeworkDutyChangeNotice.ts"

const ALLOWED_ROLES = new Set(["admin", "manager", "alien"])

type Body = {
  yearMonth?: unknown
  before?: unknown
}

function asSlots(value: unknown): HomeworkDutySlot[] {
  if (!Array.isArray(value)) return []
  return normalizeHomeworkDutySlots(value as HomeworkDutySlot[])
}

async function loadCurrentSlots(
  admin: ReturnType<typeof createServiceRoleClient>,
  yearMonth: string,
): Promise<HomeworkDutySlot[]> {
  const monthStart = `${yearMonth}-01`
  const { data: classes, error: classError } = await admin
    .from("classes")
    .select("id, course_code_full")
    .in("course_code_full", [...HOMEWORK_DUTY_COURSE_CODES])
  if (classError) throw new Error(classError.message)
  const classRows = (classes ?? []) as Array<{ id: string; course_code_full: string | null }>
  if (classRows.length === 0) return []
  const divisionByClass = new Map(classRows.map((row) => [row.id, homeworkDutyDivisionLabel(row.course_code_full)]))
  const { data: months, error: monthError } = await admin
    .from("homework_tutoring_roster_months")
    .select("id, class_id")
    .eq("roster_month", monthStart)
    .in("class_id", classRows.map((row) => row.id))
  if (monthError) throw new Error(monthError.message)
  const monthRows = (months ?? []) as Array<{ id: string; class_id: string }>
  if (monthRows.length === 0) return []
  const divisionByMonth = new Map(monthRows.map((row) => [row.id, divisionByClass.get(row.class_id) ?? "中學部"]))
  const { data: days, error: dayError } = await admin
    .from("homework_tutoring_duty_days")
    .select("id, roster_month_id, duty_date, holiday_label")
    .in("roster_month_id", monthRows.map((row) => row.id))
  if (dayError) throw new Error(dayError.message)
  const dayRows = (days ?? []) as Array<{
    id: string
    roster_month_id: string
    duty_date: string
    holiday_label: string | null
  }>
  const openDays = dayRows.filter((day) => !String(day.holiday_label ?? "").trim())
  if (openDays.length === 0) return []
  const { data: assignments, error: assignmentError } = await admin
    .from("homework_tutoring_duty_assignments")
    .select("teacher_id, duty_day_id, session_start, session_end")
    .in("duty_day_id", openDays.map((day) => day.id))
  if (assignmentError) throw new Error(assignmentError.message)
  const dayById = new Map(openDays.map((day) => [day.id, day]))
  return normalizeHomeworkDutySlots(((assignments ?? []) as Array<{
    teacher_id: string
    duty_day_id: string
    session_start: string
    session_end: string
  }>).map((row) => {
    const day = dayById.get(row.duty_day_id)
    return {
      teacherId: row.teacher_id,
      division: day ? divisionByMonth.get(day.roster_month_id) ?? "中學部" : "中學部",
      dutyDate: String(day?.duty_date ?? "").slice(0, 10),
      start: homeworkDutyHm(row.session_start),
      end: homeworkDutyHm(row.session_end),
    }
  }))
}

async function loadTeachers(
  admin: ReturnType<typeof createServiceRoleClient>,
  ids: string[],
): Promise<HomeworkDutyTeacherMail[]> {
  if (ids.length === 0) return []
  const { data: teachers, error } = await admin
    .from("teachers")
    .select("id, full_name, english_name, honorific")
    .in("id", ids)
  if (error) throw new Error(error.message)
  const { data: privates, error: privateError } = await admin
    .from("teachers_private")
    .select("teacher_id, notification_email")
    .in("teacher_id", ids)
  if (privateError) throw new Error(privateError.message)
  const emailById = new Map(
    ((privates ?? []) as Array<{ teacher_id: string; notification_email: string | null }>).map((row) => [
      row.teacher_id,
      row.notification_email,
    ]),
  )
  return ((teachers ?? []) as Array<{
    id: string
    full_name: string | null
    english_name: string | null
    honorific: string | null
  }>).map((row) => {
    const honorific = row.honorific === "Ms." || row.honorific === "Mr." ? row.honorific : null
    const displayName = String(row.english_name ?? "").trim() || String(row.full_name ?? "").trim() || "老師"
    return {
      teacherId: row.id,
      displayName,
      honorific,
      email: emailById.get(row.id) ?? null,
    }
  })
}

async function sendEmail(mail: { to: string[]; cc: string[]; subject: string; text: string }): Promise<string> {
  const apiKey = Deno.env.get("RESEND_API_KEY")?.trim() ?? ""
  const from = Deno.env.get("RESEND_FROM")?.trim() || "明學教育 <noreply@mainhope.edu.hk>"
  if (!apiKey) throw new Error("未設定 RESEND_API_KEY，無法寄出通知。")
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: mail.to,
      cc: mail.cc.length > 0 ? mail.cc : undefined,
      subject: mail.subject,
      text: mail.text,
    }),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    const message = (payload as { message?: string })?.message
      || (payload as { error?: string })?.error
      || `寄信失敗（${response.status}）`
    throw new Error(String(message))
  }
  return String((payload as { id?: string }).id ?? "")
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders })
  if (req.method !== "POST") return jsonResponse({ error: "僅支援 POST" }, 405)

  const caller = await resolveCallerFromRequest(req)
  if (!caller.ok) return jsonResponse({ error: caller.error }, caller.status)
  if (!ALLOWED_ROLES.has(caller.caller.userRole)) {
    return jsonResponse({ error: "只有行政、管理層或外星人可寄出當值更新。" }, 403)
  }

  let body: Body = {}
  try {
    body = await req.json() as Body
  } catch {
    body = {}
  }
  const yearMonth = String(body.yearMonth ?? "").trim()
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) return jsonResponse({ error: "月份格式不正確。" }, 400)
  if (!Array.isArray(body.before)) return jsonResponse({ error: "缺少儲存前的當值。" }, 400)

  let admin: ReturnType<typeof createServiceRoleClient>
  try {
    admin = createServiceRoleClient()
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return jsonResponse({ error: message }, 500)
  }

  let after: HomeworkDutySlot[]
  try {
    after = await loadCurrentSlots(admin, yearMonth)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return jsonResponse({ error: `讀取當值失敗：${message}` }, 500)
  }
  const before = asSlots(body.before)
  const ids = [...new Set([...before, ...after].map((slot) => slot.teacherId))]
  let teachers: HomeworkDutyTeacherMail[]
  try {
    teachers = await loadTeachers(admin, ids)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return jsonResponse({ error: `讀取老師失敗：${message}` }, 500)
  }
  const emails = buildHomeworkDutyChangeEmails({ yearMonth, before, after, teachers })
  if (emails.length === 0) {
    return jsonResponse({ ok: true, sent: 0, missingEmail: 0, unchanged: true })
  }

  let sent = 0
  let missingEmail = 0
  const errors: string[] = []
  for (const mail of emails) {
    if (mail.missingEmail) missingEmail += 1
    try {
      await sendEmail(mail)
      sent += 1
    } catch (err) {
      errors.push(`${mail.displayName}：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (sent === 0) {
    return jsonResponse({ error: errors.join("；") || "當值通知未能寄出。" }, 502)
  }
  return jsonResponse({
    ok: errors.length === 0,
    sent,
    missingEmail,
    unchanged: false,
    error: errors.length > 0 ? errors.join("；") : null,
  })
})
