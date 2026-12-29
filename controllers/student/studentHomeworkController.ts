import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import prisma from '../../lib/prisma';
import gamificationService from '../../lib/gamificationService';
import { uploadBase64File } from '../../lib/cloudinary';
import {
  parseHomeworkQuestions,
  computeHomeworkMaxMarks,
  gradeHomeworkAnswers,
} from '../../lib/homeworkGrading';

function isBlankOfflinePlaceholder(sub: any): boolean {
  if (!sub) return false;
  if (sub.score !== null && sub.score !== undefined) return false;
  const ans = sub.answers;
  return (
    Array.isArray(ans) &&
    ans.length === 1 &&
    ans[0]?.submissionType === 'OFFLINE_ENTRY' &&
    !ans[0]?.fileUrl
  );
}

/**
 * POST /api/student/homeworks/:id/submit
 */
export async function submitHomework(req: Request, res: Response): Promise<Response | void> {
  const { id } = req.params;
  const { answers, notes, fileUrl, fileName, fileType } = req.body;
  try {
    const homework = await prisma.homework.findUnique({
      where: { id: Number(id) },
    });
    if (!homework) {
      return res.status(404).json({ success: false, message: 'Homework assignment not found.' });
    }

    const existing = await prisma.homeworkSubmission.findFirst({
      where: {
        homeworkId: homework.id,
        studentId: req.studentId,
      },
    });
    const replacingPlaceholder = existing && isBlankOfflinePlaceholder(existing);
    if (existing && !replacingPlaceholder) {
      return res.status(400).json({ success: false, message: 'You have already submitted this homework.' });
    }

    const formattedAnswers = Array.isArray(answers) ? [...answers] : [];
    if (fileUrl) {
      formattedAnswers.push({
        submissionType: 'FILE_UPLOAD',
        fileUrl,
        fileName: fileName || 'assignment_submission',
        fileType: fileType || 'file',
        notes: notes || '',
      });
    }

    const gradeResult = gradeHomeworkAnswers(homework.questions, formattedAnswers, Boolean(fileUrl));
    const storedAnswers = formattedAnswers.length > 0 ? formattedAnswers : [{ notes: notes || 'Submitted' }];
    const finalScore = gradeResult.autoGradable ? gradeResult.totalScore : null;
    const finalFeedback = gradeResult.feedbackSummary;

    const submission = replacingPlaceholder
      ? await prisma.homeworkSubmission.update({
          where: { id: existing!.id },
          data: {
            answers: storedAnswers,
            score: finalScore,
            feedback: finalFeedback,
          },
        })
      : await prisma.homeworkSubmission.create({
          data: {
            homeworkId: homework.id,
            studentId: req.studentId,
            answers: storedAnswers,
            score: finalScore,
            feedback: finalFeedback,
          },
        });

    gamificationService
      .checkHomeworkSubmissionEarly(prisma, req.studentId, submission.id, req.branchId)
      .catch((err: any) => console.error('[Gamification] Error in early homework submission check:', err.message));

    return res.json({
      success: true,
      submission,
      autoGraded: gradeResult.autoGradable,
      autoScore: gradeResult.objectiveScore,
      maxScore: gradeResult.maxPossibleScore || computeHomeworkMaxMarks(homework.questions),
      gradingBreakdown: gradeResult,
      message: gradeResult.autoGradable
        ? `Homework submitted and auto-graded: ${gradeResult.totalScore}/${gradeResult.maxPossibleScore}!`
        : 'Homework submitted successfully.',
    });
  } catch (error) {
    console.error('[STUDENT] Homework submission error:', error);
    return res.status(500).json({ success: false, message: 'Failed to submit homework.' });
  }
}

/**
 * GET /api/student/homeworks/:id
 */
export async function getHomeworkDetail(req: Request, res: Response): Promise<Response | void> {
  const { id } = req.params;
  try {
    const homework = await prisma.homework.findUnique({
      where: { id: Number(id) },
      include: {
        subject: { select: { id: true, name: true, subjectCode: true } },
        class: { select: { id: true, name: true } },
        submissions: {
          where: { studentId: req.studentId },
          select: { id: true, answers: true, score: true, feedback: true, createdAt: true },
        },
      },
    });

    if (!homework) {
      return res.status(404).json({ success: false, message: 'Homework assignment not found.' });
    }

    const rawSub = homework.submissions[0] || null;
    const submission = rawSub && isBlankOfflinePlaceholder(rawSub) ? null : rawSub;
    let studentFileAttachment: any = null;
    if (submission && Array.isArray(submission.answers)) {
      const fAns = (submission.answers as any[]).find((a: any) => a?.fileUrl || a?.submissionType === 'FILE_UPLOAD');
      if (fAns) {
        studentFileAttachment = {
          fileUrl: fAns.fileUrl,
          fileName: fAns.fileName || 'Submitted_Document',
          fileType: fAns.fileType || 'file',
        };
      }
    }

    const questions = parseHomeworkQuestions(homework.questions);
    const questionsMeta =
      typeof homework.questions === 'object' && homework.questions !== null && !Array.isArray(homework.questions)
        ? (homework.questions as any)
        : null;
    const attachmentUrl = questionsMeta?.attachmentUrl || null;
    const attachmentName = questionsMeta?.attachmentName || null;
    const submissionMode =
      questionsMeta?.submissionMode ||
      (attachmentUrl ? 'FILE_UPLOAD' : questions.length > 0 ? 'ONLINE_QUESTIONS' : 'OFFLINE');
    const maxMarks = computeHomeworkMaxMarks(homework.questions, 20);
    const gradingBreakdown =
      submission && questions.length > 0
        ? gradeHomeworkAnswers(homework.questions, submission.answers, Boolean(studentFileAttachment))
        : null;

    return res.json({
      success: true,
      homework: {
        id: homework.id,
        title: homework.title,
        description: homework.description,
        subjectName: homework.subject?.name || 'General',
        className: homework.class?.name || '',
        dueDate: homework.dueDate,
        questions,
        attachmentUrl,
        attachmentName,
        submissionMode,
        maxMarks,
        submitted: !!submission,
        fileAttachment: studentFileAttachment,
        gradingBreakdown,
        submission: submission
          ? {
              ...submission,
              fileAttachment: studentFileAttachment,
            }
          : null,
      },
    });
  } catch (error) {
    console.error('[STUDENT] Get homework detail error:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve homework details.' });
  }
}

/**
 * POST /api/student/homeworks/upload
 * Allows students to upload write-up documents (PDF, Word, Images, TXT) for their homework.
 */
export async function uploadStudentHomeworkFile(req: Request, res: Response): Promise<Response | void> {
  try {
    let fileBuffer: Buffer | null = null;
    let originalName = 'student_writeup';
    let mimeType = 'application/octet-stream';

    if (req.file) {
      fileBuffer = req.file.buffer;
      originalName = req.file.originalname;
      mimeType = req.file.mimetype;
    } else if (req.body?.base64) {
      fileBuffer = Buffer.from(req.body.base64, 'base64');
      originalName = req.body.fileName || 'student_writeup';
      mimeType = req.body.mime || 'application/octet-stream';
    }

    if (!fileBuffer) {
      return res.status(400).json({ success: false, message: 'No file provided.' });
    }

    // Try Cloudinary first
    try {
      const base64Str = fileBuffer.toString('base64');
      const url = await uploadBase64File({
        base64: base64Str,
        mime: mimeType,
        folder: 'ugbekun_student_submissions',
      });
      if (url) {
        return res.json({ success: true, url, fileName: originalName, fileType: mimeType });
      }
    } catch (cErr: any) {
      console.warn('[STUDENT HOMEWORK UPLOAD] Cloudinary upload fallback to local disk:', cErr?.message);
    }

    // Local fallback: write to uploads/assignments
    const uploadDir = path.join(__dirname, '../../uploads/assignments');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    const safeName = `student_${req.studentId || 'sub'}_${Date.now()}_${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const filePath = path.join(uploadDir, safeName);
    fs.writeFileSync(filePath, fileBuffer);

    const localUrl = `/uploads/assignments/${safeName}`;
    return res.json({ success: true, url: localUrl, fileName: originalName, fileType: mimeType });
  } catch (error: any) {
    console.error('[STUDENT HOMEWORK UPLOAD] Error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Failed to upload assignment file.' });
  }
}
