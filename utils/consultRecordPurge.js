const { ConsultationRecord } = require('../models');

const HOST_SOURCE = 'host';

/**
 * Removes AI-sourced content from a session's stored records, in every state
 * except discarded (a reviewed record still holds AI-sourced values). Only
 * `source: host` fields stay and the record row is kept. Idempotent.
 *
 * One server-side pipeline update: the filtering runs on the document as it is
 * when the write applies, so a draft replaced by the webhook at the same moment
 * is purged, never overwritten with a stale copy. Records that hold nothing to
 * purge are not matched, so a repeat changes nothing.
 */
async function purgeAiContent(sessionId) {
  await ConsultationRecord.updateMany(
    {
      sessionId,
      state: { $ne: 'discarded' },
      $or: [{ aiConsent: true }, { fields: { $elemMatch: { source: { $ne: HOST_SOURCE } } } }],
    },
    [
      {
        $set: {
          fields: {
            $filter: { input: { $ifNull: ['$fields', []] }, as: 'f', cond: { $eq: ['$$f.source', HOST_SOURCE] } },
          },
          aiConsent: false,
        },
      },
      {
        $set: {
          unconfirmedFields: {
            $filter: {
              input: { $ifNull: ['$unconfirmedFields', []] },
              as: 'k',
              cond: {
                $in: ['$$k', { $map: { input: { $ifNull: ['$fields', []] }, as: 'f', in: '$$f.key' } }],
              },
            },
          },
        },
      },
    ],
    { updatePipeline: true }
  );
}

module.exports = { purgeAiContent };
