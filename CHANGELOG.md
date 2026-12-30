# Changelog

## 0.4.0 (unreleased)

### Added
- Sign in with your Zebracat account as well as with an API key: `npx @zebracat/sdk login` (also `whoami` and
  `logout`), or `login()`, `whoami()` and `logout()` from code. The sign-in is shared with the Zebracat CLI.
- `new Zebracat({ auth: "account" })` uses the stored sign-in and refreshes it. Without it nothing changes: a stored
  sign-in is never picked up by itself.
- `accessToken` also takes a function, called before each request, for apps that keep their own OAuth tokens.

## 0.3.0 (2026-12-29)

### Added
- Regenerated from the live OpenAPI document (161 operations, was 157). New methods:
  - `priceVideo`: about what a video costs, before you plan one.
  - `updatePost`: change the caption and hashtags of a scheduled post.
  - `useOwnSong`: use your own song for a music video.
  - `resetApiKeys`: new values for every API key (dashboard login only).
- New fields: `song` on `generateMusic`, and the workflow settings `remake_sources`, `remake_sort`, `remake_rules`,
  `remake_tags`, `remake_channels`, `own_accounts` and `variations_per_winner`.

### Fixed
- The README links to the page where API keys are made.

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
