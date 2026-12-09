import agents from "agents/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Markdown imports as a string, as wrangler's "Text" rule does in the Worker.
  plugins: [
    // Lowers @callable() (TC39 decorators), which Vite's own transform can't yet.
    agents(),
    {
      name: "md-as-text",
      transform: (code, id) =>
        id.endsWith(".md") ? `export default ${JSON.stringify(code)};` : undefined,
    },
  ],
  resolve: {
    alias: {
      "cloudflare:workers": new URL("tests/cloudflare-stub.ts", import.meta.url).pathname,
      "cloudflare:email": new URL("tests/cloudflare-stub.ts", import.meta.url).pathname,
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // agents ships ESM that imports cloudflare:*; inline it so the aliases apply.
    server: { deps: { inline: ["agents"] } },
  },
});
