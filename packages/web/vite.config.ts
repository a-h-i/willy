import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const FONTS = ["plus-jakarta-sans", "jetbrains-mono"];

/** Ships each bundled font's licence beside the build. */
function fontLicences(): Plugin {
  return {
    name: "willy-font-licences",
    apply: "build",
    generateBundle() {
      for (const font of FONTS) {
        const licence = new URL(
          `./node_modules/@fontsource-variable/${font}/LICENSE`,
          import.meta.url,
        );
        this.emitFile({
          type: "asset",
          fileName: `licences/${font}-OFL.txt`,
          source: readFileSync(licence, "utf8"),
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), fontLicences()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            {
              name: "board",
              test: /node_modules[\\/](@dnd-kit|motion|motion-dom|motion-utils)[\\/]/,
            },
          ],
        },
      },
    },
  },
});
