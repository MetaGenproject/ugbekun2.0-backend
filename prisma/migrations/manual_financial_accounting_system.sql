-- ============================================================================
-- Ugbekun 2.0 School Fees, Double-Entry Accounting & Financial Reporting System
-- Idempotent Production SQL Migration (matches prisma/schema.prisma)
-- Safe to run repeatedly on PostgreSQL / Supabase.
-- ============================================================================

-- 1. Extend existing fee & finance tables with Session/Term & Accounting Links
ALTER TABLE fee_types ADD COLUMN IF NOT EXISTS session_id INTEGER;
ALTER TABLE fee_types ADD COLUMN IF NOT EXISTS term_id INTEGER;
ALTER TABLE fee_types ADD COLUMN IF NOT EXISTS income_account_id INTEGER;
ALTER TABLE fee_types ADD COLUMN IF NOT EXISTS is_third_party_trust BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_fee_types_branch_session_term ON fee_types (branch_id, session_id, term_id);

ALTER TABLE fee_groups ADD COLUMN IF NOT EXISTS session_id INTEGER;
ALTER TABLE fee_groups ADD COLUMN IF NOT EXISTS term_id INTEGER;
ALTER TABLE fee_groups ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS idx_fee_groups_branch_session_term ON fee_groups (branch_id, session_id, term_id);

ALTER TABLE fee_assignments ADD COLUMN IF NOT EXISTS term_id INTEGER;
ALTER TABLE fee_assignments ADD COLUMN IF NOT EXISTS fee_group_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_fee_assignments_branch_session_term ON fee_assignments (branch_id, session_id, term_id);

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS term_id INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS class_id INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fee_group_id INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS waived_amount NUMERIC(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(18, 2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS journal_entry_id INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_at TIMESTAMP(3);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_invoices_branch_session_term ON invoices (branch_id, session_id, term_id);

ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS fee_group_id INTEGER;
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE invoice_items ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMP(3);

ALTER TABLE payments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'SUCCESSFUL';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS financial_account_id INTEGER;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS journal_entry_id INTEGER;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMP(3);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS reversed_by INTEGER;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS reversal_reason TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(18, 2) NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_payments_branch_status ON payments (branch_id, status);

ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS payee_vendor TEXT;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS attachment_url TEXT;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS session_id INTEGER;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS term_id INTEGER;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS financial_account_id INTEGER;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS gl_account_id INTEGER;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS is_third_party_trust BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'POSTED';
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS created_by INTEGER;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS approved_by INTEGER;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP(3);
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS journal_entry_id INTEGER;
ALTER TABLE office_transactions ADD COLUMN IF NOT EXISTS reversal_journal_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_office_tx_branch_approval ON office_transactions (branch_id, approval_status);

-- 2. Double-Entry Core Tables
CREATE TABLE IF NOT EXISTS chart_of_accounts (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL,
  sub_type TEXT,
  category_group TEXT,
  description TEXT,
  parent_id INTEGER REFERENCES chart_of_accounts(id),
  normal_balance TEXT NOT NULL DEFAULT 'DEBIT',
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  is_control_account BOOLEAN NOT NULL DEFAULT FALSE,
  is_third_party_trust BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3),
  UNIQUE (branch_id, code)
);
CREATE INDEX IF NOT EXISTS idx_coa_branch_type ON chart_of_accounts (branch_id, account_type);

CREATE TABLE IF NOT EXISTS financial_accounts (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  name TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'BANK',
  bank_name TEXT,
  account_name TEXT,
  account_number TEXT,
  branch_name TEXT,
  sort_code TEXT,
  swift_code TEXT,
  currency TEXT NOT NULL DEFAULT 'NGN',
  gl_account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
  opening_balance NUMERIC(18, 2) NOT NULL DEFAULT 0,
  opening_balance_date TIMESTAMP(3),
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS idx_fin_acc_branch_type ON financial_accounts (branch_id, account_type);

CREATE TABLE IF NOT EXISTS journal_entries (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  entry_no TEXT NOT NULL,
  entry_date TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  session_id INTEGER,
  term_id INTEGER,
  source_type TEXT NOT NULL,
  source_id INTEGER,
  reference TEXT,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'POSTED',
  reversed_entry_id INTEGER,
  reversal_reason TEXT,
  created_by INTEGER,
  approved_by INTEGER,
  approved_at TIMESTAMP(3),
  posted_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3),
  UNIQUE (branch_id, entry_no)
);
CREATE INDEX IF NOT EXISTS idx_je_branch_date ON journal_entries (branch_id, entry_date);
CREATE INDEX IF NOT EXISTS idx_je_branch_source ON journal_entries (branch_id, source_type, source_id);

CREATE TABLE IF NOT EXISTS journal_lines (
  id SERIAL PRIMARY KEY,
  journal_entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
  debit NUMERIC(18, 2) NOT NULL DEFAULT 0,
  credit NUMERIC(18, 2) NOT NULL DEFAULT 0,
  memo TEXT,
  student_id INTEGER,
  class_id INTEGER,
  fee_group_id INTEGER,
  payer_payee TEXT,
  payment_method TEXT,
  financial_account_id INTEGER,
  reconciliation_status TEXT NOT NULL DEFAULT 'UNRECONCILED',
  reconciled_at TIMESTAMP(3),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_jl_entry ON journal_lines (journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_jl_branch_acc ON journal_lines (branch_id, account_id);

CREATE TABLE IF NOT EXISTS fee_refunds (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  reference TEXT NOT NULL,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  payment_id INTEGER,
  student_id INTEGER NOT NULL,
  amount NUMERIC(18, 2) NOT NULL,
  method TEXT NOT NULL DEFAULT 'Bank Transfer',
  financial_account_id INTEGER,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'POSTED',
  journal_entry_id INTEGER,
  created_by INTEGER,
  approved_by INTEGER,
  approved_at TIMESTAMP(3),
  rejection_reason TEXT,
  refund_date TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3),
  UNIQUE (branch_id, reference)
);

CREATE TABLE IF NOT EXISTS fee_adjustments (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  reference TEXT NOT NULL,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  student_id INTEGER NOT NULL,
  adjustment_type TEXT NOT NULL,
  amount NUMERIC(18, 2) NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'POSTED',
  journal_entry_id INTEGER,
  created_by INTEGER,
  approved_by INTEGER,
  approved_at TIMESTAMP(3),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3),
  UNIQUE (branch_id, reference)
);

CREATE TABLE IF NOT EXISTS bank_statement_lines (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  financial_account_id INTEGER NOT NULL REFERENCES financial_accounts(id),
  batch_id TEXT,
  statement_date TIMESTAMP(3) NOT NULL,
  reference TEXT,
  description TEXT NOT NULL,
  money_in NUMERIC(18, 2) NOT NULL DEFAULT 0,
  money_out NUMERIC(18, 2) NOT NULL DEFAULT 0,
  statement_balance NUMERIC(18, 2),
  match_status TEXT NOT NULL DEFAULT 'UNMATCHED',
  matched_journal_line_id INTEGER,
  reconciled_by INTEGER,
  reconciled_at TIMESTAMP(3),
  notes TEXT,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS accounting_periods (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  name TEXT NOT NULL,
  session_id INTEGER,
  term_id INTEGER,
  start_date TIMESTAMP(3) NOT NULL,
  end_date TIMESTAMP(3) NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  closed_by INTEGER,
  closed_at TIMESTAMP(3),
  reopened_by INTEGER,
  reopened_at TIMESTAMP(3),
  reopen_reason TEXT,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS finance_settings (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL UNIQUE REFERENCES branch(id),
  require_expense_approval BOOLEAN NOT NULL DEFAULT FALSE,
  expense_approval_threshold NUMERIC(18, 2) NOT NULL DEFAULT 0,
  require_refund_approval BOOLEAN NOT NULL DEFAULT FALSE,
  require_journal_approval BOOLEAN NOT NULL DEFAULT FALSE,
  accounting_basis TEXT NOT NULL DEFAULT 'ACCRUAL',
  default_currency TEXT NOT NULL DEFAULT 'NGN',
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS finance_permissions (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  user_id INTEGER NOT NULL,
  can_view_reports BOOLEAN NOT NULL DEFAULT FALSE,
  can_collect_fees BOOLEAN NOT NULL DEFAULT FALSE,
  can_manage_fees BOOLEAN NOT NULL DEFAULT FALSE,
  can_record_income_expense BOOLEAN NOT NULL DEFAULT FALSE,
  can_approve_transactions BOOLEAN NOT NULL DEFAULT FALSE,
  can_post_journals BOOLEAN NOT NULL DEFAULT FALSE,
  can_reconcile BOOLEAN NOT NULL DEFAULT FALSE,
  can_close_periods BOOLEAN NOT NULL DEFAULT FALSE,
  can_manage_permissions BOOLEAN NOT NULL DEFAULT FALSE,
  granted_by INTEGER,
  granted_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_by INTEGER,
  revoked_at TIMESTAMP(3),
  updated_at TIMESTAMP(3),
  UNIQUE (branch_id, user_id)
);

CREATE TABLE IF NOT EXISTS finance_audit_logs (
  id SERIAL PRIMARY KEY,
  branch_id INTEGER NOT NULL REFERENCES branch(id),
  actor_id INTEGER,
  actor_name TEXT NOT NULL,
  actor_role INTEGER,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  reference TEXT,
  reason TEXT,
  metadata_json TEXT,
  ip_address TEXT,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_fin_audit_branch_date ON finance_audit_logs (branch_id, created_at);

