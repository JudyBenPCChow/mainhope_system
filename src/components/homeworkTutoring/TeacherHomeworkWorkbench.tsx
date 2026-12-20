import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react"
import { CalendarPlus, ChevronLeft, ChevronRight } from "lucide-react"

import { Button } from "@/components/ui/button"
import { HintTooltip } from "@/components/ui/tooltip"
import { useAppBanner } from "@/lib/appBanner"
import { formatUnknownError } from "@/lib/formatUnknownError"
import { downloadHomeworkDutyCalendarIcs } from "@/lib/homeworkDutyCalendarExport"
import { HW_DAY_LOGS_PATH } from "@/lib/homeworkTutoringNav"
import { reportUserFacingError } from "@/lib/mgmtErrorReporting"
import { MONTH_CALENDAR_WEEK_HEADERS, padMonthCalendarDays } from "@/lib/monthCalendar"
import { cn } from "@/lib/utils"
import { useIsMobile } from "@/hooks/use-mobile"

import { HomeworkDayLogsSection } from "./HomeworkDayLogsSection"
import { BulkCustomTimeDialog, SubmitAvailConfirmDialog } from "./availEditor"
import { HomeworkDutyMonthCalendar } from "./HomeworkDutyMonthCalendar"
import {
  HOMEWORK_DIVISION_LABEL,
  HOMEWORK_DIVISION_ORDER,
  academicYearMonthBounds,
  availWindow,
  clampYearMonth,
  currentYearMonth,
  formatAvailCellLabel,
  formatAvailConfirmLabel,
  formatYearMonthLabel,
  getAvailEntry,
  holidaysInYearMonth,
  homeworkDefaultRoomA,
  listReportedAvailLines,
  listRosterMonthDays,
  myDutyDays,
  myDutyRoomLabel,
  patchTeacherAvail,
  setTeacherAvailRow,
  shiftYearMonth,
  summarizeOverview,
  teacherVisibleDutyDays,
  type AllTeacherAvailability,
  type AllTeacherSubmitStatus,
  type AvailEntry,
  type HomeworkDivisionDutyBoard,
  type HomeworkDutyDay,
  type HomeworkHoliday,
  type HomeworkStudentRow,
  type HomeworkTeacherRow,
  type RosterPublishStatus,
} from "@/lib/homeworkTutoringUi"
import type { TeacherPageId } from "./homeworkTutoringSectionNav"
import { SubmitStatusTag } from "./sharedUi"

export function TeacherHomeworkWorkbench({
  tab,
  teacherId,
  teacherDisplayName,
  avail,
  setAvail,
  submitStatus,
  onPersistTeacherAvail,
  rosterPublishStatus,
  dutyDays = [],
  overviewDutyDays,
  rosterMonthKey = currentYearMonth(),
  onRosterMonthChange,
  academicYearLabel = "2627",
  holidays = [],
  teachers = [],
  dutyBoards,
  students = [],
}: {
  tab: TeacherPageId
  onTabChange: (tab: TeacherPageId) => void
  teacherId: string
  teacherDisplayName?: string
  avail: AllTeacherAvailability
  setAvail: Dispatch<SetStateAction<AllTeacherAvailability>>
  submitStatus: AllTeacherSubmitStatus
  onPersistTeacherAvail: (teacherId: string, status: "草稿" | "已提交") => Promise<void>
  rosterPublishStatus: RosterPublishStatus
  dutyDays?: HomeworkDutyDay[]
  overviewDutyDays?: HomeworkDutyDay[]
  rosterMonthKey?: string
  onRosterMonthChange?: (yearMonth: string) => void
  academicYearLabel?: string
  holidays?: HomeworkHoliday[]
  teachers?: readonly HomeworkTeacherRow[]
  /** 有值時「我的當值」按中學部、小學部分卡，課室仍標在卡上 */
  dutyBoards?: ReadonlyArray<HomeworkDivisionDutyBoard & { ready?: boolean }>
  students?: HomeworkStudentRow[]
}) {
  const { pushBanner } = useAppBanner()
  const isMobile = useIsMobile()
  const [customOpen, setCustomOpen] = useState(false)
  const [customSeed, setCustomSeed] = useState<{ start: string; end: string } | null>(null)
  const [customKeys, setCustomKeys] = useState<string[]>([])
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [persisting, setPersisting] = useState(false)
  const [undoRow, setUndoRow] = useState<Record<string, AvailEntry> | null>(null)
  const [flashKeys, setFlashKeys] = useState<Set<string>>(() => new Set())
  const flashTimer = useRef<number | null>(null)
  const persistDepth = useRef(0)
  const editGen = useRef(0)
  const myStatus = submitStatus[teacherId] ?? "未交"
  const published = rosterPublishStatus === "已發布"
  const readOnly = myStatus === "已提交"
  const monthLabel = formatYearMonthLabel(rosterMonthKey)
  const monthBounds = academicYearMonthBounds(academicYearLabel)
  const atMonthMin = rosterMonthKey <= monthBounds.min
  const atMonthMax = rosterMonthKey >= monthBounds.max
  const canShiftMonth = Boolean(onRosterMonthChange)

  useEffect(() => {
    setUndoRow(null)
    setConfirmOpen(false)
  }, [rosterMonthKey])

  useEffect(
    () => () => {
      if (flashTimer.current != null) window.clearTimeout(flashTimer.current)
    },
    []
  )

  const goDutyMonth = (delta: number) => {
    if (!onRosterMonthChange) return
    onRosterMonthChange(
      clampYearMonth(shiftYearMonth(rosterMonthKey, delta), monthBounds.min, monthBounds.max)
    )
  }

  const monthHolidays = useMemo(
    () => holidaysInYearMonth(rosterMonthKey, holidays),
    [rosterMonthKey, holidays]
  )

  const rosterDays = useMemo(
    () => listRosterMonthDays(rosterMonthKey, monthHolidays),
    [rosterMonthKey, monthHolidays]
  )

  const divisionMode = dutyBoards != null
  const dutySections = useMemo(() => {
    if (!dutyBoards) return []
    return [...dutyBoards]
      .sort(
        (a, b) =>
          HOMEWORK_DIVISION_ORDER.indexOf(a.division) - HOMEWORK_DIVISION_ORDER.indexOf(b.division)
      )
      .map((board) => ({
        board,
        days: board.ready === false ? [] : teacherVisibleDutyDays(teacherId, board),
      }))
  }, [dutyBoards, teacherId])
  const calendarLanes = useMemo(() => {
    if (!dutyBoards) return []
    return [...dutyBoards]
      .sort(
        (a, b) =>
          HOMEWORK_DIVISION_ORDER.indexOf(a.division) - HOMEWORK_DIVISION_ORDER.indexOf(b.division)
      )
      .map((board) => ({
        division: board.division,
        dutyDays: board.ready === false ? [] : board.dutyDays,
        defaultRoom: board.classroomName?.trim() || homeworkDefaultRoomA(board.division),
        emptyLabel:
          board.ready === false ? "—" : board.status === "已編更" ? "暫時空缺" : "未編更",
      }))
  }, [dutyBoards])

  const duties = useMemo(() => myDutyDays(teacherId, dutyDays), [teacherId, dutyDays])

  const dayLogOverview = useMemo(
    () => summarizeOverview(students, [], overviewDutyDays ?? dutyDays),
    [students, overviewDutyDays, dutyDays]
  )

  const dutyEmptyHint = divisionMode
    ? null
    : !published
      ? "本月尚未有已發布的當值。"
      : duties.length === 0
        ? "本月未編入你的當值。"
        : null

  const canAddToIosCalendar = divisionMode
    ? dutySections.some((section) => section.days.length > 0)
    : published && duties.length > 0

  const addToIosCalendar = () => {
    if (!canAddToIosCalendar) {
      pushBanner({
        title: "無法加入月曆",
        tone: "warning",
        message: dutyEmptyHint ?? "本月沒有你的已發布當值。",
      })
      return
    }
    try {
      downloadHomeworkDutyCalendarIcs(
        divisionMode
          ? {
              teacherId,
              yearMonth: rosterMonthKey,
              days: [],
              divisions: dutySections
                .filter((section) => section.board.status === "已編更" && section.board.ready !== false)
                .map((section) => ({
                  division: section.board.division,
                  days: section.board.dutyDays,
                })),
            }
          : {
              teacherId,
              yearMonth: rosterMonthKey,
              days: dutyDays,
            }
      )
      pushBanner({
        title: "已下載日曆檔",
        tone: "success",
        message: "請以 Safari 或「檔案」開啟 .ics，再加入日曆。再按一次可能重複。",
      })
    } catch (e) {
      reportUserFacingError(e, {
        source: "TeacherHomeworkWorkbench.addToIosCalendar",
        userMessage: formatUnknownError(e),
      })
      pushBanner({
        title: "無法加入月曆",
        tone: "error",
        message: formatUnknownError(e),
      })
    }
  }

  const calendarCells = useMemo(() => padMonthCalendarDays(rosterDays), [rosterDays])

  const selectableKeys = useMemo(
    () => rosterDays.filter((d) => d.selectable).map((d) => d.key),
    [rosterDays]
  )

  const weekdayCount = selectableKeys.length
  const reportedLines = useMemo(
    () => listReportedAvailLines(avail, teacherId, rosterDays),
    [avail, teacherId, rosterDays]
  )
  const reportedCount = reportedLines.length

  const flashDays = (keys: readonly string[]) => {
    setFlashKeys(new Set(keys))
    if (flashTimer.current != null) window.clearTimeout(flashTimer.current)
    flashTimer.current = window.setTimeout(() => setFlashKeys(new Set()), 1000)
  }

  const beginPersist = () => {
    persistDepth.current += 1
    setPersisting(true)
  }

  const endPersist = () => {
    persistDepth.current = Math.max(0, persistDepth.current - 1)
    if (persistDepth.current === 0) setPersisting(false)
  }

  const persistStatus = async (status: "草稿" | "已提交") => {
    beginPersist()
    try {
      await onPersistTeacherAvail(teacherId, status)
      return true
    } catch (e) {
      pushBanner({
        title: "儲存失敗",
        tone: "error",
        message: formatUnknownError(e),
      })
      return false
    } finally {
      endPersist()
    }
  }

  const commitNext = async (
    produce: (prev: AllTeacherAvailability) => AllTeacherAvailability,
    flash: readonly string[],
    status: "草稿" | "已提交" = "草稿"
  ) => {
    let previous: AllTeacherAvailability | null = null
    let snapshot: AllTeacherAvailability | null = null
    setAvail((prev) => {
      previous = prev
      snapshot = produce(prev)
      return snapshot
    })
    if (flash.length > 0) flashDays(flash)
    const saved = snapshot
    const prior = previous
    const ok = await persistStatus(status)
    if (!ok && saved && prior) {
      setAvail((current) => (current === saved ? prior : current))
    }
    return ok
  }

  const openCustomForKeys = (keys: readonly string[]) => {
    const first = keys[0]
    const entry = first ? getAvailEntry(avail, teacherId, first) : null
    setCustomSeed(entry ? availWindow(entry) : null)
    setCustomKeys([...keys])
    setCustomOpen(true)
  }

  const applyCustomTime = (start: string, end: string) => {
    if (readOnly || customKeys.length === 0) return
    editGen.current += 1
    setUndoRow(null)
    const updates: Record<string, AvailEntry> = {}
    for (const key of customKeys) updates[key] = { kind: "custom", start, end }
    const count = customKeys.length
    const label = formatAvailConfirmLabel({ kind: "custom", start, end })
    void commitNext((prev) => patchTeacherAvail(prev, teacherId, updates), customKeys).then((ok) => {
      if (!ok) return
      pushBanner({
        title: "已記入，尚未提交",
        tone: "info",
        message: `已將 ${count} 日改為${label}。`,
      })
    })
  }

  const toggleDay = (key: string) => {
    if (readOnly) return
    editGen.current += 1
    setUndoRow(null)
    void commitNext((prev) => {
      const existing = getAvailEntry(prev, teacherId, key)
      return patchTeacherAvail(prev, teacherId, { [key]: existing ? null : { kind: "full" } })
    }, [key])
  }

  const fillAllWeekdays = () => {
    if (readOnly || weekdayCount === 0) return
    const updates: Record<string, AvailEntry> = {}
    for (const key of selectableKeys) updates[key] = { kind: "full" }
    const gen = editGen.current + 1
    editGen.current = gen
    let previousRow: Record<string, AvailEntry> | null = null
    void commitNext((prev) => {
      previousRow = { ...(prev[teacherId] ?? {}) }
      return patchTeacherAvail(prev, teacherId, updates)
    }, selectableKeys).then((ok) => {
      if (gen !== editGen.current || !ok || !previousRow) return
      setUndoRow(previousRow)
      pushBanner({
        title: "已記入，尚未提交",
        tone: "info",
        message: `已將 ${weekdayCount} 日記為全節 15:30–20:00。`,
      })
    })
  }

  const undoFill = () => {
    if (readOnly || !undoRow) return
    const row = undoRow
    editGen.current += 1
    setUndoRow(null)
    void commitNext((prev) => setTeacherAvailRow(prev, teacherId, row), selectableKeys).then((ok) => {
      if (!ok) return
      pushBanner({ title: "已還原", tone: "info", message: "已回復剛才的報更。" })
    })
  }

  const saveDraft = async () => {
    const ok = await persistStatus("草稿")
    if (!ok) return
    pushBanner({ title: "已儲存", tone: "success", message: "草稿已儲存。尚未提交。" })
  }

  const confirmSubmit = async () => {
    if (reportedLines.length === 0) return
    const count = reportedLines.length
    const ok = await persistStatus("已提交")
    if (!ok) return
    setConfirmOpen(false)
    setUndoRow(null)
    pushBanner({
      title: "已提交",
      tone: "success",
      message: `${monthLabel} 已提交 ${count} 日。`,
    })
  }

  const withdraw = async () => {
    const ok = await persistStatus("草稿")
    if (!ok) return
    pushBanner({ title: "已撤回", tone: "info", message: "已改回草稿，可繼續修改。" })
  }

  return (
    <div className="space-y-4">
      {tab === "dayLogs" ? (
        <HomeworkDayLogsSection
          students={students}
          hwTeachers={[...teachers]}
          todayDuty={dayLogOverview.todayDuty}
          todayWeekday={dayLogOverview.todayWeekday}
          holidays={holidays}
          academicYearLabel={academicYearLabel}
          canDelete={false}
          preferredTeacherId={teacherId}
          listPath={HW_DAY_LOGS_PATH}
        />
      ) : null}

      {tab === "submit" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {canShiftMonth ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={atMonthMin}
                  onClick={() => goDutyMonth(-1)}
                  aria-label="上一個月"
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <h2 className="min-w-[7.5rem] text-center text-base font-semibold tabular-nums">
                  {monthLabel} 報更
                </h2>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={atMonthMax}
                  onClick={() => goDutyMonth(1)}
                  aria-label="下一個月"
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </>
            ) : (
              <h2 className="text-base font-semibold">{monthLabel} 報更</h2>
            )}
            <SubmitStatusTag status={myStatus} />
            {teacherDisplayName ? (
              <span className="text-sm text-muted-foreground">{teacherDisplayName}</span>
            ) : null}
          </div>

          {readOnly ? (
            <p className="text-sm text-muted-foreground">要修改請先按撤回修改。</p>
          ) : null}

          <div
            className={cn(
              "flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3 shadow-sm",
              isMobile && "sticky top-0 z-10 bg-background/95 backdrop-blur"
            )}
          >
            <span className="text-sm text-muted-foreground">
              本月已報{" "}
              <span className="font-medium tabular-nums text-foreground">{reportedCount}</span> 日
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={readOnly || persisting || weekdayCount === 0}
              onClick={fillAllWeekdays}
            >
              全部平日（{weekdayCount} 日）
            </Button>
          </div>

          {undoRow ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2">
              <p className="text-sm">已將全部平日記為全節，尚未提交。</p>
              <Button type="button" size="sm" variant="outline" disabled={persisting} onClick={undoFill}>
                還原
              </Button>
            </div>
          ) : null}

          <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
            <div className="grid grid-cols-7 border-b border-neutral-500 bg-muted/40 text-center text-xs font-medium text-muted-foreground">
              {MONTH_CALENDAR_WEEK_HEADERS.map((h) => (
                <div key={h} className="px-1 py-2">
                  {h}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7">
              {calendarCells.map((day, idx) => {
                if (!day) {
                  return <div key={`pad-${idx}`} className="min-h-[4.5rem] border-b border-r border-neutral-500 bg-muted/10" />
                }
                const entry = getAvailEntry(avail, teacherId, day.key)
                const cellLabel = formatAvailCellLabel(entry)
                const canPick = day.selectable && !readOnly
                const flashed = flashKeys.has(day.key)
                const timeLabel = entry ? formatAvailConfirmLabel(entry) : "未報"
                const isWeekend = day.weekdayIndex === 0 || day.weekdayIndex === 6
                const isHoliday = Boolean(day.holidayLabel) && !isWeekend

                return (
                  <div
                    key={day.key}
                    className={cn(
                      "relative flex min-h-[4.5rem] flex-col items-start gap-1 border-b border-r border-neutral-500 p-1.5 text-left sm:p-2",
                      isHoliday && "bg-neutral-200 text-neutral-700",
                      isWeekend && "bg-neutral-300 text-neutral-800",
                      day.selectable && Boolean(entry) && "bg-primary/10",
                      flashed && "bg-primary/20"
                    )}
                  >
                    <button
                      type="button"
                      disabled={!canPick}
                      onClick={() => {
                        if (!day.selectable || readOnly) return
                        toggleDay(day.key)
                      }}
                      aria-pressed={Boolean(entry)}
                      aria-label={`${day.key} 星期${day.weekdayChar}${entry ? "，取消報更" : "，報全節"}`}
                      className={cn(
                        "flex w-full items-center justify-between gap-1 rounded-sm text-left",
                        canPick && !entry && "hover:opacity-80",
                        readOnly && "cursor-default"
                      )}
                    >
                      <span className="text-sm font-medium tabular-nums">{day.day}</span>
                      {entry ? (
                        <span
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-primary bg-primary text-[10px] text-primary-foreground"
                          aria-hidden
                        >
                          ✓
                        </span>
                      ) : null}
                    </button>
                    {!day.selectable ? (
                      isWeekend ? (
                        <span className="text-[10px]">週末</span>
                      ) : day.holidayLabel ? (
                        <span className="text-[10px] leading-tight">
                          功輔班假期（{day.holidayLabel.trim()}）
                        </span>
                      ) : null
                    ) : entry && canPick ? (
                      <HintTooltip hint="點擊修改時間" className="w-full">
                        <button
                          type="button"
                          className="w-full rounded-sm text-left text-[10px] font-medium leading-tight text-foreground underline decoration-dotted underline-offset-2 hover:bg-background/80 sm:text-xs"
                          aria-label={`${day.key} 修改時間，目前${timeLabel}`}
                          onClick={() => openCustomForKeys([day.key])}
                        >
                          <span className="sm:hidden">{cellLabel.short}</span>
                          <span className="hidden sm:inline">{cellLabel.clock}</span>
                        </button>
                      </HintTooltip>
                    ) : entry ? (
                      <span className="text-[10px] font-medium leading-tight text-foreground sm:text-xs">
                        <span className="sm:hidden">{cellLabel.short}</span>
                        <span className="hidden sm:inline">{cellLabel.clock}</span>
                      </span>
                    ) : (
                      <span className="text-[10px] text-muted-foreground">未報</span>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            按日子報全節，再按該日取消。要改時間，請按格子上的時間。週末與假期不可報。
          </p>

          <div
            className={cn(
              "flex flex-wrap gap-2",
              isMobile && "sticky bottom-0 z-10 border-t border-border bg-background/95 py-3 backdrop-blur"
            )}
          >
            <Button
              type="button"
              variant="outline"
              disabled={readOnly || persisting}
              onClick={() => void saveDraft()}
            >
              儲存草稿
            </Button>
            {myStatus === "已提交" ? (
              <Button
                type="button"
                variant="outline"
                disabled={persisting}
                loading={persisting}
                loadingText="儲存中…"
                onClick={() => void withdraw()}
              >
                撤回修改
              </Button>
            ) : (
              <Button type="button" disabled={persisting} onClick={() => setConfirmOpen(true)}>
                提交（{reportedCount} 日）
              </Button>
            )}
          </div>
        </div>
      ) : null}

      {tab === "myDuty" ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={atMonthMin}
              onClick={() => goDutyMonth(-1)}
              aria-label="上一個月"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <h2 className="min-w-[7.5rem] text-center text-base font-semibold tabular-nums">
              {monthLabel}
            </h2>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={atMonthMax}
              onClick={() => goDutyMonth(1)}
              aria-label="下一個月"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-2"
              disabled={!canAddToIosCalendar}
              onClick={addToIosCalendar}
            >
              <CalendarPlus className="h-4 w-4" aria-hidden />
              添加至 iOS 月曆
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            只加入畫面顯示月份、屬於你的當值。下載後以 Safari 或「檔案」開啟並加入日曆。
          </p>

          {divisionMode ? (
            <div className="space-y-4">
              {dutySections.map(({ board, days }) => (
                <section key={board.division} className="space-y-2">
                  <h3 className="text-sm font-semibold">
                    {HOMEWORK_DIVISION_LABEL[board.division]}
                  </h3>
                  {board.ready === false ? (
                    <p className="text-sm text-muted-foreground">載入中…</p>
                  ) : board.status !== "已編更" ? (
                    <p className="text-sm text-muted-foreground">本月尚未有已發布的當值。</p>
                  ) : days.length === 0 ? (
                    <p className="text-sm text-muted-foreground">本月未編入你的當值。</p>
                  ) : (
                    <ul className="space-y-2">
                      {days.map((d) => (
                        <li
                          key={`${board.division}-${d.date}`}
                          className="rounded-xl border border-border bg-card px-4 py-3 shadow-sm"
                        >
                          <p className="font-medium tabular-nums">
                            {d.date}（{d.weekday}）
                          </p>
                          <p className="mt-1 text-sm text-muted-foreground">
                            {myDutyRoomLabel(d, teacherId)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ))}
            </div>
          ) : dutyEmptyHint ? (
            <p className="text-sm text-muted-foreground">{dutyEmptyHint}</p>
          ) : (
            <ul className="space-y-2">
              {duties.map((d) => (
                <li
                  key={d.date}
                  className="rounded-xl border border-border bg-card px-4 py-3 shadow-sm"
                >
                  <p className="font-medium tabular-nums">
                    {d.date}（{d.weekday}）
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {myDutyRoomLabel(d, teacherId)}
                  </p>
                </li>
              ))}
            </ul>
          )}

          <HomeworkDutyMonthCalendar
            yearMonth={rosterMonthKey}
            holidays={monthHolidays}
            dutyDays={dutyDays}
            teachers={teachers}
            highlightTeacherId={teacherId}
            showIdleLabels={published}
            lanes={divisionMode ? calendarLanes : undefined}
          />
        </div>
      ) : null}

      <BulkCustomTimeDialog
        open={customOpen}
        count={customKeys.length}
        initialStart={customSeed?.start}
        initialEnd={customSeed?.end}
        onOpenChange={setCustomOpen}
        onSave={applyCustomTime}
      />
      <SubmitAvailConfirmDialog
        open={confirmOpen}
        monthLabel={monthLabel}
        lines={reportedLines}
        persisting={persisting}
        onOpenChange={setConfirmOpen}
        onConfirm={() => void confirmSubmit()}
      />
    </div>
  )
}
