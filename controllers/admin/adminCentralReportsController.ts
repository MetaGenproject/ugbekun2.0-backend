import { Request, Response } from 'express';
import prisma from '../../lib/prisma';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * CENTRAL INTELLIGENCE & REPORTS HUB CONTROLLER
 * Real-world multi-tenant data pipelines for:
 * 1. Student Information Records & Registration Intake (Daily/Weekly/Monthly/Termly)
 * 2. Attendance Analytics & Student Drill-Down
 * 3. Financial Ledger, Fee Aging & Outstanding Debtors
 * 4. Admissions Funnel & Demographic Report
 * 5. Inventory Valuation, Stock at Hand & Items Sold Ledger
 * 6. Staff Attendance, Timecard Log & Punctuality Audits
 * 7. Multi-Tenant CSV Exports
 * ─────────────────────────────────────────────────────────────────────────────
 */

function parsePositiveInt(val: any): number | undefined {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function parseDateBound(raw: any, endOfDay = false): Date | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return undefined;
  if (endOfDay) {
    d.setHours(23, 59, 59, 999);
  } else {
    d.setHours(0, 0, 0, 0);
  }
  return d;
}

function startOfDay(d: Date): Date {
  const out = new Date(d);
  out.setHours(0, 0, 0, 0);
  return out;
}

function endOfDay(d: Date): Date {
  const out = new Date(d);
  out.setHours(23, 59, 59, 999);
  return out;
}

function startOfWeekMonday(d: Date): Date {
  const out = startOfDay(d);
  const day = out.getDay(); // 0=Sun, 1=Mon...
  const diff = day === 0 ? -6 : 1 - day;
  out.setDate(out.getDate() + diff);
  return out;
}

function toIsoDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toMonthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function csvEscape(value: any): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const neutralized = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function buildCsv(headers: string[], rows: any[][]): string {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(row.map(csvEscape).join(','));
  }
  return lines.join('\n');
}

async function getBranchSessions(branchId: number) {
  const years = await prisma.schoolYear.findMany({
    orderBy: { id: 'desc' },
    select: { id: true, schoolYear: true },
  });
  return years.map((y) => ({ id: y.id, name: y.schoolYear }));
}

async function resolveReportSession(
  branchId: number,
  requestedSessionId?: any,
  preferTable: 'enroll' | 'invoice' = 'enroll'
): Promise<number | null> {
  if (String(requestedSessionId || '').toLowerCase() === 'all') {
    return null;
  }
  if (requestedSessionId && !isNaN(Number(requestedSessionId)) && Number(requestedSessionId) > 0) {
    return Number(requestedSessionId);
  }
  const globalSetting = await prisma.globalSettings.findFirst();
  const defaultSessionId = globalSetting?.sessionId || 5;

  if (preferTable === 'invoice') {
    const invCount = await prisma.invoice.count({ where: { sessionId: defaultSessionId, branchId } });
    if (invCount > 0) return defaultSessionId;
    const latestInv = await prisma.invoice.findFirst({
      where: { branchId },
      orderBy: { sessionId: 'desc' },
      select: { sessionId: true },
    });
    if (latestInv?.sessionId) return latestInv.sessionId;
  }

  const count = await prisma.enroll.count({ where: { sessionId: defaultSessionId, branchId } });
  if (count > 0) return defaultSessionId;

  const latest = await prisma.enroll.findFirst({
    where: { branchId },
    orderBy: { sessionId: 'desc' },
    select: { sessionId: true },
  });
  return latest?.sessionId || defaultSessionId;
}

function resolveAcademicTermRange(anchor: Date, requestedTermId?: number) {
  const month = anchor.getMonth() + 1; // 1-12
  const year = anchor.getFullYear();

  // Nigerian academic session calendar starts in September
  const academicStartYear = month >= 9 ? year : year - 1;

  const termDefs = [
    {
      termId: 1,
      termName: '1st Term (Sep – Dec)',
      start: new Date(academicStartYear, 8, 1, 0, 0, 0, 0),
      end: new Date(academicStartYear, 11, 31, 23, 59, 59, 999),
    },
    {
      termId: 2,
      termName: '2nd Term (Jan – Apr)',
      start: new Date(academicStartYear + 1, 0, 1, 0, 0, 0, 0),
      end: new Date(academicStartYear + 1, 3, 30, 23, 59, 59, 999),
    },
    {
      termId: 3,
      termName: '3rd Term (May – Aug)',
      start: new Date(academicStartYear + 1, 4, 1, 0, 0, 0, 0),
      end: new Date(academicStartYear + 1, 7, 31, 23, 59, 59, 999),
    },
  ];

  const autoTermId = month >= 9 ? 1 : month <= 4 ? 2 : 3;
  const activeTermId = requestedTermId && [1, 2, 3].includes(requestedTermId) ? requestedTermId : autoTermId;
  const activeTerm = termDefs.find((t) => t.termId === activeTermId) || termDefs[0];

  return { academicStartYear, termDefs, activeTerm };
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 1. TOTAL STUDENT INFORMATION RECORDS & REGISTRATION REPORT
 * GET /api/admin/reports/student-records
 * ─────────────────────────────────────────────────────────────────────────────
 */
async function computeStudentRecordsData(branchId: number, query: any) {
  const sessions = await getBranchSessions(branchId);
  const rawSessionParam = query.sessionId;
  const sessionId =
    String(rawSessionParam || '').toLowerCase() === 'all'
      ? null
      : await resolveReportSession(branchId, rawSessionParam, 'enroll');

  const classIdFilter = String(query.classId || '').toLowerCase() === 'all' ? undefined : parsePositiveInt(query.classId);
  const statusFilter = String(query.status || 'all').toLowerCase(); // all | active | alumni | inactive
  const period = (['daily', 'weekly', 'monthly', 'termly'].includes(String(query.period || '').toLowerCase())
    ? String(query.period).toLowerCase()
    : 'monthly') as 'daily' | 'weekly' | 'monthly' | 'termly';

  const anchorDateRaw = query.date ? new Date(String(query.date)) : new Date();
  const anchorDate = Number.isNaN(anchorDateRaw.getTime()) ? new Date() : anchorDateRaw;
  const termIdParam = parsePositiveInt(query.termId);
  const customFrom = parseDateBound(query.from, false);
  const customTo = parseDateBound(query.to, true);

  const [classes, allStudents] = await Promise.all([
    prisma.class.findMany({
      where: { branchId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    prisma.student.findMany({
      where: { branchId },
      include: {
        parent: {
          select: { id: true, name: true, mobileno: true, email: true, relation: true },
        },
        enrolls: {
          where: sessionId ? { sessionId, branchId } : { branchId },
          include: {
            class: { select: { id: true, name: true } },
            section: { select: { id: true, name: true } },
          },
          orderBy: [{ sessionId: 'desc' }, { id: 'desc' }],
          take: 1,
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
  ]);

  // Precompute global intake windows across all branch students
  const todayStart = startOfDay(anchorDate);
  const todayEnd = endOfDay(anchorDate);
  const weekStart = startOfWeekMonday(anchorDate);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);
  weekEnd.setHours(23, 59, 59, 999);
  const monthStart = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 0, 0, 0, 0);
  const monthEnd = new Date(anchorDate.getFullYear(), anchorDate.getMonth() + 1, 0, 23, 59, 59, 999);

  const { academicStartYear, termDefs, activeTerm } = resolveAcademicTermRange(anchorDate, termIdParam);

  // Determine active registration window based on selected period (or explicit custom dates)
  let regWindowStart = monthStart;
  let regWindowEnd = monthEnd;
  let regWindowLabel = anchorDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  if (customFrom && customTo) {
    regWindowStart = customFrom;
    regWindowEnd = customTo;
    regWindowLabel = `${toIsoDateKey(customFrom)} to ${toIsoDateKey(customTo)}`;
  } else if (period === 'daily') {
    regWindowStart = todayStart;
    regWindowEnd = todayEnd;
    regWindowLabel = anchorDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  } else if (period === 'weekly') {
    regWindowStart = weekStart;
    regWindowEnd = weekEnd;
    regWindowLabel = `${toIsoDateKey(weekStart)} – ${toIsoDateKey(weekEnd)}`;
  } else if (period === 'termly') {
    regWindowStart = activeTerm.start;
    regWindowEnd = activeTerm.end;
    regWindowLabel = `${activeTerm.termName} (${academicStartYear}/${academicStartYear + 1})`;
  }

  let activeStudentsCount = 0;
  let alumniCount = 0;
  let inactiveCount = 0;
  let maleCount = 0;
  let femaleCount = 0;
  let parentLinkedCount = 0;
  let transportCount = 0;
  let hostelCount = 0;
  let missingContactCount = 0;

  let dailyRegistrationsCount = 0;
  let weeklyRegistrationsCount = 0;
  let monthlyRegistrationsCount = 0;
  let termlyRegistrationsCount = 0;

  // Trend series buckets
  const dailyMap = new Map<string, { key: string; label: string; count: number }>();
  for (let i = 13; i >= 0; i--) {
    const d = new Date(todayStart);
    d.setDate(d.getDate() - i);
    dailyMap.set(toIsoDateKey(d), {
      key: toIsoDateKey(d),
      label: d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      count: 0,
    });
  }

  const weeklyBuckets: Array<{ key: string; label: string; start: Date; end: Date; count: number }> = [];
  for (let i = 7; i >= 0; i--) {
    const ws = new Date(weekStart);
    ws.setDate(ws.getDate() - i * 7);
    const we = new Date(ws);
    we.setDate(we.getDate() + 6);
    we.setHours(23, 59, 59, 999);
    weeklyBuckets.push({
      key: toIsoDateKey(ws),
      label: `${ws.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}`,
      start: ws,
      end: we,
      count: 0,
    });
  }

  const monthlyMap = new Map<string, { key: string; label: string; count: number }>();
  for (let i = 11; i >= 0; i--) {
    const md = new Date(anchorDate.getFullYear(), anchorDate.getMonth() - i, 1);
    monthlyMap.set(toMonthKey(md), {
      key: toMonthKey(md),
      label: md.toLocaleDateString('en-US', { month: 'short', year: '2-digit' }),
      count: 0,
    });
  }

  const termCounts = termDefs.map((t) => ({
    termId: t.termId,
    label: t.termName,
    start: toIsoDateKey(t.start),
    end: toIsoDateKey(t.end),
    count: 0,
  }));

  const classMap = new Map<
    number,
    { classId: number; className: string; total: number; male: number; female: number; active: number }
  >();
  classes.forEach((c) => {
    classMap.set(c.id, { classId: c.id, className: c.name, total: 0, male: 0, female: 0, active: 0 });
  });

  const normalizedRecords: any[] = [];
  const registrationRecords: any[] = [];

  for (const s of allStudents) {
    const enroll = s.enrolls?.[0];
    // When scoped to a specific session, skip students not enrolled in that session unless they have no enroll filter
    if (sessionId && !enroll) {
      continue;
    }

    const isAlumni = enroll?.isAlumni === 1;
    const recordStatus = isAlumni ? 'alumni' : s.active ? 'active' : 'inactive';

    if (isAlumni) alumniCount++;
    else if (s.active) activeStudentsCount++;
    else inactiveCount++;

    const g = (s.gender || '').toLowerCase();
    if (g.startsWith('f')) femaleCount++;
    else if (g.startsWith('m')) maleCount++;

    if (s.parent?.id) parentLinkedCount++;
    if ((s.routeId || 0) > 0) transportCount++;
    if ((s.hostelId || 0) > 0) hostelCount++;
    if (!s.parent?.mobileno && !s.mobileno) missingContactCount++;

    if (enroll?.classId && classMap.has(enroll.classId)) {
      const cEntry = classMap.get(enroll.classId)!;
      cEntry.total++;
      if (!isAlumni && s.active) cEntry.active++;
      if (g.startsWith('f')) cEntry.female++;
      else if (g.startsWith('m')) cEntry.male++;
    }

    const regDt = new Date(s.admissionDate || s.createdAt);
    const regMs = regDt.getTime();

    if (regMs >= todayStart.getTime() && regMs <= todayEnd.getTime()) dailyRegistrationsCount++;
    if (regMs >= weekStart.getTime() && regMs <= weekEnd.getTime()) weeklyRegistrationsCount++;
    if (regMs >= monthStart.getTime() && regMs <= monthEnd.getTime()) monthlyRegistrationsCount++;
    if (regMs >= activeTerm.start.getTime() && regMs <= activeTerm.end.getTime()) termlyRegistrationsCount++;

    const dk = toIsoDateKey(regDt);
    if (dailyMap.has(dk)) dailyMap.get(dk)!.count++;

    for (const wb of weeklyBuckets) {
      if (regMs >= wb.start.getTime() && regMs <= wb.end.getTime()) {
        wb.count++;
        break;
      }
    }

    const mk = toMonthKey(regDt);
    if (monthlyMap.has(mk)) monthlyMap.get(mk)!.count++;

    for (const tb of termCounts) {
      const def = termDefs.find((d) => d.termId === tb.termId)!;
      if (regMs >= def.start.getTime() && regMs <= def.end.getTime()) {
        tb.count++;
        break;
      }
    }

    const matchesClass = !classIdFilter || enroll?.classId === classIdFilter;
    const matchesStatus = statusFilter === 'all' || recordStatus === statusFilter;

    const fullName = `${s.firstName || ''} ${s.lastName || ''}`.trim() || `Student #${s.id}`;
    const row = {
      studentId: s.id,
      registerNo: s.registerNo || `STU-${s.id}`,
      fullName,
      firstName: s.firstName || '',
      lastName: s.lastName || '',
      gender: s.gender || 'Not Specified',
      birthday: s.birthday,
      classId: enroll?.classId || null,
      className: enroll?.class?.name || 'Unassigned',
      sectionName: enroll?.section?.name || '-',
      admissionDate: regDt,
      createdAt: s.createdAt,
      status: recordStatus,
      active: s.active,
      parentName: s.parent?.name || 'Not Linked',
      parentPhone: s.parent?.mobileno || s.mobileno || '—',
      parentEmail: s.parent?.email || s.email || '—',
      address: s.currentAddress || s.permanentAddress || [s.city, s.state].filter(Boolean).join(', ') || '—',
      bloodGroup: s.bloodGroup || '—',
      religion: s.religion || '—',
      transportAssigned: (s.routeId || 0) > 0,
      hostelAssigned: (s.hostelId || 0) > 0,
      photo: s.photo || null,
    };

    if (matchesClass && matchesStatus) {
      normalizedRecords.push(row);
      if (regMs >= regWindowStart.getTime() && regMs <= regWindowEnd.getTime()) {
        registrationRecords.push(row);
      }
    }
  }

  const totalStudentsCount = activeStudentsCount + alumniCount + inactiveCount;
  const registrationSeries =
    period === 'daily'
      ? Array.from(dailyMap.values())
      : period === 'weekly'
      ? weeklyBuckets.map((b) => ({ key: b.key, label: `Wk ${b.label}`, count: b.count }))
      : period === 'termly'
      ? termCounts.map((t) => ({ key: String(t.termId), label: t.label, count: t.count }))
      : Array.from(monthlyMap.values());

  return {
    sessions,
    selectedSessionId: sessionId || 'all',
    classes,
    selectedClassId: classIdFilter || 'all',
    period,
    activeTermId: activeTerm.termId,
    regWindowLabel,
    summary: {
      totalStudents: totalStudentsCount,
      activeStudents: activeStudentsCount,
      alumniStudents: alumniCount,
      inactiveStudents: inactiveCount,
      maleCount,
      femaleCount,
      parentLinkedCount,
      transportCount,
      hostelCount,
      missingContactCount,
      registrations: {
        daily: dailyRegistrationsCount,
        weekly: weeklyRegistrationsCount,
        monthly: monthlyRegistrationsCount,
        termly: termlyRegistrationsCount,
      },
    },
    classBreakdown: Array.from(classMap.values()).sort((a, b) => b.total - a.total),
    registrationSeries,
    termBreakdown: termCounts,
    records: normalizedRecords,
    registrations: registrationRecords,
  };
}

export async function getStudentRecordsReport(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  try {
    const data = await computeStudentRecordsData(branchId, req.query || {});
    return res.json({ success: true, ...data });
  } catch (error: any) {
    console.error('[REPORTS] Student records error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to generate student information report.',
    });
  }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 2. ATTENDANCE ANALYTICS & STUDENT DRILL-DOWN
 * GET /api/admin/reports/attendance-analytics
 * ─────────────────────────────────────────────────────────────────────────────
 */
async function computeAttendanceAnalyticsData(branchId: number, query: any) {
  const sessions = await getBranchSessions(branchId);
  const rawClassParam = String(query.classId || '').toLowerCase();
  const classId = rawClassParam && rawClassParam !== 'all' ? parsePositiveInt(query.classId) : undefined;
  const sectionId = parsePositiveInt(query.sectionId);
  const rawMonthParam = String(query.month || '').toLowerCase();
  const month = rawMonthParam && rawMonthParam !== 'all' ? parsePositiveInt(query.month) : undefined;
  const year = parsePositiveInt(query.year) || new Date().getFullYear();

  const sessionId = await resolveReportSession(branchId, query.sessionId, 'enroll');

  const classes = await prisma.class.findMany({
    where: { branchId },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });

  let dateFilter: any = {};
  if (month && month >= 1 && month <= 12) {
    dateFilter = {
      gte: new Date(year, month - 1, 1, 0, 0, 0, 0),
      lte: new Date(year, month, 0, 23, 59, 59, 999),
    };
  }

  const enrollments = await prisma.enroll.findMany({
    where: {
      branchId,
      ...(sessionId ? { sessionId } : {}),
      ...(classId ? { classId } : {}),
      ...(sectionId ? { sectionId } : {}),
      isAlumni: 0,
    },
    include: {
      student: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          registerNo: true,
          gender: true,
          active: true,
        },
      },
      class: { select: { id: true, name: true } },
      section: { select: { id: true, name: true } },
    },
    orderBy: { student: { lastName: 'asc' } },
  });

  // Deduplicate by studentId in case multi-session view
  const uniqueEnrollMap = new Map<number, (typeof enrollments)[number]>();
  for (const e of enrollments) {
    if (!uniqueEnrollMap.has(e.studentId)) {
      uniqueEnrollMap.set(e.studentId, e);
    }
  }
  const uniqueEnrollments = Array.from(uniqueEnrollMap.values());
  const studentIds = uniqueEnrollments.map((e) => e.studentId);

  const attendanceRecords =
    studentIds.length > 0 || !classId
      ? await prisma.attendance.findMany({
          where: {
            branchId,
            ...(classId ? { classId } : {}),
            ...(sectionId ? { sectionId } : {}),
            ...(studentIds.length > 0 ? { studentId: { in: studentIds } } : {}),
            ...(Object.keys(dateFilter).length > 0 ? { attendanceDate: dateFilter } : {}),
          },
          select: {
            id: true,
            studentId: true,
            classId: true,
            status: true,
            attendanceDate: true,
            remark: true,
          },
          orderBy: { attendanceDate: 'asc' },
        })
      : [];

  const distinctDays = new Set<string>();
  const studentAttendanceMap = new Map<
    number,
    { present: number; absent: number; late: number; remarks: string[] }
  >();
  studentIds.forEach((id) => {
    studentAttendanceMap.set(id, { present: 0, absent: 0, late: 0, remarks: [] });
  });

  const dailyTrendMap = new Map<string, { date: string; present: number; absent: number; late: number }>();
  const classRollupMap = new Map<
    number,
    { classId: number; className: string; enrolled: number; present: number; absent: number; late: number }
  >();
  classes.forEach((c) => {
    classRollupMap.set(c.id, { classId: c.id, className: c.name, enrolled: 0, present: 0, absent: 0, late: 0 });
  });
  for (const e of uniqueEnrollments) {
    const c = classRollupMap.get(e.classId);
    if (c) c.enrolled += 1;
  }

  for (const record of attendanceRecords) {
    const dateKey =
      record.attendanceDate instanceof Date
        ? toIsoDateKey(record.attendanceDate)
        : String(record.attendanceDate).split('T')[0];
    distinctDays.add(dateKey);

    if (!dailyTrendMap.has(dateKey)) {
      dailyTrendMap.set(dateKey, { date: dateKey, present: 0, absent: 0, late: 0 });
    }
    const dayEntry = dailyTrendMap.get(dateKey)!;
    const classEntry = classRollupMap.get(record.classId);
    const stats = studentAttendanceMap.get(record.studentId);

    const normStatus = (record.status || '').toLowerCase();
    if (normStatus === 'present' || normStatus === 'p') {
      dayEntry.present += 1;
      if (classEntry) classEntry.present += 1;
      if (stats) stats.present += 1;
    } else if (normStatus === 'absent' || normStatus === 'a') {
      dayEntry.absent += 1;
      if (classEntry) classEntry.absent += 1;
      if (stats) stats.absent += 1;
    } else if (normStatus === 'late' || normStatus === 'l') {
      dayEntry.late += 1;
      if (classEntry) classEntry.late += 1;
      if (stats) stats.late += 1;
    }

    if (stats && record.remark && record.remark.trim()) {
      stats.remarks.push(record.remark.trim());
    }
  }

  const totalSchoolDays = distinctDays.size;

  let cohortTotalPresent = 0;
  let cohortTotalAbsent = 0;
  let cohortTotalLate = 0;

  const studentDrillDown = uniqueEnrollments.map((enroll) => {
    const stats = studentAttendanceMap.get(enroll.studentId) || { present: 0, absent: 0, late: 0, remarks: [] };
    const totalDaysRecorded = stats.present + stats.absent + stats.late;

    cohortTotalPresent += stats.present;
    cohortTotalAbsent += stats.absent;
    cohortTotalLate += stats.late;

    const attendanceRate =
      totalDaysRecorded > 0
        ? Number((((stats.present + stats.late) / totalDaysRecorded) * 100).toFixed(1))
        : 0;

    let punctualityFlag = 'No Roll Call Logged';
    if (totalDaysRecorded > 0) {
      if (stats.late > 2) punctualityFlag = `${stats.late} Late Flags - Needs Follow-up`;
      else if (stats.late > 0) punctualityFlag = `${stats.late} Late Flag - Noticeable`;
      else punctualityFlag = '0 Late Flags - On Time';
    }

    let performanceRemark = totalDaysRecorded === 0 ? 'No attendance records in selected period' : 'Consistent Attendance';
    if (totalDaysRecorded > 0) {
      if (attendanceRate < 75) performanceRemark = 'Attendance Warning - Follow-up Required';
      else if (attendanceRate < 85) performanceRemark = 'Satisfactory Attendance';
      else if (stats.absent > 0) performanceRemark = `${stats.absent} Day(s) Absent`;
    }
    if (stats.remarks.length > 0) {
      performanceRemark = stats.remarks[0];
    }

    return {
      studentId: enroll.student.id,
      studentName: `${enroll.student.firstName || ''} ${enroll.student.lastName || ''}`.trim(),
      admissionNo: enroll.student.registerNo || `ADM-${enroll.student.id}`,
      gender: enroll.student.gender || 'Not Specified',
      className: enroll.class?.name || 'Class',
      sectionName: enroll.section?.name || 'A',
      presentDays: stats.present,
      absentDays: stats.absent,
      lateDays: stats.late,
      totalDaysRecorded,
      attendanceRate,
      punctualityFlag,
      remarks: performanceRemark,
    };
  });

  const totalRecordedAll = cohortTotalPresent + cohortTotalAbsent + cohortTotalLate;
  const overallAttendanceRate =
    totalRecordedAll > 0
      ? Number((((cohortTotalPresent + cohortTotalLate) / totalRecordedAll) * 100).toFixed(1))
      : 0;

  const classBreakdown = Array.from(classRollupMap.values())
    .filter((c) => c.enrolled > 0 || c.present + c.absent + c.late > 0)
    .map((c) => {
      const total = c.present + c.absent + c.late;
      return {
        ...c,
        totalRecords: total,
        attendanceRate: total > 0 ? Number((((c.present + c.late) / total) * 100).toFixed(1)) : 0,
      };
    });

  const dailyTrend = Array.from(dailyTrendMap.values())
    .slice(-21)
    .map((d) => {
      const total = d.present + d.absent + d.late;
      return {
        ...d,
        rate: total > 0 ? Number((((d.present + d.late) / total) * 100).toFixed(1)) : 0,
      };
    });

  return {
    sessions,
    sessionId: sessionId || 'all',
    classes,
    selectedClassId: classId || 'all',
    selectedClassName: classId ? classes.find((c) => c.id === classId)?.name || 'Selected Class' : 'All Classes (School-Wide)',
    schoolDays: totalSchoolDays,
    summary: {
      enrolledCount: uniqueEnrollments.length,
      overallAttendanceRate,
      totalAbsences: cohortTotalAbsent,
      totalLate: cohortTotalLate,
      totalPresent: cohortTotalPresent,
      totalRecordsLogged: totalRecordedAll,
    },
    classBreakdown,
    dailyTrend,
    students: studentDrillDown,
  };
}

export async function getAttendanceAnalyticsReport(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  try {
    const data = await computeAttendanceAnalyticsData(branchId, req.query || {});
    return res.json({ success: true, ...data });
  } catch (error: any) {
    console.error('[REPORTS] Attendance analytics error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate attendance report.' });
  }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 3. FINANCIAL LEDGER, FEE AGING & OUTSTANDING DEBTORS
 * GET /api/admin/reports/financial-aging
 * ─────────────────────────────────────────────────────────────────────────────
 */
async function computeFinancialAgingData(branchId: number, query: any) {
  const sessions = await getBranchSessions(branchId);
  const classes = await prisma.class.findMany({
    where: { branchId },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });

  const rawSessionParam = String(query.sessionId || '');
  const sessionId = await resolveReportSession(branchId, rawSessionParam, 'invoice');
  const classId = String(query.classId || '').toLowerCase() === 'all' ? undefined : parsePositiveInt(query.classId);

  const invoices = await prisma.invoice.findMany({
    where: {
      branchId,
      ...(sessionId ? { sessionId } : {}),
    },
    include: {
      student: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          registerNo: true,
          mobileno: true,
          parent: {
            select: { id: true, name: true, mobileno: true, email: true },
          },
          enrolls: {
            where: sessionId ? { sessionId, isAlumni: 0 } : { isAlumni: 0 },
            take: 1,
            orderBy: { sessionId: 'desc' },
            include: {
              class: { select: { id: true, name: true } },
              section: { select: { id: true, name: true } },
            },
          },
        },
      },
      items: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  // Apply optional class filter consistently across metrics + debtors
  const scopedInvoices = classId
    ? invoices.filter((inv) => inv.student?.enrolls?.[0]?.class?.id === classId)
    : invoices;

  let totalTuitionInvoiced = 0;
  let totalPaymentsCollected = 0;
  let outstandingBalanceDue = 0;

  const now = new Date();
  const agingSchedule = {
    '0-30': { key: '0-30', range: '0 - 30 Days', overdueBalance: 0, studentCount: 0, riskLevel: 'Normal / Grace Period', riskColor: 'emerald' },
    '31-60': { key: '31-60', range: '31 - 60 Days', overdueBalance: 0, studentCount: 0, riskLevel: 'Moderate Attention', riskColor: 'blue' },
    '61-90': { key: '61-90', range: '61 - 90 Days', overdueBalance: 0, studentCount: 0, riskLevel: 'High Priority Follow-up', riskColor: 'amber' },
    '90+': { key: '90+', range: '90+ Days', overdueBalance: 0, studentCount: 0, riskLevel: 'Critical / Escalated', riskColor: 'rose' },
  };

  const classArrearsMap = new Map<
    string,
    { className: string; invoiced: number; collected: number; outstanding: number; debtorCount: number; invoiceCount: number }
  >();

  const debtorsList: any[] = [];
  const debtorStudentIds = new Set<number>();

  for (const inv of scopedInvoices) {
    const totalFee = Number(inv.totalAmount || 0);
    const paidAmount = Number(inv.paidAmount || 0);
    const rawBalance = inv.balanceAmount !== undefined && inv.balanceAmount !== null
      ? Number(inv.balanceAmount)
      : Math.max(0, totalFee - paidAmount);
    const balance = Math.max(0, Math.min(totalFee, rawBalance));

    totalTuitionInvoiced += totalFee;
    totalPaymentsCollected += paidAmount;
    outstandingBalanceDue += balance;

    const currentEnroll = inv.student?.enrolls?.[0];
    const className = currentEnroll?.class?.name || 'Unassigned';
    const sectionName = currentEnroll?.section?.name || '';

    if (!classArrearsMap.has(className)) {
      classArrearsMap.set(className, {
        className,
        invoiced: 0,
        collected: 0,
        outstanding: 0,
        debtorCount: 0,
        invoiceCount: 0,
      });
    }
    const clsRow = classArrearsMap.get(className)!;
    clsRow.invoiced += totalFee;
    clsRow.collected += paidAmount;
    clsRow.outstanding += balance;
    clsRow.invoiceCount += 1;

    if (balance > 0 && inv.status !== 'waived' && inv.student) {
      clsRow.debtorCount += 1;
      debtorStudentIds.add(inv.student.id);

      const refDate = inv.dueDate || inv.issuedAt || inv.createdAt;
      const diffMs = now.getTime() - new Date(refDate).getTime();
      const daysOverdue = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));

      let bucket: '0-30' | '31-60' | '61-90' | '90+' = '0-30';
      if (daysOverdue > 90) bucket = '90+';
      else if (daysOverdue > 60) bucket = '61-90';
      else if (daysOverdue > 30) bucket = '31-60';

      agingSchedule[bucket].overdueBalance += balance;
      agingSchedule[bucket].studentCount += 1;

      debtorsList.push({
        invoiceId: inv.id,
        invoiceNo: inv.invoiceNo,
        termLabel: inv.termLabel || 'Current Term',
        dueDate: inv.dueDate,
        studentId: inv.student.id,
        studentName: `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim(),
        admissionNo: inv.student.registerNo || `ADM-${inv.student.id}`,
        className: `${className} ${sectionName}`.trim(),
        totalFee,
        paidAmount,
        balance,
        daysOverdue,
        agingBucket: bucket,
        riskLevel: agingSchedule[bucket].riskLevel,
        parentName: inv.student.parent?.name || 'Parent/Guardian',
        parentPhone: inv.student.parent?.mobileno || inv.student.mobileno || 'Not Provided',
        feeBreakdown: inv.items.map((it) => ({
          description: it.description,
          amount: Number(it.amount),
        })),
      });
    }
  }

  debtorsList.sort((a, b) => b.balance - a.balance);

  const collectionEfficiency =
    totalTuitionInvoiced > 0
      ? Number(((totalPaymentsCollected / totalTuitionInvoiced) * 100).toFixed(1))
      : 0;

  const recentPayments = await prisma.payment.findMany({
    where: {
      branchId,
      ...(sessionId ? { invoice: { sessionId } } : {}),
    },
    take: 50,
    orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
    include: {
      invoice: {
        select: {
          invoiceNo: true,
          student: { select: { firstName: true, lastName: true, registerNo: true } },
        },
      },
    },
  });

  const paymentMethodTotals = new Map<string, { method: string; totalAmount: number; count: number }>();
  const financialLedger = recentPayments.map((p) => {
    const methodLabel = (p.method || 'Direct Transfer').replace(/_/g, ' ');
    if (!paymentMethodTotals.has(methodLabel)) {
      paymentMethodTotals.set(methodLabel, { method: methodLabel, totalAmount: 0, count: 0 });
    }
    const pm = paymentMethodTotals.get(methodLabel)!;
    pm.totalAmount += Number(p.amount);
    pm.count += 1;

    const studentName = p.invoice?.student
      ? `${p.invoice.student.firstName || ''} ${p.invoice.student.lastName || ''}`.trim()
      : 'Student';

    return {
      paymentId: p.id,
      receiptNo: `RCT-${p.id.toString().padStart(6, '0')}`,
      invoiceNo: p.invoice?.invoiceNo || 'INV-DIRECT',
      studentName,
      admissionNo: p.invoice?.student?.registerNo || 'N/A',
      amount: Number(p.amount),
      paymentMethod: methodLabel,
      bankReference: p.reference || 'N/A',
      cashierId: p.receivedBy ? `STAFF-${p.receivedBy}` : 'Cashier Desk',
      paymentDate: p.paidAt || p.createdAt,
    };
  });

  return {
    sessions,
    sessionId: sessionId || 'all',
    classes,
    selectedClassId: classId || 'all',
    revenueMetrics: {
      totalTuitionInvoiced,
      totalPaymentsCollected,
      outstandingBalanceDue,
      collectionEfficiency,
      uniqueDebtorCount: debtorStudentIds.size,
      totalInvoices: scopedInvoices.length,
    },
    agingSchedule: Object.values(agingSchedule),
    classSummary: Array.from(classArrearsMap.values()).sort((a, b) => b.outstanding - a.outstanding),
    paymentMethods: Array.from(paymentMethodTotals.values()),
    debtors: debtorsList,
    financialLedger,
  };
}

export async function getFinancialAgingDebtorsReport(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  try {
    const data = await computeFinancialAgingData(branchId, req.query || {});
    return res.json({ success: true, ...data });
  } catch (error: any) {
    console.error('[REPORTS] Financial aging report error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate financial aging report.' });
  }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 4. ADMISSIONS FUNNEL & DEMOGRAPHIC REPORT
 * GET /api/admin/reports/admissions-funnel
 * ─────────────────────────────────────────────────────────────────────────────
 */
async function computeAdmissionsFunnelData(branchId: number, query: any) {
  const sessions = await getBranchSessions(branchId);
  const sessionId = await resolveReportSession(branchId, query.sessionId, 'enroll');
  const fromDate = parseDateBound(query.from, false);
  const toDate = parseDateBound(query.to, true);

  const [onlineAdmissions, enrollments, allClasses] = await Promise.all([
    prisma.onlineAdmission.findMany({
      where: {
        branchId,
        ...(fromDate || toDate
          ? {
              applyDate: {
                ...(fromDate ? { gte: fromDate } : {}),
                ...(toDate ? { lte: toDate } : {}),
              },
            }
          : {}),
      },
      select: {
        id: true,
        referenceNo: true,
        firstName: true,
        lastName: true,
        gender: true,
        mobileNo: true,
        status: true,
        paymentStatus: true,
        paymentAmount: true,
        applyDate: true,
        classId: true,
      },
      orderBy: { applyDate: 'desc' },
    }),
    prisma.enroll.findMany({
      where: {
        branchId,
        ...(sessionId ? { sessionId } : {}),
        isAlumni: 0,
      },
      include: {
        student: { select: { id: true, gender: true, active: true, admissionDate: true, createdAt: true } },
        class: { select: { id: true, name: true } },
        section: { select: { id: true, name: true } },
      },
    }),
    prisma.class.findMany({
      where: { branchId },
      include: {
        sections: {
          include: { section: { select: { id: true, name: true } } },
        },
      },
      orderBy: { name: 'asc' },
    }),
  ]);

  const classNameMap = new Map(allClasses.map((c) => [c.id, c.name]));

  // Deduplicate enrolled student count
  const uniqueEnrolledMap = new Map<number, (typeof enrollments)[number]>();
  for (const e of enrollments) {
    if (!uniqueEnrolledMap.has(e.studentId)) {
      uniqueEnrolledMap.set(e.studentId, e);
    }
  }
  const uniqueEnrolls = Array.from(uniqueEnrolledMap.values());
  const enrolledCount = uniqueEnrolls.length;

  // Real online admission stage tallies (1=Pending, 2=Screening, 3=Approved/Enrolled, 0/4=Rejected)
  const pendingCount = onlineAdmissions.filter((a) => a.status === 1).length;
  const screeningCount = onlineAdmissions.filter((a) => a.status === 2).length;
  const approvedOnlineCount = onlineAdmissions.filter((a) => a.status === 3).length;
  const rejectedCount = onlineAdmissions.filter((a) => a.status === 0 || a.status === 4).length;

  const onlineTotal = onlineAdmissions.length;
  const directIntakeCount = Math.max(0, enrolledCount - approvedOnlineCount);
  const totalPipelineLeads = onlineTotal + directIntakeCount;
  const conversionRate =
    totalPipelineLeads > 0 ? Number(((enrolledCount / totalPipelineLeads) * 100).toFixed(1)) : 0;
  const onlineApprovalRate =
    onlineTotal > 0 ? Number(((approvedOnlineCount / onlineTotal) * 100).toFixed(1)) : 0;

  const funnel = {
    totalPipelineLeads,
    onlineApplications: onlineTotal,
    pendingReview: pendingCount,
    screening: screeningCount,
    approvedOnline: approvedOnlineCount,
    rejected: rejectedCount,
    directIntake: directIntakeCount,
    enrolled: enrolledCount,
    conversionRate,
    onlineApprovalRate,
  };

  let femaleCount = 0;
  let maleCount = 0;
  let unspecifiedCount = 0;
  for (const e of uniqueEnrolls) {
    const g = (e.student?.gender || '').toLowerCase();
    if (g.startsWith('f')) femaleCount++;
    else if (g.startsWith('m')) maleCount++;
    else unspecifiedCount++;
  }

  const denom = enrolledCount || 1;
  const femalePercent = enrolledCount > 0 ? Number(((femaleCount / denom) * 100).toFixed(1)) : 0;
  const malePercent = enrolledCount > 0 ? Number(((maleCount / denom) * 100).toFixed(1)) : 0;

  const classCapacities = allClasses.map((cls) => {
    const classEnrolls = uniqueEnrolls.filter((e) => e.classId === cls.id);
    const enrolledSeats = classEnrolls.length;
    const capacity = (cls.sections?.length || 1) * 35;
    const utilizationRate = capacity > 0 ? Number(Math.min(100, (enrolledSeats / capacity) * 100).toFixed(1)) : 0;

    return {
      classId: cls.id,
      className: cls.name,
      sectionCount: cls.sections?.length || 1,
      enrolledSeats,
      capacity,
      utilizationRate,
      isFull: enrolledSeats >= capacity,
      onlineApplicants: onlineAdmissions.filter((a) => a.classId === cls.id).length,
    };
  });

  const statusLabel = (s: number) =>
    s === 3 ? 'Approved & Enrolled' : s === 2 ? 'Screening' : s === 1 ? 'Pending Review' : 'Declined';

  const recentApplications = onlineAdmissions.slice(0, 50).map((a) => ({
    id: a.id,
    referenceNo: a.referenceNo || `APP-${a.id}`,
    applicantName: `${a.firstName} ${a.lastName || ''}`.trim(),
    gender: a.gender || '—',
    phone: a.mobileNo || '—',
    targetClass: classNameMap.get(a.classId) || `Class #${a.classId}`,
    status: a.status,
    statusLabel: statusLabel(a.status),
    paymentStatus: a.paymentStatus === 1 ? 'Paid' : 'Unpaid',
    paymentAmount: Number(a.paymentAmount || 0),
    applyDate: a.applyDate,
  }));

  return {
    sessions,
    sessionId: sessionId || 'all',
    funnel,
    demographics: {
      totalEnrolled: enrolledCount,
      femaleCount,
      femalePercent,
      maleCount,
      malePercent,
      unspecifiedCount,
    },
    classCapacities,
    recentApplications,
  };
}

export async function getAdmissionsFunnelReport(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  try {
    const data = await computeAdmissionsFunnelData(branchId, req.query || {});
    return res.json({ success: true, ...data });
  } catch (error: any) {
    console.error('[REPORTS] Admissions funnel report error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate admissions funnel report.' });
  }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 5. INVENTORY VALUATION, STOCK AT HAND & ITEMS SOLD REPORT
 * GET /api/admin/reports/inventory-valuation
 * ─────────────────────────────────────────────────────────────────────────────
 */
async function computeInventoryValuationData(branchId: number, query: any) {
  const categoryFilter = query.category && String(query.category) !== 'all' ? String(query.category) : undefined;
  const stockStatusFilter = String(query.stockStatus || 'all').toLowerCase(); // all | adequate | low | out
  const fromDate = parseDateBound(query.from, false);
  const toDate = parseDateBound(query.to, true);

  const txDateWhere =
    fromDate || toDate
      ? {
          createdAt: {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          },
        }
      : {};

  const [items, allBranchTransactions] = await Promise.all([
    prisma.inventoryItem.findMany({
      where: {
        branchId,
        ...(categoryFilter ? { category: categoryFilter } : {}),
      },
      orderBy: { name: 'asc' },
    }),
    prisma.inventoryTransaction.findMany({
      where: {
        item: {
          branchId,
          ...(categoryFilter ? { category: categoryFilter } : {}),
        },
        ...txDateWhere,
      },
      orderBy: { createdAt: 'desc' },
      include: {
        item: { select: { id: true, name: true, category: true, unit: true, unitCost: true } },
      },
    }),
  ]);

  // Aggregate transaction totals per item within selected window
  const itemTxAgg = new Map<
    number,
    { soldQty: number; salesRevenue: number; purchasedQty: number; purchaseSpend: number }
  >();

  let totalPeriodSalesRevenue = 0;
  let totalPeriodSoldUnits = 0;
  let totalPeriodPurchasedUnits = 0;
  let totalPeriodPurchaseSpend = 0;

  for (const tx of allBranchTransactions) {
    if (!itemTxAgg.has(tx.itemId)) {
      itemTxAgg.set(tx.itemId, { soldQty: 0, salesRevenue: 0, purchasedQty: 0, purchaseSpend: 0 });
    }
    const entry = itemTxAgg.get(tx.itemId)!;
    const type = (tx.type || '').toUpperCase();
    if (type === 'SALE') {
      entry.soldQty += tx.quantity;
      entry.salesRevenue += Number(tx.totalAmount || tx.quantity * tx.unitPrice || 0);
      totalPeriodSoldUnits += tx.quantity;
      totalPeriodSalesRevenue += Number(tx.totalAmount || tx.quantity * tx.unitPrice || 0);
    } else if (type === 'PURCHASE') {
      entry.purchasedQty += tx.quantity;
      entry.purchaseSpend += Number(tx.totalAmount || tx.quantity * tx.unitPrice || 0);
      totalPeriodPurchasedUnits += tx.quantity;
      totalPeriodPurchaseSpend += Number(tx.totalAmount || tx.quantity * tx.unitPrice || 0);
    }
  }

  let totalAssetBookValue = 0;
  let totalRetailValue = 0;
  let totalStockUnitsOnHand = 0;
  let totalPurchasedUnitsAllTime = 0;
  let totalSoldUnitsAllTime = 0;
  let totalSalesRevenueEffective = 0;
  let totalCogs = 0;
  let lowStockCount = 0;
  let outOfStockCount = 0;

  const categoryMap = new Map<
    string,
    {
      category: string;
      skuCount: number;
      stockOnHand: number;
      purchasedQty: number;
      soldQty: number;
      salesRevenue: number;
      bookValue: number;
      retailValue: number;
    }
  >();

  const hasDateRange = Boolean(fromDate || toDate);

  const inventoryItems = items
    .map((item) => {
      const stock = item.quantityBalance || 0;
      const cost = Number(item.unitCost || 0);
      const price = Number(item.unitPrice || 0);
      const reorderLevel = item.reorderLevel || 5;

      const txStats = itemTxAgg.get(item.id) || {
        soldQty: 0,
        salesRevenue: 0,
        purchasedQty: 0,
        purchaseSpend: 0,
      };

      const qtyPurchased = hasDateRange ? txStats.purchasedQty : Math.max(item.totalPurchasedInt || 0, txStats.purchasedQty);
      const qtySold = hasDateRange ? txStats.soldQty : Math.max(item.totalSoldInt || 0, txStats.soldQty);
      const itemSalesRevenue = txStats.salesRevenue > 0 ? txStats.salesRevenue : qtySold * price;
      const itemCogs = qtySold * cost;
      const itemGrossProfit = itemSalesRevenue - itemCogs;

      const itemBookValue = stock * cost;
      const itemRetailValue = stock * price;

      let status = 'Adequate';
      let statusColor: 'emerald' | 'amber' | 'rose' = 'emerald';
      let statusKey: 'adequate' | 'low' | 'out' = 'adequate';

      if (stock <= 0) {
        status = 'Out of Stock';
        statusColor = 'rose';
        statusKey = 'out';
        outOfStockCount++;
        lowStockCount++;
      } else if (stock <= Math.ceil(reorderLevel * 0.5)) {
        status = 'Critical: Low Stock';
        statusColor = 'rose';
        statusKey = 'low';
        lowStockCount++;
      } else if (stock <= reorderLevel) {
        status = 'Warning: Low Stock';
        statusColor = 'amber';
        statusKey = 'low';
        lowStockCount++;
      }

      totalAssetBookValue += itemBookValue;
      totalRetailValue += itemRetailValue;
      totalStockUnitsOnHand += stock;
      totalPurchasedUnitsAllTime += qtyPurchased;
      totalSoldUnitsAllTime += qtySold;
      totalSalesRevenueEffective += itemSalesRevenue;
      totalCogs += itemCogs;

      const cat = item.category || 'General';
      if (!categoryMap.has(cat)) {
        categoryMap.set(cat, {
          category: cat,
          skuCount: 0,
          stockOnHand: 0,
          purchasedQty: 0,
          soldQty: 0,
          salesRevenue: 0,
          bookValue: 0,
          retailValue: 0,
        });
      }
      const catEntry = categoryMap.get(cat)!;
      catEntry.skuCount += 1;
      catEntry.stockOnHand += stock;
      catEntry.purchasedQty += qtyPurchased;
      catEntry.soldQty += qtySold;
      catEntry.salesRevenue += itemSalesRevenue;
      catEntry.bookValue += itemBookValue;
      catEntry.retailValue += itemRetailValue;

      return {
        id: item.id,
        name: item.name,
        category: cat,
        unit: item.unit || 'Pcs',
        totalPurchased: qtyPurchased,
        totalSold: qtySold,
        currentStock: stock, // stock at hand
        reorderThreshold: reorderLevel,
        unitCost: cost,
        unitPrice: price,
        bookValue: itemBookValue,
        retailValue: itemRetailValue,
        salesRevenue: itemSalesRevenue,
        cogs: itemCogs,
        grossProfit: itemGrossProfit,
        potentialMargin: itemRetailValue - itemBookValue,
        status,
        statusKey,
        statusColor,
      };
    })
    .filter((it) => {
      if (stockStatusFilter === 'out') return it.statusKey === 'out';
      if (stockStatusFilter === 'low') return it.statusKey === 'low' || it.statusKey === 'out';
      if (stockStatusFilter === 'adequate') return it.statusKey === 'adequate';
      return true;
    });

  const formattedTx = allBranchTransactions.slice(0, 100).map((tx) => {
    const costPerUnit = Number(tx.item?.unitCost || 0);
    const totalAmt = Number(tx.totalAmount || 0);
    const estProfit = (tx.type || '').toUpperCase() === 'SALE' ? totalAmt - tx.quantity * costPerUnit : 0;
    return {
      id: tx.id,
      itemId: tx.itemId,
      itemName: tx.item?.name || 'Inventory Item',
      category: tx.item?.category || 'General',
      unit: tx.item?.unit || 'Pcs',
      type: tx.type,
      quantity: tx.quantity,
      unitPrice: Number(tx.unitPrice || 0),
      totalAmount: totalAmt,
      estimatedProfit: estProfit,
      issuedTo: tx.issuedTo || ((tx.type || '').toUpperCase() === 'SALE' ? 'Student / Walk-in' : 'Supplier'),
      referenceNo: tx.referenceNo || 'LOG-INT',
      notes: tx.notes || ((tx.type || '').toUpperCase() === 'SALE' ? 'Item sold / issued' : 'Stock replenishment'),
      date: tx.createdAt,
    };
  });

  const salesLedger = formattedTx.filter((t) => (t.type || '').toUpperCase() === 'SALE');
  const purchaseLedger = formattedTx.filter((t) => (t.type || '').toUpperCase() === 'PURCHASE');

  // Distinct categories across branch for dropdown
  const allBranchCategories = await prisma.inventoryItem.findMany({
    where: { branchId },
    select: { category: true },
    distinct: ['category'],
    orderBy: { category: 'asc' },
  });

  return {
    categories: allBranchCategories.map((c) => c.category || 'General'),
    summary: {
      totalAssetBookValue,
      totalRetailValue,
      projectedStockProfit: totalRetailValue - totalAssetBookValue,
      totalItemsCataloged: totalStockUnitsOnHand,
      totalStockUnitsOnHand,
      totalUniqueSKUs: items.length,
      totalPurchasedUnits: totalPurchasedUnitsAllTime,
      totalPurchaseSpend: totalPeriodPurchaseSpend,
      totalSoldUnits: hasDateRange ? totalPeriodSoldUnits : totalSoldUnitsAllTime,
      totalSalesRevenue: hasDateRange ? totalPeriodSalesRevenue : totalSalesRevenueEffective,
      totalCogs,
      realizedGrossProfit: (hasDateRange ? totalPeriodSalesRevenue : totalSalesRevenueEffective) - totalCogs,
      lowStockCount,
      outOfStockCount,
    },
    categorySummary: Array.from(categoryMap.values()).sort((a, b) => b.bookValue - a.bookValue),
    items: inventoryItems,
    salesLedger,
    purchaseLedger,
    auditLedger: formattedTx,
  };
}

export async function getInventoryValuationReport(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  try {
    const data = await computeInventoryValuationData(branchId, req.query || {});
    return res.json({ success: true, ...data });
  } catch (error: any) {
    console.error('[REPORTS] Inventory valuation report error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate inventory valuation report.' });
  }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 6. STAFF ATTENDANCE, TIMECARD LOG & PUNCTUALITY AUDITS
 * GET /api/admin/reports/staff-attendance-audit
 * ─────────────────────────────────────────────────────────────────────────────
 */
async function computeStaffAuditData(branchId: number, query: any) {
  const rawMonthParam = String(query.month || '').toLowerCase();
  const month = rawMonthParam && rawMonthParam !== 'all' ? parsePositiveInt(query.month) : undefined;
  const year = parsePositiveInt(query.year) || new Date().getFullYear();

  const staffMembers = await prisma.teacher.findMany({
    where: { branchId },
    select: { id: true, name: true, email: true, phone: true, department: true },
    orderBy: { name: 'asc' },
  });

  let dateFilter: any = {};
  if (month && month >= 1 && month <= 12) {
    dateFilter = {
      gte: new Date(year, month - 1, 1, 0, 0, 0, 0),
      lte: new Date(year, month, 0, 23, 59, 59, 999),
    };
  }

  const attendanceRecords = await prisma.staffAttendance.findMany({
    where: {
      branchId,
      ...(Object.keys(dateFilter).length > 0 ? { attendanceDate: dateFilter } : {}),
    },
    orderBy: { attendanceDate: 'desc' },
  });

  const distinctDays = new Set(
    attendanceRecords.map((r) =>
      r.attendanceDate instanceof Date ? toIsoDateKey(r.attendanceDate) : String(r.attendanceDate).split('T')[0]
    )
  );
  const totalWorkingDays = distinctDays.size;

  const staffAttendanceMap = new Map<number, { present: number; late: number; onLeave: number; clockIns: string[] }>();
  staffMembers.forEach((s) => {
    staffAttendanceMap.set(s.id, { present: 0, late: 0, onLeave: 0, clockIns: [] });
  });

  for (const record of attendanceRecords) {
    const entry = staffAttendanceMap.get(record.teacherId);
    if (entry) {
      const st = (record.status || '').toUpperCase();
      if (st === 'PRESENT') entry.present++;
      else if (st === 'LATE') entry.late++;
      else if (st === 'ON_LEAVE' || st === 'HALF_DAY') entry.onLeave++;
      if (record.clockIn) entry.clockIns.push(record.clockIn);
    }
  }

  let overallPunctualitySum = 0;
  let overallPresenceSum = 0;
  let totalExcusedLeavesAll = 0;
  let staffWithLogs = 0;

  const staffAuditLogs = staffMembers.map((staff) => {
    const data = staffAttendanceMap.get(staff.id) || { present: 0, late: 0, onLeave: 0, clockIns: [] };
    const attended = data.present + data.late;
    const punctualityRate = attended > 0 ? Number(((data.present / attended) * 100).toFixed(1)) : 0;
    const presenceRate = totalWorkingDays > 0 ? Number(((attended / totalWorkingDays) * 100).toFixed(1)) : 0;

    if (attended > 0) {
      staffWithLogs++;
      overallPunctualitySum += punctualityRate;
      overallPresenceSum += presenceRate;
    }
    totalExcusedLeavesAll += data.onLeave;

    return {
      staffId: staff.id,
      name: staff.name,
      role: staff.department || 'Teacher',
      department: staff.department || 'Academic Department',
      daysPresent: attended,
      totalWorkingDays,
      punctualityRate,
      presenceRate,
      avgClockIn: data.clockIns[0] || '—',
      excusedLeaves: data.onLeave,
      status:
        attended === 0
          ? 'No Logs'
          : punctualityRate >= 95
          ? '100% On Time'
          : punctualityRate >= 85
          ? 'Punctual'
          : 'Late Notice',
    };
  });

  const avgPunctuality = staffWithLogs > 0 ? Number((overallPunctualitySum / staffWithLogs).toFixed(1)) : 0;
  const avgPresenceRate = staffWithLogs > 0 ? Number((overallPresenceSum / staffWithLogs).toFixed(1)) : 0;

  const recentClockIns = attendanceRecords.slice(0, 25).map((r) => {
    const staff = staffMembers.find((s) => s.id === r.teacherId);
    return {
      id: r.id,
      staffName: staff?.name || 'Staff Member',
      role: staff?.department || 'Staff',
      attendanceDate: r.attendanceDate,
      clockIn: r.clockIn || '—',
      clockOut: r.clockOut || '—',
      status: r.status,
      remark: r.remark || 'Gate Verification',
    };
  });

  const periodLabel = month
    ? `${new Date(year, month - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}`
    : `${year} Full Period`;

  return {
    period: periodLabel,
    summary: {
      totalStaff: staffMembers.length,
      avgPunctuality,
      avgPresenceRate,
      totalExcusedLeaves: totalExcusedLeavesAll,
      totalLogsRecorded: attendanceRecords.length,
    },
    staffLogs: staffAuditLogs,
    recentClockIns,
  };
}

export async function getStaffAttendanceAuditReport(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  try {
    const data = await computeStaffAuditData(branchId, req.query || {});
    return res.json({ success: true, ...data });
  } catch (error: any) {
    console.error('[REPORTS] Staff attendance audit error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate staff attendance audit.' });
  }
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * 7. REAL DATABASE CSV EXPORTER FOR ALL CENTRAL REPORTS
 * GET /api/admin/reports/export-csv
 * ─────────────────────────────────────────────────────────────────────────────
 */
export async function exportCentralReportCsv(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const reportType = String(req.query.type || 'student-records').toLowerCase();

  try {
    let csvContent = '';
    const stamp = toIsoDateKey(new Date());
    let filename = `ugbekun_${reportType}_${stamp}.csv`;

    if (reportType === 'student-records' || reportType === 'student-registrations') {
      const data = await computeStudentRecordsData(branchId, req.query || {});
      const rowsSource = reportType === 'student-registrations' ? data.registrations : data.records;
      filename =
        reportType === 'student-registrations'
          ? `Student_Registrations_${data.period}_${stamp}.csv`
          : `Student_Information_Records_${stamp}.csv`;
      csvContent = buildCsv(
        [
          'Reg No',
          'Full Name',
          'Gender',
          'Class',
          'Section',
          'Status',
          'Admission Date',
          'Date of Birth',
          'Parent / Guardian',
          'Parent Phone',
          'Email',
          'Address',
          'Blood Group',
          'Transport',
          'Hostel',
        ],
        rowsSource.map((r) => [
          r.registerNo,
          r.fullName,
          r.gender,
          r.className,
          r.sectionName,
          r.status.toUpperCase(),
          r.admissionDate ? toIsoDateKey(new Date(r.admissionDate)) : '',
          r.birthday ? toIsoDateKey(new Date(r.birthday)) : '',
          r.parentName,
          r.parentPhone,
          r.parentEmail,
          r.address,
          r.bloodGroup,
          r.transportAssigned ? 'Yes' : 'No',
          r.hostelAssigned ? 'Yes' : 'No',
        ])
      );
    } else if (reportType === 'attendance') {
      const data = await computeAttendanceAnalyticsData(branchId, req.query || {});
      filename = `Attendance_Analytics_${stamp}.csv`;
      csvContent = buildCsv(
        ['Student Name', 'Admission No', 'Class', 'Section', 'Present Days', 'Absent Days', 'Late Days', 'Rate (%)', 'Punctuality Flag', 'Remarks'],
        data.students.map((s) => [
          s.studentName,
          s.admissionNo,
          s.className,
          s.sectionName,
          s.presentDays,
          s.absentDays,
          s.lateDays,
          `${s.attendanceRate}%`,
          s.punctualityFlag,
          s.remarks,
        ])
      );
    } else if (reportType === 'finance' || reportType === 'financial') {
      const data = await computeFinancialAgingData(branchId, req.query || {});
      filename = `Fee_Debtor_Aging_${stamp}.csv`;
      csvContent = buildCsv(
        ['Invoice No', 'Student Name', 'Admission No', 'Class', 'Total Fee', 'Paid Amount', 'Balance Due', 'Days Overdue', 'Aging Bucket', 'Risk Level', 'Parent Name', 'Parent Phone'],
        data.debtors.map((d) => [
          d.invoiceNo,
          d.studentName,
          d.admissionNo,
          d.className,
          d.totalFee,
          d.paidAmount,
          d.balance,
          d.daysOverdue,
          d.agingBucket,
          d.riskLevel,
          d.parentName,
          d.parentPhone,
        ])
      );
    } else if (reportType === 'admissions') {
      const data = await computeAdmissionsFunnelData(branchId, req.query || {});
      filename = `Admissions_Funnel_${stamp}.csv`;
      csvContent = buildCsv(
        ['Reference No', 'Applicant Name', 'Gender', 'Target Class', 'Status', 'Payment Status', 'Fee Paid', 'Apply Date', 'Phone'],
        data.recentApplications.map((a) => [
          a.referenceNo,
          a.applicantName,
          a.gender,
          a.targetClass,
          a.statusLabel,
          a.paymentStatus,
          a.paymentAmount,
          a.applyDate ? toIsoDateKey(new Date(a.applyDate)) : '',
          a.phone,
        ])
      );
    } else if (reportType === 'inventory') {
      const data = await computeInventoryValuationData(branchId, req.query || {});
      filename = `Inventory_Valuation_${stamp}.csv`;
      csvContent = buildCsv(
        [
          'Item Name',
          'Category',
          'Unit',
          'Qty Purchased',
          'Qty Sold',
          'Stock at Hand',
          'Reorder Threshold',
          'Unit Cost',
          'Unit Selling Price',
          'Stock Cost Value',
          'Stock Retail Value',
          'Sales Revenue',
          'Gross Profit',
          'Status',
        ],
        data.items.map((it) => [
          it.name,
          it.category,
          it.unit,
          it.totalPurchased,
          it.totalSold,
          it.currentStock,
          it.reorderThreshold,
          it.unitCost,
          it.unitPrice,
          it.bookValue,
          it.retailValue,
          it.salesRevenue,
          it.grossProfit,
          it.status,
        ])
      );
    } else if (reportType === 'inventory-sales') {
      const data = await computeInventoryValuationData(branchId, req.query || {});
      filename = `Inventory_Items_Sold_${stamp}.csv`;
      csvContent = buildCsv(
        ['Date', 'Reference No', 'Item Name', 'Category', 'Quantity Sold', 'Unit Price', 'Total Sales Amount', 'Est. Profit', 'Issued To', 'Notes'],
        data.salesLedger.map((tx) => [
          toIsoDateKey(new Date(tx.date)),
          tx.referenceNo,
          tx.itemName,
          tx.category,
          tx.quantity,
          tx.unitPrice,
          tx.totalAmount,
          tx.estimatedProfit,
          tx.issuedTo,
          tx.notes,
        ])
      );
    } else if (reportType === 'staff') {
      const data = await computeStaffAuditData(branchId, req.query || {});
      filename = `Staff_Attendance_Audit_${stamp}.csv`;
      csvContent = buildCsv(
        ['Staff Name', 'Role', 'Department', 'Days Present', 'Total Working Days', 'Punctuality Rate (%)', 'Avg Clock-In', 'Excused Leaves', 'Status'],
        data.staffLogs.map((st) => [
          st.name,
          st.role,
          st.department,
          st.daysPresent,
          st.totalWorkingDays,
          `${st.punctualityRate}%`,
          st.avgClockIn,
          st.excusedLeaves,
          st.status,
        ])
      );
    } else {
      csvContent = buildCsv(['Notice'], [['Unsupported report export type requested.']]);
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(csvContent);
  } catch (error: any) {
    console.error('[REPORTS] CSV export error:', error);
    return res.status(500).json({ success: false, message: 'Failed to export CSV report.' });
  }
}
