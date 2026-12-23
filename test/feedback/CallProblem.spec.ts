import { expect, it, vi } from "vitest";
import { initialProblem, validProblem } from "../../src/feedback/CallProblem";
import { receiveProblem } from "../../src/feedback/receiver";

const sender = {id:"our-id", url:"https://chatgpt.com/c/private?secret=hidden", tab:{id:5, incognito:false}, frameId:0};
const details = {problem:"ended", assistant:"chatgpt", stage:"reply", note:"Switched headphones."};
const ok = () => Promise.resolve({status:204} as Response);

it("uses the last observed call activity and omits uncertain details", () => {
  expect(initialProblem("chatgpt","pi")).toEqual({...details,note:undefined});
  for (const phase of ["user","listening"] as const) {
    expect(initialProblem("pi",phase)).toEqual({problem:"ended",assistant:"pi",stage:"listening"});
  }
  expect(initialProblem("claude","transcribing").stage).toBe("transcribing");
  expect(initialProblem("pi","thinking").stage).toBe("waiting");
  expect(initialProblem("pi","idle")).not.toHaveProperty("stage");
  expect(initialProblem("pi","interrupting")).not.toHaveProperty("stage");
});

it("limits reports to what the person could choose or type", () => {
  expect(validProblem({problem:"other"})).toBe(true);
  expect(validProblem(details)).toBe(true);
  for (const bad of [null, [], {}, 0, {problem:"other",assistant:null},
    {problem:"raw error"}, {problem:"other",stage:"url"}, {problem:"start",assistant:"other"},
    ...["url","userId","token","message","audio","title","text","stack","__proto__"].map(k=>({...details,[k]:"bad"})),
    ...[1,"\0","x".repeat(501),["x"],false,{}].map(note=>({...details,note}))]){
    expect(validProblem(bad)).toBe(false);
  }
});

function setup(source: object = sender, post: typeof fetch = vi.fn(ok), allow = true) {
  let deliver = (_:unknown) => {};
  const port = { sender:source, postMessage:vi.fn(), disconnect:vi.fn(),
    onMessage:{ addListener:(fn:typeof deliver)=>{deliver=fn;} } };
  receiveProblem(port as any,"our-id",async()=>allow,post);
  return {deliver,port,post};
}
it("sends once on a dedicated port without credentials, redirects or chat data",async()=>{
  const {deliver,port,post}=setup();
  expect(post).not.toHaveBeenCalled();
  deliver(details);
  deliver(details);
  await vi.waitFor(()=>expect(port.postMessage).toHaveBeenCalledWith(true));
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith("https://www.saypi.ai/api/call-problems",{
    method:"POST",cache:"no-store",credentials:"omit",redirect:"error",referrerPolicy:"no-referrer",
    headers:{"Content-Type":"application/json"},body:JSON.stringify(details),signal:expect.anything()
  });
});
it("refuses private tabs, foreign senders, invalid shapes or revoked consent", async()=>{
  for(const overrides of [{id:"other"},{tab:undefined},{tab:{id:5,incognito:true}},{frameId:2},
    {url:"https://notchatgpt.com"},{url:"http://pi.ai/"},{url:"https://claude.ai:3000/"},{url:"bad"}]){
    const {deliver,post}=setup({...sender,...overrides});
    deliver(details);
    await Promise.resolve();
    expect(post).not.toHaveBeenCalled();
  }
  for(const [data,allowed] of [[details,false],[{...details,unexpected:"x"},true]] as const) {
    const {deliver,post,port}=setup(sender,vi.fn(ok),allowed);
    deliver(data);
    await vi.waitFor(()=>expect(port.postMessage).toHaveBeenCalledWith(false));
    expect(post).not.toHaveBeenCalled();
  }
});
it("treats a login page or network failure as unconfirmed, without retries",async()=>{
  for(const post of [vi.fn(async()=>({status:200} as Response)),vi.fn(async()=>{throw new Error("offline")})]){
    const {deliver,port}=setup(sender,post);
    deliver({problem:"ended"});
    await vi.waitFor(()=>expect(port.postMessage).toHaveBeenCalledWith(false));
    expect(post).toHaveBeenCalledTimes(1);
  }
});
