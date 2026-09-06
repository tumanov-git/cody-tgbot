import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AutomationStore } from "../src/automation-store.js";
import { detectProviderIncidents, ProviderIncidentMonitor, type IncidentTask, type ProviderEvidence } from "../src/provider-incidents.js";

const now = new Date("2026-09-06T15:10:00Z");
const task = (i: number, status = "failed", model = "sol"): IncidentTask => ({ id: `t${i}`, at: new Date(now.getTime() - (10-i)*30_000).toISOString(), model, status, userId: i, providerFailure: status === "failed" });
const snapshot = (tasks: IncidentTask[]): ProviderEvidence => ({ capturedAt: now.toISOString(), windowStart: new Date(now.getTime()-600_000).toISOString(), tasks, models: { sol: { http: [{ status: 500, count: 100, last: now.toISOString() }], errors: [{ at: now.toISOString(), code: "no_available_channel", message: "no channel", reason: "" }], lastSuccess: null } }, services: {}, server: null });

describe("provider incident detection", () => {
  it("starts during the outage at the third distinct failed turn, not at the third HTTP retry", () => {
    expect(detectProviderIncidents(undefined, snapshot([task(1),task(2)])).events).toEqual([]);
    expect(detectProviderIncidents(undefined, snapshot([task(1),task(1),task(1)])).events).toEqual([]);
    const out = detectProviderIncidents(undefined, snapshot([task(1),task(2),task(3)]));
    expect(out.events.map(e => e.kind)).toEqual(["outage"]);
    expect(out.events[0]?.fallback).toContain("Упавших задач: 3");
    expect(detectProviderIncidents(out.state,snapshot([task(1),task(2),task(3),task(4)])).events).toEqual([]);
  });
  it("a success breaks the failure streak, another model does not", () => {
    expect(detectProviderIncidents(undefined,snapshot([task(1),task(2,"success"),task(3),task(4)])).events).toEqual([]);
    expect(detectProviderIncidents(undefined,snapshot([task(1),task(2,"success","astra"),task(3),task(4)])).events).toHaveLength(1);
  });
  it("ignores user cancellations, unknown model and non-provider failures", () => {
    expect(detectProviderIncidents(undefined,snapshot([task(1),task(2,"interrupted"),task(3),task(4)])).events).toHaveLength(1);
    expect(detectProviderIncidents(undefined,snapshot([task(1),{...task(2),providerFailure:false},task(3),task(4)])).events).toEqual([]);
    expect(detectProviderIncidents(undefined,snapshot([task(1,"failed","unknown"),task(2),task(3)])).events).toEqual([]);
  });
  it("does not launch from stale failures or infer recovery from no traffic or HTTP success", () => {
    const old = {...task(1),at:"2026-09-06T14:40:00Z"};
    expect(detectProviderIncidents(undefined,snapshot([old,task(2),task(3)])).events).toEqual([]);
    const out=detectProviderIncidents(undefined,snapshot([task(1),task(2),task(3)]));
    const s=snapshot([]);s.models.sol!.http=[{status:200,count:20,last:now.toISOString()}];
    expect(detectProviderIncidents(out.state,s).events).toEqual([]);
  });
  it("three successful completed turns close the incident; a new outage can then open", () => {
    const out=detectProviderIncidents(undefined,snapshot([task(1),task(2),task(3)]));
    const recovered=detectProviderIncidents(out.state,snapshot([task(4,"success"),task(5,"success"),task(6,"success")]));
    expect(recovered.events.map(e=>e.kind)).toEqual(["recovered"]);
    expect(detectProviderIncidents(recovered.state,snapshot([task(7),task(8),task(9)])).events.map(e=>e.kind)).toEqual(["outage"]);
  });
});

describe("native event automations", () => {
  let root: string; let store: AutomationStore;
  beforeEach(async()=>{root=await mkdtemp(path.join(os.tmpdir(),"cody-events-"));store=new AutomationStore(path.join(root,"auto.db"));});
  afterEach(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  const input={projectId:"cody-product",name:"Разбор сбоя",description:"Диагностика",instruction:"Проверь",schedule:{kind:"event",event:"provider_outage"} as const,chatId:123,contextKey:"123" as const};
  it("never runs on a timer and remains enabled after a completed event",()=>{
    const a=store.create(input,now);
    expect(a.nextRunAt).toBeUndefined();expect(store.claimDue(new Date("2030-01-01"))).toEqual([]);
    const claim=store.claimEvent(a.id,"incident:1",{fallback:"facts"},now,"runner")!;
    expect(claim.execution.eventKey).toBe("incident:1");
    store.markRunning(claim.execution.id,"runner");store.finish(claim.execution.id,{status:"success",result:"done"},now,{runnerId:"runner"});
    expect(store.require(a.id)).toMatchObject({state:"scheduled",runCount:1});
    expect(store.claimEvent(a.id,"incident:1",{},now,"runner")).toBeNull();
    store.close();store=new AutomationStore(path.join(root,"auto.db"));
    expect(store.claimEvent(a.id,"incident:1",{},now,"runner")).toBeNull();
    expect(store.eventContext(claim.execution.id)).toEqual({fallback:"facts"});
  });
  it("respects pause, removal, and persists event state",()=>{
    const a=store.create(input,now);store.pause(a.id);expect(store.claimEvent(a.id,"key",{},now)).toBeNull();
    store.resume(a.id,now);expect(store.require(a.id).nextRunAt).toBeUndefined();
    store.writeEventState(a.id,{seen:["1"],models:{}});expect(store.readEventState(a.id)).toEqual({seen:["1"],models:{}});
    store.remove(a.id);expect(store.readEventState(a.id)).toBeUndefined();
  });
  it("requeues a claimed event after restart but never repeats an already-running diagnostic",()=>{
    const a=store.create(input,now);const c=store.claimEvent(a.id,"key",{fallback:"facts"},now,"old")!;
    expect(store.recoverInterrupted(now,"new").requeued[0]?.execution.id).toBe(c.execution.id);
    store.markRunning(c.execution.id,"new");
    expect(store.recoverInterrupted(now,"third").unknown).toBe(1);
    expect(store.require(a.id).state).toBe("scheduled");
    expect(store.claimEvent(a.id,"key",{},now,"third")).toBeNull();
    expect(store.listExecutions(a.id)[0]).toMatchObject({status:"unknown",deliveryStatus:"pending"});
  });
  it("retries a busy scheduler without losing the incident or creating duplicate jobs",async()=>{
    const a=store.create(input,now);const runEvent=vi.fn().mockImplementationOnce(()=>{throw new Error("starting")}).mockImplementation((id,key,ctx)=>store.claimEvent(id,key,ctx,now,"runner"));
    const monitor=new ProviderIncidentMonitor({store,scheduler:{runEvent},ownerUserId:123,read:async()=>snapshot([task(1),task(2),task(3)])});
    await monitor.tick();expect(store.readEventState(a.id)).toMatchObject({pendingEvents:[expect.objectContaining({kind:"outage"})]});
    await monitor.tick();await monitor.tick();expect(store.listExecutions(a.id)).toHaveLength(1);expect(runEvent).toHaveBeenCalledTimes(2);
  });
});
