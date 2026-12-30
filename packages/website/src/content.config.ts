import { defineCollection, z } from "astro:content";
import { docsLoader, i18nLoader } from "@astrojs/starlight/loaders";
import { docsSchema, i18nSchema } from "@astrojs/starlight/schema";

export const collections = {
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema({
      extend: z.object({
        /**
         * The newest TruePPM version whose behavior this page documents.
         *
         * Declared so `scripts/check-version-status.sh` can pair it against the
         * roadmap: when this names a version that is still Underway or Planned,
         * the page MUST carry a "Ships in 0.X" callout, and when it names a
         * shipped version the page must NOT. The gate's original regex could
         * only catch a claim that anchored itself to a version ("shipped in
         * 0.4"); it was structurally blind to a page describing an unreleased
         * feature in plain present tense, which is how four pages told a 0.3
         * self-hoster to use features that did not exist in their install
         * (#2608). Declaring the version once is what makes the pairing
         * checkable at all.
         *
         * The value is `0.X`, or a full release target such as `0.5.0` or
         * `0.5.0-beta.2` (#3229) for behavior that waits for one tag. A full
         * target stays unreleased until a tag at or past it exists, and its
         * banner and badge must name it exactly. Anything else fails the gate.
         *
         * Optional: a page documenting only long-shipped behavior needs no key.
         */
        documentedFor: z.string().optional(),
      }),
    }),
  }),
  // Wording for the frozen docs versions (src/content/i18n/en.json). The plugin
  // calls the live tree "the latest version" with "up-to-date documentation";
  // ours documents unreleased work, so that would send a reader on the current
  // release to instructions their install does not support.
  i18n: defineCollection({
    loader: i18nLoader(),
    schema: i18nSchema(),
  }),
};
