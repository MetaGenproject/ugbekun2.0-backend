import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';

export interface ExportTableSpec {
  schoolName: string;
  reportTitle: string;
  periodLabel: string;
  currencySymbol?: string;
  columns: Array<{ header: string; key: string; width: number; align?: 'left' | 'right' | 'center'; isCurrency?: boolean }>;
  rows: Array<Record<string, any>>;
  summaryLines?: Array<{ label: string; value: string }>;
}

function fmtMoney(val: unknown, currency = 'NGN '): string {
  const n = Number(val ?? 0);
  if (!Number.isFinite(n)) return `${currency}0.00`;
  return `${currency}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDate(val: unknown): string {
  if (!val) return '—';
  const d = new Date(String(val));
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toISOString().split('T')[0];
}

export function buildExportTableSpec(reportType: string, reportData: any, schoolName: string): ExportTableSpec {
  const periodLabel = reportData?.period?.label || 'Selected Period';

  switch (reportType) {
    case 'trial-balance':
      return {
        schoolName,
        reportTitle: 'Trial Balance',
        periodLabel,
        columns: [
          { header: 'Code', key: 'code', width: 10 },
          { header: 'Account Name', key: 'name', width: 32 },
          { header: 'Type', key: 'accountType', width: 12 },
          { header: 'Debit Balance', key: 'debitBalance', width: 18, align: 'right', isCurrency: true },
          { header: 'Credit Balance', key: 'creditBalance', width: 18, align: 'right', isCurrency: true },
        ],
        rows: [
          ...(reportData.rows || []),
          {
            code: '',
            name: 'TOTAL',
            accountType: reportData.totals?.isBalanced ? 'BALANCED' : 'UNBALANCED',
            debitBalance: reportData.totals?.totalDebits || 0,
            creditBalance: reportData.totals?.totalCredits || 0,
          },
        ],
        summaryLines: [
          { label: 'Total Debits', value: fmtMoney(reportData.totals?.totalDebits) },
          { label: 'Total Credits', value: fmtMoney(reportData.totals?.totalCredits) },
          { label: 'Status', value: reportData.totals?.isBalanced ? 'BALANCED (Debits = Credits)' : `IMBALANCE: ${fmtMoney(reportData.totals?.difference)}` },
        ],
      };

    case 'general-ledger': {
      const flatRows: any[] = [];
      for (const acc of reportData.accounts || []) {
        flatRows.push({
          account: `${acc.code} - ${acc.name}`,
          date: 'OPENING',
          reference: '—',
          description: 'Opening Balance',
          debit: 0,
          credit: 0,
          runningBalance: acc.openingBalance,
        });
        for (const e of acc.entries || []) {
          flatRows.push({
            account: `${acc.code} - ${acc.name}`,
            date: fmtDate(e.date),
            reference: e.reference,
            description: e.description,
            debit: e.debit,
            credit: e.credit,
            runningBalance: e.runningBalance,
          });
        }
      }
      return {
        schoolName,
        reportTitle: 'General Ledger',
        periodLabel,
        columns: [
          { header: 'Account', key: 'account', width: 22 },
          { header: 'Date', key: 'date', width: 11 },
          { header: 'Reference', key: 'reference', width: 16 },
          { header: 'Description', key: 'description', width: 26 },
          { header: 'Debit', key: 'debit', width: 14, align: 'right', isCurrency: true },
          { header: 'Credit', key: 'credit', width: 14, align: 'right', isCurrency: true },
          { header: 'Balance', key: 'runningBalance', width: 15, align: 'right', isCurrency: true },
        ],
        rows: flatRows,
        summaryLines: [
          { label: 'Total Debits', value: fmtMoney(reportData.totals?.totalDebits) },
          { label: 'Total Credits', value: fmtMoney(reportData.totals?.totalCredits) },
        ],
      };
    }

    case 'income-account': {
      const flatRows: any[] = [];
      for (const c of reportData.categories || []) {
        if (c.transactions.length === 0 && c.total === 0) continue;
        for (const tx of c.transactions) {
          flatRows.push({
            category: `${c.code} - ${c.category}`,
            date: fmtDate(tx.date),
            reference: tx.reference,
            payer: tx.payer,
            description: tx.description,
            amount: tx.amount,
          });
        }
        flatRows.push({
          category: `Subtotal: ${c.category}`,
          date: '',
          reference: '',
          payer: '',
          description: `${c.transactionCount} transaction(s)`,
          amount: c.total,
        });
      }
      return {
        schoolName,
        reportTitle: 'Income Account Report',
        periodLabel,
        columns: [
          { header: 'Category', key: 'category', width: 24 },
          { header: 'Date', key: 'date', width: 11 },
          { header: 'Reference', key: 'reference', width: 16 },
          { header: 'Payer', key: 'payer', width: 18 },
          { header: 'Description', key: 'description', width: 24 },
          { header: 'Amount', key: 'amount', width: 16, align: 'right', isCurrency: true },
        ],
        rows: flatRows,
        summaryLines: [
          { label: 'Gross Income', value: fmtMoney(reportData.totals?.grossIncome) },
          { label: 'Discounts & Waivers', value: fmtMoney(reportData.totals?.discountsAndWaivers) },
          { label: 'Net School Income', value: fmtMoney(reportData.totals?.totalIncome) },
          { label: 'Third-Party Trust Held (Liability)', value: fmtMoney(reportData.thirdPartyTrustFunds?.totalHeld) },
        ],
      };
    }

    case 'expenses-account': {
      const flatRows: any[] = [];
      for (const c of reportData.categories || []) {
        if (c.transactions.length === 0 && c.total === 0) continue;
        for (const tx of c.transactions) {
          flatRows.push({
            category: `${c.code} - ${c.category}`,
            date: fmtDate(tx.date),
            reference: tx.reference,
            payeeVendor: tx.payeeVendor,
            description: tx.description,
            amount: tx.amount,
          });
        }
        flatRows.push({
          category: `Subtotal: ${c.category}`,
          date: '',
          reference: '',
          payeeVendor: '',
          description: `${c.transactionCount} transaction(s)`,
          amount: c.total,
        });
      }
      return {
        schoolName,
        reportTitle: 'Expenses Account Report',
        periodLabel,
        columns: [
          { header: 'Category', key: 'category', width: 24 },
          { header: 'Date', key: 'date', width: 11 },
          { header: 'Reference', key: 'reference', width: 16 },
          { header: 'Payee / Vendor', key: 'payeeVendor', width: 18 },
          { header: 'Description', key: 'description', width: 24 },
          { header: 'Amount', key: 'amount', width: 16, align: 'right', isCurrency: true },
        ],
        rows: flatRows,
        summaryLines: [
          { label: 'Total Expenses', value: fmtMoney(reportData.totals?.totalExpenses) },
        ],
      };
    }

    case 'income-expenses': {
      const rows: any[] = [];
      for (const inc of reportData.incomeCategories || []) {
        if (inc.total !== 0) rows.push({ section: 'INCOME', code: inc.code, category: inc.category, amount: inc.total });
      }
      rows.push({ section: 'INCOME TOTAL', code: '', category: 'Total School Income', amount: reportData.totals?.totalIncome || 0 });
      for (const exp of reportData.expenseCategories || []) {
        if (exp.total !== 0) rows.push({ section: 'EXPENSE', code: exp.code, category: exp.category, amount: exp.total });
      }
      rows.push({ section: 'EXPENSE TOTAL', code: '', category: 'Total School Expenses', amount: reportData.totals?.totalExpenses || 0 });
      rows.push({
        section: 'RESULT',
        code: '',
        category: reportData.totals?.resultLabel || 'Net Surplus / (Deficit)',
        amount: reportData.totals?.netSurplusOrDeficit || 0,
      });
      return {
        schoolName,
        reportTitle: 'Income & Expenses Report',
        periodLabel,
        columns: [
          { header: 'Section', key: 'section', width: 16 },
          { header: 'Code', key: 'code', width: 10 },
          { header: 'Category', key: 'category', width: 40 },
          { header: 'Amount', key: 'amount', width: 20, align: 'right', isCurrency: true },
        ],
        rows,
        summaryLines: [
          { label: 'Total Income', value: fmtMoney(reportData.totals?.totalIncome) },
          { label: 'Total Expenses', value: fmtMoney(reportData.totals?.totalExpenses) },
          { label: reportData.totals?.resultLabel || 'Net Surplus/Deficit', value: fmtMoney(reportData.totals?.netSurplusOrDeficit) },
        ],
      };
    }

    case 'account-statement': {
      const rows = [
        {
          date: 'Opening',
          reference: '—',
          type: 'OPENING',
          description: 'Opening Balance',
          moneyIn: 0,
          moneyOut: 0,
          runningBalance: reportData.openingBalance || 0,
        },
        ...(reportData.transactions || []).map((t: any) => ({
          date: fmtDate(t.date),
          reference: t.reference,
          type: t.transactionType,
          description: t.description,
          moneyIn: t.moneyIn,
          moneyOut: t.moneyOut,
          runningBalance: t.runningBalance,
        })),
        {
          date: 'Closing',
          reference: '—',
          type: 'CLOSING',
          description: 'Closing Balance',
          moneyIn: reportData.totals?.totalMoneyIn || 0,
          moneyOut: reportData.totals?.totalMoneyOut || 0,
          runningBalance: reportData.totals?.closingBalance || 0,
        },
      ];
      return {
        schoolName,
        reportTitle: reportData.title || 'Account Statement',
        periodLabel,
        columns: [
          { header: 'Date', key: 'date', width: 12 },
          { header: 'Reference', key: 'reference', width: 17 },
          { header: 'Type', key: 'type', width: 14 },
          { header: 'Description', key: 'description', width: 28 },
          { header: 'Money In', key: 'moneyIn', width: 15, align: 'right', isCurrency: true },
          { header: 'Money Out', key: 'moneyOut', width: 15, align: 'right', isCurrency: true },
          { header: 'Balance', key: 'runningBalance', width: 16, align: 'right', isCurrency: true },
        ],
        rows,
        summaryLines: [
          { label: 'Opening Balance', value: fmtMoney(reportData.openingBalance) },
          { label: 'Total Money In', value: fmtMoney(reportData.totals?.totalMoneyIn) },
          { label: 'Total Money Out', value: fmtMoney(reportData.totals?.totalMoneyOut) },
          { label: 'Closing Balance', value: fmtMoney(reportData.totals?.closingBalance) },
        ],
      };
    }

    case 'balance-sheet': {
      const rows: any[] = [];
      for (const a of reportData.sections?.assets?.items || []) {
        rows.push({ section: 'ASSETS', code: a.code, account: a.name, balance: a.balance });
      }
      rows.push({ section: 'TOTAL ASSETS', code: '', account: 'Total Assets', balance: reportData.equation?.totalAssets || 0 });
      for (const l of reportData.sections?.liabilities?.items || []) {
        rows.push({ section: 'LIABILITIES', code: l.code, account: l.name, balance: l.balance });
      }
      rows.push({ section: 'TOTAL LIABILITIES', code: '', account: 'Total Liabilities', balance: reportData.equation?.totalLiabilities || 0 });
      for (const e of reportData.sections?.equity?.items || []) {
        rows.push({ section: 'EQUITY / FUNDS', code: e.code, account: e.name, balance: e.balance });
      }
      rows.push({ section: 'TOTAL EQUITY', code: '', account: 'Total Equity / Accumulated Funds', balance: reportData.equation?.totalEquity || 0 });
      rows.push({
        section: 'CHECK',
        code: '',
        account: 'Total Liabilities + Equity',
        balance: reportData.equation?.totalLiabilitiesAndEquity || 0,
      });

      return {
        schoolName,
        reportTitle: 'Balance Sheet (Statement of Financial Position)',
        periodLabel,
        columns: [
          { header: 'Section', key: 'section', width: 18 },
          { header: 'Code', key: 'code', width: 10 },
          { header: 'Account', key: 'account', width: 42 },
          { header: 'Balance', key: 'balance', width: 20, align: 'right', isCurrency: true },
        ],
        rows,
        summaryLines: [
          { label: 'Total Assets', value: fmtMoney(reportData.equation?.totalAssets) },
          { label: 'Total Liabilities', value: fmtMoney(reportData.equation?.totalLiabilities) },
          { label: 'Total Equity / Funds', value: fmtMoney(reportData.equation?.totalEquity) },
          { label: 'Equation Check', value: reportData.equation?.isBalanced ? 'BALANCED (Assets = Liabilities + Equity)' : `IMBALANCE: ${fmtMoney(reportData.equation?.variance)}` },
        ],
      };
    }

    case 'transactions':
    default:
      return {
        schoolName,
        reportTitle: 'Transaction Report',
        periodLabel,
        columns: [
          { header: 'Date', key: 'date', width: 11 },
          { header: 'Reference', key: 'reference', width: 16 },
          { header: 'Type', key: 'type', width: 14 },
          { header: 'Description', key: 'description', width: 26 },
          { header: 'Payer / Payee', key: 'payerPayee', width: 16 },
          { header: 'Money In', key: 'moneyIn', width: 14, align: 'right', isCurrency: true },
          { header: 'Money Out', key: 'moneyOut', width: 14, align: 'right', isCurrency: true },
          { header: 'Status', key: 'status', width: 12, align: 'center' },
        ],
        rows: (reportData.transactions || []).map((t: any) => ({
          ...t,
          date: fmtDate(t.date),
        })),
        summaryLines: [
          { label: 'Total Transactions', value: String(reportData.totals?.count || 0) },
          { label: 'Completed Money In', value: fmtMoney(reportData.totals?.totalMoneyIn) },
          { label: 'Completed Money Out', value: fmtMoney(reportData.totals?.totalMoneyOut) },
          { label: 'Net Cash Movement', value: fmtMoney(reportData.totals?.netMovement) },
        ],
      };
  }
}

export function exportSpecToCsv(spec: ExportTableSpec): string {
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const header = spec.columns.map((c) => esc(c.header)).join(',');
  const lines = spec.rows.map((row) =>
    spec.columns
      .map((col) => {
        const raw = row[col.key];
        if (col.isCurrency) return Number(raw || 0).toFixed(2);
        return esc(raw);
      })
      .join(',')
  );
  return [header, ...lines].join('\n');
}

export async function exportSpecToXlsx(spec: ExportTableSpec): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Ugbekun 2.0 Financial Management';
  wb.created = new Date();

  const sheet = wb.addWorksheet(spec.reportTitle.slice(0, 31));
  sheet.addRow([spec.schoolName.toUpperCase()]);
  sheet.getRow(1).font = { bold: true, size: 14, color: { argb: 'FF0F172A' } };
  sheet.addRow([`${spec.reportTitle} — ${spec.periodLabel}`]);
  sheet.getRow(2).font = { bold: true, size: 11, color: { argb: 'FF1E3A8A' } };
  sheet.addRow([`Generated: ${new Date().toLocaleString('en-GB')}`]);
  sheet.getRow(3).font = { italic: true, size: 9, color: { argb: 'FF64748B' } };
  sheet.addRow([]);

  const headerRow = sheet.addRow(spec.columns.map((c) => c.header));
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
  });
  headerRow.height = 22;

  spec.columns.forEach((col, i) => {
    sheet.getColumn(i + 1).width = Math.max(12, col.width);
  });

  for (const row of spec.rows) {
    const vals = spec.columns.map((col) => {
      const raw = row[col.key];
      return col.isCurrency ? Number(raw || 0) : raw ?? '';
    });
    const added = sheet.addRow(vals);
    spec.columns.forEach((col, idx) => {
      const cell = added.getCell(idx + 1);
      if (col.isCurrency) {
        cell.numFmt = '#,##0.00';
        cell.alignment = { horizontal: 'right' };
      } else if (col.align) {
        cell.alignment = { horizontal: col.align };
      }
    });
  }

  if (spec.summaryLines && spec.summaryLines.length > 0) {
    sheet.addRow([]);
    for (const s of spec.summaryLines) {
      const sr = sheet.addRow([s.label, s.value]);
      sr.getCell(1).font = { bold: true };
      sr.getCell(2).font = { bold: true };
    }
  }

  sheet.views = [{ state: 'frozen', ySplit: 5 }];
  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

export async function exportSpecToPdf(spec: ExportTableSpec): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const landscape = spec.columns.length >= 6;
      const doc = new PDFDocument({
        size: 'A4',
        layout: landscape ? 'landscape' : 'portrait',
        margin: 36,
        bufferPages: true,
        info: {
          Title: `${spec.reportTitle} - ${spec.schoolName}`,
          Author: 'Ugbekun 2.0 Financial Management',
        },
      });

      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageW = doc.page.width;
      const pageH = doc.page.height;
      const margin = 36;
      const usableW = pageW - margin * 2;
      const maxY = pageH - 54;

      // Brand Header
      doc.rect(margin, margin, usableW, 54).fill('#0f172a');
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(13).text(spec.schoolName.toUpperCase(), margin + 12, margin + 10, {
        width: usableW - 24,
        ellipsis: true,
      });
      doc.fillColor('#cbd5e1').font('Helvetica-Bold').fontSize(10).text(spec.reportTitle.toUpperCase(), margin + 12, margin + 27);
      doc.fillColor('#94a3b8').font('Helvetica').fontSize(8).text(
        `Period: ${spec.periodLabel}   •   Generated: ${new Date().toLocaleString('en-GB')}`,
        margin + 12,
        margin + 40
      );

      let y = margin + 66;

      // Summary Strip
      if (spec.summaryLines && spec.summaryLines.length > 0) {
        const boxCount = spec.summaryLines.length;
        const gap = 8;
        const boxW = (usableW - gap * (boxCount - 1)) / boxCount;
        spec.summaryLines.forEach((sl, idx) => {
          const bx = margin + idx * (boxW + gap);
          doc.rect(bx, y, boxW, 34).fill('#f8fafc').stroke('#cbd5e1');
          doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(6.8).text(sl.label.toUpperCase(), bx + 6, y + 6, { width: boxW - 12, lineBreak: false, ellipsis: true });
          doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.8).text(sl.value, bx + 6, y + 18, { width: boxW - 12, lineBreak: false, ellipsis: true });
        });
        y += 44;
      }

      const totalWeight = spec.columns.reduce((s, c) => s + c.width, 0);
      const colWidths = spec.columns.map((c) => (c.width / totalWeight) * usableW);

      const drawTableHeader = () => {
        doc.rect(margin, y, usableW, 18).fill('#1e3a8a');
        let cx = margin;
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5);
        spec.columns.forEach((col, i) => {
          doc.text(col.header.toUpperCase(), cx + 4, y + 5, {
            width: colWidths[i] - 8,
            align: col.align || 'left',
            lineBreak: false,
            ellipsis: true,
          });
          cx += colWidths[i];
        });
        y += 18;
      };

      drawTableHeader();

      const rowH = 16;
      spec.rows.forEach((row, rIdx) => {
        if (y + rowH > maxY) {
          doc.addPage();
          y = margin;
          drawTableHeader();
        }
        const isTotalRow =
          String(row.name || row.category || row.account || row.date || '').toUpperCase().startsWith('TOTAL') ||
          String(row.section || '').includes('TOTAL') ||
          String(row.date || '') === 'Closing';

        if (isTotalRow) {
          doc.rect(margin, y, usableW, rowH).fill('#e2e8f0');
        } else if (rIdx % 2 === 1) {
          doc.rect(margin, y, usableW, rowH).fill('#f8fafc');
        }
        doc.rect(margin, y, usableW, rowH).stroke('#e2e8f0');

        let cx = margin;
        doc.fillColor('#0f172a').font(isTotalRow ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.4);
        spec.columns.forEach((col, i) => {
          const raw = row[col.key];
          const textVal = col.isCurrency
            ? Number(raw || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
            : String(raw ?? '—');
          doc.text(textVal, cx + 4, y + 4.5, {
            width: colWidths[i] - 8,
            align: col.align || 'left',
            lineBreak: false,
            ellipsis: true,
          });
          cx += colWidths[i];
        });
        y += rowH;
      });

      const pages = doc.bufferedPageRange().count;
      for (let i = 0; i < pages; i++) {
        doc.switchToPage(i);
        doc.moveTo(margin, pageH - 34).lineTo(pageW - margin, pageH - 34).stroke('#cbd5e1');
        doc.fillColor('#64748b').font('Helvetica').fontSize(7.5)
          .text(`${spec.schoolName} • ${spec.reportTitle} (${spec.periodLabel})`, margin, pageH - 26, { width: usableW - 100 })
          .text(`Page ${i + 1} of ${pages}`, margin, pageH - 26, { width: usableW, align: 'right' });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

