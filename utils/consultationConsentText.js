/**
 * Consent text for AI note-taking during a video consultation. Served by the
 * backend (not bundled in the apps) so it can change without an app release;
 * the version is stored with every consent row.
 *
 * Every [TODO-LEGAL] marker is a placeholder for wording or a retention value
 * that legal has not approved yet. AI note-taking stays off
 * (config.consult.aiEnabled) until that approval is recorded by turning the
 * switch on.
 */

const CONSENT_TEXT_VERSION = 'v1-draft';

const CONSENT_TEXT = [
  '[TODO-LEGAL: approved introduction - what AI note-taking is and who provides it]',
  '[TODO-LEGAL: what the AI listens to and which notes it drafts]',
  'No audio or video is recorded and no transcript is kept after the call.',
  'The drafted notes are shown to your dietician as a draft to review. [TODO-LEGAL: retention period of drafted notes and of this consent record]',
  'Your name is shared with the video service so that you can be identified in the call. [TODO-LEGAL: approved wording on sharing your display name with the video service provider]',
  'You can say no and still have your video consultation. You can stop AI notes at any time during the call.',
].join('\n\n');

function getConsentText() {
  return { version: CONSENT_TEXT_VERSION, text: CONSENT_TEXT };
}

module.exports = { CONSENT_TEXT_VERSION, getConsentText };
