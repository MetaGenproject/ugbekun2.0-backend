function normalizeSessionKey(value?: string | null): string {
  return String(value || '')
    .toLowerCase()
    .replace(/session/gi, '')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, '')
    .trim();
}

export interface ResolvedBranchSession {
  id: number;
  name: string;
}

/**
 * Resolves the authoritative active academic session for a school branch.
 * Priority:
 *  1. Branch-configured SystemSetting.academicSession matched against SchoolYear
 *  2. Platform GlobalSettings.sessionId matched against SchoolYear
 *  3. SchoolYear matching "2026-2027" or the earliest sensible fallback (never MAX(enroll.sessionId) or hardcoded 6)
 */
export async function resolveBranchActiveSession(
  prisma: any,
  branchId?: number | null
): Promise<ResolvedBranchSession> {
  const [schoolYears, globalSetting, branchSetting] = await Promise.all([
    prisma.schoolYear.findMany({
      orderBy: { id: 'desc' },
      select: { id: true, schoolYear: true },
    }),
    prisma.globalSettings.findFirst({
      select: { sessionId: true },
    }),
    branchId
      ? prisma.systemSetting.findFirst({
          where: { branchId: Number(branchId) },
          select: { academicSession: true },
        })
      : Promise.resolve(null),
  ]);

  if (branchSetting?.academicSession) {
    const branchKey = normalizeSessionKey(branchSetting.academicSession);
    const matched = schoolYears.find(
      (sy: any) => normalizeSessionKey(sy.schoolYear) === branchKey
    );
    if (matched) {
      return { id: matched.id, name: matched.schoolYear };
    }
  }

  if (globalSetting?.sessionId) {
    const globalMatch = schoolYears.find((sy: any) => sy.id === globalSetting.sessionId);
    if (globalMatch) {
      return { id: globalMatch.id, name: globalMatch.schoolYear };
    }
  }

  const fallback2026 = schoolYears.find((sy: any) =>
    normalizeSessionKey(sy.schoolYear).includes('2026-2027')
  );
  if (fallback2026) {
    return { id: fallback2026.id, name: fallback2026.schoolYear };
  }

  const lastSy = schoolYears[schoolYears.length - 1];
  return {
    id: lastSy?.id || 5,
    name: lastSy?.schoolYear || '2026-2027',
  };
}

export async function resolveBranchActiveSessionId(
  prisma: any,
  branchId?: number | null
): Promise<number> {
  const resolved = await resolveBranchActiveSession(prisma, branchId);
  return resolved.id;
}

