import type { ReplyScript } from "./types";

/**
 * Deterministic script label for a reply. This is a Phase 0 proxy for
 * "which language did the bot answer in": it counts letters by Unicode
 * block and never calls a model, so it is free, instant and replayable.
 *
 * Known limits (by design — the Phase 1 language work replaces the label
 * in the DB, this stays as the eval's cheap check): romanised Hindi or
 * Arabic reads as "en"; a reply that mixes scripts below the 80% dominance
 * threshold reads as "mixed".
 */
const LATIN = /[A-Za-zÀ-ɏ]/u;
const ARABIC = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/u;
const DEVANAGARI = /[ऀ-ॿ]/u;

const DOMINANCE = 0.8;

export function detectReplyScript(text: string | null | undefined): ReplyScript {
  if (!text) return "none";
  let latin = 0;
  let arabic = 0;
  let devanagari = 0;
  for (const ch of text) {
    if (LATIN.test(ch)) latin += 1;
    else if (ARABIC.test(ch)) arabic += 1;
    else if (DEVANAGARI.test(ch)) devanagari += 1;
  }
  const total = latin + arabic + devanagari;
  if (total === 0) return "none";
  if (latin / total >= DOMINANCE) return "en";
  if (arabic / total >= DOMINANCE) return "ar";
  if (devanagari / total >= DOMINANCE) return "hi";
  return "mixed";
}
