/**
 * The voice registry. Markdown is bundled as text (the `rules` entry in
 * wrangler.jsonc; a small plugin in vitest.config.ts does the same in tests).
 * A new channel is a folder with rules.md and examples.md, plus a line here.
 */
import identity from "./_identity.md";
import shared from "./_shared-constraints.md";
import quotesFormalExamples from "./quotes-formal/examples.md";
import quotesFormalRules from "./quotes-formal/rules.md";
import waClientsExamples from "./whatsapp-clients/examples.md";
import waClientsRules from "./whatsapp-clients/rules.md";
import waFriendsExamples from "./whatsapp-friends/examples.md";
import waFriendsRules from "./whatsapp-friends/rules.md";

export const IDENTITY = identity;
export const SHARED_CONSTRAINTS = shared;

export const CHANNELS: Record<string, { rules: string; examples: string }> = {
  "quotes-formal": { rules: quotesFormalRules, examples: quotesFormalExamples },
  "whatsapp-clients": { rules: waClientsRules, examples: waClientsExamples },
  "whatsapp-friends": { rules: waFriendsRules, examples: waFriendsExamples },
};
