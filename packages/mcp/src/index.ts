export { createServer, SERVER_NAME } from "./server";
export type { CreateServerOptions } from "./server";
export { DocsIndex, bundledDocs } from "./docs";
export type { DocPage, DocsBundle, SearchHit } from "./docs";
export { inspectProject } from "./project";
export type { ProjectInfo, InstalledPackage } from "./project";
export {
  buildSetupPlan,
  renderSetupPlan,
  buildAddPluginPlan,
  checkSetup,
  renderSetupReport,
  detectStack,
  renderFiles,
} from "./setup";
export type {
  SetupChoices,
  SetupPlan,
  SetupReport,
  Check,
  DetectedStack,
  TemplateInput,
  GeneratedFile,
} from "./setup";
