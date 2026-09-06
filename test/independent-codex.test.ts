import { independentCodexRoute } from "../src/automation-diagnostics.js";
describe("independent incident route",()=>{
  it("accepts the official ChatGPT endpoint returned by config/read",()=>{
    expect(independentCodexRoute({model_provider:null,model_providers:{},chatgpt_base_url:"https://chatgpt.com/backend-api/"},"chatgpt")).toBe(true);
    expect(independentCodexRoute({},"chatgpt")).toBe(true);
  });
  it("rejects an A6 route, lookalike endpoints, API key auth and missing login",()=>{
    expect(independentCodexRoute({model_provider:"a6"},"chatgpt")).toBe(false);
    expect(independentCodexRoute({model_providers:{openai:{base_url:"https://a6api.com/v1"}}},"chatgpt")).toBe(false);
    expect(independentCodexRoute({chatgpt_base_url:"https://chatgpt.com.evil.example/backend-api/"},"chatgpt")).toBe(false);
    expect(independentCodexRoute({},"apiKey")).toBe(false);
    expect(independentCodexRoute({},undefined)).toBe(false);
  });
});
