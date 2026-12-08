#!/usr/bin/env bun
/**
 * Check Catalog Freshness
 *
 * Verifies the integration catalog is well-formed and up-to-date with
 * vortex-worker's installed pieces. Exits with code 1 on a real problem, 0
 * otherwise.
 *
 * Hard failures, everywhere:
 *   - the catalog is missing or malformed
 *   - vortex-worker is checked out next to this repo and its installed piece
 *     count has drifted from the catalog (the real source of truth)
 *
 * Catalog age is only a proxy for drift: regenerating with unchanged
 * dependencies yields identical entries. Age therefore fails only when
 * vortex-worker is available to regenerate from (local pre-commit), and is a
 * warning otherwise (CI), so CI never turns red by the calendar alone
 *
 * Usage:
 *   bun run catalog:check
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";

const CATALOG_PATH = join(import.meta.dir, "../data/integrations/catalog.json");
const WORKER_PIECES_PATH = join(
  import.meta.dir,
  "../../../vortex-worker/node_modules/@activepieces",
);

// Max age before considered stale (7 days)
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface Catalog {
  generatedAt: string;
  total: number;
  entries: { id: string }[];
}

async function countInstalledPieces(): Promise<number> {
  try {
    const entries = await readdir(WORKER_PIECES_PATH, { withFileTypes: true });
    return entries.filter(
      (e) =>
        e.isDirectory() &&
        e.name.startsWith("piece-") &&
        !["pieces-framework", "pieces-common"].includes(e.name),
    ).length;
  } catch {
    return -1;
  }
}

async function main() {
  // Check if catalog exists
  const catalogFile = Bun.file(CATALOG_PATH);
  if (!(await catalogFile.exists())) {
    console.error("Catalog not found at:", CATALOG_PATH);
    console.error("\nRun: cd ../vortex-worker && bun catalog:generate");
    process.exit(1);
  }

  // Load catalog
  const catalog = (await catalogFile.json()) as Catalog;
  const generatedAt = new Date(catalog.generatedAt);
  const ageMs = Date.now() - generatedAt.getTime();
  const ageDays = Math.floor(ageMs / (24 * 60 * 60 * 1000));

  console.log(`Catalog generated: ${catalog.generatedAt}`);
  console.log(`Catalog age: ${ageDays} days`);
  console.log(`Catalog entries: ${catalog.total}`);

  // Count installed pieces (skip if vortex-worker is not available, e.g. in CI)
  const installedCount = await countInstalledPieces();
  if (installedCount === -1) {
    console.log("Skipping piece count check (vortex-worker not available)");
  } else {
    console.log(`Installed pieces: ${installedCount}`);
  }

  // Check for issues
  const issues: string[] = [];
  const warnings: string[] = [];

  // Check structure
  if (!Array.isArray(catalog.entries) || catalog.entries.length === 0) {
    issues.push("Catalog has no entries");
  } else {
    if (catalog.total !== catalog.entries.length) {
      issues.push(
        `Catalog total is ${catalog.total} but it has ${catalog.entries.length} entries`,
      );
    }

    const ids = catalog.entries.map((entry) => entry.id);
    const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (duplicates.length > 0) {
      issues.push(
        `Catalog has duplicate entry ids: ${[...new Set(duplicates)].join(", ")}`,
      );
    }
  }

  if (Number.isNaN(generatedAt.getTime())) {
    issues.push("Catalog generatedAt is not a valid date");
  }

  // Check age, failing only where the catalog can be regenerated
  if (ageMs > MAX_AGE_MS) {
    const message = `Catalog is ${ageDays} days old (max: 7 days)`;
    if (installedCount === -1) warnings.push(message);
    else issues.push(message);
  }

  // Check count mismatch (allow some tolerance for loading failures)
  if (installedCount !== -1) {
    const countDiff = Math.abs(catalog.total - installedCount);
    if (countDiff > 10) {
      issues.push(
        `Catalog has ${catalog.total} entries but ${installedCount} pieces installed (diff: ${countDiff})`,
      );
    }
  }

  if (warnings.length > 0) {
    console.warn("\nCatalog warnings:");
    for (const warning of warnings) {
      console.warn(`  - ${warning}`);
      // Surface as an annotation on the GitHub Actions run summary
      if (process.env.GITHUB_ACTIONS) console.log(`::warning::${warning}`);
    }
    console.warn("\nTo regenerate:");
    console.warn("  cd ../vortex-worker && bun catalog:generate");
  }

  if (issues.length > 0) {
    console.error("\nCatalog check failed:");
    for (const issue of issues) {
      console.error(`  - ${issue}`);
    }
    console.error("\nTo regenerate:");
    console.error("  cd ../vortex-worker && bun catalog:generate");
    process.exit(1);
  }

  console.log(
    warnings.length > 0 ? "\nCatalog is valid." : "\nCatalog is fresh.",
  );
}

main().catch((error) => {
  console.error("Error checking catalog:", error);
  process.exit(1);
});
