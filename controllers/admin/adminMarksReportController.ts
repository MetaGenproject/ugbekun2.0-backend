import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import gamificationService from '../../lib/gamificationService';
import {
  generateReportCardPdf,
  generateMontessoriReportCardPdf,
  generateCommentBasedReportCardPdf,
  generateBatchClassReportCardsPdf,
} from '../../lib/pdfService';
import { generateBatchClassCommentary } from '../../lib/commentaryService';
import {
  listSubmittedAttendance,
  summarizeSubmittedAttendanceByStudent,
  summarizeSubmittedLogs,
} from '../../lib/attendanceRegisterService';
import {
  parseMarkScore,
  resolveClassEvaluationMatrix,
  resolveActiveMatrixColumnsForStage,
  resolveEffectiveMatrixStageForMarks,
  mapStudentMarkToMatrix,
  consolidateMarksByStudentAndSubject,
} from '../../lib/markParser';
import { resolveGradingScale, calculateGradeFromRanges } from '../../lib/gradingService';
import { resolveBranchActiveSessionId } from '../../lib/sessionResolver';
import { saveSignatureBase64 } from '../onboarding/onboardingController';
import { formatWhatsAppNumber } from '../../lib/smsService';
import {
  buildSharedReportCardToken,
  verifySharedReportCardToken,
  sendReportCardViaWhatsApp,
} from '../../lib/whatsappService';
import {
  resolveSchoolReportBranding,
  mergeClassNextTermFeeSetting,
  syncReportCardOnScoreSave,
  bulkSaveMarksBatch,
  bulkSaveSubjectCommentsBatch,
  buildDefaultRemarksForAverage,
  parseTeacherSignatureConfig,
  serializeTeacherSignatureConfig,
  resolveClassPositionPolicy,
  resolveAssignedClassSubjects,
  buildReportCardRowsForStudent,
  selectBestTeacherAllocation,
  termLabelForId,
} from '../../lib/reportCardHelper';

export function getRatingLabel(rating: number): string {
  switch (rating) {
    case 1:
      return '1 - Emerging';
    case 2:
      return '2 - Developing';
    case 3:
      return '3 - Satisfactory';
    case 4:
      return '4 - Proficient';
    case 5:
      return '5 - Advanced';
    default:
      return `${rating} / 5`;
  }
}

/**
 * GET /api/admin/marks-entry
 */
export async function getMarksEntry(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { classId, sectionId, subjectId, sessionId } = req.query;

    if (!classId || !subjectId) {
      return res.status(400).json({ success: false, message: 'classId and subjectId are required.' });
    }

    const cId = Number(classId);
    const subId = Number(subjectId);
    const secId = sectionId ? Number(sectionId) : undefined;

    const classData = await prisma.class.findFirst({
      where: { id: cId, branchId },
    });

    if (!classData) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    const dbMatrix = await resolveClassEvaluationMatrix(prisma, branchId, cId);
    const matrix: any = {
      id: dbMatrix.id,
      name: dbMatrix.name,
      code: dbMatrix.code,
      generalHeading: dbMatrix.generalHeading,
      description: dbMatrix.description,
      totalMarks: dbMatrix.totalMarks,
      isDefault: dbMatrix.isDefault,
      components: dbMatrix.columns.map((c) => ({
        key: c.key,
        code: c.code,
        name: c.label || c.name,
        label: c.label || c.name,
        maxMarks: c.maxMarks,
        passMarks: c.passMarks,
        category: c.category,
        displayOrder: c.displayOrder,
      })),
    };

    let activeSession = sessionId ? Number(sessionId) : await resolveBranchActiveSessionId(prisma, branchId);

    const enrollWhere: any = {
      classId: cId,
      branchId,
      isAlumni: 0,
      student: { active: true },
      sessionId: activeSession,
    };
    if (secId) enrollWhere.sectionId = secId;

    let enrolls = await prisma.enroll.findMany({
      where: enrollWhere,
      include: {
        student: {
          select: { id: true, firstName: true, lastName: true, registerNo: true, gender: true },
        },
        section: { select: { id: true, name: true } },
      },
      orderBy: [{ roll: 'asc' }, { id: 'desc' }],
    });

    if (enrolls.length === 0) {
      // Fallback: look for latest session enrollments for this class
      const fallbackEnroll = await prisma.enroll.findFirst({
        where: { classId: cId, branchId, isAlumni: 0, student: { active: true }, ...(secId ? { sectionId: secId } : {}) },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });
      if (fallbackEnroll?.sessionId) {
        activeSession = fallbackEnroll.sessionId;
        enrolls = await prisma.enroll.findMany({
          where: {
            classId: cId,
            branchId,
            isAlumni: 0,
            student: { active: true },
            sessionId: activeSession,
            ...(secId ? { sectionId: secId } : {}),
          },
          include: {
            student: {
              select: { id: true, firstName: true, lastName: true, registerNo: true, gender: true },
            },
            section: { select: { id: true, name: true } },
          },
          orderBy: [{ roll: 'asc' }, { id: 'desc' }],
        });
      }
    }

    // Exclude students who have since been promoted or enrolled in a higher/different class in this branch
    const candidateStudentIds = Array.from(new Set(enrolls.map((e) => e.studentId)));
    if (candidateStudentIds.length > 0) {
      const latestEnrolls = await prisma.enroll.findMany({
        where: {
          studentId: { in: candidateStudentIds },
          branchId,
          isAlumni: 0,
        },
        orderBy: [{ sessionId: 'desc' }, { id: 'desc' }],
      });

      const latestClassByStudent = new Map<number, number>();
      for (const le of latestEnrolls) {
        if (!latestClassByStudent.has(le.studentId)) {
          latestClassByStudent.set(le.studentId, le.classId);
        }
      }

      enrolls = enrolls.filter((e) => {
        const currentActiveClsId = latestClassByStudent.get(e.studentId);
        return currentActiveClsId === cId;
      });
    }

    const studentMap = new Map<number, any>();
    for (const e of enrolls) {
      if (e.student && !studentMap.has(e.student.id)) {
        studentMap.set(e.student.id, {
          id: e.student.id,
          name: [e.student.firstName, e.student.lastName].filter(Boolean).join(' ') || `Student #${e.student.id}`,
          roll: e.roll ? String(e.roll) : null,
          registerNo: e.student.registerNo,
          sectionName: e.section?.name,
        });
      }
    }

    const students = Array.from(studentMap.values());
    const studentIds = students.map((s) => s.id);

    // Query onlineExamSubmissions for CBT scores
    let cbtSubmissions: any[] = [];
    if (studentIds.length > 0) {
      try {
        cbtSubmissions = await prisma.onlineExamSubmission.findMany({
          where: {
            studentId: { in: studentIds },
            OR: [
              { submittedAt: { not: null } },
              { totalMark: { not: null } },
            ],
            onlineExam: {
              classId: cId,
              subjectId: subId,
              branchId,
            },
          },
          include: {
            onlineExam: {
              select: { id: true, title: true },
            },
          },
          orderBy: { id: 'desc' },
        });
      } catch (cbtErr) {
        console.warn('[MARKS] Could not fetch CBT submissions for marks entry:', cbtErr);
        cbtSubmissions = [];
      }
    }

    const cbtSubmissionMap: Record<number, any> = {};
    cbtSubmissions.forEach((sub) => {
      if (!cbtSubmissionMap[sub.studentId]) {
        cbtSubmissionMap[sub.studentId] = sub;
      }
    });

    const existingMarks = await prisma.mark.findMany({
      where: {
        branchId,
        classId: cId,
        subjectId: subId,
        sessionId: activeSession,
        ...(secId ? { sectionId: secId } : {}),
      },
    });

    const marksMap: Record<number, any> = {};
    existingMarks.forEach((m) => {
      let parsedComponents = {};
      try {
        if (m.mark && m.mark.startsWith('{')) {
          parsedComponents = JSON.parse(m.mark);
        }
      } catch (err) {
        // fallback
      }

      const cbtSub = cbtSubmissionMap[m.studentId];
      const hasCbtMark = m.cbtMark !== null && m.cbtMark !== undefined && String(m.cbtMark).trim() !== '';
      const cbtSubScore = cbtSub
        ? (cbtSub.totalMark !== null && cbtSub.totalMark !== undefined
            ? String(cbtSub.totalMark)
            : (cbtSub.score !== null && cbtSub.score !== undefined ? String(cbtSub.score) : null))
        : null;
      const effectiveCbt = hasCbtMark ? String(m.cbtMark) : cbtSubScore;

      marksMap[m.studentId] = {
        id: m.id,
        mark: m.mark,
        cbtMark: effectiveCbt,
        cbtSource: m.cbtSource || (cbtSub ? 'ONLINE_EXAM_SUBMISSION' : null),
        cbtExamTitle: cbtSub?.onlineExam?.title || null,
        cbtTotalMarks: cbtSub?.onlineExam?.totalMarks || null,
        absent: m.absent === '1' || m.absent === 'true',
        components: parsedComponents,
      };
    });

    // Populate for enrolled students who completed a CBT test but do not yet have a mark entry
    studentIds.forEach((sId) => {
      if (!marksMap[sId] && cbtSubmissionMap[sId]) {
        const cbtSub = cbtSubmissionMap[sId];
        const fallbackMark = cbtSub.totalMark !== null && cbtSub.totalMark !== undefined
          ? String(cbtSub.totalMark)
          : (cbtSub.score !== null && cbtSub.score !== undefined ? String(cbtSub.score) : null);
        marksMap[sId] = {
          id: 0,
          mark: '',
          cbtMark: fallbackMark,
          cbtSource: 'ONLINE_EXAM_SUBMISSION',
          cbtExamTitle: cbtSub.onlineExam?.title || null,
          cbtTotalMarks: cbtSub.onlineExam?.totalMarks || null,
          absent: false,
          components: {},
        };
      }
    });

    const parsedTermId = req.query.termId ? Number(req.query.termId) : 1;
    const commentsMap: Record<number, any> = {};
    if (classData.usesScores === false && studentIds.length > 0) {
      const existingComments = await prisma.subjectCommentAssessment.findMany({
        where: {
          studentId: { in: studentIds },
          classId: cId,
          subjectId: subId,
          sessionId: activeSession,
          termId: parsedTermId,
          branchId,
        },
      });
      existingComments.forEach((c) => {
        commentsMap[c.studentId] = {
          id: c.id,
          comment: c.comment,
          rating: c.rating,
          ratingLabel: getRatingLabel(c.rating),
        };
      });
    }

    return res.json({
      success: true,
      matrix,
      students,
      marksMap,
      commentsMap,
      usesScores: classData.usesScores ?? true,
      isCommentBased: !(classData.usesScores ?? true),
      classData: {
        id: classData.id,
        name: classData.name,
        evaluationMatrixId: classData.evaluationMatrixId,
        usesScores: classData.usesScores ?? true,
        isEcd: classData.isEcd || false,
        isCommentBased: !(classData.usesScores ?? true),
      },
    });
  } catch (error: any) {
    console.error('[ADMIN] Fetch marks entry error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch marks entry data.' });
  }
}

/**
 * GET /api/admin/subject-comments
 * Retrieve qualitative developmental comments for a class, subject, session, and term.
 */
export async function getSubjectComments(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, subjectId, sessionId, termId } = req.query;

  if (!classId || !subjectId) {
    return res.status(400).json({ success: false, message: 'classId and subjectId are required.' });
  }

  try {
    const cId = Number(classId);
    const subId = Number(subjectId);
    const parsedTermId = termId ? Number(termId) : 1;

    const classData = await prisma.class.findFirst({
      where: { id: cId, branchId },
    });

    if (!classData) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    let activeSession = sessionId ? Number(sessionId) : await resolveBranchActiveSessionId(prisma, branchId);

    const enrollWhere: any = {
      classId: cId,
      branchId,
      isAlumni: 0,
      student: { active: true },
      sessionId: activeSession,
    };
    if (sectionId) enrollWhere.sectionId = Number(sectionId);

    const enrolls = await prisma.enroll.findMany({
      where: enrollWhere,
      include: {
        student: {
          select: { id: true, firstName: true, lastName: true, registerNo: true, gender: true },
        },
        section: { select: { id: true, name: true } },
      },
      orderBy: [{ roll: 'asc' }, { id: 'desc' }],
    });

    const studentIds = Array.from(new Set(enrolls.map((e) => e.studentId)));

    const comments = await prisma.subjectCommentAssessment.findMany({
      where: {
        studentId: { in: studentIds },
        classId: cId,
        subjectId: subId,
        sessionId: activeSession,
        termId: parsedTermId,
        branchId,
      },
    });

    const commentsMap: Record<number, any> = {};
    comments.forEach((c) => {
      commentsMap[c.studentId] = {
        id: c.id,
        comment: c.comment,
        rating: c.rating,
        ratingLabel: getRatingLabel(c.rating),
      };
    });

    const students = enrolls.map((e) => ({
      id: e.student.id,
      name: [e.student.firstName, e.student.lastName].filter(Boolean).join(' ') || `Student #${e.student.id}`,
      registerNo: e.student.registerNo,
      sectionName: e.section?.name,
      comment: commentsMap[e.student.id]?.comment || '',
      rating: commentsMap[e.student.id]?.rating || 3,
    }));

    return res.json({
      success: true,
      usesScores: classData.usesScores,
      isCommentBased: !classData.usesScores,
      classData: { id: classData.id, name: classData.name, usesScores: classData.usesScores },
      students,
      commentsMap,
    });
  } catch (error: any) {
    console.error('[ADMIN] Fetch subject comments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch subject comments.' });
  }
}

/**
 * POST /api/admin/subject-comments/batch-save
 * Batch upserts qualitative subject comments and 1-5 ratings.
 */
export async function saveSubjectCommentsBatch(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, subjectId, sessionId, termId, assessments } = req.body;

  if (!classId || !subjectId || !Array.isArray(assessments)) {
    return res.status(400).json({
      success: false,
      message: 'classId, subjectId, and assessments array are required.',
    });
  }

  const cId = Number(classId);
  const subId = Number(subjectId);
  const parsedTermId = termId ? Number(termId) : 1;

  try {
    const [classData, resolvedDefaultSession] = await Promise.all([
      prisma.class.findFirst({ where: { id: cId, branchId }, select: { id: true } }),
      sessionId ? Promise.resolve(null) : resolveBranchActiveSessionId(prisma, branchId),
    ]);

    if (!classData) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    const activeSession = sessionId ? Number(sessionId) : (resolvedDefaultSession || 5);

    const items = assessments
      .filter((item: any) => Boolean(item?.studentId))
      .map((item: any) => {
        let rating = Number(item.rating) || 3;
        if (rating < 1) rating = 1;
        if (rating > 5) rating = 5;
        return {
          studentId: Number(item.studentId),
          comment: typeof item.comment === 'string' ? item.comment.trim() : '',
          rating,
        };
      });

    const savedStudentIds = await bulkSaveSubjectCommentsBatch(prisma, {
      branchId: branchId!,
      classId: cId,
      subjectId: subId,
      termId: parsedTermId,
      sessionId: activeSession,
      items,
      validateStudentBranch: true,
    });

    await syncReportCardOnScoreSave(prisma, {
      branchId: branchId!,
      classId: cId,
      sessionId: activeSession,
      studentIds: savedStudentIds,
      publishedBy: req.userId,
    });

    return res.json({
      success: true,
      message: `Successfully saved ${savedStudentIds.length} developmental comment assessments. Report cards updated immediately.`,
      savedCount: savedStudentIds.length,
    });
  } catch (error: any) {
    console.error('[ADMIN] Batch save subject comments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to save subject comments.' });
  }
}

/**
 * POST /api/admin/marks-entry/batch-save
 */
export async function saveMarksEntryBatch(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const { classId, sectionId, subjectId, sessionId, examId, marks } = req.body;

    if (!classId || !subjectId || !Array.isArray(marks)) {
      return res.status(400).json({ success: false, message: 'Invalid batch save payload.' });
    }

    const cId = Number(classId);
    const subId = Number(subjectId);
    const secId = sectionId ? Number(sectionId) : 1;
    const exId = examId ? Number(examId) : 1;
    const globalSetting = sessionId ? null : await prisma.globalSettings.findFirst({ select: { sessionId: true } });
    const activeSession = sessionId ? Number(sessionId) : globalSetting?.sessionId || 1;

    const items = marks
      .filter((item: any) => Boolean(item?.studentId))
      .map((item: any) => ({
        studentId: Number(item.studentId),
        mark: item.components ? JSON.stringify(item.components) : String(item.mark || '0'),
        absent: item.absent ? '1' : '0',
      }));

    const savedCount = await bulkSaveMarksBatch(prisma, {
      findWhere: {
        branchId,
        classId: cId,
        subjectId: subId,
        sessionId: activeSession,
      },
      branchId: branchId ?? null,
      classId: cId,
      sectionId: secId,
      subjectId: subId,
      examId: exId,
      sessionId: activeSession,
      items,
    });

    await syncReportCardOnScoreSave(prisma, {
      branchId: branchId!,
      classId: cId,
      sectionId: secId,
      sessionId: activeSession,
      studentIds: items.map((i) => i.studentId),
      publishedBy: req.userId,
    });

    return res.json({
      success: true,
      savedCount,
      reportCardUpdatedImmediately: true,
      message: `Batch marks save completed (${savedCount} student records updated). Report cards updated immediately.`,
    });
  } catch (error: any) {
    console.error('[ADMIN] Batch save marks error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to batch save marks.' });
  }
}

/**
 * POST /api/admin/marks-entry/ai-distribute
 */
export async function aiDistributeMarks(req: Request, res: Response): Promise<Response | void> {
  try {
    const { matrixComponents, studentTotals } = req.body;

    if (!Array.isArray(matrixComponents) || matrixComponents.length === 0) {
      return res.status(400).json({ success: false, message: 'Matrix components are required.' });
    }

    if (!Array.isArray(studentTotals) || studentTotals.length === 0) {
      return res.status(400).json({ success: false, message: 'Student totals array is required.' });
    }

    const matrixTotalMax =
      matrixComponents.reduce((sum: number, c: any) => sum + (Number(c.maxMarks) || 0), 0) || 100;

    const distributedMarksMap: Record<number, any> = {};

    studentTotals.forEach((st: any) => {
      const studentId = st.studentId;
      const totalScore = Math.min(Math.max(Number(st.totalScore) || 0, 0), matrixTotalMax);

      const components: Record<string, number> = {};
      let allocatedSum = 0;

      matrixComponents.forEach((comp: any, idx: number) => {
        const compMax = Number(comp.maxMarks) || 0;
        const isLast = idx === matrixComponents.length - 1;

        if (isLast) {
          components[comp.name] = Math.max(0, Math.round(totalScore - allocatedSum));
        } else {
          const ratio = compMax / matrixTotalMax;
          const assigned = Math.round(totalScore * ratio);
          components[comp.name] = assigned;
          allocatedSum += assigned;
        }
      });

      distributedMarksMap[studentId] = {
        totalScore,
        components,
      };
    });

    return res.json({
      success: true,
      distributedMarksMap,
      message: `Proportionally distributed scores across ${matrixComponents.length} assessment categories.`,
    });
  } catch (error: any) {
    console.error('[ADMIN] AI marks distribution error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to distribute marks.' });
  }
}

/**
 * Helper to resolve the correct academic session ID for report cards.
 * If a session is requested by the client, use it.
 * Otherwise, fall back to global settings, and if that session has 0 enrollments
 * for this branch, intelligently detect the latest session with enrollments.
 */
async function resolveReportCardSession(branchId?: number, requestedSessionId?: any): Promise<number> {
  if (requestedSessionId && !isNaN(Number(requestedSessionId)) && Number(requestedSessionId) > 0) {
    return Number(requestedSessionId);
  }

  const globalSetting = await prisma.globalSettings.findFirst();
  const defaultSessionId = globalSetting?.sessionId || 5;

  if (branchId) {
    const enrollCount = await prisma.enroll.count({
      where: { sessionId: defaultSessionId, branchId },
    });
    if (enrollCount > 0) {
      return defaultSessionId;
    }

    const latestWithStudents = await prisma.enroll.findFirst({
      where: { branchId },
      orderBy: { sessionId: 'desc' },
      select: { sessionId: true },
    });
    if (latestWithStudents?.sessionId) {
      return latestWithStudents.sessionId;
    }
  }

  return defaultSessionId;
}

/**
 * GET /api/admin/commentary/pending
 */
export async function getPendingCommentary(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const sessionId = await resolveReportCardSession(branchId, req.query.sessionId);

    const commentaries = await prisma.studentCommentary.findMany({
      where: {
        branchId,
        sessionId,
      },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
          },
        },
      },
      orderBy: {
        updatedAt: 'desc',
      },
    });

    return res.json({ success: true, commentaries });
  } catch (error) {
    console.error('[ADMIN] Fetch pending commentaries error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch commentaries.' });
  }
}

/**
 * POST /api/admin/commentary/review
 */
export async function reviewCommentary(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { commentaryId, status, reviewNotes } = req.body;

  if (!commentaryId || !status) {
    return res.status(400).json({ success: false, message: 'commentaryId and status are required.' });
  }

  if (!['PRINCIPAL_SIGNED_OFF', 'REJECTED'].includes(status)) {
    return res.status(400).json({ success: false, message: 'Invalid status. Must be PRINCIPAL_SIGNED_OFF or REJECTED.' });
  }

  try {
    const existing = await prisma.studentCommentary.findUnique({
      where: { id: Number(commentaryId) },
    });

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Commentary record not found.' });
    }

    if (existing.branchId !== branchId) {
      return res.status(403).json({ success: false, message: 'Access denied: commentary belongs to another branch.' });
    }

    await prisma.studentCommentary.update({
      where: { id: existing.id },
      data: {
        status,
        reviewerId: req.userId,
        reviewNotes: reviewNotes || null,
      },
    });

    gamificationService
      .checkStudentCommentaryApproval(prisma, existing.id, status, branchId!)
      .catch((err: any) => console.error('[Gamification] Error in commentary review trigger:', err.message));

    return res.json({ success: true, message: `Commentary ${status.toLowerCase()} successfully.` });
  } catch (error) {
    console.error('[ADMIN] Review commentary error:', error);
    return res.status(500).json({ success: false, message: 'Failed to review commentary.' });
  }
}

/**
 * GET /api/admin/report-cards/classes
 */
export async function getReportCardClasses(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;

  try {
    const sessionId = await resolveReportCardSession(branchId, req.query.sessionId);

    const sessions = await prisma.schoolYear.findMany({
      orderBy: { id: 'desc' },
      select: { id: true, schoolYear: true },
    });

    const classes = await prisma.class.findMany({
      where: { branchId },
      include: {
        sections: {
          select: {
            section: { select: { id: true, name: true } },
          },
        },
        enrolls: {
          where: { sessionId, branchId },
          select: { studentId: true, sectionId: true },
        },
      },
      orderBy: { name: 'asc' },
    });

    const [classPubs, branchSettings] = await Promise.all([
      prisma.classReportCardPublication.findMany({
        where: {
          sessionId,
          ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}),
          ...(req.query.termId ? { termId: Number(req.query.termId) } : {}),
        },
        orderBy: [{ publishedAt: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }],
        select: {
          classId: true,
          sectionId: true,
          termId: true,
          isPublished: true,
          releaseCa1: true,
          releaseCa2: true,
          releaseCombinedCa: true,
          releaseExam: true,
          releaseFull: true,
        },
      }),
      branchId
        ? prisma.systemSetting.findUnique({
            where: { branchId },
            select: { defaultTeacherSignatureUrl: true },
          })
        : Promise.resolve(null),
    ]);
    // Evaluate publication from the latest row per (classId, termId) so stale rows cannot shadow an unpublish
    const latestPubByClassTerm = new Map<string, (typeof classPubs)[number]>();
    for (const p of classPubs) {
      const key = `${p.classId}:${p.termId ?? 1}`;
      if (!latestPubByClassTerm.has(key)) {
        latestPubByClassTerm.set(key, p);
      }
    }
    const publishedClassIds = new Set<number>();
    for (const p of latestPubByClassTerm.values()) {
      const activelyPublished = Boolean(
        p.isPublished && (p.releaseCa1 || p.releaseCa2 || p.releaseCombinedCa || p.releaseExam || p.releaseFull)
      );
      if (activelyPublished) {
        publishedClassIds.add(p.classId);
      }
    }
    const sigConfig = parseTeacherSignatureConfig(branchSettings?.defaultTeacherSignatureUrl);

    const formatted = classes.map((c) => {
      const secMap: Record<number, any> = {};
      c.sections.forEach((s) => {
        if (s.section) {
          secMap[s.section.id] = {
            id: s.section.id,
            name: s.section.name,
            studentCount: 0,
          };
        }
      });

      c.enrolls.forEach((e) => {
        if (secMap[e.sectionId]) {
          secMap[e.sectionId].studentCount += 1;
        }
      });

      const posPolicy = resolveClassPositionPolicy(sigConfig, c.id);

      return {
        id: c.id,
        name: c.name,
        isEcd: c.isEcd || false,
        usesScores: c.usesScores ?? true,
        isCommentBased: !(c.usesScores ?? true),
        isPublished: publishedClassIds.has(c.id),
        showPosition: posPolicy.showPosition,
        rankingType: posPolicy.rankingType,
        rankingLimit: posPolicy.rankingLimit,
        totalEnrolled: c.enrolls.length,
        sections: Object.values(secMap),
      };
    });

    return res.json({
      success: true,
      sessionId,
      sessions: sessions.map((s) => ({ id: s.id, name: s.schoolYear })),
      defaultShowPosition: sigConfig.defaultShowPosition !== false,
      classes: formatted,
    });
  } catch (error) {
    console.error('[ADMIN REPORT CARDS] Get classes error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch classes.' });
  }
}

async function resolveNextTermFees(prismaClient: any, branchId?: number | null, classId?: number | null): Promise<string> {
  if (!branchId) return '';
  try {
    const feeAssignments = await prismaClient.feeAssignment.findMany({
      where: {
        branchId,
        active: true,
        ...(classId ? { OR: [{ classId }, { classId: null }] } : {}),
      },
      include: {
        feeType: { select: { amount: true, active: true } },
      },
    });

    let sum = 0;
    feeAssignments.forEach((fa: any) => {
      if (fa.feeType && fa.feeType.active) {
        sum += Number(fa.feeType.amount || 0);
      }
    });

    if (sum > 0) {
      return `₦${sum.toLocaleString()}`;
    }
  } catch {
    // fallback
  }
  return '';
}

/**
 * GET /api/admin/report-cards/students
 */
export async function getReportCardStudents(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, sessionId: reqSessionId, stage, termId } = (req.query || {}) as any;

  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  try {
    const parsedClassId = Number(classId);
    const parsedSectionId = Number(sectionId);
    const requestedStage = String(stage || 'FULL').toUpperCase();
    const parsedTermId = termId ? Number(termId) : 1;

    let sessionId = await resolveReportCardSession(branchId, reqSessionId);

    const [cls, sec, schoolBranding, dbMatrix, gradingScale] = await Promise.all([
      prisma.class.findUnique({
        where: { id: parsedClassId },
        select: { name: true, isEcd: true, usesScores: true },
      }),
      prisma.section.findUnique({
        where: { id: parsedSectionId },
        select: { name: true },
      }),
      resolveSchoolReportBranding(prisma, branchId!, {
        classId: parsedClassId,
        sectionId: parsedSectionId,
        sessionId,
      }),
      resolveClassEvaluationMatrix(prisma, branchId, parsedClassId),
      resolveGradingScale(prisma, branchId, parsedClassId),
    ]);

    const reportCardStudentSelect = {
      id: true,
      firstName: true,
      lastName: true,
      registerNo: true,
      gender: true,
      photo: true,
      birthday: true,
      mobileno: true,
      parent: {
        select: {
          id: true,
          name: true,
          mobileno: true,
          email: true,
        },
      },
    };

    let enrolls = await prisma.enroll.findMany({
      where: {
        classId: parsedClassId,
        sectionId: parsedSectionId,
        sessionId,
        branchId,
        isAlumni: 0,
        student: { active: true },
      },
      include: {
        student: {
          select: reportCardStudentSelect,
        },
      },
      orderBy: [{ student: { lastName: 'asc' } }, { id: 'desc' }],
    });

    // Fallback: If 0 students in the given session, look for the latest session with enrollments for this class & section
    if (enrolls.length === 0) {
      const fallbackEnroll = await prisma.enroll.findFirst({
        where: {
          classId: parsedClassId,
          sectionId: parsedSectionId,
          branchId,
          isAlumni: 0,
          student: { active: true },
        },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });

      if (fallbackEnroll?.sessionId) {
        sessionId = fallbackEnroll.sessionId;
        enrolls = await prisma.enroll.findMany({
          where: {
            classId: parsedClassId,
            sectionId: parsedSectionId,
            sessionId,
            branchId,
            isAlumni: 0,
            student: { active: true },
          },
          include: {
            student: {
              select: reportCardStudentSelect,
            },
          },
          orderBy: [{ student: { lastName: 'asc' } }, { id: 'desc' }],
        });
      }
    }

    // Fallback 2: If still 0, check if students are enrolled in this class regardless of section
    if (enrolls.length === 0) {
      const fallbackClassEnroll = await prisma.enroll.findFirst({
        where: {
          classId: parsedClassId,
          branchId,
          isAlumni: 0,
          student: { active: true },
        },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });

      if (fallbackClassEnroll?.sessionId) {
        sessionId = fallbackClassEnroll.sessionId;
        enrolls = await prisma.enroll.findMany({
          where: {
            classId: parsedClassId,
            sessionId,
            branchId,
            isAlumni: 0,
            student: { active: true },
          },
          include: {
            student: {
              select: reportCardStudentSelect,
            },
          },
          orderBy: [{ student: { lastName: 'asc' } }, { id: 'desc' }],
        });
      }
    }

    // Exclude students who have since been promoted or enrolled in a higher/different class in this branch
    const candidateStudentIds = Array.from(new Set(enrolls.map((e) => e.studentId)));
    if (candidateStudentIds.length > 0) {
      const latestEnrolls = await prisma.enroll.findMany({
        where: {
          studentId: { in: candidateStudentIds },
          branchId,
          isAlumni: 0,
        },
        orderBy: [{ sessionId: 'desc' }, { id: 'desc' }],
      });

      const latestClassByStudent = new Map<number, number>();
      for (const le of latestEnrolls) {
        if (!latestClassByStudent.has(le.studentId)) {
          latestClassByStudent.set(le.studentId, le.classId);
        }
      }

      enrolls = enrolls.filter((e) => {
        const currentActiveClsId = latestClassByStudent.get(e.studentId);
        return currentActiveClsId === parsedClassId;
      });
    }

    const reportStudentMap = new Map<number, any>();
    for (const e of enrolls) {
      if (e.student && !reportStudentMap.has(e.studentId)) {
        reportStudentMap.set(e.studentId, e);
      }
    }
    const dedupedEnrolls = Array.from(reportStudentMap.values());
    const studentIds = dedupedEnrolls.map((e) => e.studentId);

    const assignedSubjects = await resolveAssignedClassSubjects(prisma, {
      classId: parsedClassId,
      sectionId: parsedSectionId,
      sessionId,
      branchId,
    });
    const assignedSubjectIds = assignedSubjects.map((s) => s.subjectId);

    const marks = await prisma.mark.findMany({
      where: {
        studentId: { in: studentIds },
        classId: parsedClassId,
        sessionId,
        branchId,
        ...(parsedTermId ? { exam: { termId: parsedTermId } } : {}),
        ...(assignedSubjectIds.length > 0 ? { subjectId: { in: assignedSubjectIds } } : {}),
      },
      include: {
        subject: { select: { id: true, name: true, subjectCode: true } },
        exam: { select: { id: true, name: true } },
      },
    });

    const commentaries = await prisma.studentCommentary.findMany({
      where: {
        studentId: { in: studentIds },
        sessionId,
        branchId,
      },
    });
    const commMap: Record<number, any> = {};
    commentaries.forEach((c) => {
      commMap[c.studentId] = c;
    });

    const montessoriList = await prisma.montessoriAssessment.findMany({
      where: {
        studentId: { in: studentIds },
        sessionId,
        branchId,
      },
    });
    const montMap: Record<number, any> = {};
    montessoriList.forEach((m) => {
      montMap[m.studentId] = m;
    });

    const isCommentClass = cls?.usesScores === false;
    const studentCommentsMap: Record<number, any[]> = {};
    if (isCommentClass && studentIds.length > 0) {
      const subjectCommentsList = await prisma.subjectCommentAssessment.findMany({
        where: {
          studentId: { in: studentIds },
          classId: parsedClassId,
          sessionId,
          termId: parsedTermId,
          branchId,
        },
        include: {
          subject: { select: { id: true, name: true, subjectCode: true } },
        },
        orderBy: { subject: { name: 'asc' } },
      });

      studentIds.forEach((id) => {
        studentCommentsMap[id] = [];
      });
      subjectCommentsList.forEach((sc) => {
        if (!studentCommentsMap[sc.studentId]) studentCommentsMap[sc.studentId] = [];
        studentCommentsMap[sc.studentId].push({
          id: sc.id,
          subjectId: sc.subjectId,
          subjectName: sc.subject?.name || 'Subject',
          subjectCode: sc.subject?.subjectCode || 'N/A',
          comment: sc.comment,
          rating: sc.rating,
          ratingLabel: getRatingLabel(sc.rating),
        });
      });
    }

    const { logs: attendanceRecords } = await listSubmittedAttendance(prisma, {
      studentIds,
      classId: parsedClassId,
      sectionId: parsedSectionId,
      sessionId,
      branchId,
    });
    const attendanceByStudent = summarizeSubmittedAttendanceByStudent(attendanceRecords);
    const attMap: Record<number, { total: number; present: number; absent: number; late: number }> = {};
    studentIds.forEach((id) => {
      const summary = attendanceByStudent.get(id) || summarizeSubmittedLogs([]);
      attMap[id] = {
        total: summary.totalDays,
        present: summary.inAttendance,
        absent: summary.absentCount,
        late: summary.lateCount,
      };
    });

    const studentMarksMap: Record<number, any[]> = {};
    const studentAggregates: Record<number, any> = {};
    studentIds.forEach((id) => {
      studentMarksMap[id] = [];
      studentAggregates[id] = { sum: 0, count: 0, totalMarks: 0 };
    });

    const consolidatedMarks = consolidateMarksByStudentAndSubject(marks, dbMatrix);
    const {
      activeStage,
      activeColumns,
      activeMaxMarks,
      isCaOnlyStage,
    } = resolveEffectiveMatrixStageForMarks(dbMatrix, requestedStage, consolidatedMarks);
    const isCombinedCaScope = isCaOnlyStage;

    // Compute class averages per subject for the active stage
    const classSubjectTotals: Record<string, { sum: number; count: number }> = {};
    consolidatedMarks.forEach((m) => {
      const mapped = mapStudentMarkToMatrix(m, dbMatrix, activeStage);
      if (mapped.hasValidScore) {
        const subKey = String(m.subject?.id || m.subjectId);
        if (!classSubjectTotals[subKey]) classSubjectTotals[subKey] = { sum: 0, count: 0 };
        classSubjectTotals[subKey].sum += mapped.stageTotal;
        classSubjectTotals[subKey].count += 1;
      }
    });

    const marksByStudent = new Map<number, any[]>();
    consolidatedMarks.forEach((m) => {
      const list = marksByStudent.get(m.studentId) || [];
      list.push(m);
      marksByStudent.set(m.studentId, list);
    });

    studentIds.forEach((stId) => {
      const built = buildReportCardRowsForStudent({
        assignedSubjects,
        studentMarks: marksByStudent.get(stId) || [],
        dbMatrix,
        activeStage,
        activeMaxMarks,
        isCombinedCaScope,
        classSubjectTotals,
        gradingRanges: gradingScale.ranges,
      });
      studentMarksMap[stId] = built.rows;
      studentAggregates[stId] = {
        sum: built.sum,
        count: built.count,
        totalMarks: built.totalMarks,
        maxMarksSum: built.maxMarksSum,
      };
    });

    const scores = studentIds.map((id) => ({
      id,
      avg:
        studentAggregates[id].maxMarksSum > 0
          ? (studentAggregates[id].sum / studentAggregates[id].maxMarksSum) * 100
          : studentAggregates[id].count > 0
            ? studentAggregates[id].sum / studentAggregates[id].count
            : 0,
    }));
    scores.sort((a, b) => b.avg - a.avg);

    const rankMap: Record<number, number> = {};
    scores.forEach((item, idx) => {
      rankMap[item.id] = idx + 1;
    });

    const studentList = dedupedEnrolls.map((e) => {
      const st = e.student;
      const agg = studentAggregates[st.id] || { sum: 0, count: 0, totalMarks: 0, maxMarksSum: 0 };
      const rawAvg = agg.count > 0 ? Number((agg.sum / agg.count).toFixed(1)) : 0;
      const normalizedAvg =
        agg.count > 0 && agg.maxMarksSum > 0
          ? Number(((agg.sum / agg.maxMarksSum) * 100).toFixed(1))
          : agg.count > 0 && activeMaxMarks > 0
            ? Number((((agg.sum / agg.count) / activeMaxMarks) * 100).toFixed(1))
            : rawAvg;
      const rk = rankMap[st.id] || null;
      const comm = commMap[st.id];
      const mont = montMap[st.id];
      const att = attMap[st.id] || { total: 0, present: 0, absent: 0, late: 0 };
      const subComments = studentCommentsMap[st.id] || [];

      const overallGradeRes = calculateGradeFromRanges(normalizedAvg, gradingScale.ranges);
      const grade = overallGradeRes.grade;

      const getOrdinal = (n: number) => {
        const s = ['th', 'st', 'nd', 'rd'];
        const v = n % 100;
        return n + (s[(v - 20) % 10] || s[v] || s[0]);
      };

      const defaults = buildDefaultRemarksForAverage(normalizedAvg, st.firstName || 'Student');
      const classShowPos = schoolBranding.showPosition !== false && schoolBranding.rankingType !== 'hidden';
      const hideRankForStudent =
        isCommentClass ||
        isCombinedCaScope ||
        !classShowPos ||
        (schoolBranding.rankingType === 'topn' && rk !== null && rk > (schoolBranding.rankingLimit || 3));

      return {
        id: st.id,
        studentName: `${st.lastName}, ${st.firstName}`,
        firstName: st.firstName,
        lastName: st.lastName,
        photo: st.photo || null,
        birthday: st.birthday || null,
        admissionNo: st.registerNo || 'N/A',
        registerNo: st.registerNo,
        parentName: (st as any).parent?.name || null,
        parentPhone: (st as any).parent?.mobileno || (st as any).mobileno || null,
        className: cls?.name || 'Classroom',
        sectionName: sec?.name || 'Main',
        gender: st.gender || 'N/A',
        usesScores: !isCommentClass,
        isCommentBased: isCommentClass,
        showPosition: classShowPos,
        totalMarks: isCommentClass ? null : agg.totalMarks,
        average: isCommentClass ? null : normalizedAvg,
        rawAverage: isCommentClass ? null : rawAvg,
        maxMarksPerSubject: activeMaxMarks,
        grade: isCommentClass ? null : grade,
        // COMBINED_CA or Admin-disabled Class Position: rank and position are strictly hidden
        position: hideRankForStudent ? null : (rk ? `${getOrdinal(rk)} out of ${studentIds.length}` : 'N/A'),
        rank: hideRankForStudent ? null : rk,
        totalClassStudents: studentIds.length,
        attendanceDays: att.total > 0 ? `${att.present} / ${att.total} Days` : '0 Days Logged',
        presentCount: att.present,
        absentCount: att.absent,
        totalAttendanceDays: att.total,
        teacherComment: comm?.remark || mont?.narrativeComment || defaults.teacherComment,
        principalComment:
          comm?.reviewNotes ||
          (isCommentClass
            ? 'Demonstrating positive qualitative developmental progression.'
            : defaults.principalComment),
        commentStatus: comm?.status || 'APPROVED',
        isAiGenerated: comm?.isAiGenerated || false,
        psychomotor: {
          writingMastery: mont?.writingMastery || 'AC',
          drawingCapability: mont?.drawingCapability || 'AC',
          physicalCoordination: mont?.physicalCoordination || 'AC',
          motorSkillProgression: mont?.motorSkillProgression || 'AC',
        },
        affective: {
          generalPunctuality: mont?.generalPunctuality || 'AC',
          peerRespect: mont?.peerRespect || 'AC',
          aestheticNeatness: mont?.aestheticNeatness || 'AC',
          activeGroupParticipation: mont?.activeGroupParticipation || 'AC',
        },
        isEcd: cls?.isEcd || false,
        subjectsCount: isCommentClass ? subComments.length : (studentMarksMap[st.id]?.length || 0),
        reportCard: isCommentClass ? [] : (studentMarksMap[st.id] || []),
        subjectComments: subComments,
      };
    });

    const classPub = await prisma.classReportCardPublication.findFirst({
      where: {
        classId: parsedClassId,
        sessionId,
        termId: parsedTermId,
        ...(parsedSectionId ? { OR: [{ sectionId: parsedSectionId }, { sectionId: null }] } : {}),
        ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}),
      },
      orderBy: [{ publishedAt: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }],
    });
    const isPublished = classPub
      ? Boolean(
          classPub.isPublished &&
            (classPub.releaseCa1 ||
              classPub.releaseCa2 ||
              classPub.releaseCombinedCa ||
              classPub.releaseExam ||
              classPub.releaseFull)
        )
      : Boolean(schoolBranding.autoPublishReportCards);

    return res.json({
      success: true,
      sessionId,
      stage: activeStage,
      isCombinedCaScope,
      maxTotal: activeMaxMarks,
      caMaxMarks: dbMatrix.caMaxMarks,
      fullMaxMarks: dbMatrix.fullMaxMarks,
      examMaxMarks: dbMatrix.examMaxMarks,
      evaluationMatrix: {
        id: dbMatrix.id,
        name: dbMatrix.name,
        code: dbMatrix.code,
        generalHeading: dbMatrix.generalHeading,
        totalMarks: dbMatrix.totalMarks,
        components: dbMatrix.columns,
      },
      assessmentComponents: activeColumns,
      allMatrixColumns: dbMatrix.columns,
      gradingScale,
      termId: parsedTermId,
      className: cls?.name || 'Classroom',
      sectionName: sec?.name || 'Main',
      classId: parsedClassId,
      sectionId: parsedSectionId,
      isEcd: cls?.isEcd || false,
      usesScores: cls?.usesScores ?? true,
      isCommentBased: isCommentClass,
      isPublished,
      schoolBranding,
      resumptionDate: schoolBranding.resumptionDate,
      nextTermFees: schoolBranding.nextTermFees,
      publication: classPub
        ? {
            isPublished: Boolean(
              classPub.isPublished &&
                (classPub.releaseCa1 ||
                  classPub.releaseCa2 ||
                  classPub.releaseCombinedCa ||
                  classPub.releaseExam ||
                  classPub.releaseFull)
            ),
            releaseCa1: Boolean(classPub.isPublished && classPub.releaseCa1),
            releaseCa2: Boolean(classPub.isPublished && classPub.releaseCa2),
            releaseCombinedCa: Boolean(classPub.isPublished && classPub.releaseCombinedCa),
            releaseExam: Boolean(classPub.isPublished && classPub.releaseExam),
            releaseFull: Boolean(classPub.isPublished && classPub.releaseFull),
            termId: classPub.termId,
          }
        : {
            isPublished: Boolean(schoolBranding.autoPublishReportCards),
            releaseCa1: Boolean(schoolBranding.autoPublishReportCards),
            releaseCa2: Boolean(schoolBranding.autoPublishReportCards),
            releaseCombinedCa: Boolean(schoolBranding.autoPublishReportCards),
            releaseExam: Boolean(schoolBranding.autoPublishReportCards),
            releaseFull: Boolean(schoolBranding.autoPublishReportCards),
            termId: parsedTermId,
          },
      totalStudents: studentList.length,
      students: studentList,
    });
  } catch (error) {
    console.error('[ADMIN REPORT CARDS] Get students error:', error);
    return res.status(500).json({ success: false, message: 'Failed to compile student report cards.' });
  }
}

/**
 * Shared single-student PDF compilation helper used by Download PDF,
 * Admin WhatsApp dispatch, and signed shared PDF links.
 */
async function compileAdminStudentReportCardPdf(params: {
  branchId: number;
  studentId: number;
  classId: number;
  sectionId: number;
  sessionId?: number | null;
  termId?: number;
  stage?: string;
  rankingType?: string;
  rankingLimit?: number;
  colorMode?: 'color' | 'grayscale';
}) {
  const {
    branchId,
    studentId: parsedStudentId,
    classId: parsedClassId,
    sectionId: parsedSectionId,
    sessionId: reqSessionId,
    termId: reqTermId,
    stage: reqStage,
    rankingType = 'full',
    rankingLimit = 3,
    colorMode,
  } = params;

  const studentEnroll = await prisma.enroll.findFirst({
    where: {
      studentId: parsedStudentId,
      classId: parsedClassId,
      branchId,
    },
    orderBy: { sessionId: 'desc' },
    select: { sessionId: true },
  });

  const sessionId = reqSessionId
    ? Number(reqSessionId)
    : (studentEnroll?.sessionId || (await resolveReportCardSession(branchId)));

  const student = await prisma.student.findFirst({
    where: { id: parsedStudentId, branchId },
    include: {
      branch: { select: { name: true, code: true } },
      parent: { select: { id: true, name: true, mobileno: true, email: true } },
    },
  });

  if (!student) {
    return null;
  }

  const parsedTermId = reqTermId ? Number(reqTermId) : 1;
  const termLabel = termLabelForId(parsedTermId);

  const [cls, sec, sess, baseBranding, attendanceRes] = await Promise.all([
    prisma.class.findUnique({ where: { id: parsedClassId }, select: { name: true, isEcd: true, usesScores: true } }),
    prisma.section.findUnique({ where: { id: parsedSectionId }, select: { name: true } }),
    prisma.schoolYear.findUnique({ where: { id: sessionId }, select: { schoolYear: true } }),
    resolveSchoolReportBranding(prisma, branchId, {
      classId: parsedClassId,
      sectionId: parsedSectionId,
      sessionId,
    }),
    listSubmittedAttendance(prisma, {
      studentIds: [parsedStudentId],
      classId: parsedClassId,
      sectionId: parsedSectionId,
      sessionId,
      branchId,
    }),
  ]);

  const schoolBranding = {
    ...baseBranding,
    ...(reqTermId ? { currentTerm: termLabel } : {}),
  };

  const className = cls?.name || 'Classroom';
  const sectionName = sec?.name || 'Main';
  const sessionName = sess?.schoolYear || schoolBranding.academicSession || 'Active Session';
  const formTeacherName = schoolBranding.classTeacherName || 'Form Teacher';
  const safeLastName = (student.lastName || 'Student').replace(/\s+/g, '_');
  const safeFirstName = (student.firstName || 'Record').replace(/\s+/g, '_');

  const attByStudent = summarizeSubmittedAttendanceByStudent(attendanceRes.logs);
  const attSummary = attByStudent.get(parsedStudentId) || summarizeSubmittedLogs([]);
  const studentAttendance = {
    present: attSummary.inAttendance,
    absent: attSummary.absentCount,
    late: attSummary.lateCount,
    totalDays: attSummary.totalDays,
  };

  if (cls?.usesScores === false) {
    const [subjectComments, commentary, mont] = await Promise.all([
      prisma.subjectCommentAssessment.findMany({
        where: {
          studentId: parsedStudentId,
          classId: parsedClassId,
          sessionId,
          branchId,
        },
        include: { subject: { select: { name: true, subjectCode: true } } },
        orderBy: { subject: { name: 'asc' } },
      }),
      prisma.studentCommentary.findFirst({
        where: { studentId: parsedStudentId, sessionId, branchId },
      }),
      prisma.montessoriAssessment.findFirst({
        where: { studentId: parsedStudentId, sessionId, branchId },
      }),
    ]);

    const pdfBuffer = (await generateCommentBasedReportCardPdf({
      schoolName: schoolBranding.schoolName,
      branchCode: schoolBranding.branchCode,
      schoolBranding,
      colorMode,
      studentName: `${student.lastName}, ${student.firstName}`,
      photo: student.photo,
      gender: student.gender,
      birthday: student.birthday,
      attendance: studentAttendance,
      registerNo: student.registerNo,
      className,
      sectionName,
      sessionName,
      examName: schoolBranding.currentTerm || 'Developmental Evaluation',
      subjectComments: subjectComments.map((sc) => ({
        subjectName: sc.subject?.name || 'Subject',
        comment: sc.comment,
        rating: sc.rating,
        ratingLabel: getRatingLabel(sc.rating),
      })),
      teacherComment: commentary?.remark || mont?.narrativeComment || 'Pupil displays steady qualitative developmental progression.',
      principalComment: commentary?.reviewNotes || 'Demonstrating positive qualitative developmental milestones.',
      nextTermFees: schoolBranding.nextTermFees,
      resumptionDate: schoolBranding.resumptionDate,
      formTeacherName,
      principalName: schoolBranding.principalName,
    })) as Buffer;

    return {
      pdfBuffer,
      filename: `Report_Card_${safeLastName}_${safeFirstName}.pdf`,
      student,
      className,
      sectionName,
      sessionName,
      sessionId,
      termId: parsedTermId,
      termLabel: schoolBranding.currentTerm || termLabel,
      activeStage: 'QUALITATIVE',
      overallAverage: null as number | null,
      schoolBranding,
    };
  }

  if (cls?.isEcd) {
    const [assessment, comm] = await Promise.all([
      prisma.montessoriAssessment.findFirst({
        where: {
          studentId: parsedStudentId,
          classId: parsedClassId,
          sectionId: parsedSectionId,
          sessionId,
          branchId,
        },
        include: { exam: { select: { name: true, resumptionDate: true } } },
      }),
      prisma.studentCommentary.findFirst({
        where: { studentId: parsedStudentId, sessionId, branchId },
      }),
    ]);

    const pdfBuffer = (await generateMontessoriReportCardPdf({
      schoolName: schoolBranding.schoolName,
      branchCode: schoolBranding.branchCode,
      schoolBranding,
      colorMode,
      studentName: `${student.lastName}, ${student.firstName}`,
      photo: student.photo,
      gender: student.gender,
      birthday: student.birthday,
      attendance: studentAttendance,
      registerNo: student.registerNo,
      className,
      sectionName,
      sessionName,
      examName: assessment?.exam?.name || schoolBranding.currentTerm || 'Term Evaluation',
      assessment: assessment || {},
      teacherComment: comm?.remark || assessment?.narrativeComment || '',
      principalComment: comm?.reviewNotes || '',
      resumptionDate: schoolBranding.resumptionDate !== 'To Be Announced' ? schoolBranding.resumptionDate : (assessment?.exam?.resumptionDate || null),
      nextTermFees: schoolBranding.nextTermFees,
      formTeacherName,
      principalName: schoolBranding.principalName,
    })) as Buffer;

    return {
      pdfBuffer,
      filename: `Report_Card_${safeLastName}_${safeFirstName}_ECD.pdf`,
      student,
      className,
      sectionName,
      sessionName,
      sessionId,
      termId: parsedTermId,
      termLabel: schoolBranding.currentTerm || termLabel,
      activeStage: 'ECD',
      overallAverage: null as number | null,
      schoolBranding,
    };
  }

  const [dbMatrix, gradingScale] = await Promise.all([
    resolveClassEvaluationMatrix(prisma, branchId, parsedClassId),
    resolveGradingScale(prisma, branchId, parsedClassId),
  ]);
  const requestedStage = String(reqStage || 'FULL').toUpperCase();

  const assignedSubjects = await resolveAssignedClassSubjects(prisma, {
    classId: parsedClassId,
    sectionId: parsedSectionId,
    sessionId,
    branchId,
  });
  const assignedSubjectIds = assignedSubjects.map((s) => s.subjectId);

  const [rawMarks, rawClassMarks, enrolls, comm, montAssessment] = await Promise.all([
    prisma.mark.findMany({
      where: {
        studentId: parsedStudentId,
        classId: parsedClassId,
        sessionId,
        branchId,
        ...(assignedSubjectIds.length > 0 ? { subjectId: { in: assignedSubjectIds } } : {}),
      },
      include: {
        subject: { select: { id: true, name: true, subjectCode: true } },
        exam: { select: { name: true, resumptionDate: true } },
      },
    }),
    prisma.mark.findMany({
      where: {
        classId: parsedClassId,
        sectionId: parsedSectionId,
        sessionId,
        branchId,
        ...(assignedSubjectIds.length > 0 ? { subjectId: { in: assignedSubjectIds } } : {}),
      },
      select: { id: true, examId: true, subjectId: true, mark: true, cbtMark: true, absent: true, studentId: true },
    }),
    prisma.enroll.findMany({
      where: { classId: parsedClassId, sectionId: parsedSectionId, sessionId, branchId, isAlumni: 0, student: { active: true } },
      select: { studentId: true },
    }),
    prisma.studentCommentary.findFirst({
      where: { studentId: parsedStudentId, sessionId, branchId },
    }),
    prisma.montessoriAssessment.findFirst({
      where: { studentId: parsedStudentId, sessionId, branchId },
      orderBy: { id: 'desc' },
    }),
  ]);

  const marks = consolidateMarksByStudentAndSubject(rawMarks, dbMatrix);
  const allClassMarks = consolidateMarksByStudentAndSubject(rawClassMarks, dbMatrix);

  const {
    activeStage,
    activeColumns,
    activeMaxMarks,
    isCaOnlyStage,
  } = resolveEffectiveMatrixStageForMarks(
    dbMatrix,
    requestedStage,
    allClassMarks.length > 0 ? allClassMarks : marks
  );
  const isMidTerm = isCaOnlyStage && activeStage !== 'COMBINED_CA' && activeStage !== 'CA_ONLY';

  const avgMap: Record<string, { sum: number; count: number }> = {};
  allClassMarks.forEach((m) => {
    const k = String(m.subjectId);
    if (!avgMap[k]) avgMap[k] = { sum: 0, count: 0 };
    const mapped = mapStudentMarkToMatrix(m, dbMatrix, activeStage);
    if (mapped.hasValidScore) {
      avgMap[k].sum += mapped.stageTotal;
      avgMap[k].count += 1;
    }
  });

  const builtSingle = buildReportCardRowsForStudent({
    assignedSubjects,
    studentMarks: marks,
    dbMatrix,
    activeStage,
    activeMaxMarks,
    isCombinedCaScope: isCaOnlyStage,
    classSubjectTotals: avgMap,
  });
  const totalSum = builtSingle.sum;
  const marksCount = builtSingle.count;
  const reportCard = builtSingle.rows;

  const rawAverage = marksCount > 0 ? Number((totalSum / marksCount).toFixed(1)) : 0;
  const overallAverage =
    marksCount > 0 && builtSingle.maxMarksSum > 0
      ? Number(((totalSum / builtSingle.maxMarksSum) * 100).toFixed(1))
      : marksCount > 0 && activeMaxMarks > 0
        ? Number((((totalSum / marksCount) / activeMaxMarks) * 100).toFixed(1))
        : rawAverage;

  const studentIds = enrolls.map((e) => e.studentId);
  const aggMap: Record<number, any> = {};
  studentIds.forEach((id) => {
    aggMap[id] = { sum: 0, count: 0 };
  });
  allClassMarks.forEach((m) => {
    if (aggMap[m.studentId]) {
      const mapped = mapStudentMarkToMatrix(m, dbMatrix, activeStage);
      if (mapped.hasValidScore) {
        aggMap[m.studentId].sum += mapped.stageTotal;
        aggMap[m.studentId].count += 1;
      }
    }
  });
  const scoreRankList = studentIds
    .map((id) => ({
      id,
      avg: aggMap[id]?.count > 0 ? aggMap[id].sum / aggMap[id].count : 0,
    }))
    .sort((a, b) => b.avg - a.avg);

  const rankIdx = scoreRankList.findIndex((s) => s.id === parsedStudentId);
  const effectiveRankingType =
    schoolBranding.showPosition === false
      ? 'hidden'
      : rankingType || schoolBranding.rankingType || 'full';
  const effectiveRankingLimit = Number(rankingLimit || schoolBranding.rankingLimit || 3);
  const showPositionOnCard = effectiveRankingType !== 'hidden' && schoolBranding.showPosition !== false;
  const rank = isCaOnlyStage || !showPositionOnCard ? null : (rankIdx !== -1 ? rankIdx + 1 : null);

  const defaults = buildDefaultRemarksForAverage(overallAverage, student.firstName || 'Student');

  const pdfBuffer = (await generateReportCardPdf({
    schoolName: schoolBranding.schoolName,
    branchCode: schoolBranding.branchCode,
    schoolBranding: { ...schoolBranding, showPosition: showPositionOnCard, rankingType: effectiveRankingType },
    colorMode,
    studentName: `${student.lastName}, ${student.firstName}`,
    photo: student.photo,
    gender: student.gender,
    birthday: student.birthday,
    attendance: studentAttendance,
    registerNo: student.registerNo,
    className,
    sectionName,
    sessionName,
    termName: schoolBranding.currentTerm,
    reportCard,
    overallAverage,
    commentary: comm?.remark || defaults.teacherComment,
    teacherComment: comm?.remark || defaults.teacherComment,
    principalComment: comm?.reviewNotes || defaults.principalComment,
    rank,
    totalClassStudents: studentIds.length,
    rankingType: effectiveRankingType,
    rankingLimit: effectiveRankingLimit,
    showPosition: showPositionOnCard,
    resumptionDate: schoolBranding.resumptionDate !== 'To Be Announced' ? schoolBranding.resumptionDate : (marks[0]?.exam?.resumptionDate || null),
    nextTermFees: schoolBranding.nextTermFees,
    formTeacherName,
    principalName: schoolBranding.principalName,
    gradingRanges: gradingScale.ranges,
    isMidTerm,
    stage: activeStage,
    assessmentComponents: activeColumns,
    maxTotal: activeMaxMarks,
    assessment: montAssessment || {},
    psychomotor: {
      writingMastery: montAssessment?.writingMastery || 'AC',
      drawingCapability: montAssessment?.drawingCapability || 'AC',
      physicalCoordination: montAssessment?.physicalCoordination || 'AC',
      motorSkillProgression: montAssessment?.motorSkillProgression || 'AC',
    },
    affective: {
      generalPunctuality: montAssessment?.generalPunctuality || 'AC',
      peerRespect: montAssessment?.peerRespect || 'AC',
      aestheticNeatness: montAssessment?.aestheticNeatness || 'AC',
      activeGroupParticipation: montAssessment?.activeGroupParticipation || 'AC',
    },
  })) as Buffer;

  return {
    pdfBuffer,
    filename: `Report_Card_${safeLastName}_${safeFirstName}_${activeStage}.pdf`,
    student,
    className,
    sectionName,
    sessionName,
    sessionId,
    termId: parsedTermId,
    termLabel: schoolBranding.currentTerm || termLabel,
    activeStage,
    overallAverage,
    schoolBranding,
  };
}

/**
 * GET /api/admin/report-cards/export-pdf
 */
export async function exportReportCardPdf(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, studentId, rankingType = 'full', rankingLimit = 3, sessionId: reqSessionId, stage, termId, colorMode: rawColorMode } = (req.query || {}) as any;
  const normalizedColorMode: 'color' | 'grayscale' | undefined =
    typeof rawColorMode === 'string' && ['grayscale', 'bw', 'b&w', 'monochrome', 'toner-saver'].includes(rawColorMode.trim().toLowerCase())
      ? 'grayscale'
      : typeof rawColorMode === 'string' && rawColorMode.trim().toLowerCase() === 'color'
        ? 'color'
        : undefined;

  if (!classId || !sectionId || !studentId || !branchId) {
    return res.status(400).json({ success: false, message: 'classId, sectionId, and studentId are required.' });
  }

  try {
    const compiled = await compileAdminStudentReportCardPdf({
      branchId,
      studentId: Number(studentId),
      classId: Number(classId),
      sectionId: Number(sectionId),
      sessionId: reqSessionId ? Number(reqSessionId) : null,
      termId: termId ? Number(termId) : undefined,
      stage: stage ? String(stage) : undefined,
      rankingType: String(rankingType),
      rankingLimit: Number(rankingLimit) || 3,
      colorMode: normalizedColorMode,
    });

    if (!compiled) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="report_card_${compiled.student.lastName}_${compiled.student.firstName}.pdf"`
    );
    return res.send(compiled.pdfBuffer);
  } catch (error) {
    console.error('[ADMIN REPORT CARDS] Single PDF export error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate report card PDF.' });
  }
}

/**
 * POST /api/admin/report-cards/send-whatsapp
 * Compiles the student's selected stage report card PDF and sends it to the linked parent's WhatsApp number.
 */
export async function sendStudentReportCardWhatsApp(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const {
    studentId,
    classId,
    sectionId,
    sessionId: reqSessionId,
    termId,
    stage,
    rankingType = 'full',
    rankingLimit = 3,
    phone: overridePhone,
    colorMode: rawColorMode,
  } = (req.body || {}) as any;
  const normalizedColorMode: 'color' | 'grayscale' | undefined =
    typeof rawColorMode === 'string' && ['grayscale', 'bw', 'b&w', 'monochrome', 'toner-saver'].includes(rawColorMode.trim().toLowerCase())
      ? 'grayscale'
      : typeof rawColorMode === 'string' && rawColorMode.trim().toLowerCase() === 'color'
        ? 'color'
        : undefined;

  if (!branchId || !studentId || !classId || !sectionId) {
    return res.status(400).json({
      success: false,
      message: 'studentId, classId, and sectionId are required.',
    });
  }

  try {
    const compiled = await compileAdminStudentReportCardPdf({
      branchId,
      studentId: Number(studentId),
      classId: Number(classId),
      sectionId: Number(sectionId),
      sessionId: reqSessionId ? Number(reqSessionId) : null,
      termId: termId ? Number(termId) : undefined,
      stage: stage ? String(stage) : undefined,
      rankingType: String(rankingType),
      rankingLimit: Number(rankingLimit) || 3,
      colorMode: normalizedColorMode,
    });

    if (!compiled) {
      return res.status(404).json({ success: false, message: 'Student not found in your school branch.' });
    }

    const rawPhone =
      (overridePhone && String(overridePhone).trim()) ||
      compiled.student.parent?.mobileno ||
      compiled.student.mobileno ||
      null;

    if (!formatWhatsAppNumber(rawPhone)) {
      return res.status(400).json({
        success: false,
        message: `No valid parent WhatsApp/phone number is linked to ${compiled.student.firstName} ${compiled.student.lastName}. Please update the parent's phone number first.`,
      });
    }

    const token = buildSharedReportCardToken({
      branchId,
      studentId: compiled.student.id,
      classId: Number(classId),
      sectionId: Number(sectionId),
      sessionId: compiled.sessionId,
      termId: compiled.termId,
      stage: compiled.activeStage,
      rankingType: String(rankingType),
      rankingLimit: Number(rankingLimit) || 3,
    });

    const backendBase =
      process.env.BACKEND_PUBLIC_URL?.replace(/\/+$/, '') ||
      `${req.protocol}://${req.get('host')}`;
    const sharedPdfUrl = `${backendBase}/api/public/report-cards/shared?token=${encodeURIComponent(token)}`;

    const stageLabel =
      compiled.activeStage === 'COMBINED_CA'
        ? 'Combined CA'
        : compiled.activeStage === 'FULL'
          ? 'Terminal'
          : compiled.activeStage;

    const delivery = await sendReportCardViaWhatsApp({
      recipientPhoneRaw: rawPhone,
      parentName: compiled.student.parent?.name || null,
      studentName: `${compiled.student.firstName} ${compiled.student.lastName}`.trim(),
      schoolName: compiled.schoolBranding.schoolName,
      className: `${compiled.className} (${compiled.sectionName})`,
      termLabel: compiled.termLabel,
      stageLabel,
      overallAverage: compiled.overallAverage,
      pdfBuffer: compiled.pdfBuffer,
      filename: compiled.filename,
      sharedPdfUrl,
    });

    await prisma.systemAuditLog
      .create({
        data: {
          actor: `admin:${req.userId || branchId}`,
          actorId: req.userId || null,
          action: 'REPORT_CARD_WHATSAPP_SENT',
          entity: `Student:${compiled.student.id}`,
          details: `Dispatched ${compiled.activeStage} report card PDF (branch ${branchId}) to ${delivery.recipientPhone} via ${delivery.provider}`,
          ipAddress: req.ip || null,
        },
      })
      .catch(() => {});

    return res.json({
      success: true,
      ...delivery,
      parentName: compiled.student.parent?.name || null,
      studentName: `${compiled.student.firstName} ${compiled.student.lastName}`.trim(),
    });
  } catch (error: any) {
    console.error('[ADMIN REPORT CARDS] WhatsApp send error:', error);
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to send report card via WhatsApp.',
    });
  }
}

/**
 * GET /api/public/report-cards/shared?token=...
 * Streams a signed student report card PDF referenced in WhatsApp delivery links.
 */
export async function downloadSharedReportCardPdf(req: Request, res: Response): Promise<Response | void> {
  const token = String((req.query as any)?.token || '').trim();
  if (!token) {
    return res.status(400).json({ success: false, message: 'Share token is required.' });
  }

  const payload = verifySharedReportCardToken(token);
  if (!payload) {
    return res.status(401).json({ success: false, message: 'Invalid or expired report card share link.' });
  }

  try {
    const compiled = await compileAdminStudentReportCardPdf({
      branchId: payload.branchId,
      studentId: payload.studentId,
      classId: payload.classId,
      sectionId: payload.sectionId,
      sessionId: payload.sessionId,
      termId: payload.termId,
      stage: payload.stage,
      rankingType: payload.rankingType || 'full',
      rankingLimit: Number(payload.rankingLimit || 3),
    });

    if (!compiled) {
      return res.status(404).json({ success: false, message: 'Report card not found.' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${compiled.filename}"`);
    return res.send(compiled.pdfBuffer);
  } catch (error) {
    console.error('[PUBLIC REPORT CARDS] Shared PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load shared report card PDF.' });
  }
}

/**
 * GET /api/admin/report-cards/export-batch-pdf
 */
export async function exportBatchReportCardsPdf(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, rankingType = 'full', rankingLimit = 3, sessionId: reqSessionId, stage, termId, colorMode: rawColorMode } = (req.query || {}) as any;
  const normalizedColorMode: 'color' | 'grayscale' | undefined =
    typeof rawColorMode === 'string' && ['grayscale', 'bw', 'b&w', 'monochrome', 'toner-saver'].includes(rawColorMode.trim().toLowerCase())
      ? 'grayscale'
      : typeof rawColorMode === 'string' && rawColorMode.trim().toLowerCase() === 'color'
        ? 'color'
        : undefined;

  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  try {
    const parsedClassId = Number(classId);
    const parsedSectionId = Number(sectionId);
    const requestedStage = String(stage || 'FULL').toUpperCase();

    let sessionId = reqSessionId ? Number(reqSessionId) : 0;
    if (!sessionId) {
      const classEnroll = await prisma.enroll.findFirst({
        where: { classId: parsedClassId, sectionId: parsedSectionId, branchId },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });
      sessionId = classEnroll?.sessionId || (await resolveReportCardSession(branchId));
    }

    const [cls, sec, sess, schoolBranding, dbMatrix] = await Promise.all([
      prisma.class.findUnique({ where: { id: parsedClassId }, select: { name: true, isEcd: true, usesScores: true } }),
      prisma.section.findUnique({ where: { id: parsedSectionId }, select: { name: true } }),
      prisma.schoolYear.findUnique({ where: { id: sessionId }, select: { schoolYear: true } }),
      resolveSchoolReportBranding(prisma, branchId!, {
        classId: parsedClassId,
        sectionId: parsedSectionId,
        sessionId,
      }),
      resolveClassEvaluationMatrix(prisma, branchId, parsedClassId),
    ]);

    const className = cls?.name || 'Classroom';
    const sectionName = sec?.name || 'Main';
    const sessionName = sess?.schoolYear || schoolBranding.academicSession || 'Active Session';
    const formTeacherName = schoolBranding.classTeacherName || 'Form Teacher';

    let enrolls = await prisma.enroll.findMany({
      where: { classId: parsedClassId, sectionId: parsedSectionId, sessionId, branchId, isAlumni: 0, student: { active: true } },
      include: {
        student: { select: { id: true, firstName: true, lastName: true, registerNo: true, photo: true, gender: true, birthday: true } },
      },
      orderBy: { student: { lastName: 'asc' } },
    });

    if (enrolls.length === 0) {
      const fallbackEnroll = await prisma.enroll.findFirst({
        where: { classId: parsedClassId, sectionId: parsedSectionId, branchId, isAlumni: 0, student: { active: true } },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });
      if (fallbackEnroll?.sessionId) {
        sessionId = fallbackEnroll.sessionId;
        enrolls = await prisma.enroll.findMany({
          where: { classId: parsedClassId, sectionId: parsedSectionId, sessionId, branchId, isAlumni: 0, student: { active: true } },
          include: {
            student: { select: { id: true, firstName: true, lastName: true, registerNo: true, photo: true, gender: true, birthday: true } },
          },
          orderBy: { student: { lastName: 'asc' } },
        });
      }
    }

    const studentIds = enrolls.map((e) => e.studentId);

    if (studentIds.length === 0) {
      return res.status(404).json({ success: false, message: 'No enrolled students found in this class/section.' });
    }

    const assignedSubjects = await resolveAssignedClassSubjects(prisma, {
      classId: parsedClassId,
      sectionId: parsedSectionId,
      sessionId,
      branchId,
    });
    const assignedSubjectIds = assignedSubjects.map((s) => s.subjectId);

    const rawAllMarks = await prisma.mark.findMany({
      where: {
        studentId: { in: studentIds },
        classId: parsedClassId,
        sessionId,
        branchId,
        ...(assignedSubjectIds.length > 0 ? { subjectId: { in: assignedSubjectIds } } : {}),
      },
      include: {
        subject: { select: { id: true, name: true, subjectCode: true } },
        exam: { select: { name: true, resumptionDate: true } },
      },
    });
    const allMarks = consolidateMarksByStudentAndSubject(rawAllMarks, dbMatrix);

    const {
      activeStage,
      activeColumns,
      activeMaxMarks,
      isCaOnlyStage,
    } = resolveEffectiveMatrixStageForMarks(dbMatrix, requestedStage, allMarks);
    const isMidTerm = isCaOnlyStage && activeStage !== 'COMBINED_CA' && activeStage !== 'CA_ONLY';

    const avgMap: Record<string, { sum: number; count: number }> = {};
    allMarks.forEach((m) => {
      const k = String(m.subjectId || m.subject?.id);
      if (!avgMap[k]) avgMap[k] = { sum: 0, count: 0 };
      const mapped = mapStudentMarkToMatrix(m, dbMatrix, activeStage);
      if (mapped.hasValidScore) {
        avgMap[k].sum += mapped.stageTotal;
        avgMap[k].count += 1;
      }
    });

    const studentAggregates: Record<number, any> = {};
    const studentMarksMap: Record<number, any[]> = {};
    const batchMarksByStudent = new Map<number, any[]>();
    allMarks.forEach((m) => {
      const list = batchMarksByStudent.get(m.studentId) || [];
      list.push(m);
      batchMarksByStudent.set(m.studentId, list);
    });

    studentIds.forEach((id) => {
      const built = buildReportCardRowsForStudent({
        assignedSubjects,
        studentMarks: batchMarksByStudent.get(id) || [],
        dbMatrix,
        activeStage,
        activeMaxMarks,
        isCombinedCaScope: isCaOnlyStage,
        classSubjectTotals: avgMap,
      });
      studentAggregates[id] = { sum: built.sum, count: built.count, maxMarksSum: built.maxMarksSum };
      studentMarksMap[id] = built.rows;
    });

    const rankList = studentIds
      .map((id) => ({
        id,
        avg:
          studentAggregates[id].maxMarksSum > 0
            ? (studentAggregates[id].sum / studentAggregates[id].maxMarksSum) * 100
            : studentAggregates[id].count > 0
              ? studentAggregates[id].sum / studentAggregates[id].count
              : 0,
      }))
      .sort((a, b) => b.avg - a.avg);

    const rankMap: Record<number, number> = {};
    rankList.forEach((item, idx) => {
      rankMap[item.id] = idx + 1;
    });

    const commentaries = await prisma.studentCommentary.findMany({
      where: { studentId: { in: studentIds }, sessionId, branchId },
    });
    const commMap: Record<number, any> = {};
    commentaries.forEach((c) => {
      commMap[c.studentId] = c;
    });

    const montessoriList = await prisma.montessoriAssessment.findMany({
      where: { studentId: { in: studentIds }, sessionId, branchId },
      include: { exam: { select: { name: true, resumptionDate: true } } },
    });
    const montMap: Record<number, any> = {};
    montessoriList.forEach((m) => {
      montMap[m.studentId] = m;
    });

    const [gradingScale, attendanceBatchRes] = await Promise.all([
      resolveGradingScale(prisma, branchId, parsedClassId),
      listSubmittedAttendance(prisma, {
        studentIds,
        classId: parsedClassId,
        sectionId: parsedSectionId,
        sessionId,
        branchId,
      }),
    ]);
    const attByStudent = summarizeSubmittedAttendanceByStudent(attendanceBatchRes.logs);

    const isCommentClass = cls?.usesScores === false;
    const subjectCommentsByStudent: Record<number, any[]> = {};
    if (isCommentClass && studentIds.length > 0) {
      const subjectCommentsList = await prisma.subjectCommentAssessment.findMany({
        where: {
          studentId: { in: studentIds },
          classId: parsedClassId,
          sessionId,
          branchId,
        },
        include: { subject: { select: { name: true, subjectCode: true } } },
        orderBy: { subject: { name: 'asc' } },
      });
      subjectCommentsList.forEach((sc) => {
        if (!subjectCommentsByStudent[sc.studentId]) subjectCommentsByStudent[sc.studentId] = [];
        subjectCommentsByStudent[sc.studentId].push({
          subjectName: sc.subject?.name || 'Subject',
          comment: sc.comment,
          rating: sc.rating,
          ratingLabel: getRatingLabel(sc.rating),
        });
      });
    }

    const effectiveBatchRankingType =
      schoolBranding.showPosition === false
        ? 'hidden'
        : (req.query as any)?.rankingType || schoolBranding.rankingType || 'full';
    const effectiveBatchRankingLimit = Number((req.query as any)?.rankingLimit || schoolBranding.rankingLimit || 3);
    const showPositionOnBatch = effectiveBatchRankingType !== 'hidden' && schoolBranding.showPosition !== false;

    const batchStudents = enrolls.map((e) => {
      const st = e.student;
      const agg = studentAggregates[st.id] || { sum: 0, count: 0, maxMarksSum: 0 };
      const rawAvg = agg.count > 0 ? Number((agg.sum / agg.count).toFixed(1)) : 0;
      const normalizedAvg =
        agg.count > 0 && agg.maxMarksSum > 0
          ? Number(((agg.sum / agg.maxMarksSum) * 100).toFixed(1))
          : agg.count > 0 && activeMaxMarks > 0
            ? Number((((agg.sum / agg.count) / activeMaxMarks) * 100).toFixed(1))
            : rawAvg;
      const rk = isCaOnlyStage || !showPositionOnBatch ? null : (rankMap[st.id] || null);
      const comm = commMap[st.id];
      const mont = montMap[st.id];
      const defaults = buildDefaultRemarksForAverage(normalizedAvg, st.firstName || 'Student');
      const attSummary = attByStudent.get(st.id) || summarizeSubmittedLogs([]);

      return {
        studentName: `${st.lastName}, ${st.firstName}`,
        photo: st.photo || null,
        gender: st.gender || '',
        birthday: st.birthday || null,
        attendance: {
          present: attSummary.inAttendance,
          absent: attSummary.absentCount,
          late: attSummary.lateCount,
          totalDays: attSummary.totalDays,
        },
        registerNo: st.registerNo || 'N/A',
        isEcd: cls?.isEcd || false,
        usesScores: !isCommentClass,
        isCommentBased: isCommentClass,
        showPosition: showPositionOnBatch,
        reportCard: isCommentClass ? [] : (studentMarksMap[st.id] || []),
        subjectComments: subjectCommentsByStudent[st.id] || [],
        overallAverage: isCommentClass ? 0 : normalizedAvg,
        commentary: comm?.remark || defaults.teacherComment,
        teacherComment: comm?.remark || defaults.teacherComment,
        principalComment: comm?.reviewNotes || defaults.principalComment,
        rank: isCommentClass ? null : rk,
        totalClassStudents: studentIds.length,
        rankingType: effectiveBatchRankingType,
        rankingLimit: effectiveBatchRankingLimit,
        resumptionDate: schoolBranding.resumptionDate !== 'To Be Announced' ? schoolBranding.resumptionDate : (allMarks[0]?.exam?.resumptionDate || null),
        nextTermFees: schoolBranding.nextTermFees,
        formTeacherName,
        principalName: schoolBranding.principalName,
        examName: mont?.exam?.name || schoolBranding.currentTerm || 'Term Evaluation',
        assessment: mont || {},
        psychomotor: {
          writingMastery: mont?.writingMastery || 'AC',
          drawingCapability: mont?.drawingCapability || 'AC',
          physicalCoordination: mont?.physicalCoordination || 'AC',
          motorSkillProgression: mont?.motorSkillProgression || 'AC',
        },
        affective: {
          generalPunctuality: mont?.generalPunctuality || 'AC',
          peerRespect: mont?.peerRespect || 'AC',
          aestheticNeatness: mont?.aestheticNeatness || 'AC',
          activeGroupParticipation: mont?.activeGroupParticipation || 'AC',
        },
        gradingRanges: gradingScale.ranges,
        isMidTerm,
        stage: activeStage,
        assessmentComponents: activeColumns,
        maxTotal: activeMaxMarks,
      };
    });

    const pdfBuffer = await generateBatchClassReportCardsPdf({
      schoolName: schoolBranding.schoolName,
      branchCode: schoolBranding.branchCode,
      schoolBranding: {
        ...schoolBranding,
        showPosition: showPositionOnBatch,
        rankingType: effectiveBatchRankingType,
      },
      colorMode: normalizedColorMode,
      className,
      sectionName,
      sessionName,
      students: batchStudents,
    });

    const safeClassName = className.replace(/\s+/g, '_');
    const safeSectionName = sectionName.replace(/\s+/g, '_');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="batch_report_cards_${safeClassName}_${safeSectionName}.pdf"`
    );
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[ADMIN REPORT CARDS] Batch PDF export error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate batch report cards PDF.' });
  }
}

/**
 * POST /api/admin/report-cards/commentary
 */
export async function saveReportCardCommentary(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const {
    studentId,
    classId,
    sectionId,
    remark,
    principalRemark,
    resumptionDate,
    nextTermFees,
    principalName,
    principalSignatureUrl,
    teacherSignatureUrl,
    status = 'PRINCIPAL_SIGNED_OFF',
    sessionId: reqSessionId,
  } = req.body || {};

  if (!studentId || !classId || !sectionId || !remark) {
    return res.status(400).json({ success: false, message: 'studentId, classId, sectionId, and remark are required.' });
  }

  try {
    let sessionId = reqSessionId ? Number(reqSessionId) : 0;
    if (!sessionId) {
      const studentEnroll = await prisma.enroll.findFirst({
        where: { studentId: Number(studentId), classId: Number(classId), branchId },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });
      sessionId = studentEnroll?.sessionId || (await resolveReportCardSession(branchId));
    }

    const commentary = await prisma.studentCommentary.upsert({
      where: {
        studentId_sessionId: {
          studentId: Number(studentId),
          sessionId,
        },
      },
      update: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        remark: remark.trim(),
        reviewNotes: principalRemark !== undefined ? String(principalRemark).trim() : undefined,
        status,
        reviewerId: req.userId,
        isEditedByHuman: true,
        branchId,
      },
      create: {
        studentId: Number(studentId),
        classId: Number(classId),
        sectionId: Number(sectionId),
        remark: remark.trim(),
        reviewNotes: principalRemark ? String(principalRemark).trim() : undefined,
        status,
        reviewerId: req.userId,
        sessionId,
        branchId,
      },
    });

    let resolvedPrincipalSigUrl: string | undefined;
    if (typeof principalSignatureUrl === 'string' && principalSignatureUrl.trim().length > 0) {
      const trimmed = principalSignatureUrl.trim();
      resolvedPrincipalSigUrl = trimmed.startsWith('data:image/')
        ? (await saveSignatureBase64(trimmed, `branch_${branchId}_principal_signature.png`)) || trimmed
        : trimmed;
    }

    let resolvedTeacherSigUrl: string | undefined;
    const isNewTeacherSigUpload =
      typeof teacherSignatureUrl === 'string' && teacherSignatureUrl.trim().startsWith('data:image/');
    if (typeof teacherSignatureUrl === 'string' && teacherSignatureUrl.trim().length > 0) {
      const trimmed = teacherSignatureUrl.trim();
      resolvedTeacherSigUrl = isNewTeacherSigUpload
        ? (await saveSignatureBase64(trimmed, `class_${classId}_teacher_signature.png`)) || trimmed
        : trimmed;
    }

    let serializedTeacherSigPayload: string | null | undefined;
    if (resolvedTeacherSigUrl) {
      const existingSetting = await prisma.systemSetting.findUnique({
        where: { branchId: branchId! },
        select: { defaultTeacherSignatureUrl: true },
      });
      const sigConfig = parseTeacherSignatureConfig(existingSetting?.defaultTeacherSignatureUrl);
      const classKey = String(classId);
      const existingClassSig = sigConfig.byClass?.[classKey];
      const existingEffective =
        existingClassSig && existingClassSig !== 'DISABLED' && existingClassSig !== 'UNAVAILABLE' && existingClassSig !== 'NONE'
          ? existingClassSig
          : sigConfig.general;

      // Preserve existing JSON config (general, byClass for other classes, positionByClass)
      if (isNewTeacherSigUpload || resolvedTeacherSigUrl !== existingEffective) {
        if (!sigConfig.byClass) sigConfig.byClass = {};
        sigConfig.byClass[classKey] = resolvedTeacherSigUrl;
        serializedTeacherSigPayload = serializeTeacherSignatureConfig(sigConfig);

        // Also sync onto the allocated class teacher's Teacher.signatureUrl so Teacher Portal matches
        const allocs = await prisma.teacherAllocation.findMany({
          where: { branchId: branchId!, classId: Number(classId) },
          include: { teacher: { select: { id: true, name: true, signatureUrl: true } } },
        });
        const bestAlloc = selectBestTeacherAllocation(allocs, {
          classId: Number(classId),
          sectionId: Number(sectionId),
          sessionId,
        });
        if (bestAlloc?.teacherId) {
          await prisma.teacher
            .update({
              where: { id: bestAlloc.teacherId },
              data: { signatureUrl: resolvedTeacherSigUrl },
            })
            .catch(() => {});
        }
      }
    }

    if (
      resumptionDate !== undefined ||
      nextTermFees !== undefined ||
      principalName !== undefined ||
      resolvedPrincipalSigUrl !== undefined ||
      serializedTeacherSigPayload !== undefined
    ) {
      let resolvedNextTermFeesToStore: string | undefined = undefined;
      if (nextTermFees !== undefined) {
        const existingSettingsForFee = await prisma.systemSetting
          .findUnique({
            where: { branchId: branchId! },
            select: { nextTermFees: true },
          })
          .catch(() => null);
        resolvedNextTermFeesToStore = mergeClassNextTermFeeSetting(
          existingSettingsForFee?.nextTermFees,
          Number(classId),
          String(nextTermFees)
        );
      }

      await prisma.systemSetting.upsert({
        where: { branchId: branchId! },
        update: {
          ...(resumptionDate !== undefined && { resumptionDate: String(resumptionDate) }),
          ...(resolvedNextTermFeesToStore !== undefined && { nextTermFees: resolvedNextTermFeesToStore }),
          ...(principalName !== undefined && { principalName: String(principalName) }),
          ...(resolvedPrincipalSigUrl !== undefined && { principalSignatureUrl: resolvedPrincipalSigUrl }),
          ...(serializedTeacherSigPayload !== undefined && { defaultTeacherSignatureUrl: serializedTeacherSigPayload }),
        },
        create: {
          branchId: branchId!,
          resumptionDate: resumptionDate ? String(resumptionDate) : null,
          nextTermFees: resolvedNextTermFeesToStore !== undefined ? (resolvedNextTermFeesToStore || null) : (nextTermFees ? String(nextTermFees) : null),
          principalName: principalName ? String(principalName) : 'The Principal',
          principalSignatureUrl: resolvedPrincipalSigUrl || null,
          defaultTeacherSignatureUrl: serializedTeacherSigPayload || null,
        },
      }).catch(() => {});
    }

    if (req.body?.psychomotor || req.body?.affective) {
      const psychomotor = req.body.psychomotor || {};
      const affective = req.body.affective || {};
      const exam = await prisma.exam.findFirst({
        where: { branchId, sessionId },
        select: { id: true },
      });
      const examId = exam?.id || 1;
      await prisma.montessoriAssessment.upsert({
        where: {
          studentId_examId_sessionId: {
            studentId: Number(studentId),
            examId,
            sessionId,
          },
        },
        update: {
          classId: Number(classId),
          sectionId: Number(sectionId),
          ...(psychomotor.writingMastery && { writingMastery: psychomotor.writingMastery }),
          ...(psychomotor.drawingCapability && { drawingCapability: psychomotor.drawingCapability }),
          ...(psychomotor.physicalCoordination && { physicalCoordination: psychomotor.physicalCoordination }),
          ...(psychomotor.motorSkillProgression && { motorSkillProgression: psychomotor.motorSkillProgression }),
          ...(affective.generalPunctuality && { generalPunctuality: affective.generalPunctuality }),
          ...(affective.peerRespect && { peerRespect: affective.peerRespect }),
          ...(affective.aestheticNeatness && { aestheticNeatness: affective.aestheticNeatness }),
          ...(affective.activeGroupParticipation && { activeGroupParticipation: affective.activeGroupParticipation }),
          branchId,
        },
        create: {
          studentId: Number(studentId),
          classId: Number(classId),
          sectionId: Number(sectionId),
          examId,
          sessionId,
          writingMastery: psychomotor.writingMastery || 'AC',
          drawingCapability: psychomotor.drawingCapability || 'AC',
          physicalCoordination: psychomotor.physicalCoordination || 'AC',
          motorSkillProgression: psychomotor.motorSkillProgression || 'AC',
          generalPunctuality: affective.generalPunctuality || 'AC',
          peerRespect: affective.peerRespect || 'AC',
          aestheticNeatness: affective.aestheticNeatness || 'AC',
          activeGroupParticipation: affective.activeGroupParticipation || 'AC',
          branchId,
        },
      }).catch(() => {});
    }

    return res.json({ success: true, message: 'Commentary and report card details saved immediately.', commentary });
  } catch (error) {
    console.error('[ADMIN REPORT CARDS] Save commentary error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save commentary.' });
  }
}

/**
 * POST /api/admin/report-cards/behavioral
 */
export async function saveReportCardBehavioral(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { studentId, classId, sectionId, psychomotor = {}, affective = {}, narrativeComment, sessionId: reqSessionId } = req.body || {};

  if (!studentId || !classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'studentId, classId, and sectionId are required.' });
  }

  try {
    let sessionId = reqSessionId ? Number(reqSessionId) : 0;
    if (!sessionId) {
      const studentEnroll = await prisma.enroll.findFirst({
        where: { studentId: Number(studentId), classId: Number(classId), branchId },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });
      sessionId = studentEnroll?.sessionId || (await resolveReportCardSession(branchId));
    }

    const exam = await prisma.exam.findFirst({
      where: { branchId, sessionId },
      select: { id: true },
    });
    const examId = exam?.id || 1;

    const assessment = await prisma.montessoriAssessment.upsert({
      where: {
        studentId_examId_sessionId: {
          studentId: Number(studentId),
          examId,
          sessionId,
        },
      },
      update: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        writingMastery: psychomotor.writingMastery,
        drawingCapability: psychomotor.drawingCapability,
        physicalCoordination: psychomotor.physicalCoordination,
        motorSkillProgression: psychomotor.motorSkillProgression,
        generalPunctuality: affective.generalPunctuality,
        peerRespect: affective.peerRespect,
        aestheticNeatness: affective.aestheticNeatness,
        activeGroupParticipation: affective.activeGroupParticipation,
        narrativeComment: narrativeComment ? narrativeComment.trim() : undefined,
        branchId,
      },
      create: {
        studentId: Number(studentId),
        classId: Number(classId),
        sectionId: Number(sectionId),
        examId,
        sessionId,
        writingMastery: psychomotor.writingMastery || 'AC',
        drawingCapability: psychomotor.drawingCapability || 'AC',
        physicalCoordination: psychomotor.physicalCoordination || 'AC',
        motorSkillProgression: psychomotor.motorSkillProgression || 'AC',
        generalPunctuality: affective.generalPunctuality || 'AC',
        peerRespect: affective.peerRespect || 'AC',
        aestheticNeatness: affective.aestheticNeatness || 'AC',
        activeGroupParticipation: affective.activeGroupParticipation || 'AC',
        narrativeComment: narrativeComment ? narrativeComment.trim() : undefined,
        branchId,
      },
    });

    return res.json({ success: true, message: 'Behavioral and psychomotor ratings saved successfully.', assessment });
  } catch (error) {
    console.error('[ADMIN REPORT CARDS] Save behavioral error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save behavioral ratings.' });
  }
}

/**
 * POST /api/admin/report-cards/ai-comments
 */
export async function generateAiComments(req: Request, res: Response): Promise<Response | void> {
  const { studentName = 'The student', averageScore = 75 } = req.body || {};

  try {
    const avg = Number(averageScore) || 75;
    let teacherComment = '';
    let principalComment = '';

    if (avg >= 80) {
      teacherComment = `${studentName} has demonstrated exceptional intellectual mastery, intellectual curiosity, and exemplary discipline throughout this academic term. A stellar role model for classmates.`;
      principalComment = `An outstanding academic distinction. Commended for scholastic excellence and promoted with honors!`;
    } else if (avg >= 70) {
      teacherComment = `${studentName} exhibits strong analytical capability and steady academic commitment. Consistently puts in commendable effort across all subjects.`;
      principalComment = `Very good academic performance. Promoted with praise. Keep up the high standard!`;
    } else if (avg >= 60) {
      teacherComment = `${studentName} is a hardworking and attentive pupil who shows solid understanding of core concepts. Encouraged to participate more actively in classroom discussions.`;
      principalComment = `Satisfactory terminal result. Has the capability to achieve even higher grades next session. Promoted.`;
    } else if (avg >= 50) {
      teacherComment = `${studentName} has made fair progress this term. Regular study revision and attention to homework assignments will yield stronger attainment.`;
      principalComment = `Pass grade achieved. Advised to focus diligently on foundational subjects during the upcoming term.`;
    } else {
      teacherComment = `${studentName} requires closer academic guidance and targeted remedial assistance to improve overall comprehension and performance.`;
      principalComment = `Performance falls below the expected benchmark. Recommended for structured holiday remedial support.`;
    }

    return res.json({
      success: true,
      teacherComment,
      principalComment,
      isAiGenerated: true,
    });
  } catch (error) {
    console.error('[ADMIN REPORT CARDS] AI comments error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate comments.' });
  }
}

/**
 * POST /api/admin/report-cards/batch-generate-commentary
 */
export async function batchGenerateCommentary(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, tone = 'constructive', behavioralTags = [], sessionId: reqSessionId } = req.body || {};

  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  try {
    let sessionId = reqSessionId ? Number(reqSessionId) : 0;
    if (!sessionId) {
      const classEnroll = await prisma.enroll.findFirst({
        where: { classId: Number(classId), sectionId: Number(sectionId), branchId },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });
      sessionId = classEnroll?.sessionId || (await resolveReportCardSession(branchId));
    }

    const enrollments = await prisma.enroll.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        branchId,
        sessionId,
        isAlumni: 0,
        student: { active: true },
      },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
            gender: true,
          },
        },
      },
    });

    const studentsData: any[] = [];

    for (const enr of enrollments) {
      const st = enr.student;
      if (!st) continue;

      const marks = await prisma.mark.findMany({
        where: { studentId: st.id, sessionId, branchId },
        include: { subject: { select: { name: true } } },
      });

      const marksBySubject: any = {};
      for (const m of marks) {
        if (!m.mark || m.absent === '1') continue;
        const parsed = parseMarkScore(m.mark, m.cbtMark);
        if (parsed.hasValidScore) {
          marksBySubject[m.subject.name] = parsed.total;
        }
      }

      const scoresList: number[] = Object.values(marksBySubject) as any;
      const avg =
        scoresList.length > 0
          ? Math.round(scoresList.reduce((a: number, b: number) => a + b, 0) / scoresList.length)
          : 70;

      const { summary: attSummary } = await listSubmittedAttendance(prisma, {
        studentId: st.id,
        sessionId,
        branchId,
      });
      const attendanceRate = Math.round(attSummary.percentage);

      const existingComm = await prisma.studentCommentary.findUnique({
        where: {
          studentId_sessionId: {
            studentId: st.id,
            sessionId,
          },
        },
      });

      studentsData.push({
        studentId: st.id,
        studentName: `${st.firstName} ${st.lastName}`,
        registerNo: st.registerNo || '',
        averageScore: avg,
        attendanceRate,
        marksBySubject,
        behavioralTags,
        existingRemark: existingComm?.remark || null,
      });
    }

    const batchGenerated = await generateBatchClassCommentary(studentsData, tone);

    return res.json({
      success: true,
      count: batchGenerated.length,
      commentaries: batchGenerated,
    });
  } catch (err) {
    console.error('[ADMIN] Batch commentary generate error:', err);
    return res.status(500).json({ success: false, message: 'Failed to batch generate commentary.' });
  }
}

/**
 * POST /api/admin/report-cards/batch-save-commentary
 */
export async function batchSaveCommentary(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, commentaries = [], status = 'APPROVED_BY_PRINCIPAL', sessionId: reqSessionId } = req.body || {};

  if (!classId || !sectionId || !Array.isArray(commentaries)) {
    return res.status(400).json({ success: false, message: 'classId, sectionId, and commentaries array required.' });
  }

  try {
    let sessionId = reqSessionId ? Number(reqSessionId) : 0;
    if (!sessionId) {
      const classEnroll = await prisma.enroll.findFirst({
        where: { classId: Number(classId), sectionId: Number(sectionId), branchId },
        orderBy: { sessionId: 'desc' },
        select: { sessionId: true },
      });
      sessionId = classEnroll?.sessionId || (await resolveReportCardSession(branchId));
    }

    let savedCount = 0;

    for (const item of commentaries) {
      if (!item.studentId || !item.remark) continue;

      await prisma.studentCommentary.upsert({
        where: {
          studentId_sessionId: {
            studentId: Number(item.studentId),
            sessionId,
          },
        },
        update: {
          classId: Number(classId),
          sectionId: Number(sectionId),
          remark: item.remark.trim(),
          reviewNotes: item.principalRemark ? item.principalRemark.trim() : undefined,
          status,
          reviewerId: req.userId,
          isEditedByHuman: true,
          branchId,
        },
        create: {
          studentId: Number(item.studentId),
          classId: Number(classId),
          sectionId: Number(sectionId),
          remark: item.remark.trim(),
          reviewNotes: item.principalRemark ? item.principalRemark.trim() : undefined,
          status,
          reviewerId: req.userId,
          sessionId,
          branchId,
        },
      });
      savedCount++;
    }

    return res.json({
      success: true,
      savedCount,
      message: `Batch commentary saved for ${savedCount} students.`,
    });
  } catch (err) {
    console.error('[ADMIN] Batch save commentary error:', err);
    return res.status(500).json({ success: false, message: 'Failed to batch save commentary.' });
  }
}

/**
 * GET /api/admin/report-cards/publish-status
 */
export async function getReportCardPublishStatus(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { sessionId: reqSessionId, classId, sectionId, termId } = (req.query || {}) as any;

  try {
    const sessionId = await resolveReportCardSession(branchId, reqSessionId);
    const parsedTermId = termId ? Number(termId) : undefined;

    // If checking for a specific class
    if (classId) {
      const parsedClassId = Number(classId);
      const parsedSectionId = sectionId ? Number(sectionId) : null;
      const [classPub, cls] = await Promise.all([
        prisma.classReportCardPublication.findFirst({
          where: {
            classId: parsedClassId,
            sessionId,
            ...(parsedSectionId ? { OR: [{ sectionId: parsedSectionId }, { sectionId: null }] } : {}),
            ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}),
            ...(parsedTermId ? { termId: parsedTermId } : {}),
          },
          orderBy: [{ publishedAt: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }],
        }),
        prisma.class.findUnique({
          where: { id: parsedClassId },
          select: { name: true },
        }),
      ]);

      const isPublished = Boolean(
        classPub &&
          classPub.isPublished &&
          (classPub.releaseCa1 ||
            classPub.releaseCa2 ||
            classPub.releaseCombinedCa ||
            classPub.releaseExam ||
            classPub.releaseFull)
      );

      return res.json({
        success: true,
        sessionId,
        classId: parsedClassId,
        className: cls?.name || 'Class',
        isPublished,
        releaseCa1: isPublished ? Boolean(classPub?.releaseCa1) : false,
        releaseCa2: isPublished ? Boolean(classPub?.releaseCa2) : false,
        releaseCombinedCa: isPublished ? Boolean(classPub?.releaseCombinedCa) : false,
        releaseExam: isPublished ? Boolean(classPub?.releaseExam) : false,
        releaseFull: isPublished ? Boolean(classPub?.releaseFull) : false,
        termId: classPub?.termId || parsedTermId || 1,
      });
    }

    // Session-wide overview of all published classes
    const [allClasses, publishedPubs] = await Promise.all([
      prisma.class.findMany({
        where: { ...(branchId ? { branchId } : {}) },
        select: { id: true, name: true },
      }),
      prisma.classReportCardPublication.findMany({
        where: {
          sessionId,
          ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}),
          ...(parsedTermId ? { termId: parsedTermId } : {}),
        },
        orderBy: [{ publishedAt: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }],
        select: {
          classId: true,
          termId: true,
          isPublished: true,
          releaseCa1: true,
          releaseCa2: true,
          releaseCombinedCa: true,
          releaseExam: true,
          releaseFull: true,
        },
      }),
    ]);

    const latestByClassTerm = new Map<string, (typeof publishedPubs)[number]>();
    for (const p of publishedPubs) {
      const key = `${p.classId}:${p.termId ?? 1}`;
      if (!latestByClassTerm.has(key)) {
        latestByClassTerm.set(key, p);
      }
    }
    const publishedClassSet = new Set<number>();
    for (const p of latestByClassTerm.values()) {
      if (p.isPublished && (p.releaseCa1 || p.releaseCa2 || p.releaseCombinedCa || p.releaseExam || p.releaseFull)) {
        publishedClassSet.add(p.classId);
      }
    }
    const publishedClassesCount = allClasses.filter((c) => publishedClassSet.has(c.id)).length;
    const isSessionFullyPublished = allClasses.length > 0 && publishedClassesCount === allClasses.length;

    return res.json({
      success: true,
      sessionId,
      isPublished: publishedClassesCount > 0,
      isFullyPublished: isSessionFullyPublished,
      publishedClassesCount,
      totalClassesCount: allClasses.length,
      classes: allClasses.map((c) => ({
        id: c.id,
        name: c.name,
        isPublished: publishedClassSet.has(c.id),
      })),
    });
  } catch (err) {
    console.error('[ADMIN] Get publish status error:', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve report card publication status.' });
  }
}

/**
 * POST /api/admin/report-cards/toggle-publish
 * Solely accessible by School Admin
 */
export async function togglePublishReportCards(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const adminUserId = req.userId;
  const {
    classId,
    sectionId,
    sessionId: reqSessionId,
    publish,
    publishAllClasses,
    releaseCa1,
    releaseCa2,
    releaseCombinedCa,
    releaseExam,
    releaseFull,
    termId,
  } = req.body || {};

  try {
    const sessionId = await resolveReportCardSession(branchId, reqSessionId);
    const parsedTermId = termId ? Number(termId) : 1;

    let targetCa1 = releaseCa1 !== undefined ? Boolean(releaseCa1) : undefined;
    let targetCa2 = releaseCa2 !== undefined ? Boolean(releaseCa2) : undefined;
    let targetCombinedCa = releaseCombinedCa !== undefined ? Boolean(releaseCombinedCa) : undefined;
    let targetExam = releaseExam !== undefined ? Boolean(releaseExam) : undefined;
    let targetFull = releaseFull !== undefined ? Boolean(releaseFull) : undefined;

    if (publish === false) {
      targetCa1 = false;
      targetCa2 = false;
      targetCombinedCa = false;
      targetExam = false;
      targetFull = false;
    } else if (targetFull === true) {
      targetCa1 = true;
      targetCa2 = true;
      targetCombinedCa = true;
      targetExam = true;
      targetFull = true;
    } else if (publish === true && targetCa1 === undefined && targetCa2 === undefined && targetCombinedCa === undefined && targetExam === undefined && targetFull === undefined) {
      targetCa1 = true;
      targetCa2 = true;
      targetCombinedCa = true;
      targetExam = true;
      targetFull = true;
    }

    const finalCa1 = targetCa1 ?? false;
    const finalCa2 = targetCa2 ?? false;
    const finalCombinedCa = targetCombinedCa ?? false;
    const finalExam = targetExam ?? false;
    const finalFull = targetFull ?? false;
    const finalIsPublished = Boolean(finalCa1 || finalCa2 || finalCombinedCa || finalExam || finalFull);

    // Option A: Admin chooses to bulk publish/unpublish ALL classes in the session
    if (publishAllClasses) {
      const allClasses = await prisma.class.findMany({
        where: { ...(branchId ? { branchId } : {}) },
        select: { id: true },
      });
      const allClassIds = allClasses.map((c) => c.id);
      const now = new Date();

      if (allClassIds.length > 0) {
        const existingPubs = await prisma.classReportCardPublication.findMany({
          where: {
            classId: { in: allClassIds },
            sessionId,
            termId: parsedTermId,
            ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}),
          },
          select: { id: true, classId: true },
        });

        const existingClassIds = new Set(existingPubs.map((p) => p.classId));
        const missingClassIds = allClassIds.filter((cid) => !existingClassIds.has(cid));

        const batchOps: Promise<unknown>[] = [];
        if (existingPubs.length > 0) {
          batchOps.push(
            prisma.classReportCardPublication.updateMany({
              where: { id: { in: existingPubs.map((p) => p.id) } },
              data: {
                ...(branchId ? { branchId } : {}),
                isPublished: finalIsPublished,
                releaseCa1: finalCa1,
                releaseCa2: finalCa2,
                releaseCombinedCa: finalCombinedCa,
                releaseExam: finalExam,
                releaseFull: finalFull,
                termId: parsedTermId,
                publishedBy: adminUserId || null,
                publishedAt: now,
              },
            })
          );
        }

        if (missingClassIds.length > 0) {
          batchOps.push(
            prisma.classReportCardPublication.createMany({
              data: missingClassIds.map((cid) => ({
                classId: cid,
                sessionId,
                branchId: branchId || null,
                termId: parsedTermId,
                isPublished: finalIsPublished,
                releaseCa1: finalCa1,
                releaseCa2: finalCa2,
                releaseCombinedCa: finalCombinedCa,
                releaseExam: finalExam,
                releaseFull: finalFull,
                publishedBy: adminUserId || null,
                publishedAt: now,
              })),
            })
          );
        }

        await Promise.all(batchOps);
      }

      // Sync exam table publishResult and school-wide auto-publish setting in parallel
      await Promise.all([
        prisma.exam.updateMany({
          where: {
            sessionId,
            ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}),
          },
          data: {
            publishResult: finalIsPublished ? 1 : 0,
          },
        }),
        branchId
          ? prisma.systemSetting.updateMany({
              where: { branchId },
              data: { autoPublishReportCards: finalIsPublished ? finalFull : false },
            })
          : Promise.resolve(),
      ]);

      const stagesText = finalFull
        ? 'Full Terminal Report'
        : [finalCa1 && 'CA1', finalCa2 && 'CA2', finalCombinedCa && 'Combined CA', finalExam && 'Exam'].filter(Boolean).join(' + ') || 'Draft';
      const actionText = finalIsPublished ? `published (${stagesText}) to students & parents` : 'returned to moderation/draft mode';
      return res.json({
        success: true,
        isPublished: finalIsPublished,
        releaseCa1: finalCa1,
        releaseCa2: finalCa2,
        releaseCombinedCa: finalCombinedCa,
        releaseExam: finalExam,
        releaseFull: finalFull,
        termId: parsedTermId,
        scope: 'all_classes',
        message: 'Report cards for ALL ' + allClasses.length + ' classes successfully ' + actionText + '.',
      });
    }

    // Option B: Admin publishes/unpublishes specifically for a single class
    if (!classId) {
      return res.status(400).json({
        success: false,
        message: 'Please select a specific Class to publish, or choose publishAllClasses.',
      });
    }

    const parsedClassId = Number(classId);
    const parsedSectionId = sectionId ? Number(sectionId) : null;
    const now = new Date();

    const [existingRows, cls] = await Promise.all([
      prisma.classReportCardPublication.findMany({
        where: {
          classId: parsedClassId,
          sessionId,
          termId: parsedTermId,
          ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}),
        },
        select: { id: true, sectionId: true },
      }),
      prisma.class.findUnique({
        where: { id: parsedClassId },
        select: { name: true },
      }),
    ]);

    const writeOps: Promise<unknown>[] = [];
    // Update ALL existing rows for this (class, session, term, branch) so legacy null/section rows never stay out of sync
    if (existingRows.length > 0) {
      writeOps.push(
        prisma.classReportCardPublication.updateMany({
          where: { id: { in: existingRows.map((r) => r.id) } },
          data: {
            ...(branchId ? { branchId } : {}),
            isPublished: finalIsPublished,
            releaseCa1: finalCa1,
            releaseCa2: finalCa2,
            releaseCombinedCa: finalCombinedCa,
            releaseExam: finalExam,
            releaseFull: finalFull,
            termId: parsedTermId,
            publishedBy: adminUserId || null,
            publishedAt: now,
          },
        })
      );
    }

    const hasExactSectionRow = parsedSectionId
      ? existingRows.some((r) => r.sectionId === parsedSectionId)
      : existingRows.length > 0;

    if (!hasExactSectionRow) {
      writeOps.push(
        prisma.classReportCardPublication.create({
          data: {
            classId: parsedClassId,
            sectionId: parsedSectionId,
            sessionId,
            branchId: branchId || null,
            termId: parsedTermId,
            isPublished: finalIsPublished,
            releaseCa1: finalCa1,
            releaseCa2: finalCa2,
            releaseCombinedCa: finalCombinedCa,
            releaseExam: finalExam,
            releaseFull: finalFull,
            publishedBy: adminUserId || null,
            publishedAt: now,
          },
        })
      );
    }

    await Promise.all(writeOps);

    const stagesText = finalFull
      ? 'Full Terminal Report'
      : [finalCa1 && 'CA1', finalCa2 && 'CA2', finalCombinedCa && 'Combined CA', finalExam && 'Exam'].filter(Boolean).join(' + ') || 'Draft';
    const actionText = finalIsPublished ? `published (${stagesText}) to students & parents` : 'returned to draft mode';
    return res.json({
      success: true,
      isPublished: finalIsPublished,
      releaseCa1: finalCa1,
      releaseCa2: finalCa2,
      releaseCombinedCa: finalCombinedCa,
      releaseExam: finalExam,
      releaseFull: finalFull,
      termId: parsedTermId,
      classId: parsedClassId,
      className: cls?.name || 'Class',
      message: 'Report cards for ' + (cls?.name || 'Class') + ' successfully ' + actionText + '. Other classes remain unaffected.',
    });
  } catch (err) {
    console.error('[ADMIN] Toggle class publish error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update class publication status.' });
  }
}

/**
 * GET /api/admin/report-cards/position-settings
 * Returns all classes in the school branch with their configured position/ranking visibility rules.
 */
export async function getReportCardPositionSettings(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  if (!branchId) {
    return res.status(400).json({ success: false, message: 'branchId is required.' });
  }

  try {
    const [settings, classes] = await Promise.all([
      prisma.systemSetting.findUnique({
        where: { branchId },
        select: { defaultTeacherSignatureUrl: true },
      }),
      prisma.class.findMany({
        where: { branchId },
        select: { id: true, name: true, isEcd: true, usesScores: true },
        orderBy: { id: 'asc' },
      }),
    ]);

    const config = parseTeacherSignatureConfig(settings?.defaultTeacherSignatureUrl);
    const classPolicies = classes.map((cls) => {
      const policy = resolveClassPositionPolicy(config, cls.id);
      return {
        classId: cls.id,
        className: cls.name,
        isEcd: Boolean(cls.isEcd),
        usesScores: cls.usesScores !== false,
        showPosition: policy.showPosition,
        rankingType: policy.rankingType,
        rankingLimit: policy.rankingLimit,
      };
    });

    return res.json({
      success: true,
      defaultShowPosition: config.defaultShowPosition !== false,
      classes: classPolicies,
    });
  } catch (error: any) {
    console.error('[ADMIN REPORT CARDS] Get position settings error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load class position settings.' });
  }
}

/**
 * POST /api/admin/report-cards/position-settings
 * Allows School Admin to toggle or configure report card position visibility per class or in bulk.
 */
export async function saveReportCardPositionSettings(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  if (!branchId) {
    return res.status(400).json({ success: false, message: 'branchId is required.' });
  }

  const { classId, showPosition, rankingType, rankingLimit, classes, defaultShowPosition } = req.body || {};

  try {
    const current = await prisma.systemSetting.findUnique({
      where: { branchId },
      select: { defaultTeacherSignatureUrl: true },
    });

    const config = parseTeacherSignatureConfig(current?.defaultTeacherSignatureUrl);
    if (!config.positionByClass) config.positionByClass = {};

    if (typeof defaultShowPosition === 'boolean') {
      config.defaultShowPosition = defaultShowPosition;
    }

    if (Array.isArray(classes)) {
      for (const item of classes) {
        if (!item?.classId) continue;
        const cKey = String(item.classId);
        const showPos = Boolean(item.showPosition);
        const rType: 'full' | 'topn' | 'hidden' = !showPos
          ? 'hidden'
          : item.rankingType === 'topn'
            ? 'topn'
            : 'full';
        const rLimit = Number(item.rankingLimit) > 0 ? Number(item.rankingLimit) : 3;
        config.positionByClass[cKey] = {
          showPosition: showPos,
          rankingType: rType,
          rankingLimit: rLimit,
        };
      }
    } else if (classId) {
      const cKey = String(classId);
      const showPos = showPosition !== undefined ? Boolean(showPosition) : rankingType !== 'hidden';
      const rType: 'full' | 'topn' | 'hidden' = !showPos
        ? 'hidden'
        : rankingType === 'topn'
          ? 'topn'
          : 'full';
      const rLimit = Number(rankingLimit) > 0 ? Number(rankingLimit) : 3;
      config.positionByClass[cKey] = {
        showPosition: showPos,
        rankingType: rType,
        rankingLimit: rLimit,
      };
    } else {
      return res.status(400).json({ success: false, message: 'Provide classId or classes array.' });
    }

    const serialized = serializeTeacherSignatureConfig(config);
    await prisma.systemSetting.upsert({
      where: { branchId },
      update: {
        defaultTeacherSignatureUrl: serialized,
        updatedAt: new Date(),
      },
      create: {
        branchId,
        defaultTeacherSignatureUrl: serialized,
      },
    });

    return res.json({
      success: true,
      message: 'Class report card position settings saved successfully.',
      defaultShowPosition: config.defaultShowPosition !== false,
      positionByClass: config.positionByClass,
    });
  } catch (error: any) {
    console.error('[ADMIN REPORT CARDS] Save position settings error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save class position settings.' });
  }
}
