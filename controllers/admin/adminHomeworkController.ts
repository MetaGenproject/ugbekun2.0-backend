import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import {
  normalizeQuestionType,
  resolveExpectedAnswerText,
  parseHomeworkQuestions,
  gradeHomeworkAnswers,
} from '../../lib/homeworkGrading';

async function snapshotFromBank(ids: number[], branchId?: number) {
  if (!ids.length) return { questions: [], items: [] as any[] };
  const items = await prisma.questionBank.findMany({
    where: {
      id: { in: ids },
      ...(branchId ? { branchId } : {}),
      status: 'APPROVED',
    },
    include: {
      subject: { select: { id: true, name: true } },
      class: { select: { id: true, name: true } },
    },
  });
  const questions = items.map((item) => {
    const normType = normalizeQuestionType({ questionType: item.questionType });
    const resolvedCorrect = resolveExpectedAnswerText({
      type: normType,
      questionType: item.questionType,
      options: item.options,
      correctOption: item.correctOption,
    });
    return {
      id: item.id,
      questionText: item.questionText,
      type: normType,
      questionType: item.questionType,
      options: item.options,
      correctAnswer: resolvedCorrect || item.correctOption,
      correctOption: item.correctOption,
      points: item.marks,
      marks: item.marks,
      subjectId: item.subjectId,
      classId: item.classId,
      termName: item.termName,
      topic: item.topic,
    };
  });
  return { questions, items };
}

export async function getAdminHomeworks(req: Request, res: Response): Promise<Response | void> {
  try {
    const { classId, subjectId, termName } = (req.query || {}) as any;
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;
    const homeworks = await prisma.homework.findMany({
      where: {
        branchId: req.branchId,
        sessionId,
        ...(classId ? { classId: Number(classId) } : {}),
        ...(subjectId ? { subjectId: Number(subjectId) } : {}),
        ...(termName ? { termName: String(termName) } : {}),
      },
      include: {
        class: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } },
        submissions: { select: { id: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return res.json({ success: true, homeworks });
  } catch (error) {
    console.error('[ADMIN] Get homeworks error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve homeworks.' });
  }
}

export async function createAdminHomework(req: Request, res: Response): Promise<Response | void> {
  const { title, description, classId, subjectId, dueDate, questionBankIds, termName } = req.body || {};
  if (!title || !classId || !subjectId || !dueDate) {
    return res.status(400).json({ success: false, message: 'Title, class, subject, and due date are required.' });
  }

  const ids = (Array.isArray(questionBankIds) ? questionBankIds : []).map(Number).filter(Boolean);
  if (!ids.length) {
    return res.status(400).json({ success: false, message: 'Save questions to the Question Bank before assigning them.' });
  }

  try {
    const globalSetting = await prisma.globalSettings.findFirst();
    const sessionId = globalSetting?.sessionId || 5;
    const { questions, items } = await snapshotFromBank(ids, req.branchId);
    if (items.length !== ids.length) {
      return res.status(400).json({ success: false, message: 'Only reviewed and approved Question Bank items can be assigned. Save drafts first.' });
    }

    const mismatched = items.find(
      (item) => item.subjectId !== Number(subjectId) || (item.classId && item.classId !== Number(classId))
    );
    if (mismatched) {
      return res.status(400).json({
        success: false,
        message: 'Every assigned question must belong to the same subject and class as the homework.',
      });
    }

    const homework = await prisma.homework.create({
      data: {
        title: String(title).trim(),
        description: description || null,
        classId: Number(classId),
        subjectId: Number(subjectId),
        dueDate: new Date(dueDate),
        questions,
        questionBankIds: ids,
        termName: termName || items[0]?.termName || null,
        createdById: (req as any).userId || null,
        createdByRole: 'ADMIN',
        branchId: req.branchId,
        sessionId,
      },
      include: {
        class: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } },
      },
    });

    return res.json({ success: true, homework, message: 'Homework assigned from the Question Bank.' });
  } catch (error) {
    console.error('[ADMIN] Create homework error:', error);
    return res.status(500).json({ success: false, message: 'Failed to assign homework.' });
  }
}

export async function getAdminHomeworkSubmissions(req: Request, res: Response): Promise<Response | void> {
  try {
    const homework = await prisma.homework.findFirst({
      where: { id: Number(req.params.id), branchId: req.branchId },
      include: {
        class: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } },
      },
    });
    if (!homework) {
      return res.status(404).json({ success: false, message: 'Homework not found.' });
    }

    const submissions = await prisma.homeworkSubmission.findMany({
      where: { homeworkId: homework.id },
      include: {
        student: { select: { id: true, firstName: true, lastName: true, registerNo: true, photo: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const enrollments = await prisma.enroll.findMany({
      where: {
        classId: homework.classId,
        sessionId: homework.sessionId,
        branchId: req.branchId,
        isAlumni: 0,
      },
      include: {
        student: { select: { id: true, firstName: true, lastName: true, registerNo: true, photo: true } },
      },
      orderBy: [{ student: { lastName: 'asc' } }, { student: { firstName: 'asc' } }],
    });

    const enrolledStudents = enrollments.map((e) => e.student).filter(Boolean);

    return res.json({
      success: true,
      homework,
      submissions,
      enrolledStudents,
    });
  } catch (error) {
    console.error('[ADMIN] Get homework submissions error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve submissions.' });
  }
}

export async function gradeAdminHomeworkSubmission(req: Request, res: Response): Promise<Response | void> {
  const { id } = req.params;
  const { score, feedback } = req.body;
  try {
    const submission = await prisma.homeworkSubmission.update({
      where: { id: Number(id) },
      data: {
        score: score !== null && score !== undefined && score !== '' ? Number(score) : null,
        feedback: feedback !== undefined ? feedback : null,
      },
      include: {
        student: { select: { id: true, firstName: true, lastName: true, registerNo: true } },
      },
    });
    return res.json({ success: true, submission, message: 'Homework graded successfully.' });
  } catch (error) {
    console.error('[ADMIN] Grade homework submission error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save grade.' });
  }
}

export async function autoGradeAdminHomework(req: Request, res: Response): Promise<Response | void> {
  try {
    const homework = await prisma.homework.findFirst({
      where: { id: Number(req.params.id), branchId: req.branchId },
    });
    if (!homework) {
      return res.status(404).json({ success: false, message: 'Homework not found.' });
    }
    const questions = parseHomeworkQuestions(homework.questions);
    if (questions.length === 0) {
      return res.status(400).json({ success: false, message: 'This homework has no online questions to auto-grade.' });
    }
    const submissions = await prisma.homeworkSubmission.findMany({ where: { homeworkId: homework.id } });
    let gradedCount = 0;
    for (const sub of submissions) {
      const answers = Array.isArray(sub.answers) ? (sub.answers as any[]) : [];
      if (!answers.some((a) => a && a.questionId !== undefined)) continue;
      const hasFile = answers.some((a) => a && (a.fileUrl || a.submissionType === 'FILE_UPLOAD'));
      const result = gradeHomeworkAnswers(homework.questions, answers, hasFile);
      if (result.autoGradable) {
        await prisma.homeworkSubmission.update({
          where: { id: sub.id },
          data: { score: result.totalScore, feedback: result.feedbackSummary },
        });
        gradedCount++;
      }
    }
    return res.json({
      success: true,
      gradedCount,
      message: gradedCount > 0 ? `Auto-graded ${gradedCount} online submission(s).` : 'No online objective submissions to auto-grade.',
    });
  } catch (error) {
    console.error('[ADMIN] Auto-grade homework error:', error);
    return res.status(500).json({ success: false, message: 'Failed to auto-grade submissions.' });
  }
}

export async function deleteAdminHomework(req: Request, res: Response): Promise<Response | void> {
  const { id } = req.params;
  try {
    const homework = await prisma.homework.findFirst({
      where: { id: Number(id), branchId: req.branchId },
    });
    if (!homework) {
      return res.status(404).json({ success: false, message: 'Homework not found.' });
    }
    await prisma.homeworkSubmission.deleteMany({
      where: { homeworkId: homework.id },
    });
    await prisma.homework.delete({
      where: { id: homework.id },
    });
    return res.json({ success: true, message: 'Homework assignment deleted successfully.' });
  } catch (error) {
    console.error('[ADMIN] Delete homework error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete homework.' });
  }
}

export { snapshotFromBank };
