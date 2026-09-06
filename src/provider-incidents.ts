import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

import type { AutomationStore } from "./automation-store.js";
import type { AutomationScheduler } from "./automation-scheduler.js";

export interface IncidentTask {
  id: string; at: string; model: string; status: string; userId: number;
  providerFailure: boolean; error?: string;
}
export interface ProviderEvidence {
  capturedAt: string; windowStart: string; tasks: IncidentTask[];
  models: Record<string, { http: Array<{ status: number; count: number; last: string }>; lastSuccess: string | null;
    errors: Array<{ at: string; code: string; message: string; reason: string }> }>;
  services: Record<string, string>; server: unknown;
}
interface ModelState {
  failures: IncidentTask[]; successes: IncidentTask[];
  incident?: { id: string; openedAt: string; cause: string; lastUpdateAt: string };
}
export interface IncidentState { seen: string[]; models: Record<string, ModelState>; pendingEvents?: IncidentEvent[] }
export interface IncidentEvent { key: string; kind: "outage" | "changed" | "recovered"; model: string; openedAt: string; fallback: string; evidence: ProviderEvidence }
const WINDOW_MS = 10 * 60_000;

export function detectProviderIncidents(previous: IncidentState | undefined, evidence: ProviderEvidence): { state: IncidentState; events: IncidentEvent[] } {
  const state: IncidentState = structuredClone(previous ?? { seen: [], models: {} });
  const seen = new Set(state.seen);
  const events: IncidentEvent[] = [];
  const now = Date.parse(evidence.capturedAt);
  for (const task of [...evidence.tasks].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))) {
    const outcomeKey = `${task.id}:${task.status}`;
    if (seen.has(outcomeKey)) continue;
    seen.add(outcomeKey);
    if (Date.parse(task.at) < now - WINDOW_MS || task.model === "unknown") continue;
    const model = state.models[task.model] ??= { failures: [], successes: [] };
    const recent = (t: IncidentTask) => Date.parse(t.at) >= Date.parse(task.at) - WINDOW_MS;
    model.failures = model.failures.filter(recent);
    model.successes = model.successes.filter(recent);
    if (task.status === "interrupted") continue;
    if (task.status === "success" || task.status === "silent") {
      model.failures = [];
      model.successes.push(task);
      if (model.incident && model.successes.length >= 3) {
        events.push(makeEvent(model.incident.id + ":recovered", "recovered", task.model, model.incident.openedAt, evidence));
        delete model.incident;
      }
      continue;
    }
    model.successes = [];
    if (!task.providerFailure) { model.failures = []; continue; }
    model.failures = model.failures.filter(t => t.id !== task.id);
    model.failures.push(task);
    if (!model.incident && model.failures.length >= 3) {
      const id = `${task.model}:${model.failures[0]!.id}`;
      model.incident = { id, openedAt: model.failures[0]!.at, cause: causeOf(evidence, task.model), lastUpdateAt: evidence.capturedAt };
      events.push(makeEvent(id + ":outage", "outage", task.model, model.incident.openedAt, evidence));
    }
  }
  // Re-analyse only if the provider reason changed and more tasks failed since the last report.
  for (const [name, model] of Object.entries(state.models)) {
    const incident = model.incident;
    const cause = causeOf(evidence, name);
    const recentFailures = model.failures.filter(t => Date.parse(t.at) >= now - WINDOW_MS && (!incident || t.at > incident.lastUpdateAt));
    if (incident && cause && cause !== incident.cause && recentFailures.length >= 3
      && now - Date.parse(incident.lastUpdateAt) >= WINDOW_MS) {
      const key = `${incident.id}:changed:${recentFailures.at(-1)!.id}:${cause}`;
      incident.cause = cause;
      incident.lastUpdateAt = evidence.capturedAt;
      events.push(makeEvent(key, "changed", name, incident.openedAt, evidence));
    }
    model.failures = model.failures.slice(-20);
    model.successes = model.successes.slice(-3);
  }
  state.seen = [...seen].slice(-10_000);
  return { state, events };
}
function causeOf(evidence: ProviderEvidence, model: string): string {
  return evidence.models[model]?.errors[0]?.code ?? "";
}
function makeEvent(key: string, kind: IncidentEvent["kind"], model: string, openedAt: string, evidence: ProviderEvidence): IncidentEvent {
  const facts = evidence.models[model];
  const tasks = evidence.tasks.filter(t => t.model === model && t.at >= evidence.windowStart);
  const failed = tasks.filter(t => t.providerFailure && ["failed", "timed_out"].includes(t.status));
  const http = facts?.http.map(h => `${h.count} × HTTP ${h.status}`).join(" · ") || "нет запросов";
  const fallback = `${kind === "recovered" ? "🟢 Восстановление" : "🔴 Сбой"} · ${model}\nСрез: ${evidence.capturedAt} (UTC), последние 10 минут.\n${http}\nУпавших задач: ${failed.length}; пользователей: ${new Set(failed.map(t => t.userId)).size}.\nПоследний успешный запрос: ${facts?.lastSuccess ?? "нет данных"}.\nПричина в ответе провайдера: ${causeOf(evidence, model) || "нет данных"}.${kind === "recovered" ? "\nТри терна подряд завершились успешно." : ""}`;
  return { key, kind, model, openedAt, fallback, evidence };
}

export async function readProviderEvidence(): Promise<ProviderEvidence> {
  const script = await readFile(new URL("../ops/provider-incident-snapshot.py", import.meta.url), "utf8");
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-oBatchMode=yes", "-oConnectTimeout=8", "cody-product", "python3", "-"], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Production evidence timed out")); }, 20_000);
    child.stdout.on("data", chunk => { output += String(chunk); if (output.length > 2_000_000) { child.kill("SIGKILL"); reject(new Error("Evidence output too large")); } });
    child.stderr.resume(); // Do not copy arbitrary remote output or credentials into our logs.
    child.stdin.on("error", () => {});
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`Production evidence SSH exited ${code}`));
      try {
        const value = JSON.parse(output) as ProviderEvidence;
        if (!Array.isArray(value.tasks) || !value.models || !Number.isFinite(Date.parse(value.capturedAt))) throw new Error("Invalid evidence");
        resolve(value);
      } catch { reject(new Error("Invalid production evidence JSON")); }
    });
    child.stdin.end(script);
  });
}

export class ProviderIncidentMonitor {
  private timer?: NodeJS.Timeout;
  private pending = false;
  constructor(private readonly options: { store: AutomationStore; scheduler: Pick<AutomationScheduler, "runEvent">; ownerUserId: number; read?: () => Promise<ProviderEvidence> }) {}
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, 30_000);
    this.timer.unref();
    void this.tick();
  }
  dispose(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  async tick(): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    try {
      const automations = this.options.store.list().filter(a => a.state === "scheduled" && a.schedule.kind === "event"
        && a.schedule.event === "provider_outage" && a.chatId === this.options.ownerUserId && a.projectId === "cody-product");
      if (!automations.length) return;
      const evidence = await (this.options.read ?? readProviderEvidence)();
      for (const automation of automations) {
        const previous = this.options.store.readEventState(automation.id) as IncidentState | undefined;
        const { state, events } = detectProviderIncidents(previous, evidence);
        const queued = new Map([...(previous?.pendingEvents ?? []), ...events].map(event => [event.key, event]));
        state.pendingEvents = [...queued.values()];
        // Save detection before dispatch; the native event key covers a crash between claim and dequeue.
        this.options.store.writeEventState(automation.id, state);
        while (state.pendingEvents.length) {
          if (this.options.store.require(automation.id).claimToken) break;
          const event = state.pendingEvents[0]!;
          this.options.scheduler.runEvent(automation.id, `${automation.id}:${event.key}`, event as unknown as Record<string, unknown>);
          state.pendingEvents.shift();
          this.options.store.writeEventState(automation.id, state);
        }
      }
    } catch (error) { console.warn("Provider incident monitor:", error instanceof Error ? error.message : "failed"); }
    finally { this.pending = false; }
  }
}
