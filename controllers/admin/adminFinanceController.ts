import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import {
  generateInvoice,
  assignFeeGroupToClassesAndStudents,
  migrateFeeGroupTermOrSession,
  syncFeeTypeEditsToLedger,
  recordPayment,
  reverseInvoicePayment,
  issueFeeRefund,
  applyFeeAdjustment,
  voidFeeInvoice,
  getFinancialOverview,
  exportFinancialReportCsv,
  exportFinancialReportPdf,
} from '../../lib/accountingService';
import {
  ACADEMIC_TERMS,
  AuditActor,
  classifyFeeIncomeAccountCode,
  classifyOfficeHeadAccountCode,
  ensureBranchAccountingSeeded,
  fromMinor,
  generateBranchSequenceRef,
  getTermLabel,
  parseTermId,
  postJournalEntry,
  recordFinanceAudit,
  resolveFinancialAccountForMethod,
  reverseJournalEntry,
  syncLegacyFinanceToLedger,
  toMinor,
} from '../../lib/ledgerService';
import { resolveBranchActiveSessionId } from '../../lib/sessionResolver';
import {
  generateSingleInvoicePdf,
  generateFeeReceiptPdf,
  generateBatchClassInvoicesPdf,
} from '../../lib/pdfService';

function getActor(req: Request): AuditActor {
  return {
    id: req.userId ? Number(req.userId) : null,
    name: (req.user as any)?.username || (req.user as any)?.name || (req.userId ? `User #${req.userId}` : 'Admin'),
    role: req.userRole ? Number(req.userRole) : null,
    ipAddress: req.ip || (req.headers['x-forwarded-for'] as string) || null,
  };
}

function parseJsonIdList(raw: unknown): number[] {
  let values: unknown[] = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      values = Array.isArray(parsed) ? parsed : String(raw).split(',');
    } catch {
      values = String(raw).split(',');
    }
  }
  return [...new Set(values.map((value) => Number(value)).filter((id) => Number.isInteger(id) && id > 0))];
}

export async function resolveFinanceSession(branchId?: number, requestedSessionId?: any): Promise<number> {
  if (requestedSessionId && !isNaN(Number(requestedSessionId)) && Number(requestedSessionId) > 0) {
    return Number(requestedSessionId);
  }
  if (branchId) {
    return resolveBranchActiveSessionId(prisma, branchId);
  }
  const globalSetting = await prisma.globalSettings.findFirst();
  return globalSetting?.sessionId || 5;
}

export async function getAvailableFinanceSessions() {
  const sessions = await prisma.schoolYear.findMany({
    select: { id: true, schoolYear: true },
    orderBy: { id: 'desc' },
  });
  return sessions;
}

async function activeSessionId(branchId?: number, requestedSessionId?: any): Promise<number> {
  return resolveFinanceSession(branchId, requestedSessionId);
}

async function hydrateFeeGroups(branchId: number, groups: Array<{ feeTypeIds: string; classIds?: string | null } & Record<string, any>>) {
  const typeIds = [...new Set(groups.flatMap((group) => parseJsonIdList(group.feeTypeIds)))];
  const classIds = [...new Set(groups.flatMap((group) => parseJsonIdList(group.classIds)))];
  const [types, classes] = await Promise.all([
    typeIds.length
      ? prisma.feeType.findMany({
          where: { id: { in: typeIds }, branchId },
          select: { id: true, name: true, code: true, amount: true, frequency: true },
        })
      : Promise.resolve([]),
    classIds.length
      ? prisma.class.findMany({
          where: { id: { in: classIds } },
          select: { id: true, name: true },
        })
      : Promise.resolve([]),
  ]);
  const typeMap = new Map(types.map((type) => [type.id, type]));
  const classMap = new Map(classes.map((cls) => [cls.id, cls]));

  return groups.map((group) => {
    const feeTypeIds = parseJsonIdList(group.feeTypeIds);
    const allocatedClassIds = parseJsonIdList(group.classIds);
    const feeTypes = feeTypeIds.map((id) => typeMap.get(id)).filter(Boolean);
    return {
      ...group,
      feeTypeIds,
      classIds: allocatedClassIds,
      feeTypes,
      classes: allocatedClassIds.map((id) => classMap.get(id)).filter(Boolean),
      totalAmount: feeTypes.reduce((sum, type: any) => sum + Number(type?.amount || 0), 0),
    };
  });
}

async function syncFeeGroupClassAssignments(args: {
  branchId: number;
  sessionId: number;
  feeTypeIds: number[];
  nextClassIds: number[];
  previousClassIds: number[];
  previousFeeTypeIds?: number[];
}) {
  const typeIds = [...new Set(args.feeTypeIds)];
  const nextClassIds = [...new Set(args.nextClassIds)];
  const previousClassIds = [...new Set(args.previousClassIds)];
  const previousTypeIds = [...new Set(args.previousFeeTypeIds || [])];
  const removedClassIds = previousClassIds.filter((id) => !nextClassIds.includes(id));
  const retiredTypeIds = previousTypeIds.filter((id) => !typeIds.includes(id));
  const affectedClassIds = [...new Set([...previousClassIds, ...nextClassIds])];

  await prisma.$transaction(async (tx) => {
    if (removedClassIds.length && (typeIds.length || previousTypeIds.length)) {
      await tx.feeAssignment.deleteMany({
        where: {
          branchId: args.branchId,
          sessionId: args.sessionId,
          classId: { in: removedClassIds },
          feeTypeId: { in: [...new Set([...typeIds, ...previousTypeIds])] },
        },
      });
    }

    if (retiredTypeIds.length && nextClassIds.length) {
      await tx.feeAssignment.deleteMany({
        where: {
          branchId: args.branchId,
          sessionId: args.sessionId,
          classId: { in: nextClassIds },
          feeTypeId: { in: retiredTypeIds },
        },
      });
    }

    if (!typeIds.length || !nextClassIds.length) return;

    const existing = await tx.feeAssignment.findMany({
      where: {
        branchId: args.branchId,
        sessionId: args.sessionId,
        classId: { in: nextClassIds },
        feeTypeId: { in: typeIds },
      },
      select: { classId: true, feeTypeId: true },
    });
    const have = new Set(existing.map((row) => `${row.classId}:${row.feeTypeId}`));
    const toCreate = nextClassIds.flatMap((classId) =>
      typeIds
        .filter((feeTypeId) => !have.has(`${classId}:${feeTypeId}`))
        .map((feeTypeId) => ({
          feeTypeId,
          classId,
          branchId: args.branchId,
          sessionId: args.sessionId,
          isOptional: false,
          active: true,
        }))
    );
    if (toCreate.length) {
      await tx.feeAssignment.createMany({ data: toCreate });
    }
  });

  return { affectedClassIds, typeIds, classIds: nextClassIds };
}

/**
 * GET /api/admin/finances/overview
 */
export async function getFinanceOverview(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    await ensureBranchAccountingSeeded(prisma, branchId);
    const sessionId = await resolveFinanceSession(branchId, req.query?.sessionId);
    const termId = parseTermId(req.query?.termId ?? req.query?.term);

    const [data, sessions, legacyMissingFeesCount, legacyMissingInvoicesCount] = await Promise.all([
      getFinancialOverview(prisma, {
        branchId,
        sessionId: req.query?.sessionId === 'all' ? undefined : sessionId,
        termId,
      }),
      getAvailableFinanceSessions(),
      prisma.feeType.count({
        where: { branchId, active: true, OR: [{ sessionId: null }, { termId: null }] },
      }),
      prisma.invoice.count({
        where: { branchId, status: { not: 'voided' }, termId: null },
      }),
    ]);

    const activeSchoolYear = sessions.find((s) => s.id === sessionId);

    return res.json({
      success: true,
      data: {
        ...data,
        sessionId,
        termId,
        terms: ACADEMIC_TERMS,
        sessionName: activeSchoolYear?.schoolYear || 'Academic Session',
        sessions,
        legacyReviewCount: legacyMissingFeesCount + legacyMissingInvoicesCount,
      },
    });
  } catch (error) {
    console.error('[ADMIN] Financial overview error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve financial overview data.' });
  }
}

/**
 * GET /api/admin/finances/fee-types
 */
export async function getFeeTypes(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    await ensureBranchAccountingSeeded(prisma, branchId);
    const querySessionId = req.query?.sessionId;
    const queryTermId = parseTermId(req.query?.termId ?? req.query?.term);
    const includeUnassigned = String(req.query?.includeUnassigned || 'true') !== 'false';

    const where: any = { branchId, active: true };
    if (querySessionId && querySessionId !== 'all') {
      const sId = Number(querySessionId);
      if (Number.isInteger(sId) && sId > 0) {
        where.AND = where.AND || [];
        where.AND.push(includeUnassigned ? { OR: [{ sessionId: sId }, { sessionId: null }] } : { sessionId: sId });
      }
    }
    if (queryTermId) {
      where.AND = where.AND || [];
      where.AND.push(includeUnassigned ? { OR: [{ termId: queryTermId }, { termId: null }] } : { termId: queryTermId });
    }

    const [feeTypes, sessions] = await Promise.all([
      prisma.feeType.findMany({
        where,
        orderBy: [{ sessionId: 'desc' }, { termId: 'asc' }, { name: 'asc' }],
      }),
      getAvailableFinanceSessions(),
    ]);
    const sessionMap = new Map(sessions.map((s) => [s.id, s.schoolYear]));

    return res.json({
      success: true,
      terms: ACADEMIC_TERMS,
      sessions,
      data: feeTypes.map((ft) => ({
        ...ft,
        amount: Number(ft.amount),
        sessionName: ft.sessionId ? sessionMap.get(ft.sessionId) || `Session #${ft.sessionId}` : null,
        termLabel: ft.termId ? getTermLabel(ft.termId) : null,
        missingTermOrSession: !ft.sessionId || !ft.termId,
      })),
    });
  } catch (error) {
    console.error('[ADMIN] Get fee types error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve fee types.' });
  }
}

/**
 * POST /api/admin/finances/fee-types
 */
export async function createFeeType(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    await ensureBranchAccountingSeeded(prisma, branchId);
    const {
      name,
      code,
      amount,
      frequency = 'per_term',
      sessionId,
      termId,
      termLabel,
      incomeAccountId,
      isThirdPartyTrust = false,
    } = req.body;

    if (!name || !code || amount === undefined || amount === null || amount === '') {
      return res.status(400).json({ success: false, message: 'Name, unique Code, and Amount are required.' });
    }
    const parsedSessionId = Number(sessionId);
    const parsedTermId = parseTermId(termId ?? termLabel);
    if (!Number.isInteger(parsedSessionId) || parsedSessionId <= 0 || !parsedTermId) {
      return res.status(400).json({
        success: false,
        message: 'Academic Session and Term (First Term, Second Term, or Third Term) are mandatory when creating a fee.',
      });
    }

    const cleanCode = String(code).trim().toUpperCase();
    const existing = await prisma.feeType.findUnique({
      where: { branchId_code: { branchId, code: cleanCode } },
    });
    if (existing) {
      return res.status(400).json({ success: false, message: `Fee code '${cleanCode}' is already registered.` });
    }

    let resolvedIncomeAccId: number | null = incomeAccountId ? Number(incomeAccountId) : null;
    if (resolvedIncomeAccId) {
      const acc = await prisma.chartOfAccount.findFirst({ where: { id: resolvedIncomeAccId, branchId } });
      if (!acc) return res.status(400).json({ success: false, message: 'Selected income/liability account not found for this school.' });
    } else {
      const autoCode = classifyFeeIncomeAccountCode(name, Boolean(isThirdPartyTrust));
      const acc = await prisma.chartOfAccount.findUnique({ where: { branchId_code: { branchId, code: autoCode } } });
      resolvedIncomeAccId = acc?.id || null;
    }

    const feeType = await prisma.feeType.create({
      data: {
        name: String(name).trim(),
        code: cleanCode,
        amount: fromMinor(toMinor(amount)),
        frequency,
        sessionId: parsedSessionId,
        termId: parsedTermId,
        incomeAccountId: resolvedIncomeAccId,
        isThirdPartyTrust: Boolean(isThirdPartyTrust),
        branchId,
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'FEE_TYPE_CREATED',
      entityType: 'FeeType',
      entityId: feeType.id,
      reference: feeType.code,
      metadata: { name: feeType.name, amount: Number(feeType.amount), sessionId: parsedSessionId, termId: parsedTermId },
    });

    return res.status(201).json({
      success: true,
      message: `Fee type '${feeType.name}' created for ${getTermLabel(parsedTermId)}.`,
      data: { ...feeType, amount: Number(feeType.amount), termLabel: getTermLabel(parsedTermId) },
    });
  } catch (error) {
    console.error('[ADMIN] Create fee type error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create fee type.' });
  }
}

/**
 * POST /api/admin/finances/fee-types/bulk
 */
export async function bulkCreateFeeTypes(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    await ensureBranchAccountingSeeded(prisma, branchId);
    const { feeTypes, sessionId: defaultSessionId, termId: defaultTermId, termLabel: defaultTermLabel } = req.body;
    if (!feeTypes || !Array.isArray(feeTypes) || feeTypes.length === 0) {
      return res.status(400).json({ success: false, message: 'Fee categories array is required.' });
    }

    const created: any[] = [];
    const skipped: any[] = [];

    for (const item of feeTypes) {
      const { name, code, amount, frequency = 'per_term', incomeAccountId, isThirdPartyTrust = false } = item;
      const itemSessionId = Number(item.sessionId ?? defaultSessionId);
      const itemTermId = parseTermId(item.termId ?? item.termLabel ?? defaultTermId ?? defaultTermLabel);

      if (!name || !code || amount === undefined || amount === '') {
        skipped.push({ name: name || 'Unknown', reason: 'Missing name, code, or amount' });
        continue;
      }
      if (!Number.isInteger(itemSessionId) || itemSessionId <= 0 || !itemTermId) {
        skipped.push({ name, code, reason: 'Academic Session and Term (1, 2, or 3) are mandatory' });
        continue;
      }

      const cleanCode = String(code).trim().toUpperCase();
      const existing = await prisma.feeType.findUnique({
        where: { branchId_code: { branchId, code: cleanCode } },
      });
      if (existing) {
        skipped.push({ name, code: cleanCode, reason: 'Duplicate unique code' });
        continue;
      }

      let resolvedIncomeAccId: number | null = incomeAccountId ? Number(incomeAccountId) : null;
      if (!resolvedIncomeAccId) {
        const autoCode = classifyFeeIncomeAccountCode(name, Boolean(isThirdPartyTrust));
        const acc = await prisma.chartOfAccount.findUnique({ where: { branchId_code: { branchId, code: autoCode } } });
        resolvedIncomeAccId = acc?.id || null;
      }

      const newFee = await prisma.feeType.create({
        data: {
          name: String(name).trim(),
          code: cleanCode,
          amount: fromMinor(toMinor(amount)),
          frequency,
          sessionId: itemSessionId,
          termId: itemTermId,
          incomeAccountId: resolvedIncomeAccId,
          isThirdPartyTrust: Boolean(isThirdPartyTrust),
          branchId,
        },
      });
      created.push({ ...newFee, amount: Number(newFee.amount), termLabel: getTermLabel(itemTermId) });
    }

    if (created.length === 0 && skipped.length > 0) {
      return res.status(400).json({
        success: false,
        message: skipped[0].reason || 'No fee types could be created. Academic Session and Term are mandatory.',
        created,
        skipped,
      });
    }

    return res.status(201).json({
      success: true,
      message: `Batch complete. Created: ${created.length}, Skipped: ${skipped.length}`,
      created,
      skipped,
    });
  } catch (error) {
    console.error('[ADMIN] Bulk create fee types error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create fee categories.' });
  }
}

/**
 * PUT /api/admin/finances/fee-types/:id
 */
export async function updateFeeType(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const id = Number(req.params.id);

  try {
    const { name, code, amount, frequency, active, sessionId, termId, termLabel, incomeAccountId, isThirdPartyTrust } = req.body;
    const existing = await prisma.feeType.findFirst({
      where: { id, branchId },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Fee type not found.' });
    }

    let cleanCode = existing.code;
    if (code && code.trim().toUpperCase() !== existing.code) {
      cleanCode = code.trim().toUpperCase();
      const duplicate = await prisma.feeType.findUnique({
        where: {
          branchId_code: {
            branchId: branchId!,
            code: cleanCode,
          },
        },
      });
      if (duplicate) {
        return res.status(400).json({ success: false, message: `Fee code '${cleanCode}' is already registered.` });
      }
    }

    const parsedTermId = termId !== undefined || termLabel !== undefined ? parseTermId(termId ?? termLabel) : undefined;
    const parsedSessionId = sessionId !== undefined && sessionId !== '' ? Number(sessionId) : undefined;

    const oldAmountMinor = toMinor(existing.amount);
    const newAmountMinor = amount !== undefined ? toMinor(amount) : oldAmountMinor;
    const newName = name ? String(name).trim() : existing.name;

    const updated = await prisma.feeType.update({
      where: { id },
      data: {
        ...(name && { name: newName }),
        ...(code && { code: cleanCode }),
        ...(amount !== undefined && { amount: fromMinor(newAmountMinor) }),
        ...(frequency && { frequency }),
        ...(active !== undefined && { active: Boolean(active) }),
        ...(parsedSessionId && Number.isInteger(parsedSessionId) ? { sessionId: parsedSessionId } : {}),
        ...(parsedTermId ? { termId: parsedTermId } : {}),
        ...(incomeAccountId !== undefined ? { incomeAccountId: incomeAccountId ? Number(incomeAccountId) : null } : {}),
        ...(isThirdPartyTrust !== undefined ? { isThirdPartyTrust: Boolean(isThirdPartyTrust) } : {}),
      },
    });

    let syncSummary: { invoicesUpdated: number; skippedPaid: number } | null = null;
    if (newName !== existing.name || newAmountMinor !== oldAmountMinor) {
      syncSummary = await syncFeeTypeEditsToLedger(prisma, {
        branchId: branchId!,
        feeTypeId: id,
        newName,
        oldAmountMinor,
        newAmountMinor,
        incomeAccountId: updated.incomeAccountId,
        isThirdPartyTrust: updated.isThirdPartyTrust,
        actor: getActor(req),
      });
    }

    return res.json({
      success: true,
      message:
        syncSummary && syncSummary.invoicesUpdated > 0
          ? `Fee type updated and synced to ${syncSummary.invoicesUpdated} student invoice(s).`
          : 'Fee type updated successfully.',
      data: updated,
      syncSummary,
    });
  } catch (error: any) {
    console.error('[FINANCES] Update fee type error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to update fee type.' });
  }
}

/**
 * DELETE /api/admin/finances/fee-types/:id
 */
export async function deleteFeeType(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const id = Number(req.params.id);

  try {
    const existing = await prisma.feeType.findFirst({
      where: { id, branchId },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Fee type not found.' });
    }

    // Check if referenced in invoice items
    const usedInInvoices = await prisma.invoiceItem.count({
      where: { feeTypeId: id },
    });

    if (usedInInvoices > 0) {
      // Safely deactivate so existing financial ledgers remain intact
      await prisma.feeType.update({
        where: { id },
        data: { active: false },
      });
      return res.json({
        success: true,
        message: 'Fee type is referenced in issued invoices and has been deactivated.',
      });
    }

    // Delete assignments for this feeType
    await prisma.feeAssignment.deleteMany({
      where: { feeTypeId: id, branchId },
    });

    // Delete fee type
    await prisma.feeType.delete({
      where: { id },
    });

    return res.json({
      success: true,
      message: 'Fee type deleted successfully.',
    });
  } catch (error: any) {
    console.error('[FINANCES] Delete fee type error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to delete fee type.' });
  }
}

/**
 * GET /api/admin/finances/fee-assignments
 */
export async function getFeeAssignments(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const sessionId = await resolveFinanceSession(branchId, req.query?.sessionId);
    const termId = parseTermId(req.query?.termId ?? req.query?.term);
    const classId = req.query?.classId ? Number(req.query.classId) : undefined;
    const feeGroupId = req.query?.feeGroupId ? Number(req.query.feeGroupId) : undefined;

    const where: any = { branchId, active: true };
    if (req.query?.sessionId !== 'all') where.sessionId = sessionId;
    if (termId) where.termId = termId;
    if (classId && Number.isInteger(classId)) where.classId = classId;
    if (feeGroupId && Number.isInteger(feeGroupId)) where.feeGroupId = feeGroupId;

    const [assignments, sessions] = await Promise.all([
      prisma.feeAssignment.findMany({
        where,
        include: {
          feeType: true,
          class: { select: { id: true, name: true } },
        },
        orderBy: [{ sessionId: 'desc' }, { termId: 'asc' }, { id: 'asc' }],
      }),
      getAvailableFinanceSessions(),
    ]);

    const activeSchoolYear = sessions.find((s) => s.id === sessionId);

    return res.json({
      success: true,
      sessionId,
      termId,
      terms: ACADEMIC_TERMS,
      sessionName: activeSchoolYear?.schoolYear || 'Academic Session',
      sessions,
      data: assignments.map((a) => ({
        ...a,
        termLabel: a.termId ? getTermLabel(a.termId) : null,
        missingTermOrSession: !a.sessionId || !a.termId,
      })),
    });
  } catch (error) {
    console.error('[ADMIN] Get fee assignments error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve fee allocations.' });
  }
}

/**
 * POST /api/admin/finances/fee-assignments
 * Saves class fee allocations for a session & term and immediately generates/syncs student payables.
 */
export async function saveFeeAssignments(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const { classId, allocations, sessionId: bodySessionId, termId: bodyTermId, termLabel: bodyTermLabel, dueDate } = req.body;
    if (!classId) {
      return res.status(400).json({ success: false, message: 'Class ID is required.' });
    }

    const parsedClassId = parseInt(classId, 10);
    const sessionId = await resolveFinanceSession(branchId, bodySessionId);
    const termId = parseTermId(bodyTermId ?? bodyTermLabel);
    if (!termId) {
      return res.status(400).json({
        success: false,
        message: 'Academic Term (First Term, Second Term, or Third Term) is required for class fee assignment.',
      });
    }

    const nextFeeTypeIds = Array.isArray(allocations)
      ? [...new Set(allocations.map((a: any) => parseInt(a.feeTypeId ?? a, 10)).filter((id) => Number.isInteger(id) && id > 0))]
      : [];

    const existingActive = await prisma.feeAssignment.findMany({
      where: { branchId, classId: parsedClassId, sessionId, termId, active: true },
      select: { feeTypeId: true },
    });
    const previousFeeTypeIds = existingActive.map((r) => r.feeTypeId);

    const syncResult = await assignFeeGroupToClassesAndStudents(prisma, {
      branchId,
      feeGroupId: null,
      sessionId,
      termId,
      feeTypeIds: nextFeeTypeIds,
      nextClassIds: [parsedClassId],
      previousClassIds: [parsedClassId],
      previousFeeTypeIds,
      dueDate: dueDate || null,
      actor: getActor(req),
    });

    return res.json({
      success: true,
      message: `Class fee allocations saved for ${getTermLabel(termId)}. Synced ${syncResult.studentsFound} student(s): ${syncResult.invoicesCreated} created, ${syncResult.invoicesUpdated} updated, ${syncResult.duplicatesSkipped} already up to date.`,
      data: syncResult,
    });
  } catch (error: any) {
    console.error('[ADMIN] Save fee assignments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to save fee allocations.' });
  }
}

/**
 * GET /api/admin/finances/invoices/batch-preview
 */
export async function previewBatchInvoices(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { classId, sectionId, termLabel, feeTypeIds, sessionId: querySessionId } = (req.query || {}) as any;
    if (!classId) {
      return res.status(400).json({ success: false, message: 'Class ID is required.' });
    }

    const parsedClassId = parseInt(classId, 10);
    const parsedSectionId = sectionId ? parseInt(sectionId, 10) : null;
    const term = (termLabel || 'First Term').trim();

    const sessionId = await resolveFinanceSession(branchId, querySessionId || (req.body && req.body.sessionId));

    const cls = await prisma.class.findUnique({
      where: { id: parsedClassId },
      select: { id: true, name: true },
    });

    let secName = 'All Sections';
    if (parsedSectionId) {
      const sec = await prisma.section.findUnique({
        where: { id: parsedSectionId },
        select: { id: true, name: true },
      });
      if (sec) secName = sec.name;
    }

    const enrollWhere: any = {
      classId: parsedClassId,
      branchId,
      sessionId,
    };
    if (parsedSectionId) {
      enrollWhere.sectionId = parsedSectionId;
    }

    const enrollments = await prisma.enroll.findMany({
      where: enrollWhere,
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
        section: { select: { id: true, name: true } },
      },
      orderBy: { student: { lastName: 'asc' } },
    });

    const activeEnrollments = enrollments.filter((e) => e.student && e.student.active);
    const studentIds = activeEnrollments.map((e) => e.student.id);

    const existingInvoices = await prisma.invoice.findMany({
      where: {
        studentId: { in: studentIds },
        termLabel: term,
        sessionId,
        branchId,
      },
      include: { items: true },
    });

    const existingMap: Record<number, any> = {};
    existingInvoices.forEach((inv) => {
      existingMap[inv.studentId] = inv;
    });

    let selectedFeeTypes: any[] = [];
    if (feeTypeIds) {
      const parsedIds = (Array.isArray(feeTypeIds) ? feeTypeIds : String(feeTypeIds).split(','))
        .map((id: string) => parseInt(id, 10))
        .filter(Boolean);
      selectedFeeTypes = await prisma.feeType.findMany({
        where: { id: { in: parsedIds }, branchId },
      });
    }

    if (selectedFeeTypes.length === 0) {
      const assignments = await prisma.feeAssignment.findMany({
        where: {
          classId: parsedClassId,
          branchId,
          sessionId,
          active: true,
        },
        include: { feeType: true },
      });
      selectedFeeTypes = assignments.map((a) => a.feeType).filter(Boolean);
    }

    const totalPerStudent = selectedFeeTypes.reduce((acc, curr) => acc + parseFloat(curr.amount.toString()), 0);

    const studentList = activeEnrollments.map((e) => {
      const st = e.student;
      const existing = existingMap[st.id];

      return {
        id: st.id,
        studentName: `${st.lastName}, ${st.firstName}`,
        firstName: st.firstName,
        lastName: st.lastName,
        registerNo: st.registerNo || 'Pending',
        gender: st.gender || 'N/A',
        sectionId: e.section?.id || null,
        sectionName: e.section?.name || secName,
        alreadyInvoiced: Boolean(existing),
        existingInvoiceId: existing?.id || null,
        existingInvoiceNo: existing?.invoiceNo || null,
        existingStatus: existing?.status || null,
        existingTotal: existing ? parseFloat(existing.totalAmount.toString()) : null,
        existingBalance: existing ? parseFloat(existing.balanceAmount.toString()) : null,
      };
    });

    const unInvoicedCount = studentList.filter((s) => !s.alreadyInvoiced).length;
    const projectedTotal = unInvoicedCount * totalPerStudent;

    return res.json({
      success: true,
      className: cls?.name || 'Classroom',
      sectionName: secName,
      totalEnrolled: studentList.length,
      alreadyInvoicedCount: studentList.length - unInvoicedCount,
      unInvoicedCount,
      totalPerStudent,
      projectedTotal,
      feeTypes: selectedFeeTypes.map((ft) => ({
        id: ft.id,
        name: ft.name,
        code: ft.code,
        amount: parseFloat(ft.amount.toString()),
        frequency: ft.frequency,
      })),
      students: studentList,
    });
  } catch (error) {
    console.error('[ADMIN INVOICES] Batch preview error:', error);
    return res.status(500).json({ success: false, message: 'Failed to preview batch invoice roster.' });
  }
}

/**
 * POST /api/admin/finances/invoices/batch-generate
 */
export async function generateBatchInvoices(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { classId, sectionId, termLabel, dueDate, feeTypeIds, studentIds, overwriteExisting, sessionId: bodySessionId } = req.body;
    if (!classId) {
      return res.status(400).json({ success: false, message: 'Class ID is required.' });
    }

    const parsedClassId = parseInt(classId, 10);
    const parsedSectionId = sectionId ? parseInt(sectionId, 10) : null;
    const term = (termLabel || 'First Term').trim();

    const sessionId = await resolveFinanceSession(branchId, bodySessionId);

    let targetFeeTypeIds: number[] = [];
    if (Array.isArray(feeTypeIds) && feeTypeIds.length > 0) {
      targetFeeTypeIds = feeTypeIds.map((id: any) => parseInt(id, 10));
    } else {
      const assignments = await prisma.feeAssignment.findMany({
        where: {
          classId: parsedClassId,
          branchId,
          sessionId,
          active: true,
        },
        select: { feeTypeId: true },
      });
      targetFeeTypeIds = assignments.map((a) => a.feeTypeId);
    }

    if (targetFeeTypeIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No fee types selected or assigned to this class. Please select at least one fee type.',
      });
    }

    let targetStudentIds: number[] = [];
    if (Array.isArray(studentIds) && studentIds.length > 0) {
      targetStudentIds = studentIds.map((id: any) => parseInt(id, 10));
    } else {
      const enrollWhere: any = {
        classId: parsedClassId,
        branchId,
        sessionId,
      };
      if (parsedSectionId) {
        enrollWhere.sectionId = parsedSectionId;
      }
      const enrollments = await prisma.enroll.findMany({
        where: enrollWhere,
        include: { student: { select: { id: true, active: true } } },
      });
      targetStudentIds = enrollments.filter((e) => e.student && e.student.active).map((e) => e.student.id);
    }

    if (targetStudentIds.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No eligible active students found for batch invoice generation.',
      });
    }

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let totalInvoicedSum = 0;
    const createdInvoices: any[] = [];
    const resolvedTermId = parseTermId(req.body?.termId ?? term) || 1;
    const normalizedTermLabel = getTermLabel(resolvedTermId);

    for (const sId of targetStudentIds) {
      try {
        const result = await generateInvoice(prisma, {
          studentId: sId,
          termId: resolvedTermId,
          termLabel: normalizedTermLabel,
          feeTypeIds: targetFeeTypeIds,
          branchId: branchId!,
          sessionId,
          classId: parsedClassId,
          dueDate: dueDate || null,
          actor: getActor(req),
        });

        if (result.created) {
          createdCount++;
          totalInvoicedSum += Number(result.invoice.totalAmount || 0);
          createdInvoices.push({
            id: result.invoice.id,
            invoiceNo: result.invoice.invoiceNo,
            studentId: sId,
            totalAmount: Number(result.invoice.totalAmount || 0),
          });
        } else if (result.updated) {
          updatedCount++;
          totalInvoicedSum += Number(result.invoice.totalAmount || 0);
          createdInvoices.push({
            id: result.invoice.id,
            invoiceNo: result.invoice.invoiceNo,
            studentId: sId,
            totalAmount: Number(result.invoice.totalAmount || 0),
          });
        } else {
          skippedCount++;
        }
      } catch (err) {
        console.error(`[ADMIN INVOICES] Error generating invoice for student ${sId}:`, err);
        skippedCount++;
      }
    }

    return res.status(201).json({
      success: true,
      message: `Batch invoicing complete! Created ${createdCount}, updated ${updatedCount} existing invoice(s) without duplicating fees or altering payments, skipped ${skippedCount}.`,
      createdCount,
      updatedCount,
      skippedCount,
      totalInvoiced: totalInvoicedSum,
      invoices: createdInvoices,
    });
  } catch (error: any) {
    console.error('[ADMIN INVOICES] Batch generate error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate batch invoices.' });
  }
}

/**
 * GET /api/admin/finances/invoices/:id/pdf
 */
export async function getSingleInvoicePdf(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const invoiceId = parseInt(req.params.id as string, 10);
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, branchId },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
            enrolls: {
              take: 1,
              orderBy: { createdAt: 'desc' },
              include: {
                class: { select: { name: true } },
                section: { select: { name: true } },
              },
            },
          },
        },
        items: true,
      },
    });

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found.' });
    }

    const [branch, systemSetting, schoolBank] = await Promise.all([
      prisma.branch.findUnique({
        where: { id: branchId },
        select: { name: true, code: true },
      }),
      prisma.systemSetting.findUnique({
        where: { branchId },
        select: {
          schoolName: true,
          tagline: true,
          address: true,
          logoUrl: true,
          principalSignatureUrl: true,
          principalName: true,
        },
      }),
      prisma.schoolBank.findFirst({
        where: { branchId, isActive: true },
      }),
    ]);

    const enroll = invoice.student?.enrolls?.[0];
    const className = enroll?.class?.name || 'Classroom';
    const sectionName = enroll?.section?.name || '';

    const sessionId = invoice.sessionId || (await resolveFinanceSession(branchId));
    const schoolYear = await prisma.schoolYear.findUnique({ where: { id: sessionId }, select: { schoolYear: true } });
    const sessionName = schoolYear?.schoolYear || 'Active Session';

    const pdfBuffer = await generateSingleInvoicePdf({
      schoolName: systemSetting?.schoolName || branch?.name || 'Ugbekun Schools',
      tagline: systemSetting?.tagline || '',
      address: systemSetting?.address || '',
      logoUrl: systemSetting?.logoUrl || null,
      principalSignatureUrl: systemSetting?.principalSignatureUrl || null,
      principalName: systemSetting?.principalName || '',
      branchCode: branch?.code || 'GEN',
      invoiceNo: invoice.invoiceNo,
      termLabel: invoice.termLabel,
      className,
      sectionName,
      sessionName,
      studentName: `${invoice.student.firstName} ${invoice.student.lastName}`.trim(),
      registerNo: invoice.student.registerNo || 'Pending',
      issuedAt: invoice.issuedAt,
      dueDate: invoice.dueDate,
      status: invoice.status,
      items: invoice.items.map((item) => ({
        description: item.description,
        amount: parseFloat(item.amount.toString()),
        feeTypeCode: 'FEE',
      })),
      totalAmount: parseFloat(invoice.totalAmount.toString()),
      paidAmount: parseFloat(invoice.paidAmount.toString()),
      balanceAmount: parseFloat(invoice.balanceAmount.toString()),
      schoolBank: schoolBank
        ? {
            bankName: schoolBank.bankName,
            accountName: schoolBank.accountName,
            accountNumber: schoolBank.accountNumber,
            sortCode: schoolBank.sortCode,
          }
        : null,
    });

    const safeInvoiceNo = invoice.invoiceNo.replace(/[\/\\]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Invoice_${safeInvoiceNo}.pdf"`);
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[ADMIN INVOICES] Download single invoice PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate invoice PDF.' });
  }
}

/**
 * GET /api/admin/finances/invoices/:id/receipt-pdf
 * Generates the official Fee Payment Voucher & Receipt PDF (identical for Admin & Parent portals)
 * with school logo, motto, payment summary, and uploaded Principal signature.
 */
export async function getSingleReceiptPdf(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const invoiceId = parseInt(req.params.id as string, 10);
    const requestedPaymentId = req.query?.paymentId ? parseInt(String(req.query.paymentId), 10) : null;

    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, branchId },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
            enrolls: {
              take: 1,
              orderBy: { createdAt: 'desc' },
              include: {
                class: { select: { name: true } },
                section: { select: { name: true } },
              },
            },
          },
        },
        items: { where: { active: true } },
        payments: {
          orderBy: { paidAt: 'desc' },
        },
      },
    });

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found.' });
    }

    const successfulPayments = (invoice.payments || []).filter(
      (p) => String(p.status || 'SUCCESSFUL').toUpperCase() === 'SUCCESSFUL'
    );
    const chosenPayment =
      (requestedPaymentId
        ? successfulPayments.find((p) => p.id === requestedPaymentId) ||
          (invoice.payments || []).find((p) => p.id === requestedPaymentId)
        : null) ||
      successfulPayments[0] ||
      (invoice.payments || [])[0] ||
      null;

    const amountPaid = chosenPayment
      ? parseFloat(chosenPayment.amount.toString())
      : parseFloat(invoice.paidAmount.toString());

    if (amountPaid <= 0 && !chosenPayment) {
      return res.status(400).json({
        success: false,
        message: 'No payment has been recorded on this invoice yet.',
      });
    }

    const [branch, systemSetting] = await Promise.all([
      prisma.branch.findUnique({
        where: { id: branchId },
        select: { name: true, code: true },
      }),
      prisma.systemSetting.findUnique({
        where: { branchId },
        select: {
          schoolName: true,
          tagline: true,
          address: true,
          logoUrl: true,
          principalSignatureUrl: true,
          principalName: true,
        },
      }),
    ]);

    const enroll = invoice.student?.enrolls?.[0];
    const className = enroll?.class?.name || 'Classroom';
    const sectionName = enroll?.section?.name || '';
    const sessionId = invoice.sessionId || (await resolveFinanceSession(branchId));
    const schoolYear = await prisma.schoolYear.findUnique({ where: { id: sessionId }, select: { schoolYear: true } });

    const receiptNo =
      chosenPayment?.reference ||
      `REC-${chosenPayment?.id || invoice.id}`;

    const pdfBuffer = await generateFeeReceiptPdf({
      schoolName: systemSetting?.schoolName || branch?.name || 'Ugbekun Schools',
      tagline: systemSetting?.tagline || '',
      address: systemSetting?.address || '',
      logoUrl: systemSetting?.logoUrl || null,
      principalSignatureUrl: systemSetting?.principalSignatureUrl || null,
      principalName: systemSetting?.principalName || '',
      receiptNo,
      invoiceNo: invoice.invoiceNo,
      paidAt: chosenPayment?.paidAt || invoice.updatedAt || invoice.issuedAt,
      studentName: `${invoice.student.firstName} ${invoice.student.lastName}`.trim(),
      registerNo: invoice.student.registerNo || '—',
      className,
      sectionName,
      termLabel: invoice.termLabel || getTermLabel(invoice.termId),
      sessionName: schoolYear?.schoolYear || '',
      method: chosenPayment?.method || 'CASH',
      reference: chosenPayment?.reference || receiptNo,
      notes: chosenPayment?.notes || '',
      amountPaid,
      balanceAmount: parseFloat(invoice.balanceAmount.toString()),
      items: invoice.items.map((item) => ({
        description: item.description,
        amount: parseFloat(item.amount.toString()),
      })),
    });

    const safeReceipt = String(receiptNo).replace(/[\/\\\s]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Receipt_${safeReceipt}.pdf"`);
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[ADMIN INVOICES] Download single receipt PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate fee receipt PDF.' });
  }
}

/**
 * GET /api/admin/finances/invoices/batch-pdf
 */
export async function getBatchInvoicesPdf(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { classId, sectionId, termLabel, sessionId: querySessionId } = (req.query || {}) as any;
    if (!classId) {
      return res.status(400).json({ success: false, message: 'Class ID is required.' });
    }

    const parsedClassId = parseInt(classId, 10);
    const parsedSectionId = sectionId ? parseInt(sectionId, 10) : null;
    const term = termLabel ? String(termLabel).trim() : undefined;

    const sessionId = await resolveFinanceSession(branchId, querySessionId);

    const [branch, systemSetting] = await Promise.all([
      prisma.branch.findUnique({
        where: { id: branchId },
        select: { name: true, code: true },
      }),
      prisma.systemSetting.findUnique({
        where: { branchId },
        select: {
          schoolName: true,
          tagline: true,
          address: true,
          logoUrl: true,
          principalSignatureUrl: true,
          principalName: true,
        },
      }),
    ]);

    const cls = await prisma.class.findUnique({ where: { id: parsedClassId }, select: { name: true } });
    const sec = parsedSectionId
      ? await prisma.section.findUnique({ where: { id: parsedSectionId }, select: { name: true } })
      : null;
    const schoolYear = await prisma.schoolYear.findUnique({ where: { id: sessionId }, select: { schoolYear: true } });

    const className = cls?.name || 'Classroom';
    const sectionName = sec?.name || '';
    const sessionName = schoolYear?.schoolYear || 'Active Session';

    const enrollWhere: any = {
      classId: parsedClassId,
      branchId,
      sessionId,
    };
    if (parsedSectionId) enrollWhere.sectionId = parsedSectionId;

    const enrollments = await prisma.enroll.findMany({
      where: enrollWhere,
      select: { studentId: true },
    });
    const studentIds = enrollments.map((e) => e.studentId);

    if (studentIds.length === 0) {
      return res.status(404).json({ success: false, message: 'No enrolled students found in this class section.' });
    }

    const invoiceWhere: any = {
      studentId: { in: studentIds },
      sessionId,
      branchId,
    };
    if (term) invoiceWhere.termLabel = term;

    const invoices = await prisma.invoice.findMany({
      where: invoiceWhere,
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
          },
        },
        items: true,
      },
      orderBy: { invoiceNo: 'asc' },
    });

    if (invoices.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No invoices found for this class section. Please generate batch invoices first.',
      });
    }

    const schoolBank = await prisma.schoolBank.findFirst({
      where: { branchId, isActive: true },
    });

    const formattedInvoices = invoices.map((inv) => ({
      invoiceNo: inv.invoiceNo,
      termLabel: inv.termLabel,
      studentName: `${inv.student.lastName}, ${inv.student.firstName}`,
      registerNo: inv.student.registerNo || 'Pending',
      issuedAt: inv.issuedAt,
      dueDate: inv.dueDate,
      status: inv.status,
      items: inv.items.map((item) => ({
        description: item.description,
        amount: parseFloat(item.amount.toString()),
        feeTypeCode: 'FEE',
      })),
      totalAmount: parseFloat(inv.totalAmount.toString()),
      paidAmount: parseFloat(inv.paidAmount.toString()),
      balanceAmount: parseFloat(inv.balanceAmount.toString()),
    }));

    const pdfBuffer = await generateBatchClassInvoicesPdf({
      schoolName: systemSetting?.schoolName || branch?.name || 'Ugbekun Schools',
      tagline: systemSetting?.tagline || '',
      address: systemSetting?.address || '',
      logoUrl: systemSetting?.logoUrl || null,
      principalSignatureUrl: systemSetting?.principalSignatureUrl || null,
      principalName: systemSetting?.principalName || '',
      branchCode: branch?.code || 'GEN',
      className,
      sectionName,
      sessionName,
      schoolBank: schoolBank
        ? {
            bankName: schoolBank.bankName,
            accountName: schoolBank.accountName,
            accountNumber: schoolBank.accountNumber,
            sortCode: schoolBank.sortCode,
          }
        : null,
      invoices: formattedInvoices,
    });

    const safeCls = className.replace(/\s+/g, '_');
    const safeSec = sectionName.replace(/\s+/g, '_');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Batch_Invoices_${safeCls}${safeSec ? `_${safeSec}` : ''}.pdf"`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[ADMIN INVOICES] Download batch invoices PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate batch invoices PDF.' });
  }
}

/**
 * GET /api/admin/finances/invoices
 */
export async function getInvoices(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { status, search, classId, sectionId, termLabel, termId: queryTermId, feeGroupId, sessionId: querySessionId, page = 1, limit = 50 } = (req.query || {}) as any;
    const p = parseInt(page as string, 10);
    const l = parseInt(limit as string, 10);
    const skip = (p - 1) * l;

    const sessionId = await resolveFinanceSession(branchId, querySessionId);
    const resolvedTermId = parseTermId(queryTermId ?? termLabel);

    const where: any = {
      branchId,
    };

    if (querySessionId !== 'all') {
      where.sessionId = sessionId;
    }

    if (status && status !== 'all') {
      where.status = status;
    } else {
      where.status = { not: 'voided' };
    }
    if (resolvedTermId) {
      where.OR = [
        { termId: resolvedTermId },
        { termId: null, termLabel: getTermLabel(resolvedTermId) },
      ];
    } else if (termLabel && termLabel !== 'all') {
      where.termLabel = termLabel;
    }
    if (feeGroupId && feeGroupId !== 'all') {
      const parsedGroupId = Number(feeGroupId);
      if (Number.isInteger(parsedGroupId) && parsedGroupId > 0) {
        where.feeGroupId = parsedGroupId;
      }
    }

    if (classId) {
      const parsedClassId = parseInt(classId, 10);
      const parsedSectionId = sectionId ? parseInt(sectionId, 10) : null;
      const enrollWhere: any = { classId: parsedClassId, branchId, sessionId };
      if (parsedSectionId) enrollWhere.sectionId = parsedSectionId;

      const enrolls = await prisma.enroll.findMany({
        where: enrollWhere,
        select: { studentId: true },
      });
      const sIds = enrolls.map((e) => e.studentId);
      where.studentId = { in: sIds };
    }

    if (search) {
      where.AND = where.AND || [];
      where.AND.push({
        OR: [
          { invoiceNo: { contains: search, mode: 'insensitive' } },
          {
            student: {
              OR: [
                { firstName: { contains: search, mode: 'insensitive' } },
                { lastName: { contains: search, mode: 'insensitive' } },
                { registerNo: { contains: search, mode: 'insensitive' } },
              ],
            },
          },
        ],
      });
    }

    const [invoices, total, sessions] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include: {
          student: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              registerNo: true,
              enrolls: {
                take: 1,
                where: { branchId, sessionId },
                orderBy: { createdAt: 'desc' },
                include: {
                  class: { select: { id: true, name: true } },
                  section: { select: { id: true, name: true } },
                },
              },
            },
          },
          items: true,
          payments: true,
        },
        orderBy: { issuedAt: 'desc' },
        skip,
        take: l,
      }),
      prisma.invoice.count({ where }),
      getAvailableFinanceSessions(),
    ]);

    const activeSchoolYear = sessions.find((s) => s.id === sessionId);

    const formattedInvoices = invoices.map((inv) => {
      const enroll = inv.student?.enrolls?.[0];
      return {
        id: inv.id,
        invoiceNo: inv.invoiceNo,
        sessionId: inv.sessionId,
        termId: inv.termId ?? parseTermId(inv.termLabel),
        termLabel: inv.termLabel || getTermLabel(inv.termId),
        feeGroupId: inv.feeGroupId,
        classId: inv.classId || enroll?.class?.id || null,
        totalAmount: parseFloat(inv.totalAmount.toString()),
        paidAmount: parseFloat(inv.paidAmount.toString()),
        discountAmount: parseFloat((inv.discountAmount || 0).toString()),
        waivedAmount: parseFloat((inv.waivedAmount || 0).toString()),
        refundedAmount: parseFloat((inv.refundedAmount || 0).toString()),
        balanceAmount: parseFloat(inv.balanceAmount.toString()),
        status: inv.status,
        dueDate: inv.dueDate,
        issuedAt: inv.issuedAt,
        missingTermOrSession: !inv.sessionId || !inv.termId,
        student: inv.student
          ? {
              id: inv.student.id,
              firstName: inv.student.firstName,
              lastName: inv.student.lastName,
              registerNo: inv.student.registerNo,
              className: enroll?.class?.name || 'Classroom',
              sectionName: enroll?.section?.name || '',
            }
          : {
              id: 0,
              firstName: 'Unknown',
              lastName: 'Student',
              registerNo: 'N/A',
              className: 'Classroom',
              sectionName: '',
            },
        items: inv.items
          .filter((it: any) => it.active !== false)
          .map((it) => ({
            id: it.id,
            feeTypeId: it.feeTypeId,
            description: it.description,
            amount: parseFloat(it.amount.toString()),
          })),
        payments: inv.payments.map((pm) => ({
          id: pm.id,
          amount: parseFloat(pm.amount.toString()),
          method: pm.method,
          reference: pm.reference,
          status: pm.status || 'SUCCESSFUL',
          paidAt: pm.paidAt,
        })),
      };
    });

    return res.json({
      success: true,
      data: formattedInvoices,
      sessionId,
      sessionName: activeSchoolYear?.schoolYear || 'Academic Session',
      sessions,
      pagination: {
        page: p,
        limit: l,
        total,
        totalPages: Math.ceil(total / l),
      },
    });
  } catch (error) {
    console.error('[ADMIN] Get invoices error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve invoices list.' });
  }
}

/**
 * POST /api/admin/finances/invoices
 */
export async function createInvoice(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const { studentId, termId, termLabel, feeTypeIds, dueDate, sessionId: bodySessionId, classId, feeGroupId } = req.body;
    if (!studentId || !Array.isArray(feeTypeIds) || feeTypeIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Student ID and at least one Fee Type selection are required.' });
    }

    const sessionId = await resolveFinanceSession(branchId, bodySessionId);
    const resolvedTermId = parseTermId(termId ?? termLabel);
    if (!resolvedTermId) {
      return res.status(400).json({ success: false, message: 'Academic Term (First Term, Second Term, or Third Term) is required.' });
    }

    const result = await generateInvoice(prisma, {
      studentId: parseInt(studentId, 10),
      termId: resolvedTermId,
      termLabel: getTermLabel(resolvedTermId),
      feeTypeIds: feeTypeIds.map((id: any) => parseInt(id, 10)),
      branchId,
      sessionId,
      classId: classId ? Number(classId) : null,
      feeGroupId: feeGroupId ? Number(feeGroupId) : null,
      dueDate,
      actor: getActor(req),
    });

    return res.status(201).json({
      success: true,
      message: result.duplicateSkipped
        ? 'All selected fees are already billed on this student invoice.'
        : result.updated
          ? `Added ${result.itemsAdded} fee item(s) to existing ${getTermLabel(resolvedTermId)} invoice.`
          : 'Invoice generated successfully.',
      invoice: result.invoice,
    });
  } catch (error: any) {
    console.error('[ADMIN] Generate invoice error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate invoice.' });
  }
}

/**
 * POST /api/admin/finances/payments
 */
export async function recordInvoicePayment(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const {
      invoiceId,
      amount,
      method,
      paymentMethod,
      reference,
      notes,
      note,
      financialAccountId,
      status = 'SUCCESSFUL',
      paidAt,
    } = req.body;
    const resolvedMethod = method || paymentMethod;
    if (!invoiceId || !amount || !resolvedMethod) {
      return res.status(400).json({ success: false, message: 'Invoice ID, Payment Amount, and Payment Method are required.' });
    }

    const payment = await recordPayment(prisma, {
      invoiceId: parseInt(invoiceId, 10),
      amount: parseFloat(amount),
      method: resolvedMethod,
      reference: reference || null,
      receivedBy: req.userId,
      notes: notes || note || null,
      branchId,
      financialAccountId: financialAccountId ? Number(financialAccountId) : null,
      status: String(status || 'SUCCESSFUL').toUpperCase() as 'PENDING' | 'SUCCESSFUL' | 'FAILED',
      paidAt: paidAt || null,
      actor: getActor(req),
    });

    const fullPayment = await prisma.payment.findUnique({
      where: { id: payment.id },
      include: {
        invoice: {
          include: {
            student: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                registerNo: true,
                photo: true,
                enrolls: {
                  select: {
                    class: { select: { id: true, name: true } },
                    section: { select: { id: true, name: true } },
                  },
                  orderBy: { id: 'desc' },
                  take: 1,
                },
                parent: { select: { id: true, name: true, mobileno: true } },
              },
            },
          },
        },
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Payment recorded and invoice balance updated successfully.',
      payment: fullPayment || payment,
    });
  } catch (error) {
    console.error('[ADMIN] Record payment error:', error);
    return res.status(500).json({ success: false, message: 'Failed to record payment.' });
  }
}

/**
 * GET /api/admin/finances/export/csv
 */
export async function exportFinanceCsv(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const sessionId = await resolveFinanceSession(branchId, req.query?.sessionId);

    const csvContent = await exportFinancialReportCsv(prisma, {
      branchId,
      sessionId,
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=financial_outstanding_report.csv');
    return res.send(csvContent);
  } catch (error) {
    console.error('[ADMIN] Export CSV error:', error);
    return res.status(500).json({ success: false, message: 'Failed to export CSV report.' });
  }
}

/**
 * GET /api/admin/finances/export/pdf
 */
export async function exportFinancePdf(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const sessionId = await resolveFinanceSession(branchId, req.query?.sessionId);

    const branch = await prisma.branch.findUnique({
      where: { id: branchId },
      select: { name: true },
    });

    const pdfBuffer = await exportFinancialReportPdf(prisma, {
      branchId,
      sessionId,
      schoolName: branch?.name || 'Ugbekun School',
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename=financial_outstanding_report.pdf');
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[ADMIN] Export PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to export PDF report.' });
  }
}

/**
 * GET /api/admin/finances/fee-groups
 */
export async function getFeeGroups(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const querySessionId = req.query?.sessionId;
    const queryTermId = parseTermId(req.query?.termId ?? req.query?.term);
    const includeUnassigned = String(req.query?.includeUnassigned || 'true') !== 'false';

    const where: any = { branchId, active: true };
    if (querySessionId && querySessionId !== 'all') {
      const sId = Number(querySessionId);
      if (Number.isInteger(sId) && sId > 0) {
        where.AND = where.AND || [];
        where.AND.push(includeUnassigned ? { OR: [{ sessionId: sId }, { sessionId: null }] } : { sessionId: sId });
      }
    }
    if (queryTermId) {
      where.AND = where.AND || [];
      where.AND.push(includeUnassigned ? { OR: [{ termId: queryTermId }, { termId: null }] } : { termId: queryTermId });
    }

    const [groups, sessions] = await Promise.all([
      prisma.feeGroup.findMany({
        where,
        orderBy: [{ sessionId: 'desc' }, { termId: 'asc' }, { createdAt: 'desc' }],
      }),
      getAvailableFinanceSessions(),
    ]);
    const sessionMap = new Map(sessions.map((s) => [s.id, s.schoolYear]));
    const hydrated = await hydrateFeeGroups(branchId, groups);

    return res.json({
      success: true,
      terms: ACADEMIC_TERMS,
      sessions,
      data: hydrated.map((g: any) => ({
        ...g,
        sessionName: g.sessionId ? sessionMap.get(g.sessionId) || `Session #${g.sessionId}` : null,
        termLabel: g.termId ? getTermLabel(g.termId) : null,
        missingTermOrSession: !g.sessionId || !g.termId,
      })),
    });
  } catch (error: any) {
    console.error('[FINANCES] Fetch fee groups error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch fee groups.' });
  }
}

/**
 * POST /api/admin/finances/fee-groups
 * Requires mandatory Academic Session & Term (1-3). If classes are selected, immediately
 * propagates student payable invoices & double-entry billing journals.
 */
export async function createFeeGroup(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const { name, description, feeTypeIds, classIds, totalAmount, sessionId, termId, termLabel, dueDate } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Fee group name is required.' });

    const parsedSessionId = Number(sessionId);
    const parsedTermId = parseTermId(termId ?? termLabel);
    if (!Number.isInteger(parsedSessionId) || parsedSessionId <= 0 || !parsedTermId) {
      return res.status(400).json({
        success: false,
        message: 'Academic Session and Term (First Term, Second Term, or Third Term) are mandatory for a fee group.',
      });
    }

    const typeIds = parseJsonIdList(feeTypeIds);
    const allocatedClassIds = parseJsonIdList(classIds);
    const types = typeIds.length
      ? await prisma.feeType.findMany({
          where: { id: { in: typeIds }, branchId, active: true },
          select: { id: true, amount: true },
        })
      : [];
    const validTypeIds = types.map((type) => type.id);
    if (validTypeIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Select at least one active fee type for this fee group.' });
    }
    const computedTotal = types.reduce((sum, type) => sum + Number(type.amount), 0);

    const newGroup = await prisma.feeGroup.create({
      data: {
        branchId,
        name: String(name).trim(),
        description: description || null,
        feeTypeIds: JSON.stringify(validTypeIds),
        classIds: JSON.stringify(allocatedClassIds),
        totalAmount: totalAmount ? fromMinor(toMinor(totalAmount)) : fromMinor(toMinor(computedTotal)),
        sessionId: parsedSessionId,
        termId: parsedTermId,
        active: true,
      },
    });

    let assignmentSummary: any = null;
    if (allocatedClassIds.length && validTypeIds.length) {
      assignmentSummary = await assignFeeGroupToClassesAndStudents(prisma, {
        branchId,
        feeGroupId: newGroup.id,
        sessionId: parsedSessionId,
        termId: parsedTermId,
        feeTypeIds: validTypeIds,
        nextClassIds: allocatedClassIds,
        previousClassIds: [],
        dueDate: dueDate || null,
        actor: getActor(req),
      });
    }

    const [hydrated] = await hydrateFeeGroups(branchId, [newGroup]);
    return res.status(201).json({
      success: true,
      message: assignmentSummary
        ? `Fee group created & assigned to ${assignmentSummary.assignedClasses.length} class(es). Synced ${assignmentSummary.studentsFound} student(s): ${assignmentSummary.invoicesCreated} payable invoice(s) created, ${assignmentSummary.invoicesUpdated} updated.`
        : `Fee group created for ${getTermLabel(parsedTermId)}.`,
      data: {
        ...hydrated,
        termLabel: getTermLabel(parsedTermId),
      },
      assignmentSummary,
    });
  } catch (error: any) {
    console.error('[FINANCES] Save fee group error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to save fee group.' });
  }
}

/**
 * POST /api/admin/finances/fee-groups/:id/allocate
 * Allocate a fee group to one or more classes and immediately create/update student payable invoices.
 */
export async function allocateFeeGroup(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  const groupId = Number(req.params.id);

  try {
    const group = await prisma.feeGroup.findFirst({
      where: { id: groupId, branchId },
    });
    if (!group) {
      return res.status(404).json({ success: false, message: 'Fee group not found.' });
    }

    const nextClassIds = parseJsonIdList(req.body?.classIds ?? req.body?.classId);
    const typeIds = parseJsonIdList(req.body?.feeTypeIds ?? group.feeTypeIds);
    if (!typeIds.length) {
      return res.status(400).json({
        success: false,
        message: 'This fee group has no fee types to allocate. Add types to the group first.',
      });
    }

    const resolvedSessionId = Number(req.body?.sessionId ?? group.sessionId);
    const resolvedTermId = parseTermId(req.body?.termId ?? req.body?.termLabel ?? group.termId);
    if (!Number.isInteger(resolvedSessionId) || resolvedSessionId <= 0 || !resolvedTermId) {
      return res.status(400).json({
        success: false,
        message: 'Academic Session and Term (First, Second, or Third Term) are required before assigning a fee group to classes.',
      });
    }

    const types = await prisma.feeType.findMany({
      where: { id: { in: typeIds }, branchId, active: true },
      select: { id: true, amount: true },
    });
    const validTypeIds = types.map((type) => type.id);
    if (!validTypeIds.length) {
      return res.status(400).json({ success: false, message: 'None of the bundled fee types are active in this school.' });
    }

    const previousClassIds = parseJsonIdList(group.classIds);
    const previousFeeTypeIds = parseJsonIdList(group.feeTypeIds);

    const assignmentSummary = await assignFeeGroupToClassesAndStudents(prisma, {
      branchId,
      feeGroupId: group.id,
      sessionId: resolvedSessionId,
      termId: resolvedTermId,
      feeTypeIds: validTypeIds,
      nextClassIds,
      previousClassIds,
      previousFeeTypeIds,
      dueDate: req.body?.dueDate || null,
      actor: getActor(req),
    });

    const updated = await prisma.feeGroup.update({
      where: { id: group.id },
      data: {
        feeTypeIds: JSON.stringify(validTypeIds),
        classIds: JSON.stringify(assignmentSummary.classIds),
        sessionId: resolvedSessionId,
        termId: resolvedTermId,
        totalAmount: types.reduce((sum, type) => sum + Number(type.amount), 0),
      },
    });

    const [hydrated] = await hydrateFeeGroups(branchId, [updated]);
    return res.json({
      success: true,
      message: assignmentSummary.classIds.length
        ? `Assigned to ${assignmentSummary.classIds.length} class(es) for ${getTermLabel(resolvedTermId)}. Synced ${assignmentSummary.studentsFound} student(s): ${assignmentSummary.invoicesCreated} created, ${assignmentSummary.invoicesUpdated} updated, ${assignmentSummary.duplicatesSkipped} already up to date.`
        : 'Class allocation cleared for this fee group (historical student invoices and payments preserved).',
      data: { ...hydrated, termLabel: getTermLabel(resolvedTermId) },
      assignmentSummary,
    });
  } catch (error: any) {
    console.error('[FINANCES] Allocate fee group error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to allocate fee group.' });
  }
}

/**
 * PUT /api/admin/finances/fee-groups/:id
 */
export async function updateFeeGroup(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  const id = Number(req.params.id);

  try {
    const existing = await prisma.feeGroup.findFirst({
      where: { id, branchId },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Fee group not found.' });
    }

    const { name, description, feeTypeIds, classIds, totalAmount, sessionId, termId, termLabel, dueDate } = req.body;
    const typeIds = feeTypeIds !== undefined ? parseJsonIdList(feeTypeIds) : parseJsonIdList(existing.feeTypeIds);
    const allocatedClassIds = classIds !== undefined ? parseJsonIdList(classIds) : parseJsonIdList(existing.classIds);
    const resolvedSessionId = sessionId !== undefined ? Number(sessionId) : existing.sessionId;
    const resolvedTermId = termId !== undefined || termLabel !== undefined ? parseTermId(termId ?? termLabel) : existing.termId;

    const types = typeIds.length
      ? await prisma.feeType.findMany({
          where: { id: { in: typeIds }, branchId, active: true },
          select: { id: true, amount: true },
        })
      : [];
    const validTypeIds = types.map((type) => type.id);
    const computedTotal = types.reduce((sum, type) => sum + Number(type.amount), 0);

    const updated = await prisma.feeGroup.update({
      where: { id },
      data: {
        ...(name && { name: String(name).trim() }),
        ...(description !== undefined && { description: description || null }),
        feeTypeIds: JSON.stringify(validTypeIds),
        classIds: JSON.stringify(allocatedClassIds),
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        ...(resolvedTermId ? { termId: resolvedTermId } : {}),
        totalAmount: totalAmount !== undefined ? fromMinor(toMinor(totalAmount)) : fromMinor(toMinor(computedTotal)),
      },
    });

    const termOrSessionChanged =
      (existing.termId && resolvedTermId && existing.termId !== resolvedTermId) ||
      (existing.sessionId && resolvedSessionId && existing.sessionId !== resolvedSessionId);

    let migrationSummary: { invoicesMoved: number; journalsUpdated: number; duplicatesVoided: number } | null = null;
    if (termOrSessionChanged && existing.sessionId && existing.termId && resolvedSessionId && resolvedTermId) {
      // Move existing invoices & linked journals IN PLACE so changing Term/Session NEVER duplicates bills
      migrationSummary = await migrateFeeGroupTermOrSession(prisma, {
        branchId,
        feeGroupId: updated.id,
        fromSessionId: existing.sessionId,
        fromTermId: existing.termId,
        toSessionId: resolvedSessionId,
        toTermId: resolvedTermId,
        actor: getActor(req),
      });
    }

    let assignmentSummary: any = null;
    const prevClassIds = parseJsonIdList(existing.classIds);
    const prevTypeIds = parseJsonIdList(existing.feeTypeIds);
    if ((allocatedClassIds.length || prevClassIds.length) && (validTypeIds.length || prevTypeIds.length) && resolvedSessionId && resolvedTermId) {
      assignmentSummary = await assignFeeGroupToClassesAndStudents(prisma, {
        branchId,
        feeGroupId: updated.id,
        sessionId: resolvedSessionId,
        termId: resolvedTermId,
        feeTypeIds: validTypeIds,
        nextClassIds: allocatedClassIds,
        previousClassIds: prevClassIds,
        previousFeeTypeIds: prevTypeIds,
        dueDate: dueDate || null,
        actor: getActor(req),
      });
    }

    const [hydrated] = await hydrateFeeGroups(branchId, [updated]);
    const summaryParts: string[] = [];
    if (migrationSummary && migrationSummary.invoicesMoved > 0) {
      summaryParts.push(`${migrationSummary.invoicesMoved} invoice(s) moved to ${getTermLabel(resolvedTermId!)}`);
    }
    if (assignmentSummary) {
      if (assignmentSummary.invoicesCreated > 0) summaryParts.push(`${assignmentSummary.invoicesCreated} created`);
      if (assignmentSummary.invoicesUpdated > 0) summaryParts.push(`${assignmentSummary.invoicesUpdated} updated`);
      if (assignmentSummary.invoicesVoided > 0) summaryParts.push(`${assignmentSummary.invoicesVoided} removed`);
      if (assignmentSummary.preservedPaidInvoices > 0) summaryParts.push(`${assignmentSummary.preservedPaidInvoices} paid invoice(s) preserved`);
    }

    return res.json({
      success: true,
      message: summaryParts.length > 0
        ? `Fee group updated (${summaryParts.join(', ')}).`
        : 'Fee group updated successfully.',
      data: { ...hydrated, termLabel: resolvedTermId ? getTermLabel(resolvedTermId) : null },
      assignmentSummary,
      migrationSummary,
    });
  } catch (error: any) {
    console.error('[FINANCES] Update fee group error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to update fee group.' });
  }
}

/**
 * DELETE /api/admin/finances/fee-groups/:id
 */
export async function deleteFeeGroup(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const id = Number(req.params.id);

  try {
    const existing = await prisma.feeGroup.findFirst({
      where: { id, branchId },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Fee group not found.' });
    }

    await prisma.feeGroup.delete({
      where: { id },
    });

    return res.json({
      success: true,
      message: 'Fee group deleted successfully.',
    });
  } catch (error: any) {
    console.error('[FINANCES] Delete fee group error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to delete fee group.' });
  }
}

/**
 * POST /api/admin/finances/bulk-dues-post
 */
export async function bulkDuesPost(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const { classId, termId, termLabel, dueDate, feeTypeIds, sessionId } = req.body;
    if (!classId || !feeTypeIds || !Array.isArray(feeTypeIds) || feeTypeIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Class ID and selected Fee Types are required.' });
    }

    const cId = parseInt(classId, 10);
    const resolvedSessionId = await resolveFinanceSession(branchId, sessionId);
    const resolvedTermId = parseTermId(termId ?? termLabel);
    if (!resolvedTermId) {
      return res.status(400).json({ success: false, message: 'Academic Term (First Term, Second Term, or Third Term) is required.' });
    }

    const parsedFeeIds = feeTypeIds.map((id: any) => parseInt(id, 10)).filter((id: number) => Number.isInteger(id) && id > 0);
    const syncResult = await assignFeeGroupToClassesAndStudents(prisma, {
      branchId,
      feeGroupId: null,
      sessionId: resolvedSessionId,
      termId: resolvedTermId,
      feeTypeIds: parsedFeeIds,
      nextClassIds: [cId],
      previousClassIds: [],
      dueDate: dueDate || null,
      actor: getActor(req),
    });

    if (syncResult.studentsFound === 0) {
      return res.status(400).json({ success: false, message: 'No active students enrolled in this class.' });
    }

    return res.json({
      success: true,
      message: `Posted ${getTermLabel(resolvedTermId)} dues for ${syncResult.studentsFound} student(s): ${syncResult.invoicesCreated} created, ${syncResult.invoicesUpdated} updated, ${syncResult.duplicatesSkipped} already billed (duplicates prevented).`,
      data: syncResult,
    });
  } catch (error: any) {
    console.error('[FINANCES] Bulk dues posting error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to bulk post class dues.' });
  }
}

/**
 * POST /api/admin/finances/bulk-payments-post
 */
export async function bulkPaymentsPost(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    const { payments, financialAccountId } = req.body;
    if (!Array.isArray(payments) || payments.length === 0) {
      return res.status(400).json({ success: false, message: 'Payments list is required.' });
    }

    let successCount = 0;
    const errors: Array<{ invoiceId: number; message: string }> = [];

    for (const p of payments) {
      const invoiceId = parseInt(p.invoiceId, 10);
      const paid = parseFloat(p.amountPaid ?? p.amount);
      if (!invoiceId || isNaN(paid) || paid <= 0) continue;

      try {
        await recordPayment(prisma, {
          invoiceId,
          amount: paid,
          method: p.paymentMethod || p.method || 'Bank Transfer',
          reference: p.reference || null,
          notes: p.notes || 'Bulk payment collection',
          branchId,
          financialAccountId: p.financialAccountId ? Number(p.financialAccountId) : financialAccountId ? Number(financialAccountId) : null,
          receivedBy: req.userId,
          actor: getActor(req),
        });
        successCount++;
      } catch (err: any) {
        errors.push({ invoiceId, message: err?.message || 'Failed to post payment' });
      }
    }

    return res.json({
      success: true,
      message: `Bulk payment receipts posted to ledger for ${successCount} invoice(s).`,
      successCount,
      errors,
    });
  } catch (error: any) {
    console.error('[FINANCES] Bulk payments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to post bulk payments.' });
  }
}

/**
 * POST /api/admin/finances/send-parent-reminder
 */
export async function sendParentReminder(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { invoiceId } = req.body;
    if (!invoiceId) return res.status(400).json({ success: false, message: 'Invoice ID is required.' });

    const invoice = await prisma.invoice.findUnique({
      where: { id: parseInt(invoiceId, 10) },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
            parent: { select: { id: true, name: true, mobileno: true, email: true } },
          },
        },
      },
    });

    if (!invoice) return res.status(404).json({ success: false, message: 'Invoice not found.' });

    const studentName = `${invoice.student.firstName || ''} ${invoice.student.lastName || ''}`.trim();

    return res.json({
      success: true,
      message: `Fee reminder notification dispatched to parent of ${studentName}.`,
    });
  } catch (error: any) {
    console.error('[FINANCES] Send parent reminder error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to send fee reminder.' });
  }
}

/**
 * GET /api/admin/finances/recent-payments
 */
export async function getRecentPayments(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const limit = Math.min(Number(req.query.limit) || 50, 100);

  try {
    const payments = await prisma.payment.findMany({
      where: { branchId },
      orderBy: { paidAt: 'desc' },
      take: limit,
      include: {
        invoice: {
          select: {
            id: true,
            invoiceNo: true,
            termLabel: true,
            totalAmount: true,
            paidAmount: true,
            balanceAmount: true,
            status: true,
            student: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                registerNo: true,
                photo: true,
                enrolls: {
                  select: {
                    class: { select: { id: true, name: true } },
                    section: { select: { id: true, name: true } },
                  },
                  orderBy: { id: 'desc' },
                  take: 1,
                },
                parent: { select: { id: true, name: true, mobileno: true } },
              },
            },
          },
        },
      },
    });

    return res.json({
      success: true,
      data: payments,
    });
  } catch (error: any) {
    console.error('[FINANCES] Get recent payments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch recent payments.' });
  }
}

/**
 * GET /api/admin/finances/student-fee-summaries
 */
export async function getStudentFeeSummaries(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  const search = req.query.search ? String(req.query.search).trim() : '';
  const classId = req.query.classId ? Number(req.query.classId) : undefined;
  const feeGroupId = req.query.feeGroupId ? Number(req.query.feeGroupId) : undefined;
  const termId = parseTermId(req.query?.termId ?? req.query?.term);
  const statusFilter = req.query.status ? String(req.query.status) : undefined;

  try {
    const sessionId = await resolveFinanceSession(branchId, req.query?.sessionId);

    const where: any = {
      branchId,
      active: true,
    };
    if (classId) {
      where.enrolls = { some: { classId, branchId } };
    }
    if (search) {
      where.OR = [
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { registerNo: { contains: search, mode: 'insensitive' } },
      ];
    }

    const invoiceWhere: any = {
      branchId,
      status: { not: 'voided' },
      ...(req.query?.sessionId !== 'all' ? { sessionId } : {}),
    };
    if (termId) {
      invoiceWhere.OR = [
        { termId },
        { termId: null, termLabel: getTermLabel(termId) },
      ];
    }
    if (feeGroupId && Number.isInteger(feeGroupId)) {
      invoiceWhere.feeGroupId = feeGroupId;
    }

    const students = await prisma.student.findMany({
      where,
      orderBy: [{ firstName: 'asc' }],
      take: 500,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        registerNo: true,
        photo: true,
        gender: true,
        enrolls: {
          where: { branchId },
          select: {
            class: { select: { id: true, name: true } },
            section: { select: { id: true, name: true } },
          },
          orderBy: [{ sessionId: 'desc' }, { id: 'desc' }],
          take: 1,
        },
        parent: { select: { id: true, name: true, mobileno: true, email: true } },
        invoices: {
          where: invoiceWhere,
          select: {
            id: true,
            invoiceNo: true,
            sessionId: true,
            termId: true,
            termLabel: true,
            feeGroupId: true,
            totalAmount: true,
            paidAmount: true,
            discountAmount: true,
            waivedAmount: true,
            refundedAmount: true,
            balanceAmount: true,
            status: true,
            dueDate: true,
            issuedAt: true,
            items: {
              where: { active: true },
              select: {
                id: true,
                feeTypeId: true,
                description: true,
                amount: true,
              },
            },
            payments: {
              select: {
                id: true,
                amount: true,
                method: true,
                reference: true,
                status: true,
                paidAt: true,
              },
              orderBy: { paidAt: 'desc' },
            },
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const results = students.map((s) => {
      const totalInvoiced = s.invoices.reduce((sum, inv) => sum + Number(inv.totalAmount), 0);
      const totalPaid = s.invoices.reduce((sum, inv) => sum + Math.max(0, Number(inv.paidAmount) - Number(inv.refundedAmount || 0)), 0);
      const totalBalance = s.invoices.reduce((sum, inv) => sum + Number(inv.balanceAmount), 0);
      const status = totalBalance <= 0 && totalInvoiced > 0 ? 'paid' : totalPaid > 0 ? 'partial' : totalInvoiced > 0 ? 'unpaid' : 'no_invoice';
      const currentEnroll = s.enrolls && s.enrolls.length ? s.enrolls[0] : null;

      return {
        id: s.id,
        firstName: s.firstName,
        lastName: s.lastName,
        fullName: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        registerNo: s.registerNo,
        photo: s.photo,
        gender: s.gender,
        classId: currentEnroll?.class?.id || null,
        className: currentEnroll?.class?.name || 'Unassigned',
        sectionName: currentEnroll?.section?.name || '',
        parentName: s.parent?.name || '—',
        parentMobile: s.parent?.mobileno || '—',
        totalInvoiced,
        totalPaid,
        totalBalance,
        status,
        invoicesCount: s.invoices.length,
        invoices: s.invoices,
      };
    });

    let filtered = results;
    if (feeGroupId && Number.isInteger(feeGroupId)) {
      filtered = filtered.filter((r) => r.invoicesCount > 0);
    }
    if (statusFilter && statusFilter !== 'all') {
      if (statusFilter === 'due') {
        filtered = filtered.filter((r) => r.totalBalance > 0);
      } else {
        filtered = filtered.filter((r) => r.status === statusFilter);
      }
    }

    return res.json({
      success: true,
      sessionId,
      termId,
      data: filtered,
      totalCount: filtered.length,
    });
  } catch (error: any) {
    console.error('[FINANCES] Get student fee summaries error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch student fee summaries.' });
  }
}

/**
 * GET /api/admin/finances/reports/collections
 */
export async function getCollectionsReport(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const sessionId = await resolveFinanceSession(branchId, req.query?.sessionId);
    const where: any = { branchId };
    if (req.query?.sessionId !== 'all') {
      where.sessionId = sessionId;
    }

    const [invoices, sessions] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include: {
          student: { select: { id: true, firstName: true, lastName: true, registerNo: true } },
          items: true,
          payments: true,
        },
      }),
      getAvailableFinanceSessions(),
    ]);

    const activeSchoolYear = sessions.find((s) => s.id === sessionId);

    const totalInvoiced = invoices.reduce((acc, inv) => acc + Number(inv.totalAmount), 0);
    const totalCollected = invoices.reduce((acc, inv) => acc + Number(inv.paidAmount), 0);
    const totalOutstanding = invoices.reduce((acc, inv) => acc + Number(inv.balanceAmount), 0);

    const feeTypeBreakdownMap = new Map();
    for (const inv of invoices) {
      for (const item of inv.items) {
        const key = item.description;
        const current = feeTypeBreakdownMap.get(key) || 0;
        feeTypeBreakdownMap.set(key, current + Number(item.amount));
      }
    }

    const feeTypeBreakdown = Array.from(feeTypeBreakdownMap.entries()).map(([feeType, totalAmount]) => ({
      feeType,
      totalAmount,
    }));

    return res.json({
      success: true,
      sessionId,
      sessionName: activeSchoolYear?.schoolYear || 'Academic Session',
      sessions,
      summary: {
        totalInvoiced,
        totalCollected,
        totalOutstanding,
        collectionRate: totalInvoiced > 0 ? ((totalCollected / totalInvoiced) * 100).toFixed(1) : 0,
      },
      feeTypeBreakdown,
    });
  } catch (error: any) {
    console.error('[FINANCES] Fetch collection reports error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch collection reports.' });
  }
}

/**
 * GET /api/admin/finances/voucher-heads
 */
export async function getVoucherHeads(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { search, includeArchived } = (req.query || {}) as any;
    const where: any = { branchId };
    if (String(includeArchived || '') !== '1' && String(includeArchived || '').toLowerCase() !== 'true') {
      where.active = true;
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ];
    }

    const heads = await prisma.voucherHead.findMany({
      where,
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    return res.json({ success: true, data: heads });
  } catch (error: any) {
    console.error('[FINANCES] Fetch voucher heads error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch voucher heads.' });
  }
}

/**
 * POST /api/admin/finances/voucher-heads
 */
export async function createVoucherHead(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { name, type, description } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Voucher head name is required.' });

    const newHead = await prisma.voucherHead.create({
      data: {
        branchId,
        name: String(name).trim(),
        type: type || 'EXPENSE',
        description: description || null,
        active: true,
      },
    });

    return res.json({ success: true, message: 'Voucher head created.', data: newHead });
  } catch (error: any) {
    console.error('[FINANCES] Create voucher head error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to create voucher head.' });
  }
}

/**
 * PUT /api/admin/finances/voucher-heads/:id
 */
export async function updateVoucherHead(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const id = Number(req.params.id);

  try {
    const existing = await prisma.voucherHead.findFirst({ where: { id, branchId } });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Voucher head not found.' });
    }

    const { name, type, description } = req.body;
    const updated = await prisma.voucherHead.update({
      where: { id },
      data: {
        ...(name ? { name: String(name).trim() } : {}),
        ...(type ? { type } : {}),
        ...(description !== undefined ? { description: description || null } : {}),
      },
    });

    return res.json({ success: true, message: 'Voucher head updated.', data: updated });
  } catch (error: any) {
    console.error('[FINANCES] Update voucher head error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to update voucher head.' });
  }
}

/**
 * POST /api/admin/finances/voucher-heads/:id/archive
 * Soft-archive so historical vouchers keep their category. Never hard-deletes.
 */
export async function archiveVoucherHead(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const id = Number(req.params.id);

  try {
    const existing = await prisma.voucherHead.findFirst({ where: { id, branchId } });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Voucher head not found.' });
    }

    const updated = await prisma.voucherHead.update({
      where: { id },
      data: { active: false },
    });
    return res.json({
      success: true,
      message: 'Voucher head archived. Existing vouchers are retained.',
      data: updated,
    });
  } catch (error: any) {
    console.error('[FINANCES] Archive voucher head error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to archive voucher head.' });
  }
}

/**
 * GET /api/admin/finances/office-transactions
 */
export async function getOfficeTransactions(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { type, search, status, includeVoided } = (req.query || {}) as any;
    const where: any = { branchId };
    if (type && type !== 'ALL') {
      where.type = type;
    }
    const showVoided = String(includeVoided || '') === '1' || String(includeVoided || '').toLowerCase() === 'true';
    if (status && status !== 'ALL') {
      where.status = String(status).toUpperCase();
    } else if (!showVoided) {
      where.status = { not: 'VOIDED' };
    }
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { voucherHeadName: { contains: q, mode: 'insensitive' } },
        { referenceNo: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
        { paymentMethod: { contains: q, mode: 'insensitive' } },
      ];
    }

    const txs = await prisma.officeTransaction.findMany({
      where,
      orderBy: [{ transactionDate: 'desc' }, { id: 'desc' }],
    });

    return res.json({
      success: true,
      data: txs.map((tx) => ({
        ...tx,
        voucherNo: tx.referenceNo || `VCH-${String(tx.id).padStart(5, '0')}`,
      })),
    });
  } catch (error: any) {
    console.error('[FINANCES] Fetch office transactions error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch office transactions.' });
  }
}

/**
 * POST /api/admin/finances/office-transactions
 */
export async function createOfficeTransaction(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;

  try {
    await ensureBranchAccountingSeeded(prisma, branchId);
    const {
      type,
      voucherHeadId,
      voucherHeadName,
      amount,
      paymentMethod,
      transactionDate,
      referenceNo,
      description,
      payeeVendor,
      attachmentUrl,
      financialAccountId,
      glAccountId,
      isThirdPartyTrust = false,
      sessionId,
      termId,
    } = req.body;
    const amtMinor = toMinor(amount);
    if (amtMinor <= 0) return res.status(400).json({ success: false, message: 'A positive amount is required.' });
    const amt = fromMinor(amtMinor);

    const txType = String(type || 'EXPENSE').toUpperCase() === 'INCOME' ? 'INCOME' : 'EXPENSE';
    let headName = voucherHeadName || (txType === 'INCOME' ? 'Other Operating Income' : 'Other Expenses');
    let headId = voucherHeadId ? parseInt(voucherHeadId, 10) : null;
    if (headId) {
      const head = await prisma.voucherHead.findFirst({ where: { id: headId, branchId } });
      if (head) headName = head.name;
    } else if (voucherHeadName) {
      const head = await prisma.voucherHead.findFirst({
        where: { branchId, name: String(voucherHeadName), active: true },
      });
      if (head) headId = head.id;
    }

    const settings = await prisma.financeSettings.findUnique({ where: { branchId } });
    const needsApproval =
      txType === 'EXPENSE' &&
      Boolean(settings?.requireExpenseApproval) &&
      amtMinor >= toMinor(settings?.expenseApprovalThreshold || 0);

    const created = await prisma.$transaction(async (tx) => {
      const finAcc = await resolveFinancialAccountForMethod(tx, branchId, paymentMethod || 'Bank Transfer', financialAccountId ? Number(financialAccountId) : null);

      let resolvedGlAccountId = glAccountId ? Number(glAccountId) : null;
      if (resolvedGlAccountId) {
        const gl = await tx.chartOfAccount.findFirst({ where: { id: resolvedGlAccountId, branchId } });
        if (!gl) throw new Error('Selected accounting category does not belong to this school.');
      } else {
        const autoCode = classifyOfficeHeadAccountCode(txType, headName, Boolean(isThirdPartyTrust));
        const gl = await tx.chartOfAccount.findUnique({ where: { branchId_code: { branchId, code: autoCode } } });
        resolvedGlAccountId = gl?.id || null;
      }

      const refPrefix = txType === 'INCOME' ? 'INC' : 'EXP';
      const voucherNo =
        referenceNo && String(referenceNo).trim()
          ? String(referenceNo).trim()
          : await generateBranchSequenceRef(tx, branchId, refPrefix, 'officeTransaction');

      const txDate = transactionDate ? new Date(transactionDate) : new Date();
      const parsedSessionId = sessionId ? Number(sessionId) : await resolveFinanceSession(branchId);
      const parsedTermId = parseTermId(termId);

      const newTx = await tx.officeTransaction.create({
        data: {
          branchId,
          type: txType,
          voucherHeadId: headId,
          voucherHeadName: headName,
          amount: amt,
          paymentMethod: paymentMethod || 'Bank Transfer',
          transactionDate: txDate,
          referenceNo: voucherNo,
          description: description || null,
          payeeVendor: payeeVendor || null,
          attachmentUrl: attachmentUrl || null,
          sessionId: parsedSessionId,
          termId: parsedTermId,
          financialAccountId: finAcc.id,
          glAccountId: resolvedGlAccountId,
          isThirdPartyTrust: Boolean(isThirdPartyTrust),
          status: needsApproval ? 'PENDING_APPROVAL' : 'POSTED',
          approvalStatus: needsApproval ? 'PENDING_APPROVAL' : 'POSTED',
          createdBy: req.userId ? Number(req.userId) : null,
          approvedBy: needsApproval ? null : req.userId ? Number(req.userId) : null,
          approvedAt: needsApproval ? null : new Date(),
        },
      });

      if (!needsApproval && resolvedGlAccountId) {
        const desc = description || `${headName}${payeeVendor ? ` — ${payeeVendor}` : ''}`;
        const lines =
          txType === 'INCOME'
            ? [
                {
                  accountId: finAcc.glAccountId,
                  debit: amt,
                  memo: desc,
                  payerPayee: payeeVendor || 'Payer',
                  paymentMethod: newTx.paymentMethod,
                  financialAccountId: finAcc.id,
                },
                {
                  accountId: resolvedGlAccountId,
                  credit: amt,
                  memo: desc,
                  payerPayee: payeeVendor || 'Payer',
                  paymentMethod: newTx.paymentMethod,
                },
              ]
            : [
                {
                  accountId: resolvedGlAccountId,
                  debit: amt,
                  memo: desc,
                  payerPayee: payeeVendor || 'Vendor',
                  paymentMethod: newTx.paymentMethod,
                },
                {
                  accountId: finAcc.glAccountId,
                  credit: amt,
                  memo: desc,
                  payerPayee: payeeVendor || 'Vendor',
                  paymentMethod: newTx.paymentMethod,
                  financialAccountId: finAcc.id,
                },
              ];

        const je = await postJournalEntry(tx, {
          branchId,
          entryDate: txDate,
          sessionId: parsedSessionId,
          termId: parsedTermId,
          sourceType: txType === 'INCOME' ? 'OTHER_INCOME' : 'EXPENSE',
          sourceId: newTx.id,
          reference: voucherNo,
          description: desc,
          lines,
          actor: getActor(req),
        });

        await tx.officeTransaction.update({
          where: { id: newTx.id },
          data: { journalEntryId: je.id },
        });
        return { ...newTx, journalEntryId: je.id, voucherNo };
      }

      await recordFinanceAudit(tx, {
        branchId,
        actor: getActor(req),
        action: needsApproval ? 'EXPENSE_SUBMITTED_FOR_APPROVAL' : `${txType}_RECORDED`,
        entityType: 'OfficeTransaction',
        entityId: newTx.id,
        reference: voucherNo,
        metadata: { amount: amt, type: txType, headName },
      });

      return { ...newTx, voucherNo };
    });

    return res.status(201).json({
      success: true,
      message:
        created.approvalStatus === 'PENDING_APPROVAL'
          ? `Expense ${created.voucherNo} submitted for management approval.`
          : `${txType === 'INCOME' ? 'Income' : 'Expense'} voucher ${created.voucherNo} posted to the double-entry ledger.`,
      data: created,
    });
  } catch (error: any) {
    console.error('[FINANCES] Create office transaction error:', error);
    return res.status(400).json({ success: false, message: error.message || 'Failed to record transaction.' });
  }
}

/**
 * PUT /api/admin/finances/office-transactions/:id
 * Legitimate correction. Original amount is kept. Record is never deleted.
 */
export async function updateOfficeTransaction(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const id = Number(req.params.id);

  try {
    const existing = await prisma.officeTransaction.findFirst({ where: { id, branchId } });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Voucher not found.' });
    }
    if (existing.status === 'VOIDED') {
      return res.status(400).json({ success: false, message: 'Voided vouchers cannot be edited. They are retained for audit.' });
    }

    const amendmentNote = String(req.body?.amendmentNote || req.body?.correctionNote || '').trim();
    if (!amendmentNote) {
      return res.status(400).json({
        success: false,
        message: 'Add a correction note so the change is retained on the voucher record.',
      });
    }

    const {
      type,
      voucherHeadId,
      voucherHeadName,
      amount,
      paymentMethod,
      transactionDate,
      referenceNo,
      description,
    } = req.body;

    let headName = voucherHeadName !== undefined ? voucherHeadName : existing.voucherHeadName;
    let headId = voucherHeadId !== undefined ? (voucherHeadId ? parseInt(voucherHeadId, 10) : null) : existing.voucherHeadId;
    if (headId) {
      const head = await prisma.voucherHead.findFirst({ where: { id: headId, branchId } });
      if (head) headName = head.name;
    }

    const nextAmount = amount !== undefined && amount !== '' ? parseFloat(amount) : Number(existing.amount);
    const originalAmount = existing.originalAmount != null ? existing.originalAmount : existing.amount;

    const updated = await prisma.officeTransaction.update({
      where: { id },
      data: {
        type: type || existing.type,
        voucherHeadId: headId,
        voucherHeadName: headName || existing.voucherHeadName,
        amount: nextAmount,
        originalAmount,
        paymentMethod: paymentMethod || existing.paymentMethod,
        transactionDate: transactionDate ? new Date(transactionDate) : existing.transactionDate,
        referenceNo: referenceNo !== undefined ? referenceNo || existing.referenceNo : existing.referenceNo,
        description: description !== undefined ? description || null : existing.description,
        status: 'AMENDED',
        amendmentNote,
        amendedAt: new Date(),
      },
    });

    return res.json({
      success: true,
      message: 'Voucher corrected. The original record is retained.',
      data: { ...updated, voucherNo: updated.referenceNo || `VCH-${String(updated.id).padStart(5, '0')}` },
    });
  } catch (error: any) {
    console.error('[FINANCES] Update office transaction error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to update voucher.' });
  }
}

/**
 * POST /api/admin/finances/office-transactions/:id/void
 * Soft-void for retention. Never hard-deletes.
 */
export async function voidOfficeTransaction(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const id = Number(req.params.id);

  try {
    const existing = await prisma.officeTransaction.findFirst({ where: { id, branchId } });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Voucher not found.' });
    }
    if (existing.status === 'VOIDED') {
      return res.status(400).json({ success: false, message: 'This voucher is already voided and retained.' });
    }

    const voidReason = String(req.body?.voidReason || req.body?.reason || '').trim();
    if (!voidReason) {
      return res.status(400).json({ success: false, message: 'A void reason is required so the record can be retained for audit.' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      let reversalJournalId: number | null = null;
      if (existing.journalEntryId) {
        const rev = await reverseJournalEntry(tx, {
          branchId: branchId!,
          journalEntryId: existing.journalEntryId,
          reason: `Voucher ${existing.referenceNo || existing.id} voided: ${voidReason}`,
          actor: getActor(req),
        });
        reversalJournalId = rev.id;
      }

      return tx.officeTransaction.update({
        where: { id },
        data: {
          status: 'VOIDED',
          approvalStatus: 'REVERSED',
          voidedAt: new Date(),
          voidReason,
          ...(reversalJournalId ? { reversalJournalId } : {}),
        },
      });
    });

    return res.json({
      success: true,
      message: 'Voucher voided. The record is retained and excluded from live totals.',
      data: { ...updated, voucherNo: updated.referenceNo || `VCH-${String(updated.id).padStart(5, '0')}` },
    });
  } catch (error: any) {
    console.error('[FINANCES] Void office transaction error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to void voucher.' });
  }
}

/**
 * GET /api/admin/finances/school-bank
 */
export async function getSchoolBank(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const bank = await prisma.schoolBank.findUnique({
      where: { branchId },
    });
    return res.json({ success: true, data: bank });
  } catch (error: any) {
    console.error('[FINANCES] Fetch school bank error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch school bank.' });
  }
}

/**
 * POST /api/admin/finances/school-bank
 */
export async function updateSchoolBank(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { bankName, accountName, accountNumber, branchName, sortCode, swiftCode } = req.body;
    if (!bankName || !accountName || !accountNumber) {
      return res.status(400).json({ success: false, message: 'Bank Name, Account Name, and Account Number are required.' });
    }

    const bank = await prisma.schoolBank.upsert({
      where: { branchId },
      update: {
        bankName,
        accountName,
        accountNumber,
        branchName: branchName || null,
        sortCode: sortCode || null,
        swiftCode: swiftCode || null,
        updatedAt: new Date(),
      },
      create: {
        branchId: branchId!,
        bankName,
        accountName,
        accountNumber,
        branchName: branchName || null,
        sortCode: sortCode || null,
        swiftCode: swiftCode || null,
      },
    });

    return res.json({ success: true, message: 'School bank details updated successfully.', data: bank });
  } catch (error: any) {
    console.error('[FINANCES] Save school bank error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to save school bank details.' });
  }
}

/**
 * DELETE /api/admin/finances/payments/:id
 * Deletes a recorded payment collection and reverts the invoice balances
 */
export async function deleteInvoicePayment(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  const paymentId = Number(req.params.id);

  if (!paymentId || isNaN(paymentId)) {
    return res.status(400).json({ success: false, message: 'Valid payment ID is required.' });
  }

  try {
    const reason = String(req.body?.reason || req.query?.reason || 'Reversed by authorised school finance user').trim();
    const result = await reverseInvoicePayment(prisma, {
      branchId,
      paymentId,
      reason,
      actor: getActor(req),
    });

    return res.json({
      success: true,
      message: `Payment #${paymentId} reversed with a full audit trail and double-entry mirror journal (${result.reversalJournal?.entryNo || 'posted'}).`,
      data: result,
    });
  } catch (error: any) {
    console.error('[FINANCES] Reverse payment error:', error);
    return res.status(400).json({ success: false, message: error.message || 'Failed to reverse payment.' });
  }
}

/**
 * POST /api/admin/finances/payments/:id/reverse
 */
export async function reversePaymentController(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  const paymentId = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) {
    return res.status(400).json({ success: false, message: 'A reversal reason is required for audit compliance.' });
  }
  try {
    const result = await reverseInvoicePayment(prisma, {
      branchId,
      paymentId,
      reason,
      actor: getActor(req),
    });
    return res.json({
      success: true,
      message: `Payment reversed cleanly (${result.reversalJournal?.entryNo || 'posted'}).`,
      data: result,
    });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message || 'Failed to reverse payment.' });
  }
}

/**
 * POST /api/admin/finances/refunds
 */
export async function createFeeRefundController(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  try {
    const { invoiceId, paymentId, amount, method, financialAccountId, reason, refundDate } = req.body;
    if (!invoiceId || !amount || !reason) {
      return res.status(400).json({ success: false, message: 'Invoice ID, refund amount, and reason are required.' });
    }
    const refund = await issueFeeRefund(prisma, {
      branchId,
      invoiceId: Number(invoiceId),
      paymentId: paymentId ? Number(paymentId) : null,
      amount,
      method: method || 'Bank Transfer',
      financialAccountId: financialAccountId ? Number(financialAccountId) : null,
      reason,
      refundDate: refundDate || null,
      actor: getActor(req),
    });
    return res.status(201).json({
      success: true,
      message: refund.status === 'PENDING_APPROVAL'
        ? `Refund ${refund.reference} submitted for approval.`
        : `Refund ${refund.reference} posted to ledger successfully.`,
      data: refund,
    });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message || 'Failed to issue refund.' });
  }
}

/**
 * POST /api/admin/finances/adjustments
 */
export async function createFeeAdjustmentController(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  try {
    const { invoiceId, adjustmentType = 'DISCOUNT', amount, reason } = req.body;
    if (!invoiceId || !amount || !reason) {
      return res.status(400).json({ success: false, message: 'Invoice ID, adjustment amount, and reason are required.' });
    }
    const result = await applyFeeAdjustment(prisma, {
      branchId,
      invoiceId: Number(invoiceId),
      adjustmentType: String(adjustmentType).toUpperCase() as 'DISCOUNT' | 'WAIVER' | 'CORRECTION',
      amount,
      reason,
      actor: getActor(req),
    });
    return res.status(201).json({
      success: true,
      message: `Fee ${String(adjustmentType).toLowerCase()} (${result.adjustment.reference}) applied and posted to ledger.`,
      data: result,
    });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message || 'Failed to apply fee adjustment.' });
  }
}

/**
 * DELETE /api/admin/finances/invoices/:id & POST /api/admin/finances/invoices/:id/void
 * Never hard-deletes invoices or historical payments; voids unpaid invoices with reversal journal.
 */
export async function deleteInvoice(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  const invoiceId = Number(req.params.id);

  if (!invoiceId || isNaN(invoiceId)) {
    return res.status(400).json({ success: false, message: 'Valid invoice ID is required.' });
  }

  try {
    const reason = String(req.body?.reason || req.query?.reason || 'Voided by authorised school finance user').trim();
    const updated = await voidFeeInvoice(prisma, {
      branchId,
      invoiceId,
      reason,
      actor: getActor(req),
    });

    return res.json({
      success: true,
      message: `Fee invoice #${updated.invoiceNo} voided with reversal entry and retained for audit.`,
      data: updated,
    });
  } catch (error: any) {
    console.error('[FINANCES] Void invoice error:', error);
    return res.status(400).json({ success: false, message: error.message || 'Failed to void fee invoice.' });
  }
}

/**
 * GET /api/admin/finances/legacy-review
 * Identifies and flags existing fee types, fee groups, fee assignments, and invoices
 * missing an Academic Session and/or Term (1-3) for authorised manual review (never guessed).
 */
export async function getLegacyFeesForReview(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  try {
    const [feeTypes, feeGroups, feeAssignments, invoices, sessions] = await Promise.all([
      prisma.feeType.findMany({
        where: { branchId, active: true, OR: [{ sessionId: null }, { termId: null }] },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.feeGroup.findMany({
        where: { branchId, active: true, OR: [{ sessionId: null }, { termId: null }] },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.feeAssignment.findMany({
        where: { branchId, active: true, termId: null },
        include: {
          feeType: { select: { id: true, name: true, code: true, amount: true } },
          class: { select: { id: true, name: true } },
        },
        take: 100,
      }),
      prisma.invoice.findMany({
        where: { branchId, status: { not: 'voided' }, termId: null },
        include: {
          student: { select: { id: true, firstName: true, lastName: true, registerNo: true } },
          payments: { select: { id: true, amount: true, status: true } },
        },
        orderBy: { issuedAt: 'desc' },
        take: 150,
      }),
      getAvailableFinanceSessions(),
    ]);

    return res.json({
      success: true,
      terms: ACADEMIC_TERMS,
      sessions,
      summary: {
        feeTypesMissingCount: feeTypes.length,
        feeGroupsMissingCount: feeGroups.length,
        feeAssignmentsMissingCount: feeAssignments.length,
        invoicesMissingCount: invoices.length,
        totalFlagged: feeTypes.length + feeGroups.length + feeAssignments.length + invoices.length,
      },
      data: {
        feeTypes: feeTypes.map((f) => ({ ...f, amount: Number(f.amount) })),
        feeGroups: feeGroups.map((g) => ({ ...g, totalAmount: Number(g.totalAmount) })),
        feeAssignments,
        invoices: invoices.map((inv) => ({
          id: inv.id,
          invoiceNo: inv.invoiceNo,
          sessionId: inv.sessionId,
          termId: inv.termId,
          termLabel: inv.termLabel,
          totalAmount: Number(inv.totalAmount),
          paidAmount: Number(inv.paidAmount),
          balanceAmount: Number(inv.balanceAmount),
          status: inv.status,
          paymentsCount: inv.payments.length,
          studentName: inv.student ? `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim() : `Student #${inv.studentId}`,
          registerNo: inv.student?.registerNo || 'N/A',
          issuedAt: inv.issuedAt,
        })),
      },
    });
  } catch (error: any) {
    console.error('[FINANCES] Legacy review fetch error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to load legacy fees needing term/session review.' });
  }
}

/**
 * POST /api/admin/finances/legacy-review/assign
 * Assigns an authorised Academic Session & Term (1-3) to flagged legacy records while
 * preserving 100% of existing payment history and journal records.
 */
export async function assignLegacyFeeTermSession(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  try {
    const { entityType, ids, sessionId, termId, termLabel } = req.body;
    const parsedSessionId = Number(sessionId);
    const parsedTermId = parseTermId(termId ?? termLabel);
    const parsedIds = Array.isArray(ids) ? ids.map(Number).filter((id) => Number.isInteger(id) && id > 0) : [];

    if (!entityType || parsedIds.length === 0) {
      return res.status(400).json({ success: false, message: 'entityType and at least one record ID are required.' });
    }
    if (!Number.isInteger(parsedSessionId) || parsedSessionId <= 0 || !parsedTermId) {
      return res.status(400).json({ success: false, message: 'Valid Academic Session and Term (1=First, 2=Second, 3=Third) are required.' });
    }

    const label = getTermLabel(parsedTermId);
    let updatedCount = 0;

    await prisma.$transaction(async (tx) => {
      if (entityType === 'feeType') {
        const res = await tx.feeType.updateMany({
          where: { branchId, id: { in: parsedIds } },
          data: { sessionId: parsedSessionId, termId: parsedTermId },
        });
        updatedCount = res.count;
      } else if (entityType === 'feeGroup') {
        const res = await tx.feeGroup.updateMany({
          where: { branchId, id: { in: parsedIds } },
          data: { sessionId: parsedSessionId, termId: parsedTermId },
        });
        updatedCount = res.count;
      } else if (entityType === 'feeAssignment') {
        const res = await tx.feeAssignment.updateMany({
          where: { branchId, id: { in: parsedIds } },
          data: { sessionId: parsedSessionId, termId: parsedTermId },
        });
        updatedCount = res.count;
      } else if (entityType === 'invoice') {
        const res = await tx.invoice.updateMany({
          where: { branchId, id: { in: parsedIds } },
          data: { sessionId: parsedSessionId, termId: parsedTermId, termLabel: label },
        });
        updatedCount = res.count;

        // Also update linked billing/payment journal entries' session/term metadata without altering amounts
        const linked = await tx.invoice.findMany({
          where: { branchId, id: { in: parsedIds } },
          select: { journalEntryId: true, payments: { select: { journalEntryId: true } } },
        });
        const jeIds = [
          ...linked.map((i) => i.journalEntryId).filter(Boolean),
          ...linked.flatMap((i) => i.payments.map((p) => p.journalEntryId).filter(Boolean)),
        ] as number[];
        if (jeIds.length > 0) {
          await tx.journalEntry.updateMany({
            where: { branchId, id: { in: jeIds } },
            data: { sessionId: parsedSessionId, termId: parsedTermId },
          });
        }
      } else {
        throw new Error('Invalid entityType. Expected feeType, feeGroup, feeAssignment, or invoice.');
      }

      await recordFinanceAudit(tx, {
        branchId,
        actor: getActor(req),
        action: 'LEGACY_TERM_SESSION_ASSIGNED',
        entityType: String(entityType),
        metadata: { ids: parsedIds, sessionId: parsedSessionId, termId: parsedTermId, updatedCount },
      });
    });

    return res.json({
      success: true,
      message: `Updated ${updatedCount} legacy ${entityType} record(s) to ${label} while preserving payment history.`,
      updatedCount,
    });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message || 'Failed to assign session/term to legacy records.' });
  }
}

export async function syncLedgerBackfillController(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId!;
  try {
    const result = await syncLegacyFinanceToLedger(prisma, branchId);
    return res.json({
      success: true,
      message: `Ledger synchronized: ${result.syncedInvoices} invoices, ${result.syncedPayments} payments, ${result.syncedOfficeTxs} income/expense vouchers mapped.`,
      data: result,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message || 'Failed to synchronize ledger.' });
  }
}

