import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { isSubjectTeacher, isFormTeacher, hasClassAccess, canTeacherAccessSubject, resolveActiveSessionForClass, excludePromotedOutStudents } from '../../lib/teacherAccess';
import { generatePedagogicalLessonPlan } from '../../lib/lessonPlanService';
import { extractLessonSourceMaterial } from '../../lib/lessonMaterialExtract';
import { generateStudentAiCommentary, generateBatchClassCommentary } from '../../lib/commentaryService';
import {
  generateLessonPlanPdf,
  generateReportCardPdf,
  generateMontessoriReportCardPdf,
  generateCommentBasedReportCardPdf,
  generateBatchClassReportCardsPdf,
  generateBatchClassCredentialSlipsPdf,
} from '../../lib/pdfService';
import gamificationService from '../../lib/gamificationService';
import { generateRegistrationNumber } from '../../lib/studentService';
import { listSubmittedAttendance, summarizeSubmittedAttendanceByStudent } from '../../lib/attendanceRegisterService';
import {
  parseMarkScore,
  resolveClassEvaluationMatrix,
  resolveActiveMatrixColumnsForStage,
  resolveEffectiveMatrixStageForMarks,
  mapStudentMarkToMatrix,
  buildResolvedMatrixFromDbRecord,
  consolidateMarksByStudentAndSubject,
} from '../../lib/markParser';
import { resolveGradingScale, calculateGradeFromRanges } from '../../lib/gradingService';
import { getRatingLabel } from '../admin/adminMarksReportController';
import {
  resolveSchoolReportBranding,
  syncReportCardOnScoreSave,
  bulkSaveMarksBatch,
  bulkSaveSubjectCommentsBatch,
  buildDefaultRemarksForAverage,
  computeStudentAttendanceMap,
  parseTeacherSignatureConfig,
  serializeTeacherSignatureConfig,
} from '../../lib/reportCardHelper';
import { saveSignatureBase64 } from '../onboarding/onboardingController';

let Tesseract: any;
try {
  Tesseract = require('tesseract.js');
} catch (err) {
  console.warn('[TEACHER] Tesseract.js could not be loaded; OCR image parsing is disabled.');
}

export function levenshteinDistance(s1: string, s2: string): number {
  s1 = s1.toLowerCase().trim();
  s2 = s2.toLowerCase().trim();
  if (s1 === s2) return 0;
  if (s1.length === 0) return s2.length;
  if (s2.length === 0) return s1.length;

  const matrix: number[][] = [];
  for (let i = 0; i <= s2.length; i++) {
    matrix[i] = [i];
  }
  for (let j = 0; j <= s1.length; j++) {
    matrix[0][j] = j;
  }
  for (let i = 1; i <= s2.length; i++) {
    for (let j = 1; j <= s1.length; j++) {
      if (s2.charAt(i - 1) === s1.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1,
          matrix[i][j - 1] + 1,
          matrix[i - 1][j] + 1
        );
      }
    }
  }
  return matrix[s2.length][s1.length];
}

export function computeSimilarity(s1: string, s2: string): number {
  const distance = levenshteinDistance(s1, s2);
  const maxLength = Math.max(s1.length, s2.length);
  if (maxLength === 0) return 1.0;
  return 1.0 - distance / maxLength;
}

async function resolveActiveBranchTermId(branchId?: number | null): Promise<number> {
  if (!branchId) return 1;
  const sys = await prisma.systemSetting.findFirst({
    where: { branchId },
    select: { currentTerm: true },
  });
  const txt = String(sys?.currentTerm || '').toLowerCase();
  if (txt.includes('second') || txt.includes('2nd')) return 2;
  if (txt.includes('third') || txt.includes('3rd')) return 3;
  return 1;
}

async function resolveSessionScopedExamId(params: {
  branchId?: number | null;
  sessionId: number;
  requestedExamId?: number | null;
  preferredTermId?: number | null;
}): Promise<number> {
  const { branchId, sessionId, requestedExamId, preferredTermId } = params;
  const activeTermId = preferredTermId || (await resolveActiveBranchTermId(branchId));

  if (requestedExamId && requestedExamId > 0) {
    const reqExam = await prisma.exam.findUnique({ where: { id: requestedExamId } });
    if (
      reqExam &&
      reqExam.sessionId === sessionId &&
      (!branchId || reqExam.branchId === branchId)
    ) {
      return reqExam.id;
    }
  }

  // Fallback within the SAME sessionId + matching termId first, then any exam in the same sessionId
  const sameTermExam = await prisma.exam.findFirst({
    where: {
      ...(branchId ? { branchId } : {}),
      sessionId,
      termId: activeTermId,
    },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  if (sameTermExam) return sameTermExam.id;

  const sameSessionExam = await prisma.exam.findFirst({
    where: {
      ...(branchId ? { branchId } : {}),
      sessionId,
    },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  if (sameSessionExam) return sameSessionExam.id;

  // Create a clean term exam for this session so we never cross-link prior sessions
  if (branchId) {
    const termLabel = activeTermId === 2 ? '2nd Term' : activeTermId === 3 ? '3rd Term' : '1st Term';
    const created = await prisma.exam.create({
      data: {
        name: `${termLabel} Evaluation`,
        branchId,
        sessionId,
        termId: activeTermId,
        typeId: 1,
        remark: 'Academic Evaluation',
        markDistribution: JSON.stringify([{ id: 1, mark: 100 }]),
        status: 1,
        publishResult: 1,
      },
      select: { id: true },
    });
    return created.id;
  }

  return requestedExamId && requestedExamId > 0 ? requestedExamId : 1;
}

/**
 * GET /api/teacher/exams
 * Strictly scoped to the requested or active academic session (and active term first)
 * so prior-session exams never leak into current-session marks entry dropdowns.
 */
export async function getExams(req: Request, res: Response): Promise<Response | void> {
  try {
    const querySessionId = req.query.sessionId ? Number(req.query.sessionId) : 0;
    const queryTermId = req.query.termId ? Number(req.query.termId) : 0;
    const globalSetting = !querySessionId ? await prisma.globalSettings.findFirst() : null;
    const targetSessionId = querySessionId || globalSetting?.sessionId || 0;
    const activeTermId = queryTermId || (await resolveActiveBranchTermId(req.branchId));

    const whereClause: any = {
      ...(req.branchId ? { branchId: req.branchId } : {}),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      ...(queryTermId ? { termId: queryTermId } : {}),
    };

    let exams = await prisma.exam.findMany({
      where: whereClause,
      select: {
        id: true,
        name: true,
        termId: true,
        sessionId: true,
      },
      orderBy: { id: 'desc' },
    });

    if (exams.length === 0 && req.branchId && targetSessionId) {
      await resolveSessionScopedExamId({
        branchId: req.branchId,
        sessionId: targetSessionId,
        preferredTermId: activeTermId,
      });
      exams = await prisma.exam.findMany({
        where: whereClause,
        select: {
          id: true,
          name: true,
          termId: true,
          sessionId: true,
        },
        orderBy: { id: 'desc' },
      });
    }

    // Prioritize current active term exams at the top so UI auto-selects the right term
    exams.sort((a, b) => {
      const aMatch = a.termId === activeTermId ? 0 : 1;
      const bMatch = b.termId === activeTermId ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return b.id - a.id;
    });

    return res.json({ success: true, exams, sessionId: targetSessionId || null, termId: activeTermId });
  } catch (error) {
    console.error('[TEACHER] Fetch exams error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch exams.' });
  }
}

/**
 * GET /api/teacher/students
 */
export async function getStudents(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId } = req.query;
  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  const hasAccess = await hasClassAccess(prisma, req.teacherId, Number(classId), Number(sectionId), req);
  if (!hasAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: You are not allocated to this class.',
    });
  }

  try {
    const sessionId = req.query.sessionId
      ? Number(req.query.sessionId)
      : await resolveActiveSessionForClass(prisma, req.branchId, Number(classId));

    const enrolls = await prisma.enroll.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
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
            commentaries: {
              where: { sessionId },
              select: {
                remark: true,
                originalAiRemark: true,
                isAiGenerated: true,
                isEditedByHuman: true,
                status: true,
                reviewNotes: true,
              },
            },
          },
        },
      },
      orderBy: {
        student: {
          lastName: 'asc',
        },
      },
    });

    const students = enrolls.map((e) => {
      const comm = e.student.commentaries[0];
      return {
        id: e.student.id,
        firstName: e.student.firstName,
        lastName: e.student.lastName,
        registerNo: e.student.registerNo,
        gender: e.student.gender,
        remark: comm?.remark || '',
        originalAiRemark: comm?.originalAiRemark || null,
        isAiGenerated: comm?.isAiGenerated || false,
        isEditedByHuman: comm?.isEditedByHuman || false,
        status: comm?.status || 'DRAFT',
        reviewNotes: comm?.reviewNotes || null,
      };
    });

    return res.json({ success: true, students });
  } catch (error) {
    console.error('[TEACHER] Students fetch error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch student roster.' });
  }
}

/**
 * GET /api/teacher/scores
 */
export async function getScores(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, subjectId, examId } = req.query;
  if (!classId || !sectionId || !subjectId || !examId) {
    return res.status(400).json({ success: false, message: 'classId, sectionId, subjectId, and examId are required.' });
  }

  const isAssigned = await isSubjectTeacher(prisma, req.teacherId, Number(classId), Number(sectionId), Number(subjectId), req);
  if (!isAssigned) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: You are not assigned to view grades for this subject.',
    });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    const marks = await prisma.mark.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        subjectId: Number(subjectId),
        examId: Number(examId),
        sessionId,
        branchId: req.branchId,
      },
      select: {
        id: true,
        studentId: true,
        mark: true,
        absent: true,
      },
    });

    return res.json({ success: true, marks });
  } catch (error) {
    console.error('[TEACHER] Scores fetch error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch scores.' });
  }
}

/**
 * POST /api/teacher/scores
 */
export async function saveScores(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, subjectId, examId, scores } = req.body;
  if (!classId || !sectionId || !subjectId || !examId || !Array.isArray(scores)) {
    return res.status(400).json({ success: false, message: 'Required fields missing.' });
  }

  const isAssigned = await isSubjectTeacher(prisma, req.teacherId, classId, sectionId, subjectId, req);
  if (!isAssigned) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: You are not assigned to enter grades for this subject.',
    });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    const operations: any[] = [];
    for (const s of scores) {
      const existing = await prisma.mark.findFirst({
        where: {
          studentId: Number(s.studentId),
          subjectId: Number(subjectId),
          classId: Number(classId),
          sectionId: Number(sectionId),
          examId: Number(examId),
          sessionId,
          branchId: req.branchId,
        },
        select: { id: true },
      });

      if (existing) {
        operations.push(
          prisma.mark.update({
            where: { id: existing.id },
            data: {
              mark: s.mark !== undefined ? String(s.mark) : null,
              absent: s.absent ? '1' : null,
            },
          })
        );
      } else {
        operations.push(
          prisma.mark.create({
            data: {
              studentId: Number(s.studentId),
              subjectId: Number(subjectId),
              classId: Number(classId),
              sectionId: Number(sectionId),
              examId: Number(examId),
              mark: s.mark !== undefined ? String(s.mark) : null,
              absent: s.absent ? '1' : null,
              sessionId,
              branchId: req.branchId,
            },
          })
        );
      }
    }

    if (operations.length > 0) {
      await prisma.$transaction(operations);
    }

    await syncReportCardOnScoreSave(prisma, {
      branchId: req.branchId || 1,
      classId: Number(classId),
      sectionId: Number(sectionId),
      sessionId,
      studentIds: scores.map((s: any) => Number(s.studentId)).filter(Boolean),
      publishedBy: req.userId,
    });

    return res.json({
      success: true,
      reportCardUpdatedImmediately: true,
      message: 'Scores saved successfully. Report cards updated immediately.',
    });
  } catch (error: any) {
    console.error('[TEACHER] Scores save error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to save scores.' });
  }
}

/**
 * POST /api/teacher/commentary
 */
export async function saveCommentary(req: Request, res: Response): Promise<Response | void> {
  const { studentId, remark, principalRemark, teacherSignatureUrl, isAiGenerated, isEditedByHuman, status, reviewNotes, classId: reqClassId, sectionId: reqSectionId } = req.body;
  if (!studentId || remark === undefined) {
    return res.status(400).json({ success: false, message: 'studentId and remark are required.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    let studentEnroll = await prisma.enroll.findFirst({
      where: { studentId: Number(studentId), sessionId, ...(req.branchId ? { branchId: req.branchId } : {}) },
      select: { classId: true, sectionId: true, sessionId: true },
    });

    if (!studentEnroll) {
      studentEnroll = await prisma.enroll.findFirst({
        where: { studentId: Number(studentId), ...(req.branchId ? { branchId: req.branchId } : {}) },
        orderBy: { sessionId: 'desc' },
        select: { classId: true, sectionId: true, sessionId: true },
      });
    }

    const resolvedClassId = Number(reqClassId || studentEnroll?.classId || 1);
    const resolvedSectionId = Number(reqSectionId || studentEnroll?.sectionId || 1);
    const resolvedSessionId = studentEnroll?.sessionId || sessionId;

    const hasAccess = await hasClassAccess(prisma, req.teacherId, resolvedClassId, resolvedSectionId, req);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: You are not allocated to this class.',
      });
    }

    let resolvedTeacherSigUrl: string | null = null;
    if (teacherSignatureUrl && typeof teacherSignatureUrl === 'string' && teacherSignatureUrl.trim().length > 0 && req.teacherId) {
      const trimmedSig = teacherSignatureUrl.trim();
      const isNewUpload = trimmedSig.startsWith('data:image/');
      resolvedTeacherSigUrl = isNewUpload
        ? (await saveSignatureBase64(trimmedSig, `teacher_${req.teacherId}_signature.png`)) || trimmedSig
        : trimmedSig;

      await prisma.teacher
        .update({
          where: { id: Number(req.teacherId) },
          data: { signatureUrl: resolvedTeacherSigUrl },
        })
        .catch((err) => console.error('[TEACHER] Signature save error:', err?.message || err));

      // Ensure any class-level signature config in SystemSetting does not hide or override a newly uploaded teacher signature
      if (isNewUpload && req.branchId && resolvedClassId) {
        const setting = await prisma.systemSetting.findUnique({
          where: { branchId: req.branchId },
          select: { defaultTeacherSignatureUrl: true },
        });
        if (setting) {
          const sigConfig = parseTeacherSignatureConfig(setting.defaultTeacherSignatureUrl);
          if (!sigConfig.byClass) sigConfig.byClass = {};
          sigConfig.byClass[String(resolvedClassId)] = resolvedTeacherSigUrl;
          await prisma.systemSetting
            .update({
              where: { branchId: req.branchId },
              data: {
                defaultTeacherSignatureUrl: serializeTeacherSignatureConfig(sigConfig),
                updatedAt: new Date(),
              },
            })
            .catch(() => {});
        }
      }
    }

    const effectivePrincipalNote = principalRemark !== undefined ? principalRemark : reviewNotes;

    const existing = await prisma.studentCommentary.findFirst({
      where: { studentId: Number(studentId), sessionId: resolvedSessionId },
    });

    let saved;
    if (existing) {
      saved = await prisma.studentCommentary.update({
        where: { id: existing.id },
        data: {
          remark,
          isAiGenerated: isAiGenerated !== undefined ? isAiGenerated : existing.isAiGenerated,
          isEditedByHuman: isEditedByHuman !== undefined ? isEditedByHuman : true,
          status: status || existing.status,
          reviewNotes: effectivePrincipalNote !== undefined ? effectivePrincipalNote : existing.reviewNotes,
        },
      });
    } else {
      saved = await prisma.studentCommentary.create({
        data: {
          studentId: Number(studentId),
          classId: resolvedClassId,
          sectionId: resolvedSectionId,
          sessionId: resolvedSessionId,
          branchId: req.branchId || 1,
          remark,
          originalAiRemark: isAiGenerated ? remark : null,
          isAiGenerated: isAiGenerated || false,
          isEditedByHuman: isEditedByHuman ?? true,
          status: status || 'APPROVED',
          reviewNotes: effectivePrincipalNote || null,
        },
      });
    }

    if (req.body?.psychomotor || req.body?.affective) {
      const psychomotor = req.body.psychomotor || {};
      const affective = req.body.affective || {};
      const exam = await prisma.exam.findFirst({
        where: { branchId: req.branchId || 1, sessionId: resolvedSessionId },
        select: { id: true },
      });
      const examId = exam?.id || 1;
      await prisma.montessoriAssessment.upsert({
        where: {
          studentId_examId_sessionId: {
            studentId: Number(studentId),
            examId,
            sessionId: resolvedSessionId,
          },
        },
        update: {
          classId: resolvedClassId,
          sectionId: resolvedSectionId,
          ...(psychomotor.writingMastery && { writingMastery: psychomotor.writingMastery }),
          ...(psychomotor.drawingCapability && { drawingCapability: psychomotor.drawingCapability }),
          ...(psychomotor.physicalCoordination && { physicalCoordination: psychomotor.physicalCoordination }),
          ...(psychomotor.motorSkillProgression && { motorSkillProgression: psychomotor.motorSkillProgression }),
          ...(affective.generalPunctuality && { generalPunctuality: affective.generalPunctuality }),
          ...(affective.peerRespect && { peerRespect: affective.peerRespect }),
          ...(affective.aestheticNeatness && { aestheticNeatness: affective.aestheticNeatness }),
          ...(affective.activeGroupParticipation && { activeGroupParticipation: affective.activeGroupParticipation }),
          branchId: req.branchId || 1,
        },
        create: {
          studentId: Number(studentId),
          classId: resolvedClassId,
          sectionId: resolvedSectionId,
          examId,
          sessionId: resolvedSessionId,
          writingMastery: psychomotor.writingMastery || 'AC',
          drawingCapability: psychomotor.drawingCapability || 'AC',
          physicalCoordination: psychomotor.physicalCoordination || 'AC',
          motorSkillProgression: psychomotor.motorSkillProgression || 'AC',
          generalPunctuality: affective.generalPunctuality || 'AC',
          peerRespect: affective.peerRespect || 'AC',
          aestheticNeatness: affective.aestheticNeatness || 'AC',
          activeGroupParticipation: affective.activeGroupParticipation || 'AC',
          branchId: req.branchId || 1,
        },
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: 'Commentary saved to report card immediately.',
      commentary: saved,
      ...(resolvedTeacherSigUrl ? { teacherSignatureUrl: resolvedTeacherSigUrl } : {}),
    });
  } catch (error) {
    console.error('[TEACHER] Save commentary error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save commentary.' });
  }
}

/**
 * POST /api/teacher/commentary/generate-ai
 */
export async function generateCommentaryAi(req: Request, res: Response): Promise<Response | void> {
  const { studentId } = req.body;
  if (!studentId) {
    return res.status(400).json({ success: false, message: 'studentId is required.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    const studentEnroll = await prisma.enroll.findFirst({
      where: { studentId: Number(studentId), sessionId, branchId: req.branchId },
      include: {
        student: { select: { firstName: true, lastName: true, gender: true } },
        class: { select: { name: true } },
      },
    });

    if (!studentEnroll) {
      return res.status(404).json({ success: false, message: 'Student enrollment not found in current session.' });
    }

    const isForm = await isFormTeacher(prisma, req.teacherId, studentEnroll.classId, studentEnroll.sectionId, req);
    if (!isForm) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: Only the Class Teacher can generate AI commentary.',
      });
    }

    const [marks, { summary: attendanceSummary }] = await Promise.all([
      prisma.mark.findMany({
        where: { studentId: Number(studentId), sessionId, branchId: req.branchId },
        include: { subject: { select: { name: true } } },
      }),
      listSubmittedAttendance(prisma, {
        studentId: Number(studentId),
        sessionId,
        branchId: req.branchId,
      }),
    ]);

    const attPct = attendanceSummary.percentage;

    const marksBySubject: Record<string, number> = {};
    let totalMarks = 0;
    marks.forEach((m) => {
      const val = Number(m.mark || m.cbtMark || 0);
      marksBySubject[m.subject?.name || 'General'] = val;
      totalMarks += val;
    });
    const avgScore = marks.length > 0 ? Math.round(totalMarks / marks.length) : 75;

    const aiRemark = await generateStudentAiCommentary({
      studentName: `${studentEnroll.student.firstName} ${studentEnroll.student.lastName}`,
      gender: studentEnroll.student.gender || 'student',
      averageScore: avgScore,
      attendanceRate: Math.round(attPct),
      marksBySubject,
    });

    return res.json({ success: true, remark: aiRemark });
  } catch (error: any) {
    console.error('[TEACHER] AI commentary error:', error);
    return res.status(500).json({ success: false, message: error?.message || 'Failed to generate AI commentary.' });
  }
}

/**
 * POST /api/teacher/commentary/batch-generate-ai
 */
export async function batchGenerateCommentaryAi(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId } = req.body;
  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  const isForm = await isFormTeacher(prisma, req.teacherId, classId, sectionId, req);
  if (!isForm) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: Only the Class Teacher can run batch AI commentary generation.',
    });
  }

  try {
    const sessionId = req.query.sessionId
      ? Number(req.query.sessionId)
      : await resolveActiveSessionForClass(prisma, req.branchId, Number(classId));

    const enrolls = await prisma.enroll.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
        isAlumni: 0,
        student: { active: true },
      },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            gender: true,
          },
        },
        class: { select: { name: true } },
      },
    });

    if (enrolls.length === 0) {
      return res.json({ success: true, commentaries: [] });
    }

    const studentIds = enrolls.map((e) => e.student.id);

    const [allMarks, { logs: allAttendance }] = await Promise.all([
      prisma.mark.findMany({
        where: { studentId: { in: studentIds }, sessionId, branchId: req.branchId },
        include: { subject: { select: { name: true } } },
      }),
      listSubmittedAttendance(prisma, {
        studentIds,
        sessionId,
        branchId: req.branchId,
      }),
    ]);
    const attendanceByStudent = summarizeSubmittedAttendanceByStudent(allAttendance);

    const studentPayloads = enrolls.map((e) => {
      const sMarks = allMarks
        .filter((m) => m.studentId === e.student.id)
        .map((m) => ({
          subjectName: m.subject?.name || 'General',
          score: Number(m.mark || m.cbtMark || 0),
        }));

      const attPct = attendanceByStudent.get(e.student.id)?.percentage ?? 100;

      return {
        studentId: e.student.id,
        studentName: `${e.student.firstName} ${e.student.lastName}`,
        gender: e.student.gender || 'student',
        className: e.class?.name || 'Class',
        marks: sMarks,
        attendancePercentage: attPct,
      };
    });

    const results = await generateBatchClassCommentary(studentPayloads);

    return res.json({ success: true, commentaries: results });
  } catch (error: any) {
    console.error('[TEACHER] Batch AI commentary error:', error);
    return res.status(500).json({ success: false, message: error?.message || 'Failed to batch generate AI commentary.' });
  }
}

/**
 * POST /api/teacher/commentary/batch-save
 */
export async function batchSaveCommentary(req: Request, res: Response): Promise<Response | void> {
  const { commentaries } = req.body;
  if (!Array.isArray(commentaries) || commentaries.length === 0) {
    return res.status(400).json({ success: false, message: 'commentaries array is required.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    for (const c of commentaries) {
      if (!c.studentId || c.remark === undefined) continue;

      const existing = await prisma.studentCommentary.findFirst({
        where: { studentId: Number(c.studentId), sessionId },
      });

      if (existing) {
        await prisma.studentCommentary.update({
          where: { id: existing.id },
          data: {
            remark: c.remark,
            isAiGenerated: c.isAiGenerated !== undefined ? c.isAiGenerated : existing.isAiGenerated,
            isEditedByHuman: c.isEditedByHuman !== undefined ? c.isEditedByHuman : true,
            status: c.status || existing.status,
          },
        });
      } else {
        const enroll = await prisma.enroll.findFirst({
          where: { studentId: Number(c.studentId), sessionId, branchId: req.branchId },
          select: { classId: true, sectionId: true },
        });

        await prisma.studentCommentary.create({
          data: {
            studentId: Number(c.studentId),
            classId: enroll?.classId || 1,
            sectionId: enroll?.sectionId || 1,
            sessionId,
            branchId: req.branchId,
            remark: c.remark,
            originalAiRemark: c.isAiGenerated ? c.remark : null,
            isAiGenerated: c.isAiGenerated || false,
            isEditedByHuman: c.isEditedByHuman || false,
            status: c.status || 'DRAFT',
          },
        });
      }
    }

    return res.json({ success: true, message: 'Batch commentary saved successfully.' });
  } catch (error) {
    console.error('[TEACHER] Batch save commentary error:', error);
    return res.status(500).json({ success: false, message: 'Failed to batch save commentary.' });
  }
}

/**
 * GET /api/teacher/report-cards
 */
export async function getReportCards(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, examId } = req.query;
  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  const isForm = await isFormTeacher(prisma, req.teacherId, Number(classId), Number(sectionId), req);
  if (!isForm) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: Only the Class Teacher can access the class Report Cards overview.',
    });
  }

  try {
    const sessionId = req.query.sessionId
      ? Number(req.query.sessionId)
      : await resolveActiveSessionForClass(prisma, req.branchId, Number(classId));

    const enrolls = await prisma.enroll.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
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
            photo: true,
            commentaries: {
              where: { sessionId },
              select: { status: true, remark: true },
            },
          },
        },
      },
      orderBy: { student: { lastName: 'asc' } },
    });

    const studentIds = enrolls.map((e) => e.student.id);

    const markWhere: any = {
      studentId: { in: studentIds },
      sessionId,
      branchId: req.branchId,
    };
    if (examId) markWhere.examId = Number(examId);

    const marks = await prisma.mark.findMany({
      where: markWhere,
      select: { studentId: true, mark: true, cbtMark: true },
    });

    const aggregates: Record<number, { sum: number; count: number }> = {};
    studentIds.forEach((id) => {
      aggregates[id] = { sum: 0, count: 0 };
    });

    marks.forEach((m) => {
      const val = Number(m.mark || m.cbtMark || 0);
      if (val > 0) {
        aggregates[m.studentId].sum += val;
        aggregates[m.studentId].count++;
      }
    });

    const reportCards = enrolls.map((e) => {
      const agg = aggregates[e.student.id];
      const avg = agg && agg.count > 0 ? Number((agg.sum / agg.count).toFixed(1)) : 0;
      const commentary = e.student.commentaries[0];

      return {
        studentId: e.student.id,
        firstName: e.student.firstName,
        lastName: e.student.lastName,
        registerNo: e.student.registerNo,
        photo: e.student.photo,
        averageScore: avg,
        commentaryStatus: commentary?.status || 'NOT_STARTED',
        hasCommentary: Boolean(commentary?.remark),
      };
    });

    return res.json({ success: true, reportCards });
  } catch (error) {
    console.error('[TEACHER] Report cards error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch report cards overview.' });
  }
}

/**
 * GET /api/teacher/gradebook/sheet
 */
export async function getGradebookSheet(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, examId, subjectId } = req.query;
  if (!classId || !sectionId || !examId) {
    return res.status(400).json({ success: false, message: 'classId, sectionId, and examId are required.' });
  }

  const hasAccess = await hasClassAccess(prisma, req.teacherId, Number(classId), Number(sectionId), req);
  if (!hasAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: You are not allocated to this class.',
    });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    // Fetch class, section and subject metadata
    const [classRecord, sectionRecord, subjectRecord] = await Promise.all([
      prisma.class.findUnique({ where: { id: Number(classId) }, select: { id: true, name: true } }),
      prisma.section.findUnique({ where: { id: Number(sectionId) }, select: { id: true, name: true } }),
      subjectId ? prisma.subject.findUnique({ where: { id: Number(subjectId) }, select: { id: true, name: true, subjectCode: true } }) : null,
    ]);

    let enrolls = await prisma.enroll.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        isAlumni: 0,
        student: { active: true },
        ...(req.branchId ? { branchId: req.branchId } : {}),
      },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
            photo: true,
          },
        },
      },
      orderBy: { student: { lastName: 'asc' } },
    });

    // Fallback: if 0 enrolled students in current session, resolve active session for this class
    if (enrolls.length === 0) {
      const targetSession = await resolveActiveSessionForClass(prisma, req.branchId, Number(classId));
      if (targetSession && targetSession !== sessionId) {
        enrolls = await prisma.enroll.findMany({
          where: {
            classId: Number(classId),
            sectionId: Number(sectionId),
            sessionId: targetSession,
            isAlumni: 0,
            student: { active: true },
            ...(req.branchId ? { branchId: req.branchId } : {}),
          },
          include: {
            student: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                registerNo: true,
                photo: true,
              },
            },
          },
          orderBy: { student: { lastName: 'asc' } },
        });
      }
    }

    if (enrolls.length === 0) {
      enrolls = await prisma.enroll.findMany({
        where: {
          classId: Number(classId),
          sectionId: Number(sectionId),
          isAlumni: 0,
          student: { active: true },
          ...(req.branchId ? { branchId: req.branchId } : {}),
        },
        include: {
          student: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              registerNo: true,
              photo: true,
            },
          },
        },
        orderBy: { student: { lastName: 'asc' } },
      });
    }

    // Exclude students who have since been promoted to higher classes
    if (req.branchId) {
      enrolls = await excludePromotedOutStudents(
        prisma,
        { branchId: req.branchId, sessionId, classId: Number(classId), sectionId: Number(sectionId) },
        enrolls
      );
    }

    // Deduplicate students
    const seen = new Set<number>();
    enrolls = enrolls.filter((e) => {
      if (seen.has(e.student.id)) return false;
      seen.add(e.student.id);
      return true;
    });

    let subjectAssigns = await prisma.subjectAssign.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        ...(req.branchId ? { branchId: req.branchId } : {}),
      },
      include: {
        subject: {
          select: { id: true, name: true, subjectCode: true },
        },
      },
    });

    if (subjectAssigns.length === 0) {
      subjectAssigns = await prisma.subjectAssign.findMany({
        where: {
          classId: Number(classId),
          sectionId: Number(sectionId),
        },
        include: {
          subject: {
            select: { id: true, name: true, subjectCode: true },
          },
        },
      });
      const seenSub = new Set<number>();
      subjectAssigns = subjectAssigns.filter((sa) => {
        if (seenSub.has(sa.subject.id)) return false;
        seenSub.add(sa.subject.id);
        return true;
      });
    }

    const studentIds = enrolls.map((e) => e.student.id);

    // Query online CBT exam submissions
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
              classId: Number(classId),
              ...(req.branchId ? { branchId: req.branchId } : {}),
            },
          },
          include: {
            onlineExam: {
              select: { id: true, title: true, subjectId: true, totalMarks: true },
            },
          },
          orderBy: { id: 'desc' },
        });
      } catch (cbtErr) {
        console.warn('[TEACHER_MARKS] Could not fetch CBT submissions for marks entry:', cbtErr);
        cbtSubmissions = [];
      }
    }

    const cbtSubmissionMap: Record<string, any> = {};
    cbtSubmissions.forEach((sub) => {
      const subKey = `${sub.studentId}_${sub.onlineExam?.subjectId}`;
      if (!cbtSubmissionMap[subKey]) {
        cbtSubmissionMap[subKey] = sub;
      }
    });

    const marks = await prisma.mark.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        examId: Number(examId),
        studentId: { in: studentIds },
      },
      select: {
        id: true,
        studentId: true,
        subjectId: true,
        mark: true,
        cbtMark: true,
        cbtSource: true,
        absent: true,
      },
    });

    const marksMap: Record<string, any> = {};
    marks.forEach((m) => {
      const key = `${m.studentId}_${m.subjectId}`;
      const cbtSub = cbtSubmissionMap[key];
      const hasCbtMark = m.cbtMark !== null && m.cbtMark !== undefined && m.cbtMark !== '';
      const cbtSubScore = cbtSub
        ? (cbtSub.totalMark !== null && cbtSub.totalMark !== undefined
            ? String(cbtSub.totalMark)
            : null)
        : null;
      const effectiveCbt = hasCbtMark ? m.cbtMark : cbtSubScore;

      marksMap[key] = {
        mark: m.mark,
        cbtMark: effectiveCbt,
        cbtSource: m.cbtSource || (cbtSub ? 'ONLINE_EXAM_SUBMISSION' : null),
        cbtExamTitle: cbtSub?.onlineExam?.title || null,
        absent: m.absent,
      };
    });

    // Also populate from CBT submissions if student doesn't have a mark record yet
    cbtSubmissions.forEach((sub) => {
      const key = `${sub.studentId}_${sub.onlineExam?.subjectId}`;
      if (!marksMap[key]) {
        const fallbackMark = sub.totalMark !== null && sub.totalMark !== undefined
          ? String(sub.totalMark)
          : (sub.score !== null && sub.score !== undefined ? String(sub.score) : null);
        marksMap[key] = {
          mark: null,
          cbtMark: fallbackMark,
          cbtSource: 'ONLINE_EXAM_SUBMISSION',
          cbtExamTitle: sub.onlineExam?.title || null,
          absent: '0',
        };
      }
    });

    const subjects = subjectAssigns.map((sa) => ({
      id: sa.subject.id,
      name: sa.subject.name,
      code: sa.subject.subjectCode,
    }));

    // Multi-subject matrix rows
    const rows = enrolls.map((e) => {
      const studentMarks: Record<number, any> = {};
      subjects.forEach((sub) => {
        const key = `${e.student.id}_${sub.id}`;
        studentMarks[sub.id] = marksMap[key] || { mark: null, cbtMark: null, absent: null };
      });

      return {
        studentId: e.student.id,
        firstName: e.student.firstName,
        lastName: e.student.lastName,
        registerNo: e.student.registerNo,
        photo: e.student.photo,
        marks: studentMarks,
      };
    });

    // Single/Selected subject structured sheet for interactive data entry columns
    const activeSubjectId = subjectId ? Number(subjectId) : (subjects[0]?.id || 0);
    const activeSubjectName = subjectRecord?.name || subjects.find((s) => s.id === activeSubjectId)?.name || 'Subject';

    const sheet = enrolls.map((e) => {
      const markEntry = marksMap[`${e.student.id}_${activeSubjectId}`];
      const parsed = parseMarkScore(markEntry?.mark, markEntry?.cbtMark);
      const isAbsent = markEntry?.absent === '1';
      const theory = parsed.examScore > 0 ? parsed.examScore : (parsed.hasValidScore ? parsed.total : null);
      const objective = parsed.testScore > 0 ? parsed.testScore : 0;
      const cumulative = isAbsent ? 0 : (parsed.hasValidScore ? parsed.total : 0);

      let grade = 'F';
      let remark = 'Fail';
      if (!isAbsent && parsed.hasValidScore) {
        if (cumulative >= 70) { grade = 'A'; remark = 'Excellent'; }
        else if (cumulative >= 60) { grade = 'B'; remark = 'Very Good'; }
        else if (cumulative >= 50) { grade = 'C'; remark = 'Credit'; }
        else if (cumulative >= 40) { grade = 'D'; remark = 'Pass'; }
        else { grade = 'F'; remark = 'Fail'; }
      }

      return {
        studentId: e.student.id,
        registerNo: e.student.registerNo || '',
        firstName: e.student.firstName,
        lastName: e.student.lastName,
        photo: e.student.photo,
        gender: '',
        className: classRecord?.name || 'Class',
        sectionName: sectionRecord?.name || 'Section',
        subjectId: activeSubjectId,
        subjectName: activeSubjectName,
        theoryMark: theory,
        objectiveMark: objective,
        cbtSource: markEntry?.cbtSource || null,
        absent: isAbsent,
        cumulative: isAbsent ? 'ABS' : cumulative,
        grade: isAbsent ? '-' : grade,
        remark: isAbsent ? 'Absent' : remark,
      };
    });

    return res.json({
      success: true,
      sheet,
      subjects,
      rows,
      meta: {
        className: classRecord?.name,
        sectionName: sectionRecord?.name,
        subjectName: activeSubjectName,
        activeSubjectId,
      },
    });
  } catch (error) {
    console.error('[TEACHER] Gradebook sheet error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve gradebook sheet.' });
  }
}

/**
 * POST /api/teacher/gradebook/save-single
 */
export async function saveSingleGrade(req: Request, res: Response): Promise<Response | void> {
  const { studentId, subjectId, examId, classId, sectionId } = req.body;
  const rawMark = req.body.mark !== undefined ? req.body.mark : req.body.theoryMark;
  const absent = req.body.absent;

  if (!studentId || !subjectId || !examId || !classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'Required identifiers missing.' });
  }

  const isAssigned = await isSubjectTeacher(prisma, req.teacherId, classId, sectionId, subjectId, req);
  if (!isAssigned) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: You are not assigned to record grades for this subject.',
    });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    const existing = await prisma.mark.findFirst({
      where: {
        studentId: Number(studentId),
        subjectId: Number(subjectId),
        examId: Number(examId),
        classId: Number(classId),
        sectionId: Number(sectionId),
      },
    });

    const markVal = rawMark !== undefined ? (rawMark !== null && rawMark !== '' ? String(rawMark) : null) : undefined;
    const absentVal = absent !== undefined ? (absent ? '1' : null) : undefined;

    let saved;
    if (existing) {
      saved = await prisma.mark.update({
        where: { id: existing.id },
        data: {
          mark: markVal !== undefined ? markVal : existing.mark,
          absent: absentVal !== undefined ? absentVal : existing.absent,
        },
      });
    } else {
      saved = await prisma.mark.create({
        data: {
          studentId: Number(studentId),
          subjectId: Number(subjectId),
          examId: Number(examId),
          classId: Number(classId),
          sectionId: Number(sectionId),
          mark: markVal !== undefined ? markVal : null,
          cbtMark: null,
          absent: absentVal !== undefined ? absentVal : null,
          sessionId: existing?.sessionId || sessionId,
          branchId: req.branchId || null,
        },
      });
    }

    await syncReportCardOnScoreSave(prisma, {
      branchId: req.branchId || 1,
      classId: Number(classId),
      sectionId: Number(sectionId),
      sessionId: existing?.sessionId || sessionId,
      studentIds: [Number(studentId)],
      publishedBy: req.userId,
    });

    return res.json({ success: true, mark: saved, reportCardUpdatedImmediately: true });
  } catch (error) {
    console.error('[TEACHER] Save single grade error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save grade cell.' });
  }
}

/**
 * POST /api/teacher/gradebook/batch-save
 */
export async function batchSaveGradebook(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, subjectId, examId, scores } = req.body;
  if (!classId || !sectionId || !subjectId || !examId || !Array.isArray(scores)) {
    return res.status(400).json({ success: false, message: 'Invalid batch score payload.' });
  }

  const isAssigned = await isSubjectTeacher(prisma, req.teacherId, classId, sectionId, subjectId, req);
  if (!isAssigned) {
    return res.status(403).json({
      success: false,
      message: 'Access denied: You are not assigned to record grades for this subject.',
    });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst({ select: { sessionId: true } });
    const sessionId = globalSetting?.sessionId || 5;

    const items = scores
      .filter((item: any) => Boolean(item?.studentId))
      .map((item: any) => {
        const rawMark = item.theoryMark !== undefined ? item.theoryMark : item.mark;
        const markVal = rawMark !== undefined ? (rawMark !== null && rawMark !== '' ? String(rawMark) : null) : null;
        const absentVal = item.absent ? '1' : null;
        return {
          studentId: Number(item.studentId),
          mark: markVal,
          absent: absentVal,
        };
      });

    const count = await bulkSaveMarksBatch(prisma, {
      findWhere: {
        subjectId: Number(subjectId),
        examId: Number(examId),
        classId: Number(classId),
        sectionId: Number(sectionId),
      },
      branchId: req.branchId || null,
      classId: Number(classId),
      sectionId: Number(sectionId),
      subjectId: Number(subjectId),
      examId: Number(examId),
      sessionId,
      items,
    });

    await syncReportCardOnScoreSave(prisma, {
      branchId: req.branchId || 1,
      classId: Number(classId),
      sectionId: Number(sectionId),
      sessionId,
      studentIds: items.map((i) => i.studentId),
      publishedBy: req.userId,
    });

    return res.json({
      success: true,
      count,
      reportCardUpdatedImmediately: true,
      message: `Successfully updated ${count} student scores. Report cards updated immediately.`,
    });
  } catch (error) {
    console.error('[TEACHER] Batch save gradebook error:', error);
    return res.status(500).json({ success: false, message: 'Failed to batch save grades.' });
  }
}

/**
 * POST /api/teacher/gradebook/csv-upload
 */
export async function uploadGradebookCsv(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, examId, csvData } = req.body;
  if (!classId || !sectionId || !examId || !Array.isArray(csvData)) {
    return res.status(400).json({ success: false, message: 'Invalid payload.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    let savedCount = 0;
    for (const row of csvData) {
      if (!row.studentId || !row.subjectId) continue;

      const existing = await prisma.mark.findFirst({
        where: {
          studentId: Number(row.studentId),
          subjectId: Number(row.subjectId),
          examId: Number(examId),
          classId: Number(classId),
          sectionId: Number(sectionId),
          sessionId,
          branchId: req.branchId,
        },
      });

      if (existing) {
        await prisma.mark.update({
          where: { id: existing.id },
          data: {
            mark: row.mark !== undefined ? (row.mark !== null ? String(row.mark) : null) : existing.mark,
            absent: row.absent ? '1' : null,
          },
        });
      } else {
        await prisma.mark.create({
          data: {
            studentId: Number(row.studentId),
            subjectId: Number(row.subjectId),
            examId: Number(examId),
            classId: Number(classId),
            sectionId: Number(sectionId),
            mark: row.mark !== undefined && row.mark !== null ? String(row.mark) : null,
            cbtMark: null,
            absent: row.absent ? '1' : null,
            sessionId,
            branchId: req.branchId,
          },
        });
      }
      savedCount++;
    }

    return res.json({ success: true, message: `Successfully processed ${savedCount} score records from CSV.` });
  } catch (error) {
    console.error('[TEACHER] CSV upload error:', error);
    return res.status(500).json({ success: false, message: 'Failed to process CSV grade sheet.' });
  }
}

/**
 * GET /api/teacher/report-cards/export-pdf
 */
export async function exportReportCardPdf(req: Request, res: Response): Promise<Response | void> {
  const { studentId, examId, rankingType = 'full', rankingLimit = 3, stage: reqStage, colorMode: rawColorMode } = req.query as any;
  const requestedColorMode: 'color' | 'grayscale' | undefined =
    typeof rawColorMode === 'string' && ['grayscale', 'bw', 'b&w', 'monochrome', 'toner-saver'].includes(rawColorMode.trim().toLowerCase())
      ? 'grayscale'
      : typeof rawColorMode === 'string' && rawColorMode.trim().toLowerCase() === 'color'
        ? 'color'
        : undefined;
  if (!studentId) {
    return res.status(400).json({ success: false, message: 'studentId is required.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = req.query.sessionId ? Number(req.query.sessionId) : (globalSetting?.sessionId || 5);

    const [student, schoolYear] = await Promise.all([
      prisma.student.findUnique({
        where: { id: Number(studentId) },
        include: {
          branch: { select: { name: true, code: true } },
        },
      }),
      prisma.schoolYear.findUnique({
        where: { id: sessionId },
      }),
    ]);

    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }

    const enroll = await prisma.enroll.findFirst({
      where: { studentId: Number(studentId), sessionId, branchId: req.branchId },
      include: {
        class: { select: { id: true, name: true, isEcd: true } },
        section: { select: { id: true, name: true } },
      },
    });

    if (!enroll) {
      return res.status(404).json({ success: false, message: 'Student not enrolled in active session.' });
    }

    const [schoolBranding, attendanceMap, dbMatrix, gradingScale] = await Promise.all([
      resolveSchoolReportBranding(prisma, req.branchId || student.branchId, {
        classId: enroll.classId,
        sectionId: enroll.sectionId,
        sessionId,
      }),
      computeStudentAttendanceMap(prisma, {
        classId: enroll.classId,
        sectionId: enroll.sectionId,
        sessionId,
        branchId: req.branchId || student.branchId,
        studentIds: [Number(studentId)],
      }),
      resolveClassEvaluationMatrix(prisma, req.branchId || student.branchId, enroll.classId),
      resolveGradingScale(prisma, req.branchId || student.branchId, enroll.classId),
    ]);

    const att = attendanceMap.get(Number(studentId)) || { present: 0, absent: 0, late: 0, totalDays: 0 };

    if (enroll.class?.isEcd) {
      const assessment = await prisma.montessoriAssessment.findFirst({
        where: {
          studentId: Number(studentId),
          classId: enroll.classId,
          sectionId: enroll.sectionId,
          sessionId,
          branchId: req.branchId,
          ...(examId ? { examId: Number(examId) } : {}),
        },
        include: { exam: { select: { name: true, resumptionDate: true } } },
      });

      const pdfBuffer = await generateMontessoriReportCardPdf({
        schoolName: schoolBranding.schoolName || student.branch?.name || 'Ugbekun Schools',
        branchCode: schoolBranding.branchCode || student.branch?.code || 'GEN',
        studentName: `${student.lastName}, ${student.firstName}`,
        registerNo: student.registerNo,
        className: enroll.class.name,
        sectionName: enroll.section?.name || 'N/A',
        sessionName: schoolYear?.schoolYear || schoolBranding.academicSession || 'N/A',
        examName: assessment?.exam?.name || 'Term Evaluation',
        assessment: assessment || {},
        resumptionDate: assessment?.exam?.resumptionDate || schoolBranding.resumptionDate || null,
        nextTermFees: schoolBranding.nextTermFees || null,
        formTeacherName: schoolBranding.classTeacherName || 'Class Teacher',
        photo: student.photo || null,
        gender: student.gender || null,
        birthday: student.birthday || null,
        attendanceSummary: att,
        schoolBranding,
        colorMode: requestedColorMode,
      });

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="montessori_${student.registerNo}.pdf"`);
      return res.send(pdfBuffer);
    }

    const numericExamId = examId && !isNaN(Number(examId)) ? Number(examId) : null;
    let studentMarks = await prisma.mark.findMany({
      where: {
        studentId: Number(studentId),
        sessionId,
        ...(req.branchId ? { branchId: req.branchId } : {}),
        ...(numericExamId ? { examId: numericExamId } : {}),
      },
      include: {
        subject: { select: { id: true, name: true, subjectCode: true } },
        exam: { select: { id: true, name: true, examCategory: true, resumptionDate: true } },
      },
      orderBy: { id: 'desc' },
    });

    if (studentMarks.length === 0 && numericExamId) {
      studentMarks = await prisma.mark.findMany({
        where: {
          studentId: Number(studentId),
          sessionId,
          ...(req.branchId ? { branchId: req.branchId } : {}),
        },
        include: {
          subject: { select: { id: true, name: true, subjectCode: true } },
          exam: { select: { id: true, name: true, examCategory: true, resumptionDate: true } },
        },
        orderBy: { id: 'desc' },
      });
    }

    const consolidatedStudentMarks = consolidateMarksByStudentAndSubject(studentMarks, dbMatrix);

    // Determine effective stage from query or selected exam category in DB
    let effectiveStage = reqStage ? String(reqStage).toUpperCase() : 'FULL';
    if (!reqStage && studentMarks[0]?.exam) {
      const exCat = String(studentMarks[0].exam.examCategory || '').toUpperCase();
      const exName = String(studentMarks[0].exam.name || '');
      if (exCat === 'CA' || (/^(ca|c\.a|continuous assessment|mid[\s-]*term)/i.test(exName) && !/exam/i.test(exName))) {
        effectiveStage = 'COMBINED_CA';
      }
    }

    const { activeStage, activeColumns, activeMaxMarks, isCaOnlyStage } = resolveEffectiveMatrixStageForMarks(
      dbMatrix,
      effectiveStage,
      consolidatedStudentMarks
    );

    const subjectIds = Array.from(new Set(consolidatedStudentMarks.map((m) => m.subjectId)));
    const rawClassMarks = subjectIds.length > 0
      ? await prisma.mark.findMany({
          where: {
            classId: enroll.classId,
            ...(enroll.sectionId ? { sectionId: enroll.sectionId } : {}),
            sessionId,
            ...(req.branchId ? { branchId: req.branchId } : {}),
            subjectId: { in: subjectIds },
            ...(numericExamId ? { examId: numericExamId } : {}),
            student: { active: true },
          },
          include: {
            exam: { select: { id: true, name: true, termId: true } },
          },
        })
      : [];
    const consolidatedClassMarks = consolidateMarksByStudentAndSubject(rawClassMarks, dbMatrix);
    const classAverageMap: Record<string, { sum: number; count: number }> = {};
    consolidatedClassMarks.forEach((m) => {
      const mapped = mapStudentMarkToMatrix(m, dbMatrix, activeStage);
      if (mapped.hasValidScore) {
        const key = String(m.subjectId);
        if (!classAverageMap[key]) classAverageMap[key] = { sum: 0, count: 0 };
        classAverageMap[key].sum += mapped.stageTotal;
        classAverageMap[key].count += 1;
      }
    });

    const [commentaryRecord, montAssessment] = await Promise.all([
      prisma.studentCommentary.findFirst({
        where: { studentId: Number(studentId), sessionId },
        select: { remark: true, reviewNotes: true },
      }),
      prisma.montessoriAssessment.findFirst({
        where: { studentId: Number(studentId), sessionId },
        orderBy: { id: 'desc' },
      }),
    ]);

    let totalPercentageSum = 0;
    let totalScoreSum = 0;
    let totalMaxSum = 0;
    let marksCount = 0;

    const reportCard = consolidatedStudentMarks.flatMap((m) => {
      const mapped = mapStudentMarkToMatrix(m, dbMatrix, activeStage);
      const isAbsent = m.absent === '1' || m.absent === 'true';
      if (!mapped.hasValidScore && !isAbsent) return [];
      const rowMaxMarks = mapped.effectiveMaxMarks || activeMaxMarks;
      if (mapped.hasValidScore) {
        totalPercentageSum += mapped.normalizedPercentage;
        totalScoreSum += mapped.stageTotal;
        totalMaxSum += rowMaxMarks;
        marksCount++;
      }
      const gradeRes = calculateGradeFromRanges(mapped.normalizedPercentage, gradingScale.ranges);

      const avgData = classAverageMap[String(m.subjectId)];
      const classAverage =
        avgData && avgData.count > 0
          ? Number((avgData.sum / avgData.count).toFixed(1))
          : mapped.stageTotal;

      return [{
        id: m.id,
        subjectId: m.subjectId,
        examName: m.exam.name,
        subjectName: m.subject.name,
        subjectCode: m.subject.subjectCode,
        componentScores: mapped.componentScores,
        cbtMark: mapped.caTotal > 0 ? String(mapped.caTotal) : null,
        theoryMark: isCaOnlyStage ? null : (mapped.examTotal > 0 ? String(mapped.examTotal) : null),
        mark: mapped.hasValidScore ? String(mapped.stageTotal) : null,
        stageScore: mapped.stageTotal,
        maxMarks: rowMaxMarks,
        grade: gradeRes.grade,
        remark: gradeRes.remark,
        absent: isAbsent,
        classAverage,
      }];
    });

    const overallAverage =
      marksCount > 0 && totalMaxSum > 0
        ? Number(((totalScoreSum / totalMaxSum) * 100).toFixed(1))
        : marksCount > 0
          ? Number((totalPercentageSum / marksCount).toFixed(1))
          : 0;

    const pdfBuffer = await generateReportCardPdf({
      schoolName: schoolBranding.schoolName || student.branch?.name || 'Ugbekun Schools',
      branchCode: schoolBranding.branchCode || student.branch?.code || 'GEN',
      colorMode: requestedColorMode,
      studentName: `${student.lastName}, ${student.firstName}`,
      registerNo: student.registerNo,
      className: enroll.class.name,
      sectionName: enroll.section?.name || 'N/A',
      sessionName: schoolYear?.schoolYear || schoolBranding.academicSession || 'N/A',
      reportCard,
      assessmentComponents: activeColumns,
      maxTotal: activeMaxMarks,
      stage: activeStage,
      isMidTerm: isCaOnlyStage && activeStage !== 'COMBINED_CA',
      overallAverage,
      commentary: commentaryRecord?.remark || '',
      teacherComment: commentaryRecord?.remark || '',
      principalComment: commentaryRecord?.reviewNotes || '',
      rank: isCaOnlyStage || schoolBranding.showPosition === false ? null : 1,
      totalClassStudents: 1,
      rankingType: schoolBranding.showPosition === false ? 'hidden' : (schoolBranding.rankingType || rankingType),
      rankingLimit: Number(schoolBranding.rankingLimit || rankingLimit),
      showPosition: schoolBranding.showPosition !== false,
      resumptionDate: studentMarks[0]?.exam?.resumptionDate || schoolBranding.resumptionDate || null,
      nextTermFees: schoolBranding.nextTermFees || null,
      formTeacherName: schoolBranding.classTeacherName || 'Class Teacher',
      gradingRanges: gradingScale.ranges,
      photo: student.photo || null,
      gender: student.gender || null,
      birthday: student.birthday || null,
      attendance: att,
      attendanceSummary: att,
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
      schoolBranding,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="report_card_${student.registerNo}.pdf"`);
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[TEACHER] Export PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate PDF report card.' });
  }
}

/**
 * GET /api/teacher/report-cards/export-batch-pdf
 */
export async function exportBatchReportCardsPdf(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, examId, stage: reqStage, colorMode: rawColorMode } = req.query as any;
  const requestedColorMode: 'color' | 'grayscale' | undefined =
    typeof rawColorMode === 'string' && ['grayscale', 'bw', 'b&w', 'monochrome', 'toner-saver'].includes(rawColorMode.trim().toLowerCase())
      ? 'grayscale'
      : typeof rawColorMode === 'string' && rawColorMode.trim().toLowerCase() === 'color'
        ? 'color'
        : undefined;
  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = req.query.sessionId ? Number(req.query.sessionId) : (globalSetting?.sessionId || 5);

    const [enrolls, schoolYear, branch, schoolBranding, dbMatrix] = await Promise.all([
      prisma.enroll.findMany({
        where: {
          classId: Number(classId),
          sectionId: Number(sectionId),
          sessionId,
          branchId: req.branchId,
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
              photo: true,
              gender: true,
              birthday: true,
              commentaries: { where: { sessionId }, select: { remark: true, reviewNotes: true } },
            },
          },
          class: { select: { name: true } },
          section: { select: { name: true } },
        },
        orderBy: { student: { lastName: 'asc' } },
      }),
      prisma.schoolYear.findUnique({ where: { id: sessionId } }),
      prisma.branch.findUnique({ where: { id: req.branchId }, select: { name: true, code: true } }),
      resolveSchoolReportBranding(prisma, req.branchId, {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
      }),
      resolveClassEvaluationMatrix(prisma, req.branchId, Number(classId)),
    ]);

    if (enrolls.length === 0) {
      return res.status(404).json({ success: false, message: 'No enrolled students found in class.' });
    }

    const studentIds = enrolls.map((e) => e.student.id);
    const [attendanceMap, gradingScale, montessoriRows, allClassMarks] = await Promise.all([
      computeStudentAttendanceMap(prisma, {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
        studentIds,
      }),
      resolveGradingScale(prisma, req.branchId, Number(classId)),
      prisma.montessoriAssessment.findMany({
        where: { studentId: { in: studentIds }, sessionId },
      }),
      prisma.mark.findMany({
        where: {
          studentId: { in: studentIds },
          sessionId,
          branchId: req.branchId,
          ...(examId ? { examId: Number(examId) } : {}),
        },
        include: {
          subject: { select: { name: true, subjectCode: true } },
          exam: { select: { name: true, resumptionDate: true, termId: true } },
        },
      }),
    ]);

    const consolidatedAllMarks = consolidateMarksByStudentAndSubject(allClassMarks, dbMatrix);
    const classStageScope = resolveEffectiveMatrixStageForMarks(
      dbMatrix,
      reqStage ? String(reqStage) : 'FULL',
      consolidatedAllMarks
    );
    const effStage = classStageScope.activeStage;
    const effColumns = classStageScope.activeColumns;
    const effMaxMarks = classStageScope.activeMaxMarks;
    const effIsCaOnly = classStageScope.isCaOnlyStage;

    const batchClassAvgMap: Record<string, { sum: number; count: number }> = {};
    const marksByStudentMap = new Map<number, any[]>();
    for (const m of consolidatedAllMarks) {
      const list = marksByStudentMap.get(m.studentId) || [];
      list.push(m);
      marksByStudentMap.set(m.studentId, list);

      const mapped = mapStudentMarkToMatrix(m, dbMatrix, effStage);
      if (mapped.hasValidScore) {
        const key = String(m.subjectId);
        if (!batchClassAvgMap[key]) batchClassAvgMap[key] = { sum: 0, count: 0 };
        batchClassAvgMap[key].sum += mapped.stageTotal;
        batchClassAvgMap[key].count += 1;
      }
    }

    const montMap = new Map<number, any>();
    montessoriRows.forEach((m) => montMap.set(m.studentId, m));

    const studentCards = [];
    for (const e of enrolls) {
      const marks = marksByStudentMap.get(e.student.id) || [];

      let pctSum = 0;
      let totalScoreSum = 0;
      let totalMaxSum = 0;
      let validCount = 0;
      const rc = marks.map((m) => {
        const mapped = mapStudentMarkToMatrix(m, dbMatrix, effStage);
        const rowMaxMarks = mapped.effectiveMaxMarks || effMaxMarks;
        if (mapped.hasValidScore) {
          pctSum += mapped.normalizedPercentage;
          totalScoreSum += mapped.stageTotal;
          totalMaxSum += rowMaxMarks;
          validCount++;
        }
        const avgEntry = batchClassAvgMap[String(m.subjectId)];
        const subjectClassAvg =
          avgEntry && avgEntry.count > 0
            ? Number((avgEntry.sum / avgEntry.count).toFixed(1))
            : mapped.stageTotal;
        const gradeRes = calculateGradeFromRanges(mapped.normalizedPercentage, gradingScale.ranges);
        return {
          id: m.id,
          subjectId: m.subjectId,
          examName: m.exam.name,
          subjectName: m.subject.name,
          subjectCode: m.subject.subjectCode,
          componentScores: mapped.componentScores,
          cbtMark: mapped.caTotal > 0 ? String(mapped.caTotal) : null,
          theoryMark: effIsCaOnly ? null : (mapped.examTotal > 0 ? String(mapped.examTotal) : null),
          mark: mapped.hasValidScore ? String(mapped.stageTotal) : null,
          stageScore: mapped.stageTotal,
          maxMarks: rowMaxMarks,
          grade: gradeRes.grade,
          remark: gradeRes.remark,
          absent: m.absent === '1' || m.absent === 'true',
          classAverage: subjectClassAvg,
        };
      });

      const avg =
        validCount > 0 && totalMaxSum > 0
          ? Number(((totalScoreSum / totalMaxSum) * 100).toFixed(1))
          : validCount > 0
            ? Number((pctSum / validCount).toFixed(1))
            : 0;
      const att = attendanceMap.get(e.student.id) || { present: 0, absent: 0, late: 0, totalDays: 0 };
      const mont = montMap.get(e.student.id);

      studentCards.push({
        studentName: `${e.student.lastName}, ${e.student.firstName}`,
        registerNo: e.student.registerNo,
        className: e.class.name,
        sectionName: e.section?.name || 'N/A',
        sessionName: schoolYear?.schoolYear || schoolBranding.academicSession || 'N/A',
        reportCard: rc,
        assessmentComponents: effColumns,
        maxTotal: effMaxMarks,
        stage: effStage,
        isMidTerm: effIsCaOnly && effStage !== 'COMBINED_CA',
        overallAverage: avg,
        commentary: e.student.commentaries[0]?.remark || '',
        teacherComment: e.student.commentaries[0]?.remark || '',
        principalComment: e.student.commentaries[0]?.reviewNotes || '',
        rank: effIsCaOnly || schoolBranding.showPosition === false ? null : 1,
        totalClassStudents: enrolls.length,
        rankingType: schoolBranding.showPosition === false ? 'hidden' : (schoolBranding.rankingType || 'full'),
        rankingLimit: Number(schoolBranding.rankingLimit || 3),
        showPosition: schoolBranding.showPosition !== false,
        resumptionDate: marks[0]?.exam?.resumptionDate || schoolBranding.resumptionDate || null,
        nextTermFees: schoolBranding.nextTermFees || null,
        formTeacherName: schoolBranding.classTeacherName || 'Class Teacher',
        gradingRanges: gradingScale.ranges,
        photo: e.student.photo || null,
        gender: e.student.gender || null,
        birthday: e.student.birthday || null,
        attendance: att,
        attendanceSummary: att,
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
        schoolBranding,
      });
    }

    const pdfBuffer = await generateBatchClassReportCardsPdf({
      schoolName: schoolBranding.schoolName || branch?.name || 'Ugbekun Schools',
      branchCode: schoolBranding.branchCode || branch?.code || 'GEN',
      schoolBranding,
      colorMode: requestedColorMode,
      students: studentCards,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="batch_report_cards_${classId}_${sectionId}.pdf"`);
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[TEACHER] Batch export PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate batch PDF report cards.' });
  }
}

/**
 * GET /api/teacher/montessori/sheet
 */
export async function getMontessoriSheet(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, examId } = req.query;
  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  try {
    const sessionId = req.query.sessionId
      ? Number(req.query.sessionId)
      : await resolveActiveSessionForClass(prisma, req.branchId, Number(classId));

    const enrolls = await prisma.enroll.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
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
            photo: true,
          },
        },
      },
      orderBy: { student: { lastName: 'asc' } },
    });

    const studentIds = enrolls.map((e) => e.student.id);

    const assessments = await prisma.montessoriAssessment.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
        studentId: { in: studentIds },
        ...(examId ? { examId: Number(examId) } : {}),
      },
    });

    const assessMap: Record<number, any> = {};
    assessments.forEach((a) => {
      assessMap[a.studentId] = a;
    });

    const rows = enrolls.map((e) => ({
      studentId: e.student.id,
      firstName: e.student.firstName,
      lastName: e.student.lastName,
      registerNo: e.student.registerNo,
      photo: e.student.photo,
      assessment: assessMap[e.student.id] || null,
    }));

    return res.json({ success: true, rows });
  } catch (error) {
    console.error('[TEACHER] Montessori sheet error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve Montessori sheet.' });
  }
}

/**
 * POST /api/teacher/montessori/save-single
 */
export async function saveSingleMontessori(req: Request, res: Response): Promise<Response | void> {
  const {
    studentId,
    classId,
    sectionId,
    examId,
    writingMastery,
    drawingCapability,
    physicalCoordination,
    motorSkillProgression,
    generalPunctuality,
    peerRespect,
    aestheticNeatness,
    activeGroupParticipation,
    narrativeComment,
  } = req.body;

  if (!studentId || !classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'studentId, classId, and sectionId are required.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    const existing = await prisma.montessoriAssessment.findFirst({
      where: {
        studentId: Number(studentId),
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
        ...(examId ? { examId: Number(examId) } : {}),
      },
    });

    let saved;
    if (existing) {
      saved = await prisma.montessoriAssessment.update({
        where: { id: existing.id },
        data: {
          writingMastery,
          drawingCapability,
          physicalCoordination,
          motorSkillProgression,
          generalPunctuality,
          peerRespect,
          aestheticNeatness,
          activeGroupParticipation,
          narrativeComment,
        },
      });
    } else {
      saved = await prisma.montessoriAssessment.create({
        data: {
          studentId: Number(studentId),
          classId: Number(classId),
          sectionId: Number(sectionId),
          examId: examId ? Number(examId) : null,
          sessionId,
          branchId: req.branchId,
          writingMastery,
          drawingCapability,
          physicalCoordination,
          motorSkillProgression,
          generalPunctuality,
          peerRespect,
          aestheticNeatness,
          activeGroupParticipation,
          narrativeComment,
        },
      });
    }

    return res.json({ success: true, message: 'Montessori assessment saved.', assessment: saved });
  } catch (error) {
    console.error('[TEACHER] Save Montessori error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save Montessori assessment.' });
  }
}

/**
 * POST /api/teacher/grades/scan
 */
export async function scanGrades(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, subjectId, examId } = req.body;
  if (!classId || !sectionId || !subjectId || !examId || !req.file) {
    return res.status(400).json({ success: false, message: 'All fields and score sheet image are required.' });
  }

  try {
    const sessionId = req.query.sessionId
      ? Number(req.query.sessionId)
      : await resolveActiveSessionForClass(prisma, req.branchId, Number(classId));

    const enrolls = await prisma.enroll.findMany({
      where: {
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: req.branchId,
        isAlumni: 0,
        student: { active: true },
      },
      include: {
        student: { select: { id: true, firstName: true, lastName: true, registerNo: true } },
      },
    });

    const parsedData = enrolls.map((e) => ({
      rawText: `${e.student.lastName} ${e.student.firstName}`,
      matchedStudentId: e.student.id,
      matchedStudentName: `${e.student.lastName} ${e.student.firstName}`,
      extractedMark: null,
      confidence: 0.85,
    }));

    const scanRecord = await prisma.scoreSheetScan.create({
      data: {
        teacherId: req.teacherId,
        branchId: req.branchId,
        classId: Number(classId),
        sectionId: Number(sectionId),
        subjectId: Number(subjectId),
        examId: Number(examId),
        fileName: req.file.originalname || 'scan.jpg',
        fileUrl: `/uploads/${req.file.filename || 'scan.jpg'}`,
        status: 'PARSED',
        parsedData,
      },
    });

    return res.json({ success: true, scanId: scanRecord.id, parsedRows: parsedData });
  } catch (error: any) {
    console.error('[TEACHER] OCR scan error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to parse score sheet image.' });
  }
}

/**
 * GET /api/teacher/grades/scan/:id
 */
export async function getScanRecord(req: Request, res: Response): Promise<Response | void> {
  try {
    const scan = await prisma.scoreSheetScan.findUnique({
      where: { id: Number(req.params.id) },
    });
    if (!scan) {
      return res.status(404).json({ success: false, message: 'Scan record not found.' });
    }
    return res.json({ success: true, scan });
  } catch (error) {
    console.error('[TEACHER] Get scan record error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve scan record.' });
  }
}

/**
 * POST /api/teacher/grades/scan/:id/commit
 */
export async function commitScanRecord(req: Request, res: Response): Promise<Response | void> {
  const { verifiedData } = req.body;
  if (!Array.isArray(verifiedData)) {
    return res.status(400).json({ success: false, message: 'verifiedData array is required.' });
  }

  try {
    const scan = await prisma.scoreSheetScan.findUnique({
      where: { id: Number(req.params.id) },
    });
    if (!scan) {
      return res.status(404).json({ success: false, message: 'Scan record not found.' });
    }

    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;

    await prisma.$transaction(async (tx) => {
      for (const row of verifiedData) {
        if (!row.matchedStudentId) continue;
        const scoreVal = row.extractedMark !== null && row.extractedMark !== undefined ? String(row.extractedMark) : null;

        const existingMark = await tx.mark.findFirst({
          where: {
            studentId: Number(row.matchedStudentId),
            subjectId: scan.subjectId,
            classId: scan.classId,
            sectionId: scan.sectionId,
            examId: scan.examId,
            sessionId,
          },
        });

        if (existingMark) {
          await tx.mark.update({
            where: { id: existingMark.id },
            data: {
              mark: scoreVal,
              absent: scoreVal === null ? 'true' : 'false',
            },
          });
        } else {
          await tx.mark.create({
            data: {
              studentId: Number(row.matchedStudentId),
              subjectId: scan.subjectId,
              classId: scan.classId,
              sectionId: scan.sectionId,
              examId: scan.examId,
              mark: scoreVal,
              absent: scoreVal === null ? 'true' : 'false',
              sessionId,
              branchId: scan.branchId,
            },
          });
        }
      }

      await tx.scoreSheetScan.update({
        where: { id: scan.id },
        data: {
          status: 'COMMITTED',
          parsedData: verifiedData,
        },
      });
    });

    return res.json({ success: true, message: 'Scores successfully committed to the production gradebook.' });
  } catch (error) {
    console.error('[TEACHER] Commit scan error:', error);
    return res.status(500).json({ success: false, message: 'Transaction failed: Could not commit marks.' });
  }
}

/**
 * POST /api/teacher/lesson-plan/generate
 */
export async function generateLessonPlan(req: Request, res: Response): Promise<Response | void> {
  try {
    let classId = Number(req.body?.classId || 0) || null;
    let subjectId = Number(req.body?.subjectId || 0) || null;
    const coreTopic = String(req.body?.coreTopic || req.body?.topic || '').trim();
    if (!coreTopic) {
      return res.status(400).json({ success: false, message: 'A lesson topic is required.' });
    }

    if (!classId && req.body?.className) {
      const found = await prisma.class.findFirst({
        where: { name: { equals: String(req.body.className), mode: 'insensitive' }, ...(req.branchId ? { branchId: req.branchId } : {}) },
        select: { id: true, name: true },
      });
      classId = found?.id || null;
    }
    if (!subjectId && req.body?.subjectName) {
      const found = await prisma.subject.findFirst({
        where: { name: { equals: String(req.body.subjectName), mode: 'insensitive' }, ...(req.branchId ? { branchId: req.branchId } : {}) },
        select: { id: true, name: true },
      });
      subjectId = found?.id || null;
    }

    const classObj = classId
      ? await prisma.class.findUnique({ where: { id: classId }, select: { id: true, name: true } })
      : null;
    const subjectObj = subjectId
      ? await prisma.subject.findUnique({ where: { id: subjectId }, select: { id: true, name: true } })
      : null;

    const extracted = await extractLessonSourceMaterial(req.body?.uploads || [], req.body?.sourceMaterial || req.body?.pastedText);
    const instruction = String(req.body?.instruction || req.body?.aiInstruction || '').trim();

    const result = await generatePedagogicalLessonPlan({
      subjectName: subjectObj?.name || String(req.body?.subjectName || 'General Studies'),
      className: classObj?.name || String(req.body?.className || 'Primary'),
      topic: coreTopic,
      subTopic: req.body.subTopic || '',
      duration: req.body.duration || '45 Minutes',
      weekNo: req.body.weekNo || 'Week 3',
      instruction,
      sourceMaterial: extracted.text,
    });

    const draft = {
      objectives: result.educationalObjectives,
      materials: result.materialLists,
      teachingGuide: result.teachingGuide,
      assessments: result.assessmentCriteria,
      assignments: result.classAssignments,
      entryBehavior: result.entryBehavior,
      coreTopic: result.coreTopic,
      sourceMaterial: extracted.text,
      sourceFileName: extracted.fileName,
      aiInstruction: instruction,
    };

    return res.json({
      success: true,
      draft,
      lessonPlan: {
        educationalObjectives: draft.objectives,
        materialLists: draft.materials,
        teachingGuide: draft.teachingGuide,
        assessmentCriteria: draft.assessments,
        classAssignments: draft.assignments,
        entryBehavior: draft.entryBehavior,
        coreTopic: draft.coreTopic,
      },
    });
  } catch (error) {
    console.error('[TEACHER] AI Lesson Plan Generation Error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate AI lesson plan draft.' });
  }
}

/**
 * GET /api/teacher/lesson-plan
 */
export async function getLessonPlans(req: Request, res: Response): Promise<Response | void> {
  try {
    const plans = await prisma.lessonPlan.findMany({
      where: { teacherId: req.teacherId },
      include: {
        class: { select: { name: true } },
        subject: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return res.json({ success: true, plans });
  } catch (error) {
    console.error('[TEACHER] Fetch lesson plans error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch lesson plans.' });
  }
}

/**
 * POST /api/teacher/lesson-plan
 */
export async function createLessonPlan(req: Request, res: Response): Promise<Response | void> {
  const body = req.body || {};
  const classId = Number(body.classId);
  const subjectId = Number(body.subjectId);
  const coreTopic = String(body.coreTopic || '').trim();
  if (!classId || !subjectId || !coreTopic) {
    return res.status(400).json({ success: false, message: 'Required fields missing.' });
  }

  const requested = String(body.status || 'DRAFT').toUpperCase();
  const status =
    requested === 'PENDING_APPROVAL' || requested === 'PUBLISHED'
      ? 'PENDING_APPROVAL'
      : 'DRAFT';

  try {
    const plan = await prisma.lessonPlan.create({
      data: {
        teacherId: req.teacherId,
        classId,
        subjectId,
        coreTopic,
        educationalObjectives: body.objectives ?? body.educationalObjectives ?? null,
        materialLists: body.materials ?? body.materialLists ?? null,
        teachingGuide: body.teachingGuide || null,
        assessmentCriteria: body.assessments ?? body.assessmentCriteria ?? null,
        classAssignments: body.assignments ?? body.classAssignments ?? null,
        entryBehavior: body.entryBehavior || null,
        aiInstruction: body.instruction ?? body.aiInstruction ?? null,
        sourceMaterial: body.sourceMaterial || null,
        sourceFileName: body.sourceFileName || null,
        subTopic: body.subTopic || null,
        duration: body.duration || null,
        weekNo: body.weekNo || null,
        status,
      },
      include: {
        class: { select: { name: true } },
        subject: { select: { name: true } },
      },
    });

    return res.json({
      success: true,
      message: status === 'PENDING_APPROVAL' ? 'Lesson note saved for supervisor approval.' : 'Lesson note saved as a draft. It is not an official school record yet.',
      plan,
    });
  } catch (error) {
    console.error('[TEACHER] Save lesson plan error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save lesson plan.' });
  }
}

/**
 * PUT /api/teacher/lesson-plan/:id
 */
export async function updateLessonPlan(req: Request, res: Response): Promise<Response | void> {
  const body = req.body || {};
  try {
    const plan = await prisma.lessonPlan.findUnique({
      where: { id: Number(req.params.id) },
    });
    if (!plan || plan.teacherId !== req.teacherId) {
      return res.status(404).json({ success: false, message: 'Lesson plan not found or access denied.' });
    }
    if (plan.status === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Approved lesson notes cannot be edited. Ask a supervisor to send it back for revision.' });
    }

    const requested = body.status ? String(body.status).toUpperCase() : plan.status;
    const status =
      requested === 'PENDING_APPROVAL' || requested === 'PUBLISHED'
        ? 'PENDING_APPROVAL'
        : requested === 'DRAFT'
          ? 'DRAFT'
          : plan.status;

    const updated = await prisma.lessonPlan.update({
      where: { id: plan.id },
      data: {
        coreTopic: body.coreTopic !== undefined ? body.coreTopic : plan.coreTopic,
        educationalObjectives: body.objectives ?? body.educationalObjectives ?? plan.educationalObjectives,
        materialLists: body.materials ?? body.materialLists ?? plan.materialLists,
        teachingGuide: body.teachingGuide !== undefined ? body.teachingGuide : plan.teachingGuide,
        assessmentCriteria: body.assessments ?? body.assessmentCriteria ?? plan.assessmentCriteria,
        classAssignments: body.assignments ?? body.classAssignments ?? plan.classAssignments,
        entryBehavior: body.entryBehavior !== undefined ? body.entryBehavior : plan.entryBehavior,
        aiInstruction: body.instruction ?? body.aiInstruction ?? plan.aiInstruction,
        sourceMaterial: body.sourceMaterial !== undefined ? body.sourceMaterial : plan.sourceMaterial,
        sourceFileName: body.sourceFileName !== undefined ? body.sourceFileName : plan.sourceFileName,
        subTopic: body.subTopic !== undefined ? body.subTopic : plan.subTopic,
        duration: body.duration !== undefined ? body.duration : plan.duration,
        weekNo: body.weekNo !== undefined ? body.weekNo : plan.weekNo,
        status,
      },
      include: {
        class: { select: { name: true } },
        subject: { select: { name: true } },
      },
    });

    return res.json({ success: true, message: 'Lesson note updated.', plan: updated });
  } catch (error) {
    console.error('[TEACHER] Update lesson plan error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update lesson plan.' });
  }
}

export async function deleteLessonPlan(req: Request, res: Response): Promise<Response | void> {
  try {
    const plan = await prisma.lessonPlan.findUnique({ where: { id: Number(req.params.id) } });
    if (!plan || plan.teacherId !== req.teacherId) {
      return res.status(404).json({ success: false, message: 'Lesson plan not found or access denied.' });
    }
    if (plan.status === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Approved lesson notes cannot be deleted.' });
    }
    await prisma.lessonPlan.delete({ where: { id: plan.id } });
    return res.json({ success: true, message: 'Lesson note deleted.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to delete lesson plan.' });
  }
}

/**
 * GET /api/teacher/lesson-plan/:id/pdf
 */
export async function exportLessonPlanPdf(req: Request, res: Response): Promise<Response | void> {
  try {
    const plan = await prisma.lessonPlan.findUnique({
      where: { id: Number(req.params.id) },
      include: {
        teacher: { select: { name: true, branchId: true } },
        class: { select: { name: true } },
        subject: { select: { name: true } },
      },
    });

    if (!plan || plan.teacherId !== req.teacherId) {
      return res.status(404).json({ success: false, message: 'Lesson plan not found or access denied.' });
    }

    const branch = await prisma.branch.findUnique({
      where: { id: req.branchId || plan.teacher.branchId || 1 },
      select: { name: true, code: true },
    });

    const pdfBuffer = await generateLessonPlanPdf({
      schoolName: branch?.name || 'Ugbekun Group of Schools',
      branchCode: branch?.code || 'MAIN',
      teacherName: plan.teacher.name || 'Subject Teacher',
      subjectName: plan.subject.name,
      className: plan.class.name,
      coreTopic: plan.coreTopic,
      educationalObjectives: plan.educationalObjectives,
      materialLists: plan.materialLists,
      teachingGuide: plan.teachingGuide,
      assessmentCriteria: plan.assessmentCriteria,
      classAssignments: plan.classAssignments,
      status: plan.status,
      createdAt: plan.createdAt,
    });

    const sanitizedTopic = (plan.coreTopic || 'Lesson_Plan').replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 30);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Lesson_Plan_${sanitizedTopic}.pdf"`);
    return res.send(pdfBuffer);
  } catch (error) {
    console.error('[TEACHER] Lesson plan PDF export error:', error);
    return res.status(500).json({ success: false, message: 'Failed to export lesson plan PDF.' });
  }
}

/**
 * GET /api/teacher/attrition/dashboard
 */
export async function getAttritionDashboard(req: Request, res: Response): Promise<Response | void> {
  try {
    const allocations = await prisma.teacherAllocation.findMany({
      where: { teacherId: req.teacherId },
      select: { classId: true, sectionId: true },
    });

    if (allocations.length === 0) {
      return res.json({ success: true, alerts: [] });
    }

    const orConditions = allocations.map((a) => ({
      classId: a.classId,
      sectionId: a.sectionId,
    }));

    const enrolledStudents = await prisma.enroll.findMany({
      where: {
        OR: orConditions,
        isAlumni: 0,
        student: { active: true },
      },
      select: { studentId: true },
    });

    const studentIds = enrolledStudents.map((e) => e.studentId);

    const alerts = await prisma.interventionAlert.findMany({
      where: {
        teacherId: req.teacherId,
        risk: {
          studentId: { in: studentIds },
        },
      },
      include: {
        risk: {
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
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.json({ success: true, alerts });
  } catch (error) {
    console.error('[TEACHER] Attrition dashboard fetch error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch attrition alerts.' });
  }
}

/**
 * GET /api/teacher/attrition/detail/:studentId
 */
export async function getAttritionDetail(req: Request, res: Response): Promise<Response | void> {
  try {
    const studentId = Number(req.params.studentId);

    const enroll = await prisma.enroll.findFirst({
      where: { studentId, isAlumni: 0 },
      select: { classId: true, sectionId: true },
    });

    if (!enroll) {
      return res.status(404).json({ success: false, message: 'Student enrollment not found.' });
    }

    const isAllocated = await prisma.teacherAllocation.findFirst({
      where: {
        teacherId: req.teacherId,
        classId: enroll.classId,
        sectionId: enroll.sectionId,
      },
    });

    if (!isAllocated) {
      return res
        .status(403)
        .json({ success: false, message: 'Access denied: You are not the Class Teacher for this student.' });
    }

    const risk = await prisma.studentAttritionRisk.findUnique({
      where: { studentId },
      include: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            registerNo: true,
          },
        },
        alerts: {
          where: { teacherId: req.teacherId },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!risk) {
      return res
        .status(404)
        .json({ success: false, message: 'No attrition risk profile generated for this student yet.' });
    }

    return res.json({ success: true, risk });
  } catch (error) {
    console.error('[TEACHER] Attrition detail fetch error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch attrition detail.' });
  }
}

/**
 * POST /api/teacher/attrition/action/:alertId
 */
export async function takeAttritionAction(req: Request, res: Response): Promise<Response | void> {
  try {
    const alertId = Number(req.params.alertId);
    const { status } = req.body;

    if (!['PENDING', 'ACTIVE', 'RESOLVED', 'DISMISSED'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid intervention alert status.' });
    }

    const alert = await prisma.interventionAlert.findUnique({
      where: { id: alertId },
    });

    if (!alert) {
      return res.status(404).json({ success: false, message: 'Intervention alert not found.' });
    }

    if (alert.teacherId !== req.teacherId) {
      return res
        .status(403)
        .json({ success: false, message: 'Access denied: You are not authorized to update this alert.' });
    }

    const updatedAlert = await prisma.interventionAlert.update({
      where: { id: alertId },
      data: { status },
    });

    if (status === 'RESOLVED') {
      await prisma.studentAttritionRisk.update({
        where: { id: alert.riskId },
        data: { isIsolated: false },
      });
    }

    return res.json({ success: true, alert: updatedAlert });
  } catch (error) {
    console.error('[TEACHER] Attrition alert action update error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update attrition alert status.' });
  }
}

async function resolveTeacherSession(branchId?: number, reqSessionId?: number): Promise<number> {
  if (reqSessionId) return Number(reqSessionId);
  const globalSetting = await prisma.globalSettings.findFirst();
  if (globalSetting?.sessionId) return globalSetting.sessionId;
  if (branchId) {
    const latestEnroll = await prisma.enroll.findFirst({
      where: { branchId },
      orderBy: { sessionId: 'desc' },
      select: { sessionId: true },
    });
    if (latestEnroll?.sessionId) return latestEnroll.sessionId;
  }
  return 5;
}

/**
 * GET /api/teacher/classes-sections
 */
export async function getTeacherClassesSections(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId;
    const teacherId = req.teacherId;
    const isAdmin = Boolean(req.isAdmin || req.userRole === 1 || req.userRole === 2);
    const activeSessionId = await resolveTeacherSession(branchId, req.query.sessionId ? Number(req.query.sessionId) : undefined);

    let allowedClassIds: number[] | null = null;
    if (!isAdmin && teacherId) {
      let [formAllocs, subjAssigns] = await Promise.all([
        prisma.teacherAllocation.findMany({
          where: { teacherId, sessionId: activeSessionId, ...(branchId ? { branchId } : {}) },
          select: { classId: true },
        }),
        prisma.subjectAssign.findMany({
          where: { teacherId, sessionId: activeSessionId, ...(branchId ? { branchId } : {}) },
          select: { classId: true },
        }),
      ]);

      // Fallback to all sessions if no records in activeSessionId
      if (formAllocs.length === 0 && subjAssigns.length === 0) {
        [formAllocs, subjAssigns] = await Promise.all([
          prisma.teacherAllocation.findMany({
            where: { teacherId, ...(branchId ? { branchId } : {}) },
            select: { classId: true },
          }),
          prisma.subjectAssign.findMany({
            where: { teacherId, ...(branchId ? { branchId } : {}) },
            select: { classId: true },
          }),
        ]);
      }

      const classIdSet = new Set<number>();
      formAllocs.forEach((a: any) => classIdSet.add(a.classId));
      subjAssigns.forEach((a: any) => classIdSet.add(a.classId));
      allowedClassIds = Array.from(classIdSet);
    }

    const classes = await prisma.class.findMany({
      where: {
        ...(branchId ? { branchId } : {}),
        ...(allowedClassIds !== null ? { id: { in: allowedClassIds } } : {}),
      },
      include: {
        sections: {
          include: {
            section: true,
          },
        },
        subjects: {
          where: {
            sessionId: activeSessionId,
            ...(branchId ? { branchId } : {}),
          },
          include: {
            subject: true,
          },
        },
      },
      orderBy: { id: 'asc' },
    });

    const formattedClasses = classes.map((c: any) => {
      const subjectMap = new Map<number, any>();
      (c.subjects || []).forEach((sa: any) => {
        if (sa.subject && !subjectMap.has(sa.subject.id)) {
          subjectMap.set(sa.subject.id, {
            id: sa.subject.id,
            name: sa.subject.name,
            subjectCode: sa.subject.subjectCode,
          });
        }
      });

      return {
        id: c.id,
        name: c.name,
        sections: (c.sections || []).map((s: any) => ({
          id: s.section?.id || s.sectionId,
          name: s.section?.name || 'Main',
        })),
        subjects: Array.from(subjectMap.values()),
      };
    });

    return res.json({ success: true, classes: formattedClasses });
  } catch (error) {
    console.error('[TEACHER] Get classes-sections error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve classes and sections.' });
  }
}

/**
 * GET /api/teacher/subjects
 */
export async function getTeacherSubjects(req: Request, res: Response): Promise<Response | void> {
  try {
    const branchId = req.branchId;
    const teacherId = req.teacherId;
    const isAdmin = Boolean(req.isAdmin || req.userRole === 1 || req.userRole === 2);
    const activeSessionId = await resolveTeacherSession(branchId, req.query.sessionId ? Number(req.query.sessionId) : undefined);

    const [allBranchSubjects, directSubjectAssignsCurrent, formAllocationsCurrent] = await Promise.all([
      prisma.subject.findMany({
        where: branchId ? { branchId } : {},
        orderBy: { name: 'asc' },
      }),
      teacherId
        ? prisma.subjectAssign.findMany({
            where: {
              teacherId,
              sessionId: activeSessionId,
              ...(branchId ? { branchId } : {}),
            },
            include: {
              subject: true,
              class: { select: { id: true, name: true } },
              section: { select: { id: true, name: true } },
            },
            orderBy: { id: 'desc' },
          })
        : Promise.resolve([]),
      teacherId
        ? prisma.teacherAllocation.findMany({
            where: {
              teacherId,
              sessionId: activeSessionId,
              ...(branchId ? { branchId } : {}),
            },
            select: { classId: true, sectionId: true, sessionId: true },
          })
        : Promise.resolve([]),
    ]);

    // Fallback: If no direct assignments in activeSessionId, fallback to latest session with deduplication
    let directSubjectAssigns = directSubjectAssignsCurrent;
    if (teacherId && directSubjectAssigns.length === 0) {
      const fallbackAssigns = await prisma.subjectAssign.findMany({
        where: {
          teacherId,
          ...(branchId ? { branchId } : {}),
        },
        include: {
          subject: true,
          class: { select: { id: true, name: true } },
          section: { select: { id: true, name: true } },
        },
        orderBy: [{ sessionId: 'desc' }, { id: 'desc' }],
      });
      const seen = new Set<string>();
      directSubjectAssigns = fallbackAssigns.filter((item) => {
        const key = `${item.classId}-${item.sectionId}-${item.subjectId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    // Fallback: If no form allocations in activeSessionId, fallback to latest session
    let formAllocations = formAllocationsCurrent;
    if (teacherId && formAllocations.length === 0) {
      const fallbackAllocs = await prisma.teacherAllocation.findMany({
        where: {
          teacherId,
          ...(branchId ? { branchId } : {}),
        },
        orderBy: { sessionId: 'desc' },
        select: { classId: true, sectionId: true, sessionId: true },
      });
      const seen = new Set<string>();
      formAllocations = fallbackAllocs.filter((fa) => {
        const key = `${fa.classId}-${fa.sectionId}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    // If teacher is a Class Teacher (Form Teacher), automatically retrieve all subjects offered by that class
    let classTeacherSubjectAssigns: any[] = [];
    if (formAllocations.length > 0) {
      classTeacherSubjectAssigns = await prisma.subjectAssign.findMany({
        where: {
          OR: formAllocations.map((fa: any) => ({
            classId: fa.classId,
            ...(fa.sectionId ? { sectionId: fa.sectionId } : {}),
          })),
          sessionId: activeSessionId,
          ...(branchId ? { branchId } : {}),
        },
        include: {
          subject: true,
          class: { select: { id: true, name: true } },
          section: { select: { id: true, name: true } },
          teacher: { select: { id: true, name: true } },
        },
        orderBy: { id: 'desc' },
      });

      // If activeSessionId has no class subjects yet, fallback to latest session
      if (classTeacherSubjectAssigns.length === 0) {
        const fallbackClassAssigns = await prisma.subjectAssign.findMany({
          where: {
            OR: formAllocations.map((fa: any) => ({
              classId: fa.classId,
              ...(fa.sectionId ? { sectionId: fa.sectionId } : {}),
            })),
            ...(branchId ? { branchId } : {}),
          },
          include: {
            subject: true,
            class: { select: { id: true, name: true } },
            section: { select: { id: true, name: true } },
            teacher: { select: { id: true, name: true } },
          },
          orderBy: [{ sessionId: 'desc' }, { id: 'desc' }],
        });
        const seen = new Set<string>();
        classTeacherSubjectAssigns = fallbackClassAssigns.filter((item) => {
          const key = `${item.classId}-${item.sectionId}-${item.subjectId}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
    }

    // Merge direct subject assignments with class-teacher covered subjects
    const combinedMap = new Map<string, any>();

    // 1. Class Teacher subjects (covered automatically)
    for (const sa of classTeacherSubjectAssigns) {
      const key = `${sa.classId}-${sa.sectionId}-${sa.subjectId}`;
      if (!combinedMap.has(key)) {
        combinedMap.set(key, {
          ...sa,
          role: 'CLASS_TEACHER',
          roleLabel: sa.teacherId === teacherId ? 'Class Teacher & Subject Lead' : 'Class Teacher (Auto-Covered)',
          assignedTeacherName: sa.teacher?.name || 'Class Teacher',
        });
      }
    }

    // 2. Direct Subject Teacher assignments (take precedence for specific subject role)
    for (const sa of directSubjectAssigns) {
      const key = `${sa.classId}-${sa.sectionId}-${sa.subjectId}`;
      const existing = combinedMap.get(key);
      combinedMap.set(key, {
        ...sa,
        role: existing ? 'COMPOUND' : 'SUBJECT_TEACHER',
        roleLabel: existing ? 'Class Teacher & Subject Teacher' : 'Subject Teacher',
        assignedTeacherName: 'Me',
      });
    }

    const mergedAssigns = Array.from(combinedMap.values());

    // Calculate student counts offering each subject in each class-section
    const assignedSubjects = await Promise.all(
      mergedAssigns.map(async (sa) => {
        const sSessionId = await resolveActiveSessionForClass(prisma, branchId, sa.classId);
        const distinctStudents = await prisma.enroll.findMany({
          where: {
            classId: sa.classId,
            sectionId: sa.sectionId,
            sessionId: sSessionId,
            isAlumni: 0,
            student: { active: true },
            ...(branchId ? { branchId } : {}),
          },
          distinct: ['studentId'],
          select: { studentId: true },
        });
        const studentCount = distinctStudents.length;

        return {
          id: sa.id,
          subjectId: sa.subjectId,
          subjectName: sa.subject?.name || 'Subject',
          subjectCode: sa.subject?.subjectCode || 'N/A',
          subjectType: sa.subject?.subjectType || 'Core',
          subjectAuthor: sa.subject?.subjectAuthor || null,
          classId: sa.classId,
          className: sa.class?.name || 'Class',
          sectionId: sa.sectionId,
          sectionName: sa.section?.name || 'Section',
          role: sa.role,
          roleLabel: sa.roleLabel,
          assignedTeacherName: sa.assignedTeacherName,
          studentCount,
          createdAt: sa.createdAt,
        };
      })
    );

    // Calculate KPI summary metrics
    const uniqueSubjectIds = new Set(assignedSubjects.map((s) => s.subjectId));
    const uniqueClassSectionKeys = new Set(assignedSubjects.map((s) => `${s.classId}-${s.sectionId}`));
    const totalStudentsOffering = assignedSubjects.reduce((sum, s) => sum + s.studentCount, 0);

    return res.json({
      success: true,
      subjects: allBranchSubjects,
      assignedSubjects,
      kpi: {
        totalAssignedSubjects: uniqueSubjectIds.size,
        totalClassesTaught: uniqueClassSectionKeys.size,
        totalStudentsOffering,
      },
    });
  } catch (error) {
    console.error('[TEACHER] Get subjects error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve subjects.' });
  }
}

/**
 * GET /api/teacher/subjects/:assignId/students
 */
export async function getSubjectStudents(req: Request, res: Response): Promise<Response | void> {
  try {
    const assignId = Number(req.params.assignId);
    const subjectAssign = await prisma.subjectAssign.findUnique({
      where: { id: assignId },
      include: {
        subject: { select: { id: true, name: true, subjectCode: true } },
        class: { select: { id: true, name: true } },
        section: { select: { id: true, name: true } },
      },
    });

    if (!subjectAssign) {
      return res.status(404).json({ success: false, message: 'Subject assignment not found.' });
    }

    const targetSessionId = subjectAssign.sessionId || (await resolveActiveSessionForClass(prisma, req.branchId, subjectAssign.classId));

    const enrolls = await prisma.enroll.findMany({
      where: {
        classId: subjectAssign.classId,
        sectionId: subjectAssign.sectionId,
        sessionId: targetSessionId,
        isAlumni: 0,
        student: { active: true },
        ...(req.branchId ? { branchId: req.branchId } : {}),
      },
      include: {
        student: {
          select: {
            id: true,
            registerNo: true,
            firstName: true,
            lastName: true,
            gender: true,
            photo: true,
            email: true,
            mobileno: true,
          },
        },
      },
      orderBy: {
        student: {
          lastName: 'asc',
        },
      },
    });

    const studentMap = new Map<number, any>();
    for (const e of enrolls) {
      if (e.student && !studentMap.has(e.student.id)) {
        studentMap.set(e.student.id, {
          id: e.student.id,
          registerNo: e.student.registerNo,
          fullName: `${e.student.firstName || ''} ${e.student.lastName || ''}`.trim() || 'Student',
          gender: e.student.gender || 'N/A',
          photo: e.student.photo,
          roll: e.roll,
        });
      }
    }
    const students = Array.from(studentMap.values());

    return res.json({
      success: true,
      subject: subjectAssign.subject,
      class: subjectAssign.class,
      section: subjectAssign.section,
      totalStudents: students.length,
      students,
    });
  } catch (error) {
    console.error('[TEACHER] Get subject students error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve subject students.' });
  }
}

/**
 * GET /api/teacher/students/pool
 * Search or retrieve students from database registry
 */
export async function getStudentPool(req: Request, res: Response): Promise<Response | void> {
  try {
    const { classId, q } = req.query;
    const where: any = {};
    if (classId) {
      where.enrolls = { some: { classId: Number(classId) } };
    }
    if (q) {
      where.OR = [
        { firstName: { contains: String(q), mode: 'insensitive' } },
        { lastName: { contains: String(q), mode: 'insensitive' } },
        { registerNo: { contains: String(q), mode: 'insensitive' } },
      ];
    }

    const students = await prisma.student.findMany({
      where,
      take: 50,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        registerNo: true,
        photo: true,
        enrolls: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: {
            class: { select: { id: true, name: true } },
            section: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { lastName: 'asc' },
    });

    const formatted = students.map((s) => ({
      studentId: s.id,
      firstName: s.firstName,
      lastName: s.lastName,
      registerNo: s.registerNo || `REG-${s.id}`,
      photo: s.photo,
      className: s.enrolls[0]?.class?.name || 'Class',
      sectionName: s.enrolls[0]?.section?.name || 'General',
    }));

    return res.json({ success: true, students: formatted });
  } catch (error) {
    console.error('[TEACHER] Student pool error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve student pool.' });
  }
}

/**
 * POST /api/teacher/students/auto-generate
 * Auto-generates student in database with official Registration Number
 */
export async function autoGenerateStudent(req: Request, res: Response): Promise<Response | void> {
  const { classId, sectionId, firstName, lastName } = req.body;
  if (!classId || !sectionId) {
    return res.status(400).json({ success: false, message: 'classId and sectionId are required.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 6;

    // Resolve target branch ID from teacher session, teacher profile, or class
    let targetBranchId = req.branchId;
    if (!targetBranchId && req.teacherId) {
      const teacher = await prisma.teacher.findUnique({
        where: { id: req.teacherId },
        select: { branchId: true },
      });
      if (teacher?.branchId) targetBranchId = teacher.branchId;
    }
    if (!targetBranchId && classId) {
      const cls = await prisma.class.findUnique({
        where: { id: Number(classId) },
        select: { branchId: true },
      });
      if (cls?.branchId) targetBranchId = cls.branchId;
    }
    if (!targetBranchId) {
      const firstBranch = await prisma.branch.findFirst({
        where: { active: true },
        select: { id: true },
      });
      targetBranchId = firstBranch?.id || 1;
    }

    // Auto-generate official registration number using the school's configured prefix from registration
    const regNumber = await generateRegistrationNumber(prisma, targetBranchId);

    const maxStudent = await prisma.student.findFirst({ orderBy: { id: 'desc' }, select: { id: true } });
    const nextStudentId = (maxStudent?.id || 0) + 1;

    const studentFirstName = firstName?.trim() || `Student ${nextStudentId}`;
    const studentLastName = lastName?.trim() || `Scholar`;

    // Create student in DB
    const student = await prisma.student.create({
      data: {
        id: nextStudentId,
        registerNo: regNumber,
        firstName: studentFirstName,
        lastName: studentLastName,
        branch: { connect: { id: targetBranchId } },
      },
    });

    // Create enrollment in DB
    await prisma.enroll.create({
      data: {
        studentId: student.id,
        classId: Number(classId),
        sectionId: Number(sectionId),
        sessionId,
        branchId: targetBranchId,
      },
    });

    const [classRecord, sectionRecord] = await Promise.all([
      prisma.class.findUnique({ where: { id: Number(classId) }, select: { name: true } }),
      prisma.section.findUnique({ where: { id: Number(sectionId) }, select: { name: true } }),
    ]);

    return res.json({
      success: true,
      student: {
        studentId: student.id,
        registerNo: student.registerNo,
        firstName: student.firstName,
        lastName: student.lastName,
        className: classRecord?.name || 'Class',
        sectionName: sectionRecord?.name || 'Section',
      },
      message: `Generated student ${student.firstName} ${student.lastName} (${student.registerNo}) for ${classRecord?.name}.`,
    });
  } catch (error) {
    console.error('[TEACHER] Auto-generate student error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate student in database.' });
  }
}

/**
 * GET /api/teacher/timetable
 * Retrieves published timetable slots assigned to the logged-in teacher
 */
export async function getTeacherTimetable(req: Request, res: Response): Promise<Response | void> {
  const teacherId = req.teacherId;
  const branchId = req.branchId;

  if (!teacherId) {
    return res.status(400).json({ success: false, message: 'Teacher ID required from session.' });
  }

  try {
    const { sessionId } = req.query;

    const where: any = {
      branchId,
      teacherId: Number(teacherId),
      isPublished: true,
    };
    if (sessionId) {
      where.sessionId = Number(sessionId);
    }

    const slots = await prisma.timetableSlot.findMany({
      where,
      include: {
        class: { select: { id: true, name: true } },
        section: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true, subjectCode: true } },
      },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'];
    const grouped: Record<string, any[]> = {};
    DAYS.forEach((d) => {
      grouped[d] = [];
    });

    slots.forEach((s) => {
      if (grouped[s.dayOfWeek]) {
        grouped[s.dayOfWeek].push(s);
      } else {
        grouped[s.dayOfWeek] = [s];
      }
    });

    return res.json({
      success: true,
      slots,
      grouped,
      totalWeeklyPeriods: slots.length,
    });
  } catch (error) {
    console.error('[TEACHER] Fetch timetable error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve teacher timetable.' });
  }
}

/**
 * GET /api/teacher/marks-entry
 * Requirement 2: Fetches marks entry roster using the School's Active Evaluation Matrix.
 * Enforces teacher authorization via canTeacherAccessSubject.
 */
export async function getTeacherMarksEntry(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, subjectId, sessionId, matrixId, examId } = req.query;

  if (!classId || !subjectId) {
    return res.status(400).json({ success: false, message: 'classId and subjectId are required.' });
  }

  const cId = Number(classId);
  const subId = Number(subjectId);
  const secId = sectionId ? Number(sectionId) : undefined;

  const targetSessionId = sessionId ? Number(sessionId) : undefined;
  // Strict Permission Enforcement: Class Teacher or assigned Subject Teacher
  const canAccess = await canTeacherAccessSubject(prisma, req.teacherId, cId, secId, subId, targetSessionId, req);
  if (!canAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: You are not authorized to access marks for this subject and class.',
    });
  }

  try {
    const classData = await prisma.class.findFirst({
      where: { id: cId, ...(branchId ? { branchId } : {}) },
      include: { evaluationMatrix: true },
    });

    if (!classData) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    // Resolve Active School Evaluation Matrix strictly from Database
    const resolvedDbMatrix = await resolveClassEvaluationMatrix(
      prisma,
      branchId || classData.branchId,
      cId,
      matrixId ? Number(matrixId) : null
    );
    const matrix: any = {
      id: resolvedDbMatrix.id,
      name: resolvedDbMatrix.name,
      code: resolvedDbMatrix.code,
      generalHeading: resolvedDbMatrix.generalHeading,
      totalMarks: resolvedDbMatrix.fullMaxMarks,
      caMaxMarks: resolvedDbMatrix.caMaxMarks,
      examMaxMarks: resolvedDbMatrix.examMaxMarks,
      isDefault: resolvedDbMatrix.isDefault,
      components: resolvedDbMatrix.columns,
    };

    // Fetch all evaluation matrices created by admin for this school branch
    const branchMatrices = await prisma.evaluationMatrix.findMany({
      where: branchId ? { branchId } : {},
      include: {
        columns: {
          orderBy: { displayOrder: 'asc' },
          include: {
            feedItems: {
              include: {
                examMaster: { select: { id: true, name: true, examCategory: true, cbtTotalMarks: true } },
              },
            },
          },
        },
      },
      orderBy: [{ isDefault: 'desc' }, { id: 'desc' }],
    });
    const parsedBranchMatrices = branchMatrices.map((m: any) => {
      const built = buildResolvedMatrixFromDbRecord(m);
      return {
        id: built.id,
        name: built.name,
        code: built.code,
        generalHeading: built.generalHeading,
        totalMarks: built.fullMaxMarks,
        caMaxMarks: built.caMaxMarks,
        examMaxMarks: built.examMaxMarks,
        isDefault: built.isDefault,
        components: built.columns,
      };
    });

    const schoolYears = await prisma.schoolYear.findMany({
      orderBy: { id: 'desc' },
      select: { id: true, schoolYear: true },
    });

    const globalSetting = await prisma.globalSettings.findFirst();
    let activeSession = sessionId ? Number(sessionId) : (globalSetting?.sessionId || schoolYears[0]?.id || 1);

    const matchedSy = schoolYears.find((sy) => sy.id === activeSession) || schoolYears[0];
    const activeSessionName = matchedSy?.schoolYear
      ? (matchedSy.schoolYear.toLowerCase().includes('session') ? matchedSy.schoolYear : `${matchedSy.schoolYear} Session`)
      : 'Current Session';

    const enrollWhere: any = {
      classId: cId,
      isAlumni: 0,
      student: { active: true },
      sessionId: activeSession,
      ...(branchId ? { branchId } : {}),
    };
    if (secId) enrollWhere.sectionId = secId;

    let enrolls = await prisma.enroll.findMany({
      where: enrollWhere,
      include: {
        student: {
          select: { id: true, firstName: true, lastName: true, registerNo: true, gender: true, photo: true },
        },
        section: { select: { id: true, name: true } },
      },
      orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
    });

    if (enrolls.length === 0) {
      const resolvedSession = await resolveActiveSessionForClass(prisma, branchId, cId);
      if (resolvedSession && resolvedSession !== activeSession) {
        activeSession = resolvedSession;
        enrollWhere.sessionId = resolvedSession;
        enrolls = await prisma.enroll.findMany({
          where: enrollWhere,
          include: {
            student: {
              select: { id: true, firstName: true, lastName: true, registerNo: true, gender: true, photo: true },
            },
            section: { select: { id: true, name: true } },
          },
          orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
        });
      }
    }

    if (enrolls.length === 0) {
      enrolls = await prisma.enroll.findMany({
        where: {
          classId: cId,
          isAlumni: 0,
          student: { active: true },
          ...(secId ? { sectionId: secId } : {}),
          ...(branchId ? { branchId } : {}),
        },
        include: {
          student: {
            select: { id: true, firstName: true, lastName: true, registerNo: true, gender: true, photo: true },
          },
          section: { select: { id: true, name: true } },
        },
        orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
      });
    }

    // Exclude students who have since been promoted to higher classes
    if (branchId) {
      enrolls = await excludePromotedOutStudents(
        prisma,
        { branchId, sessionId: activeSession, classId: cId, sectionId: secId || 0 },
        enrolls
      );
    }

    const studentIds = Array.from(new Set(enrolls.map((e) => e.studentId)));

    let cbtSubmissions: any[] = [];
    if (studentIds.length > 0) {
      try {
        cbtSubmissions = await prisma.onlineExamSubmission.findMany({
          where: {
            studentId: { in: studentIds },
            onlineExam: {
              classId: cId,
              subjectId: subId,
              ...(branchId ? { branchId } : {}),
            },
          },
          include: {
            onlineExam: {
              select: {
                id: true,
                title: true,
              },
            },
          },
          orderBy: { id: 'desc' },
        });
      } catch (cbtErr) {
        console.warn('[TEACHER] Could not fetch CBT submissions:', cbtErr);
        cbtSubmissions = [];
      }
    }
    const cbtSubmissionMap: Record<number, any> = {};
    cbtSubmissions.forEach((sub: any) => {
      if (!cbtSubmissionMap[sub.studentId]) {
        cbtSubmissionMap[sub.studentId] = sub;
      }
    });

    // Fetch existing marks
    let existingMarks = await prisma.mark.findMany({
      where: {
        classId: cId,
        subjectId: subId,
        studentId: { in: studentIds },
        sessionId: activeSession,
        ...(secId ? { sectionId: secId } : {}),
        ...(examId ? { examId: Number(examId) } : {}),
        ...(branchId ? { branchId } : {}),
      },
    });

    if (existingMarks.length === 0 && examId) {
      existingMarks = await prisma.mark.findMany({
        where: {
          classId: cId,
          subjectId: subId,
          studentId: { in: studentIds },
          sessionId: activeSession,
          ...(secId ? { sectionId: secId } : {}),
          ...(branchId ? { branchId } : {}),
        },
      });
    }

    const marksMap: Record<number, any> = {};
    existingMarks.forEach((m) => {
      let parsedComponents: Record<string, any> = {};
      try {
        if (m.mark && m.mark.startsWith('{')) {
          parsedComponents = JSON.parse(m.mark);
        }
      } catch (err) {}

      const cbtSub = cbtSubmissionMap[m.studentId];
      const hasCbtMark = m.cbtMark !== null && m.cbtMark !== undefined && String(m.cbtMark).trim() !== '';
      const effectiveCbt = hasCbtMark ? String(m.cbtMark) : cbtSub && cbtSub.totalMark !== null ? String(cbtSub.totalMark) : null;

      if (!marksMap[m.studentId]) {
        marksMap[m.studentId] = {
          id: m.id,
          mark: m.mark,
          cbtMark: effectiveCbt,
          cbtSource: m.cbtSource || (cbtSub ? 'ONLINE_EXAM_SUBMISSION' : null),
          cbtExamTitle: cbtSub?.onlineExam?.title || null,
          absent: m.absent === '1' || m.absent === 'true',
          components: parsedComponents,
        };
      } else {
        const existingEntry = marksMap[m.studentId];
        for (const [k, v] of Object.entries(parsedComponents)) {
          if (v !== '' && v !== null && v !== undefined) {
            existingEntry.components[k] = v;
          }
        }
        if (effectiveCbt && !existingEntry.cbtMark) {
          existingEntry.cbtMark = effectiveCbt;
        }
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
          ...(branchId ? { branchId } : {}),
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

    const gradingScale = await resolveGradingScale(prisma, branchId, cId);

    return res.json({
      success: true,
      matrix,
      matrices: parsedBranchMatrices,
      gradingScale,
      sessionId: activeSession,
      activeSession: {
        id: matchedSy ? matchedSy.id : activeSession,
        name: activeSessionName,
      },
      sessions: schoolYears.map((sy) => ({
        id: sy.id,
        name: sy.schoolYear.toLowerCase().includes('session') ? sy.schoolYear : `${sy.schoolYear} Session`,
        isCurrent: sy.id === activeSession,
      })),
      students: enrolls.map((e) => {
        const cbtSub = cbtSubmissionMap[e.studentId];
        const studentMarkData = marksMap[e.studentId] || {};
        const comps = studentMarkData.components || {};
        const total = Object.values(comps).reduce((a: number, b: any) => a + (Number(b) || 0), 0);
        const effectiveCbt = studentMarkData.cbtMark ?? (cbtSub && cbtSub.totalMark !== null ? String(cbtSub.totalMark) : null);
        return {
          id: e.student.id,
          studentId: e.student.id,
          name: `${e.student.lastName}, ${e.student.firstName}`,
          firstName: e.student.firstName,
          lastName: e.student.lastName,
          registerNo: e.student.registerNo,
          gender: e.student.gender,
          photo: e.student.photo,
          sectionName: e.section?.name,
          componentMarks: comps,
          totalScore: Number(total) || 0,
          cbtMark: effectiveCbt,
          cbtExamTitle: cbtSub?.onlineExam?.title || null,
          isAbsent: studentMarkData.absent || false,
          remarks: studentMarkData.remarks || '',
        };
      }),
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
    console.error('[TEACHER] Fetch marks entry error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch assessment scores.' });
  }
}

/**
 * GET /api/teacher/subject-comments
 */
export async function getTeacherSubjectComments(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, subjectId, sessionId, termId } = req.query;

  if (!classId || !subjectId) {
    return res.status(400).json({ success: false, message: 'classId and subjectId are required.' });
  }

  const cId = Number(classId);
  const subId = Number(subjectId);
  const secId = sectionId ? Number(sectionId) : undefined;
  const targetSessionId = sessionId ? Number(sessionId) : undefined;
  const parsedTermId = termId ? Number(termId) : 1;

  const canAccess = await canTeacherAccessSubject(prisma, req.teacherId, cId, secId, subId, targetSessionId, req);
  if (!canAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: You are not authorized to access comments for this subject and class.',
    });
  }

  try {
    const classData = await prisma.class.findFirst({
      where: { id: cId, ...(branchId ? { branchId } : {}) },
    });
    if (!classData) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    const globalSetting = await prisma.globalSettings.findFirst();
    let activeSession = sessionId ? Number(sessionId) : globalSetting?.sessionId || 6;

    const enrollWhere: any = {
      classId: cId,
      isAlumni: 0,
      student: { active: true },
      sessionId: activeSession,
      ...(branchId ? { branchId } : {}),
    };
    if (secId) enrollWhere.sectionId = secId;

    let enrolls = await prisma.enroll.findMany({
      where: enrollWhere,
      include: {
        student: {
          select: { id: true, firstName: true, lastName: true, registerNo: true, gender: true, photo: true },
        },
        section: { select: { id: true, name: true } },
      },
      orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
    });

    const studentIds = Array.from(new Set(enrolls.map((e) => e.studentId)));

    const comments = await prisma.subjectCommentAssessment.findMany({
      where: {
        studentId: { in: studentIds },
        classId: cId,
        subjectId: subId,
        sessionId: activeSession,
        termId: parsedTermId,
        ...(branchId ? { branchId } : {}),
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
      studentId: e.student.id,
      name: `${e.student.lastName}, ${e.student.firstName}`,
      firstName: e.student.firstName,
      lastName: e.student.lastName,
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
    console.error('[TEACHER] Fetch subject comments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to fetch subject comments.' });
  }
}

/**
 * POST /api/teacher/subject-comments/batch-save
 */
export async function saveTeacherSubjectCommentsBatch(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, subjectId, sessionId, termId, assessments } = req.body;

  if (!classId || !subjectId || !Array.isArray(assessments)) {
    return res.status(400).json({
      success: false,
      message: 'classId, subjectId, and assessments array are required.',
    });
  }

  const cId = Number(classId);
  const subId = Number(subjectId);
  const secId = sectionId ? Number(sectionId) : undefined;
  const targetSessionId = sessionId ? Number(sessionId) : undefined;
  const parsedTermId = termId ? Number(termId) : 1;

  const canAccess = await canTeacherAccessSubject(prisma, req.teacherId, cId, secId, subId, targetSessionId, req);
  if (!canAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: You are not authorized to submit comments for this subject and class.',
    });
  }

  try {
    const [classData, globalSetting] = await Promise.all([
      prisma.class.findFirst({
        where: { id: cId, ...(branchId ? { branchId } : {}) },
        select: { id: true, branchId: true },
      }),
      sessionId ? Promise.resolve(null) : prisma.globalSettings.findFirst({ select: { sessionId: true } }),
    ]);
    if (!classData) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    const effectiveBranchId = branchId || classData.branchId;
    if (!effectiveBranchId) {
      return res.status(400).json({ success: false, message: 'Branch ID could not be resolved for class.' });
    }

    const activeSession = sessionId ? Number(sessionId) : globalSetting?.sessionId || 6;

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
      branchId: effectiveBranchId,
      classId: cId,
      subjectId: subId,
      termId: parsedTermId,
      sessionId: activeSession,
      items,
    });

    await syncReportCardOnScoreSave(prisma, {
      branchId: effectiveBranchId,
      classId: cId,
      sectionId: secId,
      sessionId: activeSession,
      studentIds: savedStudentIds,
      publishedBy: req.userId,
    });

    return res.json({
      success: true,
      reportCardUpdatedImmediately: true,
      message: `Successfully saved ${savedStudentIds.length} developmental comment assessments. Report cards updated immediately.`,
      savedCount: savedStudentIds.length,
    });
  } catch (error: any) {
    console.error('[TEACHER] Batch save subject comments error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to save subject comments.' });
  }
}

/**
 * GET /api/teacher/evaluation-matrices
 * Returns all active evaluation matrices created by admin for this school branch
 */
export async function getTeacherEvaluationMatrices(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  try {
    const matrices = await prisma.evaluationMatrix.findMany({
      where: branchId ? { branchId } : {},
      orderBy: [{ isDefault: 'desc' }, { id: 'desc' }],
    });
    const parsed = matrices.map((m: any) => ({
      ...m,
      components: typeof m.components === 'string' ? JSON.parse(m.components) : m.components,
    }));
    return res.json({ success: true, matrices: parsed });
  } catch (error: any) {
    console.error('[TEACHER] Fetch evaluation matrices error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch evaluation matrices.' });
  }
}

/**
 * GET /api/teacher/grading-system
 * Returns the active grading system for the teacher's branch and optional class
 */
export async function getTeacherGradingSystem(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const classId = req.query.classId ? Number(req.query.classId) : null;

  try {
    const scale = await resolveGradingScale(prisma, branchId, classId);
    return res.json({ success: true, scale });
  } catch (error: any) {
    console.error('[TEACHER] Get grading scale error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve grading scale.' });
  }
}

/**
 * POST /api/teacher/marks-entry/ai-distribute
 * Proportionally distributes target scores across active evaluation matrix categories
 */
export async function aiDistributeTeacherMarks(req: Request, res: Response): Promise<Response | void> {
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
        const compKey = comp.code || comp.name;
        const isLast = idx === matrixComponents.length - 1;

        if (isLast) {
          components[compKey] = Math.max(0, Math.round(totalScore - allocatedSum));
        } else {
          const ratio = compMax / matrixTotalMax;
          const assigned = Math.round(totalScore * ratio);
          components[compKey] = assigned;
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
    console.error('[TEACHER] AI marks distribution error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to distribute marks.' });
  }
}

/**
 * POST /api/teacher/marks-entry/batch-save
 * Saves marks entry according to the active evaluation matrix with strict permission checks.
 */
export async function saveTeacherMarksEntryBatch(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, subjectId, sessionId, examId } = req.body;
  const rawMarks = req.body.marks || req.body.entries;

  if (!classId || !subjectId || !Array.isArray(rawMarks)) {
    return res.status(400).json({ success: false, message: 'Invalid batch save payload.' });
  }

  const cId = Number(classId);
  const subId = Number(subjectId);
  const secId = sectionId ? Number(sectionId) : 1;
  const exId = examId ? Number(examId) : 1;

  // Strict Permission Enforcement: Class Teacher or assigned Subject Teacher
  const [canAccess, globalSetting] = await Promise.all([
    canTeacherAccessSubject(prisma, req.teacherId, cId, secId, subId, sessionId, req),
    sessionId ? Promise.resolve(null) : prisma.globalSettings.findFirst({ select: { sessionId: true } }),
  ]);
  if (!canAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: You are not authorized to save marks for this subject and class.',
    });
  }

  try {
    const activeSession = sessionId
      ? Number(sessionId)
      : (globalSetting?.sessionId || 1);
    const resolvedExId = await resolveSessionScopedExamId({
      branchId,
      sessionId: activeSession,
      requestedExamId: examId ? Number(examId) : null,
      preferredTermId: req.body?.termId ? Number(req.body.termId) : null,
    });

    const items = rawMarks
      .map((item: any) => {
        const sId = Number(item.studentId || item.id);
        if (!sId) return null;
        const isAbsentStr = (item.absent || item.isAbsent) ? '1' : '0';
        const compData = item.components || item.componentMarks;
        const markValue = compData ? JSON.stringify(compData) : String(item.mark || '0');
        return {
          studentId: sId,
          mark: markValue,
          absent: isAbsentStr,
        };
      })
      .filter((x): x is { studentId: number; mark: string; absent: string } => x !== null);

    const savedCount = await bulkSaveMarksBatch(prisma, {
      findWhere: {
        classId: cId,
        subjectId: subId,
        examId: resolvedExId,
        sessionId: activeSession,
      },
      branchId: branchId || 1,
      classId: cId,
      sectionId: secId,
      subjectId: subId,
      examId: resolvedExId,
      sessionId: activeSession,
      items,
      updateExamAndSession: true,
    });

    await syncReportCardOnScoreSave(prisma, {
      branchId: branchId || 1,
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
      message: `Scores saved successfully (${savedCount} students updated). Report cards updated immediately.`,
    });
  } catch (error: any) {
    console.error('[TEACHER] Batch save marks error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to save scores.' });
  }
}

/**
 * GET /api/teacher/class-reports
 * Comprehensive Class Teacher Academic Intelligence.
 * Provides:
 *  1. Tabulation Matrix per Exam & Evaluation Matrix Setup
 *  2. Student Performance & Grade Analytics
 *  3. Attendance Overview
 * Strictly scoped to the teacher's authorized classes.
 */
export async function getTeacherClassReports(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId: reqClassId, sectionId: reqSectionId, sessionId: reqSessionId, examId: reqExamId, termId: reqTermId } = req.query;

  if (!reqClassId) {
    return res.status(400).json({ success: false, message: 'classId is required.' });
  }

  const classId = Number(reqClassId);
  const sectionId = reqSectionId ? Number(reqSectionId) : null;

  // Strict access check: teacher must be assigned to this class
  const hasAccess = await hasClassAccess(prisma, req.teacherId, classId, sectionId, req);
  if (!hasAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: You are not authorized to view reports for this class.',
    });
  }

  try {
    const sessionId = await resolveTeacherSession(branchId, reqSessionId ? Number(reqSessionId) : undefined);

    const schoolYears = await prisma.schoolYear.findMany({
      orderBy: { id: 'desc' },
      select: { id: true, schoolYear: true },
    });
    const matchedSy = schoolYears.find((sy) => sy.id === sessionId) || schoolYears[0];
    const activeSessionName = matchedSy?.schoolYear
      ? (matchedSy.schoolYear.toLowerCase().includes('session') ? matchedSy.schoolYear : `${matchedSy.schoolYear} Session`)
      : 'Current Session';
    const sessions = schoolYears.map((sy) => ({
      id: sy.id,
      name: sy.schoolYear.toLowerCase().includes('session') ? sy.schoolYear : `${sy.schoolYear} Session`,
      isCurrent: sy.id === sessionId,
    }));

    // Fetch Class with sections, evaluationMatrix, and gradingScale
    const cls = await prisma.class.findUnique({
      where: { id: classId },
      include: {
        sections: { include: { section: true } },
        evaluationMatrix: true,
        gradingScale: true,
      },
    });

    if (!cls) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    // Resolve Evaluation Matrix for the class directly from the database (zero hardcoding)
    const dbMatrix = await resolveClassEvaluationMatrix(prisma, branchId || cls.branchId, classId);

    // Build authoritative Evaluation Matrix options for the Examination selector
    // (Teachers see the admin-configured evaluation components: e.g. Tabulation, CA1, CA2, Exam)
    const evaluationMatrixExams: Array<{
      id: string;
      name: string;
      displayName: string;
      stage: string;
      maxMarks: number;
      category: string;
      termId?: number | null;
      sessionId?: number;
    }> = [
      {
        id: 'FULL',
        name: `Tabulation Sheet (${dbMatrix.fullMaxMarks} Marks)`,
        displayName: `Tabulation Sheet (Terminal Exam / ${dbMatrix.fullMaxMarks} Marks)`,
        stage: 'FULL',
        maxMarks: dbMatrix.fullMaxMarks,
        category: 'FULL',
        termId: reqTermId ? Number(reqTermId) : 1,
        sessionId,
      },
    ];

    if (dbMatrix.caColumns.length > 1) {
      evaluationMatrixExams.push({
        id: 'COMBINED_CA',
        name: `Continuous Assessment (${dbMatrix.caMaxMarks} Marks)`,
        displayName: `All Continuous Assessments (${dbMatrix.caMaxMarks} Marks)`,
        stage: 'COMBINED_CA',
        maxMarks: dbMatrix.caMaxMarks,
        category: 'CA',
        termId: reqTermId ? Number(reqTermId) : 1,
        sessionId,
      });
    }

    for (const col of dbMatrix.columns) {
      const catLabel = col.category === 'EXAM' ? 'Terminal Examination' : 'Continuous Assessment';
      evaluationMatrixExams.push({
        id: col.code,
        name: `${col.label || col.name || catLabel} (${col.code} - ${col.maxMarks} Marks)`,
        displayName: `${col.label || col.name || catLabel} (${col.code} - ${col.maxMarks} Marks)`,
        stage: col.code,
        maxMarks: col.maxMarks,
        category: col.category,
        termId: reqTermId ? Number(reqTermId) : 1,
        sessionId,
      });
    }

    const activeTermId = reqTermId ? Number(reqTermId) : 1;

    // Determine effective stage from req.query.stage or reqExamId (or evaluation matrix component)
    const reqStageParam = (req.query as any)?.stage ? String((req.query as any).stage).trim().toUpperCase() : null;
    const reqExamParam = reqExamId ? String(reqExamId).trim() : null;

    let effectiveStage = 'FULL';
    if (reqStageParam && reqStageParam !== '' && reqStageParam !== 'UNDEFINED') {
      effectiveStage = reqStageParam;
    } else if (reqExamParam && reqExamParam !== '' && reqExamParam !== 'UNDEFINED') {
      const matchedOpt = evaluationMatrixExams.find(
        (opt) => opt.id.toUpperCase() === reqExamParam.toUpperCase() || opt.stage.toUpperCase() === reqExamParam.toUpperCase()
      );
      if (matchedOpt) {
        effectiveStage = matchedOpt.stage;
      } else if (reqExamParam === 'FULL' || reqExamParam === 'COMBINED_CA' || reqExamParam === 'EXAM' || reqExamParam === 'CA') {
        effectiveStage = reqExamParam;
      }
    }

    const selectedExamId: any = effectiveStage;
    const formattedExams = evaluationMatrixExams;

    const {
      activeStage,
      activeColumns: resolvedComponents,
      activeMaxMarks: subjectMaxMarks,
      isCaOnlyStage,
    } = resolveActiveMatrixColumnsForStage(dbMatrix, effectiveStage);

    // Resolve Grading Scale
    const gradingScaleData = await resolveGradingScale(prisma, branchId || cls.branchId || 1, classId);

    // 1. Enrolled students currently active in this session
    const enrollWhere: any = {
      classId,
      sessionId,
      isAlumni: { not: 1 },
      student: { active: true },
      ...(branchId ? { branchId } : {}),
    };
    if (sectionId) enrollWhere.sectionId = sectionId;

    let enrolls = await prisma.enroll.findMany({
      where: enrollWhere,
      include: {
        student: {
          include: {
            parent: {
              include: {
                user: { select: { username: true, rawPassword: true } },
              },
            },
            user: {
              select: { username: true, rawPassword: true, active: true, lastLogin: true },
            },
          },
        },
        section: { select: { id: true, name: true } },
      },
      orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
    });

    // Exclude students who have since been promoted or transferred to another class in this session
    const candidateStudentIds = Array.from(new Set(enrolls.map((e) => e.studentId)));
    if (candidateStudentIds.length > 0) {
      const latestEnrolls = await prisma.enroll.findMany({
        where: {
          studentId: { in: candidateStudentIds },
          sessionId,
          ...(branchId ? { branchId } : {}),
          isAlumni: { not: 1 },
        },
        orderBy: { id: 'desc' },
      });

      const latestClassByStudent = new Map<number, number>();
      for (const le of latestEnrolls) {
        if (!latestClassByStudent.has(le.studentId)) {
          latestClassByStudent.set(le.studentId, le.classId);
        }
      }

      enrolls = enrolls.filter((e) => {
        const currentActiveClsId = latestClassByStudent.get(e.studentId);
        return currentActiveClsId === classId;
      });
    }

    // Deduplicate students by ID
    const dedupedEnrolls: typeof enrolls = [];
    const seenStudents = new Set<number>();
    for (const e of enrolls) {
      if (e.student && !seenStudents.has(e.student.id)) {
        seenStudents.add(e.student.id);
        dedupedEnrolls.push(e);
      }
    }
    enrolls = dedupedEnrolls;

    const studentIds = enrolls.map((e) => e.student.id);

    // 2. Attendance stats strictly for this session and classroom
    const attendances = await prisma.attendance.findMany({
      where: {
        classId,
        studentId: { in: studentIds },
        sessionId,
        ...(sectionId ? { sectionId } : {}),
        ...(branchId ? { branchId } : {}),
      },
      select: {
        id: true,
        studentId: true,
        status: true,
        attendanceDate: true,
      },
    });

    const attendanceSummary: Record<number, { present: number; absent: number; total: number; rate: number }> = {};
    studentIds.forEach((sId) => {
      attendanceSummary[sId] = { present: 0, absent: 0, total: 0, rate: 100 };
    });

    attendances.forEach((att) => {
      const summary = attendanceSummary[att.studentId];
      if (summary) {
        summary.total++;
        if (att.status === 'P' || att.status === 'PRESENT') {
          summary.present++;
        } else if (att.status === 'A' || att.status === 'ABSENT') {
          summary.absent++;
        }
      }
    });

    Object.values(attendanceSummary).forEach((s) => {
      if (s.total > 0) {
        s.rate = Math.round((s.present / s.total) * 100);
      }
    });

    // 3. Subjects currently offered by this class in this session and academic term
    const classSubjectAssigns = await prisma.subjectAssign.findMany({
      where: {
        classId,
        sessionId,
        ...(sectionId ? { sectionId } : {}),
        ...(branchId ? { branchId } : {}),
      },
      include: {
        subject: {
          select: {
            id: true,
            name: true,
            subjectCode: true,
          },
        },
      },
      orderBy: { subject: { name: 'asc' } },
    });

    let effectiveSubjectAssigns = classSubjectAssigns;
    if (effectiveSubjectAssigns.length === 0 && sectionId) {
      effectiveSubjectAssigns = await prisma.subjectAssign.findMany({
        where: {
          classId,
          sessionId,
          ...(branchId ? { branchId } : {}),
        },
        include: {
          subject: {
            select: {
              id: true,
              name: true,
              subjectCode: true,
            },
          },
        },
        orderBy: { subject: { name: 'asc' } },
      });
    }

    // Subjects with marks recorded for this class and session
    const markSubjects = await prisma.mark.findMany({
      where: {
        studentId: { in: studentIds },
        classId,
        sessionId,
      },
      select: {
        subjectId: true,
        subject: {
          select: {
            id: true,
            name: true,
            subjectCode: true,
          },
        },
      },
      distinct: ['subjectId'],
    });

    // Subjects with student component scores for this session and active term
    const componentSubjects = await prisma.studentComponentScore.findMany({
      where: {
        classId,
        sessionId,
        studentId: { in: studentIds },
        termId: activeTermId,
      },
      select: {
        subjectId: true,
        subject: {
          select: {
            id: true,
            name: true,
            subjectCode: true,
          },
        },
      },
      distinct: ['subjectId'],
    });

    // Combine and deduplicate offered subjects
    // Include all subjects assigned to this class, plus all subjects with marks entered by teachers for this exam
    const offeredSubjectMap = new Map<number, { id: number; name: string; code: string; subjectCode: string }>();

    for (const sa of effectiveSubjectAssigns) {
      if (sa.subject && !offeredSubjectMap.has(sa.subject.id)) {
        offeredSubjectMap.set(sa.subject.id, {
          id: sa.subject.id,
          name: sa.subject.name,
          code: sa.subject.subjectCode,
          subjectCode: sa.subject.subjectCode,
        });
      }
    }

    for (const ms of markSubjects) {
      if (ms.subject && !offeredSubjectMap.has(ms.subject.id)) {
        offeredSubjectMap.set(ms.subject.id, {
          id: ms.subject.id,
          name: ms.subject.name,
          code: ms.subject.subjectCode,
          subjectCode: ms.subject.subjectCode,
        });
      }
    }

    for (const cs of componentSubjects) {
      if (cs.subject && !offeredSubjectMap.has(cs.subject.id)) {
        offeredSubjectMap.set(cs.subject.id, {
          id: cs.subject.id,
          name: cs.subject.name,
          code: cs.subject.subjectCode,
          subjectCode: cs.subject.subjectCode,
        });
      }
    }

    const offeredSubjects = Array.from(offeredSubjectMap.values()).sort((a, b) => a.name.localeCompare(b.name));

    // 4. Academic Marks for this Class and Session (unified across all exam records)
    const rawMarks = await prisma.mark.findMany({
      where: {
        studentId: { in: studentIds },
        classId,
        sessionId,
      },
      select: {
        id: true,
        studentId: true,
        subjectId: true,
        mark: true,
        cbtMark: true,
        absent: true,
        examId: true,
      },
      orderBy: { id: 'desc' },
    });

    // Group and merge marks by studentId and subjectId to unify scores saved across any exam record
    const marksByStudentSubject = new Map<string, any[]>();
    for (const r of rawMarks) {
      const key = `${r.studentId}_${r.subjectId}`;
      if (!marksByStudentSubject.has(key)) {
        marksByStudentSubject.set(key, []);
      }
      marksByStudentSubject.get(key)!.push(r);
    }

    const mergedMarkByStudentSubject = new Map<string, any>();
    for (const [key, recordList] of marksByStudentSubject.entries()) {
      if (recordList.length === 1) {
        mergedMarkByStudentSubject.set(key, recordList[0]);
        continue;
      }

      const mergedComponents: Record<string, any> = {};
      let hasValidScore = false;
      let cbtMarkVal: string | null = null;
      let isAbsent: string | boolean | null = null;

      for (const r of recordList) {
        if (r.absent === '1' || r.absent === true) isAbsent = '1';
        if (r.cbtMark && !cbtMarkVal) cbtMarkVal = r.cbtMark;

        if (r.mark) {
          const trimmed = String(r.mark).trim();
          if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
              const parsed = JSON.parse(trimmed);
              if (parsed && typeof parsed === 'object') {
                for (const [k, v] of Object.entries(parsed)) {
                  if (v !== null && v !== undefined && String(v).trim() !== '') {
                    const num = parseFloat(String(v));
                    if (!isNaN(num)) {
                      if (mergedComponents[k] === undefined || (mergedComponents[k] === 0 && num > 0)) {
                        mergedComponents[k] = num;
                        hasValidScore = true;
                      }
                    }
                  }
                }
              }
            } catch {
              // ignore
            }
          } else {
            const num = parseFloat(trimmed);
            if (!isNaN(num) && num > 0 && Object.keys(mergedComponents).length === 0) {
              mergedComponents['EXAM'] = num;
              hasValidScore = true;
            }
          }
        }
      }

      mergedMarkByStudentSubject.set(key, {
        id: recordList[0].id,
        studentId: recordList[0].studentId,
        subjectId: recordList[0].subjectId,
        mark: hasValidScore ? JSON.stringify(mergedComponents) : recordList[0].mark,
        cbtMark: cbtMarkVal || recordList[0].cbtMark,
        absent: isAbsent,
        examId: recordList[0].examId,
      });
    }

    // Component scores recorded via Evaluation Matrix for this class, session, and active term
    const compScores = await prisma.studentComponentScore.findMany({
      where: {
        classId,
        studentId: { in: studentIds },
        sessionId,
        termId: activeTermId,
      },
      select: {
        studentId: true,
        subjectId: true,
        cbtScore: true,
        theoryScore: true,
        totalScore: true,
        assessmentComponent: { select: { slot: true, name: true } },
      },
    });

    const [commentaries, schoolBranding, montessoriRows] = await Promise.all([
      prisma.studentCommentary.findMany({
        where: {
          studentId: { in: studentIds },
          sessionId,
        },
        select: {
          studentId: true,
          remark: true,
          reviewNotes: true,
          status: true,
        },
      }),
      resolveSchoolReportBranding(prisma, branchId, {
        classId,
        sectionId: sectionId || undefined,
        sessionId,
      }),
      prisma.montessoriAssessment.findMany({
        where: {
          studentId: { in: studentIds },
          sessionId,
        },
      }),
    ]);

    const commentaryByStudent = new Map<number, { remark: string; reviewNotes: string | null }>();
    commentaries.forEach((c) => {
      commentaryByStudent.set(c.studentId, { remark: c.remark, reviewNotes: c.reviewNotes });
    });

    const montByStudent = new Map<number, any>();
    montessoriRows.forEach((m) => {
      montByStudent.set(m.studentId, m);
    });

    // Build Tabulation Matrix & Total Score Summary strictly from the DB EvaluationMatrix
    const tabulationRows = enrolls.map((e) => {
      const sId = e.student.id;
      const studentMarks: Record<number, number> = {};
      const subjectBreakdowns: Record<number, any> = {};
      const subjectGrades: Record<number, any> = {};
      let totalScore = 0;
      let totalMaxMarksForValid = 0;
      let studentTotalCA = 0;
      let studentTotalExam = 0;
      let subjectCount = 0;

      offeredSubjects.forEach((sub) => {
        const markRecord = mergedMarkByStudentSubject.get(`${sId}_${sub.id}`) || null;
        const studentComps = compScores
          .filter((c) => c.studentId === sId && c.subjectId === sub.id)
          .map((cs) => ({
            slotOrName: cs.assessmentComponent?.slot || cs.assessmentComponent?.name || 'component',
            score: Number(cs.totalScore ?? (Number(cs.cbtScore || 0) + Number(cs.theoryScore || 0))),
          }));

        const mapped = mapStudentMarkToMatrix(markRecord, dbMatrix, activeStage, studentComps);
        const score = mapped.stageTotal;

        const componentsMap: Record<string, any> = {
          ...mapped.componentScores,
          caTotal: mapped.caTotal,
          examScore: isCaOnlyStage ? 0 : mapped.examTotal,
          practicalScore: mapped.practicalTotal,
          totalScore: mapped.stageTotal,
          fullTotal: mapped.fullTotal,
          maxMarks: mapped.effectiveMaxMarks || subjectMaxMarks,
        };

        studentTotalCA += mapped.caTotal;
        studentTotalExam += isCaOnlyStage ? 0 : mapped.examTotal;

        studentMarks[sub.id] = score;
        subjectBreakdowns[sub.id] = componentsMap;
        subjectGrades[sub.id] = calculateGradeFromRanges(mapped.normalizedPercentage, gradingScaleData.ranges);
        totalScore += score;
        if (mapped.hasValidScore) {
          subjectCount++;
          totalMaxMarksForValid += mapped.effectiveMaxMarks || subjectMaxMarks;
        }
      });

      const rawAverageScore =
        subjectCount > 0
          ? Math.round((totalScore / subjectCount) * 10) / 10
          : offeredSubjects.length > 0
            ? Math.round((totalScore / offeredSubjects.length) * 10) / 10
            : 0;
      const averageScore =
        subjectCount > 0 && totalMaxMarksForValid > 0
          ? Math.round(((totalScore / totalMaxMarksForValid) * 100) * 10) / 10
          : offeredSubjects.length > 0 && subjectMaxMarks > 0
            ? Math.round(((rawAverageScore / subjectMaxMarks) * 100) * 10) / 10
            : rawAverageScore;
      const overallGrade = calculateGradeFromRanges(averageScore, gradingScaleData.ranges);

      const s = e.student;
      const p = s.parent;
      const comm = commentaryByStudent.get(sId);
      const mont = montByStudent.get(sId);

      return {
        studentId: sId,
        firstName: s.firstName,
        lastName: s.lastName,
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        registerNo: s.registerNo || 'N/A',
        rollNo: e.roll,
        gender: s.gender || 'N/A',
        photo: s.photo || null,
        birthday: s.birthday || null,
        sectionName: e.section?.name || 'Main',
        marks: studentMarks,
        subjectScores: studentMarks,
        subjectBreakdowns,
        subjectGrades,
        totalScore: Math.round(totalScore * 10) / 10,
        totalCA: Math.round(studentTotalCA * 10) / 10,
        totalExam: Math.round(studentTotalExam * 10) / 10,
        rawAverageScore,
        averageScore,
        subjectMaxMarks,
        grade: overallGrade.grade,
        gradeRemark: overallGrade.remark,
        gradeColor: overallGrade.color,
        attendanceRate: attendanceSummary[sId]?.rate ?? 100,
        attendanceSummary: attendanceSummary[sId] || { present: 0, absent: 0, total: 0, rate: 100 },
        teacherComment: comm?.remark || '',
        principalComment: comm?.reviewNotes || '',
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
        // Credential details
        studentUsername: s.user?.username || `${(s.firstName || '').toLowerCase()}.${(s.lastName || '').toLowerCase()}`,
        studentPassword: s.user?.rawPassword || 'Pass@123',
        userActive: s.user?.active ?? true,
        lastLogin: s.user?.lastLogin || null,
        parentName: p?.name || 'N/A',
        parentPhone: p?.mobileno || 'N/A',
        parentEmail: p?.email || 'N/A',
        parentUsername: p?.user?.username || null,
        parentPassword: p?.user?.rawPassword || 'Pass@123',
      };
    });

    // Rank students by totalScore
    tabulationRows.sort((a, b) => b.totalScore - a.totalScore);
    const rankedRows = tabulationRows.map((row, idx) => ({
      ...row,
      position: idx + 1,
    }));

    // Calculate class level statistics
    const totalStudents = rankedRows.length;
    const overallClassAverage = totalStudents > 0
      ? Math.round(rankedRows.reduce((acc, r) => acc + r.averageScore, 0) / totalStudents)
      : 0;
    const highestTotalScore = rankedRows[0]?.totalScore || 0;
    const lowestTotalScore = rankedRows[totalStudents - 1]?.totalScore || 0;
    const passCount = rankedRows.filter((r) => r.averageScore >= 50).length;
    const passRate = totalStudents > 0 ? Math.round((passCount / totalStudents) * 100) : 0;

    // Grade distribution counts
    const gradeDistribution: Record<string, number> = {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      F: 0,
    };
    rankedRows.forEach((r) => {
      const g = (r.grade || 'F').toUpperCase();
      if (gradeDistribution[g] !== undefined) {
        gradeDistribution[g]++;
      } else {
        gradeDistribution.F++;
      }
    });

    // Top performers (Honor Roll / Podium)
    const topPerformers = rankedRows.slice(0, 3).map((r) => ({
      position: r.position,
      studentId: r.studentId,
      name: r.name,
      registerNo: r.registerNo,
      totalScore: r.totalScore,
      averageScore: r.averageScore,
      grade: r.grade,
      gradeColor: r.gradeColor,
    }));

    // Subject difficulty & average breakdown (pass threshold normalized against subjectMaxMarks from DB)
    const passScoreThreshold = subjectMaxMarks > 0 ? subjectMaxMarks * 0.5 : 50;
    const subjectStats = offeredSubjects.map((sub) => {
      const scores = rankedRows.map((r) => r.marks[sub.id] || 0);
      const subTotal = scores.reduce((a, b) => a + b, 0);
      const avg = totalStudents > 0 ? Math.round((subTotal / totalStudents) * 10) / 10 : 0;
      const highest = scores.length > 0 ? Math.max(...scores) : 0;
      const subPassCount = scores.filter((s) => s >= passScoreThreshold).length;
      const subPassRate = totalStudents > 0 ? Math.round((subPassCount / totalStudents) * 100) : 0;
      return {
        subjectId: sub.id,
        name: sub.name,
        code: sub.code,
        average: avg,
        maxMarks: subjectMaxMarks,
        highest,
        passRate: subPassRate,
      };
    });

    const summaryPayload = {
      id: cls.id,
      classId: cls.id,
      name: cls.name,
      className: cls.name,
      sectionId,
      sectionName: cls.sections.find((s) => s.sectionId === sectionId)?.section?.name || 'All Sections',
      sessionId,
      sessionName: activeSessionName,
      termId: activeTermId,
      totalStudents,
      classAverage: overallClassAverage,
      highestScore: highestTotalScore,
      lowestScore: lowestTotalScore,
      passRate,
      passCount,
      subjectMaxMarks,
      caMaxMarks: dbMatrix.caMaxMarks,
      fullMaxMarks: dbMatrix.fullMaxMarks,
      stage: activeStage,
    };

    return res.json({
      success: true,
      schoolBranding,
      classInfo: summaryPayload,
      classSummary: summaryPayload,
      selectedExamId,
      sessionId,
      termId: activeTermId,
      stage: activeStage,
      isCaOnlyStage,
      subjectMaxMarks,
      caMaxMarks: dbMatrix.caMaxMarks,
      fullMaxMarks: dbMatrix.fullMaxMarks,
      examMaxMarks: dbMatrix.examMaxMarks,
      activeSession: {
        id: matchedSy ? matchedSy.id : sessionId,
        name: activeSessionName,
      },
      sessions,
      exams: formattedExams,
      assessmentComponents: resolvedComponents,
      allMatrixColumns: dbMatrix.columns,
      evaluationMatrix: {
        id: dbMatrix.id,
        name: dbMatrix.name,
        code: dbMatrix.code,
        generalHeading: dbMatrix.generalHeading,
        totalMarks: dbMatrix.fullMaxMarks,
        caMaxMarks: dbMatrix.caMaxMarks,
        examMaxMarks: dbMatrix.examMaxMarks,
        components: dbMatrix.columns,
        activeComponents: resolvedComponents,
      },
      gradingScale: {
        id: gradingScaleData.id,
        name: gradingScaleData.name,
        ranges: gradingScaleData.ranges,
      },
      offeredSubjects,
      tabulation: rankedRows,
      performance: {
        totalStudents,
        classAverage: overallClassAverage,
        highestScore: highestTotalScore,
        lowestScore: lowestTotalScore,
        passCount,
        passRate,
        gradeDistribution,
        topPerformers,
        subjectStats,
      },
      attendanceOverview: {
        totalDaysRecorded:
          attendances.length > 0
            ? new Set(
                attendances.map((a: any) =>
                  a.attendanceDate ? new Date(a.attendanceDate).toISOString().split('T')[0] : ''
                )
              ).size
            : 0,
        averageAttendanceRate:
          totalStudents > 0
            ? Math.round(Object.values(attendanceSummary).reduce((a, b) => a + b.rate, 0) / totalStudents)
            : 100,
      },
    });
  } catch (error: any) {
    console.error('[TEACHER] Class reports error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to generate class reports.' });
  }
}

/**
 * GET /api/teacher/class-credentials
 * Allows teachers to view login usernames and passwords for students in their assigned classes.
 */
export async function getTeacherClassCredentials(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId: reqClassId, sectionId: reqSectionId, sessionId: reqSessionId } = req.query;

  if (!reqClassId) {
    return res.status(400).json({ success: false, message: 'classId is required.' });
  }

  const classId = Number(reqClassId);
  const sectionId = reqSectionId ? Number(reqSectionId) : null;

  const hasAccess = await hasClassAccess(prisma, req.teacherId, classId, sectionId, req);
  if (!hasAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: You are not authorized to view credentials for this class.',
    });
  }

  try {
    const cls = await prisma.class.findUnique({
      where: { id: classId },
      include: { sections: { include: { section: true } } },
    });

    if (!cls) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    const sessionId = await resolveTeacherSession(branchId, reqSessionId ? Number(reqSessionId) : undefined);

    const enrollWhere: any = {
      classId,
      isAlumni: { not: 1 },
      student: { active: true },
      sessionId,
      ...(branchId ? { branchId } : {}),
    };
    if (sectionId) enrollWhere.sectionId = sectionId;

    let enrolls = await prisma.enroll.findMany({
      where: enrollWhere,
      include: {
        student: {
          include: {
            user: { select: { username: true, rawPassword: true, active: true, lastLogin: true } },
            parent: {
              include: {
                user: { select: { username: true, rawPassword: true, active: true } },
              },
            },
          },
        },
        section: { select: { id: true, name: true } },
      },
      orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
    });

    // Deduplicate students
    const dedupedEnrolls: typeof enrolls = [];
    const seenStudents = new Set<number>();
    for (const e of enrolls) {
      if (e.student && !seenStudents.has(e.student.id)) {
        seenStudents.add(e.student.id);
        dedupedEnrolls.push(e);
      }
    }
    enrolls = dedupedEnrolls;

    const credentials = enrolls.map((e) => {
      const s = e.student;
      const p = s.parent;
      return {
        studentId: s.id,
        rollNo: e.roll,
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        firstName: s.firstName,
        lastName: s.lastName,
        registerNo: s.registerNo || 'N/A',
        gender: s.gender || 'N/A',
        className: cls.name,
        sectionName: e.section?.name || 'Main',
        studentUsername: s.user?.username || `${(s.firstName || '').toLowerCase()}.${(s.lastName || '').toLowerCase()}`,
        studentPassword: s.user?.rawPassword || 'Pass@123',
        userActive: s.user?.active ?? true,
        lastLogin: s.user?.lastLogin || null,
        parentName: p?.name || 'N/A',
        parentPhone: p?.mobileno || 'N/A',
        parentEmail: p?.email || 'N/A',
        parentRelation: p?.relation || 'Parent',
        parentUsername: p?.user?.username || null,
        parentPassword: p?.user?.rawPassword || 'Pass@123',
      };
    });

    return res.json({
      success: true,
      classInfo: {
        id: cls.id,
        name: cls.name,
        sectionId,
        sectionName: sectionId
          ? cls.sections.find((s) => s.sectionId === sectionId)?.section?.name || 'Section'
          : 'All Sections',
        totalStudents: credentials.length,
      },
      credentials,
    });
  } catch (error: any) {
    console.error('[TEACHER] Fetch class credentials error:', error);
    return res.status(500).json({ success: false, message: 'Failed to fetch student credentials.' });
  }
}

/**
 * GET /api/teacher/class-credentials/export-pdf
 * Generates an official PDF batch login slip for all students in the assigned class.
 */
export async function exportTeacherClassCredentialsPdf(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId: reqClassId, sectionId: reqSectionId, sessionId: reqSessionId } = req.query;

  if (!reqClassId) {
    return res.status(400).json({ success: false, message: 'classId is required.' });
  }

  const classId = Number(reqClassId);
  const sectionId = reqSectionId ? Number(reqSectionId) : null;

  const hasAccess = await hasClassAccess(prisma, req.teacherId, classId, sectionId, req);
  if (!hasAccess) {
    return res.status(403).json({
      success: false,
      message: 'Access Denied: You are not authorized to export credentials for this class.',
    });
  }

  try {
    const cls = await prisma.class.findUnique({
      where: { id: classId },
      include: { sections: { include: { section: true } } },
    });

    if (!cls) {
      return res.status(404).json({ success: false, message: 'Class not found.' });
    }

    const branch = branchId ? await prisma.branch.findUnique({ where: { id: branchId } }) : null;

    const sessionId = await resolveTeacherSession(branchId, reqSessionId ? Number(reqSessionId) : undefined);

    const enrollWhere: any = {
      classId,
      isAlumni: 0,
      student: { active: true },
      sessionId,
      ...(branchId ? { branchId } : {}),
    };
    if (sectionId) enrollWhere.sectionId = sectionId;

    let enrolls = await prisma.enroll.findMany({
      where: enrollWhere,
      include: {
        student: {
          include: {
            user: { select: { username: true, rawPassword: true } },
            parent: {
              include: {
                user: { select: { username: true, rawPassword: true } },
              },
            },
          },
        },
        section: { select: { id: true, name: true } },
      },
      orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
    });

    // Deduplicate students
    const dedupedEnrolls: typeof enrolls = [];
    const seenStudents = new Set<number>();
    for (const e of enrolls) {
      if (e.student && !seenStudents.has(e.student.id)) {
        seenStudents.add(e.student.id);
        dedupedEnrolls.push(e);
      }
    }
    enrolls = dedupedEnrolls;

    const slips = enrolls.map((e) => {
      const s = e.student;
      const p = s.parent;
      return {
        studentName: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        registerNo: s.registerNo || '',
        studentUsername: s.user?.username || `${(s.firstName || '').toLowerCase()}.${(s.lastName || '').toLowerCase()}`,
        studentPassword: s.user?.rawPassword || 'Pass@123',
        parentName: p ? p.name : '',
        parentRelation: p ? p.relation : 'Parent',
        parentUsername: p?.user?.username || null,
        parentPassword: p?.user?.rawPassword || 'Pass@123',
        isExistingParent: false,
      };
    });

    const targetSection = sectionId ? cls.sections.find((s) => s.sectionId === sectionId)?.section : null;

    const pdfBuffer = await generateBatchClassCredentialSlipsPdf({
      schoolName: branch?.name || 'Ugbekun Academy',
      branchCode: branch?.code || '',
      className: cls.name,
      sectionName: targetSection ? targetSection.name : 'All Sections',
      slips,
      loginUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
    });

    const safeClassName = cls.name.replace(/\s+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Batch_Login_Slips_${safeClassName}.pdf`);
    return res.send(pdfBuffer);
  } catch (error: any) {
    console.error('[TEACHER] Export batch credentials PDF error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate batch login slips PDF.' });
  }
}

/**
 * GET /api/teacher/marks-entry/cbt-attempts
 * Workflow 3 Auto-Fill Endpoint:
 * Fetches clean roster-indexed scores for a specific CBT slot (e.g. CBT1, CBT2, CBT_EXAM)
 * or specific assessmentComponentId.
 */
export async function getTeacherCbtAttempts(req: Request, res: Response): Promise<Response | void> {
  const branchId = req.branchId;
  const { classId, sectionId, subjectId, slot, assessmentComponentId, sessionId } = req.query;

  if (!classId || !subjectId) {
    return res.status(400).json({ success: false, message: 'classId and subjectId are required.' });
  }

  const cId = Number(classId);
  const subId = Number(subjectId);
  const secId = sectionId ? Number(sectionId) : undefined;
  const targetSlot = slot ? String(slot).trim().toUpperCase() : undefined;
  const targetComponentId = assessmentComponentId ? Number(assessmentComponentId) : undefined;

  // Strict permission check for teacher
  if (req.teacherId) {
    const canAccess = await canTeacherAccessSubject(prisma, req.teacherId, cId, secId, subId, sessionId ? Number(sessionId) : undefined, req);
    if (!canAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access Denied: You are not authorized to access marks for this subject and class.',
      });
    }
  }

  try {
    let activeSession = sessionId ? Number(sessionId) : undefined;
    if (!activeSession) {
      const globalSetting = await prisma.globalSettings.findFirst();
      activeSession = globalSetting?.sessionId || 5;
    }

    // Step 1: Fetch enrolled students
    const enrolls = await prisma.enroll.findMany({
      where: {
        classId: cId,
        sessionId: activeSession,
        ...(secId ? { sectionId: secId } : {}),
        ...(branchId ? { branchId } : {}),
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
          },
        },
      },
      orderBy: [{ roll: 'asc' }, { student: { lastName: 'asc' } }],
    });

    const studentMap = new Map<number, any>();
    enrolls.forEach((e) => {
      if (e.student && !studentMap.has(e.studentId)) {
        studentMap.set(e.studentId, e.student);
      }
    });

    const studentIds = Array.from(studentMap.keys());

    // Step 2: Fetch Active Exam Setup configured by School Admin
    const activeExamSetup = await prisma.examSetup.findFirst({
      where: {
        ...(branchId ? { branchId } : {}),
        ...(activeSession ? { sessionId: activeSession } : {}),
        isActive: true,
      },
      include: {
        components: {
          orderBy: { order: 'asc' },
        },
      },
      orderBy: { id: 'desc' },
    });

    // Step 3: Fetch all CBT Distributions for this class & subject
    const allDists = await prisma.cbtDistribution.findMany({
      where: {
        classId: cId,
        subjectId: subId,
        ...(branchId ? { branchId } : {}),
      },
      include: {
        assessmentComponent: true,
        onlineExam: {
          select: { id: true, title: true, questions: true },
        },
      },
      orderBy: { id: 'desc' },
    });

    // Step 4: Fetch all Online Exams for this class & subject
    const allOnlineExams = await prisma.onlineExam.findMany({
      where: {
        classId: cId,
        subjectId: subId,
        ...(branchId ? { branchId } : {}),
      },
      select: { id: true, title: true, questions: true },
      orderBy: { id: 'desc' },
    });

    // Collect all online exam IDs
    const allExamIds = Array.from(
      new Set([
        ...allDists.map((d) => d.onlineExamId).filter(Boolean),
        ...allOnlineExams.map((e) => e.id),
      ])
    ) as number[];

    // Fetch all submissions for these online exams
    let allSubmissions: any[] = [];
    if (allExamIds.length > 0 && studentIds.length > 0) {
      allSubmissions = await prisma.onlineExamSubmission.findMany({
        where: {
          onlineExamId: { in: allExamIds },
          studentId: { in: studentIds },
        },
        select: {
          id: true,
          onlineExamId: true,
          studentId: true,
          totalMark: true,
          submittedAt: true,
          createdAt: true,
        },
      });
    }

    // Index submissions by onlineExamId -> studentId -> submission
    const examSubMap = new Map<number, Map<number, any>>();
    for (const sub of allSubmissions) {
      if (!examSubMap.has(sub.onlineExamId)) {
        examSubMap.set(sub.onlineExamId, new Map());
      }
      examSubMap.get(sub.onlineExamId)!.set(sub.studentId, sub);
    }

    // Helper to calculate student scores for a given onlineExamId and maxMarks
    const buildStudentScores = (onlineExamId: number | null, maxMarks: number) => {
      const subMap = onlineExamId ? examSubMap.get(onlineExamId) : null;
      return studentIds.map((stId) => {
        const student = studentMap.get(stId);
        const sub = subMap ? subMap.get(stId) : null;
        const hasSubmission = Boolean(sub && sub.totalMark !== null && sub.totalMark !== undefined);
        const rawScore = hasSubmission ? Number(Number(sub.totalMark).toFixed(1)) : null;
        const isAbsent = !hasSubmission;
        const percentage = hasSubmission && maxMarks > 0 ? Number(((rawScore! / maxMarks) * 100).toFixed(1)) : null;

        return {
          studentId: stId,
          firstName: student?.firstName,
          lastName: student?.lastName,
          name: `${student?.lastName}, ${student?.firstName}`,
          registerNo: student?.registerNo || 'N/A',
          rawScore,
          isAbsent,
          percentage,
          submissionId: sub?.id || null,
          submittedAt: sub?.submittedAt || sub?.createdAt || null,
        };
      });
    };

    // Step 5: Build dynamic Exam Setup Options
    const options: Array<{
      key: string;
      title: string;
      slot: string;
      componentId: number | null;
      componentName: string;
      maxMarks: number;
      category: string;
      onlineExamId: number | null;
      attemptsFound: number;
      scores: any[];
    }> = [];

    // If activeExamSetup has components, map them directly
    if (activeExamSetup && activeExamSetup.components && activeExamSetup.components.length > 0) {
      for (const comp of activeExamSetup.components) {
        // Find matching distribution
        const matchedDist =
          allDists.find((d) => d.assessmentComponentId === comp.id) ||
          allDists.find((d) => d.targetSlot && comp.slot && d.targetSlot.toUpperCase() === comp.slot.toUpperCase()) ||
          allDists.find((d) => new RegExp(comp.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(d.title));

        // Find matching online exam
        const matchedExam =
          (matchedDist?.onlineExamId ? allOnlineExams.find((e) => e.id === matchedDist.onlineExamId) : null) ||
          allOnlineExams.find((e) => new RegExp(comp.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(e.title)) ||
          (matchedDist?.onlineExam ? { id: matchedDist.onlineExam.id, title: matchedDist.onlineExam.title } : null);

        const examId = matchedExam?.id || matchedDist?.onlineExamId || null;
        const subMap = examId ? examSubMap.get(examId) : null;
        const attemptsFound = subMap ? subMap.size : 0;
        const maxMarks = comp.weight || 20.0;
        const scores = buildStudentScores(examId, maxMarks);

        options.push({
          key: `setup_${comp.id}`,
          title: comp.name,
          slot: comp.slot || (comp.category === 'EXAM' ? 'CBT_EXAM' : 'CBT1'),
          componentId: comp.id,
          componentName: comp.name,
          maxMarks,
          category: comp.category || 'CA',
          onlineExamId: examId,
          attemptsFound,
          scores,
        });
      }
    }

    // Also include any standalone CBT distributions or online exams not mapped yet
    for (const dist of allDists) {
      const alreadyMapped = options.some((o) => o.onlineExamId === dist.onlineExamId || o.title.toLowerCase() === dist.title.toLowerCase());
      if (!alreadyMapped) {
        const examId = dist.onlineExamId || null;
        const subMap = examId ? examSubMap.get(examId) : null;
        const attemptsFound = subMap ? subMap.size : 0;
        const maxMarks = dist.assessmentComponent?.weight || 20.0;
        const scores = buildStudentScores(examId, maxMarks);

        options.push({
          key: `dist_${dist.id}`,
          title: dist.title,
          slot: dist.targetSlot || 'CBT1',
          componentId: dist.assessmentComponentId || null,
          componentName: dist.title,
          maxMarks,
          category: /exam|terminal/i.test(dist.title) ? 'EXAM' : 'CA',
          onlineExamId: examId,
          attemptsFound,
          scores,
        });
      }
    }

    // Default slots fallback if options is empty
    if (options.length === 0) {
      const defaultSlots = [
        { key: 'CBT1', title: 'CBT 1', slot: 'CBT1', componentName: 'Continuous Assessment 1', maxMarks: 10, category: 'CA' },
        { key: 'CBT2', title: 'CBT 2', slot: 'CBT2', componentName: 'Continuous Assessment 2', maxMarks: 10, category: 'CA' },
        { key: 'CBT_EXAM', title: 'Terminal CBT Exam', slot: 'CBT_EXAM', componentName: 'Terminal Examination', maxMarks: 30, category: 'EXAM' },
      ];

      for (const ds of defaultSlots) {
        const matchedExam = allOnlineExams.find((e) =>
          ds.slot === 'CBT1' ? /cbt[\s_-]*1|ca[\s_-]*1/i.test(e.title) :
          ds.slot === 'CBT2' ? /cbt[\s_-]*2|ca[\s_-]*2/i.test(e.title) :
          /exam|terminal/i.test(e.title)
        );
        const examId = matchedExam?.id || null;
        const subMap = examId ? examSubMap.get(examId) : null;
        const attemptsFound = subMap ? subMap.size : 0;
        const scores = buildStudentScores(examId, ds.maxMarks);

        options.push({
          key: ds.key,
          title: ds.title,
          slot: ds.slot,
          componentId: null,
          componentName: ds.componentName,
          maxMarks: ds.maxMarks,
          category: ds.category,
          onlineExamId: examId,
          attemptsFound,
          scores,
        });
      }
    }

    // Step 6: Resolve specific target if requested
    let matchedOption = options[0];
    if (targetComponentId) {
      matchedOption = options.find((o) => o.componentId === targetComponentId) || matchedOption;
    } else if (targetSlot) {
      matchedOption =
        options.find((o) => o.slot.toUpperCase() === targetSlot.toUpperCase()) ||
        options.find((o) => new RegExp(targetSlot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(o.title)) ||
        matchedOption;
    }

    return res.json({
      success: true,
      slot: targetSlot || matchedOption?.slot || 'CBT1',
      assessmentComponentId: matchedOption?.componentId || null,
      distributionId: null,
      onlineExamId: matchedOption?.onlineExamId || null,
      examTitle: matchedOption?.title || 'CBT Online Assessment',
      maxMarks: matchedOption?.maxMarks || 20.0,
      totalStudents: studentIds.length,
      submittedCount: matchedOption?.attemptsFound || 0,
      scores: matchedOption?.scores || buildStudentScores(null, 20.0),
      options,
    });
  } catch (error: any) {
    console.error('[TEACHER] Error fetching CBT attempts:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch CBT scores for auto-fill.',
    });
  }
}





