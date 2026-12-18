// Writes the README that the VS Code Marketplace and Open VSX show.
//
// GitHub renders <picture> and switches logos for dark mode. The Marketplace
// does not: it prints <picture> and <source> as text. This keeps README.md as
// the one source and, for the stores, reduces each <picture> to its <img>.
// `vsce package --readme-path .store/README.md` packages the result.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const source = readFileSync("README.md", "utf8");
const store = source.replace(/<picture>[\s\S]*?(<img\b[^>]*>)[\s\S]*?<\/picture>/g, "$1");

if (/<\/?(picture|source)\b/i.test(store)) {
  console.error("store-readme: a <picture> or <source> tag is left without an <img> inside it");
  process.exit(1);
}

// vsce rewrites relative Markdown links, but not href or src inside HTML tags,
// and a relative one is a dead link on the store page.
const relative = [...store.matchAll(/\b(?:href|src|srcset)="(?!https?:\/\/|#|mailto:)([^"]+)"/g)].map((m) => m[1]);
if (relative.length) {
  console.error(`store-readme: HTML links must be absolute for the store page: ${relative.join(", ")}`);
  process.exit(1);
}

mkdirSync(".store", { recursive: true });
writeFileSync(".store/README.md", store);
console.log("store-readme: wrote .store/README.md");
