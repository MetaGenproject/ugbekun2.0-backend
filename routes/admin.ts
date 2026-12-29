import { Router } from 'express';
import multer from 'multer';
import { requireBranchAdmin } from '../middleware/auth';
import { requireFinanceAccess } from '../middleware/financeAuth';

// Domain Controllers
import {
  getAdminStats,
  getStaffActivity,
  getComprehensiveReports,
  getGamificationConfig,
  updateGamificationConfig,
} from '../controllers/admin/adminStatsController';
import {
  getStudentRecordsReport,
  getAttendanceAnalyticsReport,
  getFinancialAgingDebtorsReport,
  getAdmissionsFunnelReport,
  getInventoryValuationReport,
  getStaffAttendanceAuditReport,
  exportCentralReportCsv,
} from '../controllers/admin/adminCentralReportsController';

import {
  getStudentsParents,
  searchParents,
  onboardStudentWithPhoto,
  bulkImportStudents,
  exportCredentialSlips,
  promoteStudents,
  getStudentById,
  getStudentProfile,
  updateStudentProfile,
  uploadStudentPhoto,
  uploadParentPhoto,
  toggleStudentStatus,
  updateStudent,
  deleteStudent,
  updateParent,
  deleteParent,
  attachStudentToParent,
  detachStudentFromParent,
  reassignStudentParent,
  getParentMessages,
  sendParentMessage,
  updateParentMessage,
  deleteParentMessage,
  sendParentBroadcast,
  processSiblingRequest,
  getSiblingRequests,
  approveSiblingRequest,
  rejectSiblingRequest,
  getClassroomStudents,
  getOnlineAdmissions,
  reviewOnlineAdmission,
  updateOnlineAdmission,
  parseStudentDocument,
  getIdCards,
  getIdCardsStats,
  getStudentsForIdCards,
  getStaffForIdCards,
  provisionIdCardHandler,
  provisionStudentIdCardHandler,
  provisionStaffIdCardHandler,
  batchProvisionIdCardsHandler,
  revokeIdCardHandler,
  downloadIdCardPdf,
  getIdCardTemplateConfig,
  saveIdCardTemplateConfig,
  getCertificates,
  issueCertificate,
  downloadCertificatePdf,
  moveToAlumni,
  restoreFromAlumni,
  getAlumniStudents,
  removeStudentEnrollment,
} from '../controllers/admin/adminStudentController';

import {
  getTeachersStaff,
  getRoles,
  createRole,
  updateRole,
  deleteRole,
  onboardTeacher,
  updateTeacher,
  deactivateTeacher,
  uploadTeacherPhoto,
  uploadStaffPhoto,
  toggleTeacherStatus,
  toggleStaffStatus,
  updateStaff,
  deleteStaff,
  getStaffMessages,
  sendStaffMessage,
  getStaffAttendance,
  saveStaffAttendance,
  getLeaveCategories,
  createLeaveCategory,
  getLeaveRequests,
  reviewLeaveRequest,
  getPayrollComponents,
  createPayrollComponent,
  getPayrollRuns,
  processPayroll,
  downloadPayslipPdf,
  getSalaryAdvances,
  createSalaryAdvance,
  reviewSalaryAdvance,
  getConductLogs,
  createConductLog,
  getEmploymentLetters,
  aiDraftEmploymentLetter,
  createEmploymentLetter,
  downloadEmploymentLetterPdf,
} from '../controllers/admin/adminStaffController';

import {
  getClasses,
  getClassesSections,
  createClass,
  updateClass,
  deleteClass,
  seedClassPresets,
  toggleClassEcd,
  toggleClassUsesScores,
  createSection,
  updateSection,
  deleteSection,
  allocateSection,
  getSubjects,
  createSubject,
  updateSubject,
  deleteSubject,
  assignSubject,
  assignSubjectBulk,
  deleteSubjectAssignment,
  getClassAcademicOverview,
  allocateClassSubjects,
  assignClassTeacher,
  removeClassTeacher,
  assignSubjectTeacher,
  removeSubjectTeacher,
  getStudentAttendance,
  saveStudentAttendance,
  getMonthlyAttendanceReport,
  getDailyAttendanceReport,
  getPromotionSelection,
  promoteStudentCohort,
  getPromotionHistory,
  getLibraryResources,
  createLibraryResource,
  aiDraftEbookResource,
  issueLibraryBook,
  returnLibraryBook,
  deleteLibraryResource,
  getLessonPlans,
  exportLessonPlanPdf,
  generateAdminLessonPlan,
  createAdminLessonPlan,
  updateAdminLessonPlan,
  approveLessonPlan,
  requestLessonPlanRevision,
} from '../controllers/admin/adminAcademicsController';
import {
  getAdminAttendanceRegister,
  unlockAdminAttendanceRegister,
} from '../controllers/admin/adminAttendanceRegisterController';

import {
  getTimetable,
  createTimetableSlot,
  deleteTimetableSlot,
  clearTimetable,
  aiGenerateTimetable,
  publishTimetable,
  getTimetableSessions,
} from '../controllers/admin/adminTimetableController';

import {
  getExams,
  createExam,
  updateExam,
  deleteExam,
  getEvaluationMatrices,
  createEvaluationMatrix,
  updateEvaluationMatrix,
  deleteEvaluationMatrix,
  setDefaultEvaluationMatrix,
  assignMatrixToClass,
  getExamHalls,
  createExamHall,
  updateExamHall,
  deleteExamHall,
  getExamSchedule,
  createExamScheduleSlot,
  deleteExamScheduleSlot,
  publishExamSchedule,
  clearExamSchedule,
  getCbtGroups,
  createCbtGroup,
  deleteCbtGroup,
  getCbtDistributions,
  createCbtDistribution,
  rescheduleCbtDistribution,
  togglePublishCbtDistribution,
  deleteCbtDistribution,
  getCbtQuestionBank,
  createCbtQuestion,
  updateCbtQuestion,
  deleteCbtQuestion,
  importCbtQuestions,
  aiGenerateCbtQuestions,
  extractQuestionDrafts,
  bulkSaveQuestionBank,
  getCbtDistributionAnalytics,
  syncCbtMarks,
  overrideCbtMark,
  syncCbtLegacy,
  getAdminOnlineExams,
  deleteAdminOnlineExam,
} from '../controllers/admin/adminExamCbtController';

import {
  getGradingScales,
  createGradingScale,
  updateGradingScale,
  deleteGradingScale,
  setDefaultGradingScale,
  assignGradingScaleToClass,
} from '../controllers/admin/adminGradingController';

import {
  getAdminHomeworks,
  createAdminHomework,
  getAdminHomeworkSubmissions,
  gradeAdminHomeworkSubmission,
  batchGradeAdminHomework,
  autoGradeAdminHomework,
  deleteAdminHomework,
} from '../controllers/admin/adminHomeworkController';

import {
  getMarksEntry,
  saveMarksEntryBatch,
  getSubjectComments,
  saveSubjectCommentsBatch,
  aiDistributeMarks,
  getPendingCommentary,
  reviewCommentary,
  getReportCardClasses,
  getReportCardStudents,
  exportReportCardPdf,
  exportBatchReportCardsPdf,
  sendStudentReportCardWhatsApp,
  saveReportCardCommentary,
  saveReportCardBehavioral,
  generateAiComments,
  batchGenerateCommentary,
  batchSaveCommentary,
  getReportCardPublishStatus,
  togglePublishReportCards,
  getReportCardPositionSettings,
  saveReportCardPositionSettings,
} from '../controllers/admin/adminMarksReportController';

import {
  getExamSetups,
  getExamSetupById,
  getActiveExamSetup,
  createOrUpdateExamSetup,
  deleteExamSetup,
} from '../controllers/admin/adminExamSetupController';

import {
  getFinanceOverview,
  getFeeTypes,
  createFeeType,
  updateFeeType,
  deleteFeeType,
  bulkCreateFeeTypes,
  getFeeAssignments,
  saveFeeAssignments,
  previewBatchInvoices,
  generateBatchInvoices,
  getSingleInvoicePdf,
  getSingleReceiptPdf,
  getBatchInvoicesPdf,
  getInvoices,
  createInvoice,
  deleteInvoice,
  recordInvoicePayment,
  deleteInvoicePayment,
  getRecentPayments,
  getStudentFeeSummaries,
  exportFinanceCsv,
  exportFinancePdf,
  getFeeGroups,
  createFeeGroup,
  updateFeeGroup,
  deleteFeeGroup,
  allocateFeeGroup,
  bulkDuesPost,
  bulkPaymentsPost,
  sendParentReminder,
  getCollectionsReport,
  getVoucherHeads,
  createVoucherHead,
  updateVoucherHead,
  archiveVoucherHead,
  getOfficeTransactions,
  createOfficeTransaction,
  updateOfficeTransaction,
  voidOfficeTransaction,
  getSchoolBank,
  updateSchoolBank,
  reversePaymentController,
  createFeeRefundController,
  createFeeAdjustmentController,
  getLegacyFeesForReview,
  assignLegacyFeeTermSession,
  syncLedgerBackfillController,
} from '../controllers/admin/adminFinanceController';

import {
  getAccountingDashboard,
  getChartOfAccounts,
  createChartOfAccount,
  updateChartOfAccount,
  archiveChartOfAccount,
  getFinancialAccounts,
  createFinancialAccount,
  updateFinancialAccount,
  postOpeningBalance,
  getJournalEntries,
  createManualJournal,
  reverseManualJournal,
  getPendingApprovals,
  approveOfficeTransaction,
  rejectOfficeTransaction,
  approveFeeRefund,
  rejectFeeRefund,
  approveManualJournal,
  getBankReconciliation,
  importBankStatementLines,
  matchReconciliationLine,
  getAccountingPeriods,
  createAccountingPeriod,
  closeAccountingPeriod,
  reopenAccountingPeriod,
  getFinanceSettings,
  updateFinanceSettings,
  getMyFinancePermissions,
  getFinancePermissions,
  upsertFinancePermission,
  revokeFinancePermission,
  getFinanceAuditLogs,
  getFinancialReport,
  exportFinancialReport,
  getTransactionDetail,
  runManualLedgerSync,
} from '../controllers/admin/adminAccountingController';

import {
  getEvents,
  createEvent,
  updateEvent,
  deleteEvent,
  getSettings,
  updateSettings,
  getClassTeacherSignatures,
  updateClassTeacherSignature,
  resetSchoolInfo,
  deleteBrandingAsset,
  uploadLogo,
  getSchoolInfo,
  uploadAdminPhoto,
  getInventory,
  createInventoryItem,
  recordInventoryPurchase,
  recordInventorySale,
  deleteInventoryItem,
  getMyEduRideConfigHandler,
  saveMyEduRideConfigHandler,
  testMyEduRideConnectionHandler,
  syncRosterHandler,
  getMyEduRideOverview,
  getMyEduRideBuses,
  getGateLogsHandler,
  scanGateLogHandler,
  boardManifestHandler,
  exportGateLogsCsvHandler,
  exportGateLogsPdfHandler,
  getLandingPageConfig,
  updateLandingPageConfig,
  uploadAdminLandingPageMedia,
  getDomainConfig,
  updateDomain,
  verifyDns,
  removeDomain,
} from '../controllers/admin/adminSettingsCmsController';

import {
  getAcademicSessions,
  createAcademicSession,
  updateAcademicSession,
  deleteAcademicSession,
  setCurrentAcademicSession,
} from '../controllers/admin/adminAcademicSessionController';

const upload = multer({ limits: { fileSize: 10 * 1024 * 1024 } });

const router = Router();

// ─────────────────────────────────────────────────────────────────────────────
// UNRESTRICTED / UNIVERSAL ROLE LOOKUPS (e.g. Navigation Header info)
// ─────────────────────────────────────────────────────────────────────────────
router.get('/school-info', getSchoolInfo);
router.post('/profile/upload-photo', upload.single('file'), uploadAdminPhoto);

// ─────────────────────────────────────────────────────────────────────────────
// BRANCH ADMIN ROLE-PROTECTED ROUTE MAPPINGS
// ─────────────────────────────────────────────────────────────────────────────
router.use(requireBranchAdmin);

// ============================================================================
// 1. STATS, OVERVIEW, REPORTS & GAMIFICATION
// ============================================================================
router.get('/stats', getAdminStats);
router.get('/staff-activity', getStaffActivity);
router.get('/reports/comprehensive', getComprehensiveReports);
router.get('/reports/student-records', getStudentRecordsReport);
router.get('/reports/attendance-analytics', getAttendanceAnalyticsReport);
router.get('/reports/financial-aging', getFinancialAgingDebtorsReport);
router.get('/reports/admissions-funnel', getAdmissionsFunnelReport);
router.get('/reports/inventory-valuation', getInventoryValuationReport);
router.get('/reports/staff-attendance-audit', getStaffAttendanceAuditReport);
router.get('/reports/export-csv', exportCentralReportCsv);
router.get('/gamification/config', getGamificationConfig);
router.post('/gamification/config', updateGamificationConfig);

// ============================================================================
// 2. STUDENTS, PARENTS, ADMISSIONS, ID CARDS & CERTIFICATES
// ============================================================================
router.get('/students-parents', getStudentsParents);
router.get('/parents/search', searchParents);
router.post('/students/onboard-with-photo', upload.single('file'), onboardStudentWithPhoto);
router.post('/students/onboard', upload.single('file'), onboardStudentWithPhoto);
router.post('/students/bulk-import', upload.single('file'), bulkImportStudents);
router.get('/students/export-credential-slips', exportCredentialSlips);
router.post('/students/:id/promote', promoteStudents);
router.post('/students/promote', promoteStudents);
router.get('/students/:id/profile', getStudentProfile);
router.put('/students/:id/profile', updateStudentProfile);
router.post('/students/:id/upload-photo', upload.single('file'), uploadStudentPhoto);
router.post('/parents/:id/upload-photo', upload.single('file'), uploadParentPhoto);
router.put('/parents/:id', updateParent);
router.delete('/parents/:id', deleteParent);
router.post('/parents/:id/attach-student', attachStudentToParent);
router.post('/parents/:id/detach-student', detachStudentFromParent);
router.post('/parents/:id/reassign-student', reassignStudentParent);

// Parent EduChat Communication Endpoints
router.get('/parents/:parentId/messages', getParentMessages);
router.post('/parents/:parentId/messages', sendParentMessage);
router.put('/parent-messages/:messageId', updateParentMessage);
router.delete('/parent-messages/:messageId', deleteParentMessage);
router.post('/parents/broadcast', sendParentBroadcast);
router.post('/students/:id/toggle-status', toggleStudentStatus);
router.post('/students/:id/move-to-alumni', moveToAlumni);
router.post('/students/:id/restore-from-alumni', restoreFromAlumni);
router.get('/students/:id', getStudentById);
router.put('/students/:id', updateStudent);
router.delete('/students/:id', deleteStudent);
router.get('/alumni', getAlumniStudents);
router.post('/students/sibling-request', processSiblingRequest);
router.get('/sibling-requests', getSiblingRequests);
router.post('/sibling-requests/:id/approve', approveSiblingRequest);
router.post('/sibling-requests/:id/reject', rejectSiblingRequest);
router.get('/classroom-students', getClassroomStudents);
router.get('/classrooms/:id/students', getClassroomStudents);
router.post('/classrooms/remove-student-enrollment', removeStudentEnrollment);
router.get('/online-admissions', getOnlineAdmissions);
router.patch('/online-admissions/:id', updateOnlineAdmission);
router.post('/online-admissions/:id/review', reviewOnlineAdmission);
router.post('/online-admissions/:id/status', reviewOnlineAdmission);
router.post('/students/parse-document', upload.single('file'), parseStudentDocument);

router.get('/id-cards', getIdCards);
router.get('/id-cards/stats', getIdCardsStats);
router.get('/id-cards/students', getStudentsForIdCards);
router.get('/id-cards/staff', getStaffForIdCards);
router.post('/id-cards/provision', provisionIdCardHandler);
router.post('/id-cards/provision/student/:studentId', provisionStudentIdCardHandler);
router.post('/id-cards/provision/staff/:userId', provisionStaffIdCardHandler);
router.post('/id-cards/provision/batch', batchProvisionIdCardsHandler);
router.post('/id-cards/batch-provision', batchProvisionIdCardsHandler);
router.post('/id-cards/revoke', revokeIdCardHandler);
router.put('/id-cards/:cardId/revoke', revokeIdCardHandler);
router.get('/id-cards/download-pdf', downloadIdCardPdf);
router.get('/id-cards/:cardId/download', downloadIdCardPdf);
router.get('/id-cards/:cardId/download-pdf', downloadIdCardPdf);
router.get('/id-cards/template-config', getIdCardTemplateConfig);
router.post('/id-cards/template-config', saveIdCardTemplateConfig);
router.get('/card-template', getIdCardTemplateConfig);
router.put('/card-template', saveIdCardTemplateConfig);
router.post('/card-template', saveIdCardTemplateConfig);

router.get('/credentials-slips/class-pdf', exportCredentialSlips);

router.get('/certificates', getCertificates);
router.post('/certificates/issue', issueCertificate);
router.get('/certificates/:id/download', downloadCertificatePdf);
router.get('/certificates/:id/download-pdf', downloadCertificatePdf);

// ============================================================================
// 3. TEACHERS, STAFF & HUMAN RESOURCES (HR)
// ============================================================================
router.get('/teachers-staff', getTeachersStaff);
router.get('/roles', getRoles);
router.post('/roles', createRole);
router.put('/roles/:id', updateRole);
router.delete('/roles/:id', deleteRole);
router.post('/teachers/onboard', onboardTeacher);
router.put('/teachers/:id', updateTeacher);
router.delete('/teachers/:id', deactivateTeacher);
router.post('/staff/:id/upload-photo', upload.single('file'), uploadStaffPhoto);
router.post('/teachers/:id/upload-photo', upload.single('file'), uploadTeacherPhoto);
router.post('/teachers/:id/toggle-status', toggleTeacherStatus);
router.post('/staff/:id/toggle-status', toggleStaffStatus);
router.put('/staff/:id', updateStaff);
router.delete('/staff/:id', deleteStaff);
router.get('/staff-messages', getStaffMessages);
router.post('/staff-messages', sendStaffMessage);
router.get('/staff/attendance', getStaffAttendance);
router.post('/staff/attendance', saveStaffAttendance);
router.get('/attendance/staff', getStaffAttendance);
router.post('/attendance/staff/batch-save', saveStaffAttendance);

router.get('/hr/leave-categories', getLeaveCategories);
router.post('/hr/leave-categories', createLeaveCategory);
router.get('/hr/leave-requests', getLeaveRequests);
router.post('/hr/leave-requests/:id/review', reviewLeaveRequest);

router.get('/hr/payroll/components', getPayrollComponents);
router.post('/hr/payroll/components', createPayrollComponent);
router.get('/hr/payroll/runs', getPayrollRuns);
router.post('/hr/payroll/process', processPayroll);
router.get('/hr/payroll/runs/:id/payslip/:staffId', downloadPayslipPdf);

router.get('/hr/salary-advances', getSalaryAdvances);
router.post('/hr/salary-advances', createSalaryAdvance);
router.post('/hr/salary-advances/:id/review', reviewSalaryAdvance);

router.get('/hr/conduct-logs', getConductLogs);
router.post('/hr/conduct-logs', createConductLog);

router.get('/hr/employment-letters', getEmploymentLetters);
router.post('/hr/employment-letters/ai-draft', aiDraftEmploymentLetter);
router.post('/hr/employment-letters', createEmploymentLetter);
router.get('/hr/employment-letters/:id/download-pdf', downloadEmploymentLetterPdf);

// ============================================================================
// 4. ACADEMICS, CURRICULUM, SECTIONS & LIBRARY
// ============================================================================
router.get('/classes', getClasses);
router.get('/classes-sections', getClassesSections);
router.post('/classes', createClass);
router.put('/classes/:id', updateClass);
router.delete('/classes/:id', deleteClass);
router.post('/classes/seed-presets', seedClassPresets);
router.post('/classes/seed-preset', seedClassPresets);
router.post('/classes/:id/toggle-ecd', toggleClassEcd);
router.post('/classes/toggle-ecd', toggleClassEcd);
router.post('/classes/:id/toggle-uses-scores', toggleClassUsesScores);
router.post('/classes/toggle-uses-scores', toggleClassUsesScores);
router.post('/classes/allocate-sections', allocateSection);
router.post('/classes/:id/allocate-sections', allocateSection);
router.post('/sections', createSection);
router.put('/sections/:id', updateSection);
router.delete('/sections/:id', deleteSection);
router.post('/sections/allocate', allocateSection);
router.get('/subjects', getSubjects);
router.post('/subjects', createSubject);
router.put('/subjects/:id', updateSubject);
router.delete('/subjects/:id', deleteSubject);
router.post('/subjects/assign', assignSubject);
router.post('/subjects/assign-bulk', assignSubjectBulk);
router.delete('/subjects/assign/:id', deleteSubjectAssignment);

// Class Academic Management: Class Teacher & Subject Teacher Assignments
router.get('/classes/:classId/academic-overview', getClassAcademicOverview);
router.post('/classes/:classId/allocate-subjects', allocateClassSubjects);
router.post('/classes/:classId/class-teacher', assignClassTeacher);
router.delete('/classes/:classId/class-teacher', removeClassTeacher);
router.post('/classes/:classId/assign-subject-teacher', assignSubjectTeacher);
router.post('/classes/:classId/remove-subject-teacher', removeSubjectTeacher);

router.get('/student-attendance', getStudentAttendance);
router.post('/student-attendance', saveStudentAttendance);
router.get('/attendance/students', getStudentAttendance);
router.post('/attendance/students/batch-save', saveStudentAttendance);
router.get('/attendance/register', getAdminAttendanceRegister);
router.post('/attendance/register/unlock', unlockAdminAttendanceRegister);
router.get('/attendance/monthly-report', getMonthlyAttendanceReport);
router.get('/attendance/daily-report', getDailyAttendanceReport);
router.get('/promotion/selection', getPromotionSelection);
router.get('/promotions/class-students', getPromotionSelection);
router.post('/promotion/promote', promoteStudentCohort);
router.post('/promotions/batch', promoteStudentCohort);
router.get('/promotion/history', getPromotionHistory);
router.get('/promotions/history', getPromotionHistory);

router.get('/library/resources', getLibraryResources);
router.post('/library/resources', createLibraryResource);
router.post('/library/resources/ai-ebook-draft', aiDraftEbookResource);
router.post('/library/issues', issueLibraryBook);
router.post('/library/returns', returnLibraryBook);
router.delete('/library/resources/:id', deleteLibraryResource);

router.get('/lesson-plans', getLessonPlans);
router.post('/lesson-plans/generate', generateAdminLessonPlan);
router.post('/lesson-plans', createAdminLessonPlan);
router.put('/lesson-plans/:id', updateAdminLessonPlan);
router.post('/lesson-plans/:id/approve', approveLessonPlan);
router.post('/lesson-plans/:id/revision', requestLessonPlanRevision);
router.get('/lesson-plans/:id/export-pdf', exportLessonPlanPdf);
router.get('/lesson-plans/:id/pdf', exportLessonPlanPdf);

// ============================================================================
// 5. TIMETABLE & AI SCHEDULING
// ============================================================================
router.get('/timetable/sessions', getTimetableSessions);
router.get('/timetable', getTimetable);
router.post('/timetable/slot', createTimetableSlot);
router.delete('/timetable/slot/:id', deleteTimetableSlot);
router.post('/timetable/publish', publishTimetable);
router.post('/timetable/clear', clearTimetable);
router.post('/timetable/ai-generate', aiGenerateTimetable);

// ============================================================================
// 6. EXAMS, EVALUATION MATRICES, HALLS & CBT ENGINE
// ============================================================================
router.get('/exams', getExams);
router.post('/exams', createExam);
router.put('/exams/:id', updateExam);
router.delete('/exams/:id', deleteExam);
router.get('/evaluation-matrices', getEvaluationMatrices);
router.post('/evaluation-matrices', createEvaluationMatrix);
router.put('/evaluation-matrices/:id', updateEvaluationMatrix);
router.delete('/evaluation-matrices/:id', deleteEvaluationMatrix);
router.post('/evaluation-matrices/:id/set-default', setDefaultEvaluationMatrix);
router.post('/evaluation-matrices/assign-class', assignMatrixToClass);

// Grading Scale & Performance Benchmarks
router.get('/grading-scales', getGradingScales);
router.post('/grading-scales', createGradingScale);
router.put('/grading-scales/:id', updateGradingScale);
router.delete('/grading-scales/:id', deleteGradingScale);
router.post('/grading-scales/:id/set-default', setDefaultGradingScale);
router.post('/grading-scales/assign-class', assignGradingScaleToClass);
router.get('/exam-halls', getExamHalls);
router.post('/exam-halls', createExamHall);
router.put('/exam-halls/:id', updateExamHall);
router.delete('/exam-halls/:id', deleteExamHall);
router.get('/exam-schedule', getExamSchedule);
router.post('/exam-schedule/slot', createExamScheduleSlot);
router.delete('/exam-schedule/slot/:id', deleteExamScheduleSlot);
router.post('/exam-schedule/publish', publishExamSchedule);
router.post('/exam-schedule/clear', clearExamSchedule);

router.get('/cbt/groups', getCbtGroups);
router.post('/cbt/groups', createCbtGroup);
router.delete('/cbt/groups/:id', deleteCbtGroup);
router.get('/cbt/distributions', getCbtDistributions);
router.post('/cbt/distributions', createCbtDistribution);
router.put('/cbt/distributions/:id', createCbtDistribution);
router.post('/cbt/distributions/:id/reschedule', rescheduleCbtDistribution);
router.post('/cbt/distributions/:id/toggle-publish', togglePublishCbtDistribution);
router.delete('/cbt/distributions/:id', deleteCbtDistribution);
router.get('/cbt/question-bank', getCbtQuestionBank);
router.post('/cbt/question-bank', createCbtQuestion);
router.put('/cbt/question-bank/:id', updateCbtQuestion);
router.delete('/cbt/question-bank/:id', deleteCbtQuestion);
router.post('/cbt/question-bank/import', importCbtQuestions);
router.post('/cbt/question-bank/extract', extractQuestionDrafts);
router.post('/cbt/question-bank/bulk', bulkSaveQuestionBank);
router.post('/cbt/question-bank/ai-generate', aiGenerateCbtQuestions);
router.get('/cbt/distributions/:id/analytics', getCbtDistributionAnalytics);
router.post('/cbt/distributions/:id/sync-marks', syncCbtMarks);
router.post('/cbt/distributions/:id/override-mark', overrideCbtMark);
router.post('/cbt/sync', syncCbtLegacy);
router.get('/online-exams', getAdminOnlineExams);
router.delete('/online-exams/:id', deleteAdminOnlineExam);

router.get('/homeworks', getAdminHomeworks);
router.post('/homeworks', createAdminHomework);
router.get('/homeworks/:id/submissions', getAdminHomeworkSubmissions);
router.post('/homeworks/submissions/:id/grade', gradeAdminHomeworkSubmission);
router.post('/homeworks/:id/batch-grade', batchGradeAdminHomework);
router.post('/homeworks/:id/auto-grade', autoGradeAdminHomework);
router.delete('/homeworks/:id', deleteAdminHomework);

// ============================================================================
// 7. MARKS ENTRY, COMMENTARY & REPORT CARDS
// ============================================================================

// Exam Master Setup (CBT / Hybrid / Manual Mode Configuration)
router.get('/academics/exam-setup/active', getActiveExamSetup);
router.get('/academics/exam-setup', getExamSetups);
router.post('/academics/exam-setup', createOrUpdateExamSetup);
router.put('/academics/exam-setup', createOrUpdateExamSetup);
router.get('/academics/exam-setup/:id', getExamSetupById);
router.put('/academics/exam-setup/:id', createOrUpdateExamSetup);
router.delete('/academics/exam-setup/:id', deleteExamSetup);

router.get('/marks-entry', getMarksEntry);
router.post('/marks-entry/batch-save', saveMarksEntryBatch);
router.post('/marks-entry/ai-distribute', aiDistributeMarks);
router.get('/subject-comments', getSubjectComments);
router.post('/subject-comments/batch-save', saveSubjectCommentsBatch);
router.get('/commentary/pending', getPendingCommentary);
router.post('/commentary/review', reviewCommentary);
router.get('/report-cards/classes', getReportCardClasses);
router.get('/report-cards/students', getReportCardStudents);
router.get('/report-cards/export-pdf', exportReportCardPdf);
router.post('/report-cards/send-whatsapp', sendStudentReportCardWhatsApp);
router.get('/report-cards/export-batch-pdf', exportBatchReportCardsPdf);
router.post('/report-cards/commentary', saveReportCardCommentary);
router.post('/report-cards/behavioral', saveReportCardBehavioral);
router.post('/report-cards/ai-comments', generateAiComments);
router.post('/report-cards/batch-generate-commentary', batchGenerateCommentary);
router.post('/report-cards/batch-save-commentary', batchSaveCommentary);
router.get('/report-cards/publish-status', getReportCardPublishStatus);
router.post('/report-cards/toggle-publish', togglePublishReportCards);
router.get('/report-cards/position-settings', getReportCardPositionSettings);
router.post('/report-cards/position-settings', saveReportCardPositionSettings);

// ============================================================================
// 8. FINANCES, INVOICES, PAYMENTS, VOUCHERS, BANK & DOUBLE-ENTRY ACCOUNTING
// ============================================================================
router.get('/finances/overview', requireFinanceAccess('canViewReports'), getFinanceOverview);
router.get('/finances/fee-types', requireFinanceAccess(), getFeeTypes);
router.post('/finances/fee-types', requireFinanceAccess('canManageFees'), createFeeType);
router.put('/finances/fee-types/:id', requireFinanceAccess('canManageFees'), updateFeeType);
router.delete('/finances/fee-types/:id', requireFinanceAccess('canManageFees'), deleteFeeType);
router.post('/finances/fee-types/bulk', requireFinanceAccess('canManageFees'), bulkCreateFeeTypes);
router.get('/finances/fee-assignments', requireFinanceAccess(), getFeeAssignments);
router.post('/finances/fee-assignments', requireFinanceAccess('canManageFees'), saveFeeAssignments);
router.get('/finances/invoices/batch-preview', requireFinanceAccess('canManageFees'), previewBatchInvoices);
router.post('/finances/invoices/batch-preview', requireFinanceAccess('canManageFees'), previewBatchInvoices);
router.post('/finances/invoices/batch-generate', requireFinanceAccess('canManageFees'), generateBatchInvoices);
router.post('/finances/invoices/bulk', requireFinanceAccess('canManageFees'), generateBatchInvoices);
router.get('/finances/invoices/:id/pdf', requireFinanceAccess(), getSingleInvoicePdf);
router.get('/finances/invoices/:id/receipt-pdf', requireFinanceAccess(), getSingleReceiptPdf);
router.get('/finances/invoices/batch-pdf', requireFinanceAccess(), getBatchInvoicesPdf);
router.get('/finances/invoices', requireFinanceAccess(), getInvoices);
router.post('/finances/invoices', requireFinanceAccess('canManageFees'), createInvoice);
router.delete('/finances/invoices/:id', requireFinanceAccess('canManageFees'), deleteInvoice);
router.post('/finances/invoices/:id/void', requireFinanceAccess('canManageFees'), deleteInvoice);
router.post('/finances/payments', requireFinanceAccess('canCollectFees'), recordInvoicePayment);
router.post('/finances/payments/:id/reverse', requireFinanceAccess('canCollectFees'), reversePaymentController);
router.delete('/finances/payments/:id', requireFinanceAccess('canCollectFees'), deleteInvoicePayment);
router.post('/finances/refunds', requireFinanceAccess('canCollectFees'), createFeeRefundController);
router.post('/finances/adjustments', requireFinanceAccess('canManageFees'), createFeeAdjustmentController);
router.get('/finances/recent-payments', requireFinanceAccess(), getRecentPayments);
router.get('/finances/student-fee-summaries', requireFinanceAccess(), getStudentFeeSummaries);
router.get('/finances/export/csv', requireFinanceAccess('canViewReports'), exportFinanceCsv);
router.get('/finances/export/pdf', requireFinanceAccess('canViewReports'), exportFinancePdf);
router.get('/finances/fee-groups', requireFinanceAccess(), getFeeGroups);
router.post('/finances/fee-groups', requireFinanceAccess('canManageFees'), createFeeGroup);
router.put('/finances/fee-groups/:id', requireFinanceAccess('canManageFees'), updateFeeGroup);
router.delete('/finances/fee-groups/:id', requireFinanceAccess('canManageFees'), deleteFeeGroup);
router.post('/finances/fee-groups/:id/allocate', requireFinanceAccess('canManageFees'), allocateFeeGroup);
router.post('/finances/bulk-dues-post', requireFinanceAccess('canManageFees'), bulkDuesPost);
router.post('/finances/bulk-payments-post', requireFinanceAccess('canCollectFees'), bulkPaymentsPost);
router.post('/finances/send-parent-reminder', requireFinanceAccess('canCollectFees'), sendParentReminder);
router.get('/finances/reports/collections', requireFinanceAccess('canViewReports'), getCollectionsReport);
router.get('/finances/voucher-heads', requireFinanceAccess(), getVoucherHeads);
router.post('/finances/voucher-heads', requireFinanceAccess('canRecordIncomeExpense'), createVoucherHead);
router.put('/finances/voucher-heads/:id', requireFinanceAccess('canRecordIncomeExpense'), updateVoucherHead);
router.post('/finances/voucher-heads/:id/archive', requireFinanceAccess('canRecordIncomeExpense'), archiveVoucherHead);
router.get('/finances/office-transactions', requireFinanceAccess(), getOfficeTransactions);
router.post('/finances/office-transactions', requireFinanceAccess('canRecordIncomeExpense'), createOfficeTransaction);
router.put('/finances/office-transactions/:id', requireFinanceAccess('canRecordIncomeExpense'), updateOfficeTransaction);
router.post('/finances/office-transactions/:id/void', requireFinanceAccess('canRecordIncomeExpense'), voidOfficeTransaction);
router.get('/finances/school-bank', requireFinanceAccess(), getSchoolBank);
router.post('/finances/school-bank', requireFinanceAccess('canRecordIncomeExpense'), updateSchoolBank);
router.put('/finances/school-bank', requireFinanceAccess('canRecordIncomeExpense'), updateSchoolBank);
router.get('/finances/legacy-review', requireFinanceAccess('canManageFees'), getLegacyFeesForReview);
router.post('/finances/legacy-review/assign', requireFinanceAccess('canManageFees'), assignLegacyFeeTermSession);
router.post('/finances/sync-ledger', requireFinanceAccess('canPostJournals'), syncLedgerBackfillController);

// Double-Entry Accounting, Controls, Reconciliation, 8 Reports & Exports
router.get('/accounting/my-permissions', requireFinanceAccess(), getMyFinancePermissions);
router.get('/accounting/dashboard', requireFinanceAccess('canViewReports'), getAccountingDashboard);
router.post('/accounting/sync-ledger', requireFinanceAccess('canPostJournals'), runManualLedgerSync);

router.get('/accounting/coa', requireFinanceAccess(), getChartOfAccounts);
router.post('/accounting/coa', requireFinanceAccess('canPostJournals'), createChartOfAccount);
router.put('/accounting/coa/:id', requireFinanceAccess('canPostJournals'), updateChartOfAccount);
router.post('/accounting/coa/:id/archive', requireFinanceAccess('canPostJournals'), archiveChartOfAccount);

router.get('/accounting/financial-accounts', requireFinanceAccess(), getFinancialAccounts);
router.post('/accounting/financial-accounts', requireFinanceAccess('canPostJournals'), createFinancialAccount);
router.put('/accounting/financial-accounts/:id', requireFinanceAccess('canPostJournals'), updateFinancialAccount);
router.post('/accounting/opening-balances', requireFinanceAccess('canPostJournals'), postOpeningBalance);

router.get('/accounting/journals', requireFinanceAccess('canViewReports'), getJournalEntries);
router.post('/accounting/journals', requireFinanceAccess('canPostJournals'), createManualJournal);
router.post('/accounting/journals/:id/reverse', requireFinanceAccess('canPostJournals'), reverseManualJournal);
router.post('/accounting/journals/:id/approve', requireFinanceAccess('canApproveTransactions'), approveManualJournal);

router.get('/accounting/approvals', requireFinanceAccess('canApproveTransactions'), getPendingApprovals);
router.post('/accounting/approvals/office-transactions/:id/approve', requireFinanceAccess('canApproveTransactions'), approveOfficeTransaction);
router.post('/accounting/approvals/office-transactions/:id/reject', requireFinanceAccess('canApproveTransactions'), rejectOfficeTransaction);
router.post('/accounting/approvals/refunds/:id/approve', requireFinanceAccess('canApproveTransactions'), approveFeeRefund);
router.post('/accounting/approvals/refunds/:id/reject', requireFinanceAccess('canApproveTransactions'), rejectFeeRefund);

router.get('/accounting/reconciliation', requireFinanceAccess('canViewReports'), getBankReconciliation);
router.post('/accounting/reconciliation/import', requireFinanceAccess('canReconcile'), importBankStatementLines);
router.post('/accounting/reconciliation/lines/:id/match', requireFinanceAccess('canReconcile'), matchReconciliationLine);

router.get('/accounting/periods', requireFinanceAccess('canViewReports'), getAccountingPeriods);
router.post('/accounting/periods', requireFinanceAccess('canClosePeriods'), createAccountingPeriod);
router.post('/accounting/periods/:id/close', requireFinanceAccess('canClosePeriods'), closeAccountingPeriod);
router.post('/accounting/periods/:id/reopen', requireFinanceAccess('canClosePeriods'), reopenAccountingPeriod);

router.get('/accounting/settings', requireFinanceAccess('canViewReports'), getFinanceSettings);
router.put('/accounting/settings', requireFinanceAccess('canClosePeriods'), updateFinanceSettings);

router.get('/accounting/permissions', requireFinanceAccess('canManagePermissions'), getFinancePermissions);
router.post('/accounting/permissions', requireFinanceAccess('canManagePermissions'), upsertFinancePermission);
router.delete('/accounting/permissions/:userId', requireFinanceAccess('canManagePermissions'), revokeFinancePermission);

router.get('/accounting/audit-logs', requireFinanceAccess('canViewReports'), getFinanceAuditLogs);

router.get('/accounting/reports/transactions/:sourceType/:sourceId', requireFinanceAccess('canViewReports'), getTransactionDetail);
router.get('/accounting/reports/:reportType/export', requireFinanceAccess('canViewReports'), exportFinancialReport);
router.get('/accounting/reports/:reportType', requireFinanceAccess('canViewReports'), getFinancialReport);

// ============================================================================
// 9. EVENTS, SETTINGS, INVENTORY, MYEDURIDE, LANDING PAGE CMS & DOMAINS
// ============================================================================
router.get('/events', getEvents);
router.post('/events', createEvent);
router.put('/events/:id', updateEvent);
router.delete('/events/:id', deleteEvent);

router.get('/sessions', getAcademicSessions);
router.post('/sessions', createAcademicSession);
router.put('/sessions/:id/current', setCurrentAcademicSession);
router.put('/sessions/:id', updateAcademicSession);
router.delete('/sessions/:id', deleteAcademicSession);

router.get('/settings', getSettings);
router.post('/settings', updateSettings);
router.get('/settings/class-signatures', getClassTeacherSignatures);
router.post('/settings/class-signatures', updateClassTeacherSignature);
router.put('/settings/school-info', updateSettings);
router.delete('/settings/school-info', resetSchoolInfo);
router.put('/settings/branding', updateSettings);
router.delete('/settings/branding/assets/:assetType', deleteBrandingAsset);
router.post('/settings/upload-logo', upload.single('file'), uploadLogo);

router.get('/inventory', getInventory);
router.post('/inventory/items', createInventoryItem);
router.post('/inventory/purchase', recordInventoryPurchase);
router.post('/inventory/sale', recordInventorySale);
router.delete('/inventory/items/:id', deleteInventoryItem);

import {
  getUserCredentials,
  resetUserPassword,
  updateUserCredentials,
} from '../controllers/admin/adminUserController';

router.get('/myeduride/config', getMyEduRideConfigHandler);
router.post('/myeduride/config', saveMyEduRideConfigHandler);
router.post('/myeduride/test-connection', testMyEduRideConnectionHandler);
router.post('/myeduride/sync-roster', syncRosterHandler);
router.get('/myeduride/overview', getMyEduRideOverview);
router.get('/myeduride/buses', getMyEduRideBuses);
router.get('/myeduride/gate-logs', getGateLogsHandler);
router.post('/myeduride/gate-logs/scan', scanGateLogHandler);
router.post('/myeduride/manifest/board', boardManifestHandler);
router.get('/myeduride/export/csv', exportGateLogsCsvHandler);
router.get('/myeduride/export/pdf', exportGateLogsPdfHandler);

router.get('/landing-page', getLandingPageConfig);
router.put('/landing-page', updateLandingPageConfig);
router.post('/landing-page', updateLandingPageConfig);
router.post('/landing-page/upload-media', uploadAdminLandingPageMedia);

router.get('/domain/config', getDomainConfig);
router.post('/domain/update', updateDomain);
router.post('/domain/verify-dns', verifyDns);
router.delete('/domain/remove', removeDomain);

// User Credential Management & Global Reset
router.get('/users/:userId/credentials', getUserCredentials);
router.post('/users/:userId/reset-password', resetUserPassword);
router.put('/users/:userId/credentials', updateUserCredentials);
router.post('/users/:userId/credentials', updateUserCredentials);

export default router;
