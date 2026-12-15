/**
 * Dietician review of AI-drafted consultation records: list, read, mark
 * reviewed, discard. Records are read-only drafts in their own collection;
 * this controller deliberately imports no FirstConsultation, DietPlan or goal
 * model, so nothing here can copy a draft value into confirmed patient data.
 */

const { ConsultationRecord } = require('../../models');
const ApiError = require('../../utils/api-error');
const asyncHandler = require('../../utils/async-handler');
const { parsePagination, buildPaginationMeta } = require('../../utils/pagination');
const { dieticianIsAssigned } = require('../../utils/consultationSession');

/**
 * Loads a record and refuses unless it belongs to `req.user` (the session's
 * dietician) and the patient is still assigned to them.
 */
async function loadOwnRecord(req) {
  const record = await ConsultationRecord.findById(req.params.id);
  if (!record) throw ApiError.notFound('Consultation record not found');
  if (
    !record.dieticianId.equals(req.user._id) ||
    !(await dieticianIsAssigned(req.user._id, record.patientId))
  ) {
    throw ApiError.forbidden('You cannot access this consultation record');
  }
  return record;
}

/**
 * @desc    Records for one assigned patient, newest first, without field values.
 * @route   GET /api/dietician/patients/:patientId/consultation-records
 * @access  Private (Dietician)
 */
exports.listRecords = asyncHandler(async (req, res) => {
  const { patientId } = req.params;
  if (!(await dieticianIsAssigned(req.user._id, patientId))) {
    throw ApiError.forbidden('This patient is not assigned to you');
  }

  const { page, limit, skip } = parsePagination(req.query);
  const filter = { patientId, dieticianId: req.user._id };
  const [records, total] = await Promise.all([
    ConsultationRecord.find(filter)
      .select('-fields -unconfirmedFields')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    ConsultationRecord.countDocuments(filter),
  ]);

  res.status(200).json({
    success: true,
    data: records,
    pagination: buildPaginationMeta({ page, limit, total, resultCount: records.length }),
  });
});

/**
 * @route   GET /api/dietician/consultation-records/:id
 * @access  Private (Dietician)
 */
exports.getRecord = asyncHandler(async (req, res) => {
  const record = await loadOwnRecord(req);
  res.status(200).json({ success: true, data: record });
});

/**
 * @desc    Mark a draft or saved record reviewed. Idempotent; a discarded
 *          record cannot be reviewed.
 * @route   POST /api/dietician/consultation-records/:id/review
 * @access  Private (Dietician)
 */
exports.reviewRecord = asyncHandler(async (req, res) => {
  const record = await loadOwnRecord(req);
  if (record.state === 'discarded') {
    throw ApiError.conflict('This consultation record was discarded', 'RECORD_DISCARDED');
  }
  if (record.state !== 'reviewed') {
    record.state = 'reviewed';
    record.reviewedAt = new Date();
    await record.save();
  }
  res.status(200).json({ success: true, data: record });
});

/**
 * @desc    Discard a record: delete its field values and keep a tombstone so a
 *          later delivery of the same session is acknowledged without storing.
 *          Idempotent.
 * @route   POST /api/dietician/consultation-records/:id/discard
 * @access  Private (Dietician)
 */
exports.discardRecord = asyncHandler(async (req, res) => {
  const record = await loadOwnRecord(req);
  if (record.state !== 'discarded') {
    record.state = 'discarded';
    record.fields = [];
    record.unconfirmedFields = [];
    record.discardedAt = new Date();
    await record.save();
  }
  res.status(200).json({ success: true, data: record });
});
