import { resolve } from "node:path";
import { digit, label } from "./contracts/scalar.js";
import { evidence, report, save, saved, verify, type Inputs } from "./report/audit.js";
import { compareAudits } from "./report/comparison.js";
import { dossier, issueDossier, verifyDossier } from "./report/dossier.js";
import { followup, issueFollowup, verifyFollowup } from "./report/followup.js";

import { saveSiteCheck, siteCheck, verifySiteCheck } from "./report/site-check.js";
import { summary } from "./report/summary.js";
import {
  handoff,
  handoffEvidence,
  internalReview,
  issueHandoff,
  readHandoffPackage,
  readRequest,
  verifyHandoff,
} from "./report/handoff.js";

function flags(args: string[]) {
  if (args.length % 2 !== 0) {
    throw new Error("command options must have values");
  }
  const result = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i].startsWith("--") || !args[i + 1] || result.has(args[i])) {
      throw new Error("invalid or repeated flag " + args[i]);
    }
    result.set(args[i], args[i + 1]);
  }
  return result;
}

function opts(args: string[]) {
  const set = flags(args);
  function get(name: string, otherwise?: string) {
    const key = "--" + name;
    const value = set.get(key) ?? otherwise;
    if (value === undefined) {
      throw new Error("missing flag " + key);
    }
    set.delete(key);
    return value;
  }
  const path = (name: string) => resolve(get(name));
  function result<T>(action: () => T): T {
    if (set.size > 0) {
      throw new Error("unexpected flag " + set.keys().next().value);
    }
    return action();
  }
  function inputs(): Inputs {
    return { scope: path("scope"), sources: path("sources"), observations: path("observations"),
      width: digit(get("width", "8192"), "read width", 1, 65536) };
  }
  return { get, path, result, inputs };
}

async function main(args: string[]) {
  const [name, ...options] = args;
  const { get, path, result, inputs } = opts(options);
  if (name === "help" || name === "--help") {
    return result(() => ({
      inputs: ["--scope FILE", "--sources FILE", "--observations FILE", "--width BYTES"],
      commands: {
        preview: "--at MINUTE",
        issue: "--at MINUTE --out ARCHIVE",
        verify: "--archive ARCHIVE",
        evidence: "--archive ARCHIVE --sources FILE --leg ID --item ID",
        compare: "--before ARCHIVE --after ARCHIVE",
        summary: "--archive ARCHIVE [--pipe ID]",
        "spot-check": "--archive ARCHIVE --packet FILE --at MINUTE",
        followup: "--archive ARCHIVE --plan FILE",
        dossier: "--archive ARCHIVE --selection FILE",
        handoff: "--archive ARCHIVE --grant FILE",
        "issue-handoff": "--archive ARCHIVE --grant FILE --out ENVELOPE",
        "verify-handoff": "--archive ARCHIVE --grant FILE --handoff ENVELOPE",
        "handoff-evidence": "--archive ARCHIVE --grant FILE --handoff ENVELOPE --sources FILE --leg ID --item ID --from MILE --to MILE",
        "handoff-read": "--handoff ENVELOPE --sources FILE --leg ID --item ID --from MILE --to MILE",
        "internal-review": "--archive ARCHIVE --grant FILE --sources FILE",
      },
    }));
  }

  if (name === "spot-check" || name === "save-spot-check" || name === "verify-spot-check") {
    const archive = path("archive");
    const packet = path("packet");
    if (name === "verify-spot-check") {
      const output = path("out");
      return result(() => verifySiteCheck(archive, packet, output));
    }
    const cutoff = digit(get("at"), "spot-check cutoff");
    if (name === "save-spot-check") {
      const output = path("out");
      return result(() => saveSiteCheck(archive, packet, cutoff, output));
    }
    return result(() => siteCheck(archive, packet, cutoff));
  }
  if (name === "summary") {
    const archive = path("archive");
    const pipe = get("pipe", "");
    return result(() => summary(archive, pipe ? label(pipe, "pipe") : undefined));
  }
  if (name === "compare") {
    const before = path("before");
    const after = path("after");
    return result(() => compareAudits(before, after));
  }
  if (name === "dossier" || name === "issue-dossier" || name === "verify-dossier") {
    const archive = path("archive");
    const selection = path("selection");
    if (name === "verify-dossier") {
      const output = path("out");
      return result(() => verifyDossier(archive, selection, output));
    }
    if (name === "issue-dossier") {
      const output = path("out");
      return result(() => issueDossier(archive, selection, output));
    }
    return result(() => dossier(archive, selection));
  }
  if (name === "followup" || name === "issue-followup" || name === "verify-followup") {
    const archive = path("archive");
    const plan = path("plan");
    if (name === "issue-followup") {
      const output = path("out");
      return result(() => issueFollowup(archive, plan, output));
    }
    if (name === "verify-followup") {
      const output = path("out");
      return result(() => verifyFollowup(archive, plan, output));
    }
    return result(() => followup(archive, plan));
  }
  if (name === "handoff-read" || name === "public-read" || name === "read-handoff") {
    const envelope = path("handoff");
    const sources = path("sources");
    const request = readRequest({
      leg: get("leg"), item: get("item"),
      from: digit(get("from"), "read range start", 0),
      to: digit(get("to"), "read range end"),
    });
    return result(() => readHandoffPackage(envelope, sources, request));
  }
  if (name === "handoff" || name === "release" || name === "grant" ||
      name === "issue-handoff" || name === "issue-release" || name === "issue-grant" ||
      name === "verify-handoff" || name === "verify-release" || name === "verify-grant" ||
      name === "handoff-evidence" || name === "public-evidence" || name === "grant-evidence" ||
      name === "internal-review") {
    const archive = path("archive");
    const grantFile = path("grant");
    if (name === "verify-handoff" || name === "verify-release" || name === "verify-grant") {
      const envelope = path("handoff");
      return result(() => verifyHandoff(archive, grantFile, envelope));
    }
    if (name === "issue-handoff" || name === "issue-release" || name === "issue-grant") {
      const output = path("out");
      return result(() => issueHandoff(archive, grantFile, output));
    }
    if (name === "handoff-evidence" || name === "public-evidence" || name === "grant-evidence") {
      const envelope = path("handoff");
      const sources = path("sources");
      const request = readRequest({
        leg: get("leg"), item: get("item"),
        from: digit(get("from"), "read range start", 0),
        to: digit(get("to"), "read range end"),
      });
      return result(() => handoffEvidence(archive, grantFile, envelope, sources, request));
    }
    if (name === "internal-review") {
      const sources = path("sources");
      return result(() => internalReview(archive, grantFile, sources));
    }
    return result(() => handoff(archive, grantFile));
  }
  if (name === "show" || name === "evidence") {
    const archive = path("archive");
    if (name === "show") {
      return result(() => saved(archive));
    }
    const sources = path("sources");
    const leg = label(get("leg"), "leg");
    const item = label(get("item"), "sample");
    return result(() => evidence(archive, sources, leg, item));
  }
  if (name === "preview" || name === "issue" || name === "verify") {
    const input = inputs();
    if (name === "verify") {
      const archive = path("archive");
      return result(() => verify(input, archive));
    }
    const cutoff = digit(get("at"), "cutoff");
    if (name === "issue") {
      const output = path("out");
      return result(() => save(input, cutoff, output));
    }
    return result(() => report(input, cutoff));
  }
  throw new Error("unknown command");
}

try {
  const value = await main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
}
