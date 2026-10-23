import { describe, expect, it } from "vitest";
import {
  PICKER_DATE_LOCALE,
  type PickerLanguage,
  SLOT_PICKER_COPY,
  STATIC_PICKER_COPY,
  TEMPLATED_PICKER_COPY,
  availableLabel,
  pickerLanguage,
  slotCountLabel,
  slotDurationLabel,
} from "../src/agent/picker-copy";
import { resolvePickerSid } from "../src/lib/picker-sids";

const LANGS: PickerLanguage[] = ["en", "ar", "hi"];

describe("picker copy — completeness and WhatsApp limits", () => {
  it("every static picker has all three languages with identical action ids in order", () => {
    for (const [tool, perLang] of Object.entries(STATIC_PICKER_COPY)) {
      const enIds = perLang.en.actions.map((a) => a.id);
      for (const lang of LANGS) {
        const copy = perLang[lang];
        expect(copy.body.trim().length, `${tool}/${lang} body`).toBeGreaterThan(0);
        expect(
          copy.actions.map((a) => a.id),
          `${tool}/${lang} ids must match en — selection_id parsing is language-blind`,
        ).toEqual(enIds);
      }
    }
  });

  it("templated pickers substitute the display name and keep {{1}} in the template body", () => {
    for (const [tool, perLang] of Object.entries(TEMPLATED_PICKER_COPY)) {
      const enIds = perLang.en.actions.map((a) => a.id);
      for (const lang of LANGS) {
        const copy = perLang[lang];
        expect(copy.body("Marina Gate 2"), `${tool}/${lang}`).toContain("Marina Gate 2");
        expect(copy.templateBody, `${tool}/${lang}`).toContain("{{1}}");
        // The runtime body and the Twilio template are the same text.
        expect(copy.templateBody.replace("{{1}}", "X"), `${tool}/${lang} drift`).toBe(
          copy.body("X"),
        );
        expect(copy.actions.map((a) => a.id)).toEqual(enIds);
      }
    }
  });

  it("button titles fit WhatsApp's limits (20 quick-reply / 24 list, 72 descriptions)", () => {
    const all = [...Object.entries(STATIC_PICKER_COPY), ...Object.entries(TEMPLATED_PICKER_COPY)];
    for (const [tool, perLang] of all) {
      for (const lang of LANGS) {
        const { actions } = perLang[lang];
        const max = actions.length <= 3 ? 20 : 24; // ≤3 renders as quick-reply buttons
        for (const a of actions) {
          expect(a.title.length, `${tool}/${lang}/${a.id} "${a.title}"`).toBeLessThanOrEqual(max);
          if (a.description) expect(a.description.length).toBeLessThanOrEqual(72);
        }
      }
    }
  });

  it("slot pickers carry a body and locale per language", () => {
    for (const lang of LANGS) {
      expect(SLOT_PICKER_COPY.ask_viewing_date[lang].body.length).toBeGreaterThan(0);
      expect(SLOT_PICKER_COPY.ask_viewing_time[lang].body).toContain("{{date_label}}");
      expect(PICKER_DATE_LOCALE[lang].length).toBeGreaterThan(1);
      expect(availableLabel(lang).length).toBeGreaterThan(0);
      expect(slotDurationLabel(lang, 60)).toContain("60");
    }
    expect(slotCountLabel("en", 1)).toBe("1 slot");
    expect(slotCountLabel("en", 3)).toBe("3 slots");
    expect(slotCountLabel("ar", 1)).toBe("موعد واحد");
    expect(slotCountLabel("hi", 2)).toBe("2 स्लॉट");
  });

  it("pickerLanguage narrows unknown languages to en", () => {
    expect(pickerLanguage("ar")).toBe("ar");
    expect(pickerLanguage("hi")).toBe("hi");
    expect(pickerLanguage("en")).toBe("en");
    expect(pickerLanguage("fr")).toBe("en");
    expect(pickerLanguage(null)).toBe("en");
  });
});

describe("resolvePickerSid", () => {
  const env = (overrides: Record<string, unknown>) =>
    ({
      TWILIO_CONTENT_SID_TIMELINE_PICKER: "HXen_timeline",
      ...overrides,
    }) as never;

  it("serves the language overlay when it has a valid SID", () => {
    const e = env({ TWILIO_CONTENT_SIDS_AR: '{"TIMELINE_PICKER":"HXar_timeline"}' });
    expect(resolvePickerSid(e, "TIMELINE_PICKER", "ar")).toBe("HXar_timeline");
    // Hindi overlay absent → English fallback, not the Arabic one.
    expect(resolvePickerSid(e, "TIMELINE_PICKER", "hi")).toBe("HXen_timeline");
  });

  it("falls back to the English SID on a missing key, bad SID, or malformed JSON", () => {
    expect(resolvePickerSid(env({ TWILIO_CONTENT_SIDS_AR: "{}" }), "TIMELINE_PICKER", "ar")).toBe(
      "HXen_timeline",
    );
    expect(
      resolvePickerSid(
        env({ TWILIO_CONTENT_SIDS_AR: '{"TIMELINE_PICKER":"not-a-sid"}' }),
        "TIMELINE_PICKER",
        "ar",
      ),
    ).toBe("HXen_timeline");
    expect(
      resolvePickerSid(env({ TWILIO_CONTENT_SIDS_AR: "{broken" }), "TIMELINE_PICKER", "ar"),
    ).toBe("HXen_timeline");
  });

  it("english resolves the plain env var; unknown keys are undefined", () => {
    expect(resolvePickerSid(env({}), "TIMELINE_PICKER", "en")).toBe("HXen_timeline");
    expect(resolvePickerSid(env({}), "NO_SUCH_PICKER", "en")).toBeUndefined();
  });
});
