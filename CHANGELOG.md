# Changelog

## 0.2.0 (2026-12-08)

### Added
- Regenerated from the live OpenAPI document (157 operations, was 104). 53 new methods, among them:
  - **Media tools:** `createImage`, `createClip`, `reframeVideo`, `upscaleMedia`, `removeBackground`,
    `addCaptions`, `transcribeMedia`, `removeFillerWords`, `lipsyncVideo`, `createAvatarVideo`,
    `listReactions`, `createReactionVideo`, `createClips`, `generateMusic`, `generateSoundEffect`,
    `scoreVirality`, `listMediaModels`, `getMedia`.
  - **Video:** `editVideo`, `getVideoEdits`, `getVideoVirality`, `planAdVariants`, `getAdVariants`.
  - **Library:** glossaries (`listGlossaries`, `createGlossary`, `getGlossary`, `updateGlossary`,
    `deleteGlossary`), `designVoice` and `saveDesignedVoice`, avatar looks (`listAvatarLooks`,
    `createAvatarLook`, `setAvatarLook`, `deleteAvatarLook`).
  - **Workflows:** `listWorkflows`, `createWorkflow`, `getWorkflow`, `updateWorkflow`, `deleteWorkflow`,
    `pauseWorkflow`, `resumeWorkflow`, `runWorkflow`, `listWorkflowRuns`, `addWorkflowInput`,
    `changeWorkflowNextVideo`, `planVideos`, `decideWorkflowPlan`, `listWorkflowDrafts`,
    `actOnWorkflowDraft`, `approveWorkflowDrafts`, `setWorkflowAutoApprove`, `listUpcomingVideos`.
- Every paid call (a `402` in its answers) sends an `Idempotency-Key`, as before.

## 0.1.1 (2026-11-21)

- First release published from GitHub (trusted publishing).

## 0.1.0 (2026-11-21)

- First release: generated from the public OpenAPI (104 operations).
