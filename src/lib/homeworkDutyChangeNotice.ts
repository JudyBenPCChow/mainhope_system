/** 功輔當值儲存後的改動電郵。課室改名不算變動。 */

export const HOMEWORK_DUTY_NOTIFY_TO_FALLBACK = [
  "526956762@qq.com",
  "markyu@mainhope.edu.hk",
  "cfan@mainhope.edu.hk",
] as const

export const HOMEWORK_DUTY_COURSE_CODES = ["2627-HWKS1099-A", "2627-HWKP1099-A"] as const

export type HomeworkDutyDivisionLabel = "中學部" | "小學部"

export type HomeworkDutySlot = {
  teacherId: string
  division: HomeworkDutyDivisionLabel
  dutyDate: string
  start: string
  end: string
}

export type HomeworkDutyTeacherMail = {
  teacherId: string
  displayName: string
  honorific: "Ms." | "Mr." | null
  email: string | null
}

export type HomeworkDutyNoticeResult = {
  sent: number
  missingEmail: number
  unchanged: boolean
  error: string | null
}

export type HomeworkDutyChangeEmail = {
  teacherId: string
  displayName: string
  to: string[]
  cc: string[]
  subject: string
  text: string
  missingEmail: boolean
}

const MONTHS = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二"]

export function homeworkDutyHm(value: string | null | undefined): string {
  const text = String(value ?? "").trim()
  const match = text.match(/^(\d{1,2}):(\d{2})/)
  if (!match) return ""
  return `${match[1].padStart(2, "0")}:${match[2]}`
}

export function homeworkDutyDivisionLabel(courseCode: string | null | undefined): HomeworkDutyDivisionLabel {
  return String(courseCode ?? "").toUpperCase().includes("HWKP") ? "小學部" : "中學部"
}

function slotKey(slot: HomeworkDutySlot): string {
  return `${slot.teacherId}|${slot.dutyDate}|${slot.division}|${slot.start}|${slot.end}`
}

function groupKey(slot: HomeworkDutySlot): string {
  return `${slot.dutyDate}|${slot.division}`
}

function monthIndex(yearMonth: string): number {
  const month = Number(yearMonth.slice(5, 7))
  return month >= 1 && month <= 12 ? month : 0
}

export function homeworkDutyMonthName(yearMonth: string): string {
  return `${MONTHS[monthIndex(yearMonth)] || yearMonth.slice(5, 7)}月`
}

function zhDate(dutyDate: string): string {
  const month = Number(dutyDate.slice(5, 7))
  const day = Number(dutyDate.slice(8, 10))
  return `${month}月${day}日`
}

function hkParts(now: Date): { ymd: string; hm: string } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hong_Kong",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  const parts = Object.fromEntries(
    fmt.formatToParts(now).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
  ) as Record<string, string>
  return {
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
    hm: `${parts.hour}:${parts.minute}`,
  }
}

function isDone(slot: HomeworkDutySlot, now: Date): boolean {
  const clock = hkParts(now)
  if (slot.dutyDate < clock.ymd) return true
  if (slot.dutyDate > clock.ymd) return false
  return slot.end <= clock.hm
}

type MarkedLine = {
  dutyDate: string
  start: string
  end: string
  division: HomeworkDutyDivisionLabel
  done: boolean
  mark: "" | "新增" | "取消" | "修改"
  modifyFrom: string
  modifyTo: string
}

function compareLines(a: MarkedLine, b: MarkedLine): number {
  if (a.dutyDate !== b.dutyDate) return a.dutyDate < b.dutyDate ? -1 : 1
  if (a.start !== b.start) return a.start < b.start ? -1 : 1
  if (a.division !== b.division) return a.division === "中學部" ? -1 : 1
  return a.mark === "取消" ? 1 : -1
}

function formatLine(line: MarkedLine): string {
  const done = line.done ? "（已完成）" : ""
  let mark = ""
  if (line.mark === "新增") mark = " *新增"
  else if (line.mark === "取消") mark = " *取消"
  else if (line.mark === "修改") {
    mark = ` *修改︰由${line.modifyFrom} 修改至 ${line.modifyTo}`
  }
  return `${zhDate(line.dutyDate)} ${line.start}\u2013${line.end}\u3000${line.division}${done}${mark}`
}

function diffTeacher(
  before: HomeworkDutySlot[],
  after: HomeworkDutySlot[],
  now: Date,
): MarkedLine[] | null {
  const groups = new Set<string>()
  for (const slot of before) groups.add(groupKey(slot))
  for (const slot of after) groups.add(groupKey(slot))

  const lines: MarkedLine[] = []
  let changed = false
  for (const key of groups) {
    const oldSlots = before.filter((slot) => groupKey(slot) === key)
    const newSlots = after.filter((slot) => groupKey(slot) === key)
    const leftoverOld = [...oldSlots]
    const leftoverNew: HomeworkDutySlot[] = []
    for (const slot of newSlots) {
      const index = leftoverOld.findIndex((item) => item.start === slot.start && item.end === slot.end)
      if (index >= 0) {
        leftoverOld.splice(index, 1)
        lines.push({
          dutyDate: slot.dutyDate,
          start: slot.start,
          end: slot.end,
          division: slot.division,
          done: isDone(slot, now),
          mark: "",
          modifyFrom: "",
          modifyTo: "",
        })
      } else {
        leftoverNew.push(slot)
      }
    }
    if (leftoverOld.length === 1 && leftoverNew.length === 1) {
      changed = true
      const from = leftoverOld[0]
      const to = leftoverNew[0]
      lines.push({
        dutyDate: to.dutyDate,
        start: to.start,
        end: to.end,
        division: to.division,
        done: isDone(to, now),
        mark: "修改",
        modifyFrom: `${from.start}-${from.end}`,
        modifyTo: `${to.start}-${to.end}`,
      })
      continue
    }
    for (const slot of leftoverOld) {
      changed = true
      lines.push({
        dutyDate: slot.dutyDate,
        start: slot.start,
        end: slot.end,
        division: slot.division,
        done: isDone(slot, now),
        mark: "取消",
        modifyFrom: "",
        modifyTo: "",
      })
    }
    for (const slot of leftoverNew) {
      changed = true
      lines.push({
        dutyDate: slot.dutyDate,
        start: slot.start,
        end: slot.end,
        division: slot.division,
        done: isDone(slot, now),
        mark: "新增",
        modifyFrom: "",
        modifyTo: "",
      })
    }
  }
  if (!changed) return null
  lines.sort(compareLines)
  return lines
}

function greeting(teacher: HomeworkDutyTeacherMail): { subjectName: string; bodyName: string } {
  const honorific = teacher.honorific === "Ms." || teacher.honorific === "Mr." ? teacher.honorific : "Mr./Ms."
  return {
    subjectName: `${honorific}${teacher.displayName}`,
    bodyName: `${honorific} ${teacher.displayName}`,
  }
}

export function buildHomeworkDutyChangeEmails(input: {
  yearMonth: string
  before: HomeworkDutySlot[]
  after: HomeworkDutySlot[]
  teachers: HomeworkDutyTeacherMail[]
  now?: Date
}): HomeworkDutyChangeEmail[] {
  const now = input.now ?? new Date()
  const byTeacher = new Map<string, HomeworkDutyTeacherMail>()
  for (const teacher of input.teachers) byTeacher.set(teacher.teacherId, teacher)
  const ids = new Set<string>()
  for (const slot of input.before) ids.add(slot.teacherId)
  for (const slot of input.after) ids.add(slot.teacherId)

  const month = homeworkDutyMonthName(input.yearMonth)
  const emails: HomeworkDutyChangeEmail[] = []
  for (const teacherId of ids) {
    const before = input.before.filter((slot) => slot.teacherId === teacherId)
    const after = input.after.filter((slot) => slot.teacherId === teacherId)
    const lines = diffTeacher(before, after, now)
    if (!lines) continue
    const known = byTeacher.get(teacherId)
    const teacher: HomeworkDutyTeacherMail = known ?? {
      teacherId,
      displayName: "老師",
      honorific: null,
      email: null,
    }
    const names = greeting(teacher)
    const email = String(teacher.email ?? "").trim().toLowerCase()
    const missingEmail = !email.includes("@")
    const body = [
      "【以下為系統自動生成提醒，請勿回覆本電郵。】",
      "",
      `${names.bodyName},`,
      "",
      `以下是您在系統中${month}份最新的功輔班當值時間表，請核對是否有誤︰`,
      "",
      ...lines.map(formatLine),
      "",
      "如時間日期有誤，請直接聯絡Christine Fan。",
      "",
      "明學教育",
    ].join("\n")
    emails.push({
      teacherId,
      displayName: teacher.displayName,
      to: missingEmail ? [...HOMEWORK_DUTY_NOTIFY_TO_FALLBACK] : [email],
      cc: missingEmail ? [] : [...HOMEWORK_DUTY_NOTIFY_TO_FALLBACK],
      subject: `【更新】${month}功輔班當值更表更新（${names.subjectName}).`,
      text: body,
      missingEmail,
    })
  }
  emails.sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-Hant"))
  return emails
}

export function normalizeHomeworkDutySlots(slots: HomeworkDutySlot[]): HomeworkDutySlot[] {
  const seen = new Set<string>()
  const out: HomeworkDutySlot[] = []
  for (const slot of slots) {
    const next: HomeworkDutySlot = {
      teacherId: String(slot.teacherId ?? "").trim(),
      division: slot.division === "小學部" ? "小學部" : "中學部",
      dutyDate: String(slot.dutyDate ?? "").slice(0, 10),
      start: homeworkDutyHm(slot.start),
      end: homeworkDutyHm(slot.end),
    }
    if (!next.teacherId || !/^\d{4}-\d{2}-\d{2}$/.test(next.dutyDate) || !next.start || !next.end) continue
    const key = slotKey(next)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(next)
  }
  return out
}
