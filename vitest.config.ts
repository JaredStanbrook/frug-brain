import { defineConfig } from "vitest/config";

export default defineConfig({
  // Markdown imports as a string, as wrangler's "Text" rule does in the Worker.
  plugins: [
    {
      name: "md-as-text",
      transform: (code, id) =>
        id.endsWith(".md") ? `export default ${JSON.stringify(code)};` : undefined,
    },
  ],
  test: { include: ["tests/**/*.test.ts"] },
});
