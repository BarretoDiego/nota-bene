#!/usr/bin/env node
/**
 * Hygiene check for public open-source / store builds.
 * Fails if any personal tailnet domains, hardcoded bearer tokens, or private keys
 * accidentally leak into tracked source files.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FORBIDDEN_PATTERNS = [
  { name: "Personal Tailscale domain", regex: /sua-tailnet\.ts\.net/gi },
  { name: "Personal homelab host", regex: /seu-homelab/gi },
  { name: "Tailscale auth key", regex: /tskey-[a-z0-9-]+/gi },
  { name: "GitHub PAT", regex: /ghp_[A-Za-z0-9]{20,}/g },
  { name: "Private key block", regex: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
];

const IGNORE_FILES = new Set(["scripts/check-hygiene.mjs"]);

let files = [];
try {
  const out = execSync("git ls-files", { encoding: "utf8" });
  files = out
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean);
} catch {
  console.error("Failed to enumerate git files");
  process.exit(1);
}

const violations = [];
for (const file of files) {
  if (IGNORE_FILES.has(file)) continue;
  if (/\.(png|jpg|jpeg|webp|ico|woff2?|ttf|pdf|mp4|mov)$/i.test(file)) continue;
  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  for (const rule of FORBIDDEN_PATTERNS) {
    rule.regex.lastIndex = 0;
    const match = rule.regex.exec(content);
    if (match) {
      violations.push({ file, rule: rule.name, sample: match[0] });
    }
  }
}

if (violations.length > 0) {
  console.error("Hygiene check FAILED! Forbidden personal/secret patterns detected:");
  for (const v of violations) {
    console.error(`  - ${v.file}: ${v.rule} (${v.sample})`);
  }
  process.exit(1);
}

console.log(`Hygiene check passed across ${files.length} tracked files.`);
