import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma, { isDatabaseConnectivityError } from '../../lib/prisma';
import { sendMail } from '../../lib/emailService';
import { buildPasswordResetEmail } from '../../lib/emailTemplates';
import { staffMatchesBranch } from '../../lib/branchStats';
import { clearAuthCookie, getAccessToken, setAuthCookie } from '../../lib/authCookie';

// Role map: role code -> role name
export const ROLE_NAMES: Record<number, string> = {
  1: 'superadmin',
  2: 'admin',
  3: 'teacher',
  4: 'accountant',
  6: 'parent',
  7: 'student',
  8: 'receptionist',
  9: 'proprietor',
  12: 'librarian',
  13: 'staff',
};

// In-memory store for password reset tokens: key: identifier -> { code, expiresAt, userId }
const resetTokens = new Map<string, { code: string; expiresAt: number; userId: number; username: string }>();

const BRANCH_AUTH_SELECT = { id: true, name: true, code: true, logo: true, active: true };

async function resolveUserBranch(user: { id: number; role: number; username: string; legacyUserId: number | null }) {
  let branchInfo: any = null;
  const roleId = user.role;

  try {
    if (roleId === 1) {
      return null;
    }

    if (roleId === 2 || roleId === 9) {
      if (user.legacyUserId) {
        const branch = await prisma.branch.findUnique({
          where: { id: user.legacyUserId },
          select: BRANCH_AUTH_SELECT,
        });
        if (branch) branchInfo = branch;
      }
      if (!branchInfo) {
        let teacherRecord = await prisma.teacher.findFirst({
          where: { userId: user.id },
          select: { branchId: true },
        });
        if (!teacherRecord) {
          teacherRecord = await prisma.teacher.findFirst({
            where: { id: user.id, userId: null },
            select: { branchId: true },
          });
        }
        if (teacherRecord?.branchId) {
          const branch = await prisma.branch.findUnique({
            where: { id: teacherRecord.branchId },
            select: BRANCH_AUTH_SELECT,
          });
          if (branch) branchInfo = branch;
        }
      }
      if (!branchInfo) {
        // Search all branches (including deactivated) so deactivated school admins match their own branch instead of falling back
        const branches = await prisma.branch.findMany({
          select: BRANCH_AUTH_SELECT,
        });
        const matched = branches.find((b: any) => staffMatchesBranch(user.username, b));
        if (matched) branchInfo = matched;
      }
      if (!branchInfo) {
        branchInfo = await prisma.branch.findFirst({
          where: { active: true },
          orderBy: { id: 'asc' },
          select: BRANCH_AUTH_SELECT,
        });
      }
    } else if (roleId === 7) {
      let student = await prisma.student.findUnique({
        where: { userId: user.id },
        include: { branch: { select: { id: true, name: true, code: true, active: true } } },
      });
      if (!student && user.legacyUserId) {
        student = await prisma.student.findFirst({
          where: { id: user.legacyUserId, OR: [{ userId: null }, { userId: user.id }] },
          include: { branch: { select: { id: true, name: true, code: true, active: true } } },
        });
      }
      if (!student) {
        student = await prisma.student.findFirst({
          where: { id: user.id, userId: null },
          include: { branch: { select: { id: true, name: true, code: true, active: true } } },
        });
      }
      if (student?.branch) branchInfo = student.branch;
    } else if (roleId === 6) {
      let parent = await prisma.parent.findUnique({
        where: { userId: user.id },
        include: { branch: { select: { id: true, name: true, code: true, active: true } } },
      });
      if (!parent && user.legacyUserId) {
        parent = await prisma.parent.findFirst({
          where: { id: user.legacyUserId, OR: [{ userId: null }, { userId: user.id }] },
          include: { branch: { select: { id: true, name: true, code: true, active: true } } },
        });
      }
      if (!parent) {
        parent = await prisma.parent.findFirst({
          where: { id: user.id, userId: null },
          include: { branch: { select: { id: true, name: true, code: true, active: true } } },
        });
      }
      if (parent?.branch) branchInfo = parent.branch;
    } else if (roleId === 3) {
      let teacher = await prisma.teacher.findUnique({
        where: { userId: user.id },
        include: { branch: { select: BRANCH_AUTH_SELECT } },
      });
      if (!teacher && user.legacyUserId) {
        teacher = await prisma.teacher.findFirst({
          where: { id: user.legacyUserId, OR: [{ userId: null }, { userId: user.id }] },
          include: { branch: { select: BRANCH_AUTH_SELECT } },
        });
      }
      if (!teacher) {
        teacher = await prisma.teacher.findFirst({
          where: { id: user.id, userId: null },
          include: { branch: { select: BRANCH_AUTH_SELECT } },
        });
      }
      if (teacher?.branch) branchInfo = teacher.branch;
    } else {
      const [payrollStaff, teacherRecord] = await Promise.all([
        prisma.payrollComponent.findFirst({
          where: { staffId: user.id },
          include: { branch: { select: BRANCH_AUTH_SELECT } },
        }).catch(() => null),
        prisma.teacher.findFirst({
          where: { userId: user.id },
          include: { branch: { select: BRANCH_AUTH_SELECT } },
        }).catch(() => null),
      ]);
      if (payrollStaff?.branch) branchInfo = payrollStaff.branch;
      else if (teacherRecord?.branch) branchInfo = teacherRecord.branch;
      else if (user.legacyUserId) {
        branchInfo = await prisma.branch.findUnique({
          where: { id: user.legacyUserId },
          select: BRANCH_AUTH_SELECT,
        }).catch(() => null);
      }
      if (!branchInfo) {
        const branches = await prisma.branch.findMany({
          select: BRANCH_AUTH_SELECT,
        }).catch(() => []);
        const matched = branches.find((b: any) => staffMatchesBranch(user.username, b));
        if (matched) branchInfo = matched;
      }
    }
  } catch (branchError) {
    console.error('[AUTH] Error fetching branch info:', branchError);
  }

  return branchInfo;
}

function buildDeactivatedBranchMessage(branchName?: string | null): string {
  return branchName
    ? `Access suspended: "${branchName}" has been deactivated. Please contact your school administration or Ugbekun support regarding your subscription.`
    : 'Access suspended: This school branch has been deactivated. Please contact your school administration or Ugbekun support regarding your subscription.';
}

function publicAuthUser(user: { id: number; username: string; role: number; legacyUserId: number | null; lastLogin?: Date | null }, branchInfo: any) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    roleName: ROLE_NAMES[user.role] || 'user',
    branchId: branchInfo?.id || null,
    legacyUserId: user.legacyUserId,
    lastLogin: user.lastLogin,
    branch: branchInfo,
  };
}

/**
 * POST /api/auth/login
 * Body: { username: string, password: string }
 */
export async function login(req: Request, res: Response): Promise<Response | void> {
  try {
    const { username, password } = req.body;

    const trimmedUsername = String(username || '').trim().replace(/\s+/g, '');
    const trimmedPassword = String(password || '').trim();

    if (!trimmedUsername || !trimmedPassword) {
      return res.status(400).json({
        success: false,
        message: 'Username and password are required.',
      });
    }

    if (trimmedUsername.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'Username must be at least 2 characters long.',
      });
    }

    // Find user by username using fast B-tree index lookup (@unique username)
    let user = await findUserByUsername(trimmedUsername);

    // Fallback to case-insensitive mode only if exact B-tree lookup yields no record
    if (!user) {
      user = await prisma.user.findFirst({
        where: {
          username: {
            equals: trimmedUsername,
            mode: 'insensitive',
          },
        },
      });
    }

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials.',
      });
    }

    if (!user.active) {
      return res.status(403).json({
        success: false,
        message: 'Your account has been deactivated. Please contact the administrator.',
      });
    }

    // Compare password — supports both bcrypt hashes and legacy plain passwords
    let passwordMatch = false;
    const isBcryptHash = user.password.startsWith('$2');

    if (isBcryptHash) {
      passwordMatch = await bcrypt.compare(trimmedPassword, user.password);
    } else {
      passwordMatch = user.password === trimmedPassword;
    }

    if (!passwordMatch) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials.',
      });
    }

    const branchInfo = await resolveUserBranch(user);

    if (user.role !== 1 && branchInfo && branchInfo.active === false) {
      return res.status(403).json({
        success: false,
        code: 'SCHOOL_DEACTIVATED',
        message: buildDeactivatedBranchMessage(branchInfo.name),
      });
    }

    // Update last login timestamp asynchronously
    prisma.user.update({
      where: { id: user.id },
      data: { lastLogin: new Date() },
    }).catch((err) => console.error('[AUTH] Failed to update lastLogin:', err));

    const secret = process.env.JWT_SECRET || 'ugbekun_dev_secret_change_in_prod';
    const expiresIn = process.env.JWT_EXPIRES_IN || '8h';

    const payload = {
      sub: user.id,
      username: user.username,
      role: user.role,
      roleName: ROLE_NAMES[user.role] || 'user',
      branchId: branchInfo?.id || null,
      legacyUserId: user.legacyUserId,
    };

    const token = jwt.sign(payload, secret, { expiresIn } as any);
    setAuthCookie(res, token);

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      token,
      user: publicAuthUser(user, branchInfo),
    });
  } catch (error) {
    console.error('[AUTH] Login error:', error);
    if (isDatabaseConnectivityError(error)) {
      return res.status(503).json({
        success: false,
        message: 'Cannot reach the database right now. Check your internet connection and try again in a few seconds.',
      });
    }
    return res.status(500).json({
      success: false,
      message: 'An internal server error occurred. Please try again.',
    });
  }
}

async function findUserByUsername(username: string) {
  try {
    return await prisma.user.findUnique({ where: { username } });
  } catch (error) {
    if (!isDatabaseConnectivityError(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return prisma.user.findUnique({ where: { username } });
  }
}

/**
 * POST /api/auth/register
 * Body: { username: string, password: string, role: number }
 */
export async function register(req: Request, res: Response): Promise<Response | void> {
  try {
    const { username, password, role } = req.body;

    if (!username || !password) {
      return res.status(400).json({
        success: false,
        message: 'Username and password are required.',
      });
    }

    const trimmedUsername = username.trim();
    if (!trimmedUsername) {
      return res.status(400).json({
        success: false,
        message: 'Username cannot be blank.',
      });
    }

    if (trimmedUsername.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'Username must be at least 2 characters long.',
      });
    }

    // Check if the username already exists
    const existingUser = await prisma.user.findFirst({
      where: {
        username: {
          equals: trimmedUsername,
          mode: 'insensitive',
        },
      },
    });

    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'Username already exists. Please choose another combination.',
      });
    }

    // Hash the password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Get the maximum user ID
    const maxUser = await prisma.user.findFirst({
      orderBy: { id: 'desc' },
    });
    const nextId = maxUser ? maxUser.id + 1 : 1;

    // Create the new user
    const newUser = await prisma.user.create({
      data: {
        id: nextId,
        username: trimmedUsername,
        password: hashedPassword,
        role: role ? parseInt(role) : 2,
        active: true,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Registration successful.',
      user: {
        id: newUser.id,
        username: newUser.username,
        role: newUser.role,
        roleName: ROLE_NAMES[newUser.role] || 'user',
      },
    });
  } catch (error) {
    console.error('[AUTH] Registration error:', error);
    return res.status(500).json({
      success: false,
      message: 'An internal server error occurred. Please try again.',
    });
  }
}

/**
 * GET /api/auth/me
 */
export async function getMe(req: Request, res: Response): Promise<Response | void> {
  try {
    const token = getAccessToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'No token provided.' });
    }

    const secret = process.env.JWT_SECRET || 'ugbekun_dev_secret_change_in_prod';
    const decoded: any = jwt.verify(token, secret);
    const userId = Number(decoded.sub || decoded.id);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
    }

    const user =
      (await prisma.user.findUnique({ where: { id: userId } })) ||
      (await prisma.user.findFirst({ where: { legacyUserId: userId } }));

    if (!user || !user.active) {
      return res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
    }

    const branchInfo = await resolveUserBranch(user);
    if (user.role !== 1 && branchInfo && branchInfo.active === false) {
      clearAuthCookie(res);
      return res.status(401).json({
        success: false,
        code: 'SCHOOL_DEACTIVATED',
        message: buildDeactivatedBranchMessage(branchInfo.name),
      });
    }

    return res.status(200).json({
      success: true,
      user: publicAuthUser(user, branchInfo),
    });
  } catch {
    return res.status(401).json({ success: false, message: 'Token is invalid or expired.' });
  }
}

/**
 * POST /api/auth/refresh
 * Rolling session refresh: verifies valid existing token (with 30-minute grace window for active sessions)
 * and issues a fresh 8h token and cookie.
 */
export async function refreshToken(req: Request, res: Response): Promise<Response | void> {
  try {
    const token = getAccessToken(req);
    if (!token) {
      return res.status(401).json({ success: false, message: 'No token provided.' });
    }

    const secret = process.env.JWT_SECRET || 'ugbekun_dev_secret_change_in_prod';
    let decoded: any;

    try {
      decoded = jwt.verify(token, secret);
    } catch (err: any) {
      // Grace period: If token expired within the last 30 minutes (1800s),
      // allow active sliding refresh if cryptographic signature is valid.
      if (err?.name === 'TokenExpiredError') {
        const decodedExpired: any = jwt.decode(token);
        const nowSec = Math.floor(Date.now() / 1000);
        const expiredAt = decodedExpired?.exp || 0;
        if (decodedExpired && (decodedExpired.sub || decodedExpired.id) && (nowSec - expiredAt <= 1800)) {
          decoded = decodedExpired;
        } else {
          return res.status(401).json({ success: false, message: 'Token has expired beyond renewal window.' });
        }
      } else {
        return res.status(401).json({ success: false, message: 'Token is invalid.' });
      }
    }

    const userId = Number(decoded.sub || decoded.id);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Token is invalid.' });
    }

    const user =
      (await prisma.user.findUnique({ where: { id: userId } })) ||
      (await prisma.user.findFirst({ where: { legacyUserId: userId } }));

    if (!user || !user.active) {
      return res.status(401).json({ success: false, message: 'User account is inactive or disabled.' });
    }

    const branchInfo = await resolveUserBranch(user);
    if (user.role !== 1 && branchInfo && branchInfo.active === false) {
      clearAuthCookie(res);
      return res.status(401).json({
        success: false,
        code: 'SCHOOL_DEACTIVATED',
        message: buildDeactivatedBranchMessage(branchInfo.name),
      });
    }

    const expiresIn = process.env.JWT_EXPIRES_IN || '8h';

    const payload = {
      sub: user.id,
      username: user.username,
      role: user.role,
      roleName: ROLE_NAMES[user.role] || 'user',
      branchId: branchInfo?.id || null,
      legacyUserId: user.legacyUserId,
    };

    const newToken = jwt.sign(payload, secret, { expiresIn } as any);
    setAuthCookie(res, newToken);

    return res.status(200).json({
      success: true,
      message: 'Session refreshed successfully.',
      token: newToken,
      user: publicAuthUser(user, branchInfo),
    });
  } catch (error) {
    console.error('[AUTH] Token refresh error:', error);
    return res.status(500).json({ success: false, message: 'An error occurred while refreshing session.' });
  }
}

/**
 * POST /api/auth/logout
 */
export function logout(_req: Request, res: Response): Response {
  clearAuthCookie(res);
  return res.status(200).json({ success: true, message: 'Signed out.' });
}

/**
 * POST /api/auth/forgot-password
 */
export async function forgotPassword(req: Request, res: Response): Promise<Response | void> {
  try {
    let body = req.body || {};
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) {}
    }
    const emailOrUsername = body.emailOrUsername || body.username || body.email;
    const input = String(emailOrUsername || '').trim();

    if (!input) {
      return res.status(400).json({
        success: false,
        message: 'Username or email address is required.',
      });
    }

    // Search user by username
    let user = await prisma.user.findFirst({
      where: {
        username: {
          equals: input,
          mode: 'insensitive',
        },
      },
    });

    let targetEmail: string | null = null;

    try {
      if (user) {
        if (user.role === 6) { // Parent
          const parent = await prisma.parent.findFirst({ where: { userId: user.id } });
          if (parent?.email) targetEmail = parent.email;
        } else if (user.role === 3) { // Teacher
          const teacher = await prisma.teacher.findFirst({ where: { userId: user.id } });
          if (teacher?.email) targetEmail = teacher.email;
        } else if (user.role === 7) { // Student
          const student = await prisma.student.findFirst({ where: { userId: user.id } });
          if (student?.email) targetEmail = student.email;
        }
      } else {
        // Input might be an email address directly
        const parent = await prisma.parent.findFirst({ where: { email: { equals: input, mode: 'insensitive' } }, include: { user: true } });
        if (parent?.user) {
          user = parent.user;
          targetEmail = parent.email;
        } else {
          const teacher = await prisma.teacher.findFirst({ where: { email: { equals: input, mode: 'insensitive' } }, include: { user: true } });
          if (teacher?.user) {
            user = teacher.user;
            targetEmail = teacher.email;
          }
        }
      }
    } catch (lookupErr: any) {
      console.error('[AUTH] Profile email lookup warning:', lookupErr.message);
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'No account found matching that username or email address.',
      });
    }

    // Generate a 6-digit verification code
    const resetCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000;

    const tokenKey = input.toLowerCase();
    resetTokens.set(tokenKey, {
      code: resetCode,
      expiresAt,
      userId: user.id,
      username: user.username,
    });

    if (targetEmail) {
      const emailContent = buildPasswordResetEmail({
        username: user.username,
        resetCode,
        schoolName: 'Ugbekun School Management System',
      });
      await sendMail(targetEmail, emailContent.subject, emailContent.html);
    }

    return res.status(200).json({
      success: true,
      message: targetEmail
        ? `Reset code sent to ${targetEmail}. Please check your inbox.`
        : `Reset code generated successfully for ${user.username}. Code: ${resetCode}`,
      demoCode: resetCode,
    });
  } catch (error: any) {
    console.error('[AUTH] Forgot password error:', error);
    return res.status(500).json({
      success: false,
      message: error?.message || 'Failed to process request. Please try again.',
    });
  }
}

/**
 * POST /api/auth/verify-reset-token
 */
export async function verifyResetToken(req: Request, res: Response): Promise<Response | void> {
  try {
    const body = req.body || {};
    const emailOrUsername = body.emailOrUsername || body.username || body.email;
    const token = body.token || body.code;
    const tokenKey = String(emailOrUsername || '').trim().toLowerCase();
    const codeInput = String(token || '').trim();

    const record = resetTokens.get(tokenKey);
    if (!record) {
      return res.status(400).json({ success: false, message: 'Invalid or expired verification code.' });
    }

    if (Date.now() > record.expiresAt) {
      resetTokens.delete(tokenKey);
      return res.status(400).json({ success: false, message: 'Verification code has expired. Please request a new code.' });
    }

    if (record.code !== codeInput) {
      return res.status(400).json({ success: false, message: 'Incorrect verification code. Please check and try again.' });
    }

    return res.status(200).json({ success: true, message: 'Verification code confirmed.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Verification failed.' });
  }
}

/**
 * POST /api/auth/reset-password
 */
export async function resetPassword(req: Request, res: Response): Promise<Response | void> {
  try {
    const body = req.body || {};
    const emailOrUsername = body.emailOrUsername || body.username || body.email;
    const token = body.token || body.code;
    const newPassword = body.newPassword || body.password;
    const tokenKey = String(emailOrUsername || '').trim().toLowerCase();
    const codeInput = String(token || '').trim();
    const cleanPassword = String(newPassword || '').trim();

    if (!cleanPassword || cleanPassword.length < 4) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 4 characters long.',
      });
    }

    const record = resetTokens.get(tokenKey);
    if (!record) {
      return res.status(400).json({ success: false, message: 'Invalid or expired reset token. Please restart.' });
    }

    if (Date.now() > record.expiresAt) {
      resetTokens.delete(tokenKey);
      return res.status(400).json({ success: false, message: 'Reset token has expired.' });
    }

    if (record.code !== codeInput) {
      return res.status(400).json({ success: false, message: 'Incorrect verification code.' });
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(cleanPassword, 10);

    // Update User password in database
    await prisma.user.update({
      where: { id: record.userId },
      data: { password: hashedPassword },
    });

    // Clear reset token
    resetTokens.delete(tokenKey);

    return res.status(200).json({
      success: true,
      message: 'Password successfully updated! You can now sign in with your new password.',
    });
  } catch (error) {
    console.error('[AUTH] Reset password error:', error);
    return res.status(500).json({
      success: false,
      message: 'An error occurred resetting your password.',
    });
  }
}
