import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Context } from "grammy";
import { AutomationRunner } from "../src/automation-runner.js";
import { AutomationStore } from "../src/automation-store.js";
import { CodexSessionService } from "../src/codex-session.js";
import { incidentAppServer } from "../src/automation-diagnostics.js";
import { ProjectStore } from "../src/project-store.js";
import { ProjectWorkLock } from "../src/project-work-lock.js";
import type { CodyConfig } from "../src/config.js";
vi.mock("../src/automation-diagnostics.js",()=>({INCIDENT_INSTRUCTIONS:"read only",incidentAppServer:vi.fn()}));

describe("incident execution through the native runner",()=>{
  let root:string;let store:AutomationStore;let projects:ProjectStore;
  beforeEach(async()=>{root=await mkdtemp(path.join(os.tmpdir(),"incident-runner-"));await mkdir(path.join(root,"product"));store=new AutomationStore(path.join(root,"auto.db"));projects=new ProjectStore({rootDirectory:path.join(root,"projects"),approvedDirectories:[root]});await projects.create({id:"cody-product",name:"Коди",workspace:path.join(root,"product"),description:"Коди"});});
  afterEach(async()=>{vi.restoreAllMocks();vi.clearAllMocks();store.close();await rm(root,{recursive:true,force:true});});
  async function run(kind:string,fail=false){
    const a=store.create({projectId:"cody-product",name:"Разбор сбоя",description:"Сбой",instruction:"Проверь сейчас",schedule:{kind:"event",event:"provider_outage"},chatId:123,contextKey:"123"});
    const claim=store.claimEvent(a.id,kind,{kind,model:"sol",fallback:"🔴 sol: 3 упавших задачи"},new Date(),"runner")!;
    const api={sendRichMessage:vi.fn().mockResolvedValue({message_id:7}),sendChatAction:vi.fn(),sendMessage:vi.fn().mockResolvedValue({message_id:8})} as unknown as Context["api"];
    const client={dispose:vi.fn()};vi.mocked(incidentAppServer).mockImplementation(async()=>{if(fail)throw new Error("independent route unavailable");return {client,tools:[]} as never;});
    vi.spyOn(CodexSessionService,"create").mockResolvedValue({prompt:async(_input,cb)=>{cb.onAgentMessageComplete?.("final","Причина: A6 недоступен","final_answer");cb.onAgentEnd("completed");},dispose:vi.fn()} as unknown as CodexSessionService);
    const lock=new ProjectWorkLock();const lockSpy=vi.spyOn(lock,"runExclusive");
    const config={workspace:root,approvedDirectories:[root],codexSandboxMode:"workspace-write",codexApprovalPolicy:"never",telegramOwnerUserId:123,telegramLocalMode:false} as CodyConfig;
    const runner=new AutomationRunner({api,config,store,projectStore:projects,projectTools:{handle:vi.fn()} as never,projectWorkLock:lock});
    await runner.run(claim,"runner");return {claim,api,client,lockSpy};
  }
  it("uses the native session, history and delivery while bypassing a write lock",async()=>{
    const {claim,api,client,lockSpy}=await run("outage");
    expect(incidentAppServer).toHaveBeenCalledOnce();expect(CodexSessionService.create).toHaveBeenCalledWith(expect.objectContaining({codexSandboxMode:"read-only"}),expect.anything(),client);
    expect(lockSpy).not.toHaveBeenCalled();expect(client.dispose).toHaveBeenCalledOnce();expect(api.sendRichMessage).toHaveBeenCalledOnce();
    expect(store.listExecutions(claim.automation.id)[0]).toMatchObject({status:"success",deliveryStatus:"delivered"});
  });
  it("delivers original facts even when the independent agent cannot start",async()=>{
    const {claim,api}=await run("outage",true);
    expect(JSON.stringify(vi.mocked(api.sendRichMessage).mock.calls)).toContain("3 упавших задачи");
    expect(store.listExecutions(claim.automation.id)[0]).toMatchObject({status:"failed",deliveryStatus:"delivered"});
  });
  it("reports recovery without any model call",async()=>{
    const {claim,api}=await run("recovered");expect(incidentAppServer).not.toHaveBeenCalled();expect(CodexSessionService.create).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(api.sendRichMessage).mock.calls)).toContain("три терна подряд");expect(store.listExecutions(claim.automation.id)[0]?.deliveryStatus).toBe("delivered");
  });
});
