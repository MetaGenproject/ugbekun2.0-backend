import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';
import { staffMatchesBranch } from '../lib/branchStats';
import { getAccessToken } from '../lib/authCookie';

const JWT_SECRET = process.env.JWT_SECRET || 'ugbekun_dev_secret_change_in_prod';

const branchActiveCache = new Map<number, { active: boolean; cachedAt: number }>();
const BRANCH_ACTIVE_TTL = 15 * 1000;

export function invalidateBranchActiveCache(branchId?: number): void {
  if (branchId) {
    branchActiveCache.delete(Number(branchId));
  } else {
    branchActiveCache.clear();
  }
}

export async function isBranchActive(branchId?: number | null): Promise<boolean> {
  if (!branchId) return true;
  const id = Number(branchId);
  if (!Number.isInteger(id) || id <= 0) return true;

  const now = Date.now();
  const cached = branchActiveCache.get(id);
  if (cached && now - cached.cachedAt < BRANCH_ACTIVE_TTL) {
    return cached.active;
  }

  const branch = await prisma.branch.findUnique({
    where: { id },
    select: { active: true },
  });
  const active = branch ? Boolean(branch.active) : true;
  branchActiveCache.set(id, { active, cachedAt: now });
  return active;
}

const DEACTIVATED_SCHOOL_MESSAGE =
  'This school portal has been deactivated. Please contact your school administration or Ugbekun support regarding your subscription.';

export function getBearerToken(req: Request): string | null {
  return getAccessToken(req);
}

export async function resolveBranchForAdmin(decoded: any): Promise<number | null> {
  const tokenBranchId = decoded.branchId ? Number(decoded.branchId) : (decoded.legacyUserId ? Number(decoded.legacyUserId) : null);
  if (tokenBranchId) {
    const branch = await prisma.branch.findUnique({
      where: { id: tokenBranchId },
      select: { id: true },
    });
    if (branch) {
      return branch.id;
    }
  }

  // Check database User profile relations
  const userId = decoded.sub || decoded.id;
  if (userId) {
    const userRecord = await prisma.user.findFirst({
      where: {
        OR: [
          { id: Number(userId) },
          { legacyUserId: Number(userId) },
        ],
      },
      select: {
        legacyUserId: true,
        username: true,
        role: true,
        teacher: { select: { branchId: true } },
        student: { select: { branchId: true } },
        parent: { select: { branchId: true } },
      },
    });

    if (userRecord?.legacyUserId) {
      const branch = await prisma.branch.findUnique({
        where: { id: userRecord.legacyUserId },
        select: { id: true },
      });
      if (branch) {
        return branch.id;
      }
    }

    const dbBranchId = userRecord?.teacher?.branchId || userRecord?.student?.branchId || userRecord?.parent?.branchId;
    if (dbBranchId) {
      return dbBranchId;
    }
  }

  if (decoded.username) {
    const branches = await prisma.branch.findMany({
      select: { id: true, name: true, code: true },
    });

    const matched = branches.find((branch: any) => staffMatchesBranch(decoded.username, branch));
    if (matched) {
      return matched.id;
    }
  }

  // Fallback to primary active branch
  const primaryBranch = await prisma.branch.findFirst({
    where: { active: true },
    orderBy: { id: 'asc' },
    select: { id: true },
  });

  return primaryBranch ? primaryBranch.id : 1;
}

/**
 * Validates any valid JWT and attaches user context to req.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'No token provided.' });
    return;
  }

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (decoded.role !== 1 && decoded.branchId) {
      const branchIsActive = await isBranchActive(Number(decoded.branchId));
      if (!branchIsActive) {
        res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
        return;
      }
    }
    req.user = decoded;
    req.userId = decoded.sub || decoded.id;
    req.userRole = decoded.role;
    next();
  } catch {
    res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
  }
}

/**
 * Verifies Role 2 (Branch Admin) and attaches resolved branchId to req.
 */
export async function requireBranchAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'No token provided.' });
    return;
  }

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (!decoded) {
      res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
      return;
    }

    if (decoded.role === 2 || decoded.role === 1 || decoded.role === 9) {
      let branchId = await resolveBranchForAdmin(decoded);

      if (decoded.role === 1) {
        const headerBranchRaw = req.headers['x-branch-id'];
        const headerBranchId = Number(Array.isArray(headerBranchRaw) ? headerBranchRaw[0] : headerBranchRaw);
        if (Number.isFinite(headerBranchId) && headerBranchId > 0) {
          const branch = await prisma.branch.findUnique({
            where: { id: headerBranchId },
            select: { id: true },
          });
          if (branch) branchId = branch.id;
        }
      }

      if (!branchId) {
        res.status(403).json({
          success: false,
          message: 'Branch admin account is not linked to an active school branch.',
        });
        return;
      }

      if (decoded.role !== 1 && !(await isBranchActive(branchId))) {
        res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
        return;
      }

      req.user = decoded;
      req.userId = decoded.sub || decoded.id;
      req.adminId = decoded.sub || decoded.id;
      req.userRole = decoded.role;
      req.branchId = branchId;
      req.isAdmin = true;
      next();
      return;
    }

    // Role 4 (Accountant/Bursar) or staff with delegated FinancePermission:
    // Allow access to /finances, /accounting, and read-only /classes, /sessions, /students lookups needed by billing
    const reqUrlForFinance = req.originalUrl || req.url || '';
    const isFinanceOrLookupRoute =
      reqUrlForFinance.includes('/finances') ||
      reqUrlForFinance.includes('/accounting') ||
      (req.method === 'GET' &&
        (reqUrlForFinance.includes('/classes') ||
          reqUrlForFinance.includes('/sessions') ||
          reqUrlForFinance.includes('/students') ||
          reqUrlForFinance.includes('/settings')));

    if ((decoded.role === 4 || decoded.role === 3 || decoded.role === 8 || decoded.role === 12 || decoded.role === 13) && isFinanceOrLookupRoute) {
      const userIdNum = Number(decoded.sub || decoded.id);
      let branchId = await resolveBranchForAdmin(decoded);
      if (branchId && !(await isBranchActive(branchId))) {
        res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
        return;
      }

      if (branchId) {
        const { resolveUserFinancePermissions } = await import('./financeAuth');
        const perms = await resolveUserFinancePermissions(branchId, userIdNum, Number(decoded.role));
        if (perms.hasAnyFinanceAccess) {
          req.user = decoded;
          req.userId = userIdNum;
          req.adminId = userIdNum;
          req.userRole = decoded.role;
          req.branchId = branchId;
          (req as any).financePermissions = perms;
          next();
          return;
        }
      }
    }

    // Role 3 (Teacher): Allow report card and commentary management for assigned classrooms
    const reqUrl = req.originalUrl || req.url || '';
    const isReportCardRoute =
      reqUrl.includes('/report-cards') ||
      reqUrl.includes('/commentary') ||
      (req.path && (req.path.startsWith('/report-cards') || req.path.startsWith('/commentary')));

    if (decoded.role === 3 && isReportCardRoute) {
      const teacherRecord = await prisma.teacher.findFirst({
        where: {
          OR: [
            { userId: decoded.sub || decoded.id },
            { id: decoded.sub || decoded.id },
          ],
        },
        select: { id: true, branchId: true },
      });

      let branchId = teacherRecord?.branchId || (decoded.branchId ? Number(decoded.branchId) : null);
      if (!branchId) {
        branchId = await resolveBranchForAdmin(decoded);
      }

      if (branchId && !(await isBranchActive(branchId))) {
        res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
        return;
      }

      req.user = decoded;
      req.userId = decoded.sub || decoded.id;
      req.teacherId = teacherRecord ? teacherRecord.id : req.userId;
      req.userRole = decoded.role;
      req.branchId = branchId;
      next();
      return;
    }

    res.status(403).json({ success: false, message: 'Forbidden. Branch admin privileges required.' });
    return;
  } catch {
    res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
  }
}

/**
 * Legacy compatibility helper that returns decoded object with branchId or null
 */
export async function assertBranchAdmin(req: Request, res: Response): Promise<any | null> {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'No token provided.' });
    return null;
  }

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (!decoded || (decoded.role !== 2 && decoded.role !== 1 && decoded.role !== 9)) {
      res.status(403).json({ success: false, message: 'Forbidden.' });
      return null;
    }

    const branchId = await resolveBranchForAdmin(decoded);
    if (!branchId) {
      res.status(403).json({
        success: false,
        message: 'Branch admin account is not linked to a school branch.',
      });
      return null;
    }

    return { ...decoded, branchId };
  } catch {
    res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
    return null;
  }
}

/**
 * Verifies Role 1 (Superadmin)
 */
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction): void {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'No token provided.' });
    return;
  }

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (!decoded || decoded.role !== 1) {
      res.status(403).json({ success: false, message: 'Forbidden. Superadmin privileges required.' });
      return;
    }

    req.user = decoded;
    req.userId = decoded.sub || decoded.id;
    req.userRole = decoded.role;
    next();
  } catch {
    res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
  }
}

/**
 * Verifies Role 3 (Teacher) or Admin acting as Teacher
 */
export async function requireTeacher(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'No token provided.' });
    return;
  }

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    req.userId = decoded.sub || decoded.id;
    req.userRole = decoded.role;

    if (decoded.role === 3) {
      const userIdNum = Number(req.userId);
      let teacherRecord = await prisma.teacher.findFirst({
        where: { userId: userIdNum },
        select: { id: true, branchId: true },
      });

      if (!teacherRecord && decoded.legacyUserId) {
        teacherRecord = await prisma.teacher.findFirst({
          where: {
            id: Number(decoded.legacyUserId),
            OR: [{ userId: null }, { userId: userIdNum }],
          },
          select: { id: true, branchId: true },
        });
      }

      if (!teacherRecord) {
        teacherRecord = await prisma.teacher.findFirst({
          where: { id: userIdNum, userId: null },
          select: { id: true, branchId: true },
        });
      }

      req.teacherId = teacherRecord ? teacherRecord.id : req.userId;
      req.branchId = teacherRecord?.branchId || (decoded.branchId ? Number(decoded.branchId) : (decoded.legacyUserId ? Number(decoded.legacyUserId) : null));
      if (req.branchId && !(await isBranchActive(req.branchId))) {
        res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
        return;
      }
      next();
      return;
    }

    // Admin acting as teacher support via x-admin-teacher-id or direct admin access
    if (decoded.role === 2 || decoded.role === 1 || decoded.role === 9) {
      const headerTeacherId = req.headers['x-admin-teacher-id'];
      if (headerTeacherId) {
        req.teacherId = Number(headerTeacherId);
      }
      let branchId = await resolveBranchForAdmin(decoded);
      if (decoded.role === 1) {
        const headerBranchRaw = req.headers['x-branch-id'];
        const headerBranchId = Number(Array.isArray(headerBranchRaw) ? headerBranchRaw[0] : headerBranchRaw);
        if (Number.isFinite(headerBranchId) && headerBranchId > 0) {
          const branch = await prisma.branch.findUnique({
            where: { id: headerBranchId },
            select: { id: true },
          });
          if (branch) branchId = branch.id;
        }
      }
      req.branchId = branchId;
      req.isAdmin = true;
      next();
      return;
    }

    res.status(403).json({ success: false, message: 'Forbidden. Teacher privileges required.' });
  } catch {
    res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
  }
}

interface CachedStudentContext {
  studentId: number;
  branchId: number | null;
  classId: number | null;
  sectionId: number | null;
  sessionId: number;
  cachedAt: number;
}
const studentContextCache = new Map<number, CachedStudentContext>();
const STUDENT_CONTEXT_TTL = 3 * 60 * 1000; // 3 minutes TTL

export function invalidateStudentContextCache(userId?: number): void {
  if (userId) {
    studentContextCache.delete(Number(userId));
  } else {
    studentContextCache.clear();
  }
}

/**
 * Verifies Role 7 (Student)
 */
export async function requireStudent(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'No token provided.' });
    return;
  }

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (!decoded || decoded.role !== 7) {
      res.status(403).json({ success: false, message: 'Forbidden. Student privileges required.' });
      return;
    }

    req.user = decoded;
    req.userId = decoded.sub || decoded.id;
    req.userRole = decoded.role;

    const userIdNum = Number(req.userId);
    const now = Date.now();
    const cached = studentContextCache.get(userIdNum);

    if (cached && (now - cached.cachedAt) < STUDENT_CONTEXT_TTL) {
      if (cached.branchId && !(await isBranchActive(cached.branchId))) {
        res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
        return;
      }
      req.studentId = cached.studentId;
      req.branchId = cached.branchId;
      req.classId = cached.classId;
      req.sectionId = cached.sectionId;
      req.sessionId = cached.sessionId;
      return next();
    }

    // 1. Primary lookup: deterministic unique index on student.userId
    let studentRecord = await prisma.student.findUnique({
      where: { userId: userIdNum },
      select: {
        id: true,
        branchId: true,
        enrolls: {
          take: 1,
          orderBy: { id: 'desc' },
          select: {
            classId: true,
            sectionId: true,
            sessionId: true,
          },
        },
      },
    });

    // 2. Legacy unlinked fallback: if no profile matches userId, check legacyUserId only if not owned by another user
    if (!studentRecord && decoded.legacyUserId) {
      studentRecord = await prisma.student.findFirst({
        where: {
          id: Number(decoded.legacyUserId),
          OR: [{ userId: null }, { userId: userIdNum }],
        },
        select: {
          id: true,
          branchId: true,
          enrolls: {
            take: 1,
            orderBy: { id: 'desc' },
            select: {
              classId: true,
              sectionId: true,
              sessionId: true,
            },
          },
        },
      });
    }

    // 3. Fallback for unlinked legacy rows matching userIdNum directly
    if (!studentRecord) {
      studentRecord = await prisma.student.findFirst({
        where: {
          id: userIdNum,
          userId: null,
        },
        select: {
          id: true,
          branchId: true,
          enrolls: {
            take: 1,
            orderBy: { id: 'desc' },
            select: {
              classId: true,
              sectionId: true,
              sessionId: true,
            },
          },
        },
      });
    }

    const globalSetting = await prisma.globalSettings.findFirst({ orderBy: { id: 'desc' }, select: { sessionId: true } });

    const latestEnroll = studentRecord?.enrolls?.[0];
    const activeSessionId = latestEnroll?.sessionId || globalSetting?.sessionId || 5;

    const studentId = studentRecord ? studentRecord.id : req.userId;
    const branchId = studentRecord?.branchId || (decoded.branchId ? Number(decoded.branchId) : (decoded.legacyUserId ? Number(decoded.legacyUserId) : null));
    if (branchId && !(await isBranchActive(branchId))) {
      res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
      return;
    }
    const classId = latestEnroll?.classId || null;
    const sectionId = latestEnroll?.sectionId || null;
    const sessionId = activeSessionId;

    studentContextCache.set(userIdNum, {
      studentId,
      branchId,
      classId,
      sectionId,
      sessionId,
      cachedAt: now,
    });

    req.studentId = studentId;
    req.branchId = branchId;
    req.classId = classId;
    req.sectionId = sectionId;
    req.sessionId = sessionId;
    next();
  } catch {
    res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
  }
}

/**
 * Verifies Role 6 (Parent)
 */
export async function requireParent(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'No token provided.' });
    return;
  }

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (!decoded || decoded.role !== 6) {
      res.status(403).json({ success: false, message: 'Forbidden. Parent privileges required.' });
      return;
    }

    req.user = decoded;
    req.userId = decoded.sub || decoded.id;
    req.userRole = decoded.role;

    const userIdNum = Number(req.userId);
    let parentRecord = await prisma.parent.findUnique({
      where: { userId: userIdNum },
      select: { id: true, branchId: true },
    });

    if (!parentRecord && decoded.legacyUserId) {
      parentRecord = await prisma.parent.findFirst({
        where: {
          id: Number(decoded.legacyUserId),
          OR: [{ userId: null }, { userId: userIdNum }],
        },
        select: { id: true, branchId: true },
      });
    }

    if (!parentRecord) {
      parentRecord = await prisma.parent.findFirst({
        where: { id: userIdNum, userId: null },
        select: { id: true, branchId: true },
      });
    }

    req.parentId = parentRecord ? parentRecord.id : req.userId;
    req.branchId = parentRecord?.branchId || (decoded.branchId ? Number(decoded.branchId) : (decoded.legacyUserId ? Number(decoded.legacyUserId) : null));
    if (req.branchId && !(await isBranchActive(req.branchId))) {
      res.status(403).json({ success: false, code: 'SCHOOL_DEACTIVATED', message: DEACTIVATED_SCHOOL_MESSAGE });
      return;
    }
    next();
  } catch {
    res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
  }
}
