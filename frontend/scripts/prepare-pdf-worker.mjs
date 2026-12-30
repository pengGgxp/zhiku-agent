import { copyFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const publicPath = new URL("../public/", import.meta.url);
mkdirSync(publicPath, { recursive: true });
for (const name of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
  copyFileSync(fileURLToPath(new URL(`../node_modules/pdfjs-dist/build/${name}`, import.meta.url)), fileURLToPath(new URL(name, publicPath)));
}
