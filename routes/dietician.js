const express = require('express');
const router = express.Router();

const authenticate = require('../middlewares/auth');
const { dieticianOnly } = require('../middlewares/roleCheck');
const uploadLabReport = require('../middlewares/uploadLabReport');
const upload = require('../middlewares/upload');
const {
  manualPaymentController,
  patientController,
  firstConsultationController,
  dietPlanController,
  dietController,
  uploadRecipieController,
  trackingController,
  dashboardController,
  videoController,
  quoteController,
  clientJourneyController,
  profileController,
  couponController,
  consultationFormController,
  timelineController,
  socialMediaController,
  articleController,
  reviewController,
  uploadExerciseController,
  exercisePlanController,
  planItemController,
  subscriptionPauseController,
} = require('../controllers/dietician');
const chatController = require('../controllers/chatController');
const notificationController = require('../controllers/notificationController');
const { authController } = require('../controllers/patient');

const validateObjectIdParam = require('../middlewares/validateObjectIdParam');
const { authLimiter, aiGenerationLimiter, messageLimiter, uploadLimiter } = require('../middlewares/rateLimiters');
const { loginRole, deviceRiskGate } = require('../middlewares/deviceRisk');

const dieticianOnlyMiddleware = [authenticate, dieticianOnly];

// Reject a malformed id param (e.g. the literal string "undefined") with a
// clean 400 before it ever reaches a Mongoose query - see
// validateObjectIdParam's doc comment for the production CastError this was
// closing (was crashing PUT /patients/:patientId/first-consultation).
router.param('id', validateObjectIdParam);
router.param('patientId', validateObjectIdParam);
router.param('dietPlanId', validateObjectIdParam);
router.param('proofId', validateObjectIdParam);
router.param('requestId', validateObjectIdParam);
router.param('couponId', validateObjectIdParam);
router.param('quoteId', validateObjectIdParam);
router.param('journeyId', validateObjectIdParam);
router.param('videoId', validateObjectIdParam);
router.param('imageId', validateObjectIdParam);
router.param('imageId', validateObjectIdParam);

/**
 * @route   POST /api/dietician/auth/login
 * @desc    Log in with email/password - reuses the same role-agnostic
 *          controller the patient app uses (P9-B1/P9-D1, AI_EXECUTION_PLAN.md
 *          Phase 9). DocDesk now proxies login through here instead of
 *          calling Supabase directly from the Flutter app, so the stricter
 *          dietician lockout threshold (P9-B2: 3 attempts/10min) and
 *          device-risk block (P9-B5: jailbroken/rooted devices are refused
 *          outright, not just soft-flagged) actually apply to it.
 */
router.post('/auth/login', authLimiter, loginRole('dietician'), deviceRiskGate('dietician'), authController.login);

/**
 * @route   POST /api/dietician/auth/refresh
 * @desc    Exchanges a refresh token for a new session - see
 *          routes/patient.js's identical mount for the shared controller.
 */
router.post('/auth/refresh', authLimiter, loginRole('dietician'), authController.refresh);

/**
 * @route   GET /api/dietician/auth/me
 * @desc    Get current logged in dietician. Reuses the same generic getMe
 *          handler patient auth uses - the User model is shared across
 *          roles, and this endpoint doesn't filter by role itself (the
 *          dieticianOnlyMiddleware wrapper does that).
 */
router.get('/auth/me', dieticianOnlyMiddleware, authController.getMe);

// Forgot/reset password - reuses the same role-agnostic Supabase-OTP flow
// as the patient app (see controllers/patient/authController.js's
// forgotPassword/resetPassword - neither looks at role, just email), rather
// than duplicating the logic here.
router.post('/auth/forgot-password', authLimiter, authController.forgotPassword);
router.post('/auth/reset-password', authLimiter, authController.resetPassword);

// ==========================================
// Doctor Profile Routes
// ==========================================

/**
 * @route   GET /api/dietician/profile
 * @desc    Get dietician's own profile
 */
router.get('/profile', dieticianOnlyMiddleware, profileController.getDoctorProfile);

/**
 * @route   PUT /api/dietician/profile
 * @desc    Update dietician's own profile
 */
router.put('/profile', dieticianOnlyMiddleware, profileController.updateDoctorProfile);

/**
 * @route   POST /api/dietician/profile/image
 * @desc    Upload dietician profile image
 */
router.post(
  '/profile/image',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('profileImage'),
  profileController.uploadDoctorProfileImage
);

/**
 * @route   POST /api/dietician/profile/gallery
 * @desc    Add a photo to the About Doctor gallery carousel
 */
router.post(
  '/profile/gallery',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('image'),
  profileController.addGalleryImage
);

/**
 * @route   DELETE /api/dietician/profile/gallery/:imageId
 * @desc    Remove a photo from the About Doctor gallery carousel
 */
router.delete(
  '/profile/gallery/:imageId',
  dieticianOnlyMiddleware,
  profileController.deleteGalleryImage
);

/**
 * @route   GET /api/dietician/dashboard-stats
 * @desc    Get action tile stats for dietician home dashboard
 */
router.get('/dashboard-stats', dieticianOnlyMiddleware, dashboardController.getDashboardStats);

/**
 * @route   POST /api/dietician/need-attention/:patientId/acknowledge
 * @desc    Mark a need-attention patient as read/acknowledged
 */
router.post('/need-attention/:patientId/acknowledge', dieticianOnlyMiddleware, dashboardController.acknowledgeNeedAttention);

/**
 * @route   GET /api/dietician/performance-trends
 * @desc    Weekly patient & revenue trends for performance charts
 */
router.get('/performance-trends', dieticianOnlyMiddleware, dashboardController.getPerformanceTrends);

router.get('/patients', dieticianOnlyMiddleware, dietPlanController.listPatientsForDietician);
router.put(
  '/patients/:requestId/complete',
  dieticianOnlyMiddleware,
  dietPlanController.markPatientCompleted
);

router.get('/chat-patients', dieticianOnlyMiddleware, chatController.listChatPatientsForDietician);

router.get(
  '/diet-plan-requests',
  dieticianOnlyMiddleware,
  dietPlanController.listDietPlanRequestsForDietician
);

router.post(
  '/patients/:patientId/diet-plan-requests/:requestId/payment-request',
  dieticianOnlyMiddleware,
  dietPlanController.sendPaymentRequest
);

// Manual payment proofs listing
router.get(
  '/patients/:patientId/payments/manual-proofs',
  dieticianOnlyMiddleware,
  manualPaymentController.getManualPaymentProofs
);

// Reject manual payment proof
router.put(
  '/patients/:patientId/payments/manual-proofs/:proofId/reject',
  dieticianOnlyMiddleware,
  manualPaymentController.rejectPaymentProof
);

// Confirm a renewal payment (patient already has an active plan) without
// requiring a new diet plan to be built/finalized/activated
router.put(
  '/patients/:patientId/payments/manual-proofs/:proofId/confirm',
  dieticianOnlyMiddleware,
  manualPaymentController.confirmRenewalPayment
);

// Patient profile summary for Flutter "Patient profile" screen
router.get(
  '/patients/:patientId/profile',
  dieticianOnlyMiddleware,
  patientController.getPatientProfile
);

// Toggle patient active status (deactivate/activate)
router.put(
  '/patients/:patientId/deactivate',
  dieticianOnlyMiddleware,
  patientController.togglePatientActive
);

// Delete selected categories of a patient's data (or, with
// { deleteAccount: true } in the body, the whole account + Supabase
// identity - see utils/patientDataDeletion.js). Irreversible.
router.delete(
  '/patients/:patientId/data',
  dieticianOnlyMiddleware,
  patientController.deletePatientData
);

// Subscription pause: schedule / edit / cancel a pause window on the
// patient's active plan (see utils/subscriptionPause.js).
router.post(
  '/patients/:patientId/subscription/pause',
  dieticianOnlyMiddleware,
  subscriptionPauseController.pauseSubscription
);
router.patch(
  '/patients/:patientId/subscription/pause',
  dieticianOnlyMiddleware,
  subscriptionPauseController.updatePause
);
router.delete(
  '/patients/:patientId/subscription/pause',
  dieticianOnlyMiddleware,
  subscriptionPauseController.cancelPause
);

// First consultation form APIs
router.get(
  '/patients/:patientId/first-consultation',
  dieticianOnlyMiddleware,
  firstConsultationController.getFirstConsultation
);

router.put(
  '/patients/:patientId/first-consultation',
  dieticianOnlyMiddleware,
  uploadLimiter,
  uploadLabReport.single('file'),
  firstConsultationController.upsertFirstConsultation
);

router.post(
  '/patients/:patientId/diet-plans/generate',
  dieticianOnlyMiddleware,
  aiGenerationLimiter,
  dietPlanController.createAndGenerateDietPlan
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/generate-week',
  dieticianOnlyMiddleware,
  aiGenerationLimiter,
  dietPlanController.generateWeekForExistingPlan
);

router.patch(
  '/patients/:patientId/diet-plans/:dietPlanId/weeks/:week/schedule',
  dieticianOnlyMiddleware,
  dietPlanController.updateWeekScheduleDate
);

router.patch(
  '/patients/:patientId/diet-start-date',
  dieticianOnlyMiddleware,
  dietPlanController.updateDietStartDate
);

router.get(
  '/patients/:patientId/diet-plans/:dietPlanId/details',
  dieticianOnlyMiddleware,
  dietPlanController.getDietPlanDetails
);

router.get(
  '/patients/:patientId/diet-plans/:dietPlanId/weeks/:weekNumber',
  dieticianOnlyMiddleware,
  dietPlanController.getFinalizedWeekDetails
);

// Same shape as the route above but works on a not-yet-finalized (Draft)
// plan's AI-generated week, so the dietician can review the full recipe
// options pool before finalizing - see getFinalizedWeekDetails' doc comment
// for why these are two separate endpoints (different status gating and
// different underlying plan field: generatedPlan vs finalizedPlan).
router.get(
  '/patients/:patientId/diet-plans/:dietPlanId/weeks/:weekNumber/draft-options',
  dieticianOnlyMiddleware,
  dietPlanController.getDraftWeekOptions
);

router.put(
  '/patients/:patientId/diet-plans/:dietPlanId/finalize-week',
  dieticianOnlyMiddleware,
  dietPlanController.finalizeWeekPlan
);

// AI_EXECUTION_PLAN.md Phase 7, P7-05 (save-draft) - persists in-progress,
// not-yet-finalized selections so closing the builder mid-edit doesn't
// discard them back to generatedPlan's original AI output. No validation
// gate (unlike finalize-week above) - see saveDraftWeek's doc comment.
// `week` travels in the body, not the URL - same convention as
// finalize-week just above (buildFinalizeWeekPayload on the Flutter side
// builds one payload shape shared by both).
router.put(
  '/patients/:patientId/diet-plans/:dietPlanId/save-draft',
  dieticianOnlyMiddleware,
  dietPlanController.saveDraftWeek
);

router.get(
  '/patients/:patientId/diet-plans/:dietPlanId/start-date-options',
  dieticianOnlyMiddleware,
  dietPlanController.getStartDateOptions
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/activate',
  dieticianOnlyMiddleware,
  dietPlanController.activateDietPlan
);

// ==========================================
// Clever UX (Phase 3): Exception Review (read-only), Supplement Injection -
// operate on the typed days[] schema. Week Tweak and Swap vs Scale were
// removed as part of v4.0's hard cutover (see planItemController.js's
// header comment) - a days-array plan's Step 5 is read-only now.
// ==========================================

router.get(
  '/patients/:patientId/diet-plans/:dietPlanId/weeks/:week/days',
  dieticianOnlyMiddleware,
  dietPlanController.getWeekDays
);

router.get(
  '/patients/:patientId/diet-plans/:dietPlanId/weeks/:week/exceptions',
  dieticianOnlyMiddleware,
  dietPlanController.getPlanExceptions
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/supplements',
  dieticianOnlyMiddleware,
  dietPlanController.upsertSupplementForSlot
);

// ==========================================
// v4.0: Ingredient-Level Portioning + Recipe Versioning - operate on
// PlanItem/RecipeVersion/DayPlan/MealSlotPlan/SupplementItem, only for a
// DietPlan whose dataModel === 'plan-item' (see planItemController.js's
// loadPlanItemDietPlan). New URLs, not overloading /swap or /supplements
// above - the payload shapes are fundamentally incompatible with the
// days-array Clever UX endpoints, and reusing those URLs for a new shape
// would silently break any in-flight days-array client.
// ==========================================

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/generate-menu',
  dieticianOnlyMiddleware,
  aiGenerationLimiter,
  planItemController.generateMenu
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/create-custom-version',
  dieticianOnlyMiddleware,
  planItemController.createCustomRecipeVersion
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/update-item-recipe-version',
  dieticianOnlyMiddleware,
  planItemController.updateItemRecipeVersion
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/auto-balance',
  dieticianOnlyMiddleware,
  planItemController.autoBalance
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/plan-items',
  dieticianOnlyMiddleware,
  planItemController.addPlanItem
);

router.delete(
  '/patients/:patientId/diet-plans/:dietPlanId/plan-items/:planItemId',
  dieticianOnlyMiddleware,
  planItemController.removePlanItem
);

router.patch(
  '/patients/:patientId/diet-plans/:dietPlanId/plan-items/:planItemId',
  dieticianOnlyMiddleware,
  planItemController.setPinned
);

router.get(
  '/patients/:patientId/diet-plans/:dietPlanId/weeks/:week/plan-items',
  dieticianOnlyMiddleware,
  planItemController.getWeekPlanItems
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/swap-recipe-version',
  dieticianOnlyMiddleware,
  planItemController.swapRecipeVersion
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/timeline-supplements',
  dieticianOnlyMiddleware,
  planItemController.upsertSupplementItem
);

router.post(
  '/patients/:patientId/diet-plans/:dietPlanId/finalize-plan-item-week',
  dieticianOnlyMiddleware,
  planItemController.finalizePlanItemWeek
);

// ==========================================
// Exercise Plan (catalog + assignment)
// ==========================================

// List/create exercises in the dietician's own catalog
router.get('/exercises', dieticianOnlyMiddleware, uploadExerciseController.listExercises);
router.post('/exercises', dieticianOnlyMiddleware, uploadExerciseController.createExercise);

// AI-draft an exercise's catalog fields from just a name - dietician reviews/
// edits before saving via the create route above.
router.post('/exercises/ai-generate-preview', dieticianOnlyMiddleware, uploadExerciseController.generateExercisePreview);

// Get/update a single exercise
router.get('/exercises/:id', dieticianOnlyMiddleware, uploadExerciseController.getExerciseById);
router.put('/exercises/:id', dieticianOnlyMiddleware, uploadExerciseController.updateExercise);

// Upload an exercise's image
router.post(
  '/uploads/exercise-image',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('file'),
  uploadExerciseController.uploadExerciseImage
);

// Create/update (upsert) a patient's evergreen exercise plan
router.post(
  '/patients/:patientId/exercise-plans',
  dieticianOnlyMiddleware,
  exercisePlanController.upsertExercisePlan
);

router.get(
  '/patients/:patientId/exercise-plans/current',
  dieticianOnlyMiddleware,
  exercisePlanController.getCurrentExercisePlan
);

router.get(
  '/patients/:patientId/exercise-plans/:exercisePlanId/details',
  dieticianOnlyMiddleware,
  exercisePlanController.getExercisePlanDetails
);

router.post(
  '/patients/:patientId/exercise-plans/:exercisePlanId/activate',
  dieticianOnlyMiddleware,
  exercisePlanController.activateExercisePlan
);

// Patient tracking data (calorie intake, weight trend, BMI) for charts
router.get(
  '/patients/:patientId/tracking-data',
  dieticianOnlyMiddleware,
  trackingController.getPatientTrackingData
);

// Patient meal-log stats for Client Logged Data screen
router.get(
  '/patients/:patientId/meal-log/today-stats',
  dieticianOnlyMiddleware,
  trackingController.getPatientMealLogStats
);

// Patient water intake for Client Logged Data screen
router.get(
  '/patients/:patientId/water/today',
  dieticianOnlyMiddleware,
  trackingController.getPatientWaterIntake
);

// Patient exercise stats for Client Logged Data screen
router.get(
  '/patients/:patientId/exercise-log/today-stats',
  dieticianOnlyMiddleware,
  trackingController.getPatientExerciseStats
);

// Get custom food requests for dietician
router.get(
  '/custom-food/requests',
  dieticianOnlyMiddleware,
  dietController.getCustomFoodRequestsForDietician
);

// Update custom food request status
router.patch(
  '/custom-food/requests/:id',
  dieticianOnlyMiddleware,
  dietController.updateCustomFoodRequestStatus
);

// Generate recipe preview with AI
router.post(
  '/recipes/ai-generate-preview',
  dieticianOnlyMiddleware,
  aiGenerationLimiter,
  uploadRecipieController.generateRecipeWithAI
);

// Update recipe preview based on dietician edits
router.post(
  '/recipes/ai-update-from-edits',
  dieticianOnlyMiddleware,
  aiGenerationLimiter,
  uploadRecipieController.updateRecipeFromEdits
);

// Get recipe categories with counts
router.get(
  '/recipes/categories',
  dieticianOnlyMiddleware,
  uploadRecipieController.getRecipeCategories
);

// Real per-serving-time recipe counts, optionally scoped to a top-level
// category group - powers the "Recipes & Supplements" landing grid.
// Must be registered before the '/recipes/:id' route below, or Express
// would match this path as :id='serving-time-summary' instead.
router.get(
  '/recipes/serving-time-summary',
  dieticianOnlyMiddleware,
  uploadRecipieController.getServingTimeSummary
);

// List recipes by serving time (with optional cuisine filter). Also must be
// registered before '/recipes/:id' for the same reason - previously placed
// after it, which silently shadowed this route (matches the "zero callers"
// dead-code state this endpoint was found in).
router.get(
  '/recipes/by-serving-time',
  dieticianOnlyMiddleware,
  uploadRecipieController.listRecipesByServingTime
);

// List all recipes with optional category filter
router.get('/recipes', dieticianOnlyMiddleware, uploadRecipieController.listRecipes);

// Get single recipe by ID
router.get('/recipes/:id', dieticianOnlyMiddleware, uploadRecipieController.getRecipeById);

// Update selected fields on an existing recipe (e.g., image)
router.patch(
  '/recipes/:id',
  dieticianOnlyMiddleware,
  uploadRecipieController.updateRecipe
);

// Persist a single ingredient's refreshed image on an already-saved recipe
router.patch(
  '/recipes/:id/ingredient-image',
  dieticianOnlyMiddleware,
  uploadRecipieController.updateIngredientImage
);

// Create final recipe (with images URLs already set in JSON)
router.post('/recipes', dieticianOnlyMiddleware, uploadRecipieController.createRecipe);

// Upload main recipe image
router.post(
  '/uploads/recipe-image',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('file'),
  uploadRecipieController.uploadRecipeImage
);

// Upload ingredient image
router.post(
  '/uploads/ingredient-image',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('file'),
  uploadRecipieController.uploadIngredientImage
);

// Fetch an ingredient image from the internet (Pexels) - JSON body, not a
// file upload, so no multer middleware needed.
router.post(
  '/uploads/ingredient-image/fetch',
  dieticianOnlyMiddleware,
  uploadRecipieController.fetchIngredientImageFromWeb
);

// Generate (or regenerate) this recipe's main dish photo with AI + Jev art
// direction - JSON body-less (recipe id in the URL), no multer needed.
router.post(
  '/recipes/:id/generate-image',
  dieticianOnlyMiddleware,
  uploadRecipieController.generateRecipeImage
);

// ==========================================
// Chat Routes (Dietician App Only)
// ==========================================

/**
 * @route   GET /api/dietician/chat/conversations
 * @desc    Get all conversations for dietician
 */
router.get('/chat/conversations', dieticianOnlyMiddleware, chatController.getConversations);

/**
 * @route   POST /api/dietician/chat/conversations/get-or-create
 * @desc    Get or create a conversation with a patient
 */
router.post('/chat/conversations/get-or-create', dieticianOnlyMiddleware, chatController.getOrCreateConversation);

/**
 * @route   GET /api/dietician/chat/conversations/:conversationId/messages
 * @desc    Get messages for a specific conversation
 */
router.get(
  '/chat/conversations/:conversationId/messages',
  dieticianOnlyMiddleware,
  chatController.getMessages
);

/**
 * @route   POST /api/dietician/chat/message
 * @desc    Send a message (dietician must specify receiverId)
 */

// sendMessage reads receiverId from req.params first, falling back to
// req.body - this bare route covers text-message sends, which post
// receiverId in the JSON body instead of the URL (the /:receiverId route
// below is for the multipart image-upload send, which needs it in the URL
// since the body is form-data). Without this, every dietician text send
// 404'd - the frontend only ever posts to '/chat/message'.
router.post(
  '/chat/message',
  dieticianOnlyMiddleware,
  messageLimiter,
  upload.single('image'),
  chatController.sendMessage
);

router.post(
  '/chat/message/:receiverId',
  dieticianOnlyMiddleware,
  messageLimiter,
  upload.single('image'),
  chatController.sendMessage
);

//route to upload image in chats
// router.post('/chat/upload-image', dieticianOnlyMiddleware, upload.single('image'), chatController.uploadChatImage);

/**
 * @route   POST /api/dietician/chat/conversations/:conversationId/read
 * @desc    Mark conversation messages as read
 */
router.post(
  '/chat/conversations/:conversationId/read',
  dieticianOnlyMiddleware,
  chatController.markAsRead
);

/**
 * @route   PATCH /api/dietician/chat/conversations/:conversationId/archive
 * @desc    Archive a conversation from this dietician's own chat list
 */
router.patch(
  '/chat/conversations/:conversationId/archive',
  dieticianOnlyMiddleware,
  chatController.archiveConversation
);

/**
 * @route   PATCH /api/dietician/chat/conversations/:conversationId/unarchive
 * @desc    Unarchive a conversation back into this dietician's chat list
 */
router.patch(
  '/chat/conversations/:conversationId/unarchive',
  dieticianOnlyMiddleware,
  chatController.unarchiveConversation
);

// ==========================================
// Doctor Notes Routes
// ==========================================

/**
 * @route   POST /api/dietician/patients/:patientId/notes
 * @desc    Send a doctor note to a patient (creates a chat message)
 */
router.post('/patients/:patientId/notes', dieticianOnlyMiddleware, chatController.sendDoctorNote);

/**
 * @route   GET /api/dietician/patients/:patientId/notes
 * @desc    Get all doctor notes sent to a patient
 */
router.get('/patients/:patientId/notes', dieticianOnlyMiddleware, chatController.getDoctorNotes);

// ==========================================
// Video Routes
// ==========================================

/**
 * @route   GET /api/dietician/videos
 * @desc    Get all dietician's videos
 */
router.get('/videos', dieticianOnlyMiddleware, videoController.getVideos);

/**
 * @route   POST /api/dietician/videos
 * @desc    Add a new video (banner + video file via multipart)
 */
router.post(
  '/videos',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.fields([
    { name: 'bannerImage', maxCount: 1 },
    { name: 'videoFile', maxCount: 1 },
  ]),
  videoController.addVideo
);

/**
 * @route   PUT /api/dietician/videos/:videoId
 * @desc    Update an existing video
 */
router.put(
  '/videos/:videoId',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.fields([
    { name: 'bannerImage', maxCount: 1 },
    { name: 'videoFile', maxCount: 1 },
  ]),
  videoController.updateVideo
);

/**
 * @route   DELETE /api/dietician/videos/:videoId
 * @desc    Delete a specific video
 */
router.delete('/videos/:videoId', dieticianOnlyMiddleware, videoController.deleteVideo);

// ==========================================
// Client Journey Routes (before/after + review, shown to the dietician's patients)
// ==========================================

const clientJourneyImages = upload.fields([
  { name: 'beforeImage', maxCount: 1 },
  { name: 'afterImage', maxCount: 1 },
  { name: 'reviewImage', maxCount: 1 },
]);

router.get('/client-journeys', dieticianOnlyMiddleware, clientJourneyController.getClientJourneys);
router.post(
  '/client-journeys',
  dieticianOnlyMiddleware,
  uploadLimiter,
  clientJourneyImages,
  clientJourneyController.addClientJourney
);
router.put(
  '/client-journeys/:journeyId',
  dieticianOnlyMiddleware,
  uploadLimiter,
  clientJourneyImages,
  clientJourneyController.updateClientJourney
);
router.delete(
  '/client-journeys/:journeyId',
  dieticianOnlyMiddleware,
  clientJourneyController.deleteClientJourney
);

// ==========================================
// Quote Routes
// ==========================================

/**
 * @route   GET /api/dietician/quotes
 * @desc    Get all dietician's quotes
 */
router.get('/quotes', dieticianOnlyMiddleware, quoteController.getQuotes);

/**
 * @route   POST /api/dietician/quotes
 * @desc    Add a new quote (image uploaded to Cloudinary)
 */
router.post('/quotes', dieticianOnlyMiddleware, uploadLimiter, upload.single('image'), quoteController.addQuote);

/**
 * @route   PUT /api/dietician/quotes/:quoteId
 * @desc    Update an existing quote
 */
router.put(
  '/quotes/:quoteId',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('image'),
  quoteController.updateQuote
);

/**
 * @route   DELETE /api/dietician/quotes/:quoteId
 * @desc    Delete a specific quote
 */
router.delete('/quotes/:quoteId', dieticianOnlyMiddleware, quoteController.deleteQuote);

// ==========================================
// Social Media Routes (About Doctor - YouTube/Instagram)
// ==========================================

router.get('/social-media', dieticianOnlyMiddleware, socialMediaController.getSocialPosts);

router.post(
  '/social-media',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('image'),
  socialMediaController.addSocialPost
);

router.put('/social-media/reorder', dieticianOnlyMiddleware, socialMediaController.reorderSocialPosts);

router.put(
  '/social-media/:id',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('image'),
  socialMediaController.updateSocialPost
);

router.delete('/social-media/:id', dieticianOnlyMiddleware, socialMediaController.deleteSocialPost);

// ==========================================
// Article Routes (About Doctor - nutrition/wellness articles)
// ==========================================

router.get('/articles', dieticianOnlyMiddleware, articleController.getArticles);

router.post(
  '/articles',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('image'),
  articleController.addArticle
);

router.put('/articles/reorder', dieticianOnlyMiddleware, articleController.reorderArticles);

router.put(
  '/articles/:id',
  dieticianOnlyMiddleware,
  uploadLimiter,
  upload.single('image'),
  articleController.updateArticle
);

router.delete('/articles/:id', dieticianOnlyMiddleware, articleController.deleteArticle);

// ==========================================
// Review Routes (About Doctor - patient reviews, dietician-sorted)
// ==========================================

router.get('/reviews', dieticianOnlyMiddleware, reviewController.getReviews);

router.put('/reviews/reorder', dieticianOnlyMiddleware, reviewController.reorderReviews);

router.delete('/reviews/:id', dieticianOnlyMiddleware, reviewController.deleteReview);

// ==========================================
// Coupon Routes
// ==========================================

/**
 * @route   GET /api/dietician/coupons
 * @desc    Get all dietician's coupons
 */
router.get('/coupons', dieticianOnlyMiddleware, couponController.getCoupons);

/**
 * @route   POST /api/dietician/coupons
 * @desc    Add a new coupon
 */
router.post('/coupons', dieticianOnlyMiddleware, couponController.addCoupon);

/**
 * @route   PUT /api/dietician/coupons/:couponId
 * @desc    Update an existing coupon
 */
router.put('/coupons/:couponId', dieticianOnlyMiddleware, couponController.updateCoupon);

/**
 * @route   DELETE /api/dietician/coupons/:couponId
 * @desc    Delete a specific coupon
 */
router.delete('/coupons/:couponId', dieticianOnlyMiddleware, couponController.deleteCoupon);

// ==========================================
// Consultation Form Template Routes
// ==========================================

/**
 * @route   GET /api/dietician/consultation-form
 * @desc    Get the dietician's custom consultation form template
 */
router.get(
  '/consultation-form',
  dieticianOnlyMiddleware,
  consultationFormController.getMyTemplate
);

/**
 * @route   PUT /api/dietician/consultation-form
 * @desc    Create or replace the dietician's consultation form template
 */
router.put(
  '/consultation-form',
  dieticianOnlyMiddleware,
  consultationFormController.upsertMyTemplate
);

// ==========================================
// Notification Routes
// ==========================================

/**
 * @route   GET /api/dietician/notifications
 * @desc    Get all notifications for the dietician
 */
router.get('/notifications', dieticianOnlyMiddleware, notificationController.getNotifications);

/**
 * @route   GET /api/dietician/notifications/unread-count
 * @desc    Get unread notification count (for badge)
 */
router.get(
  '/notifications/unread-count',
  dieticianOnlyMiddleware,
  notificationController.getUnreadCount
);

/**
 * @route   PUT /api/dietician/notifications/read-all
 * @desc    Mark all notifications as read
 */
router.put(
  '/notifications/read-all',
  dieticianOnlyMiddleware,
  notificationController.markAllAsRead
);

/**
 * @route   DELETE /api/dietician/notifications/clear-all
 * @desc    Permanently delete every notification for the current user
 */
router.delete(
  '/notifications/clear-all',
  dieticianOnlyMiddleware,
  notificationController.clearAll
);

/**
 * @route   PUT /api/dietician/notifications/:id/read
 * @desc    Mark a single notification as read
 */
router.put('/notifications/:id/read', dieticianOnlyMiddleware, notificationController.markAsRead);

// ==========================================
// Device Token (push notifications)
// ==========================================
const deviceTokenController = require('../controllers/deviceTokenController');

/**
 * @route   POST /api/dietician/device-token
 * @desc    Register/refresh this device's FCM token for push notifications
 */
router.post('/device-token', dieticianOnlyMiddleware, deviceTokenController.registerDeviceToken);

// ==========================================
// Goal Journey Timeline Routes
// ==========================================
// Distinct from the photo-based Journey routes elsewhere - this is a
// task/adherence timeline toward a patient's weight goal.

/**
 * @route   GET /api/dietician/patients/:patientId/timeline?from=-30&to=30
 * @desc    Adherence-heat line for a specific patient (verifies assignment)
 */
router.get(
  '/patients/:patientId/timeline',
  dieticianOnlyMiddleware,
  timelineController.getPatientTimeline
);

/**
 * @route   GET /api/dietician/patients/:patientId/days/:date/logs
 * @desc    What the patient actually logged that day (meals + weight)
 */
router.get(
  '/patients/:patientId/days/:date/logs',
  dieticianOnlyMiddleware,
  timelineController.getDayLogs
);

/**
 * @route   POST /api/dietician/nudges
 * @desc    Send an encouragement message to a patient
 */
router.post('/nudges', dieticianOnlyMiddleware, timelineController.createNudge);

/**
 * @route   POST /api/dietician/milestones
 * @desc    Add a custom milestone (with optional tasks) to a patient's goal
 */
router.post('/milestones', dieticianOnlyMiddleware, timelineController.createMilestone);

/**
 * @route   PUT /api/dietician/milestones/:id
 * @desc    Edit an existing milestone's targets/tasks
 */
router.put('/milestones/:id', dieticianOnlyMiddleware, timelineController.updateMilestone);

// ==========================================
// Video Consultation Routes
// ==========================================
const consultationController = require('../controllers/dietician/consultationController');

/**
 * @route   POST /api/dietician/patients/:patientId/consultations
 * @desc    Start (or reuse) a video consultation session for an assigned patient
 */
router.post(
  '/patients/:patientId/consultations',
  dieticianOnlyMiddleware,
  consultationController.startConsultation
);

/**
 * @route   POST /api/dietician/consultations/:id/join
 * @desc    Connection details for the dietician's own session
 */
router.post(
  '/consultations/:id/join',
  dieticianOnlyMiddleware,
  messageLimiter,
  consultationController.joinConsultation
);

/**
 * @route   POST /api/dietician/consultations/:id/end
 */
router.post('/consultations/:id/end', dieticianOnlyMiddleware, consultationController.endConsultation);

const consultationRecordController = require('../controllers/dietician/consultationRecordController');

/**
 * @route   GET /api/dietician/patients/:patientId/consultation-records
 * @desc    AI-drafted consultation notes for an assigned patient (no field values)
 */
router.get(
  '/patients/:patientId/consultation-records',
  dieticianOnlyMiddleware,
  consultationRecordController.listRecords
);

/**
 * @route   GET /api/dietician/consultation-records/:id
 * @desc    One drafted record with fields, statuses, source and confidence
 */
router.get('/consultation-records/:id', dieticianOnlyMiddleware, consultationRecordController.getRecord);

/**
 * @route   POST /api/dietician/consultation-records/:id/review
 * @desc    Mark the record reviewed
 */
router.post(
  '/consultation-records/:id/review',
  dieticianOnlyMiddleware,
  consultationRecordController.reviewRecord
);

/**
 * @route   POST /api/dietician/consultation-records/:id/discard
 * @desc    Delete the record's field values, keeping a tombstone
 */
router.post(
  '/consultation-records/:id/discard',
  dieticianOnlyMiddleware,
  consultationRecordController.discardRecord
);

// ==========================================
// Appointment Routes
// ==========================================
const appointmentController = require('../controllers/dietician/appointmentController');

router.get('/appointments', dieticianOnlyMiddleware, appointmentController.listAppointments);
router.get('/appointments/clinic', dieticianOnlyMiddleware, appointmentController.getClinic);
router.get('/appointments/blocks', dieticianOnlyMiddleware, appointmentController.listBlocks);
router.post('/appointments/blocks', dieticianOnlyMiddleware, appointmentController.createBlock);
router.patch('/appointments/blocks/:id', dieticianOnlyMiddleware, appointmentController.updateBlock);
router.delete('/appointments/blocks/:id', dieticianOnlyMiddleware, appointmentController.deleteBlock);
router.post('/appointments/:id/confirm', dieticianOnlyMiddleware, appointmentController.confirmAppointment);
router.post('/appointments/:id/cancel', dieticianOnlyMiddleware, appointmentController.cancelAppointment);

module.exports = router;
