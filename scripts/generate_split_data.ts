import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeSplitDataFiles } from "./lib/split-data";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const manifest = writeSplitDataFiles(rootDir);
console.log(
  `[split-data] Generated manifest: latest=${manifest.latestDate}, reports=${manifest.reportCount}, months=${Object.keys(manifest.months).length}`,
);
