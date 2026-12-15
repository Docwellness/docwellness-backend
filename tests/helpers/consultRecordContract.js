// The records-webhook example from the consult service contract
// (consult-stack docs/BACKEND_INTEGRATION.md, section 2), copied verbatim.
// Invented names and values only: no real patient data.
const CONTRACT_EXAMPLE = {
  event: 'consultation.record',
  final: true,
  consultation_id: 'c-8812',
  session_id: '20261020-221500-a1b2c3',
  form_version: '3f9a1c02de',
  started_at: '2026-10-20T22:15:00+02:00',
  saved_at: '2026-10-20T23:08:41+02:00',
  dietician: { identity: 'dietician-7', name: 'Dr. Rao' },
  client: { identity: 'user-123', name: 'Anna Schmidt' },
  ai_consent: true,
  fields: {
    current_weight_kg: {
      label: 'Current weight',
      value: 72.5,
      unit: 'kg',
      status: 'confirmed',
      source: 'asked',
      confidence: 'high',
      evidence: "right now I'm around seventy two and a half",
    },
    conditions: {
      label: 'Medical conditions',
      value: ['Thyroid'],
      unit: null,
      status: 'confirmed',
      source: 'volunteered',
      confidence: 'high',
      evidence: 'I have thyroid, I take medicine for it',
    },
    sleep_hours: {
      label: 'Sleep per night',
      value: null,
      unit: 'hours',
      status: 'empty',
      source: null,
      confidence: null,
      evidence: null,
    },
  },
  unconfirmed_fields: [],
};

const contractExample = () => JSON.parse(JSON.stringify(CONTRACT_EXAMPLE));

module.exports = { contractExample };
