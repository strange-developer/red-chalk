import { execFileSync } from "node:child_process";
import { RedChalkError } from "./errors.ts";

function normalizeGitPath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

export function getChangedFiles(cwd: string): readonly string[] {
  try {
    const unstaged = execFileSync("git", ["diff", "--relative", "--name-only"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const staged = execFileSync(
      "git",
      ["diff", "--relative", "--name-only", "--cached"],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const untracked = execFileSync(
      "git",
      ["ls-files", "--others", "--exclude-standard"],
      {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const unique = new Set<string>();
    for (const line of `${unstaged}\n${staged}\n${untracked}`.split(/\r?\n/)) {
      const normalized = normalizeGitPath(line);
      if (normalized.length > 0) {
        unique.add(normalized);
      }
    }

    return [...unique].sort((a, b) => a.localeCompare(b));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to determine changed files via git diff: ${detail}`,
      { cause: error },
    );
  }
}
