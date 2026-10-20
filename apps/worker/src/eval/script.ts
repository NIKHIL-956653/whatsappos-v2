/**
 * Reply-script labelling for the eval harness. The implementation lives in
 * agent/script-detect.ts (Phase 1) so the eval check and the production
 * language detector can never disagree about what counts as Arabic.
 */
export { detectReplyScript, type ReplyScript } from "../agent/script-detect";
