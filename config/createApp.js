const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const path = require('path');
const Sentry = require('@sentry/node');
const config = require('./environment');
const { errorHandler, requestLogger, requestMetrics, sanitizeInput } = require('../middlewares');
const {
  receiveConsultationRecord,
} = require('../controllers/internal/consultationRecordsController');

// v1 Chat Module
const { chatRoutes } = require('../chat');

// v1 Patient/Dietician routers (AI_EXECUTION_PLAN.md Phase 5, P5-01) - each
// wraps the existing legacy router plus a couple of new v1-only endpoints,
// see routes/v1/index.js.
const { v1Patient, v1Dietician } = require('../routes/v1');

// Import routes
const { patientRoutes, dieticianRoutes, internalRoutes, adminRoutes } = require('../routes');

function createApp() {
  const app = express();

  // Both deployment targets (Vercel serverless for dev, and the Oracle
  // Cloud VPS behind Coolify's Traefik proxy for prod) sit behind exactly
  // one reverse proxy hop. Without this, req.ip (and therefore every rate
  // limiter's default per-IP bucket - see middlewares/rateLimiters.js)
  // resolves to the proxy's own IP for every request, not the real
  // client's - collapsing all traffic into a single shared bucket instead
  // of limiting per-user. `1` = trust the X-Forwarded-For value set by
  // that one hop, no further back.
  app.set('trust proxy', 1);

  // Security headers (helmet) and gzip/deflate compression - both purely
  // additive, no behavior change for a well-formed request/response.
  // contentSecurityPolicy is off: this is a pure JSON API consumed by
  // native mobile apps, not a server-rendered site - a CSP header has no
  // effect on API responses and helmet's default policy is meant for HTML
  // pages, so leaving it enabled would just be dead configuration.
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(compression());

  // Structured request logging with a per-request id (see
  // middlewares/requestLogger.js) - registered early so every request gets
  // logged/timed regardless of where it fails.
  app.use(requestLogger);

  // Per-request timing + DB-query attribution (perf-observability-and-
  // validation task 2.1). Right after the logger so it wraps every route;
  // purely observational, read back at GET /api/internal/cron/metrics.
  app.use(requestMetrics);

  // CORS configuration. Native mobile apps (Dio/http don't send an Origin
  // header the way browsers do), curl, Postman, and server-to-server calls
  // are always allowed - CORS is a browser-enforced mechanism and doesn't
  // apply to them regardless. For a browser-based consumer (e.g. a Flutter
  // web build), only CLIENT_ORIGIN/DIETICIAN_ORIGIN are allowed once
  // configured; until then this stays as permissive as the previous
  // wildcard, so setting those env vars is what locks CORS down (see
  // docs/SECURITY.md and .env.example) rather than a prerequisite for the
  // app to keep working today.
  const lockedOrigins = [config.clientOrigin, config.dieticianOrigin].filter(Boolean);
  // The admin origin only joins the list when CORS is already locked down.
  // When nothing is configured CORS stays open, and adding the admin origin
  // to an empty list would silently lock out every other browser client.
  const allowedOrigins =
    lockedOrigins.length > 0 && config.admin?.origin
      ? [...lockedOrigins, config.admin.origin]
      : lockedOrigins;
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedOrigins.length === 0) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new Error(`Origin ${origin} not allowed by CORS`));
      },
      credentials: false,
    })
  );

  // Consult service records webhook. Must stay ABOVE express.json(): its
  // signature is computed over the raw request bytes, which the JSON parser
  // would consume and re-serialise. It authenticates with its own HMAC
  // signature (utils/consultSignature.js), not a user JWT or the cron secret.
  app.post(
    '/api/internal/consultation-records',
    express.raw({ type: 'application/json', limit: '256kb' }),
    receiveConsultationRecord
  );

  // Body parser
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Strips any key starting with '$' or containing '.' from req.body/
  // req.params (NoSQL injection prevention - a key like {"$gt": ""}
  // reaching a Mongoose query unsanitized could bypass an intended
  // filter). See middlewares/sanitizeInput.js for why this is NOT
  // express-mongo-sanitize's own middleware() export used directly - it
  // throws on every request under Express 5 (confirmed empirically).
  app.use(sanitizeInput);

  // Serve static files (uploads)
  app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

  // v1 Chat API Routes (WhatsApp-like messaging)
  app.use('/api/v1/chat', chatRoutes);

  // v1 Patient/Dietician API Routes (AI_EXECUTION_PLAN.md Phase 5, P5-01) -
  // every legacy endpoint below is also reachable under these prefixes,
  // plus new v1-only dashboard/unread-count endpoints. Registered before
  // the legacy mounts purely for readability (grouping all /api/v1/* mounts
  // together) - Express matches by path prefix, not registration order
  // across different prefixes, so this ordering has no behavioral effect.
  app.use('/api/v1/patient', v1Patient);
  app.use('/api/v1/dietician', v1Dietician);

  // Patient API Routes (Primary focus for Flutter frontend)
  app.use('/api/patient', patientRoutes);

  // Dietician API Routes
  app.use('/api/dietician', dieticianRoutes);

  // Internal/cron-triggered routes (shared-secret auth, not user JWT)
  app.use('/api/internal', internalRoutes);

  // Admin panel API (admin.docwellness.fit): Google SSO admin only.
  app.use('/api/admin', adminRoutes);

  // Health check route
  app.get('/health', (req, res) => {
    res.status(200).json({
      success: true,
      message: 'Docwellness API is running',
      timestamp: new Date().toISOString(),
    });
  });

  // API documentation route
  app.get('/api', (req, res) => {
    res.status(200).json({
      success: true,
      message: 'Welcome to Docwellness API',
      version: '1.0.0',
      documentation: 'Patient API endpoints for Flutter frontend',
      endpoints: {
        patient: {
          base: '/api/patient',
          auth: {
            register: 'POST /api/patient/auth/register',
            login: 'POST /api/patient/auth/login',
            me: 'GET /api/patient/auth/me',
            logout: 'POST /api/patient/auth/logout',
            forgotPassword: 'POST /api/patient/auth/forgot-password',
            resetPassword: 'POST /api/patient/auth/reset-password/:token',
            changePassword: 'PUT /api/patient/auth/change-password',
          },
          profile: {
            get: 'GET /api/patient/profile',
            update: 'PUT /api/patient/profile',
            uploadImage: 'POST /api/patient/profile/image',
            delete: 'DELETE /api/patient/profile',
            healthProfile: 'GET/PUT /api/patient/health-profile',
          },
          mealLogs: {
            create: 'POST /api/patient/meal-logs',
            getAll: 'GET /api/patient/meal-logs',
            getToday: 'GET /api/patient/meal-logs/today',
            getStats: 'GET /api/patient/meal-logs/stats',
            getById: 'GET /api/patient/meal-logs/:id',
            update: 'PUT /api/patient/meal-logs/:id',
            delete: 'DELETE /api/patient/meal-logs/:id',
          },
          progress: {
            create: 'POST /api/patient/progress',
            getAll: 'GET /api/patient/progress',
            getStats: 'GET /api/patient/progress/stats',
            getGoal: 'GET /api/patient/progress/goal',
            getById: 'GET /api/patient/progress/:id',
            update: 'PUT /api/patient/progress/:id',
            uploadImages: 'POST /api/patient/progress/:id/images',
            delete: 'DELETE /api/patient/progress/:id',
          },
          payments: {
            submitManualProof: 'POST /api/patient/payments/manual-proof',
          },
        },
      },
    });
  });

  // 404 handler
  app.use((req, res, next) => {
    res.status(404).json({
      success: false,
      message: `Route ${req.originalUrl} not found`,
    });
  });

  // Sentry needs to see errors before our own handler formats/logs them.
  // No-ops when SENTRY_DSN isn't configured.
  Sentry.setupExpressErrorHandler(app);

  // Global error handler
  app.use(errorHandler);

  return app;
}

module.exports = createApp;
