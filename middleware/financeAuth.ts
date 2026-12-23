import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../lib/prisma';
import { getBearerToken, isBranchActive, resolveBranchForAdmin } from './auth';

const JWT_SECRET = process.env.JWT_SECRET || 'ugbekun_dev_secret_change_in_prod';

export type FinancePermissionKey =
  | 'canViewReports'
  | 'canCollectFees'
  | 'canManageFees'
  | 'canRecordIncomeExpense'
  | 'canApproveTransactions'
  | 'canPostJournals'
  | 'canReconcile'
  | 'canClosePeriods'
  | 'canManagePermissions';

export interface ResolvedFinancePermissions {
  canViewReports: boolean;
  canCollectFees: boolean;
  canManageFees: boolean;
  canRecordIncomeExpense: boolean;
  canApproveTransactions: boolean;
  canPostJournals: boolean;
  canReconcile: boolean;
  canClosePeriods: boolean;
  canManagePermissions: boolean;
  isSchoolOwnerOrDirector: boolean;
  isBursarOrAccountant: boolean;
  hasAnyFinanceAccess: boolean;
}

const ALL_FALSE: ResolvedFinancePermissions = {
  canViewReports: false,
  canCollectFees: false,
  canManageFees: false,
  canRecordIncomeExpense: false,
  canApproveTransactions: false,
  canPostJournals: false,
  canReconcile: false,
  canClosePeriods: false,
  canManagePermissions: false,
  isSchoolOwnerOrDirector: false,
  isBursarOrAccountant: false,
  hasAnyFinanceAccess: false,
};

/**
 * Resolves effective role-based + delegated financial permissions for a user within a branch:
 * - Role 1 (Superadmin) / Role 2 (Primary School Admin) / Role 9 (Proprietor / Director):
 *   Full management access + permission delegation rights (can be explicitly narrowed per user record if needed,
 *   while Role 1 & Role 9 always retain report view & permission management).
 * - Role 4 (Bursar / Accountant):
 *   Full operational financial access by default (fee collection, fee setup, income/expense entry,
 *   account management, reconciliation, reports & exports).
 * - Role 3 (Teacher) & Other Staff (8, 12, 13):
 *   NO automatic access to school-wide financial records; access ONLY if explicitly granted in FinancePermission
 *   and not revoked.
 */
export async function resolveUserFinancePermissions(
  branchId: number,
  userId: number,
  role: number
): Promise<ResolvedFinancePermissions> {
  const custom = await prisma.financePermission
    .findUnique({
      where: { branchId_userId: { branchId, userId } },
    })
    .catch(() => null);

  const hasActiveCustomGrant = Boolean(custom && !custom.revokedAt);

  // Role 1 (Superadmin), Role 9 (Proprietor / Director), Role 2 (School Admin)
  if (role === 1 || role === 9 || role === 2) {
    if (hasActiveCustomGrant && custom && role === 2) {
      // Allow school owner/director to customize a secondary admin's posting rights
      const res: ResolvedFinancePermissions = {
        canViewReports: true,
        canCollectFees: custom.canCollectFees,
        canManageFees: custom.canManageFees,
        canRecordIncomeExpense: custom.canRecordIncomeExpense,
        canApproveTransactions: custom.canApproveTransactions,
        canPostJournals: custom.canPostJournals,
        canReconcile: custom.canReconcile,
        canClosePeriods: custom.canClosePeriods,
        canManagePermissions: custom.canManagePermissions,
        isSchoolOwnerOrDirector: role === 2,
        isBursarOrAccountant: false,
        hasAnyFinanceAccess: true,
      };
      return res;
    }

    return {
      canViewReports: true,
      canCollectFees: true,
      canManageFees: true,
      canRecordIncomeExpense: true,
      canApproveTransactions: true,
      canPostJournals: true,
      canReconcile: true,
      canClosePeriods: true,
      canManagePermissions: true,
      isSchoolOwnerOrDirector: true,
      isBursarOrAccountant: false,
      hasAnyFinanceAccess: true,
    };
  }

  // Role 4 (Bursar / Accountant) — Full operational financial access by default
  if (role === 4) {
    if (custom && custom.revokedAt) {
      return { ...ALL_FALSE, isBursarOrAccountant: true };
    }
    if (hasActiveCustomGrant && custom) {
      const any =
        custom.canViewReports ||
        custom.canCollectFees ||
        custom.canManageFees ||
        custom.canRecordIncomeExpense ||
        custom.canApproveTransactions ||
        custom.canPostJournals ||
        custom.canReconcile ||
        custom.canClosePeriods;
      return {
        canViewReports: custom.canViewReports,
        canCollectFees: custom.canCollectFees,
        canManageFees: custom.canManageFees,
        canRecordIncomeExpense: custom.canRecordIncomeExpense,
        canApproveTransactions: custom.canApproveTransactions,
        canPostJournals: custom.canPostJournals,
        canReconcile: custom.canReconcile,
        canClosePeriods: custom.canClosePeriods,
        canManagePermissions: custom.canManagePermissions,
        isSchoolOwnerOrDirector: false,
        isBursarOrAccountant: true,
        hasAnyFinanceAccess: any,
      };
    }
    return {
      canViewReports: true,
      canCollectFees: true,
      canManageFees: true,
      canRecordIncomeExpense: true,
      canApproveTransactions: true,
      canPostJournals: true,
      canReconcile: true,
      canClosePeriods: false,
      canManagePermissions: false,
      isSchoolOwnerOrDirector: false,
      isBursarOrAccountant: true,
      hasAnyFinanceAccess: true,
    };
  }

  // Teachers (3) & other staff (8, 12, 13): Strictly opt-in via explicit active FinancePermission
  if (hasActiveCustomGrant && custom) {
    const any =
      custom.canViewReports ||
      custom.canCollectFees ||
      custom.canManageFees ||
      custom.canRecordIncomeExpense ||
      custom.canApproveTransactions ||
      custom.canPostJournals ||
      custom.canReconcile ||
      custom.canClosePeriods ||
      custom.canManagePermissions;
    return {
      canViewReports: custom.canViewReports,
      canCollectFees: custom.canCollectFees,
      canManageFees: custom.canManageFees,
      canRecordIncomeExpense: custom.canRecordIncomeExpense,
      canApproveTransactions: custom.canApproveTransactions,
      canPostJournals: custom.canPostJournals,
      canReconcile: custom.canReconcile,
      canClosePeriods: custom.canClosePeriods,
      canManagePermissions: custom.canManagePermissions,
      isSchoolOwnerOrDirector: false,
      isBursarOrAccountant: false,
      hasAnyFinanceAccess: any,
    };
  }

  return ALL_FALSE;
}

/**
 * Middleware for all finance & accounting endpoints.
 * Supports Roles 1, 2, 4 (Accountant/Bursar), 9 (Proprietor/Director),
 * plus any staff user explicitly granted the required permission in FinancePermission.
 */
export function requireFinanceAccess(requiredPermission?: FinancePermissionKey) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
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

      const role = Number(decoded.role);
      const userId = Number(decoded.sub || decoded.id);

      // Students (7) and Parents (6) cannot access school-wide finance routes
      if (role === 6 || role === 7) {
        res.status(403).json({ success: false, message: 'Forbidden. School financial access required.' });
        return;
      }

      let branchId = await resolveBranchForAdmin(decoded);
      if (role === 1) {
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
        res.status(403).json({ success: false, message: 'Account is not linked to an active school branch.' });
        return;
      }

      if (role !== 1 && !(await isBranchActive(branchId))) {
        res.status(403).json({
          success: false,
          code: 'SCHOOL_DEACTIVATED',
          message: 'This school portal has been deactivated. Please contact your school administration.',
        });
        return;
      }

      const perms = await resolveUserFinancePermissions(branchId, userId, role);
      if (!perms.hasAnyFinanceAccess) {
        res.status(403).json({
          success: false,
          message: 'Forbidden. You do not have financial access permissions for this school.',
        });
        return;
      }

      if (requiredPermission && !perms[requiredPermission]) {
        res.status(403).json({
          success: false,
          message: `Forbidden. Missing required financial permission (${requiredPermission}).`,
        });
        return;
      }

      req.user = decoded;
      req.userId = userId;
      req.adminId = userId;
      req.userRole = role;
      req.branchId = branchId;
      (req as any).financePermissions = perms;
      next();
    } catch {
      res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
    }
  };
}

