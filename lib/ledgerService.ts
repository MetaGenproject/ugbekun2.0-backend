import prismaDefault from './prisma';

export const ACADEMIC_TERMS = [
  { id: 1, label: 'First Term' },
  { id: 2, label: 'Second Term' },
  { id: 3, label: 'Third Term' },
] as const;

export type AcademicTermId = 1 | 2 | 3;

export function parseTermId(input: unknown): AcademicTermId | null {
  if (input === null || input === undefined || input === '') return null;
  const num = Number(input);
  if (num === 1 || num === 2 || num === 3) return num;
  const s = String(input).trim().toLowerCase();
  if (s === '1' || s === 'first' || s === '1st' || s === 'first term' || s === '1st term') return 1;
  if (s === '2' || s === 'second' || s === '2nd' || s === 'second term' || s === '2nd term') return 2;
  if (s === '3' || s === 'third' || s === '3rd' || s === 'third term' || s === '3rd term') return 3;
  return null;
}

export function getTermLabel(termId: number | null | undefined): string {
  if (termId === 1) return 'First Term';
  if (termId === 2) return 'Second Term';
  if (termId === 3) return 'Third Term';
  return 'Unassigned Term';
}

export function toMinor(value: unknown): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function fromMinor(minor: number): number {
  return Math.round(minor) / 100;
}

export interface DefaultAccountDef {
  code: string;
  name: string;
  accountType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
  subType: string;
  categoryGroup: string;
  normalBalance: 'DEBIT' | 'CREDIT';
  description: string;
  isControlAccount?: boolean;
  isThirdPartyTrust?: boolean;
}

export const DEFAULT_COA_TEMPLATE: DefaultAccountDef[] = [
  // ASSETS (1xxx)
  { code: '1010', name: 'Cash on Hand', accountType: 'ASSET', subType: 'CASH', categoryGroup: 'Cash & Bank', normalBalance: 'DEBIT', description: 'Physical cash collected at the bursary/cash desk.' },
  { code: '1020', name: 'Main School Bank Account', accountType: 'ASSET', subType: 'BANK', categoryGroup: 'Cash & Bank', normalBalance: 'DEBIT', description: 'Primary school commercial bank account.' },
  { code: '1030', name: 'Payment Gateway Settlement', accountType: 'ASSET', subType: 'GATEWAY', categoryGroup: 'Cash & Bank', normalBalance: 'DEBIT', description: 'Online payment collections (Paystack / Flutterwave / POS) awaiting or settled.' },
  { code: '1100', name: 'Student Fee Receivables', accountType: 'ASSET', subType: 'RECEIVABLE', categoryGroup: 'Receivables', normalBalance: 'DEBIT', description: 'Control account for unpaid student fee invoices.', isControlAccount: true },
  { code: '1200', name: 'Inventory & Store Stock', accountType: 'ASSET', subType: 'INVENTORY', categoryGroup: 'Inventory', normalBalance: 'DEBIT', description: 'Tracked school store items, uniforms and books inventory.' },
  { code: '1500', name: 'Equipment, Furniture & Vehicles', accountType: 'ASSET', subType: 'FIXED_ASSET', categoryGroup: 'Fixed Assets', normalBalance: 'DEBIT', description: 'School capital assets including computers, furniture, vehicles and buildings.' },

  // LIABILITIES (2xxx)
  { code: '2010', name: 'Supplier / Accounts Payable', accountType: 'LIABILITY', subType: 'PAYABLE', categoryGroup: 'Payables', normalBalance: 'CREDIT', description: 'Unpaid supplier and vendor bills.' },
  { code: '2020', name: 'Accrued Salaries Payable', accountType: 'LIABILITY', subType: 'PAYABLE', categoryGroup: 'Payables', normalBalance: 'CREDIT', description: 'Accrued teaching and non-teaching staff salaries.' },
  { code: '2030', name: 'Loans Payable', accountType: 'LIABILITY', subType: 'PAYABLE', categoryGroup: 'Borrowings', normalBalance: 'CREDIT', description: 'Institutional loans and credit facilities.' },
  { code: '2040', name: 'Refundable Deposits', accountType: 'LIABILITY', subType: 'PAYABLE', categoryGroup: 'Deposits', normalBalance: 'CREDIT', description: 'Caution fees and refundable student/facility deposits.' },
  { code: '2110', name: 'PTA & Third-Party Funds Held', accountType: 'LIABILITY', subType: 'TRUST_LIABILITY', categoryGroup: 'Third-Party Trust Funds', normalBalance: 'CREDIT', description: 'PTA dues and third-party funds held in trust (not school income).', isThirdPartyTrust: true },
  { code: '2120', name: 'Student Advance / Overpayment Credits', accountType: 'LIABILITY', subType: 'PAYABLE', categoryGroup: 'Deposits', normalBalance: 'CREDIT', description: 'Overpaid student fees or advance payments held for future terms.' },

  // EQUITY / ACCUMULATED FUNDS (3xxx)
  { code: '3010', name: 'Opening Capital & Accumulated Funds', accountType: 'EQUITY', subType: 'OPENING_EQUITY', categoryGroup: 'Accumulated Funds', normalBalance: 'CREDIT', description: 'Opening balances and institutional capital funds.' },
  { code: '3020', name: 'Retained Surplus / (Deficit)', accountType: 'EQUITY', subType: 'RETAINED_SURPLUS', categoryGroup: 'Accumulated Funds', normalBalance: 'CREDIT', description: 'Accumulated prior-period operating surplus or deficit.' },

  // STANDARD INCOME CATEGORIES (4xxx)
  { code: '4010', name: 'Tuition and School Fees', accountType: 'INCOME', subType: 'INCOME', categoryGroup: 'Tuition and school fees', normalBalance: 'CREDIT', description: 'Tuition, admission, registration and other academic fees.' },
  { code: '4020', name: 'Levies and Activity Charges', accountType: 'INCOME', subType: 'INCOME', categoryGroup: 'Levies and activity charges', normalBalance: 'CREDIT', description: 'Development, examination, laboratory, sports and activity levies.' },
  { code: '4030', name: 'PTA-Related Receipts (School-Owned)', accountType: 'INCOME', subType: 'INCOME', categoryGroup: 'PTA-related receipts', normalBalance: 'CREDIT', description: 'PTA contributions belonging to the school (use 2110 if held in trust for PTA).' },
  { code: '4040', name: 'Donations and Grants', accountType: 'INCOME', subType: 'INCOME', categoryGroup: 'Donations and grants', normalBalance: 'CREDIT', description: 'Voluntary donations, sponsorships and grants.' },
  { code: '4050', name: 'Transport and Other Services', accountType: 'INCOME', subType: 'INCOME', categoryGroup: 'Transport and other services', normalBalance: 'CREDIT', description: 'Transport, meals, uniforms, books and after-school programmes.' },
  { code: '4060', name: 'Other Operating Income', accountType: 'INCOME', subType: 'INCOME', categoryGroup: 'Other operating income', normalBalance: 'CREDIT', description: 'Interest received, facility hire and other approved operating income.' },
  { code: '4900', name: 'Fee Discounts & Waivers', accountType: 'INCOME', subType: 'CONTRA_INCOME', categoryGroup: 'Fee discounts and waivers', normalBalance: 'DEBIT', description: 'Contra-income account for approved fee discounts, scholarships and waivers.' },

  // STANDARD EXPENSE CATEGORIES (5xxx)
  { code: '5010', name: 'Staff Salaries and Benefits', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Staff salaries and benefits', normalBalance: 'DEBIT', description: 'Teaching/non-teaching salaries, allowances, pensions and benefits.' },
  { code: '5020', name: 'Utilities', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Utilities', normalBalance: 'DEBIT', description: 'Electricity, water, internet and telephone.' },
  { code: '5030', name: 'Repairs and Maintenance', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Repairs and maintenance', normalBalance: 'DEBIT', description: 'Buildings, furniture, equipment, vehicles and routine maintenance.' },
  { code: '5040', name: 'Learning and Academic Materials', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Learning and academic materials', normalBalance: 'DEBIT', description: 'Books, stationery, printing, teaching aids and examination materials.' },
  { code: '5050', name: 'Operations and Administration', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Operations and administration', normalBalance: 'DEBIT', description: 'Office supplies, bank charges, software, licences and administration.' },
  { code: '5060', name: 'Transport and Logistics', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Transport and logistics', normalBalance: 'DEBIT', description: 'Fuel, vehicle servicing and transport operations.' },
  { code: '5070', name: 'Cleaning, Security and Welfare', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Cleaning, security and welfare', normalBalance: 'DEBIT', description: 'Cleaning supplies, security, health and student welfare.' },
  { code: '5080', name: 'Facilities and Capital Purchases', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Facilities and capital purchases', normalBalance: 'DEBIT', description: 'Facilities outlays and minor capital purchases (capitalize major assets to 1500).' },
  { code: '5090', name: 'Marketing and Events', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Marketing and events', normalBalance: 'DEBIT', description: 'Advertising, ceremonies, events and promotion.' },
  { code: '5100', name: 'Other Expenses', accountType: 'EXPENSE', subType: 'EXPENSE', categoryGroup: 'Other expenses', normalBalance: 'DEBIT', description: 'Approved operating items not covered by standard categories.' },
];

const seededBranches = new Map<number, number>();
const SEED_CACHE_TTL_MS = 5 * 60 * 1000;

export function invalidateBranchAccountingSeedCache(branchId?: number): void {
  if (branchId) seededBranches.delete(branchId);
  else seededBranches.clear();
}

export async function ensureBranchAccountingSeeded(prisma: any, branchId: number): Promise<void> {
  if (!branchId || !Number.isInteger(branchId)) return;
  const now = Date.now();
  const cached = seededBranches.get(branchId);
  if (cached && now - cached < SEED_CACHE_TTL_MS) return;

  const existingAccounts = await prisma.chartOfAccount.findMany({
    where: { branchId },
    select: { id: true, code: true },
  });
  const existingCodes = new Set(existingAccounts.map((a: any) => a.code));

  const missingCoa = DEFAULT_COA_TEMPLATE.filter((def) => !existingCodes.has(def.code));
  if (missingCoa.length > 0) {
    await prisma.chartOfAccount.createMany({
      data: missingCoa.map((def) => ({
        branchId,
        code: def.code,
        name: def.name,
        accountType: def.accountType,
        subType: def.subType,
        categoryGroup: def.categoryGroup,
        description: def.description,
        normalBalance: def.normalBalance,
        isSystem: true,
        isControlAccount: Boolean(def.isControlAccount),
        isThirdPartyTrust: Boolean(def.isThirdPartyTrust),
        active: true,
      })),
      skipDuplicates: true,
    });
  }

  const coaRows = await prisma.chartOfAccount.findMany({
    where: { branchId, code: { in: ['1010', '1020', '1030'] } },
    select: { id: true, code: true },
  });
  const coaByCode = new Map<string, number>(coaRows.map((r: any) => [r.code, r.id]));

  const existingFinAccounts = await prisma.financialAccount.findMany({
    where: { branchId },
    select: { id: true, accountType: true, glAccountId: true },
  });

  if (existingFinAccounts.length === 0) {
    const legacyBank = await prisma.schoolBank.findUnique({ where: { branchId } }).catch(() => null);
    const toCreate: any[] = [];
    if (coaByCode.get('1010')) {
      toCreate.push({
        branchId,
        name: 'Cash Desk (Cash on Hand)',
        accountType: 'CASH',
        glAccountId: coaByCode.get('1010')!,
        isDefault: false,
        active: true,
      });
    }
    if (coaByCode.get('1020')) {
      toCreate.push({
        branchId,
        name: legacyBank?.bankName ? `${legacyBank.bankName} (Main Bank)` : 'Main School Bank Account',
        accountType: 'BANK',
        bankName: legacyBank?.bankName || null,
        accountName: legacyBank?.accountName || null,
        accountNumber: legacyBank?.accountNumber || null,
        branchName: legacyBank?.branchName || null,
        sortCode: legacyBank?.sortCode || null,
        swiftCode: legacyBank?.swiftCode || null,
        glAccountId: coaByCode.get('1020')!,
        isDefault: true,
        active: true,
      });
    }
    if (coaByCode.get('1030')) {
      toCreate.push({
        branchId,
        name: 'Online Payment Gateway Settlement',
        accountType: 'PAYMENT_GATEWAY',
        glAccountId: coaByCode.get('1030')!,
        isDefault: false,
        active: true,
      });
    }
    if (toCreate.length > 0) {
      await prisma.financialAccount.createMany({ data: toCreate });
    }
  }

  // Ensure FinanceSettings exists (defaults to instant posting as confirmed)
  await prisma.financeSettings.upsert({
    where: { branchId },
    update: {},
    create: {
      branchId,
      requireExpenseApproval: false,
      expenseApprovalThreshold: 0,
      requireRefundApproval: false,
      requireJournalApproval: false,
      accountingBasis: 'ACCRUAL',
      defaultCurrency: 'NGN',
    },
  });

  seededBranches.set(branchId, now);
}

export async function getAccountByCode(tx: any, branchId: number, code: string) {
  const acc = await tx.chartOfAccount.findUnique({
    where: { branchId_code: { branchId, code } },
  });
  if (!acc) {
    throw new Error(`Chart of account '${code}' not found for school branch ${branchId}.`);
  }
  return acc;
}

export async function resolveFinancialAccountForMethod(
  tx: any,
  branchId: number,
  method?: string | null,
  explicitFinancialAccountId?: number | null
) {
  if (explicitFinancialAccountId && Number.isInteger(Number(explicitFinancialAccountId))) {
    const found = await tx.financialAccount.findFirst({
      where: { id: Number(explicitFinancialAccountId), branchId, active: true },
      include: { glAccount: true },
    });
    if (found) return found;
  }

  const m = String(method || '').toLowerCase().trim();
  let preferredType: 'CASH' | 'BANK' | 'PAYMENT_GATEWAY' = 'BANK';
  if (m.includes('cash')) {
    preferredType = 'CASH';
  } else if (m.includes('paystack') || m.includes('flutterwave') || m.includes('online') || m.includes('gateway')) {
    preferredType = 'PAYMENT_GATEWAY';
  }

  const matched = await tx.financialAccount.findFirst({
    where: { branchId, accountType: preferredType, active: true },
    orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    include: { glAccount: true },
  });
  if (matched) return matched;

  const fallback = await tx.financialAccount.findFirst({
    where: { branchId, active: true },
    orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    include: { glAccount: true },
  });
  if (!fallback) {
    throw new Error('No active financial account configured for this school.');
  }
  return fallback;
}

export function classifyFeeIncomeAccountCode(feeName: string, isThirdPartyTrust = false): string {
  if (isThirdPartyTrust) return '2110';
  const n = String(feeName || '').toLowerCase();
  if (n.includes('pta')) return '4030';
  if (n.includes('transport') || n.includes('bus') || n.includes('meal') || n.includes('uniform') || n.includes('book') || n.includes('feeding')) return '4050';
  if (n.includes('levy') || n.includes('exam') || n.includes('lab') || n.includes('sport') || n.includes('dev') || n.includes('activity') || n.includes('excursion')) return '4020';
  if (n.includes('donation') || n.includes('grant')) return '4040';
  return '4010';
}

export function classifyOfficeHeadAccountCode(type: string, headName: string, isThirdPartyTrust = false): string {
  const n = String(headName || '').toLowerCase();
  if (type === 'INCOME') {
    if (isThirdPartyTrust) return '2110';
    if (n.includes('tuition') || n.includes('school fee') || n.includes('admission')) return '4010';
    if (n.includes('levy') || n.includes('activity') || n.includes('exam') || n.includes('sport')) return '4020';
    if (n.includes('pta')) return '4030';
    if (n.includes('donat') || n.includes('grant') || n.includes('sponsor')) return '4040';
    if (n.includes('transport') || n.includes('bus') || n.includes('uniform') || n.includes('book') || n.includes('meal')) return '4050';
    return '4060';
  }
  if (n.includes('salar') || n.includes('payroll') || n.includes('staff') || n.includes('pension') || n.includes('allowance')) return '5010';
  if (n.includes('utilit') || n.includes('electric') || n.includes('water') || n.includes('internet') || n.includes('power') || n.includes('nepa') || n.includes('phcn')) return '5020';
  if (n.includes('repair') || n.includes('mainten')) return '5030';
  if (n.includes('book') || n.includes('stationer') || n.includes('print') || n.includes('academic') || n.includes('learning') || n.includes('exam')) return '5040';
  if (n.includes('office') || n.includes('bank charge') || n.includes('software') || n.includes('admin') || n.includes('licen')) return '5050';
  if (n.includes('fuel') || n.includes('diesel') || n.includes('transport') || n.includes('logistic') || n.includes('vehicle')) return '5060';
  if (n.includes('clean') || n.includes('secur') || n.includes('welfare') || n.includes('health') || n.includes('medical')) return '5070';
  if (n.includes('capital') || n.includes('furnit') || n.includes('computer') || n.includes('equip') || n.includes('facilit') || n.includes('building')) return '5080';
  if (n.includes('market') || n.includes('event') || n.includes('advert') || n.includes('ceremon')) return '5090';
  return '5100';
}

export async function assertDateNotInClosedPeriod(tx: any, branchId: number, entryDate: Date): Promise<void> {
  const closedPeriod = await tx.accountingPeriod.findFirst({
    where: {
      branchId,
      status: 'CLOSED',
      startDate: { lte: entryDate },
      endDate: { gte: entryDate },
    },
    select: { id: true, name: true, startDate: true, endDate: true },
  });
  if (closedPeriod) {
    throw new Error(
      `Accounting period "${closedPeriod.name}" is closed and locked. Reopen the period with authorisation before posting entries dated ${entryDate.toISOString().split('T')[0]}.`
    );
  }
}

export async function generateBranchSequenceRef(
  tx: any,
  branchId: number,
  prefix: string,
  model: 'journalEntry' | 'payment' | 'feeRefund' | 'feeAdjustment' | 'officeTransaction' = 'journalEntry'
): Promise<string> {
  const branch = await tx.branch.findUnique({ where: { id: branchId }, select: { code: true } });
  const branchCode = (branch?.code || `B${branchId}`).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
  const year = new Date().getFullYear();
  const stem = `${prefix}-${branchCode}-${year}-`;

  let latestRef: string | null = null;
  if (model === 'journalEntry') {
    const row = await tx.journalEntry.findFirst({
      where: { branchId, entryNo: { startsWith: stem } },
      orderBy: { entryNo: 'desc' },
      select: { entryNo: true },
    });
    latestRef = row?.entryNo || null;
  } else if (model === 'feeRefund') {
    const row = await tx.feeRefund.findFirst({
      where: { branchId, reference: { startsWith: stem } },
      orderBy: { reference: 'desc' },
      select: { reference: true },
    });
    latestRef = row?.reference || null;
  } else if (model === 'feeAdjustment') {
    const row = await tx.feeAdjustment.findFirst({
      where: { branchId, reference: { startsWith: stem } },
      orderBy: { reference: 'desc' },
      select: { reference: true },
    });
    latestRef = row?.reference || null;
  } else if (model === 'officeTransaction') {
    const row = await tx.officeTransaction.findFirst({
      where: { branchId, referenceNo: { startsWith: stem } },
      orderBy: { referenceNo: 'desc' },
      select: { referenceNo: true },
    });
    latestRef = row?.referenceNo || null;
  } else if (model === 'payment') {
    const row = await tx.payment.findFirst({
      where: { branchId, reference: { startsWith: stem } },
      orderBy: { reference: 'desc' },
      select: { reference: true },
    });
    latestRef = row?.reference || null;
  }

  let seq = 1;
  if (latestRef) {
    const tail = latestRef.slice(stem.length);
    const parsed = parseInt(tail, 10);
    if (!isNaN(parsed) && parsed > 0) seq = parsed + 1;
  }

  return `${stem}${String(seq).padStart(5, '0')}`;
}

export interface AuditActor {
  id?: number | null;
  name?: string | null;
  role?: number | null;
  ipAddress?: string | null;
}

export async function recordFinanceAudit(
  tx: any,
  params: {
    branchId: number;
    actor?: AuditActor;
    action: string;
    entityType: string;
    entityId?: string | number | null;
    reference?: string | null;
    reason?: string | null;
    metadata?: Record<string, any> | null;
  }
) {
  await tx.financeAuditLog.create({
    data: {
      branchId: params.branchId,
      actorId: params.actor?.id ? Number(params.actor.id) : null,
      actorName: params.actor?.name || (params.actor?.id ? `User #${params.actor.id}` : 'System'),
      actorRole: params.actor?.role ? Number(params.actor.role) : null,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId !== undefined && params.entityId !== null ? String(params.entityId) : null,
      reference: params.reference || null,
      reason: params.reason || null,
      metadataJson: params.metadata ? JSON.stringify(params.metadata) : null,
      ipAddress: params.actor?.ipAddress || null,
    },
  });
}

export interface JournalLineInput {
  accountId: number;
  debit?: number;
  credit?: number;
  memo?: string | null;
  studentId?: number | null;
  classId?: number | null;
  feeGroupId?: number | null;
  payerPayee?: string | null;
  paymentMethod?: string | null;
  financialAccountId?: number | null;
}

export interface PostJournalParams {
  branchId: number;
  entryDate?: Date | string;
  sessionId?: number | null;
  termId?: number | null;
  sourceType: string;
  sourceId?: number | null;
  reference?: string | null;
  description: string;
  lines: JournalLineInput[];
  status?: 'DRAFT' | 'PENDING_APPROVAL' | 'POSTED';
  actor?: AuditActor;
  skipPeriodCheck?: boolean;
  skipAudit?: boolean;
}

export async function postJournalEntry(tx: any, params: PostJournalParams) {
  const { branchId, lines, sourceType, sourceId, description, status = 'POSTED', actor } = params;
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new Error('A journal entry must contain at least two lines (debit and credit).');
  }

  let totalDebitMinor = 0;
  let totalCreditMinor = 0;
  const accountIds = new Set<number>();

  const normalizedLines = lines.map((line) => {
    const debitMinor = toMinor(line.debit || 0);
    const creditMinor = toMinor(line.credit || 0);
    if (debitMinor < 0 || creditMinor < 0) {
      throw new Error('Journal line debit/credit amounts cannot be negative.');
    }
    if (debitMinor === 0 && creditMinor === 0) {
      throw new Error('Every journal line must have a non-zero debit or credit amount.');
    }
    if (debitMinor > 0 && creditMinor > 0) {
      throw new Error('A single journal line cannot carry both a debit and a credit simultaneously.');
    }
    totalDebitMinor += debitMinor;
    totalCreditMinor += creditMinor;
    accountIds.add(Number(line.accountId));
    return {
      ...line,
      accountId: Number(line.accountId),
      debit: fromMinor(debitMinor),
      credit: fromMinor(creditMinor),
    };
  });

  if (totalDebitMinor <= 0) {
    throw new Error('Journal entry total must be greater than zero.');
  }
  if (totalDebitMinor !== totalCreditMinor) {
    throw new Error(
      `Unbalanced journal entry rejected: Total Debits (${fromMinor(totalDebitMinor).toFixed(2)}) != Total Credits (${fromMinor(totalCreditMinor).toFixed(2)}).`
    );
  }

  // Enforce tenant scoping on every account referenced
  const validAccounts = await tx.chartOfAccount.findMany({
    where: { branchId, id: { in: Array.from(accountIds) } },
    select: { id: true },
  });
  if (validAccounts.length !== accountIds.size) {
    throw new Error('One or more ledger accounts do not belong to this school.');
  }

  const entryDate = params.entryDate ? new Date(params.entryDate) : new Date();
  if (status === 'POSTED' && !params.skipPeriodCheck) {
    await assertDateNotInClosedPeriod(tx, branchId, entryDate);
  }

  const entryNo = await generateBranchSequenceRef(tx, branchId, 'JRN', 'journalEntry');

  const entry = await tx.journalEntry.create({
    data: {
      branchId,
      entryNo,
      entryDate,
      sessionId: params.sessionId ?? null,
      termId: params.termId ?? null,
      sourceType,
      sourceId: sourceId ?? null,
      reference: params.reference || entryNo,
      description,
      status,
      createdBy: actor?.id ? Number(actor.id) : null,
      approvedBy: status === 'POSTED' && actor?.id ? Number(actor.id) : null,
      approvedAt: status === 'POSTED' ? new Date() : null,
      postedAt: status === 'POSTED' ? new Date() : null,
      lines: {
        create: normalizedLines.map((l) => ({
          branchId,
          accountId: l.accountId,
          debit: l.debit,
          credit: l.credit,
          memo: l.memo || description,
          studentId: l.studentId ?? null,
          classId: l.classId ?? null,
          feeGroupId: l.feeGroupId ?? null,
          payerPayee: l.payerPayee || null,
          paymentMethod: l.paymentMethod || null,
          financialAccountId: l.financialAccountId ?? null,
        })),
      },
    },
    include: {
      lines: {
        include: { account: { select: { id: true, code: true, name: true, accountType: true } } },
      },
    },
  });

  if (!params.skipAudit) {
    await recordFinanceAudit(tx, {
      branchId,
      actor,
      action: status === 'POSTED' ? 'JOURNAL_POSTED' : 'JOURNAL_CREATED',
      entityType: 'JournalEntry',
      entityId: entry.id,
      reference: entry.entryNo,
      metadata: {
        sourceType,
        sourceId,
        amount: fromMinor(totalDebitMinor),
        status,
      },
    });
  }

  return entry;
}

export async function reverseJournalEntry(
  tx: any,
  params: {
    branchId: number;
    journalEntryId: number;
    reason: string;
    actor?: AuditActor;
    entryDate?: Date;
  }
) {
  const { branchId, journalEntryId, reason, actor } = params;
  if (!reason || !reason.trim()) {
    throw new Error('A reversal reason is mandatory for audit compliance.');
  }

  const original = await tx.journalEntry.findFirst({
    where: { id: journalEntryId, branchId },
    include: { lines: true },
  });
  if (!original) {
    throw new Error('Original journal entry not found for this school.');
  }
  if (original.status === 'REVERSED') {
    throw new Error(`Journal entry ${original.entryNo} has already been reversed.`);
  }
  if (original.status !== 'POSTED') {
    throw new Error(`Only POSTED journal entries can be reversed (current status: ${original.status}).`);
  }

  const reversalDate = params.entryDate || new Date();
  await assertDateNotInClosedPeriod(tx, branchId, reversalDate);

  const reversal = await postJournalEntry(tx, {
    branchId,
    entryDate: reversalDate,
    sessionId: original.sessionId,
    termId: original.termId,
    sourceType: 'REVERSAL',
    sourceId: original.id,
    reference: `REV-${original.reference || original.entryNo}`,
    description: `Reversal of ${original.entryNo}: ${reason.trim()}`,
    status: 'POSTED',
    actor,
    skipAudit: true,
    lines: original.lines.map((l: any) => ({
      accountId: l.accountId,
      debit: Number(l.credit || 0),
      credit: Number(l.debit || 0),
      memo: `Reversal: ${l.memo || original.description}`,
      studentId: l.studentId,
      classId: l.classId,
      feeGroupId: l.feeGroupId,
      payerPayee: l.payerPayee,
      paymentMethod: l.paymentMethod,
      financialAccountId: l.financialAccountId,
    })),
  });

  await tx.journalEntry.update({
    where: { id: original.id },
    data: {
      status: 'REVERSED',
      reversedEntryId: reversal.id,
      reversalReason: reason.trim(),
    },
  });

  await tx.journalEntry.update({
    where: { id: reversal.id },
    data: {
      reversedEntryId: original.id,
      reversalReason: reason.trim(),
    },
  });

  await recordFinanceAudit(tx, {
    branchId,
    actor,
    action: 'JOURNAL_REVERSED',
    entityType: 'JournalEntry',
    entityId: original.id,
    reference: original.entryNo,
    reason: reason.trim(),
    metadata: { reversalEntryId: reversal.id, reversalEntryNo: reversal.entryNo },
  });

  return reversal;
}

/**
 * Idempotently maps any existing school invoices, successful payments, and posted
 * office income/expense transactions that do not yet have a JournalEntry into
 * balanced double-entry postings. Never guesses missing session/term on legacy fees.
 */
export async function syncLegacyFinanceToLedger(prisma: any = prismaDefault, branchId: number) {
  await ensureBranchAccountingSeeded(prisma, branchId);

  const coa = await prisma.chartOfAccount.findMany({
    where: { branchId },
    select: { id: true, code: true },
  });
  const coaMap = new Map<string, number>(coa.map((a: any) => [a.code, a.id]));
  const receivableId = coaMap.get('1100');
  if (!receivableId) return { syncedInvoices: 0, syncedPayments: 0, syncedOfficeTxs: 0 };

  let syncedInvoices = 0;
  let syncedPayments = 0;
  let syncedOfficeTxs = 0;

  // 1. Unposted non-voided Invoices -> Dr 1100 Receivables / Cr Fee Income (or 2110 Trust)
  const unpostedInvoices = await prisma.invoice.findMany({
    where: {
      branchId,
      journalEntryId: null,
      status: { not: 'voided' },
      totalAmount: { gt: 0 },
    },
    include: {
      student: { select: { firstName: true, lastName: true } },
      items: { include: { feeType: { select: { name: true, incomeAccountId: true, isThirdPartyTrust: true } } } },
    },
    orderBy: { issuedAt: 'asc' },
  });

  for (const inv of unpostedInvoices) {
    try {
      await prisma.$transaction(async (tx: any) => {
        const studentName = inv.student ? `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim() : `Student #${inv.studentId}`;
        const creditByAccount = new Map<number, number>();
        const activeItems = (inv.items || []).filter((it: any) => it.active !== false);

        if (activeItems.length > 0) {
          for (const item of activeItems) {
            const amtMinor = toMinor(item.amount);
            if (amtMinor <= 0) continue;
            const accId =
              item.feeType?.incomeAccountId ||
              coaMap.get(classifyFeeIncomeAccountCode(item.feeType?.name || item.description, Boolean(item.feeType?.isThirdPartyTrust))) ||
              coaMap.get('4010')!;
            creditByAccount.set(accId, (creditByAccount.get(accId) || 0) + amtMinor);
          }
        }

        const totalInvMinor = toMinor(inv.totalAmount);
        let sumCreditsMinor = Array.from(creditByAccount.values()).reduce((a, b) => a + b, 0);
        if (sumCreditsMinor !== totalInvMinor) {
          const fallbackAcc = coaMap.get('4010')!;
          creditByAccount.clear();
          creditByAccount.set(fallbackAcc, totalInvMinor);
          sumCreditsMinor = totalInvMinor;
        }
        if (sumCreditsMinor <= 0) return;

        const lines: JournalLineInput[] = [
          {
            accountId: receivableId,
            debit: fromMinor(sumCreditsMinor),
            memo: `Fee invoice ${inv.invoiceNo} — ${studentName}`,
            studentId: inv.studentId,
            classId: inv.classId,
            feeGroupId: inv.feeGroupId,
            payerPayee: studentName,
          },
          ...Array.from(creditByAccount.entries()).map(([accId, minor]) => ({
            accountId: accId,
            credit: fromMinor(minor),
            memo: `Fee billed (${inv.invoiceNo}) — ${studentName}`,
            studentId: inv.studentId,
            classId: inv.classId,
            feeGroupId: inv.feeGroupId,
            payerPayee: studentName,
          })),
        ];

        const je = await postJournalEntry(tx, {
          branchId,
          entryDate: inv.issuedAt || inv.createdAt,
          sessionId: inv.sessionId,
          termId: inv.termId ?? parseTermId(inv.termLabel),
          sourceType: 'FEE_INVOICE',
          sourceId: inv.id,
          reference: inv.invoiceNo,
          description: `Fee Invoice ${inv.invoiceNo} — ${studentName}`,
          lines,
          skipPeriodCheck: true,
          skipAudit: true,
        });

        await tx.invoice.update({
          where: { id: inv.id },
          data: { journalEntryId: je.id },
        });
        syncedInvoices++;
      });
    } catch (err) {
      console.error(`[LEDGER BACKFILL] Skipped invoice #${inv.id}:`, err);
    }
  }

  // 2. Unposted SUCCESSFUL Payments -> Dr Cash/Bank/Gateway / Cr 1100 Receivables
  const unpostedPayments = await prisma.payment.findMany({
    where: {
      branchId,
      journalEntryId: null,
      status: { in: ['SUCCESSFUL', 'successful'] },
      amount: { gt: 0 },
    },
    include: {
      invoice: {
        include: {
          student: { select: { firstName: true, lastName: true } },
        },
      },
    },
    orderBy: { paidAt: 'asc' },
  });

  for (const pay of unpostedPayments) {
    try {
      await prisma.$transaction(async (tx: any) => {
        const finAcc = await resolveFinancialAccountForMethod(tx, branchId, pay.method, pay.financialAccountId);
        const studentName = pay.invoice?.student
          ? `${pay.invoice.student.firstName || ''} ${pay.invoice.student.lastName || ''}`.trim()
          : `Student #${pay.invoice?.studentId || ''}`;
        const amt = fromMinor(toMinor(pay.amount));
        if (amt <= 0) return;

        const ref = pay.reference || `RCPT-${pay.id}`;
        const je = await postJournalEntry(tx, {
          branchId,
          entryDate: pay.paidAt || pay.createdAt,
          sessionId: pay.invoice?.sessionId ?? null,
          termId: pay.invoice?.termId ?? parseTermId(pay.invoice?.termLabel),
          sourceType: 'FEE_PAYMENT',
          sourceId: pay.id,
          reference: ref,
          description: `Fee Payment (${pay.invoice?.invoiceNo || `INV-${pay.invoiceId}`}) — ${studentName}`,
          skipPeriodCheck: true,
          skipAudit: true,
          lines: [
            {
              accountId: finAcc.glAccountId,
              debit: amt,
              memo: `Fee payment received via ${pay.method} — ${studentName}`,
              studentId: pay.invoice?.studentId ?? null,
              classId: pay.invoice?.classId ?? null,
              feeGroupId: pay.invoice?.feeGroupId ?? null,
              payerPayee: studentName,
              paymentMethod: pay.method,
              financialAccountId: finAcc.id,
            },
            {
              accountId: receivableId,
              credit: amt,
              memo: `Receivable settled (${pay.invoice?.invoiceNo || pay.invoiceId}) — ${studentName}`,
              studentId: pay.invoice?.studentId ?? null,
              classId: pay.invoice?.classId ?? null,
              feeGroupId: pay.invoice?.feeGroupId ?? null,
              payerPayee: studentName,
              paymentMethod: pay.method,
            },
          ],
        });

        await tx.payment.update({
          where: { id: pay.id },
          data: {
            journalEntryId: je.id,
            financialAccountId: finAcc.id,
            status: 'SUCCESSFUL',
          },
        });
        syncedPayments++;
      });
    } catch (err) {
      console.error(`[LEDGER BACKFILL] Skipped payment #${pay.id}:`, err);
    }
  }

  // 3. Unposted OfficeTransactions (Other Income & Expenses)
  const unpostedTxs = await prisma.officeTransaction.findMany({
    where: {
      branchId,
      journalEntryId: null,
      status: { in: ['POSTED', 'AMENDED'] },
      approvalStatus: { in: ['POSTED', 'APPROVED'] },
      amount: { gt: 0 },
    },
    orderBy: { transactionDate: 'asc' },
  });

  for (const otx of unpostedTxs) {
    try {
      await prisma.$transaction(async (tx: any) => {
        const finAcc = await resolveFinancialAccountForMethod(tx, branchId, otx.paymentMethod, otx.financialAccountId);
        const amt = fromMinor(toMinor(otx.amount));
        if (amt <= 0) return;

        const isIncome = String(otx.type || 'EXPENSE').toUpperCase() === 'INCOME';
        const targetGlId =
          otx.glAccountId ||
          coaMap.get(classifyOfficeHeadAccountCode(isIncome ? 'INCOME' : 'EXPENSE', otx.voucherHeadName || '', Boolean(otx.isThirdPartyTrust))) ||
          coaMap.get(isIncome ? '4060' : '5100')!;

        const ref = otx.referenceNo || `VCH-${String(otx.id).padStart(5, '0')}`;
        const desc = otx.description || `${otx.voucherHeadName || (isIncome ? 'Other Income' : 'School Expense')}`;

        const lines: JournalLineInput[] = isIncome
          ? [
              {
                accountId: finAcc.glAccountId,
                debit: amt,
                memo: desc,
                payerPayee: otx.payeeVendor || 'Payer',
                paymentMethod: otx.paymentMethod,
                financialAccountId: finAcc.id,
              },
              {
                accountId: targetGlId,
                credit: amt,
                memo: desc,
                payerPayee: otx.payeeVendor || 'Payer',
                paymentMethod: otx.paymentMethod,
              },
            ]
          : [
              {
                accountId: targetGlId,
                debit: amt,
                memo: desc,
                payerPayee: otx.payeeVendor || 'Vendor',
                paymentMethod: otx.paymentMethod,
              },
              {
                accountId: finAcc.glAccountId,
                credit: amt,
                memo: desc,
                payerPayee: otx.payeeVendor || 'Vendor',
                paymentMethod: otx.paymentMethod,
                financialAccountId: finAcc.id,
              },
            ];

        const je = await postJournalEntry(tx, {
          branchId,
          entryDate: otx.transactionDate || otx.createdAt,
          sessionId: otx.sessionId,
          termId: otx.termId,
          sourceType: isIncome ? 'OTHER_INCOME' : 'EXPENSE',
          sourceId: otx.id,
          reference: ref,
          description: desc,
          lines,
          skipPeriodCheck: true,
          skipAudit: true,
        });

        await tx.officeTransaction.update({
          where: { id: otx.id },
          data: {
            journalEntryId: je.id,
            financialAccountId: finAcc.id,
            glAccountId: targetGlId,
          },
        });
        syncedOfficeTxs++;
      });
    } catch (err) {
      console.error(`[LEDGER BACKFILL] Skipped officeTx #${otx.id}:`, err);
    }
  }

  return { syncedInvoices, syncedPayments, syncedOfficeTxs };
}

