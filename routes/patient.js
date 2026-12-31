/**
 * Patient Routes
 * All routes are prefixed with /api/patient
 * These routes are accessible only to patients
 */

const express = require('express');
const router = express.Router();

// Import middlewares
const authenticate = require('../middlewares/auth');
const supabaseTokenOnly = require('../middlewares/supabaseTokenOnly');
const { roleCheck } = require('../middlewares/roleCheck');
const {
  validateRegister,
  validateUpdateProfile,
  validateManualPaymentProof,
  validateConsent,
} = require('../middlewares/validation');

// Import patient controllers
const {
  authController,
  profileController,
  mealLogController,
  progressController,
  paymentController,
  dietPlanRequestController,
  dietController,
  waterController,
  supplementLogController,
  firstConsultationController,
  timelineController,
  exerciseController,
} = require('../controllers/patient');
const {
  consultationFormController,
} = require('../controllers/dietician');

// Middleware for file uploads
const upload = require('../middlewares/upload');
const validateObjectIdParam = require('../middlewares/validateObjectIdParam');
const {
  authLimiter,
  messageLimiter,
  uploadLimiter,
  exportLimiter,
  consentLimiter,
} = require('../middlewares/rateLimiters');
const { loginRole, deviceRiskGate } = require('../middlewares/deviceRisk');
const { requireLoggingOpen, requireWeightWindowOpen } = require('../middlewares/planEndGuard');

// Middleware to check if user is a patient
const patientOnly = [authenticate, roleCheck('patient')];

// Reject a malformed :id (e.g. the literal string "undefined") with a clean
// 400 before it ever reaches a Mongoose query - see validateObjectIdParam's
// doc comment for the production CastError this was closing.
router.param('id', validateObjectIdParam);
router.param('taskId', validateObjectIdParam);

// ==========================================
// Authentication Routes (Public)
// ==========================================

/**
 * @route   GET /api/patient/app-config
 * @desc    Public runtime config for the patient app - currently just the
 *          minimum supported build number (PATIENT_APP_MIN_BUILD) that
 *          drives forced in-app updates.
 */
router.get('/app-config', (req, res) => {
  res.status(200).json({
    success: true,
    data: { minBuildNumber: require('../config/environment').patientApp.minBuildNumber },
  });
});

/**
 * @route   POST /api/patient/auth/signup-request
 * @desc    Creates the Supabase identity (unconfirmed) and emails a
 *          verification code via Resend. The app then verifies that code
 *          directly against Supabase to get a session before calling
 *          /auth/register below.
 */
router.post('/auth/signup-request', authLimiter, authController.signupRequest);

/**
 * @route   POST /api/patient/auth/verify-signup-otp
 * @desc    Verifies the signup-request code and returns a Supabase session -
 *          server-side replacement for the client calling
 *          supabase.auth.verifyOtp(type: 'signup') directly.
 */
router.post('/auth/verify-signup-otp', authLimiter, authController.verifySignupOtpEndpoint);

/**
 * @route   POST /api/patient/auth/login
 * @desc    Log in with email/password - server-side replacement for the
 *          client calling supabase.auth.signInWithPassword() directly.
 *          loginRole('patient') + deviceRiskGate('patient') (P9-B2/P9-B5)
 *          pick the patient lockout threshold and soft device-risk policy.
 */
router.post('/auth/login', authLimiter, loginRole('patient'), deviceRiskGate('patient'), authController.login);

/**
 * @route   POST /api/patient/auth/register
 * @desc    Complete registration - links a verified Supabase identity to a
 *          new Mongo profile. Requires a valid Supabase access token (from
 *          verifying the signup-request code), but no linked profile is
 *          expected to exist yet (that's what this creates).
 */
router.post('/auth/register', authLimiter, supabaseTokenOnly, validateRegister, authController.register);

/**
 * @route   GET /api/patient/auth/check-email/:email
 * @desc    Check if email is available
 */
router.get('/auth/check-email/:email', authLimiter, authController.checkEmail);

/**
 * @route   POST /api/patient/auth/forgot-password
 * @desc    Request a password reset code (delivered via Resend, not
 *          Supabase's own email templates). The app then calls
 *          /auth/reset-password below with the code.
 */
router.post('/auth/forgot-password', authLimiter, authController.forgotPassword);

/**
 * @route   POST /api/patient/auth/reset-password
 * @desc    Verifies the forgot-password code and sets the new password in
 *          one call - server-side replacement for the client's own
 *          verifyOtp -> updateUser -> signOut sequence.
 */
router.post('/auth/reset-password', authLimiter, authController.resetPassword);

/**
 * @route   POST /api/patient/auth/refresh
 * @desc    Exchanges a refresh token for a new session - server-side
 *          replacement for the client's own supabase.auth.refreshSession().
 */
router.post('/auth/refresh', authLimiter, loginRole('patient'), authController.refresh);

// ==========================================
// Authentication Routes (Protected)
// ==========================================

/**
 * @route   GET /api/patient/auth/me
 * @desc    Get current logged in patient
 */
router.get('/auth/me', patientOnly, authController.getMe);

/**
 * @route   POST /api/patient/auth/change-password
 * @desc    Reauthenticates with the current password, sets a new one, and
 *          signs out every other session on the account.
 */
router.post('/auth/change-password', patientOnly, authController.changePassword);

/**
 * @route   POST /api/patient/auth/logout
 * @desc    Logout patient - revokes the caller's Supabase session.
 */
router.post('/auth/logout', patientOnly, authController.logout);

// ==========================================
// Profile Routes
// ==========================================

/**
 * @route   GET /api/patient/profile
 * @desc    Get patient profile
 */
router.get('/profile', patientOnly, profileController.getProfile);

/**
 * @route   PUT /api/patient/profile
 * @desc    Update patient profile
 */
router.put('/profile', patientOnly, validateUpdateProfile, profileController.updateProfile);

/**
 * @route   POST /api/patient/profile/image
 * @desc    Upload profile image
 */
router.post(
  '/profile/image',
  patientOnly,
  uploadLimiter,
  upload.single('profileImage'),
  profileController.uploadProfileImage
);

/**
 * @route   DELETE /api/patient/profile
 * @desc    Delete patient account
 */
router.delete('/profile', patientOnly, profileController.deleteAccount);

/**
 * @route   GET /api/patient/data-deletion/categories
 * @desc    Data categories the patient can choose to delete
 */
router.get('/data-deletion/categories', patientOnly, profileController.getDeletableDataCategories);

/**
 * @route   POST /api/patient/data-deletion
 * @desc    Delete selected data categories (or the whole account); password required
 */
router.post('/data-deletion', patientOnly, profileController.requestDataDeletion);

/**
 * @route   GET /api/patient/data-export
 * @desc    Download the patient's own data as JSON (rate limited, no-store)
 */
router.get('/data-export', patientOnly, exportLimiter, profileController.exportMyData);

/**
 * @route   GET /api/patient/consent
 * @desc    Current consent state per type
 */
router.get('/consent', patientOnly, profileController.getConsent);

/**
 * @route   POST /api/patient/consent
 * @desc    Record a consent grant or withdrawal
 * @body    { type, granted, policyVersion, source }
 */
router.post('/consent', patientOnly, validateConsent, consentLimiter, profileController.setConsent);

// ==========================================
// Health Profile Routes
// ==========================================

/**
 * @route   GET /api/patient/health-profile
 * @desc    Get health profile
 */
router.get('/health-profile', patientOnly, profileController.getHealthProfile);

/**
 * @route   PUT /api/patient/health-profile
 * @desc    Update health profile
 */
router.put('/health-profile', patientOnly, profileController.updateHealthProfile);

router.get('/meal-log/screen-data', patientOnly, dietController.getMealLogScreenData);

router.get('/meal-log/today-stats', patientOnly, dietController.getTodayMealLogStats);

router.post('/meal-log', patientOnly, requireLoggingOpen, dietController.submitMealLog);

// requireLoggingOpen sits after multer so a multipart `date` is parsed before the guard reads it.
router.post('/meal-log/add-note', patientOnly, uploadLimiter, upload.single('file'), requireLoggingOpen, dietController.addMealNote);

// ==========================================
// Tracking Data (Charts - calorie, weight, BMI trends)
// ==========================================
router.get('/tracking-data', patientOnly, progressController.getTrackingData);

// ==========================================
// Progress Routes
// ==========================================

/**
 * @route   POST /api/patient/progress
 * @desc    Create progress entry (with optional body image upload)
 */
router.post(
  '/progress',
  patientOnly,
  requireWeightWindowOpen,
  uploadLimiter,
  upload.fields([
    { name: 'bodyImage', maxCount: 1 },
    { name: 'bodyImage2', maxCount: 1 },
    { name: 'beforeImage', maxCount: 1 },
    { name: 'afterImage', maxCount: 1 },
  ]),
  progressController.createProgress
);

/**
 * @route   GET /api/patient/progress
 * @desc    Get all progress entries
 */
router.get('/progress', patientOnly, progressController.getProgress);

/**
 * @route   GET /api/patient/progress/stats
 * @desc    Get progress statistics
 */
router.get('/progress/stats', patientOnly, progressController.getProgressStats);

/**
 * @route   GET /api/patient/progress/goal
 * @desc    Get goal progress
 */
router.get('/progress/goal', patientOnly, progressController.getGoalProgress);

/**
 * @route   GET /api/patient/progress/:id
 * @desc    Get progress by ID
 */
router.get('/progress/:id', patientOnly, progressController.getProgressById);

/**
 * @route   PUT /api/patient/progress/:id
 * @desc    Update progress entry (with optional body image upload - same
 *          fields as POST /progress, for editing an already-logged week)
 */
router.put(
  '/progress/:id',
  patientOnly,
  requireWeightWindowOpen,
  uploadLimiter,
  upload.fields([
    { name: 'bodyImage', maxCount: 1 },
    { name: 'bodyImage2', maxCount: 1 },
    { name: 'beforeImage', maxCount: 1 },
    { name: 'afterImage', maxCount: 1 },
  ]),
  progressController.updateProgress
);

/**
 * @route   POST /api/patient/progress/:id/images
 * @desc    Upload progress images (before/after)
 */
router.post(
  '/progress/:id/images',
  patientOnly,
  requireWeightWindowOpen,
  uploadLimiter,
  upload.fields([
    { name: 'beforeImage', maxCount: 1 },
    { name: 'afterImage', maxCount: 1 },
  ]),
  progressController.uploadProgressImages
);

/**
 * @route   DELETE /api/patient/progress/:id
 * @desc    Delete progress entry
 */
router.delete('/progress/:id', patientOnly, requireWeightWindowOpen, progressController.deleteProgress);

// ==========================================
// Payment Routes
// ==========================================

/**
 * @route   POST /api/patient/diet-plan-requests
 * @desc    Create a diet plan request after patient submits form
 */
router.post('/diet-plan-requests', patientOnly, dietPlanRequestController.createDietPlanRequest);

/**
 * @route   GET /api/patient/diet-plan-requests/status
 * @desc    Get the latest diet plan request status for the patient
 */
router.get('/diet-plan-requests/status', patientOnly, dietPlanRequestController.getRequestStatus);

/**
 * @route   GET /api/patient/diet-plan-requests/all
 * @desc    List every diet plan request ("order") the patient has ever
 *          submitted, for the profile screen's "Your Orders" list. Must be
 *          registered before the GET /:id route below.
 */
router.get('/diet-plan-requests/all', patientOnly, dietPlanRequestController.listRequests);

/**
 * @route   GET /api/patient/diet-plan-requests/:id
 * @desc    Get one specific diet plan request's full Order Summary detail
 */
router.get('/diet-plan-requests/:id', patientOnly, dietPlanRequestController.getRequestById);

/**
 * @route   GET /api/patient/consultation-form-template
 * @desc    Get the field definitions for the patient's assigned dietician's
 *          first-consultation questionnaire (labels/types/sections/etc,
 *          not the patient's own answers - see /first-consultation for that)
 */
router.get(
  '/consultation-form-template',
  patientOnly,
  consultationFormController.getTemplateForPatient
);

/**
 * @route   GET /api/patient/first-consultation
 * @desc    Get the patient's own first consultation (as filled in by their
 *          dietician), so they can review it before consenting
 */
router.get('/first-consultation', patientOnly, firstConsultationController.getMyFirstConsultation);

/**
 * @route   PUT /api/patient/first-consultation/consent
 * @desc    Patient submits the Consent & Confidentiality section - the only
 *          part of the first consultation they can edit themselves
 * @body    { acknowledged: boolean, signatureName: string }
 */
router.put(
  '/first-consultation/consent',
  patientOnly,
  firstConsultationController.submitConsent
);

/**
 * @route   POST /api/patient/diet-plan-requests/:id/renew
 * @desc    Start a renewal cycle on an already-activated diet plan request
 */
router.post(
  '/diet-plan-requests/:id/renew',
  patientOnly,
  dietPlanRequestController.startRenewal
);

/**
 * @route   GET /api/patient/diet/active
 * @desc    Get currently active diet plan with recipes and summaries
 */
router.get('/diet/active', patientOnly, dietController.getActiveDietPlanForPatient);

/**
 * @route   GET /api/patient/diet/week-completion?week=N
 * @desc    Real per-day/week meal-logging completion for diet-plan week N
 */
router.get('/diet/week-completion', patientOnly, dietController.getWeekCompletion);

/**
 * @route   GET /api/patient/diet/groceries
 * @desc    Get grocery lists for every finalized/ready week, in one call
 */
router.get('/diet/groceries', patientOnly, dietController.getGroceriesForCurrentWeek);

/**
 * @route   GET /api/patient/diet/groceries/checked
 * @desc    Persisted grocery "bought" ticks (all weeks, or ?week=N)
 */
router.get('/diet/groceries/checked', patientOnly, dietController.getGroceryChecklist);

/**
 * @route   PATCH /api/patient/diet/groceries/checked
 * @desc    Tick/untick grocery items: { week, items: [{ key, purchased }] }
 */
router.patch('/diet/groceries/checked', patientOnly, requireLoggingOpen, dietController.updateGroceryChecklist);

/**
 * @route   POST /api/patient/payments/manual-proof
 * @desc    Submit manual payment proof (image + amount details)
 */
router.post(
  '/payments/manual-proof',
  patientOnly,
  uploadLimiter,
  upload.single('proofImage'),
  validateManualPaymentProof,
  paymentController.submitManualPaymentProof
);

// ==========================================
// Custom Food Request Routes
// ==========================================

/**
 * @route   POST /api/patient/custom-food
 * @desc    Create a custom food request
 */
router.post(
  '/custom-food',
  patientOnly,
  uploadLimiter,
  upload.single('imageUrl'), // field name used in Flutter FormData
  dietController.createCustomFoodRequest
);

// ==========================================
// Chat Routes (Patient App Only)
// ==========================================

const chatController = require('../controllers/chatController');

/**
 * @route   GET /api/patient/chat/conversations
 * @desc    Get all conversations for patient
 */
router.get('/chat/conversations', patientOnly, chatController.getConversations);

/**
 * @route   POST /api/patient/chat/conversations
 * @desc    Get or create a conversation with dietician
 */
router.post('/chat/conversations', patientOnly, chatController.getOrCreateConversation);

/**
 * @route   GET /api/patient/chat/assigned-dietician
 * @desc    Get assigned dietician for patient
 */
router.get('/chat/assigned-dietician', patientOnly, chatController.getAssignedDietician);

/**
 * @route   GET /api/patient/chat/conversations/:conversationId/messages
 * @desc    Get messages for a specific conversation
 */
router.get('/chat/conversations/:conversationId/messages', patientOnly, chatController.getMessages);

/**
 * @route   POST /api/patient/chat/message
 * @desc    Send a message in conversation (patient auto-routes to default dietician)
 */
router.post('/chat/message', patientOnly, messageLimiter, upload.single('image'), chatController.sendMessage);

/**
 * @route   POST /api/patient/chat/upload-image
 * @desc    Upload a chat image to Cloudinary and return the URL
 */
router.post('/chat/upload-image', patientOnly, uploadLimiter, upload.single('file'), chatController.uploadChatImage);

/**
 * @route   POST /api/patient/chat/conversations/:conversationId/read
 * @desc    Mark conversation messages as read
 */
router.post('/chat/conversations/:id/read', patientOnly, chatController.markAsRead);

/**
 * @route   PATCH /api/patient/chat/conversations/:id/archive
 * @desc    Archive a conversation from this patient's own chat list
 */
router.patch('/chat/conversations/:id/archive', patientOnly, chatController.archiveConversation);

/**
 * @route   PATCH /api/patient/chat/conversations/:id/unarchive
 * @desc    Unarchive a conversation back into this patient's chat list
 */
router.patch('/chat/conversations/:id/unarchive', patientOnly, chatController.unarchiveConversation);

// ==========================================
// Doctor Notes Routes (Patient App)
// ==========================================

/**
 * @route   GET /api/patient/doctor-notes
 * @desc    Get all doctor notes sent to this patient
 */
router.get('/doctor-notes', patientOnly, chatController.getPatientDoctorNotes);

router.get('/meal-logs/today', patientOnly, mealLogController.getTodayMealLogs);
router.get('/meal-logs/stats', patientOnly, mealLogController.getMealLogStats);
router.get('/meal-logs/calorie-trend', patientOnly, mealLogController.getCalorieTrend);
router.get('/meal-logs', patientOnly, mealLogController.getAllMealLogs);
router.post('/meal-logs', patientOnly, requireLoggingOpen, mealLogController.createMealLog);
router.put('/meal-logs/:id/meal/:mealIndex', patientOnly, requireLoggingOpen, mealLogController.updateMealLog);
router.delete('/meal-logs/:id/meal/:mealIndex', patientOnly, requireLoggingOpen, mealLogController.deleteMealLog);
router.post(
  '/meal-logs/:id/meal/:mealIndex/complete',
  patientOnly,
  requireLoggingOpen,
  mealLogController.completeMeal
);
router.post('/meal-notes', patientOnly, uploadLimiter, upload.single('image'), requireLoggingOpen, mealLogController.addMealNote);

// ==========================================
// Water Intake Routes
// ==========================================
router.post('/water/log', patientOnly, requireLoggingOpen, waterController.logWater);
router.get('/water/today', patientOnly, waterController.getToday);
router.get('/water/history', patientOnly, waterController.getHistory);
router.put('/water/goal', patientOnly, waterController.updateGoal);

// Supplement logging (optional - never counts toward adherence)
router.get('/supplement-log', patientOnly, supplementLogController.getSupplementLogs);
router.post('/supplement-log', patientOnly, requireLoggingOpen, supplementLogController.logSupplement);
router.delete('/supplement-log', patientOnly, requireLoggingOpen, supplementLogController.unlogSupplement);

// ==========================================
// Exercise Plan (patient-facing)
// ==========================================

router.get('/exercise/active', patientOnly, exerciseController.getActiveExercisePlanForPatient);
router.get('/exercise-log/today-stats', patientOnly, exerciseController.getTodayExerciseStats);
router.post('/exercise-log', patientOnly, requireLoggingOpen, exerciseController.submitExerciseLog);

// ==========================================
// Client Journeys (dietician-curated before/after + review)
// ==========================================

/**
 * @route   GET /api/patient/client-journeys
 * @desc    Active client journeys from the patient's dietician
 */
const { getActiveClientJourneysForPatient } = require('../controllers/dietician/clientJourneyController');
router.get('/client-journeys', patientOnly, getActiveClientJourneysForPatient);

// ==========================================
// Device Token (push notifications)
// ==========================================
const deviceTokenController = require('../controllers/deviceTokenController');

/**
 * @route   POST /api/patient/device-token
 * @desc    Register/refresh this device's FCM token for push notifications
 */
router.post('/device-token', patientOnly, deviceTokenController.registerDeviceToken);

// ==========================================
// Goal Journey Timeline Routes
// ==========================================
// Distinct from the photo-based Journey routes above - this is a
// task/adherence timeline toward a weight goal, not before/after images.

/**
 * @route   GET /api/patient/timeline?from=-14&to=30
 * @desc    Full goal + stats + windowed milestone/task list
 */
router.get('/timeline', patientOnly, timelineController.getTimeline);

/**
 * @route   GET /api/patient/timeline/summary
 * @desc    Header stats only (light poll after a check-in)
 */
router.get('/timeline/summary', patientOnly, timelineController.getTimelineSummary);

/**
 * @route   GET /api/patient/timeline/days/:date/logs
 * @desc    What this patient actually logged that day
 */
router.get('/timeline/days/:date/logs', patientOnly, timelineController.getMyDayLogs);

/**
 * @route   POST /api/patient/check-ins
 * @desc    Mark a task done for today
 */
router.post('/check-ins', patientOnly, requireLoggingOpen, timelineController.createCheckIn);

/**
 * @route   DELETE /api/patient/check-ins/today/:taskId
 * @desc    Uncheck a task for today
 */
router.delete('/check-ins/today/:taskId', patientOnly, requireLoggingOpen, timelineController.deleteTodayCheckIn);

// ==========================================
// Videos Routes (visible videos from dietician)
// ==========================================
const { getVisibleVideosForPatient } = require('../controllers/dietician/videoController');
router.get('/videos', patientOnly, getVisibleVideosForPatient);

// ==========================================
// Quotes Routes (active quotes from dietician)
// ==========================================
const { getActiveQuotesForPatient } = require('../controllers/dietician/quoteController');
router.get('/quotes', patientOnly, getActiveQuotesForPatient);

// ==========================================
// Social Media Routes (dietician's YouTube/Instagram, About Doctor page)
// ==========================================
const { getActiveSocialPostsForPatient } = require('../controllers/dietician/socialMediaController');
router.get('/social-media', patientOnly, getActiveSocialPostsForPatient);

// ==========================================
// Article Routes (dietician's nutrition/wellness articles)
// ==========================================
const { getActiveArticlesForPatient } = require('../controllers/dietician/articleController');
router.get('/articles', patientOnly, getActiveArticlesForPatient);

// ==========================================
// Review Routes (patient reviews of their assigned dietician)
// ==========================================
const { getReviewsForPatient, addReview } = require('../controllers/dietician/reviewController');
router.get('/reviews', patientOnly, getReviewsForPatient);
router.post('/reviews', patientOnly, addReview);

// ==========================================
// Coupon Routes
// ==========================================

const { couponController } = require('../controllers/patient');

/**
 * @route   POST /api/patient/coupons/validate
 * @desc    Validate a coupon code and get discount info
 */
router.post('/coupons/validate', patientOnly, couponController.validateCoupon);

// ==========================================
// Assigned Doctor Profile Routes
// ==========================================
const { getAssignedDoctorProfile } = require('../controllers/dietician/profileController');

/**
 * @route   GET /api/patient/assigned-doctor/profile
 * @desc    Get assigned doctor's profile (public info)
 */
router.get('/assigned-doctor/profile', patientOnly, getAssignedDoctorProfile);

// ==========================================
// Notification Routes
// ==========================================
const notificationController = require('../controllers/notificationController');

router.get('/notifications', patientOnly, notificationController.getNotifications);
router.get('/notifications/unread-count', patientOnly, notificationController.getUnreadCount);
router.put('/notifications/read-all', patientOnly, notificationController.markAllAsRead);
router.put('/notifications/:id/read', patientOnly, notificationController.markAsRead);

// ==========================================
// Video Consultation Routes
// ==========================================
const consultationController = require('../controllers/patient/consultationController');

router.get('/consultations/current', patientOnly, consultationController.getCurrentConsultation);
router.get('/consultations/ai-consent-text', patientOnly, consultationController.getAiConsentText);
router.post('/consultations/:id/join', patientOnly, messageLimiter, consultationController.joinConsultation);
router.post(
  '/consultations/:id/consent/withdraw',
  patientOnly,
  messageLimiter,
  consultationController.withdrawAiConsent
);

// ==========================================
// Appointment Routes
// ==========================================
const appointmentController = require('../controllers/patient/appointmentController');

router.get('/appointments', patientOnly, appointmentController.listAppointments);
router.get('/appointments/slots', patientOnly, appointmentController.getSlots);
router.post('/appointments', patientOnly, messageLimiter, appointmentController.requestAppointment);
router.post('/appointments/:id/cancel', patientOnly, messageLimiter, appointmentController.cancelAppointment);

module.exports = router;
