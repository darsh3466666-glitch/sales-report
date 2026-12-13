import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsconfigPaths from "vite-tsconfig-paths";
import path from "node:path";

export default defineConfig({
  base: "/sales-report/",
  resolve: {
    alias: {
      "@tanstack/react-start": path.resolve(__dirname, "src/lib/start-stub.ts"),
      "@": path.resolve(__dirname, "src"),
    },
  },
  plugins: [tsconfigPaths(), tailwindcss(), react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1200,
    modulePreload: {
      resolveDependencies: (_filename, deps) =>
        deps.filter(
          (d) =>
            !d.includes("vendor-excel") &&
            !d.includes("vendor-pdf") &&
            !d.includes("vendor-charts"),
        ),
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules")) {
            const normId = id.replace(/\\/g, "/");
            if (normId.includes("/exceljs/") || normId.includes("/xlsx/")) {
              return "vendor-excel";
            }
            if (
              normId.includes("/html-to-image/") ||
              normId.includes("/jspdf/") ||
              normId.includes("/@fontsource/cairo/")
            ) {
              return "vendor-pdf";
            }
            if (
              normId.includes("recharts") ||
              normId.includes("d3-") ||
              normId.includes("victory-vendor")
            ) {
              return "vendor-charts";
            }
            if (normId.includes("firebase")) {
              return "vendor-firebase";
            }
          }
        },
      },
    },
  },
});
