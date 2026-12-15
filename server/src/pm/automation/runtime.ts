import { projectAutomation } from "./service.js";

let timer: ReturnType<typeof setInterval> | undefined;
export function startProjectAutomation(): void {
  if (timer) return;
  projectAutomation.recover();
  timer = setInterval(() => {
    void projectAutomation.tick().catch(() => {
      process.stderr.write("Project automation scheduler failed; inspect rule history.\n");
    });
  }, 30_000);
  timer.unref();
}
export function stopProjectAutomation(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
