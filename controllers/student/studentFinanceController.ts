import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { ACADEMIC_TERMS, getTermLabel, parseTermId } from '../../lib/ledgerService';

/**
 * GET /api/student/invoices
 * Supports optional ?sessionId=&termId= filters and returns real student payable obligations.
 */
export async function getInvoices(req: Request, res: Response): Promise<Response | void> {
  try {
    const requestedSessionId = req.query?.sessionId ? Number(req.query.sessionId) : null;
    const requestedTermId = parseTermId(req.query?.termId ?? req.query?.term);

    const invoiceWhere: any = {
      studentId: req.studentId,
      branchId: req.branchId,
      status: { not: 'voided' },
    };
    if (requestedSessionId && Number.isInteger(requestedSessionId) && requestedSessionId > 0) {
      invoiceWhere.sessionId = requestedSessionId;
    }
    if (requestedTermId) {
      invoiceWhere.OR = [
        { termId: requestedTermId },
        { termId: null, termLabel: getTermLabel(requestedTermId) },
      ];
    }

    const [invoices, schoolBank, financialBank, sessions] = await Promise.all([
      prisma.invoice.findMany({
        where: invoiceWhere,
        include: {
          items: { where: { active: true } },
          payments: { orderBy: { paidAt: 'desc' } },
          refunds: { where: { status: 'POSTED' } },
          adjustments: { where: { status: 'POSTED' } },
        },
        orderBy: [{ sessionId: 'desc' }, { termId: 'desc' }, { createdAt: 'desc' }],
      }),
      prisma.schoolBank.findUnique({
        where: { branchId: req.branchId },
      }),
      prisma.financialAccount.findFirst({
        where: { branchId: req.branchId, accountType: 'BANK', active: true },
        orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
      }),
      prisma.schoolYear.findMany({
        select: { id: true, schoolYear: true },
        orderBy: { id: 'desc' },
      }),
    ]);

    const sessionMap = new Map(sessions.map((s) => [s.id, s.schoolYear]));

    let totalFeeAmount = 0;
    let totalPaidAmount = 0;
    let totalBalance = 0;

    const formattedInvoices = invoices.map((inv) => {
      const amount = Number(inv.totalAmount || 0);
      const discount = Number(inv.discountAmount || 0) + Number(inv.waivedAmount || 0);
      const refunded = Number(inv.refundedAmount || 0);
      const successfulPayments = inv.payments.filter(
        (p) => String(p.status || 'SUCCESSFUL').toUpperCase() === 'SUCCESSFUL' || String(p.status).toUpperCase() === 'REFUNDED'
      );
      const grossPaid = successfulPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const netPaid = Math.max(0, grossPaid - refunded);
      const balance = Math.max(0, Number(inv.balanceAmount ?? Math.max(0, amount - discount - netPaid)));

      totalFeeAmount += amount;
      totalPaidAmount += netPaid;
      totalBalance += balance;

      const resolvedTermId = inv.termId ?? parseTermId(inv.termLabel);
      const resolvedTermLabel = inv.termLabel || getTermLabel(resolvedTermId);

      let status = String(inv.status || 'unpaid').toUpperCase();
      if (status !== 'WAIVED' && status !== 'VOIDED') {
        if (balance === 0 && amount > 0) status = 'PAID';
        else if (netPaid > 0) status = 'PARTIAL';
        else status = 'UNPAID';
      }

      return {
        id: inv.id,
        invoiceNo: inv.invoiceNo || `INV-${inv.id}`,
        title: `${resolvedTermLabel} School Fee Invoice`,
        sessionId: inv.sessionId,
        sessionName: sessionMap.get(inv.sessionId) || `Session #${inv.sessionId}`,
        termId: resolvedTermId,
        termLabel: resolvedTermLabel,
        feeGroupId: inv.feeGroupId,
        amount,
        discount,
        waived: Number(inv.waivedAmount || 0),
        refunded,
        fine: 0,
        paidAmount: netPaid,
        balance,
        status,
        dueDate: inv.dueDate,
        createdAt: inv.createdAt,
        items: inv.items.map((it) => ({ id: it.id, name: it.description, amount: Number(it.amount || 0) })),
        payments: inv.payments.map((p) => ({
          id: p.id,
          amount: Number(p.amount || 0),
          paymentMethod: p.method || 'Bank Transfer',
          reference: p.reference,
          status: p.status || 'SUCCESSFUL',
          paidAt: p.paidAt || p.createdAt,
        })),
      };
    });

    const resolvedBank = financialBank?.bankName
      ? {
          bankName: financialBank.bankName,
          accountName: financialBank.accountName || financialBank.name,
          accountNumber: financialBank.accountNumber || '',
          branchName: financialBank.branchName,
          sortCode: financialBank.sortCode,
        }
      : schoolBank
        ? {
            bankName: schoolBank.bankName,
            accountName: schoolBank.accountName,
            accountNumber: schoolBank.accountNumber,
            branchName: schoolBank.branchName,
            sortCode: schoolBank.sortCode,
          }
        : null;

    return res.json({
      success: true,
      invoices: formattedInvoices,
      schoolBank: resolvedBank,
      sessions,
      terms: ACADEMIC_TERMS,
      totalFeeAmount,
      totalPaidAmount,
      totalBalance,
    });
  } catch (error) {
    console.error('[STUDENT] Invoices fetch error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch invoices.' });
  }
}
