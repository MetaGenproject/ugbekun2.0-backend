/**
 * Shared Homework Question Parsing & Objective Auto-Grading Engine.
 * Used consistently by Student submission auto-grading, Teacher grading/inspection,
 * and Admin homework review so MCQ and True/False answers always match regardless
 * of whether the Question Bank stores option letters ("A"-"F") or full option text.
 */

export function parseHomeworkQuestions(raw: any): any[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      return parseHomeworkQuestions(JSON.parse(raw));
    } catch {
      return [];
    }
  }
  if (typeof raw === 'object' && Array.isArray((raw as any).questions)) {
    return (raw as any).questions;
  }
  return [];
}

export function normalizeQuestionOptions(rawOptions: any, isTrueFalse = false): string[] {
  if (isTrueFalse) return ['True', 'False'];
  if (Array.isArray(rawOptions)) return rawOptions.map((o) => String(o ?? '').trim());
  if (typeof rawOptions === 'string' && rawOptions.trim()) {
    try {
      const parsed = JSON.parse(rawOptions);
      if (Array.isArray(parsed)) return parsed.map((o) => String(o ?? '').trim());
    } catch {
      // ignore invalid json
    }
  }
  return [];
}

export function normalizeQuestionType(q: any): 'MCQ' | 'TF' | 'THEORY' {
  const raw = String(q?.type || q?.questionType || '').trim().toUpperCase();
  if (raw === 'TF' || raw === 'TRUE_FALSE' || raw === 'TRUE/FALSE' || raw === 'BOOLEAN') {
    return 'TF';
  }
  if (raw === 'MCQ' || raw === 'MULTIPLE_CHOICE' || raw === 'OBJECTIVE' || raw === 'OBJ') {
    return 'MCQ';
  }
  return 'THEORY';
}

export function isObjectiveQuestion(q: any): boolean {
  const t = normalizeQuestionType(q);
  return t === 'MCQ' || t === 'TF';
}

export function computeHomeworkMaxMarks(rawQuestions: any, fallback = 20): number {
  if (rawQuestions && typeof rawQuestions === 'object' && !Array.isArray(rawQuestions)) {
    const explicit = Number((rawQuestions as any).maxMarks);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
  }
  const list = parseHomeworkQuestions(rawQuestions);
  if (list.length > 0) {
    const summed = list.reduce((sum, q) => sum + (Number(q?.points ?? q?.marks) || 1), 0);
    if (summed > 0) return summed;
  }
  return fallback;
}

function normalizeToken(val: any): string {
  return String(val ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function parseOptionIndex(token: string, optionsLength: number): number | null {
  const upper = token.trim().toUpperCase();
  if (/^[A-F]$/.test(upper)) {
    const idx = upper.charCodeAt(0) - 65;
    return idx >= 0 && idx < optionsLength ? idx : null;
  }
  const optionLetterMatch = upper.match(/^OPTION\s+([A-F])$/);
  if (optionLetterMatch) {
    const idx = optionLetterMatch[1].charCodeAt(0) - 65;
    return idx >= 0 && idx < optionsLength ? idx : null;
  }
  if (/^\d+$/.test(upper)) {
    const idx = parseInt(upper, 10);
    return idx >= 0 && idx < optionsLength ? idx : null;
  }
  return null;
}

function normalizeTrueFalse(val: any): 'true' | 'false' | null {
  const t = normalizeToken(val);
  if (t === 'true' || t === 't' || t === 'yes' || t === 'a' || t === '0') return 'true';
  if (t === 'false' || t === 'f' || t === 'no' || t === 'b' || t === '1') return 'false';
  return null;
}

/**
 * Resolves the human-readable expected answer text for an objective question.
 * Example: options=['rows','fences','roads','drains'], correctOption='A' -> 'rows'
 */
export function resolveExpectedAnswerText(q: any): string {
  const qType = normalizeQuestionType(q);
  const rawExpected = String(q?.correctAnswer ?? q?.correctOption ?? '').trim();
  if (!rawExpected) return '';

  if (qType === 'TF') {
    const tf = normalizeTrueFalse(rawExpected);
    if (tf === 'true') return 'True';
    if (tf === 'false') return 'False';
    return rawExpected;
  }

  if (qType === 'MCQ') {
    const options = normalizeQuestionOptions(q?.options, false);
    if (options.length > 0) {
      // Exact option text match first
      const exactMatch = options.find((opt) => normalizeToken(opt) === normalizeToken(rawExpected));
      if (exactMatch !== undefined) return exactMatch;

      // Option letter (A-F) or 0-based index
      const idx = parseOptionIndex(rawExpected, options.length);
      if (idx !== null && options[idx] !== undefined) {
        return options[idx];
      }
    }
  }

  return rawExpected;
}

/**
 * Checks whether a student's answer matches an objective question's correct answer,
 * supporting option letters ("A"-"F"), 0-based indexes, exact option text, and True/False variants.
 */
export function isObjectiveAnswerCorrect(q: any, rawStudentAnswer: any): boolean {
  const actualRaw = String(rawStudentAnswer ?? '').trim();
  const expectedRaw = String(q?.correctAnswer ?? q?.correctOption ?? '').trim();
  if (!actualRaw || !expectedRaw) return false;

  const qType = normalizeQuestionType(q);

  if (qType === 'TF') {
    const actualTf = normalizeTrueFalse(actualRaw);
    const expectedTf = normalizeTrueFalse(expectedRaw);
    return Boolean(actualTf && expectedTf && actualTf === expectedTf);
  }

  if (qType === 'MCQ') {
    const actualNorm = normalizeToken(actualRaw);
    const expectedNorm = normalizeToken(expectedRaw);
    if (actualNorm === expectedNorm) return true;

    const options = normalizeQuestionOptions(q?.options, false);
    if (options.length > 0) {
      // Resolve expected to index & text
      let expectedIdx = options.findIndex((o) => normalizeToken(o) === expectedNorm);
      if (expectedIdx === -1) {
        const parsedExp = parseOptionIndex(expectedRaw, options.length);
        if (parsedExp !== null) expectedIdx = parsedExp;
      }

      // Resolve actual to index & text
      let actualIdx = options.findIndex((o) => normalizeToken(o) === actualNorm);
      if (actualIdx === -1) {
        const parsedAct = parseOptionIndex(actualRaw, options.length);
        if (parsedAct !== null) actualIdx = parsedAct;
      }

      if (expectedIdx !== -1 && actualIdx !== -1) {
        return expectedIdx === actualIdx;
      }
    }
  }

  return normalizeToken(actualRaw) === normalizeToken(expectedRaw);
}

export interface GradedQuestionDetail {
  questionId: string;
  questionText: string;
  type: 'MCQ' | 'TF' | 'THEORY';
  points: number;
  studentAnswer: string;
  expectedAnswer: string;
  isCorrect: boolean | null;
  earnedPoints: number | null;
  requiresManual: boolean;
}

export interface HomeworkAutoGradeResult {
  totalScore: number;
  objectiveScore: number;
  objectiveMaxScore: number;
  maxPossibleScore: number;
  hasManualQuestions: boolean;
  autoGradable: boolean;
  correctCount: number;
  objectiveCount: number;
  feedbackSummary: string;
  breakdown: GradedQuestionDetail[];
}

export function gradeHomeworkAnswers(
  rawQuestions: any,
  rawAnswers: any,
  hasFileUpload = false
): HomeworkAutoGradeResult {
  const questions = parseHomeworkQuestions(rawQuestions);
  const answersList: any[] = Array.isArray(rawAnswers) ? rawAnswers : [];

  let objectiveScore = 0;
  let objectiveMaxScore = 0;
  let maxPossibleScore = 0;
  let hasManualQuestions = hasFileUpload || questions.length === 0;
  let correctCount = 0;
  let objectiveCount = 0;
  const breakdown: GradedQuestionDetail[] = [];

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const qId = String(q?.id ?? i);
    const qType = normalizeQuestionType(q);
    const qPoints = Number(q?.points ?? q?.marks) || 1;
    maxPossibleScore += qPoints;

    const studentAns = answersList.find((a: any) => a && String(a.questionId) === qId);
    const actualText = String(studentAns?.answerText ?? studentAns?.answer ?? '').trim();

    if (qType === 'MCQ' || qType === 'TF') {
      objectiveCount++;
      objectiveMaxScore += qPoints;
      const expectedText = resolveExpectedAnswerText(q);
      const isCorrect = isObjectiveAnswerCorrect(q, actualText);
      const earned = isCorrect ? qPoints : 0;
      if (isCorrect) {
        correctCount++;
        objectiveScore += qPoints;
      }
      breakdown.push({
        questionId: qId,
        questionText: String(q?.questionText || `Question ${i + 1}`),
        type: qType,
        points: qPoints,
        studentAnswer: actualText,
        expectedAnswer: expectedText,
        isCorrect,
        earnedPoints: earned,
        requiresManual: false,
      });
    } else {
      hasManualQuestions = true;
      breakdown.push({
        questionId: qId,
        questionText: String(q?.questionText || `Question ${i + 1}`),
        type: 'THEORY',
        points: qPoints,
        studentAnswer: actualText,
        expectedAnswer: String(q?.correctAnswer ?? q?.correctOption ?? '').trim(),
        isCorrect: null,
        earnedPoints: null,
        requiresManual: true,
      });
    }
  }

  const autoGradable = questions.length > 0 && !hasManualQuestions;
  const pct = maxPossibleScore > 0 ? Math.round((objectiveScore / maxPossibleScore) * 100) : 0;

  let feedbackSummary = 'Pending teacher review & grading.';
  if (autoGradable) {
    feedbackSummary = `Auto-graded: ${objectiveScore}/${maxPossibleScore} (${pct}%)`;
  } else if (objectiveCount > 0) {
    feedbackSummary = `Objective auto-score: ${objectiveScore}/${objectiveMaxScore} — awaiting teacher grading for theory/file responses.`;
  }

  return {
    totalScore: objectiveScore,
    objectiveScore,
    objectiveMaxScore,
    maxPossibleScore,
    hasManualQuestions,
    autoGradable,
    correctCount,
    objectiveCount,
    feedbackSummary,
    breakdown,
  };
}

