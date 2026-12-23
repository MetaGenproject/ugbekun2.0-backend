import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import {
  ACADEMIC_TERMS,
  AuditActor,
  classifyOfficeHeadAccountCode,
  ensureBranchAccountingSeeded,
  fromMinor,
  getAccountByCode,
  parseTermId,
  postJournalEntry,
  recordFinanceAudit,
  resolveFinancialAccountForMethod,
  reverseJournalEntry,
  syncLegacyFinanceToLedger,
  toMinor,
} from '../../lib/ledgerService';
import { postFeeRefundToLedger } from '../../lib/accountingService';
import {
  getAccountStatementReport,
  getBalanceSheetReport,
  getExpensesAccountReport,
  getGeneralLedgerReport,
  getIncomeAccountReport,
  getIncomeAndExpensesReport,
  getLiveAccountingDashboardSummary,
  getTransactionReport,
  getTrialBalanceReport,
  ReportFilter,
} from '../../lib/financialReportsService';
import {
  buildExportTableSpec,
  exportSpecToCsv,
  exportSpecToPdf,
  exportSpecToXlsx,
} from '../../lib/financialExportService';
import { resolveUserFinancePermissions } from '../../middleware/financeAuth';

function getActor(req: Request): AuditActor {
  return {
    id: req.userId || req.adminId || null,
    name: req.user?.name || req.user?.username || (req.userId ? `User #${req.userId}` : 'Admin'),
    role: req.userRole ?? req.user?.role ?? null,
    ipAddress: (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || null,
  };
}

function parseReportFilter(query: any): ReportFilter {
  return {
    period: query.period ? String(query.period) : undefined,
    startDate: query.startDate ? String(query.startDate) : undefined,
    endDate: query.endDate ? String(query.endDate) : undefined,
    asAtDate: query.asAtDate ? String(query.asAtDate) : undefined,
    sessionId: query.sessionId && query.sessionId !== 'all' ? Number(query.sessionId) : null,
    termId: query.termId && query.termId !== 'all' ? parseTermId(query.termId) : null,
    accountId: query.accountId && query.accountId !== 'all' ? Number(query.accountId) : null,
    financialAccountId:
      query.financialAccountId && query.financialAccountId !== 'all'
        ? Number(query.financialAccountId)
        : null,
    category: query.category && query.category !== 'all' ? String(query.category) : null,
    classId: query.classId && query.classId !== 'all' ? Number(query.classId) : null,
    feeGroupId: query.feeGroupId && query.feeGroupId !== 'all' ? Number(query.feeGroupId) : null,
    studentId: query.studentId && query.studentId !== 'all' ? Number(query.studentId) : null,
    payerPayee: query.payerPayee ? String(query.payerPayee) : null,
    paymentMethod: query.paymentMethod && query.paymentMethod !== 'all' ? String(query.paymentMethod) : null,
    transactionType: query.transactionType && query.transactionType !== 'all' ? String(query.transactionType) : null,
    status: query.status && query.status !== 'all' ? String(query.status) : null,
    search: query.search ? String(query.search) : null,
  };
}

// ============================================================================
// 1. LIVE ACCOUNTING DASHBOARD OVERVIEW (ZERO DUMMY DATA)
// ============================================================================

export async function getAccountingDashboard(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const filter = parseReportFilter(req.query);
    const data = await getLiveAccountingDashboardSummary(prisma, branchId, filter);
    return res.json({ success: true, data: { ...data, terms: ACADEMIC_TERMS } });
  } catch (err: any) {
    console.error('[Accounting] getAccountingDashboard error:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to load accounting dashboard.' });
  }
}

// ============================================================================
// 2. CHART OF ACCOUNTS (STANDARD + CUSTOM SUBCATEGORIES)
// ============================================================================

export async function getChartOfAccounts(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);
    const includeInactive = String(req.query.includeInactive || '') === 'true';
    const accountType = req.query.accountType && req.query.accountType !== 'all'
      ? String(req.query.accountType).toUpperCase()
      : undefined;

    const accounts = await prisma.chartOfAccount.findMany({
      where: {
        branchId,
        ...(includeInactive ? {} : { active: true }),
        ...(accountType ? { accountType } : {}),
      },
      include: {
        _count: { select: { journalLines: true, financialAccounts: true } },
      },
      orderBy: [{ code: 'asc' }],
    });

    // Aggregate posted balances per account
    const grouped = await prisma.journalLine.groupBy({
      by: ['accountId'],
      where: { branchId, journalEntry: { status: { in: ['POSTED', 'REVERSED'] } } },
      _sum: { debit: true, credit: true },
    });
    const balanceMap = new Map<number, { debit: number; credit: number }>();
    for (const g of grouped) {
      balanceMap.set(g.accountId, {
        debit: Number(g._sum.debit || 0),
        credit: Number(g._sum.credit || 0),
      });
    }

    const enriched = accounts.map((a) => {
      const sums = balanceMap.get(a.id) || { debit: 0, credit: 0 };
      const net = a.normalBalance === 'DEBIT'
        ? fromMinor(toMinor(sums.debit) - toMinor(sums.credit))
        : fromMinor(toMinor(sums.credit) - toMinor(sums.debit));
      return {
        ...a,
        totalDebit: sums.debit,
        totalCredit: sums.credit,
        currentBalance: net,
        usageCount: a._count.journalLines,
      };
    });

    return res.json({ success: true, data: enriched });
  } catch (err: any) {
    console.error('[Accounting] getChartOfAccounts error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load Chart of Accounts.' });
  }
}

export async function createChartOfAccount(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);

    const { code, name, accountType, subType, categoryGroup, description, parentId, isThirdPartyTrust } = req.body;
    const cleanCode = String(code || '').trim().toUpperCase();
    const cleanName = String(name || '').trim();
    const cleanType = String(accountType || '').trim().toUpperCase();

    if (!cleanCode || !cleanName) {
      return res.status(400).json({ success: false, message: 'Account code and name are required.' });
    }
    if (!['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'].includes(cleanType)) {
      return res.status(400).json({ success: false, message: 'Account type must be ASSET, LIABILITY, EQUITY, INCOME, or EXPENSE.' });
    }

    const duplicate = await prisma.chartOfAccount.findFirst({
      where: { branchId, code: cleanCode },
    });
    if (duplicate) {
      return res.status(409).json({ success: false, message: `Account code ${cleanCode} already exists in this school.` });
    }

    const normalBalance =
      cleanType === 'ASSET' || cleanType === 'EXPENSE' || String(subType || '').toUpperCase() === 'CONTRA_INCOME'
        ? 'DEBIT'
        : 'CREDIT';

    const created = await prisma.chartOfAccount.create({
      data: {
        branchId,
        code: cleanCode,
        name: cleanName,
        accountType: cleanType,
        subType: subType ? String(subType).toUpperCase() : cleanType,
        categoryGroup: categoryGroup ? String(categoryGroup).trim() : cleanName,
        description: description ? String(description).trim() : null,
        parentId: parentId ? Number(parentId) : null,
        normalBalance,
        isSystem: false,
        isControlAccount: false,
        isThirdPartyTrust: Boolean(isThirdPartyTrust),
        active: true,
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'COA_ACCOUNT_CREATED',
      entityType: 'ChartOfAccount',
      entityId: created.id,
      reference: created.code,
      metadata: { name: created.name, accountType: created.accountType },
    });

    return res.status(201).json({ success: true, data: created });
  } catch (err: any) {
    console.error('[Accounting] createChartOfAccount error:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to create account.' });
  }
}

export async function updateChartOfAccount(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const existing = await prisma.chartOfAccount.findFirst({ where: { id, branchId } });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Ledger account not found.' });
    }

    const { name, categoryGroup, description, active, isThirdPartyTrust } = req.body;
    if (existing.isSystem && active === false) {
      return res.status(400).json({ success: false, message: 'Core system accounts cannot be deactivated or deleted.' });
    }

    const updated = await prisma.chartOfAccount.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name: String(name).trim() } : {}),
        ...(categoryGroup !== undefined ? { categoryGroup: String(categoryGroup).trim() } : {}),
        ...(description !== undefined ? { description: description ? String(description).trim() : null } : {}),
        ...(active !== undefined ? { active: Boolean(active) } : {}),
        ...(isThirdPartyTrust !== undefined && !existing.isSystem
          ? { isThirdPartyTrust: Boolean(isThirdPartyTrust) }
          : {}),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'COA_ACCOUNT_UPDATED',
      entityType: 'ChartOfAccount',
      entityId: updated.id,
      reference: updated.code,
      metadata: { name: updated.name, active: updated.active },
    });

    return res.json({ success: true, data: updated });
  } catch (err: any) {
    console.error('[Accounting] updateChartOfAccount error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update account.' });
  }
}

export async function archiveChartOfAccount(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const existing = await prisma.chartOfAccount.findFirst({
      where: { id, branchId },
      include: { _count: { select: { journalLines: true, financialAccounts: true } } },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Ledger account not found.' });
    }
    if (existing.isSystem || existing.isControlAccount) {
      return res.status(400).json({
        success: false,
        message: 'Core system and control accounts are protected and cannot be deleted or archived.',
      });
    }
    if (existing._count.journalLines > 0 || existing._count.financialAccounts > 0) {
      // Archive instead of deleting to protect historical reporting integrity
      const archived = await prisma.chartOfAccount.update({
        where: { id },
        data: { active: false },
      });
      await recordFinanceAudit(prisma, {
        branchId,
        actor: getActor(req),
        action: 'COA_ACCOUNT_ARCHIVED',
        entityType: 'ChartOfAccount',
        entityId: id,
        reference: existing.code,
      });
      return res.json({
        success: true,
        message: 'Account has posted transactions and was archived to preserve historical reports.',
        data: archived,
      });
    }

    await prisma.chartOfAccount.update({ where: { id }, data: { active: false } });
    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'COA_ACCOUNT_ARCHIVED',
      entityType: 'ChartOfAccount',
      entityId: id,
      reference: existing.code,
    });
    return res.json({ success: true, message: 'Account archived successfully.' });
  } catch (err: any) {
    console.error('[Accounting] archiveChartOfAccount error:', err);
    return res.status(500).json({ success: false, message: 'Failed to archive account.' });
  }
}

// ============================================================================
// 3. FINANCIAL ACCOUNTS (CASH, MULTIPLE BANKS, PAYMENT GATEWAYS)
// ============================================================================

export async function getFinancialAccounts(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);
    const accounts = await prisma.financialAccount.findMany({
      where: { branchId },
      include: { glAccount: { select: { id: true, code: true, name: true, subType: true } } },
      orderBy: [{ active: 'desc' }, { isDefault: 'desc' }, { id: 'asc' }],
    });

    const glIds = Array.from(new Set(accounts.map((a) => a.glAccountId)));
    const lines = await prisma.journalLine.groupBy({
      by: ['accountId'],
      where: {
        branchId,
        accountId: { in: glIds },
        journalEntry: { status: { in: ['POSTED', 'REVERSED'] } },
      },
      _sum: { debit: true, credit: true },
    });
    const balMap = new Map<number, number>();
    for (const l of lines) {
      balMap.set(l.accountId, fromMinor(toMinor(l._sum.debit || 0) - toMinor(l._sum.credit || 0)));
    }

    return res.json({
      success: true,
      data: accounts.map((a) => ({
        ...a,
        currentBalance: balMap.get(a.glAccountId) || 0,
      })),
    });
  } catch (err: any) {
    console.error('[Accounting] getFinancialAccounts error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load financial accounts.' });
  }
}

export async function createFinancialAccount(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);

    const {
      name,
      accountType = 'BANK',
      bankName,
      accountName,
      accountNumber,
      branchName,
      sortCode,
      swiftCode,
      currency = 'NGN',
      openingBalance = 0,
      openingBalanceDate,
      isDefault = false,
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, message: 'Account display name is required.' });
    }
    const cleanType = String(accountType).toUpperCase();
    if (!['CASH', 'BANK', 'PAYMENT_GATEWAY'].includes(cleanType)) {
      return res.status(400).json({ success: false, message: 'Account type must be CASH, BANK, or PAYMENT_GATEWAY.' });
    }

    const actor = getActor(req);

    const created = await prisma.$transaction(async (tx) => {
      // Create a dedicated GL sub-account under 10xx so each bank/cash/gateway has an exact independent ledger & statement!
      const existingAssets = await tx.chartOfAccount.findMany({
        where: { branchId, code: { startsWith: '10' } },
        select: { code: true },
      });
      const existingSet = new Set(existingAssets.map((a) => a.code));
      let nextCode = cleanType === 'CASH' ? 1011 : cleanType === 'PAYMENT_GATEWAY' ? 1031 : 1021;
      while (existingSet.has(String(nextCode))) {
        nextCode++;
      }

      const glAccount = await tx.chartOfAccount.create({
        data: {
          branchId,
          code: String(nextCode),
          name: String(name).trim(),
          accountType: 'ASSET',
          subType: cleanType === 'PAYMENT_GATEWAY' ? 'GATEWAY' : cleanType,
          categoryGroup: 'Cash & Bank',
          normalBalance: 'DEBIT',
          isSystem: false,
          active: true,
        },
      });

      if (isDefault) {
        await tx.financialAccount.updateMany({
          where: { branchId, accountType: cleanType },
          data: { isDefault: false },
        });
      }

      const openingAmt = fromMinor(toMinor(openingBalance));
      const openDate = openingBalanceDate ? new Date(openingBalanceDate) : new Date();

      const finAcc = await tx.financialAccount.create({
        data: {
          branchId,
          name: String(name).trim(),
          accountType: cleanType,
          bankName: bankName ? String(bankName).trim() : null,
          accountName: accountName ? String(accountName).trim() : null,
          accountNumber: accountNumber ? String(accountNumber).trim() : null,
          branchName: branchName ? String(branchName).trim() : null,
          sortCode: sortCode ? String(sortCode).trim() : null,
          swiftCode: swiftCode ? String(swiftCode).trim() : null,
          currency: String(currency || 'NGN').toUpperCase(),
          glAccountId: glAccount.id,
          openingBalance: openingAmt,
          openingBalanceDate: openingAmt > 0 ? openDate : null,
          isDefault: Boolean(isDefault),
          active: true,
        },
        include: { glAccount: true },
      });

      // Automatically post Opening Balance double-entry journal if openingBalance > 0
      if (openingAmt > 0) {
        const equityAcc = await getAccountByCode(tx, branchId, '3010');
        await postJournalEntry(tx, {
          branchId,
          entryDate: openDate,
          sourceType: 'OPENING_BALANCE',
          sourceId: finAcc.id,
          reference: `OPEN-${glAccount.code}`,
          description: `Opening balance for ${finAcc.name}`,
          actor,
          lines: [
            {
              accountId: glAccount.id,
              debit: openingAmt,
              memo: `Opening balance — ${finAcc.name}`,
              financialAccountId: finAcc.id,
            },
            {
              accountId: equityAcc.id,
              credit: openingAmt,
              memo: `Opening capital offset for ${finAcc.name}`,
            },
          ],
        });
      }

      await recordFinanceAudit(tx, {
        branchId,
        actor,
        action: 'FINANCIAL_ACCOUNT_CREATED',
        entityType: 'FinancialAccount',
        entityId: finAcc.id,
        reference: glAccount.code,
        metadata: { name: finAcc.name, accountType: cleanType, openingBalance: openingAmt },
      });

      return finAcc;
    });

    return res.status(201).json({ success: true, data: created });
  } catch (err: any) {
    console.error('[Accounting] createFinancialAccount error:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to create financial account.' });
  }
}

export async function updateFinancialAccount(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const existing = await prisma.financialAccount.findFirst({ where: { id, branchId } });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Financial account not found.' });
    }

    const { name, bankName, accountName, accountNumber, branchName, sortCode, swiftCode, isDefault, active } = req.body;
    const updated = await prisma.$transaction(async (tx) => {
      if (isDefault) {
        await tx.financialAccount.updateMany({
          where: { branchId, accountType: existing.accountType, id: { not: id } },
          data: { isDefault: false },
        });
      }
      const finAcc = await tx.financialAccount.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name: String(name).trim() } : {}),
          ...(bankName !== undefined ? { bankName: bankName ? String(bankName).trim() : null } : {}),
          ...(accountName !== undefined ? { accountName: accountName ? String(accountName).trim() : null } : {}),
          ...(accountNumber !== undefined ? { accountNumber: accountNumber ? String(accountNumber).trim() : null } : {}),
          ...(branchName !== undefined ? { branchName: branchName ? String(branchName).trim() : null } : {}),
          ...(sortCode !== undefined ? { sortCode: sortCode ? String(sortCode).trim() : null } : {}),
          ...(swiftCode !== undefined ? { swiftCode: swiftCode ? String(swiftCode).trim() : null } : {}),
          ...(isDefault !== undefined ? { isDefault: Boolean(isDefault) } : {}),
          ...(active !== undefined ? { active: Boolean(active) } : {}),
        },
        include: { glAccount: true },
      });
      if (name !== undefined && existing.glAccountId) {
        await tx.chartOfAccount.update({
          where: { id: existing.glAccountId },
          data: { name: String(name).trim() },
        });
      }
      return finAcc;
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'FINANCIAL_ACCOUNT_UPDATED',
      entityType: 'FinancialAccount',
      entityId: id,
      metadata: { name: updated.name, active: updated.active },
    });

    return res.json({ success: true, data: updated });
  } catch (err: any) {
    console.error('[Accounting] updateFinancialAccount error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update financial account.' });
  }
}

// ============================================================================
// 4. OPENING BALANCES & MANUAL BALANCED JOURNALS
// ============================================================================

export async function postOpeningBalance(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);

    const { accountId, financialAccountId, amount, entryDate, description } = req.body;
    const amt = fromMinor(toMinor(amount));
    if (amt <= 0) {
      return res.status(400).json({ success: false, message: 'Opening balance amount must be greater than zero.' });
    }

    let targetGlId = accountId ? Number(accountId) : null;
    let resolvedFinAccId = financialAccountId ? Number(financialAccountId) : null;
    if (!targetGlId && resolvedFinAccId) {
      const finAcc = await prisma.financialAccount.findFirst({ where: { id: resolvedFinAccId, branchId } });
      if (!finAcc) return res.status(404).json({ success: false, message: 'Financial account not found.' });
      targetGlId = finAcc.glAccountId;
    }
    if (!targetGlId) {
      return res.status(400).json({ success: false, message: 'Target accountId or financialAccountId is required.' });
    }

    const targetAcc = await prisma.chartOfAccount.findFirst({ where: { id: targetGlId, branchId } });
    if (!targetAcc) return res.status(404).json({ success: false, message: 'Target ledger account not found.' });
    if (!['ASSET', 'LIABILITY', 'EQUITY'].includes(targetAcc.accountType)) {
      return res.status(400).json({ success: false, message: 'Opening balances apply to Asset, Liability, or Equity accounts.' });
    }

    const equityAcc = await getAccountByCode(prisma, branchId, '3010');
    if (targetAcc.id === equityAcc.id) {
      return res.status(400).json({ success: false, message: 'Select an Asset or Liability account; Opening Capital (3010) is used as the balancing offset automatically.' });
    }

    const isDebitNormal = targetAcc.normalBalance === 'DEBIT';
    const dateVal = entryDate ? new Date(entryDate) : new Date();
    const actor = getActor(req);

    const entry = await prisma.$transaction(async (tx) => {
      const je = await postJournalEntry(tx, {
        branchId,
        entryDate: dateVal,
        sourceType: 'OPENING_BALANCE',
        sourceId: resolvedFinAccId ?? targetAcc.id,
        reference: `OPEN-${targetAcc.code}-${Date.now().toString().slice(-4)}`,
        description: description ? String(description).trim() : `Opening balance for ${targetAcc.code} ${targetAcc.name}`,
        actor,
        lines: isDebitNormal
          ? [
              { accountId: targetAcc.id, debit: amt, memo: `Opening balance — ${targetAcc.name}`, financialAccountId: resolvedFinAccId },
              { accountId: equityAcc.id, credit: amt, memo: `Opening capital offset — ${targetAcc.name}` },
            ]
          : [
              { accountId: equityAcc.id, debit: amt, memo: `Opening capital offset — ${targetAcc.name}` },
              { accountId: targetAcc.id, credit: amt, memo: `Opening balance — ${targetAcc.name}` },
            ],
      });

      if (resolvedFinAccId) {
        await tx.financialAccount.update({
          where: { id: resolvedFinAccId },
          data: { openingBalance: { increment: amt }, openingBalanceDate: dateVal },
        });
      }

      return je;
    });

    return res.status(201).json({ success: true, message: 'Opening balance posted to the general ledger.', data: entry });
  } catch (err: any) {
    console.error('[Accounting] postOpeningBalance error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to post opening balance.' });
  }
}

export async function getJournalEntries(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);
    const limit = Math.min(200, Math.max(10, Number(req.query.limit || 50)));
    const sourceType = req.query.sourceType && req.query.sourceType !== 'all' ? String(req.query.sourceType) : undefined;
    const status = req.query.status && req.query.status !== 'all' ? String(req.query.status) : undefined;

    const entries = await prisma.journalEntry.findMany({
      where: {
        branchId,
        ...(sourceType ? { sourceType } : {}),
        ...(status ? { status } : {}),
      },
      include: {
        lines: {
          include: { account: { select: { id: true, code: true, name: true, accountType: true } } },
        },
      },
      orderBy: [{ entryDate: 'desc' }, { id: 'desc' }],
      take: limit,
    });

    return res.json({ success: true, data: entries });
  } catch (err: any) {
    console.error('[Accounting] getJournalEntries error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load journal entries.' });
  }
}

export async function createManualJournal(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);
    const { entryDate, sessionId, termId, reference, description, lines } = req.body;

    if (!description || !String(description).trim()) {
      return res.status(400).json({ success: false, message: 'Journal description/narration is required.' });
    }
    if (!Array.isArray(lines) || lines.length < 2) {
      return res.status(400).json({ success: false, message: 'At least two balanced journal lines are required.' });
    }

    const settings = await prisma.financeSettings.findUnique({ where: { branchId } });
    const status = settings?.requireJournalApproval ? 'PENDING_APPROVAL' : 'POSTED';

    const entry = await prisma.$transaction((tx) =>
      postJournalEntry(tx, {
        branchId,
        entryDate: entryDate ? new Date(entryDate) : new Date(),
        sessionId: sessionId ? Number(sessionId) : null,
        termId: parseTermId(termId),
        sourceType: 'MANUAL_JOURNAL',
        reference: reference ? String(reference).trim() : null,
        description: String(description).trim(),
        status,
        actor: getActor(req),
        lines: lines.map((l: any) => ({
          accountId: Number(l.accountId),
          debit: Number(l.debit || 0),
          credit: Number(l.credit || 0),
          memo: l.memo ? String(l.memo).trim() : String(description).trim(),
          payerPayee: l.payerPayee ? String(l.payerPayee).trim() : null,
          financialAccountId: l.financialAccountId ? Number(l.financialAccountId) : null,
        })),
      })
    );

    return res.status(201).json({
      success: true,
      message: status === 'POSTED' ? 'Manual journal entry posted.' : 'Manual journal submitted for approval.',
      data: entry,
    });
  } catch (err: any) {
    console.error('[Accounting] createManualJournal error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to create journal entry.' });
  }
}

export async function reverseManualJournal(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, message: 'A reversal reason is required.' });
    }

    const reversal = await prisma.$transaction((tx) =>
      reverseJournalEntry(tx, {
        branchId,
        journalEntryId: id,
        reason,
        actor: getActor(req),
      })
    );

    return res.json({ success: true, message: 'Journal entry reversed with balanced audit trail.', data: reversal });
  } catch (err: any) {
    console.error('[Accounting] reverseManualJournal error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to reverse journal entry.' });
  }
}

// ============================================================================
// 5. APPROVAL QUEUE (PENDING EXPENSES, REFUNDS & MANUAL JOURNALS)
// ============================================================================

export async function getPendingApprovals(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const [pendingTransactions, pendingRefunds, pendingJournals] = await Promise.all([
      prisma.officeTransaction.findMany({
        where: { branchId, approvalStatus: 'PENDING_APPROVAL' },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.feeRefund.findMany({
        where: { branchId, status: 'PENDING_APPROVAL' },
        include: {
          invoice: {
            select: {
              id: true,
              invoiceNo: true,
              student: { select: { firstName: true, lastName: true, registerNo: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.journalEntry.findMany({
        where: { branchId, status: 'PENDING_APPROVAL' },
        include: { lines: { include: { account: { select: { code: true, name: true } } } } },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return res.json({
      success: true,
      data: {
        officeTransactions: pendingTransactions,
        feeRefunds: pendingRefunds,
        journalEntries: pendingJournals,
        totalPending: pendingTransactions.length + pendingRefunds.length + pendingJournals.length,
      },
    });
  } catch (err: any) {
    console.error('[Accounting] getPendingApprovals error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load approval queue.' });
  }
}

export async function approveOfficeTransaction(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const actor = getActor(req);

    const existing = await prisma.officeTransaction.findFirst({
      where: { id, branchId },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'Transaction not found.' });
    if (existing.approvalStatus !== 'PENDING_APPROVAL') {
      return res.status(400).json({ success: false, message: `Transaction is already ${existing.approvalStatus}.` });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const finAcc = await resolveFinancialAccountForMethod(tx, branchId, existing.paymentMethod, existing.financialAccountId);
      const glAccount = existing.glAccountId
        ? await tx.chartOfAccount.findFirst({ where: { id: existing.glAccountId, branchId } })
        : await getAccountByCode(
            tx,
            branchId,
            classifyOfficeHeadAccountCode(existing.voucherHeadName || existing.description || '', existing.type, existing.isThirdPartyTrust)
          );

      const amt = fromMinor(toMinor(existing.amount));
      const isIncome = existing.type === 'INCOME';
      const je = await postJournalEntry(tx, {
        branchId,
        entryDate: existing.transactionDate,
        sessionId: existing.sessionId,
        termId: existing.termId,
        sourceType: isIncome ? 'OTHER_INCOME' : 'EXPENSE',
        sourceId: existing.id,
        reference: existing.referenceNo || `VCH-${existing.id}`,
        description: `${existing.voucherHeadName || existing.type}: ${existing.description || ''}`,
        actor,
        lines: isIncome
          ? [
              { accountId: finAcc.glAccountId, debit: amt, memo: existing.description, financialAccountId: finAcc.id, payerPayee: existing.payeeVendor, paymentMethod: existing.paymentMethod },
              { accountId: glAccount!.id, credit: amt, memo: existing.description, payerPayee: existing.payeeVendor, paymentMethod: existing.paymentMethod },
            ]
          : [
              { accountId: glAccount!.id, debit: amt, memo: existing.description, payerPayee: existing.payeeVendor, paymentMethod: existing.paymentMethod },
              { accountId: finAcc.glAccountId, credit: amt, memo: existing.description, financialAccountId: finAcc.id, payerPayee: existing.payeeVendor, paymentMethod: existing.paymentMethod },
            ],
      });

      const saved = await tx.officeTransaction.update({
        where: { id },
        data: {
          status: 'POSTED',
          approvalStatus: 'APPROVED',
          approvedBy: actor.id ? Number(actor.id) : null,
          approvedAt: new Date(),
          journalEntryId: je.id,
        },
      });

      await recordFinanceAudit(tx, {
        branchId,
        actor,
        action: 'OFFICE_TRANSACTION_APPROVED',
        entityType: 'OfficeTransaction',
        entityId: id,
        reference: existing.referenceNo,
        metadata: { amount: amt, journalEntryId: je.id },
      });

      return saved;
    });

    return res.json({ success: true, message: 'Transaction approved and posted to the ledger.', data: updated });
  } catch (err: any) {
    console.error('[Accounting] approveOfficeTransaction error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to approve transaction.' });
  }
}

export async function rejectOfficeTransaction(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ success: false, message: 'Rejection reason is required.' });

    const existing = await prisma.officeTransaction.findFirst({ where: { id, branchId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Transaction not found.' });
    if (existing.approvalStatus !== 'PENDING_APPROVAL') {
      return res.status(400).json({ success: false, message: `Transaction is already ${existing.approvalStatus}.` });
    }

    const updated = await prisma.officeTransaction.update({
      where: { id },
      data: {
        approvalStatus: 'REJECTED',
        rejectionReason: reason,
        approvedBy: req.userId || null,
        approvedAt: new Date(),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'OFFICE_TRANSACTION_REJECTED',
      entityType: 'OfficeTransaction',
      entityId: id,
      reference: existing.referenceNo,
      reason,
    });

    return res.json({ success: true, message: 'Transaction rejected.', data: updated });
  } catch (err: any) {
    console.error('[Accounting] rejectOfficeTransaction error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to reject transaction.' });
  }
}

export async function approveFeeRefund(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const actor = getActor(req);

    const refund = await prisma.feeRefund.findFirst({
      where: { id, branchId },
      include: {
        invoice: { include: { student: { select: { id: true, firstName: true, lastName: true } } } },
      },
    });
    if (!refund) return res.status(404).json({ success: false, message: 'Fee refund not found.' });
    if (refund.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({ success: false, message: `Refund is already ${refund.status}.` });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const finAcc = await resolveFinancialAccountForMethod(tx, branchId, refund.method, refund.financialAccountId);
      await postFeeRefundToLedger(tx, refund, refund.invoice, finAcc, actor);
      return tx.feeRefund.findUnique({ where: { id } });
    });

    return res.json({ success: true, message: 'Refund approved and posted to ledger.', data: updated });
  } catch (err: any) {
    console.error('[Accounting] approveFeeRefund error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to approve refund.' });
  }
}

export async function rejectFeeRefund(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!reason) return res.status(400).json({ success: false, message: 'Rejection reason is required.' });

    const refund = await prisma.feeRefund.findFirst({ where: { id, branchId } });
    if (!refund) return res.status(404).json({ success: false, message: 'Fee refund not found.' });
    if (refund.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({ success: false, message: `Refund is already ${refund.status}.` });
    }

    const updated = await prisma.feeRefund.update({
      where: { id },
      data: {
        status: 'REJECTED',
        rejectionReason: reason,
        approvedBy: req.userId || null,
        approvedAt: new Date(),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'FEE_REFUND_REJECTED',
      entityType: 'FeeRefund',
      entityId: id,
      reference: refund.reference,
      reason,
    });

    return res.json({ success: true, message: 'Refund rejected.', data: updated });
  } catch (err: any) {
    console.error('[Accounting] rejectFeeRefund error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to reject refund.' });
  }
}

export async function approveManualJournal(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const je = await prisma.journalEntry.findFirst({ where: { id, branchId } });
    if (!je) return res.status(404).json({ success: false, message: 'Journal entry not found.' });
    if (je.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({ success: false, message: `Journal entry is already ${je.status}.` });
    }

    const updated = await prisma.journalEntry.update({
      where: { id },
      data: {
        status: 'POSTED',
        approvedBy: req.userId || null,
        approvedAt: new Date(),
        postedAt: new Date(),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'JOURNAL_APPROVED_AND_POSTED',
      entityType: 'JournalEntry',
      entityId: id,
      reference: je.entryNo,
    });

    return res.json({ success: true, message: 'Journal approved and posted.', data: updated });
  } catch (err: any) {
    console.error('[Accounting] approveManualJournal error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to approve journal.' });
  }
}

// ============================================================================
// 6. BANK STATEMENT RECONCILIATION (IMPORT, MATCH, UNMATCH, DUPLICATE FLAGS)
// ============================================================================

function parseCsvStatementLines(csvText: string): Array<{
  statementDate: string;
  reference: string;
  description: string;
  moneyIn: number;
  moneyOut: number;
  statementBalance?: number | null;
}> {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const splitRow = (row: string) => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < row.length; i++) {
      const ch = row[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const firstCells = splitRow(lines[0]).map((c) => c.toLowerCase());
  const hasHeader = firstCells.some((c) => c.includes('date') || c.includes('desc') || c.includes('credit') || c.includes('in'));
  const startIdx = hasHeader ? 1 : 0;

  const findIdx = (patterns: string[], fallback: number) => {
    if (!hasHeader) return fallback;
    const idx = firstCells.findIndex((c) => patterns.some((p) => c.includes(p)));
    return idx >= 0 ? idx : fallback;
  };

  const dateIdx = findIdx(['date'], 0);
  const refIdx = findIdx(['ref', 'reference', 'cheque'], 1);
  const descIdx = findIdx(['desc', 'narration', 'detail', 'memo'], 2);
  const inIdx = findIdx(['money in', 'money_in', 'credit', 'deposit', 'inflow'], 3);
  const outIdx = findIdx(['money out', 'money_out', 'debit', 'withdrawal', 'outflow'], 4);
  const balIdx = findIdx(['balance', 'bal'], 5);

  const parseNum = (s: string | undefined) => {
    if (!s) return 0;
    const cleaned = s.replace(/[₦$,\s]/g, '');
    const n = Number(cleaned);
    return Number.isFinite(n) ? Math.abs(n) : 0;
  };

  const parsed: Array<any> = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = splitRow(lines[i]);
    if (cols.length < 3) continue;
    const rawDate = cols[dateIdx] || new Date().toISOString().split('T')[0];
    const parsedDate = new Date(rawDate);
    if (Number.isNaN(parsedDate.getTime())) continue;

    parsed.push({
      statementDate: parsedDate.toISOString(),
      reference: cols[refIdx] || '',
      description: cols[descIdx] || 'Bank statement line',
      moneyIn: parseNum(cols[inIdx]),
      moneyOut: parseNum(cols[outIdx]),
      statementBalance: cols[balIdx] ? parseNum(cols[balIdx]) : null,
    });
  }
  return parsed;
}

export async function getBankReconciliation(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);

    let financialAccountId = req.query.financialAccountId ? Number(req.query.financialAccountId) : null;
    const allFinAccounts = await prisma.financialAccount.findMany({
      where: { branchId, active: true },
      include: { glAccount: { select: { id: true, code: true, name: true } } },
      orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    });

    if (!financialAccountId && allFinAccounts.length > 0) {
      const bankAcc = allFinAccounts.find((a) => a.accountType === 'BANK') || allFinAccounts[0];
      financialAccountId = bankAcc.id;
    }

    const selectedAccount = allFinAccounts.find((a) => a.id === financialAccountId);
    if (!selectedAccount) {
      return res.json({
        success: true,
        data: { financialAccounts: allFinAccounts, selectedAccount: null, statementLines: [], ledgerLines: [], summary: null },
      });
    }

    const [statementLines, ledgerLines] = await Promise.all([
      prisma.bankStatementLine.findMany({
        where: { branchId, financialAccountId: selectedAccount.id },
        orderBy: [{ statementDate: 'desc' }, { id: 'desc' }],
        take: 300,
      }),
      prisma.journalLine.findMany({
        where: {
          branchId,
          accountId: selectedAccount.glAccountId,
          journalEntry: { status: { in: ['POSTED', 'REVERSED'] } },
        },
        include: {
          journalEntry: { select: { id: true, entryNo: true, entryDate: true, reference: true, description: true, sourceType: true } },
        },
        orderBy: [{ journalEntry: { entryDate: 'desc' } }, { id: 'desc' }],
        take: 300,
      }),
    ]);

    const matchedJournalLineIds = new Set(
      statementLines
        .filter((s) => s.matchStatus === 'MATCHED' && s.matchedJournalLineId)
        .map((s) => s.matchedJournalLineId!)
    );

    const ledgerBalanceMinor = ledgerLines.reduce(
      (s, l) => s + toMinor(l.debit || 0) - toMinor(l.credit || 0),
      0
    );
    const latestStatementWithBal = statementLines.find((s) => s.statementBalance !== null);
    const statementBalance = latestStatementWithBal ? Number(latestStatementWithBal.statementBalance) : null;

    const unmatchedStatementCount = statementLines.filter((s) => s.matchStatus === 'UNMATCHED').length;
    const duplicateStatementCount = statementLines.filter((s) => s.matchStatus === 'DUPLICATE').length;
    const matchedCount = statementLines.filter((s) => s.matchStatus === 'MATCHED').length;
    const outstandingLedgerLines = ledgerLines.filter((l) => !matchedJournalLineIds.has(l.id));

    return res.json({
      success: true,
      data: {
        financialAccounts: allFinAccounts,
        selectedAccount,
        statementLines,
        ledgerLines: ledgerLines.map((l) => ({
          id: l.id,
          entryId: l.journalEntry.id,
          entryNo: l.journalEntry.entryNo,
          date: l.journalEntry.entryDate,
          reference: l.journalEntry.reference || l.journalEntry.entryNo,
          description: l.memo || l.journalEntry.description,
          sourceType: l.journalEntry.sourceType,
          moneyIn: Number(l.debit || 0),
          moneyOut: Number(l.credit || 0),
          isMatched: matchedJournalLineIds.has(l.id),
        })),
        summary: {
          ledgerBalance: fromMinor(ledgerBalanceMinor),
          statementBalance,
          variance: statementBalance !== null ? fromMinor(toMinor(statementBalance) - ledgerBalanceMinor) : null,
          matchedCount,
          unmatchedStatementCount,
          duplicateStatementCount,
          outstandingLedgerCount: outstandingLedgerLines.length,
        },
      },
    });
  } catch (err: any) {
    console.error('[Accounting] getBankReconciliation error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load bank reconciliation.' });
  }
}

export async function importBankStatementLines(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const { financialAccountId, lines, csvText } = req.body;
    const finAccId = Number(financialAccountId);
    const finAcc = await prisma.financialAccount.findFirst({ where: { id: finAccId, branchId } });
    if (!finAcc) return res.status(404).json({ success: false, message: 'Financial account not found.' });

    const inputRows = Array.isArray(lines) && lines.length > 0
      ? lines
      : typeof csvText === 'string' && csvText.trim()
        ? parseCsvStatementLines(csvText)
        : [];

    if (inputRows.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid bank statement lines found to import.' });
    }

    const existingLines = await prisma.bankStatementLine.findMany({
      where: { branchId, financialAccountId: finAccId },
      select: { statementDate: true, reference: true, moneyIn: true, moneyOut: true },
    });
    const existingKeys = new Set(
      existingLines.map(
        (e) =>
          `${e.statementDate.toISOString().split('T')[0]}|${(e.reference || '').trim().toLowerCase()}|${toMinor(e.moneyIn)}|${toMinor(e.moneyOut)}`
      )
    );

    const batchId = `IMP-${Date.now()}`;
    let importedCount = 0;
    let duplicateCount = 0;

    // Fetch unmatched ledger lines for smart auto-matching by exact reference + amount
    const ledgerLines = await prisma.journalLine.findMany({
      where: {
        branchId,
        accountId: finAcc.glAccountId,
        journalEntry: { status: 'POSTED' },
      },
      include: { journalEntry: { select: { reference: true, entryDate: true } } },
    });

    const alreadyMatchedIds = new Set(
      (
        await prisma.bankStatementLine.findMany({
          where: { branchId, financialAccountId: finAccId, matchedJournalLineId: { not: null } },
          select: { matchedJournalLineId: true },
        })
      ).map((r) => r.matchedJournalLineId!)
    );

    let autoMatchedCount = 0;

    for (const row of inputRows) {
      const dt = new Date(row.statementDate || row.date || new Date());
      if (Number.isNaN(dt.getTime())) continue;
      const mIn = fromMinor(toMinor(row.moneyIn || 0));
      const mOut = fromMinor(toMinor(row.moneyOut || 0));
      const ref = String(row.reference || '').trim();
      const key = `${dt.toISOString().split('T')[0]}|${ref.toLowerCase()}|${toMinor(mIn)}|${toMinor(mOut)}`;
      const isDuplicate = existingKeys.has(key);
      existingKeys.add(key);

      let matchStatus = isDuplicate ? 'DUPLICATE' : 'UNMATCHED';
      let matchedJournalLineId: number | null = null;

      if (!isDuplicate && ref) {
        const candidate = ledgerLines.find(
          (l) =>
            !alreadyMatchedIds.has(l.id) &&
            String(l.journalEntry.reference || '').trim().toLowerCase() === ref.toLowerCase() &&
            toMinor(l.debit) === toMinor(mIn) &&
            toMinor(l.credit) === toMinor(mOut)
        );
        if (candidate) {
          matchStatus = 'MATCHED';
          matchedJournalLineId = candidate.id;
          alreadyMatchedIds.add(candidate.id);
          autoMatchedCount++;
        }
      }

      if (isDuplicate) duplicateCount++;

      await prisma.bankStatementLine.create({
        data: {
          branchId,
          financialAccountId: finAccId,
          batchId,
          statementDate: dt,
          reference: ref || null,
          description: String(row.description || 'Bank statement line').trim(),
          moneyIn: mIn,
          moneyOut: mOut,
          statementBalance: row.statementBalance !== undefined && row.statementBalance !== null && row.statementBalance !== ''
            ? fromMinor(toMinor(row.statementBalance))
            : null,
          matchStatus,
          matchedJournalLineId,
          reconciledBy: matchedJournalLineId ? req.userId || null : null,
          reconciledAt: matchedJournalLineId ? new Date() : null,
        },
      });
      importedCount++;
    }

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'BANK_STATEMENT_IMPORTED',
      entityType: 'FinancialAccount',
      entityId: finAccId,
      reference: batchId,
      metadata: { importedCount, autoMatchedCount, duplicateCount },
    });

    return res.status(201).json({
      success: true,
      message: `Imported ${importedCount} statement line(s): ${autoMatchedCount} auto-matched, ${duplicateCount} flagged as duplicates.`,
      data: { batchId, importedCount, autoMatchedCount, duplicateCount },
    });
  } catch (err: any) {
    console.error('[Accounting] importBankStatementLines error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to import bank statement lines.' });
  }
}

export async function matchReconciliationLine(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const statementLineId = Number(req.params.id);
    const { journalLineId, matchStatus, notes } = req.body;

    const stmt = await prisma.bankStatementLine.findFirst({ where: { id: statementLineId, branchId } });
    if (!stmt) return res.status(404).json({ success: false, message: 'Statement line not found.' });

    if (journalLineId) {
      const jl = await prisma.journalLine.findFirst({ where: { id: Number(journalLineId), branchId } });
      if (!jl) return res.status(404).json({ success: false, message: 'Ledger transaction line not found in this school.' });
    }

    const nextStatus = journalLineId ? 'MATCHED' : String(matchStatus || 'UNMATCHED').toUpperCase();
    const updated = await prisma.bankStatementLine.update({
      where: { id: statementLineId },
      data: {
        matchStatus: nextStatus,
        matchedJournalLineId: journalLineId ? Number(journalLineId) : null,
        reconciledBy: nextStatus === 'MATCHED' ? req.userId || null : null,
        reconciledAt: nextStatus === 'MATCHED' ? new Date() : null,
        ...(notes !== undefined ? { notes: notes ? String(notes).trim() : null } : {}),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: nextStatus === 'MATCHED' ? 'BANK_LINE_MATCHED' : 'BANK_LINE_STATUS_UPDATED',
      entityType: 'BankStatementLine',
      entityId: statementLineId,
      metadata: { matchStatus: nextStatus, matchedJournalLineId: updated.matchedJournalLineId },
    });

    return res.json({ success: true, data: updated });
  } catch (err: any) {
    console.error('[Accounting] matchReconciliationLine error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to reconcile statement line.' });
  }
}

// ============================================================================
// 7. ACCOUNTING PERIODS (LOCKING / CLOSING & AUDITED REOPEN)
// ============================================================================

export async function getAccountingPeriods(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const periods = await prisma.accountingPeriod.findMany({
      where: { branchId },
      orderBy: [{ startDate: 'desc' }, { id: 'desc' }],
    });
    return res.json({ success: true, data: periods });
  } catch (err: any) {
    console.error('[Accounting] getAccountingPeriods error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load accounting periods.' });
  }
}

export async function createAccountingPeriod(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const { name, sessionId, termId, startDate, endDate } = req.body;
    if (!name || !startDate || !endDate) {
      return res.status(400).json({ success: false, message: 'Period name, start date, and end date are required.' });
    }
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
      return res.status(400).json({ success: false, message: 'Provide a valid start and end date range.' });
    }

    const period = await prisma.accountingPeriod.create({
      data: {
        branchId,
        name: String(name).trim(),
        sessionId: sessionId ? Number(sessionId) : null,
        termId: parseTermId(termId),
        startDate: start,
        endDate: end,
        status: 'OPEN',
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'ACCOUNTING_PERIOD_CREATED',
      entityType: 'AccountingPeriod',
      entityId: period.id,
      metadata: { name: period.name, startDate: start.toISOString(), endDate: end.toISOString() },
    });

    return res.status(201).json({ success: true, data: period });
  } catch (err: any) {
    console.error('[Accounting] createAccountingPeriod error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to create accounting period.' });
  }
}

export async function closeAccountingPeriod(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const existing = await prisma.accountingPeriod.findFirst({ where: { id, branchId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Accounting period not found.' });
    if (existing.status === 'CLOSED') {
      return res.status(400).json({ success: false, message: 'Period is already closed.' });
    }

    const updated = await prisma.accountingPeriod.update({
      where: { id },
      data: {
        status: 'CLOSED',
        closedBy: req.userId || null,
        closedAt: new Date(),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'ACCOUNTING_PERIOD_CLOSED',
      entityType: 'AccountingPeriod',
      entityId: id,
      metadata: { name: existing.name },
    });

    return res.json({ success: true, message: `Period "${existing.name}" is now locked/closed.`, data: updated });
  } catch (err: any) {
    console.error('[Accounting] closeAccountingPeriod error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to close period.' });
  }
}

export async function reopenAccountingPeriod(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ success: false, message: 'A reason is mandatory to reopen a closed accounting period.' });
    }

    const existing = await prisma.accountingPeriod.findFirst({ where: { id, branchId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Accounting period not found.' });

    const updated = await prisma.accountingPeriod.update({
      where: { id },
      data: {
        status: 'OPEN',
        reopenedBy: req.userId || null,
        reopenedAt: new Date(),
        reopenReason: reason,
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'ACCOUNTING_PERIOD_REOPENED',
      entityType: 'AccountingPeriod',
      entityId: id,
      reason,
      metadata: { name: existing.name },
    });

    return res.json({ success: true, message: `Period "${existing.name}" reopened.`, data: updated });
  } catch (err: any) {
    console.error('[Accounting] reopenAccountingPeriod error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to reopen period.' });
  }
}

// ============================================================================
// 8. FINANCE SETTINGS, RBAC PERMISSION DELEGATION & AUDIT LOGS
// ============================================================================

export async function getFinanceSettings(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);
    const settings = await prisma.financeSettings.findUnique({ where: { branchId } });
    return res.json({ success: true, data: settings });
  } catch (err: any) {
    console.error('[Accounting] getFinanceSettings error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load finance settings.' });
  }
}

export async function updateFinanceSettings(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    await ensureBranchAccountingSeeded(prisma, branchId);

    const {
      requireExpenseApproval,
      expenseApprovalThreshold,
      requireRefundApproval,
      requireJournalApproval,
      accountingBasis,
      defaultCurrency,
    } = req.body;

    const updated = await prisma.financeSettings.upsert({
      where: { branchId },
      update: {
        ...(requireExpenseApproval !== undefined ? { requireExpenseApproval: Boolean(requireExpenseApproval) } : {}),
        ...(expenseApprovalThreshold !== undefined ? { expenseApprovalThreshold: fromMinor(toMinor(expenseApprovalThreshold)) } : {}),
        ...(requireRefundApproval !== undefined ? { requireRefundApproval: Boolean(requireRefundApproval) } : {}),
        ...(requireJournalApproval !== undefined ? { requireJournalApproval: Boolean(requireJournalApproval) } : {}),
        ...(accountingBasis !== undefined ? { accountingBasis: String(accountingBasis).toUpperCase() } : {}),
        ...(defaultCurrency !== undefined ? { defaultCurrency: String(defaultCurrency).toUpperCase() } : {}),
      },
      create: {
        branchId,
        requireExpenseApproval: Boolean(requireExpenseApproval ?? false),
        expenseApprovalThreshold: fromMinor(toMinor(expenseApprovalThreshold ?? 0)),
        requireRefundApproval: Boolean(requireRefundApproval ?? false),
        requireJournalApproval: Boolean(requireJournalApproval ?? false),
        accountingBasis: String(accountingBasis || 'ACCRUAL').toUpperCase(),
        defaultCurrency: String(defaultCurrency || 'NGN').toUpperCase(),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'FINANCE_SETTINGS_UPDATED',
      entityType: 'FinanceSettings',
      entityId: updated.id,
      metadata: {
        requireExpenseApproval: updated.requireExpenseApproval,
        expenseApprovalThreshold: Number(updated.expenseApprovalThreshold),
        requireRefundApproval: updated.requireRefundApproval,
        requireJournalApproval: updated.requireJournalApproval,
      },
    });

    return res.json({ success: true, message: 'Finance controls saved.', data: updated });
  } catch (err: any) {
    console.error('[Accounting] updateFinanceSettings error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to update finance settings.' });
  }
}

export async function getMyFinancePermissions(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const userId = req.userId!;
    const role = req.userRole!;
    const perms = await resolveUserFinancePermissions(branchId, userId, role);
    return res.json({ success: true, data: perms });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: 'Failed to resolve permissions.' });
  }
}

export async function getFinancePermissions(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const [teachers, grants] = await Promise.all([
      prisma.teacher.findMany({
        where: { branchId, active: true, userId: { not: null } },
        include: {
          user: {
            select: { id: true, username: true, role: true, active: true, department: true },
          },
        },
        orderBy: { name: 'asc' },
      }),
      prisma.financePermission.findMany({
        where: { branchId },
        orderBy: { updatedAt: 'desc' },
      }),
    ]);

    const grantByUserId = new Map<number, any>(grants.map((g) => [g.userId, g]));

    const roleName = (r: number) => {
      if (r === 2) return 'School Admin';
      if (r === 3) return 'Teacher';
      if (r === 4) return 'Accountant / Bursar';
      if (r === 8) return 'Receptionist';
      if (r === 9) return 'Director / Proprietor';
      if (r === 12) return 'Librarian';
      if (r === 13) return 'Staff';
      return `Role ${r}`;
    };

    const staffList = await Promise.all(
      teachers
        .filter((t) => t.user && t.user.active && [2, 3, 4, 8, 9, 12, 13].includes(t.user.role))
        .map(async (t) => {
          const u = t.user!;
          const effective = await resolveUserFinancePermissions(branchId, u.id, u.role);
          const custom = grantByUserId.get(u.id) || null;
          return {
            userId: u.id,
            staffProfileId: t.id,
            name: t.name,
            email: t.email,
            username: u.username,
            role: u.role,
            roleLabel: roleName(u.role),
            hasCustomGrant: Boolean(custom && !custom.revokedAt),
            isRevoked: Boolean(custom && custom.revokedAt),
            effectivePermissions: effective,
            customRecord: custom,
          };
        })
    );

    return res.json({ success: true, data: staffList });
  } catch (err: any) {
    console.error('[Accounting] getFinancePermissions error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load finance permissions.' });
  }
}

export async function upsertFinancePermission(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const targetUserId = Number(req.body.userId);
    if (!targetUserId) {
      return res.status(400).json({ success: false, message: 'Target userId is required.' });
    }

    const staff = await prisma.teacher.findFirst({
      where: { branchId, userId: targetUserId },
      include: { user: { select: { id: true, username: true, role: true } } },
    });
    if (!staff) {
      return res.status(404).json({ success: false, message: 'Staff member not found in this school.' });
    }

    const payload = {
      canViewReports: Boolean(req.body.canViewReports),
      canCollectFees: Boolean(req.body.canCollectFees),
      canManageFees: Boolean(req.body.canManageFees),
      canRecordIncomeExpense: Boolean(req.body.canRecordIncomeExpense),
      canApproveTransactions: Boolean(req.body.canApproveTransactions),
      canPostJournals: Boolean(req.body.canPostJournals),
      canReconcile: Boolean(req.body.canReconcile),
      canClosePeriods: Boolean(req.body.canClosePeriods),
      canManagePermissions: Boolean(req.body.canManagePermissions),
      grantedBy: req.userId || null,
      grantedAt: new Date(),
      revokedBy: null,
      revokedAt: null,
    };

    const record = await prisma.financePermission.upsert({
      where: { branchId_userId: { branchId, userId: targetUserId } },
      update: payload,
      create: { branchId, userId: targetUserId, ...payload },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'FINANCE_PERMISSION_UPDATED',
      entityType: 'FinancePermission',
      entityId: targetUserId,
      metadata: { targetName: staff.name, permissions: payload },
    });

    return res.json({ success: true, message: `Finance permissions updated for ${staff.name}.`, data: record });
  } catch (err: any) {
    console.error('[Accounting] upsertFinancePermission error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to update finance permissions.' });
  }
}

export async function revokeFinancePermission(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const targetUserId = Number(req.params.userId);
    const staff = await prisma.teacher.findFirst({ where: { branchId, userId: targetUserId } });
    if (!staff) {
      return res.status(404).json({ success: false, message: 'Staff member not found in this school.' });
    }

    const record = await prisma.financePermission.upsert({
      where: { branchId_userId: { branchId, userId: targetUserId } },
      update: {
        canViewReports: false,
        canCollectFees: false,
        canManageFees: false,
        canRecordIncomeExpense: false,
        canApproveTransactions: false,
        canPostJournals: false,
        canReconcile: false,
        canClosePeriods: false,
        canManagePermissions: false,
        revokedBy: req.userId || null,
        revokedAt: new Date(),
      },
      create: {
        branchId,
        userId: targetUserId,
        revokedBy: req.userId || null,
        revokedAt: new Date(),
      },
    });

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'FINANCE_PERMISSION_REVOKED',
      entityType: 'FinancePermission',
      entityId: targetUserId,
      metadata: { targetName: staff.name },
    });

    return res.json({ success: true, message: `Finance access revoked for ${staff.name}.`, data: record });
  } catch (err: any) {
    console.error('[Accounting] revokeFinancePermission error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to revoke finance permission.' });
  }
}

export async function getFinanceAuditLogs(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const limit = Math.min(200, Math.max(20, Number(req.query.limit || 100)));
    const entityType = req.query.entityType && req.query.entityType !== 'all' ? String(req.query.entityType) : undefined;
    const action = req.query.action && req.query.action !== 'all' ? String(req.query.action) : undefined;

    const logs = await prisma.financeAuditLog.findMany({
      where: {
        branchId,
        ...(entityType ? { entityType } : {}),
        ...(action ? { action: { contains: action, mode: 'insensitive' } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return res.json({ success: true, data: logs });
  } catch (err: any) {
    console.error('[Accounting] getFinanceAuditLogs error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load finance audit logs.' });
  }
}

// ============================================================================
// 9. ALL 8 MANDATORY FINANCIAL REPORTS + TRANSACTION DETAIL + PDF/XLSX/CSV EXPORTS
// ============================================================================

async function generateReportByType(branchId: number, reportType: string, filter: ReportFilter) {
  switch (reportType) {
    case 'trial-balance':
      return getTrialBalanceReport(prisma, branchId, filter);
    case 'general-ledger':
      return getGeneralLedgerReport(prisma, branchId, filter);
    case 'income-account':
      return getIncomeAccountReport(prisma, branchId, filter);
    case 'expenses-account':
      return getExpensesAccountReport(prisma, branchId, filter);
    case 'income-expenses':
      return getIncomeAndExpensesReport(prisma, branchId, filter);
    case 'account-statement':
      return getAccountStatementReport(prisma, branchId, filter);
    case 'balance-sheet':
      return getBalanceSheetReport(prisma, branchId, filter);
    case 'transactions':
      return getTransactionReport(prisma, branchId, filter);
    default:
      throw new Error(`Unsupported report type "${reportType}".`);
  }
}

export async function getFinancialReport(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const reportType = String(req.params.reportType || '').toLowerCase();
    const filter = parseReportFilter(req.query);
    const data = await generateReportByType(branchId, reportType, filter);
    return res.json({ success: true, data });
  } catch (err: any) {
    console.error('[Accounting] getFinancialReport error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to generate financial report.' });
  }
}

export async function exportFinancialReport(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const reportType = String(req.params.reportType || '').toLowerCase();
    const format = String(req.query.format || 'pdf').toLowerCase();
    const filter = parseReportFilter(req.query);

    const [reportData, branch] = await Promise.all([
      generateReportByType(branchId, reportType, filter),
      prisma.branch.findUnique({ where: { id: branchId }, select: { name: true, systemSetting: { select: { schoolName: true } } } }),
    ]);

    const schoolName = branch?.systemSetting?.schoolName || branch?.name || 'Ugbekun School';
    const spec = buildExportTableSpec(reportType, reportData, schoolName);
    const stamp = new Date().toISOString().split('T')[0];
    const baseFilename = `${reportType}-${stamp}`;

    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'FINANCIAL_REPORT_EXPORTED',
      entityType: 'FinancialReport',
      reference: reportType,
      metadata: { reportType, format, period: filter.period || 'default', sessionId: filter.sessionId, termId: filter.termId },
    });

    if (format === 'csv') {
      const csv = exportSpecToCsv(spec);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseFilename}.csv"`);
      return res.send(csv);
    }

    if (format === 'xlsx' || format === 'excel') {
      const buf = await exportSpecToXlsx(spec);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${baseFilename}.xlsx"`);
      return res.send(buf);
    }

    const pdfBuf = await exportSpecToPdf(spec);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${baseFilename}.pdf"`);
    return res.send(pdfBuf);
  } catch (err: any) {
    console.error('[Accounting] exportFinancialReport error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Failed to export financial report.' });
  }
}

export async function getTransactionDetail(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const sourceType = String(req.params.sourceType || '').toUpperCase();
    const sourceId = Number(req.params.sourceId);

    if (!sourceId) return res.status(400).json({ success: false, message: 'Invalid transaction ID.' });

    let record: any = null;
    let journalEntry: any = null;

    if (sourceType === 'FEE_PAYMENT') {
      record = await prisma.payment.findFirst({
        where: { id: sourceId, branchId },
        include: {
          invoice: {
            include: {
              student: { select: { id: true, firstName: true, lastName: true, registerNo: true } },
              items: { include: { feeType: { select: { name: true } } } },
            },
          },
        },
      });
      if (record?.journalEntryId) {
        journalEntry = await prisma.journalEntry.findFirst({
          where: { id: record.journalEntryId, branchId },
          include: { lines: { include: { account: { select: { code: true, name: true, accountType: true } } } } },
        });
      }
    } else if (sourceType === 'OTHER_INCOME' || sourceType === 'EXPENSE') {
      record = await prisma.officeTransaction.findFirst({
        where: { id: sourceId, branchId },
      });
      if (record?.journalEntryId) {
        journalEntry = await prisma.journalEntry.findFirst({
          where: { id: record.journalEntryId, branchId },
          include: { lines: { include: { account: { select: { code: true, name: true, accountType: true } } } } },
        });
      }
    } else if (sourceType === 'FEE_REFUND') {
      record = await prisma.feeRefund.findFirst({
        where: { id: sourceId, branchId },
        include: {
          invoice: {
            include: { student: { select: { id: true, firstName: true, lastName: true, registerNo: true } } },
          },
        },
      });
      if (record?.journalEntryId) {
        journalEntry = await prisma.journalEntry.findFirst({
          where: { id: record.journalEntryId, branchId },
          include: { lines: { include: { account: { select: { code: true, name: true, accountType: true } } } } },
        });
      }
    } else if (sourceType === 'FEE_DISCOUNT' || sourceType === 'FEE_WAIVER') {
      record = await prisma.feeAdjustment.findFirst({
        where: { id: sourceId, branchId },
        include: {
          invoice: {
            include: { student: { select: { id: true, firstName: true, lastName: true, registerNo: true } } },
          },
        },
      });
      if (record?.journalEntryId) {
        journalEntry = await prisma.journalEntry.findFirst({
          where: { id: record.journalEntryId, branchId },
          include: { lines: { include: { account: { select: { code: true, name: true, accountType: true } } } } },
        });
      }
    } else {
      journalEntry = await prisma.journalEntry.findFirst({
        where: { id: sourceId, branchId },
        include: { lines: { include: { account: { select: { code: true, name: true, accountType: true } } } } },
      });
      record = journalEntry;
    }

    if (!record) return res.status(404).json({ success: false, message: 'Transaction record not found.' });

    const auditHistory = await prisma.financeAuditLog.findMany({
      where: {
        branchId,
        OR: [
          { entityId: String(sourceId) },
          ...(journalEntry ? [{ entityId: String(journalEntry.id), entityType: 'JournalEntry' }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });

    return res.json({
      success: true,
      data: { sourceType, record, journalEntry, auditHistory },
    });
  } catch (err: any) {
    console.error('[Accounting] getTransactionDetail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load transaction details.' });
  }
}

export async function runManualLedgerSync(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId!;
    const stats = await syncLegacyFinanceToLedger(prisma, branchId);
    await recordFinanceAudit(prisma, {
      branchId,
      actor: getActor(req),
      action: 'LEDGER_BACKFILL_SYNC_RUN',
      entityType: 'Ledger',
      metadata: stats,
    });
    return res.json({ success: true, message: 'Ledger synchronized with school finance records.', data: stats });
  } catch (err: any) {
    console.error('[Accounting] runManualLedgerSync error:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to sync ledger.' });
  }
}
