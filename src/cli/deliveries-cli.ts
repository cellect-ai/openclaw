import fs from "node:fs";
import os from "node:os";
import type { Command } from "commander";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  settleQueuedDeliveryByOperator,
  type OperatorSettleRequest,
  type OperatorSettleResult,
} from "../infra/outbound/delivery-queue-operator-settle.js";
import { defaultRuntime } from "../runtime.js";
import { formatDocsHelp } from "./help-format.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";

type SettleTarget = { id: string; eventId?: string };

type DeliveriesSettleOptions = {
  id?: string[];
  idsFile?: string;
  outcome?: string;
  eventId?: string;
  reason?: string;
  operator?: string;
  dryRun?: boolean;
  json?: boolean;
};

/** `--id` values plus `--ids-file` lines (`id[,event-id]`; blank lines and `#` comments skipped). */
export function parseSettleTargets(params: {
  ids?: readonly string[];
  idsFileText?: string;
  eventId?: string;
}): SettleTarget[] {
  const targets: SettleTarget[] = [];
  const eventId = params.eventId?.trim();
  if (params.eventId !== undefined) {
    if ((params.ids?.length ?? 0) !== 1 || params.idsFileText !== undefined) {
      throw new Error(
        "--event-id needs exactly one --id and no --ids-file; use `id,event-id` lines in --ids-file for several rows",
      );
    }
  }
  for (const id of params.ids ?? []) {
    targets.push({ id: id.trim(), ...(eventId ? { eventId } : {}) });
  }
  for (const [index, raw] of (params.idsFileText ?? "").split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [id, eventId, ...rest] = line.split(",").map((part) => part.trim());
    if (!id || rest.length > 0) {
      throw new Error(`ids file line ${index + 1}: expected "id" or "id,event-id"`);
    }
    targets.push({ id, ...(eventId ? { eventId } : {}) });
  }
  const seen = new Set<string>();
  for (const { id } of targets) {
    if (!id) throw new Error("empty delivery id");
    if (seen.has(id)) throw new Error(`duplicate delivery id: ${id}`);
    seen.add(id);
  }
  if (targets.length === 0) throw new Error("provide --id <id> or --ids-file <path>");
  return targets;
}

function formatResult(result: OperatorSettleResult): string {
  const detail = result.detail ? ` - ${sanitizeTerminalText(result.detail)}` : "";
  const plan = result.plan ? ` plan: ${sanitizeTerminalText(result.plan)}` : "";
  return `${sanitizeTerminalText(result.id)} ${result.outcome} ${result.status}${detail}${plan}`;
}

async function runSettle(opts: DeliveriesSettleOptions): Promise<void> {
  const outcome = opts.outcome;
  if (outcome !== "unsent" && outcome !== "delivered") {
    throw new Error('--outcome must be "unsent" or "delivered"');
  }
  if (!opts.reason?.trim()) throw new Error("--reason is required");
  if (outcome === "unsent" && opts.eventId)
    throw new Error("--event-id requires --outcome delivered");
  const targets = parseSettleTargets({
    ids: opts.id,
    idsFileText: opts.idsFile ? fs.readFileSync(opts.idsFile, "utf8") : undefined,
    eventId: opts.eventId,
  });
  if (outcome === "unsent" && targets.some((target) => target.eventId)) {
    throw new Error("event ids are only valid with --outcome delivered");
  }
  const operator = opts.operator?.trim() || os.userInfo().username;
  const dryRun = opts.dryRun === true;
  const results = await runWithLocalStateOwner({
    method: "deliveries.settle",
    params: {},
    target: "outbound delivery queue",
    onForeignOwner: "refuse",
    onlineAlternative:
      "Settling queue rows is an offline operation; stop the Gateway before settling.",
    runLocal: async ({ config, assertCurrent, env }) => {
      const log = {
        info: (message: string) => defaultRuntime.log(message),
        warn: (message: string) => defaultRuntime.error(message),
      };
      const settled: OperatorSettleResult[] = [];
      const skipRest = (from: number, detail: string) => {
        for (const rest of targets.slice(from)) {
          settled.push({ id: rest.id, outcome, status: "refused", detail });
        }
      };
      for (const [index, target] of targets.entries()) {
        try {
          assertCurrent();
        } catch {
          skipRest(index, "refused: lost state ownership; not attempted");
          break;
        }
        try {
          const request: OperatorSettleRequest = {
            id: target.id,
            outcome,
            eventId: target.eventId,
            reason: opts.reason!,
            operator,
          };
          const result = await settleQueuedDeliveryByOperator(request, {
            cfg: config,
            log,
            stateDir: env.OPENCLAW_STATE_DIR,
            dryRun,
          });
          settled.push(result);
          if (result.status === "partial") {
            skipRest(index + 1, "not attempted after an earlier partial settle");
            break;
          }
        } catch (error) {
          settled.push({
            id: target.id,
            outcome,
            status: "partial",
            detail: `unexpected error; inspect the row before retrying: ${error instanceof Error ? error.message : String(error)}`,
          });
          skipRest(index + 1, "not attempted after an earlier error");
          break;
        }
      }
      return settled;
    },
  });
  const ok = results.filter(
    (r) =>
      r.status === "settled" || r.status === "planned" || r.status === "settled-projection-pending",
  );
  if (opts.json) {
    defaultRuntime.writeJson({ dryRun, results }, 0);
  } else {
    for (const result of results) defaultRuntime.log(formatResult(result));
    defaultRuntime.log(`${dryRun ? "planned" : "settled"} ${ok.length}/${results.length}`);
  }
  if (ok.length !== results.length) defaultRuntime.exit(1);
}

export function registerDeliveriesCli(program: Command) {
  const deliveries = program
    .command("deliveries")
    .description("Inspect and settle stuck outbound delivery-queue rows (offline)")
    .addHelpText("after", () => formatDocsHelp("/cli/deliveries"));

  deliveries
    .command("settle")
    .description("Permanently settle queue rows without sending (stop the Gateway first)")
    .option("--id <id>", "Delivery id (repeatable)", (v: string, prev: string[] = []) => [
      ...prev,
      v,
    ])
    .option("--ids-file <path>", "File with one `id[,event-id]` per line")
    .requiredOption(
      "--outcome <outcome>",
      '"unsent" (record failed) or "delivered" (ack with receipt)',
    )
    .option("--event-id <id>", "Provider message/event id (delivered; single --id only)")
    .requiredOption("--reason <text>", "Why; recorded in the row and the audit log line")
    .option("--operator <name>", "Operator name for the audit log line (default: OS user)")
    .option("--dry-run", "Print row state and the planned action; write nothing", false)
    .option("--json", "Output as JSON", false)
    .action(async (opts: DeliveriesSettleOptions) => {
      try {
        await runSettle(opts);
      } catch (error) {
        const message = sanitizeTerminalText(
          error instanceof Error ? error.message : String(error),
        );
        defaultRuntime.error(message);
        defaultRuntime.exit(1);
      }
    });
}
