import {
  isAssemblyBackupEnvelope,
  MAX_BACKUP_IMPORT_BYTES,
  MAX_BACKUP_IMPORT_MIB,
  MAX_HISTORY,
  MAX_HISTORY_FILE_SIZE,
} from "./history-file-limits"
import type { ImportSummary } from "./storage"

export const MAX_IMPORT_FILE_SIZE = MAX_HISTORY_FILE_SIZE

type ImportFile = Pick<File, "name" | "size" | "text" | "type"> & {
  slice?: (start?: number, end?: number) => Pick<Blob, "text">
}

const PREFLIGHT_SLICE_BYTES = 128 * 1024

const TOO_LARGE_EXTERNAL_MSG =
  "This file is too large to import. Maximum allowed size is 5 MiB. Your existing history was not changed."

/** Keys of the root object in ``snippet``, which starts at nesting ``depth``. */
function extractTopLevelKeys(snippet: string, depth: number): string[] {
  const keys: string[] = []
  let previous = ""
  for (const [token] of snippet.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[[\]{}:]/g)) {
    if (token === "{" || token === "[") depth += 1
    else if (token === "}" || token === "]") depth -= 1
    else if (token === ":" && depth === 1) keys.push(previous.slice(1, -1))
    previous = token
  }
  return keys
}

async function passesBackupPreflight(file: ImportFile): Promise<boolean> {
  if (typeof file.slice !== "function") return false
  const head = await file.slice(0, PREFLIGHT_SLICE_BYTES).text()
  if (!head.trimStart().startsWith("{")) return false

  const tailStart = Math.max(0, file.size - PREFLIGHT_SLICE_BYTES)
  const tail = await file.slice(tailStart, file.size).text()
  if (!tail.trimEnd().endsWith("}")) return false

  const hasVersion1 = /"version"\s*:\s*1\b/.test(head) || /"version"\s*:\s*1\b/.test(tail)
  const hasHistoryArray = /"history"\s*:\s*\[/.test(head) || /"history"\s*:\s*\[/.test(tail)
  const hasUsageArray = /"usage"\s*:\s*\[/.test(head) || /"usage"\s*:\s*\[/.test(tail)
  if (!hasVersion1 || !hasHistoryArray || !hasUsageArray) return false

  // An empty history array cannot legitimately produce a backup > 5 MiB.
  if (/"history"\s*:\s*\[\s*\]/.test(head) || /"history"\s*:\s*\[\s*\]/.test(tail)) {
    return false
  }

  // Reject any top-level key that is not version, history, or usage.
  const headPrefix = head.split(/"history"\s*:\s*\[/)[0]
  for (const key of extractTopLevelKeys(headPrefix, 0)) {
    if (key !== "version" && key !== "history" && key !== "usage") return false
  }

  const lastBracketIndex = tail.lastIndexOf("]")
  if (lastBracketIndex !== -1) {
    const tailSuffix = tail.slice(lastBracketIndex + 1)
    for (const key of extractTopLevelKeys(tailSuffix, 1)) {
      if (key !== "version" && key !== "history" && key !== "usage") return false
    }
  }

  const tailClosing = tail.trimEnd()
  const validTailEnd =
    /\}(?:\s*\])?\s*,?\s*"(?:usage|version)"\s*:\s*(?:\[[^\]]*\]|1)\s*\}$/.test(tailClosing) ||
    /\}\s*\]\s*\}$/.test(tailClosing)
  if (!validTailEnd) {
    return false
  }

  return true
}

const runs = (count: number) => (count === 1 ? "1 run" : `${count} runs`)

/** Explain an import to the user, before it (``intro``, ``details``, ``action``) and after it (``result``). */
export function describeImport({ added, replaced, kept, leftOut }: ImportSummary) {
  const merged = added + replaced
  const details: string[] = []
  if (added) details.push(`${added === 1 ? "1 new run" : `${added} new runs`} will be added.`)
  if (replaced) details.push(`${runs(replaced)} you already have will be replaced by the version in the file.`)
  if (kept) details.push(`${runs(kept)} you already have will not change, because the version in the file is unfinished.`)
  if (leftOut) {
    details.push(
      `${runs(leftOut)} won't fit, because your history holds up to ${MAX_HISTORY} runs. ` +
      "To make room, cancel and delete runs you no longer need."
    )
  }
  const done = [added && `${runs(added)} added.`, replaced && `${runs(replaced)} replaced.`, leftOut && `${runs(leftOut)} didn't fit.`]
  return {
    intro: `This file has ${runs(merged + kept + leftOut)}. ` + (merged
      ? `${merged} will be merged into the history on this device.`
      : "None will be merged into your history. Only its usage totals will be updated."),
    details,
    action: merged ? `Import ${runs(merged)}` : "Import",
    result: done.filter(Boolean).join(" ") || "Your saved runs did not change.",
  }
}

/**
 * Imports a history file after checking its type and size.
 * Oversized non-backup files are rejected before reading their full contents,
 * while files passing bounded preflight are fully validated as Assembly
 * version-1 backup envelopes before invoking `importJSON`.
 */
export async function importHistoryFile<T>(
  file: ImportFile,
  importJSON: (text: string) => Promise<T>
): Promise<T> {
  if (file.type !== "application/json" && !/\.json$/i.test(file.name)) {
    throw new Error("This isn't a history file. Choose the .json file you exported from Assembly. Your existing history was not changed.")
  }

  if (file.size > MAX_BACKUP_IMPORT_BYTES) {
    throw new Error(
      `This backup is too large to import. Maximum allowed backup size is ${MAX_BACKUP_IMPORT_MIB} MiB. Your existing history was not changed.`
    )
  }

  const isLargeFile = file.size > MAX_IMPORT_FILE_SIZE
  if (isLargeFile && !(await passesBackupPreflight(file))) {
    throw new Error(TOO_LARGE_EXTERNAL_MSG)
  }

  const text = await file.text()
  if (isLargeFile) {
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw new Error(TOO_LARGE_EXTERNAL_MSG)
    }
    if (!isAssemblyBackupEnvelope(raw)) {
      throw new Error(TOO_LARGE_EXTERNAL_MSG)
    }
  }

  return importJSON(text)
}