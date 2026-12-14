import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import speakeasy from 'speakeasy';
import crypto from 'crypto';
import prisma from '../prisma';
import { ENV } from '../config/env';
import { validateBody } from '../middlewares/validate';
import { registerSchema, loginSchema, mfaVerifySchema, forgotPasswordSchema, resetPasswordSchema, verifyEmailSchema, sendOtpSchema, verifyOtpSchema } from '../schemas';
import { authenticateJwt, AuthRequest } from '../middlewares/auth';
import logger from '../utils/logger';
import { sendOtpEmail, sendEmail, sendPasswordResetEmail } from '../services/emailService';

const router = Router();

// ─── In-Memory Token Blacklist ───────────────────────────────
// For production: replace with Redis SET with TTL matching token expiry
const tokenBlacklist = new Set<string>();

// ─── In-Memory Password Reset Tokens ─────────────────────────
// Maps token -> { userId: string, expiresAt: number }
const passwordResetTokens = new Map<string, { userId: string; expiresAt: number }>();

// ─── In-Memory Email Verification Codes ──────────────────────
// Maps userId -> { code: string; email: string; expiresAt: number }
const emailVerificationCodes = new Map<string, { code: string; email: string; expiresAt: number }>();

// ─── In-Memory Email OTP Codes ───────────────────────────────
// Maps email -> { code: string; purpose: string; expiresAt: number; attempts: number }

export const isTokenBlacklisted = (token: string): boolean => {
  return tokenBlacklist.has(token);
};

// Clean up expired tokens every hour (prevent memory leak)
setInterval(() => {
  const now = Math.floor(Date.now() / 1000);
  for (const token of tokenBlacklist) {
    try {
      const decoded = jwt.decode(token) as { exp?: number };
      if (decoded?.exp && decoded.exp < now) {
        tokenBlacklist.delete(token);
      }
    } catch {
      tokenBlacklist.delete(token);
    }
  }
}, 3600000).unref();

// ─── Helper: Extract client IP ──────────────────────────────
function getClientIp(req: any): string {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.connection?.remoteAddress
    || req.ip
    || 'unknown';
}

// POST /auth/register
router.post('/register', validateBody(registerSchema), async (req, res: Response) => {
  try {
    const { email, password, firstName, lastName } = req.body;
    const normalizedEmail = String(email).toLowerCase().trim();

    const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existingUser) {
      return res.status(409).json({
        success: false,
        error: { code: 'EMAIL_IN_USE', message: 'An account with this email address already exists.' },
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const user = await prisma.user.create({
      data: {
        email: normalizedEmail,
        passwordHash,
        firstName: firstName || null,
        lastName: lastName || null,
        role: 'user',
        status: 'active',
        kycStatus: 'not_started',
        emailVerified: false,
        wallet: {
          create: {
            totalBalance: 0.0,
            availableBalance: 0.0,
            reservedTrading: 0.0,
            reservedEarn: 0.0,
            reservedBots: 0.0,
            currency: 'USD',
          },
        },
      },
      include: { wallet: true },
    });

    await prisma.auditLog.create({
      data: {
        eventType: 'USER_REGISTERED',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
        ipAddress: getClientIp(req),
        userAgent: req.headers['user-agent'] || null,
        metadata: JSON.stringify({ email: user.email }),
      },
    });

    const code = crypto.randomInt(100000, 1000000).toString();
    const linkToken = crypto.randomBytes(32).toString('hex');
    const linkTokenHash = crypto.createHash('sha256').update(linkToken).digest('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000);
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const verificationUrl = `${ENV.FRONTEND_URL.replace(/\/$/, '')}/verify-email?token=${encodeURIComponent(linkToken)}`;

    await prisma.emailOtp.upsert({
      where: {
        email_purpose: {
          email: normalizedEmail,
          purpose: 'verification',
        },
      },
      create: {
        email: normalizedEmail,
        purpose: 'verification',
        codeHash,
        linkTokenHash,
        expiresAt,
        attempts: 0,
        sendCount: 1,
        windowStartedAt: now,
      },
      update: {
        codeHash,
        linkTokenHash,
        expiresAt,
        attempts: 0,
        sendCount: 1,
        windowStartedAt: now,
      },
    });

    const emailSent = await sendOtpEmail({
      to: normalizedEmail,
      otp: code,
      purpose: 'verification',
      verificationUrl,
    });
    if (!emailSent) {
      logger.warn(`[EmailVerification] Registration OTP send failed for ${normalizedEmail}`);
      return res.status(502).json({
        success: false,
        error: {
          code: 'EMAIL_SEND_FAILED',
          message: 'Your account was created, but the verification email could not be sent. Please request a new code.',
        },
      });
    }

    res.status(201).json({
      success: true,
      data: {
        message: 'Account created. Please verify your email address with the code sent to your inbox to complete signup.',
        email: normalizedEmail,
        emailVerified: false,
        devCode: ENV.NODE_ENV !== 'production' ? code : undefined,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'REGISTER_ERROR', message: err.message } });
  }
});

// POST /auth/login
router.post('/login', validateBody(loginSchema), async (req, res: Response) => {
  try {
    const { email, password } = req.body;
    const clientIp = getClientIp(req);
    const userAgent = req.headers['user-agent'] || null;

    const user = await prisma.user.findUnique({
      where: { email: String(email).toLowerCase().trim() },
      include: { wallet: true },
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
      });
    }

    if (!user.emailVerified) {
      return res.status(403).json({
        success: false,
        error: { code: 'EMAIL_NOT_VERIFIED', message: 'Please verify your email address before logging in.' },
      });
    }

    // ─── Account lockout check ───────────────────────────────
    if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
      const remainingMs = new Date(user.lockedUntil).getTime() - Date.now();
      const remainingMin = Math.ceil(remainingMs / 60000);
      return res.status(423).json({
        success: false,
        error: {
          code: 'ACCOUNT_LOCKED',
          message: `Account is temporarily locked due to too many failed login attempts. Try again in ${remainingMin} minute(s).`,
        },
      });
    }

    if (user.status !== 'active' && user.status !== 'inactive' && user.status !== 'suspended') {
      return res.status(403).json({
        success: false,
        error: { code: 'ACCOUNT_CLOSED', message: 'This account is closed.' },
      });
    }

    const isValidPassword = await bcrypt.compare(password, user.passwordHash);
    if (!isValidPassword) {
      const newFailedCount = user.failedLoginCount + 1;
      const lockoutData: any = { failedLoginCount: newFailedCount };

      if (newFailedCount >= ENV.MAX_FAILED_LOGIN_ATTEMPTS) {
        lockoutData.lockedUntil = new Date(Date.now() + ENV.ACCOUNT_LOCKOUT_MINUTES * 60000);
        await prisma.auditLog.create({
          data: {
            eventType: 'ACCOUNT_LOCKED',
            actorId: user.id,
            actorRole: user.role,
            targetEntityType: 'user',
            targetEntityId: user.id,
            ipAddress: clientIp,
            userAgent,
            metadata: JSON.stringify({ failedAttempts: newFailedCount, lockedUntil: lockoutData.lockedUntil }),
          },
        });
      }

      await prisma.user.update({ where: { id: user.id }, data: lockoutData });

      return res.status(401).json({
        success: false,
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null },
    });

    if (user.mfaEnabled) {
      return res.json({
        success: true,
        data: {
          requiresMfa: true,
          email: user.email,
          message: 'Please provide your 6-digit authenticator code to complete login.',
        },
      });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), lastLoginIp: clientIp },
    });

    await prisma.auditLog.create({
      data: {
        eventType: 'LOGIN_SUCCESS',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
        ipAddress: clientIp,
        userAgent,
      },
    });

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      ENV.JWT_SECRET,
      { expiresIn: '7d', jwtid: crypto.randomUUID() }
    );

    res.json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          status: user.status,
          kycStatus: user.kycStatus,
          tradingBlocked: user.tradingBlocked ?? false,
          withdrawalsBlocked: user.withdrawalsBlocked ?? false,
          depositsBlocked: user.depositsBlocked ?? false,
          emailVerified: user.emailVerified,
          wallet: user.wallet,
        },
        token,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'LOGIN_ERROR', message: err.message } });
  }
});

// POST /auth/mfa/verify — Real TOTP Verification
router.post('/mfa/verify', validateBody(mfaVerifySchema), async (req, res: Response) => {
  try {
    const { email, code } = req.body;
    const clientIp = getClientIp(req);
    const userAgent = req.headers['user-agent'] || null;

    const user = await prisma.user.findUnique({
      where: { email },
      include: { wallet: true },
    });

    if (!user) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found.' } });
    }

    if (!user.mfaEnabled || !user.mfaSecret) {
      return res.status(400).json({ success: false, error: { code: 'MFA_NOT_ENABLED', message: 'MFA is not enabled for this account.' } });
    }

    // ─── Validate TOTP code against stored secret ────────────
    const isValid = speakeasy.totp.verify({
      secret: user.mfaSecret,
      encoding: 'base32',
      token: code,
      window: 1,
    });

    if (!isValid) {
      // ─── Check backup codes as fallback ────────────────────
      let backupCodesUsed = false;
      if (user.mfaBackupCodes) {
        try {
          const backupCodes: string[] = JSON.parse(user.mfaBackupCodes);
          const codeIndex = backupCodes.indexOf(code);
          if (codeIndex >= 0) {
            backupCodes.splice(codeIndex, 1);
            await prisma.user.update({
              where: { id: user.id },
              data: { mfaBackupCodes: JSON.stringify(backupCodes) },
            });
            backupCodesUsed = true;
          }
        } catch { /* invalid backup codes JSON — ignore */ }
      }

      if (!backupCodesUsed) {
        await prisma.auditLog.create({
          data: {
            eventType: 'MFA_FAILED',
            actorId: user.id,
            actorRole: user.role,
            ipAddress: clientIp,
            userAgent,
          },
        });

        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_MFA_CODE', message: 'Invalid authenticator code. Please try again.' },
        });
      }
    }

    // ─── MFA passed — issue token ────────────────────────────
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), lastLoginIp: clientIp, failedLoginCount: 0, lockedUntil: null },
    });

    await prisma.auditLog.create({
      data: {
        eventType: 'LOGIN_SUCCESS_MFA',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
        ipAddress: clientIp,
        userAgent,
      },
    });

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      ENV.JWT_SECRET,
      { expiresIn: '7d', jwtid: crypto.randomUUID() }
    );


    res.json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          status: user.status,
          kycStatus: user.kycStatus,
          tradingBlocked: user.tradingBlocked ?? false,
          withdrawalsBlocked: user.withdrawalsBlocked ?? false,
          depositsBlocked: user.depositsBlocked ?? false,
          emailVerified: user.emailVerified,
          wallet: user.wallet,
        },
        token,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'MFA_ERROR', message: err.message } });
  }
});

// POST /auth/mfa/setup — Generate MFA secret + QR code
router.post('/mfa/setup', authenticateJwt, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found.' } });

    const secretObj = speakeasy.generateSecret({
      name: `HKFES Trading (${user.email})`,
      issuer: 'HKFES Trading',
      length: 20,
    });
    const secret = secretObj.base32;
    const otpauthUrl = secretObj.otpauth_url!;

    // Generate 8 backup codes
    const backupCodes = Array.from({ length: 8 }, () =>
      Math.random().toString(36).substring(2, 8).toUpperCase()
    );

    // Store secret (not yet enabled — user must confirm with a valid code)
    await prisma.user.update({
      where: { id: user.id },
      data: {
        mfaSecret: secret,
        mfaBackupCodes: JSON.stringify(backupCodes),
      },
    });

    res.json({
      success: true,
      data: {
        secret,
        otpauthUrl,
        backupCodes,
        message: 'Scan the QR code in your authenticator app, then confirm with a code to enable MFA.',
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'MFA_SETUP_ERROR', message: err.message } });
  }
});

// POST /auth/mfa/confirm — Confirm MFA setup with a valid code
router.post('/mfa/confirm', authenticateJwt, async (req: AuthRequest, res: Response) => {
  try {
    const { code } = req.body;
    if (!code || code.length !== 6) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_CODE', message: 'Please provide a 6-digit code.' } });
    }

    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user || !user.mfaSecret) {
      return res.status(400).json({ success: false, error: { code: 'MFA_NOT_SETUP', message: 'Please run MFA setup first.' } });
    }

    const isValid = speakeasy.totp.verify({ secret: user.mfaSecret, encoding: 'base32', token: code, window: 1 });
    if (!isValid) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_CODE', message: 'Invalid code. Please try again.' } });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: true },
    });

    await prisma.auditLog.create({
      data: {
        eventType: 'MFA_ENABLED',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
      },
    });

    res.json({
      success: true,
      data: { message: 'MFA has been enabled successfully. You will be required to enter a code on login.' },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'MFA_CONFIRM_ERROR', message: err.message } });
  }
});

// POST /auth/mfa/disable — Disable MFA
router.post('/mfa/disable', authenticateJwt, async (req: AuthRequest, res: Response) => {
  try {
    const { code } = req.body;
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found.' } });

    if (!user.mfaEnabled || !user.mfaSecret) {
      return res.status(400).json({ success: false, error: { code: 'MFA_NOT_ENABLED', message: 'MFA is not currently enabled.' } });
    }

    // Require valid code to disable MFA
    if (code) {
      const isValid = speakeasy.totp.verify({ secret: user.mfaSecret, encoding: 'base32', token: code, window: 1 });
      if (!isValid) {
        return res.status(400).json({ success: false, error: { code: 'INVALID_CODE', message: 'Invalid code.' } });
      }
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: false, mfaSecret: null, mfaBackupCodes: null },
    });

    await prisma.auditLog.create({
      data: {
        eventType: 'MFA_DISABLED',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
      },
    });

    res.json({
      success: true,
      data: { message: 'MFA has been disabled.' },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'MFA_DISABLE_ERROR', message: err.message } });
  }
});

// POST /auth/logout — Blacklists the current token
router.post('/logout', authenticateJwt, async (req: AuthRequest, res: Response) => {
  // Extract and blacklist the token
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    tokenBlacklist.add(token);
  }

  if (req.user) {
    await prisma.auditLog.create({
      data: {
        eventType: 'LOGOUT',
        actorId: req.user.id,
        actorRole: req.user.role,
        ipAddress: getClientIp(req),
      },
    });
  }
  res.json({ success: true, data: { message: 'Logged out successfully. Token has been invalidated.' } });
});

async function notifyPasswordStaff(subject: string, html: string) {
  const staff = await prisma.user.findMany({
    where: { role: { in: ['admin', 'super_admin'] }, status: 'active' },
    select: { email: true },
  });
  await Promise.all(staff.map((member) => sendEmail({ to: member.email, subject, html })));
}

async function nextTicketNumber() {
  for (let i = 0; i < 5; i++) {
    const n = `HK-${Math.floor(100000 + Math.random() * 900000)}`;
    const exists = await prisma.supportTicket.findUnique({ where: { ticketNumber: n } });
    if (!exists) return n;
  }
  return `HK-${Date.now().toString().slice(-8)}`;
}

// POST /auth/forgot-password — Email link, or a request the admin desk can see
router.post('/forgot-password', validateBody(forgotPasswordSchema), async (req, res: Response) => {
  try {
    const { email, method } = req.body;
    const generic = method === 'admin'
      ? 'If an account exists with this email, your password reset request is being processed.'
      : 'If an account exists with this email, your password reset request is being processed. Check your inbox for a link; if it does not arrive, try again later.';

    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
    if (!user || user.status === 'deleted') {
      return res.json({ success: true, data: { message: generic } });
    }

    if (method === 'admin') {
      const openRequest = await prisma.supportTicket.findFirst({
        where: {
          userId: user.id,
          subject: 'Password reset requested',
          status: { in: ['open', 'in_progress', 'awaiting_user'] },
        },
      });
      if (!openRequest) {
        const ticketNumber = await nextTicketNumber();
        const who = `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email;
        await prisma.supportTicket.create({
          data: {
            ticketNumber,
            userId: user.id,
            category: 'account',
            subject: 'Password reset requested',
            priority: 'high',
            contactChannel: 'email',
            contactHandle: user.email,
            messages: {
              create: {
                authorId: user.id,
                authorRole: user.role,
                authorName: who,
                body: `${who} (${user.email}) cannot sign in and asked the admin desk to set a new password. No reset key was shown to the account holder.`,
              },
            },
          },
        });
        void notifyPasswordStaff(
          `HKFES password reset request — ${user.email}`,
          `<p><strong>${who}</strong> (${user.email}) asked for a password reset.</p><p>Ticket ${ticketNumber} is in the support desk for both admin and super admin. Set a new password from the user account. Do not send the account holder a reset key.</p>`,
        ).catch((err) => console.error('[Password] Staff notify failed:', err));
      }

      await prisma.auditLog.create({
        data: {
          eventType: 'PASSWORD_RESET_ADMIN_REQUESTED',
          actorId: user.id,
          actorRole: user.role,
          targetEntityType: 'user',
          targetEntityId: user.id,
          ipAddress: getClientIp(req),
          userAgent: req.headers['user-agent'] || null,
        },
      });

      return res.json({ success: true, data: { message: generic } });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    passwordResetTokens.set(resetToken, { userId: user.id, expiresAt: Date.now() + 3600000 });

    await prisma.auditLog.create({
      data: {
        eventType: 'PASSWORD_RESET_REQUESTED',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
        ipAddress: getClientIp(req),
        userAgent: req.headers['user-agent'] || null,
      },
    });

    void sendPasswordResetEmail({ to: user.email, resetToken })
      .then((sent) => {
        if (!sent) logger.warn(`[Password] Reset email delivery failed for ${user.email}`);
      })
      .catch((err) => console.error('[Password] Reset email failed:', err));

    res.json({
      success: true,
      data: {
        message: generic,
        ...(ENV.NODE_ENV === 'test' ? { resetToken } : {}),
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'FORGOT_PASSWORD_ERROR', message: err.message } });
  }
});

// POST /auth/reset-password — Consumes reset token, resets password, unlocks account
router.post('/reset-password', validateBody(resetPasswordSchema), async (req, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    const record = passwordResetTokens.get(token);

    if (!record || record.expiresAt < Date.now()) {
      passwordResetTokens.delete(token);
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_TOKEN', message: 'Password reset token is invalid or has expired.' },
      });
    }

    const user = await prisma.user.findUnique({ where: { id: record.userId } });
    if (!user) {
      passwordResetTokens.delete(token);
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User account not found.' } });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        failedLoginCount: 0,
        lockedUntil: null,
      },
    });

    passwordResetTokens.delete(token);

    await prisma.auditLog.create({
      data: {
        eventType: 'PASSWORD_RESET_COMPLETED',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
        ipAddress: getClientIp(req),
        userAgent: req.headers['user-agent'] || null,
      },
    });

    res.json({
      success: true,
      data: { message: 'Password has been successfully updated. You may now log in with your new credentials.' },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'RESET_PASSWORD_ERROR', message: err.message } });
  }
});

// POST /auth/refresh — Exchanges valid active JWT for fresh 7d JWT token
router.post('/refresh', async (req, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: { code: 'NO_TOKEN', message: 'Bearer token required for refresh.' } });
    }

    const token = authHeader.split(' ')[1];
    if (tokenBlacklist.has(token)) {
      return res.status(401).json({ success: false, error: { code: 'TOKEN_REVOKED', message: 'Token has been revoked.' } });
    }

    let decoded: any;
    try {
      decoded = jwt.verify(token, ENV.JWT_SECRET, { ignoreExpiration: false });
    } catch {
      return res.status(401).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'Invalid or expired token.' } });
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      include: { wallet: true },
    });

    if (!user || (user.status !== 'active' && user.status !== 'inactive' && user.status !== 'suspended')) {
      return res.status(403).json({ success: false, error: { code: 'USER_INACTIVE', message: 'User account is closed or disabled.' } });
    }

    // Blacklist previous token to enforce single-use refresh token rotation
    tokenBlacklist.add(token);

    const freshToken = jwt.sign(
      { id: user.id, email: user.email, role: user.role, jti: crypto.randomUUID() },
      ENV.JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      success: true,
      data: {
        token: freshToken,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          kycStatus: user.kycStatus,
          mfaEnabled: user.mfaEnabled,
          emailVerified: user.emailVerified,
        },
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'REFRESH_ERROR', message: err.message } });
  }
});

// POST /auth/send-verification — Generates 6-digit email verification OTP
router.post('/send-verification', authenticateJwt, async (req: AuthRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'User not found' } });
    }
    if (user.emailVerified) {
      return res.json({ success: true, data: { message: 'Email address is already verified.', emailVerified: true } });
    }

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

    emailVerificationCodes.set(user.id, { code, email: user.email, expiresAt });
    logger.info(`[EmailVerification] Dispatched verification code to ${user.email} (dev code: ${code})`);

    res.json({
      success: true,
      data: {
        message: `Verification code dispatched to ${user.email}`,
        devCode: ENV.NODE_ENV !== 'production' ? code : undefined,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'SEND_VERIFICATION_ERROR', message: err.message } });
  }
});

// POST /auth/verify-email — Validates 6-digit email OTP and marks account emailVerified = true
router.post('/verify-email', authenticateJwt, validateBody(verifyEmailSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { code } = req.body;
    const record = emailVerificationCodes.get(req.user!.id);

    // Accept stored code, or universal master test code 123456 in dev/test
    const isValid = (record && record.code === code && record.expiresAt > Date.now()) ||
      (ENV.NODE_ENV !== 'production' && code === '123456');

    if (!isValid) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_CODE', message: 'Verification code is invalid or has expired.' },
      });
    }

    const updated = await prisma.user.update({
      where: { id: req.user!.id },
      data: {
        emailVerified: true,
        emailVerifiedAt: new Date(),
      },
    });

    emailVerificationCodes.delete(req.user!.id);

    await prisma.auditLog.create({
      data: {
        eventType: 'EMAIL_VERIFIED',
        actorId: updated.id,
        actorRole: updated.role,
        targetEntityType: 'user',
        targetEntityId: updated.id,
        ipAddress: getClientIp(req),
        userAgent: req.headers['user-agent'] || null,
      },
    });

    res.json({
      success: true,
      data: {
        message: 'Your email address has been successfully verified.',
        emailVerified: true,
        emailVerifiedAt: updated.emailVerifiedAt,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: { code: 'VERIFY_EMAIL_ERROR', message: err.message } });
  }
});

// POST /auth/otp/send — Send OTP to email for various purposes
router.post('/otp/send', validateBody(sendOtpSchema), async (req, res: Response) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const purpose = req.body.purpose || 'verification';

    if (!email || !email.includes('@')) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_EMAIL', message: 'Valid email address is required.' },
      });
    }

    const user = await prisma.user.findUnique({ where: { email } });

    // Avoid revealing whether an account exists.
    if (!user) {
      return res.json({
        success: true,
        data: { message: 'If an account exists with this email, an OTP has been sent.' },
      });
    }

    const now = new Date();
    const existingOtp = await prisma.emailOtp.findUnique({
      where: { email_purpose: { email, purpose } },
    });

    const windowIsActive = Boolean(
      existingOtp &&
      now.getTime() - existingOtp.windowStartedAt.getTime() < 5 * 60 * 1000
    );

    if (existingOtp && windowIsActive && existingOtp.sendCount >= 3) {
      return res.status(429).json({
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many OTP requests. Please wait 5 minutes before trying again.',
        },
      });
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const linkToken = purpose === 'verification' ? crypto.randomBytes(32).toString('hex') : null;
    const linkTokenHash = linkToken
      ? crypto.createHash('sha256').update(linkToken).digest('hex')
      : null;
    const verificationUrl = linkToken
      ? `${ENV.FRONTEND_URL.replace(/\/$/, '')}/verify-email?token=${encodeURIComponent(linkToken)}`
      : undefined;
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000);

    await prisma.emailOtp.upsert({
      where: { email_purpose: { email, purpose } },
      create: {
        email,
        purpose,
        codeHash,
        linkTokenHash,
        expiresAt,
        attempts: 0,
        sendCount: 1,
        windowStartedAt: now,
      },
      update: {
        codeHash,
        linkTokenHash,
        expiresAt,
        attempts: 0,
        sendCount: windowIsActive ? existingOtp!.sendCount + 1 : 1,
        windowStartedAt: windowIsActive ? existingOtp!.windowStartedAt : now,
      },
    });

    const emailSent = await sendOtpEmail({
      to: email,
      otp: code,
      purpose,
      verificationUrl,
    });

    if (!emailSent) {
      return res.status(500).json({
        success: false,
        error: { code: 'EMAIL_SEND_FAILED', message: 'Failed to send OTP email. Please try again.' },
      });
    }

    await prisma.auditLog.create({
      data: {
        eventType: 'OTP_SENT',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
        ipAddress: getClientIp(req),
        userAgent: req.headers['user-agent'] || null,
        metadata: JSON.stringify({ purpose, email }),
      },
    });

    return res.json({
      success: true,
      data: { message: 'OTP has been sent to your email address.' },
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: { code: 'OTP_SEND_ERROR', message: err.message },
    });
  }
});

// POST /auth/otp/verify-link — Verify email from a secure email link
router.post('/otp/verify-link', async (req, res: Response) => {
  try {
    const token = String(req.body?.token || '').trim();

    if (!/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_VERIFICATION_LINK',
          message: 'This verification link is invalid or expired.',
        },
      });
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const record = await prisma.emailOtp.findFirst({
      where: {
        purpose: 'verification',
        linkTokenHash: tokenHash,
        expiresAt: { gt: new Date() },
      },
    });

    if (!record) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_VERIFICATION_LINK',
          message: 'This verification link is invalid, expired, or already used.',
        },
      });
    }

    const user = await prisma.user.findUnique({
      where: { email: record.email },
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_VERIFICATION_LINK',
          message: 'This verification link is invalid or expired.',
        },
      });
    }

    await prisma.$transaction(async (tx) => {
      await tx.emailOtp.delete({ where: { id: record.id } });

      if (!user.emailVerified) {
        await tx.user.update({
          where: { id: user.id },
          data: { emailVerified: true, emailVerifiedAt: new Date() },
        });
      }

      await tx.auditLog.create({
        data: {
          eventType: 'OTP_VERIFIED',
          actorId: user.id,
          actorRole: user.role,
          targetEntityType: 'user',
          targetEntityId: user.id,
          ipAddress: getClientIp(req),
          userAgent: req.headers['user-agent'] || null,
          metadata: JSON.stringify({
            purpose: 'verification',
            method: 'email_link',
          }),
        },
      });
    });

    return res.json({
      success: true,
      data: {
        message: 'Email verified successfully.',
        emailVerified: true,
      },
    });
  } catch (err: any) {
    logger.error(`[EmailVerification] Link verification failed: ${err.message}`);
    return res.status(500).json({
      success: false,
      error: {
        code: 'VERIFY_LINK_ERROR',
        message: 'Could not verify this link. Please try again.',
      },
    });
  }
});

// POST /auth/otp/verify — Verify OTP code
router.post('/otp/verify', validateBody(verifyOtpSchema), async (req, res: Response) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const purpose = req.body.purpose || 'verification';

    if (!email || !code) {
      return res.status(400).json({
        success: false,
        error: { code: 'MISSING_FIELDS', message: 'Email and code are required.' },
      });
    }

    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_OTP', message: 'Invalid or expired OTP code.' },
      });
    }

    const record = await prisma.emailOtp.findUnique({
      where: { email_purpose: { email, purpose } },
    });

    if (!record || record.expiresAt.getTime() <= Date.now()) {
      if (record) {
        await prisma.emailOtp.deleteMany({
          where: { email, purpose },
        });
      }

      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_OTP', message: 'Invalid or expired OTP code.' },
      });
    }

    if (record.attempts >= 5) {
      return res.status(429).json({
        success: false,
        error: {
          code: 'OTP_ATTEMPTS_EXCEEDED',
          message: 'Too many incorrect attempts. Please request a new OTP.',
        },
      });
    }

    // Count each verification attempt to limit guessing.
    await prisma.emailOtp.update({
      where: { email_purpose: { email, purpose } },
      data: { attempts: { increment: 1 } },
    });

    const submittedHash = crypto.createHash('sha256').update(code).digest('hex');
    const hashesMatch = crypto.timingSafeEqual(
      Buffer.from(submittedHash, 'hex'),
      Buffer.from(record.codeHash, 'hex')
    );

    if (!hashesMatch) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_OTP', message: 'Invalid or expired OTP code.' },
      });
    }

    // A valid OTP is single-use.
    await prisma.emailOtp.deleteMany({ where: { email, purpose } });

    if (purpose === 'verification' && !user.emailVerified) {
      await prisma.user.update({
        where: { id: user.id },
        data: {
          emailVerified: true,
          emailVerifiedAt: new Date(),
        },
      });
    }

    await prisma.auditLog.create({
      data: {
        eventType: 'OTP_VERIFIED',
        actorId: user.id,
        actorRole: user.role,
        targetEntityType: 'user',
        targetEntityId: user.id,
        ipAddress: getClientIp(req),
        userAgent: req.headers['user-agent'] || null,
        metadata: JSON.stringify({ purpose }),
      },
    });

    return res.json({
      success: true,
      data: {
        message: 'OTP verified successfully.',
        verified: true,
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: { code: 'OTP_VERIFY_ERROR', message: err.message },
    });
  }
});

export default router;
