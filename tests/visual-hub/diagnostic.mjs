// Diagnostic data crosses a public artifact boundary: preserve line order and terminal facts,
// never echo free text. The same projection is used for streamed stderr and the exception.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, writeSync, closeSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters, getSystemErrorMap } from "node:util";
const unknown = "unknown";
const rules = [
  ["target-closed", /Target page, context or browser has been closed/i],
  ["no-usable-sandbox", /No usable sandbox/i],
  [
    "namespace-creation-failed",
    /Failed to (?:move to new namespace|create (?:a |new )?(?:user )?namespace)/i,
  ],
  ["namespace-supported", /(?:PID|Network) namespaces? supported/i],
  [
    "namespace-denied",
    /user namespaces? (?:are |is )?(?:not allowed|disabled|denied)/i,
  ],
  ["operation-not-permitted", /operation not permitted/i],
  ["permission-denied", /permission denied/i],
  ["check-failed", /\bCheck failed:/i],
  ["fatal", /\bFATAL[:\]]/i],
  ["sandbox", /\b(?:setuid|namespace|chromium|suid) sandbox\b/i],
  ["seccomp", /\bseccomp\b/i],
  ["apparmor", /\bapparmor\b/i],
  ["out-of-memory", /out of memory|cannot allocate memory|oom.kill/i],
  ["out-of-space", /no space left on device/i],
  [
    "missing-library",
    /error while loading shared libraries|cannot open shared object file/i,
  ],
  ["no-file", /no such file or directory|executable doesn.t exist/i],
  ["invalid-argument", /invalid argument/i],
  ["timeout", /\btimeout(?:error)?\b|timed out/i],
  ["resource-limit", /resource temporarily unavailable|too many open files/i],
  ["broken-pipe", /broken pipe/i],
  ["segmentation-fault", /segmentation fault/i],
  ["trap", /trace\/breakpoint trap/i],
  ["bus-error", /\bbus error\b/i],
  ["illegal-instruction", /illegal instruction/i],
  ["abort", /\baborted\b/i],
  ["renderer", /renderer (?:process|crash)/i],
  ["process-launch", /browserType\.launch/i],
  ["page-navigation", /page\.goto/i],
  ["layout-overflow", /horizontal document overflow/i],
  ["snapshot-stale", /snapshot.*stale/i],
  ["theme", /palette matches light/i],
  ["assertion", /assertionerror|assertion failed|expected values/i],
  ["visual", /visual or interaction failures|screenshots differ/i],
  ["sandbox-unverified", /browser sandbox flags did not verify/i],
  ["resource-error", /failed to load resource/i],
];
const knownSources = [
  "zygote_host_impl_linux.cc",
  "zygote_linux.cc",
  "sandbox_linux.cc",
  "namespace_sandbox.cc",
  "credentials.cc",
  "browser_main_loop.cc",
  "chrome_main_delegate.cc",
  "platform_thread_posix.cc",
  "crashpad_client_linux.cc",
];
const kindNames = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "TimeoutError",
  "AssertionError",
  "AggregateError",
  "SyntaxError",
  "ReferenceError",
]);
const safeSignal = (v) =>
  v === null ? null : Object.hasOwn(constants.signals, v) ? v : unknown;
const number = (v, max = 4095) =>
  Number.isInteger(v) && v >= -max && v <= max ? v : unknown;
// A vocabulary is not a list of anticipated error sentences. New sentences composed of
// public OS/diagnostic terms remain readable without copying arbitrary identifiers.
const ordinary = new Set(
  "a an the this that these those it is was are were be been being as in of for and or to at from by during before after while with without did does could cannot failed failure failing unable supported unsupported not no yes only has have closed exited launch launching launched process browser chromium target page context crash crashed channel output message error fatal warning check initialization initialize initialized initializing setup preflight renderer compositor resource system thread task worker child parent root nonroot user namespace namespaces pid network sandbox sandboxed setuid seccomp apparmor permission operation permitted denied signal trapped dead killed abort aborted trapped invalid entry executable missing shared library libraries object file directory not found read write open create created move allocate allocation anonymous memory exhausted over budget buffer cache size zero limit limits exceeded insufficient space disk out device calling configured configuration startup at runtime name version protected pressure broken pipe unreachable disabled enabled cannot access required dependency dependencies support not enough an unexpected internal graphics display service socket sandboxing effective restrictive restriction restricted kernel action new unavailable refused level constructor destroyed deliberately normal completion cleanly shutdown disconnected manager wait pending loader map mapping failed exit exception unknown reached returned host start stopped could not attach connect local storage state unavailable driver native detected found core dump dumped watchdog got signals stack frames raising active app bootstrap handling already previously deallocated invalidated checking address policy security initialization aborted unexpected fatal denied denial files input resource read-only process signal delivery syscall denied loader running parse mount lookup flag blocked capability capabilities descriptor inherited invocation fallback compressed insufficient requested available encountered verification smoke process action report error logs pass failed".split(
    /\s+/,
  ),
);
for (const [, v] of getSystemErrorMap())
  for (const w of v[1].toLowerCase().match(/[a-z]+/g) || []) ordinary.add(w);
function safeText(raw, event) {
  raw = raw.replace(/^\[pid=\d+\]\[(?:err|out)\]\s*/, "");
  if (!raw.trim()) return "";
  // The process is isolated and has no integration credentials; suppress sensitive-looking
  // contexts anyway. Never expose launch vectors, flags, stack paths, or environment dumps.
  if (
    event === "launch" ||
    /(?:--[\w-]+(?:=|\s)|^\s*at\s|\b(?:authorization|credential|password|secret|api[-_]?key|cookie|bearer|set-cookie|access[-_]?token)\b|-----BEGIN|::[\w-]+::|\b[A-Z][A-Z0-9_]*=)/i.test(
      raw,
    )
  )
    return "[redacted: sensitive context]";
  let s = raw
    .replace(/^\[pid=\d+\]\[(?:err|out)\]\s*/, "")
    .replace(/\[[^\]]*\]/g, " [redacted] ");
  s = s
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, " [redacted] ")
    .replace(/\S*(?::\/\/|[@/\\])\S*/g, " [redacted] ");
  const out = [];
  for (const token of s.match(/[\p{L}\p{N}\[\]_.@%/=:\\-]+/gu) || []) {
    const word = token.toLowerCase().replace(/^[.:]+|[.:]+$/g, "");
    if (!word) continue;
    if (/^[a-z]+$/.test(word) && ordinary.has(word)) out.push(word);
    else if (out.at(-1) !== "[redacted]") out.push("[redacted]");
  }
  return out.join(" ");
}

// More context is safe only in the no-data boot phase. At that point the browser
// has loaded only about:blank / internal pages, with no fixture cookie, personal
// mounts, network or user environment. After the acknowledged IPC barrier use
// the conservative vocabulary projection for every line, even [err] lines.
function cleanBootStderr(raw) {
  let x = raw
    .replace(/^\[pid=\d+\]\[err\]\s*/, "")
    .replace(
      /^\[(?:\d+:){1,3}[^\]]*:(?:FATAL|ERROR|WARNING|INFO):[^\]]+\]\s*/,
      "",
    );
  // For an ambiguous unquoted multiword path, redact the context rather than guessing
  // the boundary. Normalized errno/source facts remain separately available.
  if (/[\\/]/.test(x)) return "[redacted: path context]";
  if (
    /(?:^\s*at\s|-----BEGIN|(?:authorization|credential|(?:set-)?cookie|password|passwd|secret|token|api[-_ ]?key|bearer|private[-_ ]?key|environment)\b|::[a-z-]+::|--[\w-]+|\b(?!errno\b|exitCode\b|signal\b)[a-z][a-z0-9_]*\s*=|\$\{?[A-Za-z_])/i.test(
      x,
    )
  )
    return "[redacted: sensitive context]";
  x = x
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, "[redacted]")
    .replace(
      /(?:https?|wss?|file|unix):\/\/\S+|(?:^|[\s([])(?:~?\/|[A-Za-z]:\\)[^\s)]+|\S+@\S+/gi,
      " [redacted]",
    )
    .replace(
      /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}|\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi,
      "[redacted]",
    )
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b|\b[0-9a-f]{12,}\b/gi, "[redacted]")
    .replace(
      /\b(?:gh[pousr]_|github_pat_|xox[bap]-|sk-|AKIA|ASIA)[\w-]+/g,
      "[redacted]",
    )
    .replace(/[A-Za-z0-9+_=-]{18,}/g, (t) =>
      /[A-Z\d_+=]/.test(t) ? "[redacted]" : t,
    )
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, "[redacted]")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:[a-z]{2,63})(?::\d+)?\b/gi, (t) =>
      /^(?:lib[A-Za-z0-9_.+-]+\.so|[a-z0-9_]+\.(?:cc|cpp|c|h))$/i.test(t)
        ? t
        : "[redacted]",
    )
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
  return x;
}

export function projectLine(input, boot = false) {
  const line = stripVTControlCharacters(String(input));
  const text = line
    .replace(/^(?:\d{4}-\d\d-\d\dT[\d:.]+Z\s+)?pw:browser\s+/, "")
    .replace(/\s+\+\d+(?:ms|s)$/, "")
    .trimStart();
  const exit = text.match(
    /^\[pid=\d{1,10}\] <process did exit: exitCode=(null|\d{1,3}), signal=(null|SIG[A-Z0-9]+)>$/,
  );
  const launch = /^<launching>/.test(text);
  const event = exit
    ? "browser-exit"
    : launch
      ? "launch"
      : /^\[pid=\d+\]\[err\]/.test(text)
        ? "browser-stderr"
        : /^\[pid=\d+\]\[out\]/.test(text)
          ? "browser-stdout"
          : /^<launched>/.test(text)
            ? "launched"
            : !text
              ? "blank"
              : "diagnostic-line";
  // Ignore complete argv/environment dumps. Only normalized diagnostic labels and bounded
  // operating-system values may be included: no arbitrary string, path, stack or access key.
  const errnoText = !launch && text.match(/\berrno\s*(?:=|:)\s*(-?\d{1,4})\b/i);
  const named = !launch && text.match(/\berrno\s*(?:=|:)\s*(E[A-Z0-9_]+)\b/);
  const posix =
    !launch &&
    text.match(
      /\b(?:operation not permitted|permission denied|no such file or directory|no space left on device|cannot allocate memory|invalid argument)\s*\((-?\d{1,4})\)/i,
    );
  const src = !launch && knownSources.find((x) => text.includes(x));
  return {
    event,
    text:
      boot && event === "browser-stderr"
        ? cleanBootStderr(text)
        : safeText(text, event),
    facts: launch
      ? []
      : rules.filter(([, r]) => r.test(text)).map(([id]) => id),
    source: src || unknown,
    errno: errnoText
      ? number(Number(errnoText[1]))
      : posix
        ? number(Number(posix[1]))
        : unknown,
    code:
      named && Object.hasOwn(constants.errno, named[1]) ? named[1] : unknown,
    exitCode: exit
      ? exit[1] === "null"
        ? null
        : number(Number(exit[1]), 255)
      : unknown,
    signal: exit ? safeSignal(exit[2] === "null" ? null : exit[2]) : unknown,
    privacy: "unrecognized-text-withheld",
  };
}
function lines(x, boot) {
  if (typeof x !== "string") return unknown;
  let block = false;
  return x.split(/\r\n|\n|\r/).map((line) => {
    if (line.includes("-----BEGIN ")) block = true;
    const record = block
      ? { event: "redacted-block", text: "[redacted: private block]" }
      : projectLine(line, boot);
    if (line.includes("-----END ")) block = false;
    return record;
  });
}
export function projectError(e, boot = false) {
  return {
    kind: kindNames.has(e?.name) ? e.name : "unclassified-error",
    code:
      typeof e?.code === "string" && Object.hasOwn(constants.errno, e.code)
        ? e.code
        : unknown,
    errno: number(e?.errno),
    exitCode: number(e?.exitCode, 255),
    signal: safeSignal(e?.signal),
    message: lines(e?.message, boot),
    stack: lines(e?.stack, boot),
    exceptionStderr: lines(e?.stderr, boot),
  };
}
export async function collect(args, out, publish) {
  mkdirSync(out, { recursive: true });
  const fd = openSync(join(out, "diagnostics.jsonl"), "wx", 0o600);
  let seq = 0,
    boot = true,
    sawLaunch = false,
    sawBoundary = false,
    stderrLines = 0,
    browserExit = "unknown";
  const write = (channel, rec) => {
    const entry = { seq: ++seq, channel, ...rec };
    writeSync(fd, JSON.stringify(entry) + "\n");
    publish(entry);
  };
  try {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/home/pwuser",
        LANG: "C.UTF-8",
        DEBUG: "pw:browser",
        DEBUG_COLORS: "0",
        PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright",
        QA_OUTPUT: out,
      },
    });
    child.on("message", (msg) => {
      if (boot && msg?.event === "no-more-boot-logs") {
        boot = false;
        sawBoundary = true;
        write("worker", { event: "fixture-boundary" });
        child.send({ event: "fixture-boundary-ack" });
      }
    });
    child.on("error", (e) =>
      write("worker", { event: "worker-error", error: projectError(e) }),
    );
    const closed = new Promise((resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })),
    );
    const drain = async (src, pipe) => {
      const stream = createInterface({ input: pipe, crlfDelay: Infinity });
      let privateBlock = false;
      for await (const line of stream) {
        if (src === "stderr") stderrLines++;
        if (line.includes("-----BEGIN ")) privateBlock = true;
        const record = privateBlock
          ? { event: "redacted-block", text: "[redacted: private block]" }
          : projectLine(line, src === "stderr" && boot);
        if (line.includes("-----END ")) privateBlock = false;
        if (src === "stderr" && record.event === "launch") sawLaunch = true;
        if (src === "stderr" && record.event === "browser-exit")
          browserExit = { exitCode: record.exitCode, signal: record.signal };
        write(src, record);
      }
    };
    const [status] = await Promise.all([
      closed,
      drain("stdout", child.stdout),
      drain("stderr", child.stderr),
    ]);
    write("worker", {
      event: "worker-exit",
      exitCode: status.code === null ? null : number(status.code, 255),
      signal: safeSignal(status.signal),
      stderrLines,
      sawLaunch,
      sawBoundary,
      browserExit,
    });
    return { ...status, sawLaunch, sawBoundary };
  } finally {
    closeSync(fd);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const result = await collect(["visual.mjs"], "/tmp/qa-evidence", (record) =>
      console.log(JSON.stringify(record)),
    );
    process.exitCode =
      result.code === 0 && result.sawLaunch && result.sawBoundary
        ? 0
        : Number.isInteger(result.code) && result.code > 0
          ? result.code
          : 1;
  } catch (error) {
    console.error(
      JSON.stringify({ event: "supervisor-error", error: projectError(error) }),
    );
    process.exitCode = 1;
  }
}
