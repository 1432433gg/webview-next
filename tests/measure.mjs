// Run against the built renderer. Only the synthetic fixture is captured.
import { chromium } from "playwright";
import { Renderer } from "../dist/render/renderer.js";
import { chineseSite } from "./fixtures/chinese.mjs";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdirSync } from "node:fs";

const dir = process.argv[2];
mkdirSync(dir, { recursive: true });
const site = chineseSite();
site.listen(0, "127.0.0.1");
await once(site, "listening");
const origin = "http://127.0.0.1:" + site.address().port;
for (const mode of process.argv.slice(3)) {
  const started = performance.now();
  const browser = await chromium.launch({ chromiumSandbox: true,
    channel: mode === "shell" ? undefined : "chromium", headless: mode !== "headed" });
  const launch = Math.round(performance.now() - started);
  const cdp = await browser.newBrowserCDPSession();
  const stats = async () => (await cdp.send("SystemInfo.getProcessInfo")).processInfo;
  const initial = await stats();
  const renderer = new Renderer(8000, 2, async () => browser);
  const contexts = browser.newContext.bind(browser);
  let cpu = 0;
  let peak = 0;
  const samples = [];
  browser.newContext = async options => {
    const context = await contexts(options);
    const close = context.close.bind(context);
    context.close = async () => {
      const page = context.pages()[0];
      const path = new URL(page.url()).pathname.slice(1);
      await page.screenshot({path: dir + "/" + mode + "-" + path + ".png",clip:{x:0,y:0,width:480,height:300}});
      const processes = await stats();
      cpu = Math.max(cpu, processes.reduce((sum,p)=>sum+p.cpuTime,0));
      samples.push(processes.map(p=>p.id));
      // Hold both pages until process accounting completes.
      while (samples.length < 2) await sleep(10);
      if (peak === 0) {
        const ids = samples[0].join(",");
        peak = Number(process.platform === "win32"
          ? execFileSync("powershell.exe", ["-NoProfile","-Command",
            "(Get-Process -Id "+ids+" -ErrorAction SilentlyContinue | Measure-Object -Property PeakWorkingSet64 -Sum).Sum"])
          : execFileSync("sh",["-c", "awk '/VmHWM/{s+=$2} END{print s*1024}' "+samples[0].map(id=>"/proc/"+id+"/status").join(" ")]));
      }
      return close();
    };
    return context;
  };
  const t = performance.now();
  const results = await Promise.all(["search","chapter"].map(async purpose => {
    const result = await renderer.render({url:new URL("/"+purpose,origin),method:"GET",wait:0,headers:{},purpose},new AbortController().signal);
    return {purpose,main:result.html.match(/<main[^>]*>(.*?)<\/main>/)?.[1]};
  }));
  const end = await stats();
  console.log(JSON.stringify({ mode, version:browser.version(), launch_ms:launch, concurrency:2,
    start_processes:initial.length, busy_processes:samples[0].length, cpu_seconds:cpu,
    sum_peak_working_set_bytes:peak, batch_ms_including_capture_and_accounting:Math.round(performance.now()-t),
    idle_processes:end.length, results }));
  await renderer.close();
}
site.close();
