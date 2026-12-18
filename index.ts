import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import path from 'path';
import prisma, { disconnectPrisma } from './lib/prisma';
import redisClient from './config/redis';
import cron from 'node-cron';
import { execFile } from 'child_process';
import logger, {
  httpLoggerMiddleware,
  globalErrorMiddleware,
  registerProcessErrorHandlers,
} from './lib/logger';
import { cacheGetOrSet } from './lib/cacheService';
import { normalizeHostname } from './lib/domainService';

import compression from 'compression';

// Register global crash and rejection traps early
registerProcessErrorHandlers();

const app = express();

// Enable HTTP response compression (gzip / deflate) for low-bandwidth mobile clients
app.use(compression({
  threshold: 1024, // Only compress responses larger than 1KB
  filter: (req, res) => {
    if (req.headers['x-no-compression']) {
      return false;
    }
    return compression.filter(req, res);
  }
}));

const PORT = process.env.PORT || 5001;

app.set('trust proxy', 1);


async function isAllowedCorsOrigin(origin: string): Promise<boolean> {
  const extraAllowedOrigins = (process.env.ALLOWED_HOSTS || process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  const allowedOrigins = new Set(
    [
      process.env.FRONTEND_URL,
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:3002',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:3001',
      'http://127.0.0.1:3002',
      'https://ugbekun-beta.vercel.app',
      'https://www.ugbekun-beta.vercel.app',
      'https://app.ugbekun.com',
      'https://www.app.ugbekun.com',
      'https://ugbekun.com',
      'https://www.ugbekun.com',
      'https://ugbekun.edu.ng',
      'https://www.ugbekun.edu.ng',
      ...extraAllowedOrigins,
    ].filter(Boolean) as string[]
  );

  if (allowedOrigins.has(origin)) return true;

  // Allow any PipeOps deployment or preview domain (e.g. ugbekun-frontend.abj.pipeops.app)
  if (/^https:\/\/([a-z0-9-]+\.)*pipeops\.app(:[0-9]+)?$/i.test(origin)) return true;

  // Allow any Vercel deployment or preview domain
  if (/^https:\/\/([a-z0-9-]+\.)*vercel\.app(:[0-9]+)?$/i.test(origin)) return true;

  // Allow official Ugbekun apex and subdomain hosts
  if (/^https?:\/\/([a-z0-9-]+\.)*ugbekun\.(com|edu\.ng)(:[0-9]+)?$/i.test(origin)) return true;

  if (process.env.NODE_ENV !== 'production') {
    if (/^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/i.test(origin)) {
      return true;
    }
  }

  // Dynamically allow active school custom domains and subdomains from database
  try {
    const originUrl = new URL(origin);
    const originHostname = normalizeHostname(originUrl.hostname);
    if (!originHostname) return false;

    const cleanHost = originHostname.startsWith('www.') ? originHostname.slice(4) : originHostname;

    // Cache lookup for 10 minutes (600s) to avoid hitting database on every CORS check
    const isAllowed = await cacheGetOrSet<boolean>(
      `cors:domain:${cleanHost}`,
      600,
      async () => {
        const branch = await prisma.branch.findFirst({
          where: {
            OR: [
              { customDomain: cleanHost },
              { customDomain: `www.${cleanHost}` },
              { subdomain: cleanHost },
            ],
            active: true,
          },
          select: { id: true },
        });
        return Boolean(branch);
      }
    );

    return Boolean(isAllowed);
  } catch (err) {
    return false;
  }
}

app.use(cors({
  origin: async (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    if (!origin) {
      callback(null, true);
      return;
    }

    try {
      const allowed = await isAllowedCorsOrigin(origin);
      callback(null, allowed);
    } catch (err) {
      callback(null, false);
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'x-admin-teacher-id', 'x-branch-id'],
  optionsSuccessStatus: 200
}));

// Normalize Content-Type headers (handles comma-separated proxy duplicates like "application/json, application/json")
app.use((req: Request, _res: Response, next: NextFunction) => {
  const ct = req.headers['content-type'];
  if (typeof ct === 'string' && ct.includes('application/json')) {
    req.headers['content-type'] = 'application/json';
  }
  next();
});

// Normalize duplicate /api prefixes e.g. /api/api/* -> /api/*
app.use((req: Request, _res: Response, next: NextFunction) => {
  if (req.url.startsWith('/api/api/')) {
    req.url = req.url.replace(/^\/api\/api\//, '/api/');
  }
  next();
});

// Allow larger JSON payloads for base64-encoded logos & preserve rawBody for HMAC webhook verification
app.use(express.json({
  limit: '25mb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf.toString('utf8');
  },
}));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// HTTP Request Logger Middleware (Writes to combined.log & error.log)
app.use(httpLoggerMiddleware);

// Global Cache-Control middleware for API endpoints to prevent stale response caching
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  next();
});

// Static uploads with revalidation cache control
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  }
}));

// Routes
import authRouter from './routes/auth';
import onboardingRouter from './routes/onboarding';
import superadminRouter from './routes/superadmin';
import adminRouter from './routes/admin';
import teacherRouter from './routes/teacher';
import studentRouter from './routes/student';
import parentRouter from './routes/parent';
import verifyRouter from './routes/verify';
import publicTenantRouter from './routes/publicTenant';
import platformApiRouter from './routes/platformApi';
import { uploadBase64File } from './lib/cloudinary';
import { bootstrapPlatformSettings } from './lib/platformRuntime';
import { autoMigrateGradingTables } from './lib/gradingService';
import { handleMyEduRideWebhook } from './lib/myedurideBridgeService';

// Public HMAC-SHA256 verified webhook endpoint for MyEduRide Gate Management events
const myedurideWebhookHandler = async (req: Request, res: Response) => {
  try {
    const rawBody = (req as any).rawBody || JSON.stringify(req.body || {});
    const branchIdHint = req.params.branchId ? parseInt(String(req.params.branchId), 10) : null;
    const result = await handleMyEduRideWebhook(prisma, rawBody, req.headers, branchIdHint);
    return res.status(result.status).json(result);
  } catch (err: any) {
    logger.error('MYEDURIDE_WEBHOOK', 'Webhook processing failed:', err);
    return res.status(500).json({ ok: false, message: err?.message || 'Webhook error' });
  }
};
app.post('/api/webhooks/myeduride', myedurideWebhookHandler);
app.post('/api/webhooks/myeduride/:branchId', myedurideWebhookHandler);

app.use('/api/public/tenant', publicTenantRouter);
app.use('/api/public', publicTenantRouter);
app.use('/api/v1', platformApiRouter);
app.use('/api/auth', authRouter);
app.use('/api/onboarding', onboardingRouter);
app.use('/api/superadmin', superadminRouter);
app.use('/api/admin', adminRouter);
app.use('/api/teacher', teacherRouter);
app.use('/api/student', studentRouter);
app.use('/api/parent', parentRouter);
app.use('/api/verify', verifyRouter);

// Media Upload Endpoint
app.post('/api/upload', async (req: Request, res: Response) => {
  try {
    const { base64, mime, folder } = req.body;
    if (!base64 || !mime) {
      return res.status(400).json({ success: false, message: 'Missing base64 data or mime type.' });
    }
    const url = await uploadBase64File({ base64, mime, folder: folder || 'ugbekun_tasks' });
    return res.json({ success: true, url });
  } catch (err: any) {
    logger.error('UPLOAD', 'Failed to upload media:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to upload media.' });
  }
});

// Client Telemetry Ingestion (Persists client-side frontend errors from user browsers)
app.post('/api/telemetry/client-error', (req: Request, res: Response) => {
  try {
    const { message, stack, url, route, componentStack, userId, role, userAgent } = req.body || {};
    if (!message) {
      return res.status(400).json({ success: false, message: 'Message is required.' });
    }
    logger.clientError({
      message: String(message),
      stack: stack ? String(stack) : undefined,
      url: url ? String(url) : undefined,
      route: route ? String(route) : undefined,
      componentStack: componentStack ? String(componentStack) : undefined,
      userId,
      role,
      userAgent: userAgent || req.headers['user-agent'] || '',
    });
    return res.json({ success: true });
  } catch (err: any) {
    logger.error('TELEMETRY', 'Failed to process client error report:', err);
    return res.status(500).json({ success: false, message: 'Telemetry error' });
  }
});

// Health Check Endpoint
app.get('/api/health', async (req: Request, res: Response) => {
  try {
    // Check DB Connection
    await prisma.$queryRaw`SELECT 1`;

    // Check Redis Connection
    let redisStatus = 'disconnected';
    try {
      const ping = await redisClient.ping();
      redisStatus = ping === 'PONG' ? 'connected' : 'disconnected';
    } catch (redisError: any) {
      console.warn('[HEALTH] Redis health check failed:', redisError.message);
      redisStatus = redisError.message?.includes('NOAUTH') ? 'auth_required' : 'error';
    }

    res.status(200).json({
      status: 'ok',
      message: 'Server is healthy',
      database: 'connected',
      redis: redisStatus
    });
  } catch (error: any) {
    console.error('Health check failed:', error);
    res.status(500).json({
      status: 'error',
      message: 'Health check failed',
      error: error.message
    });
  }
});

// Basic Root Route
app.get('/', (req: Request, res: Response) => {
  res.send('Welcome to Ugbekun 2.0 Backend API (TypeScript Engine)');
});

// Global Express Error Middleware (Catches unhandled route exceptions & logs to error.log)
app.use(globalErrorMiddleware);

// ─────────────────────────────────────────────────────────────────────────────
// SCHEDULED CRON JOBS
// ─────────────────────────────────────────────────────────────────────────────

// 1. Weekly Attendance Gamification Evaluator
//    Runs every Monday at 06:00 AM server time
cron.schedule('0 6 * * 1', () => {
  logger.info('CRON', 'Running weekly attendance gamification evaluation...');
  execFile('node', ['scripts/evaluateWeeklyAttendance.js'], { cwd: __dirname }, (err, stdout, stderr) => {
    if (err) {
      logger.error('CRON', 'Weekly attendance evaluation failed:', err);
    } else {
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    }
  });
}, { timezone: 'Africa/Lagos' });

// 2. Weekly Attrition Radar Evaluator
//    Runs every Monday at 06:30 AM server time
cron.schedule('30 6 * * 1', () => {
  logger.info('CRON', 'Running weekly AI predictive attrition radar...');
  execFile('node', ['scripts/evaluateWeeklyAttrition.js'], { cwd: __dirname }, (err, stdout, stderr) => {
    if (err) {
      logger.error('CRON', 'Weekly attrition radar failed:', err);
    } else {
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    }
  });
}, { timezone: 'Africa/Lagos' });

logger.info('CRON', 'Scheduled jobs registered: Weekly Attendance (Mon 06:00) + Attrition Radar (Mon 06:30) [Africa/Lagos]');

// Graceful shutdown
process.on('SIGINT', async () => {
  logger.info('SHUTDOWN', 'SIGINT received. Disconnecting database and redis...');
  await disconnectPrisma();
  await redisClient.quit();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  logger.info('SHUTDOWN', 'SIGTERM received. Disconnecting database and redis...');
  await disconnectPrisma();
  await redisClient.quit();
  process.exit(0);
});

// Start HTTP server and overlay saved global platform settings onto runtime env.
app.listen(PORT, () => {
  logger.info('SERVER', `Server is running on port ${PORT} (TypeScript Engine)`);
  bootstrapPlatformSettings()
    .then(() => logger.info('PLATFORM', 'Global settings loaded into runtime'))
    .catch((error) => logger.warn('PLATFORM', 'Failed to bootstrap settings:', { error: error?.message || error }));

  autoMigrateGradingTables()
    .catch((error) => logger.warn('MIGRATION', 'Grading auto-migration note:', { error: error?.message || error }));
});

export default app;
