import PDFDocument from 'pdfkit';
import {
  assertDateNotInClosedPeriod,
  AuditActor,
  classifyFeeIncomeAccountCode,
  ensureBranchAccountingSeeded,
  fromMinor,
  generateBranchSequenceRef,
  getAccountByCode,
  getTermLabel,
  JournalLineInput,
  parseTermId,
  postJournalEntry,
  recordFinanceAudit,
  resolveFinancialAccountForMethod,
  reverseJournalEntry,
  toMinor,
} from './ledgerService';

/**
 * Generates a unique invoice number for a branch.
 * Format: INV/<BRANCH_CODE>/<YEAR>/<SEQUENCE> (e.g., INV/MTGA/2026/00001)
 */
export async function generateInvoiceNumber(prisma: any, branchId: number): Promise<string> {
  const branch = await prisma.branch.findUnique({
    where: { id: branchId },
    select: { code: true },
  });

  const branchCode = (branch?.code || `B${branchId}`).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8);
  const year = new Date().getFullYear();
  const prefix = `INV/${branchCode}/${year}/`;

  const highestInvoice = await prisma.invoice.findFirst({
    where: {
      invoiceNo: {
        startsWith: prefix,
      },
    },
    orderBy: {
      invoiceNo: 'desc',
    },
    select: {
      invoiceNo: true,
    },
  });

  let nextSequence = 1;
  if (highestInvoice?.invoiceNo) {
    const parts = highestInvoice.invoiceNo.split('/');
    const lastPart = parts[parts.length - 1];
    const currentSequence = parseInt(lastPart, 10);
    if (!isNaN(currentSequence)) {
      nextSequence = currentSequence + 1;
    }
  }

  const paddedSequence = String(nextSequence).padStart(5, '0');
  return `${prefix}${paddedSequence}`;
}

export function computeInvoiceStatus(args: {
  totalAmount: number;
  paidAmount: number;
  discountAmount?: number;
  waivedAmount?: number;
  refundedAmount?: number;
  voidedAt?: Date | null;
}): { balanceAmount: number; status: string } {
  if (args.voidedAt) {
    return { balanceAmount: 0, status: 'voided' };
  }
  const totalMinor = toMinor(args.totalAmount);
  const netPaidMinor = Math.max(0, toMinor(args.paidAmount) - toMinor(args.refundedAmount || 0));
  const discountMinor = toMinor(args.discountAmount || 0);
  const waivedMinor = toMinor(args.waivedAmount || 0);
  const netBilledMinor = Math.max(0, totalMinor - discountMinor - waivedMinor);
  const balanceMinor = Math.max(0, netBilledMinor - netPaidMinor);

  if (netBilledMinor === 0 && totalMinor > 0 && waivedMinor + discountMinor >= totalMinor) {
    return { balanceAmount: 0, status: 'waived' };
  }
  if (balanceMinor <= 0 && totalMinor > 0) {
    return { balanceAmount: 0, status: 'paid' };
  }
  if (netPaidMinor > 0) {
    return { balanceAmount: fromMinor(balanceMinor), status: 'partial' };
  }
  return { balanceAmount: fromMinor(balanceMinor), status: 'unpaid' };
}

async function buildInvoiceBillingLines(
  tx: any,
  branchId: number,
  studentId: number,
  studentName: string,
  invoiceNo: string,
  feeTypes: Array<{ id: number; name: string; amount: any; incomeAccountId?: number | null; isThirdPartyTrust?: boolean }>,
  classId?: number | null,
  feeGroupId?: number | null
): Promise<{ lines: JournalLineInput[]; totalMinor: number }> {
  const coaRows = await tx.chartOfAccount.findMany({
    where: { branchId },
    select: { id: true, code: true },
  });
  const coaMap = new Map<string, number>(coaRows.map((a: any) => [a.code, a.id]));
  const receivableId = coaMap.get('1100');
  if (!receivableId) {
    throw new Error('Student Fee Receivables control account (1100) is missing.');
  }

  const creditByAccount = new Map<number, number>();
  let totalMinor = 0;

  for (const ft of feeTypes) {
    const amtMinor = toMinor(ft.amount);
    if (amtMinor <= 0) continue;
    totalMinor += amtMinor;
    const accId =
      ft.incomeAccountId ||
      coaMap.get(classifyFeeIncomeAccountCode(ft.name, Boolean(ft.isThirdPartyTrust))) ||
      coaMap.get('4010')!;
    creditByAccount.set(accId, (creditByAccount.get(accId) || 0) + amtMinor);
  }

  const lines: JournalLineInput[] = [];
  if (totalMinor > 0) {
    lines.push({
      accountId: receivableId,
      debit: fromMinor(totalMinor),
      memo: `Fee billed (${invoiceNo}) — ${studentName}`,
      studentId,
      classId: classId ?? null,
      feeGroupId: feeGroupId ?? null,
      payerPayee: studentName,
    });
    for (const [accId, minor] of creditByAccount.entries()) {
      lines.push({
        accountId: accId,
        credit: fromMinor(minor),
        memo: `Fee charge (${invoiceNo}) — ${studentName}`,
        studentId,
        classId: classId ?? null,
        feeGroupId: feeGroupId ?? null,
        payerPayee: studentName,
      });
    }
  }

  return { lines, totalMinor };
}

export interface GenerateInvoiceParams {
  studentId: number;
  termId?: number | null;
  termLabel?: string;
  feeTypeIds: number[];
  branchId: number;
  sessionId: number;
  classId?: number | null;
  feeGroupId?: number | null;
  dueDate?: string | Date | null;
  actor?: AuditActor;
}

/**
 * Generates or incrementally updates an invoice for a student for (sessionId, termId)
 * without duplicating fee types or altering historical payments, and posts a balanced
 * double-entry receivable/income journal entry.
 */
export async function generateInvoice(
  prisma: any,
  params: GenerateInvoiceParams
) {
  const { studentId, feeTypeIds, branchId, sessionId, classId, feeGroupId, dueDate, actor } = params;
  await ensureBranchAccountingSeeded(prisma, branchId);

  const resolvedTermId = parseTermId(params.termId ?? params.termLabel);
  if (!resolvedTermId) {
    throw new Error('Valid academic term (1=First Term, 2=Second Term, 3=Third Term) is required.');
  }
  if (!sessionId || !Number.isInteger(Number(sessionId))) {
    throw new Error('Valid academic session is required.');
  }
  const termLabel = getTermLabel(resolvedTermId);

  const student = await prisma.student.findFirst({
    where: { id: studentId, branchId },
    select: { id: true, firstName: true, lastName: true, registerNo: true },
  });
  if (!student) throw new Error('Student not found in this school.');

  const uniqueFeeIds = [...new Set(feeTypeIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const feeTypes = await prisma.feeType.findMany({
    where: { id: { in: uniqueFeeIds }, branchId, active: true },
  });
  if (feeTypes.length === 0) throw new Error('No valid active fee types selected.');

  const studentName = `${student.firstName || ''} ${student.lastName || ''}`.trim() || `Student #${student.id}`;

  return prisma.$transaction(async (tx: any) => {
    // Check for existing non-voided invoice for this student + session + term to prevent duplicate obligations
    const existing = await tx.invoice.findFirst({
      where: {
        branchId,
        studentId,
        sessionId: Number(sessionId),
        status: { not: 'voided' },
        OR: [{ termId: resolvedTermId }, { termId: null, termLabel }],
      },
      include: { items: true },
    });

    if (existing) {
      const existingActiveFeeTypeIds = new Set(
        existing.items.filter((it: any) => it.active !== false).map((it: any) => it.feeTypeId)
      );
      const newFeeTypes = feeTypes.filter((ft: any) => !existingActiveFeeTypeIds.has(ft.id));

      if (newFeeTypes.length === 0) {
        return { invoice: existing, created: false, updated: false, itemsAdded: 0, duplicateSkipped: true };
      }

      const addedMinor = newFeeTypes.reduce((sum: number, ft: any) => sum + toMinor(ft.amount), 0);
      await tx.invoiceItem.createMany({
        data: newFeeTypes.map((ft: any) => ({
          description: ft.name,
          amount: fromMinor(toMinor(ft.amount)),
          invoiceId: existing.id,
          feeTypeId: ft.id,
          feeGroupId: feeGroupId ?? null,
          active: true,
        })),
      });

      const newTotal = fromMinor(toMinor(existing.totalAmount) + addedMinor);
      const { balanceAmount, status } = computeInvoiceStatus({
        totalAmount: newTotal,
        paidAmount: Number(existing.paidAmount || 0),
        discountAmount: Number(existing.discountAmount || 0),
        waivedAmount: Number(existing.waivedAmount || 0),
        refundedAmount: Number(existing.refundedAmount || 0),
      });

      let jeId = existing.journalEntryId;
      if (addedMinor > 0) {
        const { lines } = await buildInvoiceBillingLines(
          tx,
          branchId,
          studentId,
          studentName,
          existing.invoiceNo,
          newFeeTypes,
          classId ?? existing.classId,
          feeGroupId ?? existing.feeGroupId
        );
        if (lines.length >= 2) {
          const je = await postJournalEntry(tx, {
            branchId,
            entryDate: new Date(),
            sessionId: Number(sessionId),
            termId: resolvedTermId,
            sourceType: 'FEE_INVOICE',
            sourceId: existing.id,
            reference: existing.invoiceNo,
            description: `Additional fee items added to ${existing.invoiceNo} — ${studentName} (${termLabel})`,
            lines,
            actor,
          });
          if (!jeId) jeId = je.id;
        }
      }

      const updatedInv = await tx.invoice.update({
        where: { id: existing.id },
        data: {
          termId: resolvedTermId,
          termLabel,
          classId: classId ?? existing.classId,
          feeGroupId: feeGroupId ?? existing.feeGroupId,
          totalAmount: newTotal,
          balanceAmount,
          status,
          journalEntryId: jeId,
          ...(dueDate ? { dueDate: new Date(dueDate) } : {}),
        },
        include: { items: true, payments: true },
      });

      return { invoice: updatedInv, created: false, updated: true, itemsAdded: newFeeTypes.length, duplicateSkipped: false };
    }

    // Create brand-new invoice
    const invoiceNo = await generateInvoiceNumber(tx, branchId);
    const totalMinor = feeTypes.reduce((sum: number, ft: any) => sum + toMinor(ft.amount), 0);
    const totalAmount = fromMinor(totalMinor);

    const invoice = await tx.invoice.create({
      data: {
        invoiceNo,
        termId: resolvedTermId,
        termLabel,
        classId: classId ?? null,
        feeGroupId: feeGroupId ?? null,
        totalAmount,
        paidAmount: 0,
        discountAmount: 0,
        waivedAmount: 0,
        refundedAmount: 0,
        balanceAmount: totalAmount,
        status: totalMinor > 0 ? 'unpaid' : 'paid',
        dueDate: dueDate ? new Date(dueDate) : null,
        studentId,
        branchId,
        sessionId: Number(sessionId),
      },
    });

    await tx.invoiceItem.createMany({
      data: feeTypes.map((ft: any) => ({
        description: ft.name,
        amount: fromMinor(toMinor(ft.amount)),
        invoiceId: invoice.id,
        feeTypeId: ft.id,
        feeGroupId: feeGroupId ?? null,
        active: true,
      })),
    });

    let journalEntryId: number | null = null;
    if (totalMinor > 0) {
      const { lines } = await buildInvoiceBillingLines(
        tx,
        branchId,
        studentId,
        studentName,
        invoiceNo,
        feeTypes,
        classId,
        feeGroupId
      );
      if (lines.length >= 2) {
        const je = await postJournalEntry(tx, {
          branchId,
          entryDate: invoice.issuedAt || new Date(),
          sessionId: Number(sessionId),
          termId: resolvedTermId,
          sourceType: 'FEE_INVOICE',
          sourceId: invoice.id,
          reference: invoiceNo,
          description: `Fee Invoice ${invoiceNo} — ${studentName} (${termLabel})`,
          lines,
          actor,
        });
        journalEntryId = je.id;
        await tx.invoice.update({
          where: { id: invoice.id },
          data: { journalEntryId },
        });
      }
    }

    const fullInvoice = await tx.invoice.findUnique({
      where: { id: invoice.id },
      include: { items: true, payments: true },
    });

    return { invoice: fullInvoice, created: true, updated: false, itemsAdded: feeTypes.length, duplicateSkipped: false };
  }, { maxWait: 20000, timeout: 30000 });
}

/**
 * End-to-End Fee Assignment Chain:
 * Fee Setup -> Academic Session & Term -> Fee Group -> Class(es) -> Active Enrolled Students -> Student Payable Account.
 * Duplicate-safe, atomic per student, and strictly preserves historical payments.
 */
export async function assignFeeGroupToClassesAndStudents(
  prisma: any,
  args: {
    branchId: number;
    feeGroupId?: number | null;
    sessionId: number;
    termId: number;
    feeTypeIds: number[];
    nextClassIds: number[];
    previousClassIds?: number[];
    previousFeeTypeIds?: number[];
    dueDate?: string | Date | null;
    actor?: AuditActor;
  }
) {
  const { branchId, feeGroupId, sessionId, termId, dueDate, actor } = args;
  await ensureBranchAccountingSeeded(prisma, branchId);

  const validTermId = parseTermId(termId);
  if (!validTermId) throw new Error('A valid Term (1=First Term, 2=Second Term, 3=Third Term) is required for assignment.');
  if (!sessionId || !Number.isInteger(Number(sessionId))) {
    throw new Error('A valid Academic Session is required for assignment.');
  }

  const typeIds = [...new Set((args.feeTypeIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const nextClassIds = [...new Set(((args.nextClassIds ?? (args as any).classIds) || []).map(Number).filter((id: number) => Number.isInteger(id) && id > 0))];
  const previousClassIds = [...new Set((args.previousClassIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  const previousTypeIds = [...new Set((args.previousFeeTypeIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];

  // Verify classes belong to branch
  const validClasses = nextClassIds.length
    ? await prisma.class.findMany({
        where: { id: { in: nextClassIds }, branchId },
        select: { id: true, name: true },
      })
    : [];
  const validClassIds = validClasses.map((c: any) => c.id);

  const removedClassIds = previousClassIds.filter((id) => !validClassIds.includes(id));
  const retiredTypeIds = previousTypeIds.filter((id) => !typeIds.includes(id));

  // 1. Sync FeeAssignment rows (never touching historical paid invoices/payments)
  await prisma.$transaction(async (tx: any) => {
    if (removedClassIds.length && (typeIds.length || previousTypeIds.length)) {
      await tx.feeAssignment.updateMany({
        where: {
          branchId,
          sessionId,
          termId: validTermId,
          classId: { in: removedClassIds },
          feeTypeId: { in: [...new Set([...typeIds, ...previousTypeIds])] },
          ...(feeGroupId ? { feeGroupId } : {}),
        },
        data: { active: false },
      });
    }

    if (retiredTypeIds.length && validClassIds.length) {
      await tx.feeAssignment.updateMany({
        where: {
          branchId,
          sessionId,
          termId: validTermId,
          classId: { in: validClassIds },
          feeTypeId: { in: retiredTypeIds },
          ...(feeGroupId ? { feeGroupId } : {}),
        },
        data: { active: false },
      });
    }

    if (!typeIds.length || !validClassIds.length) return;

    const existing = await tx.feeAssignment.findMany({
      where: {
        branchId,
        sessionId,
        termId: validTermId,
        classId: { in: validClassIds },
        feeTypeId: { in: typeIds },
      },
      select: { id: true, classId: true, feeTypeId: true, active: true, feeGroupId: true },
    });

    const existingMap = new Map<string, any>(existing.map((row: any) => [`${row.classId}:${row.feeTypeId}`, row]));
    const toReactivateIds: number[] = [];
    const toCreate: any[] = [];

    for (const cId of validClassIds) {
      for (const ftId of typeIds) {
        const key = `${cId}:${ftId}`;
        const hit = existingMap.get(key);
        if (hit) {
          if (!hit.active || (feeGroupId && hit.feeGroupId !== feeGroupId)) {
            toReactivateIds.push(hit.id);
          }
        } else {
          toCreate.push({
            feeTypeId: ftId,
            classId: cId,
            branchId,
            sessionId,
            termId: validTermId,
            feeGroupId: feeGroupId ?? null,
            isOptional: false,
            active: true,
          });
        }
      }
    }

    if (toReactivateIds.length > 0) {
      await tx.feeAssignment.updateMany({
        where: { id: { in: toReactivateIds } },
        data: { active: true, ...(feeGroupId ? { feeGroupId } : {}) },
      });
    }
    if (toCreate.length > 0) {
      await tx.feeAssignment.createMany({ data: toCreate });
    }
  }, { maxWait: 20000, timeout: 30000 });

  // 1b. Handle REMOVED classes and RETIRED fee types cleanly on existing invoices
  let invoicesVoided = 0;
  let itemsRemoved = 0;
  let preservedPaidInvoices = 0;

  if (removedClassIds.length > 0 || retiredTypeIds.length > 0) {
    const termLabelForCleanup = getTermLabel(validTermId);
    const now = new Date();
    const [coaRowsCleanup, allBranchFeeTypes] = await Promise.all([
      prisma.chartOfAccount.findMany({ where: { branchId }, select: { id: true, code: true } }),
      prisma.feeType.findMany({ where: { branchId }, select: { id: true, name: true, incomeAccountId: true, isThirdPartyTrust: true } }),
    ]);
    const coaMapCleanup = new Map<string, number>(coaRowsCleanup.map((a: any) => [a.code, a.id]));
    const receivableIdCleanup = coaMapCleanup.get('1100');
    const feeTypeMetaMap = new Map<number, any>(allBranchFeeTypes.map((ft: any) => [ft.id, ft]));

    const resolveItemIncomeAcc = (item: any): number => {
      const ft = item.feeTypeId ? feeTypeMetaMap.get(item.feeTypeId) : null;
      return (
        ft?.incomeAccountId ||
        coaMapCleanup.get(classifyFeeIncomeAccountCode(ft?.name || item.description || '', Boolean(ft?.isThirdPartyTrust))) ||
        coaMapCleanup.get('4010')!
      );
    };

    // A) Classes removed from this Fee Group -> void unpaid invoices for those classes (preserve paid)
    if (removedClassIds.length > 0 && receivableIdCleanup) {
      const removedClassInvs = await prisma.invoice.findMany({
        where: {
          branchId,
          sessionId: Number(sessionId),
          status: { not: 'voided' },
          classId: { in: removedClassIds },
          OR: [{ termId: validTermId }, { termId: null, termLabel: termLabelForCleanup }],
          ...(feeGroupId ? { feeGroupId } : {}),
        },
        include: {
          items: { where: { active: true } },
          payments: { where: { status: 'SUCCESSFUL' } },
          student: { select: { firstName: true, lastName: true } },
        },
      });

      const affectedTypeSet = new Set([...typeIds, ...previousTypeIds]);
      for (const inv of removedClassInvs) {
        const hasPayments = Number(inv.paidAmount || 0) > 0 || (inv.payments || []).length > 0;
        if (hasPayments) {
          preservedPaidInvoices++;
          continue;
        }
        const removableItems = (inv.items || []).filter((it: any) =>
          feeGroupId
            ? it.feeGroupId === feeGroupId || affectedTypeSet.has(it.feeTypeId)
            : affectedTypeSet.has(it.feeTypeId)
        );
        if (removableItems.length === 0) continue;

        const removedMinor = removableItems.reduce((sum: number, it: any) => sum + toMinor(it.amount), 0);
        const remainingItems = (inv.items || []).filter((it: any) => !removableItems.some((r: any) => r.id === it.id));
        const newTotalMinor = remainingItems.reduce((sum: number, it: any) => sum + toMinor(it.amount), 0);
        const newTotal = fromMinor(newTotalMinor);
        const shouldVoid = remainingItems.length === 0 || newTotalMinor <= 0;

        await prisma.$transaction(async (tx: any) => {
          await tx.invoiceItem.updateMany({
            where: { id: { in: removableItems.map((it: any) => it.id) } },
            data: { active: false, reversedAt: now },
          });

          if (shouldVoid) {
            await tx.invoice.update({
              where: { id: inv.id },
              data: {
                totalAmount: 0,
                balanceAmount: 0,
                status: 'voided',
                voidedAt: now,
                voidReason: 'Class removed while editing Fee Group',
              },
            });
            invoicesVoided++;
          } else {
            const { balanceAmount, status } = computeInvoiceStatus({
              totalAmount: newTotal,
              paidAmount: Number(inv.paidAmount || 0),
              discountAmount: Number(inv.discountAmount || 0),
              waivedAmount: Number(inv.waivedAmount || 0),
              refundedAmount: Number(inv.refundedAmount || 0),
            });
            await tx.invoice.update({
              where: { id: inv.id },
              data: { totalAmount: newTotal, balanceAmount, status },
            });
          }

          itemsRemoved += removableItems.length;

          if (removedMinor > 0) {
            const debitByAcc = new Map<number, number>();
            for (const it of removableItems) {
              const m = toMinor(it.amount);
              if (m <= 0) continue;
              const accId = resolveItemIncomeAcc(it);
              debitByAcc.set(accId, (debitByAcc.get(accId) || 0) + m);
            }
            const sName = `${inv.student?.firstName || ''} ${inv.student?.lastName || ''}`.trim() || `Student #${inv.studentId}`;
            const lines: any[] = [];
            for (const [accId, m] of debitByAcc.entries()) {
              lines.push({
                accountId: accId,
                debit: fromMinor(m),
                credit: 0,
                memo: `Fee item reversed (${inv.invoiceNo}) — class removed`,
                studentId: inv.studentId,
                classId: inv.classId,
                feeGroupId: feeGroupId ?? null,
                payerPayee: sName,
              });
            }
            lines.push({
              accountId: receivableIdCleanup,
              debit: 0,
              credit: fromMinor(removedMinor),
              memo: `Receivable reversed (${inv.invoiceNo}) — class removed`,
              studentId: inv.studentId,
              classId: inv.classId,
              feeGroupId: feeGroupId ?? null,
              payerPayee: sName,
            });
            await postJournalEntry(tx, {
              branchId,
              entryDate: now,
              sessionId: Number(sessionId),
              termId: validTermId,
              sourceType: 'FEE_ADJUSTMENT',
              sourceId: inv.id,
              reference: inv.invoiceNo,
              description: `Class removed from Fee Group — ${inv.invoiceNo} (${sName})`,
              actor,
              lines,
            });
          }
        }, { maxWait: 20000, timeout: 30000 });
      }
    }

    // B) Fee types unchecked from this Fee Group -> deactivate retired items & adjust totals
    if (retiredTypeIds.length > 0 && validClassIds.length > 0 && receivableIdCleanup) {
      const targetInvs = await prisma.invoice.findMany({
        where: {
          branchId,
          sessionId: Number(sessionId),
          status: { not: 'voided' },
          classId: { in: validClassIds },
          OR: [{ termId: validTermId }, { termId: null, termLabel: termLabelForCleanup }],
          items: { some: { active: true, feeTypeId: { in: retiredTypeIds } } },
        },
        include: {
          items: { where: { active: true } },
          payments: { where: { status: 'SUCCESSFUL' } },
          student: { select: { firstName: true, lastName: true } },
        },
      });

      const retiredSet = new Set(retiredTypeIds);
      for (const inv of targetInvs) {
        const removableItems = (inv.items || []).filter(
          (it: any) =>
            retiredSet.has(it.feeTypeId) &&
            (!feeGroupId || !it.feeGroupId || it.feeGroupId === feeGroupId)
        );
        if (removableItems.length === 0) continue;

        const removedMinor = removableItems.reduce((sum: number, it: any) => sum + toMinor(it.amount), 0);
        const remainingItems = (inv.items || []).filter((it: any) => !removableItems.some((r: any) => r.id === it.id));
        const newTotalMinor = remainingItems.reduce((sum: number, it: any) => sum + toMinor(it.amount), 0);
        const paidMinor = toMinor(inv.paidAmount || 0);

        // Protect historical payments: never reduce an invoice total below what was already paid
        if (paidMinor > 0 && newTotalMinor < paidMinor) {
          preservedPaidInvoices++;
          continue;
        }

        const newTotal = fromMinor(newTotalMinor);
        const shouldVoid = paidMinor === 0 && (remainingItems.length === 0 || newTotalMinor <= 0);

        await prisma.$transaction(async (tx: any) => {
          await tx.invoiceItem.updateMany({
            where: { id: { in: removableItems.map((it: any) => it.id) } },
            data: { active: false, reversedAt: now },
          });

          if (shouldVoid) {
            await tx.invoice.update({
              where: { id: inv.id },
              data: {
                totalAmount: 0,
                balanceAmount: 0,
                status: 'voided',
                voidedAt: now,
                voidReason: 'All fee items removed while editing Fee Group',
              },
            });
            invoicesVoided++;
          } else {
            const { balanceAmount, status } = computeInvoiceStatus({
              totalAmount: newTotal,
              paidAmount: Number(inv.paidAmount || 0),
              discountAmount: Number(inv.discountAmount || 0),
              waivedAmount: Number(inv.waivedAmount || 0),
              refundedAmount: Number(inv.refundedAmount || 0),
            });
            await tx.invoice.update({
              where: { id: inv.id },
              data: { totalAmount: newTotal, balanceAmount, status },
            });
            invoicesUpdated++;
          }

          itemsRemoved += removableItems.length;

          if (removedMinor > 0) {
            const debitByAcc = new Map<number, number>();
            for (const it of removableItems) {
              const m = toMinor(it.amount);
              if (m <= 0) continue;
              const accId = resolveItemIncomeAcc(it);
              debitByAcc.set(accId, (debitByAcc.get(accId) || 0) + m);
            }
            const sName = `${inv.student?.firstName || ''} ${inv.student?.lastName || ''}`.trim() || `Student #${inv.studentId}`;
            const lines: any[] = [];
            for (const [accId, m] of debitByAcc.entries()) {
              lines.push({
                accountId: accId,
                debit: fromMinor(m),
                credit: 0,
                memo: `Fee item removed (${inv.invoiceNo})`,
                studentId: inv.studentId,
                classId: inv.classId,
                feeGroupId: feeGroupId ?? null,
                payerPayee: sName,
              });
            }
            lines.push({
              accountId: receivableIdCleanup,
              debit: 0,
              credit: fromMinor(removedMinor),
              memo: `Receivable reduced (${inv.invoiceNo})`,
              studentId: inv.studentId,
              classId: inv.classId,
              feeGroupId: feeGroupId ?? null,
              payerPayee: sName,
            });
            await postJournalEntry(tx, {
              branchId,
              entryDate: now,
              sessionId: Number(sessionId),
              termId: validTermId,
              sourceType: 'FEE_ADJUSTMENT',
              sourceId: inv.id,
              reference: inv.invoiceNo,
              description: `Fee item(s) removed from Fee Group — ${inv.invoiceNo} (${sName})`,
              actor,
              lines,
            });
          }
        }, { maxWait: 20000, timeout: 30000 });
      }
    }
  }

  // 2. Immediately propagate obligations to active students enrolled in assigned classes
  let studentsFound = 0;
  let invoicesCreated = 0;
  let invoicesUpdated = 0;
  let itemsAdded = 0;
  let duplicatesSkipped = 0;
  const errors: Array<{ studentId: number; classId: number; message: string }> = [];

  if (validClassIds.length > 0 && typeIds.length > 0) {
    // Primary: active students enrolled in target classes for this session
    let enrollments = await prisma.enroll.findMany({
      where: {
        branchId,
        classId: { in: validClassIds },
        sessionId,
        student: { active: true, branchId },
      },
      select: { studentId: true, classId: true },
    });

    // If a class has active enrollments in another session but 0 in target session yet,
    // also pick active students whose latest enrollment is in that class (within this branch)
    const classesWithEnrolls = new Set(enrollments.map((e: any) => e.classId));
    const missingClassIds = validClassIds.filter((cId: number) => !classesWithEnrolls.has(cId));
    if (missingClassIds.length > 0) {
      const latestFallback = await prisma.enroll.findMany({
        where: {
          branchId,
          classId: { in: missingClassIds },
          student: { active: true, branchId },
        },
        orderBy: [{ sessionId: 'desc' }, { id: 'desc' }],
        select: { studentId: true, classId: true },
      });
      const seenFallbackStudents = new Set(enrollments.map((e: any) => e.studentId));
      for (const row of latestFallback) {
        if (!seenFallbackStudents.has(row.studentId)) {
          seenFallbackStudents.add(row.studentId);
          enrollments.push(row);
        }
      }
    }

    // Deduplicate students
    const studentClassMap = new Map<number, number>();
    for (const e of enrollments) {
      if (!studentClassMap.has(e.studentId)) {
        studentClassMap.set(e.studentId, e.classId);
      }
    }

    studentsFound = studentClassMap.size;
    const studentIds = Array.from(studentClassMap.keys());

    if (studentIds.length > 0) {
      const termLabel = getTermLabel(validTermId);
      const now = new Date();
      const parsedDueDate = dueDate ? new Date(dueDate) : null;

      // Batch pre-fetch everything ONCE instead of N*12 per-student queries
      const [feeTypes, students, existingInvoices, coaRows, branchRow] = await Promise.all([
        prisma.feeType.findMany({
          where: { id: { in: typeIds }, branchId, active: true },
        }),
        prisma.student.findMany({
          where: { id: { in: studentIds }, branchId },
          select: { id: true, firstName: true, lastName: true },
        }),
        prisma.invoice.findMany({
          where: {
            branchId,
            studentId: { in: studentIds },
            sessionId: Number(sessionId),
            status: { not: 'voided' },
            OR: [{ termId: validTermId }, { termId: null, termLabel }],
          },
          include: { items: true },
        }),
        prisma.chartOfAccount.findMany({
          where: { branchId },
          select: { id: true, code: true },
        }),
        prisma.branch.findUnique({
          where: { id: branchId },
          select: { code: true },
        }),
      ]);

      if (feeTypes.length > 0) {
        await assertDateNotInClosedPeriod(prisma, branchId, now);

        const coaMap = new Map<string, number>(coaRows.map((a: any) => [a.code, a.id]));
        const receivableId = coaMap.get('1100');
        if (!receivableId) {
          throw new Error('Student Fee Receivables control account (1100) is missing.');
        }

        const studentMap = new Map<number, string>(
          students.map((s: any) => [s.id, `${s.firstName || ''} ${s.lastName || ''}`.trim() || `Student #${s.id}`])
        );
        const existingInvByStudent = new Map<number, any>();
        for (const inv of existingInvoices) {
          if (!existingInvByStudent.has(inv.studentId)) {
            existingInvByStudent.set(inv.studentId, inv);
          }
        }

        // Compute starting sequence numbers for invoices and journals ONCE
        const branchCode = (branchRow?.code || `B${branchId}`).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8);
        const year = now.getFullYear();
        const invPrefix = `INV/${branchCode}/${year}/`;
        const jrnPrefix = `JRN-${branchId}-${year}-`;

        const [latestInv, latestJrn] = await Promise.all([
          prisma.invoice.findFirst({
            where: { invoiceNo: { startsWith: invPrefix } },
            orderBy: { invoiceNo: 'desc' },
            select: { invoiceNo: true },
          }),
          prisma.journalEntry.findFirst({
            where: { branchId, entryNo: { startsWith: jrnPrefix } },
            orderBy: { entryNo: 'desc' },
            select: { entryNo: true },
          }),
        ]);

        let nextInvSeq = 1;
        if (latestInv?.invoiceNo) {
          const parsed = parseInt(latestInv.invoiceNo.split('/').pop() || '0', 10);
          if (!isNaN(parsed) && parsed > 0) nextInvSeq = parsed + 1;
        }
        let nextJrnSeq = 1;
        if (latestJrn?.entryNo) {
          const parsed = parseInt(latestJrn.entryNo.slice(jrnPrefix.length), 10);
          if (!isNaN(parsed) && parsed > 0) nextJrnSeq = parsed + 1;
        }

        const newInvoicesData: any[] = [];
        const newInvoicePlan: Array<{
          invoiceNo: string;
          studentId: number;
          studentName: string;
          classId: number;
          feeTypesToAdd: any[];
          totalMinor: number;
        }> = [];
        const updateInvoicePlan: Array<{
          existing: any;
          studentId: number;
          studentName: string;
          classId: number;
          newFeeTypes: any[];
          addedMinor: number;
          newTotal: number;
          balanceAmount: number;
          status: string;
        }> = [];

        for (const studentId of studentIds) {
          const classId = studentClassMap.get(studentId)!;
          const studentName = studentMap.get(studentId) || `Student #${studentId}`;
          const existing = existingInvByStudent.get(studentId);

          if (existing) {
            const existingActiveFeeTypeIds = new Set(
              (existing.items || []).filter((it: any) => it.active !== false).map((it: any) => it.feeTypeId)
            );
            const newFeeTypes = feeTypes.filter((ft: any) => !existingActiveFeeTypeIds.has(ft.id));
            if (newFeeTypes.length === 0) {
              duplicatesSkipped++;
              continue;
            }
            const addedMinor = newFeeTypes.reduce((sum: number, ft: any) => sum + toMinor(ft.amount), 0);
            const newTotal = fromMinor(toMinor(existing.totalAmount) + addedMinor);
            const { balanceAmount, status } = computeInvoiceStatus({
              totalAmount: newTotal,
              paidAmount: Number(existing.paidAmount || 0),
              discountAmount: Number(existing.discountAmount || 0),
              waivedAmount: Number(existing.waivedAmount || 0),
              refundedAmount: Number(existing.refundedAmount || 0),
            });
            updateInvoicePlan.push({
              existing,
              studentId,
              studentName,
              classId,
              newFeeTypes,
              addedMinor,
              newTotal,
              balanceAmount,
              status,
            });
          } else {
            const invoiceNo = `${invPrefix}${String(nextInvSeq++).padStart(5, '0')}`;
            const totalMinor = feeTypes.reduce((sum: number, ft: any) => sum + toMinor(ft.amount), 0);
            const totalAmount = fromMinor(totalMinor);
            newInvoicesData.push({
              invoiceNo,
              termId: validTermId,
              termLabel,
              classId,
              feeGroupId: feeGroupId ?? null,
              totalAmount,
              paidAmount: 0,
              discountAmount: 0,
              waivedAmount: 0,
              refundedAmount: 0,
              balanceAmount: totalAmount,
              status: totalMinor > 0 ? 'unpaid' : 'paid',
              dueDate: parsedDueDate,
              studentId,
              branchId,
              sessionId: Number(sessionId),
            });
            newInvoicePlan.push({
              invoiceNo,
              studentId,
              studentName,
              classId,
              feeTypesToAdd: feeTypes,
              totalMinor,
            });
          }
        }

        // Helper to compute balanced Dr/Cr journal lines in memory (0 extra DB queries)
        const computeBillingCreditMap = (fts: any[]) => {
          const map = new Map<number, number>();
          for (const ft of fts) {
            const amtMinor = toMinor(ft.amount);
            if (amtMinor <= 0) continue;
            const accId =
              ft.incomeAccountId ||
              coaMap.get(classifyFeeIncomeAccountCode(ft.name, Boolean(ft.isThirdPartyTrust))) ||
              coaMap.get('4010')!;
            map.set(accId, (map.get(accId) || 0) + amtMinor);
          }
          return map;
        };

        // Execute ALL invoice, item, and double-entry journal writes in ONE fast bulk transaction
        await prisma.$transaction(async (tx: any) => {
          const createdInvIdByNo = new Map<string, number>();

          if (newInvoicesData.length > 0) {
            await tx.invoice.createMany({ data: newInvoicesData });
            const createdInvs = await tx.invoice.findMany({
              where: { branchId, invoiceNo: { in: newInvoicesData.map((d) => d.invoiceNo) } },
              select: { id: true, invoiceNo: true },
            });
            for (const c of createdInvs) createdInvIdByNo.set(c.invoiceNo, c.id);
          }

          const allItemsToCreate: any[] = [];
          const journalEntriesToCreate: any[] = [];
          const journalLineSpecs: Array<{
            entryNo: string;
            invoiceId: number;
            isNewInvoice: boolean;
            invoiceNo: string;
            studentId: number;
            studentName: string;
            classId: number;
            totalMinor: number;
            creditMap: Map<number, number>;
          }> = [];

          for (const plan of newInvoicePlan) {
            const invoiceId = createdInvIdByNo.get(plan.invoiceNo);
            if (!invoiceId) continue;
            invoicesCreated++;
            itemsAdded += plan.feeTypesToAdd.length;
            for (const ft of plan.feeTypesToAdd) {
              allItemsToCreate.push({
                description: ft.name,
                amount: fromMinor(toMinor(ft.amount)),
                invoiceId,
                feeTypeId: ft.id,
                feeGroupId: feeGroupId ?? null,
                active: true,
              });
            }
            if (plan.totalMinor > 0) {
              const entryNo = `${jrnPrefix}${String(nextJrnSeq++).padStart(5, '0')}`;
              journalEntriesToCreate.push({
                branchId,
                entryNo,
                entryDate: now,
                sessionId: Number(sessionId),
                termId: validTermId,
                sourceType: 'FEE_INVOICE',
                sourceId: invoiceId,
                reference: plan.invoiceNo,
                description: `Fee Invoice ${plan.invoiceNo} — ${plan.studentName} (${termLabel})`,
                status: 'POSTED',
                createdBy: actor?.id ? Number(actor.id) : null,
                approvedBy: actor?.id ? Number(actor.id) : null,
                approvedAt: now,
                postedAt: now,
              });
              journalLineSpecs.push({
                entryNo,
                invoiceId,
                isNewInvoice: true,
                invoiceNo: plan.invoiceNo,
                studentId: plan.studentId,
                studentName: plan.studentName,
                classId: plan.classId,
                totalMinor: plan.totalMinor,
                creditMap: computeBillingCreditMap(plan.feeTypesToAdd),
              });
            }
          }

          for (const plan of updateInvoicePlan) {
            invoicesUpdated++;
            itemsAdded += plan.newFeeTypes.length;
            for (const ft of plan.newFeeTypes) {
              allItemsToCreate.push({
                description: ft.name,
                amount: fromMinor(toMinor(ft.amount)),
                invoiceId: plan.existing.id,
                feeTypeId: ft.id,
                feeGroupId: feeGroupId ?? null,
                active: true,
              });
            }
            if (plan.addedMinor > 0) {
              const entryNo = `${jrnPrefix}${String(nextJrnSeq++).padStart(5, '0')}`;
              journalEntriesToCreate.push({
                branchId,
                entryNo,
                entryDate: now,
                sessionId: Number(sessionId),
                termId: validTermId,
                sourceType: 'FEE_INVOICE',
                sourceId: plan.existing.id,
                reference: plan.existing.invoiceNo,
                description: `Additional fee items added to ${plan.existing.invoiceNo} — ${plan.studentName} (${termLabel})`,
                status: 'POSTED',
                createdBy: actor?.id ? Number(actor.id) : null,
                approvedBy: actor?.id ? Number(actor.id) : null,
                approvedAt: now,
                postedAt: now,
              });
              journalLineSpecs.push({
                entryNo,
                invoiceId: plan.existing.id,
                isNewInvoice: false,
                invoiceNo: plan.existing.invoiceNo,
                studentId: plan.studentId,
                studentName: plan.studentName,
                classId: plan.classId,
                totalMinor: plan.addedMinor,
                creditMap: computeBillingCreditMap(plan.newFeeTypes),
              });
            }
          }

          if (allItemsToCreate.length > 0) {
            await tx.invoiceItem.createMany({ data: allItemsToCreate });
          }

          const jeIdByEntryNo = new Map<string, number>();
          if (journalEntriesToCreate.length > 0) {
            await tx.journalEntry.createMany({ data: journalEntriesToCreate });
            const createdJes = await tx.journalEntry.findMany({
              where: { branchId, entryNo: { in: journalEntriesToCreate.map((j) => j.entryNo) } },
              select: { id: true, entryNo: true },
            });
            for (const j of createdJes) jeIdByEntryNo.set(j.entryNo, j.id);

            const allLinesToCreate: any[] = [];
            for (const spec of journalLineSpecs) {
              const jeId = jeIdByEntryNo.get(spec.entryNo);
              if (!jeId) continue;
              allLinesToCreate.push({
                journalEntryId: jeId,
                branchId,
                accountId: receivableId,
                debit: fromMinor(spec.totalMinor),
                credit: 0,
                memo: `Fee billed (${spec.invoiceNo}) — ${spec.studentName}`,
                studentId: spec.studentId,
                classId: spec.classId,
                feeGroupId: feeGroupId ?? null,
                payerPayee: spec.studentName,
              });
              for (const [accId, minor] of spec.creditMap.entries()) {
                allLinesToCreate.push({
                  journalEntryId: jeId,
                  branchId,
                  accountId: accId,
                  debit: 0,
                  credit: fromMinor(minor),
                  memo: `Fee charge (${spec.invoiceNo}) — ${spec.studentName}`,
                  studentId: spec.studentId,
                  classId: spec.classId,
                  feeGroupId: feeGroupId ?? null,
                  payerPayee: spec.studentName,
                });
              }
            }
            if (allLinesToCreate.length > 0) {
              await tx.journalLine.createMany({ data: allLinesToCreate });
            }
          }

          // Link journalEntryId back onto newly created invoices and apply updates to modified invoices in parallel chunks
          const invoiceUpdatePromises: Promise<any>[] = [];
          for (const spec of journalLineSpecs) {
            if (spec.isNewInvoice) {
              const jeId = jeIdByEntryNo.get(spec.entryNo);
              if (jeId) {
                invoiceUpdatePromises.push(
                  tx.invoice.update({
                    where: { id: spec.invoiceId },
                    data: { journalEntryId: jeId },
                  })
                );
              }
            }
          }
          for (const plan of updateInvoicePlan) {
            const matchedSpec = journalLineSpecs.find((s) => !s.isNewInvoice && s.invoiceId === plan.existing.id);
            const jeId = plan.existing.journalEntryId || (matchedSpec ? jeIdByEntryNo.get(matchedSpec.entryNo) : null);
            invoiceUpdatePromises.push(
              tx.invoice.update({
                where: { id: plan.existing.id },
                data: {
                  termId: validTermId,
                  termLabel,
                  classId: plan.classId ?? plan.existing.classId,
                  feeGroupId: feeGroupId ?? plan.existing.feeGroupId,
                  totalAmount: plan.newTotal,
                  balanceAmount: plan.balanceAmount,
                  status: plan.status,
                  journalEntryId: jeId ?? undefined,
                  ...(parsedDueDate ? { dueDate: parsedDueDate } : {}),
                },
              })
            );
          }

          // Execute invoice updates in controlled batches of 15 for speed & connection safety
          for (let i = 0; i < invoiceUpdatePromises.length; i += 15) {
            await Promise.all(invoiceUpdatePromises.slice(i, i + 15));
          }
        }, { maxWait: 20000, timeout: 30000 });
      }
    }
  }

  await recordFinanceAudit(prisma, {
    branchId,
    actor,
    action: 'FEE_GROUP_ASSIGNED_TO_STUDENTS',
    entityType: 'FeeGroup',
    entityId: feeGroupId ?? null,
    metadata: {
      sessionId,
      termId: validTermId,
      classIds: validClassIds,
      feeTypeIds: typeIds,
      studentsFound,
      invoicesCreated,
      invoicesUpdated,
      itemsAdded,
      duplicatesSkipped,
      errorCount: errors.length,
    },
  });

  return {
    assignedClasses: validClasses,
    classIds: validClassIds,
    feeTypeIds: typeIds,
    sessionId,
    termId: validTermId,
    termLabel: getTermLabel(validTermId),
    studentsFound,
    invoicesCreated,
    invoicesUpdated,
    invoicesVoided,
    itemsAdded,
    itemsRemoved,
    preservedPaidInvoices,
    duplicatesSkipped,
    errors,
  };
}

/**
 * Moves a Fee Group's existing invoices (and linked accounting journal entries) IN PLACE
 * when an admin edits the Fee Group's Academic Term or Session — preventing duplicate
 * bills per student while preserving all recorded payments, discounts, and receipts.
 */
export async function migrateFeeGroupTermOrSession(
  prisma: any,
  args: {
    branchId: number;
    feeGroupId: number;
    fromSessionId: number;
    fromTermId: number;
    toSessionId: number;
    toTermId: number;
    actor?: AuditActor;
  }
) {
  const { branchId, feeGroupId, fromSessionId, fromTermId, toSessionId, toTermId, actor } = args;
  const fromTermLabel = getTermLabel(fromTermId);
  const toTermLabel = getTermLabel(toTermId);

  const oldInvoices = await prisma.invoice.findMany({
    where: {
      branchId,
      feeGroupId,
      sessionId: Number(fromSessionId),
      status: { not: 'voided' },
      OR: [{ termId: fromTermId }, { termId: null, termLabel: fromTermLabel }],
    },
    include: {
      payments: true,
      refunds: true,
      adjustments: true,
    },
  });

  if (oldInvoices.length === 0) {
    // Still deactivate stale fee assignments on old term
    await prisma.feeAssignment.updateMany({
      where: { branchId, feeGroupId, sessionId: Number(fromSessionId), termId: fromTermId, active: true },
      data: { active: false },
    });
    return { invoicesMoved: 0, journalsUpdated: 0, duplicatesVoided: 0 };
  }

  const studentIds = oldInvoices.map((inv: any) => inv.studentId);
  const targetExistingInvoices = await prisma.invoice.findMany({
    where: {
      branchId,
      studentId: { in: studentIds },
      sessionId: Number(toSessionId),
      status: { not: 'voided' },
      OR: [{ termId: toTermId }, { termId: null, termLabel: toTermLabel }],
    },
    select: { id: true, studentId: true, paidAmount: true },
  });
  const targetByStudent = new Map<number, any>(targetExistingInvoices.map((i: any) => [i.studentId, i]));

  const movableInvoices: any[] = [];
  const journalIdsToUpdate = new Set<number>();
  const movedInvoiceIds: number[] = [];

  for (const inv of oldInvoices) {
    const existingTarget = targetByStudent.get(inv.studentId);
    if (!existingTarget) {
      movableInvoices.push(inv);
      movedInvoiceIds.push(inv.id);
      if (inv.journalEntryId) journalIdsToUpdate.add(inv.journalEntryId);
      for (const p of inv.payments || []) {
        if (p.journalEntryId) journalIdsToUpdate.add(p.journalEntryId);
      }
      for (const r of inv.refunds || []) {
        if (r.journalEntryId) journalIdsToUpdate.add(r.journalEntryId);
      }
      for (const a of inv.adjustments || []) {
        if (a.journalEntryId) journalIdsToUpdate.add(a.journalEntryId);
      }
    }
  }

  let journalsUpdated = 0;

  await prisma.$transaction(async (tx: any) => {
    // Deactivate old-term FeeAssignment rows for this group
    await tx.feeAssignment.updateMany({
      where: { branchId, feeGroupId, sessionId: Number(fromSessionId), termId: fromTermId, active: true },
      data: { active: false },
    });

    if (movedInvoiceIds.length > 0) {
      await tx.invoice.updateMany({
        where: { id: { in: movedInvoiceIds } },
        data: {
          sessionId: Number(toSessionId),
          termId: toTermId,
          termLabel: toTermLabel,
        },
      });

      const jeByIdRes = journalIdsToUpdate.size > 0
        ? await tx.journalEntry.updateMany({
            where: { branchId, id: { in: Array.from(journalIdsToUpdate) } },
            data: { sessionId: Number(toSessionId), termId: toTermId },
          })
        : { count: 0 };

      const jeBySourceRes = await tx.journalEntry.updateMany({
        where: {
          branchId,
          sourceType: { in: ['FEE_INVOICE', 'FEE_PAYMENT', 'FEE_ADJUSTMENT', 'FEE_REFUND'] },
          sourceId: { in: movedInvoiceIds },
        },
        data: { sessionId: Number(toSessionId), termId: toTermId },
      });

      journalsUpdated = Math.max(jeByIdRes.count || 0, jeBySourceRes.count || 0);
    }
  }, { maxWait: 20000, timeout: 30000 });

  await recordFinanceAudit(prisma, {
    branchId,
    actor,
    action: 'FEE_GROUP_TERM_MIGRATED',
    entityType: 'FeeGroup',
    entityId: feeGroupId,
    metadata: {
      fromSessionId,
      fromTermId,
      toSessionId,
      toTermId,
      invoicesMoved: movedInvoiceIds.length,
      journalsUpdated,
    },
  });

  return {
    invoicesMoved: movedInvoiceIds.length,
    journalsUpdated,
    duplicatesVoided: 0,
  };
}

/**
 * Propagates edits made to a Fee Type (name and/or amount) to all Fee Groups that reference
 * it and to all active non-voided invoice items (with balanced ledger delta postings).
 */
export async function syncFeeTypeEditsToLedger(
  prisma: any,
  args: {
    branchId: number;
    feeTypeId: number;
    newName: string;
    oldAmountMinor: number;
    newAmountMinor: number;
    incomeAccountId?: number | null;
    isThirdPartyTrust?: boolean;
    actor?: AuditActor;
  }
) {
  const { branchId, feeTypeId, newName, oldAmountMinor, newAmountMinor, incomeAccountId, isThirdPartyTrust, actor } = args;
  const amountDeltaMinor = newAmountMinor - oldAmountMinor;
  const now = new Date();

  // 1. Refresh totalAmount on every FeeGroup containing this feeTypeId
  const branchGroups = await prisma.feeGroup.findMany({ where: { branchId } });
  const branchTypes = await prisma.feeType.findMany({
    where: { branchId },
    select: { id: true, amount: true },
  });
  const typeAmtMap = new Map<number, number>(branchTypes.map((t: any) => [t.id, toMinor(t.amount)]));

  for (const grp of branchGroups) {
    let ids: number[] = [];
    try {
      const parsed = JSON.parse(grp.feeTypeIds || '[]');
      if (Array.isArray(parsed)) ids = parsed.map(Number);
    } catch {
      ids = [];
    }
    if (!ids.includes(feeTypeId)) continue;
    const recomputedMinor = ids.reduce((sum, tid) => sum + (typeAmtMap.get(tid) || 0), 0);
    await prisma.feeGroup.update({
      where: { id: grp.id },
      data: { totalAmount: fromMinor(recomputedMinor) },
    });
  }

  // 2. Sync active invoice_items referencing this feeTypeId on non-voided invoices
  const affectedInvoices = await prisma.invoice.findMany({
    where: {
      branchId,
      status: { not: 'voided' },
      items: { some: { feeTypeId, active: true } },
    },
    include: {
      items: { where: { active: true } },
      student: { select: { firstName: true, lastName: true } },
    },
  });

  if (affectedInvoices.length === 0) {
    return { invoicesUpdated: 0, skippedPaid: 0 };
  }

  const coaRows = await prisma.chartOfAccount.findMany({ where: { branchId }, select: { id: true, code: true } });
  const coaMap = new Map<string, number>(coaRows.map((a: any) => [a.code, a.id]));
  const receivableId = coaMap.get('1100');
  const resolvedIncomeAccId =
    incomeAccountId ||
    coaMap.get(classifyFeeIncomeAccountCode(newName, Boolean(isThirdPartyTrust))) ||
    coaMap.get('4010');

  let invoicesUpdated = 0;
  let skippedPaid = 0;

  for (const inv of affectedInvoices) {
    const matchingItems = (inv.items || []).filter((it: any) => it.feeTypeId === feeTypeId);
    if (matchingItems.length === 0) continue;

    // Always keep item description updated
    if (amountDeltaMinor === 0) {
      await prisma.invoiceItem.updateMany({
        where: { id: { in: matchingItems.map((it: any) => it.id) } },
        data: { description: newName },
      });
      invoicesUpdated++;
      continue;
    }

    const totalItemDeltaMinor = matchingItems.reduce(
      (sum: number, it: any) => sum + (newAmountMinor - toMinor(it.amount)),
      0
    );
    const newTotalMinor = toMinor(inv.totalAmount) + totalItemDeltaMinor;
    const paidMinor = toMinor(inv.paidAmount || 0);

    // Protect over-paid invoices if price was lowered below already-collected amount
    if (newTotalMinor < 0 || (paidMinor > 0 && newTotalMinor < paidMinor)) {
      skippedPaid++;
      continue;
    }

    const newTotal = fromMinor(newTotalMinor);
    const { balanceAmount, status } = computeInvoiceStatus({
      totalAmount: newTotal,
      paidAmount: Number(inv.paidAmount || 0),
      discountAmount: Number(inv.discountAmount || 0),
      waivedAmount: Number(inv.waivedAmount || 0),
      refundedAmount: Number(inv.refundedAmount || 0),
    });

    await prisma.$transaction(async (tx: any) => {
      await tx.invoiceItem.updateMany({
        where: { id: { in: matchingItems.map((it: any) => it.id) } },
        data: { description: newName, amount: fromMinor(newAmountMinor) },
      });
      await tx.invoice.update({
        where: { id: inv.id },
        data: { totalAmount: newTotal, balanceAmount, status },
      });

      if (totalItemDeltaMinor !== 0 && receivableId && resolvedIncomeAccId) {
        const absAmt = fromMinor(Math.abs(totalItemDeltaMinor));
        const sName = `${inv.student?.firstName || ''} ${inv.student?.lastName || ''}`.trim() || `Student #${inv.studentId}`;
        const lines =
          totalItemDeltaMinor > 0
            ? [
                { accountId: receivableId, debit: absAmt, credit: 0, memo: `Fee rate increase (${newName}) — ${inv.invoiceNo}`, studentId: inv.studentId, classId: inv.classId, feeGroupId: inv.feeGroupId, payerPayee: sName },
                { accountId: resolvedIncomeAccId, debit: 0, credit: absAmt, memo: `Fee rate increase (${newName}) — ${inv.invoiceNo}`, studentId: inv.studentId, classId: inv.classId, feeGroupId: inv.feeGroupId, payerPayee: sName },
              ]
            : [
                { accountId: resolvedIncomeAccId, debit: absAmt, credit: 0, memo: `Fee rate reduction (${newName}) — ${inv.invoiceNo}`, studentId: inv.studentId, classId: inv.classId, feeGroupId: inv.feeGroupId, payerPayee: sName },
                { accountId: receivableId, debit: 0, credit: absAmt, memo: `Fee rate reduction (${newName}) — ${inv.invoiceNo}`, studentId: inv.studentId, classId: inv.classId, feeGroupId: inv.feeGroupId, payerPayee: sName },
              ];

        await postJournalEntry(tx, {
          branchId,
          entryDate: now,
          sessionId: inv.sessionId,
          termId: inv.termId ?? parseTermId(inv.termLabel),
          sourceType: 'FEE_ADJUSTMENT',
          sourceId: inv.id,
          reference: inv.invoiceNo,
          description: `Fee Type '${newName}' rate adjusted on ${inv.invoiceNo} (${sName})`,
          actor,
          lines,
        });
      }
    }, { maxWait: 20000, timeout: 30000 });

    invoicesUpdated++;
  }

  return { invoicesUpdated, skippedPaid };
}

export interface RecordPaymentParams {
  invoiceId: number;
  amount: number | string;
  method?: string;
  reference?: string | null;
  receivedBy?: number;
  notes?: string | null;
  branchId: number;
  financialAccountId?: number | null;
  status?: 'PENDING' | 'SUCCESSFUL' | 'FAILED';
  paidAt?: Date | string | null;
  actor?: AuditActor;
}

/**
 * Records a payment against an invoice.
 * Only SUCCESSFUL payments post to the double-entry ledger (Dr Cash/Bank/Gateway, Cr 1100 Receivables)
 * and reduce the student's invoice balance. PENDING / FAILED payments are stored for audit visibility
 * without counting as completed cash receipts.
 */
export async function recordPayment(prisma: any, params: RecordPaymentParams) {
  const {
    invoiceId,
    amount,
    method = 'Cash',
    receivedBy,
    notes,
    branchId,
    financialAccountId,
    paidAt,
    actor,
  } = params;

  await ensureBranchAccountingSeeded(prisma, branchId);

  const amtMinor = toMinor(amount);
  if (amtMinor <= 0) throw new Error('Payment amount must be greater than zero.');
  const amt = fromMinor(amtMinor);

  const normalizedStatus = String(params.status || 'SUCCESSFUL').toUpperCase() as
    | 'PENDING'
    | 'SUCCESSFUL'
    | 'FAILED';
  if (!['PENDING', 'SUCCESSFUL', 'FAILED'].includes(normalizedStatus)) {
    throw new Error('Invalid payment status. Must be PENDING, SUCCESSFUL, or FAILED.');
  }

  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, branchId },
    include: {
      student: { select: { id: true, firstName: true, lastName: true } },
    },
  });
  if (!invoice) throw new Error('Invoice not found in this school.');
  if (invoice.status === 'voided') throw new Error('Cannot record payment against a voided invoice.');

  return prisma.$transaction(async (tx: any) => {
    const finAcc = await resolveFinancialAccountForMethod(tx, branchId, method, financialAccountId);
    const ref =
      params.reference && String(params.reference).trim()
        ? String(params.reference).trim()
        : await generateBranchSequenceRef(tx, branchId, 'RCPT', 'payment');

    // Guard against duplicate reference for the same branch when reference is supplied
    const dupRef = await tx.payment.findFirst({
      where: { branchId, reference: ref, status: 'SUCCESSFUL' },
      select: { id: true },
    });
    if (dupRef && normalizedStatus === 'SUCCESSFUL') {
      throw new Error(`Payment reference '${ref}' has already been recorded for this school.`);
    }

    const paymentDate = paidAt ? new Date(paidAt) : new Date();
    const payment = await tx.payment.create({
      data: {
        amount: amt,
        method,
        reference: ref,
        status: normalizedStatus,
        receivedBy: receivedBy ?? actor?.id ?? null,
        notes: notes || null,
        financialAccountId: finAcc.id,
        paidAt: paymentDate,
        invoiceId: invoice.id,
        branchId,
      },
    });

    if (normalizedStatus === 'SUCCESSFUL') {
      const receivableAcc = await getAccountByCode(tx, branchId, '1100');
      const advanceAcc = await getAccountByCode(tx, branchId, '2120');
      const studentName = invoice.student
        ? `${invoice.student.firstName || ''} ${invoice.student.lastName || ''}`.trim()
        : `Student #${invoice.studentId}`;

      const remainingBeforeMinor = toMinor(invoice.balanceAmount);
      const appliedToReceivableMinor = Math.min(amtMinor, Math.max(0, remainingBeforeMinor));
      const overpaymentMinor = Math.max(0, amtMinor - appliedToReceivableMinor);

      const lines: JournalLineInput[] = [
        {
          accountId: finAcc.glAccountId,
          debit: amt,
          memo: `Fee payment (${ref}) via ${method} — ${studentName}`,
          studentId: invoice.studentId,
          classId: invoice.classId,
          feeGroupId: invoice.feeGroupId,
          payerPayee: studentName,
          paymentMethod: method,
          financialAccountId: finAcc.id,
        },
      ];

      if (appliedToReceivableMinor > 0) {
        lines.push({
          accountId: receivableAcc.id,
          credit: fromMinor(appliedToReceivableMinor),
          memo: `Invoice ${invoice.invoiceNo} payment — ${studentName}`,
          studentId: invoice.studentId,
          classId: invoice.classId,
          feeGroupId: invoice.feeGroupId,
          payerPayee: studentName,
          paymentMethod: method,
        });
      }
      if (overpaymentMinor > 0) {
        lines.push({
          accountId: advanceAcc.id,
          credit: fromMinor(overpaymentMinor),
          memo: `Student advance credit (${invoice.invoiceNo}) — ${studentName}`,
          studentId: invoice.studentId,
          classId: invoice.classId,
          feeGroupId: invoice.feeGroupId,
          payerPayee: studentName,
          paymentMethod: method,
        });
      }

      const je = await postJournalEntry(tx, {
        branchId,
        entryDate: paymentDate,
        sessionId: invoice.sessionId,
        termId: invoice.termId ?? parseTermId(invoice.termLabel),
        sourceType: 'FEE_PAYMENT',
        sourceId: payment.id,
        reference: ref,
        description: `Fee Payment ${ref} (${invoice.invoiceNo}) — ${studentName}`,
        lines,
        actor,
      });

      const newPaid = fromMinor(toMinor(invoice.paidAmount) + amtMinor);
      const { balanceAmount, status } = computeInvoiceStatus({
        totalAmount: Number(invoice.totalAmount),
        paidAmount: newPaid,
        discountAmount: Number(invoice.discountAmount || 0),
        waivedAmount: Number(invoice.waivedAmount || 0),
        refundedAmount: Number(invoice.refundedAmount || 0),
      });

      await tx.payment.update({
        where: { id: payment.id },
        data: { journalEntryId: je.id },
      });

      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          paidAmount: newPaid,
          balanceAmount,
          status,
        },
      });

      return { ...payment, journalEntryId: je.id, financialAccountId: finAcc.id };
    }

    await recordFinanceAudit(tx, {
      branchId,
      actor,
      action: `PAYMENT_${normalizedStatus}`,
      entityType: 'Payment',
      entityId: payment.id,
      reference: ref,
      metadata: { invoiceId: invoice.id, amount: amt, method, status: normalizedStatus },
    });

    return payment;
  });
}

/**
 * Reverses a posted SUCCESSFUL payment with a full double-entry mirror journal.
 * Never hard-deletes posted payment records.
 */
export async function reverseInvoicePayment(
  prisma: any,
  args: { branchId: number; paymentId: number; reason: string; actor?: AuditActor }
) {
  const { branchId, paymentId, reason, actor } = args;
  if (!reason || !reason.trim()) {
    throw new Error('A reversal reason is required.');
  }
  await ensureBranchAccountingSeeded(prisma, branchId);

  const payment = await prisma.payment.findFirst({
    where: { id: paymentId, branchId },
    include: { invoice: true },
  });
  if (!payment) throw new Error('Payment record not found in this school.');
  if (payment.status === 'REVERSED') throw new Error('This payment has already been reversed.');
  if (payment.status !== 'SUCCESSFUL') {
    throw new Error(`Only SUCCESSFUL payments can be reversed (current status: ${payment.status}).`);
  }

  return prisma.$transaction(async (tx: any) => {
    let reversalJe = null;
    if (payment.journalEntryId) {
      reversalJe = await reverseJournalEntry(tx, {
        branchId,
        journalEntryId: payment.journalEntryId,
        reason: `Payment reversal (${payment.reference || payment.id}): ${reason.trim()}`,
        actor,
      });
    } else {
      const finAcc = await resolveFinancialAccountForMethod(tx, branchId, payment.method, payment.financialAccountId);
      const receivableAcc = await getAccountByCode(tx, branchId, '1100');
      const amt = fromMinor(toMinor(payment.amount));
      reversalJe = await postJournalEntry(tx, {
        branchId,
        entryDate: new Date(),
        sessionId: payment.invoice?.sessionId ?? null,
        termId: payment.invoice?.termId ?? parseTermId(payment.invoice?.termLabel),
        sourceType: 'REVERSAL',
        sourceId: payment.id,
        reference: `REV-${payment.reference || payment.id}`,
        description: `Reversal of payment ${payment.reference || payment.id}: ${reason.trim()}`,
        actor,
        lines: [
          { accountId: receivableAcc.id, debit: amt, memo: `Payment reversal: ${reason.trim()}`, studentId: payment.invoice?.studentId },
          { accountId: finAcc.glAccountId, credit: amt, memo: `Payment reversal: ${reason.trim()}`, financialAccountId: finAcc.id, studentId: payment.invoice?.studentId },
        ],
      });
    }

    const updatedPayment = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'REVERSED',
        reversedAt: new Date(),
        reversedBy: actor?.id ? Number(actor.id) : null,
        reversalReason: reason.trim(),
      },
    });

    if (payment.invoice) {
      const activeSuccessfulPayments = await tx.payment.findMany({
        where: { invoiceId: payment.invoiceId, status: { in: ['SUCCESSFUL', 'REFUNDED'] } },
        select: { amount: true },
      });
      const newPaidMinor = activeSuccessfulPayments.reduce((s: number, p: any) => s + toMinor(p.amount), 0);
      const newPaid = fromMinor(newPaidMinor);
      const { balanceAmount, status } = computeInvoiceStatus({
        totalAmount: Number(payment.invoice.totalAmount),
        paidAmount: newPaid,
        discountAmount: Number(payment.invoice.discountAmount || 0),
        waivedAmount: Number(payment.invoice.waivedAmount || 0),
        refundedAmount: Number(payment.invoice.refundedAmount || 0),
      });

      await tx.invoice.update({
        where: { id: payment.invoiceId },
        data: { paidAmount: newPaid, balanceAmount, status },
      });
    }

    await recordFinanceAudit(tx, {
      branchId,
      actor,
      action: 'PAYMENT_REVERSED',
      entityType: 'Payment',
      entityId: payment.id,
      reference: payment.reference,
      reason: reason.trim(),
      metadata: { amount: Number(payment.amount), reversalJournalId: reversalJe?.id },
    });

    return { payment: updatedPayment, reversalJournal: reversalJe };
  });
}

/**
 * Issues a fee refund against an invoice/payment.
 * Respects FinanceSettings.requireRefundApproval (defaults to instant posting as configured).
 */
export async function issueFeeRefund(
  prisma: any,
  args: {
    branchId: number;
    invoiceId: number;
    paymentId?: number | null;
    amount: number | string;
    method?: string;
    financialAccountId?: number | null;
    reason: string;
    refundDate?: Date | string | null;
    actor?: AuditActor;
    forcePost?: boolean;
  }
) {
  const { branchId, invoiceId, paymentId, reason, actor } = args;
  if (!reason || !reason.trim()) throw new Error('Refund reason is required.');

  await ensureBranchAccountingSeeded(prisma, branchId);
  const amtMinor = toMinor(args.amount);
  if (amtMinor <= 0) throw new Error('Refund amount must be greater than zero.');
  const amt = fromMinor(amtMinor);

  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, branchId },
    include: { student: { select: { id: true, firstName: true, lastName: true } } },
  });
  if (!invoice) throw new Error('Invoice not found in this school.');

  const refundableMinor = Math.max(0, toMinor(invoice.paidAmount) - toMinor(invoice.refundedAmount || 0));
  if (amtMinor > refundableMinor) {
    throw new Error(`Refund amount (₦${amt.toLocaleString()}) exceeds net collected amount (₦${fromMinor(refundableMinor).toLocaleString()}).`);
  }

  const settings = await prisma.financeSettings.findUnique({ where: { branchId } });
  const needsApproval = !args.forcePost && Boolean(settings?.requireRefundApproval);

  return prisma.$transaction(async (tx: any) => {
    const finAcc = await resolveFinancialAccountForMethod(tx, branchId, args.method || 'Bank Transfer', args.financialAccountId);
    const reference = await generateBranchSequenceRef(tx, branchId, 'REF', 'feeRefund');
    const refundDate = args.refundDate ? new Date(args.refundDate) : new Date();

    const refund = await tx.feeRefund.create({
      data: {
        branchId,
        reference,
        invoiceId: invoice.id,
        paymentId: paymentId ?? null,
        studentId: invoice.studentId,
        amount: amt,
        method: args.method || 'Bank Transfer',
        financialAccountId: finAcc.id,
        reason: reason.trim(),
        status: needsApproval ? 'PENDING_APPROVAL' : 'POSTED',
        createdBy: actor?.id ? Number(actor.id) : null,
        approvedBy: needsApproval ? null : actor?.id ? Number(actor.id) : null,
        approvedAt: needsApproval ? null : new Date(),
        refundDate,
      },
    });

    if (!needsApproval) {
      await postFeeRefundToLedger(tx, refund, invoice, finAcc, actor);
    } else {
      await recordFinanceAudit(tx, {
        branchId,
        actor,
        action: 'REFUND_SUBMITTED_FOR_APPROVAL',
        entityType: 'FeeRefund',
        entityId: refund.id,
        reference,
        reason: reason.trim(),
        metadata: { amount: amt, invoiceId: invoice.id },
      });
    }

    return tx.feeRefund.findUnique({ where: { id: refund.id } });
  });
}

export async function postFeeRefundToLedger(tx: any, refund: any, invoice: any, finAcc: any, actor?: AuditActor) {
  const receivableAcc = await getAccountByCode(tx, refund.branchId, '1100');
  const studentName = invoice.student
    ? `${invoice.student.firstName || ''} ${invoice.student.lastName || ''}`.trim()
    : `Student #${invoice.studentId}`;
  const amt = fromMinor(toMinor(refund.amount));

  const je = await postJournalEntry(tx, {
    branchId: refund.branchId,
    entryDate: refund.refundDate || new Date(),
    sessionId: invoice.sessionId,
    termId: invoice.termId ?? parseTermId(invoice.termLabel),
    sourceType: 'FEE_REFUND',
    sourceId: refund.id,
    reference: refund.reference,
    description: `Fee Refund ${refund.reference} (${invoice.invoiceNo}) — ${studentName}: ${refund.reason}`,
    actor,
    lines: [
      {
        accountId: receivableAcc.id,
        debit: amt,
        memo: `Fee refund to ${studentName}: ${refund.reason}`,
        studentId: invoice.studentId,
        classId: invoice.classId,
        feeGroupId: invoice.feeGroupId,
        payerPayee: studentName,
        paymentMethod: refund.method,
      },
      {
        accountId: finAcc.glAccountId,
        credit: amt,
        memo: `Cash/Bank outflow for refund ${refund.reference} — ${studentName}`,
        studentId: invoice.studentId,
        classId: invoice.classId,
        feeGroupId: invoice.feeGroupId,
        payerPayee: studentName,
        paymentMethod: refund.method,
        financialAccountId: finAcc.id,
      },
    ],
  });

  await tx.feeRefund.update({
    where: { id: refund.id },
    data: {
      status: 'POSTED',
      journalEntryId: je.id,
      approvedBy: actor?.id ? Number(actor.id) : refund.approvedBy,
      approvedAt: new Date(),
    },
  });

  if (refund.paymentId) {
    const pay = await tx.payment.findUnique({ where: { id: refund.paymentId } });
    if (pay) {
      const nextRefunded = fromMinor(toMinor(pay.refundedAmount || 0) + toMinor(amt));
      const fullRefund = toMinor(nextRefunded) >= toMinor(pay.amount);
      await tx.payment.update({
        where: { id: pay.id },
        data: {
          refundedAmount: nextRefunded,
          ...(fullRefund ? { status: 'REFUNDED' } : {}),
        },
      });
    }
  }

  const newRefunded = fromMinor(toMinor(invoice.refundedAmount || 0) + toMinor(amt));
  const { balanceAmount, status } = computeInvoiceStatus({
    totalAmount: Number(invoice.totalAmount),
    paidAmount: Number(invoice.paidAmount),
    discountAmount: Number(invoice.discountAmount || 0),
    waivedAmount: Number(invoice.waivedAmount || 0),
    refundedAmount: newRefunded,
  });

  await tx.invoice.update({
    where: { id: invoice.id },
    data: { refundedAmount: newRefunded, balanceAmount, status },
  });

  await recordFinanceAudit(tx, {
    branchId: refund.branchId,
    actor,
    action: 'REFUND_POSTED',
    entityType: 'FeeRefund',
    entityId: refund.id,
    reference: refund.reference,
    reason: refund.reason,
    metadata: { amount: amt, invoiceId: invoice.id, journalEntryId: je.id },
  });

  return je;
}

/**
 * Applies a Discount, Waiver, or Correction adjustment to an invoice with double-entry posting
 * (Dr 4900 Fee Discounts & Waivers / Cr 1100 Student Fee Receivables).
 */
export async function applyFeeAdjustment(
  prisma: any,
  args: {
    branchId: number;
    invoiceId: number;
    adjustmentType: 'DISCOUNT' | 'WAIVER' | 'CORRECTION';
    amount: number | string;
    reason: string;
    actor?: AuditActor;
  }
) {
  const { branchId, invoiceId, adjustmentType, reason, actor } = args;
  if (!reason || !reason.trim()) throw new Error('Adjustment reason is required.');
  if (!['DISCOUNT', 'WAIVER', 'CORRECTION'].includes(adjustmentType)) {
    throw new Error('Adjustment type must be DISCOUNT, WAIVER, or CORRECTION.');
  }

  await ensureBranchAccountingSeeded(prisma, branchId);
  const amtMinor = toMinor(args.amount);
  if (amtMinor <= 0) throw new Error('Adjustment amount must be greater than zero.');
  const amt = fromMinor(amtMinor);

  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, branchId },
    include: { student: { select: { id: true, firstName: true, lastName: true } } },
  });
  if (!invoice) throw new Error('Invoice not found in this school.');
  if (invoice.status === 'voided') throw new Error('Cannot adjust a voided invoice.');
  if (amtMinor > toMinor(invoice.balanceAmount)) {
    throw new Error(`Adjustment amount (₦${amt.toLocaleString()}) cannot exceed outstanding balance (₦${Number(invoice.balanceAmount).toLocaleString()}).`);
  }

  return prisma.$transaction(async (tx: any) => {
    const contraAcc = await getAccountByCode(tx, branchId, '4900');
    const receivableAcc = await getAccountByCode(tx, branchId, '1100');
    const reference = await generateBranchSequenceRef(tx, branchId, 'ADJ', 'feeAdjustment');
    const studentName = invoice.student
      ? `${invoice.student.firstName || ''} ${invoice.student.lastName || ''}`.trim()
      : `Student #${invoice.studentId}`;

    const adj = await tx.feeAdjustment.create({
      data: {
        branchId,
        reference,
        invoiceId: invoice.id,
        studentId: invoice.studentId,
        adjustmentType,
        amount: amt,
        reason: reason.trim(),
        status: 'POSTED',
        createdBy: actor?.id ? Number(actor.id) : null,
        approvedBy: actor?.id ? Number(actor.id) : null,
        approvedAt: new Date(),
      },
    });

    const je = await postJournalEntry(tx, {
      branchId,
      entryDate: new Date(),
      sessionId: invoice.sessionId,
      termId: invoice.termId ?? parseTermId(invoice.termLabel),
      sourceType: adjustmentType === 'WAIVER' ? 'FEE_WAIVER' : 'FEE_DISCOUNT',
      sourceId: adj.id,
      reference,
      description: `Fee ${adjustmentType} ${reference} (${invoice.invoiceNo}) — ${studentName}: ${reason.trim()}`,
      actor,
      lines: [
        {
          accountId: contraAcc.id,
          debit: amt,
          memo: `${adjustmentType}: ${reason.trim()}`,
          studentId: invoice.studentId,
          classId: invoice.classId,
          feeGroupId: invoice.feeGroupId,
          payerPayee: studentName,
        },
        {
          accountId: receivableAcc.id,
          credit: amt,
          memo: `Receivable reduced (${adjustmentType}) — ${invoice.invoiceNo}`,
          studentId: invoice.studentId,
          classId: invoice.classId,
          feeGroupId: invoice.feeGroupId,
          payerPayee: studentName,
        },
      ],
    });

    await tx.feeAdjustment.update({
      where: { id: adj.id },
      data: { journalEntryId: je.id },
    });

    const nextDiscount =
      adjustmentType === 'DISCOUNT' || adjustmentType === 'CORRECTION'
        ? fromMinor(toMinor(invoice.discountAmount || 0) + amtMinor)
        : Number(invoice.discountAmount || 0);
    const nextWaived =
      adjustmentType === 'WAIVER'
        ? fromMinor(toMinor(invoice.waivedAmount || 0) + amtMinor)
        : Number(invoice.waivedAmount || 0);

    const { balanceAmount, status } = computeInvoiceStatus({
      totalAmount: Number(invoice.totalAmount),
      paidAmount: Number(invoice.paidAmount),
      discountAmount: nextDiscount,
      waivedAmount: nextWaived,
      refundedAmount: Number(invoice.refundedAmount || 0),
    });

    const updatedInvoice = await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        discountAmount: nextDiscount,
        waivedAmount: nextWaived,
        balanceAmount,
        status,
      },
    });

    await recordFinanceAudit(tx, {
      branchId,
      actor,
      action: `FEE_${adjustmentType}_POSTED`,
      entityType: 'FeeAdjustment',
      entityId: adj.id,
      reference,
      reason: reason.trim(),
      metadata: { invoiceId: invoice.id, amount: amt, journalEntryId: je.id },
    });

    return { adjustment: { ...adj, journalEntryId: je.id }, invoice: updatedInvoice };
  });
}

/**
 * Voids an unpaid invoice by reversing its billing journal entry (refuses if payments exist).
 */
export async function voidFeeInvoice(
  prisma: any,
  args: { branchId: number; invoiceId: number; reason: string; actor?: AuditActor }
) {
  const { branchId, invoiceId, reason, actor } = args;
  if (!reason || !reason.trim()) throw new Error('A void reason is required.');

  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, branchId },
    include: { payments: true },
  });
  if (!invoice) throw new Error('Invoice not found in this school.');
  if (invoice.status === 'voided') throw new Error('Invoice is already voided.');

  const activePayments = (invoice.payments || []).filter((p: any) => p.status === 'SUCCESSFUL');
  if (activePayments.length > 0 || toMinor(invoice.paidAmount) > toMinor(invoice.refundedAmount || 0)) {
    throw new Error(
      'Cannot void an invoice that has recorded payments. Reverse or refund the payments first to preserve audit history.'
    );
  }

  return prisma.$transaction(async (tx: any) => {
    if (invoice.journalEntryId) {
      await reverseJournalEntry(tx, {
        branchId,
        journalEntryId: invoice.journalEntryId,
        reason: `Invoice ${invoice.invoiceNo} voided: ${reason.trim()}`,
        actor,
      });
    }

    const updated = await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: 'voided',
        balanceAmount: 0,
        voidedAt: new Date(),
        voidReason: reason.trim(),
      },
    });

    await recordFinanceAudit(tx, {
      branchId,
      actor,
      action: 'INVOICE_VOIDED',
      entityType: 'Invoice',
      entityId: invoice.id,
      reference: invoice.invoiceNo,
      reason: reason.trim(),
    });

    return updated;
  });
}

/**
 * Gets aggregated financial reports for dashboard (strictly distinguishing billed vs paid vs outstanding).
 */
export async function getFinancialOverview(
  prisma: any,
  { branchId, sessionId, termId }: { branchId?: number; sessionId?: number; termId?: number | null }
) {
  const whereClause: any = { status: { not: 'voided' } };
  if (branchId) whereClause.branchId = branchId;
  if (sessionId) whereClause.sessionId = sessionId;
  if (termId) whereClause.termId = termId;

  const invoices = await prisma.invoice.findMany({
    where: whereClause,
    select: {
      totalAmount: true,
      paidAmount: true,
      discountAmount: true,
      waivedAmount: true,
      refundedAmount: true,
      balanceAmount: true,
      status: true,
    },
  });

  let totalInvoicedMinor = 0;
  let totalRevenueMinor = 0;
  let totalOutstandingMinor = 0;
  let totalDiscountsWaiversMinor = 0;
  let totalRefundedMinor = 0;

  invoices.forEach((inv: any) => {
    totalInvoicedMinor += toMinor(inv.totalAmount);
    totalRevenueMinor += Math.max(0, toMinor(inv.paidAmount) - toMinor(inv.refundedAmount || 0));
    totalOutstandingMinor += toMinor(inv.balanceAmount);
    totalDiscountsWaiversMinor += toMinor(inv.discountAmount || 0) + toMinor(inv.waivedAmount || 0);
    totalRefundedMinor += toMinor(inv.refundedAmount || 0);
  });

  const totalInvoiced = fromMinor(totalInvoicedMinor);
  const totalRevenue = fromMinor(totalRevenueMinor);
  const totalOutstanding = fromMinor(totalOutstandingMinor);
  const collectionRate = totalInvoiced > 0 ? (totalRevenue / totalInvoiced) * 100 : 0;

  // Successful Payment trend (last 30 days)
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const paymentWhere: any = {
    paidAt: { gte: thirtyDaysAgo },
    status: 'SUCCESSFUL',
  };
  if (branchId) paymentWhere.branchId = branchId;

  const payments = await prisma.payment.findMany({
    where: paymentWhere,
    orderBy: { paidAt: 'asc' },
    select: {
      amount: true,
      paidAt: true,
    },
  });

  const trendMap: Record<string, number> = {};
  payments.forEach((p: any) => {
    const day = p.paidAt.toISOString().split('T')[0];
    trendMap[day] = fromMinor(toMinor(trendMap[day] || 0) + toMinor(p.amount));
  });

  const paymentTrend = Object.keys(trendMap).map((date) => ({
    date,
    amount: trendMap[date],
  }));

  const outstandingStudents = await prisma.invoice.findMany({
    where: {
      ...whereClause,
      balanceAmount: { gt: 0 },
    },
    include: {
      student: {
        select: {
          firstName: true,
          lastName: true,
          registerNo: true,
        },
      },
    },
    orderBy: { balanceAmount: 'desc' },
    take: 15,
  });

  const mappedOutstanding = outstandingStudents.map((inv: any) => ({
    invoiceId: inv.id,
    invoiceNo: inv.invoiceNo,
    studentName: inv.student ? `${inv.student.firstName || ''} ${inv.student.lastName || ''}`.trim() : 'Student',
    registerNo: inv.student?.registerNo || 'N/A',
    total: Number(inv.totalAmount),
    paid: Number(inv.paidAmount),
    balance: Number(inv.balanceAmount),
  }));

  return {
    summary: {
      totalInvoiced,
      totalRevenue,
      totalOutstanding,
      totalDiscountsWaivers: fromMinor(totalDiscountsWaiversMinor),
      totalRefunded: fromMinor(totalRefundedMinor),
      collectionRate,
    },
    paymentTrend,
    outstandingStudents: mappedOutstanding,
  };
}

/**
 * Exports financial outstanding status to CSV format.
 */
export async function exportFinancialReportCsv(
  prisma: any,
  { branchId, sessionId, termId }: { branchId?: number; sessionId?: number; termId?: number | null }
): Promise<string> {
  const whereClause: any = { status: { not: 'voided' } };
  if (branchId) whereClause.branchId = branchId;
  if (sessionId) whereClause.sessionId = sessionId;
  if (termId) whereClause.termId = termId;

  const invoices = await prisma.invoice.findMany({
    where: whereClause,
    include: {
      student: {
        select: {
          firstName: true,
          lastName: true,
          registerNo: true,
        },
      },
    },
    orderBy: { invoiceNo: 'asc' },
  });

  let csv = 'Invoice No,Register No,Student Name,Term,Total Invoiced,Discounts/Waivers,Total Paid,Refunded,Outstanding Balance,Status,Issue Date\n';

  invoices.forEach((inv: any) => {
    const name = `"${(inv.student?.firstName || '')} ${(inv.student?.lastName || '')}"`;
    const term = `"${inv.termLabel || getTermLabel(inv.termId)}"`;
    const total = Number(inv.totalAmount).toFixed(2);
    const adj = (Number(inv.discountAmount || 0) + Number(inv.waivedAmount || 0)).toFixed(2);
    const paid = Number(inv.paidAmount).toFixed(2);
    const refunded = Number(inv.refundedAmount || 0).toFixed(2);
    const balance = Number(inv.balanceAmount).toFixed(2);
    const date = inv.issuedAt.toISOString().split('T')[0];

    csv += `${inv.invoiceNo},${inv.student?.registerNo || 'N/A'},${name},${term},${total},${adj},${paid},${refunded},${balance},${inv.status},${date}\n`;
  });

  return csv;
}

/**
 * Exports financial report to PDF.
 */
export async function exportFinancialReportPdf(
  prisma: any,
  { branchId, sessionId, termId, schoolName }: { branchId?: number; sessionId?: number; termId?: number | null; schoolName: string }
): Promise<Buffer> {
  return new Promise(async (resolve, reject) => {
    try {
      const overview = await getFinancialOverview(prisma, { branchId, sessionId, termId });
      const whereClause: any = { status: { not: 'voided' } };
      if (branchId) whereClause.branchId = branchId;
      if (sessionId) whereClause.sessionId = sessionId;
      if (termId) whereClause.termId = termId;

      const invoices = await prisma.invoice.findMany({
        where: whereClause,
        include: {
          student: {
            select: {
              firstName: true,
              lastName: true,
              registerNo: true,
            },
          },
        },
        orderBy: { balanceAmount: 'desc' },
        take: 40,
      });

      const doc = new PDFDocument({
        size: 'A4',
        margin: 40,
        bufferPages: true,
        info: {
          Title: 'Financial Overview Report',
          Author: 'Ugbekun Schools Platform',
        },
      });

      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const primaryColor = '#1b5e20';
      const darkColor = '#1e293b';
      const lightBg = '#f8fafc';

      doc.rect(40, 40, 515, 60).fill(primaryColor);
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(15).text(schoolName.toUpperCase(), 55, 52, { width: 485, align: 'left' });
      doc.font('Helvetica').fontSize(9.5).fillColor('#e8f5e9').text(
        `CONSOLIDATED FEE BILLING & RECEIVABLES REPORT${termId ? ` • ${getTermLabel(termId).toUpperCase()}` : ''} • GENERATED ${new Date().toLocaleDateString('en-GB')}`,
        55,
        75
      );

      let yPos = 118;
      doc.fillColor(darkColor).font('Helvetica-Bold').fontSize(11).text('Receivables & Collections Position', 40, yPos);
      yPos += 18;

      const boxW = 160;
      const boxH = 50;

      doc.rect(40, yPos, boxW, boxH).fill(lightBg).stroke('#e2e8f0');
      doc.fillColor('#64748b').font('Helvetica').fontSize(8).text('TOTAL BILLED (FEES DUE)', 50, yPos + 10);
      doc.fillColor(darkColor).font('Helvetica-Bold').fontSize(11).text(
        `NGN ${overview.summary.totalInvoiced.toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
        50,
        yPos + 26
      );

      doc.rect(215, yPos, boxW, boxH).fill(lightBg).stroke('#e2e8f0');
      doc.fillColor('#64748b').font('Helvetica').fontSize(8).text('CASH / PAYMENTS RECEIVED', 225, yPos + 10);
      doc.fillColor('#15803d').font('Helvetica-Bold').fontSize(11).text(
        `NGN ${overview.summary.totalRevenue.toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
        225,
        yPos + 26
      );

      doc.rect(390, yPos, boxW, boxH).fill(lightBg).stroke('#e2e8f0');
      doc.fillColor('#64748b').font('Helvetica').fontSize(8).text('OUTSTANDING RECEIVABLES', 400, yPos + 10);
      doc.fillColor('#b91c1c').font('Helvetica-Bold').fontSize(11).text(
        `NGN ${overview.summary.totalOutstanding.toLocaleString(undefined, { minimumFractionDigits: 2 })}`,
        400,
        yPos + 26
      );

      yPos += boxH + 18;
      doc.fillColor(darkColor).font('Helvetica').fontSize(9).text(`Fee Collection Rate: `, 40, yPos, { continued: true }).font('Helvetica-Bold').text(`${overview.summary.collectionRate.toFixed(2)}%`);
      yPos += 22;

      doc.fillColor(darkColor).font('Helvetica-Bold').fontSize(11).text('Outstanding Student Receivables', 40, yPos);
      yPos += 16;

      const drawHeader = () => {
        doc.rect(40, yPos, 515, 20).fill(primaryColor);
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8)
          .text('INVOICE NO', 45, yPos + 6)
          .text('STUDENT NAME', 135, yPos + 6)
          .text('BILLED', 300, yPos + 6)
          .text('PAID', 380, yPos + 6)
          .text('BALANCE', 460, yPos + 6);
        yPos += 20;
        doc.font('Helvetica').fontSize(8.5).fillColor(darkColor);
      };

      drawHeader();

      invoices.forEach((inv: any, index: number) => {
        if (yPos > 720) {
          doc.addPage();
          yPos = 40;
          drawHeader();
        }
        if (index % 2 === 1) {
          doc.rect(40, yPos, 515, 18).fill('#f8fafc');
          doc.fillColor(darkColor);
        }
        const name = `${inv.student?.firstName || ''} ${inv.student?.lastName || ''}`.trim();
        doc.text(inv.invoiceNo, 45, yPos + 5, { width: 85, ellipsis: true })
          .text(name, 135, yPos + 5, { width: 160, ellipsis: true })
          .text(Number(inv.totalAmount).toLocaleString(undefined, { minimumFractionDigits: 2 }), 300, yPos + 5)
          .text(Number(inv.paidAmount).toLocaleString(undefined, { minimumFractionDigits: 2 }), 380, yPos + 5)
          .fillColor(Number(inv.balanceAmount) > 0 ? '#b91c1c' : darkColor)
          .text(Number(inv.balanceAmount).toLocaleString(undefined, { minimumFractionDigits: 2 }), 460, yPos + 5)
          .fillColor(darkColor);
        yPos += 18;
      });

      const pageCount = doc.bufferedPageRange().count;
      for (let i = 0; i < pageCount; i++) {
        doc.switchToPage(i);
        doc.moveTo(40, 770).lineTo(555, 770).stroke('#cbd5e1');
        doc.fillColor('#64748b').font('Helvetica').fontSize(7.5)
          .text(`${schoolName} • Ugbekun 2.0 Financial Management`, 40, 778)
          .text(`Page ${i + 1} of ${pageCount}`, 40, 778, { align: 'right', width: 515 });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export default {
  generateInvoiceNumber,
  generateInvoice,
  assignFeeGroupToClassesAndStudents,
  recordPayment,
  reverseInvoicePayment,
  issueFeeRefund,
  postFeeRefundToLedger,
  applyFeeAdjustment,
  voidFeeInvoice,
  computeInvoiceStatus,
  getFinancialOverview,
  exportFinancialReportCsv,
  exportFinancialReportPdf,
};
