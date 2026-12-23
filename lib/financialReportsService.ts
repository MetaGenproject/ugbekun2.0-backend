import {
  ensureBranchAccountingSeeded,
  fromMinor,
  getTermLabel,
  parseTermId,
  syncLegacyFinanceToLedger,
  toMinor,
} from './ledgerService';

export type ReportPeriodType = 'daily' | 'weekly' | 'monthly' | 'termly' | 'yearly' | 'custom' | 'all';

export interface ReportFilter {
  period?: ReportPeriodType | string;
  startDate?: string | Date | null;
  endDate?: string | Date | null;
  asAtDate?: string | Date | null;
  sessionId?: number | null;
  termId?: number | null;
  accountId?: number | null;
  financialAccountId?: number | null;
  category?: string | null;
  classId?: number | null;
  feeGroupId?: number | null;
  studentId?: number | null;
  payerPayee?: string | null;
  paymentMethod?: string | null;
  transactionType?: string | null;
  status?: string | null;
  search?: string | null;
}

export interface ResolvedPeriod {
  periodType: ReportPeriodType;
  startDate: Date | null;
  endDate: Date;
  sessionId: number | null;
  termId: number | null;
  label: string;
}

export function resolveReportPeriod(filter: ReportFilter = {}): ResolvedPeriod {
  const now = new Date();
  const periodType = (String(filter.period || 'monthly').toLowerCase() as ReportPeriodType);
  const sessionId = filter.sessionId ? Number(filter.sessionId) : null;
  const termId = parseTermId(filter.termId);

  const endOfDay = (d: Date) => {
    const c = new Date(d);
    c.setHours(23, 59, 59, 999);
    return c;
  };
  const startOfDay = (d: Date) => {
    const c = new Date(d);
    c.setHours(0, 0, 0, 0);
    return c;
  };

  if (periodType === 'custom' && (filter.startDate || filter.endDate)) {
    const start = filter.startDate ? startOfDay(new Date(filter.startDate)) : null;
    const end = filter.endDate ? endOfDay(new Date(filter.endDate)) : endOfDay(now);
    const label = `${start ? start.toISOString().split('T')[0] : 'Beginning'} to ${end.toISOString().split('T')[0]}`;
    return { periodType: 'custom', startDate: start, endDate: end, sessionId, termId, label };
  }

  if (periodType === 'daily') {
    const target = filter.startDate ? new Date(filter.startDate) : now;
    return {
      periodType: 'daily',
      startDate: startOfDay(target),
      endDate: endOfDay(target),
      sessionId,
      termId,
      label: `Daily (${target.toISOString().split('T')[0]})`,
    };
  }

  if (periodType === 'weekly') {
    const end = filter.endDate ? endOfDay(new Date(filter.endDate)) : endOfDay(now);
    const start = startOfDay(new Date(end.getTime() - 6 * 86400000));
    return {
      periodType: 'weekly',
      startDate: start,
      endDate: end,
      sessionId,
      termId,
      label: `Weekly (${start.toISOString().split('T')[0]} to ${end.toISOString().split('T')[0]})`,
    };
  }

  if (periodType === 'monthly') {
    const ref = filter.startDate ? new Date(filter.startDate) : now;
    const start = new Date(ref.getFullYear(), ref.getMonth(), 1, 0, 0, 0, 0);
    const end = new Date(ref.getFullYear(), ref.getMonth() + 1, 0, 23, 59, 59, 999);
    const monthName = start.toLocaleString('en-US', { month: 'long', year: 'numeric' });
    return {
      periodType: 'monthly',
      startDate: start,
      endDate: end,
      sessionId,
      termId,
      label: `Monthly (${monthName})`,
    };
  }

  if (periodType === 'yearly') {
    const ref = filter.startDate ? new Date(filter.startDate) : now;
    const start = new Date(ref.getFullYear(), 0, 1, 0, 0, 0, 0);
    const end = new Date(ref.getFullYear(), 11, 31, 23, 59, 59, 999);
    return {
      periodType: 'yearly',
      startDate: start,
      endDate: end,
      sessionId,
      termId,
      label: `Yearly (${ref.getFullYear()})`,
    };
  }

  if (periodType === 'termly') {
    const start = filter.startDate ? startOfDay(new Date(filter.startDate)) : null;
    const end = filter.endDate ? endOfDay(new Date(filter.endDate)) : endOfDay(now);
    const termStr = termId ? getTermLabel(termId) : 'All Terms';
    return {
      periodType: 'termly',
      startDate: start,
      endDate: end,
      sessionId,
      termId,
      label: `Termly (${termStr})`,
    };
  }

  // 'all'
  return {
    periodType: 'all',
    startDate: null,
    endDate: endOfDay(now),
    sessionId,
    termId,
    label: 'All Recorded Periods',
  };
}

function buildPostedJournalWhere(branchId: number, period: ResolvedPeriod, extra: Record<string, any> = {}) {
  const entryWhere: any = {
    branchId,
    status: { in: ['POSTED', 'REVERSED'] }, // Reversed entries have exact mirror REVERSAL entries so net effect is 0 while preserving full audit trace
  };

  if (period.periodType === 'termly') {
    if (period.sessionId) entryWhere.sessionId = period.sessionId;
    if (period.termId) entryWhere.termId = period.termId;
    if (period.startDate) {
      entryWhere.entryDate = { gte: period.startDate, lte: period.endDate };
    }
  } else {
    if (period.startDate) {
      entryWhere.entryDate = { gte: period.startDate, lte: period.endDate };
    } else if (period.endDate) {
      entryWhere.entryDate = { lte: period.endDate };
    }
    if (period.sessionId) entryWhere.sessionId = period.sessionId;
    if (period.termId) entryWhere.termId = period.termId;
  }

  return {
    branchId,
    journalEntry: entryWhere,
    ...extra,
  };
}

function signedAccountBalanceMinor(account: { normalBalance: string }, debitMinor: number, creditMinor: number): number {
  return account.normalBalance === 'CREDIT' ? creditMinor - debitMinor : debitMinor - creditMinor;
}

/**
 * Computes supporting receivables/collections/refunds KPIs for the period so management
 * can clearly distinguish fees billed from cash received.
 */
async function getReceivablesAndCollectionsSummary(prisma: any, branchId: number, period: ResolvedPeriod) {
  const invWhere: any = { branchId, status: { not: 'voided' } };
  if (period.sessionId) invWhere.sessionId = period.sessionId;
  if (period.termId) invWhere.termId = period.termId;
  if (period.startDate && period.periodType !== 'termly') {
    invWhere.issuedAt = { gte: period.startDate, lte: period.endDate };
  }

  const payWhere: any = { branchId, status: 'SUCCESSFUL' };
  if (period.startDate && period.periodType !== 'termly') {
    payWhere.paidAt = { gte: period.startDate, lte: period.endDate };
  }

  const refWhere: any = { branchId, status: 'POSTED' };
  if (period.startDate && period.periodType !== 'termly') {
    refWhere.refundDate = { gte: period.startDate, lte: period.endDate };
  }

  const [invoices, payments, refunds] = await Promise.all([
    prisma.invoice.findMany({
      where: invWhere,
      select: { totalAmount: true, paidAmount: true, discountAmount: true, waivedAmount: true, refundedAmount: true, balanceAmount: true },
    }),
    prisma.payment.findMany({ where: payWhere, select: { amount: true } }),
    prisma.feeRefund.findMany({ where: refWhere, select: { amount: true } }),
  ]);

  const billedMinor = invoices.reduce((s: number, i: any) => s + toMinor(i.totalAmount), 0);
  const outstandingMinor = invoices.reduce((s: number, i: any) => s + toMinor(i.balanceAmount), 0);
  const discountsWaiversMinor = invoices.reduce((s: number, i: any) => s + toMinor(i.discountAmount) + toMinor(i.waivedAmount), 0);
  const cashCollectedMinor = payments.reduce((s: number, p: any) => s + toMinor(p.amount), 0);
  const refundsMinor = refunds.reduce((s: number, r: any) => s + toMinor(r.amount), 0);

  return {
    feesBilled: fromMinor(billedMinor),
    cashCollected: fromMinor(cashCollectedMinor),
    discountsAndWaivers: fromMinor(discountsWaiversMinor),
    refundsIssued: fromMinor(refundsMinor),
    outstandingReceivables: fromMinor(outstandingMinor),
  };
}

/**
 * 1. TRIAL BALANCE REPORT
 */
export async function getTrialBalanceReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);
  const period = resolveReportPeriod(filter);

  const [accounts, periodLines] = await Promise.all([
    prisma.chartOfAccount.findMany({
      where: { branchId },
      orderBy: [{ code: 'asc' }],
    }),
    prisma.journalLine.findMany({
      where: buildPostedJournalWhere(branchId, period),
      select: { accountId: true, debit: true, credit: true },
    }),
  ]);

  const totalsByAccount = new Map<number, { debitMinor: number; creditMinor: number }>();
  for (const l of periodLines) {
    const cur = totalsByAccount.get(l.accountId) || { debitMinor: 0, creditMinor: 0 };
    cur.debitMinor += toMinor(l.debit);
    cur.creditMinor += toMinor(l.credit);
    totalsByAccount.set(l.accountId, cur);
  }

  let totalPeriodDebitsMinor = 0;
  let totalPeriodCreditsMinor = 0;
  let totalClosingDebitsMinor = 0;
  let totalClosingCreditsMinor = 0;

  const rows = accounts
    .map((acc: any) => {
      const m = totalsByAccount.get(acc.id) || { debitMinor: 0, creditMinor: 0 };
      const netMinor = m.debitMinor - m.creditMinor;
      const closingDebitMinor = netMinor > 0 ? netMinor : 0;
      const closingCreditMinor = netMinor < 0 ? Math.abs(netMinor) : 0;

      totalPeriodDebitsMinor += m.debitMinor;
      totalPeriodCreditsMinor += m.creditMinor;
      totalClosingDebitsMinor += closingDebitMinor;
      totalClosingCreditsMinor += closingCreditMinor;

      return {
        accountId: acc.id,
        code: acc.code,
        name: acc.name,
        accountType: acc.accountType,
        categoryGroup: acc.categoryGroup,
        normalBalance: acc.normalBalance,
        periodDebit: fromMinor(m.debitMinor),
        periodCredit: fromMinor(m.creditMinor),
        debitBalance: fromMinor(closingDebitMinor),
        creditBalance: fromMinor(closingCreditMinor),
        hasActivity: m.debitMinor > 0 || m.creditMinor > 0,
      };
    })
    .filter((r: any) => r.hasActivity);

  const differenceMinor = Math.abs(totalClosingDebitsMinor - totalClosingCreditsMinor);

  return {
    reportType: 'trial-balance',
    title: 'Trial Balance',
    period,
    generatedAt: new Date().toISOString(),
    rows,
    totals: {
      totalPeriodDebits: fromMinor(totalPeriodDebitsMinor),
      totalPeriodCredits: fromMinor(totalPeriodCreditsMinor),
      totalDebits: fromMinor(totalClosingDebitsMinor),
      totalCredits: fromMinor(totalClosingCreditsMinor),
      difference: fromMinor(differenceMinor),
      isBalanced: differenceMinor === 0 && totalPeriodDebitsMinor === totalPeriodCreditsMinor,
    },
  };
}

/**
 * 2. GENERAL LEDGER REPORT
 */
export async function getGeneralLedgerReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);
  const period = resolveReportPeriod(filter);

  const accountWhere: any = { branchId };
  if (filter.accountId) accountWhere.id = Number(filter.accountId);

  const accounts = await prisma.chartOfAccount.findMany({
    where: accountWhere,
    orderBy: [{ code: 'asc' }],
  });
  const accountIds = accounts.map((a: any) => a.id);

  // Opening balances strictly before period.startDate (if bounded)
  const openingMap = new Map<number, number>();
  if (period.startDate && accountIds.length > 0) {
    const priorLines = await prisma.journalLine.findMany({
      where: {
        branchId,
        accountId: { in: accountIds },
        journalEntry: {
          branchId,
          status: { in: ['POSTED', 'REVERSED'] },
          entryDate: { lt: period.startDate },
        },
      },
      select: { accountId: true, debit: true, credit: true },
    });
    const accLookup = new Map(accounts.map((a: any) => [a.id, a]));
    for (const pl of priorLines) {
      const acc: any = accLookup.get(pl.accountId);
      if (!acc) continue;
      const delta = signedAccountBalanceMinor(acc, toMinor(pl.debit), toMinor(pl.credit));
      openingMap.set(pl.accountId, (openingMap.get(pl.accountId) || 0) + delta);
    }
  }

  const lines = accountIds.length
    ? await prisma.journalLine.findMany({
        where: buildPostedJournalWhere(branchId, period, { accountId: { in: accountIds } }),
        include: {
          journalEntry: {
            select: {
              id: true,
              entryNo: true,
              entryDate: true,
              reference: true,
              description: true,
              sourceType: true,
              status: true,
            },
          },
        },
        orderBy: [{ journalEntry: { entryDate: 'asc' } }, { id: 'asc' }],
      })
    : [];

  const linesByAcc = new Map<number, any[]>();
  for (const l of lines) {
    const arr = linesByAcc.get(l.accountId) || [];
    arr.push(l);
    linesByAcc.set(l.accountId, arr);
  }

  const ledgerAccounts = accounts
    .map((acc: any) => {
      const openingMinor = openingMap.get(acc.id) || 0;
      let runningMinor = openingMinor;
      let totalDebitMinor = 0;
      let totalCreditMinor = 0;

      const entries = (linesByAcc.get(acc.id) || []).map((l: any) => {
        const dMinor = toMinor(l.debit);
        const cMinor = toMinor(l.credit);
        totalDebitMinor += dMinor;
        totalCreditMinor += cMinor;
        runningMinor += signedAccountBalanceMinor(acc, dMinor, cMinor);

        return {
          lineId: l.id,
          journalEntryId: l.journalEntry.id,
          date: l.journalEntry.entryDate,
          entryNo: l.journalEntry.entryNo,
          reference: l.journalEntry.reference || l.journalEntry.entryNo,
          sourceType: l.journalEntry.sourceType,
          description: l.memo || l.journalEntry.description,
          payerPayee: l.payerPayee || null,
          debit: fromMinor(dMinor),
          credit: fromMinor(cMinor),
          runningBalance: fromMinor(runningMinor),
        };
      });

      return {
        accountId: acc.id,
        code: acc.code,
        name: acc.name,
        accountType: acc.accountType,
        normalBalance: acc.normalBalance,
        openingBalance: fromMinor(openingMinor),
        totalDebit: fromMinor(totalDebitMinor),
        totalCredit: fromMinor(totalCreditMinor),
        closingBalance: fromMinor(runningMinor),
        entries,
      };
    })
    .filter((a: any) => filter.accountId || a.entries.length > 0 || a.openingBalance !== 0);

  return {
    reportType: 'general-ledger',
    title: 'General Ledger',
    period,
    generatedAt: new Date().toISOString(),
    accounts: ledgerAccounts,
    totals: {
      accountsCount: ledgerAccounts.length,
      totalDebits: fromMinor(ledgerAccounts.reduce((s: number, a: any) => s + toMinor(a.totalDebit), 0)),
      totalCredits: fromMinor(ledgerAccounts.reduce((s: number, a: any) => s + toMinor(a.totalCredit), 0)),
    },
  };
}

/**
 * 3. INCOME ACCOUNT REPORT
 */
export async function getIncomeAccountReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);
  const period = resolveReportPeriod(filter);

  const incomeAccounts = await prisma.chartOfAccount.findMany({
    where: { branchId, accountType: 'INCOME' },
    orderBy: [{ code: 'asc' }],
  });
  const trustAccounts = await prisma.chartOfAccount.findMany({
    where: { branchId, isThirdPartyTrust: true },
    orderBy: [{ code: 'asc' }],
  });

  const allTargetIds = [...incomeAccounts.map((a: any) => a.id), ...trustAccounts.map((a: any) => a.id)];
  const extraWhere: any = { accountId: { in: allTargetIds } };
  if (filter.classId) extraWhere.classId = Number(filter.classId);
  if (filter.feeGroupId) extraWhere.feeGroupId = Number(filter.feeGroupId);

  const [lines, receivablesSummary] = await Promise.all([
    prisma.journalLine.findMany({
      where: buildPostedJournalWhere(branchId, period, extraWhere),
      include: {
        account: true,
        journalEntry: {
          select: { id: true, entryNo: true, entryDate: true, reference: true, description: true, sourceType: true },
        },
      },
      orderBy: [{ journalEntry: { entryDate: 'desc' } }, { id: 'desc' }],
    }),
    getReceivablesAndCollectionsSummary(prisma, branchId, period),
  ]);

  const byCategory = new Map<string, { code: string; accountId: number; category: string; subType: string; totalMinor: number; transactions: any[] }>();
  for (const acc of incomeAccounts) {
    byCategory.set(acc.code, {
      code: acc.code,
      accountId: acc.id,
      category: acc.name,
      subType: acc.subType || 'INCOME',
      totalMinor: 0,
      transactions: [],
    });
  }

  let grossIncomeMinor = 0;
  let contraIncomeMinor = 0;
  let thirdPartyTrustMinor = 0;
  const thirdPartyTransactions: any[] = [];

  for (const l of lines) {
    const netCreditMinor = toMinor(l.credit) - toMinor(l.debit);
    if (l.account.isThirdPartyTrust) {
      thirdPartyTrustMinor += netCreditMinor;
      thirdPartyTransactions.push({
        date: l.journalEntry.entryDate,
        reference: l.journalEntry.reference || l.journalEntry.entryNo,
        accountName: l.account.name,
        description: l.memo || l.journalEntry.description,
        payer: l.payerPayee || '—',
        amount: fromMinor(netCreditMinor),
      });
      continue;
    }

    const bucket = byCategory.get(l.account.code);
    if (!bucket) continue;

    if (l.account.subType === 'CONTRA_INCOME') {
      const contraAmtMinor = toMinor(l.debit) - toMinor(l.credit);
      contraIncomeMinor += contraAmtMinor;
      bucket.totalMinor += contraAmtMinor;
      bucket.transactions.push({
        date: l.journalEntry.entryDate,
        reference: l.journalEntry.reference || l.journalEntry.entryNo,
        sourceType: l.journalEntry.sourceType,
        description: l.memo || l.journalEntry.description,
        payer: l.payerPayee || '—',
        amount: -fromMinor(contraAmtMinor),
      });
    } else {
      grossIncomeMinor += netCreditMinor;
      bucket.totalMinor += netCreditMinor;
      bucket.transactions.push({
        date: l.journalEntry.entryDate,
        reference: l.journalEntry.reference || l.journalEntry.entryNo,
        sourceType: l.journalEntry.sourceType,
        description: l.memo || l.journalEntry.description,
        payer: l.payerPayee || '—',
        amount: fromMinor(netCreditMinor),
      });
    }
  }

  const categories = Array.from(byCategory.values()).map((b) => ({
    accountId: b.accountId,
    code: b.code,
    category: b.category,
    isContraIncome: b.subType === 'CONTRA_INCOME',
    total: b.subType === 'CONTRA_INCOME' ? -fromMinor(b.totalMinor) : fromMinor(b.totalMinor),
    transactionCount: b.transactions.length,
    transactions: b.transactions,
  }));

  const netIncomeMinor = grossIncomeMinor - contraIncomeMinor;

  const trustBlock = {
    note: 'Third-party funds held in trust (e.g., PTA trust receipts) are classified as Liabilities and excluded from school income.',
    totalHeld: fromMinor(thirdPartyTrustMinor),
    transactions: thirdPartyTransactions,
  };

  return {
    reportType: 'income-account',
    title: 'Income Account Report',
    period,
    generatedAt: new Date().toISOString(),
    categories,
    thirdPartyTrustFunds: trustBlock,
    thirdPartyTrust: trustBlock,
    receivablesSummary,
    totals: {
      grossIncome: fromMinor(grossIncomeMinor),
      discountsAndWaivers: fromMinor(contraIncomeMinor),
      totalIncome: fromMinor(netIncomeMinor),
      netIncome: fromMinor(netIncomeMinor),
    },
  };
}

/**
 * 4. EXPENSES ACCOUNT REPORT
 */
export async function getExpensesAccountReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);
  const period = resolveReportPeriod(filter);

  const expenseAccounts = await prisma.chartOfAccount.findMany({
    where: { branchId, accountType: 'EXPENSE' },
    orderBy: [{ code: 'asc' }],
  });
  const expIds = expenseAccounts.map((a: any) => a.id);

  const lines = expIds.length
    ? await prisma.journalLine.findMany({
        where: buildPostedJournalWhere(branchId, period, { accountId: { in: expIds } }),
        include: {
          account: true,
          journalEntry: {
            select: { id: true, entryNo: true, entryDate: true, reference: true, description: true, sourceType: true },
          },
        },
        orderBy: [{ journalEntry: { entryDate: 'desc' } }, { id: 'desc' }],
      })
    : [];

  const byCategory = new Map<string, { code: string; accountId: number; category: string; totalMinor: number; transactions: any[] }>();
  for (const acc of expenseAccounts) {
    byCategory.set(acc.code, {
      code: acc.code,
      accountId: acc.id,
      category: acc.name,
      totalMinor: 0,
      transactions: [],
    });
  }

  let totalExpensesMinor = 0;
  for (const l of lines) {
    const netDebitMinor = toMinor(l.debit) - toMinor(l.credit);
    totalExpensesMinor += netDebitMinor;
    const bucket = byCategory.get(l.account.code);
    if (!bucket) continue;
    bucket.totalMinor += netDebitMinor;
    bucket.transactions.push({
      date: l.journalEntry.entryDate,
      reference: l.journalEntry.reference || l.journalEntry.entryNo,
      sourceType: l.journalEntry.sourceType,
      description: l.memo || l.journalEntry.description,
      payeeVendor: l.payerPayee || '—',
      paymentMethod: l.paymentMethod || '—',
      amount: fromMinor(netDebitMinor),
    });
  }

  const categories = Array.from(byCategory.values()).map((b) => ({
    accountId: b.accountId,
    code: b.code,
    category: b.category,
    total: fromMinor(b.totalMinor),
    transactionCount: b.transactions.length,
    transactions: b.transactions,
  }));

  return {
    reportType: 'expenses-account',
    title: 'Expenses Account Report',
    period,
    generatedAt: new Date().toISOString(),
    categories,
    totals: {
      totalExpenses: fromMinor(totalExpensesMinor),
      transactionCount: lines.length,
    },
  };
}

/**
 * 5. INCOME & EXPENSES REPORT (SURPLUS / DEFICIT)
 */
export async function getIncomeAndExpensesReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  const [incomeReport, expenseReport] = await Promise.all([
    getIncomeAccountReport(prisma, branchId, filter),
    getExpensesAccountReport(prisma, branchId, filter),
  ]);

  const totalIncomeMinor = toMinor(incomeReport.totals.totalIncome);
  const totalExpensesMinor = toMinor(expenseReport.totals.totalExpenses);
  const netSurplusMinor = totalIncomeMinor - totalExpensesMinor;

  const incomeCats = incomeReport.categories.map((c: any) => ({
    code: c.code,
    category: c.category,
    isContraIncome: c.isContraIncome,
    total: c.total,
    transactionCount: c.transactionCount,
  }));
  const expenseCats = expenseReport.categories.map((c: any) => ({
    code: c.code,
    category: c.category,
    total: c.total,
    transactionCount: c.transactionCount,
  }));

  return {
    reportType: 'income-expenses',
    title: 'Income & Expenses Report',
    period: incomeReport.period,
    generatedAt: new Date().toISOString(),
    incomeCategories: incomeCats,
    expenseCategories: expenseCats,
    incomeSummary: incomeCats,
    expenseSummary: expenseCats,
    receivablesSummary: incomeReport.receivablesSummary,
    thirdPartyTrustFundsHeld: incomeReport.thirdPartyTrustFunds.totalHeld,
    totals: {
      grossIncome: incomeReport.totals.grossIncome,
      discountsAndWaivers: incomeReport.totals.discountsAndWaivers,
      totalIncome: fromMinor(totalIncomeMinor),
      totalExpenses: fromMinor(totalExpensesMinor),
      netSurplusOrDeficit: fromMinor(netSurplusMinor),
      resultLabel: netSurplusMinor >= 0 ? 'Net Surplus' : 'Net Deficit',
    },
  };
}

/**
 * 6. ACCOUNT STATEMENT REPORT (Cash, Bank, Payment Gateway, or any GL Account)
 */
export async function getAccountStatementReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);
  const period = resolveReportPeriod(filter);

  let financialAccount: any = null;
  let glAccount: any = null;

  if (filter.financialAccountId) {
    financialAccount = await prisma.financialAccount.findFirst({
      where: { id: Number(filter.financialAccountId), branchId },
      include: { glAccount: true },
    });
    glAccount = financialAccount?.glAccount || null;
  } else if (filter.accountId) {
    glAccount = await prisma.chartOfAccount.findFirst({
      where: { id: Number(filter.accountId), branchId },
    });
    if (glAccount) {
      financialAccount = await prisma.financialAccount.findFirst({
        where: { glAccountId: glAccount.id, branchId },
      });
    }
  } else {
    financialAccount = await prisma.financialAccount.findFirst({
      where: { branchId, active: true },
      orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
      include: { glAccount: true },
    });
    glAccount = financialAccount?.glAccount || null;
  }

  if (!glAccount) {
    throw new Error('Selected financial or ledger account not found for this school.');
  }

  let openingBalanceMinor = 0;
  if (period.startDate) {
    const priorLines = await prisma.journalLine.findMany({
      where: {
        branchId,
        accountId: glAccount.id,
        journalEntry: {
          branchId,
          status: { in: ['POSTED', 'REVERSED'] },
          entryDate: { lt: period.startDate },
        },
      },
      select: { debit: true, credit: true },
    });
    for (const pl of priorLines) {
      openingBalanceMinor += signedAccountBalanceMinor(glAccount, toMinor(pl.debit), toMinor(pl.credit));
    }
  }

  const lines = await prisma.journalLine.findMany({
    where: buildPostedJournalWhere(branchId, period, { accountId: glAccount.id }),
    include: {
      journalEntry: {
        select: {
          id: true,
          entryNo: true,
          entryDate: true,
          reference: true,
          description: true,
          sourceType: true,
          status: true,
        },
      },
    },
    orderBy: [{ journalEntry: { entryDate: 'asc' } }, { id: 'asc' }],
  });

  let runningMinor = openingBalanceMinor;
  let totalMoneyInMinor = 0;
  let totalMoneyOutMinor = 0;

  // For Asset accounts (Cash/Bank/Gateway): Debit = Money In, Credit = Money Out.
  // For Credit-normal accounts: Credit = Increase (In), Debit = Decrease (Out).
  const isDebitNormal = glAccount.normalBalance === 'DEBIT';

  const transactions = lines.map((l: any) => {
    const dMinor = toMinor(l.debit);
    const cMinor = toMinor(l.credit);
    const moneyInMinor = isDebitNormal ? dMinor : cMinor;
    const moneyOutMinor = isDebitNormal ? cMinor : dMinor;

    totalMoneyInMinor += moneyInMinor;
    totalMoneyOutMinor += moneyOutMinor;
    runningMinor += moneyInMinor - moneyOutMinor;

    return {
      lineId: l.id,
      journalEntryId: l.journalEntry.id,
      date: l.journalEntry.entryDate,
      reference: l.journalEntry.reference || l.journalEntry.entryNo,
      entryNo: l.journalEntry.entryNo,
      transactionType: l.journalEntry.sourceType,
      description: l.memo || l.journalEntry.description,
      payerPayee: l.payerPayee || null,
      paymentMethod: l.paymentMethod || null,
      moneyIn: fromMinor(moneyInMinor),
      moneyOut: fromMinor(moneyOutMinor),
      runningBalance: fromMinor(runningMinor),
      status: l.journalEntry.status,
      reconciliationStatus: l.reconciliationStatus,
    };
  });

  const expectedClosingMinor = openingBalanceMinor + totalMoneyInMinor - totalMoneyOutMinor;

  // Reconciliation summary if linked to a FinancialAccount
  let reconciliationSummary = null;
  if (financialAccount) {
    const stmtLines = await prisma.bankStatementLine.findMany({
      where: { branchId, financialAccountId: financialAccount.id },
      select: { matchStatus: true, moneyIn: true, moneyOut: true },
    });
    const unmatchedCount = stmtLines.filter((s: any) => s.matchStatus === 'UNMATCHED').length;
    const duplicateCount = stmtLines.filter((s: any) => s.matchStatus === 'DUPLICATE').length;
    const outstandingCount = stmtLines.filter((s: any) => s.matchStatus === 'OUTSTANDING').length;
    const matchedCount = stmtLines.filter((s: any) => s.matchStatus === 'MATCHED').length;
    reconciliationSummary = {
      totalStatementLines: stmtLines.length,
      matchedCount,
      unmatchedCount,
      duplicateCount,
      outstandingCount,
    };
  }

  return {
    reportType: 'account-statement',
    title: `Account Statement — ${financialAccount?.name || glAccount.name}`,
    period,
    generatedAt: new Date().toISOString(),
    account: {
      financialAccountId: financialAccount?.id || null,
      glAccountId: glAccount.id,
      code: glAccount.code,
      name: financialAccount?.name || glAccount.name,
      accountType: financialAccount?.accountType || glAccount.accountType,
      bankName: financialAccount?.bankName || null,
      accountNumber: financialAccount?.accountNumber || null,
    },
    openingBalance: fromMinor(openingBalanceMinor),
    transactions,
    rows: transactions,
    balances: {
      openingBalance: fromMinor(openingBalanceMinor),
      totalMoneyIn: fromMinor(totalMoneyInMinor),
      totalMoneyOut: fromMinor(totalMoneyOutMinor),
      closingBalance: fromMinor(runningMinor),
      reconcilesToFormula: runningMinor === expectedClosingMinor,
    },
    totals: {
      totalMoneyIn: fromMinor(totalMoneyInMinor),
      totalMoneyOut: fromMinor(totalMoneyOutMinor),
      closingBalance: fromMinor(runningMinor),
      reconcilesToFormula: runningMinor === expectedClosingMinor,
    },
    reconciliationSummary,
  };
}

/**
 * 7. BALANCE SHEET (STATEMENT OF FINANCIAL POSITION) — As-At-Date Report
 * Strictly verifies ASSETS = LIABILITIES + EQUITY / ACCUMULATED FUNDS.
 */
export async function getBalanceSheetReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);

  const asAt = filter.asAtDate ? new Date(filter.asAtDate) : filter.endDate ? new Date(filter.endDate) : new Date();
  asAt.setHours(23, 59, 59, 999);

  const [accounts, lines, unpostedInvoices, unpostedPayments, pendingExpenses] = await Promise.all([
    prisma.chartOfAccount.findMany({
      where: { branchId },
      orderBy: [{ code: 'asc' }],
    }),
    prisma.journalLine.findMany({
      where: {
        branchId,
        journalEntry: {
          branchId,
          status: { in: ['POSTED', 'REVERSED'] },
          entryDate: { lte: asAt },
        },
      },
      select: { accountId: true, debit: true, credit: true },
    }),
    prisma.invoice.count({ where: { branchId, journalEntryId: null, status: { not: 'voided' }, totalAmount: { gt: 0 } } }),
    prisma.payment.count({ where: { branchId, journalEntryId: null, status: 'SUCCESSFUL', amount: { gt: 0 } } }),
    prisma.officeTransaction.count({ where: { branchId, approvalStatus: 'PENDING_APPROVAL' } }),
  ]);

  const balMap = new Map<number, { debitMinor: number; creditMinor: number }>();
  for (const l of lines) {
    const cur = balMap.get(l.accountId) || { debitMinor: 0, creditMinor: 0 };
    cur.debitMinor += toMinor(l.debit);
    cur.creditMinor += toMinor(l.credit);
    balMap.set(l.accountId, cur);
  }

  const assets: any[] = [];
  const liabilities: any[] = [];
  const equity: any[] = [];

  let totalAssetsMinor = 0;
  let totalLiabilitiesMinor = 0;
  let totalEquityAccountsMinor = 0;
  let cumulativeIncomeMinor = 0;
  let cumulativeExpenseMinor = 0;

  for (const acc of accounts) {
    const m = balMap.get(acc.id) || { debitMinor: 0, creditMinor: 0 };
    if (acc.accountType === 'ASSET') {
      const valMinor = m.debitMinor - m.creditMinor;
      totalAssetsMinor += valMinor;
      if (valMinor !== 0 || acc.isControlAccount || ['1010', '1020', '1030', '1100'].includes(acc.code)) {
        assets.push({
          accountId: acc.id,
          code: acc.code,
          name: acc.name,
          subType: acc.subType,
          categoryGroup: acc.categoryGroup,
          balance: fromMinor(valMinor),
        });
      }
    } else if (acc.accountType === 'LIABILITY') {
      const valMinor = m.creditMinor - m.debitMinor;
      totalLiabilitiesMinor += valMinor;
      if (valMinor !== 0 || acc.isThirdPartyTrust) {
        liabilities.push({
          accountId: acc.id,
          code: acc.code,
          name: acc.name,
          subType: acc.subType,
          categoryGroup: acc.categoryGroup,
          isThirdPartyTrust: acc.isThirdPartyTrust,
          balance: fromMinor(valMinor),
        });
      }
    } else if (acc.accountType === 'EQUITY') {
      const valMinor = m.creditMinor - m.debitMinor;
      totalEquityAccountsMinor += valMinor;
      if (valMinor !== 0 || acc.code === '3010') {
        equity.push({
          accountId: acc.id,
          code: acc.code,
          name: acc.name,
          subType: acc.subType,
          categoryGroup: acc.categoryGroup,
          balance: fromMinor(valMinor),
        });
      }
    } else if (acc.accountType === 'INCOME') {
      // Credit minus Debit automatically subtracts Contra-Income (4900 Discounts/Waivers)
      cumulativeIncomeMinor += m.creditMinor - m.debitMinor;
    } else if (acc.accountType === 'EXPENSE') {
      cumulativeExpenseMinor += m.debitMinor - m.creditMinor;
    }
  }

  const currentPeriodSurplusMinor = cumulativeIncomeMinor - cumulativeExpenseMinor;
  equity.push({
    accountId: null,
    code: 'SURPLUS',
    name: currentPeriodSurplusMinor >= 0 ? 'Current-Period Net Surplus' : 'Current-Period Net Deficit',
    subType: 'CURRENT_SURPLUS',
    categoryGroup: 'Accumulated Funds',
    balance: fromMinor(currentPeriodSurplusMinor),
  });

  const totalEquityMinor = totalEquityAccountsMinor + currentPeriodSurplusMinor;
  const totalLiabilitiesAndEquityMinor = totalLiabilitiesMinor + totalEquityMinor;
  const imbalanceMinor = totalAssetsMinor - totalLiabilitiesAndEquityMinor;

  return {
    reportType: 'balance-sheet',
    title: 'Balance Sheet (Statement of Financial Position)',
    asAtDate: asAt.toISOString(),
    period: {
      periodType: 'as_at',
      startDate: null,
      endDate: asAt,
      sessionId: filter.sessionId || null,
      termId: null,
      label: `As at ${asAt.toISOString().split('T')[0]}`,
    },
    generatedAt: new Date().toISOString(),
    sections: {
      assets: { items: assets, subtotal: fromMinor(totalAssetsMinor), total: fromMinor(totalAssetsMinor) },
      liabilities: { items: liabilities, subtotal: fromMinor(totalLiabilitiesMinor), total: fromMinor(totalLiabilitiesMinor) },
      equity: {
        items: equity,
        subtotal: fromMinor(totalEquityMinor),
        total: fromMinor(totalEquityMinor),
        currentSurplusOrDeficit: fromMinor(currentPeriodSurplusMinor),
      },
    },
    equation: {
      totalAssets: fromMinor(totalAssetsMinor),
      totalLiabilities: fromMinor(totalLiabilitiesMinor),
      totalEquity: fromMinor(totalEquityMinor),
      totalLiabilitiesAndEquity: fromMinor(totalLiabilitiesAndEquityMinor),
      variance: fromMinor(imbalanceMinor),
      difference: fromMinor(imbalanceMinor),
      isBalanced: imbalanceMinor === 0,
    },
    diagnostics: {
      unpostedInvoices,
      unpostedPayments,
      pendingApprovalExpenses: pendingExpenses,
      imbalanceWarning:
        imbalanceMinor !== 0
          ? `Balance Sheet imbalance detected (₦${fromMinor(Math.abs(imbalanceMinor)).toLocaleString()}). Review Trial Balance & unposted entries.`
          : null,
    },
  };
}

/**
 * 8. TRANSACTION REPORT (Unified Searchable Operational Audit Report)
 * Clearly distinguishes pending, successful, failed, reversed, and refunded transactions.
 * Pending & failed transactions are excluded from completed money-in / money-out totals.
 */
export async function getTransactionReport(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);
  const period = resolveReportPeriod(filter);

  const dateBounds = period.startDate ? { gte: period.startDate, lte: period.endDate } : { lte: period.endDate };

  const [invoices, payments, officeTxs, refunds, adjustments, manualJournals, users, classes] = await Promise.all([
    prisma.invoice.findMany({
      where: {
        branchId,
        ...(period.periodType === 'termly'
          ? { ...(period.sessionId ? { sessionId: period.sessionId } : {}), ...(period.termId ? { termId: period.termId } : {}) }
          : { issuedAt: dateBounds }),
        ...(filter.classId ? { classId: Number(filter.classId) } : {}),
        ...(filter.feeGroupId ? { feeGroupId: Number(filter.feeGroupId) } : {}),
        ...(filter.studentId ? { studentId: Number(filter.studentId) } : {}),
      },
      include: { student: { select: { id: true, firstName: true, lastName: true, registerNo: true } } },
    }),
    prisma.payment.findMany({
      where: {
        branchId,
        paidAt: dateBounds,
        ...(filter.paymentMethod ? { method: { equals: filter.paymentMethod, mode: 'insensitive' } } : {}),
      },
      include: {
        invoice: {
          include: { student: { select: { id: true, firstName: true, lastName: true, registerNo: true } } },
        },
      },
    }),
    prisma.officeTransaction.findMany({
      where: {
        branchId,
        transactionDate: dateBounds,
      },
    }),
    prisma.feeRefund.findMany({
      where: { branchId, refundDate: dateBounds },
      include: { invoice: { include: { student: { select: { id: true, firstName: true, lastName: true, registerNo: true } } } } },
    }),
    prisma.feeAdjustment.findMany({
      where: { branchId, createdAt: dateBounds },
      include: { invoice: { include: { student: { select: { id: true, firstName: true, lastName: true, registerNo: true } } } } },
    }),
    prisma.journalEntry.findMany({
      where: {
        branchId,
        sourceType: { in: ['OPENING_BALANCE', 'MANUAL_JOURNAL', 'REVERSAL'] },
        entryDate: dateBounds,
      },
      include: { lines: { include: { account: { select: { code: true, name: true } } } } },
    }),
    prisma.user.findMany({ select: { id: true, username: true } }),
    prisma.class.findMany({ where: { branchId }, select: { id: true, name: true } }),
  ]);

  const userMap = new Map(users.map((u: any) => [u.id, u.username]));
  const classMap = new Map(classes.map((c: any) => [c.id, c.name]));

  const rows: any[] = [];

  for (const inv of invoices) {
    const studentName = inv.student ? `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim() : `Student #${inv.studentId}`;
    rows.push({
      id: `INV-${inv.id}`,
      sourceId: inv.id,
      sourceType: 'FEE_INVOICE',
      date: inv.issuedAt,
      reference: inv.invoiceNo,
      type: 'Fee invoice',
      description: `${inv.termLabel || getTermLabel(inv.termId)} Fee Invoice — ${studentName}`,
      payerPayee: studentName,
      studentId: inv.studentId,
      classId: inv.classId,
      className: inv.classId ? classMap.get(inv.classId) || null : null,
      feeGroupId: inv.feeGroupId,
      category: 'Tuition and school fees (Billed)',
      paymentMethod: 'Invoice',
      amount: Number(inv.totalAmount),
      moneyIn: 0, // Billed fee is receivable, NOT cash received
      moneyOut: 0,
      billedAmount: Number(inv.totalAmount),
      status: inv.status === 'voided' ? 'REVERSED' : inv.status.toUpperCase(),
      isCompletedCash: false,
      recordedBy: 'System/Admin',
      journalEntryId: inv.journalEntryId,
    });
  }

  for (const p of payments) {
    const inv = p.invoice;
    if (filter.classId && inv?.classId !== Number(filter.classId)) continue;
    if (filter.feeGroupId && inv?.feeGroupId !== Number(filter.feeGroupId)) continue;
    if (filter.studentId && inv?.studentId !== Number(filter.studentId)) continue;

    const studentName = inv?.student ? `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim() : `Student #${inv?.studentId || ''}`;
    const st = String(p.status || 'SUCCESSFUL').toUpperCase();
    const isCompleted = st === 'SUCCESSFUL' || st === 'REFUNDED';

    rows.push({
      id: `PAY-${p.id}`,
      sourceId: p.id,
      sourceType: 'FEE_PAYMENT',
      date: p.paidAt || p.createdAt,
      reference: p.reference || `RCPT-${p.id}`,
      type: 'Fee payment',
      description: `Fee Payment (${inv?.invoiceNo || p.invoiceId}) — ${studentName}`,
      payerPayee: studentName,
      studentId: inv?.studentId || null,
      classId: inv?.classId || null,
      className: inv?.classId ? classMap.get(inv.classId) || null : null,
      feeGroupId: inv?.feeGroupId || null,
      category: 'Tuition and school fees',
      paymentMethod: p.method || 'Cash',
      amount: Number(p.amount),
      moneyIn: isCompleted ? Number(p.amount) : 0,
      moneyOut: 0,
      status: st,
      isCompletedCash: isCompleted,
      recordedBy: p.receivedBy ? userMap.get(p.receivedBy) || `User #${p.receivedBy}` : 'Admin',
      journalEntryId: p.journalEntryId,
      reversalReason: p.reversalReason || null,
    });
  }

  for (const otx of officeTxs) {
    if (filter.studentId || filter.classId || filter.feeGroupId) continue;
    const isIncome = String(otx.type || 'EXPENSE').toUpperCase() === 'INCOME';
    const rawStatus = String(otx.approvalStatus || otx.status || 'POSTED').toUpperCase();
    const mappedStatus =
      otx.status === 'VOIDED' || rawStatus === 'REVERSED'
        ? 'REVERSED'
        : rawStatus === 'PENDING_APPROVAL'
          ? 'PENDING'
          : rawStatus === 'REJECTED'
            ? 'FAILED'
            : 'SUCCESSFUL';
    const isCompleted = mappedStatus === 'SUCCESSFUL';

    rows.push({
      id: `OTX-${otx.id}`,
      sourceId: otx.id,
      sourceType: isIncome ? 'OTHER_INCOME' : 'EXPENSE',
      date: otx.transactionDate || otx.createdAt,
      reference: otx.referenceNo || `VCH-${String(otx.id).padStart(5, '0')}`,
      type: isIncome ? (otx.isThirdPartyTrust ? 'Third-party trust receipt' : 'Other income') : 'Expense',
      description: otx.description || otx.voucherHeadName || (isIncome ? 'Other Income' : 'Expense'),
      payerPayee: otx.payeeVendor || (isIncome ? 'Payer' : 'Vendor'),
      studentId: null,
      classId: null,
      className: null,
      feeGroupId: null,
      category: otx.voucherHeadName || (isIncome ? 'Other Operating Income' : 'Other Expenses'),
      paymentMethod: otx.paymentMethod || 'Bank Transfer',
      amount: Number(otx.amount),
      moneyIn: isCompleted && isIncome ? Number(otx.amount) : 0,
      moneyOut: isCompleted && !isIncome ? Number(otx.amount) : 0,
      status: mappedStatus,
      isCompletedCash: isCompleted,
      recordedBy: otx.createdBy ? userMap.get(otx.createdBy) || `User #${otx.createdBy}` : 'Admin',
      attachmentUrl: otx.attachmentUrl || null,
      journalEntryId: otx.journalEntryId,
    });
  }

  for (const ref of refunds) {
    const inv = ref.invoice;
    if (filter.studentId && ref.studentId !== Number(filter.studentId)) continue;
    if (filter.classId && inv?.classId !== Number(filter.classId)) continue;
    const studentName = inv?.student ? `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim() : `Student #${ref.studentId}`;
    const st = ref.status === 'POSTED' ? 'REFUNDED' : ref.status === 'PENDING_APPROVAL' ? 'PENDING' : ref.status;
    const isCompleted = ref.status === 'POSTED';

    rows.push({
      id: `REF-${ref.id}`,
      sourceId: ref.id,
      sourceType: 'FEE_REFUND',
      date: ref.refundDate || ref.createdAt,
      reference: ref.reference,
      type: 'Refund',
      description: `Fee Refund (${inv?.invoiceNo || ref.invoiceId}) — ${studentName}: ${ref.reason}`,
      payerPayee: studentName,
      studentId: ref.studentId,
      classId: inv?.classId || null,
      className: inv?.classId ? classMap.get(inv.classId) || null : null,
      feeGroupId: inv?.feeGroupId || null,
      category: 'Fee Refund',
      paymentMethod: ref.method,
      amount: Number(ref.amount),
      moneyIn: 0,
      moneyOut: isCompleted ? Number(ref.amount) : 0,
      status: st,
      isCompletedCash: isCompleted,
      recordedBy: ref.createdBy ? userMap.get(ref.createdBy) || `User #${ref.createdBy}` : 'Admin',
      journalEntryId: ref.journalEntryId,
    });
  }

  for (const adj of adjustments) {
    const inv = adj.invoice;
    if (filter.studentId && adj.studentId !== Number(filter.studentId)) continue;
    const studentName = inv?.student ? `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim() : `Student #${adj.studentId}`;
    rows.push({
      id: `ADJ-${adj.id}`,
      sourceId: adj.id,
      sourceType: adj.adjustmentType === 'WAIVER' ? 'FEE_WAIVER' : 'FEE_DISCOUNT',
      date: adj.createdAt,
      reference: adj.reference,
      type: adj.adjustmentType === 'WAIVER' ? 'Fee waiver' : 'Fee discount',
      description: `${adj.adjustmentType} (${inv?.invoiceNo || adj.invoiceId}) — ${studentName}: ${adj.reason}`,
      payerPayee: studentName,
      studentId: adj.studentId,
      classId: inv?.classId || null,
      className: inv?.classId ? classMap.get(inv.classId) || null : null,
      feeGroupId: inv?.feeGroupId || null,
      category: 'Fee Discounts & Waivers',
      paymentMethod: 'Adjustment',
      amount: Number(adj.amount),
      moneyIn: 0,
      moneyOut: 0,
      status: adj.status === 'POSTED' ? 'SUCCESSFUL' : adj.status,
      isCompletedCash: false,
      recordedBy: adj.createdBy ? userMap.get(adj.createdBy) || `User #${adj.createdBy}` : 'Admin',
      journalEntryId: adj.journalEntryId,
    });
  }

  for (const je of manualJournals) {
    if (filter.studentId || filter.classId || filter.feeGroupId) continue;
    const totalDebit = je.lines.reduce((s: number, l: any) => s + Number(l.debit || 0), 0);
    rows.push({
      id: `JRN-${je.id}`,
      sourceId: je.id,
      sourceType: je.sourceType,
      date: je.entryDate,
      reference: je.reference || je.entryNo,
      type:
        je.sourceType === 'OPENING_BALANCE'
          ? 'Opening balance'
          : je.sourceType === 'REVERSAL'
            ? 'Reversal'
            : 'Journal entry',
      description: je.description,
      payerPayee: 'Ledger Entry',
      studentId: null,
      classId: null,
      className: null,
      feeGroupId: null,
      category: je.lines.map((l: any) => l.account?.name).filter(Boolean).slice(0, 2).join(' / '),
      paymentMethod: 'Journal',
      amount: totalDebit,
      moneyIn: 0,
      moneyOut: 0,
      status: je.status === 'POSTED' ? 'SUCCESSFUL' : je.status,
      isCompletedCash: false,
      recordedBy: je.createdBy ? userMap.get(je.createdBy) || `User #${je.createdBy}` : 'Admin',
      journalEntryId: je.id,
    });
  }

  // Apply interactive filters
  let filtered = rows;
  if (filter.transactionType && filter.transactionType !== 'all') {
    const tt = String(filter.transactionType).toUpperCase();
    filtered = filtered.filter((r) => r.sourceType === tt || r.type.toUpperCase().includes(tt));
  }
  if (filter.status && filter.status !== 'all') {
    const st = String(filter.status).toUpperCase();
    filtered = filtered.filter((r) => String(r.status).toUpperCase() === st);
  }
  if (filter.category && filter.category !== 'all') {
    const cat = String(filter.category).toLowerCase();
    filtered = filtered.filter((r) => String(r.category || '').toLowerCase().includes(cat));
  }
  if (filter.payerPayee && filter.payerPayee.trim()) {
    const pp = filter.payerPayee.trim().toLowerCase();
    filtered = filtered.filter((r) => String(r.payerPayee || '').toLowerCase().includes(pp));
  }
  if (filter.paymentMethod && filter.paymentMethod !== 'all') {
    const pm = String(filter.paymentMethod).toLowerCase();
    filtered = filtered.filter((r) => String(r.paymentMethod || '').toLowerCase().includes(pm));
  }
  if (filter.search && filter.search.trim()) {
    const q = filter.search.trim().toLowerCase();
    filtered = filtered.filter(
      (r) =>
        String(r.reference || '').toLowerCase().includes(q) ||
        String(r.description || '').toLowerCase().includes(q) ||
        String(r.payerPayee || '').toLowerCase().includes(q) ||
        String(r.category || '').toLowerCase().includes(q)
    );
  }

  filtered.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  const totalMoneyInMinor = filtered.reduce((s, r) => s + toMinor(r.moneyIn), 0);
  const totalMoneyOutMinor = filtered.reduce((s, r) => s + toMinor(r.moneyOut), 0);

  return {
    reportType: 'transactions',
    title: 'Transaction Report',
    period,
    generatedAt: new Date().toISOString(),
    transactions: filtered,
    totals: {
      count: filtered.length,
      completedCount: filtered.filter((r) => r.status === 'SUCCESSFUL' || r.status === 'REFUNDED').length,
      pendingOrFailedCount: filtered.filter((r) => r.status === 'PENDING' || r.status === 'FAILED').length,
      totalMoneyIn: fromMinor(totalMoneyInMinor),
      totalMoneyOut: fromMinor(totalMoneyOutMinor),
      netMovement: fromMinor(totalMoneyInMinor - totalMoneyOutMinor),
    },
  };
}

/**
 * Live Executive Financial Dashboard Summary (100% from GL — ZERO dummy variables)
 */
export async function getLiveAccountingDashboardSummary(prisma: any, branchId: number, filter: ReportFilter = {}) {
  await ensureBranchAccountingSeeded(prisma, branchId);
  await syncLegacyFinanceToLedger(prisma, branchId);

  const [incomeExp, balanceSheet, trialBalance, finAccounts, pendingApprovals] = await Promise.all([
    getIncomeAndExpensesReport(prisma, branchId, { ...filter, period: filter.period || 'all' }),
    getBalanceSheetReport(prisma, branchId, {}),
    getTrialBalanceReport(prisma, branchId, { period: 'all' }),
    prisma.financialAccount.findMany({
      where: { branchId, active: true },
      include: { glAccount: { select: { id: true, code: true, name: true } } },
      orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    }),
    Promise.all([
      prisma.officeTransaction.count({ where: { branchId, approvalStatus: 'PENDING_APPROVAL' } }),
      prisma.feeRefund.count({ where: { branchId, status: 'PENDING_APPROVAL' } }),
    ]),
  ]);

  const cashBankItems = balanceSheet.sections.assets.items.filter((a: any) =>
    ['CASH', 'BANK', 'GATEWAY'].includes(String(a.subType || ''))
  );
  const totalCashAndBank = fromMinor(cashBankItems.reduce((s: number, i: any) => s + toMinor(i.balance), 0));
  const receivableItem = balanceSheet.sections.assets.items.find((a: any) => a.code === '1100');
  const trustItem = balanceSheet.sections.liabilities.items.find((a: any) => a.isThirdPartyTrust);

  const assetBalanceByGlId = new Map<number, number>(
    balanceSheet.sections.assets.items.map((a: any) => [a.accountId, a.balance])
  );

  return {
    kpis: {
      totalIncome: incomeExp.totals.totalIncome,
      totalExpenses: incomeExp.totals.totalExpenses,
      netSurplusOrDeficit: incomeExp.totals.netSurplusOrDeficit,
      totalCashAndBank,
      studentReceivables: receivableItem?.balance || 0,
      thirdPartyTrustHeld: trustItem?.balance || 0,
      totalAssets: balanceSheet.equation.totalAssets,
      totalLiabilities: balanceSheet.equation.totalLiabilities,
      totalEquity: balanceSheet.equation.totalEquity,
      trialBalanceIsBalanced: trialBalance.totals.isBalanced,
      balanceSheetIsBalanced: balanceSheet.equation.isBalanced,
      pendingApprovalsCount: pendingApprovals[0] + pendingApprovals[1],
    },
    financialAccounts: finAccounts.map((fa: any) => ({
      id: fa.id,
      name: fa.name,
      accountType: fa.accountType,
      bankName: fa.bankName,
      accountName: fa.accountName,
      accountNumber: fa.accountNumber,
      glAccountId: fa.glAccountId,
      glCode: fa.glAccount?.code,
      isDefault: fa.isDefault,
      currentBalance: assetBalanceByGlId.get(fa.glAccountId) || 0,
    })),
    receivablesSummary: incomeExp.receivablesSummary,
  };
}
