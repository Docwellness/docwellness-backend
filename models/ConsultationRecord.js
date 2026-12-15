const mongoose = require('mongoose');

// AI-drafted notes delivered by the consult service. Stored on their own and
// never copied into FirstConsultation, diet plans or goals. No audio, video,
// transcript or evidence text is kept.
const fieldSchema = new mongoose.Schema(
  {
    key: { type: String, required: true },
    status: {
      type: String,
      enum: ['confirmed', 'suggested', 'needs_review', 'conflict', 'empty'],
      required: true,
    },
    label: { type: String, default: null },
    value: { type: mongoose.Schema.Types.Mixed, default: null },
    unit: { type: String, default: null },
    // 'host' = typed by the dietician; anything else came from AI listening.
    source: { type: String, default: null },
    // The service's word for it: high, medium or low.
    confidence: { type: String, default: null },
  },
  { _id: false }
);

const consultationRecordSchema = new mongoose.Schema(
  {
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ConsultationSession',
      required: true,
    },
    // The consult service's own `session_id`, the idempotency key. One room can
    // produce several consult sessions, so `sessionId` is not unique.
    consultSessionId: { type: String, required: true, unique: true },
    patientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    dieticianId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    state: {
      type: String,
      enum: ['draft', 'saved', 'reviewed', 'discarded'],
      default: 'draft',
    },
    final: { type: Boolean, default: false },
    formVersion: { type: String, default: null },
    startedAt: { type: Date, default: null },
    savedAt: { type: Date, default: null },
    aiConsent: { type: Boolean, default: false },
    fields: { type: [fieldSchema], default: [] },
    unconfirmedFields: { type: [String], default: [] },
    receivedAt: { type: Date, default: Date.now },
    reviewedAt: { type: Date, default: null },
    discardedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

consultationRecordSchema.index({ sessionId: 1 });
consultationRecordSchema.index({ patientId: 1, createdAt: -1 });

/**
 * An earlier build declared `sessionId` unique; one room can hold several
 * consult sessions, so a leftover unique index would reject the second record.
 * Warns (never drops) so the developer removes it by hand; a failure of the
 * check is ignored so it can never stop startup.
 */
consultationRecordSchema.statics.warnIfStaleSessionIdIndex = async function warnIfStaleSessionIdIndex() {
  try {
    await this.init().catch(() => {});
    const indexes = await this.collection.indexes();
    const stale = indexes.find(
      (idx) => idx.unique && Object.keys(idx.key).length === 1 && idx.key.sessionId === 1
    );
    if (stale) {
      console.warn(
        `[consult] stale unique index "${stale.name}" on ${this.collection.collectionName}: ` +
          `drop it by hand with db.${this.collection.collectionName}.dropIndex("${stale.name}")`
      );
    }
  } catch {
    // Best effort only.
  }
};

module.exports = mongoose.model('ConsultationRecord', consultationRecordSchema);
