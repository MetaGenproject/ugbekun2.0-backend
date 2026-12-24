import { PrismaClient } from '@prisma/client';
import { fromMinor, parseTermId, toMinor } from './ledgerService';

export const STAFF_ROLES = [4, 8, 9, 12, 13];

export function extractCodePrefix(code?: string | null): string {
  if (!code) return '';
  const match = String(code).match(/^([A-Za-z]+)/);
  return match ? match[1] : '';
}

export function staffMatchesBranch(username: string | null | undefined, branch: { code?: string | null; name?: string | null }): boolean {
  const normalized = String(username || '').trim();
  if (!normalized) return false;

  const lowerUsername = normalized.toLowerCase();
  const prefix = extractCodePrefix(branch.code);
  if (prefix && lowerUsername.startsWith(`${prefix.toLowerCase()}/`)) {
    return true;
  }

  const branchName = String(branch.name || '').trim();
  if (!branchName) return false;

  const lowerBranchName = branchName.toLowerCase();
  if (lowerUsername === lowerBranchName) return true;

  const branchSlug = lowerBranchName.split(/\s+/)[0];
  if (branchSlug && (lowerUsername === branchSlug || lowerBranchName.includes(lowerUsername))) {
    return true;
  }

  // Robust normalized matching (e.g. "fortunescholars" <-> "FORTUNE SCHOLARS SCHOOL", "fortunesprings" <-> "Fortune Springs Montessori School")
  const cleanUser = lowerUsername.replace(/[^a-z0-9]/g, '');
  const cleanBranch = lowerBranchName.replace(/[^a-z0-9]/g, '');
  if (cleanUser.length >= 4 && cleanBranch.length >= 4) {
    if (cleanBranch.includes(cleanUser) || cleanUser.includes(cleanBranch)) {
      return true;
    }
  }

  return false;
}

export async function countStaffForBranch(
  prisma: any,
  branch: { code?: string | null; name?: string | null },
  staffUsers?: Array<{ username: string }>
): Promise<number> {
  const users =
    staffUsers ||
    (await prisma.user.findMany({
      where: { role: { in: STAFF_ROLES }, active: true },
      select: { username: true },
    }));

  return users.filter((user: { username: string }) => staffMatchesBranch(user.username, branch)).length;
}

export async function getBranchStats(
  prisma: any,
  branchId: number,
  options: { activeOnly?: boolean; staffUsers?: Array<{ username: string }> } = {}
) {
  const branch = await prisma.branch.findUnique({
    where: { id: branchId },
    select: { id: true, name: true, code: true, active: true, systemSetting: true },
  });

  if (!branch) return null;

  const activeOnly = options.activeOnly !== false;
  const entityWhere = activeOnly ? { branchId, active: true } : { branchId };

  const [
    students,
    parents,
    teachers,
    staff,
    classesCount,
    subjectsCount,
    admissionsCount,
    invoiceAgg,
    termInvoiceAgg,
    paymentAgg,
    termPaymentAgg,
  ] = await Promise.all([
    prisma.student
      .count({
        where: activeOnly
          ? {
              branchId,
              active: true,
              enrolls: {
                none: {
                  branchId,
                  isAlumni: 1,
                },
              },
            }
          : { branchId },
      })
      .catch(() => 0),
    prisma.parent.count({ where: entityWhere }).catch(() => 0),
    prisma.teacher.count({ where: entityWhere }).catch(() => 0),
    countStaffForBranch(prisma, branch, options.staffUsers).catch(() => 0),
    prisma.class.count({ where: { branchId } }).catch(() => 0),
    prisma.subject.count({ where: { branchId } }).catch(() => 0),
    prisma.onlineAdmission ? prisma.onlineAdmission.count({ where: { branchId } }).catch(() => 0) : Promise.resolve(0),
    prisma.invoice
      ? prisma.invoice
          .aggregate({
            where: { branchId, status: { not: 'voided' } },
            _sum: {
              totalAmount: true,
              paidAmount: true,
              balanceAmount: true,
              discountAmount: true,
              waivedAmount: true,
              refundedAmount: true,
            },
          })
          .catch(() => null)
      : Promise.resolve(null),
    (() => {
      const currentTermId = parseTermId(branch.systemSetting?.currentTerm);
      if (!prisma.invoice || !currentTermId) return Promise.resolve(null);
      return prisma.invoice
        .aggregate({
          where: { branchId, status: { not: 'voided' }, termId: currentTermId },
          _sum: {
            totalAmount: true,
            paidAmount: true,
            balanceAmount: true,
            discountAmount: true,
            waivedAmount: true,
            refundedAmount: true,
          },
        })
        .catch(() => null);
    })(),
    prisma.payment
      ? prisma.payment
          .aggregate({
            where: { branchId, status: { in: ['SUCCESSFUL', 'REFUNDED'] } },
            _sum: { amount: true },
          })
          .catch(() => null)
      : Promise.resolve(null),
    (() => {
      const currentTermId = parseTermId(branch.systemSetting?.currentTerm);
      if (!prisma.payment || !currentTermId) return Promise.resolve(null);
      return prisma.payment
        .aggregate({
          where: {
            branchId,
            status: { in: ['SUCCESSFUL', 'REFUNDED'] },
            invoice: { termId: currentTermId, status: { not: 'voided' } },
          },
          _sum: { amount: true },
        })
        .catch(() => null);
    })(),
  ]);

  const computeFeeNumbers = (invAgg: any, payAgg: any) => {
    const grossBilledMinor = toMinor(invAgg?._sum?.totalAmount || 0);
    const discountMinor = toMinor(invAgg?._sum?.discountAmount || 0);
    const waivedMinor = toMinor(invAgg?._sum?.waivedAmount || 0);
    const refundedMinor = toMinor(invAgg?._sum?.refundedAmount || 0);
    const paidFromInvoicesMinor = toMinor(invAgg?._sum?.paidAmount || 0);
    const paidFromPaymentsMinor = toMinor(payAgg?._sum?.amount || 0);
    const grossCollectedMinor = Math.max(paidFromInvoicesMinor, paidFromPaymentsMinor);
    const netCollectedMinor = Math.max(0, grossCollectedMinor - refundedMinor);
    const outstandingMinor = Math.max(0, toMinor(invAgg?._sum?.balanceAmount || 0));
    const netExpectedMinor = Math.max(0, grossBilledMinor - discountMinor - waivedMinor);

    return {
      collected: fromMinor(netCollectedMinor),
      outstanding: fromMinor(outstandingMinor),
      expected: fromMinor(netExpectedMinor || netCollectedMinor + outstandingMinor),
    };
  };

  const allFees = computeFeeNumbers(invoiceAgg, paymentAgg);
  const termFees = termInvoiceAgg ? computeFeeNumbers(termInvoiceAgg, termPaymentAgg) : allFees;

  const feeCollected = allFees.collected;
  const feeOutstanding = allFees.outstanding;
  const feeExpected = allFees.expected;

  const name = branch.systemSetting?.schoolName || branch.name;

  return {
    branchId: branch.id,
    branchName: name,
    branchCode: branch.code,
    students,
    parents,
    teachers,
    staff,
    classes: classesCount || 0,
    subjects: subjectsCount || 0,
    admissions: admissionsCount || 0,
    feeCollected,
    feeOutstanding,
    feeExpected,
    feeTermCollected: termFees.collected,
    feeTermOutstanding: termFees.outstanding,
    feeTermExpected: termFees.expected,
    settings: branch.systemSetting || null,
  };
}

export async function getBranchStatsMap(prisma: any, branches: Array<{ id: number; code?: string | null; name?: string | null }>) {
  const staffUsers = await prisma.user.findMany({
    where: { role: { in: STAFF_ROLES }, active: true },
    select: { username: true },
  });

  const [studentGroups, parentGroups, teacherGroups] = await Promise.all([
    prisma.student.groupBy({
      by: ['branchId'],
      where: {
        branchId: { not: null },
        active: true,
        enrolls: {
          none: {
            isAlumni: 1,
          },
        },
      },
      _count: { id: true },
    }),
    prisma.parent.groupBy({
      by: ['branchId'],
      where: { branchId: { not: null }, active: true },
      _count: { id: true },
    }),
    prisma.teacher.groupBy({
      by: ['branchId'],
      where: { branchId: { not: null }, active: true },
      _count: { id: true },
    }),
  ]);

  const studentsByBranch = new Map(studentGroups.map((row: any) => [row.branchId, row._count.id]));
  const parentsByBranch = new Map(parentGroups.map((row: any) => [row.branchId, row._count.id]));
  const teachersByBranch = new Map(teacherGroups.map((row: any) => [row.branchId, row._count.id]));

  const statsByBranch = new Map();

  for (const branch of branches) {
    statsByBranch.set(branch.id, {
      students: studentsByBranch.get(branch.id) || 0,
      parents: parentsByBranch.get(branch.id) || 0,
      teachers: teachersByBranch.get(branch.id) || 0,
      staff: staffUsers.filter((user: any) => staffMatchesBranch(user.username, branch)).length,
    });
  }

  return statsByBranch;
}

export const STAFF_ROLE_LABELS: Record<number, string> = {
  4: 'Accountant',
  8: 'Receptionist',
  9: 'Proprietor',
  12: 'Librarian',
  13: 'Staff',
};

export async function listStaffForBranch(prisma: any, branchId: number) {
  const branch = await prisma.branch.findUnique({
    where: { id: branchId },
    select: { id: true, name: true, code: true },
  });

  if (!branch) return [];

  const [users, branchTeachers, branchPayrolls] = await Promise.all([
    prisma.$queryRawUnsafe(
      `SELECT id, username, role, photo, "lastLogin", active, email, phone, department FROM users WHERE role IN (4, 8, 9, 12, 13) ORDER BY username ASC`
    ).catch(async () => {
      return prisma.user.findMany({
        where: { role: { in: STAFF_ROLES } },
        select: { id: true, username: true, role: true, photo: true, lastLogin: true, active: true },
        orderBy: { username: 'asc' },
      });
    }),
    prisma.teacher.findMany({
      where: { branchId },
      select: { userId: true, id: true },
    }),
    prisma.payrollComponent.findMany({
      where: { branchId },
      select: { staffId: true },
    }),
  ]);

  const branchUserIds = new Set<number>();
  branchTeachers.forEach((t: any) => {
    if (t.userId) branchUserIds.add(t.userId);
    branchUserIds.add(t.id);
  });
  branchPayrolls.forEach((p: any) => {
    if (p.staffId) branchUserIds.add(p.staffId);
  });

  return (users as any[])
    .filter((user: any) => branchUserIds.has(user.id) || staffMatchesBranch(user.username, branch))
    .map((user: any) => ({
      id: user.id,
      username: user.username,
      name: user.username,
      role: user.role,
      roleLabel: STAFF_ROLE_LABELS[user.role] || 'Staff',
      email: user.email || null,
      phone: user.phone || null,
      mobileno: user.phone || null,
      department: user.department || 'General Administration',
      photo: (user.photo && (String(user.photo).startsWith('http://') || String(user.photo).startsWith('https://') || String(user.photo).startsWith('data:image/'))) ? user.photo : null,
      lastLogin: user.lastLogin,
      active: user.active,
    }));
}

export default {
  STAFF_ROLES,
  STAFF_ROLE_LABELS,
  extractCodePrefix,
  staffMatchesBranch,
  getBranchStats,
  getBranchStatsMap,
  listStaffForBranch,
};
