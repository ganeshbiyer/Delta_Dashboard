#!/usr/bin/env node
/**
 * Copies data/baserates.json into the <script id="baserates"> block of index.html,
 * so the page keeps working from file:// (browsers block fetch() of local JSON there).
 *   node tools/inline-baserates.mjs            (uses data/baserates.json)
 *   node tools/inline-baserates.mjs other.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, "data", "baserates.json");
const htmlPath = join(ROOT, "index.html");

const json = JSON.stringify(JSON.parse(readFileSync(src, "utf8"))).replace(/<\//g, "<\\/");
const html = readFileSync(htmlPath, "utf8");
const re = /(<script id="baserates" type="application\/json">)[\s\S]*?(<\/script>)/;
if (!re.test(html)) { console.error("baserates block not found in index.html"); process.exit(1); }
writeFileSync(htmlPath, html.replace(re, (_, a, b) => a + json + b));
console.log(`Inlined ${src} into index.html (${json.length.toLocaleString()} chars)`);
