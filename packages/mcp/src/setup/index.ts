import { execFile } from "node:child_process";

export * from "./catalog";
export { detectStack, type DetectedStack } from "./detect";
export {
  buildSetupPlan,
  renderSetupPlan,
  installCommand,
  execCommand,
  type SetupChoices,
  type SetupPlan,
  type Decision,
  type PlannedFile,
  type Step,
  type PlanOptions,
} from "./plan";
export { buildAddPluginPlan } from "./plugin";
export {
  checkSetup,
  renderSetupReport,
  satisfies,
  type Check,
  type CheckStatus,
  type SetupReport,
} from "./check";
export { renderFiles, type TemplateInput, type GeneratedFile } from "./templates";

/** Whether a binary runs from PATH. Only spawns `<binary> --version` / `-version`. */
export function hasBinary(binary: string): Promise<boolean> {
  const args = binary === "ffmpeg" ? ["-version"] : ["--version"];
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: 5000 }, (err) => resolve(!err));
  });
}
