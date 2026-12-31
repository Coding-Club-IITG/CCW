import type { PulseSlide } from "@/lib/pulse/deckSchemas";

export type PulseDeckSlideSummary = {
  slideId: string;
  type: PulseSlide["type"];
  title: string;
};

const MAX_TITLE = 60;

function shorten(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > MAX_TITLE ? `${clean.slice(0, MAX_TITLE - 1)}…` : clean;
}

/** Slide titles for the Control Centre, in deck order. Holds no answers. */
export function summarizePulseDeck(
  slides: readonly PulseSlide[],
): PulseDeckSlideSummary[] {
  return [...slides]
    .sort((a, b) => a.order - b.order)
    .map((slide) => {
      let title: string;
      if (slide.type === "mcq")
        title = shorten(slide.content.text) || "Question";
      else if (slide.type === "info") {
        const line = slide.content.markdown
          .split("\n")
          .map((value) => value.replace(/^[#>*\-\s]+/, "").trim())
          .find(Boolean);
        title = line ? shorten(line) : "Information";
      } else title = "Q&A";
      return { slideId: slide.slideId, type: slide.type, title };
    });
}
